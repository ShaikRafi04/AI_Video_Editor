import Database from 'better-sqlite3';
import { Patch as PatchSchema, isId, type Project, type TimelineOpInput } from '@ave/schema';
import { afterEach, describe, expect, it } from 'vitest';
import * as core from '../../src/index';
import {
  ApprovalIssuer,
  applyPatch,
  createPatch,
  createProject,
  executeCommand,
  listHistory,
  undo,
  validateProject,
  type ApprovalToken,
  type Patch,
} from '../../src/index';
import {
  TEST_ASSET_ID,
  createTestDoc,
  expectAveError,
  makeAudioClip,
  makeLinkedPair,
} from '../helpers/doc';
import { makeTempDir, removeWithRetry } from '../store/helpers';

const FIXED_NOW = '2026-12-23T12:00:00.000Z';
const APPLY_NOW = '2026-12-23T12:01:00.000Z';
const UNDO_NOW = '2026-12-23T12:02:00.000Z';
const DURATION_WARNING = 'This patch removes more than 30% of the timeline.';
const CLIPS_WARNING = 'This patch deletes more than 50 clips.';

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

function baseProject(): { readonly doc: Project; readonly videoClipId: string } {
  const pair = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 100 });
  return {
    doc: createTestDoc({ v1Clips: [pair.video], a1Clips: [pair.audio] }),
    videoClipId: pair.video.id,
  };
}

function stable(doc: Project): Project {
  return { ...structuredClone(doc), revision: 0, updatedAt: '' };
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

function rawSnapshot(store: { readonly databasePath: string }): {
  readonly row: unknown;
  readonly historyCount: number;
} {
  const db = new Database(store.databasePath, { readonly: true, fileMustExist: true });
  try {
    const row = db.prepare('SELECT revision, doc, updated_at FROM project_doc WHERE id = 1').get();
    const historyCount = Number(db.prepare('SELECT COUNT(*) FROM history').pluck().get());
    return { row, historyCount };
  } finally {
    db.close();
  }
}

function sampleOps(videoClipId: string): TimelineOpInput[] {
  return [
    {
      op: 'update_asset',
      assetId: TEST_ASSET_ID,
      status: 'ready_with_warnings',
      warnings: ['patched'],
    },
    { op: 'set_clip_props', clipId: videoClipId, transform: { scale: 1.5 } },
    { op: 'set_transcript_override', wordId: 'w1', text: 'Patched text' },
  ];
}

describe('createPatch', () => {
  it('creates a schema-valid patch and preview without mutating input or writing SQLite', async () => {
    const folder = await tempDir();
    const { doc, videoClipId } = baseProject();
    const store = createProject(folder, doc);

    try {
      const projectBefore = structuredClone(doc);
      const ops = sampleOps(videoClipId);
      const opsBefore = structuredClone(ops);
      const sqliteBefore = rawSnapshot(store);

      const result = createPatch(doc, ops, 0, {
        label: 'Apply three edits',
        summary: 'Three safe edits',
        source: 'ai',
        now: FIXED_NOW,
      });

      expect(PatchSchema.safeParse(result.patch).success).toBe(true);
      expect(isId('patch', result.patch.id)).toBe(true);
      expect(result.patch).toMatchObject({
        baseRevision: 0,
        source: 'ai',
        label: 'Apply three edits',
        summary: 'Three safe edits',
        createdAt: FIXED_NOW,
      });
      expect(result.patch.stats).toEqual({
        beforeFrames: 100,
        afterFrames: 100,
        cuts: 1,
        removedFrames: 0,
      });
      expect(result.patch.warnings).toEqual([]);
      expect(result.previewDoc.revision).toBe(0);
      expect(result.previewDoc.updatedAt).toBe(doc.updatedAt);
      expect(result.previewDoc.assets[0]?.status).toBe('ready_with_warnings');
      expect(result.previewDoc.assets[0]?.warnings).toEqual(['patched']);
      expect(findClip(result.previewDoc, videoClipId)?.transform?.scale).toBe(1.5);
      expect(result.previewDoc.transcriptOverrides).toEqual({ w1: 'Patched text' });
      expect(validateProject(result.previewDoc).filter((v) => v.severity === 'error')).toEqual([]);

      expect(doc).toEqual(projectBefore);
      expect(ops).toEqual(opsBefore);
      expect(store.readDoc()).toEqual({ doc, revision: 0 });
      expect(rawSnapshot(store)).toEqual(sqliteBefore);
    } finally {
      store.close();
    }
  });

  it('honours supplied stats and warnings and defaults summary from the label', () => {
    const { doc, videoClipId } = baseProject();
    const stats = { beforeFrames: 200, afterFrames: 150, cuts: 4, removedFrames: 50 };
    const result = createPatch(
      doc,
      [{ op: 'set_clip_props', clipId: videoClipId, transform: { scale: 1.25 } }],
      0,
      {
        label: 'Custom stats',
        source: 'user',
        stats,
        warnings: ['existing warning'],
        now: FIXED_NOW,
      },
    );

    expect(result.patch.stats).toEqual(stats);
    expect(result.patch.warnings).toEqual(['existing warning']);
    expect(result.patch.summary).toBe('Custom stats');
    expect(result.patch.source).toBe('user');
  });

  it('rejects empty ops, invalid ops, invalid meta and stale base revisions', () => {
    const { doc, videoClipId } = baseProject();
    const projectBefore = structuredClone(doc);
    const ops = sampleOps(videoClipId);

    expectAveError(
      () => createPatch(doc, [], 0, { label: 'Empty', source: 'ai', now: FIXED_NOW }),
      'E_INTERNAL',
    );
    expectAveError(
      () =>
        createPatch(
          doc,
          [{ op: 'run_shell', cmd: 'rm -rf /' }] as unknown as TimelineOpInput[],
          0,
          { label: 'Bad op', source: 'ai', now: FIXED_NOW },
        ),
      'E_INTERNAL',
    );
    expectAveError(
      () => createPatch(doc, ops, 1, { label: 'Stale', source: 'ai', now: FIXED_NOW }),
      'E_PATCH_STALE',
    );
    expectAveError(
      () => createPatch(doc, ops, 0, { label: '   ', source: 'ai', now: FIXED_NOW }),
      'E_INTERNAL',
    );
    expectAveError(
      () =>
        createPatch(doc, ops, 0, {
          label: 'Bad source',
          source: 'import' as never,
          now: FIXED_NOW,
        }),
      'E_INTERNAL',
    );

    expect(doc).toEqual(projectBefore);
  });

  it('warns when more than 30% duration is removed or more than 50 clips are deleted', () => {
    const { doc, videoClipId } = baseProject();
    const trimmed = createPatch(
      doc,
      [{ op: 'trim_clip', clipId: videoClipId, edge: 'end', deltaFrames: -31 }],
      0,
      {
        label: 'Trim 31 frames',
        source: 'ai',
        warnings: ['existing warning'],
        now: FIXED_NOW,
      },
    );

    expect(trimmed.patch.stats).toEqual({
      beforeFrames: 100,
      afterFrames: 69,
      cuts: 1,
      removedFrames: 31,
    });
    expect(trimmed.patch.warnings).toEqual(['existing warning', DURATION_WARNING]);

    const pair = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 1000 });
    const a2Clips = Array.from({ length: 51 }, (_, index) =>
      makeAudioClip({
        assetId: TEST_ASSET_ID,
        timelineStartFrame: index,
        durationFrames: 1,
      }),
    );
    const manyClipsDoc = createTestDoc({
      v1Clips: [pair.video],
      a1Clips: [pair.audio],
      a2Clips,
    });
    const deleted = createPatch(
      manyClipsDoc,
      [{ op: 'delete_clips', clipIds: a2Clips.map((clip) => clip.id), ripple: false }],
      0,
      { label: 'Delete 51 clips', source: 'ai', now: FIXED_NOW },
    );

    expect(deleted.patch.stats).toEqual({
      beforeFrames: 1000,
      afterFrames: 1000,
      cuts: 1,
      removedFrames: 0,
    });
    expect(deleted.patch.warnings).toEqual([CLIPS_WARNING]);
  });

  it('does not warn at exactly 30% duration removed or exactly 50 clips deleted', () => {
    const pair = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 1000 });
    const a2Clips = Array.from({ length: 50 }, (_, index) =>
      makeAudioClip({
        assetId: TEST_ASSET_ID,
        timelineStartFrame: index,
        durationFrames: 1,
      }),
    );
    const doc = createTestDoc({
      v1Clips: [pair.video],
      a1Clips: [pair.audio],
      a2Clips,
    });
    const result = createPatch(
      doc,
      [
        { op: 'trim_clip', clipId: pair.video.id, edge: 'end', deltaFrames: -300 },
        { op: 'delete_clips', clipIds: a2Clips.map((clip) => clip.id), ripple: false },
      ],
      0,
      { label: 'Exact thresholds', source: 'ai', now: FIXED_NOW },
    );

    expect(result.patch.stats.removedFrames).toBe(300);
    expect(result.patch.warnings).toEqual([]);
  });
});

describe('ApprovalIssuer and applyPatch', () => {
  it('rejects missing, forged, crafted and cloned tokens with zero SQLite writes', async () => {
    const folder = await tempDir();
    const { doc, videoClipId } = baseProject();
    const store = createProject(folder, doc);

    try {
      const { patch } = createPatch(doc, sampleOps(videoClipId), 0, {
        label: 'Apply edits',
        source: 'ai',
        now: FIXED_NOW,
      });
      let now = 1_000_000;
      const issuer = new ApprovalIssuer({ nowMs: () => now });
      const sqliteBefore = rawSnapshot(store);

      expectAveError(() => applyPatch(store, patch, undefined as never, issuer), 'E_INTERNAL');
      expectAveError(() => applyPatch(store, patch, null as never, issuer), 'E_INTERNAL');
      expectAveError(() => applyPatch(store, patch, 'forged-token' as never, issuer), 'E_INTERNAL');
      expectAveError(
        () => applyPatch(store, patch, Object.freeze({}) as unknown as ApprovalToken, issuer),
        'E_INTERNAL',
      );
      expectAveError(
        () =>
          applyPatch(
            store,
            patch,
            JSON.parse('{"token":"forged"}') as unknown as ApprovalToken,
            issuer,
          ),
        'E_INTERNAL',
      );
      const valid = issuer.mint(patch.id, patch.baseRevision);
      now += 1;
      const cloned = structuredClone(valid) as ApprovalToken;
      expectAveError(() => applyPatch(store, patch, cloned, issuer), 'E_INTERNAL');

      expect(rawSnapshot(store)).toEqual(sqliteBefore);
      expect(store.readDoc()).toEqual({ doc, revision: 0 });
    } finally {
      store.close();
    }
  });

  it('applies a multi-op patch as one history row and one undo step, and rejects token replay', async () => {
    const folder = await tempDir();
    const { doc, videoClipId } = baseProject();
    const store = createProject(folder, doc);

    try {
      const { patch, previewDoc } = createPatch(doc, sampleOps(videoClipId), 0, {
        label: 'Apply three edits',
        source: 'ai',
        now: FIXED_NOW,
      });
      const issuer = new ApprovalIssuer({ nowMs: () => 1_000_000 });
      const token = issuer.mint(patch.id, patch.baseRevision);

      const result = applyPatch(store, patch, token, issuer, { now: APPLY_NOW });

      expect(result.revision).toBe(1);
      expect(result.doc.revision).toBe(1);
      expect(result.doc.updatedAt).toBe(APPLY_NOW);
      expect(stable(result.doc)).toEqual(stable(previewDoc));
      expect(store.readDoc()).toEqual({ doc: result.doc, revision: 1 });
      const history = listHistory(store);
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({
        revisionBefore: 0,
        revisionAfter: 1,
        label: 'Apply three edits',
        source: 'ai',
        undone: false,
        createdAt: APPLY_NOW,
      });
      expect(rawSnapshot(store).historyCount).toBe(1);

      const afterFirst = rawSnapshot(store);
      expectAveError(
        () => applyPatch(store, patch, token, issuer, { now: APPLY_NOW }),
        'E_INTERNAL',
      );
      expect(rawSnapshot(store)).toEqual(afterFirst);
      expect(store.readDoc().revision).toBe(1);

      const undone = undo(store, { now: UNDO_NOW });
      expect(undone).toMatchObject({ action: 'undo', status: 'applied', revision: 2 });
      expect(undone.doc.revision).toBe(2);
      expect(undone.doc.updatedAt).toBe(UNDO_NOW);
      expect(stable(undone.doc)).toEqual(stable(doc));
      expect(findClip(undone.doc, videoClipId)?.transform?.scale).toBe(1);
      expect(undone.doc.assets[0]?.status).toBe('ready');
      expect(undone.doc.transcriptOverrides).toEqual({});
      expect(listHistory(store)).toHaveLength(1);
      expect(listHistory(store)[0]?.undone).toBe(true);
    } finally {
      store.close();
    }
  });

  it('rejects expired tokens at the 10-minute boundary with zero writes and accepts just before', async () => {
    const folder = await tempDir();
    const { doc, videoClipId } = baseProject();
    const store = createProject(folder, doc);

    try {
      const { patch } = createPatch(doc, sampleOps(videoClipId), 0, {
        label: 'Expiry check',
        source: 'ai',
        now: FIXED_NOW,
      });
      let now = 1_000_000;
      const issuer = new ApprovalIssuer({ nowMs: () => now });
      const expired = issuer.mint(patch.id, patch.baseRevision);
      const sqliteBefore = rawSnapshot(store);
      now += 600_000;

      expectAveError(
        () => applyPatch(store, patch, expired, issuer, { now: APPLY_NOW }),
        'E_INTERNAL',
      );
      expect(rawSnapshot(store)).toEqual(sqliteBefore);
      expect(store.readDoc()).toEqual({ doc, revision: 0 });

      now = 1_000_000;
      const stillValid = issuer.mint(patch.id, patch.baseRevision);
      now += 599_999;
      const result = applyPatch(store, patch, stillValid, issuer, { now: APPLY_NOW });
      expect(result.revision).toBe(1);
    } finally {
      store.close();
    }
  });

  it('rejects a token minted for another patch without consuming the valid token', async () => {
    const folder = await tempDir();
    const { doc, videoClipId } = baseProject();
    const store = createProject(folder, doc);

    try {
      const patchA = createPatch(
        doc,
        [{ op: 'set_transcript_override', wordId: 'w1', text: 'A' }],
        0,
        { label: 'Patch A', source: 'ai', now: FIXED_NOW },
      ).patch;
      const patchB = createPatch(
        doc,
        [{ op: 'set_clip_props', clipId: videoClipId, transform: { scale: 2 } }],
        0,
        { label: 'Patch B', source: 'ai', now: FIXED_NOW },
      ).patch;
      expect(patchA.id).not.toBe(patchB.id);
      const issuer = new ApprovalIssuer({ nowMs: () => 1_000_000 });
      const tokenA = issuer.mint(patchA.id, patchA.baseRevision);
      const sqliteBefore = rawSnapshot(store);

      expectAveError(
        () => applyPatch(store, patchB, tokenA, issuer, { now: APPLY_NOW }),
        'E_INTERNAL',
      );
      expect(rawSnapshot(store)).toEqual(sqliteBefore);

      const applied = applyPatch(store, patchA, tokenA, issuer, { now: APPLY_NOW });
      expect(applied.revision).toBe(1);
      expect(applied.doc.transcriptOverrides).toEqual({ w1: 'A' });
    } finally {
      store.close();
    }
  });

  it('rejects a baseRevision-mismatched token without consuming the matching token', async () => {
    const folder = await tempDir();
    const { doc, videoClipId } = baseProject();
    const store = createProject(folder, doc);

    try {
      const { patch } = createPatch(doc, sampleOps(videoClipId), 0, {
        label: 'Base check',
        source: 'ai',
        now: FIXED_NOW,
      });
      const issuer = new ApprovalIssuer({ nowMs: () => 1_000_000 });
      const token = issuer.mint(patch.id, patch.baseRevision);
      const wrongRevision: Patch = { ...patch, baseRevision: patch.baseRevision + 1 };
      const sqliteBefore = rawSnapshot(store);

      expectAveError(
        () => applyPatch(store, wrongRevision, token, issuer, { now: APPLY_NOW }),
        'E_INTERNAL',
      );
      expect(rawSnapshot(store)).toEqual(sqliteBefore);

      const applied = applyPatch(store, patch, token, issuer, { now: APPLY_NOW });
      expect(applied.revision).toBe(1);
    } finally {
      store.close();
    }
  });

  it('rejects a token from a different ApprovalIssuer instance', async () => {
    const folder = await tempDir();
    const { doc, videoClipId } = baseProject();
    const store = createProject(folder, doc);

    try {
      const { patch } = createPatch(doc, sampleOps(videoClipId), 0, {
        label: 'Issuer check',
        source: 'ai',
        now: FIXED_NOW,
      });
      const issuerA = new ApprovalIssuer({ nowMs: () => 1_000_000 });
      const issuerB = new ApprovalIssuer({ nowMs: () => 1_000_000 });
      const token = issuerA.mint(patch.id, patch.baseRevision);
      const sqliteBefore = rawSnapshot(store);

      expectAveError(
        () => applyPatch(store, patch, token, issuerB, { now: APPLY_NOW }),
        'E_INTERNAL',
      );
      expect(rawSnapshot(store)).toEqual(sqliteBefore);

      const applied = applyPatch(store, patch, token, issuerA, { now: APPLY_NOW });
      expect(applied.revision).toBe(1);
    } finally {
      store.close();
    }
  });

  it('throws E_PATCH_STALE without writes when the store revision changed and consumes the token', async () => {
    const folder = await tempDir();
    const { doc, videoClipId } = baseProject();
    const store = createProject(folder, doc);

    try {
      const { patch } = createPatch(doc, sampleOps(videoClipId), 0, {
        label: 'Stale patch',
        source: 'ai',
        now: FIXED_NOW,
      });
      const issuer = new ApprovalIssuer({ nowMs: () => 1_000_000 });
      const token = issuer.mint(patch.id, patch.baseRevision);

      executeCommand(
        store,
        { op: 'set_clip_props', clipId: videoClipId, transform: { scale: 1.2 } },
        { label: 'Intervening edit', source: 'user', now: FIXED_NOW },
      );
      const sqliteBefore = rawSnapshot(store);
      const docBefore = store.readDoc();

      expectAveError(
        () => applyPatch(store, patch, token, issuer, { now: APPLY_NOW }),
        'E_PATCH_STALE',
      );
      expect(rawSnapshot(store)).toEqual(sqliteBefore);
      expect(store.readDoc()).toEqual(docBefore);

      expectAveError(
        () => applyPatch(store, patch, token, issuer, { now: APPLY_NOW }),
        'E_INTERNAL',
      );
      expect(rawSnapshot(store)).toEqual(sqliteBefore);
    } finally {
      store.close();
    }
  });

  it('consumes the token when the batch fails after the stale check and writes nothing', async () => {
    const folder = await tempDir();
    const pair = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 100 });
    const removable = makeAudioClip({
      assetId: TEST_ASSET_ID,
      timelineStartFrame: 0,
      durationFrames: 10,
    });
    const doc = createTestDoc({
      v1Clips: [pair.video],
      a1Clips: [pair.audio],
      a2Clips: [removable],
    });
    const store = createProject(folder, doc);

    try {
      const { patch } = createPatch(
        doc,
        [{ op: 'set_clip_props', clipId: removable.id, enabled: false }],
        0,
        { label: 'Race patch', source: 'ai', now: FIXED_NOW },
      );
      executeCommand(
        store,
        { op: 'delete_clips', clipIds: [removable.id], ripple: false },
        { label: 'Remove clip', source: 'user', now: FIXED_NOW },
      );
      const issuer = new ApprovalIssuer({ nowMs: () => 1_000_000 });
      const matchedPatch: Patch = { ...patch, baseRevision: 1 };
      const token = issuer.mint(matchedPatch.id, matchedPatch.baseRevision);
      const sqliteBefore = rawSnapshot(store);

      const batchError = expectAveError(
        () => applyPatch(store, matchedPatch, token, issuer, { now: APPLY_NOW }),
        'E_INTERNAL',
      );
      expect(batchError.reason).toBe('target clip not found');
      expect(rawSnapshot(store)).toEqual(sqliteBefore);

      const replayError = expectAveError(
        () => applyPatch(store, matchedPatch, token, issuer, { now: APPLY_NOW }),
        'E_INTERNAL',
      );
      expect(replayError.reason).not.toBe('target clip not found');
      expect(rawSnapshot(store)).toEqual(sqliteBefore);
    } finally {
      store.close();
    }
  });

  it('rejects malformed patches and empty ops with zero writes before consuming tokens', async () => {
    const folder = await tempDir();
    const { doc, videoClipId } = baseProject();
    const store = createProject(folder, doc);

    try {
      const { patch } = createPatch(doc, sampleOps(videoClipId), 0, {
        label: 'Validation patch',
        source: 'ai',
        now: FIXED_NOW,
      });
      const issuer = new ApprovalIssuer({ nowMs: () => 1_000_000 });
      const token = issuer.mint(patch.id, patch.baseRevision);
      const sqliteBefore = rawSnapshot(store);

      const malformed = { ...patch, id: 'bad-id' } as unknown as Patch;
      const empty = { ...patch, ops: [] } as Patch;
      const nonObject = { ...patch, ops: ['not-an-op'] } as unknown as Patch;

      expectAveError(
        () => applyPatch(store, malformed, token, issuer, { now: APPLY_NOW }),
        'E_INTERNAL',
      );
      expectAveError(
        () => applyPatch(store, empty, token, issuer, { now: APPLY_NOW }),
        'E_INTERNAL',
      );
      expect(rawSnapshot(store)).toEqual(sqliteBefore);

      const applied = applyPatch(store, patch, token, issuer, { now: APPLY_NOW });
      expect(applied.revision).toBe(1);

      const secondIssuer = new ApprovalIssuer({ nowMs: () => 1_000_000 });
      const secondPatch = createPatch(doc, sampleOps(videoClipId), 0, {
        label: 'Non-object op',
        source: 'ai',
        now: FIXED_NOW,
      }).patch;
      const secondToken = secondIssuer.mint(secondPatch.id, secondPatch.baseRevision);
      expectAveError(
        () => applyPatch(store, nonObject, secondToken, secondIssuer, { now: APPLY_NOW }),
        'E_INTERNAL',
      );
      expect(rawSnapshot(store).historyCount).toBe(1);
    } finally {
      store.close();
    }
  });

  it('exposes no standalone mint, verify or consume bypass', () => {
    const issuer = new ApprovalIssuer({ nowMs: () => 1_000_000 });
    const token = issuer.mint('patch_00000000000000000000000001', 0);

    expect(Object.isFrozen(token)).toBe(true);
    expect(Object.keys(token)).toEqual([]);
    expect(Object.getOwnPropertyNames(ApprovalIssuer.prototype).sort()).toEqual([
      'constructor',
      'mint',
    ]);
    expect('verify' in issuer).toBe(false);
    expect('consume' in issuer).toBe(false);
    for (const name of [
      'mint',
      'verify',
      'consume',
      'mintApprovalToken',
      'verifyApprovalToken',
      'consumeApprovalToken',
    ]) {
      expect(name in core).toBe(false);
    }
    expect('ApprovalToken' in core).toBe(false);
  });
});
