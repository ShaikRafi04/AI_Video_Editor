import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const EXPECTED_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' ave-media: data:; media-src ave-media:; connect-src 'self'; " +
  "worker-src 'self' blob:";

let electronApp: ElectronApplication | undefined;
let page: Page;
let appDataDir: string;

test.beforeAll(async () => {
  appDataDir = mkdtempSync(path.join(tmpdir(), 'ave t006a 测试-'));
  electronApp = await electron.launch({
    args: [path.join(__dirname, '..'), `--user-data-dir=${appDataDir}`],
    env: { ...process.env, APPDATA: appDataDir },
  });
  page = await electronApp.firstWindow();
  await page.waitForLoadState('domcontentloaded');
});

test.afterAll(async () => {
  await electronApp?.close().catch(() => undefined);
  try {
    rmSync(appDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Best-effort cleanup of the isolated profile.
  }
});

test('opens one app window and renders the shell', async () => {
  expect(electronApp?.windows()).toHaveLength(1);
  await expect(page.getByRole('heading', { name: 'AVE' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Ping main process' })).toBeVisible();
  expect(await page.title()).toBe('AVE');
});

test('window.api.ping() resolves to pong', async () => {
  const response = await page.evaluate(() =>
    (window as unknown as { api: { ping(): Promise<string> } }).api.ping(),
  );

  expect(response).toBe('pong');
});

test('exposes only the ping API', async () => {
  const keys = await page.evaluate(() =>
    Object.keys((window as unknown as { api: Record<string, unknown> }).api),
  );

  expect(keys).toEqual(['ping']);
});

test('renderer has no Node globals', async () => {
  const globals = await page.evaluate(() => ({
    requireType: typeof (globalThis as Record<string, unknown>)['require'],
    processType: typeof (globalThis as Record<string, unknown>)['process'],
  }));

  expect(globals).toEqual({ requireType: 'undefined', processType: 'undefined' });
});

test('blocks external navigation and window.open', async () => {
  const initialUrl = page.url();

  await page.evaluate(() => {
    window.location.href = 'https://example.com/ave-t006';
  });
  await page.waitForTimeout(500);

  expect(page.url()).toBe(initialUrl);

  const opened = await page.evaluate(() => window.open('https://example.com/ave-t006', '_blank'));

  expect(opened).toBeNull();
  expect(electronApp?.windows()).toHaveLength(1);
});

test('ships the PRD 14.1 CSP', async () => {
  const csp = await page.evaluate(
    () =>
      document
        .querySelector('meta[http-equiv="Content-Security-Policy"]')
        ?.getAttribute('content') ?? null,
  );

  expect(csp).toBe(EXPECTED_CSP);
});

test('denies permission requests', async () => {
  const state = await page.evaluate(
    async () => (await navigator.permissions.query({ name: 'geolocation' })).state,
  );

  expect(state).toBe('denied');
});

test('creates the SQLite database in userData on launch', async () => {
  const userDataPath = await electronApp?.evaluate(({ app }) => app.getPath('userData'));

  if (!userDataPath) {
    throw new Error('Electron application is not running');
  }

  expect(existsSync(path.join(userDataPath, 'ave.db'))).toBe(true);
});
