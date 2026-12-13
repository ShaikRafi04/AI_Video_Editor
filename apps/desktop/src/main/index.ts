import { app, BrowserWindow, dialog, session } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { disposeIpcHandlers, registerIpcHandlers } from './ipc';
import { configureSessionSecurity, installNavigationGuards } from './security';
import { createWindowOptions } from './window-options';

let mainWindow: BrowserWindow | null = null;

const rendererUrl = app.isPackaged ? undefined : process.env['ELECTRON_RENDERER_URL'];
const rendererFile = path.join(__dirname, '../renderer/index.html');
const appUrl = rendererUrl ?? pathToFileURL(rendererFile).href;

app.enableSandbox();

app.on('web-contents-created', (_event, contents) => {
  installNavigationGuards(contents, appUrl);
});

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
});
