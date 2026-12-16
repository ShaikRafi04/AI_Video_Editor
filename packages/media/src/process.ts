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
  /** Last stderr bytes retained (16 KiB by default), decoded as UTF-8. */
  stderrTail: string;
}

/** Options for {@link runBinaryStream}. */
export interface BinaryStreamOptions {
  signal?: AbortSignal;
  cwd?: string;
  /** Receives every stdout chunk as raw bytes; no UTF-8 decoding or line splitting. */
  onStdoutChunk: (chunk: Buffer) => void;
  /** Receives the spawned pid; useful for cancellation registries and tests. */
  onSpawn?: (pid: number) => void;
  /** Maximum stderr bytes retained (the last N); defaults to 16 KiB. */
  stderrCapBytes?: number;
}

/**
 * Run a child process with an argument array (`shell: false`) and stream its raw
 * stdout bytes. Abort, stderr capping and exit handling are identical to
 * {@link runProcess}; non-zero exits resolve so callers can map codes.
 */
export function runBinaryStream(
  command: string,
  args: readonly string[],
  options: BinaryStreamOptions,
): Promise<ProcessResult> {
  return runChild(command, args, {
    signal: options.signal,
    cwd: options.cwd,
    onSpawn: options.onSpawn,
    stderrCapBytes: options.stderrCapBytes,
    onStdoutChunk: options.onStdoutChunk,
    onStdoutEnd: undefined,
  });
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
  const decoder = new StringDecoder('utf8');
  let stdoutBuffer = '';
  const onStdoutChunk = (chunk: Buffer): void => {
    stdoutBuffer += decoder.write(chunk);
    let newline = stdoutBuffer.indexOf('\n');
    while (newline !== -1) {
      options.onStdoutLine?.(stdoutBuffer.slice(0, newline).replace(/\r$/, ''));
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      newline = stdoutBuffer.indexOf('\n');
    }
  };
  const flushStdout = (): void => {
    stdoutBuffer += decoder.end();
    if (stdoutBuffer !== '') options.onStdoutLine?.(stdoutBuffer.replace(/\r$/, ''));
  };
  return runChild(command, args, {
    signal: options.signal,
    cwd: options.cwd,
    onSpawn: options.onSpawn,
    stderrCapBytes: undefined,
    onStdoutChunk,
    onStdoutEnd: flushStdout,
  });
}

interface ChildRunOptions {
  signal: AbortSignal | undefined;
  cwd: string | undefined;
  onSpawn: ((pid: number) => void) | undefined;
  stderrCapBytes: number | undefined;
  onStdoutChunk: ((chunk: Buffer) => void) | undefined;
  onStdoutEnd: (() => void) | undefined;
}

/**
 * Shared child lifecycle for {@link runProcess} and {@link runBinaryStream}:
 * safe spawn options, pre-abort rejection, tree kill with a fallback timer,
 * incremental stderr capping and `'close'`-based settlement.
 */
async function runChild(
  command: string,
  args: readonly string[],
  options: ChildRunOptions,
): Promise<ProcessResult> {
  if (options.signal?.aborted === true) throw cancelled();
  const stderrCapBytes = resolveStderrCap(options.stderrCapBytes);

  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(command, [...args], {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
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
    const signal = options.signal;
    let stderr: Buffer = Buffer.alloc(0);
    let settled = false;
    let aborted = false;
    let hasCallbackError = false;
    let callbackError: unknown;
    let fallbackTimer: NodeJS.Timeout | undefined;

    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
      signal?.removeEventListener('abort', onAbort);
      settle();
    };

    const terminate = (): void => {
      if (pid !== undefined) void killTree(pid);
      if (fallbackTimer !== undefined) return;
      fallbackTimer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(() => reject(aborted ? cancelled() : callbackError));
      }, KILL_FALLBACK_MS);
    };

    const onAbort = (): void => {
      aborted = true;
      terminate();
    };

    if (options.onStdoutChunk !== undefined) {
      child.stdout?.on('data', (chunk: Buffer) => {
        if (aborted || hasCallbackError) return;
        try {
          options.onStdoutChunk?.(chunk);
        } catch (error) {
          hasCallbackError = true;
          callbackError = error;
          child.stdout?.destroy();
          terminate();
        }
      });
    }

    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = appendStderr(stderr, chunk, stderrCapBytes);
    });

    child.on('error', (error: Error) => {
      finish(() =>
        reject(aborted ? cancelled() : hasCallbackError ? callbackError : mapSpawnError(error)),
      );
    });

    child.on('close', (exitCode: number | null, exitSignal: NodeJS.Signals | null) => {
      const stderrTail = stderr.toString('utf8');
      finish(() => {
        if (aborted) {
          reject(cancelled());
          return;
        }
        if (hasCallbackError) {
          reject(callbackError);
          return;
        }
        try {
          options.onStdoutEnd?.();
          resolve({ exitCode, signal: exitSignal, stderrTail });
        } catch (error) {
          reject(error);
        }
      });
    });

    if (pid !== undefined) {
      options.onSpawn?.(pid);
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

function resolveStderrCap(value: number | undefined): number {
  if (value === undefined) return DEFAULT_STDERR_CAP_BYTES;
  if (!Number.isInteger(value) || value < 1) {
    throw new AveError('E_INTERNAL', 'The stderr limit is invalid.', {
      reason: 'invalid stderr cap',
    });
  }
  return value;
}

/** Keep only the newest `cap` stderr bytes without growing past `cap` per chunk. */
function appendStderr(current: Buffer, chunk: Buffer, cap: number): Buffer {
  if (chunk.length >= cap) return Buffer.from(chunk.subarray(chunk.length - cap));
  if (current.length + chunk.length <= cap) return Buffer.concat([current, chunk]);
  const combined = Buffer.concat([current, chunk]);
  return Buffer.from(combined.subarray(combined.length - cap));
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
