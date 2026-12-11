import { z } from 'zod';
import { Id, ProjectInfo } from './projects';

const source = { projectId: Id, includesChat: z.boolean() };
const target = { parent: z.string().min(1), name: z.string().trim().min(1).max(200) };
const path = z.string().min(1);
export const BackupHostRequest = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('inspect'), source: path }),
  z.strictObject({ type: z.literal('backup'), ...source, destination: path, appData: path }),
  z.strictObject({ type: z.literal('copy'), ...source, ...target, appData: path }),
  z.strictObject({ type: z.literal('restore'), source: path, ...target, appData: path })
]);
export type BackupHostRequest = z.infer<typeof BackupHostRequest>;
const failure = z.strictObject({ status: z.literal('failed'), message: z.string() });
const complete = { status: z.literal('complete'), missing: z.array(z.string()), includesChat: z.boolean(), project: ProjectInfo.optional() };
const summary = { status: z.literal('inspected'), name: z.string(), includesChat: z.boolean() };
export const BackupHostResult = z.discriminatedUnion('status', [
  failure, z.strictObject(summary), z.strictObject({ ...complete, path })
]);
export type BackupHostResult = z.infer<typeof BackupHostResult>;

export const BackupAction = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('inspect') }),
  z.strictObject({ type: z.literal('location'), name: target.name, choose: z.boolean().optional() }),
  z.strictObject({ type: z.literal('backup'), ...source, name: target.name }),
  z.strictObject({ type: z.literal('copy'), ...source, ...target }),
  z.strictObject({ type: z.literal('restore'), token: Id, ...target })
]);
export type BackupAction = z.infer<typeof BackupAction>;
export const BackupResult = z.discriminatedUnion('status', [
  failure,
  z.strictObject({ status: z.literal('cancelled') }),
  z.strictObject({ ...summary, token: Id }),
  z.strictObject({ status: z.literal('location'), parent: path, name: target.name }),
  z.strictObject({ ...complete, locationId: Id })
]);
export type BackupResult = z.infer<typeof BackupResult>;
