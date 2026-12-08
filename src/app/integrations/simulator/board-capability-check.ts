import type { IMenuItem } from '../../configs/menu.config';
import { getChildToolConfig } from '../../configs/tool.config';
import type { ProjectService } from '@domain/project/public-api';

import { checkWifiSdk, type WifiSdkCapability } from './wifi-sdk-capability';

type Values = Record<string, string>;
type Board = { boardId: string; componentPackageId?: string; packageName: string | null; fqbn: string; requiredMenuOptions: Values;
  requiredProperties: Values; alternateConfigurations?: { menuOptions: Values; resolvedProperties: Values }[]; wifi?: WifiSdkCapability; allowedPropertySets?: Values[];
  verifiedProfiles?: { boardPackageVersion: string; options: Record<string, string | string[]> }[]; psramInterface?: string; flashBytes: number | null };
type Verdict = 'supported' | 'unsupported' | 'runtime-check';

function optionVerdict(board: Board, key: string, item: IMenuItem, selected: Values, version: string, selectedFacts: Values): Verdict {
  const required = board.requiredMenuOptions[key];

  const facts: Values = item.extra?.sdkMenuProperties || {};
  const keys = Object.keys(facts);
  const literal = (value: string | undefined) => value !== undefined && !/[{}]/.test(value);
  if (keys.some(k => k in board.requiredProperties && literal(facts[k]) && facts[k] !== board.requiredProperties[k])) return 'unsupported';

  const resolved = { ...selectedFacts, ...facts };
  if (required !== undefined && String(item.data) !== required) {
    const matches = board.alternateConfigurations?.filter(alternate =>
      Object.entries(board.requiredMenuOptions).every(([name, expected]) =>
        (name === key ? String(item.data) : selected[name]) === (alternate.menuOptions[name] ?? expected))
      && Object.entries(alternate.resolvedProperties).every(([name, expected]) =>
        !literal(resolved[name]) || resolved[name] === expected));
    if (!matches?.length) return 'unsupported';
    if (!matches.some(alternate => Object.keys(alternate.resolvedProperties).every(name => literal(resolved[name])))) {
      return 'runtime-check';
    }
  }

  const constrained = board.allowedPropertySets?.some(set => keys.some(k => k in set));
  const matches = constrained ? board.allowedPropertySets!.filter(set =>
    Object.keys(set).every(k => !literal(resolved[k]) || resolved[k] === set[k])) : [];
  if (constrained && !matches.length) return 'unsupported';

  if (board.flashBytes !== null && facts['build.flash_size']) {
    const m = /^(\d+)\s*(KB|MB)$/i.exec(facts['build.flash_size']);
    if (m) return Number(m[1]) * (m[2].toUpperCase() === 'MB' ? 1048576 : 1024) <= board.flashBytes ? 'supported' : 'unsupported';
  }

  if (key === 'PSRAM' && board.psramInterface && 'build.defines' in facts) {
    if (!facts['build.defines'].split(/\s+/).includes('-DBOARD_HAS_PSRAM')) return 'supported';
    const memory = { opi: 'octal-spi', qspi: 'quad-spi' }[facts['build.psram_type']];
    if (board.psramInterface === 'none' || memory && memory !== board.psramInterface) return 'unsupported';
    if (memory === board.psramInterface) return 'supported';
  }

  if (board.verifiedProfiles?.some(profile => profile.boardPackageVersion === version && key in profile.options
    && Object.entries(profile.options).every(([k, allowed]) => {
      const value = k === key ? String(item.data) : selected[k];
      return Array.isArray(allowed) ? allowed.includes(value) : allowed === value;
    }))) return 'supported';

  if (required !== undefined || matches.some(set => Object.keys(set).every(k => literal(resolved[k])))
    || keys.length && keys.every(k => k in board.requiredProperties && literal(facts[k])
      || /^upload\.speed(?:\.(?:windows|linux|macosx))?$/.test(k)
      || ['upload.use_1200bps_touch', 'upload.wait_for_upload_port'].includes(k))) return 'supported';
  return 'runtime-check';
}

export function installedBoardCapabilityPath(): string | undefined {
  const dir = getChildToolConfig('simulator')?.packagePath;
  return dir && window['path'].join(dir, 'instruments', 'board-capabilities.json');
}

export function savedSimulationConfigurationBoard(projectPath: string): string | undefined {
  const file = window['path'].join(projectPath, '.aily', 'simulator', 'scene-network-v2.json');
  if (!window['fs'].existsSync(file)) return undefined;

  const scene = JSON.parse(window['fs'].readFileSync(file, 'utf8'));
  return scene.descriptor?.document?.extensions?.simulationConfigurationBoard;
}

export async function readBoardSimulationCapabilities(project: ProjectService, configurationBoard?: unknown, source?: { code: string | null }) {
  const active = project.currentProjectPath;
  const fqbn = project.currentBoardConfig?.type;
  const name = project.getRuntimeBoardModule();
  const path = installedBoardCapabilityPath();
  const overrides: Values = {};
  const unknown = (message: string) => ({
    wifi: undefined, status: (configurationBoard ? 'unsupported' : 'runtime-check') as Verdict, message, options: [], boards: [], overrides,
  });


  if (!fqbn || !name) return unknown('当前工程的板卡信息尚未就绪，配置需在运行时核验。');
  if (!path || !window['fs'].existsSync(path)) return unknown('当前仿真器未提供板卡能力清单，配置需在运行时核验。');
  let manifest: { schemaVersion: number; boards: Board[] };
  try { manifest = JSON.parse(await window['fs'].readFile(path, 'utf8')); }
  catch { return unknown('仿真器能力清单读取失败，配置需在运行时核验。'); }
  if (manifest?.schemaVersion !== 1 || !Array.isArray(manifest.boards)) return unknown('无法识别仿真器的板卡能力清单版本。');
  const candidates = manifest.boards.filter(b => b.fqbn === fqbn);
  const named = candidates.filter(b => b.packageName === name);
  const matchingBoards = named.length ? named : candidates.filter(b => !b.packageName);
  const boards = configurationBoard ? matchingBoards.filter(b => b.componentPackageId === configurationBoard) : matchingBoards;
  if (configurationBoard && !boards.length) return unknown('仿真配置与当前主板模型不匹配，请在仿真窗口关闭或重新选择配置。');
  if (!boards.length && candidates.length) return unknown('此编译目标有仿真模型，尚未确认与当前板卡包的对应关系。');
  if (!boards.length) return { wifi: undefined, status: 'unsupported' as Verdict, message: '当前仿真器没有此目标的板卡模型：' + fqbn, options: [], boards: [], overrides };
  if (boards.length !== 1) return unknown('当前编译目标对应多个板卡模型，须按电路中的实际主板核验。');
  const board = boards[0];
  const pkg = await project.getPackageJson();
  const version = name ? pkg?.dependencies?.[name] : undefined;
  const hardwareMenu = await project.getBoardConfigMenu({ persistDefaults: false });
  if (project.currentProjectPath !== active || project.getRuntimeBoardModule() !== name) throw new Error('核对仿真能力时当前工程或板卡已切换。');

  let menu = hardwareMenu;
  if (configurationBoard) {
    for (const [key, value] of Object.entries(board.requiredMenuOptions)) {
      const row = hardwareMenu.find(item => item.key === key);
      const choice = row?.children?.find(item => String(item.data) === value && !item.extra?.selectAction);
      if (!choice || (!choice.check && (row.disabled || choice.disabled))) {
        return unknown('当前板卡 SDK 无法选择仿真配置 ' + key + '=' + value + '。');
      }
      if (!choice.check) overrides[key] = value;
    }

    menu = hardwareMenu.map(row => row.key && Object.hasOwn(overrides, row.key)
      ? { ...row, children: row.children!.map(choice => ({ ...choice, check: String(choice.data) === overrides[row.key!] })) }
      : row);
  }

  const selected = Object.fromEntries(menu.flatMap(row => {
    const item = row.children?.find(v => v.check);
    return row.key && item ? [[row.key, String(item.data)]] : [];
  }));
  const selectedFacts = Object.assign({}, ...menu.map(row => row.children?.find(v => v.check)?.extra?.sdkMenuProperties || {}));


  const options = menu.filter(row => row.key && row.children?.some(child => child.data !== undefined)).map(row => {
    const key = row.key!;
    const values = row.children!.filter(v => !v.sep && v.data !== undefined && !v.extra?.selectAction)
      .map(v => ({ value: String(v.data), label: String(v.name ?? v.data), status: optionVerdict(board, key, v, selected, version, selectedFacts), selected: !!v.check, selectable: !row.disabled && !v.disabled, ...(v.disabled && v.tooltip ? { reason: v.tooltip } : {}) }));
    const current = values.find(v => v.selected);
    return { key, value: current?.value ?? null, status: current?.status ?? 'runtime-check' as Verdict, values };
  });
  const visibleKeys = new Set(options.map(o => o.key));
  for (const [key, value] of Object.entries(pkg?.projectConfig ?? {})) {
    if (!visibleKeys.has(key) && ['string', 'number', 'boolean'].includes(typeof value)) {
      options.push({ key, value: String(value), status: 'runtime-check', values: [] });
    }
  }
  const mismatches = options.filter(o => o.status === 'unsupported');
  const pending = options.filter(o => o.status === 'runtime-check').map(o => o.key);
  for (const key of Object.keys(board.requiredMenuOptions)) if (!options.some(o => o.key === key)) pending.push(key);
  const wifi = board.wifi && source ? await checkWifiSdk(project, board.wifi, source.code, selected) : undefined;
  if (project.currentProjectPath !== active || project.getRuntimeBoardModule() !== name) throw new Error('核对仿真能力时工程或板卡已切换。');
  const unsupported = mismatches.length > 0 || (wifi?.requested && wifi.status === 'unsupported');
  const status: Verdict = unsupported ? 'unsupported' : pending.length || wifi?.requested && wifi.status === 'runtime-check' ? 'runtime-check' : 'supported';
  const lines = options.map(o => {
    const selected = o.values.find(v => v.selected);
    const allowed = o.values.filter(v => v.status === 'supported' && v.selectable).map(v => v.label + ' (' + v.value + ')');
    const denied = o.values.filter(v => v.status === 'unsupported').map(v => v.value);
    const unknowns = o.values.filter(v => v.status === 'runtime-check').map(v => v.value);
    return [o.key + '=' + (selected?.label ?? o.value ?? '未选择') + ' (' + (o.value ?? '?') + ')',
      allowed.length && '支持值 ' + allowed.join('、'), denied.length && '不支持 ' + denied.join('、'),
      unknowns.length && '待运行核验 ' + unknowns.join('、'),
      o.status === 'unsupported' && '需调整为 ' + (allowed.join('、') || board.requiredMenuOptions[o.key] || '模型支持的组合'),
    ].filter(Boolean).join(' | ');
  });
  if (wifi?.requested) lines.unshift(wifi.message);
  if (pending.length) lines.push('需运行时核验：' + pending.join('、'));
  if (!configurationBoard && mismatches.some(option => option.key in board.requiredMenuOptions)) {
    lines.push('如需保留硬件设置，可在仿真窗口主菜单开启“使用仿真配置”，再编译仿真固件。');
  }
  if (configurationBoard) lines.unshift('使用仿真配置：' + Object.entries(board.requiredMenuOptions).map(([k, v]) => k + '=' + v).join('、'));
  return { status, wifi, boards: [board], overrides, options, message: ['仿真能力检查 ' + board.boardId + ' · ' +
    (unsupported ? '当前配置不支持仿真' : status === 'runtime-check' ? '已知约束通过，部分配置待核验' : '配置通过'), ...lines].join('\n') };
}
