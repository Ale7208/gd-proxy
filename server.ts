import http from 'node:http';
import { URL } from 'node:url';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';

const ALLOWED = [
  'boomlings.com',
  'robtopgames.org',
  'ngfiles.com',
  'newgrounds.com',
  'geometrydashfiles.b-cdn.net',
  'geometrydashcontent.b-cdn.net',
];
const METHODS = ['GET', 'HEAD', 'POST'] as const;
const MAX_BODY = 5 * 1024 * 1024;
const MAX_HOPS = 3;
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const SONG_SECRET = 'Wmfd2893gb7';

function uaFor(host: string): string {
  return /(^|\.)((boomlings\.com)|(robtopgames\.org))$/i.test(host) ? '' : BROWSER_UA;
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

function reply(res: ServerResponse, status: number, text: string): void {
  for (const [key, value] of Object.entries(CORS)) res.setHeader(key, value);
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.statusCode = status;
  res.end(text);
}

function allowed(host: string): boolean {
  const lower = host.toLowerCase();
  return ALLOWED.some((d) => lower === d || lower.endsWith('.' + d));
}

function targetOf(requestUrl: string): URL | null {
  const i = requestUrl.indexOf('?url=');
  if (i < 0) return null;
  let target = requestUrl.slice(i + 5);
  if (/^https?%3A/i.test(target)) {
    try { target = decodeURIComponent(target); } catch { return null; }
  }
  try { return new URL(target); } catch { return null; }
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buf.length;
    if (total > MAX_BODY) throw new Error('request body too large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function songLink(id: string): Promise<URL | null> {
  const response = await fetch('https://www.boomlings.com/database/getGJSongInfo.php', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': '',
    },
    body: 'songID=' + encodeURIComponent(id) + '&secret=' + SONG_SECRET,
  });

  const parts = (await response.text()).split('~|~');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (parts[i] === '10') {
      try { return new URL(decodeURIComponent(parts[i + 1])); } catch { return null; }
    }
  }
  return null;
}

async function main(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const method = req.method ?? 'GET';

  if (method === 'OPTIONS') {
    for (const [key, value] of Object.entries(CORS)) res.setHeader(key, value);
    res.statusCode = 204;
    res.end();
    return;
  }

  if (!METHODS.includes(method as typeof METHODS[number])) {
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
    let link: URL | null = null;
    try { link = await songLink(song[1]); } catch { /* preserve original behavior */ }
    if (!link) return reply(res, 404, 'song link not found');
    if (!allowed(link.hostname)) return reply(res, 403, 'song host not allowed: ' + link.hostname);
    target = link;
  }

  let body: Buffer | undefined;
  if (method === 'POST') {
    try { body = await readBody(req); }
    catch { return reply(res, 413, 'request body too large'); }
  }

  const headers: Record<string, string> = {};
  const contentType = req.headers['content-type'];
  if (typeof contentType === 'string') headers['Content-Type'] = contentType;

  let upstream: Response;
  try {
    for (let hop = 0; ; hop++) {
      const ua = uaFor(target.hostname);
      headers['User-Agent'] = ua;

      upstream = await fetch(target.href, {
        method,
        headers,
        body: method === 'POST' ? body : undefined,
        redirect: 'manual',
      });

      const location = upstream.headers.get('location');
      if (upstream.status >= 300 && upstream.status < 400 && location) {
        if (hop >= MAX_HOPS) return reply(res, 508, 'too many redirects');
        target = new URL(location, target);
        if (!allowed(target.hostname)) {
          return reply(res, 403, 'redirect to a host not allowed: ' + target.hostname);
        }
        continue;
      }
      break;
    }
  } catch {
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

  Readable.fromWeb(upstream.body as ReadableStream<Uint8Array>)
    .on('error', () => res.destroy())
    .pipe(res);
}

const port = Number(process.env.PORT) || 3000;
const server = http.createServer((req, res) => {
  main(req, res).catch(() => reply(res, 500, 'proxy internal error'));
});

server.listen(port, '0.0.0.0', () => {
  console.log(`GD proxy test listening on 0.0.0.0:${port}`);
});
