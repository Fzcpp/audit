import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

export const DEFAULT_MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
  '.otf': 'font/otf',
  '.ttf': 'font/ttf',
  '.ttc': 'font/ttc',
});

export function isPathInsideRoot(rootAbs, candidateAbs) {
  const root = path.resolve(rootAbs);
  const cand = path.resolve(candidateAbs);
  return cand === root || cand.startsWith(root + path.sep);
}

export function resolveRequestPath(mounts, rawUrl) {
  const mountEntries = Object.entries(mounts || {}).map(([prefix, dir]) => [
    prefix.endsWith('/') ? prefix : `${prefix}/`,
    path.resolve(dir),
  ]).sort((a, b) => b[0].length - a[0].length);

  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return { ok: false, status: 400, reason: 'empty-url' };
  const withoutQuery = rawUrl.split('?')[0].split('#')[0];
  let decoded;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    return { ok: false, status: 400, reason: 'malformed-percent-encoding' };
  }
  if (decoded.includes('\0')) return { ok: false, status: 400, reason: 'nul-byte' };
  if (decoded.includes('\\')) return { ok: false, status: 403, reason: 'backslash-separator' };
  const rawSegments = decoded.split('/');
  if (rawSegments.some((seg) => seg === '..')) {
    return { ok: false, status: 403, reason: 'dot-dot-segment' };
  }

  const normalizedUrl = decoded.startsWith('/') ? decoded : `/${decoded}`;
  for (const [prefix, rootDir] of mountEntries) {
    const prefixNoTrail = prefix.slice(0, -1);
    if (normalizedUrl !== prefixNoTrail && !normalizedUrl.startsWith(prefix)) continue;
    let rel = normalizedUrl.slice(prefix.length);
    if (!rel) rel = 'index.html';
    const abs = path.resolve(rootDir, rel);
    if (!isPathInsideRoot(rootDir, abs)) return { ok: false, status: 403, reason: 'outside-root' };
    return { ok: true, filePath: abs, relativePath: rel.split('/').join('/') };
  }
  return { ok: false, status: 404, reason: 'no-matching-mount' };
}

export function startStaticServer(mounts, options = {}) {
  const mime = options.mime || DEFAULT_MIME;
  const virtualFiles = options.virtualFiles instanceof Map ? options.virtualFiles : new Map();
  const server = http.createServer((req, res) => {
    try {
      const rawPath = String(req.url || '/').split('?')[0];
      if (virtualFiles.has(rawPath)) {
        const vf = virtualFiles.get(rawPath);
        const body = vf && vf.body !== undefined ? vf.body : vf;
        const contentType = (vf && vf.contentType) || mime[path.extname(rawPath).toLowerCase()] || 'application/octet-stream';
        res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store' });
        res.end(body);
        return;
      }
      const resolved = resolveRequestPath(mounts, req.url || '/');
      if (!resolved.ok) {
        res.writeHead(resolved.status, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(resolved.reason);
        return;
      }
      const filePath = resolved.filePath;
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'content-type': mime[ext] || 'application/octet-stream',
        'cache-control': 'no-store',
      });
      res.end(fs.readFileSync(filePath));
    } catch (err) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(String(err && err.message ? err.message : err));
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        origin: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}
