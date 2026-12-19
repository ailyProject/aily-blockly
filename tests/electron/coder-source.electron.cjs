// Windows Electron's path stat can omit the volume even when regular Node
// returns it. Exercise the production filesystem APIs with Electron's libuv.
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'AILY_CHILD_PATH']) delete env[key];
const result = spawnSync(require('electron'), ['--test',
  path.join(__dirname, 'coder-source-access.test.cjs'),
  path.join(__dirname, 'coder-workspace.test.cjs'),
], { stdio: 'inherit', windowsHide: true, env });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
