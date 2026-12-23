import {
  AveError,
  EditIntent,
  framesToUs,
  snapUs,
  sourceOutUs,
  usToFrames,
  type Frame,
  type Micros,
  type Project,
  type Rational,
  type TimelineOp,
} from '@ave/schema';
import { detectFillers, segmentSentences } from '../analysis/index.js';
import type { AnalysisWord, SentenceSpan } from '../analysis/index.js';
import { applyOverrides } from '../context/index.js';
import type { ContextTranscript, ContextWord } from '../context/index.js';
import type {
  CompileEditPlanInput,
  CompileEditPlanResult,
  CompileEnergyMap,
  CompileRenderOptions,
  CompileStats,
  PlannedClip,
} from './types.js';

export type {
  CompileAnalysis,
  CompileEditPlanInput,
  CompileEditPlanResult,
  CompileEnergyMap,
  CompileRenderOptions,
  CompileSilenceRange,
  CompileStats,
  EditPlan,
  PlannedClip,
} from './types.js';

const SEARCH_US = 150_000;
const HEAD_PAD_US = 80_000;
const TAIL_PAD_US = 120_000;
const WINDOW_US = 10_000;
const MERGE_GAP_US = 200_000;
const FILLER_GAP_TRIM_US = 20_000;
const FADE_MS = 10;
const DEFAULT_SILENCE = { thresholdDb: -35, minMs: 500, keepMs: 250 } as const;

type ClipTransform = PlannedClip['transform'];
type FillerLevel = 'off' | 'standard' | 'aggressive';

interface ResolvedTarget {
  readonly assetId: string;
  readonly asset: Project['assets'][number];
  readonly assetFps: Rational;
  readonly assetDurationUs: Micros;
  readonly project: Project;
  readonly sequence: Project['sequences'][number];
  readonly seqFps: Rational;
}

interface SentenceRecord {
  readonly index: number;
  readonly span: SentenceSpan;
}

interface ResolvedSentences {
  readonly byId: ReadonlyMap<string, SentenceRecord>;
  readonly records: readonly SentenceRecord[];
  readonly words: readonly ContextWord[];
}

interface ResolvedSelection {
  readonly endUs: Micros;
  readonly firstWord: number;
  readonly fromIndex: number;
  readonly lastWord: number;
  readonly segmentIds: readonly string[];
  readonly startUs: Micros;
  readonly toIndex: number;
}

interface CutRange {
  readonly canMergeLeft: boolean;
  readonly canMergeRight: boolean;
  readonly durationFrames: Frame;
  readonly mergeEndUs: Micros;
  readonly mergeStartUs: Micros;
  readonly segmentIds: readonly string[];
  readonly sourceInUs: Micros;
  readonly sourceOutUs: Micros;
  readonly transform: ClipTransform;
}

interface RemovalSpan {
  readonly startUs: Micros;
  readonly endUs: Micros;
}

function planInvalid(reason: string): AveError {
  return new AveError('E_PLAN_INVALID', 'The edit plan is invalid.', { reason });
}

function compilerInternal(reason: string): AveError {
  return new AveError('E_INTERNAL', 'The compiler input is invalid.', { reason });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRational(value: unknown): value is Rational {
  if (!isRecord(value)) return false;
  const { num, den } = value;
  return (
    typeof num === 'number' &&
    Number.isSafeInteger(num) &&
    num > 0 &&
    typeof den === 'number' &&
    Number.isSafeInteger(den) &&
    den > 0
  );
}

function defaultTransform(): ClipTransform {
  return { fit: 'cover', scale: 1, offsetX: 0, offsetY: 0 };
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function validateInputEnvelope(input: CompileEditPlanInput): void {
  const raw: unknown = input;
  if (!isRecord(raw)) throw compilerInternal('invalid input');
  if (!isRecord(raw.project)) throw compilerInternal('invalid project');
  if (!isRecord(raw.context)) throw compilerInternal('invalid context');
  if (!isRecord(raw.context.transcript)) throw compilerInternal('invalid transcript');
}

function validateEnergyMap(energyMap: CompileEnergyMap | undefined): void {
  if (energyMap === undefined) return;
  if (
    !isRecord(energyMap) ||
    energyMap.sampleRate !== 8000 ||
    energyMap.windowMs !== 10 ||
    !Array.isArray(energyMap.values)
  ) {
    throw compilerInternal('invalid energy map');
  }
  const values: readonly unknown[] = energyMap.values;
  for (let index = 0; index < values.length; index += 1) {
    if (!(index in values)) throw compilerInternal('invalid energy map');
    const value = values[index];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < -1200 || value > 0) {
      throw compilerInternal('invalid energy map');
    }
  }
}

function validateAnalysis(
  analysis: NonNullable<CompileEditPlanInput['context']['analysis']> | undefined,
): void {
  if (analysis === undefined) return;
  const raw: unknown = analysis;
  if (!isRecord(raw) || !Array.isArray(raw.sentences)) {
    throw compilerInternal('invalid analysis');
  }
  const rawSilences: unknown = raw.silences;
  if (rawSilences === undefined) return;
  if (!Array.isArray(rawSilences)) throw compilerInternal('invalid analysis');
  const silences: readonly unknown[] = rawSilences;
  for (let index = 0; index < silences.length; index += 1) {
    if (!(index in silences)) throw compilerInternal('invalid analysis');
    const candidate: unknown = silences[index];
    if (!isRecord(candidate)) throw compilerInternal('invalid analysis');
    const { startUs, endUs } = candidate;
    if (
      typeof startUs !== 'number' ||
      !Number.isSafeInteger(startUs) ||
      startUs < 0 ||
      typeof endUs !== 'number' ||
      !Number.isSafeInteger(endUs) ||
      endUs <= startUs
    ) {
      throw compilerInternal('invalid analysis');
    }
  }
}

function resolveTarget(input: CompileEditPlanInput): ResolvedTarget {
  const project: unknown = input.project;
  if (!isRecord(project) || !Array.isArray(project.assets) || !Array.isArray(project.sequences)) {
    throw compilerInternal('invalid project');
  }
  const assetId: unknown = input.context.assetId;
  if (typeof assetId !== 'string' || assetId.length === 0) {
    throw compilerInternal('missing asset');
  }
  const assets: readonly unknown[] = project.assets;
  const asset = assets.find(
    (candidate): candidate is Project['assets'][number] =>
      isRecord(candidate) && candidate.id === assetId,
  );
  if (asset === undefined) throw compilerInternal('missing asset');
  const assetDurationUs: unknown = asset.durationUs;
  if (
    asset.video === null ||
    asset.video === undefined ||
    !isRational(asset.video.fps) ||
    typeof assetDurationUs !== 'number' ||
    !Number.isSafeInteger(assetDurationUs) ||
    assetDurationUs <= 0
  ) {
    throw compilerInternal('missing asset video');
  }
  const optionalSequenceId: unknown = input.sequenceId;
  if (
    optionalSequenceId !== undefined &&
    (typeof optionalSequenceId !== 'string' || optionalSequenceId.length === 0)
  ) {
    throw compilerInternal('invalid sequence');
  }
  const activeSequenceId: unknown = project.activeSequenceId;
  if (typeof activeSequenceId !== 'string' || activeSequenceId.length === 0) {
    throw compilerInternal('missing active sequence');
  }
  const sequenceId = optionalSequenceId ?? activeSequenceId;
  const sequences: readonly unknown[] = project.sequences;
  const sequence = sequences.find(
    (candidate): candidate is Project['sequences'][number] =>
      isRecord(candidate) && candidate.id === sequenceId,
  );
  if (sequence === undefined || !Array.isArray(sequence.tracks) || !isRational(sequence.fps)) {
    throw compilerInternal('missing active sequence');
  }
  validateSequenceTracks(sequence);
  return {
    assetId,
    asset,
    assetDurationUs,
    assetFps: asset.video.fps,
    project: input.project,
    seqFps: sequence.fps,
    sequence,
  };
}

function validateSequenceTracks(sequence: Project['sequences'][number]): void {
  const rawTracks: readonly unknown[] = sequence.tracks;
  for (let index = 0; index < rawTracks.length; index += 1) {
    if (!(index in rawTracks)) throw compilerInternal('invalid project');
    const track: unknown = rawTracks[index];
    if (!isRecord(track)) throw compilerInternal('invalid project');
    if (track.kind !== 'video' && track.kind !== 'audio') {
      throw compilerInternal('invalid project');
    }
    if (
      typeof track.order !== 'number' ||
      !Number.isSafeInteger(track.order) ||
      track.order < 0 ||
      !Array.isArray(track.clips)
    ) {
      throw compilerInternal('invalid project');
    }
  }
}

function validateClipBasics(
  clip: unknown,
): asserts clip is Project['sequences'][number]['tracks'][number]['clips'][number] {
  if (!isRecord(clip)) throw compilerInternal('invalid project');
  if (typeof clip.id !== 'string' || clip.id.length === 0) {
    throw compilerInternal('invalid project');
  }
  if (
    typeof clip.timelineStartFrame !== 'number' ||
    !Number.isSafeInteger(clip.timelineStartFrame) ||
    clip.timelineStartFrame < 0 ||
    typeof clip.durationFrames !== 'number' ||
    !Number.isSafeInteger(clip.durationFrames) ||
    clip.durationFrames < 1 ||
    typeof clip.sourceInUs !== 'number' ||
    !Number.isSafeInteger(clip.sourceInUs) ||
    clip.sourceInUs < 0
  ) {
    throw compilerInternal('invalid project');
  }
}

function readSentenceSpans(value: unknown): readonly SentenceSpan[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value)) throw compilerInternal('invalid sentences');
  return value as readonly SentenceSpan[];
}

function resolveSentences(
  transcript: ContextTranscript,
  analysis: NonNullable<CompileEditPlanInput['context']['analysis']> | undefined,
  words: readonly ContextWord[],
): ResolvedSentences {
  const analysisSpans = analysis === undefined ? null : readSentenceSpans(analysis.sentences);
  const transcriptSpans = readSentenceSpans(
    (transcript as ContextTranscript & { readonly sentences?: unknown }).sentences,
  );
  const candidate =
    analysisSpans !== null && analysisSpans.length > 0
      ? analysisSpans
      : transcriptSpans !== null && transcriptSpans.length > 0
        ? transcriptSpans
        : segmentSentences(words);
  const records: SentenceRecord[] = [];
  const byId = new Map<string, SentenceRecord>();
  for (const [index, rawSpan] of candidate.entries()) {
    if (!isRecord(rawSpan)) throw compilerInternal('invalid sentences');
    const { id, firstWord, lastWord } = rawSpan;
    if (
      typeof id !== 'string' ||
      !/^s\d{3,5}$/u.test(id) ||
      typeof firstWord !== 'number' ||
      !Number.isSafeInteger(firstWord) ||
      firstWord < 0 ||
      typeof lastWord !== 'number' ||
      !Number.isSafeInteger(lastWord) ||
      lastWord < 0 ||
      firstWord > lastWord ||
      lastWord >= words.length
    ) {
      throw compilerInternal('invalid sentences');
    }
    if (byId.has(id)) throw compilerInternal('invalid sentences');
    const span: SentenceSpan = { firstWord, id, lastWord };
    const record: SentenceRecord = { index, span };
    records.push(record);
    byId.set(id, record);
  }
  return { byId, records, words };
}

function selectionFromIndices(
  resolved: ResolvedSentences,
  fromIndex: number,
  toIndex: number,
): ResolvedSelection {
  if (fromIndex > toIndex) throw planInvalid('inverted range');
  const fromRecord = resolved.records[fromIndex];
  const toRecord = resolved.records[toIndex];
  if (fromRecord === undefined || toRecord === undefined) {
    throw compilerInternal('invalid sentences');
  }
  const firstWord = fromRecord.span.firstWord;
  const lastWord = toRecord.span.lastWord;
  if (firstWord > lastWord) throw planInvalid('empty range');
  const first = resolved.words[firstWord];
  const last = resolved.words[lastWord];
  if (first === undefined || last === undefined || last.endUs <= first.startUs) {
    throw planInvalid('empty range');
  }
  const segmentIds: string[] = [];
  for (let index = fromIndex; index <= toIndex; index += 1) {
    const record = resolved.records[index];
    if (record === undefined) throw compilerInternal('invalid sentences');
    segmentIds.push(record.span.id);
  }
  return {
    endUs: last.endUs,
    firstWord,
    fromIndex,
    lastWord,
    segmentIds,
    startUs: first.startUs,
    toIndex,
  };
}

function resolveSelection(
  resolved: ResolvedSentences,
  from: string,
  to: string,
): ResolvedSelection {
  const fromRecord = resolved.byId.get(from);
  const toRecord = resolved.byId.get(to);
  if (fromRecord === undefined || toRecord === undefined) {
    throw planInvalid('unknown sentence');
  }
  return selectionFromIndices(resolved, fromRecord.index, toRecord.index);
}

function mergeOverlappingSelections(
  selections: readonly ResolvedSelection[],
  resolved: ResolvedSentences,
  warnings: string[],
): ResolvedSelection[] {
  const merged: ResolvedSelection[] = [];
  for (const incoming of selections) {
    let current = incoming;
    let insertIndex = -1;
    for (let index = 0; index < merged.length;) {
      const existing = merged[index];
      if (existing === undefined) break;
      const overlaps = current.startUs < existing.endUs && existing.startUs < current.endUs;
      if (!overlaps) {
        index += 1;
        continue;
      }
      if (insertIndex === -1) insertIndex = index;
      current = selectionFromIndices(
        resolved,
        Math.min(current.fromIndex, existing.fromIndex),
        Math.max(current.toIndex, existing.toIndex),
      );
      merged.splice(index, 1);
      warnings.push('Merged overlapping selected ranges.');
    }
    if (insertIndex === -1) merged.push(current);
    else merged.splice(insertIndex, 0, current);
  }
  return merged;
}

function refineBoundary(
  boundaryUs: Micros,
  allowedMinUs: Micros,
  allowedMaxUs: Micros,
  energyMap: CompileEnergyMap | undefined,
): Micros {
  const clampedBoundary = Math.min(Math.max(boundaryUs, allowedMinUs), allowedMaxUs);
  if (energyMap === undefined || energyMap.values.length === 0) return clampedBoundary;
  const scanStart = boundaryUs - SEARCH_US;
  const scanEnd = boundaryUs + SEARCH_US;
  let bestIndex = -1;
  let bestPoint = clampedBoundary;
  let bestEnergy = Number.POSITIVE_INFINITY;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let index = 0; index < energyMap.values.length; index += 1) {
    const windowStart = index * WINDOW_US;
    const windowEnd = windowStart + WINDOW_US;
    if (windowEnd <= scanStart || windowStart >= scanEnd) continue;
    const intersectionStart = Math.max(windowStart, allowedMinUs, scanStart);
    const intersectionEnd = Math.min(windowEnd, allowedMaxUs, scanEnd);
    if (intersectionStart > intersectionEnd) continue;
    const point = Math.floor((intersectionStart + intersectionEnd) / 2);
    const energy = energyMap.values[index];
    if (energy === undefined) continue;
    const distance = Math.abs(point - boundaryUs);
    if (
      energy < bestEnergy ||
      (energy === bestEnergy &&
        (distance < bestDistance || (distance === bestDistance && bestIndex === -1)))
    ) {
      bestIndex = index;
      bestPoint = point;
      bestEnergy = energy;
      bestDistance = distance;
    }
  }
  return bestIndex === -1 ? clampedBoundary : bestPoint;
}

function snapStartInBounds(
  targetUs: Micros,
  minUs: Micros,
  maxUs: Micros,
  assetFps: Rational,
): Micros {
  let snapped = snapUs(Math.max(0, targetUs), assetFps);
  if (snapped < 0) snapped = 0;
  if (snapped < minUs) {
    let frames = usToFrames(minUs, assetFps);
    if (framesToUs(frames, assetFps) < minUs) frames += 1;
    snapped = framesToUs(frames, assetFps);
  }
  if (snapped > maxUs) {
    let frames = usToFrames(maxUs, assetFps);
    while (frames > 0 && framesToUs(frames, assetFps) > maxUs) frames -= 1;
    const candidate = framesToUs(frames, assetFps);
    if (candidate >= minUs) snapped = candidate;
  }
  return snapped;
}

function durationFramesFor(
  sourceInUs: Micros,
  endUs: Micros,
  seqFps: Rational,
  assetFps: Rational,
  assetDurationUs: Micros,
): Frame | null {
  if (endUs <= sourceInUs) return null;
  let frames = Math.max(1, usToFrames(endUs - sourceInUs, seqFps));
  const maxSourceOutUs = Math.min(endUs, assetDurationUs + framesToUs(1, assetFps));
  while (frames > 1 && sourceOutUs(sourceInUs, frames, seqFps) > maxSourceOutUs) {
    frames -= 1;
  }
  return frames;
}

function buildSnappedRange(
  sourceInUs: Micros,
  endUs: Micros,
  seqFps: Rational,
  assetFps: Rational,
  assetDurationUs: Micros,
  segmentIds: readonly string[],
  mergeStartUs: Micros,
  mergeEndUs: Micros,
  transform: ClipTransform,
  canMergeLeft: boolean,
  canMergeRight: boolean,
): CutRange | null {
  const snappedIn = snapUs(Math.max(0, sourceInUs), assetFps);
  const frames = durationFramesFor(snappedIn, endUs, seqFps, assetFps, assetDurationUs);
  if (frames === null) return null;
  const out = sourceOutUs(snappedIn, frames, seqFps);
  if (out <= snappedIn) return null;
  return {
    canMergeLeft,
    canMergeRight,
    durationFrames: frames,
    mergeEndUs,
    mergeStartUs,
    segmentIds: [...segmentIds],
    sourceInUs: snappedIn,
    sourceOutUs: out,
    transform: { ...transform },
  };
}

function refineRange(
  resolved: ResolvedSentences,
  selection: ResolvedSelection,
  target: ResolvedTarget,
  energyMap: CompileEnergyMap | undefined,
): CutRange {
  const first = resolved.words[selection.firstWord];
  const last = resolved.words[selection.lastWord];
  if (first === undefined || last === undefined) throw planInvalid('empty range');
  const prevWordEndUs =
    selection.firstWord > 0 ? (resolved.words[selection.firstWord - 1]?.endUs ?? 0) : 0;
  const nextWordStartUs =
    selection.lastWord < resolved.words.length - 1
      ? (resolved.words[selection.lastWord + 1]?.startUs ?? target.assetDurationUs)
      : target.assetDurationUs;
  const refinedStartUs = refineBoundary(first.startUs, prevWordEndUs, first.startUs, energyMap);
  const refinedEndUs = refineBoundary(last.endUs, last.endUs, nextWordStartUs, energyMap);
  const paddedStartUs = Math.min(
    first.startUs,
    Math.max(prevWordEndUs, 0, refinedStartUs - HEAD_PAD_US),
  );
  const paddedEndUs = Math.max(
    last.endUs,
    Math.min(nextWordStartUs, target.assetDurationUs, refinedEndUs + TAIL_PAD_US),
  );
  const snappedIn = snapStartInBounds(paddedStartUs, prevWordEndUs, first.startUs, target.assetFps);
  const frames = durationFramesFor(
    snappedIn,
    paddedEndUs,
    target.seqFps,
    target.assetFps,
    target.assetDurationUs,
  );
  if (frames === null) throw planInvalid('empty range');
  return {
    canMergeLeft: true,
    canMergeRight: true,
    durationFrames: frames,
    mergeEndUs: selection.endUs,
    mergeStartUs: selection.startUs,
    segmentIds: [...selection.segmentIds],
    sourceInUs: snappedIn,
    sourceOutUs: sourceOutUs(snappedIn, frames, target.seqFps),
    transform: defaultTransform(),
  };
}

function findPrimaryTrack(
  sequence: Project['sequences'][number],
  kind: 'video' | 'audio',
): Project['sequences'][number]['tracks'][number] | undefined {
  let selected: Project['sequences'][number]['tracks'][number] | undefined;
  for (const track of sequence.tracks) {
    if (track.kind !== kind) continue;
    if (selected === undefined || track.order < selected.order) selected = track;
  }
  return selected;
}

function readTrackClips(
  track: Project['sequences'][number]['tracks'][number],
): Project['sequences'][number]['tracks'][number]['clips'] {
  const rawClips: readonly unknown[] = track.clips;
  for (let index = 0; index < rawClips.length; index += 1) {
    if (!(index in rawClips)) throw compilerInternal('invalid project');
    validateClipBasics(rawClips[index]);
  }
  return track.clips;
}

function validateClipTransform(
  transform: unknown,
): asserts transform is Project['sequences'][number]['tracks'][number]['clips'][number]['transform'] {
  if (transform === undefined) return;
  if (!isRecord(transform)) throw compilerInternal('invalid project');
  if (
    (transform.fit !== undefined && transform.fit !== 'cover' && transform.fit !== 'contain') ||
    (transform.scale !== undefined &&
      (typeof transform.scale !== 'number' || !Number.isFinite(transform.scale))) ||
    (transform.offsetX !== undefined &&
      (typeof transform.offsetX !== 'number' || !Number.isFinite(transform.offsetX))) ||
    (transform.offsetY !== undefined &&
      (typeof transform.offsetY !== 'number' || !Number.isFinite(transform.offsetY))) ||
    transform.fit === undefined ||
    transform.scale === undefined ||
    transform.offsetX === undefined ||
    transform.offsetY === undefined
  ) {
    throw compilerInternal('invalid project');
  }
}

function readClipSegmentIds(
  clip: Project['sequences'][number]['tracks'][number]['clips'][number],
): string[] | null {
  const rawOrigin: unknown = clip.origin;
  if (rawOrigin === undefined) return null;
  if (!isRecord(rawOrigin)) throw compilerInternal('invalid project');
  const segmentIds: unknown = rawOrigin.segmentIds;
  if (segmentIds === undefined) return null;
  if (!Array.isArray(segmentIds)) throw compilerInternal('invalid project');
  const ids: string[] = [];
  for (let index = 0; index < segmentIds.length; index += 1) {
    if (!(index in segmentIds)) throw compilerInternal('invalid project');
    const id: unknown = segmentIds[index];
    if (typeof id !== 'string' || id.length === 0) throw compilerInternal('invalid project');
    ids.push(id);
  }
  return ids.length > 0 ? ids : null;
}

function deriveClipSegmentIds(
  clip: Project['sequences'][number]['tracks'][number]['clips'][number],
  resolved: ResolvedSentences,
  seqFps: Rational,
): string[] {
  const overrideIds = readClipSegmentIds(clip);
  if (overrideIds !== null) return overrideIds;
  const clipEndUs = sourceOutUs(clip.sourceInUs, clip.durationFrames, seqFps);
  const ids: string[] = [];
  for (const record of resolved.records) {
    const first = resolved.words[record.span.firstWord];
    const last = resolved.words[record.span.lastWord];
    if (first === undefined || last === undefined) continue;
    if (first.startUs < clipEndUs && last.endUs > clip.sourceInUs) ids.push(record.span.id);
  }
  return ids;
}

function extractExistingRanges(target: ResolvedTarget, resolved: ResolvedSentences): CutRange[] {
  const track = findPrimaryTrack(target.sequence, 'video');
  if (track === undefined) return [];
  const clips = [...readTrackClips(track)].sort(
    (left, right) =>
      left.timelineStartFrame - right.timelineStartFrame || compareStrings(left.id, right.id),
  );
  const ranges: CutRange[] = [];
  for (const clip of clips) {
    validateClipTransform(clip.transform);
    const sourceOut = sourceOutUs(clip.sourceInUs, clip.durationFrames, target.seqFps);
    ranges.push({
      canMergeLeft: true,
      canMergeRight: true,
      durationFrames: clip.durationFrames,
      mergeEndUs: sourceOut,
      mergeStartUs: clip.sourceInUs,
      segmentIds: deriveClipSegmentIds(clip, resolved, target.seqFps),
      sourceInUs: clip.sourceInUs,
      sourceOutUs: sourceOut,
      transform: clip.transform === undefined ? defaultTransform() : { ...clip.transform },
    });
  }
  return ranges;
}

function existingTimelineFrames(target: ResolvedTarget): Frame {
  const track = findPrimaryTrack(target.sequence, 'video');
  if (track === undefined) return 0;
  let end = 0;
  for (const clip of readTrackClips(track)) {
    end = Math.max(end, clip.timelineStartFrame + clip.durationFrames);
  }
  return end;
}

function collectReplacementClipIds(sequence: Project['sequences'][number]): string[] {
  const ids: string[] = [];
  const seenIds = new Set<string>();
  for (const kind of ['video', 'audio'] as const) {
    const track = findPrimaryTrack(sequence, kind);
    if (track === undefined) continue;
    const clips = [...readTrackClips(track)].sort(
      (left, right) =>
        left.timelineStartFrame - right.timelineStartFrame || compareStrings(left.id, right.id),
    );
    for (const clip of clips) {
      if (seenIds.has(clip.id)) continue;
      seenIds.add(clip.id);
      ids.push(clip.id);
    }
  }
  return ids;
}

function filterSegmentIdsForSpan(
  segmentIds: readonly string[],
  startUs: Micros,
  endUs: Micros,
  resolved: ResolvedSentences,
): string[] {
  const kept: string[] = [];
  for (const id of segmentIds) {
    const record = resolved.byId.get(id);
    if (record === undefined) {
      kept.push(id);
      continue;
    }
    const first = resolved.words[record.span.firstWord];
    const last = resolved.words[record.span.lastWord];
    if (first === undefined || last === undefined) continue;
    if (first.startUs < endUs && last.endUs > startUs) kept.push(id);
  }
  return kept;
}

function mergeRemovalSpans(spans: readonly RemovalSpan[]): RemovalSpan[] {
  const sorted = [...spans].sort(
    (left, right) => left.startUs - right.startUs || left.endUs - right.endUs,
  );
  const merged: RemovalSpan[] = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && span.startUs <= last.endUs) {
      if (span.endUs > last.endUs) {
        merged[merged.length - 1] = { startUs: last.startUs, endUs: span.endUs };
      }
    } else {
      merged.push({ startUs: span.startUs, endUs: span.endUs });
    }
  }
  return merged;
}

function splitRangeByRemovals(
  range: CutRange,
  removals: readonly RemovalSpan[],
  assetFps: Rational,
  seqFps: Rational,
  assetDurationUs: Micros,
): CutRange[] {
  if (removals.length === 0) return [range];
  const sorted = mergeRemovalSpans(
    removals
      .map((span) => ({
        startUs: Math.max(span.startUs, range.sourceInUs),
        endUs: Math.min(span.endUs, range.sourceOutUs),
      }))
      .filter((span) => span.endUs > span.startUs),
  );
  if (sorted.length === 0) return [range];
  const pieces: CutRange[] = [];
  let cursor = range.sourceInUs;
  let mergeCursor = range.mergeStartUs;
  for (const removal of sorted) {
    if (removal.endUs <= cursor) continue;
    if (removal.startUs > cursor) {
      const mergeEnd = Math.min(Math.max(removal.startUs, range.mergeStartUs), range.mergeEndUs);
      const canMergeLeft = pieces.length === 0 && cursor === range.sourceInUs && range.canMergeLeft;
      const piece =
        cursor === range.sourceInUs
          ? buildFromExactStart(
              range,
              cursor,
              removal.startUs,
              mergeCursor,
              mergeEnd,
              seqFps,
              assetFps,
              assetDurationUs,
              canMergeLeft,
              false,
            )
          : buildSnappedRange(
              cursor,
              removal.startUs,
              seqFps,
              assetFps,
              assetDurationUs,
              range.segmentIds,
              mergeCursor,
              mergeEnd,
              range.transform,
              canMergeLeft,
              false,
            );
      if (piece !== null) pieces.push(piece);
    }
    cursor = Math.max(cursor, removal.endUs);
    mergeCursor = Math.min(Math.max(removal.endUs, range.mergeStartUs), range.mergeEndUs);
    if (cursor >= range.sourceOutUs) break;
  }
  if (cursor < range.sourceOutUs) {
    const piece =
      cursor === range.sourceInUs
        ? buildFromExactStart(
            range,
            cursor,
            range.sourceOutUs,
            mergeCursor,
            range.mergeEndUs,
            seqFps,
            assetFps,
            assetDurationUs,
            false,
            range.canMergeRight,
          )
        : buildSnappedRange(
            cursor,
            range.sourceOutUs,
            seqFps,
            assetFps,
            assetDurationUs,
            range.segmentIds,
            mergeCursor,
            range.mergeEndUs,
            range.transform,
            false,
            range.canMergeRight,
          );
    if (piece !== null) pieces.push(piece);
  }
  return pieces;
}

function buildFromExactStart(
  range: CutRange,
  startUs: Micros,
  endUs: Micros,
  mergeStartUs: Micros,
  mergeEndUs: Micros,
  seqFps: Rational,
  assetFps: Rational,
  assetDurationUs: Micros,
  canMergeLeft: boolean,
  canMergeRight: boolean,
): CutRange | null {
  const frames = durationFramesFor(startUs, endUs, seqFps, assetFps, assetDurationUs);
  if (frames === null) return null;
  const out = sourceOutUs(startUs, frames, seqFps);
  if (out <= startUs) return null;
  return {
    canMergeLeft,
    canMergeRight,
    durationFrames: frames,
    mergeEndUs,
    mergeStartUs,
    segmentIds: [...range.segmentIds],
    sourceInUs: startUs,
    sourceOutUs: out,
    transform: { ...range.transform },
  };
}

function applyRemoveSegments(
  ranges: readonly CutRange[],
  removals: readonly ResolvedSelection[],
  resolved: ResolvedSentences,
  assetFps: Rational,
  seqFps: Rational,
  assetDurationUs: Micros,
): CutRange[] {
  const removedIds = new Set<string>();
  const removedSpans: RemovalSpan[] = [];
  for (const removal of removals) {
    for (const id of removal.segmentIds) removedIds.add(id);
    removedSpans.push({ startUs: removal.startUs, endUs: removal.endUs });
  }
  const result: CutRange[] = [];
  for (const range of ranges) {
    if (range.segmentIds.length > 0) {
      const touched = range.segmentIds.some((id) => removedIds.has(id));
      if (!touched) {
        result.push(range);
        continue;
      }
      if (range.segmentIds.every((id) => removedIds.has(id))) continue;
      const keptIds = range.segmentIds.filter((id) => !removedIds.has(id));
      const overlappingSpans = removals
        .filter((removal) => removal.segmentIds.some((id) => range.segmentIds.includes(id)))
        .map((removal) => ({ startUs: removal.startUs, endUs: removal.endUs }));
      const pieces = splitRangeByRemovals(
        range,
        overlappingSpans,
        assetFps,
        seqFps,
        assetDurationUs,
      );
      for (const piece of pieces) {
        const ids = filterSegmentIdsForSpan(keptIds, piece.sourceInUs, piece.sourceOutUs, resolved);
        if (ids.length > 0) result.push({ ...piece, segmentIds: ids });
      }
      continue;
    }
    const overlapping = removedSpans.filter(
      (span) => span.startUs < range.sourceOutUs && span.endUs > range.sourceInUs,
    );
    if (overlapping.length === 0) {
      result.push(range);
      continue;
    }
    result.push(...splitRangeByRemovals(range, overlapping, assetFps, seqFps, assetDurationUs));
  }
  return result;
}

function insertRestored(ranges: readonly CutRange[], restored: CutRange): CutRange[] {
  const result = [...ranges];
  let index = result.findIndex((range) => restored.mergeStartUs < range.mergeStartUs);
  if (index === -1) index = result.length;
  result.splice(index, 0, restored);
  return result;
}

function applyMoveSegments(
  ranges: readonly CutRange[],
  selection: ResolvedSelection,
  before: string | null,
  resolved: ResolvedSentences,
  target: ResolvedTarget,
  energyMap: CompileEnergyMap | undefined,
): CutRange[] {
  const movedIds = new Set(selection.segmentIds);
  const moved: CutRange[] = [];
  const remaining: CutRange[] = [];
  for (const range of ranges) {
    if (range.segmentIds.length === 0) {
      const overlaps = range.sourceInUs < selection.endUs && range.sourceOutUs > selection.startUs;
      if (overlaps) moved.push(range);
      else remaining.push(range);
      continue;
    }
    const touched = range.segmentIds.some((id) => movedIds.has(id));
    if (!touched) {
      remaining.push(range);
      continue;
    }
    if (range.segmentIds.every((id) => movedIds.has(id))) {
      moved.push(range);
      continue;
    }
    const keptIds = range.segmentIds.filter((id) => !movedIds.has(id));
    const pieces = splitRangeByRemovals(
      range,
      [{ startUs: selection.startUs, endUs: selection.endUs }],
      target.assetFps,
      target.seqFps,
      target.assetDurationUs,
    );
    for (const piece of pieces) {
      const ids = filterSegmentIdsForSpan(keptIds, piece.sourceInUs, piece.sourceOutUs, resolved);
      if (ids.length > 0) remaining.push({ ...piece, segmentIds: ids });
    }
  }
  if (moved.length === 0) {
    moved.push(refineRange(resolved, selection, target, energyMap));
  }
  if (before === null) return [...remaining, ...moved];
  const beforeRecord = resolved.byId.get(before);
  if (beforeRecord === undefined) throw planInvalid('unknown sentence');
  let anchorIndex = remaining.findIndex((range) => range.segmentIds.includes(before));
  if (anchorIndex === -1) {
    const first = resolved.words[beforeRecord.span.firstWord];
    const last = resolved.words[beforeRecord.span.lastWord];
    if (first !== undefined && last !== undefined) {
      anchorIndex = remaining.findIndex(
        (range) => first.startUs < range.sourceOutUs && last.endUs > range.sourceInUs,
      );
    }
  }
  if (anchorIndex === -1) throw planInvalid('invalid move anchor');
  const result = [...remaining];
  result.splice(anchorIndex, 0, ...moved);
  return result;
}

function collectSilentRuns(
  energyMap: CompileEnergyMap | undefined,
  analysisSilences: readonly { readonly startUs: Micros; readonly endUs: Micros }[] | undefined,
  thresholdDb: number,
  assetDurationUs: Micros,
): RemovalSpan[] {
  if (energyMap !== undefined) {
    const threshold = Math.round(thresholdDb * 10);
    const runs: RemovalSpan[] = [];
    let runStartIndex = -1;
    for (let index = 0; index < energyMap.values.length; index += 1) {
      const value = energyMap.values[index];
      const silent = value !== undefined && value <= threshold;
      if (silent && runStartIndex === -1) runStartIndex = index;
      if (!silent && runStartIndex !== -1) {
        runs.push({ startUs: runStartIndex * WINDOW_US, endUs: index * WINDOW_US });
        runStartIndex = -1;
      }
    }
    if (runStartIndex !== -1) {
      runs.push({
        startUs: runStartIndex * WINDOW_US,
        endUs: energyMap.values.length * WINDOW_US,
      });
    }
    return runs
      .filter((run) => run.startUs < assetDurationUs)
      .map((run) => ({
        startUs: run.startUs,
        endUs: Math.min(run.endUs, assetDurationUs),
      }));
  }
  if (analysisSilences !== undefined && thresholdDb === DEFAULT_SILENCE.thresholdDb) {
    return analysisSilences
      .filter(
        (range) =>
          Number.isSafeInteger(range.startUs) &&
          Number.isSafeInteger(range.endUs) &&
          range.endUs > range.startUs,
      )
      .map((range) => ({
        startUs: Math.max(0, range.startUs),
        endUs: Math.min(range.endUs, assetDurationUs),
      }))
      .filter((range) => range.endUs > range.startUs);
  }
  return [];
}

function applySilenceRules(
  ranges: readonly CutRange[],
  energyMap: CompileEnergyMap | undefined,
  analysisSilences: readonly { readonly startUs: Micros; readonly endUs: Micros }[] | undefined,
  config: { readonly thresholdDb: number; readonly minMs: number; readonly keepMs: number },
  target: ResolvedTarget,
): CutRange[] {
  const silentRuns = collectSilentRuns(
    energyMap,
    analysisSilences,
    config.thresholdDb,
    target.assetDurationUs,
  );
  const minUs = config.minMs * 1000;
  const keepUs = config.keepMs * 1000;
  const keepHeadUs = Math.floor(keepUs / 2);
  const keepTailUs = keepUs - keepHeadUs;
  const result: CutRange[] = [];
  for (const range of ranges) {
    const removals: RemovalSpan[] = [];
    for (const run of silentRuns) {
      if (run.startUs <= range.sourceInUs || run.endUs >= range.sourceOutUs) continue;
      if (run.endUs - run.startUs <= minUs) continue;
      const splitStart = run.startUs + keepHeadUs;
      const splitEnd = run.endUs - keepTailUs;
      if (splitEnd > splitStart) removals.push({ startUs: splitStart, endUs: splitEnd });
    }
    if (removals.length === 0) result.push(range);
    else {
      result.push(
        ...splitRangeByRemovals(
          range,
          removals,
          target.assetFps,
          target.seqFps,
          target.assetDurationUs,
        ),
      );
    }
  }
  return result;
}

function resolveFillerLanguage(
  language: 'en' | 'hi' | undefined,
  transcript: ContextTranscript,
): 'en' | 'hi' {
  if (language !== undefined) {
    if (language !== 'en' && language !== 'hi') throw compilerInternal('invalid language');
    return language;
  }
  const rawLanguage = (transcript as ContextTranscript & { readonly language?: unknown }).language;
  if (rawLanguage === undefined) return 'en';
  if (typeof rawLanguage !== 'string') throw compilerInternal('invalid language');
  const normalized = rawLanguage.trim().toLowerCase();
  if (normalized === 'hi' || normalized.startsWith('hi-') || normalized.startsWith('hi_')) {
    return 'hi';
  }
  return 'en';
}

function applyFillerRules(
  ranges: readonly CutRange[],
  words: readonly ContextWord[],
  language: 'en' | 'hi',
  level: FillerLevel,
  target: ResolvedTarget,
): CutRange[] {
  if (level === 'off') return [...ranges];
  const analysisWords: readonly AnalysisWord[] = words;
  const matches = detectFillers(analysisWords, language, level);
  if (matches.length === 0) return [...ranges];
  const fillerWordIndices = new Set<number>();
  const removals: RemovalSpan[] = [];
  for (const match of matches) {
    for (let index = match.startWord; index <= match.endWord; index += 1) {
      fillerWordIndices.add(index);
    }
    const first = words[match.startWord];
    const last = words[match.endWord];
    if (first === undefined || last === undefined) continue;
    const prevWordEndUs = match.startWord > 0 ? (words[match.startWord - 1]?.endUs ?? 0) : 0;
    const nextWordStartUs =
      match.endWord < words.length - 1
        ? (words[match.endWord + 1]?.startUs ?? target.assetDurationUs)
        : target.assetDurationUs;
    const startUs = Math.max(prevWordEndUs, first.startUs - FILLER_GAP_TRIM_US);
    const endUs = Math.min(
      nextWordStartUs,
      target.assetDurationUs,
      last.endUs + FILLER_GAP_TRIM_US,
    );
    if (endUs > startUs) removals.push({ startUs, endUs });
  }
  if (removals.length === 0) return [...ranges];
  const keptWords = words.filter((_, index) => !fillerWordIndices.has(index));
  const result: CutRange[] = [];
  for (const range of ranges) {
    const overlapsRemoval = removals.some(
      (removal) => removal.startUs < range.sourceOutUs && removal.endUs > range.sourceInUs,
    );
    if (!overlapsRemoval) {
      result.push(range);
      continue;
    }
    const pieces = splitRangeByRemovals(
      range,
      removals,
      target.assetFps,
      target.seqFps,
      target.assetDurationUs,
    );
    for (const piece of pieces) {
      const hasKeptWord = keptWords.some(
        (word) => word.endUs > piece.sourceInUs && word.startUs < piece.sourceOutUs,
      );
      if (hasKeptWord) result.push(piece);
    }
  }
  return result;
}

function mergeRanges(
  ranges: readonly CutRange[],
  assetFps: Rational,
  seqFps: Rational,
  assetDurationUs: Micros,
): CutRange[] {
  if (ranges.length <= 1) return [...ranges];
  const result: CutRange[] = [];
  for (const incoming of ranges) {
    const previous = result[result.length - 1];
    if (previous === undefined) {
      result.push(incoming);
      continue;
    }
    if (
      !previous.canMergeRight ||
      !incoming.canMergeLeft ||
      incoming.mergeStartUs < previous.mergeEndUs
    ) {
      result.push(incoming);
      continue;
    }
    const gap = incoming.mergeStartUs - previous.mergeEndUs;
    if (gap >= MERGE_GAP_US) {
      result.push(incoming);
      continue;
    }
    const sourceInUs = previous.sourceInUs;
    const targetOutUs = Math.max(previous.sourceOutUs, incoming.sourceOutUs);
    const frames = durationFramesFor(sourceInUs, targetOutUs, seqFps, assetFps, assetDurationUs);
    if (frames === null) {
      result.push(incoming);
      continue;
    }
    const segmentIds = [...new Set([...previous.segmentIds, ...incoming.segmentIds])];
    result[result.length - 1] = {
      canMergeLeft: previous.canMergeLeft,
      canMergeRight: incoming.canMergeRight,
      durationFrames: frames,
      mergeEndUs: Math.max(previous.mergeEndUs, incoming.mergeEndUs),
      mergeStartUs: previous.mergeStartUs,
      segmentIds,
      sourceInUs,
      sourceOutUs: sourceOutUs(sourceInUs, frames, seqFps),
      transform: { ...previous.transform },
    };
  }
  return result;
}

/**
 * Compile an LLM or recipe `EditIntent` into deterministic gapless packed clips,
 * `TimelineOp[]`, stats, and warnings using `@ave/schema` time math.
 */
export function compileEditPlan(input: CompileEditPlanInput): CompileEditPlanResult {
  const rawInput: unknown = input;
  const rawIntent = isRecord(rawInput) ? rawInput.intent : undefined;
  const parsedIntentResult = EditIntent.safeParse(rawIntent);
  if (!parsedIntentResult.success) throw planInvalid('invalid intent');
  const intent = parsedIntentResult.data;
  validateInputEnvelope(input);
  validateEnergyMap(input.context.energyMap);
  validateAnalysis(input.context.analysis);
  const target = resolveTarget(input);
  const transcript = applyOverrides(input.context.transcript, target.project.transcriptOverrides);
  const resolved = resolveSentences(transcript, input.context.analysis, transcript.words);
  const energyMap = input.context.energyMap;
  const warnings: string[] = [];
  let ranges: CutRange[] = extractExistingRanges(target, resolved);
  let captions: CompileRenderOptions['captions'];
  let reframe: CompileRenderOptions['reframe'];
  let loudness: CompileRenderOptions['loudness'];
  let silenceConfig:
    { readonly thresholdDb: number; readonly minMs: number; readonly keepMs: number } | undefined;
  let fillerLevel: FillerLevel | undefined;

  for (const op of intent.ops) {
    switch (op.op) {
      case 'select_segments': {
        const selections = op.ranges.map((range) =>
          resolveSelection(resolved, range.from, range.to),
        );
        const mergedSelections = mergeOverlappingSelections(selections, resolved, warnings);
        ranges = mergedSelections.map((selection) =>
          refineRange(resolved, selection, target, energyMap),
        );
        break;
      }
      case 'remove_segments': {
        const removals = op.ranges.map((range) => resolveSelection(resolved, range.from, range.to));
        ranges = applyRemoveSegments(
          ranges,
          removals,
          resolved,
          target.assetFps,
          target.seqFps,
          target.assetDurationUs,
        );
        break;
      }
      case 'restore_segments': {
        for (const range of op.ranges) {
          const selection = resolveSelection(resolved, range.from, range.to);
          const restored = refineRange(resolved, selection, target, energyMap);
          ranges = insertRestored(ranges, restored);
        }
        break;
      }
      case 'move_segments': {
        const selection = resolveSelection(resolved, op.range.from, op.range.to);
        ranges = applyMoveSegments(ranges, selection, op.before, resolved, target, energyMap);
        break;
      }
      case 'remove_silences': {
        silenceConfig = {
          thresholdDb: op.thresholdDb,
          minMs: op.minMs,
          keepMs: op.keepMs,
        };
        break;
      }
      case 'remove_fillers': {
        fillerLevel = op.level;
        break;
      }
      case 'set_captions': {
        captions = { preset: op.preset, mode: op.mode };
        break;
      }
      case 'set_reframe': {
        reframe =
          op.offsetX === undefined ? { mode: op.mode } : { mode: op.mode, offsetX: op.offsetX };
        break;
      }
      case 'set_loudness': {
        loudness = { preset: op.preset };
        break;
      }
    }
  }

  if (silenceConfig !== undefined) {
    ranges = applySilenceRules(
      ranges,
      energyMap,
      input.context.analysis?.silences,
      silenceConfig,
      target,
    );
  }
  if (fillerLevel !== undefined && fillerLevel !== 'off') {
    const language = resolveFillerLanguage(input.context.language, transcript);
    ranges = applyFillerRules(ranges, transcript.words, language, fillerLevel, target);
  }
  ranges = mergeRanges(ranges, target.assetFps, target.seqFps, target.assetDurationUs);
  if (ranges.length === 0) throw planInvalid('empty timeline');

  const renderOptions: CompileRenderOptions = {
    ...(captions !== undefined ? { captions } : {}),
    ...(reframe !== undefined ? { reframe } : {}),
    ...(loudness !== undefined ? { loudness } : {}),
  };
  const reframeTransform: ClipTransform | undefined =
    renderOptions.reframe === undefined
      ? undefined
      : {
          fit: 'cover',
          scale: 1,
          offsetX: renderOptions.reframe.offsetX ?? 0,
          offsetY: 0,
        };

  const plannedClips: PlannedClip[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.durationFrames < 1) continue;
    const transform = reframeTransform ?? range.transform;
    plannedClips.push({
      assetId: target.assetId,
      audio: { gainDb: 0, fadeInMs: FADE_MS, fadeOutMs: FADE_MS, muted: false },
      durationFrames: range.durationFrames,
      segmentIds: [...range.segmentIds],
      sourceInUs: range.sourceInUs,
      sourceOutUs: sourceOutUs(range.sourceInUs, range.durationFrames, target.seqFps),
      timelineStartFrame: cursor,
      transform: { ...transform },
    });
    cursor += range.durationFrames;
  }
  if (plannedClips.length === 0) throw planInvalid('empty timeline');

  const ops: TimelineOp[] = [];
  const replacementIds = collectReplacementClipIds(target.sequence);
  if (replacementIds.length > 0) {
    ops.push({ op: 'delete_clips', clipIds: replacementIds, ripple: false });
  }
  const includeSequenceId = typeof input.sequenceId === 'string';
  for (const clip of plannedClips) {
    ops.push({
      op: 'insert_clip_pair',
      ...(includeSequenceId ? { sequenceId: target.sequence.id } : {}),
      assetId: clip.assetId,
      atFrame: clip.timelineStartFrame,
      sourceInUs: clip.sourceInUs,
      durationFrames: clip.durationFrames,
      ripple: false,
      transform: { ...clip.transform },
    });
  }

  const existingFrames = existingTimelineFrames(target);
  const beforeFrames =
    existingFrames > 0 ? existingFrames : usToFrames(target.assetDurationUs, target.seqFps);
  const afterFrames = plannedClips.reduce((sum, clip) => sum + clip.durationFrames, 0);
  const beforeDurationUs = framesToUs(beforeFrames, target.seqFps);
  const afterDurationUs = framesToUs(afterFrames, target.seqFps);
  const stats: CompileStats = {
    afterDurationUs,
    afterFrames,
    beforeDurationUs,
    beforeFrames,
    cuts: plannedClips.length,
    removedFrames: Math.max(0, beforeFrames - afterFrames),
  };

  if (intent.targetDurationSec !== null) {
    if (afterDurationUs > intent.targetDurationSec * 1_000_000 * 1.1) {
      const actualSec = Math.round(afterDurationUs / 1_000_000);
      warnings.push(
        `Target duration ${String(intent.targetDurationSec)}s exceeded (result ${actualSec}s).`,
      );
    }
  }

  return {
    ops,
    plannedClips,
    renderOptions,
    stats,
    warnings,
  };
}
