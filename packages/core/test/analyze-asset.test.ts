import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AveError } from '@ave/schema';
import type { AudioAnalysisOptions, EnergyMap, ProbeOptions, ProbeResult } from '@ave/media';
import { parseTranscript, type Transcript } from '@ave/asr';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MANIFEST_FILE,
  analysisParamsHash,
  canonicalJson,
  deriveAssetId,
  deriveTranscriptId,
  energyParamsHash,
  findCachedTranscripts,
  probeParamsHash,
  publishArtifact,
  analyzeAsset,
  type AnalyzeAssetOptions,
  type AnalyzeAssetResult,
  type AnalysisPayload,
  type PipelineProgressEvent,
} from '../src/index';

const FP = 'b'.repeat(64);
const OTHER_FP = 'e'.repeat(64);
const TRANSCRIPT_HASH = 'a'.repeat(64);
const TRANSCRIPT_HASH_B = 'c'.repeat(64);
const HASH_ONE = '1'.repeat(64);
const HASH_TWO = '2'.repeat(64);
const HASH_THREE = '3'.repeat(64);
const HASH_FOUR = '4'.repeat(64);
const HASH_FIVE = '5'.repeat(64);
const CHUNKS_HASH = 'd'.repeat(64);
const SOURCE = 'source clip नमस्ते.mp4';
const SECRET_TEXT = 'raw-secret-transcript text';
const SENTINEL = `C:\\private\\clip नमस्ते.mp4 ${SECRET_TEXT} sk-secret raw-provider-error`;

const PROBE: ProbeResult = {
  container: 'mov,mp4,m4a,3gp,3g2,mj2',
  durationUs: 2_500_000,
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
const PROBE_NO_AUDIO: ProbeResult = { ...PROBE, audio: null };

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ave analyze test-नमस्ते '));
  tempDirs.push(root);
  return root;
};

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const word = (index: number, text: string, startUs: number, endUs: number) => ({
  id: `w${String(index).padStart(6, '0')}`,
  text,
  startUs,
  endUs,
  confidence: null,
  speakerId: null,
});

const makeTranscript = (hash: string, words: Transcript['words'], language = 'en'): Transcript => {
  const transcript: Transcript = {
    id: deriveTranscriptId(FP, hash),
    assetId: deriveAssetId(FP),
    language,
    engine: 'stub-asr',
    paramsHash: hash,
    words,
    sentences: [],
  };
  parseTranscript(transcript);
  return transcript;
};

const mainWords = (): Transcript['words'] => [
  word(0, 'um', 0, 200_000),
  word(1, 'hello', 350_000, 600_000),
  word(2, 'hello', 650_000, 900_000),
  word(3, 'world.', 1_000_000, 1_400_000),
  word(4, 'next', 2_200_000, 2_500_000),
];

const mainEnergy = (): EnergyMap => ({
  sampleRate: 8000,
  windowMs: 10,
  values: Array.from({ length: 300 }, (_, index) => (index < 100 || index >= 200 ? -1200 : 0)),
});

const makeStubs = (config: { probe?: ProbeResult; energy?: EnergyMap; fp?: string } = {}) => {
  const probeResult = config.probe ?? PROBE;
  const energy = config.energy ?? mainEnergy();
  const fingerprint = config.fp ?? FP;
  const calls: string[] = [];
  const seen: {
    fingerprint: string | undefined;
    probe: { filePath: string; options: ProbeOptions | undefined } | undefined;
    energy: { sourcePath: string; options: AudioAnalysisOptions | undefined } | undefined;
  } = { fingerprint: undefined, probe: undefined, energy: undefined };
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
    computeEnergyMap: async (
      sourcePath: string,
      options?: AudioAnalysisOptions,
    ): Promise<EnergyMap> => {
      calls.push('energy');
      seen.energy = { sourcePath, options };
      return energy;
    },
  };
};

type Stubs = ReturnType<typeof makeStubs>;

const explicitTranscript = (
  transcript: Transcript = makeTranscript(TRANSCRIPT_HASH, mainWords()),
  transcriptParamsHash = TRANSCRIPT_HASH,
) => ({ transcript, transcriptParamsHash });

const baseOptions = (
  outDir: string,
  stubs: Stubs,
  extra: Partial<AnalyzeAssetOptions> = {},
): AnalyzeAssetOptions => ({
  outDir,
  fingerprint: stubs.fingerprint,
  probe: stubs.probe,
  computeEnergyMap: stubs.computeEnergyMap,
  transcript: explicitTranscript(),
  ...extra,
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
  for (const sentinel of [SENTINEL, SECRET_TEXT, SOURCE, 'sk-secret', 'raw-provider-error']) {
    expect(serialized).not.toContain(sentinel);
  }
};

const forbidden = async (): Promise<never> => {
  throw new Error(SENTINEL);
};

const listTempEntries = async (outDir: string): Promise<string[]> =>
  (await readdir(outDir)).filter((name) => name.startsWith('.tmp-'));

const listAnalysisDirs = async (outDir: string): Promise<string[]> =>
  (await readdir(outDir)).filter((name) => name.includes('.analysis.'));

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

const analysisDirPath = (outDir: string, paramsHash: string, fp = FP): string =>
  path.join(outDir, `${fp}.analysis.${paramsHash}`);

const baseHashOptions = () => ({
  transcriptParamsHash: TRANSCRIPT_HASH,
  transcriptLanguage: 'en',
});

const expectedMainHash = (): string => analysisParamsHash(FP, baseHashOptions());

const assertCanonicalAnalysisPayload = async (
  outDir: string,
  result: AnalyzeAssetResult,
): Promise<string> => {
  const filePath = result.analysisArtifact.filePath;
  expect(filePath).not.toBeNull();
  if (filePath === null) throw new Error('missing analysis file path');
  expect(filePath).toBe(
    path.join(analysisDirPath(outDir, result.analysisArtifact.paramsHash), 'analysis.json'),
  );
  const raw = await readFile(filePath, 'utf8');
  expect(Object.keys(JSON.parse(raw) as Record<string, unknown>)).toEqual([
    'assetId',
    'durationUs',
    'fillers',
    'fingerprint',
    'schemaVersion',
    'sentences',
    'silences',
    'stutters',
    'transcriptId',
    'transcriptParamsHash',
  ]);
  expect(raw).toBe(canonicalJson(JSON.parse(raw) as unknown));
  expect(raw).not.toContain('hello');
  expect(raw).not.toContain('world.');
  expect(raw).not.toContain(SOURCE);
  expect(raw).not.toContain(outDir);
  const manifest = JSON.parse(
    await readFile(
      path.join(analysisDirPath(outDir, result.analysisArtifact.paramsHash), MANIFEST_FILE),
      'utf8',
    ),
  ) as {
    assetFingerprint: string;
    dependencies: string[];
    files: { bytes: number; name: string }[];
    formatVersion: number;
    kind: string;
    paramsHash: string;
  };
  expect(manifest).toEqual({
    assetFingerprint: FP,
    dependencies: [probeParamsHash(FP), energyParamsHash(FP), TRANSCRIPT_HASH].sort(),
    files: [{ bytes: Buffer.byteLength(raw, 'utf8'), name: 'analysis.json' }],
    formatVersion: 1,
    kind: 'analysis',
    paramsHash: result.analysisArtifact.paramsHash,
  });
  const manifestRaw = canonicalJson(manifest);
  expect(manifestRaw).not.toContain(outDir);
  expect(manifestRaw).not.toContain('hello');
  return raw;
};

type AnalysisManifest = {
  assetFingerprint: string;
  dependencies: string[];
  files: { bytes: number; name: string }[];
  formatVersion: number;
  kind: string;
  paramsHash: string;
};

const readManifest = async (dir: string): Promise<AnalysisManifest> =>
  JSON.parse(await readFile(path.join(dir, MANIFEST_FILE), 'utf8')) as AnalysisManifest;

const publishTranscript = async (
  outDir: string,
  hash: string,
  transcript: Transcript,
  dependencies: readonly string[] = [CHUNKS_HASH, probeParamsHash(FP)],
) =>
  publishArtifact(outDir, {
    assetFingerprint: FP,
    kind: 'transcript',
    paramsHash: hash,
    dependencies: [...dependencies],
    files: [{ name: 'transcript.json', data: canonicalJson(transcript) }],
  });

describe('analyzeAsset', () => {
  it('analyzes explicit transcript and energy map end to end with canonical payload and forwarded signal', async () => {
    const outDir = await makeTempDir();
    const stubs = makeStubs();
    const controller = new AbortController();
    const progress: PipelineProgressEvent[] = [];
    const result = await analyzeAsset(
      SOURCE,
      baseOptions(outDir, stubs, {
        signal: controller.signal,
        onProgress: (event) => progress.push(event),
      }),
    );

    expect(result.status).toBe('analyzed');
    expect(result.reused).toBe(false);
    expect(result.assetId).toBe(deriveAssetId(FP));
    expect(result.fingerprint).toBe(FP);
    expect(result.transcriptId).toBe(deriveTranscriptId(FP, TRANSCRIPT_HASH));
    expect(result.transcriptParamsHash).toBe(TRANSCRIPT_HASH);
    expect(result.analysisArtifact).toMatchObject({
      paramsHash: expectedMainHash(),
      dir: analysisDirPath(outDir, expectedMainHash()),
      reused: false,
      filePath: path.join(analysisDirPath(outDir, expectedMainHash()), 'analysis.json'),
    });
    const expectedPayload: AnalysisPayload = {
      assetId: deriveAssetId(FP),
      durationUs: 2_500_000,
      fillers: [{ endWord: 0, level: 'standard', startWord: 0 }],
      fingerprint: FP,
      schemaVersion: 1,
      sentences: [
        { firstWord: 0, id: 's001', lastWord: 3 },
        { firstWord: 4, id: 's002', lastWord: 4 },
      ],
      silences: [
        { startUs: 0, endUs: 1_000_000 },
        { startUs: 2_000_000, endUs: 2_500_000 },
      ],
      stutters: [{ endWord: 1, startWord: 1 }],
      transcriptId: deriveTranscriptId(FP, TRANSCRIPT_HASH),
      transcriptParamsHash: TRANSCRIPT_HASH,
    };
    expect(result.analysis).toEqual(expectedPayload);
    await assertCanonicalAnalysisPayload(outDir, result);

    expect(stubs.calls).toEqual(['fingerprint', 'probe', 'energy']);
    expect(stubs.seen.fingerprint).toBe(SOURCE);
    expect(stubs.seen.probe?.filePath).toBe(SOURCE);
    expect(stubs.seen.probe?.options?.signal).toBe(controller.signal);
    expect(stubs.seen.energy?.sourcePath).toBe(SOURCE);
    expect(stubs.seen.energy?.options?.signal).toBe(controller.signal);
    expect(stubs.seen.energy?.options?.probe).toEqual(PROBE);
    expect(await readdir(outDir)).toContain(`${FP}.probe.${probeParamsHash(FP)}`);
    expect(await readdir(outDir)).toContain(`${FP}.energy.${energyParamsHash(FP)}`);

    assertMonotonic(progress);
    const stages = [...new Set(progress.map((event) => event.stage))];
    expect(stages).toEqual([
      'fingerprint',
      'probe',
      'energy',
      'sentences',
      'silences',
      'fillers',
      'stutters',
      'analysis',
    ]);
    for (const stage of stages) {
      expect(progress.some((event) => event.stage === stage && event.status === 'start')).toBe(
        true,
      );
      expect(progress.some((event) => event.stage === stage && event.status === 'done')).toBe(true);
    }
    expect(await listTempEntries(outDir)).toEqual([]);
  }, 20_000);

  it('clamps silence ranges to the probe duration and drops ranges outside it', async () => {
    const outDir = await makeTempDir();
    const probe: ProbeResult = { ...PROBE, durationUs: 1_200_000 };
    const energy: EnergyMap = {
      sampleRate: 8000,
      windowMs: 10,
      values: Array.from({ length: 300 }, (_, index) =>
        index < 60 || (index >= 80 && index < 200) || index >= 250 ? -1200 : 0,
      ),
    };
    const stubs = makeStubs({ probe, energy });
    const result = await analyzeAsset(
      SOURCE,
      baseOptions(outDir, stubs, {
        transcript: explicitTranscript(
          makeTranscript(TRANSCRIPT_HASH, [word(0, 'hello', 0, 300_000)]),
        ),
      }),
    );
    expect(result.analysis.durationUs).toBe(1_200_000);
    expect(result.analysis.silences).toEqual([
      { startUs: 0, endUs: 600_000 },
      { startUs: 800_000, endUs: 1_200_000 },
    ]);
  }, 20_000);

  it('detects English and Hindi fillers using inferred language and level overrides', async () => {
    const englishDir = await makeTempDir();
    const englishStubs = makeStubs();
    const english = await analyzeAsset(
      SOURCE,
      baseOptions(englishDir, englishStubs, {
        transcript: explicitTranscript(
          makeTranscript(
            TRANSCRIPT_HASH,
            [word(0, 'um', 0, 200_000), word(1, 'hello', 350_000, 600_000)],
            'en-US',
          ),
        ),
      }),
    );
    expect(english.analysis.fillers).toEqual([{ endWord: 0, level: 'standard', startWord: 0 }]);

    const hindiWords = [
      word(0, 'अं', 0, 200_000),
      word(1, 'नमस्ते', 350_000, 600_000),
      word(2, 'मतलब', 800_000, 1_000_000),
      word(3, 'दोस्तों', 1_200_000, 1_500_000),
    ];
    const hindiDir = await makeTempDir();
    const hindi = await analyzeAsset(
      SOURCE,
      baseOptions(hindiDir, makeStubs(), {
        transcript: explicitTranscript(makeTranscript(TRANSCRIPT_HASH, hindiWords, 'hi-IN')),
      }),
    );
    expect(hindi.analysis.fillers).toEqual([{ endWord: 0, level: 'standard', startWord: 0 }]);

    const aggressiveDir = await makeTempDir();
    const aggressive = await analyzeAsset(
      SOURCE,
      baseOptions(aggressiveDir, makeStubs(), {
        transcript: explicitTranscript(makeTranscript(TRANSCRIPT_HASH, hindiWords, 'hi-IN')),
        fillers: { level: 'aggressive' },
      }),
    );
    expect(aggressive.analysis.fillers).toEqual([
      { endWord: 0, level: 'standard', startWord: 0 },
      { endWord: 2, level: 'aggressive', startWord: 2 },
    ]);
    expect(aggressive.analysisArtifact.paramsHash).not.toBe(hindi.analysisArtifact.paramsHash);
  }, 20_000);

  it('returns no fillers for an unknown inferred language and honors an explicit language override', async () => {
    const words = [word(0, 'um', 0, 200_000), word(1, 'hello', 350_000, 600_000)];
    const unknownDir = await makeTempDir();
    const unknownStubs = makeStubs();
    const unknown = await analyzeAsset(
      SOURCE,
      baseOptions(unknownDir, unknownStubs, {
        transcript: explicitTranscript(makeTranscript(TRANSCRIPT_HASH, words, 'fr')),
      }),
    );
    expect(unknown.analysis.fillers).toEqual([]);

    const overrideDir = await makeTempDir();
    const override = await analyzeAsset(
      SOURCE,
      baseOptions(overrideDir, makeStubs(), {
        transcript: explicitTranscript(makeTranscript(TRANSCRIPT_HASH, words, 'fr')),
        fillers: { language: 'en' },
      }),
    );
    expect(override.analysis.fillers).toEqual([{ endWord: 0, level: 'standard', startWord: 0 }]);
    expect(override.analysisArtifact.paramsHash).not.toBe(unknown.analysisArtifact.paramsHash);
  }, 20_000);

  it('detects stutters and honors custom stutter gap options', async () => {
    const words = [
      word(0, 'go', 0, 200_000),
      word(1, 'go', 250_000, 450_000),
      word(2, 'now', 1_000_000, 1_200_000),
    ];
    const defaultDir = await makeTempDir();
    const defaults = await analyzeAsset(
      SOURCE,
      baseOptions(defaultDir, makeStubs(), {
        transcript: explicitTranscript(makeTranscript(TRANSCRIPT_HASH, words)),
      }),
    );
    expect(defaults.analysis.stutters).toEqual([{ endWord: 0, startWord: 0 }]);

    const tightDir = await makeTempDir();
    const tight = await analyzeAsset(
      SOURCE,
      baseOptions(tightDir, makeStubs(), {
        transcript: explicitTranscript(makeTranscript(TRANSCRIPT_HASH, words)),
        stutters: { maxGapMs: 40 },
      }),
    );
    expect(tight.analysis.stutters).toEqual([]);
    expect(tight.analysisArtifact.paramsHash).not.toBe(defaults.analysisArtifact.paramsHash);
  }, 20_000);

  it('writes byte-identical analysis.json across fresh reruns', async () => {
    const firstDir = await makeTempDir();
    const first = await analyzeAsset(SOURCE, baseOptions(firstDir, makeStubs()));
    const firstRaw = await assertCanonicalAnalysisPayload(firstDir, first);

    const secondDir = await makeTempDir();
    const second = await analyzeAsset(SOURCE, baseOptions(secondDir, makeStubs()));
    const secondRaw = await assertCanonicalAnalysisPayload(secondDir, second);
    expect(secondRaw).toBe(firstRaw);
    expect(second.analysis).toEqual(first.analysis);
    expect(second.analysisArtifact.paramsHash).toBe(first.analysisArtifact.paramsHash);
  }, 20_000);

  it('reuses a valid analysis artifact with zero media work and unchanged files', async () => {
    const outDir = await makeTempDir();
    const first = await analyzeAsset(SOURCE, baseOptions(outDir, makeStubs()));
    const before = await snapshotFiles(outDir);
    const progress: PipelineProgressEvent[] = [];
    const second = await analyzeAsset(SOURCE, {
      outDir,
      assetFingerprint: FP,
      fingerprint: forbidden as never,
      probe: forbidden as never,
      computeEnergyMap: forbidden as never,
      transcript: explicitTranscript(),
      onProgress: (event) => progress.push(event),
    });
    expect(second.status).toBe('reused');
    expect(second.reused).toBe(true);
    expect(second.analysis).toEqual(first.analysis);
    expect(second.analysisArtifact).toMatchObject({
      paramsHash: first.analysisArtifact.paramsHash,
      dir: first.analysisArtifact.dir,
      reused: true,
      filePath: first.analysisArtifact.filePath,
    });
    expect(progress).toEqual([{ stage: 'analysis', status: 'reused', progress: 1 }]);
    expect(await snapshotFiles(outDir)).toEqual(before);
    expect(await listTempEntries(outDir)).toEqual([]);
  }, 20_000);

  it('regenerates an invalid same-size analysis payload', async () => {
    const outDir = await makeTempDir();
    const first = await analyzeAsset(SOURCE, baseOptions(outDir, makeStubs()));
    const filePath = first.analysisArtifact.filePath;
    if (filePath === null) throw new Error('missing analysis file path');
    const original = await readFile(filePath, 'utf8');
    const corrupt = original.replace('"schemaVersion":1', '"schemaVersion":9');
    expect(corrupt).not.toBe(original);
    expect(Buffer.byteLength(corrupt, 'utf8')).toBe(Buffer.byteLength(original, 'utf8'));
    await writeFile(filePath, corrupt, 'utf8');
    const manifest = await readManifest(first.analysisArtifact.dir);
    expect(manifest.files).toEqual([
      { bytes: Buffer.byteLength(corrupt, 'utf8'), name: 'analysis.json' },
    ]);

    const progress: PipelineProgressEvent[] = [];
    const second = await analyzeAsset(SOURCE, {
      outDir,
      assetFingerprint: FP,
      fingerprint: forbidden as never,
      probe: forbidden as never,
      computeEnergyMap: forbidden as never,
      transcript: explicitTranscript(),
      onProgress: (event) => progress.push(event),
    });
    expect(second.reused).toBe(false);
    expect(second.status).toBe('analyzed');
    expect(second.analysis).toEqual(first.analysis);
    expect(await readFile(filePath, 'utf8')).toBe(original);
    expect(progress.some((event) => event.stage === 'analysis' && event.status === 'done')).toBe(
      true,
    );
    expect(progress.some((event) => event.stage === 'energy' && event.status === 'reused')).toBe(
      true,
    );
    expect(await listTempEntries(outDir)).toEqual([]);
  }, 20_000);

  it('requires a cached transcript when omitted and reports missing or ambiguous transcripts', async () => {
    const emptyDir = await makeTempDir();
    expect(await findCachedTranscripts(emptyDir, FP)).toEqual([]);
    expect(await findCachedTranscripts(path.join(emptyDir, 'missing'), FP)).toEqual([]);
    const missingStubs = makeStubs();
    const missing = await errorOf(() =>
      analyzeAsset(SOURCE, {
        outDir: emptyDir,
        fingerprint: missingStubs.fingerprint,
        probe: forbidden as never,
        computeEnergyMap: forbidden as never,
      }),
    );
    expect(missing.code).toBe('E_INTERNAL');
    expect(missing.message).toBe('Run transcribe first');
    expect(missing.reason).toBe('missing transcript');
    assertNoLeak(missing);
    expect(missingStubs.calls).toEqual(['fingerprint']);
    expect(await listAnalysisDirs(emptyDir)).toEqual([]);

    const ambiguousDir = await makeTempDir();
    const transcriptA = makeTranscript(HASH_ONE, mainWords());
    const transcriptB = makeTranscript(HASH_TWO, mainWords());
    await publishTranscript(ambiguousDir, HASH_TWO, transcriptB);
    await publishTranscript(ambiguousDir, HASH_ONE, transcriptA);
    await publishArtifact(ambiguousDir, {
      assetFingerprint: FP,
      kind: 'transcript',
      paramsHash: HASH_THREE,
      dependencies: [CHUNKS_HASH],
      files: [{ name: 'transcript.json', data: '{not-json' }],
    });
    await publishTranscript(ambiguousDir, HASH_FOUR, transcriptA);
    const wrongAssetTranscript: Transcript = {
      ...makeTranscript(HASH_FIVE, mainWords()),
      assetId: deriveAssetId(OTHER_FP),
    };
    parseTranscript(wrongAssetTranscript);
    await publishTranscript(ambiguousDir, HASH_FIVE, wrongAssetTranscript);
    await publishArtifact(ambiguousDir, {
      assetFingerprint: OTHER_FP,
      kind: 'transcript',
      paramsHash: TRANSCRIPT_HASH_B,
      dependencies: [CHUNKS_HASH],
      files: [
        {
          name: 'transcript.json',
          data: canonicalJson(makeTranscript(TRANSCRIPT_HASH_B, mainWords())),
        },
      ],
    });
    const found = await findCachedTranscripts(ambiguousDir, FP);
    expect(found.map((entry) => entry.transcriptParamsHash)).toEqual([HASH_ONE, HASH_TWO]);
    expect(found.map((entry) => entry.transcriptId)).toEqual([
      deriveTranscriptId(FP, HASH_ONE),
      deriveTranscriptId(FP, HASH_TWO),
    ]);
    expect(found[0]?.transcript).toEqual(transcriptA);
    expect(found[1]?.transcript).toEqual(transcriptB);
    expect(found[0]?.dir).toBe(path.join(ambiguousDir, `${FP}.transcript.${HASH_ONE}`));
    expect(found[0]?.filePath).toBe(path.join(found[0]?.dir ?? '', 'transcript.json'));

    const ambiguousStubs = makeStubs();
    const ambiguous = await errorOf(() =>
      analyzeAsset(SOURCE, {
        outDir: ambiguousDir,
        fingerprint: ambiguousStubs.fingerprint,
        probe: forbidden as never,
        computeEnergyMap: forbidden as never,
      }),
    );
    expect(ambiguous.code).toBe('E_INTERNAL');
    expect(ambiguous.message).toBe('More than one transcript is available');
    expect(ambiguous.reason).toBe('ambiguous transcript');
    assertNoLeak(ambiguous);
    expect(ambiguousStubs.calls).toEqual(['fingerprint']);
    expect(await listAnalysisDirs(ambiguousDir)).toEqual([]);
  }, 20_000);

  it('uses the single cached transcript without modifying transcript.json', async () => {
    const outDir = await makeTempDir();
    const transcript = makeTranscript(HASH_ONE, mainWords(), 'en-US');
    await publishTranscript(outDir, HASH_ONE, transcript);
    const transcriptDir = path.join(outDir, `${FP}.transcript.${HASH_ONE}`);
    const before = await snapshotFiles(outDir);

    const result = await analyzeAsset(SOURCE, {
      outDir,
      fingerprint: makeStubs().fingerprint,
      probe: makeStubs().probe,
      computeEnergyMap: makeStubs().computeEnergyMap,
    });
    expect(result.analysis.transcriptParamsHash).toBe(HASH_ONE);
    expect(result.analysis.transcriptId).toBe(deriveTranscriptId(FP, HASH_ONE));
    expect(result.analysis.fillers).toEqual([{ endWord: 0, level: 'standard', startWord: 0 }]);
    expect(await snapshotFiles(outDir)).toMatchObject(
      Object.fromEntries(
        Object.entries(before).filter(([key]) =>
          key.startsWith(`${path.basename(transcriptDir)}/`),
        ),
      ),
    );
    expect(await readFile(path.join(transcriptDir, 'transcript.json'), 'utf8')).toBe(
      canonicalJson(transcript),
    );

    const reuseProgress: PipelineProgressEvent[] = [];
    const reused = await analyzeAsset(SOURCE, {
      outDir,
      assetFingerprint: FP,
      fingerprint: forbidden as never,
      probe: forbidden as never,
      computeEnergyMap: forbidden as never,
      onProgress: (event) => reuseProgress.push(event),
    });
    expect(reused.reused).toBe(true);
    expect(reused.analysis).toEqual(result.analysis);
    expect(reuseProgress).toEqual([{ stage: 'analysis', status: 'reused', progress: 1 }]);
  }, 20_000);

  it('hashes all resolved parameters and changes the hash for every override', () => {
    const base = expectedMainHash();
    expect(base).toMatch(/^[a-f0-9]{64}$/);
    expect(analysisParamsHash(FP, baseHashOptions())).toBe(base);
    expect(
      analysisParamsHash(FP, {
        transcriptParamsHash: TRANSCRIPT_HASH,
        transcriptLanguage: 'en',
        sentences: { pauseMs: 700, maxWords: 30 },
        silences: { thresholdDb: -35, minDurationMs: 500 },
        fillers: { level: 'standard', language: 'en' },
        stutters: { maxGapMs: 400, maxPhraseWords: 3 },
      }),
    ).toBe(base);
    const variants = [
      analysisParamsHash(FP, {
        ...baseHashOptions(),
        sentences: { pauseMs: 701 },
      }),
      analysisParamsHash(FP, {
        ...baseHashOptions(),
        sentences: { maxWords: 31 },
      }),
      analysisParamsHash(FP, {
        ...baseHashOptions(),
        silences: { thresholdDb: -34 },
      }),
      analysisParamsHash(FP, {
        ...baseHashOptions(),
        silences: { minDurationMs: 501 },
      }),
      analysisParamsHash(FP, {
        ...baseHashOptions(),
        fillers: { level: 'aggressive' },
      }),
      analysisParamsHash(FP, {
        ...baseHashOptions(),
        fillers: { language: 'hi' },
      }),
      analysisParamsHash(FP, {
        transcriptParamsHash: TRANSCRIPT_HASH,
        transcriptLanguage: 'fr',
      }),
      analysisParamsHash(FP, {
        ...baseHashOptions(),
        stutters: { maxGapMs: 401 },
      }),
      analysisParamsHash(FP, {
        ...baseHashOptions(),
        stutters: { maxPhraseWords: 4 },
      }),
      analysisParamsHash(FP, {
        ...baseHashOptions(),
        transcriptParamsHash: TRANSCRIPT_HASH_B,
      }),
      analysisParamsHash(OTHER_FP, baseHashOptions()),
    ];
    expect(new Set(variants).size).toBe(variants.length);
    for (const hash of variants) {
      expect(hash).toMatch(/^[a-f0-9]{64}$/);
      expect(hash).not.toBe(base);
    }
  });

  it('applies sentence, silence, filler and stutter overrides in the payload and hash', async () => {
    const outDir = await makeTempDir();
    const options = {
      sentences: { maxWords: 2 },
      silences: { thresholdDb: -35, minDurationMs: 1001 },
      fillers: { level: 'off' as const },
      stutters: { maxGapMs: 50, maxPhraseWords: 1 },
    };
    const result = await analyzeAsset(SOURCE, baseOptions(outDir, makeStubs(), { ...options }));
    expect(result.analysis.sentences).toEqual([
      { firstWord: 0, id: 's001', lastWord: 1 },
      { firstWord: 2, id: 's002', lastWord: 3 },
      { firstWord: 4, id: 's003', lastWord: 4 },
    ]);
    expect(result.analysis.silences).toEqual([]);
    expect(result.analysis.fillers).toEqual([]);
    expect(result.analysis.stutters).toEqual([]);
    expect(result.analysisArtifact.paramsHash).toBe(
      analysisParamsHash(FP, { ...baseHashOptions(), ...options }),
    );
    const manifest = await readManifest(result.analysisArtifact.dir);
    expect(manifest.paramsHash).toBe(result.analysisArtifact.paramsHash);
  }, 20_000);

  it('rejects sources without an audio stream and does not run energy analysis', async () => {
    const outDir = await makeTempDir();
    const stubs = makeStubs({ probe: PROBE_NO_AUDIO });
    const progress: PipelineProgressEvent[] = [];
    const error = await errorOf(() =>
      analyzeAsset(
        SOURCE,
        baseOptions(outDir, stubs, { onProgress: (event) => progress.push(event) }),
      ),
    );
    expect(error.code).toBe('E_MEDIA_UNSUPPORTED');
    expect(error.message).toBe('This file cannot be edited yet.');
    expect(error.reason).toBe('no audio stream');
    assertNoLeak(error);
    expect(stubs.calls).toEqual(['fingerprint', 'probe']);
    expect(progress.some((event) => event.stage === 'energy')).toBe(false);
    expect(await listAnalysisDirs(outDir)).toEqual([]);
    expect(await listTempEntries(outDir)).toEqual([]);
  }, 20_000);

  it('rejects invalid options and transcripts with one fixed E_INTERNAL error and no leakage', async () => {
    const outDir = await makeTempDir();
    const stubs = makeStubs();
    const valid = (): AnalyzeAssetOptions => baseOptions(outDir, stubs);
    const validTranscript = explicitTranscript();
    const invalidTranscript = {
      transcript: { ...validTranscript.transcript, id: SENTINEL },
      transcriptParamsHash: TRANSCRIPT_HASH,
    };
    const cases: [string, unknown, unknown][] = [
      ['blank source', '', valid()],
      ['nul source', `${SENTINEL}\0`, valid()],
      ['null options', SOURCE, null],
      ['array options', SOURCE, []],
      ['blank outDir', SOURCE, { ...valid(), outDir: '   ' }],
      ['nul outDir', SOURCE, { ...valid(), outDir: `${SENTINEL}\0` }],
      ['invalid assetFingerprint', SOURCE, { ...valid(), assetFingerprint: SENTINEL }],
      ['invalid fingerprint', SOURCE, { ...valid(), fingerprint: SENTINEL }],
      ['invalid probe', SOURCE, { ...valid(), probe: SENTINEL }],
      ['invalid energy', SOURCE, { ...valid(), computeEnergyMap: SENTINEL }],
      ['invalid signal', SOURCE, { ...valid(), signal: {} }],
      ['invalid onProgress', SOURCE, { ...valid(), onProgress: SENTINEL }],
      [
        'invalid transcript payload',
        SOURCE,
        { ...valid(), transcript: invalidTranscript, transcriptParamsHash: SENTINEL },
      ],
      [
        'malformed transcript',
        SOURCE,
        { ...valid(), transcript: { transcript: SENTINEL, transcriptParamsHash: TRANSCRIPT_HASH } },
      ],
      [
        'invalid transcript hash',
        SOURCE,
        {
          ...valid(),
          transcript: { transcript: validTranscript.transcript, transcriptParamsHash: SENTINEL },
        },
      ],
      [
        'extra transcript keys',
        SOURCE,
        { ...valid(), transcript: { ...validTranscript, extra: SENTINEL } },
      ],
      ['invalid sentences', SOURCE, { ...valid(), sentences: [] }],
      ['invalid sentence pause', SOURCE, { ...valid(), sentences: { pauseMs: -1 } }],
      ['fractional sentence pause', SOURCE, { ...valid(), sentences: { pauseMs: 1.5 } }],
      ['invalid sentence maxWords', SOURCE, { ...valid(), sentences: { maxWords: 0 } }],
      ['extra sentence key', SOURCE, { ...valid(), sentences: { extra: SENTINEL } }],
      ['invalid silences', SOURCE, { ...valid(), silences: null }],
      ['invalid silence threshold', SOURCE, { ...valid(), silences: { thresholdDb: 1 } }],
      ['low silence threshold', SOURCE, { ...valid(), silences: { thresholdDb: -121 } }],
      ['nan silence threshold', SOURCE, { ...valid(), silences: { thresholdDb: Number.NaN } }],
      ['invalid silence minDurationMs', SOURCE, { ...valid(), silences: { minDurationMs: 0 } }],
      [
        'fractional silence minDurationMs',
        SOURCE,
        { ...valid(), silences: { minDurationMs: 1.5 } },
      ],
      ['extra silence key', SOURCE, { ...valid(), silences: { extra: SENTINEL } }],
      ['invalid fillers', SOURCE, { ...valid(), fillers: [] }],
      ['invalid filler level', SOURCE, { ...valid(), fillers: { level: 'bogus' } }],
      ['invalid filler language', SOURCE, { ...valid(), fillers: { language: 'fr' } }],
      ['extra filler key', SOURCE, { ...valid(), fillers: { extra: SENTINEL } }],
      ['invalid stutters', SOURCE, { ...valid(), stutters: [] }],
      ['invalid stutter maxGapMs', SOURCE, { ...valid(), stutters: { maxGapMs: 0 } }],
      ['fractional stutter maxGapMs', SOURCE, { ...valid(), stutters: { maxGapMs: 1.5 } }],
      [
        'invalid stutter maxPhraseWords low',
        SOURCE,
        { ...valid(), stutters: { maxPhraseWords: 0 } },
      ],
      [
        'invalid stutter maxPhraseWords high',
        SOURCE,
        { ...valid(), stutters: { maxPhraseWords: 6 } },
      ],
      ['extra stutter key', SOURCE, { ...valid(), stutters: { extra: SENTINEL } }],
    ];
    for (const [label, sourcePath, options] of cases) {
      const error = await errorOf(() =>
        analyzeAsset(sourcePath as string, options as AnalyzeAssetOptions),
      );
      expect(error.code, label).toBe('E_INTERNAL');
      expect(error.message, label).toBe('Invalid analysis options');
      expect(error.reason, label).toBe('invalid analysis options');
      assertNoLeak(error);
    }
    expect(stubs.calls).toEqual([]);
    expect(await listTempEntries(outDir)).toEqual([]);

    const hashCases: [string, unknown, unknown][] = [
      ['invalid fingerprint', `${SENTINEL}`, baseHashOptions()],
      ['invalid transcript hash', FP, { ...baseHashOptions(), transcriptParamsHash: SENTINEL }],
      ['invalid transcript language', FP, { ...baseHashOptions(), transcriptLanguage: 5 }],
      ['invalid hash options', FP, null],
      ['invalid sentence options', FP, { ...baseHashOptions(), sentences: { pauseMs: -1 } }],
      ['invalid silence options', FP, { ...baseHashOptions(), silences: { thresholdDb: 1 } }],
      ['invalid filler options', FP, { ...baseHashOptions(), fillers: { level: 'bogus' } }],
      ['invalid stutter options', FP, { ...baseHashOptions(), stutters: { maxPhraseWords: 6 } }],
    ];
    for (const [label, assetFingerprint, options] of hashCases) {
      const error = await errorOf(async () =>
        analysisParamsHash(assetFingerprint as string, options as never),
      );
      expect(error.code, label).toBe('E_INTERNAL');
      expect(error.message, label).toBe('Invalid analysis options');
      expect(error.reason, label).toBe('invalid analysis options');
      assertNoLeak(error);
    }

    for (const [outDirArg, fpArg] of [
      ['', FP],
      [`${SENTINEL}\0`, FP],
      [outDir, SENTINEL],
    ] as const) {
      const error = await errorOf(() => findCachedTranscripts(outDirArg, fpArg));
      expect(error.code).toBe('E_INTERNAL');
      expect(error.message).toBe('Invalid analysis options');
      expect(error.reason).toBe('invalid analysis options');
      assertNoLeak(error);
    }
  }, 20_000);

  it('cancels before start, mid-energy, and before analysis publish with zero temp residue', async () => {
    const preDir = await makeTempDir();
    const preController = new AbortController();
    preController.abort();
    const preStubs = makeStubs();
    const preError = await errorOf(() =>
      analyzeAsset(SOURCE, baseOptions(preDir, preStubs, { signal: preController.signal })),
    );
    expect(preError.code).toBe('E_CANCELLED');
    expect(preStubs.calls).toEqual([]);
    expect(await readdir(preDir)).toEqual([]);

    const energyDir = await makeTempDir();
    const energyController = new AbortController();
    const energyStubs = makeStubs();
    const energyError = await errorOf(() =>
      analyzeAsset(
        SOURCE,
        baseOptions(energyDir, energyStubs, {
          signal: energyController.signal,
          computeEnergyMap: async () => {
            energyStubs.calls.push('energy');
            energyController.abort();
            return mainEnergy();
          },
        }),
      ),
    );
    expect(energyError.code).toBe('E_CANCELLED');
    expect(energyStubs.calls).toEqual(['fingerprint', 'probe', 'energy']);
    expect(await listAnalysisDirs(energyDir)).toEqual([]);
    expect(await listTempEntries(energyDir)).toEqual([]);

    const publishDir = await makeTempDir();
    const publishController = new AbortController();
    const publishProgress: PipelineProgressEvent[] = [];
    const publishError = await errorOf(() =>
      analyzeAsset(
        SOURCE,
        baseOptions(publishDir, makeStubs(), {
          signal: publishController.signal,
          onProgress: (event) => {
            publishProgress.push(event);
            if (event.stage === 'analysis' && event.status === 'start') {
              publishController.abort();
            }
          },
        }),
      ),
    );
    expect(publishError.code).toBe('E_CANCELLED');
    expect(publishProgress.at(-1)).toEqual({ stage: 'analysis', status: 'start', progress: 0 });
    expect(await listAnalysisDirs(publishDir)).toEqual([]);
    expect(await listTempEntries(publishDir)).toEqual([]);
  }, 20_000);

  it('maps unexpected stage failures to fixed E_INTERNAL without leakage', async () => {
    const outDir = await makeTempDir();
    const stubs = makeStubs();
    const error = await errorOf(() =>
      analyzeAsset(
        SOURCE,
        baseOptions(outDir, stubs, {
          computeEnergyMap: async () => {
            throw new Error(SENTINEL);
          },
        }),
      ),
    );
    expect(error.code).toBe('E_INTERNAL');
    assertNoLeak(error);
    expect(await listAnalysisDirs(outDir)).toEqual([]);
    expect(await listTempEntries(outDir)).toEqual([]);
  }, 20_000);
});
