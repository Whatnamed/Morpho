import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { CredentialStatus, CredentialConnection } from '../shared/model-config';
import { writeAtomicJson } from '../backend/config/atomic-json';

type Vault = { available(): boolean; encrypt(value: string): Buffer; decrypt(value: Buffer): string };
const Ciphertext = z.strictObject({ version: z.literal(1), ciphertext: z.base64() });
const Binding = z.strictObject({ providerId: z.uuid(), baseUrl: z.string(), protocol: z.string(), key: z.string().min(1) });
type Binding = z.infer<typeof Binding>;

export class Credentials {
  private readonly temporary = new Map<string, Binding>();
  constructor(private readonly directory: string, private readonly vault: Vault) {}
  private path(ref: string) { return join(this.directory, 'credentials', z.uuid().parse(ref) + '.json'); }

  resolve(provider: CredentialConnection): { status: CredentialStatus; key?: string } {
    const ref = provider.credentialRef;
    const matches = (value: Binding) => value.providerId === provider.id &&
      value.baseUrl === provider.baseUrl && value.protocol === provider.protocol;
    const memory = this.temporary.get(ref);
    if (memory && matches(memory)) return { status: 'temporary', key: memory.key };
    let raw: string;
    try { raw = readFileSync(this.path(ref), 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: this.vault.available() ? 'missing' : 'unavailable' };
      return { status: 'unreadable' };
    }
    if (!this.vault.available()) return { status: 'unavailable' };
    try {
      const { ciphertext } = Ciphertext.parse(JSON.parse(raw));
      const value = Binding.parse(JSON.parse(this.vault.decrypt(Buffer.from(ciphertext, 'base64'))));
      return matches(value) ? { status: 'saved', key: value.key } : { status: 'unreadable' };
    } catch { return { status: 'unreadable' }; }
  }

  save(provider: CredentialConnection, key: string, temporary: boolean) {
    const ref = provider.credentialRef;
    const binding = { providerId: provider.id, baseUrl: provider.baseUrl, protocol: provider.protocol, key };
    if (temporary) {
      this.remove(ref);
      this.temporary.set(ref, binding);
    } else {
      if (!this.vault.available()) throw new Error('系统安全存储不可用。请选择仅当次使用。');
      try {
        const ciphertext = this.vault.encrypt(JSON.stringify(binding)).toString('base64');
        writeAtomicJson(this.path(ref), { version: 1, ciphertext });
      } catch { throw new Error('无法加密保存凭证，请检查系统安全存储或选择仅当次使用。'); }
      this.temporary.delete(ref);
    }
  }

  remove(ref: string) {
    this.temporary.delete(ref);
    try { rmSync(this.path(ref), { force: true }); }
    catch { throw new Error('无法移除磁盘上的旧凭证，请检查凭证目录权限。'); }
  }
}
