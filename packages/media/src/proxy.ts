import { rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AveError, framesToUs } from '@ave/schema';
import { resolveFfmpegPath } from './binaries.js';
import { probe, type ProbeResult } from './probe.js';
import { createProgressParser, runProcess } from './process.js';

/** Source and destination for one proxy encode; the temp file is `<outPath>.tmp`. */
export interface ProxyPaths {
  sourcePath: string;
  outPath: string;
}

/** Options for {@link makeProxy}. */
export interface MakeProxyOptions {
  signal?: AbortSignal;
  /** Receives 0 at the start, monotonic 0..1 during encoding, and 1 after the rename. */
  onProgress?: (progress: number) => void;
  /** Reuses an existing source probe and skips spawning FFprobe. */
  probe?: ProbeResult;
  ffmpegPath?: string;
  ffprobePath?: string;
  /** Receives the spawned FFmpeg pid; useful for cancellation registries and tests. */
  onSpawn?: (pid: number) => void;
}

const TMP_SUFFIX = '.tmp';
const CLEANUP_ATTEMPTS = 3;
const CLEANUP_RETRY_MS = 50;
const MISSING_FILE = /no such file or directory/i;
const MISSING_ENCODER = /unknown encoder|encoder .*not found|encoder .*not available/i;
const DISK_SPACE = /no space left on device|not enough space on the disk|enospc|disk full/i;
const CORRUPT =
  /truncat|error while decoding|invalid nal|corrupt|partial file|decode_slice_header/i;
const UNSUPPORTED =
  /invalid data found when processing input|could not find codec parameters|unsupported codec|unknown codec/i;

/**
 * Build the Appendix B.4 proxy argument array. Scale height is `min(720,ih)`,
 * or `min(720,ih-1)` when the displayed height is odd so `scale=-2` stays exact.
 * Audio mapping and AAC flags are emitted only when the source has audio.
 */
export function buildProxyArgs(source: ProbeResult, paths: ProxyPaths): string[] {
  const video = source.video;
  if (video === null) {
    throw new AveError('E_MEDIA_UNSUPPORTED', 'This file cannot be edited yet.', {
      reason: 'no video stream',
    });
  }
  const displayedHeight =
    video.rotationDeg === 90 || video.rotationDeg === 270 ? video.width : video.height;
  const heightExpression = displayedHeight % 2 === 0 ? 'min(720,ih)' : 'min(720,ih-1)';
  const gop = Math.max(1, Math.ceil(video.fps.num / (2 * video.fps.den)));
  const audioMap = source.audio === null ? [] : ['-map', '0:a:0'];
  const audioCodec =
    source.audio === null ? [] : ['-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2'];
  return [
    '-hide_banner',
    '-y',
    '-i',
    paths.sourcePath,
    '-map',
    '0:v:0',
    ...audioMap,
    '-vf',
    `scale=-2:'${heightExpression}',fps=${video.fps.num}/${video.fps.den},format=yuv420p`,
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '24',
    '-g',
    String(gop),
    '-keyint_min',
    String(gop),
    '-sc_threshold',
    '0',
    ...audioCodec,
    '-movflags',
    '+faststart',
    '-progress',
    'pipe:1',
    '-nostats',
    '-f',
    'mp4',
    `${paths.outPath}${TMP_SUFFIX}`,
  ];
}

/**
 * Verify a proxy against its source: video stream present, height at most 720,
 * exact rational fps, constant frame rate, and duration within one source frame.
 * Failures carry the check name as `reason` and never include paths or stderr.
 */
export function assertProxyMatches(source: ProbeResult, proxy: ProbeResult): void {
  const sourceVideo = source.video;
  const proxyVideo = proxy.video;
  if (sourceVideo === null) throw proxyFailure('source has no video stream');
  if (proxyVideo === null) throw proxyFailure('proxy has no video stream');
  if (proxyVideo.height > 720) throw proxyFailure('height exceeds 720');
  if (proxyVideo.fps.num !== sourceVideo.fps.num || proxyVideo.fps.den !== sourceVideo.fps.den) {
    throw proxyFailure('fps mismatch');
  }
  if (proxyVideo.isVfr) throw proxyFailure('variable frame rate');
  const toleranceUs = framesToUs(1, sourceVideo.fps);
  if (source.durationUs > 0 && Math.abs(proxy.durationUs - source.durationUs) > toleranceUs) {
    throw proxyFailure('duration drift');
  }
}

/** Map a non-zero FFmpeg exit to a PRD 12.4 error without exposing stderr or paths. */
export function mapProxyFailure(stderr: string, exitCode: number | null): AveError {
  const reason = `ffmpeg exit ${exitCode ?? 'unknown'}`;
  if (DISK_SPACE.test(stderr)) {
    return new AveError('E_DISK_SPACE', 'Not enough free space to create the proxy.', { reason });
  }
  if (MISSING_FILE.test(stderr)) {
    return new AveError('E_MEDIA_MISSING', 'The source file could not be found.', { reason });
  }
  if (MISSING_ENCODER.test(stderr)) {
    return new AveError('E_BINARY_MISSING', 'A required component is missing. Re-run setup.', {
      reason,
    });
  }
  if (CORRUPT.test(stderr)) {
    return new AveError('E_MEDIA_CORRUPT', 'This file appears to be damaged.', { reason });
  }
  if (UNSUPPORTED.test(stderr)) {
    return new AveError('E_MEDIA_UNSUPPORTED', 'This file cannot be edited yet.', { reason });
  }
  return new AveError('E_RENDER_FAILED', 'The proxy could not be created.', { reason });
}

/**
 * Encode a <=720p H.264 proxy with the Appendix B.4 command, validate it, then
 * atomically rename `<outPath>.tmp` into place. The output directory must exist.
 * On any error or abort the temp file is removed before the original error is
 * rethrown; `E_CANCELLED` never leaves a partial file behind.
 */
export async function makeProxy(
  sourcePath: string,
  outPath: string,
  options: MakeProxyOptions = {},
): Promise<ProbeResult> {
  const { signal, onProgress } = options;
  if (isAborted(signal)) {
    throw new AveError('E_CANCELLED', 'Proxy creation was cancelled.');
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

  const tempPath = `${outPath}${TMP_SUFFIX}`;
  await removeTemp(tempPath);
  onProgress?.(0);
  const parseProgress = createProgressParser(source.durationUs, (value) => onProgress?.(value));
  try {
    const result = await runProcess(
      options.ffmpegPath ?? resolveFfmpegPath(),
      buildProxyArgs(source, { sourcePath, outPath }),
      {
        ...(signal === undefined ? {} : { signal }),
        ...(options.onSpawn === undefined ? {} : { onSpawn: options.onSpawn }),
        onStdoutLine: parseProgress,
      },
    );
    if (result.exitCode !== 0) throw mapProxyFailure(result.stderrTail, result.exitCode);
    const proxy = await probe(tempPath, probeOptions);
    assertProxyMatches(source, proxy);
    if (isAborted(signal)) {
      throw new AveError('E_CANCELLED', 'Proxy creation was cancelled.');
    }
    await rename(tempPath, outPath);
    onProgress?.(1);
    return proxy;
  } catch (error) {
    await removeTemp(tempPath);
    throw error;
  }
}

function proxyFailure(reason: string): AveError {
  return new AveError('E_RENDER_FAILED', 'The proxy could not be validated.', { reason });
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
