import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AveError } from '@ave/schema';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  extractAsrAudio,
  planAudioChunks,
  resolveFfmpegPath,
  resolveFfprobePath,
  splitAudio,
  type EnergyMap,
  type SplitAudioChunk,
} from '../src/index';

const fakeFs = vi.hoisted(() => ({ writeErrorCode: undefined as string | undefined }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      const code = fakeFs.writeErrorCode;
      if (code !== undefined) {
        const error = new Error('fake write failure') as NodeJS.ErrnoException;
        error.code = code;
        throw error;
      }
      return actual.writeFile(...args);
    },
  };
});

const BYTES_PER_MS = 32;
const bytesForUs = (us: number): number => Math.ceil((us * BYTES_PER_MS) / 1000);
const byteOffset = (us: number): number => Math.floor((us * BYTES_PER_MS) / 1000);
const rejects = (promise: Promise<unknown>, expected: Record<string, unknown>): Promise<void> =>
  expect(promise).rejects.toMatchObject(expected);
const dirs: string[] = [];
const tempDir = async (prefix = 'ave split 测试-'): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function expectAveError(run: () => unknown, expected: { code: string; reason?: string }): AveError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(AveError);
    expect(error).toMatchObject(expected);
    return error as AveError;
  }
  throw new Error('expected an AveError');
}

function energyMapFor(
  durationUs: number,
  base = -100,
  ranges: readonly { startMs: number; endMs: number; value: number }[] = [],
): EnergyMap {
  const values = new Array<number>(Math.ceil(durationUs / 10_000)).fill(base);
  for (const range of ranges) {
    const start = Math.floor((range.startMs * 1000) / 10_000);
    const end = Math.ceil((range.endMs * 1000) / 10_000);
    for (let index = start; index < Math.min(end, values.length); index += 1) {
      values[index] = range.value;
    }
  }
  return { sampleRate: 8000, windowMs: 10, values };
}

function pcm(durationUs: number, seed = 1): Buffer {
  const data = Buffer.alloc(bytesForUs(durationUs));
  for (let index = 0; index < data.length; index += 1) {
    data[index] = (index * 37 + seed) % 256;
  }
  return data;
}

function tonePcm(durationUs: number): Buffer {
  const samples = Math.floor((durationUs * 16_000) / 1_000_000);
  const data = Buffer.alloc(samples * 2);
  for (let index = 0; index < samples; index += 1) {
    const sample = Math.round(12_000 * Math.sin((2 * Math.PI * 440 * index) / 16_000));
    data.writeInt16LE(sample, index * 2);
  }
  return data;
}

interface WavOptions {
  format?: number;
  channels?: number;
  sampleRate?: number;
  bits?: number;
  extraChunks?: Buffer;
  dataSize?: number;
  riffId?: string;
  waveId?: string;
}

function canonicalHeader(dataSize: number): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16_000, 24);
  header.writeUInt32LE(32_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataSize, 40);
  return header;
}

function buildWav(data: Buffer, options: WavOptions = {}): Buffer {
  const format = options.format ?? 1;
  const channels = options.channels ?? 1;
  const sampleRate = options.sampleRate ?? 16_000;
  const bits = options.bits ?? 16;
  const blockAlign = channels * (bits / 8);
  const fmt = Buffer.alloc(24);
  fmt.write('fmt ', 0, 'ascii');
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(format, 8);
  fmt.writeUInt16LE(channels, 10);
  fmt.writeUInt32LE(sampleRate, 12);
  fmt.writeUInt32LE(sampleRate * blockAlign, 16);
  fmt.writeUInt16LE(blockAlign, 20);
  fmt.writeUInt16LE(bits, 22);
  const dataHeader = Buffer.alloc(8);
  dataHeader.write('data', 0, 'ascii');
  dataHeader.writeUInt32LE(options.dataSize ?? data.length, 4);
  const body = Buffer.concat([fmt, options.extraChunks ?? Buffer.alloc(0), dataHeader, data]);
  const header = Buffer.alloc(12);
  header.write(options.riffId ?? 'RIFF', 0, 'ascii');
  header.writeUInt32LE(body.length, 4);
  header.write(options.waveId ?? 'WAVE', 8, 'ascii');
  return Buffer.concat([header, body]);
}

function listChunk(text: string): Buffer {
  const payload = Buffer.from(`INFOISFT${text}`, 'utf8');
  const chunk = Buffer.alloc(8 + payload.length + (payload.length % 2));
  chunk.write('LIST', 0, 'ascii');
  chunk.writeUInt32LE(payload.length, 4);
  payload.copy(chunk, 8);
  return chunk;
}

interface ParsedWav {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  dataOffset: number;
  dataBytes: number;
  durationUs: number;
  data: Buffer;
}

function parseWav(buffer: Buffer): ParsedWav {
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('not RIFF/WAVE');
  }
  let fmt:
    | { audioFormat: number; channels: number; sampleRate: number; bitsPerSample: number }
    | undefined;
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
      if (fmt === undefined) throw new Error('data before fmt');
      const dataBytes = Math.min(size, buffer.length - body);
      return {
        ...fmt,
        dataOffset: body,
        dataBytes,
        durationUs: Math.floor((dataBytes * 1_000_000) / 32_000),
        data: buffer.subarray(body, body + dataBytes),
      };
    }
    offset = body + size + (size % 2);
  }
  throw new Error('missing fmt or data');
}

async function assertChunkAt(chunk: SplitAudioChunk, source: ParsedWav): Promise<void> {
  const output = parseWav(await readFile(chunk.path));
  expect(output).toMatchObject({
    audioFormat: 1,
    channels: 1,
    sampleRate: 16_000,
    bitsPerSample: 16,
  });
  expect(output.durationUs).toBe(chunk.endUs - chunk.startUs);
  const start = byteOffset(chunk.startUs);
  const end = chunk.coreEndUs === source.durationUs ? source.dataBytes : byteOffset(chunk.endUs);
  expect(output.dataBytes).toBe(end - start);
  expect(output.data.equals(source.data.subarray(start, end))).toBe(true);
}

describe('planAudioChunks', () => {
  it('returns one chunk at the exact maxBytes boundary including the 44-byte header', () => {
    const maxBytes = 44 + 320 * 100;
    expect(planAudioChunks(1_000_000, { maxBytes })).toEqual([
      { startUs: 0, endUs: 1_000_000, coreStartUs: 0, coreEndUs: 1_000_000 },
    ]);
    const split = planAudioChunks(1_000_000, {
      maxBytes: maxBytes - 1,
      minChunkMs: 100,
      energyMap: energyMapFor(1_000_000),
    });
    expect(split.length).toBeGreaterThan(1);
    for (const chunk of split) {
      expect(44 + bytesForUs(chunk.endUs - chunk.startUs)).toBeLessThanOrEqual(maxBytes - 1);
    }
  });

  it('enforces maxDurationUs on every chunk', () => {
    const duration = 10_000_000;
    const plan = planAudioChunks(duration, {
      maxDurationUs: 3_000_000,
      energyMap: energyMapFor(duration),
    });
    expect(plan.length).toBeGreaterThan(1);
    for (const chunk of plan) {
      expect(chunk.endUs - chunk.startUs).toBeLessThanOrEqual(3_000_000);
    }
  });

  it('picks the latest qualifying silence run and cuts at its midpoint', () => {
    const duration = 10_000_000;
    const map = energyMapFor(duration, -100, [
      { startMs: 2000, endMs: 2600, value: -1200 },
      { startMs: 3500, endMs: 3900, value: -1200 },
      { startMs: 4500, endMs: 4700, value: -1200 },
    ]);
    const plan = planAudioChunks(duration, { maxDurationUs: 5_000_000, energyMap: map });
    expect(plan[0]).toMatchObject({
      startUs: 0,
      endUs: 3_700_000,
      coreStartUs: 0,
      coreEndUs: 3_700_000,
    });
    expect(plan[1]?.coreStartUs).toBe(3_700_000);
  });

  it('falls back to the lowest-energy window with overlap on both sides', () => {
    const duration = 3_000_000;
    const map = energyMapFor(duration, -100, [{ startMs: 1500, endMs: 1510, value: -1200 }]);
    const plan = planAudioChunks(duration, {
      maxDurationUs: 2_000_000,
      maxBytes: 44 + 320 * 200,
      energyMap: map,
    });
    expect(plan).toHaveLength(2);
    expect(plan[0]).toMatchObject({
      startUs: 0,
      endUs: 1_750_000,
      coreStartUs: 0,
      coreEndUs: 1_500_000,
    });
    expect(plan[1]).toMatchObject({
      startUs: 1_250_000,
      endUs: 3_000_000,
      coreStartUs: 1_500_000,
      coreEndUs: 3_000_000,
    });
  });

  it('clamps fallback overlap to maxDurationUs and maxBytes', () => {
    const duration = 3_000_000;
    const map = energyMapFor(duration, -100, [{ startMs: 1500, endMs: 1510, value: -1200 }]);
    const durationLimited = planAudioChunks(duration, {
      maxDurationUs: 1_700_000,
      maxBytes: 44 + 320 * 200,
      energyMap: map,
    });
    expect(durationLimited[0]).toMatchObject({ endUs: 1_700_000, coreEndUs: 1_500_000 });
    expect(durationLimited[1]).toMatchObject({ startUs: 1_300_000, coreStartUs: 1_500_000 });
    const maxBytes = 44 + bytesForUs(1_510_000);
    const byteLimited = planAudioChunks(duration, { maxBytes, energyMap: map });
    expect(byteLimited[0]).toMatchObject({ endUs: 1_510_000, coreEndUs: 1_500_000 });
    expect(byteLimited[1]).toMatchObject({ startUs: 1_490_000, coreStartUs: 1_500_000 });
    const cases = [
      { plan: durationLimited, maxBytes: 44 + 320 * 200, maxDurationUs: 1_700_000 },
      { plan: byteLimited, maxBytes, maxDurationUs: Number.POSITIVE_INFINITY },
    ];
    for (const item of cases) {
      for (const chunk of item.plan) {
        expect(44 + bytesForUs(chunk.endUs - chunk.startUs)).toBeLessThanOrEqual(item.maxBytes);
        expect(chunk.endUs - chunk.startUs).toBeLessThanOrEqual(item.maxDurationUs);
      }
    }
  });

  it('keeps cores contiguous and never merges a short tail past a ceiling', () => {
    const duration = 5_050_000;
    const plan = planAudioChunks(duration, {
      maxDurationUs: 2_000_000,
      energyMap: energyMapFor(duration),
    });
    expect(plan.length).toBeGreaterThan(2);
    expect(plan[0]?.coreStartUs).toBe(0);
    expect(plan.at(-1)?.coreEndUs).toBe(duration);
    for (let index = 1; index < plan.length; index += 1) {
      expect(plan[index]?.coreStartUs).toBe(plan[index - 1]?.coreEndUs);
    }
    for (const chunk of plan) {
      expect(chunk.coreEndUs - chunk.coreStartUs).toBeLessThanOrEqual(2_000_000);
    }
    const maxBytes = 44 + 320 * 100;
    const byteTail = planAudioChunks(1_010_000, {
      maxBytes,
      energyMap: energyMapFor(1_010_000),
    });
    expect(byteTail).toHaveLength(2);
    for (const chunk of byteTail) {
      expect(44 + bytesForUs(chunk.endUs - chunk.startUs)).toBeLessThanOrEqual(maxBytes);
    }
  });

  it('rejects invalid options and energy maps as E_INTERNAL without leaking values', () => {
    const duration = 1_000_000;
    const valid = energyMapFor(duration);
    const cases: (() => unknown)[] = [
      () => planAudioChunks(duration, { maxBytes: 44 + 320 }),
      () => planAudioChunks(duration, { maxBytes: Number.NaN }),
      () => planAudioChunks(duration, { maxDurationUs: 0 }),
      () => planAudioChunks(duration, { maxDurationUs: Number.POSITIVE_INFINITY }),
      () => planAudioChunks(duration, { silenceThresholdDb: Number.NaN }),
      () => planAudioChunks(duration, { minSilenceMs: 0 }),
      () => planAudioChunks(duration, { searchWindowMs: 0 }),
      () => planAudioChunks(duration, { fallbackOverlapMs: -1 }),
      () => planAudioChunks(duration, { minChunkMs: 0 }),
      () => planAudioChunks(2_000_000, { maxDurationUs: 1_000_000, minChunkMs: 1_500 }),
      () => planAudioChunks(duration, { maxBytes: 44 + 320 * 50, minChunkMs: 1_000 }),
      () =>
        planAudioChunks(duration, {
          energyMap: { ...valid, sampleRate: 16_000 } as unknown as EnergyMap,
        }),
      () =>
        planAudioChunks(duration, {
          energyMap: { ...valid, windowMs: 20 } as unknown as EnergyMap,
        }),
      () =>
        planAudioChunks(duration, {
          energyMap: { ...valid, values: [...valid.values.slice(1), 1.5] },
        }),
      () =>
        planAudioChunks(duration, {
          energyMap: { ...valid, values: [...valid.values.slice(1), -1201] },
        }),
      () => planAudioChunks(duration, { energyMap: { ...valid, values: valid.values.slice(1) } }),
    ];
    for (const run of cases) {
      const error = expectAveError(run, { code: 'E_INTERNAL' });
      expect(error.message).not.toContain('NaN');
      expect(error.reason ?? '').not.toContain('NaN');
    }
  });
});

describe('splitAudio WAV parsing', () => {
  it('round-trips a canonical header and skips LIST/INFO chunks before data', async () => {
    const dir = await tempDir();
    const outDir = path.join(dir, 'out');
    await mkdir(outDir);
    const data = pcm(200_000);
    const source = path.join(dir, 'asr 音频.wav');
    await writeFile(source, buildWav(data, { extraChunks: listChunk('encoder 测试') }));
    const chunks = await splitAudio(source, outDir, {
      maxBytes: 44 + data.length,
      energyMap: energyMapFor(200_000),
    });
    expect(chunks).toHaveLength(1);
    const output = await readFile(chunks[0]?.path ?? '');
    expect(output.subarray(0, 44)).toEqual(canonicalHeader(data.length));
    expect(output.subarray(44).equals(data)).toBe(true);
    expect(parseWav(output)).toMatchObject({
      audioFormat: 1,
      channels: 1,
      sampleRate: 16_000,
      bitsPerSample: 16,
      dataBytes: data.length,
    });
  });

  it('rejects non-PCM, stereo, 48 kHz, 8-bit, odd, zero and truncated WAVs', async () => {
    const dir = await tempDir();
    const outDir = path.join(dir, 'out');
    await mkdir(outDir);
    const cases: readonly (readonly [string, Buffer, string])[] = [
      ['non-PCM', buildWav(pcm(100_000), { format: 3 }), 'unsupported asr wav'],
      ['stereo', buildWav(pcm(100_000), { channels: 2 }), 'unsupported asr wav'],
      ['48 kHz', buildWav(pcm(100_000), { sampleRate: 48_000 }), 'unsupported asr wav'],
      ['8-bit', buildWav(pcm(100_000), { bits: 8 }), 'unsupported asr wav'],
      ['zero data', buildWav(Buffer.alloc(0)), 'no audio duration'],
      ['odd data', buildWav(Buffer.alloc(321)), 'invalid asr wav'],
      ['truncated', buildWav(pcm(100_000), { dataSize: 200_000 }), 'invalid asr wav'],
      ['not RIFF', buildWav(pcm(100_000), { riffId: 'RIFX' }), 'invalid asr wav'],
      ['not WAVE', buildWav(pcm(100_000), { waveId: 'AVI ' }), 'invalid asr wav'],
    ];
    for (const [name, buffer, reason] of cases) {
      const source = path.join(dir, `${name}.wav`);
      await writeFile(source, buffer);
      await rejects(splitAudio(source, outDir, { energyMap: energyMapFor(100_000) }), {
        code: 'E_MEDIA_UNSUPPORTED',
        reason,
      });
    }
    expect(await readdir(outDir)).toEqual([]);
  });
});

describe('splitAudio I/O', () => {
  it('writes exact PCM slices, valid headers, ceilings, atomic overwrite and stale cleanup', async () => {
    const dir = await tempDir();
    const outDir = path.join(dir, 'chunks 输出');
    await mkdir(outDir);
    const duration = 4_000_000;
    const data = pcm(duration);
    const source = path.join(dir, 'asr 音频.wav');
    await writeFile(source, buildWav(data));
    await writeFile(path.join(outDir, 'asr 音频.part-001.wav'), 'old one');
    await writeFile(path.join(outDir, 'asr 音频.part-002.wav'), 'old two');
    await writeFile(path.join(outDir, 'asr 音频.part-009.wav'), 'stale');
    await writeFile(path.join(outDir, 'asr 音频.part-010.wav'), 'stale');
    const maxBytes = 44 + 320 * 200;
    const progress: number[] = [];
    const chunks = await splitAudio(source, outDir, {
      maxBytes,
      maxDurationUs: 2_000_000,
      energyMap: energyMapFor(duration),
      onProgress: (value) => progress.push(value),
    });
    expect(
      chunks.map((chunk) => [chunk.startUs, chunk.endUs, chunk.coreStartUs, chunk.coreEndUs]),
    ).toEqual([
      [0, 2_000_000, 0, 1_990_000],
      [1_990_000, 3_990_000, 1_990_000, 3_980_000],
      [3_960_000, 4_000_000, 3_980_000, 4_000_000],
    ]);
    expect(chunks.map((chunk) => path.basename(chunk.path))).toEqual([
      'asr 音频.part-001.wav',
      'asr 音频.part-002.wav',
      'asr 音频.part-003.wav',
    ]);
    const sourceWav = parseWav(await readFile(source));
    for (const chunk of chunks) {
      expect((await stat(chunk.path)).size).toBeLessThanOrEqual(maxBytes);
      await assertChunkAt(chunk, sourceWav);
    }
    expect((await readdir(outDir)).sort()).toEqual([
      'asr 音频.part-001.wav',
      'asr 音频.part-002.wav',
      'asr 音频.part-003.wav',
    ]);
    expect(progress[0]).toBe(0);
    expect(progress.at(-1)).toBe(1);
    expect(progress.filter((value) => value === 1)).toHaveLength(1);
    expect(progress.slice(0, -1).every((value) => value >= 0 && value < 1)).toBe(true);
    expect(progress).toEqual([...progress].sort((left, right) => left - right));
  });

  it('rejects pre-abort, mid-write abort and pre-rename abort without finals or tmp', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'asr.wav');
    await writeFile(source, buildWav(pcm(4_000_000)));
    const outDir = path.join(dir, 'out');
    await mkdir(outDir);
    const base = {
      maxBytes: 44 + 320 * 200,
      maxDurationUs: 2_000_000,
      energyMap: energyMapFor(4_000_000),
    };
    await rejects(splitAudio(source, outDir, { ...base, signal: AbortSignal.abort() }), {
      code: 'E_CANCELLED',
    });
    expect(await readdir(outDir)).toEqual([]);
    const midWrite = new AbortController();
    await rejects(
      splitAudio(source, outDir, {
        ...base,
        signal: midWrite.signal,
        onProgress: (value) => {
          if (value > 0.5) midWrite.abort();
        },
      }),
      { code: 'E_CANCELLED' },
    );
    expect(await readdir(outDir)).toEqual([]);
    const preRename = new AbortController();
    await rejects(
      splitAudio(source, outDir, {
        ...base,
        signal: preRename.signal,
        onProgress: (value) => {
          if (value >= 0.9) preRename.abort();
        },
      }),
      { code: 'E_CANCELLED' },
    );
    expect(await readdir(outDir)).toEqual([]);
  });

  it('validates paths, output directory, source and options before writing', async () => {
    const dir = await tempDir();
    const outDir = path.join(dir, 'out');
    await mkdir(outDir);
    const source = path.join(dir, 'asr.wav');
    await writeFile(source, buildWav(pcm(100_000)));
    await rejects(splitAudio('   ', outDir), { code: 'E_INTERNAL', reason: 'source path missing' });
    await rejects(splitAudio(source, '   '), {
      code: 'E_INTERNAL',
      reason: 'output directory missing',
    });
    const missingOut = path.join(dir, 'missing');
    await rejects(splitAudio(source, missingOut, { energyMap: energyMapFor(100_000) }), {
      code: 'E_INTERNAL',
      reason: 'output directory missing',
    });
    await expect(stat(missingOut)).rejects.toMatchObject({ code: 'ENOENT' });
    const missingSource = path.join(dir, 'missing.wav');
    await rejects(splitAudio(missingSource, outDir, { energyMap: energyMapFor(100_000) }), {
      code: 'E_MEDIA_MISSING',
    });
    await rejects(splitAudio(outDir, outDir, { energyMap: energyMapFor(100_000) }), {
      code: 'E_MEDIA_MISSING',
    });
    await rejects(splitAudio(source, outDir, { maxBytes: 44 + 320 }), {
      code: 'E_INTERNAL',
      reason: 'invalid split options',
    });
    expect(await readdir(outDir)).toEqual([]);
  });

  it('supports spaces and Devanagari in source and output paths', async () => {
    const dir = await tempDir();
    const sourceDir = path.join(dir, 'source 源');
    const outDir = path.join(dir, 'chunks 输出 भाग');
    await mkdir(sourceDir);
    await mkdir(outDir);
    const source = path.join(sourceDir, 'asr 音频 फ़ाइल.wav');
    const duration = 1_000_000;
    await writeFile(source, buildWav(pcm(duration)));
    const chunks = await splitAudio(source, outDir, {
      maxBytes: 44 + 320 * 50,
      minChunkMs: 100,
      energyMap: energyMapFor(duration),
    });
    expect(chunks.length).toBeGreaterThan(1);
    const sourceWav = parseWav(await readFile(source));
    for (const chunk of chunks) {
      expect(path.dirname(chunk.path)).toBe(outDir);
      expect(path.basename(chunk.path)).toMatch(/^asr 音频 फ़ाइल\.part-\d{3}\.wav$/);
      await assertChunkAt(chunk, sourceWav);
    }
    const names = await readdir(outDir);
    expect(names).toHaveLength(chunks.length);
    expect(names.some((name) => name.endsWith('.tmp'))).toBe(false);
  });

  it('rejects a mismatched energy map before writing', async () => {
    const dir = await tempDir();
    const outDir = path.join(dir, 'out');
    await mkdir(outDir);
    const source = path.join(dir, 'asr.wav');
    await writeFile(source, buildWav(pcm(1_000_000)));
    await rejects(
      splitAudio(source, outDir, {
        energyMap: { ...energyMapFor(1_000_000), values: energyMapFor(2_000_000).values },
      }),
      { code: 'E_INTERNAL', reason: 'invalid energy map' },
    );
    expect(await readdir(outDir)).toEqual([]);
  });

  it('maps ENOSPC to E_DISK_SPACE without leaking the path', async () => {
    const dir = await tempDir();
    const outDir = path.join(dir, 'out');
    await mkdir(outDir);
    const source = path.join(dir, 'asr secret.wav');
    await writeFile(source, buildWav(pcm(100_000)));
    fakeFs.writeErrorCode = 'ENOSPC';
    try {
      const error = await splitAudio(source, outDir, {
        energyMap: energyMapFor(100_000),
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(AveError);
      expect(error).toMatchObject({
        code: 'E_DISK_SPACE',
        message: 'Not enough free space on the disk.',
      });
      expect((error as Error).message).not.toContain('asr secret.wav');
      expect((error as AveError).reason ?? '').not.toContain('asr secret.wav');
      expect(await readdir(outDir)).toEqual([]);
    } finally {
      fakeFs.writeErrorCode = undefined;
    }
  });
});

const FIXTURES = path.resolve(import.meta.dirname, '../../../fixtures/generated');
const LIVE =
  existsSync(resolveFfmpegPath()) &&
  existsSync(resolveFfprobePath()) &&
  existsSync(path.join(FIXTURES, 'speech_like_60s.mp4'));
const fixture = (name: string): string => path.join(FIXTURES, name);

describe.skipIf(!LIVE)('live splitAudio', () => {
  it('splits extracted speech into <= 1 MB chunks at the 30-31 s silence', async () => {
    const dir = await tempDir('ave split live 测试-');
    const wavPath = path.join(dir, 'asr 音频.wav');
    await extractAsrAudio(fixture('speech_like_60s.mp4'), wavPath);
    const outDir = path.join(dir, 'chunks 输出');
    await mkdir(outDir);
    const progress: number[] = [];
    const chunks = await splitAudio(wavPath, outDir, {
      maxBytes: 1_000_000,
      onProgress: (value) => progress.push(value),
    });
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    const sourceWav = parseWav(await readFile(wavPath));
    expect(chunks[0]?.coreStartUs).toBe(0);
    expect(chunks.at(-1)?.coreEndUs).toBe(sourceWav.durationUs);
    for (let index = 1; index < chunks.length; index += 1) {
      expect(chunks[index]?.coreStartUs).toBe(chunks[index - 1]?.coreEndUs);
    }
    const cut = chunks[0]?.coreEndUs ?? 0;
    expect(cut).toBeGreaterThanOrEqual(30_000_000);
    expect(cut).toBeLessThanOrEqual(31_000_000);
    for (const chunk of chunks) {
      expect((await stat(chunk.path)).size).toBeLessThanOrEqual(1_000_000);
      await assertChunkAt(chunk, sourceWav);
    }
    expect(progress[0]).toBe(0);
    expect(progress.at(-1)).toBe(1);
    expect(progress.filter((value) => value === 1)).toHaveLength(1);
    expect(progress.slice(0, -1).every((value) => value >= 0 && value < 1)).toBe(true);
    expect(progress).toEqual([...progress].sort((left, right) => left - right));
    const names = await readdir(outDir);
    expect(names).toHaveLength(chunks.length);
    expect(names.some((name) => name.endsWith('.tmp'))).toBe(false);
  }, 180_000);

  it('falls back to overlapping cuts on a constant tone with a real energy map', async () => {
    const dir = await tempDir('ave split tone 测试-');
    const outDir = path.join(dir, 'out');
    await mkdir(outDir);
    const source = path.join(dir, 'tone 440.wav');
    await writeFile(source, buildWav(tonePcm(2_000_000)));
    const maxBytes = 44 + 320 * 110;
    const chunks = await splitAudio(source, outDir, { maxBytes });
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    const sourceWav = parseWav(await readFile(source));
    expect(chunks[0]?.coreStartUs).toBe(0);
    expect(chunks.at(-1)?.coreEndUs).toBe(sourceWav.durationUs);
    for (let index = 1; index < chunks.length; index += 1) {
      expect(chunks[index]?.coreStartUs).toBe(chunks[index - 1]?.coreEndUs);
    }
    expect(chunks.some((chunk) => chunk.startUs < chunk.coreStartUs)).toBe(true);
    expect(chunks.some((chunk) => chunk.endUs > chunk.coreEndUs)).toBe(true);
    for (const chunk of chunks) {
      expect((await stat(chunk.path)).size).toBeLessThanOrEqual(maxBytes);
      await assertChunkAt(chunk, sourceWav);
    }
    expect((await readdir(outDir)).some((name) => name.endsWith('.tmp'))).toBe(false);
  }, 120_000);
});
