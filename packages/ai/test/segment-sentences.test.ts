import { AveError } from '@ave/schema';
import { describe, expect, it } from 'vitest';
import {
  hasSentenceTerminalPunctuation,
  normalizeToken,
  segmentSentences,
  type AnalysisWord,
  type SegmentSentencesOptions,
} from '../src/index';

const w = (text: string, startUs: number, endUs: number): AnalysisWord => ({
  text,
  startUs,
  endUs,
});

const sequence = (
  texts: readonly string[],
  options: { startUs?: number; durationUs?: number; gapUs?: number } = {},
): AnalysisWord[] => {
  const durationUs = options.durationUs ?? 100_000;
  const gapUs = options.gapUs ?? 0;
  let cursor = options.startUs ?? 0;
  return texts.map((text) => {
    const startUs = cursor;
    const endUs = startUs + durationUs;
    cursor = endUs + gapUs;
    return w(text, startUs, endUs);
  });
};

const asWords = (value: unknown): readonly AnalysisWord[] => value as readonly AnalysisWord[];
const asOptions = (value: unknown): SegmentSentencesOptions => value as SegmentSentencesOptions;

const captureError = (run: () => unknown): AveError => {
  try {
    run();
  } catch (error) {
    if (error instanceof AveError) return error;
    throw error;
  }
  throw new Error('Expected segmentSentences to throw');
};

const expectError = (
  run: () => unknown,
  reason: string,
  leaked: readonly string[] = [],
): AveError => {
  const error = captureError(run);
  expect(error.code).toBe('E_INTERNAL');
  expect(error.reason).toBe(reason);
  for (const text of leaked) {
    expect(error.message).not.toContain(text);
    expect(String(error.reason)).not.toContain(text);
  }
  return error;
};

describe('text normalization helpers', () => {
  it('normalizes tokens with NFC, lowercase and outer punctuation stripping', () => {
    expect(normalizeToken('  "Um,"  ')).toBe('um');
    expect(normalizeToken('«HMM!»')).toBe('hmm');
    expect(normalizeToken('uh-uh')).toBe('uh-uh');
    expect(normalizeToken('"don\'t".')).toBe("don't");
    expect(normalizeToken('...')).toBe('');
    expect(normalizeToken('  ')).toBe('');
  });

  it('preserves Devanagari matras, anusvara and NFC composition', () => {
    expect(normalizeToken('  "अं," ')).toBe('अं');
    expect(normalizeToken('उम्म!')).toBe('उम्म');
    expect(normalizeToken('हम्म।')).toBe('हम्म');
    expect(normalizeToken('\u0928\u093C')).toBe('\u0929');
  });

  it('detects terminal punctuation after trailing whitespace and closing quotes/brackets', () => {
    const terminal = [
      'hello.',
      'why?',
      'stop!',
      'है।',
      'है॥',
      ' "hello." ',
      '(why?)',
      'ठीक है।”',
      '“stop.”',
      'done.’',
      '[ok!]',
      '{ok.}',
      '«oui?»',
    ];
    for (const text of terminal) expect(hasSentenceTerminalPunctuation(text), text).toBe(true);
    const notTerminal = ['', '   ', 'hello', 'wait…', 'hello,', 'hello.”…', '"', 'hello.…'];
    for (const text of notTerminal) expect(hasSentenceTerminalPunctuation(text), text).toBe(false);
  });
});

describe('segmentSentences validation', () => {
  const leaked = ['secret', '12345', 'C:\\secret\\private'];

  const badWords: ReadonlyArray<readonly [string, unknown]> = [
    ['non-array', 'secret-words'],
    ['null words', null],
    ['null element', [null]],
    ['array element', [[]]],
    ['primitive element', ['secret-text']],
    ['missing text', [{ startUs: 0, endUs: 10 }]],
    ['non-string text', [{ text: 12345, startUs: 0, endUs: 10 }]],
    ['empty text', [w('', 0, 10)]],
    ['whitespace text', [w('  \t\n', 0, 10)]],
    ['negative start', [w('ok', -1, 10)]],
    ['float start', [w('ok', 1.5, 10)]],
    ['NaN start', [w('ok', Number.NaN, 10)]],
    ['Infinite end', [w('ok', 0, Number.POSITIVE_INFINITY)]],
    ['unsafe end', [w('ok', 0, Number.MAX_SAFE_INTEGER + 1)]],
    ['equal bounds', [w('ok', 10, 10)]],
    ['reversed bounds', [w('ok', 10, 5)]],
    ['overlapping words', [w('a', 0, 100), w('b', 99, 200)]],
    ['decreasing words', [w('a', 100, 200), w('b', 50, 80)]],
  ];

  it('rejects malformed words with fixed E_INTERNAL and no leaks', () => {
    for (const [label, value] of badWords) {
      const error = expectError(() => segmentSentences(asWords(value)), 'invalid words', leaked);
      expect(error.message, label).toBe('Invalid transcript words');
    }
    const sparse = new Array<AnalysisWord>(2);
    sparse[0] = w('ok', 0, 100);
    expectError(() => segmentSentences(sparse), 'invalid words');
    expectError(
      () => segmentSentences([w('C:\\secret\\private', 500, 400)]),
      'invalid words',
      leaked,
    );
  });

  it('rejects malformed options with fixed E_INTERNAL and no leaks', () => {
    const words = [w('hello', 0, 100)];
    const badOptions: ReadonlyArray<readonly [string, unknown]> = [
      ['null options', null],
      ['array options', []],
      ['string options', 'secret-options'],
      ['number options', 42],
      ['negative pauseMs', { pauseMs: -1 }],
      ['float pauseMs', { pauseMs: 1.5 }],
      ['NaN pauseMs', { pauseMs: Number.NaN }],
      ['Infinity pauseMs', { pauseMs: Number.POSITIVE_INFINITY }],
      ['string pauseMs', { pauseMs: '700' }],
      ['null pauseMs', { pauseMs: null }],
      ['unsafe pauseMs', { pauseMs: Number.MAX_SAFE_INTEGER + 1 }],
      ['zero maxWords', { maxWords: 0 }],
      ['negative maxWords', { maxWords: -1 }],
      ['float maxWords', { maxWords: 1.5 }],
      ['NaN maxWords', { maxWords: Number.NaN }],
      ['string maxWords', { maxWords: '30' }],
      ['null maxWords', { maxWords: null }],
      ['unsafe maxWords', { maxWords: Number.MAX_SAFE_INTEGER + 1 }],
    ];
    for (const [label, value] of badOptions) {
      const error = expectError(
        () => segmentSentences(words, asOptions(value)),
        'invalid sentence options',
        leaked,
      );
      expect(error.message, label).toBe('Invalid sentence options');
    }
  });

  it('validates words before options and options before returning [] for empty words', () => {
    expectError(() => segmentSentences(asWords(null), asOptions(null)), 'invalid words');
    expectError(() => segmentSentences([], asOptions({ maxWords: 0 })), 'invalid sentence options');
  });
});

describe('segmentSentences detection', () => {
  it('returns [] for empty words and one span for a single word', () => {
    expect(segmentSentences([])).toEqual([]);
    const result = segmentSentences([w('hello', 0, 100)]);
    expect(result).toEqual([{ firstWord: 0, id: 's001', lastWord: 0 }]);
    expect(Object.keys(result[0] ?? {})).toEqual(['firstWord', 'id', 'lastWord']);
  });

  it('splits after . ? ! । ॥ including trailing closing quotes and brackets', () => {
    const words = sequence(['"hello."', '(why?)', 'stop!', 'ठीक है।”', 'पाँच॥', 'six']);
    expect(segmentSentences(words)).toEqual([
      { firstWord: 0, id: 's001', lastWord: 0 },
      { firstWord: 1, id: 's002', lastWord: 1 },
      { firstWord: 2, id: 's003', lastWord: 2 },
      { firstWord: 3, id: 's004', lastWord: 3 },
      { firstWord: 4, id: 's005', lastWord: 4 },
      { firstWord: 5, id: 's006', lastWord: 5 },
    ]);
  });

  it('does not split on ellipsis or trailing punctuation on the final word', () => {
    expect(segmentSentences(sequence(['wait…', 'then']))).toEqual([
      { firstWord: 0, id: 's001', lastWord: 1 },
    ]);
    expect(segmentSentences(sequence(['done.']))).toEqual([
      { firstWord: 0, id: 's001', lastWord: 0 },
    ]);
    expect(segmentSentences(sequence(['hello', 'world.']))).toEqual([
      { firstWord: 0, id: 's001', lastWord: 1 },
    ]);
  });

  it('handles punctuation-only tokens as whole words', () => {
    expect(segmentSentences(sequence(['hello', '.', 'next']))).toEqual([
      { firstWord: 0, id: 's001', lastWord: 1 },
      { firstWord: 2, id: 's002', lastWord: 2 },
    ]);
  });

  it('splits unpunctuated lowercase words only at pauses strictly over 700 ms', () => {
    const exact = [w('hello', 0, 1), w('world', 1 + 700_000, 1 + 700_001)];
    expect(segmentSentences(exact)).toEqual([{ firstWord: 0, id: 's001', lastWord: 1 }]);
    const over = [w('hello', 0, 1), w('world', 1 + 700_001, 1 + 700_002)];
    expect(segmentSentences(over)).toEqual([
      { firstWord: 0, id: 's001', lastWord: 0 },
      { firstWord: 1, id: 's002', lastWord: 1 },
    ]);
  });

  it('caps sentences at 30 words and supports custom pauseMs/maxWords', () => {
    const thirtyOne = sequence(
      Array.from({ length: 31 }, (_, index) => `w${index}`),
      { durationUs: 1 },
    );
    expect(segmentSentences(thirtyOne)).toEqual([
      { firstWord: 0, id: 's001', lastWord: 29 },
      { firstWord: 30, id: 's002', lastWord: 30 },
    ]);
    expect(segmentSentences(sequence(['a', 'b', 'c']), { maxWords: 2 })).toEqual([
      { firstWord: 0, id: 's001', lastWord: 1 },
      { firstWord: 2, id: 's002', lastWord: 2 },
    ]);
    expect(segmentSentences([w('a', 0, 10), w('b', 10, 20)])).toEqual([
      { firstWord: 0, id: 's001', lastWord: 1 },
    ]);
    expect(segmentSentences([w('a', 0, 10), w('b', 11, 21)], { pauseMs: 0 })).toEqual([
      { firstWord: 0, id: 's001', lastWord: 0 },
      { firstWord: 1, id: 's002', lastWord: 1 },
    ]);
    const custom = [w('a', 0, 10), w('b', 100_010, 100_011), w('c', 200_012, 200_013)];
    expect(segmentSentences(custom, { pauseMs: 100 })).toEqual([
      { firstWord: 0, id: 's001', lastWord: 1 },
      { firstWord: 2, id: 's002', lastWord: 2 },
    ]);
  });

  it('applies punctuation, pause and word-cap rules additively on mixed text', () => {
    const words = sequence(['one.', ...Array.from({ length: 31 }, () => 'word')], {
      durationUs: 1000,
    });
    expect(segmentSentences(words)).toEqual([
      { firstWord: 0, id: 's001', lastWord: 0 },
      { firstWord: 1, id: 's002', lastWord: 30 },
      { firstWord: 31, id: 's003', lastWord: 31 },
    ]);
    const paused = [
      w('lowercase', 0, 1000),
      w('words', 1000, 2000),
      w('after', 2_000_000, 2_001_000),
    ];
    expect(segmentSentences(paused)).toEqual([
      { firstWord: 0, id: 's001', lastWord: 1 },
      { firstWord: 2, id: 's002', lastWord: 2 },
    ]);
  });

  it('partitions words contiguously and derives monotonic microsecond bounds', () => {
    const words = [
      w('first.', 0, 500_000),
      w('second', 600_000, 700_000),
      w('third', 700_000, 700_001),
      w('fourth!', 800_000, 1_200_000),
      w('fifth', 1_200_000, 1_200_001),
    ];
    const spans = segmentSentences(words);
    expect(spans).toEqual([
      { firstWord: 0, id: 's001', lastWord: 0 },
      { firstWord: 1, id: 's002', lastWord: 3 },
      { firstWord: 4, id: 's003', lastWord: 4 },
    ]);
    const bounds = spans.map((span) => ({
      startUs: words[span.firstWord]?.startUs,
      endUs: words[span.lastWord]?.endUs,
    }));
    expect(bounds).toEqual([
      { startUs: 0, endUs: 500_000 },
      { startUs: 600_000, endUs: 1_200_000 },
      { startUs: 1_200_000, endUs: 1_200_001 },
    ]);
    expect(spans[0]?.firstWord).toBe(0);
    expect(spans.at(-1)?.lastWord).toBe(words.length - 1);
    spans.forEach((span, index) => {
      if (index === 0) return;
      expect(span.firstWord).toBe((spans[index - 1]?.lastWord ?? -1) + 1);
      expect(bounds[index]?.startUs ?? -1).toBeGreaterThanOrEqual(bounds[index - 1]?.endUs ?? 0);
    });
  });

  it('formats ids s001..s999 and s1000, and rejects a 100,000th sentence', () => {
    const thousand = segmentSentences(
      sequence(
        Array.from({ length: 1000 }, () => 'w'),
        { durationUs: 1 },
      ),
      { maxWords: 1 },
    );
    expect(thousand[0]?.id).toBe('s001');
    expect(thousand[998]?.id).toBe('s999');
    expect(thousand[999]?.id).toBe('s1000');
    const huge = sequence(
      Array.from({ length: 100_000 }, () => 'w'),
      { durationUs: 1 },
    );
    const error = expectError(() => segmentSentences(huge, { maxWords: 1 }), 'too many sentences', [
      '100000',
      '100,000',
    ]);
    expect(error.message).toBe('Too many sentences');
  });

  it('does not mutate deeply frozen inputs and yields byte-identical sorted-key JSON', () => {
    const words = Object.freeze([
      Object.freeze(w('Hello.', 0, 200_000)),
      Object.freeze(w('lowercase', 800_000, 900_000)),
      Object.freeze(w('tail', 900_000, 1_000_000)),
    ]);
    const options = Object.freeze({ maxWords: 3 });
    const first = segmentSentences(words, options);
    const second = segmentSentences(words, options);
    expect(first).toEqual([
      { firstWord: 0, id: 's001', lastWord: 0 },
      { firstWord: 1, id: 's002', lastWord: 2 },
    ]);
    expect(second).toEqual(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(JSON.stringify(first)).toBe(
      '[{"firstWord":0,"id":"s001","lastWord":0},{"firstWord":1,"id":"s002","lastWord":2}]',
    );
    expect(Object.keys(first[0] ?? {})).toEqual(['firstWord', 'id', 'lastWord']);
    expect(Object.isFrozen(words)).toBe(true);
  });

  it('accepts TranscriptWord-shaped objects with extra properties', () => {
    const word = {
      id: 'w000001',
      text: 'hello.',
      startUs: 0,
      endUs: 100_000,
      confidence: null,
      speakerId: null,
    };
    expect(segmentSentences([word])).toEqual([{ firstWord: 0, id: 's001', lastWord: 0 }]);
  });
});
