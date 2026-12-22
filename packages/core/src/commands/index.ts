import {
  AveError,
  TimelineOp,
  framesToUs,
  newId,
  snapUs,
  sourceOutUs,
  type DeleteClipsOp,
  type IdPrefix,
  type InsertClipPairOp,
  type Project,
  type SplitClipOp,
  type TimelineOpInput,
} from '@ave/schema';
import { current, enablePatches, produceWithPatches, type Draft, type Patch } from 'immer';
import { validateProject, type ValidationViolation } from '../validate/index.js';

enablePatches();

/** Pure command result with forward and inverse Immer patches. */
export interface CommandResult {
  readonly doc: Project;
  readonly patches: Patch[];
  readonly inversePatches: Patch[];
}

type ProjectDraft = Draft<Project>;
type SequenceDraft = ProjectDraft['sequences'][number];
type TrackDraft = SequenceDraft['tracks'][number];
type ClipDraft = TrackDraft['clips'][number];
type CaptionDraft = SequenceDraft['captions'][number];
type AssetDraft = ProjectDraft['assets'][number];

interface LocatedClip {
  readonly sequence: SequenceDraft;
  readonly sequenceIndex: number;
  readonly track: TrackDraft;
  readonly clip: ClipDraft;
}

interface FrameSpan {
  start: number;
  end: number;
}

interface LinkedMember {
  readonly track: TrackDraft;
  readonly clip: ClipDraft;
}

function commandInvariant(
  reason: string,
  message = 'The command would violate project invariants.',
): AveError {
  return new AveError('E_INVARIANT', message, { reason });
}

function commandInternal(message: string, reason: string): AveError {
  return new AveError('E_INTERNAL', message, { reason });
}

function invariantFromViolations(violations: readonly ValidationViolation[]): AveError {
  const summary = violations
    .map((violation) => `${violation.invariant} at ${violation.path}: ${violation.message}`)
    .join('; ');
  return new AveError('E_INVARIANT', `The command would violate project invariants: ${summary}`, {
    reason: summary,
    cause: violations,
  });
}

function runCommand(doc: Project, recipe: (draft: ProjectDraft) => void): CommandResult {
  const [nextDoc, patches, inversePatches] = produceWithPatches(doc, recipe);
  const errors = validateProject(nextDoc).filter((violation) => violation.severity === 'error');
  if (errors.length > 0) throw invariantFromViolations(errors);
  return { doc: nextDoc, patches, inversePatches };
}

function findPrimaryTrack(
  sequence: SequenceDraft,
  kind: 'video' | 'audio',
): TrackDraft | undefined {
  let selected: TrackDraft | undefined;
  for (const track of sequence.tracks) {
    if (track.kind !== kind) continue;
    if (selected === undefined || track.order < selected.order) selected = track;
  }
  return selected;
}

function locateClipInSequence(
  sequence: SequenceDraft,
  sequenceIndex: number,
  clipId: string,
): LocatedClip | undefined {
  for (const track of sequence.tracks) {
    for (const clip of track.clips) {
      if (clip.id === clipId) return { sequence, sequenceIndex, track, clip };
    }
  }
  return undefined;
}

function locateClip(draft: ProjectDraft, clipId: string): LocatedClip | undefined {
  for (const [sequenceIndex, sequence] of draft.sequences.entries()) {
    const located = locateClipInSequence(sequence, sequenceIndex, clipId);
    if (located !== undefined) return located;
  }
  return undefined;
}

function findAsset(draft: ProjectDraft, assetId: string): AssetDraft | undefined {
  return draft.assets.find((asset) => asset.id === assetId);
}

function collectUsedIds(draft: ProjectDraft): Set<string> {
  const used = new Set<string>();
  used.add(draft.id);
  for (const asset of draft.assets) used.add(asset.id);
  for (const style of draft.captionStyles) used.add(style.id);
  for (const sequence of draft.sequences) {
    used.add(sequence.id);
    for (const track of sequence.tracks) {
      used.add(track.id);
      for (const clip of track.clips) {
        used.add(clip.id);
        if (clip.linkGroupId !== null) used.add(clip.linkGroupId);
      }
    }
    for (const caption of sequence.captions) used.add(caption.id);
  }
  return used;
}

function allocateId(prefix: IdPrefix, used: Set<string>): string {
  let candidate = newId(prefix);
  while (used.has(candidate)) candidate = newId(prefix);
  used.add(candidate);
  return candidate;
}

function defaultTransform(args: InsertClipPairOp): {
  fit: 'cover' | 'contain';
  scale: number;
  offsetX: number;
  offsetY: number;
} {
  return {
    fit: args.transform?.fit ?? 'cover',
    scale: args.transform?.scale ?? 1,
    offsetX: args.transform?.offsetX ?? 0,
    offsetY: args.transform?.offsetY ?? 0,
  };
}

function defaultAudio(): {
  gainDb: number;
  fadeInMs: number;
  fadeOutMs: number;
  muted: boolean;
} {
  return { gainDb: 0, fadeInMs: 10, fadeOutMs: 10, muted: false };
}

function insertClipPair(draft: ProjectDraft, args: InsertClipPairOp): void {
  const targetSequenceId = args.sequenceId ?? draft.activeSequenceId;
  const sequence = draft.sequences.find((item) => item.id === targetSequenceId);
  if (sequence === undefined) {
    throw commandInternal('The target sequence does not exist.', 'target sequence not found');
  }
  const v1 = findPrimaryTrack(sequence, 'video');
  const a1 = findPrimaryTrack(sequence, 'audio');
  if (v1 === undefined || a1 === undefined) {
    throw commandInvariant(
      'I-05 sequence requires video and audio tracks',
      'The target sequence must contain a video track and an audio track.',
    );
  }
  const asset = findAsset(draft, args.assetId);
  if (asset === undefined) {
    throw commandInvariant('I-12 asset not found', 'The referenced asset does not exist.');
  }
  const videoStream = asset.video;
  if (videoStream === null || asset.audio === null) {
    throw commandInvariant(
      'I-05 asset lacks required streams',
      'A linked clip pair requires an asset with both video and audio.',
    );
  }
  if (args.atFrame < 0 || args.durationFrames < 1) {
    throw commandInvariant(
      'I-03 invalid clip timing',
      'Clip timing must have a non-negative start frame and at least one frame of duration.',
    );
  }

  const snappedSourceInUs = snapUs(args.sourceInUs, videoStream.fps);
  const toleranceUs = framesToUs(1, videoStream.fps);
  const sourceOut = sourceOutUs(snappedSourceInUs, args.durationFrames, sequence.fps);
  if (snappedSourceInUs < 0 || sourceOut > asset.durationUs + toleranceUs) {
    throw commandInvariant(
      'I-04 clip source exceeds asset bounds',
      'The clip source range must lie inside the asset duration.',
    );
  }

  if (args.ripple) {
    for (const track of sequence.tracks) {
      for (const clip of track.clips) {
        const clipEnd = clip.timelineStartFrame + clip.durationFrames;
        if (clip.timelineStartFrame < args.atFrame && args.atFrame < clipEnd) {
          throw commandInvariant(
            'I-02 clip straddles ripple insertion point',
            'A ripple insertion cannot split an existing clip.',
          );
        }
      }
    }
  } else {
    const newEnd = args.atFrame + args.durationFrames;
    for (const track of [v1, a1]) {
      for (const clip of track.clips) {
        const clipEnd = clip.timelineStartFrame + clip.durationFrames;
        if (clip.timelineStartFrame < newEnd && args.atFrame < clipEnd) {
          throw commandInvariant(
            'I-02 clip overlap',
            'The inserted clips would overlap an existing clip.',
          );
        }
      }
    }
  }

  if (args.ripple) {
    for (const track of sequence.tracks) {
      for (const clip of track.clips) {
        if (clip.timelineStartFrame >= args.atFrame) {
          clip.timelineStartFrame += args.durationFrames;
        }
      }
    }
    for (const caption of sequence.captions) {
      if (caption.startFrame >= args.atFrame) {
        caption.startFrame += args.durationFrames;
        caption.endFrame += args.durationFrames;
        for (const word of caption.words) {
          word.startFrame += args.durationFrames;
          word.endFrame += args.durationFrames;
        }
      }
    }
  }

  const usedIds = collectUsedIds(draft);
  const linkGroupId = allocateId('lnk', usedIds);
  const videoClipId = allocateId('clip', usedIds);
  const audioClipId = allocateId('clip', usedIds);
  const videoClip: ClipDraft = {
    id: videoClipId,
    assetId: asset.id,
    trackId: v1.id,
    timelineStartFrame: args.atFrame,
    durationFrames: args.durationFrames,
    sourceInUs: snappedSourceInUs,
    speed: 1,
    linkGroupId,
    enabled: true,
    transform: defaultTransform(args),
  };
  const audioClip: ClipDraft = {
    id: audioClipId,
    assetId: asset.id,
    trackId: a1.id,
    timelineStartFrame: args.atFrame,
    durationFrames: args.durationFrames,
    sourceInUs: snappedSourceInUs,
    speed: 1,
    linkGroupId,
    enabled: true,
    audio: defaultAudio(),
  };
  v1.clips.push(videoClip);
  a1.clips.push(audioClip);
  v1.clips.sort((left, right) => left.timelineStartFrame - right.timelineStartFrame);
  a1.clips.sort((left, right) => left.timelineStartFrame - right.timelineStartFrame);
}

function mergeSpans(spans: readonly FrameSpan[]): FrameSpan[] {
  const sorted = spans
    .map((span) => ({ start: span.start, end: span.end }))
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: FrameSpan[] = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && span.start <= last.end) {
      if (span.end > last.end) last.end = span.end;
    } else {
      merged.push(span);
    }
  }
  return merged;
}

function spansOverlap(start: number, end: number, spans: readonly FrameSpan[]): boolean {
  return spans.some((span) => start < span.end && end > span.start);
}

function framesRemovedBefore(frame: number, spans: readonly FrameSpan[]): number {
  let removed = 0;
  for (const span of spans) {
    if (span.end <= frame) removed += span.end - span.start;
  }
  return removed;
}

/** Map a frame onto the timeline after deleting `spans`, collapsing covered frames. */
function collapseFrame(frame: number, spans: readonly FrameSpan[]): number {
  let removed = 0;
  for (const span of spans) {
    if (frame >= span.end) removed += span.end - span.start;
    else if (frame > span.start) removed += frame - span.start;
  }
  return frame - removed;
}

function deleteClips(draft: ProjectDraft, args: DeleteClipsOp): void {
  const requestedIds = [...new Set(args.clipIds)];
  const firstRequested = requestedIds[0];
  if (firstRequested === undefined) {
    throw commandInvariant('I-01 clipIds must not be empty', 'At least one clip id is required.');
  }
  const firstLocated = locateClip(draft, firstRequested);
  if (firstLocated === undefined) {
    throw commandInternal('The target clip does not exist.', 'target clip not found');
  }
  const targetSequenceIndex = firstLocated.sequenceIndex;
  const sequence = firstLocated.sequence;

  for (const clipId of requestedIds) {
    if (locateClipInSequence(sequence, targetSequenceIndex, clipId) !== undefined) continue;
    if (locateClip(draft, clipId) === undefined) {
      throw commandInternal('The target clip does not exist.', 'target clip not found');
    }
    throw commandInvariant(
      'I-06 clips must belong to one sequence',
      'Deleted clips must all belong to the same sequence.',
    );
  }

  const deletedIds = new Set<string>();
  const pending = [...requestedIds];
  while (pending.length > 0) {
    const clipId = pending.pop();
    if (clipId === undefined || deletedIds.has(clipId)) continue;
    const located = locateClipInSequence(sequence, targetSequenceIndex, clipId);
    if (located === undefined) {
      throw commandInternal('The target clip does not exist.', 'target clip not found');
    }
    deletedIds.add(clipId);
    const groupId = located.clip.linkGroupId;
    if (groupId !== null) {
      for (const track of sequence.tracks) {
        for (const clip of track.clips) {
          if (clip.linkGroupId === groupId && !deletedIds.has(clip.id)) pending.push(clip.id);
        }
      }
    }
  }

  const spans: FrameSpan[] = [];
  for (const track of sequence.tracks) {
    for (const clip of track.clips) {
      if (!deletedIds.has(clip.id)) continue;
      spans.push({
        start: clip.timelineStartFrame,
        end: clip.timelineStartFrame + clip.durationFrames,
      });
    }
  }
  const mergedSpans = mergeSpans(spans);

  if (args.ripple) {
    for (const track of sequence.tracks) {
      for (const clip of track.clips) {
        if (deletedIds.has(clip.id)) continue;
        const start = clip.timelineStartFrame;
        const end = start + clip.durationFrames;
        if (spansOverlap(start, end, mergedSpans)) {
          throw commandInvariant(
            'I-02 surviving clip overlaps deleted interval',
            'A ripple delete cannot overlap a surviving clip.',
          );
        }
      }
    }
  }

  if (!args.ripple) {
    for (const track of sequence.tracks) {
      track.clips = track.clips.filter((clip) => !deletedIds.has(clip.id));
    }
    return;
  }

  for (const track of sequence.tracks) {
    const surviving = track.clips.filter((clip) => !deletedIds.has(clip.id));
    for (const clip of surviving) {
      const shift = framesRemovedBefore(clip.timelineStartFrame, mergedSpans);
      if (shift > 0) clip.timelineStartFrame -= shift;
    }
    surviving.sort((left, right) => left.timelineStartFrame - right.timelineStartFrame);
    track.clips = surviving;
  }

  const nextCaptions: CaptionDraft[] = [];
  for (const caption of sequence.captions) {
    const overlapsDeleted = spansOverlap(caption.startFrame, caption.endFrame, mergedSpans);
    if (caption.userEdited && overlapsDeleted) {
      nextCaptions.push(caption);
      continue;
    }
    if (caption.userEdited) {
      const shift = framesRemovedBefore(caption.startFrame, mergedSpans);
      if (shift > 0) {
        caption.startFrame -= shift;
        caption.endFrame -= shift;
        for (const word of caption.words) {
          word.startFrame -= shift;
          word.endFrame -= shift;
        }
      }
      nextCaptions.push(caption);
      continue;
    }
    const newStart = collapseFrame(caption.startFrame, mergedSpans);
    const newEnd = collapseFrame(caption.endFrame, mergedSpans);
    if (newEnd <= newStart) continue;
    caption.startFrame = newStart;
    caption.endFrame = newEnd;
    const nextWords: CaptionDraft['words'] = [];
    for (const word of caption.words) {
      const wordStart = collapseFrame(word.startFrame, mergedSpans);
      const wordEnd = collapseFrame(word.endFrame, mergedSpans);
      if (wordEnd <= wordStart) continue;
      word.startFrame = wordStart;
      word.endFrame = wordEnd;
      nextWords.push(word);
    }
    caption.words = nextWords;
    nextCaptions.push(caption);
  }
  sequence.captions = nextCaptions;
}

function buildSplitRightClip(
  source: ClipDraft,
  id: string,
  timelineStartFrame: number,
  durationFrames: number,
  sourceInUs: number,
  linkGroupId: string | null,
): ClipDraft {
  const snapshot = current(source);
  const clone: ClipDraft = {
    id,
    assetId: snapshot.assetId,
    trackId: snapshot.trackId,
    timelineStartFrame,
    durationFrames,
    sourceInUs,
    speed: snapshot.speed,
    linkGroupId,
    enabled: snapshot.enabled,
  };
  if (snapshot.transform !== undefined) clone.transform = { ...snapshot.transform };
  if (snapshot.audio !== undefined) clone.audio = { ...snapshot.audio };
  if (snapshot.origin !== undefined) {
    const origin: NonNullable<ClipDraft['origin']> = { source: snapshot.origin.source };
    if (snapshot.origin.patchId !== undefined) origin.patchId = snapshot.origin.patchId;
    if (snapshot.origin.segmentIds !== undefined) {
      origin.segmentIds = [...snapshot.origin.segmentIds];
    }
    clone.origin = origin;
  }
  return clone;
}

function splitClip(draft: ProjectDraft, args: SplitClipOp): void {
  const located = locateClip(draft, args.clipId);
  if (located === undefined) {
    throw commandInternal('The target clip does not exist.', 'target clip not found');
  }
  const { sequence, clip, track } = located;
  const startFrame = clip.timelineStartFrame;
  const endFrame = startFrame + clip.durationFrames;
  if (!(startFrame < args.atFrame && args.atFrame < endFrame)) {
    throw commandInvariant(
      'I-03 split point must lie strictly inside clip',
      'The split point must lie strictly inside the clip.',
    );
  }

  const members: LinkedMember[] = [{ track, clip }];
  if (clip.linkGroupId !== null) {
    const groupId = clip.linkGroupId;
    const group: LinkedMember[] = [];
    for (const seqTrack of sequence.tracks) {
      for (const seqClip of seqTrack.clips) {
        if (seqClip.linkGroupId === groupId) group.push({ track: seqTrack, clip: seqClip });
      }
    }
    if (group.length !== 2) {
      throw commandInvariant(
        'I-06 linked pair malformed',
        'A linked clip must have exactly one linked partner.',
      );
    }
    const partner = group.find((member) => member.clip.id !== clip.id);
    if (partner === undefined || partner.track.kind === track.kind) {
      throw commandInvariant(
        'I-06 linked pair malformed',
        'A linked clip must pair one video clip and one audio clip.',
      );
    }
    if (
      partner.clip.assetId !== clip.assetId ||
      partner.clip.timelineStartFrame !== clip.timelineStartFrame ||
      partner.clip.durationFrames !== clip.durationFrames ||
      partner.clip.sourceInUs !== clip.sourceInUs
    ) {
      throw commandInvariant(
        'I-06 linked pair out of sync',
        'Linked clips must have matching timing, source, and asset.',
      );
    }
    members.push(partner);
  }

  const asset = findAsset(draft, clip.assetId);
  const assetFps = asset?.video?.fps ?? sequence.fps;
  const leftFrames = args.atFrame - startFrame;
  const rightFrames = clip.durationFrames - leftFrames;
  const rightSourceInUs = snapUs(clip.sourceInUs + framesToUs(leftFrames, sequence.fps), assetFps);
  const usedIds = collectUsedIds(draft);
  const linked = clip.linkGroupId !== null;
  const leftLinkGroupId = linked ? allocateId('lnk', usedIds) : null;
  const rightLinkGroupId = linked ? allocateId('lnk', usedIds) : null;

  for (const member of members) {
    const rightClip = buildSplitRightClip(
      member.clip,
      allocateId('clip', usedIds),
      args.atFrame,
      rightFrames,
      rightSourceInUs,
      rightLinkGroupId,
    );
    member.clip.durationFrames = leftFrames;
    if (leftLinkGroupId !== null) member.clip.linkGroupId = leftLinkGroupId;
    member.track.clips.push(rightClip);
    member.track.clips.sort((left, right) => left.timelineStartFrame - right.timelineStartFrame);
  }
}

/**
 * Validate `op` with `@ave/schema` (`TimelineOp`), apply it to `doc` via
 * `immer` `produceWithPatches`, and validate the resulting document with
 * `validateProject`. Throws `AveError('E_INVARIANT', ...)` if any error-level
 * invariant fails.
 */
export function applyCommand(doc: Project, op: TimelineOpInput): CommandResult {
  const parsed = TimelineOp.safeParse(op);
  if (!parsed.success) {
    throw new AveError('E_INTERNAL', 'The command arguments are invalid.', {
      reason: 'invalid command arguments',
    });
  }
  const command = parsed.data;
  switch (command.op) {
    case 'insert_clip_pair':
      return runCommand(doc, (draft) => insertClipPair(draft, command));
    case 'delete_clips':
      return runCommand(doc, (draft) => deleteClips(draft, command));
    case 'split_clip':
      return runCommand(doc, (draft) => splitClip(draft, command));
    case 'trim_clip':
    case 'move_clip':
    case 'set_clip_props':
      throw new Error('Not implemented: T-202c');
    case 'replace_captions':
    case 'set_caption_text':
    case 'set_caption_timing':
    case 'set_sequence_format':
    case 'set_transcript_override':
      throw new Error('Not implemented: T-202d');
  }
}
