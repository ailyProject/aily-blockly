import { Component } from '@angular/core';
import { SimplebarAngularModule } from 'simplebar-angular';
import { NzButtonModule } from 'ng-zorro-antd/button';
import { ActivatedRoute } from '@angular/router';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { NzMessageService } from 'ng-zorro-antd/message';
import { hasBlocklyProjectLoadNotice, ProjectService } from '@domain/project/public-api';
import { ConfigService } from '@core/preferences/public-api';
import {
  ElectronService,
  CmdService,
  PlatformService,
} from '@core/platform/public-api';
import { PlaygroundService } from '../playground.service';
import { OperationFailureNoticeService, UiService } from '@core/app-shell/public-api';

@Component({
  selector: 'app-subject-item',
  imports: [SimplebarAngularModule, NzButtonModule, TranslateModule,
  ],
  templateUrl: './subject-item.component.html',
  styleUrl: './subject-item.component.scss'
})
export class SubjectItemComponent {

  exampleItem: any;

  // example存放路径
  examplesRoot: string = '';

  get examplesList() {
    return this.playgroundService.processedExamplesList;
  }

  options = {
    autoHide: true,
    clickOnTrack: true,
    scrollbarMinSize: 50,
  };

  constructor(
    private route: ActivatedRoute,
    private configService: ConfigService,
    private projectService: ProjectService,
    private message: NzMessageService,
    private electronService: ElectronService,
    private cmdService: CmdService,
    private playgroundService: PlaygroundService,
    private uiService: UiService,
    private platformService: PlatformService,
    private translate: TranslateService,
    private operationFailures?: OperationFailureNoticeService,
  ) { }

  ngOnInit() {
    this.route.paramMap.subscribe(params => {
      const name = params.get('name');
      if (name) {
        // 如果数据已经加载，直接查找
        if (this.playgroundService.isLoaded) {
          this.exampleItem = this.playgroundService.findExampleByName(name);
          this.initializeItemsLoadingState();
        } else {
          // 如果数据未加载，等待加载完成后查找
          // this.playgroundService.loadExamplesList().then(() => {
          //   this.exampleItem = this.playgroundService.findExampleByName(name);
          //   this.initializeItemsLoadingState();
          // });
        }
      }
    });
  }

  private initializeItemsLoadingState() {
    if (this.exampleItem && this.exampleItem.examples) {
      this.exampleItem.examples.forEach(item => {
        if (!item.hasOwnProperty('loading')) {
          item.loading = false;
        }
      });
    }
  }

  async loadExample(path) {
    // 找到当前item
    const currentItem = this.exampleItem?.examples?.find(item => item.path === path);
    if (!currentItem) return;

    this.message.loading(this.translate.instant('PLAYGROUND.LOADING_EXAMPLE'));
    currentItem.loading = true;
    const currentView = this.projectService.captureProjectNavigationGuard?.();
    let stage = 'prepare-example-package';
    let imported: string | undefined;
    let retry: (() => Promise<void>) | undefined;
    try {
      const appDataPath = this.configService.data.appdata_path[this.configService.data.platform].replace('%HOMEPATH%', window['path'].getUserHome());
      const examplePath = `${appDataPath}/node_modules/${this.exampleItem.name}/${path}`;
      const abiFilePath = `${examplePath}/project.abi`;

      this.uiService.updateFooterState({ state: 'doing', text: this.translate.instant('PLAYGROUND.LOADING_EXAMPLE'), timeout: 300000 });
      if (!this.electronService.exists(examplePath) || !this.electronService.exists(abiFilePath)) {
        await this.cmdService.runAsyncChecked(`npm install ${this.exampleItem.name} --prefix "${appDataPath}"`, undefined, true, false);
      }
      if (currentView && !currentView()) return;

      // 将path路径中的最后文件夹名添加"_`generateDateString()`"后缀
      const lastFolderName = path.split('/').pop();
      const targetPathName = this.projectService.generateUniqueProjectName(this.projectService.projectRootPath, lastFolderName + '_');
      const separator = this.platformService.getPlatformSeparator();
      const targetPath = `${this.projectService.projectRootPath}${separator}${targetPathName}`;
      console.log('目标路径: ', targetPath);
      stage = 'copy-directory';
      const copy = imported = this.projectService.importProjectDirectory(examplePath, targetPath);
      const attachment = () => JSON.stringify(window['fs']?.captureProjectAttachment?.(copy));
      const original = attachment();
      const assertCopy = () => {
        if (original && attachment() !== original) throw new Error('原例程目录已被替换。');
      };
      stage = 'prepare-copied-directory';
      await this.projectService.initializeProjectDataSchema(copy, assertCopy, undefined, { deferToLoad: true });
      if (currentView && !currentView()) return;
      stage = 'open-copied-directory';
      const originalAfterOpen = this.projectService.captureProjectNavigationGuard?.(true);
      try { await this.projectService.openImportedDirectory(copy, assertCopy); }
      catch (error) {
        const current = this.projectService.captureProjectNavigationGuard?.();
        if (original && current && (originalAfterOpen?.() || this.projectService.currentProjectPath === copy)) {
          retry = async () => {
            if (!current() || this.projectService.isProjectOpening) throw new Error('原例程操作的工程视图已切换。');
            return this.projectService.openImportedDirectory(copy, assertCopy);
          };
        }
        throw error;
      }
      this.uiService.updateFooterState({ state: 'done', text: this.translate.instant('PLAYGROUND.EXAMPLE_LOAD_SUCCESS') });
    } catch (error) {
      if (hasBlocklyProjectLoadNotice(error)) return;
      const title = imported ? '例程已导入，打开未完成' : this.translate.instant('PLAYGROUND.EXAMPLE_LOAD_FAILED');
      if (this.operationFailures) this.operationFailures.report({ operation: 'project_example_import', title, error,
        projectPath: imported, stage, target: { example: String(path) }, retry });
      else this.message.error(title);
    } finally {
      currentItem.loading = false;
    }
  }

  get hasAnyItemLoading() {
    return this.exampleItem?.examples?.some(item => item.loading) || false;
  }

  openUrl(url = 'https://arduino.me') {
    if (url) {
      this.electronService.openUrl(url);
    } else {
      this.message.info(this.translate.instant('PLAYGROUND.NO_TUTORIAL_PROVIDED'));
    }
  }
}
