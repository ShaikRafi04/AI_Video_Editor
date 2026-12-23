import { AveError } from '@ave/schema';
import { validateWords } from '../analysis/index.js';
import type { ContextWord } from './types.js';

/**
 * Return a copy of a transcript with display-text overrides applied per word.
 *
 * Overrides are keyed by `word.id`; unmatched keys are ignored. Word timing,
 * confidence, speaker, sentence spans and all other transcript fields are
 * preserved, and neither the transcript nor its `words` array is mutated.
 * Every returned word is a fresh object and every returned transcript is a
 * fresh object.
 *
 * @throws {AveError} `E_INTERNAL` with reason `invalid transcript` or
 *   `invalid transcript overrides`, plus `invalid words` from word validation.
 *   Messages never echo transcript text, override text or field values.
 */
export function applyOverrides<T extends { readonly words: readonly ContextWord[] }>(
  transcript: T,
  overrides: Readonly<Record<string, string>> = {},
): T {
  validateTranscript(transcript);
  validateOverrides(overrides);

  const overrideMap = new Map<string, string>();
  for (const [wordId, text] of Object.entries(overrides)) {
    overrideMap.set(wordId, text);
  }

  const words = transcript.words.map((word) => {
    const override = overrideMap.get(word.id);
    const text = override === undefined ? word.text : override;
    return { ...word, text };
  });

  return { ...transcript, words } as unknown as T;
}

function validateTranscript(transcript: unknown): void {
  if (typeof transcript !== 'object' || transcript === null || Array.isArray(transcript)) {
    throw invalidTranscript();
  }
  const record = transcript as { words?: unknown };
  const rawWords: unknown = record.words;
  if (!Array.isArray(rawWords)) throw invalidTranscript();
  validateWords(rawWords);
  const denseWords: readonly unknown[] = rawWords;
  for (let index = 0; index < denseWords.length; index += 1) {
    const candidate = denseWords[index] as { id?: unknown };
    if (typeof candidate.id !== 'string' || candidate.id.length === 0) {
      throw invalidTranscript();
    }
  }
}

function validateOverrides(overrides: unknown): void {
  if (typeof overrides !== 'object' || overrides === null || Array.isArray(overrides)) {
    throw invalidOverrides();
  }
  const record = overrides as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (typeof record[key] !== 'string') throw invalidOverrides();
  }
}

function invalidTranscript(): AveError {
  return new AveError('E_INTERNAL', 'Invalid transcript', { reason: 'invalid transcript' });
}

function invalidOverrides(): AveError {
  return new AveError('E_INTERNAL', 'Invalid transcript overrides', {
    reason: 'invalid transcript overrides',
  });
}
