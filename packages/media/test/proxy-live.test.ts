import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AveError, framesToUs } from '@ave/schema';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveFfmpegPath, resolveFfprobePath } from '../src/binaries';
import { makeProxy, probe } from '../src/index';

const FIXTURES = path.resolve(import.meta.dirname, '../../../fixtures/generated');
const FFMPEG = resolveFfmpegPath();
const FFPROBE = resolveFfprobePath();
const LIVE =
  existsSync(FFMPEG) && existsSync(FFPROBE) && existsSync(path.join(FIXTURES, 'fps_2997.mp4'));
const fixture = (name: string): string => path.join(FIXTURES, name);
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const tempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ave proxy live 测试-'));
  dirs.push(dir);
  return dir;
};

const tempFiles = async (dir: string): Promise<string[]> =>
  (await readdir(dir)).filter((name) => name.endsWith('.tmp'));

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

/** Test-local packet read: argv array, shell false, never reused from production code. */
const readPackets = (
  file: string,
): Promise<{ packets?: { pts_time?: string; flags?: string }[] }> =>
  new Promise((resolve, reject) => {
    const child = spawn(
      FFPROBE,
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'packet=pts_time,flags',
        '-print_format',
        'json',
        file,
      ],
      { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0)
        resolve(JSON.parse(stdout) as { packets?: { pts_time?: string; flags?: string }[] });
      else reject(new Error(`ffprobe packets exit ${String(code)}: ${stderr}`));
    });
  });

const assertNoResidue = async (dir: string, outPath: string): Promise<void> => {
  expect(await tempFiles(dir)).toEqual([]);
  await expect(stat(outPath)).rejects.toMatchObject({ code: 'ENOENT' });
};

describe.skipIf(!LIVE)('live makeProxy fixtures', () => {
  it('builds a 720p CFR 30000/1001 proxy with monotonic progress and keyframes <= 534 ms', async () => {
    const dir = await tempDir();
    const out = path.join(dir, 'fps 2997 proxy.mp4');
    const source = await probe(fixture('fps_2997.mp4'));
    const sourceVideo = source.video;
    if (sourceVideo === null) throw new Error('fps_2997 has no video stream');

    const progress: number[] = [];
    const proxy = await makeProxy(fixture('fps_2997.mp4'), out, {
      onProgress: (value) => progress.push(value),
    });

    expect(progress[0]).toBe(0);
    expect(progress.at(-1)).toBe(1);
    expect(progress).toEqual([...progress].sort((left, right) => left - right));
    expect(proxy.video).toMatchObject({ fps: { num: 30000, den: 1001 }, isVfr: false });
    expect(proxy.video?.height).toBeLessThanOrEqual(720);
    expect(Math.abs(proxy.durationUs - source.durationUs)).toBeLessThanOrEqual(
      framesToUs(1, sourceVideo.fps),
    );

    const { packets = [] } = await readPackets(out);
    const keyframes = packets.flatMap((packet) => {
      const time = Number(packet.pts_time);
      return (packet.flags ?? '').includes('K') && Number.isFinite(time) ? [time] : [];
    });
    expect(keyframes.length).toBeGreaterThan(1);
    let maxGapUs = 0;
    for (let index = 1; index < keyframes.length; index += 1) {
      const gap = (keyframes[index] ?? 0) - (keyframes[index - 1] ?? 0);
      maxGapUs = Math.max(maxGapUs, Math.round(gap * 1_000_000));
    }
    expect(maxGapUs).toBeLessThanOrEqual(534_000);
    expect(await tempFiles(dir)).toEqual([]);
  }, 60_000);

  it('preserves AAC 48 kHz stereo and atomically overwrites the same output', async () => {
    const dir = await tempDir();
    const out = path.join(dir, 'speech proxy.mp4');
    const source = fixture('speech_like_60s.mp4');
    const expectedAudio = { sampleRate: 48000, channels: 2, codec: 'aac' };

    const first = await makeProxy(source, out);
    expect(first.audio).toEqual(expectedAudio);
    const second = await makeProxy(source, out);
    expect(second.audio).toEqual(expectedAudio);
    await expect(probe(out)).resolves.toMatchObject({
      durationUs: second.durationUs,
      audio: expectedAudio,
    });
    expect(await tempFiles(dir)).toEqual([]);
  }, 120_000);

  it('creates a video-only 25/1 proxy without audio', async () => {
    const dir = await tempDir();
    const out = path.join(dir, 'fps 25 proxy.mp4');
    const proxy = await makeProxy(fixture('fps_25.mp4'), out);
    expect(proxy.audio).toBeNull();
    expect(proxy.video?.fps).toEqual({ num: 25, den: 1 });
    expect(await tempFiles(dir)).toEqual([]);
  }, 60_000);

  it('autorotates rotated_10s to an upright portrait and clears rotation metadata', async () => {
    const dir = await tempDir();
    const out = path.join(dir, 'rotated proxy.mp4');
    const proxy = await makeProxy(fixture('rotated_10s.mp4'), out);
    const video = proxy.video;
    if (video === null) throw new Error('rotated proxy has no video stream');
    expect(video.width).toBeLessThan(video.height);
    expect(video.height).toBeLessThanOrEqual(720);
    expect(video.rotationDeg).toBe(0);
    expect(await tempFiles(dir)).toEqual([]);
  }, 60_000);

  it('produces a constant-frame-rate proxy from the VFR fixture', async () => {
    const dir = await tempDir();
    const out = path.join(dir, 'vfr proxy.mp4');
    const proxy = await makeProxy(fixture('vfr_30s.mp4'), out);
    expect(proxy.video?.isVfr).toBe(false);
    expect(await tempFiles(dir)).toEqual([]);
  }, 60_000);

  it('handles spaces and Devanagari in source and output paths', async () => {
    const dir = await tempDir();
    const source = path.join(dir, '源 clip फ़ाइल.mp4');
    const out = path.join(dir, 'proxy 输出 प्रॉक्सी.mp4');
    await copyFile(fixture('fps_25.mp4'), source);
    const proxy = await makeProxy(source, out);
    expect(proxy.video?.fps).toEqual({ num: 25, den: 1 });
    expect(proxy.video?.height).toBeLessThanOrEqual(720);
    expect(await tempFiles(dir)).toEqual([]);
  }, 60_000);

  it('cancels at >=20% progress with no output, no temp file and a dead pid', async () => {
    const dir = await tempDir();
    const out = path.join(dir, 'cancelled proxy.mp4');
    const controller = new AbortController();
    let pid: number | undefined;
    const running = makeProxy(fixture('speech_like_60s.mp4'), out, {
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
    await assertNoResidue(dir, out);
  }, 60_000);

  it('rejects a renamed text file without output or temp residue', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'not media 文本.mp4');
    const out = path.join(dir, 'broken proxy.mp4');
    await writeFile(source, 'this is not a video');
    await expect(makeProxy(source, out)).rejects.toMatchObject({ code: 'E_MEDIA_UNSUPPORTED' });
    await assertNoResidue(dir, out);
  }, 30_000);
});
