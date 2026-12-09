'use strict';

const fs = require('node:fs');
const { get: getHttp } = require('node:http');
const { get: getHttps } = require('node:https');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { setTimeout: delay } = require('node:timers/promises');

const MIB = 1024 * 1024;
const DOWNLOAD_ATTEMPTS = 3;
const ARCHIVE_FOLDERS = { sdk: 'sdk', compiler: 'compilers', tool: 'tools' };

function archiveUrls(kind, archiveName, env) {
    const normalize = url => typeof url === 'string' ? url.trim().replace(/\/+$/, '') : '';
    const primary = normalize(env.AILY_ZIP_URL);
    let sources = [];
    if (env.AILY_ZIP_URLS) {
        try {
            const configured = JSON.parse(env.AILY_ZIP_URLS);
            if (Array.isArray(configured)) sources = configured.map(normalize).filter(Boolean);
        } catch { /* Use the explicitly selected single source if the list cannot be read. */ }
    }
    if (primary && !sources.includes(primary)) sources = [primary];
    const arm = process.platform === 'win32'
        ? process.arch !== 'x64' && process.arch !== 'ia32'
        : /^(arm|aarch)/i.test(process.arch);
    const arch = arm ? 'arm' : 'intel';
    const folder = ARCHIVE_FOLDERS[kind];
    const directory = kind === 'sdk' ? folder : `${folder}/${process.platform}/${arch}`;
    return [...new Set(sources)].map(source => `${source}/${directory}/${archiveName}`);
}

function openResponse(url, signal) {
    const protocol = new URL(url).protocol;
    if (protocol !== 'http:' && protocol !== 'https:') throw new Error(`Unsupported download protocol: ${protocol}`);
    const get = protocol === 'https:' ? getHttps : getHttp;
    return new Promise((resolve, reject) => {
        get(url, { signal }, resolve).once('error', reject);
    });
}

async function downloadFromSource(url, destination, idleTimeoutMs) {
    const controller = new AbortController();
    let idleTimer;
    const resetIdleTimer = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => controller.abort(new Error(`No new data received for ${idleTimeoutMs}ms (${url})`)), idleTimeoutMs);
    };
    resetIdleTimer();
    try {
        const response = await openResponse(url, controller.signal);
        if (response.statusCode !== 200) {
            response.destroy();
            throw new Error(`Download failed: HTTP ${response.statusCode} (${url})`);
        }
        const total = Number(response.headers['content-length']) || 0;
        let received = 0;
        let lastProgress = -1;
        const progress = new Transform({
            transform(chunk, _encoding, callback) {
                if (chunk.length) resetIdleTimer();
                received += chunk.length;
                const point = Math.floor(total ? 100 * received / total : received / MIB);
                if (point > lastProgress) {
                    lastProgress = point;
                    const detail = total ? `${(received / MIB).toFixed(2)}MB / ${(total / MIB).toFixed(2)}MB` : `${(received / MIB).toFixed(2)}MB`;
                    process.stdout.write(`\rDownload progress: ${total ? point : '--'}% (${detail})`);
                }
                callback(null, chunk);
            },
        });
        await pipeline(response, progress, fs.createWriteStream(destination), { signal: controller.signal });
        if (!received || (total && received !== total) || fs.statSync(destination).size !== received) {
            throw new Error(`Incomplete platform archive: received ${received} bytes (${url})`);
        }
        process.stdout.write('\n');
    } catch (error) {
        fs.rmSync(destination, { force: true });
        throw controller.signal.reason || error;
    } finally {
        clearTimeout(idleTimer);
    }
}

async function downloadPlatformArchive(kind, archiveName, destination, env, { idleTimeoutMs = 20_000, retryDelayMs = 2_000 } = {}) {
    const urls = archiveUrls(kind, archiveName, env);
    if (!urls.length) throw new Error('Download base URL is not configured (set AILY_ZIP_URL or AILY_ZIP_URLS)');

    for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
        const errors = [];
        for (const [index, url] of urls.entries()) {
            const label = `[Download source ${index + 1}/${urls.length}]`;
            console.log(`${label} Attempting: ${url}`);
            try {
                await downloadFromSource(url, destination, idleTimeoutMs);
                console.log(`${label} Download succeeded`);
                return;
            } catch (error) {
                errors.push(error.message);
                console.warn(`\n${label} Download failed: ${error.message}`);
            }
        }
        if (attempt === DOWNLOAD_ATTEMPTS) {
            throw new Error(`Operation still failed after ${attempt} attempts: All download sources failed: ${errors.join(' | ')}`);
        }
        await delay(retryDelayMs);
    }
}

module.exports = { ARCHIVE_FOLDERS, downloadPlatformArchive };
