import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ChatProtocol, Endpoint, NetworkProfile, Thinking } from '../../src/shared/model-config';
import { sanitize } from '../../src/backend/models/debug-traces';
import { canary, modelId as fixtureModel } from '../../tests/model-fixtures';
import { LabError, withFixture, type LabOptions } from './fixture';
import { inspectScenarios, runScenario, scriptedScenarios } from './scenarios';

const help = `Usage: npm run agent:lab -- <inspect|scripted|live> [options]

  inspect  [--scenario pdf|no-vision|history-budget]
  scripted [--scenario all|${scriptedScenarios.join('|')}]
  live     --allow-network --max-requests N --loopback [--compact]
  live     --allow-network --max-requests N --base-url URL --model ID [--protocol API]
           --profile vision|text|aijws-sol --thinking off|LEVEL
           --network direct|http|socks5 [--proxy HOST:PORT] --prompt TEXT

  --output DIR   Parent directory for each new fixture (default temp/agent-lab)
  --trace        Enable redacted request traces (live enables these automatically)
  --help         Show this help

External live requires MORPHO_LAB_API_KEY in the current process environment.
--max-requests limits actual model requests, including compaction (1–20).
Each run keeps an isolated Studio project, input, app-data and result.json.`;

function argumentsFor(args: string[]): Pick<LabOptions, 'mode' | 'trace' | 'live'> & { scenarios: readonly string[]; output: string } | undefined {
  const { values: v, positionals } = parseArgs({ args, allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, scenario: { type: 'string' }, output: { type: 'string' }, trace: { type: 'boolean' },
    'allow-network': { type: 'boolean' }, loopback: { type: 'boolean' }, compact: { type: 'boolean' },
    protocol: { type: 'string' }, 'base-url': { type: 'string' }, model: { type: 'string' }, profile: { type: 'string' }, thinking: { type: 'string' },
    network: { type: 'string' }, proxy: { type: 'string' }, prompt: { type: 'string' }, 'max-requests': { type: 'string' }
  } });
  const [mode] = positionals;
  if (v.help || !args.length) return;
  if (positionals.length !== 1 || (mode !== 'inspect' && mode !== 'scripted' && mode !== 'live')) throw new LabError('请选择一个有效模式。');
  let live: LabOptions['live'];
  let scenarios: readonly string[];
  if (mode === 'live') {
    if (v.scenario) throw new LabError('live 使用 --prompt。');
    if (!v['allow-network']) throw new LabError('live 需要明确指定 --allow-network。');
    const limit = v['max-requests'] ?? '';
    if (!/^([1-9]|1\d|20)$/.test(limit)) throw new LabError('--max-requests 需要 1 到 20 的整数。');
    const key = v.loopback ? canary : process.env.MORPHO_LAB_API_KEY;
    delete process.env.MORPHO_LAB_API_KEY;
    if (!key?.trim() || /[\r\n]/.test(key)) throw new LabError('请在当前进程环境中提供 MORPHO_LAB_API_KEY。');
    if (v.loopback && (v.protocol || v['base-url'] || v.model || v.profile || v.thinking || v.network || v.proxy)) {
      throw new LabError('--loopback 使用固定回环端点、模型档案与直连。');
    }
    const protocol = ChatProtocol.safeParse(v.protocol ?? 'openai-responses');
    const endpoint = v.loopback ? undefined : Endpoint.safeParse(v['base-url']);
    const profile = v.profile ?? (v.loopback ? 'vision' : '');
    const thinking = v.thinking ?? (v.loopback ? 'off' : '');
    const prompt = v.prompt ?? (v.loopback ? '先读取设计定义 Skill，再创建一张主题卡并简短回复。' : '');
    const network = v.network ?? (v.loopback ? 'direct' : '');
    const parsedNetwork = NetworkProfile.safeParse(v.proxy ? { mode: network, address: v.proxy } : { mode: network });
    if (network === 'system') throw new LabError('无 UI 的 Lab 无法解析系统代理。请选择 direct 或显式手动代理。');
    if (!protocol.success || (profile === 'aijws-sol' && protocol.data !== 'openai-responses') || !parsedNetwork.success || (endpoint && !endpoint.success) ||
      (profile !== 'vision' && profile !== 'text' && profile !== 'aijws-sol') ||
      (thinking !== 'off' && !Thinking.safeParse(thinking).success) ||
      (!v.loopback && !v.model?.trim()) || !prompt.trim() || prompt.length > 64_000 || (v.model?.length ?? 0) > 300) {
      throw new LabError('请指定有效的端点、模型、档案、思考档位、网络与提示词。');
    }
    if (!v.loopback && Object.values(v).some(value => typeof value === 'string' && value.includes(key))) {
      throw new LabError('命令参数中含凭证，已拒绝运行。');
    }
    live = { protocol: protocol.data, baseUrl: endpoint?.data, key, model: v.model ?? fixtureModel, profile, thinking: thinking === 'off' ? null : Thinking.parse(thinking),
      network: parsedNetwork.data, prompt, compact: !!v.compact, budget: Number(limit) };
    scenarios = [v.loopback ? 'responses-loopback' : 'external-' + (protocol.data === 'openai-responses' ? 'responses' : protocol.data)];
  } else {
    if (Object.keys(v).some(name => !['scenario', 'output', 'trace'].includes(name))) throw new LabError('此模式只接受 --scenario、--output、--trace。');
    const valid: readonly string[] = mode === 'inspect' ? inspectScenarios : scriptedScenarios;
    const scenario = v.scenario ?? (mode === 'inspect' ? 'pdf' : 'all');
    if (mode === 'scripted' && scenario === 'all') scenarios = valid;
    else if (valid.includes(scenario)) scenarios = [scenario];
    else throw new LabError('未知场景。请使用 --help 查看支持的名称。');
  }
  return { mode, scenarios, output: resolve(v.output ?? 'temp/agent-lab'), trace: !!v.trace || mode === 'live', live };
}

async function main() {
  const parameters = argumentsFor(process.argv.slice(2));
  if (!parameters) { console.log(help); return; }
  const { mode, scenarios, output, trace, live } = parameters;
  await mkdir(output, { recursive: true });
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on('SIGINT', interrupt);
  try {
    for (const scenario of scenarios) {
      if (controller.signal.aborted) throw new LabError('Lab 已停止。');
      const root = await mkdtemp(join(output, scenario + '-'));
      const options = { mode, scenario, trace, live, root, signal: controller.signal };
      const checks: string[] = [];
      const report: Record<string, unknown> = { mode, scenario, root, checks, status: 'PASS',
        provider: live?.baseUrl ? scenario : 'loopback-fixture',
        usage: mode === 'scripted' ? 'simulated; no provider usage' : mode === 'inspect' ? 'unavailable' : 'provider reports only',
        modelExecution: mode === 'inspect' ? 'none' : mode === 'scripted' ? 'scripted' : live?.protocol === 'openai-responses' ? 'responses' : live?.protocol,
        deliveryEvidence: mode === 'scripted' ? 'simulated' : mode === 'inspect' ? 'none' : 'provider HTTP response and session records' };
      try {
        await withFixture(options, async fixture => {
          try { report.result = await runScenario(fixture, options, checks); }
          finally { report.observed = await fixture.summary(); }
        });
      } catch (error) {
        report.status = 'FAIL';
        report.reason = controller.signal.aborted ? 'Lab 已停止。' : error instanceof LabError ? error.message : 'Lab 执行失败，隔离现场已保留。';
        process.exitCode = 1;
      }
      const json = JSON.stringify(sanitize(report, [canary, live?.key ?? '']), null, 2);
      await writeFile(join(root, 'result.json'), json + '\n', { flag: 'wx', mode: 0o600 });
      console.log(json);
    }
  } finally { process.off('SIGINT', interrupt); }
}

try { await main(); }
catch (error) {
  console.error(error instanceof LabError ? error.message : '参数无效或 Lab 无法写入结果。请使用 --help 查看用法。');
  process.exitCode = 1;
}
