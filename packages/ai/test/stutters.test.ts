import { AveError } from '@ave/schema';
import { describe, expect, it } from 'vitest';
import {
  detectStutters,
  type AnalysisWord,
  type DetectStuttersOptions,
  type StutterMatch,
} from '../src/index';

const w = (text: string, startUs: number, endUs: number): AnalysisWord => ({
  text,
  startUs,
  endUs,
});

const sequence = (
  texts: readonly string[],
  gaps: readonly number[] = [],
  options: { startUs?: number; durationUs?: number } = {},
): AnalysisWord[] => {
  const durationUs = options.durationUs ?? 100_000;
  let cursor = options.startUs ?? 0;
  return texts.map((text, index) => {
    const startUs = cursor;
    const endUs = startUs + durationUs;
    cursor = endUs + (gaps[index] ?? 0);
    return w(text, startUs, endUs);
  });
};

const asWords = (value: unknown): readonly AnalysisWord[] => value as readonly AnalysisWord[];
const asOptions = (value: unknown): DetectStuttersOptions => value as DetectStuttersOptions;

const captureError = (run: () => unknown): AveError => {
  try {
    run();
  } catch (error) {
    if (error instanceof AveError) return error;
    throw error;
  }
  throw new Error('Expected detectStutters to throw');
};

const expectError = (
  run: () => unknown,
  message: string,
  reason: string,
  leaked: readonly string[] = [],
): AveError => {
  const error = captureError(run);
  expect(error.code).toBe('E_INTERNAL');
  expect(error.message).toBe(message);
  expect(error.reason).toBe(reason);
  for (const marker of leaked) {
    expect(error.message).not.toContain(marker);
    expect(String(error.reason)).not.toContain(marker);
  }
  return error;
};

describe('detectStutters validation', () => {
  const leaked = ['secret', '12345', 'C:\\secret\\private', 'NaN'];

  it('validates words before options and returns [] only after validation', () => {
    const badWords = asWords([w('secret', 10, 5)]);
    expectError(
      () => detectStutters(badWords, asOptions({ maxGapMs: 0 })),
      'Invalid transcript words',
      'invalid words',
      leaked,
    );
    expectError(
      () => detectStutters([], asOptions({ maxGapMs: 0 })),
      'Invalid stutter options',
      'invalid stutter options',
      leaked,
    );
    expectError(
      () => detectStutters(sequence(['I', 'I']), asOptions(null)),
      'Invalid stutter options',
      'invalid stutter options',
      leaked,
    );
    expect(detectStutters([])).toEqual([]);
    expect(detectStutters([], {})).toEqual([]);
    expect(
      detectStutters([], asOptions({ maxGapMs: undefined, maxPhraseWords: undefined })),
    ).toEqual([]);
  });

  it('rejects malformed words with fixed E_INTERNAL and zero leakage', () => {
    const sparse = new Array<AnalysisWord>(2);
    sparse[0] = w('ok', 0, 1);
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
      ['sparse words', sparse],
    ];
    for (const [label, value] of badWords) {
      const error = expectError(
        () => detectStutters(asWords(value), asOptions({ maxGapMs: 0 })),
        'Invalid transcript words',
        'invalid words',
        leaked,
      );
      expect(error.message, label).toBe('Invalid transcript words');
    }
  });

  it('rejects malformed options with fixed E_INTERNAL and zero leakage', () => {
    const badOptions: ReadonlyArray<readonly [string, unknown]> = [
      ['null', null],
      ['array', []],
      ['number', 42],
      ['string', 'secret-options'],
      ['function', () => undefined],
      ['maxGapMs 0', { maxGapMs: 0 }],
      ['maxGapMs negative', { maxGapMs: -1 }],
      ['maxGapMs float', { maxGapMs: 1.5 }],
      ['maxGapMs NaN', { maxGapMs: Number.NaN }],
      ['maxGapMs Infinity', { maxGapMs: Number.POSITIVE_INFINITY }],
      ['maxGapMs unsafe', { maxGapMs: Number.MAX_SAFE_INTEGER + 1 }],
      ['maxGapMs string', { maxGapMs: '400' }],
      ['maxGapMs null', { maxGapMs: null }],
      ['maxPhraseWords 0', { maxPhraseWords: 0 }],
      ['maxPhraseWords 6', { maxPhraseWords: 6 }],
      ['maxPhraseWords negative', { maxPhraseWords: -1 }],
      ['maxPhraseWords float', { maxPhraseWords: 2.5 }],
      ['maxPhraseWords NaN', { maxPhraseWords: Number.NaN }],
      ['maxPhraseWords Infinity', { maxPhraseWords: Number.POSITIVE_INFINITY }],
      ['maxPhraseWords null', { maxPhraseWords: null }],
      ['maxPhraseWords string', { maxPhraseWords: '3' }],
    ];
    for (const [label, value] of badOptions) {
      const error = expectError(
        () => detectStutters([], asOptions(value)),
        'Invalid stutter options',
        'invalid stutter options',
        leaked,
      );
      expect(error.message, label).toBe('Invalid stutter options');
    }
  });

  it('accepts omitted, boundary and extra-property options', () => {
    expect(detectStutters([], asOptions({ maxGapMs: 1, maxPhraseWords: 1 }))).toEqual([]);
    expect(
      detectStutters([], asOptions({ maxGapMs: Number.MAX_SAFE_INTEGER, maxPhraseWords: 5 })),
    ).toEqual([]);
    expect(detectStutters([], asOptions({ maxGapMs: 400, maxPhraseWords: 3, extra: 'x' }))).toEqual(
      [],
    );
  });
});

describe('detectStutters single-word repeats', () => {
  it('detects immediate repeats and collapses whole runs without residual matches', () => {
    expect(detectStutters(sequence(['I', 'I', 'think']))).toEqual([{ endWord: 0, startWord: 0 }]);
    expect(detectStutters(sequence(['I', 'I', 'I']))).toEqual([{ endWord: 1, startWord: 0 }]);
    expect(detectStutters(sequence(['I', 'I', 'I', 'I']))).toEqual([{ endWord: 2, startWord: 0 }]);
    expect(detectStutters(sequence(['I', 'I', 'I', 'I', 'think']))).toEqual([
      { endWord: 2, startWord: 0 },
    ]);
    expect(detectStutters(sequence(['I', 'I', 'think', 'you', 'you', 'you', 'go']))).toEqual([
      { endWord: 0, startWord: 0 },
      { endWord: 4, startWord: 3 },
    ]);
  });

  it('uses strict 400 ms gap boundaries, custom maxGapMs and 1 microsecond durations', () => {
    expect(detectStutters(sequence(['I', 'I'], [399_999]))).toEqual([{ endWord: 0, startWord: 0 }]);
    expect(detectStutters(sequence(['I', 'I'], [400_000]))).toEqual([]);
    expect(detectStutters(sequence(['I', 'I'], [399_999]), { maxGapMs: 400 })).toEqual([
      { endWord: 0, startWord: 0 },
    ]);
    expect(detectStutters(sequence(['I', 'I'], [199_999]), { maxGapMs: 200 })).toEqual([
      { endWord: 0, startWord: 0 },
    ]);
    expect(detectStutters(sequence(['I', 'I'], [200_000]), { maxGapMs: 200 })).toEqual([]);
    expect(detectStutters(sequence(['I', 'I', 'think'], [], { durationUs: 1 }))).toEqual([
      { endWord: 0, startWord: 0 },
    ]);
    expect(detectStutters(sequence(['I', 'I'], [399_999], { durationUs: 1 }))).toEqual([
      { endWord: 0, startWord: 0 },
    ]);
    expect(detectStutters(sequence(['I', 'I'], [400_000], { durationUs: 1 }))).toEqual([]);
  });

  it('normalizes case and punctuation while honoring sentence-final boundaries', () => {
    expect(detectStutters(sequence(['The', 'the']))).toEqual([{ endWord: 0, startWord: 0 }]);
    expect(detectStutters(sequence(['"Um,"', 'um!']))).toEqual([{ endWord: 0, startWord: 0 }]);
    expect(detectStutters(sequence(['go', 'go.']))).toEqual([{ endWord: 0, startWord: 0 }]);
    expect(detectStutters(sequence(['go.', 'Go.']))).toEqual([]);
    expect(detectStutters(sequence(['go.', 'go']))).toEqual([]);
    expect(detectStutters(sequence(['I,', 'I', 'think'], [120_000, 0]))).toEqual([
      { endWord: 0, startWord: 0 },
    ]);
    expect(detectStutters(sequence(['ठीक', 'है।', 'ठीक', 'है']))).toEqual([]);
  });

  it('never matches punctuation-only tokens or crosses them', () => {
    expect(detectStutters(sequence(['...', '...']))).toEqual([]);
    expect(detectStutters(sequence(['.', '!', '?']))).toEqual([]);
    expect(detectStutters(sequence(['"..."', '"..."']))).toEqual([]);
    expect(detectStutters(sequence(['I', '...', 'I']))).toEqual([]);
    expect(detectStutters(sequence(['।', '।']))).toEqual([]);
  });
});

describe('detectStutters phrase restarts', () => {
  it('detects repeated two-word phrases and allows protected tokens inside phrases', () => {
    expect(detectStutters(sequence(['I', 'want', 'I', 'want']))).toEqual([
      { endWord: 1, startWord: 0 },
    ]);
    expect(detectStutters(sequence(['that', 'is', 'that', 'is', 'really', 'cool']))).toEqual([
      { endWord: 1, startWord: 0 },
    ]);
    expect(detectStutters(sequence(['I', 'want', 'I', 'want', 'I', 'want']))).toEqual([
      { endWord: 3, startWord: 0 },
    ]);
    expect(detectStutters(sequence(['very', 'really', 'very', 'really']))).toEqual([
      { endWord: 1, startWord: 0 },
    ]);
  });

  it('detects three-word and custom longer phrases and respects maxPhraseWords', () => {
    expect(
      detectStutters(
        sequence(['one', 'two', 'three', 'one', 'two', 'three', 'one', 'two', 'three']),
      ),
    ).toEqual([{ endWord: 5, startWord: 0 }]);
    expect(detectStutters(sequence(['I', 'want', 'I', 'want']), { maxPhraseWords: 1 })).toEqual([]);
    const fourWordPhrase = sequence(['one', 'two', 'three', 'four', 'one', 'two', 'three', 'four']);
    expect(detectStutters(fourWordPhrase)).toEqual([]);
    expect(detectStutters(fourWordPhrase, { maxPhraseWords: 4 })).toEqual([
      { endWord: 3, startWord: 0 },
    ]);
    expect(detectStutters(fourWordPhrase, { maxPhraseWords: 5 })).toEqual([
      { endWord: 3, startWord: 0 },
    ]);
  });

  it('prefers the candidate that removes the most words', () => {
    expect(detectStutters(sequence(['I', 'I', 'want', 'I', 'I', 'want']))).toEqual([
      { endWord: 2, startWord: 0 },
    ]);
  });

  it('applies gap and punctuation rules inside and between phrase copies', () => {
    expect(detectStutters(sequence(['I', 'want', 'I', 'want'], [399_999, 0, 0]))).toEqual([
      { endWord: 1, startWord: 0 },
    ]);
    expect(detectStutters(sequence(['I', 'want', 'I', 'want'], [400_000, 0, 0]))).toEqual([]);
    expect(detectStutters(sequence(['I', 'want', 'I', 'want'], [0, 399_999, 0]))).toEqual([
      { endWord: 1, startWord: 0 },
    ]);
    expect(detectStutters(sequence(['I', 'want', 'I', 'want'], [0, 400_000, 0]))).toEqual([]);
    expect(detectStutters(sequence(['I,', 'want', 'I', 'want']))).toEqual([
      { endWord: 1, startWord: 0 },
    ]);
    expect(detectStutters(sequence(['I.', 'want', 'I', 'want']))).toEqual([]);
    expect(detectStutters(sequence(['I', 'want.', 'I', 'want']))).toEqual([]);
    expect(detectStutters(sequence(['I', 'want', 'I', 'want.']))).toEqual([
      { endWord: 1, startWord: 0 },
    ]);
    expect(detectStutters(sequence(['I', 'want', 'I', 'want.', 'I', 'want']))).toEqual([
      { endWord: 1, startWord: 0 },
    ]);
  });
});

describe('detectStutters protect list', () => {
  it('protects English single-word repeats and cannot be bypassed by longer units', () => {
    for (const token of ['very', 'really', 'no', 'yes', 'bye', 'ha', 'had', 'that']) {
      expect(detectStutters(sequence([token, token])), token).toEqual([]);
    }
    expect(detectStutters(sequence(['Very', 'very']))).toEqual([]);
    expect(detectStutters(sequence(['very', 'very', 'very', 'very']))).toEqual([]);
    expect(detectStutters(sequence(['very', 'very', 'very', 'very', 'very', 'very']))).toEqual([]);
    expect(detectStutters(sequence(['very', 'very', 'really', 'really']))).toEqual([]);
  });

  it('still detects non-protected repeats including so', () => {
    expect(detectStutters(sequence(['so', 'so', 'I', 'went']))).toEqual([
      { endWord: 0, startWord: 0 },
    ]);
  });

  it('protects Hindi repeats including canonically equivalent forms', () => {
    for (const token of [
      'धीरे',
      'dheere',
      'जल्दी',
      'jaldi',
      'हौले',
      'haule',
      'अलग',
      'alag',
      'कभी',
      'kabhi',
      'बार',
      'baar',
      'रोज़',
      'रोज',
      'roz',
    ]) {
      expect(detectStutters(sequence([token, token])), token).toEqual([]);
    }

    const precomposedZa = '\u095B';
    const decomposedZa = '\u091C\u093C';
    expect(precomposedZa.normalize('NFD')).toBe(decomposedZa);
    expect(detectStutters(sequence([`रो${precomposedZa}`, `रो${precomposedZa}`]))).toEqual([]);
    expect(detectStutters(sequence([`रो${decomposedZa}`, `रो${decomposedZa}`]))).toEqual([]);

    const decomposedN = '\u0929'.normalize('NFD');
    expect(decomposedN).not.toBe('\u0929');
    expect(decomposedN.normalize('NFC')).toBe('\u0929');
    expect(detectStutters(sequence([decomposedN, decomposedN]))).toEqual([
      { endWord: 0, startWord: 0 },
    ]);
    expect(detectStutters(sequence(['मैं', 'मैं', 'जाऊंगा']))).toEqual([{ endWord: 0, startWord: 0 }]);
  });
});

describe('detectStutters purity and determinism', () => {
  it('does not mutate deeply frozen inputs and yields byte-identical sorted-key JSON', () => {
    const words = Object.freeze(
      sequence(['I', 'I', 'I', 'I', 'you', 'want', 'you', 'want']).map((word) =>
        Object.freeze(word),
      ),
    );
    const options = Object.freeze({ maxGapMs: 400, maxPhraseWords: 3 });
    const first: StutterMatch[] = detectStutters(words, options);
    const second: StutterMatch[] = detectStutters(words, options);

    expect(first).toEqual([
      { endWord: 2, startWord: 0 },
      { endWord: 5, startWord: 4 },
    ]);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(second[0]).not.toBe(first[0]);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(JSON.stringify(first)).toBe('[{"endWord":2,"startWord":0},{"endWord":5,"startWord":4}]');
    expect(Object.keys(first[0] ?? {})).toEqual(['endWord', 'startWord']);
    expect(Object.keys(first[1] ?? {})).toEqual(['endWord', 'startWord']);
    expect(Object.isFrozen(words)).toBe(true);
    expect(Object.isFrozen(words[0])).toBe(true);
    expect(Object.isFrozen(options)).toBe(true);
  });
});
