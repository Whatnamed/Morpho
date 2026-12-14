import { afterEach, expect, it, vi } from 'vitest';
import type { Change, MatrixProjection, ProjectRequest, ProjectResult } from '../../shared/projects';
import { initialMatrixView } from '../../shared/matrix';
import { subscribeMatrix } from './matrix-sync';
import { english } from './english';
import { matrixTaskStatus } from './matrix-fill';
import type { ImageCard } from '../../shared/images';

afterEach(()=>vi.useRealTimers());

function fixture() {
  vi.useFakeTimers();
  const projectId = crypto.randomUUID(), workspaceId = crypto.randomUUID(), objectId = crypto.randomUUID(), headRevisionId = crypto.randomUUID();
  const calls: Array<{request:ProjectRequest; reply:(result:ProjectResult)=>void}> = [];
  const listeners = new Set<(change:Change)=>void>();
  const data: MatrixProjection[] = [], errors: string[] = [], views: unknown[] = [];
  const bridge = {
    project: (request:ProjectRequest)=>new Promise<ProjectResult>(reply=>calls.push({request,reply})),
    onProjectChange: (listener:(change:Change)=>void)=>{
      listeners.add(listener);
      return ()=>{listeners.delete(listener);};
    }
  };
  const connect = (id = projectId)=>subscribeMatrix(id,bridge,matrix=>data.push(matrix),view=>views.push(view),error=>errors.push(error));
  const event = (sequence:number, source = workspaceId, id = projectId)=>{
    for (const listener of listeners) listener({projectId:id,objects:[],instances:[],assets:[],matrixVersion:{workspaceId:source,sequence}});
  };
  const reply = (index:number, sequence:number, title:string, source = workspaceId) => calls[index].reply({
    ok:true,value:{matrixView:initialMatrixView,matrix:{
      version:{workspaceId:source,sequence},
      config:{axes:{route:[],role:[],cmf:[],round:[]},retired:{route:[],role:[],cmf:[],round:[]},excluded:[],pinned:null,covers:{}},
      images:[{objectId,headRevisionId,rowVersion:sequence+1,title,primaryAsset:null,primaryFile:null,visibility:'normal'}]
    }}
  });
  return {calls,data,errors,views,connect,event,reply,accepts:()=>data.map(m=>[m.version.sequence,m.images[0].title])};
}

const pin = {type:'pin',routeId:null} as const;
const tick = ()=>vi.advanceTimersByTimeAsync(100);

it('accepts a local result once and reads only for a subsequent, uncovered external commit',async()=>{
  const f = fixture(), sync = f.connect();
  f.reply(0,0,'initial'); await tick();
  const command = sync.command(pin);
  f.event(1);
  await tick();
  expect(f.calls.map(c=>c.request.type)).toEqual(['matrix','matrixCommand']);
  f.reply(1,1,'local');
  await command;
  f.event(1); // Also tolerate notice delivery after the response.
  await tick();
  expect(f.calls).toHaveLength(2);
  expect(f.accepts()).toEqual([[0,'initial'],[1,'local']]);

  const next = sync.command(pin);
  f.event(2);
  f.event(3); // A second commit happened after the command snapshot was taken.
  f.event(4,undefined,crypto.randomUUID());
  f.reply(2,2,'uncovered');
  await next;
  await tick();
  expect(f.calls.map(c=>c.request.type)).toEqual(['matrix','matrixCommand','matrixCommand','matrix']);
  f.reply(3,3,'external'); await tick();
  expect(f.accepts()).toEqual([[0,'initial'],[1,'local'],[3,'external']]);
  expect(f.data.at(-1)?.images[0].rowVersion).toBe(4);
  sync.close();
});

it('orders concurrent commands and stale reads by committed data and restores the initial view',async()=>{
  const f = fixture(), sync = f.connect();
  const one = sync.command(pin), two = sync.command(pin);
  f.event(1); f.event(2); f.event(3);
  f.reply(2,3,'second command and independent change'); await two;
  f.reply(0,0,'delayed initial read');
  f.reply(1,1,'first command'); await one;
  await tick();
  expect(f.calls).toHaveLength(3);
  expect(f.views).toEqual([initialMatrixView]);
  expect(f.accepts()).toEqual([[3,'second command and independent change']]);
  f.event(4); await tick();
  const three = sync.command(pin);
  f.event(5);
  f.reply(4,5,'new command'); await three;
  f.reply(3,4,'older notice-driven read'); await tick();
  expect(f.calls.map(c=>c.request.type)).toEqual(['matrix','matrixCommand','matrixCommand','matrix','matrixCommand']);
  expect(f.accepts()).toEqual([[3,'second command and independent change'],[5,'new command']]);
  sync.close();
});

it('isolates reactivation and reopened workspaces from outstanding responses and foreign notices',async()=>{
  const f = fixture(), first = f.connect();
  f.reply(0,12,'old workspace'); await tick();
  const old = first.command(pin);
  first.close();
  const workspace = crypto.randomUUID(), second = f.connect();
  f.event(15); // A queued notice from the old workspace.
  f.reply(2,0,'reopened',workspace); await tick();
  f.reply(1,13,'abandoned command'); await old;
  f.event(16);
  f.event(1,workspace);
  await tick();
  f.reply(3,1,'new commit',workspace); await tick();
  second.close();
  const other = f.connect(crypto.randomUUID());
  f.event(2,workspace);
  f.reply(4,0,'other project',crypto.randomUUID()); await tick();
  expect(f.calls).toHaveLength(5);
  expect(f.accepts()).toEqual([[12,'old workspace'],[0,'reopened'],[1,'new commit'],[0,'other project']]);
  other.close();
});

it('preserves command conflicts and pending external data across failures',async()=>{
  const f = fixture(), sync = f.connect();
  f.reply(0,0,'initial'); await tick();
  const command = sync.command(pin);
  f.event(1);
  f.calls[1].reply({ok:false,error:{code:'conflict',message:'已有新版'}});
  await expect(command).rejects.toThrow('已有新版');
  await tick();
  f.calls[2].reply({ok:false,error:{code:'storage',message:'读取失败'}});
  await tick();
  expect(f.calls).toHaveLength(3);
  expect(f.errors).toEqual(['Error: 读取失败']);
  expect(f.accepts()).toEqual([[0,'initial']]);
  f.event(2); await tick();
  f.reply(3,2,'later update'); await tick();
  expect(f.accepts()).toEqual([[0,'initial'],[2,'later update']]);
  sync.close();
});

it('GR-08 localizes matrixTaskStatus and required English labels',()=>{
  const t = (source:string)=>english[source] ?? source;
  const card = {
    slots: [
      { id:'1', cancelled:false, attempts:[{ saved:true }] },
      { id:'2', cancelled:false, error:'boom', attempts:[] },
      { id:'3', cancelled:true, attempts:[] }
    ]
  } as unknown as ImageCard;
  expect(matrixTaskStatus(card)).toBe('1/3 已保存 · 1 待处理 · 1 已取消');
  expect(matrixTaskStatus(card, t)).toBe('1/3 Saved · 1 Pending · 1 Canceled');
  for (const key of ['当前矩阵选区','当前演进选区','当前画布选区','返回矩阵','项目备份','恢复项目备份','复制项目','视角 / 角色','设计轮次','普通分区不影响已选用的交付区成员','交付区成员不能与区外内容混成叠卡。']) {
    expect(english[key]).toBeTruthy();
  }
});
