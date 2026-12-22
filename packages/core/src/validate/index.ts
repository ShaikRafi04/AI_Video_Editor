import type { Project } from '@ave/schema';

export type ViolationSeverity = 'error' | 'warning';

export type InvariantId =
  | 'I-01'
  | 'I-02'
  | 'I-03'
  | 'I-04'
  | 'I-05'
  | 'I-06'
  | 'I-07'
  | 'I-08'
  | 'I-09'
  | 'I-10'
  | 'I-11'
  | 'I-12';

/** One invariant finding returned by {@link validateProject}. */
export interface ValidationViolation {
  readonly invariant: InvariantId;
  readonly severity: ViolationSeverity;
  readonly path: string;
  readonly message: string;
}

/**
 * Check a Project document against PRD 8.4 invariants I-01 through I-12.
 * Pure; never mutates `doc`. `I-10` emits `'warning'` severity, all others `'error'`.
 */
export function validateProject(doc: Project): ValidationViolation[] {
  void doc;
  throw new Error('Not implemented: T-202a');
}
