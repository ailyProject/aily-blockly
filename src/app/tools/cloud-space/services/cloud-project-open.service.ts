import { Injectable } from '@angular/core';
import { distinctUntilChanged, filter, firstValueFrom, take } from 'rxjs';
import type { OperationFailure } from '@core/app-shell/public-api';
import { AuthService } from '@core/auth/public-api';
import { ConfigService } from '@core/preferences/public-api';
import { ProjectService } from '@domain/project/public-api';
import { publishProjectText } from '../../../services/core/platform/project-file-publication';
import { CloudService } from './cloud.service';
import { projectCloudIdentity, writeCloudSyncState } from './cloud-sync-state';

interface DownloadedCloudProject {
  path: string;
  identity: string;
  archiveSha256: string;
  association?: { before: string; after: string };
  ready: boolean;
}

export class CloudProjectOpenError extends Error {
  constructor(readonly failure: OperationFailure) {
    const detail = failure.error instanceof Error ? failure.error.message : String(failure.error);
    super(failure.projectPath
      ? `项目已下载到 ${failure.projectPath}，打开失败：${detail}。可点同一项目继续打开`
      : detail, { cause: failure.error });
  }
}

@Injectable({ providedIn: 'root' })
export class CloudProjectOpenService {
  private readonly opening = new Map<string, { promise: Promise<void>; isCurrent?: () => boolean }>();
  private readonly incompleteOpens = new Map<string, DownloadedCloudProject>();
  private accountEpoch = 0;

  constructor(private cloud: CloudService, private auth: AuthService, private config: ConfigService,
    private projects: ProjectService) {
    this.auth.userInfo$.pipe(distinctUntilChanged((a, b) => a?.id === b?.id))
      .subscribe(() => {
        ++this.accountEpoch;
        this.incompleteOpens.clear();
      });
  }

  open(projectId: string, ownOnly = false, expectedApiOrigin?: string, isCurrent?: () => boolean): Promise<void> {
    const key = JSON.stringify([this.accountEpoch, this.cloud.baseUrl, ownOnly, expectedApiOrigin, projectId]);
    const current = this.opening.get(key);
    if (current && current.isCurrent?.() !== false) return current.promise;
    const operation = this.openProject(projectId, ownOnly, expectedApiOrigin, isCurrent).finally(() => {
      if (this.opening.get(key)?.promise === operation) this.opening.delete(key);
    });
    this.opening.set(key, { promise: operation, isCurrent });
    return operation;
  }

  private async openProject(projectId: string, ownOnly: boolean, expectedApiOrigin?: string, isCurrent?: () => boolean): Promise<void> {
    const sourceView = this.projects.captureProjectNavigationGuard();
    const viewRevision = this.projects.projectViewRevision;
    if (['idle', 'checking'].includes(this.auth.getAuthInitializationState())) {
      await firstValueFrom(this.auth.authInitializationState$.pipe(
        filter(state => state !== 'idle' && state !== 'checking'), take(1)));
    }
    const accountId = this.auth.userInfo?.id;
    if (!accountId || !this.auth.isLoggedIn) {
      this.auth.requestLogin('cloud-project-open');
      throw new Error('请先登录保存该工程的账号，再重新打开云工程');
    }
    const epoch = this.accountEpoch, apiBase = this.cloud.baseUrl;
    if (expectedApiOrigin && new URL(apiBase).origin !== expectedApiOrigin) {
      throw new Error('客户端服务区域与网页不一致，请切换到相同区域后重新打开');
    }
    const assertOperation = () => {
      if (epoch !== this.accountEpoch || this.auth.userInfo?.id !== accountId || this.cloud.baseUrl !== apiBase
        || this.auth.isSessionInvalidating) throw new Error('账号或服务区域已切换，请重新打开云工程');
      if (isCurrent?.() === false) throw new Error('打开目标已切换');
    };
    const assertCurrent = () => {
      assertOperation();
      if (!sourceView() || this.projects.projectViewRevision !== viewRevision) throw new Error('工程视图已切换');
    };
    const response = await firstValueFrom(this.cloud.getProject(projectId, ownOnly));
    assertCurrent();
    if (response.status !== 200 || !response.data) throw new Error('找不到云工程，请确认客户端账号及服务区域与网页一致');
    const project = response.data;
    if (ownOnly && String(project.uuid).toLowerCase() !== projectId.toLowerCase()) {
      throw new Error('云工程标识不匹配，请在客户端确认工程后重新同步');
    }
    if (ownOnly && project.owner_id !== accountId) throw new Error('请使用保存该工程的账号打开');
    const category = this.config.isCoderProduct() ? 'coder' : 'blockly';
    if (project.category !== category) throw new Error(`请使用 Aily ${project.category === 'coder' ? 'Coder' : 'Blockly'} 打开该工程`);
    const scope = JSON.stringify([apiBase, String(accountId)]);
    const key = JSON.stringify([scope, ownOnly, project.id]);
    let target = this.incompleteOpens.get(key);
    let destination: string | undefined;
    let stage = 'download-archive';
    let originalAfterOpen: (() => boolean) | undefined;
    const assertTarget = (copy: DownloadedCloudProject) => {
      assertOperation();
      if (this.incompleteOpens.get(key) !== copy) throw new Error('原云项目的打开操作已变化');
      if (!window['fs'].existsSync(copy.path) || projectCloudIdentity(copy.path) !== copy.identity) {
        this.incompleteOpens.delete(key);
        throw new Error('原下载目录已被替换，请重新下载');
      }
    };
    const activate = async (copy: DownloadedCloudProject) => {
      await this.projects.openImportedDirectory(copy.path, () => assertTarget(copy));
      if (this.incompleteOpens.get(key) === copy) this.incompleteOpens.delete(key);
    };
    try {
      if (!target) {
        const archive = await firstValueFrom(this.cloud.openVerifiedProjectArchive(project, ownOnly || project.owner_id === accountId));
        try {
          assertCurrent();
          stage = 'import-archive';
          await this.projects.ensureProjectRootPath();
          assertCurrent();
          destination = window['path'].join(this.projects.projectRootPath, `Cloud_${crypto.randomUUID()}`);
          const path = this.projects.importProjectDirectory(archive.path, destination, true);
          if (this.projects.getProjectMode(path) !== category) throw new Error(`云工程归档与产品类型不匹配，已保留下载内容：${path}`);
          target = { path, identity: projectCloudIdentity(path), archiveSha256: archive.archiveSha256, ready: false };
          this.incompleteOpens.set(key, target);
        } finally {
          this.cloud.cleanupExtractedFiles(archive.path);
        }
      }
      stage = 'associate-downloaded-project';
      const copy = target;
      const { path, identity, archiveSha256 } = copy;
      const assertAssociation = () => {
        assertCurrent();
        assertTarget(copy);
      };
      assertAssociation();
      if (!copy.ready) {
        const original = window['fs'].readFileSync(window['path'].join(path, 'package.json'), 'utf8');
        if (!copy.association) {
          const manifest = JSON.parse(original);
          manifest.cloudId = project.id;
          manifest.nickname = project.nickname || manifest.nickname;
          manifest.description = project.description || '';
          manifest.doc_url = project.doc_url || '';
          manifest.keywords = typeof project.tags === 'string' ? JSON.parse(project.tags) : project.tags || [];
          copy.association = { before: original, after: JSON.stringify(manifest, null, 2) };
        }
        const { before, after } = copy.association;
        if (original !== after) {
          if (original !== before) throw new Error('已下载项目的配置已变化，请先检查本地副本');
          await publishProjectText(path, 'package.json', after, before, assertAssociation);
        }
        assertAssociation();
        writeCloudSyncState(path, { version: 1, identity, scope, binding: { cloudId: String(project.id), archiveSha256 } });
        copy.ready = true;
      }
      stage = 'open-downloaded-project';
      originalAfterOpen = this.projects.captureProjectNavigationGuard(true);
      await activate(copy);
    } catch (error) {
      const copy = target;
      let retry: (() => Promise<void>) | undefined;
      if (stage === 'open-downloaded-project' && copy?.ready
        && (originalAfterOpen?.() || this.projects.currentProjectPath === copy.path)) {
        const retryView = this.projects.captureProjectNavigationGuard();
        retry = async () => {
          if (!retryView() || this.projects.isProjectOpening) throw new Error('原云项目的工程视图已切换');
          await activate(copy);
        };
      }
      throw new CloudProjectOpenError({
        operation: 'cloud_project_open', title: copy ? '云项目已下载，打开未完成' : '云项目下载失败',
        error, projectPath: copy?.path, stage, target: { cloudProjectId: String(project.id),
          ...(destination ? { destination } : {}), ...(copy ? { archiveSha256: copy.archiveSha256 } : {}) },
        retry,
      });
    }
  }
}
