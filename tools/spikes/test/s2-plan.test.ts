import { describe, expect, it } from 'vitest';
import { framesToSamples, framesToUs, snapUs } from '../../../packages/schema/src/time.ts';
import { buildCutPlan, type CutPlanOptions } from '../src/s2-plan.ts';

const FPS = { num: 30_000, den: 1001 };

function options(overrides: Partial<CutPlanOptions> = {}): CutPlanOptions {
  return {
    sourceFrameCount: 1798,
    cutCount: 200,
    fps: FPS,
    sampleRate: 48_000,
    seed: 20261213,
    minSegmentFrames: 2,
    ...overrides,
  };
}

describe('S2 cut plan', () => {
  it('is deterministic for a fixed seed', () => {
    const first = buildCutPlan(options());
    const second = buildCutPlan(options());

    expect(first).toEqual(second);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });

  it('partitions 1798 source frames into 200 reordered segments', () => {
    const plan = buildCutPlan(options());

    expect(plan.segments).toHaveLength(200);
    expect(plan.totalFrames).toBe(1798);
    expect(plan.segments.every((segment) => segment.durationFrames >= 2)).toBe(true);
    expect(plan.segments.every((segment) => Number.isInteger(segment.durationFrames))).toBe(true);

    const sourceOrder = [...plan.segments].sort(
      (left, right) => left.sourceInFrame - right.sourceInFrame,
    );
    let expectedStart = 0;
    for (const segment of sourceOrder) {
      expect(segment.sourceInFrame).toBe(expectedStart);
      expectedStart += segment.durationFrames;
    }
    expect(expectedStart).toBe(1798);

    const timelineOrder = plan.segments.map((segment) => segment.sourceInFrame);
    expect(timelineOrder).not.toEqual([...timelineOrder].sort((left, right) => left - right));
  });

  it('snaps every source start to the asset frame grid', () => {
    const plan = buildCutPlan(options());

    for (const segment of plan.segments) {
      expect(segment.sourceInUs).toBe(framesToUs(segment.sourceInFrame, FPS));
      expect(snapUs(segment.sourceInUs, FPS)).toBe(segment.sourceInUs);
    }
  });

  it('derives every sample count with framesToSamples', () => {
    const plan = buildCutPlan(options());
    let totalSamples = 0;

    for (const segment of plan.segments) {
      expect(segment.sampleCount).toBe(framesToSamples(segment.durationFrames, FPS, 48_000));
      totalSamples += segment.sampleCount;
    }
    expect(plan.totalSamples).toBe(totalSamples);
    expect(plan.totalSamples).toBeGreaterThan(0);
  });

  it('changes the timeline order when the seed changes', () => {
    const first = buildCutPlan(options());
    const second = buildCutPlan(options({ seed: 20261214 }));

    expect(second.segments.map((segment) => segment.sourceInFrame)).not.toEqual(
      first.segments.map((segment) => segment.sourceInFrame),
    );
  });

  it('rejects impossible cut counts', () => {
    expect(() => buildCutPlan(options({ cutCount: 0 }))).toThrow();
    expect(() => buildCutPlan(options({ cutCount: 900 }))).toThrow();
    expect(() => buildCutPlan(options({ sourceFrameCount: 10, cutCount: 6 }))).toThrow();
    expect(() => buildCutPlan(options({ fps: { num: 0, den: 1 } }))).toThrow();
    expect(() => buildCutPlan(options({ sampleRate: 0 }))).toThrow();
  });
});
