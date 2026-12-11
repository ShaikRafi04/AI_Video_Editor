import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchBinaries, main } from '../src/fetch.ts';
import { sha256Buffer } from '../src/hash.ts';
import { installArchive } from '../src/install.ts';
import type { LockEntry } from '../src/lock.ts';
import { createZip } from './zip-fixture.ts';

const ARCHIVE = createZip([
  { name: 'ffmpeg-9.1-essentials_build/bin/ffmpeg.exe', data: 'ffmpeg' },
  { name: 'ffmpeg-9.1-essentials_build/bin/ffprobe.exe', data: 'ffprobe' },
]);
const ARCHIVE_HASH = sha256Buffer(ARCHIVE);
const PARTIAL_ARCHIVE = createZip([
  { name: 'ffmpeg-9.1-essentials_build/bin/ffmpeg.exe', data: 'ffmpeg' },
]);
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'ave-fetch-test-'));
  tempDirs.push(dir);
  return dir;
}

async function makeArchive(root: string, contents = ARCHIVE): Promise<string> {
  const archivePath = path.join(root, 'archive.zip');
  await writeFile(archivePath, contents);
  return archivePath;
}

async function makeLock(root: string, entry: LockEntry): Promise<string> {
  const lockPath = path.join(root, 'lock.json');
  await writeFile(lockPath, JSON.stringify({ schemaVersion: 1, binaries: [entry] }), 'utf8');
  return lockPath;
}

function ffmpegEntry(sha256 = ARCHIVE_HASH): LockEntry {
  return {
    name: 'ffmpeg',
    platform: 'windows-x64',
    url: 'https://example.invalid/archive.zip',
    sha256,
    archiveType: 'zip',
    entries: [
      { from: 'ffmpeg-9.1-essentials_build/bin/ffmpeg.exe', to: 'ffmpeg.exe' },
      { from: 'ffmpeg-9.1-essentials_build/bin/ffprobe.exe', to: 'ffprobe.exe' },
    ],
  };
}

const readVersion = async (): Promise<string> => 'test 1.0';

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('fetch orchestration', () => {
  it('skips downloading when a valid installation already exists', async () => {
    const root = await makeTempDir();
    const binRoot = path.join(root, 'bin');
    const archivePath = await makeArchive(root);
    const lockPath = await makeLock(root, ffmpegEntry());
    await installArchive(ffmpegEntry(), archivePath, { binRoot, readVersion });

    const download = vi.fn(async (): Promise<void> => {
      throw new Error('download should not run');
    });

    const results = await fetchBinaries({ lockPath, binRoot, download, readVersion });

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe('skipped');
    expect(download).not.toHaveBeenCalled();
  });

  it('downloads and installs again when force is requested', async () => {
    const root = await makeTempDir();
    const binRoot = path.join(root, 'bin');
    const tempRoot = path.join(root, 'temp');
    await mkdir(tempRoot);
    const archivePath = await makeArchive(root);
    const lockPath = await makeLock(root, ffmpegEntry());
    await installArchive(ffmpegEntry(), archivePath, { binRoot, readVersion });

    const download = vi.fn(async (_url: string, destination: string): Promise<void> => {
      await writeFile(destination, ARCHIVE);
    });

    const results = await fetchBinaries({
      lockPath,
      binRoot,
      tempRoot,
      force: true,
      download,
      readVersion,
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe('installed');
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('cleans up temporary downloads after a successful install', async () => {
    const root = await makeTempDir();
    const binRoot = path.join(root, 'bin');
    const tempRoot = path.join(root, 'temp');
    await mkdir(tempRoot);
    const lockPath = await makeLock(root, ffmpegEntry());
    const download = async (_url: string, destination: string): Promise<void> => {
      await writeFile(destination, ARCHIVE);
    };

    await fetchBinaries({ lockPath, binRoot, tempRoot, download, readVersion });

    expect(await readdir(tempRoot)).toEqual([]);
  });

  it('cleans up temporary downloads when downloading fails', async () => {
    const root = await makeTempDir();
    const binRoot = path.join(root, 'bin');
    const tempRoot = path.join(root, 'temp');
    await mkdir(tempRoot);
    const lockPath = await makeLock(root, ffmpegEntry());
    const download = async (): Promise<void> => {
      throw new Error('network down');
    };

    await expect(
      fetchBinaries({ lockPath, binRoot, tempRoot, download, readVersion }),
    ).rejects.toThrow('network down');

    expect(await readdir(tempRoot)).toEqual([]);
  });

  it('cleans up temporary downloads and staging when installation fails', async () => {
    const root = await makeTempDir();
    const binRoot = path.join(root, 'bin');
    const tempRoot = path.join(root, 'temp');
    await mkdir(tempRoot);
    const lockPath = await makeLock(root, ffmpegEntry(sha256Buffer(PARTIAL_ARCHIVE)));
    const download = async (_url: string, destination: string): Promise<void> => {
      await writeFile(destination, PARTIAL_ARCHIVE);
    };

    await expect(
      fetchBinaries({ lockPath, binRoot, tempRoot, download, readVersion }),
    ).rejects.toThrow(/does not contain/);

    expect(await readdir(tempRoot)).toEqual([]);
    const platformDir = path.join(binRoot, 'windows-x64');
    const staging = (await readdir(platformDir)).filter((name) => name.startsWith('.staging-'));
    expect(staging).toEqual([]);
  });

  it('returns exit code 1 for invalid CLI arguments', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await expect(main(['--unknown'])).resolves.toBe(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('Unknown arguments'));
    } finally {
      error.mockRestore();
    }
  });
});
