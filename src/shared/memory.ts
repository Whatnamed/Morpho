import { z } from 'zod';
import { Id } from './projects';

export const MemoryContent = z.string().max(128_000);
export const MemoryActor = z.enum(['user', 'agent', 'undo']);
export type MemoryActor = z.infer<typeof MemoryActor>;
export const MemorySourceKind = z.enum(['user_edit', 'user_message', 'ui_explicit', 'undo']);
export type MemorySourceKind = z.infer<typeof MemorySourceKind>;

export const MemoryRevisionInfo = z.strictObject({
  id: Id,
  version: z.number().int().positive(),
  parentRevisionId: Id.nullable(),
  actor: MemoryActor,
  summary: z.string().max(500),
  sourceKind: MemorySourceKind,
  sourceSessionId: Id.nullable(),
  sourceSeq: z.number().int().positive().nullable(),
  sourceRunId: Id.nullable(),
  sourceExcerpt: z.string().max(1000),
  createdAt: z.number().int().nonnegative()
});
export type MemoryRevisionInfo = z.infer<typeof MemoryRevisionInfo>;

export const MemoryState = z.strictObject({
  projectId: Id,
  revisionId: Id.nullable(),
  version: z.number().int().nonnegative(),
  content: MemoryContent,
  updatedAt: z.number().int().nonnegative().nullable(),
  lastChange: MemoryRevisionInfo.nullable(),
  recentRevisions: z.array(MemoryRevisionInfo).default([]),
  hasUnsavedFailure: z.boolean().default(false)
});
export type MemoryState = z.infer<typeof MemoryState>;

export const MemoryRequest = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('get'), projectId: Id }),
  z.strictObject({ type: z.literal('history'), projectId: Id }),
  z.strictObject({ type: z.literal('revision'), projectId: Id, revisionId: Id }),
  z.strictObject({
    type: z.literal('save'),
    projectId: Id,
    expectedVersion: z.number().int().nonnegative(),
    content: MemoryContent,
    summary: z.string().max(500).optional()
  }),
  z.strictObject({
    type: z.literal('recordExplicit'),
    projectId: Id,
    expectedVersion: z.number().int().nonnegative(),
    sessionId: Id,
    seq: z.number().int().positive(),
    runId: Id,
    content: MemoryContent.optional(),
    appendText: z.string().trim().min(1).max(16_000).optional(),
    summary: z.string().max(500).optional()
  }),
  z.strictObject({
    type: z.literal('undo'),
    projectId: Id,
    token: Id
  }),
  z.strictObject({
    type: z.literal('discardFailure'),
    projectId: Id
  })
]);
export type MemoryRequest = z.infer<typeof MemoryRequest>;

export const MemoryResult = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    value: z.strictObject({
      state: MemoryState.optional(),
      history: z.strictObject({currentId:Id.nullable(), revisions:z.array(MemoryRevisionInfo)}).optional(),
      revision: z.strictObject({info:MemoryRevisionInfo,content:MemoryContent,sourceAvailable:z.boolean()}).optional(),
      undoToken: Id.optional(),
      unchanged: z.boolean().optional(),
      exportPath: z.string().optional()
    })
  }),
  z.strictObject({
    ok: z.literal(false),
    error: z.strictObject({
      code: z.enum(['conflict', 'invalid', 'closed', 'storage']),
      message: z.string(),
      baseline: z.number().optional(),
      current: MemoryState.optional()
    })
  })
]);
export type MemoryResult = z.infer<typeof MemoryResult>;

export const MemoryChangeEvent = z.strictObject({
  projectId: Id,
  version: z.number().int().nonnegative(),
  revisionId: Id.nullable(),
  actor: MemoryActor,
  summary: z.string(),
  undoToken: Id.optional()
});
export type MemoryChangeEvent = z.infer<typeof MemoryChangeEvent>;
