'use strict';

const fs = require('node:fs');
const { createHash } = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const { pipeline } = require('node:stream/promises');

const fault = (code, message) => Object.assign(new Error(`${code}: ${message}`), { code });
const duration = (value, fallback) => Number.isFinite(value) && value > 0 ? value : fallback;

// Only the package installer supplies an integrity-bound path under its install lock.
async function readPartial(file, integrity, signal) {
  if (!integrity) return null;

  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe subapp partial download');
  if (!stat.size) return null;

  const [algorithm, expected] = integrity.split('-');
  const hash = createHash(algorithm);

  for await (const chunk of fs.createReadStream(file, { signal })) hash.update(chunk);

  return { size: stat.size, hash, expected };
}

function rangeTotal(headers, offset) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(headers['content-range']);
  if (!match || Number(match[1]) !== offset) return 0;

  const total = Number(match[3]);
  if (!Number.isSafeInteger(total) || total <= offset || Number(match[2]) !== total - 1) return 0;

  const length = headers['content-length'];

  return length === undefined || Number(length) === total - offset ? total : 0;
}

async function downloadFileWithProgress(fileUrl, destination, onProgress, options = {}) {
  const controller = new AbortController();
  const signal = controller.signal;
  const abort = () => controller.abort(options.signal.reason || fault('SUBAPP_CANCELLED', 'Subapp download cancelled'));

  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();

  const timeout = setTimeout(() => controller.abort(fault('SUBAPP_DOWNLOAD_TIMEOUT', 'Subapp download exceeded its time limit')),
    duration(options.downloadTimeoutMs, 5 * 60 * 1000));

  let idle;

  const touch = () => {
    clearTimeout(idle);
    idle = setTimeout(() => controller.abort(fault('SUBAPP_DOWNLOAD_IDLE_TIMEOUT', 'Subapp download stopped receiving data')),
      duration(options.downloadIdleTimeoutMs, 30000));
  };

  const fetch = options.downloadFetch || ((url, settings) => (new URL(url).protocol === 'http:' ? http : https).get(url, settings));

  const request = (url, offset) => new Promise((resolve, reject) => {
    signal.throwIfAborted();

    const headers = { Accept: '*/*', 'Accept-Encoding': 'identity' };
    if (offset) headers.Range = `bytes=${offset}-`;

    const req = fetch(url, { headers, signal });
    const cancel = () => { req.destroy(signal.reason); };
    signal.addEventListener('abort', cancel, { once: true });
    req.once('close', () => signal.removeEventListener('abort', cancel));
    req.once('error', reject);
    req.once('response', resolve);
  });

  try {
    signal.throwIfAborted();

    let partial = await readPartial(destination, options.resumeIntegrity, signal);
    if (partial && partial.hash.copy().digest('base64') === partial.expected) {
      onProgress?.(100);
      return destination;
    }

    touch();

    let current = fileUrl;
    let redirects = Number.isInteger(options.maxRedirects) ? options.maxRedirects : 5;

    while (true) {
      const response = await request(current, partial?.size);
      const status = response.statusCode || 0;

      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        const location = response.headers.location;
        response.destroy();
        if (redirects-- <= 0) throw new Error(`Too many redirects while downloading ${fileUrl}`);

        current = new URL(location, current).toString();
        touch();
        continue;
      }

      const rangeSize = status === 206 && partial ? rangeTotal(response.headers, partial.size) : 0;

      if (partial && (status === 416 || (status === 206 && !rangeSize))) {
        response.destroy();
        partial = null;
        continue;
      }

      if (status !== 200 && !rangeSize) {
        response.destroy();
        throw new Error(`Download failed: HTTP ${status}`);
      }

      // A 200 response to Range is the whole file. Never append it to the prefix.
      const total = rangeSize || Number(response.headers['content-length']) || 0;
      let downloaded = rangeSize ? partial.size : 0;
      let lastPercent = -1;

      response.on('data', chunk => {
        touch();
        if (rangeSize) partial.hash.update(chunk);

        downloaded += chunk.length;
        const percent = Math.min(100, Math.max(0, Math.round(downloaded * 100 / total)));

        if (total && percent !== lastPercent) {
          lastPercent = percent;
          try { onProgress?.(percent); } catch (error) { controller.abort(error); }
        }
      });

      const { O_WRONLY, O_CREAT, O_TRUNC, O_APPEND, O_NOFOLLOW } = fs.constants;
      const flags = O_WRONLY | (O_NOFOLLOW || 0) | (rangeSize ? O_APPEND : O_CREAT | O_TRUNC);
      const output = fs.createWriteStream(destination, { flags });
      await pipeline(response, output, { signal });
      signal.throwIfAborted();

      if (rangeSize && (downloaded !== total || partial.hash.digest('base64') !== partial.expected)) {
        // A damaged prefix cannot be repaired by another range request.
        await fs.promises.unlink(destination);
        partial = null;
        continue;
      }

      onProgress?.(100);
      return destination;
    }
  } catch (error) {
    // pipeline has closed the file before rejecting, including on Windows.
    if (!options.resumeIntegrity) {
      try { await fs.promises.rm(destination, { force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* best effort */ }
    }
    throw signal.aborted ? signal.reason : error;
  } finally {
    clearTimeout(timeout);
    clearTimeout(idle);
    options.signal?.removeEventListener('abort', abort);
  }
}

module.exports = { downloadFileWithProgress, fault, duration };
