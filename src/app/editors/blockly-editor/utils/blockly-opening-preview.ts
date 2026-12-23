/** A view of saved data only. No registry lookups, generators, field
 * validators or Blockly objects are used while packages may be changing. */
export interface BlocklyOpeningPreview {
  title: string;
  page: string;
  count: number;
  roots: { type: string; count: number; rows: { depth: number; type: string; name: string }[] }[];
}

// Keep the preview small even for an entire program in one statement stack.
// Saved inputs can be arbitrarily deep. Traverse actual connections iteratively,
// ignoring dormant shadow defaults and never interpreting a field as markup.
export function describeSavedBlocks(abi: any, title: string): BlocklyOpeningPreview | undefined {
  const page = Array.isArray(abi?.pages) ? abi.pages.find((p: any) => p?.id === abi.activePageId) : undefined;
  const roots = (page ? page.content : abi)?.blocks?.blocks;
  if (!Array.isArray(roots) || !roots.length) return;
  const preview: BlocklyOpeningPreview = { title, page: typeof page?.title === 'string' ? page.title : '', count: 0, roots: [] };
  const names = new Map<string, string>();
  const variables = abi.sharedModel?.variables ?? abi.variables;
  if (Array.isArray(variables)) for (const v of variables) {
    if (typeof v?.id === 'string' && typeof v.name === 'string') names.set(v.id, v.name);
  }
  for (const root of roots) {
    if (typeof root?.type !== 'string') return;
    const group: BlocklyOpeningPreview['roots'][number] = { type: root.type, count: 0, rows: [] };
    const pending = [{ block: root, depth: 0 }];
    while (pending.length) {
      const { block, depth } = pending.pop()!;
      if (typeof block?.type !== 'string') return;
      group.count++;
      if (preview.roots.length < 24 && group.rows.length < 16) {
        const field = block.fields?.VAR ?? block.fields?.FUNC_NAME ?? block.fields?.NAME;
        const name = typeof field === 'string' ? field : names.get(field?.id) ?? '';
        group.rows.push({ type: block.type.slice(0, 120), depth: Math.min(depth, 6), name: name.slice(0, 120) });
      }
      if (block.next?.block) pending.push({ block: block.next.block, depth });
      if (block.inputs) {
        for (const input of Object.values<any>(block.inputs).reverse()) {
          const child = input?.block ?? input?.shadow;
          if (child) pending.push({ block: child, depth: depth + 1 });
        }
      }
    }
    preview.count += group.count;
    if (group.rows.length) preview.roots.push(group);
  }
  return preview;
}
