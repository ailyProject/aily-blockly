import { AfterViewInit, Component, ElementRef, NgZone, OnDestroy, OnInit, signal, ViewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NzMessageService } from 'ng-zorro-antd/message';
import { NzModalService } from 'ng-zorro-antd/modal';
import { NzToolTipModule } from 'ng-zorro-antd/tooltip';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { ActionService, UiService, WorkflowService, ProcessState } from '@core/app-shell/public-api';
import { AuthService } from '@core/auth/public-api';
import { BuilderService } from '@domain/build/public-api';
import { ConfigService, ThemeService } from '@core/preferences/public-api';
import { ElectronService } from '@core/platform/public-api';
import { ProjectService } from '@domain/project/public-api';
import { ImageViewerComponent } from '../../../../components/image-viewer/image-viewer.component';
import { AilyChatDemandSessionService } from '@integration/simulator/public-api';
import { SimulatorHostProviderProductService } from '../../../../integrations/simulator/simulator-host-provider-product.service';
import { InstalledChildToolLauncherService } from '../../services/installed-child-tool-launcher.service';
import { Subscription } from 'rxjs';
import { DevToolDragController, DragBounds, DragPoint } from './dev-tool-drag-controller';

@Component({
  selector: 'app-dev-tool',
  imports: [
    FormsModule,
    NzToolTipModule,
    TranslateModule,
    ImageViewerComponent
  ],
  templateUrl: './dev-tool.component.html',
  styleUrl: './dev-tool.component.scss'
})

export class DevToolComponent implements OnInit, AfterViewInit, OnDestroy {
  @ViewChild('imageViewer') imageViewer!: ImageViewerComponent;
  @ViewChild('devtoolBox', { static: true }) private devtoolBox!: ElementRef<HTMLElement>;
  @ViewChild('dragHandle', { static: true }) private dragHandle!: ElementRef<HTMLElement>;

  boardPackagePath = '';
  private boardPackageProjectPath = '';
  private currentProjectMode: 'blockly' | 'coder' | null = null;
  isReloading = false;
  isArchitectureGenerating = false;
  dragTooltipVisible?: boolean;
  private _autoSave = true;
  private loadBoardInfoTimer: ReturnType<typeof setTimeout> | null = null;
  private positionReady = false;
  private dragController: DevToolDragController | null = null;
  private resizeAnimationFrame: number | null = null;
  private initAnimationFrame: number | null = null;
  private containerResizeObserver: ResizeObserver | null = null;
  private diagramGenerationSubscription: Subscription | null = null;
  private projectPathSubscription: Subscription | null = null;
  private boardChangeSubscription: Subscription | null = null;

  get autoSave(): boolean {
    return this._autoSave;
  }

  get reloadDisabled(): boolean {
    const projectPath = this.projectService.currentProjectPath;

    return this.isReloading || this.projectService.isProjectOpening
      || !!(projectPath && this.currentProjectMode === 'coder'
        && this.projectService.getCoderOperation(projectPath));
  }

  set autoSave(value: boolean) {
    this._autoSave = value;

    this.ensureDevModeConfig().autoSave = value;
    this.configService.save();
  }

  constructor(
    private projectService: ProjectService,
    private electronService: ElectronService,
    private messageService: NzMessageService,
    private configService: ConfigService,
    private builderService: BuilderService,
    private actionService: ActionService,
    private workflowService: WorkflowService,
    private modal: NzModalService,
    private uiService: UiService,
    private translate: TranslateService,
    private authService: AuthService,
    private themeService: ThemeService,
    private ngZone: NgZone,
    private installedChildTools: InstalledChildToolLauncherService,
    private ailyChatDemandSession: AilyChatDemandSessionService,
    private simulatorProjects: SimulatorHostProviderProductService,
  ) { }

  ngOnInit() {
    this.diagramGenerationSubscription = this.ailyChatDemandSession.diagramGenerationState$.subscribe(
      state => {
        this.ngZone.run(() => {
          this.isArchitectureGenerating = state.architecture !== null;
        });
      },
    );

    const devmode = this.ensureDevModeConfig();

    this._autoSave = devmode.autoSave ?? true;

    this.projectPathSubscription = this.projectService.currentProjectPath$.subscribe(projectPath => {
      if (projectPath === this.boardPackageProjectPath) return;

      this.currentProjectMode = projectPath ? this.projectService.getProjectMode(projectPath) : null;
      this.boardPackagePath = '';
      this.boardPackageProjectPath = projectPath;

      if (projectPath) this.loadBoardInfo();
    });

    this.boardChangeSubscription = this.projectService.boardChangeSubject.subscribe(() => {
      if (this.projectService.currentProjectPath) this.loadBoardInfo();
    });
  }

  ngAfterViewInit() {
    this.ngZone.runOutsideAngular(() => {
      const handle = this.dragHandle.nativeElement;

      this.dragController = new DevToolDragController({
        handle,
        initialPosition: { x: 0, y: 1 },
        getBounds: () => this.getPositionBounds(),
        applyPosition: (position, bounds) => this.applyPosition(position, bounds),
        onDraggingChange: dragging => this.setDragging(dragging),
        onPositionCommitted: position => this.savePosition(position),
      });

      this.dragController.connect();
      handle.addEventListener('pointerleave', this.onDragHandleLeave);

      const container = this.getPositionContainer();

      if (container) {
        this.containerResizeObserver = new ResizeObserver(this.onContainerResize);

        this.containerResizeObserver.observe(container);
      }

      this.initAnimationFrame = window.requestAnimationFrame(() => {
        this.initAnimationFrame = null;

        this.restorePosition();
      });
    });
  }

  ngOnDestroy() {
    this.diagramGenerationSubscription?.unsubscribe();

    this.diagramGenerationSubscription = null;

    this.projectPathSubscription?.unsubscribe();

    this.projectPathSubscription = null;

    this.boardChangeSubscription?.unsubscribe();

    this.boardChangeSubscription = null;

    const handle = this.dragHandle?.nativeElement;

    handle?.removeEventListener('pointerleave', this.onDragHandleLeave);
    this.dragController?.disconnect();

    this.dragController = null;

    this.containerResizeObserver?.disconnect();

    this.containerResizeObserver = null;

    if (this.loadBoardInfoTimer) {
      clearTimeout(this.loadBoardInfoTimer);

      this.loadBoardInfoTimer = null;
    }

    if (this.resizeAnimationFrame !== null) {
      window.cancelAnimationFrame(this.resizeAnimationFrame);

      this.resizeAnimationFrame = null;
    }

    if (this.initAnimationFrame !== null) {
      window.cancelAnimationFrame(this.initAnimationFrame);

      this.initAnimationFrame = null;
    }
  }

  private onDragHandleLeave = () => {
    if (!this.dragController?.isDragging) {
      this.setDragTooltipVisible(undefined);
    }
  };

  private setDragging(dragging: boolean): void {
    const element = this.devtoolBox.nativeElement;

    element.classList.toggle('dragging', dragging);

    if (dragging) {
      this.setDragTooltipVisible(false);
    } else if (!this.dragHandle.nativeElement.matches(':hover')) {
      this.setDragTooltipVisible(undefined);
    }
  }

  private setDragTooltipVisible(visible: boolean | undefined): void {
    if (this.dragTooltipVisible === visible) {
      return;
    }

    this.ngZone.run(() => this.dragTooltipVisible = visible);
  }

  private restorePosition(): void {
    const bounds = this.getPositionBounds();
    const saved = this.configService.data.devToolPosition;

    const position = saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)
      && saved.x >= 0 && saved.y >= bounds.minY
      ? { x: saved.x, y: saved.y }
      : { x: Math.round(bounds.maxX / 2), y: bounds.minY };

    // Keep the preferred position while applyPosition clamps it for a smaller
    // window/panel layout. Resizing must not replace the saved preference.
    this.dragController?.setPosition(position, bounds);

    this.positionReady = true;

    this.devtoolBox.nativeElement.classList.add('position-ready');
  }

  private savePosition(position: DragPoint): void {
    const bounds = this.getPositionBounds();

    this.configService.data.devToolPosition = {
      x: Math.round(this.clamp(position.x, 0, bounds.maxX)),
      y: Math.round(this.clamp(position.y, bounds.minY, bounds.maxY)),
    };

    void this.configService.save().catch(error => {
      console.warn('[DevTool] Failed to save toolbar position:', error);
    });
  }

  private applyPosition(position: DragPoint, bounds = this.getPositionBounds()): void {
    const x = this.clamp(position.x, 0, bounds.maxX);
    const y = this.clamp(position.y, bounds.minY, bounds.maxY);

    this.devtoolBox.nativeElement.style.transform =
      `translate3d(${Math.round(x)}px, ${-Math.round(y)}px, 0)`;
  }

  private onContainerResize = () => {
    if (!this.positionReady || this.resizeAnimationFrame !== null) {
      return;
    }

    this.resizeAnimationFrame = window.requestAnimationFrame(() => {
      this.resizeAnimationFrame = null;

      const bounds = this.getPositionBounds();

      this.dragController?.refreshBounds(bounds);
    });
  };

  private getPositionContainer(): HTMLElement | null {
    return this.devtoolBox.nativeElement.offsetParent as HTMLElement | null;
  }

  private getPositionBounds(): DragBounds {
    const minY = 1;
    const element = this.devtoolBox.nativeElement;
    const container = this.getPositionContainer();
    const containerWidth = container?.clientWidth ?? window.innerWidth;
    const containerHeight = container?.clientHeight ?? window.innerHeight;

    return {
      maxX: Math.max(0, containerWidth - element.offsetWidth),
      minY,
      maxY: Math.max(minY, containerHeight - element.offsetHeight)
    };
  }

  private clamp(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(value, max));
  }

  async reload() {
    if (this.reloadDisabled) {
      return;
    }

    const projectPath = this.projectService.currentProjectPath;

    if (!projectPath) {
      return;
    }

    this.isReloading = true;

    try {
      const isCoder = this.projectService.getProjectMode(projectPath) === 'coder';
      // A failed/partially disposed Blockly runtime cannot produce an
      // authoritative save. Retry the disk load instead of trapping reload
      // behind save()'s project-not-ready guard.
      const retryFailedLoad = !isCoder && !!this.projectService.getBlocklyProjectLoadStatus(projectPath).error;

      // Coder's projectOpen(reload) saves every open editor through its own
      // lifecycle bridge before replacing the iframe.
      if (this.autoSave && !isCoder && !retryFailedLoad) {
        const result = await this.projectService.save(projectPath);

        if (!result.success) {
          this.messageService.error('Save project failed: ' + (result.error || 'unknown error'));

          return;
        }
      }

      await this.projectService.projectOpen(projectPath, {
        reason: 'reload', ...(this.autoSave && !retryFailedLoad ? {} : { saveBeforeReload: false }),
      });

      this.loadBoardInfo();
    } catch (error) {
      console.error('Reload project failed:', error);
      this.messageService.error('Reload project failed: ' + ((error as Error)?.message || String(error)));
    } finally {
      this.isReloading = false;
    }
  }

  async clear() {
    const projectPath = this.projectService.currentProjectPath;

    if (!projectPath) return;

    if (this.projectService.getProjectMode(projectPath) === 'coder') {
      if (this.projectService.getCoderOperation(projectPath)) {
        this.messageService.warning('Cannot clear cache while compiling or uploading');

        return;
      }

      try {
        // Coder keeps source files in sketch/; clear only rebuildable outputs.
        await this.builderService.clearBuildCache(projectPath);
        this.messageService.success('Clear build folder success');
      } catch (error) {
        this.messageService.error('Clear build folder failed: ' + ((error as Error)?.message || String(error)));
      }

      return;
    }

    const currentState = this.workflowService.currentState;

    if (currentState === ProcessState.BUILDING || currentState === ProcessState.UPLOADING) {
      this.messageService.warning('Cannot clear cache while compiling or uploading');

      return;
    }

    try {
      await new Promise<void>((resolve) => {
        this.actionService.dispatch('preprocess-stop', {}, (feedback) => {
          if (feedback.success) {
            console.log('preprocess stopped');
          }

          resolve();
        }, 3000);
      });

      if (projectPath !== this.projectService.currentProjectPath) return;
      if (this.builderService.usesSharedBuildCache(projectPath)) {
        await this.builderService.clearCache(projectPath);
        this.messageService.success('Clear build folder success');
        return;
      }

      const defaultBuildPath = await this.projectService.getBuildPath();

      if (window['fs'].existsSync(defaultBuildPath)) {
        console.log('Deleting build folder:', defaultBuildPath);
        this.electronService.deleteDir(defaultBuildPath);
      }

      const tempDirPath = this.electronService.pathJoin(projectPath, '.temp');

      if (this.electronService.exists(tempDirPath)) {
        console.log('Deleting .temp directory:', tempDirPath);
        this.electronService.deleteDir(tempDirPath);
      }

      this.messageService.success('Clear build folder success');
    } catch (error) {
      if (error.message && error.message.includes('EBUSY')) {
        console.warn('Clear build folder failed: Folder is busy');
        this.messageService.warning('Clear build folder failed: Folder is busy, wait a moment and try again.');
      } else {
        console.error('Clear build folder error:', error);
        this.messageService.error('Clear build folder failed: ' + error.message);
      }
    }
  }

  openWebDevTools() {
    window['ipcRenderer'].send('open-dev-tools');
  }

  help() {
  }

  close() {
  }

  loadBoardInfo() {
    this.boardPackagePath = '';

    if (this.loadBoardInfoTimer) {
      clearTimeout(this.loadBoardInfoTimer);
    }

    this.loadBoardInfoTimer = setTimeout(async () => {
      this.loadBoardInfoTimer = null;
      this.boardPackagePath = await this.resolveBoardPackagePath();

      console.log('Board Package Path:', this.boardPackagePath);
    }, 1000);
  }

  async showPinmap() {
    const boardPackagePath = await this.resolveBoardPackagePath();

    if (!boardPackagePath) {
      this.messageService.error(this.translate.instant('FLOAT_SIDER.NO_PINMAP'));

      return;
    }

    const boardPackageData = JSON.parse(this.electronService.readFile(boardPackagePath + '/package.json'));

    if (boardPackageData.pinmap === false) {
      const pinmapWebpPath = boardPackagePath + '/pinmap.webp';

      if (this.electronService.exists(pinmapWebpPath)) {
        this.imageViewer.open(pinmapWebpPath);

        return;
      }

      this.messageService.error(this.translate.instant('FLOAT_SIDER.NO_PINMAP'));

      return;
    }

    const pinmapJsonPath = boardPackagePath + '/pinmap.json';

    if (this.electronService.exists(pinmapJsonPath)) {
      this.uiService.openWindow({
        title: this.translate.instant('FLOAT_SIDER.PINMAP'),
        path: `connection-graph-window?url=${encodeURIComponent('https://tool.aily.pro/component-viewer?type=json&theme=dark&lang=' + this.translate.currentLang)}`,
        data: this.electronService.readFile(pinmapJsonPath),
        width: 800,
        height: 600
      });

      return;
    }

    const pinmapWebpPath = boardPackagePath + '/pinmap.webp';

    if (this.electronService.exists(pinmapWebpPath)) {
      this.imageViewer.open(pinmapWebpPath);

      return;
    }

    this.messageService.error(this.translate.instant('FLOAT_SIDER.NO_PINMAP'));
  }

  async openDocUrl() {
    let data = await this.projectService.getPackageJson();

    if (data.doc_url) {
      this.electronService.openUrl(data.doc_url);

      return;
    }

    const boardPackagePath = await this.resolveBoardPackagePath();

    if (boardPackagePath) {
      data = JSON.parse(this.electronService.readFile(boardPackagePath + '/package.json'));

      if (data.url) {
        this.electronService.openUrl(data.url);

        return;
      }
    }

    this.messageService.error(this.translate.instant('FLOAT_SIDER.NO_DOCUMENTATION'));
  }

  openSettings() {
    this.uiService.openProjectSettings();
  }

  async showArch(): Promise<void> {
    if (this.isArchitectureGenerating) return;
    if (!this.requireLogin()) return;

    if (!this.electronService.isElectron) {
      this.messageService.warning(this.translate.instant('FLOAT_SIDER.ARCH_ELECTRON_ONLY'));

      return;
    }

    const projectPath = this.projectService.currentProjectPath;

    if (!projectPath) {
      this.messageService.error(this.translate.instant('FLOAT_SIDER.NO_PROJECT'));

      return;
    }

    const archPath = (window as any).path?.join
      ? (window as any).path.join(projectPath, 'arch.md')
      : `${projectPath}/arch.md`;

    if (!this.electronService.exists(archPath)) {
      const prompt = this.translate.instant('FLOAT_SIDER.GENERATE_ARCH_PROMPT');

      void this.ailyChatDemandSession
        .createArchitectureSession(prompt)
        .catch(error => {
          const message = error instanceof Error ? error.message : String(error);

          this.messageService.error(message);
        });

      return;
    }

    try {
      const raw = this.electronService.readFile(archPath);
      const code = this.extractMermaidCode(raw);

      if (!code?.trim()) {
        this.messageService.warning(this.translate.instant('FLOAT_SIDER.ARCH_EMPTY'));

        return;
      }

      const [{ default: mermaid }, { MermaidComponent }] = await Promise.all([
        import('mermaid'),
        import('../../../../components/mermaid/mermaid.component')
      ]);

      mermaid.initialize({ theme: this.themeService.getMermaidTheme() as any, startOnLoad: false });

      const diagramId = `mermaid-arch-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
      const result = await mermaid.render(diagramId, code);
      const svg = typeof result === 'object' && result?.svg ? result.svg : typeof result === 'string' ? result : '';

      document.getElementById(diagramId)?.remove();

      if (!svg?.trim()) {
        this.messageService.warning(this.translate.instant('FLOAT_SIDER.ARCH_RENDER_FAILED'));

        return;
      }

      const forcedStyle = 'width: 60vw !important; height: 80vh !important; max-width: 100% !important; display: block !important;';

      const enhancedSvg = svg
        .replace('<svg', `<svg id="${diagramId}" data-mermaid-svg="true"`)
        .replace(/width="[^"]*"/, 'width="60vw"')
        .replace(/height="[^"]*"/, 'height="80vh"')
        .replace(/<svg([^>]*)>/, (_m: string, attrs: string) => {
          const merged = /style=/.test(attrs)
            ? attrs.replace(/style="[^"]*"/, `style="${forcedStyle}"`)
            : `${attrs} style="${forcedStyle}"`;

          return `<svg${merged}>`;
        });

      this.modal.create({
        nzTitle: null,
        nzFooter: null,
        nzClosable: false,
        nzBodyStyle: { padding: '0' },
        nzContent: MermaidComponent,
        nzData: { svg: enhancedSvg },
        nzWidth: 'fit-content',
      });
    } catch (err) {
      console.warn('Arch diagram render failed:', err);
      this.messageService.error(this.translate.instant('FLOAT_SIDER.ARCH_RENDER_FAILED'));
    }
  }

  openFeedback() {
    this.uiService.openFeedback();
  }

  readonly circuitOpening = signal(false);

  async openSimulator(): Promise<void> {
    if (this.circuitOpening()) return;

    const projectPath = this.projectService.currentProjectPath;
    if (!projectPath) {
      this.messageService.warning(this.translate.instant('FLOAT_SIDER.NO_PROJECT'));
      return;
    }

    this.circuitOpening.set(true);
    let activation: ReturnType<ProjectService['captureCurrentProjectActivation']> = null;

    try {
      let sceneEmpty = false;

      if (!this.projectService.isAilyCodeProject(projectPath)) {
        activation = this.projectService.captureCurrentProjectActivation();
        if (!activation) throw new Error('当前项目尚未就绪，请稍后再试。');

        const scope = await this.simulatorProjects.openCurrentProjectScope(activation.signal);
        if (!scope) throw new Error('当前项目尚未就绪，请稍后再试。');

        try {
          const scene = await scope.callbacks.readScene({
            projectIdentity: scope.projectIdentity,
            sceneId: scope.sceneId,
          }, activation.signal);
          sceneEmpty = scene.kind === 'aily-simulator-host-project-scene-missing'
            || (!scene.document.components.length && !scene.document.wireSegments.length
              && !scene.document.junctions.length && !scene.document.danglingTerminals.length);
        } finally {
          await scope.close();
        }

        activation.requireCurrent();
      }

      const result = await this.installedChildTools.launch('simulator', { mode: 'window' });
      activation?.requireCurrent();

      if (result.status === 'not-installed') {
        this.messageService.warning('Simulator 子应用尚未安装，已打开应用商店。');
      } else if (result.status === 'unavailable') {
        this.messageService.warning('Simulator 子应用当前不可用，已打开应用商店，请检查安装状态。');
      } else if (result.status === 'failed') {
        this.messageService.error(result.message || '无法打开 Simulator 子应用。');
      } else if (sceneEmpty && activation
        && this.installedChildTools.hasAgentTools('simulator', ['simulator_open', 'simulator_submit'])
        && !this.ailyChatDemandSession.isDiagramGenerating('project-scene') && this.requireLogin()) {
        await this.ailyChatDemandSession.generateProjectScene(undefined, { projectPath: activation.path }, activation.signal);
      }
    } catch (error) {
      if (!activation?.signal.aborted && this.projectService.currentProjectPath === projectPath) {
        this.messageService.error(error instanceof Error ? error.message : '无法打开 Simulator 子应用。');
      }
    } finally {
      this.circuitOpening.set(false);
    }
  }

  private ensureDevModeConfig(): { enabled: boolean; autoSave: boolean } {
    const data = this.configService.data as any;

    if (typeof data.devmode === 'boolean') {
      data.devmode = { enabled: data.devmode, autoSave: true };
    } else if (!data.devmode || typeof data.devmode !== 'object') {
      data.devmode = { enabled: false, autoSave: true };
    } else {
      data.devmode.enabled = !!data.devmode.enabled;
      data.devmode.autoSave = data.devmode.autoSave ?? true;
    }

    return data.devmode;
  }

  private requireLogin(): boolean {
    if (!this.authService.isLoggedIn) {
      this.messageService.warning(this.translate.instant('FLOAT_SIDER.LOGIN_REQUIRED'));
      this.authService.requestLogin('dev-tool');

      return false;
    }

    return true;
  }

  private async resolveBoardPackagePath(): Promise<string> {
    const projectPath = this.projectService.currentProjectPath;

    if (!projectPath) return '';
    if (this.boardPackageProjectPath === projectPath && this.boardPackagePath) return this.boardPackagePath;

    try {
      const boardPackagePath = await this.projectService.getBoardPackagePath();

      if (this.projectService.currentProjectPath !== projectPath) return '';

      this.boardPackageProjectPath = projectPath;
      this.boardPackagePath = boardPackagePath;

      return boardPackagePath;
    } catch (error) {
      console.warn('Board package unavailable:', error);

      return '';
    }
  }

  private extractMermaidCode(content: string): string {
    const trimmed = content.trim();
    const blockMatch = trimmed.match(/```mermaid\s*([\s\S]*?)```/);

    if (blockMatch) return blockMatch[1].trim();

    return trimmed;
  }
}
