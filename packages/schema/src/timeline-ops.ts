import { z } from 'zod';
import { CaptionSegment, Id, MediaAsset, Rational, Transform } from './schema.js';

const AssetStatus = z.enum(['importing', 'ready', 'ready_with_warnings', 'missing', 'error']);

const NonNegInt = z.number().int().nonnegative();
const PosInt = z.number().int().positive();

const ClipAudioPatch = z
  .object({
    gainDb: z.number().min(-60).max(24),
    fadeInMs: z.number().int().min(0).max(2000),
    fadeOutMs: z.number().int().min(0).max(2000),
    muted: z.boolean(),
  })
  .partial();

const TransformPatch = Transform.partial();

/** Insert a linked V1+A1 clip pair at a sequence frame, optionally rippling downstream clips. */
export const InsertClipPairArgs = z.object({
  sequenceId: Id.optional(),
  assetId: Id,
  atFrame: NonNegInt,
  sourceInUs: NonNegInt,
  durationFrames: PosInt,
  ripple: z.boolean().default(false),
  transform: Transform.optional(),
});
export type InsertClipPairArgs = z.infer<typeof InsertClipPairArgs>;

export const InsertClipPairOp = InsertClipPairArgs.extend({
  op: z.literal('insert_clip_pair'),
});
export type InsertClipPairOp = z.infer<typeof InsertClipPairOp>;

/** Delete clips (and their linked partners), optionally rippling all tracks left. */
export const DeleteClipsArgs = z.object({
  clipIds: z.array(Id).min(1),
  ripple: z.boolean().default(false),
});
export type DeleteClipsArgs = z.infer<typeof DeleteClipsArgs>;

export const DeleteClipsOp = DeleteClipsArgs.extend({
  op: z.literal('delete_clips'),
});
export type DeleteClipsOp = z.infer<typeof DeleteClipsOp>;

/** Split a clip (and its linked partner) strictly inside its frame span into two clips. */
export const SplitClipArgs = z.object({
  clipId: Id,
  atFrame: NonNegInt,
});
export type SplitClipArgs = z.infer<typeof SplitClipArgs>;

export const SplitClipOp = SplitClipArgs.extend({
  op: z.literal('split_clip'),
});
export type SplitClipOp = z.infer<typeof SplitClipOp>;

/** Trim the start or end edge of a clip (and its linked partner) by integer frames. */
export const TrimClipArgs = z.object({
  clipId: Id,
  edge: z.enum(['start', 'end']),
  deltaFrames: z.number().int(),
});
export type TrimClipArgs = z.infer<typeof TrimClipArgs>;

export const TrimClipOp = TrimClipArgs.extend({
  op: z.literal('trim_clip'),
});
export type TrimClipOp = z.infer<typeof TrimClipOp>;

/** Move a clip (and its linked partner) to a new timeline frame and optional target track. */
export const MoveClipArgs = z.object({
  clipId: Id,
  toFrame: NonNegInt,
  toTrackId: Id.optional(),
});
export type MoveClipArgs = z.infer<typeof MoveClipArgs>;

export const MoveClipOp = MoveClipArgs.extend({
  op: z.literal('move_clip'),
});
export type MoveClipOp = z.infer<typeof MoveClipOp>;

/** Update partial visual transform, audio settings, or enabled state of a clip. */
export const SetClipPropsArgs = z
  .object({
    clipId: Id,
    transform: TransformPatch.optional(),
    audio: ClipAudioPatch.optional(),
    enabled: z.boolean().optional(),
  })
  .refine(
    (value) =>
      value.transform !== undefined || value.audio !== undefined || value.enabled !== undefined,
    { message: 'At least one clip property update is required' },
  );
export type SetClipPropsArgs = z.infer<typeof SetClipPropsArgs>;

export const SetClipPropsOp = z
  .object({
    op: z.literal('set_clip_props'),
    clipId: Id,
    transform: TransformPatch.optional(),
    audio: ClipAudioPatch.optional(),
    enabled: z.boolean().optional(),
  })
  .refine(
    (value) =>
      value.transform !== undefined || value.audio !== undefined || value.enabled !== undefined,
    { message: 'At least one clip property update is required' },
  );
export type SetClipPropsOp = z.infer<typeof SetClipPropsOp>;

/** Replace derived captions on a sequence. */
export const ReplaceCaptionsArgs = z.object({
  sequenceId: Id.optional(),
  captions: z.array(CaptionSegment),
});
export type ReplaceCaptionsArgs = z.infer<typeof ReplaceCaptionsArgs>;

export const ReplaceCaptionsOp = ReplaceCaptionsArgs.extend({
  op: z.literal('replace_captions'),
});
export type ReplaceCaptionsOp = z.infer<typeof ReplaceCaptionsOp>;

/** Edit a single caption segment's text and mark it user-edited. */
export const SetCaptionTextArgs = z.object({
  captionId: Id,
  text: z
    .string()
    .min(1)
    .refine((value) => value.trim().length > 0, {
      message: 'Caption text must not be blank',
    }),
});
export type SetCaptionTextArgs = z.infer<typeof SetCaptionTextArgs>;

export const SetCaptionTextOp = SetCaptionTextArgs.extend({
  op: z.literal('set_caption_text'),
});
export type SetCaptionTextOp = z.infer<typeof SetCaptionTextOp>;

/** Edit a caption segment's frame span and mark it user-edited. */
export const SetCaptionTimingArgs = z
  .object({
    captionId: Id,
    startFrame: NonNegInt,
    endFrame: PosInt,
  })
  .refine((value) => value.startFrame < value.endFrame, {
    message: 'Caption startFrame must be less than endFrame',
  });
export type SetCaptionTimingArgs = z.infer<typeof SetCaptionTimingArgs>;

export const SetCaptionTimingOp = z
  .object({
    op: z.literal('set_caption_timing'),
    captionId: Id,
    startFrame: NonNegInt,
    endFrame: PosInt,
  })
  .refine((value) => value.startFrame < value.endFrame, {
    message: 'Caption startFrame must be less than endFrame',
  });
export type SetCaptionTimingOp = z.infer<typeof SetCaptionTimingOp>;

/** Change sequence dimensions and frame rate. */
export const SetSequenceFormatArgs = z.object({
  sequenceId: Id.optional(),
  width: PosInt,
  height: PosInt,
  fps: Rational,
});
export type SetSequenceFormatArgs = z.infer<typeof SetSequenceFormatArgs>;

export const SetSequenceFormatOp = SetSequenceFormatArgs.extend({
  op: z.literal('set_sequence_format'),
});
export type SetSequenceFormatOp = z.infer<typeof SetSequenceFormatOp>;

/** Set or clear a non-destructive word text override without changing timing. */
export const SetTranscriptOverrideArgs = z.object({
  wordId: z
    .string()
    .min(1)
    .refine((value) => value.trim().length > 0, {
      message: 'wordId must not be blank',
    }),
  text: z.string().nullable(),
});
export type SetTranscriptOverrideArgs = z.infer<typeof SetTranscriptOverrideArgs>;

export const SetTranscriptOverrideOp = SetTranscriptOverrideArgs.extend({
  op: z.literal('set_transcript_override'),
});
export type SetTranscriptOverrideOp = z.infer<typeof SetTranscriptOverrideOp>;

/** Add a newly imported MediaAsset to the project. */
export const AddAssetArgs = z.object({
  asset: MediaAsset,
});
export type AddAssetArgs = z.infer<typeof AddAssetArgs>;

export const AddAssetOp = AddAssetArgs.extend({
  op: z.literal('add_asset'),
});
export type AddAssetOp = z.infer<typeof AddAssetOp>;

/** Partially update mutable fields of an existing MediaAsset. */
export const UpdateAssetArgs = z
  .object({
    assetId: Id,
    status: AssetStatus.optional(),
    proxyUri: z.string().nullable().optional(),
    warnings: z.array(z.string()).optional(),
    sha256: z.string().nullable().optional(),
    uri: z.string().min(1).optional(),
  })
  .refine(
    (value) =>
      value.status !== undefined ||
      value.proxyUri !== undefined ||
      value.warnings !== undefined ||
      value.sha256 !== undefined ||
      value.uri !== undefined,
    { message: 'At least one asset property update is required' },
  );
export type UpdateAssetArgs = z.infer<typeof UpdateAssetArgs>;

export const UpdateAssetOp = z
  .object({
    op: z.literal('update_asset'),
    assetId: Id,
    status: AssetStatus.optional(),
    proxyUri: z.string().nullable().optional(),
    warnings: z.array(z.string()).optional(),
    sha256: z.string().nullable().optional(),
    uri: z.string().min(1).optional(),
  })
  .refine(
    (value) =>
      value.status !== undefined ||
      value.proxyUri !== undefined ||
      value.warnings !== undefined ||
      value.sha256 !== undefined ||
      value.uri !== undefined,
    { message: 'At least one asset property update is required' },
  );
export type UpdateAssetOp = z.infer<typeof UpdateAssetOp>;

/** Remove an unreferenced MediaAsset from the project. */
export const RemoveAssetArgs = z.object({
  assetId: Id,
});
export type RemoveAssetArgs = z.infer<typeof RemoveAssetArgs>;

export const RemoveAssetOp = RemoveAssetArgs.extend({
  op: z.literal('remove_asset'),
});
export type RemoveAssetOp = z.infer<typeof RemoveAssetOp>;

/** Every timeline command in PRD 8.7 plus T-202e asset commands. */
export const TimelineOp = z.discriminatedUnion('op', [
  InsertClipPairOp,
  DeleteClipsOp,
  SplitClipOp,
  TrimClipOp,
  MoveClipOp,
  SetClipPropsOp,
  ReplaceCaptionsOp,
  SetCaptionTextOp,
  SetCaptionTimingOp,
  SetSequenceFormatOp,
  SetTranscriptOverrideOp,
  AddAssetOp,
  UpdateAssetOp,
  RemoveAssetOp,
]);
export type TimelineOp = z.infer<typeof TimelineOp>;
export type TimelineOpInput = z.input<typeof TimelineOp>;
