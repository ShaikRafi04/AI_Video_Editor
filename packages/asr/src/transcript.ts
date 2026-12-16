import { AveError, Transcript as TranscriptSchema } from '@ave/schema';
import { z } from 'zod';

/** Validated transcript artifact; word times are integer microseconds. */
export type Transcript = z.infer<typeof TranscriptSchema>;

const MESSAGE = 'Transcription failed (provider/local). Try another provider or model.';

function invalid(): AveError {
  return new AveError('E_ASR_FAILED', MESSAGE, { reason: 'invalid transcript' });
}

function isUs(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Validate the schema and strict word/sentence invariants; never leaks raw input. */
export function parseTranscript(input: unknown): Transcript {
  const parsed = TranscriptSchema.safeParse(input);
  if (!parsed.success) throw invalid();
  const transcript = parsed.data;
  const wordIds = new Set<string>();
  let previousEnd = 0;
  for (const word of transcript.words) {
    if (
      word.id.trim() === '' ||
      wordIds.has(word.id) ||
      !isUs(word.startUs) ||
      !isUs(word.endUs) ||
      word.endUs <= word.startUs ||
      word.startUs < previousEnd
    ) {
      throw invalid();
    }
    wordIds.add(word.id);
    previousEnd = word.endUs;
    if (
      word.confidence !== null &&
      (!Number.isFinite(word.confidence) || word.confidence < 0 || word.confidence > 1)
    ) {
      throw invalid();
    }
  }
  const sentenceIds = new Set<string>();
  let previousLast = -1;
  for (const sentence of transcript.sentences) {
    if (
      sentenceIds.has(sentence.id) ||
      sentence.firstWord > sentence.lastWord ||
      sentence.lastWord >= transcript.words.length ||
      sentence.firstWord <= previousLast
    ) {
      throw invalid();
    }
    sentenceIds.add(sentence.id);
    previousLast = sentence.lastWord;
  }
  return transcript;
}

/** Assert that `input` is a valid transcript. */
export function assertTranscript(input: unknown): asserts input is Transcript {
  parseTranscript(input);
}
