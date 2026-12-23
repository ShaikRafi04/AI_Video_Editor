import { AveError, type Micros } from '@ave/schema';
import { segmentSentences, type SentenceSpan } from '../analysis/index.js';
import { applyOverrides } from './overrides.js';
import { estimateTokens } from './tokens.js';
import type {
  ContextAnalysis,
  ContextSilenceRange,
  ContextTranscript,
  ContextWord,
  SegmentTable,
  SegmentTableRow,
} from './types.js';

const COLUMN_SEPARATOR = '  ';
const MIN_PAUSE_FLAG_US = 500_000;
const SECONDS_PER_MINUTE = 60;

interface WordRange {
  readonly startWord: number;
  readonly endWord: number;
}

interface ParsedAnalysis {
  readonly sentences: readonly SentenceSpan[] | null;
  readonly fillers: readonly WordRange[];
  readonly stutters: readonly WordRange[];
  readonly silences: readonly ContextSilenceRange[];
}

/** Computed column widths for deterministic table alignment. */
export interface ColumnWidths {
  readonly id: number;
  readonly time: number;
  readonly text: number;
}

/**
 * Build the compact PRD §9.4 sentence table for LLM context.
 *
 * Applies display overrides first, then uses `analysis.sentences` when it is
 * non-empty, otherwise `transcript.sentences`, and finally falls back to
 * deriving sentences with `segmentSentences`. Each row contains a stable
 * sentence ID, floored `MM:SS` start time, whitespace-normalized display text
 * and deterministic flags (`fillers=N`, `stutters=N`, `pause_before=X.Xs`
 * when the preceding word gap or silence is at least 0.5 s).
 *
 * @throws {AveError} `E_INTERNAL` with fixed reasons `invalid transcript`,
 *   `invalid analysis` or `invalid transcript overrides`; messages never echo
 *   transcript text or input values.
 */
export function buildSegmentTable(
  transcript: ContextTranscript,
  overrides: Readonly<Record<string, string>> = {},
  analysis?: ContextAnalysis,
): SegmentTable {
  const overridden = applyOverrides(transcript, overrides);
  const words = overridden.words;
  const parsed = parseAnalysis(analysis, words.length);
  const sentences = resolveSentences(overridden, parsed.sentences, words);

  const rows: SegmentTableRow[] = sentences.map((span, index) => {
    const firstWord = words[span.firstWord];
    if (firstWord === undefined) throw invalidTranscript();
    const flags: string[] = [];
    const fillerCount = countMatchesInSpan(parsed.fillers, span);
    if (fillerCount > 0) flags.push(`fillers=${fillerCount}`);
    const stutterCount = countMatchesInSpan(parsed.stutters, span);
    if (stutterCount > 0) flags.push(`stutters=${stutterCount}`);
    const pauseBeforeUs = precedingPauseUs(sentences, index, words, parsed.silences);
    if (pauseBeforeUs >= MIN_PAUSE_FLAG_US) {
      flags.push(`pause_before=${formatPauseSeconds(pauseBeforeUs)}s`);
    }
    return {
      id: span.id,
      time: formatTime(firstWord.startUs),
      text: sentenceText(words, span),
      flags: flags.join(' '),
    };
  });

  const widths = computeColumnWidths(rows);
  const header = formatHeader(widths);
  const lines = rows.map((row) => formatRowLine(row, widths));
  const text = lines.length === 0 ? header : `${header}\n${lines.join('\n')}`;
  return {
    header,
    rows,
    text,
    sentenceCount: rows.length,
    estimatedTokens: estimateTokens(text),
  };
}

/** Compute column widths from all rows and the column labels. */
export function computeColumnWidths(rows: readonly SegmentTableRow[]): ColumnWidths {
  let id = 'ID'.length;
  let time = 'TIME'.length;
  let text = 'TEXT'.length;
  for (const row of rows) {
    id = Math.max(id, row.id.length);
    time = Math.max(time, row.time.length);
    text = Math.max(text, row.text.length);
  }
  return { id, time, text };
}

/** Format the table header line for the supplied column widths. */
export function formatHeader(widths: ColumnWidths): string {
  return [
    'ID'.padEnd(widths.id),
    'TIME'.padEnd(widths.time),
    'TEXT'.padEnd(widths.text),
    'FLAGS',
  ].join(COLUMN_SEPARATOR);
}

/** Format one row line with aligned columns and no trailing padding. */
export function formatRowLine(row: SegmentTableRow, widths: ColumnWidths): string {
  const prefix = [
    row.id.padEnd(widths.id),
    row.time.padEnd(widths.time),
    row.text.padEnd(widths.text),
  ].join(COLUMN_SEPARATOR);
  return row.flags.length === 0 ? prefix.trimEnd() : `${prefix}${COLUMN_SEPARATOR}${row.flags}`;
}

function resolveSentences(
  transcript: ContextTranscript,
  analysisSentences: readonly SentenceSpan[] | null,
  words: readonly ContextWord[],
): readonly SentenceSpan[] {
  if (analysisSentences !== null && analysisSentences.length > 0) return analysisSentences;
  const rawSentences: unknown = transcript.sentences;
  if (rawSentences !== undefined) {
    if (!isDenseArray(rawSentences)) throw invalidTranscript();
    if (rawSentences.length > 0) {
      return validateSentenceSpans(rawSentences, words.length, invalidTranscript);
    }
  }
  return segmentSentences(words);
}

function parseAnalysis(analysis: unknown, wordCount: number): ParsedAnalysis {
  if (analysis === undefined) {
    return { sentences: null, fillers: [], stutters: [], silences: [] };
  }
  const record = asRecord(analysis);
  if (record === null) throw invalidAnalysis();
  let sentences: readonly SentenceSpan[] | null = null;
  if (record.sentences !== undefined) {
    sentences = validateSentenceSpans(record.sentences, wordCount, invalidAnalysis);
  }
  const fillers = validateWordRanges(record.fillers, invalidAnalysis);
  const stutters = validateWordRanges(record.stutters, invalidAnalysis);
  const silences = validateSilences(record.silences, invalidAnalysis);
  if (record.durationUs !== undefined) {
    if (
      typeof record.durationUs !== 'number' ||
      !Number.isSafeInteger(record.durationUs) ||
      record.durationUs < 0
    ) {
      throw invalidAnalysis();
    }
  }
  return { sentences, fillers, stutters, silences };
}

function validateSentenceSpans(
  value: unknown,
  wordCount: number,
  error: () => AveError,
): SentenceSpan[] {
  if (!isDenseArray(value)) throw error();
  const spans: SentenceSpan[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (record === null) throw error();
    const { id, firstWord, lastWord } = record;
    if (typeof id !== 'string' || id.length === 0) throw error();
    if (typeof firstWord !== 'number' || !Number.isSafeInteger(firstWord) || firstWord < 0) {
      throw error();
    }
    if (
      typeof lastWord !== 'number' ||
      !Number.isSafeInteger(lastWord) ||
      lastWord < firstWord ||
      lastWord >= wordCount
    ) {
      throw error();
    }
    spans.push({ firstWord, id, lastWord });
  }
  return spans;
}

function validateWordRanges(value: unknown, error: () => AveError): WordRange[] {
  if (value === undefined) return [];
  if (!isDenseArray(value)) throw error();
  const matches: WordRange[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (record === null) throw error();
    const { startWord, endWord } = record;
    if (typeof startWord !== 'number' || !Number.isSafeInteger(startWord) || startWord < 0) {
      throw error();
    }
    if (typeof endWord !== 'number' || !Number.isSafeInteger(endWord) || endWord < startWord) {
      throw error();
    }
    matches.push({ startWord, endWord });
  }
  return matches;
}

function validateSilences(value: unknown, error: () => AveError): ContextSilenceRange[] {
  if (value === undefined) return [];
  if (!isDenseArray(value)) throw error();
  const silences: ContextSilenceRange[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (record === null) throw error();
    const { startUs, endUs } = record;
    if (typeof startUs !== 'number' || !Number.isSafeInteger(startUs) || startUs < 0) {
      throw error();
    }
    if (typeof endUs !== 'number' || !Number.isSafeInteger(endUs) || endUs <= startUs) {
      throw error();
    }
    silences.push({ startUs, endUs });
  }
  return silences;
}

function countMatchesInSpan(matches: readonly WordRange[], span: SentenceSpan): number {
  let count = 0;
  for (const match of matches) {
    if (match.startWord >= span.firstWord && match.startWord <= span.lastWord) count += 1;
  }
  return count;
}

function precedingPauseUs(
  sentences: readonly SentenceSpan[],
  index: number,
  words: readonly ContextWord[],
  silences: readonly ContextSilenceRange[],
): Micros {
  if (index === 0) return 0;
  const current = sentences[index];
  const previous = sentences[index - 1];
  if (current === undefined || previous === undefined) throw invalidAnalysis();
  const currentWord = words[current.firstWord];
  const previousWord = words[previous.lastWord];
  if (currentWord === undefined || previousWord === undefined) throw invalidTranscript();
  const gapUs = Math.max(0, currentWord.startUs - previousWord.endUs);
  let silenceUs = 0;
  for (const silence of silences) {
    if (silence.endUs > previousWord.endUs && silence.endUs <= currentWord.startUs) {
      const durationUs = silence.endUs - silence.startUs;
      if (durationUs > silenceUs) silenceUs = durationUs;
    }
  }
  return Math.max(gapUs, silenceUs);
}

function sentenceText(words: readonly ContextWord[], span: SentenceSpan): string {
  const parts: string[] = [];
  for (let index = span.firstWord; index <= span.lastWord; index += 1) {
    const word = words[index];
    if (word === undefined) throw invalidTranscript();
    const cleaned = word.text.replace(/\s+/gu, ' ').trim();
    if (cleaned.length > 0) parts.push(cleaned);
  }
  return parts.join(' ');
}

function formatTime(startUs: Micros): string {
  const totalSeconds = Math.floor(startUs / 1_000_000);
  const minutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE);
  const seconds = totalSeconds % SECONDS_PER_MINUTE;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function formatPauseSeconds(pauseUs: Micros): string {
  const tenths = Math.round(pauseUs / 100_000);
  return `${Math.floor(tenths / 10)}.${tenths % 10}`;
}

function isDenseArray(value: unknown): value is readonly unknown[] {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!(index in value)) return false;
  }
  return true;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function invalidAnalysis(): AveError {
  return new AveError('E_INTERNAL', 'Invalid context analysis', { reason: 'invalid analysis' });
}

function invalidTranscript(): AveError {
  return new AveError('E_INTERNAL', 'Invalid transcript', { reason: 'invalid transcript' });
}
