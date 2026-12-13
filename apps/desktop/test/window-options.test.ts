import { describe, expect, it } from 'vitest';
import { createWindowOptions } from '../src/main/window-options';

describe('createWindowOptions', () => {
  it('creates a hardened BrowserWindow configuration', () => {
    const preloadPath = 'C:\\app\\out\\preload\\index.js';
    const options = createWindowOptions(preloadPath);

    expect(options.webPreferences).toMatchObject({
      preload: preloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
    });
  });
});
