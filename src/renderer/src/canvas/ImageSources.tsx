import { useEffect, useState } from 'react';
import type { ObjectDetails, Revision } from '../../../shared/projects';
import type { ImageNote } from '../../../shared/image-edit';
import { useText } from '../text';
import { materialUrl } from './placement';

type Original = NonNullable<NonNullable<ObjectDetails['generation']>['original']>;

function originalOf(revision:Revision) {
  const edit=revision.content.imageEdit;
  const assetId=revision.assets.find(a=>a.role==='edit-root')?.assetId;
  if (edit && assetId) return {revisionId:revision.id,assetId,notes:edit.notes};
}

function OriginalView({projectId,item,label}:{projectId:string;item:Original;label:string}) {
  const t=useText(), {assetId,revisionId,region,notes}=item;
  const [open,setOpen]=useState(false);
  const [failed,setFailed]=useState(false);
  const [size,setSize]=useState<{width:number;height:number}>();
  const source={kind:'asset' as const,id:assetId};
  const marker=size && Math.max(size.width,size.height)*0.018;
  const noteLabel=(note:ImageNote)=>t("批注")+' '+note.number+' · '+note.text;
  return <div>
    <button disabled={failed} onClick={()=>setOpen(true)}>
      <img src={materialUrl(projectId,source,'thumb')!} width="56" alt="" onError={()=>setFailed(true)}/>
      {label}
    </button>
    {failed && <span role="status">{t("原图不可用。")}</span>}
    {region && <p>{t("局部来源区域 · (")}{region.x}, {region.y}) · {region.width} × {region.height} px</p>}
    {open && <dialog aria-label={label} data-revision-id={revisionId} ref={el=>{if(el&&!el.open)el.showModal();}}
      onClose={()=>setOpen(false)} onKeyDown={event=>event.stopPropagation()}>
      <header>{label} · {revisionId} <form method="dialog"><button>{t("关闭")}</button></form></header>
      {failed ? <p role="alert">{t("原图不可用。")}</p> :
        <div style={{position:'relative',width:'fit-content'}}>
          <img alt={t("原图")} style={{display:'block',maxWidth:'80vw',maxHeight:'65vh'}}
            src={materialUrl(projectId,source,'original')!} onError={()=>setFailed(true)}
            onLoad={e=>setSize({width:e.currentTarget.naturalWidth,height:e.currentTarget.naturalHeight})}/>
          {size && marker && <svg viewBox={`0 0 ${size.width} ${size.height}`} style={{position:'absolute',inset:0,width:'100%',height:'100%'}}>
            {region && <rect {...region} stroke="#e85c12" strokeWidth={marker/4} fill="#ff8a0026"/>}
            {notes?.map(note=><g key={note.id}>
              <title>{noteLabel(note)}</title>
              {note.area && <rect {...note.area} stroke="#1264c4" strokeWidth={marker/5} fill="#1264c422"/>}
              <circle cx={note.at.x} cy={note.at.y} r={marker} fill="#1264c4" stroke="white" strokeWidth={marker/8}/>
              <text x={note.at.x} y={note.at.y} textAnchor="middle" dominantBaseline="central" fontSize={marker} fill="white">{note.number}</text>
            </g>)}
          </svg>}
        </div>}
      {notes?.map(note=><p key={note.id}>{noteLabel(note)} · ({note.at.x}, {note.at.y})</p>)}
    </dialog>}
  </div>;
}

export function ImageSources({projectId,data}:{projectId:string;data:ObjectDetails}) {
  const t=useText(),{revision,generation}=data;
  const edit=revision.content.imageEdit, crop=edit?.extracted;
  const from=crop && revision.inputs.find(i=>i.intent==='cropped_from');
  const original=generation?.original;
  const sources=revision.inputs.flatMap(i=>i.intent==='sourced_from' &&
    data.upstream.some(r=>r.revisionId===i.revisionId && r.kind==='image')
    ? i.media?.map(m=>({...m,revisionId:i.revisionId,purpose:i.purpose})) ?? [] : []);
  const [upstream,setUpstream]=useState<Revision>();
  useEffect(()=>{
    if (!from) return;
    let active=true;
    void window.morpho.project({type:'revision',projectId,revisionId:from.revisionId})
      .then(result=>{if(active && result.ok)setUpstream(result.value.revision);})
      .catch(()=>{if(active)setUpstream(undefined);});
    return ()=>{active=false;};
  },[projectId,from]);
  const parent=upstream && upstream.id===from?.revisionId ? originalOf(upstream) : undefined;
  const root=from?.media?.[0]?.assetId ?? parent?.assetId;
  const own=originalOf(revision);
  return <>
    {crop && (from && root ? <OriginalView key={root} projectId={projectId} label={t("定位原图")}
      item={{assetId:root,revisionId:from.revisionId,region:crop,notes:parent?.notes}}/> :
      <p>{t("局部来源区域 · (")}{crop.x}, {crop.y}) · {crop.width} × {crop.height} px · {t("原图不可用。")}</p>)}
    {!!own?.notes.length && <OriginalView projectId={projectId} item={own} label={t("查看原图批注")}/>}
    {own?.notes.map(note=><p key={note.id}>{t("批注")} {note.number} · {note.text}</p>)}
    {original && <OriginalView projectId={projectId} item={original} label={t("查看编辑原图及批注")}/>}
    {(generation?.references??sources).map((ref,index)=><OriginalView key={index} projectId={projectId} item={ref}
      label={t("参考图 {0}",index+1)+' · '+ref.purpose}/>)}
  </>;
}
