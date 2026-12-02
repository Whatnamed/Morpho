import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:net';

const profile = await mkdtemp(join(tmpdir(), 'morpho-dev-test-'));
const socket = createServer();
socket.listen(0, '127.0.0.1');
await once(socket, 'listening');
const port = socket.address().port;
await new Promise(resolve => socket.close(resolve));
const imageSocket=createServer();imageSocket.listen(0,'127.0.0.1');await once(imageSocket,'listening');
const imagePort=imageSocket.address().port;await new Promise(resolve=>imageSocket.close(resolve));
const dev = spawn(process.execPath, [process.env.npm_execpath, 'run', 'dev', '--', '--remoteDebuggingPort', String(port), '--', '--compatibility-probe', '--user-data-dir=' + profile], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, MORPHO_DATA_DIRECTORY: join(profile, 'catalog'), MORPHO_TEST_IMAGE_ORIGIN:'http://127.0.0.1:'+imagePort } });
const endpoint = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Dev Electron did not start')), 30_000);
  dev.once('exit', code => { clearTimeout(timer); reject(new Error('Dev exited: ' + code)); });
  const output = data => {
    process.stdout.write(data);
    const match = String(data).match(/DevTools listening on (ws:\/\/\S+)/);
    if (match) { clearTimeout(timer); resolve(match[1]); }
  };
  dev.stdout.on('data', output);
  dev.stderr.on('data', output);
});
try {
  const url = await endpoint;
  const tests = spawn(process.execPath, ['node_modules/@playwright/test/cli.js', 'test', '--project=dev', '--grep=real utilityProcess'], {
    stdio: 'inherit', windowsHide: true, env: { ...process.env, MORPHO_CDP_URL: url, MORPHO_DEV_TEST_PROFILE:profile, MORPHO_DEV_IMAGE_PORT:String(imagePort) }
  });
  const [code] = await once(tests, 'exit');
  process.exitCode = code ?? 1;
  if (dev.exitCode === null) await Promise.race([once(dev, 'exit'), new Promise((_, reject) => setTimeout(() => reject(new Error('Dev application left running')), 10_000))]);
} finally {
  if (dev.exitCode === null) {
    const cleanup = spawn('taskkill', ['/PID', String(dev.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    await once(cleanup, 'exit');
  }
  await rm(profile, { recursive: true, force: true });
}
