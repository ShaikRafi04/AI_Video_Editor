import type { RunMetrics, WerResult } from './s1-metrics.ts';
import type {
  TimingClipEngineSummary,
  TimingEngineSummary,
  TimingErrorReport,
  TimingErrorSummary,
  TimingRowResult,
} from './s1-timing.ts';

/** One clip x engine run supplied to the Spike S1 report formatters. */
export interface S1ReportRun {
  clipId: string;
  engine: string;
  model?: string | null;
  status?: 'ok' | 'error';
  errorCode?: string | null;
  transcriptFile?: string | null;
  metrics?: RunMetrics | null;
  wer?: WerResult | null;
}

/** Input for `report.json`, `summary.csv`, and `report.md`. */
export interface S1ReportInput {
  generatedAt?: string | null;
  runs: readonly S1ReportRun[];
}

interface NormalizedRun {
  clipId: string;
  engine: string;
  model: string | null;
  status: 'ok' | 'error';
  errorCode: string | null;
  transcriptFile: string | null;
  metrics: RunMetrics | null;
  wer: WerResult | null;
}

interface NormalizedReport {
  schemaVersion: 's1-report/v1';
  generatedAt: string | null;
  runCount: number;
  runs: NormalizedRun[];
}

interface TimingReportDocument {
  schemaVersion: 's1-timing-report/v1';
  matchWindowSec: number;
  byClipAndEngine: TimingClipEngineSummary[];
  byEngine: TimingEngineSummary[];
  rows: TimingRowResult[];
}

const SUMMARY_CSV_COLUMNS = [
  'clip_id',
  'engine',
  'model',
  'status',
  'error_code',
  'transcript_file',
  'requested_language',
  'expected_language',
  'detected_language',
  'language_mode',
  'language_match',
  'audio_duration_us',
  'transcribe_wall_ms',
  'total_wall_ms',
  'rtf',
  'word_count',
  'repaired_1us_count',
  'repaired_1us_rate',
  'overlap_or_out_of_order_count',
  'zero_duration_count',
  'negative_duration_count',
  'beyond_audio_count',
  'min_word_duration_us',
  'max_word_duration_us',
  'devanagari_chars',
  'latin_chars',
  'other_chars',
  'devanagari_only_words',
  'latin_only_words',
  'mixed_words',
  'other_words',
  'dominant_script',
  'wer',
  'reference_words',
  'hypothesis_words',
  'substitutions',
  'deletions',
  'insertions',
  'cost_usd',
] as const;

const REDACTION_RULES: readonly { pattern: RegExp; message: string }[] = [
  {
    pattern: /(?:^|[^A-Za-z0-9])[A-Za-z]:[\\/]/,
    message: 'report output contains a forbidden absolute path',
  },
  {
    pattern:
      /(?:^|[^A-Za-z0-9._~-])\/(?:Users|home|tmp|var|etc|root|mnt|opt|private|Volumes|usr)\//i,
    message: 'report output contains a forbidden absolute path',
  },
  {
    pattern: /\bsk-[A-Za-z0-9_-]+/i,
    message: 'report output contains a forbidden API key or credential',
  },
  {
    pattern: /\bgsk_[A-Za-z0-9_-]+/i,
    message: 'report output contains a forbidden API key or credential',
  },
  {
    pattern: /\bBearer\b/i,
    message: 'report output contains a forbidden API key or credential',
  },
  {
    pattern:
      /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|authorization|password|secret)\b["']?\s*[:=]\s*["']?[^\s"',}]+/i,
    message: 'report output contains a forbidden API key or credential',
  },
];

function normalizeMetrics(metrics: RunMetrics): RunMetrics {
  return {
    rtf: metrics.rtf,
    audioDurationUs: metrics.audioDurationUs,
    transcribeWallMs: metrics.transcribeWallMs,
    totalWallMs: metrics.totalWallMs,
    wordCount: metrics.wordCount,
    overlapOrOutOfOrderCount: metrics.overlapOrOutOfOrderCount,
    zeroDurationCount: metrics.zeroDurationCount,
    negativeDurationCount: metrics.negativeDurationCount,
    beyondAudioCount: metrics.beyondAudioCount,
    minWordDurationUs: metrics.minWordDurationUs,
    maxWordDurationUs: metrics.maxWordDurationUs,
    repaired1UsCount: metrics.repaired1UsCount,
    repaired1UsRate: metrics.repaired1UsRate,
    language: {
      mode: metrics.language.mode,
      requestedLanguage: metrics.language.requestedLanguage,
      expectedLanguage: metrics.language.expectedLanguage,
      detectedLanguage: metrics.language.detectedLanguage,
      languageMatch: metrics.language.languageMatch,
    },
    scriptProfile: {
      devanagariChars: metrics.scriptProfile.devanagariChars,
      latinChars: metrics.scriptProfile.latinChars,
      otherChars: metrics.scriptProfile.otherChars,
      devanagariOnlyWords: metrics.scriptProfile.devanagariOnlyWords,
      latinOnlyWords: metrics.scriptProfile.latinOnlyWords,
      mixedWords: metrics.scriptProfile.mixedWords,
      otherWords: metrics.scriptProfile.otherWords,
      dominantScript: metrics.scriptProfile.dominantScript,
    },
    chunkCount: metrics.chunkCount,
    usageAudioSeconds: metrics.usageAudioSeconds,
    costUsd: metrics.costUsd,
  };
}

function normalizeWer(wer: WerResult | null | undefined): WerResult | null {
  if (!wer) return null;
  return {
    wer: wer.wer,
    substitutions: wer.substitutions,
    deletions: wer.deletions,
    insertions: wer.insertions,
    referenceWords: wer.referenceWords,
    hypothesisWords: wer.hypothesisWords,
  };
}

function normalizeRun(run: S1ReportRun): NormalizedRun {
  return {
    clipId: run.clipId,
    engine: run.engine,
    model: run.model ?? null,
    status: run.status ?? 'ok',
    errorCode: run.errorCode ?? null,
    transcriptFile: run.transcriptFile ?? null,
    metrics: run.metrics ? normalizeMetrics(run.metrics) : null,
    wer: normalizeWer(run.wer),
  };
}

function buildReportDocument(input: S1ReportInput): NormalizedReport {
  const runs = input.runs.map(normalizeRun);
  return {
    schemaVersion: 's1-report/v1',
    generatedAt: input.generatedAt ?? null,
    runCount: runs.length,
    runs,
  };
}

/**
 * Fail closed if serialized report output contains an absolute Windows/POSIX path, an API key
 * pattern (`sk-...`, `gsk_...`, `Bearer ...`), or a raw credential assignment.
 * The thrown message names the category only and never echoes the matched value.
 */
export function assertRedactedReport(serialized: string): void {
  for (const rule of REDACTION_RULES) {
    if (rule.pattern.test(serialized)) {
      throw new Error(rule.message);
    }
  }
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

function csvCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('report contains a non-finite number');
    }
    return formatCsvNumber(value);
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  return escapeCsvField(value);
}

function markdownCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '-';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? formatCsvNumber(value) : '-';
  }
  const text = typeof value === 'boolean' ? (value ? 'yes' : 'no') : value;
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function formatFixed(value: number | null | undefined, digits: number): string {
  if (value === null || value === undefined) return '-';
  if (!Number.isFinite(value)) {
    throw new Error('report contains a non-finite number');
  }
  return value.toFixed(digits);
}

/**
 * Format the redacted Spike S1 run report as pretty JSON with a trailing newline.
 * Only whitelisted fields are copied; raw provider bodies and transcript text never enter output.
 */
export function formatReportJson(input: S1ReportInput): string {
  const serialized = `${JSON.stringify(buildReportDocument(input), null, 2)}\n`;
  assertRedactedReport(serialized);
  return serialized;
}

/**
 * Format the Spike S1 run report as RFC-4180 `summary.csv` (CRLF records, trailing CRLF).
 * The report is normalized to whitelisted fields and checked by {@link assertRedactedReport}.
 */
export function formatSummaryCsv(input: S1ReportInput): string {
  const document = buildReportDocument(input);
  const records: string[] = [SUMMARY_CSV_COLUMNS.join(',')];

  for (const run of document.runs) {
    const metrics = run.metrics;
    const language = metrics?.language ?? null;
    const script = metrics?.scriptProfile ?? null;
    records.push(
      [
        csvCell(run.clipId),
        csvCell(run.engine),
        csvCell(run.model),
        csvCell(run.status),
        csvCell(run.errorCode),
        csvCell(run.transcriptFile),
        csvCell(language?.requestedLanguage),
        csvCell(language?.expectedLanguage),
        csvCell(language?.detectedLanguage),
        csvCell(language?.mode),
        csvCell(language?.languageMatch),
        csvCell(metrics?.audioDurationUs),
        csvCell(metrics?.transcribeWallMs),
        csvCell(metrics?.totalWallMs),
        csvCell(metrics?.rtf),
        csvCell(metrics?.wordCount),
        csvCell(metrics?.repaired1UsCount),
        csvCell(metrics?.repaired1UsRate),
        csvCell(metrics?.overlapOrOutOfOrderCount),
        csvCell(metrics?.zeroDurationCount),
        csvCell(metrics?.negativeDurationCount),
        csvCell(metrics?.beyondAudioCount),
        csvCell(metrics?.minWordDurationUs),
        csvCell(metrics?.maxWordDurationUs),
        csvCell(script?.devanagariChars),
        csvCell(script?.latinChars),
        csvCell(script?.otherChars),
        csvCell(script?.devanagariOnlyWords),
        csvCell(script?.latinOnlyWords),
        csvCell(script?.mixedWords),
        csvCell(script?.otherWords),
        csvCell(script?.dominantScript),
        csvCell(run.wer?.wer),
        csvCell(run.wer?.referenceWords),
        csvCell(run.wer?.hypothesisWords),
        csvCell(run.wer?.substitutions),
        csvCell(run.wer?.deletions),
        csvCell(run.wer?.insertions),
        csvCell(metrics?.costUsd),
      ].join(','),
    );
  }

  const serialized = `${records.join('\r\n')}\r\n`;
  assertRedactedReport(serialized);
  return serialized;
}

/**
 * Format the Spike S1 run report as a Markdown summary table.
 * Cells are pipe-escaped and the serialized output passes {@link assertRedactedReport}.
 */
export function formatReportMarkdown(input: S1ReportInput): string {
  const document = buildReportDocument(input);
  const lines = [
    '# Spike S1 ASR comparison report',
    '',
    `Generated: ${document.generatedAt ?? '-'}`,
    `Runs: ${document.runCount}`,
  ];

  if (document.runs.length === 0) {
    lines.push('', '_No runs recorded._');
  } else {
    lines.push(
      '',
      '| Clip | Engine | Model | Status | Error | Requested | Expected | Detected | Mode | Match | RTF | Words | 1 µs repairs | 1 µs rate | Overlap/OOO | Zero dur | Neg dur | Beyond audio | Script | WER | Cost (USD) |',
      '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    );

    for (const run of document.runs) {
      const metrics = run.metrics;
      const language = metrics?.language ?? null;
      lines.push(
        [
          '',
          markdownCell(run.clipId),
          markdownCell(run.engine),
          markdownCell(run.model),
          markdownCell(run.status),
          markdownCell(run.errorCode),
          markdownCell(language?.requestedLanguage),
          markdownCell(language?.expectedLanguage),
          markdownCell(language?.detectedLanguage),
          markdownCell(language?.mode),
          markdownCell(language?.languageMatch),
          markdownCell(formatFixed(metrics?.rtf, 3)),
          markdownCell(metrics?.wordCount),
          markdownCell(metrics?.repaired1UsCount),
          markdownCell(formatFixed(metrics?.repaired1UsRate, 4)),
          markdownCell(metrics?.overlapOrOutOfOrderCount),
          markdownCell(metrics?.zeroDurationCount),
          markdownCell(metrics?.negativeDurationCount),
          markdownCell(metrics?.beyondAudioCount),
          markdownCell(metrics?.scriptProfile.dominantScript),
          markdownCell(formatFixed(run.wer?.wer, 4)),
          markdownCell(formatFixed(metrics?.costUsd, 6)),
          '',
        ].join(' | '),
      );
    }
  }

  const serialized = `${lines.join('\n')}\n`;
  assertRedactedReport(serialized);
  return serialized;
}

function normalizeTimingSummary(summary: TimingErrorSummary): TimingErrorSummary {
  return {
    evaluatedCount: summary.evaluatedCount,
    matchedCount: summary.matchedCount,
    unmatchedCount: summary.unmatchedCount,
    meanAbsErrorMs: summary.meanAbsErrorMs,
    p90AbsErrorMs: summary.p90AbsErrorMs,
    maxAbsErrorMs: summary.maxAbsErrorMs,
  };
}

function normalizeTimingClipEngine(summary: TimingClipEngineSummary): TimingClipEngineSummary {
  return {
    clipId: summary.clipId,
    engine: summary.engine,
    ...normalizeTimingSummary(summary),
  };
}

function normalizeTimingEngine(summary: TimingEngineSummary): TimingEngineSummary {
  return {
    engine: summary.engine,
    ...normalizeTimingSummary(summary),
  };
}

function normalizeTimingRow(row: TimingRowResult): TimingRowResult {
  return {
    clipId: row.clipId,
    sampleIndex: row.sampleIndex,
    engine: row.engine,
    trueStartSec: row.trueStartSec,
    matched: row.matched,
    matchedStartSec: row.matchedStartSec,
    absErrorMs: row.absErrorMs,
  };
}

function buildTimingReportDocument(evaluation: TimingErrorReport): TimingReportDocument {
  return {
    schemaVersion: 's1-timing-report/v1',
    matchWindowSec: evaluation.matchWindowSec,
    byClipAndEngine: evaluation.byClipAndEngine.map(normalizeTimingClipEngine),
    byEngine: evaluation.byEngine.map(normalizeTimingEngine),
    rows: evaluation.rows.map(normalizeTimingRow),
  };
}

/**
 * Format the timing error evaluation as pretty JSON with a trailing newline.
 * Only numeric timing statistics and identifiers are emitted; transcript word text is excluded.
 */
export function formatTimingReportJson(evaluation: TimingErrorReport): string {
  const serialized = `${JSON.stringify(buildTimingReportDocument(evaluation), null, 2)}\n`;
  assertRedactedReport(serialized);
  return serialized;
}

/**
 * Format the timing error evaluation as a Markdown report with overall per-engine and
 * per-clip x engine nearest-rank statistics. The output passes {@link assertRedactedReport}.
 */
export function formatTimingReportMarkdown(evaluation: TimingErrorReport): string {
  const document = buildTimingReportDocument(evaluation);
  const lines = [
    '# Spike S1 timing error report',
    '',
    `Match window: ±${document.matchWindowSec} s`,
    `Evaluated rows: ${document.rows.length}`,
    '',
    '## Overall by engine',
    '',
    '| Engine | Evaluated | Matched | Unmatched | Mean abs error (ms) | P90 abs error (ms) | Max abs error (ms) |',
    '|---|---|---|---|---|---|---|',
  ];

  for (const summary of document.byEngine) {
    lines.push(
      [
        '',
        markdownCell(summary.engine),
        markdownCell(summary.evaluatedCount),
        markdownCell(summary.matchedCount),
        markdownCell(summary.unmatchedCount),
        markdownCell(formatFixed(summary.meanAbsErrorMs, 2)),
        markdownCell(formatFixed(summary.p90AbsErrorMs, 2)),
        markdownCell(formatFixed(summary.maxAbsErrorMs, 2)),
        '',
      ].join(' | '),
    );
  }

  lines.push(
    '',
    '## By clip and engine',
    '',
    '| Clip | Engine | Evaluated | Matched | Unmatched | Mean abs error (ms) | P90 abs error (ms) | Max abs error (ms) |',
    '|---|---|---|---|---|---|---|---|',
  );

  for (const summary of document.byClipAndEngine) {
    lines.push(
      [
        '',
        markdownCell(summary.clipId),
        markdownCell(summary.engine),
        markdownCell(summary.evaluatedCount),
        markdownCell(summary.matchedCount),
        markdownCell(summary.unmatchedCount),
        markdownCell(formatFixed(summary.meanAbsErrorMs, 2)),
        markdownCell(formatFixed(summary.p90AbsErrorMs, 2)),
        markdownCell(formatFixed(summary.maxAbsErrorMs, 2)),
        '',
      ].join(' | '),
    );
  }

  const serialized = `${lines.join('\n')}\n`;
  assertRedactedReport(serialized);
  return serialized;
}
