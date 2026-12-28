const { randomBytes, createHmac } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { regions } = require('../electron/config/config.json');

const home = path.join(os.homedir(), '.aily-blockly', 'beta');
const releases = path.join(home, 'releases');
const whitelist = path.join(home, 'whitelist.txt');
const key = randomBytes(32);
const tickets = new Map();

function allowed(email) {
  return fs.readFileSync(whitelist, 'utf8').split(/\r?\n/)
    .some(line => line.trim().toLowerCase() === email);
}

async function authorize(req, res) {
  const { authorization, 'x-aily-email': address, 'x-aily-region': region } = req.headers;
  if (!authorization?.startsWith('Bearer ') || !address) return res.writeHead(401).end();

  const email = decodeURIComponent(address).trim().toLowerCase();
  if (!email || !allowed(email)) return res.writeHead(403).end();

  const api = regions[region === 'eu' ? 'eu' : 'cn'].api_server;
  const response = await fetch(api + '/api/v1/auth/me', {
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

  // The operator may have removed this account during the profile request.
  if (!allowed(email)) return res.writeHead(403).end();

  // Only the short-lived ticket reaches electron-updater.
  const ticket = randomBytes(32).toString('hex');
  tickets.set(ticket, email);
  setTimeout(() => tickets.delete(ticket), 60_000).unref();
  res.end(ticket);
}

async function handle(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  const challenge = /^\/challenge\/([a-f0-9]{32})$/.exec(req.url);
  if (req.method === 'GET' && challenge) {
    return res.end(createHmac('sha256', key).update(challenge[1]).digest('hex'));
  }

  if (req.method === 'POST' && req.url === '/authorize') return authorize(req, res);

  const email = tickets.get(req.headers.authorization?.slice(7));
  if (!email || !allowed(email)) return res.writeHead(403).end();

  const match = /^\/(cn|global)\/([\w.+-]+)(?:\?.*)?$/.exec(req.url);
  if (req.method !== 'GET' || !match) return res.writeHead(404).end();

  const [, flavor, name] = match;
  const manifest = /^latest(?:-mac|-linux(?:-\w+)?)?\.yml$/.test(name);
  if (!manifest && !/^aily-blockly-[\w.+-]+\.(exe|zip|AppImage)$/.test(name)) {
    return res.writeHead(404).end();
  }

  const filename = manifest && flavor === 'cn' ? name.replace('.yml', '-cn.yml') : name;
  const file = path.join(releases, filename);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) return res.writeHead(404).end();

  res.writeHead(200, { 'Content-Length': stat.size, 'Content-Type': 'application/octet-stream' });
  await pipeline(fs.createReadStream(file), res);
}

http.createServer((req, res) => {
  handle(req, res).catch(error => {
    if (!res.headersSent) res.writeHead(500).end();
    console.error('Beta request failed:', error.code || error.name);
  });
}).listen(4876, '127.0.0.1', () => {
  fs.mkdirSync(releases, { recursive: true, mode: 0o700 });
  fs.appendFileSync(whitelist, '', { mode: 0o600 });
  fs.writeFileSync(path.join(home, 'service.key'), key, { mode: 0o600 });

  console.log('Blockly Beta listening on http://127.0.0.1:4876');
  console.log('Whitelist:', whitelist);
  console.log('Releases:', releases);
});
