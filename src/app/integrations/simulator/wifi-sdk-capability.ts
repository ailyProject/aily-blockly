import { resolveSimulatorCoderEntry } from './simulator-coder-source-reader';
import type { ProjectService } from '@domain/project/public-api';
import { resolvePlatformPackagesForCurrentProject } from '../../utils/platform-packages.utils';

type SdkProfile = { arduino: string; library: string; version: string; idf: string; memory: string[] };

export interface WifiSdkCapability {
  runtimeAvailable: boolean | null;
  accessPoint: { ssid: string; authentication: string };
  compiler: string;
  compilerVersion: string;
  modes: string[];
  profiles: SdkProfile[];
  compileOnlyProfiles: SdkProfile[];
}

// A definite include can reject an unsupported SDK before dependency analysis.
// The Builder checks the resolved dependency graph for indirect and conditional uses.
export function includesWifi(code: string) {
  let depth = 0;
  for (const line of code.replace(/\/\*[\s\S]*?\*\//g, '').split('\n')) {
    if (/^\s*#\s*(if|ifdef|ifndef)\b/.test(line)) depth++;
    else if (/^\s*#\s*endif\b/.test(line)) depth--;
    else if (!depth && /^\s*#\s*include\s*(?:<WiFi\.h>|"WiFi\.h")/.test(line)) return true;
  }
  return false;
}

export async function checkWifiSdk(project: ProjectService, capability: WifiSdkCapability,
  code: string | null, selected: Record<string, string>) {
  if (code === null && project.isAilyCodeProject(project.currentProjectPath)) {
    const { entry, nativeArduino } = resolveSimulatorCoderEntry(await project.getPackageJson());
    const file = window['path'].join(project.currentProjectPath, ...(nativeArduino ? [] : ['sketch']), entry);
    if (window['fs'].existsSync(file)) code = window['fs'].readFileSync(file, 'utf8');
  }
  const requested = code === null ? null : includesWifi(code);
  const packages = await resolvePlatformPackagesForCurrentProject(() => project.getBoardDependencies());
  const sdk = packages.find(item => item.id === 'sdk-esp32');
  const compiler = packages.find(item => item.id === 'compiler-' + capability.compiler);
  const library = packages.find(item => item.id === 'tool-esp32s3-libs')
    ?? packages.find(item => item.id === 'tool-esp32-arduino-libs');

  const path = window['path'];
  const read = (filename: string | undefined): string => filename && window['fs'].existsSync(filename)
    ? window['fs'].readFileSync(filename, 'utf8') : '';
  const platform = read(sdk && path.join(sdk.absolutePath, 'platform.txt'));
  const arduino = /^version\s*=\s*(\S+)\s*$/m.exec(platform)?.[1] ?? sdk?.version;
  const libraryName = library?.id.slice('tool-'.length);
  const idfRoot = library && (libraryName === 'esp32-arduino-libs'
    ? path.join(library.absolutePath, 'esp32s3') : library.absolutePath);
  const header = read(idfRoot && path.join(idfRoot, 'include', 'esp_common', 'include', 'esp_idf_version.h'));
  const parts = ['MAJOR', 'MINOR', 'PATCH'].map(part =>
    new RegExp('^#define\\s+ESP_IDF_VERSION_' + part + '\\s+(\\d+)', 'm').exec(header)?.[1]);
  const idf = parts.every(Boolean) ? parts.join('.') : undefined;
  const props = await project.getBoardBuildProperties(selected);
  const value = props['build.memory_type']?.replace(/\{([^{}]+)\}/g, (token, key) => props[key] ?? token);
  const memory = value && !/[{}]/.test(value) ? value : undefined;
  const actual = { arduino, library: libraryName, version: library?.version, idf, compiler: compiler?.version, memory };
  const matches = (profile: SdkProfile) => (!arduino || profile.arduino === arduino)
    && (!libraryName || profile.library === libraryName && profile.version === library?.version)
    && (!idf || profile.idf === idf) && (!memory || profile.memory.includes(memory));
  const complete = Object.values(actual).every(Boolean);
  const compilerMatches = !compiler || compiler.version === capability.compilerVersion;
  const qualified = compilerMatches && capability.profiles.some(matches);
  const compileOnly = compilerMatches && complete && capability.compileOnlyProfiles.some(matches);
  const sdkStatus = compileOnly ? 'compile-link-only' : !qualified ? 'unsupported' : complete ? 'supported' : 'runtime-check';
  const status = capability.runtimeAvailable === false || compileOnly ? 'unsupported'
    : sdkStatus === 'supported' && capability.runtimeAvailable !== true ? 'runtime-check' : sdkStatus;

  const expected = capability.profiles.map(p =>
    `Arduino ${p.arduino} / ${p.library}@${p.version} / IDF ${p.idf} / ${p.memory.join(' 或 ')}`).join('；');
  const description = `Arduino ${arduino ?? '?'} / ${libraryName ?? 'SDK 库'}@${library?.version ?? '?'} / IDF ${idf ?? '?'} / ${capability.compiler} ${compiler?.version ?? '?'} / ${memory ?? '?'}`;
  const reasons = [];
  if (capability.runtimeAvailable === false) reasons.push('当前安装的 S3 仿真内核缺少 Wi-Fi 收发通道。需要带 S3 packet runtime 的仿真器，仅调整板卡菜单或更换 SDK 无法补上此通道。');
  if (compileOnly) reasons.push('该 SDK 组合已通过 Wi-Fi 驱动编译和链接，尚未验证联网。');
  else if (sdkStatus === 'unsupported') reasons.push('当前 SDK、编译器或内存配置不在已验证组合中。');
  if (!qualified) reasons.push('有收发通道时已验证的组合：' + expected + '，均使用 ' + capability.compiler + ' ' + capability.compilerVersion + '。');
  if (sdkStatus === 'runtime-check') reasons.push('构建信息不完整，需核验实际依赖。');
  if (sdkStatus === 'supported') reasons.push('SDK 组合匹配。');
  if (capability.runtimeAvailable == null) reasons.push('安装包未声明 Wi-Fi 收发通道，需在运行时核验。');
  reasons.push('支持 STA 连接开放虚拟接入点 ' + capability.accessPoint.ssid + '，不支持 SmartConfig 配网或 SoftAP。');

  return { requested, actual, status, sdkStatus, compileOnly, runtimeAvailable: capability.runtimeAvailable,
    message: `S3 Wi-Fi（${requested ? '当前程序' : '若使用 Wi-Fi'}）：${description}。\n${reasons.join(' ')}` };
}
