import { lstatSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { SkillChangeEvent } from '../../shared/skills';
import { pathKey, within } from '../storage/project-paths';
import { ordinaryPath } from './files';

type Rule = { dir: string; recursive: boolean; child?: string };
type Watcher = { rule: Rule; handle: FSWatcher };

export class SkillWatch {
  private scopes = new Map<string, Rule[]>();
  private watchers = new Map<string, Watcher>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private stale = new Set<string>();

  constructor(private emit: (event: SkillChangeEvent) => void) {}

  needsUpdate(scope: string) { return !this.scopes.has(scope) || this.stale.has(scope); }
  invalidate(scope: string) { this.stale.add(scope); }

  update(scope: string, sources: { path: string; authorized: boolean }[]) {
    const rules: Rule[] = [];
    for (const { path, authorized } of sources) {
      try {
        let child = path;
        let parent = dirname(child);
        while (!lstatSync(parent, { throwIfNoEntry: false }) && parent !== child) {
          child = parent;
          parent = dirname(parent);
        }
        // The parent watcher observes only the named source or its missing ancestor.
        if (ordinaryPath(parent).isDirectory()) rules.push({ dir: parent, recursive: false, child: join(parent, basename(child)) });
      } catch { /* A redirected or unavailable parent is only retried during a refresh. */ }
      // Windows recursive notifications are rooted at one handle and do not follow junctions.
      // Separate descendant handles prevent ordinary rename of a containing directory on Windows.
      if (authorized) rules.push({ dir: path, recursive: process.platform === 'win32' });
    }
    this.stale.delete(scope);
    this.scopes.set(scope, rules);
    this.reconcile();
  }

  private reconcile() {
    const wanted = new Map<string, Rule>();
    const rules = [...this.scopes.values()].flat().sort((a, b) => a.dir.length - b.dir.length || Number(b.recursive) - Number(a.recursive));
    for (const rule of rules) {
      const key = pathKey(rule.dir);
      if (wanted.has(key) || [...wanted.values()].some(other => other.recursive && within(rule.dir, other.dir))) continue;
      wanted.set(key, rule);
    }
    for (const [key, { rule }] of this.watchers) if (wanted.get(key)?.recursive !== rule.recursive) this.close(key);
    for (const [key, rule] of wanted) {
      if (this.watchers.has(key)) continue;
      const { dir, recursive } = rule;
      try {
        if (!ordinaryPath(dir).isDirectory()) continue;
        const handle = watch(dir, { persistent: false, recursive }, (event, name) => {
          if (this.watchers.get(key)?.handle !== handle) return;
          const target = name ? join(dir, name) : null;
          if (event === 'rename' && target) {
            for (const other of this.watchers.keys()) if (within(other, target)) this.close(other);
          }
          this.changed(rule, target, event === 'rename');
        });
        handle.on('error', () => {
          if (this.watchers.get(key)?.handle !== handle) return;
          this.close(key);
          this.changed(rule, null, true);
        });
        this.watchers.set(key, { rule, handle });
      } catch { /* Manual refresh and on-demand reads still scan the source. */ }
    }
  }

  private changed(origin: Rule, target: string | null, mayReplace: boolean) {
    for (const [scope, rules] of this.scopes) {
      if (!rules.some(rule => {
        if (!target) return pathKey(rule.dir) === pathKey(origin.dir) || (origin.recursive && within(rule.dir, origin.dir));
        if (rule.child) return mayReplace && within(rule.child, target);
        if (mayReplace && within(rule.dir, target)) return true;
        return pathKey(target) !== pathKey(rule.dir) && within(target, rule.dir) &&
          (rule.recursive || pathKey(dirname(target)) === pathKey(rule.dir));
      })) continue;
      clearTimeout(this.timers.get(scope));
      this.timers.set(scope, setTimeout(() => {
        this.stale.add(scope);
        this.timers.delete(scope);
        this.emit(scope ? { projectId: scope } : {});
      }, 150));
    }
  }

  private close(key: string) {
    this.watchers.get(key)?.handle.close();
    this.watchers.delete(key);
  }

  remove(scope: string) {
    clearTimeout(this.timers.get(scope));
    this.timers.delete(scope);
    this.stale.delete(scope);
    this.scopes.delete(scope);
    this.reconcile();
  }

  shutdown() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    for (const key of this.watchers.keys()) this.close(key);
    this.timers.clear();
    this.scopes.clear();
    this.stale.clear();
  }
}
