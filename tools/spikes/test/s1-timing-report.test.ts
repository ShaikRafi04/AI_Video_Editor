import { describe, expect, it } from 'vitest';
import {
  assertRedactedReport,
  formatReportJson,
  formatReportMarkdown,
  formatSummaryCsv,
  formatTimingReportJson,
  formatTimingReportMarkdown,
  type S1ReportInput,
  type S1ReportRun,
} from '../src/s1-report.ts';
import { computeRunMetrics, computeWer, type S1Word } from '../src/s1-metrics.ts';
import {
  DEFAULT_TIMING_SAMPLE_SIZE,
  DEFAULT_TIMING_SEED,
  evaluateTimingErrors,
  parseTimingCsv,
  sampleTimingRows,
  sampleTimingWords,
  serializeTimingCsv,
  type TimingErrorReport,
  type TimingSampleRow,
} from '../src/s1-timing.ts';

function word(text: string, startUs: number, endUs = startUs + 100_000): S1Word {
  return { text, startUs, endUs };
}

function numberedWords(count: number): S1Word[] {
  return Array.from({ length: count }, (_, index) => word(`w${index}`, 100_000 + index * 250_000));
}

function row(
  clipId: string,
  sampleIndex: number,
  wordText: string,
  anchorStartSec: number,
  trueStartSec: number | null,
): TimingSampleRow {
  return { clipId, sampleIndex, wordText, anchorStartSec, trueStartSec };
}

describe('S1 timing word sampling', () => {
  it('uses the locked defaults', () => {
    expect(DEFAULT_TIMING_SEED).toBe(20261217);
    expect(DEFAULT_TIMING_SAMPLE_SIZE).toBe(20);
  });

  it('samples up to 20 words without replacement, deterministically, sorted chronologically', () => {
    const words = numberedWords(50);
    const first = sampleTimingWords({ clipId: 'EN-001', words });
    const second = sampleTimingWords({ clipId: 'EN-001', words });

    expect(first).toEqual(second);
    expect(first).toHaveLength(20);
    expect(first.map((entry) => entry.sampleIndex)).toEqual(
      Array.from({ length: 20 }, (_, index) => index),
    );
    expect(new Set(first.map((entry) => entry.wordText)).size).toBe(20);
    expect(first.every((entry) => entry.clipId === 'EN-001')).toBe(true);
    expect(first.every((entry) => entry.trueStartSec === null)).toBe(true);

    const anchors = first.map((entry) => entry.anchorStartSec);
    expect(anchors).toEqual([...anchors].sort((left, right) => left - right));
    for (const entry of first) {
      const source = words.find((candidate) => candidate.text === entry.wordText);
      expect(source).toBeDefined();
      expect(entry.anchorStartSec).toBe(source!.startUs / 1_000_000);
    }
  });

  it('changes the sampled subset when the seed changes', () => {
    const words = numberedWords(50);
    const defaultSample = sampleTimingWords({ clipId: 'EN-001', words });
    const otherSeed = sampleTimingWords({ clipId: 'EN-001', words, seed: 20261218 });

    expect(otherSeed.map((entry) => entry.wordText)).not.toEqual(
      defaultSample.map((entry) => entry.wordText),
    );
  });

  it('handles clips with fewer than 20 words and sorts them chronologically', () => {
    const sample = sampleTimingWords({
      clipId: 'HI-001',
      words: [word('c', 3_000_000), word('a', 1_000_000), word('b', 2_000_000)],
    });

    expect(sample).toEqual([
      { clipId: 'HI-001', sampleIndex: 0, wordText: 'a', anchorStartSec: 1, trueStartSec: null },
      { clipId: 'HI-001', sampleIndex: 1, wordText: 'b', anchorStartSec: 2, trueStartSec: null },
      { clipId: 'HI-001', sampleIndex: 2, wordText: 'c', anchorStartSec: 3, trueStartSec: null },
    ]);
    expect(sampleTimingWords({ clipId: 'HI-001', words: [] })).toEqual([]);

    const subset = sampleTimingWords({
      clipId: 'HI-001',
      words: numberedWords(5),
      sampleSize: 2,
    });
    expect(subset).toHaveLength(2);
    expect(new Set(subset.map((entry) => entry.wordText)).size).toBe(2);
    expect(subset[0]!.anchorStartSec).toBeLessThan(subset[1]!.anchorStartSec);
  });

  it('samples each clip independently through sampleTimingRows', () => {
    const rows = sampleTimingRows([
      { clipId: 'A', words: numberedWords(25) },
      { clipId: 'B', words: numberedWords(5) },
    ]);

    expect(rows).toHaveLength(25);
    expect(rows.filter((entry) => entry.clipId === 'A')).toHaveLength(20);
    expect(rows.filter((entry) => entry.clipId === 'B')).toHaveLength(5);
    expect(rows.filter((entry) => entry.clipId === 'B').map((entry) => entry.sampleIndex)).toEqual([
      0, 1, 2, 3, 4,
    ]);
  });

  it('rejects invalid sampling options', () => {
    expect(() => sampleTimingWords({ clipId: 'A', words: [], sampleSize: 0 })).toThrow();
    expect(() => sampleTimingWords({ clipId: 'A', words: [], sampleSize: 1.5 })).toThrow();
    expect(() => sampleTimingWords({ clipId: 'A', words: [], seed: -1 })).toThrow();
    expect(() => sampleTimingWords({ clipId: '  ', words: [] })).toThrow();
  });
});

describe('S1 timing CSV', () => {
  it('serializes RFC-4180 CSV with CRLF, quoting commas, quotes, newlines and UTF-8', () => {
    const rows = [
      row('EN,001', 0, 'नमस्ते, "दोस्त"', 1.25, 1.5),
      row('HI-001', 1, 'hello\nworld', 3.1, null),
      row('HI-001', 2, 'quote "x"', 0.000001, 0),
    ];

    const csv = serializeTimingCsv(rows);

    expect(
      csv.startsWith('clip_id,sample_index,word_text,anchor_start_sec,true_start_sec\r\n'),
    ).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    expect(csv).toContain('"EN,001",0,"नमस्ते, ""दोस्त""",1.25,1.5\r\n');
    expect(csv).toContain('HI-001,1,"hello\nworld",3.1,\r\n');
    expect(csv).toContain('HI-001,2,"quote ""x""",0.000001,0\r\n');
    expect(parseTimingCsv(csv)).toEqual(rows);
  });

  it('round-trips a sampled template with empty true_start_sec cells', () => {
    const rows = sampleTimingWords({ clipId: 'HI-001', words: numberedWords(3) });
    const parsed = parseTimingCsv(serializeTimingCsv(rows));

    expect(parsed).toEqual(rows);
    expect(parsed.every((entry) => entry.trueStartSec === null)).toBe(true);
  });

  it('accepts LF line endings and a UTF-8 BOM', () => {
    const csv =
      '\uFEFFclip_id,sample_index,word_text,anchor_start_sec,true_start_sec\n' +
      'EN-001,0,Hello,1.5,\n' +
      'EN-001,1,"नमस्ते, दोस्त",2.25,2.3\n';

    expect(parseTimingCsv(csv)).toEqual([
      row('EN-001', 0, 'Hello', 1.5, null),
      row('EN-001', 1, 'नमस्ते, दोस्त', 2.25, 2.3),
    ]);
  });

  it('rejects missing or malformed headers and wrong column counts', () => {
    expect(() => parseTimingCsv('')).toThrow();
    expect(() => parseTimingCsv('clip_id,sample_index,word_text,anchor_start_sec\r\n')).toThrow();
    expect(() =>
      parseTimingCsv(
        'sample_index,clip_id,word_text,anchor_start_sec,true_start_sec\r\n' +
          '0,EN-001,Hello,1.5,\r\n',
      ),
    ).toThrow();
    expect(() =>
      parseTimingCsv(
        'clip_id,sample_index,word_text,anchor_start_sec,true_start_sec\r\n' +
          'EN-001,0,Hello,1.5\r\n',
      ),
    ).toThrow();
    expect(() =>
      parseTimingCsv(
        'clip_id,sample_index,word_text,anchor_start_sec,true_start_sec\r\n' + ',0,Hello,1.5,\r\n',
      ),
    ).toThrow();
    expect(() =>
      parseTimingCsv(
        'clip_id,sample_index,word_text,anchor_start_sec,true_start_sec\r\n' + 'EN-001,0,,1.5,\r\n',
      ),
    ).toThrow();
  });

  it('rejects invalid numbers and negative true_start_sec cleanly', () => {
    const header = 'clip_id,sample_index,word_text,anchor_start_sec,true_start_sec\r\n';

    for (const sampleIndex of ['abc', '1.5', '-1', '']) {
      expect(() => parseTimingCsv(`${header}EN-001,${sampleIndex},Hello,1.5,\r\n`)).toThrow();
    }
    for (const anchor of ['abc', 'NaN', 'Infinity', '-1', '', '1e3']) {
      expect(() => parseTimingCsv(`${header}EN-001,0,Hello,${anchor},\r\n`)).toThrow();
    }
    for (const trueStart of ['abc', 'NaN', 'Infinity', '-0.5', '-1']) {
      expect(() => parseTimingCsv(`${header}EN-001,0,Hello,1.5,${trueStart}\r\n`)).toThrow();
    }
    expect(() => serializeTimingCsv([row('EN-001', 0, 'Hello', 1.5, -0.5)])).toThrow();
  });

  it('rejects malformed quoting', () => {
    const header = 'clip_id,sample_index,word_text,anchor_start_sec,true_start_sec\r\n';

    expect(() => parseTimingCsv(`${header}EN-001,0,"unterminated,1.5,\r\n`)).toThrow();
    expect(() => parseTimingCsv(`${header}EN-001,0,ab"c,1.5,\r\n`)).toThrow();
    expect(() => parseTimingCsv(`${header}EN-001,0,"ab"x,1.5,\r\n`)).toThrow();
  });
});

describe('S1 timing error evaluation', () => {
  it('matches normalized words per clip and engine, skipping unfilled rows', () => {
    const rows = [
      row('EN-001', 0, 'Hello', 10, 10),
      row('EN-001', 1, 'World', 20, 20),
      row('EN-001', 2, 'नमस्ते', 30, 30),
      row('EN-001', 3, 'missing', 40, 40),
      row('EN-001', 4, 'Later', 50, null),
    ];
    const evaluation = evaluateTimingErrors({
      rows,
      transcriptsByClipAndEngine: {
        'EN-001': {
          local: {
            words: [
              word('hello,', 10_100_000),
              word('WORLD', 19_700_000),
              word('नमस्ते।', 30_250_000),
              word('other', 40_000_000),
            ],
          },
          remote: {
            words: [
              word('Hello', 12_000_000),
              word('World', 20_000_000),
              word('नमस्ते', 30_500_000),
              word('missing', 40_500_000),
            ],
          },
        },
      },
    });

    expect(evaluation.matchWindowSec).toBe(5);
    expect(evaluation.byClipAndEngine).toHaveLength(2);
    expect(evaluation.byClipAndEngine[0]).toMatchObject({
      clipId: 'EN-001',
      engine: 'local',
      evaluatedCount: 4,
      matchedCount: 3,
      unmatchedCount: 1,
      p90AbsErrorMs: 300,
      maxAbsErrorMs: 300,
    });
    expect(evaluation.byClipAndEngine[0]!.meanAbsErrorMs).toBeCloseTo(650 / 3, 9);
    expect(evaluation.byClipAndEngine[1]).toMatchObject({
      clipId: 'EN-001',
      engine: 'remote',
      evaluatedCount: 4,
      matchedCount: 4,
      unmatchedCount: 0,
      meanAbsErrorMs: 750,
      p90AbsErrorMs: 2000,
      maxAbsErrorMs: 2000,
    });
    expect(evaluation.byEngine).toEqual(
      evaluation.byEngine.map((entry, index) => ({
        engine: entry.engine,
        evaluatedCount: evaluation.byClipAndEngine[index]!.evaluatedCount,
        matchedCount: evaluation.byClipAndEngine[index]!.matchedCount,
        unmatchedCount: evaluation.byClipAndEngine[index]!.unmatchedCount,
        meanAbsErrorMs: evaluation.byClipAndEngine[index]!.meanAbsErrorMs,
        p90AbsErrorMs: evaluation.byClipAndEngine[index]!.p90AbsErrorMs,
        maxAbsErrorMs: evaluation.byClipAndEngine[index]!.maxAbsErrorMs,
      })),
    );

    expect(evaluation.rows).toHaveLength(8);
    expect(evaluation.rows.some((entry) => entry.sampleIndex === 4)).toBe(false);
    expect(
      evaluation.rows.find((entry) => entry.engine === 'local' && entry.sampleIndex === 0),
    ).toEqual({
      clipId: 'EN-001',
      sampleIndex: 0,
      engine: 'local',
      trueStartSec: 10,
      matched: true,
      matchedStartSec: 10.1,
      absErrorMs: 100,
    });
    expect(
      evaluation.rows.find((entry) => entry.engine === 'local' && entry.sampleIndex === 1)
        ?.absErrorMs,
    ).toBeCloseTo(300, 9);
    expect(
      evaluation.rows.find((entry) => entry.engine === 'local' && entry.sampleIndex === 2)
        ?.absErrorMs,
    ).toBeCloseTo(250, 9);
    expect(
      evaluation.rows.find((entry) => entry.engine === 'local' && entry.sampleIndex === 3),
    ).toMatchObject({
      matched: false,
      matchedStartSec: null,
      absErrorMs: null,
    });
    expect(
      evaluation.rows.find((entry) => entry.engine === 'remote' && entry.sampleIndex === 0),
    ).toMatchObject({ matchedStartSec: 12, absErrorMs: 2000 });
  });

  it('searches only within +/- 5 s, normalizes text and picks the closest candidate', () => {
    const rows = [
      row('HI-001', 0, 'boundary', 60, 60),
      row('HI-001', 1, 'distant', 60, 60),
      row('HI-001', 2, 'normalized', 60, 60),
      row('HI-001', 3, 'closest', 60, 60),
    ];
    const evaluation = evaluateTimingErrors({
      rows,
      transcriptsByClipAndEngine: {
        'HI-001': {
          engine: {
            words: [
              word('boundary', 55_000_000),
              word('boundary', 65_000_000),
              word('distant', 54_999_999),
              word('distant', 100_000_000),
              word('NORMALIZED!', 60_400_000),
              word('closest', 56_000_000),
              word('closest', 60_100_000),
              word('closest', 64_000_000),
            ],
          },
        },
      },
    });

    const bySample = new Map(evaluation.rows.map((entry) => [entry.sampleIndex, entry] as const));
    expect(bySample.get(0)).toMatchObject({
      matched: true,
      matchedStartSec: 55,
      absErrorMs: 5000,
    });
    expect(bySample.get(1)).toMatchObject({
      matched: false,
      matchedStartSec: null,
      absErrorMs: null,
    });
    expect(bySample.get(2)?.matchedStartSec).toBeCloseTo(60.4, 9);
    expect(bySample.get(2)?.absErrorMs).toBeCloseTo(400, 9);
    expect(bySample.get(3)?.matchedStartSec).toBeCloseTo(60.1, 9);
    expect(bySample.get(3)?.absErrorMs).toBeCloseTo(100, 9);
    expect(evaluation.byEngine[0]).toMatchObject({
      evaluatedCount: 4,
      matchedCount: 3,
      unmatchedCount: 1,
      p90AbsErrorMs: 5000,
      maxAbsErrorMs: 5000,
    });
  });

  it('uses custom match windows and rejects invalid options', () => {
    const rows = [row('EN-001', 0, 'inside', 10, 10), row('EN-001', 1, 'outside', 20, 20)];
    const evaluation = evaluateTimingErrors({
      rows,
      transcriptsByClipAndEngine: {
        'EN-001': {
          engine: {
            words: [word('inside', 10_040_000), word('outside', 20_060_000)],
          },
        },
      },
      matchWindowSec: 0.05,
    });

    expect(evaluation.matchWindowSec).toBe(0.05);
    expect(evaluation.rows.find((entry) => entry.sampleIndex === 0)?.matched).toBe(true);
    expect(evaluation.rows.find((entry) => entry.sampleIndex === 1)?.matched).toBe(false);
    expect(() =>
      evaluateTimingErrors({ rows: [], transcriptsByClipAndEngine: {}, matchWindowSec: -1 }),
    ).toThrow();
    expect(() =>
      evaluateTimingErrors({
        rows: [row('A', 0, 'x', 0, -1)],
        transcriptsByClipAndEngine: {},
      }),
    ).toThrow();
  });

  it('computes nearest-rank P90 across ten errors', () => {
    const rows = Array.from({ length: 10 }, (_, index) =>
      row('EN-002', index, `w${index}`, index, index + 10),
    );
    const evaluation = evaluateTimingErrors({
      rows,
      transcriptsByClipAndEngine: {
        'EN-002': {
          engine: {
            words: rows.map((entry, index) =>
              word(
                entry.wordText,
                Math.round((entry.trueStartSec! + (index + 1) / 1000) * 1_000_000),
              ),
            ),
          },
        },
      },
    });

    expect(evaluation.byEngine[0]).toMatchObject({
      evaluatedCount: 10,
      matchedCount: 10,
      unmatchedCount: 0,
      meanAbsErrorMs: 5.5,
      p90AbsErrorMs: 9,
      maxAbsErrorMs: 10,
    });
  });

  it('aggregates per clip x engine and pools matched errors per engine', () => {
    const rows = [
      row('A', 0, 'w0', 10, 10),
      row('A', 1, 'w1', 20, 20),
      row('B', 2, 'w2', 30, 30),
      row('B', 3, 'w3', 40, 40),
      row('B', 4, 'w4', 50, 50),
    ];
    const evaluation = evaluateTimingErrors({
      rows,
      transcriptsByClipAndEngine: {
        A: {
          e: { words: [word('w0', 10_010_000), word('w1', 20_300_000)] },
          f: { words: [word('w0', 10_020_000)] },
        },
        B: {
          e: {
            words: [word('w2', 30_500_000), word('w3', 40_700_000), word('w4', 50_900_000)],
          },
        },
      },
    });

    expect(evaluation.byClipAndEngine).toEqual([
      {
        clipId: 'A',
        engine: 'e',
        evaluatedCount: 2,
        matchedCount: 2,
        unmatchedCount: 0,
        meanAbsErrorMs: 155,
        p90AbsErrorMs: 300,
        maxAbsErrorMs: 300,
      },
      {
        clipId: 'A',
        engine: 'f',
        evaluatedCount: 2,
        matchedCount: 1,
        unmatchedCount: 1,
        meanAbsErrorMs: 20,
        p90AbsErrorMs: 20,
        maxAbsErrorMs: 20,
      },
      {
        clipId: 'B',
        engine: 'e',
        evaluatedCount: 3,
        matchedCount: 3,
        unmatchedCount: 0,
        meanAbsErrorMs: 700,
        p90AbsErrorMs: 900,
        maxAbsErrorMs: 900,
      },
    ]);
    expect(evaluation.byEngine).toEqual([
      {
        engine: 'e',
        evaluatedCount: 5,
        matchedCount: 5,
        unmatchedCount: 0,
        meanAbsErrorMs: 482,
        p90AbsErrorMs: 900,
        maxAbsErrorMs: 900,
      },
      {
        engine: 'f',
        evaluatedCount: 2,
        matchedCount: 1,
        unmatchedCount: 1,
        meanAbsErrorMs: 20,
        p90AbsErrorMs: 20,
        maxAbsErrorMs: 20,
      },
    ]);
  });

  it('returns null aggregates when no rows are annotated', () => {
    const evaluation = evaluateTimingErrors({
      rows: [row('EN-001', 0, 'x', 0, null)],
      transcriptsByClipAndEngine: {
        'EN-001': { engine: { words: [word('x', 0)] } },
      },
    });

    expect(evaluation.rows).toEqual([]);
    expect(evaluation.byClipAndEngine).toEqual([
      {
        clipId: 'EN-001',
        engine: 'engine',
        evaluatedCount: 0,
        matchedCount: 0,
        unmatchedCount: 0,
        meanAbsErrorMs: null,
        p90AbsErrorMs: null,
        maxAbsErrorMs: null,
      },
    ]);
    expect(evaluation.byEngine).toEqual([
      {
        engine: 'engine',
        evaluatedCount: 0,
        matchedCount: 0,
        unmatchedCount: 0,
        meanAbsErrorMs: null,
        p90AbsErrorMs: null,
        maxAbsErrorMs: null,
      },
    ]);
  });
});

function makeRunMetrics() {
  return computeRunMetrics({
    transcript: {
      language: 'en',
      words: [word('Hello', 0, 500_000), word('world', 500_000, 500_001)],
    },
    audioDurationUs: 2_000_000,
    transcribeWallMs: 1000,
    totalWallMs: 1200,
    expectedLanguage: 'en',
    requestedLanguage: 'auto',
    usageAudioSeconds: 2,
    pricePerHourUsd: 0.04,
  });
}

function makeReportInput(): S1ReportInput {
  const run: S1ReportRun = {
    clipId: 'EN-001',
    engine: 'whisper-small',
    model: 'ggml-small-q5_1',
    transcriptFile: 'EN-001.whisper-small.transcript.json',
    metrics: makeRunMetrics(),
    wer: computeWer('hello world', 'hello word'),
  };
  const errorRun: S1ReportRun = {
    clipId: 'HI-001',
    engine: 'groq-whisper',
    model: 'whisper-large-v3-turbo',
    status: 'error',
    errorCode: 'E_PROVIDER_RATE',
    metrics: null,
  };
  return { generatedAt: '2026-12-17T12:00:00Z', runs: [run, errorRun] };
}

function makeTimingEvaluation(): TimingErrorReport {
  return evaluateTimingErrors({
    rows: [row('EN-001', 0, 'Hello', 1, 1), row('EN-001', 1, 'world', 2, 2)],
    transcriptsByClipAndEngine: {
      'EN-001': {
        'whisper-small': { words: [word('hello', 1_050_000), word('world', 2_200_000)] },
      },
    },
  });
}

describe('S1 report formatters', () => {
  it('formats report.json as pretty JSON from whitelisted fields only', () => {
    const json = formatReportJson(makeReportInput());
    const doc = JSON.parse(json) as {
      schemaVersion: string;
      generatedAt: string;
      runCount: number;
      runs: Array<{
        clipId: string;
        engine: string;
        status: string;
        metrics: {
          rtf: number;
          language: { detectedLanguage: string };
          scriptProfile: { dominantScript: string };
        } | null;
        wer: {
          wer: number;
          substitutions: number;
          deletions: number;
          insertions: number;
          referenceWords: number;
          hypothesisWords: number;
        } | null;
      }>;
    };

    expect(json.endsWith('\n')).toBe(true);
    expect(json.startsWith('{\n  "schemaVersion": "s1-report/v1"')).toBe(true);
    expect(json).toBe(`${JSON.stringify(doc, null, 2)}\n`);
    expect(doc.generatedAt).toBe('2026-12-17T12:00:00Z');
    expect(doc.runCount).toBe(2);
    expect(doc.runs[0]).toMatchObject({
      clipId: 'EN-001',
      engine: 'whisper-small',
      status: 'ok',
    });
    expect(doc.runs[0]?.metrics?.rtf).toBe(0.5);
    expect(doc.runs[0]?.metrics?.language.detectedLanguage).toBe('en');
    expect(doc.runs[0]?.metrics?.scriptProfile.dominantScript).toBe('latin');
    expect(doc.runs[0]?.wer).toEqual({
      wer: 0.5,
      substitutions: 1,
      deletions: 0,
      insertions: 0,
      referenceWords: 2,
      hypothesisWords: 2,
    });
    expect(doc.runs[1]).toMatchObject({ clipId: 'HI-001', status: 'error', metrics: null });
    expect(json).not.toMatch(/[A-Za-z]:[\\/]/);
    expect(json).not.toContain('/Users/');
    expect(json).not.toContain('/home/');
  });

  it('drops extra raw provider body fields', () => {
    const base = makeReportInput().runs[0]!;
    const metrics = makeRunMetrics() as ReturnType<typeof makeRunMetrics> & {
      rawProviderBody?: string;
    };
    const leakedRun = {
      ...base,
      rawProviderBody: 'RAW_PROVIDER_BODY_MARKER',
      metrics: { ...metrics, rawProviderBody: 'RAW_METRICS_MARKER' },
    } as S1ReportRun;

    const json = formatReportJson({ runs: [leakedRun] });

    expect(json).not.toContain('RAW_PROVIDER_BODY_MARKER');
    expect(json).not.toContain('RAW_METRICS_MARKER');
    expect(json).not.toContain('rawProviderBody');
  });

  it('formats summary.csv with stable columns and RFC-4180 quoting', () => {
    const csv = formatSummaryCsv(makeReportInput());
    const lines = csv.split('\r\n');
    const header = lines[0]!.split(',');
    const rows = lines.filter((line) => line.length > 0).slice(1);

    expect(csv.endsWith('\r\n')).toBe(true);
    expect(header).toEqual([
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
    ]);
    expect(rows).toHaveLength(2);

    const good = rows[0]!.split(',');
    const cell = (name: string): string => good[header.indexOf(name)] ?? '';
    expect(cell('clip_id')).toBe('EN-001');
    expect(cell('engine')).toBe('whisper-small');
    expect(cell('status')).toBe('ok');
    expect(cell('error_code')).toBe('');
    expect(cell('requested_language')).toBe('auto');
    expect(cell('expected_language')).toBe('en');
    expect(cell('detected_language')).toBe('en');
    expect(cell('language_mode')).toBe('auto');
    expect(cell('language_match')).toBe('true');
    expect(cell('rtf')).toBe('0.5');
    expect(cell('word_count')).toBe('2');
    expect(cell('repaired_1us_count')).toBe('1');
    expect(cell('repaired_1us_rate')).toBe('0.5');
    expect(cell('dominant_script')).toBe('latin');
    expect(cell('wer')).toBe('0.5');
    expect(cell('reference_words')).toBe('2');
    expect(cell('hypothesis_words')).toBe('2');

    const failed = rows[1]!.split(',');
    expect(failed[header.indexOf('clip_id')]).toBe('HI-001');
    expect(failed[header.indexOf('status')]).toBe('error');
    expect(failed[header.indexOf('error_code')]).toBe('E_PROVIDER_RATE');
    expect(failed[header.indexOf('detected_language')]).toBe('');
    expect(failed[header.indexOf('rtf')]).toBe('');
    expect(failed[header.indexOf('wer')]).toBe('');

    const quoted = formatSummaryCsv({
      runs: [{ ...makeReportInput().runs[0]!, model: 'model, "v1"' }],
    });
    expect(quoted).toContain('"model, ""v1"""');
  });

  it('formats report.md with escaped table cells', () => {
    const md = formatReportMarkdown(makeReportInput());

    expect(md.startsWith('# Spike S1 ASR comparison report\n')).toBe(true);
    expect(md).toContain('Generated: 2026-12-17T12:00:00Z');
    expect(md).toContain('Runs: 2');
    expect(md).toContain('| Clip | Engine | Model | Status |');
    expect(md).toContain('| EN-001 | whisper-small | ggml-small-q5_1 | ok |');
    expect(md).toContain('E_PROVIDER_RATE');
    expect(md).toContain('0.500');
    expect(md).toContain('0.5000');

    const escaped = formatReportMarkdown({
      runs: [{ ...makeReportInput().runs[0]!, model: 'a|b' }],
    });
    expect(escaped).toContain('a\\|b');
    expect(formatReportMarkdown({ runs: [] })).toContain('_No runs recorded._');
  });

  it('formats timing-report.json and timing-report.md without transcript text', () => {
    const evaluation = makeTimingEvaluation();
    const json = formatTimingReportJson(evaluation);
    const doc = JSON.parse(json) as {
      schemaVersion: string;
      matchWindowSec: number;
      byClipAndEngine: unknown[];
      byEngine: unknown[];
      rows: unknown[];
    };

    expect(json.endsWith('\n')).toBe(true);
    expect(doc.schemaVersion).toBe('s1-timing-report/v1');
    expect(doc.matchWindowSec).toBe(5);
    expect(doc.byClipAndEngine).toHaveLength(1);
    expect(doc.byEngine).toHaveLength(1);
    expect(doc.rows).toHaveLength(2);
    expect(json).not.toContain('Hello');
    expect(json).not.toContain('world');

    const md = formatTimingReportMarkdown(evaluation);
    expect(md.startsWith('# Spike S1 timing error report\n')).toBe(true);
    expect(md).toContain('Match window: ±5 s');
    expect(md).toContain('whisper-small');
    expect(md).toContain('125.00');
    expect(md).toContain('200.00');
    expect(md).not.toContain('Hello');
    expect(md).not.toContain('world');
  });
});

describe('S1 report redaction guard', () => {
  it('rejects absolute paths and credential patterns without echoing values', () => {
    expect(() => assertRedactedReport('safe transcripts/EN-001.json')).not.toThrow();

    const forbidden = [
      'C:\\Users\\alice\\EN-001.wav',
      'D:/ave/corpus/EN-001.wav',
      '/Users/alice/EN-001.wav',
      '/home/alice/EN-001.wav',
      'sk-live-1234567890',
      'gsk_abcdef123456',
      'Authorization: Bearer abc.def.ghi',
      'api_key=supersecret',
    ];
    for (const value of forbidden) {
      let message = '';
      try {
        assertRedactedReport(value);
      } catch (error) {
        message = error instanceof Error ? error.message : '';
      }
      expect(message).not.toBe('');
      expect(message).not.toContain('alice');
      expect(message).not.toContain('1234567890');
      expect(message).not.toContain('supersecret');
    }
  });

  it('fails closed when report fields contain paths or keys', () => {
    const base = makeReportInput().runs[0]!;
    const pathRun: S1ReportRun = { ...base, clipId: 'C:\\Users\\alice\\EN-001' };
    const keyRun: S1ReportRun = { ...base, model: 'sk-live-123456' };
    const bearerRun: S1ReportRun = { ...base, engine: 'Bearer token123' };
    const homeRun: S1ReportRun = { ...base, transcriptFile: '/home/alice/EN-001.json' };

    expect(() => formatReportJson({ runs: [pathRun] })).toThrow(/absolute path/);
    expect(() => formatSummaryCsv({ runs: [pathRun] })).toThrow(/absolute path/);
    expect(() => formatReportMarkdown({ runs: [pathRun] })).toThrow(/absolute path/);
    expect(() => formatReportJson({ runs: [keyRun] })).toThrow(/credential|API key/);
    expect(() => formatReportMarkdown({ runs: [bearerRun] })).toThrow(/credential|API key/);
    expect(() => formatSummaryCsv({ runs: [homeRun] })).toThrow(/absolute path/);

    const evaluation = makeTimingEvaluation();
    const unsafeTiming: TimingErrorReport = {
      ...evaluation,
      byEngine: evaluation.byEngine.map((entry) => ({
        ...entry,
        engine: '/Users/alice/engine',
      })),
    };
    expect(() => formatTimingReportJson(unsafeTiming)).toThrow(/absolute path/);
    expect(() => formatTimingReportMarkdown(unsafeTiming)).toThrow(/absolute path/);
  });
});
