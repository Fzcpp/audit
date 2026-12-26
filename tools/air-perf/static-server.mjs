import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.txt': 'text/plain; charset=utf-8',
});

export async function startStaticServer(serveDir, options = {}) {
  const root = path.resolve(serveDir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`serveDir does not exist or is not a directory: ${root}`);
  }
  const host = options.host || '127.0.0.1';
  const port = options.port === undefined ? 0 : options.port;

  const server = http.createServer((req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', `http://${host}`);
      let rel = decodeURIComponent(reqUrl.pathname);
      if (rel === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (rel.endsWith('/')) rel += 'index.html';
      const abs = path.resolve(root, '.' + rel);
      const relToRoot = path.relative(root, abs);
      if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      let filePath = abs;
      if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
        filePath = path.join(filePath, 'index.html');
      }
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      const type = MIME[ext] || 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': type,
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(filePath).pipe(res);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(String(err && err.message ? err.message : err));
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = address && typeof address === 'object' ? address.port : port;
  return {
    server,
    port: actualPort,
    origin: `http://${host}:${actualPort}`,
    urlFor(subPath = '/index.html') {
      const p = String(subPath || '/index.html');
      return `http://${host}:${actualPort}${p.startsWith('/') ? p : '/' + p}`;
    },
    async close() {
      await new Promise((resolve) => {
        try {
          server.close(() => resolve());
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        } catch {
          resolve();
        }
      });
    },
  };
}
