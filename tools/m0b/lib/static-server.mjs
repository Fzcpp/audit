import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

export function mimeTypeFor(filePath) {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

export function resolveRequestPath(rootDir, urlPath) {
  const rootAbs = path.resolve(rootDir);
  let raw = String(urlPath || '/');
  const q = raw.indexOf('?');
  if (q !== -1) raw = raw.slice(0, q);
  const hash = raw.indexOf('#');
  if (hash !== -1) raw = raw.slice(0, hash);
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return { ok: false, status: 400, reason: 'invalid-uri-encoding' };
  }
  if (decoded.includes('\0')) return { ok: false, status: 400, reason: 'nul-byte' };
  let rel = decoded.replace(/\\/g, '/').replace(/^\/+/, '');
  if (rel === '') rel = 'index.html';
  let norm = path.posix.normalize(rel);
  if (norm === '.' || norm === './') norm = 'index.html';
  if (norm.startsWith('..') || norm.includes('/../') || path.posix.isAbsolute(norm)) {
    return { ok: false, status: 403, reason: 'path-traversal' };
  }
  const abs = path.resolve(rootAbs, norm);
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) {
    return { ok: false, status: 403, reason: 'outside-root' };
  }
  return { ok: true, abs, rel: norm, status: 200 };
}

export async function startStaticServer(options = {}) {
  const rootDir = path.resolve(options.rootDir || '.');
  if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
    throw new Error(`Static server root is not a directory: ${rootDir}`);
  }
  const host = options.host || '127.0.0.1';
  const requestedPort = options.port === undefined ? 0 : options.port;
  const stats = {
    requests: 0,
    ok: 0,
    notFound: 0,
    errors: 0,
    bytesServed: 0,
    servedByPath: {},
    notFoundPaths: {},
  };
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    stats.requests += 1;
    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }
    const resolved = resolveRequestPath(rootDir, req.url || '/');
    if (!resolved.ok) {
      stats.errors += 1;
      res.writeHead(resolved.status, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(resolved.reason);
      return;
    }
    let filePath = resolved.abs;
    try {
      if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
        filePath = path.join(filePath, 'index.html');
      }
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        stats.notFound += 1;
        const missingKey = String(req.url || '/').split('?')[0];
        stats.notFoundPaths[missingKey] = (stats.notFoundPaths[missingKey] || 0) + 1;
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('Not Found');
        return;
      }
      const body = fs.readFileSync(filePath);
      stats.ok += 1;
      stats.bytesServed += body.length;
      const rel = path.relative(rootDir, filePath).replace(/\\/g, '/');
      stats.servedByPath[rel] = (stats.servedByPath[rel] || 0) + 1;
      res.writeHead(200, {
        'Content-Type': mimeTypeFor(filePath),
        'Content-Length': String(body.length),
        'Cache-Control': 'no-store',
      });
      if (method === 'HEAD') res.end();
      else res.end(body);
    } catch (err) {
      stats.errors += 1;
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(String(err && err.message ? err.message : err));
    }
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : requestedPort;
  const baseUrl = `http://${host}:${actualPort}`;

  return {
    rootDir,
    host,
    port: actualPort,
    url: baseUrl,
    stats,
    async close() {
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
      }
      sockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
