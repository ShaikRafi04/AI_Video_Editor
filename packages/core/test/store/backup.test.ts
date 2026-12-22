import { readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BackupScheduler,
  createProject,
  openProject,
  writeBackup,
  type HistoryEntry,
  type ProjectBackupTarget,
} from '../../src/index';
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

function historyEntry(revisionBefore: number): HistoryEntry {
  return {
    revisionBefore,
    revisionAfter: revisionBefore + 1,
    label: 'backup test',
    source: 'user',
    patches: [],
    inversePatches: [],
  };
}

describe('backupNow', () => {
  it('writes a valid online backup and rotates to the newest 10', async () => {
    const folder = await tempDir();
    const store = createProject(folder, makeProject());

    try {
      store.commitDoc(makeProject(1), historyEntry(0));

      const names: string[] = [];
      for (let index = 0; index < 12; index += 1) {
        const info = await store.backupNow();
        names.push(info.fileName);
        expect(info.bytes).toBeGreaterThan(0);
        expect(info.path).toBe(path.join(folder, 'backups', info.fileName));
      }

      expect(new Set(names).size).toBe(12);
      const backups = store.listBackups();
      expect(backups).toHaveLength(10);
      expect(backups.map((backup) => backup.fileName)).not.toContain(names[0]);
      expect(backups.map((backup) => backup.fileName)).not.toContain(names[1]);
      expect(backups.map((backup) => backup.fileName)).toContain(names[11]);

      const latest = backups[0];
      expect(latest).toBeDefined();
      if (latest === undefined) throw new Error('missing latest backup');
      const db = new Database(latest.path, { readonly: true, fileMustExist: true });
      try {
        expect(db.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
        const revision = db.prepare('SELECT revision FROM project_doc WHERE id = 1').pluck().get();
        expect(revision).toBe(1);
      } finally {
        db.close();
      }
    } finally {
      store.close();
    }

    const opened = openProject(folder);
    try {
      expect(opened.integrityOk).toBe(true);
      expect(opened.backups).toHaveLength(10);
    } finally {
      opened.store.close();
    }
  });
});

describe('staged backups', () => {
  it('ignores .tmp files and removes the staged copy when backup fails', async () => {
    const folder = await tempDir();
    const store = createProject(folder, makeProject());
    let backupName = '';
    try {
      const info = await store.backupNow();
      backupName = info.fileName;
      const backupsDir = path.join(folder, 'backups');
      const preexisting = 'project-staged-0001.db.tmp';
      writeFileSync(path.join(backupsDir, preexisting), 'partial');
      expect(store.listBackups().map((entry) => entry.fileName)).toEqual([backupName]);
    } finally {
      store.close();
    }

    const backupsDir = path.join(folder, 'backups');
    const db = new Database(path.join(folder, 'project.db'));
    try {
      vi.spyOn(db, 'backup').mockImplementation(async (destination: string) => {
        writeFileSync(destination, 'partial');
        throw new Error('disk full');
      });
      await expect(writeBackup(db, folder)).rejects.toThrow('disk full');
    } finally {
      db.close();
    }

    expect(readdirSync(backupsDir).sort()).toEqual(
      [backupName, 'project-staged-0001.db.tmp'].sort(),
    );
  });
});

describe('BackupScheduler', () => {
  it('backs up every 50 commits or 5 minutes using the injected clock', async () => {
    let now = 1_000_000;
    let calls = 0;
    const target: ProjectBackupTarget = {
      async backupNow() {
        calls += 1;
        return {};
      },
    };
    const scheduler = new BackupScheduler({
      backup: target,
      intervalMs: 5 * 60_000,
      commitThreshold: 50,
      now: () => now,
    });

    for (let index = 0; index < 49; index += 1) {
      expect(await scheduler.recordCommit()).toBe(false);
    }
    expect(calls).toBe(0);

    expect(await scheduler.recordCommit()).toBe(true);
    expect(calls).toBe(1);

    for (let index = 0; index < 49; index += 1) {
      expect(await scheduler.recordCommit()).toBe(false);
    }
    expect(calls).toBe(1);
    expect(await scheduler.recordCommit()).toBe(true);
    expect(calls).toBe(2);

    now += 5 * 60_000 - 1;
    expect(await scheduler.tick()).toBe(false);
    expect(calls).toBe(2);

    now += 1;
    expect(await scheduler.tick()).toBe(true);
    expect(calls).toBe(3);
    expect(await scheduler.tick()).toBe(false);
    expect(calls).toBe(3);
  });

  it('backs up a real store after 50 commits', async () => {
    const folder = await tempDir();
    const store = createProject(folder, makeProject());
    try {
      const scheduler = new BackupScheduler({
        backup: store,
        commitThreshold: 50,
        intervalMs: 5 * 60_000,
        now: () => 0,
      });
      let doc = makeProject(0);
      for (let revision = 0; revision < 50; revision += 1) {
        const next = { ...doc, revision: revision + 1 };
        store.commitDoc(next, historyEntry(revision));
        doc = next;
        await scheduler.recordCommit();
      }
      expect(store.listBackups()).toHaveLength(1);
    } finally {
      store.close();
    }
  });
});
