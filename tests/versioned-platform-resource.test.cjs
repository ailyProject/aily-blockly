'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { promisify } = require('node:util');
const tar = require('tar');

const exec = promisify(execFile);
const installer = path.join(__dirname, '../child/scripts/install-versioned-platform-resource.js');
const name = '@aily-project/tool-idf_esp32s3';

function write(file, content) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
}

async function packFixture(root, manifest, files) {
    const directory = path.join(root, 'registry', manifest.name, manifest.version);
    write(path.join(directory, 'package', 'package.json'), JSON.stringify(manifest));
    for (const [filename, source] of Object.entries(files)) write(path.join(directory, 'package', filename), source);
    const archive = path.join(directory, 'package.tgz');
    await tar.c({ cwd: directory, file: archive, gzip: true }, ['package']);
    const body = fs.readFileSync(archive);
    return { manifest, body, integrity: `sha512-${createHash('sha512').update(body).digest('base64')}` };
}

async function createRegistry(t, packages, serveResource = () => false) {
    const archives = new Map(packages.map((item, index) => [`/archives/${index}.tgz`, item]));
    const server = http.createServer((request, response) => {
        const route = decodeURIComponent(request.url);
        const pkg = archives.get(route);
        if (pkg) {
            response.end(pkg.body);
            return;
        }
        const matches = [...archives].filter(([, item]) => route === '/' + item.manifest.name);
        if (matches.length) {
            const versions = Object.fromEntries(matches.map(([archive, item]) => [item.manifest.version, {
                ...item.manifest,
                dist: { tarball: registry + archive, integrity: item.integrity },
            }]));
            response.setHeader('content-type', 'application/json');
            response.end(JSON.stringify({ name: matches[0][1].manifest.name, 'dist-tags': { latest: Object.keys(versions).at(-1) }, versions }));
            return;
        }
        if (!serveResource(route, response)) response.writeHead(404).end();
    });
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const registry = `http://127.0.0.1:${server.address().port}`;
    return registry;
}

async function idfFixtures(root) {
    const packages = [];
    for (const [version, complete, exitCode] of [
        ['5.5.1', true, 0],
        ['5.5.2', true, 1],
        ['5.5.3', false, 0],
    ]) {
        packages.push(await packFixture(root, {
            name, version, scripts: { preinstall: 'node preinstall.js', postinstall: 'node postinstall.js' },
        }, {
            'preinstall.js': `require('node:fs').writeFileSync('prepared', 'yes');`,
            'postinstall.js': `
                const fs = require('node:fs');
                const path = require('node:path');
                require('node:assert/strict').equal(fs.readFileSync('prepared', 'utf8'), 'yes');
                const flags = path.join(process.env.AILY_TOOLS_PATH, 'esp32-arduino-libs@${version}', 'esp32s3', 'flags');
                fs.mkdirSync(flags, { recursive: true });
                fs.writeFileSync(path.join(flags, 'includes'), 'includes ${version}');
                if (${complete}) fs.writeFileSync(path.join(flags, 'defines'), 'defines ${version}');
                process.exitCode = ${exitCode};
            `,
        }));
    }
    return packages;
}

function makeRoot(t) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'aily-platform-fixture-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}

function fixtureEnvironment(root, settings) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        !/^(?:npm_config_|AILY_REPAIR_READONLY_NPM_PREFIX$)/i.test(key)));
    const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') || 'PATH';
    env[pathKey] = [path.dirname(process.execPath), env[pathKey]].filter(Boolean).join(path.delimiter);
    return Object.assign(env, {
        npm_config_cache: path.join(root, 'npm-cache'),
        npm_config_userconfig: path.join(root, 'user.npmrc'),
        npm_config_globalconfig: path.join(root, 'global.npmrc'),
        npm_config_fetch_retries: '0',
    }, settings);
}

async function standardFixture(root, fixture) {
    const { name, version, kind, rootKey, output, files, archiveBody } = fixture;
    const suffix = kind === 'sdk' ? '/sdk' : `/${kind === 'compiler' ? 'compilers' : 'tools'}/\${osInfo.platform}/\${osInfo.arch}`;
    return packFixture(root, {
        name, version,
        description: 'Auto-generated dummy package from aily blockly edge network',
        scripts: { postinstall: 'node ./postinstall.js', uninstall: 'node ./uninstall.js' },
    }, {
        'postinstall.js': `
            const fs = require('node:fs');
            const path = require('node:path');
            const assert = require('node:assert/strict');
            const srcDir = __dirname;
            const packageJson = require('./package.json');
            const packageName = packageJson.name.replace('@aily-project/${kind}-', '');
            function getZipBaseUrls() {
                const osInfo = { platform: process.platform, arch: process.arch };
                return JSON.parse(process.env.AILY_ZIP_URLS).map((baseUrl) => \`\${baseUrl}${suffix}\`);
            }
            function getZipFileName() {
                return \`\${packageName}@\${packageJson.version}.7z\`;
            }
            function getZipFile() {
                const zipFileName = getZipFileName();
                const filePath = path.join(srcDir, zipFileName);
                if (fs.existsSync(filePath)) {
                    return Promise.resolve(zipFileName);
                }
                throw new Error('Expected a staged archive from ' + getZipBaseUrls().join(', '));
            }
            getZipFile().then(zipFileName => {
                assert.equal(fs.readFileSync(path.join(srcDir, zipFileName), 'utf8'), ${JSON.stringify(archiveBody)});
                const destination = path.join(process.env.${rootKey}, ${JSON.stringify(output)});
                for (const file of ${JSON.stringify(files)}) {
                    const target = path.join(destination, file);
                    fs.mkdirSync(path.dirname(target), { recursive: true });
                    fs.writeFileSync(target, ${JSON.stringify(archiveBody)});
                }
            });
        `,
    });
}

test('installing an exact IDF payload preserves sibling chips, previous versions and shared npm records', async t => {
    const root = makeRoot(t);
    const appData = path.join(root, 'shared');
    const tools = path.join(appData, 'tools');
    const flags = (version, chip, file) => path.join(tools, 'esp32-arduino-libs@' + version, chip, 'flags', file);
    const existing = new Map([
        [path.join(appData, 'package.json'), JSON.stringify({ name: 'shared', dependencies: { [name]: '5.4.0' } })],
        [path.join(appData, 'package-lock.json'), JSON.stringify({ name: 'shared', lockfileVersion: 3, packages: {} })],
        [path.join(appData, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '5.4.0' })],
        [flags('5.4.0', 'esp32s3', 'includes'), 'old version includes'],
        [flags('5.4.0', 'esp32s3', 'defines'), 'old version defines'],
        [flags('5.5.1', 'esp32c3', 'includes'), 'sibling includes'],
        [flags('5.5.1', 'esp32c3', 'defines'), 'sibling defines'],
        [flags('5.5.2', 'esp32s3', 'includes'), 'interrupted extraction from before this request'],
    ]);
    for (const [file, content] of existing) write(file, content);
    const registry = await createRegistry(t, await idfFixtures(root));
    const encodedRegistry = Buffer.from(registry).toString('base64');
    const env = fixtureEnvironment(root, {
        AILY_APPDATA_PATH: appData,
        AILY_TOOLS_PATH: tools,
    });
    const install = version => exec(process.execPath, [installer, name, version, encodedRegistry], { cwd: appData, env, timeout: 30_000 });
    const checkPreserved = () => {
        for (const [file, content] of existing) assert.equal(fs.readFileSync(file, 'utf8'), content, file);
        assert.ok(fs.readdirSync(tools).every(entry => !entry.startsWith('.aily-platform-stage-')));
    };

    await install('5.5.1');
    existing.set(flags('5.5.1', 'esp32s3', 'includes'), 'includes 5.5.1');
    existing.set(flags('5.5.1', 'esp32s3', 'defines'), 'defines 5.5.1');
    checkPreserved();

    await assert.rejects(install('5.5.2'), { message: /Platform package installation failed/ });
    assert.equal(fs.existsSync(flags('5.5.2', 'esp32s3', 'defines')), false);
    checkPreserved();

    await assert.rejects(install('5.5.3'), { message: /Package did not materialize/ });
    assert.equal(fs.existsSync(path.join(tools, 'esp32-arduino-libs@5.5.3')), false);
    checkPreserved();

    await assert.rejects(install('5.5.99'), error => {
        assert.match(error.stderr, /npm (?:error|ERR!) code ETARGET/i);
        assert.ok(error.stderr.includes(`No matching version found for ${name}@5.5.99`));
        return true;
    });
    assert.equal(fs.existsSync(path.join(tools, 'esp32-arduino-libs@5.5.99')), false);
    checkPreserved();
});

test('standard compiler, SDK and tool wrappers share archive failover and retain their installation layout', async t => {
    const root = makeRoot(t);
    const version = '1.2.3';
    const windows = process.platform === 'win32';
    const intel = windows ? ['x64', 'ia32'].includes(process.arch) : !/^(arm|aarch)/i.test(process.arch);
    const platformPath = `${process.platform}/${intel ? 'intel' : 'arm'}`;
    const fixtures = [
        { kind: 'compiler', resource: 'fixture-gcc', route: `/compilers/${platformPath}`, rootKey: 'AILY_COMPILERS_PATH',
            output: `fixture-gcc@${version}`, files: [windows ? 'bin/gcc.exe' : 'bin/gcc'] },
        { kind: 'compiler', resource: 'pqt-gcc', version: '4.1.0', route: `/compilers/${platformPath}`,
            rootKey: 'AILY_COMPILERS_PATH', output: 'pqt-gcc@4.1.0-1aec55e',
            files: [windows ? 'bin/arm-none-eabi-g++.exe' : 'bin/arm-none-eabi-g++'] },
        { kind: 'sdk', resource: 'fixture-core', route: '/sdk', rootKey: 'AILY_SDK_PATH',
            output: `fixture-core_${version}`, files: ['boards.txt', 'platform.txt'] },
        { kind: 'tool', resource: 'fixture-tool', route: `/tools/${platformPath}`, rootKey: 'AILY_TOOLS_PATH',
            output: `fixture-tool@${version}`, files: [windows ? 'bin/fixture.exe' : 'bin/fixture'] },
    ].map(({ version: resourceVersion = version, ...fixture }) => ({
        ...fixture, version: resourceVersion,
        name: `@aily-project/${fixture.kind}-${fixture.resource}`,
        archiveRoute: `${fixture.route}/${fixture.resource}@${resourceVersion}.7z`,
        archiveBody: `small ${fixture.kind} archive fixture`,
    }));
    const packages = await Promise.all(fixtures.map(fixture => standardFixture(root, fixture)));
    const requests = [];
    const registry = await createRegistry(t, packages, (route, response) => {
        const fixture = fixtures.find(({ archiveRoute }) => route === '/primary' + archiveRoute || route === '/backup' + archiveRoute);
        if (!fixture) return false;
        requests.push(route);
        if (route.startsWith('/primary/')) response.writeHead(503).end();
        else response.writeHead(200, { 'Content-Length': Buffer.byteLength(fixture.archiveBody) }).end(fixture.archiveBody);
        return true;
    });
    const env = fixtureEnvironment(root, {
        AILY_APPDATA_PATH: root,
        AILY_ZIP_URL: registry + '/primary',
        AILY_ZIP_URLS: JSON.stringify([registry + '/primary', registry + '/backup']),
        ...Object.fromEntries(fixtures.map(({ kind, rootKey }) => [rootKey, path.join(root, kind)])),
    });
    const encodedRegistry = Buffer.from(registry).toString('base64');
    const installed = new Map();
    for (const fixture of fixtures) {
        const base = env[fixture.rootKey];
        await exec(process.execPath, [installer, fixture.name, fixture.version, encodedRegistry], { cwd: root, env, timeout: 10_000 });
        for (const file of fixture.files) {
            assert.equal(fs.readFileSync(path.join(base, fixture.output, file), 'utf8'), fixture.archiveBody);
        }
        installed.set(base, [...(installed.get(base) || []), fixture.output]);
        assert.deepEqual(fs.readdirSync(base).sort(), installed.get(base).sort());
    }
    assert.deepEqual(requests, fixtures.flatMap(({ archiveRoute }) => ['/primary' + archiveRoute, '/backup' + archiveRoute]));
});
