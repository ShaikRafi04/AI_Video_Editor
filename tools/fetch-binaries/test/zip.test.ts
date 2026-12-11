import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { extractZip } from '../src/zip.ts';
import { createZip } from './zip-fixture.ts';

const EOCD_SIGNATURE = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const CENTRAL_SIGNATURE = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
const tempDirs: string[] = [];

async function makeRoot(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'ave-zip-'));
  tempDirs.push(dir);
  return dir;
}

function findSignature(buffer: Buffer, signature: Buffer): number {
  const offset = buffer.indexOf(signature);
  if (offset < 0) throw new Error('fixture is missing an expected ZIP signature');
  return offset;
}

async function expectMissing(filePath: string): Promise<void> {
  await expect(stat(filePath)).rejects.toMatchObject({ code: 'ENOENT' });
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('ZIP extraction hardening', () => {
  it('rejects unsafe archive entry names without writing anything', async () => {
    const unsafeNames = [
      '../outside.txt',
      '/absolute.txt',
      'C:/drive.txt',
      '..\\backslash.txt',
      '',
      'nested/../../outside.txt',
    ];

    for (const name of unsafeNames) {
      const root = await makeRoot();
      const destination = path.join(root, 'extract');
      const archive = createZip([{ name, data: 'unsafe' }]);

      await expect(
        extractZip(archive, [{ from: name, to: 'safe.txt' }], destination),
      ).rejects.toThrow(/Invalid ZIP archive/);

      await expectMissing(destination);
      await expectMissing(path.join(root, 'outside.txt'));
    }
  });

  it('rejects unsafe extraction targets without writing outside the destination', async () => {
    const unsafeTargets = [
      '../outside.txt',
      'nested/../../outside.txt',
      '/absolute.txt',
      'C:/outside.txt',
      'C:\\outside.txt',
      '..\\outside.txt',
    ];

    for (const target of unsafeTargets) {
      const root = await makeRoot();
      const destination = path.join(root, 'extract');
      const archive = createZip([{ name: 'safe.txt', data: 'safe' }]);

      await expect(
        extractZip(archive, [{ from: 'safe.txt', to: target }], destination),
      ).rejects.toThrow(/Unsafe extraction target/);

      await expectMissing(destination);
      await expectMissing(path.join(root, 'outside.txt'));
    }
  });

  it('rejects duplicate extraction targets before writing files', async () => {
    const root = await makeRoot();
    const destination = path.join(root, 'extract');
    const archive = createZip([
      { name: 'a.txt', data: 'a' },
      { name: 'b.txt', data: 'b' },
    ]);

    await expect(
      extractZip(
        archive,
        [
          { from: 'a.txt', to: 'same.txt' },
          { from: 'b.txt', to: 'same.txt' },
        ],
        destination,
      ),
    ).rejects.toThrow(/Duplicate extraction target/);

    await expectMissing(destination);
  });

  it('rejects missing mapped files and directories', async () => {
    const root = await makeRoot();
    const destination = path.join(root, 'extract');
    const archive = createZip([{ name: 'present.txt', data: 'present' }]);

    await expect(
      extractZip(archive, [{ from: 'missing.txt', to: 'missing.txt' }], destination),
    ).rejects.toThrow(/does not contain missing.txt/);
    await expect(
      extractZip(archive, [{ from: 'missing/', to: 'missing/' }], destination),
    ).rejects.toThrow(/does not contain directory missing\//);

    await expectMissing(destination);
  });

  it('rejects unsupported compression methods', async () => {
    const root = await makeRoot();
    const destination = path.join(root, 'extract');
    const archive = createZip([{ name: 'safe.txt', data: 'safe', method: 99 }]);

    await expect(
      extractZip(archive, [{ from: 'safe.txt', to: 'safe.txt' }], destination),
    ).rejects.toThrow(/unsupported compression method 99/);

    await expectMissing(destination);
  });

  it('rejects a ZIP with a truncated end-of-central-directory record', async () => {
    const root = await makeRoot();
    const destination = path.join(root, 'extract');
    const archive = createZip([{ name: 'safe.txt', data: 'safe' }]);
    const truncated = archive.subarray(0, archive.length - 1);

    await expect(
      extractZip(truncated, [{ from: 'safe.txt', to: 'safe.txt' }], destination),
    ).rejects.toThrow(/end of central directory not found/);

    await expectMissing(destination);
  });

  it('rejects a central directory that extends beyond the archive', async () => {
    const root = await makeRoot();
    const destination = path.join(root, 'extract');
    const archive = createZip([{ name: 'safe.txt', data: 'safe' }]);
    const corrupted = Buffer.from(archive);
    const eocdOffset = corrupted.lastIndexOf(EOCD_SIGNATURE);
    corrupted.writeUInt32LE(corrupted.length, eocdOffset + 16);

    await expect(
      extractZip(corrupted, [{ from: 'safe.txt', to: 'safe.txt' }], destination),
    ).rejects.toThrow(/central directory is out of bounds/);

    await expectMissing(destination);
  });

  it('rejects a truncated central directory entry', async () => {
    const root = await makeRoot();
    const destination = path.join(root, 'extract');
    const archive = createZip([{ name: 'safe.txt', data: 'safe' }]);
    const corrupted = Buffer.from(archive);
    const centralOffset = findSignature(corrupted, CENTRAL_SIGNATURE);
    corrupted.writeUInt32LE(0xdeadbeef, centralOffset);

    await expect(
      extractZip(corrupted, [{ from: 'safe.txt', to: 'safe.txt' }], destination),
    ).rejects.toThrow(/bad central directory entry/);

    await expectMissing(destination);
  });

  it('rejects a file-size mismatch before writing files', async () => {
    const root = await makeRoot();
    const destination = path.join(root, 'extract');
    const archive = createZip([{ name: 'safe.txt', data: 'safe' }]);
    const corrupted = Buffer.from(archive);
    const centralOffset = findSignature(corrupted, CENTRAL_SIGNATURE);
    const uncompressedSize = corrupted.readUInt32LE(centralOffset + 24);
    corrupted.writeUInt32LE(uncompressedSize + 1, centralOffset + 24);

    await expect(
      extractZip(corrupted, [{ from: 'safe.txt', to: 'safe.txt' }], destination),
    ).rejects.toThrow(/size mismatch/);

    await expectMissing(destination);
  });
});
