import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { AveError } from '@ave/schema';
import {
  ProbeResultSchema,
  computeEnergyMap as mediaComputeEnergyMap,
  fingerprint as mediaFingerprint,
  probe as mediaProbe,
  type AudioAnalysisOptions,
  type EnergyMap,
  type ProbeOptions,
  type ProbeResult,
} from '@ave/media';
import { ArtifactStore } from './artifact-store.js';
import { canonicalJson, computeParamsHash } from './canonical.js';
import { mapPipelineError, throwIfPipelineAborted } from './errors.js';
import {
  createProgressTracker,
  type PipelineProgressHandler,
  type PipelineProgressTracker,
} from './progress.js';
import { PIPELINE_VERSION } from './types.js';

const HASH_PATTERN = /^[a-f0-9]{64}$/;
const PROBE_FILE = 'probe.json';
const ENERGY_FILE = 'energy.json';

/** Injectable options for {@link fingerprintSource}. */
export interface FingerprintSourceOptions {
  /** Override the `@ave/media` fingerprint function, mainly for pure tests. */
  fingerprint?: (filePath: string) => Promise<string>;
  signal?: AbortSignal;
  onProgress?: PipelineProgressHandler;
  /** Shared tracker used by multi-stage orchestration; takes precedence over `onProgress`. */
  progress?: PipelineProgressTracker;
}

/** Options for {@link cachedProbe}. */
export interface CachedProbeOptions {
  /** Artifact store root. Created only when an artifact is published. */
  outDir: string;
  /** Known asset fingerprint; skips fingerprinting and enables zero-work hits. */
  assetFingerprint?: string;
  fingerprint?: (filePath: string) => Promise<string>;
  probe?: (filePath: string, options?: ProbeOptions) => Promise<ProbeResult>;
  signal?: AbortSignal;
  onProgress?: PipelineProgressHandler;
  progress?: PipelineProgressTracker;
}

/** Options for {@link cachedEnergyMap}. */
export interface CachedEnergyMapOptions {
  outDir: string;
  assetFingerprint?: string;
  /** Reuses an existing source probe when supplied to the media analyzer. */
  probe?: ProbeResult;
  fingerprint?: (filePath: string) => Promise<string>;
  computeEnergyMap?: (sourcePath: string, options?: AudioAnalysisOptions) => Promise<EnergyMap>;
  signal?: AbortSignal;
  onProgress?: PipelineProgressHandler;
  progress?: PipelineProgressTracker;
}

interface ValidatedCachedBase {
  outDir: string;
  assetFingerprint: string | undefined;
  fingerprintFn: (filePath: string) => Promise<string>;
  signal: AbortSignal | undefined;
  progress: PipelineProgressTracker;
}

function invalidOptions(): AveError {
  return new AveError('E_INTERNAL', 'The pipeline options are invalid.', {
    reason: 'invalid options',
  });
}

function invalidFingerprint(): AveError {
  return new AveError('E_INTERNAL', 'The media fingerprint is invalid.', {
    reason: 'invalid fingerprint',
  });
}

function invalidProbeResult(): AveError {
  return new AveError('E_INTERNAL', 'The probe result is invalid.', {
    reason: 'invalid probe result',
  });
}

function invalidEnergyMap(): AveError {
  return new AveError('E_INTERNAL', 'The energy map is invalid.', {
    reason: 'invalid energy map',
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

function validateSignal(value: unknown): AbortSignal | undefined {
  if (value === undefined) return undefined;
  if (!(value instanceof AbortSignal)) throw invalidOptions();
  return value;
}

function validateProgressInputs(onProgress: unknown, progress: unknown): PipelineProgressTracker {
  if (onProgress !== undefined && typeof onProgress !== 'function') throw invalidOptions();
  if (progress !== undefined) {
    if (typeof progress !== 'object' || progress === null) throw invalidOptions();
    const candidate = progress as Record<string, unknown>;
    if (
      typeof candidate.begin !== 'function' ||
      typeof candidate.progress !== 'function' ||
      typeof candidate.reused !== 'function' ||
      typeof candidate.done !== 'function'
    ) {
      throw invalidOptions();
    }
    return progress as PipelineProgressTracker;
  }
  return createProgressTracker(onProgress as PipelineProgressHandler | undefined);
}

function validateCachedBase(
  sourcePath: unknown,
  options: unknown,
): { base: ValidatedCachedBase; record: Record<string, unknown> } {
  if (!isNonBlankPath(sourcePath)) throw invalidOptions();
  if (!isPlainRecord(options)) throw invalidOptions();
  const { outDir, assetFingerprint, fingerprint, signal, onProgress, progress } = options;
  if (!isNonBlankPath(outDir)) throw invalidOptions();
  if (assetFingerprint !== undefined && !isHash(assetFingerprint)) throw invalidOptions();
  let fingerprintFn: (filePath: string) => Promise<string> = mediaFingerprint;
  if (fingerprint !== undefined) {
    if (typeof fingerprint !== 'function') throw invalidOptions();
    fingerprintFn = fingerprint as (filePath: string) => Promise<string>;
  }
  return {
    base: {
      outDir,
      assetFingerprint,
      fingerprintFn,
      signal: validateSignal(signal),
      progress: validateProgressInputs(onProgress, progress),
    },
    record: options,
  };
}

function validateProbeValue(value: unknown): ProbeResult | null {
  if (!isPlainRecord(value)) return null;
  const parsed = ProbeResultSchema.safeParse(value);
  if (!parsed.success) return null;
  try {
    if (canonicalJson(parsed.data) !== canonicalJson(value)) return null;
  } catch {
    return null;
  }
  return parsed.data;
}

function validateEnergyValue(value: unknown): EnergyMap | null {
  if (!isPlainRecord(value)) return null;
  const keys = Object.keys(value);
  if (
    keys.length !== 3 ||
    Object.getOwnPropertySymbols(value).length > 0 ||
    !Object.hasOwn(value, 'sampleRate') ||
    !Object.hasOwn(value, 'windowMs') ||
    !Object.hasOwn(value, 'values') ||
    value.sampleRate !== 8000 ||
    value.windowMs !== 10 ||
    !Array.isArray(value.values)
  ) {
    return null;
  }
  const values: number[] = [];
  for (let index = 0; index < value.values.length; index += 1) {
    if (!Object.hasOwn(value.values, index)) return null;
    const entry: unknown = value.values[index];
    if (
      typeof entry !== 'number' ||
      !Number.isSafeInteger(entry) ||
      entry < -1200 ||
      entry > 0 ||
      Object.is(entry, -0)
    ) {
      return null;
    }
    values.push(entry);
  }
  return { sampleRate: 8000, windowMs: 10, values };
}

async function readProbePayload(dir: string): Promise<ProbeResult | null> {
  try {
    const raw = await readFile(path.join(dir, PROBE_FILE), 'utf8');
    return validateProbeValue(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

async function readEnergyPayload(dir: string): Promise<EnergyMap | null> {
  try {
    const raw = await readFile(path.join(dir, ENERGY_FILE), 'utf8');
    return validateEnergyValue(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

/**
 * Deterministic params hash for the cached `probe` artifact. There are no
 * configurable stage options and no upstream artifact dependencies.
 */
export function probeParamsHash(assetFingerprint: string): string {
  return computeParamsHash({
    pipelineVersion: PIPELINE_VERSION,
    kind: 'probe',
    assetFingerprint,
  });
}

/**
 * Deterministic params hash for the cached `energy` artifact. The fixed
 * 8 kHz / 10 ms analysis grid is part of the key.
 */
export function energyParamsHash(assetFingerprint: string): string {
  return computeParamsHash({
    pipelineVersion: PIPELINE_VERSION,
    kind: 'energy',
    assetFingerprint,
    stageParams: { sampleRate: 8000, windowMs: 10 },
  });
}

/**
 * Fingerprint a source file with monotonic `fingerprint` progress events and
 * fixed PRD 12.4 error mapping. The fingerprint function is injectable so the
 * wrapper can be tested without media binaries.
 */
export async function fingerprintSource(
  sourcePath: string,
  options: FingerprintSourceOptions = {},
): Promise<string> {
  if (!isNonBlankPath(sourcePath)) throw invalidOptions();
  if (!isPlainRecord(options)) throw invalidOptions();
  let fingerprintFn: (filePath: string) => Promise<string> = mediaFingerprint;
  if (options.fingerprint !== undefined) {
    if (typeof options.fingerprint !== 'function') throw invalidOptions();
    fingerprintFn = options.fingerprint as (filePath: string) => Promise<string>;
  }
  const signal = validateSignal(options.signal);
  const progress = validateProgressInputs(options.onProgress, options.progress);
  const signalOption = signal === undefined ? {} : { signal };

  try {
    throwIfPipelineAborted(signal);
    progress.begin('fingerprint');
    throwIfPipelineAborted(signal);
    let value: unknown;
    try {
      value = await fingerprintFn(sourcePath);
    } catch (error) {
      throw mapPipelineError(error, {
        ...signalOption,
        fallbackMessage: 'The media fingerprint could not be computed.',
        fallbackReason: 'fingerprint failed',
      });
    }
    throwIfPipelineAborted(signal);
    if (!isHash(value)) throw invalidFingerprint();
    progress.progress('fingerprint', 0.5);
    throwIfPipelineAborted(signal);
    progress.done('fingerprint');
    return value;
  } catch (error) {
    throw mapPipelineError(error, {
      ...signalOption,
      fallbackMessage: 'The media fingerprint could not be computed.',
      fallbackReason: 'fingerprint failed',
    });
  }
}

/**
 * Return a validated probe result, reusing `<outDir>/<fp>.probe.<hash>` when a
 * complete cached payload exists. On a hit neither fingerprinting nor media
 * probing runs when `assetFingerprint` is supplied. Payload JSON is validated
 * before reuse; corrupt entries are regenerated atomically.
 */
export async function cachedProbe(
  sourcePath: string,
  options: CachedProbeOptions,
): Promise<ProbeResult> {
  const { base, record } = validateCachedBase(sourcePath, options);
  let probeFn: (filePath: string, options?: ProbeOptions) => Promise<ProbeResult> = mediaProbe;
  if (record.probe !== undefined) {
    if (typeof record.probe !== 'function') throw invalidOptions();
    probeFn = record.probe as (filePath: string, options?: ProbeOptions) => Promise<ProbeResult>;
  }
  const { outDir, assetFingerprint, fingerprintFn, signal, progress } = base;
  const signalOption = signal === undefined ? {} : { signal };

  try {
    throwIfPipelineAborted(signal);
    const fp =
      assetFingerprint ??
      (await fingerprintSource(sourcePath, {
        fingerprint: fingerprintFn,
        progress,
        ...signalOption,
      }));
    throwIfPipelineAborted(signal);

    const paramsHash = probeParamsHash(fp);
    const store = new ArtifactStore(outDir);
    progress.begin('probe');
    throwIfPipelineAborted(signal);
    const cached: { value: ProbeResult | undefined } = { value: undefined };
    const lookup = await store.lookup({
      assetFingerprint: fp,
      kind: 'probe',
      paramsHash,
      validatePayload: async (dir) => {
        const value = await readProbePayload(dir);
        if (value === null) return false;
        cached.value = value;
        return true;
      },
    });
    if (lookup.hit && cached.value !== undefined) {
      throwIfPipelineAborted(signal);
      progress.reused('probe');
      return cached.value;
    }
    throwIfPipelineAborted(signal);

    let raw: unknown;
    try {
      raw =
        signal === undefined ? await probeFn(sourcePath) : await probeFn(sourcePath, { signal });
    } catch (error) {
      throw mapPipelineError(error, {
        ...signalOption,
        fallbackMessage: 'The media file could not be probed.',
        fallbackReason: 'probe failed',
      });
    }
    throwIfPipelineAborted(signal);
    const result = validateProbeValue(raw);
    if (result === null) throw invalidProbeResult();
    progress.progress('probe', 0.5);
    await store.publish({
      assetFingerprint: fp,
      kind: 'probe',
      paramsHash,
      files: [{ name: PROBE_FILE, data: canonicalJson(result) }],
      ...signalOption,
    });
    throwIfPipelineAborted(signal);
    progress.done('probe');
    return result;
  } catch (error) {
    throw mapPipelineError(error, {
      ...signalOption,
      fallbackMessage: 'The media file could not be probed.',
      fallbackReason: 'probe failed',
    });
  }
}

/**
 * Return a validated 10 ms energy map, reusing
 * `<outDir>/<fp>.energy.<hash>` when complete. Cached payloads and computed
 * results must be dense integer maps in `-1200..0`; corrupt or invalid payloads
 * are regenerated atomically. A hit performs no fingerprint, probe or media
 * analysis when `assetFingerprint` is supplied.
 */
export async function cachedEnergyMap(
  sourcePath: string,
  options: CachedEnergyMapOptions,
): Promise<EnergyMap> {
  const { base, record } = validateCachedBase(sourcePath, options);
  let computeFn: (sourcePath: string, options?: AudioAnalysisOptions) => Promise<EnergyMap> =
    mediaComputeEnergyMap;
  if (record.computeEnergyMap !== undefined) {
    if (typeof record.computeEnergyMap !== 'function') throw invalidOptions();
    computeFn = record.computeEnergyMap as (
      sourcePath: string,
      options?: AudioAnalysisOptions,
    ) => Promise<EnergyMap>;
  }
  let probeOption: ProbeResult | undefined;
  if (record.probe !== undefined) {
    const parsed = validateProbeValue(record.probe);
    if (parsed === null) throw invalidOptions();
    probeOption = record.probe as ProbeResult;
  }
  const { outDir, assetFingerprint, fingerprintFn, signal, progress } = base;
  const signalOption = signal === undefined ? {} : { signal };

  try {
    throwIfPipelineAborted(signal);
    const fp =
      assetFingerprint ??
      (await fingerprintSource(sourcePath, {
        fingerprint: fingerprintFn,
        progress,
        ...signalOption,
      }));
    throwIfPipelineAborted(signal);

    const paramsHash = energyParamsHash(fp);
    const store = new ArtifactStore(outDir);
    progress.begin('energy');
    throwIfPipelineAborted(signal);
    const cached: { value: EnergyMap | undefined } = { value: undefined };
    const lookup = await store.lookup({
      assetFingerprint: fp,
      kind: 'energy',
      paramsHash,
      validatePayload: async (dir) => {
        const value = await readEnergyPayload(dir);
        if (value === null) return false;
        cached.value = value;
        return true;
      },
    });
    if (lookup.hit && cached.value !== undefined) {
      throwIfPipelineAborted(signal);
      progress.reused('energy');
      return cached.value;
    }
    throwIfPipelineAborted(signal);

    const analysisOptions: AudioAnalysisOptions = {
      ...(probeOption === undefined ? {} : { probe: probeOption }),
      ...signalOption,
    };
    let raw: unknown;
    try {
      raw = await computeFn(sourcePath, analysisOptions);
    } catch (error) {
      throw mapPipelineError(error, {
        ...signalOption,
        fallbackMessage: 'The audio energy map could not be computed.',
        fallbackReason: 'energy analysis failed',
      });
    }
    throwIfPipelineAborted(signal);
    const result = validateEnergyValue(raw);
    if (result === null) throw invalidEnergyMap();
    progress.progress('energy', 0.5);
    await store.publish({
      assetFingerprint: fp,
      kind: 'energy',
      paramsHash,
      files: [{ name: ENERGY_FILE, data: canonicalJson(result) }],
      ...signalOption,
    });
    throwIfPipelineAborted(signal);
    progress.done('energy');
    return result;
  } catch (error) {
    throw mapPipelineError(error, {
      ...signalOption,
      fallbackMessage: 'The audio energy map could not be computed.',
      fallbackReason: 'energy analysis failed',
    });
  }
}
