import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface BinaryPathOptions {
  repositoryRoot?: string;
  platform?: NodeJS.Platform;
  arch?: string;
}

/** Backwards-compatible alias of {@link BinaryPathOptions}. */
export type FfprobePathOptions = BinaryPathOptions;

/** Alias of {@link BinaryPathOptions} for the FFmpeg resolver. */
export type FfmpegPathOptions = BinaryPathOptions;

/** Absolute path of the pinned FFprobe binary under `resources/bin/<platform>-<arch>/ffmpeg`. */
export function resolveFfprobePath(options: BinaryPathOptions = {}): string {
  return resolveBinaryPath('ffprobe', options);
}

/** Absolute path of the pinned FFmpeg binary under `resources/bin/<platform>-<arch>/ffmpeg`. */
export function resolveFfmpegPath(options: BinaryPathOptions = {}): string {
  return resolveBinaryPath('ffmpeg', options);
}

function resolveBinaryPath(name: string, options: BinaryPathOptions): string {
  const repositoryRoot =
    options.repositoryRoot ??
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const platform = options.platform ?? process.platform;
  const operatingSystem = platform === 'win32' ? 'windows' : platform;
  const executable = platform === 'win32' ? `${name}.exe` : name;
  const arch = options.arch ?? process.arch;
  const base = path.join(repositoryRoot, 'resources', 'bin', `${operatingSystem}-${arch}`);
  return path.join(base, 'ffmpeg', executable);
}
