import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { z as zod } from './zod.ts';

const RelativeArchivePath = zod
  .string()
  .min(1)
  .refine(
    (value) => !value.startsWith('/') && !value.includes('\\') && !value.split('/').includes('..'),
    'must be a relative POSIX path without ".." segments',
  );

export const ExtractEntrySchema = zod
  .object({
    from: RelativeArchivePath.describe('file or directory path inside the archive'),
    to: RelativeArchivePath.describe('target path relative to the binary install directory'),
  })
  .refine((entry) => entry.from.endsWith('/') === entry.to.endsWith('/'), {
    message: 'from and to must both name directories (end with "/") or both name files',
    path: ['to'],
  });

export const LockEntrySchema = zod.object({
  name: zod.string().regex(/^[a-z0-9][a-z0-9._-]*$/i),
  platform: zod.string().regex(/^[a-z0-9]+-[a-z0-9]+$/),
  url: zod.string().url(),
  sha256: zod.string().regex(/^[a-f0-9]{64}$/),
  archiveType: zod.literal('zip'),
  entries: zod.array(ExtractEntrySchema).min(1),
});

export const LockFileSchema = zod.object({
  schemaVersion: zod.literal(1),
  binaries: zod.array(LockEntrySchema).min(1),
});

export type ExtractEntry = z.infer<typeof ExtractEntrySchema>;
export type LockEntry = z.infer<typeof LockEntrySchema>;
export type LockFile = z.infer<typeof LockFileSchema>;

function displayPath(filePath: string): string {
  const relative = path.relative(process.cwd(), filePath);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative)
    ? relative
    : path.basename(filePath);
}

/** Parse and validate lock.json data. */
export function parseLockFile(value: unknown): LockFile {
  const result = LockFileSchema.safeParse(value);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid lock file: ${details}`);
  }
  return result.data;
}

/** Read and validate lock.json from disk. */
export async function loadLockFile(filePath: string): Promise<LockFile> {
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      throw new Error(`Lock file not found: ${displayPath(filePath)}`);
    }
    throw error;
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON in lock file: ${displayPath(filePath)}`);
  }
  return parseLockFile(value);
}
