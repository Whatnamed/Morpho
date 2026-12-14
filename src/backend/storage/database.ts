import { DatabaseSync, backup } from 'node:sqlite';
import { existsSync } from 'node:fs';

export const schemaVersion = 18;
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
export const contextMemorySchema = `
CREATE TABLE project_settings (
 project_id TEXT PRIMARY KEY REFERENCES project(id),
 overview TEXT NOT NULL DEFAULT '',
 instructions TEXT NOT NULL DEFAULT '',
 row_version INTEGER NOT NULL DEFAULT 1 CHECK(row_version > 0),
 updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE project_skill_overrides (
 skill_id TEXT PRIMARY KEY,
 mode TEXT NOT NULL CHECK(mode IN ('inherit','enable','disable')),
 updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE memory_revisions (
 id TEXT PRIMARY KEY,
 project_id TEXT NOT NULL REFERENCES project(id),
 version INTEGER NOT NULL CHECK(version > 0),
 content TEXT NOT NULL,
 parent_revision_id TEXT REFERENCES memory_revisions(id),
 actor TEXT NOT NULL CHECK(actor IN ('user','agent','undo')),
 summary TEXT NOT NULL DEFAULT '',
 source_kind TEXT NOT NULL CHECK(source_kind IN ('user_edit','user_message','ui_explicit','undo')),
 source_session_id TEXT,
 source_seq INTEGER,
 source_run_id TEXT,
 source_excerpt TEXT NOT NULL DEFAULT '',
 created_at INTEGER NOT NULL,
 UNIQUE(project_id, version)
) STRICT;
CREATE TRIGGER immutable_memory_rev_update BEFORE UPDATE ON memory_revisions BEGIN SELECT RAISE(ABORT,'Immutable memory revision'); END;
CREATE TRIGGER immutable_memory_rev_delete BEFORE DELETE ON memory_revisions BEGIN SELECT RAISE(ABORT,'Immutable memory revision'); END;
CREATE TABLE memory_state (
 project_id TEXT PRIMARY KEY REFERENCES project(id),
 current_revision_id TEXT REFERENCES memory_revisions(id),
 row_version INTEGER NOT NULL DEFAULT 0 CHECK(row_version >= 0),
 updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE revision_memory_refs (
 revision_id TEXT PRIMARY KEY REFERENCES revisions(id),
 memory_revision_id TEXT REFERENCES memory_revisions(id),
 memory_version INTEGER NOT NULL CHECK(memory_version >= 0),
 coverage TEXT NOT NULL CHECK(coverage IN ('empty','full','partial','omitted')),
 delivered_chars INTEGER NOT NULL DEFAULT 0 CHECK(delivered_chars >= 0),
 total_chars INTEGER NOT NULL DEFAULT 0 CHECK(total_chars >= 0),
 session_id TEXT,
 run_id TEXT
) STRICT;
CREATE TRIGGER immutable_rev_mem_update BEFORE UPDATE ON revision_memory_refs BEGIN SELECT RAISE(ABORT,'Immutable memory provenance'); END;
CREATE TRIGGER immutable_rev_mem_delete BEFORE DELETE ON revision_memory_refs BEGIN SELECT RAISE(ABORT,'Immutable memory provenance'); END;
CREATE TRIGGER immutable_rev_mem_insert BEFORE INSERT ON revision_memory_refs WHEN EXISTS(SELECT 1 FROM objects WHERE head_revision_id=NEW.revision_id) BEGIN SELECT RAISE(ABORT,'Published revision'); END;
CREATE TABLE run_deliveries (
 run_id TEXT PRIMARY KEY REFERENCES runs(id),
 delivered_through_seq INTEGER NOT NULL DEFAULT 0 CHECK(delivered_through_seq >= 0),
 memory_revision_id TEXT REFERENCES memory_revisions(id),
 memory_version INTEGER NOT NULL DEFAULT 0 CHECK(memory_version >= 0),
 memory_coverage TEXT NOT NULL DEFAULT 'empty' CHECK(memory_coverage IN ('empty','full','partial','omitted')),
 delivered_chars INTEGER NOT NULL DEFAULT 0 CHECK(delivered_chars >= 0),
 total_chars INTEGER NOT NULL DEFAULT 0 CHECK(total_chars >= 0)
) STRICT;
`;
export const imageSchema = `
CREATE TABLE image_operations (
 id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES project(id), sessionId TEXT, runId TEXT,
 status TEXT NOT NULL CHECK(status IN ('pending','approved','cancelled')), plan TEXT NOT NULL CHECK(json_valid(plan)),
 approved TEXT CHECK(json_valid(approved)), identity TEXT, authorizedAt INTEGER, observed INTEGER NOT NULL DEFAULT 0,
 FOREIGN KEY(sessionId,runId) REFERENCES runs(sessionId,id)
) STRICT;
CREATE TABLE image_operation_refs (
 operationId TEXT NOT NULL REFERENCES image_operations(id), position INTEGER NOT NULL, assetId TEXT NOT NULL REFERENCES assets(id),
 objectId TEXT NOT NULL, revisionId TEXT NOT NULL, purpose TEXT NOT NULL, PRIMARY KEY(operationId,position),
 FOREIGN KEY(objectId,revisionId) REFERENCES revisions(object_id,id)
) STRICT;
CREATE TABLE image_slots (
 id TEXT PRIMARY KEY, operationId TEXT NOT NULL REFERENCES image_operations(id), position INTEGER NOT NULL,
 cancelled INTEGER NOT NULL DEFAULT 0,error TEXT, UNIQUE(operationId,position)
) STRICT;
CREATE TABLE image_attempts (
 id TEXT PRIMARY KEY, slotId TEXT NOT NULL REFERENCES image_slots(id), identity TEXT NOT NULL, taskId TEXT,
 remote TEXT NOT NULL CHECK(remote IN ('intent','submitted','unknown','failed','succeeded')),
 locator TEXT, credits INTEGER, error TEXT, assetId TEXT NOT NULL UNIQUE, objectId TEXT NOT NULL UNIQUE,
 revisionId TEXT NOT NULL UNIQUE, instanceId TEXT NOT NULL UNIQUE, digest TEXT, format TEXT
) STRICT;
CREATE TABLE image_results (
 attemptId TEXT NOT NULL REFERENCES image_attempts(id), resultIndex INTEGER NOT NULL CHECK(resultIndex=0),
 assetId TEXT NOT NULL UNIQUE REFERENCES assets(id), objectId TEXT NOT NULL UNIQUE REFERENCES objects(id),
 revisionId TEXT NOT NULL UNIQUE REFERENCES revisions(id), PRIMARY KEY(attemptId,resultIndex)
) STRICT;
`;
const activityTime = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const contentChanges = [
  ['project', 'UPDATE OF name', 'OLD.name != NEW.name'],
  ['instances', 'INSERT'], ['instances', 'UPDATE'], ['instances', 'DELETE'],
  ['objects', 'UPDATE'], ['revisions', 'INSERT'], ['assets', 'INSERT'],
  ['project_settings', 'INSERT'], ['project_settings', 'UPDATE', 'NEW.overview != OLD.overview OR NEW.instructions != OLD.instructions'],
  ['project_skill_overrides', 'INSERT'], ['project_skill_overrides', 'UPDATE'], ['project_skill_overrides', 'DELETE'],
  ['sessions', 'UPDATE OF draft', 'NEW.draft != OLD.draft'], ['sessions', 'UPDATE OF name', 'NEW.name != OLD.name'],
  ['session_entries', 'INSERT'], ['memory_revisions', 'INSERT']
];
export const projectPresentationSchema = `
CREATE TABLE project_presentation (id INTEGER PRIMARY KEY CHECK(id=1), updatedAt INTEGER, canvasRevision INTEGER NOT NULL DEFAULT 0) STRICT;
INSERT INTO project_presentation(id) VALUES(1);
CREATE TABLE project_covers (kind TEXT PRIMARY KEY CHECK(kind IN ('manual','auto')), revision TEXT NOT NULL, data BLOB) STRICT;
${contentChanges.map(([table, event, condition], i) => `
CREATE TRIGGER project_update_${i} AFTER ${event} ON ${table} ${condition ? `WHEN ${condition}` : ''} BEGIN
  UPDATE project_presentation SET updatedAt=max(coalesce(updatedAt,0),${activityTime})
  ${['instances', 'objects', 'revisions'].includes(table) ? ',canvasRevision=canvasRevision+1' : ''};
END;`).join('')}
`;
export const searchSchema = `
CREATE TABLE search_documents (source TEXT PRIMARY KEY, observation TEXT NOT NULL, version TEXT, state TEXT NOT NULL) STRICT;
CREATE TABLE search_fragments (id INTEGER PRIMARY KEY, source TEXT NOT NULL, unit INTEGER NOT NULL, offset INTEGER NOT NULL,
  body TEXT NOT NULL, UNIQUE(source,unit,offset)) STRICT;
CREATE VIRTUAL TABLE search_terms USING fts5(words, short, tokenize='unicode61');
CREATE VIRTUAL TABLE search_substrings USING fts5(body, tokenize='trigram', content='search_fragments', content_rowid='id');
`;
const explorationSchema = `
CREATE TABLE exploration_batches (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  session_id TEXT, run_id TEXT, anchor_instance_id TEXT REFERENCES instances(id),
  anchor_section_id TEXT REFERENCES canvas_groups(id), work_point TEXT CHECK(json_valid(work_point)),
  retained_at TEXT CHECK(json_valid(retained_at)), retained_attempt INTEGER,
  closed INTEGER NOT NULL DEFAULT 0 CHECK(closed IN (0,1)),
  FOREIGN KEY(session_id,run_id) REFERENCES runs(sessionId,id)
) STRICT;
CREATE INDEX exploration_session ON exploration_batches(session_id,run_id);
CREATE TABLE exploration_sources (
  batch_id TEXT NOT NULL REFERENCES exploration_batches(id),
  revision_id TEXT NOT NULL REFERENCES revisions(id), PRIMARY KEY(batch_id,revision_id)
) STRICT;
CREATE TABLE exploration_items (
  object_id TEXT PRIMARY KEY REFERENCES objects(id), batch_id TEXT NOT NULL REFERENCES exploration_batches(id),
  revision_id TEXT NOT NULL, position INTEGER NOT NULL, promoted_at INTEGER,
  attempt_id TEXT UNIQUE REFERENCES image_attempts(id),
  FOREIGN KEY(object_id,revision_id) REFERENCES revisions(object_id,id)
) STRICT;
CREATE INDEX exploration_order ON exploration_items(batch_id,position);
CREATE TABLE exploration_images (
  operation_id TEXT PRIMARY KEY REFERENCES image_operations(id),
  batch_id TEXT NOT NULL REFERENCES exploration_batches(id),
  direction_id TEXT REFERENCES exploration_items(object_id)
) STRICT;
CREATE INDEX exploration_images_batch ON exploration_images(batch_id);

INSERT INTO exploration_batches(id,title,created_at,updated_at,session_id,run_id,anchor_instance_id,work_point,closed)
SELECT o.id, coalesce(nullif(substr(trim(json_extract(coalesce(o.approved,o.plan),'$.prompt')),1,80),''),'图像探索'),
  coalesce(o.authorizedAt, runs.started,0),
  max(coalesce(o.authorizedAt,runs.started,0),coalesce((SELECT max(t.created_at) FROM image_slots s JOIN image_attempts a ON a.slotId=s.id
    JOIN image_results r ON r.attemptId=a.id JOIN revision_activity t ON t.revision_id=r.revisionId WHERE s.operationId=o.id),0)),
  o.sessionId,o.runId,
  (SELECT i.id FROM instances i JOIN image_operation_refs f ON f.operationId=o.id AND f.objectId=i.object_id
    WHERE i.id=json_extract(coalesce(o.approved,o.plan),'$.sourceInstanceId') AND
    (json_type(coalesce(o.approved,o.plan),'$.editor')='object' OR (SELECT count(DISTINCT objectId) FROM image_operation_refs WHERE operationId=o.id)=1)),
  json_extract(coalesce(o.approved,o.plan),'$.workPoint'),1
FROM image_operations o LEFT JOIN runs ON runs.id=o.runId
WHERE o.status='approved' AND
  (json_extract(coalesce(o.approved,o.plan),'$.parameters.count')>CASE WHEN json_type(coalesce(o.approved,o.plan),'$.editor')='object' THEN 1 ELSE 2 END);
INSERT INTO exploration_images SELECT id,id,NULL FROM exploration_batches;
INSERT INTO exploration_sources
  SELECT DISTINCT b.id,r.revisionId FROM exploration_batches b JOIN image_operation_refs r ON r.operationId=b.id;
INSERT OR IGNORE INTO exploration_sources
  SELECT b.id,r.id FROM exploration_batches b JOIN image_operations o ON o.id=b.id
  JOIN revisions r ON r.id=json_extract(coalesce(o.approved,o.plan),'$.editor.source.revisionId')
    AND r.object_id=json_extract(coalesce(o.approved,o.plan),'$.editor.source.objectId');
INSERT INTO exploration_items
  SELECT r.objectId,b.id,r.revisionId,s.position,
    CASE WHEN EXISTS(SELECT 1 FROM instances i WHERE i.object_id=r.objectId) THEN 0 END, a.id
  FROM exploration_batches b JOIN image_slots s ON s.operationId=b.id JOIN image_attempts a ON a.slotId=s.id
  JOIN image_results r ON r.attemptId=a.id;

CREATE TRIGGER exploration_place AFTER INSERT ON instances WHEN NEW.removed=0 BEGIN
  UPDATE exploration_items SET promoted_at=${activityTime} WHERE object_id=NEW.object_id AND promoted_at IS NULL;
END;
CREATE TRIGGER exploration_first_restore AFTER UPDATE OF removed,object_id ON instances WHEN NEW.removed=0 BEGIN
  UPDATE exploration_items SET promoted_at=${activityTime} WHERE object_id=NEW.object_id AND promoted_at IS NULL;
END;
CREATE TRIGGER exploration_result AFTER INSERT ON image_results BEGIN
  INSERT INTO exploration_items
    SELECT NEW.objectId,l.batch_id,NEW.revisionId,
      CASE WHEN l.direction_id IS NOT NULL THEN coalesce((SELECT max(position)+1 FROM exploration_items WHERE batch_id=l.batch_id),0)
        ELSE s.position END,
      CASE WHEN EXISTS(SELECT 1 FROM instances WHERE object_id=NEW.objectId) THEN ${activityTime} END,NEW.attemptId
    FROM image_attempts a JOIN image_slots s ON s.id=a.slotId JOIN exploration_images l ON l.operation_id=s.operationId
    WHERE a.id=NEW.attemptId;
END;
CREATE TRIGGER exploration_item_activity AFTER UPDATE OF promoted_at ON exploration_items BEGIN
  UPDATE exploration_batches SET updated_at=max(updated_at,${activityTime}) WHERE id=NEW.batch_id;
END;
CREATE TRIGGER exploration_item_added AFTER INSERT ON exploration_items BEGIN
  UPDATE exploration_batches SET updated_at=max(updated_at,${activityTime}) WHERE id=NEW.batch_id;
END;
CREATE TRIGGER exploration_content_activity AFTER UPDATE OF head_revision_id,active ON objects
  WHEN OLD.head_revision_id!=NEW.head_revision_id OR OLD.active!=NEW.active BEGIN
  UPDATE exploration_batches SET updated_at=max(updated_at,${activityTime})
    WHERE id=(SELECT batch_id FROM exploration_items WHERE object_id=NEW.id);
END;
CREATE TRIGGER exploration_project_activity AFTER UPDATE OF updated_at ON exploration_batches BEGIN
  UPDATE project_presentation SET updatedAt=max(coalesce(updatedAt,0),NEW.updated_at) WHERE id=1;
END;
CREATE TRIGGER exploration_project_created AFTER INSERT ON exploration_batches BEGIN
  UPDATE project_presentation SET updatedAt=max(coalesce(updatedAt,0),NEW.updated_at) WHERE id=1;
END;
DROP VIEW discoverable_objects;
CREATE VIEW discoverable_objects AS SELECT o.rowid AS sort_id,o.* FROM objects o WHERE o.active=1
  AND NOT EXISTS(SELECT 1 FROM exploration_items e WHERE e.object_id=o.id AND e.promoted_at IS NULL)
  AND (NOT EXISTS(SELECT 1 FROM instances i WHERE i.object_id=o.id AND i.removed=0)
    OR EXISTS(SELECT 1 FROM instances i WHERE i.object_id=o.id AND i.removed=0 AND i.hidden=0));
CREATE VIEW discoverable_files AS SELECT f.* FROM active_project_files f WHERE NOT EXISTS(
  SELECT 1 FROM image_results r JOIN exploration_items i ON i.object_id=r.objectId JOIN objects o ON o.id=i.object_id
  WHERE f.assetId=r.assetId AND (i.promoted_at IS NULL OR o.active=0));
`;
export const projectMigrations: Migration[] = [
  { version: 2, irreversible: false, sql: fileSchema },
  { version: 3, irreversible: false, sql: workbenchSchema },
  { version: 4, irreversible: false, sql: sessionSchema },
  { version: 5, irreversible: false, sql: contextMemorySchema },
  { version: 6, irreversible: false, sql: imageSchema },
  { version: 7, irreversible: false, sql: projectPresentationSchema },
  { version: 8, irreversible: false, sql: `
    CREATE TABLE canvas_groups(id TEXT PRIMARY KEY,kind TEXT NOT NULL CHECK(kind IN ('section','stack')),title TEXT NOT NULL,
      geometry TEXT NOT NULL CHECK(json_valid(geometry)),row_version INTEGER NOT NULL,removed INTEGER NOT NULL CHECK(removed IN (0,1)),
      locked INTEGER NOT NULL DEFAULT 0 CHECK(locked IN (0,1)),coverId TEXT REFERENCES instances(id)) STRICT;
    ALTER TABLE objects ADD COLUMN attributes TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(attributes));
    ALTER TABLE instances ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0 CHECK(hidden IN (0,1));
    ALTER TABLE instances ADD COLUMN locked INTEGER NOT NULL DEFAULT 0 CHECK(locked IN (0,1));
    ALTER TABLE instances ADD COLUMN sectionId TEXT REFERENCES canvas_groups(id);
    ALTER TABLE instances ADD COLUMN stackId TEXT REFERENCES canvas_groups(id);
    CREATE INDEX placement_visibility ON instances(object_id,removed,hidden);
    CREATE VIEW discoverable_objects AS SELECT o.rowid AS sort_id,o.* FROM objects o WHERE o.active=1 AND
      (NOT EXISTS(SELECT 1 FROM instances i WHERE i.object_id=o.id AND i.removed=0)
      OR EXISTS(SELECT 1 FROM instances i WHERE i.object_id=o.id AND i.removed=0 AND i.hidden=0));
    ${['INSERT','UPDATE'].map(event => `CREATE TRIGGER group_${event} AFTER ${event} ON canvas_groups BEGIN
      UPDATE project_presentation SET updatedAt=max(coalesce(updatedAt,0),${activityTime}),canvasRevision=canvasRevision+1; END;`).join('')}
  ` },
  { version: 9, irreversible: false, sql: `
    CREATE TABLE file_observations(file_id TEXT PRIMARY KEY REFERENCES project_files(id), ctime REAL NOT NULL,
      needs_adoption INTEGER NOT NULL DEFAULT 0 CHECK(needs_adoption IN (0,1))) STRICT;
    CREATE TABLE file_aliases(file_id TEXT PRIMARY KEY REFERENCES project_files(id), target_id TEXT NOT NULL REFERENCES project_files(id), CHECK(file_id!=target_id)) STRICT;
    CREATE TABLE asset_locations(asset_id TEXT PRIMARY KEY REFERENCES assets(id), path TEXT) STRICT;
    CREATE VIEW located_assets AS SELECT a.id,CASE WHEN l.asset_id IS NULL THEN a.path ELSE l.path END AS path,
      a.ownership,a.mime,a.bytes,a.sha256 FROM assets a LEFT JOIN asset_locations l ON l.asset_id=a.id;
    CREATE TABLE resource_trash(id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('file','folder','object')),
      name TEXT NOT NULL, original TEXT, deleted_at INTEGER NOT NULL, purged INTEGER NOT NULL DEFAULT 0 CHECK(purged IN (0,1)),
      details TEXT NOT NULL CHECK(json_valid(details))) STRICT;
    CREATE TABLE resource_trash_files(file_id TEXT PRIMARY KEY REFERENCES project_files(id), trash_id TEXT NOT NULL REFERENCES resource_trash(id)) STRICT;
    CREATE TABLE resource_excluded_files(file_id TEXT PRIMARY KEY REFERENCES project_files(id)) STRICT;
    CREATE VIEW indexed_project_files AS SELECT f.* FROM project_files f WHERE
      NOT EXISTS(SELECT 1 FROM resource_trash_files t WHERE t.file_id=f.id) AND NOT EXISTS(SELECT 1 FROM file_aliases a WHERE a.file_id=f.id);
    CREATE VIEW active_project_files AS SELECT f.* FROM indexed_project_files f WHERE
      NOT EXISTS(SELECT 1 FROM resource_excluded_files e WHERE e.file_id=f.id);
    CREATE TABLE resource_move(id TEXT PRIMARY KEY, source TEXT NOT NULL, destination TEXT NOT NULL, temporary TEXT,
      device TEXT NOT NULL, inode TEXT NOT NULL, operation TEXT NOT NULL) STRICT;
    CREATE TABLE revision_activity(revision_id TEXT PRIMARY KEY REFERENCES revisions(id), created_at INTEGER NOT NULL) STRICT;
    CREATE TABLE resource_origins(object_id TEXT PRIMARY KEY REFERENCES objects(id), origin TEXT NOT NULL
      CHECK(origin IN ('import','ai','manual'))) STRICT;
    CREATE TRIGGER revision_activity_insert AFTER INSERT ON revisions BEGIN
      INSERT INTO revision_activity VALUES(NEW.id,${activityTime}); END;
  ` },
  { version: 10, irreversible: false, sql: `
    CREATE TABLE revision_excerpts (
      revision_id TEXT PRIMARY KEY REFERENCES revisions(id), asset_id TEXT NOT NULL REFERENCES assets(id),
      file_id TEXT REFERENCES project_files(id), source_revision_id TEXT REFERENCES revisions(id),
      name TEXT NOT NULL, selection TEXT NOT NULL CHECK(json_valid(selection))
    ) STRICT;
    CREATE INDEX excerpt_document ON revision_excerpts(asset_id,file_id,source_revision_id);
    CREATE TRIGGER immutable_excerpt_update BEFORE UPDATE ON revision_excerpts BEGIN SELECT RAISE(ABORT,'Immutable excerpt'); END;
    CREATE TRIGGER immutable_excerpt_delete BEFORE DELETE ON revision_excerpts BEGIN SELECT RAISE(ABORT,'Immutable excerpt'); END;
    CREATE TRIGGER immutable_excerpt_insert BEFORE INSERT ON revision_excerpts
      WHEN EXISTS(SELECT 1 FROM objects WHERE head_revision_id=NEW.revision_id) BEGIN SELECT RAISE(ABORT,'Published revision'); END;
  ` },
  { version: 11, irreversible: false, sql: searchSchema },
  { version: 12, irreversible: false, sql: `
    ALTER TABLE sessions ADD COLUMN named INTEGER NOT NULL DEFAULT 0 CHECK(named IN (0,1));
    ALTER TABLE sessions ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1));
    UPDATE sessions SET named=1 WHERE name!='新会话' OR EXISTS(
      SELECT 1 FROM session_entries e WHERE e.sessionId=sessions.id);
    CREATE TRIGGER session_activity_entry AFTER INSERT ON session_entries BEGIN
      UPDATE sessions SET updated=max(updated,${activityTime}) WHERE id=NEW.sessionId;
    END;
    CREATE TRIGGER session_activity_run AFTER UPDATE OF ended ON runs BEGIN
      UPDATE sessions SET updated=max(updated,NEW.ended) WHERE id=NEW.sessionId;
    END;
    CREATE TRIGGER session_activity_checkpoint AFTER INSERT ON compaction_checkpoints BEGIN
      UPDATE sessions SET updated=max(updated,${activityTime}) WHERE id=NEW.sessionId;
    END;
    CREATE TRIGGER session_activity_image_operation AFTER UPDATE OF status ON image_operations
      WHEN NEW.sessionId IS NOT NULL AND OLD.status!=NEW.status BEGIN
      UPDATE sessions SET updated=max(updated,${activityTime}) WHERE id=NEW.sessionId AND deleted=0;
    END;
    CREATE TRIGGER session_activity_image_result AFTER INSERT ON image_results BEGIN
      UPDATE sessions SET updated=max(updated,${activityTime}) WHERE deleted=0 AND id=(
        SELECT o.sessionId FROM image_operations o JOIN image_slots s ON s.operationId=o.id
        JOIN image_attempts a ON a.slotId=s.id WHERE a.id=NEW.attemptId
      );
    END;
    DROP TRIGGER immutable_entries_delete;
    CREATE TRIGGER immutable_entries_delete BEFORE DELETE ON session_entries
      WHEN (SELECT deleted FROM sessions WHERE id=OLD.sessionId)=0
      BEGIN SELECT RAISE(ABORT,'Immutable session history'); END;
    DROP TRIGGER immutable_checkpoint_delete;
    CREATE TRIGGER immutable_checkpoint_delete BEFORE DELETE ON compaction_checkpoints
      WHEN (SELECT deleted FROM sessions WHERE id=OLD.sessionId)=0
      BEGIN SELECT RAISE(ABORT,'Immutable checkpoint'); END;
  ` },
  { version: 13, irreversible: false, sql: `
    CREATE TABLE image_edit_assets (
      operationId TEXT NOT NULL REFERENCES image_operations(id),
      role TEXT NOT NULL CHECK(role IN ('root','clean','mask','root-mask')),
      assetId TEXT NOT NULL REFERENCES assets(id),
      PRIMARY KEY(operationId,role)
    ) STRICT;
    CREATE TABLE image_draft_materials (
      id TEXT PRIMARY KEY, assetId TEXT NOT NULL REFERENCES assets(id),
      objectId TEXT NOT NULL, revisionId TEXT NOT NULL,
      FOREIGN KEY(objectId,revisionId) REFERENCES revisions(object_id,id)
    ) STRICT;
    CREATE TRIGGER immutable_edit_assets_update BEFORE UPDATE ON image_edit_assets
      BEGIN SELECT RAISE(ABORT,'Immutable edit materials'); END;
    CREATE TRIGGER immutable_edit_assets_delete BEFORE DELETE ON image_edit_assets
      BEGIN SELECT RAISE(ABORT,'Immutable edit materials'); END;
    CREATE TRIGGER immutable_draft_materials_update BEFORE UPDATE ON image_draft_materials
      BEGIN SELECT RAISE(ABORT,'Immutable image attachment'); END;
  ` },
  { version: 14, irreversible: false, sql: explorationSchema },
  { version: 15, irreversible: false, sql: `ALTER TABLE image_operations ADD COLUMN archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1));` },
  { version: 16, irreversible: false, sql: `
    ALTER TABLE canvas_groups ADD COLUMN delivery INTEGER NOT NULL DEFAULT 0 CHECK(delivery IN (0,1) AND (delivery=0 OR kind='section'));
    CREATE TABLE delivery_sources (
      revision_id TEXT PRIMARY KEY REFERENCES revisions(id),
      source_revision_id TEXT NOT NULL REFERENCES revisions(id),
      source_instance_id TEXT REFERENCES instances(id),
      sha256 TEXT
    ) STRICT;
  ` },
  { version: 17, irreversible: false, sql: 'ALTER TABLE revision_inputs ADD COLUMN media TEXT CHECK(media IS NULL OR json_valid(media));' },
  { version: 18, irreversible: false, sql: `
    ALTER TABLE image_attempts ADD COLUMN stem TEXT;
    ALTER TABLE image_attempts ADD COLUMN finalDigest TEXT;
    ALTER TABLE image_attempts ADD COLUMN finalFormat TEXT;
    CREATE UNIQUE INDEX image_attempt_stem ON image_attempts(stem COLLATE NOCASE);
  ` }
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
