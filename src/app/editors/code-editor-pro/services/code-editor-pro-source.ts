export interface CoderSourceCapabilities {
  fileProbe?: number;
  bufferEdit?: number;
}

export interface CoderSourceEdit {
  expectedVersion: string;
  oldText: string;
  newText: string;
}

export interface CoderSourceRequest {
  file: string;
  deadlineAt: number;
  probe?: true;
  edit?: CoderSourceEdit;
}

export type CoderSourceResult =
  | { ok: true; version: string; dirty: boolean; text?: string; changed?: boolean }
  | { ok: false; code?: string; message?: string; commandDispatched?: boolean; editOutcome?: 'unknown' };

export interface CoderSourceHost {
  captureCoderSourceVersion(project: string, file: string): { ok: true; version: string } | Extract<CoderSourceResult, { ok: false }>;
  withCoderSourceWrite(project: string, file: string, version: string, assertCurrent: () => void,
    send: (assertVersion: () => void, settle: (value: CoderSourceResult) => void) => void): Promise<CoderSourceResult>;
}

const maxTextLength = 256 * 1024;
const versionSeparator = '.';

export function coderSourceFailure(code: string, message: string): Extract<CoderSourceResult, { ok: false }> {
  return { ok: false, code, message, commandDispatched: false };
}

export function readCoderSourceInput(value: Record<string, unknown> | undefined): { file: string; edit?: CoderSourceEdit } | undefined {
  if (typeof value?.['file'] !== 'string' || !value['file'] || value['file'].length > 1024) return;
  if (value['edit'] === undefined) return { file: value['file'] };
  const edit = value['edit'] as CoderSourceEdit;
  if (!edit || typeof edit !== 'object' || Array.isArray(edit)
    || Object.keys(edit).some(key => !['oldText', 'newText', 'expectedVersion'].includes(key))
    || typeof edit.oldText !== 'string' || !edit.oldText || edit.oldText.length > maxTextLength
    || typeof edit.newText !== 'string' || edit.newText.length > maxTextLength
    || typeof edit.expectedVersion !== 'string' || !/^[a-f0-9]{64}\.[\w$-]{1,120}$/.test(edit.expectedVersion)) return;
  return { file: value['file'], edit };
}

export async function runCoderSourceRequest(project: string, input: { file: string; edit?: CoderSourceEdit },
  assertCurrent: () => void, send: (request: CoderSourceRequest) => Promise<CoderSourceResult>,
  native: CoderSourceHost): Promise<CoderSourceResult> {
  assertCurrent();
  const request = { file: input.file, deadlineAt: Date.now() + 7500 };
  const versioned = (result: CoderSourceResult, diskVersion: string): CoderSourceResult => result.ok
    ? { ...result, version: diskVersion + versionSeparator + result.version } : result;
  const edit = input.edit;
  if (!edit) {
    const before = native.captureCoderSourceVersion(project, input.file);
    if (before.ok === false) return before;
    const result = await send(request);
    if (!result.ok) return result;
    assertCurrent();
    const after = native.captureCoderSourceVersion(project, input.file);
    if (!after.ok || before.version !== after.version) return coderSourceFailure('CODER_SOURCE_VERSION_CONFLICT', 'The source changed while being read.');
    return versioned(result, before.version);
  }
  const [diskVersion, expectedVersion] = edit.expectedVersion.split(versionSeparator);
  return native.withCoderSourceWrite(project, input.file, diskVersion, assertCurrent, (assertVersion, settle) => {
    assertVersion();
    void send({ ...request, edit: { ...edit, expectedVersion } }).then(
      result => settle(versioned(result, diskVersion)),
      () => settle({ ok: false, code: 'CODER_SOURCE_RESULT_UNKNOWN', commandDispatched: true, editOutcome: 'unknown',
        message: 'Read the current editor source to observe the original edit before trying again.' }),
    );
  });
}
