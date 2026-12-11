import { useEffect, useState } from 'react';
import type { CanvasGroup, CanvasNodeProjection, DeliveryIdentity, DeliveryTarget, ProjectValue, WorkspaceAction } from '../../../shared/projects';
import { ProjectDialog } from '../project-dialog';

export const deliveryIdentity=(node:CanvasNodeProjection):DeliveryIdentity=>({
  objectId:node.objectId,revisionId:node.revisionId,instanceId:node.instanceId,instanceVersion:node.instanceRowVersion
});

export function JoinDeliveryDialog({groups, count, submit, close}:{
  groups:CanvasGroup[];count:number;submit:(target:Pick<CanvasGroup,'id'|'rowVersion'>|null)=>Promise<boolean>;close:()=>void;
}) {
  const [id,setId]=useState(groups[0]?.id??''),[busy,setBusy]=useState(false);
  const target=groups.find(group=>group.id===id);
  return <ProjectDialog title="加入交付区" onCancel={()=>{if(!busy)close();}}>
    <p>将 {count} 项素材按当前选用版本加入。</p>
    <label>目标交付区 <select value={id} disabled={busy} onChange={event=>setId(event.target.value)}>
      {groups.map(group=><option key={group.id} value={group.id}>{group.title}</option>)}
      <option value="">新建交付区</option>
    </select></label>
    <div className="actions"><button disabled={busy} onClick={close}>取消</button>
      <button disabled={busy || !!id&&!target} onClick={async()=>{
        setBusy(true);
        try {if(await submit(target??null))close();} finally {setBusy(false);}
      }}>{busy?'正在固定素材…':'加入'}</button></div>
  </ProjectDialog>;
}

export function DeliveryVersion({projectId,node,mediaNonce,sourceHead,message}:{
  projectId:string;node:CanvasNodeProjection;mediaNonce?:number;sourceHead?:string;message:(text:string)=>void
}) {
  const [version,setVersion]=useState<ProjectValue['deliveryVersion']>();
  const [busy,setBusy]=useState(false),[check,refresh]=useState(0);
  const {objectId,revisionId,objectRowVersion}=node;
  useEffect(()=>{
    let active=true;
    setVersion(undefined);
    void window.morpho.project({type:'deliveryVersion',projectId,objectId,revisionId})
      .then(result=>{if(active)setVersion(result.ok?result.value.deliveryVersion:{state:'unavailable'});})
      .catch(()=>{if(active)setVersion({state:'unavailable'});});
    return ()=>{active=false;};
  },[projectId,objectId,revisionId,check,mediaNonce,sourceHead]);
  return <div className="m-delivery-version">
    <small>{version?.state==='newer'?'有新版':version?.state==='current'?'已采用当前来源版本':
      version?.state==='unavailable'?'来源当前不可用':'正在检查来源版本…'}</small>
    {version?.state==='newer' && <button disabled={busy} onClick={async()=>{
      if(!version.revisionId)return;
      setBusy(true);
      try {
        const result=await window.morpho.project({type:'adoptDelivery',projectId,objectId,expectedRowVersion:objectRowVersion,
          sourceRevisionId:version.revisionId,sha256:version.sha256});
        if(!result.ok)throw new Error(result.error.message);
        message('已采用新版，原选用版本仍可从修订历史查看。');
      } catch(error){message(String(error));}
      finally {setBusy(false);refresh(count=>count+1);}
    }}>采用新版</button>}
    <button disabled={busy} onClick={()=>refresh(value=>value+1)}>检查新版</button>
  </div>;
}

export type DeliveryJoin = {target:DeliveryTarget;items:DeliveryIdentity[]};
export type DeliveryMove = Extract<WorkspaceAction,{type:'layout'}>;
