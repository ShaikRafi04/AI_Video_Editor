import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { AveError, Project as ProjectSchema } from '@ave/schema';
import type { Project } from '@ave/schema';
import { listBackups, writeBackup, type BackupInfo } from './backups.js';
import { runMigrations } from './migrations.js';

/** Canonical database filename inside a project folder. */
export const PROJECT_DATABASE_FILE = 'project.db';

/** Folder tree from PRD 8.8, relative to the project root. */
export const PROJECT_FOLDERS = [
  'backups',
  'media',
  'analysis',
  'exports',
  'logs',
  'cache',
  path.join('cache', 'proxies'),
  path.join('cache', 'thumbs'),
  path.join('cache', 'waveforms'),
  path.join('cache', 'working'),
  path.join('cache', 'segments'),
] as const;

/** Allowed history sources from PRD 13.2. */
export type HistorySource = 'user' | 'ai' | 'system';

/** One undo step recorded alongside a document commit. */
export interface HistoryEntry {
  readonly revisionBefore: number;
  readonly revisionAfter: number;
  readonly label: string;
  readonly source: HistorySource;
  readonly patches: readonly unknown[];
  readonly inversePatches: readonly unknown[];
}

/** A persisted history row with its sequence number, undo flag and timestamp. */
export interface StoredHistoryRow {
  readonly seq: number;
  readonly revisionBefore: number;
  readonly revisionAfter: number;
  readonly label: string;
  readonly source: HistorySource;
  readonly patches: readonly unknown[];
  readonly inversePatches: readonly unknown[];
  readonly undone: boolean;
  readonly createdAt: string;
}

interface HistoryDbRow {
  readonly seq: number;
  readonly revision_before: number;
  readonly revision_after: number;
  readonly label: string;
  readonly source: string;
  readonly patches: string;
  readonly inverse_patches: string;
  readonly undone: number;
  readonly created_at: string;
}

/** Result of `PRAGMA integrity_check`. */
export interface IntegrityCheckResult {
  readonly ok: boolean;
  readonly messages: string[];
}

/** Public API of an open project database. */
export interface ProjectStore {
  readonly folder: string;
  readonly databasePath: string;
  readDoc(): { doc: Project; revision: number };
  commitDoc(newDoc: Project, historyEntry: HistoryEntry): { revision: number };
  /** Read every persisted history row ordered by sequence ascending. */
  readHistory(): StoredHistoryRow[];
  /**
   * Atomically update `project_doc`, clear undone history rows for a new
   * command, and insert its history row.
   */
  commitCommand(
    newDoc: Project,
    historyEntry: HistoryEntry,
    updatedAt: string,
  ): { revision: number; seq: number };
  /**
   * Atomically update `project_doc` and flip one history row's `undone` flag
   * for undo or redo.
   */
  commitHistoryFlag(
    newDoc: Project,
    seq: number,
    undone: boolean,
    updatedAt: string,
  ): { revision: number };
  integrityCheck(): IntegrityCheckResult;
  backupNow(): Promise<BackupInfo>;
  listBackups(): BackupInfo[];
  close(): void;
}

/** Everything a caller needs to offer recovery after an unclean shutdown. */
export interface OpenProjectResult {
  readonly store: ProjectStore;
  readonly uncleanShutdown: boolean;
  readonly integrityOk: boolean;
  readonly integrityMessages: string[];
  readonly backups: BackupInfo[];
}

const HISTORY_SOURCES = new Set<string>(['user', 'ai', 'system']);

function storeError(message: string, reason: string): AveError {
  return new AveError('E_INTERNAL', message, { reason });
}

function resolveFolder(folder: string): string {
  if (typeof folder !== 'string' || folder.trim() === '') {
    throw storeError('Invalid project folder.', 'invalid project folder');
  }
  return path.resolve(folder);
}

function ensureFolders(folder: string): void {
  for (const relative of PROJECT_FOLDERS) {
    mkdirSync(path.join(folder, relative), { recursive: true });
  }
}

function parseProject(value: unknown): Project {
  const parsed = ProjectSchema.safeParse(value);
  if (!parsed.success) {
    throw storeError('The project document is invalid.', 'invalid project document');
  }
  return parsed.data;
}

function validateHistoryEntry(entry: HistoryEntry): void {
  const valid =
    Number.isSafeInteger(entry.revisionBefore) &&
    entry.revisionBefore >= 0 &&
    Number.isSafeInteger(entry.revisionAfter) &&
    entry.revisionAfter >= 0 &&
    typeof entry.label === 'string' &&
    entry.label.trim() !== '' &&
    HISTORY_SOURCES.has(entry.source) &&
    Array.isArray(entry.patches) &&
    Array.isArray(entry.inversePatches);
  if (!valid) throw storeError('The history entry is invalid.', 'invalid history entry');
}

function revisionMismatch(): AveError {
  return new AveError('E_INVARIANT', 'The project revision does not match the commit.', {
    reason: 'revision mismatch',
  });
}

function validateTimestamp(updatedAt: string): void {
  if (typeof updatedAt !== 'string' || updatedAt.trim() === '') {
    throw storeError('The history timestamp is invalid.', 'invalid history timestamp');
  }
}

function parseHistoryPatches(raw: string): unknown[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw storeError('A history entry is invalid.', 'invalid history patches');
  }
  if (!Array.isArray(value)) {
    throw storeError('A history entry is invalid.', 'invalid history patches');
  }
  return value;
}

function openDatabase(databasePath: string, fileMustExist: boolean): Database.Database {
  const db = new Database(databasePath, { fileMustExist });
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

class SqliteProjectStore implements ProjectStore {
  readonly folder: string;
  readonly databasePath: string;
  private readonly db: Database.Database;
  private readonly selectDoc: Database.Statement<[], { revision: number; doc: string }>;
  private readonly selectMeta: Database.Statement<[string], { value: string }>;
  private readonly upsertMeta: Database.Statement<[string, string]>;
  private readonly updateDoc: Database.Statement<[number, string, string, number]>;
  private readonly insertHistory: Database.Statement<
    [number, number, string, string, string, string, string]
  >;
  private readonly selectHistory: Database.Statement<[], HistoryDbRow>;
  private readonly deleteUndoneHistory: Database.Statement<[], unknown>;
  private readonly updateHistoryUndone: Database.Statement<[number, number, number], unknown>;
  private closed = false;

  constructor(folder: string, db: Database.Database) {
    this.folder = folder;
    this.databasePath = path.join(folder, PROJECT_DATABASE_FILE);
    this.db = db;
    this.selectDoc = db.prepare<[], { revision: number; doc: string }>(
      'SELECT revision, doc FROM project_doc WHERE id = 1',
    );
    this.selectMeta = db.prepare<[string], { value: string }>(
      'SELECT value FROM meta WHERE key = ?',
    );
    this.upsertMeta = db.prepare(
      `INSERT INTO meta(key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    );
    this.updateDoc = db.prepare<[number, string, string, number]>(
      'UPDATE project_doc SET revision = ?, doc = ?, updated_at = ? WHERE id = 1 AND revision = ?',
    );
    this.insertHistory = db.prepare<[number, number, string, string, string, string, string]>(
      `INSERT INTO history(revision_before, revision_after, label, source, patches,
        inverse_patches, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.selectHistory = db.prepare<[], HistoryDbRow>(
      `SELECT seq, revision_before, revision_after, label, source, patches,
        inverse_patches, undone, created_at FROM history ORDER BY seq ASC`,
    );
    this.deleteUndoneHistory = db.prepare<[], unknown>('DELETE FROM history WHERE undone = 1');
    this.updateHistoryUndone = db.prepare<[number, number, number], unknown>(
      'UPDATE history SET undone = ? WHERE seq = ? AND undone = ?',
    );
  }

  readDoc(): { doc: Project; revision: number } {
    this.assertOpen();
    const row = this.selectDoc.get();
    if (row === undefined) {
      throw storeError('The project document is missing.', 'project document missing');
    }

    let value: unknown;
    try {
      value = JSON.parse(row.doc);
    } catch {
      throw storeError('The project document is invalid.', 'invalid project document');
    }
    const doc = parseProject(value);
    if (doc.revision !== row.revision) {
      throw storeError('The project revision is inconsistent.', 'project revision mismatch');
    }
    return { doc, revision: row.revision };
  }

  commitDoc(newDoc: Project, historyEntry: HistoryEntry): { revision: number } {
    this.assertOpen();
    const doc = parseProject(newDoc);
    validateHistoryEntry(historyEntry);

    const docJson = JSON.stringify(doc);
    const now = new Date().toISOString();
    const commit = this.db.transaction(() => {
      const row = this.selectDoc.get();
      if (row === undefined) {
        throw storeError('The project document is missing.', 'project document missing');
      }

      const current = row.revision;
      if (
        doc.revision !== current + 1 ||
        historyEntry.revisionBefore !== current ||
        historyEntry.revisionAfter !== current + 1
      ) {
        throw revisionMismatch();
      }

      const update = this.updateDoc.run(doc.revision, docJson, now, current);
      if (update.changes !== 1) {
        throw revisionMismatch();
      }
      this.insertHistory.run(
        historyEntry.revisionBefore,
        historyEntry.revisionAfter,
        historyEntry.label,
        historyEntry.source,
        JSON.stringify(historyEntry.patches),
        JSON.stringify(historyEntry.inversePatches),
        now,
      );
    });
    commit.immediate();

    return { revision: doc.revision };
  }

  readHistory(): StoredHistoryRow[] {
    this.assertOpen();
    return this.selectHistory.all().map((row) => {
      if ((row.undone !== 0 && row.undone !== 1) || !HISTORY_SOURCES.has(row.source)) {
        throw storeError('A history entry is invalid.', 'invalid history entry');
      }
      return {
        seq: row.seq,
        revisionBefore: row.revision_before,
        revisionAfter: row.revision_after,
        label: row.label,
        source: row.source as HistorySource,
        patches: parseHistoryPatches(row.patches),
        inversePatches: parseHistoryPatches(row.inverse_patches),
        undone: row.undone === 1,
        createdAt: row.created_at,
      };
    });
  }

  commitCommand(
    newDoc: Project,
    historyEntry: HistoryEntry,
    updatedAt: string,
  ): { revision: number; seq: number } {
    this.assertOpen();
    const doc = parseProject(newDoc);
    validateHistoryEntry(historyEntry);
    validateTimestamp(updatedAt);

    const docJson = JSON.stringify(doc);
    let seq = 0;
    const commit = this.db.transaction(() => {
      const row = this.selectDoc.get();
      if (row === undefined) {
        throw storeError('The project document is missing.', 'project document missing');
      }

      const current = row.revision;
      if (
        doc.revision !== current + 1 ||
        historyEntry.revisionBefore !== current ||
        historyEntry.revisionAfter !== current + 1
      ) {
        throw revisionMismatch();
      }

      const update = this.updateDoc.run(doc.revision, docJson, updatedAt, current);
      if (update.changes !== 1) {
        throw revisionMismatch();
      }
      this.deleteUndoneHistory.run();
      const inserted = this.insertHistory.run(
        historyEntry.revisionBefore,
        historyEntry.revisionAfter,
        historyEntry.label,
        historyEntry.source,
        JSON.stringify(historyEntry.patches),
        JSON.stringify(historyEntry.inversePatches),
        updatedAt,
      );
      const rawSeq =
        typeof inserted.lastInsertRowid === 'bigint'
          ? Number(inserted.lastInsertRowid)
          : inserted.lastInsertRowid;
      if (!Number.isSafeInteger(rawSeq) || rawSeq <= 0) {
        throw storeError('The history entry could not be recorded.', 'invalid history sequence');
      }
      seq = rawSeq;
    });
    commit.immediate();

    return { revision: doc.revision, seq };
  }

  commitHistoryFlag(
    newDoc: Project,
    seq: number,
    undone: boolean,
    updatedAt: string,
  ): { revision: number } {
    this.assertOpen();
    const doc = parseProject(newDoc);
    if (!Number.isSafeInteger(seq) || seq <= 0) {
      throw storeError('The history entry is invalid.', 'invalid history entry');
    }
    if (typeof undone !== 'boolean') {
      throw storeError('The history entry is invalid.', 'invalid history entry');
    }
    validateTimestamp(updatedAt);

    const docJson = JSON.stringify(doc);
    const expectedUndone = undone ? 0 : 1;
    const commit = this.db.transaction(() => {
      const row = this.selectDoc.get();
      if (row === undefined) {
        throw storeError('The project document is missing.', 'project document missing');
      }

      const current = row.revision;
      if (doc.revision !== current + 1) {
        throw revisionMismatch();
      }

      const update = this.updateDoc.run(doc.revision, docJson, updatedAt, current);
      if (update.changes !== 1) {
        throw revisionMismatch();
      }
      const flag = this.updateHistoryUndone.run(undone ? 1 : 0, seq, expectedUndone);
      if (flag.changes !== 1) {
        throw new AveError(
          'E_INVARIANT',
          'The history entry state does not match the undo or redo operation.',
          { reason: 'history state mismatch' },
        );
      }
    });
    commit.immediate();

    return { revision: doc.revision };
  }

  integrityCheck(): IntegrityCheckResult {
    this.assertOpen();
    try {
      const rows: unknown = this.db.pragma('integrity_check');
      if (!Array.isArray(rows)) {
        return { ok: false, messages: ['integrity check failed'] };
      }
      const messages = rows.map((row) => {
        if (typeof row !== 'object' || row === null) return String(row);
        const value = Object.values(row)[0];
        return typeof value === 'string' ? value : String(value);
      });
      if (messages.length === 0) {
        return { ok: false, messages: ['integrity check failed'] };
      }
      const ok = messages.length === 1 && messages[0]?.toLowerCase() === 'ok';
      return { ok, messages };
    } catch {
      return { ok: false, messages: ['integrity check failed'] };
    }
  }

  async backupNow(): Promise<BackupInfo> {
    this.assertOpen();
    return writeBackup(this.db, this.folder);
  }

  listBackups(): BackupInfo[] {
    return listBackups(this.folder);
  }

  readCleanShutdown(): string | undefined {
    return this.selectMeta.get('clean_shutdown')?.value;
  }

  markOpen(): void {
    this.upsertMeta.run('clean_shutdown', '0');
  }

  private assertOpen(): void {
    if (this.closed) {
      throw storeError('The project store is closed.', 'store closed');
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (!this.db.open) return;
    try {
      this.upsertMeta.run('clean_shutdown', '1');
    } finally {
      this.db.close();
    }
  }
}

/**
 * Create a new project folder and database. The document must be valid and at
 * revision 0; the returned store is left open with `clean_shutdown = '0'`.
 */
export function createProject(folder: string, initialDoc: Project): ProjectStore {
  const resolved = resolveFolder(folder);
  const doc = parseProject(initialDoc);
  if (doc.revision !== 0) {
    throw storeError('The initial project revision must be 0.', 'initial revision must be 0');
  }

  const databasePath = path.join(resolved, PROJECT_DATABASE_FILE);
  if (existsSync(databasePath)) {
    throw storeError('A project already exists in this folder.', 'project already exists');
  }

  mkdirSync(resolved, { recursive: true });
  ensureFolders(resolved);
  const db = openDatabase(databasePath, false);

  try {
    const now = new Date().toISOString();
    const insert = db.transaction(() => {
      db.prepare('INSERT INTO project_doc(id, revision, doc, updated_at) VALUES (1, 0, ?, ?)').run(
        JSON.stringify(doc),
        now,
      );
      db.prepare(
        `INSERT INTO meta(key, value) VALUES ('clean_shutdown', '0')
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run();
    });
    insert();
    return new SqliteProjectStore(resolved, db);
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Open an existing project, run pending migrations, report the previous
 * shutdown state and integrity result, list backups, and mark the session
 * unclean until {@link closeProject} runs.
 */
export function openProject(folder: string): OpenProjectResult {
  const resolved = resolveFolder(folder);
  const databasePath = path.join(resolved, PROJECT_DATABASE_FILE);
  if (!existsSync(databasePath)) {
    throw storeError('Project database not found.', 'project database missing');
  }

  ensureFolders(resolved);
  const db = openDatabase(databasePath, true);

  try {
    const store = new SqliteProjectStore(resolved, db);
    let previousShutdown: string | undefined;
    try {
      previousShutdown = store.readCleanShutdown();
    } catch {
      previousShutdown = undefined;
    }
    const integrity = store.integrityCheck();
    const backups = store.listBackups();
    if (integrity.ok) {
      store.markOpen();
    } else {
      try {
        store.markOpen();
      } catch {
        // Keep the connection available for recovery inspection and backup restore.
      }
    }

    return {
      store,
      uncleanShutdown: previousShutdown === '0',
      integrityOk: integrity.ok,
      integrityMessages: integrity.messages,
      backups,
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Mark the project as cleanly closed and release the SQLite connection. */
export function closeProject(store: ProjectStore): void {
  store.close();
}
