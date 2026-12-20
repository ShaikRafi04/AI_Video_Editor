import { lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AveError, isAveError } from '@ave/schema';
import {
  extractAsrAudio as mediaExtractAsrAudio,
  splitAudio as mediaSplitAudio,
  type AudioAnalysisOptions,
  type EnergyMap,
  type ExtractAsrAudioOptions,
  type ProbeOptions,
  type ProbeResult,
  type SplitAudioChunk,
  type SplitAudioOptions,
} from '@ave/media';
import {
  mergeChunkTranscripts,
  parseTranscript,
  type ChunkTranscriptInput,
  type Transcriber,
  type Transcript,
} from '@ave/asr';
import { ArtifactStore } from './artifact-store.js';
import {
  cachedEnergyMap,
  cachedProbe,
  energyParamsHash,
  fingerprintSource,
  probeParamsHash,
} from './cached-media.js';
import {
  canonicalJson,
  computeParamsHash,
  deriveAssetId,
  deriveTranscriptId,
} from './canonical.js';
import { mapPipelineError, pipelineCancelledError, throwIfPipelineAborted } from './errors.js';
import {
  createProgressTracker,
  type PipelineProgressHandler,
  type PipelineProgressTracker,
  type PipelineStage,
} from './progress.js';
import { PIPELINE_VERSION, type ArtifactKind, type ArtifactManifest } from './types.js';

const HASH_PATTERN = /^[a-f0-9]{64}$/;
const MODEL_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CREDENTIAL_LABEL_PATTERN =
  /(?:^|[-_.])(?:sk|pk|rk|api[-_.]?key|secret|token|password|passwd|bearer)(?:$|[-_.0-9])/i;
const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f]/;
const DEFAULT_MAX_CHUNK_BYTES = 24_000_000;
const MIN_MAX_CHUNK_BYTES = 44 + 320;
const MAX_MAX_CHUNK_BYTES = 0xffff_ffff;
const ASR_FILE = 'asr.wav';
const CHUNKS_FILE = 'chunks.json';
const TRANSCRIPT_FILE = 'transcript.json';
const TRANSCRIPTION_FAILED_MESSAGE =
  'Transcription failed (provider/local). Try another provider or model.';
const CHUNK_KEYS = ['coreEndUs', 'coreStartUs', 'endUs', 'fileName', 'startUs'] as const;

type FingerprintFn = (filePath: string) => Promise<string>;
type ProbeFn = (filePath: string, options?: ProbeOptions) => Promise<ProbeResult>;
type ExtractAsrAudioFn = (
  sourcePath: string,
  outPath: string,
  options?: ExtractAsrAudioOptions,
) => Promise<void>;
type ComputeEnergyMapFn = (
  sourcePath: string,
  options?: AudioAnalysisOptions,
) => Promise<EnergyMap>;
type SplitAudioFn = (
  wavPath: string,
  outDir: string,
  options?: SplitAudioOptions,
) => Promise<SplitAudioChunk[]>;

/** Options for {@link transcribeAsset}; media helpers are injectable for tests. */
export interface TranscribeAssetOptions {
  /** Speech-to-text provider with a non-blank `id` and callable `transcribe`. */
  transcriber: Transcriber;
  /** Credential-free, bounded model identifier hashed into the transcript cache key. */
  modelLabel: string;
  /** Requested language; defaults to `'auto'` and must be non-blank when supplied. */
  language?: string;
  /** Maximum chunk WAV size in bytes (`365..0xffff_ffff`), default `24_000_000`. */
  maxChunkBytes?: number;
  signal?: AbortSignal;
  onProgress?: PipelineProgressHandler;
  fingerprint?: FingerprintFn;
  probe?: ProbeFn;
  extractAsrAudio?: ExtractAsrAudioFn;
  computeEnergyMap?: ComputeEnergyMapFn;
  splitAudio?: SplitAudioFn;
}

/** Handle to one cached artifact produced during transcription. */
export interface TranscribeArtifactHandle {
  paramsHash: string;
  dir: string;
  /** True when a complete validated artifact was reused without stage work. */
  reused: boolean;
  /** Absolute payload file paths in manifest name order. */
  files: readonly string[];
  /** Single payload path for single-file artifacts, otherwise `null`. */
  filePath: string | null;
}

/** Result of {@link transcribeAsset}. Media handles are `null` on a transcript cache hit. */
export interface TranscribeAssetResult {
  /** `'reused'` when a cached transcript was returned without media or transcriber work. */
  status: 'reused' | 'transcribed';
  /** True when a cached transcript was returned without media or transcriber work. */
  reused: boolean;
  assetId: string;
  fingerprint: string;
  probe: ProbeResult | null;
  asrAudio: TranscribeArtifactHandle | null;
  chunks: TranscribeArtifactHandle | null;
  transcriptId: string;
  transcript: Transcript;
  transcriptArtifact: TranscribeArtifactHandle;
}

/** Parameter inputs for {@link transcriptParamsHash}. */
export interface TranscriptParamsHashOptions {
  transcriberId: string;
  modelLabel: string;
  language?: string;
  maxChunkBytes?: number;
}

interface ValidatedTranscribeOptions {
  transcriber: Transcriber;
  transcriberId: string;
  modelLabel: string;
  language: string;
  maxChunkBytes: number;
  signal: AbortSignal;
  progress: PipelineProgressTracker;
  fingerprint: FingerprintFn | undefined;
  probe: ProbeFn | undefined;
  extractAsrAudio: ExtractAsrAudioFn;
  computeEnergyMap: ComputeEnergyMapFn | undefined;
  splitAudio: SplitAudioFn;
}

interface ArtifactContext {
  store: ArtifactStore;
  outDir: string;
  assetFingerprint: string;
  signal: AbortSignal;
  progress: PipelineProgressTracker;
}

interface CachedArtifactSpec {
  stage: PipelineStage;
  kind: ArtifactKind;
  paramsHash: string;
  dependencies: readonly string[];
  validateCached?: (dir: string, manifest: ArtifactManifest) => boolean | Promise<boolean>;
  writeFiles: (stagingDir: string) => Promise<readonly string[]>;
}

interface ReadyArtifact {
  manifest: ArtifactManifest;
  dir: string;
  reused: boolean;
}

interface ChunkMetadata {
  fileName: string;
  startUs: number;
  endUs: number;
  coreStartUs: number;
  coreEndUs: number;
}

interface TranscriptExpectations {
  assetId: string;
  transcriptId: string;
  transcriptParamsHash: string;
}

function invalidOptions(): AveError {
  return new AveError('E_INTERNAL', 'Invalid transcribe options', {
    reason: 'invalid transcribe options',
  });
}

function invalidOutput(): AveError {
  return new AveError('E_INTERNAL', 'A stage output is invalid.', { reason: 'invalid output' });
}

function unsupportedNoAudio(): AveError {
  return new AveError('E_MEDIA_UNSUPPORTED', 'This file cannot be edited yet.', {
    reason: 'no audio stream',
  });
}

function transcriptionFailed(): AveError {
  return new AveError('E_ASR_FAILED', TRANSCRIPTION_FAILED_MESSAGE, {
    reason: 'transcription failed',
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isNonBlankPath(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !value.includes('\0');
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && HASH_PATTERN.test(value);
}

function assertHash(value: unknown): asserts value is string {
  if (!isHash(value)) throw invalidOptions();
}

function isUs(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
  );
}

function validateTranscriberId(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw invalidOptions();
  return value;
}

function validateModelLabel(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !MODEL_LABEL_PATTERN.test(value) ||
    CREDENTIAL_LABEL_PATTERN.test(value)
  ) {
    throw invalidOptions();
  }
  return value;
}

function validateLanguage(value: unknown): string {
  if (value === undefined) return 'auto';
  if (typeof value !== 'string' || value.trim() === '' || CONTROL_CHARS_PATTERN.test(value)) {
    throw invalidOptions();
  }
  return value;
}

function validateMaxChunkBytes(value: unknown): number {
  if (value === undefined) return DEFAULT_MAX_CHUNK_BYTES;
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value <= MIN_MAX_CHUNK_BYTES ||
    value > MAX_MAX_CHUNK_BYTES
  ) {
    throw invalidOptions();
  }
  return value;
}

function optionalFunction<T>(value: unknown): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'function') throw invalidOptions();
  return value as unknown as T;
}

function validateTranscribeOptions(
  sourcePath: unknown,
  outDir: unknown,
  options: unknown,
): ValidatedTranscribeOptions {
  try {
    if (!isNonBlankPath(sourcePath) || !isNonBlankPath(outDir) || !isPlainRecord(options)) {
      throw invalidOptions();
    }
    const transcriber = options.transcriber;
    if (typeof transcriber !== 'object' || transcriber === null || Array.isArray(transcriber)) {
      throw invalidOptions();
    }
    const transcriberId = validateTranscriberId((transcriber as { id?: unknown }).id);
    if (typeof (transcriber as { transcribe?: unknown }).transcribe !== 'function') {
      throw invalidOptions();
    }
    const rawSignal = options.signal;
    let signal: AbortSignal;
    if (rawSignal === undefined) {
      signal = new AbortController().signal;
    } else {
      if (!(rawSignal instanceof AbortSignal)) throw invalidOptions();
      signal = rawSignal;
    }
    const onProgress = options.onProgress;
    if (onProgress !== undefined && typeof onProgress !== 'function') throw invalidOptions();
    return {
      transcriber: transcriber as unknown as Transcriber,
      transcriberId,
      modelLabel: validateModelLabel(options.modelLabel),
      language: validateLanguage(options.language),
      maxChunkBytes: validateMaxChunkBytes(options.maxChunkBytes),
      signal,
      progress: createProgressTracker(onProgress as PipelineProgressHandler | undefined),
      fingerprint: optionalFunction<FingerprintFn>(options.fingerprint),
      probe: optionalFunction<ProbeFn>(options.probe),
      extractAsrAudio:
        optionalFunction<ExtractAsrAudioFn>(options.extractAsrAudio) ?? mediaExtractAsrAudio,
      computeEnergyMap: optionalFunction<ComputeEnergyMapFn>(options.computeEnergyMap),
      splitAudio: optionalFunction<SplitAudioFn>(options.splitAudio) ?? mediaSplitAudio,
    };
  } catch {
    throw invalidOptions();
  }
}

/**
 * Deterministic params hash for the cached 16 kHz `asr` WAV artifact, including
 * its upstream probe dependency hash.
 */
export function asrAudioParamsHash(assetFingerprint: string): string {
  assertHash(assetFingerprint);
  return computeParamsHash({
    pipelineVersion: PIPELINE_VERSION,
    kind: 'asr',
    assetFingerprint,
    dependencyHashes: [probeParamsHash(assetFingerprint)],
  });
}

/**
 * Deterministic params hash for cached chunk WAVs and `chunks.json`, keyed by
 * `maxChunkBytes` and the upstream ASR-audio and energy params hashes.
 */
export function chunksParamsHash(
  assetFingerprint: string,
  maxChunkBytes: number = DEFAULT_MAX_CHUNK_BYTES,
): string {
  assertHash(assetFingerprint);
  const maxBytes = validateMaxChunkBytes(maxChunkBytes);
  return computeParamsHash({
    pipelineVersion: PIPELINE_VERSION,
    kind: 'chunks',
    assetFingerprint,
    stageParams: { maxChunkBytes: maxBytes },
    dependencyHashes: [asrAudioParamsHash(assetFingerprint), energyParamsHash(assetFingerprint)],
  });
}

/**
 * Deterministic params hash for the cached `transcript` artifact, keyed by the
 * engine id, model label, language and chunk limit plus the chunks dependency.
 */
export function transcriptParamsHash(
  assetFingerprint: string,
  options: TranscriptParamsHashOptions,
): string {
  let transcriberId: string;
  let modelLabel: string;
  let language: string;
  let maxChunkBytes: number;
  try {
    assertHash(assetFingerprint);
    if (!isPlainRecord(options)) throw invalidOptions();
    transcriberId = validateTranscriberId(options.transcriberId);
    modelLabel = validateModelLabel(options.modelLabel);
    language = validateLanguage(options.language);
    maxChunkBytes = validateMaxChunkBytes(options.maxChunkBytes);
  } catch {
    throw invalidOptions();
  }
  return computeParamsHash({
    pipelineVersion: PIPELINE_VERSION,
    kind: 'transcript',
    assetFingerprint,
    stageParams: { transcriberId, modelLabel, language, maxChunkBytes },
    dependencyHashes: [chunksParamsHash(assetFingerprint, maxChunkBytes)],
  });
}

function stageFailure(
  error: unknown,
  signal: AbortSignal,
  fallbackMessage: string,
  fallbackReason: string,
): AveError {
  return mapPipelineError(error, { signal, fallbackMessage, fallbackReason });
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code: unknown = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function errorName(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const name: unknown = (error as { name?: unknown }).name;
  return typeof name === 'string' ? name : undefined;
}

function mapTranscriberFailure(error: unknown, signal: AbortSignal): AveError {
  if (isAveError(error)) return error;
  if (signal.aborted) return pipelineCancelledError();
  const code = errnoCode(error);
  if (code === 'ABORT_ERR' || errorName(error) === 'AbortError') return pipelineCancelledError();
  if (code === 'ENOSPC') {
    return new AveError('E_DISK_SPACE', 'Not enough free space on the disk.', {
      reason: 'disk full',
    });
  }
  return transcriptionFailed();
}

function hasSingleFile(manifest: ArtifactManifest, name: string): boolean {
  const file = manifest.files[0];
  return (
    manifest.files.length === 1 &&
    file !== undefined &&
    file.name === name &&
    Number.isSafeInteger(file.bytes) &&
    file.bytes > 0
  );
}

async function assertNonEmptyFile(filePath: string): Promise<void> {
  const info = await lstat(filePath).catch(() => null);
  if (info?.isFile() !== true || info.size <= 0) throw invalidOutput();
}

async function validateCachedSingleFile(
  dir: string,
  manifest: ArtifactManifest,
  fileName: string,
): Promise<boolean> {
  if (!hasSingleFile(manifest, fileName)) return false;
  const info = await lstat(path.join(dir, fileName)).catch(() => null);
  return info?.isFile() === true && info.size > 0;
}

async function ensureCachedArtifact(
  context: ArtifactContext,
  spec: CachedArtifactSpec,
): Promise<ReadyArtifact> {
  const { store, assetFingerprint, signal, progress } = context;
  throwIfPipelineAborted(signal);
  progress.begin(spec.stage);
  throwIfPipelineAborted(signal);
  const lookup = await store.lookup({
    assetFingerprint,
    kind: spec.kind,
    paramsHash: spec.paramsHash,
    dependencies: [...spec.dependencies],
  });
  throwIfPipelineAborted(signal);

  let validHit = false;
  if (lookup.hit) {
    try {
      validHit =
        spec.validateCached === undefined
          ? true
          : (await spec.validateCached(lookup.dir, lookup.manifest)) === true;
    } catch {
      validHit = false;
    }
  }
  throwIfPipelineAborted(signal);
  if (lookup.hit && validHit) {
    progress.reused(spec.stage);
    return { manifest: lookup.manifest, dir: lookup.dir, reused: true };
  }

  const manifest = await store.publishWithWriter({
    assetFingerprint,
    kind: spec.kind,
    paramsHash: spec.paramsHash,
    dependencies: [...spec.dependencies],
    signal,
    writeFiles: async (stagingDir) => {
      throwIfPipelineAborted(signal);
      const names = await spec.writeFiles(stagingDir);
      throwIfPipelineAborted(signal);
      return names;
    },
  });
  throwIfPipelineAborted(signal);
  progress.done(spec.stage);
  return {
    manifest,
    dir: store.artifactDir(assetFingerprint, spec.kind, spec.paramsHash),
    reused: false,
  };
}

function buildHandle(paramsHash: string, ready: ReadyArtifact): TranscribeArtifactHandle {
  const files = ready.manifest.files.map((file) => path.join(ready.dir, file.name));
  const only = files.length === 1 ? files[0] : undefined;
  return {
    paramsHash,
    dir: ready.dir,
    reused: ready.reused,
    files,
    filePath: only ?? null,
  };
}

function singleHandle(
  paramsHash: string,
  dir: string,
  reused: boolean,
  fileName: string,
): TranscribeArtifactHandle {
  const filePath = path.join(dir, fileName);
  return { paramsHash, dir, reused, files: [filePath], filePath };
}

function partFileName(index: number): string {
  return `asr.part-${String(index + 1).padStart(3, '0')}.wav`;
}

function validateChunkArray(value: unknown): ChunkMetadata[] | null {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    Object.getOwnPropertySymbols(value).length > 0
  ) {
    return null;
  }
  const chunks: ChunkMetadata[] = [];
  let previousCoreEndUs: number | undefined;
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) return null;
    const raw: unknown = value[index];
    if (
      !isPlainRecord(raw) ||
      Object.getOwnPropertySymbols(raw).length > 0 ||
      Object.keys(raw).length !== CHUNK_KEYS.length ||
      !CHUNK_KEYS.every((key) => Object.hasOwn(raw, key))
    ) {
      return null;
    }
    const fileName = raw.fileName;
    const startUs = raw.startUs;
    const endUs = raw.endUs;
    const coreStartUs = raw.coreStartUs;
    const coreEndUs = raw.coreEndUs;
    if (
      fileName !== partFileName(index) ||
      !isUs(startUs) ||
      !isUs(endUs) ||
      !isUs(coreStartUs) ||
      !isUs(coreEndUs) ||
      !(startUs <= coreStartUs && coreStartUs < coreEndUs && coreEndUs <= endUs)
    ) {
      return null;
    }
    if (index === 0) {
      if (startUs !== 0 || coreStartUs !== 0) return null;
    } else if (coreStartUs !== previousCoreEndUs) {
      return null;
    }
    chunks.push({ fileName, startUs, endUs, coreStartUs, coreEndUs });
    previousCoreEndUs = coreEndUs;
  }
  const last = chunks.at(-1);
  if (last === undefined || last.coreEndUs !== last.endUs) return null;
  return chunks;
}

function validateChunksMetadata(value: unknown): ChunkMetadata[] | null {
  if (
    !isPlainRecord(value) ||
    Object.getOwnPropertySymbols(value).length > 0 ||
    Object.keys(value).length !== 1 ||
    !Object.hasOwn(value, 'chunks')
  ) {
    return null;
  }
  return validateChunkArray(value.chunks);
}

function validateSplitOutput(value: unknown, stagingDir: string): ChunkMetadata[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    Object.getOwnPropertySymbols(value).length > 0
  ) {
    throw invalidOutput();
  }
  const candidates: unknown[] = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) throw invalidOutput();
    const raw: unknown = value[index];
    if (!isPlainRecord(raw) || Object.getOwnPropertySymbols(raw).length > 0) {
      throw invalidOutput();
    }
    const chunkPath = raw.path;
    const expectedName = partFileName(index);
    if (
      typeof chunkPath !== 'string' ||
      chunkPath.trim() === '' ||
      chunkPath.includes('\0') ||
      path.resolve(chunkPath) !== path.resolve(stagingDir, expectedName)
    ) {
      throw invalidOutput();
    }
    candidates.push({
      fileName: expectedName,
      startUs: raw.startUs,
      endUs: raw.endUs,
      coreStartUs: raw.coreStartUs,
      coreEndUs: raw.coreEndUs,
    });
  }
  const chunks = validateChunkArray(candidates);
  if (chunks === null) throw invalidOutput();
  return chunks;
}

async function readChunksMetadata(
  dir: string,
  manifest: ArtifactManifest,
): Promise<ChunkMetadata[] | null> {
  try {
    const raw = await readFile(path.join(dir, CHUNKS_FILE), 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
    const chunks = validateChunksMetadata(parsed);
    if (chunks === null) return null;
    const expectedNames = [CHUNKS_FILE, ...chunks.map((chunk) => chunk.fileName)].sort();
    if (manifest.files.length !== expectedNames.length) return null;
    for (let index = 0; index < expectedNames.length; index += 1) {
      const file = manifest.files[index];
      const expectedName = expectedNames[index];
      if (
        file === undefined ||
        expectedName === undefined ||
        file.name !== expectedName ||
        !Number.isSafeInteger(file.bytes) ||
        file.bytes <= 0
      ) {
        return null;
      }
    }
    for (const chunk of chunks) {
      await assertNonEmptyFile(path.join(dir, chunk.fileName));
    }
    await assertNonEmptyFile(path.join(dir, CHUNKS_FILE));
    return chunks;
  } catch {
    return null;
  }
}

async function readCachedTranscript(
  dir: string,
  manifest: ArtifactManifest,
  expectations: TranscriptExpectations,
): Promise<Transcript | null> {
  try {
    if (!hasSingleFile(manifest, TRANSCRIPT_FILE)) return null;
    await assertNonEmptyFile(path.join(dir, TRANSCRIPT_FILE));
    const raw = await readFile(path.join(dir, TRANSCRIPT_FILE), 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
    const transcript = parseTranscript(parsed);
    if (
      transcript.assetId !== expectations.assetId ||
      transcript.id !== expectations.transcriptId ||
      transcript.paramsHash !== expectations.transcriptParamsHash ||
      transcript.sentences.length !== 0
    ) {
      return null;
    }
    return transcript;
  } catch {
    return null;
  }
}

async function writeAsrToStage(
  stagingDir: string,
  sourcePath: string,
  probe: ProbeResult,
  config: ValidatedTranscribeOptions,
  context: ArtifactContext,
): Promise<readonly string[]> {
  const outPath = path.join(stagingDir, ASR_FILE);
  try {
    await config.extractAsrAudio(sourcePath, outPath, {
      probe,
      signal: context.signal,
      onProgress: (value) => context.progress.progress('asr-audio', value),
    });
  } catch (error) {
    throw stageFailure(
      error,
      context.signal,
      'The audio could not be extracted.',
      'asr audio failed',
    );
  }
  throwIfPipelineAborted(context.signal);
  await assertNonEmptyFile(outPath);
  throwIfPipelineAborted(context.signal);
  return [ASR_FILE];
}

async function writeChunksToStage(
  stagingDir: string,
  sourcePath: string,
  probe: ProbeResult,
  asrWavPath: string,
  config: ValidatedTranscribeOptions,
  context: ArtifactContext,
): Promise<readonly string[]> {
  throwIfPipelineAborted(context.signal);
  const energyMap = await cachedEnergyMap(sourcePath, {
    outDir: context.outDir,
    assetFingerprint: context.assetFingerprint,
    probe,
    ...(config.computeEnergyMap === undefined ? {} : { computeEnergyMap: config.computeEnergyMap }),
    signal: context.signal,
    progress: context.progress,
  });
  throwIfPipelineAborted(context.signal);

  let raw: unknown;
  try {
    raw = await config.splitAudio(asrWavPath, stagingDir, {
      maxBytes: config.maxChunkBytes,
      energyMap,
      signal: context.signal,
      onProgress: (value) => context.progress.progress('chunks', value),
    });
  } catch (error) {
    throw stageFailure(error, context.signal, 'The audio could not be split.', 'chunks failed');
  }
  throwIfPipelineAborted(context.signal);
  const chunks = validateSplitOutput(raw, stagingDir);
  for (const chunk of chunks) {
    throwIfPipelineAborted(context.signal);
    await assertNonEmptyFile(path.join(stagingDir, chunk.fileName));
  }
  throwIfPipelineAborted(context.signal);
  const actualNames = (await readdir(stagingDir)).sort();
  const expectedNames = chunks.map((chunk) => chunk.fileName).sort();
  if (
    actualNames.length !== expectedNames.length ||
    actualNames.some((name, index) => name !== expectedNames[index])
  ) {
    throw invalidOutput();
  }
  throwIfPipelineAborted(context.signal);
  const metadataPath = path.join(stagingDir, CHUNKS_FILE);
  await writeFile(metadataPath, canonicalJson({ chunks }), 'utf8');
  throwIfPipelineAborted(context.signal);
  await assertNonEmptyFile(metadataPath);
  throwIfPipelineAborted(context.signal);
  return [...chunks.map((chunk) => chunk.fileName), CHUNKS_FILE];
}

/**
 * Orchestrate cached transcription for one source: fingerprint, reuse a valid
 * cached `transcript.json` without media work when possible, otherwise run
 * cached probe, ASR-audio extraction, energy/chunking, sequential provider
 * transcription and merged transcript publishing with fixed error mapping and
 * abort cleanup.
 */
export async function transcribeAsset(
  sourcePath: string,
  outDir: string,
  options: TranscribeAssetOptions,
): Promise<TranscribeAssetResult> {
  const config = validateTranscribeOptions(sourcePath, outDir, options);
  const { signal, progress, transcriberId, modelLabel, language, maxChunkBytes } = config;
  try {
    throwIfPipelineAborted(signal);
    const fingerprint = await fingerprintSource(sourcePath, {
      ...(config.fingerprint === undefined ? {} : { fingerprint: config.fingerprint }),
      signal,
      progress,
    });
    throwIfPipelineAborted(signal);
    const store = new ArtifactStore(outDir);
    const assetId = deriveAssetId(fingerprint);
    const probeHash = probeParamsHash(fingerprint);
    const asrHash = asrAudioParamsHash(fingerprint);
    const chunksHash = chunksParamsHash(fingerprint, maxChunkBytes);
    const transcriptHash = transcriptParamsHash(fingerprint, {
      transcriberId,
      modelLabel,
      language,
      maxChunkBytes,
    });
    const transcriptId = deriveTranscriptId(fingerprint, transcriptHash);
    const context: ArtifactContext = {
      store,
      outDir,
      assetFingerprint: fingerprint,
      signal,
      progress,
    };

    const transcriptLookup = await store.lookup({
      assetFingerprint: fingerprint,
      kind: 'transcript',
      paramsHash: transcriptHash,
      dependencies: [chunksHash],
    });
    throwIfPipelineAborted(signal);
    if (transcriptLookup.hit) {
      const cached = await readCachedTranscript(transcriptLookup.dir, transcriptLookup.manifest, {
        assetId,
        transcriptId,
        transcriptParamsHash: transcriptHash,
      });
      throwIfPipelineAborted(signal);
      if (cached !== null) {
        progress.reused('transcript');
        return {
          status: 'reused',
          reused: true,
          assetId,
          fingerprint,
          probe: null,
          asrAudio: null,
          chunks: null,
          transcriptId,
          transcript: cached,
          transcriptArtifact: singleHandle(
            transcriptHash,
            transcriptLookup.dir,
            true,
            TRANSCRIPT_FILE,
          ),
        };
      }
    }
    throwIfPipelineAborted(signal);

    const probe = await cachedProbe(sourcePath, {
      outDir,
      assetFingerprint: fingerprint,
      ...(config.probe === undefined ? {} : { probe: config.probe }),
      signal,
      progress,
    });
    throwIfPipelineAborted(signal);
    if (probe.audio === null) throw unsupportedNoAudio();

    const asrReady = await ensureCachedArtifact(context, {
      stage: 'asr-audio',
      kind: 'asr',
      paramsHash: asrHash,
      dependencies: [probeHash],
      validateCached: (dir, manifest) => validateCachedSingleFile(dir, manifest, ASR_FILE),
      writeFiles: (stagingDir) => writeAsrToStage(stagingDir, sourcePath, probe, config, context),
    });
    throwIfPipelineAborted(signal);
    const asrWavPath = path.join(asrReady.dir, ASR_FILE);
    const asrHandle = singleHandle(asrHash, asrReady.dir, asrReady.reused, ASR_FILE);

    const chunksReady = await ensureCachedArtifact(context, {
      stage: 'chunks',
      kind: 'chunks',
      paramsHash: chunksHash,
      dependencies: [asrHash, energyParamsHash(fingerprint)],
      validateCached: async (dir, manifest) => (await readChunksMetadata(dir, manifest)) !== null,
      writeFiles: (stagingDir) =>
        writeChunksToStage(stagingDir, sourcePath, probe, asrWavPath, config, context),
    });
    throwIfPipelineAborted(signal);
    const chunks = await readChunksMetadata(chunksReady.dir, chunksReady.manifest);
    if (chunks === null) throw invalidOutput();
    throwIfPipelineAborted(signal);
    const chunksHandle = buildHandle(chunksHash, chunksReady);

    const chunkCount = chunks.length;
    if (chunkCount === 0) throw invalidOutput();
    const inputs: ChunkTranscriptInput[] = [];
    progress.begin('transcribe');
    throwIfPipelineAborted(signal);
    for (let index = 0; index < chunkCount; index += 1) {
      const chunk = chunks[index];
      if (chunk === undefined) throw invalidOutput();
      throwIfPipelineAborted(signal);
      const audioPath = path.join(chunksReady.dir, chunk.fileName);
      let raw: unknown;
      try {
        raw = await config.transcriber.transcribe({
          audioPath,
          language,
          signal,
          onProgress: (value) => {
            if (typeof value !== 'number' || !Number.isFinite(value)) return;
            const clamped = Math.min(1, Math.max(0, value));
            progress.progress('transcribe', (index + clamped) / chunkCount);
          },
          assetId,
          paramsHash: transcriptHash,
        });
      } catch (error) {
        throw mapTranscriberFailure(error, signal);
      }
      throwIfPipelineAborted(signal);
      let transcript: Transcript;
      try {
        transcript = parseTranscript(raw);
      } catch (error) {
        if (isAveError(error)) throw error;
        throw transcriptionFailed();
      }
      throwIfPipelineAborted(signal);
      inputs.push({
        transcript,
        offsetUs: chunk.startUs,
        coreStartUs: chunk.coreStartUs,
        coreEndUs: chunk.coreEndUs,
      });
      progress.progress('transcribe', (index + 1) / chunkCount);
    }
    throwIfPipelineAborted(signal);
    const firstInput = inputs[0];
    if (firstInput === undefined) throw invalidOutput();
    const merged = parseTranscript(
      mergeChunkTranscripts(inputs, {
        transcriptId,
        assetId,
        paramsHash: transcriptHash,
        language: firstInput.transcript.language,
      }),
    );
    throwIfPipelineAborted(signal);
    progress.done('transcribe');
    throwIfPipelineAborted(signal);

    progress.begin('transcript');
    throwIfPipelineAborted(signal);
    const transcriptDir = store.artifactDir(fingerprint, 'transcript', transcriptHash);
    try {
      await store.publish({
        assetFingerprint: fingerprint,
        kind: 'transcript',
        paramsHash: transcriptHash,
        dependencies: [chunksHash],
        files: [{ name: TRANSCRIPT_FILE, data: canonicalJson(merged) }],
        signal,
      });
    } catch (error) {
      throw mapPipelineError(error, {
        signal,
        fallbackMessage: 'The transcript could not be stored.',
        fallbackReason: 'transcript publish failed',
      });
    }
    throwIfPipelineAborted(signal);
    progress.done('transcript');
    return {
      status: 'transcribed',
      reused: false,
      assetId,
      fingerprint,
      probe,
      asrAudio: asrHandle,
      chunks: chunksHandle,
      transcriptId,
      transcript: merged,
      transcriptArtifact: singleHandle(transcriptHash, transcriptDir, false, TRANSCRIPT_FILE),
    };
  } catch (error) {
    throw mapPipelineError(error, {
      signal,
      fallbackMessage: 'The transcription could not be completed.',
      fallbackReason: 'transcribe failed',
    });
  }
}
