import http from 'node:http';
import { URL } from 'node:url';
import { Readable } from 'node:stream';
import https from 'node:https';
import fs from 'node:fs';
import { SocksProxyAgent } from 'socks-proxy-agent';

const ALLOWED = [
  'boomlings.com',
  'robtopgames.org',
  'ngfiles.com',
  'newgrounds.com',
  'geometrydashfiles.b-cdn.net',
  'geometrydashcontent.b-cdn.net',
];
const METHODS = ['GET', 'HEAD', 'POST'];
const MAX_BODY = 5 * 1024 * 1024;
const MAX_HOPS = 3;
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const SONG_SECRET = 'Wmfd2893gb7';

function uaFor(host) {
  return /(^|\.)((boomlings\.com)|(robtopgames\.org))$/i.test(host) ? '' : BROWSER_UA;
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

function reply(res, status, text) {
  for (const [key, value] of Object.entries(CORS)) res.setHeader(key, value);
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.statusCode = status;
  res.end(text);
}

function allowed(host) {
  const lower = host.toLowerCase();
  return ALLOWED.some((d) => lower === d || lower.endsWith('.' + d));
}

function targetOf(requestUrl) {
  const i = requestUrl.indexOf('?url=');
  if (i < 0) return null;
  let target = requestUrl.slice(i + 5);
  if (/^https?%3A/i.test(target)) {
    try { target = decodeURIComponent(target); } catch { return null; }
  }
  try { return new URL(target); } catch { return null; }
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY) throw new Error('request body too large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

const SOCKS_TRIES = 4;
const SOCKS_COOLDOWN = 5 * 60 * 1000;
const SENSITIVE = /GJAccount|gjp|password/i;
const socksBad = new Map();
let socksList = [];
let socksLoadedAt = 0;

function loadSocks() {
  if (socksLoadedAt && Date.now() - socksLoadedAt < 10 * 60 * 1000) return socksList;
  socksLoadedAt = Date.now();
  let raw = process.env.SOCKS_PROXIES || '';
  if (!raw) {
    try { raw = fs.readFileSync(new URL('./socks5.txt', import.meta.url), 'utf8'); } catch { /* no file */ }
  }
  socksList = raw.split(/[\s,]+/).filter((s) => /^[\w.-]+:\d+$/.test(s));
  return socksList;
}

function pickSocks() {
  const now = Date.now();
  const ok = loadSocks().filter((p) => (socksBad.get(p) || 0) < now);
  for (let i = ok.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [ok[i], ok[j]] = [ok[j], ok[i]];
  }
  return ok.slice(0, SOCKS_TRIES);
}

function badUpstream(r) {
  return r.status === 403 || r.status === 429 || r.status >= 500;
}

function socksRequest(proxy, target, method, headers, body) {
  return new Promise((resolve, reject) => {
    const mod = target.protocol === 'https:' ? https : http;
    const req = mod.request(target, {
      method,
      headers: { ...headers, 'Accept-Encoding': 'identity' },
      agent: new SocksProxyAgent('socks5h://' + proxy, { timeout: 4000 }),
      timeout: 8000,
    }, (r) => {
      const h = new Headers();
      for (const [k, v] of Object.entries(r.headers)) h.set(k, Array.isArray(v) ? v.join(', ') : v);
      const noBody = [204, 205, 304].includes(r.statusCode);
      resolve(new Response(noBody ? null : Readable.toWeb(r), { status: r.statusCode, headers: h }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

async function fetchUpstream(target, method, headers, body) {
  let first = null;
  try {
    first = await fetch(target.href, { method, headers, body, redirect: 'manual' });
    if (!badUpstream(first)) return first;
  } catch { /* try socks below */ }

  const canProxy = /(^|\.)(boomlings\.com|robtopgames\.org)$/i.test(target.hostname) &&
    !SENSITIVE.test(target.pathname + target.search) &&
    !(body && SENSITIVE.test(body.toString('latin1')));

  if (canProxy) {
    for (const proxy of pickSocks()) {
      try {
        const r = await socksRequest(proxy, target, method, headers, body);
        if (!badUpstream(r)) {
          console.log('via socks', proxy, r.status);
          first?.body?.cancel().catch(() => {});
          return r;
        }
        r.body?.cancel().catch(() => {});
      } catch {
        socksBad.set(proxy, Date.now() + SOCKS_COOLDOWN);
      }
    }
  }
  if (first) return first;
  throw new Error('upstream fetch failed');
}

async function songLink(id) {
  const response = await fetchUpstream(
    new URL('https://www.boomlings.com/database/getGJSongInfo.php'),
    'POST',
    {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': '',
    },
    Buffer.from('songID=' + encodeURIComponent(id) + '&secret=' + SONG_SECRET),
  );

  const parts = (await response.text()).split('~|~');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (parts[i] === '10') {
      try { return new URL(decodeURIComponent(parts[i + 1])); } catch { return null; }
    }
  }
  return null;
}

async function main(req, res) {
  let method = req.method ?? 'GET';

  if (method === 'OPTIONS') {
    for (const [key, value] of Object.entries(CORS)) res.setHeader(key, value);
    res.statusCode = 204;
    res.end();
    return;
  }

  if (!METHODS.includes(method)) {
    return reply(res, 405, 'method not allowed: ' + method);
  }

  let target = targetOf(req.url || '');
  if (!target) return reply(res, 400, 'missing or invalid ?url=');
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return reply(res, 400, 'invalid protocol');
  }
  if (!allowed(target.hostname)) {
    return reply(res, 403, 'host not allowed: ' + target.hostname);
  }

  const song = /(^|\.)newgrounds\.com$/i.test(target.hostname) &&
    /^\/audio\/download\/(\d+)\/?$/.exec(target.pathname);
  if (song) {
    let link = null;
    try { link = await songLink(song[1]); } catch { /* preserve original behavior */ }
    if (!link) return reply(res, 404, 'song link not found');
    if (!allowed(link.hostname)) return reply(res, 403, 'song host not allowed: ' + link.hostname);
    target = link;
  }

  let body;
  if (method === 'POST') {
    try { body = await readBody(req); }
    catch { return reply(res, 413, 'request body too large'); }
  }

  const headers = {};
  const contentType = req.headers['content-type'];
  if (typeof contentType === 'string') headers['Content-Type'] = contentType;

  let upstream;
  try {
    for (let hop = 0; ; hop++) {
      const ua = uaFor(target.hostname);
      headers['User-Agent'] = ua;

      upstream = await fetchUpstream(target, method, headers, method === 'POST' ? body : undefined);

      const location = upstream.headers.get('location');
      if (upstream.status >= 300 && upstream.status < 400 && location) {
        if (hop >= MAX_HOPS) return reply(res, 508, 'too many redirects');
        const previousStatus = upstream.status;
        target = new URL(location, target);
        if (!allowed(target.hostname)) {
          return reply(res, 403, 'redirect to a host not allowed: ' + target.hostname);
        }

        // Match standard fetch redirect behavior for POST requests.
        if (previousStatus === 303 || ((previousStatus === 301 || previousStatus === 302) && method === 'POST')) {
          method = 'GET';
          body = undefined;
          delete headers['Content-Type'];
        }
        continue;
      }
      break;
    }
  } catch (error) {
    console.error('[upstream] request failed:', error?.message || error);
    return reply(res, 502, 'upstream fetch failed');
  }

  for (const [key, value] of Object.entries(CORS)) res.setHeader(key, value);
  const type = upstream.headers.get('content-type');
  if (type) res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'no-store');
  res.statusCode = upstream.status;

  if (method === 'HEAD' || !upstream.body) {
    res.end();
    return;
  }

  const stream = Readable.fromWeb(upstream.body);
  stream.on('error', (error) => {
    console.error('[response] stream failed:', error?.message || error);
    if (!res.headersSent) reply(res, 502, 'upstream response stream failed');
    else res.destroy(error);
  });
  stream.pipe(res);
}

const port = Number(process.env.PORT) || 3000;
const server = http.createServer((req, res) => {
  main(req, res).catch((error) => {
    console.error('[server] request failed:', error?.message || error);
    if (!res.headersSent) reply(res, 500, 'proxy internal error');
    else res.destroy(error);
  });
});

server.listen(port, '0.0.0.0', () => {
  console.log(`GD proxy test listening on 0.0.0.0:${port}`);
});
