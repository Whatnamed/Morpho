import { randomUUID } from 'node:crypto';
import type { Source } from '../../shared/assets';
import { DocumentMime } from '../../shared/documents';
import { type Asset, type DeliveryIdentity, type DeliverySource,
  type Geometry, type ProjectRequest, type ProjectValue, type Revision, type WorkspaceAction } from '../../shared/projects';
import type { AssetService } from '../assets/service';
import type { ProjectService } from '../projects/service';
import { ProjectError } from '../storage/database';

type Project = ReturnType<ProjectService['context']>;
type Snapshot = (source: Source, version?: string) => Promise<Asset>;
type DeliveryRequest = Extract<ProjectRequest,{type:'joinDelivery'|'deliveryVersion'|'adoptDelivery'}>;
const mediaKinds=new Set(['image','document','deliverable']);

function selected(p:Project, item:DeliveryIdentity) {
  const object=p.workspace.object(item.objectId), revision=p.workspace.revision(item.revisionId);
  const instance=item.instanceId ? p.workspace.instance(item.instanceId) : undefined;
  if (!object.active || revision.objectId!==object.id || item.historical && instance || instance &&
      (instance.removed || instance.objectId!==object.id ||
       (instance.fixedRevisionId ?? object.headRevisionId)!==revision.id ||
       item.instanceVersion!==undefined && instance.rowVersion!==item.instanceVersion) ||
      !instance && !item.historical && object.headRevisionId!==revision.id)
    throw new ProjectError('conflict','选用素材已变化，请重新选择。');
  return {object,revision,instance,media:p.workspace.revisionMediaSource(revision,!!instance?.fixedRevisionId || !!item.historical)};
}

async function freeze(p:Project, item:DeliveryIdentity, snapshot:Snapshot, version?:string) {
  const {object,revision,media}=selected(p,item);
  if (mediaKinds.has(object.kind) && !media) throw new ProjectError('invalid',`无法读取素材「${revision.content.title}」。`);
  const primary=revision.assets.find(ref=>ref.role==='entry') ?? revision.assets[0];
  const effective=media && await snapshot(media,version);
  if (effective && (object.kind==='image' && !effective.mime.startsWith('image/') ||
      object.kind==='document' && !DocumentMime.safeParse(effective.mime).success ||
      object.kind==='deliverable' && effective.mime!=='text/html'))
    throw new ProjectError('invalid',`素材格式已变化「${revision.content.title}」。`);
  const assets:Revision['assets']=[];
  for(const ref of revision.assets) {
    const asset=ref===primary && effective ? effective : await snapshot({kind:'asset',id:ref.assetId});
    if (!assets.some(item=>item.assetId===asset.id && item.role===ref.role)) assets.push({...ref,assetId:asset.id});
  }
  if (!primary && effective) assets.push({assetId:effective.id,role:'original'});
  const inputs:Revision['inputs']=[
    {revisionId:revision.id,purpose:'delivery_source',intent:'derived_from'},
    ...revision.inputs.filter(ref=>ref.intent==='cropped_from')
  ];
  const source:DeliverySource={objectId:object.id,revisionId:revision.id,title:revision.content.title,
    instanceId:item.instanceId,sha256:effective?.sha256};
  return {source,object,revision,assets,inputs};
}

function deliveryPlacement(frame:Geometry, obstacles:Geometry[], size:Pick<Geometry,'width'|'height'>, order:number) {
  const gap=20, width=Math.min(size.width,Math.max(160,frame.width-gap*2));
  const height=Math.max(48,Math.round(size.height*width/size.width));
  const right=frame.x+Math.max(frame.width,width+gap*2);
  const occupied=obstacles.filter(g=>g.x+g.width>frame.x && g.x<right && g.y+g.height>frame.y);
  const xs=[...new Set([frame.x+gap,...occupied.map(g=>g.x+g.width+gap)])].filter(x=>x>=frame.x+gap).sort((a,b)=>a-b);
  const ys=[...new Set([frame.y+gap,...occupied.map(g=>g.y+g.height+gap)])].filter(y=>y>=frame.y+gap).sort((a,b)=>a-b);
  for (const y of ys) for (const x of xs) {
    if (x+width+gap>right || occupied.some(g=>x<g.x+g.width+gap && x+width+gap>g.x && y<g.y+g.height+gap && y+height+gap>g.y)) continue;
    return {geometry:{x,y,width,height,order},frame:{...frame,width:right-frame.x,height:Math.max(frame.height,y+height+gap-frame.y)}};
  }
  throw new ProjectError('invalid','交付区没有可用落点。');
}

export function deliveryLanding(p:Project,id:string,geometry:Geometry) {
  const section=p.workspace.deliverySection(id);
  if(!section) return null;
  const landing=deliveryPlacement(section.geometry,p.workspace.canvasObstacles(),geometry,geometry.order);
  const resize=landing.frame.height!==section.geometry.height || landing.frame.width!==section.geometry.width;
  if(resize && section.locked) return null;
  const actions:WorkspaceAction[]=resize ? [{type:'updateGroup',groupId:id,expectedRowVersion:section.rowVersion,geometry:landing.frame}] : [];
  return {geometry:landing.geometry,actions};
}

function writeOrigin(p:Project,revisionId:string, source:DeliverySource) {
  p.db.prepare('INSERT OR REPLACE INTO delivery_sources VALUES (?,?,?,?)')
    .run(revisionId,source.revisionId,source.instanceId??null,source.sha256??null);
}

async function availableVersion(p:Project,assets:AssetService,origin:DeliverySource):Promise<NonNullable<ProjectValue['deliveryVersion']>> {
  const object=p.workspace.object(origin.objectId);
  if (!object.active) return {state:'unavailable'};
  const revision=p.workspace.revision(object.headRevisionId), source=p.workspace.revisionMediaSource(revision,false);
  let sha256:string|undefined;
  if (mediaKinds.has(object.kind)) {
    if (!source) return {state:'unavailable'};
    try {
      if (source.kind==='file') {
        const result=await assets.request({type:'fileVersion',projectId:p.info.id,fileId:source.id});
        const current=result.ok && result.value.fileVersion?.current;
        if (!current || !(object.kind==='image' ? current.mime?.startsWith('image/') : DocumentMime.safeParse(current.mime).success))
          return {state:'unavailable'};
        sha256=current.sha256;
      } else {
        sha256=(await assets.projectSource(p,source)).asset?.sha256;
        if (object.kind==='deliverable') for (const item of revision.assets)
          if (item.role.startsWith('attachment:')) await assets.projectSource(p,{kind:'asset',id:item.assetId});
      }
    } catch { return {state:'unavailable'}; }
    if (!sha256) return {state:'unavailable'};
  }
  const latest=p.workspace.object(object.id);
  if (!latest.active || latest.headRevisionId!==revision.id) return {state:'unavailable'};
  return {state:revision.id===origin.revisionId && sha256===origin.sha256?'current':'newer',revisionId:revision.id,sha256};
}

export async function deliveryAction(p:Project,assets:AssetService,input:DeliveryRequest):Promise<ProjectValue> {
  if (input.type==='deliveryVersion') {
    const object=p.workspace.object(input.objectId), revision=p.workspace.revision(input.revisionId);
    const source=p.workspace.deliverySource(revision.id);
    return {deliveryVersion:source && object.active && revision.objectId===object.id ?
      await availableVersion(p,assets,source) : {state:'unavailable'}};
  }
  if (p.info.saveError) throw new ProjectError('storage',p.info.saveError);
  if (input.type==='adoptDelivery') {
    const object=p.workspace.object(input.objectId);
    const origin=p.workspace.deliverySource(object.headRevisionId);
    if (!object.active || object.rowVersion!==input.expectedRowVersion || !origin)
      throw new ProjectError('conflict','交付素材已变化，请重新选择。');
    const offer=await availableVersion(p,assets,origin);
    if(offer.state!=='newer' || offer.revisionId!==input.sourceRevisionId || offer.sha256!==input.sha256)
      throw new ProjectError('conflict','来源版本已变化，请重新检查。');
    return assets.commitDelivery(p,async snapshot=>{
      const item={objectId:origin.objectId,revisionId:input.sourceRevisionId};
      const fixed=await freeze(p,item,snapshot,input.sha256), revisionId=randomUUID();
      selected(p,item);
      const sourceInstance=origin.instanceId ? p.workspace.instance(origin.instanceId) : undefined;
      const source={...fixed.source,instanceId:sourceInstance?.objectId===origin.objectId ? origin.instanceId : undefined};
      return {actions:[{type:'edit',objectId:object.id,expectedRowVersion:object.rowVersion,revisionId,
        content:fixed.revision.content,assets:fixed.assets,inputs:fixed.inputs,
        excerpt:fixed.revision.excerpt??null,memoryRef:fixed.revision.memoryRef??undefined}],
      options:{register:()=>writeOrigin(p,revisionId,source)}};
    });
  }
  return assets.commitDelivery(p,async snapshot=>{
    const actions:WorkspaceAction[]=[...input.moves??[]];
    const deliveries=new Map<string,string>(), origins=new Map<string,DeliverySource>();
    const targets=new Set<string>();
    const prepared=[];
    for (const {target,items} of input.joins) {
      const existing='id' in target ? p.workspace.deliverySection(target.id) : null;
      if ('id' in target && (!existing || target.rowVersion!==existing.rowVersion || targets.has(target.id) || !items.length))
        throw new ProjectError('conflict','交付区已变化，请重新选择。');
      const id=existing?.id??randomUUID();
      targets.add(id);
      const versions=[];
      for (const item of items) versions.push({item,fixed:await freeze(p,item,snapshot)});
      prepared.push({target,id,versions});
    }
    const occupied=p.workspace.canvasObstacles(new Map(input.moves?.map(move=>[move.instanceId,move.geometry])));
    let order=occupied.reduce((max,item)=>Math.max(max,item.order),0);
    for (const {target,id,versions} of prepared) {
      const existing='id' in target ? p.workspace.deliverySection(target.id) : null;
      if ('id' in target && existing?.rowVersion!==target.rowVersion)
        throw new ProjectError('conflict','交付区已变化，请重新选择。');
      const original='geometry' in target ? target.geometry : existing!.geometry;
      let frame=original;
      for (const {item,fixed} of versions) {
        const instance=selected(p,item).instance;
        if (instance?.sectionId===id) throw new ProjectError('invalid','素材已经属于当前交付区。');
        const objectId=randomUUID(),revisionId=randomUUID(),instanceId=randomUUID();
        const size=instance?.geometry??{width:280,height:fixed.object.kind==='image'?210:156};
        const landing=deliveryPlacement(frame,occupied,size,++order);
        frame=landing.frame;
        occupied.push(landing.geometry);
        actions.push({type:'create',kind:fixed.object.kind,objectId,revisionId,content:fixed.revision.content,
          assets:fixed.assets,inputs:fixed.inputs,excerpt:fixed.revision.excerpt,memoryRef:fixed.revision.memoryRef??undefined},
        {type:'place',instanceId,objectId,geometry:landing.geometry});
        deliveries.set(instanceId,id);
        origins.set(revisionId,fixed.source);
      }
      if (!existing) actions.unshift({type:'group',groupId:id,kind:'section',delivery:true,title:'交付区',geometry:frame});
      else if (frame.width!==original.width || frame.height!==original.height) {
        if (existing.locked) throw new ProjectError('invalid','交付区空间不足，请解锁后重新加入。');
        actions.unshift({type:'updateGroup',groupId:id,expectedRowVersion:existing.rowVersion,geometry:frame});
      }
    }
    return {actions,options:{deliveryPlacements:deliveries,register:()=>origins.forEach((source,revisionId)=>writeOrigin(p,revisionId,source))}};
  });
}
