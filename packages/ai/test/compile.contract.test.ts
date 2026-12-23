import {
  AveError,
  type EditIntent,
  type Project,
  type Rational,
  framesToUs,
  newId,
  snapUs,
  sourceOutUs,
  usToFrames,
} from '@ave/schema';
import { describe, expect, it } from 'vitest';
import {
  compileEditPlan,
  type CompileEditPlanInput,
  type CompileEnergyMap,
  type ContextTranscript,
  type SentenceSpan,
} from '../src/index';

const FPS: Rational = { num: 30000, den: 1001 };
const ASSET_ID = 'ast_01JH8Z3V6K9Q2M4N5P7R8S0T3A';
const SEQ_ID = 'seq_01JH8Z3V6K9Q2M4N5P7R8S0T1X';
const V1_ID = 'trk_01JH8Z3V6K9Q2M4N5P7R8S0T2A';
const A1_ID = 'trk_01JH8Z3V6K9Q2M4N5P7R8S0T2B';
const PRJ_ID = 'prj_01JH8Z3V6K9Q2M4N5P7R8S0T1W';
const STY_ID = 'sty_01JH8Z3V6K9Q2M4N5P7R8S0T1Y';

interface WordSpec {
  readonly id?: string;
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number;
}

interface SentenceSpec {
  readonly id: string;
  readonly words: readonly WordSpec[];
}

function buildTranscriptFromSentences(sentencesSpec: readonly SentenceSpec[]): {
  readonly transcript: ContextTranscript;
  readonly sentences: readonly SentenceSpan[];
} {
  const words: Array<{
    id: string;
    text: string;
    startUs: number;
    endUs: number;
    confidence: number;
    speakerId: null;
  }> = [];
  const sentences: SentenceSpan[] = [];
  let wordCounter = 1;

  for (const spec of sentencesSpec) {
    const firstWord = words.length;
    for (const w of spec.words) {
      words.push({
        id: w.id ?? `w${String(wordCounter).padStart(6, '0')}`,
        text: w.text,
        startUs: Math.round(w.startMs * 1000),
        endUs: Math.round(w.endMs * 1000),
        confidence: 0.95,
        speakerId: null,
      });
      wordCounter += 1;
    }
    const lastWord = words.length - 1;
    sentences.push({ id: spec.id, firstWord, lastWord });
  }

  return {
    transcript: {
      words,
      sentences: [...sentences],
    },
    sentences,
  };
}

function buildEnergyMapWithSilences(
  totalMs: number,
  silencesMs: ReadonlyArray<{ readonly startMs: number; readonly endMs: number }>,
  speechDbTenths = -120,
  silenceDbTenths = -600,
): CompileEnergyMap {
  const windowCount = Math.ceil(totalMs / 10);
  const values = new Array<number>(windowCount).fill(speechDbTenths);
  for (const s of silencesMs) {
    const startIdx = Math.max(0, Math.floor(s.startMs / 10));
    const endIdx = Math.min(windowCount, Math.ceil(s.endMs / 10));
    for (let i = startIdx; i < endIdx; i += 1) {
      values[i] = silenceDbTenths;
    }
  }
  return {
    sampleRate: 8000,
    windowMs: 10,
    values,
  };
}

function buildTestProject(
  durationMs = 120_000,
  clips: readonly {
    startFrame: number;
    durationFrames: number;
    sourceInUs: number;
    segmentIds?: string[];
  }[] = [],
): Project {
  const v1Clips = clips.map((c) => ({
    id: newId('clip'),
    assetId: ASSET_ID,
    trackId: V1_ID,
    timelineStartFrame: c.startFrame,
    durationFrames: c.durationFrames,
    sourceInUs: c.sourceInUs,
    speed: 1 as const,
    linkGroupId: `lnk_01JH8Z3V6K9Q2M4N5P7R8S0T${String(c.startFrame).padStart(2, '0')}`
      .slice(0, 30)
      .padEnd(30, 'A'),
    enabled: true,
    transform: { fit: 'cover' as const, scale: 1, offsetX: 0, offsetY: 0 },
    ...(c.segmentIds !== undefined
      ? { origin: { source: 'ai' as const, segmentIds: c.segmentIds } }
      : {}),
  }));
  const a1Clips = clips.map((c, idx) => ({
    id: newId('clip'),
    assetId: ASSET_ID,
    trackId: A1_ID,
    timelineStartFrame: c.startFrame,
    durationFrames: c.durationFrames,
    sourceInUs: c.sourceInUs,
    speed: 1 as const,
    linkGroupId: v1Clips[idx]!.linkGroupId,
    enabled: true,
    audio: { gainDb: 0, fadeInMs: 10, fadeOutMs: 10, muted: false },
    ...(c.segmentIds !== undefined
      ? { origin: { source: 'ai' as const, segmentIds: c.segmentIds } }
      : {}),
  }));

  return {
    schemaVersion: '1.0.0',
    id: PRJ_ID,
    name: 'Compiler Test Project',
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
    revision: 0,
    activeSequenceId: SEQ_ID,
    assets: [
      {
        id: ASSET_ID,
        kind: 'video',
        uri: 'file:///media/test.mp4',
        storageMode: 'reference',
        fingerprint: 'fp_compile_test',
        sha256: null,
        sizeBytes: 1_048_576,
        durationUs: durationMs * 1000,
        video: {
          width: 1920,
          height: 1080,
          fps: FPS,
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
        id: SEQ_ID,
        name: 'Main',
        width: 1080,
        height: 1920,
        fps: FPS,
        audioSampleRate: 48000,
        tracks: [
          {
            id: V1_ID,
            kind: 'video',
            name: 'V1',
            order: 0,
            muted: false,
            locked: false,
            clips: v1Clips,
          },
          {
            id: A1_ID,
            kind: 'audio',
            name: 'A1',
            order: 1,
            muted: false,
            locked: false,
            clips: a1Clips,
          },
        ],
        captions: [],
      },
    ],
    captionStyles: [
      {
        id: STY_ID,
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
    transcriptOverrides: {},
  };
}

function makeStandardFixture() {
  const { transcript, sentences } = buildTranscriptFromSentences([
    {
      id: 's001',
      words: [
        { text: 'Intro', startMs: 500, endMs: 1000 },
        { text: 'here.', startMs: 1050, endMs: 1500 },
      ],
    },
    {
      id: 's002',
      words: [
        { text: 'Body', startMs: 2500, endMs: 3000 },
        { text: 'one.', startMs: 3050, endMs: 3500 },
      ],
    },
    {
      id: 's003',
      words: [
        { text: 'Body', startMs: 4500, endMs: 5000 },
        { text: 'two.', startMs: 5050, endMs: 5500 },
      ],
    },
    {
      id: 's004',
      words: [
        { text: 'Point', startMs: 6500, endMs: 7000 },
        { text: 'four.', startMs: 7050, endMs: 7500 },
      ],
    },
    {
      id: 's005',
      words: [
        { text: 'Point', startMs: 8500, endMs: 9000 },
        { text: 'five.', startMs: 9050, endMs: 9500 },
      ],
    },
    {
      id: 's006',
      words: [
        { text: 'Hook', startMs: 10500, endMs: 11000 },
        { text: 'end.', startMs: 11050, endMs: 11500 },
      ],
    },
  ]);
  const energyMap = buildEnergyMapWithSilences(15_000, [
    { startMs: 0, endMs: 500 },
    { startMs: 1500, endMs: 2500 },
    { startMs: 3500, endMs: 4500 },
    { startMs: 5500, endMs: 6500 },
    { startMs: 7500, endMs: 8500 },
    { startMs: 9500, endMs: 10500 },
    { startMs: 11500, endMs: 15000 },
  ]);
  const project = buildTestProject(15_000);
  return { transcript, sentences, energyMap, project };
}

function makeIntent(ops: EditIntent['ops'], targetDurationSec: number | null = null): EditIntent {
  return {
    goal: 'Compile contract test',
    targetDurationSec,
    assumptions: [],
    warnings: [],
    ops,
  };
}

describe('compileEditPlan (contract)', () => {
  it('1. resolves s004 to s006 from first-word start through last-word end', () => {
    const { transcript, sentences, energyMap, project } = makeStandardFixture();
    const result = compileEditPlan({
      intent: makeIntent([
        {
          op: 'select_segments',
          ranges: [{ from: 's004', to: 's006', role: 'body', reason: 'main' }],
          confidence: 0.9,
        },
      ]),
      project,
      context: { assetId: ASSET_ID, transcript, analysis: { sentences }, energyMap },
    });

    expect(result.plannedClips).toHaveLength(1);
    const clip = result.plannedClips[0]!;
    expect(clip.timelineStartFrame).toBe(0);
    // s004 starts at 6500ms, s006 ends at 11500ms (with head/tail padding <= 80ms/120ms inside silences)
    expect(clip.sourceInUs).toBeLessThanOrEqual(6_500_000);
    expect(clip.sourceOutUs).toBeGreaterThanOrEqual(11_500_000);
    expect(clip.durationFrames).toBeGreaterThan(usToFrames(5_000_000, FPS) - 1);
  });

  it('2. refinement moves cut to lowest-energy point within ±150 ms and never into a word (90 ms gap)', () => {
    const { transcript, sentences } = buildTranscriptFromSentences([
      { id: 's001', words: [{ text: 'First.', startMs: 1000, endMs: 2000 }] },
      { id: 's002', words: [{ text: 'Second.', startMs: 2090, endMs: 3000 }] },
    ]);
    // Lowest energy right at 2040-2050ms inside the 90ms gap
    const energyMap = buildEnergyMapWithSilences(
      4000,
      [{ startMs: 2040, endMs: 2050 }],
      -100,
      -700,
    );
    const project = buildTestProject(4000);

    const result = compileEditPlan({
      intent: makeIntent([
        {
          op: 'select_segments',
          ranges: [{ from: 's001', to: 's001', role: 'body', reason: 'first only' }],
          confidence: 0.9,
        },
      ]),
      project,
      context: { assetId: ASSET_ID, transcript, analysis: { sentences }, energyMap },
    });

    const clip = result.plannedClips[0]!;
    expect(clip.sourceOutUs).toBeGreaterThanOrEqual(2_000_000);
    expect(clip.sourceOutUs).toBeLessThanOrEqual(2_090_000);
  });

  it('3. padding adds 80 ms head and 120 ms tail, clipped by neighbouring words', () => {
    const { transcript, sentences } = buildTranscriptFromSentences([
      { id: 's001', words: [{ text: 'Prev.', startMs: 900, endMs: 1960 }] },
      { id: 's002', words: [{ text: 'Kept.', startMs: 2000, endMs: 3000 }] },
      { id: 's003', words: [{ text: 'Next.', startMs: 3050, endMs: 4000 }] },
    ]);
    const energyMap = buildEnergyMapWithSilences(5000, [
      { startMs: 1960, endMs: 2000 },
      { startMs: 3000, endMs: 3050 },
    ]);
    const project = buildTestProject(5000);

    const result = compileEditPlan({
      intent: makeIntent([
        {
          op: 'select_segments',
          ranges: [{ from: 's002', to: 's002', role: 'body', reason: 'middle' }],
          confidence: 0.9,
        },
      ]),
      project,
      context: { assetId: ASSET_ID, transcript, analysis: { sentences }, energyMap },
    });

    const clip = result.plannedClips[0]!;
    // Head padding capped at prev word end (1960ms) rather than full 80ms (1920ms); tail capped at next word start (3050ms)
    expect(clip.sourceInUs).toBeGreaterThanOrEqual(snapUs(1_960_000, FPS));
    expect(clip.sourceOutUs).toBeLessThanOrEqual(3_050_000 + framesToUs(1, FPS));
  });

  it('4. snapping puts every sourceInUs on the asset frame grid and every duration in integer frames', () => {
    const { transcript, sentences, energyMap, project } = makeStandardFixture();
    const result = compileEditPlan({
      intent: makeIntent([
        {
          op: 'select_segments',
          ranges: [{ from: 's002', to: 's003', role: 'body', reason: 'snap' }],
          confidence: 0.95,
        },
      ]),
      project,
      context: { assetId: ASSET_ID, transcript, analysis: { sentences }, energyMap },
    });

    for (const clip of result.plannedClips) {
      expect(Number.isSafeInteger(clip.timelineStartFrame)).toBe(true);
      expect(Number.isSafeInteger(clip.durationFrames)).toBe(true);
      expect(clip.durationFrames).toBeGreaterThanOrEqual(1);
      expect(clip.sourceInUs).toBe(snapUs(clip.sourceInUs, FPS));
      expect(clip.sourceOutUs).toBe(sourceOutUs(clip.sourceInUs, clip.durationFrames, FPS));
    }
  });

  it('5. shortens a 1.2 s internal pause to 250 ms with natural preset while leaving a 400 ms pause untouched', () => {
    const { transcript, sentences } = buildTranscriptFromSentences([
      {
        id: 's001',
        words: [
          { text: 'Start', startMs: 1000, endMs: 1500 },
          // 1200 ms internal pause
          { text: 'middle', startMs: 2700, endMs: 3200 },
          // 400 ms internal pause
          { text: 'end.', startMs: 3600, endMs: 4100 },
        ],
      },
    ]);
    const energyMap = buildEnergyMapWithSilences(5000, [
      { startMs: 1500, endMs: 2700 },
      { startMs: 3200, endMs: 3600 },
    ]);
    const project = buildTestProject(5000);

    const result = compileEditPlan({
      intent: makeIntent([
        {
          op: 'select_segments',
          ranges: [{ from: 's001', to: 's001', role: 'body', reason: 'one sentence' }],
          confidence: 0.9,
        },
        { op: 'remove_silences', thresholdDb: -35, minMs: 500, keepMs: 250 },
      ]),
      project,
      context: { assetId: ASSET_ID, transcript, analysis: { sentences }, energyMap },
    });

    // Should split out middle of the 1.2s pause (producing 2 clips), leaving the 400ms pause intact
    expect(result.plannedClips).toHaveLength(2);
    const totalFrames = result.plannedClips.reduce((sum, c) => sum + c.durationFrames, 0);
    // Removed roughly 950 ms (~28-29 frames) from the ~3100ms span
    expect(totalFrames).toBeGreaterThanOrEqual(usToFrames(2_100_000, FPS));
    expect(totalFrames).toBeLessThanOrEqual(usToFrames(2_500_000, FPS));
  });

  it('6. removes a pause-bounded filler while keeping the same word inside a fast phrase and never matching umbrella', () => {
    const { transcript, sentences } = buildTranscriptFromSentences([
      {
        id: 's001',
        words: [
          { text: 'Well', startMs: 500, endMs: 800 },
          { text: 'um', startMs: 1100, endMs: 1300 }, // isolated (>=150ms gap both sides) -> removed
          { text: 'look', startMs: 1600, endMs: 1900 },
          { text: 'umbrella', startMs: 1950, endMs: 2400 }, // never matched
        ],
      },
      {
        id: 's002',
        words: [
          { text: 'say', startMs: 2800, endMs: 3000 },
          { text: 'um', startMs: 3050, endMs: 3200 }, // fast phrase (<150ms gaps, no clause punct) -> kept
          { text: 'fast.', startMs: 3250, endMs: 3600 },
        ],
      },
    ]);
    const energyMap = buildEnergyMapWithSilences(4500, [
      { startMs: 800, endMs: 1100 },
      { startMs: 1300, endMs: 1600 },
      { startMs: 2400, endMs: 2800 },
    ]);
    const project = buildTestProject(4500);

    const result = compileEditPlan({
      intent: makeIntent([
        {
          op: 'select_segments',
          ranges: [{ from: 's001', to: 's002', role: 'body', reason: 'fillers' }],
          confidence: 0.9,
        },
        { op: 'remove_fillers', level: 'standard' },
      ]),
      project,
      context: {
        assetId: ASSET_ID,
        transcript,
        analysis: { sentences },
        energyMap,
        language: 'en',
      },
    });

    // Only the isolated 'um' at 1100-1300ms is removed; 'umbrella' and fast-phrase 'um' remain
    expect(result.plannedClips).toHaveLength(2);
    expect(result.plannedClips[0]!.sourceOutUs).toBeLessThanOrEqual(1_150_000);
    expect(result.plannedClips[1]!.sourceInUs).toBeGreaterThanOrEqual(snapUs(1_300_000, FPS));
    expect(result.plannedClips[1]!.sourceOutUs).toBeGreaterThanOrEqual(3_600_000);
  });

  it('7. merges ranges 150 ms apart and keeps ranges 250 ms apart separate', () => {
    const { transcript, sentences } = buildTranscriptFromSentences([
      { id: 's001', words: [{ text: 'One.', startMs: 500, endMs: 1000 }] },
      { id: 's002', words: [{ text: 'Two.', startMs: 1150, endMs: 1700 }] }, // 150ms gap after s001 -> merge
      { id: 's003', words: [{ text: 'Three.', startMs: 1950, endMs: 2500 }] }, // 250ms gap after s002 -> separate
    ]);
    const energyMap = buildEnergyMapWithSilences(3000, [
      { startMs: 1000, endMs: 1150 },
      { startMs: 1700, endMs: 1950 },
    ]);
    const project = buildTestProject(3000);

    const result = compileEditPlan({
      intent: makeIntent([
        {
          op: 'select_segments',
          ranges: [
            { from: 's001', to: 's001', role: 'hook', reason: 'a' },
            { from: 's002', to: 's002', role: 'body', reason: 'b' },
            { from: 's003', to: 's003', role: 'cta', reason: 'c' },
          ],
          confidence: 0.9,
        },
      ]),
      project,
      context: { assetId: ASSET_ID, transcript, analysis: { sentences }, energyMap },
    });

    // s001+s002 merged into 1 clip, s003 kept separate -> 2 clips
    expect(result.plannedClips).toHaveLength(2);
  });

  it('8. select_segments with hook first yields clips in requested order with no gaps', () => {
    const { transcript, sentences, energyMap, project } = makeStandardFixture();
    const result = compileEditPlan({
      intent: makeIntent([
        {
          op: 'select_segments',
          ranges: [
            { from: 's006', to: 's006', role: 'hook', reason: 'hook first' },
            { from: 's001', to: 's002', role: 'body', reason: 'intro next' },
          ],
          confidence: 0.92,
        },
      ]),
      project,
      context: { assetId: ASSET_ID, transcript, analysis: { sentences }, energyMap },
    });

    expect(result.plannedClips).toHaveLength(2);
    expect(result.plannedClips[0]!.timelineStartFrame).toBe(0);
    expect(result.plannedClips[0]!.sourceInUs).toBeGreaterThan(result.plannedClips[1]!.sourceInUs);
    expect(result.plannedClips[1]!.timelineStartFrame).toBe(result.plannedClips[0]!.durationFrames);
  });

  it('9. produces gapless V1 and A1 TimelineOps with 10 ms edge fades', () => {
    const { transcript, sentences, energyMap, project } = makeStandardFixture();
    const result = compileEditPlan({
      intent: makeIntent([
        {
          op: 'select_segments',
          ranges: [
            { from: 's001', to: 's001', role: 'hook', reason: 'first' },
            { from: 's004', to: 's004', role: 'body', reason: 'second' },
          ],
          confidence: 0.9,
        },
      ]),
      project,
      context: { assetId: ASSET_ID, transcript, analysis: { sentences }, energyMap },
    });

    let cursor = 0;
    for (const clip of result.plannedClips) {
      expect(clip.timelineStartFrame).toBe(cursor);
      expect(clip.audio.fadeInMs).toBe(10);
      expect(clip.audio.fadeOutMs).toBe(10);
      cursor += clip.durationFrames;
    }

    const insertOps = result.ops.filter((op) => op.op === 'insert_clip_pair');
    expect(insertOps).toHaveLength(result.plannedClips.length);
    insertOps.forEach((op, idx) => {
      expect(op.atFrame).toBe(result.plannedClips[idx]!.timelineStartFrame);
      expect(op.durationFrames).toBe(result.plannedClips[idx]!.durationFrames);
      expect(op.sourceInUs).toBe(result.plannedClips[idx]!.sourceInUs);
    });
  });

  it('10. remove_segments on an existing cut ripples and keeps other clips intact', () => {
    const { transcript, sentences, energyMap } = makeStandardFixture();
    const s1In = snapUs(500_000, FPS);
    const s1Dur = usToFrames(1_000_000, FPS);
    const s2In = snapUs(2_500_000, FPS);
    const s2Dur = usToFrames(1_000_000, FPS);
    const s3In = snapUs(4_500_000, FPS);
    const s3Dur = usToFrames(1_000_000, FPS);
    const project = buildTestProject(15_000, [
      { startFrame: 0, durationFrames: s1Dur, sourceInUs: s1In, segmentIds: ['s001'] },
      { startFrame: s1Dur, durationFrames: s2Dur, sourceInUs: s2In, segmentIds: ['s002'] },
      { startFrame: s1Dur + s2Dur, durationFrames: s3Dur, sourceInUs: s3In, segmentIds: ['s003'] },
    ]);

    const result = compileEditPlan({
      intent: makeIntent([
        { op: 'remove_segments', ranges: [{ from: 's002', to: 's002', reason: 'cut s002' }] },
      ]),
      project,
      context: { assetId: ASSET_ID, transcript, analysis: { sentences }, energyMap },
    });

    expect(result.plannedClips).toHaveLength(2);
    expect(result.plannedClips[0]!.timelineStartFrame).toBe(0);
    expect(result.plannedClips[0]!.durationFrames).toBe(s1Dur);
    expect(result.plannedClips[1]!.timelineStartFrame).toBe(s1Dur);
    expect(result.plannedClips[1]!.durationFrames).toBe(s3Dur);
  });

  it('11. restore_segments puts material back at its original position in the cut', () => {
    const { transcript, sentences, energyMap } = makeStandardFixture();
    const s1In = snapUs(500_000, FPS);
    const s1Dur = usToFrames(1_000_000, FPS);
    const s3In = snapUs(4_500_000, FPS);
    const s3Dur = usToFrames(1_000_000, FPS);
    const project = buildTestProject(15_000, [
      { startFrame: 0, durationFrames: s1Dur, sourceInUs: s1In, segmentIds: ['s001'] },
      { startFrame: s1Dur, durationFrames: s3Dur, sourceInUs: s3In, segmentIds: ['s003'] },
    ]);

    const result = compileEditPlan({
      intent: makeIntent([
        { op: 'restore_segments', ranges: [{ from: 's002', to: 's002', reason: 'restore s002' }] },
      ]),
      project,
      context: { assetId: ASSET_ID, transcript, analysis: { sentences }, energyMap },
    });

    expect(result.plannedClips).toHaveLength(3);
    expect(result.plannedClips[0]!.sourceInUs).toBe(s1In);
    expect(result.plannedClips[1]!.sourceInUs).toBeLessThan(result.plannedClips[2]!.sourceInUs);
    expect(result.plannedClips[1]!.sourceInUs).toBeGreaterThan(result.plannedClips[0]!.sourceInUs);
    expect(result.plannedClips[2]!.timelineStartFrame).toBe(
      result.plannedClips[0]!.durationFrames + result.plannedClips[1]!.durationFrames,
    );
  });

  it('12. target 60 s with 71 s result emits a warning with both numbers and does not truncate', () => {
    const { transcript, sentences } = buildTranscriptFromSentences([
      {
        id: 's001',
        words: [
          { text: 'First', startMs: 1000, endMs: 30_000 },
          { text: 'part.', startMs: 30_050, endMs: 36_000 },
        ],
      },
      {
        id: 's002',
        words: [
          { text: 'Second', startMs: 40_000, endMs: 65_000 },
          { text: 'part.', startMs: 65_050, endMs: 76_000 },
        ],
      },
    ]);
    const energyMap = buildEnergyMapWithSilences(80_000, [
      { startMs: 0, endMs: 1000 },
      { startMs: 36_000, endMs: 40_000 },
      { startMs: 76_000, endMs: 80_000 },
    ]);
    const project = buildTestProject(80_000);

    const result = compileEditPlan({
      intent: makeIntent(
        [
          {
            op: 'select_segments',
            ranges: [
              { from: 's001', to: 's001', role: 'hook', reason: 'part 1' },
              { from: 's002', to: 's002', role: 'body', reason: 'part 2' },
            ],
            confidence: 0.9,
          },
        ],
        60,
      ),
      project,
      context: { assetId: ASSET_ID, transcript, analysis: { sentences }, energyMap },
    });

    expect(result.plannedClips).toHaveLength(2);
    expect(result.stats.afterDurationUs).toBeGreaterThanOrEqual(71_000_000);
    expect(result.warnings.some((w) => w.includes('60') && w.includes('71'))).toBe(true);
  });

  it('13. unknown sentence ID throws AveError E_PLAN_INVALID', () => {
    const { transcript, sentences, energyMap, project } = makeStandardFixture();

    let caught: unknown;
    try {
      compileEditPlan({
        intent: makeIntent([
          {
            op: 'select_segments',
            ranges: [{ from: 's999', to: 's999', role: 'body', reason: 'unknown' }],
            confidence: 0.8,
          },
        ]),
        project,
        context: { assetId: ASSET_ID, transcript, analysis: { sentences }, energyMap },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AveError);
    expect((caught as AveError).code).toBe('E_PLAN_INVALID');
  });

  it('14. overlapping ranges in select_segments are merged and a warning is added', () => {
    const { transcript, sentences, energyMap, project } = makeStandardFixture();

    const result = compileEditPlan({
      intent: makeIntent([
        {
          op: 'select_segments',
          ranges: [
            { from: 's001', to: 's003', role: 'hook', reason: 'first overlap' },
            { from: 's002', to: 's004', role: 'body', reason: 'second overlap' },
          ],
          confidence: 0.9,
        },
      ]),
      project,
      context: { assetId: ASSET_ID, transcript, analysis: { sentences }, energyMap },
    });

    expect(result.plannedClips).toHaveLength(1);
    expect(result.warnings.some((w) => w.toLowerCase().includes('overlap'))).toBe(true);
  });

  it('15. produces deep-equal output when run twice on identical inputs', () => {
    const { transcript, sentences, energyMap, project } = makeStandardFixture();
    const input: CompileEditPlanInput = {
      intent: makeIntent([
        {
          op: 'select_segments',
          ranges: [
            { from: 's005', to: 's006', role: 'hook', reason: 'hook' },
            { from: 's001', to: 's002', role: 'body', reason: 'intro' },
          ],
          confidence: 0.88,
        },
        { op: 'set_captions', preset: 'clean', mode: 'burn' },
        { op: 'set_reframe', mode: 'manual', offsetX: 0.15 },
        { op: 'set_loudness', preset: 'youtube' },
      ]),
      project,
      context: { assetId: ASSET_ID, transcript, analysis: { sentences }, energyMap },
    };

    const first = compileEditPlan(input);
    const second = compileEditPlan(input);
    expect(first).toEqual(second);
  });
});
