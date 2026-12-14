import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AssetService } from '../assets/service';
import { ProjectService } from '../projects/service';
import { MemoryService } from '../memory/service';
import { SearchService } from './service';
import { SearchRequest } from '../../shared/search';
import { HostRequest } from '../../shared/contracts';
import type { WorkspaceAction } from '../../shared/projects';
import { pdfFixture } from '../../../tests/material-fixtures';

let root:string, projects:ProjectService, projectId:string, location:string;
let assets:AssetService, memory:MemoryService, search:SearchService;
const project=()=>projects.context(projectId);
const run=(...actions:WorkspaceAction[])=>project().workspace.execute({type:'batch',actions});
const geometry={x:0,y:0,width:300,height:200,order:1};
function latch() {
  let release!:()=>void;
  const promise=new Promise<void>(resolve=>{release=resolve;});
  return {promise,release};
}
const query=(text:string,agent=false)=>search.request({projectId,query:text},agent);
const done=()=>expect.poll(async()=>{
  const result=await query('');return [result.scanning,result.pending,result.error];
},{timeout:20_000}).toEqual([false,0,undefined]);
function object(title:string,text='',fileId?:string) {
  const objectId=randomUUID(),revisionId=randomUUID();
  run({type:'create',objectId,revisionId,kind:fileId?'document':'topic',content:{version:1,title,text},
    files:fileId?[{fileId,role:'source'}]:[],assets:[],inputs:[]});
  return {objectId,revisionId};
}
async function asset(input: Parameters<AssetService['request']>[0]) {
  const reply=await assets.request(input);
  if(!reply.ok)throw new Error(reply.error);
  return reply.value;
}

beforeEach(async()=>{
  root=await mkdtemp(join(tmpdir(),'morpho-pm14-'));
  projects=new ProjectService(join(root,'catalog'));assets=new AssetService(projects);
  memory=new MemoryService(projects);search=new SearchService(projects,assets,memory);
  const opened=await projects.request({type:'create',parent:root,name:'Magnetic Studio'});
  if(!opened.ok)throw new Error(opened.error.message);
  ({id:projectId,path:location}=opened.value.project!);
});
afterEach(async()=>{
  await Promise.all(projects.connections().map(p=>search.close(p)));
  await projects.shutdown();await rm(root,{recursive:true,force:true});vi.restoreAllMocks();
});

it('GR-07b indexes an actual presentation and delivery section, hiding steps from the Agent and removing stale entries',async()=>{
  const sectionId=randomUUID(),stepId=randomUUID();
  run({type:'group',groupId:sectionId,kind:'section',title:'Review wall',delivery:true,geometry});
  const delivery=(query:string)=>search.request({projectId,query,category:'delivery'});
  expect((await delivery('Review wall')).hits.map(h=>h.target)).toEqual([{kind:'section',sectionId}]);
  expect((await search.request({projectId,query:'Review wall',category:'canvas'})).hits).toHaveLength(1);
  const step={id:stepId,target:{kind:'section' as const,id:sectionId},cue:'private speaker notes'};
  expect((await projects.request({type:'presentation',projectId,steps:[step]})).ok).toBe(true);
  expect((await delivery('画布演示')).hits.map(h=>h.target)).toEqual([{kind:'presentation',stepId,target:step.target}]);
  expect((await delivery('presentation')).hits).toHaveLength(1);
  expect((await query('Review wall',true)).hits.map(h=>h.target)).toEqual([{kind:'section',sectionId}]);
  expect((await query('private speaker notes')).hits).toHaveLength(0);
  await projects.request({type:'presentation',projectId,steps:[]});
  expect((await delivery('画布演示')).hits).toHaveLength(0);
});

it('P14-01 indexes literals, overlapping UTF-16 fragments and independent objects, and can rebuild its cache',async()=>{
  const sectionId=randomUUID(), one=object('磁吸加湿器','磁吸壳及 10cm USB-C，实体边界'), two=object('磁吸加湿器');
  run({type:'group',groupId:sectionId,kind:'section',title:'材料试验分区',geometry},
    {type:'place',objectId:one.objectId,instanceId:randomUUID(),geometry},
    {type:'place',objectId:one.objectId,instanceId:randomUUID(),geometry});
  const long='😀'.repeat(1022)+' AB磁吸边界探针 '+ '长'.repeat(4100)+'尾部稀有片段';
  await writeFile(join(location,'图纸 100%_A+V.md'),`# Material\n\n${long}`);
  await done();
  for(const term of ['磁吸','加湿器','壳','10cm','USB-C','100%_A+V','%_','材料试验分区','" OR *']){
    const result=await query(term);
    expect(result.error,term).toBeUndefined();
    if(term==='" OR *')expect(result.hits,term).toEqual([]);
    else expect(result.hits.length,term).toBeGreaterThan(0);
  }
  expect((await query('磁吸加湿器')).hits.filter(hit=>hit.target.kind==='object').map(hit=>hit.target))
    .toEqual(expect.arrayContaining([expect.objectContaining({...one,kind:'object'}),expect.objectContaining({...two,kind:'object'})]));
  expect((await query('磁吸加湿器')).hits.filter(hit=>hit.target.kind==='object')).toHaveLength(2);
  for(const term of ['AB磁吸边界探针','尾部稀有片段']){
    const match=(await query(term)).hits.find(hit=>hit.document)?.document;
    const offset=long.indexOf(term);
    expect(match?.locator).toEqual({kind:'text',from:{unit:2,offset},to:{unit:2,offset:offset+term.length}});
    const original=await asset({type:'read',projectId,source:match!.source,version:match!.version,start:2,count:1,offset,limit:term.length});
    expect(original.parts?.[0].text).toBe(term);
  }
  const db=project().db, before=db.prepare('SELECT * FROM project_presentation').get();
  const revisions=db.prepare('SELECT * FROM revisions').all();
  await search.request({projectId,query:'',rebuild:true});await done();
  expect((await query('尾部稀有片段')).hits).toHaveLength(1);
  expect(db.prepare('SELECT * FROM revisions').all()).toEqual(revisions);
  expect(db.prepare('SELECT * FROM project_presentation').get()).toEqual(before);
  expect(db.prepare('SELECT count(*) AS n FROM assets').get()?.n).toBe(0);
  expect(db.prepare('PRAGMA quick_check').get()?.quick_check).toBe('ok');
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(SearchRequest.safeParse({projectId,query:'ok',path:location}).success).toBe(false);
  expect(HostRequest.safeParse({type:'request',method:'search',id:'valid',input:{projectId,query:'ok',limit:41}}).success).toBe(false);
},40_000);

it('P14-02 keeps file observations, adopted bytes, recovery, committed edits and current memory distinct',async()=>{
  const path=join(location,'Adoption.md'), htmlPath=join(location,'deliverables');
  await mkdir(htmlPath,{recursive:true});
  await writeFile(join(htmlPath,'mock.html'),'<main><h1>真实交付概念</h1><script>内部脚本不可见</script></main>');
  await writeFile(path,'冻结版独有内容');
  await writeFile(join(location,'Broken.docx'),'not an office package');
  await writeFile(join(location,'Mostly.pdf'),await pdfFixture(true));
  const files=await assets.scan(projectId), file=files.find(f=>f.name==='Adoption.md')!, source={kind:'file' as const,id:file.id};
  const card=object('采用文档','',file.id), place=randomUUID();
  const html=files.find(f=>f.name==='mock.html')!;
  const htmlAsset=(await asset({type:'persist',projectId,source:{kind:'file',id:html.id},reason:'derived-source'})).asset!;
  const deliveryId=randomUUID();
  run({type:'place',objectId:card.objectId,instanceId:place,geometry},
    {type:'create',kind:'deliverable',objectId:deliveryId,revisionId:randomUUID(),assets:[{assetId:htmlAsset.id,role:'entry'}],
      content:{version:1,title:'渲染交付',text:''},files:[{fileId:html.id,role:'entry'}],inputs:[]});
  const fileVersion=(await asset({type:'fileVersion',projectId,fileId:file.id})).fileVersion!;
  await asset({type:'adopt',projectId,fileId:file.id,sha256:fileVersion.current!.sha256,objectId:card.objectId,expectedRowVersion:1});
  await done();
  const adopted=project().workspace.object(card.objectId).headRevisionId;
  await writeFile(path,'普通文件新版内容');await assets.scan(projectId);
  expect((await query('冻结版独有内容')).hits.every(hit=>hit.document?.source.kind==='asset')).toBe(true);
  await done();
  expect((await query('冻结版独有内容')).hits).toEqual([expect.objectContaining({target:expect.objectContaining({revisionId:adopted}),document:expect.objectContaining({source:expect.objectContaining({kind:'asset'})})})]);
  expect((await query('普通文件新版内容')).hits).toEqual([expect.objectContaining({target:expect.objectContaining({fileId:file.id})})]);
  expect((await query('Broken')).hits[0].target).toMatchObject({body:'failed'});
  expect((await query('真实交付概念')).hits[0]).toMatchObject({category:'delivery',target:{objectId:deliveryId}});
  expect((await query('内部脚本不可见')).hits).toEqual([]);

  await asset({type:'rename',projectId,target:{kind:'file',id:file.id},name:'Renamed.md'});
  expect((await query('Renamed.md')).hits[0].target).toMatchObject({fileId:file.id});
  await mkdir(join(location,'Design'));
  await asset({type:'move',projectId,targets:[{kind:'file',id:file.id}],parent:'Design'});
  expect((await query('Design/Renamed')).hits[0].detail).toBe('Design/Renamed.md');
  await unlink(join(location,'Design','Renamed.md'));await assets.scan(projectId);
  expect((await query('Renamed.md')).hits[0].target).toMatchObject({state:'missing'});
  expect((await query('普通文件新版内容')).hits).toEqual([]);
  await writeFile(join(location,'Replacement.md'),'重新关联后的材料正文');await assets.scan(projectId);
  const replacement=assets.projectFiles(project()).find(f=>f.name==='Replacement.md')!;
  await asset({type:'relink',projectId,fileId:file.id,targetId:replacement.id});
  await done();
  expect((await query('重新关联后的材料正文')).hits[0].document?.source.kind).toBe('file');

  run({type:'organize',instanceId:place,expectedRowVersion:1,hidden:true});
  expect((await query('采用文档',true)).hits).toEqual([]);
  expect((await query('采用文档')).hits[0].target).toMatchObject({state:'hidden'});
  const current=project().workspace.object(card.objectId);
  const revisionId=randomUUID();
  const edit=run({type:'editText',objectId:card.objectId,expectedRowVersion:current.rowVersion,revisionId,title:'编辑后的独有标题'});
  expect((await query('编辑后的独有标题')).hits[0].target).toMatchObject({revisionId});
  project().workspace.execute({type:'undo',token:edit.undoToken});
  expect((await query('编辑后的独有标题')).hits).toEqual([]);
  const saved=memory.request({type:'save',projectId,expectedVersion:0,content:'最新项目记忆关键字'});
  expect(saved.ok).toBe(true);
  expect((await query('项目记忆关键字')).hits[0].target).toMatchObject({kind:'memory',start:2,end:9});
  const trash=await asset({type:'trashObject',projectId,objectId:card.objectId,expectedRowVersion:project().workspace.object(card.objectId).rowVersion});
  expect((await query('采用文档')).hits).toEqual([]);
  const entry=trash.trash?.find(t=>t.id===card.objectId) ?? (await asset({type:'listTrash',projectId})).trash?.find(t=>t.id===card.objectId);
  await asset({type:'restoreTrash',projectId,id:entry!.id});
  expect((await query('采用文档')).hits[0].target).toMatchObject({objectId:card.objectId});
  expect((await query('冻结版独有内容')).hits.some(hit=>hit.document?.source.id===source.id)).toBe(false);
},60_000);

it('P14-02 associates live and fixed bytes with their own placements and discovery visibility',async()=>{
  const shared='共用字符串', fixedText=`${shared} 固定版专有`, liveText=`${shared} 新版独有正文`;
  const input=join(root,'Paired.md');await writeFile(input,fixedText);
  const imported=await assets.publish(projectId,input,'Paired.md','sources');
  const file=imported.file!, fileSource={kind:'file' as const,id:file.id}, fixedSource={kind:'asset' as const,id:imported.asset.id};
  await asset({type:'persist',projectId,source:fileSource,reason:'derived-source'});
  const spy=vi.spyOn(assets,'indexDocument'), objectId=randomUUID(), revisionId=randomUUID();
  const ordinary=randomUUID(), fixed=randomUUID(), duplicate=randomUUID();
  run({type:'create',objectId,revisionId,kind:'document',content:{version:1,title:'双摆放文档',text:''},
      assets:[{assetId:imported.asset.id,role:'source'}],files:[{fileId:file.id,role:'source'}],inputs:[]},
    {type:'place',objectId,instanceId:ordinary,geometry},
    {type:'place',objectId,instanceId:fixed,fixedRevisionId:revisionId,geometry:{...geometry,order:2}},
    {type:'place',objectId,instanceId:duplicate,fixedRevisionId:revisionId,geometry:{...geometry,order:3}},
    {type:'organize',instanceId:ordinary,expectedRowVersion:1,hidden:true});
  await writeFile(join(location,file.path),liveText);await assets.scan(projectId);await done();
  const hits=(text:string, agent=false)=>search.request({projectId,query:text,category:'canvas'},agent).then(result=>result.hits);
  for (const [term,source,instanceId,state,version] of [
    ['新版独有正文',fileSource,ordinary,'hidden',liveText],['固定版专有',fixedSource,fixed,'visible',fixedText]
  ] as const) {
    const matches=await hits(term);
    expect(matches).toEqual([expect.objectContaining({target:expect.objectContaining({objectId,revisionId,instanceId,state,fixed:source.kind==='asset'}),
      document:expect.objectContaining({source})})]);
    const document=matches[0].document!;
    const read=await asset({type:'read',projectId,source:document.source,version:document.version,start:1,count:1});
    expect(read.parts?.[0].text).toBe(version);
  }
  expect(await hits('新版独有正文',true)).toEqual([]);
  expect((await query('新版独有正文',true)).hits).toEqual([expect.objectContaining({target:expect.objectContaining({kind:'file',fileId:file.id})})]);
  expect(await hits('固定版专有',true)).toHaveLength(1);
  expect(await hits(shared)).toHaveLength(2);
  expect(spy.mock.calls.map(call=>call[1])).toEqual([fileSource,fixedSource]);
  run({type:'organize',instanceId:ordinary,expectedRowVersion:2,hidden:false});
  expect(await hits('新版独有正文',true)).toEqual([expect.objectContaining({target:expect.objectContaining({instanceId:ordinary,state:'visible'})})]);
  expect(await hits('固定版专有',true)).toHaveLength(1);
  run({type:'organize',instanceId:fixed,expectedRowVersion:1,hidden:true},
    {type:'organize',instanceId:duplicate,expectedRowVersion:1,hidden:true});
  expect(await hits('固定版专有',true)).toEqual([]);
  expect(await hits('固定版专有')).toEqual([expect.objectContaining({target:expect.objectContaining({instanceId:fixed,state:'hidden'})})]);
},40_000);

it('P14-02 ignores late parses, drains close and reuses unchanged cache across reopen',async()=>{
  const path=join(location,'Race.md');await writeFile(path,'旧观察词 OldObservation');
  const extract=assets.indexDocument.bind(assets), observed=latch(), release=latch();
  const spy=vi.spyOn(assets,'indexDocument').mockImplementationOnce(async (...args)=>{
    try { return await extract(...args); } finally { observed.release();await release.promise; }
  });
  search.track(project());await observed.promise;
  const first=(await query('Race.md')).hits[0];
  expect(first.target).toMatchObject({body:'pending'});
  await writeFile(path,'新观察词 NewObservation');await assets.scan(projectId);release.release();
  await done();
  expect((await query('OldObservation')).hits).toEqual([]);
  expect((await query('NewObservation')).hits[0].document).toBeDefined();
  const calls=spy.mock.calls.length;
  await search.close(project());await projects.request({type:'close',projectId});
  await projects.request({type:'open',path:location});await done();
  expect(spy.mock.calls).toHaveLength(calls);

  await rename(path,join(location,'Moved.md'));await assets.scan(projectId);
  const closeStarted=latch(), closeRelease=latch();
  spy.mockImplementationOnce(async (...args)=>{
    try { return await extract(...args); } finally { closeStarted.release();await closeRelease.promise; }
  });
  await closeStarted.promise;
  const previous=project(), closing=search.close(previous);closeRelease.release();await closing;
  expect(previous.db.prepare('SELECT * FROM search_documents WHERE source LIKE ?').all('file:%')).toHaveLength(0);
  await projects.request({type:'close',projectId});await projects.request({type:'open',path:location});await done();
  expect((await query('NewObservation')).hits[0].title).toBe('Moved.md');
},40_000);
