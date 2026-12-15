import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertProxyMatches,
  buildProxyArgs,
  makeProxy,
  type ProbeResult,
  type ProbeVideoStream,
} from '../src/index';
import { mapProxyFailure } from '../src/proxy';

const SRC = path.join('media', 'source clip 源.mp4');
const OUT = path.join('out', 'proxy 输出.mp4');
const TMP = `${OUT}.tmp`;
const VIDEO: ProbeVideoStream = {
  width: 1920,
  height: 1080,
  fps: { num: 30000, den: 1001 },
  rotationDeg: 0,
  isVfr: false,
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
const source25 = (durationUs = 10_000_000): ProbeResult =>
  probeWith({ durationUs, video: videoWith({ fps: { num: 25, den: 1 } }) });
const proxy25 = (overrides: Partial<ProbeResult> = {}): ProbeResult =>
  probeWith({
    video: videoWith({ width: 1280, height: 720, fps: { num: 25, den: 1 } }),
    audio: null,
    ...overrides,
  });
const vfOf = (args: string[]): string => args[args.indexOf('-vf') + 1] ?? '';
const gopOf = (args: string[]): string => args[args.indexOf('-g') + 1] ?? '';

describe('buildProxyArgs', () => {
  it('builds the exact Appendix B.4 argv for audio, 1080p and 30000/1001', () => {
    const args = buildProxyArgs(probeWith(), { sourcePath: SRC, outPath: OUT });
    expect(args).toEqual([
      '-hide_banner',
      '-y',
      '-i',
      SRC,
      '-map',
      '0:v:0',
      '-map',
      '0:a:0',
      '-vf',
      "scale=-2:'min(720,ih)',fps=30000/1001,format=yuv420p",
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '24',
      '-g',
      '15',
      '-keyint_min',
      '15',
      '-sc_threshold',
      '0',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-movflags',
      '+faststart',
      '-progress',
      'pipe:1',
      '-nostats',
      '-f',
      'mp4',
      TMP,
    ]);
    expect(args).not.toContain('-noautorotate');
    expect(args).not.toContain('-display_rotation:v:0');
  });

  it('omits audio maps and codec flags for a video-only 720p source at 25/1', () => {
    const args = buildProxyArgs(
      probeWith({ video: videoWith({ height: 720, fps: { num: 25, den: 1 } }), audio: null }),
      { sourcePath: SRC, outPath: OUT },
    );
    expect(args).toEqual([
      '-hide_banner',
      '-y',
      '-i',
      SRC,
      '-map',
      '0:v:0',
      '-vf',
      "scale=-2:'min(720,ih)',fps=25/1,format=yuv420p",
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '24',
      '-g',
      '13',
      '-keyint_min',
      '13',
      '-sc_threshold',
      '0',
      '-movflags',
      '+faststart',
      '-progress',
      'pipe:1',
      '-nostats',
      '-f',
      'mp4',
      TMP,
    ]);
  });

  it('subtracts one from odd coded and odd displayed heights', () => {
    const oddCoded = buildProxyArgs(probeWith({ video: videoWith({ height: 721 }) }), {
      sourcePath: SRC,
      outPath: OUT,
    });
    expect(vfOf(oddCoded)).toContain("scale=-2:'min(720,ih-1)'");
    const oddDisplayed = buildProxyArgs(
      probeWith({ video: videoWith({ width: 1081, height: 1920, rotationDeg: 90 }) }),
      { sourcePath: SRC, outPath: OUT },
    );
    expect(vfOf(oddDisplayed)).toContain("scale=-2:'min(720,ih-1)'");
    const evenDisplayed = buildProxyArgs(
      probeWith({ video: videoWith({ width: 1080, height: 1920, rotationDeg: 270 }) }),
      { sourcePath: SRC, outPath: OUT },
    );
    expect(vfOf(evenDisplayed)).toContain("scale=-2:'min(720,ih)'");
    expect(vfOf(evenDisplayed)).not.toContain('ih-1');
  });

  it('rejects an audio-only source', () => {
    expect(() =>
      buildProxyArgs(probeWith({ video: null }), { sourcePath: SRC, outPath: OUT }),
    ).toThrowError(
      expect.objectContaining({ code: 'E_MEDIA_UNSUPPORTED', reason: 'no video stream' }),
    );
  });

  it('derives the half-second GOP from the exact rational', () => {
    const cases = [
      [{ num: 30000, den: 1001 }, '15'],
      [{ num: 24000, den: 1001 }, '12'],
      [{ num: 25, den: 1 }, '13'],
      [{ num: 30, den: 1 }, '15'],
      [{ num: 60, den: 1 }, '30'],
    ] as const;
    for (const [fps, expected] of cases) {
      const args = buildProxyArgs(probeWith({ video: videoWith({ fps: { ...fps } }) }), {
        sourcePath: SRC,
        outPath: OUT,
      });
      expect(gopOf(args)).toBe(expected);
      expect(args[args.indexOf('-keyint_min') + 1]).toBe(expected);
    }
  });
});

describe('assertProxyMatches', () => {
  it('accepts an exact one-frame duration difference', () => {
    expect(() => assertProxyMatches(source25(), proxy25({ durationUs: 10_040_000 }))).not.toThrow();
  });

  it('rejects a proxy taller than 720', () => {
    expect(() =>
      assertProxyMatches(source25(), proxy25({ video: videoWith({ width: 1280, height: 721 }) })),
    ).toThrowError(
      expect.objectContaining({ code: 'E_RENDER_FAILED', reason: 'height exceeds 720' }),
    );
  });

  it('rejects an fps mismatch and a variable frame rate proxy', () => {
    expect(() =>
      assertProxyMatches(
        source25(),
        proxy25({ video: videoWith({ width: 1280, height: 720, fps: { num: 30, den: 1 } }) }),
      ),
    ).toThrowError(expect.objectContaining({ code: 'E_RENDER_FAILED', reason: 'fps mismatch' }));
    expect(() =>
      assertProxyMatches(
        source25(),
        proxy25({
          video: videoWith({ width: 1280, height: 720, fps: { num: 25, den: 1 }, isVfr: true }),
        }),
      ),
    ).toThrowError(
      expect.objectContaining({ code: 'E_RENDER_FAILED', reason: 'variable frame rate' }),
    );
  });

  it('rejects a two-frame duration drift and a missing proxy video stream', () => {
    expect(() => assertProxyMatches(source25(), proxy25({ durationUs: 10_080_000 }))).toThrowError(
      expect.objectContaining({ code: 'E_RENDER_FAILED', reason: 'duration drift' }),
    );
    expect(() => assertProxyMatches(source25(), proxy25({ video: null }))).toThrowError(
      expect.objectContaining({ code: 'E_RENDER_FAILED', reason: 'proxy has no video stream' }),
    );
  });

  it('skips the duration check when the source duration is unknown', () => {
    expect(() =>
      assertProxyMatches(source25(0), proxy25({ durationUs: 99_000_000 })),
    ).not.toThrow();
  });
});

describe('mapProxyFailure', () => {
  it('classifies FFmpeg stderr without leaking it', () => {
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
      const error = mapProxyFailure(stderr, 1);
      expect(error).toMatchObject({ code, reason: 'ffmpeg exit 1' });
      expect(error.message).not.toContain(stderr);
      expect(error.message).not.toContain('clips');
    }
  });
});

describe('makeProxy without FFmpeg', () => {
  const dirs: string[] = [];
  const tempDir = async (): Promise<string> => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ave proxy 目录-'));
    dirs.push(dir);
    return dir;
  };
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it('rejects a missing source before spawning', async () => {
    const dir = await tempDir();
    const out = path.join(dir, 'proxy 输出.mp4');
    await expect(makeProxy(path.join(dir, 'missing 源.mp4'), out)).rejects.toMatchObject({
      code: 'E_MEDIA_MISSING',
    });
    await expect(stat(`${out}.tmp`)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a missing output directory without creating it', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'source.mp4');
    await writeFile(source, 'not media');
    const out = path.join(dir, 'missing 输出', 'proxy.mp4');
    await expect(makeProxy(source, out)).rejects.toMatchObject({
      code: 'E_INTERNAL',
      reason: 'output directory missing',
    });
    await expect(stat(path.dirname(out))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('maps a missing FFmpeg binary and emits start progress', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'source.mp4');
    await writeFile(source, 'not media');
    const out = path.join(dir, 'proxy.mp4');
    const progress: number[] = [];
    await expect(
      makeProxy(source, out, {
        probe: probeWith(),
        ffmpegPath: path.join(dir, 'missing ffmpeg.exe'),
        onProgress: (value) => progress.push(value),
      }),
    ).rejects.toMatchObject({ code: 'E_BINARY_MISSING' });
    expect(progress).toEqual([0]);
    await expect(stat(`${out}.tmp`)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects an audio-only source before spawning', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'source.mp4');
    await writeFile(source, 'not media');
    const out = path.join(dir, 'proxy.mp4');
    await expect(
      makeProxy(source, out, { probe: probeWith({ video: null }) }),
    ).rejects.toMatchObject({ code: 'E_MEDIA_UNSUPPORTED', reason: 'no video stream' });
    await expect(stat(`${out}.tmp`)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a pre-aborted call and leaves no temp file', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'source.mp4');
    await writeFile(source, 'not media');
    const out = path.join(dir, 'proxy.mp4');
    const controller = new AbortController();
    controller.abort();
    await expect(
      makeProxy(source, out, { signal: controller.signal, probe: probeWith() }),
    ).rejects.toMatchObject({ code: 'E_CANCELLED' });
    await expect(stat(`${out}.tmp`)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('removes a stale temp file and cleans up after a non-zero exit', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'source.mp4');
    await writeFile(source, 'not media');
    const out = path.join(dir, 'proxy.mp4');
    await writeFile(`${out}.tmp`, 'stale');
    const progress: number[] = [];
    const error = await makeProxy(source, out, {
      probe: probeWith(),
      ffmpegPath: process.execPath,
      onProgress: (value) => progress.push(value),
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code: 'E_RENDER_FAILED',
      reason: expect.stringMatching(/^ffmpeg exit \d+$/),
    });
    expect((error as Error).message).not.toMatch(/bad option|node\.exe|source\.mp4/i);
    expect(progress[0]).toBe(0);
    await expect(stat(`${out}.tmp`)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 20_000);
});
