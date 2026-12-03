import { randomUUID } from 'node:crypto';
import type { Message, TranscriptContext } from '@earendil-works/pi-ai';
import { imageBytesOf } from '../../src/backend/agent/context';
import { entries } from '../../src/backend/agent/store';
import { attempt, cards } from '../../src/backend/images/store';
import { call } from '../../tests/scripted-agent';
import { LabError, until, type LabFixture, type LabOptions } from './fixture';

export const scriptedScenarios = ['payment-recovery', 'occ', 'pdf', 'no-vision', 'slot-retry', 'save-failure'] as const;
export const inspectScenarios = ['pdf', 'no-vision', 'history-budget'] as const;
const reply = [{ type: 'text' as const, text: '离线脚本完成。' }];
const topic = { title: '建议主题卡', text: '使用螺钉连接。', x: 40, y: 220 };
const requireCheck = (condition: unknown, description: string) => {
  if (!condition) throw new LabError(description);
};

export async function runScenario(f: LabFixture, options: LabOptions, checks: string[]) {
  const { project, projectId, sessionId } = f, scope = { projectId, sessionId };
  const check = (condition: unknown, description: string) => {
    requireCheck(condition, description);
    checks.push(description);
  };
  const wait = <T>(read: () => T | Promise<T>, ready: (value: T) => boolean, reason: string) =>
    until(read, ready, options.signal, reason);
  const run = async () => {
    const result = await f.send();
    if (result.kind !== 'accepted') throw new LabError(result.kind === 'sessionError' ? result.message : '会话未受理。');
    return (await f.view()).runs.find(r => r.id === result.runId)!;
  };

  if (options.mode === 'inspect') {
    if (options.scenario === 'history-budget') {
      const result = f.seedHistory();
      check(result, '通过 Runtime 保存可触发摘要阈值的历史。');
    }
    const beforeRuns = (await f.view()).runs.length;
    const report = await f.runtime.inspect(projectId, sessionId, f.draft);
    check((await f.view()).runs.length === beforeRuns && !f.responseServer?.requests.length, '检查没有新增 Run 或模型请求。');
    if (options.scenario === 'no-vision') check(report.code === 'vision-required', '无视觉档案拒绝显式图片。');
    else {
      if (report.status === 'rejected' && !(options.scenario === 'history-budget' && report.code === 'context'))
        throw new LabError(report.code + ' · ' + report.reason);
      checks.push('真实 Context 已装配或已如实报告输入预算限制。');
    }
    return report;
  }

  if (options.mode === 'live') {
    const selected = options.live!, provider = f.responseServer;
    if (provider) {
      provider.tool('skill_read', { skillId: f.skill, path: 'SKILL.md' });
      provider.tool('create_topic', topic);
    }
    const input = { text: selected.prompt, refs: [] };
    const started = await f.send(input);
    if (started.kind !== 'accepted') throw new LabError(started.kind === 'sessionError' ? started.message : '会话未受理。');
    const session = await f.view(), first = session.runs.find(r => r.id === started.runId);
    check(f.pictureServer.posts.length === 0, '真实权限入口没有提交图像。');
    if (provider && first?.status === 'completed') {
      const requests = provider.requests;
      check(requests.length === 3 && requests[1].body?.input.some(i => i.type === 'function_call_output') &&
        requests[2].body?.input.some(i => i.type === 'function_call_output'), '实际 Responses 请求携带 Skill 与主题卡工具结果。');
      check(project.workspace.state().objects.length === f.before.objects.length + 1 &&
        session.entries.some(entry => entry.usage?.source === 'provider') &&
        session.entries.some(entry => entry.tool === 'skill_read' && !entry.isError && entry.deliveryStatus === 'sent'),
      'Skill 正文已送达，主题卡已落盘并收到服务商用量。');
    }
    let compaction;
    if (selected.compact && first?.status === 'completed') {
      const second = await f.send({ text: '简短确认当前方案。', refs: [] });
      check(second.kind === 'accepted' && (await f.view()).runs.at(-1)?.status === 'completed', '第二轮完成，可请求历史摘要。');
      compaction = await f.runtime.request({ type: 'compact', ...scope });
      if (compaction.kind === 'sessionError') throw new LabError(compaction.code + ' · ' + compaction.message);
      check(compaction.kind === 'session' && compaction.view.checkpoint !== null, '摘要使用真实辅助请求并已保存 checkpoint。');
    }
    if (first?.status !== 'completed' && first?.status !== 'awaiting_approval') {
      throw new LabError(first?.reason ?? '实际模型会话未完成。');
    }
    return { run: first, compaction: compaction?.kind, toolClosure:
      session.entries.some(entry => entry.role === 'toolResult' && !entry.isError && entry.tool === 'create_topic') };
  }

  switch (options.scenario) {
    case 'no-vision': {
      let steps = 0;
      f.setStream(() => { steps++; return reply; });
      const rejected = await f.send();
      check(rejected.kind === 'sessionError' && rejected.code === 'vision-required' && steps === 0 &&
        (await f.view()).runs.length === 0, '显式图片在无视觉档案下被拦截，未调用模型。');
      return rejected;
    }
    case 'pdf': {
      const inspected = await f.runtime.inspect(projectId, sessionId, f.draft);
      check(inspected.status === 'inspected', '同一 fixture 完成 inspect。');
      const projection = inspected.projection as { stable: Message; historyAndInput: Message[]; dynamic: Message };
      let step = 0, first: TranscriptContext | undefined, next: TranscriptContext | undefined;
      f.setStream(context => {
        if (step++ === 0) {
          first = context;
          return [
            call('read_material', { assetId: f.pdf.id, start: 2, count: 1 }),
            call('read_material', { assetId: f.pdf.id, start: 3, count: 1, pixel: true }),
            call('read_material', { assetId: f.markdown.id, start: 2, count: 1 })
          ];
        }
        next = context;
        return reply;
      });
      const result = await run();
      const comparable = (messages: readonly Message[]) =>
        JSON.stringify(messages.map(message => ({
          ...message, timestamp: undefined, content: typeof message.content === 'string'
            ? message.content.split('\n\n[本会话可引用的真实用户消息来源')[0] : message.content
        })));
      check(first && comparable(first.messages) === comparable([projection.stable, ...projection.historyAndInput, projection.dynamic]),
        'inspect 与脚本首步共享系统、工具定义、冻结输入及动态尾部投影。');
      const view = await f.view();
      const reads = view.entries.filter(entry => entry.tool === 'read_material');
      const delivered = next?.messages.filter(message => message.role === 'toolResult') ?? [];
      check(result.status === 'completed' && reads.length === 3 && reads.every(row => row.deliveryStatus === 'sent') &&
        JSON.stringify(delivered).includes('Second distinct page') && !JSON.stringify(delivered).includes('First real page') &&
        JSON.stringify(delivered).includes('项目约束'), '仅指定 PDF 文本页及 Markdown 段落进入后续模拟模型请求。');
      check(next?.messages.some(message => imageBytesOf(message) > 0 && JSON.stringify(message).includes('只读工具图像观察')) &&
        reads.some(entry => entry.readingRange?.includes('PDF 第 3 页像素')), '扫描页由 PDF worker 栅格化，在后续 Context 带像素和页码。');
      return result;
    }
    case 'occ': {
      let step = 0;
      const newer = randomUUID();
      f.setStream(context => {
        if (step++ === 0) return [call('read_object', { objectId: f.topicId })];
        if (step === 2) {
          const read = context.messages.find(message => message.role === 'toolResult');
          requireCheck(read?.role === 'toolResult' && !read.isError, 'OCC 场景未读取旧修订。');
          project.workspace.execute({ type: 'batch', actions: [{
            type: 'edit', objectId: f.topicId, revisionId: newer, expectedRowVersion: 1,
            content: { version: 1, title: '并发更新', text: '保留新版。' }, assets: [], inputs: []
          }] });
          return [call('edit_topic', { objectId: f.topicId, revisionId: f.topicRevision, expectedRowVersion: 1, title: '旧版将被拦截', text: '旧值' })];
        }
        return reply;
      });
      const result = await run();
      const conflict = (await f.view()).entries.find(row => row.tool === 'edit_topic');
      check(conflict?.isError && /新版|冲突/.test(conflict.text) && project.workspace.object(f.topicId).headRevisionId === newer &&
        project.workspace.object(f.topicId).rowVersion === 2, '旧修订写入发生真实 OCC 冲突，合法新版已提交。');
      return result;
    }
    case 'save-failure': {
      project.db.exec("CREATE TRIGGER lab_fail_memory BEFORE INSERT ON memory_revisions BEGIN SELECT RAISE(FAIL,'fixture save failure'); END");
      f.setStream(() => [
        call('create_topic', { ...topic, title: '失败前已提交' }),
        call('memory_update', { expectedVersion: 1, mode: 'append', newText: '用户要求保存', summary: '追加拍板', sourceSeq: 1 }),
        call('create_topic', { ...topic, title: '后续应拦截' })
      ]);
      const result = await run(), view = await f.view();
      const revisions = project.workspace.state().revisions;
      check(result.status === 'failed' && view.saveError && revisions.some(r => r.content.title === '失败前已提交') &&
        !revisions.some(r => r.content.title === '后续应拦截') && f.runtime.memory.get(projectId).version === 1,
      'SQLite 实际写入失败，停止同批后续工具，保留已提交主题卡和旧 Memory。');
      const rescue = await f.projects.request({ type: 'rescue', projectId, directory: options.root });
      check(rescue.ok && rescue.value.exportPath, '通过正式入口导出保存失败现场。');
      project.db.exec('DROP TRIGGER lab_fail_memory');
      // Clear the deliberate fault after exporting the unsaved evidence.
      f.runtime.memory.request({ type: 'discardFailure', projectId });
      const retry = await f.runtime.request({ type: 'retrySave', ...scope });
      check(retry.kind === 'session' && !retry.view.saveError, '正式故障解除及会话保存重试后服务可以关闭。');
      return { run: result, rescue: rescue.ok ? rescue.value.exportPath : undefined };
    }
    case 'payment-recovery':
    case 'slot-retry': {
      const retry = options.scenario === 'slot-retry', count = retry ? 2 : 1;
      const ref = f.draft.refs[0];
      if (!ref.objectId || !ref.revisionId) throw new Error('缺少参考图对象。');
      const {objectId,revisionId}=ref;
      let steps = 0;
      f.setStream(context => {
        if (!steps++) return [
          call('propose_image', { prompt: '合成外壳参考方案', refs: [{ objectId, revisionId, purpose: '主体' }], count, review: !retry }),
          call('create_topic', topic)
        ];
        requireCheck(!JSON.stringify(context.messages[0]).includes('propose_image'), '评阅续接不应再次暴露生图提案。');
        return reply;
      });
      const result = await run();
      const initial = cards(project.db, projectId)[0];
      check(result.status === 'awaiting_approval' && initial?.status === 'pending' && initial.runId === result.id &&
        initial.sessionId === sessionId && f.pictureServer.posts.length === 0 && project.workspace.state().objects.length === f.before.objects.length &&
        entries(project.db, sessionId).some(entry => entry.message.role === 'toolResult' && entry.message.toolName === 'propose_image' && !entry.message.isError),
      '真实 Tier 2 挂起已持久化，混合批次副作用拦截，待确认时零 POST。');
      f.pictureServer.setNext('running');
      await f.image({ type: 'approve', projectId, operationId: initial.id, parameters: initial.plan.parameters });
      const slots = () => cards(project.db, projectId)[0].slots;
      const known = await wait(() => slots().map(slot => slot.attempts[0] && attempt(project.db, slot.attempts[0].id)),
        values => values.length === count && values.every(value => value?.taskId), '图像夹具未返回可恢复的任务 ID。');
      await f.images.pause(project);
      for (const [index, value] of known.entries()) f.pictureServer.outcomes.set(value.taskId!, index === 0 ? 'succeeded' : 'failed');
      const queryCount = f.pictureServer.queries.length;
      f.images.resume(project);
      const afterRecovery = await wait(slots, values => values[0].attempts[0].saved && (!retry || values[1].attempts[0].remote === 'failed'),
        '已知任务 ID 未从原项目恢复。');
      check(f.pictureServer.posts.length === count && known.every(value => f.pictureServer.queries.slice(queryCount).includes(value.taskId!)) &&
        afterRecovery[0].attempts[0].id === known[0].id, '恢复已有任务 ID 只查询，结果保存到原操作与项目。');
      if (retry) {
        f.pictureServer.setNext('succeeded');
        await f.image({ type: 'regenerate', projectId, attemptId: known[1].id });
        const final = await wait(slots, values => values[1].attempts[1]?.saved, '失败槽位重试未保存结果。');
        const retained = final[0].attempts[0], created = final[1].attempts[1];
        const revision = project.workspace.revision(attempt(project.db, created.id).revisionId);
        check(f.pictureServer.posts.length === 3 && final[0].attempts.length === 1 &&
          retained.assetId === afterRecovery[0].attempts[0].assetId && created.assetId !== retained.assetId &&
          created.objectId !== retained.objectId && created.id !== known[1].id &&
          revision.inputs.some(input => input.revisionId === ref.revisionId), '仅失败槽位有新 attempt，保留旧资产，新对象及来源独立。');
      } else {
        const reviewed = await wait(f.view, view => view.runs.length === 2 && !view.live && view.runs[1].status === 'completed',
          '图像结果未按原会话评阅条件续接。');
        check(reviewed.entries.some(entry => entry.role === 'observation') && steps === 2, '符合条件的结果在原会话发起只读观察。');
      }
      return result;
    }
    default: throw new LabError('未知脚本场景。');
  }
}
