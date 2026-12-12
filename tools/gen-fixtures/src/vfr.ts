/** Deterministic PRNG; the same seed always produces the same drop pattern. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Select source frames to drop; frame zero is always retained so playback starts at zero. */
export function selectDroppedFrames(
  frameCount: number,
  seed: number,
  probability: number,
): number[] {
  if (!Number.isInteger(frameCount) || frameCount <= 0) {
    throw new Error(`Invalid VFR source frame count: ${frameCount}`);
  }
  if (!(probability >= 0 && probability <= 1)) {
    throw new Error(`Invalid VFR drop probability: ${probability}`);
  }
  const random = mulberry32(seed);
  const dropped: number[] = [];
  for (let frame = 1; frame < frameCount; frame += 1) {
    if (random() < probability) dropped.push(frame);
  }
  return dropped;
}

/** Build an FFmpeg select expression that excludes exactly the supplied frames. */
export function buildDropExpression(dropped: readonly number[]): string {
  if (dropped.length === 0) return '1';
  return `not(${dropped.map((frame) => `eq(n,${frame})`).join('+')})`;
}
