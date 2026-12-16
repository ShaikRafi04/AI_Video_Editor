/** Peak and loudness values for one fixed-size window of signed 16-bit PCM. */
export interface PcmWindowStats {
  /** Lowest sample in the window, normalized to -1..1 and rounded to 3 decimals. */
  min: number;
  /** Highest sample in the window, normalized to -1..1 and rounded to 3 decimals. */
  max: number;
  /** RMS level in dBFS, clamped to -120..0; digital silence is -120. */
  rmsDbfs: number;
}

const SILENCE_DBFS = -120;
const MIN_DBFS = -120;
const MAX_DBFS = 0;

/**
 * Normalize an int16 sample to -1..1 by dividing by 32768, clamping, rounding
 * to three decimals and normalizing `-0` to `0`.
 */
export function normalizeSample(sample: number): number {
  const clamped = Math.min(1, Math.max(-1, sample / 32768));
  const rounded = Math.round(clamped * 1000) / 1000;
  return rounded === 0 ? 0 : rounded;
}

/**
 * Convert window loudness to the Int16 energy-map value (dBFS times 10),
 * clamped to -1200..0. Silence and non-finite input return -1200; `-0` is
 * normalized to `0`.
 */
export function energyValue(stats: PcmWindowStats): number {
  if (!Number.isFinite(stats.rmsDbfs)) return -1200;
  const scaled = Math.round(stats.rmsDbfs * 10);
  const clamped = Math.min(0, Math.max(-1200, scaled));
  return clamped === 0 ? 0 : clamped;
}

/**
 * Incremental analyzer for little-endian signed 16-bit PCM. Samples may arrive
 * split at any byte boundary; a single trailing byte is carried into the next
 * chunk. Working memory stays O(1) because only per-window accumulators are
 * kept, never the incoming buffers. Once `maxWindows` windows are complete,
 * further samples are ignored.
 */
export class PcmAnalyzer {
  private readonly windowSamples: number;
  private readonly maxWindows: number;
  private readonly windows: PcmWindowStats[] = [];
  private pendingByte: number | undefined;
  private sampleCount = 0;
  private minSample = 0;
  private maxSample = 0;
  private sumSquares = 0;
  private finished: PcmWindowStats[] | undefined;

  /**
   * Create an analyzer for windows of `windowSamples` samples, up to
   * `maxWindows` windows. Both bounds must be integers; the window size must be
   * positive and the window count may be zero.
   */
  constructor(windowSamples: number, maxWindows: number) {
    if (!Number.isInteger(windowSamples) || windowSamples <= 0) {
      throw new RangeError('windowSamples must be a positive integer');
    }
    if (!Number.isInteger(maxWindows) || maxWindows < 0) {
      throw new RangeError('maxWindows must be a non-negative integer');
    }
    this.windowSamples = windowSamples;
    this.maxWindows = maxWindows;
  }

  /** Consume one raw stdout chunk; zero-byte and odd-byte chunks are supported. */
  push(chunk: Buffer): void {
    if (this.finished !== undefined || this.windows.length >= this.maxWindows) return;
    if (chunk.length === 0) return;

    let index = 0;
    if (this.pendingByte !== undefined) {
      const high = chunk[0];
      if (high !== undefined) {
        const low = this.pendingByte;
        this.pendingByte = undefined;
        this.addSample(toInt16(low, high));
        index = 1;
      }
    }

    while (index + 1 < chunk.length && this.windows.length < this.maxWindows) {
      const low = chunk[index];
      const high = chunk[index + 1];
      if (low === undefined || high === undefined) break;
      this.addSample(toInt16(low, high));
      index += 2;
    }

    if (this.windows.length < this.maxWindows) {
      const trailing = chunk[index];
      if (trailing !== undefined) this.pendingByte = trailing;
    }
  }

  /**
   * Finish the stream: flush a non-empty partial window using its actual sample
   * count, discard a dangling odd byte, and zero-fill up to `maxWindows`.
   * Returns exactly `maxWindows` entries. Calling `end` again returns the same
   * result.
   */
  end(): PcmWindowStats[] {
    if (this.finished !== undefined) return this.finished;
    const stats = [...this.windows];
    if (stats.length < this.maxWindows && this.sampleCount > 0) {
      stats.push(windowStats(this.minSample, this.maxSample, this.sumSquares, this.sampleCount));
    }
    while (stats.length < this.maxWindows) stats.push(silentWindow());
    this.pendingByte = undefined;
    this.sampleCount = 0;
    this.sumSquares = 0;
    this.finished = stats;
    return stats;
  }

  private addSample(sample: number): void {
    if (this.sampleCount === 0) {
      this.minSample = sample;
      this.maxSample = sample;
    } else {
      this.minSample = Math.min(this.minSample, sample);
      this.maxSample = Math.max(this.maxSample, sample);
    }
    this.sampleCount += 1;
    this.sumSquares += sample * sample;
    if (this.sampleCount === this.windowSamples) {
      this.windows.push(
        windowStats(this.minSample, this.maxSample, this.sumSquares, this.sampleCount),
      );
      this.sampleCount = 0;
      this.sumSquares = 0;
      this.minSample = 0;
      this.maxSample = 0;
      if (this.windows.length >= this.maxWindows) this.pendingByte = undefined;
    }
  }
}

/** Build the public stats for a completed window. */
function windowStats(
  minSample: number,
  maxSample: number,
  sumSquares: number,
  sampleCount: number,
): PcmWindowStats {
  return {
    min: normalizeSample(minSample),
    max: normalizeSample(maxSample),
    rmsDbfs: rmsDbfs(sumSquares, sampleCount),
  };
}

/** RMS dBFS for a window, with digital silence at the -120 floor. */
function rmsDbfs(sumSquares: number, sampleCount: number): number {
  if (sumSquares === 0 || sampleCount === 0) return SILENCE_DBFS;
  const rms = Math.sqrt(sumSquares / sampleCount) / 32768;
  return Math.min(MAX_DBFS, Math.max(MIN_DBFS, 20 * Math.log10(rms)));
}

function silentWindow(): PcmWindowStats {
  return { min: 0, max: 0, rmsDbfs: SILENCE_DBFS };
}

/** Combine one low and one high byte into a signed little-endian int16. */
function toInt16(low: number, high: number): number {
  return ((low | (high << 8)) << 16) >> 16;
}
