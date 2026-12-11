import { describe, expect, it } from 'vitest';
import {
  framesToSamples,
  framesToUs,
  snapUs,
  sourceOutUs,
  usToFrames,
  type Rational,
} from '../src/time';

const NTSC_2997: Rational = { num: 30000, den: 1001 };

describe('framesToSamples', () => {
  it('computes exact 48 kHz sample counts for 29.97 fps', () => {
    expect(framesToSamples(29, NTSC_2997, 48000)).toBe(46446);
    expect(framesToSamples(23, NTSC_2997, 48000)).toBe(36837);
  });

  it('computes exact sample counts for integer frame rates', () => {
    expect(framesToSamples(1, { num: 25, den: 1 }, 48000)).toBe(1920);
  });
});

describe('frame and microsecond round trips', () => {
  const rates: Rational[] = [
    { num: 24, den: 1 },
    { num: 25, den: 1 },
    { num: 30, den: 1 },
    { num: 24000, den: 1001 },
    { num: 30000, den: 1001 },
    { num: 60000, den: 1001 },
  ];

  for (const fps of rates) {
    it(`round-trips 1000 frames at ${fps.num}/${fps.den} fps`, () => {
      expect(usToFrames(framesToUs(1000, fps), fps)).toBe(1000);
    });
  }
});

describe('snapUs', () => {
  it('snaps one second to the nearest 29.97 fps frame boundary', () => {
    expect(snapUs(1_000_000, NTSC_2997)).toBe(framesToUs(30, NTSC_2997));
  });
});

describe('sourceOutUs', () => {
  it('derives source-out from source-in and duration', () => {
    const sourceInUs = 4_004_000;

    expect(sourceOutUs(sourceInUs, 29, NTSC_2997)).toBe(sourceInUs + framesToUs(29, NTSC_2997));
  });
});
