import { AveError, Id } from '@ave/schema';
import { describe, expect, it } from 'vitest';
import {
  parseOpenAiJson,
  parseTranscript,
  type ParseOpenAiJsonOptions,
  type Transcript,
} from '../src/index';

const ULID = '01JH8Z3V6K9Q2M4N5P7R8S0T1W';
const ASSET = `ast_${ULID}`;
const TRANSCRIPT_ID = `trn_${ULID}`;
const MESSAGE = 'Transcription failed (provider/local). Try another provider or model.';

const options = (overrides: Partial<ParseOpenAiJsonOptions> = {}): ParseOpenAiJsonOptions => ({
  requestedLanguage: 'en',
  assetId: ASSET,
  paramsHash: 'params hash',
  ...overrides,
});

const aveError = (action: () => unknown): AveError => {
  try {
    action();
  } catch (error) {
    if (error instanceof AveError) return error;
    throw error;
  }
  throw new Error('expected an AveError');
};

const word = (text: string, startUs: number, endUs: number): Transcript['words'][number] => ({
  id: 'w000001',
  text,
  startUs,
  endUs,
  confidence: null,
  speakerId: null,
});

describe('parseOpenAiJson', () => {
  it('parses words with word/text keys, trims text and preserves Devanagari/Hinglish', () => {
    const result = parseOpenAiJson(
      {
        language: 'hi',
        duration: 12.5,
        text: ' नमस्ते दोस्तों, hello-world! ',
        words: [
          { word: ' नमस्ते ', start: 0.1, end: 0.5, confidence: 0.9, extra: 'ignored' },
          { text: ' दोस्तों, ', start: 0.5, end: 0.9 },
          { word: ' hello-world! ', text: 'ignored', start: 1, end: 1.4, confidence: null },
        ],
        segments: [{ text: 'ignored', start: 0, end: 1 }],
        unknownTopLevel: true,
      },
      options({ requestedLanguage: 'auto' }),
    );
    expect(result.durationSec).toBe(12.5);
    expect(Id.safeParse(result.transcript.id).success).toBe(true);
    expect(result.transcript).toMatchObject({
      assetId: ASSET,
      language: 'hi',
      engine: 'openai-compatible',
      paramsHash: 'params hash',
      sentences: [],
    });
    expect(result.transcript.words).toEqual([
      {
        id: 'w000001',
        text: 'नमस्ते',
        startUs: 100_000,
        endUs: 500_000,
        confidence: 0.9,
        speakerId: null,
      },
      {
        id: 'w000002',
        text: 'दोस्तों,',
        startUs: 500_000,
        endUs: 900_000,
        confidence: null,
        speakerId: null,
      },
      {
        id: 'w000003',
        text: 'hello-world!',
        startUs: 1_000_000,
        endUs: 1_400_000,
        confidence: null,
        speakerId: null,
      },
    ]);
    expect(parseTranscript(result.transcript)).toEqual(result.transcript);
  });

  it('keeps finite confidence in [0, 1] and maps out-of-range values to null', () => {
    const result = parseOpenAiJson(
      {
        language: 'en',
        words: [
          { word: 'zero', start: 0, end: 0.1, confidence: 0 },
          { word: 'one', start: 0.1, end: 0.2, confidence: 1 },
          { word: 'half', start: 0.2, end: 0.3, confidence: 0.5 },
          { word: 'low', start: 0.3, end: 0.4, confidence: -0.1 },
          { word: 'high', start: 0.4, end: 0.5, confidence: 1.1 },
          { word: 'none', start: 0.5, end: 0.6, confidence: null },
          { word: 'omitted', start: 0.6, end: 0.7 },
        ],
      },
      options(),
    );
    expect(result.transcript.words.map((item) => item.confidence)).toEqual([
      0,
      1,
      0.5,
      null,
      null,
      null,
      null,
    ]);
  });

  it('rebases words by offsetUs rounding seconds to integer microseconds', () => {
    const result = parseOpenAiJson(
      {
        language: 'en',
        words: [
          { word: 'a', start: 0.1234567, end: 0.2345678 },
          { word: 'b', start: 0.5, end: 0.6 },
        ],
      },
      options({ offsetUs: 30_500_000 }),
    );
    expect(result.durationSec).toBeNull();
    expect(result.transcript.words).toEqual([
      word('a', 30_623_457, 30_734_568),
      { ...word('b', 31_000_000, 31_100_000), id: 'w000002' },
    ]);
  });

  it('prefers word over text, drops blank words and renumbers ids', () => {
    const result = parseOpenAiJson(
      {
        language: 'en',
        words: [
          { word: ' One ', text: 'ignored', start: 0, end: 0.1 },
          { word: '   ', text: 'ignored', start: 0.1, end: 0.2 },
          { text: ' two ', start: 0.2, end: 0.3 },
          { start: 0.3, end: 0.4 },
        ],
      },
      options(),
    );
    expect(
      result.transcript.words.map((item) => [item.id, item.text, item.startUs, item.endUs]),
    ).toEqual([
      ['w000001', 'One', 0, 100_000],
      ['w000002', 'two', 200_000, 300_000],
    ]);
  });

  it('forward-clamps zero-duration and out-of-order word times', () => {
    const result = parseOpenAiJson(
      {
        language: 'en',
        words: [
          { word: 'a', start: 0.5, end: 0.5 },
          { word: 'b', start: 0.2, end: 0.3 },
          { word: 'c', start: 0.6, end: 0.5 },
        ],
      },
      options(),
    );
    expect(result.transcript.words.map((item) => [item.text, item.startUs, item.endUs])).toEqual([
      ['a', 500_000, 500_001],
      ['b', 500_001, 500_002],
      ['c', 600_000, 600_001],
    ]);
  });

  it('falls back to segments and distributes duration by Unicode code-point length', () => {
    const result = parseOpenAiJson(
      {
        language: 'hi',
        segments: [
          { text: 'नमस्ते दोस्तों, hello', start: 1, end: 2 },
          { text: 'बात?', start: 2.5, end: 3 },
        ],
      },
      options(),
    );
    expect(result.transcript.words).toEqual([
      word('नमस्ते', 1_000_000, 1_315_789),
      { ...word('दोस्तों,', 1_315_789, 1_736_842), id: 'w000002' },
      { ...word('hello', 1_736_842, 2_000_000), id: 'w000003' },
      { ...word('बात?', 2_500_000, 3_000_000), id: 'w000004' },
    ]);
    const emoji = parseOpenAiJson(
      {
        language: 'en',
        words: [],
        segments: [{ text: '😀 hi', start: 0, end: 0.9 }],
      },
      options(),
    );
    expect(emoji.transcript.words.map((item) => [item.text, item.startUs, item.endUs])).toEqual([
      ['😀', 0, 300_000],
      ['hi', 300_000, 900_000],
    ]);
    const blankWords = parseOpenAiJson(
      {
        language: 'en',
        words: [{ word: '   ', start: 0, end: 1 }],
        segments: [{ text: ' ok ', start: 0, end: 0.5 }],
      },
      options(),
    );
    expect(blankWords.transcript.words.map((item) => item.text)).toEqual(['ok']);
  });

  it('accepts empty text with no usable words or segments as an empty transcript', () => {
    for (const input of [
      { language: 'en', text: '   \n\t', words: [], segments: [] },
      { language: 'en' },
      { language: 'en', text: '', words: [{ word: '  ', start: 0, end: 1 }] },
      { language: 'en', text: ' ', segments: [{ text: '   ', start: 0, end: 1 }] },
    ]) {
      const result = parseOpenAiJson(input, options());
      expect(result.transcript.words).toEqual([]);
      expect(result.transcript.sentences).toEqual([]);
      expect(result.durationSec).toBeNull();
      expect(parseTranscript(result.transcript)).toEqual(result.transcript);
    }
  });

  it('rejects non-empty text with no usable words or segments without leaking text', () => {
    for (const input of [
      { language: 'en', text: 'SECRET text', words: [] },
      { language: 'en', text: 'SECRET text' },
      { language: 'en', text: 'SECRET text', segments: [{ text: '  ', start: 0, end: 1 }] },
      { language: 'en', text: 'SECRET text', words: [{ word: '  ', start: 0, end: 1 }] },
    ]) {
      const error = aveError(() => parseOpenAiJson(input, options()));
      expect(error).toMatchObject({ code: 'E_ASR_FAILED', reason: 'invalid provider json' });
      expect(error.message).toBe(MESSAGE);
      expect(`${error.message}${error.reason ?? ''}`).not.toContain('SECRET');
    }
  });

  it('resolves language from the response, then a fixed request, and fails auto when missing', () => {
    const languageOf = (input: unknown, requestedLanguage: string): string =>
      parseOpenAiJson(input, options({ requestedLanguage })).transcript.language;
    expect(languageOf({ language: 'fr', text: '' }, 'en')).toBe('fr');
    expect(languageOf({ language: ' hi ', text: '' }, 'en')).toBe(' hi ');
    expect(languageOf({ language: '   ', text: '' }, 'en')).toBe('en');
    expect(languageOf({ text: '' }, 'hi')).toBe('hi');
    expect(languageOf({ language: 'en', text: '' }, 'auto')).toBe('en');
    for (const input of [{ text: '' }, { language: '  ', text: 'SECRET text' }]) {
      const error = aveError(() => parseOpenAiJson(input, options({ requestedLanguage: 'auto' })));
      expect(error).toMatchObject({ code: 'E_ASR_FAILED', reason: 'invalid provider json' });
      expect(error.message).toBe(MESSAGE);
      expect(`${error.message}${error.reason ?? ''}`).not.toContain('SECRET');
    }
  });

  it('rejects malformed, negative, NaN and Infinity values with zero raw leakage', () => {
    const invalid: unknown[] = [
      null,
      'SECRET',
      5,
      [],
      { language: 5 },
      { text: 5 },
      { duration: -1 },
      { duration: '5' },
      { duration: Number.NaN },
      { duration: Number.POSITIVE_INFINITY },
      { words: 'SECRET' },
      { words: [null] },
      { words: [{ word: 'SECRET', start: -1, end: 1 }] },
      { words: [{ word: 'SECRET', start: 0, end: -1 }] },
      { words: [{ word: 'SECRET', start: Number.NaN, end: 1 }] },
      { words: [{ word: 'SECRET', start: 0, end: Number.POSITIVE_INFINITY }] },
      { words: [{ word: 'SECRET', start: 0, end: 1, confidence: '0.5' }] },
      { words: [{ word: 'SECRET', start: 0, end: 1, confidence: Number.NaN }] },
      { words: [{ word: 'SECRET', start: 0, end: 1, confidence: Number.POSITIVE_INFINITY }] },
      { words: [{ text: 5, start: 0, end: 1 }] },
      { segments: 'SECRET' },
      { segments: [{ text: 'SECRET', start: -1, end: 1 }] },
      { segments: [{ text: 'SECRET', start: 0, end: -1 }] },
      { segments: [{ text: 'SECRET', start: Number.NaN, end: 1 }] },
      { segments: [{ text: 5, start: 0, end: 1 }] },
      { segments: [{ text: 'SECRET', start: 0, end: 1 }, null] },
      { words: [{ word: 'SECRET', start: 0, end: 1 }], segments: 'x' },
      { words: [{ word: 'SECRET', start: 0, end: 1 }], text: 5 },
    ];
    for (const input of invalid) {
      const error = aveError(() => parseOpenAiJson(input, options()));
      expect(error).toMatchObject({ code: 'E_ASR_FAILED', reason: 'invalid provider json' });
      expect(error.message).toBe(MESSAGE);
      expect(`${error.message}${error.reason ?? ''}`).not.toContain('SECRET');
    }
  });

  it('rejects unsafe timestamps and offset overflow without leaking input', () => {
    for (const input of [
      { language: 'en', words: [{ word: 'SECRET', start: 1e12, end: 1e12 }] },
      { language: 'en', words: [{ word: 'SECRET', start: 0, end: 1e12 }] },
      { language: 'en', segments: [{ text: 'SECRET', start: 1e12, end: 1e12 }] },
    ]) {
      const error = aveError(() => parseOpenAiJson(input, options()));
      expect(error).toMatchObject({ code: 'E_ASR_FAILED', reason: 'invalid provider json' });
      expect(`${error.message}${error.reason ?? ''}`).not.toContain('SECRET');
    }
    for (const offsetUs of [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      Number.MAX_SAFE_INTEGER,
    ]) {
      const error = aveError(() =>
        parseOpenAiJson(
          { language: 'en', words: [{ word: 'SECRET', start: 0.1, end: 0.2 }] },
          options({ offsetUs }),
        ),
      );
      expect(error).toMatchObject({ code: 'E_ASR_FAILED', reason: 'invalid provider json' });
      expect(`${error.message}${error.reason ?? ''}`).not.toContain('SECRET');
    }
  });

  it('uses request metadata, transcriptId, engine defaults and durationSec zero', () => {
    const explicit = parseOpenAiJson(
      { language: 'en', text: '' },
      options({ engine: 'custom-provider', transcriptId: TRANSCRIPT_ID }),
    );
    expect(explicit.transcript).toMatchObject({
      id: TRANSCRIPT_ID,
      engine: 'custom-provider',
      assetId: ASSET,
      paramsHash: 'params hash',
    });
    const generated = parseOpenAiJson({ language: 'en', duration: 0, text: '' }, options());
    expect(generated.durationSec).toBe(0);
    expect(generated.transcript.engine).toBe('openai-compatible');
    expect(generated.transcript.id.startsWith('trn_')).toBe(true);
    expect(Id.safeParse(generated.transcript.id).success).toBe(true);
  });
});
