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
    this.projectPath = null;
    this.fingerprints.clear();
    this.pendingSync.clear();
  }

  /** 手动导入要独占副本，直到依赖写入及积木运行时重建完成。 */
  async withManualImport(projectPath: string, sourcePath: string, current: () => boolean, run: () => Promise<void>): Promise<void> {
    if (this.importing.has(projectPath)) throw new Error('请等待当前本地库导入完成。');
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
      if (generation === this.generation && current()) this.start(projectPath, undefined, imported);
    }
  }

  /**
   * 在项目加载后调用：先比对原库与副本指纹，不一致则覆盖副本；再轮询原库变化。不自动刷新 Blockly。
   */
  start(projectPath: string, packageJson?: any, imported?: ImportedSource): void {
    this.stop();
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
    void this.runInitialSyncThenPoll(entries, projectPath, this.generation, imported);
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
        await this.syncOne(packageName, sourcePath);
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
        await this.syncOne(packageName, sourcePath);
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
      const next = this.dirFingerprint(sourcePath);
      const prev = this.fingerprints.get(packageName);
      if (prev === undefined) {
        this.fingerprints.set(packageName, next);
        continue;
      }
      if (next !== prev) {
        this.fingerprints.set(packageName, next);
        this.pendingSync.add(packageName);
      }
    }

    if (this.pendingSync.size === 0) {
      return;
    }

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      const toRun = Array.from(this.pendingSync);
      this.pendingSync.clear();
      this.debounceTimer = null;
      for (const packageName of toRun) {
        const entry = entries.find(([n]) => n === packageName);
        if (entry) {
          void this.syncOne(entry[0], entry[1]);
        }
      }
    }, SYNC_DEBOUNCE_MS);
  }

  private async syncOne(packageName: string, sourcePath: string): Promise<void> {
    const projectPath = this.projectPath;
    if (!projectPath || !this.electronService.exists(sourcePath)) return;
    const destPath = this.resolveImportedLibraryPath(projectPath, packageName);
    if (sourcePath === destPath) return;
    const running = this.syncing.get(destPath);
    if (running) return running;
    const generation = this.generation;
    const copy = this.copySource(sourcePath, destPath).then(() => {
      if (generation === this.generation && this.electronService.exists(sourcePath)) {
        this.fingerprints.set(packageName, this.dirFingerprint(sourcePath));
      }
    }).catch(e => {
      console.error('[LocalLibrarySync] sync failed', packageName, e);
    }).finally(() => this.syncing.delete(destPath));
    this.syncing.set(destPath, copy);
    return copy;
  }

  private async copySource(sourcePath: string, destPath: string): Promise<void> {
    if (this.electronService.exists(destPath)) {
      await this.crossPlatformCmdService.removeItem(destPath, true, true);
    }
    const parent = this.electronService.pathJoin(destPath, '..');
    await this.crossPlatformCmdService.createDirectory(parent, true);
    await this.crossPlatformCmdService.copyItem(sourcePath, destPath, true, true);
  }

  /** 目录内容指纹：相对路径 + 大小 + mtime，跳过 node_modules / .git */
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
          st = fs.statSync(full);
        } catch {
          continue;
        }
        if (st._isDirectory) {
          walk(full, r);
        } else {
          parts.push(`${r}:${st.size}:${st.mtime}`);
        }
      }
    };

    walk(root, '');
    return parts.join('\n');
  }
}
