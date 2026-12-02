import { z } from 'zod';
import { Id, Geometry, MemoryProvenance } from './projects';

export const ImageParameters = z.strictObject({
  profileId: Id,
  ratio: z.string().min(1).max(40),
  resolution: z.string().min(1).max(20),
  count: z.number().int().min(1).max(16)
});
export type ImageParameters = z.infer<typeof ImageParameters>;
export const ImagePrompt = z.string().trim().min(1).max(16000);
export const ImageReference = z.strictObject({
  objectId: Id,
  revisionId: Id,
  purpose: z.string().trim().min(1).max(80)
});
export const FrozenReference = ImageReference.extend({
  assetId: Id,
  region: z
    .strictObject({
      x: z.int().nonnegative(),
      y: z.int().nonnegative(),
      width: z.int().positive(),
      height: z.int().positive()
    })
    .optional(),
  title: z.string().max(1000)
});
export type FrozenReference = z.infer<typeof FrozenReference>;
export const ImagePlan = z.strictObject({
  prompt: ImagePrompt,
  refs: z.array(FrozenReference).max(16),
  parameters: ImageParameters,
  anchor: Geometry.optional(),
  memory: MemoryProvenance.optional(),
  review: z.boolean()
});
export type ImagePlan = z.infer<typeof ImagePlan>;
export function resultGeometry(plan: ImagePlan, position: number) {
  const [w, h] = plan.parameters.ratio.split(':').map(Number);
  const ratio = w > 0 && h > 0 ? w / h : 1;
  return {
    x: (plan.anchor ? plan.anchor.x + plan.anchor.width + 32 : 80) + position * 264,
    y: plan.anchor?.y ?? 80,
    width: Math.round(Math.min(240, 240 * ratio)),
    height: Math.round(Math.min(240, 240 / ratio)),
    order: (plan.anchor?.order ?? 0) + position + 1
  };
}
export const ImageRequest = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('list'), projectId: Id }),
  z.strictObject({ type: z.literal('retryApproval'), projectId: Id, operationId: Id }),
  z.strictObject({
    type: z.literal('direct'),
    projectId: Id,
    operationId: Id,
    prompt: ImagePrompt,
    instanceId: Id.optional(),
    revisionId: Id.optional(),
    parameters: ImageParameters
  }),
  z.strictObject({ type: z.literal('approve'), projectId: Id, operationId: Id, parameters: ImageParameters }),
  z.strictObject({ type: z.literal('cancel'), projectId: Id, operationId: Id, slotId: Id.optional() }),
  z.strictObject({ type: z.literal('continue'), projectId: Id, slotId: Id }),
  z.strictObject({ type: z.enum(['recover', 'regenerate', 'place']), projectId: Id, attemptId: Id })
]);
export type ImageRequest = z.infer<typeof ImageRequest>;
export const ImageEvent = z.strictObject({ projectId: Id, operationId: Id });
export type ImageEvent = z.infer<typeof ImageEvent>;
export const ImageAttempt = z.strictObject({
  id: Id,
  remote: z.enum(['intent', 'submitted', 'unknown', 'failed', 'succeeded']),
  saved: z.boolean(),
  error: z.string().nullable(),
  assetId: Id.nullable(),
  objectId: Id.nullable(),
  credits: z.number().optional()
});
export const ImageCard = z.strictObject({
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
  z.strictObject({
    kind: z.literal('images'),
    cards: z.array(ImageCard),
    saveError: z.string().nullable(),
    unsavedApprovals: z.array(Id)
  }),
  z.strictObject({ kind: z.literal('imageError'), message: z.string() })
]);
export type ImageResult = z.infer<typeof ImageResult>;
