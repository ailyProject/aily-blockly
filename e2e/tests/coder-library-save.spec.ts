import { cp, mkdir, mkdtemp, readFile, writeFile, realpath, rm } from 'node:fs/promises';
import { execFile, execFileSync } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import os from 'node:os';
import type { TestInfo } from '@playwright/test';
import path from 'node:path';
import { expect, getMainWindow, launchAilyElectron, test, ROOT } from '../fixtures/electron-app';

const platform = process.env['AILY_E2E_PLATFORM_SEED'];
const agent = process.env['AILY_E2E_AGENT_ROOT'];
const { runDependencyWorker } = require('../../electron/library-dependencies');
const name = (id: string) => `@aily-project-coder/lib-save-${id}`;

async function createLibraryProject(info: TestInfo) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'aily-coder-save-')));
  const project = path.join(root, 'project');
  const write = async (file: string, text: string) => { await mkdir(path.dirname(file), {recursive:true}); await writeFile(file,text); };
  const packages = new Map<string, any>();
  const tar = require(path.join(ROOT, 'child/node/lib/node_modules/npm/node_modules/tar'));
  for (const id of ['a','b','c','broken']) {
    const directory = path.join(root, 'registry', id);
    const manifest = {name:name(id),version:'1.0.0'};
    await write(path.join(directory,'package/package.json'),JSON.stringify(manifest));
    await write(path.join(directory,'package/src/library.properties'),`name=Save ${id}\nversion=1.0.0\narchitectures=*\n`);
    await write(path.join(directory,'package/src/src',`Save${id}.h`),'#pragma once\n');
    if (id !== 'a') {
      execFileSync(path.join(ROOT,'child/7zz'),['a','src.7z','src'],{cwd:path.join(directory,'package'),stdio:'ignore'});
      await rm(path.join(directory,'package/src'),{recursive:true});
    }
    if (id === 'broken') await write(path.join(directory,'package/src.7z'),'invalid archive');
    await tar.c({gzip:true,file:path.join(directory,'package.tgz'),cwd:directory},['package']);
    const body=await readFile(path.join(directory,'package.tgz'));
    packages.set(name(id),{manifest,body,integrity:`sha512-${createHash('sha512').update(body).digest('base64')}`});
  }
  const server=createServer((req,res)=>{
    const key=decodeURIComponent(req.url!.split('/-/')[0].slice(1)),pkg=packages.get(key);
    if(!pkg){res.writeHead(404);res.end();return;}
    if(req.url!.includes('/-/')){res.end(pkg.body);return;}
    const version={...pkg.manifest,dist:{tarball:`${registry}/${key}/-/package.tgz`,integrity:pkg.integrity}};
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify({name:key,'dist-tags':{latest:'1.0.0'},versions:{'1.0.0':version}}));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const registry = `http://127.0.0.1:${(server.address() as any).port}`;
  let launch: Awaited<ReturnType<typeof launchAilyElectron>> | undefined;
  const close = async () => {
    try {
      await launch?.close();
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  };

  try {
    const board='@aily-project/board-arduino_uno';
    await cp(path.join(platform!,'node_modules',board),path.join(project,'local-board'),{recursive:true,mode:constants.COPYFILE_FICLONE});
    await write(path.join(project,'package.json'),JSON.stringify({name:'coder-save-acceptance',version:'1.0.0',type:'coder',framework:'arduino',entry:'src/main.cpp',dependencies:{[board]:'file:local-board',[name('a')]:'1.0.0'}},null,2));
    await write(path.join(project,'sketch/src/main.cpp'),'#include <Arduino.h>\nvoid setup() {}\nvoid loop() {}\n');
    const largeSource = process.env['AILY_E2E_CODER_LARGE_SOURCE'];
    if (largeSource) await cp(largeSource,path.join(project,'sketch/src/workload'),{recursive:true,mode:constants.COPYFILE_FICLONE});
    await runDependencyWorker(project,{save:true,options:{'@aily-project-coder:registry':registry}});
    await runDependencyWorker(project,{options:{'@aily-project-coder:registry':registry}});
    const activeLaunch = launch = await launchAilyElectron({environment:{AILY_BUILD_PRODUCT:'coder',AILY_E2E_CODER_STORE_SEED:path.join(platform!,'npm-global/app/store/subapp-aily-coder-editor'),AILY_E2E_TOOLCHAIN_SEED:process.env['AILY_E2E_TOOLCHAIN_SEED']||platform!},config:{lang:'zh_CN',blocklyOnboardingCompleted:true,devmode:{enabled:true,autoSave:false},regions:{cn:{npm_registry_coder:registry}}}});
    const catalog={libraries:['a','b','c','broken'].map(id=>({name:name(id),nickname:`Save ${id}`,version:'1.0.0',architectures:['*'],description:'Save regression fixture'}))};
    const index='https://blockly.yiyu.pro/libraries-coder-index.json';
    await write(path.join(activeLaunch.userDataDir,'cache/coder-package-libraries',`${createHash('sha256').update(index).digest('hex')}.json`),JSON.stringify(catalog));
    const win=await getMainWindow(activeLaunch.app);
    // Startup normalizes official regional URLs. Configure the disposable
    // profile afterwards so npm uses the real local test registry.
    const config=JSON.parse(await readFile(path.join(activeLaunch.userDataDir,'config.json'),'utf8'));
    config.regions.cn.npm_registry_coder=registry;
    await writeFile(path.join(activeLaunch.userDataDir,'config.json'),JSON.stringify(config));
    await win.evaluate(registry=>{(window as any).ng.getComponent(document.querySelector('app-header')).configService.data.regions.cn.npm_registry_coder=registry;},registry);
    await win.addLocatorHandler(win.locator('app-login .login-close'), async button=>button.click());
    const ready=()=>expect(win.locator('iframe.coder-embed-frame.is-ready')).toHaveCount(1,{timeout:90_000});
    const dirty=(value:boolean)=>expect(win.locator('app-header .project-box')).toHaveAttribute('data-unsaved',String(value));
    const manifest=()=>readFile(path.join(project,'package.json'),'utf8');
    const installed=()=>['a','b','c'].filter(id=>existsSync(path.join(project,'node_modules',name(id),'package.json')));
    const sourceReady=(id:string)=>expect(existsSync(path.join(project,'node_modules',name(id),'src/src',`Save${id}.h`))).toBe(true);
    const status=()=>win.evaluate(project=>(window as any).libraryDependencies.status(project),project);
    const frame=()=>win.frames().find(frame=>frame.url().includes('nativeFsBridge=true'))!;
    const api=async (action:string,id:string)=>frame().evaluate(async ({action,id,project})=>{
      const response=await fetch(`/api/component-libraries/${action}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({workspaceRoot:project,source:'registry',libraryId:`coder:@aily-project-coder/lib-save-${id}`,version:'1.0.0',query:'Save'})});
      return response.json();
    },{action,id,project});
    const snapshots:any[]=[];
    const changeFromUI=async(id:string,action:'install'|'remove')=>{
      let panel;
      for(const f of win.frames()) if(await f.locator('#arduino-tab').count()){panel=f;break;}
      if(!panel){
        await frame().getByRole('button',{name:'展开或收起库列表',exact:true}).click();
        await expect.poll(async()=>{
          for(const f of win.frames()) if(await f.locator('#arduino-tab').count()){panel=f;return true;}
          return false;
        }).toBe(true);
      }
      await panel!.locator('#arduino-tab').click();
      const card=panel!.locator('.card').filter({has:panel!.locator('.title',{hasText:new RegExp(`^Save ${id}$`)})});
      await card.getByRole('button',{name:action==='install'?'安装':'卸载',exact:true}).click();
      // The package directory can change before npm finishes updating the
      // manifest. The opposite action appears once Coder refreshes the card.
      await expect(card.getByRole('button', {name:action==='install'?'卸载':'安装',exact:true})).toBeEnabled({timeout:30_000});
      expect(installed().includes(id)).toBe(action==='install');
      expect((await status()).busy).toBe(false);
      await dirty(false);
    };
    const record = async (step: string) => {
      const disk = JSON.parse(await manifest());
      const lock = JSON.parse(await readFile(path.join(project, 'package-lock.json'), 'utf8'));
      expect(lock.packages[''].dependencies).toEqual(disk.dependencies);
      snapshots.push({ step, installed: installed(), disk, status: await status(), title: await win.locator('app-header .project-box').innerText() });
      await writeFile(info.outputPath('measurement.json'), JSON.stringify({ root, project, largeSource, snapshots }, null, 2));
    };
    await win.evaluate(project=>(window as any).ng.getComponent(document.querySelector('app-header')).projectService.projectOpen(project),project);
    await ready(); await dirty(false);
    await writeFile(info.outputPath('initial-dom.txt'),await frame().locator('body').innerText());
    const editor = () => frame().locator('.monaco-editor').first();
    return { project, largeSource, win, ready, dirty, manifest, installed, sourceReady, status, frame, api,
      changeFromUI, record, editor, hostPid: activeLaunch.app.process().pid!, close };
  } catch (error) {
    await close();
    throw error;
  }
}

const coderTest = test.extend<{
  libraryProject: Awaited<ReturnType<typeof createLibraryProject>>;
}>({
  libraryProject: async ({}, use, info) => {
    test.skip(!platform, 'Supply an installed platform seed.');
    const workspace = await createLibraryProject(info);
    try {
      await use(workspace);
    } finally {
      try {
        if (info.status !== info.expectedStatus) {
          await workspace.win.screenshot({ path: info.outputPath('coder-library-failure.png'), timeout: 3000 }).catch(() => {});
        }
      } finally {
        await workspace.close();
      }
    }
  },
});

coderTest('Coder libraries save automatically and retain their baseline across code undo, discard and reopen', async ({ libraryProject }, info) => {
  const { project, largeSource, win, ready, dirty, manifest, installed, sourceReady, status, frame, api,
    changeFromUI, record, editor } = libraryProject;
  for(const [action,id] of [['remove','a'],['install','b'],['install','c']]){
    await changeFromUI(id,action as 'install'|'remove');
    const disk=JSON.parse(await manifest());
    expect(!!disk.dependencies[name(id)]).toBe(action==='install');
    expect(JSON.parse(await readFile(path.join(project,'package-lock.json'),'utf8')).packages[''].dependencies).toEqual(disk.dependencies);
    await record(`${action}-${id}`);
  }
  expect(installed()).toEqual(['b','c']);
  sourceReady('b'); sourceReady('c');
  const accepted = await manifest();
  expect(await api('install','broken')).toMatchObject({ok:false});
  expect(existsSync(path.join(project,'node_modules',name('broken')))).toBe(false);
  expect(await manifest()).toBe(accepted); expect(installed()).toEqual(['b','c']);
  sourceReady('b'); sourceReady('c'); await dirty(false); await record('failed-install-rollback');
  expect((await status()).dirty).toBe(false);
  expect((await api('search','')).libraries.filter((item:any)=>item.installed).map((item:any)=>item.packageName).sort()).toEqual([name('b'),name('c')]);
  await win.locator('app-footer .footer-box').click({position:{x:600,y:10}});
  await win.keyboard.press(process.platform==='darwin'?'Meta+s':'Control+s');
  await dirty(false); expect((await status()).dirty).toBe(false);
  expect(Object.keys(JSON.parse(await manifest()).dependencies).filter(key=>key.startsWith('@aily-project-coder/')).sort()).toEqual([name('b'),name('c')]);
  await record('auto-saved');
  expect(await api('remove','b')).toMatchObject({ok:true});await dirty(false);expect(JSON.parse(await manifest()).dependencies[name('b')]).toBeUndefined();
  await win.reload();await ready();await dirty(false);expect(installed()).toEqual(['c']);expect(JSON.parse(await manifest()).dependencies[name('b')]).toBeUndefined();await record('auto-uninstall-refresh');
  expect(await api('install','b')).toMatchObject({ok:true}); sourceReady('b');
  expect(await api('remove','c')).toMatchObject({ok:true});expect(await api('install','a')).toMatchObject({ok:true});await dirty(false);
  const codeBeforeDiscard=await readFile(path.join(project,'sketch/src/main.cpp'),'utf8');
  await editor().click({position:{x:420,y:65}});await win.keyboard.insertText('// unsaved edit\n');await dirty(true);
  expect(await readFile(path.join(project,'sketch/src/main.cpp'),'utf8')).toBe(codeBeforeDiscard);
  await win.evaluate(()=>{const w=window as any;w.discardDecision=w.ng.getComponent(document.querySelector('app-header')).checkUnsavedChanges('close');});
  await expect(win.locator('app-unsave-dialog')).toBeVisible();
  await win.locator('app-unsave-dialog').getByRole('button',{name:'跳过保存',exact:true}).click();
  expect(await win.evaluate(()=>(window as any).discardDecision)).toBe(true);
  await win.evaluate(async project => { const service=(window as any).ng.getComponent(document.querySelector('app-header')).projectService; await service.close(); await service.projectOpen(project); }, project);
  await ready();
  await dirty(false);expect(installed()).toEqual(['a','b']);await record('discard-code-retains-library-changes');
  expect(await readFile(path.join(project,'sketch/src/main.cpp'),'utf8')).toBe(codeBeforeDiscard);
  expect(await api('remove','a')).toMatchObject({ok:true});expect(await api('install','c')).toMatchObject({ok:true});sourceReady('c');
  // Real Monaco edits and iframe Save keep their independent baseline.
  await editor().click({position:{x:420,y:65}});await win.keyboard.press('Control+Home');
  const editorBefore=await editor().locator('.view-lines').innerText();
  await win.keyboard.insertText('x');await dirty(true);
  await win.keyboard.press(process.platform==='darwin'?'Meta+z':'Control+z');
  await expect(editor().locator('.view-lines')).toHaveText(editorBefore,{useInnerText:true});
  await dirty(false);
  expect(await api('remove','c')).toMatchObject({ok:true});await dirty(false);
  await editor().click({position:{x:420,y:65}});await win.keyboard.press(process.platform==='darwin'?'Meta+s':'Control+s');
  await dirty(false);expect(JSON.parse(await manifest()).dependencies[name('c')]).toBeUndefined();await record('iframe-save-removal');
  expect(await api('install','c')).toMatchObject({ok:true});await dirty(false);
  await editor().click({position:{x:420,y:65}});await win.keyboard.press(process.platform==='darwin'?'Meta+s':'Control+s');await dirty(false);
  await record('iframe-save-after-reinstall');
  if (largeSource) {
    await editor().click({position:{x:420,y:65}});
    await win.keyboard.press(process.platform==='darwin'?'Meta+p':'Control+p');
    await frame().locator('.quick-input-widget input').fill('sketch/src/workload/Arduino_GFX.cpp');
    await win.keyboard.press('Enter');
    await expect(frame().getByRole('tab',{name:/Arduino_GFX.cpp/})).toBeVisible();
    await editor().click({position:{x:420,y:65}});await win.keyboard.insertText('x');await dirty(true);
    await win.keyboard.press(process.platform==='darwin'?'Meta+z':'Control+z');await dirty(false);
  }
  // Measure the real title check and count disk-based mode lookups while a
  // complete, unmodified large source tree is loaded in the Coder workspace.
  const performanceEvidence=await win.evaluate(async()=>{
    const header=(window as any).ng.getComponent(document.querySelector('app-header'));
    const service=header.projectService,original=service.getProjectMode;let diskModeReads=0;
    service.getProjectMode=function(...args:any[]){diskModeReads++;return original.apply(this,args);};
    const samples=[];for(let i=0;i<30;i++){const start=performance.now();await header.refreshProjectUnsavedState();samples.push(performance.now()-start);}
    service.getProjectMode=original;samples.sort((a,b)=>a-b);return {checks:samples.length,medianMs:samples[15],maxMs:samples.at(-1),diskModeReads};
  });
  expect(performanceEvidence.diskModeReads).toBe(0);
  await info.attach('title-refresh-performance', {
    body: JSON.stringify(performanceEvidence, null, 2),
    contentType: 'application/json',
  });
  await win.screenshot({path:info.outputPath('coder-library-persisted.png')});
});

function runHistory<T>(project: string, hostPid: number, operation: string, input: object): Promise<T> {
  // The Agent ESM loader runs in native Node, outside Playwright's worker.
  const fixture = path.join(ROOT, 'e2e/fixtures/coder-library-history.mjs');
  const args = [fixture, agent!, project, operation, JSON.stringify(input)];
  const env = { ...process.env, AILY_LIBRARY_HOST_PID: String(hostPid) };
  return new Promise<T>((resolve, reject) => {
    execFile(process.execPath, args, { env, timeout: 45_000, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`Coder history ${operation} failed. ${stderr.trim() || error.message}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout.trim().split('\n').at(-1) || ''));
      } catch (error) {
        reject(new Error(`Coder history ${operation} returned an invalid result.`, { cause: error }));
      }
    });
  });
}

interface CoderCheckpoint {
  historySessionId: string;
  turnIndex: number;
  turnCommitIds: string[][];
  changedPaths: string[];
}

coderTest.describe('Coder libraries in Chat history', () => {
  coderTest.skip(!agent, 'Supply an Agent source root with its compiled runtime and history worker.');

  coderTest('Chat undo and redo restore saved libraries and source while preserving a Monaco draft', async ({ libraryProject }, info) => {
    const { project, hostPid, win, ready, dirty, manifest, installed, sourceReady, status, record, editor,
      changeFromUI } = libraryProject;
    const relativeSource = 'sketch/src/main.cpp';
    const source = path.join(project, relativeSource);
    const lockfile = () => readFile(path.join(project, 'package-lock.json'), 'utf8');
    await changeFromUI('a', 'remove');
    await changeFromUI('b', 'install');
    await changeFromUI('c', 'install');
    expect(installed()).toEqual(['b', 'c']);
    sourceReady('b');
    sourceReady('c');
    const beforeChat = await manifest();
    const beforeLock = await lockfile();
    const beforeCode = await readFile(source, 'utf8');

    const chatCode = beforeCode + '\n// Chat version\n';
    const checkpoint = await runHistory<CoderCheckpoint>(project, hostPid, 'publish', {
      libraryRef: `coder:${name('a')}`, source: relativeSource, code: chatCode,
    });
    expect(checkpoint.turnCommitIds.flat()).not.toHaveLength(0);
    expect(checkpoint.changedPaths).toEqual(expect.arrayContaining(['package.json', 'package-lock.json', relativeSource]));
    await writeFile(info.outputPath('history-checkpoint.json'), JSON.stringify(checkpoint, null, 2));
    await ready();
    await dirty(false);
    const chatManifest = await manifest();
    const chatLock = await lockfile();
    expect(installed()).toEqual(['a', 'b', 'c']);
    expect(await readFile(source, 'utf8')).toBe(chatCode);
    await record('chat-published');

    const measureNavigation = async (step: string, result?: unknown) => {
      const lock = JSON.parse(await lockfile());
      const title = win.locator('app-header .project-box');
      const snapshot = {
        result, installed: installed(), manifest: JSON.parse(await manifest()), lock,
        diskSource: await readFile(source, 'utf8'),
        visibleSource: await editor().locator('.view-lines').innerText(),
        dirty: await title.getAttribute('data-unsaved'), status: await status(),
      };
      await writeFile(info.outputPath(`${step}.json`), JSON.stringify(snapshot, null, 2));
      await win.screenshot({ path: info.outputPath(`${step}.png`) });
      return snapshot;
    };

    await editor().click({ position: { x: 420, y: 65 } });
    await win.keyboard.insertText('// must not overwrite Chat restore\n');
    await dirty(true);
    const draft = await measureNavigation('before-chat-revert');
    expect(draft.visibleSource).toMatch(/\/\/\s+must\s+not\s+overwrite\s+Chat\s+restore/);
    const reverted = await runHistory(project, hostPid, 'revert', checkpoint);
    await ready();
    const afterRevert = await measureNavigation('after-chat-revert', reverted);
    expect(afterRevert).toMatchObject({
      result: { ok: true, nativeHistory: { completed: true } }, installed: ['b', 'c'],
      diskSource: beforeCode, visibleSource: draft.visibleSource, dirty: 'true',
      status: { dirty: false, busy: false },
    });
    expect(afterRevert.manifest).toEqual(JSON.parse(beforeChat));
    expect(afterRevert.lock).toEqual(JSON.parse(beforeLock));
    await record('chat-revert');

    const reapplied = await runHistory(project, hostPid, 'reapply', checkpoint);
    await ready();
    const afterReapply = await measureNavigation('after-chat-reapply', reapplied);
    expect(afterReapply).toMatchObject({
      result: { ok: true, nativeHistory: { completed: true } }, installed: ['a', 'b', 'c'],
      diskSource: chatCode, visibleSource: draft.visibleSource, dirty: 'true',
      status: { dirty: false, busy: false },
    });
    expect(afterReapply.manifest).toEqual(JSON.parse(chatManifest));
    expect(afterReapply.lock).toEqual(JSON.parse(chatLock));
    await record('chat-reapply');
  });
});
