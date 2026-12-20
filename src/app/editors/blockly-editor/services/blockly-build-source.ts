import type { ProjectService } from '@domain/project/public-api';

/** A failed project open may deliberately leave a working toolbox and an
 * empty or partial preview. Neither that canvas nor cached firmware represents
 * the requested build. Initial loading can still run its normal preprocessing. */
export function assertBlocklyBuildSource(project: Pick<ProjectService, 'currentProjectPath' | 'getBlocklyProjectLoadStatus'>,
  operation: 'compile' | 'upload'): void {
  const failure = project.getBlocklyProjectLoadStatus?.(project.currentProjectPath)?.error;
  if (!failure) return;
  const text = `项目加载失败，已停止${operation === 'compile' ? '编译' : '烧录'}。\n${failure}`;
  throw Object.assign(new Error(text), { state: 'error', text, code: 'PROJECT_LOAD_FAILED',
    ...(operation === 'compile' ? { buildOutcome: 'not-started' } : { uploadStarted: false, uploadOutcome: 'not-started' }),
  });
}
