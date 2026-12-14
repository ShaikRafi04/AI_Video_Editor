import { describe, expect, it } from 'vitest';
import { AVE_ERROR_CODES, AveError, AveErrorCodeSchema, isAveError } from '../src/index';

const PRD_CODES = [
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

describe('AveError', () => {
  it('exports every PRD 12.4 code exactly once and validates codes', () => {
    expect(AVE_ERROR_CODES).toEqual(PRD_CODES);
    expect(new Set(AVE_ERROR_CODES).size).toBe(PRD_CODES.length);
    expect(AveErrorCodeSchema.safeParse('E_NOT_A_CODE').success).toBe(false);
  });

  it('carries a code, reason and cause and is detectable', () => {
    const cause = new Error('root cause');
    const error = new AveError('E_MEDIA_UNSUPPORTED', 'This file cannot be edited yet.', {
      reason: 'no usable streams',
      cause,
    });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('AveError');
    expect(error).toMatchObject({ code: 'E_MEDIA_UNSUPPORTED', reason: 'no usable streams' });
    expect(error.cause).toBe(cause);
    expect(isAveError(error)).toBe(true);
    expect(isAveError(cause)).toBe(false);
    expect(new AveError('E_CANCELLED', 'Cancelled').reason).toBeUndefined();
  });
});
