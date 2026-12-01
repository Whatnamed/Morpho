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
 expect(await projects.request({type:'open',path:old})).toMatchObject({ok:true,value:{project:{id:project,schemaVersion:2}}});
 const state=await projects.request({type:'workspace',projectId:project});expect(state).toMatchObject({ok:true,value:{workspace:{objects:[{id:object}],revisions:[{id:revision,assets:[{assetId:asset}]}],instances:[{id:instance,fixedRevisionId:revision}],assets:[{id:asset}]}}});
 expect(projects.context(project).db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});
