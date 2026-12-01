import { z } from 'zod';
import { Id } from './projects';
import { MountedSkillDir } from './preferences';

export const SkillSource = z.enum(['builtin', 'user', 'external', 'project']);
export type SkillSource = z.infer<typeof SkillSource>;

export const SkillProjectOverride = z.enum(['inherit', 'enable', 'disable']);
export type SkillProjectOverride = z.infer<typeof SkillProjectOverride>;

export const SkillSummary = z.strictObject({
  id: z.string().min(1).max(300),
  source: SkillSource,
  mountId: Id.optional(),
  name: z.string(),
  description: z.string(),
  relativePath: z.string(),
  status: z.enum(['valid', 'invalid']),
  error: z.string().optional(),
  globalEnabled: z.boolean().nullable(),
  projectOverride: SkillProjectOverride.nullable(),
  effectiveEnabled: z.boolean(),
  conflict: z.boolean(),
  conflictWith: z.array(z.string()).default([])
});
export type SkillSummary = z.infer<typeof SkillSummary>;

export const SkillCatalog = z.strictObject({
  skills: z.array(SkillSummary),
  mountedDirs: z.array(MountedSkillDir),
  effectiveIds: z.array(z.string()),
  userSkillsDir: z.string(),
  projectSkillsDir: z.string().nullable()
});
export type SkillCatalog = z.infer<typeof SkillCatalog>;

export const SkillRequest = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('list'), projectId: Id.optional() }),
  z.strictObject({ type: z.literal('refresh'), projectId: Id.optional() }),
  z.strictObject({ type: z.literal('setGlobal'), skillId: z.string().min(1).max(300), enabled: z.boolean(), projectId: Id.optional() }),
  z.strictObject({ type: z.literal('setProject'), projectId: Id, skillId: z.string().min(1).max(300), mode: SkillProjectOverride }),
  z.strictObject({ type: z.literal('mount'), path: z.string().min(1).max(2000), label: z.string().trim().min(1).max(200).optional(), projectId: Id.optional() }),
  z.strictObject({ type: z.literal('unmount'), mountId: Id, projectId: Id.optional() })
]);
export type SkillRequest = z.infer<typeof SkillRequest>;

export const SkillResult = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), value: SkillCatalog }),
  z.strictObject({ ok: z.literal(false), error: z.strictObject({ code: z.enum(['invalid', 'closed', 'storage']), message: z.string() }) })
]);
export type SkillResult = z.infer<typeof SkillResult>;
