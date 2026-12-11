const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { LibraryDependencies } = require('../../../electron/library-dependencies');
const { openProjectSyncStorage } = require('../../../electron/project-sync-storage');

async function main() {
  const [root, bundle, inputPath] = process.argv.slice(2);
  const { request, plan } = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  const input = JSON.parse(fs.readFileSync(path.join(root, 'r0-input.json'), 'utf8'));
  const guard = () => {};
  const storage = await openProjectSyncStorage(root, guard);
  const kernel = require(bundle), operations = new kernel.AbsOperationJournal(storage, root);
  const { ref } = await operations.beginDocumentSave({ request, document: input.baseProjection.document, disk: input.next.expected }, guard);
  const libraries = new LibraryDependencies({ run: async () => {
    assert.equal(fs.readFileSync(path.join(root, 'package.json'), 'utf8'), plan.files['package.json'].content);
    process.send(ref);
    await new Promise(() => { setInterval(() => {}, 60_000); }); // Parent terminates the original Main owner.
  } });
  await libraries.configure(root, { ...plan, programRef: ref });
}

main().catch(error => { console.error(error); process.exitCode = 1; });
