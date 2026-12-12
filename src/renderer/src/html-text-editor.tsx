import { useText } from "./text";
import { useEffect, useState } from 'react';
import type { ProjectValue, SelectionIdentity } from '../../shared/projects';
import { ProjectDialog } from './project-dialog';

export function HtmlTextEditor({target,close,ask,saved,saveError,onDirty}:{
  onDirty: (dirty: boolean) => void;
  target:SelectionIdentity;
  close:()=>void;
  ask:()=>void;
  saved:(revisionId:string)=>void;
  saveError:(message:string)=>void;
}) {
  const t = useText();
  const [source,setSource]=useState<ProjectValue['htmlText']>();
  const [values,setValues]=useState<Record<string,string>>({});
  const [error,setError]=useState('');
  const [saving,setSaving]=useState(false);
  useEffect(()=>{
    let live=true;
    void window.morpho.project({type:'htmlText',...target}).then(result=>{
      if (!live) return;
      if (!result.ok || !result.value.htmlText) throw new Error(result.ok?'未能打开文字编辑。':result.error.message);
      setSource(result.value.htmlText);
    }).catch(e=>{if(live)setError(String(e));});
    return ()=>{live=false;};
  },[target]);
  const edits=source?.blocks.flatMap(block=>values[block.id]!==undefined && values[block.id]!==block.text
    ? [{id:block.id,text:values[block.id]}] : []) ?? [];
  const dirty = edits.length > 0;
  useEffect(() => { onDirty(dirty); return () => onDirty(false); }, [dirty, onDirty]);
  async function save() {
    if (!source || saving || !edits.length) return;
    setSaving(true);
    setError('');
    try {
      const result=await window.morpho.project({type:'saveHtmlText',...target,expectedRowVersion:source.rowVersion,edits});
      if (!result.ok) {
        if (result.error.code==='storage') saveError(result.error.message);
        setError(result.error.message);
      } else if (result.value.revision) saved(result.value.revision.id);
      else setError(t("未收到新修订。"));
    } catch (e) {setError(String(e));}
    finally {setSaving(false);}
  }
  return <ProjectDialog title={t("修改交付稿文字")} onCancel={()=>{if(!saving)close();}}>
    <form onSubmit={e=>{e.preventDefault();void save();}}>
      {error && <p role="alert">{error}</p>}
      {!source && !error && <p role="status">{t("读取文字…")}</p>}
      {source && !source.blocks.length && <p>{t("此版本没有可直接修改的文字块。可以把所选稿件带入会话。")}</p>}
      <div style={{maxHeight:'55vh',overflow:'auto'}}>
        {source?.blocks.map((block,index)=><label key={block.id} className="m-label">
          <span>{t("第")}{' '} {block.page} {' '}{t("页 · 文字")}{' '} {index+1}</span>
          <textarea rows={3} value={values[block.id]??block.text} maxLength={4000} disabled={saving}
            onChange={e=>{const value=e.target.value;setValues(prev=>({...prev,[block.id]:value}));}}/>
        </label>)}
      </div>
      <div className="actions">
        {source?.blocks.length ? <button disabled={saving||!edits.length||edits.some(edit=>!edit.text.trim())}>{t("保存新修订")}</button> : null}
        <button type="button" disabled={saving} onClick={ask}>{t("问 AI 修改")}</button>
        <button type="button" disabled={saving} onClick={close}>{t("取消")}</button>
      </div>
    </form>
  </ProjectDialog>;
}
