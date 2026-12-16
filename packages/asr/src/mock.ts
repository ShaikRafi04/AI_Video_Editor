import { readFile } from 'node:fs/promises';
import { AveError, newId } from '@ave/schema';
import { parseTranscript, type Transcript } from './transcript.js';
import {
  validateTranscribeOptions,
  type TranscribeOptions,
  type Transcriber,
} from './transcriber.js';

/** Configuration for {@link MockTranscriber}; exactly one source is required. */
export interface MockTranscriberOptions {
  text?: string;
  fixturePath?: string;
  transcript?: Transcript;
  id?: string;
  wordDurationUs?: number;
  defaultLanguage?: string;
}

function optionsError(): AveError {
  return new AveError('E_INTERNAL', 'The mock transcriber configuration is invalid.', {
    reason: 'invalid mock options',
  });
}

function fixtureError(): AveError {
  return new AveError('E_INTERNAL', 'The transcription fixture could not be read.', {
    reason: 'fixture unavailable',
  });
}

function cancelled(): AveError {
  return new AveError('E_CANCELLED', 'The transcription was cancelled.');
}

/** Deterministic in-memory transcriber for CI and offline tests. */
export class MockTranscriber implements Transcriber {
  readonly id: string;
  private readonly text: string | undefined;
  private readonly fixturePath: string | undefined;
  private readonly override: Transcript | undefined;
  private readonly wordDurationUs: number;
  private readonly defaultLanguage: string;

  /** Create a transcriber from plain text, a UTF-8 fixture, or a transcript override. */
  constructor(options: MockTranscriberOptions = {}) {
    if (options === null || typeof options !== 'object') throw optionsError();
    const wordDurationUs = options.wordDurationUs ?? 500_000;
    const id = options.id ?? 'mock';
    const defaultLanguage = options.defaultLanguage ?? 'en';
    const modes = [options.text, options.fixturePath, options.transcript].filter(
      (value) => value !== undefined,
    ).length;
    if (
      modes !== 1 ||
      (options.text !== undefined && typeof options.text !== 'string') ||
      (options.fixturePath !== undefined &&
        (typeof options.fixturePath !== 'string' || options.fixturePath.trim() === '')) ||
      (options.id !== undefined && (typeof options.id !== 'string' || options.id.trim() === '')) ||
      (options.defaultLanguage !== undefined &&
        (typeof options.defaultLanguage !== 'string' || options.defaultLanguage.trim() === '')) ||
      !Number.isSafeInteger(wordDurationUs) ||
      wordDurationUs <= 0
    ) {
      throw optionsError();
    }
    this.id = id;
    this.text = options.text;
    this.fixturePath = options.fixturePath;
    this.override =
      options.transcript === undefined ? undefined : parseTranscript(options.transcript);
    this.wordDurationUs = wordDurationUs;
    this.defaultLanguage = defaultLanguage;
  }

  /** Produce the configured transcript, emitting progress 0 then 1. */
  async transcribe(options: TranscribeOptions): Promise<Transcript> {
    validateTranscribeOptions(options);
    if (options.signal.aborted) throw cancelled();
    options.onProgress(0);
    if (options.signal.aborted) throw cancelled();
    let transcript: Transcript;
    if (this.override !== undefined) {
      transcript = structuredClone(this.override);
    } else {
      let text = this.text;
      if (text === undefined) {
        try {
          text = await readFile(this.fixturePath ?? '', 'utf8');
        } catch {
          throw fixtureError();
        }
      }
      if (options.signal.aborted) throw cancelled();
      const words = text
        .replace(/^\uFEFF/, '')
        .split(/\s+/u)
        .filter((part) => part !== '')
        .map((part, index) => ({
          id: `w${String(index + 1).padStart(6, '0')}`,
          text: part,
          startUs: index * this.wordDurationUs,
          endUs: (index + 1) * this.wordDurationUs,
          confidence: null,
          speakerId: null,
        }));
      transcript = parseTranscript({
        id: options.transcriptId ?? newId('trn'),
        assetId: options.assetId,
        language: options.language === 'auto' ? this.defaultLanguage : options.language,
        engine: this.id,
        paramsHash: options.paramsHash,
        words,
        sentences: [],
      });
    }
    if (options.signal.aborted) throw cancelled();
    options.onProgress(1);
    return transcript;
  }
}
