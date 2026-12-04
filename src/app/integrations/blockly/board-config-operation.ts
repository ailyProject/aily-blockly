import { readBoardSimulationCapabilities } from '../simulator/board-capability-check';
import type { IMenuItem } from '../../configs/menu.config';
import type { ElectronService } from '@core/platform/public-api';
import type { BuilderService } from '@domain/build/public-api';
import type { ProjectSaveReceipt, ProjectService } from '@domain/project/public-api';
import type { ProjectSaveRequest } from '../../services/domains/project/project-save-receipts';
import { platformResourceRoots } from '../../../../child/scripts/platform-resource-layout.cjs';
import { describeBuildEnvironment } from './build-environment';

function configOptions(menu: IMenuItem[]): IMenuItem[] {
  return menu.flatMap(item => item.children || []).filter(item =>
    !item.sep && !!item.key && ['string', 'number', 'boolean'].includes(typeof item.data),
  );
}

async function declaredBoardPackages(projectService: ProjectService, packageJson: any): Promise<string[]> {
  const coder = projectService.isAilyCodeProject();
  const names = [...new Set(Object.keys({ ...packageJson?.dependencies, ...(coder ? packageJson?.boardDependencies : {}) }))]
    .filter(name => /^@aily-project\/board-[\w.-]+$/.test(name) || coder && /^@aily-project\/coder-[\w.-]+$/.test(name));
  if (!names.length && coder) {
    const legacyTarget = await projectService.getBoardModule();
    if (legacyTarget) return [legacyTarget];
  }
  return names;
}

async function readCoderPlatformRoots(appDataPath: string) {
  const keys = ['AILY_SDK_PATH', 'AILY_COMPILERS_PATH', 'AILY_TOOLS_PATH'];
  const overrides = Object.fromEntries(await Promise.all(keys.map(async key => [key, await window['env'].get(key)])));
  return platformResourceRoots(appDataPath, overrides, window['path']);
}

export async function getBoardConfig(projectService: ProjectService, section: unknown = 'all'): Promise<Record<string, unknown>> {
  const project = projectService.currentProjectPath;
  const board = projectService.currentBoardConfig;
  if (!project || !board) {
    return { ok: false, reason: 'board_not_ready', message: '请先打开项目并等待开发板加载完成。' };
  }

  const packageJson = await projectService.getPackageJson();
  const boardPackage = projectService.getRuntimeBoardModule();
  const declaredBoards = await declaredBoardPackages(projectService, packageJson);
  if (projectService.currentProjectPath !== project || projectService.currentBoardConfig !== board) {
    return { ok: false, reason: 'project_changed', message: 'Project/board changed during inspection.' };
  }
  if (!boardPackage || declaredBoards.length !== 1 || declaredBoards[0] !== boardPackage) {
    return { ok: false, operation: 'get_board_config', project, reason: 'board_state_mismatch', boardPackage, declaredBoards,
      message: 'The loaded board does not match the project manifest. Complete board_switch/reload before using board options or build facts.' };
  }
  const mcu = board['mcu'] ?? null;
  if (section === 'pins') return { ok: true, operation: 'get_board_config', project, boardPackage, mcu };
  let buildEnvironment: Record<string, unknown>;
  try {
    const coder = projectService.isAilyCodeProject(project);
    const appDataPath = window['path'].getAppDataPath();
    const [dependencies, platformRoots] = await Promise.all([
      projectService.getBoardDependencies(),
      coder ? readCoderPlatformRoots(appDataPath) : undefined,
    ]);
    const fs = window['fs'];
    buildEnvironment = describeBuildEnvironment({
      project,
      appDataPath,
      boardModule: boardPackage,
      board,
      dependencies,
      packageJson: packageJson || {},
      coder,
      backend: coder && projectService.isCloudBuild(project) ? 'cloud' : 'local',
      platformRoots,
    }, {
      join: (...segments) => window['path'].join(...segments),
      exists: path => fs.existsSync(path),
      list: path => fs.existsSync(path) && window['path'].isDir(path)
        ? fs.readDirSync(path).map(entry => typeof entry === 'string' ? entry : entry.name)
        : [],
      isFile: path => {
        if (!fs.existsSync(path)) return false;
        const info = fs.statSync(path);
        return info._isFile && info.size > 0;
      },
      windows: window['platform']?.isWindows === true,
    });
  } catch (error) {
    buildEnvironment = { version: 1, status: 'unavailable', reason: error instanceof Error ? error.message : String(error) };
  }
  if (projectService.currentProjectPath !== project || projectService.currentBoardConfig !== board) {
    return { ok: false, operation: 'get_board_config', reason: 'project_changed', message: 'Project/board changed during inspection; query the current project again.' };
  }
  if (section === 'build') return { ok: true, operation: 'get_board_config', project, boardPackage, mcu, buildEnvironment,
    simulationCapabilities: await readBoardSimulationCapabilities(projectService) };
  const menu = await projectService.getBoardConfigMenu({ persistDefaults: false });
  if (projectService.currentProjectPath !== project || projectService.currentBoardConfig !== board) {
    return { ok: false, reason: 'project_changed', message: 'Project/board changed during menu inspection.' };
  }
  const configured = packageJson?.projectConfig || {};

  return {
    ok: true,
    operation: 'get_board_config',
    project,
    boardPackage,
    board: board['description'] || '',
    core: board['core'] || '',
    config_type: board['type'] || '',
    mcu,
    buildEnvironment,
    simulationCapabilities: await readBoardSimulationCapabilities(projectService, menu),
    config_items: menu.filter(item => !item.sep && configOptions([item]).length > 0).map(item => {
      const options = configOptions([item]);
      const key = item.key || options[0].key!;
      const selected = options.find(option => option.check);

      return {
        name: item.name || key,
        config_key: key,
        configured_value: configured[key] === undefined ? null : String(configured[key]),
        current_value: selected ? String(selected.data) : null,
        options: options.map(option => ({
          name: option.name || String(option.data),
          value: String(option.data),
          selected: option.check === true,
          available: item.disabled !== true && option.disabled !== true && !option.extra?.selectAction,
          ...(option.disabled && typeof option.tooltip === 'string' ? { unavailable_reason: option.tooltip } : {}),
          ...(option.extra?.selectAction ? { select_action: option.extra.selectAction } : {}),
        })),
      };
    }),
  };
}

export async function setBoardConfig(
  projectService: ProjectService,
  builderService: BuilderService,
  electronService: ElectronService,
  input: Record<string, unknown>,
  preprocess?: (project: string) => Promise<unknown>,
  saveRequest?: ProjectSaveRequest,
): Promise<Record<string, unknown>> {
  const project = projectService.currentProjectPath;
  const board = projectService.currentBoardConfig;
  const configKey = input['config_key'];
  const configValue = input['config_value'];
  const base = { operation: 'set_board_config', project, config_key: configKey };

  if (!project || !projectService.currentBoardConfig) {
    return { ...base, ok: false, reason: 'board_not_ready', message: '请先打开项目并等待开发板加载完成。' };
  }
  if (typeof configKey !== 'string' || !configKey || typeof configValue !== 'string') {
    return { ...base, ok: false, reason: 'invalid_board_config_input', message: 'config_key 和 config_value 必须是 get_board_config 返回的字符串。' };
  }

  const boardState = await getBoardConfig(projectService, 'pins');
  if (!boardState['ok']) return { ...boardState, ...base };

  const menu = await projectService.getBoardConfigMenu({ persistDefaults: false });
  const selection = configOptions(menu).find(item => item.key === configKey && String(item.data) === configValue);
  if (!selection) {
    return { ...base, ok: false, reason: 'invalid_board_config_option', message: '当前开发板不支持此配置键值，请重新调用 get_board_config。' };
  }
  const parent = menu.find(item => item.children?.includes(selection));
  if (parent?.disabled || selection.disabled || selection.extra?.selectAction) {
    return {
      ...base,
      ok: false,
      reason: 'board_config_action_unavailable',
      message: selection.extra?.selectAction
        ? `此选项还要求执行 ${selection.extra.selectAction}，配置工具不会隐式执行设备操作。`
        : (typeof selection.tooltip === 'string' ? selection.tooltip : '当前配置选项已禁用。'),
    };
  }

  const packageJson = await projectService.getPackageJson();
  const boards = await declaredBoardPackages(projectService, packageJson);
  if (projectService.currentProjectPath !== project || projectService.currentBoardConfig !== board || !packageJson
    || boards.length !== 1 || boards[0] !== boardState['boardPackage']) {
    return { ...base, ok: false, reason: 'project_changed', message: '当前项目已改变，请重新查询板卡配置。' };
  }
  const oldValue = packageJson.projectConfig?.[configKey];
  const changed = oldValue !== selection.data;
  const result = { ...base, old_value: oldValue ?? null, new_value: selection.data, changed };
  let persisted = false;
  let publication: Record<string, unknown> | undefined;

  try {
    const nativeSelection = !projectService.isAilyCodeProject(project) && typeof projectService.applyBoardConfiguration === 'function';
    if (nativeSelection) publication = await projectService.applyBoardConfiguration(selection, saveRequest);
    else {
      packageJson.projectConfig = { ...packageJson.projectConfig, [configKey]: selection.data };
      await projectService.setPackageJson(packageJson);
    }
    persisted = true;

    // A retry must also finish synchronization after a previous partial failure.
    if (!nativeSelection && selection.extra?.refreshRuntimeBoardConfig) {
      await projectService.refreshRuntimeBoardConfig();
    }
    if (!nativeSelection && selection.extra?.syncPinConfig) {
      await projectService.syncBoardPinConfig(selection);
    }

    const saved = await projectService.getPackageJson();
    if (projectService.currentProjectPath !== project || saved?.projectConfig?.[configKey] !== selection.data) {
      throw new Error('配置回读与目标值不一致，请重新读取当前项目配置。');
    }

    const customPartition: Record<string, unknown> = {};
    if (configKey === 'PartitionScheme' && selection.data === 'custom') {
      const sourceDirectory = projectService.isAilyCodeProject(project)
        ? window['path'].dirname(electronService.pathJoin(project, saved.arduinoSketch === true ? '.' : 'sketch', saved.entry || 'src/main.cpp'))
        : electronService.pathJoin(project, 'src');
      const requiredFilePath = electronService.pathJoin(sourceDirectory, 'partitions.csv');
      const legacyFilePath = electronService.pathJoin(project, 'partitions.csv');
      customPartition['required_file_path'] = requiredFilePath;
      customPartition['compatible_legacy_file_path'] = legacyFilePath;
      customPartition['requires_file'] = !electronService.exists(requiredFilePath) && !electronService.exists(legacyFilePath);
    }

    const requiresFile = customPartition['requires_file'] === true;
    if (!requiresFile) {
      if (preprocess) await preprocess(project);
      else builderService.triggerPreprocess('config-changed');
    }

    return {
      ...publication,
      ...result,
      ...customPartition,
      ok: true,
      persisted: true,
      preprocess_requested: !requiresFile,
      message: requiresFile
        ? '配置已保存，项目尚无自定义分区 CSV；编译前客户端会从主板默认文件或匹配模板补齐，无模板时按已确认的 Flash 容量生成。AI 调整请使用分区管理器的 partition_snapshot / partition_load 读取主板模板或缺省草稿，按实际 Flash、OTA 和存储需求配置并通过 partition_save 保存到 required_file_path，再调用 project_build；AI 调用默认在 Dock 展示。'
        : '配置已保存并请求预处理；这不代表编译完成，请调用 project_build 验证。',
    };
  } catch (error) {
    const facts = error as { code?: unknown; partial?: unknown; saveReceipt?: Partial<ProjectSaveReceipt> };
    const receipt = facts?.saveReceipt;
    const saveReceipt: ProjectSaveReceipt | undefined = receipt?.version === 1 && receipt.project === project
      && receipt.operation === 'project_save' && typeof receipt.requestId === 'string'
      && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(receipt.requestId)
      && ['queued', 'running', 'completed', 'unknown'].includes(receipt.state || '')
      ? { version: 1, requestId: receipt.requestId, project, operation: 'project_save', state: receipt.state! }
      : undefined;
    return {
      ...result,
      ok: false,
      persisted,
      ...(typeof facts?.code === 'string' ? { code: facts.code } : {}),
      ...(typeof facts?.partial === 'boolean' ? { partial: facts.partial } : {}),
      ...(saveReceipt ? { saveReceipt } : {}),
      reason: persisted ? 'board_config_sync_failed' : 'board_config_save_failed',
      message: `${persisted ? '配置已保存，但同步或验证失败' : '配置保存失败'}：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
