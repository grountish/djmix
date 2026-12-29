const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

/**
 * The queue on a phone: a small web server on the local network, on only while the user has it on.
 * It serves one page (electron/phone), streams the library and the queue to it, and hands the
 * page's requests to the app window, which owns the queue. It reads no files but the page's own
 * and gives no other access to the Mac.
 *
 * Every address starts with a random key, new each time it is switched on; the QR code carries
 * it, and without it everything is a 404.
 */

const PORT = 5190;
const MAX_PHONES = 12;
const MAX_REQUEST_BYTES = 2048;
const HEARTBEAT_MS = 10_000;

const PAGE = {
  '': ['index.html', 'text/html; charset=utf-8'],
  'phone.css': ['phone.css', 'text/css; charset=utf-8'],
  'phone.js': ['phone.js', 'text/javascript; charset=utf-8'],
};

const HEADERS = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};

/** The Mac's address on the local network: Wi-Fi or cable before anything virtual, never a VPN. */
function localAddress(interfaces = os.networkInterfaces()) {
  const rank = (name) => (/^(en|eth|wl)/i.test(name) ? 0 : 1);
  const found = Object.entries(interfaces)
    .filter(([name]) => !/^(utun|tun|tap|ppp|ipsec|awdl|llw|lo)/i.test(name))
    .flatMap(([name, list]) => (list || []).map((entry) => ({ ...entry, name })))
    .filter((entry) => entry.family === 'IPv4' && !entry.internal && !entry.address.startsWith('169.254.'))
    .sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
  return found[0]?.address ?? null;
}

const isId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 200;

/** The phone's request, or null when it isn't one. */
function parseCommand(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!body || !isId(body.id)) return null;
  if (body.op === 'remove') return { op: 'remove', id: body.id };
  if (body.op !== 'place') return null;
  const [before, after] = [body.before ?? null, body.after ?? null];
  if ((before !== null && !isId(before)) || (after !== null && !isId(after))) return null;
  return { op: 'place', id: body.id, before, after };
}

/** A cover from its data URL; only plain pictures, whatever the file's tag claims. */
function parseArtwork(url) {
  const match = /^data:(image\/(?:jpeg|jpg|png|webp|gif));base64,/i.exec(String(url));
  return match && { type: match[1].toLowerCase(), bytes: Buffer.from(url.slice(match[0].length), 'base64') };
}

/**
 * `onCommand` gets the phone's requests and says whether the app could take them; `onStatus` hears
 * when it goes on or off and when phones come and go.
 */
function createPhoneRemote({ onCommand, onStatus, host = '0.0.0.0', port = PORT }) {
  let server = null;
  let key = '';
  let heartbeat = null;
  const phones = new Set();
  const artwork = new Map();
  /** The last `library` and `live` messages, for a phone that has just connected. */
  const last = {};

  const status = () => {
    if (!server) return { on: false, url: null, phones: 0 };
    const address = host === '0.0.0.0' ? localAddress() : host;
    return { on: true, url: address && `http://${address}:${server.address().port}/${key}/`, phones: phones.size };
  };

  const send = (res, code, body = '', headers = {}) => {
    res.writeHead(code, { ...HEADERS, 'Content-Type': 'text/plain; charset=utf-8', ...headers });
    res.end(body);
  };

  const stream = (req, res) => {
    if (phones.size >= MAX_PHONES) return send(res, 503, 'Too many phones');
    res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/event-stream' });
    res.write('retry: 2000\n\n');
    for (const [event, data] of Object.entries(last)) res.write(`event: ${event}\ndata: ${data}\n\n`);
    phones.add(res);
    onStatus(status());
    res.on('close', () => {
      if (phones.delete(res) && server) onStatus(status());
    });
  };

  const command = (req, res) => {
    let text = '';
    let tooLong = false;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      if (text.length + chunk.length > MAX_REQUEST_BYTES) tooLong = true;
      else text += chunk;
    });
    req.on('end', () => {
      const parsed = tooLong ? null : parseCommand(text);
      if (!parsed) return send(res, 400, 'Not a queue request');
      if (!onCommand(parsed)) return send(res, 503, 'The app window is closed');
      send(res, 204);
    });
  };

  const handle = (req, res) => {
    const [, given = '', ...rest] = (req.url || '').split('?')[0].split('/');
    const known = Buffer.from(key);
    const tried = Buffer.from(given);
    if (tried.length !== known.length || !crypto.timingSafeEqual(tried, known)) return send(res, 404, 'Not found');
    if (rest.length === 0) return send(res, 302, '', { Location: `/${key}/` });

    const name = rest.join('/');
    if (req.method === 'POST' && name === 'queue') return command(req, res);
    if (req.method !== 'GET') return send(res, 405, 'Not allowed');
    if (name === 'events') return stream(req, res);
    if (name.startsWith('art/')) {
      let id = '';
      try {
        id = decodeURIComponent(name.slice(4));
      } catch {
        // Not an id: no cover.
      }
      const cover = artwork.get(id);
      if (!cover) return send(res, 404, 'Not found');
      return send(res, 200, cover.bytes, { 'Content-Type': cover.type, 'Cache-Control': 'private, max-age=86400' });
    }
    if (!Object.hasOwn(PAGE, name)) return send(res, 404, 'Not found');
    const [file, type] = PAGE[name];
    send(res, 200, fs.readFileSync(path.join(__dirname, 'phone', file)), { 'Content-Type': type });
  };

  const listen = (at) =>
    new Promise((resolve, reject) => {
      const next = http.createServer((req, res) => {
        try {
          handle(req, res);
        } catch (error) {
          console.error('Phone page error:', error);
          if (!res.headersSent) send(res, 500, 'Error');
        }
      });
      next.once('error', reject);
      next.listen(at, host, () => resolve(next));
    });

  let starting = null;
  const start = () => {
    if (server) return Promise.resolve(status());
    starting ??= (async () => {
      try {
        key = crypto.randomBytes(16).toString('base64url');
        // Another program on our port: any free one will do, the code carries it.
        server = await listen(port).catch((error) => {
          if (error.code !== 'EADDRINUSE') throw error;
          return listen(0);
        });
        heartbeat = setInterval(() => {
          for (const res of phones) res.write('event: ping\ndata: 1\n\n');
        }, HEARTBEAT_MS);
        onStatus(status());
        return status();
      } finally {
        starting = null;
      }
    })();
    return starting;
  };

  const stop = () => {
    if (!server) return status();
    const closing = server;
    server = null;
    clearInterval(heartbeat);
    for (const res of phones) res.end('event: off\ndata: 1\n\n');
    phones.clear();
    artwork.clear();
    for (const event of Object.keys(last)) delete last[event];
    closing.close();
    // The goodbye goes out first; whoever still holds on is dropped.
    setTimeout(() => closing.closeAllConnections(), 500).unref();
    onStatus(status());
    return status();
  };

  /** Sends what is new to every phone: `library` and `live` as JSON text, `artwork` as [track id, data URL] pairs. */
  const publish = (news) => {
    if (!server || !news) return;
    for (const [id, url] of news.artwork || []) {
      const cover = parseArtwork(url);
      if (cover) artwork.set(id, cover);
    }
    for (const event of ['library', 'live']) {
      if (typeof news[event] !== 'string') continue;
      last[event] = news[event];
      for (const res of phones) res.write(`event: ${event}\ndata: ${news[event]}\n\n`);
    }
  };

  return { start, stop, status, publish };
}

/** Wires the phone page to the app window. */
function connectPhone(ipcMain, getWindow) {
  const toWindow = (channel, message) => {
    const window = getWindow();
    if (!window || window.isDestroyed()) return false;
    window.webContents.send(channel, message);
    return true;
  };
  const phone = createPhoneRemote({
    onCommand: (command) => toWindow('phone:command', command),
    onStatus: (status) => toWindow('phone:status', status),
  });
  ipcMain.handle('phone:start', () => phone.start());
  ipcMain.handle('phone:stop', () => phone.stop());
  ipcMain.handle('phone:status', () => phone.status());
  ipcMain.handle('phone:publish', (_, news) => phone.publish(news));
}

module.exports = { connectPhone, createPhoneRemote, localAddress, parseCommand };
