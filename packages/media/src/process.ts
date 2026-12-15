import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { AveError } from '@ave/schema';

const DEFAULT_STDERR_CAP_BYTES = 16_384;
const KILL_FALLBACK_MS = 2_000;

/** Target platform for a kill plan; defaults to the host. */
export interface KillTreeOptions {
  platform?: NodeJS.Platform;
  /** Absolute path to `taskkill.exe`; defaults to `<SystemRoot>\System32\taskkill.exe`. */
  taskkillPath?: string;
}

/** Planned way to terminate a process and, on Windows, its descendants. */
export type KillCommand =
  | { kind: 'taskkill'; command: string; args: string[] }
  | { kind: 'group-signal'; pid: number; signal: 'SIGKILL' };

/**
 * Build the kill plan for a pid without executing it. Windows uses `taskkill /T /F`
 * so the whole tree dies; POSIX signals the process group (negative pid), which
 * requires the child to be spawned `detached`. The Windows path uses `path.win32`
 * so it is identical on every host.
 */
export function buildKillCommand(pid: number, options: KillTreeOptions = {}): KillCommand {
  if ((options.platform ?? process.platform) === 'win32') {
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    const command = options.taskkillPath ?? path.win32.join(systemRoot, 'System32', 'taskkill.exe');
    return { kind: 'taskkill', command, args: ['/PID', String(pid), '/T', '/F'] };
  }
  return { kind: 'group-signal', pid: -pid, signal: 'SIGKILL' };
}

/**
 * Terminate a process and its descendants. Never rejects: cleanup paths must not
 * mask the triggering error. Dead, missing and invalid pids are no-ops. Spawn
 * children `detached` on POSIX so the group kill works.
 */
export async function killTree(pid: number, options: KillTreeOptions = {}): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  const plan = buildKillCommand(pid, options);
  if (plan.kind === 'group-signal') {
    try {
      process.kill(plan.pid, plan.signal);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== 'ESRCH' && code !== 'EPERM') return;
      try {
        process.kill(pid, plan.signal);
      } catch {
        // Already gone.
      }
    }
    return;
  }
  const exitCode = await runTaskkill(plan.command, plan.args);
  if (exitCode === 0 || exitCode === 128) return;
  try {
    process.kill(pid);
  } catch {
    // Already gone.
  }
}

export interface ProcessOptions {
  signal?: AbortSignal;
  cwd?: string;
  /** Receives every stdout line without the trailing `\n` or `\r\n`. */
  onStdoutLine?: (line: string) => void;
  /** Receives the spawned pid; useful for cancellation registries and tests. */
  onSpawn?: (pid: number) => void;
}

export interface ProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** Last 16 KiB of stderr, decoded as UTF-8. */
  stderrTail: string;
}

/**
 * Run a child process with an argument array (`shell: false`). Streams stdout
 * lines, caps stderr, and on abort kills the whole tree, waits for the child to
 * exit, then rejects `E_CANCELLED`. Non-zero exits resolve so callers can map codes.
 */
export function runProcess(
  command: string,
  args: readonly string[],
  options: ProcessOptions = {},
): Promise<ProcessResult> {
  const { signal, cwd, onStdoutLine, onSpawn } = options;
  if (signal?.aborted === true) return Promise.reject(cancelled());

  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(command, [...args], {
        ...(cwd === undefined ? {} : { cwd }),
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(mapSpawnError(error));
      return;
    }

    const pid = child.pid;
    const decoder = new StringDecoder('utf8');
    let stdoutBuffer = '';
    let stderr = Buffer.alloc(0);
    let settled = false;
    let aborted = false;
    let abortTimer: NodeJS.Timeout | undefined;

    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      if (abortTimer !== undefined) clearTimeout(abortTimer);
      signal?.removeEventListener('abort', onAbort);
      settle();
    };

    const onAbort = (): void => {
      aborted = true;
      if (pid !== undefined) void killTree(pid);
      abortTimer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(() => reject(cancelled()));
      }, KILL_FALLBACK_MS);
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuffer += decoder.write(chunk);
      let newline = stdoutBuffer.indexOf('\n');
      while (newline !== -1) {
        onStdoutLine?.(stdoutBuffer.slice(0, newline).replace(/\r$/, ''));
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        newline = stdoutBuffer.indexOf('\n');
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = Buffer.concat([stderr, chunk]);
      if (stderr.length > DEFAULT_STDERR_CAP_BYTES) {
        stderr = stderr.subarray(stderr.length - DEFAULT_STDERR_CAP_BYTES);
      }
    });

    child.on('error', (error: Error) => {
      finish(() => reject(aborted ? cancelled() : mapSpawnError(error)));
    });

    child.on('close', (exitCode: number | null, exitSignal: NodeJS.Signals | null) => {
      stdoutBuffer += decoder.end();
      if (stdoutBuffer !== '') onStdoutLine?.(stdoutBuffer.replace(/\r$/, ''));
      const stderrTail = stderr.toString('utf8');
      finish(() =>
        aborted ? reject(cancelled()) : resolve({ exitCode, signal: exitSignal, stderrTail }),
      );
    });

    if (pid !== undefined) {
      onSpawn?.(pid);
      if (signal?.aborted === true) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * Create a stateful parser for FFmpeg `-progress pipe:1` lines. Only integer
 * `out_time_us` values count (the legacy `out_time_ms` duplicates them and is
 * ignored). Progress is clamped to 0..1, strictly increasing, and never emitted
 * when `durationUs` is not positive.
 */
export function createProgressParser(
  durationUs: number,
  emit: (progress: number) => void,
): (line: string) => void {
  if (!Number.isFinite(durationUs) || durationUs <= 0) return () => {};
  let last = 0;
  return (line: string): void => {
    if (!line.startsWith('out_time_us=')) return;
    const raw = line.slice('out_time_us='.length).trim();
    if (!/^\d+$/.test(raw)) return;
    const microseconds = Number(raw);
    if (!Number.isSafeInteger(microseconds)) return;
    const progress = Math.min(1, microseconds / durationUs);
    if (progress <= last) return;
    last = progress;
    emit(progress);
  };
}

function cancelled(): AveError {
  return new AveError('E_CANCELLED', 'The process was cancelled.');
}

function mapSpawnError(error: unknown): AveError {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === 'ENOENT' || code === 'EACCES') {
    return new AveError('E_BINARY_MISSING', 'A required component is missing. Re-run setup.', {
      reason: 'process not found',
      cause: error,
    });
  }
  return new AveError('E_INTERNAL', 'A child process could not be started.', { cause: error });
}

/** Spawn `taskkill.exe` quietly and resolve its exit code; never rejects. */
function runTaskkill(command: string, args: readonly string[]): Promise<number | null> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(command, [...args], { shell: false, windowsHide: true, stdio: 'ignore' });
    } catch {
      resolve(null);
      return;
    }
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code));
  });
}
