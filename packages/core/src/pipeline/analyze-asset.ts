import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { AveError } from '@ave/schema';
import {
  detectFillers,
  detectStutters,
  segmentSentences,
  type FillerLanguage,
  type FillerLevel,
  type FillerMatch,
  type SentenceSpan,
  type StutterMatch,
} from '@ave/ai';
import { parseTranscript, type Transcript } from '@ave/asr';
import {
  silenceRanges,
  type AudioAnalysisOptions,
  type EnergyMap,
  type ProbeOptions,
  type ProbeResult,
  type SilenceRange,
} from '@ave/media';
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
import { mapPipelineError, throwIfPipelineAborted } from './errors.js';
import {
  createProgressTracker,
  type PipelineProgressHandler,
  type PipelineProgressTracker,
  type PipelineStage,
} from './progress.js';
import { MANIFEST_FILE, PIPELINE_VERSION, type ArtifactManifest } from './types.js';

const HASH_PATTERN = /^[a-f0-9]{64}$/;
const ANALYSIS_FILE = 'analysis.json';
const TRANSCRIPT_FILE = 'transcript.json';
const ANALYSIS_SCHEMA_VERSION = 1;
const DEFAULT_PAUSE_MS = 700;
const DEFAULT_MAX_WORDS = 30;
const DEFAULT_THRESHOLD_DB = -35;
const DEFAULT_MIN_DURATION_MS = 500;
const DEFAULT_FILLER_LEVEL: FillerLevel = 'standard';
const DEFAULT_MAX_GAP_MS = 400;
const DEFAULT_MAX_PHRASE_WORDS = 3;
const MIN_THRESHOLD_DB = -120;
const MAX_THRESHOLD_DB = 0;
const MAX_PHRASE_WORDS = 5;
const HI_LANGUAGE_PATTERN = /^hi(?:$|[-_])/i;
const EN_LANGUAGE_PATTERN = /^(?:en(?:$|[-_])|english$)/i;
const SENTENCE_ID_PATTERN = /^s\d{3,5}$/;
const ANALYSIS_KEYS = [
  'assetId',
  'durationUs',
  'fillers',
  'fingerprint',
  'schemaVersion',
  'sentences',
  'silences',
  'stutters',
  'transcriptId',
  'transcriptParamsHash',
] as const;

type FingerprintFn = (filePath: string) => Promise<string>;
type ProbeFn = (filePath: string, options?: ProbeOptions) => Promise<ProbeResult>;
type ComputeEnergyMapFn = (
  sourcePath: string,
  options?: AudioAnalysisOptions,
) => Promise<EnergyMap>;

/** Options for {@link analyzeAsset}. All media helpers are injectable for tests. */
export interface AnalyzeAssetOptions {
  /** Output folder for cached artifacts. Created only when an artifact is published. */
  outDir: string;
  /** Known asset fingerprint; skips fingerprinting when supplied. */
  assetFingerprint?: string;
  fingerprint?: FingerprintFn;
  probe?: ProbeFn;
  computeEnergyMap?: ComputeEnergyMapFn;
  /**
   * Explicit transcript and its lowercase 64-hex params hash. When omitted, the
   * single cached transcript under `outDir` is discovered.
   */
  transcript?: ExplicitTranscript;
  /** Sentence segmentation overrides. */
  sentences?: AnalyzeSentencesOptions;
  /** Silence range overrides. */
  silences?: AnalyzeSilencesOptions;
  /** Filler detection overrides. */
  fillers?: AnalyzeFillersOptions;
  /** Stutter detection overrides. */
  stutters?: AnalyzeStuttersOptions;
  signal?: AbortSignal;
  onProgress?: PipelineProgressHandler;
}

/** Explicit transcript input accepted by {@link analyzeAsset}. */
export interface ExplicitTranscript {
  /** Transcript payload validated with `parseTranscript`. */
  transcript: Transcript;
  /** Lowercase 64-hex transcript params hash. */
  transcriptParamsHash: string;
}

/** Sentence segmentation overrides for {@link analyzeAsset}. */
export interface AnalyzeSentencesOptions {
  /** Pause threshold in milliseconds; non-negative safe integer, default `700`. */
  pauseMs?: number;
  /** Maximum words per sentence; positive safe integer, default `30`. */
  maxWords?: number;
}

/** Silence range overrides for {@link analyzeAsset}. */
export interface AnalyzeSilencesOptions {
  /** dBFS threshold in `[-120, 0]`, default `-35`. */
  thresholdDb?: number;
  /** Minimum silence duration in milliseconds; positive safe integer, default `500`. */
  minDurationMs?: number;
}

/** Filler detection overrides for {@link analyzeAsset}. */
export interface AnalyzeFillersOptions {
  /** Filler strictness, default `'standard'`. */
  level?: FillerLevel;
  /** Override the language inferred from `transcript.language`. */
  language?: FillerLanguage;
}

/** Stutter detection overrides for {@link analyzeAsset}. */
export interface AnalyzeStuttersOptions {
  /** Maximum linking gap in milliseconds; positive safe integer, default `400`. */
  maxGapMs?: number;
  /** Maximum phrase length in words (`1..5`), default `3`. */
  maxPhraseWords?: number;
}

/** Inputs for {@link analysisParamsHash}. */
export interface AnalysisParamsHashOptions {
  transcriptParamsHash: string;
  /** Transcript language used to infer the filler lexicon when not overridden. */
  transcriptLanguage: string;
  sentences?: AnalyzeSentencesOptions;
  silences?: AnalyzeSilencesOptions;
  fillers?: AnalyzeFillersOptions;
  stutters?: AnalyzeStuttersOptions;
}

/** Canonical sorted-key payload stored in `analysis.json`. */
export interface AnalysisPayload {
  assetId: string;
  durationUs: number;
  fillers: FillerMatch[];
  fingerprint: string;
  schemaVersion: 1;
  sentences: SentenceSpan[];
  silences: SilenceRange[];
  stutters: StutterMatch[];
  transcriptId: string;
  transcriptParamsHash: string;
}

/** Handle to one cached analysis artifact. */
export interface AnalysisArtifactHandle {
  paramsHash: string;
  dir: string;
  /** True when a complete validated artifact was reused without stage work. */
  reused: boolean;
  /** Absolute payload file paths in manifest name order. */
  files: readonly string[];
  /** Single payload path for single-file artifacts, otherwise `null`. */
  filePath: string | null;
}

/** Result of {@link analyzeAsset}. */
export interface AnalyzeAssetResult {
  /** `'reused'` on a validated analysis cache hit, otherwise `'analyzed'`. */
  status: 'reused' | 'analyzed';
  reused: boolean;
  assetId: string;
  fingerprint: string;
  transcriptId: string;
  transcriptParamsHash: string;
  analysis: AnalysisPayload;
  analysisArtifact: AnalysisArtifactHandle;
}

/** One validated cached transcript discovered by {@link findCachedTranscripts}. */
export interface CachedTranscript {
  transcriptId: string;
  transcriptParamsHash: string;
  transcript: Transcript;
  dir: string;
  filePath: string;
}

interface ResolvedSentences {
  pauseMs: number;
  maxWords: number;
}

interface ResolvedSilences {
  thresholdDb: number;
  minDurationMs: number;
}

interface ResolvedFillers {
  level: FillerLevel;
  language: FillerLanguage | null;
}

interface ResolvedStutters {
  maxGapMs: number;
  maxPhraseWords: number;
}

interface ResolvedAnalysisParams {
  sentences: ResolvedSentences;
  silences: ResolvedSilences;
  fillers: ResolvedFillers;
  stutters: ResolvedStutters;
}

interface ParsedFillers {
  level: FillerLevel;
  language: FillerLanguage | undefined;
}

interface ValidatedAnalyzeOptions {
  sourcePath: string;
  outDir: string;
  assetFingerprint: string | undefined;
  fingerprint: FingerprintFn | undefined;
  probe: ProbeFn | undefined;
  computeEnergyMap: ComputeEnergyMapFn | undefined;
  transcript: ExplicitTranscript | undefined;
  sentences: ResolvedSentences;
  silences: ResolvedSilences;
  fillers: ParsedFillers;
  stutters: ResolvedStutters;
  signal: AbortSignal | undefined;
  progress: PipelineProgressTracker;
}

interface AnalysisExpectations {
  assetId: string;
  fingerprint: string;
  transcriptId: string;
  transcriptParamsHash: string;
  wordCount: number;
}

function invalidOptions(): AveError {
  return new AveError('E_INTERNAL', 'Invalid analysis options', {
    reason: 'invalid analysis options',
  });
}

function missingTranscript(): AveError {
  return new AveError('E_INTERNAL', 'Run transcribe first', { reason: 'missing transcript' });
}

function ambiguousTranscript(): AveError {
  return new AveError('E_INTERNAL', 'More than one transcript is available', {
    reason: 'ambiguous transcript',
  });
}

function unsupportedNoAudio(): AveError {
  return new AveError('E_MEDIA_UNSUPPORTED', 'This file cannot be edited yet.', {
    reason: 'no audio stream',
  });
}

function transcriptDiscoveryFailed(): AveError {
  return new AveError('E_INTERNAL', 'Cached transcripts could not be read.', {
    reason: 'transcript discovery failed',
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isDenseArray(value: unknown): value is unknown[] {
  if (!Array.isArray(value) || Object.getOwnPropertySymbols(value).length > 0) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) return false;
  }
  return true;
}

function isNonBlankPath(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !value.includes('\0');
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && HASH_PATTERN.test(value);
}

function isNonNegInt(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
  );
}

function own(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function assertAllowedKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.getOwnPropertySymbols(record).length > 0) throw invalidOptions();
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw invalidOptions();
  }
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  if (Object.getOwnPropertySymbols(record).length > 0) return false;
  if (Object.keys(record).length !== keys.length) return false;
  return keys.every((key) => Object.hasOwn(record, key));
}

function optionalFunction<T>(value: unknown): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'function') throw invalidOptions();
  return value as unknown as T;
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function resolveSentences(value: unknown): ResolvedSentences {
  if (value === undefined) return { pauseMs: DEFAULT_PAUSE_MS, maxWords: DEFAULT_MAX_WORDS };
  if (!isPlainRecord(value)) throw invalidOptions();
  assertAllowedKeys(value, ['pauseMs', 'maxWords']);
  const rawPauseMs = own(value, 'pauseMs');
  let pauseMs = DEFAULT_PAUSE_MS;
  if (rawPauseMs !== undefined) {
    if (!isNonNegInt(rawPauseMs)) throw invalidOptions();
    pauseMs = normalizeZero(rawPauseMs);
  }
  const rawMaxWords = own(value, 'maxWords');
  let maxWords = DEFAULT_MAX_WORDS;
  if (rawMaxWords !== undefined) {
    if (!isNonNegInt(rawMaxWords) || rawMaxWords < 1) throw invalidOptions();
    maxWords = rawMaxWords;
  }
  return { pauseMs, maxWords };
}

function resolveSilences(value: unknown): ResolvedSilences {
  if (value === undefined) {
    return { thresholdDb: DEFAULT_THRESHOLD_DB, minDurationMs: DEFAULT_MIN_DURATION_MS };
  }
  if (!isPlainRecord(value)) throw invalidOptions();
  assertAllowedKeys(value, ['thresholdDb', 'minDurationMs']);
  const rawThresholdDb = own(value, 'thresholdDb');
  let thresholdDb = DEFAULT_THRESHOLD_DB;
  if (rawThresholdDb !== undefined) {
    if (
      typeof rawThresholdDb !== 'number' ||
      !Number.isFinite(rawThresholdDb) ||
      rawThresholdDb < MIN_THRESHOLD_DB ||
      rawThresholdDb > MAX_THRESHOLD_DB
    ) {
      throw invalidOptions();
    }
    thresholdDb = normalizeZero(rawThresholdDb);
  }
  const rawMinDurationMs = own(value, 'minDurationMs');
  let minDurationMs = DEFAULT_MIN_DURATION_MS;
  if (rawMinDurationMs !== undefined) {
    if (!isNonNegInt(rawMinDurationMs) || rawMinDurationMs < 1) throw invalidOptions();
    minDurationMs = rawMinDurationMs;
  }
  return { thresholdDb, minDurationMs };
}

function parseFillers(value: unknown): ParsedFillers {
  if (value === undefined) {
    return { level: DEFAULT_FILLER_LEVEL, language: undefined };
  }
  if (!isPlainRecord(value)) throw invalidOptions();
  assertAllowedKeys(value, ['level', 'language']);
  const rawLevel = own(value, 'level');
  let level: FillerLevel = DEFAULT_FILLER_LEVEL;
  if (rawLevel !== undefined) {
    if (rawLevel !== 'off' && rawLevel !== 'standard' && rawLevel !== 'aggressive') {
      throw invalidOptions();
    }
    level = rawLevel;
  }
  const rawLanguage = own(value, 'language');
  let language: FillerLanguage | undefined;
  if (rawLanguage !== undefined) {
    if (rawLanguage !== 'en' && rawLanguage !== 'hi') throw invalidOptions();
    language = rawLanguage;
  }
  return { level, language };
}

function resolveStutters(value: unknown): ResolvedStutters {
  if (value === undefined) {
    return { maxGapMs: DEFAULT_MAX_GAP_MS, maxPhraseWords: DEFAULT_MAX_PHRASE_WORDS };
  }
  if (!isPlainRecord(value)) throw invalidOptions();
  assertAllowedKeys(value, ['maxGapMs', 'maxPhraseWords']);
  const rawMaxGapMs = own(value, 'maxGapMs');
  let maxGapMs = DEFAULT_MAX_GAP_MS;
  if (rawMaxGapMs !== undefined) {
    if (!isNonNegInt(rawMaxGapMs) || rawMaxGapMs < 1) throw invalidOptions();
    maxGapMs = rawMaxGapMs;
  }
  const rawMaxPhraseWords = own(value, 'maxPhraseWords');
  let maxPhraseWords = DEFAULT_MAX_PHRASE_WORDS;
  if (rawMaxPhraseWords !== undefined) {
    if (
      !isNonNegInt(rawMaxPhraseWords) ||
      rawMaxPhraseWords < 1 ||
      rawMaxPhraseWords > MAX_PHRASE_WORDS
    ) {
      throw invalidOptions();
    }
    maxPhraseWords = rawMaxPhraseWords;
  }
  return { maxGapMs, maxPhraseWords };
}

function parseExplicitTranscript(value: unknown): ExplicitTranscript | undefined {
  if (value === undefined) return undefined;
  if (!isPlainRecord(value)) throw invalidOptions();
  assertAllowedKeys(value, ['transcript', 'transcriptParamsHash']);
  const transcriptParamsHash = own(value, 'transcriptParamsHash');
  if (!isHash(transcriptParamsHash)) throw invalidOptions();
  let transcript: Transcript;
  try {
    transcript = parseTranscript(own(value, 'transcript'));
  } catch {
    throw invalidOptions();
  }
  return { transcript, transcriptParamsHash };
}

function validateAnalyzeOptions(sourcePath: unknown, options: unknown): ValidatedAnalyzeOptions {
  try {
    if (!isNonBlankPath(sourcePath) || !isPlainRecord(options)) throw invalidOptions();
    assertAllowedKeys(options, [
      'outDir',
      'assetFingerprint',
      'fingerprint',
      'probe',
      'computeEnergyMap',
      'transcript',
      'sentences',
      'silences',
      'fillers',
      'stutters',
      'signal',
      'onProgress',
    ]);
    const outDir = own(options, 'outDir');
    if (!isNonBlankPath(outDir)) throw invalidOptions();
    const assetFingerprint = own(options, 'assetFingerprint');
    if (assetFingerprint !== undefined && !isHash(assetFingerprint)) throw invalidOptions();
    const rawSignal = own(options, 'signal');
    let signal: AbortSignal | undefined;
    if (rawSignal !== undefined) {
      if (!(rawSignal instanceof AbortSignal)) throw invalidOptions();
      signal = rawSignal;
    }
    const rawOnProgress = own(options, 'onProgress');
    if (rawOnProgress !== undefined && typeof rawOnProgress !== 'function') throw invalidOptions();
    return {
      sourcePath,
      outDir,
      assetFingerprint,
      fingerprint: optionalFunction<FingerprintFn>(own(options, 'fingerprint')),
      probe: optionalFunction<ProbeFn>(own(options, 'probe')),
      computeEnergyMap: optionalFunction<ComputeEnergyMapFn>(own(options, 'computeEnergyMap')),
      transcript: parseExplicitTranscript(own(options, 'transcript')),
      sentences: resolveSentences(own(options, 'sentences')),
      silences: resolveSilences(own(options, 'silences')),
      fillers: parseFillers(own(options, 'fillers')),
      stutters: resolveStutters(own(options, 'stutters')),
      signal,
      progress: createProgressTracker(rawOnProgress as PipelineProgressHandler | undefined),
    };
  } catch {
    throw invalidOptions();
  }
}

function inferFillerLanguage(language: string): FillerLanguage | null {
  if (HI_LANGUAGE_PATTERN.test(language)) return 'hi';
  if (EN_LANGUAGE_PATTERN.test(language)) return 'en';
  return null;
}

function computeAnalysisHash(
  assetFingerprint: string,
  transcriptParamsHash: string,
  resolved: ResolvedAnalysisParams,
): string {
  return computeParamsHash({
    pipelineVersion: PIPELINE_VERSION,
    kind: 'analysis',
    assetFingerprint,
    stageParams: {
      fillers: resolved.fillers,
      sentences: resolved.sentences,
      silences: resolved.silences,
      stutters: resolved.stutters,
    },
    dependencyHashes: [
      probeParamsHash(assetFingerprint),
      energyParamsHash(assetFingerprint),
      transcriptParamsHash,
    ],
  });
}

/**
 * Deterministic params hash for the cached `analysis` artifact. Resolved stage
 * defaults are canonicalized, filler language is inferred from
 * `transcriptLanguage` unless overridden, and dependencies are the probe,
 * energy and transcript params hashes. Invalid inputs throw fixed `E_INTERNAL`
 * errors without echoing values.
 */
export function analysisParamsHash(
  assetFingerprint: string,
  options: AnalysisParamsHashOptions,
): string {
  try {
    if (!isHash(assetFingerprint) || !isPlainRecord(options)) throw invalidOptions();
    assertAllowedKeys(options, [
      'transcriptParamsHash',
      'transcriptLanguage',
      'sentences',
      'silences',
      'fillers',
      'stutters',
    ]);
    const transcriptParamsHash = own(options, 'transcriptParamsHash');
    if (!isHash(transcriptParamsHash)) throw invalidOptions();
    const transcriptLanguage = own(options, 'transcriptLanguage');
    if (typeof transcriptLanguage !== 'string') throw invalidOptions();
    const sentences = resolveSentences(own(options, 'sentences'));
    const silences = resolveSilences(own(options, 'silences'));
    const fillers = parseFillers(own(options, 'fillers'));
    const stutters = resolveStutters(own(options, 'stutters'));
    return computeAnalysisHash(assetFingerprint, transcriptParamsHash, {
      sentences,
      silences,
      fillers: {
        level: fillers.level,
        language: fillers.language ?? inferFillerLanguage(transcriptLanguage),
      },
      stutters,
    });
  } catch {
    throw invalidOptions();
  }
}

function analysisDependencies(assetFingerprint: string, transcriptParamsHash: string): string[] {
  return [
    probeParamsHash(assetFingerprint),
    energyParamsHash(assetFingerprint),
    transcriptParamsHash,
  ].sort();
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

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code: unknown = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

async function readDependencyHashes(dir: string): Promise<string[] | null> {
  try {
    // Transcript artifacts depend on their chunk artifact, which is not part of
    // the discovery API, so read candidate dependencies for exact lookup.
    const raw = await readFile(path.join(dir, MANIFEST_FILE), 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
    if (!isPlainRecord(parsed)) return null;
    const dependencies = own(parsed, 'dependencies');
    if (!isDenseArray(dependencies)) return null;
    const hashes: string[] = [];
    for (const entry of dependencies) {
      if (!isHash(entry)) return null;
      hashes.push(entry);
    }
    return hashes;
  } catch {
    return null;
  }
}

async function readCachedTranscriptPayload(
  dir: string,
  assetFingerprint: string,
  transcriptParamsHash: string,
): Promise<Transcript | null> {
  try {
    const raw = await readFile(path.join(dir, TRANSCRIPT_FILE), 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
    const transcript = parseTranscript(parsed);
    if (
      transcript.assetId !== deriveAssetId(assetFingerprint) ||
      transcript.id !== deriveTranscriptId(assetFingerprint, transcriptParamsHash) ||
      transcript.paramsHash !== transcriptParamsHash
    ) {
      return null;
    }
    return transcript;
  } catch {
    return null;
  }
}

/**
 * Scan `outDir` for valid `<assetFingerprint>.transcript.<paramsHash>/`
 * artifacts through `ArtifactStore.lookup` and `parseTranscript`. Results are
 * sorted by `paramsHash` ascending; missing or unreadable directories yield an
 * empty list and corrupt artifacts are skipped.
 */
export async function findCachedTranscripts(
  outDir: string,
  assetFingerprint: string,
): Promise<CachedTranscript[]> {
  if (!isNonBlankPath(outDir) || !isHash(assetFingerprint)) throw invalidOptions();
  let entries;
  try {
    entries = await readdir(outDir, { withFileTypes: true });
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw transcriptDiscoveryFailed();
  }
  const prefix = `${assetFingerprint}.transcript.`;
  const candidates: { name: string; paramsHash: string }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!entry.name.startsWith(prefix)) continue;
    const paramsHash = entry.name.slice(prefix.length);
    if (!isHash(paramsHash)) continue;
    candidates.push({ name: entry.name, paramsHash });
  }
  candidates.sort((left, right) =>
    left.paramsHash < right.paramsHash ? -1 : left.paramsHash > right.paramsHash ? 1 : 0,
  );

  const store = new ArtifactStore(outDir);
  const found: CachedTranscript[] = [];
  for (const candidate of candidates) {
    const dir = path.join(outDir, candidate.name);
    const dependencies = await readDependencyHashes(dir);
    if (dependencies === null) continue;
    const cached: { transcript: Transcript | undefined } = { transcript: undefined };
    const lookup = await store.lookup({
      assetFingerprint,
      kind: 'transcript',
      paramsHash: candidate.paramsHash,
      dependencies,
      validatePayload: async (payloadDir) => {
        const transcript = await readCachedTranscriptPayload(
          payloadDir,
          assetFingerprint,
          candidate.paramsHash,
        );
        if (transcript === null) return false;
        cached.transcript = transcript;
        return true;
      },
    });
    if (!lookup.hit || !hasSingleFile(lookup.manifest, TRANSCRIPT_FILE)) continue;
    const transcript = cached.transcript;
    if (transcript === undefined) continue;
    found.push({
      transcriptId: deriveTranscriptId(assetFingerprint, candidate.paramsHash),
      transcriptParamsHash: candidate.paramsHash,
      transcript,
      dir: lookup.dir,
      filePath: path.join(lookup.dir, TRANSCRIPT_FILE),
    });
  }
  return found;
}

function validateSentencesPayload(value: unknown, wordCount: number): SentenceSpan[] | null {
  if (!isDenseArray(value)) return null;
  const sentences: SentenceSpan[] = [];
  let nextWord = 0;
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    if (!isPlainRecord(entry) || !hasExactKeys(entry, ['firstWord', 'id', 'lastWord'])) {
      return null;
    }
    const firstWord = own(entry, 'firstWord');
    const id = own(entry, 'id');
    const lastWord = own(entry, 'lastWord');
    if (!isNonNegInt(firstWord) || !isNonNegInt(lastWord) || firstWord > lastWord) return null;
    if (
      typeof id !== 'string' ||
      !SENTENCE_ID_PATTERN.test(id) ||
      id !== `s${String(index + 1).padStart(3, '0')}`
    ) {
      return null;
    }
    if (firstWord !== nextWord) return null;
    nextWord = lastWord + 1;
    sentences.push({ firstWord, id, lastWord });
  }
  if (wordCount === 0 ? sentences.length !== 0 : nextWord !== wordCount) return null;
  return sentences;
}

function validateFillersPayload(value: unknown, wordCount: number): FillerMatch[] | null {
  if (!isDenseArray(value)) return null;
  const fillers: FillerMatch[] = [];
  for (const entry of value) {
    if (!isPlainRecord(entry) || !hasExactKeys(entry, ['endWord', 'level', 'startWord'])) {
      return null;
    }
    const endWord = own(entry, 'endWord');
    const level = own(entry, 'level');
    const startWord = own(entry, 'startWord');
    if (!isNonNegInt(endWord) || !isNonNegInt(startWord)) return null;
    if (startWord > endWord || endWord >= wordCount) return null;
    if (level !== 'standard' && level !== 'aggressive') return null;
    fillers.push({ endWord, level, startWord });
  }
  return fillers;
}

function validateStuttersPayload(value: unknown, wordCount: number): StutterMatch[] | null {
  if (!isDenseArray(value)) return null;
  const stutters: StutterMatch[] = [];
  for (const entry of value) {
    if (!isPlainRecord(entry) || !hasExactKeys(entry, ['endWord', 'startWord'])) return null;
    const endWord = own(entry, 'endWord');
    const startWord = own(entry, 'startWord');
    if (!isNonNegInt(endWord) || !isNonNegInt(startWord)) return null;
    if (startWord > endWord || endWord >= wordCount) return null;
    stutters.push({ endWord, startWord });
  }
  return stutters;
}

function validateSilencesPayload(value: unknown, durationUs: number): SilenceRange[] | null {
  if (!isDenseArray(value)) return null;
  const silences: SilenceRange[] = [];
  let previousEnd = 0;
  let hasPrevious = false;
  for (const entry of value) {
    if (!isPlainRecord(entry) || !hasExactKeys(entry, ['startUs', 'endUs'])) return null;
    const startUs = own(entry, 'startUs');
    const endUs = own(entry, 'endUs');
    if (!isNonNegInt(startUs) || !isNonNegInt(endUs)) return null;
    if (endUs <= startUs || endUs > durationUs) return null;
    if (hasPrevious && startUs < previousEnd) return null;
    silences.push({ startUs, endUs });
    previousEnd = endUs;
    hasPrevious = true;
  }
  return silences;
}

function validateAnalysisPayload(
  value: unknown,
  expectations: AnalysisExpectations,
): AnalysisPayload | null {
  if (!isPlainRecord(value) || !hasExactKeys(value, ANALYSIS_KEYS)) return null;
  const assetId = own(value, 'assetId');
  const durationUs = own(value, 'durationUs');
  const fingerprint = own(value, 'fingerprint');
  const schemaVersion = own(value, 'schemaVersion');
  const sentences = validateSentencesPayload(own(value, 'sentences'), expectations.wordCount);
  const silences = isNonNegInt(durationUs)
    ? validateSilencesPayload(own(value, 'silences'), durationUs)
    : null;
  const fillers = validateFillersPayload(own(value, 'fillers'), expectations.wordCount);
  const stutters = validateStuttersPayload(own(value, 'stutters'), expectations.wordCount);
  const transcriptId = own(value, 'transcriptId');
  const transcriptParamsHash = own(value, 'transcriptParamsHash');
  if (
    schemaVersion !== ANALYSIS_SCHEMA_VERSION ||
    assetId !== expectations.assetId ||
    fingerprint !== expectations.fingerprint ||
    transcriptId !== expectations.transcriptId ||
    transcriptParamsHash !== expectations.transcriptParamsHash ||
    !isNonNegInt(durationUs) ||
    sentences === null ||
    silences === null ||
    fillers === null ||
    stutters === null
  ) {
    return null;
  }
  return {
    assetId,
    durationUs,
    fillers,
    fingerprint,
    schemaVersion: ANALYSIS_SCHEMA_VERSION,
    sentences,
    silences,
    stutters,
    transcriptId,
    transcriptParamsHash,
  };
}

async function readCachedAnalysisPayload(
  dir: string,
  expectations: AnalysisExpectations,
): Promise<AnalysisPayload | null> {
  try {
    const raw = await readFile(path.join(dir, ANALYSIS_FILE), 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
    const payload = validateAnalysisPayload(parsed, expectations);
    if (payload === null) return null;
    if (canonicalJson(payload) !== raw) return null;
    return payload;
  } catch {
    return null;
  }
}

function singleHandle(
  paramsHash: string,
  dir: string,
  reused: boolean,
  fileName: string,
): AnalysisArtifactHandle {
  const filePath = path.join(dir, fileName);
  return { paramsHash, dir, reused, files: [filePath], filePath };
}

function signalOptions(signal: AbortSignal | undefined): { signal?: AbortSignal } {
  return signal === undefined ? {} : { signal };
}

function finishStage(
  progress: PipelineProgressTracker,
  stage: PipelineStage,
  signal: AbortSignal | undefined,
): void {
  throwIfPipelineAborted(signal);
  progress.progress(stage, 1);
  progress.done(stage);
}

/**
 * Run deterministic transcript analysis for one source asset: resolve the
 * explicit or single cached transcript, reuse a validated `analysis.json`
 * without media work when possible, otherwise run cached probe and energy
 * stages, segment sentences, clamp silence ranges to the probe duration,
 * detect fillers/stutters, and publish one canonical sorted-key analysis
 * artifact. All options are validated up front with fixed `E_INTERNAL` errors,
 * stage progress is monotonic in `0..1`, and aborts map to `E_CANCELLED` with
 * zero staging residue.
 */
export async function analyzeAsset(
  sourcePath: string,
  options: AnalyzeAssetOptions,
): Promise<AnalyzeAssetResult> {
  const config = validateAnalyzeOptions(sourcePath, options);
  const { outDir, signal, progress } = config;
  try {
    throwIfPipelineAborted(signal);
    let fingerprint = config.assetFingerprint;
    if (fingerprint === undefined) {
      fingerprint = await fingerprintSource(config.sourcePath, {
        ...(config.fingerprint === undefined ? {} : { fingerprint: config.fingerprint }),
        ...signalOptions(signal),
        progress,
      });
      throwIfPipelineAborted(signal);
    }
    const fp = fingerprint;

    let transcript: Transcript;
    let transcriptParamsHash: string;
    if (config.transcript !== undefined) {
      transcript = config.transcript.transcript;
      transcriptParamsHash = config.transcript.transcriptParamsHash;
    } else {
      throwIfPipelineAborted(signal);
      const found = await findCachedTranscripts(outDir, fp);
      throwIfPipelineAborted(signal);
      if (found.length === 0) throw missingTranscript();
      if (found.length > 1) throw ambiguousTranscript();
      const only = found[0];
      if (only === undefined) throw missingTranscript();
      transcript = only.transcript;
      transcriptParamsHash = only.transcriptParamsHash;
    }

    const resolved: ResolvedAnalysisParams = {
      sentences: config.sentences,
      silences: config.silences,
      fillers: {
        level: config.fillers.level,
        language: config.fillers.language ?? inferFillerLanguage(transcript.language),
      },
      stutters: config.stutters,
    };
    const assetId = deriveAssetId(fp);
    const transcriptId = deriveTranscriptId(fp, transcriptParamsHash);
    const paramsHash = computeAnalysisHash(fp, transcriptParamsHash, resolved);
    const dependencies = analysisDependencies(fp, transcriptParamsHash);
    const store = new ArtifactStore(outDir);

    throwIfPipelineAborted(signal);
    const cachedAnalysis: { payload: AnalysisPayload | undefined } = { payload: undefined };
    const analysisLookup = await store.lookup({
      assetFingerprint: fp,
      kind: 'analysis',
      paramsHash,
      dependencies,
      validatePayload: async (dir) => {
        const payload = await readCachedAnalysisPayload(dir, {
          assetId,
          fingerprint: fp,
          transcriptId,
          transcriptParamsHash,
          wordCount: transcript.words.length,
        });
        if (payload === null) return false;
        cachedAnalysis.payload = payload;
        return true;
      },
    });
    throwIfPipelineAborted(signal);
    if (analysisLookup.hit && hasSingleFile(analysisLookup.manifest, ANALYSIS_FILE)) {
      const payload = cachedAnalysis.payload;
      if (payload !== undefined) {
        progress.reused('analysis');
        return {
          status: 'reused',
          reused: true,
          assetId,
          fingerprint: fp,
          transcriptId,
          transcriptParamsHash,
          analysis: payload,
          analysisArtifact: singleHandle(paramsHash, analysisLookup.dir, true, ANALYSIS_FILE),
        };
      }
    }

    throwIfPipelineAborted(signal);
    const probe = await cachedProbe(config.sourcePath, {
      outDir,
      assetFingerprint: fp,
      ...(config.probe === undefined ? {} : { probe: config.probe }),
      ...signalOptions(signal),
      progress,
    });
    throwIfPipelineAborted(signal);
    if (probe.audio === null) throw unsupportedNoAudio();

    const energyMap = await cachedEnergyMap(config.sourcePath, {
      outDir,
      assetFingerprint: fp,
      probe,
      ...(config.computeEnergyMap === undefined
        ? {}
        : { computeEnergyMap: config.computeEnergyMap }),
      ...signalOptions(signal),
      progress,
    });
    throwIfPipelineAborted(signal);

    progress.begin('sentences');
    throwIfPipelineAborted(signal);
    const sentences = segmentSentences(transcript.words, {
      pauseMs: resolved.sentences.pauseMs,
      maxWords: resolved.sentences.maxWords,
    });
    finishStage(progress, 'sentences', signal);

    progress.begin('silences');
    throwIfPipelineAborted(signal);
    const rawSilences = silenceRanges(energyMap, {
      thresholdDb: resolved.silences.thresholdDb,
      minMs: resolved.silences.minDurationMs,
    });
    throwIfPipelineAborted(signal);
    const durationUs = probe.durationUs;
    const silences: SilenceRange[] = [];
    for (const range of rawSilences) {
      const startUs = Math.min(durationUs, Math.max(0, range.startUs));
      const endUs = Math.min(durationUs, Math.max(0, range.endUs));
      if (endUs > startUs) silences.push({ startUs, endUs });
    }
    finishStage(progress, 'silences', signal);

    progress.begin('fillers');
    throwIfPipelineAborted(signal);
    const fillers =
      resolved.fillers.language === null
        ? []
        : detectFillers(transcript.words, resolved.fillers.language, resolved.fillers.level);
    finishStage(progress, 'fillers', signal);

    progress.begin('stutters');
    throwIfPipelineAborted(signal);
    const stutters = detectStutters(transcript.words, {
      maxGapMs: resolved.stutters.maxGapMs,
      maxPhraseWords: resolved.stutters.maxPhraseWords,
    });
    finishStage(progress, 'stutters', signal);

    const payload: AnalysisPayload = {
      assetId,
      durationUs,
      fillers,
      fingerprint: fp,
      schemaVersion: ANALYSIS_SCHEMA_VERSION,
      sentences,
      silences,
      stutters,
      transcriptId,
      transcriptParamsHash,
    };

    throwIfPipelineAborted(signal);
    progress.begin('analysis');
    throwIfPipelineAborted(signal);
    await store.publish({
      assetFingerprint: fp,
      kind: 'analysis',
      paramsHash,
      dependencies,
      files: [{ name: ANALYSIS_FILE, data: canonicalJson(payload) }],
      ...signalOptions(signal),
    });
    throwIfPipelineAborted(signal);
    progress.progress('analysis', 1);
    progress.done('analysis');
    return {
      status: 'analyzed',
      reused: false,
      assetId,
      fingerprint: fp,
      transcriptId,
      transcriptParamsHash,
      analysis: payload,
      analysisArtifact: singleHandle(
        paramsHash,
        store.artifactDir(fp, 'analysis', paramsHash),
        false,
        ANALYSIS_FILE,
      ),
    };
  } catch (error) {
    throw mapPipelineError(error, {
      ...signalOptions(signal),
      fallbackMessage: 'The analysis could not be completed.',
      fallbackReason: 'analysis failed',
    });
  }
}
