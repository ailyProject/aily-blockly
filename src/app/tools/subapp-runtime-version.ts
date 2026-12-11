import { gt, valid } from 'semver';
import type { ChildToolConfig } from '../configs/tool.config';

export function isNewerVerifiedBlocklyChat(
  config: ChildToolConfig | null | undefined,
  runningVersion: string,
  targetVersion: string,
): boolean {
  const fingerprint = config?.blocklyChatFingerprint;
  return config?.id === 'aily-chat'
    && config.version === runningVersion
    && config.env?.['AILY_SUBAPP_SOURCE'] === 'blockly-compatibility'
    && !!fingerprint && 'inputHash' in fingerprint
    && !!valid(runningVersion) && !!valid(targetVersion)
    && gt(runningVersion, targetVersion);
}
