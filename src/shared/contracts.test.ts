import { describe, it, expect } from 'vitest';
import { EmptyRequest, HostRequest, HostMessage, RuntimeInfo } from './contracts';
describe('IPC contracts', () => {
  it('rejects unknown capabilities, fields and malformed payloads', () => {
    for (const input of [null, [], { path: 'C:/secret' }, { sql: 'SELECT 1' }]) expect(EmptyRequest.safeParse(input).success).toBe(false);
    expect(HostRequest.safeParse({ type: 'request', id: '1', method: 'sql', input: {} }).success).toBe(false);
    expect(HostRequest.safeParse({ type: 'request', id: '', method: 'runtime', input: {} }).success).toBe(false);
    expect(HostRequest.parse({ type: 'request', id: 'a', method: 'runtime', input: {} }).id).toBe('a');
  });
  it('validates host results instead of trusting static types', () => {
    expect(RuntimeInfo.safeParse({ pid: -1, node: '24', electron: '45', entry: 'a' }).success).toBe(false);
    expect(HostMessage.safeParse({ type: 'result', id: 'a', value: {} }).success).toBe(false);
    expect(HostMessage.safeParse({ type: 'fatal', error: 'load failed' }).success).toBe(true);
  });
});
