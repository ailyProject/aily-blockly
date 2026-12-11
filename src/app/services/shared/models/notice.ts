/**
 * 跨领域通知数据契约。
 *
 * 这里只描述数据，不包含展示、日志或 Angular 生命周期；具体渲染仍由
 * core/app-shell 的 NoticeService 负责。
 */
export interface NoticeLogTarget {
  streamId?: string;
  timestamp?: number;
  title?: string;
  detail?: string;
  mergeKey?: string;
}

export interface NoticeOptions {
  /** The project that owns this notice, when known by the producer. */
  projectPath?: string;
  /** A successful retry may retire only the matching earlier project failure. */
  failureKind?: 'compile' | 'libraries';
  failedLibraries?: readonly string[];
  title?: string;
  text?: string;
  state?: string;
  showProgress?: boolean;
  progress?: number;
  setTimeout?: number;
  stop?: Function;
  detail?: string;
  showDetail?: boolean;
  timestamp?: number;
  sendToLog?: boolean;
  /** 底部日志中的原始记录；转发通知时保留，避免定位到后续无关输出。 */
  logTarget?: NoticeLogTarget;
  closable?: boolean;
  /** Optional owner callback for dismissing a persistent informational notice. */
  onClose?: () => void;
  /** Releases foreground priority when the warning is kept for later. */
  onRetain?: () => void;
  icon?: string;
  isCancellationNotice?: boolean;
  /** Before the task publishes real progress, other task owners may take over the panel. */
  preparationId?: string;
  /** 错误通知上的“重试”动作，例如 Aily Code npm install 失败后再执行一次。 */
  onRetry?: () => void;
  /** The task may provide a project-scoped AI action in place of the log handoff. */
  onAiProcess?: () => void;
  allowAiProcess?: boolean;
  aiProcessError?: string;
  /** 当前云编译任务切换为本地编译，继续原调用。 */
  onSwitchToLocal?: () => void;
  /** 云编译失败后由用户发起一次本地重试，不修改全局偏好。 */
  onRetryLocally?: () => void;
  onSwitchToCloud?: () => void;
}
