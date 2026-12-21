/** Process signal names wired to CLI cancellation. */
export type CliSignal = 'SIGINT' | 'SIGTERM';

/** Minimal process-like target for binding cancellation signals. */
export interface SignalTarget {
  once(signal: CliSignal, listener: () => void): unknown;
  off(signal: CliSignal, listener: () => void): unknown;
}

/**
 * Bind `SIGINT` and `SIGTERM` to abort one shared controller and return a
 * disposer that removes both listeners.
 */
export function bindAbortSignals(target: SignalTarget, controller: AbortController): () => void {
  const abort = (): void => {
    controller.abort();
  };
  target.once('SIGINT', abort);
  target.once('SIGTERM', abort);
  return () => {
    target.off('SIGINT', abort);
    target.off('SIGTERM', abort);
  };
}
