import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { AveError, MediaAsset, type Rational } from '@ave/schema';
import { z } from 'zod';
import { resolveFfprobePath } from './binaries.js';

const Str = z.string().optional();
const Num = z.number().optional();
const RawStreamSchema = z.object({
  codec_type: Str,
  codec_name: Str,
  width: Num,
  height: Num,
  pix_fmt: Str,
  r_frame_rate: Str,
  avg_frame_rate: Str,
  sample_rate: Str,
  channels: Num,
  tags: z.record(z.string(), z.string()).optional(),
  side_data_list: z.array(z.object({ side_data_type: Str, rotation: Num })).optional(),
  disposition: z.record(z.string(), z.number()).optional(),
});
const RawProbeSchema = z.object({
  streams: z.array(RawStreamSchema).optional(),
  format: z.object({ format_name: Str, duration: Str }).optional(),
});
const RawPacketsSchema = z.object({ packets: z.array(z.object({ duration: Num })).optional() });
type RawStream = z.infer<typeof RawStreamSchema>;

export const ProbeResultSchema = MediaAsset.pick({ video: true, audio: true }).extend({
  container: z.string().min(1),
  durationUs: z.number().int().nonnegative(),
  warnings: z.array(z.string()),
});
export type ProbeResult = z.infer<typeof ProbeResultSchema>;
export type ProbeVideoStream = NonNullable<ProbeResult['video']>;
export type ProbeAudioStream = NonNullable<ProbeResult['audio']>;
export type RotationDeg = 0 | 90 | 180 | 270;

export interface ProbeOptions {
  /** Absolute FFprobe path; defaults to the pinned repository binary. */
  ffprobePath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const BASE_ARGS = ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format'];
const PACKET_ARGS = ['-v', 'error', '-select_streams', 'v:0', '-show_packets', '-read_intervals'];
const DEFAULT_TIMEOUT_MS = 30_000;
const ROTATIONS = [0, 90, 180, 270] as const;

/** Map parsed ffprobe JSON to a ProbeResult; packet durations feed the VFR check. */
export function parseProbeOutput(raw: unknown, durations: readonly number[] = []): ProbeResult {
  return mapProbe(parseRaw(RawProbeSchema, raw), durations);
}

/** Classify a non-zero ffprobe exit; diagnostic text is never returned to callers. */
export function mapFfprobeFailure(stderr: string, exitCode: number | null): AveError {
  const text = stderr.toLowerCase();
  if (text.includes('no such file or directory')) {
    return new AveError('E_MEDIA_MISSING', 'The source file could not be found.');
  }
  const corrupt = /truncat|error while decoding|invalid nal|corrupt|partial file/.test(text);
  return new AveError(
    corrupt ? 'E_MEDIA_CORRUPT' : 'E_MEDIA_UNSUPPORTED',
    corrupt ? 'This file appears to be damaged.' : 'This file cannot be edited yet.',
    { reason: `ffprobe exit ${exitCode ?? 'unknown'}` },
  );
}

/** Probe a media file with the pinned FFprobe and validate the result. */
export async function probe(filePath: string, options: ProbeOptions = {}): Promise<ProbeResult> {
  if (options.signal?.aborted) throw new AveError('E_CANCELLED', 'Probe cancelled.');
  const info = await stat(filePath).catch(() => null);
  if (info?.isFile() !== true) {
    throw new AveError('E_MEDIA_MISSING', 'The source file could not be found.');
  }
  const ffprobePath = options.ffprobePath ?? resolveFfprobePath();
  const stdout = await runFfprobe(ffprobePath, [...BASE_ARGS, filePath], options);
  const durations = await readPacketDurations(ffprobePath, filePath, options);
  return parseProbeOutput(parseJson(stdout), durations);
}

async function readPacketDurations(
  ffprobePath: string,
  filePath: string,
  options: ProbeOptions,
): Promise<number[]> {
  const args = [...PACKET_ARGS, '%+#500', '-print_format', 'json', filePath];
  const stdout = await runFfprobe(ffprobePath, args, options);
  const { packets = [] } = parseRaw(RawPacketsSchema, parseJson(stdout));
  return packets.flatMap((packet) => (packet.duration === undefined ? [] : [packet.duration]));
}

function mapProbe(data: z.infer<typeof RawProbeSchema>, durations: readonly number[]): ProbeResult {
  const streams = data.streams ?? [];
  const video = selectVideo(streams, durations);
  const audio = selectAudio(streams);
  if (video === null && audio === null) {
    throw new AveError('E_MEDIA_UNSUPPORTED', 'This file cannot be edited yet.', {
      reason: 'no usable video or audio stream',
    });
  }
  const warnings = [
    ...(video?.isVfr
      ? ['Variable frame rate detected; a constant-frame-rate working copy is required.']
      : []),
    ...(video?.rotationDeg ? [`Display rotation is ${video.rotationDeg} degrees.`] : []),
  ];
  return ProbeResultSchema.parse({
    container: data.format?.format_name ?? 'unknown',
    durationUs: Number.isFinite(Number(data.format?.duration))
      ? Math.round(Number(data.format?.duration) * 1_000_000)
      : 0,
    video,
    audio,
    warnings,
  });
}

function selectVideo(
  streams: readonly RawStream[],
  durations: readonly number[],
): ProbeVideoStream | null {
  for (const stream of streams) {
    const fps = parseRational(stream.r_frame_rate) ?? parseRational(stream.avg_frame_rate);
    if (
      stream.codec_type !== 'video' ||
      (stream.disposition?.attached_pic ?? 0) !== 0 ||
      fps === null ||
      (stream.width ?? 0) <= 0 ||
      (stream.height ?? 0) <= 0
    ) {
      continue;
    }
    return {
      width: stream.width ?? 0,
      height: stream.height ?? 0,
      fps,
      rotationDeg: rotationOf(stream),
      isVfr: ratesDiffer(stream) || durationsVary(durations),
      codec: stream.codec_name ?? 'unknown',
      pixFmt: stream.pix_fmt ?? 'unknown',
    };
  }
  return null;
}

function selectAudio(streams: readonly RawStream[]): ProbeAudioStream | null {
  const stream = streams.find(
    (item) =>
      item.codec_type === 'audio' &&
      Number.isSafeInteger(Number(item.sample_rate)) &&
      Number(item.sample_rate) > 0 &&
      (item.channels ?? 0) > 0,
  );
  if (stream === undefined) return null;
  return {
    sampleRate: Number(stream.sample_rate),
    channels: stream.channels ?? 0,
    codec: stream.codec_name ?? 'unknown',
  };
}

function parseRational(value: string | undefined): Rational | null {
  const match = /^(\d+)\/(\d+)$/.exec(value ?? '');
  const num = Number(match?.[1]);
  const den = Number(match?.[2]);
  return Number.isSafeInteger(num) && Number.isSafeInteger(den) && num > 0 && den > 0
    ? { num, den }
    : null;
}

function rotationOf(stream: RawStream): RotationDeg {
  const side = stream.side_data_list?.find(
    (item) => item.side_data_type === 'Display Matrix' && item.rotation !== undefined,
  );
  const tag = Number(stream.tags?.rotate ?? stream.tags?.Rotate);
  const raw = side?.rotation ?? (Number.isFinite(tag) ? tag : 0);
  return ROTATIONS[((Math.round(raw / 90) % 4) + 4) % 4] ?? 0;
}

function ratesDiffer(stream: RawStream): boolean {
  const nominal = parseRational(stream.r_frame_rate);
  const average = parseRational(stream.avg_frame_rate);
  if (nominal === null || average === null) return false;
  return (
    Math.abs(nominal.num * average.den - average.num * nominal.den) * 1000 >
    5 * average.den * nominal.num
  );
}

function durationsVary(durations: readonly number[]): boolean {
  const positive = durations.filter((duration) => Number.isFinite(duration) && duration > 0);
  if (positive.length < 2) return false;
  const minimum = Math.min(...positive);
  return (Math.max(...positive) - minimum) * 100 > minimum;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new AveError('E_INTERNAL', 'ffprobe returned invalid JSON.', { cause: error });
  }
}

function parseRaw<T extends z.ZodType>(schema: T, raw: unknown): z.infer<T> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new AveError('E_INTERNAL', 'ffprobe returned an unexpected JSON shape.', {
      cause: parsed.error,
    });
  }
  return parsed.data;
}

function runFfprobe(
  ffprobePath: string,
  args: readonly string[],
  options: ProbeOptions,
): Promise<string> {
  const { signal } = options;
  if (signal?.aborted) return Promise.reject(new AveError('E_CANCELLED', 'Probe cancelled.'));
  const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const abort = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  return new Promise((resolve, reject) => {
    const child = spawn(ffprobePath, [...args], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      signal: abort,
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.name === 'AbortError') {
        reject(
          signal?.aborted
            ? new AveError('E_CANCELLED', 'Probe cancelled.')
            : new AveError('E_INTERNAL', 'ffprobe timed out.'),
        );
      } else if (error.code === 'ENOENT' || error.code === 'EACCES') {
        reject(
          new AveError('E_BINARY_MISSING', 'A required component is missing. Re-run setup.', {
            reason: 'ffprobe not found',
            cause: error,
          }),
        );
      } else {
        reject(new AveError('E_INTERNAL', 'ffprobe could not be started.', { cause: error }));
      }
    });
    child.on('close', (code) =>
      code === 0 ? resolve(stdout) : reject(mapFfprobeFailure(stderr, code)),
    );
  });
}
