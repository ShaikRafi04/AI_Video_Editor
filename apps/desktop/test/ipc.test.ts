import { describe, expect, it } from 'vitest';
import {
  isSameFrame,
  pingRequestSchema,
  pingResponseSchema,
  type FrameIdentity,
} from '../src/shared/ipc';

describe('ping IPC contract', () => {
  it('accepts an empty request', () => {
    expect(pingRequestSchema.safeParse([]).success).toBe(true);
  });

  it('rejects unexpected request arguments', () => {
    expect(pingRequestSchema.safeParse(['unexpected']).success).toBe(false);
  });

  it('accepts only pong as a response', () => {
    expect(pingResponseSchema.safeParse('pong').success).toBe(true);
    expect(pingResponseSchema.safeParse('ping').success).toBe(false);
  });
});

describe('isSameFrame', () => {
  const mainFrame: FrameIdentity = { routingId: 1, processId: 42 };

  it('matches a frame with the same routing and process ids', () => {
    expect(isSameFrame({ routingId: 1, processId: 42 }, mainFrame)).toBe(true);
  });

  it('rejects a different routing id', () => {
    expect(isSameFrame({ routingId: 2, processId: 42 }, mainFrame)).toBe(false);
  });

  it('rejects a different process id', () => {
    expect(isSameFrame({ routingId: 1, processId: 43 }, mainFrame)).toBe(false);
  });

  it('rejects a missing frame', () => {
    expect(isSameFrame(null, mainFrame)).toBe(false);
  });
});
