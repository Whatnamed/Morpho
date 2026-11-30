import { HostMessage, HostRequest } from '../../shared/contracts';
import { getRuntime } from '../runtime';
import { runCompatibilityProbe } from '../probe';

const port = process.parentPort;
if (!port) throw new Error('Backend entry requires Electron utilityProcess');
let closing = false;
let probe: Awaited<ReturnType<typeof runCompatibilityProbe>> | undefined;
function send(message: unknown) { port!.postMessage(HostMessage.parse(message)); }
async function start() {
  if (process.argv.includes('--compatibility-probe')) probe = await runCompatibilityProbe();
  port!.on('message', ({ data }) => {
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
      send({ type: 'closed', id: request.id });
      port!.removeAllListeners();
      process.exit(0);
    }
    send({ type: 'result', id: request.id, value: getRuntime(probe) });
  });
  send({ type: 'ready' });
}
start().catch((error: unknown) => {
  send({ type: 'fatal', error: error instanceof Error ? error.message : String(error) });
  process.exit(1);
});
