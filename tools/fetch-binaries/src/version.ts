import { spawn } from 'node:child_process';
import path from 'node:path';

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Run a command with an argument array; shell invocation is never used. */
export function runCommand(
  command: string,
  args: readonly string[],
  options: { timeoutMs?: number } = {},
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = options.timeoutMs
      ? setTimeout(() => {
          child.kill();
        }, options.timeoutMs)
      : undefined;

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** Return the first non-empty, trimmed line from the supplied outputs. */
export function firstNonEmptyLine(...texts: string[]): string {
  for (const text of texts) {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) return trimmed;
    }
  }
  return '';
}

function executable(name: string): string {
  return process.platform === 'win32' ? `${name}.exe` : name;
}

/** Resolve the supported version command for a fetched binary. */
export function versionCommandFor(
  name: string,
  installDir: string,
): { command: string; args: string[] } {
  if (name === 'ffmpeg') {
    return { command: path.join(installDir, executable('ffmpeg')), args: ['-version'] };
  }
  if (name === 'whisper.cpp') {
    return {
      command: path.join(installDir, 'Release', executable('whisper-cli')),
      args: ['--version'],
    };
  }
  throw new Error(`No version command configured for ${name}`);
}

/** Run the binary's version/help command and return its first reported line. */
export async function readReportedVersion(name: string, installDir: string): Promise<string> {
  const { command, args } = versionCommandFor(name, installDir);
  const result = await runCommand(command, args, { timeoutMs: 30_000 });
  if (result.code !== 0) {
    throw new Error(`${name} version command failed with exit code ${result.code}`);
  }
  const line = firstNonEmptyLine(result.stdout, result.stderr);
  if (!line) throw new Error(`${name} did not report a version`);
  return line;
}
