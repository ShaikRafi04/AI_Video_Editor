import {
  framesToUs,
  isId,
  sourceOutUs,
  type IdPrefix,
  type Project,
  type Rational,
} from '@ave/schema';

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

type ProjectSequence = Project['sequences'][number];
type ProjectTrack = ProjectSequence['tracks'][number];
type ProjectAsset = Project['assets'][number];

interface LocatedClip {
  readonly sequenceIndex: number;
  readonly sequence: ProjectSequence;
  readonly trackIndex: number;
  readonly track: ProjectTrack;
  readonly clipIndex: number;
  readonly clip: ProjectTrack['clips'][number];
  readonly path: string;
}

const sequencePath = (sequenceIndex: number): string => `sequences[${sequenceIndex}]`;

const trackPath = (sequenceIndex: number, trackIndex: number): string =>
  `${sequencePath(sequenceIndex)}.tracks[${trackIndex}]`;

const clipPath = (sequenceIndex: number, trackIndex: number, clipIndex: number): string =>
  `${trackPath(sequenceIndex, trackIndex)}.clips[${clipIndex}]`;

const captionPath = (sequenceIndex: number, captionIndex: number): string =>
  `${sequencePath(sequenceIndex)}.captions[${captionIndex}]`;

function addError(
  violations: ValidationViolation[],
  invariant: Exclude<InvariantId, 'I-10'>,
  path: string,
  message: string,
): void {
  violations.push({ invariant, severity: 'error', path, message });
}

function isValidRational(value: unknown): value is Rational {
  if (typeof value !== 'object' || value === null) return false;
  const { num, den } = value as { num?: unknown; den?: unknown };
  return (
    typeof num === 'number' &&
    Number.isSafeInteger(num) &&
    num > 0 &&
    typeof den === 'number' &&
    Number.isSafeInteger(den) &&
    den > 0
  );
}

function collectLocatedClips(doc: Project): LocatedClip[] {
  const located: LocatedClip[] = [];
  for (const [sequenceIndex, sequence] of doc.sequences.entries()) {
    for (const [trackIndex, track] of sequence.tracks.entries()) {
      for (const [clipIndex, clip] of track.clips.entries()) {
        located.push({
          sequenceIndex,
          sequence,
          trackIndex,
          track,
          clipIndex,
          clip,
          path: clipPath(sequenceIndex, trackIndex, clipIndex),
        });
      }
    }
  }
  return located;
}

function indexAssets(doc: Project): Map<string, ProjectAsset> {
  const assets = new Map<string, ProjectAsset>();
  for (const asset of doc.assets) {
    if (!assets.has(asset.id)) assets.set(asset.id, asset);
  }
  return assets;
}

function checkEntityId(
  violations: ValidationViolation[],
  seen: Map<string, string>,
  value: string,
  prefix: IdPrefix,
  path: string,
  description: string,
): void {
  if (!isId(prefix, value)) {
    addError(violations, 'I-01', path, `${description} must be a valid ${prefix}_ identifier.`);
  }
  if (typeof value !== 'string') return;
  const firstPath = seen.get(value);
  if (firstPath !== undefined) {
    addError(violations, 'I-01', path, `Duplicate ID; already used at ${firstPath}.`);
    return;
  }
  seen.set(value, path);
}

function checkReferenceId(
  violations: ValidationViolation[],
  value: string,
  prefix: IdPrefix,
  path: string,
  description: string,
): void {
  if (!isId(prefix, value)) {
    addError(violations, 'I-01', path, `${description} must be a valid ${prefix}_ identifier.`);
  }
}

function checkIds(doc: Project, violations: ValidationViolation[]): void {
  const seen = new Map<string, string>();
  checkEntityId(violations, seen, doc.id, 'prj', 'id', 'Project id');
  checkReferenceId(violations, doc.activeSequenceId, 'seq', 'activeSequenceId', 'activeSequenceId');

  for (const [assetIndex, asset] of doc.assets.entries()) {
    checkEntityId(violations, seen, asset.id, 'ast', `assets[${assetIndex}].id`, 'Asset id');
  }

  for (const [sequenceIndex, sequence] of doc.sequences.entries()) {
    const seqPath = sequencePath(sequenceIndex);
    checkEntityId(violations, seen, sequence.id, 'seq', `${seqPath}.id`, 'Sequence id');
    for (const [trackIndex, track] of sequence.tracks.entries()) {
      const trkPath = trackPath(sequenceIndex, trackIndex);
      checkEntityId(violations, seen, track.id, 'trk', `${trkPath}.id`, 'Track id');
      for (const [clipIndex, clip] of track.clips.entries()) {
        const cp = clipPath(sequenceIndex, trackIndex, clipIndex);
        checkEntityId(violations, seen, clip.id, 'clip', `${cp}.id`, 'Clip id');
        checkReferenceId(violations, clip.assetId, 'ast', `${cp}.assetId`, 'Clip assetId');
        checkReferenceId(violations, clip.trackId, 'trk', `${cp}.trackId`, 'Clip trackId');
        if (clip.linkGroupId !== null) {
          checkReferenceId(
            violations,
            clip.linkGroupId,
            'lnk',
            `${cp}.linkGroupId`,
            'Clip linkGroupId',
          );
        }
        if (clip.origin?.patchId !== undefined) {
          checkReferenceId(
            violations,
            clip.origin.patchId,
            'patch',
            `${cp}.origin.patchId`,
            'Clip origin patchId',
          );
        }
      }
    }
    for (const [captionIndex, caption] of sequence.captions.entries()) {
      const cp = captionPath(sequenceIndex, captionIndex);
      checkEntityId(violations, seen, caption.id, 'cap', `${cp}.id`, 'Caption id');
      checkReferenceId(violations, caption.styleId, 'sty', `${cp}.styleId`, 'Caption styleId');
    }
  }

  for (const [styleIndex, style] of doc.captionStyles.entries()) {
    checkEntityId(
      violations,
      seen,
      style.id,
      'sty',
      `captionStyles[${styleIndex}].id`,
      'Caption style id',
    );
  }
}

function checkTrackClipOrderAndOverlap(doc: Project, violations: ValidationViolation[]): void {
  for (const [sequenceIndex, sequence] of doc.sequences.entries()) {
    for (const [trackIndex, track] of sequence.tracks.entries()) {
      for (const [clipIndex, clip] of track.clips.entries()) {
        const cp = clipPath(sequenceIndex, trackIndex, clipIndex);
        const start = clip.timelineStartFrame;
        const previous = track.clips[clipIndex - 1];
        if (
          previous !== undefined &&
          Number.isFinite(start) &&
          Number.isFinite(previous.timelineStartFrame) &&
          start < previous.timelineStartFrame
        ) {
          addError(
            violations,
            'I-02',
            `${cp}.timelineStartFrame`,
            `Clips must be sorted by timelineStartFrame (previous clip starts at frame ${previous.timelineStartFrame}).`,
          );
        }
        if (
          Number.isFinite(start) &&
          Number.isSafeInteger(clip.durationFrames) &&
          clip.durationFrames >= 1
        ) {
          const end = start + clip.durationFrames;
          for (let earlierIndex = 0; earlierIndex < clipIndex; earlierIndex += 1) {
            const earlier = track.clips[earlierIndex];
            if (
              earlier === undefined ||
              !Number.isFinite(earlier.timelineStartFrame) ||
              !Number.isSafeInteger(earlier.durationFrames) ||
              earlier.durationFrames < 1
            ) {
              continue;
            }
            const earlierEnd = earlier.timelineStartFrame + earlier.durationFrames;
            if (start < earlierEnd && earlier.timelineStartFrame < end) {
              addError(
                violations,
                'I-02',
                `${cp}.timelineStartFrame`,
                `Clip overlaps clip at index ${earlierIndex}.`,
              );
              break;
            }
          }
        }
      }
    }
  }
}

function checkClipTiming(
  locatedClips: readonly LocatedClip[],
  violations: ValidationViolation[],
): void {
  for (const { clip, path } of locatedClips) {
    if (!Number.isSafeInteger(clip.timelineStartFrame) || clip.timelineStartFrame < 0) {
      addError(
        violations,
        'I-03',
        `${path}.timelineStartFrame`,
        'timelineStartFrame must be a non-negative integer.',
      );
    }
    if (!Number.isSafeInteger(clip.durationFrames) || clip.durationFrames < 1) {
      addError(
        violations,
        'I-03',
        `${path}.durationFrames`,
        'durationFrames must be an integer of at least 1.',
      );
    }
  }
}

function checkClipSourceBounds(
  assetsById: ReadonlyMap<string, ProjectAsset>,
  locatedClips: readonly LocatedClip[],
  violations: ValidationViolation[],
): void {
  for (const { clip, path, sequence } of locatedClips) {
    const sourceIn = clip.sourceInUs;
    const sourceInValid = Number.isSafeInteger(sourceIn) && sourceIn >= 0;
    if (!sourceInValid) {
      addError(
        violations,
        'I-04',
        `${path}.sourceInUs`,
        'sourceInUs must be a non-negative integer.',
      );
    }
    const asset = assetsById.get(clip.assetId);
    if (asset === undefined) continue;
    if (!Number.isSafeInteger(asset.durationUs) || asset.durationUs <= 0) continue;
    if (!Number.isSafeInteger(clip.durationFrames) || clip.durationFrames < 1) continue;
    if (!sourceInValid || !isValidRational(sequence.fps)) continue;
    const toleranceFps = asset.video?.fps ?? sequence.fps;
    if (!isValidRational(toleranceFps)) continue;

    const sourceOut = sourceOutUs(sourceIn, clip.durationFrames, sequence.fps);
    const toleranceUs = framesToUs(1, toleranceFps);
    if (!Number.isFinite(sourceOut) || !Number.isFinite(toleranceUs)) continue;
    if (sourceOut > asset.durationUs + toleranceUs) {
      addError(
        violations,
        'I-04',
        `${path}.sourceInUs`,
        `Clip source-out ${sourceOut}us exceeds asset duration ${asset.durationUs}us plus one-frame tolerance ${toleranceUs}us.`,
      );
    }
  }
}

function checkClipTracksAndStreams(
  assetsById: ReadonlyMap<string, ProjectAsset>,
  locatedClips: readonly LocatedClip[],
  violations: ValidationViolation[],
): void {
  for (const { clip, path, track } of locatedClips) {
    if (clip.trackId !== track.id) {
      addError(
        violations,
        'I-05',
        `${path}.trackId`,
        `Clip trackId does not match containing track ${track.id}.`,
      );
    }
    const asset = assetsById.get(clip.assetId);
    if (asset !== undefined) {
      if (track.kind === 'video' && asset.video === null) {
        addError(
          violations,
          'I-05',
          `${path}.assetId`,
          'Video clip requires an asset with a video stream.',
        );
      }
      if (track.kind === 'audio' && asset.audio === null) {
        addError(
          violations,
          'I-05',
          `${path}.assetId`,
          'Audio clip requires an asset with an audio stream.',
        );
      }
    }
    if (track.kind === 'audio' && clip.transform !== undefined) {
      addError(
        violations,
        'I-05',
        `${path}.transform`,
        'Audio clip must not define video transform properties.',
      );
    }
    if (track.kind === 'video' && clip.audio !== undefined) {
      addError(violations, 'I-05', `${path}.audio`, 'Video clip must not define audio properties.');
    }
  }
}

function checkLinkedPairs(
  locatedClips: readonly LocatedClip[],
  violations: ValidationViolation[],
): void {
  const groups = new Map<string, LocatedClip[]>();
  for (const located of locatedClips) {
    const linkGroupId = located.clip.linkGroupId;
    if (linkGroupId === null) continue;
    const group = groups.get(linkGroupId);
    if (group === undefined) {
      groups.set(linkGroupId, [located]);
    } else {
      group.push(located);
    }
  }

  for (const entries of groups.values()) {
    const first = entries[0];
    if (first === undefined) continue;
    if (entries.length !== 2) {
      addError(
        violations,
        'I-06',
        `${first.path}.linkGroupId`,
        `linkGroupId must link exactly one video and one audio clip (found ${entries.length}).`,
      );
      continue;
    }
    const second = entries[1];
    if (second === undefined) continue;
    if (first.sequenceIndex !== second.sequenceIndex) {
      addError(
        violations,
        'I-06',
        `${second.path}.linkGroupId`,
        'Linked clips must belong to the same sequence.',
      );
    }
    if (first.track.kind === second.track.kind) {
      addError(
        violations,
        'I-06',
        `${second.path}.linkGroupId`,
        'Linked clips must be one video clip and one audio clip.',
      );
    }
    const fields = ['assetId', 'timelineStartFrame', 'durationFrames', 'sourceInUs'] as const;
    for (const field of fields) {
      if (first.clip[field] !== second.clip[field]) {
        addError(
          violations,
          'I-06',
          `${second.path}.${field}`,
          `Linked clip ${field} must match its partner.`,
        );
      }
    }
  }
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

function checkCaptions(doc: Project, violations: ValidationViolation[]): void {
  for (const [sequenceIndex, sequence] of doc.sequences.entries()) {
    const durationFrames = sequenceDurationFrames(sequence);
    let previousStart: number | undefined;
    let maxEnd = 0;
    let hasPrevious = false;

    for (const [captionIndex, caption] of sequence.captions.entries()) {
      const cp = captionPath(sequenceIndex, captionIndex);
      const start = caption.startFrame;
      const end = caption.endFrame;
      const validFrames =
        Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end >= 0;
      if (!validFrames) {
        addError(
          violations,
          'I-07',
          cp,
          'Caption startFrame and endFrame must be non-negative integers.',
        );
      }
      if (!(start < end)) {
        addError(
          violations,
          'I-07',
          `${cp}.endFrame`,
          'Caption startFrame must be less than endFrame.',
        );
      }
      if (Number.isSafeInteger(end) && end > durationFrames) {
        addError(
          violations,
          'I-07',
          `${cp}.endFrame`,
          `Caption endFrame must not exceed sequence duration ${durationFrames}.`,
        );
      }
      if (previousStart !== undefined && Number.isFinite(start) && start < previousStart) {
        addError(violations, 'I-07', `${cp}.startFrame`, 'Captions must be sorted by startFrame.');
      }
      if (hasPrevious && Number.isFinite(start) && start < maxEnd) {
        addError(
          violations,
          'I-07',
          `${cp}.startFrame`,
          `Caption overlaps a previous caption ending at frame ${maxEnd}.`,
        );
      }
      if (Number.isFinite(end) && (!hasPrevious || end > maxEnd)) {
        maxEnd = end;
      }
      if (Number.isFinite(start)) previousStart = start;
      hasPrevious = true;

      let previousWordEnd: number | undefined;
      for (const [wordIndex, word] of caption.words.entries()) {
        const wp = `${cp}.words[${wordIndex}]`;
        const wordStart = word.startFrame;
        const wordEnd = word.endFrame;
        if (
          !Number.isSafeInteger(wordStart) ||
          !Number.isSafeInteger(wordEnd) ||
          wordStart < 0 ||
          wordEnd < 0
        ) {
          addError(violations, 'I-07', wp, 'Caption word frames must be non-negative integers.');
        }
        if (Number.isFinite(wordStart) && Number.isFinite(wordEnd) && wordStart > wordEnd) {
          addError(violations, 'I-07', wp, 'Caption word startFrame must not exceed endFrame.');
        }
        if (validFrames && (wordStart < start || wordEnd > end)) {
          addError(violations, 'I-07', wp, 'Caption word must lie inside its caption segment.');
        }
        if (
          previousWordEnd !== undefined &&
          Number.isFinite(wordStart) &&
          wordStart < previousWordEnd
        ) {
          addError(
            violations,
            'I-07',
            `${wp}.startFrame`,
            'Caption words must be ordered and non-overlapping.',
          );
        }
        previousWordEnd = wordEnd;
      }
    }
  }
}

function checkClipSpeed(
  locatedClips: readonly LocatedClip[],
  violations: ValidationViolation[],
): void {
  for (const { clip, path } of locatedClips) {
    if (clip.speed !== 1) {
      addError(violations, 'I-08', `${path}.speed`, 'Clip speed must be 1 in the MVP.');
    }
  }
}

function checkSequenceFormat(doc: Project, violations: ValidationViolation[]): void {
  for (const [sequenceIndex, sequence] of doc.sequences.entries()) {
    const seqPath = sequencePath(sequenceIndex);
    if (!Number.isSafeInteger(sequence.width) || sequence.width <= 0) {
      addError(
        violations,
        'I-09',
        `${seqPath}.width`,
        'Sequence width must be a positive integer.',
      );
    }
    if (!Number.isSafeInteger(sequence.height) || sequence.height <= 0) {
      addError(
        violations,
        'I-09',
        `${seqPath}.height`,
        'Sequence height must be a positive integer.',
      );
    }
    if (!isValidRational(sequence.fps)) {
      addError(
        violations,
        'I-09',
        `${seqPath}.fps`,
        'Sequence fps numerator and denominator must be positive integers.',
      );
    }
    if (sequence.audioSampleRate !== 44_100 && sequence.audioSampleRate !== 48_000) {
      addError(
        violations,
        'I-09',
        `${seqPath}.audioSampleRate`,
        'Sequence audioSampleRate must be 44100 or 48000.',
      );
    }
  }
}

function checkV1Gaps(doc: Project, violations: ValidationViolation[]): void {
  for (const [sequenceIndex, sequence] of doc.sequences.entries()) {
    let v1Index = -1;
    let v1: ProjectTrack | undefined;
    for (const [trackIndex, track] of sequence.tracks.entries()) {
      if (track.kind !== 'video') continue;
      if (v1 === undefined || track.order < v1.order) {
        v1 = track;
        v1Index = trackIndex;
      }
    }
    if (v1 === undefined || v1Index < 0) continue;

    const clips = v1.clips
      .filter(
        (clip) =>
          Number.isSafeInteger(clip.timelineStartFrame) &&
          clip.timelineStartFrame >= 0 &&
          Number.isSafeInteger(clip.durationFrames) &&
          clip.durationFrames >= 1,
      )
      .sort((a, b) => a.timelineStartFrame - b.timelineStartFrame);
    if (clips.length === 0) continue;

    let cursor = 0;
    for (const clip of clips) {
      if (clip.timelineStartFrame > cursor) {
        violations.push({
          invariant: 'I-10',
          severity: 'warning',
          path: `${trackPath(sequenceIndex, v1Index)}.clips`,
          message: `V1 has a gap from frame ${cursor} to frame ${clip.timelineStartFrame}.`,
        });
      }
      const end = clip.timelineStartFrame + clip.durationFrames;
      if (end > cursor) cursor = end;
    }
  }
}

// Project documents do not embed history rows, so this pure validator checks the
// document-side revision counter; the store/history layer enforces row continuity.
function checkRevision(doc: Project, violations: ValidationViolation[]): void {
  if (!Number.isSafeInteger(doc.revision) || doc.revision < 0) {
    addError(
      violations,
      'I-11',
      'revision',
      'Project revision must be a non-negative integer that increases by exactly 1 per committed command, undo or redo.',
    );
  }
}

function checkAssetReferences(
  assetsById: ReadonlyMap<string, ProjectAsset>,
  locatedClips: readonly LocatedClip[],
  violations: ValidationViolation[],
): void {
  for (const { clip, path } of locatedClips) {
    if (!assetsById.has(clip.assetId)) {
      addError(
        violations,
        'I-12',
        `${path}.assetId`,
        `Clip references asset ${clip.assetId}, which does not exist.`,
      );
    }
  }
}

/**
 * Check a Project document against PRD 8.4 invariants I-01 through I-12.
 * Pure; never mutates `doc`. `I-10` emits `'warning'` severity, all others `'error'`.
 */
export function validateProject(doc: Project): ValidationViolation[] {
  const violations: ValidationViolation[] = [];
  const assetsById = indexAssets(doc);
  const locatedClips = collectLocatedClips(doc);

  checkIds(doc, violations);
  checkTrackClipOrderAndOverlap(doc, violations);
  checkClipTiming(locatedClips, violations);
  checkClipSourceBounds(assetsById, locatedClips, violations);
  checkClipTracksAndStreams(assetsById, locatedClips, violations);
  checkLinkedPairs(locatedClips, violations);
  checkCaptions(doc, violations);
  checkClipSpeed(locatedClips, violations);
  checkSequenceFormat(doc, violations);
  checkV1Gaps(doc, violations);
  checkRevision(doc, violations);
  checkAssetReferences(assetsById, locatedClips, violations);

  return violations;
}
