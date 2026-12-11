import { z } from 'zod';
import { Id, SelectionIdentity } from './projects';

export const ExportSelection = z.discriminatedUnion('kind', [
  SelectionIdentity.omit({ projectId: true }).extend({ kind: z.literal('object'), current: z.literal(true).optional() }),
  z.strictObject({ kind: z.literal('file'), fileId: Id })
]);
export type ExportSelection = z.infer<typeof ExportSelection>;
const ImageScope = z.union([z.enum(['none', 'visible', 'all']), z.array(Id)]);
const SourceScope = z.union([z.enum(['none', 'all']), z.array(Id)]);
export const ShareScope = z.strictObject({
  outputs: z.boolean(), topics: z.boolean(), images: ImageScope, sources: SourceScope, memory: z.boolean(), conversations: z.boolean(),
  deliverySections:z.array(Id).optional()
});
export type ShareScope = z.infer<typeof ShareScope>;
export const ExportScope = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('selection'), items: z.array(ExportSelection).min(1) }),
  z.strictObject({ kind: z.literal('section'), id:Id, rowVersion:z.number().int().positive() }),
  z.strictObject({ kind: z.literal('share'), scope: ShareScope }),
  z.strictObject({ kind: z.literal('memory') })
]);
export type ExportScope = z.infer<typeof ExportScope>;
export const ExportFormat = z.enum(['file', 'directory', 'zip']);
export const DesktopExport = z.strictObject({ projectId: Id, selection: ExportScope, format: ExportFormat });
export type DesktopExport = z.infer<typeof DesktopExport>;

const Choices = z.strictObject({
  images: z.array(z.strictObject({ id: Id, title: z.string(), candidate: z.boolean() })),
  sources: z.array(z.strictObject({ id: Id, title: z.string() })),
  deliverySections:z.array(z.strictObject({id:Id,title:z.string()})).optional()
});
export const ExportHostRequest = z.union([
  z.strictObject({ type: z.literal('choices'), projectId: Id }),
  DesktopExport.extend({ type: z.literal('suggest') }),
  DesktopExport.extend({ type: z.literal('write'), destination: z.string().min(1).max(4096) })
]);
export type ExportHostRequest = z.infer<typeof ExportHostRequest>;
const failed = z.strictObject({ status: z.literal('failed'), message: z.string() });
const completed = {
  status: z.enum(['complete', 'partial']), name: z.string(), missing: z.array(z.string()), warnings: z.array(z.string())
};
export const ExportHostResult = z.union([
  failed, z.strictObject({ status: z.literal('choices'), choices: Choices }),
  z.strictObject({ status: z.literal('suggested'), name: z.string() }),
  z.strictObject({ ...completed, path: z.string() })
]);
export type ExportHostResult = z.infer<typeof ExportHostResult>;
export const DesktopExportResult = z.union([
  failed, z.strictObject({ status: z.literal('cancelled') }),
  z.strictObject({ ...completed, locationId: Id })
]);
export type DesktopExportResult = z.infer<typeof DesktopExportResult>;
export type ExportChoices = z.infer<typeof Choices>;
