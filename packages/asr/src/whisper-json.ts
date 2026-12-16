import { AveError, newId } from '@ave/schema';
import { z } from 'zod';
import { parseTranscript, type Transcript } from './transcript.js';

const MESSAGE = 'Transcription failed (provider/local). Try another provider or model.';
const SPECIAL_TOKEN = /^\s*\[_[^\]]*\]\s*$/u;
const WHITESPACE_ONLY = /^\s*$/u;
const LEADING_WHITESPACE = /^\s/u;

const TokenSchema = z.object({
  text: z.string(),
  offsets: z.object({
    from: z.number().int().min(0),
    to: z.number().int().min(0),
  }),
  p: z.number().finite().min(0).max(1).optional(),
});

const WhisperJsonSchema = z.object({
  result: z.object({ language: z.string().optional() }).optional(),
  transcription: z.array(z.object({ tokens: z.array(TokenSchema) })),
});

type Token = z.infer<typeof TokenSchema>;

/** Metadata used to turn parsed whisper.cpp JSON into a validated {@link Transcript}. */
export interface ParseWhisperJsonOptions {
  /** Language from the request; `'auto'` requires `result.language` in the JSON. */
  requestedLanguage: string;
  /** Asset id recorded on the transcript. */
  assetId: string;
  /** Credential-free hash of the transcription parameters. */
  paramsHash: string;
  /** Provider id recorded as `Transcript.engine`; defaults to `'whisper.cpp'`. */
  engine?: string;
  /** Pre-allocated transcript id; defaults to a fresh `trn_` ULID. */
  transcriptId?: string;
}

interface DraftWord {
  text: string;
  startMs: number;
  endMs: number;
  probabilities: number[] | null;
}

function invalidWhisperJson(): AveError {
  return new AveError('E_ASR_FAILED', MESSAGE, { reason: 'invalid whisper json' });
}

/** Mean confidence, or `null` unless every constituent token carried `p`. */
function meanConfidence(probabilities: number[] | null): number | null {
  if (probabilities === null) return null;
  const mean = probabilities.reduce((sum, value) => sum + value, 0) / probabilities.length;
  if (!Number.isFinite(mean)) return null;
  return Math.min(1, Math.max(0, mean));
}

/**
 * Parse `whisper-cli -ojf` JSON into a validated transcript. Tokens are merged into
 * words per segment (reset at segment boundaries): whitespace-only and `[_*]` special
 * tokens are skipped, leading Unicode whitespace starts a new word, and suffix tokens
 * append verbatim without Unicode normalization. Zero-duration and out-of-order word
 * times are forward-clamped to non-negative safe-integer microseconds. Never includes
 * raw input, token text or paths in errors.
 */
export function parseWhisperJson(input: unknown, options: ParseWhisperJsonOptions): Transcript {
  const parsed = WhisperJsonSchema.safeParse(input);
  if (!parsed.success) throw invalidWhisperJson();

  const resultLanguage = parsed.data.result?.language;
  let language: string;
  if (typeof resultLanguage === 'string' && resultLanguage.trim() !== '') {
    language = resultLanguage;
  } else if (options.requestedLanguage !== 'auto') {
    language = options.requestedLanguage;
  } else {
    throw invalidWhisperJson();
  }

  const words: Transcript['words'] = [];
  let previousEndUs = 0;

  const finalize = (draft: DraftWord | null): void => {
    if (draft === null) return;
    const text = draft.text.trim();
    if (text === '') return;
    const rawStartUs = draft.startMs * 1000;
    const rawEndUs = draft.endMs * 1000;
    const startUs = Math.max(rawStartUs, previousEndUs);
    const endUs = Math.max(rawEndUs, startUs + 1);
    if (!Number.isSafeInteger(startUs) || !Number.isSafeInteger(endUs)) {
      throw invalidWhisperJson();
    }
    words.push({
      id: `w${String(words.length + 1).padStart(6, '0')}`,
      text,
      startUs,
      endUs,
      confidence: meanConfidence(draft.probabilities),
      speakerId: null,
    });
    previousEndUs = endUs;
  };

  const startWord = (token: Token, text: string): DraftWord => ({
    text,
    startMs: token.offsets.from,
    endMs: token.offsets.to,
    probabilities: token.p === undefined ? null : [token.p],
  });

  for (const segment of parsed.data.transcription) {
    let current: DraftWord | null = null;
    for (const token of segment.tokens) {
      if (WHITESPACE_ONLY.test(token.text) || SPECIAL_TOKEN.test(token.text)) continue;
      const startsWord = LEADING_WHITESPACE.test(token.text);
      const text = startsWord ? token.text.replace(/^\s+/u, '') : token.text;
      if (startsWord || current === null) {
        finalize(current);
        current = startWord(token, text);
        continue;
      }
      current.text += text;
      current.endMs = Math.max(current.endMs, token.offsets.to);
      if (current.probabilities !== null) {
        if (token.p === undefined) current.probabilities = null;
        else current.probabilities.push(token.p);
      }
    }
    finalize(current);
  }

  const transcript: Transcript = {
    id: options.transcriptId ?? newId('trn'),
    assetId: options.assetId,
    language,
    engine: options.engine ?? 'whisper.cpp',
    paramsHash: options.paramsHash,
    words,
    sentences: [],
  };
  return parseTranscript(transcript);
}
