import {
  AveError,
  CaptionSegment as CaptionSegmentSchema,
  CaptionStyle as CaptionStyleSchema,
  framesToUs,
  type Project,
  type Rational,
} from '@ave/schema';
import { z } from 'zod';

type CaptionSegment = z.infer<typeof CaptionSegmentSchema>;
type CaptionStyle = z.infer<typeof CaptionStyleSchema>;
type Sequence = Project['sequences'][number];

const STYLE_FORMAT =
  'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, ' +
  'BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, ' +
  'BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding';
const EVENT_FORMAT =
  'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text';
const DEVANAGARI = /\p{Script=Devanagari}/u;
const BACK_COLOUR = '&H64000000';

interface AssStyleEntry {
  readonly style: CaptionStyle;
  readonly baseName: string;
  readonly devanagariName: string | undefined;
}

type AssSequence = Pick<Sequence, 'width' | 'height' | 'fps'>;

const pad2 = (value: number): string => String(value).padStart(2, '0');

function sanitizeAssText(text: string): string {
  return text
    .replace(/\r\n|\r|\n/g, '\\N')
    .replaceAll('{', '\uFF5B')
    .replaceAll('}', '\uFF5D');
}

function sanitizeField(value: string, fallback: string): string {
  const cleaned = value.replace(/[,\r\n]/g, ' ').trim();
  return cleaned === '' ? fallback : cleaned;
}

function toAssColor(hex: string): string {
  const r = hex.slice(1, 3).toUpperCase();
  const g = hex.slice(3, 5).toUpperCase();
  const b = hex.slice(5, 7).toUpperCase();
  return `&H00${b}${g}${r}`;
}

function formatAssTime(totalCs: number): string {
  const cs = Math.max(0, Math.trunc(totalCs));
  const hours = Math.floor(cs / 360_000);
  const minutes = Math.floor(cs / 6_000) % 60;
  const seconds = Math.floor(cs / 100) % 60;
  const centiseconds = cs % 100;
  return `${String(hours)}:${pad2(minutes)}:${pad2(seconds)}.${pad2(centiseconds)}`;
}

function framesToCentiseconds(frames: number, fps: Rational): number {
  return Math.max(0, Math.round(framesToUs(Math.max(0, frames), fps) / 10_000));
}

function framesToMilliseconds(frames: number, fps: Rational): number {
  return Math.max(0, Math.round(framesToUs(Math.max(0, frames), fps) / 1_000));
}

function formatSrtTime(totalMs: number): string {
  const hours = Math.floor(totalMs / 3_600_000);
  const minutes = Math.floor(totalMs / 60_000) % 60;
  const seconds = Math.floor(totalMs / 1_000) % 60;
  const milliseconds = totalMs % 1_000;
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)},${String(milliseconds).padStart(3, '0')}`;
}

function alignmentFor(position: CaptionStyle['position']): string {
  if (position === 'bottom') return '2';
  if (position === 'middle') return '5';
  return '8';
}

function styleLine(
  name: string,
  fontFamily: string,
  style: CaptionStyle,
  sequence: AssSequence,
): string {
  const fontSize = Math.max(1, Math.round((sequence.height * style.fontSizePct) / 100));
  const marginV = Math.round((sequence.height * style.marginVPct) / 100);
  const fields = [
    `Style: ${name}`,
    sanitizeField(fontFamily, 'Inter'),
    String(fontSize),
    toAssColor(style.primaryColor),
    toAssColor(style.secondaryColor),
    toAssColor(style.outlineColor),
    BACK_COLOUR,
    '-1',
    '0',
    '0',
    '0',
    '100',
    '100',
    '0',
    '0',
    '1',
    String(style.outlinePx),
    '0',
    alignmentFor(style.position),
    '60',
    '60',
    String(marginV),
    '1',
  ];
  return fields.join(',');
}

function uniqueStyleName(candidate: string, used: Set<string>): string {
  if (!used.has(candidate)) {
    used.add(candidate);
    return candidate;
  }
  for (let suffix = 2; ; suffix += 1) {
    const next = `${candidate} ${String(suffix)}`;
    if (!used.has(next)) {
      used.add(next);
      return next;
    }
  }
}

function formatKaraoke(caption: CaptionSegment, fps: Rational): string {
  if (caption.words.length === 0) return sanitizeAssText(caption.text);
  const tagged = caption.words.map((word) => {
    const durationFrames = Math.max(0, word.endFrame - word.startFrame);
    const centiseconds = Math.max(1, framesToCentiseconds(durationFrames, fps));
    return `{\\kf${String(centiseconds)}}${sanitizeAssText(word.text)}`;
  });
  const lineWordCounts = caption.text.split(/\r\n|\r|\n/).map((line) => {
    const trimmed = line.trim();
    return trimmed === '' ? 0 : trimmed.split(/\s+/).length;
  });
  const totalWords = lineWordCounts.reduce((sum, count) => sum + count, 0);
  if (totalWords !== tagged.length) return tagged.join(' ');

  const lines: string[] = [];
  let wordIndex = 0;
  for (const count of lineWordCounts) {
    if (count === 0) {
      lines.push('');
      continue;
    }
    lines.push(tagged.slice(wordIndex, wordIndex + count).join(' '));
    wordIndex += count;
  }
  return lines.join('\\N');
}

/**
 * Generate an ASS v4.00+ subtitle document from timeline-frame captions.
 *
 * PlayRes matches the sequence size, font sizes and vertical margins are
 * percentages of the sequence height, and colours are emitted as `&HAABBGGRR`.
 * Frame times use `sequence.fps` and are converted through integer microseconds
 * to centiseconds.
 * Caption text is neutralised (`{` and `}` become look-alike fullwidth braces,
 * line breaks become `\N`) so user text cannot inject override tags. Segments
 * whose text contains Devanagari use a `Noto Sans Devanagari` style variant.
 * When a style uses `highlight: 'word'`, each word is prefixed with a `\kf`
 * tag whose duration comes from that word's frame span; `PrimaryColour` is the
 * already-spoken colour and `SecondaryColour` the not-yet-spoken colour.
 *
 * @throws {AveError} `E_INTERNAL` when a caption references a style that is
 *   not present in `styles`.
 */
export function generateAss(
  captions: readonly CaptionSegment[],
  styles: readonly CaptionStyle[],
  sequence: AssSequence,
): string {
  const needsDevanagari = new Set<string>();
  for (const caption of captions) {
    if (DEVANAGARI.test(caption.text)) needsDevanagari.add(caption.styleId);
  }

  const usedNames = new Set<string>();
  const styleEntries = new Map<string, AssStyleEntry>();
  const styleLines: string[] = [];
  for (const style of styles) {
    const baseName = uniqueStyleName(sanitizeField(style.name, style.id), usedNames);
    styleLines.push(styleLine(baseName, style.fontFamily, style, sequence));
    let devanagariName: string | undefined;
    if (needsDevanagari.has(style.id)) {
      devanagariName = uniqueStyleName(`${baseName} Devanagari`, usedNames);
      styleLines.push(styleLine(devanagariName, 'Noto Sans Devanagari', style, sequence));
    }
    styleEntries.set(style.id, { style, baseName, devanagariName });
  }

  const dialogueLines: string[] = [];
  for (const caption of captions) {
    const entry = styleEntries.get(caption.styleId);
    if (entry === undefined) {
      throw new AveError('E_INTERNAL', 'Caption style is missing.', {
        reason: 'missing caption style',
      });
    }
    const style = entry.style;
    const startCs = framesToCentiseconds(caption.startFrame, sequence.fps);
    const endCs = Math.max(startCs + 1, framesToCentiseconds(caption.endFrame, sequence.fps));
    const isDevanagari = DEVANAGARI.test(caption.text);
    const eventStyle =
      isDevanagari && entry.devanagariName !== undefined ? entry.devanagariName : entry.baseName;
    const text =
      style.highlight === 'word'
        ? formatKaraoke(caption, sequence.fps)
        : sanitizeAssText(caption.text);
    dialogueLines.push(
      `Dialogue: 0,${formatAssTime(startCs)},${formatAssTime(endCs)},` +
        `${eventStyle},,0,0,0,,${text}`,
    );
  }

  const lines = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${String(sequence.width)}`,
    `PlayResY: ${String(sequence.height)}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    STYLE_FORMAT,
    ...styleLines,
    '',
    '[Events]',
    EVENT_FORMAT,
    ...dialogueLines,
  ];
  return `${lines.join('\r\n')}\r\n`;
}

/**
 * Generate a plain SubRip (SRT) document from timeline-frame captions.
 *
 * Blocks are 1-indexed, timestamps are `HH:MM:SS,mmm` derived from frame
 * positions through integer microseconds, and no word-level karaoke tags are
 * emitted. Line breaks in caption text are normalised to `\n`.
 */
export function generateSrt(captions: readonly CaptionSegment[], fps: Rational): string {
  const blocks = captions.map((caption, index) => {
    const startMs = framesToMilliseconds(caption.startFrame, fps);
    const endMs = Math.max(startMs + 1, framesToMilliseconds(caption.endFrame, fps));
    const text = caption.text.replace(/\r\n|\r/g, '\n');
    return (
      `${String(index + 1)}\n` + `${formatSrtTime(startMs)} --> ${formatSrtTime(endMs)}\n` + text
    );
  });
  return blocks.length === 0 ? '' : `${blocks.join('\n\n')}\n`;
}
