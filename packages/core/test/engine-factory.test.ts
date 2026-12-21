import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AveError, newId } from '@ave/schema';
import {
  OpenAiCompatibleTranscriber,
  WhisperCppTranscriber,
  resolveWhisperCppPath,
  type TranscribeOptions,
} from '@ave/asr';
import { fingerprint } from '@ave/media';
import { afterEach, describe, expect, it } from 'vitest';
import {
  canonicalJson,
  createEngineTranscriber,
  deriveOpenAiModelLabel,
  deriveWhisperModelLabel,
  transcriptParamsHash,
} from '../src/index';

const FP = 'd'.repeat(64);
const ASSET_ID = newId('ast');
const WHISPER_HASH = 'a'.repeat(64);
const MODEL = 'openai/whisper-1';
const SECRET_PATH = 'C:\\private\\models\\ggml-secret model.bin';
const SECRET_KEY = 'sk-secret-api-key';
const INVALID_MESSAGE = 'Invalid engine configuration';
const INVALID_REASON = 'invalid engine configuration';
const MISSING_MESSAGE = 'A required component is missing. Re-run setup.';
const MISSING_REASON = 'model not found';

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ave engine factory नमस्ते '));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const errorOf = async (action: () => unknown): Promise<AveError> => {
  try {
    await action();
  } catch (error) {
    if (error instanceof AveError) return error;
    throw error;
  }
  throw new Error('expected an AveError');
};

const expectInvalidConfig = (error: AveError): void => {
  expect(error).toMatchObject({
    code: 'E_INTERNAL',
    message: INVALID_MESSAGE,
    reason: INVALID_REASON,
  });
};

const expectNoLeak = (error: AveError, sentinels: readonly string[]): void => {
  const serialized = `${error.message}\n${error.reason ?? ''}\n${String(error)}\n${String(
    error.cause ?? '',
  )}`;
  for (const sentinel of sentinels) {
    if (sentinel === '') continue;
    expect(serialized).not.toContain(sentinel);
  }
};

const request = (signal: AbortSignal): TranscribeOptions => ({
  audioPath: 'audio नमस्ते.wav',
  language: 'auto',
  signal,
  onProgress: () => undefined,
  assetId: ASSET_ID,
  paramsHash: FP,
});

describe('deriveWhisperModelLabel', () => {
  it('derives a deterministic lowercase label from the model fingerprint', async () => {
    const calls: string[] = [];
    const fingerprintFn = async (filePath: string): Promise<string> => {
      calls.push(filePath);
      return WHISPER_HASH.toUpperCase();
    };
    const first = await deriveWhisperModelLabel(SECRET_PATH, { fingerprint: fingerprintFn });
    const second = await deriveWhisperModelLabel('C:\\models\\other.bin', {
      fingerprint: fingerprintFn,
    });
    expect(first).toBe(`whisper-${WHISPER_HASH}`);
    expect(second).toBe(first);
    expect(first).toHaveLength(72);
    expect(first).toMatch(/^whisper-[a-f0-9]{64}$/);
    expect(first).not.toContain('private');
    expect(calls).toEqual([SECRET_PATH, 'C:\\models\\other.bin']);
  });

  it('derives the same label from identical file content at different paths', async () => {
    const dir = await makeTempDir();
    const first = path.join(dir, 'first model नमस्ते.bin');
    const second = path.join(dir, 'second model नमस्ते.bin');
    const other = path.join(dir, 'other model नमस्ते.bin');
    await writeFile(first, 'same model bytes');
    await writeFile(second, 'same model bytes');
    await writeFile(other, 'different model bytes');
    const contentFingerprint = async (filePath: string): Promise<string> =>
      createHash('sha256')
        .update(await readFile(filePath))
        .digest('hex');
    const a = await deriveWhisperModelLabel(first, { fingerprint: contentFingerprint });
    const b = await deriveWhisperModelLabel(second, { fingerprint: contentFingerprint });
    const c = await deriveWhisperModelLabel(other, { fingerprint: contentFingerprint });
    expect(a).toBe(b);
    expect(c).not.toBe(a);
    expect(a).toMatch(/^whisper-[a-f0-9]{64}$/);
  });

  it('uses the default @ave/media fingerprint when none is injected', async () => {
    const dir = await makeTempDir();
    const modelPath = path.join(dir, 'model नमस्ते.bin');
    await writeFile(modelPath, 'default fingerprint model bytes');
    const expected = `whisper-${await fingerprint(modelPath)}`;
    await expect(deriveWhisperModelLabel(modelPath)).resolves.toBe(expected);
  });

  it('maps missing or unreadable models to fixed E_BINARY_MISSING without leaking paths', async () => {
    const dir = await makeTempDir();
    const missing = path.join(dir, 'missing secret model नमस्ते.bin');
    const missingError = await errorOf(() => deriveWhisperModelLabel(missing));
    expect(missingError).toMatchObject({
      code: 'E_BINARY_MISSING',
      message: MISSING_MESSAGE,
      reason: MISSING_REASON,
    });
    expect(missingError.cause).toBeUndefined();
    expectNoLeak(missingError, [missing, 'missing secret', 'नमस्ते']);

    const unreadableError = await errorOf(() => deriveWhisperModelLabel(dir));
    expect(unreadableError).toMatchObject({
      code: 'E_BINARY_MISSING',
      message: MISSING_MESSAGE,
      reason: MISSING_REASON,
    });
    expect(unreadableError.cause).toBeUndefined();
    expectNoLeak(unreadableError, [dir, 'ave engine factory']);
  });

  it('maps fingerprint failures to the fixed E_BINARY_MISSING error', async () => {
    const error = await errorOf(() =>
      deriveWhisperModelLabel(SECRET_PATH, {
        fingerprint: async () => {
          throw new Error(`ENOENT ${SECRET_PATH} ${SECRET_KEY}`);
        },
      }),
    );
    expect(error).toMatchObject({
      code: 'E_BINARY_MISSING',
      message: MISSING_MESSAGE,
      reason: MISSING_REASON,
    });
    expectNoLeak(error, [SECRET_PATH, SECRET_KEY, 'ENOENT']);
  });

  it('rejects invalid model paths with the fixed invalid engine configuration error', async () => {
    let called = false;
    const fingerprintFn = async (): Promise<string> => {
      called = true;
      return WHISPER_HASH;
    };
    for (const value of ['', '   ', 7, null, 'bad\0path']) {
      const error = await errorOf(() =>
        deriveWhisperModelLabel(value as never, { fingerprint: fingerprintFn }),
      );
      expectInvalidConfig(error);
      expectNoLeak(error, [String(value), SECRET_PATH]);
    }
    expect(called).toBe(false);
  });

  it('cancels before and during fingerprinting', async () => {
    const pre = new AbortController();
    pre.abort();
    let called = false;
    const preError = await errorOf(() =>
      deriveWhisperModelLabel(SECRET_PATH, {
        signal: pre.signal,
        fingerprint: async () => {
          called = true;
          return WHISPER_HASH;
        },
      }),
    );
    expect(preError).toMatchObject({ code: 'E_CANCELLED', reason: 'cancelled' });
    expect(called).toBe(false);

    const controller = new AbortController();
    let release!: (value: string) => void;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = deriveWhisperModelLabel(SECRET_PATH, {
      signal: controller.signal,
      fingerprint: () => {
        started();
        return new Promise<string>((resolve) => {
          release = resolve;
        });
      },
    });
    await startedPromise;
    controller.abort();
    const duringError = await errorOf(() => pending);
    expect(duringError).toMatchObject({ code: 'E_CANCELLED', reason: 'cancelled' });
    release(WHISPER_HASH);
    await pending.catch(() => undefined);
  });

  it('rejects an aborted fingerprint that resolves after cancellation', async () => {
    const controller = new AbortController();
    const error = await errorOf(() =>
      deriveWhisperModelLabel(SECRET_PATH, {
        signal: controller.signal,
        fingerprint: async () => {
          controller.abort();
          return WHISPER_HASH;
        },
      }),
    );
    expect(error).toMatchObject({ code: 'E_CANCELLED', reason: 'cancelled' });
  });
});

describe('deriveOpenAiModelLabel', () => {
  it('derives the exact deterministic SHA-256 label', () => {
    const label = deriveOpenAiModelLabel('https://api.example.test/v1', MODEL);
    const expected = `openai-${createHash('sha256')
      .update(canonicalJson({ endpoint: 'https://api.example.test/v1', model: MODEL }), 'utf8')
      .digest('hex')}`;
    expect(label).toBe(expected);
    expect(label).toHaveLength(71);
    expect(label).toMatch(/^openai-[a-f0-9]{64}$/);
    expect(label).not.toContain('api.example.test');
    expect(label).not.toContain(MODEL);
  });

  it('ignores userinfo, query strings, fragments and trailing slashes', () => {
    const canonical = deriveOpenAiModelLabel('https://api.example.test/v1', MODEL);
    const variants = [
      'https://api.example.test/v1/',
      'https://api.example.test/v1///',
      'https://user:pass@api.example.test/v1',
      'https://api.example.test/v1?token=sk-secret',
      'https://api.example.test/v1#fragment',
      'https://api.example.test/v1/?token=sk-secret#fragment',
      'HTTPS://API.EXAMPLE.TEST:443/v1/',
      '  https://api.example.test/v1  ',
    ];
    for (const baseUrl of variants) {
      expect(deriveOpenAiModelLabel(baseUrl, MODEL)).toBe(canonical);
    }
    expect(deriveOpenAiModelLabel('https://api.example.test/', MODEL)).toBe(
      deriveOpenAiModelLabel('https://api.example.test', MODEL),
    );
    expect(deriveOpenAiModelLabel('http://api.example.test:80/v1', MODEL)).toBe(
      deriveOpenAiModelLabel('http://api.example.test/v1', MODEL),
    );
  });

  it('trims the model and supports model names containing slashes', () => {
    const canonical = deriveOpenAiModelLabel('https://api.example.test/v1', 'openai/whisper-1');
    expect(deriveOpenAiModelLabel('https://api.example.test/v1', '  openai/whisper-1  ')).toBe(
      canonical,
    );
    expect(deriveOpenAiModelLabel('https://api.example.test/v1', 'whisper-1')).not.toBe(canonical);
    expect(canonical).toMatch(/^openai-[a-f0-9]{64}$/);
  });

  it('changes with the endpoint or model', () => {
    const base = deriveOpenAiModelLabel('https://api.example.test/v1', MODEL);
    expect(deriveOpenAiModelLabel('https://api.example.test/v2', MODEL)).not.toBe(base);
    expect(deriveOpenAiModelLabel('https://other.example.test/v1', MODEL)).not.toBe(base);
    expect(deriveOpenAiModelLabel('https://api.example.test/v1', 'other-model')).not.toBe(base);
  });

  it('rejects non-HTTP(S) URLs and blank fields with a fixed error and no leakage', async () => {
    const cases: Array<[unknown, unknown, readonly string[]]> = [
      [
        'file:///C:/private/models/model.bin',
        MODEL,
        ['file:///C:/private/models/model.bin', 'C:/private'],
      ],
      ['ftp://api.example.test/v1', MODEL, ['ftp://api.example.test/v1', 'api.example.test']],
      ['not a url', MODEL, ['not a url']],
      ['', MODEL, [MODEL]],
      ['   ', MODEL, [MODEL]],
      ['https://api.example.test/v1', '', ['api.example.test']],
      ['https://api.example.test/v1', '   ', ['api.example.test']],
      [7, MODEL, ['7']],
      ['https://api.example.test/v1', 7, ['api.example.test']],
      [null, MODEL, []],
      ['https://api.example.test/v1', null, ['api.example.test']],
    ];
    for (const [baseUrl, model, sentinels] of cases) {
      const error = await errorOf(() => deriveOpenAiModelLabel(baseUrl as never, model as never));
      expectInvalidConfig(error);
      expectNoLeak(error, sentinels);
    }
  });
});

describe('createEngineTranscriber', () => {
  it('creates a whisper transcriber with the derived label and explicit options', async () => {
    const modelPath = path.join('C:\\private\\models', 'model नमस्ते.bin');
    const binaryPath = path.join('C:\\private\\bin', 'whisper-cli.exe');
    const result = await createEngineTranscriber(
      { engine: 'whisper', modelPath, binaryPath },
      { fingerprint: async () => WHISPER_HASH },
    );
    expect(result.transcriber).toBeInstanceOf(WhisperCppTranscriber);
    expect(result.transcriber.id).toBe('whisper.cpp');
    expect(result.modelLabel).toBe(`whisper-${WHISPER_HASH}`);
    expect((result.transcriber as unknown as { modelPath: string }).modelPath).toBe(modelPath);
    expect((result.transcriber as unknown as { binaryPath: string }).binaryPath).toBe(binaryPath);
    expect(typeof result.transcriber.transcribe).toBe('function');

    const controller = new AbortController();
    controller.abort();
    await expect(result.transcriber.transcribe(request(controller.signal))).rejects.toMatchObject({
      code: 'E_CANCELLED',
    });
  });

  it('uses the pinned whisper-cli path when binaryPath is omitted', async () => {
    const result = await createEngineTranscriber(
      { engine: 'whisper', modelPath: SECRET_PATH },
      { fingerprint: async () => WHISPER_HASH },
    );
    const binaryPath = (result.transcriber as unknown as { binaryPath: string }).binaryPath;
    expect(binaryPath).toBe(resolveWhisperCppPath());
    expect(path.isAbsolute(binaryPath)).toBe(true);
  });

  it('maps a missing whisper model to E_BINARY_MISSING without leaking the path', async () => {
    const dir = await makeTempDir();
    const modelPath = path.join(dir, 'missing secret model नमस्ते.bin');
    const error = await errorOf(() => createEngineTranscriber({ engine: 'whisper', modelPath }));
    expect(error).toMatchObject({
      code: 'E_BINARY_MISSING',
      message: MISSING_MESSAGE,
      reason: MISSING_REASON,
    });
    expectNoLeak(error, [modelPath, 'missing secret', 'नमस्ते']);
  });

  it('cancels whisper label derivation before constructing the transcriber', async () => {
    const controller = new AbortController();
    let release!: (value: string) => void;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = createEngineTranscriber(
      { engine: 'whisper', modelPath: SECRET_PATH },
      {
        signal: controller.signal,
        fingerprint: () => {
          started();
          return new Promise<string>((resolve) => {
            release = resolve;
          });
        },
      },
    );
    await startedPromise;
    controller.abort();
    const error = await errorOf(() => pending);
    expect(error).toMatchObject({ code: 'E_CANCELLED', reason: 'cancelled' });
    release(WHISPER_HASH);
    await pending.catch(() => undefined);
  });

  it('creates an OpenAI-compatible transcriber with the derived label and exact options', async () => {
    const baseUrl = 'https://api.example.test/v1/';
    const apiKey = '  sk-secret-api-key  ';
    const result = await createEngineTranscriber({
      engine: 'openai',
      baseUrl,
      model: MODEL,
      apiKey,
    });
    expect(result.transcriber).toBeInstanceOf(OpenAiCompatibleTranscriber);
    expect(result.transcriber.id).toBe('openai-compatible');
    expect(result.modelLabel).toBe(deriveOpenAiModelLabel(baseUrl, MODEL));
    expect((result.transcriber as unknown as { baseUrl: string }).baseUrl).toBe(
      'https://api.example.test/v1',
    );
    expect((result.transcriber as unknown as { model: string }).model).toBe(MODEL);
    expect((result.transcriber as unknown as { apiKey: string | undefined }).apiKey).toBe(
      'sk-secret-api-key',
    );
    expect(typeof result.transcriber.transcribe).toBe('function');

    const controller = new AbortController();
    controller.abort();
    await expect(result.transcriber.transcribe(request(controller.signal))).rejects.toMatchObject({
      code: 'E_CANCELLED',
    });

    const withoutKey = await createEngineTranscriber({
      engine: 'openai',
      baseUrl,
      model: MODEL,
    });
    expect(
      (withoutKey.transcriber as unknown as { apiKey: string | undefined }).apiKey,
    ).toBeUndefined();
  });

  it('keeps the OpenAI label independent of the API key and trailing slash', async () => {
    const first = await createEngineTranscriber({
      engine: 'openai',
      baseUrl: 'https://api.example.test/v1',
      model: MODEL,
      apiKey: 'sk-first',
    });
    const second = await createEngineTranscriber({
      engine: 'openai',
      baseUrl: 'https://api.example.test/v1///',
      model: MODEL,
      apiKey: 'sk-second',
    });
    expect(second.modelLabel).toBe(first.modelLabel);
    expect(second.modelLabel).not.toContain('sk-first');
    expect(second.modelLabel).not.toContain('sk-second');
  });

  it('rejects invalid engine configurations with a fixed error and zero leakage', async () => {
    const cases: Array<[unknown, readonly string[]]> = [
      [undefined, []],
      [null, []],
      [[], []],
      ['whisper', []],
      [{}, []],
      [{ engine: 'other' }, ['other']],
      [{ engine: 'whisper' }, []],
      [{ engine: 'whisper', modelPath: '' }, []],
      [{ engine: 'whisper', modelPath: '   ' }, []],
      [{ engine: 'whisper', modelPath: 7 }, []],
      [{ engine: 'whisper', modelPath: SECRET_PATH, binaryPath: '   ' }, [SECRET_PATH]],
      [{ engine: 'whisper', modelPath: SECRET_PATH, binaryPath: 7 }, [SECRET_PATH]],
      [{ engine: 'openai', baseUrl: '', model: MODEL }, [MODEL]],
      [{ engine: 'openai', baseUrl: '   ', model: MODEL }, [MODEL]],
      [
        { engine: 'openai', baseUrl: 'file:///C:/private/model.bin', model: MODEL },
        ['file:///C:/private/model.bin', 'C:/private'],
      ],
      [
        { engine: 'openai', baseUrl: 'ftp://api.example.test/v1', model: MODEL },
        ['ftp://api.example.test/v1', 'api.example.test'],
      ],
      [{ engine: 'openai', baseUrl: 'not a url', model: MODEL }, ['not a url']],
      [
        { engine: 'openai', baseUrl: 'https://user:pass@api.example.test/v1', model: MODEL },
        ['user:pass', 'api.example.test'],
      ],
      [
        {
          engine: 'openai',
          baseUrl: 'https://api.example.test/v1?token=sk-secret',
          model: MODEL,
        },
        ['sk-secret', 'api.example.test'],
      ],
      [
        { engine: 'openai', baseUrl: 'https://api.example.test/v1#fragment', model: MODEL },
        ['fragment', 'api.example.test'],
      ],
      [{ engine: 'openai', baseUrl: 'https://api.example.test/v1', model: '' }, []],
      [{ engine: 'openai', baseUrl: 'https://api.example.test/v1', model: '   ' }, []],
      [{ engine: 'openai', baseUrl: 'https://api.example.test/v1', model: 7 }, []],
      [
        {
          engine: 'openai',
          baseUrl: 'https://api.example.test/v1',
          model: MODEL,
          apiKey: 7,
        },
        [SECRET_KEY],
      ],
    ];
    for (const [config, sentinels] of cases) {
      const error = await errorOf(() => createEngineTranscriber(config as never));
      expectInvalidConfig(error);
      expectNoLeak(error, sentinels);
    }
  });

  it('rejects invalid factory options with the fixed error', async () => {
    const invalidOptions: unknown[] = [null, [], 'options', { signal: {} }, { fingerprint: 'x' }];
    for (const options of invalidOptions) {
      const error = await errorOf(() =>
        createEngineTranscriber({ engine: 'whisper', modelPath: SECRET_PATH }, options as never),
      );
      expectInvalidConfig(error);
    }
    const valid = await createEngineTranscriber(
      { engine: 'whisper', modelPath: SECRET_PATH },
      { fingerprint: async () => WHISPER_HASH },
    );
    expect(valid.transcriber).toBeInstanceOf(WhisperCppTranscriber);
  });

  it('accepts both derived labels in transcriptParamsHash', async () => {
    const whisper = await deriveWhisperModelLabel(SECRET_PATH, {
      fingerprint: async () => WHISPER_HASH,
    });
    const openai = deriveOpenAiModelLabel('https://api.example.test/v1', MODEL);
    for (const modelLabel of [whisper, openai]) {
      expect(modelLabel).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
      const hash = transcriptParamsHash(FP, { transcriberId: 'test', modelLabel });
      expect(hash).toMatch(/^[a-f0-9]{64}$/);
    }
  });
});
