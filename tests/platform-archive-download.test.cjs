'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { downloadPlatformArchive } = require('../child/scripts/platform-archive-download.cjs');

const archiveName = 'esp-rv32@15.2.0.7z';
const chunkSize = 160 * 1024;
const archive = Buffer.alloc(chunkSize * 8, 42);
Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]).copy(archive);

async function downloadFixture(t, respond, withBackup = false) {
    const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'aily-compiler-download-'));
    t.after(() => fs.rm(stage, { recursive: true, force: true }));
    const requests = [];
    const server = http.createServer((request, response) => {
        const source = request.url.split('/')[1];
        requests.push(source);
        respond(source, response);
    });
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
    }));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const sources = withBackup ? [`${baseUrl}/primary`, `${baseUrl}/backup`] : [`${baseUrl}/primary`];
    return {
        requests,
        stage,
        destination: path.join(stage, archiveName),
        env: { AILY_ZIP_URL: sources[0], AILY_ZIP_URLS: JSON.stringify(sources) },
    };
}

function startArchive(response) {
    response.writeHead(200, { 'Content-Length': archive.length });
}

test('receiving bytes keeps the archive download alive past one idle window', { timeout: 6000 }, async t => {
    const fixture = await downloadFixture(t, (_source, response) => {
        startArchive(response);
        let offset = chunkSize;
        response.write(archive.subarray(0, offset));
        const sendChunk = setInterval(() => {
            const chunk = archive.subarray(offset, offset + chunkSize);
            offset += chunk.length;
            if (offset === archive.length) {
                clearInterval(sendChunk);
                response.end(chunk);
            } else {
                response.write(chunk);
            }
        }, 80);
        response.once('close', () => clearInterval(sendChunk));
    });

    await downloadPlatformArchive('compiler', archiveName, fixture.destination, fixture.env, {
        idleTimeoutMs: 300,
        retryDelayMs: 10,
    });

    assert.deepEqual(fixture.requests, ['primary']);
    assert.deepEqual(await fs.readFile(fixture.destination), archive);
});

test('a stalled primary switches directly to the backup archive source', { timeout: 6000 }, async t => {
    const fixture = await downloadFixture(t, (source, response) => {
        startArchive(response);
        if (source === 'primary') {
            response.write(archive.subarray(0, chunkSize));
            return;
        }
        response.end(archive);
    }, true);

    await downloadPlatformArchive('compiler', archiveName, fixture.destination, fixture.env, {
        idleTimeoutMs: 150,
        retryDelayMs: 10,
    });

    assert.deepEqual(fixture.requests, ['primary', 'backup']);
    assert.deepEqual(await fs.readFile(fixture.destination), archive);
    assert.deepEqual(await fs.readdir(fixture.stage), [archiveName]);
});

test('when both sources fail, retry the same source order and clean up partial archives', { timeout: 6000 }, async t => {
    const fixture = await downloadFixture(t, (source, response) => {
        if (source === 'primary') {
            startArchive(response);
            response.write(archive.subarray(0, chunkSize));
            return;
        }
        response.writeHead(503).end();
    }, true);

    await assert.rejects(downloadPlatformArchive('compiler', archiveName, fixture.destination, fixture.env, {
        idleTimeoutMs: 150,
        retryDelayMs: 10,
    }));

    assert.deepEqual(fixture.requests, ['primary', 'backup', 'primary', 'backup', 'primary', 'backup']);
    assert.deepEqual(await fs.readdir(fixture.stage), []);
});
