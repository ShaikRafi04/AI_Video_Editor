import { newId, type Project, type TimelineOp } from '@ave/schema';
import * as fc from 'fast-check';
import { type Patch, applyPatches, enablePatches } from 'immer';
import { describe, expect, it } from 'vitest';
import { applyCommand, validateProject } from '../src/index';
import {
  TEST_ASSET_ID,
  TEST_V1_ID,
  createTestAsset,
  createTestDoc,
  makeCaption,
  makeLinkedPair,
} from './helpers/doc';

enablePatches();

type StepChoice =
  | { readonly kind: 'append_pair'; readonly durationFrames: number; readonly ripple: boolean }
  | { readonly kind: 'split_first'; readonly ratio: number }
  | { readonly kind: 'trim_end_first'; readonly shrinkFrames: number }
  | { readonly kind: 'delete_first'; readonly ripple: boolean }
  | { readonly kind: 'move_last_later'; readonly offsetFrames: number }
  | { readonly kind: 'toggle_first_enabled'; readonly enabled: boolean }
  | { readonly kind: 'set_captions' }
  | { readonly kind: 'edit_first_caption'; readonly text: string }
  | { readonly kind: 'set_override'; readonly wordId: string; readonly text: string | null }
  | { readonly kind: 'set_dims'; readonly width: number; readonly height: number }
  | { readonly kind: 'add_asset'; readonly seed: number }
  | { readonly kind: 'update_asset'; readonly status: 'ready' | 'ready_with_warnings' | 'missing' }
  | { readonly kind: 'remove_unused_asset' };

const stepArb: fc.Arbitrary<StepChoice> = fc.oneof(
  fc.record({
    kind: fc.constant('append_pair' as const),
    durationFrames: fc.integer({ min: 15, max: 60 }),
    ripple: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant('split_first' as const),
    ratio: fc.integer({ min: 2, max: 8 }),
  }),
  fc.record({
    kind: fc.constant('trim_end_first' as const),
    shrinkFrames: fc.integer({ min: 1, max: 5 }),
  }),
  fc.record({
    kind: fc.constant('delete_first' as const),
    ripple: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant('move_last_later' as const),
    offsetFrames: fc.integer({ min: 5, max: 30 }),
  }),
  fc.record({
    kind: fc.constant('toggle_first_enabled' as const),
    enabled: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant('set_captions' as const),
  }),
  fc.record({
    kind: fc.constant('edit_first_caption' as const),
    text: fc.constantFrom('Alpha', 'Beta', 'Gamma'),
  }),
  fc.record({
    kind: fc.constant('set_override' as const),
    wordId: fc.constantFrom('w000001', 'w000002', 'w000003'),
    text: fc.constantFrom('corrected', 'fixed', null),
  }),
  fc.record({
    kind: fc.constant('set_dims' as const),
    width: fc.constantFrom(1080, 1920),
    height: fc.constantFrom(1920, 1080),
  }),
  fc.record({
    kind: fc.constant('add_asset' as const),
    seed: fc.integer({ min: 1, max: 100_000 }),
  }),
  fc.record({
    kind: fc.constant('update_asset' as const),
    status: fc.constantFrom('ready', 'ready_with_warnings', 'missing'),
  }),
  fc.record({
    kind: fc.constant('remove_unused_asset' as const),
  }),
);

function chooseValidOp(doc: Project, step: StepChoice): TimelineOp {
  const seq = doc.sequences[0]!;
  const v1 = seq.tracks.find((t) => t.id === TEST_V1_ID)!;
  const maxEnd = seq.tracks
    .flatMap((t) => t.clips)
    .reduce((max, clip) => Math.max(max, clip.timelineStartFrame + clip.durationFrames), 0);

  switch (step.kind) {
    case 'append_pair':
      return {
        op: 'insert_clip_pair',
        assetId: TEST_ASSET_ID,
        atFrame: maxEnd,
        sourceInUs: 0,
        durationFrames: step.durationFrames,
        ripple: step.ripple,
      };
    case 'split_first': {
      const first = v1.clips[0];
      if (first !== undefined && first.durationFrames >= 10) {
        const offset = Math.max(1, Math.floor(first.durationFrames / step.ratio));
        return {
          op: 'split_clip',
          clipId: first.id,
          atFrame: first.timelineStartFrame + offset,
        };
      }
      return {
        op: 'insert_clip_pair',
        assetId: TEST_ASSET_ID,
        atFrame: maxEnd,
        sourceInUs: 0,
        durationFrames: 30,
        ripple: false,
      };
    }
    case 'trim_end_first': {
      const first = v1.clips[0];
      const maxCaptionEnd = seq.captions.reduce((m, c) => Math.max(m, c.endFrame), 0);
      if (
        first !== undefined &&
        first.durationFrames > step.shrinkFrames &&
        maxEnd - step.shrinkFrames >= maxCaptionEnd &&
        v1.clips.length === 1
      ) {
        return {
          op: 'trim_clip',
          clipId: first.id,
          edge: 'end',
          deltaFrames: -step.shrinkFrames,
        };
      }
      return {
        op: 'set_transcript_override',
        wordId: 'w000001',
        text: 'keep',
      };
    }
    case 'delete_first': {
      const first = v1.clips[0];
      if (first !== undefined && v1.clips.length >= 2 && seq.captions.length === 0) {
        return {
          op: 'delete_clips',
          clipIds: [first.id],
          ripple: step.ripple,
        };
      }
      return {
        op: 'insert_clip_pair',
        assetId: TEST_ASSET_ID,
        atFrame: maxEnd,
        sourceInUs: 0,
        durationFrames: 30,
        ripple: false,
      };
    }
    case 'move_last_later': {
      const last = v1.clips[v1.clips.length - 1];
      if (last !== undefined) {
        return {
          op: 'move_clip',
          clipId: last.id,
          toFrame: last.timelineStartFrame + step.offsetFrames,
        };
      }
      return {
        op: 'insert_clip_pair',
        assetId: TEST_ASSET_ID,
        atFrame: 0,
        sourceInUs: 0,
        durationFrames: 30,
        ripple: false,
      };
    }
    case 'toggle_first_enabled': {
      const first = v1.clips[0];
      if (first !== undefined) {
        return {
          op: 'set_clip_props',
          clipId: first.id,
          enabled: step.enabled,
        };
      }
      return {
        op: 'set_transcript_override',
        wordId: 'w000001',
        text: null,
      };
    }
    case 'set_captions': {
      if (maxEnd >= 10) {
        return {
          op: 'replace_captions',
          captions: [makeCaption({ startFrame: 0, endFrame: Math.min(maxEnd, 20), text: 'Cap' })],
        };
      }
      return {
        op: 'replace_captions',
        captions: [],
      };
    }
    case 'edit_first_caption': {
      const cap = seq.captions[0];
      if (cap !== undefined) {
        return {
          op: 'set_caption_text',
          captionId: cap.id,
          text: step.text,
        };
      }
      return {
        op: 'set_transcript_override',
        wordId: 'w000002',
        text: step.text,
      };
    }
    case 'set_override':
      return {
        op: 'set_transcript_override',
        wordId: step.wordId,
        text: step.text,
      };
    case 'set_dims':
      return {
        op: 'set_sequence_format',
        width: step.width,
        height: step.height,
        fps: seq.fps,
      };
    case 'add_asset': {
      let suffix = step.seed;
      let fingerprint = `fp_prop_${suffix}`;
      while (doc.assets.some((asset) => asset.fingerprint === fingerprint)) {
        suffix += 1;
        fingerprint = `fp_prop_${suffix}`;
      }
      return {
        op: 'add_asset',
        asset: createTestAsset({
          id: newId('ast'),
          fingerprint,
        }),
      };
    }
    case 'update_asset': {
      const target = doc.assets[0];
      if (target !== undefined) {
        return {
          op: 'update_asset',
          assetId: target.id,
          status: step.status,
          warnings: step.status === 'ready_with_warnings' ? ['vfr warning'] : [],
        };
      }
      return {
        op: 'set_transcript_override',
        wordId: 'w000001',
        text: null,
      };
    }
    case 'remove_unused_asset': {
      const referencedIds = new Set(
        doc.sequences.flatMap((sequence) =>
          sequence.tracks.flatMap((track) => track.clips.map((clip) => clip.assetId)),
        ),
      );
      const unreferenced = doc.assets.find((asset) => !referencedIds.has(asset.id));
      if (unreferenced !== undefined) {
        return {
          op: 'remove_asset',
          assetId: unreferenced.id,
        };
      }
      return {
        op: 'add_asset',
        asset: createTestAsset({
          id: newId('ast'),
          fingerprint: `fp_prop_extra_${doc.assets.length}_${newId('ast')}`,
        }),
      };
    }
  }
}

describe('timeline command properties (contract)', () => {
  it('preserves invariants across random valid command sequences and reverses cleanly via inverse patches', async () => {
    await fc.assert(
      fc.property(fc.array(stepArb, { minLength: 1, maxLength: 15 }), (steps) => {
        const initial = makeLinkedPair({ timelineStartFrame: 0, durationFrames: 90 });
        const original = createTestDoc({
          v1Clips: [initial.video],
          a1Clips: [initial.audio],
        });

        let current = original;
        const inverseStack: Patch[][] = [];

        for (const step of steps) {
          const op = chooseValidOp(current, step);
          const result = applyCommand(current, op);
          const errors = validateProject(result.doc).filter((v) => v.severity === 'error');
          expect(errors).toEqual([]);
          inverseStack.push(result.inversePatches);
          current = result.doc;
        }

        let reverted = current;
        for (let index = inverseStack.length - 1; index >= 0; index -= 1) {
          const patches = inverseStack[index];
          if (patches !== undefined) {
            reverted = applyPatches(reverted, patches);
          }
        }

        expect(reverted).toEqual(original);
      }),
      { numRuns: 50 },
    );
  });
});
