import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256File, verifyFileSha256 } from './hash.ts';
import type { LockEntry } from './lock.ts';
import { readReportedVersion } from './version.ts';
import { extractZip } from './zip.ts';

export interface InstalledBinary {
  name: string;
  platform: string;
  version: string;
  sha256: string;
  files: Record<string, string>;
}

export interface VersionsFile {
  schemaVersion: 1;
  binaries: InstalledBinary[];
}

export type ReadVersion = (entry: LockEntry, installDir: string) => Promise<string>;

export interface InstallOptions {
  binRoot: string;
  versionsPath?: string;
  force?: boolean;
  readVersion?: ReadVersion;
}

export interface InstallResult {
  status: 'installed' | 'skipped';
  binary: InstalledBinary;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInstalledBinary(value: unknown): value is InstalledBinary {
  if (!isRecord(value) || !isRecord(value.files)) return false;
  return (
    typeof value.name === 'string' &&
    typeof value.platform === 'string' &&
    typeof value.version === 'string' &&
    typeof value.sha256 === 'string' &&
    Object.values(value.files).every((hash) => typeof hash === 'string')
  );
}

function isVersionsFile(value: unknown): value is VersionsFile {
  return (
    isRecord(value) &&
    value.schemaVersion === 1 &&
    Array.isArray(value.binaries) &&
    value.binaries.every(isInstalledBinary)
  );
}

function isEnoent(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

function displayPath(filePath: string): string {
  const relative = path.relative(process.cwd(), filePath);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative)
    ? relative
    : path.basename(filePath);
}

function versionsPathFor(options: InstallOptions): string {
  return options.versionsPath ?? path.join(options.binRoot, 'VERSIONS.json');
}

function targetDirectory(entry: LockEntry, binRoot: string): string {
  return path.join(binRoot, entry.platform, entry.name);
}

async function readVersionsFile(filePath: string): Promise<VersionsFile> {
  try {
    const parsed: unknown = JSON.parse(await readFile(filePath, 'utf8'));
    if (!isVersionsFile(parsed)) {
      throw new Error(`Invalid versions file: ${displayPath(filePath)}`);
    }
    return parsed;
  } catch (error) {
    if (isEnoent(error)) return { schemaVersion: 1, binaries: [] };
    throw error;
  }
}

async function collectFileHashes(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};

  async function walk(directory: string, prefix: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const absolutePath = path.join(directory, entry.name);
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(absolutePath, relativePath);
      } else if (entry.isFile()) {
        result[relativePath] = await sha256File(absolutePath);
      }
    }
  }

  await walk(root, '');
  return result;
}

async function recordInstalledBinary(filePath: string, binary: InstalledBinary): Promise<void> {
  const versions = await readVersionsFile(filePath);
  const binaries = versions.binaries.filter(
    (candidate) => !(candidate.name === binary.name && candidate.platform === binary.platform),
  );
  binaries.push(binary);
  binaries.sort(
    (left, right) =>
      left.platform.localeCompare(right.platform) || left.name.localeCompare(right.name),
  );

  await mkdir(path.dirname(filePath), { recursive: true });
  const payload: VersionsFile = { schemaVersion: 1, binaries };
  await writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

/** Return the recorded binary only when every installed file still matches its hash. */
export async function findInstalledBinary(
  entry: LockEntry,
  options: InstallOptions,
): Promise<InstalledBinary | null> {
  const versions = await readVersionsFile(versionsPathFor(options));
  const binary = versions.binaries.find(
    (candidate) =>
      candidate.name === entry.name &&
      candidate.platform === entry.platform &&
      candidate.sha256 === entry.sha256,
  );
  if (!binary) return null;

  const directory = targetDirectory(entry, options.binRoot);
  for (const [relativePath, expected] of Object.entries(binary.files)) {
    const filePath = path.join(directory, ...relativePath.split('/'));
    try {
      if ((await sha256File(filePath)) !== expected) return null;
    } catch {
      return null;
    }
  }
  return binary;
}

/** True when the recorded binary exists and all installed file hashes match. */
export async function isEntryInstalled(
  entry: LockEntry,
  options: InstallOptions,
): Promise<boolean> {
  return (await findInstalledBinary(entry, options)) !== null;
}

/**
 * Verify an archive, extract its mapped entries into a staging directory, and
 * atomically replace the binary's install directory only after success.
 */
export async function installArchive(
  entry: LockEntry,
  archivePath: string,
  options: InstallOptions,
): Promise<InstallResult> {
  if (!options.force) {
    const installed = await findInstalledBinary(entry, options);
    if (installed) return { status: 'skipped', binary: installed };
  }

  await verifyFileSha256(archivePath, entry.sha256);

  const platformDirectory = path.join(options.binRoot, entry.platform);
  await mkdir(platformDirectory, { recursive: true });
  const stagingDirectory = await mkdtemp(path.join(platformDirectory, `.staging-${entry.name}-`));

  try {
    const archive = await readFile(archivePath);
    await extractZip(archive, entry.entries, stagingDirectory);
    const files = await collectFileHashes(stagingDirectory);
    if (Object.keys(files).length === 0) {
      throw new Error(`Archive ${entry.name} produced no files`);
    }

    const readVersion =
      options.readVersion ??
      (async (target: LockEntry, directory: string) => readReportedVersion(target.name, directory));
    const version = await readVersion(entry, stagingDirectory);

    const targetDirectoryPath = targetDirectory(entry, options.binRoot);
    await rm(targetDirectoryPath, { recursive: true, force: true });
    await rename(stagingDirectory, targetDirectoryPath);

    const binary: InstalledBinary = {
      name: entry.name,
      platform: entry.platform,
      version,
      sha256: entry.sha256,
      files,
    };
    await recordInstalledBinary(versionsPathFor(options), binary);
    return { status: 'installed', binary };
  } catch (error) {
    await rm(stagingDirectory, { recursive: true, force: true });
    throw error;
  }
}
