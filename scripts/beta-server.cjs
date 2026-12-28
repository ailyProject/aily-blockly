const { randomBytes, createHmac } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { regions } = require('../electron/config/config.json');
const { getProductUpdateChannel } = require('../electron/build-product');

async function authorize(req, res, { tickets, fetchProfile }) {
  // Older Blockly clients did not send a product header.
  const product = req.headers['x-aily-product'] ?? 'blockly';
  if (product !== 'blockly' && product !== 'coder') return res.writeHead(400).end();

  const { authorization, 'x-aily-email': address, 'x-aily-region': region } = req.headers;
  if (!authorization?.startsWith('Bearer ') || !address) return res.writeHead(401).end();

  const email = decodeURIComponent(address).trim().toLowerCase();
  if (!email) return res.writeHead(401).end();

  const api = regions[region === 'eu' ? 'eu' : 'cn'].api_server;
  const response = await fetchProfile(api + '/api/v1/auth/me', {
    headers: { authorization },
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });
  if (response.status >= 500) return res.writeHead(502).end();
  if (!response.ok) return res.writeHead(401).end();

  const profile = await response.json();
  if (profile.status !== 200 || profile.data?.email?.trim().toLowerCase() !== email) {
    return res.writeHead(401).end();
  }

  const permissions = profile.data.permissions;
  if (!Array.isArray(permissions) || !permissions.includes('feature-preview:access')) {
    return res.writeHead(403).end();
  }

  // Only the short-lived ticket reaches electron-updater.
  const ticket = randomBytes(32).toString('hex');
  tickets.set(ticket, product);
  setTimeout(() => tickets.delete(ticket), 60_000).unref();
  res.end(ticket);
}

async function handle(req, res, service) {
  const { key, tickets, releases } = service;
  res.setHeader('Cache-Control', 'no-store');

  const challenge = /^\/challenge\/([a-f0-9]{32})$/.exec(req.url);
  if (req.method === 'GET' && challenge) {
    return res.end(createHmac('sha256', key).update(challenge[1]).digest('hex'));
  }

  if (req.method === 'POST' && req.url === '/authorize') return authorize(req, res, service);

  const auth = req.headers.authorization;
  const product = auth?.startsWith('Bearer ') && tickets.get(auth.slice(7));
  if (!product) return res.writeHead(403).end();

  const match = /^\/(cn|global)\/([\w.+-]+)(?:\?.*)?$/.exec(req.url);
  if (req.method !== 'GET' || !match) return res.writeHead(404).end();

  const [, flavor, name] = match;
  const channel = getProductUpdateChannel(product);
  const manifest = name.startsWith(channel) && /^(?:-mac|-linux(?:-\w+)?)?\.yml$/.test(name.slice(channel.length));
  const installer = name.startsWith('aily-' + product + '-') && /\.(exe|zip|AppImage)$/.test(name);
  if (!manifest && !installer) {
    return res.writeHead(404).end();
  }

  const filename = manifest && flavor === 'cn' ? name.replace('.yml', '-cn.yml') : name;
  const file = path.join(releases, filename);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) return res.writeHead(404).end();

  res.writeHead(200, { 'Content-Length': stat.size, 'Content-Type': 'application/octet-stream' });
  await pipeline(fs.createReadStream(file), res);
}

function createBetaServer(home, fetchProfile = fetch) {
  const releases = path.join(home, 'releases');
  const service = { key: randomBytes(32), tickets: new Map(), releases, fetchProfile };
  return http.createServer((req, res) => {
    handle(req, res, service).catch(error => {
      if (!res.headersSent) res.writeHead(500).end();
      console.error('Beta request failed:', error.code || error.name);
    });
  }).once('listening', () => {
    fs.mkdirSync(releases, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(home, 'service.key'), service.key, { mode: 0o600 });
  });
}

if (require.main === module) {
  const home = process.env.AILY_BETA_HOME || path.join(os.homedir(), '.aily-blockly', 'beta');
  createBetaServer(home).listen(4876, '127.0.0.1', () => {
    console.log('Aily Beta listening on http://127.0.0.1:4876');
    console.log('Releases:', path.join(home, 'releases'));
  });
}

module.exports = { createBetaServer };
