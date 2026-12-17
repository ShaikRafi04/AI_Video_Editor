import { AveError, newId } from '@ave/schema';
import { parseTranscript, type Transcript } from './transcript.js';

/** One chunk transcript, its source-time offset and optional core range. */
export interface ChunkTranscriptInput {
  /** Validated transcript for this chunk, in chunk-local microseconds. */
  transcript: Transcript;
  /** Offset added to every chunk-local word time, in integer microseconds. */
  offsetUs: number;
  /** Start of the chunk's non-overlapping core in source microseconds. */
  coreStartUs?: number;
  /** End of the chunk's non-overlapping core in source microseconds. */
  coreEndUs?: number;
}

/** Metadata overrides applied to the merged transcript. */
export interface MergeChunkTranscriptsOptions {
  /** Asset id; defaults to the first sorted chunk's `assetId`. */
  assetId?: string;
  /** Engine id; defaults to the first sorted chunk's `engine`. */
  engine?: string;
  /** Credential-free parameter hash; defaults to the first sorted chunk's hash. */
  paramsHash?: string;
  /** Pre-allocated transcript id; defaults to a fresh `trn_` ULID. */
  transcriptId?: string;
  /** Language; defaults to the first sorted chunk's `language`. */
  language?: string;
}

const MESSAGE = 'The chunk transcripts could not be merged.';

function invalidChunks(): AveError {
  return new AveError('E_INTERNAL', MESSAGE, { reason: 'invalid chunks' });
}

function isUs(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

interface PreparedChunk {
  transcript: Transcript;
  offsetUs: number;
  coreStartUs: number | undefined;
  coreEndUs: number | undefined;
  index: number;
}

/**
 * Merge chunk-local transcripts into one source-time transcript. Inputs are
 * sorted by `offsetUs` (stable on ties), every word is rebased and globally
 * forward-clamped, ids are renumbered `w000001...`, and the result is validated
 * by {@link parseTranscript}.
 *
 * Core ranges trim overlap duplicates on internal boundaries only: a word's
 * midpoint belongs to the later chunk (`>= coreStartUs`), while the first chunk
 * keeps leading words and the last chunk keeps trailing words even if provider
 * timestamps round slightly past the core range. Invalid chunk metadata throws
 * `E_INTERNAL` (`invalid chunks`); invalid input transcripts throw `E_ASR_FAILED`
 * (`invalid transcript`). Errors never include transcript text or input values.
 */
export function mergeChunkTranscripts(
  inputs: readonly ChunkTranscriptInput[],
  options: MergeChunkTranscriptsOptions = {},
): Transcript {
  if (!Array.isArray(inputs) || inputs.length === 0) throw invalidChunks();
  const prepared: PreparedChunk[] = [];
  for (let index = 0; index < inputs.length; index += 1) {
    const raw: unknown = inputs[index];
    if (raw === null || typeof raw !== 'object') throw invalidChunks();
    const input = raw as {
      transcript?: unknown;
      offsetUs?: unknown;
      coreStartUs?: unknown;
      coreEndUs?: unknown;
    };
    const offsetUs = input.offsetUs;
    if (!isUs(offsetUs)) throw invalidChunks();
    const coreStartUs = input.coreStartUs;
    const coreEndUs = input.coreEndUs;
    const hasCoreStart = coreStartUs !== undefined;
    const hasCoreEnd = coreEndUs !== undefined;
    if (hasCoreStart !== hasCoreEnd) throw invalidChunks();
    if (hasCoreStart && hasCoreEnd) {
      if (!isUs(coreStartUs) || !isUs(coreEndUs) || coreStartUs >= coreEndUs) {
        throw invalidChunks();
      }
    }
    prepared.push({
      transcript: input.transcript as Transcript,
      offsetUs,
      coreStartUs: hasCoreStart ? (coreStartUs as number) : undefined,
      coreEndUs: hasCoreEnd ? (coreEndUs as number) : undefined,
      index,
    });
  }
  for (const chunk of prepared) {
    chunk.transcript = parseTranscript(chunk.transcript);
  }
  const sorted = [...prepared].sort(
    (left, right) => left.offsetUs - right.offsetUs || left.index - right.index,
  );

  const words: Transcript['words'] = [];
  let previousEndUs = 0;
  for (let sortedIndex = 0; sortedIndex < sorted.length; sortedIndex += 1) {
    const chunk = sorted[sortedIndex];
    if (chunk === undefined) throw invalidChunks();
    const hasEarlier = sortedIndex > 0;
    const hasLater = sortedIndex < sorted.length - 1;
    for (const word of chunk.transcript.words) {
      const rawStartUs = word.startUs + chunk.offsetUs;
      const rawEndUs = word.endUs + chunk.offsetUs;
      if (!Number.isSafeInteger(rawStartUs) || !Number.isSafeInteger(rawEndUs)) {
        throw invalidChunks();
      }
      const coreStartUs = chunk.coreStartUs;
      const coreEndUs = chunk.coreEndUs;
      if (coreStartUs !== undefined && coreEndUs !== undefined) {
        const midpointUs = rawStartUs + (rawEndUs - rawStartUs) / 2;
        if (hasEarlier && midpointUs < coreStartUs) continue;
        if (hasLater && midpointUs >= coreEndUs) continue;
      }
      const startUs = Math.max(rawStartUs, previousEndUs);
      const endUs = Math.max(rawEndUs, startUs + 1);
      if (!Number.isSafeInteger(startUs) || !Number.isSafeInteger(endUs)) {
        throw invalidChunks();
      }
      words.push({
        id: `w${String(words.length + 1).padStart(6, '0')}`,
        text: word.text,
        startUs,
        endUs,
        confidence: word.confidence,
        speakerId: word.speakerId,
      });
      previousEndUs = endUs;
    }
  }

  const first = sorted[0];
  if (first === undefined) throw invalidChunks();
  const transcript: Transcript = {
    id: options.transcriptId ?? newId('trn'),
    assetId: options.assetId ?? first.transcript.assetId,
    language: options.language ?? first.transcript.language,
    engine: options.engine ?? first.transcript.engine,
    paramsHash: options.paramsHash ?? first.transcript.paramsHash,
    words,
    sentences: [],
  };
  return parseTranscript(transcript);
}
