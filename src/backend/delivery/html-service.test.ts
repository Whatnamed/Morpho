import { afterEach, beforeEach, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { AssetService } from '../assets/service';
import { ProjectService } from '../projects/service';
import { ProjectBackupService } from '../projects/backup';
import { ProjectError } from '../storage/database';
import { htmlTextAction, readHtml, saveHtml } from './html-service';
import { ExportService } from './service';

let root:string, projects:ProjectService, assets:AssetService, p:ReturnType<ProjectService['context']>;
beforeEach(async ()=>{
  root=await mkdtemp(join(tmpdir(),'morpho-pm27-'));
  projects=new ProjectService(join(root,'app'));
  assets=new AssetService(projects);
  const created=await projects.request({type:'create',parent:root,name:'Delivery'});
  if (!created.ok) throw new Error(created.error.message);
  p=projects.context(created.value.project!.id);
});
afterEach(async ()=>{
  await projects.shutdown();
  await rm(root,{recursive:true,force:true,maxRetries:3});
});

const point={x:20,y:30};
const html='<section data-morpho-page><h1 data-morpho-text="title">第一页 &amp; 原稿</h1>'+
  '<p data-morpho-text="duplicate">甲</p><p data-morpho-text="rich">带 <em>格式</em></p></section>'+
  '<section data-morpho-page><p data-morpho-text="duplicate">乙</p><p data-morpho-text="next">第二页</p></section>';

it('saves stable package bytes and light edits with undo, exact historical export, and backup/restore',async ()=>{
  const projectId=p.info.id, imagePath=join(root,'original.png');
  const pixels=await sharp({create:{width:20,height:10,channels:3,background:'tomato'}}).png().toBuffer();
  await writeFile(imagePath,pixels);
  const image=await assets.publish(projectId,imagePath,'Sketch.png','sources');
  const brief=randomUUID(), briefRevision=randomUUID(), area=randomUUID();
  p.workspace.execute({type:'batch',actions:[
    {type:'create',kind:'topic',objectId:brief,revisionId:briefRevision,content:{version:1,title:'框架',text:'两页汇报'},assets:[],inputs:[]},
    {type:'group',groupId:area,kind:'section',delivery:true,title:'评审',geometry:{...point,width:800,height:420,order:1}}
  ]});
  const saved=await saveHtml(p,assets,{title:'样稿',html:html.replace('</h1>','</h1><img src="media/sketch.png" alt="草图">'),
    sectionId:area,point,attachments:[{path:'media/sketch.png',source:{kind:'file',id:image.file!.id},sha256:image.asset.sha256}],
    sources:[{revisionId:briefRevision,purpose:'框架',intent:'sourced_from'}]},()=>{});
  const selection={projectId,objectId:saved.objectId,revisionId:saved.revisionId};
  const target={...selection,instanceId:saved.instanceId};
  const original=await readHtml(p,assets,target);
  expect(p.workspace.instance(saved.instanceId!).sectionId).toBe(area);
  const source=await assets.projectSource(p,{kind:'asset',id:original.revision.assets.find(ref=>ref.role==='entry')!.assetId});
  expect(await readFile(join(dirname(source.path),'media','sketch.png'))).toEqual(pixels);
  expect((await assets.scan(projectId)).some(file=>file.path.startsWith('deliverables/html/'))).toBe(false);
  const input=await htmlTextAction(p,assets,{type:'htmlText',...target});
  expect(input.htmlText?.blocks).toEqual([
    {id:'title',page:1,text:'第一页 & 原稿'},{id:'next',page:2,text:'第二页'}
  ]);
  await expect(htmlTextAction(p,assets,{type:'saveHtmlText',...target,expectedRowVersion:1,edits:[{id:'rich',text:'test'}]}))
    .rejects.toThrow('文字块');
  const text='中文 <script> & "引号"';
  const edit=await htmlTextAction(p,assets,{type:'saveHtmlText',...target,expectedRowVersion:1,edits:[{id:'title',text}]});
  const later=await readHtml(p,assets,{...target,revisionId:edit.revision!.id});
  expect(later.html).toBe(original.html.replace('第一页 &amp; 原稿','中文 &lt;script&gt; &amp; "引号"'));
  expect(later.revision.inputs).toEqual(expect.arrayContaining([
    {revisionId:saved.revisionId,purpose:'previous_revision',intent:'derived_from'},
    {revisionId:briefRevision,purpose:'框架',intent:'sourced_from'}
  ]));
  expect(later.attachments[0].sha256).toBe(image.asset.sha256);
  expect((await readHtml(p,assets,selection)).html).toBe(original.html);
  await expect(htmlTextAction(p,assets,{type:'saveHtmlText',...target,expectedRowVersion:1,edits:[{id:'title',text}]}))
    .rejects.toMatchObject({code:'conflict'});
  p.workspace.execute({type:'undo',token:edit.undoToken});
  expect(p.workspace.object(saved.objectId).headRevisionId).toBe(saved.revisionId);
  p.workspace.execute({type:'redo'});
  expect(p.workspace.object(saved.objectId).headRevisionId).toBe(edit.revision!.id);
  // Change the original without touching either package's registered bytes.
  await writeFile(join(p.info.path,image.asset.path),await sharp(pixels).flip().negate().png().toBuffer());
  const backups=new ProjectBackupService(projects,assets,(path,expectedId)=>projects.request({type:'open',path,expectedId})),
    exporter=new ExportService(projects,assets);
  const destination=join(root,'exports');
  await mkdir(destination);
  const copy=await backups.request({type:'copy',projectId,includesChat:false,parent:root,name:'Independent copy',appData:join(root,'app')});
  if (copy.status!=='complete') throw new Error(JSON.stringify(copy));
  const duplicate=projects.context(copy.project!.id);
  expect((await readHtml(duplicate,assets,selection)).html).toBe(original.html);
  const identity={kind:'section' as const,id:area,rowVersion:duplicate.workspace.group(area).rowVersion};
  const section=await exporter.request({type:'write',projectId:duplicate.info.id,format:'directory',destination,selection:identity});
  if (section.status!=='complete') throw new Error(JSON.stringify(section));
  expect(await readFile(join(section.path,'样稿','index.html'),'utf8')).toBe(later.html);
  const share=await exporter.request({type:'write',projectId:duplicate.info.id,format:'directory',destination,
    selection:{kind:'share',scope:{outputs:true,topics:false,images:'none',sources:'none',deliverySections:[area],memory:false,conversations:false}}});
  if (share.status!=='complete') throw new Error(JSON.stringify(share));
  expect(await readFile(join(share.path,'交付区 - 评审 - '+area.slice(0,8),'样稿','media','sketch.png'))).toEqual(pixels);
  for (const includesChat of [true,false]) {
    const archive=await backups.request({type:'backup',projectId,includesChat,destination:join(root,`deck-${includesChat}.zip`),appData:join(root,'app')});
    if(archive.status!=='complete') throw new Error(JSON.stringify(archive));
    const restored=await backups.request({type:'restore',source:archive.path,parent:root,name:`Restored ${includesChat}`,appData:join(root,'app')});
    if(restored.status!=='complete') throw new Error(JSON.stringify(restored));
    const restoredProject=projects.context(restored.project!.id);
    expect(restoredProject.workspace.instance(saved.instanceId!).sectionId).toBe(area);
    for (const rev of [original,later]) {
      const result=await exporter.request({type:'write',projectId:restoredProject.info.id,format:'directory',destination,
        selection:{kind:'selection',items:[{kind:'object',objectId:saved.objectId,revisionId:rev.revision.id}]}});
      if (result.status!=='complete') throw new Error(JSON.stringify(result));
      expect(await readFile(join(result.path,'样稿','index.html'),'utf8')).toBe(rev.html);
      expect(await readFile(join(result.path,'样稿','media','sketch.png'))).toEqual(pixels);
    }
  }
},30_000);

it('rejects missing, external and conflicting dependencies and keeps canceled/failed revisions out of the workspace',async ()=>{
  const make=(body:string)=>({title:'待保存',html:body,point,sources:[],attachments:[]});
  await expect(saveHtml(p,assets,make(html.replace('</h1>','</h1><img src="missing.png">')),()=>{})).rejects.toThrow('附件未登记');
  await expect(saveHtml(p,assets,make(html.replace('</h1>','</h1><img src="https://example.invalid/a.png">')),()=>{}))
    .rejects.toThrow('外部依赖');
  await expect(saveHtml(p,assets,make(html.replace('</h1>','</h1><script>window.name="draft"</script>')),()=>{}))
    .rejects.toThrow('静态页面');
  await expect(saveHtml(p,assets,{...make(html),attachments:[
    {path:'INDEX.HTML/child.png',source:{kind:'asset',id:randomUUID()}}
  ]},()=>{})).rejects.toThrow('名称冲突');
  const stop=new AbortController();
  let calls=0;
  await expect(saveHtml(p,assets,make(html),()=>{
    if (++calls===2) stop.abort();
    stop.signal.throwIfAborted();
  })).rejects.toMatchObject({name:'AbortError'});
  expect(p.workspace.state().objects).toHaveLength(0);
  expect(p.workspace.state().assets).toHaveLength(0);
  await expect(saveHtml(p,assets,make(html),()=>{
    if (++calls===5) throw new ProjectError('storage','Simulated registration failure');
  })).rejects.toThrow('Simulated registration failure');
  expect(p.workspace.state().objects).toHaveLength(0);
  expect(p.info.saveError).toContain('Simulated registration failure');
});
