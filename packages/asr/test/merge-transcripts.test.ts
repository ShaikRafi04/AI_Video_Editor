import path from 'node:path';
import { AveError, Id } from '@ave/schema';
import { describe, expect, it } from 'vitest';
import {
  mergeChunkTranscripts,
  parseTranscript,
  validateChunkedTranscribeOptions,
  type AudioChunk,
  type ChunkTranscriptInput,
  type Transcript,
} from '../src/index';

const ULID = '01JH8Z3V6K9Q2M4N5P7R8S0T1W';
const ASSET = `ast_${ULID}`;
const ASSET2 = `ast_${ULID.slice(0, -1)}2`;
const TRANSCRIPT_ID = `trn_${ULID}`;

const aveError = (action: () => unknown): AveError => {
  try {
    action();
  } catch (error) {
    if (error instanceof AveError) return error;
    throw error;
  }
  throw new Error('expected an AveError');
};

interface WordDraft {
  text: string;
  startUs: number;
  endUs: number;
  confidence?: number | null;
  speakerId?: string | null;
}

const transcript = (
  words: readonly WordDraft[],
  overrides: Partial<Transcript> = {},
): Transcript => ({
  id: TRANSCRIPT_ID,
  assetId: ASSET,
  language: 'en',
  engine: 'mock',
  paramsHash: 'hash',
  words: words.map((item, index) => ({
    id: `w${index + 1}`,
    text: item.text,
    startUs: item.startUs,
    endUs: item.endUs,
    confidence: item.confidence ?? null,
    speakerId: item.speakerId ?? null,
  })),
  sentences: [],
  ...overrides,
});

const mergedWord = (
  id: string,
  text: string,
  startUs: number,
  endUs: number,
  confidence: number | null = null,
  speakerId: string | null = null,
): Transcript['words'][number] => ({ id, text, startUs, endUs, confidence, speakerId });

describe('mergeChunkTranscripts', () => {
  it('stitches chunks with exact offsets, renumbering and no input mutation', () => {
    const first = transcript([
      { text: 'Hello', startUs: 0, endUs: 500_000 },
      { text: 'world', startUs: 500_000, endUs: 900_000 },
    ]);
    const second = transcript(
      [
        { text: 'again', startUs: 0, endUs: 400_000, confidence: 0.5 },
        { text: 'done', startUs: 400_000, endUs: 800_000 },
      ],
      { language: 'fr', assetId: ASSET2, engine: 'other', paramsHash: 'other hash' },
    );
    const firstSnapshot = structuredClone(first);
    const secondSnapshot = structuredClone(second);
    const merged = mergeChunkTranscripts([
      { transcript: second, offsetUs: 1_000_000 },
      { transcript: first, offsetUs: 0 },
    ]);
    expect(merged).toMatchObject({
      assetId: ASSET,
      language: 'en',
      engine: 'mock',
      paramsHash: 'hash',
      sentences: [],
    });
    expect(merged.id.startsWith('trn_')).toBe(true);
    expect(Id.safeParse(merged.id).success).toBe(true);
    expect(merged.words).toEqual([
      mergedWord('w000001', 'Hello', 0, 500_000),
      mergedWord('w000002', 'world', 500_000, 900_000),
      mergedWord('w000003', 'again', 1_000_000, 1_400_000, 0.5),
      mergedWord('w000004', 'done', 1_400_000, 1_800_000),
    ]);
    expect(first).toEqual(firstSnapshot);
    expect(second).toEqual(secondSnapshot);
    expect(parseTranscript(merged)).toEqual(merged);
  });

  it('trims overlap duplicates on internal boundaries but keeps outer first/last words', () => {
    const first = transcript(
      [
        { text: 'first', startUs: 100_000, endUs: 400_000 },
        { text: 'boundary-early', startUs: 1_950_000, endUs: 2_050_000 },
      ],
      { assetId: ASSET },
    );
    const second = transcript(
      [
        { text: 'overlap-early', startUs: 100_000, endUs: 200_000 },
        { text: 'boundary-late', startUs: 200_000, endUs: 300_000 },
        { text: 'middle', startUs: 500_000, endUs: 900_000 },
        { text: 'overflow-to-next-1', startUs: 2_200_000, endUs: 2_400_000 },
        { text: 'overflow-to-next-2', startUs: 2_400_000, endUs: 2_500_000 },
      ],
      { assetId: ASSET },
    );
    const third = transcript(
      [
        { text: 'overlap-early-2', startUs: 100_000, endUs: 200_000 },
        { text: 'boundary-2', startUs: 200_000, endUs: 300_000 },
        { text: 'late', startUs: 500_000, endUs: 800_000 },
        { text: 'past-core-end', startUs: 2_300_000, endUs: 2_500_000 },
      ],
      { assetId: ASSET },
    );
    const merged = mergeChunkTranscripts([
      { transcript: first, offsetUs: 0, coreStartUs: 500_000, coreEndUs: 2_000_000 },
      {
        transcript: second,
        offsetUs: 1_750_000,
        coreStartUs: 2_000_000,
        coreEndUs: 4_000_000,
      },
      {
        transcript: third,
        offsetUs: 3_750_000,
        coreStartUs: 4_000_000,
        coreEndUs: 6_000_000,
      },
    ]);
    expect(merged.words).toEqual([
      mergedWord('w000001', 'first', 100_000, 400_000),
      mergedWord('w000002', 'boundary-late', 1_950_000, 2_050_000),
      mergedWord('w000003', 'middle', 2_250_000, 2_650_000),
      mergedWord('w000004', 'boundary-2', 3_950_000, 4_050_000),
      mergedWord('w000005', 'late', 4_250_000, 4_550_000),
      mergedWord('w000006', 'past-core-end', 6_050_000, 6_250_000),
    ]);
    expect(parseTranscript(merged)).toEqual(merged);
  });

  it('applies no lower or upper core filter to a single chunk', () => {
    const merged = mergeChunkTranscripts([
      {
        transcript: transcript([
          { text: 'leading', startUs: 0, endUs: 100_000 },
          { text: 'trailing', startUs: 1_000_000, endUs: 1_200_000 },
        ]),
        offsetUs: 100_000,
        coreStartUs: 500_000,
        coreEndUs: 1_000_000,
      },
    ]);
    expect(merged.words.map((item) => [item.text, item.startUs, item.endUs])).toEqual([
      ['leading', 100_000, 200_000],
      ['trailing', 1_100_000, 1_300_000],
    ]);
  });

  it('sorts inputs by offsetUs with stable tie-break and forward-clamps across chunks', () => {
    const laterB = transcript([{ text: 'b', startUs: 0, endUs: 100_000 }], {
      language: 'de',
      assetId: ASSET2,
      engine: 'b-engine',
      paramsHash: 'b-hash',
    });
    const laterA = transcript([{ text: 'a', startUs: 0, endUs: 100_000 }]);
    const laterC = transcript([{ text: 'c', startUs: 0, endUs: 100_000 }]);
    const merged = mergeChunkTranscripts([
      { transcript: laterB, offsetUs: 1_000_000 },
      { transcript: laterA, offsetUs: 2_000_000 },
      { transcript: laterC, offsetUs: 2_000_000 },
    ]);
    expect(merged).toMatchObject({
      language: 'de',
      assetId: ASSET2,
      engine: 'b-engine',
      paramsHash: 'b-hash',
    });
    expect(merged.words).toEqual([
      mergedWord('w000001', 'b', 1_000_000, 1_100_000),
      mergedWord('w000002', 'a', 2_000_000, 2_100_000),
      mergedWord('w000003', 'c', 2_100_000, 2_100_001),
    ]);
    expect(parseTranscript(merged)).toEqual(merged);
  });

  it('applies metadata overrides and preserves word confidence and speakerId', () => {
    const merged = mergeChunkTranscripts(
      [
        {
          transcript: transcript([
            { text: 'Hello', startUs: 0, endUs: 100_000, confidence: 0.75, speakerId: 'speaker-1' },
          ]),
          offsetUs: 0,
        },
        {
          transcript: transcript([{ text: 'world', startUs: 0, endUs: 100_000 }], {
            language: 'fr',
            assetId: ASSET2,
          }),
          offsetUs: 500_000,
        },
      ],
      {
        assetId: ASSET2,
        engine: 'merged-engine',
        paramsHash: 'merged-hash',
        transcriptId: TRANSCRIPT_ID,
        language: 'ja',
      },
    );
    expect(merged).toMatchObject({
      id: TRANSCRIPT_ID,
      assetId: ASSET2,
      engine: 'merged-engine',
      paramsHash: 'merged-hash',
      language: 'ja',
      sentences: [],
    });
    expect(merged.words[0]).toEqual(mergedWord('w000001', 'Hello', 0, 100_000, 0.75, 'speaker-1'));
    expect(merged.words[1]).toEqual(mergedWord('w000002', 'world', 500_000, 600_000));
  });

  it('rejects empty, invalid and overflowing chunk inputs with E_INTERNAL', () => {
    const valid = transcript([{ text: 'SECRET text', startUs: 0, endUs: 100 }]);
    const invalid: unknown[] = [
      [],
      null,
      'nope',
      [{ transcript: valid, offsetUs: -1 }],
      [{ transcript: valid, offsetUs: 1.5 }],
      [{ transcript: valid, offsetUs: Number.NaN }],
      [{ transcript: valid, offsetUs: Number.POSITIVE_INFINITY }],
      [{ transcript: valid, offsetUs: Number.MAX_SAFE_INTEGER + 1 }],
      [{ transcript: valid, offsetUs: 0, coreStartUs: 0 }],
      [{ transcript: valid, offsetUs: 0, coreEndUs: 10 }],
      [{ transcript: valid, offsetUs: 0, coreStartUs: -1, coreEndUs: 10 }],
      [{ transcript: valid, offsetUs: 0, coreStartUs: 10, coreEndUs: 10 }],
      [{ transcript: valid, offsetUs: 0, coreStartUs: 20, coreEndUs: 10 }],
      [{ transcript: valid, offsetUs: 0, coreStartUs: 0.5, coreEndUs: 10 }],
      [{ transcript: valid, offsetUs: 0, coreStartUs: 0, coreEndUs: Number.MAX_SAFE_INTEGER + 1 }],
      [{ transcript: valid, offsetUs: Number.MAX_SAFE_INTEGER }],
    ];
    for (const input of invalid) {
      const error = aveError(() => mergeChunkTranscripts(input as readonly ChunkTranscriptInput[]));
      expect(error).toMatchObject({ code: 'E_INTERNAL', reason: 'invalid chunks' });
      expect(`${error.message}${error.reason ?? ''}`).not.toContain('SECRET');
    }
  });

  it('validates every chunk transcript via parseTranscript with E_ASR_FAILED', () => {
    const malformed = transcript([{ text: 'SECRET text', startUs: 500, endUs: 500 }]);
    for (const input of [
      { transcript: malformed, offsetUs: 0 },
      { transcript: {} as Transcript, offsetUs: 100 },
    ]) {
      const error = aveError(() => mergeChunkTranscripts([input]));
      expect(error).toMatchObject({ code: 'E_ASR_FAILED', reason: 'invalid transcript' });
      expect(error.message).toBe(
        'Transcription failed (provider/local). Try another provider or model.',
      );
      expect(`${error.message}${error.reason ?? ''}`).not.toContain('SECRET');
    }
  });
});

describe('validateChunkedTranscribeOptions', () => {
  const chunk = (overrides: Partial<AudioChunk> = {}): AudioChunk => ({
    path: path.join('audio', 'chunk 001 音频.wav'),
    startUs: 0,
    endUs: 1_000_000,
    ...overrides,
  });
  const validOptions = (overrides: Record<string, unknown> = {}): unknown => ({
    language: 'en',
    signal: new AbortController().signal,
    onProgress: () => {},
    assetId: ASSET,
    paramsHash: 'params hash',
    transcriptId: TRANSCRIPT_ID,
    chunks: [chunk()],
    ...overrides,
  });

  it('accepts valid base fields and ordered chunks including boundary cores', () => {
    const cases: unknown[] = [
      validOptions(),
      validOptions({
        chunks: [
          chunk({ startUs: 0, endUs: 2_000_000, coreStartUs: 0, coreEndUs: 1_990_000 }),
          chunk({
            path: path.join('audio', 'chunk 002 音频.wav'),
            startUs: 1_900_000,
            endUs: 4_000_000,
            coreStartUs: 1_990_000,
            coreEndUs: 3_980_000,
          }),
          chunk({
            startUs: 3_960_000,
            endUs: 4_000_000,
            coreStartUs: 3_980_000,
            coreEndUs: 4_000_000,
          }),
        ],
      }),
      validOptions({
        chunks: [
          chunk({ startUs: 100, endUs: 500, coreStartUs: 100, coreEndUs: 500 }),
          chunk({ startUs: 100, endUs: 600 }),
        ],
        transcriptId: undefined,
      }),
    ];
    for (const options of cases) {
      expect(() => validateChunkedTranscribeOptions(options)).not.toThrow();
    }
  });

  it('rejects invalid base fields with E_INTERNAL invalid transcribe options', () => {
    const invalid: unknown[] = [
      undefined,
      null,
      'nope',
      validOptions({ language: ' ' }),
      validOptions({ signal: undefined }),
      validOptions({ onProgress: 'nope' }),
      validOptions({ assetId: 'SECRET_ast_bad' }),
      validOptions({ paramsHash: '   ' }),
      validOptions({ transcriptId: 'SECRET_bad' }),
      validOptions({ language: ' ', chunks: [] }),
    ];
    for (const options of invalid) {
      const error = aveError(() => validateChunkedTranscribeOptions(options));
      expect(error).toMatchObject({ code: 'E_INTERNAL', reason: 'invalid transcribe options' });
      expect(`${error.message}${error.reason ?? ''}`).not.toContain('SECRET');
    }
  });

  it('rejects invalid, unordered or non-contiguous chunks with E_INTERNAL invalid chunks', () => {
    const invalid: unknown[] = [
      validOptions({ chunks: undefined }),
      validOptions({ chunks: null }),
      validOptions({ chunks: 'nope' }),
      validOptions({ chunks: [] }),
      validOptions({ chunks: [null] }),
      validOptions({ chunks: [{}] }),
      validOptions({ chunks: [{ path: '   ', startUs: 0, endUs: 1 }] }),
      validOptions({ chunks: [{ path: 5, startUs: 0, endUs: 1 }] }),
      validOptions({ chunks: [{ path: 'SECRET path', startUs: 0, endUs: 0 }] }),
      validOptions({ chunks: [chunk({ startUs: -1 })] }),
      validOptions({ chunks: [chunk({ startUs: 1.5 })] }),
      validOptions({ chunks: [chunk({ startUs: Number.NaN })] }),
      validOptions({ chunks: [chunk({ startUs: Number.POSITIVE_INFINITY })] }),
      validOptions({ chunks: [chunk({ endUs: Number.MAX_SAFE_INTEGER + 1 })] }),
      validOptions({ chunks: [chunk({ endUs: 0 })] }),
      validOptions({ chunks: [chunk({ startUs: 500_000, endUs: 500_000 })] }),
      validOptions({ chunks: [chunk({ startUs: 600_000, endUs: 500_000 })] }),
      validOptions({ chunks: [chunk({ coreStartUs: 0 })] }),
      validOptions({ chunks: [chunk({ coreEndUs: 500_000 })] }),
      validOptions({
        chunks: [chunk({ startUs: 100, endUs: 1_000, coreStartUs: 50, coreEndUs: 500 })],
      }),
      validOptions({
        chunks: [chunk({ startUs: 0, endUs: 1_000, coreStartUs: 500, coreEndUs: 500 })],
      }),
      validOptions({
        chunks: [chunk({ startUs: 0, endUs: 1_000, coreStartUs: 400, coreEndUs: 1_001 })],
      }),
      validOptions({
        chunks: [chunk({ startUs: 0, endUs: 1_000, coreStartUs: -1, coreEndUs: 500 })],
      }),
      validOptions({
        chunks: [chunk({ startUs: 0, endUs: 1_000, coreStartUs: 0, coreEndUs: 1.5 })],
      }),
      validOptions({
        chunks: [
          chunk({ startUs: 500_000, endUs: 1_000_000 }),
          chunk({ startUs: 499_999, endUs: 2_000_000 }),
        ],
      }),
      validOptions({
        chunks: [
          chunk({ startUs: 0, endUs: 2_000_000, coreStartUs: 0, coreEndUs: 1_000_000 }),
          chunk({ startUs: 500_000, endUs: 3_000_000, coreStartUs: 900_000, coreEndUs: 2_000_000 }),
        ],
      }),
    ];
    for (const options of invalid) {
      const error = aveError(() => validateChunkedTranscribeOptions(options));
      expect(error).toMatchObject({ code: 'E_INTERNAL', reason: 'invalid chunks' });
      expect(`${error.message}${error.reason ?? ''}`).not.toContain('SECRET');
    }
  });
});
