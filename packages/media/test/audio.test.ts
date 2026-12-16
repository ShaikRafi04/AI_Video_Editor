import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AveError } from '@ave/schema';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildAsrAudioArgs,
  extractAsrAudio,
  killTree,
  resolveFfmpegPath,
  resolveFfprobePath,
  type ProbeResult,
  type ProbeVideoStream,
} from '../src/index';
import type { ProcessOptions, ProcessResult } from '../src/process';

const SRC = path.join('media', 'source clip 源.mp4');
const OUT = path.join('out', 'audio 音频.wav');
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
const tempDir = async (prefix = 'ave asr 测试-'): Promise<string> => {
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
    runProcess: (
      command: string,
      args: readonly string[],
      options: ProcessOptions = {},
    ): Promise<ProcessResult> => {
      if (fake.script === undefined) return actual.runProcess(command, args, options);
      fake.calls.push({ command, args: [...args] });
      return actual.runProcess(process.execPath, ['-e', fake.script, '--', ...args], options);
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
afterEach(async () => {
  fake.script = undefined;
  fake.calls.length = 0;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('buildAsrAudioArgs', () => {
  it('builds the exact asr argv with spaces and non-ASCII paths', () => {
    expect(buildAsrAudioArgs(SRC, OUT)).toEqual([
      '-hide_banner',
      '-y',
      '-i',
      SRC,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'pcm_s16le',
      '-progress',
      'pipe:1',
      '-nostats',
      '-f',
      'wav',
      `${OUT}.tmp`,
    ]);
  });
});

describe('extractAsrAudio without FFmpeg', () => {
  it('runs preflight checks in order and rejects invalid sources', async () => {
    const dir = await tempDir();
    const missingSource = path.join(dir, 'missing.mp4');
    const out = path.join(dir, 'asr.wav');
    const missingFfmpeg = path.join(dir, 'missing-ffmpeg.exe');
    const controller = new AbortController();
    controller.abort();
    await rejects(extractAsrAudio(missingSource, '   ', { signal: controller.signal }), {
      code: 'E_CANCELLED',
    });
    await rejects(extractAsrAudio(missingSource, '   '), {
      code: 'E_INTERNAL',
      reason: 'output path missing',
    });
    await rejects(extractAsrAudio(missingSource, out), { code: 'E_MEDIA_MISSING' });

    const source = path.join(dir, 'source.mp4');
    await writeFile(source, 'not media');
    const missingDir = path.join(dir, 'missing 输出');
    await rejects(
      extractAsrAudio(source, path.join(missingDir, 'asr.wav'), {
        probe: probeWith({ audio: null }),
      }),
      { code: 'E_INTERNAL', reason: 'output directory missing' },
    );
    await expect(stat(missingDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await rejects(
      extractAsrAudio(source, out, {
        probe: probeWith({ audio: null }),
        ffmpegPath: missingFfmpeg,
      }),
      { code: 'E_MEDIA_UNSUPPORTED', reason: 'no audio stream' },
    );
    await rejects(
      extractAsrAudio(source, out, {
        probe: probeWith({ durationUs: 0 }),
        ffmpegPath: missingFfmpeg,
      }),
      { code: 'E_MEDIA_UNSUPPORTED', reason: 'no audio duration' },
    );
    await rejects(
      extractAsrAudio(source, out, {
        probe: probeWith({ video: null }),
        ffmpegPath: missingFfmpeg,
      }),
      { code: 'E_BINARY_MISSING' },
    );
    expect(fake.calls).toEqual([]);
  });

  it('streams progress below 1, removes stale tmp, and overwrites atomically', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'source clip 源.mp4');
    const out = path.join(dir, 'asr 音频.wav');
    await writeFile(source, 'not media');
    await writeFile(out, 'old output');
    await writeFile(`${out}.tmp`, 'stale temp');
    const progress: number[] = [];
    const script = `
      const fs = require('node:fs');
      const out = process.argv.at(-1);
      if (fs.existsSync(out)) { process.stderr.write('stale tmp present\\n'); process.exit(9); }
      fs.writeFileSync(out, 'FAKE-WAV-BYTES');
      for (const us of [0, 12000000, 30000000, 60000000]) console.log('out_time_us=' + us);
    `;
    await fakeFfmpeg(script, () =>
      extractAsrAudio(source, out, {
        probe: probeWith(),
        ffmpegPath: 'C:\\ave\\ffmpeg.exe',
        onProgress: (value) => progress.push(value),
      }),
    );
    expect(fake.calls).toEqual([
      { command: 'C:\\ave\\ffmpeg.exe', args: buildAsrAudioArgs(source, out) },
    ]);
    expect(progress).toEqual([0, 0.2, 0.5, 0.99, 1]);
    expect(await readFile(out, 'utf8')).toBe('FAKE-WAV-BYTES');
    await expect(stat(`${out}.tmp`)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('maps non-zero exits without leaking stderr or paths and cleans tmp', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'source clip 源.mp4');
    const out = path.join(dir, 'asr.wav');
    await writeFile(source, 'not media');
    const cases = [
      {
        stderr: 'No space left on device C:\\secret\\source 源.mp4',
        code: 'E_DISK_SPACE',
        message: 'Not enough free space on the disk.',
      },
      {
        stderr: 'Conversion failed! C:\\secret\\source 源.mp4',
        code: 'E_RENDER_FAILED',
        message: 'The audio could not be extracted.',
      },
    ] as const;
    for (const item of cases) {
      const script = `
        const fs = require('node:fs');
        fs.writeFileSync(process.argv.at(-1), 'partial');
        console.error(${JSON.stringify(item.stderr)});
        process.exitCode = 7;
      `;
      const error = await fakeFfmpeg(script, () =>
        extractAsrAudio(source, out, { probe: probeWith() }).catch((caught: unknown) => caught),
      );
      expect(error).toBeInstanceOf(AveError);
      expect(error).toMatchObject({
        code: item.code,
        message: item.message,
        reason: 'ffmpeg exit 7',
      });
      const aveError = error as AveError;
      expect(aveError.message).not.toContain('secret');
      expect(aveError.message).not.toContain('source');
      expect(aveError.message).not.toContain('No space left');
      expect(aveError.message).not.toContain('Conversion failed');
      expect(aveError.reason ?? '').not.toContain('secret');
      await expect(stat(`${out}.tmp`)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(stat(out)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('kills the child on mid-run cancel and leaves no output or tmp residue', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'source.mp4');
    const out = path.join(dir, 'asr.wav');
    await writeFile(source, 'not media');
    const controller = new AbortController();
    let pid: number | undefined;
    const progress: number[] = [];
    const script = `
      const fs = require('node:fs');
      fs.writeFileSync(process.argv.at(-1), 'partial');
      console.log('out_time_us=12000000');
      setInterval(() => {}, 1000);
    `;
    let caught: unknown;
    try {
      caught = await fakeFfmpeg(script, () =>
        extractAsrAudio(source, out, {
          probe: probeWith(),
          signal: controller.signal,
          onSpawn: (spawned) => {
            pid = spawned;
          },
          onProgress: (value) => {
            progress.push(value);
            if (value >= 0.2) controller.abort();
          },
        }).catch((error: unknown) => error),
      );
    } finally {
      if (pid !== undefined) await killTree(pid);
    }
    expect(caught).toBeInstanceOf(AveError);
    expect(caught).toMatchObject({ code: 'E_CANCELLED' });
    expect(progress.slice(0, 2)).toEqual([0, 0.2]);
    expect(pid).toBeTypeOf('number');
    expect(await waitForDead(pid ?? 0)).toBe(true);
    expect(isAlive(pid ?? 0)).toBe(false);
    await expect(stat(out)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(`${out}.tmp`)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 20_000);
});

interface WavHeader {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  durationUs: number;
}

function parseWav(buffer: Buffer): WavHeader {
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('not a RIFF/WAVE file');
  }
  let fmt:
    | { audioFormat: number; channels: number; sampleRate: number; bitsPerSample: number }
    | undefined;
  let dataBytes = 0;
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ') {
      fmt = {
        audioFormat: buffer.readUInt16LE(body),
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        bitsPerSample: buffer.readUInt16LE(body + 14),
      };
    }
    if (id === 'data') {
      dataBytes = Math.min(size, buffer.length - body);
      break;
    }
    offset = body + size + (size % 2);
  }
  if (fmt === undefined || dataBytes === 0) throw new Error('missing fmt or data chunk');
  const bytesPerSecond = fmt.sampleRate * fmt.channels * (fmt.bitsPerSample / 8);
  return {
    ...fmt,
    durationUs: Math.round((dataBytes / bytesPerSecond) * 1_000_000),
  };
}

const FIXTURES = path.resolve(import.meta.dirname, '../../../fixtures/generated');
const REQUIRED = ['speech_like_60s.mp4', 'fps_25.mp4'];
const LIVE =
  existsSync(resolveFfmpegPath()) &&
  existsSync(resolveFfprobePath()) &&
  REQUIRED.every((name) => existsSync(path.join(FIXTURES, name)));
const fixture = (name: string): string => path.join(FIXTURES, name);

describe.skipIf(!LIVE)('live extractAsrAudio fixtures', () => {
  it('extracts speech_like_60s.mp4 to mono 16 kHz 16-bit PCM WAV with monotonic progress', async () => {
    const outDir = await tempDir('ave asr live 测试-');
    const out = path.join(outDir, 'asr.wav');
    const progress: number[] = [];
    await extractAsrAudio(fixture('speech_like_60s.mp4'), out, {
      onProgress: (value) => progress.push(value),
    });
    expect(progress[0]).toBe(0);
    expect(progress.at(-1)).toBe(1);
    expect(progress).toEqual([...progress].sort((left, right) => left - right));
    expect(progress.slice(0, -1).every((value) => value >= 0 && value < 1)).toBe(true);
    const wav = parseWav(await readFile(out));
    expect(wav).toMatchObject({
      audioFormat: 1,
      channels: 1,
      sampleRate: 16_000,
      bitsPerSample: 16,
    });
    expect(Math.abs(wav.durationUs - 60_000_000)).toBeLessThanOrEqual(50_000);
    expect(await readdir(outDir)).toEqual(['asr.wav']);
  }, 60_000);

  it('rejects the video-only fps_25.mp4 fixture with no audio stream', async () => {
    const dir = await tempDir('ave asr live 测试-');
    const out = path.join(dir, 'asr.wav');
    await rejects(extractAsrAudio(fixture('fps_25.mp4'), out), {
      code: 'E_MEDIA_UNSUPPORTED',
      reason: 'no audio stream',
    });
    await expect(stat(out)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(`${out}.tmp`)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 60_000);

  it('supports spaces and Devanagari in source and output paths', async () => {
    const dir = await tempDir('ave asr live 测试-');
    const sourceDir = path.join(dir, 'source 源');
    const outDir = path.join(dir, 'audio 输出 प्रॉक्सी');
    await mkdir(sourceDir);
    await mkdir(outDir);
    const source = path.join(sourceDir, 'clip फ़ाइल.mp4');
    await copyFile(fixture('speech_like_60s.mp4'), source);
    const out = path.join(outDir, 'asr 音频.wav');
    await extractAsrAudio(source, out);
    const wav = parseWav(await readFile(out));
    expect(wav).toMatchObject({
      audioFormat: 1,
      channels: 1,
      sampleRate: 16_000,
      bitsPerSample: 16,
    });
    expect(await readdir(outDir)).toEqual(['asr 音频.wav']);
  }, 120_000);

  it('cancels mid-run with a dead pid and no output or tmp residue', async () => {
    const dir = await tempDir('ave asr live 测试-');
    const out = path.join(dir, 'asr.wav');
    const controller = new AbortController();
    let pid: number | undefined;
    let fallback: ReturnType<typeof setTimeout> | undefined;
    const running = extractAsrAudio(fixture('speech_like_60s.mp4'), out, {
      signal: controller.signal,
      onSpawn: (spawned) => {
        pid = spawned;
        fallback = setTimeout(() => controller.abort(), 10);
      },
      onProgress: (value) => {
        if (value >= 0.2) controller.abort();
      },
    });
    let error: unknown;
    try {
      error = await running.catch((caught: unknown) => caught);
    } finally {
      if (fallback !== undefined) clearTimeout(fallback);
      if (pid !== undefined) await killTree(pid);
    }
    expect(error).toBeInstanceOf(AveError);
    expect(error).toMatchObject({ code: 'E_CANCELLED' });
    expect(pid).toBeTypeOf('number');
    expect(await waitForDead(pid ?? 0)).toBe(true);
    expect(isAlive(pid ?? 0)).toBe(false);
    await expect(stat(out)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(`${out}.tmp`)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 60_000);
});
