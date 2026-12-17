import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AveError } from '@ave/schema';
import { afterEach, describe, expect, it } from 'vitest';
import {
  OpenAiCompatibleTranscriber,
  computeRetryDelayMs,
  mimeFromExt,
  parseRetryAfterMs,
  type AudioChunk,
  type ChunkedTranscribeOptions,
  type OpenAiCompatibleTranscriberOptions,
  type TranscribeOptions,
} from '../src/index';

const ULID = '01JH8Z3V6K9Q2M4N5P7R8S0T1W';
const ASSET = `ast_${ULID}`;
const TRANSCRIPT_ID = `trn_${ULID}`;
const MESSAGE = 'Transcription failed (provider/local). Try another provider or model.';
const AUTH_MESSAGE = 'The provider rejected your key.';
const RATE_MESSAGE = 'Provider is busy; retrying shortly.';
const CONFIG_MESSAGE = 'The OpenAI-compatible provider configuration is invalid.';
const LIVE_BASE = process.env.AVE_OPENAI_BASE_URL;
const LIVE_KEY = process.env.AVE_OPENAI_API_KEY;
const LIVE_MODEL = process.env.AVE_OPENAI_MODEL;
const LIVE = LIVE_BASE !== undefined && LIVE_KEY !== undefined && LIVE_MODEL !== undefined;

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  form: FormData | undefined;
}

type Handler = (
  request: RecordedRequest,
  index: number,
  response: ServerResponse,
) => void | Promise<void>;

const dirs: string[] = [];
const servers: Server[] = [];
const sockets = new Map<Server, Set<Socket>>();

const aveError = async (action: () => unknown): Promise<AveError> => {
  try {
    await action();
  } catch (error) {
    if (error instanceof AveError) return error;
    throw error;
  }
  throw new Error('expected an AveError');
};

const tempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ave openai 测试-'));
  dirs.push(dir);
  return dir;
};

const stopServer = async (server: Server): Promise<void> => {
  const index = servers.indexOf(server);
  if (index >= 0) servers.splice(index, 1);
  for (const socket of sockets.get(server) ?? []) socket.destroy();
  sockets.delete(server);
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
};

const startServer = async (
  handler: Handler,
): Promise<{ server: Server; baseUrl: string; requests: RecordedRequest[] }> => {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      void (async () => {
        const body = Buffer.concat(chunks);
        const rawType = req.headers['content-type'];
        const contentType = Array.isArray(rawType) ? rawType[0] : rawType;
        let form: FormData | undefined;
        if (contentType?.startsWith('multipart/form-data') === true) {
          try {
            form = await new Response(new Uint8Array(body), {
              headers: { 'content-type': contentType },
            }).formData();
          } catch {
            form = undefined;
          }
        }
        const request: RecordedRequest = {
          method: req.method ?? '',
          url: req.url ?? '',
          headers: req.headers,
          body,
          form,
        };
        requests.push(request);
        await handler(request, requests.length - 1, res);
      })().catch(() => {
        if (!res.headersSent) res.destroy();
      });
    });
  });
  const serverSockets = new Set<Socket>();
  sockets.set(server, serverSockets);
  server.on('connection', (socket: Socket) => {
    serverSockets.add(socket);
    socket.on('close', () => serverSockets.delete(socket));
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${address.port}`, requests };
};

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => stopServer(server)));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const sendJson = (
  response: ServerResponse,
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): void => {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
};

const providerOptions = (
  baseUrl: string,
  overrides: Partial<OpenAiCompatibleTranscriberOptions> = {},
): OpenAiCompatibleTranscriberOptions => ({
  baseUrl,
  model: 'whisper-test',
  retryBaseDelayMs: 0,
  ...overrides,
});

const transcribeOptions = (
  audioPath: string,
  overrides: Partial<TranscribeOptions> = {},
): TranscribeOptions => ({
  audioPath,
  language: 'en',
  signal: new AbortController().signal,
  onProgress: () => {},
  assetId: ASSET,
  paramsHash: 'params hash',
  ...overrides,
});

const chunkedOptions = (
  chunks: readonly AudioChunk[],
  overrides: Partial<ChunkedTranscribeOptions> = {},
): ChunkedTranscribeOptions => ({
  chunks,
  language: 'en',
  signal: new AbortController().signal,
  onProgress: () => {},
  assetId: ASSET,
  paramsHash: 'params hash',
  ...overrides,
});

const formOf = (request: RecordedRequest): FormData => {
  if (request.form === undefined) throw new Error('expected multipart FormData');
  return request.form;
};

const fileNameOf = (request: RecordedRequest): string => {
  const file = formOf(request).get('file');
  if (file === null || typeof file === 'string') throw new Error('expected file entry');
  return file.name;
};

const redacted = (error: AveError, secrets: readonly string[]): void => {
  const text = `${error.message}\n${error.reason ?? ''}\n${String(error.cause ?? '')}`;
  for (const secret of secrets) expect(text).not.toContain(secret);
};

const providerWord = (text: string, start: number, end: number, confidence?: number): unknown => ({
  word: text,
  start,
  end,
  ...(confidence === undefined ? {} : { confidence }),
});

const providerBody = (
  words: unknown[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  language: 'en',
  text: words
    .map((entry) => {
      if (entry === null || typeof entry !== 'object' || !('word' in entry)) return '';
      return String(entry.word);
    })
    .join(' '),
  words,
  ...overrides,
});

describe('OpenAiCompatibleTranscriber configuration', () => {
  it('applies defaults and accepts boundary numeric values', () => {
    const transcriber = new OpenAiCompatibleTranscriber(
      providerOptions('http://127.0.0.1:1/v1', {
        timeoutMs: 1,
        maxRetries: 0,
        retryBaseDelayMs: 0,
        maxAudioBytes: 1,
        apiKey: '   ',
      }),
    );
    expect(transcriber.id).toBe('openai-compatible');
  });

  it('rejects invalid URLs, models, ids, keys and numeric options with a fixed E_INTERNAL', async () => {
    const base = 'http://127.0.0.1:1/v1';
    const cases: Array<[string, unknown]> = [
      ['null options', null],
      ['blank baseUrl', { baseUrl: '', model: 'm' }],
      ['malformed baseUrl', { baseUrl: 'not a url', model: 'm' }],
      ['ftp baseUrl', { baseUrl: 'ftp://example.test/v1', model: 'm' }],
      ['userinfo baseUrl', { baseUrl: 'http://user:pass@example.test/v1', model: 'm' }],
      ['query baseUrl', { baseUrl: `${base}?token=secret`, model: 'm' }],
      ['hash baseUrl', { baseUrl: `${base}#secret`, model: 'm' }],
      ['blank model', { baseUrl: base, model: '   ' }],
      ['non-string model', { baseUrl: base, model: 7 }],
      ['blank id', { baseUrl: base, model: 'm', id: ' ' }],
      ['non-string id', { baseUrl: base, model: 'm', id: 7 }],
      ['non-string apiKey', { baseUrl: base, model: 'm', apiKey: 7 }],
      ['zero timeout', { baseUrl: base, model: 'm', timeoutMs: 0 }],
      ['negative timeout', { baseUrl: base, model: 'm', timeoutMs: -1 }],
      ['fractional timeout', { baseUrl: base, model: 'm', timeoutMs: 1.5 }],
      ['NaN timeout', { baseUrl: base, model: 'm', timeoutMs: Number.NaN }],
      ['infinite timeout', { baseUrl: base, model: 'm', timeoutMs: Number.POSITIVE_INFINITY }],
      ['negative retries', { baseUrl: base, model: 'm', maxRetries: -1 }],
      ['fractional retries', { baseUrl: base, model: 'm', maxRetries: 1.5 }],
      ['NaN retries', { baseUrl: base, model: 'm', maxRetries: Number.NaN }],
      ['negative retry delay', { baseUrl: base, model: 'm', retryBaseDelayMs: -1 }],
      ['fractional retry delay', { baseUrl: base, model: 'm', retryBaseDelayMs: 1.5 }],
      ['zero max audio', { baseUrl: base, model: 'm', maxAudioBytes: 0 }],
      ['negative max audio', { baseUrl: base, model: 'm', maxAudioBytes: -1 }],
      ['fractional max audio', { baseUrl: base, model: 'm', maxAudioBytes: 1.5 }],
    ];
    for (const [label, value] of cases) {
      const error = await aveError(
        () => new OpenAiCompatibleTranscriber(value as OpenAiCompatibleTranscriberOptions),
      );
      expect(error, label).toMatchObject({
        code: 'E_INTERNAL',
        reason: 'invalid provider options',
      });
      expect(error.message, label).toBe(CONFIG_MESSAGE);
      expect(error.cause, label).toBeUndefined();
    }
  });

  it('never includes the URL, credentials or key in a configuration error', async () => {
    const secret = 'sk-config-SECRET';
    const error = await aveError(
      () =>
        new OpenAiCompatibleTranscriber({
          baseUrl: `http://user:${secret}@127.0.0.1:1/v1?token=${secret}#${secret}`,
          model: 'm',
        }),
    );
    redacted(error, [secret, '127.0.0.1', 'token']);
    expect(error).toMatchObject({ code: 'E_INTERNAL', reason: 'invalid provider options' });
  });
});

describe('provider helpers', () => {
  it('maps supported audio extensions to MIME types and falls back to octet-stream', () => {
    expect(mimeFromExt('clip.WAV')).toBe('audio/wav');
    expect(mimeFromExt('clip.mp3')).toBe('audio/mpeg');
    expect(mimeFromExt('clip.m4a')).toBe('audio/mp4');
    expect(mimeFromExt('clip.mp4')).toBe('video/mp4');
    expect(mimeFromExt('clip.flac')).toBe('audio/flac');
    expect(mimeFromExt('clip.ogg')).toBe('audio/ogg');
    expect(mimeFromExt('clip.webm')).toBe('video/webm');
    expect(mimeFromExt('clip.mpeg')).toBe('audio/mpeg');
    expect(mimeFromExt('clip.mpga')).toBe('audio/mpeg');
    expect(mimeFromExt('clip.bin')).toBe('application/octet-stream');
    expect(mimeFromExt('no-extension')).toBe('application/octet-stream');
  });

  it('parses Retry-After seconds and HTTP dates and caps the delay', () => {
    const now = Date.parse('2026-01-01T00:00:00.500Z');
    expect(parseRetryAfterMs(null, now)).toBeNull();
    expect(parseRetryAfterMs('', now)).toBeNull();
    expect(parseRetryAfterMs('0', now)).toBe(0);
    expect(parseRetryAfterMs('2', now)).toBe(2_000);
    expect(parseRetryAfterMs('20', now)).toBe(10_000);
    expect(parseRetryAfterMs('-1', now)).toBeNull();
    expect(parseRetryAfterMs('1.5', now)).toBeNull();
    expect(parseRetryAfterMs('not a date', now)).toBeNull();
    expect(parseRetryAfterMs(new Date(now + 1_500).toUTCString(), now)).toBe(1_500);
    expect(parseRetryAfterMs(new Date(now - 1_000).toUTCString(), now)).toBe(0);
    expect(parseRetryAfterMs(new Date(now + 20_000).toUTCString(), now)).toBe(10_000);
  });

  it('uses exponential fallback delays and caps them at ten seconds', () => {
    expect(computeRetryDelayMs(null, 0, 500)).toBe(500);
    expect(computeRetryDelayMs(null, 1, 500)).toBe(1_000);
    expect(computeRetryDelayMs(null, 5, 500)).toBe(10_000);
    expect(computeRetryDelayMs('3', 0, 0)).toBe(3_000);
    expect(computeRetryDelayMs('20', 0, 0)).toBe(10_000);
  });
});

const makeAudio = async (dir: string, name: string, bytes: Buffer): Promise<string> => {
  const file = path.join(dir, name);
  await writeFile(file, bytes);
  return file;
};

describe('OpenAiCompatibleTranscriber request shape', () => {
  it('normalizes the base URL and sends the exact multipart fields, auth and file metadata', async () => {
    const dir = await tempDir();
    const file = await makeAudio(dir, 'clip 音频.wav', Buffer.from([1, 2, 3]));
    const { baseUrl, requests } = await startServer((_request, _index, response) => {
      sendJson(
        response,
        providerBody([providerWord('hello', 0, 0.5)], { duration: 1.5, language: undefined }),
      );
    });
    const transcriber = new OpenAiCompatibleTranscriber(
      providerOptions(`${baseUrl}/v1///`, { apiKey: '  sk-test-secret  ', id: 'custom-openai' }),
    );
    const progress: number[] = [];
    const transcript = await transcriber.transcribe(
      transcribeOptions(file, {
        language: 'hi',
        transcriptId: TRANSCRIPT_ID,
        onProgress: (value) => progress.push(value),
      }),
    );

    expect(requests).toHaveLength(1);
    const request = requests[0];
    if (request === undefined) throw new Error('missing request');
    expect(request.method).toBe('POST');
    expect(request.url).toBe('/v1/audio/transcriptions');
    expect(request.headers.authorization).toBe('Bearer sk-test-secret');
    expect(request.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
    expect(request.body.length).toBeGreaterThan(0);
    const form = formOf(request);
    expect(form.get('model')).toBe('whisper-test');
    expect(form.get('response_format')).toBe('verbose_json');
    expect(form.get('timestamp_granularities[]')).toBe('word');
    expect(form.get('language')).toBe('hi');
    const uploaded = form.get('file');
    if (uploaded === null || typeof uploaded === 'string') throw new Error('missing file');
    expect(uploaded.name).toBe('clip 音频.wav');
    expect(uploaded.type).toBe('audio/wav');
    expect(uploaded.size).toBe(3);

    expect(transcript).toMatchObject({
      id: TRANSCRIPT_ID,
      assetId: ASSET,
      language: 'hi',
      engine: 'custom-openai',
      paramsHash: 'params hash',
      sentences: [],
    });
    expect(transcript.words.map((word) => word.text)).toEqual(['hello']);
    expect(progress).toEqual([0, 1]);
  });

  it('omits Authorization and language for a missing/blank key and auto language', async () => {
    const dir = await tempDir();
    const file = await makeAudio(dir, 'clip.wav', Buffer.from([1, 2, 3]));
    const { baseUrl, requests } = await startServer((_request, _index, response) => {
      sendJson(response, providerBody([providerWord('hello', 0, 0.5)], { language: 'hi' }));
    });
    const noKey = new OpenAiCompatibleTranscriber(providerOptions(`${baseUrl}/v1/`));
    const first = await noKey.transcribe(transcribeOptions(file, { language: 'auto' }));
    const blankKey = new OpenAiCompatibleTranscriber(
      providerOptions(`${baseUrl}/v1/`, { apiKey: '   ' }),
    );
    await blankKey.transcribe(transcribeOptions(file, { language: 'auto' }));

    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.headers.authorization).toBeUndefined();
      expect(formOf(request).get('language')).toBeNull();
    }
    expect(first.language).toBe('hi');
  });
});

describe('OpenAiCompatibleTranscriber single-file transcription', () => {
  it('returns the transcript and emits progress only after validation', async () => {
    const dir = await tempDir();
    const file = await makeAudio(dir, 'clip.wav', Buffer.from([1, 2, 3]));
    const { baseUrl, requests } = await startServer((_request, _index, response) => {
      sendJson(
        response,
        providerBody([providerWord('hello', 0, 0.4), providerWord('world', 0.4, 0.8)], {
          duration: 0.8,
        }),
      );
    });
    const transcriber = new OpenAiCompatibleTranscriber(providerOptions(baseUrl));
    const progress: number[] = [];
    const transcript = await transcriber.transcribe(
      transcribeOptions(file, { onProgress: (value) => progress.push(value) }),
    );

    expect(requests).toHaveLength(1);
    expect(transcript.words.map((word) => word.text)).toEqual(['hello', 'world']);
    expect(transcript.words.map((word) => word.id)).toEqual(['w000001', 'w000002']);
    expect(transcript.engine).toBe('openai-compatible');
    expect(progress).toEqual([0, 1]);
  });

  it('uses the response duration, then the last word, then zero for empty transcripts', async () => {
    const dir = await tempDir();
    const file = await makeAudio(dir, 'clip.wav', Buffer.from([1, 2, 3]));
    const { baseUrl, requests } = await startServer((_request, index, response) => {
      if (index === 0) {
        sendJson(response, providerBody([providerWord('a', 0, 1)], { duration: 2.5 }));
        return;
      }
      if (index === 1) {
        sendJson(response, providerBody([providerWord('a', 0, 1.25)]));
        return;
      }
      sendJson(response, { language: 'en', text: '' });
    });
    const transcriber = new OpenAiCompatibleTranscriber(providerOptions(baseUrl));

    const first = await transcriber.transcribeWithUsage(transcribeOptions(file));
    const second = await transcriber.transcribeWithUsage(transcribeOptions(file));
    const third = await transcriber.transcribeWithUsage(transcribeOptions(file));

    expect(requests).toHaveLength(3);
    expect(first.usage.audioSeconds).toBe(2.5);
    expect(second.usage.audioSeconds).toBe(1.25);
    expect(third.usage.audioSeconds).toBe(0);
    expect(third.transcript.words).toEqual([]);
  });

  it('preflights missing, non-file, empty and oversized audio before any HTTP request', async () => {
    const dir = await tempDir();
    const directory = path.join(dir, 'folder.wav');
    await mkdir(directory);
    const empty = await makeAudio(dir, 'empty.wav', Buffer.alloc(0));
    const oversized = await makeAudio(dir, 'large.wav', Buffer.from([1, 2, 3, 4, 5]));
    const missing = path.join(dir, 'missing.wav');
    const { baseUrl, requests } = await startServer((_request, _index, response) => {
      sendJson(response, providerBody([providerWord('unexpected', 0, 0.5)]));
    });
    const transcriber = new OpenAiCompatibleTranscriber(
      providerOptions(baseUrl, { maxAudioBytes: 4 }),
    );
    const cases: Array<[string, string, string]> = [
      [missing, 'E_MEDIA_MISSING', 'audio file missing'],
      [directory, 'E_MEDIA_MISSING', 'audio file missing'],
      [empty, 'E_ASR_FAILED', 'empty audio'],
      [oversized, 'E_ASR_FAILED', 'audio too large'],
    ];
    for (const [audioPath, code, reason] of cases) {
      const progress: number[] = [];
      const error = await aveError(() =>
        transcriber.transcribeWithUsage(
          transcribeOptions(audioPath, { onProgress: (value) => progress.push(value) }),
        ),
      );
      expect(error, audioPath).toMatchObject({ code, reason });
      expect(error.message, audioPath).toBe(
        code === 'E_MEDIA_MISSING' ? 'The audio file could not be found.' : MESSAGE,
      );
      expect(progress, audioPath).toEqual([0]);
    }
    expect(requests).toHaveLength(0);
  });

  it('rejects an invalid request and a pre-aborted signal without progress or HTTP', async () => {
    const dir = await tempDir();
    const file = await makeAudio(dir, 'clip.wav', Buffer.from([1, 2, 3]));
    const { baseUrl, requests } = await startServer((_request, _index, response) => {
      sendJson(response, providerBody([providerWord('unexpected', 0, 0.5)]));
    });
    const transcriber = new OpenAiCompatibleTranscriber(providerOptions(baseUrl));
    const invalid = await aveError(() =>
      transcriber.transcribeWithUsage(transcribeOptions(file, { assetId: 'bad' })),
    );
    expect(invalid).toMatchObject({ code: 'E_INTERNAL', reason: 'invalid transcribe options' });

    const controller = new AbortController();
    controller.abort();
    const progress: number[] = [];
    const cancelled = await aveError(() =>
      transcriber.transcribeWithUsage(
        transcribeOptions(file, {
          signal: controller.signal,
          onProgress: (value) => progress.push(value),
        }),
      ),
    );
    expect(cancelled.code).toBe('E_CANCELLED');
    expect(progress).toEqual([]);
    expect(requests).toHaveLength(0);
  });
});

describe('OpenAiCompatibleTranscriber chunked transcription', () => {
  it('uploads chunks sequentially, reports monotonic progress and sums chunk durations', async () => {
    const dir = await tempDir();
    const first = await makeAudio(dir, 'chunk-1.wav', Buffer.from([1]));
    const second = await makeAudio(dir, 'chunk-2.wav', Buffer.from([2]));
    const third = await makeAudio(dir, 'chunk-3.wav', Buffer.from([3]));
    const responses: Record<string, Record<string, unknown>> = {
      'chunk-1.wav': providerBody([providerWord('one', 0, 0.4)], { duration: 1 }),
      'chunk-2.wav': providerBody([providerWord('two', 0, 0.4)], { duration: 1 }),
      'chunk-3.wav': providerBody([providerWord('three', 0, 0.4)], { duration: 1 }),
    };
    let active = 0;
    let maxActive = 0;
    const { baseUrl, requests } = await startServer(async (request, _index, response) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 10));
        const body = responses[fileNameOf(request)];
        if (body === undefined) {
          sendJson(response, { error: 'unexpected chunk' }, 500);
          return;
        }
        sendJson(response, body);
      } finally {
        active -= 1;
      }
    });
    const transcriber = new OpenAiCompatibleTranscriber(
      providerOptions(baseUrl, { id: 'chunked-openai' }),
    );
    const progress: number[] = [];
    const chunks: AudioChunk[] = [
      { path: first, startUs: 0, endUs: 1_000_000, coreStartUs: 0, coreEndUs: 1_000_000 },
      {
        path: second,
        startUs: 1_000_000,
        endUs: 2_000_000,
        coreStartUs: 1_000_000,
        coreEndUs: 2_000_000,
      },
      {
        path: third,
        startUs: 2_000_000,
        endUs: 3_000_000,
        coreStartUs: 2_000_000,
        coreEndUs: 3_000_000,
      },
    ];
    const result = await transcriber.transcribeChunks(
      chunkedOptions(chunks, {
        transcriptId: TRANSCRIPT_ID,
        onProgress: (value) => progress.push(value),
      }),
    );

    expect(maxActive).toBe(1);
    expect(requests.map((request) => fileNameOf(request))).toEqual([
      'chunk-1.wav',
      'chunk-2.wav',
      'chunk-3.wav',
    ]);
    expect(result.usage.audioSeconds).toBe(3);
    expect(result.transcript).toMatchObject({
      id: TRANSCRIPT_ID,
      assetId: ASSET,
      language: 'en',
      engine: 'chunked-openai',
      paramsHash: 'params hash',
      sentences: [],
    });
    expect(result.transcript.words.map((word) => word.text)).toEqual(['one', 'two', 'three']);
    expect(result.transcript.words.map((word) => word.startUs)).toEqual([0, 1_000_000, 2_000_000]);
    expect(progress).toEqual([0, 0.25, 0.5, 0.75, 1]);
  });

  it('trims internal overlap duplicates and keeps the first and last outer words', async () => {
    const dir = await tempDir();
    const first = await makeAudio(dir, 'overlap-1.wav', Buffer.from([1]));
    const second = await makeAudio(dir, 'overlap-2.wav', Buffer.from([2]));
    const responses: Record<string, Record<string, unknown>> = {
      'overlap-1.wav': providerBody([providerWord('first', 0, 0.3), providerWord('dup', 0.9, 1.2)]),
      'overlap-2.wav': providerBody([providerWord('dup', 0, 0.2), providerWord('last', 1.7, 2)]),
    };
    const { baseUrl, requests } = await startServer((request, _index, response) => {
      const body = responses[fileNameOf(request)];
      if (body === undefined) {
        sendJson(response, { error: 'unexpected chunk' }, 500);
        return;
      }
      sendJson(response, body);
    });
    const transcriber = new OpenAiCompatibleTranscriber(providerOptions(baseUrl));
    const progress: number[] = [];
    const chunks: AudioChunk[] = [
      {
        path: first,
        startUs: 0,
        endUs: 2_000_000,
        coreStartUs: 0,
        coreEndUs: 1_000_000,
      },
      {
        path: second,
        startUs: 1_000_000,
        endUs: 3_000_000,
        coreStartUs: 1_000_000,
        coreEndUs: 3_000_000,
      },
    ];
    const result = await transcriber.transcribeChunks(
      chunkedOptions(chunks, { onProgress: (value) => progress.push(value) }),
    );

    expect(requests).toHaveLength(2);
    expect(result.usage.audioSeconds).toBe(4);
    expect(result.transcript.words.map((word) => word.text)).toEqual(['first', 'dup', 'last']);
    expect(result.transcript.words.map((word) => word.startUs)).toEqual([0, 1_000_000, 2_700_000]);
    expect(progress[0]).toBe(0);
    expect(progress[1]).toBeCloseTo(1 / 3, 10);
    expect(progress[2]).toBeCloseTo(2 / 3, 10);
    expect(progress[3]).toBe(1);
  });

  it('preflights every chunk before any HTTP request', async () => {
    const dir = await tempDir();
    const first = await makeAudio(dir, 'valid.wav', Buffer.from([1]));
    const empty = await makeAudio(dir, 'empty.wav', Buffer.alloc(0));
    const oversized = await makeAudio(dir, 'large.wav', Buffer.alloc(101));
    const missing = path.join(dir, 'missing.wav');
    const { baseUrl, requests } = await startServer((_request, _index, response) => {
      sendJson(response, providerBody([providerWord('unexpected', 0, 0.5)]));
    });
    const transcriber = new OpenAiCompatibleTranscriber(
      providerOptions(baseUrl, { maxAudioBytes: 100 }),
    );
    const cases: Array<[string, string, string]> = [
      [missing, 'E_MEDIA_MISSING', 'audio file missing'],
      [empty, 'E_ASR_FAILED', 'empty audio'],
      [oversized, 'E_ASR_FAILED', 'audio too large'],
    ];
    for (const [secondPath, code, reason] of cases) {
      const progress: number[] = [];
      const chunks: AudioChunk[] = [
        { path: first, startUs: 0, endUs: 1_000_000 },
        { path: secondPath, startUs: 1_000_000, endUs: 2_000_000 },
      ];
      const error = await aveError(() =>
        transcriber.transcribeChunks(
          chunkedOptions(chunks, { onProgress: (value) => progress.push(value) }),
        ),
      );
      expect(error, secondPath).toMatchObject({ code, reason });
      expect(progress, secondPath).toEqual([0]);
    }
    expect(requests).toHaveLength(0);
  });

  it('checks for cancellation before starting the next chunk', async () => {
    const dir = await tempDir();
    const first = await makeAudio(dir, 'abort-1.wav', Buffer.from([1]));
    const second = await makeAudio(dir, 'abort-2.wav', Buffer.from([2]));
    const { baseUrl, requests } = await startServer((_request, _index, response) => {
      sendJson(response, providerBody([providerWord('one', 0, 0.4)]));
    });
    const transcriber = new OpenAiCompatibleTranscriber(providerOptions(baseUrl));
    const controller = new AbortController();
    const progress: number[] = [];
    const chunks: AudioChunk[] = [
      { path: first, startUs: 0, endUs: 1_000_000 },
      { path: second, startUs: 1_000_000, endUs: 2_000_000 },
    ];
    const error = await aveError(() =>
      transcriber.transcribeChunks(
        chunkedOptions(chunks, {
          signal: controller.signal,
          onProgress: (value) => {
            progress.push(value);
            if (value > 0 && value < 1) controller.abort();
          },
        }),
      ),
    );

    expect(error.code).toBe('E_CANCELLED');
    expect(requests).toHaveLength(1);
    expect(progress[0]).toBe(0);
    expect(progress).toHaveLength(2);
    expect(progress[1]).toBeCloseTo(1 / 3, 10);
  });
});

const sendStatus = (
  response: ServerResponse,
  status: number,
  body = 'SECRET BODY',
  headers: Record<string, string> = {},
): void => {
  response.writeHead(status, { 'content-type': 'text/plain', ...headers });
  response.end(body);
};

describe('OpenAiCompatibleTranscriber retries and error mapping', () => {
  it('maps 401 and 403 to E_PROVIDER_AUTH without retrying', async () => {
    const dir = await tempDir();
    const file = await makeAudio(dir, 'auth.wav', Buffer.from([1, 2, 3]));
    const key = 'sk-auth-SECRET';
    const { baseUrl, requests } = await startServer((_request, index, response) => {
      sendStatus(response, index === 0 ? 401 : 403);
    });
    const transcriber = new OpenAiCompatibleTranscriber(
      providerOptions(`${baseUrl}/v1/SECRET-PATH`, { apiKey: key }),
    );
    const first = await aveError(() => transcriber.transcribeWithUsage(transcribeOptions(file)));
    const second = await aveError(() => transcriber.transcribeWithUsage(transcribeOptions(file)));

    expect(first).toMatchObject({ code: 'E_PROVIDER_AUTH', reason: 'provider http 401' });
    expect(second).toMatchObject({ code: 'E_PROVIDER_AUTH', reason: 'provider http 403' });
    expect(first.message).toBe(AUTH_MESSAGE);
    expect(second.message).toBe(AUTH_MESSAGE);
    redacted(first, [key, baseUrl, 'SECRET-PATH', file, 'SECRET BODY']);
    redacted(second, [key, baseUrl, 'SECRET-PATH', file, 'SECRET BODY']);
    expect(requests).toHaveLength(2);
  });

  it('retries 429 and succeeds within the retry budget', async () => {
    const dir = await tempDir();
    const file = await makeAudio(dir, 'rate.wav', Buffer.from([1, 2, 3]));
    const { baseUrl, requests } = await startServer((_request, index, response) => {
      if (index < 2) {
        sendStatus(response, 429, 'busy', { 'retry-after': '0' });
        return;
      }
      sendJson(response, providerBody([providerWord('ok', 0, 0.5)]));
    });
    const transcriber = new OpenAiCompatibleTranscriber(providerOptions(baseUrl));
    const progress: number[] = [];
    const result = await transcriber.transcribeWithUsage(
      transcribeOptions(file, { onProgress: (value) => progress.push(value) }),
    );

    expect(requests).toHaveLength(3);
    expect(result.transcript.words[0]?.text).toBe('ok');
    expect(progress).toEqual([0, 1]);
  });

  it('maps exhausted 429 responses to E_PROVIDER_RATE without leaking secrets', async () => {
    const dir = await tempDir();
    const file = await makeAudio(dir, 'rate-secret.wav', Buffer.from([1, 2, 3]));
    const key = 'sk-rate-SECRET';
    const { baseUrl, requests } = await startServer((_request, _index, response) => {
      sendStatus(response, 429);
    });
    const transcriber = new OpenAiCompatibleTranscriber(
      providerOptions(`${baseUrl}/v1/SECRET-PATH`, { apiKey: key }),
    );
    const progress: number[] = [];
    const error = await aveError(() =>
      transcriber.transcribeWithUsage(
        transcribeOptions(file, { onProgress: (value) => progress.push(value) }),
      ),
    );

    expect(error).toMatchObject({ code: 'E_PROVIDER_RATE', reason: 'provider http 429' });
    expect(error.message).toBe(RATE_MESSAGE);
    expect(progress).toEqual([0]);
    expect(requests).toHaveLength(3);
    redacted(error, [key, baseUrl, 'SECRET-PATH', file, 'SECRET BODY']);
  });

  it('retries 500 and 503 and succeeds within the retry budget', async () => {
    const dir = await tempDir();
    const file = await makeAudio(dir, 'server.wav', Buffer.from([1, 2, 3]));
    const { baseUrl, requests } = await startServer((_request, index, response) => {
      if (index === 0) {
        sendStatus(response, 500);
        return;
      }
      if (index === 1) {
        sendStatus(response, 503);
        return;
      }
      sendJson(response, providerBody([providerWord('ok', 0, 0.5)]));
    });
    const transcriber = new OpenAiCompatibleTranscriber(providerOptions(baseUrl));
    const result = await transcriber.transcribeWithUsage(transcribeOptions(file));

    expect(requests).toHaveLength(3);
    expect(result.transcript.words[0]?.text).toBe('ok');
  });

  it('maps exhausted 5xx responses to E_ASR_FAILED with the status reason', async () => {
    const dir = await tempDir();
    const file = await makeAudio(dir, 'server-secret.wav', Buffer.from([1, 2, 3]));
    const key = 'sk-5xx-SECRET';
    const { baseUrl, requests } = await startServer((_request, _index, response) => {
      sendStatus(response, 503);
    });
    const transcriber = new OpenAiCompatibleTranscriber(
      providerOptions(`${baseUrl}/v1/SECRET-PATH`, { apiKey: key }),
    );
    const progress: number[] = [];
    const error = await aveError(() =>
      transcriber.transcribeWithUsage(
        transcribeOptions(file, { onProgress: (value) => progress.push(value) }),
      ),
    );

    expect(error).toMatchObject({ code: 'E_ASR_FAILED', reason: 'provider http 503' });
    expect(error.message).toBe(MESSAGE);
    expect(progress).toEqual([0]);
    expect(requests).toHaveLength(3);
    redacted(error, [key, baseUrl, 'SECRET-PATH', file, 'SECRET BODY']);
  });

  it('retries 408 and then succeeds', async () => {
    const dir = await tempDir();
    const file = await makeAudio(dir, 'timeout-status.wav', Buffer.from([1, 2, 3]));
    const { baseUrl, requests } = await startServer((_request, index, response) => {
      if (index === 0) {
        sendStatus(response, 408);
        return;
      }
      sendJson(response, providerBody([providerWord('ok', 0, 0.5)]));
    });
    const transcriber = new OpenAiCompatibleTranscriber(providerOptions(baseUrl));
    const result = await transcriber.transcribeWithUsage(transcribeOptions(file));

    expect(requests).toHaveLength(2);
    expect(result.transcript.words[0]?.text).toBe('ok');
  });

  it('maps 413 to audio too large without retrying', async () => {
    const dir = await tempDir();
    const file = await makeAudio(dir, 'large-status.wav', Buffer.from([1, 2, 3]));
    const { baseUrl, requests } = await startServer((_request, _index, response) => {
      sendStatus(response, 413);
    });
    const transcriber = new OpenAiCompatibleTranscriber(providerOptions(baseUrl));
    const error = await aveError(() => transcriber.transcribeWithUsage(transcribeOptions(file)));

    expect(error).toMatchObject({ code: 'E_ASR_FAILED', reason: 'audio too large' });
    expect(error.message).toBe(MESSAGE);
    expect(requests).toHaveLength(1);
  });

  it('maps a redirect rejection to provider redirect without retrying or following it', async () => {
    const dir = await tempDir();
    const file = await makeAudio(dir, 'redirect.wav', Buffer.from([1, 2, 3]));
    const { baseUrl, requests } = await startServer((_request, _index, response) => {
      sendStatus(response, 302, 'SECRET BODY', { location: '/target' });
    });
    const transcriber = new OpenAiCompatibleTranscriber(providerOptions(baseUrl));
    const error = await aveError(() => transcriber.transcribeWithUsage(transcribeOptions(file)));

    expect(error).toMatchObject({ code: 'E_ASR_FAILED', reason: 'provider redirect' });
    expect(error.message).toBe(MESSAGE);
    expect(requests).toHaveLength(1);
    redacted(error, [baseUrl, file, 'SECRET BODY']);
  });

  it('maps other 4xx responses to E_ASR_FAILED without retrying', async () => {
    const dir = await tempDir();
    const file = await makeAudio(dir, 'bad-request.wav', Buffer.from([1, 2, 3]));
    const { baseUrl, requests } = await startServer((_request, _index, response) => {
      sendStatus(response, 400);
    });
    const transcriber = new OpenAiCompatibleTranscriber(providerOptions(baseUrl));
    const error = await aveError(() => transcriber.transcribeWithUsage(transcribeOptions(file)));

    expect(error).toMatchObject({ code: 'E_ASR_FAILED', reason: 'provider http 400' });
    expect(requests).toHaveLength(1);
  });

  it('honours maxRetries zero with a single attempt', async () => {
    const dir = await tempDir();
    const file = await makeAudio(dir, 'no-retry.wav', Buffer.from([1, 2, 3]));
    const { baseUrl, requests } = await startServer((_request, _index, response) => {
      sendStatus(response, 503);
    });
    const transcriber = new OpenAiCompatibleTranscriber(
      providerOptions(baseUrl, { maxRetries: 0 }),
    );
    const error = await aveError(() => transcriber.transcribeWithUsage(transcribeOptions(file)));

    expect(error).toMatchObject({ code: 'E_ASR_FAILED', reason: 'provider http 503' });
    expect(requests).toHaveLength(1);
  });

  it('retries per-attempt timeouts and then maps to provider timeout', async () => {
    const dir = await tempDir();
    const file = await makeAudio(dir, 'timeout.wav', Buffer.from([1, 2, 3]));
    const { baseUrl, requests } = await startServer(() => {
      // Intentionally leave the response open until the per-attempt timeout aborts it.
    });
    const transcriber = new OpenAiCompatibleTranscriber(
      providerOptions(baseUrl, { timeoutMs: 50 }),
    );
    const progress: number[] = [];
    const error = await aveError(() =>
      transcriber.transcribeWithUsage(
        transcribeOptions(file, { onProgress: (value) => progress.push(value) }),
      ),
    );

    expect(error).toMatchObject({ code: 'E_ASR_FAILED', reason: 'provider timeout' });
    expect(error.message).toBe(MESSAGE);
    expect(progress).toEqual([0]);
    expect(requests).toHaveLength(3);
    redacted(error, [baseUrl, file]);
  });

  it('retries a transient socket failure and then succeeds', async () => {
    const dir = await tempDir();
    const file = await makeAudio(dir, 'reset.wav', Buffer.from([1, 2, 3]));
    const { baseUrl, requests } = await startServer((_request, index, response) => {
      if (index === 0) {
        response.socket?.destroy();
        return;
      }
      sendJson(response, providerBody([providerWord('ok', 0, 0.5)]));
    });
    const transcriber = new OpenAiCompatibleTranscriber(providerOptions(baseUrl));
    const result = await transcriber.transcribeWithUsage(transcribeOptions(file));

    expect(requests).toHaveLength(2);
    expect(result.transcript.words[0]?.text).toBe('ok');
  });

  it('retries connection failures and maps them to provider unavailable', async () => {
    const dir = await tempDir();
    const file = await makeAudio(dir, 'offline.wav', Buffer.from([1, 2, 3]));
    const { server, baseUrl } = await startServer((_request, _index, response) => {
      sendJson(response, providerBody([providerWord('unexpected', 0, 0.5)]));
    });
    await stopServer(server);
    const transcriber = new OpenAiCompatibleTranscriber(providerOptions(baseUrl));
    const error = await aveError(() => transcriber.transcribeWithUsage(transcribeOptions(file)));

    expect(error).toMatchObject({ code: 'E_ASR_FAILED', reason: 'provider unavailable' });
    expect(error.message).toBe(MESSAGE);
    redacted(error, [baseUrl, file]);
  });

  it('maps malformed and schema-invalid 200 JSON to invalid provider json', async () => {
    const dir = await tempDir();
    const file = await makeAudio(dir, 'json.wav', Buffer.from([1, 2, 3]));
    const { baseUrl, requests } = await startServer((_request, index, response) => {
      if (index === 0) {
        sendStatus(response, 200, 'SECRET BODY');
        return;
      }
      sendJson(response, { words: 'bad' });
    });
    const transcriber = new OpenAiCompatibleTranscriber(providerOptions(baseUrl));
    const firstProgress: number[] = [];
    const secondProgress: number[] = [];
    const first = await aveError(() =>
      transcriber.transcribeWithUsage(
        transcribeOptions(file, { onProgress: (value) => firstProgress.push(value) }),
      ),
    );
    const second = await aveError(() =>
      transcriber.transcribeWithUsage(
        transcribeOptions(file, { onProgress: (value) => secondProgress.push(value) }),
      ),
    );

    for (const error of [first, second]) {
      expect(error).toMatchObject({ code: 'E_ASR_FAILED', reason: 'invalid provider json' });
      expect(error.message).toBe(MESSAGE);
      redacted(error, [baseUrl, file, 'SECRET BODY']);
    }
    expect(firstProgress).toEqual([0]);
    expect(secondProgress).toEqual([0]);
    expect(requests).toHaveLength(2);
  });

  it('respects Retry-After seconds and HTTP dates', async () => {
    const dir = await tempDir();
    const file = await makeAudio(dir, 'retry-after.wav', Buffer.from([1, 2, 3]));
    const { baseUrl, requests } = await startServer((_request, index, response) => {
      if (index === 0) {
        sendStatus(response, 429, 'busy', { 'retry-after': '1' });
        return;
      }
      if (index === 1) {
        sendStatus(response, 429, 'busy', {
          'retry-after': new Date(Date.now() + 2_000).toUTCString(),
        });
        return;
      }
      sendJson(response, providerBody([providerWord('ok', 0, 0.5)]));
    });
    const transcriber = new OpenAiCompatibleTranscriber(providerOptions(baseUrl));
    const started = Date.now();
    const result = await transcriber.transcribeWithUsage(transcribeOptions(file));
    const elapsed = Date.now() - started;

    expect(requests).toHaveLength(3);
    expect(result.transcript.words[0]?.text).toBe('ok');
    expect(elapsed).toBeGreaterThanOrEqual(1_800);
  }, 10_000);
});

describe('OpenAiCompatibleTranscriber cancellation', () => {
  it('cancels an in-flight request without retrying', async () => {
    const dir = await tempDir();
    const file = await makeAudio(dir, 'abort.wav', Buffer.from([1, 2, 3]));
    let seenResolve = (): void => {};
    const seen = new Promise<void>((resolve) => {
      seenResolve = resolve;
    });
    const { baseUrl, requests } = await startServer(() => {
      seenResolve();
    });
    const transcriber = new OpenAiCompatibleTranscriber(providerOptions(baseUrl));
    const controller = new AbortController();
    const progress: number[] = [];
    const pending = transcriber.transcribeWithUsage(
      transcribeOptions(file, {
        signal: controller.signal,
        onProgress: (value) => progress.push(value),
      }),
    );
    await seen;
    controller.abort();
    const error = await aveError(() => pending);

    expect(error.code).toBe('E_CANCELLED');
    expect(progress).toEqual([0]);
    expect(requests).toHaveLength(1);
  });

  it('cancels during backoff without a further attempt', async () => {
    const dir = await tempDir();
    const file = await makeAudio(dir, 'backoff.wav', Buffer.from([1, 2, 3]));
    let respondedResolve = (): void => {};
    const responded = new Promise<void>((resolve) => {
      respondedResolve = resolve;
    });
    const { baseUrl, requests } = await startServer((_request, _index, response) => {
      sendStatus(response, 500);
      respondedResolve();
    });
    const transcriber = new OpenAiCompatibleTranscriber(
      providerOptions(baseUrl, { retryBaseDelayMs: 500 }),
    );
    const controller = new AbortController();
    const progress: number[] = [];
    const pending = transcriber.transcribeWithUsage(
      transcribeOptions(file, {
        signal: controller.signal,
        onProgress: (value) => progress.push(value),
      }),
    );
    await responded;
    controller.abort();
    const error = await aveError(() => pending);
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(error.code).toBe('E_CANCELLED');
    expect(progress).toEqual([0]);
    expect(requests).toHaveLength(1);
  });
});

const wavBytes = (seconds = 1): Buffer => {
  const sampleRate = 16_000;
  const sampleCount = sampleRate * seconds;
  const data = Buffer.alloc(sampleCount * 2);
  for (let index = 0; index < sampleCount; index += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * index) / sampleRate) * 3_000);
    data.writeInt16LE(sample, index * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
};

describe.skipIf(!LIVE)('live OpenAI-compatible provider smoke test', () => {
  it('transcribes a generated one-second WAV through the configured provider', async () => {
    if (LIVE_BASE === undefined || LIVE_KEY === undefined || LIVE_MODEL === undefined) {
      throw new Error('live provider environment is incomplete');
    }
    const envAudio = process.env.AVE_OPENAI_AUDIO;
    let audioPath = envAudio;
    if (audioPath === undefined) {
      const dir = await tempDir();
      audioPath = await makeAudio(dir, 'live smoke 音频.wav', wavBytes(1));
    }
    const transcriber = new OpenAiCompatibleTranscriber({
      baseUrl: LIVE_BASE,
      apiKey: LIVE_KEY,
      model: LIVE_MODEL,
      timeoutMs: 120_000,
      maxRetries: 1,
    });
    const result = await transcriber.transcribeWithUsage(
      transcribeOptions(audioPath, {
        language: 'en',
        transcriptId: TRANSCRIPT_ID,
      }),
    );

    expect(result.transcript).toMatchObject({
      id: TRANSCRIPT_ID,
      assetId: ASSET,
      engine: 'openai-compatible',
      paramsHash: 'params hash',
      sentences: [],
    });
    expect(Number.isFinite(result.usage.audioSeconds)).toBe(true);
    expect(result.usage.audioSeconds).toBeGreaterThanOrEqual(0);
  }, 180_000);
});
