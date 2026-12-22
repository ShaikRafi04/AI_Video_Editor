import {
  AveError,
  type AveErrorCode,
  Project,
  type Rational,
  framesToUs,
  newId,
} from '@ave/schema';

export const TEST_FPS: Rational = { num: 30000, den: 1001 };
export const TEST_ASSET_DURATION_US = 60_060_000; // 1800 frames exact at 30000/1001
export const TEST_PROJECT_ID = 'prj_01JH8Z3V6K9Q2M4N5P7R8S0T1W';
export const TEST_SEQUENCE_ID = 'seq_01JH8Z3V6K9Q2M4N5P7R8S0T1X';
export const TEST_STYLE_ID = 'sty_01JH8Z3V6K9Q2M4N5P7R8S0T1Y';
export const TEST_V1_ID = 'trk_01JH8Z3V6K9Q2M4N5P7R8S0T2A';
export const TEST_A1_ID = 'trk_01JH8Z3V6K9Q2M4N5P7R8S0T2B';
export const TEST_A2_ID = 'trk_01JH8Z3V6K9Q2M4N5P7R8S0T2C';
export const TEST_ASSET_ID = 'ast_01JH8Z3V6K9Q2M4N5P7R8S0T3A';

export type TestMediaAsset = Project['assets'][number];
export type TestClip = Project['sequences'][number]['tracks'][number]['clips'][number];
export type TestCaptionSegment = Project['sequences'][number]['captions'][number];

export interface CreateTestDocOptions {
  readonly width?: number;
  readonly height?: number;
  readonly fps?: Rational;
  readonly includeA2?: boolean;
  readonly v1Clips?: TestClip[];
  readonly a1Clips?: TestClip[];
  readonly a2Clips?: TestClip[];
  readonly captions?: TestCaptionSegment[];
  readonly extraAssets?: TestMediaAsset[];
  readonly transcriptOverrides?: Record<string, string>;
}

/** Build a valid minimal `TestMediaAsset` matching exact test expectations. */
export function createTestAsset(overrides: Partial<TestMediaAsset> = {}): TestMediaAsset {
  return {
    id: overrides.id ?? newId('ast'),
    kind: overrides.kind ?? 'video',
    uri: overrides.uri ?? 'file:///media/sample.mp4',
    storageMode: overrides.storageMode ?? 'reference',
    fingerprint: overrides.fingerprint ?? 'fp_test_sample_01',
    sha256: overrides.sha256 ?? null,
    sizeBytes: overrides.sizeBytes ?? 1_048_576,
    durationUs: overrides.durationUs ?? TEST_ASSET_DURATION_US,
    video:
      overrides.video !== undefined
        ? overrides.video
        : {
            width: 1920,
            height: 1080,
            fps: TEST_FPS,
            rotationDeg: 0,
            isVfr: false,
            codec: 'h264',
            pixFmt: 'yuv420p',
          },
    audio:
      overrides.audio !== undefined
        ? overrides.audio
        : {
            sampleRate: 48000,
            channels: 2,
            codec: 'aac',
          },
    proxyUri: overrides.proxyUri ?? null,
    status: overrides.status ?? 'ready',
    warnings: overrides.warnings ?? [],
  };
}

/** Create a linked V1+A1 clip pair sharing `linkGroupId` and timing. */
export function makeLinkedPair(options: {
  readonly assetId?: string;
  readonly timelineStartFrame: number;
  readonly durationFrames: number;
  readonly sourceInUs?: number;
  readonly videoClipId?: string;
  readonly audioClipId?: string;
  readonly linkGroupId?: string;
}): { readonly video: TestClip; readonly audio: TestClip; readonly linkGroupId: string } {
  const linkGroupId = options.linkGroupId ?? newId('lnk');
  const assetId = options.assetId ?? TEST_ASSET_ID;
  const sourceInUs = options.sourceInUs ?? 0;

  return {
    linkGroupId,
    video: {
      id: options.videoClipId ?? newId('clip'),
      assetId,
      trackId: TEST_V1_ID,
      timelineStartFrame: options.timelineStartFrame,
      durationFrames: options.durationFrames,
      sourceInUs,
      speed: 1,
      linkGroupId,
      enabled: true,
      transform: { fit: 'cover', scale: 1, offsetX: 0, offsetY: 0 },
    },
    audio: {
      id: options.audioClipId ?? newId('clip'),
      assetId,
      trackId: TEST_A1_ID,
      timelineStartFrame: options.timelineStartFrame,
      durationFrames: options.durationFrames,
      sourceInUs,
      speed: 1,
      linkGroupId,
      enabled: true,
      audio: { gainDb: 0, fadeInMs: 10, fadeOutMs: 10, muted: false },
    },
  };
}

/** Create an unlinked audio clip for `A2`. */
export function makeAudioClip(options: {
  readonly assetId: string;
  readonly trackId?: string;
  readonly timelineStartFrame: number;
  readonly durationFrames: number;
  readonly sourceInUs?: number;
  readonly clipId?: string;
}): TestClip {
  return {
    id: options.clipId ?? newId('clip'),
    assetId: options.assetId,
    trackId: options.trackId ?? TEST_A2_ID,
    timelineStartFrame: options.timelineStartFrame,
    durationFrames: options.durationFrames,
    sourceInUs: options.sourceInUs ?? 0,
    speed: 1,
    linkGroupId: null,
    enabled: true,
    audio: { gainDb: 0, fadeInMs: 10, fadeOutMs: 10, muted: false },
  };
}

/** Create a schema-valid caption segment. */
export function makeCaption(options: {
  readonly id?: string;
  readonly startFrame: number;
  readonly endFrame: number;
  readonly text: string;
  readonly userEdited?: boolean;
  readonly words?: TestCaptionSegment['words'];
}): TestCaptionSegment {
  return {
    id: options.id ?? newId('cap'),
    startFrame: options.startFrame,
    endFrame: options.endFrame,
    text: options.text,
    words: options.words ?? [
      {
        text: options.text,
        startFrame: options.startFrame,
        endFrame: options.endFrame,
      },
    ],
    styleId: TEST_STYLE_ID,
    userEdited: options.userEdited ?? false,
  };
}

/** Build a valid test `Project` document with `30000/1001` sequence and V1/A1 tracks. */
export function createTestDoc(options: CreateTestDocOptions = {}): Project {
  const fps = options.fps ?? TEST_FPS;
  const primaryAsset = createTestAsset({
    id: TEST_ASSET_ID,
    durationUs: framesToUs(1800, fps),
    video: {
      width: 1920,
      height: 1080,
      fps,
      rotationDeg: 0,
      isVfr: false,
      codec: 'h264',
      pixFmt: 'yuv420p',
    },
  });

  const tracks: Project['sequences'][number]['tracks'] = [
    {
      id: TEST_V1_ID,
      kind: 'video',
      name: 'V1',
      order: 0,
      muted: false,
      locked: false,
      clips: options.v1Clips ?? [],
    },
    {
      id: TEST_A1_ID,
      kind: 'audio',
      name: 'A1',
      order: 1,
      muted: false,
      locked: false,
      clips: options.a1Clips ?? [],
    },
  ];

  if (options.includeA2 === true || (options.a2Clips?.length ?? 0) > 0) {
    tracks.push({
      id: TEST_A2_ID,
      kind: 'audio',
      name: 'A2',
      order: 2,
      muted: false,
      locked: false,
      clips: options.a2Clips ?? [],
    });
  }

  return Project.parse({
    schemaVersion: '1.0.0',
    id: TEST_PROJECT_ID,
    name: 'Test Project',
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    revision: 0,
    activeSequenceId: TEST_SEQUENCE_ID,
    assets: [primaryAsset, ...(options.extraAssets ?? [])],
    sequences: [
      {
        id: TEST_SEQUENCE_ID,
        name: 'Main',
        width: options.width ?? 1080,
        height: options.height ?? 1920,
        fps,
        audioSampleRate: 48000,
        tracks,
        captions: options.captions ?? [],
      },
    ],
    captionStyles: [
      {
        id: TEST_STYLE_ID,
        name: 'Clean',
        fontFamily: 'Inter',
        fontSizePct: 4.2,
        primaryColor: '#FFFFFF',
        secondaryColor: '#FFD400',
        outlineColor: '#000000',
        outlinePx: 3,
        position: 'bottom',
        marginVPct: 8,
        uppercase: false,
        maxLines: 2,
        maxCharsPerLine: 42,
        highlight: 'none',
      },
    ],
    transcriptOverrides: options.transcriptOverrides ?? {},
  });
}

/** Assert that `action` throws an `AveError` with the expected PRD 12.4 code. */
export function expectAveError(action: () => unknown, code: AveErrorCode): AveError {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  if (!(caught instanceof AveError)) {
    throw new Error(
      `Expected AveError(${code}), got ${caught instanceof Error ? caught.message : String(caught)}`,
    );
  }
  if (caught.code !== code) {
    throw new Error(`Expected AveError(${code}), got AveError(${caught.code}): ${caught.message}`);
  }
  return caught;
}
