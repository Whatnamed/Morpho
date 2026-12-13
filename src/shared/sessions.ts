import { z } from 'zod';
import { CanvasPoint, ExplicitAiRef, Id, MemoryProvenance, WorkLocation, Content, SourceRef, AssetRef, FileRef } from './projects';
import { DocumentExcerpt, DocumentLocator, DocumentScope, DocumentVersion } from './documents';
import { Thinking, UsageReport } from './model-config';

export { ExplicitAiRef, MemoryProvenance };
export const ChatDraft = z.strictObject({
  text: z.string().max(64000),
  refs: z.array(ExplicitAiRef).max(24),
  skills: z.array(z.string().min(1).max(300)).max(8).optional()
});
export type ChatDraft = z.infer<typeof ChatDraft>;
const session = { projectId: Id, sessionId: Id };
const ChatPosition = z.strictObject({
  scroll: z.strictObject({ bottom: z.boolean(), top: z.number().nonnegative(), seq: z.number().int().positive().optional(), offset: z.number().optional() }).optional(),
  work: WorkLocation.optional()
});
export type ChatPosition = z.infer<typeof ChatPosition>;
export const SessionRequest = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('activity'), projectId: Id }),
  z.strictObject({ type: z.literal('list'), projectId: Id }),
  z.strictObject({ type: z.literal('create'), projectId: Id }),
  ...(['get', 'select', 'compact', 'retrySave', 'delete'] as const).map((type) =>
    z.strictObject({ type: z.literal(type), ...session })
  ),
  z.strictObject({ type: z.literal('rename'), ...session, name: z.string().trim().min(1).max(100) }),
  z.strictObject({ type: z.literal('position'), ...session, position: ChatPosition }),
  z.strictObject({ type: z.literal('copyEntry'), ...session, runId: Id, seq: z.number().int().positive() }),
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
  updated: z.number(),
  position: ChatPosition.optional()
});
export type SessionInfo = z.infer<typeof SessionInfo>;
export const ChatSource = z.object({
  title: z.string(), objectId: Id.optional(), revisionId: Id.optional(), instanceId: Id.optional(),
  assetId: Id.optional(), fileId: Id.optional(), version: DocumentVersion.optional(),
  scope: DocumentScope.optional(), locator: DocumentLocator.optional(), excerpt: z.string().optional(), image: z.boolean().optional(), purpose: z.string().optional()
});
export type ChatSource = z.infer<typeof ChatSource>;
export const TopicConflict = z.object({
  objectId: Id, revisionId: Id, currentRevisionId: Id, excerpt: DocumentExcerpt.optional(), base: Content, current: Content, proposed: Content,
  inputs: z.array(SourceRef), assets: z.array(AssetRef), files: z.array(FileRef), memoryRef: MemoryProvenance.optional()
});
export type TopicConflict = z.infer<typeof TopicConflict>;
const EntryView = z.object({
  seq: z.number(),
  runId: Id,
  role: z.enum(['user', 'assistant', 'toolResult', 'queued', 'observation']),
  text: z.string(),
  reasoning: z.string().optional(),
  calls: z.array(z.string()).optional(),
  sources: z.array(ChatSource).optional(),
  conflict: TopicConflict.optional(),
  observationId: Id.optional(),
  operationId: Id.optional(),
  tool: z.string().optional(),
  isError: z.boolean().optional(),
  modelRequired: z.enum(['vision','image']).optional(),
  instanceId: Id.optional(),
  resultObjectId: Id.optional(),
  htmlResult: z.object({objectId:Id,revisionId:Id,title:z.string(),placementNote:z.string().optional()}).optional(),
  explorationId: Id.optional(),
  usage: UsageReport.nullish(),
  deliveryStatus: z.enum(['sent', 'read_not_sent']).optional(),
  readingRange: z.string().optional(),
  webLinks: z.array(z.url().max(2048)).max(10).optional(),
  skillUsed: z
    .object({ id: z.string(), name: z.string(), path: z.string(), explicit: z.boolean() })
    .optional(),
  selectedSkills: z.array(z.string()).optional(),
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
  hasHistoricalPixels: z.boolean().optional(),
  live: z
    .object({
      runId: Id,
      version: z.number(),
      text: z.string(),
      reasoning: z.string(),
      tool: z.string(),
      readingObjectIds: z.array(Id).optional(),
      readingLabel: z.string().optional(),
      requiresVision: z.boolean().optional()
    })
    .nullable()
});
export type SessionView = z.infer<typeof SessionView>;
export const SessionResult = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('activity'), count: z.number().int().nonnegative() }),
  z.strictObject({ kind: z.literal('sessions'), selected: Id, items: z.array(z.object({
    id: Id, name: z.string(), updated: z.number(), running: z.boolean(), approval: z.boolean(),
    images: z.enum(['pending', 'attention', 'ready']).nullable(), saveError: z.boolean()
  })) }),
  z.strictObject({ kind: z.literal('session'), view: SessionView }),
  z.strictObject({ kind: z.literal('saved') }),
  z.strictObject({ kind: z.literal('copy'), text: z.string() }),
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
