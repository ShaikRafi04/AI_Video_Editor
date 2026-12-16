import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AveError } from '@ave/schema';
import { z } from 'zod';
import { resolveWhisperCppPath } from './binaries.js';
import { runProcess } from './process.js';
import type { Transcript } from './transcript.js';
import {
  validateTranscribeOptions,
  type TranscribeOptions,
  type Transcriber,
} from './transcriber.js';
import { parseWhisperJson } from './whisper-json.js';

const MESSAGE = 'Transcription failed (provider/local). Try another provider or model.';
const PROGRESS_PATTERN =
  /whisper_print_progress_callback(?:\.[A-Za-z0-9_-]+)?:\s*progress\s*=\s*(\d{1,3})%/;
const CLEANUP_RETRIES = 5;

const OptionsSchema = z.object({
  modelPath: z.string().refine((value) => value.trim() !== ''),
  binaryPath: z
    .string()
    .refine((value) => value.trim() !== '')
    .optional(),
  id: z
    .string()
    .refine((value) => value.trim() !== '')
    .optional(),
});

/** Configuration for {@link WhisperCppTranscriber}. */
export interface WhisperCppTranscriberOptions {
  /** Path to a GGML model file; required, with no built-in machine path. */
  modelPath: string;
  /** Path to `whisper-cli`; defaults to {@link resolveWhisperCppPath}. */
  binaryPath?: string;
  /** Provider id recorded on transcripts; defaults to `'whisper.cpp'`. */
  id?: string;
}

function optionsError(): AveError {
  return new AveError('E_INTERNAL', 'The whisper.cpp configuration is invalid.', {
    reason: 'invalid whisper options',
  });
}

function audioMissing(): AveError {
  return new AveError('E_MEDIA_MISSING', 'The audio file could not be found.', {
    reason: 'audio file missing',
  });
}

function binaryMissing(reason: string): AveError {
  return new AveError('E_BINARY_MISSING', 'A required component is missing. Re-run setup.', {
    reason,
  });
}

function cancelled(): AveError {
  return new AveError('E_CANCELLED', 'The transcription was cancelled.');
}

function asrFailed(reason: string): AveError {
  return new AveError('E_ASR_FAILED', MESSAGE, { reason });
}

/**
 * Build the verified `whisper-cli` argv: `-m`, `-f`, `-l`, `-ojf`, `-of` and `-pp`.
 * Only flags present in `docs/notes/whisper-help.txt` are used (no `--vad`, no `-np`).
 */
export function buildWhisperArgs(options: {
  modelPath: string;
  audioPath: string;
  language: string | 'auto';
  outputBase: string;
}): string[] {
  return [
    '-m',
    options.modelPath,
    '-f',
    options.audioPath,
    '-l',
    options.language,
    '-ojf',
    '-of',
    options.outputBase,
    '-pp',
  ];
}

/**
 * Parse a whisper.cpp `-pp` progress line such as
 * `whisper_print_progress_callback.123: progress = 82%` into `0.82`.
 * Bare and dotted callback names are accepted; anything outside `0..100` is `null`.
 */
export function parseWhisperProgressLine(line: string): number | null {
  const match = PROGRESS_PATTERN.exec(line);
  if (match?.[1] === undefined) return null;
  const percent = Number(match[1]);
  if (!Number.isInteger(percent) || percent < 0 || percent > 100) return null;
  return percent / 100;
}

/** Local whisper.cpp transcriber that writes `-ojf` JSON into a private temp directory. */
export class WhisperCppTranscriber implements Transcriber {
  readonly id: string;
  private readonly modelPath: string;
  private readonly binaryPath: string;

  /** Validate and store the model, binary and provider id. */
  constructor(options: WhisperCppTranscriberOptions) {
    const parsed = OptionsSchema.safeParse(options);
    if (!parsed.success) throw optionsError();
    this.modelPath = parsed.data.modelPath;
    this.binaryPath = parsed.data.binaryPath ?? resolveWhisperCppPath();
    this.id = parsed.data.id ?? 'whisper.cpp';
  }

  /** Transcribe one 16 kHz mono WAV, mapping every failure to a fixed PRD 12.4 error. */
  async transcribe(options: TranscribeOptions): Promise<Transcript> {
    validateTranscribeOptions(options);
    if (options.signal.aborted) throw cancelled();
    await requireFile(options.audioPath, audioMissing());
    await requireFile(this.modelPath, binaryMissing('model not found'));
    await requireFile(this.binaryPath, binaryMissing('whisper-cli not found'));
    if (options.signal.aborted) throw cancelled();

    const tempDir = await createWorkspace();
    try {
      const outputBase = path.join(tempDir, 'transcript');
      const args = buildWhisperArgs({
        modelPath: this.modelPath,
        audioPath: options.audioPath,
        language: options.language,
        outputBase,
      });
      let reported = 0;
      const report = (line: string): void => {
        const value = parseWhisperProgressLine(line);
        if (value === null) return;
        const capped = Math.min(value, 0.99);
        if (capped <= reported) return;
        reported = capped;
        options.onProgress(capped);
      };
      options.onProgress(0);
      const result = await runProcess(this.binaryPath, args, {
        signal: options.signal,
        onStdoutLine: report,
        onStderrLine: report,
      });
      if (result.exitCode !== 0) throw asrFailed(`whisper exit ${result.exitCode}`);
      if (options.signal.aborted) throw cancelled();

      let raw: string;
      try {
        raw = await readFile(`${outputBase}.json`, 'utf8');
      } catch {
        throw asrFailed('missing whisper output');
      }
      if (options.signal.aborted) throw cancelled();

      let payload: unknown;
      try {
        payload = JSON.parse(raw);
      } catch {
        throw asrFailed('invalid whisper json');
      }
      const transcript = parseWhisperJson(payload, {
        requestedLanguage: options.language,
        assetId: options.assetId,
        paramsHash: options.paramsHash,
        engine: this.id,
        ...(options.transcriptId === undefined ? {} : { transcriptId: options.transcriptId }),
      });
      if (options.signal.aborted) throw cancelled();
      options.onProgress(1);
      return transcript;
    } catch (error) {
      throw mapError(error);
    } finally {
      await removeTempDir(tempDir);
    }
  }
}

/** Check that a path is an existing regular file; otherwise throw the supplied error. */
async function requireFile(file: string, error: AveError): Promise<void> {
  const info = await stat(file).catch(() => null);
  if (info?.isFile() !== true) throw error;
}

/** Create the unique whisper workspace inside the OS temp directory. */
async function createWorkspace(): Promise<string> {
  try {
    return await mkdtemp(path.join(tmpdir(), 'ave-whisper-'));
  } catch {
    throw new AveError('E_INTERNAL', 'The transcription workspace could not be created.', {
      reason: 'workspace unavailable',
    });
  }
}

/** Map raw spawn failures to `E_BINARY_MISSING`; every other error passes through. */
function mapError(error: unknown): Error {
  if (error instanceof Error) {
    if (error instanceof AveError) return error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'EACCES') return binaryMissing('process not found');
    return error;
  }
  return new AveError('E_INTERNAL', 'The transcription failed unexpectedly.');
}

/** Remove the workspace without masking the triggering error, retrying Windows locks. */
async function removeTempDir(directory: string): Promise<void> {
  for (let attempt = 0; attempt < CLEANUP_RETRIES; attempt += 1) {
    try {
      await rm(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if ((code !== 'EPERM' && code !== 'EBUSY') || attempt === CLEANUP_RETRIES - 1) return;
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
}
