import { DatabaseSync, backup } from 'node:sqlite';
import { existsSync } from 'node:fs';

export const schemaVersion = 4;
export const applicationId = 0x4d4f5250;
export class ProjectError extends Error {
  constructor(readonly code: 'conflict' | 'invalid' | 'closed' | 'corrupt' | 'newer-schema' | 'storage' | 'identity' | 'not-project', message: string, readonly baseline?: number, readonly current?: unknown) { super(message); }
}
export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try { const result = work(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
export function check(db: DatabaseSync) {
  if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').all().length) throw new ProjectError('corrupt', 'Project integrity check failed');
}
export async function consistentBackup(db: DatabaseSync, destination: string) {
  if (existsSync(destination)) throw new ProjectError('invalid', 'Backup destination already exists');
  await backup(db, destination);
  const copy = new DatabaseSync(destination, { readOnly: true });
  try { check(copy); } finally { copy.close(); }
}
export interface Migration { version: number; irreversible: boolean; sql: string }
// Schema 1 is the first desktop format; add real subsequent versions here.
export const fileSchema = `
CREATE TABLE project_files (id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, name TEXT NOT NULL, type TEXT NOT NULL, bytes REAL NOT NULL, mtime REAL NOT NULL, status TEXT NOT NULL, assetId TEXT REFERENCES assets(id)) STRICT;
CREATE TABLE asset_metadata (asset_id TEXT PRIMARY KEY REFERENCES assets(id), metadata TEXT NOT NULL, mtime REAL NOT NULL, ctime REAL NOT NULL) STRICT;
`;
export const workbenchSchema = `
CREATE TABLE revision_files (revision_id TEXT NOT NULL REFERENCES revisions(id), file_id TEXT NOT NULL REFERENCES project_files(id), role TEXT NOT NULL, PRIMARY KEY(revision_id,file_id,role)) STRICT;
CREATE TRIGGER immutable_rev_files_update BEFORE UPDATE ON revision_files BEGIN SELECT RAISE(ABORT,'Immutable file reference'); END;
CREATE TRIGGER immutable_rev_files_delete BEFORE DELETE ON revision_files BEGIN SELECT RAISE(ABORT,'Immutable file reference'); END;
CREATE TRIGGER immutable_rev_files_insert BEFORE INSERT ON revision_files WHEN EXISTS(SELECT 1 FROM objects WHERE head_revision_id=NEW.revision_id) BEGIN SELECT RAISE(ABORT,'Published revision'); END;
CREATE TABLE view_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL CHECK(json_valid(value)), updated_at TEXT NOT NULL) STRICT;
`;
export const sessionSchema = `
CREATE TABLE sessions (
 id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES project(id), name TEXT NOT NULL,
 selected INTEGER NOT NULL CHECK(selected IN (0,1)), updated INTEGER NOT NULL,
 draft TEXT NOT NULL DEFAULT '{"text":"","refs":[]}' CHECK(json_valid(draft)), modelId TEXT, thinking TEXT
) STRICT;
CREATE UNIQUE INDEX selected_session ON sessions(projectId) WHERE selected=1;
CREATE TABLE runs (
 id TEXT PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id), started INTEGER NOT NULL, ended INTEGER,
 status TEXT NOT NULL CHECK(status IN ('running','completed','failed','stopped','interrupted','awaiting_approval')), reason TEXT,
 UNIQUE(sessionId,id)
) STRICT;
CREATE UNIQUE INDEX active_run ON runs(sessionId) WHERE status='running';
CREATE TABLE session_entries (
 sessionId TEXT NOT NULL, seq INTEGER NOT NULL, runId TEXT NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)),
 PRIMARY KEY(sessionId,seq), FOREIGN KEY(sessionId,runId) REFERENCES runs(sessionId,id)
) STRICT;
CREATE TRIGGER immutable_entries_update BEFORE UPDATE ON session_entries BEGIN SELECT RAISE(ABORT,'Immutable session history'); END;
CREATE TRIGGER immutable_entries_delete BEFORE DELETE ON session_entries BEGIN SELECT RAISE(ABORT,'Immutable session history'); END;
CREATE TABLE compaction_checkpoints (
 sessionId TEXT NOT NULL, through INTEGER NOT NULL, summary TEXT NOT NULL, modelId TEXT NOT NULL,
 PRIMARY KEY(sessionId,through), FOREIGN KEY(sessionId,through) REFERENCES session_entries(sessionId,seq)
) STRICT;
CREATE TRIGGER immutable_checkpoint_update BEFORE UPDATE ON compaction_checkpoints BEGIN SELECT RAISE(ABORT,'Immutable checkpoint'); END;
CREATE TRIGGER immutable_checkpoint_delete BEFORE DELETE ON compaction_checkpoints BEGIN SELECT RAISE(ABORT,'Immutable checkpoint'); END;
`;
export const projectMigrations: Migration[] = [
  { version: 2, irreversible: false, sql: fileSchema },
  { version: 3, irreversible: false, sql: workbenchSchema },
  { version: 4, irreversible: false, sql: sessionSchema }
];
export async function migrate(db: DatabaseSync, migrations: Migration[], destination: string) {
  let version = Number(db.prepare('PRAGMA user_version').get()!.user_version);
  const pending = migrations.filter(m => m.version > version);
  if (pending.some((m, i) => m.version !== version + i + 1)) throw new ProjectError('invalid', 'Migration sequence has a gap');
  if (pending.some(m => m.irreversible)) await consistentBackup(db, destination);
  for (const migration of pending) {
    transaction(db, () => { db.exec(migration.sql); check(db); db.exec(`PRAGMA user_version = ${migration.version}`); });
    version = migration.version;
  }
}
export const initialSchema = `
CREATE TABLE project (id TEXT PRIMARY KEY, name TEXT NOT NULL) STRICT;
CREATE TABLE objects (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('image','document','topic','link','deliverable')),
 head_revision_id TEXT NOT NULL, row_version INTEGER NOT NULL CHECK(row_version > 0), active INTEGER NOT NULL CHECK(active IN (0,1)),
 FOREIGN KEY(id,head_revision_id) REFERENCES revisions(object_id,id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TABLE revisions (id TEXT PRIMARY KEY, object_id TEXT NOT NULL REFERENCES objects(id) DEFERRABLE INITIALLY DEFERRED, content TEXT NOT NULL CHECK(json_valid(content)), UNIQUE(object_id,id)) STRICT;
CREATE TABLE assets (id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, ownership TEXT NOT NULL, mime TEXT NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL) STRICT;
CREATE TABLE revision_assets (revision_id TEXT NOT NULL REFERENCES revisions(id), asset_id TEXT NOT NULL REFERENCES assets(id), role TEXT NOT NULL, PRIMARY KEY(revision_id,asset_id,role)) STRICT;
CREATE TABLE revision_inputs (revision_id TEXT NOT NULL REFERENCES revisions(id), input_id TEXT NOT NULL REFERENCES revisions(id), purpose TEXT NOT NULL, intent TEXT NOT NULL, PRIMARY KEY(revision_id,input_id,purpose), CHECK(revision_id != input_id)) STRICT;
CREATE TABLE instances (id TEXT PRIMARY KEY, object_id TEXT NOT NULL REFERENCES objects(id), fixed_revision_id TEXT, geometry TEXT NOT NULL CHECK(json_valid(geometry)), row_version INTEGER NOT NULL CHECK(row_version > 0), removed INTEGER NOT NULL CHECK(removed IN (0,1)), FOREIGN KEY(object_id,fixed_revision_id) REFERENCES revisions(object_id,id)) STRICT;
CREATE TRIGGER immutable_revision_update BEFORE UPDATE ON revisions BEGIN SELECT RAISE(ABORT,'Immutable revision'); END;
CREATE TRIGGER immutable_revision_delete BEFORE DELETE ON revisions BEGIN SELECT RAISE(ABORT,'Immutable revision'); END;
CREATE TRIGGER immutable_asset_update BEFORE UPDATE ON assets BEGIN SELECT RAISE(ABORT,'Immutable asset'); END;
CREATE TRIGGER immutable_asset_delete BEFORE DELETE ON assets BEGIN SELECT RAISE(ABORT,'Immutable asset'); END;
CREATE TRIGGER immutable_refs_update BEFORE UPDATE ON revision_assets BEGIN SELECT RAISE(ABORT,'Immutable reference'); END;
CREATE TRIGGER immutable_refs_delete BEFORE DELETE ON revision_assets BEGIN SELECT RAISE(ABORT,'Immutable reference'); END;
CREATE TRIGGER immutable_inputs_update BEFORE UPDATE ON revision_inputs BEGIN SELECT RAISE(ABORT,'Immutable source'); END;
CREATE TRIGGER immutable_inputs_delete BEFORE DELETE ON revision_inputs BEGIN SELECT RAISE(ABORT,'Immutable source'); END;
CREATE TRIGGER immutable_refs_insert BEFORE INSERT ON revision_assets WHEN EXISTS(SELECT 1 FROM objects WHERE head_revision_id=NEW.revision_id) BEGIN SELECT RAISE(ABORT,'Published revision'); END;
CREATE TRIGGER immutable_inputs_insert BEFORE INSERT ON revision_inputs WHEN EXISTS(SELECT 1 FROM objects WHERE head_revision_id=NEW.revision_id) BEGIN SELECT RAISE(ABORT,'Published revision'); END;
`;
