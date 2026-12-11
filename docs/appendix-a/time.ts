export interface Rational {
  num: number;
  den: number;
}
/** Integer sequence frame index (0-based). */
export type Frame = number;
/** Integer microseconds on a source media timeline. */
export type Micros = number;

export const framesToUs = (frames: number, fps: Rational): Micros =>
  Math.round((frames * fps.den * 1_000_000) / fps.num);

export const usToFrames = (us: Micros, fps: Rational): number =>
  Math.round((us * fps.num) / (fps.den * 1_000_000));

/** Snap a source time to the nearest frame boundary of the ASSET's own frame grid. */
export const snapUs = (us: Micros, assetFps: Rational): Micros =>
  framesToUs(usToFrames(us, assetFps), assetFps);

/** Exact audio sample count for N sequence frames (used for per-segment audio length). */
export const framesToSamples = (frames: number, fps: Rational, sampleRate: number): number =>
  Math.round((frames * sampleRate * fps.den) / fps.num);

/** Clip source-out is DERIVED, never stored (speed is fixed at 1 in MVP). */
export const sourceOutUs = (sourceInUs: Micros, durationFrames: number, seqFps: Rational): Micros =>
  sourceInUs + framesToUs(durationFrames, seqFps);
