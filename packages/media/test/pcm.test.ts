import { describe, expect, it } from 'vitest';
import { PcmAnalyzer, energyValue, normalizeSample, type PcmWindowStats } from '../src/pcm';

/** Encode signed 16-bit little-endian samples for analyzer input. */
function pcm(samples: readonly number[]): Buffer {
  const buffer = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, index) => buffer.writeInt16LE(sample, index * 2));
  return buffer;
}

/** Push a whole buffer or a repeating pattern of chunk sizes, then finish. */
function analyze(
  samples: readonly number[],
  windowSamples: number,
  maxWindows: number,
  chunkSizes: readonly number[] = [Number.MAX_SAFE_INTEGER],
): PcmWindowStats[] {
  const analyzer = new PcmAnalyzer(windowSamples, maxWindows);
  const buffer = pcm(samples);
  let offset = 0;
  let index = 0;
  while (offset < buffer.length) {
    const size = chunkSizes[index % chunkSizes.length] ?? 1;
    analyzer.push(buffer.subarray(offset, offset + size));
    offset += size;
    index += 1;
  }
  return analyzer.end();
}

const SILENT: PcmWindowStats = { min: 0, max: 0, rmsDbfs: -120 };
const HALF_DBFS = 20 * Math.log10(0.5);

describe('normalizeSample', () => {
  it('scales to -1..1, clamps, rounds to three decimals and normalizes -0', () => {
    expect(normalizeSample(0)).toBe(0);
    expect(normalizeSample(16384)).toBe(0.5);
    expect(normalizeSample(-16384)).toBe(-0.5);
    expect(normalizeSample(32767)).toBe(1);
    expect(normalizeSample(-32768)).toBe(-1);
    expect(normalizeSample(40000)).toBe(1);
    expect(normalizeSample(-40000)).toBe(-1);
    expect(normalizeSample(1234)).toBe(0.038);
    expect(normalizeSample(-1234)).toBe(-0.038);

    const negativeZero = normalizeSample(-1);
    expect(negativeZero).toBe(0);
    expect(Object.is(negativeZero, -0)).toBe(false);
  });
});

describe('energyValue', () => {
  it('converts dBFS to tenths with a -1200 floor and normalizes -0', () => {
    expect(energyValue(SILENT)).toBe(-1200);
    expect(energyValue({ min: 0, max: 0, rmsDbfs: HALF_DBFS })).toBe(-60);
    expect(energyValue({ min: -1, max: 1, rmsDbfs: 0 })).toBe(0);
    expect(energyValue({ min: 0, max: 0, rmsDbfs: 1 })).toBe(0);
    expect(energyValue({ min: 0, max: 0, rmsDbfs: -200 })).toBe(-1200);
    for (const rmsDbfs of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(energyValue({ min: 0, max: 0, rmsDbfs })).toBe(-1200);
    }

    const zero = energyValue({ min: 0, max: 0, rmsDbfs: -0 });
    expect(zero).toBe(0);
    expect(Object.is(zero, -0)).toBe(false);
  });
});

describe('PcmAnalyzer', () => {
  it('carries odd bytes across chunk boundaries and matches a single push', () => {
    const samples = Array.from({ length: 401 }, (_, index) => ((index * 997) % 65536) - 32768);
    const reference = analyze(samples, 80, 6);
    expect(reference).toHaveLength(6);

    for (const chunkSizes of [[1], [2], [3], [1, 1, 1], [5], [7], [1, 2, 3, 5, 8]]) {
      expect(analyze(samples, 80, 6, chunkSizes)).toEqual(reference);
    }
  });

  it('ignores zero-byte pushes without disturbing pending samples', () => {
    const analyzer = new PcmAnalyzer(2, 2);
    const buffer = pcm([16384, -16384, 32767]);
    analyzer.push(Buffer.alloc(0));
    analyzer.push(buffer.subarray(0, 1));
    analyzer.push(Buffer.alloc(0));
    analyzer.push(buffer.subarray(1, 5));
    analyzer.push(Buffer.alloc(0));
    analyzer.push(buffer.subarray(5));

    expect(analyzer.end()).toEqual(analyze([16384, -16384, 32767], 2, 2));
  });

  it('computes 10 ms (80 sample) and 100 ms (800 sample) windows', () => {
    const tones = [
      ...Array.from({ length: 400 }, () => 16384),
      ...Array.from({ length: 400 }, () => -16384),
    ];
    const tenMs = analyze(tones, 80, 10);
    expect(tenMs).toHaveLength(10);
    for (const window of tenMs.slice(0, 5)) {
      expect(window).toMatchObject({ min: 0.5, max: 0.5 });
      expect(window.rmsDbfs).toBeCloseTo(HALF_DBFS, 10);
      expect(energyValue(window)).toBe(-60);
    }
    for (const window of tenMs.slice(5)) {
      expect(window).toMatchObject({ min: -0.5, max: -0.5 });
      expect(window.rmsDbfs).toBeCloseTo(HALF_DBFS, 10);
      expect(energyValue(window)).toBe(-60);
    }

    const hundredMs = analyze([...tones, ...tones], 800, 2);
    expect(hundredMs).toHaveLength(2);
    expect(hundredMs[0]?.min).toBe(-0.5);
    expect(hundredMs[0]?.max).toBe(0.5);
    expect(hundredMs[0]?.rmsDbfs).toBeCloseTo(HALF_DBFS, 10);
    expect(hundredMs[1]).toEqual(hundredMs[0]);
  });

  it('flushes a partial final window using its actual sample count', () => {
    const stats = analyze([-32768, 0, 0, 0, 32767, 0], 4, 3);
    expect(stats).toHaveLength(3);
    expect(stats[0]).toMatchObject({ min: -1, max: 0 });
    expect(stats[0]?.rmsDbfs).toBeCloseTo(HALF_DBFS, 10);
    expect(stats[1]).toMatchObject({ min: 0, max: 1 });
    expect(stats[1]?.rmsDbfs).toBeCloseTo(20 * Math.log10(Math.SQRT1_2), 3);
    expect(stats[2]).toEqual(SILENT);
  });

  it('zero-fills a shortfall up to maxWindows', () => {
    const stats = analyze([16384, 16384, 16384, 16384], 4, 3);
    expect(stats).toHaveLength(3);
    expect(stats[0]?.rmsDbfs).toBeCloseTo(HALF_DBFS, 10);
    expect(stats.slice(1)).toEqual([SILENT, SILENT]);
  });

  it('truncates excess samples once maxWindows are filled', () => {
    const samples = [1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000, 10000];
    const stats = analyze(samples, 2, 2);
    expect(stats).toHaveLength(2);
    expect(stats[0]).toMatchObject({ min: normalizeSample(1000), max: normalizeSample(2000) });
    expect(stats[1]).toMatchObject({ min: normalizeSample(3000), max: normalizeSample(4000) });
  });

  it('reports digital silence as 0/-1200 and full scale as -1/1 at 0 dBFS', () => {
    const silence = analyze(new Array<number>(160).fill(0), 80, 2);
    expect(silence).toEqual([SILENT, SILENT]);
    expect(silence.map(energyValue)).toEqual([-1200, -1200]);

    const positive = analyze([32767, 32767], 2, 1);
    expect(positive[0]).toMatchObject({ min: 1, max: 1 });
    expect(positive[0]?.rmsDbfs).toBeCloseTo(0, 3);
    expect(energyValue(positive[0] ?? SILENT)).toBe(0);

    const negative = analyze([-32768, -32768], 2, 1);
    expect(negative[0]).toMatchObject({ min: -1, max: -1 });
    expect(negative[0]?.rmsDbfs).toBeCloseTo(0, 10);
    expect(energyValue(negative[0] ?? SILENT)).toBe(0);
  });

  it('reports a half-scale constant as 0.5 and -60', () => {
    const stats = analyze(new Array<number>(80).fill(16384), 80, 1);
    expect(stats[0]).toMatchObject({ min: 0.5, max: 0.5 });
    expect(stats[0]?.rmsDbfs).toBeCloseTo(HALF_DBFS, 10);
    expect(energyValue(stats[0] ?? SILENT)).toBe(-60);
  });

  it('discards a lone dangling byte at end', () => {
    const samples = [16384, -16384, 32767];
    const withDangling = Buffer.concat([pcm(samples), Buffer.from([0x7f])]);
    const analyzer = new PcmAnalyzer(2, 2);
    analyzer.push(withDangling.subarray(0, 3));
    analyzer.push(withDangling.subarray(3));
    expect(analyzer.end()).toEqual(analyze(samples, 2, 2));
  });

  it('accepts maxWindows of zero and rejects invalid constructor arguments', () => {
    const empty = new PcmAnalyzer(2, 0);
    empty.push(pcm([1, 2, 3]));
    expect(empty.end()).toEqual([]);

    for (const windowSamples of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new PcmAnalyzer(windowSamples, 1)).toThrow(RangeError);
    }
    for (const maxWindows of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new PcmAnalyzer(1, maxWindows)).toThrow(RangeError);
    }
  });
});
