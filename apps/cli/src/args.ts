import type {
  AnalyzeFillersOptions,
  AnalyzeSentencesOptions,
  AnalyzeSilencesOptions,
  AnalyzeStuttersOptions,
} from '@ave/core';

/** CLI command names supported by the thin runner. */
export type CliCommandName = 'probe' | 'prepare' | 'transcribe' | 'analyze';

/** Transcription engines selectable from the CLI. */
export type TranscribeEngine = 'whisper' | 'openai';

/** CLI values for `--filler-level`, matching core `FillerLevel`. */
export type CliFillerLevel = 'off' | 'standard' | 'aggressive';

/** CLI values for `--filler-language`. */
export type CliFillerLanguage = 'en' | 'hi';

/** Parsed `ave probe` command. */
export interface ProbeCommand {
  command: 'probe';
  source: string;
  outDir?: string;
}

/** Parsed `ave prepare` command. */
export interface PrepareCommand {
  command: 'prepare';
  source: string;
  outDir: string;
  thumbnailIntervalSec?: number;
}

/** Parsed `ave transcribe` command. */
export interface TranscribeCommand {
  command: 'transcribe';
  source: string;
  outDir: string;
  engine: TranscribeEngine;
  language?: string;
  maxChunkBytes?: number;
}

/** Parsed `ave analyze` command with resolved stage overrides. */
export interface AnalyzeCommand {
  command: 'analyze';
  source: string;
  outDir: string;
  sentences?: AnalyzeSentencesOptions;
  silences?: AnalyzeSilencesOptions;
  fillers?: AnalyzeFillersOptions;
  stutters?: AnalyzeStuttersOptions;
}

/** Any parsed CLI command. */
export type CliCommand = ProbeCommand | PrepareCommand | TranscribeCommand | AnalyzeCommand;

/** Result of parsing raw CLI arguments without touching the filesystem or environment. */
export type ParsedCliArgs =
  | { kind: 'help' }
  | { kind: 'command'; command: CliCommand }
  | { kind: 'usage-error'; message: string };

type OptionKind = 'string' | 'integer' | 'number' | 'enum';

interface OptionSpec {
  kind: OptionKind;
  min?: number;
  max?: number;
  values?: readonly string[];
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const INTEGER_PATTERN = /^\d+$/;
const NUMBER_PATTERN = /^-?(?:\d+(?:\.\d+)?|\.\d+)$/;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

const OPTION_SPECS: Readonly<Record<CliCommandName, Readonly<Record<string, OptionSpec>>>> = {
  probe: {
    '--out': { kind: 'string' },
  },
  prepare: {
    '--out': { kind: 'string' },
    '--thumb-interval': { kind: 'integer', min: 1, max: 3600 },
  },
  transcribe: {
    '--out': { kind: 'string' },
    '--engine': { kind: 'enum', values: ['whisper', 'openai'] },
    '--language': { kind: 'string' },
    '--max-chunk-bytes': { kind: 'integer', min: 365, max: 0xffff_ffff },
  },
  analyze: {
    '--out': { kind: 'string' },
    '--pause-ms': { kind: 'integer', min: 0, max: MAX_SAFE },
    '--max-words': { kind: 'integer', min: 1, max: MAX_SAFE },
    '--silence-db': { kind: 'number', min: -120, max: 0 },
    '--min-silence-ms': { kind: 'integer', min: 1, max: MAX_SAFE },
    '--filler-level': { kind: 'enum', values: ['off', 'standard', 'aggressive'] },
    '--filler-language': { kind: 'enum', values: ['en', 'hi'] },
    '--stutter-gap-ms': { kind: 'integer', min: 1, max: MAX_SAFE },
    '--stutter-max-words': { kind: 'integer', min: 1, max: 5 },
  },
};

/** Concise usage text printed to stdout for `--help` / `-h`. */
export const usageText = [
  'Usage:',
  '  ave probe <source> [--out <dir>]',
  '  ave prepare <source> --out <dir> [--thumb-interval <sec>]',
  '  ave transcribe <source> --out <dir> [--engine whisper|openai] [--language <code>] [--max-chunk-bytes <n>]',
  '  ave analyze <source> --out <dir> [--pause-ms <n>] [--max-words <n>] [--silence-db <n>] [--min-silence-ms <n>] [--filler-level off|standard|aggressive] [--filler-language en|hi] [--stutter-gap-ms <n>] [--stutter-max-words <n>]',
  '  ave --help | -h',
  '',
  'Transcribe environment: AVE_WHISPER_MODEL, AVE_WHISPER_BIN, AVE_OPENAI_BASE_URL, AVE_OPENAI_MODEL, AVE_OPENAI_API_KEY',
  '',
].join('\n');

function isNonBlank(value: string): boolean {
  return value.trim() !== '' && !CONTROL_CHARS.test(value);
}

function usageError(message: string): ParsedCliArgs {
  return { kind: 'usage-error', message };
}

function isCommandName(value: string): value is CliCommandName {
  return value === 'probe' || value === 'prepare' || value === 'transcribe' || value === 'analyze';
}

function validateOptionValue(spec: OptionSpec, raw: string): boolean {
  if (spec.kind === 'string') return isNonBlank(raw);
  if (spec.kind === 'enum') return spec.values?.includes(raw) === true;
  if (spec.kind === 'integer') {
    if (!INTEGER_PATTERN.test(raw)) return false;
    const value = Number(raw);
    return (
      Number.isSafeInteger(value) && value >= (spec.min ?? 0) && value <= (spec.max ?? MAX_SAFE)
    );
  }
  if (!NUMBER_PATTERN.test(raw)) return false;
  const value = Number(raw);
  return (
    Number.isFinite(value) && value >= (spec.min ?? -Infinity) && value <= (spec.max ?? Infinity)
  );
}

interface ParsedOptions {
  source: string;
  values: Map<string, string>;
}

function parseOptions(
  command: CliCommandName,
  tokens: readonly string[],
): { kind: 'help' } | { kind: 'error'; message: string } | { kind: 'ok'; options: ParsedOptions } {
  const specs = OPTION_SPECS[command];
  const values = new Map<string, string>();
  let source: string | undefined;
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === undefined) break;
    if (token === '--help' || token === '-h') return { kind: 'help' };
    if (token.startsWith('--')) {
      const equalsIndex = token.indexOf('=');
      const flag = equalsIndex === -1 ? token : token.slice(0, equalsIndex);
      const spec = Object.hasOwn(specs, flag) ? specs[flag] : undefined;
      if (spec === undefined) return { kind: 'error', message: 'Unknown option.' };
      let raw: string | undefined;
      if (equalsIndex === -1) {
        raw = tokens[index + 1];
        if (raw === undefined || raw === '-h' || raw.startsWith('--')) {
          return { kind: 'error', message: `Missing value for ${flag}.` };
        }
        index += 2;
      } else {
        raw = token.slice(equalsIndex + 1);
        index += 1;
      }
      if (!validateOptionValue(spec, raw)) {
        return { kind: 'error', message: `Invalid value for ${flag}.` };
      }
      values.set(flag, raw);
      continue;
    }
    if (token.startsWith('-')) return { kind: 'error', message: 'Unknown option.' };
    if (source !== undefined) return { kind: 'error', message: 'Unexpected extra argument.' };
    if (!isNonBlank(token)) return { kind: 'error', message: 'Missing source path.' };
    source = token;
    index += 1;
  }
  if (source === undefined) return { kind: 'error', message: 'Missing source path.' };
  return { kind: 'ok', options: { source, values } };
}

function optionalInt(values: Map<string, string>, flag: string): number | undefined {
  const raw = values.get(flag);
  return raw === undefined ? undefined : Number(raw);
}

function optionalNumber(values: Map<string, string>, flag: string): number | undefined {
  const raw = values.get(flag);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return value === 0 ? 0 : value;
}

function buildProbe(options: ParsedOptions): ParsedCliArgs {
  const outDir = options.values.get('--out');
  return {
    kind: 'command',
    command: {
      command: 'probe',
      source: options.source,
      ...(outDir === undefined ? {} : { outDir }),
    },
  };
}

function buildPrepare(options: ParsedOptions): ParsedCliArgs {
  const outDir = options.values.get('--out');
  if (outDir === undefined) return usageError('Missing --out directory.');
  const thumbnailIntervalSec = optionalInt(options.values, '--thumb-interval');
  return {
    kind: 'command',
    command: {
      command: 'prepare',
      source: options.source,
      outDir,
      ...(thumbnailIntervalSec === undefined ? {} : { thumbnailIntervalSec }),
    },
  };
}

function buildTranscribe(options: ParsedOptions): ParsedCliArgs {
  const outDir = options.values.get('--out');
  if (outDir === undefined) return usageError('Missing --out directory.');
  const rawEngine = options.values.get('--engine');
  const engine: TranscribeEngine = rawEngine === 'openai' ? 'openai' : 'whisper';
  const language = options.values.get('--language');
  const maxChunkBytes = optionalInt(options.values, '--max-chunk-bytes');
  return {
    kind: 'command',
    command: {
      command: 'transcribe',
      source: options.source,
      outDir,
      engine,
      ...(language === undefined ? {} : { language }),
      ...(maxChunkBytes === undefined ? {} : { maxChunkBytes }),
    },
  };
}

function buildAnalyze(options: ParsedOptions): ParsedCliArgs {
  const outDir = options.values.get('--out');
  if (outDir === undefined) return usageError('Missing --out directory.');

  const sentences: AnalyzeSentencesOptions = {};
  const pauseMs = optionalInt(options.values, '--pause-ms');
  if (pauseMs !== undefined) sentences.pauseMs = pauseMs;
  const maxWords = optionalInt(options.values, '--max-words');
  if (maxWords !== undefined) sentences.maxWords = maxWords;
  const hasSentences = pauseMs !== undefined || maxWords !== undefined;

  const silences: AnalyzeSilencesOptions = {};
  const thresholdDb = optionalNumber(options.values, '--silence-db');
  if (thresholdDb !== undefined) silences.thresholdDb = thresholdDb;
  const minDurationMs = optionalInt(options.values, '--min-silence-ms');
  if (minDurationMs !== undefined) silences.minDurationMs = minDurationMs;
  const hasSilences = thresholdDb !== undefined || minDurationMs !== undefined;

  const fillers: AnalyzeFillersOptions = {};
  const rawLevel = options.values.get('--filler-level');
  if (rawLevel === 'off' || rawLevel === 'standard' || rawLevel === 'aggressive') {
    fillers.level = rawLevel;
  }
  const rawLanguage = options.values.get('--filler-language');
  if (rawLanguage === 'en' || rawLanguage === 'hi') fillers.language = rawLanguage;
  const hasFillers = fillers.level !== undefined || fillers.language !== undefined;

  const stutters: AnalyzeStuttersOptions = {};
  const maxGapMs = optionalInt(options.values, '--stutter-gap-ms');
  if (maxGapMs !== undefined) stutters.maxGapMs = maxGapMs;
  const maxPhraseWords = optionalInt(options.values, '--stutter-max-words');
  if (maxPhraseWords !== undefined) stutters.maxPhraseWords = maxPhraseWords;
  const hasStutters = maxGapMs !== undefined || maxPhraseWords !== undefined;

  return {
    kind: 'command',
    command: {
      command: 'analyze',
      source: options.source,
      outDir,
      ...(hasSentences ? { sentences } : {}),
      ...(hasSilences ? { silences } : {}),
      ...(hasFillers ? { fillers } : {}),
      ...(hasStutters ? { stutters } : {}),
    },
  };
}

/**
 * Parse raw CLI arguments into a command, help request or fixed usage error.
 * All validation messages are static and never echo paths, flag values or
 * environment secrets.
 */
export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const first = argv[0];
  if (first === undefined) return usageError('Missing command.');
  if (first === '--help' || first === '-h') return { kind: 'help' };
  if (!isCommandName(first)) return usageError('Unknown command.');
  const parsed = parseOptions(first, argv.slice(1));
  if (parsed.kind === 'help') return { kind: 'help' };
  if (parsed.kind === 'error') return usageError(parsed.message);
  switch (first) {
    case 'probe':
      return buildProbe(parsed.options);
    case 'prepare':
      return buildPrepare(parsed.options);
    case 'transcribe':
      return buildTranscribe(parsed.options);
    case 'analyze':
      return buildAnalyze(parsed.options);
  }
}
