import { AveError, newId } from '@ave/schema';
import { z } from 'zod';
import { parseTranscript, type Transcript } from './transcript.js';

const MESSAGE = 'Transcription failed (provider/local). Try another provider or model.';
const MICROSECONDS_PER_SECOND = 1_000_000;

const WordSchema = z.object({
  word: z.string().optional(),
  text: z.string().optional(),
  start: z.number().finite().min(0),
  end: z.number().finite().min(0),
  confidence: z.number().nullable().optional(),
});

const SegmentSchema = z.object({
  text: z.string(),
  start: z.number().finite().min(0),
  end: z.number().finite().min(0),
});

const OpenAiJsonSchema = z.object({
  language: z.string().optional(),
  duration: z.number().finite().min(0).optional(),
  text: z.string().optional(),
  words: z.array(WordSchema).optional(),
  segments: z.array(SegmentSchema).optional(),
});

type SegmentInput = z.infer<typeof SegmentSchema>;

/** Metadata used to turn OpenAI-compatible `verbose_json` into a {@link Transcript}. */
export interface ParseOpenAiJsonOptions {
  /** Language from the request; `'auto'` requires a response language. */
  requestedLanguage: string;
  /** Asset id recorded on the transcript. */
  assetId: string;
  /** Credential-free hash of the transcription parameters. */
  paramsHash: string;
  /** Provider id recorded as `Transcript.engine`; defaults to `'openai-compatible'`. */
  engine?: string;
  /** Pre-allocated transcript id; defaults to a fresh `trn_` ULID. */
  transcriptId?: string;
  /** Offset added to every provider timestamp, in integer microseconds. */
  offsetUs?: number;
}

/** Parsed transcript plus the provider's reported audio duration. */
export interface OpenAiParsedResult {
  transcript: Transcript;
  durationSec: number | null;
}

function invalidProviderJson(): AveError {
  return new AveError('E_ASR_FAILED', MESSAGE, { reason: 'invalid provider json' });
}

/** Convert provider seconds to offset integer microseconds, rejecting unsafe sums. */
function toUs(seconds: number, offsetUs: number): number {
  const microseconds = Math.round(seconds * MICROSECONDS_PER_SECOND) + offsetUs;
  if (!Number.isSafeInteger(microseconds)) throw invalidProviderJson();
  return microseconds;
}

/** Keep finite confidences in `[0, 1]`; everything else becomes `null`. */
function normalizeConfidence(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return value >= 0 && value <= 1 ? value : null;
}

/**
 * Parse an OpenAI-compatible `verbose_json` response into a validated transcript.
 * `words[]` is preferred when it contains usable text; otherwise non-empty
 * `segments[]` are split on Unicode whitespace and their duration is distributed
 * by Unicode code-point length. Timestamps are rounded to integer microseconds,
 * rebased by `offsetUs`, and forward-clamped so ids and times are strictly
 * increasing. An empty response text yields an empty transcript; a non-empty text
 * without usable timings fails with a fixed `E_ASR_FAILED`. Errors never include
 * raw JSON, transcript text, paths or other input values.
 */
export function parseOpenAiJson(
  input: unknown,
  options: ParseOpenAiJsonOptions,
): OpenAiParsedResult {
  const offsetUs = options.offsetUs ?? 0;
  if (!Number.isSafeInteger(offsetUs) || offsetUs < 0) throw invalidProviderJson();
  const parsed = OpenAiJsonSchema.safeParse(input);
  if (!parsed.success) throw invalidProviderJson();
  const data = parsed.data;

  const responseLanguage = data.language;
  let language: string;
  if (typeof responseLanguage === 'string' && responseLanguage.trim() !== '') {
    language = responseLanguage;
  } else if (options.requestedLanguage !== 'auto') {
    language = options.requestedLanguage;
  } else {
    throw invalidProviderJson();
  }

  const words: Transcript['words'] = [];
  let previousEndUs = 0;

  const append = (
    text: string,
    rawStartUs: number,
    rawEndUs: number,
    confidence: number | null,
  ): void => {
    const trimmed = text.trim();
    if (trimmed === '') return;
    const startUs = Math.max(rawStartUs, previousEndUs);
    const endUs = Math.max(rawEndUs, startUs + 1);
    if (!Number.isSafeInteger(startUs) || !Number.isSafeInteger(endUs)) {
      throw invalidProviderJson();
    }
    words.push({
      id: `w${String(words.length + 1).padStart(6, '0')}`,
      text: trimmed,
      startUs,
      endUs,
      confidence,
      speakerId: null,
    });
    previousEndUs = endUs;
  };

  const hasUsableWord = (data.words ?? []).some(
    (word) => (word.word ?? word.text ?? '').trim() !== '',
  );
  if (hasUsableWord && data.words !== undefined) {
    for (const word of data.words) {
      append(
        word.word ?? word.text ?? '',
        toUs(word.start, offsetUs),
        toUs(word.end, offsetUs),
        normalizeConfidence(word.confidence),
      );
    }
  } else if (data.segments !== undefined && data.segments.length > 0) {
    for (const segment of data.segments) {
      appendSegment(segment, offsetUs, append);
    }
  }
  if (words.length === 0 && (data.text === undefined || data.text.trim() === '')) {
    // The provider reported no speech and no usable timings: a valid empty transcript.
  } else if (words.length === 0) {
    throw invalidProviderJson();
  }

  const transcript: Transcript = {
    id: options.transcriptId ?? newId('trn'),
    assetId: options.assetId,
    language,
    engine: options.engine ?? 'openai-compatible',
    paramsHash: options.paramsHash,
    words,
    sentences: [],
  };
  return {
    transcript: parseTranscript(transcript),
    durationSec: data.duration ?? null,
  };
}

/** Split one segment and distribute its duration by Unicode code-point length. */
function appendSegment(
  segment: SegmentInput,
  offsetUs: number,
  append: (text: string, rawStartUs: number, rawEndUs: number, confidence: number | null) => void,
): void {
  const parts = segment.text.split(/\s+/u).filter((part) => part !== '');
  if (parts.length === 0) return;
  const rawStartUs = toUs(segment.start, offsetUs);
  const rawEndUs = toUs(segment.end, offsetUs);
  const durationUs = Math.max(0, rawEndUs - rawStartUs);
  const lengths = parts.map((part) => Array.from(part).length);
  const totalChars = lengths.reduce((sum, length) => sum + length, 0);
  let consumed = 0;
  for (let index = 0; index < parts.length; index += 1) {
    const length = lengths[index] ?? 0;
    const startOffsetUs = Math.floor((durationUs * consumed) / totalChars);
    consumed += length;
    const endOffsetUs =
      index === parts.length - 1 ? durationUs : Math.floor((durationUs * consumed) / totalChars);
    append(parts[index] ?? '', rawStartUs + startOffsetUs, rawStartUs + endOffsetUs, null);
  }
}
