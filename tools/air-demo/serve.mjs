/**
 * Tiny zero-dependency Node static HTTP server for the AIR1 static demo.
 *
 * Serves unbundled browser ESM directly from the audit tree:
 *   `/` or `/index.html`       -> audit/demo/air1-static/index.html
 *   `/boot.mjs`, `/styles.css` -> audit/demo/air1-static/...
 *   `/demo/air1-static/*`      -> audit/demo/air1-static/...
 *   `/src/*`                   -> audit/src/* (relative module imports in air-assembly resolve here)
 *   `/crates/*`                -> audit/crates/* (unified ABI v3 `audit-core/dist-v3/audit_core.wasm` + `.wasm.br`)
 *   `/__fonts/<name>.ttf`      -> optional read-only system font candidates (never committed fonts)
 *
 * Security / robustness:
 *   - `decodeURIComponent` on pathname; rejects malformed escapes, NUL bytes, backslashes,
 *     any `..` segment (plain or percent-encoded), and absolute path tricks.
 *   - Case-insensitive containment check on Windows (per audit AGENTS.md §1A).
 *   - realpath check prevents symlink escapes outside the mapped root directory.
 *   - Only GET/HEAD allowed; port 0 (ephemeral) by default; host `127.0.0.1`.
 *
 * CLI:
 *   node audit/tools/air-demo/serve.mjs [--port 8080] [--host 127.0.0.1]
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const AUDIT_ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
export const DEFAULT_DEMO_ROOT = path.join(AUDIT_ROOT, 'demo', 'air1-static');

export const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.br': 'application/octet-stream',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.map': 'application/json; charset=utf-8',
});

export const DEFAULT_FONT_DIRS = Object.freeze([
  ...(process.env.WINDIR ? [path.join(process.env.WINDIR, 'Fonts')] : ['C:\\Windows\\Fonts']),
  '/usr/share/fonts',
]);

export function getMimeType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return Object.prototype.hasOwnProperty.call(MIME_TYPES, ext) ? MIME_TYPES[ext] : 'application/octet-stream';
}

export function listAvailableFonts(fontDirs = DEFAULT_FONT_DIRS) {
  const candidates = ['arial.ttf', 'segoeui.ttf', 'calibri.ttf', 'DejaVuSans.ttf', 'LiberationSans-Regular.ttf'];
  const out = [];
  for (const name of candidates) {
    for (const dir of fontDirs || []) {
      const candidate = path.resolve(dir, name);
      if (!isPathInside(dir, candidate)) continue;
      try {
        if (fs.statSync(candidate).isFile()) {
          out.push({ name, path: candidate, dir: path.resolve(dir) });
          break;
        }
      } catch {
        // Missing in this font dir.
      }
    }
  }
  return out;
}

export function isPathInside(baseDir, candidatePath, platform = process.platform) {
  // Resolve with the requested platform's semantics, never the host's, so
  // win32 paths behave the same on POSIX hosts and posix paths on Windows.
  // Absolute drive/UNC (win32) and absolute posix paths are 100% host-free.
  // Relative inputs anchor at cwd via plat.resolve, matching legacy callers
  // (mounts[].dir, fontDirs may be relative and pair with path.resolve
  // absolute candidates). Win32 root-relative inputs (\foo) have no drive
  // at all, so plat.resolve would borrow the current drive from cwd; anchor
  // them deterministically at C:\ instead.
  const plat = platform === 'win32' ? path.win32 : path.posix;
  const fold = platform === 'win32' ? (s) => s.toLowerCase() : (s) => s;
  const resolveForPlatform = (value) => {
    const s = String(value ?? '');
    if (platform === 'win32') {
      const { root } = plat.parse(s);
      const isUnc = root.startsWith('\\\\');
      const isDrive = /^[A-Za-z]:/.test(root);
      if (isDrive || isUnc) return plat.resolve(s);
      if (plat.isAbsolute(s)) return plat.resolve('C:\\', s);
      return plat.resolve(s);
    }
    return plat.resolve(s);
  };
  const b = fold(resolveForPlatform(baseDir));
  const c = fold(resolveForPlatform(candidatePath));
  if (b === c) return true;
  const prefix = b.endsWith(plat.sep) ? b : b + plat.sep;
  return c.startsWith(prefix);
}

/**
 * Pure URL-to-file resolver. Returns `{ ok: true, filePath, rootDir, relativePath }` or
 * `{ ok: false, status, reason }`.
 */
export function extractRawPathname(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return null;
  let s = rawUrl;
  if (/^https?:\/\//i.test(s)) {
    const schemeEnd = s.indexOf('://') + 3;
    const slashIndex = s.indexOf('/', schemeEnd);
    if (slashIndex === -1) return '/';
    s = s.slice(slashIndex);
  }
  const hashIndex = s.indexOf('#');
  if (hashIndex !== -1) s = s.slice(0, hashIndex);
  const qIndex = s.indexOf('?');
  if (qIndex !== -1) s = s.slice(0, qIndex);
  return s;
}

export function resolveRequestPath(rawUrl, options = {}) {
  const rawPathname = extractRawPathname(rawUrl);
  if (typeof rawPathname !== 'string' || rawPathname.length === 0) {
    return { ok: false, status: 400, reason: 'empty request url or path' };
  }
  // Check raw (pre-normalization) segments first: WHATWG URL silently collapses `/../` and
  // `/%2e%2e/` away, which would hide traversal intent.
  for (const seg of rawPathname.split('/')) {
    if (seg === '..' || /^%2e%2e$/i.test(seg) || /^\.%2e$/i.test(seg) || /^%2e\.$/i.test(seg)) {
      return { ok: false, status: 403, reason: 'parent directory segment (..) forbidden' };
    }
  }

  let pathname;
  try {
    pathname = decodeURIComponent(rawPathname);
  } catch {
    return { ok: false, status: 400, reason: 'malformed percent-encoding in path' };
  }

  if (pathname.includes('\0')) return { ok: false, status: 400, reason: 'NUL byte in path' };
  if (pathname.includes('\\')) return { ok: false, status: 400, reason: 'backslash in path is forbidden' };
  if (!pathname.startsWith('/')) return { ok: false, status: 400, reason: 'path must start with /' };
  if (pathname.startsWith('//')) return { ok: false, status: 403, reason: 'protocol-relative or double-slash path forbidden' };

  for (const seg of pathname.split('/')) {
    if (seg === '..') return { ok: false, status: 403, reason: 'parent directory segment (..) forbidden' };
  }

  const demoRoot = path.resolve(options.demoRoot || DEFAULT_DEMO_ROOT);
  const auditRoot = path.resolve(options.auditRoot || AUDIT_ROOT);
  const fontDirs = Array.isArray(options.fontDirs) ? options.fontDirs : DEFAULT_FONT_DIRS;

  if (Array.isArray(options.mounts)) {
    for (const mount of options.mounts) {
      const prefix = String(mount.prefix || '/');
      if (pathname === prefix || pathname.startsWith(prefix.endsWith('/') ? prefix : prefix + '/')) {
        const rel = pathname === prefix ? '' : pathname.slice(prefix.length).replace(/^\/+/, '');
        const target = path.resolve(mount.dir, rel || 'index.html');
        if (!isPathInside(mount.dir, target)) return { ok: false, status: 403, reason: 'path escapes mount root' };
        return { ok: true, filePath: target, rootDir: path.resolve(mount.dir), relativePath: rel || 'index.html' };
      }
    }
  }

  if (pathname === '/' || pathname === '/index.html') {
    return { ok: true, filePath: path.join(demoRoot, 'index.html'), rootDir: demoRoot, relativePath: 'index.html' };
  }

  const cleanRel = pathname.replace(/^\/+/, '');
  const segments = cleanRel.split('/').filter(Boolean);

  let rootDir = demoRoot;
  let rel = cleanRel;

  if (segments[0] === 'src' || segments[0] === 'crates') {
    rootDir = auditRoot;
    rel = cleanRel;
  } else if (segments[0] === 'demo' && segments[1] === 'air1-static') {
    rootDir = demoRoot;
    rel = segments.slice(2).join('/') || 'index.html';
  } else if (segments[0] === '__fonts') {
    if (segments.length !== 2) {
      return { ok: false, status: 404, reason: 'unknown font asset' };
    }
    if (segments[1] === 'manifest.json') {
      return { ok: true, virtualJson: { fonts: listAvailableFonts(fontDirs).map((f) => f.name) }, rootDir: demoRoot, relativePath: '__fonts/manifest.json' };
    }
    if (!/^[A-Za-z0-9_-]+\.(ttf|otf)$/i.test(segments[1])) {
      return { ok: false, status: 404, reason: 'unknown font asset' };
    }
    for (const dir of fontDirs) {
      const candidate = path.resolve(dir, segments[1]);
      if (!isPathInside(dir, candidate)) continue;
      try {
        if (fs.statSync(candidate).isFile()) {
          return { ok: true, filePath: candidate, rootDir: path.resolve(dir), relativePath: segments[1] };
        }
      } catch {
        // Try next font dir.
      }
    }
    return { ok: false, status: 404, reason: 'font candidate not present on host' };
  }

  const filePath = path.resolve(rootDir, rel);
  if (!isPathInside(rootDir, filePath)) {
    return { ok: false, status: 403, reason: 'resolved path escapes root directory' };
  }
  return { ok: true, filePath, rootDir, relativePath: rel };
}

function sendText(res, status, text, extraHeaders = {}) {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(text);
}

/**
 * Start the static server. Resolves `{ url, host, port, server, close }`.
 */
export async function startStaticServer(options = {}) {
  const host = options.host || '127.0.0.1';
  const port = Number.isInteger(options.port) && options.port >= 0 ? options.port : 0;
  const resolveOpts = {
    demoRoot: options.demoRoot,
    auditRoot: options.auditRoot,
    fontDirs: options.fontDirs,
    mounts: options.mounts,
  };

  const server = http.createServer((req, res) => {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      sendText(res, 405, 'method not allowed\n', { allow: 'GET, HEAD' });
      return;
    }

    const reqPathOnly = extractRawPathname(req.url || '/');
    if (reqPathOnly === '/favicon.ico') {
      res.writeHead(204, { 'cache-control': 'no-store' });
      res.end();
      return;
    }

    const resolved = resolveRequestPath(req.url || '/', resolveOpts);
    if (!resolved.ok) {
      sendText(res, resolved.status || 400, `${resolved.reason || 'bad request'}\n`);
      return;
    }

    if (resolved.virtualJson) {
      const jsonBody = Buffer.from(JSON.stringify(resolved.virtualJson), 'utf8');
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(jsonBody.byteLength),
        'cache-control': 'no-store',
        'access-control-allow-origin': '*',
      });
      if (method === 'HEAD') res.end();
      else res.end(jsonBody);
      return;
    }

    let realFile;
    try {
      const st = fs.statSync(resolved.filePath);
      if (!st.isFile()) {
        sendText(res, 404, 'not found\n');
        return;
      }
      realFile = fs.realpathSync(resolved.filePath);
      const realRoot = fs.realpathSync(resolved.rootDir);
      if (!isPathInside(realRoot, realFile)) {
        sendText(res, 403, 'forbidden: symlink escapes root\n');
        return;
      }
    } catch (err) {
      const code = err && err.code === 'ENOENT' ? 404 : 403;
      sendText(res, code, code === 404 ? 'not found\n' : 'forbidden\n');
      return;
    }

    const body = fs.readFileSync(realFile);
    const headers = {
      'content-type': getMimeType(realFile),
      'content-length': String(body.byteLength),
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    };
    res.writeHead(200, headers);
    if (method === 'HEAD') res.end();
    else res.end(body);
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const address = server.address();
  const boundPort = address && typeof address === 'object' ? address.port : port;
  const url = `http://${host}:${boundPort}`;

  let closed = false;
  const close = () => new Promise((resolve, reject) => {
    if (closed) {
      resolve();
      return;
    }
    closed = true;
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close((err) => (err ? reject(err) : resolve()));
  });

  return { url, host, port: boundPort, server, close };
}

export const createStaticServer = startStaticServer;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let port = 0;
  let host = '127.0.0.1';
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--port') port = Number(args[++i]);
    else if (args[i] === '--host') host = args[++i];
  }
  startStaticServer({ port, host }).then((srv) => {
    console.log(`AIR1 static server listening at ${srv.url}/ (Ctrl+C to stop)`);
    const shutdown = () => srv.close().then(() => process.exit(0));
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }).catch((err) => {
    console.error(err && err.message ? err.message : String(err));
    process.exit(1);
  });
}
