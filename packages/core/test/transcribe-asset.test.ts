import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AveError, isId, newId } from '@ave/schema';
import type {
  AudioAnalysisOptions,
  EnergyMap,
  ExtractAsrAudioOptions,
  ProbeOptions,
  ProbeResult,
  SplitAudioChunk,
  SplitAudioOptions,
} from '@ave/media';
import {
  MockTranscriber,
  type TranscribeOptions,
  type Transcriber,
  type Transcript,
} from '@ave/asr';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MANIFEST_FILE,
  asrAudioParamsHash,
  canonicalJson,
  chunksParamsHash,
  deriveAssetId,
  deriveTranscriptId,
  energyParamsHash,
  probeParamsHash,
  transcriptParamsHash,
  transcribeAsset,
  type PipelineProgressEvent,
  type TranscribeAssetOptions,
  type TranscribeAssetResult,
} from '../src/index';

const FP = 'b'.repeat(64);
const MODEL = 'mock-model-v1';
const SOURCE = 'source clip नमस्ते.mp4';
const SECRET_LABEL = 'C:\\private\\clip.mp4 sk-secret-label raw';
const SENTINEL = 'C:\\private\\clip नमस्ते.mp4 sk-secret raw provider error';
const TRANSCRIPT_TEXT = 'raw-secret-transcript text';

const PROBE: ProbeResult = {
  container: 'mov,mp4,m4a,3gp,3g2,mj2',
  durationUs: 3_000_000,
  video: {
    width: 640,
    height: 360,
    fps: { num: 30, den: 1 },
    rotationDeg: 0,
    isVfr: false,
    codec: 'h264',
    pixFmt: 'yuv420p',
  },
  audio: { sampleRate: 48_000, channels: 2, codec: 'aac' },
  warnings: [],
};
const PROBE_VIDEO_ONLY: ProbeResult = { ...PROBE, audio: null };
const ENERGY: EnergyMap = { sampleRate: 8000, windowMs: 10, values: [0, -600, -1200] };

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ave transcribe test-नमस्ते '));
  tempDirs.push(root);
  return root;
};

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const errorOf = async (action: () => Promise<unknown>): Promise<AveError> => {
  try {
    await action();
  } catch (error) {
    if (error instanceof AveError) return error;
    throw error;
  }
  throw new Error('expected an AveError');
};

const assertMonotonic = (events: readonly PipelineProgressEvent[]): void => {
  const last = new Map<string, number>();
  for (const event of events) {
    expect(event.progress).toBeGreaterThanOrEqual(0);
    expect(event.progress).toBeLessThanOrEqual(1);
    expect(event.progress).toBeGreaterThanOrEqual(last.get(event.stage) ?? 0);
    last.set(event.stage, event.progress);
  }
};

const assertNoLeak = (error: AveError): void => {
  const serialized = `${error.message}\n${error.reason ?? ''}\n${String(error)}`;
  for (const sentinel of [SENTINEL, SECRET_LABEL, SOURCE, TRANSCRIPT_TEXT, MODEL, 'sk-secret']) {
    expect(serialized).not.toContain(sentinel);
  }
};

const wavBytes = (payload: string): Buffer => {
  const data = Buffer.from(payload, 'utf8');
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.byteLength, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16_000, 24);
  header.writeUInt32LE(32_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.byteLength, 40);
  return Buffer.concat([header, data]);
};

interface StubPlan {
  startUs: number;
  endUs: number;
  coreStartUs: number;
  coreEndUs: number;
}

const SINGLE_PLAN: StubPlan = {
  startUs: 0,
  endUs: 3_000_000,
  coreStartUs: 0,
  coreEndUs: 3_000_000,
};
const TWO_PLANS: readonly StubPlan[] = [
  { startUs: 0, endUs: 2_000_000, coreStartUs: 0, coreEndUs: 1_500_000 },
  { startUs: 1_000_000, endUs: 3_000_000, coreStartUs: 1_500_000, coreEndUs: 3_000_000 },
];

const makeStubs = (
  config: { probe?: ProbeResult; plans?: readonly StubPlan[]; fp?: string } = {},
) => {
  const probeResult = config.probe ?? PROBE;
  const plans = config.plans ?? [SINGLE_PLAN];
  const fingerprint = config.fp ?? FP;
  const calls: string[] = [];
  const seen: {
    probe?: { filePath: string; options: ProbeOptions | undefined };
    extract?: { source: string; outPath: string; options: ExtractAsrAudioOptions | undefined };
    energy?: { source: string; options: AudioAnalysisOptions | undefined };
    split?: { wavPath: string; outDir: string; options: SplitAudioOptions | undefined };
    fingerprint?: string;
  } = {};

  return {
    calls,
    seen,
    fingerprint: async (filePath: string): Promise<string> => {
      calls.push('fingerprint');
      seen.fingerprint = filePath;
      return fingerprint;
    },
    probe: async (filePath: string, options?: ProbeOptions): Promise<ProbeResult> => {
      calls.push('probe');
      seen.probe = { filePath, options };
      return probeResult;
    },
    extractAsrAudio: async (
      source: string,
      outPath: string,
      options?: ExtractAsrAudioOptions,
    ): Promise<void> => {
      calls.push('extractAsrAudio');
      seen.extract = { source, outPath, options };
      options?.onProgress?.(0);
      await writeFile(outPath, wavBytes('asr-audio'));
      options?.onProgress?.(1);
    },
    computeEnergyMap: async (
      source: string,
      options?: AudioAnalysisOptions,
    ): Promise<EnergyMap> => {
      calls.push('computeEnergyMap');
      seen.energy = { source, options };
      return ENERGY;
    },
    splitAudio: async (
      wavPath: string,
      outDir: string,
      options?: SplitAudioOptions,
    ): Promise<SplitAudioChunk[]> => {
      calls.push('splitAudio');
      seen.split = { wavPath, outDir, options };
      options?.onProgress?.(0);
      options?.onProgress?.(0.5);
      const produced: SplitAudioChunk[] = [];
      for (let index = 0; index < plans.length; index += 1) {
        const plan = plans[index];
        if (plan === undefined) throw new Error('missing plan');
        const fileName = `asr.part-${String(index + 1).padStart(3, '0')}.wav`;
        const filePath = path.join(outDir, fileName);
        await writeFile(filePath, wavBytes(`chunk-${index + 1}`));
        produced.push({ ...plan, path: filePath });
      }
      options?.onProgress?.(0.95);
      options?.onProgress?.(1);
      return produced;
    },
  };
};

type Stubs = ReturnType<typeof makeStubs>;

const optionsFor = (
  stubs: Stubs,
  transcriber: Transcriber,
  extra: Partial<TranscribeAssetOptions> = {},
): TranscribeAssetOptions => ({
  transcriber,
  modelLabel: MODEL,
  fingerprint: stubs.fingerprint,
  probe: stubs.probe,
  extractAsrAudio: stubs.extractAsrAudio,
  computeEnergyMap: stubs.computeEnergyMap,
  splitAudio: stubs.splitAudio,
  ...extra,
});

const chunkTranscript = (
  options: TranscribeOptions,
  words: Transcript['words'],
  language = 'en',
): Transcript => ({
  id: newId('trn'),
  assetId: options.assetId,
  language,
  engine: 'stub-asr',
  paramsHash: options.paramsHash,
  words,
  sentences: [],
});

const word = (index: number, text: string, startUs: number, endUs: number) => ({
  id: `w${String(index).padStart(6, '0')}`,
  text,
  startUs,
  endUs,
  confidence: null,
  speakerId: null,
});

const makeTranscriber = (
  responder?: (options: TranscribeOptions, index: number) => Transcript | Promise<Transcript>,
) => {
  const calls: TranscribeOptions[] = [];
  const transcriber: Transcriber = {
    id: 'stub-asr',
    async transcribe(options) {
      const index = calls.length;
      calls.push(options);
      options.onProgress(0);
      const transcript =
        responder?.(options, index) ??
        chunkTranscript(options, [
          word(1, 'hello', 0, 400_000),
          word(2, 'world', 500_000, 900_000),
        ]);
      if (!options.signal.aborted) options.onProgress(1);
      return transcript;
    },
  };
  return { transcriber, calls };
};

const listTempEntries = async (outDir: string): Promise<string[]> =>
  (await readdir(outDir)).filter((name) => name.startsWith('.tmp-'));

const readManifest = async (dir: string) =>
  JSON.parse(await readFile(path.join(dir, MANIFEST_FILE), 'utf8')) as {
    assetFingerprint: string;
    dependencies: string[];
    files: { bytes: number; name: string }[];
    formatVersion: number;
    kind: string;
    paramsHash: string;
  };

const snapshotFiles = async (
  outDir: string,
): Promise<Record<string, { mtimeMs: number; size: number; bytes: string }>> => {
  const snapshot: Record<string, { mtimeMs: number; size: number; bytes: string }> = {};
  for (const entry of await readdir(outDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(outDir, entry.name);
    for (const name of (await readdir(dir)).sort()) {
      const filePath = path.join(dir, name);
      const info = await stat(filePath);
      snapshot[`${entry.name}/${name}`] = {
        mtimeMs: info.mtimeMs,
        size: info.size,
        bytes: (await readFile(filePath)).toString('base64'),
      };
    }
  }
  return snapshot;
};

const forbidden = async (): Promise<never> => {
  throw new Error(SENTINEL);
};

const forbiddenTranscriber = (): Transcriber => ({
  id: 'stub-asr',
  transcribe: forbidden as () => Promise<Transcript>,
});

describe('transcription params hashes', () => {
  it('computes deterministic phrase-aware hashes and validates stage params', () => {
    const asr = asrAudioParamsHash(FP);
    const chunks = chunksParamsHash(FP);
    const transcript = transcriptParamsHash(FP, {
      transcriberId: 'mock',
      modelLabel: MODEL,
    });
    expect(asr).toMatch(/^[a-f0-9]{64}$/);
    expect(chunks).toBe(chunksParamsHash(FP, 24_000_000));
    expect(transcript).toBe(
      transcriptParamsHash(FP, {
        transcriberId: 'mock',
        modelLabel: MODEL,
        language: 'auto',
        maxChunkBytes: 24_000_000,
      }),
    );
    expect(chunksParamsHash(FP, 365)).not.toBe(chunks);
    expect(chunksParamsHash(FP, 0xffff_ffff)).not.toBe(chunks);
    expect(transcriptParamsHash(FP, { transcriberId: 'other', modelLabel: MODEL })).not.toBe(
      transcript,
    );
    expect(transcriptParamsHash(FP, { transcriberId: 'mock', modelLabel: 'other-model' })).not.toBe(
      transcript,
    );
    expect(
      transcriptParamsHash(FP, { transcriberId: 'mock', modelLabel: 'whisper-large-v3' }),
    ).toMatch(/^[a-f0-9]{64}$/);
    expect(
      transcriptParamsHash(FP, { transcriberId: 'mock', modelLabel: MODEL, language: 'en' }),
    ).not.toBe(transcript);
    expect(
      transcriptParamsHash(FP, {
        transcriberId: 'mock',
        modelLabel: MODEL,
        maxChunkBytes: 1_000_000,
      }),
    ).not.toBe(transcript);
    expect(
      transcriptParamsHash('c'.repeat(64), { transcriberId: 'mock', modelLabel: MODEL }),
    ).not.toBe(transcript);

    for (const bad of [0, 364, -1, 1.5, Number.NaN, 0x1_0000_0000, '24000000']) {
      let caught: unknown;
      try {
        chunksParamsHash(FP, bad as unknown as number);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AveError);
      const error = caught as AveError;
      expect(error.code).toBe('E_INTERNAL');
      expect(error.message).toBe('Invalid transcribe options');
      expect(error.reason).toBe('invalid transcribe options');
      assertNoLeak(error);
    }
  });

  it('rejects invalid hash inputs without echoing values', async () => {
    const badInputs: unknown[] = [
      null,
      [],
      { transcriberId: ' ', modelLabel: MODEL },
      { transcriberId: 'mock', modelLabel: '   ' },
      { transcriberId: 'mock', modelLabel: SECRET_LABEL },
      { transcriberId: 'mock', modelLabel: MODEL, language: '  ' },
      { transcriberId: 'mock', modelLabel: MODEL, maxChunkBytes: 364 },
      { transcriberId: 'mock', modelLabel: MODEL, maxChunkBytes: 0x1_0000_0000 },
    ];
    for (const value of badInputs) {
      let caught: unknown;
      try {
        transcriptParamsHash(FP, value as never);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AveError);
      const error = caught as AveError;
      expect(error.code).toBe('E_INTERNAL');
      expect(error.message).toBe('Invalid transcribe options');
      expect(error.reason).toBe('invalid transcribe options');
      assertNoLeak(error);
    }
    const badChunk = await errorOf(async () => chunksParamsHash(FP, 364));
    expect(badChunk.message).toBe('Invalid transcribe options');
    expect(badChunk.reason).toBe('invalid transcribe options');
  });
});

describe('transcribeAsset orchestration', () => {
  it('transcribes one chunk, publishes canonical artifacts and deterministic IDs', async () => {
    const outDir = await makeTempDir();
    const stubs = makeStubs();
    const { transcriber, calls } = makeTranscriber();
    const controller = new AbortController();
    const progress: PipelineProgressEvent[] = [];
    const result = await transcribeAsset(
      SOURCE,
      outDir,
      optionsFor(stubs, transcriber, {
        signal: controller.signal,
        onProgress: (event) => progress.push(event),
      }),
    );

    const transcriptHash = transcriptParamsHash(FP, {
      transcriberId: 'stub-asr',
      modelLabel: MODEL,
    });
    const asrHash = asrAudioParamsHash(FP);
    const chunksHash = chunksParamsHash(FP);
    const energyHash = energyParamsHash(FP);
    const probeHash = probeParamsHash(FP);
    const assetId = deriveAssetId(FP);
    const transcriptId = deriveTranscriptId(FP, transcriptHash);

    expect(result.status).toBe('transcribed');
    expect(result.reused).toBe(false);
    expect(result.assetId).toBe(assetId);
    expect(isId('ast', result.assetId)).toBe(true);
    expect(result.fingerprint).toBe(FP);
    expect(result.transcriptId).toBe(transcriptId);
    expect(isId('trn', result.transcriptId)).toBe(true);
    expect(result.probe).toEqual(PROBE);
    expect(result.transcript).toMatchObject({
      id: transcriptId,
      assetId,
      language: 'en',
      engine: 'stub-asr',
      paramsHash: transcriptHash,
      sentences: [],
    });
    expect(
      result.transcript.words.map((item) => [item.id, item.text, item.startUs, item.endUs]),
    ).toEqual([
      ['w000001', 'hello', 0, 400_000],
      ['w000002', 'world', 500_000, 900_000],
    ]);

    expect(stubs.calls).toEqual([
      'fingerprint',
      'probe',
      'extractAsrAudio',
      'computeEnergyMap',
      'splitAudio',
    ]);
    expect(stubs.seen.probe?.options?.signal).toBe(controller.signal);
    expect(stubs.seen.extract?.source).toBe(SOURCE);
    expect(stubs.seen.extract?.options?.probe).toEqual(PROBE);
    expect(stubs.seen.extract?.options?.signal).toBe(controller.signal);
    expect(stubs.seen.energy?.source).toBe(SOURCE);
    expect(stubs.seen.energy?.options?.probe).toEqual(PROBE);
    expect(stubs.seen.energy?.options?.signal).toBe(controller.signal);
    expect(stubs.seen.split?.options?.maxBytes).toBe(24_000_000);
    expect(stubs.seen.split?.options?.energyMap).toEqual(ENERGY);
    expect(stubs.seen.split?.options?.signal).toBe(controller.signal);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      audioPath: path.join(outDir, `${FP}.chunks.${chunksHash}`, 'asr.part-001.wav'),
      language: 'auto',
      assetId,
      paramsHash: transcriptHash,
    });
    expect(calls[0]?.signal).toBe(controller.signal);
    expect(calls[0]?.transcriptId).toBeUndefined();

    expect(result.asrAudio).toMatchObject({ paramsHash: asrHash, reused: false });
    expect(result.asrAudio?.filePath).toBe(path.join(outDir, `${FP}.asr.${asrHash}`, 'asr.wav'));
    expect(result.chunks).toMatchObject({ paramsHash: chunksHash, reused: false, filePath: null });
    expect(result.chunks?.files).toEqual([
      path.join(outDir, `${FP}.chunks.${chunksHash}`, 'asr.part-001.wav'),
      path.join(outDir, `${FP}.chunks.${chunksHash}`, 'chunks.json'),
    ]);
    expect(result.transcriptArtifact).toMatchObject({
      paramsHash: transcriptHash,
      dir: path.join(outDir, `${FP}.transcript.${transcriptHash}`),
      reused: false,
    });
    expect(result.transcriptArtifact.filePath).toBe(
      path.join(outDir, `${FP}.transcript.${transcriptHash}`, 'transcript.json'),
    );

    const transcriptRaw = await readFile(result.transcriptArtifact.filePath ?? '', 'utf8');
    expect(transcriptRaw).toBe(canonicalJson(result.transcript));
    expect(transcriptRaw.startsWith('{"assetId":')).toBe(true);
    const chunksRaw = await readFile(
      path.join(outDir, `${FP}.chunks.${chunksHash}`, 'chunks.json'),
      'utf8',
    );
    expect(chunksRaw).toBe(
      '{"chunks":[{"coreEndUs":3000000,"coreStartUs":0,"endUs":3000000,"fileName":"asr.part-001.wav","startUs":0}]}',
    );
    expect(await readManifest(result.asrAudio?.dir ?? '')).toMatchObject({
      kind: 'asr',
      paramsHash: asrHash,
      dependencies: [probeHash],
    });
    expect(await readManifest(result.chunks?.dir ?? '')).toMatchObject({
      kind: 'chunks',
      paramsHash: chunksHash,
      dependencies: [asrHash, energyHash].sort(),
    });
    expect(await readManifest(result.transcriptArtifact.dir)).toMatchObject({
      kind: 'transcript',
      paramsHash: transcriptHash,
      dependencies: [chunksHash],
    });
    for (const dir of [
      result.asrAudio?.dir,
      result.chunks?.dir,
      result.transcriptArtifact.dir,
      path.join(outDir, `${FP}.probe.${probeHash}`),
      path.join(outDir, `${FP}.energy.${energyHash}`),
    ]) {
      if (dir === undefined) continue;
      const manifest = await readFile(path.join(dir, MANIFEST_FILE), 'utf8');
      for (const leaked of [
        SOURCE,
        MODEL,
        SECRET_LABEL,
        SENTINEL,
        TRANSCRIPT_TEXT,
        'sk-secret',
        'auto',
      ]) {
        expect(manifest).not.toContain(leaked);
      }
    }
    expect(await listTempEntries(outDir)).toEqual([]);
    assertMonotonic(progress);
    for (const stage of [
      'fingerprint',
      'probe',
      'asr-audio',
      'energy',
      'chunks',
      'transcribe',
      'transcript',
    ]) {
      expect(progress.some((event) => event.stage === stage && event.status === 'start')).toBe(
        true,
      );
      expect(progress.some((event) => event.stage === stage && event.status === 'done')).toBe(true);
    }
    const transcribeValues = progress
      .filter((event) => event.stage === 'transcribe')
      .map((event) => event.progress);
    expect(transcribeValues).toContain(0);
    expect(transcribeValues.at(-1)).toBe(1);
  }, 20_000);

  it('uses MockTranscriber, preserves provider language and maps single-chunk progress', async () => {
    const outDir = await makeTempDir();
    const stubs = makeStubs();
    const mock = new MockTranscriber({
      text: 'hello नमस्ते world',
      id: 'mock-asr',
      defaultLanguage: 'hi',
    });
    const progress: PipelineProgressEvent[] = [];
    const result = await transcribeAsset(
      SOURCE,
      outDir,
      optionsFor(stubs, mock, { onProgress: (event) => progress.push(event) }),
    );
    expect(result.transcript.language).toBe('hi');
    expect(result.transcript.engine).toBe('mock-asr');
    expect(result.transcript.words.map((item) => item.text)).toEqual(['hello', 'नमस्ते', 'world']);
    expect(result.transcript.words.map((item) => item.startUs)).toEqual([0, 500_000, 1_000_000]);
    expect(result.transcript.sentences).toEqual([]);
    const transcribeEvents = progress.filter((event) => event.stage === 'transcribe');
    expect(transcribeEvents[0]?.progress).toBe(0);
    expect(transcribeEvents.at(-1)?.progress).toBe(1);
    expect(transcribeEvents.at(-1)?.status).toBe('done');
    expect(result.transcript.paramsHash).toBe(
      transcriptParamsHash(FP, { transcriberId: 'mock-asr', modelLabel: MODEL }),
    );
  }, 20_000);

  it('merges multiple chunks with overlap trimming and per-chunk progress', async () => {
    const outDir = await makeTempDir();
    const stubs = makeStubs({ plans: TWO_PLANS });
    const progress: PipelineProgressEvent[] = [];
    const { transcriber, calls } = makeTranscriber((options, index) => {
      if (index === 0) {
        return chunkTranscript(options, [
          word(1, 'hello', 0, 500_000),
          word(2, 'keep', 1_300_000, 1_600_000),
          word(3, 'late', 1_600_000, 1_900_000),
        ]);
      }
      return chunkTranscript(options, [
        word(1, 'dup', 300_000, 600_000),
        word(2, 'world', 700_000, 1_200_000),
      ]);
    });
    const result = await transcribeAsset(
      SOURCE,
      outDir,
      optionsFor(stubs, transcriber, {
        language: 'auto',
        onProgress: (event) => progress.push(event),
      }),
    );
    const transcriptHash = transcriptParamsHash(FP, {
      transcriberId: 'stub-asr',
      modelLabel: MODEL,
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.audioPath).toContain('asr.part-001.wav');
    expect(calls[1]?.audioPath).toContain('asr.part-002.wav');
    expect(result.transcript.words).toEqual([
      {
        id: 'w000001',
        text: 'hello',
        startUs: 0,
        endUs: 500_000,
        confidence: null,
        speakerId: null,
      },
      {
        id: 'w000002',
        text: 'keep',
        startUs: 1_300_000,
        endUs: 1_600_000,
        confidence: null,
        speakerId: null,
      },
      {
        id: 'w000003',
        text: 'world',
        startUs: 1_700_000,
        endUs: 2_200_000,
        confidence: null,
        speakerId: null,
      },
    ]);
    expect(result.transcript).toMatchObject({
      id: deriveTranscriptId(FP, transcriptHash),
      assetId: deriveAssetId(FP),
      language: 'en',
      engine: 'stub-asr',
      paramsHash: transcriptHash,
      sentences: [],
    });
    const transcribeEvents = progress.filter((event) => event.stage === 'transcribe');
    assertMonotonic(transcribeEvents);
    expect(transcribeEvents.some((event) => event.progress === 0.5)).toBe(true);
    expect(transcribeEvents.at(-1)?.progress).toBe(1);
    const chunksRaw = await readFile(path.join(result.chunks?.dir ?? '', 'chunks.json'), 'utf8');
    expect(chunksRaw).toBe(
      canonicalJson({
        chunks: [
          {
            coreEndUs: 1_500_000,
            coreStartUs: 0,
            endUs: 2_000_000,
            fileName: 'asr.part-001.wav',
            startUs: 0,
          },
          {
            coreEndUs: 3_000_000,
            coreStartUs: 1_500_000,
            endUs: 3_000_000,
            fileName: 'asr.part-002.wav',
            startUs: 1_000_000,
          },
        ],
      }),
    );
  }, 20_000);

  it('reuses a valid transcript with zero media or transcriber work', async () => {
    const outDir = await makeTempDir();
    const firstStubs = makeStubs();
    const first = makeTranscriber();
    const initial = await transcribeAsset(
      SOURCE,
      outDir,
      optionsFor(firstStubs, first.transcriber),
    );
    const before = await snapshotFiles(outDir);
    const progress: PipelineProgressEvent[] = [];
    const fingerprintCalls: string[] = [];
    const result = await transcribeAsset(SOURCE, outDir, {
      transcriber: forbiddenTranscriber(),
      modelLabel: MODEL,
      fingerprint: async (filePath) => {
        fingerprintCalls.push(filePath);
        return FP;
      },
      probe: forbidden as never,
      extractAsrAudio: forbidden as never,
      computeEnergyMap: forbidden as never,
      splitAudio: forbidden as never,
      onProgress: (event) => progress.push(event),
    });
    expect(fingerprintCalls).toEqual([SOURCE]);
    expect(result.status).toBe('reused');
    expect(result.reused).toBe(true);
    expect(result.transcript).toEqual(initial.transcript);
    expect(result.probe).toBeNull();
    expect(result.asrAudio).toBeNull();
    expect(result.chunks).toBeNull();
    expect(result.transcriptArtifact).toMatchObject({
      dir: initial.transcriptArtifact.dir,
      paramsHash: initial.transcriptArtifact.paramsHash,
      reused: true,
      files: [initial.transcriptArtifact.filePath],
      filePath: initial.transcriptArtifact.filePath,
    });
    expect(await snapshotFiles(outDir)).toEqual(before);
    expect(progress).toContainEqual({ stage: 'transcript', status: 'reused', progress: 1 });
    for (const stage of ['probe', 'asr-audio', 'energy', 'chunks', 'transcribe']) {
      expect(progress.some((event) => event.stage === stage)).toBe(false);
    }
    assertMonotonic(progress);
  }, 20_000);

  it('reuses probe, asr and chunks when modelLabel or language changes', async () => {
    const outDir = await makeTempDir();
    const firstStubs = makeStubs();
    const first = makeTranscriber();
    const initial = await transcribeAsset(
      SOURCE,
      outDir,
      optionsFor(firstStubs, first.transcriber),
    );
    const before = await snapshotFiles(outDir);
    const secondStubs = makeStubs();
    const second = makeTranscriber();
    const progress: PipelineProgressEvent[] = [];
    const secondResult = await transcribeAsset(
      SOURCE,
      outDir,
      optionsFor(secondStubs, second.transcriber, {
        modelLabel: 'other-model',
        onProgress: (event) => progress.push(event),
      }),
    );
    expect(secondStubs.calls).toEqual(['fingerprint']);
    expect(second.calls).toHaveLength(1);
    expect(secondResult.status).toBe('transcribed');
    expect(secondResult.reused).toBe(false);
    expect(secondResult.transcriptArtifact.paramsHash).not.toBe(
      initial.transcriptArtifact.paramsHash,
    );
    expect(secondResult.transcriptId).not.toBe(initial.transcriptId);
    expect(secondResult.asrAudio?.reused).toBe(true);
    expect(secondResult.chunks?.reused).toBe(true);
    for (const reusedStage of ['probe', 'asr-audio', 'chunks']) {
      expect(progress).toContainEqual({ stage: reusedStage, status: 'reused', progress: 1 });
    }
    expect(progress.some((event) => event.stage === 'energy')).toBe(false);
    const afterSecond = await snapshotFiles(outDir);
    for (const [key, value] of Object.entries(before)) {
      expect(afterSecond[key]).toEqual(value);
    }
    const thirdStubs = makeStubs();
    const third = makeTranscriber();
    const thirdResult = await transcribeAsset(
      SOURCE,
      outDir,
      optionsFor(thirdStubs, third.transcriber, {
        modelLabel: 'other-model',
        language: 'en',
      }),
    );
    expect(thirdStubs.calls).toEqual(['fingerprint']);
    expect(third.calls).toHaveLength(1);
    expect(third.calls[0]?.language).toBe('en');
    expect(thirdResult.transcriptArtifact.paramsHash).not.toBe(
      secondResult.transcriptArtifact.paramsHash,
    );
    expect(await snapshotFiles(outDir)).toMatchObject(afterSecond);
  }, 20_000);

  it('regenerates a corrupt cached transcript payload', async () => {
    const outDir = await makeTempDir();
    const firstStubs = makeStubs();
    const first = makeTranscriber();
    const initial = await transcribeAsset(
      SOURCE,
      outDir,
      optionsFor(firstStubs, first.transcriber),
    );
    const payloadPath = initial.transcriptArtifact.filePath ?? '';
    const raw = await readFile(payloadPath, 'utf8');
    const expectedAssetId = JSON.stringify(initial.assetId);
    const corruptedAssetId = `${initial.assetId.slice(0, -1)}${initial.assetId.endsWith('A') ? 'B' : 'A'}`;
    const corrupted = raw.replace(
      `"assetId":${expectedAssetId}`,
      `"assetId":"${corruptedAssetId}"`,
    );
    expect(corrupted).not.toBe(raw);
    expect(corrupted.length).toBe(raw.length);
    await writeFile(payloadPath, corrupted, 'utf8');
    const secondStubs = makeStubs();
    const second = makeTranscriber();
    const result = await transcribeAsset(
      SOURCE,
      outDir,
      optionsFor(secondStubs, second.transcriber),
    );
    expect(secondStubs.calls).toEqual(['fingerprint']);
    expect(second.calls).toHaveLength(1);
    expect(result.status).toBe('transcribed');
    expect(result.reused).toBe(false);
    expect(result.transcriptArtifact.reused).toBe(false);
    expect(await readFile(payloadPath, 'utf8')).toBe(canonicalJson(initial.transcript));
    expect(await listTempEntries(outDir)).toEqual([]);
  }, 20_000);

  it('regenerates corrupt chunks metadata while reusing probe, asr and energy', async () => {
    const outDir = await makeTempDir();
    const firstStubs = makeStubs();
    const first = makeTranscriber();
    const initial = await transcribeAsset(
      SOURCE,
      outDir,
      optionsFor(firstStubs, first.transcriber),
    );
    const chunksPath = path.join(initial.chunks?.dir ?? '', 'chunks.json');
    const raw = await readFile(chunksPath, 'utf8');
    const corrupted = raw.replace('"coreEndUs":3000000', '"coreEndUs":2999999');
    expect(corrupted).not.toBe(raw);
    expect(corrupted.length).toBe(raw.length);
    await writeFile(chunksPath, corrupted, 'utf8');
    const secondStubs = makeStubs();
    const second = makeTranscriber();
    const result = await transcribeAsset(
      SOURCE,
      outDir,
      optionsFor(secondStubs, second.transcriber, { modelLabel: 'other-model' }),
    );
    expect(secondStubs.calls).toEqual(['fingerprint', 'splitAudio']);
    expect(second.calls).toHaveLength(1);
    expect(result.chunks?.reused).toBe(false);
    expect(result.asrAudio?.reused).toBe(true);
    expect(result.probe).not.toBeNull();
    expect(result.transcriptArtifact.reused).toBe(false);
    expect(await readFile(chunksPath, 'utf8')).toBe(
      canonicalJson({
        chunks: [
          {
            coreEndUs: 3_000_000,
            coreStartUs: 0,
            endUs: 3_000_000,
            fileName: 'asr.part-001.wav',
            startUs: 0,
          },
        ],
      }),
    );
    expect(await listTempEntries(outDir)).toEqual([]);
  }, 20_000);

  it('rejects video-only sources without extracting audio or calling the transcriber', async () => {
    const outDir = await makeTempDir();
    const stubs = makeStubs({ probe: PROBE_VIDEO_ONLY });
    const { transcriber, calls } = makeTranscriber();
    const error = await errorOf(() =>
      transcribeAsset(SOURCE, outDir, optionsFor(stubs, transcriber)),
    );
    expect(error.code).toBe('E_MEDIA_UNSUPPORTED');
    expect(error.reason).toBe('no audio stream');
    expect(stubs.calls).toEqual(['fingerprint', 'probe']);
    expect(calls).toHaveLength(0);
    const dirs = await readdir(outDir);
    expect(dirs.some((name) => name.includes('.asr.'))).toBe(false);
    expect(dirs.some((name) => name.includes('.chunks.'))).toBe(false);
    expect(dirs.some((name) => name.includes('.transcript.'))).toBe(false);
    expect(dirs.some((name) => name.includes('.energy.'))).toBe(false);
    expect(await listTempEntries(outDir)).toEqual([]);
  }, 20_000);

  it('applies maxChunkBytes and language options to chunking and transcription', async () => {
    const outDir = await makeTempDir();
    const stubs = makeStubs({ plans: TWO_PLANS });
    const { transcriber, calls } = makeTranscriber();
    const result = await transcribeAsset(
      SOURCE,
      outDir,
      optionsFor(stubs, transcriber, { language: 'hi', maxChunkBytes: 1_000_000 }),
    );
    expect(stubs.seen.split?.options?.maxBytes).toBe(1_000_000);
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.language === 'hi')).toBe(true);
    expect(result.chunks?.dir).toContain(chunksParamsHash(FP, 1_000_000));
    expect(result.transcriptArtifact.dir).toContain(
      transcriptParamsHash(FP, {
        transcriberId: 'stub-asr',
        modelLabel: MODEL,
        language: 'hi',
        maxChunkBytes: 1_000_000,
      }),
    );
  }, 20_000);
});

describe('transcribeAsset cancellation', () => {
  it('rejects a pre-aborted call before fingerprinting or writing', async () => {
    const outDir = await makeTempDir();
    const controller = new AbortController();
    controller.abort();
    const stubs = makeStubs();
    const { transcriber, calls } = makeTranscriber();
    const error = await errorOf(() =>
      transcribeAsset(
        SOURCE,
        outDir,
        optionsFor(stubs, transcriber, { signal: controller.signal }),
      ),
    );
    expect(error.code).toBe('E_CANCELLED');
    expect(stubs.calls).toEqual([]);
    expect(calls).toHaveLength(0);
    expect(await readdir(outDir)).toEqual([]);
  });

  it('returns E_CANCELLED with no staging residue when aborted during extraction', async () => {
    const outDir = await makeTempDir();
    const stubs = makeStubs();
    const controller = new AbortController();
    const { transcriber, calls } = makeTranscriber();
    const error = await errorOf(() =>
      transcribeAsset(
        SOURCE,
        outDir,
        optionsFor(stubs, transcriber, {
          signal: controller.signal,
          extractAsrAudio: async (_source, outPath) => {
            await writeFile(`${outPath}.tmp`, 'partial', 'utf8');
            controller.abort();
            throw new Error(SENTINEL);
          },
        }),
      ),
    );
    expect(error.code).toBe('E_CANCELLED');
    expect(calls).toHaveLength(0);
    expect(await listTempEntries(outDir)).toEqual([]);
    const dirs = await readdir(outDir);
    expect(dirs.some((name) => name.includes('.asr.'))).toBe(false);
  }, 20_000);

  it('stops between chunks when aborted mid-transcription', async () => {
    const outDir = await makeTempDir();
    const stubs = makeStubs({ plans: TWO_PLANS });
    const controller = new AbortController();
    const { transcriber, calls } = makeTranscriber((options, index) => {
      if (index === 0) controller.abort();
      return chunkTranscript(options, [word(1, 'hello', 0, 400_000)]);
    });
    const error = await errorOf(() =>
      transcribeAsset(
        SOURCE,
        outDir,
        optionsFor(stubs, transcriber, { signal: controller.signal }),
      ),
    );
    expect(error.code).toBe('E_CANCELLED');
    expect(calls).toHaveLength(1);
    expect(await listTempEntries(outDir)).toEqual([]);
    const dirs = await readdir(outDir);
    expect(dirs.some((name) => name.includes('.transcript.'))).toBe(false);
  }, 20_000);

  it('cancels before publishing when aborted at transcribe completion', async () => {
    const outDir = await makeTempDir();
    const stubs = makeStubs();
    const controller = new AbortController();
    const { transcriber } = makeTranscriber();
    const progress: PipelineProgressEvent[] = [];
    const error = await errorOf(() =>
      transcribeAsset(
        SOURCE,
        outDir,
        optionsFor(stubs, transcriber, {
          signal: controller.signal,
          onProgress: (event) => {
            progress.push(event);
            if (event.stage === 'transcribe' && event.progress === 1) controller.abort();
          },
        }),
      ),
    );
    expect(error.code).toBe('E_CANCELLED');
    expect(await listTempEntries(outDir)).toEqual([]);
    const dirs = await readdir(outDir);
    expect(dirs.some((name) => name.includes('.transcript.'))).toBe(false);
    expect(progress.some((event) => event.stage === 'transcript' && event.status === 'done')).toBe(
      false,
    );
  }, 20_000);
});

describe('transcribeAsset validation and errors', () => {
  it('rejects invalid arguments upfront with fixed E_INTERNAL and zero leakage', async () => {
    const outDir = await makeTempDir();
    const stubs = makeStubs();
    const { transcriber } = makeTranscriber();
    const valid = optionsFor(stubs, transcriber);
    const invalidCalls: (() => Promise<TranscribeAssetResult>)[] = [
      () => transcribeAsset('', outDir, valid),
      () => transcribeAsset('   ', outDir, valid),
      () => transcribeAsset('bad\0path', outDir, valid),
      () => transcribeAsset(SOURCE, '', valid),
      () => transcribeAsset(SOURCE, 'bad\0out', valid),
      () => transcribeAsset(SOURCE, outDir, null as never),
      () => transcribeAsset(SOURCE, outDir, [] as never),
      () => transcribeAsset(SOURCE, outDir, { ...valid, transcriber: null as never }),
      () =>
        transcribeAsset(SOURCE, outDir, {
          ...valid,
          transcriber: {
            id: ' ',
            transcribe: async () => {
              throw new Error();
            },
          },
        }),
      () =>
        transcribeAsset(SOURCE, outDir, {
          ...valid,
          transcriber: { id: 'x', transcribe: 'no' as never },
        }),
      () => transcribeAsset(SOURCE, outDir, { ...valid, modelLabel: '' }),
      () => transcribeAsset(SOURCE, outDir, { ...valid, modelLabel: '   ' }),
      () => transcribeAsset(SOURCE, outDir, { ...valid, modelLabel: SECRET_LABEL }),
      () =>
        transcribeAsset(SOURCE, outDir, { ...valid, modelLabel: 'https://secret.example/model' }),
      () => transcribeAsset(SOURCE, outDir, { ...valid, modelLabel: 'sk-secret-token-123' }),
      () => transcribeAsset(SOURCE, outDir, { ...valid, modelLabel: 'api_key_model' }),
      () => transcribeAsset(SOURCE, outDir, { ...valid, modelLabel: 'a'.repeat(129) }),
      () => transcribeAsset(SOURCE, outDir, { ...valid, modelLabel: 'bad\nlabel' }),
      () => transcribeAsset(SOURCE, outDir, { ...valid, language: '' }),
      () => transcribeAsset(SOURCE, outDir, { ...valid, language: '   ' }),
      () => transcribeAsset(SOURCE, outDir, { ...valid, language: 123 as never }),
      () => transcribeAsset(SOURCE, outDir, { ...valid, language: 'en\0' }),
      () => transcribeAsset(SOURCE, outDir, { ...valid, maxChunkBytes: 364 }),
      () => transcribeAsset(SOURCE, outDir, { ...valid, maxChunkBytes: 0x1_0000_0000 }),
      () => transcribeAsset(SOURCE, outDir, { ...valid, maxChunkBytes: 1.5 }),
      () => transcribeAsset(SOURCE, outDir, { ...valid, maxChunkBytes: Number.NaN }),
      () => transcribeAsset(SOURCE, outDir, { ...valid, signal: {} as never }),
      () => transcribeAsset(SOURCE, outDir, { ...valid, onProgress: 'no' as never }),
      () => transcribeAsset(SOURCE, outDir, { ...valid, fingerprint: 'no' as never }),
      () => transcribeAsset(SOURCE, outDir, { ...valid, probe: 'no' as never }),
      () => transcribeAsset(SOURCE, outDir, { ...valid, extractAsrAudio: 'no' as never }),
      () => transcribeAsset(SOURCE, outDir, { ...valid, computeEnergyMap: 'no' as never }),
      () => transcribeAsset(SOURCE, outDir, { ...valid, splitAudio: 'no' as never }),
    ];
    for (const action of invalidCalls) {
      const error = await errorOf(action);
      expect(error.code).toBe('E_INTERNAL');
      expect(error.message).toBe('Invalid transcribe options');
      expect(error.reason).toBe('invalid transcribe options');
      assertNoLeak(error);
    }
    expect(stubs.calls).toEqual([]);
    expect(await readdir(outDir)).toEqual([]);
  });

  it('maps unexpected transcriber failures to fixed E_ASR_FAILED without leaking', async () => {
    const outDir = await makeTempDir();
    const stubs = makeStubs();
    const transcriber: Transcriber = {
      id: 'broken',
      transcribe: async () => {
        throw new Error(SENTINEL);
      },
    };
    const error = await errorOf(() =>
      transcribeAsset(SOURCE, outDir, optionsFor(stubs, transcriber)),
    );
    expect(error.code).toBe('E_ASR_FAILED');
    expect(error.message).toBe(
      'Transcription failed (provider/local). Try another provider or model.',
    );
    expect(error.reason).toBe('transcription failed');
    assertNoLeak(error);
    expect(await listTempEntries(outDir)).toEqual([]);
    const dirs = await readdir(outDir);
    expect(dirs.some((name) => name.includes('.transcript.'))).toBe(false);
  }, 20_000);

  it('rejects invalid returned transcripts without leaking transcript text', async () => {
    const outDir = await makeTempDir();
    const stubs = makeStubs();
    const transcriber: Transcriber = {
      id: 'bad-transcript',
      transcribe: async (options) =>
        chunkTranscript(options, [
          { ...word(1, TRANSCRIPT_TEXT, 500_000, 600_000), confidence: null },
          { ...word(2, 'overlap', 500_000, 700_000), confidence: null },
        ]),
    };
    const error = await errorOf(() =>
      transcribeAsset(SOURCE, outDir, optionsFor(stubs, transcriber)),
    );
    expect(error.code).toBe('E_ASR_FAILED');
    expect(error.reason).toBe('invalid transcript');
    assertNoLeak(error);
    const dirs = await readdir(outDir);
    expect(dirs.some((name) => name.includes('.transcript.'))).toBe(false);
    expect(await listTempEntries(outDir)).toEqual([]);
  }, 20_000);

  it('preserves existing AveError and maps ENOSPC to E_DISK_SPACE', async () => {
    const outDir = await makeTempDir();
    const stubs = makeStubs();
    const existing = new AveError('E_PROVIDER_AUTH', 'The provider rejected your key.', {
      reason: 'provider http 401',
    });
    const authTranscriber: Transcriber = {
      id: 'auth-fail',
      transcribe: async () => {
        throw existing;
      },
    };
    const preserved = await errorOf(() =>
      transcribeAsset(SOURCE, outDir, optionsFor(stubs, authTranscriber)),
    );
    expect(preserved).toBe(existing);

    const outDir2 = await makeTempDir();
    const stubs2 = makeStubs();
    const diskTranscriber: Transcriber = {
      id: 'disk-fail',
      transcribe: async () => {
        throw Object.assign(new Error(SENTINEL), { code: 'ENOSPC' });
      },
    };
    const disk = await errorOf(() =>
      transcribeAsset(SOURCE, outDir2, optionsFor(stubs2, diskTranscriber)),
    );
    expect(disk.code).toBe('E_DISK_SPACE');
    expect(disk.message).toBe('Not enough free space on the disk.');
    expect(disk.reason).toBe('disk full');
    assertNoLeak(disk);
  }, 20_000);

  it('maps abnormal split output to fixed E_INTERNAL with no staging residue', async () => {
    const scenarios: ((wavPath: string, stageDir: string) => Promise<SplitAudioChunk[]>)[] = [
      async () => [],
      async (_wavPath, stageDir) => {
        const filePath = path.join(stageDir, 'wrong-name.wav');
        await writeFile(filePath, wavBytes('chunk-1'));
        return [{ ...SINGLE_PLAN, path: filePath }];
      },
      async (_wavPath, stageDir) => {
        const filePath = path.join(stageDir, 'asr.part-001.wav');
        await writeFile(filePath, wavBytes('chunk-1'));
        return [{ ...SINGLE_PLAN, path: path.join(stageDir, 'nested', 'asr.part-001.wav') }];
      },
      async (_wavPath, stageDir) => {
        const filePath = path.join(stageDir, 'asr.part-001.wav');
        await writeFile(filePath, wavBytes('chunk-1'));
        await writeFile(path.join(stageDir, 'unexpected.tmp'), 'stale', 'utf8');
        return [{ ...SINGLE_PLAN, path: filePath }];
      },
      async (_wavPath, stageDir) => {
        const filePath = path.join(stageDir, 'asr.part-001.wav');
        await writeFile(filePath, Buffer.alloc(0));
        return [{ ...SINGLE_PLAN, path: filePath }];
      },
      async (_wavPath, stageDir) => {
        const filePath = path.join(stageDir, 'asr.part-001.wav');
        await writeFile(filePath, wavBytes('chunk-1'));
        return [{ ...SINGLE_PLAN, coreStartUs: 1, path: filePath }];
      },
    ];
    for (const splitAudio of scenarios) {
      const outDir = await makeTempDir();
      const stubs = makeStubs();
      const { transcriber, calls } = makeTranscriber();
      const error = await errorOf(() =>
        transcribeAsset(SOURCE, outDir, optionsFor(stubs, transcriber, { splitAudio })),
      );
      expect(error.code).toBe('E_INTERNAL');
      expect(error.message).toBe('A stage output is invalid.');
      expect(error.reason).toBe('invalid output');
      assertNoLeak(error);
      expect(calls).toHaveLength(0);
      expect(await listTempEntries(outDir)).toEqual([]);
      const dirs = await readdir(outDir);
      expect(dirs.some((name) => name.includes('.chunks.'))).toBe(false);
    }
  }, 20_000);
});
