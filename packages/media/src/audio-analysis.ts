import { rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AveError } from '@ave/schema';
import { resolveFfmpegPath } from './binaries.js';
import { mapFfmpegFailure } from './ffmpeg-failure.js';
import { PcmAnalyzer, energyValue, type PcmWindowStats } from './pcm.js';
import { probe, type ProbeResult } from './probe.js';
import { runBinaryStream } from './process.js';

const SAMPLE_RATE = 8000;
const FINE_WINDOW_MS = 10;
const COARSE_WINDOW_MS = 100;
const FINE_WINDOW_SAMPLES = 80;
const COARSE_WINDOW_SAMPLES = 800;
const FINE_WINDOW_US = 10_000;
const COARSE_WINDOW_US = 100_000;
const TMP_SUFFIX = '.tmp';
const CLEANUP_ATTEMPTS = 3;
const CLEANUP_RETRY_MS = 50;
const DECODE_FAILED = 'The audio could not be decoded.';

/** Shared options for waveform and energy-map audio analysis. */
export interface AudioAnalysisOptions {
  signal?: AbortSignal;
  /** Reuses an existing source probe and skips spawning FFprobe. */
  probe?: ProbeResult;
  /** Absolute FFmpeg path; defaults to the pinned repository binary. */
  ffmpegPath?: string;
  /** Absolute FFprobe path; defaults to the pinned repository binary. */
  ffprobePath?: string;
  /** Receives the spawned FFmpeg pid; useful for cancellation registries and tests. */
  onSpawn?: (pid: number) => void;
}

/** Min/max peaks for one window size, normalized to -1..1 and rounded to 3 decimals. */
export interface WaveformLevel {
  /** Window duration in milliseconds: 10 ms for detail, 100 ms for overview. */
  windowMs: 10 | 100;
  /** Lowest sample in each window, in time order. */
  min: number[];
  /** Highest sample in each window, in time order. */
  max: number[];
}

/** Two-level waveform peaks computed from 8 kHz mono signed 16-bit PCM. */
export interface Waveform {
  sampleRate: 8000;
  /** `[10 ms, 100 ms]` levels, each with `ceil(durationUs / windowUs)` windows. */
  levels: [WaveformLevel, WaveformLevel];
}

/** 10 ms RMS energy map with integer tenths of a dBFS from -1200 to 0. */
export interface EnergyMap {
  sampleRate: 8000;
  windowMs: 10;
  /** Integer `dB * 10` per 10 ms window, clamped to -1200..0 with no `-0`. */
  values: number[];
}

/** Streaming window statistics returned by {@link decodeAudioWindows}. */
export interface DecodedAudioWindows {
  /** 10 ms (80-sample) windows, length `ceil(durationUs / 10_000)`. */
  windows10Ms: PcmWindowStats[];
  /** 100 ms (800-sample) windows, length `ceil(durationUs / 100_000)`. */
  windows100Ms: PcmWindowStats[];
}

/**
 * Build the Appendix B.4 waveform argv: decode the first audio stream to mono
 * 8 kHz signed 16-bit little-endian PCM on stdout.
 */
export function buildWaveformArgs(sourcePath: string): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    sourcePath,
    '-map',
    '0:a:0',
    '-vn',
    '-ac',
    '1',
    '-ar',
    '8000',
    '-f',
    's16le',
    '-',
  ];
}

/**
 * Serialize a waveform as compact JSON with stable key order (`sampleRate`,
 * `levels`, then `windowMs`, `min`, `max`) and no `schemaVersion` field.
 */
export function serializeWaveform(waveform: Waveform): string {
  return JSON.stringify({
    sampleRate: waveform.sampleRate,
    levels: waveform.levels.map((level) => ({
      windowMs: level.windowMs,
      min: level.min,
      max: level.max,
    })),
  });
}

/**
 * Decode the first audio stream to 8 kHz mono s16le and stream stdout directly
 * into two {@link PcmAnalyzer} instances (80 and 800 samples). Full PCM is
 * never buffered in memory. Shared with the energy map (T-105d).
 */
export async function decodeAudioWindows(
  sourcePath: string,
  options: AudioAnalysisOptions = {},
): Promise<DecodedAudioWindows> {
  const prepared = await prepareAudioSource(sourcePath, options);
  return decodePreparedAudio(sourcePath, prepared, options);
}

/**
 * Compute the 10 ms RMS energy map from the same 8 kHz mono s16le stream as
 * waveforms. Reuses {@link decodeAudioWindows} and maps each 10 ms window
 * through {@link energyValue}: integer `dB * 10` clamped to -1200..0 with no `-0`.
 */
export async function computeEnergyMap(
  sourcePath: string,
  options: AudioAnalysisOptions = {},
): Promise<EnergyMap> {
  const decoded = await decodeAudioWindows(sourcePath, options);
  return {
    sampleRate: SAMPLE_RATE,
    windowMs: FINE_WINDOW_MS,
    values: decoded.windows10Ms.map(energyValue),
  };
}

/** Decode peaks in memory and return the two-level waveform. */
export function makeWaveform(sourcePath: string, options?: AudioAnalysisOptions): Promise<Waveform>;
/**
 * Decode peaks and atomically write compact JSON to `outPath` (`<outPath>.tmp`
 * then rename). The output directory must already exist.
 */
export function makeWaveform(
  sourcePath: string,
  outPath: string,
  options?: AudioAnalysisOptions,
): Promise<Waveform>;
export async function makeWaveform(
  sourcePath: string,
  outPathOrOptions?: string | AudioAnalysisOptions,
  maybeOptions?: AudioAnalysisOptions,
): Promise<Waveform> {
  const outPath = typeof outPathOrOptions === 'string' ? outPathOrOptions : undefined;
  const options = (typeof outPathOrOptions === 'string' ? maybeOptions : outPathOrOptions) ?? {};
  const tempPath = outPath === undefined ? undefined : `${outPath}${TMP_SUFFIX}`;
  try {
    const prepared = await prepareAudioSource(sourcePath, options, outPath);
    if (tempPath !== undefined) await removeTempFile(tempPath);
    const waveform = toWaveform(await decodePreparedAudio(sourcePath, prepared, options));
    if (outPath !== undefined && tempPath !== undefined) {
      await writeFile(tempPath, serializeWaveform(waveform), 'utf8');
      if (isAborted(options.signal)) throw cancelled();
      await rename(tempPath, outPath);
    }
    return waveform;
  } catch (error) {
    if (tempPath !== undefined) await removeTempFile(tempPath);
    throw error;
  }
}

interface PreparedAudio {
  source: ProbeResult;
  windows10Ms: number;
  windows100Ms: number;
}

async function prepareAudioSource(
  sourcePath: string,
  options: AudioAnalysisOptions,
  outPath?: string,
): Promise<PreparedAudio> {
  const { signal } = options;
  if (isAborted(signal)) throw cancelled();
  const sourceInfo = await stat(sourcePath).catch(() => null);
  if (sourceInfo?.isFile() !== true) {
    throw new AveError('E_MEDIA_MISSING', 'The source file could not be found.');
  }
  if (outPath !== undefined) {
    const outputInfo = await stat(path.dirname(outPath)).catch(() => null);
    if (outputInfo?.isDirectory() !== true) {
      throw new AveError('E_INTERNAL', 'The output folder could not be found.', {
        reason: 'output directory missing',
      });
    }
  }
  const source =
    options.probe ??
    (await probe(sourcePath, {
      ...(options.ffprobePath === undefined ? {} : { ffprobePath: options.ffprobePath }),
      ...(signal === undefined ? {} : { signal }),
    }));
  if (source.audio === null) throw unsupported('no audio stream');
  if (!(source.durationUs > 0)) throw unsupported('no audio duration');
  return {
    source,
    windows10Ms: Math.ceil(source.durationUs / FINE_WINDOW_US),
    windows100Ms: Math.ceil(source.durationUs / COARSE_WINDOW_US),
  };
}

async function decodePreparedAudio(
  sourcePath: string,
  prepared: PreparedAudio,
  options: AudioAnalysisOptions,
): Promise<DecodedAudioWindows> {
  const fineAnalyzer = new PcmAnalyzer(FINE_WINDOW_SAMPLES, prepared.windows10Ms);
  const coarseAnalyzer = new PcmAnalyzer(COARSE_WINDOW_SAMPLES, prepared.windows100Ms);
  const result = await runBinaryStream(
    options.ffmpegPath ?? resolveFfmpegPath(),
    buildWaveformArgs(sourcePath),
    {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.onSpawn === undefined ? {} : { onSpawn: options.onSpawn }),
      onStdoutChunk: (chunk) => {
        fineAnalyzer.push(chunk);
        coarseAnalyzer.push(chunk);
      },
    },
  );
  if (result.exitCode !== 0) {
    throw mapFfmpegFailure(result.stderrTail, result.exitCode, DECODE_FAILED);
  }
  return {
    windows10Ms: fineAnalyzer.end(),
    windows100Ms: coarseAnalyzer.end(),
  };
}

function toWaveform(decoded: DecodedAudioWindows): Waveform {
  return {
    sampleRate: SAMPLE_RATE,
    levels: [
      toLevel(FINE_WINDOW_MS, decoded.windows10Ms),
      toLevel(COARSE_WINDOW_MS, decoded.windows100Ms),
    ],
  };
}

function toLevel(
  windowMs: typeof FINE_WINDOW_MS | typeof COARSE_WINDOW_MS,
  windows: readonly PcmWindowStats[],
): WaveformLevel {
  return {
    windowMs,
    min: windows.map((item) => item.min),
    max: windows.map((item) => item.max),
  };
}

function unsupported(reason: string): AveError {
  return new AveError('E_MEDIA_UNSUPPORTED', 'This file cannot be edited yet.', { reason });
}

function cancelled(): AveError {
  return new AveError('E_CANCELLED', 'Audio analysis was cancelled.');
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** Best-effort temp removal that never rejects; retries Windows sharing violations. */
async function removeTempFile(tempPath: string): Promise<void> {
  for (let attempt = 1; attempt <= CLEANUP_ATTEMPTS; attempt += 1) {
    try {
      await rm(tempPath, { force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if ((code !== 'EPERM' && code !== 'EBUSY') || attempt === CLEANUP_ATTEMPTS) return;
      await delay(CLEANUP_RETRY_MS);
    }
  }
}
