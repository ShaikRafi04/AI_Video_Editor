import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { AveError } from '@ave/schema';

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

/** Options for {@link runProcess}. */
export interface ProcessOptions {
  signal?: AbortSignal;
  /** Receives every stdout line without the trailing `\n` or `\r\n`. */
  onStdoutLine?: (line: string) => void;
  /** Receives every stderr line without the trailing `\n` or `\r\n`. */
  onStderrLine?: (line: string) => void;
  /** Receives the spawned pid; useful for cancellation registries and tests. */
  onSpawn?: (pid: number) => void;
}

/** Outcome of {@link runProcess}; non-zero exits resolve for caller mapping. */
export interface ProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}

/**
 * Run a child process with an argument array (`shell: false`). Streams stdout and
 * stderr lines, and on abort kills the whole tree, waits for the child to exit,
 * then rejects `E_CANCELLED`. Non-zero exits resolve so callers can map codes.
 * Callback exceptions reject with that error and also terminate the child; an
 * abort takes precedence over a callback error.
 */
export function runProcess(
  command: string,
  args: readonly string[],
  options: ProcessOptions = {},
): Promise<ProcessResult> {
  if (options.signal?.aborted === true) return Promise.reject(cancelled());

  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(command, [...args], {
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
    let settled = false;
    let aborted = false;
    let hasCallbackError = false;
    let callbackError: unknown;
    let fallbackTimer: NodeJS.Timeout | undefined;
    const stdout = createLineCollector(options.onStdoutLine);
    const stderr = createLineCollector(options.onStderrLine);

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
        try {
          child.kill('SIGKILL');
        } catch {
          // Already gone.
        }
        finish(() => reject(aborted ? cancelled() : callbackError));
      }, KILL_FALLBACK_MS);
    };

    const failCallback = (error: unknown): void => {
      if (hasCallbackError) return;
      hasCallbackError = true;
      callbackError = error;
      child.stdout?.destroy();
      child.stderr?.destroy();
      terminate();
    };

    const onAbort = (): void => {
      aborted = true;
      terminate();
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (aborted || hasCallbackError) return;
      try {
        stdout.push(chunk);
      } catch (error) {
        failCallback(error);
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (aborted || hasCallbackError) return;
      try {
        stderr.push(chunk);
      } catch (error) {
        failCallback(error);
      }
    });

    child.on('error', (error: Error) => {
      finish(() =>
        reject(aborted ? cancelled() : hasCallbackError ? callbackError : mapSpawnError(error)),
      );
    });

    child.on('close', (exitCode: number | null, exitSignal: NodeJS.Signals | null) => {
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
          stdout.flush();
          stderr.flush();
          resolve({ exitCode, signal: exitSignal });
        } catch (error) {
          reject(error);
        }
      });
    });

    if (pid !== undefined) {
      try {
        options.onSpawn?.(pid);
      } catch (error) {
        failCallback(error);
        return;
      }
      if (signal?.aborted === true) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    }
  });
}

interface LineCollector {
  push(chunk: Buffer): void;
  flush(): void;
}

/** Decode chunks as UTF-8 and emit complete lines; `flush` emits a final partial line. */
function createLineCollector(onLine: ((line: string) => void) | undefined): LineCollector {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  const emit = (value: string): void => {
    onLine?.(value.replace(/\r$/, ''));
  };
  return {
    push(chunk: Buffer): void {
      buffer += decoder.write(chunk);
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        emit(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
      }
    },
    flush(): void {
      buffer += decoder.end();
      if (buffer !== '') emit(buffer);
    },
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
    });
  }
  return new AveError('E_INTERNAL', 'A child process could not be started.');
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
