import { parentPort, workerData } from 'node:worker_threads';
import { readFile, writeFile } from 'node:fs/promises';
import { createCanvas } from '@napi-rs/canvas';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
const { path, start, count, output } = workerData as {path:string;start?:number;count?:number;output?:string};
const task = getDocument({data:new Uint8Array(await readFile(path)),useSystemFonts:true});
try {
 const doc = await task.promise;
 if (!start) parentPort!.postMessage({pages:doc.numPages});
 else if(output) {
   const page=await doc.getPage(start), viewport=page.getViewport({scale:1.5});
   const canvas=createCanvas(Math.ceil(viewport.width),Math.ceil(viewport.height));
   await page.render({canvasContext:canvas.getContext('2d') as never,viewport,canvas:canvas as never}).promise;
   await writeFile(output,await canvas.encode('png'),{flag:'wx'});
   parentPort!.postMessage({pages:doc.numPages});
 } else {
   if(start>doc.numPages) throw new Error('Page out of range');
   const end=Math.min(doc.numPages,start+(count??1)-1), parts=[]; let budget=64000,truncated=end<doc.numPages;
   for(let n=start;n<=end;n++) { const page=await doc.getPage(n), content=await page.getTextContent(); const text=content.items.map(i=>'str' in i?i.str:'').join(' ');const bounded=text.slice(0,Math.max(0,budget));budget-=bounded.length;truncated ||= bounded.length!==text.length;parts.push({position:n,text:bounded,noText:!text.trim()}); }
   parentPort!.postMessage({total:doc.numPages,start,end,truncated,parts});
 }
} catch(error) { parentPort!.postMessage({error:error instanceof Error?error.message:String(error)}); }
finally { await task.destroy(); }
