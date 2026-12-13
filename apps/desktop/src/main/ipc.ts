import { ipcMain, type BrowserWindow } from 'electron';
import { PING_CHANNEL, pingRequestSchema, pingResponseSchema } from '../shared/ipc';
import { isTrustedSender } from './sender-policy';

export function registerIpcHandlers(getWindow: () => BrowserWindow | null): void {
  ipcMain.handle(PING_CHANNEL, (event, ...args) => {
    if (!isTrustedSender(event, getWindow())) {
      throw new Error('E_INTERNAL');
    }

    pingRequestSchema.parse(args);

    return pingResponseSchema.parse('pong');
  });
}

export function disposeIpcHandlers(): void {
  ipcMain.removeHandler(PING_CHANNEL);
}
