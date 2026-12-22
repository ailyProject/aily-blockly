const assert = require('node:assert/strict');
const { LibraryDependencies } = require('../../../electron/library-dependencies');
const { LibraryDependencySessions } = require('../../../electron/library-dependency-sessions');
const { historySourceRoots } = require('../../../electron/library-history-local-sources');

// Reproduce the legacy checkpoint and failure after npm published its inputs.
// The owning process must exit for a fresh manager to recover this operation.
const [root, request] = process.argv.slice(2);
const api = new LibraryDependencies();
const publish = api.environment.publishCheckpoint.bind(api.environment);
api.environment.publishCheckpoint = (project, record) => {
  record.localSourceDirectoryMode = 0o777 & ~process.umask();
  return publish(project, record);
};
api.environment.historySourcePlans = (_, operation) => historySourceRoots(operation.record.request.localSources);
assert.rejects(new LibraryDependencySessions(api).run('mutate', root, JSON.parse(request)),
  { code: 'LIBRARY_HISTORY_RECOVERY_CONFLICT' }).catch(error => { console.error(error); process.exitCode = 1; });
