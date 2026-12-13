import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { writeAtomicJson } from '../config/atomic-json';

export const traceDirectory = 'debug-traces';
export const traceLimit = 1_048_576;
export const traceCount = 20;
const owned = /^trace-\d{13}-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.json$/;
const omitted = '[已遮盖]';
const clipText = (text: string) => text.length <= 160_000 ? text : text.slice(0, 160_000) + '[文本已截断]';

const imageHash=(data:string)=>createHash('sha256').update(data,'base64').digest('hex');
export function sanitize(value: unknown, secrets: string[], images?:ReadonlyMap<string,unknown>): unknown {
  const spellings = new Set(secrets.filter(Boolean).flatMap(secret => [
    secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1), Buffer.from(secret).toString('base64')
  ]));
  const safeText = (text: string) => {
    for (const secret of spellings) text = text.replaceAll(secret, omitted);
    text = text
      .replace(/data:[^\s"'<>]*,[^\s"'<>]*/gi, '[数据已省略]')
      .replace(/(?:https?|socks5):\/\/[^\s"'<>\\]+/gi, raw => {
        try {
          const url = new URL(raw);
          return url.origin === 'null' ? url.protocol + '//' + url.host + url.pathname : url.origin + url.pathname;
        } catch { return '[URL 已遮盖]'; }
      })
      .replace(/\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi, omitted)
      .replace(/(["']?(?:authorization|api[-_ ]?key|access[-_ ]?token|password|cookie|secret)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}&]+)/gi, '$1' + omitted)
      .replace(/[A-Za-z0-9+/_-]{128,}={0,2}/g, '[编码数据已省略]');
    return clipText(text);
  };
  const visit = (input: unknown, depth: number): unknown => {
    if (depth > 24) return '[层级已截断]';
    if (typeof input === 'string') {
      const first = input.trimStart()[0];
      if (first !== '{' && first !== '[') return safeText(input);
      // Compaction and tool results can carry serialized JSON inside text fields.
      let decoded: unknown;
      try { decoded = JSON.parse(input); }
      catch { return safeText(input); }
      return clipText(JSON.stringify(visit(decoded, depth + 1)));
    }
    if (Array.isArray(input)) {
      const list = input.slice(0, 250).map(item => visit(item, depth + 1));
      if (input.length > 250) list.push('[列表已截断]');
      return list;
    }
    if (input && typeof input === 'object') {
      const fields = input as Record<string, unknown>;
      if (fields.type === 'image' || fields.type === 'input_image' || fields.type === 'image_url' || fields.inlineData) {
        const source = (fields.inlineData ?? fields.source ?? fields) as Record<string, unknown>;
        const url = typeof fields.image_url === 'string' ? fields.image_url : (fields.image_url as { url?: string })?.url;
        const data = typeof source.data === 'string' ? source.data :
          typeof url === 'string' && url.startsWith('data:') ? url.split(',', 2)[1] : undefined;
        const sha256=data && images ? imageHash(data) : undefined;
        return { type: fields.type ?? 'inlineData', sha256, mimeType: visit(source.mimeType ?? source.media_type, depth + 1),
          bytes: data ? Buffer.byteLength(data, 'base64') : undefined, pixels: 'omitted', source: (sha256 && images?.get(sha256)) ?? 'unknown-at-wire' };
      }
      const rejected = /^(headers?|authorization|proxy[-_]?authorization|cookies?|set[-_]?cookie|(?:api|access)[-_]?key|key|(?:(?:access|refresh|id)[-_]?)?token|password|(?:client[-_]?)?secret|credentials?|credentialRef|ciphertext|base64|data|encrypted[-_]?content|.*signature|reasoning_details|errorMessage|argumentsError)$/i;
      return Object.fromEntries(Object.entries(fields).filter(([key]) => !rejected.test(key)).map(([key, field]) => {
        if (key === 'arguments' && typeof field === 'string') {
          try { return [key, visit(JSON.parse(field), depth + 1)]; }
          catch { return [key, '[不可解析的参数已省略]']; }
        }
        return [safeText(key), visit(field, depth + 1)];
      }));
    }
    return input;
  };
  return visit(value, 0);
}

export type TraceScope = {
  projectId: string; sessionId: string; runId: string; step?: number;
  purpose: 'chat' | 'compaction';
};

export class DebugTraces {
  readonly directory: string;
  error: string | null = null;
  constructor(dataDirectory: string, private readonly enabled: () => boolean) {
    this.directory = join(dataDirectory, traceDirectory);
  }

  begin(scope: TraceScope, model: object, key: string) {
    if (this.error) return;
    try { if (!this.enabled()) return; }
    catch { this.unavailable(); return; }
    const startedAt = Date.now(), requestId = randomUUID();
    const record: Record<string, unknown> = { ...scope, startedAt, requestId };
    const images=new Map<string,unknown>();
    const put = (field: string, value: unknown) => {
      try {
        const clean = sanitize(value, [key],field==='wire'?images:undefined);
        record[field] = Buffer.byteLength(JSON.stringify(clean, null, 2) ?? '') <= 196_608 ? clean : '[该部分超出调试记录上限，已省略]';
      } catch { record[field] = '[该部分无法记录]'; }
    };
    put('model', model);
    const tools: unknown[] = [];
    return {
      put,
      image: (data:string, source:unknown)=>{
        try {
          const hash=imageHash(data), clean=sanitize(source,[key]);
          // Identical pixels can represent different user selections. Never guess from order on the wire.
          if (!images.has(hash)) images.set(hash,clean);
          else if (JSON.stringify(images.get(hash))!==JSON.stringify(clean)) images.set(hash,null);
        } catch { /* A trace must not prevent dispatch. */ }
      },
      tool: (value: unknown) => {
        // The tool batch is bounded by the Runtime. Retain only sanitized, bounded results.
        try {
          const clean = sanitize(value, [key]);
          tools.push(Buffer.byteLength(JSON.stringify(clean)) <= 8192 ? clean : '[工具结果超出记录上限，已省略]');
        } catch { tools.push('[工具结果无法记录]'); }
      },
      finish: () => {
        record.tools = tools;
        this.write('trace-' + startedAt + '-' + requestId + '.json', record);
      }
    };
  }

  private unavailable() {
    this.error = '调试记录不可用。请检查固定调试目录和权限，修复后重启 Morpho。';
  }

  private write(name: string, record: Record<string, unknown>) {
    if (this.error) return;
    try {
      if (!lstatSync(this.directory, { throwIfNoEntry: false })) mkdirSync(this.directory, { mode: 0o700 });
      const directory = lstatSync(this.directory);
      if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error();
      const files = readdirSync(this.directory).filter(file => owned.test(file)).sort().map(file => {
        const path = join(this.directory, file);
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error();
        return { path, stat };
      });
      if (Buffer.byteLength(JSON.stringify(record, null, 2) + '\n') > traceLimit) {
        record.truncated = true;
        delete record.tools;
        delete record.wire;
      }
      if (Buffer.byteLength(JSON.stringify(record, null, 2) + '\n') > traceLimit) throw new Error();
      let bytes = files.reduce((total, file) => total + file.stat.size, 0);
      while (files.length >= traceCount || bytes + traceLimit > traceLimit * traceCount) {
        const file = files.shift()!;
        unlinkSync(file.path);
        bytes -= file.stat.size;
      }
      writeAtomicJson(join(this.directory, name), record);
    } catch { this.unavailable(); }
  }
}

export type DebugTrace = NonNullable<ReturnType<DebugTraces['begin']>>;
