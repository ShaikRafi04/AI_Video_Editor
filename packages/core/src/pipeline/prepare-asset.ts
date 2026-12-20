import { lstat, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AveError } from '@ave/schema';
import {
  makeProxy as mediaMakeProxy,
  makeThumbnails as mediaMakeThumbnails,
  makeWaveform as mediaMakeWaveform,
  normalizeCfr as mediaNormalizeCfr,
  selectTargetFps,
  type AudioAnalysisOptions,
  type EnergyMap,
  type MakeProxyOptions,
  type MakeThumbnailsOptions,
  type NormalizeCfrOptions,
  type NormalizeCfrResult,
  type ProbeOptions,
  type ProbeResult,
  type Thumbnail,
  type Waveform,
  type WaveformLevel,
} from '@ave/media';
import { ArtifactStore } from './artifact-store.js';
import {
  cachedEnergyMap,
  cachedProbe,
  energyParamsHash,
  fingerprintSource,
  probeParamsHash,
} from './cached-media.js';
import { canonicalJson, computeParamsHash, deriveAssetId } from './canonical.js';
import { mapPipelineError, throwIfPipelineAborted } from './errors.js';
import {
  createProgressTracker,
  type PipelineProgressHandler,
  type PipelineProgressTracker,
  type PipelineStage,
} from './progress.js';
import { PIPELINE_VERSION, type ArtifactKind, type ArtifactManifest } from './types.js';

const HASH_PATTERN = /^[a-f0-9]{64}$/;
const THUMBNAIL_NAME = /^t_\d{5}\.jpg$/;
const DEFAULT_THUMBNAIL_INTERVAL_SEC = 10;
const PROBE_FILE = 'probe.json';
const NORMALIZED_FILE = 'normalized.mp4';
const PROXY_FILE = 'proxy.mp4';
const WAVEFORM_FILE = 'waveform.json';
const ENERGY_FILE = 'energy.json';

type FingerprintFn = (filePath: string) => Promise<string>;
type ProbeFn = (filePath: string, options?: ProbeOptions) => Promise<ProbeResult>;
type NormalizeCfrFn = (
  sourcePath: string,
  outPath: string,
  options?: NormalizeCfrOptions,
) => Promise<NormalizeCfrResult>;
type MakeProxyFn = (
  sourcePath: string,
  outPath: string,
  options?: MakeProxyOptions,
) => Promise<ProbeResult>;
type MakeThumbnailsFn = (
  sourcePath: string,
  outDir: string,
  options?: MakeThumbnailsOptions,
) => Promise<Thumbnail[]>;
type MakeWaveformFn = (
  sourcePath: string,
  outPath: string,
  options?: AudioAnalysisOptions,
) => Promise<Waveform>;
type ComputeEnergyMapFn = (
  sourcePath: string,
  options?: AudioAnalysisOptions,
) => Promise<EnergyMap>;

/** Options for {@link prepareAsset}; all media functions are injectable for tests. */
export interface PrepareAssetOptions {
  /** Output folder for cached artifacts. Created only when an artifact is published. */
  outDir: string;
  /** Known asset fingerprint; skips fingerprinting when supplied. */
  assetFingerprint?: string;
  fingerprint?: FingerprintFn;
  probe?: ProbeFn;
  normalizeCfr?: NormalizeCfrFn;
  makeProxy?: MakeProxyFn;
  makeThumbnails?: MakeThumbnailsFn;
  makeWaveform?: MakeWaveformFn;
  computeEnergyMap?: ComputeEnergyMapFn;
  /** Thumbnail spacing in seconds; integer `1..3600`, default `10`. */
  thumbnailIntervalSec?: number;
  signal?: AbortSignal;
  onProgress?: PipelineProgressHandler;
}

/** Handle to one cached artifact produced during asset preparation. */
export interface PrepareArtifactHandle {
  paramsHash: string;
  dir: string;
  /** True when a complete validated artifact was reused without media work. */
  reused: boolean;
  /** Absolute payload file paths in manifest name order. */
  files: readonly string[];
  /** Single payload path for single-file artifacts, otherwise `null`. */
  filePath: string | null;
}

/** Result of {@link prepareAsset}. `null` stage handles are not applicable to the source. */
export interface PrepareAssetResult {
  assetId: string;
  fingerprint: string;
  probe: ProbeResult;
  probeArtifact: PrepareArtifactHandle;
  normalize: PrepareArtifactHandle | null;
  proxy: PrepareArtifactHandle | null;
  thumbnails: PrepareArtifactHandle | null;
  waveform: PrepareArtifactHandle | null;
  energy: PrepareArtifactHandle | null;
}

interface ValidatedPrepareOptions {
  outDir: string;
  assetFingerprint: string | undefined;
  fingerprint: FingerprintFn | undefined;
  probe: ProbeFn | undefined;
  normalizeCfr: NormalizeCfrFn;
  makeProxy: MakeProxyFn;
  makeThumbnails: MakeThumbnailsFn;
  makeWaveform: MakeWaveformFn;
  computeEnergyMap: ComputeEnergyMapFn | undefined;
  thumbnailIntervalSec: number;
  signal: AbortSignal | undefined;
  progress: PipelineProgressTracker;
}

interface ArtifactContext {
  store: ArtifactStore;
  assetFingerprint: string;
  signal: AbortSignal | undefined;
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

function invalidOptions(): AveError {
  return new AveError('E_INTERNAL', 'The pipeline options are invalid.', {
    reason: 'invalid options',
  });
}

function invalidOutput(): AveError {
  return new AveError('E_INTERNAL', 'A stage output is invalid.', { reason: 'invalid output' });
}

function invalidThumbnails(): AveError {
  return new AveError('E_INTERNAL', 'The thumbnail result is invalid.', {
    reason: 'invalid thumbnails',
  });
}

function invalidWaveform(): AveError {
  return new AveError('E_INTERNAL', 'The waveform is invalid.', { reason: 'invalid waveform' });
}

function noMediaStreams(): AveError {
  return new AveError('E_MEDIA_UNSUPPORTED', 'This file cannot be edited yet.', {
    reason: 'no media streams',
  });
}

function invalidThumbnailInterval(): AveError {
  return new AveError('E_INTERNAL', 'The thumbnail interval is invalid.', {
    reason: 'invalid thumbnail interval',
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

function optionalFunction<T>(value: unknown): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'function') throw invalidOptions();
  return value as unknown as T;
}

function validatePrepareOptions(sourcePath: unknown, options: unknown): ValidatedPrepareOptions {
  try {
    if (!isNonBlankPath(sourcePath) || !isPlainRecord(options)) throw invalidOptions();
    const outDir = options.outDir;
    if (!isNonBlankPath(outDir)) throw invalidOptions();
    const assetFingerprint = options.assetFingerprint;
    if (assetFingerprint !== undefined && !isHash(assetFingerprint)) throw invalidOptions();
    const thumbnailIntervalSec = options.thumbnailIntervalSec;
    if (
      thumbnailIntervalSec !== undefined &&
      (typeof thumbnailIntervalSec !== 'number' ||
        !Number.isInteger(thumbnailIntervalSec) ||
        thumbnailIntervalSec < 1 ||
        thumbnailIntervalSec > 3600)
    ) {
      throw invalidOptions();
    }
    const signal = options.signal;
    if (signal !== undefined && !(signal instanceof AbortSignal)) throw invalidOptions();
    const onProgress = options.onProgress;
    if (onProgress !== undefined && typeof onProgress !== 'function') throw invalidOptions();
    return {
      outDir,
      assetFingerprint,
      fingerprint: optionalFunction<FingerprintFn>(options.fingerprint),
      probe: optionalFunction<ProbeFn>(options.probe),
      normalizeCfr: optionalFunction<NormalizeCfrFn>(options.normalizeCfr) ?? mediaNormalizeCfr,
      makeProxy: optionalFunction<MakeProxyFn>(options.makeProxy) ?? mediaMakeProxy,
      makeThumbnails:
        optionalFunction<MakeThumbnailsFn>(options.makeThumbnails) ?? mediaMakeThumbnails,
      makeWaveform: optionalFunction<MakeWaveformFn>(options.makeWaveform) ?? mediaMakeWaveform,
      computeEnergyMap: optionalFunction<ComputeEnergyMapFn>(options.computeEnergyMap),
      thumbnailIntervalSec: thumbnailIntervalSec ?? DEFAULT_THUMBNAIL_INTERVAL_SEC,
      signal,
      progress: createProgressTracker(onProgress as PipelineProgressHandler | undefined),
    };
  } catch (error) {
    if (error instanceof AveError) throw error;
    throw invalidOptions();
  }
}

function signalOptions(signal: AbortSignal | undefined): { signal?: AbortSignal } {
  return signal === undefined ? {} : { signal };
}

function stageFailure(
  error: unknown,
  signal: AbortSignal | undefined,
  fallbackMessage: string,
  fallbackReason: string,
): AveError {
  return mapPipelineError(error, { ...signalOptions(signal), fallbackMessage, fallbackReason });
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code: unknown = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Deterministic params hash for the cached `normalize` artifact, including its
 * probe dependency hash.
 */
export function normalizeParamsHash(assetFingerprint: string): string {
  return computeParamsHash({
    pipelineVersion: PIPELINE_VERSION,
    kind: 'normalize',
    assetFingerprint,
    dependencyHashes: [probeParamsHash(assetFingerprint)],
  });
}

/** Deterministic params hash for the cached `proxy` artifact (CFR or VFR upstream). */
export function proxyParamsHash(assetFingerprint: string, normalizeHash?: string): string {
  return computeParamsHash({
    pipelineVersion: PIPELINE_VERSION,
    kind: 'proxy',
    assetFingerprint,
    dependencyHashes: [
      probeParamsHash(assetFingerprint),
      ...(normalizeHash === undefined ? [] : [normalizeHash]),
    ],
  });
}

/** Deterministic params hash for `thumbnails`, including interval and upstream hashes. */
export function thumbnailsParamsHash(
  assetFingerprint: string,
  intervalSec = DEFAULT_THUMBNAIL_INTERVAL_SEC,
  normalizeHash?: string,
): string {
  if (!Number.isInteger(intervalSec) || intervalSec < 1 || intervalSec > 3600) {
    throw invalidThumbnailInterval();
  }
  return computeParamsHash({
    pipelineVersion: PIPELINE_VERSION,
    kind: 'thumbnails',
    assetFingerprint,
    stageParams: { intervalSec },
    dependencyHashes: [
      probeParamsHash(assetFingerprint),
      ...(normalizeHash === undefined ? [] : [normalizeHash]),
    ],
  });
}

/** Deterministic params hash for the cached `waveform` artifact and probe dependency. */
export function waveformParamsHash(assetFingerprint: string): string {
  return computeParamsHash({
    pipelineVersion: PIPELINE_VERSION,
    kind: 'waveform',
    assetFingerprint,
    dependencyHashes: [probeParamsHash(assetFingerprint)],
  });
}

function tapProgress(
  progress: PipelineProgressTracker,
  stage: PipelineStage,
): { tracker: PipelineProgressTracker; wasReused: () => boolean } {
  let reused = false;
  return {
    tracker: {
      begin: (value) => progress.begin(value),
      progress: (value, amount) => progress.progress(value, amount),
      reused: (value) => {
        if (value === stage) reused = true;
        progress.reused(value);
      },
      done: (value) => progress.done(value),
    },
    wasReused: () => reused,
  };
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

function singleFileValidator(name: string): (dir: string, manifest: ArtifactManifest) => boolean {
  return (_dir, manifest) => hasSingleFile(manifest, name);
}

function validateThumbnailManifest(_dir: string, manifest: ArtifactManifest): boolean {
  if (manifest.files.length === 0) return false;
  let previousName: string | undefined;
  for (const file of manifest.files) {
    if (
      !THUMBNAIL_NAME.test(file.name) ||
      !Number.isSafeInteger(file.bytes) ||
      file.bytes <= 0 ||
      (previousName !== undefined && !(previousName < file.name))
    ) {
      return false;
    }
    previousName = file.name;
  }
  return true;
}

function validateWaveformSamples(value: unknown): number[] | null {
  if (!Array.isArray(value) || Object.getOwnPropertySymbols(value).length > 0) return null;
  const samples: number[] = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) return null;
    const entry: unknown = value[index];
    if (
      typeof entry !== 'number' ||
      !Number.isFinite(entry) ||
      entry < -1 ||
      entry > 1 ||
      Object.is(entry, -0)
    ) {
      return null;
    }
    samples.push(entry);
  }
  if (samples.length === 0) return null;
  return samples;
}

function validateWaveformValue(value: unknown): Waveform | null {
  if (!isPlainRecord(value)) return null;
  const keys = Object.keys(value);
  if (
    keys.length !== 2 ||
    Object.getOwnPropertySymbols(value).length > 0 ||
    !Object.hasOwn(value, 'sampleRate') ||
    !Object.hasOwn(value, 'levels') ||
    value.sampleRate !== 8000 ||
    !Array.isArray(value.levels) ||
    value.levels.length !== 2 ||
    Object.getOwnPropertySymbols(value.levels).length > 0
  ) {
    return null;
  }
  const levels: WaveformLevel[] = [];
  for (let index = 0; index < 2; index += 1) {
    if (!Object.hasOwn(value.levels, index)) return null;
    const entry: unknown = value.levels[index];
    if (!isPlainRecord(entry)) return null;
    const entryKeys = Object.keys(entry);
    const windowMs = index === 0 ? 10 : 100;
    if (
      entryKeys.length !== 3 ||
      Object.getOwnPropertySymbols(entry).length > 0 ||
      !Object.hasOwn(entry, 'windowMs') ||
      !Object.hasOwn(entry, 'min') ||
      !Object.hasOwn(entry, 'max') ||
      entry.windowMs !== windowMs
    ) {
      return null;
    }
    const min = validateWaveformSamples(entry.min);
    const max = validateWaveformSamples(entry.max);
    if (min === null || max === null || min.length !== max.length) return null;
    for (let sample = 0; sample < min.length; sample += 1) {
      const low = min[sample];
      const high = max[sample];
      if (low === undefined || high === undefined || low > high) return null;
    }
    levels.push({ windowMs, min, max });
  }
  const fine = levels[0];
  const coarse = levels[1];
  if (fine === undefined || coarse === undefined) return null;
  return { sampleRate: 8000, levels: [fine, coarse] };
}

async function validateWaveformCached(dir: string, manifest: ArtifactManifest): Promise<boolean> {
  if (!hasSingleFile(manifest, WAVEFORM_FILE)) return false;
  const raw = await readFile(path.join(dir, WAVEFORM_FILE), 'utf8');
  return validateWaveformValue(JSON.parse(raw) as unknown) !== null;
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
    ...signalOptions(signal),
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

function buildHandle(paramsHash: string, ready: ReadyArtifact): PrepareArtifactHandle {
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
): PrepareArtifactHandle {
  const filePath = path.join(dir, fileName);
  return { paramsHash, dir, reused, files: [filePath], filePath };
}

async function assertNonEmptyOutput(filePath: string): Promise<void> {
  const info = await lstat(filePath).catch(() => null);
  if (info?.isFile() !== true || info.size <= 0) throw invalidOutput();
}

function normalizedVideoProbe(probe: ProbeResult): ProbeResult {
  const video = probe.video;
  if (video === null || !video.isVfr) return probe;
  const rotated = video.rotationDeg === 90 || video.rotationDeg === 270;
  return {
    ...probe,
    video: {
      ...video,
      width: rotated ? video.height : video.width,
      height: rotated ? video.width : video.height,
      fps: selectTargetFps(video.fps),
      rotationDeg: 0,
      isVfr: false,
      codec: 'h264',
      pixFmt: 'yuv420p',
    },
  };
}

async function writeNormalizeToStage(
  stagingDir: string,
  sourcePath: string,
  probe: ProbeResult,
  signal: AbortSignal | undefined,
  progress: PipelineProgressTracker,
  writer: NormalizeCfrFn,
): Promise<readonly string[]> {
  const outPath = path.join(stagingDir, NORMALIZED_FILE);
  try {
    await writer(sourcePath, outPath, {
      ...signalOptions(signal),
      probe,
      onProgress: (value) => progress.progress('normalize', value),
    });
  } catch (error) {
    throw stageFailure(
      error,
      signal,
      'The normalized working copy could not be created.',
      'normalize failed',
    );
  }
  throwIfPipelineAborted(signal);
  await assertNonEmptyOutput(outPath);
  return [NORMALIZED_FILE];
}

async function writeProxyToStage(
  stagingDir: string,
  sourcePath: string,
  probe: ProbeResult,
  signal: AbortSignal | undefined,
  progress: PipelineProgressTracker,
  writer: MakeProxyFn,
): Promise<readonly string[]> {
  const outPath = path.join(stagingDir, PROXY_FILE);
  try {
    await writer(sourcePath, outPath, {
      ...signalOptions(signal),
      probe,
      onProgress: (value) => progress.progress('proxy', value),
    });
  } catch (error) {
    throw stageFailure(error, signal, 'The proxy could not be created.', 'proxy failed');
  }
  throwIfPipelineAborted(signal);
  await assertNonEmptyOutput(outPath);
  return [PROXY_FILE];
}

async function writeThumbnailsToStage(
  stagingDir: string,
  sourcePath: string,
  probe: ProbeResult,
  intervalSec: number,
  signal: AbortSignal | undefined,
  progress: PipelineProgressTracker,
  writer: MakeThumbnailsFn,
): Promise<readonly string[]> {
  let produced: unknown;
  try {
    produced = await writer(sourcePath, stagingDir, {
      ...signalOptions(signal),
      probe,
      intervalSec,
      onProgress: (value) => progress.progress('thumbnails', value),
    });
  } catch (error) {
    throw stageFailure(error, signal, 'The thumbnails could not be created.', 'thumbnails failed');
  }
  throwIfPipelineAborted(signal);
  if (!Array.isArray(produced) || produced.length === 0) throw invalidThumbnails();
  const names: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < produced.length; index += 1) {
    if (!(index in produced)) throw invalidThumbnails();
    const entry: unknown = produced[index];
    if (!isPlainRecord(entry)) throw invalidThumbnails();
    const filePath: unknown = entry.path;
    if (typeof filePath !== 'string' || filePath.trim() === '') throw invalidThumbnails();
    const name = path.basename(filePath);
    if (!THUMBNAIL_NAME.test(name) || seen.has(name)) throw invalidThumbnails();
    seen.add(name);
    names.push(name);
  }
  names.sort();
  for (const name of names) {
    await assertNonEmptyOutput(path.join(stagingDir, name));
  }
  return names;
}

async function writeWaveformToStage(
  stagingDir: string,
  sourcePath: string,
  probe: ProbeResult,
  signal: AbortSignal | undefined,
  progress: PipelineProgressTracker,
  writer: MakeWaveformFn,
): Promise<readonly string[]> {
  const outPath = path.join(stagingDir, WAVEFORM_FILE);
  let raw: unknown;
  try {
    raw = await writer(sourcePath, outPath, { ...signalOptions(signal), probe });
  } catch (error) {
    throw stageFailure(error, signal, 'The waveform could not be created.', 'waveform failed');
  }
  throwIfPipelineAborted(signal);
  let text: string | null = null;
  try {
    text = await readFile(outPath, 'utf8');
  } catch (error) {
    if (errnoCode(error) !== 'ENOENT') {
      throw stageFailure(error, signal, 'The waveform could not be created.', 'waveform failed');
    }
  }
  let waveform: Waveform | null;
  if (text === null) {
    waveform = validateWaveformValue(raw);
    if (waveform === null) throw invalidWaveform();
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw invalidWaveform();
    }
    waveform = validateWaveformValue(parsed);
    if (waveform === null) throw invalidWaveform();
  }
  const canonical = canonicalJson(waveform);
  if (text !== canonical) await writeFile(outPath, canonical, 'utf8');
  throwIfPipelineAborted(signal);
  progress.progress('waveform', 0.5);
  return [WAVEFORM_FILE];
}

/**
 * Prepare all cached media artifacts for one source. Fingerprints and probes
 * the source first, rejects sources with neither video nor audio, normalizes
 * VFR video into a CFR working copy, then produces proxy, thumbnails, waveform
 * and energy artifacts according to the available streams. Video encoding
 * stages write directly into the artifact store's private staging directory;
 * complete cached artifacts are reused without media work.
 */
export async function prepareAsset(
  sourcePath: string,
  options: PrepareAssetOptions,
): Promise<PrepareAssetResult> {
  const config = validatePrepareOptions(sourcePath, options);
  const { outDir, signal, progress } = config;
  try {
    throwIfPipelineAborted(signal);
    let fingerprint = config.assetFingerprint;
    if (fingerprint === undefined) {
      fingerprint = await fingerprintSource(sourcePath, {
        ...(config.fingerprint === undefined ? {} : { fingerprint: config.fingerprint }),
        ...signalOptions(signal),
        progress,
      });
    }
    throwIfPipelineAborted(signal);
    const fp = fingerprint;

    const probeTap = tapProgress(progress, 'probe');
    const probe = await cachedProbe(sourcePath, {
      outDir,
      assetFingerprint: fp,
      ...(config.probe === undefined ? {} : { probe: config.probe }),
      ...signalOptions(signal),
      progress: probeTap.tracker,
    });
    throwIfPipelineAborted(signal);
    if (probe.video === null && probe.audio === null) throw noMediaStreams();

    const store = new ArtifactStore(outDir);
    const probeHash = probeParamsHash(fp);
    const probeDir = store.artifactDir(fp, 'probe', probeHash);
    const probeHandle = singleHandle(probeHash, probeDir, probeTap.wasReused(), PROBE_FILE);
    const context: ArtifactContext = { store, assetFingerprint: fp, signal, progress };

    let normalizeHandle: PrepareArtifactHandle | null = null;
    let proxyHandle: PrepareArtifactHandle | null = null;
    let thumbnailsHandle: PrepareArtifactHandle | null = null;
    let videoInputPath = sourcePath;

    if (probe.video !== null) {
      let videoProbe = probe;
      if (probe.video.isVfr) {
        const paramsHash = normalizeParamsHash(fp);
        const ready = await ensureCachedArtifact(context, {
          stage: 'normalize',
          kind: 'normalize',
          paramsHash,
          dependencies: [probeHash],
          validateCached: singleFileValidator(NORMALIZED_FILE),
          writeFiles: (stagingDir) =>
            writeNormalizeToStage(
              stagingDir,
              sourcePath,
              probe,
              signal,
              progress,
              config.normalizeCfr,
            ),
        });
        normalizeHandle = buildHandle(paramsHash, ready);
        if (normalizeHandle.filePath === null) throw invalidOutput();
        videoInputPath = normalizeHandle.filePath;
        videoProbe = normalizedVideoProbe(probe);
      }

      const normalizeHash = normalizeHandle?.paramsHash;
      const videoDependencies =
        normalizeHash === undefined ? [probeHash] : [probeHash, normalizeHash];
      const proxyHash = proxyParamsHash(fp, normalizeHash);
      const proxyReady = await ensureCachedArtifact(context, {
        stage: 'proxy',
        kind: 'proxy',
        paramsHash: proxyHash,
        dependencies: videoDependencies,
        validateCached: singleFileValidator(PROXY_FILE),
        writeFiles: (stagingDir) =>
          writeProxyToStage(
            stagingDir,
            videoInputPath,
            videoProbe,
            signal,
            progress,
            config.makeProxy,
          ),
      });
      proxyHandle = buildHandle(proxyHash, proxyReady);

      const thumbnailHash = thumbnailsParamsHash(fp, config.thumbnailIntervalSec, normalizeHash);
      const thumbnailReady = await ensureCachedArtifact(context, {
        stage: 'thumbnails',
        kind: 'thumbnails',
        paramsHash: thumbnailHash,
        dependencies: videoDependencies,
        validateCached: validateThumbnailManifest,
        writeFiles: (stagingDir) =>
          writeThumbnailsToStage(
            stagingDir,
            videoInputPath,
            videoProbe,
            config.thumbnailIntervalSec,
            signal,
            progress,
            config.makeThumbnails,
          ),
      });
      thumbnailsHandle = buildHandle(thumbnailHash, thumbnailReady);
    }

    let waveformHandle: PrepareArtifactHandle | null = null;
    let energyHandle: PrepareArtifactHandle | null = null;
    if (probe.audio !== null) {
      const waveformHash = waveformParamsHash(fp);
      const waveformReady = await ensureCachedArtifact(context, {
        stage: 'waveform',
        kind: 'waveform',
        paramsHash: waveformHash,
        dependencies: [probeHash],
        validateCached: validateWaveformCached,
        writeFiles: (stagingDir) =>
          writeWaveformToStage(
            stagingDir,
            sourcePath,
            probe,
            signal,
            progress,
            config.makeWaveform,
          ),
      });
      waveformHandle = buildHandle(waveformHash, waveformReady);

      const energyTap = tapProgress(progress, 'energy');
      await cachedEnergyMap(sourcePath, {
        outDir,
        assetFingerprint: fp,
        probe,
        ...(config.computeEnergyMap === undefined
          ? {}
          : { computeEnergyMap: config.computeEnergyMap }),
        ...signalOptions(signal),
        progress: energyTap.tracker,
      });
      throwIfPipelineAborted(signal);
      const energyHash = energyParamsHash(fp);
      const energyDir = store.artifactDir(fp, 'energy', energyHash);
      energyHandle = singleHandle(energyHash, energyDir, energyTap.wasReused(), ENERGY_FILE);
    }

    return {
      assetId: deriveAssetId(fp),
      fingerprint: fp,
      probe,
      probeArtifact: probeHandle,
      normalize: normalizeHandle,
      proxy: proxyHandle,
      thumbnails: thumbnailsHandle,
      waveform: waveformHandle,
      energy: energyHandle,
    };
  } catch (error) {
    throw mapPipelineError(error, {
      ...signalOptions(signal),
      fallbackMessage: 'The asset could not be prepared.',
      fallbackReason: 'prepare failed',
    });
  }
}
