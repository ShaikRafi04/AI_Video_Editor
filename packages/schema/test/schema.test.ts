import { describe, expect, it } from 'vitest';
import { EditIntent, Project, Rational as RationalSchema, type Rational } from '../src/index';

const EDIT_INTENT_BASE = {
  goal: 'Tighten the opening',
  targetDurationSec: null,
  assumptions: [],
  warnings: [],
};

describe('EditIntent', () => {
  it('applies remove_silences defaults', () => {
    const intent = EditIntent.parse({
      ...EDIT_INTENT_BASE,
      ops: [{ op: 'remove_silences' }],
    });

    expect(intent.ops[0]).toEqual({
      op: 'remove_silences',
      thresholdDb: -35,
      minMs: 500,
      keepMs: 250,
    });
  });

  it('rejects unknown ops such as run_shell', () => {
    const result = EditIntent.safeParse({
      ...EDIT_INTENT_BASE,
      ops: [{ op: 'run_shell' }],
    });

    expect(result.success).toBe(false);
  });

  it('rejects remove_segments with no ranges', () => {
    const result = EditIntent.safeParse({
      ...EDIT_INTENT_BASE,
      ops: [{ op: 'remove_segments', ranges: [] }],
    });

    expect(result.success).toBe(false);
  });
});

const PROJECT_ID = 'prj_01JH8Z3V6K9Q2M4N5P7R8S0T1W';
const SEQUENCE_ID = 'seq_01JH8Z3V6K9Q2M4N5P7R8S0T2X';
const TRACK_ID = 'trk_01JH8Z3V6K9Q2M4N5P7R8S0T3Y';
const CLIP_ID = 'clip_01JH8Z3V6K9Q2M4N5P7R8S0T4Z';
const ASSET_ID = 'ast_01JH8Z3V6K9Q2M4N5P7R8S0T5A';
const LINK_ID = 'lnk_01JH8Z3V6K9Q2M4N5P7R8S0T6B';

const MAIN_SEQUENCE = {
  id: SEQUENCE_ID,
  name: 'Main',
  width: 1080,
  height: 1920,
  fps: { num: 30000, den: 1001 },
  audioSampleRate: 48000,
  tracks: [],
  captions: [],
};

const MINIMAL_PROJECT = {
  schemaVersion: '1.0.0',
  id: PROJECT_ID,
  name: 'Minimal project',
  createdAt: '2026-12-11T00:00:00.000Z',
  updatedAt: '2026-12-11T00:00:00.000Z',
  revision: 0,
  activeSequenceId: SEQUENCE_ID,
  assets: [],
  sequences: [MAIN_SEQUENCE],
  captionStyles: [],
  transcriptOverrides: {},
};

const POPULATED_PROJECT = {
  ...MINIMAL_PROJECT,
  assets: [
    {
      id: ASSET_ID,
      kind: 'video',
      uri: 'media/clip.mp4',
      storageMode: 'reference',
      fingerprint: 'size:sampled-chunk-hash',
      sha256: null,
      sizeBytes: 1024,
      durationUs: 10_000_000,
      video: {
        width: 1920,
        height: 1080,
        fps: { num: 30000, den: 1001 },
        rotationDeg: 0,
        isVfr: false,
        codec: 'h264',
        pixFmt: 'yuv420p',
      },
      audio: { sampleRate: 48000, channels: 2, codec: 'aac' },
      proxyUri: null,
      status: 'ready',
      warnings: [],
    },
  ],
  sequences: [
    {
      ...MAIN_SEQUENCE,
      tracks: [
        {
          id: TRACK_ID,
          kind: 'video',
          name: 'V1',
          order: 0,
          clips: [
            {
              id: CLIP_ID,
              assetId: ASSET_ID,
              trackId: TRACK_ID,
              timelineStartFrame: 0,
              durationFrames: 29,
              sourceInUs: 4_004_000,
              speed: 1,
              linkGroupId: LINK_ID,
              transform: {},
            },
          ],
        },
      ],
    },
  ],
};

describe('Project', () => {
  it('parses a minimal valid project', () => {
    expect(() => Project.parse(MINIMAL_PROJECT)).not.toThrow();
  });

  it('applies nested defaults in a populated project', () => {
    const parsed = Project.parse(POPULATED_PROJECT);
    const track = parsed.sequences[0]?.tracks[0];
    const clip = track?.clips[0];

    expect(track).toMatchObject({ muted: false, locked: false });
    expect(clip).toMatchObject({
      enabled: true,
      transform: { fit: 'cover', scale: 1, offsetX: 0, offsetY: 0 },
    });
  });

  it('survives a JSON stringify and parse round trip', () => {
    const parsed = Project.parse(POPULATED_PROJECT);
    const roundTripped: unknown = JSON.parse(JSON.stringify(parsed));

    expect(Project.parse(roundTripped)).toEqual(parsed);
  });
});

describe('public index exports', () => {
  it('exposes the Rational type and Zod schema without collision', () => {
    const rational: Rational = { num: 30000, den: 1001 };

    expect(RationalSchema.parse(rational)).toEqual(rational);
  });
});
