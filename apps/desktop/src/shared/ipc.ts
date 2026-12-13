import { z } from 'zod';

export const PING_CHANNEL = 'ping' as const;

export const pingRequestSchema = z.tuple([]);
export const pingResponseSchema = z.literal('pong');

export type PingResponse = z.infer<typeof pingResponseSchema>;

export interface AveApi {
  ping(): Promise<PingResponse>;
}

export interface FrameIdentity {
  readonly routingId: number;
  readonly processId: number;
}

export function isSameFrame(sender: FrameIdentity | null, main: FrameIdentity): boolean {
  return (
    sender !== null && sender.routingId === main.routingId && sender.processId === main.processId
  );
}
