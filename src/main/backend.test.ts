import { EventEmitter } from 'node:events';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ fork: vi.fn() }));
vi.mock('electron', () => ({ utilityProcess: { fork: mocks.fork } }));
vi.mock('../backend/entry/host?modulePath', () => ({ default: 'host.js' }));
import { Backend } from './backend';

class Child extends EventEmitter {
  postMessage = vi.fn();
  kill = vi.fn(() => { this.emit('exit', 1); return true; });
}
let child: Child;
beforeEach(() => { vi.useFakeTimers(); child = new Child(); mocks.fork.mockReset().mockReturnValue(child); });
afterEach(() => vi.useRealTimers());
async function ready() {
  const backend = new Backend();
  const connecting = backend.connect();
  child.emit('message', { type: 'ready' });
  await connecting;
  return backend;
}
const info = { pid: 100, node: '24', electron: '45', entry: 'host.js' };
it('waits for handshake and shares concurrent connection attempts', async () => {
  const backend = new Backend();
  const first = backend.connect(), second = backend.connect();
  expect(first).toBe(second);
  expect(backend.state.status).toBe('connecting');
  child.emit('message', { type: 'ready' });
  await first;
  expect(backend.state.status).toBe('ready');
  expect(mocks.fork).toHaveBeenCalledTimes(1);
});
it('matches out-of-order responses by ID', async () => {
  const backend = await ready();
  const first = backend.runtime(), second = backend.runtime();
  const [a, b] = child.postMessage.mock.calls.map(call => call[0]);
  child.emit('message', { type: 'result', id: b.id, value: { ...info, pid: 200 } });
  child.emit('message', { type: 'result', id: a.id, value: info });
  expect((await first).pid).toBe(100);
  expect((await second).pid).toBe(200);
});
it('rejects pending requests on exit and ignores the old connection after reconnect', async () => {
  const backend = await ready();
  const old = child;
  const pending = expect(backend.runtime()).rejects.toThrow('disconnected');
  old.emit('exit', 9);
  await pending;
  child = new Child(); mocks.fork.mockReturnValue(child);
  const connecting = backend.connect(); child.emit('message', { type: 'ready' }); await connecting;
  old.emit('message', { type: 'fatal', error: 'late' });
  expect(backend.state.status).toBe('ready');
});
it('bounds startup and request waits', async () => {
  const backend = new Backend();
  const failed = expect(backend.connect()).rejects.toThrow('startup timed out');
  await vi.advanceTimersByTimeAsync(15_000); await failed;
  expect(backend.state.status).toBe('error');
  const healthy = await ready();
  const timeout = expect(healthy.runtime()).rejects.toThrow('request timed out');
  await vi.advanceTimersByTimeAsync(5_000); await timeout;
});
it('rejects invalid backend messages and pending calls', async () => {
  const backend = await ready();
  const failed = expect(backend.runtime()).rejects.toThrow('Invalid backend response');
  child.emit('message', { type: 'result', id: 'wrong', value: { pid: 'wrong' } });
  await failed;
  expect(backend.state.status).toBe('error');
});
it('closes cooperatively, stops admission and terminates an unresponsive child', async () => {
  const backend = await ready();
  const stopped = backend.stop();
  expect(child.postMessage.mock.calls.at(-1)![0].method).toBe('shutdown');
  await expect(backend.runtime()).rejects.toThrow('unavailable');
  await expect(backend.connect()).rejects.toThrow('closing');
  await vi.advanceTimersByTimeAsync(2_000); await stopped;
  expect(child.kill).toHaveBeenCalledOnce();
});
