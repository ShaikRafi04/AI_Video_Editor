import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AveError } from '@ave/schema';
import { canonicalJson } from './canonical.js';
import { mapPipelineError, throwIfPipelineAborted } from './errors.js';
import {
  ARTIFACT_FORMAT_VERSION,
  MANIFEST_FILE,
  isArtifactKind,
  type ArtifactKind,
  type ArtifactManifest,
  type ArtifactManifestFile,
} from './types.js';

const HASH_PATTERN = /^[a-f0-9]{64}$/;
const INVALID_FILENAME_CHARS = /[\\/:*?"<>|\u0000-\u001f]/;
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY', 'EEXIST', 'EACCES']);
const REPLACE_ATTEMPTS = 6;
const RETRY_DELAY_MS = 25;

/** One payload file supplied to {@link ArtifactStore.publish}. */
export interface ArtifactPayloadFile {
  /** Safe single path segment inside the artifact directory. */
  name: string;
  /** UTF-8 text or raw bytes; the exact byte length is recorded in the manifest. */
  data: string | Uint8Array;
}

/** Lifecycle boundaries observed while staging and publishing an artifact. */
export type ArtifactPublishStage = 'files-written' | 'manifest-written';

/** Request accepted by {@link ArtifactStore.publish} and {@link publishArtifact}. */
export interface PublishArtifactRequest {
  assetFingerprint: string;
  kind: ArtifactKind;
  paramsHash: string;
  files: readonly ArtifactPayloadFile[];
  /** Params hashes of upstream artifacts; sorted in the manifest. */
  dependencies?: readonly string[];
  signal?: AbortSignal;
  onStage?: (stage: ArtifactPublishStage) => void;
}

/** Writes final payload files into a private staging directory and returns their names. */
export type ArtifactFileWriter = (stagingDir: string) => Promise<readonly string[]>;

/** Request accepted by {@link ArtifactStore.publishWithWriter} for large media payloads. */
export interface PublishWithWriterRequest {
  assetFingerprint: string;
  kind: ArtifactKind;
  paramsHash: string;
  dependencies?: readonly string[];
  signal?: AbortSignal;
  onStage?: (stage: ArtifactPublishStage) => void;
  /** Must write only the returned regular payload files directly into `stagingDir`. */
  writeFiles: ArtifactFileWriter;
}

/** Request accepted by {@link ArtifactStore.lookup}. */
export interface LookupArtifactRequest {
  assetFingerprint: string;
  kind: ArtifactKind;
  paramsHash: string;
  dependencies?: readonly string[];
  /** Optional exact payload check; returning false or throwing is a cache miss. */
  validatePayload?: (dir: string) => boolean | Promise<boolean>;
}

/** Why an artifact could not be reused. Never includes paths or raw values. */
export type ArtifactMissReason =
  | 'invalid-request'
  | 'missing'
  | 'invalid-manifest'
  | 'manifest-mismatch'
  | 'dependency-mismatch'
  | 'file-mismatch'
  | 'payload-invalid'
  | 'lookup-failed';

/** Result of an artifact cache lookup. Lookups never throw. */
export type ArtifactLookupResult =
  | { hit: true; dir: string; manifest: ArtifactManifest }
  | { hit: false; reason: ArtifactMissReason };

interface ValidatedFile {
  name: string;
  data: Buffer;
  bytes: number;
}

interface ValidatedWriterRequest {
  assetFingerprint: string;
  kind: ArtifactKind;
  paramsHash: string;
  dependencies: string[];
  signal: AbortSignal | undefined;
  onStage: ((stage: ArtifactPublishStage) => void) | undefined;
  writeFiles: ArtifactFileWriter;
}

interface ValidatedPublishRequest {
  assetFingerprint: string;
  kind: ArtifactKind;
  paramsHash: string;
  dependencies: string[];
  files: ValidatedFile[];
  signal: AbortSignal | undefined;
  onStage: ((stage: ArtifactPublishStage) => void) | undefined;
}

interface ValidatedLookupRequest {
  assetFingerprint: string;
  kind: ArtifactKind;
  paramsHash: string;
  dependencies: string[];
  validatePayload: ((dir: string) => boolean | Promise<boolean>) | undefined;
}

function invalidArtifactRequest(): AveError {
  return new AveError('E_INTERNAL', 'The artifact request is invalid.', {
    reason: 'invalid artifact request',
  });
}

function invalidArtifactStore(): AveError {
  return new AveError('E_INTERNAL', 'The artifact store location is invalid.', {
    reason: 'invalid artifact store',
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && HASH_PATTERN.test(value);
}

function isNonBlankPath(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !value.includes('\0');
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return value instanceof AbortSignal;
}

function isSafePayloadName(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) return false;
  if (value === '.' || value === '..') return false;
  if (INVALID_FILENAME_CHARS.test(value)) return false;
  if (value.endsWith('.') || value.endsWith(' ')) return false;
  if (value.toLowerCase() === MANIFEST_FILE) return false;
  if (WINDOWS_RESERVED_NAME.test(value)) return false;
  return true;
}

function normalizeHashes(value: unknown, allowUndefined: boolean): string[] | null {
  if (value === undefined && allowUndefined) return [];
  if (!Array.isArray(value)) return null;
  const hashes: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!(index in value)) return null;
    const entry: unknown = value[index];
    if (!isHash(entry)) return null;
    hashes.push(entry);
  }
  return hashes.sort();
}

function validatePublishRequest(request: unknown): ValidatedPublishRequest {
  try {
    if (!isPlainRecord(request)) throw invalidArtifactRequest();
    const { assetFingerprint, kind, paramsHash, files, dependencies, signal, onStage } = request;
    if (!isHash(assetFingerprint) || !isArtifactKind(kind) || !isHash(paramsHash)) {
      throw invalidArtifactRequest();
    }
    const sortedDependencies = normalizeHashes(dependencies, true);
    if (sortedDependencies === null) throw invalidArtifactRequest();
    if (!Array.isArray(files) || files.length === 0) throw invalidArtifactRequest();
    if (signal !== undefined && !isAbortSignal(signal)) throw invalidArtifactRequest();
    if (onStage !== undefined && typeof onStage !== 'function') throw invalidArtifactRequest();

    const validatedFiles: ValidatedFile[] = [];
    const seenNames = new Set<string>();
    for (let index = 0; index < files.length; index += 1) {
      if (!(index in files)) throw invalidArtifactRequest();
      const entry: unknown = files[index];
      if (!isPlainRecord(entry)) throw invalidArtifactRequest();
      const { name, data } = entry;
      if (!isSafePayloadName(name)) throw invalidArtifactRequest();
      const folded = name.toLowerCase();
      if (seenNames.has(folded)) throw invalidArtifactRequest();
      seenNames.add(folded);
      let bytes: Buffer;
      if (typeof data === 'string') {
        bytes = Buffer.from(data, 'utf8');
      } else if (data instanceof Uint8Array) {
        bytes = Buffer.from(data);
      } else {
        throw invalidArtifactRequest();
      }
      validatedFiles.push({ name, data: bytes, bytes: bytes.byteLength });
    }
    validatedFiles.sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
    return {
      assetFingerprint,
      kind,
      paramsHash,
      dependencies: sortedDependencies,
      files: validatedFiles,
      signal,
      onStage: onStage as ((stage: ArtifactPublishStage) => void) | undefined,
    };
  } catch (error) {
    if (error instanceof AveError) throw error;
    throw invalidArtifactRequest();
  }
}

function validateWriterRequest(request: unknown): ValidatedWriterRequest {
  try {
    if (!isPlainRecord(request)) throw invalidArtifactRequest();
    const { assetFingerprint, kind, paramsHash, dependencies, signal, onStage, writeFiles } =
      request;
    if (!isHash(assetFingerprint) || !isArtifactKind(kind) || !isHash(paramsHash)) {
      throw invalidArtifactRequest();
    }
    const sortedDependencies = normalizeHashes(dependencies, true);
    if (sortedDependencies === null) throw invalidArtifactRequest();
    if (signal !== undefined && !isAbortSignal(signal)) throw invalidArtifactRequest();
    if (onStage !== undefined && typeof onStage !== 'function') throw invalidArtifactRequest();
    if (typeof writeFiles !== 'function') throw invalidArtifactRequest();
    return {
      assetFingerprint,
      kind,
      paramsHash,
      dependencies: sortedDependencies,
      signal,
      onStage: onStage as ((stage: ArtifactPublishStage) => void) | undefined,
      writeFiles: writeFiles as ArtifactFileWriter,
    };
  } catch (error) {
    if (error instanceof AveError) throw error;
    throw invalidArtifactRequest();
  }
}

function validateLookupRequest(request: unknown): ValidatedLookupRequest | null {
  if (!isPlainRecord(request)) return null;
  const { assetFingerprint, kind, paramsHash, dependencies, validatePayload } = request;
  if (!isHash(assetFingerprint) || !isArtifactKind(kind) || !isHash(paramsHash)) return null;
  const sortedDependencies = normalizeHashes(dependencies, true);
  if (sortedDependencies === null) return null;
  if (validatePayload !== undefined && typeof validatePayload !== 'function') return null;
  return {
    assetFingerprint,
    kind,
    paramsHash,
    dependencies: sortedDependencies,
    validatePayload: validatePayload as ((dir: string) => boolean | Promise<boolean>) | undefined,
  };
}

function parseManifest(raw: string): ArtifactManifest | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainRecord(value)) return null;
  const expectedKeys = [
    'assetFingerprint',
    'dependencies',
    'files',
    'formatVersion',
    'kind',
    'paramsHash',
  ];
  const keys = Object.keys(value);
  if (
    keys.length !== expectedKeys.length ||
    !expectedKeys.every((key) => Object.hasOwn(value, key))
  ) {
    return null;
  }
  const { assetFingerprint, dependencies, files, formatVersion, kind, paramsHash } = value;
  if (!isHash(assetFingerprint) || !isHash(paramsHash)) return null;
  if (formatVersion !== ARTIFACT_FORMAT_VERSION || !isArtifactKind(kind)) return null;
  if (!Array.isArray(dependencies) || !Array.isArray(files) || files.length === 0) return null;

  const parsedDependencies: string[] = [];
  for (let index = 0; index < dependencies.length; index += 1) {
    if (!(index in dependencies)) return null;
    const entry: unknown = dependencies[index];
    if (!isHash(entry)) return null;
    if (index > 0 && entry < (parsedDependencies[index - 1] as string)) return null;
    parsedDependencies.push(entry);
  }

  const parsedFiles: ArtifactManifestFile[] = [];
  let previousName: string | undefined;
  for (let index = 0; index < files.length; index += 1) {
    if (!(index in files)) return null;
    const entry: unknown = files[index];
    if (!isPlainRecord(entry)) return null;
    const entryKeys = Object.keys(entry);
    if (entryKeys.length !== 2 || !Object.hasOwn(entry, 'bytes') || !Object.hasOwn(entry, 'name')) {
      return null;
    }
    const { name, bytes } = entry;
    if (!isSafePayloadName(name)) return null;
    if (!Number.isSafeInteger(bytes) || (bytes as number) < 0) return null;
    if (previousName !== undefined && !(previousName < name)) return null;
    previousName = name;
    parsedFiles.push({ bytes: bytes as number, name });
  }

  return {
    assetFingerprint,
    dependencies: parsedDependencies,
    files: parsedFiles,
    formatVersion: ARTIFACT_FORMAT_VERSION,
    kind,
    paramsHash,
  };
}

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code: unknown = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function isRetryable(error: unknown): boolean {
  const code = errnoCode(error);
  return code !== undefined && RETRYABLE_CODES.has(code);
}

async function removeWithRetry(target: string): Promise<void> {
  for (let attempt = 1; attempt <= REPLACE_ATTEMPTS; attempt += 1) {
    try {
      await rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
      return;
    } catch (error) {
      if (!isRetryable(error) || attempt === REPLACE_ATTEMPTS) throw error;
      await delay(RETRY_DELAY_MS * attempt);
    }
  }
}

async function replaceDirectory(
  stagingDir: string,
  targetDir: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  throwIfPipelineAborted(signal);
  await removeWithRetry(targetDir);
  for (let attempt = 1; attempt <= REPLACE_ATTEMPTS; attempt += 1) {
    throwIfPipelineAborted(signal);
    try {
      await rename(stagingDir, targetDir);
      return;
    } catch (error) {
      if (!isRetryable(error) || attempt === REPLACE_ATTEMPTS) throw error;
      await delay(RETRY_DELAY_MS * attempt);
      await removeWithRetry(targetDir);
    }
  }
}

async function cleanupStaging(stagingDir: string): Promise<void> {
  try {
    await removeWithRetry(stagingDir);
  } catch {
    // Cleanup is best-effort; the original failure is already reported.
  }
}

/**
 * Build the keyed artifact directory path
 * `<outDir>/<assetFingerprint>.<kind>.<paramsHash>` after validating every
 * segment so malformed values cannot escape `outDir`.
 */
export function artifactDir(
  outDir: string,
  assetFingerprint: string,
  kind: ArtifactKind,
  paramsHash: string,
): string {
  if (
    !isNonBlankPath(outDir) ||
    !isHash(assetFingerprint) ||
    !isArtifactKind(kind) ||
    !isHash(paramsHash)
  ) {
    throw invalidArtifactRequest();
  }
  return path.join(outDir, `${assetFingerprint}.${kind}.${paramsHash}`);
}

/**
 * Content-addressed, manifest-last artifact store rooted at one output folder.
 * Publishing stages files in a private `.tmp-<kind>-<token>` directory, writes
 * `manifest.json` last and atomically swaps the target directory. Lookups
 * verify the manifest, exact payload sizes and dependency hashes and never
 * throw on corrupt or missing data.
 */
export class ArtifactStore {
  readonly outDir: string;

  constructor(outDir: string) {
    if (!isNonBlankPath(outDir)) throw invalidArtifactStore();
    this.outDir = outDir;
  }

  /** Canonical directory for one cache key. */
  artifactDir(assetFingerprint: string, kind: ArtifactKind, paramsHash: string): string {
    return artifactDir(this.outDir, assetFingerprint, kind, paramsHash);
  }

  /**
   * Atomically publish a large artifact whose payload files are written
   * directly into the private `.tmp-<kind>-<token>` staging directory by
   * `writeFiles`, avoiding buffering media bytes in memory. The returned
   * payload names must match the regular files created in staging exactly;
   * the manifest is validated and written last, and staging is always removed
   * on failure or cancellation.
   */
  async publishWithWriter(request: PublishWithWriterRequest): Promise<ArtifactManifest> {
    const validated = validateWriterRequest(request);
    let stagingDir: string | undefined;
    try {
      throwIfPipelineAborted(validated.signal);
      await mkdir(this.outDir, { recursive: true });
      stagingDir = await mkdtemp(path.join(this.outDir, `.tmp-${validated.kind}-`));
      throwIfPipelineAborted(validated.signal);

      const rawNames = await validated.writeFiles(stagingDir);
      throwIfPipelineAborted(validated.signal);
      if (!Array.isArray(rawNames) || rawNames.length === 0) throw invalidArtifactRequest();
      const names: string[] = [];
      const seenNames = new Set<string>();
      for (let index = 0; index < rawNames.length; index += 1) {
        if (!(index in rawNames)) throw invalidArtifactRequest();
        const name: unknown = rawNames[index];
        if (!isSafePayloadName(name)) throw invalidArtifactRequest();
        const folded = name.toLowerCase();
        if (seenNames.has(folded)) throw invalidArtifactRequest();
        seenNames.add(folded);
        names.push(name);
      }
      names.sort();
      const entries = await readdir(stagingDir);
      entries.sort();
      if (!arraysEqual(entries, names)) throw invalidArtifactRequest();
      const validatedFiles: ArtifactManifestFile[] = [];
      for (const name of names) {
        const info = await lstat(path.join(stagingDir, name));
        if (!info.isFile()) throw invalidArtifactRequest();
        validatedFiles.push({ bytes: info.size, name });
      }
      throwIfPipelineAborted(validated.signal);
      validated.onStage?.('files-written');
      throwIfPipelineAborted(validated.signal);

      const manifest: ArtifactManifest = {
        assetFingerprint: validated.assetFingerprint,
        dependencies: [...validated.dependencies],
        files: validatedFiles,
        formatVersion: ARTIFACT_FORMAT_VERSION,
        kind: validated.kind,
        paramsHash: validated.paramsHash,
      };
      await writeFile(path.join(stagingDir, MANIFEST_FILE), canonicalJson(manifest), 'utf8');
      throwIfPipelineAborted(validated.signal);
      validated.onStage?.('manifest-written');
      throwIfPipelineAborted(validated.signal);

      const targetDir = artifactDir(
        this.outDir,
        validated.assetFingerprint,
        validated.kind,
        validated.paramsHash,
      );
      await replaceDirectory(stagingDir, targetDir, validated.signal);
      stagingDir = undefined;
      return manifest;
    } catch (error) {
      throw mapPipelineError(error, {
        ...(validated.signal === undefined ? {} : { signal: validated.signal }),
        fallbackMessage: 'The artifact could not be stored.',
        fallbackReason: 'artifact publish failed',
      });
    } finally {
      if (stagingDir !== undefined) await cleanupStaging(stagingDir);
    }
  }

  /**
   * Atomically publish one artifact. Existing target directories are removed
   * before the final rename so replacement also works on Windows NTFS. The
   * staging directory is always cleaned on failure or cancellation.
   */
  async publish(request: PublishArtifactRequest): Promise<ArtifactManifest> {
    const validated = validatePublishRequest(request);
    let stagingDir: string | undefined;
    try {
      throwIfPipelineAborted(validated.signal);
      await mkdir(this.outDir, { recursive: true });
      stagingDir = await mkdtemp(path.join(this.outDir, `.tmp-${validated.kind}-`));
      for (const file of validated.files) {
        throwIfPipelineAborted(validated.signal);
        await writeFile(path.join(stagingDir, file.name), file.data);
      }
      throwIfPipelineAborted(validated.signal);
      validated.onStage?.('files-written');
      throwIfPipelineAborted(validated.signal);

      const manifest: ArtifactManifest = {
        assetFingerprint: validated.assetFingerprint,
        dependencies: [...validated.dependencies],
        files: validated.files.map((file) => ({ bytes: file.bytes, name: file.name })),
        formatVersion: ARTIFACT_FORMAT_VERSION,
        kind: validated.kind,
        paramsHash: validated.paramsHash,
      };
      await writeFile(path.join(stagingDir, MANIFEST_FILE), canonicalJson(manifest), 'utf8');
      throwIfPipelineAborted(validated.signal);
      validated.onStage?.('manifest-written');
      throwIfPipelineAborted(validated.signal);

      const targetDir = artifactDir(
        this.outDir,
        validated.assetFingerprint,
        validated.kind,
        validated.paramsHash,
      );
      await replaceDirectory(stagingDir, targetDir, validated.signal);
      stagingDir = undefined;
      return manifest;
    } catch (error) {
      throw mapPipelineError(error, {
        ...(validated.signal === undefined ? {} : { signal: validated.signal }),
        fallbackMessage: 'The artifact could not be stored.',
        fallbackReason: 'artifact publish failed',
      });
    } finally {
      if (stagingDir !== undefined) await cleanupStaging(stagingDir);
    }
  }

  /**
   * Check a cache entry without modifying it. Returns a hit only when the
   * manifest matches the exact request, every listed payload exists with its
   * recorded byte size, dependencies match, and the optional payload validator
   * accepts the directory. Corrupt entries are reported by fixed reason; no
   * lookup failure ever throws.
   */
  async lookup(request: LookupArtifactRequest): Promise<ArtifactLookupResult> {
    let validated: ValidatedLookupRequest | null;
    try {
      validated = validateLookupRequest(request);
    } catch {
      validated = null;
    }
    if (validated === null) return { hit: false, reason: 'invalid-request' };

    try {
      const dir = artifactDir(
        this.outDir,
        validated.assetFingerprint,
        validated.kind,
        validated.paramsHash,
      );
      const rawManifest = await readFile(path.join(dir, MANIFEST_FILE), 'utf8');
      const manifest = parseManifest(rawManifest);
      if (manifest === null) return { hit: false, reason: 'invalid-manifest' };
      if (
        manifest.assetFingerprint !== validated.assetFingerprint ||
        manifest.kind !== validated.kind ||
        manifest.paramsHash !== validated.paramsHash
      ) {
        return { hit: false, reason: 'manifest-mismatch' };
      }
      if (!arraysEqual(manifest.dependencies, validated.dependencies)) {
        return { hit: false, reason: 'dependency-mismatch' };
      }
      for (const file of manifest.files) {
        let info;
        try {
          info = await lstat(path.join(dir, file.name));
        } catch {
          return { hit: false, reason: 'file-mismatch' };
        }
        if (!info.isFile() || info.size !== file.bytes) {
          return { hit: false, reason: 'file-mismatch' };
        }
      }
      if (validated.validatePayload !== undefined) {
        let valid = false;
        try {
          valid = (await validated.validatePayload(dir)) === true;
        } catch {
          valid = false;
        }
        if (!valid) return { hit: false, reason: 'payload-invalid' };
      }
      return { hit: true, dir, manifest };
    } catch (error) {
      return {
        hit: false,
        reason: errnoCode(error) === 'ENOENT' ? 'missing' : 'lookup-failed',
      };
    }
  }
}

/** Standalone convenience wrapper around {@link ArtifactStore.publish}. */
export async function publishArtifact(
  outDir: string,
  request: PublishArtifactRequest,
): Promise<ArtifactManifest> {
  return new ArtifactStore(outDir).publish(request);
}

/** Standalone convenience wrapper around {@link ArtifactStore.publishWithWriter}. */
export async function publishArtifactWithWriter(
  outDir: string,
  request: PublishWithWriterRequest,
): Promise<ArtifactManifest> {
  return new ArtifactStore(outDir).publishWithWriter(request);
}
