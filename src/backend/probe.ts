import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProbeReport } from '../shared/contracts';

async function packageVersion(entry: string): Promise<string> {
  const path = join(dirname(fileURLToPath(entry)), '../package.json');
  return JSON.parse(await readFile(path, 'utf8')).version;
}

export async function runCompatibilityProbe() {
  const corePath = import.meta.resolve('@earendil-works/pi-agent-core');
  const aiPath = import.meta.resolve('@earendil-works/pi-ai');
  const core = await import('@earendil-works/pi-agent-core');
  const ai = await import('@earendil-works/pi-ai');
  const models = ai.createModels();
  const agent = new core.Agent({ streamFn: models.streamSimple.bind(models), toolExecution: 'sequential' });
  assert.equal(agent.state.isStreaming, false);
  assert.equal(typeof models.streamSimple, 'function');
  assert.equal(typeof models.getModel, 'function');
  assert.ok(Number(process.versions.node.split('.')[0]) >= 22);

  const { DatabaseSync, backup } = await import('node:sqlite');
  const directory = await mkdtemp(join(tmpdir(), 'morpho-host-probe-'));
  let db: InstanceType<typeof DatabaseSync> | undefined;
  let copy: InstanceType<typeof DatabaseSync> | undefined;
  try {
    db = new DatabaseSync(join(directory, 'source.sqlite'));
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');
    const journalMode = db.prepare('PRAGMA journal_mode').get()!.journal_mode;
    const synchronous = db.prepare('PRAGMA synchronous').get()!.synchronous;
    const foreignKeys = db.prepare('PRAGMA foreign_keys').get()!.foreign_keys;
    db.exec('CREATE TABLE parent(id INTEGER PRIMARY KEY); CREATE TABLE child(parent_id INTEGER REFERENCES parent(id)); CREATE VIRTUAL TABLE search USING fts5(body)');
    db.exec("BEGIN; INSERT INTO parent VALUES(1); INSERT INTO child VALUES(1); INSERT INTO search VALUES('morpho desktop'); COMMIT");
    assert.equal(db.prepare('SELECT count(*) AS n FROM child').get()!.n, 1);
    assert.throws(() => db!.exec('INSERT INTO child VALUES(999)'), /FOREIGN KEY/);
    const ftsMatches = db.prepare("SELECT count(*) AS n FROM search WHERE search MATCH 'desktop'").get()!.n;
    await backup(db, join(directory, 'backup.sqlite'));
    copy = new DatabaseSync(join(directory, 'backup.sqlite'), { readOnly: true });
    const backupRows = copy.prepare('SELECT count(*) AS n FROM child').get()!.n;
    assert.equal(copy.prepare("SELECT body FROM search WHERE search MATCH 'desktop'").get()!.body, 'morpho desktop');
    const sqlite = db.prepare('SELECT sqlite_version() AS version').get()!.version;
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return ProbeReport.parse({
      sqlite, journalMode, synchronous, foreignKeys, committed: true, foreignKeyRejected: true,
      ftsMatches, backupRows, piCore: await packageVersion(corePath), piAi: await packageVersion(aiPath),
      piCorePath: fileURLToPath(corePath), piAiPath: fileURLToPath(aiPath)
    });
  } finally {
    copy?.close();
    db?.close();
    await rm(directory, { recursive: true, force: true });
  }
}
