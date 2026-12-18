import { readFileSync } from 'node:fs';
import { AveError } from '@ave/schema';
import { describe, expect, it } from 'vitest';
import {
  detectFillers,
  type AnalysisWord,
  type FillerLanguage,
  type FillerLexicon,
  type FillerLevel,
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
const asLexicon = (value: unknown): FillerLanguage | FillerLexicon =>
  value as FillerLanguage | FillerLexicon;
const asLevel = (value: unknown): FillerLevel => value as FillerLevel;

const captureError = (run: () => unknown): AveError => {
  try {
    run();
  } catch (error) {
    if (error instanceof AveError) return error;
    throw error;
  }
  throw new Error('Expected detectFillers to throw');
};

const expectError = (
  run: () => unknown,
  reason: string,
  message: string,
  leaked: readonly string[] = [],
): AveError => {
  const error = captureError(run);
  expect(error.code).toBe('E_INTERNAL');
  expect(error.reason).toBe(reason);
  expect(error.message).toBe(message);
  for (const marker of leaked) {
    expect(error.message).not.toContain(marker);
    expect(String(error.reason)).not.toContain(marker);
  }
  return error;
};

const readLexicon = (name: 'en' | 'hi'): unknown =>
  JSON.parse(readFileSync(new URL(`../src/lexicons/${name}.json`, import.meta.url), 'utf8'));

describe('detectFillers validation', () => {
  const leaked = ['secret', '12345', 'C:\\secret\\private'];

  it('validates words, then lexicon, then level with fixed errors and zero leakage', () => {
    const badWords = asWords([{ text: 'secret word', startUs: 10, endUs: 5 }]);
    const badLexicon = asLexicon({ standard: ['...'], aggressive: ['secret-token'] });
    const badLevel = asLevel('secret-level');
    expectError(
      () => detectFillers(badWords, 'en', 'off'),
      'invalid words',
      'Invalid transcript words',
      leaked,
    );
    expectError(
      () => detectFillers([], badLexicon, badLevel),
      'invalid filler lexicon',
      'Invalid filler lexicon',
      leaked,
    );
    expectError(
      () => detectFillers([], 'en', badLevel),
      'invalid filler level',
      'Invalid filler level',
      leaked,
    );
    expectError(
      () => detectFillers([w('um', 0, 1)], 'en', badLevel),
      'invalid filler level',
      'Invalid filler level',
      leaked,
    );
    expect(detectFillers([], 'en', 'off')).toEqual([]);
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
    ];
    for (const [label, value] of badWords) {
      const error = expectError(
        () => detectFillers(asWords(value), 'en', 'off'),
        'invalid words',
        'Invalid transcript words',
        leaked,
      );
      expect(error.message, label).toBe('Invalid transcript words');
    }
    expectError(
      () => detectFillers([w('secret path', 5, 4)], 'en', 'off'),
      'invalid words',
      'Invalid transcript words',
      leaked,
    );
    expectError(
      () => detectFillers(sparse, 'en', 'off'),
      'invalid words',
      'Invalid transcript words',
      leaked,
    );
  });

  it('rejects malformed lexicons with fixed E_INTERNAL and zero leakage', () => {
    const sparse = (): string[] => new Array<string>(1);
    const badLexicons: ReadonlyArray<readonly [string, unknown]> = [
      ['null', null],
      ['array', []],
      ['number', 42],
      ['unknown language', 'secret-lang'],
      ['uppercase language', 'EN'],
      ['missing standard', { aggressive: [] }],
      ['missing aggressive', { standard: ['um'] }],
      ['standard not array', { standard: 'um', aggressive: [] }],
      ['aggressive not array', { standard: [], aggressive: null }],
      ['standard sparse', { standard: sparse(), aggressive: [] }],
      ['aggressive sparse', { standard: [], aggressive: sparse() }],
      ['pauseOnly null', { standard: [], aggressive: [], pauseOnly: null }],
      ['pauseOnly sparse', { standard: [], aggressive: [], pauseOnly: sparse() }],
      ['non-string entry', { standard: [42], aggressive: [] }],
      ['null entry', { standard: [null], aggressive: [] }],
      ['empty entry', { standard: [''], aggressive: [] }],
      ['whitespace entry', { standard: ['  \t '], aggressive: [] }],
      ['empty-normalizing entry', { standard: ['...'], aggressive: [] }],
      ['partial punctuation entry', { standard: ['um ...'], aggressive: [] }],
      ['bad aggressive token', { standard: ['um'], aggressive: ['secret-token ...'] }],
      ['pauseOnly non-string', { standard: ['um'], aggressive: [], pauseOnly: [12345] }],
      ['pauseOnly empty normalize', { standard: ['um'], aggressive: [], pauseOnly: ['!'] }],
    ];
    for (const [label, value] of badLexicons) {
      const error = expectError(
        () => detectFillers([], asLexicon(value), 'off'),
        'invalid filler lexicon',
        'Invalid filler lexicon',
        leaked,
      );
      expect(error.message, label).toBe('Invalid filler lexicon');
    }
  });

  it('accepts valid custom lexicons including pauseOnly variants and the default level', () => {
    const lexicon: FillerLexicon = {
      standard: ['Um', ' you   know '],
      aggressive: ['basically'],
      pauseOnly: [],
    };
    expect(detectFillers([w('um', 0, 1)], lexicon)).toEqual([
      { endWord: 0, level: 'standard', startWord: 0 },
    ]);
    expect(detectFillers(sequence(['you', 'know']), lexicon, 'aggressive')).toEqual([
      { endWord: 1, level: 'standard', startWord: 0 },
    ]);
    expect(detectFillers([w('basically', 0, 1)], lexicon, 'standard')).toEqual([]);
    expect(detectFillers([w('basically', 0, 1)], lexicon, 'aggressive')).toEqual([
      { endWord: 0, level: 'aggressive', startWord: 0 },
    ]);
    const pauseUndefined = {
      standard: ['um'],
      aggressive: [],
      pauseOnly: undefined,
    } as unknown as FillerLexicon;
    expect(detectFillers([w('um', 0, 1)], pauseUndefined, 'standard')).toEqual([
      { endWord: 0, level: 'standard', startWord: 0 },
    ]);
  });

  it('validates level and returns [] for off only after all arguments validate', () => {
    const badLevels: ReadonlyArray<readonly [string, unknown]> = [
      ['null', null],
      ['array', []],
      ['number', 42],
      ['unknown string', 'secret-level'],
      ['natural', 'natural'],
      ['conservative', 'conservative'],
      ['uppercase', 'OFF'],
      ['empty string', ''],
    ];
    for (const [label, value] of badLevels) {
      const error = expectError(
        () => detectFillers([w('um', 0, 1)], 'en', asLevel(value)),
        'invalid filler level',
        'Invalid filler level',
        leaked,
      );
      expect(error.message, label).toBe('Invalid filler level');
    }
    expect(detectFillers([w('um', 0, 1)], 'en', 'off')).toEqual([]);
    expect(detectFillers(sequence(['you', 'know']), 'en', 'off')).toEqual([]);
  });
});

describe('English starter lexicon matching', () => {
  it('matches every standard entry at standard level', () => {
    for (const token of ['um', 'uh', 'uhm', 'erm', 'er', 'ah', 'hmm', 'mm']) {
      expect(detectFillers([w(token, 0, 1)], 'en'), token).toEqual([
        { endWord: 0, level: 'standard', startWord: 0 },
      ]);
      expect(detectFillers([w(token, 0, 1)], 'en', 'aggressive'), token).toEqual([
        { endWord: 0, level: 'standard', startWord: 0 },
      ]);
    }
  });

  it('matches every aggressive entry only at aggressive level', () => {
    for (const phrase of ['you know', 'I mean', 'basically', 'literally', 'sort of', 'kind of']) {
      const parts = phrase.split(' ');
      const words = sequence(parts);
      expect(detectFillers(words, 'en', 'standard'), phrase).toEqual([]);
      expect(detectFillers(words, 'en', 'aggressive'), phrase).toEqual([
        { endWord: parts.length - 1, level: 'aggressive', startWord: 0 },
      ]);
    }
    expect(detectFillers(sequence(['YOU', 'KNOW']), 'en', 'aggressive')).toEqual([
      { endWord: 1, level: 'aggressive', startWord: 0 },
    ]);
  });

  it('matches whole words only and normalizes punctuation and case', () => {
    for (const negative of ['umbrella', 'humming', 'errand', 'uh-uh']) {
      expect(detectFillers([w(negative, 0, 1)], 'en', 'aggressive'), negative).toEqual([]);
    }
    for (const variant of ['"Um,"', 'uh.', 'HMM!', '  uh  ']) {
      expect(detectFillers([w(variant, 0, 1)], 'en'), variant).toEqual([
        { endWord: 0, level: 'standard', startWord: 0 },
      ]);
    }
  });

  it('never matches like, so or actually even in custom lexicons', () => {
    const lexicon: FillerLexicon = {
      standard: ['like', 'so', 'actually', 'um'],
      aggressive: ['like', 'so', 'actually'],
    };
    for (const word of ['like', 'so', 'actually', 'Like', 'SO', 'actually,']) {
      expect(detectFillers([w(word, 0, 1)], lexicon, 'aggressive'), word).toEqual([]);
    }
    expect(
      detectFillers(sequence(['like', 'um', 'so'], [200_000, 200_000]), lexicon, 'aggressive'),
    ).toEqual([{ endWord: 1, level: 'standard', startWord: 1 }]);
    expect(detectFillers(sequence(['you', 'know']), 'en', 'standard')).toEqual([]);
    expect(detectFillers(sequence(['you', 'know']), 'en', 'aggressive')).toEqual([
      { endWord: 1, level: 'aggressive', startWord: 0 },
    ]);
  });
});

describe('filler isolation and multi-word rules', () => {
  it('requires a 150 ms pause on one side for non-pauseOnly fillers', () => {
    expect(detectFillers(sequence(['this', 'is', 'um', 'really', 'good']), 'en')).toEqual([]);
    expect(
      detectFillers(sequence(['this', 'is', 'um', 'really', 'good'], [0, 150_000, 0, 0]), 'en'),
    ).toEqual([{ endWord: 2, level: 'standard', startWord: 2 }]);
    expect(
      detectFillers(sequence(['this', 'is', 'um', 'really', 'good'], [0, 149_999, 0, 0]), 'en'),
    ).toEqual([]);
    expect(
      detectFillers(sequence(['this', 'is', 'um', 'really', 'good'], [0, 0, 150_000, 0]), 'en'),
    ).toEqual([{ endWord: 2, level: 'standard', startWord: 2 }]);
    expect(
      detectFillers(sequence(['this', 'is', 'um', 'really', 'good'], [0, 0, 149_999, 0]), 'en'),
    ).toEqual([]);
  });

  it('isolates on clause punctuation, closing quotes/brackets and transcript edges', () => {
    expect(detectFillers(sequence(['hello,', 'um', 'world']), 'en')).toEqual([
      { endWord: 1, level: 'standard', startWord: 1 },
    ]);
    expect(detectFillers(sequence(['this', 'is', 'um,', 'really', 'good']), 'en')).toEqual([
      { endWord: 2, level: 'standard', startWord: 2 },
    ]);
    expect(detectFillers(sequence(['this', 'is', ',um', 'really', 'good']), 'en')).toEqual([
      { endWord: 2, level: 'standard', startWord: 2 },
    ]);
    expect(detectFillers(sequence(['hello', 'um', ',world']), 'en')).toEqual([
      { endWord: 1, level: 'standard', startWord: 1 },
    ]);
    expect(detectFillers(sequence(['hello', '"um,"', 'world']), 'en')).toEqual([
      { endWord: 1, level: 'standard', startWord: 1 },
    ]);
    expect(detectFillers(sequence(['hello', 'um.', 'world']), 'en')).toEqual([
      { endWord: 1, level: 'standard', startWord: 1 },
    ]);
    expect(detectFillers(sequence(['hello,', 'is', 'um', 'world']), 'en')).toEqual([]);
    expect(detectFillers(sequence(['hello.', 'um', 'world']), 'en')).toEqual([
      { endWord: 1, level: 'standard', startWord: 1 },
    ]);
    expect(detectFillers(sequence(['um', 'hello']), 'en')).toEqual([
      { endWord: 0, level: 'standard', startWord: 0 },
    ]);
    expect(detectFillers(sequence(['hello', 'um']), 'en')).toEqual([
      { endWord: 1, level: 'standard', startWord: 1 },
    ]);
  });

  it('uses integer gap arithmetic for 1 microsecond clamped word durations', () => {
    const rejected = sequence(['before', 'um', 'after'], [149_999, 0], { durationUs: 1 });
    expect(detectFillers(rejected, 'en')).toEqual([]);
    expect(rejected[1]?.endUs).toBe((rejected[1]?.startUs ?? -1) + 1);
    const accepted = sequence(['before', 'um', 'after'], [150_000, 0], { durationUs: 1 });
    expect(detectFillers(accepted, 'en')).toEqual([
      { endWord: 1, level: 'standard', startWord: 1 },
    ]);
  });

  it('rejects multi-word phrases across internal punctuation or slow internal gaps', () => {
    expect(detectFillers(sequence(['you', 'know'], [149_999]), 'en', 'aggressive')).toEqual([
      { endWord: 1, level: 'aggressive', startWord: 0 },
    ]);
    expect(detectFillers(sequence(['you', 'know'], [150_000]), 'en', 'aggressive')).toEqual([]);
    expect(detectFillers(sequence(['you,', 'know']), 'en', 'aggressive')).toEqual([]);
    expect(detectFillers(sequence(['you', ',know']), 'en', 'aggressive')).toEqual([]);
    expect(detectFillers(sequence(['you.', 'know']), 'en', 'aggressive')).toEqual([]);
    expect(detectFillers(sequence(['you', 'know.']), 'en', 'aggressive')).toEqual([
      { endWord: 1, level: 'aggressive', startWord: 0 },
    ]);
    expect(detectFillers(sequence(['you', 'really', 'know']), 'en', 'aggressive')).toEqual([]);
  });

  it('applies isolation to the outer span of multi-word fillers', () => {
    expect(detectFillers(sequence(['before', 'you', 'know', 'after']), 'en', 'aggressive')).toEqual(
      [],
    );
    expect(
      detectFillers(
        sequence(['before', 'you', 'know', 'after'], [150_000, 0, 0]),
        'en',
        'aggressive',
      ),
    ).toEqual([{ endWord: 2, level: 'aggressive', startWord: 1 }]);
    expect(
      detectFillers(
        sequence(['before', 'you', 'know', 'after'], [0, 0, 150_000]),
        'en',
        'aggressive',
      ),
    ).toEqual([{ endWord: 2, level: 'aggressive', startWord: 1 }]);
    expect(
      detectFillers(sequence(['before', 'you', 'know,', 'after']), 'en', 'aggressive'),
    ).toEqual([{ endWord: 2, level: 'aggressive', startWord: 1 }]);
  });

  it('resolves overlaps greedily by longest match and standard tie-break', () => {
    const longestLexicon: FillerLexicon = { standard: ['um', 'um uh'], aggressive: [] };
    expect(detectFillers(sequence(['um', 'uh']), longestLexicon)).toEqual([
      { endWord: 1, level: 'standard', startWord: 0 },
    ]);
    const overlapLexicon: FillerLexicon = { standard: ['you know', 'know that'], aggressive: [] };
    expect(detectFillers(sequence(['you', 'know', 'that']), overlapLexicon)).toEqual([
      { endWord: 1, level: 'standard', startWord: 0 },
    ]);
    const duplicateLexicon: FillerLexicon = {
      standard: ['um uh'],
      aggressive: ['um uh', 'you know'],
    };
    expect(detectFillers(sequence(['um', 'uh']), duplicateLexicon, 'aggressive')).toEqual([
      { endWord: 1, level: 'standard', startWord: 0 },
    ]);
    expect(detectFillers(sequence(['you', 'know']), duplicateLexicon, 'aggressive')).toEqual([
      { endWord: 1, level: 'aggressive', startWord: 0 },
    ]);
    const longestVsLevel: FillerLexicon = { standard: ['um uh'], aggressive: ['um'] };
    expect(detectFillers(sequence(['um', 'uh']), longestVsLevel, 'aggressive')).toEqual([
      { endWord: 1, level: 'standard', startWord: 0 },
    ]);
    const aggressiveLonger: FillerLexicon = { standard: ['um'], aggressive: ['um uh'] };
    expect(detectFillers(sequence(['um', 'uh']), aggressiveLonger, 'aggressive')).toEqual([
      { endWord: 1, level: 'aggressive', startWord: 0 },
    ]);
  });
});

describe('Hindi starter lexicon and Hinglish rules', () => {
  it('matches every hi standard entry with Devanagari matras and anusvara', () => {
    for (const token of ['अं', 'उम्म', 'हम्म', 'आह']) {
      expect(detectFillers([w(token, 0, 1)], 'hi', 'standard'), token).toEqual([
        { endWord: 0, level: 'standard', startWord: 0 },
      ]);
      expect(detectFillers([w(`  ${token}! `, 0, 1)], 'hi', 'aggressive'), token).toEqual([
        { endWord: 0, level: 'standard', startWord: 0 },
      ]);
    }
  });

  it('normalizes decomposed Devanagari input and lexicon entries via NFC', () => {
    expect('\u0928\u093C'.normalize('NFC')).toBe('\u0929');
    const composedLexicon: FillerLexicon = { standard: ['\u0929'], aggressive: [] };
    expect(detectFillers([w('\u0928\u093C', 0, 1)], composedLexicon, 'standard')).toEqual([
      { endWord: 0, level: 'standard', startWord: 0 },
    ]);
    const decomposedLexicon: FillerLexicon = { standard: ['\u0928\u093C'], aggressive: [] };
    expect(detectFillers([w('\u0929', 0, 1)], decomposedLexicon, 'standard')).toEqual([
      { endWord: 0, level: 'standard', startWord: 0 },
    ]);
  });

  it('matches मतलब only at aggressive level and only when both sides are pause-bounded', () => {
    expect(
      detectFillers(sequence(['before', 'मतलब', 'after'], [200_000, 200_000]), 'hi', 'standard'),
    ).toEqual([]);
    expect(detectFillers([w('मतलब', 0, 1)], 'hi', 'aggressive')).toEqual([
      { endWord: 0, level: 'aggressive', startWord: 0 },
    ]);
    expect(detectFillers(sequence(['मतलब', 'after'], [150_000]), 'hi', 'aggressive')).toEqual([
      { endWord: 0, level: 'aggressive', startWord: 0 },
    ]);
    expect(detectFillers(sequence(['before', 'मतलब'], [150_000]), 'hi', 'aggressive')).toEqual([
      { endWord: 1, level: 'aggressive', startWord: 1 },
    ]);
    expect(
      detectFillers(sequence(['before', 'मतलब', 'after'], [150_000, 150_000]), 'hi', 'aggressive'),
    ).toEqual([{ endWord: 1, level: 'aggressive', startWord: 1 }]);
    expect(
      detectFillers(sequence(['before', 'मतलब', 'after'], [150_000, 149_999]), 'hi', 'aggressive'),
    ).toEqual([]);
    expect(
      detectFillers(sequence(['before', 'मतलब', 'after'], [149_999, 150_000]), 'hi', 'aggressive'),
    ).toEqual([]);
    expect(
      detectFillers(sequence(['before', 'मतलब', 'after'], [150_000, 0]), 'hi', 'aggressive'),
    ).toEqual([]);
    expect(detectFillers(sequence(['before,', 'मतलब,', 'after']), 'hi', 'aggressive')).toEqual([]);
  });

  it('does not match Romanized Hinglish under the hi lexicon', () => {
    for (const token of ['matlab', 'toh', 'MATLAB']) {
      expect(
        detectFillers(sequence(['before', token, 'after'], [200_000, 200_000]), 'hi', 'aggressive'),
        token,
      ).toEqual([]);
    }
  });

  it('ships the exact starter lexicons and stutterProtect data', () => {
    const en = readLexicon('en');
    const hi = readLexicon('hi');
    expect(en).toEqual({
      language: 'en',
      standard: ['um', 'uh', 'uhm', 'erm', 'er', 'ah', 'hmm', 'mm'],
      aggressive: ['you know', 'I mean', 'basically', 'literally', 'sort of', 'kind of'],
      pauseOnly: [],
      stutterProtect: ['very', 'really', 'no', 'yes', 'bye', 'ha', 'had', 'that'],
    });
    expect(hi).toEqual({
      language: 'hi',
      standard: ['अं', 'उम्म', 'हम्म', 'आह'],
      aggressive: ['मतलब'],
      pauseOnly: ['मतलब'],
      stutterProtect: [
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
      ],
    });
    expect((en as { stutterProtect: string[] }).stutterProtect).not.toContain('so');
  });
});

describe('detectFillers purity and determinism', () => {
  it('does not mutate frozen inputs and yields byte-identical sorted-key JSON', () => {
    const words = Object.freeze([
      Object.freeze(w('um', 0, 100_000)),
      Object.freeze(w('uh', 100_000, 200_000)),
      Object.freeze(w('you', 400_000, 500_000)),
      Object.freeze(w('know', 500_000, 600_000)),
    ]);
    const lexicon: FillerLexicon = Object.freeze({
      standard: Object.freeze(['um', 'um uh'] as const),
      aggressive: Object.freeze(['you know'] as const),
    });
    const first = detectFillers(words, lexicon, 'aggressive');
    const second = detectFillers(words, lexicon, 'aggressive');
    expect(first).toEqual([
      { endWord: 1, level: 'standard', startWord: 0 },
      { endWord: 3, level: 'aggressive', startWord: 2 },
    ]);
    expect(second).toEqual(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(JSON.stringify(first)).toBe(
      '[{"endWord":1,"level":"standard","startWord":0},{"endWord":3,"level":"aggressive","startWord":2}]',
    );
    expect(Object.keys(first[0] ?? {})).toEqual(['endWord', 'level', 'startWord']);
    expect(first[0]).not.toBe(second[0]);
    expect(Object.isFrozen(words)).toBe(true);
    expect(Object.isFrozen(lexicon)).toBe(true);
  });
});
