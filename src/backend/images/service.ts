import { randomUUID, createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import {
  resultGeometry,
  autoPlaceImage,
  ImagePlan,
  ImageRequest,
  type ImageEvent,
  type ImageParameters,
  type ImageResult,
  type FrozenReference,
  type EditorTarget
} from '../../shared/images';
import { canvasWorkPoint, collapsedCanvasCards } from '../../shared/canvas-placement';
import type { CanvasPoint, Revision, WorkspaceAction } from '../../shared/projects';
import type { AssetService } from '../assets/service';
import type { ProjectService } from '../projects/service';
import type { ModelService } from '../models/service';
import { ProjectError, transaction } from '../storage/database';
import { canApprovePlan, attempt, cards, imageRecoveryPending, insertPlan, operation, queryProfiles, slot } from './store';
import { ImageProvider, namespace, raster, type Receipt } from './provider';
import { parameters } from '../../shared/image-capabilities';
import { ImageEditor, targetImage } from './editor';
import { MemoryService } from '../memory/service';
import { publicationPaths, reserveStem, resultName } from './publication';
import { finishOutpaint, normalizeEditorImage, preserveOutside } from './edit';
import { addExplorationSources, explorationAnchor, insertExploration } from '../workspace/exploration';
import { assertMatrixGap, matrixResultClassification } from '../workspace/matrix';
import { dimensionLabel } from '../../shared/matrix';
import { generationClassification } from './classification';
import { deliveryLanding } from '../workspace/delivery';

type Project = ReturnType<ProjectService['context']>;
type Op = ReturnType<typeof operation>;
const unresolved = '任务状态待确认。重新生成可能重复扣费。';
const saveError = '图像保存失败。请重试保存或导出抢救副本。';
class ProcessingError extends Error {}
const maxQueries = 120;
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export class ImageService {
  private provider: ImageProvider;
  private editor: ImageEditor;
  private jobs = new Map<Project, Map<string, Promise<void>>>();
  private submissions = new WeakMap<Project, Promise<void>>();
  private controllers = new Map<Project, AbortController>();
  private writes = new Map<Project, Map<string, () => void>>();
  private closing = new Set<string>();
  private requests = new Map<string, Set<Promise<ImageResult>>>();
  onSettled?: (project: Project, op: Op) => Promise<void>;
  constructor(
    private projects: ProjectService,
    private assets: AssetService,
    private models: ModelService,
    private emit: (e: ImageEvent) => void,
    fixtureOrigin?: string,
    private pollMs = 2000,
    memory = new MemoryService(projects)
  ) {
    this.provider = new ImageProvider(models, fixtureOrigin);
    this.editor = new ImageEditor(assets, models, memory);
  }
  planReady(p: Project, runId: string) {
    const op = p.db.prepare('SELECT id FROM image_operations WHERE runId=?').get(runId);
    if (op) this.notify(p, String(op.id));
  }
  private notify(p: Project, id: string) {
    this.emit({ projectId: p.info.id, operationId: id });
  }
  activity(p: Project) {
    if (this.jobs.get(p)?.size) return 'running';
    if (p.imageRescue.size || imageRecoveryPending(p.db, p.info.id) || p.db.prepare("SELECT 1 FROM image_operations WHERE status='pending' AND archived=0 LIMIT 1").get()) return 'attention';
    return 'idle';
  }
  private guard(p: Project) {
    if (this.closing.has(p.info.id) || this.projects.context(p.info.id) !== p) throw new Error('项目正在关闭。');
    if (p.info.saveError) throw new ProjectError('storage', p.info.saveError);
  }
  async proposalDefaults(): Promise<ImageParameters | undefined> {
    const { defaults, models } = this.models.imageConfig();
    const profile = models.find((m) => m.id === defaults.image);
    if (profile?.kind !== 'image') return;
    const ratio = defaults.ratio ?? profile.ratios[0],
      resolution = defaults.resolution ?? profile.resolutions[0];
    if (!ratio || !resolution) return;
    const selected = { profileId: profile.id, ratio, resolution, count: 1 };
    const connection = await this.models.imageConnection(profile.id);
    try { parameters(connection.profile, selected, 0, connection.provider); }
    catch { return; }
    return selected;
  }
  private async references(p: Project, refs: FrozenReference[], newPlan = false) {
    const images: string[] = [];
    const seen=new Set<string>();
    let total = 0;
    for (const ref of refs) {
      const s = await this.assets.source(p.info.id, { kind: 'asset', id: ref.assetId });
      if ((await stat(s.path)).size > 16 * 1024 * 1024) throw new Error('单张参考图超过 16 MiB。');
      const bytes = await readFile(s.path);
      if ((total += bytes.length) > 32 * 1024 * 1024 || digest(bytes) !== s.asset?.sha256)
        throw new Error('参考图已改变或总大小超过 32 MiB。');
      const use=JSON.stringify([s.asset.sha256,ref.region,ref.purpose]);
      if (ref.sha256 && ref.sha256!==s.asset.sha256) throw new Error('参考图与冻结版本不符。');
      if (newPlan && seen.has(use)) throw new ProjectError('invalid','参考图重复。');
      seen.add(use);
      const meta = await raster(bytes);
      images.push('data:image/' + meta.format + ';base64,' + bytes.toString('base64'));
    }
    return images;
  }
  async propose(p: Project, raw: ImagePlan, sessionId: string, runId: string, guard: () => void) {
    const plan = ImagePlan.parse({ ...raw, workPoint: raw.workPoint ?? canvasWorkPoint(p.workspace.viewState()?.viewport) });
    const config = this.models.imageConfig(),
      profile = config.models.find((m) => m.id === plan.parameters.profileId);
    const provider = config.providers.find((p) => p.id === profile?.providerId);
    if (profile?.kind !== 'image' || !provider) throw new Error('图像模型不可用。');
    parameters(profile, plan.parameters, plan.refs.length, provider);
    await this.references(p, plan.refs, true);
    guard();
    this.guard(p);
    const id = randomUUID();
    try {
      transaction(p.db, () => insertPlan(p.db, id, p.info.id, plan, sessionId, runId));
    } catch {
      throw new ProjectError('storage', saveError);
    }
    return id;
  }
  private async freezeReference(p: Project, selected: EditorTarget, fileSha256?:string): Promise<FrozenReference> {
    const {source,revision} = targetImage(p,selected);
    const projectId = p.info.id;
    if (fileSha256 && source.kind!=='file') throw new Error('参考图来源已变化，请重新选择。');
    const frozen = fileSha256 ?
      await this.assets.request({type:'freeze',projectId,source,version:fileSha256}) : undefined;
    if (frozen && (!frozen.ok || !frozen.value.source)) throw new Error('参考文件已变化或缺失，请重新选择。');
    const input = frozen?.ok ? frozen.value.source! : source;
    try {
      const result = await this.assets.request({type:'persist',reason:'paid-input',projectId,source:input});
      if (!result.ok || !result.value.asset) throw new Error('无法冻结参考图片。');
      const current = targetImage(p,selected).source;
      if (source.kind!==current.kind || source.id!==current.id) throw new Error('参考图来源已变化，请重新选择。');
      return {objectId:revision.objectId,revisionId:revision.id,assetId:result.value.asset.id,
        purpose:'主体',title:revision.content.title};
    } finally {
      if (input.kind==='frozen') await this.assets.request({type:'release',projectId,source:input});
    }
  }
  private async fillMatrix(p: Project, request: Extract<ImageRequest,{type:'fillMatrix'}>): Promise<ImageResult> {
    const receipts: {operationId:string;error:string|null}[] = [];
    for (const {operationId,target,reference} of request.entries) {
      try {
        this.guard(p);
        const existing = p.db.prepare('SELECT approved,archived FROM image_operations WHERE id=?').get(operationId);
        if (existing) {
          if (existing.archived) throw new Error('原项目的图像任务为只读历史。');
          const saved = existing.approved ? ImagePlan.parse(JSON.parse(String(existing.approved))).matrix : undefined;
          if (!saved || JSON.stringify(saved)!==JSON.stringify(target))
            throw new Error('已有不同的图像操作使用此标识。');
        } else {
          const check = () => {
            assertMatrixGap(p,target);
            if (p.db.prepare(`SELECT 1 FROM image_operations o JOIN image_slots s ON s.operationId=o.id
              WHERE o.archived=0 AND s.cancelled=0 AND o.id!=?
              AND NOT EXISTS(SELECT 1 FROM image_attempts a JOIN image_results r ON r.attemptId=a.id WHERE a.slotId=s.id)
              AND json_extract(o.approved,'$.matrix.routeId')=? AND json_extract(o.approved,'$.matrix.columnId')=? LIMIT 1`)
              .get(operationId,target.routeId,target.columnId))
              throw new Error('该格已有补图任务，请查看原任务。');
            targetImage(p,reference);
          };
          check();
          if (targetImage(p,reference).source.kind==='file' && !reference.fileSha256)
            throw new Error('参考文件没有可确认的版本，请重新选择。');
          const refs = [await this.freezeReference(p,reference,reference.fileSha256)];
          const classification = {route:target.route,[target.dimension]:target.column};
          const prompt = [`以参考图的设计为主体，生成「${target.route}」路线的${dimensionLabel[target.dimension]}「${target.column}」。`,
            request.prompt].filter(Boolean).join('\n\n');
          await this.authorize(p,operationId,{prompt,refs,classification,matrix:target,parameters:request.parameters,
            destination:'canvas',workPoint:request.workPoint ?? canvasWorkPoint(p.workspace.viewState()?.viewport),review:false},true,check);
        }
        receipts.push({operationId,error:null});
      } catch (error) {
        receipts.push({operationId,error:error instanceof Error ? error.message : String(error)});
      }
    }
    return {kind:'matrixSubmitted',entries:receipts};
  }
  request(raw: ImageRequest): Promise<ImageResult> {
    const requests = this.requests.get(raw.projectId) ?? new Set<Promise<ImageResult>>();
    this.requests.set(raw.projectId, requests);
    const work = this.dispatch(raw)
      .catch(
        (e: unknown): ImageResult => ({
          kind: 'imageError',
          message: e instanceof Error ? e.message : '图像操作未完成。'
        })
      )
      .finally(() => {
        requests.delete(work);
        if (!requests.size) this.requests.delete(raw.projectId);
      });
    requests.add(work);
    return work;
  }
  private async dispatch(raw: ImageRequest): Promise<ImageResult> {
    const r = ImageRequest.parse(raw),
      p = this.projects.context(r.projectId),
      db = p.db;
    if (p.background) throw new Error('请先打开原项目。');
    if (this.closing.has(r.projectId)) throw new Error('项目正在关闭。');
    if (r.type === 'fillMatrix') return this.fillMatrix(p,r);
    if ('operationId' in r && r.type !== 'editPlace' &&
        db.prepare('SELECT archived FROM image_operations WHERE id=?').get(r.operationId)?.archived === 1)
      throw new Error('原项目的图像任务为只读历史。');
    if (r.type === 'editOpen') {
      return { kind: 'editor', editor: await this.editor.open(p, r.target) };
    } else if (r.type === 'editRelease') {
      await this.editor.release(p, r.editorId);
      return { kind: 'editApplied' };
    } else if (r.type === 'editApply' || r.type === 'editExtract') {
      this.guard(p);
      return { kind: 'editApplied', ...await this.editor.apply(p, r) };
    } else if (r.type === 'editAsk') {
      return { kind: 'editDraft', ...await this.editor.ask(p, r, () => this.guard(p)) };
    } else if (r.type === 'editCancel') {
      this.editor.cancel(p, r.operationId);
    } else if (r.type === 'editGenerate') {
      this.guard(p);
      if (!db.prepare('SELECT 1 FROM image_operations WHERE id=?').get(r.operationId) && !p.imageRescue.has(r.operationId))
        await this.editor.generate(p, r, () => this.guard(p), (plan, beforeCommit) => this.authorize(p, r.operationId,
          { ...plan, workPoint: plan.workPoint ?? canvasWorkPoint(p.workspace.viewState()?.viewport) }, true, beforeCommit));
    } else if (r.type === 'editPlace') {
      this.guard(p);
      this.placeEditorResults(p, r);
    } else if (r.type === 'editBlend') {
      this.guard(p);
      return this.blend(p, r);
    } else if (r.type === 'retryApproval') {
      const fact = p.imageRescue.get(r.operationId)?.fact;
      if (!fact || typeof fact !== 'object' || !('plan' in fact)) throw new Error('没有待保存的授权计划。');
      this.retryWrite(p, r.operationId);
      this.notify(p, r.operationId);
    } else if (r.type === 'direct' || r.type === 'approve') {
      this.guard(p);
      const existing = db
        .prepare('SELECT status FROM image_operations WHERE id=? AND projectId=?')
        .get(r.operationId, r.projectId);
      if (!existing || (r.type === 'approve' && existing.status === 'pending')) {
        let plan: ImagePlan;
        if (r.type === 'direct') {
          const refs: FrozenReference[] = [];
          const direction = r.direction;
          if (direction && (r.instanceId || r.revisionId || r.sourceTarget || r.destination || r.parameters.count!==1))
            throw new Error('方向预览只生成一张图。');
          if (r.sourceTarget && (r.instanceId || r.revisionId)) throw new Error('请选择单一参考来源。');
          const directionText = direction ? this.direction(p,direction).content : undefined;
          const node = r.instanceId ? p.workspace.canvas().nodes.find((n) => n.instanceId === r.instanceId) : undefined;
          if (r.instanceId || r.sourceTarget) {
            if (!r.sourceTarget && (node?.kind !== 'image' || (r.revisionId && node.revisionId !== r.revisionId)))
              throw new Error('请选择画布上可用的图片。');
            refs.push(await this.freezeReference(p,r.sourceTarget ?? node!));
          }
          const prompt = directionText ? `${r.prompt}\n\n方向：${directionText.title}\n${directionText.text}`.slice(0, 8000) : r.prompt;
          const classification = generationClassification(r.classification,refs[0] && p.workspace.object(refs[0].objectId));
          plan = { prompt, parameters: r.parameters, refs, classification, sourceInstanceId: node?.instanceId, destination:r.destination,direction,output:r.output,
            deliverySectionId:r.deliverySectionId,
            workPoint: r.workPoint ?? canvasWorkPoint(p.workspace.viewState()?.viewport), review: false };
        } else {
          const op = operation(db, r.projectId, r.operationId);
          // A tool plan is payable only after its matching result and suspended run are durable.
          if (!canApprovePlan(db, op.runId, r.operationId))
            throw new Error('生图计划尚未完成会话保存。');
          plan = { ...op.plan, parameters: r.parameters, deliverySectionId:r.deliverySectionId };
        }
        if (r.type === 'direct') await this.generate(p, r.operationId, plan);
        else await this.authorize(p, r.operationId, plan, false);
      }
    } else if (r.type === 'cancel') {
      operation(db, r.projectId, r.operationId);
      transaction(db, () => {
        if (!r.slotId)
          db.prepare("UPDATE image_operations SET status='cancelled' WHERE id=? AND status='pending'").run(
            r.operationId
          );
        db.prepare(
          'UPDATE image_slots SET cancelled=1 WHERE operationId=? AND (? IS NULL OR id=?) AND NOT EXISTS(SELECT 1 FROM image_attempts WHERE slotId=image_slots.id)'
        ).run(r.operationId, r.slotId ?? null, r.slotId ?? null);
      });
      this.notify(p, r.operationId);
    } else if (r.type === 'continue') {
      this.executable(operation(db, r.projectId, slot(db, r.slotId).operationId));
      this.retryWrite(p, r.slotId);
      this.guard(p);
      this.submit(p, r.slotId);
    } else if ('attemptId' in r) {
      const a = attempt(db, r.attemptId),
        s = slot(db, a.slotId),
        op = operation(db, r.projectId, s.operationId);
      if (r.type !== 'place') this.executable(op);
      if (r.type === 'cancelRemote') {
        const c = await this.models.imageConnection(op.plan.parameters.profileId);
        this.guard(p);
        const current = attempt(db, a.id);
        if (!current.taskId || !['submitted','unknown'].includes(current.remote) || c.provider.protocol !== 'fal' ||
            namespace(c) !== current.identity) throw new Error('原任务或连接不可用于取消。');
        const controller = this.controllers.get(p) ?? new AbortController();
        this.controllers.set(p, controller);
        try {
          await this.provider.cancel(c, current.taskId, controller.signal);
        } catch { throw new Error('远程取消未确认，请继续查询原任务。'); }
        // A cancellation request is not a terminal result. Polling still owns the outcome.
        this.track(p, a.id, op.id, signal => this.observe(p, a.id, signal));
      } else if (r.type === 'recover') {
        if (!a.taskId && a.remote === 'unknown' && !p.imageRescue.has(a.id))
          throw new Error('没有任务 ID，无法查询原任务。');
        this.track(p, a.id, op.id, async (signal) => {
          const bytes = p.imageRescue.get(a.id)?.bytes;
          this.retryWrite(p, a.id);
          await this.observe(p, a.id, signal, bytes);
        });
      } else if (r.type === 'regenerate') {
        this.guard(p);
        if (!['unknown', 'failed'].includes(a.remote)) throw new Error('请先查询或恢复原结果。');
        this.submit(p, s.id, a.id);
      } else if (r.type === 'place') {
        this.guard(p);
        if (!a.saved) throw new Error('结果尚未保存。');
        if (!db.prepare('SELECT 1 FROM instances WHERE object_id=? AND removed=0').get(a.objectId))
          p.workspace.execute({ type: 'batch', actions: [this.placement(p, op, s.position, a.objectId, randomUUID(), r.workPoint)] });
      }
    }
    const connections = new Map<string,string>();
    for (const profile of queryProfiles(db,r.projectId)) {
      try { connections.set(profile,namespace(await this.models.imageConnection(profile))); }
      catch { /* The card explains how to restore the original connection. */ }
    }
    return {
      kind: 'images',
      cards: cards(db, r.projectId, {connections, rescue: p.imageRescue}),
      saveError: p.imageRescue.size ? saveError : null,
      unsavedApprovals: [...p.imageRescue]
        .filter(([, v]) => v.fact && typeof v.fact === 'object' && 'plan' in v.fact)
        .map(([id]) => id)
    };
  }
  private placeEditorResults(p: Project, r: Extract<ImageRequest, { type: 'editPlace' }>) {
    const op = operation(p.db, r.projectId, r.operationId);
    if (!op.plan.editor) throw new Error('该批次没有编辑器结果。');
    const canvas = p.workspace.canvas(), occupied = collapsedCanvasCards(canvas).map(node => node.geometry);
    const actions: WorkspaceAction[] = [];
    const nodes = [...new Set(r.attemptIds)].map(id => {
      const a = attempt(p.db, id), s = slot(p.db, a.slotId);
      if (s.operationId !== op.id || !a.saved || !p.workspace.object(a.objectId).active) throw new Error('结果尚未保存或已移出。');
      const existing = canvas.nodes.find(n => n.objectId === a.objectId);
      if (existing) return { id: existing.instanceId, version: existing.instanceRowVersion, geometry: existing.geometry,
        section: existing.sectionId ?? null, stack: existing.stackId ?? null };
      const asset = canvas.contents.find(content => content.objectId === a.objectId)?.primaryAsset;
      const size = asset?.width && asset.height ? { width: asset.width, height: asset.height } : undefined;
      const instanceId = randomUUID(), geometry = resultGeometry(op.plan, s.position, canvas, occupied, r.workPoint, size);
      occupied.push(geometry);
      actions.push({ type: 'place', objectId: a.objectId, instanceId, geometry });
      return { id: instanceId, version: 1, geometry, section: null, stack: null };
    });
    if (r.stack && r.includeSource) {
      const source = canvas.nodes.find(n => n.instanceId === op.plan.sourceInstanceId && n.revisionId === op.plan.editor?.source.revisionId);
      if (!source) throw new Error('原始摆放已变化。');
      nodes.unshift({ id: source.instanceId, version: source.instanceRowVersion, geometry: source.geometry,
        section: source.sectionId ?? null, stack: source.stackId ?? null });
    }
    if (r.stack && nodes.length > 1) {
      const first = nodes[0];
      if (!first.stack || nodes.some(n => n.stack !== first.stack)) {
        const groupId = randomUUID();
        actions.push({ type: 'group', groupId, kind: 'stack', title: '图片叠卡', geometry: first.geometry });
        for (const n of nodes) actions.push({ type: 'organize', instanceId: n.id, expectedRowVersion: n.version,
          stackId: groupId, sectionId: first.section });
      }
    }
    if (actions.length) p.workspace.execute({ type: 'batch', actions });
  }
  private async blend(p: Project, r: Extract<ImageRequest, { type: 'editBlend' }>): Promise<ImageResult> {
    const a = attempt(p.db, r.attemptId), s = slot(p.db, a.slotId), op = operation(p.db, r.projectId, s.operationId);
    const edit = op.plan.editor;
    if (!edit?.partial || edit.expand || !edit.maskAssetId || !a.saved)
      throw new Error('只有局部生成的已保存结果可以保留未选区域。');
    const object = p.workspace.object(a.objectId);
    if (!object.active) throw new Error('结果已移出。');
    const current = p.workspace.revision(object.headRevisionId), natural = p.workspace.revision(a.revisionId);
    const wasBlended = current.assets.some(ref => ref.role === 'edit-natural' && ref.assetId === a.assetId);
    const source = { kind: 'asset' as const, id: a.assetId };
    const replacement = (assetId: string, blended: boolean): WorkspaceAction => ({
      type: 'edit', objectId: a.objectId, revisionId: randomUUID(), expectedRowVersion: object.rowVersion,
      content: { ...natural.content, title: current.content.title, text: current.content.text },
      assets: [{ assetId, role: 'entry' }, ...(blended ? [{ assetId: a.assetId, role: 'edit-natural' }] : [])],
      inputs: [...natural.inputs, { revisionId: natural.id, purpose: '生成原版', intent: 'derived_from' }],
      memoryRef: natural.memoryRef ?? undefined
    });
    if (r.action === 'restore') {
      if (!wasBlended) throw new Error('当前修订没有应用局部保留。');
      const action = replacement(a.assetId, false);
      p.workspace.execute({ type: 'batch', actions: [action] });
      this.notify(p, op.id);
      return { kind: 'editApplied' };
    }
    if (!r.aligned) throw new Error('请先对照原图，并确认结果像素位置对应。');
    const [original, result, mask] = await Promise.all([
      this.editor.read(p, { kind: 'asset', id: edit.cleanAssetId }, true),
      this.editor.read(p, source, true),
      this.editor.read(p, { kind: 'asset', id: edit.maskAssetId }, true)
    ]);
    const normalized = await normalizeEditorImage(result);
    const blended = await preserveOutside(original, normalized.data, mask, r.aligned, r.feather);
    const staged = await this.assets.stageImage(p, blended, source);
    if (r.action === 'preview') return { kind: 'editApplied', source: staged };
    try {
      if (current.content.imageEdit) throw new Error('结果已另行编辑，请撤销本地修改后再采用回贴。');
      await this.assets.publishEditorImages(p, [{ source: staged, name: '局部保留.png' }], ([asset]) => [replacement(asset.id, true)]);
      this.notify(p, op.id);
      return { kind: 'editApplied' };
    } finally { await this.assets.request({ type: 'release', projectId: p.info.id, source: staged }); }
  }
  // Host-only compiled plan. The renderer authorizes through the validated direct/approve requests.
  generate(p: Project, operationId: string, plan: ImagePlan) {
    return this.authorize(p, operationId, plan, true);
  }
  private direction(p: Project, target: NonNullable<ImagePlan['direction']>) {
    const object = p.workspace.object(target.objectId);
    if (!object.active || object.kind!=='topic' || object.headRevisionId!==target.revisionId ||
        !p.db.prepare('SELECT 1 FROM exploration_items WHERE object_id=? AND batch_id=?').get(target.objectId,target.batchId))
      throw new ProjectError('invalid','探索方向或修订已变化。');
    return p.workspace.revision(target.revisionId);
  }
  private async authorize(p: Project, operationId: string, raw: ImagePlan, direct: boolean, beforeCommit?: (identity: string) => void) {
    const plan = ImagePlan.parse(raw);
    plan.resultName = resultName(plan);
    this.guard(p);
    const db = p.db;
    const c = await this.models.imageConnection(plan.parameters.profileId);
    parameters(c.profile, plan.parameters, plan.refs.length, c.provider);
    await this.references(p, plan.refs, direct);
    this.guard(p);
    const identity = namespace(c);
    beforeCommit?.(identity);
    if (plan.direction) this.direction(p,plan.direction);
    if(plan.deliverySectionId && !p.workspace.deliverySection(plan.deliverySectionId))
      throw new ProjectError('invalid','目标交付区已解散，请重新选择生成位置。');
    const saveApproval = () => {
      const ids=transaction(db, () => {
        if (direct && db.prepare('SELECT 1 FROM image_operations WHERE id=?').get(operationId)) return [];
        if (direct) insertPlan(db, operationId, p.info.id, plan);
        const update = db
          .prepare(
            "UPDATE image_operations SET approved=?,identity=?,authorizedAt=?,status='approved' WHERE id=? AND projectId=? AND status='pending' AND (sessionId IS NULL)=?"
          )
          .run(JSON.stringify(plan), identity, Date.now(), operationId, p.info.id, Number(direct));
        if (!update.changes) return [];
        if (!autoPlaceImage(plan)) {
          const revisions = [...new Set(plan.refs.map(ref=>ref.revisionId).concat(plan.editor?.source.revisionId ?? []))];
          const op = operation(db,p.info.id,operationId);
          const batchId = plan.direction?.batchId ?? operationId;
          if (plan.direction) {
            this.direction(p,plan.direction);
            addExplorationSources(db,batchId,[plan.direction.revisionId]);
          } else {
            const anchor = plan.sourceInstanceId ? {kind:'instance' as const,id:plan.sourceInstanceId}
                : plan.sourceSectionId ? {kind:'section' as const,id:plan.sourceSectionId}
                  : explorationAnchor(p.workspace.canvas(),revisions,[]);
            insertExploration(db,{id:batchId,title:plan.prompt.trim().slice(0,80),revisions,anchor,workPoint:plan.workPoint,
              sessionId:op.sessionId,runId:op.runId,closed:!!plan.editor});
          }
          db.prepare('INSERT INTO exploration_images VALUES(?,?,?)').run(operationId,batchId,plan.direction?.objectId ?? null);
        }
        return Array.from({ length: plan.parameters.count }, (_, i) => {
          const id = randomUUID();
          db.prepare('INSERT INTO image_slots(id,operationId,position) VALUES(?,?,?)').run(id, operationId, i);
          return id;
        });
      });
      if (ids.length && !autoPlaceImage(plan)) p.workspace.explorationChanged();
      return ids;
    };
    let ids: string[];
    try {
      ids = saveApproval();
    } catch {
      this.hold(p, operationId, { plan, identity }, saveApproval);
      this.notify(p, operationId);
      throw new ProjectError('storage', saveError);
    }
    this.notify(p, operationId);
    for (const id of ids) this.submit(p, id);
  }
  private track(p: Project, key: string, opId: string, fn: (signal: AbortSignal) => Promise<void>) {
    const jobs = this.jobs.get(p) ?? new Map<string, Promise<void>>();
    if (jobs.has(key) || this.closing.has(p.info.id)) return;
    const controller = this.controllers.get(p) ?? new AbortController();
    this.controllers.set(p, controller);
    this.jobs.set(p, jobs);
    const job = Promise.resolve()
      .then(() => fn(controller.signal))
      .catch(() => {
        if (!controller.signal.aborted) this.notify(p, opId);
      })
      .finally(() => {
        jobs.delete(key);
        this.notify(p, opId);
      });
    jobs.set(key, job);
    this.notify(p, opId);
    return job;
  }
  private executable(op: ReturnType<typeof operation>) {
    if (op.archived) throw new Error('原项目的图像任务为只读历史。');
  }
  private submit(p: Project, slotId: string, previous?: string) {
    const s = slot(p.db, slotId),
      op = operation(p.db, p.info.id, s.operationId);
    this.executable(op);
    const prior = this.submissions.get(p);
    const work = this.track(p, slotId, op.id, async (signal) => {
      await prior;
      signal.throwIfAborted();
      const plan = op.plan,
        params = plan.parameters;
      const latest = () =>
        p.db.prepare('SELECT id FROM image_attempts WHERE slotId=? ORDER BY rowid DESC LIMIT 1').get(slotId)?.id;
      if (latest() !== previous || slot(p.db, slotId).cancelled || op.status !== 'approved') return;
      let id: string | undefined;
      try {
        const c = await this.models.imageConnection(params.profileId);
        if (namespace(c) !== op.identity) throw new Error('请恢复原服务商、模型与凭证。');
        const fields = parameters(c.profile, params, plan.refs.length, c.provider);
        const images = await this.references(p, plan.refs);
        const prompt = [
          plan.prompt,
          ...plan.refs.map(
            (ref, i) =>
              '参考图 ' +
              (i + 1) +
              '：' +
              ref.purpose +
              (ref.region ? '，原图像素区域 ' + JSON.stringify(ref.region) : '')
          )
        ].join('\n');
        this.guard(p);
        signal.throwIfAborted();
        if (latest() !== previous || slot(p.db, slotId).cancelled) return;
        this.projects.assertImageRecoveryEntry(p);
        const next = randomUUID(), assetId = randomUUID();
        transaction(p.db, () => {
          const stem = reserveStem(p.db, p.info.path, this.projects.nestedProjectRoots(p.info.path), plan, assetId);
          p.db.prepare('UPDATE image_slots SET error=NULL WHERE id=?').run(slotId);
          p.db
            .prepare(
              "INSERT INTO image_attempts(id,slotId,identity,remote,assetId,objectId,revisionId,instanceId,stem) VALUES(?,?,?,'intent',?,?,?,?,?)"
            )
            .run(next, slotId, op.identity, assetId, randomUUID(), randomUUID(), randomUUID(), stem);
        });
        id = next;
        const receipt = await this.provider.request(c, signal, { prompt, images, fields });
        this.receipt(p, id, receipt);
      } catch (e) {
        if (id && !p.imageRescue.has(id))
          this.write(p, id, { remote: 'unknown' }, () =>
            p.db.prepare("UPDATE image_attempts SET remote='unknown',error=? WHERE id=?").run(unresolved, id!)
          );
        if (!id && !signal.aborted) {
          const message = e instanceof Error && !('code' in e && e.code === 'ERR_SQLITE_ERROR') ? e.message : saveError;
          this.write(p, slotId, { message }, () =>
            p.db.prepare('UPDATE image_slots SET error=? WHERE id=?').run(message, slotId)
          );
          if (message === saveError)
            this.hold(p, slotId, { message }, () => {
              p.db.prepare('UPDATE image_slots SET error=NULL WHERE id=?').run(slotId);
            });
        }
      }
      this.notify(p, op.id);
      if (id && !p.imageRescue.has(id) && !signal.aborted) this.track(p, id, op.id, (sig) => this.observe(p, id!, sig));
    });
    if (work) this.submissions.set(p, work);
  }
  private hold(p: Project, id: string, fact: unknown, retry: () => void, bytes?: Buffer) {
    p.imageRescue.set(id, { fact, bytes });
    p.setFailure('image:' + id, saveError);
    const writes = this.writes.get(p) ?? new Map();
    writes.set(id, retry);
    this.writes.set(p, writes);
  }
  private write(p: Project, id: string, fact: unknown, fn: () => void, bytes?: Buffer) {
    try {
      fn();
    } catch {
      this.hold(p, id, fact, fn, bytes);
      throw new ProjectError('storage', saveError);
    }
  }
  private retryWrite(p: Project, id: string) {
    const retry = this.writes.get(p)?.get(id);
    if (retry) {
      retry();
      this.writes.get(p)!.delete(id);
    }
    if (p.imageRescue.delete(id)) p.setFailure('image:' + id, null);
  }
  private receipt(p: Project, id: string, r: Receipt) {
    this.write(p, id, r, () =>
      p.db
        .prepare('UPDATE image_attempts SET remote=?,taskId=?,locator=?,credits=coalesce(?,credits),error=? WHERE id=?')
        .run(r.remote, r.taskId, r.locator, r.credits, r.error, id)
    );
  }
  private placement(p: Project, op: Op, pos: number, objectId: string, instanceId: string, at?: CanvasPoint,
    actual?: { width: number; height: number }): Extract<WorkspaceAction,{type:'place'}> {
    return { type: 'place', instanceId, objectId, geometry: resultGeometry(op.plan, pos, p.workspace.canvas(), undefined, at, actual) };
  }
  private async observe(p: Project, id: string, signal: AbortSignal, recoveredBytes?: Buffer) {
    let a = attempt(p.db, id);
    const s = slot(p.db, a.slotId),
      op = operation(p.db, p.info.id, s.operationId);
    this.executable(op);
    if (a.saved || a.remote === 'failed') {
      await this.onSettled?.(p, op);
      return;
    }
    if (p.imageRescue.has(id) || !a.taskId && a.remote !== 'succeeded') return;
    let message = '请恢复原服务商、模型与凭证后查询。';
    try {
      if (a.remote === 'succeeded' && a.digest && a.format && await this.saveDownloaded(p, op, s, a, recoveredBytes)) return;
      if (a.taskId && (a.remote !== 'succeeded' || !a.locator || a.digest || a.error)) {
        const c = await this.models.imageConnection(op.plan.parameters.profileId);
        if (namespace(c) !== a.identity) throw new Error();
        message = c.provider.protocol === 'fal'
          ? 'fal 查询失败，原任务结果可能已过期。可继续查询原任务。'
          : '查询失败。可查询原任务，最终结果可能已超过两小时有效期。';
        for (let query = 1; query <= maxQueries; query++) {
          signal.throwIfAborted();
          const receipt = await this.provider.request(c, signal, { id: a.taskId! });
          if (a.remote === 'succeeded' && receipt.remote !== 'succeeded') throw new Error();
          const running = receipt.remote === 'submitted';
          if (running && query === maxQueries) {
            signal.throwIfAborted();
            receipt.error = '本轮查询已结束，服务商最后报告仍在生成。';
          }
          this.receipt(p, id, receipt);
          this.notify(p, op.id);
          if (!running || query === maxQueries) break;
          await delay(this.pollMs, undefined, { signal });
        }
        a = attempt(p.db, id);
      }
      if (a.remote !== 'succeeded' || !a.locator) return;
      message = '结果下载未完成。请恢复原结果，过期后可能无法找回。';
      const { bytes, format } = await this.provider.download(a.locator, signal, a.identity);
      const sha = digest(bytes);
      if (a.digest && (a.digest !== sha || a.format !== format)) {
        message = '下载结果与原任务记录的摘要或格式不符，未保存。';
        throw new Error();
      }
      if (!a.digest) {
        this.write(
          p,
          id,
          { sha, format },
          () => p.db.prepare('UPDATE image_attempts SET digest=?,format=? WHERE id=?').run(sha, format, id),
          bytes
        );
        a = attempt(p.db, id);
      }
      await this.saveDownloaded(p, op, s, a, bytes);
    } catch (error) {
      if (error instanceof ProcessingError) message = error.message;
      if (!signal.aborted && !p.imageRescue.has(id))
        this.write(p, id, { message }, () =>
          p.db
            .prepare(
              "UPDATE image_attempts SET error=?,remote=CASE WHEN remote='submitted' THEN 'unknown' ELSE remote END WHERE id=?"
            )
            .run(message, id)
        );
    } finally {
      this.notify(p, op.id);
      if (!signal.aborted && !p.info.saveError) await this.onSettled?.(p, op);
    }
  }
  private async saveDownloaded(p: Project, op: Op, s: ReturnType<typeof slot>, a: ReturnType<typeof attempt>, bytes?: Buffer) {
    const geometry = op.plan.editor?.outpaint;
    if (!geometry) return this.materialize(p, op, s, a, bytes);
    // Rescue may be holding either side of the transform. A durable final proof wins.
    if (a.finalDigest && a.finalFormat) {
      const final = bytes && digest(bytes) === a.finalDigest ? bytes : undefined;
      if (await this.materialize(p, op, s, a, final)) return true;
    }
    let original: Buffer | undefined;
    try {
      const paths = publicationPaths(a, op.plan.output);
      original = await this.assets.originalResult(p, paths.original, a.digest!, bytes);
    } catch {
      this.hold(p, a.id, { original: true, digest: a.digest, format: a.format, taskId: a.taskId }, () => {}, bytes);
      throw new ProjectError('storage', saveError);
    }
    if (!original) return false;
    let result;
    try {
      result = await finishOutpaint(original, a.format!, geometry);
    } catch (error) {
      throw new ProcessingError(error instanceof Error && error.message.startsWith('模型返回') ? error.message :
        '扩图处理未完成。已保留原始结果，可重试保存或抢救导出。');
    }
    const sha = digest(result.bytes);
    if (a.finalDigest && (a.finalDigest !== sha || a.finalFormat !== result.format))
      throw new ProcessingError('重新裁剪的结果与原成品摘要或格式不符，已保留原始结果供抢救导出。');
    if (!a.finalDigest) {
      this.write(p, a.id, { finalDigest: sha, finalFormat: result.format, taskId: a.taskId }, () =>
        p.db.prepare('UPDATE image_attempts SET finalDigest=?,finalFormat=? WHERE id=?').run(sha, result.format, a.id), result.bytes);
      a = attempt(p.db, a.id);
    }
    return this.materialize(p, op, s, a, result.bytes);
  }

  private async materialize(
    p: Project,
    op: Op,
    s: ReturnType<typeof slot>,
    a: ReturnType<typeof attempt>,
    bytes?: Buffer
  ) {
    const deliveryPlacements=new Map<string,string>();
    let deliveryNotice:string|null=null;
    const inputs: Revision['inputs'] = [...new Map(op.plan.refs.map(ref => [ref.revisionId + ':' + ref.purpose, ref])).values()]
      .map(ref=>({revisionId:ref.revisionId,purpose:ref.purpose,intent:'directed_edit'}));
    if (op.plan.direction) inputs.push({revisionId:op.plan.direction.revisionId,purpose:'方向预览',intent:'sourced_from'});
    const actions: WorkspaceAction[] = [
      {
        type: 'create',
        origin: 'ai',
        kind: 'image',
        objectId: a.objectId,
        revisionId: a.revisionId,
        content: { version: 1, title: op.plan.resultName ?? op.plan.prompt.slice(0, 80), text: op.plan.prompt },
        assets: [{ assetId: a.assetId, role: 'original' }],
        inputs,
        memoryRef: op.plan.memory
      }
    ];
    try {
      return await this.assets.publishResult(p.info.id, { ...a, processed: !!op.plan.editor?.outpaint, digest: a.finalDigest ?? a.digest!, format: a.finalFormat ?? a.format! },
        op.plan.output, bytes, size => {
        const result = actions[0];
        if (result.type==='create')
          result.attributes = op.plan.matrix ? matrixResultClassification(p,op.plan.matrix) : op.plan.classification;
        const current = p.db.prepare('SELECT id FROM image_attempts WHERE slotId=? ORDER BY rowid DESC LIMIT 1').get(s.id)?.id;
        const retained = p.db.prepare(`SELECT b.retained_at FROM exploration_batches b JOIN image_attempts a ON a.id=?
          WHERE b.id=? AND (a.rowid<=b.retained_attempt OR
            a.rowid=(SELECT min(rowid) FROM image_attempts WHERE slotId=a.slotId))`).get(a.id,op.id)?.retained_at;
        const at = retained ? JSON.parse(String(retained)) as CanvasPoint : undefined;
        if (current !== a.id || !autoPlaceImage(op.plan) && !at) return actions;
        const place=this.placement(p,op,s.position,a.objectId,a.instanceId,at,op.plan.editor || op.plan.output || at ? size : undefined);
        const target=op.plan.deliverySectionId;
        if(target) {
          const landing=deliveryLanding(p,target,place.geometry);
          if(landing) {
            deliveryPlacements.set(a.instanceId,target);
            return [...actions,...landing.actions,{...place,geometry:landing.geometry}];
          }
          deliveryNotice=p.workspace.deliverySection(target) ? '交付区已锁定且空间不足，成品已保存到主画布。' : '目标交付区已解散，成品已保存到主画布。';
        }
        return [...actions,place];
      }, () => {
        p.db.prepare('INSERT INTO image_results VALUES(?,0,?,?,?)').run(a.id, a.assetId, a.objectId, a.revisionId);
        p.db.prepare('UPDATE image_attempts SET error=? WHERE id=?').run(deliveryNotice,a.id);
      },deliveryPlacements);
    } catch (error) {
      this.hold(p, a.id, { assetId: a.assetId, stem: a.stem, digest: a.finalDigest ?? a.digest, format: a.finalFormat ?? a.format, taskId: a.taskId }, () => {}, bytes);
      const message = error instanceof Error && error.message.includes('占用') ? error.message + '请移开冲突文件后恢复保存。' : saveError;
      try {
        p.db.prepare('UPDATE image_attempts SET error=? WHERE id=?').run(message, a.id);
      } catch {
        /* rescue retains the known result */
      }
      throw new Error(saveError);
    }
  }
  resume(p: Project) {
    this.closing.delete(p.info.id);
    for (const row of p.db
      .prepare(
        `SELECT a.*,s.operationId FROM image_attempts a JOIN image_slots s ON a.slotId=s.id
      JOIN image_operations o ON o.id=s.operationId LEFT JOIN image_results r ON r.attemptId=a.id
      WHERE o.projectId=? AND o.archived=0 AND r.attemptId IS NULL AND a.remote!='failed'`
      )
      .all(p.info.id)) {
      const id = String(row.id);
      if (this.jobs.get(p)?.has(String(row.slotId)) || p.imageRescue.has(id)) continue;
      if (row.remote === 'intent' && !row.taskId)
        this.write(p, id, { remote: 'unknown' }, () =>
          p.db.prepare("UPDATE image_attempts SET remote='unknown',error=? WHERE id=?").run(unresolved, id)
        );
      if (row.taskId || row.remote === 'succeeded' && (row.digest || row.locator))
        this.track(p, id, String(row.operationId), (signal) => this.observe(p, id, signal));
    }
  }
  async pause(p: Project) {
    this.closing.add(p.info.id);
    this.editor.cancel(p);
    this.controllers.get(p)?.abort();
    await Promise.allSettled([...(this.requests.get(p.info.id) ?? []), ...(this.jobs.get(p)?.values() ?? [])]);
    this.controllers.delete(p);
    this.jobs.delete(p);
    if (p.imageRescue.size) {
      this.closing.delete(p.info.id);
      throw new Error(saveError);
    }
    this.writes.delete(p);
  }
}
