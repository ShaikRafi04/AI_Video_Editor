import { AveError } from '@ave/schema';
import enLexicon from '../lexicons/en.json' with { type: 'json' };
import hiLexicon from '../lexicons/hi.json' with { type: 'json' };
import { hasSentenceTerminalPunctuation, normalizeToken } from './text.js';
import { validateWords, type AnalysisWord } from './words.js';

const DEFAULT_MAX_GAP_MS = 400;
const DEFAULT_MAX_PHRASE_WORDS = 3;
const MIN_MAX_PHRASE_WORDS = 1;
const MAX_MAX_PHRASE_WORDS = 5;
const US_PER_MS = 1000;
const PROTECTED_TOKENS: ReadonlySet<string> = new Set(
  [...enLexicon.stutterProtect, ...hiLexicon.stutterProtect].map((token) => normalizeToken(token)),
);

/** Inclusive zero-based span of earlier repeat words to remove for a stutter. */
export interface StutterMatch {
  /** Inclusive zero-based index of the last earlier repeat to remove. */
  endWord: number;
  /** Inclusive zero-based index of the first word in the repeated run. */
  startWord: number;
}

/** Options for {@link detectStutters}. */
export interface DetectStuttersOptions {
  /** Maximum linking gap in milliseconds; gaps strictly under it count. Defaults to 400. */
  maxGapMs?: number;
  /** Maximum phrase length in words, from `1` to `5`; `1` disables phrases. Defaults to 3. */
  maxPhraseWords?: number;
}

interface ResolvedStutterOptions {
  readonly maxGapUs: number;
  readonly maxPhraseWords: number;
}

/**
 * Detect repeated consecutive words or phrase restarts in transcript words.
 *
 * Validates `words` via `validateWords` and then `options`. When supplied,
 * `options` must be a non-null non-array object, `maxGapMs` a safe integer
 * `>= 1`, and `maxPhraseWords` a safe integer in `1..5`; invalid options throw
 * `AveError('E_INTERNAL', 'Invalid stutter options', { reason: 'invalid stutter options' })`
 * without echoing inputs. Empty words return `[]` only after options validate.
 *
 * Tokens are compared after `normalizeToken`; empty normalized tokens never
 * match. Every adjacent pair inside and between repeated copies must have a
 * gap strictly below `maxGapMs * 1000` microseconds. Sentence-final punctuation
 * on the last word of a copy blocks linking to the next copy, and sentence-final
 * punctuation inside a unit invalidates it; internal clause commas are allowed.
 * Bundled English and Hindi `stutterProtect` entries block single-word
 * candidates only, and a multi-word unit made entirely of one repeated
 * protected token is skipped so protection cannot be bypassed. Greedy
 * left-to-right scanning picks the candidate removing the most words, breaking
 * ties by longest unit, emits non-overlapping ascending
 * `{ endWord, startWord }` spans covering the earlier repeats, and advances
 * past the whole run. Inputs are never mutated and output is deterministic.
 *
 * @throws {AveError} `E_INTERNAL` reasons `invalid words`
 *   (`Invalid transcript words`) or `invalid stutter options`
 *   (`Invalid stutter options`).
 */
export function detectStutters(
  words: readonly AnalysisWord[],
  options?: DetectStuttersOptions,
): StutterMatch[] {
  validateWords(words);
  const { maxGapUs, maxPhraseWords } = resolveOptions(options);
  if (words.length === 0) return [];

  const normalized = words.map((word) => normalizeToken(word.text));
  const terminals = words.map((word) => hasSentenceTerminalPunctuation(word.text));
  const linked: boolean[] = [];
  for (let index = 0; index < words.length - 1; index += 1) {
    const left = words[index];
    const right = words[index + 1];
    linked.push(left !== undefined && right !== undefined && right.startUs - left.endUs < maxGapUs);
  }

  const matches: StutterMatch[] = [];
  let start = 0;
  while (start < words.length) {
    const maxLength = Math.min(maxPhraseWords, Math.floor((words.length - start) / 2));
    let bestRemoved = 0;
    let bestLength = 0;
    let bestCopies = 0;

    for (let length = 1; length <= maxLength; length += 1) {
      if (!isValidUnit(normalized, linked, terminals, start, length)) continue;
      if (isProtectedUnit(normalized, start, length)) continue;
      const copies = countCopies(normalized, linked, terminals, start, length);
      if (copies < 2) continue;
      const removed = (copies - 1) * length;
      if (removed > bestRemoved || (removed === bestRemoved && length > bestLength)) {
        bestRemoved = removed;
        bestLength = length;
        bestCopies = copies;
      }
    }

    if (bestRemoved > 0) {
      matches.push({
        endWord: start + (bestCopies - 1) * bestLength - 1,
        startWord: start,
      });
      start += bestCopies * bestLength;
    } else {
      start += 1;
    }
  }
  return matches;
}

function isValidUnit(
  normalized: readonly string[],
  linked: readonly boolean[],
  terminals: readonly boolean[],
  start: number,
  length: number,
): boolean {
  if (start < 0 || length < 1 || start + length > normalized.length) return false;
  for (let offset = 0; offset < length; offset += 1) {
    const token = normalized[start + offset];
    if (token === undefined || token === '') return false;
  }
  for (let offset = 0; offset < length - 1; offset += 1) {
    const boundary = start + offset;
    if (linked[boundary] !== true || terminals[boundary] !== false) return false;
  }
  return true;
}

function isProtectedUnit(normalized: readonly string[], start: number, length: number): boolean {
  const first = normalized[start];
  if (first === undefined || first === '' || !PROTECTED_TOKENS.has(first)) return false;
  if (length === 1) return true;
  for (let offset = 1; offset < length; offset += 1) {
    if (normalized[start + offset] !== first) return false;
  }
  return true;
}

function countCopies(
  normalized: readonly string[],
  linked: readonly boolean[],
  terminals: readonly boolean[],
  start: number,
  length: number,
): number {
  let copies = 1;
  while (start + copies * length + length <= normalized.length) {
    const nextStart = start + copies * length;
    const boundary = nextStart - 1;
    if (linked[boundary] !== true || terminals[boundary] !== false) break;
    if (!isValidUnit(normalized, linked, terminals, nextStart, length)) break;
    let same = true;
    for (let offset = 0; offset < length; offset += 1) {
      if (normalized[nextStart + offset] !== normalized[start + offset]) {
        same = false;
        break;
      }
    }
    if (!same) break;
    copies += 1;
  }
  return copies;
}

function resolveOptions(options: unknown): ResolvedStutterOptions {
  if (options === undefined) {
    return {
      maxGapUs: DEFAULT_MAX_GAP_MS * US_PER_MS,
      maxPhraseWords: DEFAULT_MAX_PHRASE_WORDS,
    };
  }
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw invalidOptions();
  }
  const candidate = options as { maxGapMs?: unknown; maxPhraseWords?: unknown };
  const rawMaxGapMs = candidate.maxGapMs;
  const maxGapMs = rawMaxGapMs === undefined ? DEFAULT_MAX_GAP_MS : rawMaxGapMs;
  if (typeof maxGapMs !== 'number' || !Number.isSafeInteger(maxGapMs) || maxGapMs < 1) {
    throw invalidOptions();
  }
  const rawMaxPhraseWords = candidate.maxPhraseWords;
  const maxPhraseWords =
    rawMaxPhraseWords === undefined ? DEFAULT_MAX_PHRASE_WORDS : rawMaxPhraseWords;
  if (
    typeof maxPhraseWords !== 'number' ||
    !Number.isSafeInteger(maxPhraseWords) ||
    maxPhraseWords < MIN_MAX_PHRASE_WORDS ||
    maxPhraseWords > MAX_MAX_PHRASE_WORDS
  ) {
    throw invalidOptions();
  }
  return { maxGapUs: maxGapMs * US_PER_MS, maxPhraseWords };
}

function invalidOptions(): AveError {
  return new AveError('E_INTERNAL', 'Invalid stutter options', {
    reason: 'invalid stutter options',
  });
}
