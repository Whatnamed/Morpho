import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { replaceFileAtomically } from '../storage/atomic-file';

export function writeAtomicJson(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  replaceFileAtomically(path, JSON.stringify(value, null, 2) + '\n');
}
