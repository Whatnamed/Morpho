import type { ExplicitAiRef } from '../../shared/projects';

// Keep the refs in the originating window. Other drag formats still own canvas placement and moves.
const mime='application/x-morpho-ai';
let current:{token:string;projectId:string;refs:ExplicitAiRef[]}|undefined;

export function dragRefs(data:DataTransfer,projectId:string,refs:ExplicitAiRef[]) {
  if(!refs.length)return;
  const token=crypto.randomUUID();
  current={projectId,refs,token};
  data.setData(mime,token);
  window.addEventListener('dragend',()=>{if(current?.token===token)current=undefined;},{once:true});
}

export function acceptsRefs(data:DataTransfer,projectId:string) {
  return data.types.includes('Files') || data.types.includes(mime) && current?.projectId===projectId;
}

export function takeRefs(data:DataTransfer,projectId:string) {
  if(current?.projectId!==projectId||current.token!==data.getData(mime))return;
  const {refs}=current;
  current=undefined;
  return refs;
}
