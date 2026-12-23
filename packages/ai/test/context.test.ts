import { AveError } from '@ave/schema';
import { describe, expect, it } from 'vitest';
import {
  applyOverrides,
  buildSegmentTable,
  chunkTable,
  estimateTokens,
  type ContextAnalysis,
  type ContextTranscript,
  type ContextWord,
  type SegmentTable,
  type SentenceSpan,
} from '../src/index';

interface FixtureWord extends ContextWord {
  readonly confidence: number | null;
  readonly speakerId: string | null;
}

interface FixtureTranscript {
  readonly id: string;
  readonly assetId: string;
  readonly language: string;
  readonly engine: string;
  readonly paramsHash: string;
  readonly words: readonly FixtureWord[];
  readonly sentences: readonly SentenceSpan[];
}

const word = (
  id: string,
  text: string,
  startUs: number,
  endUs: number,
  confidence: number | null = 0.9,
  speakerId: string | null = null,
): FixtureWord => ({ id, text, startUs, endUs, confidence, speakerId });

const makeFixture = (): FixtureTranscript => ({
  id: 'trn_01J00000000000000000000000',
  assetId: 'ast_01J00000000000000000000000',
  language: 'en',
  engine: 'mock',
  paramsHash: 'a'.repeat(64),
  words: [
    word('w000001', 'Hey', 2_000_000, 2_200_000, 0.98),
    word('w000002', 'everyone,', 2_200_000, 2_500_000),
    word('w000003', 'welcome', 2_500_000, 2_800_000),
    word('w000004', 'back.', 2_800_000, 3_200_000),
    word('w000005', 'Um,', 5_000_000, 5_200_000, 0.75),
    word('w000006', 'so', 5_200_000, 5_400_000),
    word('w000007', 'first,', 5_400_000, 5_800_000),
    word('w000008', 'let', 5_800_000, 6_000_000),
    word('w000009', 'me', 6_000_000, 6_200_000),
    word('w000010', 'explain.', 6_200_000, 6_800_000),
    word('w000011', 'I', 8_000_000, 8_100_000),
    word('w000012', 'I', 8_100_000, 8_200_000),
    word('w000013', 'really', 8_200_000, 8_500_000),
    word('w000014', 'mean', 8_500_000, 8_800_000),
    word('w000015', 'it.', 8_800_000, 9_200_000),
    word('w000016', 'Thanks', 10_200_000, 10_500_000),
    word('w000017', 'for', 10_500_000, 10_700_000, null),
    word('w000018', 'watching.', 10_700_000, 11_200_000),
  ],
  sentences: [],
});

const fixtureOverrides: Readonly<Record<string, string>> = {
  w000002: 'everybody,',
  w000006: 'so\treally',
  w000010: 'explain clearly.',
  w999999: 'ignored override',
};

const fixtureAnalysis = (): ContextAnalysis => ({
  sentences: [
    { firstWord: 0, id: 's001', lastWord: 3 },
    { firstWord: 4, id: 's002', lastWord: 9 },
    { firstWord: 10, id: 's003', lastWord: 14 },
    { firstWord: 15, id: 's004', lastWord: 17 },
  ],
  fillers: [{ endWord: 4, level: 'standard', startWord: 4 }],
  stutters: [{ endWord: 10, startWord: 10 }],
  silences: [
    { startUs: 3_200_000, endUs: 4_600_000 },
    { startUs: 9_200_000, endUs: 10_000_000 },
  ],
  durationUs: 11_200_000,
});

const captureError = (run: () => unknown): AveError => {
  try {
    run();
  } catch (error) {
    if (error instanceof AveError) return error;
    throw error;
  }
  throw new Error('Expected an AveError');
};

const makeSentenceTable = (count: number): SegmentTable => {
  const words = Array.from({ length: count }, (_, index) => ({
    id: `w${String(index + 1).padStart(6, '0')}`,
    text: `Sentence ${index + 1}.`,
    startUs: index * 1_000_000,
    endUs: index * 1_000_000 + 500_000,
  }));
  const transcript: ContextTranscript = { words, sentences: [] };
  const analysis: ContextAnalysis = {
    sentences: words.map((_, index) => ({
      firstWord: index,
      id: `s${String(index + 1).padStart(3, '0')}`,
      lastWord: index,
    })),
  };
  return buildSegmentTable(transcript, {}, analysis);
};

describe('applyOverrides', () => {
  it('updates display text without mutating input or altering timing fields', () => {
    const transcript = makeFixture();
    const originalJson = JSON.stringify(transcript);
    const originalWord = transcript.words[1];

    const result = applyOverrides(transcript, {
      w000002: 'everybody,',
      w000010: 'explain clearly.',
      w999999: 'ignored override',
    });

    expect(JSON.stringify(transcript)).toBe(originalJson);
    expect(result).not.toBe(transcript);
    expect(result.words).not.toBe(transcript.words);
    expect(result.words).toHaveLength(transcript.words.length);
    expect(result.id).toBe(transcript.id);
    expect(result.assetId).toBe(transcript.assetId);
    expect(result.sentences).toBe(transcript.sentences);

    expect(result.words[0]).toEqual(transcript.words[0]);
    expect(result.words[1]).toEqual({ ...originalWord, text: 'everybody,' });
    expect(result.words[1]).not.toBe(originalWord);
    expect(result.words[9]?.text).toBe('explain clearly.');
    expect(result.words[9]?.startUs).toBe(6_200_000);
    expect(result.words[9]?.endUs).toBe(6_800_000);
    expect(result.words[1]?.startUs).toBe(2_200_000);
    expect(result.words[1]?.endUs).toBe(2_500_000);
    expect(result.words[1]?.confidence).toBe(0.9);
    expect(result.words[1]?.speakerId).toBeNull();
    expect(result.words[16]?.confidence).toBeNull();
  });

  it('accepts deeply frozen inputs and keeps overrides out of the input', () => {
    const transcript = makeFixture();
    const overrides = { w000002: 'everybody,' };
    Object.freeze(transcript.words[0]);
    Object.freeze(transcript.words[1]);
    Object.freeze(transcript.words);
    Object.freeze(overrides);
    Object.freeze(transcript);

    const result = applyOverrides(transcript, overrides);

    expect(result.words[1]?.text).toBe('everybody,');
    expect(transcript.words[1]?.text).toBe('everyone,');
  });

  it('rejects malformed transcript overrides with a fixed E_INTERNAL error', () => {
    const error = captureError(() =>
      applyOverrides(makeFixture(), { w000001: 42 } as unknown as Record<string, string>),
    );
    expect(error.code).toBe('E_INTERNAL');
    expect(error.reason).toBe('invalid transcript overrides');
  });
});

describe('buildSegmentTable', () => {
  it('matches the golden snapshot for a fixture with overrides, flags and pauses', () => {
    const table = buildSegmentTable(makeFixture(), fixtureOverrides, fixtureAnalysis());
    const expectedText = [
      'ID    TIME   TEXT                                          FLAGS',
      's001  00:02  Hey everybody, welcome back.',
      's002  00:05  Um, so really first, let me explain clearly.  fillers=1 pause_before=1.8s',
      's003  00:08  I I really mean it.                           stutters=1 pause_before=1.2s',
      's004  00:10  Thanks for watching.                          pause_before=1.0s',
    ].join('\n');

    expect(table.rows).toEqual([
      { id: 's001', time: '00:02', text: 'Hey everybody, welcome back.', flags: '' },
      {
        id: 's002',
        time: '00:05',
        text: 'Um, so really first, let me explain clearly.',
        flags: 'fillers=1 pause_before=1.8s',
      },
      {
        id: 's003',
        time: '00:08',
        text: 'I I really mean it.',
        flags: 'stutters=1 pause_before=1.2s',
      },
      {
        id: 's004',
        time: '00:10',
        text: 'Thanks for watching.',
        flags: 'pause_before=1.0s',
      },
    ]);
    expect(table.header).toBe('ID    TIME   TEXT                                          FLAGS');
    expect(table.text).toBe(expectedText);
    expect(table.sentenceCount).toBe(4);
    expect(table.estimatedTokens).toBe(estimateTokens(expectedText));
    expect(table.rows.every((row) => Object.keys(row).join(',') === 'id,time,text,flags')).toBe(
      true,
    );
  });

  it('prefers non-empty analysis sentences and falls back to transcript or derived spans', () => {
    const transcript: ContextTranscript = {
      words: [
        { id: 'w1', text: 'One.', startUs: 0, endUs: 500_000 },
        { id: 'w2', text: 'Two.', startUs: 1_000_000, endUs: 1_500_000 },
      ],
      sentences: [{ firstWord: 0, id: 's001', lastWord: 1 }],
    };
    const analysis: ContextAnalysis = {
      sentences: [
        { firstWord: 0, id: 's001', lastWord: 0 },
        { firstWord: 1, id: 's002', lastWord: 1 },
      ],
    };

    expect(buildSegmentTable(transcript, {}, analysis).rows.map((row) => row.text)).toEqual([
      'One.',
      'Two.',
    ]);
    expect(buildSegmentTable(transcript, {}).rows.map((row) => row.text)).toEqual(['One. Two.']);
    expect(
      buildSegmentTable(transcript, {}, { sentences: [] }).rows.map((row) => row.text),
    ).toEqual(['One. Two.']);

    const derived: ContextTranscript = { words: transcript.words, sentences: [] };
    expect(buildSegmentTable(derived, {}).rows.map((row) => row.id)).toEqual(['s001', 's002']);
    expect(buildSegmentTable(derived, {}).rows.map((row) => row.text)).toEqual(['One.', 'Two.']);
  });

  it('formats TIME as floored MM:SS with at least two minute digits', () => {
    const transcript: ContextTranscript = {
      words: [
        { id: 'w1', text: 'Early.', startUs: 2_999_999, endUs: 3_000_000 },
        { id: 'w2', text: 'Late.', startUs: 6_303_000_000, endUs: 6_303_500_000 },
      ],
      sentences: [],
    };
    const table = buildSegmentTable(transcript, {});
    expect(table.rows.map((row) => row.time)).toEqual(['00:02', '105:03']);
  });

  it('emits deterministic flags for fillers, stutters and the 0.5s pause threshold', () => {
    const transcript: ContextTranscript = {
      words: [
        { id: 'w1', text: 'Um,', startUs: 0, endUs: 100_000 },
        { id: 'w2', text: 'uh,', startUs: 150_000, endUs: 250_000 },
        { id: 'w3', text: 'I', startUs: 1_250_000, endUs: 1_350_000 },
        { id: 'w4', text: 'A.', startUs: 1_700_000, endUs: 2_200_000 },
        { id: 'w5', text: 'B.', startUs: 2_699_999, endUs: 2_800_000 },
        { id: 'w6', text: 'C.', startUs: 3_300_000, endUs: 3_400_000 },
        { id: 'w7', text: 'D.', startUs: 4_800_000, endUs: 4_900_000 },
      ],
      sentences: [],
    };
    const analysis: ContextAnalysis = {
      sentences: [
        { firstWord: 0, id: 's001', lastWord: 1 },
        { firstWord: 2, id: 's002', lastWord: 2 },
        { firstWord: 3, id: 's003', lastWord: 3 },
        { firstWord: 4, id: 's004', lastWord: 4 },
        { firstWord: 5, id: 's005', lastWord: 5 },
        { firstWord: 6, id: 's006', lastWord: 6 },
      ],
      fillers: [
        { endWord: 0, level: 'standard', startWord: 0 },
        { endWord: 1, level: 'standard', startWord: 1 },
        { endWord: 2, level: 'standard', startWord: 2 },
      ],
      stutters: [{ endWord: 2, startWord: 2 }],
    };

    const table = buildSegmentTable(transcript, {}, analysis);
    expect(table.rows.map((row) => row.flags)).toEqual([
      'fillers=2',
      'fillers=1 stutters=1 pause_before=1.0s',
      '',
      '',
      'pause_before=0.5s',
      'pause_before=1.4s',
    ]);
  });

  it('detects a pause before a sentence from analysis silences as well as word gaps', () => {
    const transcript: ContextTranscript = {
      words: [
        { id: 'w1', text: 'One.', startUs: 0, endUs: 1_000_000 },
        { id: 'w2', text: 'Two.', startUs: 1_100_000, endUs: 1_200_000 },
      ],
      sentences: [],
    };
    const analysis: ContextAnalysis = {
      sentences: [
        { firstWord: 0, id: 's001', lastWord: 0 },
        { firstWord: 1, id: 's002', lastWord: 1 },
      ],
      silences: [{ startUs: 100_000, endUs: 1_100_000 }],
    };
    expect(buildSegmentTable(transcript, {}, analysis).rows[1]?.flags).toBe('pause_before=1.0s');
  });

  it('accepts an @ave/core-style analysis payload structurally', () => {
    const payload = {
      assetId: 'ast_01J00000000000000000000000',
      durationUs: 500_000,
      fillers: [{ endWord: 0, level: 'standard' as const, startWord: 0 }],
      fingerprint: 'f'.repeat(64),
      schemaVersion: 1 as const,
      sentences: [{ firstWord: 0, id: 's001', lastWord: 0 }],
      silences: [{ startUs: 0, endUs: 1_000 }],
      stutters: [{ endWord: 0, startWord: 0 }],
      transcriptId: 'trn_01J00000000000000000000000',
      transcriptParamsHash: 'a'.repeat(64),
    };
    const analysis: ContextAnalysis = payload;
    const transcript: ContextTranscript = {
      words: [{ id: 'w1', text: 'Hi.', startUs: 0, endUs: 500_000 }],
      sentences: [],
    };
    expect(buildSegmentTable(transcript, {}, analysis).rows[0]?.flags).toBe('fillers=1 stutters=1');
  });
});

describe('estimateTokens', () => {
  it('returns Math.ceil(text.length / 4)', () => {
    const samples = ['', 'a', 'abcd', 'abcde', 'Hello, world!', 'नमस्ते दोस्तों', '😀😀'];
    for (const text of samples) {
      expect(estimateTokens(text), text).toBe(Math.ceil(text.length / 4));
    }
    expect(estimateTokens('abcde')).toBe(2);
  });
});

describe('chunkTable', () => {
  it('returns a single chunk for short and empty tables', () => {
    for (const count of [0, 1, 6, 8]) {
      const table = makeSentenceTable(count);
      const chunks = chunkTable(table, 8);
      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toEqual(table);
      expect(chunks[0]?.header).toBe(table.header);
      expect(chunks[0]?.sentenceCount).toBe(count);
      expect(chunks[0]?.estimatedTokens).toBe(estimateTokens(table.text));
    }
  });

  it('overlaps consecutive chunks by exactly five sentences and covers the tail', () => {
    const table = makeSentenceTable(13);
    const chunks = chunkTable(table, 8);

    expect(chunks).toHaveLength(3);
    expect(chunks.map((chunk) => chunk.rows.length)).toEqual([8, 8, 7]);
    expect(chunks.map((chunk) => chunk.rows.map((row) => row.id))).toEqual([
      ['s001', 's002', 's003', 's004', 's005', 's006', 's007', 's008'],
      ['s004', 's005', 's006', 's007', 's008', 's009', 's010', 's011'],
      ['s007', 's008', 's009', 's010', 's011', 's012', 's013'],
    ]);

    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index];
      expect(chunk).toBeDefined();
      if (chunk === undefined) continue;
      expect(chunk.header).toBe(table.header);
      expect(chunk.text.split('\n')[0]).toBe(table.header);
      expect(chunk.sentenceCount).toBe(chunk.rows.length);
      expect(chunk.estimatedTokens).toBe(estimateTokens(chunk.text));
      expect(chunk.text.split('\n')).toHaveLength(chunk.rows.length + 1);
      if (index > 0) {
        const previous = chunks[index - 1];
        expect(previous).toBeDefined();
        const previousIds = new Set((previous?.rows ?? []).map((row) => row.id));
        const overlap = chunk.rows.filter((row) => previousIds.has(row.id));
        expect(overlap).toHaveLength(5);
      }
    }
  });

  it('covers every sentence at least once across window sizes', () => {
    for (let maxSentences = 6; maxSentences <= 11; maxSentences += 1) {
      for (let count = 0; count <= 25; count += 1) {
        const table = makeSentenceTable(count);
        const chunks = chunkTable(table, maxSentences);
        expect(chunks.length, `${count}/${maxSentences}`).toBeGreaterThanOrEqual(1);
        const seen = new Map<string, number>();
        for (const chunk of chunks) {
          expect(chunk.header).toBe(table.header);
          expect(chunk.rows.length).toBeLessThanOrEqual(maxSentences);
          expect(chunk.sentenceCount).toBe(chunk.rows.length);
          expect(chunk.text.startsWith(`${table.header}\n`) || chunk.text === table.header).toBe(
            true,
          );
          for (const row of chunk.rows) {
            expect(row.id.startsWith('s')).toBe(true);
            seen.set(row.id, (seen.get(row.id) ?? 0) + 1);
          }
        }
        if (count <= maxSentences) {
          expect(chunks).toHaveLength(1);
        }
        for (let index = 0; index < count; index += 1) {
          expect(seen.get(`s${String(index + 1).padStart(3, '0')}`)).toBeGreaterThanOrEqual(1);
        }
        expect(chunks[0]?.rows[0]?.id).toBe(count === 0 ? undefined : 's001');
        expect(chunks.at(-1)?.rows.at(-1)?.id).toBe(
          count === 0 ? undefined : `s${String(count).padStart(3, '0')}`,
        );
        for (let index = 1; index < chunks.length; index += 1) {
          const previous = new Set((chunks[index - 1]?.rows ?? []).map((row) => row.id));
          const overlap = (chunks[index]?.rows ?? []).filter((row) => previous.has(row.id));
          expect(overlap, `${count}/${maxSentences}`).toHaveLength(5);
        }
      }
    }
  });

  it('rejects non-integer and <= 5 maxSentences values with AveError E_INTERNAL', () => {
    const table = makeSentenceTable(8);
    const invalid: readonly number[] = [
      5,
      0,
      -1,
      4.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ];
    for (const value of invalid) {
      const error = captureError(() => chunkTable(table, value));
      expect(error.code, String(value)).toBe('E_INTERNAL');
      expect(error.reason, String(value)).toBe('invalid max sentences');
    }
    expect(chunkTable(table, 6)).toHaveLength(3);
  });
});
