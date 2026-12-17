import { normalizeTextForComparison, type S1Word } from './s1-metrics.ts';

/** Default PRNG seed for deterministic timing word sampling. */
export const DEFAULT_TIMING_SEED = 20261217;

/** Default number of timing-check samples per clip. */
export const DEFAULT_TIMING_SAMPLE_SIZE = 20;

/** Exact `timing-check.csv` column order. */
export const TIMING_CSV_COLUMNS = [
  'clip_id',
  'sample_index',
  'word_text',
  'anchor_start_sec',
  'true_start_sec',
] as const;

/** One row of `timing-check.csv`; `trueStartSec` is null until the human fills it in. */
export interface TimingSampleRow {
  clipId: string;
  sampleIndex: number;
  wordText: string;
  anchorStartSec: number;
  trueStartSec: number | null;
}

/** Input to {@link sampleTimingWords}. */
export interface SampleTimingWordsInput {
  clipId: string;
  words: readonly S1Word[];
  sampleSize?: number;
  seed?: number;
}

/** One clip supplied to {@link sampleTimingRows}. */
export interface TimingClipInput {
  clipId: string;
  words: readonly S1Word[];
}

/** Options for {@link sampleTimingRows}. */
export interface SampleTimingRowsOptions {
  sampleSize?: number;
  seed?: number;
}

/** Transcript fields required by {@link evaluateTimingErrors}. */
export interface TimingTranscript {
  readonly words: readonly S1Word[];
}

/** Nested clip id -> engine id -> transcript map used by timing evaluation. */
export type TranscriptsByClipAndEngine = Readonly<
  Record<string, Readonly<Record<string, TimingTranscript>>>
>;

/** Per-row timing evaluation result; transcript word text is never retained. */
export interface TimingRowResult {
  clipId: string;
  sampleIndex: number;
  engine: string;
  trueStartSec: number;
  matched: boolean;
  matchedStartSec: number | null;
  absErrorMs: number | null;
}

/** Aggregated timing error statistics in milliseconds. */
export interface TimingErrorSummary {
  evaluatedCount: number;
  matchedCount: number;
  unmatchedCount: number;
  meanAbsErrorMs: number | null;
  p90AbsErrorMs: number | null;
  maxAbsErrorMs: number | null;
}

/** Aggregated timing statistics for one clip x engine run. */
export interface TimingClipEngineSummary extends TimingErrorSummary {
  clipId: string;
  engine: string;
}

/** Aggregated timing statistics for one engine across clips. */
export interface TimingEngineSummary extends TimingErrorSummary {
  engine: string;
}

/** Input to {@link evaluateTimingErrors}. */
export interface EvaluateTimingErrorsInput {
  rows: readonly TimingSampleRow[];
  transcriptsByClipAndEngine: TranscriptsByClipAndEngine;
  matchWindowSec?: number;
}

/** Result of {@link evaluateTimingErrors}. */
export interface TimingErrorReport {
  matchWindowSec: number;
  rows: TimingRowResult[];
  byClipAndEngine: TimingClipEngineSummary[];
  byEngine: TimingEngineSummary[];
}

const DECIMAL_PATTERN = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
const INTEGER_PATTERN = /^\d+$/;

/** Mulberry32: small, deterministic, and identical across platforms. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function assertSeed(seed: number): void {
  if (!Number.isSafeInteger(seed) || seed < 0) {
    throw new Error('seed must be a non-negative safe integer');
  }
}

function assertSampleSize(sampleSize: number): void {
  if (!Number.isSafeInteger(sampleSize) || sampleSize < 1) {
    throw new Error('sampleSize must be a positive safe integer');
  }
}

function assertClipId(clipId: string): void {
  if (typeof clipId !== 'string' || clipId.trim().length === 0) {
    throw new Error('clipId must be a non-empty string');
  }
}

/**
 * Sample up to `sampleSize` words from one clip without replacement using a seeded Mulberry32 PRNG.
 * Selected words are sorted chronologically by `startUs`; `sampleIndex` is 0-based after sorting.
 */
export function sampleTimingWords(input: SampleTimingWordsInput): TimingSampleRow[] {
  assertClipId(input.clipId);
  const seed = input.seed ?? DEFAULT_TIMING_SEED;
  const sampleSize = input.sampleSize ?? DEFAULT_TIMING_SAMPLE_SIZE;
  assertSeed(seed);
  assertSampleSize(sampleSize);
  if (input.words.length === 0) return [];

  const random = mulberry32(seed);
  const indices = input.words.map((_, index) => index);
  const selectedCount = Math.min(sampleSize, indices.length);
  for (let index = 0; index < selectedCount; index += 1) {
    const swapIndex = index + Math.floor(random() * (indices.length - index));
    const current = indices[index]!;
    indices[index] = indices[swapIndex]!;
    indices[swapIndex] = current;
  }

  const selected = indices.slice(0, selectedCount).sort((left, right) => {
    const startDifference = input.words[left]!.startUs - input.words[right]!.startUs;
    return startDifference === 0 ? left - right : startDifference;
  });

  return selected.map((wordIndex, sampleIndex) => {
    const word = input.words[wordIndex]!;
    return {
      clipId: input.clipId,
      sampleIndex,
      wordText: word.text,
      anchorStartSec: word.startUs / 1_000_000,
      trueStartSec: null,
    };
  });
}

/**
 * Sample timing rows for multiple clips, preserving clip order and resetting `sampleIndex` per clip.
 */
export function sampleTimingRows(
  clips: readonly TimingClipInput[],
  options: SampleTimingRowsOptions = {},
): TimingSampleRow[] {
  const sampleSize = options.sampleSize ?? DEFAULT_TIMING_SAMPLE_SIZE;
  const seed = options.seed ?? DEFAULT_TIMING_SEED;
  return clips.flatMap((clip) =>
    sampleTimingWords({ clipId: clip.clipId, words: clip.words, sampleSize, seed }),
  );
}

function escapeCsvField(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function formatCsvNumber(value: number): string {
  return Object.is(value, -0) ? '0' : String(value);
}

function assertSerializableRow(row: TimingSampleRow): void {
  assertClipId(row.clipId);
  if (row.wordText.trim().length === 0) {
    throw new Error('wordText must be a non-empty string');
  }
  if (!Number.isSafeInteger(row.sampleIndex) || row.sampleIndex < 0) {
    throw new Error('sampleIndex must be a non-negative safe integer');
  }
  if (!Number.isFinite(row.anchorStartSec) || row.anchorStartSec < 0) {
    throw new Error('anchorStartSec must be a non-negative finite number');
  }
  if (row.trueStartSec !== null && (!Number.isFinite(row.trueStartSec) || row.trueStartSec < 0)) {
    throw new Error('trueStartSec must be null or a non-negative finite number');
  }
}

/** Serialize timing rows as strict RFC-4180 CSV with CRLF records and a trailing CRLF. */
export function serializeTimingCsv(rows: readonly TimingSampleRow[]): string {
  const records: string[] = [TIMING_CSV_COLUMNS.join(',')];
  for (const row of rows) {
    assertSerializableRow(row);
    records.push(
      [
        escapeCsvField(row.clipId),
        String(row.sampleIndex),
        escapeCsvField(row.wordText),
        formatCsvNumber(row.anchorStartSec),
        row.trueStartSec === null ? '' : formatCsvNumber(row.trueStartSec),
      ].join(','),
    );
  }
  return `${records.join('\r\n')}\r\n`;
}

function parseCsvRecords(csv: string): string[][] {
  const records: string[][] = [];
  let index = 0;

  while (index < csv.length) {
    const fields: string[] = [];
    let recordComplete = false;

    while (!recordComplete) {
      if (csv[index] === '"') {
        index += 1;
        let value = '';
        let closed = false;
        while (index < csv.length) {
          const char = csv[index]!;
          if (char === '"') {
            if (csv[index + 1] === '"') {
              value += '"';
              index += 2;
            } else {
              index += 1;
              closed = true;
              break;
            }
          } else {
            value += char;
            index += 1;
          }
        }
        if (!closed) {
          throw new Error('timing CSV has an unterminated quoted field');
        }
        fields.push(value);

        const next = csv[index];
        if (next === undefined) {
          records.push(fields);
          recordComplete = true;
        } else if (next === ',') {
          index += 1;
        } else if (next === '\r') {
          if (csv[index + 1] !== '\n') {
            throw new Error('timing CSV has an invalid line ending');
          }
          index += 2;
          records.push(fields);
          recordComplete = true;
        } else if (next === '\n') {
          index += 1;
          records.push(fields);
          recordComplete = true;
        } else {
          throw new Error('timing CSV has unexpected characters after a closing quote');
        }
      } else {
        let value = '';
        while (index < csv.length) {
          const char = csv[index]!;
          if (char === ',' || char === '\r' || char === '\n') break;
          if (char === '"') {
            throw new Error('timing CSV has a quote inside an unquoted field');
          }
          value += char;
          index += 1;
        }
        fields.push(value);

        const next = csv[index];
        if (next === undefined) {
          records.push(fields);
          recordComplete = true;
        } else if (next === ',') {
          index += 1;
        } else if (next === '\r') {
          if (csv[index + 1] !== '\n') {
            throw new Error('timing CSV has an invalid line ending');
          }
          index += 2;
          records.push(fields);
          recordComplete = true;
        } else {
          index += 1;
          records.push(fields);
          recordComplete = true;
        }
      }
    }
  }

  return records;
}

function parseRequiredDecimal(value: string, label: string, rowNumber: number): number {
  const trimmed = value.trim();
  if (!DECIMAL_PATTERN.test(trimmed)) {
    throw new Error(`timing CSV row ${rowNumber} has an invalid ${label}`);
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`timing CSV row ${rowNumber} has an invalid ${label}`);
  }
  return parsed;
}

function parseOptionalDecimal(value: string, label: string, rowNumber: number): number | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (!DECIMAL_PATTERN.test(trimmed)) {
    throw new Error(`timing CSV row ${rowNumber} has an invalid ${label}`);
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`timing CSV row ${rowNumber} has an invalid ${label}`);
  }
  return parsed;
}

function parseTimingRecord(fields: readonly string[], rowNumber: number): TimingSampleRow {
  if (fields.length !== TIMING_CSV_COLUMNS.length) {
    throw new Error(`timing CSV row ${rowNumber} must have 5 columns`);
  }

  const clipId = fields[0]!;
  if (clipId.trim().length === 0) {
    throw new Error(`timing CSV row ${rowNumber} has an empty clip_id`);
  }

  const sampleIndexText = fields[1]!.trim();
  if (!INTEGER_PATTERN.test(sampleIndexText)) {
    throw new Error(`timing CSV row ${rowNumber} has an invalid sample_index`);
  }
  const sampleIndex = Number(sampleIndexText);
  if (!Number.isSafeInteger(sampleIndex) || sampleIndex < 0) {
    throw new Error(`timing CSV row ${rowNumber} has an invalid sample_index`);
  }

  const wordText = fields[2]!;
  if (wordText.trim().length === 0) {
    throw new Error(`timing CSV row ${rowNumber} has an empty word_text`);
  }

  return {
    clipId,
    sampleIndex,
    wordText,
    anchorStartSec: parseRequiredDecimal(fields[3]!, 'anchor_start_sec', rowNumber),
    trueStartSec: parseOptionalDecimal(fields[4]!, 'true_start_sec', rowNumber),
  };
}

/**
 * Parse `timing-check.csv` strictly: exact header, RFC-4180 quoting, five columns per row,
 * non-negative numeric times, and an empty `true_start_sec` cell mapped to null.
 * A leading UTF-8 BOM and LF-only line endings are tolerated for spreadsheet round-trips.
 */
export function parseTimingCsv(csv: string): TimingSampleRow[] {
  const withoutBom = csv.startsWith('\uFEFF') ? csv.slice(1) : csv;
  const records = parseCsvRecords(withoutBom);
  const header = records[0];
  if (header === undefined) {
    throw new Error('timing CSV is missing the header row');
  }
  if (
    header.length !== TIMING_CSV_COLUMNS.length ||
    header.some((value, index) => value !== TIMING_CSV_COLUMNS[index])
  ) {
    throw new Error(
      'timing CSV header must be clip_id,sample_index,word_text,anchor_start_sec,true_start_sec',
    );
  }
  return records.slice(1).map((fields, index) => parseTimingRecord(fields, index + 2));
}

function summarizeTimingErrors(
  errorsMs: readonly number[],
  evaluatedCount: number,
): TimingErrorSummary {
  const sorted = [...errorsMs].sort((left, right) => left - right);
  const matchedCount = sorted.length;
  const count = sorted.length;
  return {
    evaluatedCount,
    matchedCount,
    unmatchedCount: evaluatedCount - matchedCount,
    meanAbsErrorMs: count === 0 ? null : sorted.reduce((total, value) => total + value, 0) / count,
    p90AbsErrorMs: count === 0 ? null : sorted[Math.ceil(0.9 * count) - 1]!,
    maxAbsErrorMs: count === 0 ? null : sorted[count - 1]!,
  };
}

/**
 * Evaluate human `trueStartSec` annotations against engine transcripts.
 * Only annotated rows are evaluated; a match requires equal normalized word text and a start
 * within `[trueStartSec - matchWindowSec, trueStartSec + matchWindowSec]` (default 5 s), choosing
 * the candidate with the smallest absolute start error. Statistics are per clip x engine and
 * pooled per engine; P90 uses nearest-rank (`sorted[Math.ceil(0.9 * n) - 1]`).
 */
export function evaluateTimingErrors(input: EvaluateTimingErrorsInput): TimingErrorReport {
  const matchWindowSec = input.matchWindowSec ?? 5.0;
  if (!Number.isFinite(matchWindowSec) || matchWindowSec < 0) {
    throw new Error('matchWindowSec must be a non-negative finite number');
  }

  for (const row of input.rows) {
    if (row.trueStartSec !== null && (!Number.isFinite(row.trueStartSec) || row.trueStartSec < 0)) {
      throw new Error('trueStartSec must be null or a non-negative finite number');
    }
  }

  const clipIds = Object.keys(input.transcriptsByClipAndEngine).sort();
  const rows: TimingRowResult[] = [];
  const byClipAndEngine: TimingClipEngineSummary[] = [];
  const engineStats = new Map<string, { evaluatedCount: number; errorsMs: number[] }>();

  for (const clipId of clipIds) {
    const clipRows = input.rows.filter((row) => row.clipId === clipId && row.trueStartSec !== null);
    const engines = Object.keys(input.transcriptsByClipAndEngine[clipId] ?? {}).sort();

    for (const engine of engines) {
      const transcript = input.transcriptsByClipAndEngine[clipId]![engine]!;
      const clipErrors: number[] = [];

      for (const row of clipRows) {
        const trueStartSec = row.trueStartSec!;
        const normalizedRowText = normalizeTextForComparison(row.wordText);
        let bestStartSec: number | null = null;
        let bestErrorMs: number | null = null;

        if (normalizedRowText.length > 0) {
          for (const word of transcript.words) {
            if (normalizeTextForComparison(word.text) !== normalizedRowText) continue;
            const wordStartSec = word.startUs / 1_000_000;
            if (
              wordStartSec < trueStartSec - matchWindowSec ||
              wordStartSec > trueStartSec + matchWindowSec
            ) {
              continue;
            }
            const trueStartUs = Math.round(trueStartSec * 1_000_000);
            const errorMs = Math.abs(word.startUs - trueStartUs) / 1000;
            if (bestErrorMs === null || errorMs < bestErrorMs) {
              bestErrorMs = errorMs;
              bestStartSec = wordStartSec;
            }
          }
        }

        const matched = bestStartSec !== null && bestErrorMs !== null;
        if (bestStartSec !== null && bestErrorMs !== null) {
          clipErrors.push(bestErrorMs);
        }
        rows.push({
          clipId,
          sampleIndex: row.sampleIndex,
          engine,
          trueStartSec,
          matched,
          matchedStartSec: bestStartSec,
          absErrorMs: bestErrorMs,
        });
      }

      const summary = summarizeTimingErrors(clipErrors, clipRows.length);
      byClipAndEngine.push({ clipId, engine, ...summary });

      const stats = engineStats.get(engine) ?? { evaluatedCount: 0, errorsMs: [] };
      stats.evaluatedCount += summary.evaluatedCount;
      stats.errorsMs.push(...clipErrors);
      engineStats.set(engine, stats);
    }
  }

  const byEngine: TimingEngineSummary[] = [...engineStats.keys()].sort().map((engine) => {
    const stats = engineStats.get(engine)!;
    return { engine, ...summarizeTimingErrors(stats.errorsMs, stats.evaluatedCount) };
  });

  return { matchWindowSec, rows, byClipAndEngine, byEngine };
}
