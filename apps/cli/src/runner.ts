import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  analyzeAsset,
  cachedProbe,
  createEngineTranscriber,
  mapPipelineError,
  prepareAsset,
  transcribeAsset,
  type AnalyzeAssetOptions,
  type AnalyzeAssetResult,
  type EngineConfig,
  type EngineTranscriberOptions,
  type EngineTranscriberResult,
  type PipelineProgressEvent,
  type PrepareAssetOptions,
  type PrepareAssetResult,
  type TranscribeAssetOptions,
  type TranscribeAssetResult,
} from '@ave/core';
import {
  parseCliArgs,
  usageText,
  type AnalyzeCommand,
  type CliCommand,
  type PrepareCommand,
  type ProbeCommand,
  type TranscribeCommand,
} from './args.js';

/** Injectable engine factory dependency for tests. */
export type CreateEngineTranscriberFn = (
  config: EngineConfig,
  options?: EngineTranscriberOptions,
) => Promise<EngineTranscriberResult>;

/** Core pipeline functions used by the CLI; all are injectable for always-on tests. */
export interface CliCore {
  cachedProbe: typeof cachedProbe;
  prepareAsset: typeof prepareAsset;
  transcribeAsset: typeof transcribeAsset;
  analyzeAsset: typeof analyzeAsset;
  createEngineTranscriber: CreateEngineTranscriberFn;
}

/** Options for {@link runCli}; all I/O and core calls are injectable. */
export interface CliRunOptions {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
  core?: Partial<CliCore>;
  makeTempDir?: () => Promise<string>;
  removeTempDir?: (dir: string) => Promise<void>;
}

const DEFAULT_CORE: CliCore = {
  cachedProbe,
  prepareAsset,
  transcribeAsset,
  analyzeAsset,
  createEngineTranscriber: (config, options) => createEngineTranscriber(config, options),
};

const defaultMakeTempDir = (): Promise<string> => mkdtemp(path.join(os.tmpdir(), 'ave-probe-'));
const defaultRemoveTempDir = (dir: string): Promise<void> =>
  rm(dir, { recursive: true, force: true });

/**
 * Format one progress event as a concise stderr line without paths, secrets or
 * transcript text.
 */
export function formatProgress(event: PipelineProgressEvent): string {
  const value = Number.isFinite(event.progress) ? Math.min(1, Math.max(0, event.progress)) : 0;
  return `[${event.stage}] ${event.status} ${Math.round(value * 100)}%\n`;
}

interface CliContext {
  core: CliCore;
  env: Readonly<Record<string, string | undefined>>;
  signal: AbortSignal;
  stdout: (text: string) => void;
  onProgress: (event: PipelineProgressEvent) => void;
  makeTempDir: () => Promise<string>;
  removeTempDir: (dir: string) => Promise<void>;
}

interface HandleLike {
  paramsHash: string;
  reused: boolean;
  files: readonly string[];
}

interface HandleSummary {
  paramsHash: string;
  reused: boolean;
  fileCount: number;
}

function summarizeHandle(handle: HandleLike): HandleSummary {
  return {
    paramsHash: handle.paramsHash,
    reused: handle.reused,
    fileCount: handle.files.length,
  };
}

function summarizePrepare(result: PrepareAssetResult): unknown {
  return {
    assetId: result.assetId,
    fingerprint: result.fingerprint,
    probe: result.probe,
    artifacts: {
      probe: summarizeHandle(result.probeArtifact),
      normalize: result.normalize === null ? null : summarizeHandle(result.normalize),
      proxy: result.proxy === null ? null : summarizeHandle(result.proxy),
      thumbnails: result.thumbnails === null ? null : summarizeHandle(result.thumbnails),
      waveform: result.waveform === null ? null : summarizeHandle(result.waveform),
      energy: result.energy === null ? null : summarizeHandle(result.energy),
    },
  };
}

function summarizeTranscribe(result: TranscribeAssetResult): unknown {
  return {
    status: result.status,
    reused: result.reused,
    assetId: result.assetId,
    fingerprint: result.fingerprint,
    transcriptId: result.transcriptId,
    transcriptParamsHash: result.transcriptArtifact.paramsHash,
    transcriptLanguage: result.transcript.language,
    wordCount: result.transcript.words.length,
    probe: result.probe,
    artifacts: {
      asrAudio: result.asrAudio === null ? null : summarizeHandle(result.asrAudio),
      chunks: result.chunks === null ? null : summarizeHandle(result.chunks),
      transcript: summarizeHandle(result.transcriptArtifact),
    },
  };
}

function summarizeAnalyze(result: AnalyzeAssetResult): unknown {
  return {
    status: result.status,
    reused: result.reused,
    assetId: result.assetId,
    fingerprint: result.fingerprint,
    transcriptId: result.transcriptId,
    transcriptParamsHash: result.transcriptParamsHash,
    durationUs: result.analysis.durationUs,
    counts: {
      sentences: result.analysis.sentences.length,
      silences: result.analysis.silences.length,
      fillers: result.analysis.fillers.length,
      stutters: result.analysis.stutters.length,
    },
    analysisArtifact: summarizeHandle(result.analysisArtifact),
  };
}

function writeJson(write: (text: string) => void, value: unknown): void {
  write(`${JSON.stringify(value, null, 2)}\n`);
}

function buildEngineConfig(
  command: TranscribeCommand,
  env: Readonly<Record<string, string | undefined>>,
): EngineConfig {
  if (command.engine === 'openai') {
    const baseUrl = env.AVE_OPENAI_BASE_URL ?? '';
    const model = env.AVE_OPENAI_MODEL ?? '';
    const apiKey = env.AVE_OPENAI_API_KEY;
    return {
      engine: 'openai',
      baseUrl,
      model,
      ...(apiKey === undefined || apiKey === '' ? {} : { apiKey }),
    };
  }
  const modelPath = env.AVE_WHISPER_MODEL ?? '';
  const binaryPath = env.AVE_WHISPER_BIN;
  return {
    engine: 'whisper',
    modelPath,
    ...(binaryPath === undefined || binaryPath === '' ? {} : { binaryPath }),
  };
}

async function runProbe(command: ProbeCommand, context: CliContext): Promise<void> {
  if (command.outDir !== undefined) {
    const probe = await context.core.cachedProbe(command.source, {
      outDir: command.outDir,
      signal: context.signal,
      onProgress: context.onProgress,
    });
    writeJson(context.stdout, probe);
    return;
  }
  const tempDir = await context.makeTempDir();
  try {
    const probe = await context.core.cachedProbe(command.source, {
      outDir: tempDir,
      signal: context.signal,
      onProgress: context.onProgress,
    });
    writeJson(context.stdout, probe);
  } finally {
    await context.removeTempDir(tempDir).catch(() => undefined);
  }
}

async function runPrepare(command: PrepareCommand, context: CliContext): Promise<void> {
  const options: PrepareAssetOptions = {
    outDir: command.outDir,
    ...(command.thumbnailIntervalSec === undefined
      ? {}
      : { thumbnailIntervalSec: command.thumbnailIntervalSec }),
    signal: context.signal,
    onProgress: context.onProgress,
  };
  const result = await context.core.prepareAsset(command.source, options);
  writeJson(context.stdout, summarizePrepare(result));
}

async function runTranscribe(command: TranscribeCommand, context: CliContext): Promise<void> {
  const config = buildEngineConfig(command, context.env);
  const engine = await context.core.createEngineTranscriber(config, { signal: context.signal });
  const options: TranscribeAssetOptions = {
    transcriber: engine.transcriber,
    modelLabel: engine.modelLabel,
    ...(command.language === undefined ? {} : { language: command.language }),
    ...(command.maxChunkBytes === undefined ? {} : { maxChunkBytes: command.maxChunkBytes }),
    signal: context.signal,
    onProgress: context.onProgress,
  };
  const result = await context.core.transcribeAsset(command.source, command.outDir, options);
  writeJson(context.stdout, summarizeTranscribe(result));
}

async function runAnalyze(command: AnalyzeCommand, context: CliContext): Promise<void> {
  const options: AnalyzeAssetOptions = {
    outDir: command.outDir,
    ...(command.sentences === undefined ? {} : { sentences: command.sentences }),
    ...(command.silences === undefined ? {} : { silences: command.silences }),
    ...(command.fillers === undefined ? {} : { fillers: command.fillers }),
    ...(command.stutters === undefined ? {} : { stutters: command.stutters }),
    signal: context.signal,
    onProgress: context.onProgress,
  };
  const result = await context.core.analyzeAsset(command.source, options);
  writeJson(context.stdout, summarizeAnalyze(result));
}

async function executeCommand(command: CliCommand, context: CliContext): Promise<void> {
  switch (command.command) {
    case 'probe':
      await runProbe(command, context);
      return;
    case 'prepare':
      await runPrepare(command, context);
      return;
    case 'transcribe':
      await runTranscribe(command, context);
      return;
    case 'analyze':
      await runAnalyze(command, context);
      return;
  }
}

/**
 * Run one CLI invocation and resolve to its process exit code: `0` on success
 * or help, `2` on usage/argument errors, and `1` on pipeline/operational
 * failures. Stdout receives only final JSON (or usage); progress and safe error
 * lines go to stderr.
 */
export async function runCli(
  argv: readonly string[],
  options: CliRunOptions = {},
): Promise<number> {
  const stdout =
    options.stdout ??
    ((text: string): void => {
      process.stdout.write(text);
    });
  const stderr =
    options.stderr ??
    ((text: string): void => {
      process.stderr.write(text);
    });
  const parsed = parseCliArgs(argv);
  if (parsed.kind === 'help') {
    stdout(usageText);
    return 0;
  }
  if (parsed.kind === 'usage-error') {
    stderr(`Usage error: ${parsed.message}\n`);
    return 2;
  }

  const signal = options.signal ?? new AbortController().signal;
  const core: CliCore = { ...DEFAULT_CORE, ...options.core };
  const context: CliContext = {
    core,
    env: options.env ?? process.env,
    signal,
    stdout,
    onProgress: (event: PipelineProgressEvent): void => {
      stderr(formatProgress(event));
    },
    makeTempDir: options.makeTempDir ?? defaultMakeTempDir,
    removeTempDir: options.removeTempDir ?? defaultRemoveTempDir,
  };

  try {
    await executeCommand(parsed.command, context);
    return 0;
  } catch (error) {
    const mapped = mapPipelineError(error, {
      signal,
      fallbackMessage: 'The command failed.',
      fallbackReason: 'cli command failed',
    });
    stderr(`[${mapped.code}] ${mapped.message}\n`);
    return 1;
  }
}
