import { useText } from "./text";
import { useEffect, useState } from 'react';
import type { ProjectValue, SelectionIdentity } from '../../shared/projects';
import { ProjectDialog } from './project-dialog';

type Source = NonNullable<ProjectValue['htmlText']>;
export type HtmlDraft = { target: SelectionIdentity; source: Source; values: Record<string,string> };

export function HtmlTextEditor({target,close,ask,saved,draft,change,savingChanged}:{
  draft?: HtmlDraft;
  change: (draft?: HtmlDraft) => void;
  savingChanged: (saving: boolean) => void;
  target:SelectionIdentity;
  close:()=>void;
  ask:()=>boolean;
  saved:(revisionId:string,ask:boolean)=>void;
}) {
  const t = useText();
  const [current,setCurrent]=useState<Source>();
  const [leave,setLeave]=useState<'cancel'|'ask'>();
  const source = draft?.source ?? current;
  const values = draft?.values ?? {};
  const conflict = draft && current && (current.rowVersion !== source?.rowVersion ||
    JSON.stringify(current.blocks) !== JSON.stringify(source?.blocks));
  const [error,setError]=useState('');
  const [saving,setSaving]=useState(false);
  useEffect(()=>{
    let live=true;
    void window.morpho.project({type:'htmlText',...target}).then(result=>{
      if (!live) return;
      if (!result.ok || !result.value.htmlText) throw new Error(result.ok?'未能打开文字编辑。':result.error.message);
      setCurrent(result.value.htmlText);
    }).catch(e=>{if(live)setError(String(e));});
    return ()=>{live=false;};
  },[target]);
  const edits=source?.blocks.flatMap(block=>values[block.id]!==undefined && values[block.id]!==block.text
    ? [{id:block.id,text:values[block.id]}] : []) ?? [];
  const dirty = edits.length > 0;
  function exit(action: 'cancel'|'ask') {
    if (saving) return;
    if (dirty) setLeave(action);
    else if (action === 'cancel' || ask()) close();
  }
  async function save() {
    if (!source || !current || conflict || saving || !edits.length) return;
    savingChanged(true);
    setSaving(true);
    setError('');
    try {
      const result=await window.morpho.project({type:'saveHtmlText',...target,expectedRowVersion:source.rowVersion,edits});
      if (!result.ok) {
        setError(result.error.message);
      } else if (result.value.revision) saved(result.value.revision.id,leave==='ask');
      else setError(t("未收到新修订。"));
    } catch {setError(t("未确认保存结果，请重新打开交付稿核对最新文字。"));}
    finally {savingChanged(false); setSaving(false);}
  }
  return <ProjectDialog title={t("修改交付稿文字")} onCancel={()=>{if (leave) setLeave(undefined); else exit('cancel');}}>
    <form onSubmit={e=>{e.preventDefault();void save();}}>
      {draft && (conflict || error || !current) && <p role="alert">{t("保留了原修订的文字。请核对最新稿件，未自动提交。")}</p>}
      {error && <p role="alert">{error}</p>}
      {saving && <p role="status">{t("正在保存新修订…")}</p>}
      {!source && !error && <p role="status">{t("读取文字…")}</p>}
      {source && !source.blocks.length && <p>{t("此版本没有可直接修改的文字块。可以把所选稿件带入会话。")}</p>}
      <div style={{maxHeight:'55vh',overflow:'auto'}}>
        {source?.blocks.map((block,index)=><label key={block.id} className="m-label">
          <span>{t("第 {0} 页 · 文字 {1}", block.page, index + 1)}</span>
          <textarea rows={3} value={values[block.id]??block.text} maxLength={4000} disabled={saving} readOnly={!current || !!conflict || !!leave}
            onChange={e=>{
              const next={...values};
              if(e.target.value===block.text) delete next[block.id];
              else next[block.id]=e.target.value;
              change(Object.keys(next).length ? {target,source,values:next} : undefined);
            }}/>
        </label>)}
      </div>
      {leave && <p>{leave==='ask' ? t("只带入已保存的修订，不会发送未提交文字。") : t("文字尚未保存。")}</p>}
      <div className="actions">
        {source?.blocks.length ? <button disabled={saving||!current||!!conflict||!edits.length||edits.some(edit=>!edit.text.trim())}>{leave==='ask'?t("保存新修订并带入"):t("保存新修订")}</button> : null}
        {leave ? <>
          <button type="button" disabled={saving} onClick={()=>{if(leave==='cancel'||ask()) close();}}>
            {leave==='ask'?t("放弃修改并带入原修订"):t("放弃修改")}</button>
          <button type="button" disabled={saving} onClick={()=>setLeave(undefined)}>{t("继续编辑")}</button>
        </> : <>
          <button type="button" disabled={saving} onClick={()=>exit('ask')}>{t("问 AI 修改")}</button>
          <button type="button" disabled={saving} onClick={()=>exit('cancel')}>{t("取消")}</button>
        </>}
      </div>
    </form>
  </ProjectDialog>;
}
