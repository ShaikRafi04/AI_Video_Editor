import { AveError } from '@ave/schema';
import { computeColumnWidths, formatRowLine, type ColumnWidths } from './table.js';
import { estimateTokens } from './tokens.js';
import type { SegmentTable, SegmentTableRow, SegmentTableSource } from './types.js';

const OVERLAP_SENTENCES = 5;

/**
 * Split a segment table into overlapping map-reduce windows.
 *
 * Each window keeps the input table header and up to `maxSentences` rows.
 * Consecutive windows advance by `maxSentences - 5` rows, so they overlap by
 * exactly 5 sentences and the final window covers the table tail. Tables with
 * `rows.length <= maxSentences` produce one chunk containing every row.
 *
 * @throws {AveError} `E_INTERNAL` with reason `invalid max sentences` when
 *   `maxSentences` is not a safe integer strictly greater than 5, or reason
 *   `invalid segment table` when the table shape is invalid.
 */
export function chunkTable(table: SegmentTableSource, maxSentences: number): SegmentTable[] {
  if (
    typeof maxSentences !== 'number' ||
    !Number.isSafeInteger(maxSentences) ||
    maxSentences <= OVERLAP_SENTENCES
  ) {
    throw invalidMaxSentences();
  }
  validateTable(table);
  const widths = computeColumnWidths(table.rows);
  if (table.rows.length <= maxSentences) {
    return [assembleChunk(table.header, table.rows.slice(), widths)];
  }

  const chunks: SegmentTable[] = [];
  const step = maxSentences - OVERLAP_SENTENCES;
  let start = 0;
  while (start < table.rows.length) {
    const end = Math.min(start + maxSentences, table.rows.length);
    chunks.push(assembleChunk(table.header, table.rows.slice(start, end), widths));
    if (end >= table.rows.length) break;
    start += step;
  }
  return chunks;
}

function assembleChunk(
  header: string,
  rows: readonly SegmentTableRow[],
  widths: ColumnWidths,
): SegmentTable {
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

function validateTable(table: unknown): asserts table is SegmentTableSource {
  const record = asRecord(table);
  if (record === null || typeof record.header !== 'string') throw invalidTable();
  const rows: unknown = record.rows;
  if (!Array.isArray(rows)) throw invalidTable();
  for (let index = 0; index < rows.length; index += 1) {
    if (!(index in rows)) throw invalidTable();
    const row = asRecord(rows[index]);
    if (
      row === null ||
      typeof row.id !== 'string' ||
      typeof row.time !== 'string' ||
      typeof row.text !== 'string' ||
      typeof row.flags !== 'string'
    ) {
      throw invalidTable();
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function invalidMaxSentences(): AveError {
  return new AveError('E_INTERNAL', 'Invalid chunk size', { reason: 'invalid max sentences' });
}

function invalidTable(): AveError {
  return new AveError('E_INTERNAL', 'Invalid segment table', { reason: 'invalid segment table' });
}
