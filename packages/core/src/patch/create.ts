import {
  AveError,
  Patch as PatchSchema,
  TimelineOp,
  newId,
  type Project,
  type TimelineOpInput,
} from '@ave/schema';
import { applyCommand } from '../commands/index.js';
import { validateProject, type ValidationViolation } from '../validate/index.js';
import type { Patch, PatchStats, PatchTimestamp } from './types.js';

type ProjectSequence = Project['sequences'][number];

/** Metadata accepted by {@link createPatch}. */
export interface CreatePatchMeta {
  readonly label: string;
  readonly source: 'user' | 'ai';
  /** Human-readable summary; defaults to `label` when omitted. */
  readonly summary?: string;
  /** Additional caller-provided warnings prepended to computed warnings. */
  readonly warnings?: readonly string[];
  /** Optional precomputed stats; when omitted stats are derived from the active sequence. */
  readonly stats?: PatchStats;
  /** ISO timestamp or injectable clock for `createdAt`; defaults to the current time. */
  readonly now?: PatchTimestamp;
}

/** Result of {@link createPatch}: a reviewable patch plus an uncommitted preview document. */
export interface CreatePatchResult {
  readonly patch: Patch;
  readonly previewDoc: Project;
}

const DURATION_WARNING = 'This patch removes more than 30% of the timeline.';
const CLIPS_WARNING = 'This patch deletes more than 50 clips.';

function patchInternal(message: string, reason: string): AveError {
  return new AveError('E_INTERNAL', message, { reason });
}

function invariantError(violations: readonly ValidationViolation[]): AveError {
  const summary = violations
    .map((violation) => `${violation.invariant} at ${violation.path}: ${violation.message}`)
    .join('; ');
  return new AveError('E_INVARIANT', `The patch would violate project invariants: ${summary}`, {
    reason: summary,
    cause: violations,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveTimestamp(now: unknown): string {
  if (now !== undefined && typeof now !== 'string' && typeof now !== 'function') {
    throw patchInternal('The patch clock is invalid.', 'invalid patch clock');
  }
  let value: unknown;
  try {
    value =
      now === undefined
        ? new Date().toISOString()
        : typeof now === 'function'
          ? (now as () => unknown)()
          : now;
  } catch (error) {
    throw new AveError('E_INTERNAL', 'The patch clock failed.', {
      reason: 'invalid patch clock',
      cause: error,
    });
  }
  if (typeof value !== 'string' || value.trim() === '' || !Number.isFinite(Date.parse(value))) {
    throw patchInternal('The patch timestamp is invalid.', 'invalid patch timestamp');
  }
  return value;
}

interface ValidatedMeta {
  readonly label: string;
  readonly source: 'user' | 'ai';
  readonly summary: string;
  readonly warnings: string[];
  readonly stats: PatchStats | undefined;
  readonly now: PatchTimestamp | undefined;
}

function validateMeta(meta: CreatePatchMeta): ValidatedMeta {
  if (!isRecord(meta)) {
    throw patchInternal('The patch metadata is invalid.', 'invalid patch meta');
  }
  const label = meta.label;
  if (typeof label !== 'string' || label.trim() === '') {
    throw patchInternal('The patch label must not be blank.', 'invalid patch meta');
  }
  const source = meta.source;
  if (source !== 'user' && source !== 'ai') {
    throw patchInternal('The patch source must be user or ai.', 'invalid patch meta');
  }
  let summary = label;
  if (meta.summary !== undefined) {
    if (typeof meta.summary !== 'string') {
      throw patchInternal('The patch summary is invalid.', 'invalid patch meta');
    }
    summary = meta.summary;
  }
  let warnings: string[] = [];
  if (meta.warnings !== undefined) {
    if (!Array.isArray(meta.warnings)) {
      throw patchInternal('The patch warnings are invalid.', 'invalid patch meta');
    }
    for (const warning of meta.warnings) {
      if (typeof warning !== 'string') {
        throw patchInternal('The patch warnings are invalid.', 'invalid patch meta');
      }
    }
    warnings = [...meta.warnings];
  }
  let stats: PatchStats | undefined;
  if (meta.stats !== undefined) {
    if (!isRecord(meta.stats)) {
      throw patchInternal('The patch stats are invalid.', 'invalid patch meta');
    }
    stats = { ...meta.stats };
  }
  return { label, source, summary, warnings, stats, now: meta.now };
}

function cloneValidOps(ops: readonly TimelineOpInput[]): unknown[] {
  if (!Array.isArray(ops) || ops.length === 0) {
    throw patchInternal('The patch must contain at least one operation.', 'empty patch ops');
  }
  const cloned: unknown[] = [];
  for (const op of ops) {
    const parsed = TimelineOp.safeParse(op);
    if (!parsed.success) {
      throw patchInternal('The patch contains an invalid operation.', 'invalid patch ops');
    }
    try {
      cloned.push(structuredClone(op));
    } catch (error) {
      throw new AveError('E_INTERNAL', 'The patch operation could not be cloned.', {
        reason: 'invalid patch ops',
        cause: error,
      });
    }
  }
  return cloned;
}

function findSequence(doc: Project, sequenceId: string): ProjectSequence {
  const sequence = doc.sequences.find((item) => item.id === sequenceId);
  if (sequence === undefined) {
    throw patchInternal('The active sequence is missing.', 'active sequence not found');
  }
  return sequence;
}

function sequenceDurationFrames(sequence: ProjectSequence): number {
  let maxEnd = 0;
  for (const track of sequence.tracks) {
    for (const clip of track.clips) {
      const end = clip.timelineStartFrame + clip.durationFrames;
      if (Number.isFinite(end) && end > maxEnd) maxEnd = end;
    }
  }
  return maxEnd;
}

function primaryVideoClipCount(sequence: ProjectSequence): number {
  let primary: ProjectSequence['tracks'][number] | undefined;
  for (const track of sequence.tracks) {
    if (track.kind !== 'video') continue;
    if (primary === undefined || track.order < primary.order) primary = track;
  }
  return primary?.clips.length ?? 0;
}

function computeStats(project: Project, previewDoc: Project): PatchStats {
  const beforeSequence = findSequence(project, project.activeSequenceId);
  const afterSequence = findSequence(previewDoc, project.activeSequenceId);
  const beforeFrames = sequenceDurationFrames(beforeSequence);
  const afterFrames = sequenceDurationFrames(afterSequence);
  return {
    beforeFrames,
    afterFrames,
    cuts: primaryVideoClipCount(afterSequence),
    removedFrames: Math.max(0, beforeFrames - afterFrames),
  };
}

function collectClipIds(doc: Project): Set<string> {
  const ids = new Set<string>();
  for (const sequence of doc.sequences) {
    for (const track of sequence.tracks) {
      for (const clip of track.clips) ids.add(clip.id);
    }
  }
  return ids;
}

function countDeletedClips(project: Project, previewDoc: Project): number {
  const afterIds = collectClipIds(previewDoc);
  let deleted = 0;
  for (const id of collectClipIds(project)) {
    if (!afterIds.has(id)) deleted += 1;
  }
  return deleted;
}

/**
 * Build a schema-valid {@link Patch} and an in-memory preview document without
 * mutating `project` or writing to SQLite.
 *
 * Rejects `baseRevision !== project.revision` with `E_PATCH_STALE`, empty or
 * invalid operations and invalid metadata with `E_INTERNAL`, and operations
 * that break invariants with `E_INVARIANT` (via `applyCommand`). Operations run
 * sequentially through `applyCommand`; the final preview must have zero
 * error-severity `validateProject` violations and keeps `previewDoc.revision`
 * equal to `baseRevision`.
 *
 * Unless `meta.stats` is supplied, stats come from the active sequence:
 * `beforeFrames`/`afterFrames` are timeline durations in frames, `cuts` is the
 * number of clips on the primary video track after the patch, and
 * `removedFrames = Math.max(0, beforeFrames - afterFrames)`. In addition to
 * `meta.warnings`, deterministic warnings are appended when more than 30% of
 * the timeline duration is removed or more than 50 clips disappear.
 */
export function createPatch(
  project: Project,
  ops: readonly TimelineOpInput[],
  baseRevision: number,
  meta: CreatePatchMeta,
): CreatePatchResult {
  if (baseRevision !== project.revision) {
    throw new AveError(
      'E_PATCH_STALE',
      'The patch base revision does not match the project revision.',
      { reason: 'stale base revision' },
    );
  }
  const metaInfo = validateMeta(meta);
  const clonedOps = cloneValidOps(ops);
  const createdAt = resolveTimestamp(metaInfo.now);

  let previewDoc = project;
  for (const op of ops) {
    previewDoc = applyCommand(previewDoc, op).doc;
  }
  const errors = validateProject(previewDoc).filter((violation) => violation.severity === 'error');
  if (errors.length > 0) throw invariantError(errors);
  if (previewDoc.revision !== baseRevision) {
    throw patchInternal(
      'The preview revision does not match the base revision.',
      'preview revision',
    );
  }

  const stats = metaInfo.stats ?? computeStats(project, previewDoc);
  const warnings = [...metaInfo.warnings];
  if (stats.beforeFrames > 0 && stats.removedFrames * 10 > stats.beforeFrames * 3) {
    warnings.push(DURATION_WARNING);
  }
  if (countDeletedClips(project, previewDoc) > 50) {
    warnings.push(CLIPS_WARNING);
  }

  const parsed = PatchSchema.safeParse({
    id: newId('patch'),
    baseRevision,
    source: metaInfo.source,
    label: metaInfo.label,
    summary: metaInfo.summary,
    ops: clonedOps,
    stats,
    warnings,
    createdAt,
  });
  if (!parsed.success) {
    throw patchInternal('The patch is invalid.', 'invalid patch');
  }
  return { patch: parsed.data, previewDoc };
}
