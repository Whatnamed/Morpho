import * as capabilities from '../../shared/image-capabilities';
import { publicationPaths, reserveStem, resultName } from './publication';
import { beforeEach, vi, afterEach, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, readdir, unlink, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { ProjectService } from '../projects/service';
import { AssetService } from '../assets/service';
import { ExportService } from '../delivery/service';
import { deliveryAction } from '../workspace/delivery';
import { ModelConfigService } from '../config/model-config';
import { ModelService } from '../models/service';
import { ImageService } from './service';
import { MemoryService } from '../memory/service';
import { imagePreset } from '../../shared/image-capabilities';
import { falModelId } from '../../shared/model-config';
import { imageFixture } from '../../../tests/image-fixture';
import { canary, httpProxy, responseFixture } from '../../../tests/model-fixtures';
import { ImageRequest, type ImageEvent, type ImageParameters } from '../../shared/images';
import type { ExportSelection } from '../../shared/exports';
import { PREVIOUS_REVISION_PURPOSE, type CanvasPoint } from '../../shared/projects';
import { applicationId, initialSchema, projectMigrations } from '../storage/database';
import { connectionRecovery, imageRecoveryPending, insertPlan, sessionImageStatus } from './store';
import { ProjectBackupService } from '../projects/backup';
import { AgentRuntime } from '../agent/runtime';
import { append, createSession } from '../agent/store';
import { freezeInputs, imagePart } from '../agent/context';
import { identityTransform, type MaskStroke } from '../../shared/image-edit';
import { initialMatrixView, matrixKey, matrixMembership } from '../../shared/matrix';
import type { MatrixCommand } from '../../shared/projects';

let root: string,
  projects: ProjectService,
  assets: AssetService,
  models: ModelService,
  config: ModelConfigService,
  projectId: string,
  images: ImageService,
  fixture: Awaited<ReturnType<typeof imageFixture>>,
  params: ImageParameters,
  key: string;
const p = () => projects.context(projectId);
const rows = (table: string) =>
  p()
    .db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid')
    .all();
const request = async (r: ImageRequest) => {
  const v = await images.request(r);
  if (v.kind === 'imageError') throw new Error(v.message);
  return v;
};
const direct = (count = 1, operationId: string = randomUUID(), instanceId?: string, workPoint?: CanvasPoint) =>
  request({ type: 'direct', projectId, operationId, prompt: '青色外壳', instanceId, workPoint, parameters: { ...params, count } });
const results = async (n: number) =>
  expect.poll(() => rows('image_results').length, { timeout: 8000, interval: 25 }).toBe(n);
const recover = (id: string) => request({ type: 'recover', projectId, attemptId: id });
function wire(emit: (event: ImageEvent) => void = () => {}) {
  assets = new AssetService(projects);
  images = new ImageService(projects, assets, models, emit, fixture.origin, 30);
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'morpho-paid-test-'));
  projects = new ProjectService(join(root, 'catalog'));
  const opened = await projects.request({ type: 'create', parent: root, name: 'Studio' });
  if (!opened.ok) throw new Error();
  projectId = opened.value.project!.id;
  fixture = await imageFixture();
  key = canary;
  config = new ModelConfigService(projects.dataDirectory);
  const provider = config.change({
    type: 'provider',
    provider: { name: 'Fixture', protocol: 'grsai', baseUrl: fixture.origin }
  }).providers[0];
  const profile = {
    id: randomUUID(),
    providerId: provider.id,
    modelId: 'gpt-image-2.6',
    kind: 'image' as const,
    edits: true,
    maxReferences: 2,
    ratios: ['1:1', '16:9'],
    resolutions: ['1K'],
    mask: null,
    outpaint: null
  };
  config.change({ type: 'model', model: profile });
  config.change({ type: 'network', network: { mode: 'direct' } });
  models = new ModelService(
    config,
    async () => ({ kind: 'credential', key, status: 'temporary' }),
    () => {}, undefined,
    { imageConnectionWarning: (provider, modelId) => projects.imageConnectionWarning(provider, modelId) }
  );
  params = { profileId: profile.id, ratio: '1:1', resolution: '1K', count: 1 };
  wire();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled(projects.connections().map((p) => images.pause(p)));
  await projects.shutdown();
  await fixture.close();
  await rm(root, { recursive: true, force: true });
});

it('PM-26 joins a generated image by reference without creating a duplicate snapshot', async()=>{
  const project=p(), {workspace}=project;
  await direct();
  await results(1);
  const original=workspace.canvas().nodes[0];
  expect(original.primaryAsset).toMatchObject({ownership:'morpho_output',path:expect.stringMatching(/^generated\//)});

  const {objectId,revisionId,instanceId}=original;
  await deliveryAction(project,assets,{type:'joinDelivery',projectId,joins:[{
    target:{geometry:{x:600,y:100,width:420,height:360,order:1}},items:[{objectId,revisionId,instanceId}]
  }]});
  const copy=workspace.canvas().nodes.find(node=>node.deliverySource?.instanceId===instanceId)!;
  expect(copy.objectId).not.toBe(objectId);
  expect(await readdir(join(project.info.path,'.morpho'))).not.toContain('snapshots');
  expect(workspace.revision(copy.revisionId).assets).toEqual(workspace.revision(revisionId).assets);
  expect(copy.primaryAsset).toEqual(original.primaryAsset);

  expect(await assets.request({type:'trashObject',projectId,objectId,expectedRowVersion:original.objectRowVersion})).toMatchObject({ok:true});
  expect(workspace.object(copy.objectId).active).toBe(true);
  const shared=await assets.source(projectId,{kind:'asset',id:copy.primaryAsset!.id});
  expect(await readFile(shared.path)).toEqual(fixture.bytes);
});

it('PM-26 publishes successful slots in the authorized delivery section and keeps late results on the canvas after dissolution', async()=>{
  const {workspace}=p(), section=randomUUID(), operationId=randomUUID();
  const geometry={x:300,y:320,width:600,height:470,order:1};
  workspace.execute({type:'batch',actions:[{type:'group',groupId:section,kind:'section',delivery:true,title:'Review',geometry}]});
  fixture.setNext('running');
  const generate=(id:string,count:number)=>request({type:'direct',projectId,operationId:id,prompt:'Presentation board',
    output:'deliverable',deliverySectionId:section,parameters:{...params,count}});
  await generate(operationId,2);
  await expect.poll(()=>fixture.posts.length).toBe(2);
  const [good,bad]=[...fixture.outcomes.keys()];
  fixture.outcomes.set(good,'succeeded');
  fixture.outcomes.set(bad,'failed');
  let group=workspace.group(section);
  workspace.execute({type:'batch',actions:[{type:'updateGroup',groupId:section,expectedRowVersion:group.rowVersion,title:'Renamed review'}]});
  await results(1);
  await expect.poll(()=>rows('image_attempts').some(row=>row.remote==='failed')).toBe(true);
  const first=workspace.canvas().nodes[0];
  expect(first.sectionId).toBe(section);
  expect(first.primaryAsset?.path).toMatch(/^deliverables\//);
  expect(await readFile(join(p().info.path,first.primaryAsset!.path))).toEqual(fixture.bytes);
  expect(workspace.group(section).title).toBe('Renamed review');
  const share=await new ExportService(projects,assets).request({type:'write',projectId,format:'directory',destination:root,
    selection:{kind:'share',scope:{deliverySections:[section],outputs:true,topics:false,images:'visible',sources:'none',memory:false,conversations:false}}});
  if(share.status!=='complete')throw new Error(JSON.stringify(share));
  const areaFolder='交付区 - Renamed review - '+section.slice(0,8);
  expect(await readdir(share.path)).toEqual([areaFolder]);
  expect(await readFile(join(share.path,areaFolder,'Presentation board.png'))).toEqual(fixture.bytes);
  const late=randomUUID();
  await generate(late,1);
  await expect.poll(()=>fixture.posts.length).toBe(3);
  group=workspace.group(section);
  workspace.execute({type:'batch',actions:[
    {type:'organize',instanceId:first.instanceId,expectedRowVersion:first.instanceRowVersion,sectionId:null},
    {type:'updateGroup',groupId:section,expectedRowVersion:group.rowVersion,removed:true}
  ]});
  fixture.outcomes.set([...fixture.outcomes.keys()][2],'succeeded');
  await results(2);
  const second=workspace.canvas().nodes.find(node=>node.objectId!==first.objectId)!;
  expect(second.sectionId).toBeNull();
  expect(second.primaryAsset?.path).toMatch(/^deliverables\//);
  expect(rows('image_attempts').find(row=>row.objectId===second.objectId)?.error).toContain('目标交付区已解散');
  expect(fixture.posts).toHaveLength(3);
},20_000);

it('PM-25 freezes the reference for each gap and preserves matrix targets through retry, reopen, and backup', async () => {
  const seed = async (route:string,color:string,live=false) => {
    const path = join(root,color+'.png');
    const bytes = await sharp({create:{width:32,height:24,channels:3,background:color}}).png().toBuffer();
    await writeFile(path,bytes);
    const {asset,file} = await assets.publish(projectId,path,color+'.png',live?'sources':'.morpho/snapshots');
    const objectId = randomUUID(), revisionId = randomUUID();
    p().workspace.execute({type:'batch',actions:[{type:'create',kind:'image',objectId,revisionId,assets:[{assetId:asset.id,role:'entry'}],
      files:file?[{fileId:file.id,role:'entry'}]:undefined,
      content:{version:1,title:route,text:''},inputs:[],attributes:{route,role:'主视图',cmf:'木材',benchmark:true}}]});
    return {reference:{objectId,revisionId,fileSha256:file?asset.sha256:undefined},bytes};
  };
  const read = async (id=projectId) => {
    const result = await projects.request({type:'matrix',projectId:id});
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  };
  const change = async (command:MatrixCommand) => {
    const result = await projects.request({type:'matrixCommand',projectId,command});
    if (!result.ok) throw new Error(result.error.message);
  };
  const alpha = await seed('Alpha','red'), beta = await seed('Beta','green',true);
  const initial = (await read()).matrix!;
  const column = initial.config.axes.role.find(item=>item.name==='背面')!;
  const occupied = initial.config.axes.role.find(item=>item.name==='主视图')!;
  const targets = ['Alpha','Beta','Alpha','Beta'].map((name,index)=>({
    operationId:randomUUID(),
    target:{dimension:'role' as const,route:name,column:index===2 ? occupied.name : column.name,
      routeId:initial.config.axes.route.find(route=>route.name===name)!.id,columnId:index===2 ? occupied.id : column.id},
    reference:index===3 ? {objectId:beta.reference.objectId,revisionId:randomUUID()} : name==='Alpha' ? alpha.reference : beta.reference
  }));
  // A hidden placement still occupies the main-view cell.
  p().workspace.execute({type:'batch',actions:[{type:'place',objectId:alpha.reference.objectId,instanceId:randomUUID(),
    geometry:{x:0,y:0,width:200,height:150,order:0}}]});
  const node = p().workspace.canvas().nodes[0];
  p().workspace.execute({type:'batch',actions:[{type:'organize',instanceId:node.instanceId,expectedRowVersion:node.instanceRowVersion,hidden:true}]});
  const fill = (entries:typeof targets) => request({type:'fillMatrix',projectId,entries,prompt:'保持外壳比例',parameters:params});
  fixture.setNext('running');
  expect(await fill([targets[2],targets[3]])).toMatchObject({kind:'matrixSubmitted',entries:[
    {operationId:targets[2].operationId,error:'目标格已有图片。'},{operationId:targets[3].operationId,error:expect.any(String)}
  ]});
  expect(await fill([{...targets[1],reference:{...beta.reference,fileSha256:'0'.repeat(64)}}]))
    .toMatchObject({kind:'matrixSubmitted',entries:[{error:'参考文件已变化或缺失，请重新选择。'}]});
  expect(fixture.posts).toHaveLength(0);
  expect(await fill(targets.slice(0,2))).toMatchObject({kind:'matrixSubmitted',entries:targets.slice(0,2).map(item=>({operationId:item.operationId,error:null}))});
  await expect.poll(()=>fixture.posts.length).toBe(2);
  expect(fixture.posts).toMatchObject([alpha,beta].map((source,index)=>({
    prompt:expect.stringContaining(`「${targets[index].target.route}」路线的视角「背面」`),
    images:['data:image/png;base64,'+source.bytes.toString('base64')],aspectRatio:'1024x1024'
  })));
  await change({type:'rename',axis:'route',id:targets[0].target.routeId,name:'Alpha 2'});
  const [firstTask,secondTask] = fixture.outcomes.keys();
  fixture.outcomes.set(firstTask,'succeeded');fixture.outcomes.set(secondTask,'failed');
  await results(1);
  await expect.poll(()=>rows('image_attempts').find(row=>row.taskId===secondTask)?.remote).toBe('failed');
  const failed = rows('image_attempts').find(row=>row.taskId===secondTask)!;
  const state = {...initialMatrixView,dimension:'cmf' as const,displays:{...initialMatrixView.displays,
    cmf:{...initialMatrixView.displays.cmf,transpose:true,viewport:{x:60,y:24,zoom:.8}}}};
  await projects.request({type:'saveMatrixView',projectId,viewState:state});
  const path = p().info.path;
  await images.pause(p());
  await projects.request({type:'close',projectId});
  expect(await projects.request({type:'open',path})).toMatchObject({ok:true});
  images.resume(p());
  expect((await read()).matrixView).toEqual(state);
  expect(fixture.posts).toHaveLength(2);
  await change({type:'remove',axis:'route',id:targets[1].target.routeId});
  fixture.setNext('succeeded');
  await request({type:'regenerate',projectId,attemptId:String(failed.id)});
  await results(2);
  expect(fixture.posts).toHaveLength(3);
  expect(fixture.posts[2].images).toEqual(fixture.posts[1].images);
  expect(await fill(targets.slice(0,2))).toMatchObject({kind:'matrixSubmitted',entries:targets.slice(0,2).map(item=>({operationId:item.operationId,error:null}))});
  expect(fixture.posts).toHaveLength(3);
  const placed = p().workspace.canvas(), generated = placed.nodes.filter(node=>node.content.text.includes('保持外壳比例'));
  expect(generated).toHaveLength(2);
  const current = (await read()).matrix!;
  expect(current.config.axes.route).toEqual([{id:targets[0].target.routeId,name:'Alpha 2'}]);
  const members = matrixMembership(current.config,current.images,'role');
  const saved = members.cells.get(matrixKey(targets[0].target))![0];
  expect(saved.attributes).toEqual({route:'Alpha 2',role:'背面'});
  expect(generated.find(node=>node.objectId===saved.objectId)?.inputs[0].revisionId).toBe(alpha.reference.revisionId);
  expect(members.unassigned.find(image=>generated.some(node=>node.objectId===image.objectId))?.attributes).toEqual({role:'背面'});
  await request({type:'direct',projectId,operationId:randomUUID(),prompt:'木材新版',parameters:params,
    sourceTarget:{objectId:alpha.reference.objectId,revisionId:alpha.reference.revisionId},classification:{cmf:'冷金属',round:'V2'}});
  await results(3);
  expect(p().workspace.canvas().contents.find(item=>item.title==='木材新版')?.attributes)
    .toEqual({route:'Alpha 2',cmf:'冷金属',round:'V2'});

  const backup = new ProjectBackupService(projects,assets,(path,expectedId)=>projects.request({type:'open',path,expectedId}));
  const appData = join(root,'host');
  const snapshot = await backup.request({type:'backup',projectId,includesChat:true,destination:join(root,'matrix.zip'),appData});
  if (snapshot.status!=='complete') throw new Error(JSON.stringify(snapshot));
  const copy = await backup.request({type:'copy',projectId,includesChat:false,parent:root,name:'Matrix copy',appData});
  const restored = await backup.request({type:'restore',source:snapshot.path,parent:root,name:'Matrix restored',appData});
  for (const result of [copy,restored]) {
    if (result.status!=='complete') throw new Error(JSON.stringify(result));
    const id = result.project!.id;
    expect((await read(id)).matrixView).toEqual(state);
    expect((await read(id)).matrix?.images.find(image=>image.objectId===saved.objectId)?.attributes).toEqual(saved.attributes);
    images.resume(projects.context(id));
    expect(await request({type:'list',projectId:id})).toMatchObject({kind:'images',cards:expect.arrayContaining([
      expect.objectContaining({archived:true,plan:expect.objectContaining({matrix:targets[0].target})})
    ])});
    expect(await images.request({type:'regenerate',projectId:id,attemptId:String(failed.id)})).toMatchObject({kind:'imageError',message:'原项目的图像任务为只读历史。'});
  }
  expect(fixture.posts).toHaveLength(4);
});
it('V01 migrates v5 in place and rejects injected IPC fields', async () => {
  const path = p().info.path;
  await projects.request({ type: 'close', projectId });
  const file = join(path, '.morpho', 'project.sqlite');
  await unlink(file);
  const old = new DatabaseSync(file);
  old.exec(initialSchema + projectMigrations.filter(migration => migration.version <= 5).map(migration => migration.sql).join(''));
  old.prepare('INSERT INTO project VALUES (?,?)').run(projectId, 'Studio');
  old.exec(`PRAGMA application_id=${applicationId}; PRAGMA user_version=5`);
  old.close();
  expect(await projects.request({ type: 'open', path, expectedId: projectId })).toMatchObject({
    ok: true,
    value: { project: { schemaVersion: 18 } }
  });
  expect(rows('image_operations')).toEqual([]);
  expect(
    ImageRequest.safeParse({ type: 'approve', projectId, operationId: randomUUID(), parameters: params, key: 'no' })
      .success
  ).toBe(false);
});

it('PM-18 migrates Schema 12 without rewriting ordinary generation plans', async () => {
  const path = p().info.path;
  await projects.request({ type: 'close', projectId });
  const file = join(path, '.morpho', 'project.sqlite');
  await unlink(file);
  const old = new DatabaseSync(file);
  old.exec(initialSchema + projectMigrations.filter(migration => migration.version <= 12).map(migration => migration.sql).join(''));
  old.prepare('INSERT INTO project VALUES (?,?)').run(projectId, 'Studio');
  const oldPlan = { prompt: '历史生成', refs: [], review: false, parameters: params };
  // A v12 plan predates editing assets and uses the original six-column references.
  old.prepare("INSERT INTO image_operations(id,projectId,status,plan) VALUES(?,?,'cancelled',?)")
    .run(randomUUID(), projectId, JSON.stringify(oldPlan));
  old.exec('PRAGMA application_id=' + applicationId + '; PRAGMA user_version=12');
  old.close();
  expect(await projects.request({ type: 'open', path })).toMatchObject({ ok: true, value: { project: { schemaVersion: 18 } } });
  expect(await request({ type: 'list', projectId })).toMatchObject({ kind: 'images', cards: [{ plan: oldPlan }] });
  expect(rows('image_edit_assets')).toEqual([]);
  expect(rows('image_draft_materials')).toEqual([]);
});

it('P19-01 migrates Schema 13 result, source, pending slot and placement identities without submitting',async()=>{
  const path=p().info.path, file=join(path,'.morpho','project.sqlite');
  await projects.request({type:'close',projectId});
  await unlink(file);
  const old=new DatabaseSync(file);
  old.exec('BEGIN');
  old.exec(initialSchema+projectMigrations.filter(m=>m.version<=13).map(m=>m.sql).join(''));
  old.prepare('INSERT INTO project VALUES(?,?)').run(projectId,'Studio');
  const [sessionId,runId,one,many,edit]=Array.from({length:5},()=>randomUUID());
  old.prepare("INSERT INTO sessions(id,projectId,name,selected,updated) VALUES(?,?,'原会话',1,12)").run(sessionId,projectId);
  old.prepare("INSERT INTO runs(id,sessionId,started,status) VALUES(?,?,12,'completed')").run(runId,sessionId);
  const sha=createHash('sha256').update(fixture.bytes).digest('hex');
  const geometry={x:72,y:80,width:96,height:64,order:1};
  const seed=async (op:string,position:number,state:'pending'|'placed'|'removed'|'unplaced')=>{
    const [slot,attempt,assetId,objectId,revisionId,instanceId]=Array.from({length:6},()=>randomUUID());
    old.prepare('INSERT INTO image_slots(id,operationId,position) VALUES(?,?,?)').run(slot,op,position);
    old.prepare('INSERT INTO image_attempts(id,slotId,identity,taskId,remote,assetId,objectId,revisionId,instanceId) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(attempt,slot,'legacy','original-task-'+attempt,state==='pending'?'submitted':'succeeded',assetId,objectId,revisionId,instanceId);
    if(state==='pending')return {objectId,revisionId,assetId,instanceId,attempt};
    const name=assetId+'.png';
    await writeFile(join(path,'generated',name),fixture.bytes);
    old.prepare("INSERT INTO assets VALUES (?,?,'morpho_output','image/png',?,?)").run(assetId,'generated/'+name,fixture.bytes.length,sha);
    old.prepare('INSERT INTO revisions VALUES (?,?,?)').run(revisionId,objectId,JSON.stringify({version:1,title:name,text:''}));
    old.prepare("INSERT INTO revision_assets VALUES (?,?,'original')").run(revisionId,assetId);
    old.prepare("INSERT INTO objects(id,kind,head_revision_id,row_version,active) VALUES (?,'image',?,1,1)").run(objectId,revisionId);
    old.prepare('INSERT INTO image_results VALUES (?,0,?,?,?)').run(attempt,assetId,objectId,revisionId);
    if(state==='placed'||state==='removed')old.prepare('INSERT INTO instances(id,object_id,geometry,row_version,removed) VALUES(?,?,?,1,?)')
      .run(instanceId,objectId,JSON.stringify(geometry),Number(state==='removed'));
    return {objectId,revisionId,assetId,instanceId,attempt};
  };
  const save=(id:string,plan:Parameters<typeof insertPlan>[3],fromSession=false)=>{
    insertPlan(old,id,projectId,plan,fromSession?sessionId:null,fromSession?runId:null);
    old.prepare("UPDATE image_operations SET status='approved',approved=plan,authorizedAt=20 WHERE id=?").run(id);
  };
  const small={prompt:'主画布旧图',refs:[],review:false,parameters:params};
  save(one,small);
  const source=await seed(one,0,'placed');
  const refs=[{...source,purpose:'主体',title:'旧参考'}].map(({objectId,revisionId,assetId,purpose,title})=>({objectId,revisionId,assetId,purpose,title}));
  const large={...small,prompt:'三张历史候选',refs,sourceInstanceId:source.instanceId,parameters:{...params,count:3}};
  save(many,large,true);
  const removed=await seed(many,0,'removed'), untouched=await seed(many,1,'unplaced'), pending=await seed(many,2,'pending');
  const editPlan={...large,prompt:'旧编辑器',parameters:{...params,count:2},editor:{
    source:{objectId:source.objectId,revisionId:source.revisionId,instanceId:source.instanceId},
    rootAssetId:source.assetId,cleanAssetId:source.assetId,partial:false,transform:identityTransform,userPrompt:'改图'
  }};
  save(edit,editPlan);
  const editPlaced=await seed(edit,0,'placed');
  const editUnplaced=await seed(edit,1,'unplaced');
  const previous=old.prepare('SELECT * FROM image_operations ORDER BY rowid').all();
  old.exec(`PRAGMA application_id=${applicationId}; PRAGMA user_version=13; COMMIT`);
  old.close();
  expect(await projects.request({type:'open',path})).toMatchObject({ok:true,value:{project:{schemaVersion:18}}});
  expect(rows('image_operations')).toEqual(previous.map(row => ({ ...row, archived:0 })));
  expect(p().db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(rows('exploration_batches').map(b=>b.id)).toEqual([many,edit]);
  const canvas=()=>p().workspace.canvas();
  expect(canvas().exploration).toEqual(expect.arrayContaining([
    expect.objectContaining({id:many,sessionId,runId,sources:[source.revisionId],anchor:{kind:'instance',id:source.instanceId},
      sourceAvailable:false,items:[
        expect.objectContaining({objectId:removed.objectId,attemptId:removed.attempt,originalRevisionId:removed.revisionId,promotedAt:expect.any(Number)}),
        expect.objectContaining({objectId:untouched.objectId,promotedAt:null})]}),
    expect.objectContaining({id:edit,items:[
      expect.objectContaining({objectId:editPlaced.objectId,promotedAt:expect.any(Number)}),
      expect.objectContaining({objectId:editUnplaced.objectId,promotedAt:null})]})]));
  expect(rows('image_attempts').find(a=>a.id===pending.attempt)).toMatchObject({remote:'submitted',taskId:'original-task-'+pending.attempt});
  const place=()=>projects.request({type:'explore',projectId,batchId:many,command:{action:'place',items:[{objectId:untouched.objectId,rowVersion:1}],at:{x:480,y:280}}});
  expect((await place()).ok).toBe(true);
  expect((await place()).ok).toBe(true);
  const promoted=()=>canvas().exploration!.find(b=>b.id===many)!.items[1].promotedAt;
  const first=promoted();
  expect(first).toBeGreaterThan(0);
  expect(canvas().nodes.filter(n=>n.objectId===untouched.objectId)).toHaveLength(1);
  await projects.request({type:'command',projectId,command:{type:'undo'}});
  expect(canvas().nodes.some(n=>n.objectId===untouched.objectId)).toBe(false);
  expect(promoted()).toBe(first);
  await projects.request({type:'command',projectId,command:{type:'redo'}});
  expect(canvas().nodes.some(n=>n.objectId===untouched.objectId)).toBe(true);
  const copy=randomUUID();
  p().workspace.execute({type:'batch',actions:[
    {type:'copy',sourceRevisionId:untouched.revisionId,objectId:copy,revisionId:randomUUID()},
    {type:'place',objectId:copy,instanceId:randomUUID(),geometry:{...geometry,x:950}}
  ]});
  expect(canvas().nodes.some(n=>n.objectId===copy)).toBe(true);
  await projects.request({type:'close',projectId});
  await projects.request({type:'open',path});
  expect(promoted()).toBe(first);
  expect(p().db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(fixture.posts).toHaveLength(0);
});

it('P19-03 approves the final count, retains running slots and saves each result once',async()=>{
  const [sessionId,runId,proposal]=Array.from({length:3},()=>randomUUID());
  const db=p().db;
  db.prepare("INSERT INTO sessions(id,projectId,name,selected,updated) VALUES(?,?,'会话',0,10)").run(sessionId,projectId);
  db.prepare("INSERT INTO runs(id,sessionId,started,status) VALUES(?,?,10,'awaiting_approval')").run(runId,sessionId);
  const plan={prompt:'待确认',review:false,refs:[],parameters:params};
  insertPlan(db,proposal,projectId,plan,sessionId,runId);
  db.prepare('INSERT INTO session_entries VALUES (?,1,?,?)').run(sessionId,runId,JSON.stringify({
    message:{role:'toolResult',toolName:'propose_image',isError:false,details:{operationId:proposal}}
  }));
  fixture.setNext('running');
  await request({type:'approve',projectId,operationId:proposal,parameters:{...params,count:3}});
  await expect.poll(()=>fixture.outcomes.size).toBe(3);
  const [ready,...pending]=[...fixture.outcomes.keys()];
  fixture.outcomes.set(ready,'succeeded');
  await results(1);
  const batch=()=>p().workspace.canvas().exploration!.find(b=>b.id===proposal)!;
  expect(batch()).toMatchObject({sourceAvailable:true,items:[{promotedAt:null}]});
  expect(p().workspace.canvas().nodes).toHaveLength(0);
  expect(await projects.request({type:'explore',projectId,batchId:proposal,command:{action:'retain',at:{x:550,y:120}}})).toMatchObject({ok:true});
  const path=p().info.path;
  await images.pause(p());
  await projects.request({type:'close',projectId});
  await projects.request({type:'open',path});
  images.resume(p());
  for (const task of pending) fixture.outcomes.set(task,'succeeded');
  await results(3);
  await Promise.all(rows('image_attempts').map(a=>recover(String(a.id))));
  expect(batch().items.every(i=>i.promotedAt!==null)).toBe(true);
  expect(p().workspace.canvas().nodes).toHaveLength(3);
  expect(rows('exploration_items')).toHaveLength(3);
  expect(fixture.posts).toHaveLength(3);
  fixture.setNext('succeeded');
  const id=randomUUID();
  await request({type:'direct',projectId,operationId:id,prompt:'明确主画布',destination:'canvas',parameters:{...params,count:3}});
  await results(6);
  expect(rows('exploration_batches')).toHaveLength(1);
  expect(p().workspace.canvas().nodes).toHaveLength(6);
  expect(fixture.posts).toHaveLength(6);
});

it('PM-18 edits real fixed and current revisions, preserves bytes and undoes independent placement', async () => {
  const sourcePath = join(root, 'source.png');
  await writeFile(sourcePath, fixture.bytes);
  const imported = await assets.publish(projectId, sourcePath, 'source.png', 'sources');
  const objectId = randomUUID(), revisionId = randomUUID(), instanceId = randomUUID();
  p().workspace.execute({ type: 'batch', actions: [
    { type: 'create', kind: 'image', objectId, revisionId, content: { version: 1, title: '源图', text: '' },
      assets: [{ assetId: imported.asset.id, role: 'original' }], inputs: [], files: [{ fileId: imported.file!.id, role: 'original' }] },
    { type: 'place', objectId, instanceId, fixedRevisionId: revisionId, geometry: { x: 12, y: 32, width: 192, height: 128, order: 0 } }
  ] });
  const saved = await assets.request({ type: 'persist', projectId, source: { kind: 'asset', id: imported.asset.id }, reason: 'history' });
  expect(saved.ok).toBe(true);
  const open = async (target: { objectId: string; revisionId: string; instanceId?: string }) => {
    const result = await request({ type: 'editOpen', projectId, target });
    if (result.kind !== 'editor') throw new Error('expected editor');
    return result.editor;
  };
  const fixed = await open({ objectId, revisionId, instanceId });
  const live = await open({ objectId, revisionId });
  const path = join(p().info.path, imported.asset.path);
  const fresh = await sharp(fixture.bytes).negate().png().toBuffer();
  await writeFile(path, fresh);
  const edit = { type: 'editApply' as const, projectId, transform: { crop: { x: 8, y: 10, width: 43, height: 30 }, turn: 1, mirror: true },
    strokes: [], selectedNotes: [], notes: [{ id: randomUUID(), at: { x: 12, y: 13 }, text: '旋钮', number: 1 }] };
  expect(await images.request({ ...edit, editorId: live.id })).toMatchObject({ kind: 'imageError', message: expect.stringContaining('新版') });
  const response = await request({ ...edit, editorId: fixed.id });
  if (response.kind !== 'editApplied' || !response.target) throw new Error('missing new fixed placement target');
  const edited = p().workspace.canvas().nodes.find(item => item.instanceId === instanceId)!;
  expect(edited).toMatchObject({ objectId: response.target.objectId, fixedRevisionId: null, primaryFile: null,
    primaryAsset: { width: 30, height: 43 }, content: { imageEdit: { notes: edit.notes } } });
  expect(edited.objectId).not.toBe(objectId);
  expect(p().workspace.object(objectId).headRevisionId).toBe(revisionId);
  expect(await readFile(path)).toEqual(fresh);
  const reopened = await open(response.target);
  expect(reopened).toMatchObject({ root: { width: 96, height: 64 }, transform: edit.transform, notes: edit.notes });
  const extract = await request({ ...edit, type: 'editExtract', editorId: reopened.id,
    strokes: [{ kind: 'lasso', points: [{ x: 9, y: 11 }, { x: 21, y: 11 }, { x: 15, y: 20 }] }] });
  if (extract.kind !== 'editApplied' || !extract.target) throw new Error('missing extracted image');
  expect(p().workspace.revision(extract.target.revisionId)).toMatchObject({ content: { imageEdit: { extracted: { x: 9, y: 11 } } },
    inputs: [{ revisionId: response.target.revisionId, intent: 'cropped_from' }] });
  p().workspace.execute({ type: 'undo' });
  expect(p().workspace.canvas().nodes).toHaveLength(1);
  p().workspace.execute({ type: 'undo' });
  expect(p().workspace.instance(instanceId)).toMatchObject({ objectId, fixedRevisionId: revisionId });
  p().workspace.execute({ type: 'redo' });
  expect(p().workspace.instance(instanceId).objectId).toBe(edited.objectId);
  expect(fixture.posts).toHaveLength(0);
});

it('PM-18 keeps the original JPEG bytes readable by the old fixed revision after editing', async () => {
  const local = join(root, 'original.jpg');
  const jpeg = await sharp({ create: { width: 33, height: 21, channels: 3, background: '#376885' } })
    .jpeg().withMetadata({ orientation: 6 }).toBuffer();
  await writeFile(local, jpeg);
  const imported = await assets.publish(projectId, local, 'original.jpg', 'sources');
  const objectId = randomUUID(), revisionId = randomUUID();
  p().workspace.execute({ type: 'batch', actions: [
    { type: 'create', kind: 'image', objectId, revisionId, content: { version: 1, title: '源 JPEG', text: '' },
      assets: [{ assetId: imported.asset.id, role: 'original' }], inputs: [],
      files: [{ fileId: imported.file!.id, role: 'original' }] }
  ] });
  const opened = await request({ type: 'editOpen', projectId, target: { objectId, revisionId } });
  if (opened.kind !== 'editor') throw new Error('missing editable JPEG');
  expect(opened.editor.root).toEqual({ width: 21, height: 33 });
  expect(rows('assets').filter(asset => asset.ownership === 'snapshot')).toHaveLength(0);
  const edit = await request({ type: 'editApply', projectId, editorId: opened.editor.id,
    transform: { crop: { x: 2, y: 6, width: 13, height: 22 }, turn: 1, mirror: false },
    strokes: [], notes: [], selectedNotes: []
  });
  if (edit.kind !== 'editApplied' || !edit.target) throw new Error('missing edited JPEG revision');
  const saved = p().workspace.revision(edit.target.revisionId);
  const raw = saved.assets.find(ref => ref.role === 'edit-original')!;
  const normalized = saved.assets.find(ref => ref.role === 'edit-root')!;
  expect(raw.assetId).not.toBe(normalized.assetId);
  const readAsset = async (id: string) => readFile((await assets.source(projectId, { kind: 'asset', id })).path);
  expect(await readAsset(raw.assetId)).toEqual(jpeg);
  expect(await sharp(await readAsset(normalized.assetId)).metadata()).toMatchObject({ format: 'png', width: 21, height: 33 });
  await request({ type: 'editRelease', projectId, editorId: opened.editor.id });
  const directory = p().info.path;
  const modified = await sharp(jpeg).negate().jpeg().toBuffer();
  await writeFile(join(directory, imported.asset.path), modified);
  expect(await projects.request({ type: 'close', projectId })).toMatchObject({ ok: true });
  expect(await projects.request({ type: 'open', path: directory })).toMatchObject({ ok: true });
  const history = p().workspace.revision(revisionId);
  const ordinary = p().workspace.revisionMediaSource(history, false)!;
  const fixed = p().workspace.revisionMediaSource(history, true)!;
  expect(ordinary).toEqual({ kind: 'file', id: imported.file!.id });
  expect(fixed).toEqual({ kind: 'asset', id: imported.asset.id });
  expect(await readFile((await assets.source(projectId, ordinary)).path)).toEqual(modified);
  const original = await readFile((await assets.source(projectId, fixed)).path);
  expect(original).toEqual(jpeg);
  expect((await sharp(original).metadata()).orientation).toBe(6);
  const exports = new ExportService(projects, assets);
  const exportFile = (item: ExportSelection, name: string) =>
    exports.request({ type: 'write', projectId, format: 'file', destination: join(root, name), selection: { kind: 'selection', items: [item] } });
  const assetsBeforeExport = rows('assets');
  expect(await exportFile({ kind: 'object', objectId, revisionId }, 'historical.jpg')).toMatchObject({ status: 'complete' });
  expect(await exportFile({ kind: 'file', fileId: imported.file!.id }, 'ordinary.jpg')).toMatchObject({ status: 'complete' });
  expect(await exportFile({ kind: 'object', ...edit.target }, 'edited.png')).toMatchObject({ status: 'complete' });
  expect(await readFile(join(root, 'historical.jpg'))).toEqual(jpeg);
  expect(await readFile(join(root, 'ordinary.jpg'))).toEqual(modified);
  const effective = await readFile(join(root, 'edited.png'));
  expect(effective).toEqual(await readAsset(saved.assets.find(ref => ref.role === 'entry')!.assetId));
  expect(await sharp(effective).metadata()).toMatchObject({ format: 'png', width: 22, height: 13 });
  expect(await request({ type: 'editOpen', projectId, target: edit.target })).toMatchObject({ kind: 'editor', editor: {
    root: { width: 21, height: 33 }, transform: { crop: { x: 2, y: 6, width: 13, height: 22 }, turn: 1, mirror: false }
  } });

  const sharedRevisionId = randomUUID(), liveId = randomUUID(), fixedId = randomUUID();
  const geometry = { x: 0, y: 0, width: 100, height: 100, order: 0 };
  p().workspace.execute({ type: 'batch', actions: [
    { type: 'edit', objectId, revisionId: sharedRevisionId, expectedRowVersion: p().workspace.object(objectId).rowVersion,
      content: history.content, assets: history.assets, files: history.files, inputs: history.inputs },
    { type: 'place', objectId, instanceId: liveId, geometry },
    { type: 'place', objectId, instanceId: fixedId, fixedRevisionId: sharedRevisionId, geometry: { ...geometry, x: 120, order: 1 } }
  ] });
  const livePlacement = { kind: 'object', objectId, revisionId: sharedRevisionId, instanceId: liveId } as const;
  const fixedPlacement = { ...livePlacement, instanceId: fixedId };
  const projected = await projects.request({ type: 'evolution', projectId });
  if (!projected.ok) throw new Error(projected.error.message);
  const evolution = projected.value.evolution!;
  expect(evolution.nodes.filter(node => node.id === sharedRevisionId)).toMatchObject([
    { fixed: false, source: ordinary, available: true, fixedMedia: { source: fixed, available: true } }
  ]);
  expect(evolution.placements[objectId]).toMatchObject([
    { id: liveId, revisionId: sharedRevisionId, fixed: false }, { id: fixedId, revisionId: sharedRevisionId, fixed: true }
  ]);
  const exportBatch = (...items: ExportSelection[]) => exports.request({ type: 'write', projectId, format: 'directory',
    destination: root, selection: { kind: 'selection', items } });
  const mixed = await exportBatch(livePlacement, fixedPlacement);
  if (mixed.status !== 'complete') throw new Error(JSON.stringify(mixed));
  expect((await readdir(mixed.path)).sort()).toEqual(['源 JPEG (2).jpg', '源 JPEG.jpg']);
  expect(await readFile(join(mixed.path, '源 JPEG.jpg'))).toEqual(modified);
  expect(await readFile(join(mixed.path, '源 JPEG (2).jpg'))).toEqual(jpeg);

  await unlink((await assets.source(projectId, fixed)).path);
  const partial = await exportBatch(fixedPlacement, livePlacement);
  expect(partial).toMatchObject({ status: 'partial', missing: [expect.stringContaining('fixed version')] });
  if (partial.status !== 'partial') throw new Error(JSON.stringify(partial));
  expect((await readdir(partial.path)).sort()).toEqual(['导出说明.md', '源 JPEG.jpg']);
  expect(await readFile(join(partial.path, '源 JPEG.jpg'))).toEqual(modified);

  await writeFile(join(directory, imported.asset.path), jpeg);
  const same = await exportBatch(livePlacement, fixedPlacement, { kind: 'object', objectId, revisionId },
    { kind: 'file', fileId: imported.file!.id });
  if (same.status !== 'complete') throw new Error(JSON.stringify(same));
  expect((await readdir(same.path)).sort()).toEqual(['源 JPEG (2).jpg', '源 JPEG.jpg']);
  for (const name of await readdir(same.path)) expect(await readFile(join(same.path, name))).toEqual(jpeg);
  expect(rows('assets')).toEqual(assetsBeforeExport);
  expect(await request({ type: 'list', projectId })).toMatchObject({ kind: 'images', cards: [] });
  expect(fixture.posts).toHaveLength(0);
}, 12_000);

it('P21-01 publishes three approved delivery images directly on canvas and keeps ordinary generation separate', async () => {
  const operationId = randomUUID();
  await request({ type: 'direct', projectId, operationId, output: 'deliverable', prompt: '产品展板',
    parameters: { ...params, count: 3 } });
  await results(3);
  expect(p().workspace.canvas().nodes).toHaveLength(3);
  expect(p().workspace.canvas().exploration).toEqual([]);
  expect(new Set(rows('assets').map(asset => asset.path)).size).toBe(3);
  for (const a of rows('image_attempts')) {
    expect(a.stem).toMatch(/^deliverables\/产品展板-[a-f0-9]{12}$/);
    expect(rows('assets').find(asset => asset.id === a.assetId)?.path).toBe(a.stem + '.png');
  }
  for (const row of rows('assets')) {
    expect(row.ownership).toBe('morpho_output');
    expect(await readFile(join(p().info.path, String(row.path)))).toEqual(fixture.bytes);
    expect(rows('project_files').some(file => file.assetId === row.id)).toBe(true);
  }
  await direct();
  await results(4);
  expect(rows('assets').at(-1)?.path).toMatch(/^generated\//);
  await direct(3);
  await results(7);
  const exports = new ExportService(projects, assets);
  const choices = await exports.request({ type: 'choices', projectId });
  expect(choices).toMatchObject({ status: 'choices', choices: { sources: [] } });
  if (choices.status !== 'choices') throw Error(JSON.stringify(choices));
  expect(choices.choices.images.filter(image => image.candidate)).toHaveLength(3);
  for (const range of ['visible', 'all'] as const) {
    const share = await exports.request({ type: 'write', projectId, format: 'directory', destination: root,
      selection: { kind: 'share', scope: { outputs: true, topics: false, images: range, sources: 'none', memory: false, conversations: false } } });
    if (share.status !== 'complete') throw Error(JSON.stringify(share));
    expect(await readdir(join(share.path, '成品'))).toHaveLength(3);
    expect(await readdir(join(share.path, '高清图'))).toHaveLength(range === 'all' ? 4 : 1);
  }
  expect(fixture.posts).toHaveLength(7);
});

it('P24-04 sends and edits the explicitly selected revision without a placement or head rollback',async()=>{
  const sourcePath=join(root,'old.jpg'), currentPath=join(root,'current.png'), docPath=join(root,'brief.md');
  const jpeg=await sharp({create:{width:64,height:38,channels:3,background:'red'}}).jpeg().toBuffer();
  await writeFile(sourcePath,jpeg);
  await writeFile(currentPath,await sharp({create:{width:29,height:48,channels:3,background:'blue'}}).png().toBuffer());
  await writeFile(docPath,'# Historical brief\n\nRed prototype.');
  const old=(await assets.publish(projectId,sourcePath,'old.jpg','.morpho/snapshots')).asset;
  const newer=(await assets.publish(projectId,currentPath,'current.png','.morpho/snapshots')).asset;
  const doc=(await assets.publish(projectId,docPath,'brief.md','.morpho/snapshots')).asset;
  const objectId=randomUUID(), revisionId=randomUUID(), head=randomUUID(), docId=randomUUID(), docRev=randomUUID();
  const {workspace}=p();
  const content={version:1 as const,title:'Historical JPEG',text:''};
  workspace.execute({type:'batch',actions:[
    {type:'create',kind:'image',objectId,revisionId,content,assets:[{assetId:old.id,role:'entry'}],inputs:[],
      attributes:{route:'轻便',round:'V1',starred:true}},
    {type:'create',kind:'document',objectId:docId,revisionId:docRev,content,assets:[{assetId:doc.id,role:'entry'}],inputs:[]}
  ]});
  const target={objectId,revisionId,historical:true as const};
  const opened=await request({type:'editOpen',projectId,target});
  if(opened.kind!=='editor')throw new Error('Missing historical editor');
  workspace.execute({type:'batch',actions:[
    {type:'edit',objectId,revisionId:head,expectedRowVersion:1,
      content:{...content,title:'青蓝现版'},assets:[{assetId:newer.id,role:'entry'}],inputs:[{revisionId,purpose:PREVIOUS_REVISION_PURPOSE,intent:'derived_from'}]},
    {type:'edit',objectId:docId,revisionId:randomUUID(),expectedRowVersion:1,
      content:{...content,title:'Current document'},assets:[],inputs:[{revisionId:docRev,purpose:PREVIOUS_REVISION_PURPOSE,intent:'derived_from'}]}
  ]});
  const ref={...target,key:'historical',title:'Historical JPEG',kind:'image' as const,isFixedRevision:true,assetId:old.id};
  const guard=()=>{};
  const frozen=await freezeInputs(p(),assets,[ref,{key:'doc',kind:'document',title:'Historical brief',objectId:docId,
    revisionId:docRev,isFixedRevision:true,historical:true,assetId:doc.id}],true,guard);
  expect(frozen.inputs).toMatchObject([{fixed:true,revisionId,assetId:old.id,originalWidth:64,originalHeight:38},
    {fixed:true,revisionId:docRev,assetId:doc.id}]);
  await expect(freezeInputs(p(),assets,[{...ref,assetId:newer.id}],true,guard)).rejects.toThrow('引用已变化');
  await expect(freezeInputs(p(),assets,[{...ref,objectId:docId}],true,guard)).rejects.toThrow('固定修订');
  expect(await images.request({type:'editOpen',projectId,target:{objectId,revisionId}})).toMatchObject({kind:'imageError'});
  expect(opened.editor).toMatchObject({fixed:true,root:{width:64,height:38}});
  expect(workspace.canvas().nodes).toHaveLength(0);

  const edit={projectId,editorId:opened.editor.id,transform:{...identityTransform,turn:1 as const},notes:[],strokes:[],selectedNotes:[]};
  const applied=await request({...edit,type:'editApply',independent:false});
  if(applied.kind!=='editApplied'||!applied.target)throw new Error('Missing derived target');
  expect(applied.target.objectId).not.toBe(objectId);
  expect(applied.target.instanceId).toBeUndefined();
  const derived=workspace.revision(applied.target.revisionId);
  expect(derived.inputs).toMatchObject([{revisionId,purpose:'编辑来源'}]);
  const media=await assets.source(projectId,workspace.revisionMediaSource(derived,true)!);
  expect(await sharp(await readFile(media.path)).metadata()).toMatchObject({width:38,height:64});
  const region={...edit,transform:identityTransform,strokes:[{kind:'rectangle' as const,box:{x:9,y:8,width:20,height:12}}]};
  const extract=await request({...region,type:'editExtract'});
  if(extract.kind!=='editApplied'||!extract.target)throw new Error('Missing historical extraction');
  expect(workspace.revision(extract.target.revisionId).inputs).toMatchObject([{revisionId,intent:'cropped_from'}]);
  const extraction=await assets.source(projectId,workspace.revisionMediaSource(workspace.revision(extract.target.revisionId),true)!);
  expect(await sharp(await readFile(extraction.path)).metadata()).toMatchObject({width:20,height:12});
  const draft=await request({...region,type:'editAsk',extra:[],prompt:'说明旧版选区'});
  expect(draft).toMatchObject({kind:'editDraft',refs:[{objectId,revisionId,isFixedRevision:true}, {objectId,revisionId,isFixedRevision:true}]});
  const operationId=randomUUID();
  await request({type:'direct',projectId,sourceTarget:target,parameters:params,prompt:'继续旧版',operationId,destination:'canvas'});
  await results(1);
  const submitted=fixture.posts[0] as Record<string,unknown>;
  expect(JSON.stringify(submitted)).toContain(jpeg.toString('base64'));
  expect(workspace.revision(String(rows('image_results')[0].revisionId)).inputs).toMatchObject([{revisionId,purpose:'主体'}]);
  await request({...region,type:'editGenerate',extra:[],prompt:'旧版上调整外壳',parameters:params,
    classification:{role:'局部结构'},optimize:false,operationId:randomUUID()});
  await results(2);
  const generated=workspace.revision(String(rows('image_results')[1].revisionId)).inputs;
  expect(generated.map(edge=>edge.revisionId)).toEqual([revisionId,revisionId]);
  expect(workspace.object(String(rows('image_results')[1].objectId)).attributes).toEqual({route:'轻便',role:'局部结构'});
  expect(workspace.object(objectId).headRevisionId).toBe(head);
  await request({type:'editRelease',projectId,editorId:opened.editor.id});
  await unlink(join(p().info.path,old.path));
  await expect(freezeInputs(p(),assets,[ref],true,guard)).rejects.toThrow();
  expect(await images.request({type:'editOpen',projectId,target})).toMatchObject({kind:'imageError'});
},20_000);

it('PM-18 refuses blank generation from cropped-out notes and asks with only visible notes', async () => {
  await direct();
  await results(1);
  const source = p().workspace.canvas().nodes[0];
  const opened = await request({ type: 'editOpen', projectId, target: {
    objectId: source.objectId, revisionId: source.revisionId, instanceId: source.instanceId
  } });
  if (opened.kind !== 'editor') throw new Error('missing opened image');
  const outside = { id: randomUUID(), number: 1, at: { x: 50, y: 12 }, text: '裁剪范围外的文字' };
  const crossing = { id: randomUUID(), number: 2, at: { x: 5, y: 10 }, area: { x: 5, y: 10, width: 12, height: 7 }, text: '部分可见的批注' };
  const input = { projectId, editorId: opened.editor.id, prompt: '', extra: [], strokes: [],
    transform: { crop: { x: 10, y: 8, width: 40, height: 33 }, turn: 1, mirror: true },
    notes: [outside, crossing], selectedNotes: [outside.id]
  };
  await expect(images.request({ ...input, type: 'editGenerate', operationId: randomUUID(), parameters: params, optimize: false }))
    .resolves.toMatchObject({ kind: 'imageError', message: expect.stringContaining('裁剪范围内有文字') });
  expect(rows('image_operations')).toHaveLength(1);
  expect(fixture.posts).toHaveLength(1);
  const draft = await request({ ...input, selectedNotes: [outside.id, crossing.id], type: 'editAsk' });
  expect(draft).toMatchObject({ kind: 'editDraft', text: expect.stringContaining(crossing.text) });
  if (draft.kind !== 'editDraft') throw new Error('missing edit draft');
  expect(draft.text).not.toContain(outside.text);
  expect(fixture.posts).toHaveLength(1);
}, 12_000);

it('PM-18 sends only frozen guide/clean bytes, binds three outlets and locally preserves result pixels', async () => {
  const text = await responseFixture();
  try {
    const provider = config.change({ type: 'provider', provider: { name: 'Fixture text', protocol: 'openai-responses', baseUrl: text.baseUrl } }).providers.at(-1)!;
    const model = config.change({ type: 'model', model: { id: randomUUID(), name: 'Fixture vision', kind: 'reasoning',
      providerId: provider.id, modelId: 'fixture-vision', contextWindow: 32_000, maxOutputTokens: 2048, supportsVision: true,
      supportsToolResultImages: false, supportsReasoning: false, thinkingLevels: [], promptCacheMode: 'unknown' } }).models.at(-1)!;
    config.change({ type: 'defaults', defaults: { ...config.read().defaults, auxiliary: model.id, chat: model.id } });
    const note = { id: randomUUID(), number: 1, at: { x: 24, y: 21 }, text: '改成银色' };
    const omitted = { ...note, id: randomUUID(), number: 2, text: '无需发送的内容' };
    new MemoryService(projects).request({ type: 'save', projectId, expectedVersion: 0, content: '已确认：铝合金拉丝' });
    await direct();
    await results(1);
    const source = p().workspace.canvas().nodes[0];
    const target = { objectId: source.objectId, revisionId: source.revisionId, instanceId: source.instanceId };
    const open = await request({ type: 'editOpen', projectId, target });
    if (open.kind !== 'editor') throw new Error('expected editor');
    const strokes: MaskStroke[] = [{ kind: 'rectangle', box: { x: 13, y: 13, width: 27, height: 22 } },
      { kind: 'erase', radius: 3, points: [{ x: 26, y: 24 }] }];
    const input = { projectId, editorId: open.editor.id, transform: identityTransform, notes: [note, omitted],
      selectedNotes: [note.id], prompt: '保留造型', strokes, extra: [] };
    const draft = await request({ type: 'editAsk', ...input });
    if (draft.kind !== 'editDraft') throw new Error('expected draft');
    expect(draft.text).toContain(note.text);
    expect(draft.text).not.toContain(omitted.text);
    expect(draft.refs).toHaveLength(2);
    await expect(freezeInputs(p(), assets, draft.refs, false, () => {})).rejects.toThrow('视觉模型');
    const payload = await freezeInputs(p(), assets, draft.refs, true, () => {});
    const pixels = await imagePart(assets, projectId, payload.pixels[0]);
    expect(pixels.type).toBe('image');
    expect(fixture.posts).toHaveLength(1);
    const resultBytes = await sharp(fixture.bytes).negate().png().toBuffer();
    fixture.rotateDownload(resultBytes);
    const operationId = randomUUID();
    const edit = { type: 'editGenerate' as const, ...input, operationId, parameters: params, optimize: false as const };
    await Promise.all([request(edit), request(edit)]);
    await results(2);
    expect(text.requests).toHaveLength(0);
    expect(fixture.posts).toHaveLength(2);
    expect(fixture.posts[1]).toMatchObject({ aspectRatio: '1024x1024', replyType: 'async', prompt: expect.stringContaining(note.text),
      images: [expect.any(String), expect.any(String)] });
    expect(fixture.posts[1].prompt).not.toContain(omitted.text);
    const listed = await request({ type: 'list', projectId });
    if (listed.kind !== 'images') throw new Error('expected task list');
    const updated = listed.cards.find(card => card.id === operationId)!;
    const attemptId = updated.slots[0].attempts[0].id;
    expect(updated.plan.editor?.partial).toBe(true);
    const result=p().workspace.canvas().nodes.find(node=>node.objectId===updated.slots[0].attempts[0].objectId)!;
    expect(await projects.request({type:'details',projectId,objectId:result.objectId,revisionId:result.revisionId}))
      .toMatchObject({value:{details:{generation:{original:{assetId:updated.plan.editor!.rootAssetId,notes:[note],
        revisionId:open.editor.target.revisionId}}}}});
    expect(rows('image_edit_assets').map(row => row.role)).toEqual(['root', 'clean', 'mask', 'root-mask']);
    expect(p().workspace.canvas().nodes).toHaveLength(2);
    const blend = { type: 'editBlend' as const, projectId, attemptId, feather: 0 };
    expect(await images.request({ ...blend, action: 'apply', aligned: false })).toMatchObject({ kind: 'imageError' });
    await request({ ...blend, action: 'apply', aligned: true });
    const after = p().workspace.canvas().nodes.find(item => item.objectId === updated.slots[0].attempts[0].objectId)!;
    expect(after.inputs.filter(input=>input.purpose===PREVIOUS_REVISION_PURPOSE).map(input=>input.revisionId)).toEqual([result.revisionId]);
    const applied = await assets.source(projectId, { kind: 'asset', id: after.primaryAsset!.id });
    const raw = await sharp(applied.path).removeAlpha().raw().toBuffer();
    expect([...raw.subarray(0, 3)]).toEqual([89, 139, 170]);
    const inside = (15 * 96 + 17) * 3;
    expect([...raw.subarray(inside, inside + 3)]).toEqual([166, 116, 85]);
    await request({ ...blend, action: 'restore', aligned: false });
    expect(fixture.posts).toHaveLength(2);
    const optimized = { ...edit, operationId: randomUUID(), optimize: 'auxiliary' as const, parameters: { ...params, count: 2 } };
    await Promise.all([request(optimized), request(optimized)]);
    await results(4);
    expect(fixture.posts).toHaveLength(4);
    expect(p().workspace.canvas().nodes).toHaveLength(2);
    expect(text.requests).toHaveLength(1);
    expect(JSON.stringify(text.requests[0].body?.input)).toContain('铝合金拉丝');
    expect(text.requests[0].body?.input.flatMap(message => message.content ?? []).filter(part => part.type === 'input_image')).toHaveLength(2);
    expect(text.requests[0].body?.tools ?? []).toEqual([]);
    text.setMode('auth');
    expect(await images.request({ ...optimized, operationId: randomUUID() })).toMatchObject({ kind: 'imageError' });
    expect(fixture.posts).toHaveLength(4);
    text.setMode('hang');
    const cancelled = { ...optimized, operationId: randomUUID() };
    const pending = images.request(cancelled);
    await expect.poll(() => text.requests.length).toBe(3);
    await request({ type: 'editCancel', projectId, operationId: cancelled.operationId });
    expect(await pending).toMatchObject({ kind: 'imageError' });
    expect(fixture.posts).toHaveLength(4);
  } finally { await text.close(); }
}, 20_000);

it('PM-18 keeps one-image guidance and the original task when a mutable source changes during recovery', async () => {
  const sourcePath = join(root, 'local.png');
  await writeFile(sourcePath, fixture.bytes);
  const exported = await assets.publish(projectId, sourcePath, 'local.png', 'sources');
  const objectId = randomUUID(), revisionId = randomUUID(), instanceId = randomUUID();
  p().workspace.execute({ type: 'batch', actions: [
    { type: 'create', kind: 'image', objectId, revisionId, content: { version: 1, title: '活动文件', text: '' },
      assets: [{ assetId: exported.asset.id, role: 'original' }], inputs: [], files: [{ fileId: exported.file!.id, role: 'original' }] },
    { type: 'place', objectId, instanceId, geometry: { x: 200, y: 170, width: 120, height: 80, order: 0 } }
  ] });
  const profile = config.read().models.find(m => m.id === params.profileId);
  if (profile?.kind !== 'image') throw new Error('missing fixture image model');
  config.change({ type: 'model', model: { ...profile, maxReferences: 1 } });
  const opened = await request({ type: 'editOpen', projectId, target: { objectId, revisionId, instanceId } });
  if (opened.kind !== 'editor') throw new Error('expected editor');
  const edit = { type: 'editGenerate' as const, projectId, editorId: opened.editor.id, operationId: randomUUID(),
    transform: identityTransform, strokes: [{ kind: 'rectangle' as const, box: { x: 17, y: 19, width: 22, height: 15 } }],
    notes: [], selectedNotes: [], extra: [], prompt: '在选区修改材质', parameters: params, optimize: false as const };
  expect(await images.request({ ...edit, operationId: randomUUID(), extra: [{ fileId: exported.file!.id, purpose: '纹理' }] }))
    .toMatchObject({ kind: 'imageError', message: expect.stringContaining('上限') });
  expect(await images.request({ ...edit, operationId: randomUUID(), expand: { top: 0, bottom: 0, left: 1, right: 1 } }))
    .toMatchObject({ kind: 'imageError', message: expect.stringContaining('比例') });
  config.change({ type: 'model', model: { ...profile, edits: false, maxReferences: 0 } });
  expect(await images.request({ ...edit, operationId: randomUUID() })).toMatchObject({ kind: 'imageError' });
  expect(fixture.posts).toHaveLength(0);
  config.change({ type: 'model', model: { ...profile, maxReferences: 1 } });
  fixture.setNext('running');
  await request(edit);
  await expect.poll(() => fixture.queries.length).toBeGreaterThan(0);
  const submitted = rows('image_attempts')[0];
  const maskAsset = rows('image_edit_assets').find(item => item.role === 'mask')!.assetId;
  const plannedGuide = await assets.source(projectId, { kind: 'asset', id: String(rows('image_operation_refs')[0].assetId) });
  expect(fixture.posts[0].images).toEqual(['data:image/png;base64,' + (await readFile(plannedGuide.path)).toString('base64')]);
  await request({ type: 'editRelease', projectId, editorId: opened.editor.id });
  const path = p().info.path;
  await writeFile(join(path, exported.asset.path), await sharp(fixture.bytes).negate().png().toBuffer());
  await images.pause(p());
  expect(await projects.request({ type: 'close', projectId })).toMatchObject({ ok: true });
  expect(await projects.request({ type: 'open', path })).toMatchObject({ ok: true });
  fixture.outcomes.set(String(submitted.taskId), 'succeeded');
  wire();
  images.resume(p());
  await results(1);
  expect(fixture.posts).toHaveLength(1);
  expect(fixture.queries.every(id => id === submitted.taskId)).toBe(true);
  expect(rows('image_edit_assets').some(row => row.assetId === maskAsset)).toBe(true);
  expect(p().workspace.canvas().nodes).toHaveLength(2);
}, 15_000);
it('PM-16 guards a connection change with the original closed project ledger', async () => {
  const [provider] = config.read().providers;
  fixture.setNext('running');
  await direct();
  await expect.poll(() => fixture.queries.length).toBeGreaterThan(0);
  await images.pause(p());
  p().db.exec("UPDATE image_attempts SET remote='unknown'");
  const before = rows('image_attempts');
  const path = p().info.path;
  const request = { type: 'provider', provider: {
    id: provider.id, protocol: provider.protocol, name: provider.name, baseUrl: provider.baseUrl.replace('127.0.0.1', 'localhost')
  }, resetConnection: true } as const;
  expect(await models.request(request)).toMatchObject({ kind: 'error', code: 'unretrieved-images' });
  expect(await projects.request({ type: 'close', projectId })).toMatchObject({ ok: true });
  const warning = await models.request(request);
  expect(warning).toMatchObject({ kind: 'error', code: 'unretrieved-images', message: expect.stringContaining('「Studio」1 项（含提交状态未知）') });
  expect(JSON.stringify(warning)).not.toContain(provider.baseUrl);
  expect(config.read().providers[0]).toEqual(provider);

  const unrelated = config.change({ type: 'provider', provider: {
    protocol: 'grsai', name: 'Different provider', baseUrl: provider.baseUrl
  } }).providers[1];
  expect(await models.request({ type: 'deleteProvider', id: unrelated.id })).toMatchObject({ kind: 'config' });
  const moved = join(root, 'moved');
  await rename(path, moved);
  try {
    expect(await models.request(request)).toMatchObject({ kind: 'error', code: 'unretrieved-images', message: expect.stringContaining('无法核对') });
  } finally { await rename(moved, path); }

  const queries = fixture.queries.length;
  expect(await models.request({ ...request, confirmRecovery: true })).toMatchObject({ kind: 'config' });
  expect(config.read().providers[0].credentialRef).not.toBe(provider.credentialRef);
  await projects.request({ type: 'open', path });
  expect(rows('image_attempts')).toEqual(before);
  images.resume(p());
  await expect.poll(() => String(rows('image_attempts')[0].error ?? '')).toContain('原服务商');
  expect(fixture.queries).toHaveLength(queries);
  expect(fixture.posts).toHaveLength(1);
});
it('PM-10 checks the current recovery entry before every new submission and can still recover the original task', async () => {
  fixture.setNext('running');
  await direct();
  await expect.poll(() => fixture.queries.length).toBeGreaterThan(0);
  const original = rows('image_attempts')[0];
  const path = p().info.path, index = join(projects.dataDirectory, 'projects.json');
  const registered = JSON.parse(await readFile(index, 'utf8'));
  await images.pause(p());
  p().db.prepare("UPDATE image_attempts SET remote='unknown' WHERE id=?").run(original.id);
  expect(await projects.request({ type: 'close', projectId })).toMatchObject({ ok: true });
  await writeFile(index, '{broken index');
  expect(await projects.request({ type: 'open', path })).toMatchObject({ ok: true, value: { project: { id: projectId } } });
  wire();

  const operationId = randomUUID();
  const slotFor = (operationId: string) => rows('image_slots').find(s => s.operationId === operationId);
  await direct(1, operationId);
  await expect.poll(() => slotFor(operationId)?.error).toContain('无法读取项目目录');

  const sessionId = randomUUID(), runId = randomUUID(), proposal = randomUUID();
  const db = p().db;
  db.prepare("INSERT INTO sessions(id,projectId,name,selected,updated) VALUES(?,?,'Fixture',1,0)").run(sessionId, projectId);
  db.prepare("INSERT INTO runs(id,sessionId,started,status) VALUES(?,?,0,'awaiting_approval')").run(runId, sessionId);
  db.prepare('INSERT INTO session_entries VALUES(?,1,?,?)').run(sessionId, runId, JSON.stringify({
    message: { role: 'toolResult', toolName: 'propose_image', details: { operationId: proposal } }
  }));
  insertPlan(db, proposal, projectId, { prompt: 'Approved fixture', parameters: params, refs: [], review: false }, sessionId, runId);
  await request({ type: 'approve', projectId, operationId: proposal, parameters: params });
  await expect.poll(() => slotFor(proposal)?.error).toContain('无法读取项目目录');

  await writeFile(index, '[]');
  const slotId = String(slotFor(operationId)?.id);
  await request({ type: 'continue', projectId, slotId });
  await expect.poll(() => slotFor(operationId)?.error).toContain('项目尚未登记');

  await writeFile(index, JSON.stringify([{ ...registered[0], path: root }]));
  await request({ type: 'regenerate', projectId, attemptId: String(original.id) });
  await expect.poll(() => rows('image_slots')[0].error).toContain('登记路径与当前项目不一致');
  expect(rows('image_attempts')).toHaveLength(1);
  expect(fixture.posts).toHaveLength(1);

  await writeFile(index, '{broken index');
  fixture.outcomes.set(String(original.taskId), 'succeeded');
  await recover(String(original.id));
  await results(1);
  expect(fixture.queries.at(-1)).toBe(original.taskId);
  expect(fixture.posts).toHaveLength(1);

  await writeFile(index, '[]');
  expect(await projects.request({ type: 'open', path })).toMatchObject({ ok: true });
  fixture.setNext('succeeded');
  await request({ type: 'continue', projectId, slotId });
  await results(2);
  expect(fixture.posts).toHaveLength(2);
  expect(slotFor(operationId)?.error).toBeNull();
});
it('V02/V03/V05/V09 sends approved singles once, saves equal bytes independently, undo/redo and places candidates locally', async () => {
  const proxy = await httpProxy();
  try {
    config.change({ type: 'network', network: { mode: 'http', address: proxy.address } });
    const id = randomUUID();
    await Promise.all([direct(2, id), direct(2, id)]);
    await results(2);
    expect(fixture.posts).toHaveLength(2);
    expect(fixture.posts[0]).toMatchObject({
      model: 'gpt-image-2.6',
      aspectRatio: '1024x1024',
      replyType: 'async',
      images: []
    });
    expect(proxy.targets.length).toBeGreaterThan(0);
    expect(fixture.downloads).toEqual([undefined, undefined]);
    expect(rows('instances')).toHaveLength(2);
    expect(rows('assets')).toHaveLength(2);
    await projects.request({ type: 'command', projectId, command: { type: 'undo' } });
    await recover(String(rows('image_attempts')[1].id));
    expect(rows('instances').filter((i) => !i.removed)).toHaveLength(1);
    await projects.request({ type: 'command', projectId, command: { type: 'redo' } });
    const old = config.read().models[0];
    if (old.kind !== 'image') throw new Error();
    const banana = { ...old, id: randomUUID(), modelId: 'nano-banana-2.1', resolutions: ['2K'] };
    config.change({ type: 'model', model: banana });
    params = { profileId: banana.id, resolution: '2K', ratio: '16:9', count: 3 };
    await direct(3, randomUUID(), String(rows('instances')[0].id));
    await results(5);
    expect(fixture.posts[2]).toMatchObject({
      model: 'nano-banana-2.1',
      aspectRatio: '16:9',
      imageSize: '2K',
      images: ['data:image/png;base64,' + fixture.bytes.toString('base64')]
    });
    expect(rows('instances')).toHaveLength(2);
    expect(rows('revision_inputs')).toHaveLength(3);
    const a = String(rows('image_attempts')[2].id);
    await request({ type: 'place', attemptId: a, projectId });
    await request({ type: 'place', attemptId: a, projectId });
    expect(rows('instances')).toHaveLength(3);
    expect(fixture.posts).toHaveLength(5);
    const legacy = { ...old, id: randomUUID(), modelId: 'gpt-image-2', maxReferences: null };
    config.change({ type: 'model', model: legacy });
    params = { profileId: legacy.id, resolution: '1K', ratio: '16:9', count: 1 };
    await direct();
    await results(6);
    expect(fixture.posts[5]).toMatchObject({ model: 'gpt-image-2', aspectRatio: '1672x941', images: [] });
  } finally {
    await proxy.close();
  }
});
it('V04 intent failure sends nothing and response loss requires an explicit new attempt', async () => {
  p().db.exec("CREATE TRIGGER disk_full BEFORE INSERT ON image_attempts BEGIN SELECT RAISE(FAIL,'fixture'); END");
  await direct();
  await expect.poll(() => p().info.saveError).toBeTruthy();
  expect(fixture.posts).toHaveLength(0);
  p().db.exec('DROP TRIGGER disk_full');
  fixture.setNext('lost');
  await request({ type: 'continue', projectId, slotId: String(rows('image_slots')[0].id) });
  await expect.poll(() => rows('image_attempts')[0]?.remote).toBe('unknown');
  const id = String(rows('image_attempts')[0].id);
  expect(await request({type:'list',projectId})).toMatchObject({cards:[{slots:[{attempts:[{id,recovery:'noTask'}]}]}]});
  await expect(recover(id)).rejects.toThrow('没有任务 ID');
  expect(fixture.queries).toEqual([]);
  expect(fixture.posts).toHaveLength(1);
  fixture.setNext('succeeded');
  await request({ type: 'regenerate', projectId, attemptId: id });
  await results(1);
  expect(rows('image_attempts')).toHaveLength(2);
  expect(fixture.posts).toHaveLength(2);
  const path=p().info.path;
  await images.pause(p());
  await projects.request({type:'close',projectId});
  expect(await projects.request({type:'open',path})).toMatchObject({ok:true});
  images.resume(p());
  expect(rows('image_attempts')[0]).toMatchObject({id,remote:'unknown',taskId:null});
  expect(imageRecoveryPending(p().db,projectId)).toBe(true);
  expect(imageRecoveryPending(p().db,projectId,true)).toBe(false);
  expect(connectionRecovery(p().db,projectId,config.read().providers[0])).toEqual({count:1,uncertain:1});
  expect(await request({type:'list',projectId})).toMatchObject({cards:[{slots:[{attempts:[
    {id,recovery:'noTask',saved:false},{remote:'succeeded',saved:true}
  ]}]}]});
  const objectId=randomUUID();
  p().workspace.execute({type:'batch',actions:[{type:'create',objectId,revisionId:randomUUID(),kind:'topic',
    content:{version:1,title:'Unrelated',text:''},assets:[],inputs:[]}]});
  expect(await assets.request({type:'trashObject',projectId,objectId,expectedRowVersion:1})).toMatchObject({ok:true});
  await writeFile(join(path,'sources','note.md'),'unrelated');
  const note=(await assets.scan(projectId)).find(file=>file.name==='note.md')!;
  const trash=await assets.request({type:'trashFiles',projectId,targets:[{kind:'file',id:note.id}]});
  expect(trash).toMatchObject({ok:true,value:{outcomes:[{name:'sources/note.md'}]}});
  await expect(readFile(join(path,'sources','note.md'))).rejects.toMatchObject({code:'ENOENT'});
  expect(await assets.request({type:'purgeTrash',projectId,confirmed:true})).toMatchObject({ok:true});
  expect(rows('resource_trash').every(row=>row.purged)).toBe(true);
  expect(rows('image_attempts')[0]).toMatchObject({id,remote:'unknown',taskId:null});
  expect(rows('image_results')).toHaveLength(1);
  expect(fixture.posts).toHaveLength(2);
});

it('PM-11 reads real generation, memory and sources through repeated manual title revisions', async () => {
  const memory = new MemoryService(projects);
  const saved = memory.request({ type: 'save', projectId, expectedVersion: 0, content: '原始设计记忆' });
  if (!saved.ok || !saved.value.state?.revisionId) throw new Error('Missing fixture memory');
  const old = saved.value.state;
  const memoryRef = { memoryRevisionId: old.revisionId, memoryVersion: old.version, coverage: 'full' as const,
    deliveredChars: old.content.length, totalChars: old.content.length };
  await direct();
  await results(1);
  const source = p().workspace.canvas().nodes[0];
  const prompt = '按参考图片生成样图';
  await images.generate(p(), randomUUID(), { prompt, parameters: params, review: false, memory: memoryRef, refs: [{
    objectId: source.objectId, revisionId: source.revisionId, assetId: source.primaryAsset!.id,
    purpose: '主体', title: source.content.title
  }] });
  await results(2);
  const original = p().workspace.canvas().nodes.find(node => node.objectId !== source.objectId)!;
  expect(memory.request({ type: 'save', projectId, expectedVersion: old.version, content: '当前设计记忆' }).ok).toBe(true);
  let previous = original.revisionId;
  for (const [index, title] of ['改名一次', '改名两次'].entries()) {
    const revisionId = randomUUID();
    const committed = await projects.request({ type: 'command', projectId, command: { type: 'batch', actions: [{
      type: 'editText', objectId: original.objectId, expectedRowVersion: original.objectRowVersion + index, revisionId, title
    }] } });
    expect(committed.ok).toBe(true);
    const revision = p().workspace.revision(revisionId);
    expect(revision.content).toEqual({ ...original.content, title });
    expect(revision.assets).toEqual(original.assets);
    expect(revision.inputs).toEqual([{ revisionId: previous, purpose: PREVIOUS_REVISION_PURPOSE, intent: 'derived_from' }]);
    expect(revision.memoryRef).toBeUndefined();
    previous = revisionId;
  }
  const identity = { projectId, objectId: original.objectId, instanceId: original.instanceId, revisionId: previous };
  expect(await projects.request({ type: 'details', ...identity })).toMatchObject({ ok: true, value: { details: {
    revision: { id: previous }, provenanceRevisionId: original.revisionId, memoryRef, memoryContent: null,
    generation: { prompt, model: 'gpt-image-2.6', ratio: '1:1', resolution: '1K' }
  } } });
  expect(await projects.request({ type: 'details', ...identity, includeMemoryContent: true })).toMatchObject({
    ok: true, value: { details: { memoryContent: old.content } }
  });
  expect(await projects.request({ type: 'details', projectId, objectId: original.objectId, revisionId: original.revisionId }))
    .toMatchObject({ ok: true, value: { details: { upstream: [{ revisionId: source.revisionId, purpose: '主体' }] } } });
  expect(rows('image_results')).toHaveLength(2);
  expect(rows('revision_memory_refs')).toMatchObject([{ revision_id: original.revisionId }]);
  expect(fixture.posts).toHaveLength(2);
});

it('places text results by the submitted work point and concurrent edits in free space beside the original', async () => {
  const workPoint = { x: 4600, y: -2100 };
  await direct(1, randomUUID(), undefined, workPoint);
  await results(1);
  const original = p().workspace.canvas().nodes[0];
  expect(original.geometry).toMatchObject({ x: workPoint.x - 120, y: workPoint.y - 120 });
  const { x, y, width, height } = original.geometry;
  const obstacle = { x: x + width + 32, y, width: 160, height, order: 1 };
  const topicId = randomUUID();
  p().workspace.execute({ type: 'batch', actions: [
    { type: 'create', objectId: topicId, revisionId: randomUUID(), kind: 'topic',
      content: { version: 1, title: '现有内容', text: '' }, assets: [], inputs: [] },
    { type: 'place', instanceId: randomUUID(), objectId: topicId, geometry: obstacle }
  ] });
  await Promise.all([direct(1, randomUUID(), original.instanceId), direct(1, randomUUID(), original.instanceId)]);
  await results(3);
  const nodes = p().workspace.canvas().nodes;
  expect(nodes.find(n => n.instanceId === original.instanceId)).toEqual(original);
  expect(nodes.find(n => n.objectId === topicId)?.geometry).toEqual(obstacle);
  const edits = nodes.filter(n => n.kind === 'image' && n.instanceId !== original.instanceId);
  expect(edits.map(n => ({ x: n.geometry.x, y: n.geometry.y }))).toEqual([
    { x: obstacle.x + obstacle.width + 32, y }, { x, y: y + height + 32 }
  ]);
  expect(edits.map(n => n.inputs[0]?.revisionId)).toEqual([original.revisionId, original.revisionId]);
  expect(fixture.posts).toHaveLength(3);
});
it('V06 retains published bytes, rescue and result IDs across a failed Workspace commit', async () => {
  p().db.exec("CREATE TRIGGER fail_result BEFORE INSERT ON image_results BEGIN SELECT RAISE(FAIL,'commit'); END");
  await direct();
  await expect.poll(() => p().imageRescue.size).toBe(1);
  const a = rows('image_attempts')[0],
    name = String(a.stem).split('/')[1] + '.png';
  expect(await readFile(join(p().info.path, 'generated', name))).toEqual(fixture.bytes);
  expect(rows('objects')).toHaveLength(0);
  expect(rows('assets')).toHaveLength(0);
  expect(await assets.scan(projectId)).toEqual([]);
  expect(await assets.request({type:'rename',projectId,target:{kind:'folder',path:'generated'},name:'其他图片'}))
    .toMatchObject({ok:false,error:expect.stringContaining('待登记')});
  expect(await request({type:'list',projectId})).toMatchObject({cards:[{slots:[{attempts:[{recovery:'save'}]}]}]});
  const trash=await assets.request({type:'trashFiles',projectId,targets:[{kind:'folder',path:'generated'}]});
  expect(trash).toMatchObject({ok:true,value:{outcomes:[{error:expect.stringContaining('图像结果')}]}});
  const rescue = await projects.request({ type: 'rescue', projectId, directory: root });
  if (!rescue.ok) throw new Error();
  expect(await readFile(join(rescue.value.exportPath!, a.id + '.image'))).toEqual(fixture.bytes);
  expect(await readFile(join(rescue.value.exportPath!, 'files', 'generated', name))).toEqual(fixture.bytes);
  expect(JSON.parse(await readFile(join(rescue.value.exportPath!, 'report.json'), 'utf8')).rescuedImages)
    .toEqual([{id:a.id, taskId:a.taskId, path:'files/generated/'+name}]);
  p().db.exec('DROP TRIGGER fail_result');
  fixture.setDownloadable(false);
  await Promise.all([recover(String(a.id)), recover(String(a.id))]);
  await results(1);
  expect(rows('objects')[0].id).toBe(a.objectId);
  expect(rows('assets')[0].id).toBe(a.assetId);
  expect(await readdir(join(p().info.path, 'generated'))).toEqual([name]);
  expect(p().info.saveError).toBeNull();
  expect(fixture.downloads).toHaveLength(1);
  expect(fixture.posts).toHaveLength(1);
});
it.each(['generated', 'deliverables'] as const)('V06 reopens a published %s file after process loss without another download', async folder => {
  p().db.exec("CREATE TRIGGER crash_window BEFORE INSERT ON image_results BEGIN SELECT RAISE(FAIL,'fixture'); END");
  await request({ type: 'direct', projectId, operationId: randomUUID(), prompt: '恢复结果', parameters: params,
    output: folder === 'deliverables' ? 'deliverable' : undefined });
  await expect.poll(() => p().imageRescue.size).toBe(1);
  const a = rows('image_attempts')[0];
  p().db.exec('DROP TRIGGER crash_window');
  await expect(images.pause(p())).rejects.toThrow();
  await projects.shutdown();
  projects = new ProjectService(join(root, 'catalog'));
  wire();
  await projects.openPendingImages();
  fixture.setDownloadable(false);
  images.resume(p());
  await results(1);
  expect(rows('image_results')[0]).toMatchObject({ attemptId: a.id, objectId: a.objectId, assetId: a.assetId });
  expect(a.stem).toMatch(new RegExp('^'+folder+'/恢复结果-[a-f0-9]{12}$'));
  expect(rows('assets')[0].path).toBe(a.stem + '.png');
  expect(await readFile(join(p().info.path, a.stem + '.png'))).toEqual(fixture.bytes);
  expect(fixture.downloads).toHaveLength(1);
  expect(fixture.queries).toHaveLength(1);
  expect(fixture.posts).toHaveLength(1);
});
it.each(['missing', 'damaged'])('V06 refreshes the original locator with a durable digest and %s stage bytes', async (stageState) => {
  p().db.exec("CREATE TRIGGER crash_window BEFORE INSERT ON image_results BEGIN SELECT RAISE(FAIL,'fixture'); END");
  await direct();
  await expect.poll(() => p().imageRescue.size).toBe(1);
  const a = rows('image_attempts')[0];
  expect(a).toMatchObject({ remote: 'succeeded', digest: expect.stringMatching(/^[a-f0-9]{64}$/), format: 'png' });
  p().db.exec('DROP TRIGGER crash_window');
  await expect(images.pause(p())).rejects.toThrow();
  const path = p().info.path, name = String(a.stem).split('/')[1] + '.png', id = String(a.id), taskId = String(a.taskId);
  const stage = join(path, '.morpho', 'tmp', String(a.assetId));
  await projects.shutdown();
  await unlink(join(path, 'generated', name));
  if (stageState === 'missing') await unlink(stage);
  else await writeFile(stage, 'broken');
  projects = new ProjectService(join(root, 'catalog'));
  wire();
  expect(await projects.request({ type: 'open', path, expectedId: projectId })).toMatchObject({ ok: true });
  const posts = fixture.posts.length;
  fixture.rotateDownload();
  expect((await fetch(String(a.locator))).status).toBe(410);

  if (stageState === 'missing') {
    fixture.outcomes.set(taskId, 'missing');
    await recover(id);
    await expect.poll(() => rows('image_attempts')[0].error).toContain('两小时');
    expect(rows('image_results')).toEqual([]);
    fixture.outcomes.set(taskId, 'succeeded');
  } else {
    fixture.rotateDownload(await sharp(fixture.bytes).negate().png().toBuffer());
    await recover(id);
    await expect.poll(() => rows('image_attempts')[0].error).toContain('摘要');
    expect(rows('image_results')).toEqual([]);
    fixture.rotateDownload();
  }
  const queries = fixture.queries.length;
  await Promise.all([recover(id), recover(id)]);
  await results(1);
  expect(fixture.queries.slice(queries)).toEqual([taskId]);
  expect(fixture.posts).toHaveLength(posts);
  expect(rows('image_attempts')).toEqual([expect.objectContaining({ id, taskId, digest: a.digest, error: null })]);
  expect(rows('image_attempts')[0].locator).not.toBe(a.locator);
  expect(rows('image_results')).toEqual([expect.objectContaining({ attemptId: id, objectId: a.objectId, assetId: a.assetId })]);
  expect(rows('objects')).toHaveLength(1);
  expect(rows('instances')).toHaveLength(1);
  expect(rows('assets')).toHaveLength(1);
  expect(await readdir(join(path, 'generated'))).toEqual([name]);
  expect(await readFile(join(path, 'generated', name))).toEqual(fixture.bytes);
});
it('V04/V06 retains an uncommitted provider ID and blocks further payment until the local receipt is saved', async () => {
  p().db.exec(
    "CREATE TRIGGER reject_id BEFORE UPDATE OF taskId ON image_attempts BEGIN SELECT RAISE(FAIL,'receipt'); END"
  );
  await direct();
  await expect.poll(() => p().imageRescue.size).toBe(1);
  const a = rows('image_attempts')[0];
  expect(a.remote).toBe('intent');
  expect(a.taskId).toBeNull();
  expect(await request({type:'list',projectId})).toMatchObject({cards:[{slots:[{attempts:[{recovery:'save'}]}]}]});
  expect(fixture.posts).toHaveLength(1);
  expect(fixture.queries).toHaveLength(0);
  await expect(direct()).rejects.toThrow();
  await expect(images.pause(p())).rejects.toThrow();
  p().db.exec('DROP TRIGGER reject_id');
  await recover(String(a.id));
  await results(1);
  expect(rows('image_attempts')[0].taskId).toBe([...fixture.outcomes.keys()][0]);
  expect(fixture.posts).toHaveLength(1);
});
it('V04/V07 does not replay interrupted intent or unsubmitted slots and allows partial cancellation', async () => {
  fixture.setNext('running');
  await direct(2);
  await expect.poll(() => rows('image_attempts').filter((a) => a.taskId).length).toBe(2);
  await images.pause(p());
  const path = p().info.path,
    opId = String(rows('image_operations')[0].id),
    a = rows('image_attempts')[0],
    unused = randomUUID();
  p().db.prepare("UPDATE image_attempts SET taskId=NULL,remote='intent' WHERE id=?").run(a.id);
  p().db.prepare('INSERT INTO image_slots(id,operationId,position) VALUES(?,?,2)').run(unused, opId);
  await projects.request({ type: 'close', projectId });
  await projects.request({ type: 'open', path, expectedId: projectId });
  images.resume(p());
  expect(rows('image_attempts')[0].remote).toBe('unknown');
  await request({ type: 'cancel', projectId, operationId: opId });
  expect(rows('image_slots').map((s) => s.cancelled)).toEqual([0, 0, 1]);
  expect(fixture.posts).toHaveLength(2);
});
it('V03/V05 rejects incompatible references before paying and retries only the failed slot', async () => {
  await direct();
  await results(1);
  const instanceId = String(rows('instances')[0].id),
    model = config.read().models[0];
  if (model.kind !== 'image') throw new Error();
  config.change({ type: 'model', model: { ...model, maxReferences: null } });
  await expect(direct(1, randomUUID(), instanceId)).rejects.toThrow();
  expect(fixture.posts).toHaveLength(1);
  fixture.setNext('failed');
  await direct();
  await expect.poll(() => rows('image_attempts')[1]?.remote).toBe('failed');
  fixture.setNext('succeeded');
  const id = String(rows('image_attempts')[1].id);
  await Promise.all([1, 2].map(() => request({ type: 'regenerate', projectId, attemptId: id })));
  await results(2);
  expect(fixture.posts).toHaveLength(3);
});
it('F01/F02 ends observation at 120 running receipts and recovers the same attempt once', async () => {
  let notified: ImageEvent | undefined;
  wire((event) => {
    if (rows('image_attempts')[0]?.error) notified = event;
  });
  const operationId = randomUUID();
  fixture.setNext('running');
  await direct(1, operationId);
  await expect.poll(() => fixture.queries.length).toBeGreaterThan(0);
  const original = rows('image_attempts')[0], taskId = String(original.taskId), id = String(original.id);
  const stopped = '本轮查询已结束，服务商最后报告仍在生成。';
  const list = () => request({ type: 'list', projectId });
  await expect.poll(list, { timeout: 10000 }).toMatchObject({ cards: [{ id: operationId, status: 'approved', slots: [{
    id: original.slotId, cancelled: false, attempts: [{ id, remote: 'submitted', recovery: 'query', saved: false, error: stopped }]
  }] }] });
  expect(notified).toEqual({ projectId, operationId });
  expect(rows('image_attempts')).toEqual([{ ...original, error: stopped }]);
  expect(rows('image_results')).toHaveLength(0);
  await expect(request({ type: 'regenerate', projectId, attemptId: id })).rejects.toThrow('请先查询或恢复原结果');

  fixture.outcomes.set(taskId, 'succeeded');
  await delay(100);
  expect(fixture.queries).toEqual(Array(120).fill(taskId));
  expect(fixture.posts).toHaveLength(1);
  await Promise.all([recover(id), recover(id)]);
  await results(1);
  await recover(id);
  expect(await list()).toMatchObject({ cards: [{ id: operationId, slots: [{ id: original.slotId, attempts: [{
    id, remote: 'succeeded', saved: true, error: null, assetId: original.assetId, objectId: original.objectId
  }] }] }] });
  expect(rows('image_attempts')).toHaveLength(1);
  expect(rows('image_results')).toMatchObject([{ attemptId: id, assetId: original.assetId, objectId: original.objectId, revisionId: original.revisionId }]);
  expect(fixture.queries.slice(120)).toEqual([taskId]);
  expect(fixture.posts).toHaveLength(1);
  expect(fixture.downloads).toHaveLength(1);
}, 15000);
it('V07 restores a known ID in its registered background project, checks credential identity and never pays on reopen', async () => {
  fixture.setNext('running');
  await direct();
  await expect.poll(() => fixture.queries.length).toBeGreaterThan(0);
  const a = rows('image_attempts')[0];
  await request({ type: 'cancel', projectId, operationId: String(rows('image_operations')[0].id) });
  expect(rows('image_attempts')[0].remote).toBe('submitted');
  await images.pause(p());
  expect(rows('image_attempts')[0]).toMatchObject({ remote: 'submitted', error: null });
  await projects.shutdown();
  const n = fixture.queries.length;
  key = 'changed-account';
  projects = new ProjectService(join(root, 'catalog'));
  wire();
  expect(await projects.openPendingImages()).toEqual([projectId]);
  images.resume(p());
  await expect.poll(() => rows('image_attempts')[0].error).toBeTruthy();
  expect(fixture.queries).toHaveLength(n);
  expect(await projects.request({ type: 'list' })).toMatchObject({ ok: true, value: { opened: [] } });
  await projects.request({ type: 'open', path: p().info.path, expectedId: projectId });
  expect(await request({type:'list',projectId})).toMatchObject({cards:[{slots:[{attempts:[{recovery:'connection'}]}]}]});
  key = canary;
  expect(await request({type:'list',projectId})).toMatchObject({cards:[{slots:[{attempts:[{recovery:'query'}]}]}]});
  fixture.outcomes.set(String(a.taskId), 'succeeded');
  await recover(String(a.id));
  await results(1);
  expect(fixture.posts).toHaveLength(1);
  expect(rows('objects')[0].id).toBe(a.objectId);
});
it.each(['canvas','exploration'] as const)('V05/V06/P19-03 preserves a late prior attempt in %s', async destination => {
  fixture.setNext('running');
  const operationId=randomUUID();
  await request({type:'direct',projectId,operationId,prompt:'保留两个 attempt',parameters:params,destination});
  await expect.poll(() => fixture.queries.length).toBeGreaterThan(0);
  const old = rows('image_attempts')[0];
  fixture.outcomes.set(String(old.taskId), 'missing');
  await expect.poll(() => rows('image_attempts')[0].remote).toBe('unknown');
  fixture.setNext('succeeded');
  fixture.setDownloadable(false);
  await request({ type: 'regenerate', projectId, attemptId: String(old.id) });
  await expect.poll(() => fixture.downloads.length).toBe(1);
  expect(rows('image_attempts')[1].remote).toBe('succeeded');
  fixture.setDownloadable(true);
  await recover(String(rows('image_attempts')[1].id));
  await results(1);
  if (destination==='exploration') {
    const item=p().workspace.canvas().exploration![0].items[0];
    expect(await projects.request({type:'explore',projectId,batchId:operationId,command:{
      action:'place',items:[{objectId:item.objectId,rowVersion:1}],at:{x:400,y:300}
    }})).toMatchObject({ok:true});
  }
  fixture.outcomes.set(String(old.taskId), 'succeeded');
  await recover(String(old.id));
  await results(2);
  expect(rows('instances')).toHaveLength(1);
  expect(rows('instances')[0].object_id).not.toBe(old.objectId);
  const retry = rows('image_attempts')[1];
  expect(retry.stem).not.toBe(old.stem);
  for (const a of [old, retry]) expect(rows('assets').find(asset => asset.id === a.assetId)?.path).toBe(a.stem + '.png');
  if (destination==='exploration') expect(p().workspace.canvas().exploration![0].items).toEqual(expect.arrayContaining([
    expect.objectContaining({objectId:old.objectId,attemptId:old.id,promotedAt:null}),
    expect.objectContaining({objectId:rows('instances')[0].object_id,promotedAt:expect.any(Number)})
  ]));
  expect(fixture.posts).toHaveLength(2);
});

it('P19-03 uses the original image rescue when exploration registration rolls back',async()=>{
  const operationId=randomUUID();
  p().db.exec("CREATE TRIGGER failed_item BEFORE INSERT ON exploration_items BEGIN SELECT RAISE(FAIL,'fixture storage'); END");
  await request({type:'direct',projectId,operationId,prompt:'原子候选',parameters:params,destination:'exploration'});
  await expect.poll(()=>p().imageRescue.size).toBe(1);
  expect(rows('image_results')).toEqual([]);
  expect(rows('exploration_items')).toEqual([]);
  expect(rows('objects')).toEqual([]);
  p().db.exec('DROP TRIGGER failed_item');
  const id=String(rows('image_attempts')[0].id);
  await Promise.all([recover(id),recover(id)]);
  await results(1);
  expect(rows('exploration_items')).toMatchObject([{attempt_id:id,object_id:rows('image_results')[0].objectId}]);
  expect(fixture.posts).toHaveLength(1);
});


it('P22-04 keeps inherited image and review history static through copy, restore and reopen', async () => {
  const savedId = randomUUID();
  await request({type:'direct',projectId,operationId:savedId,parameters:params,prompt:'Saved exploration',destination:'exploration'});
  await results(1);
  fixture.setNext('running');
  const pendingId = randomUUID();
  await direct(2, pendingId);
  await expect.poll(() => fixture.posts.length).toBe(3);
  await expect.poll(() => rows('image_attempts').filter(row => row.remote === 'submitted').length).toBe(2);
  await images.pause(p());
  const db = p().db;
  const pendingAttempts = rows('image_attempts').filter(row => row.remote === 'submitted');
  const sourceTask = String(pendingAttempts[0].taskId);
  // Preserve the original billable state of both an observed delivery and an unobserved submission.
  db.prepare("UPDATE image_attempts SET remote='succeeded',locator=?,credits=600 WHERE id=?").run(fixture.origin+'/image.png?v=0',pendingAttempts[1].id);
  const plan = { prompt:'Archived plan', refs:[], parameters:params, review:true };
  const sessionId = createSession(db, projectId), runId = randomUUID(), running = randomUUID();
  db.prepare("INSERT INTO runs(id,sessionId,started,status) VALUES(?,?,1,'awaiting_approval')").run(runId, sessionId);
  db.prepare("INSERT INTO runs(id,sessionId,started,status) VALUES(?,?,2,'running')").run(running, sessionId);
  const proposal = randomUUID();
  insertPlan(db, proposal, projectId, plan, sessionId, runId);
  append(db,sessionId,runId,{message:{role:'toolResult',toolName:'propose_image',toolCallId:'proposal',content:[],details:{operationId:proposal},isError:false,timestamp:1}});
  const unsubmitted = randomUUID(), unknownSlot = randomUUID(), unknownAttempt = randomUUID(), failedAttempt = randomUUID();
  db.prepare('INSERT INTO image_slots(id,operationId,position) VALUES(?,?,?)').run(unsubmitted,pendingId,2);
  db.prepare('INSERT INTO image_slots(id,operationId,position) VALUES(?,?,?)').run(unknownSlot,pendingId,3);
  const add = db.prepare('INSERT INTO image_attempts(id,slotId,identity,remote,assetId,objectId,revisionId,instanceId) VALUES(?,?,?,?,?,?,?,?)');
  for (const [id, remote] of [[unknownAttempt,'intent'],[failedAttempt,'failed']])
    add.run(id,unknownSlot,pendingAttempts[0].identity,remote,randomUUID(),randomUUID(),randomUUID(),randomUUID());

  const backup = new ProjectBackupService(projects,assets,(path,expectedId)=>projects.request({type:'open',path,expectedId}));
  const snapshot = await backup.request({type:'backup',projectId,includesChat:true,destination:join(root,'paid.zip'),appData:join(root,'host')});
  if(snapshot.status!=='complete') throw Error(JSON.stringify(snapshot));
  const copy = await backup.request({type:'copy',projectId,includesChat:true,parent:root,name:'Independent',appData:join(root,'host')});
  const restored = await backup.request({type:'restore',source:snapshot.path,parent:root,name:'Restored',appData:join(root,'host')});
  if (copy.status!=='complete'||restored.status!=='complete') throw Error(JSON.stringify([copy,restored]));
  const captured = () => [fixture.posts.length,fixture.queries.length,fixture.downloads.length];
  const baseline = captured();
  const agent = new AgentRuntime(projects,assets,models,()=>{}, { images });
  const saved = rows('image_results')[0];
  for (const result of [copy,restored]) {
    const duplicate = result.project!;
    let p = projects.context(duplicate.id);
    expect(p.db.prepare('SELECT id,status,archived FROM image_operations ORDER BY rowid').all()).toMatchObject([
      {id:savedId,status:'approved',archived:1},{id:pendingId,status:'approved',archived:1},{id:proposal,status:'pending',archived:1}
    ]);
    expect(p.db.prepare('SELECT remote,credits,locator,identity FROM image_attempts WHERE id=?').get(pendingAttempts[1].id))
      .toMatchObject({remote:'succeeded',credits:600,locator:null,identity:JSON.stringify([null,null,null,'gpt-image-2.6'])});
    expect(p.db.prepare('SELECT status FROM runs').all()).toEqual([{status:'interrupted'},{status:'interrupted'}]);
    expect(p.db.prepare('SELECT id FROM exploration_batches WHERE id=?').get(savedId)).toMatchObject({id:savedId});
    expect(p.db.prepare('SELECT batch_id,object_id FROM exploration_items WHERE object_id=?').get(saved.objectId))
      .toMatchObject({batch_id:savedId,object_id:saved.objectId});
    expect(imageRecoveryPending(p.db,duplicate.id)).toBe(false);
    expect(sessionImageStatus(p.db,sessionId)).toMatchObject({approval:false,pending:false,attention:false});
    expect(connectionRecovery(p.db,duplicate.id,config.read().providers[0]).count).toBe(0);
    await projects.request({type:'close',projectId:duplicate.id});
    expect(await projects.openPendingImages()).not.toContain(duplicate.id);
    expect(await projects.request({type:'open',path:duplicate.path})).toMatchObject({ok:true});
    p = projects.context(duplicate.id);
    images.resume(p);
    expect(images.activity(p)).toBe('idle');
    for (const action of [
      {type:'recover',attemptId:pendingAttempts[0].id}, {type:'recover',attemptId:pendingAttempts[1].id},
      {type:'regenerate',attemptId:failedAttempt}, {type:'continue',slotId:unsubmitted},
      {type:'approve',operationId:proposal,parameters:params}, {type:'direct',operationId:savedId,prompt:'repeat',parameters:params}
    ]) expect(await images.request(ImageRequest.parse({...action,projectId:duplicate.id})))
      .toMatchObject({kind:'imageError',message:expect.stringContaining('只读历史')});
    expect(await agent.request({type:'reviewImages',operationId:proposal,projectId:duplicate.id,sessionId}))
      .toMatchObject({kind:'sessionError',message:expect.stringContaining('只读历史')});
    expect(await images.request({type:'place',projectId:duplicate.id,attemptId:String(saved.attemptId)})).toMatchObject({kind:'images'});
    const current = await assets.source(duplicate.id,{kind:'asset',id:String(saved.assetId)});
    expect(await readFile(current.path)).toEqual(fixture.bytes);
    const target={objectId:String(saved.objectId),revisionId:String(saved.revisionId)};
    const editing=await request({type:'editOpen',projectId:duplicate.id,target});
    if (editing.kind!=='editor') throw Error('No copied editor target');
    expect(await request({type:'editApply',projectId:duplicate.id,editorId:editing.editor.id,
      transform:{...identityTransform,turn:1},notes:[],strokes:[],selectedNotes:[]})).toMatchObject({kind:'editApplied'});
    expect(p.workspace.object(target.objectId).headRevisionId).not.toBe(target.revisionId);
    expect(projects.context(projectId).workspace.object(target.objectId).headRevisionId).toBe(target.revisionId);
    await request({type:'editRelease',projectId:duplicate.id,editorId:editing.editor.id});
  }
  await delay(80);
  expect(captured()).toEqual(baseline);
  expect(p().db.prepare('SELECT archived FROM image_operations WHERE id=?').get(pendingId)?.archived).toBe(0);

  const newProject = copy.project!.id;
  fixture.setNext('succeeded');
  await request({type:'direct',projectId:newProject,operationId:randomUUID(),parameters:params,prompt:'Explicit new task'});
  await expect.poll(()=>projects.context(newProject).db.prepare('SELECT count(*) AS n FROM image_results').get()?.n).toBe(2);
  expect(fixture.posts.slice(baseline[0])).toMatchObject([{prompt:'Explicit new task'}]);
  expect(fixture.queries.slice(baseline[1])).not.toContain(sourceTask);
  fixture.outcomes.set(sourceTask,'succeeded');
  const beforeRecovery = fixture.queries.length;
  images.resume(p());
  await results(3);
  expect(fixture.queries.slice(beforeRecovery)).toContain(sourceTask);
  expect(fixture.posts).toHaveLength(baseline[0]+1);
});

function configureFal() {
  const provider = config.change({ type: 'provider', provider: { name: 'fal', protocol: 'fal', baseUrl: fixture.origin } }).providers.at(-1)!;
  const model = { ...imagePreset(provider, falModelId)!, id: randomUUID() };
  config.change({ type: 'model', model });
  params = { ...params, profileId: model.id };
  return provider;
}
it('GR-04 persists fal Queue IDs before polling, reopens on the original connection and sends inline frozen edits', async () => {
  const provider = configureFal();
  fixture.setNext('running');
  const op = randomUUID();
  await direct(1, op);
  await direct(1, op);
  await expect.poll(() => fixture.queries.length).toBeGreaterThan(0);
  const a = rows('image_attempts')[0];
  expect(a).toMatchObject({ remote: 'submitted', taskId: fixture.queries[0] });
  expect(fixture.falRequests[0]).toMatchObject({ path: '/' + falModelId, method: 'POST',
    headers: { 'x-fal-no-retry': '1', 'x-fal-store-io': '0', 'x-app-fal-disable-fallback': 'true' },
    body: { num_images: 1, limit_generations: true, aspect_ratio: '1:1', resolution: '1K', output_format: 'png', prompt: '青色外壳' } });
  expect(fixture.falRequests[0].body).not.toHaveProperty('image_urls');
  expect(await models.request({ type: 'deleteProvider', id: provider.id })).toMatchObject({ code: 'unretrieved-images' });
  await images.pause(p());
  const path = p().info.path;
  await projects.shutdown();
  key = 'different-key';
  const count = fixture.falRequests.length;
  projects = new ProjectService(join(root, 'catalog'));
  wire();
  await projects.request({ type: 'open', path, expectedId: projectId });
  images.resume(p());
  await expect.poll(() => rows('image_attempts')[0].error).toBeTruthy();
  expect(fixture.falRequests).toHaveLength(count);
  key = canary;
  fixture.outcomes.set(String(a.taskId), 'succeeded');
  fixture.setFalLocator(fixture.origin.replace('127.0.0.1', 'localhost') + '/image.png?v=0');
  await recover(String(a.id));
  await expect.poll(() => rows('image_attempts')[0].remote).toBe('succeeded');
  await expect.poll(() => rows('image_attempts')[0].error).toContain('下载');
  expect(fixture.downloads).toHaveLength(0);
  fixture.setFalLocator();
  await recover(String(a.id));
  await results(1);
  const source = p().workspace.canvas().nodes[0];
  expect(source.objectId).toBe(a.objectId);
  expect(await readFile(join(path, source.primaryAsset!.path))).toEqual(fixture.bytes);
  fixture.setNext('succeeded');
  await direct(1, randomUUID(), source.instanceId);
  await results(2);
  const posts = fixture.falRequests.filter(r => r.method === 'POST');
  expect(posts).toHaveLength(2);
  expect(posts[1]).toMatchObject({ path: '/' + falModelId + '/edit',
    body: { image_urls: ['data:image/png;base64,' + fixture.bytes.toString('base64')], prompt: expect.stringContaining('参考图 1') } });
  expect(fixture.downloads).toEqual([undefined, undefined]);
});
it('GR-04 never replays lost submissions, cancellation requests or expired fal results', async () => {
  configureFal();
  fixture.setNext('lost');
  await direct();
  await expect.poll(() => rows('image_attempts')[0].remote).toBe('unknown');
  const id = String(rows('image_attempts')[0].id);
  await expect(recover(id)).rejects.toThrow('没有任务 ID');
  fixture.setNext('running');
  await request({ type: 'regenerate', projectId, attemptId: id });
  await expect.poll(() => fixture.queries.length).toBeGreaterThan(0);
  const a = rows('image_attempts')[1];
  expect(await request({ type: 'list', projectId })).toMatchObject({ cards: [{ slots: [{ attempts: [
    { recovery: 'noTask' }, { canCancelRemote: true }
  ] }] }] });
  await request({ type: 'cancelRemote', projectId, attemptId: String(a.id) });
  expect(fixture.falRequests.filter(r => r.method === 'PUT').map(r => r.path)).toEqual(['/' + falModelId + '/requests/' + a.taskId + '/cancel']);
  expect(rows('image_attempts')[1].remote).toBe('submitted');
  fixture.outcomes.set(String(a.taskId), 'failed');
  await expect.poll(() => rows('image_attempts')[1].remote).toBe('failed');
  await direct();
  await expect.poll(() => rows('image_attempts')[2]?.taskId).toBeTruthy();
  const third = rows('image_attempts')[2];
  fixture.outcomes.set(String(third.taskId), 'missing');
  await expect.poll(() => rows('image_attempts')[2].error).toContain('过期');
  expect(rows('image_attempts')[2].remote).toBe('unknown');
  expect(fixture.falRequests.filter(r => r.method === 'POST')).toHaveLength(3);
  expect(rows('image_results')).toHaveLength(0);
});

it('GR-05 uses actual protocol limits, explicit pixel sizes and no self-declared native fields', async () => {
  const profile = config.read().models[0], provider = config.read().providers[0];
  if (profile.kind !== 'image') throw Error();
  const unknown = { ...profile, maxReferences: null, mask: true, outpaint: true };
  expect(capabilities.referenceCapacity(unknown, provider)).toBe(0);
  const grs = { ...provider, baseUrl: 'https://grsai.dakka.com.cn/v1' };
  expect(capabilities.referenceCapacity(unknown, grs)).toBe(1);
  expect(capabilities.referenceCapacity({ ...unknown, modelId:'nano-banana-2.1' }, grs)).toBe(2);
  expect(capabilities.referenceCapacity({ ...unknown, modelId:'gpt-image-2' }, grs)).toBe(0);
  expect(capabilities.referenceCapacity({ ...unknown, maxReferences:10 }, { ...provider, protocol:'fal' })).toBe(8);
  expect(capabilities.outpaintMode()).toBe('fixed');
  expect(capabilities.outpaintFrames({ ...unknown, ratios:['auto','4:3','16:9','99:1'] }, grs, params))
    .toEqual([{ ratio:'4:3', aspect:1443/1090 }, { ratio:'16:9', aspect:1672/941 }]);
  expect(capabilities.parameters(unknown,params,1,grs)).toEqual({aspectRatio:'1024x1024',outputFormat:'png'});
  config.change({type:'model',model:unknown});
  await direct();
  await results(1);
  const {objectId,revisionId} = p().workspace.canvas().nodes[0];
  expect(await images.request({type:'direct',projectId,operationId:randomUUID(),parameters:params,
    sourceTarget:{objectId,revisionId,historical:true},prompt:'金属旋钮'})).toMatchObject({kind:'imageError'});
  expect(fixture.posts).toHaveLength(1);
});

it('GR-05 derives bounded local names, reserves before POST and never replaces a later collision', async () => {
  const plan = { prompt:'请生成一款高质量的磨砂铝合金水壶，8K，参考图1', parameters:params, refs:[], review:false };
  expect(resultName(plan)).toBe('磨砂铝合金水壶');
  expect(resultName({...plan,prompt:'Please render a high quality walnut CMF desk lamp 8K'})).toBe('walnut CMF desk lamp');
  expect(resultName({...plan,prompt:'请生成 高质量 8K 图1 参考用途'})).toBe('生成图');
  const name=resultName({...plan,prompt:'../CON:<>? ⛔ '+ '𠮷野家'.repeat(100)});
  expect(name).not.toMatch(/[<>:\/\\?*]|\p{Cs}/u);
  expect(name.length).toBeLessThanOrEqual(40);
  const {db,info}=p(), assetId=randomUUID(), reserved={...plan,resultName:'CON'};
  const stem=reserveStem(db,info.path,[],reserved,assetId);
  await writeFile(join(info.path,stem+'.PNG'),'original');
  expect(reserveStem(db,info.path,[],reserved,assetId)).toBe(stem+'-1');
  expect(() => publicationPaths({assetId,stem:'generated/../target'})).toThrow();
  fixture.setNext('running');
  await request({type:'direct',projectId,operationId:randomUUID(),prompt:plan.prompt,parameters:params});
  await expect.poll(()=>fixture.queries.length).toBeGreaterThan(0);
  const a=rows('image_attempts')[0], file=join(info.path,a.stem+'.jpeg');
  expect(a.stem).toMatch(/^generated\/磨砂铝合金水壶-[0-9a-f]{12}$/);
  expect(JSON.parse(String(rows('image_operations')[0].approved)).resultName).toBe('磨砂铝合金水壶');
  const jpeg=await sharp(fixture.bytes).jpeg().toBuffer();
  fixture.rotateDownload(jpeg,'image/jpeg');
  await writeFile(file,jpeg);
  fixture.outcomes.set(String(a.taskId),'succeeded');
  await expect.poll(()=>p().imageRescue.size).toBe(1);
  expect(rows('image_results')).toHaveLength(0);
  expect(rows('image_attempts')[0].error).toContain('占用');
  expect(await readFile(file)).toEqual(jpeg);
  await rename(file,file+'.external');
  await recover(String(a.id));
  await results(1);
  expect(await readFile(file)).toEqual(jpeg);
  expect(rows('assets')[0]).toMatchObject({id:a.assetId,path:a.stem+'.jpeg',mime:'image/jpeg'});
  expect(p().workspace.revision(String(a.revisionId)).content).toMatchObject({title:'磨砂铝合金水壶',text:plan.prompt});
  const fileId=String(rows('project_files')[0].id);
  expect(await assets.request({type:'rename',projectId,target:{kind:'file',id:fileId},name:'手动命名.jpeg'})).toMatchObject({ok:true});
  const saved=await assets.source(projectId,{kind:'asset',id:String(a.assetId)});
  expect(saved.asset?.path).toBe('generated/手动命名.jpeg');
  expect(await readFile(saved.path)).toEqual(jpeg);
  expect(p().workspace.revision(String(a.revisionId)).content.title).toBe('磨砂铝合金水壶');
  expect(fixture.posts).toHaveLength(1);
});

async function expandSample() {
  await direct();
  await results(1);
  const { objectId, revisionId, instanceId } = p().workspace.canvas().nodes[0];
  const opened = await request({ type:'editOpen', projectId, target:{objectId, revisionId, instanceId} });
  if (opened.kind !== 'editor') throw Error();
  // Exercise the free route against a controlled echo, without enabling it for real connections.
  vi.spyOn(capabilities, 'outpaintMode').mockReturnValue('free');
  fixture.setNext('running');
  await request({ type:'editGenerate', projectId, operationId: randomUUID(), editorId:opened.editor.id,
    prompt:'拉丝钛合金', optimize:false, parameters:{...params,ratio:'16:9'}, notes:[],selectedNotes:[],strokes:[],extra:[],
    transform:{ crop:{x:8,y:6,width:72,height:40},turn:1,mirror:true }, expand:{left:0,right:15,top:0,bottom:0} });
  await expect.poll(()=>rows('image_attempts')[1]?.taskId).toBeTruthy();
  expect(fixture.posts).toHaveLength(2);
  const post=fixture.posts[1], a=rows('image_attempts')[1];
  const guide=Buffer.from(post.images[0].split(',')[1],'base64');
  const bytes=await sharp(guide).resize(144,144,{kernel:'nearest'}).webp({lossless:true}).toBuffer();
  fixture.rotateDownload(bytes,'image/webp');
  return {a,post,guide,bytes};
}

it.each(['final','original','remote'] as const)('GR-05 reopens a transformed, right-only outpaint from %s with stable proofs',async source=>{
  const {a,post,guide,bytes}=await expandSample();
  const {info,db}=p(), id=String(a.id), path=join(info.path,a.stem+'.png');
  const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
  expect(post.aspectRatio).toBe('1024x1024');
  expect(post.prompt).toContain('目标区域左上角 (8,0)，尺寸 55×72');
  expect(post.images).toHaveLength(2);
  const plan=JSON.parse(String(rows('image_operations')[1].approved));
  expect(plan).toMatchObject({ resultName:'拉丝钛合金', parameters:{ratio:'1:1'},
    editor:{outpaint:{source:{x:8,y:0,width:40,height:72},target:{x:8,y:0,width:55,height:72},work:{width:72,height:72}}},
    refs:[{purpose:'扩展引导',sha256:sha(guide)},{purpose:'干净原图'}] });
  const clean=Buffer.from(post.images[1].split(',')[1],'base64');
  expect(await sharp(clean).metadata()).toMatchObject({width:40,height:72});
  const pixel=async (b:Buffer,x:number,y:number)=>[...await sharp(b).extract({left:x,top:y,width:1,height:1}).removeAlpha().raw().toBuffer()];
  expect(await pixel(guide,7,1)).toEqual([255,255,255]);
  expect(await pixel(guide,8,1)).toEqual([89,139,170]);
  expect(await pixel(guide,47,1)).toEqual([89,139,170]);
  expect(await pixel(guide,48,1)).toEqual([255,255,255]);
  db.exec("CREATE TRIGGER crash BEFORE INSERT ON image_results BEGIN SELECT RAISE(FAIL,'fixture'); END");
  fixture.outcomes.set(String(a.taskId),'succeeded');
  await expect.poll(()=>p().imageRescue.has(id)).toBe(true);
  const final=await readFile(path);
  expect(await sharp(final).metadata()).toMatchObject({width:110,height:144,format:'png'});
  expect(await pixel(final,0,0)).toEqual([89,139,170]);
  expect(await pixel(final,79,143)).toEqual([89,139,170]);
  expect(await pixel(final,80,0)).toEqual([255,255,255]);
  expect(rows('image_attempts')[1]).toMatchObject({digest:sha(bytes),format:'webp',finalDigest:sha(final),finalFormat:'png',remote:'succeeded'});
  expect((await assets.scan(projectId)).some(f=>f.path===a.stem+'.png')).toBe(false);
  db.exec('DROP TRIGGER crash');
  if (source!=='remote') db.prepare("UPDATE image_attempts SET identity='opaque old connection' WHERE id=?").run(id);
  await projects.shutdown();
  const stage=join(info.path,'.morpho/tmp',String(a.assetId));
  if (source!=='final') {
    await unlink(path);
    await unlink(stage);
  }
  if (source==='remote') await unlink(stage+'-0');
  else key='changed';
  projects=new ProjectService(join(root,'catalog'));
  wire();
  await projects.openPendingImages();
  const queries=fixture.queries.length;
  if (source==='remote') {
    expect(await projects.request({type:'open',path:info.path,expectedId:projectId})).toMatchObject({ok:true});
    fixture.rotateDownload(await sharp(bytes).negate().webp().toBuffer(),'image/webp');
    await recover(id);
    await expect.poll(()=>rows('image_attempts')[1].error).toContain('下载结果与原任务');
    fixture.rotateDownload(bytes,'image/webp');
    const proof=String(rows('image_attempts')[1].finalDigest);
    p().db.prepare('UPDATE image_attempts SET finalDigest=? WHERE id=?').run('a'.repeat(64),id);
    await recover(id);
    await expect.poll(()=>rows('image_attempts')[1].error).toContain('重新裁剪');
    expect(rows('image_attempts')[1].finalDigest).toBe('a'.repeat(64));
    p().db.prepare('UPDATE image_attempts SET finalDigest=? WHERE id=?').run(proof,id);
  }
  images.resume(p());
  await results(2);
  expect(fixture.queries.slice(queries)).toEqual(source==='remote'?[a.taskId,a.taskId]:[]);
  expect(fixture.posts).toHaveLength(2);
  expect(await readFile(path)).toEqual(final);
  const saved=p().workspace.canvas().nodes.find(n=>n.objectId===a.objectId)!;
  expect(saved).toMatchObject({revisionId:a.revisionId,instanceId:a.instanceId,content:{title:'拉丝钛合金'},
    primaryAsset:{id:a.assetId,width:110,height:144,path:a.stem+'.png'}});
  expect(rows('assets').find(item=>item.id===a.assetId)?.sha256).toBe(sha(final));
  expect(saved.geometry.width).toBe(183);
  expect(rows('image_results')[1]).toMatchObject({attemptId:id,assetId:a.assetId,revisionId:a.revisionId});
  await expect.poll(async()=> (await readdir(join(info.path,'.morpho/tmp'))).filter(f=>f.startsWith(String(a.assetId)))).toEqual([]);
},15000);

it('GR-05 preserves a mismatched original for rescue without presenting or backing it up as a finished image',async()=>{
  const {a}=await expandSample();
  fixture.rotateDownload();
  fixture.outcomes.set(String(a.taskId),'succeeded');
  await expect.poll(()=>rows('image_attempts')[1].error).toContain('画幅');
  expect(rows('image_attempts')[1]).toMatchObject({remote:'succeeded',finalDigest:null,finalFormat:null});
  expect(rows('image_results')).toHaveLength(1);
  const backup=new ProjectBackupService(projects,assets,(path,expectedId)=>projects.request({type:'open',path,expectedId}));
  const snapshot=await backup.request({type:'backup',projectId,includesChat:true,destination:join(root,'unsafe.zip'),appData:join(root,'host')});
  expect(JSON.stringify(snapshot)).toContain('尚未登记');
  const rescue=await projects.request({type:'rescue',projectId,directory:root});
  if(!rescue.ok) throw Error();
  const report=JSON.parse(await readFile(join(rescue.value.exportPath!,'report.json'),'utf8'));
  expect(report.rescuedImages[0]).toMatchObject({id:a.id,original:true});
  expect(await readFile(join(rescue.value.exportPath!,report.rescuedImages[0].path))).toEqual(fixture.bytes);
  expect(fixture.posts).toHaveLength(2);
});

it('GR-05 migrates a Schema 17 UUID stage without an active provider or renaming it',async()=>{
  const path=p().info.path, file=join(path,'.morpho/project.sqlite');
  await projects.request({type:'close',projectId});
  await unlink(file);
  const db=new DatabaseSync(file);
  db.exec(initialSchema+projectMigrations.filter(m=>m.version<=17).map(m=>m.sql).join(''));
  db.prepare('INSERT INTO project VALUES(?,?)').run(projectId,'Studio');
  const plan=JSON.stringify({prompt:'历史图片',parameters:params,refs:[],review:false});
  const op=randomUUID(),slot=randomUUID(),id=randomUUID(),asset=randomUUID();
  db.prepare("INSERT INTO image_operations(id,projectId,status,plan,approved) VALUES(?,?,'approved',?,?)").run(op,projectId,plan,plan);
  db.prepare('INSERT INTO image_slots(id,operationId,position) VALUES(?,?,0)').run(slot,op);
  db.prepare("INSERT INTO image_attempts(id,slotId,identity,remote,assetId,objectId,revisionId,instanceId,digest,format) VALUES(?,?,'legacy','succeeded',?,?,?,?,?,'png')")
    .run(id,slot,asset,randomUUID(),randomUUID(),randomUUID(),createHash('sha256').update(fixture.bytes).digest('hex'));
  db.exec('PRAGMA application_id='+applicationId+'; PRAGMA user_version=17');
  db.close();
  await mkdir(join(path,'.morpho/tmp'),{recursive:true});
  await writeFile(join(path,'.morpho/tmp',asset),fixture.bytes);
  expect(await projects.request({type:'open',path})).toMatchObject({ok:true,value:{project:{schemaVersion:18}}});
  images.resume(p());
  await results(1);
  expect(rows('assets')[0].path).toBe('generated/'+asset+'.png');
  expect(rows('image_attempts')[0]).toMatchObject({stem:null,finalDigest:null,finalFormat:null});
  expect([fixture.posts.length,fixture.queries.length,fixture.downloads.length]).toEqual([0,0,0]);
});

it.each(['raw proof','raw stage','final proof'])('GR-05 retries %s failure using the held bytes and no new request',async point=>{
  const {a,bytes}=await expandSample(), id=String(a.id);
  const stage=join(p().info.path,'.morpho/tmp',String(a.assetId)+'-0');
  if (point==='raw stage') await mkdir(stage);
  else p().db.exec('CREATE TRIGGER stop_proof BEFORE UPDATE OF '+(point==='raw proof'?'digest':'finalDigest')+
    " ON image_attempts BEGIN SELECT RAISE(FAIL,'proof'); END");
  fixture.outcomes.set(String(a.taskId),'succeeded');
  await expect.poll(()=>p().imageRescue.has(id)).toBe(true);
  expect(p().info.saveError).toBeTruthy();
  const held=p().imageRescue.get(id)!.bytes!;
  if (point==='final proof') {
    expect(await readFile(stage)).toEqual(bytes);
    expect(await sharp(held).metadata()).toMatchObject({width:110,height:144,format:'png'});
  } else expect(held).toEqual(bytes);
  expect(rows('image_results')).toHaveLength(1);
  if (point==='raw stage') await rm(stage,{recursive:true});
  else p().db.exec('DROP TRIGGER stop_proof');
  const count=fixture.queries.length;
  key='changed';
  await recover(id);
  await results(2);
  expect(fixture.queries).toHaveLength(count);
  expect(fixture.downloads).toHaveLength(2);
  expect(fixture.posts).toHaveLength(2);
  expect(rows('image_attempts')[1]).toMatchObject({id,digest:createHash('sha256').update(bytes).digest('hex'),
    finalFormat:'png',format:'webp',stem:a.stem,assetId:a.assetId,remote:'succeeded'});
  expect(p().info.saveError).toBeNull();
});
