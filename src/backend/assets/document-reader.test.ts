import { afterEach,beforeEach,expect,it } from 'vitest';
import { mkdtemp,mkdir,readFile,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { applicationId, initialSchema, projectMigrations } from '../storage/database';
import { ProjectService } from '../projects/service';
import { AssetService } from './service';
import { documentMime } from '../../shared/documents';
import { officeZip, wordParts, slideParts } from '../../../tests/office-fixtures';
import { pdfFixture } from '../../../tests/material-fixtures';
import type { AssetRequest, Source } from '../../shared/assets';

let root:string,projects:ProjectService,assets:AssetService,projectId:string,path:string;
beforeEach(async()=>{
  root=await mkdtemp(join(tmpdir(),'morpho-p13-'));
  projects=new ProjectService(join(root,'catalog'));assets=new AssetService(projects);
  const result=await projects.request({type:'create',parent:root,name:'Documents'});
  if(!result.ok)throw new Error(result.error.message);
  ({id:projectId,path}=result.value.project!);
});
afterEach(async()=>{await assets.releaseProject(projectId);await projects.shutdown();await rm(root,{recursive:true,force:true,maxRetries:5});});

async function asset(input:AssetRequest) {
  const result=await assets.request(input);
  if(!result.ok)throw new Error(result.error);
  return result.value;
}
async function file(name:string,content:Buffer|string) {
  await writeFile(join(path,name),content);
  const files=await assets.scan(projectId);
  return {kind:'file',id:files.find(file=>file.name===name)!.id} as const;
}
const describe=(source:Source)=>asset({type:'document',projectId,source}).then(r=>r.document!);
const read=(source:Source,start=1,count=20,offset?:number,limit?:number)=>asset({type:'read',projectId,source,start,count,offset,limit});

it('P13-04 finds fixed-document excerpts after a title revision and keeps independent documents apart',async()=>{
  const fileSource=await file('same.md','# Excerpt from the same bytes');
  const fixed=(await asset({type:'persist',projectId,source:fileSource,reason:'history'})).asset!;
  const source={kind:'asset',id:fixed.id} as const;
  const workspace=projects.context(projectId).workspace;
  const first={objectId:randomUUID(),revisionId:randomUUID()}, second={objectId:randomUUID(),revisionId:randomUUID()};
  workspace.execute({type:'batch',actions:[first,second].map((identity,i)=>({
    ...identity,type:'create',kind:'document',content:{version:1,title:`Document ${i+1}`,text:''},
    assets:[{assetId:fixed.id,role:'original'}],inputs:[]
  }))});
  const selection={kind:'text',from:{unit:1,offset:2},to:{unit:1,offset:9}} as const;
  for (const {revisionId} of [first,second]) await asset({type:'createExcerpt',projectId,source,identity:{revisionId},
    version:fixed.sha256,selection,anchor:{x:240,y:180}});
  const newRevision=randomUUID();
  workspace.execute({type:'batch',actions:[{type:'editText',objectId:first.objectId,revisionId:newRevision,expectedRowVersion:1,title:'Renamed document'}]});
  for (const [revisionId,expected] of [[newRevision,first.revisionId],[second.revisionId,second.revisionId]]) {
    const listed=await asset({type:'excerpts',projectId,source,identity:{revisionId},version:fixed.sha256});
    expect(listed.excerpts?.map(entry=>entry.excerpt.revisionId)).toEqual([expected]);
  }
  const standalone=await asset({type:'excerpts',projectId,source,identity:{},version:fixed.sha256});
  expect(standalone.excerpts).toEqual([]);
  const otherFile=await file('independent.md','Different material');
  const other=(await asset({type:'persist',projectId,source:otherFile,reason:'history'})).asset!;
  const mismatch=await asset({type:'excerpts',projectId,source:{kind:'asset',id:other.id},identity:{revisionId:first.revisionId},version:other.sha256});
  expect(mismatch.excerpts).toEqual([]);
},30000);

it('P13-01 parses real Office types, stable paragraph and relationship order, with bounded resumable text',async()=>{
  const word=await file('word.docx',officeZip(wordParts()));
  const slides=await file('slides.pptx',officeZip(slideParts()));
  expect(await describe(word)).toMatchObject({mime:documentMime('docx'),total:3,outline:[{title:'Project heading',unit:1}]});
  expect((await read(word)).parts?.map(part=>part.text)).toEqual(['Project heading','Paragraph 中 & text','Cell in table']);
  expect((await read(slides)).parts).toMatchObject([{position:1,text:'First in relationship order'},
    {position:2,text:'',noText:true}]);
  const long='a'.repeat(64000)+'unique tail';
  const markdown=await file('long.md',`# first\n\n${long}\n\nlast paragraph`);
  const first=await read(markdown,2,2);
  expect(first).toMatchObject({start:2,end:2,next:{unit:2,offset:64000},parts:[{position:2,length:long.length}]});
  const next=await read(markdown,first.next!.unit,2,first.next!.offset);
  expect(next.parts?.map(part=>part.text)).toEqual(['unique tail','last paragraph']);
  expect(next.truncated).toBe(false);
  const source=await file('encoding.docx',officeZip(wordParts().map(([part,data])=>part==='word/document.xml'
    ? [part,Buffer.concat([Buffer.from([255,254]),Buffer.from('<?xml version="1.0" encoding="UTF-16"?>'+data,'utf16le')])]
    : [part,data])));
  expect((await read(source,2,1)).parts?.[0].text).toBe('Paragraph 中 & text');
},30000);

it('P13-01 rejects invalid package identity, unsafe XML, external slide, ambiguous paths and over-budget XML',async()=>{
  const word=wordParts(), invalid=officeZip([['unrelated.xml','<unrelated/>']]);
  const cases: Array<[string,Buffer]>=[
    ['unrelated.docx',invalid], ['wrong.docx',officeZip(slideParts())],
    ['doctype.docx',officeZip(word.map(([name,body])=>[name,name==='word/document.xml'?'<!DOCTYPE w:document>'+body:body]))],
    ['external.pptx',officeZip(slideParts(true))],
    ['duplicate.docx',officeZip([...word,['WORD/document.xml','other']])],
    ['path.docx',officeZip([...word,['../other.xml','<other/>']])],
    ['large.docx',officeZip(wordParts(' '.repeat(8*1024*1024)))],
    ['broken.pptx',officeZip(slideParts()).subarray(0,-32)]
  ];
  for(const [name,bytes] of cases) {
    const source=await file(name,bytes);
    const result=await assets.request({type:'document',projectId,source});
    expect(result,name).toMatchObject({ok:false,error:expect.any(String)});
  }
},30000);

it('P13-01 imports, adopts and reads Office contents and their history without mixing current-file bytes',async()=>{
  const staged=join(root,'source.docx');
  await writeFile(staged,officeZip(wordParts()));
  const imported=await asset({type:'import',projectId,path:staged}), file=imported.file!, original=imported.asset!;
  expect(original.mime).toBe(documentMime('docx'));
  const source={kind:'file',id:file.id} as const, objectId=randomUUID(), revisionId=randomUUID();
  const project=projects.context(projectId);
  project.workspace.execute({type:'batch',actions:[{
    type:'create',objectId,revisionId,kind:'document',content:{version:1,title:file.name,text:''},
    assets:[{assetId:original.id,role:'original'}],files:[{fileId:file.id,role:'source'}],inputs:[]
  }]});
  await asset({type:'persist',projectId,source,reason:'history'});
  const disk=join(path,file.path);
  await writeFile(disk,officeZip(wordParts('<w:p><w:r><w:t>Adopted Office text</w:t></w:r></w:p>')));
  await assets.scan(projectId);
  const version=(await asset({type:'fileVersion',projectId,fileId:file.id})).fileVersion!;
  expect(version.bindings).toMatchObject([{canAdopt:true,historyAssetId:original.id,historyRevisionId:revisionId}]);
  await asset({type:'adopt',projectId,fileId:file.id,sha256:version.current!.sha256,objectId,expectedRowVersion:1});
  const adopted=project.workspace.revision(project.workspace.object(objectId).headRevisionId);
  const used=project.workspace.revisionMediaSource(adopted,false)!;
  expect(used.kind).toBe('asset');
  await writeFile(disk,officeZip(wordParts('<w:p><w:r><w:t>Live Office text</w:t></w:r></w:p>')));
  expect((await read(source,2,1)).parts![0].text).toBe('Live Office text');
  expect((await read(used,2,1)).parts![0].text).toBe('Adopted Office text');
  expect((await read({kind:'asset',id:version.bindings[0].historyAssetId!},2,1)).parts![0].text).toBe('Paragraph 中 & text');
},30000);

it('P13-03 keeps source coordinates, actual rotated pixels, fixed bytes and undo in the same workspace',async()=>{
  const source=await file('drawing.pdf',await pdfFixture(true)), info=await describe(source);
  expect(info.outline).toEqual([{title:'Actual rotated page',unit:2,depth:0}]);
  const result=await asset({type:'read',projectId,source,start:2,count:2,layout:true});
  expect(result.parts).toMatchObject([{position:2,page:{width:240,height:400,rotation:90,runs:[{text:'Second distinct page'}]}},
    {position:3,noText:true}]);
  const region={page:2,x:.05,y:.025,width:.25,height:.125};
  const image=await asset({type:'crop',projectId,source,version:info.version,region});
  const raster=await sharp(Buffer.from(image.imageData!,'base64')).raw().toBuffer({resolveWithObject:true});
  expect(raster.info).toMatchObject({width:240,height:200});
  expect([...raster.data.subarray(0,3)]).toEqual([0,191,0]);
  const frozen=(await asset({type:'freeze',projectId,source,version:info.version})).source!;
  await writeFile(join(path,'drawing.pdf'),await pdfFixture());
  const selection={kind:'region',region} as const;
  const request={type:'createExcerpt',projectId,source,version:info.version,selection,identity:{},anchor:{x:400,y:280}} as const;
  expect(await assets.request(request)).toMatchObject({ok:false});
  await asset({...request,source:frozen});
  const project=projects.context(projectId), canvas=project.workspace.canvas(), original=canvas.nodes[0];
  expect(original.excerpt).toMatchObject({version:info.version,fileId:source.id,selection});
  expect(original.excerpt?.revisionId).toBeUndefined();
  project.workspace.execute({type:'undo'});
  expect(project.workspace.canvas().nodes).toHaveLength(0);
  project.workspace.execute({type:'redo'});
  const copyId=randomUUID();
  project.workspace.execute({type:'batch',actions:[{type:'copy',objectId:copyId,revisionId:randomUUID(),sourceRevisionId:original.revisionId}]});
  const copy=project.workspace.object(copyId);
  project.workspace.execute({type:'batch',actions:[{type:'editText',objectId:copyId,revisionId:randomUUID(),expectedRowVersion:copy.rowVersion,title:'Edited title'}]});
  await rm(join(path,'drawing.pdf'));
  await assets.releaseProject(projectId);
  await projects.request({type:'close',projectId});
  expect(await projects.request({type:'open',path})).toMatchObject({ok:true});
  const reopened=projects.context(projectId);
  const excerpt=reopened.workspace.revision(reopened.workspace.object(copyId).headRevisionId).excerpt!;
  expect(excerpt).toEqual(original.excerpt);
  expect((await describe({kind:'asset',id:excerpt.assetId})).version).toBe(info.version);
  expect((await asset({type:'excerpts',projectId,source:{kind:'asset',id:excerpt.assetId},version:info.version,identity:{fileId:source.id}})).excerpts)
    .toMatchObject([{placement:'visible'},{title:'Edited title',placement:'unplaced'}]);
  expect(reopened.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
},30000);

it.each([9,10])('P13-04 / P14-01 migrate populated Schema %i without changing project facts',async schema=>{
  const legacy=join(root,`schema${schema}`), database=join(legacy,'.morpho/project.sqlite');
  await mkdir(join(legacy,'.morpho'),{recursive:true});
  const db=new DatabaseSync(database), id=randomUUID(), a=randomUUID(), f=randomUUID(), o=randomUUID(), r=randomUUID(), s=randomUUID(),
    run=randomUUID(), tr=randomUUID(), mem=randomUUID(), op=randomUUID();
  const tables=['assets','project_files','file_observations','resource_trash','resource_trash_files','objects','revisions','revision_files',
    'sessions','runs','session_entries','memory_revisions','memory_state','image_operations','image_slots','image_attempts','image_results',
    ...(schema===10?['revision_excerpts']:[])];
  function all(db:DatabaseSync){return tables.map(table=>db.prepare('SELECT * FROM '+table).all());}
  let before:ReturnType<typeof all>;
  try {
    db.exec('BEGIN;'+initialSchema+projectMigrations.filter(m=>m.version<=schema).map(m=>m.sql).join('\n'));
    db.exec(`PRAGMA application_id=${applicationId}; PRAGMA user_version=${schema}`);
    db.prepare('INSERT INTO project VALUES (?,?)').run(id,`Legacy${schema}`);
    db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run(a,'old.md','user_file','text/markdown',3,'f'.repeat(64));
    db.prepare('INSERT INTO project_files VALUES (?,?,?,?,?,?,?,?)').run(f,'old.md','old.md','md',3,100,'missing',a);
    db.prepare('INSERT INTO file_observations VALUES (?,?,1)').run(f,100);
    db.prepare('INSERT INTO resource_trash VALUES (?,?,?,?,?,0,?)').run(tr,'file','old.md','old.md',100,'[]');
    db.prepare('INSERT INTO resource_trash_files VALUES (?,?)').run(f,tr);
    db.prepare('INSERT INTO revisions VALUES (?,?,?)').run(r,o,'{"version":1,"title":"Old","text":""}');
    db.prepare('INSERT INTO revision_files VALUES (?,?,?)').run(r,f,'source');
    if(schema===10)db.prepare('INSERT INTO revision_excerpts VALUES (?,?,?,?,?,?)').run(r,a,f,null,'old.md','{"kind":"text","from":{"unit":1,"offset":0},"to":{"unit":1,"offset":3}}');
    db.prepare('INSERT INTO objects(id,kind,head_revision_id,row_version,active) VALUES (?,?,?,1,1)').run(o,'document',r);
    db.prepare('INSERT INTO sessions(id,projectId,name,selected,updated) VALUES (?,?,?,1,100)').run(s,id,'Prior session');
    db.prepare("INSERT INTO runs(id,sessionId,started,ended,status) VALUES (?,?,100,101,'completed')").run(run,s);
    db.prepare('INSERT INTO session_entries VALUES (?,?,?,?)').run(s,1,run,'{"message":{"role":"user","content":"Prior message","timestamp":100}}');
    db.prepare(`INSERT INTO memory_revisions(id,project_id,version,content,actor,source_kind,created_at)
      VALUES (?,?,1,'Prior memory','user','user_edit',100)`).run(mem,id);
    db.prepare('INSERT INTO memory_state VALUES (?,?,1,100)').run(id,mem);
    db.prepare("INSERT INTO image_operations(id,projectId,sessionId,runId,status,plan) VALUES (?,?,?,?,'cancelled','{}')").run(op,id,s,run);
    const slot=randomUUID(), attempt=randomUUID();
    db.prepare('INSERT INTO image_slots(id,operationId,position,cancelled) VALUES (?,?,0,1)').run(slot,op);
    db.prepare("INSERT INTO image_attempts(id,slotId,identity,remote,assetId,objectId,revisionId,instanceId) VALUES (?,?,?,'succeeded',?,?,?,?)")
      .run(attempt,slot,'fixture',a,o,r,randomUUID());
    db.prepare('INSERT INTO image_results VALUES (?,0,?,?,?)').run(attempt,a,o,r);
    db.exec('COMMIT');
    before=all(db);
  } finally {db.close();}
  expect(await projects.request({type:'open',path:legacy})).toMatchObject({ok:true,value:{project:{id,schemaVersion:18}}});
  const migrated=projects.context(id).db;
  const migratedFacts = all(migrated);
  const sessionRows = migratedFacts[tables.indexOf('sessions')];
  expect(sessionRows).toMatchObject([{ named: 1, deleted: 0 }]);
  for (const row of sessionRows) { delete row.named; delete row.deleted; }
  for (const row of migratedFacts[tables.indexOf('image_operations')]) {
    expect(row.archived).toBe(0);
    delete row.archived;
  }
  Object.assign(before[tables.indexOf('image_attempts')][0], { stem: null, finalDigest: null, finalFormat: null });
  expect(migratedFacts).toEqual(before);
  expect(migrated.prepare('PRAGMA quick_check').get()).toMatchObject({quick_check:'ok'});
  expect(migrated.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
},30000);

it('P13-03 rolls back failed excerpt registration and retains the published source for rescue',async()=>{
  const source=await file('loose.md','# Selected text from disk');
  const info=await describe(source), project=projects.context(projectId);
  project.db.exec("CREATE TRIGGER fail_excerpt BEFORE INSERT ON revision_excerpts BEGIN SELECT RAISE(FAIL,'fixture excerpt save failure'); END");
  const result=await assets.request({type:'createExcerpt',projectId,source,version:info.version,
    selection:{kind:'text',from:{unit:1,offset:2},to:{unit:1,offset:15}},identity:{},anchor:{x:10,y:10}});
  expect(result).toMatchObject({ok:false,saveFailed:true,error:expect.stringContaining('fixture excerpt save failure')});
  expect(project.workspace.canvas().nodes).toEqual([]);
  expect(project.db.prepare('SELECT * FROM assets').all()).toEqual([]);
  expect(project.info.saveError).toContain('fixture excerpt save failure');
  if(result.ok||!result.publishedPath)throw new Error('Published recovery path missing');
  expect(await readFile(join(path,result.publishedPath!),'utf8')).toBe('# Selected text from disk');
},30000);
