import { describe, expect, it } from 'vitest';
import {
  evaluateCapabilities,
  formatReport,
  REQUIRED_ENCODERS,
  REQUIRED_FILTERS,
  type CapabilityInput,
} from '../src/check.ts';

function filterRow(name: string): string {
  return ` .. ${name.padEnd(18)} A->A       fixture filter`;
}

function encoderRow(name: string): string {
  return ` V....D ${name.padEnd(18)} fixture encoder`;
}

function filtersTable(names: readonly string[]): string {
  return [
    'Filters:',
    '  T.. = Timeline support',
    '  .S. = Slice threading',
    ' ------',
    ...names.map(filterRow),
  ].join('\n');
}

function encodersTable(names: readonly string[]): string {
  return [
    'Encoders:',
    ' V..... = Video',
    ' A..... = Audio',
    ' ------',
    ...names.map(encoderRow),
  ].join('\n');
}

function fullInput(): CapabilityInput {
  return {
    ffmpegAvailable: true,
    ffprobeAvailable: true,
    whisperAvailable: true,
    filtersOutput: filtersTable(REQUIRED_FILTERS),
    encodersOutput: encodersTable(REQUIRED_ENCODERS),
    filtersCode: 0,
    encodersCode: 0,
    ffprobeVersion: 'ffprobe version 9.1',
    whisperHelpCode: 0,
  };
}

describe('binary capability checks', () => {
  it('passes when all required capabilities are present', () => {
    const report = evaluateCapabilities(fullInput());

    expect(report.missing).toEqual([]);
    expect(report.filters).toEqual(REQUIRED_FILTERS);
    expect(report.encoders).toEqual(REQUIRED_ENCODERS);
    expect(formatReport(report)).toContain('Optional hardware encoders: none');
  });

  it('reports optional hardware encoders when present', () => {
    const input = fullInput();
    input.encodersOutput = encodersTable([...REQUIRED_ENCODERS, 'h264_nvenc', 'h264_qsv']);

    const report = evaluateCapabilities(input);

    expect(report.missing).toEqual([]);
    expect(report.optionalEncoders).toEqual(['h264_nvenc', 'h264_qsv']);
    expect(formatReport(report)).toContain('h264_nvenc, h264_qsv');
  });

  it('lists missing filters and encoders with E_BINARY_MISSING', () => {
    const input = fullInput();
    input.filtersOutput = filtersTable(REQUIRED_FILTERS.filter((name) => name !== 'subtitles'));
    input.encodersOutput = encodersTable(REQUIRED_ENCODERS.filter((name) => name !== 'libx264'));

    const report = evaluateCapabilities(input);
    const output = formatReport(report);

    expect(report.missing).toContain('ffmpeg filter: subtitles');
    expect(report.missing).toContain('ffmpeg encoder: libx264');
    expect(output).toContain('E_BINARY_MISSING');
  });

  it('ignores capability names that only appear outside the table rows', () => {
    const input = fullInput();
    input.filtersOutput = `${filtersTable(
      REQUIRED_FILTERS.filter((name) => name !== 'subtitles'),
    )}\n .. ass               V->V       Render ASS subtitles onto input video.`;
    input.encodersOutput = `${encodersTable([
      ...REQUIRED_ENCODERS.filter((name) => name !== 'libx264'),
      'libx264rgb',
      'h264_nvenc',
    ])}\n configuration: --enable-libx264 --enable-aac --enable-h264_qsv`;

    const report = evaluateCapabilities(input);

    expect(report.missing).toContain('ffmpeg filter: subtitles');
    expect(report.missing).toContain('ffmpeg encoder: libx264');
    expect(report.filters).not.toContain('subtitles');
    expect(report.encoders).toEqual(['aac']);
    expect(report.optionalEncoders).toEqual(['h264_nvenc']);
  });

  it('does not trust table rows when the command exited non-zero', () => {
    const failedFilters = fullInput();
    failedFilters.filtersCode = 1;
    const filterReport = evaluateCapabilities(failedFilters);

    expect(filterReport.filters).toEqual([]);
    expect(filterReport.missing).toEqual(
      expect.arrayContaining(REQUIRED_FILTERS.map((name) => `ffmpeg filter: ${name}`)),
    );
    expect(filterReport.encoders).toEqual(REQUIRED_ENCODERS);

    const failedEncoders = fullInput();
    failedEncoders.encodersCode = 1;
    const encoderReport = evaluateCapabilities(failedEncoders);

    expect(encoderReport.encoders).toEqual([]);
    expect(encoderReport.missing).toEqual(
      expect.arrayContaining(REQUIRED_ENCODERS.map((name) => `ffmpeg encoder: ${name}`)),
    );
    expect(encoderReport.filters).toEqual(REQUIRED_FILTERS);
  });

  it('fails when ffprobe or whisper help is unavailable', () => {
    const input = fullInput();
    input.ffprobeAvailable = false;
    input.ffprobeVersion = null;
    input.whisperHelpCode = 1;

    const report = evaluateCapabilities(input);

    expect(report.missing).toContain('ffprobe');
    expect(report.missing).toContain('whisper.cpp --help');
  });
});
