import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AssetRequest, AssetValue } from '../../shared/assets';
import { freezeInputs, projectFacts } from '../agent/context';
import { ProjectService } from '../projects/service';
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

it('P12-03 adopts one content revision after external change, verifies historical bytes, and relinks the missing file without a second active ID',async()=>{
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
  await request({type:'adopt',fileId,objectId:original.objectId,expectedRowVersion:1});
  const head=project().workspace.object(original.objectId);
  const revision=project().workspace.revision(head.headRevisionId);
  expect(revision.inputs[0]).toMatchObject({revisionId:original.revisionId,purpose:'previous_revision'});
  expect(revision.files[0].fileId).toBe(fileId);
  expect(project().workspace.object(independent.objectId).headRevisionId).toBe(independent.revisionId);
  expect(project().workspace.revision(original.revisionId).assets[0].assetId).toBe(published.asset.id);
  expect((await request({type:'read',source:{kind:'asset',id:published.asset.id},start:1,count:1})).parts?.[0].text).toBe('# original document');
  await expect(request({type:'adopt',fileId,objectId:original.objectId,expectedRowVersion:1})).rejects.toThrow('内容已变化');
  const moved=join(root,'elsewhere.md');
  await rename(disk,moved);
  let files=await assets.scan(id);
  const elsewhere=files.find(f=>f.name==='elsewhere.md')!;
  expect((await request({type:'relink',fileId,targetId:elsewhere.id})).notice).toContain('指定内容保存新修订');
  files=await assets.scan(id);
  expect(files.filter(f=>f.name==='elsewhere.md')).toEqual([expect.objectContaining({id:fileId,status:'changed'})]);
  expect((await request({type:'read',source:{kind:'file',id:elsewhere.id},start:1,count:1})).parts?.[0].text).toBe('# new document');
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
