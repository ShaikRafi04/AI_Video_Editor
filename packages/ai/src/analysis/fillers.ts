import { AveError } from '@ave/schema';
import enLexicon from '../lexicons/en.json' with { type: 'json' };
import hiLexicon from '../lexicons/hi.json' with { type: 'json' };
import { normalizeToken } from './text.js';
import { validateWords, type AnalysisWord } from './words.js';

const PAUSE_THRESHOLD_US = 150_000;
const HARD_BLOCKED_TOKENS = new Set(['like', 'so', 'actually']);
const CLAUSE_PUNCTUATION = new Set([
  ',',
  ';',
  ':',
  '.',
  '?',
  '!',
  '\u0964',
  '\u0965',
  '\u2026',
  '\u2014',
  '\u2013',
]);
const LEADING_QUOTES = new Set(['"', "'", '\u201C', '\u2018', '(', '[', '{', '\u00AB']);
const TRAILING_QUOTES = new Set(['"', "'", '\u201D', '\u2019', ')', ']', '}', '\u00BB']);

/** Filler removal strictness; `off` validates inputs and returns no matches. */
export type FillerLevel = 'off' | 'standard' | 'aggressive';

/** Bundled starter lexicon language. */
export type FillerLanguage = 'en' | 'hi';

/** Filler lexicon entries; entries may contain multiple words. */
export interface FillerLexicon {
  /** Tokens always included at `standard` and `aggressive` levels. */
  readonly standard: readonly string[];
  /** Additional tokens included only at `aggressive` level. */
  readonly aggressive: readonly string[];
  /**
   * Entries that require a pause-bounded boundary on both sides even when
   * clause punctuation is present. Matching entries must also appear in a
   * level's standard or aggressive list.
   */
  readonly pauseOnly?: readonly string[];
}

/** One detected filler span in transcript word indices. */
export interface FillerMatch {
  /** Inclusive zero-based index of the last word in the span. */
  endWord: number;
  /** Level whose lexicon supplied the winning entry. */
  level: 'standard' | 'aggressive';
  /** Inclusive zero-based index of the first word in the span. */
  startWord: number;
}

interface RawLexicon {
  readonly standard: readonly string[];
  readonly aggressive: readonly string[];
  readonly pauseOnly: readonly string[];
}

interface CompiledEntry {
  readonly tokens: readonly string[];
  readonly level: 'standard' | 'aggressive';
  readonly pauseOnly: boolean;
}

interface CompiledLexicon {
  readonly entries: readonly CompiledEntry[];
}

/**
 * Detect isolated filler words and phrases in transcript words.
 *
 * Arguments validate in order: `words` via `validateWords`, then `lexicon`
 * (`'en'`/`'hi'` bundled JSON or a custom object with dense string arrays),
 * then `level` (`'off' | 'standard' | 'aggressive'`). Invalid values throw
 * `AveError('E_INTERNAL', ...)` with fixed reasons and zero input leakage.
 * `'off'` and empty word lists return `[]` only after every argument validates.
 *
 * Matching is exact whole-word equality after `normalizeToken`; substrings
 * never match, and normalized single-word tokens `like`, `so`, and `actually`
 * are hard-blocked even in custom lexicons. Multi-word phrases require
 * consecutive normalized tokens with no internal clause/sentence punctuation
 * (ignoring outer quotes/brackets) and internal gaps under `150_000` µs.
 * Non-pause-only entries match when isolated by a `>= 150_000` µs pause or
 * transcript edge on either side, or by clause punctuation at an outer
 * boundary (quotes/brackets ignored). `pauseOnly` entries require a pause or
 * transcript edge on both sides and never match on clause punctuation alone.
 * `'aggressive'` checks `standard ∪ aggressive` with `'standard'` winning
 * duplicate entries. Left-to-right matching picks the longest isolated match
 * at each start index and emits non-overlapping `{ endWord, level, startWord }`
 * spans in ascending order without mutating inputs.
 *
 * @throws {AveError} `E_INTERNAL` reasons `invalid words`
 *   (`Invalid transcript words`), `invalid filler lexicon`
 *   (`Invalid filler lexicon`), or `invalid filler level`
 *   (`Invalid filler level`).
 */
export function detectFillers(
  words: readonly AnalysisWord[],
  lexicon: FillerLanguage | FillerLexicon,
  level: FillerLevel = 'standard',
): FillerMatch[] {
  validateWords(words);
  const compiled = compileLexicon(lexicon);
  const resolvedLevel = resolveLevel(level);
  if (resolvedLevel === 'off' || words.length === 0) return [];

  const normalizedWords = words.map((word) => normalizeToken(word.text));
  const activeEntries = compiled.entries.filter(
    (entry) => resolvedLevel === 'aggressive' || entry.level === 'standard',
  );
  const entriesByFirstToken = new Map<string, CompiledEntry[]>();
  for (const entry of activeEntries) {
    const firstToken = entry.tokens[0];
    if (firstToken === undefined) continue;
    const bucket = entriesByFirstToken.get(firstToken);
    if (bucket === undefined) entriesByFirstToken.set(firstToken, [entry]);
    else bucket.push(entry);
  }

  const matches: FillerMatch[] = [];
  let start = 0;
  while (start < words.length) {
    const startToken = normalizedWords[start];
    let bestLength = 0;
    let bestEnd = -1;
    let bestLevel: 'standard' | 'aggressive' = 'aggressive';
    if (startToken !== undefined) {
      const candidates = entriesByFirstToken.get(startToken);
      if (candidates !== undefined) {
        for (const entry of candidates) {
          const end = matchEntry(words, normalizedWords, start, entry);
          if (end === null) continue;
          const length = end - start + 1;
          if (
            length > bestLength ||
            (length === bestLength && entry.level === 'standard' && bestLevel === 'aggressive')
          ) {
            bestLength = length;
            bestEnd = end;
            bestLevel = entry.level;
          }
        }
      }
    }
    if (bestLength > 0) {
      matches.push({ endWord: bestEnd, level: bestLevel, startWord: start });
      start = bestEnd + 1;
    } else {
      start += 1;
    }
  }
  return matches;
}

function matchEntry(
  words: readonly AnalysisWord[],
  normalizedWords: readonly string[],
  start: number,
  entry: CompiledEntry,
): number | null {
  const end = start + entry.tokens.length - 1;
  if (end >= words.length) return null;
  for (let offset = 0; offset < entry.tokens.length; offset += 1) {
    if (normalizedWords[start + offset] !== entry.tokens[offset]) return null;
  }
  for (let boundary = start; boundary < end; boundary += 1) {
    const left = words[boundary];
    const right = words[boundary + 1];
    if (left === undefined || right === undefined) return null;
    if (right.startUs - left.endUs >= PAUSE_THRESHOLD_US) return null;
    if (hasTrailingClausePunctuation(left.text) || hasLeadingClausePunctuation(right.text)) {
      return null;
    }
  }
  if (!isIsolated(words, start, end, entry.pauseOnly)) return null;
  return end;
}

function isIsolated(
  words: readonly AnalysisWord[],
  start: number,
  end: number,
  pauseOnly: boolean,
): boolean {
  const first = words[start];
  const last = words[end];
  if (first === undefined || last === undefined) return false;
  const before = start > 0 ? words[start - 1] : undefined;
  const after = end < words.length - 1 ? words[end + 1] : undefined;
  const leftPause = before === undefined || first.startUs - before.endUs >= PAUSE_THRESHOLD_US;
  const rightPause = after === undefined || after.startUs - last.endUs >= PAUSE_THRESHOLD_US;
  if (pauseOnly) return leftPause && rightPause;
  if (leftPause || rightPause) return true;
  if (before !== undefined && hasTrailingClausePunctuation(before.text)) return true;
  if (hasLeadingClausePunctuation(first.text) || hasTrailingClausePunctuation(last.text)) {
    return true;
  }
  return after !== undefined && hasLeadingClausePunctuation(after.text);
}

function compileLexicon(lexicon: unknown): CompiledLexicon {
  const raw = readLexicon(lexicon);
  const pauseOnlyKeys = new Set<string>();
  for (const rawEntry of raw.pauseOnly) {
    pauseOnlyKeys.add(phraseKey(normalizeEntry(rawEntry)));
  }
  const entriesByKey = new Map<string, CompiledEntry>();
  addEntries(entriesByKey, raw.standard, 'standard', pauseOnlyKeys);
  addEntries(entriesByKey, raw.aggressive, 'aggressive', pauseOnlyKeys);
  return { entries: [...entriesByKey.values()] };
}

function readLexicon(lexicon: unknown): RawLexicon {
  let candidate: unknown = lexicon;
  if (typeof lexicon === 'string') {
    if (lexicon === 'en') candidate = enLexicon;
    else if (lexicon === 'hi') candidate = hiLexicon;
    else throw invalidLexicon();
  }
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
    throw invalidLexicon();
  }
  const record = candidate as { standard?: unknown; aggressive?: unknown; pauseOnly?: unknown };
  const standard = readStringArray(record.standard);
  const aggressive = readStringArray(record.aggressive);
  const pauseOnly = record.pauseOnly === undefined ? [] : readStringArray(record.pauseOnly);
  return { standard, aggressive, pauseOnly };
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) throw invalidLexicon();
  const entries: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!(index in value)) throw invalidLexicon();
    const entry: unknown = value[index];
    if (typeof entry !== 'string') throw invalidLexicon();
    entries.push(entry);
  }
  return entries;
}

function addEntries(
  entriesByKey: Map<string, CompiledEntry>,
  rawEntries: readonly string[],
  level: 'standard' | 'aggressive',
  pauseOnlyKeys: ReadonlySet<string>,
): void {
  for (const rawEntry of rawEntries) {
    const tokens = normalizeEntry(rawEntry);
    if (isHardBlocked(tokens)) continue;
    const key = phraseKey(tokens);
    if (entriesByKey.has(key)) continue;
    entriesByKey.set(key, { tokens, level, pauseOnly: pauseOnlyKeys.has(key) });
  }
}

function normalizeEntry(rawEntry: string): readonly string[] {
  const trimmed = rawEntry.trim();
  if (trimmed === '') throw invalidLexicon();
  const pieces = trimmed.split(/\s+/u);
  const tokens: string[] = [];
  for (const piece of pieces) {
    const token = normalizeToken(piece);
    if (token === '') throw invalidLexicon();
    tokens.push(token);
  }
  return tokens;
}

function phraseKey(tokens: readonly string[]): string {
  return tokens.join(' ');
}

function isHardBlocked(tokens: readonly string[]): boolean {
  const onlyToken = tokens.length === 1 ? tokens[0] : undefined;
  return onlyToken !== undefined && HARD_BLOCKED_TOKENS.has(onlyToken);
}

function hasLeadingClausePunctuation(raw: string): boolean {
  let index = 0;
  while (index < raw.length) {
    const char = raw[index];
    if (char === undefined) return false;
    if (isWhitespace(char) || LEADING_QUOTES.has(char)) {
      index += 1;
      continue;
    }
    return CLAUSE_PUNCTUATION.has(char);
  }
  return false;
}

function hasTrailingClausePunctuation(raw: string): boolean {
  let index = raw.length - 1;
  while (index >= 0) {
    const char = raw[index];
    if (char === undefined) return false;
    if (isWhitespace(char) || TRAILING_QUOTES.has(char)) {
      index -= 1;
      continue;
    }
    return CLAUSE_PUNCTUATION.has(char);
  }
  return false;
}

function isWhitespace(char: string): boolean {
  return char.trim() === '';
}

function resolveLevel(level: unknown): FillerLevel {
  if (level !== 'off' && level !== 'standard' && level !== 'aggressive') throw invalidLevel();
  return level;
}

function invalidLexicon(): AveError {
  return new AveError('E_INTERNAL', 'Invalid filler lexicon', {
    reason: 'invalid filler lexicon',
  });
}

function invalidLevel(): AveError {
  return new AveError('E_INTERNAL', 'Invalid filler level', { reason: 'invalid filler level' });
}
