import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import { Geometry, Id, type WorkspaceAction } from '../../shared/projects';
import type { AssetService } from '../assets/service';
import { ProjectError } from '../storage/database';
import { assetRequest, imagePart, projectFacts, type Project } from './context';
import type { FrozenInput, Pixel } from './store';

export interface ToolHost {
  project: Project;
  assets: AssetService;
  inputs: FrozenInput[];
  vision: () => boolean;
  guard(): void;
  storage(error: unknown, data: unknown): void;
  observations: Map<string, Pixel[]>;
}
export type RuntimeTool = AgentTool & { tier?: 0 | 1 | 2 };
function result(text: string, details: Record<string, unknown> = {}): AgentToolResult {
  return { content: [{ type: 'text', text }], details: JSON.parse(JSON.stringify(details)) };
}
function tool<S extends z.ZodType>(
  name: string,
  description: string,
  schema: S,
  host: ToolHost,
  execute: (input: z.infer<S>, callId: string) => Promise<AgentToolResult> | AgentToolResult
): RuntimeTool {
  return {
    name,
    label: name,
    description,
    parameters: z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }),
    async execute(callId, params) {
      host.guard();
      const parsed = schema.safeParse(params);
      if (!parsed.success) throw new Error('工具参数无效。');
      try {
        return await execute(parsed.data, callId);
      } catch (error) {
        if (error instanceof ProjectError && error.code === 'conflict') {
          return {
            ...result('已有新版，请重新读取。' + JSON.stringify(error.current), {
              code: 'conflict',
              baseline: error.baseline,
              current: error.current
            }),
            isError: true
          };
        }
        if (error instanceof ProjectError && error.code === 'storage')
          host.storage(error, { tool: name, callId, arguments: parsed.data });
        throw new Error(error instanceof ProjectError ? error.message : '工具未完成。');
      }
    }
  };
}
export function workspaceTools(host: ToolHost): RuntimeTool[] {
  const { project: p } = host;
  const ws = p.workspace,
    observed = new Map<string, { revisionId: string; version: number }>(),
    placements = new Map<string, number>();
  const version = z.number().int().positive();
  const title = z.string().max(1000),
    text = z.string().max(16000);
  for (const ref of host.inputs)
    if (ref.rowVersion) observed.set(ref.objectId, { revisionId: ref.revisionId, version: ref.rowVersion });
  function sourceRefs(ids: string[] = []) {
    const sources = [...new Set(ids)].map((id) => {
      const ref = host.inputs.find((input) => input.revisionId === id);
      if (!ref) throw new ProjectError('invalid', '来源不在本轮显式输入中。');
      return ref;
    });
    return {
      assets: [...new Set(sources.flatMap((s) => (s.assetId ? [s.assetId] : [])))].map((assetId) => ({
        assetId,
        role: 'source'
      })),
      inputs: sources.map((s) => ({ revisionId: s.revisionId, purpose: 'source', intent: 'sourced_from' as const }))
    };
  }
  function commit(actions: WorkspaceAction[], instanceId?: string) {
    host.guard();
    try {
      const { change, undoToken } = ws.execute({ type: 'batch', actions });
      return result(JSON.stringify(change), { change, undoToken, instanceId });
    } catch (error) {
      if (error instanceof ProjectError && error.code !== 'storage') throw error;
      host.storage(error, { status: 'command-failed', actions });
      throw new Error('领域命令未确认，请核对工作台。');
    }
  }
  return [
    tool('read_workspace', '读取当前项目最近的对象和摆放标识。', z.strictObject({}), host, () =>
      result(JSON.stringify(projectFacts(p)))
    ),
    tool(
      'read_object',
      '读取真实对象或固定修订及摆放版本，编辑前先读。',
      z.strictObject({ objectId: Id, revisionId: Id.optional(), instanceId: Id.optional() }),
      host,
      (args) => {
        const obj = ws.object(args.objectId),
          place = args.instanceId ? ws.instance(args.instanceId) : undefined;
        const rev = ws.revision(args.revisionId ?? place?.fixedRevisionId ?? obj.headRevisionId);
        if (
          !obj.active ||
          rev.objectId !== obj.id ||
          (place &&
            (place.removed || place.objectId !== obj.id || (place.fixedRevisionId && place.fixedRevisionId !== rev.id)))
        )
          throw new ProjectError('invalid', '对象或摆放不匹配。');
        if (!place?.fixedRevisionId && rev.id === obj.headRevisionId)
          observed.set(obj.id, { revisionId: rev.id, version: obj.rowVersion });
        if (place) placements.set(place.id, place.rowVersion);
        return result(
          JSON.stringify({
            object: obj,
            revision: { ...rev, content: { ...rev.content, text: rev.content.text.slice(0, 8000) } },
            truncated: rev.content.text.length > 8000,
            place
          })
        );
      }
    ),
    tool(
      'read_material',
      '读取显式文档附件的页或段落。pixel=true 读取 PDF 原页像素。',
      z.strictObject({
        assetId: Id,
        start: version,
        count: z.number().int().min(1).max(4),
        pixel: z.boolean().optional()
      }),
      host,
      async (args, callId) => {
        if (!host.inputs.some((i) => i.assetId === args.assetId && i.kind === 'document'))
          throw new ProjectError('invalid', '请先显式带入该文档。');
        if (args.pixel) {
          if (!host.vision()) throw new ProjectError('invalid', '当前模型不支持页图。');
          const pixel: Pixel = { assetId: args.assetId, variant: 'page', page: args.start };
          const image = await imagePart(host.assets, p.info.id, pixel);
          host.guard();
          host.observations.set(callId, [pixel]);
          const value = result('已读取 PDF 第 ' + args.start + ' 页像素。', { pixel });
          value.content.push(image);
          return value;
        }
        const { parts, start, end, total, truncated } = await assetRequest(host.assets, {
          type: 'read',
          projectId: p.info.id,
          source: { kind: 'asset', id: args.assetId },
          start: args.start,
          count: args.count
        });
        host.guard();
        const bounded = parts?.map((part) => ({ ...part, text: part.text.slice(0, 4000) }));
        const range = { start, end, total, truncated: truncated || parts?.some((part) => part.text.length > 4000) };
        return result(JSON.stringify({ ...range, parts: bounded }), range);
      }
    ),
    tool(
      'create_topic',
      '按明确要求创建主题卡并放到主画布。sources 指实际用到的显式修订。',
      z.strictObject({
        title,
        text,
        x: z.number(),
        y: z.number(),
        sources: z.array(Id).max(24).optional()
      }),
      host,
      (args) => {
        const objectId = randomUUID(),
          revisionId = randomUUID(),
          instanceId = randomUUID();
        return commit(
          [
            {
              type: 'create',
              kind: 'topic',
              objectId,
              revisionId,
              content: { version: 1, title: args.title, text: args.text },
              ...sourceRefs(args.sources)
            },
            {
              type: 'place',
              objectId,
              instanceId,
              geometry: { x: args.x, y: args.y, width: 260, height: 150, order: 0 }
            }
          ],
          instanceId
        );
      }
    ),
    tool(
      'edit_topic',
      '修改刚读取的活动主题卡，保留引用。使用观察到的修订和版本。',
      z.strictObject({
        objectId: Id,
        revisionId: Id,
        expectedRowVersion: version,
        sources: z.array(Id).max(24).optional(),
        title,
        text
      }),
      host,
      (args) => {
        const seen = observed.get(args.objectId),
          obj = ws.object(args.objectId);
        if (
          obj.kind !== 'topic' ||
          !seen ||
          seen.version !== args.expectedRowVersion ||
          seen.revisionId !== args.revisionId ||
          host.inputs.some((i) => i.objectId === obj.id && i.fixed)
        )
          throw new ProjectError('invalid', '请先读取可编辑的当前版本，固定历史只读。');
        const { assets, files, inputs } = ws.revision(args.revisionId);
        const used = sourceRefs(args.sources);
        return commit([
          {
            type: 'edit',
            objectId: obj.id,
            revisionId: randomUUID(),
            expectedRowVersion: args.expectedRowVersion,
            content: { version: 1, title: args.title, text: args.text },
            assets: [
              ...assets,
              ...used.assets.filter((a) => !assets.some((old) => old.assetId === a.assetId && old.role === a.role))
            ],
            files,
            inputs: [
              ...inputs,
              ...used.inputs.filter(
                (i) => !inputs.some((old) => old.revisionId === i.revisionId && old.purpose === i.purpose)
              )
            ]
          }
        ]);
      }
    ),
    tool(
      'layout_canvas',
      '原子更新已读取的摆放位置和尺寸，使用摆放的独立版本。',
      z.strictObject({
        items: z
          .array(z.strictObject({ instanceId: Id, expectedRowVersion: version, geometry: Geometry }))
          .min(1)
          .max(50)
      }),
      host,
      ({ items }) => {
        for (const item of items)
          if (placements.get(item.instanceId) !== item.expectedRowVersion || ws.instance(item.instanceId).removed)
            throw new ProjectError('invalid', '请先读取目标摆放及版本。');
        return commit(
          items.map((item) => ({ type: 'layout', ...item })),
          items[0].instanceId
        );
      }
    )
  ];
}
