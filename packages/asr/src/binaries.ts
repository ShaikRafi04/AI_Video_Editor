import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Options for {@link resolveWhisperCppPath}. */
export interface WhisperCppPathOptions {
  repositoryRoot?: string;
  platform?: NodeJS.Platform;
  arch?: string;
}

/**
 * Absolute path of the pinned `whisper-cli` under
 * `resources/bin/<windows|os>-<arch>/whisper.cpp/Release`.
 */
export function resolveWhisperCppPath(options: WhisperCppPathOptions = {}): string {
  const root = options.repositoryRoot ?? findRepositoryRoot();
  const platform = options.platform ?? process.platform;
  const operatingSystem = platform === 'win32' ? 'windows' : platform;
  const executable = platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli';
  return path.join(
    root,
    'resources',
    'bin',
    `${operatingSystem}-${options.arch ?? process.arch}`,
    'whisper.cpp',
    'Release',
    executable,
  );
}

function findRepositoryRoot(): string {
  let directory = path.dirname(fileURLToPath(import.meta.url));
  while (true) {
    if (existsSync(path.join(directory, 'pnpm-workspace.yaml'))) return directory;
    const parent = path.dirname(directory);
    if (parent === directory) return process.cwd();
    directory = parent;
  }
}
