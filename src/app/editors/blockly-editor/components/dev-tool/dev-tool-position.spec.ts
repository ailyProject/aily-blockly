import { ElementRef } from '@angular/core';
import { fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import { BehaviorSubject, Subject } from 'rxjs';
import { DevToolComponent } from './dev-tool.component';

describe('DevToolComponent position persistence', () => {
  const harnesses: Array<{ component: DevToolComponent; container: HTMLElement }> = [];
  const sceneMissing = { kind: 'aily-simulator-host-project-scene-missing' };
  const emptyScene = {
    kind: 'aily-project-scene-network-descriptor',
    document: { components: [], wireSegments: [], junctions: [], danglingTerminals: [] },
  };

  function createHarness(saved?: unknown, width = 800, height = 600) {
    const container = document.createElement('div');

    container.style.cssText = `position: relative; width: ${width}px; height: ${height}px;`;
    const box = document.createElement('div');
    box.style.cssText = 'position: absolute; left: 0; bottom: 0; width: 200px; height: 40px;';

    const handle = document.createElement('div');

    box.appendChild(handle);
    container.appendChild(box);
    document.body.appendChild(container);

    const config = {
      data: { devToolPosition: saved },
      save: jasmine.createSpy('save').and.resolveTo(),
    };

    const zone = { run: (fn: () => void) => fn(), runOutsideAngular: (fn: () => void) => fn() };

    const projectLifetime = new AbortController();
    const activation = {
      path: '/project', signal: projectLifetime.signal,
      requireCurrent: () => projectLifetime.signal.throwIfAborted(),
    };
    const project = {
      currentProjectPath: '', currentProjectPath$: new BehaviorSubject(''), boardChangeSubject: new Subject<void>(),
      getProjectMode: jasmine.createSpy('getProjectMode').and.returnValue('blockly'),
      isAilyCodeProject: jasmine.createSpy('isAilyCodeProject').and.returnValue(false),
      captureCurrentProjectActivation: jasmine.createSpy('captureCurrentProjectActivation').and.returnValue(activation),
    };
    const installedChildTools = {
      launch: jasmine.createSpy('launch').and.resolveTo({ status: 'opened' }),
      hasAgentTools: jasmine.createSpy('hasAgentTools').and.returnValue(true),
    };
    const readScene = jasmine.createSpy('readScene').and.resolveTo(sceneMissing);
    const scope = {
      projectIdentity: 'project-1', sceneId: 'main', callbacks: { readScene },
      close: jasmine.createSpy('close').and.resolveTo(),
    };
    const simulatorProjects = { openCurrentProjectScope: jasmine.createSpy('openCurrentProjectScope').and.resolveTo(scope) };
    const diagramGenerationState = new BehaviorSubject<{ architecture: object | null }>({ architecture: null });
    const demandSession = {
      diagramGenerationState$: diagramGenerationState.asObservable(),
      isDiagramGenerating: jasmine.createSpy('isDiagramGenerating').and.returnValue(false),
      generateProjectScene: jasmine.createSpy('generateProjectScene').and.resolveTo({ accepted: true, state: 'settled' }),
    };
    const message = { error: jasmine.createSpy('error'), warning: jasmine.createSpy('warning') };
    const auth = { isLoggedIn: true, requestLogin: jasmine.createSpy('requestLogin') };
    const translate = { instant: (key: string) => key };

    const component = new DevToolComponent(
      project as any, null!, message as any, config as any, null!, null!, null!, null!,
      null!, translate as any, auth as any, null!, zone as any, installedChildTools as any,
      demandSession as any, simulatorProjects as any,
    );

    Object.assign(component, { devtoolBox: new ElementRef(box), dragHandle: new ElementRef(handle) });
    // Exercise the native listeners even when synthetic events cannot capture a pointer.
    spyOn(handle, 'setPointerCapture').and.throwError('Synthetic pointer');

    const harness = { component, container, box, handle, config, project, projectLifetime, installedChildTools,
      readScene, scope, simulatorProjects, demandSession, auth, message, diagramGenerationState };

    harnesses.push(harness);
    component.ngOnInit();
    component.ngAfterViewInit();
    tick(20);

    return harness;
  }

  function pointer(target: EventTarget, type: string, x: number, y: number) {
    target.dispatchEvent(new PointerEvent(type, {
      pointerId: 1, button: 0, clientX: x, clientY: y, bubbles: true,
    }));
  }

  function resize(harness: ReturnType<typeof createHarness>, width: number, height: number) {
    harness.container.style.width = `${width}px`;
    harness.container.style.height = `${height}px`;
    (harness.component as any).onContainerResize();

    tick(20);
  }

  afterEach(() => {
    for (const harness of harnesses.splice(0)) {
      harness.component.ngOnDestroy();
      harness.container.remove();
    }
  });

  it('observes the injected diagram-generation port and unsubscribes it on destruction', fakeAsync(() => {
    const harness = createHarness();

    expect(harness.component.isArchitectureGenerating).toBeFalse();
    harness.diagramGenerationState.next({ architecture: {} });
    expect(harness.component.isArchitectureGenerating).toBeTrue();
    harness.component.ngOnDestroy();
    expect(harness.diagramGenerationState.observers.length).toBe(0);
    harness.diagramGenerationState.next({ architecture: null });
    expect(harness.component.isArchitectureGenerating).toBeTrue();
    expect(harness.config.save).not.toHaveBeenCalled();
  }));

  it('opens a saved or partially laid-out circuit without generating or requiring login', fakeAsync(() => {
    const { component, project, installedChildTools, readScene, scope, projectLifetime, demandSession, auth } = createHarness();
    project.currentProjectPath = '/project';
    auth.isLoggedIn = false;
    readScene.and.resolveTo({ ...emptyScene, document: { ...emptyScene.document, components: [{}] } });

    void component.openSimulator();
    flushMicrotasks();

    expect(readScene).toHaveBeenCalledOnceWith({ projectIdentity: 'project-1', sceneId: 'main' }, projectLifetime.signal);
    expect(scope.close).toHaveBeenCalledTimes(1);
    expect(installedChildTools.launch).toHaveBeenCalledOnceWith('simulator', { mode: 'window' });
    expect(demandSession.generateProjectScene).not.toHaveBeenCalled();
    expect(auth.requestLogin).not.toHaveBeenCalled();
  }));

  it('opens Simulator before auto-generating a missing or saved empty circuit, with one request per click', fakeAsync(() => {
    for (const scene of [sceneMissing, emptyScene]) {
      const { component, project, projectLifetime, installedChildTools, readScene, demandSession } = createHarness();
      project.currentProjectPath = '/project';
      readScene.and.resolveTo(scene);
      let opened!: (result: { status: string }) => void;
      installedChildTools.launch.and.returnValue(new Promise(resolve => { opened = resolve; }));
      let generated!: () => void;
      demandSession.generateProjectScene.and.returnValue(new Promise<void>(resolve => { generated = resolve; }));

      void component.openSimulator();
      void component.openSimulator();
      flushMicrotasks();
      expect(demandSession.generateProjectScene).not.toHaveBeenCalled();
      expect(installedChildTools.launch).toHaveBeenCalledTimes(1);

      opened({ status: 'opened' });
      flushMicrotasks();
      expect(demandSession.generateProjectScene).toHaveBeenCalledOnceWith(undefined, { projectPath: '/project' }, projectLifetime.signal);
      expect(component.circuitOpening()).toBeTrue();

      generated();
      flushMicrotasks();
      expect(component.circuitOpening()).toBeFalse();
    }
  }));

  it('opens Coder directly without probing the Blockly circuit or invoking SimulatorAgent', fakeAsync(() => {
    const { component, project, installedChildTools, readScene, demandSession } = createHarness();
    project.currentProjectPath = '/project';
    project.isAilyCodeProject.and.returnValue(true);

    void component.openSimulator();
    flushMicrotasks();

    expect(readScene).not.toHaveBeenCalled();
    expect(installedChildTools.launch).toHaveBeenCalledOnceWith('simulator', { mode: 'window' });
    expect(demandSession.generateProjectScene).not.toHaveBeenCalled();
  }));

  it('surfaces a scene-read failure without treating an unreadable scene as empty', fakeAsync(() => {
    const { component, project, installedChildTools, readScene, scope, demandSession, message } = createHarness();
    project.currentProjectPath = '/project';
    readScene.and.rejectWith(new Error('Scene is unreadable'));

    void component.openSimulator();
    flushMicrotasks();

    expect(scope.close).toHaveBeenCalledTimes(1);
    expect(message.error).toHaveBeenCalledWith('Scene is unreadable');
    expect(installedChildTools.launch).not.toHaveBeenCalled();
    expect(demandSession.generateProjectScene).not.toHaveBeenCalled();
  }));

  it('does not generate if the Simulator is unavailable or the project changed while opening', fakeAsync(() => {
    const unavailable = createHarness();
    unavailable.project.currentProjectPath = '/project';
    unavailable.installedChildTools.launch.and.resolveTo({ status: 'not-installed' });

    void unavailable.component.openSimulator();
    flushMicrotasks();
    expect(unavailable.message.warning).toHaveBeenCalledTimes(1);
    expect(unavailable.demandSession.generateProjectScene).not.toHaveBeenCalled();

    const switched = createHarness();
    switched.project.currentProjectPath = '/project';
    switched.installedChildTools.launch.and.callFake(async () => {
      switched.projectLifetime.abort();
      return { status: 'opened' };
    });

    void switched.component.openSimulator();
    flushMicrotasks();
    expect(switched.demandSession.generateProjectScene).not.toHaveBeenCalled();
    expect(switched.message.error).not.toHaveBeenCalled();
  }));

  it('centers without a valid preference and does not write during initialization', fakeAsync(() => {
    for (const saved of [undefined, { x: '12', y: 10 }, { x: -1, y: 5 }, { x: 10, y: NaN }]) {
      const harness = createHarness(saved);

      expect(harness.box.style.transform).toBe('translate3d(300px, -1px, 0px)');
      expect(harness.config.save).not.toHaveBeenCalled();
    }
  }));

  it('saves the final pointer position once and restores it in a recreated editor', fakeAsync(() => {
    const harness = createHarness({ x: 210, y: 83 });

    expect(harness.box.style.transform).toBe('translate3d(210px, -83px, 0px)');
    pointer(harness.handle, 'pointerdown', 220, 400);
    pointer(document, 'pointermove', 250, 385);
    tick(20);
    expect(harness.config.save).not.toHaveBeenCalled();
    // Pointerup can arrive before the final animation frame.
    pointer(document, 'pointerup', 285, 365);
    expect(harness.config.save).toHaveBeenCalledTimes(1);
    expect(harness.config.data.devToolPosition).toEqual({ x: 275, y: 118 });

    const persisted = JSON.parse(JSON.stringify(harness.config.data));

    harness.component.ngOnDestroy();

    const reloaded = createHarness(persisted.devToolPosition);

    expect(reloaded.box.style.transform).toBe('translate3d(275px, -118px, 0px)');
    expect(reloaded.config.save).not.toHaveBeenCalled();
  }));

  it('keeps the saved preference through a smaller editor, a handle click, and reopening', fakeAsync(() => {
    const harness = createHarness({ x: 550, y: 400 });

    resize(harness, 400, 200);
    expect(harness.box.style.transform).toBe('translate3d(200px, -160px, 0px)');
    pointer(harness.handle, 'pointerdown', 210, 30);
    pointer(document, 'pointerup', 210, 30);
    expect(harness.config.save).not.toHaveBeenCalled();
    resize(harness, 800, 600);
    expect(harness.box.style.transform).toBe('translate3d(550px, -400px, 0px)');
    harness.component.ngOnDestroy();

    const reloaded = createHarness(harness.config.data.devToolPosition, 400, 200);

    expect(reloaded.box.style.transform).toBe('translate3d(200px, -160px, 0px)');
    resize(reloaded, 800, 600);
    expect(reloaded.box.style.transform).toBe('translate3d(550px, -400px, 0px)');
    expect(reloaded.config.save).not.toHaveBeenCalled();
  }));

  it('stores a deliberate move at the editor edge within bounds', fakeAsync(() => {
    const harness = createHarness({ x: 550, y: 400 }, 400, 200);

    pointer(harness.handle, 'pointerdown', 210, 30);
    pointer(document, 'pointerup', -100, 500);
    expect(harness.config.data.devToolPosition).toEqual({ x: 0, y: 1 });
    expect(harness.box.style.transform).toBe('translate3d(0px, -1px, 0px)');
    expect(harness.config.save).toHaveBeenCalledTimes(1);
  }));

  it('saves an interrupted drag once when the window loses focus', fakeAsync(() => {
    const harness = createHarness({ x: 210, y: 83 });

    pointer(harness.handle, 'pointerdown', 220, 400);
    pointer(document, 'pointermove', 250, 385);
    window.dispatchEvent(new Event('blur'));
    pointer(document, 'pointerup', 250, 385);
    expect(harness.config.data.devToolPosition).toEqual({ x: 240, y: 98 });
    expect(harness.config.save).toHaveBeenCalledTimes(1);
  }));

  it('does not persist an unfinished drag on component destruction', fakeAsync(() => {
    const harness = createHarness({ x: 210, y: 83 });

    pointer(harness.handle, 'pointerdown', 220, 400);
    pointer(document, 'pointermove', 250, 385);
    harness.component.ngOnDestroy();
    tick(20);
    expect(harness.config.data.devToolPosition).toEqual({ x: 210, y: 83 });
    expect(harness.config.save).not.toHaveBeenCalled();
  }));
});
