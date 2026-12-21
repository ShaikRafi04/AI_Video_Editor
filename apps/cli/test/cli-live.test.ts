import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');
const CLI_ROOT = path.join(REPO_ROOT, 'apps', 'cli');
const LOADER_URL = pathToFileURL(path.join(CLI_ROOT, 'src', 'loader.mjs')).href;
const MAIN_PATH = path.join(CLI_ROOT, 'src', 'main.ts');
const SPEECH = path.join(REPO_ROOT, 'fixtures', 'generated', 'speech_like_60s.mp4');
const OPERATING_SYSTEM = process.platform === 'win32' ? 'windows' : process.platform;
const BIN_DIR = path.join(
  REPO_ROOT,
  'resources',
  'bin',
  `${OPERATING_SYSTEM}-${process.arch}`,
  'ffmpeg',
);
const EXE = process.platform === 'win32' ? '.exe' : '';
const ffmpegPath = path.join(BIN_DIR, `ffmpeg${EXE}`);
const ffprobePath = path.join(BIN_DIR, `ffprobe${EXE}`);
const LIVE = existsSync(ffmpegPath) && existsSync(ffprobePath) && existsSync(SPEECH);
const PROGRESS_LINE = /^\[[a-z-]+\] (start|progress|reused|done) \d+%$/;

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const tempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ave-cli-live-'));
  dirs.push(dir);
  return dir;
};

interface CliResult {
  status: number | null;
  stderr: string;
  stdout: string;
}

const runCli = (args: readonly string[], timeoutMs: number): Promise<CliResult> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', LOADER_URL, MAIN_PATH, ...args], {
      cwd: REPO_ROOT,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      child.kill();
      finish({ status: null, stderr, stdout });
    }, timeoutMs);
    function finish(result: CliResult): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (status) => finish({ status, stderr, stdout }));
  });

const progressLines = (stderr: string): string[] =>
  stderr.split(/\r?\n/).filter((line) => line !== '');

interface ProbeSummary {
  audio: { channels: number; codec: string; sampleRate: number } | null;
  container: string;
  durationUs: number;
  video: {
    fps: { den: number; num: number };
    height: number;
    isVfr: boolean;
    width: number;
  } | null;
  warnings: unknown[];
}

interface HandleSummary {
  fileCount: number;
  paramsHash: string;
  reused: boolean;
}

interface PrepareSummary {
  artifacts: {
    energy: HandleSummary;
    normalize: HandleSummary | null;
    probe: HandleSummary;
    proxy: HandleSummary;
    thumbnails: HandleSummary;
    waveform: HandleSummary;
  };
  assetId: string;
  fingerprint: string;
  probe: ProbeSummary;
}

describe.skipIf(!LIVE)('live CLI integration', () => {
  it('probes speech_like_60s with JSON-only stdout and progress on stderr', async () => {
    const outDir = await tempDir();
    const result = await runCli(['probe', SPEECH, '--out', outDir], 55_000);
    expect(result.status).toBe(0);
    expect(result.stdout.trim().startsWith('{')).toBe(true);
    expect(result.stdout.trim().endsWith('}')).toBe(true);
    const probe = JSON.parse(result.stdout) as ProbeSummary;
    expect(probe.container).toContain('mp4');
    expect(Math.abs(probe.durationUs - 59_993_267)).toBeLessThanOrEqual(33_367);
    expect(probe.video).toMatchObject({
      fps: { den: 1001, num: 30_000 },
      height: 1080,
      isVfr: false,
      width: 1920,
    });
    expect(probe.audio).toEqual({ channels: 2, codec: 'aac', sampleRate: 48_000 });
    expect(Array.isArray(probe.warnings)).toBe(true);
    expect(result.stdout).not.toContain('[probe]');

    const lines = progressLines(result.stderr);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toMatch(PROGRESS_LINE);
    expect(lines.some((line) => line.startsWith('[fingerprint]'))).toBe(true);
    expect(lines.some((line) => line.startsWith('[probe]'))).toBe(true);
    expect((await readdir(outDir)).some((name) => name.includes('.probe.'))).toBe(true);
  }, 60_000);

  it('prepares speech_like_60s twice and reports cached reuse on the second run', async () => {
    const outDir = await tempDir();
    const first = await runCli(['prepare', SPEECH, '--out', outDir], 90_000);
    expect(first.status).toBe(0);
    expect(first.stdout.trim().startsWith('{')).toBe(true);
    expect(first.stdout.trim().endsWith('}')).toBe(true);
    const firstSummary = JSON.parse(first.stdout) as PrepareSummary;
    expect(firstSummary.artifacts.normalize).toBeNull();
    expect(firstSummary.probe.video).toMatchObject({
      fps: { den: 1001, num: 30_000 },
      height: 1080,
      isVfr: false,
      width: 1920,
    });
    expect(firstSummary.probe.audio).toEqual({
      channels: 2,
      codec: 'aac',
      sampleRate: 48_000,
    });
    const artifactKeys = ['probe', 'proxy', 'thumbnails', 'waveform', 'energy'] as const;
    for (const key of artifactKeys) {
      const handle = firstSummary.artifacts[key];
      expect(handle.reused).toBe(false);
      expect(handle.fileCount).toBeGreaterThan(0);
      expect(handle.paramsHash).toMatch(/^[a-f0-9]{64}$/);
    }
    expect(firstSummary.artifacts.proxy.fileCount).toBe(1);
    expect(firstSummary.artifacts.thumbnails.fileCount).toBe(6);
    expect(firstSummary.artifacts.waveform.fileCount).toBe(1);
    expect(firstSummary.artifacts.energy.fileCount).toBe(1);

    const firstLines = progressLines(first.stderr);
    expect(firstLines.length).toBeGreaterThan(0);
    for (const line of firstLines) expect(line).toMatch(PROGRESS_LINE);
    expect(firstLines).toContain('[proxy] done 100%');
    expect(firstLines).toContain('[energy] done 100%');

    const second = await runCli(['prepare', SPEECH, '--out', outDir], 90_000);
    expect(second.status).toBe(0);
    expect(second.stdout.trim().startsWith('{')).toBe(true);
    expect(second.stdout.trim().endsWith('}')).toBe(true);
    const secondSummary = JSON.parse(second.stdout) as PrepareSummary;
    expect(secondSummary.assetId).toBe(firstSummary.assetId);
    expect(secondSummary.fingerprint).toBe(firstSummary.fingerprint);
    expect(secondSummary.probe).toEqual(firstSummary.probe);
    expect(secondSummary.artifacts.normalize).toBeNull();
    for (const key of artifactKeys) {
      const firstHandle = firstSummary.artifacts[key];
      const secondHandle = secondSummary.artifacts[key];
      expect(secondHandle.reused).toBe(true);
      expect(secondHandle.paramsHash).toBe(firstHandle.paramsHash);
      expect(secondHandle.fileCount).toBe(firstHandle.fileCount);
    }

    const secondLines = progressLines(second.stderr);
    expect(secondLines.length).toBeGreaterThan(0);
    for (const line of secondLines) expect(line).toMatch(PROGRESS_LINE);
    expect(secondLines).toContain('[probe] reused 100%');
    expect(secondLines).toContain('[proxy] reused 100%');
    expect(secondLines).toContain('[energy] reused 100%');

    const entries = await readdir(outDir);
    expect(entries.some((name) => name.startsWith('.tmp-'))).toBe(false);
    expect(entries.filter((name) => name.includes('.energy.'))).toHaveLength(1);
  }, 150_000);
});
