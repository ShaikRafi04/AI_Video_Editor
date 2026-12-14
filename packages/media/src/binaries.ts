import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface FfprobePathOptions {
  repositoryRoot?: string;
  platform?: NodeJS.Platform;
  arch?: string;
}

/** Absolute path of the pinned FFprobe binary under `resources/bin/<platform>-<arch>/ffmpeg`. */
export function resolveFfprobePath(options: FfprobePathOptions = {}): string {
  const repositoryRoot =
    options.repositoryRoot ??
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const platform = options.platform ?? process.platform;
  const operatingSystem = platform === 'win32' ? 'windows' : platform;
  const executable = platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
  const arch = options.arch ?? process.arch;
  const base = path.join(repositoryRoot, 'resources', 'bin', `${operatingSystem}-${arch}`);
  return path.join(base, 'ffmpeg', executable);
}
