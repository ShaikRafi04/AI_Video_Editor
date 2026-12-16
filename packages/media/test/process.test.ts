import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildKillCommand,
  createProgressParser,
  killTree,
  runBinaryStream,
  runProcess,
} from '../src/process';

const NODE = process.execPath;
const LOOP = 'setInterval(() => {}, 1000)';
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForExit(pid: number, timeoutMs = 5_000): Promise<boolean> {
  for (let waited = 0; waited < timeoutMs && isAlive(pid); waited += 50) await sleep(50);
  return !isAlive(pid);
}

describe('buildKillCommand', () => {
  it('builds a win32 tree command and a POSIX group signal', () => {
    const plan = buildKillCommand(4242, { platform: 'win32' });
    if (plan.kind !== 'taskkill') throw new Error('expected a taskkill plan');
    expect(plan.args).toEqual(['/PID', '4242', '/T', '/F']);
    expect(plan.command).toBe(
      path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
    );
    expect(plan.command.includes('/')).toBe(false);
    expect(
      buildKillCommand(7, { platform: 'win32', taskkillPath: 'D:\\tools\\taskkill.exe' }),
    ).toEqual({
      kind: 'taskkill',
      command: 'D:\\tools\\taskkill.exe',
      args: ['/PID', '7', '/T', '/F'],
    });
    expect(buildKillCommand(99, { platform: 'linux' })).toEqual({
      kind: 'group-signal',
      pid: -99,
      signal: 'SIGKILL',
    });
  });
});

describe('createProgressParser', () => {
  it('parses integer out_time_us into strictly increasing progress', () => {
    const seen: number[] = [];
    const parse = createProgressParser(10_000_000, (progress) => seen.push(progress));
    for (const line of [
      'frame=1',
      'out_time_ms=9999999',
      'out_time_us=N/A',
      'out_time_us=-5',
      'out_time_us=1.5',
      'out_time_us=2500000',
      'out_time_us=2500000',
      'out_time_us=1000000',
      'out_time_us=5000000',
      'out_time_us=12000000',
      'out_time_us=9999999',
      'progress=end',
    ]) {
      parse(line);
    }
    expect(seen).toEqual([0.25, 0.5, 1]);
    for (const duration of [0, -1, Number.NaN]) {
      const ignored: number[] = [];
      createProgressParser(duration, (progress) => ignored.push(progress))('out_time_us=1000');
      expect(ignored).toEqual([]);
    }
  });
});

describe('runProcess', () => {
  it('streams complete lines, strips CRLF and flushes a trailing line', async () => {
    const script = "process.stdout.write('a=1\\r\\nb=2\\nc=3');process.stderr.write('note');";
    const lines: string[] = [];
    const result = await runProcess(NODE, ['-e', script], {
      onStdoutLine: (line) => lines.push(line),
    });
    expect(lines).toEqual(['a=1', 'b=2', 'c=3']);
    expect(result.exitCode).toBe(0);
    expect(result.stderrTail).toContain('note');
  });

  it('resolves non-zero exits, caps stderr and maps failures', async () => {
    const script =
      "process.stderr.write('x'.repeat(40000));process.stderr.write('TAIL');process.exit(3);";
    const result = await runProcess(NODE, ['-e', script]);
    expect(result.exitCode).toBe(3);
    expect(result.stderrTail.length).toBeLessThanOrEqual(16_384);
    expect(result.stderrTail.endsWith('TAIL')).toBe(true);

    const missing = path.join(tmpdir(), 'ave-missing-binary-目录.exe');
    await expect(runProcess(missing, [])).rejects.toMatchObject({ code: 'E_BINARY_MISSING' });
    await expect(runProcess(missing, [], { signal: AbortSignal.abort() })).rejects.toMatchObject({
      code: 'E_CANCELLED',
    });
  });

  it('kills the tree on abort and waits for the child to exit', async () => {
    const controller = new AbortController();
    let pid: number | undefined;
    const script = `console.log('ready');process.on('SIGTERM',()=>{});${LOOP};`;
    const running = runProcess(NODE, ['-e', script], {
      signal: controller.signal,
      onSpawn: (spawned) => (pid = spawned),
      onStdoutLine: (line) => {
        if (line === 'ready') controller.abort();
      },
    });
    await expect(running).rejects.toMatchObject({ code: 'E_CANCELLED' });
    expect(pid).toBeTypeOf('number');
    expect(isAlive(pid ?? 0)).toBe(false);
  }, 20_000);
});

describe('runBinaryStream', () => {
  it('passes raw stdout bytes through without decoding or line splitting', async () => {
    const payload = Buffer.concat([
      Buffer.from([0x00, 0x0a, 0x0d, 0xc3, 0x28]),
      Buffer.from(Array.from({ length: 256 }, (_, value) => value)),
    ]);
    const script = `require('node:fs').writeSync(1, Buffer.from('${payload.toString('base64')}','base64'));`;
    const chunks: Buffer[] = [];
    const result = await runBinaryStream(NODE, ['-e', script], {
      onStdoutChunk: (chunk) => {
        expect(Buffer.isBuffer(chunk)).toBe(true);
        chunks.push(chunk);
      },
    });
    expect(result.exitCode).toBe(0);
    expect([...Buffer.concat(chunks)]).toEqual([...payload]);
  });

  it('caps stderr and resolves non-zero exits', async () => {
    const script =
      "process.stderr.write('x'.repeat(50000));process.stderr.write('TAIL');process.exit(4);";
    const result = await runBinaryStream(NODE, ['-e', script], {
      stderrCapBytes: 2_048,
      onStdoutChunk: () => {},
    });
    expect(result.exitCode).toBe(4);
    expect(result.stderrTail.length).toBeLessThanOrEqual(2_048);
    expect(result.stderrTail.endsWith('TAIL')).toBe(true);
  });

  it('maps a missing binary to E_BINARY_MISSING', async () => {
    const missing = path.join(tmpdir(), 'ave-missing-stream-binary-目录.exe');
    await expect(runBinaryStream(missing, [], { onStdoutChunk: () => {} })).rejects.toMatchObject({
      code: 'E_BINARY_MISSING',
    });
  });

  it('rejects a pre-aborted signal without spawning', async () => {
    const missing = path.join(tmpdir(), 'ave-never-spawned-binary.exe');
    let spawned = false;
    await expect(
      runBinaryStream(missing, [], {
        signal: AbortSignal.abort(),
        onStdoutChunk: () => {},
        onSpawn: () => (spawned = true),
      }),
    ).rejects.toMatchObject({ code: 'E_CANCELLED' });
    expect(spawned).toBe(false);
  });

  it('kills the tree on mid-run abort and waits for the child to exit', async () => {
    const controller = new AbortController();
    let pid: number | undefined;
    const script = `process.stdout.write(Buffer.from([0,255,128]));process.on('SIGTERM',()=>{});${LOOP};`;
    try {
      const running = runBinaryStream(NODE, ['-e', script], {
        signal: controller.signal,
        onSpawn: (spawned) => (pid = spawned),
        onStdoutChunk: () => controller.abort(),
      });
      await expect(running).rejects.toMatchObject({ code: 'E_CANCELLED' });
      expect(pid).toBeTypeOf('number');
      expect(isAlive(pid ?? 0)).toBe(false);
    } finally {
      if (pid !== undefined) await killTree(pid);
    }
  }, 20_000);

  it('rejects a throwing stdout callback and kills the child', async () => {
    let pid: number | undefined;
    const failure = new Error('stdout callback failed');
    const script = `process.stdout.write(Buffer.from([1]));process.on('SIGTERM',()=>{});${LOOP};`;
    try {
      const running = runBinaryStream(NODE, ['-e', script], {
        onSpawn: (spawned) => (pid = spawned),
        onStdoutChunk: () => {
          throw failure;
        },
      });
      await expect(running).rejects.toBe(failure);
      expect(pid).toBeTypeOf('number');
      expect(isAlive(pid ?? 0)).toBe(false);
    } finally {
      if (pid !== undefined) await killTree(pid);
    }
  }, 20_000);
});

describe('killTree', () => {
  it('kills a parent process and its grandchild', async () => {
    const parentScript = `
      const { spawn } = require('node:child_process');
      const child = spawn(process.execPath, ['-e', ${JSON.stringify(LOOP)}], { stdio: 'ignore' });
      console.log('grandchild=' + child.pid);
      ${LOOP};`;
    let parentPid: number | undefined;
    let grandchildPid: number | undefined;
    const running = runProcess(NODE, ['-e', parentScript], {
      onSpawn: (pid) => (parentPid = pid),
      onStdoutLine: (line) => {
        const match = /^grandchild=(\d+)$/.exec(line);
        if (match?.[1] !== undefined) grandchildPid = Number(match[1]);
      },
    });
    try {
      for (let waited = 0; grandchildPid === undefined && waited < 5_000; waited += 25) {
        await sleep(25);
      }
      expect(parentPid).toBeTypeOf('number');
      expect(grandchildPid).toBeTypeOf('number');
      await killTree(parentPid ?? 0);
      await running;
      expect(isAlive(parentPid ?? 0)).toBe(false);
      expect(await waitForExit(grandchildPid ?? 0)).toBe(true);
    } finally {
      if (parentPid !== undefined) await killTree(parentPid);
      if (grandchildPid !== undefined) await killTree(grandchildPid);
    }
  }, 20_000);

  it('resolves for dead, missing and invalid pids', async () => {
    const child = spawn(NODE, ['-e', 'process.exit(0)'], { stdio: 'ignore', shell: false });
    await once(child, 'close');
    await expect(killTree(child.pid ?? 0)).resolves.toBeUndefined();
    await expect(killTree(999_999_999)).resolves.toBeUndefined();
    for (const pid of [0, -1, 1.5, Number.NaN]) {
      await expect(killTree(pid)).resolves.toBeUndefined();
    }
  }, 20_000);
});
