import type { Project, TimelineOp } from '@ave/schema';
import type { Patch } from 'immer';

/** Pure command result with forward and inverse Immer patches. */
export interface CommandResult {
  readonly doc: Project;
  readonly patches: Patch[];
  readonly inversePatches: Patch[];
}

/**
 * Validate `op` with `@ave/schema` (`TimelineOp`), apply it to `doc` via
 * `immer` `produceWithPatches`, and validate the resulting document with
 * `validateProject`. Throws `AveError('E_INVARIANT', ...)` if any error-level
 * invariant fails.
 */
export function applyCommand(doc: Project, op: TimelineOp): CommandResult {
  void doc;
  void op;
  throw new Error('Not implemented: T-202b-d');
}
