import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AveError, Id } from '@ave/schema';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MockTranscriber,
  assertTranscript,
  buildKillCommand,
  killTree,
  parseTranscript,
  resolveWhisperCppPath,
  runProcess,
  type MockTranscriberOptions,
  type ProcessOptions,
  type TranscribeOptions,
  type Transcript,
} from '../src/index';

const ULID = '01JH8Z3V6K9Q2M4N5P7R8S0T1W';
const ASSET = `ast_${ULID}`;
const ASSET2 = `ast_${ULID.slice(0, -1)}2`;
const TRANSCRIPT_ID = `trn_${ULID}`;
const NODE = process.execPath;
const LOOP = 'setInterval(() => {}, 1000)';
const dirs: string[] = [];

const tempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ave asr 测试-'));
  dirs.push(dir);
  return dir;
};
const aveError = async (action: () => unknown): Promise<AveError> => {
  try {
    await action();
  } catch (error) {
    if (error instanceof AveError) return error;
    throw error;
  }
  throw new Error('expected an AveError');
};
const word = (
  overrides: Partial<Transcript['words'][number]> = {},
): Transcript['words'][number] => ({
  id: 'w1',
  text: 'Hello',
  startUs: 0,
  endUs: 500_000,
  confidence: 0.9,
  speakerId: null,
  ...overrides,
});
const transcript = (overrides: Partial<Transcript> = {}): Transcript => ({
  id: TRANSCRIPT_ID,
  assetId: ASSET,
  language: 'en',
  engine: 'mock',
  paramsHash: 'hash',
  words: [word()],
  sentences: [{ id: 's001', firstWord: 0, lastWord: 0 }],
  ...overrides,
});
const request = (overrides: Partial<TranscribeOptions> = {}): TranscribeOptions => ({
  audioPath: path.join('audio', 'clip 音频.wav'),
  language: 'en',
  signal: new AbortController().signal,
  onProgress: () => {},
  assetId: ASSET,
  paramsHash: 'params hash',
  ...overrides,
});
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const waitDead = async (pid: number): Promise<boolean> => {
  for (let attempt = 0; attempt < 100 && isAlive(pid); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !isAlive(pid);
};

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('parseTranscript', () => {
  it('accepts a valid transcript', () => {
    const value = transcript({
      words: [word(), word({ id: 'w2', text: 'world', startUs: 500_000, endUs: 1_000_000 })],
      sentences: [{ id: 's001', firstWord: 0, lastWord: 1 }],
    });
    expect(parseTranscript(value)).toEqual(value);
    expect(() => assertTranscript(value)).not.toThrow();
  });

  it('rejects schema and invariant violations without leaking input', async () => {
    const secret = 'SECRET transcript text';
    const cases: unknown[] = [
      {},
      transcript({ id: 'bad id' }),
      transcript({ words: [word({ id: '' })] }),
      transcript({ words: [word(), word({ startUs: 500_000, endUs: 1_000_000 })] }),
      transcript({ words: [word({ startUs: 100, endUs: 100 })] }),
      transcript({
        words: [word({ endUs: 1_000 }), word({ id: 'w2', startUs: 999, endUs: 2_000 })],
      }),
      transcript({ words: [word({ startUs: -1 })] }),
      transcript({ words: [word({ endUs: Number.MAX_SAFE_INTEGER + 2 })] }),
      transcript({ words: [word({ confidence: 1.1 })] }),
      transcript({ words: [word({ confidence: Number.NaN })] }),
      transcript({ words: [word({ text: secret, startUs: 5, endUs: 5 })] }),
      transcript({
        sentences: [
          { id: 's001', firstWord: 0, lastWord: 0 },
          { id: 's001', firstWord: 0, lastWord: 0 },
        ],
      }),
      transcript({ sentences: [{ id: 's001', firstWord: 0, lastWord: 1 }] }),
      transcript({ sentences: [{ id: 's001', firstWord: 1, lastWord: 0 }] }),
      transcript({
        sentences: [
          { id: 's001', firstWord: 0, lastWord: 0 },
          { id: 's002', firstWord: 0, lastWord: 0 },
        ],
      }),
    ];
    for (const input of cases) {
      const error = await aveError(() => parseTranscript(input));
      expect(error).toMatchObject({ code: 'E_ASR_FAILED', reason: 'invalid transcript' });
      expect(error.message).toBe(
        'Transcription failed (provider/local). Try another provider or model.',
      );
      expect(`${error.message}${error.reason ?? ''}`).not.toContain(secret);
    }
  });
});

describe('MockTranscriber', () => {
  it('builds deterministic words and metadata from text', async () => {
    const progress: number[] = [];
    const result = await new MockTranscriber({
      text: '\uFEFFनमस्ते दोस्तों, hello-world! बात?',
    }).transcribe(request({ language: 'auto', onProgress: (value) => progress.push(value) }));
    expect(progress).toEqual([0, 1]);
    expect(result).toMatchObject({
      assetId: ASSET,
      engine: 'mock',
      language: 'en',
      paramsHash: 'params hash',
      sentences: [],
    });
    expect(Id.safeParse(result.id).success).toBe(true);
    expect(result.words).toEqual([
      {
        id: 'w000001',
        text: 'नमस्ते',
        startUs: 0,
        endUs: 500_000,
        confidence: null,
        speakerId: null,
      },
      {
        id: 'w000002',
        text: 'दोस्तों,',
        startUs: 500_000,
        endUs: 1_000_000,
        confidence: null,
        speakerId: null,
      },
      {
        id: 'w000003',
        text: 'hello-world!',
        startUs: 1_000_000,
        endUs: 1_500_000,
        confidence: null,
        speakerId: null,
      },
      {
        id: 'w000004',
        text: 'बात?',
        startUs: 1_500_000,
        endUs: 2_000_000,
        confidence: null,
        speakerId: null,
      },
    ]);
  });

  it('honours id, word duration, language and transcriptId', async () => {
    const mock = new MockTranscriber({
      text: 'One two',
      id: 'custom',
      wordDurationUs: 1_000,
      defaultLanguage: 'hi',
    });
    const fixed = await mock.transcribe(request({ language: 'fr', transcriptId: TRANSCRIPT_ID }));
    expect(fixed).toMatchObject({ id: TRANSCRIPT_ID, engine: 'custom', language: 'fr' });
    expect(fixed.words.map((value) => [value.startUs, value.endUs])).toEqual([
      [0, 1_000],
      [1_000, 2_000],
    ]);
    expect((await mock.transcribe(request({ language: 'auto' }))).language).toBe('hi');
  });

  it('accepts empty text and reads UTF-8 fixtures', async () => {
    expect((await new MockTranscriber({ text: ' \n\t' }).transcribe(request())).words).toEqual([]);
    const dir = await tempDir();
    const fixture = path.join(dir, 'clip 文本.txt');
    await writeFile(fixture, '\uFEFF  नमस्ते\r\nhello-world?  हाँ!  ', 'utf8');
    const result = await new MockTranscriber({ fixturePath: fixture }).transcribe(request());
    expect(result.words.map((value) => value.text)).toEqual(['नमस्ते', 'hello-world?', 'हाँ!']);
  });

  it('maps a missing fixture to a fixed E_INTERNAL without the path', async () => {
    const dir = await tempDir();
    const error = await aveError(() =>
      new MockTranscriber({ fixturePath: path.join(dir, 'missing secret 文件.txt') }).transcribe(
        request(),
      ),
    );
    expect(error).toMatchObject({ code: 'E_INTERNAL', reason: 'fixture unavailable' });
    expect(`${error.message}${error.reason ?? ''}`).not.toContain('missing secret');
  });

  it('returns a deep clone of a validated override and ignores request metadata', async () => {
    const override = transcript({ engine: 'fixture', language: 'hi' });
    const mock = new MockTranscriber({ transcript: override });
    const clone = await mock.transcribe(request({ assetId: ASSET2, paramsHash: 'other' }));
    expect(clone).toEqual(override);
    clone.words[0]!.text = 'mutated';
    clone.words.push(word({ id: 'w2', startUs: 500_000, endUs: 1_000_000 }));
    override.words[0]!.text = 'input mutated';
    const again = await mock.transcribe(request());
    expect(again).toEqual(transcript({ engine: 'fixture', language: 'hi' }));
    expect(again).not.toBe(clone);
  });

  it('rejects invalid configuration and overrides with fixed errors', async () => {
    const configs: MockTranscriberOptions[] = [
      {},
      { text: 'a', fixturePath: 'b' },
      { text: 'a', transcript: transcript() },
      { text: 'a', id: ' ' },
      { text: 'a', defaultLanguage: ' ' },
      { text: 'a', wordDurationUs: 0 },
      { text: 'a', wordDurationUs: 1.5 },
      { text: 7 as unknown as string },
    ];
    for (const config of configs) {
      expect(await aveError(() => new MockTranscriber(config))).toMatchObject({
        code: 'E_INTERNAL',
        reason: 'invalid mock options',
      });
    }
    const secret = 'SECRET override';
    const error = await aveError(
      () =>
        new MockTranscriber({
          transcript: transcript({ words: [word({ text: secret, startUs: 5, endUs: 5 })] }),
        }),
    );
    expect(error).toMatchObject({ code: 'E_ASR_FAILED', reason: 'invalid transcript' });
    expect(`${error.message}${error.reason ?? ''}`).not.toContain(secret);
  });

  it('rejects invalid requests and checks abort before and after progress 0', async () => {
    const mock = new MockTranscriber({ text: 'hi' });
    const bad = [
      { ...request(), audioPath: ' ' },
      { ...request(), language: ' ' },
      { ...request(), assetId: 'ast_bad' },
      { ...request(), paramsHash: '' },
      { ...request(), transcriptId: 'bad_...' },
      { ...request(), signal: undefined },
    ] as unknown as TranscribeOptions[];
    for (const options of bad) {
      const error = await aveError(() => mock.transcribe(options));
      expect(error).toMatchObject({ code: 'E_INTERNAL', reason: 'invalid transcribe options' });
      expect(`${error.message}${error.reason ?? ''}`).not.toContain('ast_bad');
    }
    const progress: number[] = [];
    const aborted = new AbortController();
    aborted.abort();
    expect(
      await aveError(() =>
        mock.transcribe(
          request({ signal: aborted.signal, onProgress: (value) => progress.push(value) }),
        ),
      ),
    ).toMatchObject({ code: 'E_CANCELLED' });
    expect(progress).toEqual([]);
    const during = new AbortController();
    const error = await aveError(() =>
      mock.transcribe(
        request({
          signal: during.signal,
          onProgress: (value) => {
            if (value === 0) during.abort();
          },
        }),
      ),
    );
    expect(error.code).toBe('E_CANCELLED');
  });
});

describe('resolveWhisperCppPath', () => {
  it('resolves pinned Windows and Linux layouts', () => {
    const root = path.join('ave repo', '源 root');
    const expected = (os: string, arch: string, exe: string): string =>
      path.join(root, 'resources', 'bin', `${os}-${arch}`, 'whisper.cpp', 'Release', exe);
    expect(resolveWhisperCppPath({ repositoryRoot: root, platform: 'win32', arch: 'x64' })).toBe(
      expected('windows', 'x64', 'whisper-cli.exe'),
    );
    expect(resolveWhisperCppPath({ repositoryRoot: root, platform: 'linux', arch: 'arm64' })).toBe(
      expected('linux', 'arm64', 'whisper-cli'),
    );
    const defaults = resolveWhisperCppPath();
    expect(path.isAbsolute(defaults)).toBe(true);
    expect(defaults).toContain(path.join('resources', 'bin'));
    expect(defaults).toMatch(/whisper-cli(\.exe)?$/);
  });
});

describe('process', () => {
  it('builds kill plans and forwards argv and line callbacks', async () => {
    const plan = buildKillCommand(4242, { platform: 'win32' });
    expect(plan).toEqual({
      kind: 'taskkill',
      command: path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
      args: ['/PID', '4242', '/T', '/F'],
    });
    expect(buildKillCommand(99, { platform: 'linux' })).toEqual({
      kind: 'group-signal',
      pid: -99,
      signal: 'SIGKILL',
    });
    const stdout: string[] = [];
    const stderr: string[] = [];
    const script =
      "process.stdout.write(process.argv.slice(1).join('|')+'\\r\\npar');setTimeout(()=>{process.stdout.write('tial\\nlast');process.stderr.write('e1\\r\\ne2');},20);";
    const result = await runProcess(NODE, ['-e', script, '--', 'a b', '源'], {
      onStdoutLine: (line) => stdout.push(line),
      onStderrLine: (line) => stderr.push(line),
    });
    expect(result).toEqual({ exitCode: 0, signal: null });
    expect(stdout).toEqual(['a b|源', 'partial', 'last']);
    expect(stderr).toEqual(['e1', 'e2']);
  });

  it('rejects pre-aborted and missing binaries without spawning', async () => {
    let spawned = false;
    const missing = path.join(tmpdir(), 'ave missing 文件.exe');
    expect(
      await aveError(() =>
        runProcess(missing, [], {
          signal: AbortSignal.abort(),
          onSpawn: () => {
            spawned = true;
          },
        }),
      ),
    ).toMatchObject({ code: 'E_CANCELLED' });
    expect(spawned).toBe(false);
    const error = await aveError(() => runProcess(missing, []));
    expect(error).toMatchObject({ code: 'E_BINARY_MISSING' });
    expect(`${error.message}${error.reason ?? ''}`).not.toContain('missing 文件');
  });

  it('kills parent and grandchild on abort', async () => {
    const controller = new AbortController();
    let parent: number | undefined;
    let grandchild: number | undefined;
    const script = `const {spawn}=require('node:child_process');const child=spawn(process.execPath,['-e',${JSON.stringify(LOOP)}],{stdio:'ignore'});console.log('grandchild='+child.pid);console.log('ready');process.on('SIGTERM',()=>{});${LOOP};`;
    const running = runProcess(NODE, ['-e', script], {
      signal: controller.signal,
      onSpawn: (pid) => (parent = pid),
      onStdoutLine: (line) => {
        const match = /^grandchild=(\d+)$/.exec(line);
        if (match?.[1] !== undefined) grandchild = Number(match[1]);
        if (line === 'ready') controller.abort();
      },
    });
    try {
      expect(await aveError(() => running)).toMatchObject({ code: 'E_CANCELLED' });
      expect(parent).toBeTypeOf('number');
      expect(grandchild).toBeTypeOf('number');
      expect(await waitDead(parent ?? 0)).toBe(true);
      expect(await waitDead(grandchild ?? 0)).toBe(true);
    } finally {
      if (parent !== undefined) await killTree(parent);
      if (grandchild !== undefined) await killTree(grandchild);
    }
  }, 20_000);

  it('contains throwing line callbacks and lets abort win', async () => {
    for (const stream of ['stdout', 'stderr'] as const) {
      let pid: number | undefined;
      const failure = new Error(`${stream} callback failed`);
      const script = `process.${stream}.write('line\\n');process.on('SIGTERM',()=>{});${LOOP};`;
      const options: ProcessOptions = { onSpawn: (value) => (pid = value) };
      if (stream === 'stdout')
        options.onStdoutLine = () => {
          throw failure;
        };
      else
        options.onStderrLine = () => {
          throw failure;
        };
      try {
        await expect(runProcess(NODE, ['-e', script], options)).rejects.toBe(failure);
        expect(pid).toBeTypeOf('number');
        expect(await waitDead(pid ?? 0)).toBe(true);
      } finally {
        if (pid !== undefined) await killTree(pid);
      }
    }
    const controller = new AbortController();
    let pid: number | undefined;
    const script = `process.stdout.write('line\\n');process.on('SIGTERM',()=>{});${LOOP};`;
    try {
      expect(
        await aveError(() =>
          runProcess(NODE, ['-e', script], {
            signal: controller.signal,
            onSpawn: (value) => (pid = value),
            onStdoutLine: () => {
              controller.abort();
              throw new Error('callback');
            },
          }),
        ),
      ).toMatchObject({ code: 'E_CANCELLED' });
      expect(await waitDead(pid ?? 0)).toBe(true);
    } finally {
      if (pid !== undefined) await killTree(pid);
    }
  }, 30_000);
});
