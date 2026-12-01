import { AgentRuntime } from '../agent/runtime';
import { AssetService } from '../assets/service';
import { AppPreferencesService } from '../config/app-preferences';
import { MemoryService } from '../memory/service';
import { SkillService } from '../skills/service';
import { HostMessage, HostRequest } from '../../shared/contracts';
import { getRuntime } from '../runtime';
import { runCompatibilityProbe } from '../probe';
import { ProjectService } from '../projects/service';
import { randomUUID } from 'node:crypto';
import { ModelConfigService } from '../config/model-config';
import { ModelService } from '../models/service';
import type { HostCapability, HostCapabilityResult } from '../../shared/model-config';

const port = process.parentPort;
if (!port) throw new Error('Backend entry requires Electron utilityProcess');
let closing = false;
const projects = new ProjectService(process.env.MORPHO_DATA_DIRECTORY);
const assets = new AssetService(projects);
const preferences = new AppPreferencesService(projects.dataDirectory, projects);
const memory = new MemoryService(projects, (value) => send({ type: 'memoryEvent', value }));
const skills = new SkillService(projects.dataDirectory, projects, preferences);
let probe: Awaited<ReturnType<typeof runCompatibilityProbe>> | undefined;
function send(message: unknown) { port!.postMessage(HostMessage.parse(message)); }
const pendingCapabilities = new Map<string, (value: HostCapabilityResult) => void>();
function capability(input: HostCapability): Promise<HostCapabilityResult> {
  const id = randomUUID();
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      pendingCapabilities.delete(id);
      resolve({ kind: 'unavailable' });
    }, 5_000);
    pendingCapabilities.set(id, value => { clearTimeout(timer); resolve(value); });
    send({ type: 'capability', id, input });
  });
}
const models = new ModelService(new ModelConfigService(projects.dataDirectory), capability, value => send({ type: 'diagnostic', value }));
const agent = new AgentRuntime(projects, assets, models, value => send({ type: 'sessionEvent', value }), {
  preferences,
  memory,
  skills
});
async function start() {
  if (process.argv.includes('--compatibility-probe')) probe = await runCompatibilityProbe();
  projects.subscribe(value => send({ type: 'change', value }));
  port!.on('message', async ({ data }) => {
    const parsed = HostRequest.safeParse(data);
    if (!parsed.success) {
      send({ type: 'fatal', error: 'Invalid backend request' });
      process.exit(1);
    }
    const request = parsed.data;
    if (request.type === 'capability-result') {
      pendingCapabilities.get(request.id)?.(request.value);
      pendingCapabilities.delete(request.id);
      return;
    }
    if (closing && request.method !== 'shutdown') {
      send({ type: 'failure', id: request.id, error: 'Backend is closing' });
      return;
    }
    if (request.method === 'prepareShutdown') {
      closing = true;
      const value = await agent.prepareShutdown();
      if (!value.ok) closing = false;
      send({ type: 'result', id: request.id, value });
      return;
    }
    if (request.method === 'shutdown') {
      closing = true;
      try {
        skills.shutdown();
        const opened = await projects.request({ type: 'list' });
        if (opened.ok) for (const p of opened.value.opened ?? []) await agent.close(p.id);
        await projects.shutdown();
      } catch (error) {
        console.error(error);
        process.exit(1);
      }
      send({ type: 'closed', id: request.id });
      port!.removeAllListeners();
      process.exit(0);
    }
    const value =
      request.method === 'session' ? await agent.request(request.input) :
      request.method === 'preferences' ? preferences.request(request.input) :
      request.method === 'memory' ? memory.request(request.input) :
      request.method === 'skills' ? skills.request(request.input) :
      request.method === 'project' && request.input.type === 'close' ? await agent.close(request.input.projectId) :
      request.method === 'asset' ? await assets.request(request.input) :
      request.method === 'project' ? await projects.request(request.input) :
      request.method === 'model' ? await models.request(request.input) : getRuntime(probe);
    send({ type: 'result', id: request.id, value });
  });
  send({ type: 'ready' });
}
start().catch((error: unknown) => {
  send({ type: 'fatal', error: error instanceof Error ? error.message : String(error) });
  process.exit(1);
});
