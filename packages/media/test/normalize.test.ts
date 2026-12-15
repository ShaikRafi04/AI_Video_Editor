import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { AveError, framesToUs } from '@ave/schema';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveFfmpegPath, resolveFfprobePath } from '../src/binaries';
import {
  assertNormalizedCfr,
  buildNormalizeCfrArgs,
  mapNormalizeCfrFailure,
  normalizeCfr,
  probe,
  selectTargetFps,
  type ProbeResult,
  type ProbeVideoStream,
} from '../src/index';

const SRC = path.join('media', 'vfr source 源.mp4');
const OUT = path.join('out', 'working 副本.mp4');
const TMP = `${OUT}.tmp`;
const VIDEO: ProbeVideoStream = {
  width: 1920,
  height: 1080,
  fps: { num: 30000, den: 1001 },
  rotationDeg: 0,
  isVfr: true,
  codec: 'h264',
  pixFmt: 'yuv420p',
};
const probeWith = (overrides: Partial<ProbeResult> = {}): ProbeResult => ({
  container: 'mp4',
  durationUs: 10_000_000,
  video: { ...VIDEO },
  audio: { sampleRate: 48000, channels: 2, codec: 'aac' },
  warnings: [],
  ...overrides,
});
const videoWith = (overrides: Partial<ProbeVideoStream>): ProbeVideoStream => ({
  ...VIDEO,
  ...overrides,
});
const normalized = (overrides: Partial<ProbeResult> = {}): ProbeResult =>
  probeWith({
    video: videoWith({ fps: { num: 30, den: 1 }, isVfr: false }),
    audio: null,
    ...overrides,
  });
const source30 = (durationUs = 10_000_000): ProbeResult =>
  probeWith({ durationUs, audio: null, video: videoWith({ fps: { num: 30, den: 1 } }) });
const argv = (args: string[]): string => args.join(' ');
const vfOf = (args: string[]): string => args[args.indexOf('-vf') + 1] ?? '';

const dirs: string[] = [];
const tempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ave cfr 目录-'));
  dirs.push(dir);
  return dir;
};
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const tempFiles = async (dir: string): Promise<string[]> =>
  (await readdir(dir)).filter((name) => name.endsWith('.tmp'));

describe('selectTargetFps', () => {
  it('keeps standard rationals and picks the nearest exactly', () => {
    for (const fps of [
      { num: 24000, den: 1001 },
      { num: 24, den: 1 },
      { num: 25, den: 1 },
      { num: 30000, den: 1001 },
      { num: 30, den: 1 },
      { num: 50, den: 1 },
      { num: 60000, den: 1001 },
      { num: 60, den: 1 },
    ]) {
      expect(selectTargetFps(fps)).toEqual(fps);
    }
    expect(selectTargetFps({ num: 27, den: 1 })).toEqual({ num: 25, den: 1 });
    expect(selectTargetFps({ num: 31, den: 1 })).toEqual({ num: 30, den: 1 });
    expect(selectTargetFps({ num: 47, den: 1 })).toEqual({ num: 50, den: 1 });
  });
});

describe('buildNormalizeCfrArgs', () => {
  it('builds the exact audio argv at 30000/1001', () => {
    const args = buildNormalizeCfrArgs(
      probeWith(),
      { num: 30000, den: 1001 },
      {
        sourcePath: SRC,
        outPath: OUT,
      },
    );
    expect(argv(args)).toBe(
      `-hide_banner -y -i ${SRC} -map 0:v:0 -map 0:a:0 -vf fps=30000/1001 -c:v libx264 -preset veryfast -crf 14 -pix_fmt yuv420p -c:a aac -b:a 256k -progress pipe:1 -nostats -f mp4 ${TMP}`,
    );
  });

  it('omits audio arguments for a video-only source', () => {
    const args = buildNormalizeCfrArgs(
      probeWith({ audio: null }),
      { num: 25, den: 1 },
      {
        sourcePath: SRC,
        outPath: OUT,
      },
    );
    expect(argv(args)).toBe(
      `-hide_banner -y -i ${SRC} -map 0:v:0 -vf fps=25/1 -c:v libx264 -preset veryfast -crf 14 -pix_fmt yuv420p -progress pipe:1 -nostats -f mp4 ${TMP}`,
    );
  });

  it('does not scale odd or rotated frames', () => {
    const args = buildNormalizeCfrArgs(
      probeWith({ video: videoWith({ width: 1081, height: 1920, rotationDeg: 90 }) }),
      { num: 30000, den: 1001 },
      { sourcePath: SRC, outPath: OUT },
    );
    expect(vfOf(args)).toBe('fps=30000/1001');
    expect(vfOf(args)).not.toContain(',');
    expect(args).not.toContain('scale');
    expect(args).not.toContain('crop');
  });

  it('reduces the target rational with gcd', () => {
    const args = buildNormalizeCfrArgs(
      probeWith(),
      { num: 60, den: 2 },
      {
        sourcePath: SRC,
        outPath: OUT,
      },
    );
    expect(vfOf(args)).toBe('fps=30/1');
  });

  it('rejects an audio-only source', () => {
    expect(() =>
      buildNormalizeCfrArgs(
        probeWith({ video: null }),
        { num: 30, den: 1 },
        {
          sourcePath: SRC,
          outPath: OUT,
        },
      ),
    ).toThrowError(
      expect.objectContaining({ code: 'E_MEDIA_UNSUPPORTED', reason: 'no video stream' }),
    );
  });
});

describe('assertNormalizedCfr', () => {
  const target = { num: 30, den: 1 };
  const reject = (output: ProbeResult, reason: string): void => {
    expect(() => assertNormalizedCfr(source30(), output, target)).toThrowError(
      expect.objectContaining({ code: 'E_RENDER_FAILED', reason }),
    );
  };

  it('accepts exact fps and a one-frame duration difference', () => {
    expect(() =>
      assertNormalizedCfr(source30(), normalized({ durationUs: 10_033_333 }), target),
    ).not.toThrow();
  });

  it('rejects VFR, fps mismatch, drift, missing video and missing audio', () => {
    reject(normalized({ video: videoWith({ fps: target, isVfr: true }) }), 'variable frame rate');
    reject(
      normalized({ video: videoWith({ fps: { num: 25, den: 1 }, isVfr: false }) }),
      'fps mismatch',
    );
    reject(normalized({ durationUs: 10_033_334 }), 'duration drift');
    reject(normalized({ video: null }), 'normalized copy has no video stream');
    expect(() =>
      assertNormalizedCfr(probeWith({ video: videoWith({ fps: target }) }), normalized(), target),
    ).toThrowError(
      expect.objectContaining({ code: 'E_RENDER_FAILED', reason: 'audio stream missing' }),
    );
  });
});

describe('mapNormalizeCfrFailure', () => {
  it('classifies FFmpeg stderr without leaking it or paths', () => {
    const cases = [
      ['Error opening input file C:\\clips\\a.mp4: No such file or directory', 'E_MEDIA_MISSING'],
      ["Unknown encoder 'libx264'", 'E_BINARY_MISSING'],
      ['Error while decoding stream #0:0: Invalid NAL unit size', 'E_MEDIA_CORRUPT'],
      ['Invalid data found when processing input', 'E_MEDIA_UNSUPPORTED'],
      ['av_interleaved_write_frame(): No space left on device', 'E_DISK_SPACE'],
      ['There is not enough space on the disk.', 'E_DISK_SPACE'],
      ['Conversion failed!', 'E_RENDER_FAILED'],
    ] as const;
    for (const [stderr, code] of cases) {
      const error = mapNormalizeCfrFailure(stderr, 1);
      expect(error).toMatchObject({ code, reason: 'ffmpeg exit 1' });
      expect(error.message).not.toContain(stderr);
      expect(error.message).not.toContain('clips');
    }
  });
});

describe('normalizeCfr without FFmpeg', () => {
  const setup = async (): Promise<{ dir: string; source: string; out: string }> => {
    const dir = await tempDir();
    const source = path.join(dir, 'source.mp4');
    await writeFile(source, 'not media');
    return { dir, source, out: path.join(dir, 'working 副本.mp4') };
  };

  it('rejects a missing source and a pre-aborted call without spawning', async () => {
    const dir = await tempDir();
    const out = path.join(dir, 'working.mp4');
    await expect(normalizeCfr(path.join(dir, 'missing 源.mp4'), out)).rejects.toMatchObject({
      code: 'E_MEDIA_MISSING',
    });
    const controller = new AbortController();
    controller.abort();
    await expect(
      normalizeCfr(path.join(dir, 'missing 源.mp4'), out, { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'E_CANCELLED' });
    await expect(stat(`${out}.tmp`)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a missing output directory without creating it', async () => {
    const { dir, source } = await setup();
    const out = path.join(dir, 'missing 输出', 'working.mp4');
    await expect(normalizeCfr(source, out, { probe: probeWith() })).rejects.toMatchObject({
      code: 'E_INTERNAL',
      reason: 'output directory missing',
    });
    await expect(stat(path.dirname(out))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects audio-only, already-CFR and invalid-target inputs', async () => {
    const { source, out } = await setup();
    await expect(
      normalizeCfr(source, out, { probe: probeWith({ video: null }) }),
    ).rejects.toMatchObject({ code: 'E_MEDIA_UNSUPPORTED', reason: 'no video stream' });
    await expect(
      normalizeCfr(source, out, { probe: probeWith({ video: videoWith({ isVfr: false }) }) }),
    ).rejects.toMatchObject({
      code: 'E_MEDIA_UNSUPPORTED',
      reason: 'source is already constant frame rate',
    });
    await expect(
      normalizeCfr(source, out, { probe: probeWith(), targetFps: { num: 0, den: 1 } }),
    ).rejects.toMatchObject({ code: 'E_INTERNAL', reason: 'invalid target frame rate' });
    await expect(stat(`${out}.tmp`)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('maps a missing FFmpeg binary and emits start progress', async () => {
    const { dir, source, out } = await setup();
    const progress: number[] = [];
    await expect(
      normalizeCfr(source, out, {
        probe: probeWith(),
        ffmpegPath: path.join(dir, 'missing ffmpeg.exe'),
        onProgress: (value) => progress.push(value),
      }),
    ).rejects.toMatchObject({ code: 'E_BINARY_MISSING' });
    expect(progress).toEqual([0]);
    await expect(stat(`${out}.tmp`)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('removes a stale temp file and cleans up after a non-zero exit', async () => {
    const { source, out } = await setup();
    await writeFile(`${out}.tmp`, 'stale');
    const error = await normalizeCfr(source, out, {
      probe: probeWith(),
      ffmpegPath: process.execPath,
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code: 'E_RENDER_FAILED',
      reason: expect.stringMatching(/^ffmpeg exit \d+$/),
    });
    expect((error as Error).message).not.toMatch(/bad option|node\.exe|source\.mp4/i);
    await expect(stat(`${out}.tmp`)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 20_000);
});

const FIXTURES = path.resolve(import.meta.dirname, '../../../fixtures/generated');
const VFR = path.join(FIXTURES, 'vfr_30s.mp4');
const SYNC = path.join(FIXTURES, 'sync_60s.mp4');
const LIVE =
  existsSync(resolveFfmpegPath()) &&
  existsSync(resolveFfprobePath()) &&
  existsSync(VFR) &&
  existsSync(SYNC);
const execFileAsync = promisify(execFile);
const audioDurationUs = async (file: string): Promise<number> => {
  const { stdout } = await execFileAsync(resolveFfprobePath(), [
    '-v',
    'error',
    '-select_streams',
    'a:0',
    '-show_entries',
    'stream=duration',
    '-of',
    'json',
    file,
  ]);
  const seconds = Number(
    (JSON.parse(stdout) as { streams?: { duration?: string }[] }).streams?.[0]?.duration,
  );
  return Math.round(seconds * 1_000_000);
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

describe.skipIf(!LIVE)('live normalizeCfr fixtures', () => {
  it('normalizes vfr_30s to CFR 30/1 within one frame', async () => {
    const dir = await tempDir();
    const out = path.join(dir, 'vfr CFR 30.mp4');
    const source = await probe(VFR);
    const sourceVideo = source.video;
    if (sourceVideo === null) throw new Error('vfr_30s has no video stream');
    const progress: number[] = [];
    const result = await normalizeCfr(VFR, out, { onProgress: (value) => progress.push(value) });
    expect(result).toEqual({
      path: out,
      fps: { num: 30, den: 1 },
      warning: 'Normalized to constant frame rate',
    });
    const output = await probe(out);
    expect(output.video).toMatchObject({
      width: sourceVideo.width,
      height: sourceVideo.height,
      fps: { num: 30, den: 1 },
      isVfr: false,
    });
    expect(output.audio).toBeNull();
    expect(Math.abs(output.durationUs - source.durationUs)).toBeLessThanOrEqual(
      framesToUs(1, { num: 30, den: 1 }),
    );
    expect(progress[0]).toBe(0);
    expect(progress.at(-1)).toBe(1);
    expect(progress).toEqual([...progress].sort((left, right) => left - right));
    expect(await tempFiles(dir)).toEqual([]);
  }, 60_000);

  it('preserves audio length within 1 ms on an audio-bearing source', async () => {
    const dir = await tempDir();
    const out = path.join(dir, 'sync CFR.mp4');
    const source = await probe(SYNC);
    const sourceVideo = source.video;
    if (sourceVideo === null) throw new Error('sync_60s has no video stream');
    const sourceAudioUs = await audioDurationUs(SYNC);
    const result = await normalizeCfr(SYNC, out, {
      probe: { ...source, video: { ...sourceVideo, isVfr: true } },
    });
    expect(result.fps).toEqual(sourceVideo.fps);
    expect(await probe(out)).toMatchObject({ audio: source.audio, video: { isVfr: false } });
    expect(Math.abs((await audioDurationUs(out)) - sourceAudioUs)).toBeLessThanOrEqual(1_000);
    expect(await tempFiles(dir)).toEqual([]);
  }, 120_000);

  it('handles spaces and Devanagari in source and output paths', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'vfr 源 clip फ़ाइल.mp4');
    const out = path.join(dir, 'working 副本 आउटपुट.mp4');
    await copyFile(VFR, source);
    const result = await normalizeCfr(source, out);
    expect(result.fps).toEqual({ num: 30, den: 1 });
    expect((await probe(out)).video?.isVfr).toBe(false);
    expect(await tempFiles(dir)).toEqual([]);
  }, 60_000);

  it('cancels at >=20% progress with no temp file or orphan process', async () => {
    const dir = await tempDir();
    const out = path.join(dir, 'cancelled 副本.mp4');
    const controller = new AbortController();
    let pid: number | undefined;
    const running = normalizeCfr(VFR, out, {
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
    await expect(stat(out)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await tempFiles(dir)).toEqual([]);
  }, 60_000);
});
