import { isSameFrame, type FrameIdentity } from '../shared/ipc';

export interface SenderEvent {
  readonly sender: unknown;
  readonly senderFrame: FrameIdentity | null;
}

export interface SenderWindow {
  isDestroyed(): boolean;
  readonly webContents: {
    readonly mainFrame: FrameIdentity;
  };
}

export function isTrustedSender(event: SenderEvent, window: SenderWindow | null): boolean {
  if (!window || window.isDestroyed()) {
    return false;
  }

  return (
    event.sender === window.webContents &&
    isSameFrame(event.senderFrame, window.webContents.mainFrame)
  );
}
