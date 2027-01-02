/**
 * Non-vsync-capped DOM stress benchmark runner (Chrome native DOM vs audit WebGL2 adapter).
 *
 * Runs the exact same HTML/CSS/JS fixture source in both arms:
 *   A (orig)  : /orig/<fid>/index.html (native Chrome DOM)
 *   B (audit) : /audit/<fid>/index.html (built by production tools/browser-adapter/build-game-adapter.mjs)
 *
 * Channel discipline:
 *   - Acquires 1 browser slot via tools/air-demo/run-headless.mjs acquireBrowserSlot
 *     with opts.mainRoot (default D:/Projects2027/lowpoly-game on win32, WORKTREE_ROOT elsewhere;
 *     refuses if <mainRoot>/.team/chrome.lock exists).
 *   - Launches AT MOST 1 Chrome process at a time; arms run sequentially in isolated
 *     browser contexts (create -> run -> close context before next arm/run).
 *   - Always sets windowValid=false, windowValidReasons=["development-slot-window-no-chrome-lock"].
 *   - Unmeasured metrics are null + listed in unmeasuredFields, never 0.
 *   - Refuses missing --out and any reports/ path (case-insensitive) with exit 2.
 */

import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireBrowserSlot, resolveChromePath } from '../air-demo/run-headless.mjs';
import { DEFAULT_POLICY, WINDOW_VALID_REASONS, evaluateArmGate, evaluateScenarioGate, evaluateStressReport, evaluateProbeSnapshot, resolvePolicy } from './gate.mjs';
import { buildAbSchedule, buildAbbaSchedule, computeWindowStats, median } from './metrics.mjs';
import { ChromeSession } from './chrome-session.mjs';
import { buildHostBaselineExpression, buildInputLatencyArmExpression, buildInputLatencyReadExpression, buildReadyProbeExpression, buildEndWindowExpression, buildScriptErrorDigestExpression } from './browser-probes.mjs';
import { buildInstrumentationInitScript } from './inject-scripts.mjs';
import { computeNonBlankRatio, parseCssRgb } from './png-nonblank.mjs';
import { startStressServer, verifyServerRoutes } from './http-server.mjs';
import { UsageConfigError, WORKTREE_ROOT, assertOutDirAllowed } from './paths.mjs';
import { FIXTURE_IDS } from './fixtures/shared-head.mjs';

export const MODULE_PATH = fileURLToPath(import.meta.url);
export const SCHEMA = 'air-stress-core-report/1';
export const DEFAULT_MAIN_ROOT = process.platform === 'win32' ? 'D:/Projects2027/lowpoly-game' : WORKTREE_ROOT;
export const DEFAULT_DURATION_MS = 8000;
export const DEFAULT_WARMUP_MS = 2000;
export const DEFAULT_READY_TIMEOUT_MS = 60000;
export const DEFAULT_VIEWPORT = Object.freeze({ width: 1280, height: 720, dpr: 1 });
export const BUTTON_CENTER = Object.freeze({ x: 72, y: 114 });
export const UNCAPPED_EXTRA_ARGS = Object.freeze(['--use-angle=d3d11', '--ignore-gpu-blocklist', '--disable-gpu-vsync', '--disable-frame-rate-limit']);
export const DEFAULT_GPU_EXTRA_ARGS = Object.freeze(['--use-angle=d3d11', '--ignore-gpu-blocklist']);

const NON_WIN32_GPU_EXTRA_ARGS = Object.freeze(['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist']);
const WINDOWS_FONT_CANDIDATES = Object.freeze(['C:/Windows/Fonts/msyh.ttc', 'C:/Windows/Fonts/simhei.ttf']);
const CROSS_PLATFORM_FONT_CANDIDATES = Object.freeze([
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc',
  '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
]);

export function pickStressFontPath(env = process.env, existsSync = fs.existsSync, platform = process.platform) {
  const envFont = env ? env.STRESS_FONT : undefined;
  if (typeof envFont === 'string' && envFont.length > 0) return envFont;
  const candidates = platform === 'win32'
    ? [...WINDOWS_FONT_CANDIDATES, ...CROSS_PLATFORM_FONT_CANDIDATES]
    : [...CROSS_PLATFORM_FONT_CANDIDATES];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function pickStressGpuExtraArgs(platform = process.platform) {
  if (platform === 'win32') return DEFAULT_GPU_EXTRA_ARGS;
  return NON_WIN32_GPU_EXTRA_ARGS.slice();
}

/**
 * Resolve and validate the Chrome executable right before a real browser run.
 * Kept out of normalizeStressOptions so that pure option normalization stays a
 * cross-platform, zero-disk-dependency function (pure-Node tests must pass on
 * hosts without Chrome, e.g. Linux CI / GitHub ubuntu-latest).
 */
export function resolveChromeForRun(chromePath) {
  const resolution = resolveChromePath({ chromePath });
  if (!resolution.ok) throw new UsageConfigError(`Chrome 路径不可用: ${resolution.reason}`);
  return resolution.path;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function formatHelp() {
  return [
    '用法: node --max-old-space-size=1536 tools/air-stress-core/run-stress.mjs --out <dir> [选项]',
    '',
    '必填:',
    '  --out <dir>                  输出根目录（必须在 worktree 的 out/ 或系统临时目录下；拒绝 reports/）',
    '',
    '可选:',
    `  --scenarios <id1,id2,...>    夹具列表（默认全部 ${FIXTURE_IDS.length} 个：${FIXTURE_IDS.join(',')}）`,
    `  --duration-ms <ms>           测量窗口毫秒（默认 ${DEFAULT_DURATION_MS}，自测建议 3000）`,
    `  --warmup-ms <ms>             预热毫秒（默认 ${DEFAULT_WARMUP_MS}）`,
    '  --order <abba|ab>            双臂顺序：abba=A,B,B,A 四拍（默认）；ab=A,B（再配 --repeats）',
    '  --repeats <n>                重复轮数（abba 下默认 1 轮即 4 次/臂；ab 下默认 2 轮）',
    '  --seed <n>                   夹具 PRNG 种子（默认 20261231）',
    '  --uncapped                   额外在 --disable-gpu-vsync --disable-frame-rate-limit --use-angle=d3d11 下重跑一轮',
    '  --skip-build                 复用 <out>/adapter-build 已有产物（不重新编译）',
    `  --boot-timeout-ms <ms>       单页就绪等待超时（默认 ${DEFAULT_READY_TIMEOUT_MS}）`,
    '  --max-run-ms <ms>            整体墙钟超时预算（默认 210000ms；到时中断剩余测量并如实写报告）',
    '  --chrome <path>              Chrome 可执行路径（默认 env.CHROME 或系统 Chrome）',
    '  -h, --help                   帮助',
  ].join('\n');
}

export function assertScenarioIds(rawList) {
  const list = Array.isArray(rawList)
    ? rawList
    : String(rawList || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (list.length === 0) throw new UsageConfigError('--scenarios 不能为空');
  const out = [];
  for (const id of list) {
    if (!FIXTURE_IDS.includes(id)) {
      throw new UsageConfigError(`未知场景 id: ${id}（可选：${FIXTURE_IDS.join(', ')}）`);
    }
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

function positiveInt(raw, fallback, label) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new UsageConfigError(`${label} 必须为正整数，收到 ${raw}`);
  return n;
}

function nonNegativeInt(raw, fallback, label) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new UsageConfigError(`${label} 必须为非负整数，收到 ${raw}`);
  return n;
}

export function normalizeStressOptions(raw = {}, deps = {}) {
  const outGuard = assertOutDirAllowed(raw.outDir ?? raw.out, {
    repoRoots: [WORKTREE_ROOT],
    tmpDir: deps.tmpDir || undefined,
  });
  const scenarios = raw.scenarios === undefined ? FIXTURE_IDS.slice() : assertScenarioIds(raw.scenarios);
  const order = raw.order === undefined ? 'abba' : String(raw.order).toLowerCase();
  if (order !== 'abba' && order !== 'ab') throw new UsageConfigError(`--order 只支持 abba 或 ab，收到 ${order}`);
  const durationMs = positiveInt(raw.durationMs, DEFAULT_DURATION_MS, '--duration-ms');
  const warmupMs = nonNegativeInt(raw.warmupMs, DEFAULT_WARMUP_MS, '--warmup-ms');
  const repeats = positiveInt(raw.repeats, order === 'abba' ? 1 : 2, '--repeats');
  const seed = nonNegativeInt(raw.seed, 20261231, '--seed');
  const chromePath = typeof raw.chromePath === 'string' && raw.chromePath.trim() ? raw.chromePath.trim() : null;
  return {
    outDir: outGuard.outDir,
    outDirCanonical: outGuard.canonical,
    fixturesRoot: path.resolve(raw.fixturesRoot || path.join(WORKTREE_ROOT, 'tools', 'air-stress-core', 'fixtures')),
    engineRoot: path.resolve(raw.engineRoot || WORKTREE_ROOT),
    scenarios,
    order,
    repeats,
    durationMs,
    warmupMs,
    seed,
    seedExplicit: raw.seed !== undefined,
    uncapped: raw.uncapped === true,
    skipBuild: raw.skipBuild === true,
    bootTimeoutMs: positiveInt(raw.bootTimeoutMs, DEFAULT_READY_TIMEOUT_MS, '--boot-timeout-ms'),
    maxRunMs: positiveInt(raw.maxRunMs, 210000, '--max-run-ms'),
    buildTimeoutMs: positiveInt(raw.buildTimeoutMs, 180000, '--build-timeout-ms'),
    viewport: { width: DEFAULT_VIEWPORT.width, height: DEFAULT_VIEWPORT.height, dpr: 1 },
    chromePath,
    mainRoot: raw.mainRoot || DEFAULT_MAIN_ROOT,
    owner: raw.owner || `m825-stresscore-${process.pid}`,
  };
}

export function parseStressArgs(argv = process.argv.slice(2)) {
  const raw = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i]);
    if (token === '--help' || token === '-h') return { help: true };
    const eq = token.indexOf('=');
    const flag = eq === -1 ? token : token.slice(0, eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);
    const nextVal = () => {
      if (inline !== undefined) return inline;
      i += 1;
      if (i >= argv.length) throw new UsageConfigError(`参数 ${flag} 缺少取值`);
      return String(argv[i]);
    };
    switch (flag) {
      case '--out': case '--out-dir': raw.outDir = nextVal(); break;
      case '--scenarios': raw.scenarios = nextVal(); break;
      case '--duration-ms': raw.durationMs = nextVal(); break;
      case '--warmup-ms': raw.warmupMs = nextVal(); break;
      case '--order': raw.order = nextVal(); break;
      case '--repeats': raw.repeats = nextVal(); break;
      case '--seed': raw.seed = nextVal(); break;
      case '--uncapped': raw.uncapped = true; break;
      case '--skip-build': raw.skipBuild = true; break;
      case '--boot-timeout-ms': raw.bootTimeoutMs = nextVal(); break;
      case '--max-run-ms': raw.maxRunMs = nextVal(); break;
      case '--build-timeout-ms': raw.buildTimeoutMs = nextVal(); break;
      case '--chrome': raw.chromePath = nextVal(); break;
      default:
        throw new UsageConfigError(`未知参数: ${token}`);
    }
  }
  return raw;
}

export function prepareStagingGamesRoot(opts) {
  const stagingRoot = path.join(opts.outDir, 'games-root');
  fs.mkdirSync(stagingRoot, { recursive: true });
  for (const fid of opts.scenarios) {
    const srcHtml = path.join(opts.fixturesRoot, fid, 'index.html');
    if (!fs.existsSync(srcHtml)) {
      throw new Error(`夹具入口不存在: ${srcHtml}（先运行 build-fixtures.mjs）`);
    }
    const siteDir = path.join(stagingRoot, fid, 'site');
    fs.mkdirSync(siteDir, { recursive: true });
    fs.copyFileSync(srcHtml, path.join(siteDir, 'index.html'));
    fs.writeFileSync(path.join(stagingRoot, fid, 'lowpoly.json'), `${JSON.stringify({ id: fid, entry: 'index.html' })}\n`, 'utf8');
  }
  return stagingRoot;
}

export function buildAdapterFixtures(opts) {
  const stagingRoot = prepareStagingGamesRoot(opts);
  const outRoot = path.join(opts.outDir, 'adapter-build');
  fs.mkdirSync(outRoot, { recursive: true });
  const script = path.join(WORKTREE_ROOT, 'tools', 'browser-adapter', 'build-game-adapter.mjs');
  const fontPath = pickStressFontPath();
  const args = [
    '--max-old-space-size=1536',
    script,
    '--games', opts.scenarios.join(','),
    '--games-root', stagingRoot,
    '--out-root', outRoot,
    '--engine-root', opts.engineRoot,
  ];
  if (fontPath) {
    args.push('--font', fontPath);
  }
  const res = cp.spawnSync(process.execPath, args, {
    cwd: WORKTREE_ROOT,
    encoding: 'utf8',
    timeout: opts.buildTimeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) {
    const stderrTail = String(res.stderr || '').slice(-4000);
    const stdoutTail = String(res.stdout || '').slice(-2000);
    throw new Error(`build-game-adapter.mjs 批量构建失败 (status=${res.status}, signal=${res.signal || 'null'}): ${res.error ? res.error.message + '; ' : ''}${stderrTail}\n${stdoutTail}`);
  }
  const engineBundle = path.join(outRoot, '__engine', 'air-adapter.bundle.mjs');
  if (!fs.existsSync(engineBundle)) {
    throw new Error(`构建产物缺少 ${engineBundle}`);
  }
  for (const fid of opts.scenarios) {
    const idx = path.join(outRoot, fid, 'index.html');
    if (!fs.existsSync(idx)) throw new Error(`构建缺少场景宿主页 ${idx}`);
  }
  return {
    outRoot,
    stagingRoot,
    fontPath: args[args.indexOf('--font') + 1] || null,
    builtGames: opts.scenarios.slice(),
    stdoutTail: String(res.stdout || '').trim().split(/\r?\n/).slice(-opts.scenarios.length).join('\n'),
  };
}

function buildRunSchedule(opts) {
  return opts.order === 'abba'
    ? buildAbbaSchedule(opts.repeats)
    : buildAbSchedule(opts.repeats);
}

async function waitForReady(session, arm, url, seedParam, opts, deadlineMs) {
  await session.addInitScript(`(function(){ try { window.__stressConfig = { seed: ${Number(seedParam) >>> 0} }; } catch(e) {} })();`);
  await session.addInitScript(buildInstrumentationInitScript());
  await session.addInitScript(`(function(){ try { Object.defineProperty(window, '__stressHostState', { value: { hostWindow: window, seedParam: ${JSON.stringify(String(seedParam))} }, configurable: false, writable: false }); } catch(e) { window.__stressHostState = { hostWindow: window, seedParam: ${JSON.stringify(String(seedParam))} }; } })();`);
  await session.navigate(url);
  const bootDeadline = Math.min(Date.now() + opts.bootTimeoutMs, deadlineMs);
  let lastState = null;
  while (Date.now() < bootDeadline) {
    try {
      lastState = await session.evaluateJson(buildReadyProbeExpression(arm), 8000);
      if (lastState && lastState.ready === true) {
        return { ready: true, state: lastState, reason: null };
      }
      if (lastState && lastState.error && arm === 'audit' && lastState.datasetState === 'error') {
        return { ready: false, state: lastState, reason: `audit-adapter-error: ${lastState.error}` };
      }
    } catch (err) {
      lastState = { error: String(err && err.message ? err.message : err) };
    }
    await sleep(200);
  }
  return { ready: false, state: lastState, reason: arm === 'audit' ? `audit-ready-timeout-after-${opts.bootTimeoutMs}ms` : `orig-ready-timeout-after-${opts.bootTimeoutMs}ms` };
}

function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function metricValueFromMap(metricsArr, name) {
  if (!Array.isArray(metricsArr)) return null;
  for (const m of metricsArr) {
    if (m && m.name === name && isNum(m.value)) return m.value;
  }
  return null;
}

async function readAuditFrameCount(session) {
  const v = await session.evaluateJson('(window.__audit && typeof window.__audit.frameCount === "number") ? window.__audit.frameCount : null', 8000).catch(() => null);
  return isNum(v) ? v : null;
}

async function readCurrentClicks(session, arm) {
  const expr = arm === 'audit'
    ? '(window.__stressBridge && typeof window.__stressBridge.clicks === "number") ? window.__stressBridge.clicks : null'
    : '(function(){ var el = document.getElementById("stress-clicks"); return el ? (parseInt(String(el.textContent||"").replace(/[^0-9]/g,""),10) || 0) : null; })()';
  const v = await session.evaluateJson(expr, 8000).catch(() => null);
  return isNum(v) ? v : null;
}

export async function runInputLatencySamples(session, arm, count = 3, options = {}) {
  const samples = [];
  const details = [];
  const inFlight = [];
  const track = (p) => {
    const guarded = Promise.resolve(p).then(
      (value) => ({ ok: true, value }),
      (error) => ({ ok: false, error }),
    );
    inFlight.push(guarded);
    return guarded;
  };
  const evalGuarded = (expr, timeoutMs) => track(Promise.resolve().then(() => session.evaluateJson(expr, timeoutMs)));
  const clickGuarded = () => track(Promise.resolve().then(() => session.dispatchClick(BUTTON_CENTER.x, BUTTON_CENTER.y)));
  const errMsg = (err) => String(err && err.message ? err.message : err).slice(0, 300);
  const probeTimeoutMs = isNum(options.probeTimeoutMs) ? options.probeTimeoutMs : 8000;
  const readTimeoutMs = isNum(options.readTimeoutMs) ? options.readTimeoutMs : 10000;
  const readEvalTimeoutMs = isNum(options.readEvalTimeoutMs) ? options.readEvalTimeoutMs : 15000;
  const interSleepMs = isNum(options.interSleepMs) ? options.interSleepMs : 80;
  try {
    for (let i = 0; i < count; i += 1) {
      try {
        const armSettled = await evalGuarded(buildInputLatencyArmExpression(arm, { timeoutMs: probeTimeoutMs }), 10000);
        const armRes = armSettled.ok ? armSettled.value : null;
        if (armSettled.ok && armRes && armRes.armed === true) {
          const clickSettled = await clickGuarded();
          if (!clickSettled.ok) {
            samples.push(null);
            details.push({ attempt: i, inputToVisualMs: null, error: errMsg(clickSettled.error) });
          } else {
            const readSettled = await evalGuarded(buildInputLatencyReadExpression({ readTimeoutMs }), readEvalTimeoutMs);
            if (!readSettled.ok) {
              samples.push(null);
              details.push({ attempt: i, inputToVisualMs: null, error: errMsg(readSettled.error) });
            } else {
              const res = readSettled.value;
              const hit = res && typeof res.hitMs === 'number' && Number.isFinite(res.hitMs) ? res.hitMs : null;
              const val = (hit !== null && !(res && res.timeout)) ? hit : null;
              const targetVal = res
                ? (res.targetClicks !== undefined && res.targetClicks !== null ? res.targetClicks : (res.target !== undefined ? res.target : null))
                : null;
              samples.push(val);
              details.push({
                attempt: i,
                before: res && res.before !== undefined ? res.before : null,
                target: targetVal,
                inputToVisualMs: val,
                polls: res && res.polls !== undefined ? res.polls : null,
                timeout: !!(res && res.timeout),
              });
            }
          }
        } else {
          await clickGuarded();
          if (!armSettled.ok) {
            samples.push(null);
            details.push({ attempt: i, inputToVisualMs: null, error: errMsg(armSettled.error) });
          } else if (armRes && (typeof armRes.hitMs === 'number' || armRes.timeout !== undefined || armRes.target !== undefined)) {
            const val = (!armRes.timeout && typeof armRes.hitMs === 'number' && Number.isFinite(armRes.hitMs)) ? armRes.hitMs : null;
            samples.push(val);
            details.push({
              attempt: i,
              before: armRes.before !== undefined ? armRes.before : null,
              target: armRes.target !== undefined ? armRes.target : null,
              inputToVisualMs: val,
              polls: armRes.polls !== undefined ? armRes.polls : null,
              timeout: !!armRes.timeout,
            });
          } else {
            samples.push(null);
            details.push({ attempt: i, inputToVisualMs: null, timeout: false, error: 'input latency arm returned unexpected response' });
          }
        }
      } catch (err) {
        samples.push(null);
        details.push({ attempt: i, inputToVisualMs: null, error: errMsg(err) });
      }
      if (interSleepMs > 0) await sleep(interSleepMs);
    }
  } catch (err) {
    details.push({ attempt: samples.length, inputToVisualMs: null, error: errMsg(err) });
  } finally {
    if (inFlight.length > 0) {
      await Promise.allSettled(inFlight);
    }
  }
  return { median: median(samples), samples, details };
}

export function buildStressShotName(fid, arm, runIdx, mode) {
  const modeTag = String(mode || '').toLowerCase().indexOf('uncapped') >= 0 ? '-uncapped' : '';
  return `${fid}-${arm}-${runIdx}${modeTag}.png`;
}

async function measureWindow(session, arm, opts) {
  if (opts.warmupMs > 0) await sleep(opts.warmupMs);
  const pre1 = await session.evaluateJson(buildHostBaselineExpression(), 10000);
  const map1 = await session.getMetricsMap();
  const t1 = pre1 && isNum(pre1.t) ? pre1.t : null;
  const idx1 = pre1 && isNum(pre1.completed) ? pre1.completed : null;
  const baselineFrameStart = arm === 'audit' ? await readAuditFrameCount(session) : null;
  const clicksBeforeWindow = await readCurrentClicks(session, arm);

  const windowStartWall = Date.now();
  const clickLogs = [];
  const offsets = [0.2, 0.4, 0.6, 0.8].map((f) => Math.floor(opts.durationMs * f));
  for (const off of offsets) {
    const elapsed = Date.now() - windowStartWall;
    const waitMs = Math.max(0, off - elapsed);
    if (waitMs > 0) await sleep(waitMs);
    const dispatchStartOffset = Date.now() - windowStartWall;
    try {
      await session.dispatchClick(BUTTON_CENTER.x, BUTTON_CENTER.y);
      const dispatchEndOffset = Date.now() - windowStartWall;
      clickLogs.push({
        plannedOffsetMs: off,
        dispatchOffsetMs: dispatchStartOffset,
        completedOffsetMs: dispatchEndOffset,
        dispatchLagMs: Math.max(0, dispatchStartOffset - off),
        ok: true,
      });
    } catch (err) {
      clickLogs.push({ plannedOffsetMs: off, dispatchLagMs: null, ok: false, error: String(err.message || err) });
    }
  }
  const remain = opts.durationMs - (Date.now() - windowStartWall);
  if (remain > 0) await sleep(remain);

  const map2 = await session.getMetricsMap();
  const post2 = await session.evaluateJson(buildHostBaselineExpression(), 10000);
  const endProbe = await session.evaluateJson(buildEndWindowExpression({
    completedStart: idx1, baseline1: pre1, arm, windowStartPerfMs: t1,
  }), 15000);

  const t2 = post2 && isNum(post2.t) ? post2.t : (endProbe ? endProbe.t2Pre : null);
  const idx2 = endProbe && isNum(endProbe.idx2) ? endProbe.idx2 : (post2 && isNum(post2.completed) ? post2.completed : null);
  const durations = endProbe && Array.isArray(endProbe.rafDurations) ? endProbe.rafDurations : [];
  const gaps = endProbe && Array.isArray(endProbe.rafGaps) ? endProbe.rafGaps : [];
  const jsHeapStart = metricValueFromMap(map1, 'JSHeapUsedSize');
  const jsHeapEnd = metricValueFromMap(map2, 'JSHeapUsedSize');
  const jsHeapTotalEnd = metricValueFromMap(map2, 'JSHeapTotalSize');

  const metrics = computeWindowStats({
    map1, map2, t1, t2, idx1, idx2,
    rafDurationSamples: durations,
    rafIntervalSamples: gaps,
    memory: { jsHeapUsedStart: jsHeapStart, jsHeapUsedEnd: jsHeapEnd, jsHeapTotalEnd },
  });

  const baselineFrameEnd = arm === 'audit' ? await readAuditFrameCount(session) : null;
  const probe = evaluateProbeSnapshot({
    expectedTokens: endProbe ? endProbe.expectedTokens : [],
    previousExpectedTokens: endProbe ? endProbe.prevExpectedTokens : [],
    domSeqText: endProbe ? endProbe.domSeqText : null,
    domHashText: endProbe ? endProbe.domHashText : null,
    domClicksText: endProbe ? endProbe.domClicksText : null,
    renderedTextItems: endProbe ? endProbe.renderedText : [],
    hudLagMs: endProbe ? endProbe.hudLagMs : null,
  }, arm, DEFAULT_POLICY);

  const scriptDigest = await session.evaluateJson(buildScriptErrorDigestExpression(), 8000).catch(() => null);
  const pageErrors = Array.isArray(endProbe && endProbe.pageErrors) ? endProbe.pageErrors.slice() : [];
  if (endProbe && Array.isArray(endProbe.scriptErrors)) {
    for (const s of endProbe.scriptErrors) pageErrors.push(`virtual-script: ${s}`);
  }
  if (scriptDigest && Array.isArray(scriptDigest.scriptErrors)) {
    for (const s of scriptDigest.scriptErrors) {
      if (!pageErrors.includes(`virtual-script: ${s}`)) pageErrors.push(`virtual-script: ${s}`);
    }
  }

  const frameCountStart = baselineFrameStart;
  const frameCountEnd = baselineFrameEnd;
  const fcDelta = (isNum(frameCountStart) && isNum(frameCountEnd)) ? (frameCountEnd - frameCountStart) : null;

  return {
    metrics,
    t1, t2, idx1, idx2,
    rafDurationSampleCount: durations.length,
    clickLogs,
    clicksBeforeWindow,
    clicksAfterWindow: probe.domClickCount,
    longTasks: endProbe ? endProbe.longTasks : null,
    memory: metrics.memory,
    probe,
    pageErrors: pageErrors.slice(0, 200),
    pageErrorCount: pageErrors.length,
    frameCountStart,
    frameCountEnd,
    frameCountDelta: fcDelta,
    auditErrorCount: endProbe && endProbe.audit ? endProbe.audit.errorCount : null,
    auditAdapterReady: endProbe && endProbe.audit ? endProbe.audit.adapterReady : null,
    adapterError: endProbe && endProbe.audit ? endProbe.audit.adapterError : null,
    drawnBoxesEnd: endProbe && endProbe.audit ? endProbe.audit.drawnBoxes : null,
    lastFrame: endProbe && endProbe.audit ? endProbe.audit.lastFrame : null,
    bodyBackgroundColor: endProbe ? endProbe.bodyBackgroundColor : null,
  };
}

function notMeasuredRunResult({ fid, arm, runMeta, mode, reason, readyInfo, elapsedMs }) {
  return {
    scenario: fid,
    arm,
    runIdx: runMeta.runIdx,
    orderLabel: runMeta.orderLabel,
    mode,
    url: null,
    ready: false,
    readyReason: reason,
    adapterError: readyInfo && readyInfo.error ? readyInfo.error : null,
    wallTotalMs: elapsedMs,
    metrics: { unmeasuredFields: ['wallSec', 'TaskDuration', 'ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration', 'rafCount', 'rafFps', 'rafDurationSamples', 'rafIntervalSamples'] },
    rafCount: null, rafFps: null, taskBusyRatio: null, scriptRatio: null,
    inputToVisualMs: null,
    nonBlankRatio: null,
    screenshotPath: null,
    pageErrors: null,
    probe: null,
    frameCountDelta: null,
    windowValid: false,
    windowValidReasons: WINDOW_VALID_REASONS.slice(),
    gateOk: false,
    gateReasons: [reason || 'run-not-completed'],
  };
}

async function executeSingleRun(session, ctx) {
  const { opts, origin, fid, arm, runMeta, mode } = ctx;
  const runStart = Date.now();
  const deadlineMs = ctx.deadlineMs || (runStart + 90000);
  const urlPath = arm === 'orig'
    ? `/orig/${fid}/index.html`
    : `/audit/${fid}/index.html`;
  const url = `${origin}${urlPath}?seed=${encodeURIComponent(String(opts.seed))}`;
  const record = await session.withIsolatedContext(async (page) => {
    const readyInfo = await waitForReady(page, arm, url, opts.seed, opts, deadlineMs);
    if (!readyInfo.ready) {
      const out = notMeasuredRunResult({ fid, arm, runMeta, mode, reason: readyInfo.reason, readyInfo, elapsedMs: Date.now() - runStart });
      out.url = url;
      out.readyDetail = readyInfo.state;
      out.adapterError = readyInfo.state ? readyInfo.state.error : null;
      return out;
    }
    const win = await measureWindow(page, arm, opts);
    const input = await runInputLatencySamples(page, arm, 3);

    const clicksDomAfter = await readCurrentClicks(page, arm);
    const postClicksValue = clicksDomAfter;
    const rawRenderedForPolicy = Array.isArray(win.probe.renderedTextAll)
      ? win.probe.renderedTextAll.slice(0, 40000)
      : [];

    const shotName = buildStressShotName(fid, arm, runMeta.runIdx, mode);
    const shotPath = path.join(opts.outDir, 'shots', shotName);
    let nonBlankRatio = null;
    let shotInfo = null;
    try {
      const png = await page.captureScreenshotPng(shotPath);
      const bgRgb = parseCssRgb(win.bodyBackgroundColor) || { r: 13, g: 18, b: 28 };
      const nb = computeNonBlankRatio(png, bgRgb, { sampleStep: 4 });
      nonBlankRatio = nb.nonBlankRatio;
      shotInfo = {
        path: path.relative(opts.outDir, shotPath).replace(/\\/g, '/'),
        bytes: png.byteLength,
        width: nb.width,
        height: nb.height,
        sampledPixels: nb.sampledPixels,
        nonBackgroundPixels: nb.nonBackgroundPixels,
        backgroundRgb: nb.backgroundRgb,
        nonBlankRatio,
      };
    } catch (err) {
      shotInfo = { error: String(err.message || err), path: null };
    }

    const out = {
      scenario: fid,
      arm,
      runIdx: runMeta.runIdx,
      orderLabel: runMeta.orderLabel,
      mode,
      url,
      ready: true,
      adapterReady: arm === 'audit' ? win.auditAdapterReady : true,
      adapterError: win.adapterError,
      windowMs: win.metrics.wallMs,
      wallTotalMs: Date.now() - runStart,
      windowValid: false,
      windowValidReasons: WINDOW_VALID_REASONS.slice(),
      ...win.metrics,
      metrics: win.metrics,
      longTasks: win.longTasks,
      memory: win.memory,
      clickLogs: win.clickLogs,
      clicksBeforeWindow: win.clicksBeforeWindow,
      clicksAfterWindow: postClicksValue,
      clicksAfterWindowWindowProbe: win.clicksAfterWindow,
      inputToVisualMs: input.median,
      inputLatencySamples: input.samples,
      inputLatencyDetails: input.details,
      nonBlankRatio,
      screenshot: shotInfo,
      screenshotPath: shotInfo && shotInfo.path ? shotInfo.path : null,
      probe: win.probe,
      pageErrors: win.pageErrors,
      pageErrorCount: win.pageErrors.length,
      frameCountStart: win.frameCountStart,
      frameCountEnd: win.frameCountEnd,
      frameCountDelta: win.frameCountDelta,
      auditErrorCount: win.auditErrorCount,
      auditAdapterReady: win.auditAdapterReady,
      drawnBoxesEnd: win.drawnBoxesEnd,
      lastFrame: win.lastFrame,
    };
    out.rafCount = win.metrics.rafCount;
    out.rafFps = win.metrics.rafFps;
    out.taskBusyRatio = win.metrics.taskBusyRatio;
    out.scriptRatio = win.metrics.scriptRatio;
    out.layoutRatio = win.metrics.layoutRatio;
    out.recalcStyleRatio = win.metrics.recalcStyleRatio;
    out.rafJsP50 = win.metrics.rafJsP50;
    out.rafJsP95 = win.metrics.rafJsP95;
    out.rafJsP99 = win.metrics.rafJsP99;
    out.lagTicks = win.probe.lagTicks;
    out.tokenMatchRatio = win.probe.tokenMatchRatio;

    const policy = resolvePolicy(ctx.policyOverrides);
    out.probe.renderedTextAll = rawRenderedForPolicy;
    const verdict = evaluateArmGate(out, arm, policy);
    const liveProbe = evaluateProbeSnapshot({
      expectedTokens: win.probe.expectedTokens,
      previousExpectedTokens: win.probe.previousExpectedTokens,
      domSeqText: win.probe.domSeqText,
      domHashText: win.probe.domHashText,
      domClicksText: win.probe.domClicksText,
      renderedTextItems: rawRenderedForPolicy,
      hudLagMs: win.probe.hudLagMs,
    }, arm, policy);
    out.probePolicyOk = liveProbe.ok;
    out.gateOk = verdict.ok === true && liveProbe.ok === true;
    out.gateReasons = verdict.reasons.concat(liveProbe.ok ? [] : ['live-probe-policy-mismatch']);
    return out;
  });
  return record;
}

async function runAllScenariosInChrome(opts, serverOrigin, mode, extraChromeArgs, policyOverrides, deps = {}) {
  const scenariosReport = [];
  const sessionOptions = {
    chromePath: opts.chromePath,
    width: opts.viewport.width,
    height: opts.viewport.height,
    extraArgs: extraChromeArgs || [],
    callTimeoutMs: 30000,
  };
  const chrome = typeof deps.createChromeSession === 'function'
    ? deps.createChromeSession(sessionOptions)
    : new ChromeSession(sessionOptions);
  const wallDeadline = Date.now() + opts.maxRunMs;
  try {
    await chrome.launch();
    const schedule = buildRunSchedule(opts);
    for (const fid of opts.scenarios) {
      const runs = [];
      for (const runMeta of schedule) {
        if (Date.now() > wallDeadline - 5000) {
          const notRun = notMeasuredRunResult({
            fid, arm: runMeta.arm, runMeta, mode,
            reason: `overall-max-run-ms-exceeded (${opts.maxRunMs}ms budget)`, readyInfo: null, elapsedMs: 0,
          });
          runs.push(notRun);
          continue;
        }
        try {
          const r = await executeSingleRun(nullOrChromePageRunner(chrome), {
            opts, origin: serverOrigin, fid, arm: runMeta.arm, runMeta, mode, deadlineMs: wallDeadline, policyOverrides,
          });
          runs.push(r);
        } catch (err) {
          runs.push(notMeasuredRunResult({
            fid, arm: runMeta.arm, runMeta, mode,
            reason: `run-exception: ${String(err && err.message ? err.message : err).slice(0, 500)}`,
            readyInfo: null, elapsedMs: 0,
          }));
        }
      }
      const scenarioInput = { id: fid, scenario: fid, mode, runs };
      const gate = evaluateScenarioGate(scenarioInput, policyOverrides);
      scenariosReport.push({
        id: fid,
        scenario: fid,
        mode,
        windowValid: false,
        windowValidReasons: WINDOW_VALID_REASONS.slice(),
        origGateOk: gate.origGateOk,
        auditGateOk: gate.auditGateOk,
        gateOk: gate.gateOk,
        orig: gate.orig,
        audit: gate.audit,
        comparison: gate.comparison,
        runs,
      });
    }
  } finally {
    await chrome.close();
  }
  return { browserVersion: chrome.browserVersion, scenarios: scenariosReport };
}

function nullOrChromePageRunner(chrome) {
  // Adapter wrapper matching { withIsolatedContext: (fn) => chrome.withIsolatedContext(fn) }.
  return { withIsolatedContext: (fn) => chrome.withIsolatedContext(fn) };
}

function buildSummary(report) {
  const lines = [];
  for (const s of report.scenarios) {
    const fmt = (v, digits = 3) => (v === null || v === undefined || !Number.isFinite(v) ? 'null' : Number(v).toFixed(digits));
    const o = s.orig || {};
    const a = s.audit || {};
    lines.push(`[${s.mode}] ${s.id}  origGateOk=${s.origGateOk} auditGateOk=${s.auditGateOk} gateOk=${s.gateOk} windowValid=false`);
    for (const k of ['taskBusyRatio', 'scriptRatio', 'layoutRatio', 'recalcStyleRatio', 'rafJsP50', 'rafJsP95', 'rafFps', 'inputToVisualMs', 'nonBlankRatio', 'tokenMatchRatio', 'lagTicks']) {
      lines.push(`    ${k.padEnd(18)} orig=${fmt((o[k] || {}).median)} audit=${fmt((a[k] || {}).median)}`);
    }
  }
  return lines.join('\n');
}

export async function runStress(rawOptions = {}, deps = {}) {
  const opts = normalizeStressOptions(rawOptions, deps);
  // Lazy Chrome validation: pure option normalization stays disk-free; a real
  // browser run still fails fast (exit 2) on a missing/invalid Chrome binary.
  opts.chromePath = (deps.resolveChrome || resolveChromeForRun)(opts.chromePath);
  fs.mkdirSync(opts.outDir, { recursive: true });
  fs.mkdirSync(path.join(opts.outDir, 'shots'), { recursive: true });

  const startWall = Date.now();
  let buildInfo = null;
  let serverHandle = null;
  let slot = null;
  let report = null;
  const fatalErrors = [];
  let policyOverrides = rawOptions.policyOverrides;
  // Validate policy immutability up front (throws GatePolicyError on loosening).
  resolvePolicy(policyOverrides);

  try {
    if (fs.existsSync(path.join(opts.mainRoot, '.team', 'chrome.lock'))) {
      throw new Error(`refusing to run: ${path.join(opts.mainRoot, '.team', 'chrome.lock')} exists`);
    }
    if (!opts.skipBuild) {
      buildInfo = buildAdapterFixtures(opts);
    } else {
      buildInfo = { outRoot: path.join(opts.outDir, 'adapter-build'), skipped: true };
      if (!fs.existsSync(path.join(buildInfo.outRoot, '__engine', 'air-adapter.bundle.mjs'))) {
        throw new Error(`--skip-build 指定但 ${buildInfo.outRoot}/__engine/air-adapter.bundle.mjs 不存在`);
      }
    }

    serverHandle = await startStressServer({
      fixturesRoot: opts.fixturesRoot,
      adapterBuildRoot: buildInfo.outRoot,
      host: '127.0.0.1',
      port: 0,
    });
    const routeCheck = await verifyServerRoutes(serverHandle.origin, opts.scenarios, buildInfo.outRoot);
    if (!routeCheck.ok) {
      throw new Error(`静态服务器路由自检失败: ${JSON.stringify(routeCheck.routes)}`);
    }

    slot = await (deps.acquireBrowserSlot || acquireBrowserSlot)({
      mainRoot: opts.mainRoot,
      cwd: opts.mainRoot,
      maxSlots: 2,
      slotWaitMs: 2000,
      owner: opts.owner,
    });
    if (!slot || slot.ok !== true) {
      throw new Error(`acquireBrowserSlot 失败: ${slot && slot.reason ? slot.reason : 'unknown'}`);
    }

    const gpuExtraArgs = pickStressGpuExtraArgs(deps.platform || process.platform);
    const mainRun = await runAllScenariosInChrome(opts, serverHandle.origin, 'vsync-default', gpuExtraArgs, policyOverrides, deps);
    const scenarios = mainRun.scenarios;

    let uncappedRun = null;
    if (opts.uncapped) {
      try {
        uncappedRun = await runAllScenariosInChrome(opts, serverHandle.origin, 'uncapped-flags', UNCAPPED_EXTRA_ARGS, policyOverrides, deps);
      } catch (err) {
        uncappedRun = { error: String(err.message || err), scenarios: [] };
      }
    }

    const gateResult = evaluateStressReport({
      windowValid: false,
      scenarios: scenarios.map((s) => ({
        id: s.id, windowValid: false,
        runs: s.runs.map((r) => {
          const { gateOk, ...rest } = r;
          return { ...rest, gateOk: gateOk === true };
        }),
      })),
    }, policyOverrides);

    // Ensure self-reported scenario gateOk is AND-ed too (already equal by construction).
    for (let i = 0; i < gateResult.scenarios.length; i += 1) {
      if (scenarios[i].gateOk !== true) gateResult.scenarios[i].gateOk = false;
    }
    if (!gateResult.scenarios.every((s) => s.gateOk === true)) gateResult.ok = false;

    const scenarioReportItems = scenarios.map((s, idx) => {
      const g = gateResult.scenarios[idx];
      const effectiveScenarioGateOk = s.gateOk === true && g.gateOk === true;
      return {
        ...s,
        windowValid: false,
        windowValidReasons: WINDOW_VALID_REASONS.slice(),
        gateOk: effectiveScenarioGateOk,
        gate: g,
      };
    });

    report = {
      schema: SCHEMA,
      mission: 'M825',
      windowValid: false,
      windowValidReasons: WINDOW_VALID_REASONS.slice(),
      windowNote: '开发参考窗（50Hz vsync、无 chrome.lock、共享槽）：性能/像素数字一律为参考值；M1/M2/M3/L3/L4 正式硬门未通过/未验。',
      formalGates: { M1: 'not-passed/unverified', M2: 'not-passed/unverified', M3: 'not-passed/unverified', L3: 'not-passed/unverified', L4: 'not-passed/unverified' },
      config: {
        scenarios: opts.scenarios,
        order: opts.order,
        repeats: opts.repeats,
        durationMs: opts.durationMs,
        warmupMs: opts.warmupMs,
        seed: opts.seed,
        viewport: opts.viewport,
        buttonCenterCssPx: BUTTON_CENTER,
        uncappedRequested: opts.uncapped,
        engineRoot: opts.engineRoot,
        fixturesRoot: opts.fixturesRoot,
        chromePath: opts.chromePath,
        browserVersion: mainRun.browserVersion || null,
      },
      build: buildInfo,
      serverRoutesOk: routeCheck.ok,
      routeChecks: routeCheck.routes,
      uncappedExtraArgs: UNCAPPED_EXTRA_ARGS.slice(),
      policy: gateResult.policy,
      gate: {
        ok: scenarioReportItems.every((s) => s.gateOk === true),
        policy: gateResult.policy,
        scenarios: gateResult.scenarios.map((g, idx) => ({
          id: g.id,
          origGateOk: scenarioReportItems[idx].origGateOk,
          auditGateOk: scenarioReportItems[idx].auditGateOk,
          recomputedGateOk: g.gateOk,
          gateOk: scenarioReportItems[idx].gateOk,
        })),
      },
      ok: scenarioReportItems.every((s) => s.gateOk === true),
      gateOk: scenarioReportItems.every((s) => s.gateOk === true),
      scenarios: scenarioReportItems,
      uncapped: uncappedRun,
      summaryText: buildSummary({ scenarios: scenarioReportItems }),
      elapsedMs: Date.now() - startWall,
    };

    if (uncappedRun && Array.isArray(uncappedRun.scenarios)) {
      report.uncappedSummary = uncappedRun.scenarios.map((s) => ({
        id: s.id,
        mode: s.mode,
        origRafFpsMedian: s.orig && s.orig.rafFps ? s.orig.rafFps.median : null,
        auditRafFpsMedian: s.audit && s.audit.rafFps ? s.audit.rafFps.median : null,
        origTaskBusyRatioMedian: s.orig && s.orig.taskBusyRatio ? s.orig.taskBusyRatio.median : null,
        auditTaskBusyRatioMedian: s.audit && s.audit.taskBusyRatio ? s.audit.taskBusyRatio.median : null,
        origGateOk: s.origGateOk,
        auditGateOk: s.auditGateOk,
        gateOk: s.gateOk,
        windowValid: false,
      }));
    }
  } catch (err) {
    fatalErrors.push(String(err && err.stack ? err.stack : err));
    report = {
      schema: SCHEMA,
      mission: 'M825',
      windowValid: false,
      windowValidReasons: WINDOW_VALID_REASONS.slice(),
      formalGates: { M1: 'not-passed/unverified', M2: 'not-passed/unverified', M3: 'not-passed/unverified', L3: 'not-passed/unverified', L4: 'not-passed/unverified' },
      ok: false,
      gateOk: false,
      fatalError: String(err && err.message ? err.message : err),
      errors: fatalErrors,
      scenarios: [],
      elapsedMs: Date.now() - startWall,
    };
  } finally {
    if (serverHandle) {
      try { await serverHandle.close(); } catch {}
    }
    if (slot && typeof slot.release === 'function') {
      try { await slot.release(); } catch {}
    }
  }

  const outJson = path.join(opts.outDir, 'summary.json');
  const outReportJson = path.join(opts.outDir, 'report.json');
  fs.writeFileSync(outJson, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  fs.writeFileSync(outReportJson, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(opts.outDir, 'summary.txt'), `${report.summaryText || report.fatalError || ''}\n`, 'utf8');
  return { report, summaryPath: outJson, reportPath: outReportJson, outDir: opts.outDir };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  let parsed;
  try {
    parsed = parseStressArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`[run-stress] 参数错误: ${err.message}\n`);
    process.exit(err instanceof UsageConfigError ? 2 : 1);
  }
  if (parsed.help) {
    process.stdout.write(`${formatHelp()}\n`);
    process.exit(0);
  }
  try {
    const { report, summaryPath } = await runStress(parsed);
    if (report.summaryText) process.stdout.write(`${report.summaryText}\n`);
    process.stdout.write(`summary: ${summaryPath}\n`);
    process.stdout.write(`windowValid=${report.windowValid} ok=${report.ok} gateOk=${report.gateOk}\n`);
    process.exit(report.ok ? 0 : 1);
  } catch (err) {
    if (err instanceof UsageConfigError) {
      process.stderr.write(`[run-stress] 拒绝执行: ${err.message}\n`);
      process.exit(2);
    }
    process.stderr.write(`[run-stress] 异常: ${err && err.stack ? err.stack : String(err)}\n`);
    process.exit(1);
  }
}
