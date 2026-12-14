import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import sharp from 'sharp';
import type { Change, DesignClassification, MatrixCommand, ProjectRequest, WorkspaceAction } from '../../shared/projects';
import { matrixCoverKey, matrixKey, matrixMembership } from '../../shared/matrix';
import { ProjectService } from '../projects/service';
import { AssetService } from '../assets/service';

it('projects the same current, fixed, file-linked and exploration facts in a mixed workspace',async()=>{
  const root = await mkdtemp(join(tmpdir(),'morpho-mixed-projection-')), projects = new ProjectService(join(root,'catalog'));
  let counter = 0;
  const id = ()=>`00000000-0000-4000-8000-${String(++counter).padStart(12,'0')}`;
  const request = async (raw:ProjectRequest)=>{
    const result = await projects.request(raw);
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  };
  try {
    const project = (await request({type:'create',parent:root,name:'Studio'})).project!;
    const {workspace,db} = projects.context(project.id);
    const batch = (...actions:WorkspaceAction[])=>workspace.execute({type:'batch',actions});
    const assetService = new AssetService(projects), path = join(root,'image.png');
    const bytes = await sharp({create:{width:80,height:80,channels:3,background:'royalblue'}}).png().toBuffer();
    await writeFile(path,bytes);
    const {asset,file} = await assetService.publish(project.id,path,'reference.png','sources');
    const snapshot = {...asset,id:'00000000-0000-4000-8000-000000000000',ownership:'snapshot' as const,path:'.morpho/snapshots/reference.png'};
    await mkdir(join(project.path,'.morpho/snapshots'),{recursive:true});
    await writeFile(join(project.path,snapshot.path),bytes);
    batch({type:'asset',asset:snapshot});
    const seed = (title:string,kind: 'image'|'topic' = 'image',media = false)=>{
      const objectId = id(), revisionId = id();
      batch({type:'create',objectId,revisionId,kind,content:{version:1,title,text:'text'},
        assets:media ? [{assetId:asset.id,role:'entry'},{assetId:snapshot.id,role:'auxiliary'}] : [],
        files:media ? [{fileId:file!.id,role:'entry'}] : [],inputs:[],
        attributes:kind==='image' ? {route:'Route',role:'Detail',benchmark:true} : undefined});
      return {objectId,revisionId};
    };
    const geometry = {x:100,y:100,width:90,height:90,order:4};
    const place = (objectId:string,fixedRevisionId?:string)=>{
      const instanceId = id();
      batch({type:'place',objectId,instanceId,fixedRevisionId,geometry});
      return instanceId;
    };
    const groupId = id();
    batch({type:'group',groupId,kind:'section',title:'Deliverables',delivery:true,
      geometry:{...geometry,width:400,height:400,order:0}});
    const current = seed('Previous image','image',true), ordinary = place(current.objectId);
    const last = place(current.objectId), fixed = place(current.objectId,current.revisionId);
    const head = id();
    batch({type:'edit',objectId:current.objectId,revisionId:head,expectedRowVersion:1,
      content:{version:1,title:'Current image',text:'new'},assets:[{assetId:asset.id,role:'entry'}],
      files:[{fileId:file!.id,role:'entry'}],inputs:[{revisionId:current.revisionId,purpose:'detail',intent:'sourced_from',
        media:[{assetId:asset.id,region:{x:1,y:2,width:10,height:20}}]}]});
    const frozenHead = place(current.objectId,head);
    const fixedOnly = seed('Fixed only','image',true), fixedOnlyPlacement = place(fixedOnly.objectId,fixedOnly.revisionId);
    const hidden = seed('Hidden'), hiddenInstance = place(hidden.objectId);
    batch({type:'organize',instanceId:hiddenInstance,expectedRowVersion:1,hidden:true,locked:true});
    const removed = seed('Removed'), removedPlacement = place(removed.objectId);
    batch({type:'remove',instanceId:removedPlacement,expectedRowVersion:1});
    const loose = seed('Loose'), pending = seed('Pending'), adopted = seed('Adopted');
    const inactive = seed('Inactive');
    workspace.trashObject(inactive.objectId,1);
    const topic = seed('Notes','topic');
    const batchId = id();
    db.prepare('INSERT INTO exploration_batches(id,title,created_at,updated_at) VALUES(?,?,?,?)').run(batchId,'Samples',1,1);
    const item = db.prepare('INSERT INTO exploration_items(object_id,batch_id,revision_id,position) VALUES(?,?,?,?)');
    [pending,adopted,topic].forEach(({objectId,revisionId},position)=>item.run(objectId,batchId,revisionId,position));
    const adoptedPlacement = place(adopted.objectId);
    const target = id();
    db.prepare("INSERT INTO project_files VALUES(?,?,'relocated.png','.png',?,0,'missing',?)")
      .run(target,'sources/relocated.png',asset.bytes,asset.id);
    db.prepare('INSERT INTO file_aliases VALUES(?,?)').run(file!.id,target);
    db.prepare('INSERT INTO asset_locations VALUES(?,NULL) ON CONFLICT(asset_id) DO UPDATE SET path=NULL').run(asset.id);
    db.prepare('INSERT INTO delivery_sources(revision_id,source_revision_id,source_instance_id,sha256) VALUES(?,?,?,?)')
      .run(fixedOnly.revisionId,current.revisionId,ordinary,snapshot.sha256);
    const role = id(), route = id();
    db.prepare("INSERT INTO view_settings VALUES('matrix',?,0)").run(JSON.stringify({
      axes:{role:[{id:role,name:'Detail'}],route:[{id:route,name:'Route'}],cmf:[],round:[]},
      retired:{role:[],route:[],cmf:[],round:[]},excluded:[loose.objectId],pinned:route,
      covers:{[matrixCoverKey('role',{routeId:route,columnId:role})]:current.objectId}
    }));
    const canvas = (await request({type:'canvas',projectId:project.id})).canvas!;
    const matrix = (await request({type:'matrix',projectId:project.id})).matrix!;
    expect(matrix.images.map(({objectId,headRevisionId,instanceId,batchId,visibility})=>
      [objectId,headRevisionId,instanceId,batchId,visibility])).toEqual([
      [current.objectId,head,last,undefined,'normal'],
      [fixedOnly.objectId,fixedOnly.revisionId,undefined,undefined,'normal'],
      [hidden.objectId,hidden.revisionId,undefined,undefined,'hidden'],
      [removed.objectId,removed.revisionId,undefined,undefined,'removed'],
      [loose.objectId,loose.revisionId,undefined,undefined,'normal'],
      [pending.objectId,pending.revisionId,undefined,batchId,'exploration'],
      [adopted.objectId,adopted.revisionId,adoptedPlacement,undefined,'normal']
    ]);
    expect(matrix.images[0]).toMatchObject({title:'Current image',rowVersion:2,
      attributes:{route:'Route',role:'Detail',benchmark:true},
      primaryAsset:{id:asset.id,path:snapshot.path,width:80,height:80,ownership:'user_file'},
      primaryFile:{id:target,path:'sources/relocated.png',status:'missing'}});
    const node = (instanceId:string)=>canvas.nodes.find(n=>n.instanceId===instanceId);
    expect(canvas.nodes.map(n=>n.instanceId)).toEqual([ordinary,last,fixed,frozenHead,fixedOnlyPlacement,hiddenInstance,adoptedPlacement]);
    expect(node(fixed)).toMatchObject({headRevisionId:head,revisionId:current.revisionId,primaryFile:null,content:{title:'Previous image'}});
    expect(node(frozenHead)).toMatchObject({revisionId:head,primaryFile:null,inputs:expect.arrayContaining([
      {revisionId:current.revisionId,purpose:'detail',intent:'sourced_from',media:[{assetId:asset.id,region:{x:1,y:2,width:10,height:20}}]}
    ])});
    expect(node(fixedOnlyPlacement)).toMatchObject({deliverySource:{objectId:current.objectId,instanceId:ordinary,
      revisionId:current.revisionId,title:'Previous image',sha256:snapshot.sha256}});
    expect(node(hiddenInstance)).toMatchObject({hidden:true,locked:true});
    expect(canvas.contents.find(c=>c.objectId===removed.objectId)).toMatchObject({previouslyPlaced:true,visibleCount:0,placedCount:0});
    expect(canvas.contents.find(c=>c.objectId===current.objectId)).toMatchObject({origin:'import',title:'Current image',visibleCount:4});
    expect(canvas.exploration?.[0].items.map(i=>[i.objectId,i.promotedAt!==null])).toEqual([
      [pending.objectId,false],[adopted.objectId,true],[topic.objectId,false]
    ]);
    expect(canvas.groups).toMatchObject([{id:groupId,delivery:true,title:'Deliverables'}]);
    expect(canvas.canUndo).toBe(true);
    if (process.env.MORPHO_PROJECTION_EQUIVALENCE) {
      const identities = new Map([[asset.id,'mutable-asset'],[snapshot.id,'snapshot-asset'],[file!.id,'original-file']]);
      await writeFile(process.env.MORPHO_PROJECTION_EQUIVALENCE,JSON.stringify({canvas,matrix},(key,value:unknown)=>{
        if (['modifiedAt','createdAt','updatedAt','promotedAt'].includes(key) && typeof value === 'number') return 1;
        if (key==='version' && value && typeof value==='object' && 'workspaceId' in value) return undefined;
        return typeof value==='string' ? identities.get(value) ?? value : value;
      },2));
    }
  } finally {
    await projects.shutdown();
    await rm(root,{recursive:true,force:true});
  }
});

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
    const notices: Change[] = [];
    const unsubscribe = projects.subscribe(notice=>notices.push(notice));
    const cover = await change({type:'cover',dimension:'role',cell,objectId:source.objectId});
    unsubscribe();
    expect(notices).toMatchObject([{projectId,objects:[],instances:[],assets:[],matrixVersion:cover.matrix!.version}]);
    expect(cover.matrix!.version.sequence).toBeGreaterThan(state.version.sequence);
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
