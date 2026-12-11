import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { firstNonEmptyLine, runCommand, type CommandResult } from './version.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const defaultBinRoot = path.join(repoRoot, 'resources', 'bin');

export const REQUIRED_FILTERS = [
  'subtitles',
  'loudnorm',
  'silencedetect',
  'trim',
  'atrim',
  'apad',
  'afade',
] as const;

export const REQUIRED_ENCODERS = ['libx264', 'aac'] as const;
export const OPTIONAL_ENCODERS = ['h264_nvenc', 'h264_qsv', 'h264_amf'] as const;

export interface CapabilityInput {
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  whisperAvailable: boolean;
  filtersOutput: string;
  encodersOutput: string;
  filtersCode: number | null;
  encodersCode: number | null;
  ffprobeVersion: string | null;
  whisperHelpCode: number | null;
}

export interface CapabilityReport {
  missing: string[];
  filters: string[];
  encoders: string[];
  optionalEncoders: string[];
  ffprobeVersion: string | null;
  whisperOk: boolean;
}

const FILTER_ROW = /^\s*[TSC.]{2,3}\s+([A-Za-z0-9_]+)\s+\S+->\S+/;
const ENCODER_ROW = /^\s*[VAS][FSXBD.]{5}\s+([A-Za-z0-9_]+)\s+/;

function tableNames(output: string, rowPattern: RegExp): Set<string> {
  const names = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const match = rowPattern.exec(line);
    if (match?.[1] !== undefined) names.add(match[1]);
  }
  return names;
}

function requiredNames<const T extends readonly string[]>(
  candidates: T,
  available: ReadonlySet<string>,
): T[number][] {
  return candidates.filter((name) => available.has(name));
}

/** Evaluate already-collected command output, keeping CLI checks testable offline. */
export function evaluateCapabilities(input: CapabilityInput): CapabilityReport {
  const filterNames =
    input.ffmpegAvailable && input.filtersCode === 0
      ? tableNames(input.filtersOutput, FILTER_ROW)
      : new Set<string>();
  const encoderNames =
    input.ffmpegAvailable && input.encodersCode === 0
      ? tableNames(input.encodersOutput, ENCODER_ROW)
      : new Set<string>();
  const filters = requiredNames(REQUIRED_FILTERS, filterNames);
  const encoders = requiredNames(REQUIRED_ENCODERS, encoderNames);
  const optionalEncoders = requiredNames(OPTIONAL_ENCODERS, encoderNames);
  const missing: string[] = [];

  if (!input.ffmpegAvailable) {
    missing.push('ffmpeg');
  } else {
    for (const name of REQUIRED_FILTERS) {
      if (!filters.includes(name)) missing.push(`ffmpeg filter: ${name}`);
    }
    for (const name of REQUIRED_ENCODERS) {
      if (!encoders.includes(name)) missing.push(`ffmpeg encoder: ${name}`);
    }
  }
  if (!input.ffprobeAvailable || !input.ffprobeVersion) missing.push('ffprobe');
  if (!input.whisperAvailable || input.whisperHelpCode !== 0) {
    missing.push('whisper.cpp --help');
  }

  return {
    missing,
    filters: [...filters],
    encoders: [...encoders],
    optionalEncoders: [...optionalEncoders],
    ffprobeVersion: input.ffprobeVersion,
    whisperOk: input.whisperAvailable && input.whisperHelpCode === 0,
  };
}

/** Format a human-readable report, including E_BINARY_MISSING on failure. */
export function formatReport(report: CapabilityReport): string {
  const lines = [
    `FFmpeg filters: ${report.filters.join(', ') || 'none'}`,
    `FFmpeg encoders: ${report.encoders.join(', ') || 'none'}`,
    `Optional hardware encoders: ${report.optionalEncoders.join(', ') || 'none'}`,
    `FFprobe: ${report.ffprobeVersion ?? 'missing'}`,
    `Whisper.cpp: ${report.whisperOk ? 'help OK' : 'missing or failed'}`,
  ];
  if (report.missing.length > 0) {
    lines.unshift(`E_BINARY_MISSING: ${report.missing.join('; ')}`);
  }
  return lines.join('\n');
}

export function platformId(): string {
  const operatingSystem = process.platform === 'win32' ? 'windows' : process.platform;
  return `${operatingSystem}-${process.arch}`;
}

function executable(name: string): string {
  return process.platform === 'win32' ? `${name}.exe` : name;
}

async function tryRun(command: string, args: readonly string[]): Promise<CommandResult | null> {
  try {
    return await runCommand(command, args, { timeoutMs: 30_000 });
  } catch {
    return null;
  }
}

function outputOf(result: CommandResult | null): string {
  if (!result) return '';
  return `${result.stdout}\n${result.stderr}`;
}

/** Run the installed binaries and evaluate their required capabilities. */
export async function checkBinaries(options: { binRoot?: string } = {}): Promise<CapabilityReport> {
  const binDirectory = path.join(options.binRoot ?? defaultBinRoot, platformId());
  const ffmpegPath = path.join(binDirectory, 'ffmpeg', executable('ffmpeg'));
  const ffprobePath = path.join(binDirectory, 'ffmpeg', executable('ffprobe'));
  const whisperPath = path.join(binDirectory, 'whisper.cpp', 'Release', executable('whisper-cli'));

  const ffmpegExists = existsSync(ffmpegPath);
  const filters = ffmpegExists ? await tryRun(ffmpegPath, ['-filters']) : null;
  const encoders = ffmpegExists ? await tryRun(ffmpegPath, ['-encoders']) : null;
  const ffprobe = existsSync(ffprobePath) ? await tryRun(ffprobePath, ['-version']) : null;
  const whisper = existsSync(whisperPath) ? await tryRun(whisperPath, ['--help']) : null;

  const ffmpegAvailable = ffmpegExists && filters !== null && encoders !== null;
  const ffprobeAvailable = ffprobe !== null && ffprobe.code === 0;
  const ffprobeVersion = ffprobeAvailable
    ? firstNonEmptyLine(ffprobe.stdout, ffprobe.stderr) || null
    : null;

  return evaluateCapabilities({
    ffmpegAvailable,
    ffprobeAvailable,
    whisperAvailable: whisper !== null,
    filtersOutput: outputOf(filters),
    encodersOutput: outputOf(encoders),
    filtersCode: filters?.code ?? null,
    encodersCode: encoders?.code ?? null,
    ffprobeVersion,
    whisperHelpCode: whisper?.code ?? null,
  });
}

/** CLI entry point. Returns the process exit code. */
export async function main(): Promise<number> {
  try {
    const report = await checkBinaries();
    console.log(formatReport(report));
    return report.missing.length === 0 ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  main().then((code) => {
    process.exitCode = code;
  });
}
