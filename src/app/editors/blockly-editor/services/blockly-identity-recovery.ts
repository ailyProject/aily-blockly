import type * as Blockly from 'blockly';
import { canonicalProjectJsonStringify, collectProjectBlockLocations, migrateLegacyShadowIdentities, ProjectBlockIdentityError,
  type ProjectBlockLocation, type ShadowIdentityChange } from '@domain/project/project-document/public-api';
import { assertBlocklyDocumentIdentities, type BlocklyProjectDocument } from './blockly-project-model';

interface IdentityLocation {
  pageId?: string;
  pageTitle?: string;
  blockType?: string;
  path: string;
  hidden: boolean;
}

export interface BlocklyIdentityIssue {
  kind: 'duplicate' | 'invalid';
  blockId?: string;
  locations: IdentityLocation[];
}

export interface BlocklyIdentityRecoveryPlan {
  issues: BlocklyIdentityIssue[];
  reason?: string;
  repair?: {
    document: BlocklyProjectDocument;
    changes: number;
    applyNativeChanges(): void;
    restoreNativeChanges(): void;
  };
}

const boundedText = (value: unknown) => typeof value === 'string' ? value.slice(0, 256) : undefined;

function describeBlocklyIdentityIssues(document: BlocklyProjectDocument, entries: ProjectBlockLocation[]): BlocklyIdentityIssue[] {
  const invalid: ProjectBlockLocation[] = [];
  const byId = new Map<string, ProjectBlockLocation[]>();
  for (const entry of entries) {
    const id = entry.state['id'];
    if (id === undefined) continue;
    if (typeof id !== 'string' || !id) { invalid.push(entry); continue; }
    const group = byId.get(id);
    if (group) group.push(entry); else byId.set(id, [entry]);
  }
  const location = (entry: ProjectBlockLocation): IdentityLocation => {
    const pageIndex = /^\/pages\/(\d+)\//.exec(entry.jsonPointer)?.[1];
    const page = pageIndex === undefined ? undefined : document.pages[Number(pageIndex)];
    return { pageId: boundedText(page?.id), pageTitle: boundedText(page?.title), blockType: boundedText(entry.state['type']),
      path: entry.jsonPointer.slice(0, 1000), hidden: entry.hiddenOwner !== undefined };
  };
  const issues: BlocklyIdentityIssue[] = invalid.length ? [{ kind: 'invalid', locations: invalid.slice(0, 10).map(location) }] : [];
  for (const [id, group] of byId) {
    if (group.length < 2) continue;
    issues.push({ kind: 'duplicate', blockId: boundedText(id), locations: group.slice(0, 10).map(location) });
    if (issues.length >= 20) break;
  }
  return issues;
}

function atPointer(value: any, pointer: string): any {
  for (const segment of pointer.split('/').slice(1)) {
    const key = segment.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
}

interface NativeShadowIdChange {
  connection: Blockly.Connection;
  target: Blockly.Block;
  shadow: NonNullable<ReturnType<Blockly.Connection['getShadowState']>>;
  shadowDom: Element | null;
  state: { id: string };
  xml?: Element;
  change: ShadowIdentityChange;
}

function matchNativeShadow(
  document: BlocklyProjectDocument, workspace: Blockly.Workspace, change: ShadowIdentityChange,
): NativeShadowIdChange | undefined {
  const owner = /^(.*)\/(?:inputs\/([^/]+)|(next))$/.exec(change.ownerConnection);
  const parent = owner && atPointer(document, owner[1]);
  const ownerState = atPointer(document, change.ownerConnection);
  const block = parent && typeof parent.id === 'string' ? workspace.getBlockById(parent.id) : undefined;
  if (!block || block.type !== parent.type) return undefined;
  const input = owner[2]?.replace(/~1/g, '/').replace(/~0/g, '~');
  const connection = input === undefined ? block.nextConnection : block.getInput(input)?.connection;
  const target = connection?.targetBlock();
  if (!connection || !target || target.isShadow() || ownerState?.block?.id !== target.id) return undefined;
  const shadow = connection.getShadowState();
  if (!shadow || canonicalProjectJsonStringify(shadow) !== canonicalProjectJsonStringify(ownerState.shadow)) return undefined;
  const relative = change.jsonPointer.slice(change.ownerConnection.length + '/shadow'.length, -'/id'.length);
  const state = atPointer(shadow, relative);
  const property = state && Object.getOwnPropertyDescriptor(state, 'id');
  if (!property?.writable || property.value !== change.oldId) return undefined;
  const shadowDom = connection.getShadowDom();
  const xmlNodes = shadowDom ? [shadowDom, ...Array.from(shadowDom.getElementsByTagName('*'))].filter(node =>
    ['shadow', 'block'].includes(node.localName) && node.getAttribute('id') !== null) : [];
  const matching = xmlNodes.filter(node => node.getAttribute('id') === change.oldId);
  if (xmlNodes.length && matching.length !== 1) return undefined;
  return { connection, target, shadow, shadowDom, state, xml: matching[0], change };
}

/** May rekey detached pages and a verified dormant cache. Live blocks, their
 * connections and the history stacks never reload or run library callbacks. */
export function planBlocklyIdentityRecovery(
  document: BlocklyProjectDocument, workspace: Blockly.Workspace, generate?: () => string,
): BlocklyIdentityRecoveryPlan {
  const issues = describeBlocklyIdentityIssues(document, collectProjectBlockLocations(document));
  if (!issues.length) return { issues };
  let result: ReturnType<typeof migrateLegacyShadowIdentities<BlocklyProjectDocument>>;
  try { result = migrateLegacyShadowIdentities(document, generate); }
  catch (error) {
    if (error instanceof ProjectBlockIdentityError) return { issues, reason: error.code };
    throw error;
  }
  assertBlocklyDocumentIdentities(result.document);
  const activeIndex = document.pages.findIndex(page => page.id === document.activePageId);
  const activePrefix = `/pages/${activeIndex}/content/`;
  const nativeChanges: NativeShadowIdChange[] = [];
  for (const change of result.changes) {
    if (!change.ownerConnection.startsWith(activePrefix) && !change.ownerConnection.startsWith('/sharedModel/')) continue;
    const native = matchNativeShadow(document, workspace, change);
    if (!native) return { issues, reason: 'BLOCKLY_IDENTITY_NATIVE_SHADOW_UNVERIFIED' };
    nativeChanges.push(native);
  }
  const restoreNativeChanges = () => {
    for (const { state, xml, change } of nativeChanges) {
      state.id = change.oldId;
      xml?.setAttribute('id', change.oldId);
    }
  };
  return { issues, repair: { document: result.document, changes: result.changes.length, applyNativeChanges: () => {
    for (const { connection, target, shadow, shadowDom, state, xml, change } of nativeChanges) {
      if (connection.targetBlock() !== target || connection.getShadowState() !== shadow || connection.getShadowDom() !== shadowDom
        || state.id !== change.oldId || xml && xml.getAttribute('id') !== change.oldId) {
        throw new ProjectBlockIdentityError('BLOCKLY_IDENTITY_REPAIR_STALE', 'The original hidden default changed before repair.');
      }
    }
    try {
      for (const { state, xml, change } of nativeChanges) {
        state.id = change.newId;
        xml?.setAttribute('id', change.newId);
      }
    } catch (error) { restoreNativeChanges(); throw error; }
  }, restoreNativeChanges } };
}
