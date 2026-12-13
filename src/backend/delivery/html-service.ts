import { randomUUID } from 'node:crypto';
import { deliveryMime, htmlGroup, HTML_DELIVERY_BYTES, HTML_SOURCE_CHARS } from '../../shared/deliverables';
import { mergeSources, externalInputs, type CanvasPoint, type MemoryProvenance, type ProjectRequest,
  type Revision, type SelectionIdentity, type WorkspaceAction } from '../../shared/projects';
import type { Source } from '../../shared/assets';
import type { AssetService } from '../assets/service';
import { readFixedBytes } from '../assets/stable-copy';
import type { ProjectService } from '../projects/service';
import { ProjectError } from '../storage/database';
import { deliveryLanding } from '../workspace/delivery';
import { authoredHtml, htmlTextBlocks, prepareHtml, replaceHtmlText } from './html-document';

type Project = ReturnType<ProjectService['context']>;
type Identity = Omit<SelectionIdentity,'projectId'>;
type Attachment = { path: string; source: Source; sha256?: string; revisionId?:string; purpose?:string };
export type HtmlTarget = Identity & { expectedRowVersion: number };

function selected(p:Project, input:Identity) {
  const object=p.workspace.object(input.objectId), revision=p.workspace.revision(input.revisionId);
  const instance=input.instanceId ? p.workspace.instance(input.instanceId) : undefined;
  if (!object.active || object.kind!=='deliverable' || revision.objectId!==object.id ||
      instance && (instance.removed || instance.objectId!==object.id ||
        (instance.fixedRevisionId ?? object.headRevisionId)!==revision.id))
    throw new ProjectError('conflict','交付物修订或摆放已变化。');
  return {object,revision,instance};
}

export async function readHtml(p:Project, assets:AssetService, identity:Identity) {
  const picked=selected(p,identity), manifest=htmlGroup(picked.revision);
  let total=0, html='';
  const attachments=[];
  for (const {path,assetId} of manifest) {
    const source=await assets.projectSource(p,{kind:'asset',id:assetId}), asset=source.asset!;
    if (asset.mime!==deliveryMime(path) || (total+=asset.bytes)>HTML_DELIVERY_BYTES)
      throw new ProjectError('invalid','交付稿附件类型无效或超过 64 MiB。');
    if (path==='index.html') {
      if (asset.bytes>HTML_SOURCE_CHARS*4) throw new ProjectError('invalid','此 HTML 超过可读取的正文范围。');
      const bytes=await readFixedBytes(source.path,asset);
      html=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
      if (!html.trim() || html.length>HTML_SOURCE_CHARS) throw new ProjectError('invalid','HTML 为空或超过可读取的正文范围。');
    } else attachments.push({path,assetId,mime:asset.mime,bytes:asset.bytes,sha256:asset.sha256});
  }
  const {object, instance}=selected(p,identity);
  return {...picked,html,attachments,editable:!instance?.fixedRevisionId && object.headRevisionId===picked.revision.id,
    authored: picked.revision.content.htmlDelivery ? authoredHtml(html) : html};
}

export async function saveHtml(p:Project, assets:AssetService, input:{
  title:string; html:string; attachments:Attachment[]; sources:Revision['inputs']; sourceAssets?:Revision['assets']; memoryRef?:MemoryProvenance;
  target?:HtmlTarget; sectionId?:string; point:CanvasPoint; preserveMarkup?:boolean;
}, guard:()=>void) {
  const html=input.preserveMarkup ? input.html : prepareHtml(input.html);
  const revisionId=randomUUID(), objectId=input.target?.objectId ?? randomUUID();
  const content={version:1 as const,title:input.title,text:'',htmlDelivery:1 as const};
  let instanceId=input.target?.instanceId, sectionId:string|undefined;
  const check=()=>{
    guard();
    if (p.info.saveError) throw new ProjectError('storage',p.info.saveError);
    if (!input.target) return;
    const {object,revision,instance}=selected(p,input.target);
    if (instance?.fixedRevisionId || object.headRevisionId!==revision.id || object.rowVersion!==input.target.expectedRowVersion)
      throw new ProjectError('conflict','稿件已变化或为固定历史版本，请重读当前修订，或先独立复制。');
  };
  const saved=await assets.commitDelivery(p,async (_snapshot,publish)=>{
    check();
    const areas=input.target || input.sectionId ? [] : p.db.prepare('SELECT id FROM canvas_groups WHERE delivery=1 AND removed=0 LIMIT 2').all();
    if (areas.length>1) throw new ProjectError('invalid','请选择目标交付区，或从该区的「问 AI」带入稿件要求。');
    const chosen=input.sectionId ?? (areas.length===1 ? String(areas[0].id) : undefined);
    const published=await publish(input.title,html,input.attachments);
    check();
    const refs=published.map((asset,index)=>({assetId:asset.id,role:index===0?'entry':'attachment:'+input.attachments[index-1].path}));
    const inputs:Revision['inputs']=[...input.sources];
    const assets=[...refs,...input.sourceAssets??[]];
    const previous=input.target && p.workspace.revision(input.target.revisionId);
    if (previous) {
      // Re-publishing HTML gives each retained attachment a new output asset ID.
      const kept=new Map(input.attachments.flatMap((item,index)=>item.source.kind==='asset' ?
        [[item.source.id,published[index+1].id] as const] : []));
      for (const source of externalInputs(previous.inputs)) {
        const media=source.media?.flatMap(item=>{
          const assetId=kept.get(item.assetId);
          if (assetId) return [{...item,assetId}];
          const saved=previous.assets.find(a=>a.assetId===item.assetId && a.role==='source');
          if (!saved) return [];
          if (!assets.some(a=>a.assetId===saved.assetId && a.role===saved.role)) assets.push(saved);
          return [item];
        });
        if (!source.media || media?.length) inputs.push({...source,media});
      }
    }
    input.attachments.forEach((item,index)=>{
      if (item.revisionId && item.revisionId!==previous?.id)
        inputs.push({revisionId:item.revisionId,purpose:item.purpose||'source',intent:'sourced_from',media:[{assetId:published[index+1].id}]});
    });
    const fields={objectId,revisionId,content,assets,memoryRef:input.memoryRef,inputs:mergeSources(inputs.filter(i=>i.revisionId!==previous?.id))};
    if (input.target) {
      return {actions:[{...fields,type:'edit',expectedRowVersion:input.target.expectedRowVersion}],options:{register:guard}};
    }
    instanceId=randomUUID();
    const geometry={...input.point,width:320,height:220,order:0};
    let landing: ReturnType<typeof deliveryLanding> = null;
    try { landing=chosen ? deliveryLanding(p,chosen,geometry) : null; }
    catch (error) { if (!(error instanceof ProjectError) || error.code!=='invalid') throw error; }
    if (!chosen) {
      const groupId=randomUUID();
      landing={geometry:{...geometry,x:geometry.x+20,y:geometry.y+20},
        actions:[{type:'group',groupId,kind:'section',delivery:true,title:'交付区',
          geometry:{...geometry,width:geometry.width+40,height:geometry.height+40}}]};
      sectionId=groupId;
    }
    if (landing && chosen) sectionId=chosen;
    const actions:WorkspaceAction[]=[...landing?.actions ?? [],
      {...fields,type:'create',kind:'deliverable',origin:'ai'},
      {type:'place',objectId,instanceId,geometry:landing?.geometry ?? geometry}];
    return {actions,options:{register:guard,deliveryPlacements:sectionId?new Map([[instanceId,sectionId]]):undefined}};
  }).catch(error=>{
    if (p.info.saveError && !(error instanceof ProjectError))
      throw new ProjectError('storage','稿件保存失败，请检查项目保存告警。');
    throw error;
  });
  return {...saved,objectId,revisionId,instanceId,sectionId,
    placementNote:!input.target && !sectionId ? '已保存到主画布。目标交付区已不可用或空间不足。' : undefined};
}

export async function htmlTextAction(p:Project, assets:AssetService, input:Extract<ProjectRequest,{type:'htmlText'|'saveHtmlText'}>) {
  const {object,revision,instance}=selected(p,input);
  const usable=revision.content.htmlDelivery && !instance?.fixedRevisionId && object.headRevisionId===revision.id;
  if (input.type==='htmlText' && !usable) return {htmlText:{rowVersion:object.rowVersion,blocks:[]}};
  if (!usable || input.type==='saveHtmlText' && object.rowVersion!==input.expectedRowVersion)
    throw new ProjectError('conflict','稿件已变化，或此版本不可直接改字。');
  const read=await readHtml(p,assets,input);
  if (input.type==='htmlText') return {htmlText:{rowVersion:object.rowVersion,
    blocks:htmlTextBlocks(read.html).map(({id,page,text})=>({id,page,text}))}};
  const html=replaceHtmlText(read.html,input.edits);
  const {change,undoToken,revisionId}=await saveHtml(p,assets,{
    target:input,title:revision.content.title,html,preserveMarkup:true,point:{x:0,y:0},
    sources:[],
    attachments:read.attachments.map(file=>({path:file.path,source:{kind:'asset',id:file.assetId},sha256:file.sha256}))
  },()=>{});
  return {change,undoToken,revision:p.workspace.revision(revisionId)};
}
