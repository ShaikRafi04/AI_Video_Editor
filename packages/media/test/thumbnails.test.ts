import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AveError } from '@ave/schema';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildThumbnailArgs,
  makeThumbnails,
  planThumbnails,
  probe,
  resolveFfmpegPath,
  resolveFfprobePath,
  type ProbeResult,
  type ProbeVideoStream,
} from '../src/index';
import { mapFfmpegFailure } from '../src/ffmpeg-failure';
import { thumbnailTimeUs } from '../src/thumbnails';

const SRC = path.join('media', 'source clip 源.mp4');
const OUT = path.join('out', 'thumbs 输出');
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
const names = (count: number): string[] =>
  Array.from({ length: count }, (_, index) => `t_${String(index + 1).padStart(5, '0')}.jpg`);
const jpegsIn = async (dir: string): Promise<string[]> =>
  (await readdir(dir)).filter((name) => /^t_\d{5}\.jpg$/.test(name)).sort();
const tempDirsIn = async (dir: string): Promise<string[]> =>
  (await readdir(dir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('.ave-thumbs-'))
    .map((entry) => entry.name);
const dirs: string[] = [];
const tempDir = async (prefix = 'ave thumbs 测试-'): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
const rejects = (promise: Promise<unknown>, expected: Record<string, unknown>): Promise<void> =>
  expect(promise).rejects.toMatchObject(expected);
const throws = (fn: () => unknown, expected: Record<string, unknown>): void =>
  expect(fn).toThrowError(expect.objectContaining(expected));
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('thumbnail planning', () => {
  it('builds the exact argv at 10 s and 2 s and rejects bad input', () => {
    const paths = { sourcePath: SRC, outDir: OUT };
    const args = buildThumbnailArgs(probeWith(), paths);
    expect(args.slice(0, 5)).toEqual(['-hide_banner', '-loglevel', 'error', '-y', '-i']);
    expect(args[5]).toBe(SRC);
    expect(args.slice(6)).toEqual([
      '-map',
      '0:v:0',
      '-vf',
      'fps=1/10,scale=-2:90',
      '-progress',
      'pipe:1',
      '-nostats',
      path.join(OUT, 't_%05d.jpg'),
    ]);
    expect(buildThumbnailArgs(probeWith(), paths, 2)[9]).toBe('fps=1/2,scale=-2:90');
    throws(() => buildThumbnailArgs(probeWith({ video: null }), paths), {
      code: 'E_MEDIA_UNSUPPORTED',
      reason: 'no video stream',
    });
    for (const intervalSec of [0, 1.5, 3601]) {
      throws(() => buildThumbnailArgs(probeWith(), paths, intervalSec), {
        code: 'E_INTERNAL',
        reason: 'invalid thumbnail interval',
      });
    }
  });

  it('plans ceil(duration / interval) with zero-based times and rejects bad durations', () => {
    expect(planThumbnails(60_000_000)).toEqual(
      names(6).map((name, index) => ({ name, timeUs: index * 10_000_000 })),
    );
    expect(planThumbnails(10_010_000, 10).map((item) => item.timeUs)).toEqual([0, 10_000_000]);
    expect(planThumbnails(10_000_000, 2).map((item) => item.name)).toEqual(names(5));
    expect(planThumbnails(1)).toEqual([{ name: 't_00001.jpg', timeUs: 0 }]);
    expect(thumbnailTimeUs(1, 10_000_000, 15_000_000)).toBe(10_000_000);
    expect(thumbnailTimeUs(2, 10_000_000, 15_000_000)).toBe(15_000_000);
    for (const durationUs of [0, -1]) {
      throws(() => planThumbnails(durationUs), {
        code: 'E_MEDIA_UNSUPPORTED',
        reason: 'no video duration',
      });
    }
    throws(() => planThumbnails(10_000_000, 0), {
      code: 'E_INTERNAL',
      reason: 'invalid thumbnail interval',
    });
  });
});

describe('mapFfmpegFailure', () => {
  it('classifies stderr without leaking stderr or paths', () => {
    const cases = [
      ['No space left on device', 'E_DISK_SPACE'],
      ['Error opening input file C:\\clips\\a.mp4: No such file or directory', 'E_MEDIA_MISSING'],
      ["Unknown encoder 'mjpeg'", 'E_BINARY_MISSING'],
      ['Error while decoding stream #0:0: Invalid NAL unit size', 'E_MEDIA_CORRUPT'],
      ['Invalid data found when processing input', 'E_MEDIA_UNSUPPORTED'],
      ['Conversion failed!', 'E_RENDER_FAILED'],
    ] as const;
    for (const [stderr, code] of cases) {
      const error = mapFfmpegFailure(stderr, 1, 'Thumbnails could not be created.');
      expect(error).toMatchObject({ code, reason: 'ffmpeg exit 1' });
      expect(error.message).not.toContain(stderr);
      expect(error.message).not.toMatch(/clips|a\.mp4|NAL/);
    }
    expect(mapFfmpegFailure('', null, 'Fallback message.')).toMatchObject({
      code: 'E_RENDER_FAILED',
      message: 'Fallback message.',
      reason: 'ffmpeg exit unknown',
    });
  });
});

describe('makeThumbnails without FFmpeg', () => {
  it('rejects a pre-aborted call, missing source and missing output directory', async () => {
    const dir = await tempDir();
    const controller = new AbortController();
    controller.abort();
    await rejects(
      makeThumbnails(path.join(dir, 'missing.mp4'), path.join(dir, 'missing'), {
        signal: controller.signal,
      }),
      { code: 'E_CANCELLED' },
    );
    await rejects(makeThumbnails(path.join(dir, 'missing.mp4'), dir), { code: 'E_MEDIA_MISSING' });
    const source = path.join(dir, 'source.mp4');
    await writeFile(source, 'not media');
    const missing = path.join(dir, 'missing 输出');
    await rejects(makeThumbnails(source, missing), {
      code: 'E_INTERNAL',
      reason: 'output directory missing',
    });
    await expect(stat(missing)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects invalid intervals, audio-only sources and zero duration', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'source.mp4');
    await writeFile(source, 'not media');
    await rejects(makeThumbnails(source, dir, { intervalSec: 0, probe: probeWith() }), {
      code: 'E_INTERNAL',
      reason: 'invalid thumbnail interval',
    });
    await rejects(makeThumbnails(source, dir, { probe: probeWith({ video: null }) }), {
      code: 'E_MEDIA_UNSUPPORTED',
      reason: 'no video stream',
    });
    await rejects(makeThumbnails(source, dir, { probe: probeWith({ durationUs: 0 }) }), {
      code: 'E_MEDIA_UNSUPPORTED',
      reason: 'no video duration',
    });
    expect(await tempDirsIn(dir)).toEqual([]);
  });

  it('cleans the temp directory after a non-zero FFmpeg exit', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'source.mp4');
    await writeFile(source, 'not media');
    const progress: number[] = [];
    const error = await makeThumbnails(source, dir, {
      probe: probeWith(),
      ffmpegPath: process.execPath,
      onProgress: (value) => progress.push(value),
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code: 'E_RENDER_FAILED',
      reason: expect.stringMatching(/^ffmpeg exit \d+$/),
    });
    expect((error as Error).message).not.toMatch(/bad option|node\.exe|source\.mp4/i);
    expect(progress).toEqual([0]);
    expect(await jpegsIn(dir)).toEqual([]);
    expect(await tempDirsIn(dir)).toEqual([]);
  }, 20_000);
});

const FIXTURES = path.resolve(import.meta.dirname, '../../../fixtures/generated');
const REQUIRED = ['speech_like_60s.mp4', 'fps_25.mp4', 'fps_2997.mp4', 'rotated_10s.mp4'];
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

describe.skipIf(!LIVE)('live makeThumbnails fixtures', () => {
  it('extracts 30 then 6 speech thumbnails with monotonic progress and stale cleanup', async () => {
    const out = await tempDir('ave thumbs live 测试-');
    const progress: number[] = [];
    const dense = await makeThumbnails(fixture('speech_like_60s.mp4'), out, {
      intervalSec: 2,
      onProgress: (value) => progress.push(value),
    });
    expect(dense).toHaveLength(30);
    expect(progress[0]).toBe(0);
    expect(progress.at(-1)).toBe(1);
    expect(progress).toEqual([...progress].sort((left, right) => left - right));
    expect(await jpegsIn(out)).toEqual(names(30));
    const sparse = await makeThumbnails(fixture('speech_like_60s.mp4'), out, { intervalSec: 10 });
    expect(sparse).toHaveLength(6);
    expect(sparse.map((item) => item.timeUs)).toEqual([0, 10, 20, 30, 40, 50].map((s) => s * 1e6));
    expect(await jpegsIn(out)).toEqual(names(6));
    expect(await tempDirsIn(out)).toEqual([]);
  }, 120_000);

  it('extracts 1 and 5 video-only 25/1 thumbnails', async () => {
    const out = await tempDir('ave thumbs live 测试-');
    await makeThumbnails(fixture('fps_25.mp4'), out, { intervalSec: 10 });
    expect(await jpegsIn(out)).toEqual(names(1));
    await makeThumbnails(fixture('fps_25.mp4'), out, { intervalSec: 2 });
    expect(await jpegsIn(out)).toEqual(names(5));
    expect(await tempDirsIn(out)).toEqual([]);
  }, 60_000);

  it('records the FFmpeg 9.1 boundary-tail count and 90 px height on fps_2997', async () => {
    const out = await tempDir('ave thumbs live 测试-');
    const thumbs = await makeThumbnails(fixture('fps_2997.mp4'), out, { intervalSec: 10 });
    expect(thumbs.map((item) => path.basename(item.path))).toEqual(names(1));
    await expect(probe(thumbs[0]?.path ?? '')).resolves.toMatchObject({
      video: { width: 160, height: 90 },
    });
  }, 60_000);

  it('keeps rotated_10s portrait at 90 px high', async () => {
    const out = await tempDir('ave thumbs live 测试-');
    const thumbs = await makeThumbnails(fixture('rotated_10s.mp4'), out);
    expect(thumbs.map((item) => path.basename(item.path))).toEqual(names(1));
    const image = await probe(thumbs[0]?.path ?? '');
    expect(image.video?.width).toBeLessThan(image.video?.height ?? 0);
    expect(image.video?.height).toBe(90);
  }, 60_000);

  it('handles spaces and Devanagari in source and output paths', async () => {
    const dir = await tempDir('ave thumbs live 测试-');
    const sourceDir = path.join(dir, 'source 源');
    const out = path.join(dir, 'thumbs 输出 प्रॉक्सी');
    await mkdir(sourceDir);
    await mkdir(out);
    const source = path.join(sourceDir, 'clip फ़ाइल.mp4');
    await copyFile(fixture('fps_25.mp4'), source);
    const thumbs = await makeThumbnails(source, out, { intervalSec: 2 });
    expect(thumbs.map((item) => path.basename(item.path))).toEqual(names(5));
    expect(await tempDirsIn(out)).toEqual([]);
  }, 60_000);

  it('cancels at >=20% with a dead pid and no JPEG or temp residue', async () => {
    const out = await tempDir('ave thumbs live 测试-');
    const controller = new AbortController();
    let pid: number | undefined;
    const running = makeThumbnails(fixture('speech_like_60s.mp4'), out, {
      intervalSec: 2,
      signal: controller.signal,
      onSpawn: (spawned) => {
        pid = spawned;
      },
      onProgress: (value) => {
        if (value >= 0.2) controller.abort();
      },
    });
    const error = await running.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AveError);
    expect(error).toMatchObject({ code: 'E_CANCELLED' });
    expect(pid).toBeTypeOf('number');
    expect(await waitForDead(pid ?? 0)).toBe(true);
    expect(await jpegsIn(out)).toEqual([]);
    expect(await tempDirsIn(out)).toEqual([]);
  }, 120_000);
});
