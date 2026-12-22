import { framesToUs, newId, snapUs } from '@ave/schema';
import { applyPatches, enablePatches } from 'immer';
import { describe, expect, it } from 'vitest';
import { applyCommand, validateProject } from '../../src/index';
import {
  TEST_A1_ID,
  TEST_A2_ID,
  TEST_ASSET_DURATION_US,
  TEST_ASSET_ID,
  TEST_FPS,
  TEST_V1_ID,
  createTestAsset,
  createTestDoc,
  expectAveError,
  makeAudioClip,
  makeCaption,
  makeLinkedPair,
} from '../helpers/doc';

enablePatches();

describe('insert_clip_pair (contract)', () => {
  it('inserts a linked V1+A1 pair with matching source and timing and supports inverse undo', () => {
    const base = createTestDoc();
    const snappedIn = snapUs(framesToUs(30, TEST_FPS), TEST_FPS);

    const result = applyCommand(base, {
      op: 'insert_clip_pair',
      assetId: TEST_ASSET_ID,
      atFrame: 0,
      sourceInUs: snappedIn,
      durationFrames: 60,
      ripple: false,
      transform: { fit: 'contain', scale: 1.5, offsetX: 0.2, offsetY: -0.1 },
    });

    const seq = result.doc.sequences[0];
    expect(seq).toBeDefined();
    const v1 = seq?.tracks.find((t) => t.id === TEST_V1_ID);
    const a1 = seq?.tracks.find((t) => t.id === TEST_A1_ID);
    expect(v1?.clips).toHaveLength(1);
    expect(a1?.clips).toHaveLength(1);

    const vc = v1?.clips[0];
    const ac = a1?.clips[0];
    expect(vc?.linkGroupId).not.toBeNull();
    expect(vc?.linkGroupId).toBe(ac?.linkGroupId);
    expect(vc?.timelineStartFrame).toBe(0);
    expect(ac?.timelineStartFrame).toBe(0);
    expect(vc?.durationFrames).toBe(60);
    expect(ac?.durationFrames).toBe(60);
    expect(vc?.sourceInUs).toBe(snappedIn);
    expect(ac?.sourceInUs).toBe(snappedIn);
    expect(vc?.transform).toEqual({ fit: 'contain', scale: 1.5, offsetX: 0.2, offsetY: -0.1 });
    expect(ac?.audio).toEqual({ gainDb: 0, fadeInMs: 10, fadeOutMs: 10, muted: false });

    expect(validateProject(result.doc).filter((v) => v.severity === 'error')).toEqual([]);
    expect(applyPatches(result.doc, result.inversePatches)).toEqual(base);
  });

  it('ripples downstream clips across V1, A1, and A2 and shifts downstream captions', () => {
    const existing = makeLinkedPair({ timelineStartFrame: 30, durationFrames: 90, sourceInUs: 0 });
    const musicAsset = createTestAsset({ video: null });
    const a2 = makeAudioClip({
      assetId: musicAsset.id,
      timelineStartFrame: 30,
      durationFrames: 90,
    });
    const cap = makeCaption({ startFrame: 40, endFrame: 80, text: 'hello' });
    const doc = createTestDoc({
      extraAssets: [musicAsset],
      v1Clips: [existing.video],
      a1Clips: [existing.audio],
      a2Clips: [a2],
      captions: [cap],
    });

    const result = applyCommand(doc, {
      op: 'insert_clip_pair',
      assetId: TEST_ASSET_ID,
      atFrame: 30,
      sourceInUs: 0,
      durationFrames: 45,
      ripple: true,
    });

    const seq = result.doc.sequences[0];
    const v1 = seq?.tracks.find((t) => t.id === TEST_V1_ID);
    const a1 = seq?.tracks.find((t) => t.id === TEST_A1_ID);
    const a2Track = seq?.tracks.find((t) => t.id === TEST_A2_ID);

    expect(v1?.clips.map((c) => [c.timelineStartFrame, c.durationFrames])).toEqual([
      [30, 45],
      [75, 90],
    ]);
    expect(a1?.clips.map((c) => [c.timelineStartFrame, c.durationFrames])).toEqual([
      [30, 45],
      [75, 90],
    ]);
    expect(a2Track?.clips.map((c) => [c.timelineStartFrame, c.durationFrames])).toEqual([[75, 90]]);
    expect(seq?.captions[0]?.startFrame).toBe(85);
    expect(seq?.captions[0]?.endFrame).toBe(125);
  });

  it('rejects non-rippling overlap (I-02) and source past asset end (I-04)', () => {
    const existing = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 60 });
    const doc = createTestDoc({ v1Clips: [existing.video], a1Clips: [existing.audio] });

    expectAveError(
      () =>
        applyCommand(doc, {
          op: 'insert_clip_pair',
          assetId: TEST_ASSET_ID,
          atFrame: 30,
          sourceInUs: 0,
          durationFrames: 30,
          ripple: false,
        }),
      'E_INVARIANT',
    );

    expectAveError(
      () =>
        applyCommand(doc, {
          op: 'insert_clip_pair',
          assetId: TEST_ASSET_ID,
          atFrame: 100,
          sourceInUs: TEST_ASSET_DURATION_US - framesToUs(10, TEST_FPS),
          durationFrames: 30,
          ripple: false,
        }),
      'E_INVARIANT',
    );
  });

  it('rejects audio-only asset (I-05) and missing asset (I-12)', () => {
    const audioOnly = createTestAsset({ video: null });
    const doc = createTestDoc({ extraAssets: [audioOnly] });

    expectAveError(
      () =>
        applyCommand(doc, {
          op: 'insert_clip_pair',
          assetId: audioOnly.id,
          atFrame: 0,
          sourceInUs: 0,
          durationFrames: 30,
          ripple: false,
        }),
      'E_INVARIANT',
    );

    expectAveError(
      () =>
        applyCommand(doc, {
          op: 'insert_clip_pair',
          assetId: newId('ast'),
          atFrame: 0,
          sourceInUs: 0,
          durationFrames: 30,
          ripple: false,
        }),
      'E_INVARIANT',
    );
  });
});

describe('delete_clips (contract)', () => {
  it('ripple-deletes the first clip (deleting linked partner too) and closes gaps across all tracks', () => {
    const first = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 60, sourceInUs: 0 });
    const second = makeLinkedPair({
      timelineStartFrame: 60,
      durationFrames: 90,
      sourceInUs: framesToUs(60, TEST_FPS),
    });
    const musicAsset = createTestAsset({ video: null });
    const a2 = makeAudioClip({
      assetId: musicAsset.id,
      timelineStartFrame: 60,
      durationFrames: 90,
    });
    const cap = makeCaption({ startFrame: 70, endFrame: 110, text: 'after first' });

    const doc = createTestDoc({
      extraAssets: [musicAsset],
      v1Clips: [first.video, second.video],
      a1Clips: [first.audio, second.audio],
      a2Clips: [a2],
      captions: [cap],
    });

    const result = applyCommand(doc, {
      op: 'delete_clips',
      clipIds: [first.video.id],
      ripple: true,
    });

    const seq = result.doc.sequences[0];
    const v1 = seq?.tracks.find((t) => t.id === TEST_V1_ID);
    const a1 = seq?.tracks.find((t) => t.id === TEST_A1_ID);
    const a2Track = seq?.tracks.find((t) => t.id === TEST_A2_ID);

    expect(v1?.clips).toHaveLength(1);
    expect(a1?.clips).toHaveLength(1);
    expect(v1?.clips[0]?.id).toBe(second.video.id);
    expect(a1?.clips[0]?.id).toBe(second.audio.id);
    expect(v1?.clips[0]?.timelineStartFrame).toBe(0);
    expect(a1?.clips[0]?.timelineStartFrame).toBe(0);
    expect(a2Track?.clips[0]?.timelineStartFrame).toBe(0);
    expect(seq?.captions[0]?.startFrame).toBe(10);
    expect(seq?.captions[0]?.endFrame).toBe(50);
    expect(applyPatches(result.doc, result.inversePatches)).toEqual(doc);
  });

  it('non-rippling delete removes both linked clips and triggers an I-10 gap warning', () => {
    const first = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 60 });
    const second = makeLinkedPair({ timelineStartFrame: 60, durationFrames: 60 });
    const doc = createTestDoc({
      v1Clips: [first.video, second.video],
      a1Clips: [first.audio, second.audio],
    });

    const result = applyCommand(doc, {
      op: 'delete_clips',
      clipIds: [first.audio.id],
      ripple: false,
    });

    const seq = result.doc.sequences[0];
    expect(seq?.tracks.find((t) => t.id === TEST_V1_ID)?.clips[0]?.timelineStartFrame).toBe(60);
    expect(seq?.tracks.find((t) => t.id === TEST_A1_ID)?.clips[0]?.timelineStartFrame).toBe(60);
    const violations = validateProject(result.doc);
    expect(violations.filter((v) => v.severity === 'error')).toEqual([]);
    expect(violations.some((v) => v.invariant === 'I-10' && v.severity === 'warning')).toBe(true);
  });

  it('rejects ripple delete when an un-deleted A2 clip straddles the deleted range (I-02)', () => {
    const first = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 60 });
    const second = makeLinkedPair({ timelineStartFrame: 60, durationFrames: 60 });
    const musicAsset = createTestAsset({ video: null });
    const straddlingA2 = makeAudioClip({
      assetId: musicAsset.id,
      timelineStartFrame: 30,
      durationFrames: 60,
    });
    const doc = createTestDoc({
      extraAssets: [musicAsset],
      v1Clips: [first.video, second.video],
      a1Clips: [first.audio, second.audio],
      a2Clips: [straddlingA2],
    });

    expectAveError(
      () =>
        applyCommand(doc, {
          op: 'delete_clips',
          clipIds: [first.video.id],
          ripple: true,
        }),
      'E_INVARIANT',
    );
  });
});

describe('split_clip (contract)', () => {
  it('splits both linked V1+A1 clips strictly inside and mints new distinct linkGroupIds', () => {
    const pair = makeLinkedPair({
      timelineStartFrame: 10,
      durationFrames: 90,
      sourceInUs: framesToUs(30, TEST_FPS),
    });
    const doc = createTestDoc({ v1Clips: [pair.video], a1Clips: [pair.audio] });

    const result = applyCommand(doc, {
      op: 'split_clip',
      clipId: pair.video.id,
      atFrame: 40,
    });

    const seq = result.doc.sequences[0];
    const v1 = seq?.tracks.find((t) => t.id === TEST_V1_ID)?.clips ?? [];
    const a1 = seq?.tracks.find((t) => t.id === TEST_A1_ID)?.clips ?? [];

    expect(v1).toHaveLength(2);
    expect(a1).toHaveLength(2);
    expect(v1[0]?.timelineStartFrame).toBe(10);
    expect(v1[0]?.durationFrames).toBe(30);
    expect(v1[1]?.timelineStartFrame).toBe(40);
    expect(v1[1]?.durationFrames).toBe(60);

    const expectedRightSourceIn = snapUs(
      framesToUs(30, TEST_FPS) + framesToUs(30, TEST_FPS),
      TEST_FPS,
    );
    expect(v1[1]?.sourceInUs).toBe(expectedRightSourceIn);
    expect(a1[1]?.sourceInUs).toBe(expectedRightSourceIn);

    expect(v1[0]?.linkGroupId).not.toBeNull();
    expect(v1[0]?.linkGroupId).toBe(a1[0]?.linkGroupId);
    expect(v1[1]?.linkGroupId).not.toBeNull();
    expect(v1[1]?.linkGroupId).toBe(a1[1]?.linkGroupId);
    expect(v1[0]?.linkGroupId).not.toBe(v1[1]?.linkGroupId);
    expect(v1[0]?.linkGroupId).not.toBe(pair.linkGroupId);
    expect(applyPatches(result.doc, result.inversePatches)).toEqual(doc);
  });

  it('rejects splitting exactly on clip start or clip end boundary (I-03)', () => {
    const pair = makeLinkedPair({ timelineStartFrame: 15, durationFrames: 60 });
    const doc = createTestDoc({ v1Clips: [pair.video], a1Clips: [pair.audio] });

    expectAveError(
      () => applyCommand(doc, { op: 'split_clip', clipId: pair.video.id, atFrame: 15 }),
      'E_INVARIANT',
    );
    expectAveError(
      () => applyCommand(doc, { op: 'split_clip', clipId: pair.audio.id, atFrame: 75 }),
      'E_INVARIANT',
    );
  });
});
