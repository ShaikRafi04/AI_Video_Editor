import { existsSync } from 'node:fs';
import path from 'node:path';
import { AveError } from '@ave/schema';
import { describe, expect, it } from 'vitest';
import {
  computeEnergyMap,
  resolveFfmpegPath,
  resolveFfprobePath,
  silenceRanges,
  type EnergyMap,
  type SilenceRangeOptions,
} from '../src/index';

const map = (values: number[]): EnergyMap => ({ sampleRate: 8000, windowMs: 10, values });
const invalidMap = (overrides: Record<string, unknown>): EnergyMap =>
  ({ sampleRate: 8000, windowMs: 10, values: [], ...overrides }) as unknown as EnergyMap;
const silent = (count: number): number[] => new Array<number>(count).fill(-1200);
const loud = (count: number): number[] => new Array<number>(count).fill(0);

const captureError = (run: () => unknown): AveError => {
  try {
    run();
  } catch (error) {
    if (error instanceof AveError) return error;
    throw error;
  }
  throw new Error('Expected silenceRanges to throw');
};

const expectInvalidMap = (value: unknown, leaked: string[] = []): void => {
  const error = captureError(() => silenceRanges(value as EnergyMap));
  expect(error).toMatchObject({ code: 'E_INTERNAL', reason: 'invalid energy map' });
  for (const text of leaked) expect(error.message).not.toContain(text);
};

const expectInvalidOptions = (value: unknown, leaked: string[] = []): void => {
  const error = captureError(() => silenceRanges(map([-1200]), value as SilenceRangeOptions));
  expect(error).toMatchObject({ code: 'E_INTERNAL', reason: 'invalid silence options' });
  for (const text of leaked) expect(error.message).not.toContain(text);
};

describe('silenceRanges validation', () => {
  it('rejects malformed energy maps with a fixed E_INTERNAL reason and no leaks', () => {
    expectInvalidMap(null);
    expectInvalidMap('not a map', ['not a map']);
    expectInvalidMap(42, ['42']);
    expectInvalidMap(invalidMap({ sampleRate: 44100 }), ['44100']);
    expectInvalidMap(invalidMap({ windowMs: 20 }), ['20']);
    expectInvalidMap(invalidMap({ values: 'silence' }), ['silence']);
    expectInvalidMap(invalidMap({ values: [1.5] }), ['1.5']);
    expectInvalidMap(invalidMap({ values: [Number.NaN] }), ['NaN']);
    expectInvalidMap(invalidMap({ values: [Number.POSITIVE_INFINITY] }), ['Infinity']);
    expectInvalidMap(invalidMap({ values: [-1201] }), ['-1201']);
    expectInvalidMap(invalidMap({ values: [1] }), ['1']);
    const sparse = new Array<number>(3);
    sparse[0] = -1200;
    sparse[2] = -1200;
    expectInvalidMap(invalidMap({ values: sparse }), ['-1200']);
  });

  it('rejects malformed options with a fixed E_INTERNAL reason and no leaks', () => {
    expectInvalidOptions(null);
    expectInvalidOptions([]);
    expectInvalidOptions('secret-option', ['secret-option']);
    expectInvalidOptions(42, ['42']);
    expectInvalidOptions({ thresholdDb: null });
    expectInvalidOptions({ thresholdDb: -121 }, ['-121']);
    expectInvalidOptions({ thresholdDb: 1 }, ['1']);
    expectInvalidOptions({ thresholdDb: Number.NaN }, ['NaN']);
    expectInvalidOptions({ thresholdDb: Number.POSITIVE_INFINITY }, ['Infinity']);
    expectInvalidOptions({ minMs: null });
    expectInvalidOptions({ minMs: 0 }, ['0']);
    expectInvalidOptions({ minMs: -10 }, ['-10']);
    expectInvalidOptions({ minMs: 1.5 }, ['1.5']);
    expectInvalidOptions({ minMs: Number.NaN }, ['NaN']);
  });
});

describe('silenceRanges detection', () => {
  it('returns no ranges for empty and all-loud maps', () => {
    expect(silenceRanges(map([]))).toEqual([]);
    expect(silenceRanges(map(loud(100)))).toEqual([]);
  });

  it('detects all-silent maps only when they meet minMs', () => {
    expect(silenceRanges(map(silent(50)))).toEqual([{ startUs: 0, endUs: 500_000 }]);
    expect(silenceRanges(map(silent(49)))).toEqual([]);
  });

  it('applies the minimum duration boundary in whole 10 ms windows', () => {
    expect(silenceRanges(map(silent(49)))).toEqual([]);
    expect(silenceRanges(map(silent(50)))).toEqual([{ startUs: 0, endUs: 500_000 }]);
    expect(silenceRanges(map(silent(50)), { minMs: 505 })).toEqual([]);
    expect(silenceRanges(map(silent(51)), { minMs: 505 })).toEqual([
      { startUs: 0, endUs: 510_000 },
    ]);
    expect(silenceRanges(map([-1200]), { minMs: 1 })).toEqual([{ startUs: 0, endUs: 10_000 }]);
  });

  it('includes qualifying leading and trailing silence', () => {
    expect(silenceRanges(map([...silent(50), ...loud(10)]))).toEqual([
      { startUs: 0, endUs: 500_000 },
    ]);
    expect(silenceRanges(map([...loud(10), ...silent(50)]))).toEqual([
      { startUs: 100_000, endUs: 600_000 },
    ]);
    expect(silenceRanges(map([...silent(49), ...loud(10)]))).toEqual([]);
    expect(silenceRanges(map([...silent(50), ...loud(10), ...silent(50)]))).toEqual([
      { startUs: 0, endUs: 500_000 },
      { startUs: 600_000, endUs: 1_100_000 },
    ]);
  });

  it('uses an inclusive threshold quantized to tenths of a dB', () => {
    expect(silenceRanges(map([-350]), { thresholdDb: -35, minMs: 1 })).toEqual([
      { startUs: 0, endUs: 10_000 },
    ]);
    expect(silenceRanges(map([-349]), { thresholdDb: -35, minMs: 1 })).toEqual([]);
    expect(silenceRanges(map([-380]), { thresholdDb: -38, minMs: 1 })).toEqual([
      { startUs: 0, endUs: 10_000 },
    ]);
    expect(silenceRanges(map([-379]), { thresholdDb: -38, minMs: 1 })).toEqual([]);
    expect(silenceRanges(map([-1200]), { thresholdDb: -120, minMs: 1 })).toEqual([
      { startUs: 0, endUs: 10_000 },
    ]);
    expect(silenceRanges(map([0]), { thresholdDb: 0, minMs: 1 })).toEqual([
      { startUs: 0, endUs: 10_000 },
    ]);
    expect(silenceRanges(map([-1]), { thresholdDb: 0, minMs: 1 })).toEqual([
      { startUs: 0, endUs: 10_000 },
    ]);
    expect(silenceRanges(map([-355]), { thresholdDb: -35.5, minMs: 1 })).toEqual([
      { startUs: 0, endUs: 10_000 },
    ]);
    expect(silenceRanges(map([-354]), { thresholdDb: -35.5, minMs: 1 })).toEqual([]);
    expect(silenceRanges(map([-350]), { thresholdDb: -35.05, minMs: 1 })).toEqual([
      { startUs: 0, endUs: 10_000 },
    ]);
    expect(silenceRanges(map([-349]), { thresholdDb: -35.05, minMs: 1 })).toEqual([]);
  });

  it('returns sorted, non-overlapping, 10 ms aligned ranges for multiple runs', () => {
    const ranges = silenceRanges(
      map([...silent(50), ...loud(10), ...silent(50), ...loud(10), ...silent(50)]),
    );
    expect(ranges).toEqual([
      { startUs: 0, endUs: 500_000 },
      { startUs: 600_000, endUs: 1_100_000 },
      { startUs: 1_200_000, endUs: 1_700_000 },
    ]);
    expect(
      ranges.every((range) => range.startUs % 10_000 === 0 && range.endUs % 10_000 === 0),
    ).toBe(true);
    expect(
      ranges.every(
        (range, index) => index === 0 || range.startUs >= (ranges[index - 1]?.endUs ?? 0),
      ),
    ).toBe(true);
  });

  it('does not mutate the map and produces deterministic JSON', () => {
    const values = [...silent(50), ...loud(10), ...silent(50)];
    const snapshot = [...values];
    const energyMap = map(values);
    const first = silenceRanges(energyMap, { thresholdDb: -35, minMs: 500 });
    const second = silenceRanges(energyMap, { thresholdDb: -35, minMs: 500 });
    expect(values).toEqual(snapshot);
    expect(energyMap).toEqual({ sampleRate: 8000, windowMs: 10, values: snapshot });
    expect(second).toEqual(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(Object.keys(first[0] ?? {})).toEqual(['startUs', 'endUs']);
    expect(JSON.stringify(first)).toBe(
      '[{"startUs":0,"endUs":500000},{"startUs":600000,"endUs":1100000}]',
    );
  });
});

const FIXTURES = path.resolve(import.meta.dirname, '../../../fixtures/generated');
const REQUIRED = ['speech_like_60s.mp4', 'fps_25.mp4'];
const LIVE =
  existsSync(resolveFfmpegPath()) &&
  existsSync(resolveFfprobePath()) &&
  REQUIRED.every((name) => existsSync(path.join(FIXTURES, name)));
const SILENCES_US: ReadonlyArray<readonly [number, number]> = [
  [5_000_000, 6_000_000],
  [12_000_000, 13_000_000],
  [20_000_000, 21_500_000],
  [30_000_000, 31_000_000],
  [40_000_000, 41_250_000],
  [50_000_000, 51_000_000],
];

describe.skipIf(!LIVE)('live silence ranges', () => {
  it('matches the six speech fixture silences within 30 ms', async () => {
    const energyMap = await computeEnergyMap(path.join(FIXTURES, 'speech_like_60s.mp4'));
    const ranges = silenceRanges(energyMap, { thresholdDb: -35, minMs: 500 });
    expect(ranges).toHaveLength(6);
    ranges.forEach((range, index) => {
      const [truthStart, truthEnd] = SILENCES_US[index] ?? [0, 0];
      expect(Math.abs(range.startUs - truthStart)).toBeLessThanOrEqual(30_000);
      expect(Math.abs(range.endUs - truthEnd)).toBeLessThanOrEqual(30_000);
      expect(range.startUs % 10_000).toBe(0);
      expect(range.endUs % 10_000).toBe(0);
    });
    expect(silenceRanges(energyMap, { thresholdDb: -35, minMs: 6_000 })).toEqual([]);
    expect(JSON.stringify(silenceRanges(energyMap, { thresholdDb: -35, minMs: 500 }))).toBe(
      JSON.stringify(ranges),
    );
  }, 120_000);

  it('rejects video-only media before silence analysis', async () => {
    await expect(computeEnergyMap(path.join(FIXTURES, 'fps_25.mp4'))).rejects.toMatchObject({
      code: 'E_MEDIA_UNSUPPORTED',
      reason: 'no audio stream',
    });
  }, 60_000);
});
