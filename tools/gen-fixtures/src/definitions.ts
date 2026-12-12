import { framesToSamples, framesToUs } from '../../../packages/schema/src/time.ts';
import { frameCountForDuration, frameDurationUs, normalizeRational } from './rational.ts';
import {
  ManifestSchema,
  type FixtureDefinition,
  type FixtureExpectation,
  type Manifest,
  type SampleRange,
} from './types.ts';
import { selectDroppedFrames } from './vfr.ts';

const SAMPLE_RATE = 48_000;

export const EXPECTED_FIXTURE_NAMES = [
  'speech_like_60s.mp4',
  'sync_60s.mp4',
  'vfr_30s.mp4',
  'rotated_10s.mp4',
  'fps_25.mp4',
  'fps_2997.mp4',
  'fps_60.mp4',
] as const;

const SPEECH_FPS = { num: 30_000, den: 1001 };
const SPEECH_FRAME_COUNT = frameCountForDuration(60, SPEECH_FPS);
const SPEECH_AUDIO_SAMPLES = framesToSamples(SPEECH_FRAME_COUNT, SPEECH_FPS, SAMPLE_RATE);
const SPEECH_SILENCES: SampleRange[] = [
  { startSample: 240_000, endSample: 288_000 },
  { startSample: 576_000, endSample: 624_000 },
  { startSample: 960_000, endSample: 1_032_000 },
  { startSample: 1_440_000, endSample: 1_488_000 },
  { startSample: 1_920_000, endSample: 1_980_000 },
  { startSample: 2_400_000, endSample: 2_448_000 },
];

const SYNC_FPS = { num: 30, den: 1 };
const SYNC_FRAME_COUNT = 1800;
const SYNC_FLASH_FRAMES = Array.from({ length: 60 }, (_, second) => second * 30);
const SYNC_BEEP_STARTS = SYNC_FLASH_FRAMES.map((frame) =>
  framesToSamples(frame, SYNC_FPS, SAMPLE_RATE),
);
const SYNC_BEEP_SAMPLES = framesToSamples(1, SYNC_FPS, SAMPLE_RATE);

const VFR_FPS = { num: 30, den: 1 };
const VFR_SOURCE_FRAMES = 900;
export const VFR_SEED = 0x5eed1234;
const VFR_DROP_PROBABILITY = 0.1;
const VFR_DROPPED = selectDroppedFrames(VFR_SOURCE_FRAMES, VFR_SEED, VFR_DROP_PROBABILITY);
const VFR_RETAINED = VFR_SOURCE_FRAMES - VFR_DROPPED.length;

export const PRODUCTION_DEFINITIONS: FixtureDefinition[] = [
  {
    kind: 'speech',
    name: 'speech_like_60s.mp4',
    purpose:
      'Speech-like multi-tone audio with six exact digital-silence ranges for silence-analysis tests.',
    width: 1920,
    height: 1080,
    fps: SPEECH_FPS,
    frameCount: SPEECH_FRAME_COUNT,
    audioSamples: SPEECH_AUDIO_SAMPLES,
    silenceIntervals: SPEECH_SILENCES,
  },
  {
    kind: 'sync',
    name: 'sync_60s.mp4',
    purpose: 'One white video frame and a one-frame beep on every whole second for A/V sync tests.',
    width: 1920,
    height: 1080,
    fps: SYNC_FPS,
    frameCount: SYNC_FRAME_COUNT,
    audioSamples: framesToSamples(SYNC_FRAME_COUNT, SYNC_FPS, SAMPLE_RATE),
    sync: {
      flashFrameIndices: SYNC_FLASH_FRAMES,
      beepStartSamples: SYNC_BEEP_STARTS,
      beepDurationSamples: SYNC_BEEP_SAMPLES,
    },
  },
  {
    kind: 'vfr',
    name: 'vfr_30s.mp4',
    purpose: 'A deterministically frame-dropped clip with original timestamps preserved.',
    width: 1280,
    height: 720,
    fps: VFR_FPS,
    frameCount: VFR_RETAINED,
    vfr: {
      seed: VFR_SEED,
      dropProbability: VFR_DROP_PROBABILITY,
      sourceFrameCount: VFR_SOURCE_FRAMES,
      droppedFrameIndices: VFR_DROPPED,
    },
  },
  {
    kind: 'rotated',
    name: 'rotated_10s.mp4',
    purpose:
      'A landscape clip carrying 90-degree display-rotation metadata without pixel rotation.',
    width: 1280,
    height: 720,
    fps: VFR_FPS,
    frameCount: 300,
    rotationDegrees: 90,
  },
  {
    kind: 'fps',
    name: 'fps_25.mp4',
    purpose: '10-second 25/1 fps H.264 fixture.',
    width: 1280,
    height: 720,
    fps: { num: 25, den: 1 },
    frameCount: frameCountForDuration(10, { num: 25, den: 1 }),
  },
  {
    kind: 'fps',
    name: 'fps_2997.mp4',
    purpose: '10-second 30000/1001 fps H.264 fixture with exact rational timing.',
    width: 1280,
    height: 720,
    fps: { num: 30_000, den: 1001 },
    frameCount: frameCountForDuration(10, { num: 30_000, den: 1001 }),
  },
  {
    kind: 'fps',
    name: 'fps_60.mp4',
    purpose: '10-second 60/1 fps H.264 fixture.',
    width: 1280,
    height: 720,
    fps: { num: 60, den: 1 },
    frameCount: frameCountForDuration(10, { num: 60, den: 1 }),
  },
];

export function validateSilenceIntervals(
  intervals: readonly SampleRange[],
  sampleCount: number,
  sampleRate = SAMPLE_RATE,
): void {
  if (intervals.length === 0) throw new Error('Silence intervals must not be empty');
  let previous: SampleRange | undefined;
  for (const range of intervals) {
    if (
      !Number.isInteger(range.startSample) ||
      !Number.isInteger(range.endSample) ||
      range.startSample < 0 ||
      range.endSample <= range.startSample ||
      range.endSample > sampleCount
    ) {
      throw new Error(
        `Silence interval ${range.startSample}-${range.endSample} is outside the available samples`,
      );
    }
    if (previous) {
      if (range.startSample < previous.startSample) {
        throw new Error('Silence intervals must be sorted by start sample');
      }
      if (range.startSample < previous.endSample) {
        throw new Error('Silence intervals must not overlap');
      }
    }
    previous = range;
  }
  if (sampleRate <= 0) throw new Error(`Invalid sample rate: ${sampleRate}`);
}

function sampleToUs(sample: number): number {
  return Math.round((sample * 1_000_000) / SAMPLE_RATE);
}

function retainedFrameIndices(definition: FixtureDefinition): number[] {
  if (!definition.vfr) return [];
  const dropped = new Set(definition.vfr.droppedFrameIndices);
  const retained: number[] = [];
  for (let frame = 0; frame < definition.vfr.sourceFrameCount; frame += 1) {
    if (!dropped.has(frame)) retained.push(frame);
  }
  return retained;
}

function expectedDurationUs(definition: FixtureDefinition): number {
  if (definition.vfr) {
    const retained = retainedFrameIndices(definition);
    const last = retained[retained.length - 1];
    if (last === undefined) throw new Error(`${definition.name} has no retained frames`);
    return framesToUs(last + 1, definition.fps);
  }
  return framesToUs(definition.frameCount, definition.fps);
}

function macroblockAligned(value: number): number {
  return Math.ceil(value / 16) * 16;
}

function toExpectation(definition: FixtureDefinition): FixtureExpectation {
  const fps = normalizeRational(definition.fps);
  const result: FixtureExpectation = {
    name: definition.name,
    purpose: definition.purpose,
    container: 'mp4',
    duration: {
      us: expectedDurationUs(definition),
      toleranceUs: frameDurationUs(fps),
    },
    video: {
      codec: 'h264',
      width: definition.width,
      height: definition.height,
      codedWidth: macroblockAligned(definition.width),
      codedHeight: macroblockAligned(definition.height),
      pixelFormat: 'yuv420p',
      frameRate: fps,
      frameCount: definition.frameCount,
    },
  };

  if (definition.audioSamples !== undefined) {
    result.audio = {
      codec: 'aac',
      sampleRate: SAMPLE_RATE,
      channels: 2,
      sampleCount: definition.audioSamples,
    };
  }
  if (definition.silenceIntervals) {
    if (definition.audioSamples === undefined) {
      throw new Error(`${definition.name} has silence intervals but no audio sample count`);
    }
    validateSilenceIntervals(definition.silenceIntervals, definition.audioSamples);
    result.silenceIntervals = definition.silenceIntervals.map((range) => ({
      startSample: range.startSample,
      endSample: range.endSample,
      startUs: sampleToUs(range.startSample),
      endUs: sampleToUs(range.endSample),
    }));
  }
  if (definition.sync) {
    result.sync = {
      flashFrameIndices: [...definition.sync.flashFrameIndices],
      beepStartSamples: [...definition.sync.beepStartSamples],
      beepDurationSamples: definition.sync.beepDurationSamples,
    };
  }
  if (definition.vfr) {
    result.vfr = {
      seed: definition.vfr.seed,
      dropProbability: definition.vfr.dropProbability,
      nominalFrameRate: fps,
      sourceFrameCount: definition.vfr.sourceFrameCount,
      droppedFrameIndices: [...definition.vfr.droppedFrameIndices],
      retainedFrameCount: definition.frameCount,
    };
  }
  if (definition.rotationDegrees !== undefined) {
    result.rotationDegrees = definition.rotationDegrees;
  }
  return result;
}

export function buildManifest(definitions: readonly FixtureDefinition[]): Manifest {
  return ManifestSchema.parse({
    schemaVersion: 1,
    generator: 'tools/gen-fixtures',
    fixtures: definitions.map(toExpectation),
  });
}

export function parseManifest(value: unknown): Manifest {
  const result = ManifestSchema.safeParse(value);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid fixtures manifest: ${details}`);
  }
  return result.data;
}

/** Serialize with stable key order and a trailing newline; no timestamps or paths. */
export function serializeManifest(manifest: Manifest): string {
  return `${JSON.stringify(parseManifest(manifest), null, 2)}\n`;
}
