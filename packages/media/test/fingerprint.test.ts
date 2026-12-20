import { createHash } from 'node:crypto';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fingerprint, fullHash } from '../src/index';

const MiB = 1024 * 1024;
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'ave fingerprint '));
  dirs.push(dir);
  return dir;
}

async function write(dir: string, name: string, content: Buffer): Promise<string> {
  const file = path.join(dir, name);
  await writeFile(file, content);
  return file;
}

function pattern(size: number): Buffer {
  const buffer = Buffer.allocUnsafe(size);
  for (let index = 0; index < size; index += 1) buffer[index] = index % 251;
  return buffer;
}

function sha256(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/** Independent statement of the PRD layout: size text, then whole file or three 1 MiB windows. */
function expectedFingerprint(content: Buffer): string {
  const hash = createHash('sha256').update(String(content.length), 'utf8');
  if (content.length < 3 * MiB) {
    hash.update(content);
  } else {
    const middleStart = Math.floor((content.length - MiB) / 2);
    for (const start of [0, middleStart, content.length - MiB]) {
      hash.update(content.subarray(start, start + MiB));
    }
  }
  return hash.digest('hex');
}

describe('fingerprint', () => {
  it('pins the size + first/middle/last 1 MiB layout and is stable', async () => {
    const dir = await tempDir();
    const content = pattern(4 * MiB + 123);
    const file = await write(dir, 'sample.mp4', content);
    const value = await fingerprint(file);
    expect(value).toBe(expectedFingerprint(content));
    expect(value).toMatch(/^[0-9a-f]{64}$/);
    expect(await fingerprint(file)).toBe(value);
  }, 15_000);

  it('hashes the whole file below 3 MiB, including the size text', async () => {
    const dir = await tempDir();
    const content = Buffer.from('small media content');
    const file = await write(dir, 'small.mp4', content);
    const expected = sha256(Buffer.concat([Buffer.from(String(content.length)), content]));
    expect(await fingerprint(file)).toBe(expected);
  });

  it('handles empty and one-byte files deterministically', async () => {
    const dir = await tempDir();
    const empty = await write(dir, 'empty.mp4', Buffer.alloc(0));
    const one = await write(dir, 'one.mp4', Buffer.from([0x7f]));
    expect(await fingerprint(empty)).toBe(sha256(Buffer.from('0')));
    expect(await fingerprint(one)).toBe(
      sha256(Buffer.concat([Buffer.from('1'), Buffer.from([0x7f])])),
    );
    expect(await fullHash(empty)).toBe(sha256(Buffer.alloc(0)));
  });

  it('changes when a sampled byte in the head, middle or tail changes, or the size changes', async () => {
    const dir = await tempDir();
    const size = 4 * MiB;
    const original = pattern(size);
    const base = await fingerprint(await write(dir, 'base.bin', original));
    const middleStart = Math.floor((size - MiB) / 2);
    for (const [index, position] of [0, middleStart + 17, size - 1].entries()) {
      const changed = Buffer.from(original);
      changed[position] = (changed[position] ?? 0) ^ 0xff;
      expect(await fingerprint(await write(dir, `changed-${index}.bin`, changed))).not.toBe(base);
    }
    const truncated = await write(dir, 'truncated.bin', original.subarray(0, size - 1));
    expect(await fingerprint(truncated)).not.toBe(base);
  }, 15_000);

  it('intentionally ignores edits between windows while fullHash catches them', async () => {
    const dir = await tempDir();
    const size = 4 * MiB;
    const original = pattern(size);
    const changed = Buffer.from(original);
    const skipped = MiB + 4096;
    changed[skipped] = (changed[skipped] ?? 0) ^ 0xff;
    const before = await write(dir, 'before.bin', original);
    const after = await write(dir, 'after.bin', changed);
    expect(await fingerprint(after)).toBe(await fingerprint(before));
    expect(await fullHash(after)).not.toBe(await fullHash(before));
  });

  it('handles paths with spaces and non-ASCII characters', async () => {
    const dir = await tempDir();
    const content = Buffer.from('नमस्ते दोस्तों');
    const file = await write(dir, 'क्लिप with spaces.mp4', content);
    expect(await fingerprint(file)).toBe(expectedFingerprint(content));
    expect(await fullHash(file)).toBe(sha256(content));
  });
});

describe('fullHash', () => {
  it('streams the whole file and matches node:crypto for small and multi-chunk files', async () => {
    const dir = await tempDir();
    const small = Buffer.from('whole file hash');
    const large = pattern(4 * MiB + 123);
    expect(await fullHash(await write(dir, 'small.bin', small))).toBe(sha256(small));
    expect(await fullHash(await write(dir, 'large.bin', large))).toBe(sha256(large));
  });

  it('reports monotonic progress from 0 to 1', async () => {
    const dir = await tempDir();
    const content = pattern(2 * MiB);
    const file = await write(dir, 'progress.bin', content);
    const seen: number[] = [];
    expect(await fullHash(file, { onProgress: (progress) => seen.push(progress) })).toBe(
      sha256(content),
    );
    expect(seen[0]).toBe(0);
    expect(seen.at(-1)).toBe(1);
    expect(seen.length).toBeGreaterThan(2);
    for (const [index, progress] of seen.entries()) {
      expect(progress).toBeGreaterThanOrEqual(0);
      expect(progress).toBeLessThanOrEqual(1);
      if (index > 0) expect(progress).toBeGreaterThanOrEqual(seen[index - 1] ?? 0);
    }
  });

  it('maps missing files and directories to typed AveErrors', async () => {
    const dir = await tempDir();
    const missing = path.join(dir, 'missing नमस्ते.mp4');
    for (const operation of [fingerprint, fullHash]) {
      await expect(operation(missing)).rejects.toMatchObject({
        name: 'AveError',
        code: 'E_MEDIA_MISSING',
      });
      await expect(operation(dir)).rejects.toMatchObject({
        name: 'AveError',
        code: 'E_MEDIA_UNSUPPORTED',
      });
    }
  });

  it('cancels before and during streaming with E_CANCELLED', async () => {
    const dir = await tempDir();
    const file = await write(dir, 'cancel.bin', pattern(8 * MiB));
    const pre = new AbortController();
    pre.abort();
    await expect(fullHash(file, { signal: pre.signal })).rejects.toMatchObject({
      code: 'E_CANCELLED',
    });

    const mid = new AbortController();
    const progress: number[] = [];
    await expect(
      fullHash(file, {
        signal: mid.signal,
        onProgress: (value) => {
          progress.push(value);
          if (value > 0 && value < 1) mid.abort();
        },
      }),
    ).rejects.toMatchObject({ code: 'E_CANCELLED' });
    expect(progress.some((value) => value > 0 && value < 1)).toBe(true);
  });
});

describe('slow fingerprint benchmark', () => {
  it.skipIf(process.env.SLOW !== '1')(
    'fingerprints a 5 GB sparse file in under 2 s',
    async () => {
      const dir = await tempDir();
      const file = path.join(dir, 'sparse-5gb.bin');
      const handle = await open(file, 'w');
      try {
        await handle.truncate(5 * 1024 ** 3);
      } finally {
        await handle.close();
      }
      const started = performance.now();
      const value = await fingerprint(file);
      expect(value).toMatch(/^[0-9a-f]{64}$/);
      expect(performance.now() - started).toBeLessThan(2000);
    },
    60_000,
  );
});
