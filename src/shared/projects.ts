import { z } from 'zod';
import { DocumentExcerpt, DocumentMime, DocumentScope, DocumentVersion } from './documents';
import { ImageNotes, ImageRevisionEdit } from './image-edit';
import { UsageReport } from './model-config';

export const Id = z.uuid();
const Version = z.number().int().positive();
export const Content = z.strictObject({ version: z.literal(1), title: z.string().max(1000), text: z.string().max(1_000_000), url: z.url().optional(), imageEdit: ImageRevisionEdit.optional(), htmlDelivery: z.literal(1).optional() });
export const ObjectKind = z.enum(['image', 'document', 'topic', 'link', 'deliverable']);
const ObjectAiRef = z.strictObject({
  key: z.string().max(200),
  objectId: Id,
  instanceId: Id.optional(),
  kind: ObjectKind,
  title: z.string().max(1000),
  revisionId: Id,
  isFixedRevision: z.boolean(),
  historical: z.literal(true).optional(),
  previewRevisionId: Id.optional(),
  assetId: Id.optional(),
  fileId: Id.optional(),
  purpose: z.string().trim().max(80).optional()
});
export const DocumentAiRef = z.strictObject({
  key:ObjectAiRef.shape.key, title:ObjectAiRef.shape.title, kind:z.literal('document'), purpose:ObjectAiRef.shape.purpose,
  objectId:Id.optional(), revisionId:Id.optional(), instanceId:Id.optional(), assetId:Id.optional(), fileId:Id.optional(),
  isFixedRevision:z.boolean(), historical:z.literal(true).optional(), documentMime:DocumentMime, documentVersion:DocumentVersion, documentScope:DocumentScope
}).refine(ref => !!ref.assetId || !!ref.fileId, '缺少文档来源。');
export const ExplicitAiRef = z.union([ObjectAiRef, z.strictObject({
  key:ObjectAiRef.shape.key, title:ObjectAiRef.shape.title, purpose:ObjectAiRef.shape.purpose,
  kind:z.enum(['image','document']), fileId:Id, isFixedRevision:z.literal(false),
  objectId:z.never().optional(), revisionId:z.never().optional(), instanceId:z.never().optional(), assetId:z.never().optional()
}), DocumentAiRef, z.strictObject({
  key: ObjectAiRef.shape.key, kind: z.literal('image'), title: ObjectAiRef.shape.title, purpose: ObjectAiRef.shape.purpose,
  editorMaterial: Id, objectId: Id, revisionId: Id, assetId: Id,
  isFixedRevision: z.literal(true), instanceId: z.never().optional(), fileId: z.never().optional()
})]);
export const MemoryProvenance = z.strictObject({
  memoryRevisionId: Id.nullable(),
  memoryVersion: z.number().int().nonnegative(),
  coverage: z.enum(['empty', 'full', 'partial', 'omitted']),
  deliveredChars: z.number().int().nonnegative(),
  totalChars: z.number().int().nonnegative(),
  sessionId: Id.optional(),
  runId: Id.optional()
});
export type MemoryProvenance = z.infer<typeof MemoryProvenance>;
export const Asset = z.strictObject({ id: Id, path: z.string().min(1), ownership: z.enum(['user_file', 'morpho_output', 'snapshot', 'internal']), mime: z.string().min(1), bytes: z.number().int().nonnegative(), sha256: z.string().regex(/^[a-f0-9]{64}$/) });
export const AssetRef = z.strictObject({ assetId: Id, role: z.string().min(1).max(100) });
export const FileRef = z.strictObject({ fileId: Id, role: z.string().min(1).max(100) });
export const ImageRegion = z.strictObject({x:z.int().nonnegative(),y:z.int().nonnegative(),width:z.int().positive(),height:z.int().positive()});
const InputMedia = z.strictObject({
  assetId: Id, region: ImageRegion.optional(), scope: DocumentScope.optional(), preview: z.int().min(0).max(1).optional()
});
export const SourceRef = z.strictObject({ revisionId: Id, media:z.array(InputMedia).min(1).max(100).optional(), purpose: z.string().min(1).max(100), intent: z.enum(['directed_edit', 'variation', 'derived_from', 'cropped_from', 'sourced_from']) });
export const PREVIOUS_REVISION_PURPOSE = 'previous_revision';
export const isPreviousRevision = (input: Pick<z.infer<typeof SourceRef>,'purpose'|'intent'>) =>
  input.purpose===PREVIOUS_REVISION_PURPOSE && input.intent==='derived_from';
export const externalInputs = (inputs: Revision['inputs']) => inputs.filter(i=>!isPreviousRevision(i));
export const Revision = z.strictObject({ id: Id, objectId: Id, content: Content, assets: z.array(AssetRef), inputs: z.array(SourceRef), files: z.array(FileRef).default([]),
  memoryRef: MemoryProvenance.nullable().optional(), excerpt: DocumentExcerpt.optional() });
// One revision edge can describe several uses. Its media are still held by revision_assets.
export function mergeSources(...groups:Revision['inputs'][]):Revision['inputs'] {
  const merged=new Map<string,Revision['inputs'][number]>();
  for (const ref of groups.flat()) {
    const key=ref.revisionId+':'+ref.purpose;
    const old=merged.get(key);
    if (!old) merged.set(key,{...ref});
    else if (ref.media) old.media=[...new Map([...old.media??[],...ref.media].map(m=>[JSON.stringify(m),m])).values()];
  }
  return [...merged.values()];
}

export const DesignAttributes = z.strictObject({
  route: z.string().max(200).optional(), role: z.string().max(200).optional(), cmf: z.string().max(200).optional(),
  round: z.string().max(200).optional(), benchmark: z.boolean().optional(), starred: z.boolean().optional()
});
export const DesignClassification = DesignAttributes.pick({route:true,role:true,cmf:true,round:true});
export type DesignClassification = z.infer<typeof DesignClassification>;
const AttributePatch = DesignAttributes.extend({
  route: DesignAttributes.shape.route.nullable(), role: DesignAttributes.shape.role.nullable(),
  cmf: DesignAttributes.shape.cmf.nullable(), round: DesignAttributes.shape.round.nullable()
});
export const WorkspaceObject = z.strictObject({ id: Id, kind: ObjectKind, headRevisionId: Id, attributes: DesignAttributes.optional(), rowVersion: Version, active: z.boolean() });
export const Geometry = z.strictObject({ x: z.number().finite(), y: z.number().finite(), width: z.number().positive().finite(), height: z.number().positive().finite(), order: z.number().int() });
export const CanvasPoint = Geometry.pick({ x: true, y: true });
export type CanvasPoint = z.infer<typeof CanvasPoint>;
const layoutFields = {
  hidden: z.boolean().optional(), locked: z.boolean().optional(), sectionId: Id.nullable().optional(), stackId: Id.nullable().optional()
};
export const CanvasGroup = z.strictObject({
  id: Id, kind: z.enum(['section','stack']), title: z.string().max(200), geometry: Geometry,
  delivery:z.literal(true).optional(),locked:z.boolean().optional(),coverId:Id.nullable().optional(),rowVersion: Version, removed: z.boolean()
});
export type CanvasGroup = z.infer<typeof CanvasGroup>;
export const DeliverySource = z.strictObject({
  objectId: Id, revisionId: Id, instanceId: Id.optional(), title: z.string(), sha256: z.hash('sha256').optional()
});
export type DeliverySource = z.infer<typeof DeliverySource>;
const DeliveryIdentity = z.strictObject({
  objectId: Id, revisionId: Id, instanceId: Id.optional(), instanceVersion: Version.optional(), historical: z.literal(true).optional()
});
export type DeliveryIdentity = z.infer<typeof DeliveryIdentity>;
const DeliveryTarget = z.union([
  z.strictObject({id: Id, rowVersion: Version}),
  z.strictObject({geometry: Geometry})
]);
export type DeliveryTarget = z.infer<typeof DeliveryTarget>;
export const PresentationTarget = z.strictObject({kind:z.enum(['instance','section']),id:Id});
export type PresentationTarget = z.infer<typeof PresentationTarget>;
export const PresentationSteps = z.array(z.strictObject({
  id:Id, target:PresentationTarget, cue:z.string().max(240)
})).max(256).refine(steps => new Set(steps.map(step=>step.id)).size===steps.length &&
  new Set(steps.map(step=>step.target.kind+step.target.id)).size===steps.length, '演示步骤重复。');
export type PresentationSteps = z.infer<typeof PresentationSteps>;
export const CanvasInstance = z.strictObject({ id: Id, objectId: Id, fixedRevisionId: Id.nullable(), geometry: Geometry, ...layoutFields, rowVersion: Version, removed: z.boolean() });
export const Workspace = z.strictObject({ groups: z.array(CanvasGroup).optional(), objects: z.array(WorkspaceObject), revisions: z.array(Revision), assets: z.array(Asset), instances: z.array(CanvasInstance) });
export const Viewport = z.strictObject({ x: z.number().finite(), y: z.number().finite(), zoom: z.number().positive().finite() });
const CanvasLocation = z.strictObject({ view: z.literal('canvas'), viewport: Viewport, focusInstanceId: Id.nullable().default(null) });
export const EvolutionLocation = z.strictObject({ view: z.literal('evolution'), viewport: Viewport, revisionId: Id.nullable() });
export const MatrixDimension = z.enum(['role','cmf','round']);
export type MatrixDimension = z.infer<typeof MatrixDimension>;
const MatrixAxis = z.enum(['route',...MatrixDimension.options]);
export type MatrixAxis = z.infer<typeof MatrixAxis>;
export const MatrixLocation = z.strictObject({view:z.literal('matrix'),dimension:MatrixDimension,viewport:Viewport,
  selected:z.array(Id), cells:z.array(z.strictObject({routeId:Id,columnId:Id}))});
export const WorkLocation = z.discriminatedUnion('view', [CanvasLocation, EvolutionLocation, MatrixLocation]);
export const ChatWindow = z.strictObject({
  mode: z.enum(['float', 'dock-left', 'dock-right', 'half-left', 'half-right', 'full']),
  rect: z.strictObject({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() }).optional()
});
export type ChatWindow = z.infer<typeof ChatWindow>;
export const CanvasViewState = z.strictObject({
  version: z.literal(1),
  viewport: Viewport,
  workLocation: CanvasLocation,
  tool: z.enum(['select', 'hand']).default('select'),
  resourcesOpen: z.boolean().default(false),
  aiOpen: z.boolean().optional(),
  chatWindow: ChatWindow.optional(),
  settingsOpen: z.boolean().optional(),
  activeView: z.enum(['canvas','evolution','matrix']).optional()
});
export const CanvasAssetSummary = z.strictObject({
  id: Id,
  path: z.string(),
  ownership: z.enum(['user_file', 'morpho_output', 'snapshot', 'internal']),
  mime: z.string(),
  width: z.number().optional(),
  height: z.number().optional(),
  pages: z.number().optional()
});
export const CanvasFileSummary = z.strictObject({
  id: Id,
  path: z.string(),
  name: z.string(),
  type: z.string(),
  status: z.enum(['available', 'changed', 'missing']),
  assetId: Id.nullable()
});
export const CanvasNodeProjection = z.strictObject({
  instanceId: Id,
  objectId: Id,
  kind: ObjectKind,
  objectRowVersion: Version,
  instanceRowVersion: Version,
  ...layoutFields, attributes: DesignAttributes.optional(),
  headRevisionId: Id,
  revisionId: Id,
  fixedRevisionId: Id.nullable(),
  geometry: Geometry,
  content: Content,
  excerpt: DocumentExcerpt.optional(),
  assets: z.array(AssetRef),
  inputs: z.array(SourceRef),
  files: z.array(FileRef),
  primaryAsset: CanvasAssetSummary.nullable(),
  primaryFile: CanvasFileSummary.nullable(),
  deliverySource: DeliverySource.optional()
});
export const WorkspaceContentSummary = z.strictObject({
  objectId: Id,
  kind: ObjectKind,
  headRevisionId: Id,
  rowVersion: Version,
  attributes: DesignAttributes.optional(),
  title: z.string(),
  text: z.string(),
  url: z.url().optional(),
  placedCount: z.number().int().nonnegative(),
  visibleCount: z.number().int().nonnegative().optional(),
  previouslyPlaced: z.boolean().optional(),
  explorationOnly: z.boolean().optional(),
  origin: z.enum(['import','ai','manual','unknown']).optional(),
  modifiedAt: z.number().nullable().optional(),
  primaryAsset: CanvasAssetSummary.nullable(),
  primaryFile: CanvasFileSummary.nullable(),
  excerpt: DocumentExcerpt.optional(),
  imageEdit: ImageRevisionEdit.optional()
});
const MatrixLabel = z.string().trim().min(1).max(200);
const MatrixItem = z.strictObject({id:Id,name:MatrixLabel});
export const MatrixConfig = z.strictObject({
  axes:z.record(MatrixAxis,z.array(MatrixItem)),
  retired:z.record(MatrixAxis,z.array(z.string())),
  excluded:z.array(Id),
  pinned:Id.nullable(),
  covers:z.record(z.string(),Id)
});
export type MatrixConfig = z.infer<typeof MatrixConfig>;
export const MatrixCell = z.strictObject({routeId:Id,columnId:Id});
export type MatrixCell = z.infer<typeof MatrixCell>;
export const MatrixTarget = MatrixCell.extend({dimension:MatrixDimension,route:MatrixLabel,column:MatrixLabel});
export type MatrixTarget = z.infer<typeof MatrixTarget>;
export const MatrixImage = WorkspaceContentSummary.pick({
  objectId:true,headRevisionId:true,rowVersion:true,attributes:true,title:true,primaryAsset:true,primaryFile:true
}).extend({instanceId:Id.optional(),batchId:Id.optional(),visibility:z.enum(['normal','hidden','removed','exploration'])});
export type MatrixImage = z.infer<typeof MatrixImage>;
export const MatrixDisplay = z.strictObject({viewport:Viewport,starred:z.boolean(),expanded:z.boolean(),
  exploration:z.boolean(),removed:z.boolean(),hidden:z.boolean(),transpose:z.boolean()});
export type MatrixDisplay = z.infer<typeof MatrixDisplay>;
export const MatrixViewState = z.strictObject({dimension:MatrixDimension,displays:z.record(MatrixDimension,MatrixDisplay)});
export type MatrixViewState = z.infer<typeof MatrixViewState>;
const MatrixVersion = z.strictObject({workspaceId:Id, sequence:z.int().nonnegative()});
export type MatrixVersion = z.infer<typeof MatrixVersion>;
export const MatrixProjection = z.strictObject({config:MatrixConfig,images:z.array(MatrixImage),version:MatrixVersion});
export type MatrixProjection = z.infer<typeof MatrixProjection>;
export const MatrixCommand = z.discriminatedUnion('type',[
  z.strictObject({type:z.literal('add'),axis:MatrixAxis,name:MatrixLabel}),
  z.strictObject({type:z.literal('rename'),axis:MatrixAxis,id:Id,name:MatrixLabel}),
  z.strictObject({type:z.literal('remove'),axis:MatrixAxis,id:Id}),
  z.strictObject({type:z.literal('reorder'),axis:MatrixAxis,id:Id,before:Id.nullable()}),
  z.strictObject({type:z.literal('place'),dimension:MatrixDimension,cell:MatrixCell,
    images:z.array(z.strictObject({objectId:Id,rowVersion:Version})).min(1).max(2048)}),
  z.strictObject({type:z.literal('cover'),dimension:MatrixDimension,cell:MatrixCell,objectId:Id}),
  z.strictObject({type:z.literal('pin'),routeId:Id.nullable()}),
  z.strictObject({type:z.literal('participation'),objectIds:z.array(Id).min(1).max(2048),include:z.boolean()})
]);
export type MatrixCommand = z.infer<typeof MatrixCommand>;
export const ExplorationTitle = z.string().trim().min(1).max(80);
export const ExplorationAnchor = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('instance'), id: Id }),
  z.strictObject({ kind: z.literal('section'), id: Id })
]);
export type ExplorationAnchor = z.infer<typeof ExplorationAnchor>;
const ExplorationItem = z.strictObject({
  objectId: Id, originalRevisionId: Id, promotedAt: z.number().nullable(),
  attemptId: Id.nullable(),
  attachments: z.array(z.strictObject({assetId: Id, objectId: Id, revisionId: Id, title: z.string(), purpose: z.string()}))
});
const ExplorationBatch = z.strictObject({
  id: Id, title: z.string(), createdAt: z.number(), updatedAt: z.number(), closed: z.boolean(),
  sessionId: Id.nullable(), runId: Id.nullable(), sourceAvailable: z.boolean(),
  sources: z.array(Id), anchor: ExplorationAnchor.optional(), workPoint: CanvasPoint.optional(),
  images: z.array(z.strictObject({operationId: Id, directionId: Id.nullable()})),
  items: z.array(ExplorationItem)
});
export type ExplorationBatch = z.infer<typeof ExplorationBatch>;
const ExplorationSelection = z.array(z.strictObject({objectId: Id, rowVersion: Version})).min(1).max(256);
const ExplorationCommand = z.discriminatedUnion('action', [
  z.strictObject({action: z.literal('rename'), title: ExplorationTitle}),
  z.strictObject({action: z.literal('close')}),
  z.strictObject({action: z.literal('reorder'), objectId: Id, before: Id}),
  z.strictObject({action: z.literal('place'), items: ExplorationSelection, at: CanvasPoint, drop: z.boolean().optional()}),
  z.strictObject({action: z.literal('retain'), at: CanvasPoint})
]);
export type ExplorationCommand = z.infer<typeof ExplorationCommand>;
export const CanvasProjection = z.strictObject({
  canUndo: z.boolean(), canRedo: z.boolean(),
  groups: z.array(CanvasGroup).optional(), nodes: z.array(CanvasNodeProjection),
  contents: z.array(WorkspaceContentSummary),
  viewState: CanvasViewState.nullable(),
  exploration: z.array(ExplorationBatch).optional()
});
const Refs = {
  assets: z.array(AssetRef).max(100).refine(refs => new Set(refs.map(ref => `${ref.assetId}:${ref.role}`)).size === refs.length, 'Duplicate asset reference').default([]),
  inputs: z.array(SourceRef).max(100).refine(refs => new Set(refs.map(ref => `${ref.revisionId}:${ref.purpose}`)).size === refs.length, 'Duplicate source reference').default([]),
  files: z.array(FileRef).max(100).refine(refs => new Set(refs.map(ref => `${ref.fileId}:${ref.role}`)).size === refs.length, 'Duplicate file reference').optional()
};
export const MAX_BATCH_ACTIONS = 2048;
const LayoutAction=z.strictObject({ type: z.literal('layout'), instanceId: Id, expectedRowVersion: Version, geometry: Geometry });
export const WorkspaceAction = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('create'), objectId: Id, revisionId: Id, kind: ObjectKind, content: Content, ...Refs, memoryRef: MemoryProvenance.optional(),
    excerpt: DocumentExcerpt.optional(), origin:z.enum(['import','ai','manual']).optional(), attributes:DesignAttributes.optional() }),
  z.strictObject({ type: z.literal('edit'), objectId: Id, revisionId: Id, expectedRowVersion: Version, content: Content, ...Refs,
    memoryRef: MemoryProvenance.optional(), excerpt:DocumentExcerpt.nullable().optional() }),
  z.strictObject({ type: z.literal('editText'), objectId: Id, revisionId: Id, expectedRowVersion: Version, title: Content.shape.title, text: Content.shape.text.optional() }),
  z.strictObject({ type: z.literal('copy'), sourceRevisionId: Id, fixedSource:z.boolean().optional(), objectId: Id, revisionId: Id }),
  z.strictObject({ type: z.literal('asset'), asset: Asset }),
  z.strictObject({ type: z.literal('place'), instanceId: Id, objectId: Id, fixedRevisionId: Id.optional(), geometry: Geometry }),
  z.strictObject({ type: z.literal('rebindImage'), instanceId: Id, expectedRowVersion: Version, objectId: Id }),
  z.strictObject({ type: z.literal('group'), groupId: Id, kind: CanvasGroup.shape.kind, title: CanvasGroup.shape.title, geometry: Geometry, delivery:CanvasGroup.shape.delivery }),
  z.strictObject({ type: z.literal('updateGroup'), groupId: Id, locked:z.boolean().optional(),coverId:Id.nullable().optional(), expectedRowVersion: Version, title: CanvasGroup.shape.title.optional(), geometry: Geometry.optional(), removed: z.boolean().optional() }),
  z.strictObject({ type: z.literal('reframeSection'), groupId: Id, expectedRowVersion: Version, geometry: Geometry }),
  z.strictObject({ type: z.literal('organize'), instanceId: Id, expectedRowVersion: Version, ...layoutFields, order: z.number().int().optional() }),
  z.strictObject({ type: z.literal('carry'), groupId: Id, instanceId: Id, expectedRowVersion: Version, delta: CanvasPoint }),
  z.strictObject({ type: z.literal('attributes'), objectId: Id, expectedRowVersion: Version, attributes: AttributePatch }),
  LayoutAction,
  z.strictObject({ type: z.literal('remove'), instanceId: Id, expectedRowVersion: Version })
]);
export const WorkspaceCommand = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('batch'), actions: z.array(WorkspaceAction).min(1).max(MAX_BATCH_ACTIONS) }),
  z.strictObject({ type: z.literal('undo'), token: Id.optional(), historyId: Id.optional() }),
  z.strictObject({ type: z.literal('redo'), historyId: Id.optional() })
]);
export const Uncommitted = z.strictObject({
  commands: z.array(WorkspaceCommand),
  unconfirmedCommands: z.array(WorkspaceCommand).optional(),
  viewState: CanvasViewState.optional(),
  draft: Content,
  chatDraft: z.strictObject({
    sessionId: Id,
    // Rescue also accepts drafts that exceeded normal draft-save limits.
    draft: z.strictObject({ text: z.string(), refs: z.array(ExplicitAiRef), skills: z.array(z.string()).optional() })
  }).optional(),
  memoryDraft: z.strictObject({
    expectedVersion: z.number().int().nonnegative(),
    content: z.string()
  }).optional()
});
export const ProjectInfo = z.strictObject({ id: Id, name: z.string(), path: z.string(), schemaVersion: Version, saveError: z.string().nullable() });
export const FailedCommand = z.strictObject({ projectId: Id, command: WorkspaceCommand, message: z.string() });
export type FailedCommand = z.infer<typeof FailedCommand>;
export const CommandDiscards = z.array(z.strictObject({ projectId: Id, commands: z.array(WorkspaceCommand) }));
export type CommandDiscards = z.infer<typeof CommandDiscards>;
export const CatalogRecord = z.strictObject({
  id: Id, name: z.string(), path: z.string(), lastOpened: z.string(),
  overview: z.string().default(''), updatedAt: z.number().nullable().default(null),
  pinned: z.boolean().default(false), archived: z.boolean().default(false),
  cover: z.string().nullable().default(null), manualCover: z.boolean().default(false), recoveryPending: z.boolean().default(false),
  example: z.boolean().default(false), presentationCached: z.boolean().default(false)
});
export const CatalogItem = CatalogRecord.extend({ availability: z.enum(['available', 'missing', 'unavailable']) });
export const ProjectActivity = z.enum(['running', 'attention', 'idle']);
export type ProjectActivity = z.infer<typeof ProjectActivity>;
export const Change = z.strictObject({ history: z.boolean().optional(), groups: z.array(z.strictObject({ id: Id, rowVersion: Version })).optional(), projectId: Id, objects: z.array(z.strictObject({ id: Id, rowVersion: Version })), instances: z.array(z.strictObject({ id: Id, rowVersion: Version })), assets: z.array(Id), exploration:z.boolean().optional(), resources: z.boolean().optional(), media: z.boolean().optional(), resourceError: z.string().optional(), resourceAdded:z.number().int().positive().optional(), matrixVersion:MatrixVersion.optional() });
export const SelectionIdentity = z.strictObject({projectId:Id,objectId:Id,revisionId:Id,instanceId:Id.optional()});
export type SelectionIdentity = z.infer<typeof SelectionIdentity>;
const HtmlTextBlock = z.strictObject({ id: z.string().min(1).max(80), page: z.number().int().positive(), text: z.string().max(4000) });
const RelatedRevision=SourceRef.omit({media:true}).extend({title:z.string(),kind:ObjectKind});
export const ObjectDetails = z.strictObject({
  fixed:z.boolean(), revision:Revision, kind:ObjectKind, upstream:z.array(RelatedRevision),
  mediaSource:z.strictObject({kind:z.enum(['file','asset']),id:Id}).nullable(),
  downstream:z.array(RelatedRevision),
  generation:z.strictObject({
    references:z.array(z.object({revisionId:Id,assetId:Id,purpose:z.string(),region:ImageRegion.optional()})).optional(),
    original:z.strictObject({revisionId:Id,assetId:Id,notes:ImageNotes.optional(),region:ImageRegion.optional()}).optional(),
    prompt:z.string(),ratio:z.string(),resolution:z.string(),model:z.string().optional(),authorizedAt:z.number().nullable()}).nullable(),
  provenanceRevisionId: Id, memorySourceRevisionId:Id.optional(), memoryRef: MemoryProvenance.nullable(),
  memoryContent:z.string().nullable(), bytes:z.number().nullable(),
  deliverySource:DeliverySource.optional(),
  deliveryUses:z.array(z.strictObject({sectionId:Id,instanceId:Id,title:z.string(),hidden:z.boolean()})).optional(),
  presentationUses:z.array(z.strictObject({stepId:Id,number:z.number(),title:z.string(),available:z.boolean()})).optional()
});
export type ObjectDetails=z.infer<typeof ObjectDetails>;
const EvolutionMedia = z.strictObject({kind:z.enum(['file','asset']),id:Id});
const EvolutionPlacements = z.strictObject({id:Id,revisionId:Id,fixed:z.boolean(),hidden:z.boolean(),removed:z.boolean(),stackId:Id.nullable(),cover:z.boolean()});
export const EvolutionProjection = z.strictObject({
  nodes:z.array(z.strictObject({
    id:Id,objectId:Id,kind:ObjectKind,head:z.boolean(),active:z.boolean(),trashed:z.boolean(),title:z.string(),summary:z.string(),
    attributes:DesignAttributes,createdAt:z.number().nullable(),source:EvolutionMedia.nullable(),available:z.boolean(),
    fixedMedia:z.strictObject({source:EvolutionMedia.nullable(),available:z.boolean()}).optional(),
    fixed:z.boolean(),width:z.number().optional(),height:z.number().optional(),memory:MemoryProvenance.nullable()
  })),
  edges:z.array(SourceRef.extend({targetId:Id})),
  placements:z.record(Id,z.array(EvolutionPlacements)),
  batches:z.array(z.strictObject({
    id:Id,title:z.string(),createdAt:z.number(),sources:z.array(Id),
    items:z.array(ExplorationItem.pick({objectId:true,originalRevisionId:true,promotedAt:true}))
  }))
});
export type EvolutionProjection = z.infer<typeof EvolutionProjection>;
export type EvolutionRevision = EvolutionProjection['nodes'][number];
export const EvolutionViewState = z.strictObject({
  viewport:Viewport.nullable(), mode:z.enum(['auto','overview','detail']), detail:z.boolean(), selection:z.array(z.string()),
  expanded:z.array(Id), memory:z.boolean(), hidden:z.boolean(), removed:z.boolean(), stacks:z.boolean(),
  timeline:z.boolean(), time:z.number().int().nullable(), memoryId:Id.nullable(), hand:z.boolean()
});
export type EvolutionViewState = z.infer<typeof EvolutionViewState>;
export const initialEvolution: EvolutionViewState = {
  viewport:null,mode:'auto',detail:false,selection:[],expanded:[],memory:true,hidden:false,
  removed:false,stacks:false,timeline:false,time:null,memoryId:null,hand:false
};
export const EvolutionLabels = z.strictObject({
  titles:z.record(Id,z.string().trim().min(1).max(36)),
  edges:z.record(z.string().max(700),z.string().trim().min(1).max(12))
});
export type EvolutionLabels = z.infer<typeof EvolutionLabels>;
export const evolutionLinkKey = (edge: EvolutionProjection['edges'][number]) =>
  JSON.stringify([edge.revisionId,edge.targetId,edge.purpose]);
export const ProjectRequest = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('list') }),
  z.strictObject({ type: z.literal('create'), parent: z.string().min(1), name: z.string().min(1).max(200) }),
  z.strictObject({ type: z.literal('open'), path: z.string().min(1), expectedId: Id.optional() }),
  z.strictObject({ type: z.literal('initialize'), path: z.string().min(1), name: z.string().min(1).max(200) }),
  z.strictObject({ type: z.literal('classify'), path: z.string().min(1) }),
  z.strictObject({ type: z.literal('rename'), projectId: Id, expectedName: z.string().optional(), name: z.string().trim().min(1).max(200) }),
  z.strictObject({ type: z.literal('catalogFlags'), projectId: Id, pinned: z.boolean().optional(), archived: z.boolean().optional() }),
  z.strictObject({ type: z.literal('remove'), projectId: Id, expectedPath: z.string().min(1), trash: z.boolean(), checkOnly: z.boolean().optional() }),
  z.strictObject({ type: z.literal('folder'), projectId: Id }),
  z.strictObject({ type: z.literal('activity'), projectId: Id }),
  z.strictObject({ type: z.literal('cover'), projectId: Id, revision: z.string().regex(/^[0-9a-f-]{36,55}$/) }),
  z.strictObject({ type: z.literal('setCover'), projectId: Id, source: z.string().min(1).nullable() }),
  z.strictObject({ type: z.literal('sample'), parent: z.string().min(1), automatic: z.boolean() }),
  z.strictObject({ type: z.literal('relocate'), path: z.string().min(1), projectId: Id }),
  z.strictObject({ type: z.literal('close'), projectId: Id, discard: z.array(WorkspaceCommand).optional() }),
  z.strictObject({ type: z.literal('workspace'), projectId: Id }),
  SelectionIdentity.extend({type:z.literal('details'),includeMemoryContent:z.boolean().optional(), current:z.literal(true).optional()}),
  SelectionIdentity.extend({type:z.literal('htmlText')}),
  SelectionIdentity.extend({type:z.literal('saveHtmlText'), expectedRowVersion:Version,
    edits:z.array(HtmlTextBlock.omit({page:true})).min(1).max(100)}),
  z.strictObject({ type: z.literal('canvas'), projectId: Id }),
  z.strictObject({ type:z.literal('joinDelivery'), projectId:Id, joins:z.array(z.strictObject({
    target:DeliveryTarget, items:z.array(DeliveryIdentity).max(256)
  })).min(1).max(64), moves:z.array(LayoutAction).max(MAX_BATCH_ACTIONS).optional() }),
  z.strictObject({ type:z.literal('deliveryVersion'), projectId:Id, objectId:Id, revisionId:Id }),
  z.strictObject({ type:z.literal('adoptDelivery'), projectId:Id, objectId:Id, expectedRowVersion:Version,
    sourceRevisionId:Id, sha256:z.hash('sha256').optional() }),
  z.strictObject({ type:z.literal('presentation'), projectId:Id, steps:PresentationSteps.optional() }),
  z.strictObject({ type:z.literal('suggestPresentation'), projectId:Id, operationId:Id }),
  z.strictObject({ type:z.literal('cancelPresentationSuggestion'), projectId:Id, operationId:Id }),
  z.strictObject({ type: z.literal('evolution'), projectId: Id }),
  z.strictObject({ type: z.literal('saveEvolutionView'), projectId: Id, viewState: EvolutionViewState }),
  z.strictObject({ type:z.literal('matrix'),projectId:Id }),
  z.strictObject({ type:z.literal('matrixCommand'),projectId:Id,command:MatrixCommand }),
  z.strictObject({ type:z.literal('saveMatrixView'),projectId:Id,viewState:MatrixViewState }),
  z.strictObject({ type: z.literal('polishEvolution'), projectId: Id, operationId: Id, revisions: z.array(Id).min(1).max(32) }),
  z.strictObject({ type: z.literal('cancelEvolutionPolish'), projectId: Id, operationId: Id }),
  z.strictObject({ type: z.literal('placeEvolution'), projectId: Id, objectId: Id, revisionId: Id, instanceId: Id, historical: z.boolean(), geometry: Geometry }),
  z.strictObject({ type: z.literal('explore'), projectId: Id, batchId: Id, command: ExplorationCommand }),
  z.strictObject({ type: z.literal('saveViewState'), projectId: Id, viewState: CanvasViewState }),
  z.strictObject({ type: z.literal('revision'), projectId: Id, revisionId: Id }),
  z.strictObject({ type: z.literal('command'), projectId: Id, command: WorkspaceCommand, retry: z.boolean().optional(), attemptId: Id.optional() }),
  z.strictObject({ type: z.literal('discardFailedCommand'), projectId: Id, command: WorkspaceCommand }),
  z.strictObject({ type: z.literal('rescue'), projectId: Id, directory: z.string().min(1), uncommitted: Uncommitted.optional() }),
  z.strictObject({ type: z.literal('rescueRaw'), path: z.string().min(1), directory: z.string().min(1) })
]);
export const ProjectValue = z.strictObject({
  project: ProjectInfo.optional(), opened: z.array(ProjectInfo).optional(), catalog: z.array(CatalogItem).optional(),
  catalogError: z.string().optional(), failedCommands: z.array(FailedCommand).optional(),
  workspace: Workspace.optional(), canvas: CanvasProjection.optional(), viewState: CanvasViewState.nullable().optional(),
  revision: Revision.optional(), change: Change.optional(), undoToken: Id.optional(), exportPath: z.string().optional(),
  htmlText:z.strictObject({ rowVersion:Version, blocks:z.array(HtmlTextBlock).max(100) }).optional(),
  deliveryVersion:z.strictObject({state:z.enum(['current','newer','unavailable']),revisionId:Id.optional(),sha256:z.hash('sha256').optional()}).optional(),
  presentation:PresentationSteps.optional(), presentationUsage:UsageReport.nullable().optional(),
  details:ObjectDetails.optional(), evolution:EvolutionProjection.optional(), evolutionView:EvolutionViewState.nullable().optional(),
  evolutionLabels:EvolutionLabels.optional(),
  matrix:MatrixProjection.optional(),matrixView:MatrixViewState.nullable().optional(),
  directoryKind: z.enum(['project', 'materials']).optional(), coverData: z.base64().optional(),
  folder: z.string().optional(), taskRisks: z.array(z.string()).optional(), activity: ProjectActivity.optional()
});
export const ProjectResult = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), value: ProjectValue }),
  z.strictObject({ ok: z.literal(false), error: z.strictObject({ code: z.enum(['conflict', 'invalid', 'closed', 'corrupt', 'newer-schema', 'storage', 'identity', 'not-project']), message: z.string(), failedCommand: WorkspaceCommand.optional(), baseline: z.number().optional(), current: z.union([WorkspaceObject, CanvasInstance, CanvasGroup]).optional() }) })
]);
export type ExplicitAiRef = z.infer<typeof ExplicitAiRef>;
export type ObjectAiRef = z.infer<typeof ObjectAiRef>;
export type Content = z.infer<typeof Content>;
export type Asset = z.infer<typeof Asset>;
export type FileRef = z.infer<typeof FileRef>;
export type Revision = z.infer<typeof Revision>;
export type WorkspaceObject = z.infer<typeof WorkspaceObject>;
export type Geometry = z.infer<typeof Geometry>;
export type CanvasInstance = z.infer<typeof CanvasInstance>;
export type Workspace = z.infer<typeof Workspace>;
export type Viewport = z.infer<typeof Viewport>;
export type WorkLocation = z.infer<typeof WorkLocation>;
export type CanvasViewState = z.infer<typeof CanvasViewState>;
export type CanvasAssetSummary = z.infer<typeof CanvasAssetSummary>;
export type CanvasFileSummary = z.infer<typeof CanvasFileSummary>;
export type CanvasNodeProjection = z.infer<typeof CanvasNodeProjection>;
export type WorkspaceContentSummary = z.infer<typeof WorkspaceContentSummary>;
export type CanvasProjection = z.infer<typeof CanvasProjection>;
export type WorkspaceAction = z.infer<typeof WorkspaceAction>;
export type WorkspaceCommand = z.infer<typeof WorkspaceCommand>;
export type ProjectInfo = z.infer<typeof ProjectInfo>;
export type CatalogItem = z.infer<typeof CatalogItem>;
export type Change = z.infer<typeof Change>;
export type ProjectRequest = z.infer<typeof ProjectRequest>;
export type ProjectValue = z.infer<typeof ProjectValue>;
export type ProjectResult = z.infer<typeof ProjectResult>;
