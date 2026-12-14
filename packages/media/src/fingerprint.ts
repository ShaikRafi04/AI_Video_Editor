import { createHash, type Hash } from 'node:crypto';
import { createReadStream, type Stats } from 'node:fs';
import { stat } from 'node:fs/promises';
import { AveError } from '@ave/schema';

const WINDOW_BYTES = 1024 * 1024;
const WHOLE_FILE_BELOW = 3 * WINDOW_BYTES;
const READ_CHUNK_BYTES = 64 * 1024;

export interface FullHashOptions {
  signal?: AbortSignal;
  /** Receives monotonically non-decreasing fractions from 0 to 1. */
  onProgress?: (progress: number) => void;
}

/**
 * Compute the quick media fingerprint as lowercase SHA-256 hex over the UTF-8
 * decimal file size, followed by the file content:
 * - files under 3 MiB: the whole file;
 * - larger files: the first, middle and last 1 MiB windows in that order. The
 *   middle window starts at `floor((size - 1 MiB) / 2)`, so the three windows
 *   never overlap.
 *
 * The file is streamed in bounded chunks and never loaded whole. Only sampled
 * bytes affect the result, so edits in the gaps between windows are not
 * detected by design; use {@link fullHash} when every byte must be covered.
 */
export async function fingerprint(filePath: string): Promise<string> {
  const size = await fileSize(filePath, undefined);
  const hash = createHash('sha256').update(String(size), 'utf8');
  if (size < WHOLE_FILE_BELOW) {
    await hashRange(hash, filePath, 0, size, undefined);
  } else {
    const middleStart = Math.floor((size - WINDOW_BYTES) / 2);
    for (const start of [0, middleStart, size - WINDOW_BYTES]) {
      await hashRange(hash, filePath, start, start + WINDOW_BYTES, undefined);
    }
  }
  return hash.digest('hex');
}

/**
 * Stream a SHA-256 hash of every byte in the file. Reports progress as a
 * fraction from 0 to 1 and rejects with `E_CANCELLED` when aborted.
 */
export async function fullHash(filePath: string, options: FullHashOptions = {}): Promise<string> {
  const { signal, onProgress } = options;
  throwIfAborted(signal);
  const size = await fileSize(filePath, signal);
  const hash = createHash('sha256');
  let bytesRead = 0;
  onProgress?.(0);
  await hashRange(hash, filePath, 0, size, signal, (length) => {
    bytesRead += length;
    onProgress?.(Math.min(1, bytesRead / size));
  });
  throwIfAborted(signal);
  onProgress?.(1);
  return hash.digest('hex');
}

async function fileSize(filePath: string, signal: AbortSignal | undefined): Promise<number> {
  throwIfAborted(signal);
  let info: Stats;
  try {
    info = await stat(filePath);
  } catch (error) {
    throw asAveError(error, signal);
  }
  throwIfAborted(signal);
  if (!info.isFile()) {
    throw new AveError('E_MEDIA_UNSUPPORTED', 'This file cannot be read.', {
      reason: 'not a regular file',
    });
  }
  return info.size;
}

async function hashRange(
  hash: Hash,
  filePath: string,
  start: number,
  endExclusive: number,
  signal: AbortSignal | undefined,
  onChunk?: (length: number) => void,
): Promise<void> {
  if (endExclusive <= start) return;
  const stream = createReadStream(filePath, {
    start,
    end: endExclusive - 1,
    highWaterMark: READ_CHUNK_BYTES,
    ...(signal === undefined ? {} : { signal }),
  });
  try {
    for await (const chunk of stream) {
      throwIfAborted(signal);
      hash.update(chunk as Buffer);
      onChunk?.((chunk as Buffer).length);
    }
  } catch (error) {
    throw asAveError(error, signal);
  } finally {
    stream.destroy();
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new AveError('E_CANCELLED', 'File hashing was cancelled.');
  }
}

function asAveError(error: unknown, signal: AbortSignal | undefined): AveError {
  if (error instanceof AveError) return error;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (
    signal?.aborted === true ||
    code === 'ABORT_ERR' ||
    (error instanceof Error && error.name === 'AbortError')
  ) {
    return new AveError('E_CANCELLED', 'File hashing was cancelled.');
  }
  if (code === 'ENOENT') {
    return new AveError('E_MEDIA_MISSING', 'The source file could not be found.', {
      cause: error,
    });
  }
  if (code === 'EACCES' || code === 'EPERM' || code === 'EISDIR') {
    return new AveError('E_MEDIA_UNSUPPORTED', 'This file cannot be read.', {
      reason: 'file is not readable',
      cause: error,
    });
  }
  return new AveError('E_INTERNAL', 'The file could not be hashed.', { cause: error });
}
