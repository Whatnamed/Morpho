import { z } from 'zod';

export const ConnectionState = z.strictObject({
  status: z.enum(['connecting', 'ready', 'disconnected', 'error', 'stopping']),
  message: z.string()
});
export type ConnectionState = z.infer<typeof ConnectionState>;
export const ProbeReport = z.strictObject({
  sqlite: z.string(), journalMode: z.literal('wal'), synchronous: z.literal(2),
  foreignKeys: z.literal(1), committed: z.literal(true), foreignKeyRejected: z.literal(true),
  ftsMatches: z.literal(1), backupRows: z.literal(1),
  piCore: z.string(), piAi: z.string(), piCorePath: z.string(), piAiPath: z.string()
});
export const RuntimeInfo = z.strictObject({
  pid: z.number().int().positive(), node: z.string(), electron: z.string(),
  entry: z.string(), probe: ProbeReport.optional()
});
export type RuntimeInfo = z.infer<typeof RuntimeInfo>;
export const EmptyRequest = z.strictObject({});
export const HostRequest = z.strictObject({
  type: z.literal('request'), id: z.string().min(1),
  method: z.enum(['runtime', 'shutdown']), input: EmptyRequest
});
export const HostMessage = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ready') }),
  z.strictObject({ type: z.literal('fatal'), error: z.string() }),
  z.strictObject({ type: z.literal('result'), id: z.string(), value: RuntimeInfo }),
  z.strictObject({ type: z.literal('failure'), id: z.string(), error: z.string() }),
  z.strictObject({ type: z.literal('closed'), id: z.string() })
]);
export const channels = {
  state: 'backend:state', runtime: 'backend:runtime', reconnect: 'backend:reconnect', changed: 'backend:changed'
} as const;
export interface DesktopApi {
  getState(): Promise<ConnectionState>;
  getRuntime(): Promise<RuntimeInfo>;
  reconnect(): Promise<ConnectionState>;
  onState(listener: (state: ConnectionState) => void): () => void;
}
