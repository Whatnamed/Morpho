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

const skillId = z.string().min(1).max(300);
const file = z.string().min(1).max(1024);
const scope = { projectId: Id.optional() };
const skill = { ...scope, skillId };
export const MAX_SKILL_FILE_BYTES = 256 * 1024;
const fileVersion = z.string().regex(/^[a-f0-9]{64}$/);
const failure = z.strictObject({ ok: z.literal(false), error: z.strictObject({
  code: z.enum(['invalid', 'closed', 'storage']), message: z.string()
}) });

export const SkillManagementRequest = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('detail'), ...skill, file: file.optional() }),
  z.strictObject({ type: z.literal('save'), ...skill, file, expectedVersion: fileVersion, text: z.string().max(MAX_SKILL_FILE_BYTES) }),
  z.strictObject({ type: z.literal('create'), ...scope, name: z.string().min(1).max(120), description: z.string().min(1).max(1000) }),
  z.strictObject({ type: z.literal('copy'), ...skill }),
  z.strictObject({ type: z.literal('delete'), ...skill })
]);
export type SkillManagementRequest = z.infer<typeof SkillManagementRequest>;

export const SkillDetail = z.strictObject({
  kind: z.literal('detail'),
  files: z.array(z.strictObject({ path: file, previewable: z.boolean(), openable: z.boolean() })),
  preview: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('text'), text: z.string(), markdown: z.boolean(), editVersion: fileVersion.optional() }),
    z.strictObject({ kind: z.literal('unavailable'), message: z.string() })
  ]),
  file,
  omittedFiles: z.boolean(),
  canOpen: z.boolean(),
  canLocate: z.boolean(),
  canDelete: z.boolean()
});
export type SkillDetail = z.infer<typeof SkillDetail>;

export const SkillManagementResult = z.discriminatedUnion('ok', [
  failure.extend({ error: z.strictObject({ code: z.enum(['invalid', 'closed', 'storage', 'conflict']), message: z.string() }) }),
  z.strictObject({ ok: z.literal(true), value: z.discriminatedUnion('kind', [
    SkillDetail,
    z.strictObject({ kind: z.literal('saved') }),
    z.strictObject({ kind: z.literal('changed'), skillId, catalog: SkillCatalog })
  ]) })
]);
export type SkillManagementResult = z.infer<typeof SkillManagementResult>;

export const SkillOpenRequest = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('root'), ...scope }),
  z.strictObject({ type: z.literal('mount'), ...scope, mountId: Id }),
  z.strictObject({ type: z.literal('package'), ...skill }),
  z.strictObject({ type: z.literal('file'), ...skill, file, action: z.enum(['open', 'locate']) })
]);
export type SkillOpenRequest = z.infer<typeof SkillOpenRequest>;

// Main consumes the resolved path. The Renderer receives only the outcome.
export const SkillOpenTarget = z.discriminatedUnion('ok', [
  failure,
  z.strictObject({ ok: z.literal(true), value: z.strictObject({ path: z.string().min(1), action: z.enum(['open', 'locate']) }) })
]);
export type SkillOpenTarget = z.infer<typeof SkillOpenTarget>;
export const SkillOpenResult = z.discriminatedUnion('ok', [failure, z.strictObject({ ok: z.literal(true) })]);
export type SkillOpenResult = z.infer<typeof SkillOpenResult>;

export const SkillChangeEvent = z.strictObject({ projectId: Id.optional() });
export type SkillChangeEvent = z.infer<typeof SkillChangeEvent>;
