import { framesToUs, newId, type Project } from '@ave/schema';
import { describe, expect, it } from 'vitest';
import {
  validateProject,
  type InvariantId,
  type ValidationViolation,
  type ViolationSeverity,
} from '../../src/index';
import {
  TEST_A1_ID,
  TEST_ASSET_ID,
  TEST_FPS,
  createTestAsset,
  createTestDoc,
  makeAudioClip,
  makeCaption,
  makeLinkedPair,
  type TestClip,
} from '../helpers/doc';

function cloneProject(doc: Project): Project {
  return structuredClone(doc);
}

function sequence(doc: Project): Project['sequences'][number] {
  const seq = doc.sequences[0];
  if (seq === undefined) throw new Error('Expected a sequence');
  return seq;
}

function track(doc: Project, index: number): Project['sequences'][number]['tracks'][number] {
  const found = sequence(doc).tracks[index];
  if (found === undefined) throw new Error(`Expected track at index ${index}`);
  return found;
}

function clip(doc: Project, trackIndex: number, clipIndex = 0): TestClip {
  const found = track(doc, trackIndex).clips[clipIndex];
  if (found === undefined) throw new Error(`Expected clip at index ${clipIndex}`);
  return found;
}

function expectViolation(
  doc: Project,
  invariant: InvariantId,
  severity: ViolationSeverity = 'error',
): ValidationViolation {
  const violations = validateProject(doc);
  const matching = violations.filter((violation) => violation.invariant === invariant);
  const violation = matching[0];
  if (violation === undefined) {
    throw new Error(`Expected a ${invariant} violation, got ${JSON.stringify(violations)}`);
  }
  expect(violation.invariant).toBe(invariant);
  expect(violation.severity).toBe(severity);
  expect(violation.path.trim().length).toBeGreaterThan(0);
  expect(violation.message.trim().length).toBeGreaterThan(0);
  expect(matching.every((item) => item.severity === severity)).toBe(true);
  return violation;
}

function makePrimaryAssetClip(options: {
  readonly timelineStartFrame: number;
  readonly durationFrames: number;
  readonly sourceInUs?: number;
  readonly clipId?: string;
}) {
  return makeAudioClip({
    assetId: TEST_ASSET_ID,
    ...options,
  });
}

describe('validateProject', () => {
  it('returns no violations for a valid document and does not mutate it', () => {
    const musicAsset = createTestAsset({ video: null });
    const pair = makeLinkedPair({
      timelineStartFrame: 0,
      durationFrames: 120,
      sourceInUs: framesToUs(30, TEST_FPS),
    });
    const music = makeAudioClip({
      assetId: musicAsset.id,
      timelineStartFrame: 0,
      durationFrames: 120,
    });
    const caption = makeCaption({ startFrame: 10, endFrame: 50, text: 'Hello' });
    const doc = createTestDoc({
      extraAssets: [musicAsset],
      v1Clips: [pair.video],
      a1Clips: [pair.audio],
      a2Clips: [music],
      captions: [caption],
    });
    const snapshot = cloneProject(doc);

    expect(validateProject(doc)).toEqual([]);
    expect(doc).toEqual(snapshot);
  });

  it('I-01 flags duplicate entity ids and wrong id prefixes', () => {
    const duplicateClipId = newId('clip');
    const duplicateDoc = createTestDoc({
      a2Clips: [
        makePrimaryAssetClip({
          timelineStartFrame: 0,
          durationFrames: 30,
          clipId: duplicateClipId,
        }),
        makePrimaryAssetClip({
          timelineStartFrame: 30,
          durationFrames: 30,
          clipId: duplicateClipId,
        }),
      ],
    });
    expectViolation(duplicateDoc, 'I-01');

    const wrongPrefixDoc = createTestDoc({
      a2Clips: [
        makePrimaryAssetClip({
          timelineStartFrame: 0,
          durationFrames: 30,
          clipId: newId('ast'),
        }),
      ],
    });
    expectViolation(wrongPrefixDoc, 'I-01');
  });

  it('I-02 flags unsorted and overlapping clips on a track', () => {
    const overlapDoc = createTestDoc({
      a2Clips: [
        makePrimaryAssetClip({ timelineStartFrame: 0, durationFrames: 60 }),
        makePrimaryAssetClip({ timelineStartFrame: 30, durationFrames: 60 }),
      ],
    });
    expectViolation(overlapDoc, 'I-02');

    const unsortedDoc = createTestDoc({
      a2Clips: [
        makePrimaryAssetClip({ timelineStartFrame: 60, durationFrames: 30 }),
        makePrimaryAssetClip({ timelineStartFrame: 0, durationFrames: 30 }),
      ],
    });
    expectViolation(unsortedDoc, 'I-02');
  });

  it('I-03 flags negative timelineStartFrame and durationFrames below 1', () => {
    const doc = createTestDoc({
      a2Clips: [makePrimaryAssetClip({ timelineStartFrame: 0, durationFrames: 30 })],
    });
    const target = clip(doc, 2);
    target.timelineStartFrame = -1;
    target.durationFrames = 0;
    expectViolation(doc, 'I-03');
  });

  it('I-04 flags negative sourceInUs and source-out beyond asset duration plus one-frame tolerance', () => {
    const overrunDoc = createTestDoc({
      a2Clips: [makePrimaryAssetClip({ timelineStartFrame: 0, durationFrames: 1802 })],
    });
    expectViolation(overrunDoc, 'I-04');

    const withinToleranceDoc = createTestDoc({
      a2Clips: [makePrimaryAssetClip({ timelineStartFrame: 0, durationFrames: 1801 })],
    });
    expect(validateProject(withinToleranceDoc).filter((item) => item.invariant === 'I-04')).toEqual(
      [],
    );

    const negativeSourceDoc = createTestDoc({
      a2Clips: [makePrimaryAssetClip({ timelineStartFrame: 0, durationFrames: 30 })],
    });
    clip(negativeSourceDoc, 2).sourceInUs = -1;
    expectViolation(negativeSourceDoc, 'I-04');
  });

  it('I-05 flags trackId mismatches and missing stream capability', () => {
    const audioOnlyAsset = createTestAsset({ video: null });
    const pair = makeLinkedPair({
      assetId: audioOnlyAsset.id,
      timelineStartFrame: 0,
      durationFrames: 30,
    });
    const missingVideoCapabilityDoc = createTestDoc({
      extraAssets: [audioOnlyAsset],
      v1Clips: [pair.video],
      a1Clips: [pair.audio],
    });
    expectViolation(missingVideoCapabilityDoc, 'I-05');

    const trackMismatchDoc = createTestDoc({
      a2Clips: [makePrimaryAssetClip({ timelineStartFrame: 0, durationFrames: 30 })],
    });
    clip(trackMismatchDoc, 2).trackId = TEST_A1_ID;
    expectViolation(trackMismatchDoc, 'I-05');
  });

  it('I-06 flags orphaned or desynchronized linked clips', () => {
    const orphanPair = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 60 });
    const orphanDoc = createTestDoc({ v1Clips: [orphanPair.video] });
    expectViolation(orphanDoc, 'I-06');

    const desyncPair = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 60 });
    const desyncDoc = createTestDoc({
      v1Clips: [desyncPair.video],
      a1Clips: [desyncPair.audio],
    });
    clip(desyncDoc, 1).timelineStartFrame = 5;
    expectViolation(desyncDoc, 'I-06');
  });

  it('I-07 flags invalid caption timing, overlap, sequence overrun, and word bounds', () => {
    const pair = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 90 });
    const invalidCaptionDoc = createTestDoc({
      v1Clips: [pair.video],
      a1Clips: [pair.audio],
      captions: [
        makeCaption({
          startFrame: 10,
          endFrame: 100,
          text: 'Too long',
          words: [{ text: 'Too', startFrame: 5, endFrame: 20 }],
        }),
      ],
    });
    expectViolation(invalidCaptionDoc, 'I-07');

    const pair2 = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 90 });
    const overlappingCaptionsDoc = createTestDoc({
      v1Clips: [pair2.video],
      a1Clips: [pair2.audio],
      captions: [
        makeCaption({ startFrame: 0, endFrame: 50, text: 'First' }),
        makeCaption({ startFrame: 40, endFrame: 80, text: 'Second' }),
      ],
    });
    expectViolation(overlappingCaptionsDoc, 'I-07');

    const pair3 = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 90 });
    const invertedCaptionDoc = createTestDoc({
      v1Clips: [pair3.video],
      a1Clips: [pair3.audio],
      captions: [makeCaption({ startFrame: 20, endFrame: 20, text: 'Empty' })],
    });
    expectViolation(invertedCaptionDoc, 'I-07');
  });

  it('I-08 flags speed not equal to 1', () => {
    const doc = createTestDoc({
      a2Clips: [makePrimaryAssetClip({ timelineStartFrame: 0, durationFrames: 30 })],
    });
    (clip(doc, 2) as { speed: number }).speed = 2;
    expectViolation(doc, 'I-08');
  });

  it('I-09 flags non-positive sequence format dimensions, fps, or unsupported sample rate', () => {
    const doc = createTestDoc();
    const seq = sequence(doc);
    seq.width = 0;
    seq.height = -1;
    seq.fps = { num: 0, den: 1 };
    (seq as { audioSampleRate: number }).audioSampleRate = 48_001;
    expectViolation(doc, 'I-09');
  });

  it('I-10 warns about gaps on V1 without error violations', () => {
    const pair = makeLinkedPair({ timelineStartFrame: 30, durationFrames: 30 });
    const doc = createTestDoc({ v1Clips: [pair.video], a1Clips: [pair.audio] });
    const violations = validateProject(doc);

    expect(violations.filter((item) => item.severity === 'error')).toEqual([]);
    expectViolation(doc, 'I-10', 'warning');
    expect(violations.every((item) => item.invariant === 'I-10')).toBe(true);
  });

  it('I-11 flags an invalid revision counter', () => {
    const doc = createTestDoc();
    doc.revision = -1;
    expectViolation(doc, 'I-11');
  });

  it('I-12 flags missing referenced assets but accepts existing assets with missing status', () => {
    const missingAssetId = newId('ast');
    const missingPair = makeLinkedPair({
      assetId: missingAssetId,
      timelineStartFrame: 0,
      durationFrames: 30,
    });
    const missingAssetDoc = createTestDoc({
      v1Clips: [missingPair.video],
      a1Clips: [missingPair.audio],
    });
    expectViolation(missingAssetDoc, 'I-12');

    const flaggedAsset = createTestAsset({ status: 'missing' });
    const flaggedPair = makeLinkedPair({
      assetId: flaggedAsset.id,
      timelineStartFrame: 0,
      durationFrames: 30,
    });
    const flaggedAssetDoc = createTestDoc({
      extraAssets: [flaggedAsset],
      v1Clips: [flaggedPair.video],
      a1Clips: [flaggedPair.audio],
    });
    expect(validateProject(flaggedAssetDoc)).toEqual([]);
  });
});
