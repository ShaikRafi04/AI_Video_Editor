import { describe, expect, it } from 'vitest';
import { secondsFromMicros, secondsFromSamples } from '../src/seconds.ts';

describe('seconds formatting', () => {
  it('formats integer microseconds as fixed six-decimal seconds', () => {
    expect(secondsFromMicros(0)).toBe('0.000000');
    expect(secondsFromMicros(33_367)).toBe('0.033367');
    expect(secondsFromMicros(59_993_267)).toBe('59.993267');
    expect(secondsFromMicros(1_000_000)).toBe('1.000000');
  });

  it('formats sample counts without floating-point accumulation', () => {
    expect(secondsFromSamples(45_966, 48_000)).toBe('0.957625');
    expect(secondsFromSamples(1, 48_000)).toBe('0.000021');
    expect(secondsFromSamples(47_999, 48_000)).toBe('0.999979');
  });

  it('carries a rounded fraction into the next second', () => {
    expect(secondsFromMicros(999_999, 3)).toBe('1.000');
    expect(secondsFromSamples(47_999, 48_000, 3)).toBe('1.000');
  });

  it('rejects negative or non-integer inputs', () => {
    expect(() => secondsFromMicros(-1)).toThrow();
    expect(() => secondsFromMicros(1.5)).toThrow();
    expect(() => secondsFromSamples(1, 0)).toThrow();
    expect(() => secondsFromSamples(1.5, 48_000)).toThrow();
  });
});
