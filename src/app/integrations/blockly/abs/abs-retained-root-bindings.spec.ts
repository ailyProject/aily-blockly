import { createAbsProjection } from './abs-identity-map';
import { prepareAbsNativeReconciliation } from './abs-native-reconciliation';
import { createAbsReconciler, reconcileAbsDraft } from './abs-reconciler';
import { retainedRootBindings } from './abs-retained-root-bindings';
import { readAbsSyntax } from './abs-syntax';
import type { AbsAbiWorkspace, AbsProjectionContracts } from './abs-state';

describe('retained native discovery roots', () => {
  async function fixture() {
    const workspace: AbsAbiWorkspace = { blocks: { blocks: [
      { type: 'holder', id: 'holder', inputs: { COUNT: { block: { type: 'amount', id: 'value' } } } },
      ...Array.from({ length: 998 }, (_, i) => ({ type: 'keep', id: 'keep-' + i })),
      { type: 'target', id: 'target' },
    ] } };
    const contracts: AbsProjectionContracts = { fields: {}, syntax: {} };
    const baseline = await createAbsProjection(workspace, { document: workspace, contracts, generation: 'retain',
      baselineRef: 'retain', scope: { projectKey: 'isolated', pageId: 'main' }, savedAbiHash: null });
    const start = baseline.abs.indexOf('target()') + 'target('.length;
    const text = 'ADD=amount()';
    const source = baseline.abs.slice(0, start) + text + baseline.abs.slice(start);
    const draft = await reconcileAbsDraft(baseline, source, { sourceEdits: [[{ start, end: start, text }]] });
    const syntax = readAbsSyntax(source);
    return { baseline, draft, source, syntax, run: () => retainedRootBindings(baseline, source, syntax, draft, {}) };
  }

  it('rediscovers a missing cross-root field once, with no retained calls, and never retries timeouts', async () => {
    const { baseline, source, draft } = await fixture();
    const seen: number[] = [];
    const fail = (code: string) => prepareAbsNativeReconciliation(createAbsReconciler(baseline, source), {}, async request => {
      seen.push(request.hostCalls?.length ?? 0);
      throw Object.assign(new Error('unavailable field'), { code });
    }, () => {}, () => {}, draft);
    await expectAsync(fail('ABS_FIELD_OPTION_INVALID')).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_FIELD_OPTION_INVALID' }));
    expect(seen).toEqual([1000, 0]);
    seen.length = 0;
    await expectAsync(fail('ABS_NATIVE_TIMEOUT')).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_NATIVE_TIMEOUT' }));
    expect(seen).toEqual([1000]);
  });

  it('keeps named calls without an order, but requires every occupied input in a partial order', async () => {
    const { baseline, draft, run } = await fixture();
    const original = run();
    expect(original.length).toBe(1000);
    expect(original[0].retainedId).toBe('holder');
    expect(original[0].argumentOrder).toBeUndefined();
    const partial = [{ name: 'DO', kind: 'statementInput' as const }];
    baseline.contracts.syntax!['holder'] = partial;
    draft.contracts.syntax!['holder'] = partial;
    expect(run()).toEqual([]);
    draft.contracts.syntax!['holder'] = [...partial, { name: 'COUNT', kind: 'field' }];
    expect(run()).toEqual([]);
    // A verified structural shape may complete the cold projection's syntax.
    draft.contracts.syntax!['holder'] = [{ name: 'COUNT', kind: 'valueInput' }, ...partial];
    const retained = run();
    expect(retained.length).toBe(1000);
    expect(retained[0].argumentOrder).toEqual(partial);
  });

  it('requires every raw call exactly once and rejects synthesized or reassigned identities', async () => {
    const { draft, run } = await fixture();
    const first = draft.identities[0];
    draft.identities.push(first);
    expect(run()).toEqual([]);
    draft.identities.pop();
    draft.identities.push({ start: -1, id: 'synthetic' });
    expect(run()).toEqual([]);
    draft.identities.pop();
    draft.identities[1].id = first.id;
    expect(run()).toEqual([]);
  });

  it('does not retain a block whose implicit serializer state needs native discovery', async () => {
    const { baseline, draft, run } = await fixture();
    for (const { workspace } of [baseline, draft]) workspace.blocks.blocks[0].extraState = { count: 2 };
    expect(run()).toEqual([]);
  });
});
