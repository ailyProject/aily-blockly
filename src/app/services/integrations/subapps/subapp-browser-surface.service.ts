import { Inject, Injectable, Optional } from '@angular/core';
import { getChildToolConfig } from '../../../configs/tool.config';
import { ChildToolProcessService, type ChildToolHostInfo } from './child-tool-process.service';
import { SubappOwnerGuard } from './models/subapp-owner-guard';
import { SubappWorkspaceHostProviderService } from './host-provider/subapp-workspace-host-provider.service';
import { SubappBrowserPresentationService, type SubappBrowserPresentationClaim } from './subapp-browser-presentation.service';

export interface SubappBrowserSurfaceBounds { x: number; y: number; width: number; height: number; }
export interface SubappBrowserSurfaceGeometry { bounds: SubappBrowserSurfaceBounds; visible: boolean; }

export function measureBrowserSurface(element: HTMLElement, active: boolean): SubappBrowserSurfaceGeometry {
  const rect = element.getBoundingClientRect();
  const x = Math.max(0, Math.min(window.innerWidth - 1, Math.floor(rect.left)));
  const y = Math.max(0, Math.min(window.innerHeight - 1, Math.floor(rect.top)));
  const right = Math.min(window.innerWidth, Math.floor(rect.right)), bottom = Math.min(window.innerHeight, Math.floor(rect.bottom));
  return { bounds: { x, y, width: Math.max(1, right - x), height: Math.max(1, bottom - y) },
    visible: active && document.visibilityState === 'visible' && right > x && bottom > y && rect.width > 0 && rect.height > 0 };
}

export interface SubappBrowserSurfaceReady {
  hostInfo: ChildToolHostInfo; ownerSessionId: string; runtimeId: string; connectionId: string;
}
export interface SubappBrowserSurfaceHandle {
  readonly ownerSessionId: string;
  readonly ready: Promise<SubappBrowserSurfaceReady>;
  update(geometry: SubappBrowserSurfaceGeometry): Promise<void>;
  close(): Promise<Record<string, unknown>>;
}

export interface BrowserCanvas {
  readonly toolId: string;
  readonly active: boolean;

  show(): Promise<void>;
  hide(): void;
}

interface BrowserWindowPresentation {
  readonly workspace: string | null;
  readonly ready: Promise<SubappBrowserSurfaceReady>;
  readonly closing: boolean;
  readonly embedded: boolean;

  embed(geometry: SubappBrowserSurfaceGeometry): Promise<void>;
  update(geometry: SubappBrowserSurfaceGeometry): Promise<void>;
  focus(): Promise<void>;
  close(): Promise<Record<string, unknown>>;
}

interface SurfaceRecord {
  id: string; presentation?: SubappBrowserPresentationClaim;
  toolId: string; ownerSessionId: string; processAcquired: boolean; ownerTracked: boolean;
  runtimeId?: string; connectionId?: string; viewClosed: boolean; ownerReleased: boolean; closing: boolean;
  starting: Promise<SubappBrowserSurfaceReady>; updating: Promise<void>; cleanup?: Promise<Record<string, unknown>>;
  receipt?: Record<string, unknown>;
}

/** Owns only presentation resources. It neither creates MCU sessions nor owns
 * Agent work. Failed cleanup stays registered for an explicit retry. */
@Injectable({ providedIn: 'root' })
export class SubappBrowserSurfaceService {
  private readonly guard = new SubappOwnerGuard();
  private readonly surfaces = new Map<string, SurfaceRecord>();
  private readonly windows = new Map<string, BrowserWindowPresentation>();
  canvas?: BrowserCanvas;

  constructor(private readonly processService: ChildToolProcessService,
    private readonly workspaceHostProviders: SubappWorkspaceHostProviderService,
    @Optional() @Inject(SubappBrowserPresentationService)
    private readonly presentations: SubappBrowserPresentationService | null = null) {}

  getWindow(toolId: string): BrowserWindowPresentation | undefined {
    return this.windows.get(toolId);
  }

  async openWindow(toolId: string, reveal: boolean): Promise<BrowserWindowPresentation> {
    const workspace = this.workspaceHostProviders.readBrowserSurfaceWorkspace(toolId);
    const existing = this.windows.get(toolId);

    if (existing && (existing.closing || existing.workspace !== workspace)) {
      await existing.close();
      return this.openWindow(toolId, reveal);
    }

    if (existing) return existing;

    const surface = this.start(toolId, null, '', reveal);
    let closing = false;
    let embedded = false;
    let moving = Promise.resolve();

    // Resize, tab selection and detaching all act on the same connection.
    const enqueue = (operation: () => Promise<void>) => {
      moving = moving.catch(() => undefined).then(async () => {
        if (!closing) await operation();
      });

      return moving;
    };

    const leaveCanvas = () => {
      embedded = false;

      if (this.windows.get(toolId) === window && this.canvas?.toolId === toolId) this.canvas.hide();
    };

    const window: BrowserWindowPresentation = {
      workspace,
      ready: surface.ready,
      get closing() { return closing; },
      get embedded() { return embedded; },
      embed: geometry => enqueue(async () => {
        const { runtimeId, connectionId } = await surface.ready;

        const result = await this.guard.browserView('embedWindow', toolId, surface.ownerSessionId,
          { runtimeId, connectionId, ...geometry });

        if (result['embedded'] !== true) throw new Error('无法将仿真器移回画布');

        embedded = true;
      }),
      update: geometry => enqueue(async () => {
        if (embedded) await surface.update(geometry);
      }),
      focus: () => enqueue(async () => {
        const { runtimeId, connectionId } = await surface.ready;
        const result = await this.guard.browserView('focusWindow', toolId, surface.ownerSessionId, { runtimeId, connectionId });
        if (result['focused'] !== true) throw new Error('Simulator window could not be focused');

        leaveCanvas();
      }),
      close: async () => {
        closing = true;

        leaveCanvas();
        await moving.catch(() => undefined);

        const receipt = await surface.close();
        workspaceChanges.unsubscribe();
        if (this.windows.get(toolId) === window) this.windows.delete(toolId);
        return receipt;
      },
    };

    this.windows.set(toolId, window);

    const workspaceChanges = this.workspaceHostProviders.readyWorkspaceChanges$.subscribe(() => {
      const next = this.workspaceHostProviders.readBrowserSurfaceWorkspace(toolId);

      if (next && next !== workspace) {
        void window.close().catch(error => console.warn('[Subapp Browser] Previous project window close:', error));
      }
    });

    void surface.ready.then(async ({ runtimeId, connectionId }) => {
      const requested = await this.guard.browserView('waitForWindowClose', toolId, surface.ownerSessionId, { runtimeId, connectionId });
      if (typeof requested['requested'] === 'boolean') await window.close();
    }, () => window.close()).catch(error => {
      if (this.windows.get(toolId) === window) console.warn('[Subapp Browser] Window lifecycle:', error);
    });

    return window;
  }

  open(toolId: string, geometry: SubappBrowserSurfaceGeometry, presentationId = ''): SubappBrowserSurfaceHandle {
    return this.start(toolId, geometry, presentationId);
  }

  private start(
    toolId: string,
    geometry: SubappBrowserSurfaceGeometry | null,
    presentationId: string,
    reveal = true,
  ): SubappBrowserSurfaceHandle {
    const config = getChildToolConfig(toolId);
    if (!config?.runtime?.browserExecution || !config.ui?.surfaces?.['full']?.entry) {
      throw new Error('The Subapp does not declare a full Browser execution surface');
    }
    if (presentationId && !this.presentations) throw new Error('Browser presentation authority is unavailable');
    const record: SurfaceRecord = { id: crypto.randomUUID(), toolId, ownerSessionId: '', processAcquired: false, ownerTracked: false,
      closing: false, viewClosed: false, ownerReleased: false, starting: undefined!, updating: Promise.resolve() };
    record.presentation = this.presentations?.claim(toolId, presentationId, () => this.close(record), () => !record.closing);
    const ownerSessionId = record.ownerSessionId = record.presentation?.ownerSessionId || `ui-${crypto.randomUUID()}`;
    this.surfaces.set(record.id, record);
    const current = () => { if (record.closing) throw new Error('Browser surface closed during startup'); record.presentation?.validate(); };
    record.starting = Promise.resolve().then(async () => {
      current(); const hostInfo = await this.processService.acquire(toolId); record.processAcquired = true; current();
      if (!record.presentation?.ownerSessionId) {
        record.ownerTracked = true; await this.guard.track(toolId, ownerSessionId); current();
      }
      const bound = await this.guard.browserExecution(toolId, ownerSessionId);
      record.runtimeId = bound.browserExecution.endpoint.runtimeId; current();
      const view = await this.guard.browserView('openView', toolId, ownerSessionId, {
        runtimeId: record.runtimeId, surface: 'full',
        ...(geometry ? { presentation: 'embedded', ...geometry } : { presentation: 'window', managedClose: true, show: reveal }),
      });

      if (view['executionId'] !== record.runtimeId || typeof view['connectionId'] !== 'string'
        || !/^[a-f0-9-]{36}$/.test(view['connectionId'])
        || (geometry && view['presentation'] !== 'embedded')) throw new Error('Invalid Browser View identity');
      record.connectionId = view['connectionId']; current();
      return { hostInfo, ownerSessionId, runtimeId: record.runtimeId, connectionId: record.connectionId };
    });
    const ready = record.starting.then(result => {
      record.presentation?.ready({ ownerSessionId, runtimeId: result.runtimeId, connectionId: result.connectionId });
      return result;
    }).catch(async error => {
      record.presentation?.failed(error);
      try { await this.close(record); } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Browser surface startup and cleanup remain unconfirmed');
      }
      throw error;
    });
    return { ownerSessionId, ready,
      update: value => this.update(record, value), close: () => this.close(record) };
  }

  /** Explicit recovery keeps the original owner/Runtime identities. */
  retryClose(ownerSessionId: string): Promise<Record<string, unknown>> {
    const records = [...this.surfaces.values()].filter(record => record.ownerSessionId === ownerSessionId);
    return Promise.all(records.map(record => this.close(record))).then(receipts => receipts[0] || { released: true });
  }

  private update(record: SurfaceRecord, geometry: SubappBrowserSurfaceGeometry): Promise<void> {
    if (record.closing) return Promise.resolve();
    const pending = record.updating.catch(() => undefined).then(async () => {
      if (record.closing) return;
      await record.starting; if (record.closing) return;
      record.presentation?.validate();
      const result = await this.guard.browserView('updateView', record.toolId, record.ownerSessionId, {
        runtimeId: record.runtimeId, connectionId: record.connectionId, ...geometry,
      });
      if (result['updated'] !== true) throw new Error('Browser View geometry was not accepted');
    });
    record.updating = pending; return pending;
  }

  private close(record: SurfaceRecord): Promise<Record<string, unknown>> {
    record.closing = true;
    if (record.receipt) return Promise.resolve(record.receipt);
    if (record.cleanup) return record.cleanup;
    const pending = Promise.resolve().then(async () => {
      await record.starting.catch(() => undefined); await record.updating.catch(() => undefined);
      if (record.connectionId && !record.viewClosed) {
        const detached = await this.guard.browserView('closeView', record.toolId, record.ownerSessionId, {
          runtimeId: record.runtimeId, connectionId: record.connectionId,
        });
        if (detached['detached'] !== true || detached['physicalClosed'] !== true) throw new Error('Browser View close remains unconfirmed');
        record.viewClosed = true;
      }
      let receipt: Record<string, unknown> = { released: true };
      if (record.ownerTracked && !record.ownerReleased) {
        if (record.runtimeId) {
          receipt = await this.guard.browserView('release', record.toolId, record.ownerSessionId, { runtimeId: record.runtimeId });
          if (receipt['released'] !== true || !Number.isSafeInteger(receipt['refCount']) || Number(receipt['refCount']) < 0
            || (receipt['refCount'] === 0 && (receipt['acknowledged'] !== true || receipt['physicalClosed'] !== true))) {
            throw new Error('Browser execution owner cleanup remains unconfirmed');
          }
        } else {
          // Acquisition may have reached Main without returning an endpoint.
          // The original Supervisor still joins its registered cleanup callbacks.
          await this.guard.release(record.toolId, record.ownerSessionId);
        }
        record.ownerReleased = true;
      }
      if (record.processAcquired) { await this.processService.release(record.toolId); record.processAcquired = false; }
      await record.presentation?.released();
      if (this.surfaces.get(record.id) === record) this.surfaces.delete(record.id);
      record.receipt = receipt;
      return receipt;
    }).finally(() => { if (record.cleanup === pending) record.cleanup = undefined; });
    record.cleanup = pending; return pending;
  }
}
