import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { createProject, openProject, type OpenProjectResult } from '../../src/index';
import { delay, makeProject, makeTempDir, removeWithRetry } from './helpers';

const LOADER = pathToFileURL(fileURLToPath(new URL('./loader.mjs', import.meta.url))).href;
const WORKER = fileURLToPath(new URL('./kill-worker.mjs', import.meta.url));

function killIterations(): number {
  const raw = process.env.AVE_KILL_TEST_ITERS;
  if (raw !== undefined && /^[1-9]\d*$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return process.env.CI ? 20 : 100;
}

async function waitForReady(child: ChildProcess, stderrText: () => string): Promise<void> {
  const stdout = child.stdout;
  if (stdout === null) throw new Error('worker stdout is unavailable');
  const lines = readline.createInterface({ input: stdout });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('worker startup timed out')), 20_000);
      const onLine = (line: string): void => {
        if (line.trim() === 'ready') {
          clearTimeout(timer);
          lines.off('line', onLine);
          resolve();
        }
      };
      lines.on('line', onLine);
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        reject(
          new Error(
            `worker exited before ready (code ${String(code)}, signal ${String(signal)}): ${stderrText()}`,
          ),
        );
      });
    });
  } finally {
    lines.close();
  }
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await Promise.race([
    once(child, 'exit'),
    delay(timeoutMs).then(() => {
      throw new Error('worker did not exit after SIGKILL');
    }),
  ]);
}

async function openWithRetry(folder: string): Promise<OpenProjectResult> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      return openProject(folder);
    } catch (error) {
      lastError = error;
      await delay(50);
    }
  }
  throw lastError;
}

async function runKillIteration(iteration: number): Promise<void> {
  const folder = await makeTempDir();
  let child: ChildProcess | undefined;
  let stderrText = '';

  try {
    createProject(folder, makeProject()).close();

    child = spawn(process.execPath, ['--import', LOADER, WORKER, folder], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrText.length < 4_000) stderrText += chunk.toString('utf8');
    });

    await waitForReady(child, () => stderrText);
    await delay(Math.floor(Math.random() * 60));

    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`worker exited before kill: ${stderrText}`);
    }
    expect(child.kill('SIGKILL'), `iteration ${iteration + 1}: kill signal`).toBe(true);
    await waitForExit(child, 10_000);

    const opened = await openWithRetry(folder);
    try {
      expect(opened.uncleanShutdown, `iteration ${iteration + 1}: unclean shutdown`).toBe(true);
      expect(
        opened.integrityOk,
        `iteration ${iteration + 1}: ${opened.integrityMessages.join('; ')}`,
      ).toBe(true);
      expect(opened.integrityMessages, `iteration ${iteration + 1}: messages`).toEqual(['ok']);

      const revision = opened.store.readDoc().revision;
      expect(revision, `iteration ${iteration + 1}: committed revision`).toBeGreaterThanOrEqual(1);

      const db = new Database(path.join(folder, 'project.db'), {
        readonly: true,
        fileMustExist: true,
      });
      try {
        const maxRevision = db.prepare('SELECT MAX(revision_after) FROM history').pluck().get();
        expect(maxRevision, `iteration ${iteration + 1}: history maximum`).toBe(revision);
      } finally {
        db.close();
      }

      expect(opened.store.readDoc().doc.revision).toBe(revision);
    } finally {
      opened.store.close();
    }
  } finally {
    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await waitForExit(child, 10_000);
    }
    await removeWithRetry(folder);
  }
}

const KILL_TEST_CONCURRENCY = 4;

it(
  'survives SIGKILL during commits without losing a committed revision',
  { timeout: 120_000 },
  async () => {
    const iterations = killIterations();
    const workerCount = Math.min(KILL_TEST_CONCURRENCY, iterations);
    let nextIteration = 0;
    let failed = false;

    const lane = async (): Promise<void> => {
      while (!failed) {
        const iteration = nextIteration;
        nextIteration += 1;
        if (iteration >= iterations) return;
        try {
          await runKillIteration(iteration);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    };

    const settled = await Promise.allSettled(Array.from({ length: workerCount }, () => lane()));
    const rejection = settled.find((result) => result.status === 'rejected');
    if (rejection !== undefined && rejection.status === 'rejected') throw rejection.reason;
  },
);
