'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdir, readFile, writeFile, access } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

async function waitUntil(condition, description) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await delay(50);
  }
  assert.fail(description);
}

async function absent(filename) {
  try {
    await access(filename);
    return false;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
}

function exitedFixturePid() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code !== 0 || signal || !child.pid) {
        reject(new Error(`Failed to create an exited CLI bridge fixture (${code ?? signal})`));
        return;
      }
      resolve(child.pid);
    });
  });
}

async function main() {
  const [resources, profile] = process.argv.slice(2);
  assert.equal(path.resolve(os.homedir()).toLowerCase(), path.resolve(profile).toLowerCase());
  const { getBridgeDir, startCliBridge } = require(path.join(resources, 'app.asar/electron/cli-bridge.js'));
  const directory = getBridgeDir();
  assert.equal(path.resolve(directory).toLowerCase(),
    path.join(profile, '.aily-blockly', 'cli-bridge').toLowerCase());

  const stalePid = await exitedFixturePid();
  const staleFile = path.join(directory, `${stalePid}.json`);
  const activeFile = path.join(directory, `${process.pid}.json`);
  await mkdir(directory, { recursive: true });
  await writeFile(staleFile, JSON.stringify({ pid: stalePid, token: 'a'.repeat(32) }), { flag: 'wx' });

  const bridge = startCliBridge({ getStatus: () => ({ project: null }) });
  try {
    await waitUntil(() => bridge.getPort() !== null, 'Packaged CLI bridge was not published');
    const { pid, port, processCreated } = JSON.parse(await readFile(activeFile, 'utf8'));
    assert.equal(pid, process.pid);
    assert.equal(port, bridge.getPort());
    assert.match(processCreated, /^\d+$/, 'Packaged observer did not establish current host identity');
    const response = await fetch(`http://127.0.0.1:${port}/ping`, { signal: AbortSignal.timeout(2000) });
    assert.equal(response.status, 200);
    await waitUntil(() => absent(staleFile), 'Packaged discovery helper did not remove the legacy stale record');
    assert.equal(JSON.parse(await readFile(activeFile, 'utf8')).pid, process.pid);
  } finally {
    bridge.close();
  }
  assert.equal(await absent(activeFile), true, 'Current discovery file remains after CLI bridge close');
  console.info('PACKAGED_WINDOWS_CLI_DISCOVERY_OK');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
