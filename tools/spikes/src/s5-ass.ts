import { formatAssTime } from './seconds.ts';

export type AssStyleName = 'Default' | 'Devanagari';

export interface AssEvent {
  startCs: number;
  endCs: number;
  style: AssStyleName;
  text: string;
}

export interface BuildAssInput {
  playResX: number;
  playResY: number;
  devanagariFontFamily: string;
  events: readonly AssEvent[];
}

const STYLE_FORMAT =
  'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, ' +
  'BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, ' +
  'BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding';
const EVENT_FORMAT =
  'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text';
const STYLE_TAIL =
  '78,&H00FFFFFF,&H0000FFFF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,6,0,2,60,60,420,1';

const SIMPLE_RELATIVE_NAME = /^[^\\/:*?"<>|\r\n]+$/;

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
}

function assertFontFamily(family: string): void {
  if (family.length === 0 || family.trim() !== family) {
    throw new Error('devanagariFontFamily must be a non-empty font family name');
  }
  if (/[,\\/:\r\n]/.test(family)) {
    throw new Error('devanagariFontFamily must be a family name, not a file path');
  }
}

function assertEvent(event: AssEvent): void {
  if (!Number.isInteger(event.startCs) || event.startCs < 0) {
    throw new Error('event startCs must be a non-negative integer');
  }
  if (!Number.isInteger(event.endCs) || event.endCs <= event.startCs) {
    throw new Error('event endCs must be an integer greater than startCs');
  }
  if (event.text.length === 0 || /[\r\n]/.test(event.text)) {
    throw new Error('event text must be a single non-empty line');
  }
}

function styleLine(name: AssStyleName, fontName: string): string {
  return `Style: ${name},${fontName},${STYLE_TAIL}`;
}

/**
 * Build the S5 ASS document with Appendix B.6 styling.
 * Timestamps are integer centiseconds and every line is CRLF-terminated.
 */
export function buildAss(input: BuildAssInput): string {
  assertPositiveInteger(input.playResX, 'playResX');
  assertPositiveInteger(input.playResY, 'playResY');
  assertFontFamily(input.devanagariFontFamily);
  if (input.events.length === 0) {
    throw new Error('at least one ASS event is required');
  }
  for (const event of input.events) {
    assertEvent(event);
  }

  const lines = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${input.playResX}`,
    `PlayResY: ${input.playResY}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    STYLE_FORMAT,
    styleLine('Default', 'DejaVu Sans'),
    styleLine('Devanagari', input.devanagariFontFamily),
    '',
    '[Events]',
    EVENT_FORMAT,
    ...input.events.map(
      (event) =>
        `Dialogue: 0,${formatAssTime(event.startCs)},${formatAssTime(event.endCs)},` +
        `${event.style},,0,0,0,,${event.text}`,
    ),
  ];

  return `${lines.join('\r\n')}\r\n`;
}

function assertRelativeName(value: string, label: string): void {
  if (!SIMPLE_RELATIVE_NAME.test(value) || value.includes('..')) {
    throw new Error(`${label} must be a strictly relative name, not a path`);
  }
}

/**
 * Build the libass filter with relative names only.
 * Windows drive letters and any separator break FFmpeg filter syntax.
 */
export function buildSubtitlesFilter(captionsFile = 'captions.ass', fontsDir = 'fonts'): string {
  assertRelativeName(captionsFile, 'captions file');
  assertRelativeName(fontsDir, 'fonts directory');
  const filter = `subtitles=${captionsFile}:fontsdir=${fontsDir}`;
  const hasDriveLetter = [captionsFile, fontsDir].some((value) => /^[A-Za-z]:/.test(value));
  if (hasDriveLetter || filter.includes('\\') || filter.includes('/')) {
    throw new Error('subtitles filter must contain no drive letters or path separators');
  }
  return filter;
}
