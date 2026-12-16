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
