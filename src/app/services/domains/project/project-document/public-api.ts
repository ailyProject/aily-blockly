// Pure document helpers are also consumed by the isolated Blockly runtime.
export * from '../project-document-json';
export { isPlainProjectJsonObject } from '../project-json-object';
export { migrateLegacyShadowIdentities, ProjectBlockIdentityError, type ShadowIdentityChange } from '../legacy-shadow-identities';
export { collectProjectBlockLocations, type ProjectBlockLocation } from '../project-data/project-data-payloads';
