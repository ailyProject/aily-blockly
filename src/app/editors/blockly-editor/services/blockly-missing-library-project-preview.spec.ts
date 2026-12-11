import * as Blockly from 'blockly';
import { renderMissingLibraryProjectPreview } from './blockly-missing-library-project-preview';
import type { BlocklyProjectDocument } from './blockly-project-model';

describe('Blockly missing-library project preview', () => {
  it('renders only complete saved stacks without modifying the authoritative workspace or document', () => {
    const host = document.createElement('div');
    host.style.cssText = 'width:800px;height:600px;';
    const retryButton = document.createElement('button');
    document.body.append(host, retryButton);
    const types = ['preview_saved_healthy', 'preview_saved_incomplete', 'preview_live_original'];
    const register = (type: string, label: string) => {
      Blockly.Blocks[type] = { init() { this.jsonInit({ type, message0: label, previousStatement: null, nextStatement: null }); } };
    };
    register(types[0], 'saved healthy stack');
    register(types[1], 'saved incomplete stack');
    register(types[2], 'editor original stack');
    const editor = Blockly.inject(host, { sounds: false });
    try {
      const live = editor.newBlock(types[2]);
      live.initSvg(); live.render();
      const saved: BlocklyProjectDocument = {
        schemaVersion: 3, activePageId: 'one', openedPageIds: ['one'], sharedModel: { procedureBlocks: [] },
        pages: [{ id: 'one', title: 'One', content: { blocks: { languageVersion: 0, blocks: [
          { type: types[0], id: 'preview-healthy', x: 100, y: 100 },
          { type: types[1], id: 'preview-incomplete', x: 200, y: 150, next: { block: { type: 'preview_absent_library' } } },
          { type: 'preview_absent_library', id: 'preview-absent', x: 300, y: 200 },
        ] } } }],
      };
      const savedBefore = JSON.stringify(saved);
      const workspaceBefore = Blockly.serialization.workspaces.save(editor);
      const mainBefore = Blockly.getMainWorkspace();
      retryButton.focus();
      expect(document.activeElement).toBe(retryButton);

      const svg = renderMissingLibraryProjectPreview(saved, editor);

      expect(svg).toContain('saved healthy stack');
      expect(svg).not.toContain('saved incomplete stack');
      expect(svg).not.toContain('editor original stack');
      expect(Blockly.serialization.workspaces.save(editor)).toEqual(workspaceBefore);
      expect(Blockly.getMainWorkspace()).toBe(mainBefore);
      expect(document.activeElement).toBe(retryButton);
      expect(JSON.stringify(saved)).toBe(savedBefore);
    } finally {
      editor.dispose();
      host.remove();
      retryButton.remove();
      types.forEach(type => { delete Blockly.Blocks[type]; });
    }
  });
});
