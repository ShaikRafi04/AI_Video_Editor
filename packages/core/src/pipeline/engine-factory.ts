import { createHash } from 'node:crypto';
import { AveError, isAveError } from '@ave/schema';
import {
  OpenAiCompatibleTranscriber,
  WhisperCppTranscriber,
  resolveWhisperCppPath,
  type Transcriber,
} from '@ave/asr';
import { fingerprint as mediaFingerprint } from '@ave/media';
import { canonicalJson } from './canonical.js';
import { pipelineCancelledError, throwIfPipelineAborted } from './errors.js';

const HASH_PATTERN = /^[a-f0-9]{64}$/;
const MODEL_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const INVALID_CONFIG_MESSAGE = 'Invalid engine configuration';
const INVALID_CONFIG_REASON = 'invalid engine configuration';
const MODEL_MISSING_MESSAGE = 'A required component is missing. Re-run setup.';
const MODEL_MISSING_REASON = 'model not found';

/** Content fingerprint of a model file; injectable for tests. */
export type ModelFingerprintFn = (filePath: string) => Promise<string>;

/** Options for {@link deriveWhisperModelLabel}. */
export interface DeriveWhisperModelLabelOptions {
  signal?: AbortSignal;
  /** Defaults to the `@ave/media` content fingerprint. */
  fingerprint?: ModelFingerprintFn;
}

/** Shared options for {@link createEngineTranscriber}. */
export type EngineTranscriberOptions = DeriveWhisperModelLabelOptions;

/** Local whisper.cpp engine configuration. */
export interface WhisperEngineConfig {
  engine: 'whisper';
  /** Path to a GGML model file; never included in the derived label. */
  modelPath: string;
  /** Optional `whisper-cli` path; defaults to the pinned binary. */
  binaryPath?: string;
}

/** OpenAI-compatible cloud engine configuration. */
export interface OpenAiEngineConfig {
  engine: 'openai';
  /** HTTP(S) API base URL; credentials, query and fragment are never hashed. */
  baseUrl: string;
  /** Model name sent to the provider; may contain `/`. */
  model: string;
  /** Optional API key; never included in the derived label. */
  apiKey?: string;
}

/** Supported transcription engine configurations. */
export type EngineConfig = WhisperEngineConfig | OpenAiEngineConfig;

/** Result of {@link createEngineTranscriber}. */
export interface EngineTranscriberResult<T extends Transcriber = Transcriber> {
  transcriber: T;
  /** Credential-free, bounded model identifier for transcript cache keys. */
  modelLabel: string;
}

interface ValidatedOptions {
  signal: AbortSignal | undefined;
  fingerprint: ModelFingerprintFn;
}

function invalidEngineConfiguration(): AveError {
  return new AveError('E_INTERNAL', INVALID_CONFIG_MESSAGE, { reason: INVALID_CONFIG_REASON });
}

function modelMissing(): AveError {
  return new AveError('E_BINARY_MISSING', MODEL_MISSING_MESSAGE, { reason: MODEL_MISSING_REASON });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isNonBlankPath(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !value.includes('\0');
}

function validateOptions(options: unknown): ValidatedOptions {
  if (options === undefined) {
    return { signal: undefined, fingerprint: mediaFingerprint };
  }
  if (!isPlainRecord(options)) throw invalidEngineConfiguration();
  const rawSignal = options.signal;
  let signal: AbortSignal | undefined;
  if (rawSignal !== undefined) {
    if (!(rawSignal instanceof AbortSignal)) throw invalidEngineConfiguration();
    signal = rawSignal;
  }
  const rawFingerprint = options.fingerprint;
  let fingerprint: ModelFingerprintFn;
  if (rawFingerprint === undefined) {
    fingerprint = mediaFingerprint;
  } else {
    if (typeof rawFingerprint !== 'function') throw invalidEngineConfiguration();
    fingerprint = rawFingerprint as ModelFingerprintFn;
  }
  return { signal, fingerprint };
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code: unknown = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function errorName(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const name: unknown = (error as { name?: unknown }).name;
  return typeof name === 'string' ? name : undefined;
}

function mapFingerprintError(error: unknown, signal: AbortSignal | undefined): AveError {
  if (signal?.aborted === true) return pipelineCancelledError();
  if (isAveError(error) && error.code === 'E_CANCELLED') return pipelineCancelledError();
  const code = errnoCode(error);
  if (code === 'ABORT_ERR' || errorName(error) === 'AbortError') {
    return pipelineCancelledError();
  }
  return modelMissing();
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(pipelineCancelledError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      action();
    };
    const onAbort = (): void => {
      finish(() => reject(pipelineCancelledError()));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        finish(() => resolve(value));
      },
      (error) => {
        finish(() => reject(error));
      },
    );
  });
}

/**
 * Derive the credential-free whisper model label `whisper-<fingerprint>`.
 * The model file is content-fingerprinted through the injectable `@ave/media`
 * function; the path and file name never appear in the label or in errors.
 * Missing or unreadable models map to a fixed `E_BINARY_MISSING` error, and an
 * aborted fingerprint maps to `E_CANCELLED`.
 */
export async function deriveWhisperModelLabel(
  modelPath: string,
  options: DeriveWhisperModelLabelOptions = {},
): Promise<string> {
  const { signal, fingerprint } = validateOptions(options);
  if (!isNonBlankPath(modelPath)) throw invalidEngineConfiguration();
  throwIfPipelineAborted(signal);
  let raw: unknown;
  try {
    raw = await raceWithAbort(fingerprint(modelPath), signal);
  } catch (error) {
    throw mapFingerprintError(error, signal);
  }
  throwIfPipelineAborted(signal);
  if (typeof raw !== 'string') throw invalidEngineConfiguration();
  const hash = raw.trim().toLowerCase();
  if (!HASH_PATTERN.test(hash)) throw invalidEngineConfiguration();
  const label = `whisper-${hash}`;
  if (!MODEL_LABEL_PATTERN.test(label) || label.length !== 72) {
    throw invalidEngineConfiguration();
  }
  return label;
}

function validateOpenAiBaseUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalidEngineConfiguration();
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw invalidEngineConfiguration();
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw invalidEngineConfiguration();
  }
}

/**
 * Derive the credential-free OpenAI-compatible model label
 * `openai-<sha256>`. The hash covers canonical JSON containing only the
 * normalized `http(s)` origin plus path (userinfo, query and fragment
 * stripped, trailing path slashes removed) and the trimmed model name. API
 * keys never participate, and model names may contain `/`.
 */
export function deriveOpenAiModelLabel(baseUrl: string, model: string): string {
  if (!isNonBlankPath(baseUrl) || !isNonBlankPath(model)) {
    throw invalidEngineConfiguration();
  }
  const trimmedBaseUrl = baseUrl.trim();
  const trimmedModel = model.trim();
  let url: URL;
  try {
    url = new URL(trimmedBaseUrl);
  } catch {
    throw invalidEngineConfiguration();
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw invalidEngineConfiguration();
  }
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  const endpoint = `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  const hash = createHash('sha256')
    .update(canonicalJson({ endpoint, model: trimmedModel }), 'utf8')
    .digest('hex');
  const label = `openai-${hash}`;
  if (!MODEL_LABEL_PATTERN.test(label) || label.length !== 71) {
    throw invalidEngineConfiguration();
  }
  return label;
}

function mapConstructionError(error: unknown, signal: AbortSignal | undefined): AveError {
  if (signal?.aborted === true) return pipelineCancelledError();
  if (isAveError(error) && error.code === 'E_CANCELLED') return pipelineCancelledError();
  return invalidEngineConfiguration();
}

/**
 * Create the selected transcriber and its credential-free model label.
 * Whisper models are content-fingerprinted (honoring `signal`) and use the
 * pinned `whisper-cli` unless `binaryPath` is supplied. OpenAI-compatible
 * configurations validate their HTTP(S) base URL and never expose the API key
 * in the label or in errors. Invalid configuration maps to a fixed `E_INTERNAL`.
 */
export function createEngineTranscriber(
  config: WhisperEngineConfig,
  options?: EngineTranscriberOptions,
): Promise<EngineTranscriberResult<WhisperCppTranscriber>>;
export function createEngineTranscriber(
  config: OpenAiEngineConfig,
  options?: EngineTranscriberOptions,
): Promise<EngineTranscriberResult<OpenAiCompatibleTranscriber>>;
export function createEngineTranscriber(
  config: EngineConfig,
  options?: EngineTranscriberOptions,
): Promise<EngineTranscriberResult>;
export async function createEngineTranscriber(
  config: EngineConfig,
  options: EngineTranscriberOptions = {},
): Promise<EngineTranscriberResult> {
  const { signal, fingerprint } = validateOptions(options);
  throwIfPipelineAborted(signal);
  if (!isPlainRecord(config)) throw invalidEngineConfiguration();

  if (config.engine === 'whisper') {
    const modelPath = config.modelPath;
    const binaryPath = config.binaryPath;
    if (!isNonBlankPath(modelPath)) throw invalidEngineConfiguration();
    if (binaryPath !== undefined && !isNonBlankPath(binaryPath)) {
      throw invalidEngineConfiguration();
    }
    const modelLabel = await deriveWhisperModelLabel(modelPath, {
      ...(signal === undefined ? {} : { signal }),
      fingerprint,
    });
    let transcriber: WhisperCppTranscriber;
    try {
      transcriber = new WhisperCppTranscriber({
        modelPath,
        binaryPath: binaryPath ?? resolveWhisperCppPath(),
      });
    } catch (error) {
      throw mapConstructionError(error, signal);
    }
    return { transcriber, modelLabel };
  }

  if (config.engine === 'openai') {
    const baseUrl = config.baseUrl;
    const model = config.model;
    const apiKey = config.apiKey;
    if (!isNonBlankPath(baseUrl) || !isNonBlankPath(model)) {
      throw invalidEngineConfiguration();
    }
    if (apiKey !== undefined && typeof apiKey !== 'string') {
      throw invalidEngineConfiguration();
    }
    validateOpenAiBaseUrl(baseUrl);
    const modelLabel = deriveOpenAiModelLabel(baseUrl, model);
    let transcriber: OpenAiCompatibleTranscriber;
    try {
      transcriber = new OpenAiCompatibleTranscriber({
        baseUrl,
        model,
        ...(apiKey === undefined ? {} : { apiKey }),
      });
    } catch (error) {
      throw mapConstructionError(error, signal);
    }
    return { transcriber, modelLabel };
  }

  throw invalidEngineConfiguration();
}
