import { AveError, isAveError } from '@ave/schema';

/** Fixed context supplied by pipeline code when mapping unexpected failures. */
export interface PipelineErrorOptions {
  signal?: AbortSignal;
  /** Static, user-facing fallback message (never include raw error text). */
  fallbackMessage?: string;
  /** Static reason for the fallback `E_INTERNAL` error. */
  fallbackReason?: string;
}

const CANCELLED_MESSAGE = 'The pipeline operation was cancelled.';
const DISK_FULL_MESSAGE = 'Not enough free space on the disk.';
const DEFAULT_FALLBACK_MESSAGE = 'The pipeline operation failed.';
const DEFAULT_FALLBACK_REASON = 'internal error';

/** Construct the fixed cancellation error used by pipeline stages. */
export function pipelineCancelledError(): AveError {
  return new AveError('E_CANCELLED', CANCELLED_MESSAGE, { reason: 'cancelled' });
}

/** Throw a fixed `E_CANCELLED` error when `signal` has already aborted. */
export function throwIfPipelineAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw pipelineCancelledError();
}

/**
 * Normalize an unknown failure into a PRD 12.4 `AveError` without leaking
 * raw paths, secrets, transcript text or causes. Existing `AveError` instances
 * are preserved as-is. Aborts map to `E_CANCELLED`, `ENOSPC` maps to
 * `E_DISK_SPACE`, and all other failures map to fixed `E_INTERNAL` values.
 */
export function mapPipelineError(error: unknown, options: PipelineErrorOptions = {}): AveError {
  if (isAveError(error)) return error;
  if (options.signal?.aborted === true) return pipelineCancelledError();
  const code = errnoCode(error);
  const name = errorName(error);
  if (code === 'ABORT_ERR' || name === 'AbortError') return pipelineCancelledError();
  if (code === 'ENOSPC') {
    return new AveError('E_DISK_SPACE', DISK_FULL_MESSAGE, { reason: 'disk full' });
  }
  const message =
    typeof options.fallbackMessage === 'string' && options.fallbackMessage.trim() !== ''
      ? options.fallbackMessage
      : DEFAULT_FALLBACK_MESSAGE;
  const reason =
    typeof options.fallbackReason === 'string' && options.fallbackReason.trim() !== ''
      ? options.fallbackReason
      : DEFAULT_FALLBACK_REASON;
  return new AveError('E_INTERNAL', message, { reason });
}

/** Alias of {@link mapPipelineError} for call sites that prefer `to*` naming. */
export const toPipelineError = mapPipelineError;

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code: unknown = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function errorName(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const name: unknown = (error as { name?: unknown }).name;
  return typeof name === 'string' ? name : undefined;
}
