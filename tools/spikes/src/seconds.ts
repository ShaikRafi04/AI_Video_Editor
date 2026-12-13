const MICROS_PER_SECOND = 1_000_000n;

function assertNonNegativeInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
}

function assertDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 9) {
    throw new Error('decimals must be an integer between 0 and 9');
  }
}

function formatScaled(scaled: bigint, decimals: number): string {
  if (decimals === 0) return scaled.toString();
  const digits = scaled.toString().padStart(decimals + 1, '0');
  return `${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`;
}

/** Round numerator / denominator to a fixed number of decimal places, half up. */
function formatRatio(numerator: bigint, denominator: bigint, decimals: number): string {
  const scale = 10n ** BigInt(decimals);
  const scaled = (numerator * scale * 2n + denominator) / (denominator * 2n);
  return formatScaled(scaled, decimals);
}

/** Format integer microseconds as decimal seconds without floating-point accumulation. */
export function secondsFromMicros(micros: number, decimals = 6): string {
  assertNonNegativeInteger(micros, 'micros');
  assertDecimals(decimals);
  return formatRatio(BigInt(micros), MICROS_PER_SECOND, decimals);
}

/** Format an integer audio sample count at a sample rate as decimal seconds. */
export function secondsFromSamples(samples: number, sampleRate: number, decimals = 6): string {
  assertNonNegativeInteger(samples, 'samples');
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
    throw new Error('sampleRate must be a positive integer');
  }
  assertDecimals(decimals);
  return formatRatio(BigInt(samples), BigInt(sampleRate), decimals);
}

const CENTISECONDS_PER_SECOND = 100;
const CENTISECONDS_PER_MINUTE = 60 * CENTISECONDS_PER_SECOND;
const CENTISECONDS_PER_HOUR = 60 * CENTISECONDS_PER_MINUTE;

/** Format integer centiseconds as an ASS timestamp (`H:MM:SS.cc`). */
export function formatAssTime(centiseconds: number): string {
  assertNonNegativeInteger(centiseconds, 'centiseconds');
  const hours = Math.floor(centiseconds / CENTISECONDS_PER_HOUR);
  const afterHours = centiseconds % CENTISECONDS_PER_HOUR;
  const minutes = Math.floor(afterHours / CENTISECONDS_PER_MINUTE);
  const afterMinutes = afterHours % CENTISECONDS_PER_MINUTE;
  const seconds = Math.floor(afterMinutes / CENTISECONDS_PER_SECOND);
  const fraction = afterMinutes % CENTISECONDS_PER_SECOND;
  return (
    [`${hours}`, `${minutes}`.padStart(2, '0'), `${seconds}`.padStart(2, '0')].join(':') +
    `.${`${fraction}`.padStart(2, '0')}`
  );
}
