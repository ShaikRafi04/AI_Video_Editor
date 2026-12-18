import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { MockTranscriber } from '../../../packages/asr/src/index.ts';
import { AveError, newId } from '../../../packages/schema/src/index.ts';
import {
  DEFAULT_S1_MATCH_WINDOW_SEC,
  DEFAULT_S1_SAMPLE_SIZE,
  DEFAULT_S1_SEED,
  parseS1Args,
} from '../src/s1-config.ts';
import {
  discoverCorpus,
  readWavDurationUs,
  runS1Harness,
  runS1Timing,
  type HarnessDeps,
  type S1Engine,
} from '../src/s1-harness.ts';
import { parseTimingCsv, serializeTimingCsv } from '../src/s1-timing.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SAMPLE_TEXT = Array.from({ length: 30 }, (_, index) => `w${index}`).join(' ');
const TEMP_DIRS: string[] = [];

async function makeTempDir(prefix = 'ave-s1-test-'): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

function options(cwd: string, osTmpDir = tmpdir()) {
  return { cwd, repoRoot: cwd, osTmpDir };
}

function wavBuffer(durationUs: number, sampleRate = 16_000): Buffer {
  const dataBytes = Math.round((durationUs / 1_000_000) * sampleRate * 2);
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);
  return buffer;
}

function fakeExtractor(durationUs = 20_000_000) {
  return async (_sourcePath: string, outPath: string): Promise<void> => {
    await writeFile(outPath, wavBuffer(durationUs));
  };
}

function createMockEngine(text = SAMPLE_TEXT, id = 'mock'): S1Engine {
  const transcriber = new MockTranscriber({ text, id, defaultLanguage: 'en' });
  return {
    id,
    model: 'mock',
    pricePerHourUsd: null,
    minBillableSec: 0,
    async transcribe(request) {
      const started = performance.now();
      const transcript = await transcriber.transcribe({
        audioPath: request.audioPath,
        language: request.language,
        signal: new AbortController().signal,
        onProgress: () => undefined,
        assetId: newId('ast'),
        paramsHash: 's1-test',
      });
      return {
        transcript,
        usageAudioSeconds: null,
        chunkCount: 1,
        transcribeWallMs: performance.now() - started,
      };
    },
  };
}

async function makeCorpus(root: string): Promise<{ corpus: string; refs: string }> {
  const corpus = path.join(root, 'corpus');
  const refs = path.join(root, 'refs');
  await mkdir(path.join(corpus, 'english'), { recursive: true });
  await mkdir(refs, { recursive: true });
  await writeFile(path.join(corpus, 'english', 'EN-001.webm'), 'not-real-media');
  await writeFile(path.join(refs, 'EN-001.txt'), SAMPLE_TEXT);
  return { corpus, refs };
}

function requireRunConfig(argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv = {}) {
  const parsed = parseS1Args(argv, env, options(cwd));
  if (parsed.kind !== 'run') throw new Error('expected a run config');
  return parsed;
}

function requireTimingConfig(argv: readonly string[], cwd: string) {
  const parsed = parseS1Args(argv, {}, options(cwd));
  if (parsed.kind !== 'timing') throw new Error('expected a timing config');
  return parsed;
}

function runNode(args: readonly string[]): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...args], {
      cwd: REPO_ROOT,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

afterEach(async () => {
  for (const dir of TEMP_DIRS.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(
      () => undefined,
    );
  }
});

describe('S1 CLI and env parsing', () => {
  it('defaults to run with locked seed, sample size, language and output path', async () => {
    const cwd = await makeTempDir();
    const config = requireRunConfig(['--folder', path.join(cwd, 'corpus')], cwd);

    expect(config.seed).toBe(DEFAULT_S1_SEED);
    expect(config.sampleSize).toBe(DEFAULT_S1_SAMPLE_SIZE);
    expect(config.language).toBe('auto');
    expect(config.runId).toBe('s1-run');
    expect(config.outDir).toBe(path.join(cwd, 'fixtures', 'generated', 'spikes', 's1', 's1-run'));
    expect(config.tmpDir).toBe(tmpdir());
    expect(config.force).toBe(false);
    expect(config.mock).toBe(false);
    expect(config.referencesDir).toBeNull();
    expect(config.localModels).toEqual([]);
    expect(config.cloudProfiles).toEqual([]);
  });

  it('parses repeatable --local-model flags and falls back to env defaults', async () => {
    const cwd = await makeTempDir();
    const small = path.join(cwd, 'models', 'small.bin');
    const turbo = path.join(cwd, 'models', 'turbo.bin');

    const explicit = requireRunConfig(
      [
        'run',
        '--folder',
        'corpus',
        '--local-model',
        `custom-small=${small}`,
        '--local-model',
        `custom-turbo=${turbo}`,
      ],
      cwd,
    );
    expect(explicit.localModels).toEqual([
      { id: 'custom-small', modelPath: small },
      { id: 'custom-turbo', modelPath: turbo },
    ]);

    const fromEnv = requireRunConfig(['--folder', 'corpus'], cwd, {
      AVE_S1_LOCAL_SMALL: small,
      AVE_S1_LOCAL_TURBO: turbo,
    });
    expect(fromEnv.localModels).toEqual([
      { id: 'whisper-small', modelPath: small },
      { id: 'whisper-large-v3-turbo', modelPath: turbo },
    ]);

    const override = requireRunConfig(
      ['--folder', 'corpus', '--local-model', `custom=${small}`],
      cwd,
      { AVE_S1_LOCAL_SMALL: turbo, AVE_S1_LOCAL_TURBO: turbo },
    );
    expect(override.localModels).toEqual([{ id: 'custom', modelPath: small }]);
  });

  it('parses zero, one and two cloud profiles with optional price and minimum', async () => {
    const cwd = await makeTempDir();
    const none = requireRunConfig(['--folder', 'corpus'], cwd, {});
    expect(none.cloudProfiles).toEqual([]);

    const one = requireRunConfig(['--folder', 'corpus'], cwd, {
      AVE_S1_CLOUD_1_BASE_URL: 'http://127.0.0.1:8080/v1',
      AVE_S1_CLOUD_1_API_KEY: 'sk-test-secret',
      AVE_S1_CLOUD_1_MODEL: 'whisper-large-v3-turbo',
      AVE_S1_CLOUD_1_PRICE_PER_HOUR: '0.04',
      AVE_S1_CLOUD_1_MIN_BILLABLE_SEC: '10',
    });
    expect(one.cloudProfiles).toEqual([
      {
        id: 'cloud-1',
        baseUrl: 'http://127.0.0.1:8080/v1',
        apiKey: 'sk-test-secret',
        model: 'whisper-large-v3-turbo',
        pricePerHourUsd: 0.04,
        minBillableSec: 10,
      },
    ]);

    const two = requireRunConfig(['--folder', 'corpus'], cwd, {
      AVE_S1_CLOUD_1_BASE_URL: 'http://127.0.0.1:8080/v1',
      AVE_S1_CLOUD_1_MODEL: 'whisper-large-v3-turbo',
      AVE_S1_CLOUD_2_BASE_URL: 'https://api.example.test/v1',
      AVE_S1_CLOUD_2_MODEL: 'whisper-1',
      AVE_S1_CLOUD_2_ID: 'cloud-fast',
    });
    expect(two.cloudProfiles).toEqual([
      {
        id: 'cloud-1',
        baseUrl: 'http://127.0.0.1:8080/v1',
        apiKey: null,
        model: 'whisper-large-v3-turbo',
        pricePerHourUsd: null,
        minBillableSec: 0,
      },
      {
        id: 'cloud-fast',
        baseUrl: 'https://api.example.test/v1',
        apiKey: null,
        model: 'whisper-1',
        pricePerHourUsd: null,
        minBillableSec: 0,
      },
    ]);
  });

  it('rejects invalid flags, numbers, URLs and incomplete profiles without echoing secrets', async () => {
    const cwd = await makeTempDir();
    const secret = 'sk-live-SECRET-123';
    const model = path.join(cwd, 'models', 'small.bin');

    for (const seed of ['-1', '1.5', 'abc', '']) {
      expect(() => parseS1Args(['--folder', 'corpus', '--seed', seed], {}, options(cwd))).toThrow(
        /--seed/,
      );
    }
    expect(() =>
      parseS1Args(['--folder', 'corpus', '--sample-size', '0'], {}, options(cwd)),
    ).toThrow(/--sample-size/);
    expect(() => parseS1Args(['--folder', 'corpus', '--bogus'], {}, options(cwd))).toThrow(
      /unknown/i,
    );
    expect(() =>
      parseS1Args(['--folder', 'corpus', '--local-model', 'missing-equals'], {}, options(cwd)),
    ).toThrow(/--local-model/);
    expect(() =>
      parseS1Args(
        ['--folder', 'corpus', '--local-model', `dup=${model}`, '--local-model', `dup=${model}`],
        {},
        options(cwd),
      ),
    ).toThrow(/duplicate engine id/i);

    let urlMessage = '';
    try {
      parseS1Args(
        ['--folder', 'corpus'],
        {
          AVE_S1_CLOUD_1_BASE_URL: 'https://user:pass@example.test/v1',
          AVE_S1_CLOUD_1_API_KEY: secret,
          AVE_S1_CLOUD_1_MODEL: 'whisper-1',
        },
        options(cwd),
      );
    } catch (error) {
      urlMessage = error instanceof Error ? error.message : '';
    }
    expect(urlMessage).toMatch(/base URL/i);
    expect(urlMessage).not.toContain(secret);
    expect(urlMessage).not.toContain('user:pass');

    expect(() =>
      parseS1Args(
        ['--folder', 'corpus'],
        {
          AVE_S1_CLOUD_1_BASE_URL: 'https://api.example.test/v1',
        },
        options(cwd),
      ),
    ).toThrow(/AVE_S1_CLOUD_1_MODEL/);
    expect(() =>
      parseS1Args(
        ['--folder', 'corpus'],
        {
          AVE_S1_CLOUD_1_BASE_URL: 'https://api.example.test/v1',
          AVE_S1_CLOUD_1_MODEL: 'whisper-1',
          AVE_S1_CLOUD_1_PRICE_PER_HOUR: '-1',
        },
        options(cwd),
      ),
    ).toThrow(/PRICE_PER_HOUR/);
  });

  it('requires ASCII temp roots for local whisper engines but not for mock runs', async () => {
    const cwd = await makeTempDir();
    const model = path.join(cwd, 'models', 'small.bin');
    const nonAscii = path.join(cwd, 'टेम्प');
    const asciiTmp = path.join(cwd, 'tmp');
    await mkdir(asciiTmp, { recursive: true });

    expect(() =>
      parseS1Args(
        ['--folder', 'corpus', '--local-model', `small=${model}`, '--tmp', nonAscii],
        {},
        options(cwd, asciiTmp),
      ),
    ).toThrow(/ASCII/);

    expect(() =>
      parseS1Args(
        ['--folder', 'corpus', '--local-model', `small=${model}`],
        {},
        options(cwd, nonAscii),
      ),
    ).toThrow(/TMP\/TEMP/);

    expect(() =>
      parseS1Args(['--folder', 'corpus', '--mock'], {}, options(cwd, nonAscii)),
    ).not.toThrow();
  });

  it('parses timing defaults, validation and help', async () => {
    const cwd = await makeTempDir();
    const runDir = path.join(cwd, 'run');
    const timing = requireTimingConfig(['timing', '--run-dir', runDir], cwd);

    expect(timing.runDir).toBe(runDir);
    expect(timing.csvPath).toBe(path.join(runDir, 'timing-check.csv'));
    expect(timing.matchWindowSec).toBe(DEFAULT_S1_MATCH_WINDOW_SEC);

    expect(() =>
      parseS1Args(['timing', '--run-dir', runDir, '--match-window', '-1'], {}, options(cwd)),
    ).toThrow(/match-window/);
    expect(() => parseS1Args(['timing', '--run-dir', runDir, '--bogus'], {}, options(cwd))).toThrow(
      /unknown/i,
    );
    expect(() => parseS1Args(['timing'], {}, options(cwd))).toThrow(/--run-dir/);

    const help = parseS1Args(['--help'], {}, options(cwd));
    expect(help.kind).toBe('help');
    if (help.kind === 'help') expect(help.text).toContain('Usage:');
  });
});

describe('S1 corpus discovery', () => {
  it('walks recursively, filters extensions, sorts deterministically and infers language', async () => {
    const cwd = await makeTempDir();
    const corpus = path.join(cwd, 'corpus');
    for (const relative of [
      'english/EN-001.webm',
      'english/notes.txt',
      'hindi/HI-001.mp4',
      'hinglish/HIN-001.mkv',
      'misc/other.wav',
      'misc/नमस्ते.flac',
    ]) {
      const filePath = path.join(corpus, ...relative.split('/'));
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, 'x');
    }

    const clips = await discoverCorpus({ folder: corpus });

    expect(clips.map((clip) => clip.clipId)).toEqual([
      'EN-001',
      'HI-001',
      'HIN-001',
      'other',
      'clip',
    ]);
    expect(clips.map((clip) => clip.expectedLanguage)).toEqual([
      'en',
      'hi',
      'hinglish',
      null,
      null,
    ]);
    expect(clips.map((clip) => clip.relativePath)).toEqual([
      'english/EN-001.webm',
      'hindi/HI-001.mp4',
      'hinglish/HIN-001.mkv',
      'misc/other.wav',
      'misc/नमस्ते.flac',
    ]);
    expect(clips.every((clip) => clip.referenceText === null)).toBe(true);
  });

  it('loads reference transcripts, honours meta.json and rejects duplicate clip ids', async () => {
    const cwd = await makeTempDir();
    const corpus = path.join(cwd, 'corpus');
    const refs = path.join(cwd, 'refs');
    await mkdir(path.join(corpus, 'english'), { recursive: true });
    await mkdir(refs, { recursive: true });
    await writeFile(path.join(corpus, 'english', 'EN-001.webm'), 'x');
    await writeFile(path.join(refs, 'EN-001.txt'), '\uFEFFHello world');
    await writeFile(
      path.join(corpus, 'english', 'EN-001.meta.json'),
      JSON.stringify({ language: 'hinglish' }),
    );

    const clips = await discoverCorpus({ folder: corpus, referencesDir: refs });
    expect(clips).toHaveLength(1);
    expect(clips[0]?.referenceText).toBe('Hello world');
    expect(clips[0]?.expectedLanguage).toBe('hinglish');

    await mkdir(path.join(corpus, 'other'), { recursive: true });
    await writeFile(path.join(corpus, 'other', 'EN-001.mp4'), 'x');
    await expect(discoverCorpus({ folder: corpus })).rejects.toThrow(/duplicate clip id/i);
  });

  it('rejects missing corpus and references folders and invalid metadata', async () => {
    const cwd = await makeTempDir();
    await expect(discoverCorpus({ folder: path.join(cwd, 'missing') })).rejects.toThrow(
      /corpus folder/i,
    );

    const corpus = path.join(cwd, 'corpus');
    await mkdir(path.join(corpus, 'english'), { recursive: true });
    await writeFile(path.join(corpus, 'english', 'EN-001.webm'), 'x');
    await expect(
      discoverCorpus({ folder: corpus, referencesDir: path.join(cwd, 'missing-refs') }),
    ).rejects.toThrow(/references folder/i);

    await writeFile(path.join(corpus, 'english', 'EN-001.meta.json'), '{not json');
    await expect(discoverCorpus({ folder: corpus })).rejects.toThrow(/metadata/i);
  });
});

describe('S1 WAV duration and harness', () => {
  it('reads canonical 16 kHz mono WAV duration and rejects invalid WAVs', async () => {
    const cwd = await makeTempDir();
    const wavPath = path.join(cwd, 'clip.wav');
    await writeFile(wavPath, wavBuffer(2_500_000));
    expect(await readWavDurationUs(wavPath)).toBe(2_500_000);

    const badPath = path.join(cwd, 'bad.wav');
    await writeFile(badPath, 'not a wav');
    await expect(readWavDurationUs(badPath)).rejects.toThrow(/WAV/i);
  });

  it('runs the mock engine end to end and writes all artifacts', async () => {
    const cwd = await makeTempDir();
    const { corpus, refs } = await makeCorpus(cwd);
    const outDir = path.join(cwd, 'out');
    const config = requireRunConfig(
      ['--folder', corpus, '--out', outDir, '--references', refs, '--mock', '--run-id', 'smoke'],
      cwd,
    );
    const deps: HarnessDeps = {
      extractAudio: fakeExtractor(),
      createEngines: () => [createMockEngine()],
      now: () => new Date('2026-12-18T00:00:00Z'),
    };

    const result = await runS1Harness({ config, deps });
    expect(result).toMatchObject({
      clipCount: 1,
      runCount: 1,
      failedCount: 0,
      timingRowCount: 20,
    });

    const reportText = await readFile(path.join(outDir, 'report.json'), 'utf8');
    const report = JSON.parse(reportText) as {
      runCount: number;
      runs: Array<{
        clipId: string;
        engine: string;
        status: string;
        metrics: { wordCount: number; rtf: number; language: { detectedLanguage: string } };
        wer: { wer: number };
      }>;
    };
    expect(report.runCount).toBe(1);
    expect(report.runs[0]).toMatchObject({
      clipId: 'EN-001',
      engine: 'mock',
      status: 'ok',
    });
    expect(report.runs[0]?.metrics.wordCount).toBe(30);
    expect(report.runs[0]?.metrics.rtf).toBeGreaterThan(0);
    expect(report.runs[0]?.metrics.language.detectedLanguage).toBe('en');
    expect(report.runs[0]?.wer.wer).toBe(0);
    expect(reportText).not.toContain(cwd);
    expect(reportText).not.toContain(outDir);

    const summary = await readFile(path.join(outDir, 'summary.csv'), 'utf8');
    expect(summary.startsWith('clip_id,engine,model,status')).toBe(true);
    const markdown = await readFile(path.join(outDir, 'report.md'), 'utf8');
    expect(markdown.startsWith('# Spike S1 ASR comparison report')).toBe(true);

    const transcriptText = await readFile(
      path.join(outDir, 'transcripts', 'EN-001.mock.json'),
      'utf8',
    );
    expect(JSON.parse(transcriptText)).toMatchObject({ engine: 'mock', language: 'en' });

    const timingText = await readFile(path.join(outDir, 'timing-check.csv'), 'utf8');
    const timingRows = parseTimingCsv(timingText);
    expect(timingRows).toHaveLength(20);
    expect(timingRows.every((row) => row.trueStartSec === null)).toBe(true);
    expect(timingRows.every((row) => row.clipId === 'EN-001')).toBe(true);
  });

  it('refuses a non-empty output directory without --force and overwrites with it', async () => {
    const cwd = await makeTempDir();
    const { corpus, refs } = await makeCorpus(cwd);
    const outDir = path.join(cwd, 'out');
    const config = requireRunConfig(
      ['--folder', corpus, '--out', outDir, '--references', refs, '--mock'],
      cwd,
    );
    const deps: HarnessDeps = {
      extractAudio: fakeExtractor(),
      createEngines: () => [createMockEngine()],
      now: () => new Date('2026-12-18T00:00:00Z'),
    };

    await runS1Harness({ config, deps });
    await expect(runS1Harness({ config, deps })).rejects.toThrow(/--force/i);
    await expect(runS1Harness({ config: { ...config, force: true }, deps })).resolves.toMatchObject(
      { failedCount: 0 },
    );
  });

  it('isolates engine failures, continues remaining engines and returns failedCount', async () => {
    const cwd = await makeTempDir();
    const { corpus, refs } = await makeCorpus(cwd);
    const outDir = path.join(cwd, 'out-failure');
    const config = requireRunConfig(
      ['--folder', corpus, '--out', outDir, '--references', refs, '--mock'],
      cwd,
    );
    const failing: S1Engine = {
      id: 'cloud-fail',
      model: 'whisper-1',
      pricePerHourUsd: 0.04,
      minBillableSec: 0,
      async transcribe() {
        throw new AveError('E_PROVIDER_RATE', 'Provider is busy; retrying shortly.', {
          reason: 'provider http 429',
        });
      },
    };
    const good = createMockEngine(SAMPLE_TEXT, 'local-ok');
    const result = await runS1Harness({
      config,
      deps: {
        extractAudio: fakeExtractor(),
        createEngines: () => [failing, good],
        now: () => new Date('2026-12-18T00:00:00Z'),
      },
    });

    expect(result).toMatchObject({ runCount: 2, failedCount: 1 });
    const report = JSON.parse(await readFile(path.join(outDir, 'report.json'), 'utf8')) as {
      runs: Array<{ engine: string; status: string; errorCode: string | null }>;
    };
    expect(report.runs.find((run) => run.engine === 'cloud-fail')).toMatchObject({
      status: 'error',
      errorCode: 'E_PROVIDER_RATE',
    });
    expect(report.runs.find((run) => run.engine === 'local-ok')).toMatchObject({
      status: 'ok',
      errorCode: null,
    });
    await expect(
      readFile(path.join(outDir, 'transcripts', 'EN-001.local-ok.json'), 'utf8'),
    ).resolves.toContain('local-ok');
    await expect(
      readFile(path.join(outDir, 'transcripts', 'EN-001.cloud-fail.json'), 'utf8'),
    ).rejects.toThrow();
    expect(await readFile(path.join(outDir, 'report.json'), 'utf8')).not.toContain(
      'Provider is busy',
    );
  });

  it('reads a filled timing CSV and writes valid timing reports', async () => {
    const cwd = await makeTempDir();
    const { corpus, refs } = await makeCorpus(cwd);
    const outDir = path.join(cwd, 'out-timing');
    const config = requireRunConfig(
      ['--folder', corpus, '--out', outDir, '--references', refs, '--mock'],
      cwd,
    );
    const deps: HarnessDeps = {
      extractAudio: fakeExtractor(),
      createEngines: () => [createMockEngine()],
      now: () => new Date('2026-12-18T00:00:00Z'),
    };
    await runS1Harness({ config, deps });

    const timingCsvPath = path.join(outDir, 'timing-check.csv');
    const rows = parseTimingCsv(await readFile(timingCsvPath, 'utf8'));
    const filled = rows.map((row, index) => ({
      ...row,
      trueStartSec: index < 5 ? row.anchorStartSec : null,
    }));
    await writeFile(timingCsvPath, serializeTimingCsv(filled), 'utf8');

    const timingConfig = requireTimingConfig(['timing', '--run-dir', outDir], cwd);
    const timingResult = await runS1Timing({ config: timingConfig });
    expect(timingResult).toMatchObject({ evaluatedCount: 5, matchedCount: 5, unmatchedCount: 0 });

    const timingReport = JSON.parse(
      await readFile(path.join(outDir, 'timing-report.json'), 'utf8'),
    ) as {
      schemaVersion: string;
      rows: unknown[];
      byEngine: Array<{ engine: string; matchedCount: number }>;
    };
    expect(timingReport.schemaVersion).toBe('s1-timing-report/v1');
    expect(timingReport.rows).toHaveLength(5);
    expect(timingReport.byEngine[0]).toMatchObject({ engine: 'mock', matchedCount: 5 });
    const markdown = await readFile(path.join(outDir, 'timing-report.md'), 'utf8');
    expect(markdown.startsWith('# Spike S1 timing error report')).toBe(true);
    expect(markdown).not.toContain(cwd);
  });

  it('loads the TypeScript CLI through the repo-scoped .js -> .ts loader', async () => {
    const result = await runNode([
      '--import',
      './tools/spikes/src/s1-ts-loader.mjs',
      'tools/spikes/s1-asr-compare.ts',
      '--help',
    ]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Usage:');
  }, 30_000);
});
