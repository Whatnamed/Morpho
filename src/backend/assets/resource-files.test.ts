import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AssetRequest, AssetValue } from '../../shared/assets';
import { freezeInputs, projectFacts } from '../agent/context';
import { workspaceTools } from '../agent/tools';
import { AppPreferencesService } from '../config/app-preferences';
import { MemoryService } from '../memory/service';
import { SearchService } from '../search/service';
import { ProjectService } from '../projects/service';
import { SkillService } from '../skills/service';
import { AssetService } from './service';

let base:string, root:string, id:string, projects:ProjectService, assets:AssetService;
let running=false;
const project=()=>projects.context(id);
const geometry={x:30,y:50,width:200,height:120,order:0};
type Input<T=AssetRequest> = T extends AssetRequest ? Omit<T,'projectId'> : never;

async function request(input:Input):Promise<AssetValue> {
  const result=await assets.request({...input,projectId:id} as AssetRequest);
  if(!result.ok)throw new Error(result.error);
  return result.value;
}
async function close() {
  await assets.drainProject(project());
  expect(await projects.request({type:'close',projectId:id})).toMatchObject({ok:true});
  await assets.releaseProject(id);
}
beforeEach(async()=>{
  running=false;
  base=await mkdtemp(join(tmpdir(),'morpho-resources-'));
  projects=new ProjectService(join(base,'catalog'));
  assets=new AssetService(projects,()=>running);
  const result=await projects.request({type:'create',parent:base,name:'PM-12'});
  if(!result.ok||!result.value.project)throw new Error('fixture project missing');
  ({id,path:root}=result.value.project);
});
afterEach(async()=>{
  try {await assets.drainProject(project());}catch{ /* Test may already have closed it. */ }
  await projects.shutdown();
  await rm(base,{recursive:true,force:true});
});
function document(fileId:string,assetId?:string) {
  const objectId=randomUUID(),revisionId=randomUUID(),instanceId=randomUUID();
  project().workspace.execute({type:'batch',actions:[
    {type:'create',objectId,revisionId,kind:'document',content:{version:1,title:'Fixture document',text:''},
      files:[{fileId,role:'source'}],assets:assetId?[{assetId,role:'original'}]:[],inputs:[]},
    {type:'place',instanceId,objectId,geometry}
  ]});
  return {objectId,revisionId,instanceId};
}

it('P12-02 reconciles a batch and empty folders, keeps a newer finished scan, and isolates a reopened connection',async()=>{
  await mkdir(join(root,'资料','empty'),{recursive:true});
  for(let index=0;index<48;index++)await writeFile(join(root,'资料',index+'.md'),'# file '+index);
  const first=await request({type:'scan'});
  expect(first.directories).toContain('资料/empty');
  expect(first.files).toHaveLength(48);
  expect(project().workspace.canvas().nodes).toHaveLength(0);
  const walk=Reflect.get(assets,'walkFiles').bind(assets) as (path:string,paths:string[])=>Promise<unknown>;
  function holdNextWalk() {
    let seen!:()=>void, resume!:()=>void;
    const observed=new Promise<void>(resolve=>{seen=resolve;});
    const released=new Promise<void>(resolve=>{resume=resolve;});
    Reflect.set(assets,'walkFiles',async(path:string,protectedPaths:string[])=>{
      Reflect.set(assets,'walkFiles',walk);
      const value=await walk(path,protectedPaths);
      seen();
      await released;
      return value;
    });
    return {observed,release:resume};
  }
  const held=holdNextWalk(), stale=assets.scan(id);
  await held.observed;
  await writeFile(join(root,'资料','0.md'),'# actual newer version');
  await rm(join(root,'资料','1.md'));
  const newer=await assets.scan(id);
  expect(newer.find(file=>file.name==='0.md')?.status).toBe('changed');
  expect(newer.find(file=>file.name==='1.md')?.status).toBe('missing');
  held.release();
  expect(await stale).toEqual(newer);
  await writeFile(join(root,'资料','1.md'),'# reappeared');
  const olderMove=holdNextWalk(), beforeMove=assets.scan(id);
  await olderMove.observed;
  const file=newer.find(item=>item.name==='0.md')!;
  await request({type:'rename',target:{kind:'file',id:file.id},name:'new name.md'});
  olderMove.release();
  expect(await beforeMove).toContainEqual(expect.objectContaining({id:file.id,path:'资料/new name.md'}));
  const olderConnection=holdNextWalk(), gone=assets.scan(id);
  const rejected=expect(gone).rejects.toThrow('closed');
  await olderConnection.observed;
  await close();
  expect(await projects.request({type:'open',path:root})).toMatchObject({ok:true});
  olderConnection.release();
  await rejected;
  expect((await assets.scan(id)).find(item=>item.name==='1.md')).toMatchObject({id:newer.find(item=>item.name==='1.md')?.id,status:'changed'});
});

it('P12-02 coalesces live recursive watcher changes into a committed file index and rescans on reopen',async()=>{
  const p=project();
  assets.trackProject(p);
  const events=vi.fn();
  p.workspace.subscribe(events);
  expect(await assets.scan(id)).toEqual([]);
  expect(events).not.toHaveBeenCalled();
  await mkdir(join(root,'outside-edits'));
  await writeFile(join(root,'outside-edits','added.md'),'# added');
  await vi.waitFor(()=>expect(p.db.prepare("SELECT status FROM active_project_files WHERE name='added.md'").get()).toMatchObject({status:'available'}),{timeout:5000});
  await writeFile(join(root,'outside-edits','added.md'),'# changed longer');
  await vi.waitFor(()=>expect(p.db.prepare("SELECT status FROM active_project_files WHERE name='added.md'").get()).toMatchObject({status:'changed'}),{timeout:5000});
  expect(events.mock.calls.some(([event])=>event.resources&&event.media)).toBe(true);
  await close();
  await rm(join(root,'outside-edits','added.md'));
  expect(await projects.request({type:'open',path:root})).toMatchObject({ok:true});
  expect((await assets.scan(id)).find(f=>f.name==='added.md')).toMatchObject({status:'missing'});
});

it('P12-03 preserves file and fixed asset identity through Windows case and folder moves and can roll back a failed commit',async()=>{
  const outside=join(base,'original.md');
  await writeFile(outside,'# original bytes');
  const published=await assets.publish(id,outside,'Ébauche.md','sources');
  const fileId=published.file!.id;
  await request({type:'rename',target:{kind:'file',id:fileId},name:'ébauche.md'});
  await request({type:'rename',target:{kind:'folder',path:'sources'},name:'引用资料'});
  const fixed={kind:'asset' as const,id:published.asset.id};
  expect((await request({type:'resolve',source:fixed,variant:'original',page:1})).path).toBe(join(root,'引用资料','ébauche.md'));
  expect(await assets.scan(id)).toContainEqual(expect.objectContaining({id:fileId,path:'引用资料/ébauche.md',assetId:fixed.id,status:'available'}));
  await writeFile(join(root,'引用资料','existing.md'),'untouched');
  await expect(request({type:'rename',target:{kind:'file',id:fileId},name:'existing.md'})).rejects.toThrow('目标已存在');
  expect(await readFile(join(root,'引用资料','existing.md'),'utf8')).toBe('untouched');

  project().db.exec("CREATE TRIGGER fail_resource_move BEFORE UPDATE OF path ON project_files BEGIN SELECT RAISE(FAIL,'abort index'); END");
  await expect(request({type:'rename',target:{kind:'file',id:fileId},name:'failed.md'})).rejects.toThrow('abort index');
  project().db.exec('DROP TRIGGER fail_resource_move');
  expect(await readFile(join(root,'引用资料','ébauche.md'),'utf8')).toBe('# original bytes');
  await expect(readFile(join(root,'引用资料','failed.md'))).rejects.toMatchObject({code:'ENOENT'});
  expect(project().db.prepare('SELECT * FROM resource_move').all()).toEqual([]);
});

it('P12-03 adopts each bound revision independently, preserves readable versions, and relinks without a second active ID',async()=>{
  const outside=join(base,'before.md');
  await writeFile(outside,'# original document');
  const published=await assets.publish(id,outside,'before.md','sources');
  const fileId=published.file!.id,source={kind:'file' as const,id:fileId};
  const original=document(fileId,published.asset.id), independent=document(fileId,published.asset.id);
  await request({type:'persist',source,reason:'history'});
  const disk=join(root,published.file!.path);
  await writeFile(disk,'# new document');
  await assets.scan(id);
  expect((await request({type:'read',source,start:1,count:1})).parts?.[0].text).toBe('# new document');
  const inspect=async()=> (await request({type:'fileVersion',fileId})).fileVersion!;
  const first=await inspect();
  expect(first).toMatchObject({status:'changed',bindings:[
    {objectId:original.objectId,state:'live',canAdopt:true,historyAssetId:published.asset.id},
    {objectId:independent.objectId,state:'live',canAdopt:true,historyAssetId:published.asset.id}
  ]});
  const change={type:'adopt' as const,fileId,sha256:first.current!.sha256,expectedRowVersion:1};
  expect((await request({...change,objectId:original.objectId})).notice).toContain('还有 1 个绑定内容待采用');
  expect(await inspect()).toMatchObject({status:'changed',bindings:[
    {objectId:original.objectId,state:'current',canAdopt:false,historyAssetId:published.asset.id},
    {objectId:independent.objectId,state:'live',canAdopt:true}
  ]});
  const head=project().workspace.object(original.objectId);
  const revision=project().workspace.revision(head.headRevisionId);
  expect(revision.inputs[0]).toMatchObject({revisionId:original.revisionId,purpose:'previous_revision'});
  const adoptedDetails=await projects.request({type:'details',projectId:id,objectId:original.objectId,revisionId:revision.id});
  expect(adoptedDetails).toMatchObject({ok:true,value:{details:{provenanceRevisionId:revision.id,generation:null}}});
  expect(revision.files[0].fileId).toBe(fileId);
  expect(project().workspace.object(independent.objectId).headRevisionId).toBe(independent.revisionId);
  expect(project().workspace.revision(original.revisionId).assets[0].assetId).toBe(published.asset.id);
  expect((await request({type:'read',source:{kind:'asset',id:published.asset.id},start:1,count:1})).parts?.[0].text).toBe('# original document');
  await expect(request({...change,objectId:original.objectId})).rejects.toThrow('内容已变化');
  expect((await request({...change,objectId:independent.objectId})).notice).toBe('全部绑定内容已采用当前版本。');
  expect(await assets.scan(id)).toContainEqual(expect.objectContaining({id:fileId,status:'available'}));
  expect(await inspect()).toMatchObject({status:'available',bindings:[{state:'current'},{state:'current'}]});
  const snapshotId=revision.assets[0].assetId;
  await writeFile(disk,'# third version on disk');
  await expect(request({...change,objectId:original.objectId,expectedRowVersion:2})).rejects.toThrow('原文件已再次变化');
  const third=await inspect();
  expect(third).toMatchObject({status:'changed',bindings:[
    {state:'previous',canAdopt:true,historyAssetId:snapshotId},{state:'previous',canAdopt:true,historyAssetId:snapshotId}
  ]});
  await request({type:'adopt',fileId,sha256:third.current!.sha256,objectId:independent.objectId,expectedRowVersion:2});
  const independentHead=project().workspace.object(independent.objectId).headRevisionId;
  const independentAsset=project().workspace.revision(independentHead).assets[0].assetId;
  expect(independentAsset).not.toBe(snapshotId);
  const refs=[{key:original.objectId,kind:'document' as const,objectId:original.objectId,instanceId:original.instanceId,
    revisionId:revision.id,isFixedRevision:false,title:'Fixture document'},
    {key:independent.objectId,kind:'document' as const,objectId:independent.objectId,instanceId:independent.instanceId,
      revisionId:independentHead,isFixedRevision:false,title:'Fixture document'}];
  async function expectPinnedInput() {
    const frozen=await freezeInputs(project(),assets,refs,false,()=>{});
    expect(frozen.inputs[0]).toMatchObject({assetId:snapshotId,revisionId:revision.id});
    expect(frozen.inputs[1]).toMatchObject({assetId:independentAsset,revisionId:independentHead});
    expect((await request({type:'read',source:{kind:'asset',id:snapshotId},start:1,count:1})).parts?.[0].text).toBe('# new document');
    expect((await request({type:'read',source:{kind:'asset',id:independentAsset},start:1,count:1})).parts?.[0].text).toBe('# third version on disk');
  }
  await expectPinnedInput();
  const moved=join(root,'elsewhere.md');
  await rename(disk,moved);
  let files=await assets.scan(id);
  expect(await inspect()).toMatchObject({status:'missing',current:null,bindings:[
    {state:'previous',canAdopt:false,historyAssetId:snapshotId},{state:'previous',canAdopt:false,historyAssetId:independentAsset}
  ]});
  await expectPinnedInput();
  expect(await projects.request({type:'details',projectId:id,objectId:original.objectId,instanceId:original.instanceId,
    revisionId:revision.id})).toMatchObject({ok:true,value:{details:{mediaSource:{kind:'asset',id:snapshotId}}}});
  expect((await request({type:'dismissMissing',fileIds:[fileId]})).outcomes?.[0].error).toContain('仍在使用');
  const elsewhere=files.find(f=>f.name==='elsewhere.md')!;
  expect((await request({type:'relink',fileId,targetId:elsewhere.id})).notice).toContain('指定内容保存新修订');
  files=await assets.scan(id);
  expect(files.filter(f=>f.name==='elsewhere.md')).toEqual([expect.objectContaining({id:fileId,status:'changed'})]);
  expect((await request({type:'read',source:{kind:'file',id:elsewhere.id},start:1,count:1})).parts?.[0].text).toBe('# third version on disk');
});

it('P12-03 withholds unverified history and stops treating a lost snapshot as readable',async()=>{
  const outside=join(base,'no-history.md');
  await writeFile(outside,'# Unbacked original');
  const imported=await assets.publish(id,outside,'no-history.md','sources');
  const fileId=imported.file!.id, object=document(fileId,imported.asset.id);
  const confirmed='# Confirmed version';
  await writeFile(join(root,imported.file!.path),confirmed);
  await writeFile(join(root,'same-bytes.html'),confirmed);
  const html=(await assets.scan(id)).find(file=>file.name==='same-bytes.html')!;
  const other=(await request({type:'persist',source:{kind:'file',id:html.id},reason:'attachment'})).asset!;
  expect(other.mime).toBe('text/html');
  const inspect=async()=> (await request({type:'fileVersion',fileId})).fileVersion!;
  const first=await inspect();
  expect(first.bindings[0]).toMatchObject({state:'live',canAdopt:true,historyAssetId:null});
  await request({type:'adopt',fileId,sha256:first.current!.sha256,objectId:object.objectId,expectedRowVersion:1});
  const frozen=project().workspace.revision(project().workspace.object(object.objectId).headRevisionId).assets[0];
  expect(frozen.assetId).not.toBe(other.id);
  expect((await request({type:'read',source:{kind:'asset',id:frozen.assetId},start:1,count:1})).parts?.[0].text).toBe(confirmed);
  const snapshot=await request({type:'resolve',source:{kind:'asset',id:frozen.assetId},variant:'original',page:1});
  await rm(snapshot.path!);
  expect((await inspect()).bindings[0]).toMatchObject({state:'unavailable',canAdopt:true,historyAssetId:null});
});

it('P12-03 restores an unchanged fixed asset to the explicitly re-associated path',async()=>{
  const outside=join(base,'original.md');
  await writeFile(outside,'# exactly the same');
  const original=await assets.publish(id,outside,'original.md','sources');
  const target=join(root,'external move.md');
  await rename(join(root,original.file!.path),target);
  const files=await assets.scan(id);
  const moved=files.find(file=>file.name==='external move.md')!;
  expect((await request({type:'relink',fileId:original.file!.id,targetId:moved.id})).notice).toContain('与原固定字节相同');
  const resolved=await request({type:'resolve',source:{kind:'asset',id:original.asset.id},variant:'original',page:1});
  expect(resolved).toMatchObject({path:target,asset:{id:original.asset.id,sha256:original.asset.sha256}});
  expect(await assets.scan(id)).toEqual([expect.objectContaining({id:original.file!.id,status:'available'})]);
});

it('P12-04 preserves the physical move record across restart when a new file prevents rollback',async()=>{
  const original=join(root,'journal.md'), moved=join(root,'recovered.md');
  await writeFile(original,'# recover me');
  const file=(await assets.scan(id))[0];
  const db=project().db;
  db.function('create_rollback_collision',()=>{writeFileSync(original,'# keep both');return 1;});
  db.exec(`CREATE TRIGGER resource_rollback_collision BEFORE UPDATE OF path ON project_files
    BEGIN SELECT create_rollback_collision(); SELECT RAISE(FAIL,'index commit blocked'); END`);
  await expect(request({type:'rename',target:{kind:'file',id:file.id},name:'recovered.md'})).rejects.toThrow('已保留移动记录');
  db.exec('DROP TRIGGER resource_rollback_collision');
  expect(await readFile(original,'utf8')).toBe('# keep both');
  expect(await readFile(moved,'utf8')).toBe('# recover me');
  await close();
  expect(await projects.request({type:'open',path:root})).toMatchObject({ok:true});
  expect((await request({type:'listTrash'})).notice).toContain('journal.md → recovered.md');
  await expect(request({type:'read',source:{kind:'file',id:file.id},start:1,count:1})).rejects.toThrow('移动尚待恢复');
  await rename(original,join(root,'keep-both.md'));
  await request({type:'mkdir',parent:'',name:'empty'});
  expect(await readFile(original,'utf8')).toBe('# recover me');
  expect(await readFile(join(root,'keep-both.md'),'utf8')).toBe('# keep both');
  expect(await request({type:'listTrash'})).not.toHaveProperty('notice',expect.any(String));
});

it('P12-04 preserves file bytes through trash, restart, conflict and restore, and retains protected items on a partial empty',async()=>{
  await mkdir(join(root,'discard','empty'),{recursive:true});
  await writeFile(join(root,'discard','sheet.md'),'# old');
  await writeFile(join(root,'free.md'),'# free');
  const items=await assets.scan(id);
  const file=items.find(f=>f.name==='sheet.md')!, free=items.find(f=>f.name==='free.md')!;
  await request({type:'trashFiles',targets:[{kind:'folder',path:'discard'}]});
  await expect(request({type:'read',source:{kind:'file',id:file.id},start:1,count:1})).rejects.toThrow('已移出');
  expect(await assets.scan(id)).not.toContainEqual(expect.objectContaining({id:file.id}));
  const entry=(await request({type:'listTrash'})).trash![0];
  expect(await readFile(join(root,'.morpho','trash',entry.id,'sheet.md'),'utf8')).toBe('# old');
  await close();
  expect(await projects.request({type:'open',path:root})).toMatchObject({ok:true});
  await mkdir(join(root,'discard'));
  await writeFile(join(root,'discard','sheet.md'),'collision');
  await expect(request({type:'restoreTrash',id:entry.id})).rejects.toThrow('原位置');
  await request({type:'restoreTrash',id:entry.id,name:'restored'});
  expect(await readFile(join(root,'discard','sheet.md'),'utf8')).toBe('collision');
  expect((await assets.scan(id)).find(f=>f.id===file.id)?.path).toBe('restored/sheet.md');

  const first=(await request({type:'trashFiles',targets:[{kind:'folder',path:'restored'}]})).trash![0];
  await request({type:'trashFiles',targets:[{kind:'file',id:free.id}]});
  await writeFile(join(root,'.morpho','trash',first.id,'external.md'),'unregistered');
  const purge=await request({type:'purgeTrash',confirmed:true});
  expect(purge.outcomes).toEqual(expect.arrayContaining([
    {name:'free.md'}, {name:'restored',error:expect.stringContaining('未登记')}
  ]));
  expect(await readFile(join(root,'.morpho','trash',first.id,'external.md'),'utf8')).toBe('unregistered');
  expect((await request({type:'listTrash'})).trash?.map(item=>item.id)).toEqual([first.id]);
});

it('GR-07b checks missing records individually, including aliases, redo, recovery and pending plans',async()=>{
  for(const name of ['a.md','b.md','c.md','d.md'])await writeFile(join(root,name),name);
  const [a,b,c,d]=await assets.scan(id);
  const obj=document(b.id);
  const snapshot=await request({type:'persist',source:{kind:'file',id:b.id},reason:'history'});
  await rm(join(root,a.path));await assets.scan(id);
  await request({type:'relink',fileId:a.id,targetId:b.id});
  for(const f of [b,c,d])await rm(join(root,f.path));
  await assets.scan(id);
  await writeFile(join(root,c.path),'new bytes');
  const dismiss=async(...fileIds:string[])=>(await request({type:'dismissMissing',fileIds})).outcomes!;
  expect(await dismiss(a.id,b.id,c.id,d.id)).toEqual([
    {name:b.path,error:expect.stringContaining('仍在使用')},{name:b.path,error:expect.stringContaining('登记已变化')},
    {name:c.path,error:expect.stringContaining('请先刷新')},{name:d.path}
  ]);
  expect(await readFile(join(root,c.path),'utf8')).toBe('new bytes');
  expect((await assets.scan(id)).map(f=>f.id)).toEqual([a.id,c.id]);
  expect((await request({type:'listTrash'})).trash).toEqual([]);
  const {workspace,db}=project();
  expect(db.prepare('SELECT * FROM resource_move').all()).toEqual([]);
  workspace.execute({type:'undo'});
  expect((await dismiss(a.id))[0].error).toContain('撤销或重做');
  const op=randomUUID();
  db.prepare("INSERT INTO image_operations(id,projectId,status,plan) VALUES (?,?,'pending','{}')").run(op,id);
  db.prepare('INSERT INTO image_operation_refs VALUES (?,?,?,?,?,?)').run(op,0,snapshot.asset!.id,obj.objectId,obj.revisionId,'fixture');
  expect((await dismiss(a.id))[0].error).toContain(op);
  db.prepare("UPDATE image_operations SET status='cancelled' WHERE id=?").run(op);
  workspace.execute({type:'redo'});
  await request({type:'trashObject',objectId:obj.objectId,expectedRowVersion:3});
  expect((await dismiss(a.id))[0].error).toContain('仍在使用');
  await request({type:'purgeTrash',ids:[obj.objectId],confirmed:true});
  expect(await dismiss(a.id)).toEqual([{name:b.path}]);
  expect((await request({type:'read',source:{kind:'asset',id:snapshot.asset!.id},start:1,count:1})).parts![0].text).toBe('b.md');
  expect((await assets.scan(id)).map(f=>f.id)).toEqual([c.id]);
  await writeFile(join(root,d.path),'back');
  expect(await assets.scan(id)).toContainEqual(expect.objectContaining({id:d.id,path:d.path,status:'changed'}));
});

it('P12-04 protects active content, undo and redo, image plans, and nested project paths',async()=>{
  await writeFile(join(root,'active.md'),'# bound');
  const file=(await assets.scan(id))[0];
  const object=document(file.id);
  const selection=[{kind:'file' as const,id:file.id}];
  expect((await request({type:'trashFiles',targets:selection})).outcomes?.[0].error).toContain('仍在使用');
  project().workspace.execute({type:'undo'});
  expect((await request({type:'trashFiles',targets:selection})).outcomes?.[0].error).toContain('撤销或重做');
  project().workspace.execute({type:'redo'});
  running=true;
  await expect(request({type:'trashObject',objectId:object.objectId,expectedRowVersion:3})).rejects.toThrow('AI 会话');
  running=false;
  const snapshot=await request({type:'persist',source:{kind:'file',id:file.id},reason:'history'});
  const op=randomUUID();
  project().db.prepare("INSERT INTO image_operations(id,projectId,status,plan) VALUES (?,?,'pending','{}')").run(op,id);
  project().db.prepare('INSERT INTO image_operation_refs VALUES (?,?,?,?,?,?)').run(op,0,snapshot.asset!.id,object.objectId,object.revisionId,'fixture');
  await expect(request({type:'trashObject',objectId:object.objectId,expectedRowVersion:3})).rejects.toThrow(op);
  project().db.prepare("UPDATE image_operations SET status='cancelled' WHERE id=?").run(op);
  await request({type:'trashObject',objectId:object.objectId,expectedRowVersion:3});
  expect(project().workspace.canvas().nodes).toHaveLength(0);
  expect(projectFacts(project()).totalObjects).toBe(0);
  await request({type:'restoreTrash',id:object.objectId});
  expect(project().workspace.canvas().nodes[0]).toMatchObject({instanceId:object.instanceId,geometry});
  await mkdir(join(root,'other'));
  expect(await projects.request({type:'initialize',path:join(root,'other'),name:'Other'})).toMatchObject({ok:true});
  await writeFile(join(root,'other','private.md'),'not current project');
  expect((await request({type:'scan'})).files?.some(f=>f.path.startsWith('other/'))).toBe(false);
  expect((await request({type:'trashFiles',targets:[{kind:'folder',path:'other'}]})).outcomes?.[0].error).toContain('其他项目');
  if(process.platform==='win32') {
    await symlink(join(root,'.morpho'),join(root,'indirect'),'junction');
    expect((await request({type:'trashFiles',targets:[{kind:'folder',path:'indirect'}]})).outcomes?.[0].error).toContain('链接');
  }
});

it('P12-04 restores the original hidden placement and surviving stack membership after reopen',async()=>{
  const [first,second,firstPlacement,secondPlacement,section,stack]=Array.from({length:6},()=>randomUUID());
  const workspace=project().workspace;
  workspace.execute({type:'batch',actions:[
    {type:'group',groupId:section,kind:'section',title:'Reference',geometry:{...geometry,width:600,height:400}},
    {type:'group',groupId:stack,kind:'stack',title:'Pair',geometry:{...geometry,width:400,height:200}},
    ...[first,second].map((objectId,index)=>({type:'create' as const,objectId,revisionId:randomUUID(),kind:'image' as const,
      content:{version:1 as const,title:'Image '+index,text:''},assets:[],inputs:[]})),
    {type:'place',objectId:first,instanceId:firstPlacement,geometry},
    {type:'place',objectId:second,instanceId:secondPlacement,geometry:{...geometry,x:150}},
    {type:'organize',instanceId:firstPlacement,expectedRowVersion:1,stackId:stack,hidden:true},
    {type:'organize',instanceId:secondPlacement,expectedRowVersion:1,stackId:stack}
  ]});
  const before=Number(project().db.prepare('SELECT row_version FROM canvas_groups WHERE id=?').get(section)?.row_version);
  await request({type:'trashObject',objectId:first,expectedRowVersion:1});
  expect(workspace.canvas().nodes[0]).toMatchObject({instanceId:secondPlacement,stackId:null});
  expect(project().db.prepare('SELECT row_version FROM canvas_groups WHERE id=?').get(section)?.row_version).toBe(before+1);
  await close();
  expect(await projects.request({type:'open',path:root})).toMatchObject({ok:true});
  expect((await request({type:'restoreTrash',id:first})).notice).toBeUndefined();
  const nodes=project().workspace.canvas().nodes;
  expect(nodes).toContainEqual(expect.objectContaining({instanceId:firstPlacement,stackId:stack,sectionId:section,hidden:true,geometry}));
  expect(nodes).toContainEqual(expect.objectContaining({instanceId:secondPlacement,stackId:stack,sectionId:section}));
  expect(project().db.prepare('SELECT row_version FROM canvas_groups WHERE id=?').get(section)?.row_version).toBe(before+2);
});

it('P12-06 brings a file into an Agent turn without a workspace object and retains frozen bytes after disk edits',async()=>{
  const input=join(root,'only file.md');
  await writeFile(input,'# Frozen document');
  const file=(await assets.scan(id))[0];
  const frozen=await freezeInputs(project(),assets,[{kind:'document',fileId:file.id,isFixedRevision:false,key:file.id,title:file.name}],false,()=>{});
  expect(frozen.inputs[0]).toMatchObject({fileId:file.id,assetId:expect.any(String)});
  expect(frozen.inputs[0].objectId).toBeUndefined();
  await writeFile(input,'# Other bytes');
  expect((await request({type:'read',source:{kind:'asset',id:frozen.inputs[0].assetId!},start:1,count:1})).parts?.[0].text).toBe('# Frozen document');
  expect(projectFacts(project())).toMatchObject({totalObjects:0,totalFiles:1});
  await request({type:'trashFiles',targets:[{kind:'file',id:file.id}]});
  expect(projectFacts(project()).totalFiles).toBe(0);
  await expect(freezeInputs(project(),assets,[{kind:'document',fileId:file.id,isFixedRevision:false,key:file.id,title:file.name}],false,()=>{})).rejects.toThrow('已移出');
});

it('P12-06 filters default Agent discovery and pages active rows while allowing explicit historical revisions',async()=>{
  for(const name of ['one.md','two.md','three.md'])await writeFile(join(root,name),'# '+name);
  const indexed=await assets.scan(id);
  const hidden=document(indexed[0].id), trashed=document(indexed[1].id);
  project().workspace.execute({type:'batch',actions:[{type:'organize',instanceId:hidden.instanceId,expectedRowVersion:1,hidden:true}]});
  await request({type:'trashObject',objectId:trashed.objectId,expectedRowVersion:1});
  await request({type:'trashFiles',targets:[{kind:'file',id:indexed[2].id}]});
  const prefs=new AppPreferencesService(projects.dataDirectory,projects);
  const memory=new MemoryService(projects);
  const tools=workspaceTools({project:project(),assets,prefs,memory,search:new SearchService(projects,assets,memory),
    skills:new SkillService(projects.dataDirectory,projects,prefs),sessionId:randomUUID(),runId:randomUUID(),inputs:[],
    guard:()=>{},vision:()=>false,observations:new Map(),storage:()=>{},currentMemoryDelivery:()=>undefined});
  const list=tools.find(tool=>tool.name==='list_workspace')!, read=tools.find(tool=>tool.name==='read_object')!;
  expect((await list.execute('page0',{scope:'all',offset:0,limit:1})).details).toMatchObject({
    objects:[],objectsTotal:0,placements:[],placementsTotal:0,files:[expect.objectContaining({id:indexed[0].id})],filesTotal:2,filesHasMore:true
  });
  expect((await list.execute('page1',{scope:'all',offset:1,limit:1,includeHidden:true})).details).toMatchObject({
    objects:[],objectsTotal:1,placements:[],placementsTotal:1,files:[expect.objectContaining({id:indexed[1].id})],filesTotal:2,filesHasMore:false
  });
  await expect(read.execute('ordinary',{objectId:trashed.objectId})).rejects.toThrow('对象或摆放不匹配');
  expect((await read.execute('history',{objectId:trashed.objectId,revisionId:trashed.revisionId})).details).toMatchObject({revisionId:trashed.revisionId});
});

it('GR-08 restores and moves onto dismissed missing paths while protecting historically referenced records',async()=>{
  await writeFile(join(root,'foo.md'),'original foo');
  await writeFile(join(root,'gone.md'),'gone');
  await writeFile(join(root,'other.md'),'other');
  const [f1,gone,other]=await assets.scan(id);
  expect((await request({type:'trashFiles',targets:[{kind:'file',id:f1.id}]})).outcomes).toEqual([{name:'foo.md'}]);
  const trashedFoo=(await request({type:'listTrash'})).trash![0];

  // Reappear and dismiss an unreferenced missing record at foo.md and gone.md.
  await writeFile(join(root,'foo.md'),'ephemeral foo');
  const scanned=await assets.scan(id);
  const f2=scanned.find(f=>f.path==='foo.md')!;
  await rm(join(root,'foo.md'));
  await rm(join(root,'gone.md'));
  await assets.scan(id);
  expect((await request({type:'dismissMissing',fileIds:[f2.id,gone.id]})).outcomes).toEqual([{name:'foo.md'},{name:'gone.md'}]);

  // Restoring F1 and renaming other.md onto dismissed unreferenced paths both succeed cleanly.
  await request({type:'restoreTrash',id:trashedFoo.id});
  expect(await readFile(join(root,'foo.md'),'utf8')).toBe('original foo');
  expect(project().db.prepare('SELECT id FROM project_files WHERE path=?').get('foo.md')).toEqual({id:f1.id});
  expect(project().db.prepare('SELECT * FROM resource_move').all()).toEqual([]);

  await request({type:'rename',target:{kind:'file',id:other.id},name:'gone.md'});
  expect(await readFile(join(root,'gone.md'),'utf8')).toBe('other');
  expect(project().db.prepare('SELECT id FROM project_files WHERE path=?').get('gone.md')).toEqual({id:other.id});

  // Historical non-head revision referencing a dismissed missing file must reject cleanly before moving disk files.
  await writeFile(join(root,'hist.md'),'hist v1');
  const hist1=(await assets.scan(id)).find(f=>f.path==='hist.md')!;
  expect((await request({type:'trashFiles',targets:[{kind:'file',id:hist1.id}]})).outcomes).toEqual([{name:'hist.md'}]);
  const trashedHist=(await request({type:'listTrash'})).trash![0];

  await writeFile(join(root,'hist.md'),'hist v2');
  const hist2=(await assets.scan(id)).find(f=>f.path==='hist.md')!;
  const obj=document(hist2.id);
  project().workspace.execute({type:'batch',actions:[{
    type:'edit',objectId:obj.objectId,revisionId:randomUUID(),expectedRowVersion:1,
    content:{version:1,title:'Detached',text:'detached'},assets:[],files:[],inputs:[]
  }]});
  await close();
  expect(await projects.request({type:'open',path:root})).toMatchObject({ok:true});
  await rm(join(root,'hist.md'));
  await assets.scan(id);
  expect((await request({type:'dismissMissing',fileIds:[hist2.id]})).outcomes).toEqual([{name:'hist.md'}]);

  await expect(request({type:'restoreTrash',id:trashedHist.id})).rejects.toThrow('历史修订引用');
  expect(await readFile(join(root,'.morpho','trash',trashedHist.id),'utf8')).toBe('hist v1');
  expect(project().db.prepare('SELECT * FROM resource_move').all()).toEqual([]);
  await expect(request({type:'rename',target:{kind:'file',id:other.id},name:'hist.md'})).rejects.toThrow('历史修订引用');
  expect(await readFile(join(root,'gone.md'),'utf8')).toBe('other');
  expect(project().db.prepare('SELECT * FROM resource_move').all()).toEqual([]);
});
