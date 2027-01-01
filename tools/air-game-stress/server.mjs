/**
 * Loopback static server for real-game stress runs.
 *
 * Routes (all GET/HEAD, no-store):
 *   /orig/<game>/<rel>       -> <gamesRoot>/<game>/site/<rel>
 *   /orig/<game>/           -> entry file (game.html if present, else index.html)
 *   /audit/<game>/<rel>      -> <buildDir>/<game>/<rel>
 *   /audit/__engine/<rel>    -> <buildDir>/__engine/<rel>
 *   /__engine/<rel>          -> <buildDir>/__engine/<rel>
 *
 * Realpath-verified containment: any path escaping its root is 403/404.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

export const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.ttf': 'font/ttf',
  '.ttc': 'font/collection',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.faf1': 'application/octet-stream',
  '.apr1': 'application/octet-stream',
  '.br': 'application/octet-stream',
});

export function mimeTypeFor(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return Object.prototype.hasOwnProperty.call(MIME_TYPES, ext) ? MIME_TYPES[ext] : 'application/octet-stream';
}

function isInsideDir(baseDir, candidatePath) {
  const base = path.resolve(baseDir);
  const cand = path.resolve(candidatePath);
  const rel = path.relative(base, cand);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function resolveEntryFile(dir) {
  for (const name of ['game.html', 'index.html']) {
    const p = path.join(dir, name);
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch { /* keep probing */ }
  }
  return null;
}

function sendText(res, status, text) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

function serveFile(res, method, filePath) {
  let realFile;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) { sendText(res, 404, 'not found\n'); return; }
    realFile = fs.realpathSync(filePath);
  } catch {
    sendText(res, 404, 'not found\n');
    return;
  }
  let body;
  try { body = fs.readFileSync(realFile); } catch { sendText(res, 404, 'not found\n'); return; }
  res.writeHead(200, {
    'content-type': mimeTypeFor(realFile),
    'content-length': String(body.byteLength),
    'cache-control': 'no-store',
  });
  if (method === 'HEAD') res.end();
  else res.end(body);
}

/**
 * @param {{ gamesRoot: string, buildDir: string, games: string[], host?: string, port?: number }} options
 */
export async function startStressServer(options) {
  const gamesRoot = path.resolve(String(options.gamesRoot));
  const buildDir = path.resolve(String(options.buildDir));
  const games = Array.isArray(options.games) ? options.games.slice() : [];
  const host = options.host || '127.0.0.1';
  const port = Number.isInteger(options.port) && options.port >= 0 ? options.port : 0;

  const server = http.createServer((req, res) => {
    try {
      const method = String(req.method || 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') { sendText(res, 405, 'method not allowed\n'); return; }
      const rawUrl = String(req.url || '/');
      const qi = rawUrl.indexOf('?');
      const rawPathname = qi === -1 ? rawUrl : rawUrl.slice(0, qi);
      let pathname;
      try { pathname = decodeURIComponent(rawPathname); } catch { sendText(res, 400, 'malformed path\n'); return; }
      if (pathname.includes('\0') || pathname.includes('\\')) { sendText(res, 400, 'invalid path\n'); return; }
      if (pathname === '/favicon.ico') { res.writeHead(204, { 'cache-control': 'no-store' }); res.end(); return; }

      const parts = pathname.split('/').filter((s) => s.length > 0);
      if (parts[0] === 'orig' && parts.length >= 2) {
        const game = parts[1];
        if (!games.includes(game)) { sendText(res, 404, 'unknown game\n'); return; }
        const siteDir = path.join(gamesRoot, game, 'site');
        const rest = parts.slice(2);
        let filePath;
        if (rest.length === 0) {
          filePath = resolveEntryFile(siteDir);
          if (!filePath) { sendText(res, 404, 'no entry\n'); return; }
        } else {
          filePath = path.join(siteDir, ...rest);
          if (!isInsideDir(siteDir, filePath)) { sendText(res, 403, 'forbidden\n'); return; }
          if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
            filePath = resolveEntryFile(filePath);
            if (!filePath) { sendText(res, 404, 'not found\n'); return; }
          }
        }
        const realRoot = fs.realpathSync(siteDir);
        if (!fs.existsSync(filePath)) { sendText(res, 404, 'not found\n'); return; }
        if (!isInsideDir(realRoot, fs.realpathSync(filePath))) { sendText(res, 403, 'forbidden\n'); return; }
        serveFile(res, method, filePath);
        return;
      }

      if (parts[0] === 'audit' && parts.length >= 2) {
        if (parts[1] === '__engine') {
          const rest = parts.slice(2);
          const engDir = path.join(buildDir, '__engine');
          const filePath = path.join(engDir, ...rest);
          if (!isInsideDir(engDir, filePath) || !fs.existsSync(engDir)) { sendText(res, 404, 'not found\n'); return; }
          serveFile(res, method, filePath);
          return;
        }
        const game = parts[1];
        if (!games.includes(game)) { sendText(res, 404, 'unknown game\n'); return; }
        const gameDir = path.join(buildDir, game);
        const rest = parts.slice(2);
        let filePath = rest.length === 0 ? path.join(gameDir, 'index.html') : path.join(gameDir, ...rest);
        if (!isInsideDir(gameDir, filePath)) { sendText(res, 403, 'forbidden\n'); return; }
        if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
          filePath = resolveEntryFile(filePath);
          if (!filePath) { sendText(res, 404, 'not found\n'); return; }
        }
        serveFile(res, method, filePath);
        return;
      }

      if (parts[0] === '__engine') {
        const rest = parts.slice(1);
        const engDir = path.join(buildDir, '__engine');
        const filePath = path.join(engDir, ...rest);
        if (!isInsideDir(engDir, filePath) || !fs.existsSync(engDir)) { sendText(res, 404, 'not found\n'); return; }
        serveFile(res, method, filePath);
        return;
      }

      sendText(res, 404, 'not found\n');
    } catch (err) {
      if (!res.writableEnded) {
        try { sendText(res, 500, `server error: ${err && err.message ? err.message : String(err)}\n`); }
        catch { try { res.destroy(); } catch { /* ignore */ } }
      }
    }
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => { server.off('listening', onListening); reject(err); };
    const onListening = () => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const addr = server.address();
  const baseUrl = `http://${host}:${addr.port}`;
  return {
    server,
    baseUrl,
    port: addr.port,
    close: () => new Promise((resolve) => {
      try { server.closeAllConnections?.(); } catch { /* ignore */ }
      server.close(() => resolve(true));
      setTimeout(() => resolve(false), 1500).unref?.();
    }),
  };
}
