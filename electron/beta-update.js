const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, createHmac } = require('node:crypto');
const { GenericProvider } = require('electron-updater/out/providers/GenericProvider');

const { getProductUpdateChannel } = require('./build-product');

const origin = 'http://127.0.0.1:4876';

async function authorize(readIdentity, signal, product) {
  const { email, token } = await readIdentity();
  if (!email || !token) return { status: 'login' };

  // Verify the local service before sending credentials to a loopback port.
  const home = process.env.AILY_BETA_HOME || path.join(os.homedir(), '.aily-blockly', 'beta');
  const key = await fs.readFile(path.join(home, 'service.key'));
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
      'X-Aily-Product': product,
      'X-Aily-Email': encodeURIComponent(email),
      'X-Aily-Region': process.env.AILY_REGION || 'cn',
    },
  });

  if (response.status === 401) return { status: 'login' };
  if (response.status === 403) return { status: 'denied' };
  if (!response.ok) throw new Error('Beta authorization failed');

  return { email, product, headers: { Authorization: 'Bearer ' + await response.text() } };
}

class BetaProvider extends GenericProvider {
  get fileExtraDownloadHeaders() {
    return this.requestHeaders;
  }
}

async function checkBetaUpdate(updater, flavor, access) {
  const url = origin + '/' + flavor + '/';
  const product = access.product;
  const channel = getProductUpdateChannel(product);
  const provider = new BetaProvider({ provider: 'generic', url, channel }, updater, updater.createProviderRuntimeOptions());
  provider.setRequestHeaders(access.headers);

  let info;
  try {
    info = await provider.getLatestVersion();
  } catch (error) {
    if (error.code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND') return { status: 'current' };
    throw error;
  }

  if (!await updater.isUpdateAvailable(info)) return { status: 'current' };

  // The ticket must stay on this local product's full installer URLs.
  const files = provider.resolveFiles(info);
  const extension = process.platform === 'darwin' ? '.zip' : process.platform === 'win32' ? '.exe' : '.AppImage';
  const local = files.every(file => file.url.href.startsWith(url + 'aily-' + product + '-') && file.info.sha512);
  if ((info.ailyBuildProduct && info.ailyBuildProduct !== product) || info.packages || !local || !files.some(file => file.url.pathname.endsWith(extension))) {
    throw new Error('Invalid Beta installer');
  }

  if (!updater.isUpdaterActive()) return { status: 'packaged' };
  return { status: 'available', info, provider, product, email: access.email };
}

async function authorizeBetaDownload(update, readIdentity, signal) {
  const access = await authorize(readIdentity, signal, update.product);
  if (access.status || access.email !== update.email) {
    throw Object.assign(new Error('Beta access denied'), { code: 'BETA_ACCESS_REVOKED', reason: access.status || 'login' });
  }

  update.provider.setRequestHeaders(access.headers);
}

module.exports = { authorizeBeta: authorize, checkBetaUpdate, authorizeBetaDownload };
