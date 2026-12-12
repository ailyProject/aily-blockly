import { BehaviorSubject, Subject } from 'rxjs';
import { canonicalProjectJsonStringify } from '@domain/project/project-document/public-api';
import { BlocklyProjectDocument, BlocklyViewportForUnsavedCheck, BlocklyWorkspaceViewState,
  captureBlocklyViewportForUnsavedCheck, sameBlocklyViewportForUnsavedCheck } from './blockly-project-model';

const contentText = ({ pages, $ailyProjectData, ...document }: BlocklyProjectDocument): string =>
  canonicalProjectJsonStringify({ ...document, pages: pages.map(({ viewState, ...page }) => page) });
type Viewport = BlocklyViewportForUnsavedCheck | undefined;
type ObservedViewport = { anchor: Viewport; latest: Viewport };

/** Lightweight change hints. Save/close/Agent verification still uses the authoritative
 * persistence checks. Ordinary edits and viewport events never capture a project. */
export class BlocklyProjectDirtyState {
  readonly changed = new BehaviorSubject(false);
  readonly activity = new Subject<void>();
  private baseline?: string;
  private baselineDocumentText?: string;
  private views = new Map<string, Viewport>();
  private observedViews = new Map<string, ObservedViewport>();
  private observedContent?: string;
  private dirtyViews = new Set<string>();
  private contentDirty = false;
  private pending = false;
  private checkpoint: unknown;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly capture: () => BlocklyProjectDocument,
    private readonly undoHead: () => unknown,
    private readonly blocked: () => boolean,
    private readonly outsideAngular: (action: () => void) => void) {}

  reset(): void {
    clearTimeout(this.timer); this.timer = undefined;
    this.baseline = this.baselineDocumentText = undefined;
    this.views.clear(); this.observedViews.clear(); this.observedContent = undefined;
    this.dirtyViews.clear(); this.contentDirty = this.pending = false;
    this.checkpoint = undefined;
    this.publish();
  }

  remember(document: BlocklyProjectDocument): void {
    this.reset();
    this.setBaseline(document);
    this.observedContent = this.baseline;
    this.resetObservedViews();
    this.checkpoint = this.undoHead();
  }

  /** A recovered view is compared with its real saved source, never itself. */
  recover(saved: BlocklyProjectDocument, current: BlocklyProjectDocument): void {
    this.remember(saved);
    this.contentDirty = contentText(saved) !== contentText(current);
    this.publish();
  }

  /** Only admitted serializer defaults may adjust a saved baseline. Hydrating
   * an edited page or rebuilding libraries must not acknowledge local edits. */
  acceptHydration(baseline: BlocklyProjectDocument | undefined): void {
    if (!baseline || this.baseline === undefined) return;
    this.setBaseline(baseline);
    this.invalidate();
  }

  private setBaseline(document: BlocklyProjectDocument): void {
    this.baseline = contentText(document);
    this.baselineDocumentText = canonicalProjectJsonStringify(document);
    this.views = new Map(document.pages.map(page => [page.id, captureBlocklyViewportForUnsavedCheck(page.viewState)]));
  }

  viewport(pageId: string, view: BlocklyWorkspaceViewState | undefined): void {
    if (this.baseline === undefined) return;
    const { observation, dirty, edited } = this.inspectViewport(pageId, view);
    this.observedViews.set(pageId, observation);
    if (dirty) this.dirtyViews.add(pageId);
    else this.dirtyViews.delete(pageId);
    this.publish();
    // Repeated resize/restore events at the same position are not new edits.
    // Every actual pan/zoom restarts idle saving, even when already dirty.
    if (edited && this.changed.value) this.activity.next();
  }

  edited(recordUndo: boolean): void {
    if (this.baseline === undefined) return;
    this.activity.next();
    this.contentDirty = true;
    this.publish();
    // Native undo/redo emits non-recording events. Verify only when returning
    // to the saved checkpoint, never infer cleanliness from stack length alone.
    if (!recordUndo && this.undoHead() === this.checkpoint) this.invalidate();
  }

  /** Page/model replacements, event-free transactions and hydration are less
   * frequent boundaries; coalesce them and compare memory, without disk/IPC. */
  invalidate(): void {
    if (this.baseline === undefined) return;
    this.pending = true;
    clearTimeout(this.timer);
    this.outsideAngular(() => { this.timer = setTimeout(() => this.reconcile(), 200); });
  }

  private reconcile(): void {
    this.timer = undefined;
    if (!this.pending || this.baseline === undefined) return;
    if (this.blocked()) { this.invalidate(); return; }
    try {
      const document = this.capture();
      const content = contentText(document);
      const contentEdited = content !== this.observedContent;
      this.observedContent = content;
      this.contentDirty = content !== this.baseline;
      const viewportEdited = this.observeViews(document);
      this.pending = false;
      if (!this.contentDirty) this.checkpoint = this.undoHead();
      this.publish();
      // Hydration and save readbacks also invalidate. Only a changed, unsaved
      // document should start another save, never an unchanged readback.
      if ((contentEdited || viewportEdited) && this.changed.value) this.activity.next();
    } catch {
      // A busy/quarantined workspace cannot establish a clean baseline.
      // A later transaction or edit will retry; do not spin on a broken project.
      this.contentDirty = true; this.publish();
    }
  }

  private observeViews(document: BlocklyProjectDocument): boolean {
    let edited = false;
    const current = new Map<string, ObservedViewport>();
    const dirtyViews = new Set<string>();
    for (const page of document.pages) {
      const observation = this.inspectViewport(page.id, page.viewState);
      current.set(page.id, observation.observation);
      if (observation.edited) edited = true;
      if (observation.dirty) dirtyViews.add(page.id);
    }
    this.observedViews = current;
    this.dirtyViews = dirtyViews;
    return edited;
  }

  private inspectViewport(pageId: string, view: BlocklyWorkspaceViewState | undefined) {
    const latest = captureBlocklyViewportForUnsavedCheck(view);
    const previous = this.observedViews.get(pageId);
    const dirty = !sameBlocklyViewportForUnsavedCheck(this.views.get(pageId), latest);
    const exactChange = previous?.latest?.exact !== latest?.exact || previous?.latest?.scrollX !== latest?.scrollX
      || previous?.latest?.scrollY !== latest?.scrollY;
    // Keep the last meaningful pan as an anchor so small steps can accumulate.
    // Crossing the saved tolerance also counts, even near that previous anchor.
    const edited = exactChange && (!sameBlocklyViewportForUnsavedCheck(previous?.anchor, latest)
      || dirty && !this.dirtyViews.has(pageId));
    return { observation: { anchor: edited ? latest : previous?.anchor, latest }, dirty, edited };
  }

  private resetObservedViews(): void {
    this.observedViews = new Map([...this.views].map(([id, view]) => [id, { anchor: view, latest: view }]));
  }

  /** Reuse canonical bytes already produced for code/save/Agent work. This
   * also recognizes manually reverting a field without adding serialization. */
  observeSnapshot(documentText: string): void {
    if (this.baselineDocumentText === undefined || documentText !== this.baselineDocumentText) return;
    this.contentDirty = false; this.dirtyViews.clear(); this.pending = false;
    this.observedContent = this.baseline;
    this.resetObservedViews();
    clearTimeout(this.timer); this.timer = undefined;
    this.checkpoint = this.undoHead();
    this.publish();
  }

  private publish(): void {
    const dirty = this.contentDirty || this.dirtyViews.size > 0;
    if (dirty !== this.changed.value) this.changed.next(dirty);
  }
}
