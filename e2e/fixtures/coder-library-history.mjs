import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [agentRoot, project, operation, inputJson] = process.argv.slice(2);
const input = JSON.parse(inputJson);
const dist = path.join(agentRoot, path.basename(agentRoot) === 'aily-agent' ? 'dist' : 'packages/aily-agent/dist');
const load = modulePath => import(pathToFileURL(path.join(dist, `${modulePath}.js`)).href);
const [
  { WorkspaceHistoryRuntime },
  { synchronizeCoderWorkspaceHistory },
  { createWorkspaceFileOperations },
  { subappAgentCall },
] = await Promise.all([
  load('extensions/pi-workspace-history/runtime'),
  load('extensions/pi-workspace-history/coder-workspace-migration'),
  load('operations/filesystem'),
  load('blockly/services/app/main-ui'),
]);

// Use the same Host confirmation, dependency receipt and file operations as Agent.
const history = new WorkspaceHistoryRuntime(project, synchronizeCoderWorkspaceHistory, 'coder');
try {
  let result;
  if (operation === 'publish') {
    await history.begin(undefined);
    assert.equal(history.executionMode, 'project-v1');
    assert.ok(['install', 'remove'].includes(input.action));
    const change = await history.withCoderDependencyChange(() => subappAgentCall({
      toolId: 'aily-coder-editor',
      tool: `coder_library_${input.action}`,
      params: { libraryRef: input.libraryRef, version: '1.0.0' },
      sessionId: 'coder-save-e2e',
      requestId: randomUUID(),
      context: { workspaceRoot: project, developmentMode: 'coder' },
    }));
    assert.equal(change.ok, true, JSON.stringify(change));
    assert.notEqual(change.result?.dependencyHistory?.status, 'unavailable', 'Host did not provide the Coder dependency receipt');
    const files = createWorkspaceFileOperations(project, history, { allowsApprovedExternalPath: () => false });
    await files.write.writeFile(input.source, input.code);
    result = await history.finalize();
    assert.ok(result?.turnCommitIds.flat().length, 'Agent did not commit the Coder changes');
  } else if (operation === 'revert') {
    result = await history.revertTurn(input.historySessionId, input.turnIndex);
  } else if (operation === 'reapply') {
    result = await history.reapplyTurn(input.historySessionId, input.turnIndex);
  } else {
    throw new Error(`Unsupported Coder history operation ${operation}`);
  }
  console.log(JSON.stringify(result));
} finally {
  await history.dispose();
}
