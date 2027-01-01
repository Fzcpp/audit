// Audit 浏览器适配版项目构建器（AIR1 终态引擎静态宿主）：
// 为指定游戏生成可直接静态托管的 <out-root>/<id>/ 项目：
//   - index.html：AIR1 浏览器宿主页（唯一可见节点由引擎创建 #air-canvas，不注入旧 DOM 覆盖层）
//   - game/**：原游戏 site/ 整目录逐字节副本（排除 *.map 与旧 __audit）
//   - rules.apr1：离线预烘焙 APR1 规则表（bakeGameSiteRulesSync，默认且唯一规则来源）
//   - keyframes.json：@keyframes 旁路 sidecar（与规则表同源，防止切换预烘焙后静默丢动画）
//   - font.faf1：FontAsset（显式 --font/options.fontPath 提供宿主 TTF 时烘焙），是浏览器
//     适配运行时唯一的字体度量真源；可选 --font-fallback/options.fontFallbackPaths 提供
//     有序回退字体栈：每个字体只按它真实覆盖的站点字形子集烘焙（font-fallback-<n>.faf1），
//     所有字体的覆盖并集必须 100% 覆盖站点所需字形，否则 fail-closed；未提供 --font 的
//     产物运行时会 fail-closed（ADAPTER_FONT_ASSET_REQUIRED），不再回退 Canvas measureText 度量
//   - scene.json：确定性元数据（schema=audit-air1-project/2，无时间戳/绝对路径；含 prebake 清单）
// 共享引擎资产写入 <out-root>/__engine/（每次构建幂等重生成/覆盖，不删其它游戏目录）。
// wasm 资产只有统一持久核心 ABI v5 `crates/audit-core/dist/audit_core.wasm` 及其
// `.wasm.br` 孪生，运行期以 unifiedCore 驱动 layout/font/render 能力；独立 layout /
// font-shaper 内核 dist 复制路径已退役（`--legacy-wasm`／`options.legacyWasm` 一律 fail-closed）。
//
// 用法（与总站 scripts/build-site.mjs 既有调用完全兼容）：
//   node <auditDir>/tools/browser-adapter/build-game-adapter.mjs \
//     --game <id> --games-root <abs gamesRoot> --engine-root <abs auditDir> \
//     --out-root <abs site/audit> [--entry <entry>] [--font <ttf>] [--font-fallback <ttf> ...] [--font-fallback-family <family> ...] [--font-family <family>]
//   node ... --games <id1,id2> ...
//
// stdout 成功时每款打印一行单行 JSON：{"game":"<id>","ok":true,"out":"<路径>"}
// 失败非零退出，stderr 输出中文原因。产物不含构建时间，逐字节可复现。

import crypto from 'node:crypto';
import { brotliCompressSync, constants as ZLIB_CONSTANTS } from 'node:zlib';
import { bundleEngine } from '../wx-build/engine-bundle.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { bakeGameSiteRulesSync, withOfflineValueCore } from '../air-compiler/bake-rules.mjs';
import { unionCharsets, extractCharsetFromSite } from '../air-font-bake/charset.mjs';
import {
  DEFAULT_FAF1_KERN_SCOPE,
  DEFAULT_FAF1_KERN_TOP_N,
  DEFAULT_WASM_PATH,
  bakeFontAssetSync,
} from '../font-asset-bake/bake-font-asset.mjs';
import { codePointInIntervals, decodeFontAsset } from '../font-asset-bake/font-asset-format.mjs';
import { createFontShaper } from '../../src/air-font/font-shaper.mjs';
import {
  resolveModuleSpecifier,
  transformModuleSource,
} from '../../src/air-webhost/modules.mjs';
import { resolveUrl as resolveWebHostUrl } from '../../src/air-webhost/url.mjs';

const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ENGINE_ROOT = path.resolve(TOOL_DIR, '..', '..');

export const SCENE_SCHEMA = 'audit-air1-project/2';
export const SCENE_MODE = 'air1-webgl2';
export const ENGINE_DIR_NAME = '__engine';
export const ENGINE_BASE = '../__engine/';
export const GAME_BASE = './game/';
export const ADAPTER_RUNTIME_REL = 'tools/browser-adapter/runtime/air-adapter.mjs';
const ADAPTER_BUNDLE_FILENAME = 'air-adapter.bundle.mjs';
const ADAPTER_BUNDLE_REL = ADAPTER_BUNDLE_FILENAME;
const ADAPTER_BUNDLE_MEMO = new Map();

function adapterModuleGraphHash(entryAbs, engineDirAbs) {
  const hash = crypto.createHash('sha256');
  const rootPrefix = path.resolve(engineDirAbs) + path.sep;
  const specRes = [/from\s*['"]([^'"]{1,300})['"]/g, /import\s*\(\s*['"]([^'"]{1,300})['"]\s*\)/g, /import\s*['"]([^'"]{1,300})['"]/g];
  const seen = new Set();
  const queue = [entryAbs];
  seen.add(entryAbs);
  let head = 0;
  let count = 0;
  while (head < queue.length && count < 2000) {
    const curFile = queue[head++];
    count += 1;
    const buf = fs.readFileSync(curFile);
    hash.update(path.relative(path.resolve(engineDirAbs), curFile).split(path.sep).join('/'));
    hash.update('\0');
    hash.update(buf);
    hash.update('\0');
    const text = buf.toString('utf8');
    for (const specRe of specRes) {
      specRe.lastIndex = 0;
      let m;
      while ((m = specRe.exec(text)) !== null) {
        const spec = m[1];
        if (typeof spec !== 'string' || (!spec.startsWith('./') && !spec.startsWith('../'))) continue;
        const clean = spec.split('#')[0].split('?')[0];
        const resolved = path.resolve(path.dirname(curFile), clean);
        if (!resolved.startsWith(rootPrefix)) continue;
        if (!/\.(?:mjs|js)$/i.test(resolved)) continue;
        if (seen.has(resolved) || !fs.existsSync(resolved)) continue;
        seen.add(resolved);
        queue.push(resolved);
      }
    }
  }
  return hash.digest('hex');
}

function compressBundleBrotli(code) {
  return brotliCompressSync(Buffer.from(code, 'utf8'), {
    params: { [ZLIB_CONSTANTS.BROTLI_PARAM_QUALITY]: 11 },
  });
}

function buildBrowserAdapterBundleArtifacts(engineDirAbs) {
  const entryAbs = path.resolve(engineDirAbs, ...ADAPTER_RUNTIME_REL.split('/'));
  const memoKey = adapterModuleGraphHash(entryAbs, engineDirAbs);
  const hit = ADAPTER_BUNDLE_MEMO.get(memoKey);
  if (hit !== undefined) return hit;
  const built = bundleEngine({
    entry: entryAbs,
    cwd: path.resolve(engineDirAbs),
    rootDir: path.resolve(engineDirAbs),
    minifyWhitespace: true,
    minifyProfile: 'conservative',
  });
  const code = [
    '// Static single-file bundle of adapter runtime (built at adapter build time).',
    'const __airAdapterNs = (() => {',
    '  const module = { exports: {} };',
    built.code,
    '  return module.exports;',
    '})();',
    'export const bootAirAdapter = __airAdapterNs.bootAirAdapter;',
    '',
  ].join('\n');
  const artifacts = { code, brotli: compressBundleBrotli(code) };
  if (ADAPTER_BUNDLE_MEMO.size >= 8) ADAPTER_BUNDLE_MEMO.delete(ADAPTER_BUNDLE_MEMO.keys().next().value);
  ADAPTER_BUNDLE_MEMO.set(memoKey, artifacts);
  return artifacts;
}
export const ADAPTER_SCHEMA_LITERAL = 'audit-air1-adapter/1';
export const ADAPTER_KIND_LITERAL = 'air1-webgl2';

export const PREBAKE_RULES_FILENAME = 'rules.apr1';
export const PREBAKE_KEYFRAMES_FILENAME = 'keyframes.json';
export const PREBAKE_FONT_ASSET_FILENAME = 'font.faf1';
export const PREBAKE_RULES_FORMAT = 'APR1';
export const PREBAKE_RULES_VERSION = 1;
export const PREBAKE_KEYFRAMES_FORMAT = 'audit-web-keyframes/1';
export const PREBAKE_KEYFRAMES_VERSION = 1;
export const PREBAKE_FONT_ASSET_FORMAT = 'FAF1';
export const PREBAKE_FONT_ASSET_VERSION = 2;

export const CORE_WASM_REL_PATH = 'crates/audit-core/dist/audit_core.wasm';
export const CORE_WASM_BR_REL_PATH = 'crates/audit-core/dist/audit_core.wasm.br';

const ENGINE_RUNTIME_ASSET_FILES = Object.freeze([
  { src: 'src', dest: 'src', kind: 'dir' },
  { src: 'tools/air-sample-runner/browser-boot.mjs', dest: 'tools/air-sample-runner/browser-boot.mjs', kind: 'file' },
  { src: 'tools/air-sample-runner/step-clock.mjs', dest: 'tools/air-sample-runner/step-clock.mjs', kind: 'file' },
  { src: ADAPTER_RUNTIME_REL, dest: ADAPTER_RUNTIME_REL, kind: 'file' },
]);

export const ENGINE_ASSET_FILES = Object.freeze([
  ...ENGINE_RUNTIME_ASSET_FILES,
  { src: CORE_WASM_REL_PATH, dest: CORE_WASM_REL_PATH, kind: 'file' },
  { src: CORE_WASM_BR_REL_PATH, dest: CORE_WASM_BR_REL_PATH, kind: 'file' },
]);

function rejectLegacyWasm(value) {
  if (value === undefined || value === null || value === false) return;
  fail('legacyWasm（独立 layout/font-shaper wasm）路径已退役：统一持久核心 audit_core.wasm 是唯一 wasm 源');
}

function fail(message) {
  throw new Error(message);
}

function codeUnitCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

export function assertValidGameId(id) {
  if (typeof id !== 'string' || !id.trim() || id !== id.trim()
    || id.includes('/') || id.includes('\\') || id === '.' || id === '..'
    || path.isAbsolute(id) || /[\0-\x1f\x7f]/.test(id)) {
    fail(`非法游戏 id：${JSON.stringify(id)}`);
  }
  return id;
}

function isPathInsideDir(dir, candidate) {
  const rel = path.relative(dir, candidate);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function joinInsideDir(dir, rel) {
  const absDir = path.resolve(dir);
  const abs = path.resolve(absDir, String(rel));
  return isPathInsideDir(absDir, abs) ? abs : null;
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function escapeJsJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function readJsonIfExists(fileAbs) {
  if (!fs.existsSync(fileAbs)) return null;
  try {
    return JSON.parse(fs.readFileSync(fileAbs, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    fail(`配置文件无法解析：${toPosix(fileAbs)}（${err.message}）`);
    return null;
  }
}

export function resolveGameEntry({ gameId, gamesRoot, entryArg }) {
  const gameDir = path.join(path.resolve(gamesRoot), gameId);
  const lowpoly = readJsonIfExists(path.join(gameDir, 'lowpoly.json')) || {};
  const fromLowpoly = typeof lowpoly.entry === 'string' && lowpoly.entry.trim() ? lowpoly.entry.trim() : null;
  let entry = entryArg || fromLowpoly || 'index.html';
  entry = String(entry).replace(/\\/g, '/').replace(/^\.\//, '');
  if (!entry || entry.startsWith('/') || entry.includes('://') || entry.split('/').includes('..')) {
    fail(`游戏 ${gameId} 的 entry 非法：${JSON.stringify(entryArg || fromLowpoly || entry)}`);
  }
  const title = (typeof lowpoly.title === 'string' && lowpoly.title.trim()) ? lowpoly.title.trim() : gameId;
  return { gameDir, entry, title, lowpoly };
}

function listFilesSorted(dirAbs) {
  const out = [];
  const walk = (d) => {
    const entries = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => codeUnitCompare(a.name, b.name));
    for (const ent of entries) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile()) out.push(p);
    }
  };
  walk(dirAbs);
  return out;
}

function copyFileExact(srcAbs, dstAbs) {
  fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
  fs.copyFileSync(srcAbs, dstAbs);
}

export function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function extractFontRequestedCodePoints({ siteDir, extraChars }) {
  let extracted;
  try {
    extracted = extractCharsetFromSite(siteDir, { excludeControlChars: true });
  } catch (err) {
    fail(`预烘焙 FontAsset 字符集提取失败：${err && err.message ? err.message : String(err)}`);
  }
  let codePoints = extracted.codePoints.slice();
  if (extraChars !== undefined && extraChars !== null) {
    try {
      codePoints = unionCharsets([codePoints, extraChars], { excludeControlChars: true }).codePoints;
    } catch (err) {
      fail(`options.fontAssetExtraChars 非法：${err && err.message ? err.message : String(err)}`);
    }
  }
  if (codePoints.length === 0) fail('预烘焙 FontAsset 字符集为空（站点无文本且无 ASCII 可打印字符）');
  return codePoints;
}

function bakeFontOnce({ fontPath, codePoints, kernScope, kernTopN, coverageIntervals = undefined }) {
  const options = {
    fontPath,
    codePoints,
    kernScope: kernScope !== undefined && kernScope !== null ? kernScope : DEFAULT_FAF1_KERN_SCOPE,
    kernTopN: kernTopN !== undefined && kernTopN !== null ? kernTopN : DEFAULT_FAF1_KERN_TOP_N,
  };
  if (coverageIntervals !== undefined) options.coverageIntervals = coverageIntervals;
  let baked;
  try {
    baked = bakeFontAssetSync(options);
  } catch (err) {
    fail(`预烘焙 FontAsset 失败（${toPosix(fontPath)}）：${err && err.message ? err.message : String(err)}`);
  }
  let decoded;
  try {
    decoded = decodeFontAsset(baked.bytes);
  } catch (err) {
    fail(`预烘焙 FontAsset 产物不是有效 FAF1：${err && err.message ? err.message : String(err)}`);
  }
  return { baked, decoded };
}

let cachedCoverageShaper = null;

function getCoverageShaper() {
  if (cachedCoverageShaper === null) {
    let wasmBytes;
    try {
      wasmBytes = new Uint8Array(fs.readFileSync(DEFAULT_WASM_PATH));
    } catch (err) {
      fail(`字体覆盖探针无法读取统一核心 audit_core.wasm（${toPosix(DEFAULT_WASM_PATH)}）：${err && err.message ? err.message : String(err)}`);
    }
    try {
      cachedCoverageShaper = createFontShaper({ wasmBytes });
    } catch (err) {
      fail(`字体覆盖探针无法实例化 font shaper：${err && err.message ? err.message : String(err)}`);
    }
  }
  return cachedCoverageShaper;
}

/**
 * 以统一核心 fs_glyph_bbox 的真实 cmap 映射判定字体覆盖：status 0（有轮廓）/3（无轮廓
 * 但已映射）为覆盖，status 2（no glyph mapped）为缺字形。bake-font-asset 的 advance
 * 碰撞探针会把映射到 PUA 探测码点同宽字形的真实符号误判为缺字形，这里用权威映射信号
 * 判定，保证 FAF1 coverageIntervals 只声明该字体真正拥有的字形。
 */
function probeFontMappedCodePoints(fontPath, codePoints) {
  const shaper = getCoverageShaper();
  let face;
  try {
    const bytes = new Uint8Array(fs.readFileSync(path.resolve(String(fontPath))));
    face = shaper.openFace(bytes, { faceIndex: 0, fontSizePx: 16 });
  } catch (err) {
    fail(`字体覆盖探针无法解析字体（${toPosix(fontPath)}）：${err && err.message ? err.message : String(err)}`);
  }
  if (!face || typeof face !== 'object') fail(`字体覆盖探针未返回有效 face（${toPosix(fontPath)}）`);
  const exportsObj = shaper.exports;
  if (!exportsObj || typeof exportsObj.fs_glyph_bbox !== 'function') {
    fail('字体覆盖探针缺少 fs_glyph_bbox 导出（统一核心 ABI v5 契约不满足）');
  }
  const mapped = [];
  for (let i = 0; i < codePoints.length; i += 1) {
    const cp = codePoints[i];
    let status;
    try {
      status = exportsObj.fs_glyph_bbox(cp >>> 0) | 0;
    } catch (err) {
      fail(`字体覆盖探针 fs_glyph_bbox 调用失败（${toPosix(fontPath)}，U+${cp.toString(16).toUpperCase()}）：${err && err.message ? err.message : String(err)}`);
    }
    if (status === 2) continue;
    if (status !== 0 && status !== 3) {
      fail(`字体覆盖探针 fs_glyph_bbox 返回异常状态 ${status}（${toPosix(fontPath)}，U+${cp.toString(16).toUpperCase()}）`);
    }
    mapped.push(cp);
  }
  return mapped;
}

function intervalsFromCodePoints(codePoints) {
  const intervals = [];
  for (let i = 0; i < codePoints.length; i += 1) {
    const cp = codePoints[i];
    const last = intervals[intervals.length - 1];
    if (last && cp === last.end + 1) last.end = cp;
    else intervals.push({ start: cp, end: cp });
  }
  return intervals;
}

/**
 * 按字体真实覆盖的站点字形子集烘焙：先用统一核心 fs_glyph_bbox 权威判定映射子集；
 * 该字体 100% 映射请求字符集时按原样（无显式 coverageIntervals）烘焙并校验覆盖区间
 * （覆盖 100% 即直接返回）；否则只在 mapped 子集上烘焙并写入显式 coverageIntervals，
 * 使 FAF1 的 codePoints/advances/coverage 三者一致，不含缺失字形的假 .notdef 度量，
 * 也防止 advance 探针碰撞造成的假覆盖。
 */
function bakeFontCoveredSubset({ fontPath, requestedCodePoints, kernScope, kernTopN }) {
  const mapped = probeFontMappedCodePoints(fontPath, requestedCodePoints);
  if (mapped.length === 0) {
    return { baked: null, decoded: null, coveredCodePoints: [] };
  }
  if (mapped.length === requestedCodePoints.length) {
    const full = bakeFontOnce({ fontPath, codePoints: requestedCodePoints, kernScope, kernTopN });
    const bakerCovered = requestedCodePoints.filter(
      (cp) => codePointInIntervals(full.decoded.coverageIntervals, cp),
    );
    if (bakerCovered.length === requestedCodePoints.length) {
      return { baked: full.baked, decoded: full.decoded, coveredCodePoints: requestedCodePoints };
    }
  }
  const coverageIntervals = intervalsFromCodePoints(mapped);
  const final = bakeFontOnce({
    fontPath,
    codePoints: mapped,
    kernScope,
    kernTopN,
    coverageIntervals,
  });
  const dishonest = final.decoded.codePoints.filter(
    (cp) => !codePointInIntervals(final.decoded.coverageIntervals, cp),
  );
  if (dishonest.length > 0) {
    fail(`字体 ${toPosix(path.basename(fontPath))} 的 FontAsset 覆盖子集不自洽：${formatCodePointSample(dishonest)}（FontAsset 烘焙 fail-closed）`);
  }
  return { baked: final.baked, decoded: final.decoded, coveredCodePoints: mapped };
}

function formatCodePointSample(codePoints) {
  const sample = codePoints.slice(0, 8).map((cp) => `U+${cp.toString(16).toUpperCase()}`).join(',');
  return `${sample}${codePoints.length > 8 ? ',...' : ''}`;
}

function normalizeFontAssetFamily(fontAssetFamily) {
  return typeof fontAssetFamily === 'string' && fontAssetFamily.trim() !== ''
    ? fontAssetFamily.trim()
    : null;
}

const MONOSPACE_FONT_HINT_RE = /(?:^|[^a-z])(?:mono|consolas|cascadia|courier|menlo|monaco)(?:[^a-z]|$)|consol|cascadia|courier|sfmono/i;

export const DEFAULT_MONO_FALLBACK_CANDIDATES = Object.freeze([
  Object.freeze({ platform: 'win32', path: 'C:/Windows/Fonts/CascadiaCode.ttf', family: 'Cascadia Code' }),
  Object.freeze({ platform: 'win32', path: 'C:/Windows/Fonts/consola.ttf', family: 'Consolas' }),
  Object.freeze({ platform: 'linux', path: '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf', family: 'DejaVu Sans Mono' }),
  Object.freeze({ platform: 'linux', path: '/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf', family: 'Liberation Mono' }),
]);

const SITE_MONOSPACE_USAGE_RE = /font-family\s*:[^;}]*?(?:monospace|ui-monospace|cascadia|consolas|courier|menlo|monaco)|--[a-z0-9-]*mono[a-z0-9-]*\s*:|\b(?:ui-)?monospace\b|\b(?:cascadia\s+code|consolas|dejavu\s+sans\s+mono|liberation\s+mono|courier\s+new|sfmono-regular|menlo|monaco)\b/i;
const SITE_MONOSPACE_SCAN_EXTENSIONS = Object.freeze(['.html', '.htm', '.css', '.js', '.mjs']);
const SITE_MONOSPACE_SCAN_MAX_BYTES = 2 * 1024 * 1024;

function siteUsesMonospaceFontFamily(siteDir) {
  if (typeof siteDir !== 'string' || siteDir.trim() === '' || !fs.existsSync(siteDir)) return false;
  let files;
  try {
    files = listFilesSorted(path.resolve(siteDir));
  } catch (_err) {
    return false;
  }
  for (const fileAbs of files) {
    if (!SITE_MONOSPACE_SCAN_EXTENSIONS.includes(path.extname(fileAbs).toLowerCase())) continue;
    let stat;
    try {
      stat = fs.statSync(fileAbs);
    } catch (_err) {
      continue;
    }
    if (!stat.isFile() || stat.size > SITE_MONOSPACE_SCAN_MAX_BYTES) continue;
    let text;
    try {
      text = fs.readFileSync(fileAbs, 'utf8');
    } catch (_err) {
      continue;
    }
    if (SITE_MONOSPACE_USAGE_RE.test(text)) return true;
  }
  return false;
}

// 默认等宽补充字体发现：只在站点确实使用等宽 font-family、调用方未显式提供等宽回退、
// 且未传 --no-mono-fallback 时，按平台候选序找第一个存在的系统等宽 TTF（可用
// AIR_MONO_FONT_PATH / AIR_MONO_FONT_FAMILY 覆盖），把 family 元数据写进回退条目。
export function discoverDefaultMonospaceFont({
  platform = process.platform,
  env = process.env,
  existsSync = fs.existsSync,
} = {}) {
  const envPath = env && typeof env.AIR_MONO_FONT_PATH === 'string' ? env.AIR_MONO_FONT_PATH.trim() : '';
  if (envPath !== '') {
    if (!existsSync(envPath)) return null;
    const envFamily = env && typeof env.AIR_MONO_FONT_FAMILY === 'string' ? env.AIR_MONO_FONT_FAMILY.trim() : '';
    return {
      path: envPath,
      family: envFamily || readFontFamilyNameFromFile(envPath) || 'Monospace',
      source: 'env',
    };
  }
  for (const candidate of DEFAULT_MONO_FALLBACK_CANDIDATES) {
    if (candidate.platform !== platform) continue;
    if (existsSync(candidate.path)) {
      return { path: candidate.path, family: candidate.family, source: candidate.platform };
    }
  }
  return null;
}

function hasExplicitMonospaceFallback(fallbackPaths, fallbackFamilies) {
  for (let i = 0; i < fallbackPaths.length; i += 1) {
    const family = fallbackFamilies[i];
    if (typeof family === 'string' && MONOSPACE_FONT_HINT_RE.test(family)) return true;
    if (MONOSPACE_FONT_HINT_RE.test(path.basename(fallbackPaths[i]))) return true;
  }
  return false;
}

export function resolveDefaultMonospaceFallback({
  siteDir,
  primaryFontPath = null,
  fontFallbackPaths = [],
  fontFallbackFamilies = [],
  noMonoFallback = false,
  platform = process.platform,
  env = process.env,
  existsSync = fs.existsSync,
} = {}) {
  if (noMonoFallback === true) return null;
  if (primaryFontPath && MONOSPACE_FONT_HINT_RE.test(path.basename(String(primaryFontPath)))) return null;
  if (hasExplicitMonospaceFallback(fontFallbackPaths, fontFallbackFamilies)) return null;
  if (!siteUsesMonospaceFontFamily(siteDir)) return null;
  const discovered = discoverDefaultMonospaceFont({ platform, env, existsSync });
  if (!discovered) return null;
  const resolved = path.resolve(discovered.path);
  if (fontFallbackPaths.some((p) => path.resolve(String(p)) === resolved)) return null;
  return { path: discovered.path, family: discovered.family };
}


export const DEFAULT_FONT_WEIGHT = 400;

export function normalizeFontWeight(value, label = 'fontWeight') {
  if (value === undefined || value === null) return DEFAULT_FONT_WEIGHT;
  let weight = value;
  if (typeof weight === 'string') {
    const trimmed = weight.trim();
    if (!/^\d+$/.test(trimmed)) fail(`${label} 必须是 1..1000 的整数（收到 ${JSON.stringify(value)}）`);
    weight = Number(trimmed);
  }
  if (typeof weight !== 'number' || !Number.isInteger(weight) || weight < 1 || weight > 1000) {
    fail(`${label} 必须是 1..1000 的整数（收到 ${JSON.stringify(value)}）`);
  }
  return weight;
}

function normalizeFontFallbackWeights(value, count) {
  if (value === undefined || value === null) return new Array(count).fill(DEFAULT_FONT_WEIGHT);
  if (!Array.isArray(value)) fail('options.fontFallbackWeights 必须是整数数组（1..1000，与 fontFallbackPaths 按顺序配对）');
  if (value.length > count) {
    fail(`options.fontFallbackWeights 长度（${value.length}）不能超过回退字体数（${count}）`);
  }
  const out = new Array(count).fill(DEFAULT_FONT_WEIGHT);
  for (let i = 0; i < value.length; i += 1) {
    const raw = value[i];
    if (raw === undefined || raw === null) continue;
    out[i] = normalizeFontWeight(raw, `options.fontFallbackWeights[${i}]`);
  }
  return out;
}

function normalizeFontFallbackFamilies(value, count) {
  if (value === undefined || value === null) return new Array(count).fill(null);
  if (!Array.isArray(value)) fail('options.fontFallbackFamilies 必须是字符串数组（与 fontFallbackPaths 按顺序配对）');
  if (value.length > count) {
    fail(`options.fontFallbackFamilies 长度（${value.length}）不能超过回退字体数（${count}）`);
  }
  const out = new Array(count).fill(null);
  for (let i = 0; i < value.length; i += 1) {
    const raw = value[i];
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== 'string') fail(`options.fontFallbackFamilies[${i}] 必须是字符串或 null`);
    const trimmed = raw.trim();
    if (trimmed !== '') out[i] = trimmed;
  }
  return out;
}

function decodeUtf16BeString(bytes, offset, length) {
  let out = '';
  for (let i = 0; i + 1 < length; i += 2) {
    const code = (bytes[offset + i] << 8) | bytes[offset + i + 1];
    if (code === 0) continue;
    out += String.fromCharCode(code);
  }
  return out;
}

// 从字体文件 name 表提取 family（nameID 1 / 16，优先 Windows en-US）；TTC 取首个 face。
// 解析失败或无 name 表时返回 null（不强求，不 fail-closed）。
function readFontFamilyNameFromFile(fontPath) {
  let bytes;
  try {
    bytes = fs.readFileSync(fontPath);
  } catch (_readError) {
    return null;
  }
  try {
    if (bytes.length < 12) return null;
    let base = 0;
    if (bytes.toString('latin1', 0, 4) === 'ttcf') {
      if (bytes.length < 16) return null;
      base = bytes.readUInt32BE(12);
    }
    if (base + 12 > bytes.length) return null;
    const sfnt = bytes.readUInt32BE(base);
    if (sfnt !== 0x00010000 && sfnt !== 0x4f54544f && sfnt !== 0x74727565) return null;
    const numTables = bytes.readUInt16BE(base + 4);
    let nameOffset = -1;
    for (let i = 0; i < numTables; i += 1) {
      const rec = base + 12 + i * 16;
      if (rec + 16 > bytes.length) break;
      if (bytes.toString('latin1', rec, rec + 4) === 'name') {
        nameOffset = bytes.readUInt32BE(rec + 8);
        break;
      }
    }
    if (nameOffset < 0 || nameOffset + 6 > bytes.length) return null;
    const count = bytes.readUInt16BE(nameOffset + 2);
    const stringOffset = nameOffset + bytes.readUInt16BE(nameOffset + 4);
    let best = null;
    for (let i = 0; i < count; i += 1) {
      const rec = nameOffset + 6 + i * 12;
      if (rec + 12 > bytes.length) break;
      const platformId = bytes.readUInt16BE(rec);
      const encodingId = bytes.readUInt16BE(rec + 2);
      const languageId = bytes.readUInt16BE(rec + 4);
      const nameId = bytes.readUInt16BE(rec + 6);
      if (nameId !== 1 && nameId !== 16) continue;
      const len = bytes.readUInt16BE(rec + 8);
      const off = stringOffset + bytes.readUInt16BE(rec + 10);
      if (off + len > bytes.length || len === 0) continue;
      let value = null;
      if (platformId === 3 || platformId === 0) value = decodeUtf16BeString(bytes, off, len);
      else if (platformId === 1 && encodingId === 0) value = bytes.toString('latin1', off, off + len);
      if (!value) continue;
      const cleaned = value.replace(/[\u0000-\u001f]/g, '').trim();
      if (!cleaned) continue;
      const priority = (platformId === 3 ? 0 : 2) + (languageId === 0x409 ? 0 : 1) + (nameId === 1 ? 0 : 2);
      if (!best || priority < best.priority) best = { priority, value: cleaned };
    }
    return best ? best.value : null;
  } catch (_parseError) {
    return null;
  }
}

/**
 * 从 TTF/TTC 的 name 表解析 family 名：TTC 取首个 face；nameID 16（排版 family）
 * 优先于 nameID 1；同一 nameID 下 Windows(platform 3, UTF-16BE) 优先于
 * Mac(platform 1, latin1) 与 Unicode(platform 0)；Windows 记录优先 en-US(0x409)。
 * 读盘失败、缺少 name 表、越界或空名一律返回 null，永不抛错阻断构建。
 */
export function deriveTtfFamilyName(fontPath) {
  if (typeof fontPath !== 'string' || fontPath.trim() === '') return null;
  let bytes;
  try {
    bytes = fs.readFileSync(fontPath.trim());
  } catch (_readError) {
    return null;
  }
  try {
    if (bytes.length < 12) return null;
    let base = 0;
    if (bytes.toString('latin1', 0, 4) === 'ttcf') {
      if (bytes.length < 16) return null;
      base = bytes.readUInt32BE(12);
    }
    if (base + 12 > bytes.length) return null;
    const sfntVersion = bytes.readUInt32BE(base);
    if (sfntVersion !== 0x00010000 && sfntVersion !== 0x4f54544f && sfntVersion !== 0x74727565) return null;
    const numTables = bytes.readUInt16BE(base + 4);
    let nameOffset = -1;
    for (let i = 0; i < numTables; i += 1) {
      const rec = base + 12 + i * 16;
      if (rec + 16 > bytes.length) break;
      if (bytes.toString('latin1', rec, rec + 4) === 'name') {
        nameOffset = bytes.readUInt32BE(rec + 8);
        break;
      }
    }
    if (nameOffset < 0 || nameOffset + 6 > bytes.length) return null;
    const count = bytes.readUInt16BE(nameOffset + 2);
    const stringOffset = nameOffset + bytes.readUInt16BE(nameOffset + 4);
    let best = null;
    for (let i = 0; i < count; i += 1) {
      const rec = nameOffset + 6 + i * 12;
      if (rec + 12 > bytes.length) break;
      const platformId = bytes.readUInt16BE(rec);
      const encodingId = bytes.readUInt16BE(rec + 2);
      const languageId = bytes.readUInt16BE(rec + 4);
      const nameId = bytes.readUInt16BE(rec + 6);
      if (nameId !== 16 && nameId !== 1) continue;
      const len = bytes.readUInt16BE(rec + 8);
      const off = stringOffset + bytes.readUInt16BE(rec + 10);
      if (len === 0 || off < 0 || off + len > bytes.length) continue;
      let value = null;
      if (platformId === 3 || platformId === 0) value = decodeUtf16BeString(bytes, off, len);
      else if (platformId === 1 && encodingId === 0) value = bytes.toString('latin1', off, off + len);
      if (value === null) continue;
      const cleaned = value.replace(/[\u0000-\u001f]/g, '').trim();
      if (cleaned === '') continue;
      const platformRank = platformId === 3 ? 0 : platformId === 1 ? 2 : 1;
      const languageRank = platformId === 3 && languageId !== 0x409 ? 1 : 0;
      const priority = (nameId === 16 ? 0 : 4) + platformRank + languageRank;
      if (best === null || priority < best.priority) best = { priority, value: cleaned };
    }
    return best !== null ? best.value : null;
  } catch (_parseError) {
    return null;
  }
}

function buildFontAssetScene({ file, bytes, decoded, codePoints, family, monospace = false, weight = DEFAULT_FONT_WEIGHT }) {
  const scene = {
    file,
    format: PREBAKE_FONT_ASSET_FORMAT,
    formatVersion: PREBAKE_FONT_ASSET_VERSION,
    bytes: bytes.byteLength,
    sha256: sha256Hex(bytes),
    fontHash: decoded.fontHash,
    glyphCount: decoded.glyphCount,
    kernPairCount: Array.isArray(decoded.kernPairs) ? decoded.kernPairs.length : 0,
    codePointCount: codePoints.length,
    family,
  };
  if (monospace === true) scene.monospace = true;
  const normalizedWeight = weight === undefined || weight === null ? DEFAULT_FONT_WEIGHT : normalizeFontWeight(weight, 'fontWeight');
  if (normalizedWeight !== DEFAULT_FONT_WEIGHT) scene.weight = normalizedWeight;
  return scene;
}

function fontFallbackFilename(index) {
  return `font-fallback-${index}.faf1`;
}

function normalizeFontFallbackPaths(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail('options.fontFallbackPaths 必须是字体路径数组');
  const out = [];
  for (let i = 0; i < value.length; i += 1) {
    const raw = value[i];
    if (typeof raw !== 'string' || raw.trim() === '') {
      fail(`options.fontFallbackPaths[${i}] 必须是非空字体路径字符串`);
    }
    out.push(raw.trim());
  }
  return out;
}

export function bakeGameFontAsset({
  siteDir,
  fontPath,
  fontAssetFamily = null,
  fontWeight = DEFAULT_FONT_WEIGHT,
  kernScope = undefined,
  kernTopN = undefined,
  extraChars = undefined,
}) {
  const weight = normalizeFontWeight(fontWeight, 'fontWeight');
  const requestedCodePoints = extractFontRequestedCodePoints({ siteDir, extraChars });
  const entry = bakeFontCoveredSubset({ fontPath, requestedCodePoints, kernScope, kernTopN });
  const coveredIntervals = entry.decoded ? entry.decoded.coverageIntervals : [];
  const missing = requestedCodePoints.filter(
    (cp) => !codePointInIntervals(coveredIntervals, cp),
  );
  if (missing.length > 0 || !entry.baked) {
    const missingList = missing.length > 0 ? missing : requestedCodePoints;
    fail(`字体 ${toPosix(path.basename(fontPath))} 缺少 ${missingList.length} 个站点所需字形的覆盖：${formatCodePointSample(missingList)}（FontAsset 烘焙 fail-closed）`);
  }
  const bytes = Buffer.from(entry.baked.bytes);
  const scene = buildFontAssetScene({
    file: PREBAKE_FONT_ASSET_FILENAME,
    bytes,
    decoded: entry.decoded,
    codePoints: requestedCodePoints,
    family: normalizeFontAssetFamily(fontAssetFamily),
    weight,
  });
  return { bytes, scene, decoded: entry.decoded };
}

export function bakeGameFontAssetStack({
  siteDir,
  fontPath,
  fontFallbackPaths = [],
  fontFallbackFamilies = [],
  fontWeight = DEFAULT_FONT_WEIGHT,
  fontFallbackWeights = [],
  fontAssetFamily = null,
  kernScope = undefined,
  kernTopN = undefined,
  extraChars = undefined,
}) {
  const primaryWeight = normalizeFontWeight(fontWeight, 'fontWeight');
  const requestedCodePoints = extractFontRequestedCodePoints({ siteDir, extraChars });
  const fallbackCount = fontFallbackPaths.length;
  const fallbackFamilyList = normalizeFontFallbackFamilies(fontFallbackFamilies, fallbackCount);
  const fallbackWeightList = normalizeFontFallbackWeights(fontFallbackWeights, fallbackCount);
  const primaryEntry = bakeFontCoveredSubset({ fontPath, requestedCodePoints, kernScope, kernTopN });
  if (primaryEntry.coveredCodePoints.length === 0 && fallbackCount > 0) {
    fail(`主字体 ${toPosix(path.basename(fontPath))} 未覆盖任何站点所需字形（FontAsset 烘焙 fail-closed）`);
  }
  const fallbackEntries = [];
  for (let i = 0; i < fallbackCount; i += 1) {
    const fallbackPath = fontFallbackPaths[i];
    const entry = bakeFontCoveredSubset({ fontPath: fallbackPath, requestedCodePoints, kernScope, kernTopN });
    if (entry.coveredCodePoints.length === 0) {
      fail(`回退字体 ${toPosix(path.basename(fallbackPath))} 未覆盖任何站点所需字形（第 ${i + 1} 个回退字体，FontAsset 烘焙 fail-closed）`);
    }
    fallbackEntries.push({ path: fallbackPath, entry });
  }
  const decodedChain = [primaryEntry.decoded, ...fallbackEntries.map((item) => item.entry.decoded)];
  const uncovered = requestedCodePoints.filter(
    (cp) => !decodedChain.some((decoded) => decoded && codePointInIntervals(decoded.coverageIntervals, cp)),
  );
  if (uncovered.length > 0) {
    if (fallbackCount === 0) {
      fail(`字体 ${toPosix(path.basename(fontPath))} 缺少 ${uncovered.length} 个站点所需字形的覆盖：${formatCodePointSample(uncovered)}（FontAsset 烘焙 fail-closed）`);
    }
    fail(`字体栈（含 ${fallbackCount} 个回退字体）仍缺少 ${uncovered.length} 个站点所需字形的覆盖：${formatCodePointSample(uncovered)}（FontAsset 烘焙 fail-closed）`);
  }
  const primaryBytes = Buffer.from(primaryEntry.baked.bytes);
  const fontAsset = {
    bytes: primaryBytes,
    scene: buildFontAssetScene({
      file: PREBAKE_FONT_ASSET_FILENAME,
      bytes: primaryBytes,
      decoded: primaryEntry.decoded,
      codePoints: primaryEntry.coveredCodePoints,
      family: normalizeFontAssetFamily(fontAssetFamily),
      weight: primaryWeight,
    }),
    decoded: primaryEntry.decoded,
  };
  const fallbackFontAssets = fallbackEntries.map((item, idx) => {
    const file = fontFallbackFilename(idx + 1);
    const bytes = Buffer.from(item.entry.baked.bytes);
    const family = fallbackFamilyList[idx] || readFontFamilyNameFromFile(item.path);
    const monospace = MONOSPACE_FONT_HINT_RE.test(path.basename(item.path))
      || (family !== null && MONOSPACE_FONT_HINT_RE.test(family));
    const scene = buildFontAssetScene({
      file,
      bytes,
      decoded: item.entry.decoded,
      codePoints: item.entry.coveredCodePoints,
      family,
      monospace,
      weight: fallbackWeightList[idx],
    });
    return { bytes, file, scene, decoded: item.entry.decoded };
  });
  return { fontAsset, fallbackFontAssets };
}

export function bakeGamePrebake(options) {
  return withOfflineValueCore(() => bakeGamePrebakeInternal(options));
}

function bakeGamePrebakeInternal({
  siteDir,
  entry,
  fontPath = null,
  fontFallbackPaths = [],
  fontFallbackFamilies = [],
  fontWeight = DEFAULT_FONT_WEIGHT,
  fontFallbackWeights = [],
  fontAssetFamily = null,
  fontAssetKernScope = undefined,
  fontAssetKernTopN = undefined,
  fontAssetExtraChars = undefined,
  noMonoFallback = false,
}) {
  let baked;
  try {
    baked = bakeGameSiteRulesSync({ siteDir, entryHtml: entry });
  } catch (err) {
    fail(`预烘焙规则失败：${err && err.message ? err.message : String(err)}`);
  }
  const rulesBytes = Buffer.from(baked.bytes);
  const keyframesDoc = {
    format: PREBAKE_KEYFRAMES_FORMAT,
    version: PREBAKE_KEYFRAMES_VERSION,
    sourceCssSha256: baked.sourceCssSha256,
    keyframes: baked.keyframes,
  };
  const keyframesBytes = Buffer.from(`${JSON.stringify(keyframesDoc, null, 2)}\n`, 'utf8');
  const prebake = {
    rules: PREBAKE_RULES_FILENAME,
    rulesFormat: PREBAKE_RULES_FORMAT,
    rulesVersion: PREBAKE_RULES_VERSION,
    rulesBytes: rulesBytes.byteLength,
    rulesSha256: sha256Hex(rulesBytes),
    ruleCount: baked.ruleCount,
    diagnosticsCount: baked.diagnostics.length,
    sourceCssSha256: baked.sourceCssSha256,
    keyframes: PREBAKE_KEYFRAMES_FILENAME,
    keyframesFormat: PREBAKE_KEYFRAMES_FORMAT,
    keyframesVersion: PREBAKE_KEYFRAMES_VERSION,
    keyframesBytes: keyframesBytes.byteLength,
    keyframesSha256: sha256Hex(keyframesBytes),
    keyframesCount: baked.keyframes.length,
  };
  let fontAsset = null;
  let fallbackFontAssets = [];
  if (fontPath !== null && fontPath !== undefined && String(fontPath).trim() !== '') {
    const resolvedPrimaryFontPath = path.resolve(String(fontPath).trim());
    let resolvedFallbacks = normalizeFontFallbackPaths(fontFallbackPaths).map(
      (p) => path.resolve(p),
    );
    let resolvedFallbackFamilies = normalizeFontFallbackFamilies(fontFallbackFamilies, resolvedFallbacks.length);
    let resolvedFallbackWeights = normalizeFontFallbackWeights(fontFallbackWeights, resolvedFallbacks.length);
    const primaryWeight = normalizeFontWeight(fontWeight, 'fontWeight');
    const monoFallback = resolveDefaultMonospaceFallback({
      siteDir,
      primaryFontPath: resolvedPrimaryFontPath,
      fontFallbackPaths: resolvedFallbacks,
      fontFallbackFamilies: resolvedFallbackFamilies,
      noMonoFallback,
    });
    if (monoFallback) {
      resolvedFallbacks = [...resolvedFallbacks, path.resolve(monoFallback.path)];
      resolvedFallbackFamilies = [...resolvedFallbackFamilies, monoFallback.family];
      resolvedFallbackWeights = [...resolvedFallbackWeights, DEFAULT_FONT_WEIGHT];
    }
    const stack = bakeGameFontAssetStack({
      siteDir,
      fontPath: resolvedPrimaryFontPath,
      fontFallbackPaths: resolvedFallbacks,
      fontFallbackFamilies: resolvedFallbackFamilies,
      fontWeight: primaryWeight,
      fontFallbackWeights: resolvedFallbackWeights,
      fontAssetFamily,
      kernScope: fontAssetKernScope,
      kernTopN: fontAssetKernTopN,
      extraChars: fontAssetExtraChars,
    });
    fontAsset = stack.fontAsset;
    fallbackFontAssets = stack.fallbackFontAssets;
    prebake.fontAsset = fontAsset.scene;
    if (fallbackFontAssets.length > 0) {
      prebake.fallbackFontAssets = fallbackFontAssets.map((item) => item.scene);
    }
  } else if (normalizeFontFallbackPaths(fontFallbackPaths).length > 0) {
    fail('options.fontFallbackPaths 需要同时提供主字体 fontPath/--font（回退字体栈不能脱离主字体单独烘焙）');
  } else {
    normalizeFontWeight(fontWeight, 'fontWeight');
    normalizeFontFallbackWeights(fontFallbackWeights, 0);
  }
  return {
    rulesBytes,
    keyframesBytes,
    keyframesDoc,
    diagnostics: baked.diagnostics,
    prebake,
    fontAsset,
    fallbackFontAssets,
  };
}

export function buildSceneMetadata({ gameId, title, entry, prebake = null, legacyWasm = undefined }) {
  rejectLegacyWasm(legacyWasm);
  const scene = {
    schema: SCENE_SCHEMA,
    gameId,
    title,
    entry,
    engineBase: ENGINE_BASE,
    gameBase: GAME_BASE,
    mode: SCENE_MODE,
  };
  if (prebake && typeof prebake === 'object') scene.prebake = { ...prebake };
  return scene;
}

const HOST_BODY_BACKGROUND_FALLBACK = '#05080f';
const PURE_BACKGROUND_COLOR_RE = /^(?:#[0-9a-fA-F]{3}|#[0-9a-fA-F]{4}|#[0-9a-fA-F]{6}|#[0-9a-fA-F]{8}|rgba?\(\s*[0-9.%,\s/]+\))$/;

function normalizePureBackgroundColor(rawValue) {
  if (typeof rawValue !== 'string') return null;
  let value = rawValue.replace(/\/\*[\s\S]*?\*\//g, ' ').trim();
  value = value.replace(/\s*!important\s*$/i, '').trim();
  if (value === '') return null;
  if (/gradient\s*\(|url\s*\(|var\s*\(/i.test(value)) return null;
  if (!PURE_BACKGROUND_COLOR_RE.test(value)) return null;
  return value;
}

function isHostBodySelector(selector) {
  const parts = String(selector).split(',').map((part) => part.trim().toLowerCase()).filter((part) => part !== '');
  if (parts.length === 0) return false;
  return parts.every((part) => part === 'html' || part === 'body');
}

/**
 * 从站点 CSS 文本保守提取宿主页 solid body 背景色：只接受选择器恰为 html / body /
 * html, body 组合的规则块内的 background / background-color 声明，取值必须是
 * #rgb / #rgba / #rrggbb / #rrggbbaa 或 rgb()/rgba() 纯色（含 gradient / url / var
 * 的复杂值一律忽略）；多规则与多声明按出现顺序后者优先，无合法纯色时回退 '#05080f'。
 */
export function deriveHostBodyBackgroundColor(cssText) {
  if (typeof cssText !== 'string' || cssText.trim() === '') return HOST_BODY_BACKGROUND_FALLBACK;
  const stripped = cssText.replace(/\/\*[\s\S]*?\*\//g, ' ');
  let resolved = null;
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let match;
  while ((match = ruleRe.exec(stripped)) !== null) {
    if (!isHostBodySelector(match[1])) continue;
    for (const declaration of match[2].split(';')) {
      const colon = declaration.indexOf(':');
      if (colon < 0) continue;
      const property = declaration.slice(0, colon).trim().toLowerCase();
      if (property !== 'background' && property !== 'background-color') continue;
      const color = normalizePureBackgroundColor(declaration.slice(colon + 1));
      if (color !== null) resolved = color;
    }
  }
  return resolved !== null ? resolved : HOST_BODY_BACKGROUND_FALLBACK;
}

const SITE_HOST_BACKGROUND_CSS_EXTENSIONS = Object.freeze(['.css', '.html', '.htm']);
const SITE_HOST_BACKGROUND_SCAN_MAX_BYTES = 4 * 1024 * 1024;

// 保守收集站点背景色来源：先按路径序收集 .css 全文，再按路径序收集 HTML 内联 <style>
// 文本（同一文档内联样式通常位于外链样式之后并覆盖之）。只读盘、不抛错。
function collectSiteHostBackgroundCssText(siteDir) {
  if (typeof siteDir !== 'string' || siteDir.trim() === '' || !fs.existsSync(siteDir)) return '';
  let files;
  try {
    files = listFilesSorted(path.resolve(siteDir));
  } catch (_listError) {
    return '';
  }
  const cssChunks = [];
  const inlineStyleChunks = [];
  for (const fileAbs of files) {
    const ext = path.extname(fileAbs).toLowerCase();
    if (!SITE_HOST_BACKGROUND_CSS_EXTENSIONS.includes(ext)) continue;
    let stat;
    try {
      stat = fs.statSync(fileAbs);
    } catch (_statError) {
      continue;
    }
    if (!stat.isFile() || stat.size > SITE_HOST_BACKGROUND_SCAN_MAX_BYTES) continue;
    let text;
    try {
      text = fs.readFileSync(fileAbs, 'utf8');
    } catch (_readError) {
      continue;
    }
    if (ext === '.css') {
      cssChunks.push(text);
    } else {
      const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
      let styleMatch;
      while ((styleMatch = styleRe.exec(text)) !== null) inlineStyleChunks.push(styleMatch[1]);
    }
  }
  return cssChunks.concat(inlineStyleChunks).join('\n');
}

const BROWSER_BROTLI_SUPPORT_JS = `(function(){if(typeof DecompressionStream!=="function")return false;try{var ds=new DecompressionStream("brotli");try{if(ds&&ds.readable&&typeof ds.readable.cancel==="function")ds.readable.cancel()["catch"](function(){});}catch(e){}return true;}catch(e){return false;}})()`;
const BROWSER_BR_RESPONSE_BODY_JS = `(function(r){if(r.headers&&typeof r.headers.get==="function"){var ce=String(r.headers.get("content-encoding")||"").toLowerCase();if(ce.indexOf("br")!==-1)return r;}return r.body?new Response(r.body.pipeThrough(new DecompressionStream("brotli"))):r;})`;

function renderWasmPrefetchScript() {
  const plainRel = `${ENGINE_BASE}${CORE_WASM_REL_PATH}`;
  const brRel = `${ENGINE_BASE}${CORE_WASM_BR_REL_PATH}`;
  return `(function(){try{if(typeof fetch!=="function"||typeof location==="undefined")return;`
    + `var b=(typeof document!=="undefined"&&document.baseURI)||location.href;`
    + `var u=new URL("${plainRel}",b).href,bu=new URL("${brRel}",b).href;`
    + `var ok=function(buf){if(!buf||typeof buf.byteLength!=="number"||buf.byteLength<8)return null;var v=new Uint8Array(buf,0,4);return v[0]===0&&v[1]===0x61&&v[2]===0x73&&v[3]===0x6d?buf:null;};`
    + `var pf=function(){return fetch(u,{credentials:"same-origin"}).then(function(r){return r&&r.ok?r.arrayBuffer():null;}).then(ok).catch(function(){return null;});};`
    + `var p=${BROWSER_BROTLI_SUPPORT_JS}?fetch(bu,{credentials:"same-origin"}).then(function(r){if(!r||!r.ok)return null;`
    + `return ${BROWSER_BR_RESPONSE_BODY_JS}(r).arrayBuffer().then(function(buf){return ok(buf);});}).then(function(buf){return buf||pf();},function(){return pf();}):pf();`
    + `window.__auditWasmPre={url:u,promise:p,consumed:false};}catch(e){}})();`;
}

function renderModuleLoaderScript(runtimeRel, configJson) {
  const plainBundleRel = `${ENGINE_BASE}${runtimeRel}`;
  const brBundleRel = `${ENGINE_BASE}${runtimeRel}.br`;
  return [
    `var bootModUrlPlain="${plainBundleRel}",bootModUrlBr="${brBundleRel}";`,
    'async function decodeBrotliBundle(u){var r=await fetch(u,{credentials:"same-origin"});if(!r||!r.ok)throw new Error("bundle br http "+(r&&r.status));var res=await ' + BROWSER_BR_RESPONSE_BODY_JS + '(r).text();if(!res||res.length<100)throw new Error("bundle br too small");return res;}',
    'async function loadBrotliModule(u){var res=await decodeBrotliBundle(u);var blobUrl=URL.createObjectURL(new Blob([res],{type:"text/javascript"}));try{return await import(blobUrl);}finally{URL.revokeObjectURL(blobUrl);}}',
    'async function loadAirAdapterModule(){var mod=null;try{if(' + BROWSER_BROTLI_SUPPORT_JS + '){mod=await loadBrotliModule(bootModUrlBr);}}catch(e){mod=null;}if(!mod||typeof mod.bootAirAdapter!=="function"){mod=await import(bootModUrlPlain);}return mod;}',
    `(async function(){try{var mod=await loadAirAdapterModule();await mod.bootAirAdapter(${configJson});}catch(e){var a=window.__auditAdapter;if(!a){a={schema:"${ADAPTER_SCHEMA_LITERAL}",kind:"${ADAPTER_KIND_LITERAL}",ready:false,renderedText:[],error:null};window.__auditAdapter=a;}a.ready=false;a.error={name:(e&&e.name)||"Error",code:(e&&e.code!=null?String(e.code):null),message:String((e&&e.message)||e).slice(0,2000)};}})();`,
  ].join('\n');
}

/**
 * 渲染 AIR1 浏览器宿主页。所有资源 URL 均为相对宿主页路径，不含绝对 `/src`；
 * 真实 DOM 只有宿主脚本；唯一可见画布由引擎 BrowserHost 创建为 `#air-canvas`。
 */
export function renderGameIndexHtml({ title, scene, backgroundColor = HOST_BODY_BACKGROUND_FALLBACK, runtimeRel = ADAPTER_RUNTIME_REL }) {
  const configJson = escapeJsJson(scene);
  const titleHtml = escapeHtml(title || scene.gameId);
  const normalizedBackground = normalizePureBackgroundColor(backgroundColor);
  const hostBodyBackgroundColor = normalizedBackground !== null ? normalizedBackground : HOST_BODY_BACKGROUND_FALLBACK;
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${titleHtml}</title>`,
    '<link rel="icon" href="data:,">',
    `<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:${hostBodyBackgroundColor}}canvas#air-canvas{display:block;width:100vw !important;height:100vh !important}</style>`,
    '</head>',
    '<body>',
    '<script>',
    `window.__auditAdapter = { schema: "${ADAPTER_SCHEMA_LITERAL}", kind: "${ADAPTER_KIND_LITERAL}", ready: false, renderedText: [], error: null };`,
    renderWasmPrefetchScript(),
    "(function(){var d=document.documentElement;d.setAttribute(\"data-air-boot\",\"1\");var s=document.createElement(\"style\");s.setAttribute(\"data-air-boot\",\"1\");s.textContent=\"html[data-air-boot] body::after{content:'Audit 引擎启动中，请稍候…';position:fixed;left:0;top:0;right:0;bottom:0;display:flex;align-items:center;justify-content:center;color:#e8eef8;font:600 18px/1.6 system-ui,sans-serif;letter-spacing:.06em;pointer-events:none;z-index:2147483647}\";document.head.appendChild(s);var tk=0;var tm=setInterval(function(){tk++;var a=window.__auditAdapter;var cv=document.getElementById(\"air-canvas\");var dr=window.__audit;var painted=!!(cv&&dr&&((dr.frameCount|0)>0||(dr.drawnBoxes|0)>0));if(painted||tk>=600||(a&&(a.error!==null&&a.error!==undefined))){clearInterval(tm);d.removeAttribute(\"data-air-boot\");if(s.parentNode)s.parentNode.removeChild(s);}},80);})();",
    '</script>',
    '<script type="module">',
    renderModuleLoaderScript(runtimeRel, configJson),
    '</script>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

export function validateEngineAssets(engineRootAbs, options = {}) {
  rejectLegacyWasm(options && options.legacyWasm);
  const missing = [];
  for (const asset of ENGINE_ASSET_FILES) {
    const srcAbs = path.join(engineRootAbs, ...asset.src.split('/'));
    if (!fs.existsSync(srcAbs)) {
      missing.push(asset.src);
      continue;
    }
    const stat = fs.statSync(srcAbs);
    if (asset.kind === 'dir' && !stat.isDirectory()) missing.push(asset.src);
    if (asset.kind === 'file' && !stat.isFile()) missing.push(asset.src);
  }
  if (missing.length > 0) {
    fail(`Audit 引擎资产缺失：${missing.join('、')}（engine root: ${toPosix(engineRootAbs)}）`);
  }
}

/**
 * 幂等重生成/覆盖 <out-root>/__engine/，不触碰 out-root 下其它游戏目录。
 */
export function copyEngineAssets({ engineRoot, outRoot, legacyWasm = undefined }) {
  const engineRootAbs = path.resolve(engineRoot);
  const outRootAbs = path.resolve(outRoot);
  rejectLegacyWasm(legacyWasm);
  if (!fs.existsSync(engineRootAbs) || !fs.statSync(engineRootAbs).isDirectory()) {
    fail(`引擎根目录不存在：${toPosix(engineRootAbs)}`);
  }
  validateEngineAssets(engineRootAbs);
  const engineOut = path.join(outRootAbs, ENGINE_DIR_NAME);
  const prescriptsDir = path.join(engineOut, PRESCRIPTS_DIR_NAME);
  let preservedPrescriptsTmp = null;
  if (fs.existsSync(prescriptsDir)) {
    preservedPrescriptsTmp = path.join(outRootAbs, `.prescripts-preserve-${process.pid}-${Date.now()}`);
    fs.renameSync(prescriptsDir, preservedPrescriptsTmp);
  }
  let copiedFiles = 0;
  try {
    fs.rmSync(engineOut, { recursive: true, force: true });
    fs.mkdirSync(engineOut, { recursive: true });
    for (const asset of ENGINE_ASSET_FILES) {
      const srcAbs = path.join(engineRootAbs, ...asset.src.split('/'));
      const dstAbs = path.join(engineOut, ...asset.dest.split('/'));
      if (asset.kind === 'dir') {
        for (const fileAbs of listFilesSorted(srcAbs)) {
          const rel = path.relative(srcAbs, fileAbs);
          if (rel.toLowerCase().endsWith('.map')) continue;
          copyFileExact(fileAbs, path.join(dstAbs, rel));
          copiedFiles += 1;
        }
      } else {
        copyFileExact(srcAbs, dstAbs);
        copiedFiles += 1;
      }
    }
  } finally {
    if (preservedPrescriptsTmp && fs.existsSync(preservedPrescriptsTmp)) {
      try {
        fs.mkdirSync(prescriptsDir, { recursive: true });
        for (const name of fs.readdirSync(preservedPrescriptsTmp)) {
          const dest = path.join(prescriptsDir, name);
          if (!fs.existsSync(dest)) fs.renameSync(path.join(preservedPrescriptsTmp, name), dest);
        }
      } finally {
        fs.rmSync(preservedPrescriptsTmp, { recursive: true, force: true });
      }
    }
  }
  return { engineOut, copiedFiles };
}

export function renderSceneText(scene) {
  return `${JSON.stringify(scene, null, 2)}\n`;
}

export function buildGameAdapter({
  gameId,
  gamesRoot,
  engineRoot,
  outRoot,
  entryArg,
  fontPath = null,
  fontFallbackPaths = [],
  fontFallbackFamilies = [],
  fontWeight = DEFAULT_FONT_WEIGHT,
  fontFallbackWeights = [],
  fontAssetFamily = null,
  fontAssetKernScope = undefined,
  fontAssetKernTopN = undefined,
  fontAssetExtraChars = undefined,
  noMonoFallback = false,
  legacyWasm = undefined,
}) {
  return withOfflineValueCore(() => buildGameAdapterInternal({
    gameId,
    gamesRoot,
    engineRoot,
    outRoot,
    entryArg,
    fontPath,
    fontFallbackPaths,
    fontFallbackFamilies,
    fontWeight,
    fontFallbackWeights,
    fontAssetFamily,
    fontAssetKernScope,
    fontAssetKernTopN,
    fontAssetExtraChars,
    noMonoFallback,
    legacyWasm,
  }));
}

function buildGameAdapterInternal({
  gameId,
  gamesRoot,
  engineRoot,
  outRoot,
  entryArg,
  fontPath = null,
  fontFallbackPaths = [],
  fontFallbackFamilies = [],
  fontWeight = DEFAULT_FONT_WEIGHT,
  fontFallbackWeights = [],
  fontAssetFamily = null,
  fontAssetKernScope = undefined,
  fontAssetKernTopN = undefined,
  fontAssetExtraChars = undefined,
  noMonoFallback = false,
  legacyWasm = undefined,
}) {
  assertValidGameId(gameId);
  rejectLegacyWasm(legacyWasm);
  const outRootAbs = path.resolve(outRoot);
  const engineRootAbs = engineRoot ? path.resolve(engineRoot) : DEFAULT_ENGINE_ROOT;
  validateEngineAssets(engineRootAbs);
  const { gameDir, entry, title } = resolveGameEntry({ gameId, gamesRoot, entryArg });
  if (!fs.existsSync(gameDir) || !fs.statSync(gameDir).isDirectory()) {
    fail(`游戏目录不存在：${gameId}（${toPosix(gameDir)}）`);
  }
  const siteDir = path.join(gameDir, 'site');
  if (!fs.existsSync(siteDir) || !fs.statSync(siteDir).isDirectory()) {
    fail(`游戏原站目录不存在：${gameId} 需要 ${toPosix(siteDir)}（先构建该游戏）`);
  }
  const entryAbs = joinInsideDir(siteDir, entry);
  if (!entryAbs || !fs.existsSync(entryAbs) || !fs.statSync(entryAbs).isFile()) {
    fail(`游戏 ${gameId} 的入口文件不存在：${toPosix(path.relative(gameDir, entryAbs || path.join(siteDir, entry)))}（期望 ${toPosix(path.join(siteDir, entry))}）`);
  }
  // 预烘焙 rules/keyframes（及可选 FontAsset）在触碰输出目录前完成；烘焙失败即整次
  // 构建 fail-closed（不留半成品游戏目录）。
  const bakedPrebake = bakeGamePrebake({
    siteDir,
    entry,
    fontPath,
    fontFallbackPaths,
    fontFallbackFamilies,
    fontWeight,
    fontFallbackWeights,
    fontAssetFamily,
    fontAssetKernScope,
    fontAssetKernTopN,
    fontAssetExtraChars,
    noMonoFallback,
  });
  if (!fs.existsSync(outRootAbs)) fs.mkdirSync(outRootAbs, { recursive: true });

  // 1) 共享引擎资产（幂等覆盖；只重建 __engine，不删其它游戏目录）。
  const { copiedFiles: engineFiles } = copyEngineAssets({
    engineRoot: engineRootAbs,
    outRoot: outRootAbs,
  });
  const engineOutAbs = path.join(outRootAbs, ENGINE_DIR_NAME);
  const bundleArtifacts = buildBrowserAdapterBundleArtifacts(engineOutAbs);
  fs.writeFileSync(path.join(engineOutAbs, ADAPTER_BUNDLE_REL), bundleArtifacts.code, 'utf8');
  fs.writeFileSync(path.join(engineOutAbs, `${ADAPTER_BUNDLE_REL}.br`), bundleArtifacts.brotli);

  const gameOut = path.join(outRootAbs, gameId);
  // 2) 整目录重建自己登记的 <id> 子目录，绝不动 out-root 下其它游戏。
  fs.rmSync(gameOut, { recursive: true, force: true });
  fs.mkdirSync(gameOut, { recursive: true });

  // 3) 递归复制原站 site/ 到 game/（排除 *.map 与旧 __audit 覆盖层目录）。
  const gameOutDir = path.join(gameOut, 'game');
  const copied = [];
  for (const abs of listFilesSorted(siteDir)) {
    const rel = path.relative(siteDir, abs);
    if (rel.toLowerCase().endsWith('.map')) continue;
    if (rel === '__audit' || rel.startsWith('__audit' + path.sep)) continue;
    const dst = path.join(gameOutDir, rel);
    copyFileExact(abs, dst);
    copied.push(toPosix(rel));
  }
  copied.sort(codeUnitCompare);

  // 4) 预烘焙产物（与 game/ 副本同级：宿主页相对路径直接读取，不污染原站副本）。
  fs.writeFileSync(path.join(gameOut, PREBAKE_RULES_FILENAME), bakedPrebake.rulesBytes);
  fs.writeFileSync(path.join(gameOut, PREBAKE_KEYFRAMES_FILENAME), bakedPrebake.keyframesBytes);
  if (bakedPrebake.fontAsset) {
    fs.writeFileSync(path.join(gameOut, PREBAKE_FONT_ASSET_FILENAME), bakedPrebake.fontAsset.bytes);
  }
  for (const fallback of bakedPrebake.fallbackFontAssets || []) {
    fs.writeFileSync(path.join(gameOut, fallback.file), fallback.bytes);
  }

  // 5) 确定性 scene 元数据与 AIR1 宿主页。
  const scene = buildSceneMetadata({ gameId, title, entry, prebake: bakedPrebake.prebake });
  fs.writeFileSync(path.join(gameOut, 'scene.json'), renderSceneText(scene), 'utf8');
  const indexHtml = renderGameIndexHtml({
    title,
    scene,
    backgroundColor: deriveHostBodyBackgroundColor(collectSiteHostBackgroundCssText(siteDir)),
    runtimeRel: ADAPTER_BUNDLE_REL,
  });
  fs.writeFileSync(path.join(gameOut, 'index.html'), indexHtml, 'utf8');

  writeModulePrescriptsSidecar({
    gameId,
    entry,
    gameOutDir,
    engineOutAbs: path.join(outRootAbs, ENGINE_DIR_NAME),
  });

  return {
    game: gameId,
    ok: true,
    out: toPosix(path.relative(process.cwd(), gameOut) || gameOut),
    outAbs: gameOut,
    entry,
    title,
    scene,
    prebake: bakedPrebake.prebake,
    prebakeDiagnostics: bakedPrebake.diagnostics,
    copiedFiles: copied,
    engineFiles,
  };
}

const PRESCRIPTS_DIR_NAME = 'prescripts';
const PRESCRIPTS_VERSION = 1;
const PRESCRIPTS_MAX_TOTAL_SOURCE_LENGTH = 16 * 1024 * 1024;
const PRESCRIPTS_PLACEHOLDER_ORIGIN = 'http://audit.local';

function prescriptsFnv1a32(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function prescriptsParsedHash(moduleUrl, parsed) {
  return prescriptsFnv1a32(JSON.stringify([
    moduleUrl,
    parsed.code,
    parsed.imports,
    parsed.dependencies,
    parsed.localExports,
    parsed.exportSpecs,
    parsed.staticExportNames,
    parsed.passthrough,
  ]));
}

function decodeHtmlAttributeEntities(value) {
  return String(value)
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function extractExternalModuleScriptSrcs(htmlText) {
  const srcs = [];
  const tagRe = /<script\b([^>]*?)(?:\/>|>([\s\S]*?)<\/script\s*>)/gi;
  let match;
  while ((match = tagRe.exec(htmlText)) !== null) {
    const attrs = match[1] || '';
    const attrValue = (name) => {
      const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i');
      const m = re.exec(attrs);
      if (!m) return null;
      return decodeHtmlAttributeEntities(m[1] !== undefined ? m[1] : (m[2] !== undefined ? m[2] : m[3]));
    };
    const rawType = attrValue('type');
    if (rawType === null) continue;
    const type = rawType.trim().toLowerCase().split(';', 1)[0].trim();
    if (type !== 'module') continue;
    const src = attrValue('src');
    if (src !== null && src.trim() !== '') srcs.push(src.trim());
  }
  return srcs;
}

function urlPathnameOf(href) {
  const m = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*(\/[^?#]*)?/.exec(href);
  return m ? (m[1] || '/') : '';
}

function decodeUrlPathname(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

function siteFileAbsForUrl(gameOutDir, predictedGameBasePath, moduleUrl) {
  let pathname = urlPathnameOf(moduleUrl);
  try {
    const parsed = new URL(moduleUrl);
    if (parsed.origin !== PRESCRIPTS_PLACEHOLDER_ORIGIN) return null;
    pathname = parsed.pathname;
  } catch {
    return null;
  }
  const decodedPath = decodeUrlPathname(pathname);
  const decodedBase = decodeUrlPathname(predictedGameBasePath);
  if (!decodedPath.startsWith(decodedBase)) return null;
  const rel = decodedPath.slice(decodedBase.length);
  if (!rel || rel.endsWith('/') || rel.split('/').includes('..')) return null;
  const abs = path.resolve(gameOutDir, ...rel.split('/'));
  return isPathInsideDir(gameOutDir, abs) ? abs : null;
}

function collectPrescriptCandidates({ htmlText, predictedDocBaseUrl }) {
  const queue = [];
  const seenPaths = new Set();
  for (const src of extractExternalModuleScriptSrcs(htmlText)) {
    const moduleUrl = resolveWebHostUrl(src, predictedDocBaseUrl);
    if (typeof moduleUrl !== 'string' || moduleUrl.length === 0) continue;
    if (seenPaths.has(moduleUrl)) continue;
    seenPaths.add(moduleUrl);
    queue.push({ moduleUrl, referrerUrl: predictedDocBaseUrl, specifier: src });
  }
  return queue;
}

function writeModulePrescriptsSidecar({ gameId, entry, gameOutDir, engineOutAbs }) {
  const engineDir = engineOutAbs || path.resolve(gameOutDir, '..', '..', ENGINE_DIR_NAME);
  const entries = [];
  const predictedGameBasePath = `/${gameId}/game/`;
  const predictedDocBaseUrl = `${PRESCRIPTS_PLACEHOLDER_ORIGIN}${predictedGameBasePath}`;
  let htmlText = '';
  try {
    const htmlAbs = path.resolve(gameOutDir, entry);
    if (!isPathInsideDir(gameOutDir, htmlAbs) || !fs.existsSync(htmlAbs)) return { entries: 0, bytes: 0 };
    htmlText = fs.readFileSync(htmlAbs, 'utf8');
  } catch {
    return { entries: 0, bytes: 0 };
  }

  const queue = collectPrescriptCandidates({ htmlText, predictedDocBaseUrl });
  const visited = new Set();
  const enqueuedUrls = new Set(queue.map((item) => item.moduleUrl));
  let totalSourceLength = 0;

  while (queue.length > 0 && totalSourceLength < PRESCRIPTS_MAX_TOTAL_SOURCE_LENGTH) {
    const item = queue.shift();
    const { moduleUrl } = item;
    if (visited.has(moduleUrl)) continue;
    visited.add(moduleUrl);
    if (!/\.(?:mjs|js|jsx|mjs\?.*)$/i.test(urlPathnameOf(moduleUrl)) && item.referrerUrl !== predictedDocBaseUrl) {
      continue;
    }
    const fileAbs = siteFileAbsForUrl(gameOutDir, predictedGameBasePath, moduleUrl);
    if (!fileAbs) continue;
    let source;
    try {
      if (!fs.existsSync(fileAbs) || !fs.statSync(fileAbs).isFile()) continue;
      if (fs.statSync(fileAbs).size > PRESCRIPTS_MAX_TOTAL_SOURCE_LENGTH) continue;
      source = fs.readFileSync(fileAbs, 'utf8');
    } catch {
      continue;
    }
    if (totalSourceLength + source.length > PRESCRIPTS_MAX_TOTAL_SOURCE_LENGTH) continue;
    totalSourceLength += source.length;

    const sourceHash = prescriptsFnv1a32(source);
    const byteLength = Buffer.byteLength(source, 'utf8');
    const sourcePathname = decodeUrlPathname(urlPathnameOf(moduleUrl));
    const relToGame = decodeUrlPathname(urlPathnameOf(moduleUrl)).slice(decodeUrlPathname(predictedGameBasePath).length);
    let parsed;
    try {
      parsed = transformModuleSource(source, {
        url: moduleUrl,
        resolveSpecifier: (specifier, importerUrl) => resolveModuleSpecifier(specifier, importerUrl),
        allowDynamicImport: true,
      });
    } catch {
      continue;
    }
    entries.push({
      url: moduleUrl,
      path: sourcePathname,
      rel: relToGame,
      sourceHash,
      sourceLength: source.length,
      byteLength,
      allowDynamicImport: true,
      parsedHash: prescriptsParsedHash(moduleUrl, parsed),
      parsed,
    });

    if (Array.isArray(parsed.dependencies)) {
      for (const dep of parsed.dependencies) {
        if (!dep || typeof dep.url !== 'string') continue;
        if (dep.phase === 'source' || dep.attributeType === 'json') continue;
        if (enqueuedUrls.has(dep.url) || visited.has(dep.url)) continue;
        enqueuedUrls.add(dep.url);
        queue.push({ moduleUrl: dep.url, referrerUrl: moduleUrl, specifier: dep.specifier });
      }
    }
  }

  const prescriptsDir = path.join(engineDir, PRESCRIPTS_DIR_NAME);
  fs.mkdirSync(prescriptsDir, { recursive: true });
  const payload = `${JSON.stringify({ version: PRESCRIPTS_VERSION, gameId, entries })}\n`;
  fs.writeFileSync(path.join(prescriptsDir, `${gameId}.json`), payload, 'utf8');
  return { entries: entries.length, bytes: Buffer.byteLength(payload, 'utf8') };
}

export function parseArgs(argv = []) {
  const opts = {
    game: null,
    games: null,
    gamesRoot: null,
    engineRoot: null,
    outRoot: null,
    entry: null,
    font: null,
    fontFallbackPaths: [],
    fontFallbackFamilies: [],
    fontWeight: DEFAULT_FONT_WEIGHT,
    fontFallbackWeights: [],
    fontFamily: null,
    noMonoFallback: false,
    help: false,
  };
  const args = Array.from(argv);
  const readValue = (i, inlineVal, flag) => {
    if (inlineVal !== undefined) return { value: inlineVal, nextIdx: i };
    if (i + 1 >= args.length) fail(`命令行参数 ${flag} 缺少取值`);
    return { value: args[i + 1], nextIdx: i + 1 };
  };
  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i];
    if (raw === '--help' || raw === '-h') { opts.help = true; continue; }
    if (!raw.startsWith('--')) fail(`未知命令行参数：${raw}`);
    const eq = raw.indexOf('=');
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    const inlineVal = eq === -1 ? undefined : raw.slice(eq + 1);
    if (flag === '--game') {
      const r = readValue(i, inlineVal, flag);
      opts.game = assertValidGameId(String(r.value).trim());
      i = r.nextIdx;
    } else if (flag === '--games') {
      const r = readValue(i, inlineVal, flag);
      const list = String(r.value).split(',').map((s) => s.trim()).filter(Boolean);
      if (!list.length) fail('--games 至少需要一个游戏 id');
      opts.games = list.map(assertValidGameId);
      i = r.nextIdx;
    } else if (flag === '--games-root') {
      const r = readValue(i, inlineVal, flag);
      opts.gamesRoot = String(r.value).trim();
      i = r.nextIdx;
    } else if (flag === '--engine-root') {
      const r = readValue(i, inlineVal, flag);
      opts.engineRoot = String(r.value).trim();
      i = r.nextIdx;
    } else if (flag === '--out-root') {
      const r = readValue(i, inlineVal, flag);
      opts.outRoot = String(r.value).trim();
      i = r.nextIdx;
    } else if (flag === '--entry') {
      const r = readValue(i, inlineVal, flag);
      opts.entry = String(r.value).trim();
      i = r.nextIdx;
    } else if (flag === '--font') {
      const r = readValue(i, inlineVal, flag);
      opts.font = String(r.value).trim();
      i = r.nextIdx;
    } else if (flag === '--font-fallback') {
      const r = readValue(i, inlineVal, flag);
      const value = String(r.value).trim();
      if (!value) fail('命令行参数 --font-fallback 取值不能为空');
      opts.fontFallbackPaths.push(value);
      opts.fontFallbackFamilies.push(null);
      i = r.nextIdx;
    } else if (flag === '--font-fallback-family') {
      const r = readValue(i, inlineVal, flag);
      const value = String(r.value).trim();
      if (!value) fail('命令行参数 --font-fallback-family 取值不能为空');
      let paired = false;
      for (let k = opts.fontFallbackFamilies.length - 1; k >= 0; k -= 1) {
        if (opts.fontFallbackFamilies[k] === null) {
          opts.fontFallbackFamilies[k] = value;
          paired = true;
          break;
        }
      }
      if (!paired) fail('命令行参数 --font-fallback-family 必须紧跟对应的 --font-fallback 之后');
      i = r.nextIdx;
    } else if (flag === '--font-weight') {
      const r = readValue(i, inlineVal, flag);
      opts.fontWeight = normalizeFontWeight(String(r.value).trim(), '--font-weight');
      i = r.nextIdx;
    } else if (flag === '--font-fallback-weight') {
      const r = readValue(i, inlineVal, flag);
      opts.fontFallbackWeights.push(normalizeFontWeight(String(r.value).trim(), '--font-fallback-weight'));
      i = r.nextIdx;
    } else if (flag === '--font-family') {
      const r = readValue(i, inlineVal, flag);
      opts.fontFamily = String(r.value).trim();
      i = r.nextIdx;
    } else if (flag === '--no-mono-fallback') {
      if (inlineVal !== undefined) fail('命令行参数 --no-mono-fallback 不接受取值');
      opts.noMonoFallback = true;
    } else if (flag === '--legacy-wasm') {
      fail('命令行参数 --legacy-wasm 已退役：统一持久核心 audit_core.wasm 是唯一 wasm 源');
    } else {
      fail(`不支持的命令行参数：${flag}`);
    }
  }
  if (opts.fontFallbackWeights.length > opts.fontFallbackPaths.length) {
    fail(`--font-fallback-weight 数量（${opts.fontFallbackWeights.length}）不能超过 --font-fallback 数量（${opts.fontFallbackPaths.length}）`);
  }
  return opts;
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write([
      'Audit AIR1 浏览器适配版项目构建器',
      '用法：node tools/browser-adapter/build-game-adapter.mjs --game <id> --games-root <dir> --out-root <dir> [--engine-root <dir>] [--entry <entry.html>] [--font <ttf>] [--font-weight <1..1000>] [--font-fallback <ttf> ...] [--font-fallback-family <family> ...] [--font-fallback-weight <1..1000> ...] [--font-family <family>] [--no-mono-fallback]',
      '批量：node tools/browser-adapter/build-game-adapter.mjs --games <id1,id2> --games-root <dir> --out-root <dir>',
      '统一持久核心 audit_core.wasm + .wasm.br 是唯一 wasm 资产（--legacy-wasm 已退役并 fail-closed）。',
      '单款成功输出一行 JSON：{"game":"<id>","ok":true,"out":"<路径>"}；批量时每款一行。',
      '',
    ].join('\n'));
    return 0;
  }
  if (!opts.gamesRoot) fail('缺少必填参数 --games-root');
  if (!opts.outRoot) fail('缺少必填参数 --out-root');
  if (opts.game && opts.games) fail('--game 与 --games 不能同时使用');
  if (!opts.game && !opts.games) fail('缺少必填参数 --game 或 --games');
  const gameIds = opts.games ? opts.games.slice() : [opts.game];
  const engineRoot = opts.engineRoot ? path.resolve(opts.engineRoot) : DEFAULT_ENGINE_ROOT;
  const gamesRoot = path.resolve(opts.gamesRoot);
  const outRoot = path.resolve(opts.outRoot);
  if (!fs.existsSync(engineRoot) || !fs.statSync(engineRoot).isDirectory()) {
    fail(`引擎根目录不存在：${toPosix(engineRoot)}`);
  }
  if (!fs.existsSync(gamesRoot) || !fs.statSync(gamesRoot).isDirectory()) {
    fail(`games 根目录不存在：${toPosix(gamesRoot)}`);
  }
  validateEngineAssets(engineRoot);
  for (const gameId of gameIds) {
    const result = buildGameAdapter({
      gameId,
      gamesRoot,
      engineRoot,
      outRoot,
      entryArg: opts.entry || undefined,
      fontPath: opts.font || undefined,
      fontFallbackPaths: opts.fontFallbackPaths.length > 0 ? opts.fontFallbackPaths.slice() : undefined,
      fontFallbackFamilies: opts.fontFallbackFamilies.some((family) => typeof family === 'string')
        ? opts.fontFallbackFamilies.slice()
        : undefined,
      fontWeight: opts.fontWeight,
      fontFallbackWeights: opts.fontFallbackWeights.length > 0 ? opts.fontFallbackWeights.slice() : undefined,
      fontAssetFamily: opts.fontFamily || deriveTtfFamilyName(opts.font) || undefined,
      noMonoFallback: opts.noMonoFallback === true,
    });
    process.stdout.write(`${JSON.stringify({ game: result.game, ok: true, out: result.out })}\n`);
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Audit 适配构建失败：${err && err.message ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
