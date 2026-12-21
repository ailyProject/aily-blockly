import { canonicalProjectJsonStringify } from '@domain/project/public-api';
import { absProgramDocument } from '../../../integrations/blockly/abs/abs-program-state';
import type { BlocklyProjectDocument } from './blockly-project-model';

/** The viewport and the persisted data-format marker are outside generated source. */
function generatorDocument({ pages, $ailyProjectData, ...document }: BlocklyProjectDocument) {
  return { ...document, pages: pages.map(({ viewState, ...page }) => page) };
}

/** Keep the same representation as buildDocumentHash in the build worker. */
export function projectBuildDocument(document: BlocklyProjectDocument) {
  return absProgramDocument(generatorDocument(document));
}

/** Observed persisted state, independent of code-generation events (which omit layout/UI state).
 * Deliberately compares content until every custom serializer has a reliable invalidation contract.
 */
export class BlocklyProjectRevision {
  private revision = 0;
  private text: string | undefined;
  private buildRevision = 0;
  private build?: { generatorRevision: number; order?: string; text: string };
  get current(): number { return this.revision; }
  /** Canonical bytes from the most recent complete observation, never a new read. */
  get documentText(): string | undefined { return this.text; }

  observe(document: unknown): number {
    const text = canonicalProjectJsonStringify(document);
    if (this.text !== text) { this.text = text; this.revision++; }
    return this.revision;
  }

  observeBuild(project: BlocklyProjectDocument, orderedRoots?: readonly string[]) {
    // Serialization preserves insertion order, while workspaceToCode traverses
    // roots in spatial order. Track that order separately from the disk hash.
    const document = generatorDocument(project);
    const generatorRevision = this.observe(document);
    const order = orderedRoots && JSON.stringify(orderedRoots);
    if (!this.build || this.build.generatorRevision !== generatorRevision || this.build.order !== order) {
      const text = canonicalProjectJsonStringify(absProgramDocument(document));
      // With no live traversal proof a layout change still invalidates the build.
      if (!this.build || order === undefined || order !== this.build.order || text !== this.build.text) this.buildRevision++;
      this.build = { generatorRevision, order, text };
    }
    return { document, generatorRevision, revision: this.buildRevision, documentText: this.build.text };
  }

  invalidate(): void {
    this.text = undefined;
    this.build = undefined;
  }
}
