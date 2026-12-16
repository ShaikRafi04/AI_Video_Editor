import { rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AveError } from '@ave/schema';
import { resolveFfmpegPath } from './binaries.js';
import { mapFfmpegFailure } from './ffmpeg-failure.js';
import { probe, type ProbeResult } from './probe.js';
import { createProgressParser, runProcess } from './process.js';

const TMP_SUFFIX = '.tmp';
const CLEANUP_ATTEMPTS = 3;
const CLEANUP_RETRY_MS = 50;
const MAX_RUN_PROGRESS = 0.99;

/** Options for {@link extractAsrAudio}. */
export interface ExtractAsrAudioOptions {
  signal?: AbortSignal;
  /** Receives 0 at the start, monotonic values below 1 during extraction, and 1 after the rename. */
  onProgress?: (progress: number) => void;
  /** Reuses an existing source probe and skips spawning FFprobe. */
  probe?: ProbeResult;
  /** Absolute FFmpeg path; defaults to the pinned repository binary. */
  ffmpegPath?: string;
  /** Absolute FFprobe path; defaults to the pinned repository binary. */
  ffprobePath?: string;
  /** Receives the spawned FFmpeg pid; useful for cancellation registries and tests. */
  onSpawn?: (pid: number) => void;
}

/**
 * Build the Appendix B.4 ASR-audio argv: mono 16 kHz signed 16-bit PCM WAV
 * written to `<outPath>.tmp` with progress on stdout and an explicit WAV muxer.
 */
export function buildAsrAudioArgs(sourcePath: string, outPath: string): string[] {
  return [
    '-hide_banner',
    '-y',
    '-i',
    sourcePath,
    '-vn',
    '-ac',
    '1',
    '-ar',
    '16000',
    '-c:a',
    'pcm_s16le',
    '-progress',
    'pipe:1',
    '-nostats',
    '-f',
    'wav',
    `${outPath}${TMP_SUFFIX}`,
  ];
}

/**
 * Extract mono 16 kHz signed 16-bit PCM WAV for ASR, writing atomically via
 * `<outPath>.tmp`. The output directory must already exist. On any error or
 * abort the temp file is removed before the original error is rethrown;
 * `E_CANCELLED` never leaves a partial output behind.
 */
export async function extractAsrAudio(
  sourcePath: string,
  outPath: string,
  options: ExtractAsrAudioOptions = {},
): Promise<void> {
  const { signal } = options;
  if (isAborted(signal)) throw cancelled();
  if (outPath.trim() === '') {
    throw new AveError('E_INTERNAL', 'The output path is missing.', {
      reason: 'output path missing',
    });
  }
  const sourceInfo = await stat(sourcePath).catch(() => null);
  if (sourceInfo?.isFile() !== true) {
    throw new AveError('E_MEDIA_MISSING', 'The source file could not be found.');
  }
  const outputInfo = await stat(path.dirname(outPath)).catch(() => null);
  if (outputInfo?.isDirectory() !== true) {
    throw new AveError('E_INTERNAL', 'The output folder could not be found.', {
      reason: 'output directory missing',
    });
  }
  const source =
    options.probe ??
    (await probe(sourcePath, {
      ...(options.ffprobePath === undefined ? {} : { ffprobePath: options.ffprobePath }),
      ...(signal === undefined ? {} : { signal }),
    }));
  if (source.audio === null) throw unsupported('no audio stream');
  if (!(source.durationUs > 0)) throw unsupported('no audio duration');

  const tempPath = `${outPath}${TMP_SUFFIX}`;
  try {
    await removeTemp(tempPath);
    options.onProgress?.(0);
    let lastProgress = 0;
    const emitProgress = (value: number): void => {
      const capped = Math.min(value, MAX_RUN_PROGRESS);
      if (capped <= lastProgress) return;
      lastProgress = capped;
      options.onProgress?.(capped);
    };
    const parseProgress = createProgressParser(source.durationUs, emitProgress);
    const result = await runProcess(
      options.ffmpegPath ?? resolveFfmpegPath(),
      buildAsrAudioArgs(sourcePath, outPath),
      {
        ...(signal === undefined ? {} : { signal }),
        ...(options.onSpawn === undefined ? {} : { onSpawn: options.onSpawn }),
        onStdoutLine: parseProgress,
      },
    );
    if (result.exitCode !== 0) {
      throw mapFfmpegFailure(
        result.stderrTail,
        result.exitCode,
        'The audio could not be extracted.',
      );
    }
    const tempInfo = await stat(tempPath).catch(() => null);
    if (tempInfo?.isFile() !== true) {
      throw new AveError('E_RENDER_FAILED', 'The audio could not be extracted.', {
        reason: 'missing output file',
      });
    }
    if (isAborted(signal)) throw cancelled();
    await rename(tempPath, outPath);
    options.onProgress?.(1);
  } catch (error) {
    await removeTemp(tempPath);
    throw error;
  }
}

function unsupported(reason: string): AveError {
  return new AveError('E_MEDIA_UNSUPPORTED', 'This file cannot be edited yet.', { reason });
}

function cancelled(): AveError {
  return new AveError('E_CANCELLED', 'ASR audio extraction was cancelled.');
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** Best-effort temp removal that never rejects; retries Windows sharing violations. */
async function removeTemp(tempPath: string): Promise<void> {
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
