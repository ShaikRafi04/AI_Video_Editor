import type { Event as ElectronEvent, Session, WebContents } from 'electron';
import { isAllowedAppUrl } from './url-policy';

function blockExternalNavigation(event: ElectronEvent, url: string, appUrl: string): void {
  if (!isAllowedAppUrl(url, appUrl)) {
    event.preventDefault();
  }
}

export function configureSessionSecurity(targetSession: Session): void {
  targetSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
  targetSession.setPermissionCheckHandler(() => false);
}

export function installNavigationGuards(contents: WebContents, appUrl: string): void {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event, url) => {
    blockExternalNavigation(event, url, appUrl);
  });
  contents.on('will-frame-navigate', (event) => {
    blockExternalNavigation(event, event.url, appUrl);
  });
  contents.on('will-redirect', (event, url) => {
    blockExternalNavigation(event, url, appUrl);
  });
  contents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
}
