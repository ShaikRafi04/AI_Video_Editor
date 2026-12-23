import type { Micros } from '@ave/schema';
import type { FillerMatch, SentenceSpan, StutterMatch } from '../analysis/index.js';

/** One silence interval from deterministic audio analysis. */
export interface ContextSilenceRange {
  /** First silent window start, in integer microseconds. */
  readonly startUs: Micros;
  /** Exclusive end of the silence interval, in integer microseconds. */
  readonly endUs: Micros;
}

/**
 * Structural analysis input accepted by context builders.
 *
 * `@ave/core`'s `AnalysisPayload` satisfies this shape structurally without
 * importing core types into `@ave/ai`.
 */
export interface ContextAnalysis {
  readonly sentences: readonly SentenceSpan[];
  readonly fillers?: readonly FillerMatch[];
  readonly stutters?: readonly StutterMatch[];
  readonly silences?: readonly ContextSilenceRange[];
  readonly durationUs?: Micros;
}

/** Minimal word shape required by context builders. */
export interface ContextWord {
  readonly id: string;
  readonly text: string;
  readonly startUs: Micros;
  readonly endUs: Micros;
}

/** Minimal transcript shape accepted by context builders. */
export interface ContextTranscript {
  readonly words: readonly ContextWord[];
  readonly sentences?: readonly SentenceSpan[];
}

/** One row of the compact PRD §9.4 sentence table. */
export interface SegmentTableRow {
  /** Stable sentence ID, e.g. `s001`. */
  readonly id: string;
  /** Sentence start formatted as `MM:SS`; minutes beyond 99 keep growing. */
  readonly time: string;
  /** Space-joined display text for the sentence words. */
  readonly text: string;
  /** Deterministic space-separated flags; empty when none apply. */
  readonly flags: string;
}

/** Compact sentence table result plus metadata. */
export interface SegmentTable {
  /** Column header line with `ID`, `TIME`, `TEXT` and `FLAGS`. */
  readonly header: string;
  /** Structured rows in sentence order. */
  readonly rows: readonly SegmentTableRow[];
  /** Header plus all formatted rows joined by `\n`. */
  readonly text: string;
  /** Number of sentence rows. */
  readonly sentenceCount: number;
  /** Estimated token count of `text` via {@link estimateTokens}. */
  readonly estimatedTokens: number;
}

/** Minimal table input accepted by {@link chunkTable}. */
export interface SegmentTableSource {
  readonly header: string;
  readonly rows: readonly SegmentTableRow[];
}
