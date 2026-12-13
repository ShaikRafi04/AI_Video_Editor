import type { Rational } from '../../../packages/schema/src/time.ts';
import type { CutPlanSegment } from './s2-plan.ts';
import { secondsFromMicros, secondsFromSamples } from './seconds.ts';

export interface SegmentProfile {
  width: number;
  height: number;
  fps: Rational;
  sampleRate: number;
  fadeMs: number;
}

function rate(fps: Rational): string {
  return `${fps.num}/${fps.den}`;
}

/** Build the Appendix B.1 segment command. Limits stay inside the filter graph. */
export function buildSegmentArgs(
  segment: CutPlanSegment,
  sourcePath: string,
  outputPath: string,
  profile: SegmentProfile,
): string[] {
  const { width, height, fps, sampleRate, fadeMs } = profile;
  const fadeSamples = Math.round((fadeMs * sampleRate) / 1000);
  if (fadeSamples < 0 || fadeSamples * 2 > segment.sampleCount) {
    throw new Error(`segment ${segment.timelineIndex} is too short for a ${fadeMs} ms edge fade`);
  }
  const fadeSeconds = secondsFromSamples(fadeSamples, sampleRate);
  const fadeOutStartSeconds = secondsFromSamples(segment.sampleCount - fadeSamples, sampleRate);
  const videoFilter =
    `fps=${rate(fps)},scale=-2:${height},crop=${width}:${height},setsar=1,` +
    `trim=end_frame=${segment.durationFrames}`;
  const audioFilter =
    `aresample=${sampleRate},aformat=sample_fmts=s16:channel_layouts=stereo,` +
    `asetpts=PTS-STARTPTS,atrim=end_sample=${segment.sampleCount},` +
    `afade=t=in:d=${fadeSeconds},` +
    `afade=t=out:st=${fadeOutStartSeconds}:d=${fadeSeconds},` +
    `apad=whole_len=${segment.sampleCount}`;

  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-ss',
    secondsFromMicros(segment.sourceInUs),
    '-i',
    sourcePath,
    '-map',
    '0:v:0',
    '-map',
    '0:a:0',
    '-vf',
    videoFilter,
    '-af',
    audioFilter,
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-crf',
    '14',
    '-pix_fmt',
    'yuv420p',
    '-r',
    rate(fps),
    '-c:a',
    'pcm_s16le',
    outputPath,
  ];
}

export function buildSegmentFileName(index: number): string {
  if (!Number.isInteger(index) || index < 0) {
    throw new Error('segment index must be a non-negative integer');
  }
  return `seg_${index.toString().padStart(3, '0')}.mkv`;
}

/** Concat demuxer list: bare file names, one per line, in timeline order. */
export function buildConcatList(fileNames: readonly string[]): string {
  return fileNames.map((fileName) => `file '${fileName}'`).join('\n') + '\n';
}

/** Pre-AAC pass that preserves every video frame and PCM sample for exactness checks. */
export function buildConcatExactArgs(listPath: string, outputPath: string): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    listPath,
    '-map',
    '0:v:0',
    '-map',
    '0:a:0',
    '-c:v',
    'copy',
    '-c:a',
    'pcm_s16le',
    outputPath,
  ];
}

/** Appendix B.2 final pass; captions and loudnorm are intentionally absent in S2. */
export function buildFinalArgs(listPath: string, outputPath: string): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    listPath,
    '-map',
    '0:v:0',
    '-map',
    '0:a:0',
    '-c:v',
    'libx264',
    '-preset',
    'medium',
    '-crf',
    '18',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ar',
    '48000',
    '-movflags',
    '+faststart',
    outputPath,
  ];
}
