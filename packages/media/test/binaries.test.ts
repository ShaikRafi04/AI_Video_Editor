import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveFfmpegPath, resolveFfprobePath } from '../src/binaries';

const ROOT = path.join('ave repo', '媒体 目录');
const binary = (name: string, os: string, arch: string): string =>
  path.join(ROOT, 'resources', 'bin', `${os}-${arch}`, 'ffmpeg', name);

describe('binary resolution', () => {
  it('resolves FFmpeg and FFprobe per platform, architecture and host default', () => {
    expect(resolveFfmpegPath({ repositoryRoot: ROOT, platform: 'win32', arch: 'x64' })).toBe(
      binary('ffmpeg.exe', 'windows', 'x64'),
    );
    expect(resolveFfprobePath({ repositoryRoot: ROOT, platform: 'win32', arch: 'arm64' })).toBe(
      binary('ffprobe.exe', 'windows', 'arm64'),
    );
    expect(resolveFfmpegPath({ repositoryRoot: ROOT, platform: 'linux', arch: 'arm64' })).toBe(
      binary('ffmpeg', 'linux', 'arm64'),
    );
    expect(resolveFfprobePath({ repositoryRoot: ROOT, platform: 'darwin', arch: 'x64' })).toBe(
      binary('ffprobe', 'darwin', 'x64'),
    );
    for (const resolved of [resolveFfmpegPath(), resolveFfprobePath()]) {
      expect(path.isAbsolute(resolved)).toBe(true);
      expect(resolved).toContain(path.join('resources', 'bin'));
      expect(/^ff(mpeg|probe)(\.exe)?$/.test(path.basename(resolved))).toBe(true);
    }
  });
});
