import { useCallback, useEffect, useRef, useState } from 'react';
import { presentationSubject } from '../../../shared/canvas-placement';
import type { CanvasProjection, PresentationSteps, PresentationTarget } from '../../../shared/projects';
import type { UsageReport } from '../../../shared/model-config';
import { resolveNodeMediaUrl } from './placement';

export function usePresentationOrder(projectId:string,ready:boolean,message:(text:string)=>void) {
  const [steps,setSteps]=useState<PresentationSteps>([]),[loaded,setLoaded]=useState(false);
  const [error,setError]=useState('');
  const pending=useRef<PresentationSteps|null>(null),timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const tail=useRef<Promise<void>>(Promise.resolve());
  const load=useCallback(async()=>{
    try {
      const result=await window.morpho.project({type:'presentation',projectId});
      if(!result.ok)throw new Error(result.error.message);
      setSteps(result.value.presentation??[]);
      setLoaded(true);setError('');
    } catch(error) {setError(String(error));}
  },[projectId]);
  useEffect(()=>{if(ready&&!loaded)void load();},[ready,loaded,load]);
  const flush=useCallback(()=>{
    clearTimeout(timer.current);
    const next=tail.current.catch(()=>{}).then(async()=>{
      const snapshot=pending.current;
      if(!snapshot)return;
      try {
        const result=await window.morpho.project({type:'presentation',projectId,steps:snapshot});
        if(!result.ok)throw new Error(result.error.message);
        if(pending.current===snapshot)pending.current=null;
        setError('');
      } catch(error) {
        setError('演示顺序保存失败 · '+String(error));
        throw error;
      }
    });
    tail.current=next;return next;
  },[projectId]);
  const change=(next:PresentationSteps)=>{
    if(!loaded)return;
    if(next.length>256){message('每套演示最多 256 个步骤。');return;}
    pending.current=next;setSteps(next);
    clearTimeout(timer.current);
    timer.current=setTimeout(()=>void flush().catch(error=>message(String(error))),230);
  };
  useEffect(()=>()=>clearTimeout(timer.current),[]);
  return {steps,loaded,error,change,load,flush};
}

export function PresentationControls({mode,steps,index,canvas,projectId,nonce,orderError,retry,
  loading,change,start,jump,free,edit,exit,suggestion,suggest,cancel,apply,discard,usage}:{
  mode:'compose'|'play'|'free';steps:PresentationSteps;index:number;canvas:CanvasProjection;projectId:string;nonce:number;
  orderError:string;loading:boolean;retry:()=>void;change:(steps:PresentationSteps)=>void;start:()=>void;
  jump:(index:number)=>void;free:()=>void;edit:()=>void;exit:()=>void;
  suggestion:boolean;suggest:()=>void;cancel?:()=>void;apply:()=>void;discard:()=>void;usage?:UsageReport|null;
}) {
  const drag=useRef<string|null>(null),[showSteps,setShowSteps]=useState(false);
  const subject=(target:PresentationTarget)=>presentationSubject(canvas,target);
  const current=steps[index], active=current&&subject(current.target);
  function reorder(from:string,to:number) {
    const source=steps.findIndex(step=>step.id===from);
    if(source<0||source===to||to<0||to>=steps.length)return;
    const next=steps.slice(),[item]=next.splice(source,1);
    next.splice(to,0,item);change(next);
  }
  function thumbnail(target:PresentationTarget) {
    const item=subject(target)?.node;
    const url=item&&(item.kind==='image'||item.kind==='document')&&resolveNodeMediaUrl(projectId,item,'thumb',1,nonce);
    return url ? <img src={url} alt="" loading="lazy"/> : <span className="m-presentation-thumb" aria-hidden="true">
      {target.kind==='section'?'▱':item?'▤':'–'}</span>;
  }
  return <div className={'m-presentation-controls '+mode} aria-label={mode==='compose'?'演示编排':'演示控制'}>
    {mode==='compose'?<>
      <header><strong>{suggestion?'AI 建议顺序':'演示编排'}</strong><button onClick={exit}>退出编排</button></header>
      {loading&&!orderError&&<p role="status">正在读取演示顺序…</p>}
      {orderError&&<p role="alert">{orderError} <button onClick={retry}>重试</button></p>}
      <p>点击画布对象或分区增减步骤，拖动缩略项重排。</p>
      <ol className="m-presentation-order">
        {steps.map((step,i)=>{
          const item=subject(step.target);
          return <li key={step.id} onDragOver={event=>{if(drag.current)event.preventDefault();}}
            onDrop={event=>{event.preventDefault();if(drag.current)reorder(drag.current,i);drag.current=null;}}>
            <div className="m-presentation-step" draggable onDragStart={event=>{
              drag.current=step.id;event.dataTransfer.setData('text/plain',step.id);event.dataTransfer.effectAllowed='move';
            }} onDragEnd={()=>{drag.current=null;}}>
              <span className="m-step-number">{i+1}</span>{thumbnail(step.target)}
              <button onClick={()=>jump(i)} disabled={!item}>{item?.title||'步骤不可定位'}</button>
              <button aria-label={`上移步骤 ${i+1}`} disabled={i===0} onClick={()=>reorder(step.id,i-1)}>↑</button>
              <button aria-label={`下移步骤 ${i+1}`} disabled={i===steps.length-1} onClick={()=>reorder(step.id,i+1)}>↓</button>
              <button aria-label={`移除步骤 ${i+1}`} onClick={()=>change(steps.filter(other=>other.id!==step.id))}>×</button>
            </div>
            <input aria-label={`步骤 ${i+1} 提词`} placeholder="可选提词" maxLength={240} value={step.cue}
              onChange={event=>change(steps.map(other=>other.id===step.id?{...step,cue:event.target.value}:other))}/>
          </li>;
        })}
      </ol>
      {suggestion&&usage&&<small>模型用量 · 输入 {usage.input??'未报告'} · 输出 {usage.output??'未报告'}</small>}
      <div className="actions">
        {suggestion ? <><button onClick={discard}>保留原编排</button><button disabled={!steps.length||steps.some(step=>!subject(step.target))} onClick={apply}>采用此建议</button></> :
          <>{cancel?<button onClick={cancel}>取消生成建议</button>:<button disabled={loading} onClick={suggest}>AI 建议顺序</button>}
            <button disabled={loading||!steps.length} className="m-btn-primary" onClick={start}>开始演示</button></>}
      </div>
    </>:<>
      <div className="m-presentation-caption" aria-live="polite">
        <strong>{active ? active.title||'未命名' : '此步骤不可定位'}</strong>
        {current?.cue&&<span>{current.cue}</span>}
      </div>
      {showSteps&&<div className="m-presentation-jumps" aria-label="跳到步骤">{steps.map((step,i)=>
        <button key={step.id} aria-current={index===i?'step':undefined} onClick={()=>{jump(i);setShowSteps(false);}}>
          {thumbnail(step.target)}<span>{i+1} · {subject(step.target)?.title||'不可定位'}</span></button>)}</div>}
      <div className="actions">
        {mode==='play'&&<button aria-label="上一步" disabled={index===0} onClick={()=>jump(index-1)}>←</button>}
        <button aria-expanded={showSteps} onClick={()=>setShowSteps(value=>!value)}>{index+1} / {steps.length}</button>
        {mode==='play'&&<button aria-label="下一步" disabled={index===steps.length-1} onClick={()=>jump(index+1)}>→</button>}
        <button onClick={free}>{mode==='free'?'返回演示':'自由查看'}</button>
        <button onClick={edit}>编排</button><button onClick={exit}>退出演示</button>
      </div>
    </>}
  </div>;
}
