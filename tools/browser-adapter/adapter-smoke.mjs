/**
 * AIR adapter browser smoke + Chrome pixel parity tool (M240).
 *
 * Formal productization of the temporary `out/run-adapter-browser-smoke.mjs`:
 * launches local headless Chrome once per game (strictly serial, one Chrome at
 * a time), serves a built `build-game-adapter.mjs` output tree over a pure
 * Node static HTTP server, loads the AIR host page (`<id>/index.html`) and the
 * original game page (`<id>/game/<entry>`) in the SAME tab, captures both
 * screenshots plus diagnostics/console/page errors/zero-DOM/visible-element
 * boxes, diffs the PNGs (meanAbs / tol24 / maxDelta), and writes deterministic
 * JSON + Chinese Markdown reports under `<out-dir>`.
 *
 * Browser channel discipline:
 *   - Functional smoke + pixel parity only (non-performance window). Reports
 *     always set `windowValid: false`, `perfClaim: false`, and
 *     `evidenceLayers: ["L1-local-headless-chrome-functional", "non-perf-window"]`.
 *   - Refuses to start when `.team/chrome.lock` or `.team/air-perf-active`
 *     exists (fail-closed report, exit 1).
 *   - Acquires one `.team/slots/` slot via `acquireBrowserSlot` and always
 *     releases it in `finally` (rename release, never touches `chrome.lock`).
 *   - Favicon 404 network log entries are classified separately
 *     (`faviconHttpErrors`); the full `consoleErrors` array is always kept in
 *     the JSON report and any non-favicon console error fails the game.
 *   - Default pass condition (no pixel thresholds):
 *       air.adapterReady === true
 *       && air.zeroDom.pass === true
 *       && air.nonFaviconConsoleErrorCount === 0
 *       && air.pageErrors.length === 0
 *       && original.pageErrors.length === 0
 *     Explicit `--max-tol24` / `--max-mean-abs` additionally enable the pixel
 *     gate (`pixelGateEnforced: true`); without them pixel stats are recorded
 *     for information only.
 *
 * CLI usage:
 *   node tools/browser-adapter/adapter-smoke.mjs
 *     --adapter-root <dir> --games <id1,id2> --out-dir <dir>
 *     [--entry <game>:<html>]... [--width <px>] [--height <px>] [--dpr <n>]
 *     [--boot-timeout-ms <ms>] [--orig-settle-ms <ms>] [--air-settle-ms <ms>]
 *     [--chrome <path>] [--max-tol24 <0..1>] [--max-mean-abs <0..255>]
 *
 * Exit codes: 0 = all games pass, 1 = any failure (fail-closed report still
 * written), 2 = usage/config refusal (nothing written).
 *
 * In-process API: `runAdapterSmoke(options, deps)` is dependency-injected
 * (`deps.spawn`, `deps.cdpFactory`, `deps.acquireBrowserSlot`, `deps.sleep`,
 * `deps.now`, `deps.startStaticServer`, `deps.decodePng`, `deps.computeDiffStats`)
 * so unit tests run hermetically in pure Node without launching Chrome.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import cp from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildChromeArgs,
  createCdpClient,
  acquireBrowserSlot,
  extractDevToolsWsUrl,
  terminateChromeChild,
  removeDirWithRetry,
} from '../air-demo/run-headless.mjs';
import { decodePng, computeDiffStats } from '../air-gate/png-diff.mjs';

export const MODULE_PATH = fileURLToPath(import.meta.url);
export const SCHEMA = 'adapter-smoke/1';
export const EVIDENCE_LAYERS = Object.freeze(['L1-local-headless-chrome-functional', 'non-perf-window']);
export const DEFAULT_VIEWPORT = Object.freeze({ width: 1000, height: 900, dpr: 1 });
export const DEFAULT_BOOT_TIMEOUT_MS = 45000;
export const DEFAULT_ORIG_SETTLE_MS = 3000;
export const DEFAULT_AIR_SETTLE_MS = 1500;
export const MAX_VISIBLE_ELEMENTS = 200;
export const MAX_RENDERED_TEXT = 200;
export const TOL24_THRESHOLD = 24;
export const DEFAULT_CHROME_PATH = process.platform === 'win32'
  ? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
  : (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');

export const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.br': 'application/octet-stream',
  '.apr1': 'application/octet-stream',
  '.faf1': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
});

/** Usage/config refusal (CLI exit 2, nothing written). */
export class UsageConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageConfigError';
    this.exitCode = 2;
  }
}

function isObjectLike(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function formatUsage() {
  return [
    '用法: node tools/browser-adapter/adapter-smoke.mjs --adapter-root <目录> --games <id1,id2> --out-dir <目录> [选项]',
    '',
    '必填参数:',
    '  --adapter-root <目录>      build-game-adapter.mjs 产出的根目录（含 <id>/index.html、<id>/game/ 与 __engine/）',
    '  --games <id1,id2>          逗号分隔的游戏 id 列表（非空）',
    '  --out-dir <目录>           输出目录，必须位于仓库根 out/ 或系统临时目录下（大小写不敏感拒绝 reports/ 与 .. 穿越）',
    '',
    '可选参数:',
    '  --entry <game>:<html>      覆盖原版入口路径（可重复多次）',
    '  --width <px>               视口宽度（默认 1000）',
    '  --height <px>              视口高度（默认 900）',
    '  --dpr <n>                  设备像素比（默认 1）',
    '  --boot-timeout-ms <ms>     AIR 适配页就绪等待超时（默认 45000）',
    '  --orig-settle-ms <ms>      原版页面稳定等待（默认 3000）',
    '  --air-settle-ms <ms>       AIR 适配页稳定等待（默认 1500）',
    '  --chrome <路径>            Chrome 可执行文件（默认环境变量 CHROME 或本机 Chrome）',
    '  --max-tol24 <0..1>         可选像素阈值：tol24 上限（显式传入才启用像素门）',
    '  --max-mean-abs <0..255>    可选像素阈值：meanAbs 上限（显式传入才启用像素门）',
    '  -h, --help                 显示本用法说明',
    '',
    '退出码: 0 = 全部通过，1 = 任一失败（fail-closed，仍写报告），2 = 用法/配置错误（不写任何文件）。',
    '说明: 本工具为功能冒烟与像素对拍（非性能窗口），报告始终写入 windowValid=false、perfClaim=false。',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Deterministic serialization
// ---------------------------------------------------------------------------

export function stableStringify(value, space = 0) {
  const seen = new WeakSet();
  const normalize = (v) => {
    if (v === null || typeof v !== 'object') {
      if (typeof v === 'number' && !Number.isFinite(v)) return null;
      if (v === undefined) return null;
      return v;
    }
    if (seen.has(v)) return '[Circular]';
    seen.add(v);
    let out;
    if (Array.isArray(v)) {
      out = v.map((item) => normalize(item));
    } else {
      out = {};
      for (const key of Object.keys(v).sort()) out[key] = normalize(v[key]);
    }
    seen.delete(v);
    return out;
  };
  return JSON.stringify(normalize(value), null, space);
}

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

// ---------------------------------------------------------------------------
// Option parsing / validation
// ---------------------------------------------------------------------------

function toFiniteNumber(raw, label) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) throw new UsageConfigError(`${label} 必须为有限数值，收到 ${JSON.stringify(raw)}`);
    return raw;
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  throw new UsageConfigError(`${label} 必须为有限数值，收到 ${JSON.stringify(raw)}`);
}

function requirePositiveInt(raw, fallback, label) {
  if (raw === undefined || raw === null) return fallback;
  const n = toFiniteNumber(raw, label);
  if (!Number.isInteger(n) || n <= 0) throw new UsageConfigError(`${label} 必须为正整数，收到 ${JSON.stringify(raw)}`);
  return n;
}

function requireNonNegativeInt(raw, fallback, label) {
  if (raw === undefined || raw === null) return fallback;
  const n = toFiniteNumber(raw, label);
  if (!Number.isInteger(n) || n < 0) throw new UsageConfigError(`${label} 必须为非负整数，收到 ${JSON.stringify(raw)}`);
  return n;
}

function requirePositiveNumber(raw, fallback, label) {
  if (raw === undefined || raw === null) return fallback;
  const n = toFiniteNumber(raw, label);
  if (n <= 0) throw new UsageConfigError(`${label} 必须为大于 0 的有限数值，收到 ${JSON.stringify(raw)}`);
  return n;
}

function requireRangeNumber(raw, min, max, label) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = toFiniteNumber(raw, label);
  if (n < min || n > max) throw new UsageConfigError(`${label} 必须在 [${min}, ${max}] 范围内，收到 ${JSON.stringify(raw)}`);
  return n;
}

export function assertGameId(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || id.includes('..')) {
    throw new UsageConfigError(`游戏 id 非法: ${JSON.stringify(id)}`);
  }
  return id;
}

export function normalizeGames(raw) {
  let list;
  if (Array.isArray(raw)) list = raw.map((v) => String(v).trim());
  else if (typeof raw === 'string') list = raw.split(',').map((v) => v.trim());
  else throw new UsageConfigError('缺少必填参数 --games <id1,id2>');
  if (list.length === 0 || list.some((v) => v === '')) {
    throw new UsageConfigError('--games 必须为非空游戏 id 列表（逗号分隔，不得含空项）');
  }
  const out = [];
  const seen = new Set();
  for (const id of list) {
    assertGameId(id);
    if (seen.has(id)) throw new UsageConfigError(`--games 含重复游戏 id: ${id}`);
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function normalizeEntryPath(raw) {
  if (typeof raw !== 'string') return null;
  let entry = raw.trim();
  if (!entry || entry.includes('\0')) return null;
  entry = entry.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!entry || entry.startsWith('/') || entry.includes('://')) return null;
  if (/^[A-Za-z]:/.test(entry)) return null;
  const segs = entry.split('/');
  if (segs.some((seg) => seg === '' || seg === '..')) return null;
  return entry;
}

export function normalizeEntryOverrides(raw) {
  const map = {};
  if (raw === undefined || raw === null) return map;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== 'string') throw new UsageConfigError('--entry 取值必须为 <game>:<html> 字符串');
      const idx = item.indexOf(':');
      if (idx <= 0 || idx === item.length - 1) throw new UsageConfigError(`--entry 取值非法（需 <game>:<html>）: ${item}`);
      const game = item.slice(0, idx).trim();
      const html = item.slice(idx + 1).trim();
      assertGameId(game);
      const normalized = normalizeEntryPath(html);
      if (!normalized) throw new UsageConfigError(`--entry 的入口路径非法: ${html}`);
      map[game] = normalized;
    }
    return map;
  }
  if (isObjectLike(raw)) {
    for (const [game, html] of Object.entries(raw)) {
      assertGameId(game);
      const normalized = normalizeEntryPath(String(html));
      if (!normalized) throw new UsageConfigError(`--entry 的入口路径非法: ${html}`);
      map[game] = normalized;
    }
    return map;
  }
  throw new UsageConfigError('--entry 取值非法（需 <game>:<html>）');
}

/**
 * Resolve the original page entry for a game:
 *   --entry override > <id>/scene.json `entry` > game/index.html > game.html > index.html.
 */
export function resolveOriginalEntry({ adapterRoot, gameId, entryOverrides = {}, io = fs } = {}) {
  if (isObjectLike(entryOverrides) && Object.hasOwn(entryOverrides, gameId)) {
    const override = normalizeEntryPath(entryOverrides[gameId]);
    if (!override) throw new Error(`游戏 ${gameId} 的 --entry 覆盖路径非法`);
    return override;
  }
  const scenePath = path.join(adapterRoot, gameId, 'scene.json');
  try {
    if (io.existsSync(scenePath)) {
      const scene = JSON.parse(String(io.readFileSync(scenePath, 'utf8')).replace(/^\uFEFF/, ''));
      if (scene && typeof scene.entry === 'string' && scene.entry.trim()) {
        const fromScene = normalizeEntryPath(scene.entry);
        if (!fromScene) throw new Error(`游戏 ${gameId} 的 scene.json entry 非法: ${JSON.stringify(scene.entry)}`);
        return fromScene;
      }
    }
  } catch (err) {
    if (err && /scene\.json entry 非法/.test(err.message || '')) throw err;
  }
  const gameDir = path.join(adapterRoot, gameId, 'game');
  if (io.existsSync(path.join(gameDir, 'index.html'))) return 'index.html';
  if (io.existsSync(path.join(gameDir, 'game.html'))) return 'game.html';
  return 'index.html';
}

export function parseAdapterSmokeArgs(argv = process.argv.slice(2)) {
  const raw = { entry: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i]);
    const eq = token.indexOf('=');
    const name = eq === -1 ? token : token.slice(0, eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);
    const consume = () => {
      if (inline !== undefined) return inline;
      i += 1;
      if (i >= argv.length) throw new UsageConfigError(`参数 ${name} 缺少取值`);
      return String(argv[i]);
    };
    switch (name) {
      case '--adapter-root': raw.adapterRoot = consume(); break;
      case '--games': raw.games = consume(); break;
      case '--entry': raw.entry.push(consume()); break;
      case '--width': raw.width = consume(); break;
      case '--height': raw.height = consume(); break;
      case '--dpr': raw.dpr = consume(); break;
      case '--boot-timeout-ms': raw.bootTimeoutMs = consume(); break;
      case '--orig-settle-ms': raw.origSettleMs = consume(); break;
      case '--air-settle-ms': raw.airSettleMs = consume(); break;
      case '--out-dir': raw.outDir = consume(); break;
      case '--chrome': raw.chromePath = consume(); break;
      case '--max-tol24': raw.maxTol24 = consume(); break;
      case '--max-mean-abs': raw.maxMeanAbs = consume(); break;
      case '--help':
      case '-h':
        return { help: true };
      default:
        if (name.startsWith('-')) throw new UsageConfigError(`未知参数: ${name}`);
        throw new UsageConfigError(`意外的位置参数: ${token}`);
    }
  }
  if (typeof raw.adapterRoot !== 'string' || !raw.adapterRoot.trim()) {
    throw new UsageConfigError('缺少必填参数 --adapter-root <目录>');
  }
  if (raw.games === undefined || !String(raw.games).trim()) {
    throw new UsageConfigError('缺少必填参数 --games <id1,id2>');
  }
  if (typeof raw.outDir !== 'string' || !raw.outDir.trim()) {
    throw new UsageConfigError('缺少必填参数 --out-dir <目录>');
  }
  const options = {
    adapterRoot: raw.adapterRoot,
    games: normalizeGames(raw.games),
    outDir: raw.outDir,
    entryOverrides: normalizeEntryOverrides(raw.entry),
  };
  if (raw.chromePath !== undefined) options.chromePath = raw.chromePath;
  if (raw.width !== undefined) options.width = requirePositiveInt(raw.width, DEFAULT_VIEWPORT.width, '--width');
  if (raw.height !== undefined) options.height = requirePositiveInt(raw.height, DEFAULT_VIEWPORT.height, '--height');
  if (raw.dpr !== undefined) options.dpr = requirePositiveNumber(raw.dpr, DEFAULT_VIEWPORT.dpr, '--dpr');
  if (raw.bootTimeoutMs !== undefined) options.bootTimeoutMs = requireNonNegativeInt(raw.bootTimeoutMs, DEFAULT_BOOT_TIMEOUT_MS, '--boot-timeout-ms');
  if (raw.origSettleMs !== undefined) options.origSettleMs = requireNonNegativeInt(raw.origSettleMs, DEFAULT_ORIG_SETTLE_MS, '--orig-settle-ms');
  if (raw.airSettleMs !== undefined) options.airSettleMs = requireNonNegativeInt(raw.airSettleMs, DEFAULT_AIR_SETTLE_MS, '--air-settle-ms');
  if (raw.maxTol24 !== undefined) options.maxTol24 = requireRangeNumber(raw.maxTol24, 0, 1, '--max-tol24');
  if (raw.maxMeanAbs !== undefined) options.maxMeanAbs = requireRangeNumber(raw.maxMeanAbs, 0, 255, '--max-mean-abs');
  return options;
}

// ---------------------------------------------------------------------------
// Out-dir guard
// ---------------------------------------------------------------------------

function canonicalizeWithAncestors(targetPath, io) {
  let cur = path.resolve(targetPath);
  const tail = [];
  for (let i = 0; i < 64; i += 1) {
    try {
      if (io.existsSync(cur)) {
        const real = io.realpathSync(cur);
        return tail.length ? path.resolve(real, ...tail.reverse()) : path.resolve(real);
      }
    } catch {
      // Unreadable ancestor: keep walking up.
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.push(path.basename(cur));
    cur = parent;
  }
  return path.resolve(targetPath);
}

function compareKey(p) {
  return String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function isInsideOrEqual(child, root) {
  const c = compareKey(child);
  const r = compareKey(root);
  if (!r) return false;
  return c === r || c.startsWith(r + '/');
}

function findRepoRootsFromModule(io = fs) {
  const roots = [];
  const walk = (startDir, marker, isDirOnly) => {
    let cur = path.resolve(startDir);
    for (let i = 0; i < 32; i += 1) {
      try {
        const candidate = path.join(cur, marker);
        if (io.existsSync(candidate)) {
          if (!isDirOnly || io.statSync(candidate).isDirectory()) {
            roots.push(cur);
            return;
          }
        }
      } catch {
        // keep walking
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  };
  walk(path.dirname(MODULE_PATH), '.git', false);
  walk(path.dirname(MODULE_PATH), '.team', true);
  return roots;
}

/**
 * Validate `--out-dir`: it must live strictly under the repository root's
 * `out/` directory or under `os.tmpdir()`. Any `..` segment, any `reports`
 * path segment (case-insensitive), and any other repository path is refused.
 * Returns `{ outDir, canonical, allowedRoot }`; throws UsageConfigError.
 */
export function assertOutDirAllowed(outDir, options = {}) {
  const raw = typeof outDir === 'string' ? outDir : '';
  if (!raw.trim()) throw new UsageConfigError('--out-dir 不能为空');
  if (raw.includes('\0')) throw new UsageConfigError('--out-dir 含非法 NUL 字符');
  const rawSegments = raw.replace(/\\/g, '/').split('/');
  if (rawSegments.some((seg) => seg === '..')) {
    throw new UsageConfigError('--out-dir 拒绝 .. 路径穿越');
  }
  if (rawSegments.some((seg) => seg.toLowerCase() === 'reports')) {
    throw new UsageConfigError('--out-dir 拒绝写入 reports/ 目录');
  }
  const io = options.io || fs;
  const resolved = path.resolve(raw);
  const canonical = canonicalizeWithAncestors(resolved, io);
  const canonSegments = canonical.replace(/\\/g, '/').split('/');
  if (canonSegments.some((seg) => seg.toLowerCase() === 'reports')) {
    throw new UsageConfigError('--out-dir 拒绝写入 reports/ 目录');
  }

  const tmpRoot = canonicalizeWithAncestors(path.resolve(options.tmpDir || os.tmpdir()), io);
  if (isInsideOrEqual(canonical, tmpRoot)) {
    return { outDir: resolved, canonical, allowedRoot: 'tmpdir' };
  }

  let repoRoots = [];
  if (Array.isArray(options.repoRoots) && options.repoRoots.length > 0) {
    repoRoots = options.repoRoots.map((r) => path.resolve(String(r)));
  } else if (typeof options.repoRoot === 'string' && options.repoRoot.trim()) {
    repoRoots = [path.resolve(options.repoRoot)];
  } else {
    repoRoots = findRepoRootsFromModule(io);
  }
  for (const repoRoot of repoRoots) {
    const outRoot = canonicalizeWithAncestors(path.join(repoRoot, 'out'), io);
    if (isInsideOrEqual(canonical, outRoot)) {
      return { outDir: resolved, canonical, allowedRoot: 'repo-out' };
    }
  }
  throw new UsageConfigError('--out-dir 必须位于仓库根 out/ 或系统临时目录下（拒绝仓库其它路径）');
}

// ---------------------------------------------------------------------------
// Static file server (pure Node, adapter-root rooted)
// ---------------------------------------------------------------------------

/**
 * Resolve a raw request pathname against `rootReal`. Pure and injectable.
 * Rejects NUL, backslashes, `..` segments (raw or percent-decoded, including
 * Windows case/drive escapes), and symlink escapes. Returns
 * `{ ok, status, filePath, relPath, contentType, reason }`.
 */
export function resolveStaticRequestPath(rootReal, rawPathname, options = {}) {
  const io = options.io || fs;
  const raw = typeof rawPathname === 'string' ? rawPathname : '';
  if (raw.includes('\0')) return { ok: false, status: 400, reason: 'NUL 字符' };
  if (raw.includes('\\')) return { ok: false, status: 403, reason: '反斜杠路径' };
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return { ok: false, status: 400, reason: 'URL 解码失败' };
  }
  if (decoded.includes('\0')) return { ok: false, status: 400, reason: 'NUL 字符' };
  if (decoded.includes('\\')) return { ok: false, status: 403, reason: '反斜杠路径' };
  if (raw.split('/').some((seg) => seg === '..') || decoded.split('/').some((seg) => seg === '..')) {
    return { ok: false, status: 403, reason: '.. 路径穿越' };
  }
  let rel = decoded.replace(/^\/+/, '');
  if (rel === '' || decoded.endsWith('/')) rel = rel ? `${rel}index.html` : 'index.html';
  const rootNorm = path.resolve(rootReal);
  const full = path.resolve(rootNorm, rel);
  const relCheck = path.relative(rootNorm, full);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    return { ok: false, status: 403, reason: '路径越界' };
  }
  const lowerFull = full.replace(/\\/g, '/').toLowerCase();
  const lowerRoot = rootNorm.replace(/\\/g, '/').toLowerCase();
  if (lowerFull !== lowerRoot && !lowerFull.startsWith(`${lowerRoot}/`)) {
    return { ok: false, status: 403, reason: '路径越界' };
  }
  const finalize = (fileAbs, relPath) => {
    let realFile;
    try {
      realFile = io.realpathSync(fileAbs);
    } catch {
      return { ok: false, status: 404, reason: '文件不存在' };
    }
    const lowerReal = realFile.replace(/\\/g, '/').toLowerCase();
    if (lowerReal !== lowerRoot && !lowerReal.startsWith(`${lowerRoot}/`)) {
      return { ok: false, status: 403, reason: '符号链接越界' };
    }
    const ext = path.extname(realFile).toLowerCase();
    return {
      ok: true,
      status: 200,
      filePath: realFile,
      relPath: relPath.replace(/\\/g, '/'),
      contentType: MIME_TYPES[ext] || 'application/octet-stream',
    };
  };
  let stat = null;
  try {
    if (io.existsSync(full)) stat = io.statSync(full);
  } catch {
    stat = null;
  }
  if (stat && stat.isDirectory()) {
    const indexFull = path.join(full, 'index.html');
    try {
      if (io.existsSync(indexFull) && io.statSync(indexFull).isFile()) {
        return finalize(indexFull, path.posix.join(rel, 'index.html'));
      }
    } catch {
      // fall through to 404
    }
    return { ok: false, status: 404, reason: '目录缺少 index.html' };
  }
  if (!stat || !stat.isFile()) return { ok: false, status: 404, reason: '文件不存在' };
  return finalize(full, rel);
}

export function startAdapterStaticServer(options = {}) {
  const io = options.io || fs;
  const rootReal = io.realpathSync(path.resolve(options.rootDir));
  const server = http.createServer((req, res) => {
    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('method not allowed');
      return;
    }
    try {
      const rawUrl = typeof req.url === 'string' && req.url ? req.url : '/';
      let rawPath;
      if (/^https?:\/\//i.test(rawUrl)) {
        try {
          rawPath = new URL(rawUrl).pathname || '/';
        } catch {
          rawPath = '/';
        }
      } else {
        const qIndex = rawUrl.indexOf('?');
        rawPath = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
        const hIndex = rawPath.indexOf('#');
        if (hIndex !== -1) rawPath = rawPath.slice(0, hIndex);
        if (!rawPath.startsWith('/')) rawPath = `/${rawPath}`;
      }
      const resolved = resolveStaticRequestPath(rootReal, rawPath, { io });
      if (!resolved.ok) {
        const status = resolved.status || 404;
        res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end(status === 403 ? 'forbidden' : (status === 400 ? 'bad request' : 'not found'));
        return;
      }
      const stat = io.statSync(resolved.filePath);
      res.writeHead(200, {
        'content-type': resolved.contentType,
        'content-length': stat.size,
        'cache-control': 'no-store',
      });
      if (method === 'HEAD') {
        res.end();
        return;
      }
      const stream = io.createReadStream(resolved.filePath);
      stream.on('error', () => {
        try { res.destroy(); } catch { /* ignore */ }
      });
      stream.pipe(res);
    } catch {
      try {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('internal error');
      } catch {
        // response already gone
      }
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, options.host || '127.0.0.1', () => {
      const addr = server.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      resolve({
        server,
        port,
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Console / page error classification
// ---------------------------------------------------------------------------

/**
 * True only for a favicon.ico HTTP 404 network log entry. Any other console
 * error (including non-favicon 404s) stays a failure.
 */
export function isFaviconHttpError(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const url = typeof entry.url === 'string' ? entry.url : '';
  const text = typeof entry.text === 'string' ? entry.text : '';
  const source = typeof entry.source === 'string' ? entry.source.toLowerCase() : '';
  const mentionsFavicon = /\/favicon\.ico(?:[?#]|$)/i.test(url) || /\/favicon\.ico(?:[?#]|$)/i.test(text);
  if (!mentionsFavicon) return false;
  const status404 = entry.status === 404 || entry.httpStatus === 404
    || /(?:^|\D)404(?:\D|$)/.test(text)
    || /not found/i.test(text);
  if (!status404) return false;
  if (source === 'network' || source === 'other' || source === 'console-api' || source === 'log' || source === '') return true;
  return false;
}

export function classifyConsoleErrors(entries) {
  const all = Array.isArray(entries) ? entries.slice() : [];
  const faviconHttpErrors = [];
  const nonFaviconConsoleErrors = [];
  for (const entry of all) {
    if (isFaviconHttpError(entry)) faviconHttpErrors.push(entry);
    else nonFaviconConsoleErrors.push(entry);
  }
  return {
    consoleErrors: all,
    faviconHttpErrors,
    nonFaviconConsoleErrors,
    nonFaviconConsoleErrorCount: nonFaviconConsoleErrors.length,
  };
}

// ---------------------------------------------------------------------------
// Probe expressions
// ---------------------------------------------------------------------------

export const AIR_BOOT_EXPRESSION = `JSON.stringify({
  ready: !!(window.__auditAdapter && window.__auditAdapter.ready),
  error: (window.__auditAdapter && window.__auditAdapter.error) || null,
  state: (document.documentElement && document.documentElement.dataset && document.documentElement.dataset.auditAdapterState) || null
})`;

export const AIR_PROBE_EXPRESSION = `JSON.stringify((() => {
  const adapter = window.__auditAdapter || {};
  const diag = window.__audit || {};
  const dataset = {};
  try {
    const ds = (document.documentElement && document.documentElement.dataset) || {};
    for (const key of Object.keys(ds)) dataset[key] = String(ds[key]);
  } catch (e) {}
  const renderedRaw = Array.isArray(adapter.renderedText) ? adapter.renderedText : [];
  const isVisible = (el) => {
    try {
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0' && r.width > 0 && r.height > 0;
    } catch (e) { return false; }
  };
  const skipTags = { CANVAS: 1, SCRIPT: 1, STYLE: 1, LINK: 1, META: 1, NOSCRIPT: 1, TEMPLATE: 1 };
  const all = document.body ? Array.from(document.body.querySelectorAll('*')) : [];
  const visibleNonCanvas = [];
  for (const el of all) {
    if (skipTags[el.tagName]) continue;
    if (isVisible(el)) visibleNonCanvas.push(el.tagName + '#' + (el.id || '') + '.' + (typeof el.className === 'string' ? el.className : ''));
  }
  const canvases = Array.from(document.querySelectorAll('canvas'));
  const renderedText = renderedRaw.slice(0, 200).map((item) => {
    const text = item && typeof item.text === 'string' ? item.text.slice(0, 200) : '';
    const rect = item && Array.isArray(item.rect) && item.rect.length === 4 ? item.rect.slice(0, 4).map(Number) : null;
    return { text, rect };
  });
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const fc = num(diag.frameCount);
  return {
    adapterReady: adapter.ready === true,
    adapterError: adapter.error === null || adapter.error === undefined ? null : String(adapter.error).slice(0, 800),
    dataset,
    datasetState: dataset.auditAdapterState || null,
    diagnostics: {
      frameCount: fc === null ? 0 : fc,
      drawCalls: num(diag.drawCalls),
      drawnBoxes: num(diag.drawnBoxes),
      drawnGlyphs: num(diag.drawnGlyphs),
      textRunCount: num(diag.textRunCount),
      boxRunCount: num(diag.boxRunCount),
      mode: typeof diag.mode === 'string' ? diag.mode : null,
      error: diag.error === null || diag.error === undefined ? null : String(diag.error).slice(0, 800)
    },
    renderedText,
    renderedTextTotal: renderedRaw.length,
    zeroDom: {
      canvasCount: canvases.length,
      visibleNonCanvasCount: visibleNonCanvas.length,
      visibleNonCanvas: visibleNonCanvas.slice(0, 50)
    }
  };
})())`;

export const ORIGINAL_PROBE_EXPRESSION = `JSON.stringify((() => {
  const isVisible = (el) => {
    try {
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0' && r.width > 0 && r.height > 0;
    } catch (e) { return false; }
  };
  const all = document.body ? Array.from(document.body.querySelectorAll('*')) : [];
  const visible = all.filter(isVisible);
  const visibleElements = visible.slice(0, 200).map((el) => {
    const r = el.getBoundingClientRect();
    const rawText = el.innerText || el.textContent || '';
    const text = String(rawText).replace(/\\s+/g, ' ').trim().slice(0, 80);
    const round2 = (n) => Math.round(Number(n) * 100) / 100;
    return {
      tagName: el.tagName,
      id: el.id || '',
      className: typeof el.className === 'string' ? el.className : '',
      text,
      rect: [round2(r.x), round2(r.y), round2(r.width), round2(r.height)]
    };
  });
  return {
    title: document.title,
    readyState: document.readyState,
    visibleElementCount: visible.length,
    visibleElements,
    canvasCount: document.querySelectorAll('canvas').length,
    bodyTextSample: String(document.body ? document.body.innerText : '').replace(/\\r\\n?/g, '\\n').slice(0, 600)
  };
})())`;

// ---------------------------------------------------------------------------
// Evidence normalization + verdict
// ---------------------------------------------------------------------------

function normalizeDataset(raw) {
  const out = {};
  if (isObjectLike(raw)) {
    for (const key of Object.keys(raw).sort()) {
      const v = raw[key];
      if (v !== null && v !== undefined) out[key] = String(v).slice(0, 200);
    }
  }
  return out;
}

function normalizeDiagnostics(raw) {
  const d = isObjectLike(raw) ? raw : {};
  const numOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const fc = numOrNull(d.frameCount);
  return {
    frameCount: fc === null ? 0 : fc,
    drawCalls: numOrNull(d.drawCalls),
    drawnBoxes: numOrNull(d.drawnBoxes),
    drawnGlyphs: numOrNull(d.drawnGlyphs),
    textRunCount: numOrNull(d.textRunCount),
    boxRunCount: numOrNull(d.boxRunCount),
    mode: typeof d.mode === 'string' ? d.mode : null,
    error: d.error === null || d.error === undefined ? null : String(d.error).slice(0, 800),
  };
}

function normalizeRenderedText(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, MAX_RENDERED_TEXT)) {
    if (!isObjectLike(item)) continue;
    const text = typeof item.text === 'string' ? item.text.slice(0, 200) : '';
    const rect = Array.isArray(item.rect) && item.rect.length === 4 && item.rect.every((v) => Number.isFinite(Number(v)))
      ? item.rect.slice(0, 4).map(Number)
      : null;
    out.push({ text, rect });
  }
  return out;
}

function normalizeVisibleElements(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const el of raw.slice(0, MAX_VISIBLE_ELEMENTS)) {
    if (!isObjectLike(el)) continue;
    const rect = Array.isArray(el.rect) && el.rect.length === 4 && el.rect.every((v) => Number.isFinite(Number(v)))
      ? el.rect.slice(0, 4).map(Number)
      : null;
    out.push({
      tagName: typeof el.tagName === 'string' ? el.tagName.slice(0, 32) : '',
      id: typeof el.id === 'string' ? el.id.slice(0, 128) : '',
      className: typeof el.className === 'string' ? el.className.slice(0, 200) : '',
      text: typeof el.text === 'string' ? el.text.slice(0, 80) : '',
      rect,
    });
  }
  return out;
}

export function evaluateZeroDom(raw) {
  const z = isObjectLike(raw) ? raw : null;
  const failures = [];
  const canvasCount = z && Number.isInteger(z.canvasCount) ? z.canvasCount : null;
  const visibleNonCanvasCount = z && Number.isInteger(z.visibleNonCanvasCount) ? z.visibleNonCanvasCount : null;
  const visibleNonCanvas = z && Array.isArray(z.visibleNonCanvas) ? z.visibleNonCanvas.map(String).slice(0, 50) : [];
  if (!z) {
    failures.push('zeroDom 证据缺失');
  } else {
    if (canvasCount === null) failures.push('canvasCount 缺失');
    else if (canvasCount !== 1) failures.push(`canvasCount=${canvasCount}（要求恰好 1 个 canvas）`);
    if (visibleNonCanvasCount === null) failures.push('visibleNonCanvasCount 缺失');
    else if (visibleNonCanvasCount !== 0) failures.push(`可见非 canvas 元素 ${visibleNonCanvasCount} 个（要求 0）`);
  }
  return { pass: failures.length === 0, canvasCount, visibleNonCanvasCount, visibleNonCanvas, failures };
}

/**
 * Pure per-game verdict. Default pass condition plus optional pixel gate
 * (only enforced when a threshold is explicitly provided).
 */
export function evaluateGameVerdict({ air, original, pixel, maxTol24 = null, maxMeanAbs = null } = {}) {
  const reasons = [];
  if (!isObjectLike(air)) {
    reasons.push('AIR 采集结果缺失');
  } else {
    if (air.adapterReady !== true) reasons.push('AIR 适配页未就绪');
    if (!isObjectLike(air.zeroDom) || air.zeroDom.pass !== true) {
      const detail = isObjectLike(air.zeroDom) && Array.isArray(air.zeroDom.failures) && air.zeroDom.failures.length > 0
        ? `：${air.zeroDom.failures.join('；')}`
        : '';
      reasons.push(`zeroDom 未通过${detail}`);
    }
    if (air.nonFaviconConsoleErrorCount !== 0) {
      reasons.push(`存在非 favicon 控制台错误 ${air.nonFaviconConsoleErrorCount} 条`);
    }
    if (!Array.isArray(air.pageErrors) || air.pageErrors.length > 0) {
      reasons.push(`AIR 页面错误 ${Array.isArray(air.pageErrors) ? air.pageErrors.length : '缺失'} 条`);
    }
  }
  if (!isObjectLike(original)) {
    reasons.push('原版采集结果缺失');
  } else if (!Array.isArray(original.pageErrors) || original.pageErrors.length > 0) {
    reasons.push(`原版页面错误 ${Array.isArray(original.pageErrors) ? original.pageErrors.length : '缺失'} 条`);
  }
  if (isObjectLike(pixel) && typeof pixel.error === 'string' && pixel.error) {
    reasons.push(`像素对拍失败: ${pixel.error}`);
  }
  if (maxTol24 !== null && maxTol24 !== undefined) {
    if (!isObjectLike(pixel) || typeof pixel.tol24 !== 'number' || !Number.isFinite(pixel.tol24)) {
      reasons.push('tol24 像素阈值门缺少像素统计');
    } else if (pixel.tol24 > maxTol24) {
      reasons.push(`tol24=${pixel.tol24} 超过阈值 ${maxTol24}`);
    }
  }
  if (maxMeanAbs !== null && maxMeanAbs !== undefined) {
    if (!isObjectLike(pixel) || typeof pixel.meanAbs !== 'number' || !Number.isFinite(pixel.meanAbs)) {
      reasons.push('meanAbs 像素阈值门缺少像素统计');
    } else if (pixel.meanAbs > maxMeanAbs) {
      reasons.push(`meanAbs=${pixel.meanAbs} 超过阈值 ${maxMeanAbs}`);
    }
  }
  return { pass: reasons.length === 0, reasons };
}

// ---------------------------------------------------------------------------
// Chrome path / browser lock
// ---------------------------------------------------------------------------

export function resolveChromeExecutable(options = {}, deps = {}) {
  const env = options.env || process.env;
  const explicit = typeof options.chromePath === 'string' && options.chromePath.trim() ? options.chromePath.trim() : null;
  const envChrome = env && typeof env.CHROME === 'string' && env.CHROME.trim() ? env.CHROME.trim() : null;
  const candidate = explicit || envChrome || DEFAULT_CHROME_PATH;
  const source = explicit ? 'option' : (envChrome ? 'env.CHROME' : 'default');
  const exists = deps.existsSync || fs.existsSync;
  const stat = deps.statSync || fs.statSync;
  try {
    if (!exists(candidate)) return { ok: false, path: candidate, source, reason: 'Chrome 可执行文件不存在' };
    if (!stat(candidate).isFile()) return { ok: false, path: candidate, source, reason: 'Chrome 路径不是文件' };
  } catch (err) {
    return { ok: false, path: candidate, source, reason: `Chrome 路径检查失败: ${err && err.message ? err.message : String(err)}` };
  }
  return { ok: true, path: path.resolve(candidate), source, reason: null };
}

export function findTeamDir(startDir, io = fs) {
  let cur = path.resolve(startDir);
  for (let i = 0; i < 32; i += 1) {
    try {
      const teamPath = path.join(cur, '.team');
      if (io.existsSync(teamPath) && io.statSync(teamPath).isDirectory()) return cur;
    } catch {
      // keep walking
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export function resolveBrowserLock(options = {}, deps = {}) {
  const io = deps.fs || fs;
  const roots = [];
  if (typeof options.mainRoot === 'string' && options.mainRoot.trim()) {
    roots.push(path.resolve(options.mainRoot));
  } else {
    const fromCwd = findTeamDir(options.cwd || process.cwd(), io);
    if (fromCwd) roots.push(fromCwd);
    const fromModule = findTeamDir(path.dirname(MODULE_PATH), io);
    if (fromModule) roots.push(fromModule);
  }
  const seen = new Set();
  for (const root of roots) {
    const key = root.replace(/\\/g, '/').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const teamDir = path.join(root, '.team');
    const lockPath = path.join(teamDir, 'chrome.lock');
    const perfPath = path.join(teamDir, 'air-perf-active');
    let lockExists = false;
    let perfExists = false;
    try { lockExists = io.existsSync(lockPath); } catch { lockExists = false; }
    try { perfExists = io.existsSync(perfPath); } catch { perfExists = false; }
    if (lockExists) return { refused: true, reason: '.team/chrome.lock 存在', mainRoot: root };
    if (perfExists) return { refused: true, reason: '.team/air-perf-active 存在', mainRoot: root };
  }
  return { refused: false, reason: null, mainRoot: roots[0] || null };
}

// ---------------------------------------------------------------------------
// Option normalization
// ---------------------------------------------------------------------------

function normalizeRunOptions(options = {}, deps = {}) {
  const opts = isObjectLike(options) ? options : {};
  const io = deps.fs || fs;
  if (typeof opts.adapterRoot !== 'string' || !opts.adapterRoot.trim()) {
    throw new UsageConfigError('缺少必填参数 --adapter-root <目录>');
  }
  const adapterRoot = path.resolve(opts.adapterRoot);
  let isDir = false;
  try {
    isDir = io.existsSync(adapterRoot) && io.statSync(adapterRoot).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new UsageConfigError('--adapter-root 必须是已存在的目录');

  const games = normalizeGames(opts.games);
  const width = requirePositiveInt(opts.width, DEFAULT_VIEWPORT.width, '--width');
  const height = requirePositiveInt(opts.height, DEFAULT_VIEWPORT.height, '--height');
  const dpr = requirePositiveNumber(opts.dpr, DEFAULT_VIEWPORT.dpr, '--dpr');
  const bootTimeoutMs = requireNonNegativeInt(opts.bootTimeoutMs, DEFAULT_BOOT_TIMEOUT_MS, '--boot-timeout-ms');
  const origSettleMs = requireNonNegativeInt(opts.origSettleMs, DEFAULT_ORIG_SETTLE_MS, '--orig-settle-ms');
  const airSettleMs = requireNonNegativeInt(opts.airSettleMs, DEFAULT_AIR_SETTLE_MS, '--air-settle-ms');
  const maxTol24 = requireRangeNumber(opts.maxTol24, 0, 1, '--max-tol24');
  const maxMeanAbs = requireRangeNumber(opts.maxMeanAbs, 0, 255, '--max-mean-abs');
  const entryOverrides = normalizeEntryOverrides(
    opts.entryOverrides !== undefined ? opts.entryOverrides : opts.entry,
  );
  if (typeof opts.outDir !== 'string' || !opts.outDir.trim()) {
    throw new UsageConfigError('缺少必填参数 --out-dir <目录>');
  }
  const guard = assertOutDirAllowed(opts.outDir, {
    io,
    tmpDir: opts.tmpDir || deps.tmpDir || os.tmpdir(),
    repoRoot: opts.repoRoot || deps.repoRoot,
    repoRoots: opts.repoRoots || deps.repoRoots,
  });
  const pixelGateEnforced = maxTol24 !== null || maxMeanAbs !== null;
  return {
    adapterRoot,
    games,
    outDir: guard.outDir,
    outDirCanonical: guard.canonical,
    width,
    height,
    dpr,
    bootTimeoutMs,
    origSettleMs,
    airSettleMs,
    chromePath: typeof opts.chromePath === 'string' && opts.chromePath.trim() ? opts.chromePath.trim() : null,
    env: opts.env || process.env,
    entryOverrides,
    mainRoot: typeof opts.mainRoot === 'string' && opts.mainRoot.trim() ? path.resolve(opts.mainRoot) : null,
    cwd: typeof opts.cwd === 'string' && opts.cwd.trim() ? path.resolve(opts.cwd) : process.cwd(),
    maxSlots: Number.isInteger(opts.maxSlots) ? opts.maxSlots : 2,
    ignoreBrowserLocks: opts.ignoreBrowserLocks === true,
    maxTol24,
    maxMeanAbs,
    pixelGateEnforced,
    existsSync: opts.existsSync,
    statSync: opts.statSync,
  };
}

// ---------------------------------------------------------------------------
// Single-game capture
// ---------------------------------------------------------------------------

function makePlaceholderGame(gameId, entry, reason) {
  return {
    id: gameId,
    entry,
    airUrlPath: `${gameId}/index.html`,
    originalUrlPath: `${gameId}/game/${entry}`,
    air: null,
    original: null,
    pixel: null,
    pass: false,
    reasons: [reason],
    error: null,
  };
}

async function captureOneGame(ctx) {
  const {
    gameId, entry, origin, chromePath, outDir, opts, spawnFn, cdpFactory, decodePngFn, computeDiffStatsFn, now, sleep,
  } = ctx;
  const gameOutDir = path.join(outDir, gameId);
  fs.mkdirSync(gameOutDir, { recursive: true });
  for (const stale of ['air.png', 'original.png']) {
    try { fs.rmSync(path.join(gameOutDir, stale), { force: true }); } catch { /* best effort */ }
  }
  const record = {
    id: gameId,
    entry,
    airUrlPath: `${gameId}/index.html`,
    originalUrlPath: `${gameId}/game/${entry}`,
    air: null,
    original: null,
    pixel: null,
    pass: false,
    reasons: [],
    error: null,
  };

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-smoke-chrome-'));
  let child = null;
  let cdp = null;
  let exited = false;
  let exitCode = null;
  let spawnError = null;
  let exitPromise = Promise.resolve({ code: null });

  try {
    const chromeArgs = buildChromeArgs({ userDataDir, width: opts.width, height: opts.height, url: 'about:blank' });
    child = spawnFn(chromePath, chromeArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    exitPromise = new Promise((resolve) => {
      let settled = false;
      const settle = (code) => {
        if (settled) return;
        settled = true;
        exited = true;
        exitCode = code === undefined || code === null ? null : code;
        resolve({ code: exitCode });
      };
      if (child && typeof child.once === 'function') {
        child.once('error', (err) => {
          if (!spawnError) spawnError = err;
          settle(null);
        });
        child.once('exit', (code) => settle(code));
        child.once('close', (code) => settle(code));
      }
    });
    let stderrText = '';
    if (child && child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (d) => { stderrText = (stderrText + String(d)).slice(-131072); });
    }
    if (child && child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', () => {});
    }

    const wsDeadline = now() + 15000;
    let wsUrl = null;
    while (!wsUrl && now() < wsDeadline) {
      if (spawnError) throw new Error(`Chrome 启动失败: ${spawnError.message || String(spawnError)}`);
      wsUrl = extractDevToolsWsUrl(stderrText);
      if (!wsUrl) {
        try {
          const lines = fs.readFileSync(path.join(userDataDir, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
          if (lines.length >= 2 && lines[0] && lines[1]) wsUrl = `ws://127.0.0.1:${lines[0]}${lines[1]}`;
        } catch {
          // port file not written yet
        }
      }
      if (wsUrl) break;
      if (exited) throw new Error(`Chrome 提前退出 code=${exitCode}`);
      await sleep(50);
    }
    if (spawnError) throw new Error(`Chrome 启动失败: ${spawnError.message || String(spawnError)}`);
    if (!wsUrl) throw new Error('等待 Chrome DevTools WebSocket 超时');

    cdp = cdpFactory(wsUrl, { callTimeoutMs: 20000 });
    await cdp.connect();
    const targets = await cdp.send('Target.getTargets');
    const pageTarget = (targets && Array.isArray(targets.targetInfos) ? targets.targetInfos : []).find((t) => t && t.type === 'page');
    if (!pageTarget) throw new Error('Chrome 中未找到 page 目标');
    const attach = await cdp.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });
    const sessionId = attach && attach.sessionId;

    let stageConsole = [];
    let stagePage = [];
    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p && p.type === 'error') {
        const text = (Array.isArray(p.args) ? p.args : [])
          .map((a) => (a && a.value !== undefined ? String(a.value) : (a && a.description ? a.description : '')))
          .join(' ')
          .slice(0, 500);
        stageConsole.push({ channel: 'console-api', source: 'console-api', level: 'error', text, url: '' });
      }
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      const d = (p && p.exceptionDetails) || {};
      const text = (d.exception && d.exception.description ? d.exception.description : (d.text || 'uncaught exception')).slice(0, 800);
      stagePage.push(text);
    });
    cdp.on('Log.entryAdded', (p) => {
      const e = (p && p.entry) || {};
      if (e.level === 'error') {
        stageConsole.push({
          channel: 'log',
          source: typeof e.source === 'string' ? e.source : '',
          level: e.level || 'error',
          text: typeof e.text === 'string' ? e.text.slice(0, 500) : '',
          url: typeof e.url === 'string' ? e.url.slice(0, 1000) : '',
        });
      }
    });

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Log.enable', {}, sessionId);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: opts.width, height: opts.height, deviceScaleFactor: opts.dpr, mobile: false,
    }, sessionId);

    const evaluate = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
      const v = r && r.result ? r.result.value : undefined;
      if (typeof v === 'string') {
        try { return JSON.parse(v); } catch { return v; }
      }
      return v === undefined ? null : v;
    };
    const screenshot = async (filePath) => {
      const res = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
      const b64 = res && typeof res.data === 'string' ? res.data : '';
      if (!b64) throw new Error('Page.captureScreenshot 未返回 PNG 数据');
      const bytes = Buffer.from(b64, 'base64');
      if (bytes.length === 0) throw new Error('截图字节为空');
      fs.writeFileSync(filePath, bytes);
      return bytes;
    };

    // --- AIR stage ---
    const airUrl = `${origin}/${gameId}/index.html`;
    stageConsole = [];
    stagePage = [];
    await cdp.send('Page.navigate', { url: airUrl }, sessionId);
    const bootDeadline = now() + opts.bootTimeoutMs;
    let bootState = null;
    while (now() < bootDeadline) {
      let st = null;
      try { st = await evaluate(AIR_BOOT_EXPRESSION); } catch { st = null; }
      if (isObjectLike(st)) {
        bootState = st;
        if (st.ready === true || st.error || st.state === 'error') break;
      }
      await sleep(250);
    }
    await sleep(opts.airSettleMs);
    const airProbe = await evaluate(AIR_PROBE_EXPRESSION);
    if (!isObjectLike(airProbe)) throw new Error('AIR 探针未返回有效数据');
    const airBytes = await screenshot(path.join(gameOutDir, 'air.png'));
    const airConsole = classifyConsoleErrors(stageConsole.slice());
    const airPageErrors = stagePage.slice();
    record.air = {
      adapterReady: airProbe.adapterReady === true,
      adapterError: airProbe.adapterError === null || airProbe.adapterError === undefined ? null : String(airProbe.adapterError).slice(0, 800),
      bootState: isObjectLike(bootState)
        ? {
            ready: bootState.ready === true,
            error: bootState.error === null || bootState.error === undefined ? null : String(bootState.error).slice(0, 500),
            state: typeof bootState.state === 'string' ? bootState.state : null,
          }
        : null,
      dataset: normalizeDataset(airProbe.dataset),
      datasetState: typeof airProbe.datasetState === 'string' ? airProbe.datasetState : null,
      diagnostics: normalizeDiagnostics(airProbe.diagnostics),
      renderedText: normalizeRenderedText(airProbe.renderedText),
      renderedTextTotal: Number.isInteger(airProbe.renderedTextTotal) ? airProbe.renderedTextTotal : null,
      zeroDom: evaluateZeroDom(airProbe.zeroDom),
      ...airConsole,
      pageErrors: airPageErrors,
      screenshot: { path: `${gameId}/air.png`, bytes: airBytes.length, sha256: sha256Hex(airBytes) },
    };

    // --- Original stage (same tab) ---
    const originalUrl = `${origin}/${gameId}/game/${entry}`;
    stageConsole = [];
    stagePage = [];
    await cdp.send('Page.navigate', { url: originalUrl }, sessionId);
    await sleep(opts.origSettleMs);
    const origProbe = await evaluate(ORIGINAL_PROBE_EXPRESSION);
    if (!isObjectLike(origProbe)) throw new Error('原版探针未返回有效数据');
    const origBytes = await screenshot(path.join(gameOutDir, 'original.png'));
    const origConsole = classifyConsoleErrors(stageConsole.slice());
    const origPageErrors = stagePage.slice();
    record.original = {
      entry,
      title: typeof origProbe.title === 'string' ? origProbe.title.slice(0, 200) : null,
      readyState: typeof origProbe.readyState === 'string' ? origProbe.readyState : null,
      visibleElementCount: Number.isInteger(origProbe.visibleElementCount) ? origProbe.visibleElementCount : 0,
      visibleElements: normalizeVisibleElements(origProbe.visibleElements),
      canvasCount: Number.isInteger(origProbe.canvasCount) ? origProbe.canvasCount : 0,
      bodyTextSample: typeof origProbe.bodyTextSample === 'string' ? origProbe.bodyTextSample.replace(/\r\n?/g, '\n').slice(0, 600) : '',
      ...origConsole,
      pageErrors: origPageErrors,
      screenshot: { path: `${gameId}/original.png`, bytes: origBytes.length, sha256: sha256Hex(origBytes) },
    };

    // --- Pixel parity ---
    try {
      const airDecoded = decodePngFn(airBytes);
      const origDecoded = decodePngFn(origBytes);
      const stats = computeDiffStatsFn(airDecoded, origDecoded, { tolerance: TOL24_THRESHOLD });
      const total = stats.totalPixels;
      record.pixel = {
        width: stats.width,
        height: stats.height,
        totalPixels: total,
        meanAbs: stats.meanAbsDiff,
        tol24: total > 0 ? stats.diffPixels / total : 0,
        maxDelta: stats.maxChannelDiff,
        diffPixelsAtTol24: stats.diffPixels,
        tolerance: TOL24_THRESHOLD,
        error: null,
      };
    } catch (err) {
      record.pixel = {
        width: null,
        height: null,
        totalPixels: null,
        meanAbs: null,
        tol24: null,
        maxDelta: null,
        diffPixelsAtTol24: null,
        tolerance: TOL24_THRESHOLD,
        error: err && err.message ? err.message : String(err),
      };
    }
  } catch (err) {
    record.error = err && err.message ? err.message : String(err);
    record.reasons.push(`采集异常: ${record.error}`);
    record.pass = false;
  } finally {
    try { if (cdp && typeof cdp.close === 'function') cdp.close(); } catch { /* ignore */ }
    try { await terminateChromeChild(child, exitPromise, 3000, { exited, spawnError }); } catch { /* ignore */ }
    try { removeDirWithRetry(userDataDir); } catch { /* ignore */ }
  }

  if (!record.error) {
    const verdict = evaluateGameVerdict({
      air: record.air,
      original: record.original,
      pixel: record.pixel,
      maxTol24: opts.maxTol24,
      maxMeanAbs: opts.maxMeanAbs,
    });
    record.pass = verdict.pass;
    record.reasons = verdict.reasons;
  }
  return record;
}

// ---------------------------------------------------------------------------
// Report builders
// ---------------------------------------------------------------------------

export function buildAdapterSmokeReport({ options, games = [], globalReasons = [], slot = null, browserLock = null, chrome = null } = {}) {
  const pass = globalReasons.length === 0 && games.length > 0 && games.every((g) => g && g.pass === true);
  return {
    schema: SCHEMA,
    pass,
    windowValid: false,
    perfClaim: false,
    evidenceLayers: [...EVIDENCE_LAYERS],
    viewport: {
      width: options.width,
      height: options.height,
      dpr: options.dpr,
    },
    settle: {
      bootTimeoutMs: options.bootTimeoutMs,
      airSettleMs: options.airSettleMs,
      origSettleMs: options.origSettleMs,
    },
    pixelGateEnforced: options.pixelGateEnforced === true,
    pixelGate: {
      enforced: options.pixelGateEnforced === true,
      maxTol24: options.maxTol24 ?? null,
      maxMeanAbs: options.maxMeanAbs ?? null,
      tolerance: TOL24_THRESHOLD,
    },
    slot: slot ? { ok: slot.ok === true, reason: slot.reason ? String(slot.reason) : null } : null,
    browserLock: browserLock ? { refused: browserLock.refused === true, reason: browserLock.reason ? String(browserLock.reason) : null } : null,
    chrome: chrome ? { ok: chrome.ok === true, source: chrome.source || null, error: chrome.ok ? null : (chrome.reason || null) } : null,
    reasons: globalReasons.slice(),
    games,
  };
}

function mdCell(value) {
  return String(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export function renderMarkdownReport(report) {
  const lines = [];
  lines.push('# AIR 适配站浏览器冒烟与像素对拍报告');
  lines.push('');
  lines.push(`- 总体结论：${report.pass ? '通过' : '未通过'}`);
  lines.push('- 窗口有效：否（windowValid=false，非性能窗口）');
  lines.push('- 性能声明：否（perfClaim=false）');
  lines.push(`- 证据层：${report.evidenceLayers.join('、')}`);
  lines.push(`- 视口：${report.viewport.width}×${report.viewport.height}，dpr=${report.viewport.dpr}`);
  lines.push(`- 像素阈值门：${report.pixelGate.enforced
    ? `已启用（maxTol24=${report.pixelGate.maxTol24 ?? '未设置'}，maxMeanAbs=${report.pixelGate.maxMeanAbs ?? '未设置'}，tol 容差=${report.pixelGate.tolerance}）`
    : '未启用（仅记录像素统计，不据此判失败）'}`);
  if (report.chrome && report.chrome.ok === false) {
    lines.push(`- Chrome 状态：不可用（${report.chrome.error || '未知原因'}）`);
  }
  if (report.browserLock && report.browserLock.refused === true) {
    lines.push(`- 浏览器锁：已拒绝启动（${report.browserLock.reason || '未知原因'}）`);
  }
  if (report.slot && report.slot.ok === false) {
    lines.push(`- 浏览器槽位：申请被拒绝（${report.slot.reason || '未知原因'}）`);
  }
  if (Array.isArray(report.reasons) && report.reasons.length > 0) {
    lines.push(`- 全局失败原因：${report.reasons.join('；')}`);
  }
  lines.push('');
  lines.push('| 游戏 | AIR 就绪 | 帧数 | drawCalls | 文本数 | zeroDom | 非favicon控制台错误 | AIR 页面错误 | 原版页面错误 | 原版可见元素 | tol24 | meanAbs | 通过 | 原因 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const g of report.games) {
    const air = isObjectLike(g.air) ? g.air : null;
    const orig = isObjectLike(g.original) ? g.original : null;
    const pixel = isObjectLike(g.pixel) ? g.pixel : null;
    const airReady = air ? (air.adapterReady === true ? '是' : '否') : '未采集';
    const frameCount = air && air.diagnostics ? String(air.diagnostics.frameCount ?? '-') : '-';
    const drawCalls = air && air.diagnostics && air.diagnostics.drawCalls !== null && air.diagnostics.drawCalls !== undefined
      ? String(air.diagnostics.drawCalls) : '-';
    const textCount = air
      ? String(Number.isInteger(air.renderedTextTotal) ? air.renderedTextTotal : (Array.isArray(air.renderedText) ? air.renderedText.length : 0))
      : '-';
    const zeroDom = air && air.zeroDom ? (air.zeroDom.pass ? '通过' : '未通过') : '-';
    const nonFavicon = air ? String(air.nonFaviconConsoleErrorCount ?? 0) : '-';
    const airPageErr = air && Array.isArray(air.pageErrors) ? String(air.pageErrors.length) : '-';
    const origPageErr = orig && Array.isArray(orig.pageErrors) ? String(orig.pageErrors.length) : '-';
    const origVisible = orig ? String(orig.visibleElementCount ?? 0) : '-';
    const tol24 = pixel && typeof pixel.tol24 === 'number' ? pixel.tol24.toFixed(6) : '-';
    const meanAbs = pixel && typeof pixel.meanAbs === 'number' ? pixel.meanAbs.toFixed(4) : '-';
    const reasons = Array.isArray(g.reasons) && g.reasons.length > 0 ? g.reasons.join('；') : '无';
    lines.push(`| ${[
      mdCell(g.id),
      airReady,
      frameCount,
      drawCalls,
      textCount,
      zeroDom,
      nonFavicon,
      airPageErr,
      origPageErr,
      origVisible,
      tol24,
      meanAbs,
      g.pass ? '通过' : '未通过',
      mdCell(reasons),
    ].join(' | ')} |`);
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export async function runAdapterSmoke(options = {}, deps = {}) {
  const opts = normalizeRunOptions(options, deps);
  const io = deps.fs || fs;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : ((ms) => new Promise((r) => setTimeout(r, ms)));
  const spawnFn = deps.spawn || cp.spawn;
  const cdpFactory = deps.cdpFactory || createCdpClient;
  const acquireSlotFn = deps.acquireBrowserSlot || acquireBrowserSlot;
  const decodePngFn = deps.decodePng || decodePng;
  const computeDiffStatsFn = deps.computeDiffStats || computeDiffStats;
  const startServerFn = deps.startStaticServer || startAdapterStaticServer;

  const outDir = opts.outDir;
  const reportPath = path.join(outDir, 'adapter-smoke-report.json');
  const markdownPath = path.join(outDir, 'adapter-smoke-report.md');
  const globalReasons = [];
  const gameRecords = [];
  let slot = null;
  let server = null;
  let browserLock = null;

  const explicitChrome = typeof opts.chromePath === 'string' && opts.chromePath.trim() !== '';
  const chromeExists = deps.existsSync || opts.existsSync
    || (explicitChrome ? fs.existsSync : (deps.spawn ? () => true : fs.existsSync));
  const chromeStat = deps.statSync || opts.statSync
    || (explicitChrome ? fs.statSync : (deps.spawn ? () => ({ isFile: () => true }) : fs.statSync));
  const chromeResolution = resolveChromeExecutable(opts, { existsSync: chromeExists, statSync: chromeStat });
  const chromeInfo = { ok: chromeResolution.ok, source: chromeResolution.source, reason: chromeResolution.reason };
  if (!chromeResolution.ok) globalReasons.push(`Chrome 不可用: ${chromeResolution.reason}`);

  if (globalReasons.length === 0) {
    browserLock = resolveBrowserLock({ ...opts, mainRoot: opts.mainRoot || deps.mainRoot }, { fs: io });
    if (browserLock.refused) globalReasons.push(`浏览器锁存在，拒绝启动: ${browserLock.reason}`);
  }

  if (globalReasons.length === 0) {
    try {
      const res = await acquireSlotFn({
        mainRoot: opts.mainRoot || (browserLock && browserLock.mainRoot) || undefined,
        cwd: opts.cwd,
        maxSlots: opts.maxSlots,
        slotWaitMs: 0,
        owner: 'adapter-smoke-m240',
        ignoreBrowserLocks: opts.ignoreBrowserLocks === true,
      });
      slot = res;
      if (!res || res.ok !== true) {
        globalReasons.push(`浏览器槽位被拒绝: ${res && res.reason ? res.reason : '未知原因'}`);
      }
    } catch (err) {
      globalReasons.push(`浏览器槽位申请异常: ${err && err.message ? err.message : String(err)}`);
    }
  }

  try {
    if (globalReasons.length === 0) {
      try {
        server = await startServerFn({ rootDir: opts.adapterRoot, host: '127.0.0.1', port: 0 });
      } catch (err) {
        globalReasons.push(`静态服务启动失败: ${err && err.message ? err.message : String(err)}`);
      }
    }
    if (globalReasons.length === 0) {
      for (const gameId of opts.games) {
        let entry = 'index.html';
        try {
          entry = resolveOriginalEntry({ adapterRoot: opts.adapterRoot, gameId, entryOverrides: opts.entryOverrides, io });
        } catch (err) {
          gameRecords.push(makePlaceholderGame(gameId, entry, `入口解析失败: ${err && err.message ? err.message : String(err)}`));
          continue;
        }
        const record = await captureOneGame({
          gameId,
          entry,
          origin: server.origin,
          chromePath: chromeResolution.path,
          outDir,
          opts,
          spawnFn,
          cdpFactory,
          decodePngFn,
          computeDiffStatsFn,
          now,
          sleep,
        });
        gameRecords.push(record);
      }
    }
  } finally {
    if (server && typeof server.close === 'function') {
      try { await server.close(); } catch { /* ignore */ }
    }
    if (slot && typeof slot.release === 'function') {
      try { await slot.release(); } catch { /* ignore */ }
    }
  }

  if (gameRecords.length === 0) {
    const reason = globalReasons[0] || '未运行';
    for (const gameId of opts.games) {
      let entry = 'index.html';
      try {
        entry = resolveOriginalEntry({ adapterRoot: opts.adapterRoot, gameId, entryOverrides: opts.entryOverrides, io });
      } catch {
        entry = 'index.html';
      }
      gameRecords.push(makePlaceholderGame(gameId, entry, reason));
    }
  }

  const report = buildAdapterSmokeReport({
    options: opts,
    games: gameRecords,
    globalReasons,
    slot,
    browserLock,
    chrome: chromeInfo,
  });
  const reportJson = `${stableStringify(report)}\n`;
  const markdown = renderMarkdownReport(report);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(reportPath, reportJson, 'utf8');
  fs.writeFileSync(markdownPath, markdown, 'utf8');
  return {
    report,
    exitCode: report.pass ? 0 : 1,
    reportPath,
    markdownPath,
    reportJson,
    markdown,
    outDir,
  };
}

// ---------------------------------------------------------------------------
// CLI entry
// ---------------------------------------------------------------------------

if (process.argv[1] && path.resolve(process.argv[1]) === MODULE_PATH) {
  (async () => {
    let options;
    try {
      options = parseAdapterSmokeArgs(process.argv.slice(2));
    } catch (err) {
      console.error(err && err.message ? err.message : String(err));
      console.error(formatUsage());
      process.exit(2);
      return;
    }
    if (options.help) {
      console.log(formatUsage());
      process.exit(0);
      return;
    }
    try {
      const result = await runAdapterSmoke(options);
      console.log(stableStringify({
        pass: result.report.pass,
        exitCode: result.exitCode,
        reportPath: result.reportPath,
        markdownPath: result.markdownPath,
        windowValid: result.report.windowValid,
        perfClaim: result.report.perfClaim,
        pixelGateEnforced: result.report.pixelGate.enforced,
        games: result.report.games.map((g) => ({ id: g.id, pass: g.pass, reasons: g.reasons })),
        reasons: result.report.reasons,
      }));
      process.exit(result.exitCode);
    } catch (err) {
      if (err instanceof UsageConfigError) {
        console.error(err.message);
        console.error(formatUsage());
        process.exit(2);
        return;
      }
      console.error(err && err.stack ? err.stack : String(err));
      process.exit(1);
    }
  })();
}
