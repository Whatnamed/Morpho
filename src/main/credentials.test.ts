import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { Provider } from '../shared/model-config';
import { Credentials } from './credentials';

it('uses only explicit in-memory credentials when encryption is unavailable, binds encrypted keys to targets, and permits recovery', () => {
  const root = mkdtempSync(join(tmpdir(), 'morpho-credential-test-'));
  const provider: Provider = { id: randomUUID(), credentialRef: randomUUID(), name: 'Fixture', protocol: 'openai-responses', baseUrl: 'http://localhost:8123' };
  const key = 'morpho-unit-test-synthetic-key';
  let available = false;
  let unreadable = false;
  const vault = {
    available: () => available,
    encrypt: (value: string) => Buffer.from(value).reverse(),
    decrypt: (value: Buffer) => {
      if (unreadable) throw new Error('test decrypt error');
      return value.reverse().toString();
    }
  };
  try {
    const credentials = new Credentials(root, vault);
    const path = join(root, 'credentials', provider.credentialRef + '.json');
    expect(credentials.resolve(provider)).toEqual({ status: 'unavailable' });
    expect(() => credentials.save(provider, key, false)).toThrow(/当次/);
    credentials.save(provider, key, true);
    expect(credentials.resolve(provider)).toEqual({ status: 'temporary', key });
    expect(() => readFileSync(path)).toThrow();
    expect(new Credentials(root, vault).resolve(provider)).toEqual({ status: 'unavailable' });
    available = true;
    credentials.save(provider, key, false);
    expect(readFileSync(path, 'utf8')).not.toContain(key);
    expect(new Credentials(root, vault).resolve(provider)).toEqual({ status: 'saved', key });
    expect(credentials.resolve({ ...provider, baseUrl: 'http://localhost:8124' })).toEqual({ status: 'unreadable' });
    expect(credentials.resolve({ ...provider, protocol: 'anthropic-messages' })).toEqual({ status: 'unreadable' });
    unreadable = true;
    expect(credentials.resolve(provider)).toEqual({ status: 'unreadable' });
    credentials.save(provider, key, true);
    expect(credentials.resolve(provider)).toEqual({ status: 'temporary', key });
    expect(new Credentials(root, vault).resolve(provider)).toEqual({ status: 'missing' });
    credentials.remove(provider.credentialRef);
    expect(credentials.resolve(provider)).toEqual({ status: 'missing' });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
