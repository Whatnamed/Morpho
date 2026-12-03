import { z } from 'zod';
import { Asset, Id, ObjectKind } from './projects';
export const Source = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('file'), id: Id }),
  z.strictObject({ kind: z.literal('asset'), id: Id }),
  z.strictObject({ kind: z.literal('frozen'), id: Id })
]);
export type Source = z.infer<typeof Source>;
export const ProjectFile = z.strictObject({
  id: Id,
  path: z.string(),
  name: z.string(),
  type: z.string(),
  bytes: z.number(),
  mtime: z.number(),
  ctime: z.number().optional(),
  status: z.enum(['available', 'changed', 'missing']),
  assetId: Id.nullable()
});
export type ProjectFile = z.infer<typeof ProjectFile>;
export const FileTarget = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('file'), fileId: Id }),
  z.strictObject({ kind: z.literal('directory'), path: z.string().max(1000) })
]);
export type FileTarget = z.infer<typeof FileTarget>;
export const TrashTarget = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('file'), fileId: Id }),
  z.strictObject({ kind: z.literal('directory'), path: z.string().min(1).max(1000) }),
  z.strictObject({ kind: z.literal('object'), objectId: Id })
]);
export type TrashTarget = z.infer<typeof TrashTarget>;
export const AdoptObjectTarget = z.strictObject({
  objectId: Id,
  expectedRowVersion: z.number().int().positive()
});
export type AdoptObjectTarget = z.infer<typeof AdoptObjectTarget>;
export const FileBindingInfo = z.strictObject({
  objectId: Id,
  kind: ObjectKind,
  title: z.string(),
  rowVersion: z.number().int().positive(),
  headRevisionId: Id,
  hasOldBytes: z.boolean()
});
export type FileBindingInfo = z.infer<typeof FileBindingInfo>;
export const TrashItem = z.strictObject({
  id: Id,
  kind: z.enum(['file', 'directory', 'object']),
  targetId: z.string(),
  title: z.string(),
  itemType: z.string(),
  originalPath: z.string().nullable(),
  assetId: Id.nullable(),
  bytes: z.number().nullable(),
  deletedAt: z.number(),
  state: z.enum(['trashed', 'purging', 'purge_failed']),
  lastError: z.string().nullable(),
  hasThumb: z.boolean().optional()
});
export type TrashItem = z.infer<typeof TrashItem>;
export const BatchOperationItem = z.strictObject({
  label: z.string(),
  ok: z.boolean(),
  error: z.string().optional()
});
export type BatchOperationItem = z.infer<typeof BatchOperationItem>;
export const ProtectedTrashEntry = z.strictObject({
  id: z.string(),
  title: z.string(),
  reasons: z.array(z.string())
});
export type ProtectedTrashEntry = z.infer<typeof ProtectedTrashEntry>;
export const FailedTrashEntry = z.strictObject({
  id: z.string(),
  title: z.string(),
  error: z.string()
});
export type FailedTrashEntry = z.infer<typeof FailedTrashEntry>;
export const AssetEvent = z.strictObject({
  type: z.literal('filesChanged'),
  projectId: Id,
  files: z.array(ProjectFile),
  directories: z.array(z.string()),
  watchActive: z.boolean(),
  warnings: z.array(z.string()).optional()
});
export type AssetEvent = z.infer<typeof AssetEvent>;
export const AssetRequest = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('scan'), projectId: Id }),
  z.strictObject({ type: z.literal('import'), projectId: Id, path: z.string() }),
  z.strictObject({ type: z.literal('read'), projectId: Id, source: Source, start: z.number().int().positive().default(1), count: z.number().int().min(1).max(20).default(1) }),
  z.strictObject({ type: z.literal('freeze'), projectId: Id, source: Source }),
  z.strictObject({ type: z.literal('release'), projectId: Id, source: Source }),
  z.strictObject({ type: z.literal('persist'), projectId: Id, source: Source, reason: z.enum(['paid-input', 'derived-source', 'history', 'attachment', 'adopt-version']) }),
  z.strictObject({ type: z.literal('resolve'), projectId: Id, source: Source, variant: z.enum(['original', 'thumb', 'page']), page: z.number().int().positive().default(1) }),
  z.strictObject({ type: z.literal('createFolder'), projectId: Id, parentDir: z.string().max(1000).default(''), name: z.string().min(1).max(200) }),
  z.strictObject({ type: z.literal('renameEntry'), projectId: Id, target: FileTarget, newName: z.string().min(1).max(200) }),
  z.strictObject({ type: z.literal('moveEntries'), projectId: Id, targets: z.array(FileTarget).min(1).max(500), destinationDir: z.string().max(1000) }),
  z.strictObject({ type: z.literal('fileBindings'), projectId: Id, fileId: Id }),
  z.strictObject({ type: z.literal('adoptVersion'), projectId: Id, fileId: Id, targets: z.array(AdoptObjectTarget).max(500).default([]) }),
  z.strictObject({ type: z.literal('relinkFile'), projectId: Id, fileId: Id, targetFileId: Id, targets: z.array(AdoptObjectTarget).max(500).optional() }),
  z.strictObject({ type: z.literal('relinkExternal'), projectId: Id, fileId: Id, sourcePath: z.string().min(1), targets: z.array(AdoptObjectTarget).max(500).optional() }),
  z.strictObject({ type: z.literal('trashEntries'), projectId: Id, targets: z.array(TrashTarget).min(1).max(500) }),
  z.strictObject({ type: z.literal('listTrash'), projectId: Id }),
  z.strictObject({ type: z.literal('restoreTrash'), projectId: Id, trashId: Id, destinationPath: z.string().max(1000).optional() }),
  z.strictObject({ type: z.literal('purgeTrash'), projectId: Id, trashIds: z.array(Id).max(500).optional(), all: z.boolean().optional() }),
  z.strictObject({ type: z.literal('resolveEntry'), projectId: Id, target: FileTarget }),
  z.strictObject({ type: z.literal('resolveTrashThumb'), projectId: Id, trashId: Id })
]);
export type AssetRequest = z.infer<typeof AssetRequest>;
export const Metadata = z.strictObject({ mime: z.string(), width: z.number().optional(), height: z.number().optional(), pages: z.number().optional() });
export const AssetValue = z.strictObject({
  files: z.array(ProjectFile).optional(),
  directories: z.array(z.string()).optional(),
  warnings: z.array(z.string()).optional(),
  watchActive: z.boolean().optional(),
  file: ProjectFile.optional(),
  asset: Asset.optional(),
  source: Source.optional(),
  metadata: Metadata.optional(),
  path: z.string().optional(),
  total: z.number().optional(),
  start: z.number().optional(),
  end: z.number().optional(),
  truncated: z.boolean().optional(),
  parts: z.array(z.strictObject({ position: z.number(), text: z.string(), noText: z.boolean().optional() })).optional(),
  bindings: z.array(FileBindingInfo).optional(),
  trashItems: z.array(TrashItem).optional(),
  batchResults: z.array(BatchOperationItem).optional(),
  adoptedObjectIds: z.array(Id).optional(),
  remainingObjectIds: z.array(Id).optional(),
  restoredObjectId: Id.optional(),
  restoredPath: z.string().optional(),
  notes: z.array(z.string()).optional(),
  conflict: z.boolean().optional(),
  suggestedPath: z.string().optional(),
  purgedIds: z.array(Id).optional(),
  protectedItems: z.array(ProtectedTrashEntry).optional(),
  failedItems: z.array(FailedTrashEntry).optional(),
  relinkedFile: ProjectFile.optional(),
  sameBytes: z.boolean().optional()
});
export type AssetValue = z.infer<typeof AssetValue>;
export const AssetResult = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), value: AssetValue }),
  z.strictObject({
    ok: z.literal(false),
    error: z.string(),
    saveFailed: z.boolean().optional(),
    publishedPath: z.string().optional(),
    protectedItems: z.array(ProtectedTrashEntry).optional(),
    conflict: z.boolean().optional(),
    suggestedPath: z.string().optional()
  })
]);
export type AssetResult = z.infer<typeof AssetResult>;
