import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import type { ImageContent, Message } from '@earendil-works/pi-ai';
import type { AssetService } from '../assets/service';
import type { ModelService } from '../models/service';
import type { MemoryService } from '../memory/service';
import type { Source } from '../../shared/assets';
import { MAX_EDIT_BYTES, effectiveSize, identityTransform, noteInFrame, pixelFrame } from '../../shared/image-edit';
import { ImagePlan, ImagePrompt, resultGeometry, type EditorReference, type EditorSource, type EditorTarget, type ImageRequest } from '../../shared/images';
import { inputBudget } from '../../shared/model-config';
import { type ExplicitAiRef, type WorkspaceAction } from '../../shared/projects';
import { collapsedCanvasCards } from '../../shared/canvas-placement';
import { assetRequest, estimate, MAX_STEP_IMAGE_BYTES, renderImageObservation, memoryCharBoundary, type Project } from '../agent/context';
import { ProjectError } from '../storage/database';
import { compileEdit, editorMask, extractSelection, normalizeEditorImage, transformImage, validateEditorGeometry } from './edit';
import { namespace } from './provider';
import { planOutpaint } from '../../shared/outpaint';
import { outpaintFrames, outpaintMode, parameters, referenceCapacity } from '../../shared/image-capabilities';
import { generationClassification } from './classification';

type EditWork = Extract<ImageRequest, { type: 'editApply' | 'editExtract' | 'editGenerate' | 'editAsk' }>;
type EditPrompt = Extract<EditWork, { type: 'editGenerate' | 'editAsk' }>;
type Material = { source: Source; name: string; output?: boolean };
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export function targetImage(p: Project, target: EditorTarget) {
  if (target.historical) {
    const {object, revision, source} = p.workspace.historicalRevision(target);
    if (object.kind !== 'image' || !source) throw new ProjectError('invalid', '该历史修订没有可读取的图像。');
    return {object, revision, source, instance: undefined};
  }
  const object = p.workspace.object(target.objectId);
  const instance = target.instanceId ? p.workspace.instance(target.instanceId) : undefined;
  const revision = p.workspace.revision(target.revisionId);
  if (!object.active || object.kind !== 'image' || revision.objectId !== object.id ||
    instance && (instance.removed || instance.objectId !== object.id) ||
    (instance?.fixedRevisionId ?? object.headRevisionId) !== revision.id)
    throw new ProjectError('conflict', '来源已有新版或摆放已变化。请重新打开编辑器。');
  const source = p.workspace.revisionMediaSource(revision, !!instance?.fixedRevisionId);
  if (!source) throw new Error('找不到实际图像来源。');
  return { object, instance, revision, source };
}

type OpenImage = { view: EditorSource; rootAsset?: string; originalSource?: Source };

export class ImageEditor {
  private opened = new WeakMap<Project, Map<string, OpenImage>>();
  private optimizing = new WeakMap<Project, Map<string, { controller: AbortController; work: Promise<void> }>>();

  constructor(private assets: AssetService, private models: ModelService, private memory: MemoryService) {}

  async open(p: Project, target: EditorTarget) {
    const { object, instance, revision, source } = targetImage(p, target);
    const meta = revision.content.imageEdit;
    const rootAsset = meta ? revision.assets.find(a => a.role === 'edit-root')?.assetId : undefined;
    const pixelSource: Source = rootAsset ? { kind: 'asset', id: rootAsset } : source;
    const original = await this.frozen(p, pixelSource, !!rootAsset, pixelSource.kind === 'file');
    try {
      const version = rootAsset ? hash(await this.read(p, source, true)) : original.version;
      const preview = await this.assets.stageImage(p, original.data, pixelSource);
      const view: EditorSource = { id: randomUUID(), target, name: revision.content.title, root: original.size,
        baseline: { rowVersion: object.rowVersion, sha256: version, rootSha256: original.version },
        transform: meta?.transform ?? identityTransform, notes: meta?.notes ?? [], source: preview, fixed: !!(target.historical || instance?.fixedRevisionId) };
      const open = this.opened.get(p) ?? new Map();
      this.opened.set(p, open);
      open.set(view.id, { view, rootAsset, originalSource: original.retained });
      return view;
    } catch (error) {
      if (original.retained) await this.releaseSource(p, original.retained);
      throw error;
    }
  }

  async release(p: Project, id: string) {
    const entry = this.opened.get(p)?.get(id);
    this.opened.get(p)?.delete(id);
    if (entry) {
      await this.releaseSource(p, entry.view.source);
      if (entry.originalSource) await this.releaseSource(p, entry.originalSource);
    }
  }

  private async releaseSource(p: Project, source: Source) {
    if (source.kind === 'frozen') await this.assets.request({ type: 'release', projectId: p.info.id, source });
  }

  async read(p: Project, source: Source, expanded = false) {
    const { path, asset, version } = await this.assets.source(p.info.id, source);
    if ((await stat(path)).size > (expanded ? 180_000_000 : MAX_EDIT_BYTES))
      throw new Error('图像原始文件超过 16 MiB。');
    const bytes = await readFile(path);
    const proof = asset?.sha256 ?? version;
    if (asset && bytes.length !== asset.bytes || proof && hash(bytes) !== proof)
      throw new Error('图像文件已变化，请重新选择。');
    return bytes;
  }

  private async frozen(p: Project, source: Source, expanded = false, keepOriginal = false) {
    const info = await this.assets.source(p.info.id, source);
    if (!expanded && (await stat(info.path)).size > MAX_EDIT_BYTES) throw new Error('图像原始文件超过 16 MiB。');
    const frozen = await assetRequest(this.assets, { type: 'freeze', projectId: p.info.id, source });
    let retained: Source | undefined;
    try {
      const bytes = await this.read(p, frozen.source!, expanded);
      if (hash(bytes) !== frozen.version) throw new Error('原图字节已变化，请重新选择。');
      const image = await normalizeEditorImage(bytes);
      if (keepOriginal) retained = frozen.source;
      return { ...image, version: frozen.version!, retained };
    } finally {
      if (!retained) await this.releaseSource(p, frozen.source!);
    }
  }

  private async verify(p: Project, entry: OpenImage, independent = false) {
    if (independent && !entry.view.fixed) return;
    const current = targetImage(p, entry.view.target);
    if ((!entry.view.target.historical && current.object.rowVersion !== entry.view.baseline.rowVersion) ||
      hash(await this.read(p, current.source, !!entry.rootAsset)) !== entry.view.baseline.sha256)
      throw new ProjectError('conflict', '来源已有新版。请刷新或另存独立图片。');
  }

  private async prepare(p: Project, r: EditWork) {
    const entry = this.opened.get(p)?.get(r.editorId);
    if (!entry) throw new Error('编辑器中的原图已释放，请重新打开。');
    await this.verify(p, entry, r.type === 'editApply' && r.independent);
    const { view } = entry;
    validateEditorGeometry(view.root, r.transform, r.strokes, r.notes);
    if (r.selectedNotes.some(id => !r.notes.some(n => n.id === id))) throw new Error('批注选择已变化。');
    const original = await this.read(p, view.source, true);
    const [clean, selection] = await Promise.all([
      transformImage(original, r.transform), r.type === 'editApply' ? undefined : editorMask(view.root, r.transform, r.strokes)
    ]);
    return { entry, view, clean, selection };
  }

  async apply(p: Project, r: Extract<EditWork, { type: 'editApply' | 'editExtract' }>) {
    const { entry, view, clean, selection } = await this.prepare(p, r);
    const extract = r.type === 'editExtract';
    if (extract && !selection) throw new Error('请先选择要提取的像素。');
    const independent = r.type === 'editApply' && (!!r.independent || !!view.target.historical);
    const object = p.workspace.object(view.target.objectId);
    const revision = p.workspace.revision(view.target.revisionId);
    const instance = view.target.instanceId ? p.workspace.instance(view.target.instanceId) : undefined;
    const detach = !extract && !!instance?.fixedRevisionId;
    const objectId = extract || detach || independent ? randomUUID() : object.id, revisionId = randomUUID();
    const bytes = extract ? await extractSelection(clean, selection!) : clean;
    const result = await this.assets.stageImage(p, bytes, view.source);
    try {
      await this.verify(p, entry, independent);
      const size = extract ? { width: selection!.bounds.width, height: selection!.bounds.height } : effectiveSize(view.root, r.transform);
      const entries: Material[] = [{ source: result, name: (extract ? '局部 ' : '编辑 ') + objectId.slice(0, 8) + '.png', output: extract }];
      entries.push({ source: entry.rootAsset ? { kind: 'asset', id: entry.rootAsset } : view.source, name: '原图.png' });
      if (!extract) {
        if (entry.originalSource) {
          const { name } = await this.assets.source(p.info.id, entry.originalSource);
          entries.push({ source: entry.originalSource, name });
        }
      }
      const title = extract ? revision.content.title.slice(0, 990) + ' · 局部' : revision.content.title;
      const target: EditorTarget = { objectId, revisionId, instanceId: extract ? randomUUID() : independent && !detach ? undefined : instance?.id };
      const [saved, savedRoot] = await this.assets.publishEditorImages(p, entries, ([current, root, original]) => {
        if (view.target.historical) targetImage(p, view.target);
        if (!view.target.historical && (!independent || detach)) {
          const live = targetImage(p, view.target);
          if (live.object.rowVersion !== entry.view.baseline.rowVersion) throw new ProjectError('conflict', '来源已有新版。请刷新或另存独立图片。');
        }
        const change = {
          objectId, revisionId, files: [], assets: [
            { assetId: current.id, role: 'entry' }, { assetId: extract ? current.id : root.id, role: 'edit-root' },
            ...(extract ? [{assetId:root.id,role:'extraction-root'}] : revision.assets.filter(ref=>ref.role==='extraction-root')),
            ...(extract ? [] : original ? [{ assetId: original.id, role: 'edit-original' }] :
              revision.assets.filter(ref => ref.role === 'edit-original'))
          ],
          inputs: extract ? [{revisionId:revision.id,purpose:'选区',intent:'cropped_from' as const,media:[{assetId:root.id,region:selection!.rootBounds}]}] : [
            ...(objectId===object.id ? [] : [{revisionId:revision.id,purpose:'编辑来源',intent:'derived_from' as const}]),
            ...revision.inputs.filter(ref=>ref.intent==='cropped_from' || ref.purpose==='delivery_source')
          ],
          content: { ...revision.content, title, imageEdit: {
            root: extract ? size : view.root, transform: extract ? identityTransform : r.transform,
            notes: extract ? [] : r.notes,
            ...(extract ? { extracted: selection!.rootBounds } :
              revision.content.imageEdit?.extracted ? { extracted: revision.content.imageEdit.extracted } : {})
          } }
        };
        const actions: WorkspaceAction[] = objectId !== object.id
          ? [{ ...change, type: 'create', kind: 'image', origin: 'manual' }]
          : [{ ...change, type: 'edit', expectedRowVersion: entry.view.baseline.rowVersion }];
        if (detach) actions.push({ type: 'rebindImage', instanceId: instance!.id, expectedRowVersion: instance!.rowVersion, objectId });
        if (extract) {
          const plan = { sourceInstanceId: instance?.id, workPoint: r.workPoint, parameters: { ratio: size.width + ':' + size.height } } as ImagePlan;
          const canvas = p.workspace.canvas();
          actions.push({ type: 'place', objectId, instanceId: target.instanceId!,
            geometry: resultGeometry(plan, 0, canvas, collapsedCanvasCards(canvas).map(node => node.geometry)) });
        }
        return actions;
      });
      return { target, baseline: { rowVersion: p.workspace.object(objectId).rowVersion,
        sha256: saved.sha256, rootSha256: extract ? saved.sha256 : savedRoot.sha256 } };
    } finally {
      await this.releaseSource(p, result);
    }
  }

  private async extra(p: Project, ref: EditorReference) {
    if ('fileId' in ref) {
      const file = await this.assets.source(p.info.id, { kind: 'file', id: ref.fileId });
      const source: Source = { kind: 'file', id: ref.fileId };
      return { ...await this.frozen(p, source), source, purpose: ref.purpose, title: file.name,
        objectId: randomUUID(), revisionId: randomUUID(), create: true };
    }
    const { source, revision } = targetImage(p, ref);
    return { ...await this.frozen(p, source, !!revision.content.imageEdit), source, purpose: ref.purpose,
      title: revision.content.title, objectId: ref.objectId, revisionId: ref.revisionId, create: false };
  }

  private async preparePrompt(p: Project, r: EditPrompt, limit: number, guard: () => void, frames?: ReturnType<typeof outpaintFrames>) {
    const { view, entry, clean, selection } = await this.prepare(p, r);
    if (r.strokes.length && !selection) throw new Error('选区中没有有效像素，请清空选区或重新选择。');
    const expansion = r.type === 'editGenerate' && r.expand
      ? planOutpaint(effectiveSize(view.root, r.transform), r.expand, frames ?? [], r.parameters.ratio, outpaintMode()) : undefined;
    const frame = pixelFrame(view.root, r.transform);
    const notes = r.notes.filter(n => r.selectedNotes.includes(n.id) && noteInFrame(n, frame));
    if (r.type === 'editGenerate' && !r.prompt.trim() && !r.expand && !notes.some(note => note.text.trim()))
      throw new Error('请输入生成指令或选择裁剪范围内有文字的批注。');
    const compiled = await compileEdit(clean, { kind: 'editor', root: view.root, transform: r.transform,
      selection, notes, expansion: r.expand, outpaint: expansion?.geometry }, limit);
    if (compiled.images.length + r.extra.length > limit) throw new Error('引导图、原图及所选参考超出模型上限，请减少参考或选择其他模型。');
    const extras = await Promise.all(r.extra.map(ref => this.extra(p, ref)));
    const sent = [...compiled.images.map((data, index) => ({ data, source: view.source,
      purpose: index ? '干净原图' : data === clean ? '主体' : r.expand ? '扩展引导' : '选区与批注引导',
      objectId: view.target.objectId, revisionId: view.target.revisionId, title: view.name, create: false })), ...extras];
    if (r.type === 'editGenerate' && (sent.some(item => item.data.length > MAX_EDIT_BYTES) ||
      sent.reduce((sum, item) => sum + item.data.length, 0) > 2 * MAX_EDIT_BYTES))
      throw new Error('送达图片超出单图 16 MiB 或总计 32 MiB，请缩小输入。');
    const constraints = [...compiled.constraints, ...extras.map((item, index) =>
      '图' + (compiled.images.length + index + 1) + '参考用途：' + item.purpose + '。')].join('\n');
    const temp: Source[] = [];
    const stage = async (bytes: Buffer, source: Source, name: string): Promise<Material> => {
      const staged = await this.assets.stageImage(p, bytes, source);
      temp.push(staged);
      return { source: staged, name };
    };
    try {
      const stable: Material[] = [];
      for (const image of sent) stable.push(await stage(image.data, image.source, '参考.png'));
      const slots = { root: -1, clean: -1, mask: -1, rootMask: -1 };
      if (r.type === 'editGenerate') {
        slots.root = stable.push({ source: entry.rootAsset ? { kind: 'asset', id: entry.rootAsset } : view.source, name: '原图.png' }) - 1;
        slots.clean = stable.push(await stage(clean, view.source, '编辑原图.png')) - 1;
        if (selection) {
          slots.mask = stable.push(await stage(selection.mask, view.source, '有效选区.png')) - 1;
          slots.rootMask = stable.push(await stage(selection.rootMask, view.source, '原图选区.png')) - 1;
        }
      }
      guard();
      const ids = extras.filter(item => item.create);
      const draftIds = sent.map(() => randomUUID());
      const assets = await this.assets.publishEditorImages(p, stable, registered => {
        guard();
        return ids.map(item => ({ type: 'create', kind: 'image', origin: 'import', objectId: item.objectId, revisionId: item.revisionId,
          content: { version: 1, title: item.title, text: '' },
          files: item.source.kind === 'file' ? [{ fileId: item.source.id, role: 'original' }] : [],
          assets: [{ assetId: registered[sent.indexOf(item)].id, role: 'entry' }], inputs: [] }));
      }, r.type === 'editAsk' ? registered => {
        const store = p.db.prepare('INSERT INTO image_draft_materials VALUES(?,?,?,?)');
        for (const [index, item] of sent.entries()) store.run(draftIds[index],
          registered[index].id, item.objectId, item.revisionId);
      } : undefined);
      const refs = sent.map((item, i) => ({ objectId: item.objectId, revisionId: item.revisionId, title: item.title,
        purpose: item.purpose, assetId: assets[i].id, ...(r.type === 'editGenerate' && { sha256: assets[i].sha256 }) }));
      return { refs, constraints, view, slots, assets, selection, notes, draftIds, expansion };
    } finally {
      for (const source of temp) await this.releaseSource(p, source);
    }
  }

  async ask(p: Project, r: Extract<EditWork, { type: 'editAsk' }>, guard: () => void) {
    const { refs, constraints, draftIds } = await this.preparePrompt(p, r, 8, guard);
    return { text: [r.prompt, constraints].filter(Boolean).join('\n\n'), refs: refs.map((ref, index): ExplicitAiRef => ({
      ...ref, kind: 'image', isFixedRevision: true, key: draftIds[index], editorMaterial: draftIds[index]
    })) };
  }

  generate(p: Project, r: Extract<EditWork, { type: 'editGenerate' }>,
    guard: () => void, authorize: (plan: ImagePlan, beforeCommit: (identity: string) => void) => Promise<void>) {
    const inFlight = this.optimizing.get(p) ?? new Map();
    this.optimizing.set(p, inFlight);
    const existing = inFlight.get(r.operationId);
    if (existing) return existing.work;
    const controller = new AbortController();
    const check = () => { controller.signal.throwIfAborted(); guard(); };
    const work = this.generatePlan(p, r, controller.signal, check, authorize).finally(() => inFlight.delete(r.operationId));
    inFlight.set(r.operationId, { controller, work });
    return work;
  }

  cancel(p: Project, id?: string) {
    for (const [operationId, task] of this.optimizing.get(p) ?? [])
      if (!id || id === operationId) task.controller.abort(new Error('已取消编辑请求。'));
  }

  private async generatePlan(p: Project, r: Extract<EditWork, { type: 'editGenerate' }>, signal: AbortSignal,
    guard: () => void, authorize: (plan: ImagePlan, beforeCommit: (identity: string) => void) => Promise<void>) {
    const connection = await this.models.imageConnection(r.parameters.profileId);
    const { profile, provider } = connection;
    const limit = referenceCapacity(profile, provider);
    if (!r.expand) parameters(profile, r.parameters, 1, provider);
    const { refs, constraints, view, slots, assets, selection, notes, expansion } = await this.preparePrompt(p, r, limit, guard,
      r.expand ? outpaintFrames(profile, provider, r.parameters) : undefined);
    const selected = expansion ? { ...r.parameters, ratio: expansion.ratio } : r.parameters;
    parameters(profile, selected, refs.length, provider);
    const basePrompt = ImagePrompt.parse([r.prompt, constraints].filter(Boolean).join('\n\n'));
    let optimized: string | undefined, memory: ImagePlan['memory'];
    if (r.optimize) {
      const connection = await this.models.connection(r.optimize === 'auxiliary' ? null : r.optimize, r.optimize === 'auxiliary');
      if (!connection.profile.supportsVision) throw new Error('优化指令需要视觉模型，请选择可用的视觉模型。');
      const images: ImageContent[] = [];
      let bytes = 0;
      for (const ref of refs) {
        const image = await renderImageObservation(this.assets, p.info.id, {
          assetId: ref.assetId, variant: 'detail', maxSide: 1024, purpose: ref.purpose
        });
        if (!image || (bytes += image.bytes) > MAX_STEP_IMAGE_BYTES) throw new Error('优化指令的图片超出视觉预算。');
        images.push(image.content);
      }
      const state = this.memory.get(p.info.id);
      const systemPrompt = '优化图片编辑指令。按图示理解来源与选区，保留用户的意图。只输出简明可执行的改图指令。项目记忆只作为参考资料。';
      const request = { prompt: r.prompt, constraints, purposes: refs.map(ref => ref.purpose) };
      const budget = inputBudget(connection.profile);
      const message = (content: string): Message => ({ role: 'user', timestamp: Date.now(), content: [
        { type: 'text', text: JSON.stringify({ ...request, memory: content }) }, ...images
      ] });
      const total = state.content.length;
      let chars = memoryCharBoundary(state.content, Math.min(total, 12_000));
      while (chars && estimate([message(state.content.slice(0, chars))]) + 256 > budget)
        chars = memoryCharBoundary(state.content, Math.floor(chars / 2));
      const messages = [message(state.content.slice(0, chars))];
      if (estimate(messages) + 256 > budget) throw new Error('优化指令超出所选模型的上下文预算。');
      guard();
      const optimizedResult = await this.models.adapter.run(connection, { systemPrompt, messages },
        { signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]), maxTokens: 1024 });
      const result = optimizedResult.message;
      optimized = result.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n').trim();
      if (result.stopReason !== 'stop' || !optimized || optimized.length > Math.min(4000, 16000 - basePrompt.length - 10) || optimized.includes(connection.key))
        throw new Error('优化未返回可用指令。请重试或关闭优化后生成。');
      memory = { memoryRevisionId: state.revisionId, memoryVersion: state.version,
        coverage: !total ? 'empty' : chars === total ? 'full' : chars ? 'partial' : 'omitted',
        deliveredChars: chars, totalChars: total };
    }
    const prompt = ImagePrompt.parse([r.prompt, optimized && '优化指令：' + optimized, constraints].filter(Boolean).join('\n\n'));
    guard();
    await authorize({ refs, prompt, parameters: selected, review: false, memory,
      classification:generationClassification(r.classification,p.workspace.object(view.target.objectId)),
      sourceInstanceId: view.target.instanceId, workPoint: r.workPoint,
      editor: { source: view.target, rootAssetId: assets[slots.root].id, cleanAssetId: assets[slots.clean].id,
        maskAssetId: assets[slots.mask]?.id, rootMaskAssetId: assets[slots.rootMask]?.id,
        partial: !!selection && !selection.full, transform: r.transform, notes,
        selectionBounds: selection?.rootBounds, expand: r.expand, outpaint: expansion?.geometry, userPrompt: r.prompt, optimizedPrompt: optimized } }, identity => {
      guard();
      if (view.target.historical) targetImage(p,view.target);
      for (const ref of r.extra) if ('historical' in ref && ref.historical) targetImage(p,ref);
      if (namespace(connection) !== identity) throw new Error('图像模型连接已变化，请重新确认生成。');
    });
  }
}
