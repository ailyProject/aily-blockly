import { Injectable } from '@angular/core';
import { combineLatest, Subscription } from 'rxjs';
import { gt, prerelease, valid } from 'semver';
import { ChildToolProcessService } from './child-tool-process.service';
import { SubappManagerService } from './subapp-manager.service';

const CHAT = 'aily-chat';
type IdleProbe = () => Promise<boolean>;

/** Only poll while a newer release is ready. A detached Chat has its own
 * renderer, so the main process must still check the actual stream and leases. */
@Injectable({ providedIn: 'root' })
export class ChatUpdateService {
  private readonly surfaces = new Set<IdleProbe>();
  private subscription?: Subscription;
  private timer?: ReturnType<typeof setTimeout>;
  private checking = false;
  private watchers = 0;
  private attempted = '';

  constructor(private catalog: SubappManagerService, private processes: ChildToolProcessService) {}

  // The main window also watches a prewarmed/persistent Chat without opening a panel.
  watch(surface?: IdleProbe): () => void {
    if (surface) this.surfaces.add(surface);
    if (++this.watchers === 1) {
      this.subscription = combineLatest([this.catalog.state$, this.processes.observeRuntime(CHAT)])
        .subscribe(() => this.schedule());
    }
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      if (surface) this.surfaces.delete(surface);
      if (--this.watchers === 0) {
        this.subscription?.unsubscribe();
        clearTimeout(this.timer);
        this.timer = undefined;
      }
    };
  }

  private candidate(): { running: string; target: string; key: string } | null {
    const catalog = this.catalog.state;
    const item = catalog.apps.find(app => app.id === CHAT && app.toolId === CHAT);
    if (catalog.loading || !item?.installed || item.uninstalling || item.enabled === false
      || !item.config || item.updatePolicy?.download !== 'background') return null;

    const runtime = this.processes.getRuntimeSnapshot(CHAT);
    // The main process pins item.config to the live package, even after the last UI lease expires.
    const config = runtime.hostInfo?.runtimeConfig ?? item.config;
    const running = config.version;
    const status = item.updateStatus;
    const rollback = !item.betaAllowed && prerelease(running)?.[0] === 'beta';
    const target = status.state === 'ready' && !rollback ? item.availableVersion : item.installedVersion;

    if (config.env?.['AILY_SUBAPP_SOURCE'] === 'development'
      || !valid(running) || !valid(target)
      || status.state === 'installing' || status.state === 'downloading') return null;

    if (rollback) {
      if (prerelease(target)) return null;
    } else {
      const eligible = (version: string) => {
        const tag = prerelease(version)?.[0];
        return tag === undefined || (item.betaAllowed && tag === 'beta');
      };
      if (!eligible(running) || !eligible(target) || !gt(target, running)
        || (status.state === 'ready' && status.targetVersion !== target)) return null;
    }
    return { running, target, key: [running, target, status.downloadedAt].join('/') };
  }

  private schedule(delay = 1500): void {
    if (!this.watchers || this.checking || this.timer) return;
    const update = this.candidate();
    if (!update || update.key === this.attempted) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.check();
    }, delay);
  }

  private async check(): Promise<void> {
    const update = this.candidate();
    if (!this.watchers || !update || this.checking || this.attempted === update.key) return;
    const [surface] = this.surfaces;
    const count = this.surfaces.size;
    this.checking = true;
    let retry = true;
    try {
      const result = await this.processes.restartChatIfIdle(update.running, update.target, count, async () => {
        if (surface && !await surface()) return false;
        return this.watchers > 0 && this.surfaces.size === count && (!surface || this.surfaces.has(surface))
          && this.candidate()?.key === update.key;
      });
      if (result === 'busy') return;
      retry = false;
      if (result === 'restarted') {
        // A corrupt/incompatible package may leave the previous version selected.
        // Do not loop through restarts for the same download.
        this.attempted = update.key;
        await this.catalog.refresh(false);
      }
    } catch (error) {
      this.attempted = update.key;
      console.warn('[aily-chat] automatic restart deferred', error);
    } finally {
      this.checking = false;
      if (retry || this.candidate()?.key !== update.key) this.schedule(5000);
    }
  }
}
