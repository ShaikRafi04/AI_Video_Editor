import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  AnalysisPayload,
  AnalyzeAssetOptions,
  AnalyzeAssetResult,
  CachedProbeOptions,
  EngineConfig,
  EngineTranscriberOptions,
  EngineTranscriberResult,
  PipelineProgressEvent,
  PrepareAssetOptions,
  PrepareAssetResult,
  TranscribeAssetOptions,
  TranscribeAssetResult,
} from '@ave/core';
import { AveError } from '@ave/schema';
import { describe, expect, it } from 'vitest';
import { bindAbortSignals, runCli, type CliCore } from '../src/index';

const FP = 'a'.repeat(64);
const HASH = 'b'.repeat(64);
const ASSET_ID = `ast_${'A'.repeat(26)}`;
const TRANSCRIPT_ID = `trn_${'B'.repeat(26)}`;
const SOURCE = path.join('C:\\private', 'clip "quoted" नमस्ते.mp4');
const OUT_DIR = path.join('C:\\private', 'out dir नमस्ते');
const WHISPER_MODEL = path.join('C:\\models', 'ggml-model नमस्ते.bin');
const WHISPER_BIN = path.join('C:\\bin', 'whisper-cli.exe');
const OPENAI_BASE_URL = 'https://api.secret-provider.example/v1';
const OPENAI_KEY = 'sk-secret-openai-key-sentinel';
const TRANSCRIPT_TEXT = 'confidential transcript text नमस्ते';

type ProbeResult = PrepareAssetResult['probe'];
type Transcript = TranscribeAssetResult['transcript'];
type ArtifactHandle = PrepareAssetResult['probeArtifact'];

const PROBE: ProbeResult = {
  container: 'mov,mp4,m4a,3gp,3g2,mj2',
  durationUs: 60_000_000,
  video: {
    width: 1280,
    height: 720,
    fps: { num: 30, den: 1 },
    rotationDeg: 0,
    isVfr: false,
    codec: 'h264',
    pixFmt: 'yuv420p',
  },
  audio: { sampleRate: 48_000, channels: 2, codec: 'aac' },
  warnings: [],
};

const TRANSCRIPT: Transcript = {
  id: TRANSCRIPT_ID,
  assetId: ASSET_ID,
  language: 'en',
  engine: 'whisper.cpp',
  paramsHash: HASH,
  words: [
    {
      id: 'w1',
      text: TRANSCRIPT_TEXT,
      startUs: 0,
      endUs: 100_000,
      confidence: 0.9,
      speakerId: null,
    },
  ],
  sentences: [{ id: 's001', firstWord: 0, lastWord: 0 }],
};

const ANALYSIS: AnalysisPayload = {
  assetId: ASSET_ID,
  durationUs: 60_000_000,
  fillers: [{ endWord: 0, level: 'standard', startWord: 0 }],
  fingerprint: FP,
  schemaVersion: 1,
  sentences: [{ id: 's001', firstWord: 0, lastWord: 0 }],
  silences: [{ startUs: 1000, endUs: 2000 }],
  stutters: [{ endWord: 1, startWord: 0 }],
  transcriptId: TRANSCRIPT_ID,
  transcriptParamsHash: HASH,
};

const makeHandle = (name: string, paramsHash: string, reused: boolean): ArtifactHandle => {
  const dir = path.join(OUT_DIR, `${name}-artifact-dir`);
  const filePath = path.join(dir, `${name}.json`);
  return { paramsHash, dir, reused, files: [filePath], filePath };
};

const PREPARE_RESULT: PrepareAssetResult = {
  assetId: ASSET_ID,
  fingerprint: FP,
  probe: PROBE,
  probeArtifact: makeHandle('probe', '1'.repeat(64), true),
  normalize: null,
  proxy: makeHandle('proxy', '2'.repeat(64), false),
  thumbnails: makeHandle('thumbnails', '3'.repeat(64), false),
  waveform: makeHandle('waveform', '4'.repeat(64), true),
  energy: makeHandle('energy', '5'.repeat(64), true),
};

const TRANSCRIBE_RESULT: TranscribeAssetResult = {
  status: 'transcribed',
  reused: false,
  assetId: ASSET_ID,
  fingerprint: FP,
  probe: PROBE,
  asrAudio: makeHandle('asr', '6'.repeat(64), false),
  chunks: makeHandle('chunks', '7'.repeat(64), false),
  transcriptId: TRANSCRIPT_ID,
  transcript: TRANSCRIPT,
  transcriptArtifact: makeHandle('transcript', '8'.repeat(64), false),
};

const ANALYZE_RESULT: AnalyzeAssetResult = {
  status: 'analyzed',
  reused: false,
  assetId: ASSET_ID,
  fingerprint: FP,
  transcriptId: TRANSCRIPT_ID,
  transcriptParamsHash: HASH,
  analysis: ANALYSIS,
  analysisArtifact: makeHandle('analysis', '9'.repeat(64), false),
};

interface Streams {
  stdoutText: () => string;
  stderrText: () => string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const makeStreams = (): Streams => {
  let stdoutText = '';
  let stderrText = '';
  return {
    stdoutText: () => stdoutText,
    stderrText: () => stderrText,
    stdout: (text: string) => {
      stdoutText += text;
    },
    stderr: (text: string) => {
      stderrText += text;
    },
  };
};

const unexpectedCore = async (): Promise<never> => {
  throw new Error('unexpected @ave/core call');
};

const makeCore = (overrides: Partial<CliCore>): Partial<CliCore> => ({
  cachedProbe: unexpectedCore,
  prepareAsset: unexpectedCore,
  transcribeAsset: unexpectedCore,
  analyzeAsset: unexpectedCore,
  createEngineTranscriber: unexpectedCore,
  ...overrides,
});

const parseJson = (text: string): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('expected a JSON object');
  }
  return parsed as Record<string, unknown>;
};

const emitProgress = (options: { onProgress?: (event: PipelineProgressEvent) => void }): void => {
  options.onProgress?.({ stage: 'probe', status: 'start', progress: 0 });
  options.onProgress?.({ stage: 'probe', status: 'progress', progress: 0.5 });
  options.onProgress?.({ stage: 'probe', status: 'done', progress: 1 });
};

const makeEngineResult = (): EngineTranscriberResult => ({
  transcriber: {
    id: 'mock',
    transcribe: async () => TRANSCRIPT,
  },
  modelLabel: 'whisper-abc',
});

describe('CLI argument parsing and help', () => {
  it('prints usage for --help and -h with exit 0 and no core calls', async () => {
    for (const argv of [['--help'], ['-h'], ['probe', '--help']]) {
      const streams = makeStreams();
      const exitCode = await runCli(argv, {
        ...streams,
        env: {},
        core: makeCore({}),
      });
      expect(exitCode).toBe(0);
      expect(streams.stdoutText()).toContain('Usage:');
      expect(streams.stdoutText()).toContain('ave probe <source>');
      expect(streams.stdoutText()).toContain('ave prepare <source>');
      expect(streams.stdoutText()).toContain('ave transcribe <source>');
      expect(streams.stdoutText()).toContain('ave analyze <source>');
      expect(streams.stdoutText()).toContain('--filler-level off|standard|aggressive');
      expect(streams.stdoutText()).not.toContain('minimal');
      expect(streams.stderrText()).toBe('');
    }
  });

  it.each([
    ['missing command', []],
    ['unknown command', ['bogus']],
    ['unknown command with sentinel', [`sk-secret-command`]],
    ['missing source for probe', ['probe']],
    ['missing source for prepare', ['prepare', '--out', OUT_DIR]],
    ['missing --out for prepare', ['prepare', SOURCE]],
    ['missing --out for transcribe', ['transcribe', SOURCE]],
    ['missing --out for analyze', ['analyze', SOURCE]],
    ['missing flag value', ['prepare', SOURCE, '--out']],
    ['unknown flag', ['probe', SOURCE, '--bogus']],
    ['unknown flag value sentinel', ['probe', SOURCE, '--bogus=sk-secret-flag']],
    ['extra positional argument', ['probe', SOURCE, 'extra']],
    [
      'invalid thumb interval text',
      ['prepare', SOURCE, '--out', OUT_DIR, '--thumb-interval', 'abc'],
    ],
    ['invalid thumb interval zero', ['prepare', SOURCE, '--out', OUT_DIR, '--thumb-interval', '0']],
    [
      'invalid thumb interval too large',
      ['prepare', SOURCE, '--out', OUT_DIR, '--thumb-interval', '3601'],
    ],
    ['invalid engine', ['transcribe', SOURCE, '--out', OUT_DIR, '--engine', 'bogus']],
    [
      'invalid max chunk bytes low',
      ['transcribe', SOURCE, '--out', OUT_DIR, '--max-chunk-bytes', '364'],
    ],
    [
      'invalid max chunk bytes text',
      ['transcribe', SOURCE, '--out', OUT_DIR, '--max-chunk-bytes', '1.5'],
    ],
    ['invalid pause ms negative', ['analyze', SOURCE, '--out', OUT_DIR, '--pause-ms', '-1']],
    ['invalid pause ms decimal', ['analyze', SOURCE, '--out', OUT_DIR, '--pause-ms', '1.5']],
    ['invalid max words zero', ['analyze', SOURCE, '--out', OUT_DIR, '--max-words', '0']],
    ['invalid silence db text', ['analyze', SOURCE, '--out', OUT_DIR, '--silence-db', 'abc']],
    ['invalid silence db high', ['analyze', SOURCE, '--out', OUT_DIR, '--silence-db', '1']],
    ['invalid silence db low', ['analyze', SOURCE, '--out', OUT_DIR, '--silence-db', '-121']],
    ['invalid min silence ms', ['analyze', SOURCE, '--out', OUT_DIR, '--min-silence-ms', '1.5']],
    ['invalid filler language', ['analyze', SOURCE, '--out', OUT_DIR, '--filler-language', 'fr']],
    ['invalid stutter gap', ['analyze', SOURCE, '--out', OUT_DIR, '--stutter-gap-ms', '0']],
    [
      'invalid stutter max words',
      ['analyze', SOURCE, '--out', OUT_DIR, '--stutter-max-words', '6'],
    ],
  ])('returns exit 2 with safe stderr and empty stdout for %s', async (_name, argv) => {
    const streams = makeStreams();
    const exitCode = await runCli(argv, {
      ...streams,
      env: {},
      core: makeCore({}),
    });
    expect(exitCode).toBe(2);
    expect(streams.stdoutText()).toBe('');
    expect(streams.stderrText().trim()).not.toBe('');
    expect(streams.stderrText()).not.toContain('sk-secret');
    expect(streams.stderrText()).not.toContain(OUT_DIR);
    expect(streams.stderrText()).not.toContain(SOURCE);
  });

  it('rejects unsupported --filler-level minimal and bogus with exit 2, safe stderr, and empty stdout', async () => {
    for (const level of ['minimal', 'bogus']) {
      const streams = makeStreams();
      const exitCode = await runCli(
        ['analyze', SOURCE, '--out', OUT_DIR, '--filler-level', level],
        {
          ...streams,
          env: {},
          core: makeCore({}),
        },
      );
      expect(exitCode).toBe(2);
      expect(streams.stdoutText()).toBe('');
      expect(streams.stderrText()).toBe('Usage error: Invalid value for --filler-level.\n');
      expect(streams.stderrText()).not.toContain(SOURCE);
      expect(streams.stderrText()).not.toContain(OUT_DIR);
      expect(streams.stderrText()).not.toContain(level);
    }
  });
});

describe('CLI commands', () => {
  it('runs probe with --out, forwards exact options, and separates JSON stdout from progress stderr', async () => {
    const calls: { sourcePath: string; options: CachedProbeOptions }[] = [];
    const controller = new AbortController();
    const streams = makeStreams();
    const exitCode = await runCli(['probe', SOURCE, '--out', OUT_DIR], {
      ...streams,
      env: {},
      signal: controller.signal,
      core: makeCore({
        cachedProbe: async (sourcePath, options) => {
          calls.push({ sourcePath, options });
          emitProgress(options);
          return PROBE;
        },
      }),
    });

    expect(exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sourcePath).toBe(SOURCE);
    expect(calls[0]?.options.outDir).toBe(OUT_DIR);
    expect(calls[0]?.options.signal).toBe(controller.signal);
    expect(Object.keys(calls[0]?.options ?? {}).sort()).toEqual(['onProgress', 'outDir', 'signal']);
    expect(parseJson(streams.stdoutText())).toEqual(PROBE);
    expect(streams.stdoutText()).not.toContain('[probe]');
    expect(streams.stderrText()).toBe(
      '[probe] start 0%\n[probe] progress 50%\n[probe] done 100%\n',
    );
  });

  it('runs probe without --out using a temporary directory and cleans it up', async () => {
    const tempDir = path.join('C:\\temp', 'ave-probe-test-dir');
    const removed: string[] = [];
    const seenOutDirs: string[] = [];
    const streams = makeStreams();
    const exitCode = await runCli(['probe', SOURCE], {
      ...streams,
      env: {},
      makeTempDir: async () => tempDir,
      removeTempDir: async (dir) => {
        removed.push(dir);
      },
      core: makeCore({
        cachedProbe: async (_sourcePath, options) => {
          seenOutDirs.push(options.outDir);
          return PROBE;
        },
      }),
    });

    expect(exitCode).toBe(0);
    expect(seenOutDirs).toEqual([tempDir]);
    expect(removed).toEqual([tempDir]);
    expect(parseJson(streams.stdoutText())).toEqual(PROBE);
    expect(streams.stderrText()).toBe('');
  });

  it('cleans up the temporary probe directory when probe fails', async () => {
    const tempDir = path.join('C:\\temp', 'ave-probe-failure-dir');
    const removed: string[] = [];
    const streams = makeStreams();
    const exitCode = await runCli(['probe', SOURCE], {
      ...streams,
      env: {},
      makeTempDir: async () => tempDir,
      removeTempDir: async (dir) => {
        removed.push(dir);
      },
      core: makeCore({
        cachedProbe: async () => {
          throw new AveError('E_MEDIA_MISSING', 'We cannot find the media file.');
        },
      }),
    });

    expect(exitCode).toBe(1);
    expect(removed).toEqual([tempDir]);
    expect(streams.stdoutText()).toBe('');
    expect(streams.stderrText()).toBe('[E_MEDIA_MISSING] We cannot find the media file.\n');
  });

  it('runs prepare, forwards exact options, and prints a path-free JSON summary', async () => {
    const calls: { sourcePath: string; options: PrepareAssetOptions }[] = [];
    const controller = new AbortController();
    const streams = makeStreams();
    const exitCode = await runCli(['prepare', SOURCE, '--out', OUT_DIR, '--thumb-interval', '5'], {
      ...streams,
      env: {},
      signal: controller.signal,
      core: makeCore({
        prepareAsset: async (sourcePath, options) => {
          calls.push({ sourcePath, options });
          emitProgress(options);
          return PREPARE_RESULT;
        },
      }),
    });

    expect(exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sourcePath).toBe(SOURCE);
    expect(calls[0]?.options.outDir).toBe(OUT_DIR);
    expect(calls[0]?.options.thumbnailIntervalSec).toBe(5);
    expect(calls[0]?.options.signal).toBe(controller.signal);
    expect(Object.keys(calls[0]?.options ?? {}).sort()).toEqual([
      'onProgress',
      'outDir',
      'signal',
      'thumbnailIntervalSec',
    ]);
    const summary = parseJson(streams.stdoutText());
    expect(summary.assetId).toBe(ASSET_ID);
    expect(summary.fingerprint).toBe(FP);
    expect(summary.probe).toEqual(PROBE);
    expect(summary.artifacts).toEqual({
      probe: { paramsHash: '1'.repeat(64), reused: true, fileCount: 1 },
      normalize: null,
      proxy: { paramsHash: '2'.repeat(64), reused: false, fileCount: 1 },
      thumbnails: { paramsHash: '3'.repeat(64), reused: false, fileCount: 1 },
      waveform: { paramsHash: '4'.repeat(64), reused: true, fileCount: 1 },
      energy: { paramsHash: '5'.repeat(64), reused: true, fileCount: 1 },
    });
    expect(streams.stdoutText()).not.toContain(OUT_DIR);
    expect(streams.stdoutText()).not.toContain('artifact-dir');
    expect(streams.stderrText()).toBe(
      '[probe] start 0%\n[probe] progress 50%\n[probe] done 100%\n',
    );
  });

  it('omits optional prepare options when not provided', async () => {
    let seenOptions: PrepareAssetOptions | undefined;
    const streams = makeStreams();
    const exitCode = await runCli(['prepare', SOURCE, '--out', OUT_DIR], {
      ...streams,
      env: {},
      core: makeCore({
        prepareAsset: async (_sourcePath, options) => {
          seenOptions = options;
          return PREPARE_RESULT;
        },
      }),
    });

    expect(exitCode).toBe(0);
    expect(seenOptions).toBeDefined();
    expect(Object.keys(seenOptions ?? {}).sort()).toEqual(['onProgress', 'outDir', 'signal']);
  });

  it('resolves whisper env, builds the engine, forwards transcribe options, and prints a safe summary', async () => {
    const engineCalls: { config: EngineConfig; options: EngineTranscriberOptions | undefined }[] =
      [];
    const transcribeCalls: {
      sourcePath: string;
      outDir: string;
      options: TranscribeAssetOptions;
    }[] = [];
    const engineResult = makeEngineResult();
    const controller = new AbortController();
    const streams = makeStreams();
    const exitCode = await runCli(
      ['transcribe', SOURCE, '--out', OUT_DIR, '--language', 'en', '--max-chunk-bytes', '1000000'],
      {
        ...streams,
        env: {
          AVE_WHISPER_MODEL: WHISPER_MODEL,
          AVE_WHISPER_BIN: WHISPER_BIN,
          AVE_OPENAI_BASE_URL: OPENAI_BASE_URL,
          AVE_OPENAI_MODEL: 'openai-model',
          AVE_OPENAI_API_KEY: OPENAI_KEY,
        },
        signal: controller.signal,
        core: makeCore({
          createEngineTranscriber: async (config, options) => {
            engineCalls.push({ config, options });
            return engineResult;
          },
          transcribeAsset: async (sourcePath, outDir, options) => {
            transcribeCalls.push({ sourcePath, outDir, options });
            emitProgress(options);
            return TRANSCRIBE_RESULT;
          },
        }),
      },
    );

    expect(exitCode).toBe(0);
    expect(engineCalls).toHaveLength(1);
    expect(engineCalls[0]?.config).toEqual({
      engine: 'whisper',
      modelPath: WHISPER_MODEL,
      binaryPath: WHISPER_BIN,
    });
    expect(engineCalls[0]?.options).toEqual({ signal: controller.signal });
    expect(transcribeCalls).toHaveLength(1);
    expect(transcribeCalls[0]?.sourcePath).toBe(SOURCE);
    expect(transcribeCalls[0]?.outDir).toBe(OUT_DIR);
    expect(transcribeCalls[0]?.options.transcriber).toBe(engineResult.transcriber);
    expect(transcribeCalls[0]?.options.modelLabel).toBe(engineResult.modelLabel);
    expect(transcribeCalls[0]?.options.language).toBe('en');
    expect(transcribeCalls[0]?.options.maxChunkBytes).toBe(1_000_000);
    expect(transcribeCalls[0]?.options.signal).toBe(controller.signal);
    expect(Object.keys(transcribeCalls[0]?.options ?? {}).sort()).toEqual([
      'language',
      'maxChunkBytes',
      'modelLabel',
      'onProgress',
      'signal',
      'transcriber',
    ]);

    const summary = parseJson(streams.stdoutText());
    expect(summary).toEqual({
      status: 'transcribed',
      reused: false,
      assetId: ASSET_ID,
      fingerprint: FP,
      transcriptId: TRANSCRIPT_ID,
      transcriptParamsHash: '8'.repeat(64),
      transcriptLanguage: 'en',
      wordCount: 1,
      probe: PROBE,
      artifacts: {
        asrAudio: { paramsHash: '6'.repeat(64), reused: false, fileCount: 1 },
        chunks: { paramsHash: '7'.repeat(64), reused: false, fileCount: 1 },
        transcript: { paramsHash: '8'.repeat(64), reused: false, fileCount: 1 },
      },
    });
    for (const output of [streams.stdoutText(), streams.stderrText()]) {
      expect(output).not.toContain(TRANSCRIPT_TEXT);
      expect(output).not.toContain(OUT_DIR);
      expect(output).not.toContain('artifact-dir');
      expect(output).not.toContain(WHISPER_MODEL);
      expect(output).not.toContain(WHISPER_BIN);
      expect(output).not.toContain(OPENAI_KEY);
      expect(output).not.toContain(OPENAI_BASE_URL);
    }
    expect(streams.stderrText()).toBe(
      '[probe] start 0%\n[probe] progress 50%\n[probe] done 100%\n',
    );
  });

  it('omits optional transcribe options and uses the whisper default engine', async () => {
    let seenConfig: EngineConfig | undefined;
    let seenOptions: TranscribeAssetOptions | undefined;
    const streams = makeStreams();
    const exitCode = await runCli(['transcribe', SOURCE, '--out', OUT_DIR], {
      ...streams,
      env: { AVE_WHISPER_MODEL: WHISPER_MODEL },
      core: makeCore({
        createEngineTranscriber: async (config) => {
          seenConfig = config;
          return makeEngineResult();
        },
        transcribeAsset: async (_sourcePath, _outDir, options) => {
          seenOptions = options;
          return TRANSCRIBE_RESULT;
        },
      }),
    });

    expect(exitCode).toBe(0);
    expect(seenConfig).toEqual({ engine: 'whisper', modelPath: WHISPER_MODEL });
    expect(Object.keys(seenOptions ?? {}).sort()).toEqual([
      'modelLabel',
      'onProgress',
      'signal',
      'transcriber',
    ]);
  });

  it('resolves openai env without leaking the API key or base URL on success or error', async () => {
    let seenConfig: EngineConfig | undefined;
    const engineResult = makeEngineResult();
    const successStreams = makeStreams();
    const successCode = await runCli(
      ['transcribe', SOURCE, '--out', OUT_DIR, '--engine', 'openai'],
      {
        ...successStreams,
        env: {
          AVE_OPENAI_BASE_URL: OPENAI_BASE_URL,
          AVE_OPENAI_MODEL: 'gpt-4o-mini-transcribe',
          AVE_OPENAI_API_KEY: OPENAI_KEY,
        },
        core: makeCore({
          createEngineTranscriber: async (config) => {
            seenConfig = config;
            return engineResult;
          },
          transcribeAsset: async () => TRANSCRIBE_RESULT,
        }),
      },
    );

    expect(successCode).toBe(0);
    expect(seenConfig).toEqual({
      engine: 'openai',
      baseUrl: OPENAI_BASE_URL,
      model: 'gpt-4o-mini-transcribe',
      apiKey: OPENAI_KEY,
    });
    expect(successStreams.stdoutText()).not.toContain(OPENAI_KEY);
    expect(successStreams.stdoutText()).not.toContain(OPENAI_BASE_URL);
    expect(successStreams.stderrText()).not.toContain(OPENAI_KEY);
    expect(successStreams.stderrText()).not.toContain(OPENAI_BASE_URL);

    const errorStreams = makeStreams();
    const errorCode = await runCli(['transcribe', SOURCE, '--out', OUT_DIR, '--engine', 'openai'], {
      ...errorStreams,
      env: {
        AVE_OPENAI_BASE_URL: OPENAI_BASE_URL,
        AVE_OPENAI_MODEL: 'gpt-4o-mini-transcribe',
        AVE_OPENAI_API_KEY: OPENAI_KEY,
      },
      core: makeCore({
        createEngineTranscriber: async () => {
          throw new AveError('E_PROVIDER_AUTH', 'The provider rejected your key.');
        },
      }),
    });

    expect(errorCode).toBe(1);
    expect(errorStreams.stdoutText()).toBe('');
    expect(errorStreams.stderrText()).toBe('[E_PROVIDER_AUTH] The provider rejected your key.\n');
    expect(errorStreams.stderrText()).not.toContain(OPENAI_KEY);
    expect(errorStreams.stderrText()).not.toContain(OPENAI_BASE_URL);

    const unexpectedStreams = makeStreams();
    const unexpectedCode = await runCli(
      ['transcribe', SOURCE, '--out', OUT_DIR, '--engine', 'openai'],
      {
        ...unexpectedStreams,
        env: {
          AVE_OPENAI_BASE_URL: OPENAI_BASE_URL,
          AVE_OPENAI_MODEL: 'gpt-4o-mini-transcribe',
          AVE_OPENAI_API_KEY: OPENAI_KEY,
        },
        core: makeCore({
          createEngineTranscriber: async () => {
            throw new Error(`failed ${OPENAI_KEY} ${OPENAI_BASE_URL} ${SOURCE}`);
          },
        }),
      },
    );

    expect(unexpectedCode).toBe(1);
    expect(unexpectedStreams.stdoutText()).toBe('');
    expect(unexpectedStreams.stderrText()).toBe('[E_INTERNAL] The command failed.\n');
    expect(unexpectedStreams.stderrText()).not.toContain(OPENAI_KEY);
    expect(unexpectedStreams.stderrText()).not.toContain(OPENAI_BASE_URL);
  });

  it('runs analyze with all overrides, forwards exact options, and prints a safe summary', async () => {
    const calls: { sourcePath: string; options: AnalyzeAssetOptions }[] = [];
    const controller = new AbortController();
    const streams = makeStreams();
    const exitCode = await runCli(
      [
        'analyze',
        SOURCE,
        '--out',
        OUT_DIR,
        '--pause-ms',
        '900',
        '--max-words',
        '12',
        '--silence-db',
        '-32.5',
        '--min-silence-ms',
        '750',
        '--filler-level',
        'off',
        '--filler-language',
        'hi',
        '--stutter-gap-ms',
        '250',
        '--stutter-max-words',
        '2',
      ],
      {
        ...streams,
        env: {},
        signal: controller.signal,
        core: makeCore({
          analyzeAsset: async (sourcePath, options) => {
            calls.push({ sourcePath, options });
            emitProgress(options);
            return ANALYZE_RESULT;
          },
        }),
      },
    );

    expect(exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sourcePath).toBe(SOURCE);
    expect(calls[0]?.options.outDir).toBe(OUT_DIR);
    expect(calls[0]?.options.sentences).toEqual({ pauseMs: 900, maxWords: 12 });
    expect(calls[0]?.options.silences).toEqual({ thresholdDb: -32.5, minDurationMs: 750 });
    expect(calls[0]?.options.fillers).toEqual({ level: 'off', language: 'hi' });
    expect(calls[0]?.options.stutters).toEqual({ maxGapMs: 250, maxPhraseWords: 2 });
    expect(calls[0]?.options.signal).toBe(controller.signal);
    expect(Object.keys(calls[0]?.options ?? {}).sort()).toEqual([
      'fillers',
      'onProgress',
      'outDir',
      'sentences',
      'signal',
      'silences',
      'stutters',
    ]);

    expect(parseJson(streams.stdoutText())).toEqual({
      status: 'analyzed',
      reused: false,
      assetId: ASSET_ID,
      fingerprint: FP,
      transcriptId: TRANSCRIPT_ID,
      transcriptParamsHash: HASH,
      durationUs: 60_000_000,
      counts: { sentences: 1, silences: 1, fillers: 1, stutters: 1 },
      analysisArtifact: { paramsHash: '9'.repeat(64), reused: false, fileCount: 1 },
    });
    expect(streams.stdoutText()).not.toContain(OUT_DIR);
    expect(streams.stdoutText()).not.toContain(TRANSCRIPT_TEXT);
    expect(streams.stderrText()).toBe(
      '[probe] start 0%\n[probe] progress 50%\n[probe] done 100%\n',
    );
  });

  it('omits analyze stage options when no overrides are supplied', async () => {
    let seenOptions: AnalyzeAssetOptions | undefined;
    const streams = makeStreams();
    const exitCode = await runCli(['analyze', SOURCE, '--out', OUT_DIR], {
      ...streams,
      env: {},
      core: makeCore({
        analyzeAsset: async (_sourcePath, options) => {
          seenOptions = options;
          return ANALYZE_RESULT;
        },
      }),
    });

    expect(exitCode).toBe(0);
    expect(Object.keys(seenOptions ?? {}).sort()).toEqual(['onProgress', 'outDir', 'signal']);
  });

  it('supports partial analyze overrides without inventing other stage keys', async () => {
    for (const level of ['standard', 'aggressive'] as const) {
      let seenOptions: AnalyzeAssetOptions | undefined;
      const streams = makeStreams();
      const exitCode = await runCli(
        ['analyze', SOURCE, '--out', OUT_DIR, '--filler-level', level, '--stutter-max-words', '5'],
        {
          ...streams,
          env: {},
          core: makeCore({
            analyzeAsset: async (_sourcePath, options) => {
              seenOptions = options;
              return ANALYZE_RESULT;
            },
          }),
        },
      );

      expect(exitCode).toBe(0);
      expect(seenOptions?.fillers).toEqual({ level });
      expect(seenOptions?.stutters).toEqual({ maxPhraseWords: 5 });
      expect(seenOptions?.sentences).toBeUndefined();
      expect(seenOptions?.silences).toBeUndefined();
    }
  });
});

describe('CLI errors, cancellation and signals', () => {
  it.each([
    [
      'probe',
      ['probe', SOURCE, '--out', OUT_DIR],
      'cachedProbe',
      new AveError('E_MEDIA_UNSUPPORTED', 'This file cannot be edited yet.'),
      '[E_MEDIA_UNSUPPORTED] This file cannot be edited yet.\n',
    ],
    [
      'prepare',
      ['prepare', SOURCE, '--out', OUT_DIR],
      'prepareAsset',
      new AveError('E_DISK_SPACE', 'Not enough free space on the disk.'),
      '[E_DISK_SPACE] Not enough free space on the disk.\n',
    ],
    [
      'transcribe',
      ['transcribe', SOURCE, '--out', OUT_DIR],
      'transcribeAsset',
      new AveError(
        'E_ASR_FAILED',
        'Transcription failed (provider/local). Try another provider or model.',
      ),
      '[E_ASR_FAILED] Transcription failed (provider/local). Try another provider or model.\n',
    ],
    [
      'analyze',
      ['analyze', SOURCE, '--out', OUT_DIR],
      'analyzeAsset',
      new AveError('E_INTERNAL', 'The analysis could not be completed.'),
      '[E_INTERNAL] The analysis could not be completed.\n',
    ],
  ] as const)(
    'maps %s AveError to exit 1 with [CODE] message and empty stdout',
    async (_name, argv, method, error, expectedStderr) => {
      const streams = makeStreams();
      const core = makeCore({
        createEngineTranscriber: async () => makeEngineResult(),
        [method]: async () => {
          throw error;
        },
      });
      const exitCode = await runCli(argv, {
        ...streams,
        env: { AVE_WHISPER_MODEL: WHISPER_MODEL },
        core,
      });
      expect(exitCode).toBe(1);
      expect(streams.stdoutText()).toBe('');
      expect(streams.stderrText()).toBe(expectedStderr);
      expect(streams.stderrText()).not.toContain(SOURCE);
      expect(streams.stderrText()).not.toContain(OUT_DIR);
    },
  );

  it('maps unexpected errors to fixed E_INTERNAL without leaking paths or secrets', async () => {
    const streams = makeStreams();
    const exitCode = await runCli(['prepare', SOURCE, '--out', OUT_DIR], {
      ...streams,
      env: {},
      core: makeCore({
        prepareAsset: async () => {
          throw new Error(`boom ${SOURCE} ${OUT_DIR} ${OPENAI_KEY}`);
        },
      }),
    });
    expect(exitCode).toBe(1);
    expect(streams.stdoutText()).toBe('');
    expect(streams.stderrText()).toBe('[E_INTERNAL] The command failed.\n');
    expect(streams.stderrText()).not.toContain(SOURCE);
    expect(streams.stderrText()).not.toContain(OUT_DIR);
    expect(streams.stderrText()).not.toContain(OPENAI_KEY);
  });

  it('forwards the same abort signal to every core call and reports cancellation', async () => {
    const controller = new AbortController();
    const seenSignals: AbortSignal[] = [];
    const streams = makeStreams();
    const exitCode = await runCli(['transcribe', SOURCE, '--out', OUT_DIR], {
      ...streams,
      env: { AVE_WHISPER_MODEL: WHISPER_MODEL },
      signal: controller.signal,
      core: makeCore({
        createEngineTranscriber: async (_config, options) => {
          if (options?.signal !== undefined) seenSignals.push(options.signal);
          return makeEngineResult();
        },
        transcribeAsset: async (_sourcePath, _outDir, options) => {
          seenSignals.push(options.signal as AbortSignal);
          controller.abort();
          const error = new Error('aborted with secret');
          error.name = 'AbortError';
          throw error;
        },
      }),
    });

    expect(exitCode).toBe(1);
    expect(seenSignals).toEqual([controller.signal, controller.signal]);
    expect(controller.signal.aborted).toBe(true);
    expect(streams.stdoutText()).toBe('');
    expect(streams.stderrText()).toBe('[E_CANCELLED] The pipeline operation was cancelled.\n');
  });

  it('reports pre-aborted cancellation from core with exit 1', async () => {
    const controller = new AbortController();
    controller.abort();
    const streams = makeStreams();
    const exitCode = await runCli(['probe', SOURCE, '--out', OUT_DIR], {
      ...streams,
      env: {},
      signal: controller.signal,
      core: makeCore({
        cachedProbe: async (_sourcePath, options) => {
          expect(options.signal).toBe(controller.signal);
          expect(options.signal?.aborted).toBe(true);
          throw new AveError('E_CANCELLED', 'The pipeline operation was cancelled.');
        },
      }),
    });
    expect(exitCode).toBe(1);
    expect(streams.stdoutText()).toBe('');
    expect(streams.stderrText()).toBe('[E_CANCELLED] The pipeline operation was cancelled.\n');
  });

  it('binds SIGINT and SIGTERM to one shared AbortController and unbinds cleanly', () => {
    const listeners = new Map<string, () => void>();
    const fakeProcess = {
      once: (signal: 'SIGINT' | 'SIGTERM', listener: () => void) => {
        listeners.set(signal, listener);
      },
      off: (signal: 'SIGINT' | 'SIGTERM', listener: () => void) => {
        if (listeners.get(signal) === listener) listeners.delete(signal);
      },
    };
    const controller = new AbortController();
    const dispose = bindAbortSignals(fakeProcess, controller);
    expect(listeners.has('SIGINT')).toBe(true);
    expect(listeners.has('SIGTERM')).toBe(true);
    expect(controller.signal.aborted).toBe(false);
    listeners.get('SIGINT')?.();
    expect(controller.signal.aborted).toBe(true);
    dispose();
    expect(listeners.size).toBe(0);
  });

  it('runs the real entry point via the repo loader for --help and usage errors', () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
    const loaderPath = path.join(repoRoot, 'apps', 'cli', 'src', 'loader.mjs');
    const mainPath = path.join(repoRoot, 'apps', 'cli', 'src', 'main.ts');
    const help = spawnSync(
      process.execPath,
      ['--import', pathToFileURL(loaderPath).href, mainPath, '--help'],
      { encoding: 'utf8', cwd: repoRoot },
    );
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Usage:');
    expect(help.stderr).toBe('');

    const invalid = spawnSync(
      process.execPath,
      ['--import', pathToFileURL(loaderPath).href, mainPath, 'unknown-command'],
      { encoding: 'utf8', cwd: repoRoot },
    );
    expect(invalid.status).toBe(2);
    expect(invalid.stdout).toBe('');
    expect(invalid.stderr.trim()).not.toBe('');
    expect(invalid.stderr).not.toContain('unknown-command');
  });
});
