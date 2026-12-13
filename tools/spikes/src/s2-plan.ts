import {
  framesToSamples,
  framesToUs,
  snapUs,
  type Rational,
} from '../../../packages/schema/src/time.ts';

export interface CutPlanOptions {
  sourceFrameCount: number;
  cutCount: number;
  fps: Rational;
  sampleRate: number;
  seed: number;
  minSegmentFrames: number;
}

export interface CutPlanSegment {
  timelineIndex: number;
  sourceInFrame: number;
  durationFrames: number;
  sourceInUs: number;
  sampleCount: number;
}

export interface CutPlan {
  seed: number;
  fps: Rational;
  sampleRate: number;
  sourceFrameCount: number;
  cutCount: number;
  minSegmentFrames: number;
  segments: CutPlanSegment[];
  totalFrames: number;
  totalSamples: number;
}

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
}

function assertRational(value: Rational, label: string): void {
  assertPositiveInteger(value.num, `${label}.num`);
  assertPositiveInteger(value.den, `${label}.den`);
}

function assertOptions(options: CutPlanOptions): void {
  assertPositiveInteger(options.sourceFrameCount, 'sourceFrameCount');
  assertPositiveInteger(options.cutCount, 'cutCount');
  assertPositiveInteger(options.minSegmentFrames, 'minSegmentFrames');
  assertPositiveInteger(options.sampleRate, 'sampleRate');
  assertRational(options.fps, 'fps');
  if (!Number.isInteger(options.seed) || options.seed < 0) {
    throw new Error('seed must be a non-negative integer');
  }
  if (options.cutCount * options.minSegmentFrames > options.sourceFrameCount) {
    throw new Error('cutCount * minSegmentFrames must not exceed sourceFrameCount');
  }
}

/** Mulberry32: small, deterministic, and identical across platforms. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function randomInt(random: () => number, bound: number): number {
  return Math.floor(random() * bound);
}

function shuffled<T>(values: readonly T[], random: () => number): T[] {
  const result = [...values];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swapIndex = randomInt(random, index + 1);
    const current = result[index]!;
    result[index] = result[swapIndex]!;
    result[swapIndex] = current;
  }
  return result;
}

/**
 * Partition the source into non-overlapping segments, then shuffle their timeline order.
 * Rounding is done per segment so sample counts are authoritative for the render.
 */
export function buildCutPlan(options: CutPlanOptions): CutPlan {
  assertOptions(options);

  const { sourceFrameCount, cutCount, minSegmentFrames, fps, sampleRate, seed } = options;
  const lengths = new Array<number>(cutCount).fill(minSegmentFrames);
  const distributionRandom = mulberry32(seed);
  let remainingFrames = sourceFrameCount - cutCount * minSegmentFrames;

  while (remainingFrames > 0) {
    const index = randomInt(distributionRandom, cutCount);
    lengths[index] = lengths[index]! + 1;
    remainingFrames -= 1;
  }

  const sourceOrdered: CutPlanSegment[] = [];
  let sourceInFrame = 0;
  for (const durationFrames of lengths) {
    const sourceInUs = framesToUs(sourceInFrame, fps);
    if (snapUs(sourceInUs, fps) !== sourceInUs) {
      throw new Error(`source frame ${sourceInFrame} does not lie on the asset frame grid`);
    }
    sourceOrdered.push({
      timelineIndex: 0,
      sourceInFrame,
      durationFrames,
      sourceInUs,
      sampleCount: framesToSamples(durationFrames, fps, sampleRate),
    });
    sourceInFrame += durationFrames;
  }

  const timelineOrdered = shuffled(sourceOrdered, mulberry32(seed ^ 0x9e3779b9));
  const segments = timelineOrdered.map((segment, timelineIndex) => ({
    ...segment,
    timelineIndex,
  }));

  const totalFrames = segments.reduce((total, segment) => total + segment.durationFrames, 0);
  const totalSamples = segments.reduce((total, segment) => total + segment.sampleCount, 0);

  return {
    seed,
    fps,
    sampleRate,
    sourceFrameCount,
    cutCount,
    minSegmentFrames,
    segments,
    totalFrames,
    totalSamples,
  };
}
