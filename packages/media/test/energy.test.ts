import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AveError } from '@ave/schema';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeEnergyMap,
  killTree,
  resolveFfmpegPath,
  resolveFfprobePath,
  type ProbeResult,
} from '../src/index';
import type { BinaryStreamOptions } from '../src/process';

const probeWith = (overrides: Partial<ProbeResult> = {}): ProbeResult => ({
  container: 'mp4',
  durationUs: 40_000,
  video: {
    width: 1920,
    height: 1080,
    fps: { num: 25, den: 1 },
    rotationDeg: 0,
    isVfr: false,
    codec: 'h264',
    pixFmt: 'yuv420p',
  },
  audio: { sampleRate: 48000, channels: 2, codec: 'aac' },
  warnings: [],
  ...overrides,
});
const rejects = (promise: Promise<unknown>, expected: Record<string, unknown>): Promise<void> =>
  expect(promise).rejects.toMatchObject(expected);
const dirs: string[] = [];
const tempDir = async (prefix = 'ave energy 测试-'): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
const fake = vi.hoisted(() => ({ script: undefined as string | undefined }));
vi.mock('../src/process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/process')>();
  return {
    ...actual,
    runBinaryStream: (cmd: string, args: readonly string[], opts: BinaryStreamOptions) =>
      fake.script === undefined
        ? actual.runBinaryStream(cmd, args, opts)
        : actual.runBinaryStream(process.execPath, ['-e', fake.script], opts),
  };
});
const fakeFfmpeg = async <T>(script: string, run: () => Promise<T>): Promise<T> => {
  fake.script = script;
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

const pcm = Buffer.alloc(3 * 80 * 2);
for (let sample = 0; sample < 80; sample += 1) {
  pcm.writeInt16LE(16384, (80 + sample) * 2);
  pcm.writeInt16LE(-32768, (160 + sample) * 2);
}
const PCM_SCRIPT = `require('node:fs').writeSync(1, Buffer.from('${pcm.toString('base64')}','base64'));`;

describe('computeEnergyMap preflight', () => {
  it('rejects pre-abort, missing source, video-only and zero-duration; allows audio-only', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'source.mp4');
    const missingFfmpeg = path.join(dir, 'missing ffmpeg.exe');
    await rejects(computeEnergyMap(source, { signal: AbortSignal.abort() }), {
      code: 'E_CANCELLED',
    });
    await rejects(computeEnergyMap(source), { code: 'E_MEDIA_MISSING' });
    await writeFile(source, 'not media');
    await rejects(
      computeEnergyMap(source, { probe: probeWith({ audio: null }), ffmpegPath: missingFfmpeg }),
      { code: 'E_MEDIA_UNSUPPORTED', reason: 'no audio stream' },
    );
    await rejects(
      computeEnergyMap(source, { probe: probeWith({ durationUs: 0 }), ffmpegPath: missingFfmpeg }),
      { code: 'E_MEDIA_UNSUPPORTED', reason: 'no audio duration' },
    );
    await rejects(
      computeEnergyMap(source, { probe: probeWith({ video: null }), ffmpegPath: missingFfmpeg }),
      { code: 'E_BINARY_MISSING' },
    );
  });
});

describe('computeEnergyMap with fake FFmpeg', () => {
  it('maps synthetic s16le windows with shortfall zero-fill and no negative zero', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'source.mp4');
    await writeFile(source, 'not media');
    const map = await fakeFfmpeg(PCM_SCRIPT, () =>
      computeEnergyMap(source, { probe: probeWith(), ffmpegPath: 'fake-ffmpeg' }),
    );
    expect(map).toEqual({ sampleRate: 8000, windowMs: 10, values: [-1200, -60, 0, -1200] });
    expect(map.values.some((value) => Object.is(value, -0))).toBe(false);
    const raw = JSON.stringify(map);
    expect(raw).not.toContain('-0');
    expect(JSON.parse(raw)).toEqual(map);
  }, 20_000);

  it('maps a non-zero FFmpeg exit without leaking stderr or paths', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'source secret.mp4');
    await writeFile(source, 'not media');
    const script = `process.stderr.write('Error opening input file ' + ${JSON.stringify(
      source,
    )} + ': Invalid data found when processing input');process.exit(7);`;
    const error = await fakeFfmpeg(script, () =>
      computeEnergyMap(source, { probe: probeWith(), ffmpegPath: 'fake-ffmpeg' }),
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AveError);
    expect(error).toMatchObject({ code: 'E_MEDIA_UNSUPPORTED', reason: 'ffmpeg exit 7' });
    expect((error as Error).message).not.toMatch(/Invalid data|source secret\.mp4/);
  }, 20_000);
});

const FIXTURES = path.resolve(import.meta.dirname, '../../../fixtures/generated');
const REQUIRED = ['speech_like_60s.mp4', 'fps_25.mp4'];
const LIVE =
  existsSync(resolveFfmpegPath()) &&
  existsSync(resolveFfprobePath()) &&
  REQUIRED.every((name) => existsSync(path.join(FIXTURES, name)));
const fixture = (name: string): string => path.join(FIXTURES, name);
const SILENCES_MS = [
  [5000, 6000],
  [12000, 13000],
  [20000, 21500],
  [30000, 31000],
  [40000, 41250],
  [50000, 51000],
] as const; // Ground-truth SPEECH_SILENCES from tools/gen-fixtures/src/definitions.ts.
const THRESHOLD = -350;
const waitForDead = async (pid: number): Promise<boolean> => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
};

describe.skipIf(!LIVE)('live computeEnergyMap fixtures', () => {
  it('matches all six speech silences within 30 ms with no false runs', async () => {
    const map = await computeEnergyMap(fixture('speech_like_60s.mp4'));
    expect(map).toMatchObject({ sampleRate: 8000, windowMs: 10 });
    expect(map.values).toHaveLength(6000);
    const { values } = map;
    expect(values.every((v) => Number.isInteger(v) && v >= -1200 && v <= 0)).toBe(true);
    for (const [startMs, endMs] of SILENCES_MS) {
      const start = startMs / 10;
      const end = endMs / 10;
      for (let index = start + 3; index < end - 3; index += 1) {
        expect(values[index] ?? 0).toBeLessThanOrEqual(THRESHOLD);
      }
      expect(values[start - 3] ?? 0).toBeGreaterThan(THRESHOLD);
      expect(values[end + 3] ?? 0).toBeGreaterThan(THRESHOLD);
    }
    const mask = values.map((v) => (v <= THRESHOLD ? '1' : '0')).join('');
    const runs = [...mask.matchAll(/1{10,}/g)].map((match) => ({
      startMs: match.index * 10,
      endMs: (match.index + match[0].length) * 10,
    }));
    expect(runs).toHaveLength(6);
    runs.forEach((run, index) => {
      const [truthStart, truthEnd] = SILENCES_MS[index] ?? [0, 0];
      expect(Math.abs(run.startMs - truthStart)).toBeLessThanOrEqual(30);
      expect(Math.abs(run.endMs - truthEnd)).toBeLessThanOrEqual(30);
    });
  }, 120_000);

  it('rejects the video-only fps_25 fixture with no audio stream', async () => {
    await rejects(computeEnergyMap(fixture('fps_25.mp4')), {
      code: 'E_MEDIA_UNSUPPORTED',
      reason: 'no audio stream',
    });
  }, 60_000);

  it('handles spaces and Devanagari in the source path', async () => {
    const dir = await tempDir('ave energy live 测试-');
    const sourceDir = path.join(dir, 'source 源');
    await mkdir(sourceDir);
    const source = path.join(sourceDir, 'clip फ़ाइल.mp4');
    await copyFile(fixture('speech_like_60s.mp4'), source);
    const map = await computeEnergyMap(source);
    expect(map).toMatchObject({ sampleRate: 8000, windowMs: 10 });
    expect(map.values).toHaveLength(6000);
  }, 120_000);

  it('cancels on spawn with a dead pid', async () => {
    const controller = new AbortController();
    let pid: number | undefined;
    try {
      await rejects(
        computeEnergyMap(fixture('speech_like_60s.mp4'), {
          signal: controller.signal,
          onSpawn: (spawned) => {
            pid = spawned;
            controller.abort();
          },
        }),
        { code: 'E_CANCELLED' },
      );
      expect(pid).toBeTypeOf('number');
      expect(await waitForDead(pid ?? 0)).toBe(true);
    } finally {
      if (pid !== undefined) await killTree(pid);
    }
  }, 60_000);
});
