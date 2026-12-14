import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { AssetService } from '../src/backend/assets/service';
import { ProjectService } from '../src/backend/projects/service';
import type { ProjectRequest, WorkspaceAction } from '../src/shared/projects';

async function sample(count: number, png: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'morpho-projection-'));
  const projects = new ProjectService(join(root, 'catalog'));
  async function request(raw: ProjectRequest) {
    const result = await projects.request(raw);
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  }
  try {
    const projectId = (await request({type:'create',parent:root,name:'Studio'})).project!.id;
    const {db,workspace} = projects.context(projectId);
    const source = join(root, 'fixture.png');
    if (png) await writeFile(source, await sharp({create:{width:80,height:80,channels:3,background:'red'}}).png().toBuffer());
    const asset = png ? (await new AssetService(projects).publish(projectId,source,'fixture.png','.morpho/snapshots')).asset : undefined;
    const firstRevision = randomUUID();
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const objectId = randomUUID(), revisionId = i === 0 ? firstRevision : randomUUID();
      ids.push(objectId);
      const create: WorkspaceAction = asset && i > 0 ? {type:'copy',sourceRevisionId:firstRevision,objectId,revisionId} : {
        type:'create',kind:'image',objectId,revisionId,assets:asset ? [{assetId:asset.id,role:'entry'}] : [],inputs:[],
        ...(i === 0 ? {attributes:{route:'Route',role:'主视图'}} : {}),
        content:{version:1,title:'Image',text:''}
      };
      workspace.execute({type:'batch',actions:[create,{type:'place',objectId,instanceId:randomUUID(),
        geometry:{x:i%20*100,y:Math.floor(i/20)*100,width:80,height:80,order:i}}]});
    }
    const initial = (await request({type:'matrix',projectId})).matrix!;
    const cell = {routeId:initial.config.axes.route[0].id,columnId:initial.config.axes.role[0].id};
    // Count SQL work in a separate pass to keep the timer free of per-statement instrumentation.
    let prepares = 0, statements = 0, rows = 0, canvases = 0;
    const prepare = db.prepare.bind(db);
    const canvas = workspace.canvas.bind(workspace);
    const measure = async (raw:ProjectRequest) => {
      const start = performance.now();
      await request(raw);
      return Number((performance.now()-start).toFixed(2));
    };
    const canvasTimes = [], matrixTimes = [], commandTimes = [];
    const command = (objectId:string):ProjectRequest => ({type:'matrixCommand',projectId,command:{type:'place',dimension:'role',cell,
      images:[{objectId,rowVersion:workspace.object(objectId).rowVersion}]}});
    for (let i = 0; i < 4; i++) canvasTimes.push(await measure({type:'canvas',projectId}));
    for (let i = 0; i < 4; i++) matrixTimes.push(await measure({type:'matrix',projectId}));
    for (const objectId of ids.slice(-5,-1)) commandTimes.push(await measure(command(objectId)));
    const countedCommand = command(ids.at(-1)!);
    db.prepare = (sql) => {
      prepares++;
      return new Proxy(prepare(sql),{get(target,key) {
        const method: unknown = Reflect.get(target,key,target);
        if (typeof method !== 'function') return method;
        return (...args:unknown[])=>{
          const result: unknown = Reflect.apply(method,target,args);
          if (key==='all' || key==='get' || key==='run') statements++;
          if (key==='all' && Array.isArray(result)) rows += result.length;
          if (key==='get' && result) rows++;
          return result;
        };
      }});
    };
    workspace.canvas = () => { canvases++; return canvas(); };
    const stats = [];
    for (const raw of [{type:'canvas',projectId},{type:'matrix',projectId},countedCommand] satisfies ProjectRequest[]) {
      prepares = statements = rows = canvases = 0;
      await request(raw);
      stats.push({request:raw.type,prepares,statements,rows,canvases});
    }
    console.log(JSON.stringify({count,png,canvasTimes,matrixTimes,commandTimes,stats}));
  } finally {
    await projects.shutdown();
    await rm(root,{recursive:true,force:true});
  }
}

for (const [count,png] of [[100,false],[250,true],[500,false]] as const) await sample(count,png);
