import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { PREVIOUS_REVISION_PURPOSE, initialEvolution, type EvolutionProjection, type EvolutionRevision, type WorkspaceAction } from '../../shared/projects';
import { evolutionLayout, evolutionPath, cardSize } from '../../renderer/src/evolution-layout';
import { AssetService } from '../assets/service';
import { MemoryService } from '../memory/service';
import { placeEvolution } from './evolution';
import { ProjectService } from '../projects/service';

it('P24-01/03 projects real history, auxiliary references, promotion state and every memory coverage',async()=>{
  const root=await mkdtemp(join(tmpdir(),'morpho-pm24-'));
  const projects=new ProjectService(join(root,'catalog'));
  try {
    const created=await projects.request({type:'create',parent:root,name:'Evolution'});
    if (!created.ok) throw new Error(created.error.message);
    const projectId=created.value.project!.id;
    const {db,workspace}=projects.context(projectId);
    const memory=new MemoryService(projects);
    for(let index=0;index<24;index++) {
      expect(memory.request({type:'save',projectId,expectedVersion:index,content:'设计约束 '+index}).ok).toBe(true);
    }
    const revision=memory.get(projectId).revisionId!;
    const empty=memory.request({type:'save',projectId,expectedVersion:24,content:''});
    if(!empty.ok)throw new Error(empty.error.message);
    expect(memory.request({type:'undo',projectId,token:empty.value.undoToken!}).ok).toBe(true);
    const history=memory.request({type:'history',projectId});
    if(!history.ok)throw new Error(history.error.message);
    expect(history.value.history?.revisions).toHaveLength(26);
    expect(memory.request({type:'revision',projectId,revisionId:history.value.history!.revisions.at(-1)!.id}))
      .toMatchObject({ok:true,value:{revision:{content:'设计约束 0',sourceAvailable:false}}});

    const geometry={x:12,y:20,width:170,height:100,order:0};
    const create=(title:string,inputs:EvolutionProjection['edges'][number][]=[])=>(<Extract<WorkspaceAction,{type:'create'}>>{
      type:'create',kind:'topic',objectId:randomUUID(),revisionId:randomUUID(),assets:[],inputs:inputs.map(({revisionId,purpose,intent})=>({revisionId,purpose,intent})),
      content:{version:1,title,text:'a'.repeat(15_000)}
    });
    const base=create('旧修订'), other=create('独立起点'), shared=create('材质参考'), detached=create('无连接');
    workspace.execute({type:'batch',actions:[base,other,shared,detached]});
    const draft=randomUUID();
    workspace.execute({type:'batch',actions:[{type:'edit',objectId:base.objectId,assets:[],revisionId:draft,expectedRowVersion:1,
      content:{...base.content,title:'当前修订'},inputs:[{revisionId:base.revisionId,purpose:PREVIOUS_REVISION_PURPOSE,intent:'derived_from'}]}]});
    const inputs = [base,other,shared].map((from,index)=>({revisionId:from.revisionId,targetId:base.revisionId,
      purpose:index===2?'material':'source',intent:'sourced_from' as const}));
    const outputs=(['full','partial','omitted','empty'] as const).map((coverage,index)=>({
      ...create('结果 '+coverage,inputs),
      memoryRef:{memoryRevisionId:index===3?empty.value.state!.revisionId:revision,memoryVersion:index===3?25:24,coverage,
        deliveredChars:[7,3,0,0][index],totalChars:index===3?0:7}
    }));
    workspace.execute({type:'batch',actions:[...outputs,{type:'place',instanceId:randomUUID(),objectId:shared.objectId,geometry}]});
    const instance=workspace.canvas().nodes[0];
    workspace.execute({type:'batch',actions:[{type:'organize',instanceId:instance.instanceId,expectedRowVersion:instance.instanceRowVersion,hidden:true}]});
    const batchId=randomUUID();
    db.prepare('INSERT INTO exploration_batches(id,title,created_at,updated_at) VALUES(?,?,?,?)').run(batchId,'同次发散',20,21);
    db.prepare('INSERT INTO exploration_sources VALUES(?,?)').run(batchId,base.revisionId);
    outputs.forEach((item,index)=>db.prepare('INSERT INTO exploration_items(object_id,batch_id,revision_id,position,promoted_at) VALUES(?,?,?,?,?)')
      .run(item.objectId,batchId,item.revisionId,index,index===3?null:20));
    db.prepare('DELETE FROM revision_activity WHERE revision_id=?').run(detached.revisionId);
    const projectedAt=performance.now();
    const result=await projects.request({type:'evolution',projectId});
    const projectMs=performance.now()-projectedAt;
    if (!result.ok) throw new Error(result.error.message);
    const graph=result.value.evolution!;
    expect(graph.nodes).toHaveLength(9);
    expect(graph.edges).toHaveLength(13);
    expect(graph.nodes.find(n=>n.id===base.revisionId)).toMatchObject({fixed:true,head:false,summary:'a'.repeat(180),memory:null});
    expect(graph.nodes.find(n=>n.id===detached.revisionId)?.createdAt).toBeNull();
    expect(graph.nodes.filter(n=>n.memory).map(n=>n.memory!.coverage).sort()).toEqual(['empty','full','omitted','partial']);
    const layoutAt=performance.now();
    const overview=evolutionLayout(graph,initialEvolution,false);
    const layoutMs=performance.now()-layoutAt;
    expect(overview.nodes.find(n=>n.id.startsWith('batch:'))?.members).toHaveLength(3);
    expect(overview.nodes.some(n=>n.members.some(member=>member.id===outputs[3].revisionId))).toBe(false);
    expect(overview.nodes.some(n=>n.members.some(member=>member.id===shared.revisionId))).toBe(false);
    const output=outputs[0].revisionId, detail=evolutionLayout(graph,initialEvolution,true,[output]);
    expect(detail.edges.flatMap(e=>e.entries).every(e=>graph.edges.some(real=>JSON.stringify(real)===JSON.stringify(e)))).toBe(true);
    expect(detail.edges.find(e=>e.auxiliary)?.entries[0]).toMatchObject({revisionId:shared.revisionId,purpose:'material'});
    expect(evolutionPath(graph.edges,[output])).toEqual(new Set([output,base.revisionId,other.revisionId]));
    expect(overview).toEqual(evolutionLayout(graph,initialEvolution,false));
    for (const a of detail.nodes) for(const b of detail.nodes) if(a.id!==b.id) {
      expect(Math.abs(a.position.x-b.position.x)>=cardSize.width || Math.abs(a.position.y-b.position.y)>=cardSize.height).toBe(true);
    }
    const broken=evolutionLayout({...graph,edges:[...graph.edges,{revisionId:output,targetId:base.revisionId,purpose:'test',intent:'derived_from'}]},
      initialEvolution,true,[output]);
    expect(broken.cycle).toBe(true);
    console.info(`P24 fixture: ${graph.nodes.length} revisions / ${graph.edges.length} edges, projection ${projectMs.toFixed(1)} ms / layout ${layoutMs.toFixed(1)} ms`);

    workspace.trashObject(other.objectId,workspace.object(other.objectId).rowVersion);
    const branches=Array.from({length:72},(_,index)=>create('工程图节点 '+index,[
      ...inputs.slice(0,1), ...(index%3===0 ? inputs.slice(1,2) : [])
    ]));
    workspace.execute({type:'batch',actions:branches});
    const start=performance.now();
    const larger=await projects.request({type:'evolution',projectId});
    const projectionMs=performance.now()-start;
    if(!larger.ok)throw new Error(larger.error.message);
    const large=larger.value.evolution!;
    const layoutStart=performance.now();
    const rendered=evolutionLayout(large,initialEvolution,true);
    const renderMs=performance.now()-layoutStart;
    expect(large.nodes).toHaveLength(81);
    expect(large.edges).toHaveLength(109);
    expect(rendered.nodes.find(n=>n.id===other.revisionId)?.status).toBe('回收站');
    expect(new Set(rendered.nodes.map(n=>JSON.stringify(n.position))).size).toBe(rendered.nodes.length);
    console.info(`P24 larger Workspace: ${large.nodes.length} revisions / ${large.edges.length} edges, ${rendered.nodes.length} layout nodes / ${rendered.edges.length} displayed links, projection ${projectionMs.toFixed(1)} ms / layout ${renderMs.toFixed(1)} ms`);
  } finally {await projects.shutdown();await rm(root,{recursive:true,force:true});}
});

it('copies repeat ordinary evolution placements but reuses the object after removing its regular placement',async()=>{
  const root=await mkdtemp(join(tmpdir(),'morpho-evolution-place-'));
  const projects=new ProjectService(join(root,'catalog')), assets=new AssetService(projects);
  try {
    const created=await projects.request({type:'create',parent:root,name:'Evolution'});
    if(!created.ok)throw new Error(created.error.message);
    const projectId=created.value.project!.id, p=projects.context(projectId), {db,workspace}=p;
    const objectId=randomUUID(), revisionId=randomUUID(), geometry={x:12,y:20,width:170,height:100,order:0};
    workspace.execute({type:'batch',actions:[{type:'create',kind:'topic',objectId,revisionId,
      content:{version:1,title:'Original',text:''},assets:[],inputs:[]}]});
    const place=(historical=false)=>({type:'placeEvolution' as const,projectId,objectId,revisionId,instanceId:randomUUID(),historical,geometry});
    const fixed=place(true), regular=place(), duplicate=place(), rePlaced=place();
    await placeEvolution(p,assets,fixed);
    await placeEvolution(p,assets,regular);
    expect(workspace.instance(regular.instanceId).objectId).toBe(objectId);
    workspace.execute({type:'batch',actions:[{type:'organize',instanceId:regular.instanceId,expectedRowVersion:1,hidden:true}]});
    await placeEvolution(p,assets,duplicate);
    const placement=workspace.instance(duplicate.instanceId), copy=workspace.object(placement.objectId);
    expect(copy.id).not.toBe(objectId);
    expect(workspace.revision(copy.headRevisionId).inputs).toEqual([{revisionId,purpose:'source',intent:'derived_from'}]);
    workspace.execute({type:'batch',actions:[{type:'editText',objectId:copy.id,revisionId:randomUUID(),
      expectedRowVersion:copy.rowVersion,title:'Independent edit'}]});
    expect(workspace.canvas().nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({instanceId:regular.instanceId,hidden:true,objectId,revisionId,content:expect.objectContaining({title:'Original'})}),
      expect.objectContaining({instanceId:duplicate.instanceId,fixedRevisionId:null,content:expect.objectContaining({title:'Independent edit'})})
    ]));
    workspace.execute({type:'batch',actions:[{type:'remove',instanceId:regular.instanceId,expectedRowVersion:2}]});
    await placeEvolution(p,assets,rePlaced);
    expect(workspace.instance(rePlaced.instanceId)).toMatchObject({objectId,fixedRevisionId:null});
    expect(workspace.instance(fixed.instanceId)).toMatchObject({objectId,fixedRevisionId:revisionId});

    const batchId=randomUUID(), candidateId=randomUUID(), candidateRev=randomUUID();
    workspace.execute({type:'batch',actions:[{type:'create',kind:'topic',objectId:candidateId,revisionId:candidateRev,
      content:{version:1,title:'Candidate',text:''},assets:[],inputs:[]}]});
    db.prepare('INSERT INTO exploration_batches(id,title,created_at,updated_at) VALUES(?,?,?,?)').run(batchId,'Exploration',20,21);
    db.prepare('INSERT INTO exploration_items(object_id,batch_id,revision_id,position) VALUES(?,?,?,0)').run(candidateId,batchId,candidateRev);
    await expect(placeEvolution(p,assets,{...place(),objectId:candidateId,revisionId:candidateRev})).rejects.toThrow('原探索批次');
    expect(await projects.request({type:'explore',projectId,batchId,command:{
      action:'place',at:{x:0,y:0},items:[{objectId:candidateId,rowVersion:1}]
    }})).toMatchObject({ok:true});
    expect(workspace.canvas().nodes.some(n=>n.objectId===candidateId)).toBe(true);
  } finally {await projects.shutdown();await rm(root,{recursive:true,force:true});}
});

it.each([false,true])('keeps real paths between visible revisions in detail=%s',detail=>{
  const node=(id:string,objectId:string,head:boolean):EvolutionRevision=>({id,objectId,head,fixed:!head,
    kind:'topic',active:true,trashed:false,title:id,summary:'',createdAt:null,attributes:{},source:null,available:true,memory:null});
  const link=(revisionId:string,targetId:string,purpose='source')=>({revisionId,targetId,purpose,intent:'derived_from' as const});
  const nodes=[node('A','A',true),node('B0','B',false),node('B1','B',false),node('B2','B',false),node('B3','B',true),
    node('Branch','Branch',true),node('Draft','C',false),node('Current','C',true)];
  const edges=[link('A','B0'),link('B0','B1',PREVIOUS_REVISION_PURPOSE),link('B1','B2',PREVIOUS_REVISION_PURPOSE),
    link('B2','B3',PREVIOUS_REVISION_PURPOSE),link('B1','Branch'),link('Draft','Current',PREVIOUS_REVISION_PURPOSE)];
  const project={nodes,edges,placements:{},batches:[]};
  const layout=evolutionLayout(project,initialEvolution,detail);
  expect(layout.nodes.map(n=>n.id)).toEqual(['A','B0','B1','B2','B3','Branch','Current']);
  expect(layout.edges.flatMap(edge=>edge.entries)).toEqual(edges.slice(0,-1));
  expect(layout.edges.filter(edge=>edge.target==='B3').map(edge=>edge.source)).toEqual(['B2']);
  expect(layout.edges.filter(edge=>edge.target==='Branch').map(edge=>edge.source)).toEqual(['B1']);
  const folded=evolutionLayout({...project,edges:edges.filter(edge=>edge.revisionId!=='A'&&edge.targetId!=='Branch')},initialEvolution,detail);
  expect(folded.nodes.map(n=>n.id)).toEqual(['A','B3','Branch','Current']);
  expect(folded.edges).toEqual([]);
});

it('GR-02 keeps built-in and historical auxiliary purposes outside the direct design path',()=>{
  const link={revisionId:'a',targetId:'b',intent:'directed_edit' as const};
  for (const purpose of ['参考材质','参考结构','参考局部','参考风格','参考环境','Material reference','Structure reference',
    'Detail reference','Style reference','Environment reference','材质参考','material','干净原图','视觉参考'])
    expect(evolutionPath([{...link,purpose}],['b']),purpose).toEqual(new Set(['b']));
  for (const purpose of ['主体','Subject','identity','主体包含材质参考'])
    expect(evolutionPath([{...link,purpose}],['b'])).toEqual(new Set(['a','b']));
});
