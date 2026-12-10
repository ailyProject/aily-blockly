import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Use the Agent's native ESM loader outside the Playwright worker.
const [, , agentRoot, project] = process.argv;
const load = (module) => import(pathToFileURL(path.join(agentRoot, 'packages/aily-agent/dist', module)).href);
const [{ workspaceHistoryDir }, { WorkspaceHistoryStore }, { HistoryCandidateStore }] = await Promise.all([
  load('app-paths.js'),
  load('extensions/pi-workspace-history/store.js'),
  load('extensions/pi-workspace-history/candidate-store.js'),
]);
const { capture, source, edits } = JSON.parse(readFileSync(0, 'utf8'));
const owner = { sessionId: randomUUID(), intentAnchorId: randomUUID() };
const store = new HistoryCandidateStore(new WorkspaceHistoryStore(project, workspaceHistoryDir(project)));
const { ref } = await store.prepareOpen(capture, owner, {
  sessionId: owner.sessionId,
  branchIds: [owner.intentAnchorId],
}, source, undefined, [edits]);
process.stdout.write(JSON.stringify(ref));
