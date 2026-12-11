import { randomUUID } from 'node:crypto';
import { lstatSync, renameSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, rm, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BackupHostRequest, BackupHostResult } from '../../shared/backup';
import type { ProjectResult } from '../../shared/projects';
import { type AssetService, hashFile } from '../assets/service';
import { consistentBackup, schemaVersion } from '../storage/database';
import { pathKey, resourceName } from '../storage/project-paths';
import { externalDirectory, publishExport, writeText, writeZip } from '../delivery/export-files';
import { backupLimits, backupPath, databasePath, manifestPath, readBackupArchive, validateManifest, type BackupManifest } from './backup-archive';
import { snapshotIdentity, neutralizeSnapshot, openRestoredDatabase, removeUnusedDraftMaterials } from './backup-database';
import { bindCopiedFiles, checkReferences, collectBackupFiles, fileReferences } from './backup-files';
import type { ProjectService } from './service';

export class ProjectBackupService {
  constructor(private projects: ProjectService, private assets: AssetService,
    private openProject: (path: string, expectedId: string) => Promise<ProjectResult>) {}

  async request(input: BackupHostRequest): Promise<BackupHostResult> {
    let stage: string | undefined;
    try {
      if (input.type === 'inspect') {
        const { name, includesChat, schema } = await readBackupArchive(input.source, undefined, true);
        if (schema > schemaVersion) throw new Error('备份来自更新的 Morpho Schema，请升级应用。');
        return { status: 'inspected', name, includesChat };
      }
      const roots = () => [...this.projects.exportRoots(), input.appData];
      const isBackup = input.type === 'backup';
      const parent = await externalDirectory(isBackup ? dirname(input.destination) : input.parent, roots());
      const name = resourceName(isBackup ? basename(input.destination) : input.name);
      const target = join(parent, name);
      const checkTarget = () => {
        if (lstatSync(target, { throwIfNoEntry: false })) throw new Error('保存位置已有同名文件或目录，请更改名称或保存位置。');
      };
      checkTarget();
      stage = await mkdtemp(join(parent, '.morpho-backup-'));
      const tree = join(stage, 'project');
      await mkdir(tree);
      const targetId = isBackup ? undefined : randomUUID();
      const identity = targetId ? { id: targetId, name } : undefined;
      const manifest = input.type === 'restore' ? await this.restore(input.source, tree, identity!) :
        await this.capture(input, tree, roots(), identity);
      const { includesChat, missing } = manifest;
      if (isBackup) {
        const zip = join(stage, 'backup.zip');
        const json = JSON.stringify(manifest);
        if (Buffer.byteLength(json) > backupLimits.manifest) throw new Error('项目清单超过 32 MiB。');
        await writeText(join(tree, manifestPath), json);
        await writeZip(tree, [manifestPath, ...manifest.files.map(file => file.path)], zip, manifest.directories, backupPath);
        await readBackupArchive(zip);
        const path = await publishExport(zip, parent, name, roots(), false);
        return { status: 'complete', path, includesChat, missing };
      }
      this.projects.prepareIndependentProject(tree, name);
      if (pathKey(await externalDirectory(parent, roots())) !== pathKey(parent)) throw new Error('项目目标目录已变化。');
      checkTarget();
      renameSync(tree, target);
      try {
        const result = await this.openProject(target, targetId!);
        if (!result.ok || !result.value.project || result.value.catalogError)
          throw new Error(result.ok ? result.value.catalogError ?? '无法打开新项目。' : result.error.message);
        return { status: 'complete', path: target, project: result.value.project, includesChat, missing };
      } catch (error) {
        throw new Error('项目已保存到「' + target + '」。登记或打开失败，可从本地文件夹重新打开。' + String(error));
      }
    } catch (error) {
      return { status: 'failed', message: error instanceof Error ? error.message : String(error) };
    } finally {
      if (stage) await rm(stage, { recursive: true, force: true }).catch(error => console.error('备份暂存清理失败：', error));
    }
  }

  private async capture(input: Extract<BackupHostRequest, { type: 'backup' | 'copy' }>, tree: string, roots: string[], target?: { id: string; name: string }) {
    const file = join(tree, databasePath);
    await mkdir(dirname(file));
    const identity = await this.assets.readForExport(input.projectId, true, async project => {
      const original = snapshotIdentity(project.db);
      if (original.schema !== schemaVersion || original.projectId !== input.projectId) throw new Error('请核对项目身份并打开升级后再备份。');
      const sourceFile = join(project.info.path, databasePath);
      const sourceIdentity = await lstat(sourceFile, { bigint: true });
      await consistentBackup(project.db, file);
      const db = new DatabaseSync(file);
      db.exec('PRAGMA foreign_keys=ON');
      try {
        const snapshot = snapshotIdentity(db);
        if (snapshot.projectId !== input.projectId || snapshot.schema !== schemaVersion) throw new Error('快照项目身份已变化。');
        removeUnusedDraftMaterials(db, input.includesChat);
        const refs = fileReferences(db);
        const unpublished = db.prepare(`
          SELECT a.assetId,a.format,json_extract(o.approved,'$.output') AS output
          FROM image_attempts a JOIN image_slots s ON s.id=a.slotId JOIN image_operations o ON o.id=s.operationId
          WHERE o.archived=0 AND a.digest IS NOT NULL AND NOT EXISTS(SELECT 1 FROM image_results r WHERE r.attemptId=a.id)
        `).all();
        for (const row of unpublished) {
          if (!/^[a-f0-9-]{36}$/.test(String(row.assetId)) || !['png','jpeg','webp'].includes(String(row.format))) continue;
          const folder = row.output === 'deliverable' ? 'deliverables' : 'generated';
          if (lstatSync(join(project.info.path, folder, row.assetId + '.' + row.format), { throwIfNoEntry: false }) ||
              lstatSync(join(project.info.path, '.morpho/tmp', String(row.assetId)), { throwIfNoEntry: false }))
            throw new Error('有尚未登记的图像文件。请在原项目恢复保存或使用抢救导出。');
        }
        const excluded = roots.filter(path => pathKey(path) !== pathKey(project.info.path));
        const copied = await collectBackupFiles(project.info.path, tree, refs, excluded);
        const current = await lstat(sourceFile, { bigint: true });
        if (current.dev !== sourceIdentity.dev || current.ino !== sourceIdentity.ino || !current.isFile() || current.nlink !== 1n)
          throw new Error('采集期间项目数据库已替换。');
        if (project.info.saveError) throw new Error('采集期间发生保存失败，请重试保存或使用抢救导出。');
        return { snapshot, refs, copied };
      } finally { db.close(); }
    }, true);
    const { copied } = identity;
    const db = new DatabaseSync(file);
    try {
      const stats = new Map(await Promise.all([...copied.proofs.keys()].map(async path => [path, await lstat(join(tree, path))] as const)));
      await bindCopiedFiles(db, tree, identity.refs, stats, copied.found);
      neutralizeSnapshot(db, input.includesChat, target);
    } finally { db.close(); }
    const bytes = (await lstat(file)).size;
    if (bytes > backupLimits.file) throw new Error('项目数据库超过单文件 32 GiB 上限。');
    return validateManifest({ format: 'morpho-project-backup', version: 1, ...identity.snapshot, includesChat: input.includesChat,
      createdAt: new Date().toISOString(), missing: copied.notices, directories: [...copied.directories],
      files: [{ path: databasePath, bytes, sha256: await hashFile(file) }, ...copied.proofs.values()] });
  }

  private async restore(source: string, tree: string, target: { id: string; name: string }): Promise<BackupManifest> {
    const manifest = await readBackupArchive(source,tree);
    const db = await openRestoredDatabase(tree, manifest);
    try {
      const refs = fileReferences(db);
      const files = new Map(manifest.files.map(proof => [proof.path, proof]));
      const missing = checkReferences(refs, files, new Set(manifest.directories));
      const stats = new Map(await Promise.all([...files.keys()].map(async path => [path, await lstat(join(tree, path))] as const)));
      await bindCopiedFiles(db, tree, refs, stats);
      for (const path of removeUnusedDraftMaterials(db, manifest.includesChat)) await unlink(join(tree, path));
      neutralizeSnapshot(db, manifest.includesChat, target);
      return { ...manifest, missing: [...new Set([...missing, ...manifest.missing])] };
    } finally { db.close(); }
  }
}
