export const UPLOAD_TIMEOUT = 'PROJECT_UPLOAD_TIMEOUT';
export const UPLOAD_CANCELLED = 'PROJECT_UPLOAD_CANCELLED';

export function uploadCancellation(reason: unknown, started = false, cleanupConfirmed = true) {
  const timedOut = reason === UPLOAD_TIMEOUT;
  const message = !cleanupConfirmed ? '烧录进程未确认退出，请先核对原操作。'
    : timedOut ? '烧录超时，已停止本次烧录。' : '已取消本次烧录。';
  return Object.assign(new Error(message), {
    state: timedOut || !cleanupConfirmed ? 'error' : 'warn',
    code: !cleanupConfirmed ? 'PROJECT_UPLOAD_STOP_UNCONFIRMED' : timedOut ? UPLOAD_TIMEOUT : UPLOAD_CANCELLED,
    text: message,
    uploadStarted: started,
    uploadOutcome: !cleanupConfirmed ? 'unknown' : started ? 'failed' : 'not-started',
    cleanupConfirmed,
  });
}

export function throwIfUploadCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw uploadCancellation(signal.reason);
}
