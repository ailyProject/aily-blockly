import { Injectable } from '@angular/core';
import { TranslateService } from '@ngx-translate/core';
import { NzMessageService } from 'ng-zorro-antd/message';
import { AuthService } from '@core/auth/public-api';

@Injectable({ providedIn: 'root' })
export class BoardAuthPromptService {
  constructor(
    private readonly auth: AuthService,
    private readonly message: NzMessageService,
    private readonly translate: TranslateService,
  ) {}

  async requireForBuild(boardPackage: unknown, current: () => boolean): Promise<void> {
    if ((boardPackage as { auth?: boolean })?.auth !== true) return;
    await this.promptIfRequired(boardPackage, current);
    if (!current() || !this.auth.isLoggedIn) {
      throw Object.assign(new Error('此开发板需要登录后才能编译或上传。请登录后重试。'),
        { code: 'BOARD_AUTH_REQUIRED', buildOutcome: 'not-started' });
    }
  }

  async promptIfRequired(boardPackage: unknown, canPrompt: () => boolean): Promise<void> {
    if (!boardPackage || typeof boardPackage !== 'object'
      || (boardPackage as Record<string, unknown>)['auth'] !== true) return;

    const authState = this.auth.getAuthInitializationState();
    if (authState === 'idle' || authState === 'checking') await this.auth.initializeAuth();
    if (this.auth.isLoggedIn || !canPrompt()) return;

    this.message.warning(this.translate.instant('BLOCKLY_EDITOR.BOARD_CLOUD_AUTH_REQUIRED'), { nzDuration: 6000 });
    this.auth.requestLogin('board-cloud-service');
  }
}
