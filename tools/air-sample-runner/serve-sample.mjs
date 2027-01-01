/**
 * Zero-dependency Node static server for the air sample runner (M553).
 *
 * Serves, over one loopback HTTP origin:
 *   `/runner` (or `/`)          -> generated runner page (`runner-page.mjs`)
 *   `/game/<id>/...`            -> the sample game site directory: the server's mounted `gameId`
 *                                  maps to its configured `gameDir`; any other valid `<id>`
 *                                  maps to `<gamesRoot>/<id>/site` (so `?game=<id>` on the
 *                                  runner page works without restarting the server). Directory
 *                                  requests (`/game/<id>/`) resolve `index.html`, else the
 *                                  `lowpoly.json` `entry` (when declared), else `game.html`.
 *   `/src/...`                  -> `src/...` (browser ESM for the boot + webhost stack)
 *   `/crates/...`               -> `crates/...` (unified ABI 5 core
 *                                  `crates/audit-core/dist/audit_core.wasm` + `.wasm.br` twin;
 *                                  the only wasm source — retired standalone kernel boots fail closed)
 *   `/tools/air-sample-runner/...` -> `tools/air-sample-runner/...` (browser-boot.mjs)
 *   `/fonts/manifest`, `/fonts/<file>` -> opt-in (`--system-fonts` / `systemFonts: true`)
 *                                  read-only serving of a local system font directory
 *                                  (Windows Fonts msyh/segoeui/bahnschrift/... by default, or
 *                                  `--fonts-dir <dir>`) for local font-metric parity tests.
 *                                  Only files listed in the manifest are served; disabled by
 *                                  default so the route resolves as an unknown mount (404).
 *
 * The game code runs inside the virtual document produced by `src/air-web-boot`; the real
 * browser document only hosts the single AIR screen canvas. Security posture mirrors
 * `tools/air-demo/serve.mjs`: percent-decoding with malformed-escape rejection, NUL/backslash
 * rejection, parent-segment rejection on the raw (pre-normalization) pathname, case-insensitive
 * containment on Windows, and a realpath symlink-escape check. Only GET/HEAD are served;
 * everything is `cache-control: no-store` so the runner page can bust caches with a `?v=` query.
 * Request handling is exception-isolated: invalid `?game=` queries and synchronous renderer
 * throws return 400/500 responses instead of killing the server process.
 *
 * Pure Node built-ins only; no third-party dependencies.
 *
 * CLI:
 *   node tools/air-sample-runner/serve-sample.mjs --game-dir <dir> [--game-id brick-breaker] [--port 0] [--host 127.0.0.1]
 */

/**
 * @typedef {{ ok: true, filePath: string, rootDir: string, relativePath: string }} SampleResolveOk
 * @typedef {{ ok: false, status: number, reason: string }} SampleResolveFail
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const AUDIT_ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
export const RUNNER_TOOLS_ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)));
export const RUNNER_PAGE_PATH = '/runner';
export const FONTS_MANIFEST_PATH = '/fonts/manifest';
export const FONTS_ROUTE_PREFIX = '/fonts/';
export const SYSTEM_FONTS_SCHEMA = 'air-sample-system-fonts/1';

/**
 * Default local system font descriptors served (opt-in) for font-metric parity tests. The
 * families mirror the games' CSS stacks (`Segoe UI`, `Bahnschrift`, `Arial Black`, `Arial`,
 * `Microsoft YaHei`, `Microsoft YaHei UI`, `Consolas`, `Cascadia Code`, `Cascadia Mono`,
 * plus a SimHei CJK fallback) with regular/bold/heavy weights and italics. Descriptors whose
 * files are absent on the host are skipped by `resolveSystemFontsConfig`, so listing standard
 * Windows Fonts entries is safe on machines missing one.
 *
 * `msyh.ttc` / `msyhbd.ttc` are TrueType collections: face 0 is `Microsoft YaHei`, face 1 is
 * `Microsoft YaHei UI`. `msyhl.ttc` (OS/2 weight 290) is the YaHei Light collection, served
 * as its own `Microsoft YaHei Light` family at weight 300 so `font-weight: 300` stacks match
 * a real face instead of synthesizing from 400.
 *
 * `bahnschrift.ttf`, `CascadiaCode.ttf` and `CascadiaMono.ttf` are variable fonts (wght axis
 * 300-700 / 200-700 / 200-700): several descriptors point at the same file with distinct
 * weights so CSS/canvas weight selection (e.g. `900 48px Bahnschrift`, `700 12px
 * "Cascadia Code"`) lands on a matching face in the stack matcher instead of falling back
 * to the 400 face. The stack matcher clamps out-of-axis requests (900) to the nearest
 * declared face, which is the closest available glyphs Chrome's variable-font matching
 * would synthesize from the same file.
 *
 * `Segoe UI Symbol` (`seguisym.ttf`, weight 400) and `Segoe UI Emoji` (`seguiemj.ttf`,
 * weight 400) are appended last: Windows Chrome reaches them through its system symbol/
 * emoji fallback for music-note and pause glyphs in `Segoe UI`/`sans-serif` HUD stacks
 * (e.g. crossy-road `♪` U+266A and `Ⅱ` U+2161 round buttons, brick-breaker `♥` U+2665).
 * Serving them makes the faces discoverable by name (`Segoe UI Symbol` / `Segoe UI Emoji`)
 * to the font stack's generic/symbol fallback and the font-engine symbol rescue; files
 * absent on a host are skipped by `resolveSystemFontsConfig`.
 */
export const SYSTEM_FONT_DESCRIPTORS = Object.freeze([
  { family: 'Microsoft YaHei', file: 'msyh.ttc', weight: 400, style: 'normal', faceIndex: 0 },
  { family: 'Microsoft YaHei UI', file: 'msyh.ttc', weight: 400, style: 'normal', faceIndex: 1 },
  { family: 'Microsoft YaHei', file: 'msyhbd.ttc', weight: 700, style: 'normal', faceIndex: 0 },
  { family: 'Microsoft YaHei UI', file: 'msyhbd.ttc', weight: 700, style: 'normal', faceIndex: 1 },
  { family: 'Microsoft YaHei Light', file: 'msyhl.ttc', weight: 300, style: 'normal', faceIndex: 0 },
  { family: 'Segoe UI', file: 'segoeui.ttf', weight: 400, style: 'normal', faceIndex: 0 },
  { family: 'Segoe UI', file: 'segoeuib.ttf', weight: 700, style: 'normal', faceIndex: 0 },
  { family: 'Segoe UI', file: 'segoeuii.ttf', weight: 400, style: 'italic', faceIndex: 0 },
  { family: 'Segoe UI', file: 'segoeuiz.ttf', weight: 700, style: 'italic', faceIndex: 0 },
  { family: 'Segoe UI', file: 'segoeuil.ttf', weight: 300, style: 'normal', faceIndex: 0 },
  { family: 'Segoe UI', file: 'segoeuisl.ttf', weight: 350, style: 'normal', faceIndex: 0 },
  { family: 'Bahnschrift', file: 'bahnschrift.ttf', weight: 400, style: 'normal', faceIndex: 0 },
  { family: 'Bahnschrift', file: 'bahnschrift.ttf', weight: 700, style: 'normal', faceIndex: 0 },
  { family: 'Bahnschrift', file: 'bahnschrift.ttf', weight: 900, style: 'normal', faceIndex: 0 },
  { family: 'Arial Black', file: 'ariblk.ttf', weight: 400, style: 'normal', faceIndex: 0 },
  { family: 'Arial Black', file: 'ariblk.ttf', weight: 900, style: 'normal', faceIndex: 0 },
  { family: 'Arial', file: 'arial.ttf', weight: 400, style: 'normal', faceIndex: 0 },
  { family: 'Arial', file: 'arialbd.ttf', weight: 700, style: 'normal', faceIndex: 0 },
  { family: 'Arial', file: 'ariali.ttf', weight: 400, style: 'italic', faceIndex: 0 },
  { family: 'Consolas', file: 'consola.ttf', weight: 400, style: 'normal', faceIndex: 0 },
  { family: 'Consolas', file: 'consolab.ttf', weight: 700, style: 'normal', faceIndex: 0 },
  { family: 'Consolas', file: 'consolai.ttf', weight: 400, style: 'italic', faceIndex: 0 },
  { family: 'Consolas', file: 'consolaz.ttf', weight: 700, style: 'italic', faceIndex: 0 },
  { family: 'Cascadia Code', file: 'CascadiaCode.ttf', weight: 400, style: 'normal', faceIndex: 0 },
  { family: 'Cascadia Code', file: 'CascadiaCode.ttf', weight: 700, style: 'normal', faceIndex: 0 },
  { family: 'Cascadia Mono', file: 'CascadiaMono.ttf', weight: 400, style: 'normal', faceIndex: 0 },
  { family: 'Cascadia Mono', file: 'CascadiaMono.ttf', weight: 700, style: 'normal', faceIndex: 0 },
  { family: 'SimHei', file: 'simhei.ttf', weight: 400, style: 'normal', faceIndex: 0 },
  { family: 'Segoe UI Symbol', file: 'seguisym.ttf', weight: 400, style: 'normal', faceIndex: 0 },
  { family: 'Segoe UI Emoji', file: 'seguiemj.ttf', weight: 400, style: 'normal', faceIndex: 0 },
]);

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
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.ttf': 'font/ttf',
  '.ttc': 'font/collection',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.glb': 'model/gltf-binary',
});

export function getMimeType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return Object.prototype.hasOwnProperty.call(MIME_TYPES, ext) ? MIME_TYPES[ext] : 'application/octet-stream';
}

/**
 * Resolve the opt-in system-fonts serving configuration. Disabled unless `systemFonts === true`
 * (CLI `--system-fonts`). Lists only descriptors whose font files exist in the fonts directory
 * (default: Windows system Fonts dir, or `fontsDir` / `systemFontsDir` override); the manifest
 * never exposes absolute filesystem paths.
 */
export function resolveSystemFontsConfig(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const enabled = opts.systemFonts === true || opts.fonts === true;
  const out = { enabled: false, fontsDir: null, entries: [], files: new Map(), manifest: null };
  if (!enabled) return out;
  let fontsDir = null;
  if (typeof opts.fontsDir === 'string' && opts.fontsDir.trim() !== '') fontsDir = path.resolve(opts.fontsDir);
  else if (typeof opts.systemFontsDir === 'string' && opts.systemFontsDir.trim() !== '') fontsDir = path.resolve(opts.systemFontsDir);
  else {
    const sysRoot = process.env.SystemRoot || process.env.WINDIR || (process.platform === 'win32' ? 'C:/Windows' : '');
    if (sysRoot) fontsDir = path.resolve(sysRoot, 'Fonts');
  }
  const statSync = typeof opts.statSync === 'function' ? opts.statSync : fs.statSync;
  const existsSync = typeof opts.existsSync === 'function' ? opts.existsSync : fs.existsSync;
  const descriptors = Array.isArray(opts.systemFontDescriptors) ? opts.systemFontDescriptors : SYSTEM_FONT_DESCRIPTORS;
  const entries = [];
  const files = new Map();
  if (fontsDir) {
    for (const raw of descriptors) {
      if (!raw || typeof raw !== 'object') continue;
      const family = typeof raw.family === 'string' ? raw.family.trim() : '';
      const file = typeof raw.file === 'string' ? raw.file.trim() : '';
      if (!family || !/^[A-Za-z0-9._-]+$/.test(file) || file === '.' || file === '..') continue;
      const full = path.resolve(fontsDir, file);
      if (!isPathInside(fontsDir, full)) continue;
      let st = null;
      try {
        if (!existsSync(full)) continue;
        st = statSync(full);
        if (!st || typeof st.isFile !== 'function' || !st.isFile()) continue;
      } catch {
        continue;
      }
      const weightRaw = Number(raw.weight);
      const weight = Number.isFinite(weightRaw) && weightRaw >= 1 && weightRaw <= 1000 ? weightRaw : 400;
      const style = raw.style === 'italic' || raw.style === 'oblique' ? raw.style : 'normal';
      const faceIndex = Number.isInteger(raw.faceIndex) && raw.faceIndex >= 0 ? raw.faceIndex : 0;
      const url = `/fonts/${file}`;
      if (!files.has(file)) files.set(file, { file, filePath: full, url });
      entries.push({ family, url, file, weight, style, faceIndex });
    }
  }
  out.enabled = true;
  out.fontsDir = fontsDir;
  out.entries = entries;
  out.files = files;
  out.manifest = {
    schema: SYSTEM_FONTS_SCHEMA,
    enabled: true,
    fonts: entries.map((entry) => ({ ...entry })),
  };
  return out;
}

/**
 * Case-insensitive containment check (Windows rules apply on every host for win32-style
 * paths, POSIX rules otherwise). Mirrors `tools/air-demo/serve.mjs` semantics.
 */
export function isPathInside(baseDir, candidatePath, platform = process.platform) {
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

function extractRawQueryValue(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const qIndex = rawUrl.indexOf('?');
  if (qIndex === -1) return null;
  const rest = rawUrl.slice(qIndex + 1);
  const hashIndex = rest.indexOf('#');
  const query = hashIndex === -1 ? rest : rest.slice(0, hashIndex);
  return query;
}

/**
 * Parse a raw query string into a plain map (last value wins, decoded leniently).
 * Exposed for tests and for the runner page bootstrap contract.
 */
export function parseRawQuery(rawUrl) {
  const query = extractRawQueryValue(rawUrl);
  const out = {};
  if (query === null || query === '') return out;
  for (const pair of query.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const rawKey = eq === -1 ? pair : pair.slice(0, eq);
    const rawValue = eq === -1 ? '' : pair.slice(eq + 1);
    let key = rawKey;
    let value = rawValue;
    try { key = decodeURIComponent(rawKey.replace(/\+/g, ' ')); } catch { /* keep raw */ }
    try { value = decodeURIComponent(rawValue.replace(/\+/g, ' ')); } catch { /* keep raw */ }
    out[key] = value;
  }
  return out;
}

const GAME_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * Validate a game id (single path segment). Throws TypeError on invalid input.
 */
export function validateGameId(gameId) {
  if (typeof gameId !== 'string' || !GAME_ID_PATTERN.test(gameId)) {
    throw new TypeError(`gameId must match ${GAME_ID_PATTERN}, got ${JSON.stringify(gameId)}`);
  }
  return gameId;
}

/**
 * Resolve the absolute game site directory for a game id. Prefers `options.gameDir` when
 * given; otherwise resolves `<gamesRoot>/<gameId>/site` (default gamesRoot is one level
 * above the repo root, i.e. `../games` relative to the repo root).
 */
export function resolveGameSiteDir(gameId, options = {}) {
  validateGameId(gameId);
  if (options.gameDir) return path.resolve(String(options.gameDir));
  const gamesRoot = options.gamesRoot
    ? path.resolve(String(options.gamesRoot))
    : path.resolve(AUDIT_ROOT, '..', 'games');
  return path.resolve(gamesRoot, gameId, 'site');
}

/**
 * Pure request-path resolver. `options`:
 *   { gameDir }          — mounted game site served at `/game/<gameId>/...`; defaults resolved
 *                          from gameId/gamesRoot
 *   { gameId }           — mounted URL id (default `brick-breaker`)
 *   { gamesRoot }        — games root for both the default `gameDir` and any other valid
 *                          `/game/<id>/...` request (`<gamesRoot>/<id>/site`; default `../games`)
 *   { auditRoot }        — audit tree root (default this repo's audit root)
 *   { toolsRoot }        — air-sample-runner tools dir (default this module's directory)
 * Returns `{ ok: true, filePath, rootDir, relativePath, mount }` (game mount results also carry
 * `requestedGameId` and `scopedRoot` for non-mounted ids) or `{ ok: false, status, reason }`.
 * The generated runner page resolves as `{ ok: true, virtualRunner: true, mount: 'runner',
 * relativePath }` (no filePath).
 *
 * Query strings are stripped for resolution (cache-busting `?v=` never changes the file),
 * but `?v=` is still surfaced via `cacheBust` for diagnostics.
 */
export function resolveSamplePath(rawUrl, options = {}) {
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

  const segments = pathname.split('/').filter(Boolean);
  const query = parseRawQuery(rawUrl);
  const cacheBust = typeof query.v === 'string' && query.v.length > 0 ? query.v : null;

  if (pathname === '/' || pathname === '/index.html' || pathname === RUNNER_PAGE_PATH) {
    return { ok: true, virtualRunner: true, mount: 'runner', relativePath: 'runner', cacheBust, query };
  }

  const gameId = options.gameId || 'brick-breaker';
  const gameDir = path.resolve(options.gameDir || resolveGameSiteDir(gameId, options));
  const auditRoot = path.resolve(options.auditRoot || AUDIT_ROOT);
  const toolsRoot = path.resolve(options.toolsRoot || RUNNER_TOOLS_ROOT);

  let mount = null;
  let mountDir = null;
  let rel = '';

  if (segments[0] === 'game') {
    if (segments.length < 2) {
      return { ok: false, status: 404, reason: 'unknown sample game' };
    }
    const requestedGameId = segments[1];
    if (!GAME_ID_PATTERN.test(requestedGameId)) {
      return { ok: false, status: 403, reason: 'invalid sample game id' };
    }
    mount = 'game';
    let scopedRoot = null;
    if (requestedGameId === gameId) {
      mountDir = gameDir;
    } else {
      const gamesRoot = path.resolve(options.gamesRoot || path.resolve(AUDIT_ROOT, '..', 'games'));
      mountDir = path.resolve(gamesRoot, requestedGameId, 'site');
      if (!isPathInside(gamesRoot, mountDir)) {
        return { ok: false, status: 403, reason: 'resolved game site escapes games root' };
      }
      scopedRoot = gamesRoot;
    }
    rel = segments.slice(2).join('/') || 'index.html';
    const directoryRequest = segments.length <= 2 || pathname.endsWith('/');
    const filePath = path.resolve(mountDir, rel);
    if (!isPathInside(mountDir, filePath)) {
      return { ok: false, status: 403, reason: 'resolved path escapes mount root' };
    }
    return {
      ok: true,
      filePath,
      rootDir: mountDir,
      relativePath: rel,
      mount,
      requestedGameId,
      scopedRoot,
      directoryRequest,
      cacheBust,
      query,
    };
  } else if (segments[0] === 'src' || segments[0] === 'crates') {
    mount = segments[0];
    mountDir = auditRoot;
    rel = segments.join('/');
  } else if (segments[0] === 'tools' && segments[1] === 'air-sample-runner') {
    mount = 'tools';
    mountDir = toolsRoot;
    rel = segments.slice(2).join('/');
  }

  if (!mount) {
    return { ok: false, status: 404, reason: 'unknown path mount' };
  }

  const filePath = path.resolve(mountDir, rel);
  if (!isPathInside(mountDir, filePath)) {
    return { ok: false, status: 403, reason: 'resolved path escapes mount root' };
  }
  return { ok: true, filePath, rootDir: mountDir, relativePath: rel, mount, cacheBust, query };
}

/**
 * Resolve the directory entry HTML for a `/game/<id>/` directory request. `resolveSamplePath`
 * defaults directory requests to `index.html`, but several sample sites declare
 * `"entry": "game.html"` in `lowpoly.json` and ship only `game.html` (e.g. crossy-road,
 * flippy-knife, random-dice, sheep-sheep). For directory requests (`/game/<id>/` or the
 * trailing-slash form) prefer `index.html`, then the declared `lowpoly.json` entry, then
 * `game.html`; explicit file requests are returned unchanged. Returns a copy with the chosen
 * `filePath`/`relativePath` plus `entryFallback` when a fallback was selected.
 *
 * Options: `{ statSync, existsSync, readLowpolyEntry }` (defaults to real fs; tests may inject).
 */
export function resolveGameEntryPath(resolved, options = {}) {
  if (!resolved || resolved.ok !== true || resolved.mount !== 'game') return resolved;
  if (resolved.directoryRequest !== true || resolved.relativePath !== 'index.html') return resolved;
  const rootDir = typeof resolved.rootDir === 'string' ? resolved.rootDir : '';
  if (!rootDir) return resolved;
  const statSync = options.statSync || fs.statSync;
  const existsSync = options.existsSync || fs.existsSync;
  const isFile = (p) => {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  };

  const names = ['index.html'];
  let declared = typeof options.readLowpolyEntry === 'function'
    ? options.readLowpolyEntry()
    : (typeof options.lowpolyEntry === 'string' ? options.lowpolyEntry : null);
  if (declared === null) {
    try {
      const lowpolyPath = path.resolve(rootDir, '..', 'lowpoly.json');
      if (existsSync(lowpolyPath)) {
        const parsed = JSON.parse(fs.readFileSync(lowpolyPath, 'utf8'));
        if (parsed && typeof parsed.entry === 'string') declared = parsed.entry;
      }
    } catch {
      declared = null;
    }
  }
  if (typeof declared === 'string') names.push(declared);
  names.push('game.html');

  for (const name of names) {
    if (typeof name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..') continue;
    const candidate = path.resolve(rootDir, name);
    if (!isPathInside(rootDir, candidate)) continue;
    if (!isFile(candidate)) continue;
    if (name === resolved.relativePath) return resolved;
    return {
      ...resolved,
      filePath: candidate,
      relativePath: name,
      entryFallback: name,
    };
  }
  return resolved;
}

function sendText(res, status, text, extraHeaders = {}) {
  if (res.writableEnded) return;
  try {
    res.writeHead(status, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    });
  } catch {
    try { res.destroy(); } catch { /* ignore */ }
    return;
  }
  res.end(text);
}

/**
 * HTTP request handler factory. `renderRunnerPage({ gameId, gameDir, baseUrl, query })`
 * supplies the generated runner HTML (returns a string or a Promise<string>).
 */
export function createSampleRequestHandler(options = {}) {
  const gameId = options.gameId || 'brick-breaker';
  validateGameId(gameId);
  const resolveOpts = {
    gameId,
    gameDir: options.gameDir,
    gamesRoot: options.gamesRoot,
    auditRoot: options.auditRoot,
    toolsRoot: options.toolsRoot,
  };
  const renderRunnerPage = typeof options.renderRunnerPage === 'function'
    ? options.renderRunnerPage
    : null;
  const fontsConfig = resolveSystemFontsConfig(options);
  const fontsManifestUrl = fontsConfig.enabled && fontsConfig.entries.length > 0 ? FONTS_MANIFEST_PATH : null;

  return function sampleRequestHandler(req, res) {
    try {
      handleSampleRequest(req, res);
    } catch (err) {
      // Never let a request-handling exception crash the static server process.
      if (!res.writableEnded && !res.headersSent) {
        sendText(res, 500, `request failed: ${err && err.message ? err.message : String(err)}\n`);
      } else if (!res.writableEnded) {
        try { res.destroy(); } catch { /* ignore */ }
      }
    }
  };

  function serveFontsRequest(req, res, rawPath, method) {
    if (rawPath === FONTS_MANIFEST_PATH) {
      const body = Buffer.from(JSON.stringify(fontsConfig.manifest), 'utf8');
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(body.byteLength),
        'cache-control': 'no-store',
        'access-control-allow-origin': '*',
      });
      if (method === 'HEAD') res.end();
      else res.end(body);
      return;
    }
    let decoded;
    try {
      decoded = decodeURIComponent(rawPath);
    } catch {
      sendText(res, 400, 'malformed percent-encoding in path\n');
      return;
    }
    if (decoded.includes('\0') || decoded.includes('\\')) {
      sendText(res, 400, 'invalid font path\n');
      return;
    }
    const file = decoded.startsWith(FONTS_ROUTE_PREFIX) ? decoded.slice(FONTS_ROUTE_PREFIX.length) : '';
    const record = /^[A-Za-z0-9._-]+$/.test(file) ? fontsConfig.files.get(file) : null;
    if (!record) {
      sendText(res, 404, 'unknown font file\n');
      return;
    }
    let realFile;
    try {
      if (!fs.existsSync(record.filePath)) {
        sendText(res, 404, 'not found\n');
        return;
      }
      realFile = fs.realpathSync(record.filePath);
      const realRoot = fs.realpathSync(fontsConfig.fontsDir);
      if (!isPathInside(realRoot, realFile)) {
        sendText(res, 403, 'forbidden: symlink escapes fonts dir\n');
        return;
      }
    } catch (err) {
      const code = err && err.code === 'ENOENT' ? 404 : 403;
      sendText(res, code, code === 404 ? 'not found\n' : 'forbidden\n');
      return;
    }
    let body;
    try {
      body = fs.readFileSync(realFile);
    } catch (err) {
      const code = err && err.code === 'ENOENT' ? 404 : 403;
      sendText(res, code, code === 404 ? 'not found\n' : 'forbidden\n');
      return;
    }
    res.writeHead(200, {
      'content-type': getMimeType(realFile),
      'content-length': String(body.byteLength),
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    });
    if (method === 'HEAD') res.end();
    else res.end(body);
  }

  function handleSampleRequest(req, res) {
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
    if (fontsConfig.enabled && typeof reqPathOnly === 'string'
      && (reqPathOnly === FONTS_MANIFEST_PATH || reqPathOnly.startsWith(FONTS_ROUTE_PREFIX))) {
      serveFontsRequest(req, res, reqPathOnly, method);
      return;
    }

    let resolved = resolveSamplePath(req.url || '/', resolveOpts);
    if (!resolved.ok) {
      sendText(res, resolved.status || 400, `${resolved.reason || 'bad request'}\n`);
      return;
    }
    if (!resolved.virtualRunner) {
      resolved = resolveGameEntryPath(resolved);
    }

    if (resolved.virtualRunner) {
      if (!renderRunnerPage) {
        sendText(res, 404, 'runner page renderer not configured\n');
        return;
      }
      const baseUrl = `http://${(req.headers && req.headers.host) || '127.0.0.1'}`;
      let rendered;
      try {
        // renderRunnerPage may throw synchronously for invalid query config (e.g. bad ?game=).
        rendered = renderRunnerPage({
          gameId,
          gameDir: resolveGameSiteDir(gameId, resolveOpts),
          baseUrl,
          query: resolved.query || {},
          pathname: reqPathOnly,
          fontsManifestUrl,
        });
      } catch (err) {
        const status = err instanceof TypeError ? 400 : 500;
        sendText(res, status, `runner page render failed: ${err && err.message ? err.message : String(err)}\n`);
        return;
      }
      Promise.resolve(rendered).then((html) => {
        if (res.writableEnded) return;
        const body = Buffer.from(String(html), 'utf8');
        try {
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'content-length': String(body.byteLength),
            'cache-control': 'no-store',
            'access-control-allow-origin': '*',
          });
          if (method === 'HEAD') res.end();
          else res.end(body);
        } catch {
          try { res.destroy(); } catch { /* ignore */ }
        }
      }).catch((err) => {
        if (res.writableEnded) return;
        sendText(res, 500, `runner page render failed: ${err && err.message ? err.message : String(err)}\n`);
      });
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
      if (resolved.scopedRoot) {
        const realScopedRoot = fs.realpathSync(resolved.scopedRoot);
        if (!isPathInside(realScopedRoot, realRoot)) {
          sendText(res, 403, 'forbidden: game site escapes games root\n');
          return;
        }
      }
    } catch (err) {
      const code = err && err.code === 'ENOENT' ? 404 : 403;
      sendText(res, code, code === 404 ? 'not found\n' : 'forbidden\n');
      return;
    }

    const body = fs.readFileSync(realFile);
    res.writeHead(200, {
      'content-type': getMimeType(realFile),
      'content-length': String(body.byteLength),
      'cache-control': 'no-store',
      'x-air-sample-cache-bust': resolved.cacheBust || '',
      'access-control-allow-origin': '*',
    });
    if (method === 'HEAD') res.end();
    else res.end(body);
  }
}

/**
 * Start the sample static server. Resolves `{ url, host, port, server, close, gameId, gameDir }`.
 * `options.renderRunnerPage` is invoked with `{ gameId, gameDir, baseUrl, query }`.
 */
export async function startSampleServer(options = {}) {
  const host = options.host || '127.0.0.1';
  const port = Number.isInteger(options.port) && options.port >= 0 ? options.port : 0;
  const gameId = options.gameId || 'brick-breaker';
  validateGameId(gameId);
  const gameDir = path.resolve(options.gameDir || resolveGameSiteDir(gameId, options));

  let renderRunnerPage = options.renderRunnerPage || null;
  if (!renderRunnerPage) {
    const runnerPageModule = await import('./runner-page.mjs');
    renderRunnerPage = runnerPageModule.renderRunnerPage;
  }

  const handler = createSampleRequestHandler({
    gameId,
    gameDir,
    gamesRoot: options.gamesRoot,
    auditRoot: options.auditRoot,
    toolsRoot: options.toolsRoot,
    systemFonts: options.systemFonts,
    fonts: options.fonts,
    fontsDir: options.fontsDir,
    systemFontsDir: options.systemFontsDir,
    systemFontDescriptors: options.systemFontDescriptors,
    statSync: options.statSync,
    existsSync: options.existsSync,
    renderRunnerPage,
  });

  const server = http.createServer(handler);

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

  return { url, host, port: boundPort, server, close, gameId, gameDir };
}

export const createSampleServer = startSampleServer;

function parseServeArgs(argv = []) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case '--game-dir': options.gameDir = next(); break;
      case '--game-id': options.gameId = next(); break;
      case '--games-root': options.gamesRoot = next(); break;
      case '--system-fonts': options.systemFonts = true; break;
      case '--fonts-dir': options.fontsDir = next(); break;
      case '--port': options.port = Number(next()); break;
      case '--host': options.host = next(); break;
      case '--help':
      case '-h': options.help = true; break;
      default: throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let options;
  try {
    options = parseServeArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err && err.message ? err.message : String(err));
    process.exit(1);
  }
  if (options.help) {
    console.log('Usage: node tools/air-sample-runner/serve-sample.mjs --game-dir <dir> [--game-id brick-breaker] [--port 0] [--host 127.0.0.1] [--system-fonts] [--fonts-dir <dir>]');
    process.exit(0);
  }
  startSampleServer(options).then((srv) => {
    console.log(`AIR sample server listening at ${srv.url}/runner (game ${srv.gameId} at ${srv.gameDir})`);
    const shutdown = () => srv.close().then(() => process.exit(0));
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }).catch((err) => {
    console.error(err && err.message ? err.message : String(err));
    process.exit(1);
  });
}
