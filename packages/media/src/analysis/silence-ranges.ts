import { AveError, type Micros } from '@ave/schema';
import type { EnergyMap } from '../audio-analysis.js';

const WINDOW_US = 10_000;
const DEFAULT_THRESHOLD_DB = -35;
const DEFAULT_MIN_MS = 500;
const MIN_THRESHOLD_DB = -120;
const MAX_THRESHOLD_DB = 0;

/** One detected silence interval on the 10 ms energy-map grid. */
export interface SilenceRange {
  /** First silent window start, in integer microseconds. */
  startUs: Micros;
  /** End of the silence run (exclusive), in integer microseconds. */
  endUs: Micros;
}

/** Options for {@link silenceRanges}. */
export interface SilenceRangeOptions {
  /** dBFS threshold; windows at or below it are silent. Defaults to -35 dB. */
  thresholdDb?: number;
  /** Minimum silence duration in milliseconds, rounded up to 10 ms windows. Defaults to 500 ms. */
  minMs?: number;
}

interface ResolvedSilenceOptions {
  thresholdDb: number;
  minMs: number;
}

/**
 * Find contiguous silent runs in a 10 ms RMS energy map.
 *
 * The function is synchronous and pure: it neither mutates the map nor spawns
 * processes. A window is silent when its integer tenths-of-a-dB value is at or
 * below `thresholdDb`; runs shorter than `minMs`, rounded up to whole 10 ms
 * windows, are discarded. Results are sorted, non-overlapping, half-open
 * `[startUs, endUs)` intervals aligned to 10 ms. Leading and trailing silence
 * are included, and no padding, gap merging or duration clamping is applied.
 *
 * @throws {AveError} `E_INTERNAL` when the energy map or options are invalid.
 */
export function silenceRanges(
  energyMap: EnergyMap,
  options: SilenceRangeOptions = {},
): SilenceRange[] {
  validateEnergyMap(energyMap);
  const { thresholdDb, minMs } = resolveOptions(options);
  const thresholdTenths = Math.round(thresholdDb * 10);
  const minSilenceWindows = Math.ceil(minMs / 10);
  const values = energyMap.values;
  const ranges: SilenceRange[] = [];
  let runStart = -1;
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index] ?? 0;
    if (value <= thresholdTenths) {
      if (runStart < 0) runStart = index;
    } else if (runStart >= 0) {
      appendRange(ranges, runStart, index, minSilenceWindows);
      runStart = -1;
    }
  }
  if (runStart >= 0) appendRange(ranges, runStart, values.length, minSilenceWindows);
  return ranges;
}

function validateEnergyMap(energyMap: EnergyMap): void {
  const candidate = energyMap as unknown as {
    sampleRate?: unknown;
    windowMs?: unknown;
    values?: unknown;
  };
  if (
    typeof candidate !== 'object' ||
    candidate === null ||
    candidate.sampleRate !== 8000 ||
    candidate.windowMs !== 10 ||
    !Array.isArray(candidate.values)
  ) {
    throw invalidEnergyMap();
  }
  const values: readonly unknown[] = candidate.values;
  for (let index = 0; index < values.length; index += 1) {
    if (!(index in values)) throw invalidEnergyMap();
    const value = values[index];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < -1200 || value > 0) {
      throw invalidEnergyMap();
    }
  }
}

function resolveOptions(options: SilenceRangeOptions): ResolvedSilenceOptions {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw invalidOptions();
  }
  const candidate = options as unknown as { thresholdDb?: unknown; minMs?: unknown };
  const rawThresholdDb = candidate.thresholdDb;
  let thresholdDb = DEFAULT_THRESHOLD_DB;
  if (rawThresholdDb !== undefined) {
    if (
      typeof rawThresholdDb !== 'number' ||
      !Number.isFinite(rawThresholdDb) ||
      rawThresholdDb < MIN_THRESHOLD_DB ||
      rawThresholdDb > MAX_THRESHOLD_DB
    ) {
      throw invalidOptions();
    }
    thresholdDb = rawThresholdDb;
  }
  const rawMinMs = candidate.minMs;
  let minMs = DEFAULT_MIN_MS;
  if (rawMinMs !== undefined) {
    if (typeof rawMinMs !== 'number' || !Number.isSafeInteger(rawMinMs) || rawMinMs < 1) {
      throw invalidOptions();
    }
    minMs = rawMinMs;
  }
  return { thresholdDb, minMs };
}

function appendRange(
  ranges: SilenceRange[],
  startIndex: number,
  endIndex: number,
  minSilenceWindows: number,
): void {
  if (endIndex - startIndex < minSilenceWindows) return;
  ranges.push({ startUs: startIndex * WINDOW_US, endUs: endIndex * WINDOW_US });
}

function invalidEnergyMap(): AveError {
  return new AveError('E_INTERNAL', 'The energy map is invalid.', {
    reason: 'invalid energy map',
  });
}

function invalidOptions(): AveError {
  return new AveError('E_INTERNAL', 'The silence options are invalid.', {
    reason: 'invalid silence options',
  });
}
