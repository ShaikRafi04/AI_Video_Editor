import { AveError, Id, isId } from '@ave/schema';
import { z } from 'zod';
import type { Transcript } from './transcript.js';

/** Request passed to every {@link Transcriber}. */
export interface TranscribeOptions {
  audioPath: string;
  language: string | 'auto';
  signal: AbortSignal;
  onProgress(progress: number): void;
  assetId: string;
  paramsHash: string;
  transcriptId?: string;
}

/** Pluggable speech-to-text provider. */
export interface Transcriber {
  readonly id: string;
  transcribe(options: TranscribeOptions): Promise<Transcript>;
}

/** One audio chunk to transcribe; times are integer microseconds. */
export interface AudioChunk {
  /** Path of the chunk WAV file. */
  path: string;
  /** Chunk start, including any overlap before the core range. */
  startUs: number;
  /** Chunk end, including any overlap after the core range. */
  endUs: number;
  /** Start of the non-overlapping core assigned to this chunk. */
  coreStartUs?: number;
  /** End of the non-overlapping core assigned to this chunk. */
  coreEndUs?: number;
}

/** Chunked transcription request for providers that send one chunk at a time. */
export interface ChunkedTranscribeOptions extends Omit<TranscribeOptions, 'audioPath'> {
  /** Non-empty, ordered chunk list; never imported from `@ave/media`. */
  chunks: readonly AudioChunk[];
}

/** Provider usage for one transcription. */
export interface TranscriptionUsage {
  /** Audio seconds sent to the provider. */
  audioSeconds: number;
}

/** Transcript plus provider usage. */
export interface TranscriptionResult {
  transcript: Transcript;
  usage: TranscriptionUsage;
}

const RequestSchema = z.object({
  audioPath: z.string().refine((value) => value.trim() !== ''),
  language: z.union([z.literal('auto'), z.string().refine((value) => value.trim() !== '')]),
  signal: z.custom<AbortSignal>((value) => value instanceof AbortSignal),
  onProgress: z.custom<TranscribeOptions['onProgress']>((value) => typeof value === 'function'),
  assetId: Id.refine((value) => isId('ast', value)),
  paramsHash: z.string().refine((value) => value.trim() !== ''),
  transcriptId: Id.refine((value) => isId('trn', value)).optional(),
});

/** Validate a transcription request; invalid fields throw a fixed `E_INTERNAL`. */
export function validateTranscribeOptions(options: unknown): asserts options is TranscribeOptions {
  if (!RequestSchema.safeParse(options).success) {
    throw new AveError('E_INTERNAL', 'The transcription request is invalid.', {
      reason: 'invalid transcribe options',
    });
  }
}

const Us = z.number().refine((value) => Number.isSafeInteger(value) && value >= 0);

const ChunkSchema = z
  .object({
    path: z.string().refine((value) => value.trim() !== ''),
    startUs: Us,
    endUs: Us,
    coreStartUs: Us.optional(),
    coreEndUs: Us.optional(),
  })
  .refine((chunk) => chunk.endUs > chunk.startUs)
  .refine((chunk) => {
    const coreStartUs = chunk.coreStartUs;
    const coreEndUs = chunk.coreEndUs;
    if (coreStartUs === undefined || coreEndUs === undefined) {
      return coreStartUs === coreEndUs;
    }
    return chunk.startUs <= coreStartUs && coreStartUs < coreEndUs && coreEndUs <= chunk.endUs;
  });

const ChunksSchema = z
  .array(ChunkSchema)
  .min(1)
  .refine((chunks) =>
    chunks.every((chunk, index) => {
      if (index === 0) return true;
      const previous = chunks[index - 1];
      if (previous === undefined) return false;
      return (
        chunk.startUs >= previous.startUs &&
        (previous.coreEndUs === undefined ||
          chunk.coreStartUs === undefined ||
          chunk.coreStartUs >= previous.coreEndUs)
      );
    }),
  );

/**
 * Validate a chunked transcription request. Base fields use the same rules as
 * {@link validateTranscribeOptions}; chunks must be non-empty, ordered and have
 * valid integer-microsecond ranges. Errors are fixed `E_INTERNAL` values and
 * never include input values or paths.
 */
export function validateChunkedTranscribeOptions(
  options: unknown,
): asserts options is ChunkedTranscribeOptions {
  const candidate =
    options !== null && typeof options === 'object' ? (options as Record<string, unknown>) : {};
  validateTranscribeOptions({ ...candidate, audioPath: 'chunks' });
  if (!ChunksSchema.safeParse(candidate.chunks).success) {
    throw new AveError('E_INTERNAL', 'The chunked transcription request is invalid.', {
      reason: 'invalid chunks',
    });
  }
}
