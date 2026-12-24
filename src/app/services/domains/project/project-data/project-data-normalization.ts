import { publishProjectText, ProjectFilePublicationPort, ProjectFileWriteResult } from '@core/platform/public-api';
import { ensureExternalProjectDataDocument, ProjectDataImportStore } from './project-data-legacy-import';
import { materializeGenericProjectDataValues } from './project-data-generic-values';
import { AilyDataRef } from './project-data.types';
import { migrateLegacyShadowIdentities, ProjectBlockIdentityError } from '../legacy-shadow-identities';
import { ProjectBlockFieldUpdates, updateProjectBlockFields } from '../project-block-field-updates';
import { applyLegacyBlockFieldValues } from '../legacy-block-field-values';
import { applyLegacyBlockShapeValues } from '../legacy-block-shape-values';
import { applyLegacyBlockTypes } from '../legacy-block-types';
import { cloneProjectDataJson, collectProjectBlocks } from './project-data-payloads';
import { canonicalProjectJsonStringify } from '../project-document-json';

export interface ProjectDataNormalizationStore extends ProjectDataImportStore {
  resolve<T>(ref: AilyDataRef): Promise<T>;
}

export interface DeferredProjectDataNormalization {
  readonly mode: 'load' | 'other';
  readonly projectPath: string;
  readonly originalContent: string;
  readonly persistedText: string;
}
const deferredNormalizations = new WeakSet<object>();

/** Internal prepared data, not a wire capability or permission to replace ABI. */
export function isDeferredProjectDataNormalization(value: unknown): value is DeferredProjectDataNormalization {
  return !!value && typeof value === 'object' && deferredNormalizations.has(value);
}

class AbsNormalizationDeferred extends Error {}

function hasAbsIdentityContext(projectPath: string, files: ProjectFilePublicationPort): boolean | undefined {
  const exists = (files as ProjectFilePublicationPort & { existsSync?: (path: string) => boolean }).existsSync;
  if (typeof exists !== 'function') return undefined;
  return ['project.abs.map.json', '.aily/abs-sync'].some(name => exists.call(files, `${projectPath}/${name}`));
}

/** Keep the original migration order and repeat complexity/structure checks
 * after any change. An unchanged snapshot needs just one copy and traversal. */
function migrateBlockValues(document: unknown, owned: boolean) {
  const snapshot = () => {
    if (!document || typeof document !== 'object' || Array.isArray(document)) return [];
    document = cloneProjectDataJson(document);
    return collectProjectBlocks(document);
  };
  let blocks = owned ? collectProjectBlocks(document) : snapshot();
  const fields = applyLegacyBlockFieldValues(blocks);
  if (fields.length) blocks = snapshot();
  const shapes = applyLegacyBlockShapeValues(blocks);
  if (shapes.length) blocks = snapshot();
  const types = applyLegacyBlockTypes(blocks);
  return { document, fields, shapes, types };
}

/** Prepare and validate before publication. Never changes the active runtime or workspace. */
export async function normalizeProjectDataDocument(
  input: { projectPath: string; document: unknown; originalContent?: string; materialize: boolean;
    fieldUpdates?: ProjectBlockFieldUpdates; checkpoint?: () => Promise<void> },
  store: ProjectDataNormalizationStore, assertCurrent: () => void,
  files: ProjectFilePublicationPort = window['fs'],
) {
  assertCurrent();
  // Own the options and migrated snapshot before yielding to input or navigation.
  const { projectPath, originalContent, materialize, fieldUpdates, checkpoint } = input;
  const loadOnly = originalContent !== undefined && materialize && fieldUpdates === undefined
    && canonicalProjectJsonStringify(input.document) === canonicalProjectJsonStringify(JSON.parse(originalContent));
  // A validated load without field edits can yield once its input is owned.
  // Reuse that copy for the legacy checks unless identity migration changed it.
  let source = input.document;
  const detached = loadOnly && !!checkpoint;
  if (detached) {
    source = cloneProjectDataJson(source);
    await checkpoint();
    assertCurrent();
  }
  const identities = migrateLegacyShadowIdentities(source);
  const legacy = migrateBlockValues(identities.document, detached && identities.document === source);
  for (const change of identities.changes) if (fieldUpdates && Object.hasOwn(fieldUpdates, change.oldId)) {
    throw new ProjectBlockIdentityError('BLOCKLY_IDENTITY_REFERENCE_AMBIGUOUS', 'A field update targets a duplicated legacy identity.', { blockId: change.oldId });
  }
  const updated = fieldUpdates === undefined ? { document: legacy.document, changed: false }
    : updateProjectBlockFields(legacy.document, fieldUpdates);
  const document = updated.document;
  const check = () => {
    assertCurrent();
    if (!identities.changes.length) return;
    if (originalContent !== undefined && files.projectShadowIdentityMigrationVersion !== 1) {
      throw new ProjectBlockIdentityError('PROJECT_FILE_HOST_UNAVAILABLE', 'Legacy shadow migration requires the updated Electron host. Fully restart Electron.');
    }
    // Early guard avoids resource I/O. The host repeats this under the shared
    // publication lock, closing races with ABS initialization in another process.
    const io = files as ProjectFilePublicationPort & { existsSync(path: string): boolean };
    if (typeof io.existsSync !== 'function') throw new ProjectBlockIdentityError('PROJECT_FILE_HOST_UNAVAILABLE', 'Identity migration requires filesystem inspection.');
    // A standalone ABS source has no block-ID binding. Only projection maps or
    // pending sync state can refer to the identities being repaired.
    for (const name of ['project.abs.map.json', '.aily/abs-sync']) {
      if (io.existsSync(`${projectPath}/${name}`)) throw new ProjectBlockIdentityError('BLOCKLY_IDENTITY_MIGRATION_BLOCKED',
        `Existing ABS identity context (${name}); preserve drafts and use explicit recovery before migrating legacy shadow IDs.`, { path: name });
    }
  };
  check();
  const checked = async <T>(operation: () => Promise<T>): Promise<T> => {
    check();
    const value = await operation();
    check();
    return value;
  };
  if (checkpoint) await checked(checkpoint);
  const migration = await ensureExternalProjectDataDocument(document, {
    put: request => checked(() => store.put(request)),
    flushPending: async () => {
      if (checkpoint) await checked(checkpoint);
      await checked(() => store.flushPending());
    },
    collectReferences: value => { check(); return store.collectReferences(value); },
    validateReferences: refs => checked(() => store.validateReferences(refs)),
  });
  assertCurrent();
  if (checkpoint) await checked(checkpoint);
  // A resource/codec failure must not leave a newly committed but unloadable ABI.
  const restored = materialize ? await materializeGenericProjectDataValues(migration.document, {
    resolve: <T>(ref: AilyDataRef) => checked(() => store.resolve<T>(ref)),
  }) : migration.document;
  assertCurrent();
  let publication: ProjectFileWriteResult | undefined;
  let deferredNormalization: DeferredProjectDataNormalization | undefined;
  // Candidate field edits also need publication, even when the schema/payloads are already normalized.
  const changed = updated.changed || migration.documentChanged || identities.changes.length > 0
    || legacy.fields.length > 0 || legacy.shapes.length > 0 || legacy.types.length > 0;
  let persistedText = originalContent === undefined ? undefined : changed ? JSON.stringify(migration.document) : originalContent;
  if (originalContent !== undefined) {
    // Even an unchanged document must still match the bytes read for this load.
    // Exact no-op publication takes the lock/CAS path without rewriting the file.
    const defer = () => {
      deferredNormalization = Object.freeze({ mode: loadOnly ? 'load' : 'other', projectPath, originalContent, persistedText: persistedText! });
      deferredNormalizations.add(deferredNormalization);
      // The native loader acknowledges the actual old bytes, not an unpublished candidate.
      persistedText = originalContent;
    };
    // The native loader validates changed data in memory first, including a
    // legacy project before its first generation. Fresh template initialization
    // retains its existing empty-identity precondition under the host lock.
    if (changed && (loadOnly || hasAbsIdentityContext(projectPath, files) !== false)) defer();
    else {
      const publicationGuard = () => {
        check();
        // Repeated synchronously inside the host's shared publication lock.
        // Another process may have created an ABS generation during resource I/O.
        if (changed && hasAbsIdentityContext(projectPath, files) !== false) throw new AbsNormalizationDeferred();
      };
      try {
        publication = await publishProjectText(projectPath, 'project.abi', persistedText!,
          originalContent, publicationGuard, files,
          changed ? { backup: 'project-data', ...(identities.changes.length ? { migrateLegacyShadowIds: true as const } : {}) } : {});
      } catch (error) {
        // Only a confirmed precommit guard rejection is deferrable. Unknown
        // acknowledgements and actual disk conflicts retain their normal errors.
        if (!(error instanceof AbsNormalizationDeferred)) throw error;
        defer();
      }
    }
  }
  // A confirmed old-context commit stays committed, but its load result is not reusable.
  assertCurrent();
  return { document: restored, persistedText, migration, publication, deferredNormalization, identityMigration: identities.changes,
    legacyFieldMigration: legacy.fields, legacyShapeMigration: legacy.shapes, legacyTypeMigration: legacy.types };
}
