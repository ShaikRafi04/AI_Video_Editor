import { AveError, type Project, type TimelineOpInput } from '@ave/schema';
import { applyPatches, enablePatches, type Patch } from 'immer';
import { applyCommand } from '../commands/index.js';
import type { HistorySource, ProjectStore, StoredHistoryRow } from '../store/project-store.js';
import { validateProject, type ValidationViolation } from '../validate/index.js';

enablePatches();

/** An ISO timestamp or an injectable clock returning one. */
export type HistoryTimestamp = string | (() => string);

/** Metadata recorded with a command history entry. */
export interface HistoryMeta {
  readonly label: string;
  readonly source: HistorySource;
  readonly now?: HistoryTimestamp;
}

/** Optional clock override for undo and redo. */
export interface HistoryActionOptions {
  readonly now?: HistoryTimestamp;
}

/** One persisted history row returned by {@link listHistory}. */
export type HistoryRecord = StoredHistoryRow;

/** Result of {@link executeCommand} or {@link executeBatch}. */
export interface ExecuteResult {
  readonly revision: number;
  readonly doc: Project;
  readonly entry: HistoryRecord;
}

/** The action reported by {@link undo} or {@link redo}. */
export type HistoryAction = 'undo' | 'redo';

/** Result when undo or redo applied a history entry. */
export interface AppliedHistoryActionResult {
  readonly action: HistoryAction;
  readonly status: 'applied';
  readonly revision: number;
  readonly doc: Project;
  readonly entry: HistoryRecord;
}

/** Result when undo or redo had no entry to apply. */
export interface NoopHistoryActionResult {
  readonly action: HistoryAction;
  readonly status: 'noop';
  readonly revision: number;
  readonly doc: Project;
  readonly entry: null;
}

/** Typed result of {@link undo} or {@link redo}. */
export type HistoryActionResult = AppliedHistoryActionResult | NoopHistoryActionResult;

function historyError(message: string, reason: string): AveError {
  return new AveError('E_INTERNAL', message, { reason });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHistorySource(value: unknown): value is HistorySource {
  return value === 'user' || value === 'ai' || value === 'system';
}

function validateNow(now: unknown): void {
  if (now === undefined) return;
  if (typeof now !== 'string' && typeof now !== 'function') {
    throw historyError('The history clock is invalid.', 'invalid history clock');
  }
}

function resolveTimestamp(now: unknown): string {
  validateNow(now);
  let value: unknown;
  try {
    value = now === undefined ? new Date().toISOString() : typeof now === 'function' ? now() : now;
  } catch (error) {
    throw new AveError('E_INTERNAL', 'The history clock failed.', {
      reason: 'invalid history clock',
      cause: error,
    });
  }
  if (typeof value !== 'string' || value.trim() === '' || !Number.isFinite(Date.parse(value))) {
    throw historyError('The history timestamp is invalid.', 'invalid history timestamp');
  }
  return value;
}

function validateMeta(meta: HistoryMeta): void {
  if (!isRecord(meta)) {
    throw historyError('The history metadata is invalid.', 'invalid history meta');
  }
  if (typeof meta.label !== 'string' || meta.label.trim() === '') {
    throw historyError('The history label must not be blank.', 'invalid history meta');
  }
  if (!isHistorySource(meta.source)) {
    throw historyError('The history source is invalid.', 'invalid history meta');
  }
  validateNow(meta.now);
}

function resolveActionTimestamp(options: HistoryActionOptions | undefined): string {
  if (options !== undefined && !isRecord(options)) {
    throw historyError('The history options are invalid.', 'invalid history options');
  }
  const now = options?.now;
  validateNow(now);
  return resolveTimestamp(now);
}

function parsePatches(value: readonly unknown[]): Patch[] {
  const parsed: Patch[] = [];
  for (const item of value) {
    if (!isRecord(item)) {
      throw historyError('The history patches are invalid.', 'invalid history patches');
    }
    const op = item.op;
    if (op !== 'replace' && op !== 'add' && op !== 'remove') {
      throw historyError('The history patches are invalid.', 'invalid history patches');
    }
    const rawPath = item.path;
    if (!Array.isArray(rawPath)) {
      throw historyError('The history patches are invalid.', 'invalid history patches');
    }
    const path: Array<string | number> = [];
    for (const segment of rawPath) {
      if (typeof segment !== 'string' && typeof segment !== 'number') {
        throw historyError('The history patches are invalid.', 'invalid history patches');
      }
      path.push(segment);
    }
    const patch: Patch = { op, path };
    if (Object.prototype.hasOwnProperty.call(item, 'value')) {
      patch.value = item.value;
    }
    parsed.push(patch);
  }
  return parsed;
}

function applyStoredPatches(
  doc: Project,
  patches: readonly unknown[],
  action: 'undo' | 'redo',
): Project {
  const parsed = parsePatches(patches);
  try {
    return applyPatches(doc, parsed);
  } catch (error) {
    throw new AveError('E_INTERNAL', `The history patches for ${action} could not be applied.`, {
      reason: 'invalid history patches',
      cause: error,
    });
  }
}

function invariantFromViolations(
  violations: readonly ValidationViolation[],
  operation: string,
): AveError {
  const summary = violations
    .map((violation) => `${violation.invariant} at ${violation.path}: ${violation.message}`)
    .join('; ');
  return new AveError(
    'E_INVARIANT',
    `The ${operation} would violate project invariants: ${summary}`,
    {
      reason: summary,
      cause: violations,
    },
  );
}

function assertProjectValid(doc: Project, operation: string): void {
  const errors = validateProject(doc).filter((violation) => violation.severity === 'error');
  if (errors.length > 0) throw invariantFromViolations(errors, operation);
}

function newestActive(history: readonly HistoryRecord[]): HistoryRecord | undefined {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index];
    if (entry !== undefined && !entry.undone) return entry;
  }
  return undefined;
}

function oldestUndone(history: readonly HistoryRecord[]): HistoryRecord | undefined {
  for (const entry of history) {
    if (entry.undone) return entry;
  }
  return undefined;
}

/**
 * Execute one timeline command as a single history entry. Applies the command
 * via `applyCommand`, bumps `doc.revision` by 1, sets `doc.updatedAt` from the
 * metadata clock or ISO timestamp, validates the result, and atomically clears
 * undone rows and persists the document plus its history row.
 */
export function executeCommand(
  store: ProjectStore,
  op: TimelineOpInput,
  meta: HistoryMeta,
): ExecuteResult {
  return executeBatch(store, [op], meta);
}

/**
 * Execute several timeline commands as ONE history entry (used for AI and
 * transcript patches). Commands run sequentially via `applyCommand`; combined
 * patches replay them in order and combined inverse patches undo them in
 * reverse order. Any failure aborts before any SQLite write.
 */
export function executeBatch(
  store: ProjectStore,
  ops: readonly TimelineOpInput[],
  meta: HistoryMeta,
): ExecuteResult {
  if (!Array.isArray(ops) || ops.length === 0) {
    throw historyError('A command batch must contain at least one command.', 'empty command batch');
  }
  validateMeta(meta);
  const timestamp = resolveTimestamp(meta.now);
  const current = store.readDoc();

  let doc = current.doc;
  const patches: Patch[] = [];
  const inverseSteps: Patch[][] = [];
  for (const op of ops) {
    const result = applyCommand(doc, op);
    doc = result.doc;
    patches.push(...result.patches);
    inverseSteps.push(result.inversePatches);
  }

  const inversePatches: Patch[] = [];
  for (let index = inverseSteps.length - 1; index >= 0; index -= 1) {
    const step = inverseSteps[index];
    if (step !== undefined) inversePatches.push(...step);
  }

  const nextDoc: Project = {
    ...doc,
    revision: current.revision + 1,
    updatedAt: timestamp,
  };
  assertProjectValid(nextDoc, 'command');

  const committed = store.commitCommand(
    nextDoc,
    {
      revisionBefore: current.revision,
      revisionAfter: nextDoc.revision,
      label: meta.label,
      source: meta.source,
      patches,
      inversePatches,
    },
    timestamp,
  );
  const stored = store.readHistory().find((entry) => entry.seq === committed.seq);
  if (stored === undefined) {
    throw historyError('The history entry was not persisted.', 'history entry missing');
  }
  return { revision: committed.revision, doc: nextDoc, entry: stored };
}

/** Return all persisted history rows ordered by sequence ascending. */
export function listHistory(store: ProjectStore): HistoryRecord[] {
  return store.readHistory();
}

/** True when at least one history entry is active (not undone). */
export function canUndo(store: ProjectStore): boolean {
  return store.readHistory().some((entry) => !entry.undone);
}

/** True when at least one history entry is undone and can be redone. */
export function canRedo(store: ProjectStore): boolean {
  return store.readHistory().some((entry) => entry.undone);
}

/**
 * Undo the newest active history entry by applying its stored inverse patches
 * with Immer, validating the result (`validateProject` must report zero
 * error-severity violations), bumping the revision by 1, and atomically
 * persisting the document and the entry's `undone` flag. At the start of the
 * stack this returns a typed `noop` result without writing to SQLite.
 */
export function undo(store: ProjectStore, options?: HistoryActionOptions): HistoryActionResult {
  const timestamp = resolveActionTimestamp(options);
  const current = store.readDoc();
  const target = newestActive(store.readHistory());
  if (target === undefined) {
    return {
      action: 'undo',
      status: 'noop',
      revision: current.revision,
      doc: current.doc,
      entry: null,
    };
  }

  const restored = applyStoredPatches(current.doc, target.inversePatches, 'undo');
  const nextDoc: Project = {
    ...restored,
    revision: current.revision + 1,
    updatedAt: timestamp,
  };
  assertProjectValid(nextDoc, 'undo');
  const committed = store.commitHistoryFlag(nextDoc, target.seq, true, timestamp);
  return {
    action: 'undo',
    status: 'applied',
    revision: committed.revision,
    doc: nextDoc,
    entry: { ...target, undone: true },
  };
}

/**
 * Redo the next undone history entry (the oldest undone row) by reapplying its
 * stored forward patches with Immer, validating the result (`validateProject`
 * must report zero error-severity violations), bumping the revision by 1, and
 * atomically persisting the document and clearing the entry's `undone` flag.
 * When nothing is undone this returns a typed `noop` result without writes.
 */
export function redo(store: ProjectStore, options?: HistoryActionOptions): HistoryActionResult {
  const timestamp = resolveActionTimestamp(options);
  const current = store.readDoc();
  const target = oldestUndone(store.readHistory());
  if (target === undefined) {
    return {
      action: 'redo',
      status: 'noop',
      revision: current.revision,
      doc: current.doc,
      entry: null,
    };
  }

  const restored = applyStoredPatches(current.doc, target.patches, 'redo');
  const nextDoc: Project = {
    ...restored,
    revision: current.revision + 1,
    updatedAt: timestamp,
  };
  assertProjectValid(nextDoc, 'redo');
  const committed = store.commitHistoryFlag(nextDoc, target.seq, false, timestamp);
  return {
    action: 'redo',
    status: 'applied',
    revision: committed.revision,
    doc: nextDoc,
    entry: { ...target, undone: false },
  };
}
