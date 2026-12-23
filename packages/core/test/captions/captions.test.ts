import {
  CaptionStyle as CaptionStyleSchema,
  Clip as ClipSchema,
  Transcript,
  framesToUs,
  isId,
  type Project,
  type Rational,
} from '@ave/schema';
import { describe, expect, it } from 'vitest';
import {
  CAPTION_PRESETS,
  buildCaptions,
  generateAss,
  generateSrt,
  getCaptionPreset,
  validateProject,
} from '../../src/index';
import { TEST_ASSET_ID, TEST_STYLE_ID, createTestDoc, makeLinkedPair } from '../helpers/doc';

type CaptionStyle = Project['captionStyles'][number];
type Clip = Project['sequences'][number]['tracks'][number]['clips'][number];

const FPS: Rational = { num: 30, den: 1 };
const TRN_ID = 'trn_01JH8Z3V6K9Q2M4N5P7R8S0T3B';

function fixedId(prefix: string, index: number): string {
  return `${prefix}_${String(index).padStart(26, '0')}`;
}

function makeStyle(overrides: Partial<CaptionStyle> = {}): CaptionStyle {
  return CaptionStyleSchema.parse({
    id: fixedId('sty', 1),
    name: 'Clean',
    fontFamily: 'Inter',
    fontSizePct: 4.2,
    primaryColor: '#FFFFFF',
    secondaryColor: '#FFFFFF',
    outlineColor: '#000000',
    outlinePx: 3,
    position: 'bottom',
    marginVPct: 8,
    uppercase: false,
    maxLines: 2,
    maxCharsPerLine: 42,
    highlight: 'none',
    ...overrides,
  });
}

function makeClip(options: {
  readonly index: number;
  readonly assetId?: string;
  readonly timelineStartFrame?: number;
  readonly durationFrames?: number;
  readonly sourceInUs?: number;
  readonly enabled?: boolean;
}): Clip {
  return ClipSchema.parse({
    id: fixedId('clip', options.index),
    assetId: options.assetId ?? TEST_ASSET_ID,
    trackId: TEST_STYLE_ID.replace('sty_', 'trk_'),
    timelineStartFrame: options.timelineStartFrame ?? 0,
    durationFrames: options.durationFrames ?? 150,
    sourceInUs: options.sourceInUs ?? 0,
    speed: 1,
    linkGroupId: null,
    enabled: options.enabled ?? true,
    transform: { fit: 'cover', scale: 1, offsetX: 0, offsetY: 0 },
  });
}

function makeTranscript(
  words: readonly {
    readonly id: string;
    readonly text: string;
    readonly startUs: number;
    readonly endUs: number;
  }[],
) {
  return Transcript.parse({
    id: TRN_ID,
    assetId: TEST_ASSET_ID,
    language: 'en',
    engine: 'test',
    paramsHash: 'test-hash',
    words: words.map((word) => ({
      ...word,
      confidence: 0.9,
      speakerId: null,
    })),
    sentences: [],
  });
}

const englishWords = [
  { id: 'w1', text: 'Welcome', startUs: 0, endUs: 350_000 },
  { id: 'w2', text: 'to', startUs: 400_000, endUs: 600_000 },
  { id: 'w3', text: 'the', startUs: 650_000, endUs: 850_000 },
  { id: 'w4', text: 'caption', startUs: 900_000, endUs: 1_300_000 },
  { id: 'w5', text: 'builder,', startUs: 1_350_000, endUs: 1_750_000 },
  { id: 'w6', text: 'where', startUs: 1_800_000, endUs: 2_100_000 },
  { id: 'w7', text: 'every', startUs: 2_150_000, endUs: 2_450_000 },
  { id: 'w8', text: 'word', startUs: 2_500_000, endUs: 2_750_000 },
  { id: 'w9', text: 'stays', startUs: 2_800_000, endUs: 3_100_000 },
  { id: 'w10', text: 'inside', startUs: 3_150_000, endUs: 3_450_000 },
  { id: 'w11', text: 'its', startUs: 3_500_000, endUs: 3_700_000 },
  { id: 'w12', text: 'line.', startUs: 3_750_000, endUs: 4_200_000 },
] as const;

const devanagariWords = [
  { id: 'h1', text: 'नमस्ते', startUs: 0, endUs: 400_000 },
  { id: 'h2', text: 'दोस्तों,', startUs: 450_000, endUs: 900_000 },
  { id: 'h3', text: 'यह', startUs: 950_000, endUs: 1_200_000 },
  { id: 'h4', text: 'कैप्शन', startUs: 1_250_000, endUs: 1_650_000 },
  { id: 'h5', text: 'परीक्षण', startUs: 1_700_000, endUs: 2_100_000 },
  { id: 'h6', text: 'है।', startUs: 2_150_000, endUs: 2_500_000 },
] as const;

function longWords(count: number): {
  readonly id: string;
  readonly text: string;
  readonly startUs: number;
  readonly endUs: number;
}[] {
  const words: { id: string; text: string; startUs: number; endUs: number }[] = [];
  for (let index = 0; index < count; index += 1) {
    const startUs = index * 350_000;
    const suffix = index % 3 === 2 ? ',' : index % 3 === 1 ? 'x' : 'x.';
    words.push({
      id: `w${String(index + 1)}`,
      text: `word${String(index + 1).padStart(2, '0')}${suffix}`,
      startUs,
      endUs: startUs + 300_000,
    });
  }
  return words;
}

function projectWithCaptions(
  captions: Project['sequences'][number]['captions'],
  durationFrames: number,
): Project {
  const pair = makeLinkedPair({ timelineStartFrame: 0, durationFrames, sourceInUs: 0 });
  return createTestDoc({ v1Clips: [pair.video], a1Clips: [pair.audio], captions });
}

describe('buildCaptions', () => {
  it('matches the English snapshot', () => {
    const transcript = makeTranscript(englishWords);
    const clips = [makeClip({ index: 1, durationFrames: 150 })];
    const result = buildCaptions(transcript, {}, clips, makeStyle(), {
      fps: FPS,
      orientation: 'landscape',
    });

    expect(result).toMatchInlineSnapshot(`
      [
        {
          "endFrame": 132,
          "id": "cap_00000000000000000000000001",
          "startFrame": 0,
          "styleId": "sty_00000000000000000000000001",
          "text": "Welcome to the caption builder, where
      every word stays inside its line.",
          "userEdited": false,
          "words": [
            {
              "endFrame": 11,
              "startFrame": 0,
              "text": "Welcome",
            },
            {
              "endFrame": 18,
              "startFrame": 12,
              "text": "to",
            },
            {
              "endFrame": 26,
              "startFrame": 20,
              "text": "the",
            },
            {
              "endFrame": 39,
              "startFrame": 27,
              "text": "caption",
            },
            {
              "endFrame": 53,
              "startFrame": 41,
              "text": "builder,",
            },
            {
              "endFrame": 63,
              "startFrame": 54,
              "text": "where",
            },
            {
              "endFrame": 74,
              "startFrame": 65,
              "text": "every",
            },
            {
              "endFrame": 83,
              "startFrame": 75,
              "text": "word",
            },
            {
              "endFrame": 93,
              "startFrame": 84,
              "text": "stays",
            },
            {
              "endFrame": 104,
              "startFrame": 95,
              "text": "inside",
            },
            {
              "endFrame": 111,
              "startFrame": 105,
              "text": "its",
            },
            {
              "endFrame": 126,
              "startFrame": 113,
              "text": "line.",
            },
          ],
        },
      ]
    `);
  });

  it('matches the Devanagari snapshot', () => {
    const transcript = makeTranscript(devanagariWords);
    const clips = [makeClip({ index: 1, durationFrames: 150 })];
    const result = buildCaptions(transcript, {}, clips, makeStyle(), {
      fps: FPS,
      orientation: 'landscape',
    });

    expect(result).toMatchInlineSnapshot(`
      [
        {
          "endFrame": 81,
          "id": "cap_00000000000000000000000001",
          "startFrame": 0,
          "styleId": "sty_00000000000000000000000001",
          "text": "नमस्ते दोस्तों, यह कैप्शन परीक्षण है।",
          "userEdited": false,
          "words": [
            {
              "endFrame": 12,
              "startFrame": 0,
              "text": "नमस्ते",
            },
            {
              "endFrame": 27,
              "startFrame": 14,
              "text": "दोस्तों,",
            },
            {
              "endFrame": 36,
              "startFrame": 29,
              "text": "यह",
            },
            {
              "endFrame": 50,
              "startFrame": 38,
              "text": "कैप्शन",
            },
            {
              "endFrame": 63,
              "startFrame": 51,
              "text": "परीक्षण",
            },
            {
              "endFrame": 75,
              "startFrame": 65,
              "text": "है।",
            },
          ],
        },
      ]
    `);
  });

  it('drops words outside enabled clips for the transcript asset and keeps overrides', () => {
    const transcript = makeTranscript([
      { id: 'a', text: 'First', startUs: 0, endUs: 300_000 },
      { id: 'secret', text: 'Secretword', startUs: 400_000, endUs: 700_000 },
      { id: 'b', text: 'second', startUs: 800_000, endUs: 1_100_000 },
      { id: 'c', text: 'third.', startUs: 1_200_000, endUs: 1_500_000 },
    ]);
    const clips = [
      makeClip({ index: 1, timelineStartFrame: 0, durationFrames: 12, sourceInUs: 0 }),
      makeClip({ index: 2, timelineStartFrame: 12, durationFrames: 30, sourceInUs: 800_000 }),
      makeClip({
        index: 3,
        timelineStartFrame: 0,
        durationFrames: 12,
        sourceInUs: 400_000,
        enabled: false,
      }),
      makeClip({
        index: 4,
        assetId: fixedId('ast', 99),
        timelineStartFrame: 0,
        durationFrames: 150,
        sourceInUs: 0,
      }),
    ];
    const result = buildCaptions(transcript, { a: 'Howdy' }, clips, makeStyle(), {
      fps: FPS,
      orientation: 'landscape',
    });

    const text = result.map((caption) => caption.text).join('\n');
    expect(text).toContain('Howdy');
    expect(text).toContain('second');
    expect(text).toContain('third.');
    expect(text).not.toContain('Secretword');
    expect(text).not.toContain('First');

    const captions = result.flatMap((caption) => caption.words);
    expect(captions.find((word) => word.text === 'Howdy')).toMatchObject({
      startFrame: 0,
      endFrame: 9,
    });
    expect(captions.find((word) => word.text === 'second')).toMatchObject({ startFrame: 12 });
  });

  it('enforces landscape and vertical durations, line counts and character limits', () => {
    const transcript = makeTranscript(longWords(26));
    const pair = makeLinkedPair({
      timelineStartFrame: 0,
      durationFrames: 360,
      sourceInUs: 0,
    });
    const style = createTestDoc().captionStyles[0] as CaptionStyle;

    const landscape = buildCaptions(transcript, {}, [pair.video], style, {
      fps: FPS,
      orientation: 'landscape',
    });
    const vertical = buildCaptions(transcript, {}, [pair.video], style, {
      fps: FPS,
      orientation: 'vertical',
    });

    expect(landscape.length).toBeGreaterThan(1);
    expect(vertical.length).toBeGreaterThan(landscape.length);

    for (const segment of landscape) {
      const durationUs = framesToUs(segment.endFrame - segment.startFrame, FPS);
      expect(durationUs).toBeGreaterThanOrEqual(800_000);
      expect(durationUs).toBeLessThanOrEqual(5_000_000);
      const lines = segment.text.split('\n');
      expect(lines.length).toBeGreaterThanOrEqual(1);
      expect(lines.length).toBeLessThanOrEqual(2);
      for (const line of lines) expect(line.length).toBeLessThanOrEqual(42);
      for (const word of segment.words) {
        expect(word.startFrame).toBeGreaterThanOrEqual(segment.startFrame);
        expect(word.endFrame).toBeLessThanOrEqual(segment.endFrame);
        expect(segment.text).toContain(word.text);
      }
    }

    for (const segment of vertical) {
      const durationUs = framesToUs(segment.endFrame - segment.startFrame, FPS);
      expect(durationUs).toBeGreaterThanOrEqual(800_000);
      expect(durationUs).toBeLessThanOrEqual(3_500_000);
      const lines = segment.text.split('\n');
      expect(lines.length).toBeGreaterThanOrEqual(1);
      expect(lines.length).toBeLessThanOrEqual(2);
      for (const line of lines) expect(line.length).toBeLessThanOrEqual(24);
    }

    for (const captions of [landscape, vertical]) {
      const project = projectWithCaptions(captions, 360);
      expect(
        validateProject(project).filter((violation) => violation.invariant === 'I-07'),
      ).toEqual([]);
      expect(
        validateProject(project).filter((violation) => violation.severity === 'error'),
      ).toEqual([]);
    }
  });

  it('uppercases text for uppercase styles and clamps holds to the sequence end', () => {
    const transcript = makeTranscript(englishWords);
    const clips = [makeClip({ index: 1, durationFrames: 130 })];
    const result = buildCaptions(
      transcript,
      {},
      clips,
      makeStyle({ uppercase: true, maxCharsPerLine: 60 }),
      { fps: FPS, orientation: 'landscape', maxCharsPerLine: 60 },
    );

    expect(result).toHaveLength(1);
    expect(result[0]?.text).toBe(
      'WELCOME TO THE CAPTION BUILDER, WHERE EVERY WORD STAYS\nINSIDE ITS LINE.',
    );
    expect(result[0]?.endFrame).toBe(130);
    expect(result[0]?.words.every((word) => word.text === word.text.toUpperCase())).toBe(true);
  });
});

describe('caption presets', () => {
  it('provides deterministic clean and bold_shorts presets valid against CaptionStyle', () => {
    const cleanLandscape = getCaptionPreset('clean', 'landscape');
    const cleanVertical = getCaptionPreset('clean', 'vertical');
    const bold = getCaptionPreset('bold_shorts', 'landscape');
    const karaoke = getCaptionPreset('karaoke', 'vertical');

    expect(CaptionStyleSchema.safeParse(cleanLandscape).success).toBe(true);
    expect(CaptionStyleSchema.safeParse(cleanVertical).success).toBe(true);
    expect(CaptionStyleSchema.safeParse(bold).success).toBe(true);
    expect(CaptionStyleSchema.safeParse(karaoke).success).toBe(true);
    expect(isId('sty', cleanLandscape.id)).toBe(true);
    expect(isId('sty', cleanVertical.id)).toBe(true);
    expect(isId('sty', bold.id)).toBe(true);
    expect(isId('sty', karaoke.id)).toBe(true);

    expect(getCaptionPreset('clean', 'landscape')).toEqual(cleanLandscape);
    expect(cleanLandscape.fontSizePct).toBe(4.2);
    expect(cleanVertical.fontSizePct).toBe(4);
    expect(cleanLandscape.highlight).toBe('none');
    expect(cleanLandscape.uppercase).toBe(false);
    expect(cleanLandscape.position).toBe('bottom');
    expect(cleanLandscape.marginVPct).toBe(8);

    expect(bold.fontSizePct).toBe(5.5);
    expect(bold.maxCharsPerLine).toBe(22);
    expect(bold.primaryColor).toBe('#FFFFFF');
    expect(bold.outlineColor).toBe('#000000');
    expect(bold.outlinePx).toBe(6);
    expect(bold.marginVPct).toBe(22);
    expect(bold.uppercase).toBe(true);
    expect(bold.highlight).toBe('none');
    expect(bold.maxLines).toBe(2);

    expect(karaoke.highlight).toBe('word');
    expect(karaoke.primaryColor).toBe('#FFD400');
    expect(karaoke.secondaryColor).toBe('#FFFFFF');
    expect(CAPTION_PRESETS.clean.landscape).toEqual(cleanLandscape);
  });

  it('re-exports the single ASS and SRT generators from core', () => {
    expect(typeof generateAss).toBe('function');
    expect(typeof generateSrt).toBe('function');
  });
});
