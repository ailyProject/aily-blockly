import { AbsGenerationToolsService } from '../abs-generation-tools.service';
import { hashAbsText } from '../abs-identity-map';

/** Exercise the current preparation adapter. The coordinator double throws;
 * it never issues candidate authority, a validation receipt or a publication. */
export async function failedCurrentPreparation(requestId: string, prepare: () => unknown, source = '# ABS Schema: 2\n') {
  const validate = jasmine.createSpy('validateGeneration').and.callFake(prepare);
  const sync = {
    bindWorkingCandidate: async (_source: string, request: unknown) => request,
    validateGeneration: validate,
    describeNativeCandidateFailure: async () => undefined,
  };
  const result = await new AbsGenerationToolsService(sync as any).execute('abs_validate', {
    version: 2, requestId, abs: source,
    workingCandidate: { version: 1, id: '12345678-1234-1234-1234-123456789abc', revisionHash: 'a'.repeat(64) },
    candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).length },
  }, source);
  expect(validate).toHaveBeenCalledTimes(1);
  return result as any;
}
