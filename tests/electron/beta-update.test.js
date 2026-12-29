'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createRequire } = require('node:module');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createBetaServer } = require('../../scripts/beta-server.cjs');

test('local Beta checks and reauthorization use separate product tickets, manifests and packages', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'beta-updater-'));
  const email = 'test@example.invalid';
  let allowed = true;
  const server = createBetaServer(home, async () => Response.json({
    status: 200, data: { email, permissions: allowed ? ['feature-preview:access'] : [] },
  }));
  t.after(() => {
    server.close();
    server.closeAllConnections();
    fs.rmSync(home, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const releases = path.join(home, 'releases');
  const readIdentity = async () => ({ email, token: 'fixture' });

  // Exercise the production client and GenericProvider on an ephemeral loopback port.
  const file = require.resolve('../../electron/beta-update');
  const target = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module: target, require: createRequire(file),
    process: { platform: 'darwin', env: { AILY_BETA_HOME: home } },
    fetch: (url, options) => fetch(origin + new URL(url).pathname, options),
    encodeURIComponent,
  }, { filename: file });
  const { authorizeBeta, checkBetaUpdate, authorizeBetaDownload } = target.exports;
  const executor = {
    async request({ path, headers }) {
      const response = await fetch(origin + path, { headers });
      assert.equal(response.status, 200);
      return response.text();
    },
  };
  const updater = {
    createProviderRuntimeOptions: () => ({ platform: 'darwin', executor }),
    isUpdaterActive: () => true,
    isUpdateAvailable: async () => true,
  };

  for (const product of ['coder', 'blockly']) {
    const other = product === 'coder' ? 'blockly' : 'coder';
    const channel = product === 'coder' ? 'latest-coder-mac' : 'latest-mac';
    const otherChannel = product === 'coder' ? 'latest-mac' : 'latest-coder-mac';
    for (const flavor of ['cn', 'global']) {
      const name = 'aily-' + product + (flavor === 'cn' ? '-CN' : '') + '-macos-2.0.0-beta.1-arm64.zip';
      const payload = Buffer.from(name);
      const sha512 = createHash('sha512').update(payload).digest('base64');
      const manifest = path.join(releases, channel + (flavor === 'cn' ? '-cn' : '') + '.yml');
      const entry = { version: '2.0.0-beta.1', files: [{ url: name, sha512 }] };
      fs.writeFileSync(manifest, JSON.stringify(entry));
      fs.writeFileSync(path.join(releases, name), payload);
      const access = await authorizeBeta(readIdentity, undefined, product);
      const result = await checkBetaUpdate(updater, flavor, access);
      assert.equal(result.status, 'available');
      assert.equal(result.info.files[0].url, name);
      await authorizeBetaDownload(result, readIdentity);
      const headers = result.provider.fileExtraDownloadHeaders;
      assert.notEqual(headers.Authorization, access.headers.Authorization);
      const get = filename => fetch(origin + '/' + flavor + '/' + filename, { headers });
      assert.equal(await (await get(name)).text(), name);
      assert.equal((await get(otherChannel + '.yml')).status, 404);
      assert.equal((await get(name.replace(product, other))).status, 404);
      fs.writeFileSync(manifest, JSON.stringify({ ...entry, files: [{ url: name.replace(product, other), sha512 }] }));
      await assert.rejects(checkBetaUpdate(updater, flavor, access), /Invalid Beta installer/);
      fs.writeFileSync(manifest, JSON.stringify({ ...entry, ailyBuildProduct: other }));
      await assert.rejects(checkBetaUpdate(updater, flavor, access), /Invalid Beta installer/);
      fs.writeFileSync(manifest, JSON.stringify(entry));
      allowed = false;
      await assert.rejects(authorizeBetaDownload(result, readIdentity), { code: 'BETA_ACCESS_REVOKED' });
      allowed = true;
    }
  }
  const legacy = await fetch(origin + '/authorize', {
    method: 'POST', headers: { Authorization: 'Bearer fixture', 'X-Aily-Email': email },
  });
  const headers = { Authorization: 'Bearer ' + await legacy.text() };
  assert.equal((await fetch(origin + '/global/latest-mac.yml', { headers })).status, 200);
  assert.equal((await fetch(origin + '/global/latest-coder-mac.yml', { headers })).status, 404);
});
