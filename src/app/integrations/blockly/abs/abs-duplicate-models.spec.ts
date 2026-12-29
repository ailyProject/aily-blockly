import { composeBlocklyPage, type BlocklyProjectDocument } from '../../../editors/blockly-editor/services/blockly-project-model';
import { applyDuplicateRetirement, planDuplicateRetirement, unusedDuplicateIds } from './abs-duplicate-models';
import type { AbsProjection, AbsProjectionContracts } from './abs-state';

describe('duplicate variable recovery', () => {
  function fixture() {
    const variables = [{ id: 'unused', name: 'speed', type: '' }, { id: 'active', name: 'speed' },
      { id: 'standalone', name: 'spare' }, { id: 'other-type', name: 'speed', type: 'Sensor' },
      { id: 'live', name: 'motor', type: 'Driver' }, { id: 'stale', name: 'motor', type: 'Driver' }];
    const blocks = [
      { type: 'read', id: 'get', fields: { VALUE: { id: 'active' } }, x: 31, y: 41,
        icons: { comment: { text: 'manual note', width: 100, height: 50, pinned: true } } },
      { type: 'control', id: 'set', fields: { DEVICE: 'live', LIMIT: 21 }, disabled: true },
    ];
    const document: BlocklyProjectDocument = { schemaVersion: 3, activePageId: 'main', openedPageIds: ['main'],
      pages: [{ id: 'main', title: 'Main', content: { blocks: { blocks },
        workspaceComments: [{ id: 'note', text: 'manual workspace comment', x: 11, y: 33, collapsed: false }] } },
        { id: 'closed', title: 'Closed', content: { blocks: { blocks: [] } } }],
      sharedModel: { variables, procedureBlocks: [] } };
    const contracts: AbsProjectionContracts = { fields: {
      get: { VALUE: { type: 'field_variable', symbol: { kind: 'variable', storage: 'variable-state', allowedTypes: [''] } } },
      set: { DEVICE: { type: 'custom', symbol: { kind: 'variable', storage: 'id', allowedTypes: ['Driver'] } },
        LIMIT: { type: 'field_number' } },
    } };
    const project = () => ({ document, contracts, map: { scope: { pageId: 'main' } },
      workspace: composeBlocklyPage(document, 'main') } as AbsProjection);
    return { document, contracts, project, roots: document.pages[0].content.blocks.blocks,
      other: document.pages[1].content.blocks.blocks };
  }

  it('keeps exactly the proven owners, distinct types, unused standalone variables and all native edits', () => {
    const input = fixture().project(), before = structuredClone(input);
    const retiredModels = unusedDuplicateIds(input)!;
    const result = structuredClone({ ...input, document: input.document as BlocklyProjectDocument, retiredModels });
    applyDuplicateRetirement(result, retiredModels);
    expect(result.retiredModels).toEqual(['unused', 'stale']);
    expect(result.document.sharedModel.variables!.map(model => model.id)).toEqual(['active', 'standalone', 'other-type', 'live']);
    expect(result.workspace['variables']).toEqual(result.document.sharedModel.variables);
    expect(result.document.pages).toEqual((input.document as BlocklyProjectDocument).pages);
    expect(result.workspace.blocks).toEqual(input.workspace.blocks);
    expect(result.workspace['workspaceComments']).toEqual(input.workspace['workspaceComments']);
    expect(unusedDuplicateIds({ ...input, ...result })).toBeUndefined();
    result.document.pages[0].content.blocks.blocks[0].icons.comment.text = 'changed';
    result.document.sharedModel.variables![0].name = 'changed';
    expect(result.workspace.blocks).toEqual(input.workspace.blocks);
    expect(result.workspace['variables']).not.toEqual(result.document.sharedModel.variables);
    expect(input).toEqual(before);
  });

  it('rechecks every proposed removal against live data, including already pruned identities', () => {
    const { project, document, contracts } = fixture();
    const base = structuredClone(project());
    document.pages[0].content.blocks.blocks[1].fields.LIMIT = 88;
    document.sharedModel.variables = document.sharedModel.variables!.filter(model => model.id !== 'stale');
    expect(planDuplicateRetirement(base, document, contracts)).toEqual(['unused', 'stale']);
    document.pages[0].content.blocks.blocks[0].fields.VALUE.id = 'unused';
    expect(planDuplicateRetirement(base, document, contracts)).toBeUndefined();
  });

  it('fills cold projection gaps only for matching live program data and complete runtime contracts', () => {
    const { project, document, contracts } = fixture();
    const base = structuredClone(project());
    delete base.contracts.fields['set']['LIMIT'];
    expect(unusedDuplicateIds(base)).toBeUndefined();
    expect(planDuplicateRetirement(base, document, contracts)).toEqual(['unused', 'stale']);
    expect(planDuplicateRetirement(base, document, base.contracts)).toBeUndefined();
    document.pages[0].content.blocks.blocks[0].icons.comment.text = 'new note';
    expect(planDuplicateRetirement(base, document, contracts)).toEqual(['unused', 'stale']);
    document.pages[0].content.blocks.blocks[1].fields.LIMIT = 18;
    expect(planDuplicateRetirement(base, document, contracts)).toBeUndefined();
    document.pages[0].content.blocks.blocks[1].fields.LIMIT = 21;
    document.pages[0].content.blocks.blocks[0].fields.VALUE.id = 'unused';
    expect(planDuplicateRetirement(base, document, contracts)).toBeUndefined();
  });

  it('checks closed pages and shared roots, including disabled blocks and dormant shadows', () => {
    for (const location of ['closed', 'shared', 'shadow']) {
      const { project, roots, document, contracts, other } = fixture();
      const second = { type: 'read', id: 'second', disabled: true, fields: { VALUE: { id: 'active' } } };
      if (location === 'shadow') roots[0].inputs = { ARG: { shadow: second, block: { type: 'number', id: 'child' } } };
      else (location === 'closed' ? other : document.sharedModel.procedureBlocks).push(second);
      expect(unusedDuplicateIds(project())).withContext(location).toBeUndefined();
      contracts.fields['second'] = contracts.fields['get'];
      expect(unusedDuplicateIds(project())).withContext(location).toEqual(['unused', 'stale']);
      second.fields.VALUE.id = 'unused';
      expect(unusedDuplicateIds(project())).withContext(location).toBeUndefined();
    }
  });

  it('declines ambiguous, unreferenced, mismatched and incomplete model groups without partial changes', () => {
    const changes: Array<(f: ReturnType<typeof fixture>) => void> = [
      f => f.roots.shift(),
      f => f.document.sharedModel.variables![0].name = 'Speed',
      f => f.document.sharedModel.variables![0].id = 'active',
      f => f.roots[0].fields.VALUE = { id: 'active', name: 'old' },
      f => f.roots[0].fields.VALUE = { id: 'active', type: 'Driver' },
      f => f.roots[0].fields.VALUE = { id: 'other-type' },
      f => f.roots[0].fields.VALUE = { id: 'missing' },
      f => f.contracts.fields['set']['DEVICE'].symbol!.storage = 'name',
      f => delete f.contracts.fields['set']['DEVICE'],
      f => delete f.roots[1].fields.DEVICE,
    ];
    for (const change of changes) {
      const fixtureData = fixture(); change(fixtureData);
      const input = fixtureData.project(), before = structuredClone(input);
      expect(unusedDuplicateIds(input)).withContext(String(change)).toBeUndefined();
      expect(input).toEqual(before);
    }
  });

  it('does not guess through opaque serializers, unproven fields, invalid graphs or stale projections', () => {
    const changes: Array<(f: ReturnType<typeof fixture>) => void> = [
      f => f.document.sharedModel.variables![0].extension = {},
      f => f.document.sharedModel['custom'] = { id: 'unused' },
      f => f.document.pages[1].content.serializer = { id: 'unused' },
      f => f.roots[0].extraState = { nested: { id: 'unused' } },
      f => f.roots[0].data = 'unused',
      f => f.roots[0].icons.comment.text = { id: 'unused' },
      f => f.document.pages[0].content.workspaceComments[0].custom = 'unused',
      f => f.roots[0].fields.VALUE.extension = 'unused',
      f => f.roots[1].fields.LIMIT = 'unused',
      f => f.contracts.fields['set']['LIMIT'].type = 'custom_selector',
      f => f.other.push({ type: 'read', id: 'get' }),
    ];
    for (const change of changes) {
      const fixtureData = fixture(); change(fixtureData);
      expect(unusedDuplicateIds(fixtureData.project())).withContext(String(change)).toBeUndefined();
    }
    const stale = fixture().project();
    stale.workspace.blocks.blocks[0].fields!['VALUE'] = { id: 'unused' };
    expect(unusedDuplicateIds(stale)).toBeUndefined();
  });
});
