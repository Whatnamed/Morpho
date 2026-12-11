import {it,expect,beforeEach,afterEach} from 'vitest';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {ProjectService} from '../projects/service';
import {AssetService} from './service';
import {materialPath} from '../storage/project-paths';
import {applicationId} from '../storage/database';
let root:string,projects:ProjectService,assets:AssetService,id:string,path:string;
beforeEach(async()=>{root=await mkdtemp(join(tmpdir(),'morpho-assets-'));projects=new ProjectService(join(root,'catalog'));assets=new AssetService(projects);const result=await projects.request({type:'create',parent:root,name:'Project'});if(!result.ok)throw Error(result.error.message);id=result.value.project!.id;path=result.value.project!.path;});
afterEach(async()=>{await projects.shutdown();await rm(root,{recursive:true,force:true});});
it('publishes generated output once and reuses its stable asset without snapshot copies',async()=>{
 const input=join(root,'input.md');await writeFile(input,'# Actual output');
 const output=await assets.publish(id,input,'result.md','generated');
 expect(await readFile(join(path,output.asset.path),'utf8')).toBe('# Actual output');
 expect(await assets.request({type:'persist',projectId:id,source:{kind:'asset',id:output.asset.id},reason:'derived-source'})).toMatchObject({ok:true,value:{asset:{id:output.asset.id}}});
 expect(await assets.request({type:'freeze',projectId:id,source:{kind:'asset',id:output.asset.id}})).toMatchObject({ok:true,value:{source:{kind:'asset',id:output.asset.id}}});
 expect(projects.context(id).db.prepare('SELECT count(*) n FROM assets').get()!.n).toBe(1);
});
it('rejects Windows aliases, internal aliases and real junction escape',async()=>{
 for(const value of ['../secret.md','C:/Windows/win.ini','sources/../a','sources/a.','.morpho/project.sqlite','.morpho/tmp/input','Project.morpho']) expect(()=>materialPath(path,value)).toThrow();
 if(process.platform==='win32') {await symlink(join(path,'.morpho'),join(path,'alias'),'junction');expect(()=>materialPath(path,'alias/project.sqlite')).toThrow();await symlink(root,join(path,'outside'),'junction');expect(()=>materialPath(path,'outside/input.md')).toThrow();}
});
it('does not commit a late asset after close during asynchronous preparation',async()=>{
 const input=join(root,'input.md');await writeFile(input,'# Large\n'.repeat(1_000_000));
 const preparing=assets.request({type:'import',projectId:id,path:input});await projects.request({type:'close',projectId:id});expect(await preparing).toMatchObject({ok:false});
 const db=new DatabaseSync(join(path,'.morpho/project.sqlite'));try{expect(db.prepare('SELECT count(*) n FROM assets').get()!.n).toBe(0);}finally{db.close();}
});
it('reimports a missing historical name without overwriting its reference or the next file on disk', async () => {
  const input = join(root, 'input.md');
  await writeFile(input, '# Historical bytes');
  const before = await assets.publish(id, input, 'Ébauche.md', 'sources');
  const objectId = randomUUID(), revisionId = randomUUID();
  expect(await projects.request({ type: 'command', projectId: id, command: { type: 'batch', actions: [{
    type: 'create', kind: 'document', objectId, revisionId, content: { version: 1, title: 'Historical reference', text: '' },
    assets: [{ assetId: before.asset.id, role: 'original' }], inputs: []
  }] } })).toMatchObject({ ok: true });
  await rm(join(path, before.asset.path));
  const name = process.platform === 'win32' ? 'éBAUCHE.md' : 'Ébauche.md';
  const occupied = join(path, `sources/${name.slice(0, -3)} (1).md`);
  await writeFile(occupied, 'Unrelated file');
  await writeFile(input, '# New bytes');
  const after = await assets.publish(id, input, name, 'sources');
  expect(after.asset.id).not.toBe(before.asset.id);
  expect(after.asset.path).toBe(`sources/${name.slice(0, -3)} (2).md`);
  expect(await readFile(join(path, after.asset.path), 'utf8')).toBe('# New bytes');
  expect(await readFile(occupied, 'utf8')).toBe('Unrelated file');
  await expect(readFile(join(path, before.asset.path))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await projects.request({ type: 'revision', projectId: id, revisionId })).toMatchObject({
    ok: true, value: { revision: { assets: [{ assetId: before.asset.id }] } }
  });
  const project = projects.context(id);
  expect(project.db.prepare('SELECT path FROM assets WHERE id=?').get(before.asset.id)?.path).toBe(before.asset.path);
  expect(project.info.saveError).toBeNull();
});
it('rolls back metadata and assets together when SQLite COMMIT fails',async()=>{
 const input=join(root,'input.md');await writeFile(input,'# Actual bytes');const p=projects.context(id);
 p.db.exec("CREATE TABLE delayed (id TEXT REFERENCES assets(id) DEFERRABLE INITIALLY DEFERRED); CREATE TRIGGER fail_commit AFTER INSERT ON assets BEGIN INSERT INTO delayed VALUES ('missing'); END");
 expect(await assets.request({type:'import',projectId:id,path:input})).toMatchObject({ok:false});
 expect(p.db.prepare('SELECT count(*) n FROM assets').get()!.n).toBe(0);expect(p.db.prepare('SELECT count(*) n FROM asset_metadata').get()!.n).toBe(0);
 expect(await readFile(join(path,'sources/input.md'),'utf8')).toBe('# Actual bytes');
});
it('migrates the accepted PM-02 Schema 1 with identity, revisions, asset links and layout intact',async()=>{
 const old=join(root,'schema1');await mkdir(join(old,'.morpho'),{recursive:true});await writeFile(join(old,'Old.morpho'),JSON.stringify({format:'morpho-project',version:1}));
 const db=new DatabaseSync(join(old,'.morpho/project.sqlite')),project=randomUUID(),object=randomUUID(),revision=randomUUID(),asset=randomUUID(),instance=randomUUID();
 db.exec(await readFile('tests/fixtures/pm02-schema1.sql','utf8'));db.exec(`PRAGMA application_id=${applicationId};PRAGMA user_version=1`);
 db.prepare('INSERT INTO project VALUES (?,?)').run(project,'Old');db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run(asset,'sources/old.md','user_file','text/markdown',3,'0'.repeat(64));
 db.exec('BEGIN');db.prepare('INSERT INTO revisions VALUES (?,?,?)').run(revision,object,JSON.stringify({version:1,title:'Old card',text:'kept'}));db.prepare('INSERT INTO revision_assets VALUES (?,?,?)').run(revision,asset,'original');db.prepare('INSERT INTO objects VALUES (?,?,?,1,1)').run(object,'document',revision);db.prepare('INSERT INTO instances VALUES (?,?,?,?,1,0)').run(instance,object,revision,JSON.stringify({x:10,y:20,width:200,height:100,order:0}));db.exec('COMMIT');db.close();
 expect(await projects.request({type:'open',path:old})).toMatchObject({ok:true,value:{project:{id:project,schemaVersion:16}}});
 const state=await projects.request({type:'workspace',projectId:project});expect(state).toMatchObject({ok:true,value:{workspace:{objects:[{id:object}],revisions:[{id:revision,assets:[{assetId:asset}]}],instances:[{id:instance,fixedRevisionId:revision}],assets:[{id:asset}]}}});
 expect(projects.context(project).db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});
it('migrates accepted PM-03 Schema 2 to current schema keeping files, metadata, revisions and fixed placements intact',async()=>{
 const old=join(root,'schema2');await mkdir(join(old,'.morpho'),{recursive:true});await writeFile(join(old,'Schema2.morpho'),JSON.stringify({format:'morpho-project',version:1}));
 const db=new DatabaseSync(join(old,'.morpho/project.sqlite')),project=randomUUID(),object=randomUUID(),revision=randomUUID(),asset=randomUUID(),instance=randomUUID(),fileId=randomUUID();
 db.exec(await readFile('tests/fixtures/pm03-schema2.sql','utf8'));db.exec(`PRAGMA application_id=${applicationId};PRAGMA user_version=2`);
 db.prepare('INSERT INTO project VALUES (?,?)').run(project,'Schema2');
 db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run(asset,'sources/photo.jpg','user_file','image/jpeg',128,'1'.repeat(64));
 db.prepare('INSERT INTO asset_metadata VALUES (?,?,?,?)').run(asset,JSON.stringify({mime:'image/jpeg',width:1200,height:800}),100,100);
 db.prepare('INSERT INTO project_files VALUES (?,?,?,?,?,?,?,?)').run(fileId,'sources/photo.jpg','photo.jpg','jpg',128,100,'available',asset);
 db.exec('BEGIN');db.prepare('INSERT INTO revisions VALUES (?,?,?)').run(revision,object,JSON.stringify({version:1,title:'photo.jpg',text:''}));db.prepare('INSERT INTO revision_assets VALUES (?,?,?)').run(revision,asset,'original');db.prepare('INSERT INTO objects VALUES (?,?,?,1,1)').run(object,'image',revision);db.prepare('INSERT INTO instances VALUES (?,?,?,?,1,0)').run(instance,object,revision,JSON.stringify({x:10,y:20,width:320,height:213,order:0}));db.exec('COMMIT');db.close();
 expect(await projects.request({type:'open',path:old})).toMatchObject({ok:true,value:{project:{id:project,schemaVersion:16}}});
 const canvas=await projects.request({type:'canvas',projectId:project});
 expect(canvas).toMatchObject({ok:true,value:{canvas:{viewState:null,nodes:[{instanceId:instance,objectId:object,fixedRevisionId:revision,primaryAsset:{id:asset,width:1200,height:800},primaryFile:null}]}}});
 expect(projects.context(project).db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

it('commits a published file and its binding without scanning unrelated broken directories',async()=>{
 const input=join(root,'input.md');await writeFile(input,'# Real import');
 if(process.platform==='win32')await symlink(root,join(path,'escape'),'junction');
 const events: unknown[]=[];projects.subscribe(change=>{const db=new DatabaseSync(join(path,'.morpho/project.sqlite'));try{expect(db.prepare('SELECT assetId FROM project_files').get()!.assetId).toBe(change.assets[0]);events.push(change);}finally{db.close();}});
 const result=await assets.request({type:'import',projectId:id,path:input});expect(result).toMatchObject({ok:true,value:{file:{assetId:expect.any(String)}}});expect(events).toHaveLength(1);
 if(process.platform==='win32')expect(await assets.request({type:'scan',projectId:id})).toMatchObject({ok:false});
});
it('rolls back the asset, metadata and file binding when indexing fails and preserves rescue details',async()=>{
 const input=join(root,'input.md');await writeFile(input,'# Recoverable bytes');const p=projects.context(id),events:unknown[]=[];projects.subscribe(e=>events.push(e));
 p.db.exec("CREATE TRIGGER fail_index BEFORE INSERT ON project_files BEGIN SELECT RAISE(FAIL,'index fixture failure'); END");
 const result=await assets.request({type:'import',projectId:id,path:input});expect(result).toMatchObject({ok:false,saveFailed:true,publishedPath:'sources/input.md',error:expect.stringContaining('index fixture failure')});
 for(const table of ['assets','asset_metadata','project_files'])expect(p.db.prepare(`SELECT count(*) n FROM ${table}`).get()!.n).toBe(0);
 expect(events).toHaveLength(0);expect(await readFile(join(path,'sources/input.md'),'utf8')).toBe('# Recoverable bytes');
 p.db.exec('DROP TRIGGER fail_index');await assets.request({type:'scan',projectId:id});
 expect(p.info.saveError).toContain('sources/input.md');const rescue=await projects.request({type:'rescue',projectId:id,directory:root});if(!rescue.ok)throw Error(rescue.error.message);
 expect(JSON.parse(await readFile(join(rescue.value.exportPath!,'report.json'),'utf8')).saveFailures[0]).toContain('sources/input.md');
});
it('reuses generated files by file ID and reads changed files independently from their fixed asset',async()=>{
 const input=join(root,'input.md');await writeFile(input,'# First');const output=await assets.publish(id,input,'output.md','generated');const source={kind:'file' as const,id:output.file!.id};
 expect(await assets.request({type:'freeze',projectId:id,source})).toMatchObject({ok:true,value:{source:{kind:'asset',id:output.asset.id}}});
 expect(await assets.request({type:'persist',projectId:id,source,reason:'history'})).toMatchObject({ok:true,value:{asset:{id:output.asset.id}}});
 await writeFile(join(path,output.asset.path),'# Second');
 expect(await assets.request({type:'read',projectId:id,source,start:1,count:1})).toMatchObject({ok:true,value:{parts:[{text:'# Second'}]}});
 expect(await assets.request({type:'read',projectId:id,source:{kind:'asset',id:output.asset.id},start:1,count:1})).toMatchObject({ok:false});
 const frozen=await assets.request({type:'freeze',projectId:id,source});expect(frozen).toMatchObject({ok:true,value:{source:{kind:'frozen'}}});
 expect(projects.context(id).db.prepare('SELECT count(*) n FROM assets').get()!.n).toBe(1);
});
it('rejects actual copied bytes changed after fixed asset validation for freeze and persist',async()=>{
 const input=join(root,'input.md');await writeFile(input,'# Version one');const output=await assets.publish(id,input,'input.md','sources');
 const original = Reflect.get(assets,'source').bind(assets) as (projectId:string,source:import('../../shared/assets').Source)=>Promise<{path:string;name:string;asset?:import('../../shared/projects').Asset}>;
 Reflect.set(assets,'source',async(projectId:string,source:import('../../shared/assets').Source)=>{const value=await original(projectId,source);await writeFile(value.path,'# Wrong fixed version');return value;});
 for(const type of ['freeze','persist'] as const){await writeFile(join(path,output.asset.path),'# Version one');expect(await assets.request(type==='freeze'?{type,projectId:id,source:{kind:'asset',id:output.asset.id}}:{type,projectId:id,source:{kind:'asset',id:output.asset.id},reason:'history'})).toMatchObject({ok:false,error:expect.stringContaining('copied bytes do not match')});}
 expect(projects.context(id).db.prepare('SELECT count(*) n FROM assets').get()!.n).toBe(1);
 expect(projects.context(id).db.prepare('SELECT count(*) n FROM project_files').get()!.n).toBe(1);
});
it.runIf(process.platform==='win32')('hides relocated internal directories and real database aliases, including stale file IDs',async()=>{
 const visible=join(path,'visible.md');await writeFile(visible,'# Ordinary');const files=await assets.scan(id);const fileId=files[0].id;
 await projects.request({type:'close',projectId:id});
 const {rename}=await import('node:fs/promises');await rename(join(path,'.morpho'),join(path,'store'));await symlink(join(path,'store'),join(path,'.morpho'),'junction');
 await rename(join(path,'store/project.sqlite'),join(path,'database.sqlite'));await symlink(join(path,'database.sqlite'),join(path,'store/project.sqlite'),'file');
 expect(await projects.request({type:'open',path})).toMatchObject({ok:true});
 await rm(visible);await symlink(join(path,'database.sqlite'),visible,'file');await mkdir(join(path,'store/cache'),{recursive:true});await writeFile(join(path,'store/cache/private.txt'),'private');
 expect((await assets.scan(id)).filter(f=>f.status!=='missing')).toEqual([]);
 expect(await assets.request({type:'resolve',projectId:id,source:{kind:'file',id:fileId},variant:'original',page:1})).toMatchObject({ok:false});
 expect(()=>materialPath(path,'store/cache/private.txt')).toThrow();expect(()=>materialPath(path,'database.sqlite')).toThrow();
});
it.runIf(process.platform==='win32')('checks temporary paths again for frozen reads, release and closed-project cleanup',async()=>{
 const {rename}=await import('node:fs/promises');const input=join(root,'input.md');await writeFile(input,'# Frozen original');const output=await assets.publish(id,input,'input.md','sources');
 const result=await assets.request({type:'freeze',projectId:id,source:{kind:'file',id:output.file!.id}});if(!result.ok||!result.value.source)throw Error('Freeze failed');const source=result.value.source;
 const tmp=join(path,'.morpho/tmp'),kept=join(path,'.morpho/tmp-kept'),outside=join(root,'outside-temp');await mkdir(outside);await writeFile(join(outside,source.id),'outside protected');await rename(tmp,kept);await symlink(outside,tmp,'junction');
 expect(await assets.request({type:'read',projectId:id,source,start:1,count:1})).toMatchObject({ok:false});expect(await assets.request({type:'release',projectId:id,source})).toMatchObject({ok:false});
 await projects.request({type:'close',projectId:id});await assets.releaseProject(id);expect(await readFile(join(outside,source.id),'utf8')).toBe('outside protected');
 await rm(tmp);await rename(kept,tmp);await assets.releaseProject(id);expect(await readFile(join(tmp,source.id)).catch(()=>null)).toBeNull();
});
it('keeps canvas redo stack intact after pure asset publication or snapshot persist',async()=>{
 const objId=randomUUID(),rev1=randomUUID(),rev2=randomUUID(),instId=randomUUID();
 const geom={x:0,y:0,width:240,height:140,order:0};
 expect(await projects.request({type:'command',projectId:id,command:{type:'batch',actions:[
  {type:'create',objectId:objId,revisionId:rev1,kind:'topic',content:{version:1,title:'Card',text:'v1'},assets:[],inputs:[]},
  {type:'place',instanceId:instId,objectId:objId,geometry:geom}
 ]}})).toMatchObject({ok:true});
 expect(await projects.request({type:'command',projectId:id,command:{type:'batch',actions:[
  {type:'edit',objectId:objId,revisionId:rev2,expectedRowVersion:1,content:{version:1,title:'Card',text:'v2'},assets:[],inputs:[]}
 ]}})).toMatchObject({ok:true});
 expect(await projects.request({type:'command',projectId:id,command:{type:'undo'}})).toMatchObject({ok:true});
 const input=join(root,'pure-asset.md');await writeFile(input,'# Independent asset');
 const pub=await assets.publish(id,input,'pure-asset.md','sources');
 const snap=await assets.request({type:'persist',projectId:id,source:{kind:'file',id:pub.file!.id},reason:'history'});
 expect(snap).toMatchObject({ok:true});
 // Redo of the undone canvas edit must still work after pure asset/snapshot registrations.
 expect(await projects.request({type:'command',projectId:id,command:{type:'redo'}})).toMatchObject({ok:true});
 const ws=await projects.request({type:'workspace',projectId:id});
 if(!ws.ok)throw Error(ws.error.message);
 expect(ws.value.workspace!.objects.find(o=>o.id===objId)!.headRevisionId).toBe(rev2);
 expect(ws.value.workspace!.assets.some(a=>a.id===pub.asset.id)).toBe(true);
});
it('does not let an earlier overlapping scan mark a newly published file as missing',async()=>{
 const input=join(root,'concurrent.md');await writeFile(input,'# Published during scan');
 const originalWalk=Reflect.get(assets,'walkFiles').bind(assets) as (r:string,p:string[])=>Promise<{path:string;bytes:number;mtime:number}[]>;
 let published:Awaited<ReturnType<AssetService['publish']>>|undefined;
 Reflect.set(assets,'walkFiles',async(r:string,p:string[])=>{
  const found=await originalWalk(r,p);
  Reflect.set(assets,'walkFiles',originalWalk);
  // Deterministically publish a real file after walk completes and before scan reconciles project_files.
  published=await assets.publish(id,input,'concurrent.md','sources');
  return found;
 });
 const files=await assets.scan(id);
 expect(published?.file).toBeDefined();
 const entry=files.find(f=>f.path===published!.file!.path);
 expect(entry).toMatchObject({path:'sources/concurrent.md',status:'available',assetId:published!.asset.id});
 // A subsequent scan after deleting the file on disk still accurately marks it missing.
 await rm(join(path,published!.file!.path));
 const afterDelete=await assets.scan(id);
 expect(afterDelete.find(f=>f.path==='sources/concurrent.md')?.status).toBe('missing');
});
it.runIf(process.platform==='win32')('protects thumbnail cache resolution against internal file symlinks and directory junctions while preserving valid caches',async()=>{
 const sharp=(await import('sharp')).default;
 const png=await sharp({create:{width:120,height:80,channels:3,background:'#265442'}}).png().toBuffer();
 const input=join(root,'thumb-src.png');await writeFile(input,png);
 const published=await assets.publish(id,input,'thumb-src.png','sources');
 const source={kind:'asset' as const,id:published.asset.id};
 const first=await assets.request({type:'resolve',projectId:id,source,variant:'thumb',page:1});
 expect(first).toMatchObject({ok:true});
 if(!first.ok||!first.value.path)throw Error('Expected thumb path');
 const cacheFile=first.value.path;
 // Replace cache file with a Windows file symlink to project.sqlite -> must be rejected.
 await rm(cacheFile);
 await symlink(join(path,'.morpho/project.sqlite'),cacheFile,'file');
 expect(await assets.request({type:'resolve',projectId:id,source,variant:'thumb',page:1})).toMatchObject({ok:false});
 await rm(cacheFile);
 // Redirect .morpho/cache via junction to .morpho root -> must be rejected.
 await rm(join(path,'.morpho/cache'),{recursive:true,force:true});
 await symlink(join(path,'.morpho'),join(path,'.morpho/cache'),'junction');
 expect(await assets.request({type:'resolve',projectId:id,source,variant:'thumb',page:1})).toMatchObject({ok:false});
 // Redirect .morpho/cache via junction to sources -> must be rejected.
 await rm(join(path,'.morpho/cache'));
 await symlink(join(path,'sources'),join(path,'.morpho/cache'),'junction');
 expect(await assets.request({type:'resolve',projectId:id,source,variant:'thumb',page:1})).toMatchObject({ok:false});
 // Remove malicious junction -> normal cache rebuild works again.
 await rm(join(path,'.morpho/cache'));
 const rebuilt=await assets.request({type:'resolve',projectId:id,source,variant:'thumb',page:1});
 expect(rebuilt).toMatchObject({ok:true});
});
