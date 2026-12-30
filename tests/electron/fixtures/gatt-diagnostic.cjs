'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after } = require('node:test');
const { createGattAdmissionDiagnostic } = require('../../../electron/subapp-gatt-main-ipc');

const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gatt-diagnostic-'));
const root = path.join(directory, 'logs');
fs.mkdirSync(root, { mode: 0o700 });
after(() => fs.rmSync(directory, { recursive: true, force: true }));

module.exports = {
    root,
    createGattAdmissionDiagnostic: options => createGattAdmissionDiagnostic(options, root),
};
