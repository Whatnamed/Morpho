import { useAppLocale, useText } from "./text";
import { useEffect, useState } from 'react';
import type { MemoryResult, MemoryRevisionInfo } from '../../shared/memory';

type Revision = NonNullable<Extract<MemoryResult,{ok:true}>['value']['revision']>;
export function EvolutionMemory({projectId,id,onClose,onEdit,onSource}:{
  projectId:string;id:string;onClose:()=>void;onEdit:()=>void;onSource:(info:MemoryRevisionInfo)=>void;
}) {
  const t = useText();
  const locale = useAppLocale();
  const [revision,setRevision] = useState<Revision>(), [error,setError] = useState('');
  useEffect(()=>{
    let live=true;
    void window.morpho.memory({type:'revision',projectId,revisionId:id}).then(result=>{
      if (!live) return;
      if (result.ok) setRevision(result.value.revision); else setError(result.error.message);
    }).catch(error=>{if(live)setError(String(error));});
    return ()=>{live=false;};
  },[projectId,id]);
  const info=revision?.info;
  return <aside className="m-evolution-memory" aria-label={t("历史记忆正文")} data-focus-panel>
    <header><strong>{t("项目记忆")}{' '} {info ? 'v'+info.version : ''}</strong><button onClick={onClose}>{t("关闭历史记忆")}</button></header>
    {error&&<p role="alert">{error}</p>}
    {info&&<>
      <p>{new Date(info.createdAt).toLocaleString(locale)} · {info.summary}</p>
      {info.sourceSessionId&&<>
        {revision.sourceAvailable ? <button onClick={()=>onSource(info)}>{t("定位来源会话")}</button> : <p>{t("来源会话正文已不可用。")}</p>}
        {info.sourceExcerpt&&<blockquote>{info.sourceExcerpt}</blockquote>}
      </>}
      <pre>{revision.content || t("（此版本内容为空）")}</pre>
    </>}
    <button onClick={onEdit}>{t("打开当前项目记忆")}</button>
  </aside>;
}
