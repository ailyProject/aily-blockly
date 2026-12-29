import { Injectable } from '@angular/core';
import { CrossPlatformCmdService, ElectronService } from '@core/platform/public-api';
import { isAilyLibraryPackageName } from '@shared/public-api';

/** 项目 package.json 中记录「包名 → 本机原库目录」的字段名 */
export const AILY_LOCAL_LIBRARY_SOURCES_KEY = 'ailyLocalLibrarySources';

const POLL_MS = 2500;
const SYNC_DEBOUNCE_MS = 400;
type ImportedSource = { path: string; fingerprint: string };

@Injectable({
  providedIn: 'root',
})
export class LocalLibrarySyncService {
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private projectPath: string | null = null;
  private fingerprints = new Map<string, string>();
  private generation = 0;
  private syncing = new Map<string, Promise<void>>();
  private importing = new Set<string>();
  private hooks?: { validate: (path: string, name: string) => void; refresh: () => Promise<void> };
  private pendingSync = new Set<string>();

  constructor(
    private electronService: ElectronService,
    private crossPlatformCmdService: CrossPlatformCmdService,
  ) {}

  stop(): void {
    this.generation++;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.hooks = undefined;
    this.projectPath = null;
    this.fingerprints.clear();
    this.pendingSync.clear();
  }

  /** 手动导入要独占副本，直到依赖写入及积木运行时重建完成。 */
  async withManualImport(projectPath: string, sourcePath: string, current: () => boolean, run: () => Promise<void>): Promise<void> {
    if (this.importing.has(projectPath)) throw new Error('请等待当前本地库导入完成。');
    const hooks = this.hooks;
    this.importing.add(projectPath);
    this.stop();
    const generation = this.generation;
    let imported: ImportedSource | undefined;
    try {
      // 已发出的删除与复制必须成对结束，不能只清掉定时器。
      await Promise.all(this.syncing.values());
      if (generation !== this.generation || !current()) return;
      const fingerprint = this.dirFingerprint(sourcePath);
      await run();
      imported = { path: sourcePath, fingerprint };
    } finally {
      this.importing.delete(projectPath);
      if (generation === this.generation && current()) await this.start(projectPath, undefined, imported, hooks);
    }
  }

  /**
   * 在加载积木定义前等待首次比对，之后轮询有变化时同步重建运行时。
   */
  async start(projectPath: string, packageJson?: any, imported?: ImportedSource,
    hooks?: LocalLibrarySyncService['hooks']): Promise<void> {
    this.stop();
    this.hooks = hooks;
    if (!projectPath || !this.electronService.exists(projectPath)) {
      return;
    }

    const pkgPath = this.electronService.pathJoin(projectPath, 'package.json');
    if (!this.electronService.exists(pkgPath)) {
      return;
    }

    let mapping: Record<string, string>;
    try {
      const pkg = packageJson || JSON.parse(this.electronService.readFile(pkgPath));
      mapping = pkg[AILY_LOCAL_LIBRARY_SOURCES_KEY];
    } catch {
      return;
    }

    if (!mapping || typeof mapping !== 'object') {
      return;
    }

    const entries = Object.entries(mapping).filter(
      ([name, src]) =>
        typeof name === 'string' &&
        isAilyLibraryPackageName(name) &&
        typeof src === 'string' &&
        src.length > 0,
    );

    if (entries.length === 0) {
      return;
    }

    this.projectPath = projectPath;

    // 异步：先比对原库与 local-libraries 副本，不一致则覆盖（解决关项目期间原库已改、重开未同步的问题）
    await this.runInitialSyncThenPoll(entries, projectPath, this.generation, imported);
  }

  /**
   * 打开项目时：无副本则从原库复制；有副本则指纹不一致时覆盖。完成后启动轮询。
   */
  private async runInitialSyncThenPoll(entries: [string, string][], projectPath: string, generation: number, imported?: ImportedSource): Promise<void> {
    for (const [packageName, sourcePath] of entries) {
      if (generation !== this.generation) {
        return;
      }
      if (!this.electronService.exists(sourcePath)) {
        continue;
      }
      const destPath = this.resolveImportedLibraryPath(projectPath, packageName);
      if (!this.electronService.exists(destPath)) {
        await this.syncOne(packageName, sourcePath, false);
        continue;
      }
      const fpSrc = this.dirFingerprint(sourcePath);
      // 目录复制可能改变 mtime。仅跳过刚复制且原库未再变化的那一项。
      if (imported?.path === sourcePath && imported.fingerprint === fpSrc) {
        this.fingerprints.set(packageName, fpSrc);
        continue;
      }
      const fpDest = this.dirFingerprint(destPath);
      if (fpSrc !== fpDest) {
        await this.syncOne(packageName, sourcePath, false);
      } else {
        this.fingerprints.set(packageName, fpSrc);
      }
    }

    if (generation !== this.generation) {
      return;
    }
    this.pollTimer = setInterval(() => this.poll(entries), POLL_MS);
  }

  private resolveImportedLibraryPath(projectPath: string, packageName: string): string {
    return this.electronService.pathJoin(projectPath, 'local-libraries', ...packageName.split('/'));
  }

  private poll(entries: [string, string][]): void {
    if (!this.projectPath) {
      return;
    }

    for (const [packageName, sourcePath] of entries) {
      if (this.syncing.has(this.resolveImportedLibraryPath(this.projectPath, packageName))) {
        continue;
      }
      if (!this.electronService.exists(sourcePath)) {
        continue;
      }
      let next: string;
      try { next = this.dirFingerprint(sourcePath); } catch { continue; }
      const prev = this.fingerprints.get(packageName);
      if (next !== prev) {
        this.pendingSync.add(packageName);
      }
    }

    if (this.pendingSync.size === 0) {
      return;
    }

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    const generation = this.generation;
    this.debounceTimer = setTimeout(async () => {
      const toRun = Array.from(this.pendingSync);
      this.pendingSync.clear();
      this.debounceTimer = null;
      for (const packageName of toRun) {
        const entry = entries.find(([n]) => n === packageName);
        if (entry) {
          if (generation !== this.generation) return;
          await this.syncOne(entry[0], entry[1]);
        }
      }
    }, SYNC_DEBOUNCE_MS);
  }

  private async syncOne(packageName: string, sourcePath: string, refresh = true): Promise<void> {
    const projectPath = this.projectPath;
    if (!projectPath || !this.electronService.exists(sourcePath)) return;
    const destPath = this.resolveImportedLibraryPath(projectPath, packageName);
    if (sourcePath === destPath) return;
    const running = this.syncing.get(destPath);
    if (running) return running;
    const generation = this.generation;
    const hooks = this.hooks;
    const current = () => generation === this.generation && projectPath === this.projectPath;
    const copy = this.replaceSource(sourcePath, destPath, current,
      stage => hooks?.validate(stage, packageName), async () => {
        if (refresh && current()) await hooks?.refresh();
      }).then(() => {
      if (generation === this.generation && this.electronService.exists(sourcePath)) {
        this.fingerprints.set(packageName, this.dirFingerprint(destPath));
      }
    }).catch(async e => {
      console.error('[LocalLibrarySync] sync failed', packageName, e);
      if (current() && refresh) await hooks?.refresh().catch(error =>
        console.error('[LocalLibrarySync] recovery failed', packageName, error));
    }).finally(() => this.syncing.delete(destPath));
    this.syncing.set(destPath, copy);
    return copy;
  }

  async replaceSource(source: string, target: string, current: () => boolean,
    validate: (folder: string) => void, apply: () => Promise<void>): Promise<void> {
    if (source === target) { validate(target); await apply(); return; }
    const fs = window['fs'];
    const id = crypto.randomUUID();
    const stage = target + '.incoming-' + id;
    const retained = target + '.previous-' + id;
    const original = this.electronService.exists(target) ? this.dirFingerprint(target) : undefined;
    const expected = this.dirFingerprint(source);
    const parent = this.electronService.pathJoin(target, '..');
    await this.crossPlatformCmdService.createDirectory(parent, true);
    let previous = false;
    let published = false;
    try {
      await this.crossPlatformCmdService.copyItem(source, stage, true, true);
      validate(stage);
      if (!current() || this.dirFingerprint(stage) !== expected || this.dirFingerprint(source) !== expected ||
        (this.electronService.exists(target) ? this.dirFingerprint(target) : undefined) !== original) {
        throw new Error('导入期间项目或库内容已改变，请重新选择库。');
      }
      if (original !== undefined) { fs.renameSync(target, retained); previous = true; }
      fs.renameSync(stage, target);
      published = true;
      await apply();
    } catch (error) {
      if (published && this.dirFingerprint(target) === expected) fs.renameSync(target, stage);
      if (previous && !this.electronService.exists(target)) fs.renameSync(retained, target);
      throw error;
    } finally {
      if (this.electronService.exists(stage)) fs.rmSync(stage, { recursive: true, force: true });
    }
    if (previous) fs.rmSync(retained, { recursive: true, force: true });
  }

  sameContent(left: string, right: string): boolean {
    return this.dirFingerprint(left) === this.dirFingerprint(right);
  }

  /** 目录内容指纹：相对路径 + 内容，跳过 node_modules / .git */
  private dirFingerprint(root: string): string {
    const fs = window['fs'];
    const path = window['path'];
    const parts: string[] = [];
    const skip = new Set(['node_modules', '.git']);

    const walk = (dir: string, rel: string) => {
      let names: string[];
      try {
        names = fs.readdirSync(dir);
      } catch {
        return;
      }
      names.sort();
      for (const name of names) {
        if (skip.has(name)) {
          continue;
        }
        const full = path.join(dir, name);
        const r = rel ? path.join(rel, name) : name;
        let st: { size: number; mtime: string; _isDirectory?: boolean };
        try {
          st = fs.lstatSync(full);
        } catch {
          continue;
        }
        if (st._isDirectory) {
          walk(full, r);
        } else {
          if ((st as any)._isSymbolicLink || !(st as any)._isFile) throw new Error('本地库包含不支持的链接或特殊文件。');
          parts.push(JSON.stringify([r, fs.fileContentDigestSync(full)]));
        }
      }
    };

    walk(root, '');
    return parts.join('\n');
  }
}
