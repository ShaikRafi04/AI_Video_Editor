import { AveError, type AveErrorCode } from '@ave/schema';

const RULES: readonly (readonly [RegExp, AveErrorCode, string])[] = [
  [
    /no space left on device|not enough space on the disk|enospc|disk full/i,
    'E_DISK_SPACE',
    'Not enough free space on the disk.',
  ],
  [/no such file or directory/i, 'E_MEDIA_MISSING', 'The source file could not be found.'],
  [
    /unknown encoder|encoder .*not found|encoder .*not available/i,
    'E_BINARY_MISSING',
    'A required component is missing. Re-run setup.',
  ],
  [
    /truncat|error while decoding|invalid nal|corrupt|partial file|decode_slice_header/i,
    'E_MEDIA_CORRUPT',
    'This file appears to be damaged.',
  ],
  [
    /invalid data found when processing input|could not find codec parameters|unsupported codec|unknown codec/i,
    'E_MEDIA_UNSUPPORTED',
    'This file cannot be edited yet.',
  ],
];

/**
 * Map a non-zero FFmpeg exit to a PRD 12.4 error. Only fixed messages and the
 * exit code are exposed; stderr text, arguments and file paths never leak into
 * the error. Unrecognised exits use `E_RENDER_FAILED` with `fallbackMessage`.
 */
export function mapFfmpegFailure(
  stderr: string,
  exitCode: number | null,
  fallbackMessage: string,
): AveError {
  const reason = `ffmpeg exit ${exitCode ?? 'unknown'}`;
  for (const [pattern, code, message] of RULES) {
    if (pattern.test(stderr)) return new AveError(code, message, { reason });
  }
  return new AveError('E_RENDER_FAILED', fallbackMessage, { reason });
}
