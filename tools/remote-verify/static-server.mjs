import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { FONT_ROUTE_PREFIX, parseFontRouteKey, resolveStaticPath } from './lib/common.mjs';

export function createStaticServer({ rootDir, fontFiles = [] } = {}) {
  if (typeof rootDir !== 'string' || !fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
    throw new Error(`rootDir must be an existing directory: ${rootDir}`);
  }

  const resolvedRoot = path.resolve(rootDir);
  const fontMap = new Map();
  const manifestFonts = [];
  for (const entry of fontFiles || []) {
    const key = entry && entry.key;
    const absPath = entry && entry.filePath;
    if (typeof key !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(key)) continue;
    if (typeof absPath !== 'string' || !path.isAbsolute(absPath)) continue;
    if (!absPath.startsWith('/usr/share/fonts/')) continue;
    const extMatch = /\.(ttf|otf|ttc)$/i.exec(absPath);
    if (!extMatch) continue;
    const ext = extMatch[0].toLowerCase();
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) continue;
    fontMap.set(key, { filePath: path.resolve(absPath), ext, byteLength: stat.size });
    manifestFonts.push({
      key,
      ext,
      fileName: entry.fileName || path.basename(absPath),
      package: entry.package || null,
      license: entry.license || null,
      cssFamily: entry.cssFamily,
      fontFaceAliasFamily: entry.fontFaceAliasFamily || entry.cssFamily,
      fontLicenseNote: entry.fontLicenseNote || null,
      faceIndex: entry.faceIndex || 0,
      samples: entry.samples || [],
    });
  }

  const stats = { requests: 0, servedFiles: 0, servedFonts: 0, rejected: 0, notFound: 0 };

  const server = http.createServer((req, res) => {
    stats.requests += 1;
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'no-store');

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      stats.rejected += 1;
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    const url = req.url || '';

    if (url.startsWith(FONT_ROUTE_PREFIX) || url.startsWith('/__fontbin__/')) {
      const route = parseFontRouteKey(url);
      if (!route) {
        stats.rejected += 1;
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      if (route.type === 'manifest') {
        const body = Buffer.from(JSON.stringify({ fonts: manifestFonts }), 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.byteLength });
        if (req.method === 'HEAD') res.end();
        else res.end(body);
        return;
      }
      const font = fontMap.get(route.key);
      if (!font || font.ext !== route.ext) {
        stats.rejected += 1;
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      res.writeHead(200, {
        'Content-Type': font.ext === '.ttc' ? 'font/collection' : (font.ext === '.otf' ? 'font/otf' : 'font/ttf'),
        'Content-Length': font.byteLength,
      });
      if (req.method === 'HEAD') {
        res.end();
      } else {
        stats.servedFonts += 1;
        fs.createReadStream(font.filePath).pipe(res);
      }
      return;
    }

    const decision = resolveStaticPath(resolvedRoot, url);
    if (!decision.ok) {
      stats.rejected += 1;
      res.writeHead(decision.status, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(decision.status === 404 ? 'Not Found' : 'Forbidden');
      return;
    }
    const candidate = path.resolve(resolvedRoot, decision.relativePath);
    const relCheck = path.relative(resolvedRoot, candidate);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      stats.rejected += 1;
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    let fileStat = null;
    try {
      fileStat = fs.statSync(candidate);
      if (!fileStat.isFile()) {
        stats.notFound += 1;
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const realRoot = fs.realpathSync(resolvedRoot);
      const realFile = fs.realpathSync(candidate);
      const realRel = path.relative(realRoot, realFile);
      if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
        stats.rejected += 1;
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
    } catch {
      stats.notFound += 1;
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    res.writeHead(200, {
      'Content-Type': decision.mimeType,
      'Content-Length': fileStat.size,
    });
    if (req.method === 'HEAD') {
      res.end();
    } else {
      stats.servedFiles += 1;
      fs.createReadStream(candidate).pipe(res);
    }
  });

  return {
    server,
    stats,
    listen(port = 0, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        const onError = (err) => reject(err);
        server.once('error', onError);
        server.listen(port, host, () => {
          server.off('error', onError);
          const addr = server.address();
          resolve({ host, port: typeof addr === 'object' && addr ? addr.port : port });
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
