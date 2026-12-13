import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProbeSchema, type ProbeResult } from '../../gen-fixtures/src/types.ts';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function platformId(): string {
  const operatingSystem = process.platform === 'win32' ? 'windows' : process.platform;
  return `${operatingSystem}-${process.arch}`;
}

function executable(name: string): string {
  return process.platform === 'win32' ? `${name}.exe` : name;
}

const ffmpegDirectory = path.join(REPO_ROOT, 'resources', 'bin', platformId(), 'ffmpeg');
export const FFMPEG_PATH = path.join(ffmpegDirectory, executable('ffmpeg'));
export const FFPROBE_PATH = path.join(ffmpegDirectory, executable('ffprobe'));

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface BufferCommandResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

export interface CommandOptions {
  cwd?: string;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

/** Keep diagnostics free of the developer's home directory and repo path. */
export function sanitizeDiagnostic(text: string): string {
  return text.split(REPO_ROOT).join('<repo>').split(homedir()).join('<home>').trim().slice(0, 2000);
}

/** Run a child process with an argument array; shell execution is never used. */
export function runProcess(
  command: string,
  args: readonly string[],
  options: CommandOptions = {},
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Command timed out: ${path.basename(command)}`));
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** Same as runProcess, but captures binary stdout for raw PCM decoding. */
export function runProcessBuffer(
  command: string,
  args: readonly string[],
  options: CommandOptions = {},
): Promise<BufferCommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Command timed out: ${path.basename(command)}`));
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    child.stdout?.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(chunks), stderr });
    });
  });
}

/** Fail early with the T-004 remediation command when the pinned binaries are missing. */
export function assertBinaries(): void {
  if (!existsSync(FFMPEG_PATH) || !existsSync(FFPROBE_PATH)) {
    throw new Error('FFmpeg/FFprobe not found in resources/bin; run pnpm tools:fetch first.');
  }
}

export async function runFfmpeg(
  args: readonly string[],
  options: CommandOptions = {},
): Promise<CommandResult> {
  const result = await runProcess(FFMPEG_PATH, args, options);
  if (result.code !== 0) {
    throw new Error(`FFmpeg failed (exit ${result.code}): ${sanitizeDiagnostic(result.stderr)}`);
  }
  return result;
}

export async function runFfprobe(
  args: readonly string[],
  options: CommandOptions = {},
): Promise<CommandResult> {
  const result = await runProcess(FFPROBE_PATH, args, options);
  if (result.code !== 0) {
    throw new Error(`FFprobe failed (exit ${result.code}): ${sanitizeDiagnostic(result.stderr)}`);
  }
  return result;
}

export async function probeMedia(filePath: string): Promise<ProbeResult> {
  const result = await runFfprobe([
    '-v',
    'error',
    '-print_format',
    'json',
    '-show_streams',
    '-show_format',
    filePath,
  ]);
  const parsed: unknown = JSON.parse(result.stdout);
  return ProbeSchema.parse(parsed);
}

/** Decoded video frame count; deterministic and independent of container metadata. */
export async function countVideoFrames(filePath: string): Promise<number> {
  const result = await runFfprobe([
    '-v',
    'error',
    '-count_frames',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=nb_read_frames',
    '-of',
    'default=nokey=1:noprint_wrappers=1',
    filePath,
  ]);
  const value = Number(result.stdout.trim());
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`FFprobe did not report a frame count for ${path.basename(filePath)}`);
  }
  return value;
}

/** Decode all audio to interleaved stereo PCM; byte length / 4 is the exact sample count. */
export async function decodePcm(filePath: string): Promise<Buffer> {
  const result = await runProcessBuffer(FFMPEG_PATH, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    filePath,
    '-map',
    '0:a:0',
    '-vn',
    '-f',
    's16le',
    '-acodec',
    'pcm_s16le',
    '-ac',
    '2',
    '-ar',
    '48000',
    '-',
  ]);
  if (result.code !== 0) {
    throw new Error(
      `FFmpeg PCM decode failed (exit ${result.code}): ${sanitizeDiagnostic(result.stderr)}`,
    );
  }
  return result.stdout;
}

/** `signalstats,metadata=print` output for flash detection. */
export async function collectSignalStats(filePath: string): Promise<string> {
  const result = await runFfmpeg([
    '-hide_banner',
    '-nostats',
    '-loglevel',
    'info',
    '-i',
    filePath,
    '-map',
    '0:v:0',
    '-an',
    '-vf',
    'signalstats,metadata=print',
    '-f',
    'null',
    '-',
  ]);
  return `${result.stdout}\n${result.stderr}`;
}
