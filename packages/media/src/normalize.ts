import { rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AveError, framesToUs, Rational as RationalSchema } from '@ave/schema';
import type { Rational } from '@ave/schema';
import { resolveFfmpegPath } from './binaries.js';
import { probe, type ProbeResult } from './probe.js';
import { createProgressParser, runProcess } from './process.js';

/** Source and destination for one CFR normalization; the temp file is `<outPath>.tmp`. */
export interface NormalizeCfrPaths {
  sourcePath: string;
  outPath: string;
}

/** Options for {@link normalizeCfr}. */
export interface NormalizeCfrOptions {
  signal?: AbortSignal;
  /** Receives 0 at the start, monotonic 0..1 during encoding, and 1 after the rename. */
  onProgress?: (progress: number) => void;
  /** Reuses an existing source probe and skips spawning FFprobe for the source. */
  probe?: ProbeResult;
  /** Exact target rate; defaults to the nearest standard rate to the source fps. */
  targetFps?: Rational;
  ffmpegPath?: string;
  ffprobePath?: string;
  /** Receives the spawned FFmpeg pid; useful for cancellation registries and tests. */
  onSpawn?: (pid: number) => void;
}

/** Result of a successful {@link normalizeCfr}. */
export interface NormalizeCfrResult {
  path: string;
  fps: Rational;
  warning: 'Normalized to constant frame rate';
}

const TMP_SUFFIX = '.tmp';
const CLEANUP_ATTEMPTS = 3;
const CLEANUP_RETRY_MS = 50;
const VIDEO_ARGS = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '14', '-pix_fmt', 'yuv420p'];
const FIRST_STANDARD_FPS: Rational = { num: 24000, den: 1001 };
const STANDARD_FPS: readonly Rational[] = [
  FIRST_STANDARD_FPS,
  { num: 24, den: 1 },
  { num: 25, den: 1 },
  { num: 30000, den: 1001 },
  { num: 30, den: 1 },
  { num: 50, den: 1 },
  { num: 60000, den: 1001 },
  { num: 60, den: 1 },
];

/**
 * Pick the closest standard frame rate to `fps` using integer cross-products,
 * never floating point. Candidates are 24000/1001, 24, 25, 30000/1001, 30, 50,
 * 60000/1001 and 60; ties keep the lower rate.
 */
export function selectTargetFps(fps: Rational): Rational {
  let best = FIRST_STANDARD_FPS;
  for (const candidate of STANDARD_FPS) {
    if (isCloser(fps, candidate, best)) best = candidate;
  }
  return { ...best };
}

/**
 * Build the CFR working-copy argv: H.264 CRF 14 `veryfast`, exact target `fps`,
 * unchanged resolution, and AAC 256k only when the source has audio. The `fps`
 * expression has no comma and therefore needs no libavfilter quoting.
 */
export function buildNormalizeCfrArgs(
  source: ProbeResult,
  targetFps: Rational,
  paths: NormalizeCfrPaths,
): string[] {
  if (source.video === null) {
    throw new AveError('E_MEDIA_UNSUPPORTED', 'This file cannot be edited yet.', {
      reason: 'no video stream',
    });
  }
  const target = parseTargetFps(targetFps);
  const audioMap = source.audio === null ? [] : ['-map', '0:a:0'];
  const audioCodec = source.audio === null ? [] : ['-c:a', 'aac', '-b:a', '256k'];
  return [
    '-hide_banner',
    '-y',
    '-i',
    paths.sourcePath,
    '-map',
    '0:v:0',
    ...audioMap,
    '-vf',
    `fps=${target.num}/${target.den}`,
    ...VIDEO_ARGS,
    ...audioCodec,
    '-progress',
    'pipe:1',
    '-nostats',
    '-f',
    'mp4',
    `${paths.outPath}${TMP_SUFFIX}`,
  ];
}

/**
 * Validate a normalized working copy: video present, CFR, exact target rational,
 * audio preserved when present, and duration within one frame. Failures use
 * `E_RENDER_FAILED` with a short check name and never include paths.
 */
export function assertNormalizedCfr(
  source: ProbeResult,
  output: ProbeResult,
  targetFps: Rational,
): void {
  const target = parseTargetFps(targetFps);
  if (source.video === null) throw validationFailure('source has no video stream');
  const video = output.video;
  if (video === null) throw validationFailure('normalized copy has no video stream');
  if (video.isVfr) throw validationFailure('variable frame rate');
  if (video.fps.num * target.den !== target.num * video.fps.den)
    throw validationFailure('fps mismatch');
  if (source.audio !== null && output.audio === null)
    throw validationFailure('audio stream missing');
  const toleranceUs = framesToUs(1, target);
  if (source.durationUs > 0 && Math.abs(output.durationUs - source.durationUs) > toleranceUs) {
    throw validationFailure('duration drift');
  }
}

const FAILURE_PATTERNS = [
  [
    /no space left on device|not enough space on the disk|enospc|disk full/i,
    'E_DISK_SPACE',
    'Not enough free space to create the working copy.',
  ],
  [/no such file or directory/i, 'E_MEDIA_MISSING', 'The source file could not be found.'],
  [
    /unknown encoder|encoder .*not found|encoder .*not available/i,
    'E_BINARY_MISSING',
    'A required component is missing. Re-run setup.',
  ],
  [
    /truncat|error while decoding|invalid nal|corrupt|partial file|decode_slice_header/i,
    'E_MEDIA_CORRUPT',
    'This file appears to be damaged.',
  ],
  [
    /invalid data found when processing input|could not find codec parameters|unsupported codec|unknown codec/i,
    'E_MEDIA_UNSUPPORTED',
    'This file cannot be edited yet.',
  ],
] as const;

/** Map a non-zero FFmpeg exit to a PRD 12.4 error without exposing stderr or paths. */
export function mapNormalizeCfrFailure(stderr: string, exitCode: number | null): AveError {
  const reason = `ffmpeg exit ${exitCode ?? 'unknown'}`;
  for (const [pattern, code, message] of FAILURE_PATTERNS) {
    if (pattern.test(stderr)) return new AveError(code, message, { reason });
  }
  return new AveError(
    'E_RENDER_FAILED',
    'The constant-frame-rate working copy could not be created.',
    { reason },
  );
}

/**
 * Create a constant-frame-rate working copy of a VFR source. The encode writes
 * `<outPath>.tmp`, is re-probed and validated, then renamed atomically. The
 * output directory must already exist; CFR and audio-only sources are rejected.
 * On error or abort the temp file is removed without masking the original error.
 */
export async function normalizeCfr(
  sourcePath: string,
  outPath: string,
  options: NormalizeCfrOptions = {},
): Promise<NormalizeCfrResult> {
  const { signal, onProgress } = options;
  if (isAborted(signal)) throw new AveError('E_CANCELLED', 'CFR normalization was cancelled.');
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
  const probeOptions = {
    ...(options.ffprobePath === undefined ? {} : { ffprobePath: options.ffprobePath }),
    ...(signal === undefined ? {} : { signal }),
  };
  const source = options.probe ?? (await probe(sourcePath, probeOptions));
  if (source.video === null) {
    throw new AveError('E_MEDIA_UNSUPPORTED', 'This file cannot be edited yet.', {
      reason: 'no video stream',
    });
  }
  if (!source.video.isVfr) {
    throw new AveError('E_MEDIA_UNSUPPORTED', 'This file is already constant frame rate.', {
      reason: 'source is already constant frame rate',
    });
  }
  const targetFps =
    options.targetFps === undefined
      ? selectTargetFps(source.video.fps)
      : parseTargetFps(options.targetFps);
  const tempPath = `${outPath}${TMP_SUFFIX}`;
  await removeTemp(tempPath);
  onProgress?.(0);
  const parseProgress = createProgressParser(source.durationUs, (value) => onProgress?.(value));
  try {
    const result = await runProcess(
      options.ffmpegPath ?? resolveFfmpegPath(),
      buildNormalizeCfrArgs(source, targetFps, { sourcePath, outPath }),
      {
        ...(signal === undefined ? {} : { signal }),
        ...(options.onSpawn === undefined ? {} : { onSpawn: options.onSpawn }),
        onStdoutLine: parseProgress,
      },
    );
    if (result.exitCode !== 0) throw mapNormalizeCfrFailure(result.stderrTail, result.exitCode);
    const output = await probe(tempPath, probeOptions);
    assertNormalizedCfr(source, output, targetFps);
    if (isAborted(signal)) throw new AveError('E_CANCELLED', 'CFR normalization was cancelled.');
    await rename(tempPath, outPath);
    onProgress?.(1);
    return { path: outPath, fps: targetFps, warning: 'Normalized to constant frame rate' };
  } catch (error) {
    await removeTemp(tempPath);
    throw error;
  }
}

function parseTargetFps(value: Rational): Rational {
  const parsed = RationalSchema.safeParse(value);
  if (!parsed.success) {
    throw new AveError('E_INTERNAL', 'The target frame rate is invalid.', {
      reason: 'invalid target frame rate',
    });
  }
  const divisor = gcd(parsed.data.num, parsed.data.den);
  return { num: parsed.data.num / divisor, den: parsed.data.den / divisor };
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

function isCloser(fps: Rational, candidate: Rational, best: Rational): boolean {
  const candidateDistance = Math.abs(fps.num * candidate.den - candidate.num * fps.den);
  const bestDistance = Math.abs(fps.num * best.den - best.num * fps.den);
  return candidateDistance * best.den < bestDistance * candidate.den;
}

function validationFailure(reason: string): AveError {
  return new AveError('E_RENDER_FAILED', 'The normalized working copy could not be validated.', {
    reason,
  });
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
