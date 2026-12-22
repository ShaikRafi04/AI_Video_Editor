import { framesToUs, snapUs } from '@ave/schema';
import { applyPatches, enablePatches } from 'immer';
import { describe, expect, it } from 'vitest';
import { applyCommand, validateProject } from '../../src/index';
import {
  TEST_A1_ID,
  TEST_FPS,
  TEST_V1_ID,
  createTestAsset,
  createTestDoc,
  expectAveError,
  makeAudioClip,
  makeLinkedPair,
} from '../helpers/doc';

enablePatches();

describe('trim_clip (contract)', () => {
  it('trims start edge on both linked clips and snaps sourceInUs to the asset frame grid', () => {
    const asset25Fps = createTestAsset({
      durationUs: framesToUs(500, { num: 25, den: 1 }),
      video: {
        width: 1920,
        height: 1080,
        fps: { num: 25, den: 1 },
        rotationDeg: 0,
        isVfr: false,
        codec: 'h264',
        pixFmt: 'yuv420p',
      },
    });
    const pair = makeLinkedPair({
      assetId: asset25Fps.id,
      timelineStartFrame: 0,
      durationFrames: 120,
      sourceInUs: framesToUs(25, { num: 25, den: 1 }),
    });
    const doc = createTestDoc({
      extraAssets: [asset25Fps],
      v1Clips: [pair.video],
      a1Clips: [pair.audio],
    });

    const result = applyCommand(doc, {
      op: 'trim_clip',
      clipId: pair.video.id,
      edge: 'start',
      deltaFrames: 17,
    });

    const seq = result.doc.sequences[0];
    const vc = seq?.tracks.find((t) => t.id === TEST_V1_ID)?.clips[0];
    const ac = seq?.tracks.find((t) => t.id === TEST_A1_ID)?.clips[0];

    const expectedSourceIn = snapUs(
      pair.video.sourceInUs + framesToUs(17, TEST_FPS),
      asset25Fps.video!.fps,
    );
    expect(vc?.timelineStartFrame).toBe(17);
    expect(ac?.timelineStartFrame).toBe(17);
    expect(vc?.durationFrames).toBe(103);
    expect(ac?.durationFrames).toBe(103);
    expect(vc?.sourceInUs).toBe(expectedSourceIn);
    expect(ac?.sourceInUs).toBe(expectedSourceIn);
    expect(applyPatches(result.doc, result.inversePatches)).toEqual(doc);
  });

  it('rejects trimming end past the end of the asset (I-04)', () => {
    const pair = makeLinkedPair({
      timelineStartFrame: 0,
      durationFrames: 1750,
      sourceInUs: framesToUs(30, TEST_FPS),
    });
    const doc = createTestDoc({ v1Clips: [pair.video], a1Clips: [pair.audio] });

    expectAveError(
      () =>
        applyCommand(doc, {
          op: 'trim_clip',
          clipId: pair.video.id,
          edge: 'end',
          deltaFrames: 100,
        }),
      'E_INVARIANT',
    );
  });

  it('rejects trimming into an adjacent clip (I-02) or reducing duration below 1 frame (I-03)', () => {
    const left = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 30, sourceInUs: 0 });
    const right = makeLinkedPair({
      timelineStartFrame: 35,
      durationFrames: 60,
      sourceInUs: framesToUs(35, TEST_FPS),
    });
    const doc = createTestDoc({
      v1Clips: [left.video, right.video],
      a1Clips: [left.audio, right.audio],
    });

    expectAveError(
      () =>
        applyCommand(doc, {
          op: 'trim_clip',
          clipId: right.video.id,
          edge: 'start',
          deltaFrames: -10,
        }),
      'E_INVARIANT',
    );

    expectAveError(
      () =>
        applyCommand(doc, {
          op: 'trim_clip',
          clipId: left.video.id,
          edge: 'end',
          deltaFrames: -30,
        }),
      'E_INVARIANT',
    );
  });
});

describe('move_clip (contract)', () => {
  it('moves both linked clips together and keeps track sorting intact', () => {
    const first = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 30 });
    const second = makeLinkedPair({ timelineStartFrame: 30, durationFrames: 30 });
    const doc = createTestDoc({
      v1Clips: [first.video, second.video],
      a1Clips: [first.audio, second.audio],
    });

    const result = applyCommand(doc, {
      op: 'move_clip',
      clipId: first.video.id,
      toFrame: 90,
    });

    const v1 = result.doc.sequences[0]?.tracks.find((t) => t.id === TEST_V1_ID);
    const a1 = result.doc.sequences[0]?.tracks.find((t) => t.id === TEST_A1_ID);
    expect(v1?.clips.map((c) => [c.id, c.timelineStartFrame])).toEqual([
      [second.video.id, 30],
      [first.video.id, 90],
    ]);
    expect(a1?.clips.map((c) => [c.id, c.timelineStartFrame])).toEqual([
      [second.audio.id, 30],
      [first.audio.id, 90],
    ]);
    expect(validateProject(result.doc).filter((v) => v.severity === 'error')).toEqual([]);
    expect(applyPatches(result.doc, result.inversePatches)).toEqual(doc);
  });

  it('rejects overlap on move (I-02) and moving an audio clip onto a video track (I-05)', () => {
    const pair = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 60 });
    const musicAsset = createTestAsset({ video: null });
    const a2Clip = makeAudioClip({
      assetId: musicAsset.id,
      timelineStartFrame: 100,
      durationFrames: 30,
    });
    const doc = createTestDoc({
      extraAssets: [musicAsset],
      v1Clips: [pair.video],
      a1Clips: [pair.audio],
      a2Clips: [a2Clip],
    });

    expectAveError(
      () =>
        applyCommand(doc, {
          op: 'move_clip',
          clipId: a2Clip.id,
          toFrame: 20,
          toTrackId: TEST_A1_ID,
        }),
      'E_INVARIANT',
    );

    expectAveError(
      () =>
        applyCommand(doc, {
          op: 'move_clip',
          clipId: a2Clip.id,
          toFrame: 200,
          toTrackId: TEST_V1_ID,
        }),
      'E_INVARIANT',
    );
  });
});

describe('set_clip_props (contract)', () => {
  it('merges partial video transform and audio settings without mutating input doc', () => {
    const pair = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 60 });
    const doc = createTestDoc({ v1Clips: [pair.video], a1Clips: [pair.audio] });

    const r1 = applyCommand(doc, {
      op: 'set_clip_props',
      clipId: pair.video.id,
      transform: { scale: 1.4, offsetX: -0.25 },
      enabled: false,
    });

    const vc = r1.doc.sequences[0]?.tracks.find((t) => t.id === TEST_V1_ID)?.clips[0];
    expect(vc?.transform).toEqual({ fit: 'cover', scale: 1.4, offsetX: -0.25, offsetY: 0 });
    expect(vc?.enabled).toBe(false);

    const r2 = applyCommand(r1.doc, {
      op: 'set_clip_props',
      clipId: pair.audio.id,
      audio: { gainDb: -6, muted: true },
    });

    const ac = r2.doc.sequences[0]?.tracks.find((t) => t.id === TEST_A1_ID)?.clips[0];
    expect(ac?.audio).toEqual({ gainDb: -6, fadeInMs: 10, fadeOutMs: 10, muted: true });
    expect(applyPatches(applyPatches(r2.doc, r2.inversePatches), r1.inversePatches)).toEqual(doc);
  });

  it('rejects setting audio props on a video clip or transform on an audio clip (I-05)', () => {
    const pair = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 60 });
    const doc = createTestDoc({ v1Clips: [pair.video], a1Clips: [pair.audio] });

    expectAveError(
      () =>
        applyCommand(doc, {
          op: 'set_clip_props',
          clipId: pair.video.id,
          audio: { gainDb: -3 },
        }),
      'E_INVARIANT',
    );

    expectAveError(
      () =>
        applyCommand(doc, {
          op: 'set_clip_props',
          clipId: pair.audio.id,
          transform: { scale: 2 },
        }),
      'E_INVARIANT',
    );
  });
});
