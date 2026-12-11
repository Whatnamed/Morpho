import { once } from 'node:events';
import { createServer, type ServerResponse, type Server as HttpServer } from 'node:http';
import { connect, createServer as createSocketServer, type AddressInfo, type Server, type Socket } from 'node:net';
import sharp from 'sharp';

export const modelId = 'offline-responses';
export const canary = 'morpho-offline-' + 'canary-no-real-key';
export const opaqueCanary = 'fixture-opaque-secret';

async function listen(server: Server | HttpServer) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return '127.0.0.1:' + (server.address() as AddressInfo).port;
}
function shutdown(server: Server | HttpServer, sockets = new Set<Socket>()) {
  for (const socket of sockets) socket.destroy();
  if ('closeAllConnections' in server) server.closeAllConnections();
  return new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
type WirePart = { type: string; image_url?: string; text?: string };
export type WireInput = { type?: string; role?: string; call_id?: string; content?: WirePart[]; output?: string | WirePart[] };
type WireRequest = { input: WireInput[]; model: string; tools?: { name: string }[]; reasoning?: { effort: string; summary: string }; max_output_tokens?: number; prompt_cache_key?: string; stream: boolean; store: boolean };
export type FixtureResponse = { url: string; authorization?: string; body?: WireRequest };

export async function responseFixture() {
  const requests: FixtureResponse[] = [];
  const releases: Array<() => void> = [];
  const fixtureImage = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#2862d8' } }).png().toBuffer();
  let mode: 'normal' | 'gate' | 'hang' | 'auth' | 'broken' | 'abrupt' | 'context' | 'rate' | 'tool' | 'echo' | 'trace-secrets' | 'redirect' | 'length' = 'normal';
  let text: string | undefined;
  let usage: Record<string, unknown> | undefined = {
    input_tokens: 12, output_tokens: 5, total_tokens: 17,
    input_tokens_details: { cached_tokens: 3 }, output_tokens_details: { reasoning_tokens: 0 }
  };
  const calls: { name:string; args:Record<string,unknown>; truncate?:boolean; gated?: boolean }[]=[];
  let closed = 0;
  const emit = (reply: ServerResponse, type: string, fields: object) =>
    reply.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
  const server = createServer(async (request, reply) => {
    const url = request.url ?? '';
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) as WireRequest : undefined;
    requests.push({ url, authorization: request.headers.authorization, body });
    if (url === '/image.png') { reply.writeHead(200, { 'content-type': 'image/png' }).end(fixtureImage); return; }
    if (url.startsWith('/search?')) { reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ results: ['fixture'] })); return; }
    if (request.headers.authorization !== 'Bearer ' + canary || mode === 'auth') {
      reply.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Do not expose this ' + canary } }));
      return;
    }
    if (url === '/v1/models') {
      reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: modelId }] }));
      return;
    }
    if (url !== '/v1/responses') { reply.writeHead(404).end(); return; }
    if (mode === 'redirect') { reply.writeHead(307, { location: '/unconfigured-target' }).end(); return; }
    if (mode === 'context' || mode === 'rate') {
      reply.writeHead(mode === 'context' ? 400 : 429, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: { code: mode === 'context' ? 'context_length_exceeded' : 'rate_limit_exceeded', message: 'Fixture ' + canary } }));
      return;
    }
    const behavior = mode;
    reply.on('close', () => { if (!reply.writableEnded) closed++; });
    reply.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    emit(reply, 'response.created', { response: { id: 'resp_fixture' } });
    const finish = (output: object[]) => {
      if (behavior === 'length') {
        emit(reply, 'response.incomplete', { response: {
          status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage, output
        } });
      } else emit(reply, 'response.completed', { response: { status: 'completed', usage, output } });
      reply.end();
    };
    const planned = calls.shift();
    if (behavior === 'tool' || planned) {
      if (planned?.gated) await new Promise<void>(resolve => releases.push(resolve));
      if (reply.destroyed) return;
      const serial = requests.length;
      const call = { type:'function_call', id:planned?'fc_'+serial:'fc_fixture', call_id:planned?'call_'+serial:'call_fixture', name:planned?.name??'read_sample',arguments:'' };
      const serialized = JSON.stringify(planned?.args??{ok:true});
      const args = behavior === 'length' ? serialized.slice(0, -1) : serialized;
      emit(reply,'response.output_item.added',{output_index:0,item:call});
      emit(reply,'response.function_call_arguments.delta',{output_index:0,delta:args});
      const item = { ...call, arguments: args, status: behavior === 'length' ? 'incomplete' : 'completed' };
      emit(reply,'response.output_item.done',{output_index:0,item});
      if (planned?.truncate) reply.end();
      else finish([item]);
      return;
    }
    const thinking = { type: 'reasoning', id: 'rs_fixture', summary: [] };
    emit(reply, 'response.output_item.added', { output_index: 0, item: thinking });
    emit(reply, 'response.reasoning_summary_text.delta', { output_index: 0, delta: 'fixture reasoning' });
    emit(reply, 'response.output_item.done', { output_index: 0, item: {
      ...thinking, summary: [{ type: 'summary_text', text: 'fixture reasoning' }],
      ...(behavior === 'trace-secrets' && { encrypted_content: opaqueCanary })
    } });
    const message = { type: 'message', id: 'msg_fixture', role: 'assistant', content: [] };
    const echo = behavior === 'echo' || behavior === 'trace-secrets';
    const first = echo ? canary.slice(0, 14) : behavior === 'normal' && text !== undefined ? '' : 'fixture ';
    const second = behavior === 'trace-secrets' ? canary.slice(14) +
      ' https://fixture.example/image.png?token=fixture-url-secret#private data:image/png;base64,' + fixtureImage.toString('base64') :
      echo ? canary.slice(14) : behavior === 'length' ? 'cut off at' : behavior === 'normal' && text !== undefined ? text : 'completed';
    emit(reply, 'response.output_item.added', { output_index: 1, item: message });
    emit(reply, 'response.output_text.delta', { output_index: 1, delta: first });
    if (behavior === 'hang') return;
    if (behavior === 'broken') { reply.end(); return; }
    if (behavior === 'abrupt') { setTimeout(() => reply.destroy(), 50); return; }
    if (behavior === 'gate') await new Promise<void>(resolve => releases.push(resolve));
    if (reply.destroyed) return;
    emit(reply, 'response.output_text.delta', { output_index: 1, delta: second });
    const item = { ...message, status: behavior === 'length' ? 'incomplete' : 'completed',
      content: [{ type: 'output_text', text: first + second }] };
    emit(reply, 'response.output_item.done', { output_index: 1, item });
    finish([item]);
  });
  const address = await listen(server);
  return {
    address, baseUrl: 'http://' + address + '/v1', requests,
    tool(name:string,args:Record<string,unknown>,truncate=false) { calls.push({name,args,truncate}); },
    gateTool(name:string,args:Record<string,unknown>) { calls.push({name,args,gated:true}); },
    setMode(value: typeof mode) { mode = value; }, setUsage(value: typeof usage) { usage = value; },
    setText(value?:string) {text=value;},
    release() { for (const finish of releases.splice(0)) finish(); }, get closed() { return closed; },
    async close() { this.release(); await shutdown(server); }
  };
}

export async function httpProxy() {
  const targets: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer();
  server.on('connection', socket => track(sockets, socket));
  server.on('connect', (request, downstream, head) => {
    const target = new URL('http://' + request.url);
    if (target.hostname !== '127.0.0.1') {
      downstream.end('HTTP/1.1 403 Fixture accepts only loopback targets\r\n\r\n');
      return;
    }
    targets.push(request.url ?? '');
    const upstream = connect({ host: target.hostname, port: Number(target.port) }, () => {
      downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      downstream.pipe(upstream).pipe(downstream);
    });
    track(sockets, upstream);
    upstream.on('error', () => downstream.destroy());
    downstream.on('error', () => upstream.destroy());
    downstream.on('close', () => upstream.destroy());
    upstream.on('close', () => downstream.destroy());
  });
  const address = await listen(server);
  return { address, targets, close: () => shutdown(server, sockets) };
}

export async function tavilyFixture() {
  const key = 'tavily-synthetic-offline-canary';
  const link = 'https://example.com/fixture-article';
  const requests: { path: string; authorization?: string; body: Record<string, unknown> }[] = [];
  let mode: 'normal' | 'empty' | 'hang' = 'normal';
  let aborted = 0;
  const server = createServer(async (request, reply) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    requests.push({ path: request.url ?? '', authorization: request.headers.authorization, body });
    reply.on('close', () => { if (!reply.writableEnded) aborted++; });
    if (request.headers.authorization !== 'Bearer ' + key) { reply.writeHead(401).end(key); return; }
    const send = (value: unknown) => reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (request.url === '/search') {
      send({ results: [{ url: link, title: 'Source title', content: 'Search summary only ' + key, score: 0.91 }] });
    } else if (request.url === '/extract') {
      if (mode === 'hang') return;
      if (mode === 'empty') send({ results: [], failed_results: [{ url: link, error: key }] });
      else send({ results: [{ url: link, raw_content: 'Markdown article body ' + key + ' ' + 'x'.repeat(4200) }] });
    } else reply.writeHead(404).end();
  });
  const address = await listen(server);
  return { key, link, requests, address, origin: 'http://' + address, setMode: (value: typeof mode) => { mode = value; },
    get aborted() { return aborted; }, close: () => shutdown(server) };
}

function track(sockets: Set<Socket>, socket: Socket) {
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
}
export async function socksProxy() {
  const targets: string[] = [];
  const sockets = new Set<Socket>();
  const server = createSocketServer(socket => {
    track(sockets, socket);
    let buffer = Buffer.alloc(0);
    let greeted = false;
    function handshake(data: Buffer) {
      buffer = Buffer.concat([buffer, data]);
      if (!greeted) {
        if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return;
        if (buffer[0] !== 5 || !buffer.subarray(2, 2 + buffer[1]).includes(0)) { socket.destroy(); return; }
        buffer = buffer.subarray(2 + buffer[1]);
        socket.write(Buffer.from([5, 0]));
        greeted = true;
      }
      if (buffer.length < 5) return;
      const length = buffer[3] === 1 ? 4 : buffer[3] === 3 ? buffer[4] : 0;
      if (buffer[0] !== 5 || buffer[1] !== 1 || !length) { socket.destroy(); return; }
      const start = buffer[3] === 1 ? 4 : 5;
      if (buffer.length < start + length + 2) return;
      const bytes = buffer.subarray(start, start + length);
      const host = start === 4 ? [...bytes].join('.') : bytes.toString();
      const port = buffer.readUInt16BE(start + length);
      if (host !== '127.0.0.1') { socket.destroy(); return; }
      targets.push(host + ':' + port);
      socket.off('data', handshake);
      const upstream = connect({ host, port }, () => {
        socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
        const data = buffer.subarray(start + length + 2);
        if (data.length) upstream.write(data);
        socket.pipe(upstream).pipe(socket);
      });
      track(sockets, upstream);
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
      socket.on('close', () => upstream.destroy());
      upstream.on('close', () => socket.destroy());
    }
    socket.on('error', () => undefined);
    socket.on('data', handshake);
  });
  const address = await listen(server);
  return { address, targets, close: () => shutdown(server, sockets) };
}
