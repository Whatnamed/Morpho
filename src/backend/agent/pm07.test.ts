import { randomBytes, randomUUID } from 'node:crypto';
import { DebugTraces } from '../models/debug-traces';
import { mkdir, readdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TranscriptContext } from '@earendil-works/pi-ai';
import { call, scripted } from '../../../tests/scripted-agent';
import sharp from 'sharp';
import { pdfFixture } from '../../../tests/material-fixtures';
import { officeZip, slideParts } from '../../../tests/office-fixtures';
import { documentMime } from '../../shared/documents';
import { canary, responseFixture } from '../../../tests/model-fixtures';
import type { ModelProfile } from '../../shared/model-config';
import type { ExplicitAiRef, SessionEvent, SessionRequest } from '../../shared/sessions';
import {
  applicationId,
  fileSchema,
  initialSchema,
  sessionSchema,
  workbenchSchema
} from '../storage/database';
import { ProjectService } from '../projects/service';
import { AssetService } from '../assets/service';
import { ModelConfigService } from '../config/model-config';
import { ModelService } from '../models/service';
import { AppPreferencesService } from '../config/app-preferences';
import { MemoryService } from '../memory/service';
import { SkillService } from '../skills/service';
import { AgentRuntime } from './runtime';
import { checkpoint, entries, readDelivery } from './store';
import { workspaceTools } from './tools';
import { freezeInputs } from './context';

let root: string;
let projects: ProjectService;
let assets: AssetService;
let config: ModelConfigService;
let service: ModelService;
let prefs: AppPreferencesService;
let memory: MemoryService;
let skills: SkillService;
let runtime: AgentRuntime;
let fixture: Awaited<ReturnType<typeof responseFixture>>;
let profile: Extract<ModelProfile, { kind: 'reasoning' }>;
let projectId: string;
let sessionId: string;
let events: SessionEvent[];

const p = () => projects.context(projectId);

async function req(request: SessionRequest) {
  const result = await runtime.request(request);
  if (result.kind === 'sessionError') throw new Error(`${result.code}: ${result.message}`);
  return result;
}
async function createSess() {
  const r = await req({ type: 'create', projectId });
  if (r.kind !== 'sessions') throw new Error('expected sessions');
  return r.selected;
}
async function send(text: string, refs: ExplicitAiRef[] = [], id = sessionId, selectedSkills?: string[]) {
  const r = await req({
    type: 'send',
    projectId,
    sessionId: id,
    draft: { text, refs, ...(selectedSkills?.length ? { skills: selectedSkills } : {}) }
  });
  if (r.kind !== 'accepted') throw new Error('expected accepted');
  return r.runId;
}
async function view(id = sessionId) {
  const r = await req({ type: 'get', projectId, sessionId: id });
  if (r.kind !== 'session') throw new Error('expected session');
  return r.view;
}
async function settled(id = sessionId) {
  await expect.poll(async () => (await view(id)).live, { timeout: 10000, interval: 15 }).toBeNull();
  return (await view(id)).runs.at(-1)!;
}
function wire(options: ConstructorParameters<typeof AgentRuntime>[4] = {}) {
  runtime = new AgentRuntime(projects, assets, service, (e) => events.push(e), {
    preferences: prefs,
    memory,
    skills,
    ...options
  });
}

it('P13-05 verifies scoped document identities from live files, adopted assets, history and excerpt links',async()=>{
  const dir=p().info.path;
  await writeFile(join(dir,'document.md'),'Original document text');
  await writeFile(join(dir,'independent.md'),'Unrelated document text');
  const files=await assets.scan(projectId);
  const fileId=files.find(f=>f.name==='document.md')!.id, otherFile=files.find(f=>f.name==='independent.md')!.id;
  const source={kind:'file' as const,id:fileId};
  async function persist(fileId:string) {
    const result=await assets.request({type:'persist',projectId,source:{kind:'file',id:fileId},reason:'history'});
    if(!result.ok)throw new Error(result.error);
    return result.value.asset!;
  }
  const historical=await persist(fileId), unrelated=await persist(otherFile);
  const objectId=randomUUID(), revisionId=randomUUID(), unrelatedObject=randomUUID(), unrelatedRev=randomUUID();
  const instanceId=randomUUID(), otherInstance=randomUUID(), fixedInstance=randomUUID(), removedInstance=randomUUID();
  const geometry={x:0,y:0,width:240,height:180,order:0}, workspace=p().workspace;
  workspace.execute({type:'batch',actions:[
    {type:'create',objectId,revisionId,kind:'document',content:{version:1,title:'Document',text:''},
      assets:[],files:[{fileId,role:'source'}],inputs:[]},
    {type:'create',objectId:unrelatedObject,revisionId:unrelatedRev,kind:'document',content:{version:1,title:'Independent',text:''},
      assets:[{assetId:unrelated.id,role:'original'}],files:[{fileId:otherFile,role:'source'}],inputs:[]},
    {type:'place',objectId,instanceId,geometry},
    {type:'place',objectId:unrelatedObject,instanceId:otherInstance,geometry},
    {type:'place',objectId,instanceId:removedInstance,geometry},
    {type:'remove',instanceId:removedInstance,expectedRowVersion:1}
  ]});
  const base={kind:'document',key:'ref',title:'Document',documentMime:'text/markdown',
    documentScope:{kind:'text',from:{unit:1,offset:0},to:{unit:1,offset:8}}} as const;
  const direct={...base,fileId,documentVersion:historical.sha256,isFixedRevision:false};
  const live={...direct,objectId,revisionId,instanceId};
  async function accept(ref:ExplicitAiRef,text:string) {
    const {inputs}=await freezeInputs(p(),assets,[ref],true,()=>{});
    expect(inputs).toMatchObject([{text,documentRequest:{version:'documentVersion' in ref?ref.documentVersion:undefined}}]);
  }
  async function reject(ref:ExplicitAiRef) {
    await expect(freezeInputs(p(),assets,[ref],true,()=>{})).rejects.toThrow();
  }
  await accept(direct,'Original');
  await accept(live,'Original');
  await reject({...live,fileId:otherFile,documentVersion:unrelated.sha256});
  await reject({...live,instanceId:otherInstance});
  await reject({...live,instanceId:removedInstance});
  await reject({...direct,objectId});
  await reject({...direct,instanceId});
  await reject({...direct,assetId:unrelated.id,documentVersion:unrelated.sha256,isFixedRevision:true});

  await writeFile(join(dir,'document.md'),'Excerpted live revision');
  const liveVersion=(await assets.request({type:'document',projectId,source}));
  if(!liveVersion.ok)throw new Error(liveVersion.error);
  const excerpt=await assets.request({type:'createExcerpt',projectId,source,identity:{revisionId,instanceId},
    version:liveVersion.value.document!.version,selection:base.documentScope,anchor:{x:200,y:200}});
  expect(excerpt).toMatchObject({ok:true});
  const linked=workspace.canvas().nodes.find(node=>node.excerpt)?.excerpt;
  if(!linked)throw new Error('No persisted excerpt source');
  const back={...base,revisionId,fileId,assetId:linked.assetId,documentVersion:linked.version,isFixedRevision:true};

  const fixedRev=randomUUID(), adoptedRev=randomUUID();
  workspace.execute({type:'batch',actions:[
    {type:'edit',objectId,revisionId:fixedRev,expectedRowVersion:1,content:{version:1,title:'Pinned old document',text:''},
      assets:[{assetId:historical.id,role:'original'}],files:[{fileId,role:'source'}],inputs:[]},
    {type:'place',objectId,instanceId:fixedInstance,fixedRevisionId:fixedRev,geometry},
    {type:'edit',objectId,revisionId:adoptedRev,expectedRowVersion:2,content:{version:1,title:'Adopted document',text:''},
      assets:[{assetId:linked.assetId,role:'original'}],files:[{fileId,role:'source'}],inputs:[]}
  ]});
  const fixed={...base,objectId,revisionId:fixedRev,fileId,assetId:historical.id,documentVersion:historical.sha256,isFixedRevision:true};
  const adopted={...fixed,revisionId:adoptedRev,instanceId,assetId:linked.assetId,documentVersion:linked.version};
  await accept(fixed,'Original');
  await accept({...fixed,instanceId:fixedInstance},'Original');
  await accept(adopted,'Excerpte');
  await rm(join(dir,'document.md'));
  await accept(back,'Excerpte');
  await reject({...fixed,assetId:unrelated.id,documentVersion:unrelated.sha256});
  await reject({...fixed,fileId:otherFile});
  await reject({...fixed,isFixedRevision:false});
  await reject({...fixed,objectId:unrelatedObject});
  await reject({...fixed,documentVersion:unrelated.sha256});
  await reject({...adopted,instanceId:fixedInstance});
  await reject({...back,revisionId:unrelatedRev});
  expect(await assets.request({type:'createExcerpt',projectId,source:{kind:'file',id:otherFile},identity:{},
    version:unrelated.sha256,selection:base.documentScope,anchor:{x:250,y:200}})).toMatchObject({ok:true});
  await rm(join(dir,'independent.md'));
  await accept({...base,fileId:otherFile,assetId:unrelated.id,documentVersion:unrelated.sha256,isFixedRevision:true},'Unrelate');
  expect(fixture.requests).toEqual([]);
},30000);

it('P13-05 sends scoped document text, continuation, Office order and actual PDF pixels through loopback',async()=>{
  const dir=p().info.path, markdown=join(dir,'long.md');
  await writeFile(markdown,'# One\n\n'+ 'a'.repeat(4200)+'CONTINUED ORIGINAL\n\nSelected truth');
  await writeFile(join(dir,'diagram.pdf'),await pdfFixture(true));
  await writeFile(join(dir,'presentation.pptx'),officeZip(slideParts()));
  const files=await assets.scan(projectId);
  async function reference(name:string,scope:Extract<ExplicitAiRef,{documentScope:unknown}>['documentScope'],key:string) {
    const file=files.find(f=>f.name===name)!;
    const document=await assets.request({type:'document',projectId,source:{kind:'file',id:file.id}});
    if(!document.ok)throw new Error(document.error);
    return {kind:'document' as const,key,title:file.name,fileId:file.id,isFixedRevision:false,
      documentMime:document.value.document!.mime,documentVersion:document.value.document!.version,documentScope:scope};
  }
  const whole=await reference('long.md',{kind:'whole'},'whole');
  const range={...whole,key:'range',documentScope:{kind:'range',start:2,end:2} as const};
  const text={...whole,key:'selection',documentScope:{kind:'text',from:{unit:3,offset:0},to:{unit:3,offset:14}} as const};
  const office=await reference('presentation.pptx',{kind:'range',start:1,end:2},'slides');
  const region=await reference('diagram.pdf',{kind:'region',region:{page:2,x:.05,y:.025,width:.25,height:.125}},'crop');
  const scan={...region,key:'scan',documentScope:{kind:'range',start:3,end:3,visual:true} as const};
  const draft={text:'Read the cited parts',refs:[whole,range,text,office,region,scan]};
  await req({type:'draft',projectId,sessionId,draft});
  expect((await view()).session.draft.refs.map(ref=>ref.key)).toEqual(draft.refs.map(ref=>ref.key));
  fixture.tool('read_material',{refKey:'whole',start:2,count:2});
  fixture.tool('read_material',{refKey:'range',start:2,count:1,offset:4000});
  fixture.tool('read_material',{refKey:'slides',start:1,count:2});
  fixture.tool('read_material',{fileId:whole.fileId,start:1,count:1});
  fixture.tool('read_material',{refKey:'range',start:3,count:1});
  const runId=await send(draft.text,draft.refs);
  await writeFile(markdown,'# New bytes, cannot substitute');
  expect(await settled()).toMatchObject({status:'completed'});
  const hit=fixture.requests.filter(request=>request.url==='/v1/responses');
  expect(hit).toHaveLength(6);
  const wire=JSON.stringify(hit[0].body!.input);
  expect(wire).toContain('Selected truth');
  expect(wire).toContain('其他文档正文尚未送达');
  expect(wire).not.toContain('CONTINUED ORIGINAL');
  const images=hit[0].body!.input.flatMap(message=>message.content??[]).filter(part=>part.type==='input_image');
  expect(images).toHaveLength(2);
  const raster=await sharp(Buffer.from(images[0].image_url!.split(',')[1],'base64')).raw().toBuffer({resolveWithObject:true});
  expect(raster.info).toMatchObject({width:240,height:200});
  expect([...raster.data.subarray(0,3)]).toEqual([0,191,0]);
  const outputs=hit.map(req=>JSON.stringify(req.body!.input));
  expect(outputs[1]).toContain('offset 4000');
  expect(outputs[2]).toContain('CONTINUED ORIGINAL');
  expect(outputs[2]).not.toContain('New bytes');
  expect(outputs[3]).toContain('First in relationship order');
  expect(outputs[3]).toContain(documentMime('pptx'));
  expect(outputs[4]).toContain('请提供对应 refKey');
  expect(outputs[5]).toContain('超出用户指定的阅读范围');
  const entry=entries(p().db,sessionId).find(e=>e.runId===runId&&e.message.role==='user')!;
  expect(entry.pixels).toHaveLength(2);
  expect(entry.inputs?.filter(input=>input.fileId===whole.fileId).map(input=>input.assetId)).toEqual(Array(3).fill(entry.inputs![0].assetId));
  expect(await runtime.inspect(projectId,sessionId,{text:'Old selection',refs:[text]})).toMatchObject({status:'rejected'});
  const directory=p().info.path;
  expect(await runtime.close(projectId)).toMatchObject({ok:true});
  expect(await projects.request({type:'open',path:directory})).toMatchObject({ok:true});
  expect(entries(p().db,sessionId).find(e=>e.seq===entry.seq)?.pixels).toEqual(entry.pixels);
  config.change({type:'model',model:{...profile,supportsVision:false}});
  const requests=fixture.requests.length;
  const refused=await runtime.request({type:'send',projectId,sessionId,draft:{text:'Pixels',refs:[region]}});
  expect(refused).toMatchObject({kind:'sessionError',code:'vision-required'});
  expect(fixture.requests).toHaveLength(requests);
  await send('Continue in text');
  expect(await settled()).toMatchObject({status:'completed'});
  expect(JSON.stringify(fixture.requests.at(-1)?.body?.input)).not.toContain('data:image/');
},45000);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'morpho-pm07-'));
  fixture = await responseFixture();
  projects = new ProjectService(join(root, 'config'));
  assets = new AssetService(projects);
  const opened = await projects.request({ type: 'create', parent: root, name: 'PM07Studio' });
  if (!opened.ok) throw new Error(opened.error.message);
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
  service = new ModelService(
    config,
    async (input) =>
      input.type === 'credential'
        ? { kind: 'credential', status: 'saved', key: canary }
        : { kind: 'proxy', route: 'DIRECT' },
    () => {}
  );
  prefs = new AppPreferencesService(projects.dataDirectory, projects);
  memory = new MemoryService(projects);
  skills = new SkillService(projects.dataDirectory, projects, prefs);
  events = [];
  wire();
  sessionId = await createSess();
});

afterEach(async () => {
  skills.shutdown();
  await runtime.close(projectId).catch(() => undefined);
  await projects.shutdown();
  await fixture.close();
  await rm(root, { recursive: true, force: true });
});

it('P14-05 discovers only project sources and follows a versioned search hint through the loopback Provider', async () => {
  const path = join(p().info.path, 'Probe.md');
  await writeFile(path, '# Intro\n\nExact probe phrase follows.');
  const [{id:fileId}] = await assets.scan(projectId);
  const geometry={x:0,y:0,width:240,height:180,order:0};
  const hidden=randomUUID(), trashed=randomUUID(), placement=randomUUID();
  p().workspace.execute({type:'batch',actions:[
    ...[[hidden,'Hidden probe phrase'],[trashed,'Trashed probe phrase']].map(([objectId,title])=>({
      type:'create' as const,kind:'topic' as const,objectId,revisionId:randomUUID(),
      content:{version:1 as const,title,text:''},assets:[],inputs:[]
    })),
    {type:'place',objectId:hidden,instanceId:placement,geometry},
    {type:'organize',instanceId:placement,expectedRowVersion:1,hidden:true}
  ]});
  expect(await assets.request({type:'trashObject',projectId,objectId:trashed,expectedRowVersion:1})).toMatchObject({ok:true});
  const other = await createSess();
  await send('Unrelated session probe phrase', [], other);
  expect(await settled(other)).toMatchObject({status:'completed'});
  const assetCount = () => p().db.prepare('SELECT COUNT(*) AS n FROM assets').get()?.n;
  const before=assetCount();
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const extract=assets.indexDocument.bind(assets);
  const delayed=vi.spyOn(assets,'indexDocument').mockImplementationOnce(async (...args)=>{
    await gate;
    return extract(...args);
  });
  try {
    fixture.tool('search_project',{query:'Probe.md'});
    await send('Find the project material by name');
    expect(await settled()).toMatchObject({status:'completed'});
    const partial=JSON.stringify(fixture.requests.at(-1)?.body?.input);
    expect(partial).toContain('Probe.md');
    expect(partial).toContain('\\"pending\\":1');
    expect(partial).not.toContain('Exact probe phrase');
    release();

    await expect.poll(async () => (await runtime.search.request({query:'probe phrase',projectId})).pending).toBe(0);
    fixture.tool('search_project',{query:'probe phrase'});
    await send('Find the phrase in project references');
    expect(await settled()).toMatchObject({status:'completed'});
    const result=(await runtime.search.request({query:'probe phrase',projectId},true)).hits;
    expect(result).toMatchObject([{target:{fileId},document:{locator:{from:{unit:2,offset:6}}}}]);
    const hit=result[0].document!;
    const wire=JSON.stringify(fixture.requests.at(-1)?.body?.input);
    expect(wire).toContain(hit.version);
    expect(wire).not.toContain('Hidden probe phrase');
    expect(wire).not.toContain('Trashed probe phrase');
    expect(wire).not.toContain('Unrelated session probe phrase');

    const args={fileId,version:hit.version,start:2,count:1,offset:6};
    fixture.tool('read_material',args);
    await send('Read the discovered passage');
    expect(await settled()).toMatchObject({status:'completed'});
    expect(JSON.stringify(fixture.requests.at(-1)?.body?.input)).toContain('probe phrase follows.');

    await writeFile(path,'# Changed\n\nDifferent current file.');
    fixture.tool('read_material',args);
    await send('Recheck the original version');
    expect(await settled()).toMatchObject({status:'completed'});
    expect(fixture.requests.at(-1)?.body?.input.filter(entry=>entry.type==='function_call_output').at(-1)?.output)
      .toEqual(expect.stringContaining('版本'));
    expect(assetCount()).toBe(before);
  } finally { release(); delayed.mockRestore(); }
}, 30000);

it('V01: migrates populated Schema 4 to Schema 5 preserving all records, model config untouched, and unique empty Memory', async () => {
  const legacyDir = join(root, 'schema4-project');
  await mkdir(join(legacyDir, '.morpho'), { recursive: true });
  const dbPath = join(legacyDir, '.morpho/project.sqlite');
  const db = new DatabaseSync(dbPath);
  const projId = randomUUID();
  const objId = randomUUID();
  const revId = randomUUID();
  const instId = randomUUID();
  const assetId = randomUUID();
  const sessId = randomUUID();
  const runId = randomUUID();

  db.exec('PRAGMA foreign_keys=ON');
  db.exec(initialSchema + fileSchema + workbenchSchema + sessionSchema);
  db.exec(`PRAGMA application_id=${applicationId}; PRAGMA user_version=4`);
  db.prepare('INSERT INTO project VALUES(?,?)').run(projId, 'LegacyV4');
  db.prepare('INSERT INTO assets VALUES(?,?,?,?,?,?)').run(
    assetId,
    'sources/brief.md',
    'user_file',
    'text/markdown',
    24,
    'a'.repeat(64)
  );
  db.exec('BEGIN');
  db.prepare('INSERT INTO revisions VALUES(?,?,?)').run(
    revId,
    objId,
    JSON.stringify({ version: 1, title: 'Legacy Topic', text: 'Kept across 4->5' })
  );
  db.prepare('INSERT INTO revision_assets VALUES(?,?,?)').run(revId, assetId, 'original');
  db.prepare('INSERT INTO objects VALUES(?,?,?,1,1)').run(objId, 'topic', revId);
  db.prepare('INSERT INTO instances VALUES(?,?,?,?,1,0)').run(
    instId,
    objId,
    revId,
    JSON.stringify({ x: 10, y: 20, width: 200, height: 120, order: 0 })
  );
  db.prepare('INSERT INTO view_settings VALUES(?,?,?)').run(
    'canvas',
    JSON.stringify({ version: 1, viewport: { x: 15, y: 25, zoom: 1.2 }, workLocation: { view: 'canvas', viewport: { x: 15, y: 25, zoom: 1.2 }, focusInstanceId: null }, tool: 'select', resourcesOpen: false }),
    '2026-12-01T00:00:00Z'
  );
  db.prepare('INSERT INTO sessions(id,projectId,name,selected,updated,draft) VALUES(?,?,?,1,?,?)').run(
    sessId,
    projId,
    'Old Session',
    1000,
    JSON.stringify({ text: 'kept draft', refs: [] })
  );
  db.prepare("INSERT INTO runs(id,sessionId,started,ended,status) VALUES(?,?,1000,2000,'completed')").run(runId, sessId);
  db.prepare('INSERT INTO session_entries VALUES(?,1,?,?)').run(
    sessId,
    runId,
    JSON.stringify({ message: { role: 'user', timestamp: 1000, content: 'old prompt' } })
  );
  db.prepare('INSERT INTO compaction_checkpoints VALUES(?,1,?,?)').run(sessId, 'old summary', profile.id);
  db.exec('COMMIT');
  db.close();

  const modelBefore = config.read();
  prefs.setGlobalInstructions('Keep metric units');
  const opened = await projects.request({ type: 'open', path: legacyDir });
  expect(opened).toMatchObject({ ok: true, value: { project: { id: projId, schemaVersion: 17 } } });

  const ctx = projects.context(projId);
  expect(ctx.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(ctx.workspace.revision(revId).content.text).toBe('Kept across 4->5');
  expect(ctx.workspace.canvas().viewState?.viewport).toEqual({ x: 15, y: 25, zoom: 1.2 });
  expect(entries(ctx.db, sessId)).toHaveLength(1);
  expect(ctx.db.prepare('SELECT summary FROM compaction_checkpoints WHERE sessionId=?').get(sessId)?.summary).toBe('old summary');
  expect(JSON.parse(String(ctx.db.prepare('SELECT draft FROM sessions WHERE id=?').get(sessId)?.draft))).toEqual({
    text: 'kept draft',
    refs: []
  });

  // Unique empty initial Memory state and untouched model-config.json
  expect(memory.get(projId)).toMatchObject({ version: 0, revisionId: null, content: '', lastChange: null });
  expect(config.read()).toEqual(modelBefore);
  await projects.request({ type: 'close', projectId: projId });
});

it('V02 & V03: assembles ordered 3-segment wire payload, keeps stable prefix, reflects live facts/memory/instructions and frozen diff without cross-session bleed', async () => {
  prefs.setGlobalInstructions('全局偏好：输出使用公制单位 mm');
  prefs.setProjectInstructions(projectId, 1, '桌面灯具项目', '项目指令：优先结构稳固与散热，覆盖全局偏好');

  const ws = p().workspace;
  const objId = randomUUID();
  const rev1 = randomUUID();
  ws.execute({
    type: 'batch',
    actions: [
      {
        type: 'create',
        objectId: objId,
        revisionId: rev1,
        kind: 'topic',
        content: { version: 1, title: '方案卡 A', text: '旧版本正文' },
        assets: [],
        inputs: []
      }
    ]
  });

  const otherSession = await createSess();
  await send('other session private discussion', [], otherSession);
  await settled(otherSession);
  fixture.requests.length = 0;

  // Step 1 tool call triggers multi-step run on sessionId; meanwhile mutate workspace & memory!
  fixture.tool('read_workspace', {});
  fixture.setMode('gate');
  const ref: ExplicitAiRef = {
    key: 'topic-a',
    objectId: objId,
    revisionId: rev1,
    kind: 'topic',
    title: '方案卡 A',
    isFixedRevision: false
  };
  await send('请检查最新项目状态', [ref]);
  await expect.poll(() => fixture.requests.length).toBe(2);

  // Mutate workspace and memory BEFORE releasing step 2
  const rev2 = randomUUID();
  ws.execute({
    type: 'batch',
    actions: [
      {
        type: 'edit',
        objectId: objId,
        revisionId: rev2,
        expectedRowVersion: 1,
        content: { version: 1, title: '方案卡 A', text: '并发更新的新版本' },
        assets: [],
        inputs: []
      }
    ]
  });
  memory.saveManual(projectId, 0, '# 已确认约束\n- 外壳材料确定为阳极氧化铝');

  fixture.setMode('normal');
  fixture.release();
  await settled();

  // Trigger one more turn to check cross-turn prefix stability & live updates
  await send('再确认一下记忆');
  await settled();

  const req0 = fixture.requests[0].body!;
  const req1 = fixture.requests[1].body!;
  const req2 = fixture.requests[2].body!;

  // Segment 1 stable prefix (system message + L1 skills) is byte-for-byte identical when config unchanged
  expect(req0.input[0]).toEqual(req1.input[0]);
  expect(req1.input[0]).toEqual(req2.input[0]);
  expect(JSON.stringify(req0.input[0])).toContain('design-definition');
  expect(JSON.stringify(req0.input[0])).toContain('research-synthesis');

  // Segment 3 dynamic tail does NOT accumulate across steps (only 1 dynamic tail message per request)
  const countDynamicTails = (inp: typeof req0.input) =>
    inp.filter((m) => JSON.stringify(m).includes('[动态上下文·当前项目事实')).length;
  expect(countDynamicTails(req0.input)).toBe(1);
  expect(countDynamicTails(req1.input)).toBe(1);
  expect(countDynamicTails(req2.input)).toBe(1);

  // Latest tail on req2 contains live workspace rev2, live memory v1, global + project instructions, and NO other-session text
  const tail2 = JSON.stringify(req2.input.at(-1));
  expect(tail2).toContain('桌面灯具项目');
  expect(tail2).toContain('优先结构稳固与散热');
  expect(tail2).toContain('公制单位 mm');
  expect(tail2).toContain('阳极氧化铝');
  expect(JSON.stringify(req2.input)).not.toContain('other session private discussion');

  // Close & reopen verifies instructions & memory persist cleanly
  const path = p().info.path;
  await runtime.close(projectId);
  await projects.request({ type: 'open', path });
  expect(prefs.getGlobalInstructions()).toContain('公制单位 mm');
  expect(prefs.getProjectInstructions(projectId).instructions).toContain('优先结构稳固与散热');

  // Check frozen vs changed diff in a fresh run after rev2
  const reqBefore = fixture.requests.length;
  const rev3 = randomUUID();
  p().workspace.execute({
    type: 'batch',
    actions: [
      {
        type: 'edit',
        objectId: objId,
        revisionId: rev3,
        expectedRowVersion: 2,
        content: { version: 1, title: '方案卡 A', text: '第三版' },
        assets: [],
        inputs: []
      }
    ]
  });
  let step = 0;
  wire({
    streamFn: scripted((ctx) => {
      if (step++ === 0) {
        // Mutate workspace between step 1 and step 2 of the SAME run
        p().workspace.execute({
          type: 'batch',
          actions: [
            {
              type: 'edit',
              objectId: objId,
              revisionId: randomUUID(),
              expectedRowVersion: 3,
              content: { version: 1, title: '方案卡 A', text: '第四版' },
              assets: [],
              inputs: []
            }
          ]
        });
        return [call('read_workspace', {})];
      }
      const tailMsg = ctx.messages.at(-1)!;
      const tailText = typeof tailMsg.content === 'string' ? tailMsg.content : JSON.stringify(tailMsg.content);
      expect(tailText).toContain('"changedSinceFreeze":true');
      expect(tailText).toContain(rev3);
      return [{ type: 'text', text: 'diff observed' }];
    })
  });
  await send('检查冻结差异', [{ ...ref, revisionId: rev3 }]);
  expect(await settled()).toMatchObject({ status: 'completed' });
  expect(fixture.requests.length).toBe(reqBefore);
});

it('V04: discovers items beyond recent 20 via list_workspace, reads PDF/MD/link/ordinary vs fixed files honestly, and binds active-read sources', async () => {
  const ws = p().workspace;
  // Create 24 topic objects so #1 falls beyond the recent-20 tail
  const firstObjId = randomUUID();
  const firstRevId = randomUUID();
  ws.execute({
    type: 'batch',
    actions: [
      {
        type: 'create',
        objectId: firstObjId,
        revisionId: firstRevId,
        kind: 'topic',
        content: { version: 1, title: 'Early-Needle-Card', text: 'Beyond 20 content' },
        assets: [],
        inputs: []
      }
    ]
  });
  for (let i = 0; i < 23; i++) {
    ws.execute({
      type: 'batch',
      actions: [
        {
          type: 'create',
          objectId: randomUUID(),
          revisionId: randomUUID(),
          kind: 'topic',
          content: { version: 1, title: `Filler-${i}`, text: 'filler' },
          assets: [],
          inputs: []
        }
      ]
    });
  }
  const linkObjId = randomUUID();
  const linkRevId = randomUUID();
  ws.execute({
    type: 'batch',
    actions: [
      {
        type: 'create',
        objectId: linkObjId,
        revisionId: linkRevId,
        kind: 'link',
        content: { version: 1, title: 'Spec Link', text: 'Saved note', url: 'https://example.test/spec' },
        assets: [],
        inputs: []
      }
    ]
  });

  // Add real PDF and Markdown and a deliberately invalid DOCX.
  await writeFile(join(p().info.path, 'spec.pdf'), await pdfFixture());
  await writeFile(join(p().info.path, 'notes.md'), '# First\n\nSecond paragraph real text');
  await writeFile(join(p().info.path, 'unsupported.docx'), 'fake docx binary');
  const scanned = await assets.scan(projectId);
  const pdfFile = scanned.find((f) => f.name === 'spec.pdf')!;
  const mdFile = scanned.find((f) => f.name === 'notes.md')!;
  const docxFile = scanned.find((f) => f.name === 'unsupported.docx')!;

  const docObjId = randomUUID();
  const docRevId = randomUUID();
  ws.execute({
    type: 'batch',
    actions: [
      {
        type: 'create',
        objectId: docObjId,
        revisionId: docRevId,
        kind: 'document',
        content: { version: 1, title: 'notes.md', text: '' },
        assets: [],
        inputs: [],
        files: [{ fileId: mdFile.id, role: 'source' }]
      }
    ]
  });

  let step = 0;
  wire({
    streamFn: scripted((ctx) => {
      if (step === 0) {
        step++;
        return [
          call('list_workspace', { scope: 'objects', query: 'Early-Needle', offset: 0, limit: 10 }),
          call('read_object', { objectId: firstObjId }),
          call('read_object', { objectId: linkObjId }),
          call('read_material', { fileId: pdfFile.id, start: 2, count: 1 }),
          call('read_material', { objectId: docObjId, start: 2, count: 1 }),
          call('read_material', { fileId: docxFile.id, start: 1, count: 1 }),
          call('read_material', { fileId: randomUUID(), start: 1, count: 1 })
        ];
      }
      if (step === 1) {
        step++;
        const results = ctx.messages.filter((m) => m.role === 'toolResult');
        expect(JSON.stringify(results[0])).toContain(firstObjId);
        expect(JSON.stringify(results[1])).toContain('Beyond 20 content');
        expect(JSON.stringify(results[2])).toContain('仅为项目内保存的链接信息');
        expect(JSON.stringify(results[3])).toContain('Second distinct page');
        expect(JSON.stringify(results[4])).toContain('Second paragraph real text');
        expect(results[5]).toMatchObject({ isError: true });
        expect(JSON.stringify(results[5])).toContain('Office');
        expect(results[6]).toMatchObject({ isError: true });
        // Now create a topic card citing the actively read object revision!
        return [
          call('create_topic', {
            title: 'Synthesized Card',
            text: 'Based on discovered card and notes',
            x: 100,
            y: 120,
            sources: [firstRevId, docRevId]
          })
        ];
      }
      return [{ type: 'text', text: 'all reads verified' }];
    })
  });

  await send('discover and read');
  expect(await settled()).toMatchObject({ status: 'completed' });
  const created = p().workspace.canvas().nodes.find((n) => n.content.title === 'Synthesized Card')!;
  expect(created.inputs.map((i) => i.revisionId).sort()).toEqual([docRevId, firstRevId].sort());
}, 30000);

it('V05: delivers high-res detail & cropped region pixels, image purpose, native & compat tool-image paths, mutable-file replay honesty, and mid-run vision block', async () => {
  // Create a 1000x600 PNG: left half RED (#e02020), right half GREEN (#20c840)
  const redHalf = await sharp({ create: { width: 500, height: 600, channels: 3, background: '#e02020' } }).png().toBuffer();
  const greenHalf = await sharp({ create: { width: 500, height: 600, channels: 3, background: '#20c840' } }).png().toBuffer();
  const compositePath = join(p().info.path, 'two-tone.png');
  await sharp({ create: { width: 1000, height: 600, channels: 3, background: '#000000' } })
    .composite([
      { input: redHalf, left: 0, top: 0 },
      { input: greenHalf, left: 500, top: 0 }
    ])
    .png()
    .toFile(compositePath);

  const [imgFile] = await assets.scan(projectId);
  const imgObjId = randomUUID();
  const imgRevId = randomUUID();
  p().workspace.execute({
    type: 'batch',
    actions: [
      {
        type: 'create',
        objectId: imgObjId,
        revisionId: imgRevId,
        kind: 'image',
        content: { version: 1, title: 'two-tone.png', text: '' },
        assets: [],
        inputs: [],
        files: [{ fileId: imgFile.id, role: 'source' }]
      }
    ]
  });

  // 1) Test explicit image with purpose + read_image overview/detail/region on REAL Responses wire (compat mode)
  const traces=new DebugTraces(root,()=>true);
  service=new ModelService(config,async()=>({kind:'credential',status:'saved',key:canary}),()=>{},undefined,{traces});
  wire();
  fixture.tool('read_image', { objectId: imgObjId, mode: 'overview' });
  fixture.tool('read_image', {
    objectId: imgObjId,
    mode: 'region',
    region: { x: 550, y: 100, width: 400, height: 400 }
  });
  const ref: ExplicitAiRef = {
    key: 'img-1',
    objectId: imgObjId,
    revisionId: imgRevId,
    kind: 'image',
    title: 'two-tone.png',
    isFixedRevision: false,
    fileId: imgFile.id,
    purpose: '参考材质'
  };
  await send('检查右侧材质细节', [ref]);
  expect(await settled()).toMatchObject({ status: 'completed' });

  // Verify explicit image purpose and detail dimensions on wire req[0]
  const req0Json = JSON.stringify(fixture.requests[0].body!.input);
  expect(req0Json).toContain('参考材质');
  expect(req0Json).toContain('原图 1000×600');

  // Verify overview (<=512px) and green region crop (400x400) decoded from real wire req[2]
  const wireImages = fixture.requests[2].body!.input.flatMap((m) =>
    Array.isArray(m.content) ? m.content.filter((part) => part.image_url).map((part) => part.image_url!) : []
  );
  expect(wireImages.length).toBeGreaterThanOrEqual(3);
  const overviewBuf = Buffer.from(wireImages[1].split(',')[1], 'base64');
  const regionBuf = Buffer.from(wireImages[2].split(',')[1], 'base64');
  expect((await sharp(overviewBuf).metadata()).width).toBe(512);
  expect((await sharp(regionBuf).metadata())).toMatchObject({ width: 400, height: 400 });
  const regionRgb = await sharp(regionBuf).resize(1, 1).raw().toBuffer();
  expect(regionRgb[1]).toBeGreaterThan(regionRgb[0] * 2); // GREEN dominant!

  const files=await Promise.all((await readdir(traces.directory)).map(file=>readFile(join(traces.directory,file),'utf8')));
  const traceText=files.join('\n');
  expect(traceText).not.toContain(canary);
  expect(traceText).not.toContain(regionBuf.toString('base64'));
  const records=files.map(raw=>JSON.parse(raw));
  const traceWire=JSON.stringify(records.find(r=>r.step===3)?.wire);
  expect(traceWire).toContain('"refKey":"img-1"');
  expect(traceWire).toContain('"region":{"x":550,"y":100,"width":400,"height":400}');
  expect(traceWire).not.toContain('unknown-at-wire');
  // 2) Test native supportsToolResultImages: true path on real Responses wire
  config.change({ type: 'model', model: { ...profile, supportsToolResultImages: true } });
  const beforeNative = fixture.requests.length;
  fixture.tool('read_image', { fileId: imgFile.id, mode: 'detail', maxSide: 1000 });
  await send('原生读取细节');
  expect(await settled()).toMatchObject({ status: 'completed' });
  const nativeToolOutput = [...fixture.requests[beforeNative + 1].body!.input]
    .reverse()
    .find((m) => m.type === 'function_call_output');
  expect(Array.isArray(nativeToolOutput?.output)).toBe(true);
  const nativeImgUrl = (nativeToolOutput!.output as Array<{ image_url?: string }>).find((p) => p.image_url)?.image_url;
  expect(nativeImgUrl).toBeTruthy();
  expect((await sharp(Buffer.from(nativeImgUrl!.split(',')[1], 'base64')).metadata()).width).toBe(1000);

  // 3) Mutate ordinary file on disk -> historical replay of fileId observation must NOT spoof new bytes
  await sharp({ create: { width: 1000, height: 600, channels: 3, background: '#1122ee' } })
    .png()
    .toFile(compositePath);
  const beforeFollow = fixture.requests.length;
  await send('回顾刚才的图片');
  expect(await settled()).toMatchObject({ status: 'completed' });
  expect(JSON.stringify(fixture.requests[beforeFollow].body!.input)).toContain('源文件已变更，无法重放原版本像素');

  // 4) Mid-run switch to non-vision model when current turn has pixels -> explicitly blocked
  const textOnly = { ...profile, id: randomUUID(), modelId: 'text-only', supportsVision: false, supportsToolResultImages: false };
  config.change({ type: 'model', model: textOnly });
  fixture.setMode('gate');
  fixture.tool('read_workspace', {});
  await send('带图后切模型', [ref]);
  await expect.poll(() => events.some((e) => e.type === 'tool')).toBe(true);
  await req({ type: 'settings', projectId, sessionId, modelId: textOnly.id, thinking: null });
  fixture.setMode('normal');
  fixture.release();
  expect(await settled()).toMatchObject({ status: 'failed', reason: expect.stringContaining('vision-required') });
}, 30000);

it('V06: folds stale large tool results and past pixels under tight budget without mutating raw history or auto-writing Memory', async () => {
  const largeMd = join(p().info.path, 'large.md');
  await writeFile(largeMd, 'A'.repeat(3500) + '\n\n' + 'B'.repeat(3500));
  const [mdFile] = await assets.scan(projectId);

  let callStep = 0;
  const captured: TranscriptContext[] = [];
  wire({
    streamFn: scripted((ctx) => {
      captured.push(ctx);
      if (callStep === 0) {
        callStep++;
        return [call('read_material', { fileId: mdFile.id, start: 1, count: 2 })];
      }
      return [{ type: 'text', text: 'done reading large doc' }];
    })
  });
  await send('read large doc');
  expect(await settled()).toMatchObject({ status: 'completed' });
  const rawBefore = entries(p().db, sessionId);

  // Tighten contextWindow so folding kicks in without compacting or losing current turn
  memory.saveManual(projectId, 0, '约束记录：' + 'M'.repeat(4000));
  config.change({ type: 'model', model: { ...profile, contextWindow: 7950 } });
  await send('short follow up');
  expect(await settled()).toMatchObject({ status: 'completed', reason: null });

  const lastCtx = JSON.stringify(captured.at(-1));
  expect(lastCtx).toContain('陈旧工具正文已折叠');
  // Raw session entries untouched and Memory NOT auto-modified
  expect(entries(p().db, sessionId).slice(0, rawBefore.length)).toEqual(rawBefore);
  expect(memory.get(projectId).version).toBe(1);
});

it.each(['约', 'a', '约😀"\\\n'])(
  'F02: fits long memory (pattern %j) in a 12k context without compacting short history', async pattern => {
    const content = pattern.repeat(Math.ceil(40_000 / pattern.length));
    const state = memory.saveManual(projectId, 0, content).state;
    config.change({ type: 'model', model: { ...profile, contextWindow: 12_000 } });
    const draft = { text: 'short request', refs: [] };
    const inspected = await runtime.inspect(projectId, sessionId, draft);
    expect(inspected).toMatchObject({ status: 'inspected', projection: {
      memory: { coverage: 'partial', totalChars: content.length },
      budget: { estimatedTokens: expect.toSatisfy((value: number) => value <= 10_976), inputTokens: 10_976,
        autoCompactionConsidered: false }
    } });
    expect(fixture.requests).toHaveLength(0);
    expect(entries(p().db, sessionId)).toHaveLength(0);
    expect(p().db.prepare('SELECT COUNT(*) AS n FROM run_deliveries').get()?.n).toBe(0);

    for (const text of [draft.text, 'second short request', 'third short request']) {
      const runId = await send(text);
      expect(await settled()).toMatchObject({ status: 'completed' });
      const delivery = readDelivery(p().db, runId)!;
      expect(delivery).toMatchObject({ memoryCoverage: 'partial', memoryVersion: state.version,
        memoryRevisionId: state.revisionId, totalChars: content.length });
      const wire = fixture.requests.at(-1)!.body!.input;
      const tail = wire.at(-1)!.content![0].text!;
      expect(JSON.stringify(wire)).toContain(text);
      const sent = tail.slice(tail.indexOf(']\n', tail.indexOf('[当前权威项目记忆')) + 2, tail.indexOf('\n…[项目记忆'));
      expect(sent).toBe(content.slice(0, delivery.deliveredChars));
      expect(sent).not.toMatch(/[\uD800-\uDFFF]/u);
      expect(tail).toContain(`startChar=${delivery.deliveredChars}`);
    }
    expect(fixture.requests).toHaveLength(3);
    expect(checkpoint(p().db, sessionId)).toBeNull();
  }
);

it('F02: keeps explicit material and the complete user input when memory text must be omitted', async () => {
  const content = '😀\u0001"\\中文'.repeat(6_000);
  const state = memory.saveManual(projectId, 0, content).state;
  config.change({ type: 'model', model: { ...profile, contextWindow: 12_824 } });
  const objectId = randomUUID(), revisionId = randomUUID();
  const title = '冻结参考';
  const sourceText = '必须完整送达的显式材料';
  p().workspace.execute({ type: 'batch', actions: [
    { type: 'create', kind: 'topic', objectId, revisionId, content: { version: 1, title, text: sourceText },
      assets: [], inputs: [] }
  ] });
  // The declared tools and complete input leave only the memory omission notice.
  const text = '请核对显式材料 ' + 'a'.repeat(10_838);
  const runId = await send(text, [{ key: objectId, objectId, revisionId, kind: 'topic', title, isFixedRevision: false }]);
  const run = await settled();
  expect(run.status, run.reason ?? undefined).toBe('completed');
  const wire = fixture.requests[0].body!.input;
  const parts = wire.flatMap(item => item.content ?? []).map(part => part.text ?? '');
  expect(parts).toContain(text);
  expect(parts.find(part => part.includes('发送时的冻结引用'))).toEqual(expect.stringContaining(sourceText));
  expect(parts.at(-1)).toContain(`memory_read(version=${state.version}, startChar=0)`);
  expect(readDelivery(p().db, runId)).toMatchObject({ memoryCoverage: 'omitted', memoryVersion: state.version,
    memoryRevisionId: state.revisionId, deliveredChars: 0, totalChars: content.length });
});

it('F03: reads a bounded range from the same memory on the next real Responses step', async () => {
  const content = 'a'.repeat(20_000) + '边界😀"\\正文\n'.repeat(2_000);
  const state = memory.saveManual(projectId, 0, content).state;
  config.change({ type: 'model', model: { ...profile, contextWindow: 12_000 } });
  const startChar = 20_001;
  fixture.tool('memory_read', { version: state.version, startChar, maxChars: 1_024 });
  const runId = await send('read a later section of the memory');
  expect(await settled()).toMatchObject({ status: 'completed' });
  expect(fixture.requests).toHaveLength(2);
  const payload = fixture.requests[1].body!.input.find(item => item.type === 'function_call_output')!;
  const returned = JSON.parse(typeof payload.output === 'string' ? payload.output : payload.output![0].text!);
  const readEntry = (await view()).entries.find(entry => entry.tool === 'memory_read');
  expect(returned).toMatchObject({ version: state.version, revisionId: state.revisionId, startChar,
    endChar: expect.any(Number), hasMore: true, totalChars: content.length });
  expect(returned.content).toBe(content.slice(startChar, returned.endChar));
  expect(returned.content.length).toBeLessThanOrEqual(1_024);
  expect(returned.content.isWellFormed()).toBe(true);
  expect(returned.next).toMatchObject({ startChar: returned.endChar, version: state.version });
  expect(readEntry).toMatchObject({ deliveryStatus: 'sent', readingRange: expect.stringContaining(`${startChar}–${returned.endChar}`) });
  const memorySteps = entries(p().db, sessionId).flatMap(entry => entry.memoryDelivery ? [entry.memoryDelivery] : []);
  expect(memorySteps[0]).toMatchObject({ coverage: 'partial', memoryVersion: state.version });
  expect(memorySteps[1].deliveredChars).toBeLessThan(memorySteps[0].deliveredChars);
  expect(readDelivery(p().db, runId)).toMatchObject({ memoryCoverage: 'partial', deliveredChars: memorySteps[1].deliveredChars });
  expect(memory.get(projectId).content).toBe(content);
  await send('resume after reading');
  expect(await settled()).toMatchObject({ status: 'completed' });
  const folded = fixture.requests.at(-1)!.body!.input.find(item => item.type === 'function_call_output')!;
  const foldedText = typeof folded.output === 'string' ? folded.output : folded.output![0].text!;
  expect(foldedText).toContain('陈旧工具正文已折叠');
  expect(foldedText).toContain(JSON.stringify({ version: state.version, revisionId: state.revisionId,
    startChar, endChar: returned.endChar, totalChars: content.length }).slice(1));
  expect(foldedText).not.toContain('边界');
});

it('F03: reads short memory by default, bounds long pages at Unicode boundaries and reports stale versions', async () => {
  config.change({ type: 'model', model: { ...profile, contextWindow: 12_000 } });
  const initial = memory.saveManual(projectId, 0, '短记忆😀').state;
  const outputs = (request: number) => fixture.requests[request].body!.input
    .filter(item => item.type === 'function_call_output')
    .map(({ output }) => JSON.parse(typeof output === 'string' ? output : output![0].text!));
  fixture.tool('memory_read', {});
  await send('read the short memory');
  expect(await settled()).toMatchObject({ status: 'completed' });
  expect(outputs(1).at(-1)).toEqual({ version: initial.version, revisionId: initial.revisionId,
    startChar: 0, endChar: initial.content.length, totalChars: initial.content.length,
    content: initial.content, hasMore: false, next: null });

  const content = 'a'.repeat(1023) + '😀' + '长'.repeat(38_975);
  const state = memory.saveManual(projectId, initial.version, content).state;
  fixture.tool('memory_read', {});
  fixture.tool('memory_read', { version: state.version, startChar: 1023, maxChars: 2 });
  fixture.tool('memory_read', { version: initial.version, startChar: 1023 });
  await send('read the latest memory in pages');
  expect(await settled()).toMatchObject({ status: 'completed' });
  expect(fixture.requests).toHaveLength(6);
  expect(outputs(3).at(-1)).toMatchObject({ version: state.version, revisionId: state.revisionId,
    content: content.slice(0, 1023), startChar: 0, endChar: 1023, totalChars: content.length, hasMore: true,
    next: { version: state.version, startChar: 1023 } });
  expect(outputs(4).at(-1)).toMatchObject({ version: state.version, content: '😀', startChar: 1023, endChar: 1025 });
  const stale = outputs(5).at(-1);
  expect(stale).toMatchObject({ code: 'conflict', version: state.version, revisionId: state.revisionId,
    next: { version: state.version, startChar: 0 } });
  expect(stale).not.toHaveProperty('content');
  expect(memory.get(projectId)).toMatchObject({ version: state.version, content });
});

it('V07 & V08: enforces Tier 1 Memory source verification, OCC concurrency, independent forward Undo, and exact Memory provenance binding', async () => {
  // Seed a session with real user message, assistant message, toolResult, and queued unconsumed steer
  let userSeq = 0;
  let assistantSeq = 0;
  let toolSeq = 0;
  let step = 0;
  wire({
    streamFn: scripted(() => {
      if (step === 0) {
        step++;
        return [call('read_workspace', {})];
      }
      return [{ type: 'text', text: '建议采用磨砂工艺' }];
    })
  });
  await send('我们正式拍板：外壳采用磨砂钛灰');
  await settled();
  const hist = entries(p().db, sessionId);
  userSeq = hist.find((e) => e.message.role === 'user')!.seq;
  assistantSeq = hist.find((e) => e.message.role === 'assistant')!.seq;
  toolSeq = hist.find((e) => e.message.role === 'toolResult')!.seq;

  // Reject assistant, toolResult, forged seq, cross-session, and unconsumed queued steer as user source
  const otherSess = await createSess();
  await send('other session user message', [], otherSess);
  await settled(otherSess);
  const otherUserSeq = entries(p().db, otherSess)[0].seq;
  const queuedRunId = entries(p().db, sessionId)[0].runId;
  p().db
    .prepare('INSERT INTO session_entries VALUES(?,99,?,?)')
    .run(sessionId, queuedRunId, JSON.stringify({ message: { role: 'user', timestamp: 1, content: 'unconsumed steer' }, queued: true, steerId: randomUUID() }));

  expect(() =>
    memory.applyAgentUpdate(projectId, sessionId, {
      expectedVersion: 0,
      mode: 'append',
      newText: 'bad',
      summary: 'bad',
      source: { sessionId, seq: assistantSeq, runId: queuedRunId }
    })
  ).toThrow(/真实用户消息/);
  expect(() =>
    memory.applyAgentUpdate(projectId, sessionId, {
      expectedVersion: 0,
      mode: 'append',
      newText: 'bad',
      summary: 'bad',
      source: { sessionId, seq: toolSeq, runId: queuedRunId }
    })
  ).toThrow(/真实用户消息/);
  expect(() =>
    memory.applyAgentUpdate(projectId, sessionId, {
      expectedVersion: 0,
      mode: 'append',
      newText: 'bad',
      summary: 'bad',
      source: { sessionId, seq: 99, runId: queuedRunId }
    })
  ).toThrow(/未在步边界取用/);
  expect(() =>
    memory.applyAgentUpdate(projectId, sessionId, {
      expectedVersion: 0,
      mode: 'append',
      newText: 'bad',
      summary: 'bad',
      source: { sessionId: otherSess, seq: otherUserSeq, runId: entries(p().db, otherSess)[0].runId }
    })
  ).toThrow(/当前会话/);
  expect(() =>
    memory.applyAgentUpdate(projectId, sessionId, {
      expectedVersion: 0,
      mode: 'append',
      newText: 'bad',
      summary: 'bad',
      source: { sessionId, seq: 9999, runId: randomUUID() }
    })
  ).toThrow(/找不到/);

  // Unknown Tier 1 tool must still be blocked by beforeToolCall
  let tier1Step = 0;
  wire({
    streamFn: scripted(() => (tier1Step++ === 0 ? [call('rogue_tier1', {})] : [{ type: 'text', text: 'ok' }])),
    tools: (host) => [
      ...workspaceTools(host),
      {
        name: 'rogue_tier1',
        tier: 1,
        label: 'rogue',
        description: 'rogue',
        parameters: { type: 'object' },
        async execute() {
          throw new Error('must not execute');
        }
      }
    ]
  });
  await send('try rogue');
  await settled();
  expect(JSON.stringify(entries(p().db, sessionId).at(-2))).toContain('未授权的 Tier 1');

  // Valid Tier 1 memory_update via Agent + revise old decision + UI recordExplicit
  let memStep = 0;
  wire({
    streamFn: scripted(() => {
      if (memStep === 0) {
        memStep++;
        return [
          call('memory_update', {
            expectedVersion: 0,
            mode: 'append',
            newText: '# 设计决定\n- 外壳表面：磨砂钛灰',
            summary: '记入外壳表面决定',
            sourceSeq: userSeq
          })
        ];
      }
      return [{ type: 'text', text: '已记入项目记忆' }];
    })
  });
  await send('请记入上面拍板的表面工艺');
  expect(await settled()).toMatchObject({ status: 'completed' });
  const v1 = memory.get(projectId);
  expect(v1.version).toBe(1);
  expect(v1.content).toContain('磨砂钛灰');
  expect(v1.lastChange).toMatchObject({ actor: 'agent', sourceKind: 'user_message', sourceSeq: userSeq });

  // Verify exact Memory provenance binding: model sees v1, concurrently another session commits v2 BEFORE create_topic runs!
  // Created topic MUST record memoryVersion=1 (v1.revisionId), NOT v2!
  let provStep = 0;
  wire({
    streamFn: scripted(() => {
      if (provStep === 0) {
        provStep++;
        // Concurrent session advances memory to v2 right after model sees v1
        memory.saveManual(projectId, 1, '# 设计决定\n- 外壳表面：阳极银（v2）');
        return [call('create_topic', { title: 'Provenance Card', text: 'Created from v1', x: 50, y: 50 })];
      }
      return [{ type: 'text', text: 'card created' }];
    })
  });
  await send('创建一张卡');
  expect(await settled()).toMatchObject({ status: 'completed' });
  const card = p().workspace.canvas().nodes.find((n) => n.content.title === 'Provenance Card')!;
  const cardRev = p().workspace.revision(card.revisionId);
  expect(cardRev.memoryRef).toMatchObject({
    memoryRevisionId: v1.revisionId,
    memoryVersion: 1,
    coverage: 'full'
  });

  // OCC conflict on stale expectedVersion=1 (current is 2)
  const conflictRes = memory.request({ type: 'save', projectId, expectedVersion: 1, content: 'stale overwrite' });
  expect(conflictRes).toMatchObject({ ok: false, error: { code: 'conflict', baseline: 1 } });
  expect(memory.get(projectId).content).toContain('阳极银');

  // Independent Memory Undo commits forward revision (v3), does NOT touch canvas or old card provenance
  const explicitRec = memory.recordExplicit(projectId, {
    expectedVersion: 2,
    sessionId,
    seq: userSeq,
    runId: queuedRunId,
    appendText: '- 明确补充：保留 USB-C 接口'
  });
  expect(explicitRec.state.version).toBe(3);
  const undone = memory.undo(projectId, explicitRec.undoToken!);
  expect(undone.state.version).toBe(4);
  expect(undone.state.content).not.toContain('USB-C');
  expect(p().workspace.canvas().nodes.some((n) => n.content.title === 'Provenance Card')).toBe(true);
  expect(p().workspace.revision(card.revisionId).memoryRef?.memoryVersion).toBe(1);
  // Stale/reused undo token rejected
  expect(() => memory.undo(projectId, explicitRec.undoToken!)).toThrow(/失效/);
});

it('V09 & V10: loads 4 Skill sources, enforces scope/inheritance/conflicts, realpath containment on Windows symlink/junction, and delivers autonomous + explicit Skill content', async () => {
  // Prepare user, external, and project skills
  const userSkillDir = join(projects.dataDirectory, 'skills', 'user-cmf');
  const extRoot = join(root, 'external-skills');
  const extSkillDir = join(extRoot, 'ext-pack');
  const projSkillDir = join(p().info.path, '.morpho', 'skills', 'proj-only');
  const invalidSkillDir = join(projects.dataDirectory, 'skills', 'bad-yaml');
  await mkdir(userSkillDir, { recursive: true });
  await mkdir(join(extSkillDir, 'references'), { recursive: true });
  await mkdir(projSkillDir, { recursive: true });
  await mkdir(invalidSkillDir, { recursive: true });

  await writeFile(
    join(userSkillDir, 'SKILL.md'),
    '---\nname: cmf-guide\ndescription: User CMF method\n---\n# User CMF Body\nUse tactile matte finishes.\n'
  );
  await writeFile(
    join(extSkillDir, 'SKILL.md'),
    '---\nname: ext-method\ndescription: External review method\n---\n# External Body\nInitial external text.\n'
  );
  await writeFile(join(extSkillDir, 'references', 'notes.md'), 'Reference detail inside external skill.');
  await writeFile(
    join(projSkillDir, 'SKILL.md'),
    '---\nname: project-special\ndescription: Project specific skill\n---\n# Project Skill Body\n'
  );
  // Invalid YAML with custom tag must be rejected cleanly
  await writeFile(
    join(invalidSkillDir, 'SKILL.md'),
    '---\nname: !!js/function "function(){}"\ndescription: bad\n---\nbody\n'
  );

  // Mount external dir
  const mounted = skills.mountDirectory(extRoot, 'ExtSkills', projectId);
  const extSkill = mounted.skills.find((s) => s.name === 'ext-method')!;
  const projSkill = mounted.skills.find((s) => s.name === 'project-special')!;
  const userSkill = mounted.skills.find((s) => s.name === 'cmf-guide')!;
  const badSkill = mounted.skills.find((s) => s.id === 'user:bad-yaml')!;

  // Builtin enabled by default; user, external, project disabled by default; invalid excluded
  expect(mounted.effectiveIds).toEqual([
    'builtin:concept-divergence', 'builtin:concept-refinement', 'builtin:design-critique',
    'builtin:design-definition', 'builtin:research-synthesis'
  ]);
  expect(extSkill.effectiveEnabled).toBe(false);
  expect(projSkill.effectiveEnabled).toBe(false);
  expect(userSkill.effectiveEnabled).toBe(false);
  expect(badSkill.status).toBe('invalid');
  expect(badSkill.error).toContain('YAML');

  // Enable external globally & project-only in project; test duplicate-name conflict!
  skills.setGlobalState(extSkill.id, true, projectId);
  skills.setProjectOverride(projectId, projSkill.id, 'enable');
  const dupDir = join(projects.dataDirectory, 'skills', 'dup-ext');
  await mkdir(dupDir, { recursive: true });
  await writeFile(
    join(dupDir, 'SKILL.md'),
    '---\nname: ext-method\ndescription: Duplicate copy\n---\n# Duplicate\n'
  );
  skills.setGlobalState('user:dup-ext', true, projectId);
  const conflicted = skills.catalog(projectId, true);
  expect(conflicted.skills.find((s) => s.id === extSkill.id)).toMatchObject({ conflict: true, effectiveEnabled: false });
  expect(conflicted.effectiveIds).not.toContain(extSkill.id);
  // Explicit selection of conflicted skill rejected with draft preserved
  await expect(send('try conflicted', [], sessionId, [extSkill.id])).rejects.toThrow(/冲突/);

  // Resolve conflict by disabling duplicate copy
  skills.setGlobalState('user:dup-ext', false, projectId);
  expect(skills.catalog(projectId, true).effectiveIds).toContain(extSkill.id);

  // Security: create outside secret + symlink & Windows junction inside extSkillDir -> MUST BE REJECTED
  const secretFile = join(root, 'outside-secret.txt');
  await writeFile(secretFile, 'TOP_SECRET_OUTSIDE');
  const outsideDir = join(root, 'outside-dir');
  await mkdir(outsideDir, { recursive: true });
  await writeFile(join(outsideDir, 'leak.md'), 'JUNCTION_LEAK');
  await symlink(outsideDir, join(extSkillDir, 'escape-junction'), 'junction');
  let fileSymlinkCreated = false;
  try {
    await symlink(secretFile, join(extSkillDir, 'escape-file.md'), 'file');
    fileSymlinkCreated = true;
  } catch {
    /* Windows without Developer Mode may disallow file symlinks; junction always works */
  }

  expect(() => skills.readSkillFile(projectId, extSkill.id, '../outside-secret.txt')).toThrow(/不合法|越出|禁止/);
  expect(() => skills.readSkillFile(projectId, extSkill.id, 'C:\\Windows\\win.ini')).toThrow(/不合法/);
  expect(() => skills.readSkillFile(projectId, extSkill.id, '\\\\server\\share\\file.md')).toThrow(/不合法/);
  expect(() => skills.readSkillFile(projectId, extSkill.id, 'escape-junction/leak.md')).toThrow(/越出/);
  if (fileSymlinkCreated) {
    expect(() => skills.readSkillFile(projectId, extSkill.id, 'escape-file.md')).toThrow(/越出/);
  }
  expect(() => skills.readSkillFile(projectId, userSkill.id, 'SKILL.md')).toThrow(/未启用/);

  // Autonomous skill_read + explicit skill selection into real Responses wire!
  fixture.tool('skill_read', { skillId: 'builtin:research-synthesis', path: 'references/evidence-levels.md' });
  await send('使用外部方法和研究综合', [], sessionId, [extSkill.id]);
  expect(await settled()).toMatchObject({ status: 'completed' });

  const wireReq0 = JSON.stringify(fixture.requests[0].body!.input);
  const wireReq1 = JSON.stringify(fixture.requests[1].body!.input);
  expect(wireReq0).toContain('Initial external text.');
  expect(wireReq1).toContain('证据分级参考');

  // Modifying SKILL.md on disk does NOT mutate previously recorded history, while new read sees new body
  await writeFile(
    join(extSkillDir, 'SKILL.md'),
    '---\nname: ext-method\ndescription: External review method\n---\n# External Body\nUpdated external text V2.\n'
  );
  expect(JSON.stringify(entries(p().db, sessionId))).toContain('Initial external text.');
  expect(skills.readSkillFile(projectId, extSkill.id, 'SKILL.md').text).toContain('Updated external text V2.');
});

it('PM-17 refreshes the Skill prefix and read permissions between steps while preserving delivered and explicit content', async () => {
  const path = join(projects.dataDirectory, 'skills', 'step-test');
  const skillId = 'user:step-test';
  await mkdir(path, { recursive: true });
  const write = (description: string, body: string) => writeFile(join(path, 'SKILL.md'),
    `---\nname: step-test\ndescription: ${description}\n---\n${body}\n`);
  await write('Step version one', 'Original frozen Skill body');
  skills.setGlobalState(skillId, true);
  const contexts: TranscriptContext[] = [];
  wire({ streamFn: scripted(async context => {
    contexts.push(structuredClone(context));
    if (contexts.length === 1) {
      await write('Step version two', 'New autonomous Skill body');
      return [call('skill_read', { skillId })];
    }
    if (contexts.length === 2) {
      skills.setGlobalState(skillId, false);
      return [call('skill_read', { skillId })];
    }
    return [{ type: 'text', text: 'Done' }];
  }) });
  await send('Read both versions', [], sessionId, [skillId]);
  expect(await settled()).toMatchObject({ status: 'completed' });
  expect(contexts).toHaveLength(3);
  const prefix = contexts.map(context => JSON.stringify(context.messages[0]));
  expect(prefix[0]).toContain('description: Step version one');
  expect(prefix[0]).toContain('id: builtin:concept-refinement | name: concept-refinement | description:');
  expect(prefix[0]).not.toContain('汇报实际改动');
  expect(prefix[0]).not.toContain('Original frozen Skill body');
  expect(JSON.stringify(contexts[0].messages)).toContain('Original frozen Skill body');
  expect(prefix[1]).toContain('description: Step version two');
  expect(prefix[1]).not.toContain('New autonomous Skill body');
  expect(prefix[2]).not.toContain(skillId);
  expect(JSON.stringify(contexts[2].messages)).toContain('New autonomous Skill body');
  expect(JSON.stringify(contexts[2].messages)).toContain('当前未启用');
  const transcript = entries(p().db, sessionId);
  expect(JSON.stringify(transcript[0])).toContain('Original frozen Skill body');
  const reads = (await view()).entries.filter(entry => entry.skillUsed);
  expect(reads).toHaveLength(1);
  expect(reads[0].skillUsed).toMatchObject({ id: skillId, name: 'step-test', path: 'SKILL.md' });
  expect(fixture.requests).toHaveLength(0);
});

it('V12: blocks same-batch side effects on Memory SQLite storage failure and exports memory + session + uncommitted rescue data', async () => {
  await send('确认决定：采用铝合金框架');
  await settled();
  const userSeq = entries(p().db, sessionId).find((e) => e.message.role === 'user')!.seq;

  // Inject real SQLite write failure on memory_revisions
  p().db.exec("CREATE TRIGGER fail_mem BEFORE INSERT ON memory_revisions BEGIN SELECT RAISE(FAIL,'disk full memory'); END");

  let step = 0;
  wire({
    streamFn: scripted(() => {
      if (step++ === 0) {
        return [
          call('memory_update', {
            expectedVersion: 0,
            mode: 'append',
            newText: '- 铝合金框架',
            summary: '记录框架材料',
            sourceSeq: userSeq
          }),
          call('create_topic', { title: 'Should Be Blocked', text: 'must not commit', x: 10, y: 10 })
        ];
      }
      return [{ type: 'text', text: 'unreachable' }];
    })
  });

  await send('写入记忆并创建卡片');
  const run = await settled();
  expect(run.status).toBe('failed');
  // Subsequent side-effect tool in same batch was blocked!
  expect(p().workspace.canvas().nodes).toHaveLength(0);
  // Close is refused while unsaved rescue state exists
  expect((await runtime.close(projectId)).ok).toBe(false);

  // Rescue exports consistent SQLite, memory.json, sessions.json, and uncommitted.json with all three drafts!
  const rescue = await projects.request({
    type: 'rescue',
    projectId,
    directory: root,
    uncommitted: {
      commands: [],
      draft: { version: 1, title: 'Topic draft', text: 'unsaved topic' },
      chatDraft: { sessionId, draft: { text: 'unsaved chat', refs: [], skills: ['builtin:design-definition'] } },
      memoryDraft: { expectedVersion: 0, content: 'unsaved manual memory edit' }
    }
  });
  expect(rescue.ok).toBe(true);
  if (rescue.ok) {
    const dir = rescue.value.exportPath!;
    expect(await readFile(join(dir, 'memory.json'), 'utf8')).toContain('铝合金框架');
    expect(await readFile(join(dir, 'sessions.json'), 'utf8')).toContain(sessionId);
    const unc = JSON.parse(await readFile(join(dir, 'uncommitted.json'), 'utf8'));
    expect(unc.memoryDraft).toEqual({ expectedVersion: 0, content: 'unsaved manual memory edit' });
    expect(unc.chatDraft.draft.skills).toEqual(['builtin:design-definition']);
  }

  // Drop memory trigger and verify production recovery:
  // 1) Session retrySave clears session failure ONLY; memory failure remains and still blocks close!
  p().db.exec('DROP TRIGGER fail_mem');
  await req({ type: 'retrySave', projectId, sessionId });
  expect(memory.get(projectId).hasUnsavedFailure).toBe(true);
  expect(p().info.saveError).toBeTruthy();
  expect((await runtime.close(projectId)).ok).toBe(false);

  // 2) Inject project_settings failure too, then discard memory failure -> ONLY memory failure clears, project-settings remains!
  p().db.exec("CREATE TRIGGER fail_proj_settings BEFORE INSERT ON project_settings BEGIN SELECT RAISE(FAIL,'settings write fail'); END");
  expect(
    prefs.request({
      type: 'setProjectInstructions',
      projectId,
      expectedRowVersion: 1,
      overview: 'failed overview',
      instructions: 'failed inst'
    })
  ).toMatchObject({ ok: false, error: { code: 'storage' } });
  expect(prefs.getProjectInstructions(projectId).hasUnsavedFailure).toBe(true);

  const discarded = memory.request({ type: 'discardFailure', projectId });
  expect(discarded).toMatchObject({ ok: true, value: { state: { hasUnsavedFailure: false } } });
  expect(p().memoryRescue).toHaveLength(0);
  // Unrelated project-settings failure is NOT cleared by memory discard
  expect(prefs.getProjectInstructions(projectId).hasUnsavedFailure).toBe(true);
  expect(p().info.saveError).toContain('项目指令保存失败');

  // 3) Drop settings trigger and save via production entrypoint -> clears project-settings failure & saveError
  p().db.exec('DROP TRIGGER fail_proj_settings');
  expect(
    prefs.request({
      type: 'setProjectInstructions',
      projectId,
      expectedRowVersion: 1,
      overview: 'recovered overview',
      instructions: 'recovered inst'
    })
  ).toMatchObject({ ok: true, value: { project: { hasUnsavedFailure: false, instructions: 'recovered inst' } } });
  expect(p().info.saveError).toBeNull();

  // 4) Also verify manual Memory retry save clears a failed Memory save without touching internal fields
  p().db.exec("CREATE TRIGGER fail_mem2 BEFORE INSERT ON memory_revisions BEGIN SELECT RAISE(FAIL,'disk full 2'); END");
  expect(memory.request({ type: 'save', projectId, expectedVersion: 0, content: '# Recovered Memory' })).toMatchObject({
    ok: false,
    error: { code: 'storage' }
  });
  expect(memory.get(projectId).hasUnsavedFailure).toBe(true);
  expect((await runtime.close(projectId)).ok).toBe(false);
  p().db.exec('DROP TRIGGER fail_mem2');
  expect(memory.request({ type: 'save', projectId, expectedVersion: 0, content: '# Recovered Memory' })).toMatchObject({
    ok: true,
    value: { state: { version: 1, content: '# Recovered Memory', hasUnsavedFailure: false } }
  });
  expect(p().info.saveError).toBeNull();

  // 5) Continue using session normally and close cleanly via production runtime.close
  wire();
  await send('continue after recovery');
  expect(await settled()).toMatchObject({ status: 'completed' });
  expect((await runtime.close(projectId)).ok).toBe(true);
});

it('B3 & C2: distinguishes read-not-sent from sent tool results on stop and accepts consumed steer as valid Memory user source', async () => {
  await writeFile(join(p().info.path, 'brief.md'), 'Paragraph one\n\nParagraph two');
  const [mdFile] = await assets.scan(projectId);

  // Stop immediately during a tool batch so read_material finishes but no next model step is dispatched
  let step = 0;
  wire({
    streamFn: scripted(() => {
      if (step++ === 0) {
        return [call('read_material', { fileId: mdFile.id, start: 1, count: 2 }), call('stop_hook', {})];
      }
      return [{ type: 'text', text: 'unreachable' }];
    }),
    tools: (host) => [
      ...workspaceTools(host),
      {
        name: 'stop_hook',
        label: 'stop_hook',
        description: 'stop hook',
        parameters: { type: 'object' },
        async execute() {
          const runId = (await view()).live!.runId;
          await req({ type: 'stop', projectId, sessionId, runId });
          return { content: [{ type: 'text', text: 'stopped' }], details: {} };
        }
      }
    ]
  });

  await send('read then stop');
  expect(await settled()).toMatchObject({ status: 'stopped' });
  const afterStop = await view();
  const readEntry = afterStop.entries.find((e) => e.role === 'toolResult' && e.tool === 'read_material')!;
  expect(readEntry.deliveryStatus).toBe('read_not_sent');
  expect(readEntry.readingRange).toContain('第 1–2 段');

  // Verify consumed steer is accepted by memory_update as an authorized user source
  let steerStep = 0;
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  wire({
    streamFn: scripted(async (ctx) => {
      if (steerStep === 0) {
        steerStep++;
        await gate;
        return [{ type: 'text', text: 'initial step finished' }];
      }
      if (steerStep === 1) {
        steerStep++;
        const steerEntry = entries(p().db, sessionId).find(
          (e) => !e.queued && e.message.role === 'user' && e.message.content === '补充拍板：采用碳纤维支架'
        )!;
        expect(steerEntry).toBeTruthy();
        expect(ctx.messages.some((m) => m.role === 'user' && m.content === '补充拍板：采用碳纤维支架')).toBe(true);
        return [
          call('memory_update', {
            expectedVersion: 0,
            mode: 'append',
            newText: '# 补充决定\n- 支架材料：碳纤维',
            summary: '记入已取用补充的决定',
            sourceSeq: steerEntry.seq
          })
        ];
      }
      return [{ type: 'text', text: 'steer decision saved' }];
    })
  });
  const runId = await send('开始讨论');
  await expect.poll(async () => (await view()).live?.runId).toBe(runId);
  await req({ type: 'steer', projectId, sessionId, runId, text: '补充拍板：采用碳纤维支架' });
  releaseGate();
  expect(await settled()).toMatchObject({ status: 'completed' });
  expect(memory.get(projectId).content).toContain('碳纤维');
  expect(memory.get(projectId).lastChange?.sourceExcerpt).toContain('补充拍板：采用碳纤维支架');
  const sentMemEntry = (await view()).entries.find((e) => e.role === 'toolResult' && e.tool === 'memory_update')!;
  expect(sentMemEntry.deliveryStatus).toBe('sent');
});

it('Review Fix 2: preserves historical fidelity for autonomous mutable PDF page reads after file replacement and reopen', async () => {
  const pdfPath = join(p().info.path, 'mutable-spec.pdf');
  const originalPdf = await pdfFixture();
  await writeFile(pdfPath, originalPdf);
  const [pdfFile] = await assets.scan(projectId);
  expect(pdfFile.assetId).toBeNull();

  // Turn 1: Autonomous PDF scanned page pixel read on ordinary mutable file (NOT explicitly attached)
  fixture.tool('read_material', { fileId: pdfFile.id, start: 3, count: 1, pixel: true });
  await send('自主查看普通 PDF 第 3 页扫描图');
  expect(await settled()).toMatchObject({ status: 'completed' });
  const toolEntries = entries(p().db, sessionId).filter((e) => e.message.role === 'toolResult');
  expect(toolEntries[0].pixels?.[0]).toMatchObject({ fileId: pdfFile.id, variant: 'page', page: 3 });
  expect(toolEntries[0].pixels?.[0]?.fileSha256).toMatch(/^[a-f0-9]{64}$/);
  // Confirm real red scanned page pixels arrived on Turn 1 step 2 wire
  const firstWireImg = fixture.requests[1].body!.input
    .flatMap((m) => (Array.isArray(m.content) ? m.content.filter((part) => part.image_url) : []))
    .at(-1)?.image_url;
  expect(firstWireImg).toBeTruthy();

  // Mutate the ordinary PDF on disk (append trailing PDF comment bytes to produce a valid different version), close & reopen
  await writeFile(pdfPath, Buffer.concat([originalPdf, Buffer.from('\n% modified-version\n')]));
  const projPath = p().info.path;
  expect((await runtime.close(projectId)).ok).toBe(true);
  await projects.request({ type: 'open', path: projPath });

  // Turn 2: Follow-up after reopen MUST NOT spoof the modified PDF's page as the old observation
  const reqBefore = fixture.requests.length;
  await send('回顾刚才看到的第 3 页');
  expect(await settled()).toMatchObject({ status: 'completed' });
  const followWire = JSON.stringify(fixture.requests[reqBefore].body!.input);
  expect(followWire).toContain('源文件已变更，无法重放原版本像素');
  expect(followWire).not.toContain('input_image');
}, 30000);

it.runIf(process.platform === 'win32')('Review Fix 3: rejects redirected Windows junction roots for project, user, and external Skill sources', async () => {
  const outsideSkills = join(root, 'outside-skill-root');
  const outsidePack = join(outsideSkills, 'sneaky-skill');
  await mkdir(outsidePack, { recursive: true });
  await writeFile(
    join(outsidePack, 'SKILL.md'),
    '---\nname: sneaky-skill\ndescription: Must never be loaded via redirected root\n---\n# Secret\n'
  );

  // 1) Project .morpho/skills as a Windows junction escaping project root
  const projSkills = join(p().info.path, '.morpho', 'skills');
  await symlink(outsideSkills, projSkills, 'junction');
  const projCat = skills.catalog(projectId, true);
  expect(projCat.skills.some((s) => s.name === 'sneaky-skill')).toBe(false);
  expect(projCat.skills.some((s) => s.id === 'project:_root' && s.status === 'invalid')).toBe(true);
  expect(() => skills.readSkillFile(projectId, 'project:sneaky-skill', 'SKILL.md')).toThrow();
  await rm(projSkills, { recursive: true, force: true });

  // 2) User <dataDir>/skills as a Windows junction escaping dataDirectory
  const userSkills = join(projects.dataDirectory, 'skills');
  await symlink(outsideSkills, userSkills, 'junction');
  const userCat = skills.catalog(projectId, true);
  expect(userCat.skills.some((s) => s.name === 'sneaky-skill')).toBe(false);
  expect(userCat.skills.some((s) => s.id === 'user:_root' && s.status === 'invalid')).toBe(true);
  await rm(userSkills, { recursive: true, force: true });

  // 3) Legitimately mounted external dir later replaced with a Windows junction pointing elsewhere
  const legitExt = join(root, 'legit-ext');
  await mkdir(join(legitExt, 'ok-pack'), { recursive: true });
  await writeFile(join(legitExt, 'ok-pack', 'SKILL.md'), '---\nname: ok-pack\ndescription: Legit\n---\n# Ok\n');
  const mounted = skills.mountDirectory(legitExt, 'LegitExt', projectId);
  const okSkill = mounted.skills.find((s) => s.name === 'ok-pack')!;
  skills.setGlobalState(okSkill.id, true, projectId);
  expect(skills.readSkillFile(projectId, okSkill.id, 'SKILL.md').text).toContain('# Ok');

  const movedAside = join(root, 'legit-ext-moved');
  await rename(legitExt, movedAside);
  await symlink(outsideSkills, legitExt, 'junction');
  const redirectedCat = skills.catalog(projectId, true);
  expect(redirectedCat.skills.some((s) => s.name === 'sneaky-skill')).toBe(false);
  expect(redirectedCat.skills.some((s) => s.source === 'external' && s.status === 'invalid')).toBe(true);
  expect(() => skills.readSkillFile(projectId, okSkill.id, 'SKILL.md')).toThrow();
  await rm(legitExt, { recursive: true, force: true });
});

it('Review Fix 4: marks tool results sent only after provider HTTP 2xx acceptance and keeps read_not_sent on pre-send auth/proxy failures', async () => {
  await writeFile(join(p().info.path, 'status-check.md'), 'Line one\n\nLine two');
  const [mdFile] = await assets.scan(projectId);

  // Case A: Step 1 succeeds and invokes read_material; Step 2 hits HTTP 401 auth failure -> toolResult stays read_not_sent!
  fixture.tool('read_material', { fileId: mdFile.id, start: 1, count: 2 });
  fixture.setMode('normal');
  // Flip fixture to 401 right after step 1's request is received
  const origRequestsLen = fixture.requests.length;
  const pollAuth = setInterval(() => {
    if (fixture.requests.length > origRequestsLen) {
      fixture.setMode('auth');
      clearInterval(pollAuth);
    }
  }, 5);
  try {
    await send('read then auth fail');
    const authRun = await settled();
    expect(authRun.status).toBe('failed');
    const authView = await view();
    const readRes = authView.entries.filter((e) => e.runId === authRun.id && e.role === 'toolResult').at(-1)!;
    expect(readRes.tool).toBe('read_material');
    expect(readRes.deliveryStatus).toBe('read_not_sent');
  } finally {
    clearInterval(pollAuth);
    fixture.setMode('normal');
  }

  // Case B: Step 1 succeeds and invokes read_material; Step 2 fails with dead proxy before reaching server -> read_not_sent!
  fixture.tool('read_material', { fileId: mdFile.id, start: 1, count: 1 });
  const beforeProxy = fixture.requests.length;
  const pollProxy = setInterval(() => {
    if (fixture.requests.length > beforeProxy) {
      config.change({ type: 'network', network: { mode: 'http', address: '127.0.0.1:1' } });
      clearInterval(pollProxy);
    }
  }, 5);
  try {
    await send('read then proxy fail');
    const proxyRun = await settled();
    expect(proxyRun.status).toBe('failed');
    const proxyView = await view();
    const readRes = proxyView.entries.filter((e) => e.runId === proxyRun.id && e.role === 'toolResult').at(-1)!;
    expect(readRes.deliveryStatus).toBe('read_not_sent');
  } finally {
    clearInterval(pollProxy);
    config.change({ type: 'network', network: { mode: 'direct' } });
  }

  // Case C: Normal HTTP 200 completion -> read_material IS genuinely marked sent!
  fixture.tool('read_material', { fileId: mdFile.id, start: 1, count: 2 });
  await send('read and deliver');
  const okRun = await settled();
  expect(okRun.status).toBe('completed');
  const okView = await view();
  const okRes = okView.entries.filter((e) => e.runId === okRun.id && e.role === 'toolResult').at(-1)!;
  expect(okRes.deliveryStatus).toBe('sent');
}, 20000);

it('Review Fix 5: enforces request-wide total image byte budget by converging historical pixels first and refusing current-turn overflow', async () => {
  // Generate 2 incompressible random-noise PNGs (~48 KB each)
  const makeNoisePng = async (name: string) => {
    const raw = randomBytes(128 * 128 * 3);
    const outPath = join(p().info.path, name);
    await sharp(raw, { raw: { width: 128, height: 128, channels: 3 } }).png({ compressionLevel: 0 }).toFile(outPath);
    return (await readFile(outPath)).byteLength;
  };
  const bytesA = await makeNoisePng('noise-a.png');
  await makeNoisePng('noise-b.png');
  const scanned = await assets.scan(projectId);
  const fileA = scanned.find((f) => f.name === 'noise-a.png')!;
  const fileB = scanned.find((f) => f.name === 'noise-b.png')!;

  const makeImageRef = (file: typeof fileA, key: string): ExplicitAiRef => {
    const objectId = randomUUID();
    const revisionId = randomUUID();
    p().workspace.execute({
      type: 'batch',
      actions: [
        {
          type: 'create',
          objectId,
          revisionId,
          kind: 'image',
          content: { version: 1, title: file.name, text: '' },
          assets: [],
          inputs: [],
          files: [{ fileId: file.id, role: 'source' }]
        }
      ]
    });
    return { key, objectId, revisionId, kind: 'image', title: file.name, isFixedRevision: false, fileId: file.id };
  };
  const refA = makeImageRef(fileA, 'noise-a');
  const refB = makeImageRef(fileB, 'noise-b');

  // Set request-wide total image budget to fit 1 noise PNG (~55 KB) but NOT 2 (~96 KB)!
  const budgetForOne = Math.floor(bytesA * 1.35);
  wire({ maxStepImageBytes: budgetForOne });

  // Turn 1: single image A succeeds
  await send('turn 1 image A', [refA]);
  expect(await settled()).toMatchObject({ status: 'completed' });
  expect(
    fixture.requests.at(-1)!.body!.input.flatMap((m) =>
      Array.isArray(m.content) ? m.content.filter((part) => part.image_url) : []
    )
  ).toHaveLength(1);

  // Turn 2: image B enters alongside historical image A -> historical A is converged, current B IS sent!
  const beforeTurn2 = fixture.requests.length;
  await send('turn 2 image B', [refB]);
  expect(await settled()).toMatchObject({ status: 'completed' });
  const turn2Input = fixture.requests[beforeTurn2].body!.input;
  const turn2Imgs = turn2Input.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((part) => part.image_url) : []));
  expect(turn2Imgs).toHaveLength(1);
  expect(JSON.stringify(turn2Input)).toContain('图像总字节预算受限');

  // Turn 3: 2 current explicit images together exceed request-wide budget -> rejected at admission & draft preserved!
  const draftBoth = { text: 'both current images', refs: [refA, refB] };
  await req({ type: 'draft', projectId, sessionId, draft: draftBoth });
  await expect(send('both current images', [refA, refB])).rejects.toThrow(/context.*总字节超出/);
  expect((await view()).session.draft).toEqual(draftBoth);

  // Turn 4: 1 current explicit image + read_image tool result in the SAME run exceed request-wide budget -> step 2 fails honestly!
  fixture.tool('read_image', { fileId: fileB.id, mode: 'detail' });
  await send('explicit A then read B in same run', [refA]);
  expect(await settled()).toMatchObject({ status: 'failed', reason: expect.stringContaining('总字节超出') });
}, 30000);

it('PM-11 hides only exclusively hidden placements in actual facts and tool pages; explicit reads remain available',async()=>{
  const objectId=randomUUID(),revisionId=randomUUID(),instanceId=randomUUID();
  p().workspace.execute({type:'batch',actions:[
    {type:'create',objectId,revisionId,kind:'topic',content:{version:1,title:'Hidden fixture',text:'private layout'},assets:[],inputs:[]},
    {type:'place',instanceId,objectId,geometry:{x:1,y:2,width:100,height:80,order:0}},
    {type:'organize',instanceId,expectedRowVersion:1,hidden:true}
  ]});
  let step=0;
  wire({streamFn:scripted(ctx=>{
    if(!step++)return [call('read_workspace',{}),call('list_workspace',{scope:'all'}),call('list_workspace',{scope:'all',includeHidden:true}),call('read_object',{objectId,instanceId})];
    const results=ctx.messages.filter(m=>m.role==='toolResult');
    expect(JSON.stringify(results[0])).not.toContain(objectId);
    expect(results[1]).toMatchObject({details:{objectsTotal:0,placementsTotal:0,objects:[],placements:[]}});
    expect(results[2]).toMatchObject({details:{objectsTotal:1,placementsTotal:1}});
    expect(JSON.stringify(results[3])).toContain('private layout');
    return [{type:'text',text:'verified'}];
  })});
  await send('Check default and explicitly hidden materials by ID');expect(await settled()).toMatchObject({status:'completed'});
});
