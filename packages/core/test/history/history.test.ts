import Database from 'better-sqlite3';
import { newId, type Project } from '@ave/schema';
import { afterEach, describe, expect, it } from 'vitest';
import {
  canRedo,
  canUndo,
  closeProject,
  createProject,
  executeBatch,
  executeCommand,
  listHistory,
  openProject,
  redo,
  undo,
  type HistoryMeta,
} from '../../src/index';
import { TEST_ASSET_ID, createTestDoc, expectAveError, makeLinkedPair } from '../helpers/doc';
import { makeTempDir, removeWithRetry } from '../store/helpers';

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

function testProject(): { readonly doc: Project; readonly videoClipId: string } {
  const pair = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 60 });
  return {
    doc: createTestDoc({ v1Clips: [pair.video], a1Clips: [pair.audio] }),
    videoClipId: pair.video.id,
  };
}

function stable(doc: Project): Project {
  return { ...structuredClone(doc), revision: 0, updatedAt: '' };
}

function meta(
  label: string,
  source: HistoryMeta['source'] = 'user',
  now: HistoryMeta['now'] = '2026-12-22T12:00:00.000Z',
): HistoryMeta {
  return { label, source, now };
}

function withDatabase<T>(databasePath: string, action: (db: Database.Database) => T): T {
  const db = new Database(databasePath);
  try {
    return action(db);
  } finally {
    db.close();
  }
}

function findClip(doc: Project, clipId: string) {
  for (const sequence of doc.sequences) {
    for (const track of sequence.tracks) {
      for (const clip of track.clips) {
        if (clip.id === clipId) return clip;
      }
    }
  }
  return undefined;
}

describe('T-203 history execution', () => {
  it('executes one command, increments revision, and persists one history row', async () => {
    const folder = await tempDir();
    const { doc: initial, videoClipId } = testProject();
    const store = createProject(folder, initial);

    try {
      const now = '2026-12-22T12:00:00.000Z';
      const result = executeCommand(
        store,
        { op: 'set_clip_props', clipId: videoClipId, transform: { scale: 1.5 } },
        meta('Scale clip', 'user', now),
      );

      expect(result.revision).toBe(1);
      expect(result.doc.revision).toBe(1);
      expect(result.doc.updatedAt).toBe(now);
      expect(store.readDoc()).toEqual({ doc: result.doc, revision: 1 });
      expect(findClip(result.doc, videoClipId)?.transform?.scale).toBe(1.5);

      const history = listHistory(store);
      expect(history).toHaveLength(1);
      const entry = history[0]!;
      expect(entry).toMatchObject({
        seq: 1,
        revisionBefore: 0,
        revisionAfter: 1,
        label: 'Scale clip',
        source: 'user',
        undone: false,
        createdAt: now,
      });
      expect(entry.patches.length).toBeGreaterThan(0);
      expect(entry.inversePatches.length).toBeGreaterThan(0);
      expect(entry).toEqual(result.entry);
      expect(canUndo(store)).toBe(true);
      expect(canRedo(store)).toBe(false);

      const row = withDatabase(store.databasePath, (db) =>
        db.prepare('SELECT revision, updated_at FROM project_doc WHERE id = 1').get(),
      );
      expect(row).toEqual({ revision: 1, updated_at: now });
    } finally {
      store.close();
    }
  });

  it('applies executeBatch as one history row and undo reverses all ops', async () => {
    const folder = await tempDir();
    const { doc: initial, videoClipId } = testProject();
    const store = createProject(folder, initial);

    try {
      const now = '2026-12-22T12:01:00.000Z';
      const result = executeBatch(
        store,
        [
          {
            op: 'update_asset',
            assetId: TEST_ASSET_ID,
            status: 'ready_with_warnings',
            warnings: ['batch warning'],
          },
          { op: 'set_clip_props', clipId: videoClipId, transform: { scale: 1.25 } },
          { op: 'set_transcript_override', wordId: 'w1', text: 'Batch text' },
        ],
        { label: 'AI batch', source: 'ai', now: () => now },
      );

      expect(result.revision).toBe(1);
      expect(result.doc.assets[0]?.status).toBe('ready_with_warnings');
      expect(result.doc.assets[0]?.warnings).toEqual(['batch warning']);
      expect(findClip(result.doc, videoClipId)?.transform?.scale).toBe(1.25);
      expect(result.doc.transcriptOverrides).toEqual({ w1: 'Batch text' });

      const history = listHistory(store);
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({
        revisionBefore: 0,
        revisionAfter: 1,
        label: 'AI batch',
        source: 'ai',
        undone: false,
      });
      expect(
        withDatabase(store.databasePath, (db) =>
          db.prepare('SELECT COUNT(*) FROM history').pluck().get(),
        ),
      ).toBe(1);

      const undone = undo(store, { now: '2026-12-22T12:02:00.000Z' });
      expect(undone).toMatchObject({ action: 'undo', status: 'applied', revision: 2 });
      expect(undone.doc.revision).toBe(2);
      expect(undone.doc.updatedAt).toBe('2026-12-22T12:02:00.000Z');
      expect(stable(undone.doc)).toEqual(stable(initial));
      expect(canUndo(store)).toBe(false);
      expect(canRedo(store)).toBe(true);
      expect(listHistory(store)[0]?.undone).toBe(true);
    } finally {
      store.close();
    }
  });

  it('aborts a failing batch with zero SQLite writes and an unchanged revision', async () => {
    const folder = await tempDir();
    const { doc: initial } = testProject();
    const store = createProject(folder, initial);

    try {
      const projectBefore = withDatabase(store.databasePath, (db) =>
        db.prepare('SELECT revision, doc, updated_at FROM project_doc WHERE id = 1').get(),
      );
      const docBefore = store.readDoc();

      const error = expectAveError(
        () =>
          executeBatch(
            store,
            [
              { op: 'update_asset', assetId: TEST_ASSET_ID, status: 'ready_with_warnings' },
              {
                op: 'set_clip_props',
                clipId: newId('clip'),
                transform: { scale: 1.5 },
              },
              { op: 'set_transcript_override', wordId: 'w1', text: 'never applied' },
            ],
            meta('Bad batch'),
          ),
        'E_INTERNAL',
      );
      expect(error.reason).toBe('target clip not found');

      expect(store.readDoc()).toEqual(docBefore);
      expect(
        withDatabase(store.databasePath, (db) =>
          db.prepare('SELECT revision, doc, updated_at FROM project_doc WHERE id = 1').get(),
        ),
      ).toEqual(projectBefore);
      expect(
        withDatabase(store.databasePath, (db) =>
          db.prepare('SELECT COUNT(*) FROM history').pluck().get(),
        ),
      ).toBe(0);
      expect(canUndo(store)).toBe(false);
      expect(canRedo(store)).toBe(false);
    } finally {
      store.close();
    }
  });

  it('rejects an empty batch with AveError and no writes', async () => {
    const folder = await tempDir();
    const { doc: initial } = testProject();
    const store = createProject(folder, initial);

    try {
      expectAveError(() => executeBatch(store, [], meta('Empty')), 'E_INTERNAL');
      expect(store.readDoc()).toEqual({ doc: initial, revision: 0 });
      expect(
        withDatabase(store.databasePath, (db) =>
          db.prepare('SELECT COUNT(*) FROM history').pluck().get(),
        ),
      ).toBe(0);
    } finally {
      store.close();
    }
  });
});

describe('T-203 undo and redo', () => {
  it('undoes and redoes multiple steps with deep-equal documents and exact revision increments', async () => {
    const folder = await tempDir();
    const { doc: initial, videoClipId } = testProject();
    const store = createProject(folder, initial);

    try {
      const snapshots: Project[] = [stable(initial)];

      const first = executeCommand(
        store,
        {
          op: 'update_asset',
          assetId: TEST_ASSET_ID,
          status: 'ready_with_warnings',
          warnings: ['first'],
        },
        meta('First', 'user', '2026-12-22T12:00:01.000Z'),
      );
      expect(first.revision).toBe(1);
      snapshots.push(stable(first.doc));

      const second = executeCommand(
        store,
        { op: 'set_clip_props', clipId: videoClipId, transform: { scale: 1.3 } },
        meta('Second', 'user', '2026-12-22T12:00:02.000Z'),
      );
      expect(second.revision).toBe(2);
      snapshots.push(stable(second.doc));

      const third = executeCommand(
        store,
        { op: 'set_transcript_override', wordId: 'w1', text: 'Hello' },
        meta('Third', 'user', '2026-12-22T12:00:03.000Z'),
      );
      expect(third.revision).toBe(3);
      snapshots.push(stable(third.doc));

      const undoClocks = [
        '2026-12-22T12:00:04.000Z',
        '2026-12-22T12:00:05.000Z',
        '2026-12-22T12:00:06.000Z',
      ];
      for (let index = 0; index < 3; index += 1) {
        const result = undo(store, { now: undoClocks[index]! });
        expect(result).toMatchObject({ action: 'undo', status: 'applied', revision: 4 + index });
        expect(result.doc.revision).toBe(4 + index);
        expect(result.doc.updatedAt).toBe(undoClocks[index]);
        expect(stable(result.doc)).toEqual(snapshots[2 - index]);
      }
      expect(canUndo(store)).toBe(false);
      expect(canRedo(store)).toBe(true);

      const beforeNoop = withDatabase(store.databasePath, (db) =>
        db.prepare('SELECT revision, doc, updated_at FROM project_doc WHERE id = 1').get(),
      );
      const undoNoop = undo(store, { now: '2026-12-22T12:00:07.000Z' });
      expect(undoNoop).toMatchObject({ action: 'undo', status: 'noop', revision: 6, entry: null });
      expect(stable(undoNoop.doc)).toEqual(snapshots[0]);
      expect(
        withDatabase(store.databasePath, (db) =>
          db.prepare('SELECT revision, doc, updated_at FROM project_doc WHERE id = 1').get(),
        ),
      ).toEqual(beforeNoop);

      const redoClocks = [
        '2026-12-22T12:00:08.000Z',
        '2026-12-22T12:00:09.000Z',
        '2026-12-22T12:00:10.000Z',
      ];
      for (let index = 0; index < 3; index += 1) {
        const result = redo(store, { now: redoClocks[index]! });
        expect(result).toMatchObject({ action: 'redo', status: 'applied', revision: 7 + index });
        expect(result.doc.revision).toBe(7 + index);
        expect(result.doc.updatedAt).toBe(redoClocks[index]);
        expect(stable(result.doc)).toEqual(snapshots[index + 1]);
      }
      expect(canUndo(store)).toBe(true);
      expect(canRedo(store)).toBe(false);

      const redoNoop = redo(store, { now: '2026-12-22T12:00:11.000Z' });
      expect(redoNoop).toMatchObject({ action: 'redo', status: 'noop', revision: 9, entry: null });
      expect(stable(redoNoop.doc)).toEqual(snapshots[3]);
      expect(listHistory(store).map((entry) => entry.undone)).toEqual([false, false, false]);
    } finally {
      store.close();
    }
  });

  it('clears the redo branch when a new command runs after an undo', async () => {
    const folder = await tempDir();
    const { doc: initial, videoClipId } = testProject();
    const store = createProject(folder, initial);

    try {
      const first = executeCommand(
        store,
        { op: 'update_asset', assetId: TEST_ASSET_ID, warnings: ['keep'] },
        meta('First'),
      );
      const second = executeCommand(
        store,
        { op: 'set_transcript_override', wordId: 'w1', text: 'drop me' },
        meta('Second'),
      );
      const undone = undo(store, { now: '2026-12-22T12:03:00.000Z' });
      expect(undone.revision).toBe(3);
      expect(stable(undone.doc)).toEqual(stable(first.doc));
      expect(second.doc.transcriptOverrides).toEqual({ w1: 'drop me' });

      const third = executeCommand(
        store,
        { op: 'set_clip_props', clipId: videoClipId, transform: { scale: 1.4 } },
        meta('Third', 'user', '2026-12-22T12:04:00.000Z'),
      );
      expect(third.revision).toBe(4);
      expect(canRedo(store)).toBe(false);

      const redoNoop = redo(store, { now: '2026-12-22T12:05:00.000Z' });
      expect(redoNoop).toMatchObject({ action: 'redo', status: 'noop', revision: 4, entry: null });
      expect(stable(redoNoop.doc)).toEqual(stable(third.doc));

      const history = listHistory(store);
      expect(history.map((entry) => entry.label)).toEqual(['First', 'Third']);
      expect(history.map((entry) => entry.undone)).toEqual([false, false]);
      expect(history.map((entry) => entry.seq)).toEqual([1, 3]);
      expect(
        withDatabase(store.databasePath, (db) =>
          db.prepare('SELECT COUNT(*) FROM history').pluck().get(),
        ),
      ).toBe(2);
      expect(third.doc.transcriptOverrides).toEqual({});

      const undoneThird = undo(store, { now: '2026-12-22T12:06:00.000Z' });
      expect(undoneThird.revision).toBe(5);
      expect(stable(undoneThird.doc)).toEqual(stable(first.doc));

      const redoneThird = redo(store, { now: '2026-12-22T12:07:00.000Z' });
      expect(redoneThird.revision).toBe(6);
      expect(stable(redoneThird.doc)).toEqual(stable(third.doc));
    } finally {
      store.close();
    }
  });

  it('persists undo/redo state across closeProject and openProject', async () => {
    const folder = await tempDir();
    const { doc: initial, videoClipId } = testProject();
    const store = createProject(folder, initial);
    let reopened: ReturnType<typeof openProject> | undefined;

    try {
      const first = executeCommand(
        store,
        { op: 'update_asset', assetId: TEST_ASSET_ID, warnings: ['one'] },
        meta('First'),
      );
      const second = executeCommand(
        store,
        { op: 'set_clip_props', clipId: videoClipId, transform: { scale: 1.6 } },
        meta('Second'),
      );
      const undone = undo(store, { now: '2026-12-22T12:08:00.000Z' });
      expect(undone.revision).toBe(3);
      expect(stable(undone.doc)).toEqual(stable(first.doc));

      closeProject(store);
      reopened = openProject(folder);
      expect(reopened.integrityOk).toBe(true);
      expect(reopened.uncleanShutdown).toBe(false);

      const read = reopened.store.readDoc();
      expect(read.revision).toBe(3);
      expect(stable(read.doc)).toEqual(stable(first.doc));
      expect(listHistory(reopened.store).map((entry) => [entry.label, entry.undone])).toEqual([
        ['First', false],
        ['Second', true],
      ]);
      expect(canUndo(reopened.store)).toBe(true);
      expect(canRedo(reopened.store)).toBe(true);

      const redone = redo(reopened.store, { now: '2026-12-22T12:09:00.000Z' });
      expect(redone).toMatchObject({ action: 'redo', status: 'applied', revision: 4 });
      expect(stable(redone.doc)).toEqual(stable(second.doc));
      expect(canRedo(reopened.store)).toBe(false);

      const undoneAgain = undo(reopened.store, { now: '2026-12-22T12:10:00.000Z' });
      expect(undoneAgain).toMatchObject({ action: 'undo', status: 'applied', revision: 5 });
      expect(stable(undoneAgain.doc)).toEqual(stable(first.doc));
      expect(canRedo(reopened.store)).toBe(true);
    } finally {
      if (reopened !== undefined) closeProject(reopened.store);
      else closeProject(store);
    }
  });

  it('returns typed no-ops at stack boundaries without mutating the store', async () => {
    const folder = await tempDir();
    const { doc: initial, videoClipId } = testProject();
    const store = createProject(folder, initial);

    try {
      const rawBefore = withDatabase(store.databasePath, (db) =>
        db.prepare('SELECT revision, doc, updated_at FROM project_doc WHERE id = 1').get(),
      );

      const undoAtStart = undo(store, { now: '2026-12-22T12:11:00.000Z' });
      expect(undoAtStart).toMatchObject({
        action: 'undo',
        status: 'noop',
        revision: 0,
        entry: null,
      });
      expect(undoAtStart.doc).toEqual(initial);

      const redoAtStart = redo(store, { now: '2026-12-22T12:12:00.000Z' });
      expect(redoAtStart).toMatchObject({
        action: 'redo',
        status: 'noop',
        revision: 0,
        entry: null,
      });
      expect(redoAtStart.doc).toEqual(initial);

      expect(
        withDatabase(store.databasePath, (db) =>
          db.prepare('SELECT revision, doc, updated_at FROM project_doc WHERE id = 1').get(),
        ),
      ).toEqual(rawBefore);
      expect(canUndo(store)).toBe(false);
      expect(canRedo(store)).toBe(false);

      executeCommand(
        store,
        { op: 'set_clip_props', clipId: videoClipId, transform: { scale: 1.2 } },
        meta('Tip'),
      );
      const tip = store.readDoc();
      const rawAtTip = withDatabase(store.databasePath, (db) =>
        db.prepare('SELECT revision, doc, updated_at FROM project_doc WHERE id = 1').get(),
      );
      const redoAtTip = redo(store, { now: '2026-12-22T12:13:00.000Z' });
      expect(redoAtTip).toMatchObject({
        action: 'redo',
        status: 'noop',
        revision: 1,
        entry: null,
      });
      expect(redoAtTip.doc).toEqual(tip.doc);
      expect(
        withDatabase(store.databasePath, (db) =>
          db.prepare('SELECT revision, doc, updated_at FROM project_doc WHERE id = 1').get(),
        ),
      ).toEqual(rawAtTip);
    } finally {
      store.close();
    }
  });

  it('refuses undo and redo that would violate project invariants without writing', async () => {
    const folder = await tempDir();
    const { doc: initial, videoClipId } = testProject();
    const store = createProject(folder, initial);

    try {
      executeCommand(
        store,
        { op: 'set_clip_props', clipId: videoClipId, transform: { scale: 1.5 } },
        meta('Scale'),
      );
      const badPatch = JSON.stringify([{ op: 'remove', path: ['assets', 0] }]);
      withDatabase(store.databasePath, (db) => {
        db.prepare('UPDATE history SET inverse_patches = ? WHERE seq = 1').run(badPatch);
      });

      const docBefore = store.readDoc();
      const projectBefore = withDatabase(store.databasePath, (db) =>
        db.prepare('SELECT revision, doc, updated_at FROM project_doc WHERE id = 1').get(),
      );
      expectAveError(() => undo(store, { now: '2026-12-22T12:14:00.000Z' }), 'E_INVARIANT');
      expect(store.readDoc()).toEqual(docBefore);
      expect(
        withDatabase(store.databasePath, (db) =>
          db.prepare('SELECT revision, doc, updated_at FROM project_doc WHERE id = 1').get(),
        ),
      ).toEqual(projectBefore);
      expect(
        withDatabase(store.databasePath, (db) =>
          db.prepare('SELECT undone FROM history WHERE seq = 1').pluck().get(),
        ),
      ).toBe(0);

      withDatabase(store.databasePath, (db) => {
        db.prepare('UPDATE history SET inverse_patches = ?, patches = ? WHERE seq = 1').run(
          JSON.stringify([{ op: 'replace', path: ['revision'], value: 0 }]),
          '[]',
        );
      });
      executeCommand(
        store,
        { op: 'set_transcript_override', wordId: 'w2', text: 'x' },
        meta('Override'),
      );
      undo(store, { now: '2026-12-22T12:15:00.000Z' });

      withDatabase(store.databasePath, (db) => {
        db.prepare('UPDATE history SET patches = ? WHERE seq = 2').run(badPatch);
      });
      const redoBefore = store.readDoc();
      expectAveError(() => redo(store, { now: '2026-12-22T12:16:00.000Z' }), 'E_INVARIANT');
      expect(store.readDoc()).toEqual(redoBefore);
      expect(
        withDatabase(store.databasePath, (db) =>
          db.prepare('SELECT undone FROM history WHERE seq = 2').pluck().get(),
        ),
      ).toBe(1);
    } finally {
      store.close();
    }
  });
});
