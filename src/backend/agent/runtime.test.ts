import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type TranscriptContext,
  type ToolCall
} from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import sharp from 'sharp';
import { pdfFixture } from '../../../tests/material-fixtures';
import { endpoint, modelIds, protocols, protocolFixture, signature } from '../../../tests/protocol-fixture';
import { canary, httpProxy, responseFixture } from '../../../tests/model-fixtures';
import { type ExplicitAiRef, type SessionEvent, type SessionRequest } from '../../shared/sessions';
import { type ModelProfile } from '../../shared/model-config';
import { applicationId, check, initialSchema, migrate, projectMigrations, workbenchSchema } from '../storage/database';
import { ProjectService } from '../projects/service';
import { AssetService } from '../assets/service';
import { ModelService } from '../models/service';
import { ModelConfigService } from '../config/model-config';
import { imageFixture } from '../../../tests/image-fixture';
import { ImageService } from '../images/service';
import { AgentRuntime } from './runtime';
import { entries, checkpoint, append } from './store';
import { freezeInputs } from './context';
import { placeEvolution } from '../workspace/evolution';
import { workspaceTools } from './tools';
import type { WorkspaceCommand } from '../../shared/projects';

let root: string,
  projects: ProjectService,
  assets: AssetService,
  projectId: string,
  sessionId: string,
  service: ModelService,
  config: ModelConfigService;
let profile: Extract<ModelProfile, { kind: 'reasoning' }>,
  fixture: Awaited<ReturnType<typeof responseFixture>>,
  runtime: AgentRuntime;
let events: SessionEvent[], key: string | undefined;
const p = () => projects.context(projectId);
const create = { title: 'Fixture topic', text: 'First version', x: 40, y: 60 };
const geometry = { x: 80, y: 70, width: 260, height: 150, order: 1 };
async function req(request: SessionRequest) {
  const result = await runtime.request(request);
  if (result.kind === 'sessionError') throw Error(result.code + ' ' + result.message);
  return result;
}
async function session() {
  const r = await req({ type: 'create', projectId });
  if (r.kind !== 'sessions') throw Error();
  return r.selected;
}
async function send(text = 'Create one topic', refs: ExplicitAiRef[] = [], id = sessionId) {
  const r = await req({ type: 'send', projectId, sessionId: id, draft: { text, refs } });
  if (r.kind !== 'accepted') throw Error();
  return r.runId;
}
async function view(id = sessionId) {
  const r = await req({ type: 'get', projectId, sessionId: id });
  if (r.kind !== 'session') throw Error();
  return r.view;
}
async function settled(id = sessionId) {
  await expect.poll(async () => (await view(id)).live, { timeout: 8000, interval: 15 }).toBeNull();
  return (await view(id)).runs.at(-1)!;
}
function message(content: AssistantMessage['content']): AssistantMessage {
  return {
    role: 'assistant',
    api: 'openai-responses',
    provider: 'test',
    model: 'fixture',
    timestamp: Date.now(),
    content,
    stopReason: content.some((p) => p.type === 'toolCall') ? 'toolUse' : 'stop',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    }
  };
}
function call(name: string, args: ToolCall['arguments']): ToolCall {
  return { type: 'toolCall', id: randomUUID(), name, arguments: args };
}
function scripted(
  next: (context: TranscriptContext) => Promise<AssistantMessage['content']> | AssistantMessage['content']
): StreamFn {
  return async (_model, ctx) => {
    const output = createAssistantMessageEventStream(),
      m = message(await next(ctx));
    output.push({ type: 'start', partial: { ...m, content: [] } });
    output.push({ type: 'done', reason: m.stopReason as 'stop' | 'toolUse', message: m });
    return output;
  };
}
const reply = [{ type: 'text' as const, text: 'script complete' }];
function wire(options: ConstructorParameters<typeof AgentRuntime>[4] = {}) {
  runtime = new AgentRuntime(projects, assets, service, (e) => events.push(e), options);
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'morpho-runtime-'));
  fixture = await responseFixture();
  projects = new ProjectService(join(root, 'config'));
  assets = new AssetService(projects);
  const opened = await projects.request({ type: 'create', parent: root, name: 'Studio' });
  if (!opened.ok) throw Error(opened.error.message);
  projectId = opened.value.project!.id;
  config = new ModelConfigService(projects.dataDirectory);
  const provider = config.change({
    type: 'provider',
    provider: { protocol: 'openai-responses', baseUrl: fixture.baseUrl, name: 'Fixture' }
  }).providers[0];
  profile = {
    id: randomUUID(),
    providerId: provider.id,
    modelId: 'fixture',
    kind: 'reasoning',
    contextWindow: 32000,
    maxOutputTokens: 1024,
    supportsReasoning: true,
    supportsVision: true,
    supportsToolResultImages: false,
    promptCacheMode: 'implicit',
    thinkingLevels: ['low']
  };
  config.change({ type: 'model', model: profile });
  config.change({ type: 'defaults', defaults: { ...config.read().defaults, chat: profile.id } });
  config.change({ type: 'network', network: { mode: 'direct' } });
  key = canary;
  events = [];
  service = new ModelService(
    config,
    async (input) =>
      input.type === 'credential'
        ? { kind: 'credential', status: key ? 'saved' : 'missing', key }
        : { kind: 'proxy', route: 'DIRECT' },
    () => {}
  );
  wire();
  sessionId = await session();
});
afterEach(async () => {
  await runtime.close(projectId);
  await projects.shutdown();
  await fixture.close();
  await rm(root, { recursive: true, force: true });
});

it('GR-07b lands topics at real free positions, honors section versions, coordinates and atomic undo',async()=>{
  const ws=p().workspace, sectionId=randomUUID(),deliveryId=randomUUID(), stackId=randomUUID();
  const group=(groupId:string,x:number,delivery=false)=>({type:'group' as const,kind:'section' as const,
    groupId,title:'Target',delivery:delivery?true as const:undefined,geometry:{...geometry,x,width:460,height:260}});
  const path=join(root,'stack.png');
  await sharp({create:{width:16,height:16,channels:3,background:'red'}}).png().toFile(path);
  const {asset}=await assets.publish(projectId,path,'stack.png','.morpho/snapshots');
  const imageId=randomUUID(),revisionId=randomUUID(),instances=[randomUUID(),randomUUID()];
  ws.execute({type:'batch',actions:[group(sectionId,1600),group(deliveryId,2200,true),
    {type:'group',kind:'stack',groupId:stackId,title:'Stack',geometry},
    {type:'create',kind:'image',objectId:imageId,revisionId,content:{version:1,title:'Reference',text:''},
      assets:[{role:'entry',assetId:asset.id}],inputs:[]},
    ...instances.map(instanceId=>({type:'place' as const,instanceId,objectId:imageId,geometry:{...geometry,x:-640}})),
    ...instances.map(instanceId=>({type:'organize' as const,instanceId,stackId,expectedRowVersion:1}))]});
  const topic=(title:string,more:Record<string,unknown>={})=>call('create_topic',{title,text:'Details',...more});
  let step=0;
  wire({streamFn:scripted(()=>{
    if(++step===1)return [call('list_workspace',{scope:'sections'}),topic('first'),topic('second'),topic('exact',{x:10,y:-40}),
      topic('inside',{sectionId,expectedSectionVersion:1}),topic('native',{sectionId:deliveryId,expectedSectionVersion:1})];
    if(step===2) {
      ws.execute({type:'batch',actions:[{type:'updateGroup',groupId:sectionId,title:'Changed',expectedRowVersion:2}]});
      return [topic('stale',{sectionId,expectedSectionVersion:1}),topic('full',{sectionId,expectedSectionVersion:3}),
        topic('missing',{sectionId:randomUUID(),expectedSectionVersion:1}),topic('half',{x:10}),
        topic('outside',{sectionId,expectedSectionVersion:3,x:0,y:0})];
    }
    return reply;
  })});
  await req({type:'send',projectId,sessionId,workPoint:{x:210,y:145},draft:{text:'Create distinct topics',refs:[]}});
  expect((await settled()).status).toBe('completed');
  const nodes=ws.canvas().nodes.filter(n=>n.kind==='topic');
  expect(nodes).toHaveLength(5);
  const find=(title:string)=>nodes.find(n=>n.content.title===title)!;
  expect(find('exact').geometry).toMatchObject({x:10,y:-40});
  expect(find('inside').sectionId).toBe(sectionId);
  expect(find('native')).toMatchObject({sectionId:deliveryId,fixedRevisionId:null});
  const a=find('first').geometry,b=find('second').geometry;
  const separate=(a:typeof geometry,b:typeof geometry)=>Math.abs(a.x-b.x)>=260 || Math.abs(a.y-b.y)>=150;
  expect(separate(a,geometry)&&separate(b,geometry)&&separate(a,b)).toBe(true);
  expect(b.order).toBeGreaterThan(a.order);
  expect((await view()).entries.filter(e=>e.role==='toolResult'&&e.isError)).toHaveLength(5);
  ws.execute({type:'undo'}); // rename
  ws.execute({type:'undo'});
  expect(ws.canvas().nodes.some(n=>n.instanceId===find('native').instanceId)).toBe(false);
  expect(ws.canvas().contents.some(c=>c.objectId===find('native').objectId)).toBe(false);
});

it('P19-02/P19-06 saves real directions, validates references and protects consumers during cleanup',async()=>{
  const [source,original,instance]=Array.from({length:3},()=>randomUUID());
  const local=join(root,'reference.png');
  await writeFile(local,await sharp({create:{width:24,height:18,channels:3,background:'#35554a'}}).png().toBuffer());
  const imported=await assets.publish(projectId,local,'reference.png','sources');
  p().workspace.execute({type:'batch',actions:[
    {type:'create',kind:'image',objectId:source,revisionId:original,content:{version:1,title:'真实参考',text:''},
      assets:[{assetId:imported.asset.id,role:'original'}],inputs:[]},
    {type:'place',objectId:source,instanceId:instance,geometry}
  ]});
  const names=['可清理方向','曾摆放方向','被内容引用方向','会话材料方向','隐藏方向','待图详情'];
  const directions=names.map((title,i)=>({title,summary:'方案 '+i,text:'可检索依据 token-routes-'+i,
    ...(i===5 ? {attachments:[{revisionId:original,purpose:'参考材质'}]} : {})}));
  const draftRef:ExplicitAiRef={key:source,kind:'image',objectId:source,revisionId:original,instanceId:instance,
    title:'真实参考',isFixedRevision:false,assetId:imported.asset.id};
  let step=0;
  wire({streamFn:scripted(()=>{
    step++;
    if (step===1) return [
      call('create_topic',{...create,title:'定向研究简报'}),
      call('create_exploration',{title:'本轮真实样品盘',sources:[original],directions}),
      call('create_exploration',{title:'虚假引用',sources:[randomUUID()],directions})
    ];
    return reply;
  })});
  const runId=await send('讨论并制作简报，再给出多方向', [draftRef]);
  expect((await settled()).status).toBe('completed');
  const batch=p().workspace.canvas().exploration?.[0];
  expect(batch).toMatchObject({title:'本轮真实样品盘',sessionId,runId,sourceAvailable:true,
    sources:[original],anchor:{kind:'instance',id:instance}});
  expect((await view()).entries).toEqual(expect.arrayContaining([
    expect.objectContaining({tool:'create_exploration',explorationId:batch?.id,isError:false}),
    expect.objectContaining({tool:'create_exploration',isError:true})]));
  const items=batch!.items;
  expect(items).toHaveLength(6);
  expect(items[5].attachments).toEqual([expect.objectContaining({objectId:source,revisionId:original,purpose:'参考材质'})]);
  expect(p().workspace.revision(items[5].originalRevisionId).inputs).toEqual([
    {revisionId:original,purpose:'参考材质',intent:'sourced_from',media:[{assetId:items[5].attachments[0].assetId,preview:0}]}]);
  expect(p().workspace.canvas().nodes).toHaveLength(2);
  expect(p().workspace.canvas().contents.filter(c=>c.explorationOnly)).toHaveLength(6);
  expect(p().db.prepare('SELECT id FROM discoverable_objects').all()).toHaveLength(2);
  const hit=await runtime.search.request({projectId,category:'exploration',query:'token-routes-2'},true);
  expect(hit.hits).toContainEqual(expect.objectContaining({target:expect.objectContaining({
    batchId:batch!.id,objectId:items[2].objectId,revisionId:items[2].originalRevisionId
  })}));
  const place=async (i:number)=>{
    expect(await projects.request({type:'explore',projectId,batchId:batch!.id,command:{action:'place',at:{x:500,y:20},
      items:[{objectId:items[i].objectId,rowVersion:1}]}})).toMatchObject({ok:true});
    return p().workspace.canvas().nodes.find(n=>n.objectId===items[i].objectId)!;
  };
  await place(1);
  p().workspace.execute({type:'undo'});
  const hidden=await place(4);
  p().workspace.execute({type:'batch',actions:[
    {type:'organize',instanceId:hidden.instanceId,expectedRowVersion:1,hidden:true},
    {type:'create',kind:'topic',objectId:randomUUID(),revisionId:randomUUID(),content:{version:1,title:'消费者',text:''},
      assets:[],inputs:[{revisionId:items[2].originalRevisionId,purpose:'派生',intent:'derived_from'}]}
  ]});
  const referenced:ExplicitAiRef={key:items[3].objectId,kind:'topic',objectId:items[3].objectId,revisionId:items[3].originalRevisionId,
    title:names[3],isFixedRevision:false};
  await req({type:'draft',projectId,sessionId,draft:{text:'继续评估',refs:[referenced]}});
  const clean=(preview:boolean)=>assets.request({type:'cleanExploration',projectId,batchId:batch!.id,preview});
  const expected=[{name:names[0]},{name:names[1],error:'曾放上画布'},{name:names[2],error:'其他内容或历史修订正在引用'},
    {name:names[3],error:'会话或草稿已引用'},{name:names[4],error:'曾放上画布'},{name:names[5]}];
  expect(await clean(true)).toMatchObject({ok:true,value:{outcomes:expected}});
  expect(p().workspace.canvas().exploration![0].items).toHaveLength(6);
  expect(await clean(false)).toMatchObject({ok:true,value:{outcomes:expected}});
  expect((await runtime.search.request({projectId,category:'exploration',query:'可清理方向'})).hits).toEqual([]);
  expect(await assets.request({type:'restoreTrash',projectId,id:items[0].objectId})).toMatchObject({ok:true});
  expect(p().workspace.canvas().exploration![0].items[0]).toMatchObject({objectId:items[0].objectId,originalRevisionId:items[0].originalRevisionId});
  await req({type:'delete',projectId,sessionId});
  expect(p().workspace.canvas().exploration![0]).toMatchObject({id:batch!.id,sessionId,runId,sourceAvailable:false});
  expect(entries(p().db,sessionId)).toEqual([]);
  expect(p().db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(fixture.requests).toHaveLength(0);
});

it('PM-15 migrates a populated Schema 11 database and retains only referenced session facts on delete', async () => {
  const path = join(root, 'migration.sqlite');
  const db = new DatabaseSync(path);
  try {
    db.exec(initialSchema + 'PRAGMA user_version=1;');
    await migrate(db, projectMigrations.filter(m => m.version <= 11), path + '.backup');
    const old = randomUUID(), run = randomUUID(), unrelated = randomUUID(), operationId = randomUUID();
    const asset = randomUUID(), object = randomUUID(), revision = randomUUID(), memory = randomUUID();
    db.prepare('INSERT INTO project VALUES(?,?)').run(projectId,'Schema 11 fixture');
    db.prepare('INSERT INTO assets VALUES(?,?,?,?,?,?)').run(asset, 'sources/plan.md', 'snapshot', 'text/markdown', 20, '1'.repeat(64));
    db.exec('BEGIN');
    db.prepare("INSERT INTO objects(id,kind,head_revision_id,row_version,active) VALUES(?,'topic',?,1,1)").run(object,randomUUID());
    db.prepare("INSERT INTO revisions VALUES(?,?,?)").run(revision,object,JSON.stringify({version:1,title:'Excerpt',text:'Confirmed'}));
    db.prepare('INSERT INTO revision_excerpts VALUES(?,?,NULL,NULL,?,?)').run(revision,asset,'plan.md',JSON.stringify({
      kind:'text',from:{unit:1,offset:0},to:{unit:1,offset:8}
    }));
    db.prepare('INSERT INTO sessions(id,projectId,name,updated,selected) VALUES(?,?,?,?,1)').run(old, projectId, '新会话', 1);
    for (const id of [run, unrelated]) db.prepare("INSERT INTO runs(id,sessionId,started,status) VALUES(?,?,1,'completed')").run(id,old);
    append(db,old,run,{message:{role:'user',timestamp:1,content:'Confirmed · private remainder'}});
    append(db,old,unrelated,{message:{role:'user',timestamp:2,content:'Unrelated history'}});
    db.prepare('INSERT INTO compaction_checkpoints VALUES(?,?,?,?)').run(old,1,'Private summary',profile.id);
    db.prepare(`INSERT INTO memory_revisions(id,project_id,version,content,actor,source_kind,source_session_id,source_seq,source_run_id,source_excerpt,created_at)
      VALUES(?,?,1,'Confirmed','user','ui_explicit',?,1,?,'Confirmed',1)`).run(memory,projectId,old,run);
    db.prepare("INSERT INTO revision_memory_refs(revision_id,memory_revision_id,memory_version,coverage,session_id,run_id) VALUES(?,?,1,'full',?,?)").run(revision,memory,old,run);
    db.prepare('UPDATE objects SET head_revision_id=? WHERE id=?').run(revision,object);
    db.exec('COMMIT');
    db.prepare('INSERT INTO image_operations(id,projectId,sessionId,runId,status,plan) VALUES(?,?,?,?,?,?)').run(operationId,projectId,old,run,'approved',JSON.stringify({
      prompt:'Fixture output',parameters:{profileId:profile.id,ratio:'1:1',resolution:'1K',count:1},refs:[],review:false
    }));
    const slot = randomUUID(), attempt = randomUUID();
    db.prepare('INSERT INTO image_slots(id,operationId,position) VALUES(?,?,0)').run(slot,operationId);
    db.prepare("INSERT INTO image_attempts(id,slotId,identity,taskId,remote,assetId,objectId,revisionId,instanceId) VALUES(?,?,?,?,'succeeded',?,?,?,?)")
      .run(attempt,slot,'fixture','task-original',asset,object,revision,randomUUID());
    db.prepare('INSERT INTO image_results VALUES(?,0,?,?,?)').run(attempt,asset,object,revision);
    db.prepare("INSERT INTO search_documents VALUES('fixed','indexed',NULL,'complete')").run();
    const tables = ['objects','revision_excerpts','memory_revisions','revision_memory_refs','search_documents','image_attempts','image_results'];
    const snapshot = () => tables.map(table => db.prepare('SELECT * FROM ' + table).all());
    const before = snapshot(), history = entries(db,old);
    Object.assign(before[tables.indexOf('image_attempts')][0], { stem: null, finalDigest: null, finalFormat: null });
    await migrate(db,projectMigrations,path + '.backup');
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(18);
    expect(snapshot()).toEqual(before);
    expect(entries(db,old)).toEqual(history);
    expect(db.prepare('SELECT named FROM sessions WHERE id=?').get(old)?.named).toBe(1);
    expect(() => db.prepare('DELETE FROM session_entries WHERE sessionId=? AND seq=2').run(old)).toThrow('Immutable');
    const { deleteSession, listSessions } = await import('./store');
    deleteSession(db,projectId,old);
    check(db);
    expect(snapshot()).toEqual(before);
    expect(db.prepare('SELECT deleted,selected FROM sessions WHERE id=?').get(old)).toMatchObject({ deleted:1, selected:0 });
    expect(db.prepare('SELECT id FROM runs WHERE sessionId=?').all(old)).toEqual([{ id:run }]);
    expect(entries(db,old)).toEqual([]);
    expect(checkpoint(db,old)).toBeNull();
    expect(listSessions(db)).toMatchObject([{ name:'新会话', selected:1 }]);
  } finally { db.close(); }
});

it('PM-15 isolates management, draft and active jobs, and removes deleted history from later requests', async () => {
  const a = { projectId, sessionId };
  await req({ ...a, type:'rename', name:'新会话' });
  fixture.setMode('gate');
  const runId = await send('Deleted turn secret');
  await expect.poll(() => fixture.requests.length).toBe(1);
  expect(await runtime.request({ ...a, type:'delete' })).toMatchObject({ kind:'sessionError', code:'busy' });
  const b = { projectId, sessionId: await session() };
  const draft = { text:'独立 Draft B', refs:[] };
  await req({ ...b, type:'draft', draft });
  await req({ ...b, type:'settings', modelId:profile.id, thinking:'low' });
  await req({ ...b, type:'position', position:{ scroll:{ bottom:false, top:28 } } });
  expect(await req({ projectId, type:'list' })).toMatchObject({ selected:b.sessionId,
    items:expect.arrayContaining([expect.objectContaining({ id:sessionId, running:true })]) });
  fixture.setMode('normal');
  fixture.release();
  await settled();
  expect((await view()).session.name).toBe('新会话');
  const explicit = await runtime.memory.request({ ...a, type:'recordExplicit', expectedVersion:0,
    seq:1, runId, appendText:'保留已确认事实', summary:'确认事实' });
  expect(explicit).toMatchObject({ ok:true });
  const deleted = await req({ ...a, type:'delete' });
  expect(deleted).toMatchObject({ selected:b.sessionId, items:[{ id:b.sessionId }] });
  for (const type of ['get','select','compact','delete'] as const)
    expect(await runtime.request({ ...a, type })).toMatchObject({ kind:'sessionError' });
  expect((await view(b.sessionId)).session).toMatchObject({ draft, modelId:profile.id, thinking:'low', position:{scroll:{top:28}} });
  await send('Independent test', [], b.sessionId);
  await settled(b.sessionId);
  const wire = JSON.stringify(fixture.requests.at(-1)?.body);
  expect(wire).toContain('保留已确认事实');
  expect(wire).not.toContain('Deleted turn secret');
  expect(await req({ ...b, type:'delete' })).toMatchObject({ items:[{ name:'新会话' }] });
  check(p().db);
});

it('PM-15 captures first-step model and thinking together while preparation is awaiting credentials', async () => {
  const id = { projectId, sessionId };
  const alternative = { ...profile, id:randomUUID(), modelId:'alternative fixture', thinkingLevels:['high' as const] };
  config.change({type:'model',model:alternative});
  await req({ ...id, type:'settings', modelId:profile.id, thinking:'low' });
  const connect = service.connection.bind(service);
  let release!: () => void;
  let prepared!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { prepared = resolve; });
  service.connection = async (...args) => {
    const result = await connect(...args);
    prepared();
    await wait;
    return result;
  };
  fixture.tool('read_workspace',{});
  const starting = send('Model switch while preparing');
  try {
    await ready;
    await req({ ...id, type:'settings', modelId:alternative.id, thinking:'high' });
  } finally { release(); }
  await starting;
  expect(await settled()).toMatchObject({status:'completed'});
  expect(fixture.requests.map(r => [r.body?.model,r.body?.reasoning?.effort])).toEqual([
    [profile.modelId,'low'],[alternative.modelId,'high']
  ]);
});


it('GR-02 binds proposals, HTML and exploration to the selected frozen bytes for each use', async () => {
  const grs=await imageFixture();
  const provider=config.change({type:'provider',provider:{protocol:'grsai',name:'Images',baseUrl:grs.origin}}).providers.at(-1)!;
  const id=randomUUID();
  config.change({type:'model',model:{kind:'image',id,modelId:'gpt-image-2.6',providerId:provider.id,edits:true,maxReferences:2,
    ratios:['1:1'],resolutions:['1K'],mask:null,outpaint:null}});
  config.change({type:'defaults',defaults:{...config.read().defaults,image:id,ratio:'1:1',resolution:'1K'}});
  const images=new ImageService(projects,assets,service,()=>{},grs.origin,30);
  try {
    const color=(background:string,width:number)=>sharp({create:{width,height:64,channels:3,background}}).png().toBuffer();
    const red=await color('red',88),blue=await color('blue',123);
    const original=join(root,'original.png');
    await writeFile(original,red);
    const imported=await assets.publish(projectId,original,'original.png','sources');
    const file=(await assets.scan(projectId)).find(f=>f.assetId===imported.asset.id)!;
    const objectId=randomUUID(),revisionId=randomUUID(),live=randomUUID(),fixed=randomUUID();
    const {workspace,db}=p();
    workspace.execute({type:'batch',actions:[
      {type:'create',kind:'image',objectId,revisionId,assets:[{assetId:imported.asset.id,role:'original'}],
        files:[{fileId:file.id,role:'original'}],inputs:[],content:{version:1,title:'色卡',text:''}},
      {type:'place',objectId,instanceId:live,geometry}
    ]});
    await placeEvolution(p(),assets,{type:'placeEvolution',projectId,objectId,revisionId,instanceId:fixed,historical:true,geometry});
    const path=join(p().info.path,file.path);
    await writeFile(path,blue);
    await assets.scan(projectId);
    const base={objectId,revisionId,title:'色卡',kind:'image' as const};
    const picks=[{...base,key:'blue',instanceId:live,isFixedRevision:false,fileId:file.id,purpose:'主体'},
      {...base,key:'red',instanceId:fixed,isFixedRevision:true,assetId:imported.asset.id,purpose:'参考材质'}];
    const refs=picks.map(({key,purpose})=>({objectId,revisionId,purpose,refKey:key}));
    const propose=(refs:Record<string,string>[])=>call('propose_image',{prompt:'按图',refs,count:1,review:false});
    const region={x:2,y:4,width:16,height:8};
    const directions=[{title:'A',summary:'色卡',text:'验证',attachments:refs.map(({revisionId,purpose,refKey})=>({revisionId,purpose,refKey}))},{title:'B',summary:'保留另一份来源',text:'红色附图',attachments:[{revisionId,refKey:'red',purpose:'参考材质'}]}];
    for(const reverse of [false,true]) {
      const sid=await session();
      let step=0;
      wire({images,streamFn:scripted(ctx=>{
        const results=ctx.messages.filter(m=>m.role==='toolResult');
        switch(step++) {
          case 0: return [propose([{objectId,revisionId,purpose:'主体'}]),call('read_workspace',{html:true})];
          case 1: return [
            ...(reverse?refs:refs.slice().reverse()).map(({refKey})=>call('read_image',{objectId,revisionId,refKey,mode:'detail'})),
            call('read_image',{refKey:'blue',mode:'region',region}),
            call('read_image',{refKey:'blue',mode:'region',region:{...region,x:20}})];
          case 2: {
            const seen=results.slice(-2).map(m=>(m.details as {refKey:string}).refKey);
            return [propose([{...refs[0],purpose:refs[1].purpose}]),propose([refs[0],refs[0]]),
              call('create_topic',{...create,sources:[revisionId]}),
              call('create_topic',{...create,sources:seen}),
              call('create_exploration',{title:'配色',sources:['blue'],directions}),
              call('save_html_delivery',{title:'色板',html:'<body><section data-morpho-page><img src="b.png"><img src="r.png"></section></body>',
                attachments:[{id:revisionId,refKey:'blue',path:'b.png'},{id:revisionId,refKey:'red',path:'r.png'}]})];
          }
          case 3: return [propose(reverse ? refs.slice().reverse() : refs)];
          default: return reply;
        }
      })});
      const runId=await send('制作色板',reverse ? picks.slice().reverse() : picks,sid);
      const run=await settled(sid);
      const history=entries(db,sid);
      const tools=history.flatMap(e=>e.message.role==='toolResult'?[e.message]:[]);
      expect(tools.map(m=>m.isError),JSON.stringify(tools.map(m=>m.content[0]))).toEqual(
        [true,false,false,false,false,false,true,true,true,false,false,false,false]);
      expect(run.status).toBe('awaiting_approval');
      const frozen=history[0].inputs!;
      const pair=refs.map(r=>({...r,assetId:frozen.find(f=>f.purpose===r.purpose)!.assetId!}));
      const ordered=reverse ? pair.slice().reverse() : pair;
      expect(tools[0].content[0]).toMatchObject({text:expect.stringContaining('refKey')});
      expect(tools[6].content[0]).toMatchObject({text:expect.stringContaining('用途')});
      expect(tools[7].content[0]).toMatchObject({text:expect.stringContaining('重复')});
      const op=db.prepare('SELECT * FROM image_operations WHERE runId=?').get(runId)!;
      expect(JSON.parse(String(op.plan)).refs).toMatchObject(ordered.map(r=>({...r,
        sha256:createHash('sha256').update(r.refKey==='blue'?blue:red).digest('hex')})));
      const [direction,second]=workspace.canvas().exploration!.find(b=>b.runId===runId)!.items;
      expect(workspace.revision(second.originalRevisionId).inputs).toMatchObject([
        {revisionId,purpose:'主体',media:[{assetId:pair[0].assetId}]},
        {revisionId,purpose:'参考材质',media:[{assetId:pair[1].assetId,preview:0}]}]);
      const again=await freezeInputs(p(),assets,direction.attachments.map(a=>({...a,key:a.assetId,
        kind:'image',isFixedRevision:true,previewRevisionId:direction.originalRevisionId})),true,()=>{});
      expect(again.inputs.map(i=>i.assetId)).toEqual(pair.map(i=>i.assetId));
      expect(direction.attachments)
        .toMatchObject(pair.map(r=>({assetId:r.assetId,revisionId,purpose:r.purpose})));
      const topic=workspace.canvas().nodes.find(n=>n.content.title===create.title)!;
      expect(topic.inputs).toMatchObject([{revisionId,media:[{assetId:pair[0].assetId,region},{assetId:pair[0].assetId,region:{...region,x:20}}]}]);
      const html=workspace.revision(String((tools.at(-2)!.details as {revisionId:string}).revisionId));
      for(const [path,bytes] of [['b.png',blue],['r.png',red]] as const) {
        const assetId=html.assets.find(a=>a.role==='attachment:'+path)!.assetId;
        expect(await readFile((await assets.source(projectId,{kind:'asset',id:assetId})).path)).toEqual(bytes);
        expect(html.inputs.some(i=>i.revisionId===revisionId && i.media?.some(m=>m.assetId===assetId))).toBe(true);
      }
      expect(grs.posts).toHaveLength(Number(reverse));
      expect(await images.request({type:'approve',projectId,operationId:String(op.id),parameters:{profileId:id,count:1,ratio:'1:1',resolution:'1K'}})).toMatchObject({kind:'images'});
      await expect.poll(()=>db.prepare('SELECT COUNT(*) AS n FROM image_results').get()?.n).toBe(Number(reverse)+1);
      expect(grs.posts.at(-1)!.images).toEqual((reverse?[red,blue]:[blue,red]).map(b=>'data:image/png;base64,'+b.toString('base64')));
      expect(JSON.parse(String(db.prepare('SELECT approved FROM image_operations WHERE id=?').get(op.id)!.approved)).refs).toMatchObject(ordered);
    }
    const sid=await session();
    let step=0;
    wire({images,streamFn:scripted(async ctx=>{
      const results=ctx.messages.filter(m=>m.role==='toolResult');
      if (step++===0) return [call('read_object',{objectId}),propose([{objectId,revisionId,purpose:'主体'}]),
        call('read_image',{objectId,mode:'detail'})];
      if (step===2) {
        await writeFile(path,red);
        return [propose([{objectId,revisionId,purpose:'主体'}]),call('read_image',{objectId,mode:'region',region}),
          call('read_image',{objectId,mode:'region',region:{...region,x:20}})];
      }
      if (step===3) return [propose(results.slice(-2).map(m=>({objectId,revisionId,purpose:'参考局部',refKey:(m.details as {refKey:string}).refKey})))];
      return reply;
    })});
    const runId=await send('按区域参考',[],sid);
    expect((await settled(sid)).status).toBe('awaiting_approval');
    const reads=entries(db,sid).flatMap(e=>e.message.role==='toolResult'?[e.message]:[]);
    expect(reads[1].isError).toBe(true);
    expect(reads[3].content[0]).toMatchObject({text:expect.stringContaining('已改变')});
    const op=db.prepare('SELECT id,plan FROM image_operations WHERE runId=?').get(runId)!;
    const regions=[region,{...region,x:20}];
    const plan=JSON.parse(String(op.plan));
    expect(plan.refs).toMatchObject(regions.map(region=>({region,sha256:createHash('sha256').update(red).digest('hex')})));
    expect(grs.posts).toHaveLength(2);
    expect(await images.request({type:'approve',projectId,operationId:String(op.id),parameters:{profileId:id,count:1,ratio:'1:1',resolution:'1K'}})).toMatchObject({kind:'images'});
    await expect.poll(()=>grs.posts.length).toBe(3);
    expect(grs.posts[2].images).toEqual(Array(2).fill('data:image/png;base64,'+red.toString('base64')));
    for (const r of regions) expect(grs.posts[2].prompt).toContain(JSON.stringify(r));
    await expect.poll(()=>db.prepare('SELECT COUNT(*) AS n FROM image_results').get()?.n).toBe(3);
    const last=db.prepare('SELECT * FROM image_results ORDER BY rowid DESC LIMIT 1').get()!;
    expect(workspace.revision(String(last.revisionId)).inputs).toEqual([{revisionId,purpose:'参考局部',intent:'directed_edit'}]);
    const result=await projects.request({type:'details',projectId,objectId:String(last.objectId),revisionId:String(last.revisionId)});
    expect(result).toMatchObject({value:{details:{generation:{references:regions.map(region=>({revisionId,region,purpose:'参考局部'}))}}}});
  } finally { await images.pause(p()); await grs.close(); }
}, 30000);

it('GR-02 uses the actual head after manual edits, Agent edits and undo branches',async()=>{
  const ws=p().workspace, objectId=randomUUID(), v1=randomUUID(), v2=randomUUID();
  ws.execute({type:'batch',actions:[{type:'create',objectId,revisionId:v1,kind:'topic',content:{version:1,title:'V1',text:''},assets:[],inputs:[]}]});
  ws.execute({type:'batch',actions:[{type:'editText',objectId,revisionId:v2,expectedRowVersion:1,title:'V2'}]});
  let step=0;
  wire({streamFn:scripted(()=>step++?reply:[call('edit_topic',{objectId,revisionId:v2,expectedRowVersion:2,title:'V3',text:'Agent'})])});
  await send('改字',[{key:'v2',objectId,revisionId:v2,isFixedRevision:false,kind:'topic',title:'V2'}]);
  await settled();
  expect(ws.object(objectId).rowVersion).toBe(3);
  const v3=ws.object(objectId).headRevisionId;
  const delivered=ws.revision(v3).memoryRef;
  expect(delivered).toMatchObject({sessionId,memoryVersion:0,coverage:'empty'});
  const v4=randomUUID();
  ws.execute({type:'batch',actions:[{type:'editText',objectId,revisionId:v4,expectedRowVersion:3,title:'V4'}]});
  expect(await projects.request({type:'details',projectId,objectId,revisionId:v4})).toMatchObject({
    value:{details:{memoryRef:delivered,memorySourceRevisionId:v3,upstream:[{revisionId:v3}]}}});
  ws.execute({type:'undo'});
  expect(ws.revision(v3).inputs).toEqual([{revisionId:v2,purpose:'previous_revision',intent:'derived_from'}]);
  ws.execute({type:'undo'});
  const branch=randomUUID();
  ws.execute({type:'batch',actions:[{type:'editText',objectId,revisionId:branch,expectedRowVersion:ws.object(objectId).rowVersion,title:'V3b'}]});
  const result=await projects.request({type:'evolution',projectId});
  if (!result.ok) throw Error(result.error.message);
  expect(result.value.evolution!.edges.map(e=>[e.revisionId,e.targetId])).toEqual(expect.arrayContaining([[v1,v2],[v2,v3],[v2,branch]]));
  expect((await projects.request({type:'details',projectId,objectId,revisionId:v3}))).toMatchObject({value:{details:{upstream:[{revisionId:v2}]}}});
});

it.each(['review','stop','new-task','generate-only','material-reference'] as const)('PM-08 durable proposal and conditional Pi continuation: %s',async mode=>{
  const grs=await imageFixture();
  const imageModel=config.change({type:'provider',provider:{protocol:'grsai',name:'Images',baseUrl:grs.origin}}).providers.at(-1)!;
  const id=randomUUID(),alt=randomUUID();
  const model={kind:'image' as const,id,modelId:'gpt-image-2.6',providerId:imageModel.id,edits:true,maxReferences:2,ratios:['1:1','16:9'],resolutions:['1K'],mask:null,outpaint:null};
  config.change({type:'model',model});config.change({type:'model',model:{...model,id:alt,modelId:'nano-banana-2.1',resolutions:['2K']}});
  config.change({type:'defaults',defaults:{...config.read().defaults,image:id,ratio:'1:1',resolution:'1K'}});
  const images=new ImageService(projects,assets,service,()=>{},grs.origin,30);
  let steps=0;
  const explicit:import('../../shared/projects').ObjectAiRef[]=[];
  const withReference = mode==='generate-only' || mode==='material-reference';
  const purpose = mode==='material-reference' ? '参考材质' : '主体';
  const classification = {role:'使用场景',round:'V2',...(mode==='generate-only' && {route:'模块化'})};
  const sourceGeometry={...geometry,x:6200,y:-900};
  if(withReference){
    const file=join(p().info.path,'mutable.png');await writeFile(file,grs.bytes);
    const item=(await assets.scan(projectId))[0],objectId=randomUUID(),revisionId=randomUUID(),instanceId=randomUUID();
    p().workspace.execute({type:'batch',actions:[
      {type:'create',objectId,revisionId,kind:'image',content:{version:1,title:'水壶',text:''},assets:[],inputs:[],
        files:[{fileId:item.id,role:'original'}],attributes:{route:'轻便',starred:true}},
      {type:'place',instanceId:randomUUID(),objectId,geometry},
      {type:'place',instanceId,objectId,geometry:sourceGeometry}
    ]});
    explicit.push({key:objectId,objectId,revisionId,instanceId,kind:'image',title:'水壶',purpose,fileId:item.id,isFixedRevision:false});
  }
  const imageArgs={prompt:'检查生成外壳',refs:explicit.map(({objectId,revisionId})=>({objectId,revisionId,purpose})),count:1,
    review:!withReference, ...(withReference && {output:'deliverable',classification})};
  wire({images,streamFn:scripted(ctx=>{
    steps++;
    if(steps===1)return [call('propose_image',imageArgs),call('create_topic',create)];
    if(mode==='review'&&steps===2){
      const object=p().db.prepare('SELECT objectId FROM image_results').get();
      expect(object).toBeTruthy();expect(JSON.stringify(ctx.messages.at(0))).not.toContain('propose_image');
      return [call('read_image',{objectId:String(object!.objectId),mode:'overview'})];
    }
    return reply;
  })});
  try{
    const runId=await send('按我的指令生成',explicit);expect((await settled()).status).toBe('awaiting_approval');
    const op=p().db.prepare('SELECT * FROM image_operations').get()!;
    const history=entries(p().db,sessionId);
    expect(history.some(e=>e.message.role==='toolResult'&&e.message.toolName==='propose_image'&&!e.message.isError)).toBe(true);
    expect(p().workspace.state().objects).toHaveLength(explicit.length);expect(grs.posts).toHaveLength(0);
    if(withReference){
      await writeFile(join(p().info.path,'mutable.png'),'changed');const path=p().info.path;
      await images.pause(p());await runtime.close(projectId);await projects.request({type:'open',path,expectedId:projectId});images.resume(p());
    }
    if(mode==='stop')await req({type:'stop',sessionId,projectId,runId});
    if(mode==='new-task'){await send('新的任务');await settled();}
    const approved={type:'approve' as const,projectId,operationId:String(op.id),parameters:{profileId:alt,count:1,ratio:'16:9',resolution:'2K'}};
    const responses=await Promise.all([images.request(approved),images.request(approved)]);
    expect(responses.every(r=>r.kind==='images')).toBe(true);
    await expect.poll(()=>p().db.prepare('SELECT COUNT(*) AS n FROM image_results').get()?.n).toBe(1);
    expect(grs.posts).toHaveLength(1);expect(grs.posts[0]).toMatchObject({model:'nano-banana-2.1',aspectRatio:'16:9',imageSize:'2K'});
    if(withReference){
      expect(grs.posts[0].images).toEqual(['data:image/png;base64,'+grs.bytes.toString('base64')]);
      const nodes=p().workspace.canvas().nodes;
      expect(nodes.find(n=>n.objectId!==explicit[0].objectId)?.primaryAsset?.path).toMatch(/^deliverables\//);
      expect(nodes.find(n=>n.objectId!==explicit[0].objectId)?.attributes).toEqual(classification);
      expect(nodes.find(n=>n.instanceId===explicit[0].instanceId)?.geometry).toEqual(sourceGeometry);
      expect(nodes.find(n=>n.objectId!==explicit[0].objectId)?.geometry).toMatchObject({
        x:sourceGeometry.x+sourceGeometry.width+32,y:sourceGeometry.y
      });
    }
    expect(p().workspace.state().revisions.find(r=>r.memoryRef)?.memoryRef).toMatchObject({sessionId,runId});
    if(mode==='review'){
      await expect.poll(()=>steps).toBe(3);await settled();
      expect(entries(p().db,sessionId).some(e=>e.imageObservation===op.id)).toBe(true);
      expect(entries(p().db,sessionId).some(e=>e.message.role==='toolResult'&&e.message.toolName==='read_image'&&e.pixels?.length)).toBe(true);
    }else expect(steps).toBe(mode==='new-task'?2:1);
  }finally{await images.pause(p());await grs.close();}
});

it.each(['pending', 'cancelled', 'approved'] as const)('F01: compacts past a durable %s image proposal', async (status) => {
  const grs = await imageFixture();
  const provider = config.change({ type: 'provider', provider: { protocol: 'grsai', name: 'Images', baseUrl: grs.origin } }).providers.at(-1)!;
  const profileId = randomUUID();
  config.change({ type: 'model', model: { kind: 'image', id: profileId, modelId: 'gpt-image-2.6', providerId: provider.id,
    edits: true, maxReferences: 2, ratios: ['1:1'], resolutions: ['1K'], mask: null, outpaint: null } });
  config.change({ type: 'defaults', defaults: { ...config.read().defaults, image: profileId } });
  const images = new ImageService(projects, assets, service, () => {}, grs.origin, 30);
  wire({ images });
  try {
    fixture.tool('propose_image', { prompt: '生成一张样图', refs: [], count: 1, review: false });
    const runId = await send('image proposal');
    expect(await settled()).toMatchObject({ status: 'awaiting_approval' });
    const proposal = p().db.prepare('SELECT id FROM image_operations WHERE runId=?').get(runId)!;
    const operationId = String(proposal.id);
    const approve = async () => {
      expect((await images.request({ type: 'approve', projectId, operationId,
        parameters: { profileId, ratio: '1:1', resolution: '1K', count: 1 } })).kind).toBe('images');
      await expect.poll(() => p().db.prepare('SELECT COUNT(*) AS n FROM image_results').get()?.n).toBe(1);
    };
    if (status === 'cancelled') await images.request({ type: 'cancel', projectId, operationId });
    if (status === 'approved') await approve();
    await send('older ordinary turn');
    expect(await settled()).toMatchObject({ status: 'completed' });
    fixture.tool('read_workspace', {});
    const latest = await send('keep the latest complete tool pair');
    expect(await settled()).toMatchObject({ status: 'completed' });
    const raw = entries(p().db, sessionId);
    const compactSession = () => req({ type: 'compact', projectId, sessionId });
    await compactSession();
    expect(checkpoint(p().db, sessionId)?.through).toBe(raw.filter(entry => entry.runId !== latest).at(-1)?.seq);
    expect(entries(p().db, sessionId)).toEqual(raw);
    expect((await view()).runs.find(run => run.id === runId)?.status).toBe('awaiting_approval');
    expect(p().db.prepare('SELECT status FROM image_operations WHERE id=?').get(operationId)?.status).toBe(status);

    const path = p().info.path;
    expect((await runtime.close(projectId)).ok).toBe(true);
    await projects.request({ type: 'open', path, expectedId: projectId });
    await send('continue after reopen');
    expect(await settled()).toMatchObject({ status: 'completed' });
    const afterReopen = fixture.requests.at(-1)!.body!.input;
    const projected = JSON.stringify(afterReopen);
    expect(projected).toContain('前段会话摘要');
    expect(projected).toContain('keep the latest complete tool pair');
    expect(projected).not.toContain('older ordinary turn');
    expect(afterReopen.find(item => item.type === 'function_call_output')?.call_id)
      .toBe(afterReopen.find(item => item.type === 'function_call')?.call_id);
    expect(afterReopen.some(item => item.type === 'function_call_output')).toBe(true);
    if (status === 'pending') {
      expect(projected).toContain(operationId);
      const first = checkpoint(p().db, sessionId)!.through;
      await send('older long turn ' + 'x'.repeat(6500));
      expect(await settled()).toMatchObject({ status: 'completed' });
      await send('recent long turn ' + 'y'.repeat(6500));
      expect(await settled()).toMatchObject({ status: 'completed' });
      config.change({ type: 'model', model: { ...profile, contextWindow: 12_000 } });
      const requestCount = fixture.requests.length;
      await send('continue after automatic compaction');
      expect(await settled()).toMatchObject({ status: 'completed' });
      expect(checkpoint(p().db, sessionId)!.through).toBeGreaterThan(first);
      expect(fixture.requests.slice(requestCount)).toHaveLength(2);
      expect(JSON.stringify(fixture.requests.at(-1)!.body!.input)).toContain(operationId);
      config.change({ type: 'model', model: profile });
      expect(grs.posts).toHaveLength(0);
      await approve();
    } else {
      expect(projected).not.toContain(operationId);
    }
    if (status !== 'cancelled') {
      const result = p().db.prepare('SELECT objectId FROM image_results').get()!;
      fixture.tool('read_image', { objectId: result.objectId, mode: 'overview' });
      await req({ type: 'reviewImages', projectId, sessionId, operationId });
      expect(await settled()).toMatchObject({ status: 'completed' });
      expect(entries(p().db, sessionId).some(entry => entry.imageObservation === operationId)).toBe(true);
      expect(JSON.stringify(fixture.requests.at(-1)!.body!.input)).toContain('input_image');
    }
    expect(grs.posts).toHaveLength(status === 'cancelled' ? 0 : 1);
  } finally {
    await images.pause(p());
    await grs.close();
  }
});

it('routes native Pi calls through the configured proxy, streams before EOF, pairs real results and rejects truncated calls', async () => {
  const proxy = await httpProxy();
  try {
    config.change({ type: 'network', network: { mode: 'http', address: proxy.address } });
    fixture.tool('create_topic', create);
    fixture.setMode('gate');
    const id = await send();
    await expect.poll(() => events.find((e) => e.type === 'text')?.value).toBe('fixture ');
    expect((await view()).live?.reasoning).toContain('fixture reasoning');
    expect((await view()).runs[0].status).toBe('running');
    expect(p().workspace.canvas().nodes).toHaveLength(1);
    expect(fixture.requests[1].body?.input).toContainEqual(
      expect.objectContaining({
        type: 'function_call_output',
        call_id: 'call_1',
        output: expect.stringContaining('instances')
      })
    );
    expect(JSON.stringify(fixture.requests[1].body)).not.toContain('undoToken');
    fixture.release();
    expect(await settled()).toMatchObject({ id, status: 'completed' });
    const history = entries(p().db, sessionId);
    expect(history.map((e) => e.message.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant']);
    expect(history.at(-1)?.usage).toMatchObject({ input: 12, output: 5, reasoning: 0 });
    expect(proxy.targets.length).toBeGreaterThanOrEqual(2);
    fixture.tool('create_topic', create, true);
    await send('truncated');
    expect(await settled()).toMatchObject({ status: 'failed', reason: expect.stringContaining('protocol') });
    expect(p().workspace.canvas().nodes).toHaveLength(1);
    fixture.setMode('echo');
    await send('echo');
    await settled();
    expect(
      JSON.stringify(await view()) + JSON.stringify(events) + JSON.stringify(entries(p().db, sessionId))
    ).not.toContain(canary);
  } finally {
    await proxy.close();
  }
});

it('persists a real output-limit terminal with partial text and usage, and lets Pi block incomplete calls', async () => {
  fixture.setMode('length');
  fixture.setUsage({ input_tokens: 12, output_tokens: 1024, total_tokens: 1036 });
  const id = await send('reply in text');
  expect(await settled()).toMatchObject({ id, status: 'failed', reason: expect.stringContaining('输出 Token 上限') });
  expect((await view()).entries.at(-1)).toMatchObject({
    text: 'fixture cut off at', usage: { source: 'provider', input: 12, output: 1024, total: 1036 }
  });
  expect(entries(p().db, sessionId).at(-1)?.message).toMatchObject({ stopReason: 'length' });

  fixture.tool('create_topic', create);
  const toolRun = await send();
  expect(await settled()).toMatchObject({ id: toolRun, status: 'failed', reason: expect.stringContaining('length') });
  const [assistant, result] = entries(p().db, sessionId).filter(e => e.runId === toolRun).slice(1).map(e => e.message);
  expect(assistant).toMatchObject({ stopReason: 'length' });
  if (assistant.role !== 'assistant') throw Error('Expected an assistant reply');
  const toolCall = assistant.content.find(part => part.type === 'toolCall');
  expect(toolCall?.name).toBe('create_topic');
  expect(result).toMatchObject({ role: 'toolResult', toolCallId: toolCall?.id, isError: true,
    content: [{ type: 'text', text: expect.stringContaining('the response hit the output token limit') }]
  });
  expect(p().workspace.canvas().nodes).toHaveLength(0);
  expect(fixture.requests).toHaveLength(2);
});

it.each(['approval', 'cancel', 'storage', 'assistant-save'] as const)(
  'halts a sequential mixed batch at %s, preserving committed commands and explicit unexecuted results',
  async (mode) => {
    let requests = 0;
    const trigger = (role: string) =>
      p().db.exec(
        "CREATE TRIGGER fail_save BEFORE INSERT ON session_entries WHEN json_extract(NEW.payload,'$.message.role')='" +
          role +
          "' BEGIN SELECT RAISE(FAIL,'fixture write failure'); END"
      );
    if (mode === 'assistant-save') trigger('assistant');
    wire({
      streamFn: scripted(() => {
        requests++;
        return [
          call('create_topic', create),
          call(mode === 'approval' ? 'approval' : 'boundary', {}),
          call('create_topic', create)
        ];
      }),
      tools: (host) => [
        ...workspaceTools(host),
        {
          name: 'approval',
          tier: 2,
          label: 'fixture',
          description: 'fixture',
          parameters: { type: 'object' },
          async execute() {
            throw Error('must be blocked');
          }
        },
        {
          name: 'boundary',
          label: 'fixture',
          description: 'fixture',
          parameters: { type: 'object' },
          async execute() {
            if (mode === 'cancel') {
              const id = (await view()).live!.runId;
              await req({ type: 'stop', projectId, sessionId, runId: id });
            }
            if (mode === 'storage') trigger('toolResult');
            return { content: [{ type: 'text', text: 'boundary reached' }], details: {} };
          }
        }
      ]
    });
    await send();
    const last = await settled();
    expect(requests).toBe(1);
    const count = () => p().workspace.canvas().nodes.length;
    expect(count()).toBe(mode === 'assistant-save' ? 0 : 1);
    if (mode === 'storage' || mode === 'assistant-save') {
      expect((await view()).saveError).toBeTruthy();
      expect(last.status).toBe('failed');
      expect((await runtime.close(projectId)).ok).toBe(false);
      const rescue = await projects.request({ type: 'rescue', projectId, directory: root });
      if (!rescue.ok) throw Error();
      const data = await readFile(join(rescue.value.exportPath!, 'sessions.json'), 'utf8');
      expect(data).toContain(sessionId);
      expect(data).toContain('toolResult');
      p().db.exec('DROP TRIGGER fail_save');
      await req({ type: 'retrySave', projectId, sessionId });
      expect((await view()).runs.at(-1)?.status).toBe('failed');
      expect(count()).toBe(mode === 'assistant-save' ? 0 : 1);
    } else expect(last.status).toBe(mode === 'approval' ? 'awaiting_approval' : 'stopped');
    const results = entries(p().db, sessionId).filter((e) => e.message.role === 'toolResult');
    expect(results).toHaveLength(3);
    expect(results.at(-1)?.message).toMatchObject({ isError: true });
    expect(requests).toBe(1);
  }
);

it('admits one send per session, steers at a native step boundary and stops the matching stream only', async () => {
  fixture.setMode('gate');
  const second = await session();
  const both = await Promise.allSettled([send('one'), send('duplicate')]);
  const accepted = both.find((r) => r.status === 'fulfilled');
  expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  const other = await send('other', [], second);
  await expect.poll(() => events.filter((e) => e.type === 'text').length).toBe(2);
  await req({ type: 'steer', projectId, sessionId, runId: accepted!.value, text: 'follow-up only one' });
  await req({ type: 'stop', projectId, sessionId: second, runId: other });
  expect(await settled(second)).toMatchObject({ status: 'stopped' });
  fixture.setMode('normal');
  fixture.release();
  expect(await settled()).toMatchObject({ status: 'completed' });
  expect(fixture.requests).toHaveLength(3);
  expect(JSON.stringify(fixture.requests.at(-1)?.body)).toContain('follow-up only one');
  expect(JSON.stringify(await view(second))).not.toContain('follow-up only one');
  await send('new run', [], second);
  expect(await settled(second)).toMatchObject({ status: 'completed' });
  expect(await runtime.request({ type: 'stop', projectId, sessionId: second, runId: other })).toMatchObject({
    kind: 'sessionError',
    code: 'inactive'
  });
});

it('keeps concurrent stale object writes atomic, preserves revision sources and separates placement versions', async () => {
  const ws = p().workspace,
    objectId = randomUUID(),
    revisionId = randomUUID(),
    instanceId = randomUUID(),
    source = randomUUID(),
    sourceRev = randomUUID();
  ws.execute({
    type: 'batch',
    actions: [
      {
        type: 'create',
        objectId: source,
        revisionId: sourceRev,
        kind: 'topic',
        content: { version: 1, title: 'Source', text: 'kept' },
        assets: [],
        inputs: []
      },
      {
        type: 'create',
        objectId,
        revisionId,
        kind: 'topic',
        content: { version: 1, title: 'Topic', text: 'before' },
        assets: [],
        inputs: [{ revisionId: sourceRev, purpose: 'source', intent: 'sourced_from' }]
      },
      { type: 'place', objectId, instanceId, geometry }
    ]
  });
  const second = await session(),
    arrived = new Set<string>();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  wire({
    streamFn: scripted(async (ctx) => {
      const results = ctx.messages.filter((m) => m.role === 'toolResult');
      const who = ctx.messages.some((m) => m.role === 'user' && m.content === 'writer A') ? 'A' : 'B';
      if (!results.length) return [call('read_object', { objectId, instanceId })];
      if (results.length === 1) {
        arrived.add(who);
        if (arrived.size === 2) release();
        await gate;
        const edit = call('edit_topic', { objectId, revisionId, expectedRowVersion: 1, title: who, text: 'new' });
        return who === 'A'
          ? [
              edit,
              call('layout_canvas', {
                items: [{ instanceId, expectedRowVersion: 1, geometry: { ...geometry, x: 300 } }]
              })
            ]
          : [edit];
      }
      return reply;
    })
  });
  await Promise.all([send('writer A'), send('writer B', [], second)]);
  await Promise.all([settled(), settled(second)]);
  expect(ws.object(objectId).rowVersion).toBe(2);
  expect(ws.instance(instanceId)).toMatchObject({ rowVersion: 2, geometry: { x: 300 } });
  expect(ws.revision(ws.object(objectId).headRevisionId).inputs[0].revisionId).toBe(sourceRev);
  const all = [...entries(p().db, sessionId), ...entries(p().db, second)];
  expect(all.filter((e) => e.message.role === 'toolResult' && e.message.isError)).toHaveLength(1);
  expect(JSON.stringify(all)).toContain('已有新版');
  const fixedId = randomUUID();
  ws.execute({
    type: 'batch',
    actions: [{ type: 'place', objectId, instanceId: fixedId, fixedRevisionId: revisionId, geometry }]
  });
  let step = 0;
  wire({
    streamFn: scripted(() =>
      step++ === 0
        ? [call('edit_topic', { objectId, revisionId, expectedRowVersion: 2, title: 'bad', text: 'bad' })]
        : reply
    )
  });
  await send('edit fixed', [
    {
      key: 'fixed',
      objectId,
      instanceId: fixedId,
      revisionId,
      kind: 'topic',
      isFixedRevision: true,
      title: 'untrusted'
    }
  ]);
  expect(await settled()).toMatchObject({ status: 'completed' });
  expect(ws.object(objectId).rowVersion).toBe(2);
  expect(JSON.stringify(await view())).toContain('固定历史只读');
});

it('freezes explicit bytes and revision before admission, observes changing workspace facts and replays real bounded material', async () => {
  const ws = p().workspace,
    file = join(p().info.path, 'notes.md'),
    image = join(p().info.path, 'sample.png');
  await writeFile(file, 'First actual paragraph\n\nSecond actual paragraph');
  await sharp({ create: { width: 18, height: 12, channels: 3, background: '#2871bd' } })
    .png()
    .toFile(image);
  const docs = await assets.scan(projectId);
  const refs: import('../../shared/projects').ObjectAiRef[] = [];
  for (const f of docs) {
    const revisionId = randomUUID(),
      objectId = randomUUID(),
      kind = f.type === 'md' ? 'document' : 'image';
    ws.execute({
      type: 'batch',
      actions: [
        {
          type: 'create',
          objectId,
          revisionId,
          kind,
          content: { version: 1, title: f.name, text: 'initial caption' },
          files: [{ fileId: f.id, role: 'original' }],
          assets: [],
          inputs: []
        }
      ]
    });
    refs.push({
      objectId,
      revisionId,
      kind,
      title: 'spoofed title',
      isFixedRevision: false,
      key: objectId,
      fileId: f.id
    });
  }
  const requests: TranscriptContext[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  wire({
    streamFn: scripted(async (ctx) => {
      requests.push(ctx);
      if (requests.length === 1) {
        await gate;
        const id = entries(p().db, sessionId)[0].inputs!.find((i) => i.kind === 'document')!.assetId!;
        return [call('read_material', { assetId: id, start: 2, count: 1 })];
      }
      return reply;
    })
  });
  await send('inspect', refs);
  await expect.poll(() => requests.length).toBe(1);
  await writeFile(file, 'EXTERNAL REPLACEMENT');
  const doc = refs.find((r) => r.kind === 'document')!;
  const nextRev = randomUUID();
  ws.execute({
    type: 'batch',
    actions: [
      {
        type: 'edit',
        objectId: doc.objectId,
        revisionId: nextRev,
        expectedRowVersion: 1,
        content: { version: 1, title: 'new title', text: 'new head' },
        assets: [],
        inputs: []
      }
    ]
  });
  release();
  await settled();
  const second = JSON.stringify(requests[1]);
  expect(second).toContain('Second actual paragraph');
  expect(second).not.toContain('EXTERNAL REPLACEMENT');
  expect(second).not.toContain('spoofed title');
  expect(JSON.stringify(requests[0])).not.toContain(nextRev);
  expect(second).toContain(nextRev);
  expect(second).toContain(doc.revisionId);
  const pixels = requests[0].messages.flatMap((m) =>
    m.role === 'user' && Array.isArray(m.content) ? m.content.filter((c) => c.type === 'image') : []
  );
  expect(await sharp(Buffer.from(pixels[0].data, 'base64')).metadata()).toMatchObject({ width: 18, height: 12 });
  expect(JSON.stringify(entries(p().db, sessionId))).not.toContain(pixels[0].data);
  expect(JSON.stringify(entries(p().db, sessionId))).not.toContain(p().info.path);
  const img = refs.find((r) => r.kind === 'image')!;
  const original = entries(p().db, sessionId);
  const visualAsset = original[0].pixels![0].assetId;
  const textModel = { ...profile, id: randomUUID(), modelId: 'text-only', supportsVision: false };
  config.change({ type: 'model', model: textModel });
  await req({ type: 'settings', projectId, sessionId, modelId: textModel.id, thinking: null });
  // A text-only follow-up can reference the historical observation without reopening the current source.
  const originalImage = await readFile(image);
  await sharp({ create: { width: 18, height: 12, channels: 3, background: 'red' } }).png().toFile(image);
  await send('normal text follow-up');
  expect(await settled()).toMatchObject({ status: 'completed' });
  const textContext = JSON.stringify(requests[2]);
  expect(textContext).toContain('Second actual paragraph');
  expect(textContext).toContain('本次未重新送达像素');
  expect(textContext).toContain(visualAsset);
  expect(textContext).toContain(img.revisionId);
  expect(textContext).not.toContain('"type":"image"');
  expect(entries(p().db, sessionId).slice(0, original.length)).toEqual(original);

  const draft = { text: 'keep', refs: [img] };
  await req({ type: 'draft', projectId, sessionId, draft });
  await expect(send('keep', [img])).rejects.toThrow('vision-required');
  expect((await view()).session.draft).toEqual(draft);
  await req({ type: 'settings', projectId, sessionId, modelId: null, thinking: null });
  await writeFile(image, originalImage);
  config.change({ type: 'model', model: { ...profile, contextWindow: 1025 } });
  await expect(send('keep', [img])).rejects.toThrow('context');
  key = undefined;
  await expect(send('keep', [img])).rejects.toThrow('credential');
  expect(requests).toHaveLength(3);
  config.change({ type: 'defaults', defaults: { ...config.read().defaults, chat: null } });
  await expect(send('keep', [img])).rejects.toThrow('model-unavailable');
});

it('appends checkpoints only after a complete auxiliary summary; preserves raw turns and uses the checkpoint after reopen and automatic compaction', async () => {
  const aux = { ...profile, id: randomUUID(), modelId: 'summary-fixture', contextWindow: 64000 };
  config.change({ type: 'model', model: aux });
  config.change({ type: 'defaults', defaults: { ...config.read().defaults, auxiliary: aux.id } });
  fixture.tool('create_topic', create);
  await send('first focus');
  await settled();
  await send('recent focus');
  await settled();
  const original = entries(p().db, sessionId);
  await req({ type: 'compact', projectId, sessionId });
  expect(fixture.requests.at(-1)?.body?.model).toBe(aux.modelId);
  expect(checkpoint(p().db, sessionId)?.through).toBe(4);
  expect(entries(p().db, sessionId)).toEqual(original);
  const path = p().info.path;
  expect((await runtime.close(projectId)).ok).toBe(true);
  await projects.request({ type: 'open', path });
  await send('continue');
  await settled();
  const input = JSON.stringify(fixture.requests.at(-1)?.body?.input);
  expect(input).toContain('前段会话摘要');
  expect(input).toContain('fixture completed');
  expect(input).toContain('recent focus');
  expect(input).not.toContain('first focus');
  fixture.setMode('broken');
  await expect(req({ type: 'compact', projectId, sessionId })).rejects.toThrow();
  expect(checkpoint(p().db, sessionId)?.through).toBe(4);
  fixture.setMode('normal');
  await send('long-one' + 'x'.repeat(6000));
  await settled();
  await send('long-two' + 'y'.repeat(6000));
  await settled();
  config.change({ type: 'model', model: { ...profile, contextWindow: 10_500 } });
  const before = fixture.requests.length;
  await send('auto');
  await settled();
  expect(fixture.requests.slice(before).map((r) => r.body?.model)).toEqual([aux.modelId, profile.modelId]);
  expect(checkpoint(p().db, sessionId)!.through).toBeGreaterThan(4);
});

it('migrates a populated schema 3 fixture and recovers a real unpaired call without replay on reopen', async () => {
  const old = join(root, 'schema3'),
    dbPath = join(old, '.morpho/project.sqlite');
  await mkdir(join(old, '.morpho'), { recursive: true });
  const db = new DatabaseSync(dbPath),
    id = randomUUID(),
    obj = randomUUID(),
    rev = randomUUID(),
    inst = randomUUID(),
    asset = randomUUID();
  db.exec(await readFile('tests/fixtures/pm03-schema2.sql', 'utf8'));
  db.exec(workbenchSchema);
  db.exec('PRAGMA application_id=' + applicationId + '; PRAGMA user_version=3');
  db.prepare('INSERT INTO project VALUES(?,?)').run(id, 'Archived');
  db.prepare('INSERT INTO assets VALUES(?,?,?,?,?,?)').run(
    asset,
    'sources/old.md',
    'user_file',
    'text/markdown',
    12,
    '0'.repeat(64)
  );
  db.exec('BEGIN');
  db.prepare('INSERT INTO revisions VALUES(?,?,?)').run(
    rev,
    obj,
    JSON.stringify({ version: 1, title: 'old', text: 'preserved' })
  );
  db.prepare('INSERT INTO revision_assets VALUES(?,?,?)').run(rev, asset, 'original');
  db.prepare('INSERT INTO objects VALUES(?,?,?,1,1)').run(obj, 'topic', rev);
  db.prepare('INSERT INTO instances VALUES(?,?,?,?,1,0)').run(inst, obj, rev, JSON.stringify(geometry));
  db.prepare('INSERT INTO view_settings VALUES(?,?,?)').run(
    'canvas',
    JSON.stringify({ viewport: { x: 25, y: 10, zoom: 1 } }),
    'old'
  );
  db.exec('COMMIT');
  db.close();
  const opened = await projects.request({ type: 'open', path: old });
  expect(opened).toMatchObject({ ok: true, value: { project: { schemaVersion: 18 } } });
  const migrated = projects.context(id);
  expect(migrated.workspace.revision(rev)).toMatchObject({
    assets: [{ assetId: asset }],
    content: { text: 'preserved' }
  });
  expect(migrated.workspace.instance(inst).geometry).toEqual(geometry);
  expect(migrated.db.prepare('SELECT value FROM view_settings').get()?.value).toContain('"x":25');
  const runId = randomUUID();
  p().db.prepare("INSERT INTO runs(id,sessionId,started,status) VALUES(?,?,0,'running')").run(runId, sessionId);
  expect(() =>
    p().db.prepare("INSERT INTO runs(id,sessionId,started,status) VALUES(?,?,0,'running')").run(randomUUID(), sessionId)
  ).toThrow();
  append(p().db, sessionId, runId, { message: message([call('create_topic', create)]) });
  expect(() => append(p().db, randomUUID(), runId, { message: message(reply) })).toThrow();
  const path = p().info.path;
  await projects.request({ type: 'close', projectId });
  await projects.request({ type: 'open', path });
  expect((await view()).runs[0].status).toBe('interrupted');
  expect((await view()).entries.at(-1)).toMatchObject({
    role: 'toolResult',
    isError: true,
    text: expect.stringContaining('核对')
  });
  expect(p().workspace.canvas().nodes).toHaveLength(0);
  expect(fixture.requests).toHaveLength(0);
  await send('continue');
  await settled();
  expect(JSON.stringify(fixture.requests[0].body)).toContain('核对');
  expect(p().workspace.canvas().nodes).toHaveLength(0);
});

it('leaves the active run and independent draft intact when close is rejected, then drains the run on close', async () => {
  const path = p().info.path;
  fixture.setMode('hang');
  await send('running');
  const other = await session(),
    draft = { text: 'independent draft', refs: [] };
  await req({ type: 'draft', projectId, sessionId: other, draft });
  await expect.poll(() => events.some((e) => e.type === 'text')).toBe(true);
  const reader = new DatabaseSync(join(path, '.morpho/project.sqlite'), { readOnly: true });
  try {
    reader.exec('BEGIN');
    reader.prepare('SELECT * FROM runs').all();
    expect(await runtime.close(projectId)).toMatchObject({ ok: false, error: { code: 'storage' } });
    expect((await view()).runs[0].status).toBe('running');
    expect((await view(other)).session.draft).toEqual(draft);
  } finally {
    reader.close();
  }
  expect((await runtime.close(projectId)).ok).toBe(true);
  await projects.request({ type: 'open', path });
  expect((await view()).runs[0].status).toBe('stopped');
  expect(await req({ type: 'list', projectId })).toMatchObject({ selected: other });
  expect((await view(other)).session.draft).toEqual(draft);
  expect(fixture.requests).toHaveLength(1);
});

it('replays a scanned PDF page from its stable attachment and applies PM-05 tool-image compatibility on the wire', async () => {
  const pdf = await pdfFixture(),
    file = join(p().info.path, 'pages.pdf');
  await writeFile(file, pdf);
  const [doc] = await assets.scan(projectId),
    objectId = randomUUID(),
    revisionId = randomUUID();
  p().workspace.execute({
    type: 'batch',
    actions: [
      {
        type: 'create',
        objectId,
        revisionId,
        kind: 'document',
        content: { version: 1, title: 'Pages', text: '' },
        assets: [],
        inputs: [],
        files: [{ fileId: doc.id, role: 'original' }]
      }
    ]
  });
  const ref: ExplicitAiRef = {
    key: 'doc',
    objectId,
    revisionId,
    kind: 'document',
    title: 'Pages',
    isFixedRevision: false,
    fileId: doc.id
  };
  // A first accepted attachment publishes its content-addressed snapshot; subsequent sends reuse the same version.
  await send('attach', [ref]);
  await settled();
  const assetId = entries(p().db, sessionId)[0].inputs![0].assetId!;
  fixture.tool('read_material', { assetId, start: 2, count: 1 });
  fixture.tool('read_material', { assetId, start: 3, count: 1, pixel: true });
  await send('observe text and scanned page', [ref]);
  expect(await settled()).toMatchObject({ status: 'completed' });
  const results = entries(p().db, sessionId).filter((e) => e.message.role === 'toolResult');
  expect(JSON.stringify(results[0])).toContain('Second distinct page');
  expect(results[1].pixels).toEqual([{ assetId, variant: 'page', page: 3, objectId,revisionId,refKey:expect.any(String),deliveredWidth:600,deliveredHeight:450 }]);
  const wire = fixture.requests.at(-1)!.body!.input,
    observation = wire.find((m) => Array.isArray(m.content) && m.content.some((part) => part.image_url))!;
  expect(observation.role).toBe('user');
  const image = observation.content!.find((part) => part.image_url)!.image_url!;
  const pixel = await sharp(Buffer.from(image.split(',')[1], 'base64'))
    .resize(1, 1)
    .raw()
    .toBuffer();
  expect(pixel[0]).toBeGreaterThan(pixel[1] * 2);
  expect(JSON.stringify(results)).not.toContain(image.split(',')[1]);
  await writeFile(file, 'replaced');
  await send('review prior read');
  await settled();
  expect(JSON.stringify(fixture.requests.at(-1)!.body!.input)).toContain(image);

  config.change({ type: 'model', model: { ...profile, supportsVision: false } });
  await send('continue in text');
  expect(await settled()).toMatchObject({ status: 'completed' });
  const textOnly = JSON.stringify(fixture.requests.at(-1)!.body!.input);
  expect(textOnly).toContain('Second distinct page');
  expect(textOnly).toContain('本次未重新送达像素');
  expect(textOnly).toContain(assetId);
  expect(textOnly).not.toContain('input_image');
  await req({ type: 'compact', projectId, sessionId });
  expect(checkpoint(p().db, sessionId)?.summary).toContain('本次未重新送达像素');
  expect(checkpoint(p().db, sessionId)?.summary).toContain(JSON.stringify(results[1].pixels![0]));
}, 30000);

it('pins each in-flight profile, resolves later requests again, and enforces timeout and step budgets', async () => {
  fixture.setMode('gate');
  await send('switch');
  await expect.poll(() => events.some((e) => e.type === 'text')).toBe(true);
  const other = { ...profile, id: randomUUID(), modelId: 'next-model' };
  config.change({ type: 'model', model: other });
  const runId = (await view()).live!.runId;
  await req({ type: 'settings', projectId, sessionId, modelId: other.id, thinking: 'low' });
  await req({ type: 'steer', projectId, sessionId, runId, text: 'use the selected profile' });
  fixture.setMode('normal');
  fixture.release();
  await settled();
  expect(fixture.requests.map((r) => r.body?.model)).toEqual([profile.modelId, other.modelId]);
  expect(fixture.requests[1].body?.reasoning?.effort).toBe('low');
  wire({ maxSteps: 1 });
  fixture.tool('create_topic', create);
  await send('budget');
  expect(await settled()).toMatchObject({ status: 'failed', reason: expect.stringContaining('budget') });
  expect(p().workspace.canvas().nodes.length).toBe(1);
  expect(fixture.requests.length).toBe(3);
  wire({ timeoutMs: 180 });
  fixture.setMode('hang');
  await send('timeout');
  expect(await settled()).toMatchObject({ status: 'failed', reason: expect.stringContaining('timeout') });
});

it('retains a failed draft during quit preparation, then saves it locally without another model request', async () => {
  const db = p().db,
    draft = { text: 'local draft', refs: [] };
  db.exec("CREATE TRIGGER fail_draft BEFORE UPDATE OF draft ON sessions BEGIN SELECT RAISE(FAIL,'fixture'); END");
  expect(await runtime.request({ type: 'draft', projectId, sessionId, draft })).toMatchObject({
    kind: 'sessionError',
    code: 'storage'
  });
  expect(await runtime.prepareShutdown()).toMatchObject({ ok: false, error: { code: 'storage' } });
  db.exec('DROP TRIGGER fail_draft');
  await req({ type: 'retrySave', projectId, sessionId });
  expect((await view()).session.draft).toEqual(draft);
  expect(fixture.requests).toHaveLength(0);
});

it('protects backend-only failed commands on quit and project close until retried or explicitly discarded', async () => {
  const db = p().db;
  const command = (title: string): WorkspaceCommand => ({ type: 'batch', actions: [{
    type: 'create', kind: 'topic', objectId: randomUUID(), revisionId: randomUUID(), content: { version: 1, title, text: '' }, assets: [], inputs: []
  }] });
  const retry = command('Retry me'), discard = command('Discard me');
  db.exec("CREATE TRIGGER fail_command BEFORE INSERT ON revisions BEGIN SELECT RAISE(FAIL,'fixture command'); END");
  for (const item of [retry, discard]) {
    expect(await projects.request({ type: 'command', projectId, command: item })).toMatchObject({ ok: false, error: { code: 'storage' } });
  }
  const consent = [{ projectId, commands: [discard] }];
  expect(await runtime.prepareShutdown(consent)).toMatchObject({ ok: false, error: { message: expect.stringContaining('Studio') } });
  expect(await runtime.close(projectId, [discard])).toMatchObject({ ok: false });
  const rescue = await projects.request({ type: 'rescue', projectId, directory: root });
  if (!rescue.ok) throw new Error(rescue.error.message);
  expect(JSON.parse(await readFile(join(rescue.value.exportPath!, 'uncommitted.json'), 'utf8')).commands).toEqual([retry, discard]);
  db.exec('DROP TRIGGER fail_command');
  expect(await projects.request({ type: 'command', projectId, command: retry, retry: true })).toMatchObject({ ok: true });
  expect(await runtime.prepareShutdown(consent)).toMatchObject({ ok: true });
  expect(await runtime.close(projectId, [discard])).toMatchObject({ ok: true, value: { opened: [] } });
  expect(fixture.requests).toHaveLength(0);
});

it.each(protocols)('GR-04 runs %s with SQLite tool history, real observations, switching and auxiliary compaction', async protocol => {
  const server = await protocolFixture();
  try {
    const provider = config.change({ type: 'provider', provider: {
      name: 'Second', protocol, baseUrl: endpoint(server.origin, protocol)
    } }).providers.at(-1)!;
    const next = { ...profile, providerId: provider.id, modelId: modelIds[protocol], id: randomUUID(), supportsToolResultImages: true };
    config.change({ type: 'model', model: next });
    const select = (modelId: string) => req({ type: 'settings', sessionId, projectId, modelId, thinking: null });
    await select(next.id);
    const objectId = randomUUID(), revisionId = randomUUID(), instanceId = randomUUID();
    const path = join(root, 'pixel.png');
    await writeFile(path, await sharp({ create: { width: 22, height: 14, channels: 3, background: '#554477' } }).png().toBuffer());
    const { asset } = await assets.publish(projectId, path, 'pixel.png', 'sources');
    p().workspace.execute({ type: 'batch', actions: [
      { type: 'create', kind: 'image', objectId, revisionId, content: { version: 1, title: '参考', text: '' },
        assets: [{ assetId: asset.id, role: 'original' }], inputs: [] },
      { type: 'place', objectId, instanceId, geometry }
    ] });
    server.queue.push({ calls: [{ name: 'read_image', args: { objectId } }, { name: 'create_topic', args: create }] });
    await send('read and create', [{ key: objectId, kind: 'image', objectId, revisionId, instanceId, assetId: asset.id, title: '参考', isFixedRevision: false }]);
    expect(await settled()).toMatchObject({ status: 'completed' });
    expect(server.requests).toHaveLength(2);
    const history = entries(p().db, sessionId);
    expect(history.map(e => e.message.role)).toEqual(['user','assistant','toolResult','toolResult','assistant']);
    expect(history[2].pixels?.length).toBe(1);
    const follow = JSON.stringify(server.requests[1].body);
    expect(follow).toContain(signature);
    expect(follow).toContain('instances');
    expect(follow.match(/image\/(jpeg|png|webp)/g)?.length).toBeGreaterThanOrEqual(2);
    expect(p().workspace.canvas().nodes).toHaveLength(2);
    const projectPath = p().info.path;
    expect((await runtime.close(projectId)).ok).toBe(true);
    await projects.request({ type: 'open', path: projectPath, expectedId: projectId });
    wire();
    await select(profile.id);
    await send('switch back');
    expect(await settled()).toMatchObject({ status: 'completed' });
    const switched = JSON.stringify(fixture.requests[0].body);
    expect(switched).not.toContain(signature);
    expect(switched).not.toContain('private thought');
    expect(switched).toContain('instances');
    config.change({ type: 'defaults', defaults: { ...config.read().defaults, auxiliary: next.id } });
    await req({ type: 'compact', sessionId, projectId });
    expect(checkpoint(p().db, sessionId)?.summary).toContain('protocol complete');
    const summary = JSON.stringify(server.requests[2].body);
    expect(summary).not.toContain(signature);
    expect(summary).not.toContain('private thought');
    await select(next.id);
    server.queue.push({ mode: 'cut', calls: [{ name: 'create_topic', args: create }] });
    await send('truncated');
    expect(await settled()).toMatchObject({ status: 'failed' });
    expect(p().workspace.canvas().nodes).toHaveLength(2);
    expect(server.requests).toHaveLength(4);
  } finally { await server.close(); }
});
