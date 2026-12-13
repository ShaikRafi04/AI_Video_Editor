import { describe, expect, it } from 'vitest';
import { framesToSamples, framesToUs } from '../../../packages/schema/src/time.ts';
import {
  buildConcatExactArgs,
  buildConcatList,
  buildFinalArgs,
  buildSegmentArgs,
  buildSegmentFileName,
  type SegmentProfile,
} from '../src/s2-args.ts';
import type { CutPlanSegment } from '../src/s2-plan.ts';

const FPS = { num: 30_000, den: 1001 };
const PROFILE: SegmentProfile = {
  width: 1080,
  height: 1920,
  fps: FPS,
  sampleRate: 48_000,
  fadeMs: 10,
};
const SEGMENT: CutPlanSegment = {
  timelineIndex: 0,
  sourceInFrame: 1000,
  durationFrames: 29,
  sourceInUs: framesToUs(1000, FPS),
  sampleCount: framesToSamples(29, FPS, 48_000),
};

function valueAfter(args: readonly string[], flag: string): string {
  const index = args.indexOf(flag);
  expect(index).toBeGreaterThanOrEqual(0);
  return args[index + 1]!;
}

describe('S2 FFmpeg argument builders', () => {
  it('builds the Appendix B.1 segment command', () => {
    const args = buildSegmentArgs(SEGMENT, 'source.mp4', 'seg_000.mkv', PROFILE);

    expect(args.indexOf('-ss')).toBeLessThan(args.indexOf('-i'));
    expect(valueAfter(args, '-ss')).toBe('33.366667');
    expect(valueAfter(args, '-vf')).toBe(
      'fps=30000/1001,scale=-2:1920,crop=1080:1920,setsar=1,trim=end_frame=29',
    );
    expect(valueAfter(args, '-af')).toBe(
      'aresample=48000,aformat=sample_fmts=s16:channel_layouts=stereo,' +
        'asetpts=PTS-STARTPTS,atrim=end_sample=46446,' +
        'afade=t=in:d=0.010000,afade=t=out:st=0.957625:d=0.010000,' +
        'apad=whole_len=46446',
    );
    expect(valueAfter(args, '-r')).toBe('30000/1001');
    expect(args).toContain('libx264');
    expect(args).toContain('ultrafast');
    expect(args).toContain('pcm_s16le');
  });

  it('puts frame and sample limits inside the filter graph', () => {
    const args = buildSegmentArgs(SEGMENT, 'source.mp4', 'seg_000.mkv', PROFILE);

    expect(args).not.toContain('-frames:v');
    expect(args).not.toContain('-t');
    expect(valueAfter(args, '-vf')).toContain('trim=end_frame=29');
    expect(valueAfter(args, '-af')).toContain('atrim=end_sample=46446');
    expect(valueAfter(args, '-af')).toContain('apad=whole_len=46446');
    expect(valueAfter(args, '-af')).toContain('afade=t=in:d=0.010000');
    expect(valueAfter(args, '-af')).toContain('afade=t=out:st=0.957625:d=0.010000');
  });

  it('writes a relative concat list in timeline order', () => {
    expect(buildSegmentFileName(0)).toBe('seg_000.mkv');
    expect(buildSegmentFileName(7)).toBe('seg_007.mkv');
    expect(buildSegmentFileName(199)).toBe('seg_199.mkv');
    expect(buildConcatList(['seg_000.mkv', 'seg_001.mkv'])).toBe(
      "file 'seg_000.mkv'\nfile 'seg_001.mkv'\n",
    );
  });

  it('builds the pre-AAC exactness and Appendix B.2 final commands', () => {
    const exact = buildConcatExactArgs('list.txt', '../concat_exact.mkv');
    expect(exact).toEqual([
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      'list.txt',
      '-map',
      '0:v:0',
      '-map',
      '0:a:0',
      '-c:v',
      'copy',
      '-c:a',
      'pcm_s16le',
      '../concat_exact.mkv',
    ]);

    const final = buildFinalArgs('list.txt', '../s2-final.tmp.mp4');
    expect(final).toEqual([
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      'list.txt',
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
      '../s2-final.tmp.mp4',
    ]);
    expect(final).not.toContain('subtitles');
    expect(final).not.toContain('-frames:v');
  });
});
