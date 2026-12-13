import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Id, mergeSources, type Revision } from '../../shared/projects';
import type { Source } from '../../shared/assets';
import type { DocumentScope } from '../../shared/documents';
import { ProjectError } from '../storage/database';
import { resourceFile } from '../assets/resource-files';
import { assetRequest } from './context';
import type { Pixel, FrozenInput } from './store';
import type { ToolHost } from './tools';

const refKey = z.string().min(1).max(200).optional();
export const materialSelector = {refKey,assetId:Id.optional(),fileId:Id.optional(),objectId:Id.optional(),
  revisionId:Id.optional(),instanceId:Id.optional()};
type Selector = Partial<Record<keyof typeof materialSelector,string>>;
export const citations = z.array(z.string().min(1).max(200)).max(24).optional().describe('revisionId 或本轮 refKey');

type Material = Selector & {
  kind:string;
  purpose?:string;
  sha256?:string;
  region?:Pixel['region'];
  scope?:DocumentScope;
  documentRequest?:FrozenInput['documentRequest'];
};
type Known = Material & {refKey:string};
const mismatch = () => new ProjectError('invalid','没有匹配的本轮素材。请核对对象、修订、摆放和 refKey，或先实际读取。');
function matches(item:Material, target:Selector) {
  return (!target.objectId || item.objectId===target.objectId) && (!target.instanceId || item.instanceId===target.instanceId) &&
    (!target.revisionId || item.revisionId===target.revisionId) && (!target.refKey || item.refKey===target.refKey) &&
    (!target.assetId || item.assetId===target.assetId) && (!target.fileId || item.fileId===target.fileId);
}
function unique(items:Known[]) {
  if (!items.length) throw mismatch();
  if (items.length>1) throw new ProjectError('invalid','有多个版本、用途或范围，请提供对应 refKey。'+
    JSON.stringify(items.map(({refKey,assetId,purpose,region,scope})=>({refKey,assetId,purpose,region,scope}))));
  return items[0];
}
export function materialSourceOf(item:Material): Source {
  if (item.assetId) return {kind:'asset',id:item.assetId};
  if (item.fileId) return {kind:'file',id:item.fileId};
  throw mismatch();
}

export class TurnMaterials {
  private readonly explicit:Known[]=[];
  private readonly known:Known[]=[];
  constructor(private host:ToolHost) {
    for (const input of host.inputs) {
      const {kind,objectId,revisionId,instanceId,fileId,assetId,purpose,documentRequest}=input;
      const item={kind,objectId,revisionId,instanceId,fileId,assetId,purpose,documentRequest,
        refKey:input.refKey ?? documentRequest?.key ?? randomUUID(),scope:documentRequest?.scope};
      this.explicit.push(item);
      this.known.push(item);
    }
  }

  observe(item:Material) {
    const prior=this.known.find(k=>k.kind===item.kind && k.objectId===item.objectId &&
      k.revisionId===item.revisionId && k.assetId===item.assetId && k.fileId===item.fileId &&
      k.sha256===item.sha256 && k.purpose===item.purpose && k.instanceId===item.instanceId &&
      JSON.stringify(k.region)===JSON.stringify(item.region) && JSON.stringify(k.scope)===JSON.stringify(item.scope));
    if (prior) return prior;
    const observed={...item,refKey:randomUUID()};
    this.known.push(observed);
    return observed;
  }

  // A read can discover a project source. A write can only reuse this turn's selections and observations.
  read(target:Selector) {
    const p=this.host.project, ws=p.workspace;
    const place=target.instanceId ? ws.instance(target.instanceId) : undefined;
    const revision=target.revisionId ? ws.revision(target.revisionId) : undefined;
    const objectId=target.objectId ?? revision?.objectId ?? place?.objectId;
    const explicit=this.explicit.filter(i=>i.assetId && (objectId ? i.objectId===objectId &&
      (!target.revisionId || i.revisionId===target.revisionId) : target.fileId ? i.fileId===target.fileId :
      target.assetId && i.assetId===target.assetId));
    const attached=!objectId && target.assetId ? this.known.filter(i=>i.kind==='attachment' && i.assetId===target.assetId) : [];
    if (target.refKey || explicit.length || attached.length) {
      const pool=target.refKey ? this.known : explicit.length ? explicit : attached;
      const item=unique(pool.filter(i=>matches(i,target)));
      return {...item,source:materialSourceOf(item),sourceKind:item.assetId?'frozen-asset':'current-file'};
    }
    if (objectId) {
      const obj=ws.object(objectId), rev=revision ?? ws.revision(place?.fixedRevisionId ?? obj.headRevisionId);
      if ((!obj.active && (!revision || !p.db.prepare("SELECT 1 FROM resource_trash WHERE id=? AND kind='object'").get(obj.id))) ||
        rev.objectId!==objectId || place && (place.removed || place.objectId!==objectId || (place.fixedRevisionId??obj.headRevisionId)!==rev.id))
        throw mismatch();
      const source=ws.revisionMediaSource(rev,!!place?.fixedRevisionId || !obj.active || rev.id!==obj.headRevisionId);
      if (!source) throw mismatch();
      const item:Material={kind:obj.kind,objectId,revisionId:rev.id,instanceId:place?.id,
        assetId:source.kind==='asset'?source.id:undefined,fileId:source.kind==='file'?ws.fileIdentity(source.id):undefined};
      if (!matches(item,target)) throw mismatch();
      return {...item,source,sourceKind:item.assetId?'fixed-asset':'current-file'};
    }
    if (target.assetId && target.fileId) throw mismatch();
    if (target.fileId) resourceFile(p,target.fileId);
    const item:Material={fileId:target.fileId,assetId:target.assetId,kind:'file'};
    return {...item,source:materialSourceOf(item),sourceKind:target.assetId?'fixed-asset':'current-file'};
  }

  attachment(id:string, refKey?:string) {
    return unique(this.known.filter(i=>(!refKey || i.refKey===refKey) && !i.region &&
      (i.kind==='image' || i.kind==='attachment') && (i.assetId===id || i.fileId===id || i.kind==='image' && i.revisionId===id)));
  }

  private async freeze(item:Known, reason:'attachment'|'paid-input'='attachment') {
    const {asset}=await assetRequest(this.host.assets,{type:'persist',reason,source:materialSourceOf(item),projectId:this.host.project.info.id});
    if (!asset || item.sha256 && asset.sha256!==item.sha256) throw new ProjectError('invalid','文件在读取后已改变，请重新读取。');
    return asset;
  }

  async image(target:Selector & {revisionId:string;purpose:string}, reason:'attachment'|'paid-input') {
    const item=unique(this.known.filter(i=>i.kind==='image' && matches(i,target)));
    if (item.purpose && item.purpose!==target.purpose) throw new ProjectError('invalid','参考用途须与用户指定用途一致。');
    const ws=this.host.project.workspace, revision=ws.revision(target.revisionId), object=ws.object(revision.objectId);
    if (item.objectId!==object.id || !object.active || object.kind!=='image') throw mismatch();
    const asset=await this.freeze(item,reason);
    if (!asset.mime.startsWith('image/')) throw mismatch();
    return {objectId:object.id,revisionId:revision.id,title:revision.content.title,refKey:item.refKey,instanceId:item.instanceId,
      purpose:target.purpose,assetId:asset.id,region:item.region,sha256:asset.sha256};
  }

  async sources(ids:z.infer<typeof citations>=[]) {
    const uses=new Map<string,Revision['inputs'][number]>(),instances:string[]=[];
    for (const target of ids) {
      const item=unique(this.known.filter(i=>i.revisionId && i.kind!=='attachment' && (i.revisionId===target || i.refKey===target)));
      if (uses.has(item.refKey)) continue;
      if (item.instanceId) instances.push(item.instanceId);
      const asset=item.assetId || item.fileId ? await this.freeze(item) : undefined;
      uses.set(item.refKey,{revisionId:item.revisionId!,purpose:item.purpose || 'source',intent:'sourced_from',
        media:asset ? [{assetId:asset.id,region:item.region,scope:item.scope}] : undefined});
    }
    // A preview supplies the purpose of that use. Keep every other source, even on the same revision.
    const refs=(previews?:ReadonlySet<string>)=>{
      const inputs=mergeSources([...uses].flatMap(([key,ref])=>previews?.has(key)?[]:[ref]));
      const ids=new Set(inputs.flatMap(i=>i.media?.map(m=>m.assetId)??[]));
      return {inputs,assets:[...ids].map(assetId=>({assetId,role:'source'}))};
    };
    return {instances,refs};
  }
}
