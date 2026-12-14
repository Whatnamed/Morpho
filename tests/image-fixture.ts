import { createServer, type IncomingHttpHeaders } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import sharp from 'sharp';
import { canary } from './model-fixtures';

export async function imageFixture(port = 0) {
  const bytes = await sharp({ create: { width: 96, height: 64, channels: 3, background: '#598baa' } })
    .png()
    .toBuffer();
  const posts: {
    model: string;
    images: string[];
    aspectRatio: string;
    imageSize?: string;
    prompt: string;
    replyType: string;
  }[] = [];
  const queries: string[] = [],
    downloads: (string | undefined)[] = [];
  const falRequests: { path: string; method: string; headers: IncomingHttpHeaders; body?: Record<string,unknown> }[] = [];
  let falLocator: string | undefined;
  const outcomes = new Map<string, 'running' | 'failed' | 'succeeded' | 'missing'>();
  let next: 'running' | 'failed' | 'succeeded' | 'lost' = 'succeeded',
    downloadable = true,
    downloadVersion = 0,
    downloadBytes = bytes, downloadMime = 'image/png';
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, origin);
    if (url.pathname === '/image.png') {
      downloads.push(req.headers.authorization);
      if (downloadable && url.searchParams.get('v') === String(downloadVersion))
        res.writeHead(200, { 'Content-Type': downloadMime }).end(downloadBytes);
      else res.writeHead(410).end();
      return;
    }
    if (url.pathname.startsWith('/fal-ai/')) {
      if (req.headers.authorization !== 'Key ' + canary) { res.writeHead(401).end(); return; }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      falRequests.push({ path: url.pathname, method: req.method!, headers: req.headers,
        body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined });
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST') {
        const request_id = randomUUID();
        outcomes.set(request_id, next === 'lost' ? 'succeeded' : next);
        if (next === 'lost') { req.socket.destroy(); return; }
        res.end(JSON.stringify({ request_id, status_url: origin + '/unbound', response_url: origin + '/unbound' }));
        return;
      }
      const [, id, action] = /^\/fal-ai\/nano-banana-2\/requests\/([\w-]+)(?:\/(status|cancel))?$/.exec(url.pathname) ?? [];
      const outcome = outcomes.get(id);
      if (!outcome || outcome === 'missing') { res.writeHead(404).end(); return; }
      if (action === 'cancel' && req.method === 'PUT') {
        res.writeHead(202).end(JSON.stringify({ status: 'CANCELLATION_REQUESTED' }));
      } else if (action === 'status') {
        queries.push(id);
        res.end(JSON.stringify({ request_id: id, status: outcome === 'running' ? 'IN_QUEUE' : 'COMPLETED',
          ...(outcome === 'failed' && { error: 'cancelled' }) }));
      } else res.end(JSON.stringify({ images: [{ url: falLocator ?? origin + '/image.png?v=' + downloadVersion }] }));
      return;
    }
    if (req.headers.authorization !== 'Bearer ' + canary) {
      res.writeHead(401).end();
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'POST' && url.pathname === '/v1/api/generate') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      posts.push(JSON.parse(Buffer.concat(chunks).toString()));
      const id = randomUUID();
      outcomes.set(id, next === 'lost' ? 'succeeded' : next);
      if (next === 'lost') {
        req.socket.destroy();
        return;
      }
      res.end(JSON.stringify({ id, status: 'running' }));
      return;
    }
    const id = url.searchParams.get('id') ?? '';
    if (req.method === 'GET' && url.pathname === '/v1/api/result' && outcomes.has(id)) {
      queries.push(id);
      const status = outcomes.get(id);
      if (status === 'missing') {
        res.writeHead(404).end();
        return;
      }
      res.end(
        JSON.stringify({
          id,
          status,
          ...(status === 'succeeded' && { results: [{ url: origin + '/image.png?v=' + downloadVersion }], usage: { credits: 600 } })
        })
      );
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  return {
    origin,
    posts, falRequests,
    setFalLocator(locator?: string) { falLocator = locator; },
    queries,
    downloads,
    outcomes,
    bytes,
    setNext(value: typeof next) {
      next = value;
    },
    setDownloadable(value: boolean) {
      downloadable = value;
    },
    rotateDownload(value = bytes, mime = 'image/png') {
      downloadMime = mime;
      downloadVersion++;
      downloadBytes = value;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
