import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from '../../../packages/schema/node_modules/zod/index.js';
import {
  MockTranscriber,
  OpenAiCompatibleTranscriber,
  parseTranscript,
  WhisperCppTranscriber,
  type Transcript,
} from '../../../packages/asr/src/index.ts';
import { extractAsrAudio, splitAudio } from '../../../packages/media/src/index.ts';
import {
  AveError,
  isAveError,
  newId,
  type AveErrorCode,
} from '../../../packages/schema/src/index.ts';
import type {
  S1CloudProfileConfig,
  S1LocalModelConfig,
  S1RunConfig,
  S1TimingConfig,
} from './s1-config.ts';
import {
  computeRunMetrics,
  computeWer,
  normalizeLanguageTag,
  normalizeTextForComparison,
  type S1Word,
} from './s1-metrics.ts';
import {
  assertRedactedReport,
  formatReportJson,
  formatReportMarkdown,
  formatSummaryCsv,
  formatTimingReportJson,
  formatTimingReportMarkdown,
  type S1ReportRun,
} from './s1-report.ts';
import {
  evaluateTimingErrors,
  parseTimingCsv,
  sampleTimingRows,
  serializeTimingCsv,
  type TimingClipInput,
  type TimingTranscript,
} from './s1-timing.ts';

/** Extensions scanned recursively when discovering corpus media. */
export const S1_MEDIA_EXTENSIONS = [
  '.webm',
  '.mp4',
  '.mkv',
  '.mov',
  '.wav',
  '.m4a',
  '.mp3',
  '.flac',
  '.ogg',
] as const;

const MEDIA_EXTENSION_SET = new Set<string>(S1_MEDIA_EXTENSIONS);
const FOLDER_LANGUAGES: Readonly<Record<string, string>> = {
  english: 'en',
  hindi: 'hi',
  hinglish: 'hinglish',
};
const DEFAULT_MOCK_TEXT =
  'ave mock transcription sample words for spike s one pipeline check alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu';
const WAV_SAMPLE_RATE = 16_000;
const WAV_CHANNELS = 1;
const WAV_BITS_PER_SAMPLE = 16;
const CLEANUP_ATTEMPTS = 5;
const FIXED_FAILURE_REASONS: Readonly<Record<AveErrorCode, string>> = {
  E_MEDIA_UNSUPPORTED: 'media unsupported',
  E_MEDIA_MISSING: 'media missing',
  E_MEDIA_CORRUPT: 'media corrupt',
  E_BINARY_MISSING: 'binary or model missing',
  E_DISK_SPACE: 'insufficient disk space',
  E_ASR_FAILED: 'transcription failed',
  E_PROVIDER_AUTH: 'provider authentication failed',
  E_PROVIDER_RATE: 'provider rate limited or unavailable',
  E_PLAN_INVALID: 'plan invalid',
  E_PATCH_STALE: 'patch stale',
  E_INVARIANT: 'invariant violation',
  E_RENDER_FAILED: 'audio processing failed',
  E_INTERRUPTED: 'interrupted',
  E_CANCELLED: 'cancelled',
  E_INTERNAL: 'internal error',
};

const ClipMetaSchema = z.object({
  language: z.string().trim().min(1).nullable().optional(),
});

/** One discovered corpus clip with deterministic identity and optional reference transcript. */
export interface S1Clip {
  clipId: string;
  relativePath: string;
  sourcePath: string;
  expectedLanguage: string | null;
  referenceText: string | null;
}

/** Options for {@link discoverCorpus}. */
export interface DiscoverCorpusOptions {
  folder: string;
  referencesDir?: string | null;
}

/** Request passed by the harness to one ASR engine for one clip. */
export interface S1EngineRequest {
  clipId: string;
  audioPath: string;
  language: string;
  referenceText: string | null;
  assetId: string;
  paramsHash: string;
  signal: AbortSignal;
}

/** One engine transcription result consumed by the harness. */
export interface S1EngineResult {
  transcript: Transcript;
  chunkCount: number;
  usageAudioSeconds: number | null;
  transcribeWallMs: number;
}

/** Pluggable ASR engine used by the Spike S1 harness. */
export interface S1Engine {
  id: string;
  model: string | null;
  pricePerHourUsd: number | null;
  minBillableSec: number;
  transcribe(request: S1EngineRequest): Promise<S1EngineResult>;
}

/** Injectable seams for {@link runS1Harness}; production defaults use real media/ASR code. */
export interface HarnessDeps {
  extractAudio?: (sourcePath: string, outPath: string) => Promise<void>;
  createEngines?: (config: S1RunConfig) => readonly S1Engine[] | Promise<readonly S1Engine[]>;
  now?: () => Date;
}

/** One sanitized per-run failure recorded by the harness. */
export interface S1HarnessFailure {
  clipId: string;
  engine: string;
  code: AveErrorCode;
  reason: string;
}

/** Summary returned by {@link runS1Harness}. */
export interface S1HarnessResult {
  clipCount: number;
  runCount: number;
  failedCount: number;
  timingRowCount: number;
  failures: readonly S1HarnessFailure[];
}

/** Options for {@link runS1Harness}. */
export interface RunS1HarnessOptions {
  config: S1RunConfig;
  deps?: HarnessDeps;
}

/** Options for {@link runS1Timing}. */
export interface RunS1TimingOptions {
  config: S1TimingConfig;
}

/** Summary returned by {@link runS1Timing}. */
export interface S1TimingResult {
  evaluatedCount: number;
  matchedCount: number;
  unmatchedCount: number;
}

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function toPosixPath(value: string): string {
  return value.split(path.sep).join('/');
}

function slugifyClipId(stem: string): string {
  const ascii = stem
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return ascii.length > 0 ? ascii : 'clip';
}

async function assertDirectory(target: string, label: string): Promise<void> {
  const info = await stat(target).catch(() => null);
  if (info?.isDirectory() !== true) {
    throw new Error(`The ${label} does not exist or is not a directory.`);
  }
}

async function collectMediaFiles(folder: string): Promise<string[]> {
  const results: string[] = [];
  async function visit(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(fullPath);
      } else if (
        entry.isFile() &&
        MEDIA_EXTENSION_SET.has(path.extname(entry.name).toLowerCase())
      ) {
        results.push(fullPath);
      }
    }
  }
  await visit(folder);
  return results;
}

function inferFolderLanguage(sourcePath: string): string | null {
  const folder = path.basename(path.dirname(sourcePath)).toLowerCase();
  return FOLDER_LANGUAGES[folder] ?? null;
}

async function readClipMetaLanguage(sourcePath: string, clipId: string): Promise<string | null> {
  const metaPath = path.join(path.dirname(sourcePath), `${clipId}.meta.json`);
  const info = await stat(metaPath).catch(() => null);
  if (info?.isFile() !== true) return null;
  let raw: string;
  try {
    raw = await readFile(metaPath, 'utf8');
  } catch {
    throw new Error('clip metadata could not be read');
  }
  let payload: unknown;
  try {
    payload = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('clip metadata is invalid JSON');
  }
  const parsed = ClipMetaSchema.safeParse(payload);
  if (!parsed.success) throw new Error('clip metadata is invalid');
  if (parsed.data.language === undefined || parsed.data.language === null) return null;
  const normalized = normalizeLanguageTag(parsed.data.language);
  if (normalized === null) throw new Error('clip metadata is invalid');
  return normalized;
}

async function readReferenceText(referencesDir: string, clipId: string): Promise<string | null> {
  const referencePath = path.join(referencesDir, `${clipId}.txt`);
  let text: string;
  try {
    text = await readFile(referencePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
    throw new Error('The reference transcript could not be read.');
  }
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

/**
 * Recursively discover supported media files in a corpus folder, sorted deterministically by
 * relative path. Produces ASCII-safe unique clip ids, infers language from the parent folder or
 * `<clipId>.meta.json`, and loads optional `<references>/<clipId>.txt` transcripts.
 */
export async function discoverCorpus(options: DiscoverCorpusOptions): Promise<S1Clip[]> {
  await assertDirectory(options.folder, 'corpus folder');
  const referencesDir =
    options.referencesDir === undefined || options.referencesDir === null
      ? null
      : options.referencesDir;
  if (referencesDir !== null) {
    await assertDirectory(referencesDir, 'references folder');
  }

  const files = (await collectMediaFiles(options.folder)).map((sourcePath) => ({
    sourcePath,
    relativePath: toPosixPath(path.relative(options.folder, sourcePath)),
  }));
  files.sort((left, right) => compareCodeUnits(left.relativePath, right.relativePath));

  const clips: S1Clip[] = [];
  const seenIds = new Set<string>();
  for (const file of files) {
    const stem = path.parse(file.sourcePath).name;
    const clipId = slugifyClipId(stem);
    const idKey = clipId.toLowerCase();
    if (seenIds.has(idKey)) throw new Error(`duplicate clip id: ${clipId}`);
    seenIds.add(idKey);

    const metaLanguage = await readClipMetaLanguage(file.sourcePath, clipId);
    const expectedLanguage = metaLanguage ?? inferFolderLanguage(file.sourcePath);
    const referenceText =
      referencesDir === null ? null : await readReferenceText(referencesDir, clipId);
    clips.push({
      clipId,
      relativePath: file.relativePath,
      sourcePath: file.sourcePath,
      expectedLanguage,
      referenceText,
    });
  }
  return clips;
}

function invalidWav(): AveError {
  return new AveError('E_MEDIA_CORRUPT', 'The WAV file is invalid.', {
    reason: 'invalid wav header',
  });
}

/**
 * Read the duration in integer microseconds from a canonical mono 16 kHz 16-bit PCM WAV file.
 * Throws a fixed `E_MEDIA_CORRUPT` error when the file cannot be read or is not canonical ASR WAV.
 */
export async function readWavDurationUs(wavPath: string): Promise<number> {
  let buffer: Buffer;
  try {
    buffer = await readFile(wavPath);
  } catch {
    throw new AveError('E_MEDIA_CORRUPT', 'The WAV file could not be read.', {
      reason: 'wav unreadable',
    });
  }
  if (
    buffer.length < 44 ||
    buffer.toString('ascii', 0, 4) !== 'RIFF' ||
    buffer.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    throw invalidWav();
  }

  let offset = 12;
  let audioFormat = -1;
  let channels = -1;
  let sampleRate = -1;
  let bitsPerSample = -1;
  let dataBytes = -1;
  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString('ascii', offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const bodyOffset = offset + 8;
    if (chunkId === 'fmt ') {
      if (chunkSize < 16 || bodyOffset + 16 > buffer.length) throw invalidWav();
      audioFormat = buffer.readUInt16LE(bodyOffset);
      channels = buffer.readUInt16LE(bodyOffset + 2);
      sampleRate = buffer.readUInt32LE(bodyOffset + 4);
      bitsPerSample = buffer.readUInt16LE(bodyOffset + 14);
    } else if (chunkId === 'data') {
      if (bodyOffset + chunkSize > buffer.length) throw invalidWav();
      dataBytes = chunkSize;
    }
    offset = bodyOffset + chunkSize + (chunkSize % 2);
  }

  if (
    audioFormat !== 1 ||
    channels !== WAV_CHANNELS ||
    sampleRate !== WAV_SAMPLE_RATE ||
    bitsPerSample !== WAV_BITS_PER_SAMPLE ||
    dataBytes < 0
  ) {
    throw invalidWav();
  }
  return Math.round((dataBytes * 1_000_000) / (sampleRate * channels * (bitsPerSample / 8)));
}

function toFixedFailure(error: unknown): { code: AveErrorCode; reason: string } {
  const code: AveErrorCode = isAveError(error) ? error.code : 'E_INTERNAL';
  return { code, reason: FIXED_FAILURE_REASONS[code] };
}

function createMockEngine(): S1Engine {
  return {
    id: 'mock',
    model: 'mock',
    pricePerHourUsd: null,
    minBillableSec: 0,
    async transcribe(request) {
      const text =
        request.referenceText !== null && request.referenceText.trim() !== ''
          ? request.referenceText
          : DEFAULT_MOCK_TEXT;
      const transcriber = new MockTranscriber({
        text,
        id: 'mock',
        defaultLanguage: 'en',
      });
      const started = performance.now();
      const transcript = await transcriber.transcribe({
        audioPath: request.audioPath,
        language: request.language,
        signal: request.signal,
        onProgress: () => undefined,
        assetId: request.assetId,
        paramsHash: request.paramsHash,
      });
      return {
        transcript,
        chunkCount: 1,
        usageAudioSeconds: null,
        transcribeWallMs: Math.max(0, performance.now() - started),
      };
    },
  };
}

function createLocalEngine(model: S1LocalModelConfig): S1Engine {
  return {
    id: model.id,
    model: path.basename(model.modelPath),
    pricePerHourUsd: null,
    minBillableSec: 0,
    async transcribe(request) {
      const transcriber = new WhisperCppTranscriber({
        modelPath: model.modelPath,
        id: model.id,
      });
      const started = performance.now();
      const transcript = await transcriber.transcribe({
        audioPath: request.audioPath,
        language: request.language,
        signal: request.signal,
        onProgress: () => undefined,
        assetId: request.assetId,
        paramsHash: request.paramsHash,
      });
      return {
        transcript,
        chunkCount: 1,
        usageAudioSeconds: null,
        transcribeWallMs: Math.max(0, performance.now() - started),
      };
    },
  };
}

function createCloudEngine(profile: S1CloudProfileConfig): S1Engine {
  return {
    id: profile.id,
    model: profile.model,
    pricePerHourUsd: profile.pricePerHourUsd,
    minBillableSec: profile.minBillableSec,
    async transcribe(request) {
      const started = performance.now();
      const chunkDir = await mkdtemp(
        path.join(path.dirname(request.audioPath), `chunks-${profile.id}-`),
      );
      const chunks = await splitAudio(request.audioPath, chunkDir, {
        signal: request.signal,
      });
      const transcriber = new OpenAiCompatibleTranscriber({
        baseUrl: profile.baseUrl,
        model: profile.model,
        id: profile.id,
        ...(profile.apiKey === null ? {} : { apiKey: profile.apiKey }),
      });
      const result = await transcriber.transcribeChunks({
        chunks,
        language: request.language,
        signal: request.signal,
        onProgress: () => undefined,
        assetId: request.assetId,
        paramsHash: request.paramsHash,
      });
      return {
        transcript: result.transcript,
        chunkCount: chunks.length,
        usageAudioSeconds: result.usage.audioSeconds,
        transcribeWallMs: Math.max(0, performance.now() - started),
      };
    },
  };
}

/**
 * Build the configured engines: `--mock` yields only the mock engine, otherwise all local
 * whisper.cpp models followed by all OpenAI-compatible cloud profiles in configuration order.
 */
export function createS1Engines(config: S1RunConfig): S1Engine[] {
  if (config.mock) return [createMockEngine()];
  return [
    ...config.localModels.map((model) => createLocalEngine(model)),
    ...config.cloudProfiles.map((profile) => createCloudEngine(profile)),
  ];
}

async function removeTreeWithRetries(target: string): Promise<void> {
  for (let attempt = 1; attempt <= CLEANUP_ATTEMPTS; attempt += 1) {
    try {
      await rm(target, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if ((code !== 'EPERM' && code !== 'EBUSY') || attempt === CLEANUP_ATTEMPTS) {
        throw error;
      }
      await delay(25 * attempt);
    }
  }
}

async function cleanupStaging(stagingDir: string): Promise<void> {
  for (let attempt = 1; attempt <= CLEANUP_ATTEMPTS; attempt += 1) {
    try {
      await rm(stagingDir, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if ((code !== 'EPERM' && code !== 'EBUSY') || attempt === CLEANUP_ATTEMPTS) return;
      await delay(25 * attempt);
    }
  }
}

async function prepareOutputDirectory(outDir: string, force: boolean): Promise<void> {
  const info = await stat(outDir).catch(() => null);
  if (info !== null) {
    if (!info.isDirectory()) throw new Error('The output path is not a directory.');
    const entries = await readdir(outDir);
    if (entries.length > 0 && !force) {
      throw new Error('The output directory is not empty; pass --force to overwrite.');
    }
    if (force) await removeTreeWithRetries(outDir);
  }
  await mkdir(outDir, { recursive: true });
  await mkdir(path.join(outDir, 'transcripts'), { recursive: true });
}

function tokenizeReferenceText(text: string): string[] {
  return text
    .replace(/^\uFEFF/, '')
    .split(/\s+/u)
    .filter((token) => token.length > 0);
}

function buildTimingCandidates(
  clip: S1Clip,
  anchorWords: readonly S1Word[],
  sampleSize: number,
): S1Word[] {
  if (clip.referenceText !== null && clip.referenceText.trim().length > 0) {
    const tokens = tokenizeReferenceText(clip.referenceText);
    const matched: S1Word[] = [];
    let searchFrom = 0;
    for (const token of tokens) {
      const normalizedToken = normalizeTextForComparison(token);
      if (normalizedToken.length === 0) continue;
      for (let index = searchFrom; index < anchorWords.length; index += 1) {
        const word = anchorWords[index]!;
        if (normalizeTextForComparison(word.text) === normalizedToken) {
          matched.push({ text: token, startUs: word.startUs, endUs: word.endUs });
          searchFrom = index + 1;
          break;
        }
      }
    }
    if (matched.length >= Math.min(sampleSize, anchorWords.length)) return matched;
  }
  return anchorWords.map((word) => ({ text: word.text, startUs: word.startUs, endUs: word.endUs }));
}

/**
 * Run every configured clip x engine combination: extract ASR audio once per clip into an
 * ASCII staging directory, invoke local/cloud/mock engines, continue past per-run failures with
 * sanitized fixed codes, and write redacted report, transcript and timing-check artifacts.
 */
export async function runS1Harness({
  config,
  deps = {},
}: RunS1HarnessOptions): Promise<S1HarnessResult> {
  const clips = await discoverCorpus({
    folder: config.folder,
    referencesDir: config.referencesDir,
  });
  await prepareOutputDirectory(config.outDir, config.force);

  const extractAudio =
    deps.extractAudio ??
    ((sourcePath: string, outPath: string) => extractAsrAudio(sourcePath, outPath));
  const now = deps.now ?? (() => new Date());
  const engines =
    deps.createEngines !== undefined ? await deps.createEngines(config) : createS1Engines(config);

  await mkdir(config.tmpDir, { recursive: true });
  const stagingDir = await mkdtemp(path.join(config.tmpDir, 'ave-s1-'));

  const runs: S1ReportRun[] = [];
  const failures: S1HarnessFailure[] = [];
  const firstTranscriptWords = new Map<string, readonly S1Word[]>();

  try {
    for (const clip of clips) {
      const wavPath = path.join(stagingDir, `${clip.clipId}.wav`);
      let audioDurationUs: number;
      let extractWallMs: number;
      try {
        const started = performance.now();
        await extractAudio(clip.sourcePath, wavPath);
        extractWallMs = Math.max(0, performance.now() - started);
        audioDurationUs = await readWavDurationUs(wavPath);
      } catch (error) {
        const failure = toFixedFailure(error);
        for (const engine of engines) {
          runs.push({
            clipId: clip.clipId,
            engine: engine.id,
            model: engine.model,
            status: 'error',
            errorCode: failure.code,
            transcriptFile: null,
            metrics: null,
            wer: null,
          });
          failures.push({
            clipId: clip.clipId,
            engine: engine.id,
            code: failure.code,
            reason: failure.reason,
          });
        }
        continue;
      }

      for (const engine of engines) {
        try {
          const result = await engine.transcribe({
            clipId: clip.clipId,
            audioPath: wavPath,
            language: config.language,
            referenceText: clip.referenceText,
            assetId: newId('ast'),
            paramsHash: 's1-spike',
            signal: new AbortController().signal,
          });
          const transcript = parseTranscript(result.transcript);
          const transcribeWallMs =
            Number.isFinite(result.transcribeWallMs) && result.transcribeWallMs >= 0
              ? result.transcribeWallMs
              : 0;
          const chunkCount =
            Number.isSafeInteger(result.chunkCount) && result.chunkCount >= 1
              ? result.chunkCount
              : 1;
          if (
            result.usageAudioSeconds !== null &&
            (!Number.isFinite(result.usageAudioSeconds) || result.usageAudioSeconds < 0)
          ) {
            throw new AveError('E_INTERNAL', 'The transcription usage is invalid.', {
              reason: 'invalid usage',
            });
          }
          const totalWallMs = extractWallMs + transcribeWallMs;
          const metrics = computeRunMetrics({
            transcript,
            audioDurationUs,
            transcribeWallMs,
            totalWallMs,
            expectedLanguage: clip.expectedLanguage ?? 'unknown',
            requestedLanguage: config.language,
            chunkCount,
            usageAudioSeconds: result.usageAudioSeconds,
            pricePerHourUsd: engine.pricePerHourUsd,
            minBillableSec: engine.minBillableSec,
          });
          const wer =
            clip.referenceText === null
              ? null
              : computeWer(clip.referenceText, transcript.words.map((word) => word.text).join(' '));
          const transcriptRelativePath = `transcripts/${clip.clipId}.${engine.id}.json`;
          const serializedTranscript = `${JSON.stringify(transcript, null, 2)}\n`;
          assertRedactedReport(serializedTranscript);
          await writeFile(
            path.join(config.outDir, 'transcripts', `${clip.clipId}.${engine.id}.json`),
            serializedTranscript,
            'utf8',
          );
          runs.push({
            clipId: clip.clipId,
            engine: engine.id,
            model: engine.model,
            status: 'ok',
            errorCode: null,
            transcriptFile: transcriptRelativePath,
            metrics,
            wer,
          });
          if (!firstTranscriptWords.has(clip.clipId) && transcript.words.length > 0) {
            firstTranscriptWords.set(
              clip.clipId,
              transcript.words.map((word) => ({
                text: word.text,
                startUs: word.startUs,
                endUs: word.endUs,
              })),
            );
          }
        } catch (error) {
          const failure = toFixedFailure(error);
          runs.push({
            clipId: clip.clipId,
            engine: engine.id,
            model: engine.model,
            status: 'error',
            errorCode: failure.code,
            transcriptFile: null,
            metrics: null,
            wer: null,
          });
          failures.push({
            clipId: clip.clipId,
            engine: engine.id,
            code: failure.code,
            reason: failure.reason,
          });
        }
      }
    }
  } finally {
    await cleanupStaging(stagingDir);
  }

  const reportInput = { generatedAt: now().toISOString(), runs };
  await writeFile(path.join(config.outDir, 'report.json'), formatReportJson(reportInput), 'utf8');
  await writeFile(path.join(config.outDir, 'summary.csv'), formatSummaryCsv(reportInput), 'utf8');
  await writeFile(path.join(config.outDir, 'report.md'), formatReportMarkdown(reportInput), 'utf8');

  const timingClips: TimingClipInput[] = [];
  for (const clip of clips) {
    const words = firstTranscriptWords.get(clip.clipId);
    if (words === undefined) continue;
    const candidates = buildTimingCandidates(clip, words, config.sampleSize);
    if (candidates.length > 0) timingClips.push({ clipId: clip.clipId, words: candidates });
  }
  const timingRows = sampleTimingRows(timingClips, {
    sampleSize: config.sampleSize,
    seed: config.seed,
  });
  const timingCsv = serializeTimingCsv(timingRows);
  assertRedactedReport(timingCsv);
  await writeFile(path.join(config.outDir, 'timing-check.csv'), timingCsv, 'utf8');

  return {
    clipCount: clips.length,
    runCount: runs.length,
    failedCount: failures.length,
    timingRowCount: timingRows.length,
    failures,
  };
}

function parseTranscriptFileName(fileName: string): { clipId: string; engine: string } | null {
  if (!fileName.toLowerCase().endsWith('.json')) return null;
  const base = fileName.slice(0, -'.json'.length);
  const lastDot = base.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === base.length - 1) return null;
  return { clipId: base.slice(0, lastDot), engine: base.slice(lastDot + 1) };
}

/**
 * Evaluate a human-filled `timing-check.csv` against the run's transcripts and write redacted
 * `timing-report.json` and `timing-report.md` into the run directory.
 */
export async function runS1Timing({ config }: RunS1TimingOptions): Promise<S1TimingResult> {
  let csvText: string;
  try {
    csvText = await readFile(config.csvPath, 'utf8');
  } catch {
    throw new Error('The timing CSV could not be read.');
  }
  const rows = parseTimingCsv(csvText);

  const transcriptsDir = path.join(config.runDir, 'transcripts');
  let entries: string[];
  try {
    entries = await readdir(transcriptsDir);
  } catch {
    throw new Error('The transcripts folder could not be read.');
  }
  const transcriptFiles = entries.sort(compareCodeUnits);

  const transcriptsByClipAndEngine: Record<string, Record<string, TimingTranscript>> = {};
  for (const fileName of transcriptFiles) {
    const parsedName = parseTranscriptFileName(fileName);
    if (parsedName === null) continue;
    let payload: unknown;
    try {
      payload = JSON.parse(await readFile(path.join(transcriptsDir, fileName), 'utf8'));
    } catch {
      throw new Error('A transcript file could not be read.');
    }
    let transcript: Transcript;
    try {
      transcript = parseTranscript(payload);
    } catch {
      throw new Error('A transcript file is invalid.');
    }
    const clipMap = transcriptsByClipAndEngine[parsedName.clipId] ?? {};
    clipMap[parsedName.engine] = {
      words: transcript.words.map((word) => ({
        text: word.text,
        startUs: word.startUs,
        endUs: word.endUs,
      })),
    };
    transcriptsByClipAndEngine[parsedName.clipId] = clipMap;
  }

  const evaluation = evaluateTimingErrors({
    rows,
    transcriptsByClipAndEngine,
    matchWindowSec: config.matchWindowSec,
  });
  await mkdir(config.runDir, { recursive: true });
  await writeFile(
    path.join(config.runDir, 'timing-report.json'),
    formatTimingReportJson(evaluation),
    'utf8',
  );
  await writeFile(
    path.join(config.runDir, 'timing-report.md'),
    formatTimingReportMarkdown(evaluation),
    'utf8',
  );
  const matchedCount = evaluation.rows.filter((row) => row.matched).length;
  return {
    evaluatedCount: evaluation.rows.length,
    matchedCount,
    unmatchedCount: evaluation.rows.length - matchedCount,
  };
}
