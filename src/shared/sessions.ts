import { z } from 'zod';
import { CanvasPoint, ExplicitAiRef, Id, MemoryProvenance } from './projects';
import { Thinking, UsageReport } from './model-config';

export { ExplicitAiRef, MemoryProvenance };
export const ChatDraft = z.strictObject({
  text: z.string().max(64000),
  refs: z.array(ExplicitAiRef).max(24),
  skills: z.array(z.string().min(1).max(300)).max(8).optional()
});
export type ChatDraft = z.infer<typeof ChatDraft>;
const session = { projectId: Id, sessionId: Id };
export const SessionRequest = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('activity'), projectId: Id }),
  z.strictObject({ type: z.literal('list'), projectId: Id }),
  z.strictObject({ type: z.literal('create'), projectId: Id }),
  ...(['get', 'select', 'compact', 'retrySave'] as const).map((type) =>
    z.strictObject({ type: z.literal(type), ...session })
  ),
  z.strictObject({ type: z.literal('draft'), ...session, draft: ChatDraft }),
  z.strictObject({ type: z.literal('settings'), ...session, modelId: Id.nullable(), thinking: Thinking.nullable() }),
  z.strictObject({type:z.literal('reviewImages'),...session,operationId:Id}),
  z.strictObject({ type: z.literal('send'), ...session, draft: ChatDraft, workPoint: CanvasPoint.optional() }),
  z.strictObject({ type: z.literal('steer'), ...session, runId: Id, text: z.string().trim().min(1).max(64000) }),
  z.strictObject({ type: z.literal('stop'), ...session, runId: Id })
]);
export type SessionRequest = z.infer<typeof SessionRequest>;
export const RunStatus = z.enum(['running', 'completed', 'stopped', 'failed', 'interrupted', 'awaiting_approval']);
export type RunStatus = z.infer<typeof RunStatus>;
export const RunInfo = z.object({
  id: Id,
  status: RunStatus,
  reason: z.string().nullable(),
  deliveredThroughSeq: z.number().int().nonnegative().optional(),
  memoryVersion: z.number().int().nonnegative().optional(),
  memoryRevisionId: Id.nullable().optional(),
  memoryCoverage: z.enum(['empty', 'full', 'partial', 'omitted']).optional()
});
export const SessionInfo = z.object({
  id: Id,
  name: z.string(),
  draft: ChatDraft,
  modelId: Id.nullable(),
  thinking: Thinking.nullable(),
  updated: z.number()
});
export type SessionInfo = z.infer<typeof SessionInfo>;
const EntryView = z.object({
  seq: z.number(),
  runId: Id,
  role: z.enum(['user', 'assistant', 'toolResult', 'queued', 'observation']),
  text: z.string(),
  reasoning: z.string().optional(),
  tool: z.string().optional(),
  isError: z.boolean().optional(),
  instanceId: Id.optional(),
  usage: UsageReport.nullish(),
  deliveryStatus: z.enum(['sent', 'read_not_sent']).optional(),
  readingRange: z.string().optional(),
  skillUsed: z
    .object({ id: z.string(), name: z.string(), path: z.string(), explicit: z.boolean() })
    .optional(),
  explicitSkills: z.array(z.object({ id: z.string(), name: z.string() })).optional(),
  memoryUpdate: z
    .object({ version: z.number().int().nonnegative(), undoToken: Id.optional(), summary: z.string() })
    .optional(),
  memoryRef: MemoryProvenance.nullish()
});
export const SessionView = z.object({
  session: SessionInfo,
  entries: z.array(EntryView),
  runs: z.array(RunInfo),
  saveError: z.string().nullable(),
  estimate: z.number(),
  checkpoint: z.number().nullable(),
  live: z
    .object({
      runId: Id,
      version: z.number(),
      text: z.string(),
      reasoning: z.string(),
      tool: z.string(),
      readingObjectIds: z.array(Id).optional(),
      readingLabel: z.string().optional()
    })
    .nullable()
});
export type SessionView = z.infer<typeof SessionView>;
export const SessionResult = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('activity'), count: z.number().int().nonnegative() }),
  z.strictObject({ kind: z.literal('sessions'), selected: Id, items: z.array(z.object({ id: Id, name: z.string() })) }),
  z.strictObject({ kind: z.literal('session'), view: SessionView }),
  z.strictObject({ kind: z.literal('saved') }),
  z.strictObject({ kind: z.literal('accepted'), runId: Id }),
  z.strictObject({ kind: z.literal('sessionError'), code: z.string(), message: z.string() })
]);
export type SessionResult = z.infer<typeof SessionResult>;
export const SessionEvent = z.union([
  z.strictObject({ ...session, type: z.literal('warning'), value: z.string() }),
  z.strictObject({
    ...session,
    runId: Id,
    version: z.number(),
    type: z.enum(['changed', 'text', 'reasoning', 'tool']),
    value: z.string().optional()
  }),
  z.strictObject({
    ...session,
    runId: Id,
    version: z.number(),
    type: z.literal('reading'),
    objectIds: z.array(Id),
    value: z.string()
  }),
  z.strictObject({
    ...session,
    runId: Id,
    version: z.number(),
    type: z.literal('memory'),
    versionNumber: z.number().int().nonnegative(),
    value: z.string(),
    undoToken: Id.optional()
  })
]);
export type SessionEvent = z.infer<typeof SessionEvent>;
