import { describe, expect, it } from 'vitest';
import {
  classifyScriptProfile,
  computeCloudCost,
  computeRunMetrics,
  computeWer,
  evaluateLanguageDetection,
  normalizeLanguageTag,
  normalizeTextForComparison,
  type S1Transcript,
  type S1Word,
} from '../src/s1-metrics.ts';

function word(text: string, startUs: number, endUs: number): S1Word {
  return { text, startUs, endUs };
}

function transcript(language: string, words: readonly S1Word[]): S1Transcript {
  return { language, words };
}

describe('S1 language detection', () => {
  it('normalizes provider language strings and region subtags', () => {
    expect(normalizeLanguageTag(' English ')).toBe('en');
    expect(normalizeLanguageTag('hindi')).toBe('hi');
    expect(normalizeLanguageTag('en-US')).toBe('en');
    expect(normalizeLanguageTag('HI_in')).toBe('hi');
    expect(normalizeLanguageTag('  ')).toBeNull();
    expect(normalizeLanguageTag(null)).toBeNull();
    expect(normalizeLanguageTag(undefined)).toBeNull();
  });

  it('records forced runs without conflating them with auto-detection accuracy', () => {
    const forced = evaluateLanguageDetection({
      detectedLanguage: 'english',
      expectedLanguage: 'en',
      requestedLanguage: 'en',
    });

    expect(forced.mode).toBe('forced');
    expect(forced.languageMatch).toBeNull();
    expect(forced.detectedLanguage).toBe('en');
  });

  it('compares normalized tags in auto mode', () => {
    expect(
      evaluateLanguageDetection({
        detectedLanguage: 'English',
        expectedLanguage: 'en',
        requestedLanguage: 'auto',
      }).languageMatch,
    ).toBe(true);
    expect(
      evaluateLanguageDetection({
        detectedLanguage: 'en-US',
        expectedLanguage: 'en',
        requestedLanguage: 'auto',
      }).languageMatch,
    ).toBe(true);
    expect(
      evaluateLanguageDetection({
        detectedLanguage: 'hindi',
        expectedLanguage: 'en',
        requestedLanguage: 'auto',
      }).languageMatch,
    ).toBe(false);
    expect(
      evaluateLanguageDetection({
        detectedLanguage: 'hi_IN',
        expectedLanguage: 'hi',
        requestedLanguage: 'auto',
      }).languageMatch,
    ).toBe(true);
    expect(
      evaluateLanguageDetection({
        detectedLanguage: '',
        expectedLanguage: 'en',
        requestedLanguage: 'auto',
      }).languageMatch,
    ).toBe(false);
  });

  it('accepts either hi or en for Hinglish auto runs and records the normalized tag', () => {
    const hindi = evaluateLanguageDetection({
      detectedLanguage: 'hindi',
      expectedLanguage: 'hinglish',
      requestedLanguage: 'auto',
    });
    const english = evaluateLanguageDetection({
      detectedLanguage: 'en-US',
      expectedLanguage: 'hinglish',
      requestedLanguage: 'auto',
    });
    const other = evaluateLanguageDetection({
      detectedLanguage: 'spanish',
      expectedLanguage: 'hinglish',
      requestedLanguage: 'auto',
    });

    expect(hindi).toMatchObject({ mode: 'auto', detectedLanguage: 'hi', languageMatch: true });
    expect(english).toMatchObject({ mode: 'auto', detectedLanguage: 'en', languageMatch: true });
    expect(other.languageMatch).toBe(false);
  });
});

describe('S1 script profile', () => {
  it('counts Devanagari matras, nukta and halant characters as Devanagari', () => {
    const profile = classifyScriptProfile([
      { text: 'नमस्ते' },
      { text: 'क्षत्रिय' },
      { text: 'स्त्री' },
      { text: 'ज़िंदगी' },
    ]);

    expect(profile.devanagariChars).toBe(27);
    expect(profile.latinChars).toBe(0);
    expect(profile.otherChars).toBe(0);
    expect(profile.devanagariOnlyWords).toBe(4);
    expect(profile.latinOnlyWords).toBe(0);
    expect(profile.mixedWords).toBe(0);
    expect(profile.otherWords).toBe(0);
    expect(profile.dominantScript).toBe('devanagari');
  });

  it('classifies English, Hinglish mixed words and other tokens', () => {
    const profile = classifyScriptProfile([
      { text: 'Hello' },
      { text: 'नमस्ते' },
      { text: 'Hiनमस्ते' },
      { text: '123' },
    ]);

    expect(profile.latinChars).toBe(7);
    expect(profile.devanagariChars).toBe(12);
    expect(profile.otherChars).toBe(3);
    expect(profile.latinOnlyWords).toBe(1);
    expect(profile.devanagariOnlyWords).toBe(1);
    expect(profile.mixedWords).toBe(1);
    expect(profile.otherWords).toBe(1);
    expect(profile.dominantScript).toBe('mixed');
  });

  it('treats punctuation as other characters and whitespace as non-characters', () => {
    const profile = classifyScriptProfile([{ text: 'hello world!' }]);

    expect(profile.latinChars).toBe(10);
    expect(profile.devanagariChars).toBe(0);
    expect(profile.otherChars).toBe(1);
    expect(profile.latinOnlyWords).toBe(1);
    expect(profile.dominantScript).toBe('latin');
  });

  it('reports none when no Devanagari or Latin letters exist', () => {
    const profile = classifyScriptProfile([{ text: '123' }, { text: '!!!' }, { text: '   ' }]);

    expect(profile.otherChars).toBe(6);
    expect(profile.otherWords).toBe(3);
    expect(profile.dominantScript).toBe('none');
    expect(classifyScriptProfile([]).dominantScript).toBe('none');
  });
});

describe('S1 word error rate', () => {
  it('normalizes NFC, case, punctuation and whitespace for comparison', () => {
    expect(normalizeTextForComparison('  Hello,   WORLD!\t123 ')).toBe('hello world 123');
    expect(computeWer('Hello, world!', 'hello world')).toEqual({
      wer: 0,
      substitutions: 0,
      deletions: 0,
      insertions: 0,
      referenceWords: 2,
      hypothesisWords: 2,
    });
    expect(computeWer('café', 'cafe\u0301').wer).toBe(0);
  });

  it('preserves Devanagari marks and strips punctuation/symbols', () => {
    expect(computeWer('नमस्ते, दोस्तों।', 'नमस्ते दोस्तों')).toEqual({
      wer: 0,
      substitutions: 0,
      deletions: 0,
      insertions: 0,
      referenceWords: 2,
      hypothesisWords: 2,
    });
    expect(computeWer('ज़िंदगी', 'जिंदगी')).toMatchObject({
      wer: 1,
      substitutions: 1,
      deletions: 0,
      insertions: 0,
      referenceWords: 1,
      hypothesisWords: 1,
    });
  });

  it('computes exact substitution, deletion and insertion edits', () => {
    expect(computeWer('hello world', 'hello there')).toMatchObject({
      wer: 0.5,
      substitutions: 1,
      deletions: 0,
      insertions: 0,
    });
    expect(computeWer('one two three', 'one three')).toMatchObject({
      wer: 1 / 3,
      substitutions: 0,
      deletions: 1,
      insertions: 0,
    });
    expect(computeWer('one three', 'one two three')).toMatchObject({
      wer: 0.5,
      substitutions: 0,
      deletions: 0,
      insertions: 1,
    });
    expect(computeWer('a b c d', 'a x c d e')).toMatchObject({
      wer: 0.5,
      substitutions: 1,
      deletions: 0,
      insertions: 1,
      referenceWords: 4,
      hypothesisWords: 5,
    });
  });

  it('handles empty references cleanly', () => {
    expect(computeWer('', '')).toEqual({
      wer: 0,
      substitutions: 0,
      deletions: 0,
      insertions: 0,
      referenceWords: 0,
      hypothesisWords: 0,
    });
    expect(computeWer('  ,,, ', 'hello')).toEqual({
      wer: null,
      substitutions: 0,
      deletions: 0,
      insertions: 1,
      referenceWords: 0,
      hypothesisWords: 1,
    });
    expect(computeWer('hello', '')).toEqual({
      wer: 1,
      substitutions: 0,
      deletions: 1,
      insertions: 0,
      referenceWords: 1,
      hypothesisWords: 0,
    });
  });
});

describe('S1 cloud cost', () => {
  it('returns null when price or usage is omitted', () => {
    expect(computeCloudCost({})).toBeNull();
    expect(computeCloudCost({ usageAudioSeconds: 12 })).toBeNull();
    expect(computeCloudCost({ pricePerHourUsd: 0.04 })).toBeNull();
    expect(computeCloudCost({ usageAudioSeconds: null, pricePerHourUsd: 0.04 })).toBeNull();
    expect(computeCloudCost({ usageAudioSeconds: 12, pricePerHourUsd: null })).toBeNull();
  });

  it('applies the Groq 10 second minimum billable floor per chunk', () => {
    const groq = computeCloudCost({
      usageAudioSeconds: 3,
      pricePerHourUsd: 0.04,
      chunkCount: 1,
      minBillableSec: 10,
    });
    const threeChunks = computeCloudCost({
      usageAudioSeconds: 3,
      pricePerHourUsd: 0.04,
      chunkCount: 3,
      minBillableSec: 10,
    });
    const aboveFloor = computeCloudCost({
      usageAudioSeconds: 45,
      pricePerHourUsd: 0.04,
      chunkCount: 2,
      minBillableSec: 10,
    });

    expect(groq).toBeCloseTo((10 / 3600) * 0.04, 12);
    expect(threeChunks).toBeCloseTo((30 / 3600) * 0.04, 12);
    expect(aboveFloor).toBeCloseTo((45 / 3600) * 0.04, 12);
    expect(computeCloudCost({ usageAudioSeconds: 0, pricePerHourUsd: 0.04 })).toBe(0);
  });

  it('rejects invalid cost inputs', () => {
    expect(() => computeCloudCost({ usageAudioSeconds: -1, pricePerHourUsd: 0.04 })).toThrow();
    expect(() => computeCloudCost({ usageAudioSeconds: 1, pricePerHourUsd: -0.04 })).toThrow();
    expect(() =>
      computeCloudCost({
        usageAudioSeconds: 1,
        pricePerHourUsd: 0.04,
        chunkCount: 0,
        minBillableSec: 10,
      }),
    ).toThrow();
    expect(() =>
      computeCloudCost({
        usageAudioSeconds: 1,
        pricePerHourUsd: 0.04,
        minBillableSec: -1,
      }),
    ).toThrow();
  });
});

describe('S1 run metrics', () => {
  it('computes RTF, word count, repairs, script profile, language and cost', () => {
    const metrics = computeRunMetrics({
      transcript: transcript('English', [
        word('Hello', 0, 300_000),
        word('world', 300_000, 700_000),
        word('again', 1_200_000, 1_200_001),
      ]),
      audioDurationUs: 2_000_000,
      transcribeWallMs: 500,
      totalWallMs: 650,
      expectedLanguage: 'en',
      requestedLanguage: 'auto',
      usageAudioSeconds: 2,
      pricePerHourUsd: 0.04,
    });

    expect(metrics.rtf).toBe(0.25);
    expect(metrics.wordCount).toBe(3);
    expect(metrics.overlapOrOutOfOrderCount).toBe(0);
    expect(metrics.zeroDurationCount).toBe(0);
    expect(metrics.negativeDurationCount).toBe(0);
    expect(metrics.beyondAudioCount).toBe(0);
    expect(metrics.minWordDurationUs).toBe(1);
    expect(metrics.maxWordDurationUs).toBe(400_000);
    expect(metrics.repaired1UsCount).toBe(1);
    expect(metrics.repaired1UsRate).toBeCloseTo(1 / 3, 12);
    expect(metrics.language).toMatchObject({
      mode: 'auto',
      detectedLanguage: 'en',
      languageMatch: true,
    });
    expect(metrics.scriptProfile).toMatchObject({
      devanagariChars: 0,
      latinChars: 15,
      latinOnlyWords: 3,
      dominantScript: 'latin',
    });
    expect(metrics.chunkCount).toBe(1);
    expect(metrics.usageAudioSeconds).toBe(2);
    expect(metrics.costUsd).toBeCloseTo((2 / 3600) * 0.04, 12);
  });

  it('applies the per-chunk minimum billable floor in run metrics', () => {
    const metrics = computeRunMetrics({
      transcript: transcript('hi', []),
      audioDurationUs: 1_000_000,
      transcribeWallMs: 250,
      totalWallMs: 300,
      expectedLanguage: 'hinglish',
      requestedLanguage: 'auto',
      chunkCount: 2,
      usageAudioSeconds: 3,
      pricePerHourUsd: 0.04,
      minBillableSec: 10,
    });

    expect(metrics.chunkCount).toBe(2);
    expect(metrics.costUsd).toBeCloseTo((20 / 3600) * 0.04, 12);
  });

  it('counts timestamp overlaps, ordering, duration and audio-bound violations', () => {
    const metrics = computeRunMetrics({
      transcript: transcript('en', [
        word('a', 0, 100),
        word('b', 50, 100),
        word('c', 100, 100),
        word('d', 120, 100),
        word('e', 110, 130),
        word('f', 140, 141),
        word('g', 190, 250),
      ]),
      audioDurationUs: 200,
      transcribeWallMs: 1,
      totalWallMs: 1,
      expectedLanguage: 'en',
      requestedLanguage: 'auto',
    });

    expect(metrics.overlapOrOutOfOrderCount).toBe(2);
    expect(metrics.zeroDurationCount).toBe(1);
    expect(metrics.negativeDurationCount).toBe(1);
    expect(metrics.beyondAudioCount).toBe(1);
    expect(metrics.minWordDurationUs).toBe(-20);
    expect(metrics.maxWordDurationUs).toBe(100);
    expect(metrics.repaired1UsCount).toBe(1);
    expect(metrics.repaired1UsRate).toBeCloseTo(1 / 7, 12);
  });

  it('returns null RTF and durations for empty or zero-duration clips', () => {
    const metrics = computeRunMetrics({
      transcript: transcript('en', []),
      audioDurationUs: 0,
      transcribeWallMs: 100,
      totalWallMs: 120,
      expectedLanguage: 'en',
      requestedLanguage: 'auto',
    });

    expect(metrics.rtf).toBeNull();
    expect(metrics.wordCount).toBe(0);
    expect(metrics.minWordDurationUs).toBeNull();
    expect(metrics.maxWordDurationUs).toBeNull();
    expect(metrics.repaired1UsCount).toBe(0);
    expect(metrics.repaired1UsRate).toBe(0);
    expect(metrics.scriptProfile.dominantScript).toBe('none');
    expect(metrics.costUsd).toBeNull();
  });

  it('reports forced language runs separately and accepts Hinglish auto runs', () => {
    const forced = computeRunMetrics({
      transcript: transcript('hindi', [word('नमस्ते', 0, 100_000)]),
      audioDurationUs: 1_000_000,
      transcribeWallMs: 200,
      totalWallMs: 250,
      expectedLanguage: 'hi',
      requestedLanguage: 'hi',
    });
    const hinglish = computeRunMetrics({
      transcript: transcript('hindi', [word('नमस्ते', 0, 100_000)]),
      audioDurationUs: 1_000_000,
      transcribeWallMs: 200,
      totalWallMs: 250,
      expectedLanguage: 'hinglish',
      requestedLanguage: 'auto',
    });

    expect(forced.language).toMatchObject({
      mode: 'forced',
      detectedLanguage: 'hi',
      languageMatch: null,
    });
    expect(forced.scriptProfile.dominantScript).toBe('devanagari');
    expect(hinglish.language).toMatchObject({
      mode: 'auto',
      detectedLanguage: 'hi',
      languageMatch: true,
    });
  });
});
