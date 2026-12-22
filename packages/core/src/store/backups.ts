import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { AveError } from '@ave/schema';
import type Database from 'better-sqlite3';

/** Default rolling-backup limits from PRD 13.1 / D-25. */
export const BACKUP_INTERVAL_MS = 5 * 60_000;
export const BACKUP_COMMIT_THRESHOLD = 50;
export const BACKUP_RETENTION = 10;

/** Metadata for one rolling `project.db` backup. */
export interface BackupInfo {
  readonly fileName: string;
  readonly path: string;
  readonly bytes: number;
  readonly modifiedAt: string;
}

/** The narrow dependency a {@link BackupScheduler} needs from a project store. */
export interface ProjectBackupTarget {
  backupNow(): Promise<unknown>;
}

/** Construction options for {@link BackupScheduler}. */
export interface BackupSchedulerOptions {
  readonly backup: ProjectBackupTarget;
  readonly intervalMs?: number;
  readonly commitThreshold?: number;
  readonly now?: () => number;
  readonly onError?: (error: unknown) => void;
}

interface BackupEntry {
  readonly info: BackupInfo;
  readonly mtimeMs: number;
}

function backupDirectory(folder: string): string {
  return path.join(folder, 'backups');
}

/** List existing backups newest first. Missing folders yield an empty list. */
export function listBackups(folder: string): BackupInfo[] {
  const directory = backupDirectory(folder);
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }

  const backups: BackupEntry[] = [];
  for (const entry of entries) {
    // Staged backups end in `.db.tmp`; the `.db` suffix check excludes them.
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.db')) continue;
    const filePath = path.join(directory, entry.name);
    try {
      const stats = statSync(filePath);
      backups.push({
        info: {
          fileName: entry.name,
          path: filePath,
          bytes: stats.size,
          modifiedAt: new Date(stats.mtimeMs).toISOString(),
        },
        mtimeMs: stats.mtimeMs,
      });
    } catch {
      continue;
    }
  }

  backups.sort((left, right) => {
    if (left.mtimeMs !== right.mtimeMs) return right.mtimeMs - left.mtimeMs;
    return left.info.fileName < right.info.fileName ? 1 : -1;
  });
  return backups.map((backup) => backup.info);
}

/** Delete all but the newest `keep` backups. */
export function pruneBackups(folder: string, keep = BACKUP_RETENTION): void {
  const backups = listBackups(folder);
  for (const backup of backups.slice(Math.max(0, keep))) {
    rmSync(backup.path, { force: true });
  }
}

function timestamp(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace('T', '-')
    .replace('.', '-')
    .replace('Z', '');
}

function nextBackupFileName(directory: string, now: Date): string {
  const stamp = timestamp(now);
  for (let sequence = 1; sequence <= 9_999; sequence += 1) {
    const fileName = `project-${stamp}-${String(sequence).padStart(4, '0')}.db`;
    if (!existsSync(path.join(directory, fileName))) return fileName;
  }
  throw new AveError('E_INTERNAL', 'A project backup could not be created.', {
    reason: 'backup name exhausted',
  });
}

/**
 * Take one online backup through better-sqlite3's backup API, then rotate to
 * the newest {@link BACKUP_RETENTION} files. The copy is staged as a `.tmp`
 * file and renamed into place atomically, so a failed or killed backup never
 * leaves a corrupt `.db` file or evicts a valid backup.
 */
export async function writeBackup(db: Database.Database, folder: string): Promise<BackupInfo> {
  const directory = backupDirectory(folder);
  mkdirSync(directory, { recursive: true });
  const fileName = nextBackupFileName(directory, new Date());
  const targetPath = path.join(directory, fileName);
  const tempPath = `${targetPath}.tmp`;

  try {
    rmSync(tempPath, { force: true });
    await db.backup(tempPath);
    renameSync(tempPath, targetPath);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }

  pruneBackups(folder, BACKUP_RETENTION);
  const stats = statSync(targetPath);
  return {
    fileName,
    path: targetPath,
    bytes: stats.size,
    modifiedAt: new Date(stats.mtimeMs).toISOString(),
  };
}

/**
 * Back up every five minutes or every 50 commits. The clock is injectable so
 * tests can advance time without sleeping; `tick()` is the timer-free path.
 */
export class BackupScheduler {
  private readonly backup: ProjectBackupTarget;
  private readonly intervalMs: number;
  private readonly commitThreshold: number;
  private readonly now: () => number;
  private readonly onError: ((error: unknown) => void) | undefined;
  private commitsSinceBackup = 0;
  private lastBackupAt: number;
  private inFlight: Promise<boolean> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: BackupSchedulerOptions) {
    this.backup = options.backup;
    this.intervalMs = positiveInteger(options.intervalMs ?? BACKUP_INTERVAL_MS, 'backup interval');
    this.commitThreshold = positiveInteger(
      options.commitThreshold ?? BACKUP_COMMIT_THRESHOLD,
      'backup commit threshold',
    );
    this.now = options.now ?? Date.now;
    this.onError = options.onError;
    this.lastBackupAt = this.now();
  }

  /** Record one successful commit and back up when the commit threshold is reached. */
  async recordCommit(): Promise<boolean> {
    this.commitsSinceBackup += 1;
    if (this.commitsSinceBackup < this.commitThreshold) return false;
    return this.backupIfDue();
  }

  /** Back up when the interval has elapsed since the last backup. */
  async tick(): Promise<boolean> {
    if (this.now() - this.lastBackupAt < this.intervalMs) return false;
    return this.backupIfDue();
  }

  /** Start interval polling; returns an idempotent stop function. */
  start(): () => void {
    if (this.timer !== null) return () => this.stop();
    this.timer = setInterval(() => {
      void this.tick().catch((error: unknown) => {
        this.onError?.(error);
      });
    }, this.intervalMs);
    this.timer.unref();
    return () => this.stop();
  }

  /** Stop interval polling. */
  stop(): void {
    if (this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  private async backupIfDue(): Promise<boolean> {
    if (this.inFlight !== null) return this.inFlight;
    this.inFlight = this.runBackup().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async runBackup(): Promise<boolean> {
    const coveredCommits = this.commitsSinceBackup;
    await this.backup.backupNow();
    this.commitsSinceBackup = Math.max(0, this.commitsSinceBackup - coveredCommits);
    this.lastBackupAt = this.now();
    return true;
  }
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new AveError('E_INTERNAL', 'A backup scheduler option is invalid.', {
      reason: `invalid ${label}`,
    });
  }
  return value;
}
