import { closeSync, existsSync, openSync, statSync, writeSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { AveError } from '@ave/schema';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PROJECT_FOLDERS,
  closeProject,
  createProject,
  openProject,
  type HistoryEntry,
} from '../../src/index';
import { runMigrations } from '../../src/store/migrations';
import { makeProject, makeTempDir, removeWithRetry } from './helpers';

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await makeTempDir();
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await removeWithRetry(dir);
  }
});

function historyEntry(revisionBefore: number, revisionAfter = revisionBefore + 1): HistoryEntry {
  return {
    revisionBefore,
    revisionAfter,
    label: 'test commit',
    source: 'system',
    patches: [],
    inversePatches: [],
  };
}

function errorOf(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error('expected an error');
}

function raw<T>(databasePath: string, action: (db: Database.Database) => T): T {
  const db = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    return action(db);
  } finally {
    db.close();
  }
}

describe('createProject', () => {
  it('creates the PRD 8.8 folder tree, schema, and revision 0 document', async () => {
    const folder = await tempDir();
    const store = createProject(folder, makeProject());

    try {
      for (const relative of PROJECT_FOLDERS) {
        expect(statSync(path.join(folder, relative)).isDirectory()).toBe(true);
      }
      expect(existsSync(store.databasePath)).toBe(true);

      const read = store.readDoc();
      expect(read.revision).toBe(0);
      expect(read.doc.revision).toBe(0);
      expect(read.doc.name).toBe('Store test project');

      const meta = raw(store.databasePath, (db) =>
        Object.fromEntries(
          db
            .prepare('SELECT key, value FROM meta ORDER BY key')
            .all()
            .map((row) => {
              const record = row as { key: string; value: string };
              return [record.key, record.value];
            }),
        ),
      );
      expect(meta).toEqual({ clean_shutdown: '0', schema_version: '1' });
    } finally {
      store.close();
    }
  });

  it('rejects an existing project instead of overwriting it', async () => {
    const folder = await tempDir();
    createProject(folder, makeProject()).close();

    const error = errorOf(() => createProject(folder, makeProject()));
    expect(error).toBeInstanceOf(AveError);
    expect((error as AveError).code).toBe('E_INTERNAL');
    expect((error as AveError).reason).toBe('project already exists');
  });

  it('rejects an invalid initial document before creating a database', async () => {
    const folder = await tempDir();
    const invalid = { ...makeProject(), schemaVersion: '2.0.0' } as unknown as ReturnType<
      typeof makeProject
    >;

    const error = errorOf(() => createProject(folder, invalid));
    expect(error).toBeInstanceOf(AveError);
    expect((error as AveError).reason).toBe('invalid project document');
    expect(existsSync(path.join(folder, 'project.db'))).toBe(false);
  });
});

describe('migrations', () => {
  it('applies the exact PRD 13.2 schema once and is idempotent', async () => {
    const folder = await tempDir();
    const databasePath = path.join(folder, 'migrations.db');
    const db = new Database(databasePath);

    try {
      expect(runMigrations(db)).toBe(1);
      expect(runMigrations(db)).toBe(1);
      expect(runMigrations(db)).toBe(1);

      const version = db
        .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
        .pluck()
        .get();
      expect(version).toBe('1');

      const tables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .pluck()
        .all();
      expect(tables).toEqual([
        'ai_usage',
        'artifacts',
        'history',
        'jobs',
        'meta',
        'project_doc',
        'segment_cache',
      ]);

      const indexes = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'")
        .pluck()
        .all();
      expect(indexes.sort()).toEqual(['jobs_state', 'segment_cache_lru']);
    } finally {
      db.close();
    }
  });

  it('enforces the project_doc singleton and history source CHECK constraints', async () => {
    const folder = await tempDir();
    createProject(folder, makeProject()).close();
    const databasePath = path.join(folder, 'project.db');
    const db = new Database(databasePath);

    try {
      expect(() =>
        db
          .prepare(
            "INSERT INTO project_doc(id, revision, doc, updated_at) VALUES (2, 0, '{}', 'x')",
          )
          .run(),
      ).toThrow(/CHECK/);

      expect(() =>
        db
          .prepare(
            `INSERT INTO history(revision_before, revision_after, label, source, patches,
              inverse_patches, created_at) VALUES (0, 1, 'bad', 'robot', '[]', '[]', 'x')`,
          )
          .run(),
      ).toThrow(/CHECK/);

      expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    } finally {
      db.close();
    }
  });
});

describe('commitDoc', () => {
  it('updates project_doc and inserts history in one transaction', async () => {
    const folder = await tempDir();
    const store = createProject(folder, makeProject());

    try {
      const result = store.commitDoc(makeProject(1), historyEntry(0));
      expect(result.revision).toBe(1);

      const read = store.readDoc();
      expect(read.revision).toBe(1);
      expect(read.doc.revision).toBe(1);

      const row = raw(store.databasePath, (db) =>
        db
          .prepare(
            `SELECT revision_before, revision_after, label, source, patches,
              inverse_patches, undone FROM history ORDER BY seq`,
          )
          .all(),
      );
      expect(row).toEqual([
        {
          revision_before: 0,
          revision_after: 1,
          label: 'test commit',
          source: 'system',
          patches: '[]',
          inverse_patches: '[]',
          undone: 0,
        },
      ]);
    } finally {
      store.close();
    }
  });

  it('rejects document and history revision mismatches without writing history', async () => {
    const folder = await tempDir();
    const store = createProject(folder, makeProject());

    try {
      const cases: Array<[() => unknown, string]> = [
        [() => store.commitDoc(makeProject(2), historyEntry(0)), 'revision mismatch'],
        [() => store.commitDoc(makeProject(1), historyEntry(1, 2)), 'revision mismatch'],
        [() => store.commitDoc(makeProject(1), historyEntry(0, 2)), 'revision mismatch'],
        [() => store.commitDoc(makeProject(0), historyEntry(0)), 'revision mismatch'],
      ];

      for (const [action, reason] of cases) {
        const error = errorOf(action);
        expect(error).toBeInstanceOf(AveError);
        expect((error as AveError).code).toBe('E_INVARIANT');
        expect((error as AveError).reason).toBe(reason);
      }

      expect(store.readDoc().revision).toBe(0);
      expect(
        raw(store.databasePath, (db) => db.prepare('SELECT COUNT(*) FROM history').pluck().get()),
      ).toBe(0);
    } finally {
      store.close();
    }
  });

  it('rolls back the document update when the history insert throws mid-transaction', async () => {
    const folder = await tempDir();
    const store = createProject(folder, makeProject());

    try {
      const poisoned = { ...historyEntry(0), patches: [1n] as unknown[] };
      expect(() => store.commitDoc(makeProject(1), poisoned)).toThrow();

      expect(store.readDoc().revision).toBe(0);
      expect(
        raw(store.databasePath, (db) => db.prepare('SELECT COUNT(*) FROM history').pluck().get()),
      ).toBe(0);
    } finally {
      store.close();
    }
  });

  it('rejects a commit when another connection advances the revision first', async () => {
    const folder = await tempDir();
    const store = createProject(folder, makeProject());

    try {
      const advanced = makeProject(1);
      const other = new Database(store.databasePath);
      try {
        other
          .prepare('UPDATE project_doc SET revision = ?, doc = ?, updated_at = ? WHERE id = 1')
          .run(advanced.revision, JSON.stringify(advanced), new Date().toISOString());
      } finally {
        other.close();
      }

      const error = errorOf(() => store.commitDoc(makeProject(1), historyEntry(0)));
      expect(error).toBeInstanceOf(AveError);
      expect((error as AveError).code).toBe('E_INVARIANT');
      expect((error as AveError).reason).toBe('revision mismatch');
      expect(store.readDoc().revision).toBe(1);
      expect(
        raw(store.databasePath, (db) => db.prepare('SELECT COUNT(*) FROM history').pluck().get()),
      ).toBe(0);
    } finally {
      store.close();
    }
  });

  it('validates the new document before changing either table', async () => {
    const folder = await tempDir();
    const store = createProject(folder, makeProject());

    try {
      const invalid = { ...makeProject(1), schemaVersion: '2.0.0' } as unknown as ReturnType<
        typeof makeProject
      >;
      const error = errorOf(() => store.commitDoc(invalid, historyEntry(0)));
      expect(error).toBeInstanceOf(AveError);
      expect((error as AveError).reason).toBe('invalid project document');
      expect(store.readDoc().revision).toBe(0);
    } finally {
      store.close();
    }
  });
});

describe('openProject and closeProject', () => {
  it('distinguishes clean and unclean shutdowns, runs integrity check, and lists backups', async () => {
    const folder = await tempDir();
    createProject(folder, makeProject()).close();

    const clean = openProject(folder);
    expect(clean.uncleanShutdown).toBe(false);
    expect(clean.integrityOk).toBe(true);
    expect(clean.integrityMessages).toEqual(['ok']);
    expect(clean.backups).toEqual([]);
    expect(clean.store.readDoc().revision).toBe(0);
    closeProject(clean.store);

    const rawDb = new Database(path.join(folder, 'project.db'));
    rawDb.prepare("UPDATE meta SET value = '0' WHERE key = 'clean_shutdown'").run();
    rawDb.close();

    const unclean = openProject(folder);
    expect(unclean.uncleanShutdown).toBe(true);
    expect(unclean.integrityOk).toBe(true);
    expect(unclean.integrityMessages).toEqual(['ok']);
    unclean.store.close();

    const final = openProject(folder);
    expect(final.uncleanShutdown).toBe(false);
    final.store.close();
  });

  it('reports a missing project database without creating one', async () => {
    const folder = await tempDir();
    const error = errorOf(() => openProject(folder));
    expect(error).toBeInstanceOf(AveError);
    expect((error as AveError).reason).toBe('project database missing');
    expect(existsSync(path.join(folder, 'project.db'))).toBe(false);
  });
});

describe('closed store guards', () => {
  it('rejects document, integrity, and backup operations after close', async () => {
    const folder = await tempDir();
    const store = createProject(folder, makeProject());
    store.close();

    const syncCalls: Array<() => unknown> = [
      () => store.readDoc(),
      () => store.commitDoc(makeProject(1), historyEntry(0)),
      () => store.integrityCheck(),
    ];
    for (const action of syncCalls) {
      const error = errorOf(action);
      expect(error).toBeInstanceOf(AveError);
      expect((error as AveError).reason).toBe('store closed');
    }

    const backupError = await store.backupNow().catch((error: unknown) => error);
    expect(backupError).toBeInstanceOf(AveError);
    expect((backupError as AveError).reason).toBe('store closed');
  });
});

describe('corrupt project database recovery', () => {
  it('reports integrity failure without throwing and still lists backups', async () => {
    const folder = await tempDir();
    const store = createProject(folder, makeProject());
    const backup = await store.backupNow();
    const databasePath = store.databasePath;
    store.close();

    const db = new Database(databasePath);
    let pageSize = 0;
    let corruptPage = 0;
    try {
      pageSize = Number(db.pragma('page_size', { simple: true }));
      db.exec('CREATE TABLE corrupt_me(a TEXT)');
      const insert = db.prepare<[string]>('INSERT INTO corrupt_me(a) VALUES (?)');
      const fill = db.transaction(() => {
        for (let index = 0; index < 200; index += 1) insert.run('x'.repeat(500));
      });
      fill();
      db.pragma('wal_checkpoint(TRUNCATE)');
      corruptPage = Number(
        db
          .prepare("SELECT MAX(pageno) FROM dbstat WHERE name = 'corrupt_me' AND pagetype = 'leaf'")
          .pluck()
          .get(),
      );
    } finally {
      db.close();
    }
    expect(pageSize).toBeGreaterThan(0);
    expect(corruptPage).toBeGreaterThan(1);

    const fd = openSync(databasePath, 'r+');
    try {
      writeSync(fd, Buffer.alloc(pageSize, 0xff), 0, pageSize, (corruptPage - 1) * pageSize);
    } finally {
      closeSync(fd);
    }

    const opened = openProject(folder);
    try {
      expect(opened.integrityOk).toBe(false);
      expect(opened.integrityMessages.length).toBeGreaterThan(0);
      expect(opened.backups.map((entry) => entry.fileName)).toContain(backup.fileName);
    } finally {
      opened.store.close();
    }
  });
});
