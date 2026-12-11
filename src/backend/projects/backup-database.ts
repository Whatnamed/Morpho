import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { recover } from '../agent/store';
import { applicationId, check, initialSchema, migrate, projectMigrations, schemaVersion, transaction } from '../storage/database';
import { backupPath, databasePath, type BackupManifest } from './backup-archive';

type Identity = Pick<BackupManifest, 'projectId' | 'name' | 'schema'>;
const memoryUpdate = "CREATE TRIGGER immutable_memory_rev_update BEFORE UPDATE ON memory_revisions BEGIN SELECT RAISE(ABORT,'Immutable memory revision'); END;";
const assetDelete = "CREATE TRIGGER immutable_asset_delete BEFORE DELETE ON assets BEGIN SELECT RAISE(ABORT,'Immutable asset'); END;";
const schema = "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name";

export function snapshotIdentity(db: DatabaseSync): Identity {
  const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
  if (db.prepare('PRAGMA application_id').get()?.application_id !== applicationId) throw new Error('备份数据库不属于 Morpho。');
  if (version < 1 || version > schemaVersion) throw new Error('不支持的项目 Schema：' + version);
  const rows = db.prepare('SELECT id,name FROM project LIMIT 2').all();
  if (rows.length !== 1) throw new Error('备份数据库的项目身份无效。');
  return { projectId: String(rows[0].id), name: String(rows[0].name), schema: version };
}

export async function openRestoredDatabase(root: string, manifest: Identity) {
  const db = new DatabaseSync(join(root, databasePath));
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF');
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
    if (version < 1 || version > schemaVersion) throw new Error('不支持的项目 Schema：' + version);
    if (db.prepare('PRAGMA application_id').get()?.application_id !== applicationId) throw new Error('备份数据库不属于 Morpho。');
    const expected = new DatabaseSync(':memory:');
    try {
      expected.exec(initialSchema + projectMigrations.filter(item => item.version <= version).map(item => item.sql).join(''));
      if (JSON.stringify(db.prepare(schema).all()) !== JSON.stringify(expected.prepare(schema).all()))
        throw new Error('备份包含不受支持的数据库结构。');
    } finally { expected.close(); }
    const identity = snapshotIdentity(db);
    if (identity.projectId !== manifest.projectId || identity.name !== manifest.name || identity.schema !== manifest.schema)
      throw new Error('备份清单与数据库项目身份或 Schema 不符。');
    check(db);
    const beforeMigration = join(root, '.morpho', 'pre-upgrade-' + randomUUID() + '.sqlite');
    await migrate(db, projectMigrations, beforeMigration);
    await unlink(beforeMigration).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
    return db;
  } catch (error) { db.close(); throw error; }
}

export function removeUnusedDraftMaterials(db: DatabaseSync, includesChat: boolean) {
  return transaction(db, () => {
    const drafts = db.prepare('SELECT DISTINCT assetId FROM image_draft_materials').all();
    if (!drafts.length) return [];
    db.prepare(`DELETE FROM image_draft_materials WHERE ?=0 OR id NOT IN (
      SELECT json_extract(ref.value,'$.editorMaterial') FROM sessions s,json_each(s.draft,'$.refs') ref
      WHERE s.deleted=0 AND json_type(ref.value,'$.editorMaterial')='text'
    )`).run(Number(includesChat));
    const referenced = db.prepare(`SELECT 1 FROM (
      SELECT assetId AS id FROM image_draft_materials UNION ALL SELECT assetId FROM project_files
      UNION ALL SELECT asset_id FROM revision_assets UNION ALL SELECT asset_id FROM revision_excerpts
      UNION ALL SELECT assetId FROM image_operation_refs UNION ALL SELECT assetId FROM image_edit_assets
      UNION ALL SELECT assetId FROM image_attempts
    ) WHERE id=? LIMIT 1`);
    const transcript = db.prepare(`SELECT 1 FROM session_entries e,json_tree(e.payload) ref
      WHERE ref.key='assetId' AND ref.value=? LIMIT 1`);
    const location = db.prepare(`SELECT a.path FROM located_assets a WHERE a.id=? AND a.ownership='snapshot'
      AND a.path LIKE '.morpho/snapshots/%' AND NOT EXISTS (SELECT 1 FROM assets b WHERE a.id!=b.id AND a.sha256=b.sha256)`);
    const unused = drafts.flatMap(({ assetId }) => {
      const row = location.get(assetId);
      return row && !referenced.get(assetId) && !(includesChat && transcript.get(assetId)) ?
        [{ id: String(assetId), path: backupPath(String(row.path)) }] : [];
    });
    if (!unused.length) return [];
    db.exec('DROP TRIGGER immutable_asset_delete');
    for (const { id } of unused) {
      db.prepare('DELETE FROM asset_metadata WHERE asset_id=?').run(id);
      db.prepare('DELETE FROM asset_locations WHERE asset_id=?').run(id);
      db.prepare('DELETE FROM assets WHERE id=?').run(id);
    }
    db.exec(assetDelete);
    return unused.map(asset => asset.path);
  });
}

export function neutralizeSnapshot(db: DatabaseSync, includesChat: boolean, target?: { id: string; name: string }) {
  // Reclaim pages containing detached chat, index records and old provider locators before publication.
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON; PRAGMA trusted_schema=OFF');
  recover(db, true);
  transaction(db, () => {
    db.exec("UPDATE image_operations SET archived=1,identity=NULL; UPDATE image_attempts SET locator=NULL, identity=json_array(NULL,NULL,NULL,CASE WHEN json_valid(identity) THEN json_extract(identity,'$[3]') END);");
    db.exec("DELETE FROM search_terms; INSERT INTO search_substrings(search_substrings) VALUES ('delete-all'); DELETE FROM search_fragments; DELETE FROM search_documents;");
    if (!includesChat) {
      db.exec(`UPDATE sessions SET name='已归档会话',deleted=1,selected=0,draft='{"text":"","refs":[]}',modelId=NULL,thinking=NULL;
        DELETE FROM view_settings WHERE key LIKE 'chat:%';
        DELETE FROM compaction_checkpoints;
        DELETE FROM session_entries;
        DELETE FROM run_deliveries;
        DELETE FROM runs WHERE id NOT IN (
          SELECT runId FROM image_operations WHERE runId IS NOT NULL
          UNION SELECT run_id FROM exploration_batches WHERE run_id IS NOT NULL
          UNION SELECT source_run_id FROM memory_revisions WHERE source_run_id IS NOT NULL
          UNION SELECT run_id FROM revision_memory_refs WHERE run_id IS NOT NULL
        );
        UPDATE runs SET reason=NULL;
        DELETE FROM sessions WHERE id NOT IN (
          SELECT sessionId FROM runs
          UNION SELECT session_id FROM exploration_batches WHERE session_id IS NOT NULL
          UNION SELECT source_session_id FROM memory_revisions WHERE source_session_id IS NOT NULL
          UNION SELECT session_id FROM revision_memory_refs WHERE session_id IS NOT NULL
        );`);
    }
    if (target) {
      const source = snapshotIdentity(db).projectId;
      db.exec('PRAGMA defer_foreign_keys=ON; DROP TRIGGER immutable_memory_rev_update');
      for (const [table, field] of [
        ['memory_revisions','project_id'], ['memory_state','project_id'], ['project_settings','project_id'],
        ['sessions','projectId'], ['image_operations','projectId']
      ]) db.prepare(`UPDATE ${table} SET ${field}=? WHERE ${field}=?`).run(target.id, source);
      db.prepare('UPDATE project SET id=?,name=? WHERE id=?').run(target.id, target.name, source);
      db.exec(memoryUpdate);
    }
  });
  db.exec('VACUUM');
  check(db);
}
