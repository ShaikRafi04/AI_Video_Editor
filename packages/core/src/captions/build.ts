import { applyOverrides, hasSentenceTerminalPunctuation } from '@ave/ai';
import { framesToUs, sourceOutUs, usToFrames, type Project, type Rational } from '@ave/schema';
import type { CaptionOrientation } from './presets.js';

type CaptionStyle = Project['captionStyles'][number];
type CaptionSegment = Project['sequences'][number]['captions'][number];
type CaptionWord = CaptionSegment['words'][number];
type Clip = Project['sequences'][number]['tracks'][number]['clips'][number];

/** Minimal transcript word accepted by {@link buildCaptions}. */
export interface CaptionTranscriptWord {
  readonly id: string;
  readonly text: string;
  readonly startUs: number;
  readonly endUs: number;
}

/** Minimal transcript accepted by {@link buildCaptions}. */
export interface CaptionTranscript {
  readonly assetId: string;
  readonly words: readonly CaptionTranscriptWord[];
}

/** Timeline and layout rules for {@link buildCaptions}. */
export interface CaptionBuildRules {
  readonly fps: Rational;
  readonly orientation: CaptionOrientation;
  /** Overrides the Appendix D.1 max-lines default (capped by `style.maxLines`). */
  readonly maxLines?: number;
  /** Overrides the orientation char-per-line default (capped by `style.maxCharsPerLine`). */
  readonly maxCharsPerLine?: number;
  /** Minimum segment duration in integer microseconds; defaults to 800 ms. */
  readonly minDurationUs?: number;
  /** Maximum segment duration in integer microseconds; defaults to 5 s / 3.5 s. */
  readonly maxDurationUs?: number;
  /** Frames held after the last word; defaults to 6. */
  readonly holdFrames?: number;
  /** Pause threshold in integer microseconds; defaults to 300 ms. */
  readonly pauseBreakUs?: number;
}

interface ActiveClip {
  readonly clip: Clip;
  readonly sourceInUs: number;
  readonly sourceOutUs: number;
  readonly order: number;
}

interface TimelineWord {
  readonly text: string;
  readonly startFrame: number;
  readonly endFrame: number;
  readonly order: number;
}

interface WrappedLine {
  readonly text: string;
  readonly wordCount: number;
}

const ORIENTATION_DEFAULTS: Readonly<
  Record<
    CaptionOrientation,
    { readonly maxLines: number; readonly maxCharsPerLine: number; readonly maxDurationUs: number }
  >
> = {
  landscape: { maxLines: 2, maxCharsPerLine: 42, maxDurationUs: 5_000_000 },
  vertical: { maxLines: 2, maxCharsPerLine: 24, maxDurationUs: 3_500_000 },
};

const DEFAULT_MIN_DURATION_US = 800_000;
const DEFAULT_HOLD_FRAMES = 6;
const DEFAULT_PAUSE_BREAK_US = 300_000;
const COMMA_PUNCTUATION = new Set([',', ';', ':', '\u060C']);
const TRAILING_CLOSERS = new Set(['"', "'", '\u201D', '\u2019', ')', ']', '}']);

const padId = (prefix: string, index: number): string =>
  `${prefix}_${String(index).padStart(26, '0')}`;

function clampFramesForMinDuration(minUs: number, fps: Rational): number {
  let frames = Math.max(1, usToFrames(minUs, fps));
  while (frames > 1 && framesToUs(frames - 1, fps) >= minUs) frames -= 1;
  while (framesToUs(frames, fps) < minUs) frames += 1;
  return frames;
}

function clampFramesForMaxDuration(maxUs: number, fps: Rational): number {
  let frames = Math.max(1, usToFrames(maxUs, fps));
  while (frames > 1 && framesToUs(frames, fps) > maxUs) frames -= 1;
  while (framesToUs(frames + 1, fps) <= maxUs) frames += 1;
  return frames;
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function mapWordsThroughClips(
  words: readonly CaptionTranscriptWord[],
  activeClips: readonly ActiveClip[],
  fps: Rational,
  uppercase: boolean,
): TimelineWord[] {
  const mapped: TimelineWord[] = [];
  let order = 0;
  for (const word of words) {
    if (word.endUs <= word.startUs) continue;
    const midpointUs = word.startUs + Math.floor((word.endUs - word.startUs) / 2);
    const clip = activeClips.find(
      (candidate) => midpointUs >= candidate.sourceInUs && midpointUs < candidate.sourceOutUs,
    );
    if (clip === undefined) continue;
    const intersectionStartUs = Math.max(word.startUs, clip.sourceInUs);
    const intersectionEndUs = Math.min(word.endUs, clip.sourceOutUs);
    if (intersectionEndUs <= intersectionStartUs) continue;
    const clipStart = clip.clip.timelineStartFrame;
    const clipEnd = clipStart + clip.clip.durationFrames;
    const startFrame = Math.min(
      Math.max(clipStart + usToFrames(intersectionStartUs - clip.sourceInUs, fps), clipStart),
      clipEnd,
    );
    const endFrame = Math.min(
      Math.max(clipStart + usToFrames(intersectionEndUs - clip.sourceInUs, fps), clipStart),
      clipEnd,
    );
    if (endFrame <= startFrame) continue;
    mapped.push({
      text: uppercase ? word.text.toUpperCase() : word.text,
      startFrame,
      endFrame,
      order,
    });
    order += 1;
  }

  mapped.sort(
    (left, right) =>
      left.startFrame - right.startFrame ||
      left.endFrame - right.endFrame ||
      left.order - right.order,
  );

  const nonOverlapping: TimelineWord[] = [];
  for (const word of mapped) {
    const previous = nonOverlapping.at(-1);
    if (previous !== undefined && word.startFrame < previous.endFrame) {
      const startFrame = previous.endFrame;
      if (word.endFrame < startFrame) continue;
      nonOverlapping.push({ ...word, startFrame });
    } else {
      nonOverlapping.push(word);
    }
  }
  return nonOverlapping;
}

function wrapWords(
  words: readonly TimelineWord[],
  startIndex: number,
  endIndex: number,
  maxCharsPerLine: number,
): WrappedLine[] {
  const lines: WrappedLine[] = [];
  let currentText = '';
  let currentCount = 0;

  const pushCurrent = (): void => {
    if (currentCount > 0) {
      lines.push({ text: currentText, wordCount: currentCount });
      currentText = '';
      currentCount = 0;
    }
  };

  for (let index = startIndex; index < endIndex; index += 1) {
    const word = words[index];
    if (word === undefined) continue;
    if (currentCount === 0) {
      currentText = word.text;
      currentCount = 1;
    } else if (currentText.length + 1 + word.text.length <= maxCharsPerLine) {
      currentText = `${currentText} ${word.text}`;
      currentCount += 1;
    } else {
      pushCurrent();
      currentText = word.text;
      currentCount = 1;
    }
  }
  pushCurrent();
  return lines;
}

function linesFit(
  words: readonly TimelineWord[],
  startIndex: number,
  endIndex: number,
  maxCharsPerLine: number,
  maxLines: number,
): boolean {
  const lines = wrapWords(words, startIndex, endIndex, maxCharsPerLine);
  if (lines.length > maxLines) return false;
  return lines.every((line) => line.text.length <= maxCharsPerLine || line.wordCount === 1);
}

function endsWithComma(text: string): boolean {
  let end = text.length;
  while (end > 0) {
    const char = text[end - 1];
    if (char === undefined) return false;
    if (char.trim() === '' || TRAILING_CLOSERS.has(char)) {
      end -= 1;
      continue;
    }
    return COMMA_PUNCTUATION.has(char);
  }
  return false;
}

function hasPauseAfter(
  words: readonly TimelineWord[],
  index: number,
  fps: Rational,
  pauseBreakUs: number,
): boolean {
  const current = words[index];
  const next = words[index + 1];
  if (current === undefined || next === undefined) return false;
  const gapFrames = next.startFrame - current.endFrame;
  return gapFrames > 0 && framesToUs(gapFrames, fps) > pauseBreakUs;
}

function chooseBreakIndex(
  words: readonly TimelineWord[],
  cursor: number,
  lastFitting: number,
  startFrame: number,
  minDurationFrames: number,
  fps: Rational,
  pauseBreakUs: number,
): number {
  if (lastFitting >= words.length - 1) return lastFitting;

  let preferred = -1;
  for (let index = cursor; index <= lastFitting; index += 1) {
    const word = words[index];
    if (word !== undefined && hasSentenceTerminalPunctuation(word.text)) preferred = index;
  }
  if (preferred === -1) {
    for (let index = cursor; index <= lastFitting; index += 1) {
      if (hasPauseAfter(words, index, fps, pauseBreakUs)) preferred = index;
    }
  }
  if (preferred === -1) {
    for (let index = cursor; index <= lastFitting; index += 1) {
      const word = words[index];
      if (word !== undefined && endsWithComma(word.text)) preferred = index;
    }
  }

  let breakIndex = preferred === -1 ? lastFitting : preferred;
  if (breakIndex < lastFitting) {
    while (breakIndex < lastFitting) {
      const nextWord = words[breakIndex + 1];
      if (nextWord === undefined || nextWord.startFrame - startFrame >= minDurationFrames) {
        break;
      }
      breakIndex += 1;
    }
  }
  return breakIndex;
}

/**
 * Build derived caption segments from a transcript, overrides and timeline clips.
 *
 * Words receive display-text overrides without changing timing, then each word
 * is mapped from source microseconds to timeline frames through enabled clips
 * of `transcript.assetId` in timeline order (words in removed ranges disappear).
 * Words are grouped using Appendix D.1 defaults for the chosen orientation:
 * at most 2 lines, 42/24 characters per line (landscape/vertical), 0.8–5 s
 * (landscape) or 0.8–3.5 s (vertical) segments, preferred breaks at sentence
 * ends, pauses over 300 ms, commas, then word boundaries, and a 6-frame hold
 * after the last word. Breaks never split a word. Each segment's end is clamped
 * to the next segment start and the active-sequence end so the returned
 * segments satisfy validateProject I-07 ordering and non-overlap.
 */
export function buildCaptions(
  transcript: CaptionTranscript,
  overrides: Readonly<Record<string, string>>,
  clips: readonly Clip[],
  style: CaptionStyle,
  rules: CaptionBuildRules,
): CaptionSegment[] {
  const orientationDefaults = ORIENTATION_DEFAULTS[rules.orientation];
  const maxLines = Math.max(
    1,
    Math.min(rules.maxLines ?? orientationDefaults.maxLines, style.maxLines),
  );
  const maxCharsPerLine = Math.max(
    1,
    Math.min(rules.maxCharsPerLine ?? orientationDefaults.maxCharsPerLine, style.maxCharsPerLine),
  );
  const minDurationUs = rules.minDurationUs ?? DEFAULT_MIN_DURATION_US;
  const maxDurationUs = rules.maxDurationUs ?? orientationDefaults.maxDurationUs;
  const holdFrames = Math.max(0, rules.holdFrames ?? DEFAULT_HOLD_FRAMES);
  const pauseBreakUs = rules.pauseBreakUs ?? DEFAULT_PAUSE_BREAK_US;
  const minDurationFrames = clampFramesForMinDuration(minDurationUs, rules.fps);
  const maxDurationFrames = Math.max(
    minDurationFrames,
    clampFramesForMaxDuration(maxDurationUs, rules.fps),
  );

  const activeClips: ActiveClip[] = clips
    .map((clip, order) => ({ clip, order }))
    .filter(({ clip }) => clip.enabled && clip.assetId === transcript.assetId)
    .map(({ clip, order }) => ({
      clip,
      sourceInUs: clip.sourceInUs,
      sourceOutUs: sourceOutUs(clip.sourceInUs, clip.durationFrames, rules.fps),
      order,
    }))
    .sort(
      (left, right) =>
        left.clip.timelineStartFrame - right.clip.timelineStartFrame ||
        left.sourceInUs - right.sourceInUs ||
        compareStrings(left.clip.id, right.clip.id) ||
        left.order - right.order,
    );

  if (activeClips.length === 0) return [];

  let sequenceEndFrame = 0;
  for (const active of activeClips) {
    sequenceEndFrame = Math.max(
      sequenceEndFrame,
      active.clip.timelineStartFrame + active.clip.durationFrames,
    );
  }

  const withOverrides = applyOverrides(transcript, overrides);
  const timelineWords = mapWordsThroughClips(
    withOverrides.words,
    activeClips,
    rules.fps,
    style.uppercase,
  );
  if (timelineWords.length === 0) return [];

  const segments: CaptionSegment[] = [];
  let cursor = 0;
  let segmentIndex = 1;
  while (cursor < timelineWords.length) {
    const startWord = timelineWords[cursor];
    if (startWord === undefined) break;
    const startFrame = startWord.startFrame;
    let lastFitting = cursor;
    for (let end = cursor + 1; end <= timelineWords.length; end += 1) {
      const lastWord = timelineWords[end - 1];
      if (lastWord === undefined) break;
      const durationFrames = lastWord.endFrame - startFrame;
      const fitsText = linesFit(timelineWords, cursor, end, maxCharsPerLine, maxLines);
      const exceedsDuration = end > cursor + 1 && durationFrames > maxDurationFrames;
      if (!fitsText || exceedsDuration) break;
      lastFitting = end - 1;
    }

    const breakIndex = chooseBreakIndex(
      timelineWords,
      cursor,
      lastFitting,
      startFrame,
      minDurationFrames,
      rules.fps,
      pauseBreakUs,
    );
    const lastWord = timelineWords[breakIndex];
    if (lastWord === undefined) break;
    const nextWord = timelineWords[breakIndex + 1];
    const nextStartFrame = nextWord?.startFrame ?? sequenceEndFrame;
    const capEndFrame = Math.min(startFrame + maxDurationFrames, nextStartFrame, sequenceEndFrame);
    const minEndFrame = Math.max(lastWord.endFrame, startFrame + 1);
    const desiredEndFrame = Math.max(
      lastWord.endFrame + holdFrames,
      startFrame + minDurationFrames,
    );
    const endFrame = Math.max(
      Math.min(Math.max(desiredEndFrame, minEndFrame), capEndFrame),
      minEndFrame,
    );

    const lines = wrapWords(timelineWords, cursor, breakIndex + 1, maxCharsPerLine).map(
      (line) => line.text,
    );
    const words: CaptionWord[] = [];
    for (let index = cursor; index <= breakIndex; index += 1) {
      const word = timelineWords[index];
      if (word === undefined) continue;
      words.push({
        text: word.text,
        startFrame: word.startFrame,
        endFrame: word.endFrame,
      });
    }
    segments.push({
      id: padId('cap', segmentIndex),
      startFrame,
      endFrame,
      text: lines.join('\n'),
      words,
      styleId: style.id,
      userEdited: false,
    });
    cursor = breakIndex + 1;
    segmentIndex += 1;
  }
  return segments;
}
