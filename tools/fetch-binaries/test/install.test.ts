import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sha256Buffer } from '../src/hash.ts';
import { installArchive, isEntryInstalled } from '../src/install.ts';
import type { LockEntry } from '../src/lock.ts';
import { createZip } from './zip-fixture.ts';

const ARCHIVE = createZip([
  { name: 'ffmpeg-9.1-essentials_build/bin/ffmpeg.exe', data: 'ffmpeg' },
  { name: 'ffmpeg-9.1-essentials_build/bin/ffprobe.exe', data: 'ffprobe' },
  { name: 'Release/whisper-cli.exe', data: 'whisper', method: 0 },
  { name: 'Release/ggml.dll', data: 'dll' },
  { name: 'Release/sub/extra.dll', data: 'extra' },
]);

const ARCHIVE_HASH = sha256Buffer(ARCHIVE);
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'ave-t04-'));
  tempDirs.push(dir);
  return dir;
}

async function makeArchive(root: string): Promise<string> {
  const archivePath = path.join(root, 'tiny.zip');
  await writeFile(archivePath, ARCHIVE);
  return archivePath;
}

function ffmpegEntry(sha256 = ARCHIVE_HASH): LockEntry {
  return {
    name: 'ffmpeg',
    platform: 'windows-x64',
    url: 'https://example.invalid/tiny.zip',
    sha256,
    archiveType: 'zip',
    entries: [
      { from: 'ffmpeg-9.1-essentials_build/bin/ffmpeg.exe', to: 'ffmpeg.exe' },
      { from: 'ffmpeg-9.1-essentials_build/bin/ffprobe.exe', to: 'ffprobe.exe' },
    ],
  };
}

function whisperEntry(): LockEntry {
  return {
    name: 'whisper.cpp',
    platform: 'windows-x64',
    url: 'https://example.invalid/tiny.zip',
    sha256: ARCHIVE_HASH,
    archiveType: 'zip',
    entries: [{ from: 'Release/', to: 'Release/' }],
  };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('binary installation', () => {
  it('installs a verified archive and preserves the complete runtime directory', async () => {
    const root = await makeTempDir();
    const archivePath = await makeArchive(root);
    const binRoot = path.join(root, 'bin');

    const result = await installArchive(whisperEntry(), archivePath, {
      binRoot,
      readVersion: async () => 'test 1.0',
    });

    expect(result.status).toBe('installed');
    const installDir = path.join(binRoot, 'windows-x64', 'whisper.cpp');
    expect(await readFile(path.join(installDir, 'Release', 'whisper-cli.exe'), 'utf8')).toBe(
      'whisper',
    );
    expect(await readFile(path.join(installDir, 'Release', 'ggml.dll'), 'utf8')).toBe('dll');
    expect(await readFile(path.join(installDir, 'Release', 'sub', 'extra.dll'), 'utf8')).toBe(
      'extra',
    );

    const versions = JSON.parse(await readFile(path.join(binRoot, 'VERSIONS.json'), 'utf8')) as {
      binaries: Array<{ name: string; version: string; sha256: string }>;
    };
    expect(versions.binaries[0]).toMatchObject({
      name: 'whisper.cpp',
      version: 'test 1.0',
      sha256: ARCHIVE_HASH,
    });
    expect(await isEntryInstalled(whisperEntry(), { binRoot })).toBe(true);
  });

  it('rejects a tampered archive before creating any extraction output', async () => {
    const root = await makeTempDir();
    const archivePath = await makeArchive(root);
    const binRoot = path.join(root, 'bin');

    await expect(
      installArchive(ffmpegEntry('0'.repeat(64)), archivePath, {
        binRoot,
        readVersion: async () => 'test 1.0',
      }),
    ).rejects.toThrow(/SHA-256/);

    await expect(stat(binRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('skips an installed entry unless force is requested', async () => {
    const root = await makeTempDir();
    const archivePath = await makeArchive(root);
    const binRoot = path.join(root, 'bin');
    let versionCalls = 0;
    const readVersion = async (): Promise<string> => {
      versionCalls += 1;
      return 'test 1.0';
    };

    const first = await installArchive(ffmpegEntry(), archivePath, { binRoot, readVersion });
    const second = await installArchive(ffmpegEntry(), archivePath, { binRoot, readVersion });

    expect(first.status).toBe('installed');
    expect(second.status).toBe('skipped');
    expect(versionCalls).toBe(1);

    await installArchive(ffmpegEntry(), archivePath, { binRoot, force: true, readVersion });
    expect(versionCalls).toBe(2);
  });

  it('detects a missing installed file and reinstalls it', async () => {
    const root = await makeTempDir();
    const archivePath = await makeArchive(root);
    const binRoot = path.join(root, 'bin');

    await installArchive(ffmpegEntry(), archivePath, {
      binRoot,
      readVersion: async () => 'test 1.0',
    });
    await rm(path.join(binRoot, 'windows-x64', 'ffmpeg', 'ffmpeg.exe'));

    expect(await isEntryInstalled(ffmpegEntry(), { binRoot })).toBe(false);

    const result = await installArchive(ffmpegEntry(), archivePath, {
      binRoot,
      readVersion: async () => 'test 1.0',
    });
    expect(result.status).toBe('installed');
    expect(await isEntryInstalled(ffmpegEntry(), { binRoot })).toBe(true);
  });

  it('detects a corrupted installed file and reinstalls it', async () => {
    const root = await makeTempDir();
    const archivePath = await makeArchive(root);
    const binRoot = path.join(root, 'bin');
    const installedFile = path.join(binRoot, 'windows-x64', 'ffmpeg', 'ffmpeg.exe');

    await installArchive(ffmpegEntry(), archivePath, {
      binRoot,
      readVersion: async () => 'test 1.0',
    });
    await writeFile(installedFile, 'corrupted');

    expect(await isEntryInstalled(ffmpegEntry(), { binRoot })).toBe(false);

    const result = await installArchive(ffmpegEntry(), archivePath, {
      binRoot,
      readVersion: async () => 'test 1.0',
    });
    expect(result.status).toBe('installed');
    expect(await readFile(installedFile, 'utf8')).toBe('ffmpeg');
    expect(await isEntryInstalled(ffmpegEntry(), { binRoot })).toBe(true);
  });

  it('removes staging and keeps the existing install when extraction fails', async () => {
    const root = await makeTempDir();
    const binRoot = path.join(root, 'bin');
    const goodArchive = await makeArchive(root);
    const readVersion = async (): Promise<string> => 'test 1.0';

    await installArchive(ffmpegEntry(), goodArchive, { binRoot, readVersion });
    const platformDirectory = path.join(binRoot, 'windows-x64');
    const partialArchive = createZip([
      { name: 'ffmpeg-9.1-essentials_build/bin/ffmpeg.exe', data: 'replacement' },
    ]);
    const partialPath = path.join(root, 'partial.zip');
    await writeFile(partialPath, partialArchive);

    await expect(
      installArchive(ffmpegEntry(sha256Buffer(partialArchive)), partialPath, {
        binRoot,
        readVersion,
      }),
    ).rejects.toThrow(/does not contain/);

    expect(
      (await readdir(platformDirectory)).filter((name) => name.startsWith('.staging-')),
    ).toEqual([]);
    expect(await readFile(path.join(platformDirectory, 'ffmpeg', 'ffmpeg.exe'), 'utf8')).toBe(
      'ffmpeg',
    );
    expect(await isEntryInstalled(ffmpegEntry(), { binRoot })).toBe(true);
  });

  it('removes staging and keeps the existing install when version detection fails', async () => {
    const root = await makeTempDir();
    const binRoot = path.join(root, 'bin');
    const goodArchive = await makeArchive(root);
    const readVersion = async (): Promise<string> => 'test 1.0';

    await installArchive(ffmpegEntry(), goodArchive, { binRoot, readVersion });
    const platformDirectory = path.join(binRoot, 'windows-x64');
    const replacementArchive = createZip([
      { name: 'ffmpeg-9.1-essentials_build/bin/ffmpeg.exe', data: 'replacement-ffmpeg' },
      { name: 'ffmpeg-9.1-essentials_build/bin/ffprobe.exe', data: 'replacement-ffprobe' },
    ]);
    const replacementPath = path.join(root, 'replacement.zip');
    await writeFile(replacementPath, replacementArchive);

    await expect(
      installArchive(ffmpegEntry(sha256Buffer(replacementArchive)), replacementPath, {
        binRoot,
        readVersion: async () => {
          throw new Error('version detection failed');
        },
      }),
    ).rejects.toThrow('version detection failed');

    expect(
      (await readdir(platformDirectory)).filter((name) => name.startsWith('.staging-')),
    ).toEqual([]);
    expect(await readFile(path.join(platformDirectory, 'ffmpeg', 'ffmpeg.exe'), 'utf8')).toBe(
      'ffmpeg',
    );
    expect(await isEntryInstalled(ffmpegEntry(), { binRoot })).toBe(true);
  });
});
