import { AveError } from '@ave/schema';
import { hasSentenceTerminalPunctuation } from './text.js';
import { validateWords, type AnalysisWord } from './words.js';

const DEFAULT_PAUSE_MS = 700;
const DEFAULT_MAX_WORDS = 30;
const MAX_SENTENCES = 99_999;

/** One sentence's inclusive word-index span in a transcript. */
export interface SentenceSpan {
  /** Zero-based inclusive index of the first word. */
  firstWord: number;
  /** Stable sentence ID, `s001` through `s99999`. */
  id: string;
  /** Zero-based inclusive index of the last word. */
  lastWord: number;
}

/** Options for {@link segmentSentences}. */
export interface SegmentSentencesOptions {
  /** Pause threshold in milliseconds; a gap strictly above it splits. Defaults to 700 ms. */
  pauseMs?: number;
  /** Maximum words per sentence. Defaults to 30. */
  maxWords?: number;
}

interface ResolvedOptions {
  pauseUs: number;
  maxWords: number;
}

/**
 * Split transcript words into contiguous, stable sentence spans.
 *
 * A boundary is emitted after word `i` when the word ends with sentence-final
 * punctuation (`. ? ! । ॥`, ignoring trailing closers), when the pause before
 * word `i + 1` is strictly greater than `pauseMs * 1000` microseconds, or when
 * the current sentence has reached `maxWords`. Rules are additive, so
 * unpunctuated or lowercase ASR output is segmented by pauses and word counts
 * while punctuated output still respects the caps. Decisions use only integer
 * microsecond gaps and never individual word durations, tolerating 1 µs clamped
 * word bounds. The result is a pure, non-mutating partition of every word with
 * IDs `s001`, `s002`, …, `s99999`; a 100,000th sentence throws.
 *
 * @throws {AveError} `E_INTERNAL` reasons `invalid words`
 *   (`Invalid transcript words`), `invalid sentence options`
 *   (`Invalid sentence options`) or `too many sentences` (`Too many sentences`),
 *   never echoing input values.
 */
export function segmentSentences(
  words: readonly AnalysisWord[],
  options?: SegmentSentencesOptions,
): SentenceSpan[] {
  validateWords(words);
  const { pauseUs, maxWords } = resolveOptions(options);
  if (words.length === 0) return [];
  const lastIndex = words.length - 1;
  const sentences: SentenceSpan[] = [];
  let firstWord = 0;
  for (const [index, word] of words.entries()) {
    let boundary = index === lastIndex;
    if (!boundary) {
      if (hasSentenceTerminalPunctuation(word.text)) {
        boundary = true;
      } else {
        const next = words[index + 1];
        if (next === undefined) {
          throw new AveError('E_INTERNAL', 'Invalid transcript words', { reason: 'invalid words' });
        }
        if (next.startUs - word.endUs > pauseUs) boundary = true;
        else if (index - firstWord + 1 >= maxWords) boundary = true;
      }
    }
    if (boundary) {
      sentences.push({ firstWord, id: sentenceId(sentences.length + 1), lastWord: index });
      firstWord = index + 1;
    }
  }
  return sentences;
}

function resolveOptions(options: unknown): ResolvedOptions {
  if (options === undefined) {
    return { pauseUs: DEFAULT_PAUSE_MS * 1000, maxWords: DEFAULT_MAX_WORDS };
  }
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw invalidOptions();
  }
  const candidate = options as { pauseMs?: unknown; maxWords?: unknown };
  const rawPauseMs = candidate.pauseMs;
  let pauseMs = DEFAULT_PAUSE_MS;
  if (rawPauseMs !== undefined) {
    if (typeof rawPauseMs !== 'number' || !Number.isSafeInteger(rawPauseMs) || rawPauseMs < 0) {
      throw invalidOptions();
    }
    pauseMs = rawPauseMs;
  }
  const rawMaxWords = candidate.maxWords;
  let maxWords = DEFAULT_MAX_WORDS;
  if (rawMaxWords !== undefined) {
    if (typeof rawMaxWords !== 'number' || !Number.isSafeInteger(rawMaxWords) || rawMaxWords < 1) {
      throw invalidOptions();
    }
    maxWords = rawMaxWords;
  }
  return { pauseUs: pauseMs * 1000, maxWords };
}

function sentenceId(sequence: number): string {
  if (sequence > MAX_SENTENCES) {
    throw new AveError('E_INTERNAL', 'Too many sentences', { reason: 'too many sentences' });
  }
  return `s${String(sequence).padStart(3, '0')}`;
}

function invalidOptions(): AveError {
  return new AveError('E_INTERNAL', 'Invalid sentence options', {
    reason: 'invalid sentence options',
  });
}
