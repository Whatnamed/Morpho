import { z } from 'zod';
import { Asset, CanvasPoint, Id, ObjectKind } from './projects';
import { DocumentCursor, DocumentIdentity, DocumentInfo, DocumentPart, DocumentSelection, DocumentVersion, ExcerptEntry, PdfRegion, ReadingPosition } from './documents';
export const Source = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('file'), id: Id }),
  z.strictObject({ kind: z.literal('asset'), id: Id }),
  z.strictObject({ kind: z.literal('frozen'), id: Id })
]);
export type Source = z.infer<typeof Source>;
export function materialSource(asset: Pick<Asset,'id'|'ownership'>|null, fileId?: string, fixed = false): Exclude<Source,{kind:'frozen'}> | null {
  if (asset && (fixed || asset.ownership!=='user_file' || !fileId)) return {kind:'asset',id:asset.id};
  return fileId && !fixed ? {kind:'file',id:fileId} : null;
}
export const ProjectFile = z.strictObject({ id: Id, path: z.string(), name: z.string(), type: z.string(), bytes: z.number(), mtime: z.number(), status: z.enum(['available','changed','missing']), assetId: Id.nullable() });
export type ProjectFile = z.infer<typeof ProjectFile>;
const Directory = z.string().max(4096);
export const ResourceTarget = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('file'), id: Id }),
  z.strictObject({ kind: z.literal('folder'), path: Directory })
]);
export type ResourceTarget = z.infer<typeof ResourceTarget>;
export const TrashEntry = z.strictObject({ id: Id, kind: z.enum(['file','folder','object']), name: z.string(),
  original: z.string().nullable(), deletedAt: z.number(), objectKind:ObjectKind.nullable().optional(),
  missing: z.boolean().optional(), issue: z.string().optional() });
export type TrashEntry = z.infer<typeof TrashEntry>;
export const ResourceShell = z.strictObject({ target: ResourceTarget, action: z.enum(['open','directory','copy']) });
export const AssetRequest = z.discriminatedUnion('type', [
 z.strictObject({ type: z.literal('scan'), projectId: Id }),
 z.strictObject({ type: z.literal('listFiles'), projectId: Id }),
 z.strictObject({ type: z.literal('listTrash'), projectId: Id }),
 z.strictObject({ type: z.literal('mkdir'), projectId: Id, parent: Directory, name: z.string().max(255) }),
 z.strictObject({ type: z.literal('rename'), projectId: Id, target: ResourceTarget, name: z.string().max(255) }),
 z.strictObject({ type: z.literal('move'), projectId: Id, targets: z.array(ResourceTarget).min(1).max(1024), parent: Directory }),
 z.strictObject({ type: z.literal('trashFiles'), projectId: Id, targets: z.array(ResourceTarget).min(1).max(1024) }),
 z.strictObject({ type: z.literal('dismissMissing'), projectId: Id, fileIds: z.array(Id).min(1).max(1024) }),
 z.strictObject({ type: z.literal('trashObject'), projectId: Id, objectId: Id, expectedRowVersion: z.number().int().positive() }),
 z.strictObject({ type: z.literal('cleanExploration'), projectId: Id, batchId: Id, preview: z.boolean() }),
 z.strictObject({ type: z.literal('restoreTrash'), projectId: Id, id: Id, parent: Directory.optional(), name: z.string().max(255).optional() }),
 z.strictObject({ type: z.literal('purgeTrash'), projectId: Id, ids: z.array(Id).min(1).max(1024).optional(), confirmed: z.literal(true) }),
 z.strictObject({ type: z.literal('fileVersion'), projectId: Id, fileId: Id }),
 z.strictObject({ type: z.literal('adopt'), projectId: Id, fileId: Id, sha256: z.hash('sha256'), objectId: Id.optional(), expectedRowVersion: z.number().int().positive().optional() }),
 z.strictObject({ type: z.literal('relink'), projectId: Id, fileId: Id, targetId: Id }),
 z.strictObject({ type: z.literal('relinkExternal'), projectId: Id, fileId: Id, path: z.string() }),
 z.strictObject({ type: z.literal('chooseRelink'), projectId: Id, fileId: Id }),
 z.strictObject({ type: z.literal('resourceShell'), projectId: Id, ...ResourceShell.shape }),
 z.strictObject({ type: z.literal('import'), projectId: Id, path: z.string() }),
 z.strictObject({ type: z.literal('read'), projectId: Id, source: Source, start: z.number().int().positive().default(1), count: z.number().int().min(1).max(20).default(1),
   offset: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).max(64000).optional(),
   layout: z.boolean().optional(), version: DocumentVersion.optional() }),
 z.strictObject({ type: z.literal('document'), projectId: Id, source: Source }),
 z.strictObject({ type: z.literal('readingPosition'), projectId: Id, source: Source, version: DocumentVersion, position: ReadingPosition.optional() }),
 z.strictObject({ type: z.literal('crop'), projectId: Id, source: Source, version: DocumentVersion, region: PdfRegion }),
 z.strictObject({ type: z.literal('documentSelection'), projectId: Id, source: Source, version: DocumentVersion, selection: DocumentSelection }),
 z.strictObject({ type: z.literal('copyDocumentSelection'), projectId: Id, source: Source, version: DocumentVersion, selection: DocumentSelection }),
 z.strictObject({ type: z.literal('openDocumentExternal'), projectId: Id, source: Source, version: DocumentVersion }),
 z.strictObject({ type: z.literal('excerpts'), projectId: Id, source: Source, identity: DocumentIdentity, version: DocumentVersion }),
 z.strictObject({ type: z.literal('createExcerpt'), projectId: Id, source: Source, identity: DocumentIdentity,
   version: DocumentVersion, selection: DocumentSelection, anchor: CanvasPoint }),
 z.strictObject({ type: z.literal('freeze'), projectId: Id, source: Source, version: DocumentVersion.optional() }),
 z.strictObject({ type: z.literal('release'), projectId: Id, source: Source }),
 z.strictObject({ type: z.literal('persist'), projectId: Id, source: Source, reason: z.enum(['paid-input','derived-source','history','attachment','adopt-version']) }),
 z.strictObject({ type: z.literal('resolve'), projectId: Id, source: Source, variant: z.enum(['original','thumb','page']), page: z.number().int().positive().default(1) })
]);
export type AssetRequest = z.infer<typeof AssetRequest>;
export const Metadata = z.strictObject({ mime: z.string(), width: z.number().optional(), height: z.number().optional(), pages: z.number().optional() });
const FileVersion = z.strictObject({
  current: z.strictObject({ sha256: z.hash('sha256'), bytes: z.number(), mtime: z.number(), mime: z.string().nullable() }).nullable(),
  status: ProjectFile.shape.status,
  bindings: z.array(z.strictObject({ objectId: Id, rowVersion: z.number(), title: z.string(),
    state: z.enum(['live','current','previous','unavailable']),
    canAdopt: z.boolean(), historyAssetId: Id.nullable(), historyRevisionId: Id.optional() }))
});
export type FileVersion = z.infer<typeof FileVersion>;
export const AssetValue = z.strictObject({ files: z.array(ProjectFile).optional(), directories: z.array(Directory).optional(),
  document: DocumentInfo.optional(), version: DocumentVersion.optional(), next: DocumentCursor.optional(), readingPosition: ReadingPosition.optional(), imageData: z.base64().optional(),
  text: z.string().optional(), excerpts: z.array(ExcerptEntry).optional(), documentName: z.string().optional(),
  fileVersion: FileVersion.optional(),
  trash: z.array(TrashEntry).optional(), outcomes: z.array(z.strictObject({ name: z.string(), error: z.string().optional() })).optional(),
  notice: z.string().optional(), cancelled: z.boolean().optional(), file: ProjectFile.optional(), asset: Asset.optional(), source: Source.optional(), metadata: Metadata.optional(), path: z.string().optional(), total: z.number().optional(), start: z.number().optional(), end: z.number().optional(), truncated: z.boolean().optional(), parts: z.array(DocumentPart).optional() });
export type AssetValue = z.infer<typeof AssetValue>;
export const AssetResult = z.discriminatedUnion('ok', [z.strictObject({ ok: z.literal(true), value: AssetValue }), z.strictObject({ ok: z.literal(false), error: z.string(), saveFailed: z.boolean().optional(), publishedPath: z.string().optional() })]);
export type AssetResult = z.infer<typeof AssetResult>;
