import {
  AveError,
  TimelineOp,
  framesToUs,
  newId,
  snapUs,
  sourceOutUs,
  type AddAssetOp,
  type DeleteClipsOp,
  type IdPrefix,
  type InsertClipPairOp,
  type MoveClipOp,
  type Project,
  type RemoveAssetOp,
  type ReplaceCaptionsOp,
  type SetCaptionTextOp,
  type SetCaptionTimingOp,
  type SetClipPropsOp,
  type SetSequenceFormatOp,
  type SetTranscriptOverrideOp,
  type SplitClipOp,
  type TimelineOpInput,
  type TrimClipOp,
  type UpdateAssetOp,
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

function requireLocatedClip(draft: ProjectDraft, clipId: string): LocatedClip {
  const located = locateClip(draft, clipId);
  if (located === undefined) {
    throw commandInternal('The target clip does not exist.', 'target clip not found');
  }
  return located;
}

function linkedMembers(
  sequence: SequenceDraft,
  track: TrackDraft,
  clip: ClipDraft,
): LinkedMember[] {
  const members: LinkedMember[] = [{ track, clip }];
  const groupId = clip.linkGroupId;
  if (groupId === null) return members;

  const group: LinkedMember[] = [];
  for (const sequenceTrack of sequence.tracks) {
    for (const sequenceClip of sequenceTrack.clips) {
      if (sequenceClip.linkGroupId === groupId) {
        group.push({ track: sequenceTrack, clip: sequenceClip });
      }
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
  return members;
}

function sortTrackClips(track: TrackDraft): void {
  track.clips.sort((left, right) => left.timelineStartFrame - right.timelineStartFrame);
}

function clipOverlapsRange(
  clips: readonly ClipDraft[],
  rangeStart: number,
  rangeEnd: number,
  ignoredIds: ReadonlySet<string>,
): boolean {
  return clips.some((other) => {
    if (ignoredIds.has(other.id)) return false;
    const otherEnd = other.timelineStartFrame + other.durationFrames;
    return rangeStart < otherEnd && other.timelineStartFrame < rangeEnd;
  });
}

function trimClip(draft: ProjectDraft, args: TrimClipOp): void {
  const located = requireLocatedClip(draft, args.clipId);
  if (args.deltaFrames === 0) return;

  const { sequence, track, clip } = located;
  const members = linkedMembers(sequence, track, clip);
  const asset = findAsset(draft, clip.assetId);
  if (asset === undefined) {
    throw commandInvariant('I-12 asset not found', 'The referenced asset does not exist.');
  }

  const assetFps = asset.video?.fps ?? sequence.fps;
  const toleranceUs = framesToUs(1, assetFps);
  let nextStart = clip.timelineStartFrame;
  let nextDuration = clip.durationFrames;
  let nextSourceIn = clip.sourceInUs;

  if (args.edge === 'start') {
    nextStart = clip.timelineStartFrame + args.deltaFrames;
    nextDuration = clip.durationFrames - args.deltaFrames;
    if (nextStart < 0 || nextDuration < 1) {
      throw commandInvariant(
        'I-03 invalid clip timing',
        'The trimmed clip must start at a non-negative frame and keep at least one frame.',
      );
    }
    const rawSourceIn = clip.sourceInUs + framesToUs(args.deltaFrames, sequence.fps);
    nextSourceIn = snapUs(rawSourceIn, assetFps);
    if (rawSourceIn < 0 || nextSourceIn < 0) {
      throw commandInvariant(
        'I-04 clip source out of bounds',
        'The trimmed clip source must stay within the asset bounds.',
      );
    }
    if (sourceOutUs(nextSourceIn, nextDuration, sequence.fps) > asset.durationUs + toleranceUs) {
      throw commandInvariant(
        'I-04 clip source exceeds asset bounds',
        'The trimmed clip source range must stay within the asset duration.',
      );
    }
  } else {
    nextDuration = clip.durationFrames + args.deltaFrames;
    if (nextDuration < 1) {
      throw commandInvariant(
        'I-03 invalid clip timing',
        'The trimmed clip must keep at least one frame of duration.',
      );
    }
    if (sourceOutUs(clip.sourceInUs, nextDuration, sequence.fps) > asset.durationUs + toleranceUs) {
      throw commandInvariant(
        'I-04 clip source exceeds asset bounds',
        'The trimmed clip source range must stay within the asset duration.',
      );
    }
  }

  const memberIds = new Set(members.map((member) => member.clip.id));
  const nextEnd = nextStart + nextDuration;
  for (const member of members) {
    if (clipOverlapsRange(member.track.clips, nextStart, nextEnd, memberIds)) {
      throw commandInvariant(
        'I-02 clip overlap',
        'The trimmed clip would overlap an adjacent clip.',
      );
    }
  }

  for (const member of members) {
    member.clip.timelineStartFrame = nextStart;
    member.clip.durationFrames = nextDuration;
    if (args.edge === 'start') member.clip.sourceInUs = nextSourceIn;
  }
  for (const member of members) sortTrackClips(member.track);
}

function moveClip(draft: ProjectDraft, args: MoveClipOp): void {
  const located = requireLocatedClip(draft, args.clipId);
  const { sequence, track, clip } = located;
  if (args.toFrame < 0) {
    throw commandInvariant('I-03 invalid clip timing', 'Clip timing must not be negative.');
  }

  const linked = clip.linkGroupId !== null;
  const members = linkedMembers(sequence, track, clip);

  if (linked && args.toTrackId !== undefined) {
    const requestedTrack = sequence.tracks.find((item) => item.id === args.toTrackId);
    if (requestedTrack === undefined || requestedTrack.id !== track.id) {
      throw commandInvariant(
        'I-06 linked pair cannot change tracks',
        'A linked clip can only stay on its own track.',
      );
    }
  }

  let destinationTrack = track;
  if (!linked && args.toTrackId !== undefined) {
    const requestedTrack = sequence.tracks.find((item) => item.id === args.toTrackId);
    if (requestedTrack === undefined) {
      throw commandInvariant(
        'I-05 target track not found',
        'The target track must exist in the same sequence.',
      );
    }
    if (requestedTrack.kind !== track.kind) {
      throw commandInvariant(
        'I-05 track kind mismatch',
        'A clip can only move to a track of the same kind.',
      );
    }
    destinationTrack = requestedTrack;
  }

  const memberIds = new Set(members.map((member) => member.clip.id));
  const moveEnd = args.toFrame + clip.durationFrames;
  if (linked) {
    for (const member of members) {
      if (clipOverlapsRange(member.track.clips, args.toFrame, moveEnd, memberIds)) {
        throw commandInvariant('I-02 clip overlap', 'The moved clip would overlap another clip.');
      }
    }
  } else if (clipOverlapsRange(destinationTrack.clips, args.toFrame, moveEnd, memberIds)) {
    throw commandInvariant('I-02 clip overlap', 'The moved clip would overlap another clip.');
  }

  if (linked) {
    if (clip.timelineStartFrame === args.toFrame) return;
    for (const member of members) member.clip.timelineStartFrame = args.toFrame;
    for (const member of members) sortTrackClips(member.track);
    return;
  }

  if (destinationTrack.id !== track.id) {
    const clipIndex = track.clips.findIndex((item) => item.id === clip.id);
    if (clipIndex >= 0) track.clips.splice(clipIndex, 1);
    clip.trackId = destinationTrack.id;
    clip.timelineStartFrame = args.toFrame;
    destinationTrack.clips.push(clip);
    sortTrackClips(track);
    sortTrackClips(destinationTrack);
    return;
  }

  if (clip.timelineStartFrame === args.toFrame) return;
  clip.timelineStartFrame = args.toFrame;
  sortTrackClips(track);
}

const TRANSFORM_PROP_KEYS = ['fit', 'scale', 'offsetX', 'offsetY'] as const;
const AUDIO_PROP_KEYS = ['gainDb', 'fadeInMs', 'fadeOutMs', 'muted'] as const;

interface ClipPropPresence {
  readonly transform: ReadonlySet<string>;
  readonly audio: ReadonlySet<string>;
}

function ownDefinedKeys(value: unknown, keys: readonly string[]): Set<string> {
  const present = new Set<string>();
  if (typeof value !== 'object' || value === null) return present;
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined) {
      present.add(key);
    }
  }
  return present;
}

/**
 * Zod's `.partial()` over schemas with defaults materializes defaults for
 * omitted keys. Track which keys the caller actually supplied so partial
 * updates preserve untouched clip properties.
 */
function readClipPropPresence(op: TimelineOpInput): ClipPropPresence {
  const raw =
    typeof op === 'object' && op !== null ? (op as unknown as Record<string, unknown>) : {};
  return {
    transform: ownDefinedKeys(raw.transform, TRANSFORM_PROP_KEYS),
    audio: ownDefinedKeys(raw.audio, AUDIO_PROP_KEYS),
  };
}

function baseTransform(): {
  fit: 'cover' | 'contain';
  scale: number;
  offsetX: number;
  offsetY: number;
} {
  return { fit: 'cover', scale: 1, offsetX: 0, offsetY: 0 };
}

function setClipProps(draft: ProjectDraft, args: SetClipPropsOp, presence: ClipPropPresence): void {
  const { track, clip } = requireLocatedClip(draft, args.clipId);
  if (args.transform !== undefined && track.kind !== 'video') {
    throw commandInvariant(
      'I-05 transform requires a video clip',
      'Transform properties can only be set on video-track clips.',
    );
  }
  if (args.audio !== undefined && track.kind !== 'audio') {
    throw commandInvariant(
      'I-05 audio requires an audio clip',
      'Audio properties can only be set on audio-track clips.',
    );
  }

  if (args.transform !== undefined) {
    const current = clip.transform ?? baseTransform();
    const nextTransform = {
      fit: current.fit,
      scale: current.scale,
      offsetX: current.offsetX,
      offsetY: current.offsetY,
    };
    const patch = args.transform;
    if (presence.transform.has('fit') && patch.fit !== undefined) nextTransform.fit = patch.fit;
    if (presence.transform.has('scale') && patch.scale !== undefined) {
      nextTransform.scale = patch.scale;
    }
    if (presence.transform.has('offsetX') && patch.offsetX !== undefined) {
      nextTransform.offsetX = patch.offsetX;
    }
    if (presence.transform.has('offsetY') && patch.offsetY !== undefined) {
      nextTransform.offsetY = patch.offsetY;
    }
    clip.transform = nextTransform;
  }

  if (args.audio !== undefined) {
    const current = clip.audio ?? defaultAudio();
    const nextAudio = {
      gainDb: current.gainDb,
      fadeInMs: current.fadeInMs,
      fadeOutMs: current.fadeOutMs,
      muted: current.muted,
    };
    const patch = args.audio;
    if (presence.audio.has('gainDb') && patch.gainDb !== undefined) nextAudio.gainDb = patch.gainDb;
    if (presence.audio.has('fadeInMs') && patch.fadeInMs !== undefined) {
      nextAudio.fadeInMs = patch.fadeInMs;
    }
    if (presence.audio.has('fadeOutMs') && patch.fadeOutMs !== undefined) {
      nextAudio.fadeOutMs = patch.fadeOutMs;
    }
    if (presence.audio.has('muted') && patch.muted !== undefined) nextAudio.muted = patch.muted;
    clip.audio = nextAudio;
  }

  if (args.enabled !== undefined) clip.enabled = args.enabled;
}

function requireSequence(draft: ProjectDraft, sequenceId?: string): SequenceDraft {
  const targetSequenceId = sequenceId ?? draft.activeSequenceId;
  const sequence = draft.sequences.find((item) => item.id === targetSequenceId);
  if (sequence === undefined) {
    throw commandInternal('The target sequence does not exist.', 'target sequence not found');
  }
  return sequence;
}

function requireCaption(draft: ProjectDraft, captionId: string): CaptionDraft {
  for (const sequence of draft.sequences) {
    for (const caption of sequence.captions) {
      if (caption.id === captionId) return caption;
    }
  }
  throw commandInternal('The target caption does not exist.', 'target caption not found');
}

function replaceCaptions(draft: ProjectDraft, args: ReplaceCaptionsOp): void {
  const sequence = requireSequence(draft, args.sequenceId);
  sequence.captions = args.captions;
}

function setCaptionText(draft: ProjectDraft, args: SetCaptionTextOp): void {
  const caption = requireCaption(draft, args.captionId);
  caption.text = args.text;
  caption.userEdited = true;
}

function setCaptionTiming(draft: ProjectDraft, args: SetCaptionTimingOp): void {
  const caption = requireCaption(draft, args.captionId);
  caption.startFrame = args.startFrame;
  caption.endFrame = args.endFrame;
  caption.userEdited = true;
}

function setSequenceFormat(draft: ProjectDraft, args: SetSequenceFormatOp): void {
  const sequence = requireSequence(draft, args.sequenceId);
  sequence.width = args.width;
  sequence.height = args.height;
  sequence.fps = { num: args.fps.num, den: args.fps.den };
}

function setTranscriptOverride(draft: ProjectDraft, args: SetTranscriptOverrideOp): void {
  if (args.text === null) {
    delete draft.transcriptOverrides[args.wordId];
    return;
  }
  draft.transcriptOverrides = { ...draft.transcriptOverrides, [args.wordId]: args.text };
}

function addAsset(draft: ProjectDraft, args: AddAssetOp): void {
  if (findAsset(draft, args.asset.id) !== undefined) {
    throw commandInvariant(
      'I-01 duplicate asset id',
      'An asset with this id already exists in the project.',
    );
  }
  if (draft.assets.some((asset) => asset.fingerprint === args.asset.fingerprint)) {
    throw commandInvariant(
      'duplicate asset fingerprint',
      'An asset with the same fingerprint already exists in the project.',
    );
  }
  draft.assets.push(args.asset);
}

function updateAsset(draft: ProjectDraft, args: UpdateAssetOp): void {
  const asset = findAsset(draft, args.assetId);
  if (asset === undefined) {
    throw commandInternal('The target asset does not exist.', 'target asset not found');
  }
  if (args.status !== undefined) asset.status = args.status;
  if (args.proxyUri !== undefined) asset.proxyUri = args.proxyUri;
  if (args.warnings !== undefined) asset.warnings = [...args.warnings];
  if (args.sha256 !== undefined) asset.sha256 = args.sha256;
  if (args.uri !== undefined) asset.uri = args.uri;
}

function removeAsset(draft: ProjectDraft, args: RemoveAssetOp): void {
  const assetIndex = draft.assets.findIndex((asset) => asset.id === args.assetId);
  if (assetIndex < 0) {
    throw commandInternal('The target asset does not exist.', 'target asset not found');
  }
  for (const sequence of draft.sequences) {
    for (const track of sequence.tracks) {
      for (const clip of track.clips) {
        if (clip.assetId !== args.assetId) continue;
        throw commandInvariant(
          'I-12 asset referenced by clips',
          'The asset is referenced by one or more clips and cannot be removed.',
        );
      }
    }
  }
  draft.assets.splice(assetIndex, 1);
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
      return runCommand(doc, (draft) => trimClip(draft, command));
    case 'move_clip':
      return runCommand(doc, (draft) => moveClip(draft, command));
    case 'set_clip_props': {
      const presence = readClipPropPresence(op);
      return runCommand(doc, (draft) => setClipProps(draft, command, presence));
    }
    case 'replace_captions':
      return runCommand(doc, (draft) => replaceCaptions(draft, command));
    case 'set_caption_text':
      return runCommand(doc, (draft) => setCaptionText(draft, command));
    case 'set_caption_timing':
      return runCommand(doc, (draft) => setCaptionTiming(draft, command));
    case 'set_sequence_format':
      return runCommand(doc, (draft) => setSequenceFormat(draft, command));
    case 'set_transcript_override':
      return runCommand(doc, (draft) => setTranscriptOverride(draft, command));
    case 'add_asset':
      return runCommand(doc, (draft) => addAsset(draft, command));
    case 'update_asset':
      return runCommand(doc, (draft) => updateAsset(draft, command));
    case 'remove_asset':
      return runCommand(doc, (draft) => removeAsset(draft, command));
  }
}
