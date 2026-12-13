import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openAppDatabase } from '../src/main/database';

const temporaryDirectories: string[] = [];

function createTemporaryDirectory(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'ave sqlite 测试-'));
  temporaryDirectories.push(directory);
  return directory;
}

function readMetaValue(databasePath: string, key: string): string | undefined {
  const database = new Database(databasePath, { readonly: true });
  try {
    const row = database
      .prepare<[string], { value: string }>('SELECT value FROM meta WHERE key = ?')
      .get(key);
    return row?.value;
  } finally {
    database.close();
  }
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('openAppDatabase', () => {
  it('creates the database file in a nested path with spaces and non-ASCII characters', () => {
    const databasePath = path.join(
      createTemporaryDirectory(),
      'AVE 项目 folder',
      'nested 数据',
      'ave.db',
    );

    const database = openAppDatabase(databasePath);
    try {
      expect(database.path).toBe(databasePath);
      expect(existsSync(databasePath)).toBe(true);
    } finally {
      database.close();
    }
  });

  it('enables WAL and the PRD 13.2 PRAGMAs and creates the bootstrap schema', () => {
    const databasePath = path.join(createTemporaryDirectory(), 'ave.db');
    const database = openAppDatabase(databasePath);

    try {
      expect(database.connection.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(database.connection.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(existsSync(`${databasePath}-wal`)).toBe(true);

      const tables = database.connection
        .prepare<[], { name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
        )
        .all()
        .map((row) => row.name);

      expect(tables).toContain('meta');
      expect(database.getMeta('schema_version')).toBe('1');
      expect(database.getMeta('clean_shutdown')).toBe('0');
    } finally {
      database.close();
    }
  });

  it('verifies a bootstrap write and increments the boot count on every open', () => {
    const databasePath = path.join(createTemporaryDirectory(), 'ave.db');

    const first = openAppDatabase(databasePath);
    expect(first.getMeta('boot_count')).toBe('1');
    first.close();

    const second = openAppDatabase(databasePath);
    expect(second.getMeta('boot_count')).toBe('2');
    second.close();
  });

  it('persists a row across close and reopen', () => {
    const databasePath = path.join(createTemporaryDirectory(), 'ave.db');

    const first = openAppDatabase(databasePath);
    first.connection
      .prepare(
        "INSERT INTO meta (key, value) VALUES ('marker', 'persisted') " +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run();
    expect(first.getMeta('marker')).toBe('persisted');
    first.close();

    const second = openAppDatabase(databasePath);
    try {
      expect(second.getMeta('marker')).toBe('persisted');
    } finally {
      second.close();
    }
  });

  it('records a clean shutdown on close and clears the flag on the next open', () => {
    const databasePath = path.join(createTemporaryDirectory(), 'ave.db');

    const first = openAppDatabase(databasePath);
    expect(first.getMeta('clean_shutdown')).toBe('0');
    first.close();

    expect(readMetaValue(databasePath, 'clean_shutdown')).toBe('1');

    const second = openAppDatabase(databasePath);
    expect(second.getMeta('clean_shutdown')).toBe('0');
    second.close();

    expect(readMetaValue(databasePath, 'clean_shutdown')).toBe('1');
  });

  it('closes the connection idempotently', () => {
    const database = openAppDatabase(path.join(createTemporaryDirectory(), 'ave.db'));

    database.close();
    expect(database.connection.open).toBe(false);
    expect(() => database.close()).not.toThrow();
    expect(database.connection.open).toBe(false);
  });
});
