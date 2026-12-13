import { describe, expect, it } from 'vitest';
import { isTrustedSender, type SenderEvent, type SenderWindow } from '../src/main/sender-policy';

const mainFrame = { routingId: 1, processId: 42 };
const appContents = { mainFrame };
const appWindow: SenderWindow = {
  isDestroyed: () => false,
  webContents: appContents,
};

function event(sender: unknown, senderFrame: typeof mainFrame | null): SenderEvent {
  return { sender, senderFrame };
}

describe('isTrustedSender', () => {
  it('accepts the main frame of the app window', () => {
    expect(isTrustedSender(event(appContents, mainFrame), appWindow)).toBe(true);
  });

  it('rejects a different sender', () => {
    expect(isTrustedSender(event({ mainFrame }, mainFrame), appWindow)).toBe(false);
  });

  it('rejects a subframe of the app window', () => {
    expect(isTrustedSender(event(appContents, { routingId: 2, processId: 42 }), appWindow)).toBe(
      false,
    );
  });

  it('rejects a missing sender frame', () => {
    expect(isTrustedSender(event(appContents, null), appWindow)).toBe(false);
  });

  it('rejects a destroyed window', () => {
    expect(
      isTrustedSender(event(appContents, mainFrame), {
        ...appWindow,
        isDestroyed: () => true,
      }),
    ).toBe(false);
  });

  it('rejects a missing window', () => {
    expect(isTrustedSender(event(appContents, mainFrame), null)).toBe(false);
  });
});
