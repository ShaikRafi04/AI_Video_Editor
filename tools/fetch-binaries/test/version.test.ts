import { describe, expect, it } from 'vitest';
import { versionCommandFor } from '../src/version.ts';

describe('version commands', () => {
  it('uses the version flag for whisper.cpp so the output has no staging path', () => {
    const command = versionCommandFor('whisper.cpp', 'installed');

    expect(command.args).toEqual(['--version']);
    expect(command.command).toContain('whisper-cli');
  });
});
