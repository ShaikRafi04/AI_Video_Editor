import { AveError, type Micros } from '@ave/schema';

/** Minimal word shape accepted by deterministic transcript analysis. */
export interface AnalysisWord {
  /** Word text as produced by ASR. */
  readonly text: string;
  /** Word start, in integer microseconds. */
  readonly startUs: Micros;
  /** Word end, in integer microseconds; always greater than `startUs`. */
  readonly endUs: Micros;
}

/**
 * Validate a word list for deterministic transcript analysis.
 *
 * Requires a dense array of non-null, non-array objects with non-blank text,
 * non-negative safe-integer bounds where `endUs > startUs`, and monotonically
 * non-overlapping words (`words[i].startUs >= words[i - 1].endUs`). Extra
 * properties are ignored so `TranscriptWord` is accepted directly. An empty
 * array is valid.
 *
 * @throws {AveError} `E_INTERNAL` with reason `invalid words` when invalid;
 *   messages never echo input text, values, indices or paths.
 */
export function validateWords(words: unknown): asserts words is readonly AnalysisWord[] {
  if (!Array.isArray(words)) throw invalidWords();
  let previousEnd = 0;
  for (let index = 0; index < words.length; index += 1) {
    if (!(index in words)) throw invalidWords();
    const word: unknown = words[index];
    if (typeof word !== 'object' || word === null || Array.isArray(word)) throw invalidWords();
    const candidate = word as { text?: unknown; startUs?: unknown; endUs?: unknown };
    const { text, startUs, endUs } = candidate;
    if (typeof text !== 'string' || !/\S/u.test(text)) throw invalidWords();
    if (
      typeof startUs !== 'number' ||
      !Number.isSafeInteger(startUs) ||
      startUs < 0 ||
      typeof endUs !== 'number' ||
      !Number.isSafeInteger(endUs) ||
      endUs <= startUs
    ) {
      throw invalidWords();
    }
    if (index > 0 && startUs < previousEnd) throw invalidWords();
    previousEnd = endUs;
  }
}

function invalidWords(): AveError {
  return new AveError('E_INTERNAL', 'Invalid transcript words', { reason: 'invalid words' });
}
