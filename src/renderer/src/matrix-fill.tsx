import { useText } from "./text";
import { useEffect, useRef, useState } from 'react';
import type { CanvasPoint, MatrixImage, MatrixTarget } from '../../shared/projects';
import type { ImageCard } from '../../shared/images';
import type { ModelSettings } from '../../shared/model-config';
import { dimensionLabel, matrixName } from '../../shared/matrix';
import { materialUrl, projectedMaterial } from './canvas/placement';
import { imageDefaults, ImageParams, requestImage, SlotActions } from './image-generation';

function hasMedia(image: MatrixImage) {
  const source = projectedMaterial(image);
  return !!source && (source.kind!=='file' || image.primaryFile?.status!=='missing');
}

function preferredReference(images:MatrixImage[], target:MatrixTarget) {
  const available = images.filter(image=>hasMedia(image) && matrixName(image.attributes?.route)===matrixName(target.route));
  return available.find(image=>image.attributes?.benchmark)
    ?? available.find(image=>image.visibility==='normal' && matrixName(image.attributes?.role)==='主视图')
    ?? available.find(image=>image.visibility==='normal');
}

export function MatrixFill({projectId,targets,images,defaultsFrom,settings,at,close,workPoint,onSettings,onAccepted}:{
  projectId:string;targets:MatrixTarget[];images:MatrixImage[];defaultsFrom:MatrixImage[];settings:ModelSettings|null;
  at?:{x:number;y:number};close:()=>void;workPoint:()=>CanvasPoint|undefined;onSettings:()=>void;onAccepted:(text:string)=>void;
}) {
  const t = useText();
  const [entries,setEntries] = useState(()=>targets.map(target=>({
    operationId:crypto.randomUUID(),target,reference:preferredReference(defaultsFrom,target),skip:false,error:''
  })));
  const [proofs,setProofs] = useState<Record<string,{image:MatrixImage;sha256:string|null}>>({});
  const [prompt,setPrompt] = useState(''), [parameters,change] = useState(()=>imageDefaults(settings));
  const [busy,setBusy] = useState(false), [error,setError] = useState('');
  const lock = useRef(false);
  const options = images.filter(hasMedia);
  const unchanged = (reference?:MatrixImage) => reference && options.some(image=>image.objectId===reference.objectId && image.headRevisionId===reference.headRevisionId);
  const fileSource = (entry:typeof entries[number]) => entry.reference && projectedMaterial(entry.reference)?.kind==='file';
  const proof = (entry:typeof entries[number]) => proofs[entry.operationId]?.image===entry.reference ? proofs[entry.operationId] : undefined;
  const eligible = entries.filter(entry=>!entry.skip && unchanged(entry.reference) && (!fileSource(entry) || proof(entry)?.sha256));
  const verifying = entries.some(entry=>!entry.skip && unchanged(entry.reference) && fileSource(entry) && !proof(entry));
  useEffect(()=>{
    let live = true;
    for (const {operationId,reference,skip} of entries) {
      const source = reference && projectedMaterial(reference);
      if (!reference || source?.kind!=='file' || skip) continue;
      void window.morpho.asset({type:'fileVersion',projectId,fileId:source.id}).then(result=>
        result.ok ? result.value.fileVersion?.current?.sha256 ?? null : null
      ).catch(()=>null).then(sha256=>{
        if (live) setProofs(old=>({...old,[operationId]:{image:reference,sha256}}));
      });
    }
    return ()=>{live=false;};
  },[entries,projectId]);
  const model = settings?.config.models.find(model=>model.id===parameters.profileId);
  const credential = model && settings?.credentials[model.providerId];
  const compatible = model?.kind==='image' && model.edits && (model.maxReferences===null || model.maxReferences>=1) &&
    (credential==='saved' || credential==='temporary') && model.ratios.includes(parameters.ratio) && model.resolutions.includes(parameters.resolution);
  const update = (id:string,change:Partial<typeof entries[number]>) =>
    setEntries(old=>old.map(entry=>entry.operationId===id ? {...entry,...change,error:''} : entry));
  return <form className="m-matrix-panel m-matrix-fill" style={at?{left:at.x,top:at.y}:undefined} aria-label={t("矩阵补图")}
    onSubmit={async event=>{
      event.preventDefault();
      if (lock.current || verifying || !eligible.length || !compatible) return;
      lock.current = true;setBusy(true);setError('');
      try {
        const result = await requestImage({type:'fillMatrix',projectId,prompt,parameters,workPoint:workPoint(),
          entries:eligible.map(entry=>({operationId:entry.operationId,target:entry.target,reference:{
            objectId:entry.reference!.objectId,revisionId:entry.reference!.headRevisionId,
            fileSha256:proof(entry)?.sha256 ?? undefined
          }}))});
        if (result.kind!=='matrixSubmitted') throw new Error('未收到补图回执。');
        const receipts = new Map(result.entries.map(entry=>[entry.operationId,entry.error]));
        const accepted = result.entries.filter(entry=>!entry.error).length;
        if (accepted) onAccepted(`已接收 ${accepted} 格 · ${accepted*parameters.count} 张`);
        const remaining = entries.filter(entry=>!receipts.has(entry.operationId) || receipts.get(entry.operationId)!==null)
          .map(entry=>({...entry,error:receipts.get(entry.operationId) ?? ''}));
        if (remaining.some(entry=>entry.error)) setEntries(remaining);
        else close();
      } catch (error) {setError(error instanceof Error ? error.message : String(error));}
      finally {lock.current=false;setBusy(false);}
    }}>
    <header><strong>{targets.length===1?t("补图"):t("批量补图")}</strong><button type="button" disabled={busy} onClick={close}>{t("关闭")}</button></header>
    <fieldset disabled={busy}>
      <div className="m-matrix-fill-targets">
        {entries.map(entry=>{
          const {target,reference,operationId} = entry;
          const source = reference && materialUrl(projectId,projectedMaterial(reference),'thumb');
          const version = proof(entry);
          return <div key={operationId} className="m-matrix-fill-target">
            {source && (!fileSource(entry) || version?.sha256) && <img src={version?.sha256?source+'?v='+version.sha256:source} alt="" />}
            <label>{target.route} · {dimensionLabel[target.dimension]}「{target.column}」
              <select aria-label={t("{0} · {1} 参考图", (target.route), (target.column))} value={unchanged(reference)?reference!.objectId:''}
                onChange={event=>update(operationId,{reference:options.find(image=>image.objectId===event.target.value)})}>
                <option value="">{reference?t("来源已变化，请重新选择"):t("添加参考图")}</option>
                {options.map(image=><option key={image.objectId} value={image.objectId}>
                  {image.attributes?.route ? image.attributes.route+' · ' : ''}{image.title || t("图片")}
                </option>)}
              </select>
            </label>
            {targets.length>1 && <label><input type="checkbox" checked={entry.skip}
              onChange={event=>update(operationId,{skip:event.target.checked})}/> {' '}{t("跳过")}</label>}
            {fileSource(entry) && !entry.skip && (!version ? <small>{t("正在核对参考文件…")}</small> :
              !version.sha256 && <small>{t("参考文件不可读取，请重新选择。")}</small>)}
            {entry.error && <small role="alert">{entry.error}</small>}
          </div>;
        })}
      </div>
      <textarea aria-label={t("补充生成指令")} placeholder={t("补充生成指令")} maxLength={8000} value={prompt} onChange={event=>setPrompt(event.target.value)}/>
      <details><summary>{t("生成参数 · 每格")}{' '} {parameters.count} {' '}{t("张")}</summary>
        <ImageParams settings={settings} value={parameters} change={change}/>
      </details>
    </fieldset>
    {!compatible && <small>{t("请选择已配置且支持参考图的图像模型。")}{' '} <button type="button" onClick={onSettings}>{t("配置模型")}</button></small>}
    {eligible.length<entries.length && <small>{entries.length-eligible.length} {' '}{t("格将跳过（未选择有效参考图或已勾选跳过）")}</small>}
    {error && <small role="alert">{error}</small>}
    <button type="submit" disabled={busy || verifying || !compatible || !eligible.length ||
      !Number.isInteger(parameters.count) || parameters.count<1 || parameters.count>16}>{t("生成")}{' '} {eligible.length*parameters.count} {' '}{t("张")}</button>
  </form>;
}

export function matrixTaskStatus(card:ImageCard) {
  const saved = card.slots.filter(slot=>slot.attempts.some(attempt=>attempt.saved)).length;
  const errors = card.slots.filter(slot=>slot.error || slot.attempts.at(-1)?.error || slot.attempts.at(-1)?.remote==='failed').length;
  const cancelled = card.slots.filter(slot=>slot.cancelled).length;
  return [`${saved}/${card.slots.length} 已保存`,errors?`${errors} 待处理`:'',cancelled?`${cancelled} 已取消`:''].filter(Boolean).join(' · ');
}

export function MatrixTask({projectId,card,missing,changed,workPoint,onLocate}:{
  projectId:string;card:ImageCard;missing:boolean;changed:boolean;workPoint:()=>CanvasPoint|undefined;
  onLocate:(objectId:string,assetId?:string,preview?:boolean)=>void;
}) {
  const t = useText();
  const target = card.plan.matrix!;
  return <article className="m-matrix-task">
    <strong>{target.route} · {target.column}</strong> <small>{matrixTaskStatus(card)}</small>
    {card.archived && <small>{t("原项目只读任务")}</small>}
    {missing ? <small>{t("目标行列已移除。保存的结果仍可在主画布或资料中找到，缺失分类进入待归位。")}</small> :
      changed && <small>{t("目标已改名。结果按当前行列名称归位。")}</small>}
    {card.slots.map(slot=><SlotActions key={slot.id} projectId={projectId} card={card} slot={slot} getWorkPoint={workPoint} onLocate={onLocate}/>)}
  </article>;
}
