import { describe, expect, it } from 'vitest';
import type { CutPlan, CutPlanSegment } from '../src/s2-plan.ts';
import {
  detectBeepFrames,
  detectFlashFrames,
  evaluateMarkers,
  mapSyncMarkers,
  parseSignalStats,
  rmsLeftChannel,
  samplesToFrameIndices,
} from '../src/sync.ts';

function segment(
  timelineIndex: number,
  sourceInFrame: number,
  durationFrames: number,
): CutPlanSegment {
  return {
    timelineIndex,
    sourceInFrame,
    durationFrames,
    sourceInUs: sourceInFrame * 33_333,
    sampleCount: durationFrames * 1600,
  };
}

const PLAN: CutPlan = {
  seed: 1,
  fps: { num: 30, den: 1 },
  sampleRate: 48_000,
  sourceFrameCount: 4,
  cutCount: 2,
  minSegmentFrames: 2,
  segments: [segment(0, 0, 2), segment(1, 2, 2)],
  totalFrames: 4,
  totalSamples: 6400,
};

describe('S2 sync mapping', () => {
  it('maps source flashes and beeps into timeline positions', () => {
    const expected = mapSyncMarkers(PLAN, {
      flashSourceFrames: [0, 3],
      beepSourceSamples: [0, 4800],
      beepDurationSamples: 1600,
    });

    expect(expected.flashFrames).toEqual([0, 3]);
    expect(expected.beepSamples).toEqual([0, 4800]);
    expect(expected.beepDurationSamples).toBe(1600);
  });

  it('converts frame-aligned beep samples to frame indices', () => {
    expect(samplesToFrameIndices([0, 4800, 48_000], 1600)).toEqual([0, 3, 30]);
    expect(() => samplesToFrameIndices([1], 1600)).toThrow();
    expect(() => samplesToFrameIndices([1600], 0)).toThrow();
  });

  it('reports zero offset for an exact render', () => {
    const evaluation = evaluateMarkers([0, 3], [0, 3], 0);

    expect(evaluation.missing).toEqual([]);
    expect(evaluation.unexpected).toEqual([]);
    expect(evaluation.maxAbsOffset).toBe(0);
  });

  it('flags a one-frame mismatch', () => {
    const exact = evaluateMarkers([0, 3], [1, 4], 0);
    expect(exact.missing).toEqual([0, 3]);
    expect(exact.unexpected).toEqual([1, 4]);
    expect(exact.maxAbsOffset).toBe(1);

    const withinTolerance = evaluateMarkers([0, 3], [1, 4], 1);
    expect(withinTolerance.missing).toEqual([]);
    expect(withinTolerance.unexpected).toEqual([]);
    expect(withinTolerance.maxAbsOffset).toBe(1);
  });

  it('parses signalstats frame luminance and detects flashes', () => {
    const stats = [
      '[Parsed_metadata_1 @ 000002092c141e80] frame:0    pts:0       pts_time:0',
      '[Parsed_metadata_1 @ 000002092c141e80] lavfi.signalstats.YAVG=235.1',
      '[Parsed_metadata_1 @ 000002092c141e80] frame:1    pts:1       pts_time:0.033',
      '[Parsed_metadata_1 @ 000002092c141e80] lavfi.signalstats.YAVG=16.0',
    ].join('\n');

    const parsed = parseSignalStats(stats);
    expect(parsed.get(0)).toBeCloseTo(235.1);
    expect(parsed.get(1)).toBeCloseTo(16.0);
    expect(detectFlashFrames(parsed, 128)).toEqual([0]);
  });
});

function writeTone(
  pcm: Buffer,
  startSample: number,
  sampleCount: number,
  fadeInSamples = 0,
  fadeOutSamples = 0,
): void {
  for (let index = 0; index < sampleCount; index += 1) {
    let amplitude = 0.5;
    if (fadeInSamples > 0 && index < fadeInSamples) amplitude *= index / fadeInSamples;
    if (fadeOutSamples > 0 && index >= sampleCount - fadeOutSamples) {
      amplitude *= (sampleCount - index - 1) / fadeOutSamples;
    }
    const value = Math.round(amplitude * 32_767 * Math.sin((2 * Math.PI * 1000 * index) / 48_000));
    pcm.writeInt16LE(value, (startSample + index) * 4);
    pcm.writeInt16LE(value, (startSample + index) * 4 + 2);
  }
}

describe('S2 beep detection with edge fades', () => {
  it('still detects a one-frame beep attenuated at the first frame of a segment', () => {
    const pcm = Buffer.alloc(3200 * 4);
    writeTone(pcm, 0, 1600, 480, 0);

    expect(rmsLeftChannel(pcm, 0, 1600)).toBeGreaterThan(1000);
    expect(detectBeepFrames(pcm, 1600, 1000)).toEqual([0]);
  });

  it('still detects a one-frame beep attenuated at the last frame of a segment', () => {
    const pcm = Buffer.alloc(3200 * 4);
    writeTone(pcm, 1600, 1600, 0, 480);

    expect(rmsLeftChannel(pcm, 1600, 3200)).toBeGreaterThan(1000);
    expect(detectBeepFrames(pcm, 1600, 1000)).toEqual([1]);
  });

  it('does not report a beep when the signal is silence', () => {
    const pcm = Buffer.alloc(3200 * 4);

    expect(detectBeepFrames(pcm, 1600, 1000)).toEqual([]);
  });
});
