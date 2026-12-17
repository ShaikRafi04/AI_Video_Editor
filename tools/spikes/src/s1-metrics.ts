import type { z } from 'zod';
import type { TranscriptWord as TranscriptWordSchema } from '../../../packages/schema/src/schema.ts';

type SchemaTranscriptWord = z.infer<typeof TranscriptWordSchema>;

/** Minimal word fields consumed by Spike S1 metrics; `@ave/schema` `TranscriptWord` satisfies it. */
export type S1Word = Pick<SchemaTranscriptWord, 'text' | 'startUs' | 'endUs'>;

/** Minimal transcript fields consumed by Spike S1 metrics; `@ave/schema` `Transcript` satisfies it. */
export interface S1Transcript {
  readonly language: string;
  readonly words: readonly S1Word[];
}

/** Input to {@link evaluateLanguageDetection}. */
export interface LanguageDetectionInput {
  detectedLanguage: string | null | undefined;
  expectedLanguage: string;
  requestedLanguage: string;
}

/** Result of comparing a provider language tag with the expected clip language. */
export interface LanguageDetectionEvaluation {
  mode: 'auto' | 'forced';
  requestedLanguage: string;
  expectedLanguage: string;
  detectedLanguage: string | null;
  languageMatch: boolean | null;
}

/** Script character and word counts for a transcript. */
export interface ScriptProfile {
  devanagariChars: number;
  latinChars: number;
  otherChars: number;
  devanagariOnlyWords: number;
  latinOnlyWords: number;
  mixedWords: number;
  otherWords: number;
  dominantScript: 'devanagari' | 'latin' | 'mixed' | 'none';
}

/** Exact word-level Levenshtein result from {@link computeWer}. */
export interface WerResult {
  wer: number | null;
  substitutions: number;
  deletions: number;
  insertions: number;
  referenceWords: number;
  hypothesisWords: number;
}

/** Input to {@link computeCloudCost}; a cloud cost is null unless price and usage are present. */
export interface CloudCostInput {
  usageAudioSeconds?: number | null;
  pricePerHourUsd?: number | null;
  chunkCount?: number;
  minBillableSec?: number | null;
}

/** Input to {@link computeRunMetrics}. */
export interface ComputeRunMetricsInput {
  transcript: S1Transcript;
  audioDurationUs: number;
  transcribeWallMs: number;
  totalWallMs: number;
  expectedLanguage: string;
  requestedLanguage: string;
  chunkCount?: number;
  usageAudioSeconds?: number | null;
  pricePerHourUsd?: number | null;
  minBillableSec?: number | null;
}

/** Pure per-run Spike S1 metrics (no paths, keys, or transcript text). */
export interface RunMetrics {
  rtf: number | null;
  audioDurationUs: number;
  transcribeWallMs: number;
  totalWallMs: number;
  wordCount: number;
  overlapOrOutOfOrderCount: number;
  zeroDurationCount: number;
  negativeDurationCount: number;
  beyondAudioCount: number;
  minWordDurationUs: number | null;
  maxWordDurationUs: number | null;
  repaired1UsCount: number;
  repaired1UsRate: number;
  language: LanguageDetectionEvaluation;
  scriptProfile: ScriptProfile;
  chunkCount: number;
  usageAudioSeconds: number | null;
  costUsd: number | null;
}

const LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  english: 'en',
  eng: 'en',
  hindi: 'hi',
  hin: 'hi',
};

const DEVANAGARI_CHAR = /\p{Script=Devanagari}/u;
const LATIN_CHAR = /\p{Script=Latin}/u;
const WHITESPACE_CHAR = /\s/u;
const NON_COMPARISON_CHAR = /[^\p{L}\p{M}\p{N}\s]/gu;
const COLLAPSIBLE_WHITESPACE = /\s+/gu;

/**
 * Normalize a provider language string for comparison: trim, lowercase, replace `_` with `-`,
 * drop region subtags, and map common full names (`english` -> `en`, `hindi` -> `hi`).
 */
export function normalizeLanguageTag(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase().replace(/_/g, '-');
  if (trimmed.length === 0) return null;
  const base = trimmed.split('-')[0] ?? '';
  if (base.length === 0) return null;
  return LANGUAGE_ALIASES[base] ?? base;
}

/**
 * Evaluate provider language detection against the clip expectation.
 * Forced runs (`requestedLanguage !== 'auto'`) record `mode: 'forced'` and `languageMatch: null`;
 * Hinglish auto runs accept either normalized `hi` or `en`.
 */
export function evaluateLanguageDetection(
  input: LanguageDetectionInput,
): LanguageDetectionEvaluation {
  const requested = input.requestedLanguage.trim().toLowerCase();
  const expected = input.expectedLanguage.trim().toLowerCase();
  const detected = normalizeLanguageTag(input.detectedLanguage);
  const mode: 'auto' | 'forced' = requested === 'auto' ? 'auto' : 'forced';

  let languageMatch: boolean | null = null;
  if (mode === 'auto') {
    if (expected === 'hinglish') {
      languageMatch = detected === 'hi' || detected === 'en';
    } else {
      const expectedTag = normalizeLanguageTag(expected);
      languageMatch = detected !== null && expectedTag !== null && detected === expectedTag;
    }
  }

  return {
    mode,
    requestedLanguage: input.requestedLanguage,
    expectedLanguage: input.expectedLanguage,
    detectedLanguage: detected,
    languageMatch,
  };
}

/**
 * Count non-whitespace Devanagari, Latin, and other characters and classify words by script.
 * `dominantScript` is `mixed` when both Devanagari and Latin characters appear, the sole script
 * when only one appears, and `none` when neither appears.
 */
export function classifyScriptProfile(words: readonly Pick<S1Word, 'text'>[]): ScriptProfile {
  let devanagariChars = 0;
  let latinChars = 0;
  let otherChars = 0;
  let devanagariOnlyWords = 0;
  let latinOnlyWords = 0;
  let mixedWords = 0;
  let otherWords = 0;

  for (const word of words) {
    let wordDevanagari = 0;
    let wordLatin = 0;

    for (const char of word.text) {
      if (WHITESPACE_CHAR.test(char)) continue;
      if (DEVANAGARI_CHAR.test(char)) {
        wordDevanagari += 1;
        devanagariChars += 1;
      } else if (LATIN_CHAR.test(char)) {
        wordLatin += 1;
        latinChars += 1;
      } else {
        otherChars += 1;
      }
    }

    if (wordDevanagari > 0 && wordLatin > 0) {
      mixedWords += 1;
    } else if (wordDevanagari > 0) {
      devanagariOnlyWords += 1;
    } else if (wordLatin > 0) {
      latinOnlyWords += 1;
    } else {
      otherWords += 1;
    }
  }

  let dominantScript: ScriptProfile['dominantScript'];
  if (devanagariChars > 0 && latinChars > 0) {
    dominantScript = 'mixed';
  } else if (devanagariChars > 0) {
    dominantScript = 'devanagari';
  } else if (latinChars > 0) {
    dominantScript = 'latin';
  } else {
    dominantScript = 'none';
  }

  return {
    devanagariChars,
    latinChars,
    otherChars,
    devanagariOnlyWords,
    latinOnlyWords,
    mixedWords,
    otherWords,
    dominantScript,
  };
}

/**
 * Normalize text for word-level comparison: NFC, lowercase, punctuation/symbols to spaces
 * (preserving Unicode letters, marks such as Devanagari matras, and numbers), collapse whitespace.
 */
export function normalizeTextForComparison(text: string): string {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(NON_COMPARISON_CHAR, ' ')
    .replace(COLLAPSIBLE_WHITESPACE, ' ')
    .trim();
}

/**
 * Compute exact word-level Levenshtein edits after {@link normalizeTextForComparison}.
 * `wer` is null only when the reference has no words and the hypothesis has at least one word;
 * two empty texts yield zero edits and `wer: 0`.
 */
export function computeWer(referenceText: string, hypothesisText: string): WerResult {
  const referenceNormalized = normalizeTextForComparison(referenceText);
  const hypothesisNormalized = normalizeTextForComparison(hypothesisText);
  const reference = referenceNormalized.length === 0 ? [] : referenceNormalized.split(' ');
  const hypothesis = hypothesisNormalized.length === 0 ? [] : hypothesisNormalized.split(' ');
  const rowCount = reference.length;
  const columnCount = hypothesis.length;

  const distance = Array.from({ length: rowCount + 1 }, () =>
    new Array<number>(columnCount + 1).fill(0),
  );
  const substitutions = Array.from({ length: rowCount + 1 }, () =>
    new Array<number>(columnCount + 1).fill(0),
  );
  const deletions = Array.from({ length: rowCount + 1 }, () =>
    new Array<number>(columnCount + 1).fill(0),
  );
  const insertions = Array.from({ length: rowCount + 1 }, () =>
    new Array<number>(columnCount + 1).fill(0),
  );

  for (let row = 0; row <= rowCount; row += 1) {
    distance[row]![0] = row;
    deletions[row]![0] = row;
  }
  for (let column = 0; column <= columnCount; column += 1) {
    distance[0]![column] = column;
    insertions[0]![column] = column;
  }

  for (let row = 1; row <= rowCount; row += 1) {
    for (let column = 1; column <= columnCount; column += 1) {
      if (reference[row - 1] === hypothesis[column - 1]) {
        distance[row]![column] = distance[row - 1]![column - 1]!;
        substitutions[row]![column] = substitutions[row - 1]![column - 1]!;
        deletions[row]![column] = deletions[row - 1]![column - 1]!;
        insertions[row]![column] = insertions[row - 1]![column - 1]!;
        continue;
      }

      const substitutionCost = distance[row - 1]![column - 1]! + 1;
      const deletionCost = distance[row - 1]![column]! + 1;
      const insertionCost = distance[row]![column - 1]! + 1;

      if (substitutionCost <= deletionCost && substitutionCost <= insertionCost) {
        distance[row]![column] = substitutionCost;
        substitutions[row]![column] = substitutions[row - 1]![column - 1]! + 1;
        deletions[row]![column] = deletions[row - 1]![column - 1]!;
        insertions[row]![column] = insertions[row - 1]![column - 1]!;
      } else if (deletionCost <= insertionCost) {
        distance[row]![column] = deletionCost;
        substitutions[row]![column] = substitutions[row - 1]![column]!;
        deletions[row]![column] = deletions[row - 1]![column]! + 1;
        insertions[row]![column] = insertions[row - 1]![column]!;
      } else {
        distance[row]![column] = insertionCost;
        substitutions[row]![column] = substitutions[row]![column - 1]!;
        deletions[row]![column] = deletions[row]![column - 1]!;
        insertions[row]![column] = insertions[row]![column - 1]! + 1;
      }
    }
  }

  const edits = distance[rowCount]![columnCount]!;
  const wer = rowCount === 0 ? (columnCount === 0 ? 0 : null) : edits / rowCount;

  return {
    wer,
    substitutions: substitutions[rowCount]![columnCount]!,
    deletions: deletions[rowCount]![columnCount]!,
    insertions: insertions[rowCount]![columnCount]!,
    referenceWords: rowCount,
    hypothesisWords: columnCount,
  };
}

/**
 * Estimate cloud ASR cost in USD. Returns null unless both usage and price are present;
 * otherwise applies `minBillableSec` per chunk (`chunkCount` defaults to 1) as a floor.
 */
export function computeCloudCost(input: CloudCostInput): number | null {
  const usageAudioSeconds = input.usageAudioSeconds ?? null;
  const pricePerHourUsd = input.pricePerHourUsd ?? null;
  if (usageAudioSeconds === null || pricePerHourUsd === null) return null;
  if (!Number.isFinite(usageAudioSeconds) || usageAudioSeconds < 0) {
    throw new Error('usageAudioSeconds must be a non-negative finite number');
  }
  if (!Number.isFinite(pricePerHourUsd) || pricePerHourUsd < 0) {
    throw new Error('pricePerHourUsd must be a non-negative finite number');
  }

  const chunkCount = input.chunkCount ?? 1;
  if (!Number.isInteger(chunkCount) || chunkCount < 1) {
    throw new Error('chunkCount must be a positive integer');
  }
  const minBillableSec = input.minBillableSec ?? 0;
  if (!Number.isFinite(minBillableSec) || minBillableSec < 0) {
    throw new Error('minBillableSec must be a non-negative finite number');
  }

  const billedSec = Math.max(usageAudioSeconds, chunkCount * minBillableSec);
  return (billedSec / 3600) * pricePerHourUsd;
}

/**
 * Compute pure Spike S1 metrics for one clip x engine run: RTF, word count, timestamp sanity,
 * 1 microsecond repair proxy, language detection, script profile, and optional cloud cost.
 */
export function computeRunMetrics(input: ComputeRunMetricsInput): RunMetrics {
  const words = input.transcript.words;
  const wordCount = words.length;
  const chunkCount = input.chunkCount ?? 1;
  if (!Number.isInteger(chunkCount) || chunkCount < 1) {
    throw new Error('chunkCount must be a positive integer');
  }

  let overlapOrOutOfOrderCount = 0;
  let zeroDurationCount = 0;
  let negativeDurationCount = 0;
  let beyondAudioCount = 0;
  let minWordDurationUs: number | null = null;
  let maxWordDurationUs: number | null = null;
  let repaired1UsCount = 0;

  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    const durationUs = word.endUs - word.startUs;

    if (durationUs === 0) zeroDurationCount += 1;
    if (durationUs < 0) negativeDurationCount += 1;
    if (durationUs === 1) repaired1UsCount += 1;
    if (word.endUs > input.audioDurationUs) beyondAudioCount += 1;

    minWordDurationUs =
      minWordDurationUs === null ? durationUs : Math.min(minWordDurationUs, durationUs);
    maxWordDurationUs =
      maxWordDurationUs === null ? durationUs : Math.max(maxWordDurationUs, durationUs);

    if (index > 0) {
      const previous = words[index - 1]!;
      if (word.startUs < previous.startUs || word.startUs < previous.endUs) {
        overlapOrOutOfOrderCount += 1;
      }
    }
  }

  const rtf =
    input.audioDurationUs > 0 ? input.transcribeWallMs / (input.audioDurationUs / 1000) : null;
  const usageAudioSeconds = input.usageAudioSeconds ?? null;
  const costUsd = computeCloudCost({
    usageAudioSeconds,
    pricePerHourUsd: input.pricePerHourUsd ?? null,
    chunkCount,
    minBillableSec: input.minBillableSec ?? null,
  });

  return {
    rtf,
    audioDurationUs: input.audioDurationUs,
    transcribeWallMs: input.transcribeWallMs,
    totalWallMs: input.totalWallMs,
    wordCount,
    overlapOrOutOfOrderCount,
    zeroDurationCount,
    negativeDurationCount,
    beyondAudioCount,
    minWordDurationUs,
    maxWordDurationUs,
    repaired1UsCount,
    repaired1UsRate: wordCount > 0 ? repaired1UsCount / wordCount : 0,
    language: evaluateLanguageDetection({
      detectedLanguage: input.transcript.language,
      expectedLanguage: input.expectedLanguage,
      requestedLanguage: input.requestedLanguage,
    }),
    scriptProfile: classifyScriptProfile(words),
    chunkCount,
    usageAudioSeconds,
    costUsd,
  };
}
