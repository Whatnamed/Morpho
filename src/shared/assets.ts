import { z } from 'zod';
import { Asset, Id } from './projects';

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
  status: z.enum(['available', 'changed', 'missing']),
  assetId: Id.nullable()
});
export type ProjectFile = z.infer<typeof ProjectFile>;

export const FileEntryRef = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('file'), fileId: Id }),
  z.strictObject({ kind: z.literal('directory'), dirPath: z.string().min(1) })
]);
export type FileEntryRef = z.infer<typeof FileEntryRef>;

export const ProtectionBlocker = z.strictObject({
  kind: z.enum(['object', 'placement', 'undo', 'agent', 'image', 'frozen', 'system']),
  id: z.string().optional(),
  label: z.string(),
  reason: z.string(),
  nextStep: z.string()
});
export type ProtectionBlocker = z.infer<typeof ProtectionBlocker>;

export const FileOpOutcome = z.strictObject({
  ok: z.boolean(),
  kind: z.enum(['file', 'directory', 'object']),
  fromPath: z.string(),
  toPath: z.string().optional(),
  error: z.string().optional(),
  blockers: z.array(ProtectionBlocker).optional()
});
export type FileOpOutcome = z.infer<typeof FileOpOutcome>;

export const AdoptBoundObject = z.strictObject({
  objectId: Id,
  kind: z.string(),
  title: z.string(),
  rowVersion: z.number().int().positive(),
  upToDate: z.boolean(),
  oldVersionAvailable: z.boolean(),
  oldAssetId: Id.optional()
});
export type AdoptBoundObject = z.infer<typeof AdoptBoundObject>;

export const AdoptPreview = z.strictObject({
  fileId: Id,
  path: z.string(),
  status: z.enum(['available', 'changed', 'missing']),
  bytes: z.number(),
  mime: z.string().optional(),
  readable: z.boolean(),
  readError: z.string().optional(),
  boundObjects: z.array(AdoptBoundObject),
  hasOldSnapshot: z.boolean()
});
export type AdoptPreview = z.infer<typeof AdoptPreview>;

export const TrashItem = z.strictObject({
  id: Id,
  kind: z.enum(['object', 'file']),
  targetId: z.string(),
  name: z.string(),
  itemType: z.string(),
  originalPath: z.string().nullable(),
  assetId: Id.nullable(),
  deletedAt: z.number(),
  status: z.enum(['trashed', 'purge_failed']),
  missingFile: z.boolean().optional(),
  error: z.string().optional()
});
export type TrashItem = z.infer<typeof TrashItem>;

export const PurgeOutcome = z.strictObject({
  trashId: Id,
  name: z.string(),
  outcome: z.enum(['purged', 'protected', 'failed']),
  error: z.string().optional(),
  blockers: z.array(ProtectionBlocker).optional()
});
export type PurgeOutcome = z.infer<typeof PurgeOutcome>;

export const ObjectTarget = z.strictObject({
  objectId: Id,
  expectedRowVersion: z.number().int().positive()
});
export type ObjectTarget = z.infer<typeof ObjectTarget>;

export const AssetRequest = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('scan'), projectId: Id }),
  z.strictObject({ type: z.literal('import'), projectId: Id, path: z.string() }),
  z.strictObject({ type: z.literal('read'), projectId: Id, source: Source, start: z.number().int().positive().default(1), count: z.number().int().min(1).max(20).default(1) }),
  z.strictObject({ type: z.literal('freeze'), projectId: Id, source: Source }),
  z.strictObject({ type: z.literal('release'), projectId: Id, source: Source }),
  z.strictObject({ type: z.literal('persist'), projectId: Id, source: Source, reason: z.enum(['paid-input', 'derived-source', 'history', 'attachment', 'adopt-version']) }),
  z.strictObject({ type: z.literal('resolve'), projectId: Id, source: Source, variant: z.enum(['original', 'thumb', 'page']), page: z.number().int().positive().default(1) }),
  z.strictObject({ type: z.literal('resolveHostPath'), projectId: Id, kind: z.enum(['file', 'directory']), fileId: Id.optional(), dirPath: z.string().optional() }),
  z.strictObject({ type: z.literal('createFolder'), projectId: Id, parentDir: z.string(), name: z.string().min(1).max(200) }),
  z.strictObject({ type: z.literal('renameEntry'), projectId: Id, kind: z.enum(['file', 'directory']), fileId: Id.optional(), dirPath: z.string().optional(), newName: z.string().min(1).max(200) }),
  z.strictObject({ type: z.literal('moveEntries'), projectId: Id, items: z.array(FileEntryRef).min(1).max(1024), targetDir: z.string() }),
  z.strictObject({ type: z.literal('inspectAdopt'), projectId: Id, fileId: Id }),
  z.strictObject({ type: z.literal('adoptVersion'), projectId: Id, fileId: Id, targets: z.array(ObjectTarget).max(256).default([]) }),
  z.strictObject({ type: z.literal('relinkFile'), projectId: Id, fileId: Id, targetFileId: Id.optional(), externalPath: z.string().min(1).optional(), targets: z.array(ObjectTarget).max(256).optional() }),
  z.strictObject({ type: z.literal('listTrash'), projectId: Id }),
  z.strictObject({ type: z.literal('trashFiles'), projectId: Id, items: z.array(FileEntryRef).min(1).max(1024) }),
  z.strictObject({ type: z.literal('trashObjects'), projectId: Id, items: z.array(ObjectTarget).min(1).max(1024) }),
  z.strictObject({ type: z.literal('restoreTrash'), projectId: Id, trashId: Id, targetRelPath: z.string().min(1).optional() }),
  z.strictObject({ type: z.literal('purgeTrash'), projectId: Id, trashIds: z.array(Id).max(1024).optional(), emptyAll: z.boolean().optional() })
]);
export type AssetRequest = z.infer<typeof AssetRequest>;

export const Metadata = z.strictObject({ mime: z.string(), width: z.number().optional(), height: z.number().optional(), pages: z.number().optional() });
export const AssetValue = z.strictObject({
  files: z.array(ProjectFile).optional(),
  directories: z.array(z.string()).optional(),
  warnings: z.array(z.string()).optional(),
  watching: z.boolean().optional(),
  watchError: z.string().optional(),
  file: ProjectFile.optional(),
  asset: Asset.optional(),
  source: Source.optional(),
  metadata: Metadata.optional(),
  path: z.string().optional(),
  createdPath: z.string().optional(),
  outcomes: z.array(FileOpOutcome).optional(),
  adopt: AdoptPreview.optional(),
  relink: z.strictObject({
    sameBytes: z.boolean(),
    fileId: Id,
    path: z.string(),
    assetId: Id.optional(),
    updatedObjects: z.number().int().nonnegative()
  }).optional(),
  trashItems: z.array(TrashItem).optional(),
  restore: z.strictObject({
    kind: z.enum(['object', 'file']),
    restoredPath: z.string().optional(),
    warnings: z.array(z.string()).optional(),
    conflict: z.boolean().optional(),
    suggestedPath: z.string().optional()
  }).optional(),
  purgeOutcomes: z.array(PurgeOutcome).optional(),
  total: z.number().optional(),
  start: z.number().optional(),
  end: z.number().optional(),
  truncated: z.boolean().optional(),
  parts: z.array(z.strictObject({ position: z.number(), text: z.string(), noText: z.boolean().optional() })).optional()
});
export type AssetValue = z.infer<typeof AssetValue>;

export const AssetResult = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), value: AssetValue }),
  z.strictObject({ ok: z.literal(false), error: z.string(), saveFailed: z.boolean().optional(), publishedPath: z.string().optional(), blockers: z.array(ProtectionBlocker).optional() })
]);
export type AssetResult = z.infer<typeof AssetResult>;

export const AssetEvent = z.strictObject({
  projectId: Id,
  kind: z.enum(['files-changed', 'trash-changed', 'watch-status']),
  watching: z.boolean().optional(),
  watchError: z.string().optional(),
  added: z.array(z.string()).optional(),
  changed: z.array(z.string()).optional(),
  missing: z.array(z.string()).optional()
});
export type AssetEvent = z.infer<typeof AssetEvent>;
