import { Injectable } from '@angular/core';
import { subappRegisteredAgentError, type SubappRegisteredAgentRequest } from './models/subapp-registered-agent';

export type ChildAppHostAction = 'status' | 'prepareUpdate' | 'restart' | 'close' | 'detach' | 'embed' | 'reportIssue';

export interface ChildAppWindowPlacement {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  displayId?: string | number;
  relativeToDisplay?: boolean;
  clampToWorkArea?: boolean;
  applyInitialBounds?: boolean;
}

export interface ChildAppHostRegistrationOptions {
  instanceId?: string;
  surface?: string;
  primary?: boolean;
}

export interface ChildAppHostControlOptions extends ChildAppWindowPlacement {
  instanceId?: string;
  strictLifecycle?: boolean;
}

export interface ChildAppLifecycleOptions {
  strict?: boolean;
}

export interface ChildAppHostController {
  readonly agentRequest?: SubappRegisteredAgentRequest;
  reportIssue?(): Promise<Record<string, unknown>>;
  status(): Record<string, unknown>;
  prepareUpdate(options?: ChildAppLifecycleOptions): Promise<Record<string, unknown>>;
  restart(): Promise<Record<string, unknown>>;
  close(options?: ChildAppLifecycleOptions): Promise<Record<string, unknown>>;
  detach(options?: ChildAppWindowPlacement): Promise<Record<string, unknown>>;
  embed(): Promise<Record<string, unknown>>;
}

interface ChildAppHostRegistration {
  instanceId: string;
  surface: string;
  primary: boolean;
  controller: ChildAppHostController;
  agentLifetime: AbortController;
}

@Injectable({ providedIn: 'root' })
export class ChildAppHostRegistryService {
  private readonly controllers = new Map<string, Map<string, ChildAppHostRegistration>>();
  private removeCommandListener: (() => void) | null = null;

  constructor() {
    this.ensureInitialized();
  }

  ensureInitialized(): void {
    if (this.removeCommandListener || typeof window === 'undefined') {
      return;
    }

    const api = (window as any)['childAppHost'] || (window as any).electronAPI?.childAppHost;
    if (!api?.onCommand) {
      return;
    }

    this.removeCommandListener = api.onCommand((command: unknown, requestId: string) => {
      void this.executeCommand(command)
        .then(result => api.respond?.(requestId, result))
        .catch(error => api.respond?.(requestId, {
          ok: false,
          message: error instanceof Error ? error.message : String(error),
        }));
    });
  }

  register(
    toolId: string,
    controller: ChildAppHostController,
    options: ChildAppHostRegistrationOptions = {},
  ): () => void {
    const id = this.normalizeToolId(toolId);
    if (!id) {
      throw new Error('Child app tool id is required');
    }

    const instanceId = this.normalizeInstanceId(options.instanceId);
    const registrations = this.controllers.get(id) || new Map<string, ChildAppHostRegistration>();
    const registration: ChildAppHostRegistration = {
      instanceId,
      surface: String(options.surface || 'default').trim() || 'default',
      primary: options.primary ?? instanceId === 'default',
      controller,
      agentLifetime: new AbortController(),
    };
    registrations.get(instanceId)?.agentLifetime.abort(subappRegisteredAgentError(
      'SUBAPP_WEB_REVOKED', 'The original Web Agent presentation instance was replaced.'));
    registrations.set(instanceId, registration);
    this.controllers.set(id, registrations);
    if (this.removeCommandListener) {
      const api = (window as any)['childAppHost'] || (window as any).electronAPI?.childAppHost;
      api?.ready?.(id);
    }

    return () => {
      const currentRegistrations = this.controllers.get(id);
      if (currentRegistrations?.get(instanceId) === registration) {
        registration.agentLifetime.abort(subappRegisteredAgentError(
          'SUBAPP_WEB_REVOKED', 'The original Web Agent presentation instance was removed.'));
        currentRegistrations.delete(instanceId);
        if (currentRegistrations.size === 0) {
          this.controllers.delete(id);
        }
      }
    };
  }

  /** Capture once before waiting. A replacement is never a retry target for
   * an already admitted request, even if it reuses the same instance id. */
  captureAgentRequest(toolId: string, instanceId?: string): SubappRegisteredAgentRequest {
    const id = this.normalizeToolId(toolId), registration = this.resolveRegistration(id, instanceId);
    if (!registration?.controller.agentRequest || registration.agentLifetime.signal.aborted) {
      throw subappRegisteredAgentError('SUBAPP_WEB_NOT_READY', 'The selected Web Agent presentation is not mounted and ready.');
    }
    const invoke = registration.controller.agentRequest.bind(registration.controller);
    const requireCurrent = (signal: AbortSignal) => {
      if (registration.agentLifetime.signal.aborted || this.controllers.get(id)?.get(registration.instanceId) !== registration) {
        throw subappRegisteredAgentError('SUBAPP_WEB_REVOKED', 'The original Web Agent presentation instance was revoked.');
      }
      if (signal.aborted) throw subappRegisteredAgentError('SUBAPP_RPC_CANCELLED', 'The Web Agent request was cancelled.');
    };
    return async (method, params, signal, timeoutMs, context) => {
      const current = AbortSignal.any([signal, registration.agentLifetime.signal]);
      requireCurrent(current);
      const value = await invoke(method, params, current, timeoutMs, context);
      requireCurrent(current);
      return value;
    };
  }

  has(toolId: string, instanceId?: string): boolean {
    const registrations = this.controllers.get(this.normalizeToolId(toolId));
    if (!registrations) return false;
    return instanceId === undefined
      ? registrations.size > 0
      : registrations.has(this.normalizeInstanceId(instanceId));
  }

  getStatus(toolId: string, instanceId?: string): Record<string, unknown> | null {
    const registration = this.resolveRegistration(toolId, instanceId);
    return registration
      ? {
          instanceId: registration.instanceId,
          surface: registration.surface,
          ...registration.controller.status(),
        }
      : null;
  }

  list(toolId?: string): Array<{ toolId: string; instanceId: string; surface: string; primary: boolean }> {
    const normalizedToolId = toolId === undefined ? '' : this.normalizeToolId(toolId);
    const entries = normalizedToolId
      ? [[normalizedToolId, this.controllers.get(normalizedToolId)] as const]
      : Array.from(this.controllers.entries());

    return entries.flatMap(([id, registrations]) =>
      Array.from(registrations?.values() || []).map(registration => ({
        toolId: id,
        instanceId: registration.instanceId,
        surface: registration.surface,
        primary: registration.primary,
      })));
  }

  async prepareAllForApplicationUpdate(): Promise<{
    ok: boolean;
    results: Array<Record<string, unknown>>;
  }> {
    const registrations = Array.from(this.controllers.entries())
      .flatMap(([toolId, instances]) => Array.from(instances.values()).map(registration => ({
        toolId,
        registration,
      })));
    const results: Array<Record<string, unknown>> = [];

    for (const { toolId, registration } of registrations) {
      try {
        const result = await registration.controller.prepareUpdate({ strict: true });
        results.push({
          toolId,
          instanceId: registration.instanceId,
          surface: registration.surface,
          ...result,
        });
      } catch (error) {
        results.push({
          ok: false,
          toolId,
          instanceId: registration.instanceId,
          surface: registration.surface,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return {
      ok: results.every(result => result['ok'] === true),
      results,
    };
  }

  async control(
    toolId: string,
    action: ChildAppHostAction,
    options: ChildAppHostControlOptions = {},
  ): Promise<Record<string, unknown>> {
    const id = this.normalizeToolId(toolId);
    const registration = this.resolveRegistration(id, options.instanceId);
    if (!registration) {
      return { ok: false, message: `子应用宿主未打开或尚未就绪: ${id || toolId}` };
    }
    const controller = registration.controller;
    if (action === 'close') {
      registration.agentLifetime.abort(subappRegisteredAgentError(
        'SUBAPP_WEB_REVOKED', 'The original Web Agent presentation is closing.'));
    }

    switch (action) {
      case 'reportIssue':
        return controller.reportIssue?.() || { ok: true, skipped: true };
      case 'status':
        return {
          ok: true,
          toolId: id,
          instanceId: registration.instanceId,
          surface: registration.surface,
          ...controller.status(),
        };
      case 'prepareUpdate':
        return controller.prepareUpdate({ strict: options.strictLifecycle === true });
      case 'restart':
        return controller.restart();
      case 'close':
        return controller.close({ strict: options.strictLifecycle === true });
      case 'detach':
        return controller.detach(options);
      case 'embed':
        return controller.embed();
      default:
        return { ok: false, message: `不支持的子应用宿主动作: ${String(action)}` };
    }
  }

  async closeAll(toolId: string): Promise<Record<string, unknown>> {
    for (const { instanceId } of this.list(toolId)) {
      if (!this.has(toolId, instanceId)) continue;
      const result = await this.control(toolId, 'close', { instanceId });
      if (result['ok'] !== true) return result;
    }
    return { ok: true, toolId };
  }

  private async executeCommand(command: unknown): Promise<Record<string, unknown>> {
    const payload = this.asRecord(command);
    const toolId = typeof payload['toolId'] === 'string' ? payload['toolId'] : '';
    const action = typeof payload['action'] === 'string' ? payload['action'] as ChildAppHostAction : 'status';
    if (payload['action'] === 'closeAll') return this.closeAll(toolId);
    return this.control(toolId, action, payload as ChildAppHostControlOptions);
  }

  private asRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {};
  }

  private normalizeToolId(value: string): string {
    return String(value || '').trim();
  }

  private normalizeInstanceId(value?: string): string {
    return String(value || 'default').trim() || 'default';
  }

  private resolveRegistration(toolId: string, instanceId?: string): ChildAppHostRegistration | null {
    const registrations = this.controllers.get(this.normalizeToolId(toolId));
    if (!registrations?.size) return null;

    if (instanceId !== undefined) {
      return registrations.get(this.normalizeInstanceId(instanceId)) || null;
    }

    return Array.from(registrations.values()).find(registration => registration.primary)
      || registrations.values().next().value
      || null;
  }
}
