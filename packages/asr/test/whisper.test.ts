import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AveError, Id } from '@ave/schema';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WhisperCppTranscriber,
  buildWhisperArgs,
  parseTranscript,
  parseWhisperJson,
  parseWhisperProgressLine,
  resolveWhisperCppPath,
  type ParseWhisperJsonOptions,
  type TranscribeOptions,
  type Transcript,
  type WhisperCppTranscriberOptions,
} from '../src/index';
import type { ProcessOptions, ProcessResult } from '../src/process';

const ULID = '01JH8Z3V6K9Q2M4N5P7R8S0T1W';
const ASSET = `ast_${ULID}`;
const TRANSCRIPT_ID = `trn_${ULID}`;
const NODE = process.execPath;
const LOOP = 'setInterval(() => {}, 1000)';
const MESSAGE = 'Transcription failed (provider/local). Try another provider or model.';
const SAMPLE = JSON.parse(
  readFileSync(new URL('./data/whisper-sample.json', import.meta.url), 'utf8'),
) as unknown;

const aveError = async (action: () => unknown): Promise<AveError> => {
  try {
    await action();
  } catch (error) {
    if (error instanceof AveError) return error;
    throw error;
  }
  throw new Error('expected an AveError');
};

const token = (
  text: string,
  from = 0,
  to = 1000,
  p?: number,
): { text: string; offsets: { from: number; to: number }; p?: number } => ({
  text,
  offsets: { from, to },
  ...(p === undefined ? {} : { p }),
});

const whisperJson = (segments: unknown[][], language?: string): unknown => ({
  systeminfo: 'ignored',
  model: { type: 'small' },
  params: { model: 'ignored', language: 'en' },
  ...(language === undefined ? { result: {} } : { result: { language } }),
  transcription: segments.map((tokens) => ({ timestamps: {}, offsets: {}, tokens })),
});

const parseOptions = (
  overrides: Partial<ParseWhisperJsonOptions> = {},
): ParseWhisperJsonOptions => ({
  assetId: ASSET,
  paramsHash: 'params hash',
  requestedLanguage: 'auto',
  ...overrides,
});

const parseSample = (): Transcript =>
  parseWhisperJson(SAMPLE, parseOptions({ requestedLanguage: 'en', engine: 'whisper.cpp' }));

describe('parseWhisperJson on the saved real sample', () => {
  it('merges tokens, repairs zero durations and returns a valid transcript', () => {
    const transcript = parseSample();
    expect(parseTranscript(transcript)).toEqual(transcript);
    expect(transcript).toMatchObject({
      assetId: ASSET,
      language: 'en',
      engine: 'whisper.cpp',
      paramsHash: 'params hash',
      sentences: [],
    });
    expect(Id.safeParse(transcript.id).success).toBe(true);
    const texts = transcript.words.map((word) => word.text);
    expect(texts).toContain("Here's");
    expect(texts).toContain("Wikipedia's");
    expect(texts).toContain('voice.');
    expect(texts.some((text) => text.includes('[_'))).toBe(false);
    expect(transcript.words.find((word) => word.text === 'voice.')?.endUs).toBe(9_920_000);
    expect(transcript.words.find((word) => word.text === 'the...')?.endUs).toBe(29_960_000);
    expect(
      transcript.words.find((word) => word.text === 'of' && word.startUs === 12_000_000),
    ).toMatchObject({ startUs: 12_000_000, endUs: 12_000_001 });
    expect(
      transcript.words.find((word) => word.text === 'it' && word.startUs === 26_480_000),
    ).toMatchObject({ startUs: 26_480_000, endUs: 26_480_001 });
    expect(transcript.words.find((word) => word.text === 'say?')).toMatchObject({
      startUs: 26_480_001,
      endUs: 27_190_000,
    });
    expect(transcript.words[0]).toMatchObject({
      id: 'w000001',
      text: "Here's",
      speakerId: null,
    });
    expect(transcript.words[0]!.confidence).toBeCloseTo((0.921401 + 0.862393) / 2, 6);
    expect(transcript.words.every((word) => word.endUs > word.startUs)).toBe(true);
    for (let index = 1; index < transcript.words.length; index += 1) {
      expect(transcript.words[index]!.startUs).toBeGreaterThanOrEqual(
        transcript.words[index - 1]!.endUs,
      );
    }
  });

  it('merges Devanagari and Hinglish subwords without Unicode normalization', async () => {
    const transcript = parseWhisperJson(
      whisperJson(
        [
          [
            token(' [_BEG_]', 0, 0, 0.1),
            token(' नमस्ते', 10, 500, 0.9),
            token('ों', 500, 700, 0.8),
            token(' दोस्तों', 700, 1200),
            token(',', 1200, 1250, 0.7),
            token(' hello', 1300, 1600, 1),
            token('-', 1600, 1620, 0),
            token('world', 1620, 1900, 0.5),
            token(' क्या', 2000, 2300, 0.6),
            token(' है', 2300, 2500, 0.4),
            token('?', 2500, 2550, 0.2),
          ],
        ],
        'hi',
      ),
      parseOptions({ requestedLanguage: 'en' }),
    );
    expect(transcript.language).toBe('hi');
    expect(
      transcript.words.map((word) => [
        word.id,
        word.text,
        word.startUs,
        word.endUs,
        word.speakerId,
      ]),
    ).toEqual([
      ['w000001', 'नमस्तेों', 10_000, 700_000, null],
      ['w000002', 'दोस्तों,', 700_000, 1_250_000, null],
      ['w000003', 'hello-world', 1_300_000, 1_900_000, null],
      ['w000004', 'क्या', 2_000_000, 2_300_000, null],
      ['w000005', 'है?', 2_300_000, 2_550_000, null],
    ]);
    expect(transcript.words[0]!.confidence).toBeCloseTo(0.85, 10);
    expect(transcript.words[1]!.confidence).toBeNull();
    expect(transcript.words[2]!.confidence).toBeCloseTo(0.5, 10);
    expect(transcript.words[3]!.confidence).toBeCloseTo(0.6, 10);
    expect(transcript.words[4]!.confidence).toBeCloseTo(0.3, 10);
    expect(parseTranscript(transcript)).toEqual(transcript);
  });
});

describe('parseWhisperJson merge rules', () => {
  it('skips special and whitespace-only tokens without contributing text or times', () => {
    const transcript = parseWhisperJson(
      whisperJson(
        [
          [
            token(' Hi', 100, 200, 0.9),
            token(' [_TT_42] ', 200, 9000, 0.1),
            token("'s", 200, 300, 0.7),
            token('[_EOT_]', 300, 10_000, 1),
            token('   ', 0, 20_000, 0.5),
            token('', 0, 30_000, 0.5),
          ],
        ],
        'en',
      ),
      parseOptions({ requestedLanguage: 'en' }),
    );
    expect(transcript.words).toHaveLength(1);
    expect(transcript.words[0]).toMatchObject({
      text: "Hi's",
      startUs: 100_000,
      endUs: 300_000,
      confidence: 0.8,
    });
  });

  it('resets accumulation at segment boundaries and repairs zero durations', () => {
    const transcript = parseWhisperJson(
      whisperJson(
        [
          [token(' one', 0, 1000, 0.5)],
          [],
          [token('two', 2000, 2500, 0.5)],
          [
            token(' a', 3000, 3000, 0.5),
            token(' b', 2500, 2600, 0.5),
            token(' c', 4000, 3500, 0.5),
          ],
        ],
        'en',
      ),
      parseOptions({ requestedLanguage: 'en' }),
    );
    expect(transcript.words).toEqual([
      {
        id: 'w000001',
        text: 'one',
        startUs: 0,
        endUs: 1_000_000,
        confidence: 0.5,
        speakerId: null,
      },
      {
        id: 'w000002',
        text: 'two',
        startUs: 2_000_000,
        endUs: 2_500_000,
        confidence: 0.5,
        speakerId: null,
      },
      {
        id: 'w000003',
        text: 'a',
        startUs: 3_000_000,
        endUs: 3_000_001,
        confidence: 0.5,
        speakerId: null,
      },
      {
        id: 'w000004',
        text: 'b',
        startUs: 3_000_001,
        endUs: 3_000_002,
        confidence: 0.5,
        speakerId: null,
      },
      {
        id: 'w000005',
        text: 'c',
        startUs: 4_000_000,
        endUs: 4_000_001,
        confidence: 0.5,
        speakerId: null,
      },
    ]);
  });

  it('appends tokens without leading whitespace and drops empty words after trim', () => {
    const transcript = parseWhisperJson(
      whisperJson(
        [
          [
            token(' One', 0, 100, 0.5),
            token('   ', 100, 5000, 0.1),
            token('two', 120, 300, 0.5),
            token('   \t', 300, 6000, 0.2),
          ],
        ],
        'en',
      ),
      parseOptions({ requestedLanguage: 'en' }),
    );
    expect(transcript.words).toEqual([
      {
        id: 'w000001',
        text: 'Onetwo',
        startUs: 0,
        endUs: 300_000,
        confidence: 0.5,
        speakerId: null,
      },
    ]);
  });

  it('accepts an empty transcription and drops special-token-only segments', async () => {
    for (const input of [
      whisperJson([], 'en'),
      { transcription: [], result: { language: 'en' } },
      whisperJson([[token('', 0, 10), token('  ', 0, 10), token(' [_BEG_] ', 0, 10)]], 'en'),
    ]) {
      const transcript = parseWhisperJson(input, parseOptions({ requestedLanguage: 'en' }));
      expect(transcript.words).toEqual([]);
      expect(transcript.sentences).toEqual([]);
      expect(parseTranscript(transcript)).toEqual(transcript);
    }
  });
});

describe('parseWhisperJson language resolution', () => {
  it('prefers result.language and falls back to a fixed requested language', () => {
    expect(
      parseWhisperJson(
        whisperJson([[token(' Hi')]], 'fr'),
        parseOptions({ requestedLanguage: 'en' }),
      ).language,
    ).toBe('fr');
    expect(
      parseWhisperJson(whisperJson([[token(' Hi')]], ''), parseOptions({ requestedLanguage: 'en' }))
        .language,
    ).toBe('en');
    expect(
      parseWhisperJson(
        whisperJson([[token(' Hi')]], '  '),
        parseOptions({ requestedLanguage: 'hi' }),
      ).language,
    ).toBe('hi');
    expect(
      parseWhisperJson(
        { transcription: [{ tokens: [token(' Hi')] }] },
        parseOptions({ requestedLanguage: 'en' }),
      ).language,
    ).toBe('en');
  });

  it('fails auto when result.language is missing and never leaks raw input', async () => {
    const secret = 'SECRET language 秘密';
    for (const input of [
      whisperJson([[token(secret)]], ''),
      whisperJson([[token(secret)]]),
      { transcription: [{ tokens: [token(secret)] }] },
    ]) {
      const error = await aveError(() => parseWhisperJson(input, parseOptions()));
      expect(error).toMatchObject({ code: 'E_ASR_FAILED', reason: 'invalid whisper json' });
      expect(error.message).toBe(MESSAGE);
      expect(`${error.message}${error.reason ?? ''}`).not.toContain(secret);
    }
  });
});

describe('parseWhisperJson validation', () => {
  it('rejects invalid JSON shapes with a fixed E_ASR_FAILED and zero raw leakage', async () => {
    const secret = 'SECRET token 秘密';
    const invalid: unknown[] = [
      null,
      'not json',
      {},
      { transcription: {} },
      { transcription: [{}] },
      { transcription: [{ tokens: {} }] },
      { transcription: [{ tokens: [{ text: secret }] }] },
      { transcription: [{ tokens: [{ text: secret, offsets: { from: 0 } }] }] },
      { transcription: [{ tokens: [{ text: secret, offsets: { from: -1, to: 1 } }] }] },
      { transcription: [{ tokens: [{ text: secret, offsets: { from: 1.5, to: 2 } }] }] },
      { transcription: [{ tokens: [{ text: secret, offsets: { from: 0, to: 1.5 } }] }] },
      {
        transcription: [
          { tokens: [{ text: secret, offsets: { from: Number.MAX_SAFE_INTEGER, to: 1 } }] },
        ],
      },
      { transcription: [{ tokens: [{ text: secret, offsets: { from: 0, to: 1 }, p: -0.1 }] }] },
      { transcription: [{ tokens: [{ text: secret, offsets: { from: 0, to: 1 }, p: 1.1 }] }] },
      {
        transcription: [{ tokens: [{ text: secret, offsets: { from: 0, to: 1 }, p: Number.NaN }] }],
      },
      { transcription: [{ tokens: [{ text: secret, offsets: { from: 0, to: 1 }, p: Infinity }] }] },
      { transcription: [{ tokens: [{ text: secret, offsets: { from: 0, to: 1 }, p: '0.5' }] }] },
      { result: { language: 5 }, transcription: [{ tokens: [token(secret)] }] },
      { result: null, transcription: [{ tokens: [token(secret)] }] },
      { result: { language: 'en' }, transcription: 'nope' },
    ];
    for (const input of invalid) {
      const error = await aveError(() =>
        parseWhisperJson(input, parseOptions({ requestedLanguage: 'en' })),
      );
      expect(error).toMatchObject({ code: 'E_ASR_FAILED', reason: 'invalid whisper json' });
      expect(error.message).toBe(MESSAGE);
      expect(`${error.message}${error.reason ?? ''}`).not.toContain(secret);
    }
  });

  it('rejects timestamps that overflow safe integer microseconds', async () => {
    const error = await aveError(() =>
      parseWhisperJson(
        whisperJson([[token(' x', Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 0.5)]], 'en'),
        parseOptions({ requestedLanguage: 'en' }),
      ),
    );
    expect(error).toMatchObject({ code: 'E_ASR_FAILED', reason: 'invalid whisper json' });
  });

  it('uses request metadata and transcriptId', () => {
    const transcript = parseWhisperJson(
      whisperJson([[token(' Hi', 0, 500, 0.25)]], 'en'),
      parseOptions({ transcriptId: TRANSCRIPT_ID, engine: 'custom-engine' }),
    );
    expect(transcript).toMatchObject({
      id: TRANSCRIPT_ID,
      assetId: ASSET,
      paramsHash: 'params hash',
      language: 'en',
      engine: 'custom-engine',
      sentences: [],
    });
    expect(transcript.words[0]).toEqual({
      id: 'w000001',
      text: 'Hi',
      startUs: 0,
      endUs: 500_000,
      confidence: 0.25,
      speakerId: null,
    });
  });
});

describe('buildWhisperArgs', () => {
  it('builds the exact verified argv with spaces and non-ASCII paths', () => {
    expect(
      buildWhisperArgs({
        modelPath: path.join('models', 'ggml small 模型.bin'),
        audioPath: path.join('audio', 'clip 音频.wav'),
        language: 'auto',
        outputBase: path.join('out', 'transcript 转写'),
      }),
    ).toEqual([
      '-m',
      path.join('models', 'ggml small 模型.bin'),
      '-f',
      path.join('audio', 'clip 音频.wav'),
      '-l',
      'auto',
      '-ojf',
      '-of',
      path.join('out', 'transcript 转写'),
      '-pp',
    ]);
  });
});

describe('parseWhisperProgressLine', () => {
  it('parses bare and dotted progress lines and rejects invalid values', () => {
    const cases: [string, number | null][] = [
      ['whisper_print_progress_callback: progress = 0%', 0],
      ['whisper_print_progress_callback: progress = 82%', 0.82],
      ['whisper_print_progress_callback: progress = 100%', 1],
      ['whisper_print_progress_callback.123: progress = 50%', 0.5],
      ['whisper_print_progress_callback.thread-1: progress = 7%', 0.07],
      ['prefix whisper_print_progress_callback: progress = 42% suffix', 0.42],
      ['whisper_print_progress_callback: progress = 101%', null],
      ['whisper_print_progress_callback: progress = 1000%', null],
      ['whisper_print_progress_callback: progress = 1.5%', null],
      ['whisper_print_progress_callback: progress = -1%', null],
      ['whisper_print_progress_callback: progress=200%', null],
      ['whisper: progress = 50%', null],
      ['whisper_print_progress_callback: progress = 50', null],
      ['', null],
    ];
    for (const [line, expected] of cases) {
      expect(parseWhisperProgressLine(line), line).toBe(expected);
    }
  });
});

const fake = vi.hoisted(() => ({
  script: undefined as string | undefined,
  error: undefined as unknown,
  calls: [] as { command: string; args: string[] }[],
  outputBases: [] as string[],
  pids: [] as number[],
  spawnObserver: undefined as (() => void) | undefined,
}));
vi.mock('../src/process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/process')>();
  return {
    ...actual,
    runProcess: (
      command: string,
      args: readonly string[],
      options: ProcessOptions = {},
    ): Promise<ProcessResult> => {
      if (fake.error !== undefined) return Promise.reject(fake.error);
      if (fake.script === undefined) return actual.runProcess(command, args, options);
      fake.calls.push({ command, args: [...args] });
      const outputBase = args[args.indexOf('-of') + 1];
      if (outputBase !== undefined) fake.outputBases.push(outputBase);
      return actual.runProcess(process.execPath, ['-e', fake.script, '--', ...args], {
        ...options,
        onSpawn: (pid) => {
          fake.pids.push(pid);
          fake.spawnObserver?.();
          options.onSpawn?.(pid);
        },
      });
    },
  };
});

const dirs: string[] = [];
const tempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ave whisper 测试-'));
  dirs.push(dir);
  return dir;
};
const asciiTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ave whisper live-'));
  dirs.push(dir);
  return dir;
};
const writeFixture = async (dir: string, name: string, contents: string): Promise<string> => {
  const file = path.join(dir, name);
  await writeFile(file, contents);
  return file;
};
const request = (overrides: Partial<TranscribeOptions> = {}): TranscribeOptions => ({
  audioPath: path.join('audio', 'clip 音频.wav'),
  language: 'en',
  signal: new AbortController().signal,
  onProgress: () => {},
  assetId: ASSET,
  paramsHash: 'params hash',
  transcriptId: TRANSCRIPT_ID,
  ...overrides,
});
const whisperScript = (payload: unknown, lines: string[] = [], after = ''): string => {
  const writes = lines
    .map((line) => `process.stderr.write(${JSON.stringify(`${line}\n`)});`)
    .join('');
  return `const fs=require('node:fs');const args=process.argv.slice(1);const out=args[args.indexOf('-of')+1];${writes}fs.writeFileSync(out+'.json',${JSON.stringify(JSON.stringify(payload))});${after}`;
};
const progressOnlyScript = (lines: string[] = []): string => {
  const writes = lines
    .map((line) => `process.stderr.write(${JSON.stringify(`${line}\n`)});`)
    .join('');
  return `const args=process.argv.slice(1);const out=args[args.indexOf('-of')+1];${writes}`;
};
const rawOutputScript = (raw: string, lines: string[] = [], after = ''): string => {
  const writes = lines
    .map((line) => `process.stderr.write(${JSON.stringify(`${line}\n`)});`)
    .join('');
  return `const fs=require('node:fs');const args=process.argv.slice(1);const out=args[args.indexOf('-of')+1];${writes}fs.writeFileSync(out+'.json',${JSON.stringify(raw)});${after}`;
};
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const waitForDead = async (pid: number, timeoutMs = 5_000): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isAlive(pid)) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !isAlive(pid);
};
const whisperTempDirs = (): Set<string> =>
  new Set(
    readdirSync(tmpdir())
      .filter((name) => name.startsWith('ave-whisper-'))
      .map((name) => path.join(tmpdir(), name)),
  );
const resetFake = (): void => {
  fake.script = undefined;
  fake.error = undefined;
  fake.calls.length = 0;
  fake.outputBases.length = 0;
  fake.pids.length = 0;
  fake.spawnObserver = undefined;
};
let whisperDirsBefore = new Set<string>();

beforeEach(() => {
  whisperDirsBefore = whisperTempDirs();
});
afterEach(async () => {
  resetFake();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  for (const dir of whisperTempDirs()) {
    if (!whisperDirsBefore.has(dir)) await rm(dir, { recursive: true, force: true });
  }
});

describe('WhisperCppTranscriber without a real binary', () => {
  it('runs the verified argv, parses -ojf JSON, reports progress and cleans up', async () => {
    const dir = await tempDir();
    const audioPath = await writeFixture(dir, 'audio 音频.wav', 'RIFF');
    const modelPath = await writeFixture(dir, 'model 模型.bin', 'model');
    const payload = {
      result: { language: 'en' },
      transcription: [
        {
          tokens: [token(' Hello', 0, 400, 0.9), token(' world', 500, 900, 0.7)],
        },
      ],
    };
    fake.script = whisperScript(payload, [
      'whisper_print_progress_callback: progress = 0%',
      'whisper_print_progress_callback: progress = 0%',
      'whisper_print_progress_callback.thread: progress = 25%',
      'whisper_print_progress_callback: progress = 10%',
      'whisper_print_progress_callback: progress = 100%',
      'whisper_print_progress_callback: progress = 50%',
    ]);
    const progress: number[] = [];
    let progressAtSpawn: number[] = [];
    fake.spawnObserver = () => {
      progressAtSpawn = [...progress];
    };
    const transcript = await new WhisperCppTranscriber({
      modelPath,
      binaryPath: NODE,
      id: 'custom',
    }).transcribe(request({ audioPath, onProgress: (value) => progress.push(value) }));

    expect(progressAtSpawn).toEqual([0]);
    expect(progress).toEqual([0, 0.25, 0.99, 1]);
    expect(parseTranscript(transcript)).toEqual(transcript);
    expect(transcript).toMatchObject({
      assetId: ASSET,
      language: 'en',
      engine: 'custom',
      paramsHash: 'params hash',
      sentences: [],
    });
    expect(transcript.words).toEqual([
      {
        id: 'w000001',
        text: 'Hello',
        startUs: 0,
        endUs: 400_000,
        confidence: 0.9,
        speakerId: null,
      },
      {
        id: 'w000002',
        text: 'world',
        startUs: 500_000,
        endUs: 900_000,
        confidence: 0.7,
        speakerId: null,
      },
    ]);
    const outputBase = fake.outputBases[0]!;
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.command).toBe(NODE);
    expect(fake.calls[0]!.args).toEqual(
      buildWhisperArgs({ modelPath, audioPath, language: 'en', outputBase }),
    );
    expect(path.basename(outputBase)).toBe('transcript');
    expect(path.dirname(outputBase).startsWith(path.join(tmpdir(), 'ave-whisper-'))).toBe(true);
    expect(existsSync(path.dirname(outputBase))).toBe(false);
  });

  it('maps a non-zero exit to E_ASR_FAILED without leaking stderr, paths or JSON', async () => {
    const dir = await tempDir();
    const audioPath = await writeFixture(dir, 'audio SECRET 音频.wav', 'RIFF');
    const modelPath = await writeFixture(dir, 'model SECRET 模型.bin', 'model');
    fake.script = whisperScript(
      {
        result: { language: 'en' },
        transcription: [{ tokens: [token('SECRET transcript', 0, 1)] }],
      },
      ['SECRET stderr 秘密'],
      'process.exit(7);',
    );
    const progress: number[] = [];
    const error = await aveError(() =>
      new WhisperCppTranscriber({ modelPath, binaryPath: NODE }).transcribe(
        request({ audioPath, onProgress: (value) => progress.push(value) }),
      ),
    );
    expect(error).toMatchObject({ code: 'E_ASR_FAILED', reason: 'whisper exit 7' });
    expect(error.message).toBe(MESSAGE);
    expect(progress).toEqual([0]);
    const outputBase = fake.outputBases[0]!;
    for (const value of [error.message, error.reason ?? '']) {
      expect(value).not.toContain('SECRET');
      expect(value).not.toContain(audioPath);
      expect(value).not.toContain(modelPath);
      expect(value).not.toContain(outputBase);
    }
    expect(existsSync(path.dirname(outputBase))).toBe(false);
  });

  it('maps missing, corrupt and schema-invalid output to fixed E_ASR_FAILED errors', async () => {
    const dir = await tempDir();
    const audioPath = await writeFixture(dir, 'audio.wav', 'RIFF');
    const modelPath = await writeFixture(dir, 'model.bin', 'model');
    const transcriber = new WhisperCppTranscriber({ modelPath, binaryPath: NODE });

    fake.script = progressOnlyScript(['whisper_print_progress_callback: progress = 50%']);
    let error = await aveError(() => transcriber.transcribe(request({ audioPath })));
    expect(error).toMatchObject({ code: 'E_ASR_FAILED', reason: 'missing whisper output' });
    expect(error.message).toBe(MESSAGE);
    expect(existsSync(path.dirname(fake.outputBases[0]!))).toBe(false);

    resetFake();
    fake.script = rawOutputScript('{not json SECRET 秘密');
    error = await aveError(() => transcriber.transcribe(request({ audioPath })));
    expect(error).toMatchObject({ code: 'E_ASR_FAILED', reason: 'invalid whisper json' });
    expect(`${error.message}${error.reason ?? ''}`).not.toContain('SECRET');
    expect(existsSync(path.dirname(fake.outputBases[0]!))).toBe(false);

    resetFake();
    fake.script = whisperScript({
      result: { language: 'en' },
      transcription: [{ tokens: [{ text: 'SECRET', offsets: { from: -1, to: 1 } }] }],
    });
    error = await aveError(() => transcriber.transcribe(request({ audioPath })));
    expect(error).toMatchObject({ code: 'E_ASR_FAILED', reason: 'invalid whisper json' });
    expect(`${error.message}${error.reason ?? ''}`).not.toContain('SECRET');
    expect(existsSync(path.dirname(fake.outputBases[0]!))).toBe(false);
  });

  it('checks abort before any file access or spawn', async () => {
    const controller = new AbortController();
    controller.abort();
    const progress: number[] = [];
    const error = await aveError(() =>
      new WhisperCppTranscriber({
        modelPath: path.join('missing', 'model.bin'),
        binaryPath: path.join('missing', 'whisper-cli.exe'),
      }).transcribe(
        request({
          audioPath: path.join('missing', 'audio.wav'),
          signal: controller.signal,
          onProgress: (value) => progress.push(value),
        }),
      ),
    );
    expect(error.code).toBe('E_CANCELLED');
    expect(progress).toEqual([]);
    expect(fake.calls).toHaveLength(0);
  });

  it('kills a running whisper process on abort and cleans up the temp dir', async () => {
    const dir = await tempDir();
    const audioPath = await writeFixture(dir, 'audio.wav', 'RIFF');
    const modelPath = await writeFixture(dir, 'model.bin', 'model');
    const controller = new AbortController();
    fake.script = whisperScript(
      { result: { language: 'en' }, transcription: [{ tokens: [token(' Hi', 0, 100)] }] },
      ['whisper_print_progress_callback: progress = 25%'],
      LOOP,
    );
    const progress: number[] = [];
    const error = await aveError(() =>
      new WhisperCppTranscriber({ modelPath, binaryPath: NODE }).transcribe(
        request({
          audioPath,
          signal: controller.signal,
          onProgress: (value) => {
            progress.push(value);
            if (value >= 0.25) controller.abort();
          },
        }),
      ),
    );
    expect(error.code).toBe('E_CANCELLED');
    expect(progress).toEqual([0, 0.25]);
    expect(fake.pids).toHaveLength(1);
    expect(await waitForDead(fake.pids[0]!)).toBe(true);
    expect(existsSync(path.dirname(fake.outputBases[0]!))).toBe(false);
  }, 20_000);

  it('runs the preflight in order and maps a raw spawn error', async () => {
    const dir = await tempDir();
    const audioPath = await writeFixture(dir, 'audio 音频.wav', 'RIFF');
    const modelPath = await writeFixture(dir, 'model 模型.bin', 'model');
    const missing = path.join(dir, 'missing SECRET 文件.bin');
    const progress: number[] = [];
    const onProgress = (value: number): void => {
      progress.push(value);
    };

    let error = await aveError(() =>
      new WhisperCppTranscriber({ modelPath, binaryPath: NODE }).transcribe(
        request({ audioPath: missing, onProgress }),
      ),
    );
    expect(error).toMatchObject({ code: 'E_MEDIA_MISSING', reason: 'audio file missing' });

    error = await aveError(() =>
      new WhisperCppTranscriber({ modelPath: missing, binaryPath: NODE }).transcribe(
        request({ audioPath, onProgress }),
      ),
    );
    expect(error).toMatchObject({ code: 'E_BINARY_MISSING', reason: 'model not found' });

    error = await aveError(() =>
      new WhisperCppTranscriber({ modelPath, binaryPath: missing }).transcribe(
        request({ audioPath, onProgress }),
      ),
    );
    expect(error).toMatchObject({ code: 'E_BINARY_MISSING', reason: 'whisper-cli not found' });

    expect(progress).toEqual([]);
    expect(fake.calls).toHaveLength(0);
    for (const value of [error.message, error.reason ?? '']) {
      expect(value).not.toContain('missing SECRET');
    }

    for (const code of ['ENOENT', 'EACCES']) {
      const before = whisperTempDirs();
      fake.error = Object.assign(new Error(`SECRET ${audioPath}`), { code });
      error = await aveError(() =>
        new WhisperCppTranscriber({ modelPath, binaryPath: NODE }).transcribe(
          request({ audioPath }),
        ),
      );
      expect(error).toMatchObject({ code: 'E_BINARY_MISSING' });
      expect(`${error.message}${error.reason ?? ''}`).not.toContain('SECRET');
      expect([...whisperTempDirs()].filter((value) => !before.has(value))).toEqual([]);
      fake.error = undefined;
    }
  });

  it('rejects invalid configuration and requests with E_INTERNAL', async () => {
    for (const config of [
      null,
      {},
      { modelPath: ' ' },
      { modelPath: 'model.bin', binaryPath: ' ' },
      { modelPath: 'model.bin', id: ' ' },
    ] as unknown[]) {
      const error = await aveError(() =>
        Promise.resolve(new WhisperCppTranscriber(config as WhisperCppTranscriberOptions)),
      );
      expect(error).toMatchObject({ code: 'E_INTERNAL', reason: 'invalid whisper options' });
    }
    expect(new WhisperCppTranscriber({ modelPath: 'model.bin' }).id).toBe('whisper.cpp');
    expect(resolveWhisperCppPath()).toMatch(/whisper-cli(\.exe)?$/);

    const transcriber = new WhisperCppTranscriber({ modelPath: 'model.bin', binaryPath: NODE });
    for (const bad of [
      { ...request(), audioPath: ' ' },
      { ...request(), language: ' ' },
      { ...request(), assetId: 'ast_bad' },
      { ...request(), paramsHash: '' },
      { ...request(), transcriptId: 'bad' },
      { ...request(), signal: undefined },
    ] as unknown as TranscribeOptions[]) {
      const error = await aveError(() => transcriber.transcribe(bad));
      expect(error).toMatchObject({ code: 'E_INTERNAL', reason: 'invalid transcribe options' });
    }
  });
});

const silenceWav = (seconds = 1): Buffer => {
  const sampleRate = 16_000;
  const channels = 1;
  const bitsPerSample = 16;
  const dataBytes = sampleRate * channels * (bitsPerSample / 8) * seconds;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write('WAVE', 8);
  wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * channels * (bitsPerSample / 8), 28);
  wav.writeUInt16LE(channels * (bitsPerSample / 8), 32);
  wav.writeUInt16LE(bitsPerSample, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataBytes, 40);
  return wav;
};

const liveModel = process.env.AVE_WHISPER_MODEL;
const liveAudio = process.env.AVE_WHISPER_AUDIO;
const LIVE =
  existsSync(resolveWhisperCppPath()) &&
  typeof liveModel === 'string' &&
  liveModel.trim() !== '' &&
  existsSync(liveModel) &&
  statSync(liveModel).isFile();
const SPEECH =
  LIVE &&
  typeof liveAudio === 'string' &&
  liveAudio.trim() !== '' &&
  existsSync(liveAudio) &&
  statSync(liveAudio).isFile();

describe.skipIf(!LIVE)('live whisper-cli', () => {
  it('transcribes a generated 1 s silence WAV with monotonic progress and cleanup', async () => {
    const dir = await asciiTempDir();
    const audioPath = path.join(dir, 'silence.wav');
    await writeFile(audioPath, silenceWav());
    const progress: number[] = [];
    const before = whisperTempDirs();
    const transcript = await new WhisperCppTranscriber({ modelPath: liveModel! }).transcribe(
      request({
        audioPath,
        language: 'auto',
        onProgress: (value) => progress.push(value),
      }),
    );
    expect(parseTranscript(transcript)).toEqual(transcript);
    expect(transcript.language.trim()).not.toBe('');
    expect(progress[0]).toBe(0);
    expect(progress.at(-1)).toBe(1);
    for (let index = 1; index < progress.length; index += 1) {
      expect(progress[index]).toBeGreaterThan(progress[index - 1]!);
      expect(progress[index]).toBeLessThanOrEqual(1);
    }
    expect([...whisperTempDirs()].filter((value) => !before.has(value))).toEqual([]);
  }, 120_000);

  it.skipIf(!SPEECH)(
    'transcribes real speech with non-empty word timestamps',
    async () => {
      const progress: number[] = [];
      const transcript = await new WhisperCppTranscriber({ modelPath: liveModel! }).transcribe(
        request({
          audioPath: liveAudio!,
          language: 'auto',
          onProgress: (value) => progress.push(value),
        }),
      );
      expect(parseTranscript(transcript)).toEqual(transcript);
      expect(transcript.words.length).toBeGreaterThan(0);
      expect(progress[0]).toBe(0);
      expect(progress.at(-1)).toBe(1);
      for (const word of transcript.words) {
        expect(Number.isSafeInteger(word.startUs)).toBe(true);
        expect(Number.isSafeInteger(word.endUs)).toBe(true);
        expect(word.endUs).toBeGreaterThan(word.startUs);
      }
    },
    180_000,
  );
});
