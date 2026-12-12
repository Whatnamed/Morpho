import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { DesignClassification, MatrixCommand, ProjectRequest } from '../../shared/projects';
import { matrixCoverKey, matrixKey, matrixMembership } from '../../shared/matrix';
import { ProjectService } from '../projects/service';

it('GR-01 invalidates whole history chains only after axis commit, including retired values in redo',async()=>{
  const root=await mkdtemp(join(tmpdir(),'morpho-axis-')), projects=new ProjectService(join(root,'catalog'));
  try {
    const created=await projects.request({type:'create',parent:root,name:'Studio'});
    if (!created.ok) throw new Error(created.error.message);
    const projectId=created.value.project!.id, {workspace:ws,db}=projects.context(projectId);
    const seed=(kind:'image'|'topic')=>{
      const ids={objectId:randomUUID(),revisionId:randomUUID()};
      ws.execute({type:'batch',actions:[{type:'create',kind,...ids,assets:[],inputs:[],content:{version:1,title:kind,text:''}}]});
      return ids;
    };
    const a=seed('image'), b=seed('image'), independent=seed('topic');
    const axis=(command:MatrixCommand)=>projects.request({type:'matrixCommand',projectId,command});
    const added=await axis({type:'add',axis:'route',name:'Old'});
    if (!added.ok) throw new Error(added.error.message);
    const {route,role}=added.value.matrix!.config.axes, id=route[0].id;
    const place=()=>axis({type:'place',dimension:'role',cell:{routeId:id,columnId:role[0].id},
      images:[a,b].map(({objectId})=>({objectId,rowVersion:ws.object(objectId).rowVersion}))});
    expect((await place()).ok).toBe(true);
    const rename={type:'rename',axis:'route',id,name:'New'} as const;
    expect((await axis({...rename,name:'Old'})).ok).toBe(true);
    expect(ws.object(a.objectId).rowVersion).toBe(2);
    db.exec("CREATE TRIGGER reject_axis BEFORE INSERT ON view_settings WHEN NEW.key='matrix' BEGIN SELECT RAISE(FAIL,'axis'); END");
    expect((await axis(rename)).ok).toBe(false);
    db.exec('DROP TRIGGER reject_axis');
    ws.execute({type:'undo'});
    expect(ws.object(a.objectId).attributes?.route).toBeUndefined();
    ws.execute({type:'redo'});
    expect((await axis(rename)).ok).toBe(true);
    expect(ws.historyRevisions()).toEqual([independent.revisionId]);
    ws.execute({type:'undo'});
    expect(ws.object(independent.objectId).active).toBe(false);
    for (const image of [a,b]) expect(ws.object(image.objectId).attributes?.route).toBe('New');
    ws.execute({type:'redo'});
    ws.execute({type:'batch',actions:[a,b].map(({objectId})=>({type:'attributes',objectId,
      expectedRowVersion:ws.object(objectId).rowVersion,attributes:{route:null}}))});
    const other=seed('topic');
    await place();
    ws.execute({type:'undo'});
    ws.execute({type:'undo'});
    expect((await axis({type:'remove',axis:'route',id})).ok).toBe(true);
    ws.execute({type:'redo'});
    expect(ws.object(other.objectId).active).toBe(true);
    expect(()=>ws.execute({type:'redo'})).toThrow('没有可重做');
    ws.execute({type:'undo'});
    ws.execute({type:'undo'});
    expect(ws.object(independent.objectId).active).toBe(false);
    for (const image of [a,b]) expect(ws.object(image.objectId).attributes?.route).toBeUndefined();
  } finally { await projects.shutdown(); await rm(root,{recursive:true,force:true}); }
});

it('PM-25 derives membership from active objects and keeps multi-image placement atomic with Workspace OCC and undo',async()=>{
  const root = await mkdtemp(join(tmpdir(),'morpho-matrix-'));
  const projects = new ProjectService(join(root,'catalog'));
  const request = async (request:ProjectRequest) => {
    const result = await projects.request(request);
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  };
  try {
    const projectId=(await request({type:'create',name:'Studio',parent:root})).project!.id;
    const p=projects.context(projectId), ws=p.workspace;
    const read = async () => (await request({type:'matrix',projectId})).matrix!;
    const change = (command:MatrixCommand) => request({type:'matrixCommand',projectId,command});
    const seed = (title:string,attributes?:DesignClassification) => {
      const objectId=randomUUID(),revisionId=randomUUID();
      ws.execute({type:'batch',actions:[{type:'create',objectId,revisionId,kind:'image',assets:[],inputs:[],
        attributes,content:{version:1,title,text:''}}]});
      return {objectId,revisionId};
    };
    const source = seed('Current',{route:'Route',role:'Custom',cmf:'Birch',round:'V1'});
    const copy = {objectId:randomUUID(),revisionId:randomUUID()}, missing = seed('Loose',{round:'V2'});
    const ordinary=randomUUID(), fixed=randomUUID();
    const geometry={x:12,y:44,width:100,height:120,order:0};
    ws.execute({type:'batch',actions:[
      {type:'copy',sourceRevisionId:source.revisionId,...copy},
      {type:'place',objectId:source.objectId,instanceId:ordinary,geometry},
      {type:'place',objectId:source.objectId,instanceId:fixed,fixedRevisionId:source.revisionId,geometry:{...geometry,x:200}}
    ]});
    const candidate=seed('Sample',{route:'Route',role:'Custom'}), batchId=randomUUID();
    p.db.prepare('INSERT INTO exploration_batches(id,title,created_at,updated_at) VALUES(?,?,?,?)').run(batchId,'Sample',1,1);
    p.db.prepare('INSERT INTO exploration_items(object_id,batch_id,revision_id,position) VALUES(?,?,?,?)')
      .run(candidate.objectId,batchId,candidate.revisionId,0);
    const state=await read(), route=state.config.axes.route[0], column=state.config.axes.role.find(item=>item.name==='Custom')!;
    const cell={routeId:route.id,columnId:column.id};
    expect(matrixMembership(state.config,state.images,'role').cells.get(matrixKey(cell))?.map(i=>i.objectId))
      .toEqual([source.objectId,copy.objectId,candidate.objectId]);
    expect(state.images.find(i=>i.objectId===source.objectId)?.instanceId).toBe(ordinary);
    expect(state.images.find(i=>i.objectId===candidate.objectId)).toMatchObject({visibility:'exploration',batchId});
    expect(matrixMembership(state.config,state.images,'cmf').unassigned.map(i=>i.objectId)).toContain(candidate.objectId);
    await expect(change({type:'add',axis:'role',name:'Ｃｕｓｔｏｍ'})).rejects.toThrow('重复');
    await change({type:'reorder',axis:'role',id:column.id,before:state.config.axes.role[0].id});
    expect((await read()).config.axes.role[0].id).toBe(column.id);
    const place = {type:'place' as const,dimension:'role' as const,cell,images:[
      {objectId:missing.objectId,rowVersion:1},{objectId:copy.objectId,rowVersion:9}]};
    expect(await projects.request({type:'matrixCommand',projectId,command:place})).toMatchObject({ok:false,error:{code:'conflict'}});
    expect(ws.object(missing.objectId).attributes).toEqual({round:'V2'});
    await change({...place,images:[place.images[0],{objectId:copy.objectId,rowVersion:1}]});
    expect(ws.object(missing.objectId).attributes).toEqual({round:'V2',route:'Route',role:'Custom'});
    ws.execute({type:'undo'});
    expect(ws.object(missing.objectId).attributes).toEqual({round:'V2'});
    await change({type:'cover',dimension:'role',cell,objectId:source.objectId});
    expect((await read()).config.covers[matrixCoverKey('role',cell)]).toBe(source.objectId);
    await change({type:'participation',objectIds:[source.objectId],include:false});
    let current=await read();
    expect(matrixMembership(current.config,current.images,'role').cells.get(matrixKey(cell))?.map(i=>i.objectId))
      .toEqual([copy.objectId,candidate.objectId]);
    expect(ws.instance(ordinary).geometry).toEqual(geometry);
    await change({type:'participation',objectIds:[source.objectId],include:true});
    ws.trashObject(copy.objectId,ws.object(copy.objectId).rowVersion);
    await change({type:'remove',axis:'role',id:column.id});
    ws.restoreObject(copy.objectId,String(p.db.prepare('SELECT details FROM resource_trash WHERE id=?').get(copy.objectId)?.details));
    current=await read();
    expect(current.config.axes.role.some(item=>item.id===column.id)).toBe(false);
    expect(current.images.find(i=>i.objectId===copy.objectId)?.attributes).toEqual({route:'Route',cmf:'Birch',round:'V1'});
    expect(ws.instance(ordinary).geometry).toEqual(geometry);
    expect(ws.instance(fixed).fixedRevisionId).toBe(source.revisionId);
  } finally {
    await projects.shutdown();
    await rm(root,{recursive:true,force:true});
  }
});
