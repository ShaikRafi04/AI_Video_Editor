import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AveError } from '@ave/schema';
import type Database from 'better-sqlite3';

/** One numbered SQL migration resolved from `packages/core/migrations`. */
export interface Migration {
  readonly version: number;
  readonly fileName: string;
  readonly sql: string;
}

const MIGRATIONS_DIRECTORY = fileURLToPath(new URL('../../migrations/', import.meta.url));

function migrationError(reason: string): AveError {
  return new AveError('E_INTERNAL', 'The project database schema could not be migrated.', {
    reason,
  });
}

/**
 * Load every `NNN_name.sql` migration in version order. Files are resolved
 * relative to this module via `import.meta.url`, so Vitest and the Node
 * `--import` loader see the same directory.
 */
export function loadMigrations(): Migration[] {
  let fileNames: string[];
  try {
    fileNames = readdirSync(MIGRATIONS_DIRECTORY, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /^\d+_.*\.sql$/.test(entry.name))
      .map((entry) => entry.name)
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  } catch {
    throw migrationError('migration files unavailable');
  }

  if (fileNames.length === 0) throw migrationError('no migrations found');

  return fileNames.map((fileName, index) => {
    const match = /^(\d+)_/.exec(fileName);
    const version = match === null ? Number.NaN : Number(match[1]);
    if (!Number.isSafeInteger(version) || version !== index + 1) {
      throw migrationError('invalid migration sequence');
    }
    let sql: string;
    try {
      sql = readFileSync(path.join(MIGRATIONS_DIRECTORY, fileName), 'utf8');
    } catch {
      throw migrationError('migration file unreadable');
    }
    if (sql.trim() === '') throw migrationError('empty migration');
    return { version, fileName, sql };
  });
}

/** Highest migration version shipped with this build. */
export function currentSchemaVersion(): number {
  const migrations = loadMigrations();
  return migrations[migrations.length - 1]?.version ?? 0;
}

function tableExists(db: Database.Database, name: string): boolean {
  const row = db
    .prepare<[string], { name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
    .get(name);
  return row !== undefined;
}

function readSchemaVersion(db: Database.Database): number {
  if (!tableExists(db, 'meta')) return 0;

  const row = db
    .prepare<[string], { value: string }>('SELECT value FROM meta WHERE key = ?')
    .get('schema_version');
  if (row === undefined) throw migrationError('schema version missing');
  if (!/^(0|[1-9]\d*)$/.test(row.value)) throw migrationError('schema version invalid');

  const version = Number(row.value);
  if (!Number.isSafeInteger(version)) throw migrationError('schema version invalid');
  return version;
}

function writeSchemaVersion(db: Database.Database, version: number): void {
  db.prepare(
    `INSERT INTO meta(key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run('schema_version', String(version));
}

/**
 * Apply all pending migrations, each in its own transaction. Re-running the
 * runner is a no-op. PRAGMAs are intentionally applied by the store before
 * this function so the migration files stay pure DDL.
 */
export function runMigrations(db: Database.Database): number {
  const migrations = loadMigrations();
  const current = readSchemaVersion(db);
  const latest = migrations[migrations.length - 1]?.version ?? 0;

  if (current > latest) throw migrationError('database schema is newer');
  if (current === latest) return current;

  for (const migration of migrations) {
    if (migration.version <= current) continue;
    const apply = db.transaction(() => {
      db.exec(migration.sql);
      writeSchemaVersion(db, migration.version);
    });
    apply();
  }

  return latest;
}
