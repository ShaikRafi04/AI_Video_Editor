import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { AveError } from '@ave/schema';
import { z } from 'zod';
import { mergeChunkTranscripts, type ChunkTranscriptInput } from './merge-transcripts.js';
import { parseOpenAiJson } from './openai-json.js';
import type { Transcript } from './transcript.js';
import {
  validateChunkedTranscribeOptions,
  validateTranscribeOptions,
  type ChunkedTranscribeOptions,
  type TranscribeOptions,
  type Transcriber,
  type TranscriptionResult,
} from './transcriber.js';

const MESSAGE = 'Transcription failed (provider/local). Try another provider or model.';
const AUTH_MESSAGE = 'The provider rejected your key.';
const RATE_MESSAGE = 'Provider is busy; retrying shortly.';
const CONFIG_MESSAGE = 'The OpenAI-compatible provider configuration is invalid.';
const CANCELLED_MESSAGE = 'The transcription was cancelled.';
const AUDIO_MISSING_MESSAGE = 'The audio file could not be found.';
const MAX_RETRY_DELAY_MS = 10_000;
const DEFAULT_ID = 'openai-compatible';
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 500;
const DEFAULT_MAX_AUDIO_BYTES = 24_000_000;
const DEFAULT_MIME_TYPE = 'application/octet-stream';

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.webm': 'video/webm',
  '.mpeg': 'audio/mpeg',
  '.mpga': 'audio/mpeg',
};

/** Configuration for {@link OpenAiCompatibleTranscriber}. */
export interface OpenAiCompatibleTranscriberOptions {
  /** HTTP(S) API base URL; trailing slashes are stripped and `/audio/transcriptions` is appended. */
  baseUrl: string;
  /** Optional API key; empty, whitespace-only or omitted means no Authorization header. */
  apiKey?: string;
  /** Model name sent as the multipart `model` field. */
  model: string;
  /** Provider id recorded as `Transcript.engine`; defaults to `'openai-compatible'`. */
  id?: string;
  /** Per-attempt timeout in milliseconds; defaults to `120_000`. */
  timeoutMs?: number;
  /** Number of retries after the first attempt; defaults to `2` (three total attempts). */
  maxRetries?: number;
  /** Exponential backoff base delay in milliseconds; defaults to `500`. */
  retryBaseDelayMs?: number;
  /** Maximum audio file size in bytes; defaults to `24_000_000`. */
  maxAudioBytes?: number;
}

function isBaseUrl(value: string): boolean {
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

const PositiveSafeInteger = z.number().refine((value) => Number.isSafeInteger(value) && value > 0);
const NonNegativeSafeInteger = z
  .number()
  .refine((value) => Number.isSafeInteger(value) && value >= 0);

const OptionsSchema = z.object({
  baseUrl: z.string().refine(isBaseUrl),
  apiKey: z.string().optional(),
  model: z.string().refine((value) => value.trim() !== ''),
  id: z
    .string()
    .refine((value) => value.trim() !== '')
    .optional(),
  timeoutMs: PositiveSafeInteger.optional(),
  maxRetries: NonNegativeSafeInteger.optional(),
  retryBaseDelayMs: NonNegativeSafeInteger.optional(),
  maxAudioBytes: PositiveSafeInteger.optional(),
});

/** Map a file extension to the multipart MIME type; unknown extensions use octet-stream. */
export function mimeFromExt(filePath: string): string {
  return MIME_BY_EXTENSION[path.extname(filePath).toLowerCase()] ?? DEFAULT_MIME_TYPE;
}

/**
 * Parse an HTTP `Retry-After` header value into a non-negative delay in milliseconds,
 * capped at 10 seconds. Accepts integer seconds or an HTTP-date; invalid values return `null`.
 */
export function parseRetryAfterMs(value: string | null, nowMs = Date.now()): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.min(seconds * 1_000, MAX_RETRY_DELAY_MS);
  }
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed)) return null;
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return null;
  return Math.min(Math.max(0, timestamp - nowMs), MAX_RETRY_DELAY_MS);
}

/**
 * Compute the delay before retry `attempt + 1`: a valid `Retry-After` header wins,
 * otherwise exponential backoff `baseDelayMs * 2 ** attempt`; both capped at 10 seconds.
 */
export function computeRetryDelayMs(
  retryAfter: string | null,
  attempt: number,
  baseDelayMs: number,
  nowMs = Date.now(),
): number {
  const parsed = parseRetryAfterMs(retryAfter, nowMs);
  if (parsed !== null) return parsed;
  return Math.min(MAX_RETRY_DELAY_MS, baseDelayMs * 2 ** attempt);
}

function optionsError(): AveError {
  return new AveError('E_INTERNAL', CONFIG_MESSAGE, { reason: 'invalid provider options' });
}

function cancelled(): AveError {
  return new AveError('E_CANCELLED', CANCELLED_MESSAGE);
}

function audioMissing(): AveError {
  return new AveError('E_MEDIA_MISSING', AUDIO_MISSING_MESSAGE, {
    reason: 'audio file missing',
  });
}

function asrFailed(reason: string): AveError {
  return new AveError('E_ASR_FAILED', MESSAGE, { reason });
}

function authError(status: 401 | 403): AveError {
  return new AveError('E_PROVIDER_AUTH', AUTH_MESSAGE, { reason: `provider http ${status}` });
}

function rateError(): AveError {
  return new AveError('E_PROVIDER_RATE', RATE_MESSAGE, { reason: 'provider http 429' });
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw cancelled();
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(cancelled());
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      reject(cancelled());
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    return;
  }
}

function isRedirectError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const cause = error.cause;
  const message =
    cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : error.message;
  return /redirect/i.test(message);
}

async function preflightAudio(audioPath: string, maxAudioBytes: number): Promise<void> {
  const info = await stat(audioPath).catch(() => null);
  if (info?.isFile() !== true) throw audioMissing();
  if (info.size === 0) throw asrFailed('empty audio');
  if (info.size > maxAudioBytes) throw asrFailed('audio too large');
}

async function readAudio(audioPath: string): Promise<Buffer> {
  try {
    return await readFile(audioPath);
  } catch {
    throw audioMissing();
  }
}

interface UploadMetadata {
  assetId: string;
  paramsHash: string;
  transcriptId: string | undefined;
}

/**
 * OpenAI-compatible cloud transcriber using Node 24 built-in `fetch`, `FormData` and `Blob`.
 * It uploads one audio file or ordered chunks to `<baseUrl>/audio/transcriptions`, retries
 * transient failures with capped backoff, and never logs or leaks keys, URLs, paths or bodies.
 */
export class OpenAiCompatibleTranscriber implements Transcriber {
  readonly id: string;
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly maxAudioBytes: number;

  /** Validate and store the provider configuration; invalid values throw a fixed `E_INTERNAL`. */
  constructor(options: OpenAiCompatibleTranscriberOptions) {
    const parsed = OptionsSchema.safeParse(options);
    if (!parsed.success) throw optionsError();
    const url = new URL(parsed.data.baseUrl);
    const apiKey = parsed.data.apiKey?.trim();
    this.baseUrl = url.href.replace(/\/+$/, '');
    this.apiKey = apiKey === undefined || apiKey === '' ? undefined : apiKey;
    this.model = parsed.data.model;
    this.id = parsed.data.id ?? DEFAULT_ID;
    this.timeoutMs = parsed.data.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = parsed.data.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.retryBaseDelayMs = parsed.data.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    this.maxAudioBytes = parsed.data.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES;
  }

  /** Transcribe one audio file and return only the validated transcript. */
  async transcribe(options: TranscribeOptions): Promise<Transcript> {
    return (await this.transcribeWithUsage(options)).transcript;
  }

  /**
   * Transcribe one audio file, returning the transcript and audio-seconds usage. Preflights
   * the file, uploads once per attempt, retries transient failures, and emits progress `0`
   * before work and `1` only after the transcript validates.
   */
  async transcribeWithUsage(options: TranscribeOptions): Promise<TranscriptionResult> {
    validateTranscribeOptions(options);
    throwIfAborted(options.signal);
    options.onProgress(0);
    throwIfAborted(options.signal);
    await preflightAudio(options.audioPath, this.maxAudioBytes);
    throwIfAborted(options.signal);
    const bytes = await readAudio(options.audioPath);
    throwIfAborted(options.signal);
    const parsed = await this.upload(
      bytes,
      path.basename(options.audioPath),
      mimeFromExt(options.audioPath),
      options.language,
      {
        assetId: options.assetId,
        paramsHash: options.paramsHash,
        transcriptId: options.transcriptId,
      },
      options.signal,
    );
    throwIfAborted(options.signal);
    const lastWord = parsed.transcript.words.at(-1);
    const audioSeconds =
      parsed.durationSec !== null && Number.isFinite(parsed.durationSec) && parsed.durationSec >= 0
        ? parsed.durationSec
        : lastWord === undefined
          ? 0
          : lastWord.endUs / 1_000_000;
    options.onProgress(1);
    return { transcript: parsed.transcript, usage: { audioSeconds } };
  }

  /**
   * Transcribe ordered chunks sequentially, then merge them into one source-time transcript.
   * Every chunk is preflighted before any request. Progress advances strictly monotonically
   * below `1` after each chunk and reaches `1` only after the merged transcript validates.
   */
  async transcribeChunks(options: ChunkedTranscribeOptions): Promise<TranscriptionResult> {
    validateChunkedTranscribeOptions(options);
    throwIfAborted(options.signal);
    options.onProgress(0);
    throwIfAborted(options.signal);
    for (const chunk of options.chunks) {
      await preflightAudio(chunk.path, this.maxAudioBytes);
    }
    throwIfAborted(options.signal);

    const parsedChunks: ChunkTranscriptInput[] = [];
    for (const [index, chunk] of options.chunks.entries()) {
      throwIfAborted(options.signal);
      const bytes = await readAudio(chunk.path);
      throwIfAborted(options.signal);
      const parsed = await this.upload(
        bytes,
        path.basename(chunk.path),
        mimeFromExt(chunk.path),
        options.language,
        { assetId: options.assetId, paramsHash: options.paramsHash, transcriptId: undefined },
        options.signal,
      );
      parsedChunks.push({
        transcript: parsed.transcript,
        offsetUs: chunk.startUs,
        ...(chunk.coreStartUs === undefined ? {} : { coreStartUs: chunk.coreStartUs }),
        ...(chunk.coreEndUs === undefined ? {} : { coreEndUs: chunk.coreEndUs }),
      });
      const progress = Math.min(0.99, (index + 1) / (options.chunks.length + 1));
      options.onProgress(progress);
    }
    throwIfAborted(options.signal);

    const transcript = mergeChunkTranscripts(parsedChunks, {
      assetId: options.assetId,
      engine: this.id,
      paramsHash: options.paramsHash,
      ...(options.transcriptId === undefined ? {} : { transcriptId: options.transcriptId }),
    });
    throwIfAborted(options.signal);
    const audioSeconds = options.chunks.reduce(
      (sum, chunk) => sum + (chunk.endUs - chunk.startUs) / 1_000_000,
      0,
    );
    options.onProgress(1);
    return { transcript, usage: { audioSeconds } };
  }

  private async upload(
    bytes: Buffer,
    filename: string,
    mimeType: string,
    language: string | 'auto',
    metadata: UploadMetadata,
    signal: AbortSignal,
  ): Promise<{ transcript: Transcript; durationSec: number | null }> {
    const url = `${this.baseUrl}/audio/transcriptions`;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      throwIfAborted(signal);
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(bytes)], { type: mimeType }), filename);
      form.append('model', this.model);
      form.append('response_format', 'verbose_json');
      form.append('timestamp_granularities[]', 'word');
      if (language !== 'auto') form.append('language', language);
      const headers: Record<string, string> = {};
      if (this.apiKey !== undefined) headers.Authorization = `Bearer ${this.apiKey}`;

      const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
      const combined = AbortSignal.any([signal, timeoutSignal]);
      let response: Response;
      try {
        response = await fetch(url, {
          method: 'POST',
          headers,
          body: form,
          redirect: 'error',
          signal: combined,
        });
      } catch (error) {
        if (signal.aborted) throw cancelled();
        if (timeoutSignal.aborted) {
          if (attempt < this.maxRetries) {
            await this.waitBeforeRetry(attempt, null, signal);
            continue;
          }
          throw asrFailed('provider timeout');
        }
        if (isRedirectError(error)) throw asrFailed('provider redirect');
        if (attempt < this.maxRetries) {
          await this.waitBeforeRetry(attempt, null, signal);
          continue;
        }
        throw asrFailed('provider unavailable');
      }

      if (!response.ok) {
        await discardBody(response);
        if (signal.aborted) throw cancelled();
        if (timeoutSignal.aborted) {
          if (attempt < this.maxRetries) {
            await this.waitBeforeRetry(attempt, null, signal);
            continue;
          }
          throw asrFailed('provider timeout');
        }
        const status = response.status;
        if (status === 401 || status === 403) throw authError(status);
        if (status === 413) throw asrFailed('audio too large');
        if (status === 429) {
          if (attempt < this.maxRetries) {
            await this.waitBeforeRetry(attempt, response.headers.get('retry-after'), signal);
            continue;
          }
          throw rateError();
        }
        if (status === 408 || (status >= 500 && status <= 599)) {
          if (attempt < this.maxRetries) {
            await this.waitBeforeRetry(attempt, response.headers.get('retry-after'), signal);
            continue;
          }
          throw asrFailed(`provider http ${status}`);
        }
        if (status >= 300 && status < 400) throw asrFailed('provider redirect');
        throw asrFailed(`provider http ${status}`);
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        if (signal.aborted) throw cancelled();
        if (timeoutSignal.aborted) {
          if (attempt < this.maxRetries) {
            await this.waitBeforeRetry(attempt, null, signal);
            continue;
          }
          throw asrFailed('provider timeout');
        }
        throw asrFailed('invalid provider json');
      }
      if (signal.aborted) throw cancelled();
      if (timeoutSignal.aborted) {
        if (attempt < this.maxRetries) {
          await this.waitBeforeRetry(attempt, null, signal);
          continue;
        }
        throw asrFailed('provider timeout');
      }
      return parseOpenAiJson(payload, {
        requestedLanguage: language,
        assetId: metadata.assetId,
        paramsHash: metadata.paramsHash,
        engine: this.id,
        ...(metadata.transcriptId === undefined ? {} : { transcriptId: metadata.transcriptId }),
      });
    }
    throw asrFailed('provider unavailable');
  }

  private async waitBeforeRetry(
    attempt: number,
    retryAfter: string | null,
    signal: AbortSignal,
  ): Promise<void> {
    const delay = computeRetryDelayMs(retryAfter, attempt, this.retryBaseDelayMs);
    await sleep(delay, signal);
  }
}
