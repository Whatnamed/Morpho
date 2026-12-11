import { useCallback, useEffect, useRef, useState } from 'react';
import type { MatrixCommand, MatrixProjection, MatrixViewState } from '../../shared/projects';
import { initialMatrixView } from '../../shared/matrix';

export function useMatrix(projectId:string, ready:boolean, active:boolean, message:(text:string)=>void) {
  const [data,setData] = useState<MatrixProjection>();
  const [state,setState] = useState(initialMatrixView);
  const [loaded,setLoaded] = useState(false);
  const stateRef = useRef(state), lastSaved = useRef<MatrixViewState>(undefined), serial = useRef(0);
  const patch = useCallback((update:(old:MatrixViewState)=>MatrixViewState)=>{
    stateRef.current = update(stateRef.current);
    setState(stateRef.current);
  },[]);
  const refresh = useCallback(async ()=>{
    const seq = ++serial.current;
    try {
      const result = await window.morpho.project({type:'matrix',projectId});
      if (seq!==serial.current) return;
      if (!result.ok) throw new Error(result.error.message);
      if (!lastSaved.current) {
        lastSaved.current = result.value.matrixView ?? initialMatrixView;
        if (stateRef.current===initialMatrixView) patch(()=>lastSaved.current!);
        setLoaded(true);
      }
      setData(result.value.matrix);
    } catch (error) { if (seq===serial.current) message(String(error)); }
  },[projectId,message,patch]);
  useEffect(()=>{
    if (!ready || !active) return;
    let timer:ReturnType<typeof setTimeout>|undefined;
    const off = window.morpho.onProjectChange(event=>{
      if (event.projectId!==projectId || timer) return;
      timer=setTimeout(()=>{timer=undefined;void refresh();},80);
    });
    void refresh();
    return ()=>{++serial.current;clearTimeout(timer);off();};
  },[active,ready,projectId,refresh]);
  const flush = useCallback(async ()=>{
    if (!lastSaved.current || stateRef.current===lastSaved.current) return;
    const state = stateRef.current;
    const result = await window.morpho.project({type:'saveMatrixView',projectId,viewState:state});
    if (!result.ok) throw new Error(result.error.message);
    lastSaved.current = state;
  },[projectId]);
  useEffect(()=>{
    if (!loaded || !ready || state===lastSaved.current) return;
    const timer=setTimeout(()=>void flush().catch(error=>message(String(error))),180);
    return ()=>clearTimeout(timer);
  },[state,ready,loaded,flush,message]);
  const command = useCallback(async (command:MatrixCommand)=>{
    const result = await window.morpho.project({type:'matrixCommand',projectId,command});
    if (!result.ok) throw new Error(result.error.message);
    setData(result.value.matrix);
    void refresh();
    return result.value.matrix;
  },[projectId,refresh]);
  return {data,state,stateRef,patch,flush,command,loaded};
}
