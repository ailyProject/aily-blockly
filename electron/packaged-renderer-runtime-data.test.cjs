const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createPackagedRendererServer } = require('./packaged-renderer-server');

test('versioned execution assets serve only the inventoried bytes', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'renderer-runtime-data-'));
  const server = createPackagedRendererServer({ strictPublicFiles: true, runtimeDataAssets: true });
  t.after(async () => {
    await server.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  const dir = 'releases/' + 'a'.repeat(64) + '/assets/python';
  const payload = Buffer.from('runtime package');
  const resource = { path: dir + '/stdlib.zip', bytes: payload.length, sha256: createHash('sha256').update(payload).digest('hex') };
  await fs.mkdir(path.join(root, dir), { recursive: true });
  await fs.mkdir(path.join(root, 'runtime'));
  await fs.writeFile(path.join(root, 'index.html'), '<title>runtime</title>');
  await fs.writeFile(path.join(root, resource.path), payload);
  await fs.writeFile(path.join(root, dir, 'unlisted.zip'), payload);
  await fs.writeFile(path.join(root, 'runtime/resource-manifest.json'), JSON.stringify({
    schemaVersion: 1, kind: 'aily-wasm-resource-manifest', assets: [resource],
  }));

  const { origin } = await server.start({ rootDirectory: root });
  const url = origin + '/' + resource.path;
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), payload);
  assert.equal((await fetch(origin + '/' + dir + '/unlisted.zip')).status, 404);

  await fs.writeFile(path.join(root, resource.path), Buffer.alloc(payload.length));
  assert.equal((await fetch(url)).status, 409);
});
