import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CaptionSegment, CaptionStyle, type Project, type Rational } from '@ave/schema';
import { afterEach, describe, expect, it } from 'vitest';
import { generateAss, generateSrt, resolveFfmpegPath, runProcess } from '../src/index';

const FPS: Rational = { num: 30, den: 1 };
const FONT_PATH = path.resolve(
  import.meta.dirname,
  '../../../resources/fonts/NotoSansDevanagari-Regular.ttf',
);
const FFMPEG = resolveFfmpegPath();
const LIVE = existsSync(FFMPEG) && existsSync(FONT_PATH);
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const tempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ave ass live 测试-'));
  dirs.push(dir);
  return dir;
};

type AssSequence = Pick<Project['sequences'][number], 'width' | 'height' | 'fps'>;
type TestCaptionStyle = Project['captionStyles'][number];

const sequence = (width: number, height: number): AssSequence => ({
  width,
  height,
  fps: FPS,
});

const cleanStyle = CaptionStyle.parse({
  id: 'sty_01JH8Z3V6K9Q2M4N5P7R8S0T1Y',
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
});

const karaokeStyle = CaptionStyle.parse({
  id: 'sty_01JH8Z3V6K9Q2M4N5P7R8S0T1Z',
  name: 'Karaoke',
  fontFamily: 'Anton',
  fontSizePct: 5.5,
  primaryColor: '#FFD400',
  secondaryColor: '#FFFFFF',
  outlineColor: '#000000',
  outlinePx: 6,
  position: 'middle',
  marginVPct: 22,
  uppercase: true,
  maxLines: 2,
  maxCharsPerLine: 22,
  highlight: 'word',
});

const englishCaptions = [
  CaptionSegment.parse({
    id: 'cap_01JH8Z3V6K9Q2M4N5P7R8S0T4A',
    startFrame: 0,
    endFrame: 54,
    text: 'Hello world,\nthis is ASS.',
    words: [
      { text: 'Hello', startFrame: 0, endFrame: 9 },
      { text: 'world,', startFrame: 12, endFrame: 24 },
      { text: 'this', startFrame: 27, endFrame: 36 },
      { text: 'is', startFrame: 39, endFrame: 45 },
      { text: 'ASS.', startFrame: 48, endFrame: 54 },
    ],
    styleId: cleanStyle.id,
    userEdited: false,
  }),
  CaptionSegment.parse({
    id: 'cap_01JH8Z3V6K9Q2M4N5P7R8S0T4B',
    startFrame: 60,
    endFrame: 105,
    text: 'Second caption stays plain.',
    words: [
      { text: 'Second', startFrame: 60, endFrame: 72 },
      { text: 'caption', startFrame: 72, endFrame: 84 },
      { text: 'stays', startFrame: 84, endFrame: 96 },
      { text: 'plain.', startFrame: 96, endFrame: 105 },
    ],
    styleId: cleanStyle.id,
    userEdited: false,
  }),
];

const devanagariCaption = CaptionSegment.parse({
  id: 'cap_01JH8Z3V6K9Q2M4N5P7R8S0T4C',
  startFrame: 0,
  endFrame: 66,
  text: 'नमस्ते दोस्तों\nयह कैप्शन है।',
  words: [
    { text: 'नमस्ते', startFrame: 0, endFrame: 12 },
    { text: 'दोस्तों', startFrame: 12, endFrame: 24 },
    { text: 'यह', startFrame: 27, endFrame: 36 },
    { text: 'कैप्शन', startFrame: 36, endFrame: 48 },
    { text: 'है।', startFrame: 48, endFrame: 60 },
  ],
  styleId: karaokeStyle.id,
  userEdited: false,
});

describe('generateAss', () => {
  it('matches the English ASS snapshot', () => {
    const ass = generateAss(englishCaptions, [cleanStyle], sequence(1920, 1080));

    expect(ass.endsWith('\r\n')).toBe(true);
    expect(ass.replaceAll('\r\n', '')).not.toContain('\n');
    expect(ass).toContain('&H64000000');
    expect(ass).toMatchInlineSnapshot(`
      "[Script Info]
      ScriptType: v4.00+
      PlayResX: 1920
      PlayResY: 1080
      WrapStyle: 0
      ScaledBorderAndShadow: yes

      [V4+ Styles]
      Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
      Style: Clean,Inter,45,&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,3,0,2,60,60,86,1

      [Events]
      Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
      Dialogue: 0,0:00:00.00,0:00:01.80,Clean,,0,0,0,,Hello world,\\Nthis is ASS.
      Dialogue: 0,0:00:02.00,0:00:03.50,Clean,,0,0,0,,Second caption stays plain.
      "
    `);
  });

  it('matches the Devanagari ASS snapshot with word highlight', () => {
    const ass = generateAss([devanagariCaption], [karaokeStyle], sequence(1080, 1920));

    expect(ass).toContain('\\kf40');
    expect(ass).toContain('\\kf30');
    expect(ass).toContain('Noto Sans Devanagari');
    expect(ass).toContain('&H0000D4FF');
    expect(ass).toMatchInlineSnapshot(`
      "[Script Info]
      ScriptType: v4.00+
      PlayResX: 1080
      PlayResY: 1920
      WrapStyle: 0
      ScaledBorderAndShadow: yes

      [V4+ Styles]
      Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
      Style: Karaoke,Anton,106,&H0000D4FF,&H00FFFFFF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,6,0,5,60,60,422,1
      Style: Karaoke Devanagari,Noto Sans Devanagari,106,&H0000D4FF,&H00FFFFFF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,6,0,5,60,60,422,1

      [Events]
      Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
      Dialogue: 0,0:00:00.00,0:00:02.20,Karaoke Devanagari,,0,0,0,,{\\kf40}नमस्ते {\\kf40}दोस्तों\\N{\\kf30}यह {\\kf40}कैप्शन {\\kf40}है।
      "
    `);
  });

  it('neutralises braces and converts line breaks so text cannot inject override tags', () => {
    const caption = CaptionSegment.parse({
      id: 'cap_01JH8Z3V6K9Q2M4N5P7R8S0T4D',
      startFrame: 0,
      endFrame: 30,
      text: 'Keep {\\b1} safe\nsecond {line}',
      words: [
        { text: 'Keep', startFrame: 0, endFrame: 6 },
        { text: '{\\b1}', startFrame: 6, endFrame: 12 },
        { text: 'safe', startFrame: 12, endFrame: 18 },
        { text: 'second', startFrame: 18, endFrame: 24 },
        { text: '{line}', startFrame: 24, endFrame: 30 },
      ],
      styleId: cleanStyle.id,
      userEdited: false,
    });

    const ass = generateAss([caption], [cleanStyle], sequence(1920, 1080));

    expect(ass).toContain('Keep ｛\\b1｝ safe\\Nsecond ｛line｝');
    expect(ass).not.toContain('{\\b1}');
    expect(ass).not.toContain('{line}');
    expect(ass).not.toMatch(/\{\\[a-zA-Z]/);
  });

  it('maps vertical positions to ASS alignment and margins', () => {
    const positionedId = (index: number): string => `sty_${String(index).padStart(26, '0')}`;
    const makePositioned = (
      position: 'bottom' | 'middle' | 'top',
      index: number,
    ): TestCaptionStyle =>
      CaptionStyle.parse({
        ...cleanStyle,
        id: positionedId(index),
        position,
      });
    const styles = (['bottom', 'middle', 'top'] as const).map((position, index) =>
      makePositioned(position, index + 1),
    );
    const captions = styles.map((style, index) =>
      CaptionSegment.parse({
        id: `cap_${String(index + 1).padStart(26, '0')}`,
        startFrame: index * 30,
        endFrame: index * 30 + 30,
        text: style.position,
        words: [{ text: style.position, startFrame: index * 30, endFrame: index * 30 + 30 }],
        styleId: style.id,
        userEdited: false,
      }),
    );
    const ass = generateAss(captions, styles, sequence(1080, 1920));
    const styleLines = ass.split('\r\n').filter((line) => line.startsWith('Style: '));

    expect(styleLines).toHaveLength(3);
    expect(styleLines[0]?.split(',')[18]).toBe('2');
    expect(styleLines[1]?.split(',')[18]).toBe('5');
    expect(styleLines[2]?.split(',')[18]).toBe('8');
    expect(styleLines[0]?.split(',')[21]).toBe(String(Math.round(1920 * 0.08)));
    expect(styleLines[0]).toContain('&H64000000');
  });
});

describe('generateSrt', () => {
  it('matches the SRT snapshot without word-level tags', () => {
    const srt = generateSrt(englishCaptions, FPS);

    expect(srt).not.toContain('\\kf');
    expect(srt).not.toContain('{');
    expect(srt).toMatchInlineSnapshot(`
      "1
      00:00:00,000 --> 00:00:01,800
      Hello world,
      this is ASS.

      2
      00:00:02,000 --> 00:00:03,500
      Second caption stays plain.
      "
    `);
  });
});

describe.skipIf(!LIVE)('live FFmpeg ASS render', () => {
  it('renders one frame with generated Devanagari ASS', async () => {
    const dir = await tempDir();
    await mkdir(path.join(dir, 'fonts'));
    await copyFile(FONT_PATH, path.join(dir, 'fonts', 'NotoSansDevanagari-Regular.ttf'));
    await writeFile(
      path.join(dir, 'captions.ass'),
      generateAss([devanagariCaption], [karaokeStyle], sequence(1080, 1920)),
      'utf8',
    );

    const result = await runProcess(
      FFMPEG,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=360x640:r=30:d=1',
        '-vf',
        'subtitles=captions.ass:fontsdir=fonts',
        '-frames:v',
        '1',
        'frame.png',
      ],
      { cwd: dir },
    );

    expect(result.exitCode, result.stderrTail).toBe(0);
    const framePath = path.join(dir, 'frame.png');
    const info = await stat(framePath);
    expect(info.size).toBeGreaterThan(0);
    const header = await readFile(framePath);
    expect(header.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  }, 30_000);
});
