import path from 'node:path';

export interface BinDirectoryOptions {
  readonly isPackaged: boolean;
  readonly resourcesPath: string;
  readonly appPath: string;
}

/**
 * Resolves the directory that holds the pinned FFmpeg/FFprobe/whisper binaries.
 * A packaged app uses electron-builder's `extraResources` copy at
 * `process.resourcesPath/bin`; development uses the repository `resources/bin`.
 */
export function resolveBinDirectory(options: BinDirectoryOptions): string {
  if (options.isPackaged) {
    return path.join(options.resourcesPath, 'bin');
  }

  return path.resolve(options.appPath, '..', '..', 'resources', 'bin');
}
