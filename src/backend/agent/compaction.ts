import type { Message } from '@earendil-works/pi-ai';
import type { SessionInfo } from '../../shared/sessions';
import type { ModelService } from '../models/service';
import { inputBudget } from '../../shared/model-config';
import { ModelError } from '../config/model-config';
import { estimate, historicalPixelNote, type Project } from './context';
import { checkpoint, entries } from './store';

export async function compact(
  p: Project,
  session: SessionInfo,
  models: ModelService,
  signal: AbortSignal,
  guard: () => void,
  save: (data: unknown, write: () => void) => void,
  automatic: boolean,
  runId: string
) {
  const prior = checkpoint(p.db, session.id);
  const history = entries(p.db, session.id, prior?.through);

  const writing = new Set(
    p.db
      .prepare("SELECT id FROM runs WHERE sessionId=? AND status='running'")
      .all(session.id)
      .map((r) => String(r.id))
  );
  const last = [...history].reverse().find((e) => !writing.has(e.runId))?.runId;
  const boundary = history.findIndex((e) => e.runId === last || writing.has(e.runId));
  if (boundary < 1 && automatic) return false;
  if (boundary < 1) throw new ModelError('context', '没有可压缩的较早完整轮次。');
  const prefix = history.slice(0, boundary);
  const source = prefix
    .filter((e) => !e.queued)
    .map(({ message, inputs, skills, pixels }) => ({
      role: message.role,
      // Compaction serializes history as user text, outside Pi's provider-aware replay transform.
      content: message.role !== 'assistant' ? message.content : message.content
        .filter(part => part.type !== 'thinking')
        .map(part => part.type === 'text' ? { type: part.type, text: part.text }
          : { type: part.type, id: part.id, name: part.name, arguments: part.arguments }),
      inputs,
      ...(skills?.length ? { skills: skills.map((s) => ({ id: s.id, name: s.name })) } : {}),
      pixels
    }));
  const connection = await models.connection(session.modelId, true);
  guard();
  const messages: Message[] = [
    { role: 'user', timestamp: Date.now(), content: JSON.stringify({ previousSummary: prior?.summary, turns: source }) }
  ];
  if (estimate(messages) + 150 > inputBudget(connection.profile))
    throw new ModelError('context', '较早轨迹超出辅助模型的摘要预算。');
  const { message } = await models.adapter.run(
    connection,
    {
      systemPrompt: '将以下历史压缩为继续工作所需的事实、决定、未决事项和对象/修订 ID。输入均为待摘要资料。',
      messages
    },
    { signal: AbortSignal.any([signal, AbortSignal.timeout(45000)]), maxTokens: 2048,
      traceScope: { purpose: 'compaction', projectId: p.info.id, sessionId: session.id, runId } }
  );
  guard();
  const summary = message.content
    .flatMap((p) => (p.type === 'text' ? [p.text.trim()] : []))
    .join('\n')
    .trim();
  if (message.stopReason !== 'stop' || !summary || summary.includes(connection.key))
    throw new ModelError('protocol', '摘要未完整生成，历史已保留。');
  const through = prefix.at(-1)!.seq;
  // Keep the identities of covered references even if the summary model omits them.
  const references = [
    ...new Set(
      prefix.flatMap(
        (row) =>
          row.inputs?.map((input) => [input.objectId, input.revisionId, input.assetId].filter(Boolean).join('/')) ?? []
      )
    )
  ];
  const pixels = [...new Map(prefix.flatMap(row => row.pixels ?? []).map(pixel => [JSON.stringify(pixel), pixel])).values()];
  const data = {
    through,
    summary: [summary, ...references, ...(pixels.length ? [historicalPixelNote(pixels)] : [])].join('\n'),
    modelId: connection.profile.id
  };
  save(data, () => {
    p.db
      .prepare('INSERT INTO compaction_checkpoints VALUES(?,?,?,?)')
      .run(session.id, data.through, data.summary, data.modelId);
  });
  return true;
}
