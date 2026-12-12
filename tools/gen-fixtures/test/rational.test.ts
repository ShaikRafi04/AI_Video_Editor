import { describe, expect, it } from 'vitest';
import {
  frameCountForDuration,
  frameDurationUs,
  normalizeRational,
  parseRational,
  rationalEquals,
} from '../src/rational.ts';

describe('rational frame-rate calculations', () => {
  it('normalizes and compares rational values', () => {
    expect(normalizeRational({ num: 60, den: 2 })).toEqual({ num: 30, den: 1 });
    expect(rationalEquals({ num: 30000, den: 1001 }, { num: 60000, den: 2002 })).toBe(true);
    expect(rationalEquals({ num: 30000, den: 1001 }, { num: 30, den: 1 })).toBe(false);
  });

  it('parses exact rational notation without floating-point loss', () => {
    expect(parseRational('30000/1001')).toEqual({ num: 30000, den: 1001 });
    expect(parseRational('25/1')).toEqual({ num: 25, den: 1 });
    expect(() => parseRational('29.97')).toThrow(/rational/i);
  });

  it('computes the nearest whole frame count within one frame', () => {
    expect(frameCountForDuration(60, { num: 30000, den: 1001 })).toBe(1798);
    expect(frameCountForDuration(10, { num: 30000, den: 1001 })).toBe(300);
    expect(frameCountForDuration(10, { num: 25, den: 1 })).toBe(250);
    expect(frameCountForDuration(10, { num: 60, den: 1 })).toBe(600);
  });

  it('computes one frame of tolerance in integer microseconds', () => {
    expect(frameDurationUs({ num: 30000, den: 1001 })).toBe(33367);
    expect(frameDurationUs({ num: 25, den: 1 })).toBe(40000);
  });
});
