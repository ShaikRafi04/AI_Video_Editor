import { describe, expect, it } from 'vitest';
import { PRODUCTION_DEFINITIONS, validateSilenceIntervals } from '../src/definitions.ts';

describe('silence interval validation', () => {
  it('accepts the production speech silences', () => {
    const speech = PRODUCTION_DEFINITIONS.find((definition) => definition.kind === 'speech');
    const intervals = speech?.silenceIntervals;
    const sampleCount = speech?.audioSamples;
    if (!intervals || sampleCount === undefined) {
      throw new Error('production speech fixture is missing silence metadata');
    }

    expect(() => validateSilenceIntervals(intervals, sampleCount)).not.toThrow();
    const shortest = Math.min(...intervals.map((range) => range.endSample - range.startSample));
    expect(shortest).toBeGreaterThanOrEqual(24_000);
  });

  it('rejects overlapping, unsorted, and out-of-bounds ranges', () => {
    expect(() =>
      validateSilenceIntervals(
        [
          { startSample: 100, endSample: 200 },
          { startSample: 150, endSample: 250 },
        ],
        1000,
      ),
    ).toThrow(/overlap/i);
    expect(() =>
      validateSilenceIntervals(
        [
          { startSample: 200, endSample: 300 },
          { startSample: 100, endSample: 150 },
        ],
        1000,
      ),
    ).toThrow(/sorted/i);
    expect(() => validateSilenceIntervals([{ startSample: 900, endSample: 1100 }], 1000)).toThrow(
      /outside/i,
    );
  });
});
