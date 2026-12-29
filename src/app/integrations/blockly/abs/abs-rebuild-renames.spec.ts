import { reconcileRebuiltDeclarations } from './abs-rebuild-renames';
import { AbsSyncError, type AbsProjection, type AbsProjectionContracts } from './abs-state';

describe('confirmed rebuild of renamed duplicate declarations', () => {
  const describeDeclaration = (type: string) => type === 'global_value'
    ? { nameField: 'KEY', nativeType: '', owner: { type: 'root', input: 'DECLARE' } } : undefined;
  const workspace = (id: string, name: string, model: string) => ({ blocks: { blocks: [
    { type: 'root', id: 'root', inputs: { DECLARE: { block: {
      id, type: 'global_value', fields: { KEY: name, TYPE: 'number' }, inputs: {
        INIT: { block: { type: 'number', id: id + '-init', fields: { N: 1 } } },
      },
    } } } },
    { type: 'get', id: id + '-get', fields: { VAR: { id: model } } },
  ] } });
  const contracts = (id: string): AbsProjectionContracts => ({ fields: {
    [id + '-get']: { VAR: { type: 'field_variable', symbol: { kind: 'variable', storage: 'variable-state' } } },
  } });
  function fixture() {
    const keep = { id: 'model', name: 'old' }, duplicate = { id: 'unused', name: 'old' };
    const base = { workspace: { ...workspace('first', 'old', 'model'), variables: [keep, duplicate] },
      document: { pages: [{}] }, contracts: contracts('first') } as unknown as AbsProjection;
    const candidate = { workspace: { ...workspace('new', 'level', 'fresh'),
      variables: [structuredClone(keep), { id: 'fresh', name: 'level' }] }, contracts: contracts('new'), retiredModels: ['unused'] };
    return { base, candidate };
  }
  it('preserves the model and owner IDs for a complete change of spelling', () => {
    const { base, candidate } = fixture(), before = structuredClone(base);
    const pairs = reconcileRebuiltDeclarations(base, candidate, describeDeclaration)!;
    expect(pairs.get('first')).toBe('new');
    expect(pairs.get('first-get')).toBe('new-get');
    expect(candidate.workspace.variables).toEqual([{ id: 'model', name: 'level' }]);
    expect(candidate.workspace.blocks.blocks[1].fields.VAR.id).toBe('model');
    expect(base).toEqual(before);
  });
  it('never infers a rename for ordinary variables or across pages', () => {
    for (const scenario of ['ordinary', 'pages']) {
      const { base, candidate } = fixture();
      if (scenario === 'ordinary') candidate.retiredModels = [];
      else base.document = { pages: [{}, {}] };
      const before = structuredClone(candidate);
      expect(reconcileRebuiltDeclarations(base, candidate, describeDeclaration)).toBeUndefined();
      expect(candidate).toEqual(before);
    }
  });
  it('requires complete reference evidence, identical types and matching declarations', () => {
    for (const scenario of ['changed-type', 'unproven', 'old-reference', 'extra-reference']) {
      const { base, candidate } = fixture();
      const blocks = candidate.workspace.blocks.blocks;
      if (scenario === 'changed-type') blocks[0].inputs.DECLARE.block.fields.TYPE = 'bool';
      if (scenario === 'unproven') delete candidate.contracts.fields['new-get'];
      if (scenario === 'old-reference') blocks[1].fields.VAR.id = 'model';
      if (scenario === 'extra-reference') {
        blocks.push({ ...blocks[1], id: 'another' });
        candidate.contracts.fields['another'] = candidate.contracts.fields['new-get'];
      }
      expect(() => reconcileRebuiltDeclarations(base, candidate, describeDeclaration)).toThrowMatching(
        error => error instanceof AbsSyncError && error.code === 'ABS_REBUILD_STATE_UNRESOLVED');
    }
  });
});
