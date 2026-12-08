import { test, expect, getMainWindow, openBlocklyProject, readAilyHostOperation } from '../fixtures/electron-app';
import { createHash } from 'node:crypto';
import { readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { ResolvedBuildExecution } from '../../src/app/services/domains/build/build-input';
import type { ProjectBuildLogReference } from '../../src/app/services/domains/build/project-build-log';

/**
 * Phase 6 —— 编译（compile）。
 *
 * 编译依赖完整工具链：已安装的编译器/SDK（AILY_COMPILERS_PATH 等）、项目的
 * board.json，以及全局安装的 aily-builder 命令。这些前置在干净环境中通常不具备，且首次
 * 编译耗时较长，因此本套件需要显式开启：
 *
 *   $env:AILY_E2E_PROJECT = 'D:\\path\\to\\blockly-project'   # 一个可编译的项目
 *   $env:AILY_E2E_COMPILE = '1'                               # 显式开启编译用例
 *   npm --prefix e2e run test -- compile.spec.ts
 *
 * 缺少上述任一环境变量时整套用例自动跳过。
 */
const PROJECT_PATH = process.env['AILY_E2E_PROJECT'];
const COMPILE_ENABLED = process.env['AILY_E2E_COMPILE'] === '1';

interface CompileExecution {
  version: number;
  operation: string;
  executionId: string;
  buildRequestId: string;
  status: string;
  current: boolean;
  inputDigest: string;
  result?: ResolvedBuildExecution;
  buildLog?: ProjectBuildLogReference;
}

async function requestLogs(directory: string): Promise<string[]> {
  const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  return files.filter(name => /^[a-f\d]{64}\.log$/.test(name));
}

test.describe('编译', () => {
  test.skip(!PROJECT_PATH || !COMPILE_ENABLED, '未开启编译用例（需 AILY_E2E_PROJECT + AILY_E2E_COMPILE=1）。');

  // 编译可能较慢，单独放宽超时。
  test('点击编译应进入编译流程并最终完成', async ({ electronApp }, testInfo) => {
    test.setTimeout(300_000);
    const project = await realpath(PROJECT_PATH!);
    const win = await getMainWindow(electronApp);
    await win.addLocatorHandler(win.locator('.login-modal-wrap app-login .login-close'), async button => { await button.click(); });
    const messages: string[] = [];
    win.on('console', message => messages.push(message.text()));
    await openBlocklyProject(win, project);

    // 等待编辑器与头部编译按钮就绪（编译按钮仅在编辑器路由下显示）。
    const compileBtn = win.locator('app-header app-act-btn[data-action="compile"]');
    await expect(compileBtn).toBeVisible({ timeout: 30_000 });
    // Opening a project no longer starts background preprocessing. Wait for the
    // host's actual project/library readiness before exercising the compile UI.
    await expect.poll(async () => {
      return (await readAilyHostOperation(electronApp, 'project_load_status', project))['ready'];
    }, {timeout: 120_000}).toBe(true);
    const runtime = win.frameLocator('iframe[data-blockly-generator-runtime]');
    await expect.poll(() => runtime.locator('body').evaluate((_, target) => {
      const service = (window as unknown as { projectService?: {
        isProjectDependencyPreparationInProgress: (project: string) => boolean;
      } }).projectService;
      return service?.isProjectDependencyPreparationInProgress(target);
    }, project), { timeout: 90_000 }).toBe(false);

    const logDirectory = path.join(project, '.log', 'compile', 'requests');
    const priorLogs = new Set(await requestLogs(logDirectory));
    const newLogs = async () => (await requestLogs(logDirectory)).filter(file => !priorLogs.has(file));
    await compileBtn.click();

    // A newly opened request log identifies the actual UI submission. Bind the
    // completion and firmware to that request, even if old build logs remain.
    await expect.poll(newLogs, { timeout: 45_000, message: '编译按钮应创建一条新请求日志' }).toHaveLength(1);
    const [filename] = await newLogs();
    const logFile = path.join(logDirectory, filename);
    const [, requestId, loggedProject] = /^Build request: ([^\r\n]+)\nProject: ([^\r\n]+)\n\n/.exec(await readFile(logFile, 'utf8')) ?? [];
    expect(requestId).toBeTruthy();
    expect(await realpath(loggedProject)).toBe(project);
    expect(filename).toBe(`${createHash('sha256').update(requestId).digest('hex')}.log`);

    const inspect = () => win.evaluate(({ target, id }) => {
      const builder = (window as unknown as { builder: {
        inspectBuildExecution: (project: string, requestId: string) => CompileExecution | null;
      } }).builder;
      return builder.inspectBuildExecution(target, id);
    }, { target: project, id: requestId });
    await expect.poll(async () => {
      const execution = await inspect();
      if (!execution) return false;
      if (execution.status === 'completed') return execution.buildLog?.complete === true;
      return ['failed', 'cancelled', 'interrupted', 'not-started'].includes(execution.status);
    }, { timeout: 240_000, message: '本次编译应生成终态回执和完整请求日志' }).toBe(true);
    const execution = await inspect();
    expect(execution).toMatchObject({ version: 1, operation: 'compile', buildRequestId: requestId, status: 'completed', current: true,
      buildLog: { requestId, project, path: logFile, complete: true }, result: { buildRequestId: requestId, logicalProjectPath: project } });
    const result = execution!.result!;
    expect(result.inputDigest).toBe(execution!.inputDigest);
    const log = await readFile(logFile, 'utf8');
    expect(log).toMatch(/^Build finished: done\b/m);
    expect(await newLogs()).toEqual([filename]);

    const firmwareReceipt = JSON.parse(await readFile(path.join(result.buildPath, 'aily-upload-state.json'), 'utf8')) as {
      schemaVersion: number; executionId?: string; uploadFiles: string[];
    };
    expect(firmwareReceipt.schemaVersion).toBe(2);
    if (result.layout === 'shared') expect(firmwareReceipt.executionId).toBe(execution!.executionId);
    expect(firmwareReceipt.uploadFiles.length).toBeGreaterThan(0);
    const firmware = await Promise.all(firmwareReceipt.uploadFiles.map(async name => {
      const file = await realpath(path.join(result.buildPath, name));
      const relative = path.relative(result.buildPath, file);
      expect(relative).not.toMatch(/^\.\.(?:[/\\]|$)/);
      expect(path.isAbsolute(relative)).toBe(false);
      const bytes = await readFile(file);
      expect(bytes.length).toBeGreaterThan(0);
      return { name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    }));
    await testInfo.attach('build-metadata', {body: JSON.stringify({ execution, firmware }, null, 2), contentType: 'application/json'});
    await testInfo.attach('compile-request-log', {path: logFile, contentType: 'text/plain'});

    // 日志面板应有编译输出。
    if (!(await win.locator('app-log').isVisible())) {
      await win.locator('app-footer .btn').filter({has: win.locator('i.fa-square-list')}).click();
    }
    await expect(win.locator('app-log .log-box .item').first()).toBeVisible();
    await expect.poll(() => messages.some(message => /编译命令执行完成/.test(message))).toBe(true);
    await win.screenshot({path: testInfo.outputPath('compile-success.png')});
  });
});
