/**
 * Static HTTP server mapping fixture and adapter-build roots by URL prefix.
 * Pure Node http + fs; path traversal / symlink escape guarded.
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

export const STRESS_MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.br': 'application/octet-stream',
  '.faf1': 'application/octet-stream',
  '.apr1': 'application/octet-stream',
  '.glb': 'model/gltf-binary',
  '.bin': 'application/octet-stream',
  '.png': 'image/png',
  '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
});

export function resolveMappedPath(prefixRoot, urlPathname) {
  if (typeof prefixRoot !== 'string' || typeof urlPathname !== 'string') {
    return { ok: false, status: 400 };
  }
  if (urlPathname.includes('\0') || urlPathname.includes('\\')) return { ok: false, status: 400 };
  let decoded;
  try {
    decoded = decodeURIComponent(urlPathname);
  } catch {
    return { ok: false, status: 400 };
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return { ok: false, status: 400 };
  const rawSegs = urlPathname.split('/');
  const decSegs = decoded.split('/');
  if (rawSegs.some((s) => s === '..') || decSegs.some((s) => s === '..')) return { ok: false, status: 403 };
  let rel = decoded.replace(/^\/+/, '');
  if (rel === '' || decoded.endsWith('/')) rel = `${rel}index.html`;
  const rootReal = fs.realpathSync(path.resolve(prefixRoot));
  const candidate = path.resolve(rootReal, rel);
  const relCheck = path.relative(rootReal, candidate);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) return { ok: false, status: 403 };
  let stat;
  try {
    stat = fs.statSync(candidate);
    if (stat.isDirectory()) return { ok: false, status: 404 };
    const realFile = fs.realpathSync(candidate);
    const realRel = path.relative(rootReal, realFile);
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) return { ok: false, status: 403 };
    const ext = path.extname(realFile).toLowerCase();
    return {
      ok: true,
      filePath: realFile,
      size: stat.size,
      contentType: STRESS_MIME_TYPES[ext] || 'application/octet-stream',
    };
  } catch {
    return { ok: false, status: 404 };
  }
}

export function resolveStressUrlPath(pathname, { fixturesRoot, adapterBuildRoot }) {
  const p = typeof pathname === 'string' ? pathname : '/';
  if (p.startsWith('/orig/')) {
    return { ...resolveMappedPath(path.join(fixturesRoot), p.slice('/orig/'.length)), route: 'orig' };
  }
  if (p.startsWith('/audit/__engine/')) {
    return { ...resolveMappedPath(path.join(adapterBuildRoot, '__engine'), p.slice('/audit/__engine/'.length)), route: 'audit-engine' };
  }
  if (p.startsWith('/audit/')) {
    return { ...resolveMappedPath(path.join(adapterBuildRoot), p.slice('/audit/'.length)), route: 'audit' };
  }
  if (p.startsWith('/__engine/')) {
    return { ...resolveMappedPath(path.join(adapterBuildRoot, '__engine'), p.slice('/__engine/'.length)), route: 'engine' };
  }
  return { ok: false, status: 404, route: 'none' };
}

export async function startStressServer({ fixturesRoot, adapterBuildRoot, host = '127.0.0.1', port = 0 }) {
  const server = http.createServer((req, res) => {
    try {
      const method = req.method || 'GET';
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('method not allowed');
        return;
      }
      const rawUrl = typeof req.url === 'string' && req.url ? req.url : '/';
      let pathname = '/';
      try {
        pathname = new URL(rawUrl, `http://${host}`).pathname || '/';
      } catch {
        pathname = '/';
      }
      const mapped = resolveStressUrlPath(pathname, { fixturesRoot, adapterBuildRoot });
      if (!mapped.ok) {
        res.writeHead(mapped.status || 404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('not found');
        return;
      }
      res.writeHead(200, {
        'content-type': mapped.contentType,
        'content-length': mapped.size,
        'cache-control': 'no-store',
      });
      if (method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(mapped.filePath);
      stream.on('error', () => { try { res.destroy(); } catch {} });
      stream.pipe(res);
    } catch {
      try {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('internal error');
      } catch {}
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const addr = server.address();
  const boundPort = addr && typeof addr === 'object' ? addr.port : 0;
  return {
    server,
    port: boundPort,
    origin: `http://${host}:${boundPort}`,
    close: async () => {
      try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch {}
      await new Promise((resolve) => {
        try { server.close(() => resolve()); } catch { resolve(); }
        setTimeout(resolve, 2000).unref();
      });
    },
  };
}

export async function verifyServerRoutes(origin, scenarios, adapterBuildRoot) {
  const results = [];
  for (const fid of scenarios) {
    const origHtml = await fetch(`${origin}/orig/${fid}/index.html`);
    results.push({ url: `/orig/${fid}/index.html`, status: origHtml.status });
    const auditHtml = await fetch(`${origin}/audit/${fid}/index.html`);
    results.push({ url: `/audit/${fid}/index.html`, status: auditHtml.status });
    const scene = await fetch(`${origin}/audit/${fid}/scene.json`);
    results.push({ url: `/audit/${fid}/scene.json`, status: scene.status });
  }
  const bundleAudit = await fetch(`${origin}/audit/__engine/air-adapter.bundle.mjs`);
  results.push({ url: '/audit/__engine/air-adapter.bundle.mjs', status: bundleAudit.status });
  const bundleRoot = await fetch(`${origin}/__engine/air-adapter.bundle.mjs`);
  results.push({ url: '/__engine/air-adapter.bundle.mjs', status: bundleRoot.status });
  const wasmRel = path.join(adapterBuildRoot, '__engine', 'crates', 'audit-core', 'dist', 'audit_core.wasm');
  if (fs.existsSync(wasmRel)) {
    const wasm = await fetch(`${origin}/audit/__engine/crates/audit-core/dist/audit_core.wasm`, { method: 'HEAD' });
    results.push({ url: '/audit/__engine/crates/audit-core/dist/audit_core.wasm', status: wasm.status });
  }
  const allOk = results.every((r) => r.status === 200);
  return { ok: allOk, routes: results };
}
