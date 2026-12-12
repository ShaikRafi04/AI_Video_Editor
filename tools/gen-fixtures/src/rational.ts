import { framesToUs } from '../../../packages/schema/src/time.ts';

export interface Rational {
  num: number;
  den: number;
}

function greatestCommonDivisor(left: number, right: number): number {
  let a = Math.abs(left);
  let b = Math.abs(right);
  while (b !== 0) {
    const remainder = a % b;
    a = b;
    b = remainder;
  }
  return a;
}

/** Reduce a positive rational to lowest terms. */
export function normalizeRational(value: Rational): Rational {
  if (
    !Number.isInteger(value.num) ||
    !Number.isInteger(value.den) ||
    value.num <= 0 ||
    value.den <= 0
  ) {
    throw new Error(`Invalid rational: ${value.num}/${value.den}`);
  }
  const divisor = greatestCommonDivisor(value.num, value.den);
  return { num: value.num / divisor, den: value.den / divisor };
}

export function rationalEquals(left: Rational, right: Rational): boolean {
  return left.num * right.den === right.num * left.den;
}

/** Parse exact frame-rate notation such as 30000/1001; decimals are rejected. */
export function parseRational(text: string): Rational {
  const match = /^(\d+)\/(\d+)$/.exec(text);
  if (!match?.[1] || !match[2]) throw new Error(`Invalid rational notation: ${text}`);
  return normalizeRational({ num: Number(match[1]), den: Number(match[2]) });
}

/** Nearest whole frame count for a target duration, never a float timestamp. */
export function frameCountForDuration(seconds: number, fps: Rational): number {
  return Math.round((seconds * fps.num) / fps.den);
}

/** One frame in integer microseconds. */
export function frameDurationUs(fps: Rational): number {
  return framesToUs(1, fps);
}
