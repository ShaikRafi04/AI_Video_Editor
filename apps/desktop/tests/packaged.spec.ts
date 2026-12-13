import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const APP_ROOT = path.join(__dirname, '..');
const PACKAGED_EXECUTABLE = path.join(APP_ROOT, 'dist', 'win-unpacked', 'AVE.exe');
const SOURCE_BIN_DIRECTORY = path.join(APP_ROOT, '..', '..', 'resources', 'bin');

const EXPECTED_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' ave-media: data:; media-src ave-media:; connect-src 'self'; " +
  "worker-src 'self' blob:";

const EXPECTED_BINARIES = [
  'VERSIONS.json',
  path.join('windows-x64', 'ffmpeg', 'ffmpeg.exe'),
  path.join('windows-x64', 'ffmpeg', 'ffprobe.exe'),
  path.join('windows-x64', 'whisper.cpp', 'Release', 'whisper-cli.exe'),
];

interface PackagedPaths {
  readonly userData: string;
  readonly resourcesPath: string;
  readonly isPackaged: boolean;
}

interface MetaDump {
  readonly journalMode: string;
  readonly tables: readonly string[];
  readonly meta: Readonly<Record<string, string>>;
}

interface LaunchedApp {
  readonly application: ElectronApplication;
  readonly page: Page;
  readonly paths: PackagedPaths;
}

let appDataDirectory: string;
let electronApp: ElectronApplication | undefined;
let page: Page;
let packagedPaths: PackagedPaths;

async function launchPackagedApp(): Promise<LaunchedApp> {
  const application = await electron.launch({
    executablePath: PACKAGED_EXECUTABLE,
    args: [`--user-data-dir=${appDataDirectory}`],
    env: { ...process.env, APPDATA: appDataDirectory },
  });
  const firstPage = await application.firstWindow();
  await firstPage.waitForLoadState('domcontentloaded');

  const paths = await application.evaluate(({ app }) => ({
    userData: app.getPath('userData'),
    resourcesPath: process.resourcesPath,
    isPackaged: app.isPackaged,
  }));

  return { application, page: firstPage, paths };
}

function readMetaDump(databasePath: string): MetaDump {
  const database = new Database(databasePath, { readonly: true });

  try {
    const rows = database
      .prepare<[], { key: string; value: string }>('SELECT key, value FROM meta ORDER BY key')
      .all();
    const tables = database
      .prepare<[], { name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
      )
      .all()
      .map((row) => row.name);

    return {
      journalMode: String(database.pragma('journal_mode', { simple: true })),
      tables,
      meta: Object.fromEntries(rows.map((row) => [row.key, row.value])),
    };
  } finally {
    database.close();
  }
}

function expectNonEmptyFile(filePath: string): void {
  expect(existsSync(filePath), `missing ${filePath}`).toBe(true);
  expect(statSync(filePath).size, `empty ${filePath}`).toBeGreaterThan(0);
}

test.skip(process.platform !== 'win32', 'Spike S7 verifies the Windows x64 unpacked build');

test.beforeAll(async () => {
  if (!existsSync(PACKAGED_EXECUTABLE)) {
    throw new Error(
      `Packaged application not found at ${PACKAGED_EXECUTABLE}. ` +
        'Run "pnpm -F @ave/desktop run pack" before the packaged S7 test.',
    );
  }

  appDataDirectory = mkdtempSync(path.join(tmpdir(), 'ave s7 测试-'));
  const launched = await launchPackagedApp();
  electronApp = launched.application;
  page = launched.page;
  packagedPaths = launched.paths;
});

test.afterAll(async () => {
  await electronApp?.close().catch(() => undefined);

  if (appDataDirectory) {
    try {
      rmSync(appDataDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Best-effort cleanup of the isolated profile.
    }
  }
});

test('S7a: packaged app launches and renders the shell', async () => {
  expect(packagedPaths.isPackaged).toBe(true);
  expect(path.relative(appDataDirectory, packagedPaths.userData)).not.toMatch(/^\.\./);
  expect(appDataDirectory).toMatch(/[^\x00-\x7F]/);

  expect(electronApp?.windows()).toHaveLength(1);
  await expect(page.getByRole('heading', { name: 'AVE' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Ping main process' })).toBeVisible();
  expect(await page.title()).toBe('AVE');
});

test('S7b: packaged app serves ping and keeps the T-006a security controls', async () => {
  const response = await page.evaluate(() =>
    (window as unknown as { api: { ping(): Promise<string> } }).api.ping(),
  );
  expect(response).toBe('pong');

  const keys = await page.evaluate(() =>
    Object.keys((window as unknown as { api: Record<string, unknown> }).api),
  );
  expect(keys).toEqual(['ping']);

  const globals = await page.evaluate(() => ({
    requireType: typeof (globalThis as Record<string, unknown>)['require'],
    processType: typeof (globalThis as Record<string, unknown>)['process'],
  }));
  expect(globals).toEqual({ requireType: 'undefined', processType: 'undefined' });

  const csp = await page.evaluate(
    () =>
      document
        .querySelector('meta[http-equiv="Content-Security-Policy"]')
        ?.getAttribute('content') ?? null,
  );
  expect(csp).toBe(EXPECTED_CSP);

  const initialUrl = page.url();
  await page.evaluate(() => {
    window.location.href = 'https://example.com/ave-s7';
  });
  await page.waitForTimeout(500);
  expect(page.url()).toBe(initialUrl);

  const opened = await page.evaluate(() => window.open('https://example.com/ave-s7', '_blank'));
  expect(opened).toBeNull();
  expect(electronApp?.windows()).toHaveLength(1);
});

test('S7c: packaged Electron loads better-sqlite3 and creates a WAL database', async () => {
  const databasePath = path.join(packagedPaths.userData, 'ave.db');

  await expect.poll(() => existsSync(databasePath), { timeout: 15_000 }).toBe(true);
  await expect.poll(() => existsSync(`${databasePath}-wal`), { timeout: 15_000 }).toBe(true);

  const dump = readMetaDump(databasePath);

  expect(dump.journalMode).toBe('wal');
  expect(dump.tables).toContain('meta');
  expect(dump.meta['schema_version']).toBe('1');
  expect(dump.meta['clean_shutdown']).toBe('0');
  expect(dump.meta['boot_count']).toBe('1');
});

test('S7d: packaged resources/bin exists at process.resourcesPath/bin', () => {
  const packagedBinDirectory = path.join(packagedPaths.resourcesPath, 'bin');
  expect(existsSync(packagedBinDirectory)).toBe(true);

  const sourceHasBinaries = existsSync(path.join(SOURCE_BIN_DIRECTORY, 'VERSIONS.json'));

  if (sourceHasBinaries) {
    for (const binary of EXPECTED_BINARIES) {
      expectNonEmptyFile(path.join(packagedBinDirectory, binary));
    }

    const sourceVersions = readFileSync(path.join(SOURCE_BIN_DIRECTORY, 'VERSIONS.json'), 'utf8');
    const packagedVersions = readFileSync(path.join(packagedBinDirectory, 'VERSIONS.json'), 'utf8');
    expect(packagedVersions).toBe(sourceVersions);
    return;
  }

  // The binary tree is Git-ignored and may be absent on a clean CI workspace.
  // In that case the pack step can only copy an empty tree; do not fake a pass.
  const entries = existsSync(packagedBinDirectory) ? readdirSync(packagedBinDirectory) : [];
  expect(entries).toEqual([]);
  test.info().annotations.push({
    type: 'binaries',
    description:
      'resources/bin was absent before packaging; packaged binary payload was not verified.',
  });
});

test('S7e: database closes cleanly and persists across a relaunch', async () => {
  const databasePath = path.join(packagedPaths.userData, 'ave.db');
  const firstUserData = packagedPaths.userData;

  await electronApp?.close();
  electronApp = undefined;

  const afterFirstClose = readMetaDump(databasePath);
  expect(afterFirstClose.journalMode).toBe('wal');
  expect(afterFirstClose.meta['clean_shutdown']).toBe('1');
  expect(afterFirstClose.meta['boot_count']).toBe('1');

  const markerDatabase = new Database(databasePath);
  try {
    markerDatabase
      .prepare(
        "INSERT INTO meta (key, value) VALUES ('s7_marker', 'persisted') " +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run();
  } finally {
    markerDatabase.close();
  }

  const relaunched = await launchPackagedApp();
  electronApp = relaunched.application;
  page = relaunched.page;
  packagedPaths = relaunched.paths;

  expect(packagedPaths.userData).toBe(firstUserData);

  const afterRelaunch = readMetaDump(databasePath);
  expect(afterRelaunch.meta['boot_count']).toBe('2');
  expect(afterRelaunch.meta['clean_shutdown']).toBe('0');

  const pingAfterRelaunch = await page.evaluate(() =>
    (window as unknown as { api: { ping(): Promise<string> } }).api.ping(),
  );
  expect(pingAfterRelaunch).toBe('pong');

  await electronApp.close();
  electronApp = undefined;

  const afterSecondClose = readMetaDump(databasePath);
  expect(afterSecondClose.meta['clean_shutdown']).toBe('1');
  expect(afterSecondClose.meta['boot_count']).toBe('2');
  expect(afterSecondClose.meta['s7_marker']).toBe('persisted');
});
