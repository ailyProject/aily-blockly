const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, createHmac } = require('node:crypto');
const { GenericProvider } = require('electron-updater/out/providers/GenericProvider');

const origin = 'http://127.0.0.1:4876';

async function authorize(readIdentity, signal) {
  const { email, token } = await readIdentity();
  if (!email || !token) return { status: 'login' };

  // Verify the local service before sending credentials to a loopback port.
  const key = await fs.readFile(path.join(os.homedir(), '.aily-blockly', 'beta', 'service.key'));
  const nonce = randomBytes(16).toString('hex');
  const proof = await fetch(origin + '/challenge/' + nonce, { signal, redirect: 'error' });
  if (await proof.text() !== createHmac('sha256', key).update(nonce).digest('hex')) {
    throw new Error('Unknown Beta service');
  }

  const response = await fetch(origin + '/authorize', {
    method: 'POST',
    signal,
    redirect: 'error',
    headers: {
      Authorization: 'Bearer ' + token,
      'X-Aily-Email': encodeURIComponent(email),
      'X-Aily-Region': process.env.AILY_REGION || 'cn',
    },
  });

  if (response.status === 401) return { status: 'login' };
  if (response.status === 403) return { status: 'denied' };
  if (!response.ok) throw new Error('Beta authorization failed');

  return { email, headers: { Authorization: 'Bearer ' + await response.text() } };
}

class BetaProvider extends GenericProvider {
  get fileExtraDownloadHeaders() {
    return this.requestHeaders;
  }
}

async function checkBetaUpdate(updater, flavor, readIdentity) {
  const access = await authorize(readIdentity, AbortSignal.timeout(10_000));
  if (access.status) return access;

  const url = origin + '/' + flavor + '/';
  const provider = new BetaProvider({ provider: 'generic', url }, updater, updater.createProviderRuntimeOptions());
  provider.setRequestHeaders(access.headers);

  let info;
  try {
    info = await provider.getLatestVersion();
  } catch (error) {
    if (error.code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND') return { status: 'current' };
    throw error;
  }

  if (!await updater.isUpdateAvailable(info)) return { status: 'current' };

  // The ticket is valid only for local, full Blockly installers.
  const files = provider.resolveFiles(info);
  const extension = process.platform === 'darwin' ? '.zip' : process.platform === 'win32' ? '.exe' : '.AppImage';
  const local = files.every(file => file.url.href.startsWith(url + 'aily-blockly-') && file.info.sha512);
  if (info.packages || !local || !files.some(file => file.url.pathname.endsWith(extension))) {
    throw new Error('Invalid Beta installer');
  }

  if (!updater.isUpdaterActive()) return { status: 'packaged' };
  return { status: 'available', info, provider, email: access.email };
}

async function authorizeBetaDownload(update, readIdentity, signal) {
  const access = await authorize(readIdentity, signal);
  if (access.status || access.email !== update.email) throw new Error('Beta access denied');

  update.provider.setRequestHeaders(access.headers);
}

module.exports = { checkBetaUpdate, authorizeBetaDownload };
