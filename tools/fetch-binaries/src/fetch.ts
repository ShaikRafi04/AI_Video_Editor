import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import {
  findInstalledBinary,
  installArchive,
  type InstallOptions,
  type ReadVersion,
} from './install.ts';
import { loadLockFile, type LockFile } from './lock.ts';
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const defaultLockPath = path.join(repoRoot, 'tools', 'fetch-binaries', 'lock.json');
const defaultBinRoot = path.join(repoRoot, 'resources', 'bin');

/** Download a URL to a file, following redirects and streaming to disk. */
export async function downloadToFile(url: string, destination: string): Promise<void> {
  const response = await fetch(url, {
    redirect: 'follow',
    headers: { 'user-agent': 'ave-fetch-binaries' },
    signal: AbortSignal.timeout(15 * 60 * 1000),
  });
  if (!response.ok || !response.body) {
    throw new Error(`Download failed (${response.status} ${response.statusText}): ${url}`);
  }
  await pipeline(Readable.fromWeb(response.body), createWriteStream(destination));
}

export interface FetchOptions {
  lockPath?: string;
  binRoot?: string;
  versionsPath?: string;
  tempRoot?: string;
  force?: boolean;
  download?: (url: string, destination: string) => Promise<void>;
  readVersion?: ReadVersion;
}

/** Fetch, verify and install every binary described by the lock file. */
export async function fetchBinaries(
  options: FetchOptions = {},
): Promise<Array<{ status: 'installed' | 'skipped'; binary: { name: string; version: string } }>> {
  const lockPath = options.lockPath ?? defaultLockPath;
  let lock: LockFile;
  try {
    lock = await loadLockFile(lockPath);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Lock file not found')) {
      throw new Error(`${error.message}. Add the reviewed tools/fetch-binaries/lock.json first.`);
    }
    throw error;
  }

  const binRoot = options.binRoot ?? defaultBinRoot;
  const download = options.download ?? downloadToFile;
  const results: Array<{
    status: 'installed' | 'skipped';
    binary: { name: string; version: string };
  }> = [];

  for (const entry of lock.binaries) {
    const installOptions: InstallOptions = { binRoot };
    if (options.versionsPath !== undefined) installOptions.versionsPath = options.versionsPath;
    if (options.force !== undefined) installOptions.force = options.force;
    if (options.readVersion !== undefined) installOptions.readVersion = options.readVersion;

    if (!options.force) {
      const installed = await findInstalledBinary(entry, installOptions);
      if (installed) {
        results.push({ status: 'skipped', binary: installed });
        continue;
      }
    }

    const temporaryDirectory = await mkdtemp(path.join(options.tempRoot ?? tmpdir(), 'ave-fetch-'));
    try {
      const archivePath = path.join(temporaryDirectory, `${entry.name}.${entry.archiveType}`);
      await download(entry.url, archivePath);
      results.push(await installArchive(entry, archivePath, installOptions));
    } finally {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  }

  return results;
}

/** CLI entry point. Returns the process exit code. */
export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const unknown = argv.filter((argument) => argument !== '--force');
  if (unknown.length > 0) {
    console.error(`Unknown arguments: ${unknown.join(', ')}`);
    return 1;
  }

  try {
    const results = await fetchBinaries({ force: argv.includes('--force') });
    for (const result of results) {
      const action = result.status === 'installed' ? 'installed' : 'already installed';
      console.log(`${result.binary.name}: ${action} (${result.binary.version})`);
    }
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  main().then((code) => {
    process.exitCode = code;
  });
}
