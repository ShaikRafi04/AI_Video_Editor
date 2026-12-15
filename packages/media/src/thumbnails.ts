import { mkdtemp, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AveError } from '@ave/schema';
import { resolveFfmpegPath } from './binaries.js';
import { mapFfmpegFailure } from './ffmpeg-failure.js';
import { probe, type ProbeResult } from './probe.js';
import { createProgressParser, runProcess } from './process.js';

/** Source and output directory for a thumbnail encode. */
export interface ThumbnailPaths {
  sourcePath: string;
  outDir: string;
}

/** One nominally planned thumbnail before encoding. */
export interface ThumbnailPlan {
  /** Canonical five-digit file name, `t_00001.jpg` ... */
  name: string;
  /** Zero-based source time (`index * intervalUs`), not clamped. */
  timeUs: number;
}

/** A published thumbnail and its source time. */
export interface Thumbnail {
  path: string;
  timeUs: number;
}

/** Options for {@link makeThumbnails}. */
export interface MakeThumbnailsOptions {
  signal?: AbortSignal;
  /** Receives 0 before the spawn, monotonic 0..1 during encoding, and 1 after publishing. */
  onProgress?: (progress: number) => void;
  probe?: ProbeResult;
  /** Seconds between thumbnails; an integer in 1..3600, default 10. */
  intervalSec?: number;
  ffmpegPath?: string;
  ffprobePath?: string;
  /** Receives the spawned FFmpeg pid; useful for cancellation registries and tests. */
  onSpawn?: (pid: number) => void;
}

const DEFAULT_INTERVAL_SEC = 10;
const THUMBNAIL_NAME = /^t_\d{5}\.jpg$/;
const CLEANUP_ATTEMPTS = 3;
const CLEANUP_RETRY_MS = 50;

/**
 * Build the Appendix B.4 thumbnail argv: 90 px high JPEGs at `1/intervalSec`,
 * with progress on stdout. The output directory must exist. Audio-only sources
 * and non-integer or out-of-range intervals are rejected before any spawn.
 */
export function buildThumbnailArgs(
  source: ProbeResult,
  paths: ThumbnailPaths,
  intervalSec = DEFAULT_INTERVAL_SEC,
): string[] {
  if (source.video === null) throw unsupported('no video stream');
  const interval = parseInterval(intervalSec);
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    paths.sourcePath,
    '-map',
    '0:v:0',
    '-vf',
    `fps=1/${interval},scale=-2:90`,
    '-progress',
    'pipe:1',
    '-nostats',
    path.join(paths.outDir, 't_%05d.jpg'),
  ];
}

/**
 * Plan the nominal thumbnails for a duration: `ceil(durationUs / intervalUs)`
 * entries with five-digit names and zero-based `timeUs` values. Actual FFmpeg
 * `fps=1/N` output may differ by one at a boundary tail.
 */
export function planThumbnails(
  durationUs: number,
  intervalSec = DEFAULT_INTERVAL_SEC,
): ThumbnailPlan[] {
  if (!Number.isFinite(durationUs) || durationUs <= 0) throw unsupported('no video duration');
  const intervalUs = parseInterval(intervalSec) * 1_000_000;
  const count = Math.ceil(durationUs / intervalUs);
  return Array.from({ length: count }, (_, index) => ({
    name: thumbnailName(index),
    timeUs: index * intervalUs,
  }));
}

/**
 * Extract JPEG thumbnails into an existing `outDir`. FFmpeg writes into a
 * private temp directory; the output is validated, stale canonical JPEGs are
 * removed, then the new files are renamed into place. Cancellation, failures
 * and validation errors leave no temp directory.
 */
export async function makeThumbnails(
  sourcePath: string,
  outDir: string,
  options: MakeThumbnailsOptions = {},
): Promise<Thumbnail[]> {
  const { signal, onProgress } = options;
  if (isAborted(signal)) throw cancelled();
  const sourceInfo = await stat(sourcePath).catch(() => null);
  if (sourceInfo?.isFile() !== true) {
    throw new AveError('E_MEDIA_MISSING', 'The source file could not be found.');
  }
  const outputInfo = await stat(outDir).catch(() => null);
  if (outputInfo?.isDirectory() !== true) {
    throw new AveError('E_INTERNAL', 'The output folder could not be found.', {
      reason: 'output directory missing',
    });
  }
  const intervalSec = parseInterval(options.intervalSec ?? DEFAULT_INTERVAL_SEC);
  const probeOptions = {
    ...(options.ffprobePath === undefined ? {} : { ffprobePath: options.ffprobePath }),
    ...(signal === undefined ? {} : { signal }),
  };
  const source = options.probe ?? (await probe(sourcePath, probeOptions));
  if (source.video === null) throw unsupported('no video stream');
  if (!(source.durationUs > 0)) throw unsupported('no video duration');

  const expectedCount = planThumbnails(source.durationUs, intervalSec).length;
  const intervalUs = intervalSec * 1_000_000;
  const tempDir = await mkdtemp(path.join(outDir, '.ave-thumbs-'));
  onProgress?.(0);
  const parseProgress = createProgressParser(source.durationUs, (value) => onProgress?.(value));
  try {
    const result = await runProcess(
      options.ffmpegPath ?? resolveFfmpegPath(),
      buildThumbnailArgs(source, { sourcePath, outDir: tempDir }, intervalSec),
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
        'Thumbnails could not be created.',
      );
    }
    const files = await readThumbnailFiles(tempDir);
    await assertThumbnailFiles(tempDir, files, expectedCount);
    if (isAborted(signal)) throw cancelled();
    await removeStaleThumbnails(outDir);
    const thumbnails: Thumbnail[] = [];
    for (const [index, file] of files.entries()) {
      const target = path.join(outDir, thumbnailName(index));
      await rename(path.join(tempDir, file), target);
      thumbnails.push({
        path: target,
        timeUs: thumbnailTimeUs(index, intervalUs, source.durationUs),
      });
    }
    onProgress?.(1);
    return thumbnails;
  } finally {
    await removeTempDir(tempDir);
  }
}

function parseInterval(intervalSec: number): number {
  if (!Number.isInteger(intervalSec) || intervalSec < 1 || intervalSec > 3600) {
    throw new AveError('E_INTERNAL', 'The thumbnail interval is invalid.', {
      reason: 'invalid thumbnail interval',
    });
  }
  return intervalSec;
}

function thumbnailName(index: number): string {
  return `t_${String(index + 1).padStart(5, '0')}.jpg`;
}

/** Clamp a thumbnail's nominal source time to the source duration. */
export function thumbnailTimeUs(index: number, intervalUs: number, durationUs: number): number {
  return Math.min(index * intervalUs, durationUs);
}

function unsupported(reason: string): AveError {
  return new AveError('E_MEDIA_UNSUPPORTED', 'This file cannot be edited yet.', { reason });
}

function cancelled(): AveError {
  return new AveError('E_CANCELLED', 'Thumbnail creation was cancelled.');
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function validationFailure(reason: string): AveError {
  return new AveError('E_RENDER_FAILED', 'Thumbnails could not be validated.', { reason });
}

async function readThumbnailFiles(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((name) => THUMBNAIL_NAME.test(name)).sort();
}

async function assertThumbnailFiles(
  dir: string,
  files: readonly string[],
  expected: number,
): Promise<void> {
  if (files.length < 1 || Math.abs(files.length - expected) > 1) {
    throw validationFailure('thumbnail count mismatch');
  }
  for (const file of files) {
    const data = await readFile(path.join(dir, file)).catch(() => null);
    if (data === null || data.length < 2 || data[0] !== 0xff || data[1] !== 0xd8) {
      throw validationFailure('invalid thumbnail file');
    }
  }
}

async function removeStaleThumbnails(outDir: string): Promise<void> {
  for (const entry of await readdir(outDir, { withFileTypes: true })) {
    if (entry.isFile() && THUMBNAIL_NAME.test(entry.name)) {
      await rm(path.join(outDir, entry.name), { force: true });
    }
  }
}

/** Best-effort recursive temp removal; retries Windows sharing violations and never rejects. */
async function removeTempDir(tempDir: string): Promise<void> {
  for (let attempt = 1; attempt <= CLEANUP_ATTEMPTS; attempt += 1) {
    try {
      await rm(tempDir, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if ((code !== 'EPERM' && code !== 'EBUSY') || attempt === CLEANUP_ATTEMPTS) return;
      await delay(CLEANUP_RETRY_MS);
    }
  }
}
