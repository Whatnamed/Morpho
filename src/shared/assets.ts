import { z } from 'zod';
import { Asset, Id } from './projects';
export const Source = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('file'), id: Id }),
  z.strictObject({ kind: z.literal('asset'), id: Id }),
  z.strictObject({ kind: z.literal('frozen'), id: Id })
]);
export type Source = z.infer<typeof Source>;
export const ProjectFile = z.strictObject({ id: Id, path: z.string(), name: z.string(), type: z.string(), bytes: z.number(), mtime: z.number(), status: z.enum(['available','changed','missing']), assetId: Id.nullable() });
export type ProjectFile = z.infer<typeof ProjectFile>;
export const AssetRequest = z.discriminatedUnion('type', [
 z.strictObject({ type: z.literal('scan'), projectId: Id }),
 z.strictObject({ type: z.literal('import'), projectId: Id, path: z.string() }),
 z.strictObject({ type: z.literal('read'), projectId: Id, source: Source, start: z.number().int().positive().default(1), count: z.number().int().min(1).max(20).default(1) }),
 z.strictObject({ type: z.literal('freeze'), projectId: Id, source: Source }),
 z.strictObject({ type: z.literal('release'), projectId: Id, source: Source }),
 z.strictObject({ type: z.literal('persist'), projectId: Id, source: Source, reason: z.enum(['paid-input','derived-source','history','attachment','adopt-version']) }),
 z.strictObject({ type: z.literal('resolve'), projectId: Id, source: Source, variant: z.enum(['original','thumb','page']), page: z.number().int().positive().default(1) })
]);
export type AssetRequest = z.infer<typeof AssetRequest>;
export const Metadata = z.strictObject({ mime: z.string(), width: z.number().optional(), height: z.number().optional(), pages: z.number().optional() });
export const AssetValue = z.strictObject({ files: z.array(ProjectFile).optional(), file: ProjectFile.optional(), asset: Asset.optional(), source: Source.optional(), metadata: Metadata.optional(), path: z.string().optional(), total: z.number().optional(), start: z.number().optional(), end: z.number().optional(), truncated: z.boolean().optional(), parts: z.array(z.strictObject({ position: z.number(), text: z.string(), noText: z.boolean().optional() })).optional() });
export type AssetValue = z.infer<typeof AssetValue>;
export const AssetResult = z.discriminatedUnion('ok', [z.strictObject({ ok: z.literal(true), value: AssetValue }), z.strictObject({ ok: z.literal(false), error: z.string(), saveFailed: z.boolean().optional(), publishedPath: z.string().optional() })]);
export type AssetResult = z.infer<typeof AssetResult>;
