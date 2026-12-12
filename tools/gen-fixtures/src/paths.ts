import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function platformId(): string {
  const operatingSystem = process.platform === 'win32' ? 'windows' : process.platform;
  return `${operatingSystem}-${process.arch}`;
}

function executable(name: string): string {
  return process.platform === 'win32' ? `${name}.exe` : name;
}

const ffmpegDirectory = path.join(repoRoot, 'resources', 'bin', platformId(), 'ffmpeg');
export const FFMPEG_PATH = path.join(ffmpegDirectory, executable('ffmpeg'));
export const FFPROBE_PATH = path.join(ffmpegDirectory, executable('ffprobe'));

/** True when the pinned FFmpeg/FFprobe binaries are installed. */
export function binariesAvailable(): boolean {
  return existsSync(FFMPEG_PATH) && existsSync(FFPROBE_PATH);
}

/** Fail early with the T-004 remediation command when the pinned binaries are missing. */
export function assertBinaries(): void {
  if (!binariesAvailable()) {
    throw new Error('FFmpeg/FFprobe not found in resources/bin; run pnpm tools:fetch first.');
  }
}
