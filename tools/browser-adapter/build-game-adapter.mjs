// Audit 浏览器适配版项目构建器（AIR1 终态引擎静态宿主）：
// 为指定游戏生成可直接静态托管的 <out-root>/<id>/ 项目：
//   - index.html：AIR1 浏览器宿主页（唯一可见节点由引擎创建 #air-canvas，不注入旧 DOM 覆盖层）
//   - game/**：原游戏 site/ 整目录逐字节副本（排除 *.map 与旧 __audit）
//   - scene.json：确定性元数据（schema=audit-air1-project/2，无时间戳/绝对路径）
// 共享引擎资产写入 <out-root>/__engine/（每次构建幂等重生成/覆盖，不删其它游戏目录）。
//
// 用法（与总站 scripts/build-site.mjs 既有调用完全兼容）：
//   node <auditDir>/tools/browser-adapter/build-game-adapter.mjs \
//     --game <id> --games-root <abs gamesRoot> --engine-root <abs auditDir> \
//     --out-root <abs site/audit> [--entry <entry>]
//   node ... --games <id1,id2> ...
//
// stdout 成功时每款打印一行单行 JSON：{"game":"<id>","ok":true,"out":"<路径>"}
// 失败非零退出，stderr 输出中文原因。产物不含构建时间，逐字节可复现。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ENGINE_ROOT = path.resolve(TOOL_DIR, '..', '..');

export const SCENE_SCHEMA = 'audit-air1-project/2';
export const SCENE_MODE = 'air1-webgl2';
export const ENGINE_DIR_NAME = '__engine';
export const ENGINE_BASE = '../__engine/';
export const GAME_BASE = './game/';
export const ADAPTER_RUNTIME_REL = 'tools/browser-adapter/runtime/air-adapter.mjs';
export const ADAPTER_SCHEMA_LITERAL = 'audit-air1-adapter/1';
export const ADAPTER_KIND_LITERAL = 'air1-webgl2';

export const ENGINE_ASSET_FILES = Object.freeze([
  { src: 'src', dest: 'src', kind: 'dir' },
  { src: 'tools/air-sample-runner/browser-boot.mjs', dest: 'tools/air-sample-runner/browser-boot.mjs', kind: 'file' },
  { src: 'tools/air-sample-runner/step-clock.mjs', dest: 'tools/air-sample-runner/step-clock.mjs', kind: 'file' },
  { src: ADAPTER_RUNTIME_REL, dest: ADAPTER_RUNTIME_REL, kind: 'file' },
  {
    src: 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm',
    dest: 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm',
    kind: 'file',
  },
  {
    src: 'crates/audit-font-shaper/dist/audit_font_shaper.wasm',
    dest: 'crates/audit-font-shaper/dist/audit_font_shaper.wasm',
    kind: 'file',
  },
]);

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

export function buildSceneMetadata({ gameId, title, entry }) {
  return {
    schema: SCENE_SCHEMA,
    gameId,
    title,
    entry,
    engineBase: ENGINE_BASE,
    gameBase: GAME_BASE,
    mode: SCENE_MODE,
  };
}

/**
 * 渲染 AIR1 浏览器宿主页。所有资源 URL 均为相对宿主页路径，不含绝对 `/src`；
 * 真实 DOM 只有宿主脚本；唯一可见画布由引擎 BrowserHost 创建为 `#air-canvas`。
 */
export function renderGameIndexHtml({ title, scene }) {
  const configJson = escapeJsJson(scene);
  const titleHtml = escapeHtml(title || scene.gameId);
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${titleHtml}</title>`,
    '<link rel="icon" href="data:,">',
    '<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#05080f}canvas#air-canvas{display:block;width:100vw !important;height:100vh !important}</style>',
    '</head>',
    '<body>',
    '<script>',
    `window.__auditAdapter = { schema: "${ADAPTER_SCHEMA_LITERAL}", kind: "${ADAPTER_KIND_LITERAL}", ready: false, renderedText: [], error: null };`,
    '</script>',
    '<script type="module">',
    `import { bootAirAdapter } from "../__engine/${ADAPTER_RUNTIME_REL}";`,
    `bootAirAdapter(${configJson});`,
    '</script>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

export function validateEngineAssets(engineRootAbs) {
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
export function copyEngineAssets({ engineRoot, outRoot }) {
  const engineRootAbs = path.resolve(engineRoot);
  const outRootAbs = path.resolve(outRoot);
  if (!fs.existsSync(engineRootAbs) || !fs.statSync(engineRootAbs).isDirectory()) {
    fail(`引擎根目录不存在：${toPosix(engineRootAbs)}`);
  }
  validateEngineAssets(engineRootAbs);
  const engineOut = path.join(outRootAbs, ENGINE_DIR_NAME);
  fs.rmSync(engineOut, { recursive: true, force: true });
  fs.mkdirSync(engineOut, { recursive: true });
  let copiedFiles = 0;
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
  return { engineOut, copiedFiles };
}

export function renderSceneText(scene) {
  return `${JSON.stringify(scene, null, 2)}\n`;
}

export function buildGameAdapter({ gameId, gamesRoot, engineRoot, outRoot, entryArg }) {
  assertValidGameId(gameId);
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
  if (!fs.existsSync(outRootAbs)) fs.mkdirSync(outRootAbs, { recursive: true });

  // 1) 共享引擎资产（幂等覆盖；只重建 __engine，不删其它游戏目录）。
  const { copiedFiles: engineFiles } = copyEngineAssets({ engineRoot: engineRootAbs, outRoot: outRootAbs });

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

  // 4) 确定性 scene 元数据与 AIR1 宿主页。
  const scene = buildSceneMetadata({ gameId, title, entry });
  fs.writeFileSync(path.join(gameOut, 'scene.json'), renderSceneText(scene), 'utf8');
  const indexHtml = renderGameIndexHtml({ title, scene });
  fs.writeFileSync(path.join(gameOut, 'index.html'), indexHtml, 'utf8');

  return {
    game: gameId,
    ok: true,
    out: toPosix(path.relative(process.cwd(), gameOut) || gameOut),
    outAbs: gameOut,
    entry,
    title,
    scene,
    copiedFiles: copied,
    engineFiles,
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
      'Audit AIR1 浏览器适配版项目构建器',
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
  validateEngineAssets(engineRoot);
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
