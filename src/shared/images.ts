import { z } from 'zod';
import { Id, ImageRegion, Geometry, MemoryProvenance, CanvasPoint, ExplicitAiRef, DesignClassification, MatrixTarget, type CanvasProjection } from './projects';
import { Expansion, ImageNotes, MaskStrokes, PixelBox, PixelSize, PixelTransform } from './image-edit';
import { Outpaint } from './outpaint';
import { Source } from './assets';
import { collapsedCanvasCards, canvasWorkPoint, clearPlacement, nextOrder } from './canvas-placement';

export const ImageParameters = z.strictObject({
  profileId: Id,
  ratio: z.string().min(1).max(40),
  resolution: z.string().min(1).max(20),
  count: z.number().int().min(1).max(16)
});
export type ImageParameters = z.infer<typeof ImageParameters>;
export const ImagePrompt = z.string().trim().min(1).max(16000);
const auxiliaryPurposes = ['参考材质','参考结构','参考局部','参考风格','参考环境'];
export const imagePurposes = ['', '主体', ...auxiliaryPurposes];
export const auxiliaryPurpose = (purpose:string) => auxiliaryPurposes.includes(purpose) ||
  /^(?:(?:材质|结构|局部|环境|色彩|配色|风格|氛围|比例|纹理|构图|光照|视觉)(?:参考)?|参考图?|reference|(?:material|structure|detail|environment|style)(?: reference)?|palette|lighting|干净原图)$/i.test(purpose);

export const ImageReference = z.strictObject({
  refKey: z.string().min(1).max(200).optional(),
  assetId: Id.optional(),
  objectId: Id,
  revisionId: Id,
  purpose: z.string().trim().min(1).max(80)
});
export const FrozenReference = ImageReference.extend({
  instanceId: Id.optional(),
  sha256: z.hash('sha256').optional(),
  assetId: Id,
  region: ImageRegion.optional(),
  title: z.string().max(1000)
});
export type FrozenReference = z.infer<typeof FrozenReference>;
const EditorTarget = z.strictObject({ objectId: Id, revisionId: Id, instanceId: Id.optional(), historical: z.literal(true).optional() });
export type EditorTarget = z.infer<typeof EditorTarget>;
const EditorReference = z.union([
  EditorTarget.extend({ purpose: ImageReference.shape.purpose }),
  z.strictObject({ fileId: Id, purpose: ImageReference.shape.purpose })
]);
export type EditorReference = z.infer<typeof EditorReference>;
const editorEdits = {
  editorId: Id,
  transform: PixelTransform,
  notes: ImageNotes,
  strokes: MaskStrokes,
  selectedNotes: z.array(Id).max(32),
  workPoint: CanvasPoint.optional()
};
const editorPrompt = {
  ...editorEdits,
  prompt: z.string().trim().max(8000),
  extra: z.array(EditorReference).max(7),
  expand: Expansion.optional()
};
const EditorBaseline = z.strictObject({ rowVersion: z.number().int().positive(), sha256: z.hash('sha256'), rootSha256: z.hash('sha256') });
const EditorSource = z.strictObject({
  id: Id, target: EditorTarget, name: z.string(), root: PixelSize, transform: PixelTransform,
  notes: ImageNotes, source: Source, fixed: z.boolean(),
  baseline: EditorBaseline
});
export type EditorSource = z.infer<typeof EditorSource>;
const FrozenEdit = z.strictObject({
  source: EditorTarget,
  rootAssetId: Id,
  cleanAssetId: Id,
  maskAssetId: Id.optional(),
  rootMaskAssetId: Id.optional(),
  partial: z.boolean(),
  transform: PixelTransform,
  selectionBounds: PixelBox.optional(),
  notes: ImageNotes.optional(),
  expand: Expansion.optional(),
  outpaint: Outpaint.optional(),
  userPrompt: z.string().max(8000),
  optimizedPrompt: z.string().max(4000).optional()
});
export const ImagePlan = z.strictObject({
  prompt: ImagePrompt,
  resultName: z.string().min(1).max(64).optional(),
  refs: z.array(FrozenReference).max(16),
  parameters: ImageParameters,
  anchor: Geometry.optional(),
  sourceInstanceId: Id.optional(),
  sourceSectionId: Id.optional(),
  workPoint: CanvasPoint.optional(),
  memory: MemoryProvenance.optional(),
  editor: FrozenEdit.optional(),
  destination: z.enum(['canvas','exploration']).optional(),
  output: z.literal('deliverable').optional(),
  deliverySectionId: Id.optional(),
  direction: z.strictObject({batchId:Id,objectId:Id,revisionId:Id}).optional(),
  classification: DesignClassification.optional(),
  matrix: MatrixTarget.optional(),
  review: z.boolean()
}).refine(plan => (!plan.deliverySectionId || plan.output==='deliverable' && !plan.matrix) &&
  (!plan.output || !plan.editor && !plan.direction && plan.destination !== 'exploration'),
  '成品生成须使用主画布落点。');
export type ImagePlan = z.infer<typeof ImagePlan>;
export const autoPlaceImage = (plan: ImagePlan) => !plan.direction && (plan.editor
  ? plan.parameters.count===1
  : (plan.output==='deliverable' || plan.destination==='canvas' || (!plan.destination && plan.parameters.count<=2)));
export function resultGeometry(
  plan: ImagePlan,
  position: number,
  canvas: Pick<CanvasProjection, 'nodes' | 'viewState'|'groups'>,
  occupied = collapsedCanvasCards(canvas).map(n => n.geometry),
  at?: CanvasPoint,
  actual?: { width: number; height: number }
): Geometry {
  const [w, h] = actual ? [actual.width, actual.height] : plan.parameters.ratio.split(':').map(Number);
  const ratio = w > 0 && h > 0 ? w / h : 1;
  const width = Math.round(Math.min(240, 240 * ratio)), height = Math.round(Math.min(240, 240 / ratio));
  const source = at ? undefined : plan.sourceInstanceId
    ? canvas.nodes.find(n => n.instanceId === plan.sourceInstanceId)?.geometry
    : plan.sourceSectionId ? canvas.groups?.find(g=>g.id===plan.sourceSectionId)?.geometry : plan.anchor;
  const point = at ?? plan.workPoint ?? canvasWorkPoint(canvas.viewState?.viewport);
  const gap = 32, offset = at ? 0 : position * (width + gap);
  const right = { x: (source ? source.x + source.width + gap : Math.round(point.x - width / 2)) + offset,
    y: source?.y ?? Math.round(point.y - height / 2), width, height, order: nextOrder(canvas.nodes) };
  const along = clearPlacement(right, 'x', occupied, gap);
  if (along.x === right.x) return along;
  const below = source ? { ...right, x: source.x + offset, y: source.y + source.height + gap } : right;
  const down = clearPlacement(below, 'y', occupied, gap);
  return along.x - right.x <= down.y - below.y + (source ? width + gap : 0) ? along : down;
}
export const ImageRequest = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('list'), projectId: Id }),
  z.strictObject({ type: z.literal('retryApproval'), projectId: Id, operationId: Id }),
  z.strictObject({ type: z.literal('editOpen'), projectId: Id, target: EditorTarget }),
  z.strictObject({ type: z.literal('editRelease'), projectId: Id, editorId: Id }),
  z.strictObject({ type: z.literal('editApply'), projectId: Id, ...editorEdits, independent: z.boolean().optional() }),
  z.strictObject({ type: z.literal('editExtract'), projectId: Id, ...editorEdits }),
  z.strictObject({ type: z.literal('editGenerate'), projectId: Id, operationId: Id, ...editorPrompt,
    parameters: ImageParameters, optimize: z.union([z.literal(false), z.literal('auxiliary'), Id]), classification:ImagePlan.shape.classification }),
  z.strictObject({ type: z.literal('editCancel'), projectId: Id, operationId: Id }),
  z.strictObject({ type: z.literal('editAsk'), projectId: Id, ...editorPrompt }),
  z.strictObject({ type: z.literal('editBlend'), projectId: Id, attemptId: Id, action: z.enum(['preview','apply','restore']),
    aligned: z.boolean(), feather: z.number().min(0).max(32) }),
  z.strictObject({ type: z.literal('editPlace'), projectId: Id, operationId: Id,
    attemptIds: z.array(Id).min(1).max(16), stack: z.boolean(), includeSource: z.boolean().optional(), workPoint: CanvasPoint.optional() }),
  z.strictObject({
    type: z.literal('direct'),
    projectId: Id,
    operationId: Id,
    prompt: ImagePrompt,
    instanceId: Id.optional(),
    revisionId: Id.optional(),
    sourceTarget: EditorTarget.omit({instanceId:true}).optional(),
    workPoint: CanvasPoint.optional(),
    destination: ImagePlan.shape.destination,
    output: ImagePlan.shape.output,
    deliverySectionId: ImagePlan.shape.deliverySectionId,
    direction: ImagePlan.shape.direction,
    classification: ImagePlan.shape.classification,
    parameters: ImageParameters
  }),
  z.strictObject({type:z.literal('fillMatrix'),projectId:Id,parameters:ImageParameters,prompt:z.string().trim().max(8000),
    workPoint:CanvasPoint.optional(),entries:z.array(z.strictObject({
      operationId:Id,target:MatrixTarget,reference:EditorTarget.omit({instanceId:true,historical:true}).extend({
        fileSha256:z.string().regex(/^[a-f0-9]{64}$/).optional()
      })
    })).min(1).max(2048)}),
  z.strictObject({ type: z.literal('approve'), projectId: Id, operationId: Id, parameters: ImageParameters, deliverySectionId:Id.optional() }),
  z.strictObject({ type: z.literal('cancel'), projectId: Id, operationId: Id, slotId: Id.optional() }),
  z.strictObject({ type: z.literal('continue'), projectId: Id, slotId: Id }),
  z.strictObject({ type: z.enum(['recover', 'regenerate', 'cancelRemote']), projectId: Id, attemptId: Id }),
  z.strictObject({ type: z.literal('place'), projectId: Id, attemptId: Id, workPoint: CanvasPoint.optional() })
]);
export type ImageRequest = z.infer<typeof ImageRequest>;
export const ImageEvent = z.strictObject({ projectId: Id, operationId: Id });
export type ImageEvent = z.infer<typeof ImageEvent>;
export const ImageAttempt = z.strictObject({
  id: Id,
  canCancelRemote: z.boolean().optional(),
  recovery: z.enum(['query','save','noTask','connection']).optional(),
  remote: z.enum(['intent', 'submitted', 'unknown', 'failed', 'succeeded']),
  saved: z.boolean(),
  error: z.string().nullable(),
  assetId: Id.nullable(),
  preservedAssetId: Id.optional(),
  objectId: Id.nullable(),
  revisionId: Id.optional(),
  credits: z.number().optional()
});
export const ImageCard = z.strictObject({
  sessionDeleted: z.boolean().optional(),
  approvalUnavailable: z.boolean().optional(),
  archived: z.boolean().optional(),
  id: Id,
  sessionId: Id.nullable(),
  runId: Id.nullable(),
  status: z.enum(['pending', 'approved', 'cancelled']),
  reviewState: z.enum(['available', 'stopped', 'started']),
  plan: ImagePlan,
  slots: z.array(
    z.strictObject({
      id: Id,
      position: z.number(),
      cancelled: z.boolean(),
      error: z.string().nullable(),
      attempts: z.array(ImageAttempt)
    })
  )
});
export type ImageCard = z.infer<typeof ImageCard>;
export const ImageResult = z.discriminatedUnion('kind', [
  z.strictObject({kind:z.literal('matrixSubmitted'),entries:z.array(z.strictObject({operationId:Id,error:z.string().nullable()}))}),
  z.strictObject({ kind: z.literal('editor'), editor: EditorSource }),
  z.strictObject({ kind: z.literal('editApplied'), target: EditorTarget.optional(), baseline: EditorBaseline.optional(), source: Source.optional() }),
  z.strictObject({ kind: z.literal('editDraft'), text: z.string(), refs: z.array(ExplicitAiRef) }),
  z.strictObject({
    kind: z.literal('images'),
    cards: z.array(ImageCard),
    saveError: z.string().nullable(),
    unsavedApprovals: z.array(Id)
  }),
  z.strictObject({ kind: z.literal('imageError'), message: z.string() })
]);
export type ImageResult = z.infer<typeof ImageResult>;
