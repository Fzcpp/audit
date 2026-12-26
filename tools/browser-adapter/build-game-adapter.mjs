// Audit 浏览器适配版项目构建器（M492）：为指定游戏生成可直接打开的自包含项目
// <out-root>/<id>/，把原游戏构建产物整目录复制进来，在入口 HTML 末尾注入
// Audit WebGL2 UI 覆盖层运行时（__audit/overlay.mjs），并写入确定性的审计元数据。
//
// 用法（与总站 build-site.mjs 既有调用完全兼容）：
//   node <auditDir>/tools/browser-adapter/build-game-adapter.mjs \
//     --game <id> --games-root <abs gamesRoot> --engine-root <abs auditDir> \
//     --out-root <abs site/audit> [--entry <entry>]
//   node ... --games <id1,id2> ...
//
// 参数：
//   --game <id>        单款构建（与 --games 二选一，必填其一）
//   --games <id1,id2>  批量构建（顺序逐款；每款打印一行 JSON）
//   --games-root <dir> 必填：games/ 根目录（其下直接是 <id>/lowpoly.json 与 site/）
//   --engine-root <dir> audit 引擎根目录，缺省为本文件上两级（audit 根）
//   --out-root <dir>   必填：产物根目录（通常为 site/audit）
//   --entry <file>     缺省时读 <games-root>/<id>/lowpoly.json 的 entry，再缺省 index.html
//
// 产物 <out-root>/<id>/：
//   - 原游戏 site/ 整目录的逐字节副本（排除 *.map，游戏自身运行文件齐全）
//   - 若 entry 与 index.html 同名，直接在其上注入；否则从原 entry 生成注入后的
//     index.html（内容 = 原 entry 原文 + 注入），原 game.html 等文件原样保留
//   - scene.json（audit-adapter-project/1：gameId/entry/说明，无时间戳、无绝对路径）
//   - __audit/overlay.mjs（自包含运行时，逐字节副本）
//   - __audit/overrides.json（来自 tools/browser-adapter/overrides/<id>.json 的覆盖配置，缺省 {}）
// stdout 成功时每款打印一行单行 JSON：{"game":"<id>","ok":true,"out":"<路径>"}
// 失败非零退出，stderr 输出中文原因。产物不含构建时间，逐字节可复现。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ENGINE_ROOT = path.resolve(TOOL_DIR, '..', '..');
const RUNTIME_REL = path.join('runtime', 'overlay.mjs');

export const SCENE_SCHEMA = 'audit-adapter-project/1';
export const OVERLAY_REL = '__audit/overlay.mjs';
export const INJECT_TAG = '<script type="module" src="./__audit/overlay.mjs"></script>';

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

export const DEFAULT_OVERRIDES_DIR = path.join(TOOL_DIR, 'overrides');
export const OVERRIDES_REL = '__audit/overrides.json';

export function loadGameOverrides(gameId, overridesDir) {
  assertValidGameId(gameId);
  const dir = overridesDir ? path.resolve(overridesDir) : DEFAULT_OVERRIDES_DIR;
  const fileAbs = path.join(dir, gameId + '.json');
  if (!fs.existsSync(fileAbs)) return {};
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(fileAbs, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    fail(`游戏 ${gameId} 的 overrides 配置无法解析：${toPosix(fileAbs)}（${err.message}）`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail(`游戏 ${gameId} 的 overrides 配置必须是 JSON 对象：${toPosix(fileAbs)}`);
  }
  return parsed;
}

function sortJsonValue(value) {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort(codeUnitCompare)) out[k] = sortJsonValue(value[k]);
    return out;
  }
  return value;
}

// 在原 HTML 的 </body> 前插入约定脚本；原 HTML 其余部分一字不动。
// 无 </body> 时在末尾追加。
export function injectOverlayScript(htmlText) {
  const tag = INJECT_TAG;
  const idx = htmlText.toLowerCase().lastIndexOf('</body>');
  if (idx === -1) return `${htmlText}\n${tag}\n`;
  return `${htmlText.slice(0, idx)}${tag}\n${htmlText.slice(idx)}`;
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

export function buildGameAdapter({ gameId, gamesRoot, engineRoot, outRoot, entryArg, overridesDir }) {
  assertValidGameId(gameId);
  const outRootAbs = path.resolve(outRoot);
  const engineRootAbs = engineRoot ? path.resolve(engineRoot) : DEFAULT_ENGINE_ROOT;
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
  const runtimeAbs = path.join(TOOL_DIR, ...RUNTIME_REL.split(path.sep));
  if (!fs.existsSync(runtimeAbs)) {
    fail(`覆盖层运行时缺失：${toPosix(runtimeAbs)}`);
  }
  const overrides = loadGameOverrides(gameId, overridesDir);
  void engineRootAbs;

  const gameOut = path.join(outRootAbs, gameId);
  // 整目录重建：先清自己登记的 <id> 子目录，绝不动 out-root 下其它游戏。
  fs.rmSync(gameOut, { recursive: true, force: true });
  fs.mkdirSync(gameOut, { recursive: true });

  // 1) 递归复制原站 site/（排除 .map，不影响游戏运行）。
  const copied = [];
  for (const abs of listFilesSorted(siteDir)) {
    const rel = path.relative(siteDir, abs);
    if (rel.toLowerCase().endsWith('.map')) continue;
    if (rel === '__audit' || rel.startsWith('__audit' + path.sep)) continue;
    const dst = path.join(gameOut, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(abs, dst);
    copied.push(toPosix(rel));
  }

  // 2) 入口注入：entry 与 index.html 同名直接改副本；不同名从原 entry 生成 index.html。
  const entryBase = path.posix.basename(entry);
  const indexOut = path.join(gameOut, 'index.html');
  if (entryBase === 'index.html' && entry.split('/').length === 1) {
    const text = fs.readFileSync(indexOut, 'utf8');
    fs.writeFileSync(indexOut, injectOverlayScript(text), 'utf8');
  } else {
    const sourceText = fs.readFileSync(entryAbs, 'utf8');
    fs.writeFileSync(indexOut, injectOverlayScript(sourceText), 'utf8');
  }
  if (!copied.includes('index.html')) copied.push('index.html');
  copied.sort(codeUnitCompare);

  // 3) 审计元数据与运行时副本。
  const scene = {
    schema: SCENE_SCHEMA,
    gameId,
    title,
    entry,
    mode: 'audit-webgl2-ui-overlay-project',
    description: '自包含 Audit 适配项目：原游戏主界面（3D canvas 背景与 DOM 布局不变）由 Audit WebGL2 UI 覆盖层绘制面板与文字；图片/3D/SVG 元素保留原 DOM。',
    overlay: OVERLAY_REL,
    overrides: OVERRIDES_REL,
    copiedFiles: copied,
  };
  fs.writeFileSync(path.join(gameOut, 'scene.json'), `${JSON.stringify(scene, null, 2)}\n`, 'utf8');
  const overlayOut = path.join(gameOut, '__audit', 'overlay.mjs');
  fs.mkdirSync(path.dirname(overlayOut), { recursive: true });
  fs.copyFileSync(runtimeAbs, overlayOut);
  const overridesOut = path.join(gameOut, OVERRIDES_REL);
  fs.writeFileSync(overridesOut, `${JSON.stringify(sortJsonValue(overrides), null, 2)}\n`, 'utf8');

  return {
    game: gameId,
    ok: true,
    out: toPosix(path.relative(process.cwd(), gameOut) || gameOut),
    outAbs: gameOut,
    entry,
    title,
    scene,
  };
}

export function parseArgs(argv = []) {
  const opts = {
    game: null,
    games: null,
    gamesRoot: null,
    engineRoot: null,
    outRoot: null,
    entry: null,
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
    } else {
      fail(`不支持的命令行参数：${flag}`);
    }
  }
  return opts;
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write([
      'Audit 浏览器适配版项目构建器',
      '用法：node tools/browser-adapter/build-game-adapter.mjs --game <id> --games-root <dir> --out-root <dir> [--engine-root <dir>] [--entry <entry.html>]',
      '批量：node tools/browser-adapter/build-game-adapter.mjs --games <id1,id2> --games-root <dir> --out-root <dir>',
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
  const runtimeAbs = path.join(TOOL_DIR, ...RUNTIME_REL.split(path.sep));
  if (!fs.existsSync(runtimeAbs)) fail(`覆盖层运行时缺失：${toPosix(runtimeAbs)}`);
  for (const gameId of gameIds) {
    const result = buildGameAdapter({ gameId, gamesRoot, engineRoot, outRoot, entryArg: opts.entry || undefined });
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
