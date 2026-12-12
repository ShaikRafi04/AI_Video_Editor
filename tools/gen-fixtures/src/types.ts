import type { z as ZodNamespace } from 'zod';
import { z } from './zod.ts';

export const RationalSchema = z.object({
  num: z.number().int().positive(),
  den: z.number().int().positive(),
});
export type Rational = ZodNamespace.infer<typeof RationalSchema>;

const DurationSchema = z.object({
  us: z.number().int().nonnegative(),
  toleranceUs: z.number().int().nonnegative(),
});

const VideoSchema = z.object({
  codec: z.literal('h264'),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  codedWidth: z.number().int().positive(),
  codedHeight: z.number().int().positive(),
  pixelFormat: z.literal('yuv420p'),
  frameRate: RationalSchema,
  frameCount: z.number().int().nonnegative(),
});

const AudioSchema = z.object({
  codec: z.literal('aac'),
  sampleRate: z.literal(48_000),
  channels: z.literal(2),
  sampleCount: z.number().int().nonnegative(),
});

const SilenceSchema = z.object({
  startSample: z.number().int().nonnegative(),
  endSample: z.number().int().positive(),
  startUs: z.number().int().nonnegative(),
  endUs: z.number().int().positive(),
});

const SyncSchema = z.object({
  flashFrameIndices: z.array(z.number().int().nonnegative()),
  beepStartSamples: z.array(z.number().int().nonnegative()),
  beepDurationSamples: z.number().int().positive(),
});

const VfrSchema = z.object({
  seed: z.number().int().nonnegative(),
  dropProbability: z.number().min(0).max(1),
  nominalFrameRate: RationalSchema,
  sourceFrameCount: z.number().int().positive(),
  droppedFrameIndices: z.array(z.number().int().nonnegative()),
  retainedFrameCount: z.number().int().positive(),
});

export const FixtureSchema = z.object({
  name: z.string().regex(/^[a-z0-9_]+\.mp4$/),
  purpose: z.string().min(1),
  container: z.literal('mp4'),
  duration: DurationSchema,
  video: VideoSchema,
  audio: AudioSchema.optional(),
  silenceIntervals: z.array(SilenceSchema).optional(),
  sync: SyncSchema.optional(),
  vfr: VfrSchema.optional(),
  rotationDegrees: z.number().int().optional(),
});
export type FixtureExpectation = ZodNamespace.infer<typeof FixtureSchema>;

export const ManifestSchema = z.object({
  schemaVersion: z.literal(1),
  generator: z.literal('tools/gen-fixtures'),
  fixtures: z.array(FixtureSchema).min(1),
});
export type Manifest = ZodNamespace.infer<typeof ManifestSchema>;

const ProbeStreamSchema = z.object({
  index: z.number().int(),
  codec_name: z.string().optional(),
  codec_type: z.string(),
  width: z.number().int().optional(),
  height: z.number().int().optional(),
  coded_width: z.number().int().optional(),
  coded_height: z.number().int().optional(),
  pix_fmt: z.string().optional(),
  r_frame_rate: z.string().optional(),
  avg_frame_rate: z.string().optional(),
  sample_rate: z.string().optional(),
  channels: z.number().int().optional(),
  nb_frames: z.string().optional(),
  nb_read_frames: z.string().optional(),
  duration: z.string().optional(),
  side_data_list: z
    .array(
      z.object({
        side_data_type: z.string(),
        rotation: z.number().optional(),
      }),
    )
    .optional(),
  tags: z.record(z.string(), z.string()).optional(),
});

export const ProbeSchema = z.object({
  streams: z.array(ProbeStreamSchema),
  format: z.object({
    duration: z.string().optional(),
    size: z.string().optional(),
    format_name: z.string().optional(),
  }),
});
export type ProbeResult = ZodNamespace.infer<typeof ProbeSchema>;

export const FrameListSchema = z.object({
  frames: z.array(z.object({ pts_time: z.string() })),
});
export type FrameList = ZodNamespace.infer<typeof FrameListSchema>;

export interface SampleRange {
  startSample: number;
  endSample: number;
}

export interface SyncDefinition {
  flashFrameIndices: number[];
  beepStartSamples: number[];
  beepDurationSamples: number;
}

export interface VfrDefinition {
  seed: number;
  dropProbability: number;
  sourceFrameCount: number;
  droppedFrameIndices: number[];
}

export type FixtureKind = 'fps' | 'speech' | 'sync' | 'vfr' | 'rotated';

export interface FixtureDefinition {
  kind: FixtureKind;
  name: string;
  purpose: string;
  width: number;
  height: number;
  fps: Rational;
  frameCount: number;
  audioSamples?: number;
  silenceIntervals?: SampleRange[];
  sync?: SyncDefinition;
  vfr?: VfrDefinition;
  rotationDegrees?: number;
}
