import { z } from 'zod';
import { Source } from './assets';
import { DocumentLocator, DocumentMime, DocumentVersion } from './documents';
import { Id, ObjectKind, PresentationTarget } from './projects';

export const SearchCategory = z.enum(['canvas', 'resources', 'exploration', 'memory', 'delivery']);
export type SearchCategory = z.infer<typeof SearchCategory>;
export const SearchQuery = z.strictObject({
  query: z.string().trim().max(160), category: SearchCategory.optional(), limit: z.number().int().min(1).max(40).optional()
});
export const SearchRequest = z.strictObject({ projectId: Id, ...SearchQuery.shape, rebuild: z.literal(true).optional() });
export type SearchRequest = z.infer<typeof SearchRequest>;
const SearchTarget = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('object'), objectId: Id, revisionId: Id, objectKind: ObjectKind, instanceId: Id.optional(),
    fixed: z.boolean(), operationId: Id.optional(), batchId: Id.optional(), state: z.enum(['hidden','unplaced','removed','visible']) }),
  z.strictObject({ kind: z.literal('file'), fileId: Id, state: z.enum(['available','changed','missing']),
    body: z.enum(['pending','complete','empty','budget','failed']).optional() }),
  z.strictObject({ kind: z.literal('section'), sectionId: Id }),
  z.strictObject({ kind: z.literal('presentation'), stepId: Id, target: PresentationTarget }),
  z.strictObject({ kind: z.literal('exploration'), batchId: Id }),
  z.strictObject({ kind: z.literal('memory'), revisionId: Id, version: z.number().int().positive(), start: z.number().int().nonnegative(), end: z.number().int().nonnegative() })
]);
export type SearchTarget = z.infer<typeof SearchTarget>;
export const SearchHit = z.strictObject({
  id: z.string(), category: SearchCategory, title: z.string(), snippet: z.string(), detail: z.string().optional(), target: SearchTarget,
  document: z.strictObject({ source: z.discriminatedUnion('kind', [Source.options[0], Source.options[1]]),
    version: DocumentVersion, mime: DocumentMime, locator: DocumentLocator }).optional()
});
export type SearchHit = z.infer<typeof SearchHit>;
export const SearchResponse = z.strictObject({
  hits: z.array(SearchHit).max(40), pending: z.number().int().nonnegative(), incomplete: z.number().int().nonnegative(),
  scanning: z.boolean(), error: z.string().optional()
});
export type SearchResponse = z.infer<typeof SearchResponse>;
