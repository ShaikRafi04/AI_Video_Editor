import { describe, expect, it } from 'vitest';
import { parseLockFile } from '../src/lock.ts';

const FFMPEG = {
  name: 'ffmpeg',
  platform: 'windows-x64',
  url: 'https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip',
  sha256: 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd',
  archiveType: 'zip' as const,
  entries: [
    { from: 'ffmpeg-9.1-essentials_build/bin/ffmpeg.exe', to: 'ffmpeg.exe' },
    { from: 'ffmpeg-9.1-essentials_build/bin/ffprobe.exe', to: 'ffprobe.exe' },
  ],
};

const WHISPER = {
  name: 'whisper.cpp',
  platform: 'windows-x64',
  url: 'https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-x64.zip',
  sha256: 'ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b',
  archiveType: 'zip' as const,
  entries: [{ from: 'Release/', to: 'Release/' }],
};

describe('lock file schema', () => {
  it('accepts the reviewed FFmpeg and whisper.cpp entries', () => {
    const lock = parseLockFile({ schemaVersion: 1, binaries: [FFMPEG, WHISPER] });

    expect(lock.binaries.map((entry) => entry.name)).toEqual(['ffmpeg', 'whisper.cpp']);
  });

  it('rejects an entry without sha256', () => {
    expect(() =>
      parseLockFile({
        schemaVersion: 1,
        binaries: [{ ...FFMPEG, sha256: undefined }],
      }),
    ).toThrow(/sha256/);
  });

  it('rejects an unsupported archive type', () => {
    expect(() =>
      parseLockFile({
        schemaVersion: 1,
        binaries: [{ ...FFMPEG, archiveType: 'tar' }],
      }),
    ).toThrow(/archiveType/);
  });

  it('rejects path traversal in extraction entries', () => {
    expect(() =>
      parseLockFile({
        schemaVersion: 1,
        binaries: [
          {
            ...FFMPEG,
            entries: [{ from: 'ffmpeg.exe', to: '../ffmpeg.exe' }],
          },
        ],
      }),
    ).toThrow(/entries/);
  });

  it('rejects a directory mapping whose target is not a directory path', () => {
    expect(() =>
      parseLockFile({
        schemaVersion: 1,
        binaries: [
          {
            ...WHISPER,
            entries: [{ from: 'Release/', to: 'Release' }],
          },
        ],
      }),
    ).toThrow(/entries/);
  });
});
