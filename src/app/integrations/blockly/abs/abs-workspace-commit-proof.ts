import { observeNativeHead, readNativeProjectCommit } from './native-project-store';
import { AbsBaselineStore } from './abs-baseline-store';
import { generationEvidence, type AbsGenerationEvidence } from './abs-generation-protocol';
import { openAbsHostStorage } from './abs-host-storage';
import { absJson, hashAbsText } from './abs-identity-map';
import { acceptedSourceMatches } from './abs-workspace-mode';

export interface WorkspaceCommitProof {
  current: 'matches' | 'changed' | 'unknown';
  /** Canonical published ABS. project.abs may contain an independent draft. */
  acceptedSource?: string;
}

/** Observe a Host result, never a caller-selected generation. Only the
 * durable output is compared here. The live canvas has a separate revision. */
export async function observeWorkspaceCommit(result: Record<string, any>, project: string,
  assertCurrent: () => void): Promise<WorkspaceCommitProof> {
  const unknown: WorkspaceCommitProof = { current: 'unknown' };
  try {
    const output = result?.['receipt']?.output as AbsGenerationEvidence, binding = output?.binding;
    if (result?.['ok'] !== true || result['operation'] !== 'abs_apply' || result['project'] !== project
      || result['publication']?.status !== 'COMMITTED' || result['receipt']?.validation?.scope !== 'complete-generation'
      || binding?.scope?.projectKey !== project || absJson(result['evidence']) !== absJson(output)) return unknown;
    const port = await openAbsHostStorage(project, assertCurrent);
    if (!port.attachment || await port.read('prepared.json') !== null) return unknown;
    if (result['publication'].native === true) {
      const request = result['receipt'].requestId, source = result['abs'];
      if (typeof source !== 'string' || await hashAbsText(source) !== binding.absHash
        || new TextEncoder().encode(source).byteLength !== output.absBytes) return unknown;
      const saved = await readNativeProjectCommit(port, request, assertCurrent);
      if (!saved?.abiSaved || saved.generation !== binding.generation || saved.abiHash !== binding.abiHash) return unknown;
      const current = await observeNativeHead(port, assertCurrent);
      assertCurrent();
      return current.generation === saved.generation && current.requestId === request && current.abiHash === saved.abiHash
        ? { current: 'matches', acceptedSource: source } : { current: 'changed' };
    }
    const store = new AbsBaselineStore(port, binding.scope), mode = await store.workspaceMode();
    const head = await store.readCommittedSnapshot();
    if (!head?.abi || head.projection.map.scope.projectKey !== project) return unknown;
    const changed = head.projection.map.generation !== binding.generation;
    const original = changed ? await store.inspectCommittedAncestor(binding.generation) : head;
    if (!original || absJson(await generationEvidence(original.projection, original.abi)) !== absJson(output)) return unknown;
    const disk = await store.captureDisk();
    if (!await store.matchesAcceptedDisk(head, disk)) return unknown;
    if (mode === 'project-v1') {
      const proof = result['acceptedSource'];
      if (!acceptedSourceMatches(proof, binding, port.attachment) || proof.committedHash !== original.pointerHash
        || !changed && absJson(await store.acceptedSourceProof(binding.generation)) !== absJson(proof)) return unknown;
    }
    // Do not run repair, admission, or publication while answering a query.
    const latest = await store.captureDisk(), pointer = await port.read('committed.json');
    if (latest.abi !== disk.abi || latest.abs !== disk.abs || latest.map !== disk.map
      || !pointer || await hashAbsText(pointer) !== head.pointerHash
      || await store.workspaceMode() !== mode || await port.read('prepared.json') !== null) return unknown;
    assertCurrent();
    return changed ? { current: 'changed' } : { current: 'matches', acceptedSource: original.projection.abs };
  } catch { return unknown; }
}
