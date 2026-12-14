import { z } from 'zod';

/** Every error code in PRD 12.4. New codes require a PRD change. */
export const AVE_ERROR_CODES = [
  'E_MEDIA_UNSUPPORTED',
  'E_MEDIA_MISSING',
  'E_MEDIA_CORRUPT',
  'E_BINARY_MISSING',
  'E_DISK_SPACE',
  'E_ASR_FAILED',
  'E_PROVIDER_AUTH',
  'E_PROVIDER_RATE',
  'E_PLAN_INVALID',
  'E_PATCH_STALE',
  'E_INVARIANT',
  'E_RENDER_FAILED',
  'E_INTERRUPTED',
  'E_CANCELLED',
  'E_INTERNAL',
] as const;

export type AveErrorCode = (typeof AVE_ERROR_CODES)[number];

export const AveErrorCodeSchema = z.enum(AVE_ERROR_CODES);

/** Typed application error; carries one of the PRD 12.4 codes. */
export class AveError extends Error {
  readonly code: AveErrorCode;
  readonly reason: string | undefined;

  constructor(
    code: AveErrorCode,
    message: string,
    options: { reason?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AveError';
    this.code = code;
    this.reason = options.reason;
  }
}

export function isAveError(error: unknown): error is AveError {
  return error instanceof AveError;
}
