import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

export const BOOTSTRAP_SCHEMA_VERSION = 1;

const CREATE_BOOTSTRAP_SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

const UPSERT_META = `
  INSERT INTO meta (key, value) VALUES (?, ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value
`;

export interface AppDatabase {
  readonly connection: Database.Database;
  readonly path: string;
  getMeta(key: string): string | undefined;
  close(): void;
}

/**
 * Opens the application database, applies the PRD §13.2 PRAGMAs, and creates the
 * bootstrap schema. The parent directory is created when missing, so user-data
 * paths containing spaces or non-ASCII characters work unchanged.
 *
 * Every open records a boot count and verifies it by reading it back, proving
 * that the database is writable before the window is created.
 */
export function openAppDatabase(databasePath: string): AppDatabase {
  mkdirSync(path.dirname(databasePath), { recursive: true });

  const connection = new Database(databasePath);
  let selectMeta: Database.Statement<[string], { value: string }>;
  let upsertMeta: Database.Statement<[string, string]>;
  let closed = false;

  try {
    connection.pragma('journal_mode = WAL');
    connection.pragma('foreign_keys = ON');
    connection.exec(CREATE_BOOTSTRAP_SCHEMA);

    selectMeta = connection.prepare<[string], { value: string }>(
      'SELECT value FROM meta WHERE key = ?',
    );
    upsertMeta = connection.prepare<[string, string]>(UPSERT_META);

    const readMeta = (key: string): string | undefined => selectMeta.get(key)?.value;

    upsertMeta.run('schema_version', String(BOOTSTRAP_SCHEMA_VERSION));
    upsertMeta.run('clean_shutdown', '0');

    const bootCount = Number(readMeta('boot_count') ?? '0') + 1;
    if (!Number.isSafeInteger(bootCount) || bootCount < 1) {
      throw new Error('Invalid bootstrap boot count');
    }

    upsertMeta.run('boot_count', String(bootCount));
    upsertMeta.run('last_opened_at', new Date().toISOString());

    if (readMeta('boot_count') !== String(bootCount)) {
      throw new Error('SQLite bootstrap read/write verification failed');
    }

    return {
      connection,
      path: databasePath,
      getMeta: readMeta,
      close(): void {
        if (closed) {
          return;
        }
        closed = true;

        if (!connection.open) {
          return;
        }

        try {
          upsertMeta.run('clean_shutdown', '1');
        } finally {
          connection.close();
        }
      },
    };
  } catch (error) {
    connection.close();
    throw error;
  }
}
