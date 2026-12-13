import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ChatProtocol } from '../src/shared/model-config';

export const protocols = ['openai-completions', 'anthropic-messages', 'google-generative-ai'] as const;
export type Protocol = typeof protocols[number];
export const signature = Buffer.from('opaque-provider-sample').toString('base64');
export const modelIds = {
  'anthropic-messages': 'claude-sonnet-4-6',
  'openai-completions': 'custom-chat',
  'google-generative-ai': 'gemini-3-flash-preview'
};
export const paths = {
  'openai-completions': '/v1/chat/completions',
  'anthropic-messages': '/v1/messages?beta=true',
  'google-generative-ai': '/v1beta/models/gemini-3-flash-preview:streamGenerateContent?alt=sse'
};
export function endpoint(origin: string, protocol: ChatProtocol) {
  return origin + (protocol === 'google-generative-ai' ? '/v1beta' : protocol === 'anthropic-messages' ? '' : '/v1');
}
type Scenario = {
  mode?: 'hang' | 'cut' | 'length' | 'invalid' | 'blocked' | 'missing-args' | 'no-finish' | 'empty' | 'context' | 'rate' | 'server' | 'redirect' | 'auth';
  usage?: 'none' | 'partial';
  calls?: { name: string; args: object }[];
  text?: string;
};
export async function protocolFixture() {
  const requests: { url: string; headers: IncomingHttpHeaders; method?: string; body: Record<string, unknown> }[] = [];
  const queue: Scenario[] = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const url = req.url!;
    requests.push({ url, headers: req.headers, method: req.method, body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {} });
    if (url === '/v1/models') { res.end(JSON.stringify({ data: [{ id: modelIds['openai-completions'] }] })); return; }
    const { mode, usage, calls, text = 'protocol complete' } = queue.shift() ?? {};
    if (mode === 'redirect') { res.writeHead(307, { location: '/unbound' }).end(); return; }
    if (mode === 'rate' || mode === 'server' || mode === 'auth' || mode === 'context') {
      res.writeHead(mode === 'rate' ? 429 : mode === 'auth' ? 401 : mode === 'context' ? 400 : 503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'prompt is too long: private detail' } }));
      return;
    }
    const emit = (data: object, event?: string) =>
      res.write((event ? 'event: ' + event + '\n' : '') + 'data: ' + JSON.stringify(data) + '\n\n');
    const args = (value: object) => mode === 'invalid' ? '{"title":' : JSON.stringify(value);
    const counts = (data: object, partial: object = {}) => usage === 'none' ? undefined : usage === 'partial' ? partial : data;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const completed = mode !== 'cut' && mode !== 'hang';
    if (url.includes('/chat/completions')) {
      const chunk = (delta: object, finish_reason: string | null = null) => emit({ id: 'chat', choices: [{ index: 0, delta, finish_reason }] });
      chunk({ role: 'assistant', reasoning_content: 'private thought', reasoning_details: [{ type: 'reasoning.encrypted', data: signature }] });
      if (calls) chunk({ tool_calls: calls.map((c, index) => ({ index, id: 'call_' + index, type: 'function', function: { name: c.name, arguments: mode === 'missing-args' ? '' : args(c.args) } })) });
      else if (mode !== 'empty') chunk({ content: text });
      if (completed) {
        if (mode !== 'no-finish') chunk({}, mode === 'length' ? 'length' : mode === 'blocked' ? 'content_filter' : calls ? 'tool_calls' : 'stop');
        emit({ choices: [], usage: counts({ prompt_tokens: 12, completion_tokens: 8, total_tokens: 20,
          prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 2 } }, { prompt_tokens: 0 }) });
        res.write('data: [DONE]\n\n');
      }
    } else if (url.includes('/v1/messages')) {
      const send = (type: string, fields = {}) => emit({ type, ...fields }, type);
      send('message_start', { message: { id: 'msg', role: 'assistant', content: [], usage: counts({
        input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 4 }, { input_tokens: 0 }) } });
      const block = (index: number, content_block: object, ...deltas: object[]) => {
        send('content_block_start', { index, content_block });
        for (const delta of deltas) send('content_block_delta', { index, delta });
        send('content_block_stop', { index });
      };
      block(0, { type: 'thinking', thinking: '' }, { type: 'thinking_delta', thinking: 'private thought' }, { type: 'signature_delta', signature });
      if (calls) calls.forEach((c, i) => block(i + 1, { type: 'tool_use', id: 'call_' + i, name: c.name, input: {} },
        { type: 'input_json_delta', partial_json: args(c.args) }));
      else if (mode !== 'empty') block(1, { type: 'text', text: '' }, { type: 'text_delta', text });
      if (mode !== 'no-finish') send('message_delta', { delta: {
        stop_reason: mode === 'length' ? 'max_tokens' : mode === 'blocked' ? 'refusal' : calls ? 'tool_use' : 'end_turn'
      }, usage: counts({ output_tokens: 8 }) });
      if (completed) send('message_stop');
    } else {
      const parts = [{ text: 'private thought', thought: true }, ...(calls ? calls.map((c, i) =>
        ({ functionCall: { id: 'call_' + i, name: c.name, args: mode === 'invalid' ? 'bad' : c.args }, thoughtSignature: signature }))
        : mode === 'empty' ? [] : [{ text, thoughtSignature: signature }])];
      emit({ candidates: [{ index: 0, content: { role: 'model', parts },
        finishReason: completed && mode !== 'no-finish' ? mode === 'blocked' ? 'SAFETY' : mode === 'length' ? 'MAX_TOKENS' : 'STOP' : undefined }],
        usageMetadata: counts({ promptTokenCount: 12, candidatesTokenCount: 8, thoughtsTokenCount: 2, totalTokenCount: 22, cachedContentTokenCount: 0 }, { promptTokenCount: 0 }) });
    }
    if (mode !== 'hang') res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { origin: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, requests, queue,
    async close() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}
