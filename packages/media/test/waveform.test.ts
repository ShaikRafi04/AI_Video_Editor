import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AveError } from '@ave/schema';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildWaveformArgs,
  makeWaveform,
  resolveFfmpegPath,
  resolveFfprobePath,
  serializeWaveform,
  type ProbeResult,
  type ProbeVideoStream,
  type Waveform,
} from '../src/index';
import type { BinaryStreamOptions, ProcessResult } from '../src/process';

const SRC = path.join('media', 'source clip 源.mp4');
const VIDEO: ProbeVideoStream = {
  width: 1920,
  height: 1080,
  fps: { num: 25, den: 1 },
  rotationDeg: 0,
  isVfr: false,
  codec: 'h264',
  pixFmt: 'yuv420p',
};
const probeWith = (overrides: Partial<ProbeResult> = {}): ProbeResult => ({
  container: 'mp4',
  durationUs: 60_000_000,
  video: { ...VIDEO },
  audio: { sampleRate: 48000, channels: 2, codec: 'aac' },
  warnings: [],
  ...overrides,
});
const rejects = (promise: Promise<unknown>, expected: Record<string, unknown>): Promise<void> =>
  expect(promise).rejects.toMatchObject(expected);
const dirs: string[] = [];
const tempDir = async (prefix = 'ave waveform 测试-'): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
const fake = vi.hoisted(() => ({
  script: undefined as string | undefined,
  calls: [] as { command: string; args: string[] }[],
}));
vi.mock('../src/process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/process')>();
  return {
    ...actual,
    runBinaryStream: async (
      command: string,
      args: readonly string[],
      options: BinaryStreamOptions,
    ): Promise<ProcessResult> => {
      if (fake.script === undefined) return actual.runBinaryStream(command, args, options);
      fake.calls.push({ command, args: [...args] });
      return actual.runBinaryStream(process.execPath, ['-e', fake.script], options);
    },
  };
});
const fakeFfmpeg = async <T>(script: string, run: () => Promise<T>): Promise<T> => {
  fake.script = script;
  fake.calls.length = 0;
  try {
    return await run();
  } finally {
    fake.script = undefined;
  }
};
afterEach(async () => {
  fake.script = undefined;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const PEAK_SPEC: readonly (readonly [number, number])[] = [
  [-16384, 32767],
  [0, 0],
  [-8192, 8192],
  [-32768, -16384],
  [0, 32767],
  [-16384, 0],
  [8192, 32767],
  [-8192, 0],
  [16384, 16384],
  [-32768, 0],
  [0, 16384],
  [-16384, -16384],
  [0, 8192],
  [-32768, 0],
  [0, 0],
  [8192, 16384],
  [-8192, 8192],
  [0, 0],
  [-16384, 0],
  [0, 8192],
];
const pcmBytes = (spec: readonly (readonly [number, number])[]): Buffer => {
  const buffer = Buffer.alloc(spec.length * 80 * 2);
  spec.forEach(([min, max], index) => {
    for (let sample = 0; sample < 80; sample += 1) {
      buffer.writeInt16LE(sample < 40 ? min : max, (index * 80 + sample) * 2);
    }
  });
  return buffer;
};
const PCM_SCRIPT = `require('node:fs').writeSync(1, Buffer.from(${JSON.stringify(
  pcmBytes(PEAK_SPEC).toString('base64'),
)}, 'base64'));`;
const EXPECTED_WAVEFORM: Waveform = {
  sampleRate: 8000,
  levels: [
    {
      windowMs: 10,
      min: [
        -0.5, 0, -0.25, -1, 0, -0.5, 0.25, -0.25, 0.5, -1, 0, -0.5, 0, -1, 0, 0.25, -0.25, 0, -0.5,
        0,
      ],
      max: [1, 0, 0.25, -0.5, 1, 0, 1, 0, 0.5, 0, 0.5, -0.5, 0.25, 0, 0, 0.5, 0.25, 0, 0, 0.25],
    },
    { windowMs: 100, min: [-1, -1], max: [1, 0.5] },
  ],
};

describe('buildWaveformArgs', () => {
  it('builds the exact Appendix B.4 argv without shell quoting', () => {
    expect(buildWaveformArgs(SRC)).toEqual([
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      SRC,
      '-map',
      '0:a:0',
      '-vn',
      '-ac',
      '1',
      '-ar',
      '8000',
      '-f',
      's16le',
      '-',
    ]);
  });
});

describe('serializeWaveform', () => {
  it('emits compact JSON with stable key order and no schemaVersion', () => {
    const waveform: Waveform = {
      sampleRate: 8000,
      levels: [
        { windowMs: 10, max: [0.5, 0], min: [-0.5, 0] },
        { max: [1], min: [-1], windowMs: 100 },
      ],
    };
    const json = serializeWaveform(waveform);
    expect(json).toBe(
      '{"sampleRate":8000,"levels":[{"windowMs":10,"min":[-0.5,0],"max":[0.5,0]},{"windowMs":100,"min":[-1],"max":[1]}]}',
    );
    expect(json).not.toContain('schemaVersion');
    expect(json).not.toMatch(/\s/);
    const parsed = JSON.parse(json) as Waveform;
    expect(Object.keys(parsed)).toEqual(['sampleRate', 'levels']);
    expect(Object.keys(parsed.levels[0] ?? {})).toEqual(['windowMs', 'min', 'max']);
  });
});

describe('makeWaveform preflight', () => {
  it('rejects pre-abort, missing source and missing output directory without mkdir', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'source.mp4');
    const out = path.join(dir, 'wave.json');
    const controller = new AbortController();
    controller.abort();
    await rejects(makeWaveform(source, out, { signal: controller.signal }), {
      code: 'E_CANCELLED',
    });
    await rejects(makeWaveform(source, out), { code: 'E_MEDIA_MISSING' });
    await writeFile(source, 'not media');
    const missingDir = path.join(dir, 'missing 输出');
    await rejects(makeWaveform(source, path.join(missingDir, 'wave.json')), {
      code: 'E_INTERNAL',
      reason: 'output directory missing',
    });
    await expect(stat(missingDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(out)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects video-only and zero-duration probes but allows an audio-only source', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'source.mp4');
    await writeFile(source, 'not media');
    const missingFfmpeg = path.join(dir, 'missing ffmpeg.exe');
    await rejects(
      makeWaveform(source, { probe: probeWith({ audio: null }), ffmpegPath: missingFfmpeg }),
      { code: 'E_MEDIA_UNSUPPORTED', reason: 'no audio stream' },
    );
    for (const durationUs of [0, -1]) {
      await rejects(
        makeWaveform(source, { probe: probeWith({ durationUs }), ffmpegPath: missingFfmpeg }),
        { code: 'E_MEDIA_UNSUPPORTED', reason: 'no audio duration' },
      );
    }
    await rejects(
      makeWaveform(source, { probe: probeWith({ video: null }), ffmpegPath: missingFfmpeg }),
      { code: 'E_BINARY_MISSING' },
    );
  });
});

describe('makeWaveform with fake FFmpeg', () => {
  it('streams synthetic s16le bytes into exact 10 ms and 100 ms peaks', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'source.mp4');
    await writeFile(source, 'not media');
    const waveform = await fakeFfmpeg(PCM_SCRIPT, () =>
      makeWaveform(source, {
        probe: probeWith({ durationUs: 200_000 }),
        ffmpegPath: 'fake-ffmpeg',
      }),
    );
    expect(waveform).toEqual(EXPECTED_WAVEFORM);
    expect(fake.calls).toEqual([{ command: 'fake-ffmpeg', args: buildWaveformArgs(source) }]);
  }, 20_000);

  it('writes compact JSON atomically and removes a stale temp file', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'source.mp4');
    const out = path.join(dir, 'wave 波形.json');
    await writeFile(source, 'not media');
    await writeFile(out, 'old');
    await writeFile(`${out}.tmp`, 'stale');
    const waveform = await fakeFfmpeg(PCM_SCRIPT, () =>
      makeWaveform(source, out, {
        probe: probeWith({ durationUs: 200_000 }),
        ffmpegPath: 'fake-ffmpeg',
      }),
    );
    expect(waveform).toEqual(EXPECTED_WAVEFORM);
    const raw = await readFile(out, 'utf8');
    expect(raw).toBe(serializeWaveform(EXPECTED_WAVEFORM));
    expect(JSON.parse(raw)).toEqual(EXPECTED_WAVEFORM);
    expect((await readdir(dir)).sort()).toEqual(['source.mp4', 'wave 波形.json'].sort());
    await expect(stat(`${out}.tmp`)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 20_000);

  it('maps a non-zero exit without leaks and leaves no tmp or output residue', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'source.mp4');
    const out = path.join(dir, 'wave.json');
    await writeFile(source, 'not media');
    await writeFile(`${out}.tmp`, 'stale');
    const script = `process.stderr.write('Error opening input file ' + ${JSON.stringify(
      source,
    )} + ': Invalid data found when processing input');process.exit(7);`;
    const error = await fakeFfmpeg(script, () =>
      makeWaveform(source, out, {
        probe: probeWith({ durationUs: 200_000 }),
        ffmpegPath: 'fake-ffmpeg',
      }),
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AveError);
    expect(error).toMatchObject({ code: 'E_MEDIA_UNSUPPORTED', reason: 'ffmpeg exit 7' });
    expect((error as Error).message).not.toContain('Invalid data');
    expect((error as Error).message).not.toContain('source.mp4');
    await expect(stat(out)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(`${out}.tmp`)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 20_000);
});

const FIXTURES = path.resolve(import.meta.dirname, '../../../fixtures/generated');
const REQUIRED = ['speech_like_60s.mp4', 'fps_25.mp4'];
const LIVE =
  existsSync(resolveFfmpegPath()) &&
  existsSync(resolveFfprobePath()) &&
  REQUIRED.every((name) => existsSync(path.join(FIXTURES, name)));
const fixture = (name: string): string => path.join(FIXTURES, name);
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

describe.skipIf(!LIVE)('live makeWaveform fixtures', () => {
  it('computes 6000 10 ms and 600 100 ms peaks with silences and tones', async () => {
    const dir = await tempDir('ave waveform live 测试-');
    const out = path.join(dir, 'wave 波形.json');
    const waveform = await makeWaveform(fixture('speech_like_60s.mp4'), out);
    expect(waveform.sampleRate).toBe(8000);
    const [fine, coarse] = waveform.levels;
    if (fine === undefined || coarse === undefined) throw new Error('missing levels');
    expect(fine.windowMs).toBe(10);
    expect(fine.min).toHaveLength(6000);
    expect(fine.max).toHaveLength(6000);
    expect(coarse.windowMs).toBe(100);
    expect(coarse.min).toHaveLength(600);
    expect(coarse.max).toHaveLength(600);
    for (let index = 520; index < 580; index += 1) {
      expect(Math.abs(fine.min[index] ?? 0)).toBeLessThan(0.01);
      expect(Math.abs(fine.max[index] ?? 0)).toBeLessThan(0.01);
    }
    for (let index = 52; index < 58; index += 1) {
      expect(Math.abs(coarse.min[index] ?? 0)).toBeLessThan(0.01);
      expect(Math.abs(coarse.max[index] ?? 0)).toBeLessThan(0.01);
    }
    for (let index = 100; index < 400; index += 1) {
      const peak = Math.max(Math.abs(fine.min[index] ?? 0), Math.abs(fine.max[index] ?? 0));
      expect(peak).toBeGreaterThan(0.1);
    }
    const raw = await readFile(out, 'utf8');
    expect(raw).toBe(serializeWaveform(waveform));
    expect(JSON.parse(raw)).toEqual(waveform);
    expect(raw).not.toContain('schemaVersion');
    expect(await readdir(dir)).toEqual(['wave 波形.json']);
    await expect(stat(`${out}.tmp`)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 120_000);

  it('rejects the video-only fps_25 fixture with no audio stream', async () => {
    await expect(makeWaveform(fixture('fps_25.mp4'))).rejects.toMatchObject({
      code: 'E_MEDIA_UNSUPPORTED',
      reason: 'no audio stream',
    });
  }, 60_000);

  it('handles spaces and Devanagari in source and JSON output paths', async () => {
    const dir = await tempDir('ave waveform live 测试-');
    const sourceDir = path.join(dir, 'source 源');
    const outDir = path.join(dir, 'wave 输出 प्रॉक्सी');
    await mkdir(sourceDir);
    await mkdir(outDir);
    const source = path.join(sourceDir, 'clip फ़ाइल.mp4');
    await copyFile(fixture('speech_like_60s.mp4'), source);
    const out = path.join(outDir, 'wave 波形.json');
    const waveform = await makeWaveform(source, out);
    expect(waveform.sampleRate).toBe(8000);
    expect(waveform.levels[0].min).toHaveLength(6000);
    expect(JSON.parse(await readFile(out, 'utf8'))).toEqual(waveform);
    expect(await readdir(outDir)).toEqual(['wave 波形.json']);
  }, 120_000);

  it('cancels on spawn with a dead pid and no output or temp residue', async () => {
    const dir = await tempDir('ave waveform live 测试-');
    const out = path.join(dir, 'wave 波形.json');
    await writeFile(`${out}.tmp`, 'stale');
    const controller = new AbortController();
    let pid: number | undefined;
    const error = await makeWaveform(fixture('speech_like_60s.mp4'), out, {
      signal: controller.signal,
      onSpawn: (spawned) => {
        pid = spawned;
        controller.abort();
      },
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AveError);
    expect(error).toMatchObject({ code: 'E_CANCELLED' });
    expect(pid).toBeTypeOf('number');
    expect(await waitForDead(pid ?? 0)).toBe(true);
    expect(await readdir(dir)).toEqual([]);
    await expect(stat(out)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(`${out}.tmp`)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 60_000);
});
