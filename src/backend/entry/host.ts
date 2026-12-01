import { AssetService } from '../assets/service';
import { HostMessage, HostRequest } from '../../shared/contracts';
import { getRuntime } from '../runtime';
import { runCompatibilityProbe } from '../probe';
import { ProjectService } from '../projects/service';

const port = process.parentPort;
if (!port) throw new Error('Backend entry requires Electron utilityProcess');
let closing = false;
const projects = new ProjectService(process.env.MORPHO_DATA_DIRECTORY);
const assets = new AssetService(projects);
let probe: Awaited<ReturnType<typeof runCompatibilityProbe>> | undefined;
function send(message: unknown) { port!.postMessage(HostMessage.parse(message)); }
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
    if (closing) {
      send({ type: 'failure', id: request.id, error: 'Backend is closing' });
      return;
    }
    if (request.method === 'shutdown') {
      closing = true;
      try { const opened = await projects.request({type:'list'}); if(opened.ok) for(const p of opened.value.opened ?? []) await assets.releaseProject(p.id); await projects.shutdown(); } catch (error) { console.error(error); process.exit(1); }
      send({ type: 'closed', id: request.id });
      port!.removeAllListeners();
      process.exit(0);
    }
    const value = request.method === 'asset' ? await assets.request(request.input) : request.method === 'project' ? await projects.request(request.input) : getRuntime(probe);
    if(request.method==='project' && request.input.type==='close' && 'ok' in value && value.ok) await assets.releaseProject(request.input.projectId);
    send({type:'result',id:request.id,value});
  });
  send({ type: 'ready' });
}
start().catch((error: unknown) => {
  send({ type: 'fatal', error: error instanceof Error ? error.message : String(error) });
  process.exit(1);
});
