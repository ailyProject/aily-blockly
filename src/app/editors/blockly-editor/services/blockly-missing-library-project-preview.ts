import * as Blockly from 'blockly';
import { composeBlocklyPage, type BlocklyProjectDocument } from './blockly-project-model';
import { exportWorkspaceToSvg } from './workspace-svg-exporter';

function hasCompleteDefinitions(root: Blockly.serialization.blocks.State): boolean {
  const pending = [root];
  while (pending.length) {
    const block = pending.pop()!;
    if (typeof Blockly.Blocks[block.type]?.init !== 'function') return false;
    for (const connection of [block.next, ...Object.values(block.inputs ?? {})]) {
      if (connection?.block) pending.push(connection.block);
      if (connection?.shadow) pending.push(connection.shadow);
    }
  }
  return true;
}

/** Render whole healthy roots in a disposable workspace. The saved document is never loaded partially in the editor. */
export function renderMissingLibraryProjectPreview(document: BlocklyProjectDocument, editor: Blockly.WorkspaceSvg): string | null {
  const state = composeBlocklyPage(document, document.activePageId);
  const healthy = state.blocks.blocks.filter(hasCompleteDefinitions);
  if (!healthy.length) return null;

  const ownerDocument = editor.getInjectionDiv().ownerDocument;
  const host = ownerDocument.createElement('div');
  host.style.cssText = 'position:fixed;left:-10000px;top:0;width:1024px;height:768px;pointer-events:none;';
  host.setAttribute('aria-hidden', 'true');
  ownerDocument.body.appendChild(host);
  const originalMain = Blockly.getMainWorkspace();
  const originalFocus = ownerDocument.activeElement;
  let preview: Blockly.WorkspaceSvg | undefined;
  Blockly.Events.disable();
  try {
    preview = Blockly.inject(host, { readOnly: true, renderer: editor.options.renderer, theme: editor.getTheme(), sounds: false });
    Blockly.serialization.workspaces.load({
      blocks: { ...state.blocks, blocks: healthy },
      ...(state.variables ? { variables: state.variables } : {}),
    }, preview);
    Blockly.renderManagement.triggerQueuedRenders(preview);
    return exportWorkspaceToSvg(preview);
  } finally {
    try { preview?.dispose(); } finally {
      host.remove();
      Blockly.common.setMainWorkspace(originalMain);
      try {
        if ((originalFocus instanceof HTMLElement || originalFocus instanceof SVGElement)
          && originalFocus.isConnected && ownerDocument.activeElement !== originalFocus) {
          originalFocus.focus({ preventScroll: true });
        }
      } finally {
        Blockly.Events.enable();
      }
    }
  }
}
