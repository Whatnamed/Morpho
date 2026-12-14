import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { pdfFixture } from '../../../tests/material-fixtures';
import { AssetService } from '../assets/service';
import { placeEvolution } from '../workspace/evolution';
import { deliveryAction } from '../workspace/delivery';
import { ExportService } from '../delivery/service';
import { freezeInputs } from '../agent/context';
import { createSession, append, entries } from '../agent/store';
import { MemoryService } from '../memory/service';
import { check } from '../storage/database';
import { writeText, writeZip } from '../delivery/export-files';
import { backupPath, databasePath, manifestPath, readBackupArchive, type BackupManifest } from './backup-archive';
import { ProjectBackupService } from './backup';
import { ProjectService } from './service';
import type { DeliveryIdentity, ProjectInfo, ProjectRequest, WorkspaceAction } from '../../shared/projects';
import type { BackupHostResult } from '../../shared/backup';
import { initialEvolution } from '../../shared/projects';
import * as copy from '../assets/stable-copy';

let root: string, projects: ProjectService, assets: AssetService, backups: ProjectBackupService, source: ProjectInfo;
const active = () => projects.context(source.id);
const appData = () => join(root, 'host');
const exportTo = (name: string, includesChat = true) => backups.request({
  type: 'backup', projectId: source.id, destination: join(root, name), includesChat, appData: appData()
});
async function project(request: ProjectRequest) {
  const result = await projects.request(request);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}
it('GR-01 clears only the covered view failure and reopens matrix and backup after both saves', async () => {
  const projectId = source.id, p = active(), viewport = { x: 280, y: 290, zoom: 1.2 };
  const view = { type: 'saveViewState', projectId, viewState: { version: 1, viewport, tool: 'select',
    resourcesOpen: false, workLocation: { view: 'canvas', viewport, focusInstanceId: null } } } as const;
  const command = { type: 'command', projectId, command: { type: 'batch', actions: [{
    type: 'create', objectId: randomUUID(), revisionId: randomUUID(), kind: 'topic',
    assets: [], inputs: [], content: { version: 1, title: 'Card', text: 'Draft' }
  }] } } satisfies ProjectRequest;
  const matrix = { type: 'matrixCommand', projectId, command: { type: 'add', axis: 'route', name: 'Route' } } as const;
  p.db.exec('PRAGMA query_only=ON');
  for (const request of [command,view]) expect(await projects.request(request)).toMatchObject({ok:false,error:{code:'storage'}});
  p.db.exec('PRAGMA query_only=OFF');
  expect((await project({...command,retry:true})).project!.saveError).toBeTruthy();
  expect(await exportTo('blocked.zip')).toMatchObject({status:'failed',message:expect.stringContaining('未保存')});
  expect((await projects.request(matrix)).ok).toBe(false);
  expect((await project(view)).project!.saveError).toBeNull();
  expect((await project({type:'canvas',projectId})).canvas!.viewState).toEqual(view.viewState);
  expect((await project(matrix)).matrix!.config.axes.route[0].name).toBe('Route');
  completed(await exportTo('saved.zip'));
  p.db.exec('PRAGMA query_only=ON');
  expect((await projects.request(view)).ok).toBe(false);
  p.db.exec('PRAGMA query_only=OFF');
  expect((await project(view)).project!.saveError).toBeNull();
  p.db.exec('PRAGMA query_only=ON');
  const undo = {type:'command',projectId,command:{type:'undo'}} as const;
  for (const request of [view,undo]) expect((await projects.request(request)).ok).toBe(false);
  p.db.exec('PRAGMA query_only=OFF');
  expect((await project(view)).project!.saveError).toBeTruthy();
  projects.recordAssetFailure(projectId,'sources/held.md','unregistered asset');
  const [failure] = (await project({type:'canvas',projectId})).failedCommands!;
  await project({type:'discardFailedCommand',projectId,command:failure.command});
  expect((await project(view)).project!.saveError).toBe('unregistered asset');
});

it('GR-07b preserves a dismissed registration across backup and restore until the file reappears',async()=>{
  const disk=join(source.path,'absent.md');
  await writeFile(disk,'old');
  const [file]=await assets.scan(source.id);
  await unlink(disk);
  await assets.scan(source.id);
  expect(await assets.request({type:'dismissMissing',projectId:source.id,fileIds:[file.id]}))
    .toMatchObject({ok:true,value:{outcomes:[{name:file.path}],trash:[]}});
  const zip=completed(await exportTo('Missing.zip'));
  const restored=completed(await backups.request({type:'restore',source:zip.path,parent:root,name:'Restored',appData:appData()})).project!;
  expect(await assets.scan(restored.id)).toEqual([]);
  await writeFile(join(restored.path,file.path),'returned');
  expect(await assets.scan(restored.id)).toMatchObject([{id:file.id,status:'changed'}]);
});

function completed(result: BackupHostResult) {
  if (result.status !== 'complete') throw new Error(JSON.stringify(result));
  return result;
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'morpho-pm22-'));
  projects = new ProjectService(join(root, 'catalog'));
  assets = new AssetService(projects);
  backups = new ProjectBackupService(projects, assets, (path, expectedId) => projects.request({ type: 'open', path, expectedId }, true));
  source = (await project({ type: 'create', parent: root, name: 'Studio' })).project!;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await projects.shutdown();
  await rm(root, { recursive: true, force: true });
});

it('PM-26 retains actual selected bytes, source identity, independent edits and presentation through backup and copy', async()=>{
  const p=active(), {id:projectId,path}=source, {workspace}=p;
  const command=(...actions:WorkspaceAction[])=>workspace.execute({type:'batch',actions});
  const external=join(root,'input.png');
  const pixel=(background:string)=>sharp({create:{width:37,height:29,channels:3,background}}).png().toBuffer();
  const [red,green,blue]=await Promise.all(['red','green','blue'].map(pixel));
  await writeFile(external,red);
  const {asset:mutable,file}=await assets.publish(projectId,external,'input.png','sources');
  expect((await assets.request({type:'persist',projectId,source:{kind:'asset',id:mutable.id},reason:'history'})).ok).toBe(true);
  const docPath=join(root,'Brief.pdf'), pdf=await pdfFixture();
  const html=join(root,'deck.html'), css=join(root,'theme.css');
  await Promise.all([writeFile(docPath,pdf),writeFile(html,'<link rel="stylesheet" href="theme.css"><h1>Valid deck</h1>'),
    writeFile(css,'h1 { color: darkgreen }')]);
  const document=await assets.publish(projectId,docPath,'Brief.pdf','sources');
  const deck=(await assets.publish(projectId,html,'deck.html','.morpho/snapshots')).asset;
  const theme=(await assets.publish(projectId,css,'theme.css','.morpho/snapshots')).asset;
  const geometry={x:20,y:30,width:200,height:130,order:0};
  const item=(kind:Extract<WorkspaceAction,{type:'create'}>['kind'],title:string,refs:Extract<WorkspaceAction,{type:'create'}>['assets'],
    fileId?:string):DeliveryIdentity=>{
    const [objectId,revisionId]=[randomUUID(),randomUUID()];
    command({type:'create',objectId,revisionId,kind,content:{version:1,title,text:kind==='topic'?'Versioned prose':''},
      assets:refs,files:fileId?[{fileId,role:'original'}]:[],inputs:[]});
    return {objectId,revisionId};
  };
  const image=item('image','Prototype',[{assetId:mutable.id,role:'original'}],file!.id);
  const live={...image,instanceId:randomUUID()}, history={...image,instanceId:randomUUID()};
  const brief=item('document','Brief',[{assetId:document.asset.id,role:'original'}],document.file!.id);
  const slides=item('deliverable','Deck',[{assetId:deck.id,role:'entry'},{assetId:theme.id,role:'attachment:theme.css'}]);
  const topic=item('topic','Narrative',[]);
  const section=randomUUID(), frame={x:500,y:100,width:490,height:170,order:10};
  const obstruction={x:520,y:120,width:250,height:140,order:6};
  const briefInstance=randomUUID();
  command({type:'place',objectId:image.objectId,instanceId:live.instanceId,geometry},
    {type:'place',objectId:image.objectId,instanceId:history.instanceId,fixedRevisionId:image.revisionId,geometry:{...geometry,y:250}},
    {type:'group',groupId:section,delivery:true,kind:'section',title:'Review',geometry:frame},
    {type:'place',objectId:brief.objectId,instanceId:briefInstance,geometry:obstruction});
  await writeFile(join(path,mutable.path),green);
  const target={id:section,rowVersion:workspace.group(section).rowVersion};
  const added=await deliveryAction(p,assets,{type:'joinDelivery',projectId,joins:[{target,items:[live,history,brief,slides,topic]}]});
  const members=()=>workspace.canvas().nodes.filter(node=>node.sectionId===section);
  expect(members()).toHaveLength(5);
  expect(workspace.instance(briefInstance).sectionId).toBeNull();
  for(const {geometry:card} of members())
    expect(card.x>=obstruction.x+obstruction.width || card.y>=obstruction.y+obstruction.height).toBe(true);
  const copyOf=(source:DeliveryIdentity)=>members().find(node=>node.deliverySource?.objectId===source.objectId &&
    node.deliverySource.instanceId===source.instanceId)!;
  expect(workspace.instance(live.instanceId).geometry).toEqual(geometry);
  const chosen=copyOf(live), old=copyOf(history);
  expect(chosen.objectId).not.toBe(image.objectId);
  expect(chosen.deliverySource?.revisionId).toBe(old.deliverySource?.revisionId);
  expect(chosen.deliverySource?.sha256).not.toBe(old.deliverySource?.sha256);
  const bytes=async (assetId:string,id=projectId)=>readFile((await assets.source(id,{kind:'asset',id:assetId})).path);
  expect(await bytes(chosen.primaryAsset!.id)).toEqual(green);
  expect(await bytes(old.primaryAsset!.id)).toEqual(red);
  await expect(deliveryAction(p,assets,{type:'joinDelivery',projectId,joins:[{target,items:[topic]}]})).rejects.toThrow('交付区已变化');
  await expect(deliveryAction(p,assets,{type:'joinDelivery',projectId,joins:[{
    target:{id:section,rowVersion:workspace.group(section).rowVersion},items:[topic,{...live,revisionId:randomUUID()}]}]})).rejects.toThrow();
  expect(members()).toHaveLength(5);
  const fixedInput=await freezeInputs(p,assets,[{key:chosen.instanceId,kind:'image',title:'Prototype',objectId:chosen.objectId,
    revisionId:chosen.revisionId,assetId:chosen.primaryAsset!.id,historical:true,isFixedRevision:true}],true,()=>{});
  expect(await bytes(fixedInput.inputs[0].assetId!)).toEqual(green);
  await writeFile(join(path,mutable.path),blue);
  const selectedVersion=async ()=>{
    const n=copyOf(live);
    return (await deliveryAction(p,assets,{type:'deliveryVersion',projectId,objectId:n.objectId,revisionId:n.revisionId})).deliveryVersion!;
  };
  const newer=await selectedVersion();
  expect(newer).toMatchObject({state:'newer',revisionId:image.revisionId,sha256:expect.any(String)});
  command({type:'editText',objectId:chosen.objectId,expectedRowVersion:chosen.objectRowVersion,title:'Independent',revisionId:randomUUID()});
  expect(workspace.revision(image.revisionId).content.title).toBe('Prototype');
  expect(copyOf(live).deliverySource).toEqual(chosen.deliverySource);
  const edited=copyOf(live);
  const adopted=await deliveryAction(p,assets,{type:'adoptDelivery',projectId,objectId:edited.objectId,
    expectedRowVersion:edited.objectRowVersion,sourceRevisionId:newer.revisionId!,sha256:newer.sha256});
  expect(copyOf(live).instanceId).toBe(chosen.instanceId);
  expect(await bytes(copyOf(live).primaryAsset!.id)).toEqual(blue);
  expect(await bytes(chosen.primaryAsset!.id)).toEqual(green);
  workspace.execute({type:'undo',token:adopted.undoToken});
  expect(copyOf(live).revisionId).toBe(edited.revisionId);
  workspace.execute({type:'redo'});
  expect((await selectedVersion()).state).toBe('current');
  expect((await assets.request({type:'trashObject',projectId,objectId:image.objectId,expectedRowVersion:workspace.object(image.objectId).rowVersion})).ok).toBe(true);
  expect((await selectedVersion()).state).toBe('unavailable');
  expect(await bytes(copyOf(live).primaryAsset!.id)).toEqual(blue);
  expect((await assets.request({type:'restoreTrash',projectId,id:image.objectId})).ok).toBe(true);
  expect((await selectedVersion()).state).toBe('current');
  const materialRevision=randomUUID();
  const media=[{assetId:old.primaryAsset!.id},{assetId:chosen.primaryAsset!.id,region:{x:3,y:6,width:12,height:15}}];
  command({type:'create',kind:'topic',objectId:randomUUID(),revisionId:materialRevision,
    content:{version:1,title:'Sources',text:''},assets:media.map(({assetId})=>({assetId,role:'source'})),
    inputs:[{revisionId:image.revisionId,purpose:'参考材质',intent:'sourced_from',media}]});
  const steps=[{id:randomUUID(),target:{kind:'section' as const,id:section},cue:'Fixed material'},
    {id:randomUUID(),target:{kind:'instance' as const,id:live.instanceId},cue:'Current source'}];
  await project({type:'presentation',projectId,steps});
  const zip=completed(await exportTo('PM26.zip',false));
  const restored=completed(await backups.request({type:'restore',source:zip.path,parent:root,name:'PM26 restored',appData:appData()})).project!;
  const duplicate=completed(await backups.request({type:'copy',projectId,parent:root,name:'PM26 copy',includesChat:true,appData:appData()})).project!;
  const exports=new ExportService(projects,assets);
  for(const restoredProject of [restored,duplicate]) {
    expect((await project({type:'presentation',projectId:restoredProject.id})).presentation).toEqual(steps);
    const restoredWorkspace=projects.context(restoredProject.id).workspace;
    expect(restoredWorkspace.revision(materialRevision).inputs).toEqual([
      {revisionId:image.revisionId,purpose:'参考材质',intent:'sourced_from',media}]);
    expect(await bytes(media[1].assetId,restoredProject.id)).toEqual(green);
    const result=await exports.request({type:'write',projectId:restoredProject.id,format:'directory',destination:root,
      selection:{kind:'section',id:section,rowVersion:restoredWorkspace.group(section).rowVersion}});
    if(result.status!=='complete')throw new Error(JSON.stringify(result));
    expect(await readFile(join(result.path,'Brief.pdf'))).toEqual(pdf);
    expect(await readFile(join(result.path,'Deck','theme.css'),'utf8')).toContain('darkgreen');
    expect(await readFile(join(result.path,'Narrative.md'),'utf8')).toContain('Versioned prose');
    expect(await bytes(old.primaryAsset!.id,restoredProject.id)).toEqual(red);
    expect((await project({type:'details',projectId:restoredProject.id,objectId:chosen.objectId,
      revisionId:restoredWorkspace.object(chosen.objectId).headRevisionId,instanceId:chosen.instanceId})).details?.presentationUses)
      .toMatchObject([{stepId:steps[0].id,available:true}]);
  }
  const departing=copyOf(live);
  command({type:'layout',instanceId:departing.instanceId,expectedRowVersion:departing.instanceRowVersion,geometry:{...departing.geometry,x:2000}});
  expect(workspace.instance(departing.instanceId).sectionId).toBeNull();
  command(...members().map((node):WorkspaceAction=>({type:'organize',instanceId:node.instanceId,expectedRowVersion:node.instanceRowVersion,sectionId:null})),
    {type:'updateGroup',groupId:section,expectedRowVersion:workspace.group(section).rowVersion,removed:true});
  expect(workspace.deliverySection(section)).toBeNull();
  expect(workspace.object(departing.objectId).active).toBe(true);
  expect(await bytes(old.primaryAsset!.id)).toEqual(red);
  expect(added.undoToken).toBeDefined();
},30_000);

it('P22-01/02/03 round trips live WAL, real files, historical versions, trash and optional transcript', async () => {
  const { id, path } = source;
  const material = join(path, 'User materials');
  await mkdir(join(material, 'Empty'), { recursive: true });
  await writeFile(join(material, 'brief.md'), 'Original brief');
  await writeFile(join(path, 'to restore.txt'), 'Recoverable');
  const jpeg = await sharp({ create: { width: 48, height: 32, channels: 3, background: 'red' } }).jpeg().toBuffer();
  const png = await sharp({ create: { width: 32, height: 48, channels: 3, background: 'blue' } }).png().toBuffer();
  const image = join(root, 'original.jpg');
  await writeFile(image, jpeg);
  const imported = (await assets.publish(id, image, 'original.jpg', 'sources')).asset;
  const frozen = (await assets.publish(id, image, 'original.jpg', '.morpho/snapshots')).asset;
  const editedPath = join(root, 'edited.png');
  await writeFile(editedPath, png);
  const edited = (await assets.publish(id, editedPath, 'Edited.png', 'generated')).asset;
  const htmlPath = join(root, 'slides.html'), cssPath = join(root,'slides.css');
  await writeFile(htmlPath, '<link rel="stylesheet" href="style.css"><p>Design</p>');
  await writeFile(cssPath, 'p{color:navy}');
  const html = (await assets.publish(id, htmlPath, 'slides.html', 'deliverables')).asset;
  const css = (await assets.publish(id, cssPath, 'slides.css', 'deliverables')).asset;
  const objectId = randomUUID(), old = randomUUID(), head = randomUUID(), instanceId = randomUUID();
  const workspace = active().workspace;
  workspace.execute({type:'batch',actions:[{
    type:'create', kind:'image', objectId, revisionId:old, assets:[{assetId: imported.id,role:'original'}],
    inputs:[],content:{version:1,title:'Historical JPEG',text:''}
  },{
    type:'place', instanceId, objectId, fixedRevisionId:old, geometry:{x:20,y:30,width:100,height:80,order:0}
  },{
    type:'create', kind:'deliverable', objectId:randomUUID(), revisionId:randomUUID(),
    assets:[{assetId:html.id,role:'entry'},{assetId:css.id,role:'attachment:style.css'}],
    inputs:[],content:{version:1,title:'HTML',text:''}
  }]});
  workspace.execute({type:'batch',actions:[{
    type:'edit', objectId, revisionId:head, expectedRowVersion:workspace.object(objectId).rowVersion,
    assets:[{assetId:edited.id,role:'entry'},{assetId:frozen.id,role:'edit-root'}],
    inputs:[{revisionId:old,purpose:'history',intent:'derived_from'}],content:{version:1,title:'Edited PNG',text:''}
  }]});
  await writeFile(join(path, imported.path), await sharp(jpeg).flop().resize(25).jpeg().toBuffer());
  await assets.scan(id);
  const trashed = await assets.request({ type:'trashFiles', projectId:id, targets:[{kind:'file',
    id:String(active().db.prepare("SELECT id FROM project_files WHERE path='to restore.txt'").get()?.id)}] });
  if (!trashed.ok) throw new Error(trashed.error);
  const trashId = trashed.value.trash![0].id;
  for (const [file, content] of [
    ['.morpho/skills/design/SKILL.md','---\nname: design\ndescription: Fixture\n---\nDesign'],
    ['.morpho/skills/design/references/palette.md','palette'],
    ['.morpho/cache/index.txt','global-canary'],
    ['.morpho/tmp/input','global-canary'],
    ['Nested/.morpho/project.sqlite','global-canary']
  ]) {
    await mkdir(join(path, file, '..'), { recursive:true });
    await writeFile(join(path, file), content);
  }
  await mkdir(appData());
  await writeFile(join(appData(),'credentials.json'),'global-canary');
  const db = active().db, sessionId = createSession(db,id), runId = randomUUID();
  db.prepare("INSERT INTO runs(id,sessionId,started,status) VALUES(?,?,1,'completed')").run(runId,sessionId);
  const privateMessage = 'transcript-canary: a first user message that names the session';
  const privateTitle = privateMessage.slice(0,40);
  append(db,sessionId,runId,{message:{role:'user',content:privateMessage,timestamp:1}});
  const seq = append(db,sessionId,runId,{message:{role:'user',content:'Intentionally kept memory source',timestamp:2}});
  db.prepare('INSERT INTO compaction_checkpoints VALUES(?,?,?,?)').run(sessionId,seq,'compaction-canary',randomUUID());
  db.prepare('UPDATE sessions SET draft=?,name=?,named=1 WHERE id=?').run(JSON.stringify({text:'draft-canary',refs:[]}),privateTitle,sessionId);
  const memory = new MemoryService(projects);
  const memoryChange=memory.request({type:'recordExplicit',projectId:id,expectedVersion:0,sessionId,runId,seq,content:'A preserved memory'});
  if(!memoryChange.ok)throw new Error(memoryChange.error.message);
  const memoryRevisionId=memoryChange.value.state!.revisionId!;
  const viewState={...initialEvolution,mode:'detail' as const,selection:[old],viewport:{x:120,y:140,zoom:.64},time:123,memoryId:memoryRevisionId};
  await project({type:'saveEvolutionView',projectId:id,viewState});
  expect(db.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal');
  const chatOmitted = completed(await exportTo('Without chat.zip',false));
  const unpacked = join(root,'redacted'); await mkdir(unpacked);
  await readBackupArchive(chatOmitted.path,unpacked);
  const redactedPath = join(unpacked,databasePath);
  expect((await readFile(redactedPath)).includes(privateTitle)).toBe(false);
  const redacted = new DatabaseSync(redactedPath,{readOnly:true});
  try {
    expect(redacted.prepare('SELECT id,name,deleted FROM sessions WHERE id=?').get(sessionId)).toEqual({
      id:sessionId,name:'已归档会话',deleted:1
    });
    expect(redacted.prepare('SELECT source_session_id,source_run_id,source_excerpt FROM memory_revisions').get())
      .toEqual({source_session_id:sessionId,source_run_id:runId,source_excerpt:'Intentionally kept memory source'});
  } finally { redacted.close(); }
  const full = completed(await exportTo('Studio.zip'));
  const manifest = await readBackupArchive(full.path);
  expect(manifest).toMatchObject({ projectId:id, schema:18, includesChat:true });
  expect(manifest.directories).toContain('User materials/Empty');
  expect(manifest.files.map(file=>file.path)).toEqual(expect.arrayContaining([databasePath,
    'User materials/brief.md', imported.path, frozen.path, edited.path, html.path, css.path, '.morpho/trash/'+trashId,
    '.morpho/skills/design/references/palette.md']));
  expect(manifest.files.map(file=>file.path).join()).not.toMatch(/cache|tmp|Nested|credentials/);
  const moved = completed(await backups.request({type:'restore',source:full.path,parent:root,name:'Restored',appData:appData()})).project!;
  const duplicate = completed(await backups.request({type:'copy',projectId:id,parent:root,name:'Copy',includesChat:false,appData:appData()})).project!;
  expect(new Set([id,moved.id,duplicate.id]).size).toBe(3);
  expect((await project({type:'list'})).opened).toHaveLength(3);
  expect(projects.context(moved.id).workspace.revision(head).inputs[0].revisionId).toBe(old);
  expect((await assets.source(moved.id,{kind:'asset',id:imported.id})).path).toBe(join(moved.path,frozen.path));
  expect(await readFile(join(duplicate.path,edited.path))).toEqual(png);
  expect(await readFile(join(moved.path,'.morpho/skills/design/references/palette.md'),'utf8')).toBe('palette');
  expect(entries(projects.context(moved.id).db,sessionId)[0].message.content).toBe(privateMessage);
  expect(projects.context(moved.id).db.prepare('SELECT name FROM sessions WHERE id=?').get(sessionId)?.name).toBe(privateTitle);
  expect(entries(projects.context(duplicate.id).db,sessionId)).toEqual([]);
  expect(projects.context(duplicate.id).db.prepare('SELECT name FROM sessions WHERE id=?').get(sessionId)?.name).toBe('已归档会话');
  expect(projects.context(duplicate.id).db.prepare('SELECT content,project_id FROM memory_revisions').get()).toMatchObject({
    content:'A preserved memory', project_id:duplicate.id });
  for(const copy of [moved,duplicate]){
    const evolution=await project({type:'evolution',projectId:copy.id});
    expect(evolution.evolutionView).toEqual(viewState);
    expect(evolution.evolution?.edges).toContainEqual({revisionId:old,targetId:head,intent:'derived_from',purpose:'history'});
    expect(memory.request({type:'revision',projectId:copy.id,revisionId:memoryRevisionId})).toMatchObject({
      ok:true,value:{revision:{content:'A preserved memory',sourceAvailable:copy.id===moved.id}}
    });
  }
  const restoredTrash = await assets.request({type:'restoreTrash',projectId:duplicate.id,id:trashId});
  expect(restoredTrash).toMatchObject({ok:true});
  expect(await readFile(join(duplicate.path,'to restore.txt'),'utf8')).toBe('Recoverable');
  expect(await readFile(join(path,'.morpho/trash',trashId),'utf8')).toBe('Recoverable');
  await writeFile(join(duplicate.path,'User materials','brief.md'),'Changed copy');
  expect(await readFile(join(path,'User materials','brief.md'),'utf8')).toBe('Original brief');
  check(projects.context(moved.id).db); check(projects.context(duplicate.id).db);
  expect(createSession(projects.context(duplicate.id).db,duplicate.id)).not.toBe(sessionId);
  expect(entries(db,sessionId)[0].message.content).toBe(privateMessage);
  expect(db.prepare('SELECT name FROM sessions WHERE id=?').get(sessionId)?.name).toBe(privateTitle);
});

it('freezes a fixed evolution placement by hash before a mutable source changes and round trips backup', async () => {
  const {id,path}=source, p=active(), {workspace,db}=p;
  const image=join(root,'Original.png'), other=join(root,'Other.png');
  const png=async (background:string)=>sharp({create:{width:16,height:12,channels:3,background}}).png().toBuffer();
  const original=await png('red'), edited=await png('blue');
  await writeFile(image,original);
  await writeFile(other,await png('green'));
  const bound=await assets.publish(id,image,'Original.png','sources');
  const missing=await assets.publish(id,other,'Other.png','sources');
  const makeContent=(file:typeof bound)=>({
    type:'create' as const, kind:'image' as const, objectId:randomUUID(), revisionId:randomUUID(),
    content:{version:1 as const,title:'Original',text:''},assets:[{assetId:file.asset.id,role:'original'}],
    files:[{fileId:file.file!.id,role:'source'}],inputs:[]
  });
  const sourceContent=makeContent(bound), lostContent=makeContent(missing);
  workspace.execute({type:'batch',actions:[sourceContent,lostContent]});
  for (const content of [sourceContent,lostContent]) workspace.execute({type:'batch',actions:[{
    type:'editText',objectId:content.objectId,revisionId:randomUUID(),expectedRowVersion:1,title:'Renamed'
  }]});
  const placement=(content:typeof sourceContent)=>({
    type:'placeEvolution' as const, projectId:id,instanceId:randomUUID(),objectId:content.objectId,revisionId:content.revisionId,
    historical:true,geometry:{x:20,y:30,width:100,height:80,order:0}
  });
  const fixed=placement(sourceContent);
  expect(db.prepare("SELECT count(*) AS count FROM assets WHERE ownership='snapshot'").get()?.count).toBe(0);
  await placeEvolution(p,assets,fixed);
  expect(workspace.canvas().nodes.find(n=>n.instanceId===fixed.instanceId)).toMatchObject({
    objectId:sourceContent.objectId,fixedRevisionId:sourceContent.revisionId,primaryAsset:{id:bound.asset.id}
  });
  await writeFile(join(path,bound.asset.path),edited);
  await writeFile(join(path,missing.asset.path),edited);
  const lost=placement(lostContent);
  await expect(placeEvolution(p,assets,lost)).rejects.toThrow('fixed version unavailable');
  expect(workspace.canvas().nodes.some(n=>n.instanceId===lost.instanceId)).toBe(false);
  const historicalSource=workspace.historicalRevision({objectId:fixed.objectId,revisionId:fixed.revisionId}).source!;
  expect(await readFile((await assets.source(id,historicalSource)).path)).toEqual(original);
  expect(await readFile((await assets.source(id,{kind:'file',id:bound.file!.id})).path)).toEqual(edited);

  const repeat=placement(sourceContent);
  await placeEvolution(p,assets,repeat);
  expect(workspace.canvas().nodes.find(n=>n.instanceId===repeat.instanceId)?.fixedRevisionId).toBe(fixed.revisionId);
  const snapshots=db.prepare("SELECT path,sha256 FROM assets WHERE ownership='snapshot'").all();
  expect(snapshots).toEqual([{path:expect.stringMatching(/^\.morpho\/snapshots\//),sha256:bound.asset.sha256}]);

  await assets.scan(id);
  const backup=completed(await exportTo('Fixed history.zip'));
  const restored=completed(await backups.request({type:'restore',source:backup.path,parent:root,name:'Restored history',appData:appData()})).project!;
  expect(projects.context(restored.id).workspace.canvas().nodes.find(n=>n.instanceId===fixed.instanceId)?.fixedRevisionId).toBe(fixed.revisionId);
  expect(await readFile((await assets.source(restored.id,historicalSource)).path)).toEqual(original);
});

it('P22-01/02 preserves real PDF excerpt identity and readable source in a copy', async () => {
  const id = source.id;
  const path = join(root, 'Reference.pdf');
  const original = await pdfFixture(true);
  await writeFile(path, original);
  const pdf = (await assets.publish(id,path,'Reference.pdf','.morpho/snapshots')).asset;
  const material = {kind:'asset',id:pdf.id} as const;
  const selection = {kind:'text',from:{unit:2,offset:0},to:{unit:2,offset:8}} as const;
  const excerpt = await assets.request({type:'createExcerpt',projectId:id,source:material,version:pdf.sha256,selection,identity:{},anchor:{x:20,y:25}});
  if (!excerpt.ok) throw Error(excerpt.error);
  const copied=completed(await backups.request({type:'copy',projectId:id,includesChat:true,parent:root,name:'PDF copy',appData:appData()})).project!;
  const sourceExcerpt=active().workspace.canvas().nodes.find(node=>node.excerpt)?.excerpt;
  expect(sourceExcerpt).toMatchObject({assetId:pdf.id,selection});
  expect(projects.context(copied.id).workspace.canvas().nodes.find(node=>node.excerpt)?.excerpt).toEqual(sourceExcerpt);
  expect(await readFile((await assets.source(copied.id,material)).path)).toEqual(original);
});

it('P22-03 removes transcript content from a closed project ZIP and preserves its registration', async () => {
  const id = source.id, db = active().db, sessionId = createSession(db,id), runId = randomUUID();
  const draftFile = join(root,'draft.png');
  await sharp({create:{width:12,height:12,channels:3,background:'purple'}}).png().toFile(draftFile);
  const draftAsset=(await assets.publish(id,draftFile,'Draft.png','.morpho/snapshots')).asset;
  const draftId=randomUUID(), objectId=randomUUID(), revisionId=randomUUID();
  active().workspace.execute({type:'batch',actions:[{type:'create',kind:'image',objectId,revisionId,assets:[],inputs:[],
    content:{version:1,title:'Draft-only result',text:''}}]});
  db.prepare('INSERT INTO image_draft_materials VALUES(?,?,?,?)').run(draftId,draftAsset.id,objectId,revisionId);
  db.prepare("INSERT INTO runs(id,sessionId,started,status) VALUES(?,?,1,'completed')").run(runId,sessionId);
  const seq = append(db,sessionId,runId,{message:{role:'user',content:'transcript-canary',timestamp:1}});
  db.prepare('INSERT INTO compaction_checkpoints VALUES(?,?,?,?)').run(sessionId,seq,'compaction-canary',randomUUID());
  db.prepare('UPDATE sessions SET draft=? WHERE id=?').run(JSON.stringify({text:'draft-canary',refs:[]}),sessionId);
  await project({type:'close',projectId:id});
  const before=(await project({type:'list'})).catalog!.find(p=>p.id===id)?.lastOpened;
  const closed = completed(await exportTo('No chat.zip',false));
  expect((await project({type:'list'})).catalog!.find(p=>p.id===id)?.lastOpened).toBe(before);
  expect((await project({type:'list'})).opened?.some(p=>p.id===id)).toBe(false);
  const unpacked=join(root,'unpacked'); await mkdir(unpacked);
  expect((await readBackupArchive(closed.path,unpacked)).files.some(file=>file.path===draftAsset.path)).toBe(false);
  const snapshot=await readFile(join(unpacked,databasePath));
  for (const marker of ['transcript-canary','compaction-canary','draft-canary','global-canary'])
    expect(snapshot.includes(marker)).toBe(false);
  const copy=new DatabaseSync(join(unpacked,databasePath),{readOnly:true});
  try { check(copy); } finally { copy.close(); }
});

it('P22-05 rejects broken archives and unsafe or changing project bytes without publishing', async () => {
  const valid=completed(await exportTo('Studio.zip'));
  const expand=join(root,'expand'); await mkdir(expand);
  const manifest=await readBackupArchive(valid.path,expand);
  const bad=(name:string) => backups.request({type:'restore',source:join(root,name),parent:root,name:'Unpublished',appData:appData()});
  const zip = async (name: string, patch: Partial<BackupManifest> = {}, extra: string[] = []) => {
    const disk = join(expand,manifestPath);
    await rm(disk,{force:true}); await writeText(disk,JSON.stringify({...manifest,...patch}));
    await writeZip(expand,[manifestPath,...manifest.files.map(x=>x.path),...extra],join(root,name),manifest.directories,backupPath);
  };
  await zip('foreign.zip',{projectId:randomUUID()});
  expect(await bad('foreign.zip')).toMatchObject({ status:'failed',message:expect.stringContaining('身份') });
  await zip('hash.zip',{files:manifest.files.map(p=>({...p,sha256:'0'.repeat(64)}))});
  expect(await bad('hash.zip')).toMatchObject({ status:'failed',message:expect.stringContaining('SHA-256') });
  await zip('large.zip',{files:manifest.files.map(p=>({...p,bytes:32*1024**3+1}))});
  expect(await bad('large.zip')).toMatchObject({status:'failed'});
  await zip('schema.zip',{schema:100});
  expect(await bad('schema.zip')).toMatchObject({ status:'failed' });
  const archive=await readFile(valid.path);
  const linkZip = new ZipFile();
  linkZip.addBuffer(Buffer.from('target'), 'link.txt', { mode:0o120777 });
  linkZip.end();
  await pipeline(linkZip.outputStream,createWriteStream(join(root,'link.zip')));
  expect(await bad('link.zip')).toMatchObject({status:'failed',message:expect.stringContaining('条目类型')});
  const plain=new ZipFile();
  plain.addBuffer(Buffer.from('ordinary'),'safe.txt');
  plain.end();
  await pipeline(plain.outputStream,createWriteStream(join(root,'share.zip')));
  expect(await bad('share.zip')).toMatchObject({status:'failed',message:expect.stringContaining('清单')});
  const zipName=(await readFile(join(root,'share.zip'))).toString('latin1');
  for (const [name,path] of [['outside.zip','../x.txt'],['device.zip','CON .txt']]) {
    await writeFile(join(root,name),Buffer.from(zipName.replaceAll('safe.txt',path),'latin1'));
    expect(await bad(name)).toMatchObject({status:'failed',message:expect.stringMatching(/invalid relative|保留名称/i)});
  }
  await writeFile(join(root,'truncated.zip'),archive.subarray(0,archive.length-14));
  expect(await bad('truncated.zip')).toMatchObject({ status:'failed' });
  await link(join(source.path,databasePath),join(source.path,'alias.sqlite'));
  expect(await exportTo('unsafe.zip')).toMatchObject({ status:'failed' });
  await unlink(join(source.path,'alias.sqlite'));
  const note=join(source.path,'changed.md');
  await writeFile(note,'first');
  const stable=copy.stableCopy;
  const spy=vi.spyOn(copy,'stableCopy').mockImplementationOnce(async (...args) => {
    const result=await stable(...args);
    await writeFile(note,'different bytes');
    return result;
  });
  expect(await exportTo('unsafe.zip')).toMatchObject({ status:'failed', message:expect.stringContaining('变化') });
  spy.mockRestore();
  expect(await exportTo('unsafe.zip')).toMatchObject({ status:'complete' });
  expect((await readdir(root)).filter(path=>path==='Unpublished'||path.startsWith('.morpho-backup-'))).toEqual([]);
  expect(await exportTo('Studio.zip')).toMatchObject({ status:'failed' });
  expect(createHash('sha256').update(await readFile(valid.path)).digest()).toEqual(createHash('sha256').update(archive).digest());
  const fixed=await assets.publish(source.id,note,'fixed.md','.morpho/snapshots');
  await unlink(join(source.path,fixed.asset.path));
  expect(await exportTo('fixed.zip')).toMatchObject({status:'failed',message:expect.stringContaining('固定资产')});
});

it('P22-06 keeps committed files and flags unavailable bytes in save rescue', async () => {
  await writeFile(join(source.path,'Keep.md'),'committed');
  await writeFile(join(source.path,'Lost.md'),'gone');
  await assets.scan(source.id);
  await unlink(join(source.path,'Lost.md'));
  projects.recordAssetFailure(source.id,'.morpho/internal/missing.png','unregistered path');
  const value=await project({type:'rescue',projectId:source.id,directory:root,uncommitted:{draft:{version:1,title:'Unsaved',text:'text'},commands:[]}});
  expect(await readFile(join(value.exportPath!,'files','Keep.md'),'utf8')).toBe('committed');
  const missing=JSON.parse(await readFile(join(value.exportPath!,'report.json'),'utf8')).missing;
  expect(missing).toEqual(expect.arrayContaining([expect.stringContaining('Lost.md'),expect.stringContaining('missing.png')]));
  expect(active().info.saveError).toBe('unregistered path');
  expect(await exportTo('no.zip')).toMatchObject({status:'failed',message:expect.stringContaining('未保存')});
});
