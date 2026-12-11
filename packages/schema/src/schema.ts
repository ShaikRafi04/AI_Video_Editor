import { z } from 'zod';

/** Prefixed ULID, e.g. clip_01JH8Z3V6K9Q2M4N5P7R8S0T1W */
export const Id = z.string().regex(/^[a-z]{2,8}_[0-9A-HJKMNP-TV-Z]{26}$/);
export const Rational = z.object({
  num: z.number().int().positive(),
  den: z.number().int().positive(),
});
const NonNegInt = z.number().int().nonnegative();

/* ---------- Media ---------- */
export const MediaAsset = z.object({
  id: Id,
  kind: z.enum(['video', 'audio', 'image']),
  uri: z.string(), // absolute path (reference) or project-relative (collected)
  storageMode: z.enum(['reference', 'collected']),
  fingerprint: z.string(), // size + sampled-chunk hash; computed at import
  sha256: z.string().nullable(), // full hash; filled by background job
  sizeBytes: NonNegInt,
  durationUs: z.number().int().positive(),
  video: z
    .object({
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      fps: Rational,
      rotationDeg: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
      isVfr: z.boolean(),
      codec: z.string(),
      pixFmt: z.string(),
    })
    .nullable(),
  audio: z
    .object({
      sampleRate: z.number().int().positive(),
      channels: z.number().int().positive(),
      codec: z.string(),
    })
    .nullable(),
  proxyUri: z.string().nullable(),
  status: z.enum(['importing', 'ready', 'ready_with_warnings', 'missing', 'error']),
  warnings: z.array(z.string()),
});

/* ---------- Timeline ---------- */
export const Transform = z.object({
  fit: z.enum(['cover', 'contain']).default('cover'),
  scale: z.number().min(0.1).max(10).default(1),
  offsetX: z.number().min(-1).max(1).default(0), // fraction of output width
  offsetY: z.number().min(-1).max(1).default(0), // fraction of output height
});

export const Clip = z.object({
  id: Id,
  assetId: Id,
  trackId: Id,
  timelineStartFrame: NonNegInt,
  durationFrames: z.number().int().positive(),
  sourceInUs: NonNegInt, // source-out = sourceIn + framesToUs(duration)
  speed: z.literal(1), // MVP: fixed
  linkGroupId: Id.nullable(), // video+audio pair share one
  enabled: z.boolean().default(true),
  transform: Transform.optional(), // video clips only
  audio: z
    .object({
      gainDb: z.number().min(-60).max(24).default(0),
      fadeInMs: z.number().int().min(0).max(2000).default(10),
      fadeOutMs: z.number().int().min(0).max(2000).default(10),
      muted: z.boolean().default(false),
    })
    .optional(), // audio clips only
  origin: z
    .object({
      source: z.enum(['user', 'ai', 'import']),
      patchId: Id.optional(),
      segmentIds: z.array(z.string()).optional(),
    })
    .optional(),
});

export const Track = z.object({
  id: Id,
  kind: z.enum(['video', 'audio']),
  name: z.string(),
  order: NonNegInt,
  muted: z.boolean().default(false),
  locked: z.boolean().default(false),
  clips: z.array(Clip),
});

export const CaptionWord = z.object({
  text: z.string(),
  startFrame: NonNegInt,
  endFrame: NonNegInt,
});
export const CaptionSegment = z.object({
  id: Id,
  startFrame: NonNegInt,
  endFrame: NonNegInt,
  text: z.string(),
  words: z.array(CaptionWord),
  styleId: Id,
  userEdited: z.boolean().default(false),
});
export const CaptionStyle = z.object({
  id: Id,
  name: z.string(),
  fontFamily: z.string(),
  fontSizePct: z.number().min(1).max(20), // % of frame height
  primaryColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/),
  secondaryColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/),
  outlineColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/),
  outlinePx: z.number().min(0).max(20),
  position: z.enum(['bottom', 'middle', 'top']),
  marginVPct: z.number().min(0).max(50),
  uppercase: z.boolean(),
  maxLines: z.number().int().min(1).max(3),
  maxCharsPerLine: z.number().int().min(8).max(60),
  highlight: z.enum(['none', 'word']), // "word" = ASS \kf karaoke fill (P1)
});

export const Sequence = z.object({
  id: Id,
  name: z.string(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  fps: Rational,
  audioSampleRate: z.union([z.literal(44100), z.literal(48000)]),
  tracks: z.array(Track),
  captions: z.array(CaptionSegment),
});

export const Project = z.object({
  schemaVersion: z.literal('1.0.0'),
  id: Id,
  name: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  revision: NonNegInt,
  activeSequenceId: Id,
  assets: z.array(MediaAsset),
  sequences: z.array(Sequence),
  captionStyles: z.array(CaptionStyle),
  transcriptOverrides: z.record(z.string(), z.string()), // wordId -> corrected text
});
export type Project = z.infer<typeof Project>;

/* ---------- Transcript (immutable artifact; user fixes live in transcriptOverrides) ---------- */
export const TranscriptWord = z.object({
  id: z.string(),
  text: z.string(),
  startUs: NonNegInt,
  endUs: NonNegInt,
  confidence: z.number().min(0).max(1).nullable(),
  speakerId: z.string().nullable(),
});
export const Transcript = z.object({
  id: Id,
  assetId: Id,
  language: z.string(),
  engine: z.string(),
  paramsHash: z.string(),
  words: z.array(TranscriptWord),
  sentences: z.array(
    z.object({ id: z.string().regex(/^s\d{3,5}$/), firstWord: NonNegInt, lastWord: NonNegInt }),
  ),
});

/* ---------- LLM-facing intent (the ONLY thing a model may emit) ---------- */
const SegId = z.string().regex(/^s\d{3,5}$/);
const SegRange = z.object({ from: SegId, to: SegId, reason: z.string().max(300) });

export const IntentOp = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('select_segments'),
    ranges: z
      .array(SegRange.extend({ role: z.enum(['hook', 'body', 'cta', 'outro']).default('body') }))
      .min(1)
      .max(60),
    confidence: z.number().min(0).max(1),
  }),
  z.object({ op: z.literal('remove_segments'), ranges: z.array(SegRange).min(1).max(60) }),
  z.object({ op: z.literal('restore_segments'), ranges: z.array(SegRange).min(1).max(60) }),
  z.object({ op: z.literal('move_segments'), range: SegRange, before: SegId.nullable() }),
  z.object({
    op: z.literal('remove_silences'),
    thresholdDb: z.number().min(-60).max(-20).default(-35),
    minMs: z.number().int().min(150).max(3000).default(500),
    keepMs: z.number().int().min(0).max(1000).default(250),
  }),
  z.object({ op: z.literal('remove_fillers'), level: z.enum(['off', 'standard', 'aggressive']) }),
  z.object({
    op: z.literal('set_captions'),
    preset: z.enum(['clean', 'bold_shorts', 'karaoke']),
    mode: z.enum(['off', 'burn', 'sidecar', 'both']),
  }),
  z.object({
    op: z.literal('set_reframe'),
    mode: z.enum(['center', 'manual', 'face']),
    offsetX: z.number().min(-1).max(1).optional(),
  }),
  z.object({ op: z.literal('set_loudness'), preset: z.enum(['off', 'youtube', 'podcast']) }),
]);
export const EditIntent = z.object({
  goal: z.string().max(300),
  targetDurationSec: z.number().positive().nullable(),
  assumptions: z.array(z.string().max(300)).max(8),
  warnings: z.array(z.string().max(300)).max(8),
  ops: z.array(IntentOp).min(1).max(20),
});
export type EditIntent = z.infer<typeof EditIntent>;

/* ---------- Patch + Jobs ---------- */
export const Patch = z.object({
  id: Id,
  baseRevision: NonNegInt,
  source: z.enum(['user', 'ai']),
  label: z.string(),
  summary: z.string(),
  ops: z.array(z.record(z.string(), z.unknown())), // TimelineOp[]; own schema in packages/schema
  stats: z.object({
    beforeFrames: NonNegInt,
    afterFrames: NonNegInt,
    cuts: NonNegInt,
    removedFrames: NonNegInt,
  }),
  warnings: z.array(z.string()),
  createdAt: z.string(),
});
export const JobState = z.enum([
  'queued',
  'validating',
  'running',
  'finalizing',
  'succeeded',
  'failed',
  'cancelling',
  'cancelled',
]);
export const JobType = z.enum([
  'import',
  'prepare',
  'transcribe',
  'analyze',
  'plan',
  'render_segment',
  'render_final',
  'render_preview',
  'export_premiere',
]);
export const JobEvent = z.object({
  eventId: Id,
  jobId: Id,
  projectId: Id,
  type: z.string(),
  seq: NonNegInt,
  attempt: z.number().int().positive(),
  ts: z.string(),
  payload: z.record(z.string(), z.unknown()),
});
