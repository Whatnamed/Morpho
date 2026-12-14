import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MatrixCommand, MatrixProjection, MatrixViewState } from '../../shared/projects';
import { initialMatrixView } from '../../shared/matrix';
import { requestMatrixCommand, subscribeMatrix } from './matrix-sync';

export function useMatrix(projectId:string, ready:boolean, active:boolean, message:(text:string)=>void) {
  const [data,setData] = useState<MatrixProjection>();
  const [state,setState] = useState(initialMatrixView);
  const [loaded,setLoaded] = useState(false);
  const stateRef = useRef(state), lastSaved = useRef<MatrixViewState>(undefined);
  const subscription = useRef<ReturnType<typeof subscribeMatrix>>(undefined);
  const patch = useCallback((update:(old:MatrixViewState)=>MatrixViewState)=>{
    stateRef.current = update(stateRef.current);
    setState(stateRef.current);
  },[]);
  useLayoutEffect(()=>{
    if (!ready || !active) return;
    const sync = subscribeMatrix(projectId,window.morpho,setData,view=>{
      if (lastSaved.current) return;
      lastSaved.current = view ?? initialMatrixView;
      if (stateRef.current===initialMatrixView) patch(()=>lastSaved.current!);
      setLoaded(true);
    },message);
    subscription.current = sync;
    return ()=>{
      subscription.current = undefined;
      sync.close();
    };
  },[active,ready,projectId,message,patch]);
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
    const sync = subscription.current;
    // An exploration candidate can join before either matrix consumer is open.
    return sync ? sync.command(command) : requestMatrixCommand(window.morpho,projectId,command);
  },[projectId]);
  return {data,state,stateRef,patch,flush,command,loaded};
}
