import { app, BrowserWindow, dialog, session } from 'electron';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openAppDatabase, type AppDatabase } from './database';
import { disposeIpcHandlers, registerIpcHandlers } from './ipc';
import { resolveBinDirectory } from './resource-paths';
import { configureSessionSecurity, installNavigationGuards } from './security';
import { createWindowOptions } from './window-options';

let mainWindow: BrowserWindow | null = null;
let appDatabase: AppDatabase | null = null;

const rendererUrl = app.isPackaged ? undefined : process.env['ELECTRON_RENDERER_URL'];
const rendererFile = path.join(__dirname, '../renderer/index.html');
const appUrl = rendererUrl ?? pathToFileURL(rendererFile).href;

app.enableSandbox();

app.on('web-contents-created', (_event, contents) => {
  installNavigationGuards(contents, appUrl);
});

function initializeDatabase(): void {
  const binDirectory = resolveBinDirectory({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
  });

  if (app.isPackaged && !existsSync(binDirectory)) {
    console.warn('[ave] bundled binaries are missing from this build (E_BINARY_MISSING).');
  }

  appDatabase = openAppDatabase(path.join(app.getPath('userData'), 'ave.db'));
}

function createWindow(): void {
  const window = new BrowserWindow(
    createWindowOptions(path.join(__dirname, '../preload/index.js')),
  );
  mainWindow = window;

  window.on('closed', () => {
    if (mainWindow === window) {
      mainWindow = null;
    }
  });

  window.once('ready-to-show', () => {
    window.show();
  });

  const load = rendererUrl ? window.loadURL(rendererUrl) : window.loadFile(rendererFile);
  void load.catch(() => {
    dialog.showErrorBox('AVE', 'Could not load the AVE window (E_INTERNAL).');
  });
}

app
  .whenReady()
  .then(() => {
    configureSessionSecurity(session.defaultSession);
    initializeDatabase();
    registerIpcHandlers(() => mainWindow);
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  })
  .catch(() => {
    dialog.showErrorBox('AVE', 'Could not start AVE (E_INTERNAL).');
    app.quit();
  });

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('will-quit', () => {
  disposeIpcHandlers();

  try {
    appDatabase?.close();
  } catch {
    console.warn('[ave] database close failed (E_INTERNAL).');
  }

  appDatabase = null;
});
