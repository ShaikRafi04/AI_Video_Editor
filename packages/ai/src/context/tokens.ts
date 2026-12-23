import { AveError } from '@ave/schema';

/**
 * Estimate LLM tokens for table text as `Math.ceil(text.length / 4)`.
 *
 * @throws {AveError} `E_INTERNAL` with reason `invalid text` when `text` is not a string.
 */
export function estimateTokens(text: string): number {
  if (typeof text !== 'string') {
    throw new AveError('E_INTERNAL', 'Invalid table text', { reason: 'invalid text' });
  }
  return Math.ceil(text.length / 4);
}
