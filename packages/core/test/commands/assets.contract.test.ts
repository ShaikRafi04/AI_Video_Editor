import { newId } from '@ave/schema';
import { applyPatches, enablePatches } from 'immer';
import { describe, expect, it } from 'vitest';
import { applyCommand, validateProject } from '../../src/index';
import {
  TEST_ASSET_ID,
  createTestAsset,
  createTestDoc,
  expectAveError,
  makeLinkedPair,
} from '../helpers/doc';

enablePatches();

describe('add_asset (contract)', () => {
  it('adds a valid MediaAsset without mutating clips and reverses via inverse patches', () => {
    const pair = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 60 });
    const doc = createTestDoc({ v1Clips: [pair.video], a1Clips: [pair.audio] });
    const added = createTestAsset({
      fingerprint: 'fp_added_unique_01',
      status: 'importing',
    });

    const result = applyCommand(doc, {
      op: 'add_asset',
      asset: added,
    });

    expect(result.doc.assets).toHaveLength(2);
    expect(result.doc.assets[1]).toEqual(added);
    expect(result.doc.sequences).toEqual(doc.sequences);
    expect(validateProject(result.doc).filter((v) => v.severity === 'error')).toEqual([]);
    expect(applyPatches(result.doc, result.inversePatches)).toEqual(doc);
  });

  it('rejects duplicate fingerprint with a clear E_INVARIANT error', () => {
    const doc = createTestDoc();
    const existingFingerprint = doc.assets[0]!.fingerprint;
    const duplicateFpAsset = createTestAsset({
      fingerprint: existingFingerprint,
    });

    const error = expectAveError(
      () =>
        applyCommand(doc, {
          op: 'add_asset',
          asset: duplicateFpAsset,
        }),
      'E_INVARIANT',
    );
    expect(error.message.toLowerCase()).toContain('fingerprint');
  });

  it('rejects duplicate asset id (I-01)', () => {
    const doc = createTestDoc();
    const duplicateIdAsset = createTestAsset({
      id: TEST_ASSET_ID,
      fingerprint: 'fp_distinct_02',
    });

    expectAveError(
      () =>
        applyCommand(doc, {
          op: 'add_asset',
          asset: duplicateIdAsset,
        }),
      'E_INVARIANT',
    );
  });
});

describe('update_asset (contract)', () => {
  it('merges partial status transitions, proxyUri, sha256, warnings, and uri without overwriting omitted fields', () => {
    const baseAsset = createTestAsset({
      fingerprint: 'fp_update_01',
      status: 'importing',
      warnings: [],
      proxyUri: null,
      sha256: null,
    });
    const doc = createTestDoc({ extraAssets: [baseAsset] });

    const r1 = applyCommand(doc, {
      op: 'update_asset',
      assetId: baseAsset.id,
      status: 'ready_with_warnings',
      warnings: ['vfr normalized'],
      uri: 'cache/working/normalized.mp4',
    });

    const a1 = r1.doc.assets.find((asset) => asset.id === baseAsset.id);
    expect(a1?.status).toBe('ready_with_warnings');
    expect(a1?.warnings).toEqual(['vfr normalized']);
    expect(a1?.uri).toBe('cache/working/normalized.mp4');
    expect(a1?.proxyUri).toBeNull();
    expect(a1?.sha256).toBeNull();

    const r2 = applyCommand(r1.doc, {
      op: 'update_asset',
      assetId: baseAsset.id,
      status: 'missing',
      proxyUri: 'cache/proxies/proxy.mp4',
      sha256: 'a'.repeat(64),
    });

    const a2 = r2.doc.assets.find((asset) => asset.id === baseAsset.id);
    expect(a2?.status).toBe('missing');
    expect(a2?.proxyUri).toBe('cache/proxies/proxy.mp4');
    expect(a2?.sha256).toBe('a'.repeat(64));
    expect(a2?.warnings).toEqual(['vfr normalized']);
    expect(a2?.uri).toBe('cache/working/normalized.mp4');

    const r3 = applyCommand(r2.doc, {
      op: 'update_asset',
      assetId: baseAsset.id,
      status: 'ready',
      warnings: [],
    });

    const a3 = r3.doc.assets.find((asset) => asset.id === baseAsset.id);
    expect(a3?.status).toBe('ready');
    expect(a3?.warnings).toEqual([]);
    expect(validateProject(r3.doc).filter((v) => v.severity === 'error')).toEqual([]);

    const undone = applyPatches(
      applyPatches(applyPatches(r3.doc, r3.inversePatches), r2.inversePatches),
      r1.inversePatches,
    );
    expect(undone).toEqual(doc);
  });

  it('rejects unknown assetId and empty partial update arguments', () => {
    const doc = createTestDoc();

    expectAveError(
      () =>
        applyCommand(doc, {
          op: 'update_asset',
          assetId: newId('ast'),
          status: 'ready',
        }),
      'E_INTERNAL',
    );

    expectAveError(
      () =>
        applyCommand(doc, {
          op: 'update_asset',
          assetId: TEST_ASSET_ID,
        }),
      'E_INTERNAL',
    );
  });
});

describe('remove_asset (contract)', () => {
  it('removes an unreferenced asset that has populated artifact metadata and reverses cleanly', () => {
    const pair = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 60 });
    const unusedWithArtifacts = createTestAsset({
      fingerprint: 'fp_unused_with_artifacts',
      proxyUri: 'cache/proxies/unused.mp4',
      sha256: 'b'.repeat(64),
      status: 'ready',
    });
    const doc = createTestDoc({
      extraAssets: [unusedWithArtifacts],
      v1Clips: [pair.video],
      a1Clips: [pair.audio],
    });

    const result = applyCommand(doc, {
      op: 'remove_asset',
      assetId: unusedWithArtifacts.id,
    });

    expect(result.doc.assets.map((asset) => asset.id)).toEqual([TEST_ASSET_ID]);
    expect(validateProject(result.doc).filter((v) => v.severity === 'error')).toEqual([]);
    expect(applyPatches(result.doc, result.inversePatches)).toEqual(doc);
  });

  it('rejects removing an asset referenced by a clip (I-12) and rejects unknown assetId', () => {
    const pair = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 60 });
    pair.video.enabled = false;
    pair.audio.enabled = false;
    const doc = createTestDoc({ v1Clips: [pair.video], a1Clips: [pair.audio] });

    expectAveError(
      () =>
        applyCommand(doc, {
          op: 'remove_asset',
          assetId: TEST_ASSET_ID,
        }),
      'E_INVARIANT',
    );

    expectAveError(
      () =>
        applyCommand(doc, {
          op: 'remove_asset',
          assetId: newId('ast'),
        }),
      'E_INTERNAL',
    );
  });
});
