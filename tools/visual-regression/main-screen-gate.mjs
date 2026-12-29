#!/usr/bin/env node
/**
 * 主界面视觉与交互自动回归门 CLI（M494）。
 *
 * 对每款游戏 × 每个视口：原版主界面 vs Audit 适配页双采截图 + 文本快照，
 * 然后跑硬检查（文字完整性 recall / 编造占位文本 / 文字重叠 / 可比面积 >=0.5 /
 * UI 像素比对 paintRatio+blobMax / boot+点击交互），产出 report.json、
 * 每 case 的 original.png / audit.png（带 3D 背景全图）、original-ui.png / audit-ui.png
 * （两边同法临时隐藏原游戏 canvas 与 #floaters/.floater 后截图并恢复，用于像素比对）、
 * diff-mask.png 与左原版/右 Audit 并排对比拼图。
 *
 * 用法:
 *   node tools/visual-regression/main-screen-gate.mjs --site-root <已构建总站 site 目录> [选项]
 *
 *   --site-root <dir>       必填。含 index.html/games.json、games/<id>/、audit/<id>/index.html
 *   --games a,b,...         默认 9 款（boxhead,metro-dash,fruit-ninja,brick-breaker,
 *                           crossy-road,clash-royale,flippy-knife,sheep-sheep,random-dice）
 *   --viewports 1280x800,390x844
 *                           默认 1280x800,390x844（W×H，DPR 固定 1）
 *   --out <dir>             默认 audit/out/visual-regression/（gitignored out/ 下）
 *   --playwright-from <p>   package.json 路径或 node_modules 路径（其下解析 playwright-core/playwright）
 *   --chrome <path>         Chrome 可执行路径（默认 --chrome > CHROME 环境变量 > 自动探测）
 *   --ci                    CI 模式：干净容器单进程跑，不占本机 .team/slots 槽
 *                           （chromeLockHeld:false、ciMode:true 记入报告）
 *   --strict                严格模式：阈值只收紧不放宽（默认行为同此，显式声明意图）
 *   --allow-degraded-snapshot
 *                           显式允许降级快照（renderedText 契约未暴露时）通过文本硬检查；
 *                           默认降级标 unverified 且不计 pass
 *   --reports-allow         显式允许把报告写进 audit 仓的 reports/ 目录（默认拒绝）；
 *                           报告目录由 --out 决定，命中 reports（大小写不敏感）且无此开关则退出 2
 *   --flow-only-original    只对每款原版入口跑逐款已核实点击流程断言（M499），跳过像素比对/截图，
 *                           报告写 flowOnlyOriginal 数组，flowsPassed===flowsTotal 时 exit 0 否则 exit 1
 *   --help                  打印本用法
 *
 * 退出码：0 = 全部 case 通过；1 = 门指标未通过；2 = 参数/环境错误（缺 site-root、
 * 依赖或 Chrome 不可达、非 --ci 时找不到真实 .team/slots、拒绝写 reports/ 等）。
 *
 * 槽位纪律（非 --ci）：在本机 fetch 浏览器前必须在主根 .team/slots 原子建 1 个 lock，
 * finally rename 成 released-* 释放，绝不碰 chrome.lock；真实 .team/slots 不存在则报错
 * 提示加 --ci（不伪造本机假锁目录）。--ci 表示 CI 独立干净容器单进程运行，不造锁。
 *
 * 浏览器/依赖解析顺序：
 *  Playwright: --playwright-from > PLAYWRIGHT_FROM 环境变量 > 本机开发默认
 *    createRequire("D:/Projects2027/lowpoly-game/typora-wt-audit/package.json")
 *    （仅文件存在时尝试，绝不写死成必需）> createRequire(cwd/package.json)("playwright-core"|"playwright")。
 *  Chrome: --chrome > CHROME 环境变量 > 自动探测（win32 Program Files/(x86)，
 *    linux /usr/bin/google-chrome、chromium、chromium-browser），找不到退出 2。
 *
 * 接口契约：Audit 页须提供 window.__auditAdapter.ready 与推荐的
 * renderedText=[{text, rect:[x,y,w,h], source:'webgl'|'dom'}]，详见 CONTRACT.md。
 * 未暴露 renderedText 时自动回退（drawnTexts/textRuns → DOM 可见文字合并），
 * 并标记 degradedSnapshot=true 记入 limitations。
 *
 * AIR1 终态适配页（kind==='air1-webgl2'）：整页只有 #air-canvas（零 DOM UI），
 * 本门走独立口径——boot 核 dataset.auditAdapterState/schema/error、文本只认
 * renderedText（禁止 DOM 降级）、像素用整页帧对拍（tol24，禁止隐藏 canvas）、
 * flow 按 renderedText 文案映射真实点击；详见 CONTRACT.md §6 与 air1.mjs。
 * 旧 overlay 页面（kind 缺省/overlay）沿用上文全部旧口径，行为不变。
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  GATE_SCHEMA,
  DEFAULT_GATE_THRESHOLDS,
  resolveGateThresholds,
  normalizeText,
  isRequiredSourceText,
  computeRecall,
  findFabricatedTexts,
  countTextOverlaps,
  computeMaskedPaintDiff,
  findFlatTextRegions,
  countDuplicateRenderedTexts,
  evaluateCaseGate,
  buildGateSummary,
} from './checks.mjs';
import { FLOW_CASES, FLOW_GAME_IDS, expectInBrowser } from './flow-cases.mjs';
import { MIN_COMPARABLE_AREA_RATIO } from './checks.mjs';
import {
  classifyAdapterKind,
  evaluateAir1Boot,
  deriveAir1TextEvidence,
  evaluateAir1Texts,
  evaluateAir1PixelDiff,
  resolveFlowStepText,
  resolveFlowExpectText,
  findAir1ClickPointInPage,
  air1ExpectTextInPage,
  collectAir1SnapshotInPage,
} from './air1.mjs';

export {
  classifyAdapterKind,
  evaluateAir1Boot,
  deriveAir1TextEvidence,
  evaluateAir1Texts,
  evaluateAir1PixelDiff,
  resolveFlowStepText,
  resolveFlowExpectText,
  findAir1ClickPointInPage,
  air1ExpectTextInPage,
  collectAir1SnapshotInPage,
} from './air1.mjs';

export const TOOL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
export const AUDIT_DIR = path.resolve(TOOL_DIR, '..', '..');
export { DEFAULT_GATE_THRESHOLDS, MIN_COMPARABLE_AREA_RATIO };

export const DEFAULT_GAMES = Object.freeze([
  'boxhead', 'metro-dash', 'fruit-ninja', 'brick-breaker', 'crossy-road',
  'clash-royale', 'flippy-knife', 'sheep-sheep', 'random-dice',
]);
export const DEFAULT_VIEWPORTS = Object.freeze(['1280x800', '390x844']);
export const CTA_PREFERRED_TEXTS = Object.freeze([
  '开始游戏', '开始对战', '开始奔跑', '开始切水果', '开始练习', '开始闯关', '开始过马路',
]);
export const AUDIT_BADGE_SIZE = Object.freeze({ width: 220, height: 36 });
export const SLOT_OWNER = 'audit-visual-regression-m494';

const ORIGINAL_WAIT_MS = 3500;
const SCREENSHOT_TIMELINE_MS = 3600;
const NAV_TIMEOUT_MS = 30000;
export const FLOW_VIEWPORT = Object.freeze({ width: 1280, height: 800, label: '1280x800' });
export const RANDOM_SEED = 20261226;
export const RANDOM_SEED_NOTE = '测试固定 Math.random 种子（20261226）以消除开局随机数差异';
export const FLOATER_EXCLUDE_SELECTOR = '#floaters, .floater';
export const FLOATER_EXCLUDE_NOTE = '与 3D canvas 背景一致，采样排除 #floaters/.floater 瞬时动画飘字';
export const PIXEL_SOURCE_NOTE = 'original-ui.png vs audit-ui.png (原游戏 canvas 与飘字临时 visibility:hidden 后恢复, 仅遮浮标)';
export const AIR1_PIXEL_SOURCE_NOTE =
  'original.png vs audit.png 整页帧对拍 (tol24; AIR1 页仅 #air-canvas 故禁止隐藏 canvas, 原版亦不隐藏其 canvas)';

export function isFloaterAncestor(parent) {
  return Boolean(parent && typeof parent.closest === 'function' && parent.closest('#floaters, .floater'));
}

export function deterministicRandomInitScript(seed = RANDOM_SEED) {
  const initSeed = Number(seed) >>> 0;
  return `(function () {
  var a = ${initSeed} >>> 0;
  Math.random = function () {
    a = (a + 0x6D2B79F5) >>> 0;
    var t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
})();`;
}

export async function installDeterministicRandom(context, seed = RANDOM_SEED) {
  await context.addInitScript({ content: deterministicRandomInitScript(seed) });
}

export class GateCliError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GateCliError';
    this.exitCode = 2;
  }
}

export const USAGE = [
  '主界面视觉与交互自动回归门（M494）',
  '',
  '用法: node tools/visual-regression/main-screen-gate.mjs --site-root <site 目录> [选项]',
  '',
  '  --site-root <dir>       必填。已构建总站 site（含 index.html/games.json、games/<id>/、audit/<id>/index.html）',
  '  --games a,b,...         默认 9 款：' + DEFAULT_GAMES.join(','),
  '  --viewports WxH,...     默认 1280x800,390x844（DPR=1）',
  '  --out <dir>             默认 audit/out/visual-regression/（gitignored out/；工具位置不好定时回退 cwd/out/visual-regression）',
  '  --playwright-from <p>   package.json 路径或 node_modules 路径',
  '  --chrome <path>         Chrome 可执行路径',
  '  --ci                    CI 模式（不占本机 .team/slots 槽，报告记 ciMode:true）',
  '  --strict                阈值只收紧不放宽',
  '  --allow-degraded-snapshot 允许降级快照通过文本硬检查（默认不允许）',
  '  --reports-allow         允许写入 audit/reports/（默认拒绝，大小写不敏感）',
  '  --flow-only-original    只对原版入口跑 9 款逐款点击流程断言（跳过像素比对），flowsPassed/flowsTotal 决定退出码',
  '  --help                  本帮助',
  '',
  '退出码：0 全过 / 1 门未通过 / 2 参数或环境错误。',
].join('\n');

// ---------------------------------------------------------------------------
// 参数与纯路径工具
export function parseViewports(raw) {
  const parts = String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) throw new GateCliError('--viewports 不能为空');
  const seen = new Set();
  const out = [];
  for (const part of parts) {
    const m = /^(\d+)x(\d+)$/.exec(part);
    if (!m) throw new GateCliError(`视口格式非法: "${part}"（须为 WxH，如 1280x800）`);
    const width = Number(m[1]);
    const height = Number(m[2]);
    if (width <= 0 || height <= 0) throw new GateCliError(`视口尺寸非法: "${part}"`);
    const label = `${width}x${height}`;
    if (seen.has(label)) continue;
    seen.add(label);
    out.push({ width, height, label });
  }
  return out;
}

export function parseArgs(argv) {
  const out = {
    siteRoot: null,
    games: [...DEFAULT_GAMES],
    viewports: parseViewports(DEFAULT_VIEWPORTS.join(',')),
    out: null,
    playwrightFrom: null,
    chrome: null,
    ci: false,
    strict: false,
    allowDegradedSnapshot: false,
    reportsAllow: false,
    flowOnlyOriginal: false,
    help: false,
  };
  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const eq = arg.indexOf('=');
    const key = arg.startsWith('--') && eq > 0 ? arg.slice(0, eq) : arg;
    const inlineVal = arg.startsWith('--') && eq > 0 ? arg.slice(eq + 1) : undefined;
    const next = () => {
      if (inlineVal !== undefined) return inlineVal;
      i += 1;
      if (i >= args.length || args[i] === undefined) throw new GateCliError(`参数 ${key} 缺少值`);
      const v = args[i];
      if (typeof v === 'string' && v.startsWith('--')) throw new GateCliError(`参数 ${key} 缺少值（下一项是选项 ${v}）`);
      return v;
    };
    switch (key) {
      case '--site-root': out.siteRoot = next(); break;
      case '--games': {
        const raw = next();
        const list = String(raw).split(',').map((s) => s.trim()).filter(Boolean);
        for (const g of list) {
          if (!/^[A-Za-z0-9_-]+$/.test(g)) throw new GateCliError(`--games 条目非法: "${g}"`);
        }
        if (list.length === 0) throw new GateCliError('--games 不能为空');
        out.games = [...new Set(list)];
        break;
      }
      case '--viewports': out.viewports = parseViewports(next()); break;
      case '--out': out.out = next(); break;
      case '--playwright-from': out.playwrightFrom = next(); break;
      case '--chrome': out.chrome = next(); break;
      case '--ci': out.ci = true; break;
      case '--strict': out.strict = true; break;
      case '--allow-degraded-snapshot': out.allowDegradedSnapshot = true; break;
      case '--reports-allow': out.reportsAllow = true; break;
      case '--flow-only-original':
        if (inlineVal !== undefined) throw new GateCliError(`未知参数: ${arg}（布尔开关不接受 =值）`);
        out.flowOnlyOriginal = true;
        break;
      case '--help':
      case '-h': out.help = true; break;
      default: throw new GateCliError(`未知参数: ${arg}`);
    }
  }
  return out;
}

/** --out 是否命中 audit 仓的 reports/（大小写不敏感，防绕过）。 */
export function isAuditReportsPath(absOut, auditDir = AUDIT_DIR) {
  const rel = path.relative(path.resolve(auditDir), path.resolve(String(absOut || '')));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const first = rel.split(path.sep)[0];
  return first.toLowerCase() === 'reports';
}

export function resolveOutDir(outArg, cwd = process.cwd()) {
  return outArg ? path.resolve(cwd, outArg) : path.join(AUDIT_DIR, 'out', 'visual-regression');
}

export function readJsonLf(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/\r\n?/g, '\n'));
}

export function writeJsonLf(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8' });
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}
function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/** Chrome 路径：--chrome > CHROME 环境变量 > 自动探测。返回 { path|null, source }。 */
export function resolveChromeExecutable(options = {}) {
  const explicit = options.explicit || null;
  const env = options.env || process.env;
  const fromEnv = env && env.CHROME ? env.CHROME : null;
  const tried = [];
  const tryOne = (candidate, source) => {
    if (!candidate || typeof candidate !== 'string') return null;
    const abs = path.resolve(candidate);
    tried.push(abs);
    return isFile(abs) ? { path: abs, source, tried } : null;
  };
  const hitExplicit = tryOne(explicit, '--chrome');
  if (hitExplicit) return hitExplicit;
  const hitEnv = tryOne(fromEnv, 'CHROME env');
  if (hitEnv) return hitEnv;
  let auto = [];
  if (process.platform === 'win32') {
    auto = [
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    ];
  } else if (process.platform === 'darwin') {
    auto = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  } else {
    auto = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  }
  for (const candidate of auto) {
    const hit = tryOne(candidate, 'auto-detect');
    if (hit) return hit;
  }
  return { path: null, source: null, tried };
}

/** 主检出根（git-common-dir 的父级）；失败返回 null（纯调用方决定报错口径）。 */
export function getMainCheckoutRoot(cwd = AUDIT_DIR) {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: path.dirname(path.resolve(cwd)),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim();
    return commonDir ? path.dirname(path.resolve(commonDir)) : null;
  } catch {
    return null;
  }
}

/**
 * 找真实 .team/slots：git 主检出根优先，其次 cwd 向上、siteRoot 向上。
 * 只认真实存在的目录，找不到返回 null（调用方报错提示 --ci，绝不伪造假锁目录）。
 */
export function findSlotsDir(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const siteRoot = options.siteRoot ? path.resolve(options.siteRoot) : null;
  const roots = [];
  const mainRoot = getMainCheckoutRoot(options.auditDir || AUDIT_DIR);
  if (mainRoot) roots.push(mainRoot);
  const upward = (start) => {
    const list = [];
    let cur = start;
    for (let i = 0; i < 8; i += 1) {
      list.push(cur);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return list;
  };
  roots.push(...upward(cwd));
  if (siteRoot) roots.push(...upward(siteRoot));
  const seen = new Set();
  for (const root of roots) {
    if (!root || seen.has(root)) continue;
    seen.add(root);
    const slotsDir = path.join(root, '.team', 'slots');
    if (isDir(slotsDir)) return { slotsDir, mainRoot: root };
  }
  return null;
}

/** 原子 wx 建 1 个槽锁；返回 lockPath。建锁失败（重试耗尽）抛 GateCliError。 */
export function acquireVisualGateSlot(slotsDir, options = {}) {
  const pid = options.pid === undefined ? process.pid : options.pid;
  const now = options.now || (() => Date.now());
  const stamp = new Date(now()).toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const suffix = attempt === 0 ? '' : `-${attempt}`;
    const lockFile = `slot-visual-regression-m494-${pid}-${stamp}${suffix}.lock`;
    const lockPath = path.join(slotsDir, lockFile);
    let fd;
    try {
      fd = fs.openSync(lockPath, 'wx');
    } catch (err) {
      if (err && err.code === 'EEXIST') continue;
      throw new GateCliError(`槽位建锁失败（${lockPath}）: ${String(err && err.message ? err.message : err)}`);
    }
    try {
      fs.writeFileSync(fd, JSON.stringify({
        owner: SLOT_OWNER, pid, mission: 'M494', startedAt: new Date(now()).toISOString(),
      }) + '\n', 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    return { lockPath, lockFile, slotsDir, pid };
  }
  throw new GateCliError(`槽位建锁失败：${slotsDir} 中同名锁连续冲突（已重试 5 次）`);
}

/** rename 成 released-* 释放自有锁；只碰自己建的 lockPath，绝不碰 chrome.lock。 */
export function releaseVisualGateSlot(handle, options = {}) {
  if (!handle || !handle.lockPath) return { released: false, reason: 'no-handle' };
  const { lockPath, slotsDir } = handle;
  if (!fs.existsSync(lockPath)) return { released: false, reason: 'lock-already-absent' };
  let content = null;
  try { content = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch { /* ignore */ }
  const expectedPid = options.pid === undefined ? process.pid : options.pid;
  if (!content || content.pid !== expectedPid || content.owner !== SLOT_OWNER) {
    return { released: false, reason: 'refusing-to-rename-lock-not-owned-by-this-process' };
  }
  const base = path.basename(lockPath).replace(/\.lock$/i, '');
  let target = path.join(slotsDir, `released-${base}-${Date.now()}.lock`);
  let attempt = 0;
  while (fs.existsSync(target)) {
    attempt += 1;
    target = path.join(slotsDir, `released-${base}-${Date.now()}-${attempt}.lock`);
  }
  fs.renameSync(lockPath, target);
  return { released: !fs.existsSync(lockPath), releasedToBasename: path.basename(target) };
}

// ---------------------------------------------------------------------------
// Playwright / pngjs 解析（与 CONTRACT 无关，纯依赖解析）
function requireBasesFromSource(source) {
  if (!source || typeof source !== 'string') return null;
  const abs = path.resolve(source);
  try {
    const st = fs.statSync(abs);
    if (st.isFile()) return { baseFile: abs, label: abs };
    if (st.isDirectory()) {
      const pkg = path.join(abs, 'package.json');
      if (isFile(pkg)) return { baseFile: pkg, label: abs };
      // node_modules 目录本身：以其下的哨兵文件为解析锚点
      return { baseFile: path.join(abs, '__visual_gate_anchor__.js'), label: abs };
    }
  } catch { /* 不存在则按 package.json 路径尝试 createRequire，由 require 失败兜底 */ }
  return { baseFile: abs, label: abs };
}

/**
 * 解析 playwright(-core) 与 pngjs。
 * 顺序：--playwright-from > PLAYWRIGHT_FROM 环境变量 > 本机开发默认
 * （createRequire("D:/Projects2027/lowpoly-game/typora-wt-audit/package.json")，
 * 仅文件存在时尝试）> cwd/package.json 的 playwright-core/playwright。
 * 全部失败抛 GateCliError(exit 2)。
 */
export function loadPlaywrightAndPng(options = {}) {
  const cwd = options.cwd || process.cwd();
  const candidates = [];
  const pushSource = (source, label) => {
    if (!source) return;
    const resolved = requireBasesFromSource(source);
    if (resolved) candidates.push({ ...resolved, sourceLabel: label });
  };
  pushSource(options.playwrightFrom, '--playwright-from');
  pushSource(options.env && options.env.PLAYWRIGHT_FROM ? options.env.PLAYWRIGHT_FROM : null, 'PLAYWRIGHT_FROM');
  const devDefault = 'D:/Projects2027/lowpoly-game/typora-wt-audit/package.json';
  if (isFile(devDefault)) pushSource(devDefault, 'dev-default(typora-wt-audit，仅存在时尝试)');
  candidates.push({ baseFile: path.join(cwd, 'package.json'), sourceLabel: 'cwd/package.json' });

  const errors = [];
  const loadFrom = (name) => {
    const perBaseErrors = [];
    for (const c of candidates) {
      try {
        const req = createRequire(c.baseFile);
        const mod = req(name);
        return { mod, sourceLabel: c.sourceLabel, baseFile: c.baseFile };
      } catch (err) {
        perBaseErrors.push(`${c.sourceLabel}: ${String(err && err.message ? err.message : err).split('\n')[0]}`);
      }
    }
    errors.push(...perBaseErrors);
    return null;
  };

  let pw = loadFrom('playwright-core') || loadFrom('playwright');
  if (!pw || !pw.mod || !pw.mod.chromium) {
    throw new GateCliError([
      '无法解析 Playwright（playwright-core/playwright 均不可达）。',
      'CI 可执行：npm i --no-save playwright-core，或传入 --playwright-from <package.json 路径或 node_modules 路径>。',
      `已尝试：${errors.join(' | ') || '（无候选）'}`,
    ].join('\n'));
  }
  let pngHit = null;
  for (const c of candidates) {
    try {
      const mod = createRequire(c.baseFile)('pngjs');
      if (mod && mod.PNG && mod.PNG.sync) { pngHit = { mod, sourceLabel: c.sourceLabel }; break; }
    } catch { /* try next */ }
  }
  if (!pngHit) {
    throw new GateCliError('无法解析 pngjs（截图读写依赖）。请从同一依赖根提供 pngjs（--playwright-from 同根解析），或在 cwd 安装 pngjs。');
  }
  return {
    playwright: pw.mod,
    PNG: pngHit.mod.PNG,
    playwrightSource: pw.sourceLabel,
    pngSource: pngHit.sourceLabel,
  };
}

// ---------------------------------------------------------------------------
// 静态服务（只读服务 site-root；逻辑与仓内既有静态服务一致的独立实现）
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav',
  '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8',
};

export function startStaticServer(rootDir) {
  const rootAbs = path.resolve(rootDir);
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }
    let raw = String(req.url || '/');
    const q = raw.indexOf('?');
    if (q !== -1) raw = raw.slice(0, q);
    const hash = raw.indexOf('#');
    if (hash !== -1) raw = raw.slice(0, hash);
    let decoded;
    try { decoded = decodeURIComponent(raw); } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('invalid-uri-encoding');
      return;
    }
    let rel = decoded.replace(/\\/g, '/').replace(/^\/+/, '');
    if (rel === '') rel = 'index.html';
    const norm = path.posix.normalize(rel);
    if (norm.startsWith('..') || norm.includes('/../') || path.posix.isAbsolute(norm)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('path-traversal');
      return;
    }
    const abs = path.resolve(rootAbs, norm);
    if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('outside-root');
      return;
    }
    let filePath = abs;
    try {
      if (isDir(filePath)) filePath = path.join(filePath, 'index.html');
      if (!isFile(filePath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('Not Found');
        return;
      }
      const body = fs.readFileSync(filePath);
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        'Content-Length': String(body.length),
        'Cache-Control': 'no-store',
      });
      if (method === 'HEAD') res.end(); else res.end(body);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(String(err && err.message ? err.message : err));
    }
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      resolvePromise({
        rootDir: rootAbs,
        port,
        url: `http://127.0.0.1:${port}`,
        async close() {
          for (const socket of sockets) { try { socket.destroy(); } catch { /* ignore */ } }
          sockets.clear();
          await new Promise((res2) => server.close(() => res2()));
        },
      });
    });
  });
}

// ---------------------------------------------------------------------------
// 入口解析
export function resolveOriginalEntryRel(siteRoot, gameId) {
  const gameDir = path.join(path.resolve(siteRoot), 'games', gameId);
  const lowpolyPath = path.join(gameDir, 'lowpoly.json');
  if (isFile(lowpolyPath)) {
    try {
      const conf = readJsonLf(lowpolyPath);
      if (conf && typeof conf.entry === 'string' && conf.entry.trim() !== '') {
        return `games/${gameId}/${conf.entry.trim().replace(/^\/+/, '')}`;
      }
    } catch { /* 读不到则继续依次尝试默认入口 */ }
  }
  for (const name of ['game.html', 'index.html']) {
    if (isFile(path.join(gameDir, name))) return `games/${gameId}/${name}`;
  }
  return null;
}

export function resolveAuditEntryRel(gameId) {
  return `audit/${gameId}/index.html`;
}

export function loadGamesJsonMap(siteRoot) {
  const file = path.join(path.resolve(siteRoot), 'games.json');
  if (!isFile(file)) return new Map();
  try {
    const data = readJsonLf(file);
    const list = Array.isArray(data) ? data : (data && Array.isArray(data.games) ? data.games : []);
    const map = new Map();
    for (const g of list) {
      if (g && typeof g.id === 'string') map.set(g.id, g);
    }
    return map;
  } catch {
    return new Map();
  }
}

// ---------------------------------------------------------------------------
// Audit 快照合并（纯函数，供单测钉住回退口径）
function normalizeRectValue(rect) {
  if (Array.isArray(rect) && rect.length >= 4 && rect.slice(0, 4).every((v) => typeof v === 'number' && Number.isFinite(v))) {
    return [rect[0], rect[1], rect[2], rect[3]];
  }
  if (rect && typeof rect === 'object') {
    const x = rect.x; const y = rect.y;
    const w = typeof rect.w === 'number' ? rect.w : rect.width;
    const h = typeof rect.h === 'number' ? rect.h : rect.height;
    if ([x, y, w, h].every((v) => typeof v === 'number' && Number.isFinite(v))) return [x, y, w, h];
  }
  return null;
}

function normalizeRenderedItem(item, defaultSource) {
  if (typeof item === 'string') {
    return { text: normalizeText(item), rect: null, source: defaultSource, occluded: false };
  }
  if (!item || typeof item !== 'object') return { text: null, rect: null, source: defaultSource, occluded: false };
  const source = item.source === 'webgl' || item.source === 'dom' ? item.source : defaultSource;
  return {
    text: normalizeText(item.text),
    rect: normalizeRectValue(item.rect),
    source,
    occluded: item.occluded === true,
  };
}

/**
 * 按 CONTRACT.md 的级序合并 Audit 文本快照：
 * 1 renderedText（严格）> 2a drawnTextRuns/textRuns/drawnTexts（严格）
 * > 2b DOM 可见文字（+drawn 若有，此级实际只在前两级皆无时到达）。
 * 前两级皆无 → degraded=true，snapshotLevel='dom-fallback'。
 */
export function mergeAuditSnapshot(snapshot) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  let items = [];
  let level = 'dom-fallback';
  let degraded = true;
  if (Array.isArray(snap.renderedText)) {
    items = snap.renderedText.map((it) => normalizeRenderedItem(it, 'unknown'));
    level = 'renderedText';
    degraded = false;
  } else {
    const drawn = ['drawnTextRuns', 'textRuns', 'drawnTexts'].map((k) => snap[k]).find((v) => Array.isArray(v));
    if (Array.isArray(drawn)) {
      items = drawn.map((it) => normalizeRenderedItem(it, 'webgl'));
      level = 'drawnTexts';
      degraded = false;
    } else {
      const dom = Array.isArray(snap.domTexts) ? snap.domTexts : [];
      items = dom.map((it) => normalizeRenderedItem(it, 'dom'));
      level = 'dom-fallback';
      degraded = true;
    }
  }
  const unknownSourceCount = items.filter((it) => it.source === 'unknown').length;
  const webglTexts = items.filter((it) => it.source === 'webgl' || it.source === 'unknown');
  return { renderedTexts: items, webglTexts, level, degraded, unknownSourceCount };
}

// ---------------------------------------------------------------------------
// 页面内采集脚本（page.evaluate 传入真函数，不拼字符串动态代码执行）
// 两页共用：可见文本遍历（与任务 A 口径一致）+ CTA 定位
export async function collectVisibleTextsInPage() {
  const TEXT_NORM = (t) => String(t || '').replace(/\s+/g, ' ').trim();
  const isVisible = (el) => {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    let opacity = 1;
    let node = el;
    while (node && node.nodeType === 1) {
      const s = window.getComputedStyle(node);
      const own = Number(s.opacity);
      if (Number.isFinite(own)) opacity *= own;
      node = node.parentElement;
    }
    return opacity > 0.05;
  };
  const rectOfNode = (node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const r = range.getBoundingClientRect();
    return [r.left, r.top, r.width, r.height];
  };
  const texts = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      const tag = parent.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'SVG') return NodeFilter.FILTER_REJECT;
      let anc = parent;
      while (anc) {
        const t = anc.tagName;
        if (t === 'SCRIPT' || t === 'STYLE' || t === 'SVG') return NodeFilter.FILTER_REJECT;
        anc = anc.parentElement;
      }
      const text = TEXT_NORM(node.nodeValue);
      if (text.length === 0) return NodeFilter.FILTER_REJECT;
      if (parent.closest && parent.closest('#floaters, .floater')) return NodeFilter.FILTER_REJECT;
      if (!isVisible(parent)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let current;
  while ((current = walker.nextNode())) {
    const rect = rectOfNode(current);
    if (rect[2] > 1 && rect[3] > 1) {
      texts.push({ text: TEXT_NORM(current.nodeValue), rect });
    }
  }
  // CTA：优先显式文案匹配（归一化去空白后包含），否则第一个可见 button/[role=button]/a.btn
  const CTA_TEXTS = ['开始游戏', '开始对战', '开始奔跑', '开始切水果', '开始练习', '开始闯关', '开始过马路'];
  const buttons = Array.from(document.querySelectorAll('button, [role="button"], a.btn'))
    .filter((el) => isVisible(el))
    .map((el) => {
      const r = el.getBoundingClientRect();
      return { text: TEXT_NORM(el.textContent), rect: [r.left, r.top, r.width, r.height], area: r.width * r.height };
    })
    .filter((b) => b.rect[2] > 1 && b.rect[3] > 1);
  let cta = null;
  for (const preferred of CTA_TEXTS) {
    const hit = buttons.find((b) => b.text.replace(/\s+/g, '') === preferred || b.text.replace(/\s+/g, '').includes(preferred));
    if (hit) { cta = hit; break; }
  }
  if (!cta && buttons.length > 0) cta = buttons[0];
  const ctaInfo = cta
    ? { text: cta.text, rect: cta.rect, center: [cta.rect[0] + cta.rect[2] / 2, cta.rect[1] + cta.rect[3] / 2] }
    : null;
  const canvasMaskRects = Array.from(document.querySelectorAll('canvas'))
    .filter((el) => isVisible(el))
    .map((el) => {
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    })
    .filter((c) => c.w > 1 && c.h > 1);
  return {
    texts,
    cta: ctaInfo,
    canvasMaskRects,
    innerText: document.body ? document.body.innerText || '' : '',
  };
}

// Audit 页快照：读 __auditAdapter 各通道原文（不在页面内做判定，合并逻辑在 Node 侧）。
export async function collectAuditSnapshotInPage() {
  const before = typeof window !== 'undefined' ? window.__auditAdapter : null;
  if (before && before.ready === true && typeof before.refresh === 'function') {
    try { before.refresh(); } catch { /* refresh 异常时仍读当前快照，由硬门如实裁决 */ }
  }
  const TEXT_NORM = (t) => String(t || '').replace(/\s+/g, ' ').trim();
  const isVisible = (el) => {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    let opacity = 1;
    let node = el;
    while (node && node.nodeType === 1) {
      const s = window.getComputedStyle(node);
      const own = Number(s.opacity);
      if (Number.isFinite(own)) opacity *= own;
      node = node.parentElement;
    }
    return opacity > 0.05;
  };
  const domTexts = [];
  if (document.body) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        let anc = parent;
        while (anc) {
          const t = anc.tagName;
          if (t === 'SCRIPT' || t === 'STYLE' || t === 'SVG') return NodeFilter.FILTER_REJECT;
          anc = anc.parentElement;
        }
        if (TEXT_NORM(node.nodeValue).length === 0) return NodeFilter.FILTER_REJECT;
        if (parent.closest && parent.closest('#floaters, .floater')) return NodeFilter.FILTER_REJECT;
        if (!isVisible(parent)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let current;
    while ((current = walker.nextNode())) {
      const range = document.createRange();
      range.selectNodeContents(current);
      const r = range.getBoundingClientRect();
      if (r.width > 1 && r.height > 1) {
        domTexts.push({ text: TEXT_NORM(current.nodeValue), rect: [r.left, r.top, r.width, r.height], source: 'dom' });
      }
    }
  }
  const adapter = window.__auditAdapter || null;
  const adapterKeys = adapter && typeof adapter === 'object' ? Object.keys(adapter) : [];
  return {
    ready: adapter ? adapter.ready : undefined,
    hasAdapter: Boolean(adapter),
    adapterKeys,
    renderedText: adapter && Array.isArray(adapter.renderedText) ? adapter.renderedText : null,
    drawnTextRuns: adapter && Array.isArray(adapter.drawnTextRuns) ? adapter.drawnTextRuns : null,
    textRuns: adapter && Array.isArray(adapter.textRuns) ? adapter.textRuns : null,
    drawnTexts: adapter && Array.isArray(adapter.drawnTexts) ? adapter.drawnTexts : null,
    domTexts,
    innerText: document.body ? document.body.innerText || '' : '',
  };
}

const fingerprintText = (value) => {
  const text = String(value || '');
  let h1 = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h1 ^= text.charCodeAt(i);
    h1 = Math.imul(h1, 0x01000193) >>> 0;
  }
  return { length: text.length, fnv1a32: `0x${h1.toString(16).padStart(8, '0')}` };
};

function sleepMs(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

// ---------------------------------------------------------------------------
// 掩码与 diff 图（pngjs，纯 Node 侧）
export function buildUiPixelMaskRects(badgeRect, width, height, padPx = 24) {
  const pad = Number.isFinite(padPx) && padPx >= 0 ? padPx : 0;
  if (badgeRect && Number.isFinite(badgeRect.x) && Number.isFinite(badgeRect.y)
    && Number(badgeRect.w) > 0 && Number(badgeRect.h) > 0) {
    const x0 = Math.max(0, badgeRect.x - pad);
    const y0 = Math.max(0, badgeRect.y - pad);
    const x1 = Math.min(width, badgeRect.x + badgeRect.w + pad);
    const y1 = Math.min(height, badgeRect.y + badgeRect.h + pad);
    if (x1 > x0 && y1 > y0) return [{ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }];
  }
  return [];
}

export function buildMaskRects(canvasMaskRects, width, height) {
  const rects = [];
  for (const c of Array.isArray(canvasMaskRects) ? canvasMaskRects : []) {
    if (c && typeof c.x === 'number') rects.push({ x: c.x, y: c.y, w: c.w, h: c.h });
    else if (Array.isArray(c)) rects.push({ x: c[0], y: c[1], w: c[2], h: c[3] });
  }
  rects.push({
    x: width - AUDIT_BADGE_SIZE.width,
    y: height - AUDIT_BADGE_SIZE.height,
    w: AUDIT_BADGE_SIZE.width,
    h: AUDIT_BADGE_SIZE.height,
  });
  return rects;
}

export function maskedPixelCount(width, height, maskRects) {
  const clipped = [];
  for (const r of maskRects || []) {
    const x0 = Math.max(0, Math.floor(r.x));
    const y0 = Math.max(0, Math.floor(r.y));
    const x1 = Math.min(width, Math.ceil(r.x + r.w));
    const y1 = Math.min(height, Math.ceil(r.y + r.h));
    if (x1 > x0 && y1 > y0) clipped.push({ x0, y0, x1, y1 });
  }
  clipped.sort((a, b) => (a.y0 - b.y0) || (a.x0 - b.x0));
  let covered = 0;
  const coverage = [];
  for (const rect of clipped) {
    let added = 0;
    for (let y = rect.y0; y < rect.y1; y += 1) {
      let runStart = -1;
      for (let x = rect.x0; x <= rect.x1; x += 1) {
        const inside = x < rect.x1 && coverage.some((c) => c.y === y && x >= c.x0 && x < c.x1);
        if (!inside && runStart === -1) runStart = x;
        if ((inside || x === rect.x1) && runStart !== -1) {
          added += x - runStart;
          coverage.push({ y, x0: runStart, x1: x });
          runStart = -1;
        }
      }
    }
    covered += added;
  }
  return { maskedPixels: covered, comparablePixels: width * height - covered };
}

export function buildDiffMaskPng(PNG, original, audit, diffResult) {
  const { width, height } = diffResult;
  const png = new PNG({ width, height });
  const mask = diffResult.diffMask;
  const data = png.data;
  for (let i = 0; i < width * height; i += 1) {
    const o = i * 4;
    if (mask[i]) {
      data[o] = 255; data[o + 1] = 40; data[o + 2] = 40; data[o + 3] = 255;
    } else {
      const base = audit && audit.data ? audit.data[o] : 255;
      data[o] = base; data[o + 1] = base; data[o + 2] = base; data[o + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

export function buildCompareSheet(PNG, pairs) {
  const list = (pairs || []).filter((p) => p && p.left && p.right);
  if (list.length === 0) return null;
  const first = list[0].left;
  const halfW = Math.max(1, Math.round(first.width / 2));
  const halfH = Math.max(1, Math.round(first.height / 2));
  const cols = Math.min(3, list.length);
  const rows = Math.ceil(list.length / cols);
  const gap = 8;
  const labelH = 24;
  const pairW = halfW * 2 + 8;
  const pairH = labelH + halfH;
  const sheetW = gap + cols * (pairW + gap);
  const sheetH = gap + rows * (pairH + gap);
  const png = new PNG({ width: sheetW, height: sheetH });
  const data = png.data;
  const fillRect = (x0, y0, w, h, r, g, b) => {
    for (let y = y0; y < y0 + h; y += 1) {
      if (y < 0 || y >= sheetH) continue;
      for (let x = x0; x < x0 + w; x += 1) {
        if (x < 0 || x >= sheetW) continue;
        const o = (y * sheetW + x) * 4;
        data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = 255;
      }
    }
  };
  fillRect(0, 0, sheetW, sheetH, 24, 24, 28);
  list.forEach((pair, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const ox = gap + col * (pairW + gap);
    const oy = gap + row * (pairH + gap);
    fillRect(ox, oy, halfW, labelH, 60, 60, 68);
    fillRect(ox + halfW + 8, oy, halfW, labelH, 30, 130, 160);
    const blitScaled = (src, dx, dy, dstW, dstH) => {
      if (!src || !src.data || !(src.width > 0) || !(src.height > 0)) return;
      for (let y = 0; y < dstH; y += 1) {
        const sy = Math.min(src.height - 1, Math.floor((y * src.height) / dstH));
        for (let x = 0; x < dstW; x += 1) {
          const sx = Math.min(src.width - 1, Math.floor((x * src.width) / dstW));
          const so = (sy * src.width + sx) * 4;
          const do2 = ((dy + y) * sheetW + (dx + x)) * 4;
          data[do2] = src.data[so]; data[do2 + 1] = src.data[so + 1];
          data[do2 + 2] = src.data[so + 2]; data[do2 + 3] = 255;
        }
      }
    };
    blitScaled(pair.left, ox, oy + labelH, halfW, halfH);
    blitScaled(pair.right, ox + halfW + 8, oy + labelH, halfW, halfH);
    fillRect(ox + halfW + 2, oy + labelH, 4, halfH, 240, 200, 60);
  });
  return PNG.sync.write(png);
}

// ---------------------------------------------------------------------------
// 单 case 采集编排
export async function hideOriginalCanvasesForUiShotInPage() {
  const saved = [];
  const seen = new Set();
  const hideOne = (el) => {
    if (!el || seen.has(el)) return;
    seen.add(el);
    saved.push({
      el,
      value: el.style.getPropertyValue('visibility'),
      priority: el.style.getPropertyPriority('visibility'),
    });
    el.style.setProperty('visibility', 'hidden', 'important');
  };
  for (const c of Array.from(document.querySelectorAll('canvas'))) {
    const z = Number(window.getComputedStyle(c).zIndex);
    if ((Number.isFinite(z) && z >= 2147483000) || c.id === 'audit-ui-canvas') continue;
    hideOne(c);
  }
  for (const f of Array.from(document.querySelectorAll('#floaters, .floater'))) {
    hideOne(f);
  }
  window.__vrSavedVis = saved;
  return saved.length;
}

export async function restoreOriginalCanvasesAfterUiShotInPage() {
  const saved = Array.isArray(window.__vrSavedVis) ? window.__vrSavedVis : [];
  for (const item of saved) {
    if (!item || !item.el) continue;
    if (item.value) item.el.style.setProperty('visibility', item.value, item.priority || '');
    else item.el.style.removeProperty('visibility');
  }
  try { delete window.__vrSavedVis; } catch { window.__vrSavedVis = undefined; }
  return saved.length;
}

export async function collectAuditBadgeRectInPage() {
  const badge = document.getElementById('audit-ui-badge');
  if (!badge) return null;
  const r = badge.getBoundingClientRect();
  if (!(r.width > 0) || !(r.height > 0)) return null;
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}

export async function collectAuditBadgeClickableInPage() {
  const badge = document.getElementById('audit-ui-badge');
  if (!badge) return { badgeClickable: false, reason: 'badge 不存在', hitTag: null };
  const link = badge.querySelector('a') || badge;
  const r = link.getBoundingClientRect();
  if (!(r.width > 0 && r.height > 0)) return { badgeClickable: false, reason: '链接尺寸为 0', hitTag: null };
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  const pe = window.getComputedStyle(link).pointerEvents;
  const ok = Boolean(hit && (link === hit || link.contains(hit)) && pe !== 'none');
  return { badgeClickable: ok, hitTag: hit ? hit.tagName : null };
}

async function waitForScreenshotTimeline(page) {
  await page.waitForFunction((ms) => performance.now() >= ms, SCREENSHOT_TIMELINE_MS, { timeout: 15000 }).catch(() => {});
}

async function captureUiScreenshot(page) {
  await page.evaluate(hideOriginalCanvasesForUiShotInPage);
  try {
    return await page.screenshot({ type: 'png' });
  } finally {
    await page.evaluate(restoreOriginalCanvasesAfterUiShotInPage);
  }
}

function attachPageErrorCollector(page) {
  const errors = [];
  const onError = (err) => { errors.push(String(err && err.message ? err.message : err)); };
  page.on('pageerror', onError);
  return { errors, detach() { try { page.off('pageerror', onError); } catch { /* ignore */ } } };
}

async function collectOriginal(browser, cfg, viewport, caseDir) {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: 1,
  });
  await installDeterministicRandom(context);
  let page = null;
  let detach = () => {};
  let collected = { errors: [], detach: () => {} };
  try {
    page = await context.newPage();
    collected = attachPageErrorCollector(page);
    detach = collected.detach;
    await page.goto(cfg.originalUrl, { waitUntil: 'load', timeout: NAV_TIMEOUT_MS });
    await waitForScreenshotTimeline(page);
    const snapshot = await page.evaluate(collectVisibleTextsInPage);
    const shot = await page.screenshot({ type: 'png' });
    // 原版侧口径与 Audit 侧 adapterKind 无关：overlay 路径的像素差需要 UI 截图，
    // AIR1 路径整页对拍需要原版整页 (已在上方 shot)。两侧 uiScreenshot 在 runGate 按需消费，
    // 原版不因 Audit 是 AIR1 而被改口径（整页截图两边都不隐藏 canvas，见 CONTRACT §6.3）。
    const uiShot = await captureUiScreenshot(page);
    fs.mkdirSync(caseDir, { recursive: true });
    fs.writeFileSync(path.join(caseDir, 'original.png'), shot);
    fs.writeFileSync(path.join(caseDir, 'original-ui.png'), uiShot);
    detach();
    return {
      snapshot,
      screenshot: shot,
      uiScreenshot: uiShot,
      pageErrors: collected.errors.slice(),
    };
  } finally {
    detach();
    await context.close().catch(() => {});
  }
}

async function collectAudit(browser, cfg, viewport, caseDir) {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: 1,
  });
  await installDeterministicRandom(context);
  let page = null;
  let detach = () => {};
  try {
    page = await context.newPage();
    const collected = attachPageErrorCollector(page);
    detach = collected.detach;
    await page.goto(cfg.auditUrl, { waitUntil: 'load', timeout: NAV_TIMEOUT_MS });
    let bootError = null;
    let bootTimedOut = false;
    try {
      await page.waitForFunction(
        () => Boolean(window.__auditAdapter) && window.__auditAdapter.ready === true,
        null,
        { timeout: cfg.bootTimeoutMs },
      );
    } catch {
      bootTimedOut = true;
      bootError = `等待 window.__auditAdapter.ready 超时 ${cfg.bootTimeoutMs}ms（页面未暴露 ready 或 ready 恒非 true）`;
    }
    await waitForScreenshotTimeline(page);
    // AIR1 终态页：kind/schema/dataset/error 与 renderedText 一并采集（零 DOM UI，
    // 不查 DOM 文本）；旧 overlay 页该探针只多读几个字段，.snapshot 仍走旧采集器。
    const air1Snapshot = await page.evaluate(collectAir1SnapshotInPage).catch(() => null);
    const classified = classifyAdapterKind(air1Snapshot || {});
    const isAir1 = classified.adapterKind === 'air1';
    if (isAir1 && !bootError) {
      const bootCheck = evaluateAir1Boot(air1Snapshot, { timedOut: bootTimedOut });
      if (bootCheck.bootError) bootError = bootCheck.bootError;
    }
    const snapshot = await page.evaluate(collectAuditSnapshotInPage);
    // 旧路径口径以 snapshot 为准（K4 级序/drawnTexts 回退不变）。AIR1 路径下 snapshot.renderedText
    // 与 air1Snapshot.renderedText 同源（同一 __auditAdapter），但文本判定走 deriveAir1TextEvidence
    // 只认 renderedText，绝不读 snapshot.domTexts。
    const shot = await page.screenshot({ type: 'png' });
    let uiShot = null;
    if (!isAir1) {
      // 旧 overlay：隐藏原游戏 canvas 后的 UI 截图（AIR1 页整页只有 #air-canvas，禁止此步）。
      uiShot = await captureUiScreenshot(page);
    }
    const badgeRect = isAir1 ? null : await page.evaluate(collectAuditBadgeRectInPage).catch(() => null);
    const badgeClickInfo = isAir1
      ? { badgeClickable: false, hitTag: null }
      : await page.evaluate(collectAuditBadgeClickableInPage).catch(() => ({ badgeClickable: false, hitTag: null }));
    fs.mkdirSync(caseDir, { recursive: true });
    fs.writeFileSync(path.join(caseDir, 'audit.png'), shot);
    if (uiShot) fs.writeFileSync(path.join(caseDir, 'audit-ui.png'), uiShot);
    detach();
    return {
      snapshot,
      air1Snapshot,
      adapterKind: classified.adapterKind,
      adapterKindRaw: classified.kind,
      adapterSchema: classified.schema,
      screenshot: shot,
      uiScreenshot: uiShot,
      badgeRect,
      badgeClickable: badgeClickInfo ? badgeClickInfo.badgeClickable !== false : false,
      badgeClickHitTag: badgeClickInfo ? (badgeClickInfo.hitTag || null) : null,
      bootError,
      bootTimedOut,
      pageErrors: collected.errors.slice(),
    };
  } finally {
    detach();
    await context.close().catch(() => {});
  }
}

export function buildClickCandidatePoints(rect, insetRatio = 0.12) {
  if (!rect || !(Number(rect.width) > 0) || !(Number(rect.height) > 0)) return [];
  const left = Number(rect.x);
  const top = Number(rect.y);
  const width = Number(rect.width);
  const height = Number(rect.height);
  const points = [{ x: left + width / 2, y: top + height / 2 }];
  const insetX = width * insetRatio;
  const insetY = height * insetRatio;
  for (const fx of [0, 0.5, 1]) {
    for (const fy of [0, 0.5, 1]) {
      const x = left + insetX + (width - 2 * insetX) * fx;
      const y = top + insetY + (height - 2 * insetY) * fy;
      if (!points.some((p) => Math.abs(p.x - x) < 1e-6 && Math.abs(p.y - y) < 1e-6)) {
        points.push({ x, y });
      }
    }
  }
  return points;
}

export function filterClickablePoints(points, hitFn) {
  const list = Array.isArray(points) ? points : [];
  const isHit = typeof hitFn === 'function' ? hitFn : () => false;
  for (const pt of list) {
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
    if (isHit(pt) === true) return pt;
  }
  return null;
}

function clickablePointInPage(sel) {
  const describe = (node) => {
    if (!node) return 'null';
    const tag = String(node.tagName || node.nodeName || 'unknown').toLowerCase();
    const id = node.id ? `#${node.id}` : '';
    const rawClass = typeof node.className === 'string'
      ? node.className
      : (node.classList ? Array.from(node.classList).join(' ') : '');
    const cls = rawClass ? `.${rawClass.trim().split(/\s+/).slice(0, 3).join('.')}` : '';
    return `${tag}${id}${cls}`.slice(0, 120);
  };
  let el = null;
  try {
    el = document.querySelector(sel);
  } catch {
    return { found: false, blockedBy: null, reason: 'selector-invalid' };
  }
  if (!el) return { found: false, blockedBy: null, reason: 'element-missing' };
  if (el.disabled) return { found: false, blockedBy: describe(el), reason: 'element-disabled' };
  if (typeof el.closest === 'function' && el.closest('[inert]')) {
    return { found: false, blockedBy: describe(el.closest('[inert]')), reason: 'inert-ancestor' };
  }
  const cs = window.getComputedStyle(el);
  if (el.hidden || !cs || cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0.01) {
    return { found: false, blockedBy: null, reason: 'element-not-visible' };
  }
  let cur = el.parentElement;
  let guard = 0;
  while (cur && guard < 200) {
    guard += 1;
    if (cur.hidden) return { found: false, blockedBy: describe(cur), reason: 'ancestor-hidden' };
    const acs = window.getComputedStyle(cur);
    if (acs && (acs.display === 'none' || acs.visibility === 'hidden')) {
      return { found: false, blockedBy: describe(cur), reason: 'ancestor-hidden' };
    }
    if (cur === document.body || cur === document.documentElement) break;
    cur = cur.parentElement;
  }
  const r = el.getBoundingClientRect();
  if (!(r.width > 0 && r.height > 0)) return { found: false, blockedBy: null, reason: 'empty-rect' };

  const points = [{ x: r.x + r.width / 2, y: r.y + r.height / 2 }];
  const insetX = r.width * 0.12;
  const insetY = r.height * 0.12;
  for (const fx of [0, 0.5, 1]) {
    for (const fy of [0, 0.5, 1]) {
      const x = r.x + insetX + (r.width - 2 * insetX) * fx;
      const y = r.y + insetY + (r.height - 2 * insetY) * fy;
      if (!points.some((p) => Math.abs(p.x - x) < 1e-6 && Math.abs(p.y - y) < 1e-6)) {
        points.push({ x, y });
      }
    }
  }
  const isTargetHit = (hit) => Boolean(hit && (hit === el || (typeof el.contains === 'function' && el.contains(hit))));
  let firstBlocker = null;
  for (const pt of points) {
    const hit = document.elementFromPoint(pt.x, pt.y);
    if (isTargetHit(hit)) return { found: true, x: pt.x, y: pt.y, blockedBy: null };
    if (!firstBlocker && hit) firstBlocker = describe(hit);
  }
  return { found: false, blockedBy: firstBlocker, reason: 'all-candidates-occluded' };
}

function elementCenterInPage(sel) {
  const hit = clickablePointInPage(sel);
  return hit && hit.found ? { x: hit.x, y: hit.y } : null;
}

function elementEnabledInPage(sel) {
  try {
    const el = document.querySelector(sel);
    return Boolean(el) && !el.disabled && !(typeof el.closest === 'function' && el.closest('[inert]'));
  } catch {
    return false;
  }
}

export function renderedTextSignature(renderedText) {
  const list = Array.isArray(renderedText) ? renderedText : [];
  return list
    .map((it) => (it && typeof it.text === 'string' ? it.text.replace(/\s+/g, '') : ''))
    .filter(Boolean)
    .sort()
    .join('|');
}

/**
 * AIR1 flow：零 DOM UI 页无法用 selector 点击。方案（合同 §6.4）：
 * 按 flow-cases 每步的 text（或 selector 启发式，见 resolveFlowStepText）在
 * __auditAdapter.renderedText 中找目标文案 rect 中心，用 page.mouse.click 真实点击 canvas；
 * 点击前后 renderedText 签名必须变化，且（若 flowCase/expectText 有后续文案）后续文案须出现，
 * 且点击后新增 pageerror=0。任一步无法映射 → notApplicable 并写入 reason，flowPass=false，
 * 绝不伪造通过。optional 步找不到文案时跳过（与旧 DOM optional 口径一致）。
 * 不调用 waitSelector/enabled/expectInBrowser 的 DOM 查询（零 DOM UI 页必然查不到）。
 */
export async function runAir1GameFlow(browser, cfg, flowCase, gameId, pageSetup = null) {
  const targetUrl = cfg.url || cfg.auditUrl || cfg.originalUrl || null;
  const result = {
    flowPass: false,
    stepsRun: 0,
    stepsTotal: flowCase && Array.isArray(flowCase.steps) ? flowCase.steps.length : 0,
    reason: null,
    failed: [],
    pageErrorsAfterClick: 0,
    adapterKind: 'air1',
    notApplicable: false,
    steps: [],
  };
  if (!flowCase || !Array.isArray(flowCase.steps) || !flowCase.expect) {
    result.reason = `游戏 ${gameId} 缺少 FLOW_CASES 用例定义（fail-closed）`;
    result.failed.push('flow-case-missing');
    result.notApplicable = true;
    return result;
  }
  if (!targetUrl) {
    result.reason = `游戏 ${gameId} flow 目标 URL 为空`;
    result.failed.push('target-url-missing');
    result.notApplicable = true;
    return result;
  }
  const context = await browser.newContext({
    viewport: { width: FLOW_VIEWPORT.width, height: FLOW_VIEWPORT.height },
    deviceScaleFactor: 1,
  });
  await installDeterministicRandom(context);
  if (pageSetup && typeof pageSetup === 'function') {
    try { await pageSetup(context); } catch { /* 注入失败由后续 boot 判定如实 fail */ }
  }
  let page = null;
  let detach = () => {};
  let collected = { errors: [], detach: () => {} };
  let errorsBefore = 0;
  try {
    page = await context.newPage();
    collected = attachPageErrorCollector(page);
    detach = collected.detach;
    await page.goto(targetUrl, { waitUntil: 'load', timeout: NAV_TIMEOUT_MS });
    await page.waitForFunction(
      () => Boolean(window.__auditAdapter) && window.__auditAdapter.ready === true,
      null,
      { timeout: cfg.bootTimeoutMs || 25000 },
    );
    await page.waitForTimeout(500);
    errorsBefore = collected.errors.length;

    const expectText = resolveFlowExpectText(flowCase);
    result.expectText = expectText;
    for (let index = 0; index < flowCase.steps.length; index += 1) {
      const step = flowCase.steps[index];
      const targetText = resolveFlowStepText(step);
      const stepRecord = { step: index + 1, selector: step.selector || null, text: targetText, clicked: false };
      result.steps.push(stepRecord);
      if (!targetText) {
        if (step.optional) { stepRecord.skipped = true; continue; }
        result.notApplicable = true;
        result.failed.push(`step${index + 1}-unmapped`);
        throw new Error(`第 ${index + 1} 步无法映射 AIR1 文案（selector=${step.selector} 无 text 字段且无启发式命中），notApplicable`);
      }
      const beforeSnap = await page.evaluate(collectAir1SnapshotInPage).catch(() => null);
      const beforeSig = renderedTextSignature(beforeSnap && beforeSnap.renderedText);
      const hit = await page.evaluate(findAir1ClickPointInPage, targetText).catch(() => null);
      if (!hit || !Number.isFinite(hit.x) || !Number.isFinite(hit.y)) {
        if (step.optional) { stepRecord.skipped = true; continue; }
        throw new Error(`第 ${index + 1} 步文案「${targetText}」未在 renderedText 中找到可点击 rect，未执行点击`);
      }
      stepRecord.clicked = true;
      stepRecord.click = { x: hit.x, y: hit.y, text: hit.text };
      await page.mouse.click(hit.x, hit.y);
      result.stepsRun += 1;
      await page.waitForTimeout(350);
      // 点击后 renderedText 必须变化（签名不同）；签名相同 = 点击未生效。
      let afterSig = beforeSig;
      try {
        const afterSnap = await page.evaluate(collectAir1SnapshotInPage);
        afterSig = renderedTextSignature(afterSnap && afterSnap.renderedText);
      } catch { /* 读不到后续快照按签名未变判 fail */ }
      stepRecord.changed = afterSig !== beforeSig;
      if (!stepRecord.changed && !step.optional) {
        throw new Error(`第 ${index + 1} 步点击「${targetText}」后 renderedText 签名未变化（点击未生效或页面未响应）`);
      }
    }

    result.pageErrorsAfterClick = collected.errors.length - errorsBefore;
    if (expectText) {
      let saw = false;
      try {
        await page.waitForFunction(
          air1ExpectTextInPage,
          { text: expectText, forWait: true },
          { timeout: 15000 },
        );
        saw = true;
      } catch {
        saw = false;
      }
      if (!saw) {
        const probe = await page.evaluate(air1ExpectTextInPage, { text: expectText }).catch(() => ({ ok: false }));
        saw = Boolean(probe && probe.ok === true);
      }
      result.expectTextSeen = saw;
      if (!saw) result.failed.push(`expectText:${expectText}`);
    } else {
      result.expectTextSeen = null;
    }
    result.pageErrorsAfterClick = collected.errors.length - errorsBefore;
    result.flowPass = result.failed.length === 0 && result.pageErrorsAfterClick === 0 && !result.notApplicable;
    if (!result.flowPass) {
      const parts = [];
      if (result.failed.length > 0) parts.push(`AIR1 flow 断言未满足: ${result.failed.join(', ')}`);
      if (result.pageErrorsAfterClick > 0) parts.push(`点击后新增 pageerror ${result.pageErrorsAfterClick} 个: ${collected.errors.slice(errorsBefore, errorsBefore + 3).join(' | ')}`);
      result.reason = parts.join('；') || 'AIR1 flow 未通过';
    } else {
      result.reason = null;
    }
    detach();
    return result;
  } catch (err) {
    result.flowPass = false;
    const msg = String(err && err.message ? err.message : err);
    result.reason = result.reason ? `${result.reason}；${msg}` : msg;
    result.pageErrorsAfterClick = Math.max(0, collected.errors.length - errorsBefore);
    if (result.pageErrorsAfterClick > 0) {
      result.reason += `；点击后新增 pageerror ${result.pageErrorsAfterClick} 个: ${collected.errors.slice(errorsBefore, errorsBefore + 3).join(' | ')}`;
    }
    return result;
  } finally {
    detach();
    await context.close().catch(() => {});
  }
}

export async function runGameFlow(browser, cfg, flowCase, gameId) {
  const targetUrl = cfg.url || cfg.auditUrl || cfg.originalUrl || null;
  const result = {
    flowPass: false,
    stepsRun: 0,
    stepsTotal: flowCase && Array.isArray(flowCase.steps) ? flowCase.steps.length : 0,
    reason: null,
    failed: [],
    pageErrorsAfterClick: 0,
  };
  if (!flowCase || !Array.isArray(flowCase.steps) || !flowCase.expect) {
    result.reason = `游戏 ${gameId} 缺少 FLOW_CASES 用例定义（fail-closed）`;
    result.failed.push('flow-case-missing');
    return result;
  }
  if (!targetUrl) {
    result.reason = `游戏 ${gameId} flow 目标 URL 为空`;
    result.failed.push('target-url-missing');
    return result;
  }
  const context = await browser.newContext({
    viewport: { width: FLOW_VIEWPORT.width, height: FLOW_VIEWPORT.height },
    deviceScaleFactor: 1,
  });
  await installDeterministicRandom(context);
  let page = null;
  let detach = () => {};
  let collected = { errors: [], detach: () => {} };
  let errorsBefore = 0;
  try {
    page = await context.newPage();
    collected = attachPageErrorCollector(page);
    detach = collected.detach;
    await page.goto(targetUrl, { waitUntil: 'load', timeout: NAV_TIMEOUT_MS });
    if (cfg.waitAdapterReady !== false) {
      await page.waitForFunction(
        () => Boolean(window.__auditAdapter) && window.__auditAdapter.ready === true,
        null,
        { timeout: cfg.bootTimeoutMs || 25000 },
      );
    } else {
      await page.waitForTimeout(ORIGINAL_WAIT_MS);
    }
    await page.waitForTimeout(500);
    errorsBefore = collected.errors.length;

    for (let index = 0; index < flowCase.steps.length; index += 1) {
      const step = flowCase.steps[index];
      const timeout = step.optional ? 3000 : 15000;
      if (step.waitSelector) {
        const handle = await page.waitForSelector(step.waitSelector, { state: 'visible', timeout }).catch(() => null);
        if (!handle && step.optional) continue;
        if (!handle) {
          throw new Error(`第 ${index + 1} 步前置 waitSelector ${step.waitSelector} 在 ${timeout}ms 内不可见`);
        }
      }
      if (step.enabled === true) {
        const enabledOk = await page.waitForFunction(elementEnabledInPage, step.selector, { timeout }).catch(() => null);
        if (!enabledOk && step.optional) continue;
        if (!enabledOk) {
          throw new Error(`第 ${index + 1} 步 ${step.selector} 在 ${timeout}ms 内未启用（disabled）`);
        }
      }
      const hit = await page.evaluate(clickablePointInPage, step.selector);
      if (!hit || hit.found !== true || !Number.isFinite(hit.x) || !Number.isFinite(hit.y)) {
        if (step.optional) continue;
        const detail = hit && hit.blockedBy
          ? `被 ${hit.blockedBy} 遮挡/拦截（${hit.reason || 'unclickable'}）`
          : `不可点击（${(hit && hit.reason) || '元素不存在或不可见'}）`;
        throw new Error(`第 ${index + 1} 步 ${step.selector} ${detail}，未执行鼠标点击`);
      }
      await page.mouse.click(hit.x, hit.y);
      result.stepsRun += 1;
      await page.waitForTimeout(350);
    }

    result.pageErrorsAfterClick = collected.errors.length - errorsBefore;
    try {
      await page.waitForFunction(
        expectInBrowser,
        { condition: flowCase, expect: flowCase.expect, forWait: true },
        { timeout: 15000 },
      );
    } catch (waitErr) {
      result.reason = String(waitErr && waitErr.message ? waitErr.message : waitErr).split('\n')[0];
    }
    const expectResult = await page.evaluate(expectInBrowser, { condition: flowCase, expect: flowCase.expect });
    result.failed = Array.isArray(expectResult.failed) ? Array.from(expectResult.failed) : [];
    result.pageErrorsAfterClick = collected.errors.length - errorsBefore;
    result.flowPass = expectResult.ok === true && result.pageErrorsAfterClick === 0;
    if (!result.flowPass) {
      const parts = [];
      if (expectResult.ok !== true) parts.push(`flow 断言未满足: ${result.failed.join(', ') || result.reason || '未知'}`);
      else if (result.reason) parts.push(result.reason);
      if (result.pageErrorsAfterClick > 0) parts.push(`点击后新增 pageerror ${result.pageErrorsAfterClick} 个: ${collected.errors.slice(errorsBefore, errorsBefore + 3).join(' | ')}`);
      result.reason = parts.join('；') || 'flow 未通过';
    } else {
      result.reason = null;
    }
    detach();
    return result;
  } catch (err) {
    result.flowPass = false;
    const msg = String(err && err.message ? err.message : err);
    result.reason = result.reason ? `${result.reason}；${msg}` : msg;
    result.pageErrorsAfterClick = Math.max(0, collected.errors.length - errorsBefore);
    if (page) {
      try {
        const state = await page.evaluate(expectInBrowser, { condition: flowCase, expect: flowCase.expect });
        if (state && Array.isArray(state.failed)) result.failed = Array.from(state.failed);
      } catch { /* 页面已崩溃或关闭时保留已记录 failed */ }
      if (result.pageErrorsAfterClick > 0) {
        result.reason += `；点击后新增 pageerror ${result.pageErrorsAfterClick} 个: ${collected.errors.slice(errorsBefore, errorsBefore + 3).join(' | ')}`;
      }
    }
    return result;
  } finally {
    detach();
    await context.close().catch(() => {});
  }
}

export function buildFlowSummary(flowResults, expectedGameIds) {
  const ids = Array.isArray(expectedGameIds) ? expectedGameIds : [];
  const list = Array.isArray(flowResults) ? flowResults : [];
  const flowsTotal = ids.length;
  const flowsPassed = ids.filter((id) => list.some((r) => r && r.game === id && r.flowPass === true)).length;
  return {
    flowsTotal,
    flowsPassed,
    pass: flowsTotal > 0 && flowsPassed === flowsTotal,
  };
}

export function resolveFlowOriginalUrl(serverUrl, siteRoot, gameId, gamesJsonMap) {
  const rel = resolveOriginalEntryRel(siteRoot, gameId);
  if (rel) return `${serverUrl}/${rel}`;
  const info = gamesJsonMap && gamesJsonMap.get ? gamesJsonMap.get(gameId) : null;
  const fallback = info && typeof info.entry === 'string' && info.entry.trim() ? info.entry.trim().replace(/^\/+/, '') : null;
  if (fallback) return `${serverUrl}/games/${gameId}/${fallback}`;
  return null;
}

async function runHubSwitchSmoke(browser, cfg, siteRoot) {
  const result = {
    siteUrl: `${cfg.baseUrl}/index.html#/game/${cfg.firstGame}`,
    switchFound: false,
    switchTextHasAudit: false,
    switchText: null,
    switchedToAudit: false,
    auditLoaded: false,
    switchedBackToOriginal: false,
    error: null,
  };
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
  });
  let page = null;
  let detach = () => {};
  try {
    page = await context.newPage();
    const collected = attachPageErrorCollector(page);
    detach = collected.detach;
    await page.goto(result.siteUrl, { waitUntil: 'load', timeout: NAV_TIMEOUT_MS });
    await page.waitForTimeout(1500);
    const switchInfo = await page.evaluate(() => {
      const el = document.querySelector('#player-switch');
      if (!el) return { found: false, text: null };
      return { found: true, text: (el.textContent || '').replace(/\s+/g, ' ').trim() };
    });
    result.switchFound = switchInfo.found;
    result.switchText = switchInfo.text;
    result.switchTextHasAudit = Boolean(switchInfo.text && switchInfo.text.includes('Audit'));
    if (!switchInfo.found) {
      result.error = 'hub 页未找到 #player-switch';
      detach();
      return result;
    }
    await page.click('#player-switch');
    await page.waitForTimeout(2500);
    const afterAudit = await page.evaluate(() => {
      const frame = document.querySelector('iframe');
      const src = frame ? frame.src || '' : '';
      return { src, isAudit: src.includes('/audit/') };
    });
    result.switchedToAudit = afterAudit.isAudit;
    result.auditLoaded = false;
    // iframe 内 __auditAdapter.ready 或为真页面（标题/正文非空）
    try {
      const frames = page.frames();
      const gameFrame = frames.find((f) => f.url().includes('/audit/')) || frames[frames.length - 1];
      if (gameFrame) {
        const probe = await gameFrame.evaluate(() => {
          const adapterReady = Boolean(window.__auditAdapter && window.__auditAdapter.ready === true);
          const hasText = Boolean(document.body && (document.body.innerText || '').trim().length > 0);
          return { adapterReady, hasText };
        }).catch(() => ({ adapterReady: false, hasText: false }));
        result.auditLoaded = Boolean(probe.adapterReady || probe.hasText);
      }
    } catch { /* 已在上方记录 false */ }
    await page.click('#player-switch');
    await page.waitForTimeout(2000);
    const afterBack = await page.evaluate(() => {
      const frame = document.querySelector('iframe');
      const src = frame ? frame.src || '' : '';
      return { src, isOriginal: !src.includes('/audit/') && src.length > 0 };
    });
    result.switchedBackToOriginal = afterBack.isOriginal;
    if (collected.errors.length > 0) {
      result.error = `hub smoke 期间 pageerror ${collected.errors.length} 个: ${collected.errors.slice(0, 3).join(' | ')}`;
    }
    detach();
    return result;
  } catch (err) {
    result.error = String(err && err.message ? err.message : err);
    return result;
  } finally {
    detach();
    await context.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 主流程
export async function runGate(options) {
  const args = options.args;
  const cwd = options.cwd || process.cwd();
  const siteRoot = path.resolve(cwd, args.siteRoot);
  const outDir = resolveOutDir(args.out, cwd);
  const gamesJson = loadGamesJsonMap(siteRoot);
  const thresholdsPack = resolveGateThresholds({});
  const thresholds = thresholdsPack.thresholds;
  const limitations = [
    '像素与文本指标来自本机 Chrome 采集窗口（windowValid=false），非正式干净窗；阈值为初版，实测基线收敛后再收紧。',
    `像素比对改用 ${PIXEL_SOURCE_NOTE}：两边均在 performance.now()>=${SCREENSHOT_TIMELINE_MS}ms 对齐时间轴截完整带 3D 背景的 original.png/audit.png（供人审与 compare-sheet）后，再同法临时 visibility:hidden 原游戏 canvas（跳过 zIndex>=2147483000 或 id=audit-ui-canvas 的覆盖层 canvas）与 #floaters/.floater 截 original-ui.png/audit-ui.png 并立即恢复原 visibility；布局不动，像素差只遮 Audit 右下角 #audit-ui-badge 实际 rect（不存在则不遮）。canvasMaskRects 仅留档参考，不再作为像素掩码。可比像素面积占比 comparableRatio < ${MIN_COMPARABLE_AREA_RATIO} 为硬失败（非 warn），杜绝全屏掩码空门假绿。`,
    '未暴露 window.__auditAdapter.renderedText 时回退 DOM 可见文字/drawnTexts，标 degradedSnapshot=true 且三项文本硬检查 unverified（除非显式 --allow-degraded-snapshot）。',
    RANDOM_SEED_NOTE + '（原版、Audit 与 flow 页面 context 在 goto 前注入同一 mulberry32 序列）。',
    FLOATER_EXCLUDE_NOTE + '（#floaters 容器或 .floater 元素内由 rAF 推进、存活约 780ms 的瞬时伤害数字不参与 sourceTexts 与降级 DOM 文本采样；recallMin 等阈值不变）。',
    '交互门已替换为 FLOW_CASES 逐款已核实点击流程（M496 实测选择器 + 状态断言，fail-closed）：每款在 1280x800 独立 context 跑一次 Audit flow，点击前用 elementFromPoint 在几何中心与内缩 12% 的 3x3 网格候选点中选首个命中目标/子孙的未遮挡点（全遮挡不点击并写明遮挡元素），可见性沿祖先链检查 hidden/display/visibility，summary.pass 额外要求 flowsPassed === flowsTotal。',
    'renderedText 项带 occluded:true 表示中心被无关不透明覆盖层遮挡，仅豁免文字重叠几何假阳性（recall 仍照常要求其出现，阈值不放宽）。',
    'AIR1 终态适配页（kind=air1-webgl2）走独立口径：boot 核 dataset.auditAdapterState=ready/schema=audit-air1-adapter/1/__auditAdapter.error，文本只认 renderedText（全部纳入编造拦截，空 renderedText fail-closed，禁止 DOM 降级），像素用整页帧对拍 tol24（禁止隐藏 canvas，原版整页亦不隐藏其 canvas；阈值 diffRatioMax=0.02/meanAbsMax=4/tol=24 来源 suite-gate TOL24_THRESHOLD 与 DEFAULT_SUITE boot 界，初始值），flow 按 renderedText 文案映射真实点击（无法映射记 notApplicable 并判 fail，不伪造通过）。旧 overlay 路径（kind 缺省/overlay）沿用上文全部旧口径不变。',
    ...thresholdsPack.notes,
  ];

  const { playwright, PNG } = loadPlaywrightAndPng({
    playwrightFrom: args.playwrightFrom,
    env: process.env,
    cwd,
  });
  const chromeHit = resolveChromeExecutable({ explicit: args.chrome, env: process.env });
  if (!chromeHit.path) {
    throw new GateCliError([
      '找不到 Chrome 可执行文件。请传入 --chrome <path>，或设置 CHROME 环境变量，或安装 Google Chrome/Chromium。',
      `已尝试: ${(chromeHit.tried || []).join(', ') || '（无候选）'}`,
    ].join('\n'));
  }

  const server = await startStaticServer(siteRoot);
  let browser = null;
  let slotHandle = null;
  const cases = [];
  const flowResults = [];
  const compareSheets = new Map(); // viewport label -> pairs
  const viewportList = args.viewports;
  const startedAt = new Date().toISOString();
  try {
    if (!args.ci) {
      const found = findSlotsDir({ cwd, siteRoot, auditDir: AUDIT_DIR });
      if (!found) {
        throw new GateCliError('非 --ci 模式需要真实 .team/slots 目录（主检出根或 cwd/siteRoot 上行查找均未找到）。请在本机主检出运行，或加 --ci 以 CI 模式运行（不占本机槽）。');
      }
      slotHandle = acquireVisualGateSlot(found.slotsDir, {});
    }
    browser = await playwright.chromium.launch({
      executablePath: chromeHit.path,
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });

    if (args.flowOnlyOriginal) {
      const flowOnlyOriginal = [];
      for (const gameId of args.games) {
        const originalUrl = resolveFlowOriginalUrl(server.url, siteRoot, gameId, gamesJson);
        const flowCase = FLOW_CASES[gameId] || null;
        const flow = await runGameFlow(
          browser,
          { url: originalUrl, waitAdapterReady: false },
          flowCase,
          gameId,
        );
        const item = {
          game: gameId,
          label: flowCase ? flowCase.label : null,
          url: originalUrl,
          flowPass: flow.flowPass,
          stepsRun: flow.stepsRun,
          stepsTotal: flow.stepsTotal,
          reason: flow.reason,
          failed: flow.failed,
          pageErrorsAfterClick: flow.pageErrorsAfterClick,
        };
        flowOnlyOriginal.push(item);
        flowResults.push(item);
      }
      const flowSummary = buildFlowSummary(flowOnlyOriginal, args.games);
      const report = {
        schema: GATE_SCHEMA,
        gateType: 'flow-only-original',
        ciMode: Boolean(args.ci),
        chromeLockHeld: false,
        randomSeed: RANDOM_SEED,
        siteRoot,
        outDir,
        games: args.games,
        startedAt,
        finishedAt: new Date().toISOString(),
        chrome: { path: chromeHit.path, source: chromeHit.source },
        summary: {
          flowsTotal: flowSummary.flowsTotal,
          flowsPassed: flowSummary.flowsPassed,
          flowOnlyOriginal: true,
          pass: flowSummary.pass,
        },
        flowOnlyOriginal,
        cases: [],
        limitations: [RANDOM_SEED_NOTE, '--flow-only-original 模式仅验证原版逐款点击流程断言，跳过像素比对与 Audit 页面。'],
      };
      fs.mkdirSync(outDir, { recursive: true });
      writeJsonLf(path.join(outDir, 'report.json'), report);
      return { report, outDir, summary: report.summary };
    }

    for (const gameId of args.games) {
      const originalRel = resolveOriginalEntryRel(siteRoot, gameId);
      const auditRel = resolveAuditEntryRel(gameId);
      const gameInfo = gamesJson.get(gameId) || {};
      const auditConfigured = Boolean(gameInfo.auditUrl) || isFile(path.join(siteRoot, auditRel));
      // flow 分流：先探测适配页 kind（轻量 goto+ready 探针在独立 context 内由
      // runGameFlow/runAir1GameFlow 自己完成，这里仅决定用哪个 runner；探针失败按
      // overlay 走旧路径并在 case 层由 boot 硬门判 fail，不在此吞错放水）。
      let flowAdapterKind = 'overlay';
      try {
        const probeCtx = await browser.newContext({
          viewport: { width: FLOW_VIEWPORT.width, height: FLOW_VIEWPORT.height },
          deviceScaleFactor: 1,
        });
        await installDeterministicRandom(probeCtx);
        const probePage = await probeCtx.newPage();
        await probePage.goto(`${server.url}/${auditRel}`, { waitUntil: 'load', timeout: NAV_TIMEOUT_MS }).catch(() => {});
        await probePage.waitForFunction(
          () => Boolean(window.__auditAdapter) && window.__auditAdapter.ready === true,
          null,
          { timeout: 25000 },
        ).catch(() => {});
        const probeSnap = await probePage.evaluate(collectAir1SnapshotInPage).catch(() => null);
        flowAdapterKind = classifyAdapterKind(probeSnap || {}).adapterKind;
        await probeCtx.close().catch(() => {});
      } catch { /* 探针异常按 overlay，case/boot 门会判 fail */ }
      const flow = flowAdapterKind === 'air1'
        ? await runAir1GameFlow(
          browser,
          { auditUrl: `${server.url}/${auditRel}`, bootTimeoutMs: 25000 },
          FLOW_CASES[gameId] || null,
          gameId,
        )
        : await runGameFlow(
          browser,
          { auditUrl: `${server.url}/${auditRel}`, waitAdapterReady: true, bootTimeoutMs: 25000 },
          FLOW_CASES[gameId] || null,
          gameId,
        );
      flowResults.push({ game: gameId, ...flow });
      for (const viewport of viewportList) {
        const caseId = `${gameId}@${viewport.label}`;
        const caseDir = path.join(outDir, gameId, viewport.label);
        const baseCase = {
          id: caseId,
          game: gameId,
          viewport: viewport.label,
          width: viewport.width,
          height: viewport.height,
          originalUrl: originalRel ? `${server.url}/${originalRel}` : null,
          auditUrl: `${server.url}/${auditRel}`,
          auditConfigured,
          pass: false,
          metrics: {},
          checks: null,
          reasons: [],
          sourceTexts: [],
          renderedTexts: [],
          canvasMaskRects: [],
          pixelSource: PIXEL_SOURCE_NOTE,
          pixelMaskRects: [],
          cta: null,
          flow: viewport.label === FLOW_VIEWPORT.label
            ? {
              flowPass: flow.flowPass,
              stepsRun: flow.stepsRun,
              reason: flow.reason,
              failed: flow.failed,
            }
            : null,
          artifactDir: null,
        };
        try {
          if (!originalRel) {
            baseCase.metrics = { bootError: `原版入口不存在（games/${gameId}/lowpoly.json 无 entry 且无 game.html/index.html）` };
            baseCase.reasons = [baseCase.metrics.bootError];
            cases.push(baseCase);
            continue;
          }
          const original = await collectOriginal(browser, { originalUrl: baseCase.originalUrl }, viewport, caseDir);
          baseCase.artifactDir = caseDir;
          const sourceSnapshot = original.snapshot || { texts: [], canvasMaskRects: [], cta: null, innerText: '' };
          const sourceTexts = (sourceSnapshot.texts || [])
            .map((t) => ({ text: normalizeText(t && t.text), rect: t && t.rect ? t.rect : null }))
            .filter((t) => t.text !== null);
          baseCase.sourceTexts = sourceTexts;
          baseCase.canvasMaskRects = sourceSnapshot.canvasMaskRects || [];
          baseCase.cta = sourceSnapshot.cta || null;
          const pageInnerText = sourceSnapshot.innerText || '';

          const audit = await collectAudit(browser, { auditUrl: baseCase.auditUrl, bootTimeoutMs: thresholds.bootTimeoutMs }, viewport, caseDir);
          const adapterKind = audit.adapterKind || 'overlay';
          const isAir1 = adapterKind === 'air1';
          baseCase.adapterKind = adapterKind;
          baseCase.adapterSchema = audit.adapterSchema || null;
          baseCase.datasetState = audit.air1Snapshot && typeof audit.air1Snapshot.datasetState !== 'undefined'
            ? audit.air1Snapshot.datasetState : null;
          const merged = mergeAuditSnapshot(audit.snapshot || {});

          let textMetrics = null;
          let air1Boot = null;
          if (isAir1) {
            const evidence = deriveAir1TextEvidence(audit.air1Snapshot || audit.snapshot || {});
            air1Boot = evaluateAir1Boot(audit.air1Snapshot || {}, { timedOut: audit.bootTimedOut === true });
            textMetrics = evaluateAir1Texts(sourceTexts, evidence, pageInnerText, thresholds);
            baseCase.renderedTexts = evidence.renderedTexts;
            baseCase.snapshotLevel = evidence.snapshotLevel;
          } else {
            const rec = computeRecall(sourceTexts, merged.renderedTexts);
            const ov = countTextOverlaps(merged.renderedTexts, { overlapRatioMin: thresholds.overlapRatioMin });
            const dupOld = countDuplicateRenderedTexts(merged.renderedTexts);
            textMetrics = {
              recall: rec.recall,
              recallTotal: rec.total,
              recallMatched: rec.matched,
              missingTexts: rec.missingTexts,
              fabricatedTexts: findFabricatedTexts(merged.webglTexts, sourceTexts, pageInnerText),
              textOverlapCount: ov.textOverlapCount,
              totalOverlapPairs: ov.totalOverlapPairs,
              textOverlaps: ov.textOverlaps,
              duplicateRenderedCount: dupOld.duplicateCount,
              duplicateRenderedSamples: dupOld.samples,
              degradedSnapshot: merged.degraded,
              snapshotLevel: merged.level,
              emptyRenderedText: false,
              invalidRectCount: 0,
              unknownSourceCount: merged.unknownSourceCount,
            };
            baseCase.renderedTexts = merged.renderedTexts;
            baseCase.snapshotLevel = merged.level;
          }
          const recallResult = { recall: textMetrics.recall, total: textMetrics.recallTotal, matched: textMetrics.recallMatched, missingTexts: textMetrics.missingTexts };

          const maskRects = isAir1 ? [] : buildUiPixelMaskRects(audit.badgeRect, viewport.width, viewport.height);
          baseCase.pixelMaskRects = maskRects;
          baseCase.pixelSource = isAir1 ? AIR1_PIXEL_SOURCE_NOTE : PIXEL_SOURCE_NOTE;
          const canvasArea = (baseCase.canvasMaskRects || []).reduce((sum, r) => sum + Math.max(0, r.w) * Math.max(0, r.h), 0);
          const canvasAreaRatio = (viewport.width * viewport.height) > 0 ? canvasArea / (viewport.width * viewport.height) : 0;

          let paint = null;
          let paintError = null;
          let flatTextRegions = null;
          let air1Pixel = null;
          if (isAir1) {
            // AIR1 整页帧对拍：original.png vs audit.png（两边都不隐藏 canvas；原版在
            // collectOriginal 已截整页，Audit 侧禁止 captureUiScreenshot 隐藏 #air-canvas）。
            try {
              const origFullPng = PNG.sync.read(fs.readFileSync(path.join(caseDir, 'original.png')));
              const auditFullPng = PNG.sync.read(fs.readFileSync(path.join(caseDir, 'audit.png')));
              air1Pixel = evaluateAir1PixelDiff(
                { width: origFullPng.width, height: origFullPng.height, data: origFullPng.data },
                { width: auditFullPng.width, height: auditFullPng.height, data: auditFullPng.data },
                thresholds,
              );
              const air1Metrics = {
                viewport: viewport.label,
                adapterKind,
                schema: audit.adapterSchema || null,
                datasetState: baseCase.datasetState,
                pixelSource: AIR1_PIXEL_SOURCE_NOTE,
                tolerance: air1Pixel.metrics.tolerance,
                diffRatio: air1Pixel.metrics.diffRatio,
                diffPixels: air1Pixel.metrics.diffPixels,
                totalPixels: air1Pixel.metrics.totalPixels,
                inkMass: air1Pixel.metrics.inkMass,
                maxDelta: air1Pixel.metrics.maxDelta,
                meanAbsDiff: air1Pixel.metrics.meanAbsDiff,
                thresholds: air1Pixel.thresholds,
                pass: air1Pixel.pass,
                reasons: air1Pixel.reasons,
              };
              fs.writeFileSync(path.join(caseDir, 'air1-pixel-diff.json'), JSON.stringify(air1Metrics, null, 2) + '\n');
              if (!compareSheets.has(viewport.label)) compareSheets.set(viewport.label, []);
              compareSheets.get(viewport.label).push({ left: origFullPng, right: auditFullPng, game: gameId });
            } catch (err) {
              paintError = String(err && err.message ? err.message : err);
            }
          } else {
            try {
              const origUiPng = PNG.sync.read(fs.readFileSync(path.join(caseDir, 'original-ui.png')));
              const auditUiPng = PNG.sync.read(fs.readFileSync(path.join(caseDir, 'audit-ui.png')));
              flatTextRegions = findFlatTextRegions(
                sourceTexts,
                { width: origUiPng.width, height: origUiPng.height, data: origUiPng.data },
                { width: auditUiPng.width, height: auditUiPng.height, data: auditUiPng.data },
              );
              paint = computeMaskedPaintDiff(
                { width: origUiPng.width, height: origUiPng.height, data: origUiPng.data },
                { width: auditUiPng.width, height: auditUiPng.height, data: auditUiPng.data },
                maskRects,
                { pixelThreshold: thresholds.pixelAbsDiffThreshold },
              );
              const diffPng = buildDiffMaskPng(PNG, origUiPng, auditUiPng, paint);
              fs.writeFileSync(path.join(caseDir, 'diff-mask.png'), diffPng);
              const origFullPng = PNG.sync.read(fs.readFileSync(path.join(caseDir, 'original.png')));
              const auditFullPng = PNG.sync.read(fs.readFileSync(path.join(caseDir, 'audit.png')));
              if (!compareSheets.has(viewport.label)) compareSheets.set(viewport.label, []);
              compareSheets.get(viewport.label).push({ left: origFullPng, right: auditFullPng, game: gameId });
            } catch (err) {
              paintError = String(err && err.message ? err.message : err);
            }
          }

          const flowClickErrors = viewport.label === FLOW_VIEWPORT.label ? flow.pageErrorsAfterClick : 0;

          const metrics = {
            recall: textMetrics.recall,
            recallTotal: textMetrics.recallTotal,
            recallMatched: textMetrics.recallMatched,
            missingTexts: textMetrics.missingTexts,
            fabricatedTexts: textMetrics.fabricatedTexts,
            textOverlapCount: textMetrics.textOverlapCount,
            totalOverlapPairs: textMetrics.totalOverlapPairs,
            textOverlaps: textMetrics.textOverlaps,
            pixelSource: isAir1 ? AIR1_PIXEL_SOURCE_NOTE : PIXEL_SOURCE_NOTE,
            totalPixels: isAir1 ? (air1Pixel ? air1Pixel.metrics.totalPixels : null) : (paint ? paint.totalPixels : null),
            maskedPixels: isAir1 ? 0 : (paint ? paint.maskedPixels : null),
            comparablePixels: isAir1 ? (air1Pixel ? air1Pixel.metrics.countedPixels : null) : (paint ? paint.comparablePixels : null),
            paintDiffPixels: isAir1 ? (air1Pixel ? air1Pixel.metrics.diffPixels : null) : (paint ? paint.paintDiffPixels : null),
            paintRatio: isAir1 ? null : (paint ? paint.paintRatio : null),
            blobMax: isAir1 ? null : (paint ? paint.blobMax : null),
            comparableRatio: isAir1 ? 1 : (paint ? paint.comparableRatio : null),
            comparableAreaRatio: isAir1 ? 1 : (paint ? paint.comparableAreaRatio : null),
            comparableAreaMinRatio: thresholds.comparableAreaMinRatio,
            canvasMaskAreaRatio: canvasAreaRatio,
            degradedSnapshot: textMetrics.degradedSnapshot,
            snapshotLevel: textMetrics.snapshotLevel,
            unknownSourceCount: textMetrics.unknownSourceCount,
            bootError: audit.bootError || null,
            originalPageErrors: original.pageErrors || [],
            auditPageErrors: audit.pageErrors || [],
            flow: viewport.label === FLOW_VIEWPORT.label ? baseCase.flow : undefined,
            pageErrorsAfterClick: flowClickErrors,
            paintError: paintError || undefined,
            flatTextCount: isAir1 ? null : (flatTextRegions ? flatTextRegions.length : null),
            flatTextSamples: flatTextRegions ? flatTextRegions.slice(0, 5) : [],
            duplicateRenderedCount: textMetrics.duplicateRenderedCount,
            duplicateRenderedSamples: textMetrics.duplicateRenderedSamples,
            badgeClickable: audit.badgeClickable !== false,
            badgeClickHitTag: audit.badgeClickHitTag || null,
            adapterKind,
            adapterSchema: audit.adapterSchema || null,
            datasetState: baseCase.datasetState,
          };
          if (isAir1) {
            metrics.emptyRenderedText = textMetrics.emptyRenderedText;
            metrics.invalidRectCount = textMetrics.invalidRectCount;
            metrics.bootPrecheckPass = Boolean(air1Boot && !air1Boot.bootError && !audit.bootTimedOut);
            metrics.air1PixelDiff = air1Pixel ? {
              pass: air1Pixel.pass,
              reasons: air1Pixel.reasons,
              diffRatio: air1Pixel.metrics.diffRatio,
              diffPixels: air1Pixel.metrics.diffPixels,
              totalPixels: air1Pixel.metrics.totalPixels,
              inkMass: air1Pixel.metrics.inkMass,
              maxDelta: air1Pixel.metrics.maxDelta,
              meanAbsDiff: air1Pixel.metrics.meanAbsDiff,
              tolerance: air1Pixel.metrics.tolerance,
              thresholds: air1Pixel.thresholds,
              tolNote: air1Pixel.tolNote,
              diffBoundingBox: air1Pixel.diffBoundingBox,
              topRegions: air1Pixel.topRegions,
            } : null;
            metrics.air1FlowPass = viewport.label === FLOW_VIEWPORT.label
              ? (flow.adapterKind === 'air1'
                ? (flow.notApplicable === true ? null : flow.flowPass === true)
                : null)
              : null;
            metrics.air1FlowReason = flow.reason || null;
            if (paintError) {
              metrics.bootError = metrics.bootError || `AIR1 整页像素比对失败（fail-closed）: ${paintError}`;
            }
          }
          if (paint && paint.comparableRatio < 0.9) {
            metrics.warnings = [`掩码后剩余可比对面积为 ${(paint.comparableRatio * 100).toFixed(1)}%（硬门下限 ${(MIN_COMPARABLE_AREA_RATIO * 100).toFixed(0)}%）`];
          }
          if (paintError && !isAir1) metrics.bootError = metrics.bootError || `像素比对失败（fail-closed）: ${paintError}`;

          if (isAir1 && air1Boot && air1Boot.bootError && !metrics.bootError) {
            metrics.bootError = air1Boot.bootError;
          }

          const evaluation = evaluateCaseGate(metrics, {
            thresholds,
            allowDegradedSnapshot: args.allowDegradedSnapshot,
          });
          baseCase.metrics = metrics;
          baseCase.checks = evaluation.checks;
          baseCase.reasons = [...evaluation.reasons];
          if (evaluation.unverified.length > 0) baseCase.unverified = evaluation.unverified;
          baseCase.pass = evaluation.pass;
          cases.push(baseCase);
        } catch (err) {
          baseCase.metrics = { bootError: String(err && err.message ? err.message : err) };
          baseCase.reasons = [baseCase.metrics.bootError];
          cases.push(baseCase);
        }
      }
    }

    // hub 开关 smoke（1280x800 视口已在浏览器内另开 context）
    const firstGame = args.games[0];
    const hubSmoke = await runHubSwitchSmoke(browser, { baseUrl: server.url, firstGame }, siteRoot);

    // 对比拼图（每视口一张）
    for (const [label, pairs] of compareSheets.entries()) {
      const buf = buildCompareSheet(PNG, pairs);
      if (buf) fs.writeFileSync(path.join(outDir, `compare-sheet-${label}.png`), buf);
    }

    const summary = buildGateSummary(cases, { allowDegradedSnapshot: args.allowDegradedSnapshot });
    const flowSummary = buildFlowSummary(flowResults, args.games);
    const hubOk = hubSmoke.switchFound && hubSmoke.switchTextHasAudit && hubSmoke.switchedToAudit && hubSmoke.auditLoaded && hubSmoke.switchedBackToOriginal;
    const report = {
      schema: GATE_SCHEMA,
      gateType: 'main-screen-vs-original-reference',
      windowValid: false,
      formalGate: false,
      ciMode: Boolean(args.ci),
      chromeLockHeld: false,
      strict: Boolean(args.strict),
      allowDegradedSnapshot: Boolean(args.allowDegradedSnapshot),
      randomSeed: RANDOM_SEED,
      thresholds,
      thresholdNotes: thresholdsPack.notes,
      siteRoot,
      outDir,
      games: args.games,
      viewports: viewportList.map((v) => v.label),
      startedAt,
      finishedAt: new Date().toISOString(),
      chrome: { path: chromeHit.path, source: chromeHit.source },
      summary: {
        ...summary,
        flowsTotal: flowSummary.flowsTotal,
        flowsPassed: flowSummary.flowsPassed,
        hubSwitchOk: hubOk,
        pass: summary.pass && flowSummary.pass && hubOk,
      },
      cases,
      flows: flowResults,
      hubSwitchSmoke: hubSmoke,
      limitations,
    };
    fs.mkdirSync(outDir, { recursive: true });
    writeJsonLf(path.join(outDir, 'report.json'), report);
    return { report, outDir, summary: report.summary };
  } finally {
    if (browser) await browser.close().catch(() => {});
    await server.close().catch(() => {});
    if (slotHandle) {
      try { releaseVisualGateSlot(slotHandle); } catch { /* 释放失败已在锁文件残留标记，不静默吞成功 */ }
    }
  }
}

export async function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(err && err.message ? err.message : err);
    process.exitCode = 2;
    return 2;
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  if (!args.siteRoot) {
    console.error('缺少必填参数 --site-root <已构建总站 site 目录>');
    console.error(USAGE);
    process.exitCode = 2;
    return 2;
  }
  const cwd = process.cwd();
  const siteRoot = path.resolve(cwd, args.siteRoot);
  if (!isDir(siteRoot) || !isFile(path.join(siteRoot, 'index.html'))) {
    console.error(`--site-root 不合法（须为含 index.html 的已构建 site 目录）: ${siteRoot}`);
    process.exitCode = 2;
    return 2;
  }
  const outDir = resolveOutDir(args.out, cwd);
  if (isAuditReportsPath(outDir) && !args.reportsAllow) {
    console.error(`拒绝写入 audit 仓 reports/ 目录（大小写不敏感路径检查命中）: ${outDir}。如确需写入请显式传 --reports-allow。`);
    process.exitCode = 2;
    return 2;
  }
  fs.mkdirSync(outDir, { recursive: true });
  try {
    const { report } = await runGate({ args, cwd });
    const s = report.summary;
    if (args.flowOnlyOriginal) {
      console.log(`[visual-gate] flow-only-original flows ${s.flowsPassed}/${s.flowsTotal} pass -> ${path.join(outDir, 'report.json')}`);
      for (const item of report.flowOnlyOriginal || []) {
        if (!item.flowPass) {
          console.error(`  FLOW FAIL ${item.game}: ${item.reason || (item.failed || []).join(', ')}`);
        }
      }
      const code = s.pass ? 0 : 1;
      process.exitCode = code;
      return code;
    }
    console.log(`[visual-gate] cases ${s.passedCases}/${s.totalCases} pass (failed=${s.failedCases}, degraded=${s.degradedCases}) flows ${s.flowsPassed}/${s.flowsTotal} hubSwitchOk=${s.hubSwitchOk} -> ${path.join(outDir, 'report.json')}`);
    for (const f of report.flows || []) {
      if (!f.flowPass) console.error(`  FLOW FAIL ${f.game}: ${f.reason || (f.failed || []).join(', ')}`);
    }
    if (!s.pass) {
      const failed = report.cases.filter((c) => !c.pass).slice(0, 5);
      for (const c of failed) {
        console.error(`  FAIL ${c.id}: ${(c.reasons || []).join('; ') || '未通过'}`);
      }
      process.exitCode = 1;
      return 1;
    }
    process.exitCode = 0;
    return 0;
  } catch (err) {
    if (err instanceof GateCliError || (err && err.exitCode === 2)) {
      console.error(`[visual-gate] 环境/参数错误 (exit 2): ${err.message}`);
      process.exitCode = 2;
      return 2;
    }
    console.error(`[visual-gate] 未预期错误 (exit 2): ${err && err.stack ? err.stack : err}`);
    process.exitCode = 2;
    return 2;
  }
}

const invokedAsScript = (() => {
  try {
    const self = path.resolve(fileURLToPath(import.meta.url));
    const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
    return self === entry;
  } catch {
    return false;
  }
})();

if (invokedAsScript) {
  main().then((code) => { process.exitCode = code; }).catch((err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exitCode = 2;
  });
}
