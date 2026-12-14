import { z } from 'zod';

const formats = {
  pdf: 'application/pdf',
  md: 'text/markdown',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
} as const;
export const documentFormats = Object.keys(formats) as Array<keyof typeof formats>;
export const documentMimes = Object.values(formats);
export const DocumentMime = z.enum(formats);
export type DocumentMime = z.infer<typeof DocumentMime>;
export function documentMime(extension: string): DocumentMime | undefined {
  return Object.hasOwn(formats, extension) ? formats[extension as keyof typeof formats] : undefined;
}
export function documentUnit(mime: string) {
  return mime === formats.pdf ? '页' : mime === formats.pptx ? '幻灯片' : '段';
}
export const DocumentVersion = z.hash('sha256');
const Unit = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const Offset = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const DocumentCursor = z.strictObject({ unit: Unit, offset: Offset });
export const PdfRegion = z.strictObject({
  page: Unit, x: z.number().min(0).lt(1), y: z.number().min(0).lt(1),
  width: z.number().positive().max(1), height: z.number().positive().max(1)
}).refine(r => r.x + r.width <= 1 && r.y + r.height <= 1, '区域超出页面。');
export type PdfRegion = z.infer<typeof PdfRegion>;
export const DocumentSelection = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), from: DocumentCursor, to: DocumentCursor }),
  z.strictObject({ kind: z.literal('region'), region: PdfRegion })
]);
export type DocumentSelection = z.infer<typeof DocumentSelection>;
const PagePoint = z.strictObject({x:z.number().min(0).max(1),y:z.number().min(0).max(1)});
export const DocumentLocator = z.union([z.strictObject({ unit: Unit, offset: Offset.optional(), pagePoint: PagePoint.optional() }), DocumentSelection]);
export type DocumentLocator = z.infer<typeof DocumentLocator>;
export function locatorUnit(locator: DocumentLocator) {
  return 'unit' in locator ? locator.unit : locator.kind === 'text' ? locator.from.unit : locator.region.page;
}
export const DocumentScope = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('whole') }),
  z.strictObject({ kind: z.literal('range'), start: Unit, end: Unit, visual: z.boolean().optional() }),
  ...DocumentSelection.options
]);
export type DocumentScope = z.infer<typeof DocumentScope>;
export function scopeUsesVision(scope?: DocumentScope) {
  return scope?.kind === 'region' || (scope?.kind === 'range' && scope.visual === true);
}
export function scopeLabel(scope: DocumentScope, mime: string, locale='zh') {
  if (locale==='en') {
    if (scope.kind==='whole') return 'Whole document';
    if (scope.kind==='region') return 'Page '+scope.region.page+' crop';
    const from=scope.kind==='text'?scope.from.unit:scope.start, to=scope.kind==='text'?scope.to.unit:scope.end;
    const unit=mime===formats.pdf?'Page':mime===formats.pptx?'Slide':'Paragraph';
    return unit+(from===to?' '+from:'s '+from+'–'+to)+(scope.kind==='text'?' selection':scope.visual?' image':'');
  }
  const unit = documentUnit(mime);
  if (scope.kind === 'whole') return '整份文档';
  if (scope.kind === 'region') return `第 ${scope.region.page} 页区域截图`;
  const from = scope.kind === 'text' ? scope.from.unit : scope.start;
  const to = scope.kind === 'text' ? scope.to.unit : scope.end;
  return `第 ${from === to ? from : `${from}–${to}`} ${unit}${scope.kind === 'text' ? '选区' : scope.visual ? '像素' : ''}`;
}
export const DocumentPart = z.strictObject({
  position: Unit, text: z.string(), noText: z.boolean().optional(), title: z.string().optional(),
  offset: Offset.optional(), length: Offset.optional(),
  page: z.strictObject({
    width: z.number().positive(), height: z.number().positive(), rotation: z.number().int(),
    runs: z.array(z.strictObject({
      offset: Offset, text: z.string(), x: z.number(), y: z.number(), angle: z.number(),
      width: z.number().nonnegative(), height: z.number().nonnegative(), ascent: z.number()
    }))
  }).optional()
});
export type DocumentPart = z.infer<typeof DocumentPart>;
export const DocumentInfo = z.strictObject({
  name: z.string(), mime: DocumentMime, version: DocumentVersion, total: Unit,
  outline: z.array(z.strictObject({ title: z.string(), unit: Unit, depth: Offset, pagePoint:PagePoint.optional() })),
  notice: z.string().optional()
});
export type DocumentInfo = z.infer<typeof DocumentInfo>;
export const ReadingPosition = z.strictObject({
  unit: Unit, zoom: z.number().min(0.25).max(4), fit: z.enum(['width','page','manual'])
});
export type ReadingPosition = z.infer<typeof ReadingPosition>;
export const DocumentIdentity = z.strictObject({
  fileId: z.uuid().optional(), revisionId: z.uuid().optional(), instanceId: z.uuid().optional()
});
export type DocumentIdentity = z.infer<typeof DocumentIdentity>;
export const DocumentExcerpt = z.strictObject({
  assetId: z.uuid(), name: z.string().max(1000), mime: DocumentMime, version: DocumentVersion,
  fileId: z.uuid().optional(), revisionId: z.uuid().optional(), selection: DocumentSelection
});
export type DocumentExcerpt = z.infer<typeof DocumentExcerpt>;
export const ExcerptEntry = z.strictObject({
  objectId: z.uuid(), revisionId:z.uuid(), instanceId:z.uuid().optional(), title: z.string(), excerpt: DocumentExcerpt,
  placement: z.enum(['visible','hidden','unplaced'])
});
export type ExcerptEntry = z.infer<typeof ExcerptEntry>;
