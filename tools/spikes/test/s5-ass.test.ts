import { describe, expect, it } from 'vitest';
import { formatAssTime } from '../src/seconds.ts';
import { buildAss, buildSubtitlesFilter, type AssEvent } from '../src/s5-ass.ts';

const ENGLISH_TEXT = '{\\kf60}THIS {\\kf60}IS {\\kf80}HIGHLIGHT {\\kf50}TEXT';
const DEVANAGARI_TEXT =
  '{\\kf40}नमस्ते {\\kf30}दोस्तों {\\kf30}क्षत्रिय {\\kf25}स्त्री {\\kf25}ज्ञान {\\kf20}ट्रक {\\kf30}प्रार्थना';
const EVENTS: AssEvent[] = [
  { startCs: 50, endCs: 300, style: 'Default', text: ENGLISH_TEXT },
  { startCs: 200, endCs: 400, style: 'Devanagari', text: DEVANAGARI_TEXT },
];

function buildExampleAss(): string {
  return buildAss({
    playResX: 1080,
    playResY: 1920,
    devanagariFontFamily: 'Noto Sans Devanagari',
    events: EVENTS,
  });
}

describe('ASS time formatting', () => {
  it('formats integer centiseconds as H:MM:SS.cc', () => {
    expect(formatAssTime(0)).toBe('0:00:00.00');
    expect(formatAssTime(50)).toBe('0:00:00.50');
    expect(formatAssTime(300)).toBe('0:00:03.00');
    expect(formatAssTime(372_345)).toBe('1:02:03.45');
    expect(formatAssTime(3_600_000)).toBe('10:00:00.00');
  });

  it('rejects negative or fractional centiseconds', () => {
    expect(() => formatAssTime(-1)).toThrow();
    expect(() => formatAssTime(1.5)).toThrow();
  });
});

describe('S5 ASS builder', () => {
  it('builds a BOM-free CRLF document with the Appendix B.6 sections and styles', () => {
    const ass = buildExampleAss();

    expect(ass.startsWith('[Script Info]\r\n')).toBe(true);
    expect(ass.charCodeAt(0)).not.toBe(0xfeff);
    expect(ass).toContain('ScriptType: v4.00+\r\n');
    expect(ass).toContain('PlayResX: 1080\r\n');
    expect(ass).toContain('PlayResY: 1920\r\n');
    expect(ass).toContain('WrapStyle: 0\r\n');
    expect(ass).toContain('ScaledBorderAndShadow: yes\r\n');
    expect(ass).toContain('[V4+ Styles]\r\n');
    expect(ass).toContain('Style: Default,DejaVu Sans,78,');
    expect(ass).toContain('Style: Devanagari,Noto Sans Devanagari,78,');
    expect(ass).toContain('[Events]\r\n');
    expect(ass.replace(/\r\n/g, '')).not.toContain('\n');
    expect(ass.endsWith('\r\n')).toBe(true);
  });

  it('emits exact centisecond dialogue timestamps in event order', () => {
    const ass = buildExampleAss();

    expect(ass).toContain(`Dialogue: 0,0:00:00.50,0:00:03.00,Default,,0,0,0,,${ENGLISH_TEXT}\r\n`);
    expect(ass).toContain(
      `Dialogue: 0,0:00:02.00,0:00:04.00,Devanagari,,0,0,0,,${DEVANAGARI_TEXT}\r\n`,
    );
    expect(ass.indexOf('THIS')).toBeLessThan(ass.indexOf('नमस्ते'));
  });

  it('contains font family names but no file paths', () => {
    const ass = buildExampleAss();
    const styleLines = ass.split('\r\n').filter((line) => line.startsWith('Style:'));

    expect(styleLines).toHaveLength(2);
    expect(ass).not.toContain('resources/fonts');
    expect(ass).not.toContain('resources\\fonts');
    expect(ass).not.toMatch(/[A-Za-z]:[\\/]/);
  });

  it('rejects invalid canvas sizes, events and font families', () => {
    expect(() =>
      buildAss({
        playResX: 0,
        playResY: 1920,
        devanagariFontFamily: 'Noto Sans Devanagari',
        events: EVENTS,
      }),
    ).toThrow();
    expect(() =>
      buildAss({
        playResX: 1080,
        playResY: 1920,
        devanagariFontFamily: 'C:\\Windows\\Fonts\\NotoSansDevanagari-Regular.ttf',
        events: EVENTS,
      }),
    ).toThrow();
    expect(() =>
      buildAss({
        playResX: 1080,
        playResY: 1920,
        devanagariFontFamily: 'Noto Sans Devanagari',
        events: [],
      }),
    ).toThrow();
    expect(() =>
      buildAss({
        playResX: 1080,
        playResY: 1920,
        devanagariFontFamily: 'Noto Sans Devanagari',
        events: [{ startCs: 200, endCs: 200, style: 'Devanagari', text: 'नमस्ते' }],
      }),
    ).toThrow();
    expect(() =>
      buildAss({
        playResX: 1080,
        playResY: 1920,
        devanagariFontFamily: 'Noto Sans Devanagari',
        events: [{ startCs: 0, endCs: 100, style: 'Devanagari', text: 'नमस्ते\r\nदोस्तों' }],
      }),
    ).toThrow();
  });
});

describe('S5 subtitles filter builder', () => {
  it('returns the exact relative filter string', () => {
    expect(buildSubtitlesFilter()).toBe('subtitles=captions.ass:fontsdir=fonts');
    expect(buildSubtitlesFilter('captions.ass', 'fonts')).toBe(
      'subtitles=captions.ass:fontsdir=fonts',
    );
  });

  it('rejects drive letters, absolute paths, backslashes and parent traversal', () => {
    expect(() => buildSubtitlesFilter('C:\\temp\\captions.ass', 'fonts')).toThrow();
    expect(() => buildSubtitlesFilter('C:/temp/captions.ass', 'fonts')).toThrow();
    expect(() => buildSubtitlesFilter('/tmp/captions.ass', 'fonts')).toThrow();
    expect(() => buildSubtitlesFilter('..\\captions.ass', 'fonts')).toThrow();
    expect(() => buildSubtitlesFilter('../captions.ass', 'fonts')).toThrow();
    expect(() => buildSubtitlesFilter('captions.ass', 'fonts\\devanagari')).toThrow();
    expect(() => buildSubtitlesFilter('captions.ass', '../fonts')).toThrow();
    expect(() => buildSubtitlesFilter('', 'fonts')).toThrow();
  });
});
