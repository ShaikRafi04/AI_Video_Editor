import { framesToUs } from '@ave/schema';
import { applyPatches, enablePatches } from 'immer';
import { describe, expect, it } from 'vitest';
import { applyCommand, validateProject } from '../../src/index';
import {
  TEST_ASSET_DURATION_US,
  createTestDoc,
  expectAveError,
  makeCaption,
  makeLinkedPair,
} from '../helpers/doc';

enablePatches();

describe('replace_captions (contract)', () => {
  it('replaces captions cleanly when valid and reverses via inverse patches', () => {
    const pair = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 120 });
    const doc = createTestDoc({ v1Clips: [pair.video], a1Clips: [pair.audio] });
    const captions = [
      makeCaption({ startFrame: 0, endFrame: 45, text: 'First line' }),
      makeCaption({ startFrame: 50, endFrame: 100, text: 'Second line' }),
    ];

    const result = applyCommand(doc, {
      op: 'replace_captions',
      captions,
    });

    expect(result.doc.sequences[0]?.captions).toEqual(captions);
    expect(validateProject(result.doc).filter((v) => v.severity === 'error')).toEqual([]);
    expect(applyPatches(result.doc, result.inversePatches)).toEqual(doc);
  });

  it('rejects overlapping or out-of-duration captions (I-07)', () => {
    const pair = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 90 });
    const doc = createTestDoc({ v1Clips: [pair.video], a1Clips: [pair.audio] });

    expectAveError(
      () =>
        applyCommand(doc, {
          op: 'replace_captions',
          captions: [
            makeCaption({ startFrame: 0, endFrame: 50, text: 'A' }),
            makeCaption({ startFrame: 40, endFrame: 80, text: 'B' }),
          ],
        }),
      'E_INVARIANT',
    );

    expectAveError(
      () =>
        applyCommand(doc, {
          op: 'replace_captions',
          captions: [makeCaption({ startFrame: 10, endFrame: 120, text: 'Too late' })],
        }),
      'E_INVARIANT',
    );
  });
});

describe('set_caption_text and set_caption_timing (contract)', () => {
  it('updates caption text/timing, sets userEdited = true, and preserves I-07 invariants', () => {
    const pair = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 150 });
    const cap = makeCaption({
      startFrame: 10,
      endFrame: 60,
      text: 'Original',
      words: [
        { text: 'Ori', startFrame: 15, endFrame: 30 },
        { text: 'ginal', startFrame: 30, endFrame: 50 },
      ],
    });
    const doc = createTestDoc({
      v1Clips: [pair.video],
      a1Clips: [pair.audio],
      captions: [cap],
    });

    const r1 = applyCommand(doc, {
      op: 'set_caption_text',
      captionId: cap.id,
      text: 'Edited text',
    });
    expect(r1.doc.sequences[0]?.captions[0]?.text).toBe('Edited text');
    expect(r1.doc.sequences[0]?.captions[0]?.userEdited).toBe(true);

    const r2 = applyCommand(r1.doc, {
      op: 'set_caption_timing',
      captionId: cap.id,
      startFrame: 15,
      endFrame: 80,
    });
    expect(r2.doc.sequences[0]?.captions[0]?.startFrame).toBe(15);
    expect(r2.doc.sequences[0]?.captions[0]?.endFrame).toBe(80);
    expect(r2.doc.sequences[0]?.captions[0]?.userEdited).toBe(true);
    expect(applyPatches(applyPatches(r2.doc, r2.inversePatches), r1.inversePatches)).toEqual(doc);
  });

  it('rejects timing changes that strand words outside segment bounds or exceed sequence (I-07)', () => {
    const pair = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 100 });
    const cap = makeCaption({
      startFrame: 10,
      endFrame: 60,
      text: 'Word bounds',
      words: [{ text: 'Word bounds', startFrame: 20, endFrame: 55 }],
    });
    const doc = createTestDoc({
      v1Clips: [pair.video],
      a1Clips: [pair.audio],
      captions: [cap],
    });

    expectAveError(
      () =>
        applyCommand(doc, {
          op: 'set_caption_timing',
          captionId: cap.id,
          startFrame: 10,
          endFrame: 40,
        }),
      'E_INVARIANT',
    );

    expectAveError(
      () =>
        applyCommand(doc, {
          op: 'set_caption_timing',
          captionId: cap.id,
          startFrame: 10,
          endFrame: 120,
        }),
      'E_INVARIANT',
    );
  });
});

describe('set_sequence_format (contract)', () => {
  it('updates sequence dimensions and fps cleanly when all clips remain within asset bounds', () => {
    const pair = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 60, sourceInUs: 0 });
    const doc = createTestDoc({ v1Clips: [pair.video], a1Clips: [pair.audio] });

    const result = applyCommand(doc, {
      op: 'set_sequence_format',
      width: 1920,
      height: 1080,
      fps: { num: 24, den: 1 },
    });

    expect(result.doc.sequences[0]?.width).toBe(1920);
    expect(result.doc.sequences[0]?.height).toBe(1080);
    expect(result.doc.sequences[0]?.fps).toEqual({ num: 24, den: 1 });
    expect(validateProject(result.doc).filter((v) => v.severity === 'error')).toEqual([]);
    expect(applyPatches(result.doc, result.inversePatches)).toEqual(doc);
  });

  it('rejects lowering fps when existing clips would exceed asset duration (I-04)', () => {
    const nearEndFrames = 1790;
    expect(framesToUs(nearEndFrames, { num: 30000, den: 1001 })).toBeLessThan(
      TEST_ASSET_DURATION_US,
    );
    const pair = makeLinkedPair({
      timelineStartFrame: 0,
      durationFrames: nearEndFrames,
      sourceInUs: 0,
    });
    const doc = createTestDoc({ v1Clips: [pair.video], a1Clips: [pair.audio] });

    expectAveError(
      () =>
        applyCommand(doc, {
          op: 'set_sequence_format',
          width: 1080,
          height: 1920,
          fps: { num: 24, den: 1 },
        }),
      'E_INVARIANT',
    );
  });
});

describe('set_transcript_override (contract)', () => {
  it('sets and clears transcript word text overrides without modifying clips or captions', () => {
    const pair = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 60 });
    const doc = createTestDoc({
      v1Clips: [pair.video],
      a1Clips: [pair.audio],
      transcriptOverrides: { w000001: 'fixed' },
    });

    const r1 = applyCommand(doc, {
      op: 'set_transcript_override',
      wordId: 'w000002',
      text: 'world',
    });
    expect(r1.doc.transcriptOverrides).toEqual({ w000001: 'fixed', w000002: 'world' });

    const r2 = applyCommand(r1.doc, {
      op: 'set_transcript_override',
      wordId: 'w000001',
      text: null,
    });
    expect(r2.doc.transcriptOverrides).toEqual({ w000002: 'world' });
    expect(applyPatches(applyPatches(r2.doc, r2.inversePatches), r1.inversePatches)).toEqual(doc);
  });
});
