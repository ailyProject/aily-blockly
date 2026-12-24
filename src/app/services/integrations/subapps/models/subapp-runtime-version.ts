import { gte, valid } from 'semver';
import type { AppItem, ChildToolConfig } from '../../../../configs/tool.config';

export interface SubappRuntimeSession {
  toolId?: string;
  running?: boolean;
  hostInfo?: { runtimeConfig?: ChildToolConfig } | null;
}

export function runningSubappVersions(sessions: readonly SubappRuntimeSession[]): ReadonlyMap<string, string> {
  const versions = new Map<string, string>();
  for (const session of sessions) {
    const version = session.hostInfo?.runtimeConfig?.version?.trim();
    if (session.running && session.toolId && version) versions.set(session.toolId, version);
  }
  return versions;
}

/** Display only. Explicit installs still verify the exact version they requested. */
export function subappMeetsTarget(
  runningVersion: string,
  target: string,
  config?: ChildToolConfig | null,
): boolean {
  if (!runningVersion || !target) return false;
  if (runningVersion === target) return true;
  if (config?.env?.['AILY_SUBAPP_SOURCE'] === 'development'
    || (config?.blocklyChatFingerprint && 'development' in config.blocklyChatFingerprint)) return false;
  return !!valid(runningVersion) && !!valid(target) && gte(runningVersion, target);
}

export function subappNeedsRestart(
  item: Pick<NonNullable<AppItem['subapp']>, 'installedVersion' | 'availableVersion' | 'updateStatus'> | null | undefined,
  runningVersion: string,
  config?: ChildToolConfig | null,
): boolean {
  if (!item || !runningVersion) return false;
  const prepared = item.updateStatus.ready === true || item.updateStatus.state === 'ready';
  const target = (prepared && item.availableVersion?.trim()) || item.installedVersion?.trim();
  return !!target && !subappMeetsTarget(runningVersion.trim(), target, config);
}
