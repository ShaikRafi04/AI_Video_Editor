import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from '../../../packages/schema/node_modules/zod/index.js';

/** Default deterministic sampling seed for Spike S1 timing rows. */
export const DEFAULT_S1_SEED = 20261217;

/** Default number of timing-check words sampled per clip. */
export const DEFAULT_S1_SAMPLE_SIZE = 20;

/** Default timing evaluation match window in seconds. */
export const DEFAULT_S1_MATCH_WINDOW_SEC = 5.0;

/** Default requested transcription language. */
export const DEFAULT_S1_LANGUAGE = 'auto';

/** Default run identifier used in the default output path. */
export const DEFAULT_S1_RUN_ID = 's1-run';

/** CLI/environment parsing context; relative paths resolve against `cwd`. */
export interface S1ParseOptions {
  cwd: string;
  repoRoot?: string;
  osTmpDir?: string;
}

/** One local whisper.cpp engine configured by `--local-model` or environment variables. */
export interface S1LocalModelConfig {
  id: string;
  modelPath: string;
}

/** One OpenAI-compatible cloud ASR profile configured by `AVE_S1_CLOUD_n_*` variables. */
export interface S1CloudProfileConfig {
  id: string;
  baseUrl: string;
  apiKey: string | null;
  model: string;
  pricePerHourUsd: number | null;
  minBillableSec: number;
}

/** Parsed configuration for a Spike S1 comparison run. */
export interface S1RunConfig {
  kind: 'run';
  folder: string;
  outDir: string;
  runId: string;
  force: boolean;
  language: string;
  seed: number;
  sampleSize: number;
  referencesDir: string | null;
  mock: boolean;
  localModels: readonly S1LocalModelConfig[];
  cloudProfiles: readonly S1CloudProfileConfig[];
  tmpDir: string;
}

/** Parsed configuration for evaluating a filled `timing-check.csv`. */
export interface S1TimingConfig {
  kind: 'timing';
  runDir: string;
  csvPath: string;
  matchWindowSec: number;
}

/** Parsed help request. */
export interface S1HelpConfig {
  kind: 'help';
  text: string;
}

/** Result of parsing Spike S1 CLI arguments and environment variables. */
export type S1CliConfig = S1RunConfig | S1TimingConfig | S1HelpConfig;

const ASCII_PATH_PATTERN = /^[\x20-\x7E]+$/;
const TEMP_REMEDIATION = 'Set TMP/TEMP and AVE_S1_TMP to an ASCII path';
const DECIMAL_PATTERN = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
const INTEGER_PATTERN = /^\d+$/;
const LANGUAGE_PATTERN = /^(?:auto|[a-z]{2,3})$/;
const ENGINE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CLOUD_INDICES = [1, 2] as const;
const CLOUD_FIELD_NAMES = [
  'BASE_URL',
  'API_KEY',
  'MODEL',
  'ID',
  'PRICE_PER_HOUR',
  'MIN_BILLABLE_SEC',
] as const;

const EngineIdSchema = z.string().regex(ENGINE_ID_PATTERN);
const NonEmptySchema = z.string().min(1);
const DecimalTextSchema = z.string().regex(DECIMAL_PATTERN);
const CloudBaseUrlSchema = z.string().refine(isHttpBaseUrl);

const HELP_TEXT = [
  'Usage:',
  '  pnpm run spike:s1 -- --folder <dir> [options]',
  '  pnpm run spike:s1:timing -- --run-dir <dir> [options]',
  '',
  'Run options:',
  '  --folder <dir>          Corpus folder to walk recursively (required)',
  '  --out <dir>             Output run folder (default fixtures/generated/spikes/s1/<run-id>)',
  '  --run-id <id>           Run identifier used in the default output path (default s1-run)',
  '  --force                 Replace a non-empty output folder',
  '  --language <lang>       auto or a 2-3 letter language code (default auto)',
  '  --seed <int>            Timing sample seed (default 20261217)',
  '  --sample-size <int>     Timing words per clip (default 20)',
  '  --references <dir>      Folder with <clip-id>.txt reference transcripts',
  '  --mock                  Use the deterministic mock transcriber only',
  '  --local-model <id=path> Repeatable local whisper.cpp model',
  '  --tmp <dir>             ASCII staging temp root (fallback AVE_S1_TMP, OS temp)',
  '',
  'Environment:',
  '  AVE_S1_LOCAL_SMALL, AVE_S1_LOCAL_TURBO',
  '  AVE_S1_CLOUD_1/2_BASE_URL, _API_KEY, _MODEL, _ID, _PRICE_PER_HOUR, _MIN_BILLABLE_SEC',
  '',
  'Timing options:',
  '  --run-dir <dir>         Run folder containing transcripts (required)',
  '  --csv <file>            Filled timing CSV (default <run-dir>/timing-check.csv)',
  '  --match-window <sec>    Matching window in seconds (default 5.0)',
  '',
  '  --help                  Show this help',
].join('\n');

function isHttpBaseUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    url.username === '' &&
    url.password === '' &&
    url.search === '' &&
    url.hash === ''
  );
}

function readOptionalEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function requireNonEmptyFlagValue(raw: string, flag: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) throw new Error(`${flag} must be a non-empty value`);
  return trimmed;
}

function parseIntegerFlag(raw: string, flag: string, allowZero: boolean): number {
  const trimmed = raw.trim();
  if (!INTEGER_PATTERN.test(trimmed)) {
    throw new Error(
      allowZero ? `${flag} must be a non-negative integer` : `${flag} must be a positive integer`,
    );
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || (allowZero ? value < 0 : value <= 0)) {
    throw new Error(
      allowZero ? `${flag} must be a non-negative integer` : `${flag} must be a positive integer`,
    );
  }
  return value;
}

function parseDecimalFlag(raw: string, flag: string): number {
  const trimmed = raw.trim();
  if (!DECIMAL_PATTERN.test(trimmed)) {
    throw new Error(`${flag} must be a non-negative number`);
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${flag} must be a non-negative number`);
  }
  return value;
}

function parsePositiveEnvNumber(raw: string | undefined): { value: number | null; valid: boolean } {
  if (raw === undefined) return { value: null, valid: true };
  if (!DecimalTextSchema.safeParse(raw).success) return { value: null, valid: false };
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return { value: null, valid: false };
  return { value, valid: true };
}

interface FlagToken {
  name: string;
  inlineValue: string | undefined;
}

function parseFlagToken(token: string): FlagToken | null {
  if (!token.startsWith('-') || token === '-' || token === '--') return null;
  const equalsIndex = token.indexOf('=');
  if (equalsIndex === -1) return { name: token, inlineValue: undefined };
  return { name: token.slice(0, equalsIndex), inlineValue: token.slice(equalsIndex + 1) };
}

function rejectInlineValue(flag: FlagToken): void {
  if (flag.inlineValue !== undefined) throw new Error(`${flag.name} does not take a value`);
}

function parseLocalModelFlag(raw: string, cwd: string): S1LocalModelConfig {
  const equalsIndex = raw.indexOf('=');
  if (equalsIndex <= 0 || equalsIndex === raw.length - 1) {
    throw new Error('--local-model must use <id=path> format');
  }
  const id = raw.slice(0, equalsIndex).trim();
  const modelPathRaw = raw.slice(equalsIndex + 1).trim();
  if (!EngineIdSchema.safeParse(id).success) {
    throw new Error('--local-model id is invalid');
  }
  if (modelPathRaw.length === 0) {
    throw new Error('--local-model must use <id=path> format');
  }
  return { id, modelPath: path.resolve(cwd, modelPathRaw) };
}

function parseCloudProfiles(env: NodeJS.ProcessEnv): S1CloudProfileConfig[] {
  const profiles: S1CloudProfileConfig[] = [];
  for (const index of CLOUD_INDICES) {
    const prefix = `AVE_S1_CLOUD_${index}_`;
    const baseUrlRaw = readOptionalEnv(env, `${prefix}BASE_URL`);
    const apiKeyRaw = readOptionalEnv(env, `${prefix}API_KEY`);
    const modelRaw = readOptionalEnv(env, `${prefix}MODEL`);
    const idRaw = readOptionalEnv(env, `${prefix}ID`);
    const priceRaw = readOptionalEnv(env, `${prefix}PRICE_PER_HOUR`);
    const minRaw = readOptionalEnv(env, `${prefix}MIN_BILLABLE_SEC`);
    const hasAnyValue = CLOUD_FIELD_NAMES.some(
      (field) => readOptionalEnv(env, `${prefix}${field}`) !== undefined,
    );
    if (!hasAnyValue) continue;

    if (baseUrlRaw === undefined) {
      throw new Error(`${prefix}BASE_URL is required when a cloud profile is configured`);
    }
    if (!CloudBaseUrlSchema.safeParse(baseUrlRaw).success) {
      throw new Error(
        `${prefix}BASE_URL must be a valid http(s) base URL without credentials, query or fragment`,
      );
    }
    if (modelRaw === undefined) {
      throw new Error(`${prefix}MODEL is required when a cloud profile is configured`);
    }
    if (!NonEmptySchema.safeParse(modelRaw).success) {
      throw new Error(`${prefix}MODEL must be a non-empty model name`);
    }
    let id = `cloud-${index}`;
    if (idRaw !== undefined) {
      if (!EngineIdSchema.safeParse(idRaw).success) {
        throw new Error(`${prefix}ID is invalid`);
      }
      id = idRaw;
    }
    const price = parsePositiveEnvNumber(priceRaw);
    if (!price.valid) {
      throw new Error(`${prefix}PRICE_PER_HOUR must be a non-negative number`);
    }
    const minBillable = parsePositiveEnvNumber(minRaw);
    if (!minBillable.valid) {
      throw new Error(`${prefix}MIN_BILLABLE_SEC must be a non-negative number`);
    }
    profiles.push({
      id,
      baseUrl: baseUrlRaw,
      apiKey: apiKeyRaw ?? null,
      model: modelRaw,
      pricePerHourUsd: price.value,
      minBillableSec: minBillable.value ?? 0,
    });
  }
  return profiles;
}

function envLocalModels(env: NodeJS.ProcessEnv, cwd: string): S1LocalModelConfig[] {
  const models: S1LocalModelConfig[] = [];
  const small = readOptionalEnv(env, 'AVE_S1_LOCAL_SMALL');
  if (small !== undefined) {
    models.push({ id: 'whisper-small', modelPath: path.resolve(cwd, small) });
  }
  const turbo = readOptionalEnv(env, 'AVE_S1_LOCAL_TURBO');
  if (turbo !== undefined) {
    models.push({ id: 'whisper-large-v3-turbo', modelPath: path.resolve(cwd, turbo) });
  }
  return models;
}

function assertUniqueEngineIds(
  localModels: readonly S1LocalModelConfig[],
  cloudProfiles: readonly S1CloudProfileConfig[],
): void {
  const seen = new Set<string>();
  for (const id of [
    ...localModels.map((model) => model.id),
    ...cloudProfiles.map((profile) => profile.id),
  ]) {
    const key = id.toLowerCase();
    if (seen.has(key)) throw new Error(`duplicate engine id: ${id}`);
    seen.add(key);
  }
}

function parseRunArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  osTmpDir: string,
): S1RunConfig {
  let folder: string | null = null;
  let out: string | null = null;
  let runId = DEFAULT_S1_RUN_ID;
  let force = false;
  let language = DEFAULT_S1_LANGUAGE;
  let seed = DEFAULT_S1_SEED;
  let sampleSize = DEFAULT_S1_SAMPLE_SIZE;
  let references: string | null = null;
  let mock = false;
  let tmpOption: string | null = null;
  const explicitLocalModels: S1LocalModelConfig[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    const flag = parseFlagToken(token);
    if (flag === null) throw new Error('unknown argument');
    const takeValue = (): string => {
      if (flag.inlineValue !== undefined) return flag.inlineValue;
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`${flag.name} requires a value`);
      index += 1;
      return next;
    };

    switch (flag.name) {
      case '--folder':
        folder = path.resolve(cwd, requireNonEmptyFlagValue(takeValue(), '--folder'));
        break;
      case '--out':
        out = requireNonEmptyFlagValue(takeValue(), '--out');
        break;
      case '--run-id': {
        const value = requireNonEmptyFlagValue(takeValue(), '--run-id');
        if (!RUN_ID_PATTERN.test(value)) throw new Error('--run-id must be an ASCII slug');
        runId = value;
        break;
      }
      case '--force':
        rejectInlineValue(flag);
        force = true;
        break;
      case '--language': {
        const value = requireNonEmptyFlagValue(takeValue(), '--language').toLowerCase();
        if (!LANGUAGE_PATTERN.test(value)) {
          throw new Error('--language must be auto or a 2-3 letter language code');
        }
        language = value;
        break;
      }
      case '--seed':
        seed = parseIntegerFlag(takeValue(), '--seed', true);
        break;
      case '--sample-size':
        sampleSize = parseIntegerFlag(takeValue(), '--sample-size', false);
        break;
      case '--references':
        references = requireNonEmptyFlagValue(takeValue(), '--references');
        break;
      case '--mock':
        rejectInlineValue(flag);
        mock = true;
        break;
      case '--local-model':
        explicitLocalModels.push(parseLocalModelFlag(takeValue(), cwd));
        break;
      case '--tmp':
        tmpOption = requireNonEmptyFlagValue(takeValue(), '--tmp');
        break;
      default:
        throw new Error('unknown option');
    }
  }

  if (folder === null) throw new Error('--folder is required');
  const localModels =
    explicitLocalModels.length > 0 ? explicitLocalModels : envLocalModels(env, cwd);
  const cloudProfiles = parseCloudProfiles(env);
  assertUniqueEngineIds(localModels, cloudProfiles);

  const outDir =
    out === null
      ? path.join(cwd, 'fixtures', 'generated', 'spikes', 's1', runId)
      : path.resolve(cwd, out);
  const envTmp = readOptionalEnv(env, 'AVE_S1_TMP');
  const tmpRaw = tmpOption ?? envTmp ?? osTmpDir;
  const tmpDir = path.resolve(cwd, tmpRaw);
  const resolvedOsTmpDir = path.resolve(cwd, osTmpDir);

  if (localModels.length > 0 && !mock) {
    if (!ASCII_PATH_PATTERN.test(tmpDir)) {
      throw new Error(`Staging temp root must be ASCII. ${TEMP_REMEDIATION}.`);
    }
    if (!ASCII_PATH_PATTERN.test(resolvedOsTmpDir)) {
      throw new Error(`OS temp directory must be ASCII. ${TEMP_REMEDIATION}.`);
    }
  }

  return {
    kind: 'run',
    folder,
    outDir,
    runId,
    force,
    language,
    seed,
    sampleSize,
    referencesDir: references === null ? null : path.resolve(cwd, references),
    mock,
    localModels,
    cloudProfiles,
    tmpDir,
  };
}

function parseTimingArgs(argv: readonly string[], cwd: string): S1TimingConfig {
  let runDir: string | null = null;
  let csv: string | null = null;
  let matchWindowSec = DEFAULT_S1_MATCH_WINDOW_SEC;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    const flag = parseFlagToken(token);
    if (flag === null) throw new Error('unknown argument');
    const takeValue = (): string => {
      if (flag.inlineValue !== undefined) return flag.inlineValue;
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`${flag.name} requires a value`);
      index += 1;
      return next;
    };

    switch (flag.name) {
      case '--run-dir':
        runDir = requireNonEmptyFlagValue(takeValue(), '--run-dir');
        break;
      case '--csv':
        csv = requireNonEmptyFlagValue(takeValue(), '--csv');
        break;
      case '--match-window':
        matchWindowSec = parseDecimalFlag(takeValue(), '--match-window');
        break;
      default:
        throw new Error('unknown option');
    }
  }

  if (runDir === null) throw new Error('--run-dir is required');
  const resolvedRunDir = path.resolve(cwd, runDir);
  const csvPath =
    csv === null ? path.join(resolvedRunDir, 'timing-check.csv') : path.resolve(cwd, csv);
  return { kind: 'timing', runDir: resolvedRunDir, csvPath, matchWindowSec };
}

/**
 * Parse Spike S1 CLI arguments and cloud/local engine environment variables.
 * Relative paths resolve against `options.cwd`; secrets and URLs are never echoed in errors.
 * Throws fixed validation errors for invalid flags, numbers, profiles and non-ASCII temp roots.
 */
export function parseS1Args(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  options: S1ParseOptions = { cwd: process.cwd() },
): S1CliConfig {
  if (argv.includes('--help') || argv.includes('-h')) {
    return { kind: 'help', text: HELP_TEXT };
  }
  const cwd = options.cwd;
  const osTmpDir = options.osTmpDir ?? tmpdir();
  if (argv[0] === 'timing') {
    return parseTimingArgs(argv.slice(1), cwd);
  }
  const runArgs = argv[0] === 'run' ? argv.slice(1) : argv;
  return parseRunArgs(runArgs, env, cwd, osTmpDir);
}
