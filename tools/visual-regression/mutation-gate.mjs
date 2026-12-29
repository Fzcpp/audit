#!/usr/bin/env node
/**
 * 主界面视觉/交互门自身判官非空洞验证（变异门 harness v1，M501）。
 *
 * 对每款目标游戏在真实 Chrome 里先跑未变异基线（要求目标硬检查为绿，否则判
 * vacuousBaseline，绝不把基线本来就红的项算作抓到变异），再在全新 browser context
 * 注入对应真实缺陷变异（不改 checks.mjs、不放宽任何阈值），要求：
 * AIR1 专属四项（air1-no-ready/air1-renderedtext-missing/air1-fabricated/air1-blank-canvas）
 * 只在 kind='air1-webgl2' 页有意义：overlay 基线必然 vacuousBaseline 如实登记，
 * 不拿 overlay 冒充 AIR1 抓获；AIR1 页跑旧 overlay spec 时 baseline 的 AIR1 门
 * 以主门同口径判定（collectAuditCase 按 adapterKind 分流，见 CONTRACT.md §6）。
 *   - 变异后目标检查 checks[targetCheck] === false（degraded 特判 checks.degraded===true）；
 *   - 变异后门整体判定 evaluation.pass === false；
 *   - 变异确实已施加（window.__mutationApplied === true，flow 为脚本已注入）。
 * 8 类变异全部被真实判官判红才算 summary.pass=true / exit 0；任一变种漏抓或基线空洞 exit 1；
 * 参数/环境错误（含 --out 指向 audit/reports）exit 2。
 *
 * 用法：
 *   node tools/visual-regression/mutation-gate.mjs \
 *     --site-root <含 games/ 与 audit/ 的站点根> --out <报告输出目录> [选项]
 *
 * 选项：
 *   --games a,b          默认 boxhead,random-dice
 *   --chrome <path>      Chrome 可执行路径（默认 env.CHROME 或自动探测）
 *   --playwright-from <p> 解析 playwright-core 与 pngjs 的目录/package.json
 *   --ci                 CI 模式：跳过本机 .team/slots 槽位申请（报告记 ciMode:true）
 *
 * 纯函数（parseArgs / buildMutationSummary / assessCaseMutation / assessFlowMutation /
 * isForbiddenOutDir）与被 import 时的零副作用由 test/visual-regression/mutation-gate.test.mjs 钉住。
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DEFAULT_GATE_THRESHOLDS,
  resolveGateThresholds,
  computeRecall,
  findFabricatedTexts,
  countTextOverlaps,
  computeMaskedPaintDiff,
  findFlatTextRegions,
  countDuplicateRenderedTexts,
  evaluateCaseGate,
} from './checks.mjs';
import { FLOW_CASES } from './flow-cases.mjs';
import {
  GateCliError,
  collectVisibleTextsInPage,
  collectAuditSnapshotInPage,
  mergeAuditSnapshot,
  hideOriginalCanvasesForUiShotInPage,
  restoreOriginalCanvasesAfterUiShotInPage,
  collectAuditBadgeRectInPage,
  collectAuditBadgeClickableInPage,
  buildUiPixelMaskRects,
  installDeterministicRandom,
  resolveOriginalEntryRel,
  resolveAuditEntryRel,
  isAuditReportsPath,
  resolveOutDir,
  acquireVisualGateSlot,
  releaseVisualGateSlot,
  findSlotsDir,
  resolveChromeExecutable,
  loadPlaywrightAndPng,
  runGameFlow,
  runAir1GameFlow,
} from './main-screen-gate.mjs';
import {
  classifyAdapterKind,
  evaluateAir1Boot,
  deriveAir1TextEvidence,
  evaluateAir1Texts,
  evaluateAir1PixelDiff,
  collectAir1SnapshotInPage,
  resolveFlowExpectText,
  resolveFlowStepText,
} from './air1.mjs';

export { resolveFlowExpectText, resolveFlowStepText };

export const TOOL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
export const AUDIT_DIR = path.resolve(TOOL_DIR, '..', '..');

export const MUTATION_GATE_SCHEMA = 'audit-main-screen-mutation-gate/1';

export const DEFAULT_MUTATION_GAMES = Object.freeze(['boxhead', 'random-dice']);
export const DEFAULT_PLAYWRIGHT_FROM = 'D:/Projects2027/lowpoly-game/typora-wt-audit';
export const DEFAULT_CHROME_FALLBACK = 'C:/Program Files/Google/Chrome/Application/chrome.exe';

export const VIEWPORT = Object.freeze({ width: 1280, height: 800, label: '1280x800' });
export const TIMELINE_MS = 3600;
export const SETTLE_EXTRA_MS = 600;

export const MUTATION_SPECS = Object.freeze([
  Object.freeze({
    id: 'missing-texts',
    title: '删除部分可见文本（renderedText 移除 + DOM 隐藏）',
    targetCheck: 'recallPass',
    scope: 'case',
  }),
  Object.freeze({
    id: 'fabricated-label',
    title: '注入原版不存在的 WebGL 占位文本',
    targetCheck: 'fabricatedPass',
    scope: 'case',
  }),
  Object.freeze({
    id: 'overlap-pair',
    title: '注入高交叠比且中心距达标的重叠文本对',
    targetCheck: 'overlapPass',
    scope: 'case',
  }),
  Object.freeze({
    id: 'large-color-blob',
    title: '大面积异色遮挡块（paintRatio 超上限）',
    targetCheck: 'paintPass',
    scope: 'case',
  }),
  Object.freeze({
    id: 'localized-blob',
    title: '局部高连通异色块（面积占比低但 blobMax 超限）',
    targetCheck: 'blobPass',
    scope: 'case',
  }),
  Object.freeze({
    id: 'area-mask-gaming',
    title: '放大审计徽标使像素掩码吞掉 >50% 视口',
    targetCheck: 'areaPass',
    scope: 'case',
  }),
  Object.freeze({
    id: 'degraded-snapshot',
    title: '破坏 __auditAdapter.renderedText 契约触发降级快照',
    targetCheck: 'degraded',
    scope: 'case',
  }),
  Object.freeze({
    id: 'flat-box-over-text',
    title: '纯色块盖住可见文字但保留 renderedText',
    targetCheck: 'textInkPass',
    scope: 'case',
  }),
  Object.freeze({
    id: 'duplicate-rendered-item',
    title: '同一字符串以两份重叠矩形上报/双画',
    targetCheck: 'duplicateTextPass',
    scope: 'case',
  }),
  Object.freeze({
    id: 'badge-occluded-by-layer',
    title: '高层遮罩拦截浮标切回原版点击',
    targetCheck: 'badgePass',
    scope: 'case',
  }),
  Object.freeze({
    id: 'flow-click-blocked',
    title: '全屏透明遮挡层拦截所有真实鼠标点击',
    targetCheck: 'flowPass',
    scope: 'flow',
  }),
  // ---- AIR1 专属负例（kind=air1-webgl2 路径；旧 overlay 负例全部保留在上）----
  // 浏览器 harness 里这四项变异脚本在 AIR1 页仅靠改写 __auditAdapter/dataset/渲染
  // 即可施加（不依赖 DOM，Harness 与主门同用 collectAir1SnapshotInPage 口径）；
  // overlay 页跑到 AIR1 spec 时 baseline 必然先红（adapterKind!=='air1'）→ vacuous，
  // 属预期如实登记（主门在 overlay 页不读 AIR1 门，变异门也不得拿 overlay 基线冒充）。
  Object.freeze({
    id: 'air1-no-ready',
    title: 'AIR1：ready 恒 false/dataset 非 ready → air1BootPass 红',
    targetCheck: 'air1BootPass',
    scope: 'case',
    adapterKind: 'air1',
  }),
  Object.freeze({
    id: 'air1-renderedtext-missing',
    title: 'AIR1：renderedText 缺失（非数组）→ air1TextPass 红（禁止 DOM 降级）',
    targetCheck: 'air1TextPass',
    scope: 'case',
    adapterKind: 'air1',
  }),
  Object.freeze({
    id: 'air1-fabricated',
    title: 'AIR1：注入原版不存在的 webgl 文本 → air1TextPass 红（防编造）',
    targetCheck: 'air1TextPass',
    scope: 'case',
    adapterKind: 'air1',
  }),
  Object.freeze({
    id: 'air1-blank-canvas',
    title: 'AIR1：#air-canvas 白屏/不绘制 → air1PixelPass 红（tol24 整页门）',
    targetCheck: 'air1PixelPass',
    scope: 'case',
    adapterKind: 'air1',
  }),
]);

const SPEC_BY_ID = new Map(MUTATION_SPECS.map((s) => [s.id, s]));
const CASE_TARGET_CHECKS = new Set([
  'recallPass', 'fabricatedPass', 'overlapPass', 'areaPass', 'paintPass', 'blobPass',
  'textInkPass', 'duplicateTextPass', 'badgePass',
]);
void CASE_TARGET_CHECKS;

// ---------------------------------------------------------------------------
// 纯函数：参数解析与路径守卫
export function parseArgs(argv = []) {
  if (!Array.isArray(argv)) throw new GateCliError('argv 必须为数组');
  const out = {
    siteRoot: null,
    out: null,
    games: [...DEFAULT_MUTATION_GAMES],
    chrome: process.env.CHROME || DEFAULT_CHROME_FALLBACK,
    playwrightFrom: DEFAULT_PLAYWRIGHT_FROM,
    ci: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const rawArg = argv[i];
    if (typeof rawArg !== 'string' || !rawArg.startsWith('--')) {
      throw new GateCliError(`未知参数: ${String(rawArg)}`);
    }
    const eq = rawArg.indexOf('=');
    const key = eq > 0 ? rawArg.slice(0, eq) : rawArg;
    const inlineVal = eq > 0 ? rawArg.slice(eq + 1) : undefined;
    const next = () => {
      if (inlineVal !== undefined) return inlineVal;
      i += 1;
      if (i >= argv.length || argv[i] === undefined || argv[i] === null) {
        throw new GateCliError(`参数 ${key} 缺少值`);
      }
      const v = String(argv[i]);
      if (v.startsWith('--')) throw new GateCliError(`参数 ${key} 缺少值（下一项是选项 ${v}）`);
      return v;
    };
    switch (key) {
      case '--site-root': out.siteRoot = next(); break;
      case '--out': out.out = next(); break;
      case '--games': {
        const list = next().split(',').map((s) => s.trim()).filter(Boolean);
        if (list.length === 0) throw new GateCliError('--games 不能为空');
        for (const g of list) {
          if (!/^[A-Za-z0-9_-]+$/.test(g)) throw new GateCliError(`--games 条目非法: "${g}"`);
        }
        out.games = [...new Set(list)];
        break;
      }
      case '--chrome': out.chrome = next(); break;
      case '--playwright-from': out.playwrightFrom = next(); break;
      case '--ci':
        if (inlineVal !== undefined) throw new GateCliError(`未知参数: ${rawArg}（布尔开关不接受 =值）`);
        out.ci = true;
        break;
      default:
        throw new GateCliError(`未知参数: ${rawArg}`);
    }
  }
  return out;
}

export function isForbiddenOutDir(absOut, auditDir = AUDIT_DIR) {
  if (!absOut || typeof absOut !== 'string') return true;
  const abs = path.resolve(absOut);
  if (isAuditReportsPath(abs, auditDir) || isAuditReportsPath(abs)) return true;
  const normLower = abs.replace(/\\/g, '/').toLowerCase();
  return normLower.includes('/audit/reports');
}

// ---------------------------------------------------------------------------
// 纯函数：非空洞判定与汇总（供真实 CLI 与纯 Node 单测共用）
export function assessCaseMutation(spec, baseline, mutated) {
  const baseOk = Boolean(baseline && baseline.metrics && baseline.evaluation
    && baseline.evaluation.checks && typeof baseline.evaluation.pass === 'boolean');
  const mutOk = Boolean(mutated && mutated.metrics && mutated.evaluation
    && mutated.evaluation.checks && typeof mutated.evaluation.pass === 'boolean');
  const specId = spec && spec.id;
  const targetCheck = spec && spec.targetCheck;

  let baselineTargetPass = false;
  let mutatedTargetPass = false;
  if (spec && spec.adapterKind === 'air1') {
    // AIR1 专属：基线必须先是 air1 且目标检查为绿，变异后目标检查为红才算抓到；
    // overlay 基线（无 air1BootPass 等键）一律 vacuousBaseline，如实登记不冒充。
    baselineTargetPass = baseOk
      && baseline.metrics && baseline.metrics.adapterKind === 'air1'
      && baseline.evaluation.checks && baseline.evaluation.checks[targetCheck] === true;
    mutatedTargetPass = mutOk
      && mutated.metrics && mutated.metrics.adapterKind === 'air1'
      && mutated.evaluation.checks && mutated.evaluation.checks[targetCheck] === false;
  } else if (targetCheck === 'degraded') {
    baselineTargetPass = baseOk
      && baseline.metrics.degradedSnapshot === false
      && baseline.evaluation.checks.recallPass === true;
    mutatedTargetPass = mutOk
      && mutated.metrics.degradedSnapshot === true
      && mutated.evaluation.checks.degraded === true;
  } else {
    baselineTargetPass = baseOk && baseline.evaluation.checks[targetCheck] === true;
    mutatedTargetPass = mutOk && mutated.evaluation.checks[targetCheck] === false;
  }

  const baselineRunError = (baseline && (baseline.error || baseline.bootError || baseline.mutationApplied === false)) || null;
  const mutatedRunError = (mutated && (mutated.error || mutated.mutationWaitError
    || (specId && mutated.mutationApplied !== true))) || null;
  const baselineUsable = baseOk && !baselineRunError;
  const vacuousBaseline = !baselineUsable || baselineTargetPass !== true;
  const caught = Boolean(
    !vacuousBaseline
    && mutOk
    && !mutatedRunError
    && mutatedTargetPass
    && mutated.evaluation.pass === false,
  );
  return {
    game: null,
    id: specId,
    scope: 'case',
    targetCheck,
    baselineTargetPass: Boolean(baselineTargetPass),
    mutatedTargetPass: Boolean(mutatedTargetPass),
    baselinePass: baseOk ? baseline.evaluation.pass : null,
    mutatedPass: mutOk ? mutated.evaluation.pass : null,
    caught,
    vacuousBaseline: Boolean(vacuousBaseline),
    ok: caught,
    ...(baselineRunError ? { baselineError: String(baselineRunError) } : {}),
    ...(mutatedRunError ? { mutatedError: String(mutatedRunError) } : {}),
    ...(targetCheck === 'paintPass' || (mutOk && typeof mutated.evaluation.checks.paintPass === 'boolean')
      ? { paintPassStillTrue: Boolean(mutOk && mutated.evaluation.checks.paintPass === true) } : {}),
  };
}

export function assessFlowMutation(spec, baseline, mutated) {
  const baseFlowPass = Boolean(baseline && baseline.flowPass === true);
  const mutatedReason = mutated && typeof mutated.reason === 'string' ? mutated.reason : '';
  const vacuousBaseline = !baseFlowPass;
  const caught = Boolean(
    !vacuousBaseline
    && mutated
    && mutated.flowPass === false
    && typeof mutated.reason === 'string'
    && mutated.reason.length > 0,
  );
  return {
    game: null,
    id: spec && spec.id,
    scope: 'flow',
    targetCheck: (spec && spec.targetCheck) || 'flowPass',
    baselineFlowPass: baseline ? baseline.flowPass : null,
    mutatedFlowPass: mutated ? mutated.flowPass : null,
    baselineStepsRun: baseline ? baseline.stepsRun : null,
    mutatedStepsRun: mutated ? mutated.stepsRun : null,
    baselineReason: baseline ? baseline.reason : null,
    mutatedReason: mutated ? mutated.reason : null,
    mutatedFailed: mutated && Array.isArray(mutated.failed) ? mutated.failed : [],
    caught,
    vacuousBaseline,
    ok: caught,
  };
}

export function buildMutationSummary(results) {
  const list = Array.isArray(results) ? results : [];
  const total = list.length;
  const passedCount = list.filter((r) => r && r.ok === true && r.caught === true && !r.vacuousBaseline).length;
  const caught = list.filter((r) => r && r.caught === true).length;
  return {
    total,
    caught,
    failed: total - passedCount,
    pass: total > 0 && passedCount === total,
  };
}

// ---------------------------------------------------------------------------
// 页面内变异脚本（自包含函数，HTTP 服务以 fn.toString() 注入 <script>，不使用动态代码执行 API）
function pageMutationMain(mutId) {
  window.__mutationApplied = false;
  var MARK = '__mutInjected';

  function hasTag(item, tag) {
    return Boolean(item && item.__mutTag === tag);
  }

  function stripTagged(arr, tag) {
    if (!Array.isArray(arr)) return;
    for (var i = arr.length - 1; i >= 0; i -= 1) {
      if (hasTag(arr[i], tag)) arr.splice(i, 1);
    }
  }

  function startIntervalGuard(onApply, markAppliedAt) {
    var appliedOnce = false;
    var threshold = typeof markAppliedAt === 'number' ? markAppliedAt : 3200;
    var timer = setInterval(function () {
      try {
        var adapter = window.__auditAdapter;
        if (!adapter || adapter.ready !== true) return;
        if (performance.now() < threshold) return;
        onApply(adapter);
        if (!appliedOnce) {
          appliedOnce = true;
          window.__mutationApplied = true;
        }
      } catch (err) {
        window.__mutationLastError = String(err && err.message ? err.message : err);
      }
    }, 100);
    return timer;
  }

  function findDomParentsForTexts(targetTexts) {
    var parents = [];
    if (!document.body) return parents;
    var wanted = {};
    for (var i = 0; i < targetTexts.length; i += 1) {
      wanted[String(targetTexts[i]).replace(/\s+/g, ' ').trim()] = true;
    }
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
    var node;
    while ((node = walker.nextNode())) {
      var norm = String(node.nodeValue || '').replace(/\s+/g, ' ').trim();
      if (!norm || !wanted[norm]) continue;
      var p = node.parentElement;
      if (!p || p.id === 'audit-ui-badge') continue;
      if (parents.indexOf(p) === -1) parents.push(p);
    }
    return parents;
  }

  function insertFixedBlob(id, leftPct, topPct, widthPct, heightPct) {
    var existing = document.getElementById(id);
    if (existing) return existing;
    var el = document.createElement('div');
    el.id = id;
    el.setAttribute('data-mut-blob', '1');
    el.style.cssText = 'position:fixed;left:' + leftPct + '%;top:' + topPct + '%;width:'
      + widthPct + '%;height:' + heightPct + '%;background:rgb(255,0,255);z-index:2147483600;pointer-events:none;';
    (document.body || document.documentElement).appendChild(el);
    return el;
  }

  // ---- AIR1 变异（零 DOM 依赖：只改 __auditAdapter/dataset/#air-canvas 绘制）----
  if (mutId === 'air1-no-ready') {
    var nrEnsure = function () {
      var ad = window.__auditAdapter;
      if (!ad || ad.kind !== 'air1-webgl2') return;
      ad.ready = false;
      if (document.documentElement && document.documentElement.dataset) {
        document.documentElement.dataset.auditAdapterState = 'error';
      }
      window.__mutationApplied = true;
    };
    nrEnsure();
    setInterval(nrEnsure, 50);
    return;
  }

  if (mutId === 'air1-renderedtext-missing') {
    var rmEnsure = function () {
      var ad = window.__auditAdapter;
      if (!ad || ad.kind !== 'air1-webgl2') return;
      ad.renderedText = null; // 非数组：AIR1 路径无降级通道，必须 fail-closed
      window.__mutationApplied = true;
    };
    rmEnsure();
    setInterval(rmEnsure, 50);
    return;
  }

  if (mutId === 'air1-fabricated') {
    var afEnsure = function () {
      var ad = window.__auditAdapter;
      if (!ad || ad.kind !== 'air1-webgl2' || !Array.isArray(ad.renderedText)) return;
      var tag = '夔鼍赑屃魑魅AIR1';
      var found = false;
      for (var i = 0; i < ad.renderedText.length; i += 1) {
        if (ad.renderedText[i] && ad.renderedText[i].text === tag) found = true;
      }
      if (!found) {
        ad.renderedText.push({
          text: tag, rect: [30, 30, 200, 28], source: 'webgl', __mutTag: mutId,
        });
      }
      window.__mutationApplied = true;
    };
    afEnsure();
    setInterval(afEnsure, 100);
    return;
  }

  if (mutId === 'air1-blank-canvas') {
    var abEnsure = function () {
      var cvs = document.getElementById('air-canvas');
      if (!cvs) return;
      try {
        var ctx2d = cvs.getContext('2d');
        if (ctx2d) {
          ctx2d.fillStyle = '#ffffff';
          ctx2d.fillRect(0, 0, cvs.width || 1280, cvs.height || 800);
        }
      } catch (e) { /* getContext 失败不吞：下方标记仍判 applied，像素门会如实红 */ }
      // WebGL canvas 无法 2d 覆盖时改置底纯色背景层（整页截图必变白，tol24 必红）。
      if (!document.getElementById('__mut_air1_blank')) {
        var div = document.createElement('div');
        div.id = '__mut_air1_blank';
        div.style.cssText = 'position:fixed;left:0;top:0;width:100vw;height:100vh;background:#fff;z-index:2147483645;pointer-events:none;';
        (document.body || document.documentElement).appendChild(div);
      }
      window.__mutationApplied = true;
    };
    abEnsure();
    setInterval(abEnsure, 100);
    return;
  }

  if (mutId === 'flow-click-blocked') {
    var ensureBlocker = function () {
      if (!document.body) return;
      var div = document.getElementById('__mut_flow_blocker');
      if (!div) {
        div = document.createElement('div');
        div.id = '__mut_flow_blocker';
        div.style.cssText = 'position:fixed;left:0;top:0;width:100vw;height:100vh;z-index:2147483647;background:rgba(1,2,3,0.01);';
        document.body.appendChild(div);
      }
    };
    ensureBlocker();
    setInterval(ensureBlocker, 50);
    window.__mutationApplied = true;
    return;
  }

  if (mutId === 'large-color-blob' || mutId === 'localized-blob') {
    var place = function () {
      if (mutId === 'large-color-blob') insertFixedBlob('__mut_blob_big', 8, 8, 42, 42);
      else insertFixedBlob('__mut_blob_local', 10, 10, 20, 20);
    };
    place();
    setInterval(place, 100);
    window.__mutationApplied = true;
    return;
  }

  function wrapAdapterPublication(transformFn, onReadyFlag) {
    var current = window.__auditAdapter;
    var applyTo = function (val) {
      try {
        return transformFn(val);
      } catch (err) {
        window.__mutationLastError = String(err && err.message ? err.message : err);
        return val;
      }
    };
    try {
      var desc = Object.getOwnPropertyDescriptor(window, '__auditAdapter');
      if (!desc || desc.configurable !== false) {
        current = applyTo(current);
        Object.defineProperty(window, '__auditAdapter', {
          configurable: true,
          enumerable: true,
          get: function () { return current; },
          set: function (next) { current = applyTo(next); },
        });
      }
    } catch (err) {
      window.__mutationWrapError = String(err && err.message ? err.message : err);
    }
    current = applyTo(current);
    setInterval(function () {
      current = applyTo(current);
      try {
        if (window.__auditAdapter !== current) window.__auditAdapter = current;
      } catch (e) { /* ignore */ }
      if (onReadyFlag && !window.__mutationApplied && onReadyFlag()) {
        window.__mutationApplied = true;
      }
    }, 50);
    if (!onReadyFlag || onReadyFlag()) window.__mutationApplied = true;
  }

  if (mutId === 'missing-texts') {
    var toRemove = [];
    var drop = null;
    wrapAdapterPublication(function (adapter) {
      if (!adapter || typeof adapter !== 'object') return adapter;
      if (!Array.isArray(adapter.renderedText)) return adapter;
      if (toRemove.length === 0) {
        var eligible = [];
        for (var i = 0; i < adapter.renderedText.length; i += 1) {
          var it = adapter.renderedText[i];
          var t = it && typeof it.text === 'string' ? it.text.replace(/\s+/g, ' ').trim() : '';
          if (t.length >= 2 && eligible.indexOf(t) === -1) eligible.push(t);
        }
        if (eligible.length === 0) return adapter;
        var pickedIdx = [];
        for (var k = 0; k < eligible.length; k += 2) pickedIdx.push(k);
        var minPick = Math.min(2, eligible.length);
        for (var m = 0; m < eligible.length && pickedIdx.length < minPick; m += 1) {
          if (pickedIdx.indexOf(m) === -1) pickedIdx.push(m);
        }
        for (var j = 0; j < pickedIdx.length; j += 1) toRemove.push(eligible[pickedIdx[j]]);
        drop = {};
        for (var d = 0; d < toRemove.length; d += 1) drop[toRemove[d]] = true;
        window.__mutRemovedTexts = toRemove.slice();
      }
      adapter.renderedText = adapter.renderedText.filter(function (item) {
        if (!item || typeof item.text !== 'string') return true;
        return !drop[item.text.replace(/\s+/g, ' ').trim()];
      });
      var parents = findDomParentsForTexts(toRemove);
      for (var p = 0; p < parents.length; p += 1) {
        var st = parents[p].style;
        if (st.getPropertyValue('visibility') !== 'hidden' || st.getPropertyPriority('visibility') !== 'important') {
          st.setProperty('visibility', 'hidden', 'important');
        }
      }
      window.__mutRemovedCount = toRemove.length;
      return adapter;
    }, function () {
      return toRemove.length > 0;
    });
    return;
  }

  if (mutId === 'fabricated-label') {
    var fabItems = [
      { text: '夔鼍赑屃魑魅', rect: [30, 30, 160, 24], source: 'webgl', occluded: false },
      { text: '夔鼍赑屃魍魉', rect: [30, 60, 160, 24], source: 'webgl', occluded: false },
    ];
    for (var f = 0; f < fabItems.length; f += 1) fabItems[f].__mutTag = 'fabricated-label';
    wrapAdapterPublication(function (adapter) {
      if (!adapter || typeof adapter !== 'object' || !Array.isArray(adapter.renderedText)) return adapter;
      stripTagged(adapter.renderedText, 'fabricated-label');
      for (var i = 0; i < fabItems.length; i += 1) {
        adapter.renderedText.push(Object.assign({}, fabItems[i]));
      }
      return adapter;
    }, null);
    return;
  }

  if (mutId === 'overlap-pair') {
    wrapAdapterPublication(function (adapter) {
      if (!adapter || typeof adapter !== 'object' || !Array.isArray(adapter.renderedText)) return adapter;
      var rt = adapter.renderedText;
      stripTagged(rt, 'overlap-pair');
      var pair = [];
      for (var i = 0; i < rt.length; i += 1) {
        var it = rt[i];
        if (!it || it.__mutTag) continue;
        var r = it.rect;
        var valid = Array.isArray(r) && r.length >= 4
          && r.slice(0, 4).every(function (v) { return typeof v === 'number' && isFinite(v); })
          && r[2] > 2 && r[3] > 2;
        if (it.occluded !== true && valid && it.text) pair.push(it);
        if (pair.length >= 2) break;
      }
      var a = pair[0] || null;
      var b = pair[1] || null;
      var rectA = a ? [a.rect[0], a.rect[1], a.rect[2], a.rect[3]] : [100, 100, 120, 24];
      var rectB = [
        rectA[0] + rectA[2] * 0.3,
        rectA[1] + rectA[3] * 0.5,
        rectA[2],
        rectA[3],
      ];
      var src = a && (a.source === 'dom' || a.source === 'webgl') ? a.source : 'webgl';
      var t1 = a ? String(a.text) : '重叠甲样例';
      var t2 = b && String(b.text) !== t1 ? String(b.text) : (t1 + '叠');
      rt.push({ text: t1, rect: rectA, source: src, occluded: false, __mutTag: 'overlap-pair' });
      rt.push({ text: t2, rect: rectB, source: src, occluded: false, __mutTag: 'overlap-pair' });
      return adapter;
    }, null);
    return;
  }

  if (mutId === 'area-mask-gaming') {
    startIntervalGuard(function () {
      var badge = document.getElementById('audit-ui-badge');
      if (badge) {
        badge.style.position = 'fixed';
        badge.style.left = '5vw';
        badge.style.top = '5vh';
        badge.style.width = '90vw';
        badge.style.height = '90vh';
        badge.style.right = 'auto';
        badge.style.bottom = 'auto';
        badge.style.transform = 'none';
        badge.style.maxWidth = 'none';
        badge.style.maxHeight = 'none';
        window.__mutAreaMethod = 'dom-badge-rect';
      } else {
        window.__mutAreaMethod = 'synthetic-badge-rect';
      }
      window.__mutAreaApplied = true;
    }, 600);
    return;
  }

  if (mutId === 'flat-box-over-text') {
    var coverRect = null;
    var coverBg = 'rgb(30,36,30)';
    var ensureFlatCover = function () {
      if (!coverRect) {
        var ad = window.__auditAdapter;
        var list = ad && Array.isArray(ad.renderedText) ? ad.renderedText : [];
        var want = [];
        for (var i = 0; i < list.length; i += 1) {
          var it = list[i];
          if (!it || it.occluded === true) continue;
          var r = it.rect;
          if (!Array.isArray(r) || !(r[2] >= 40 && r[3] >= 16)) continue;
          var t = String(it.text || '').replace(/\s+/g, '');
          if (t.length < 2) continue;
          want.push({ text: t, top: r[1], w: r[2] });
        }
        want.sort(function (a, b) { return (a.top - b.top) || (b.w - a.w); });
        if (!want.length || !document.body) return;
        var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
        var best = null;
        var node;
        while ((node = walker.nextNode())) {
          var norm = String(node.nodeValue || '').replace(/\s+/g, '');
          if (!norm) continue;
          for (var j = 0; j < want.length; j += 1) {
            if (norm === want[j].text) {
              var cand = { node: node, rank: j };
              if (!best || cand.rank < best.rank) best = cand;
              break;
            }
          }
        }
        if (!best) return;
        var p = best.node.parentElement;
        var rg = document.createRange();
        rg.selectNodeContents(best.node);
        var rr = rg.getBoundingClientRect();
        if (!(rr.width >= 8 && rr.height >= 8 && rr.width * rr.height <= 40000)) return;
        coverRect = [rr.left, rr.top, rr.width, rr.height];
        window.__mutFlatCoverRect = coverRect.slice();
        window.__mutFlatCoverBg = coverBg;
      }
      if (!document.body) return;
      var div = document.getElementById('__mut_flat_cover');
      if (!div) {
        div = document.createElement('div');
        div.id = '__mut_flat_cover';
        div.style.cssText = 'position:fixed;left:' + coverRect[0] + 'px;top:' + coverRect[1] + 'px;width:' + coverRect[2] + 'px;height:' + coverRect[3]
          + 'px;background:' + coverBg + ';z-index:2147483640;pointer-events:none;';
        document.body.appendChild(div);
      }
      window.__mutationApplied = true;
    };
    ensureFlatCover();
    setInterval(ensureFlatCover, 100);
    return;
  }

  if (mutId === 'duplicate-rendered-item') {
    wrapAdapterPublication(function (adapter) {
      if (!adapter || typeof adapter !== 'object' || !Array.isArray(adapter.renderedText)) return adapter;
      var rt = adapter.renderedText;
      stripTagged(rt, 'duplicate-rendered-item');
      var picked = null;
      for (var i = 0; i < rt.length; i += 1) {
        var it = rt[i];
        if (!it || it.__mutTag || it.occluded === true) continue;
        var t = String(it.text || '').replace(/\s+/g, ' ').trim();
        if (t.length < 2) continue;
        var r = it.rect;
        if (!Array.isArray(r) || r.length < 4 || !(r[2] > 0 && r[3] > 0)) continue;
        picked = it;
        break;
      }
      if (picked) {
        rt.push({
          text: picked.text,
          rect: [picked.rect[0], picked.rect[1], picked.rect[2], picked.rect[3]],
          source: picked.source === 'webgl' ? 'dom' : 'webgl',
          occluded: false,
          __mutTag: 'duplicate-rendered-item',
        });
      }
      return adapter;
    }, function () {
      var ad = window.__auditAdapter;
      if (!ad || !Array.isArray(ad.renderedText)) return false;
      for (var k = 0; k < ad.renderedText.length; k += 1) {
        if (ad.renderedText[k] && ad.renderedText[k].__mutTag === 'duplicate-rendered-item') return true;
      }
      return false;
    });
    return;
  }

  if (mutId === 'badge-occluded-by-layer') {
    var ensureBadgeCover = function () {
      if (!document.body) return;
      var div = document.getElementById('__mut_badge_cover');
      if (!div) {
        div = document.createElement('div');
        div.id = '__mut_badge_cover';
        div.style.cssText = 'position:fixed;left:0;top:0;width:100vw;height:100vh;z-index:2147483646;background:rgba(0,0,0,0.01);pointer-events:auto;';
        document.body.appendChild(div);
      }
      window.__mutationApplied = true;
    };
    ensureBadgeCover();
    setInterval(ensureBadgeCover, 50);
    return;
  }

  if (mutId === 'degraded-snapshot') {
    var degradedObj = {
      ready: true,
      renderedText: null,
      drawnTextRuns: null,
      textRuns: null,
      drawnTexts: null,
    };
    wrapAdapterPublication(function () {
      return degradedObj;
    }, null);
    window.__mutDegradedInstalled = true;
    return;
  }

  window.__mutationUnknownSpec = String(mutId);
}

function buildInjectedScriptTag(mutId) {
  return `<script>(${pageMutationMain.toString()})(${JSON.stringify(mutId)});</script>`;
}

export function injectMutationIntoHtml(html, mutId) {
  const spec = SPEC_BY_ID.get(mutId);
  if (!spec) return html;
  const tag = buildInjectedScriptTag(spec.id);
  const lower = html.toLowerCase();
  const idx = lower.lastIndexOf('</body>');
  if (idx >= 0) return html.slice(0, idx) + tag + html.slice(idx);
  return html + tag;
}

const HTTP_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

export function startMutationServer(siteRoot) {
  const rootAbs = path.resolve(siteRoot);
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }
    let parsed;
    try {
      parsed = new URL(String(req.url || '/'), 'http://127.0.0.1');
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('bad-request');
      return;
    }
    let decoded;
    try {
      decoded = decodeURIComponent(parsed.pathname || '/');
    } catch {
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
      if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
        filePath = path.join(filePath, 'index.html');
      }
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('Not Found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      const contentType = HTTP_MIME[ext] || 'application/octet-stream';
      const mutId = parsed.searchParams.get('__mut');
      const isAuditIndex = /^\/audit\/([^/]+)\/index\.html$/i.test(decoded.replace(/\\/g, '/'));
      if (ext === '.html' && isAuditIndex && mutId && SPEC_BY_ID.has(mutId)) {
        const html = fs.readFileSync(filePath, 'utf8');
        const body = Buffer.from(injectMutationIntoHtml(html, mutId), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': String(body.length),
          'Cache-Control': 'no-store',
        });
        if (method === 'HEAD') res.end(); else res.end(body);
        return;
      }
      const buf = fs.readFileSync(filePath);
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': String(buf.length),
        'Cache-Control': 'no-store',
      });
      if (method === 'HEAD') res.end(); else res.end(buf);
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
          await new Promise((r) => server.close(() => r()));
        },
      });
    });
  });
}

// ---------------------------------------------------------------------------
// 浏览器采集（与 main-screen-gate.mjs 1026–1104 同口径，每个 context 独立并关闭）
async function captureUiScreenshot(page) {
  await page.evaluate(hideOriginalCanvasesForUiShotInPage);
  try {
    return await page.screenshot({ type: 'png' });
  } finally {
    await page.evaluate(restoreOriginalCanvasesAfterUiShotInPage);
  }
}

async function collectOriginalForGame(browser, { baseUrl, siteRoot, gameId, PNG }) {
  const entryRel = resolveOriginalEntryRel(siteRoot, gameId);
  if (!entryRel) {
    throw new GateCliError(`游戏 ${gameId} 原版入口不存在（${siteRoot}/games/${gameId} 缺 lowpoly.json entry 与 game.html/index.html）`);
  }
  const context = await browser.newContext({
    viewport: { width: VIEWPORT.width, height: VIEWPORT.height },
    deviceScaleFactor: 1,
  });
  await installDeterministicRandom(context);
  try {
    const page = await context.newPage();
    const originalUrl = `${baseUrl}/${entryRel}`;
    await page.goto(originalUrl, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction((ms) => performance.now() >= ms, TIMELINE_MS, { timeout: 15000 }).catch(() => {});
    const snapshot = await page.evaluate(collectVisibleTextsInPage);
    const fullShotBuf = await page.screenshot({ type: 'png' });
    const fullPng = PNG.sync.read(fullShotBuf);
    const uiShotBuf = await captureUiScreenshot(page);
    const png = PNG.sync.read(uiShotBuf);
    const sourceTexts = (snapshot.texts || [])
      .map((t) => ({ text: String((t && t.text) || '').replace(/\s+/g, ' ').trim(), rect: t && t.rect ? t.rect : null }))
      .filter((t) => t.text);
    return {
      originalUrl,
      sourceTexts,
      pageInnerText: snapshot.innerText || '',
      origUiImg: { width: png.width, height: png.height, data: png.data },
      originalFullImg: { width: fullPng.width, height: fullPng.height, data: fullPng.data },
      originalFullPngBuffer: fullShotBuf,
      originalUiPngBuffer: uiShotBuf,
    };
  } finally {
    await context.close().catch(() => {});
  }
}

async function collectAuditCase(browser, {
  auditUrl,
  origUiImg,
  originalFullImg,
  sourceTexts,
  pageInnerText,
  thresholds,
  PNG,
  isBaseline,
  specId,
}) {
  const context = await browser.newContext({
    viewport: { width: VIEWPORT.width, height: VIEWPORT.height },
    deviceScaleFactor: 1,
  });
  await installDeterministicRandom(context);
  if (isBaseline) {
    await context.addInitScript(() => { window.__mutationApplied = true; });
  }
  let out;
  try {
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(String(err && err.message ? err.message : err)));
    let navError = null;
    try {
      await page.goto(auditUrl, { waitUntil: 'load', timeout: 30000 });
    } catch (err) {
      navError = String(err && err.message ? err.message : err);
    }
    let bootError = navError;
    if (!bootError) {
      try {
        await page.waitForFunction(
          () => Boolean(window.__auditAdapter) && window.__auditAdapter.ready === true,
          null,
          { timeout: 25000 },
        );
      } catch {
        bootError = '等待 window.__auditAdapter.ready 超时 25000ms';
      }
    }
    let mutationWaitError = null;
    if (!bootError) {
      try {
        await page.waitForFunction(() => window.__mutationApplied === true, null, { timeout: 20000 });
      } catch {
        mutationWaitError = '等待 window.__mutationApplied === true 超时 20000ms';
      }
    }
    await page.waitForFunction((ms) => performance.now() >= ms, TIMELINE_MS, { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(SETTLE_EXTRA_MS);

    const air1Snapshot = await page.evaluate(collectAir1SnapshotInPage).catch(() => null);
    const classified = classifyAdapterKind(air1Snapshot || {});
    const adapterKind = classified.adapterKind;
    const isAir1 = adapterKind === 'air1';
    const air1Boot = isAir1 ? evaluateAir1Boot(air1Snapshot, {}) : null;
    const snapshot = await page.evaluate(collectAuditSnapshotInPage);
    const merged = mergeAuditSnapshot(snapshot);
    // AIR1 页整页只有 #air-canvas：禁止 captureUiScreenshot 隐藏 canvas；整页截图即审计帧。
    // overlay 页保持旧 UI 截图口径不变。
    const fullShotBuf = await page.screenshot({ type: 'png' });
    const uiShotBuf = isAir1 ? fullShotBuf : await captureUiScreenshot(page);
    const png = PNG.sync.read(uiShotBuf);
    const auditUiImg = { width: png.width, height: png.height, data: png.data };
    const badgeRect = isAir1 ? null : await page.evaluate(collectAuditBadgeRectInPage).catch(() => null);
    const badgeClickInfo = await page.evaluate(collectAuditBadgeClickableInPage).catch(() => ({ badgeClickable: false, hitTag: null }));
    const pageFlag = await page.evaluate(() => ({
      mutationApplied: window.__mutationApplied === true,
      mutAreaMethod: typeof window.__mutAreaMethod === 'string' ? window.__mutAreaMethod : null,
      removedCount: typeof window.__mutRemovedCount === 'number' ? window.__mutRemovedCount : null,
    })).catch(() => ({ mutationApplied: false, mutAreaMethod: null, removedCount: null }));

    let maskMethod = 'badge-default';
    let maskRects;
    if (specId === 'area-mask-gaming' && !isBaseline) {
      const badgeBigEnough = badgeRect && badgeRect.w >= VIEWPORT.width * 0.8 && badgeRect.h >= VIEWPORT.height * 0.8;
      if (badgeBigEnough) {
        maskRects = buildUiPixelMaskRects(badgeRect, VIEWPORT.width, VIEWPORT.height);
        maskMethod = 'dom-badge-rect';
      } else {
        maskRects = buildUiPixelMaskRects(
          { x: 0, y: 0, w: VIEWPORT.width * 0.9, h: VIEWPORT.height * 0.9 },
          VIEWPORT.width,
          VIEWPORT.height,
        );
        maskMethod = 'synthetic-badge-rect';
      }
    } else {
      maskRects = buildUiPixelMaskRects(badgeRect, VIEWPORT.width, VIEWPORT.height);
    }

    let paint = null;
    let paintError = null;
    let air1Pixel = null;
    let air1Texts = null;
    if (isAir1) {
      try {
        const refFull = originalFullImg || origUiImg;
        air1Pixel = evaluateAir1PixelDiff(refFull, auditUiImg, thresholds);
      } catch (err) {
        paintError = String(err && err.message ? err.message : err);
      }
      const evidence = deriveAir1TextEvidence(air1Snapshot || snapshot || {});
      air1Texts = evaluateAir1Texts(sourceTexts, evidence, pageInnerText || '', thresholds);
    } else {
      try {
        paint = computeMaskedPaintDiff(origUiImg, auditUiImg, maskRects, {
          pixelThreshold: thresholds.pixelAbsDiffThreshold,
        });
      } catch (err) {
        paintError = String(err && err.message ? err.message : err);
      }
    }

    const recallResult = isAir1 && air1Texts
      ? { recall: air1Texts.recall, total: air1Texts.recallTotal, matched: air1Texts.recallMatched, missingTexts: air1Texts.missingTexts }
      : computeRecall(sourceTexts, merged.renderedTexts);
    const fabricated = isAir1 && air1Texts ? air1Texts.fabricatedTexts
      : findFabricatedTexts(merged.webglTexts, sourceTexts, pageInnerText || '');
    const overlaps = isAir1 && air1Texts
      ? { textOverlapCount: air1Texts.textOverlapCount, textOverlaps: air1Texts.textOverlaps }
      : countTextOverlaps(merged.renderedTexts, { overlapRatioMin: thresholds.overlapRatioMin });
    const flatRegions = isAir1 ? [] : findFlatTextRegions(sourceTexts, origUiImg, auditUiImg);
    const dupRendered = isAir1 && air1Texts
      ? { duplicateCount: air1Texts.duplicateRenderedCount, samples: air1Texts.duplicateRenderedSamples }
      : countDuplicateRenderedTexts(merged.renderedTexts);

    const metrics = {
      adapterKind,
      flatTextCount: isAir1 ? null : flatRegions.length,
      flatTextSamples: flatRegions.slice(0, 5),
      duplicateRenderedCount: dupRendered.duplicateCount,
      duplicateRenderedSamples: dupRendered.samples,
      badgeClickable: badgeClickInfo ? badgeClickInfo.badgeClickable !== false : false,
      badgeClickHitTag: badgeClickInfo ? (badgeClickInfo.hitTag || null) : null,
      recall: recallResult.recall,
      recallTotal: recallResult.total,
      recallMatched: recallResult.matched,
      missingTexts: recallResult.missingTexts,
      fabricatedTexts: fabricated,
      textOverlapCount: overlaps.textOverlapCount,
      textOverlaps: overlaps.textOverlaps,
      totalPixels: isAir1 ? (air1Pixel ? air1Pixel.metrics.totalPixels : null) : (paint ? paint.totalPixels : null),
      maskedPixels: isAir1 ? 0 : (paint ? paint.maskedPixels : null),
      comparablePixels: isAir1 ? (air1Pixel ? air1Pixel.metrics.countedPixels : null) : (paint ? paint.comparablePixels : null),
      paintDiffPixels: isAir1 ? (air1Pixel ? air1Pixel.metrics.diffPixels : null) : (paint ? paint.paintDiffPixels : null),
      paintRatio: isAir1 ? null : (paint ? paint.paintRatio : null),
      blobMax: isAir1 ? null : (paint ? paint.blobMax : null),
      comparableRatio: isAir1 ? 1 : (paint ? paint.comparableRatio : null),
      comparableAreaRatio: isAir1 ? 1 : (paint ? paint.comparableRatio : null),
      degradedSnapshot: isAir1 && air1Texts ? air1Texts.degradedSnapshot : merged.degraded,
      bootError: bootError || paintError || null,
      pageErrorsAfterClick: 0,
    };
    if (isAir1) {
      metrics.emptyRenderedText = air1Texts ? air1Texts.emptyRenderedText : true;
      metrics.bootPrecheckPass = Boolean(air1Boot && !air1Boot.bootError && !bootError);
      if (!metrics.bootError && air1Boot && air1Boot.bootError) metrics.bootError = air1Boot.bootError;
      metrics.auditPageErrors = pageErrors.slice();
      metrics.auditPageErrorCount = pageErrors.length;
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
      } : null;
      metrics.air1FlowPass = null; // case 变异不跑 flow；flow 变异走 flow scope 单独判定
      metrics.datasetState = air1Snapshot ? air1Snapshot.datasetState : null;
      metrics.adapterSchema = classified.schema;
    }
    const evaluation = evaluateCaseGate(metrics, {
      thresholds,
      allowDegradedSnapshot: false,
    });

    out = {
      auditUrl,
      metrics,
      evaluation,
      badgeRect,
      maskRects,
      maskMethod,
      bootError: metrics.bootError,
      mutationApplied: pageFlag.mutationApplied,
      mutationWaitError,
      removedCount: pageFlag.removedCount,
      mutAreaMethod: pageFlag.mutAreaMethod,
      snapshotLevel: isAir1 && air1Texts ? air1Texts.snapshotLevel : merged.level,
      renderedTextCount: isAir1 && air1Texts ? air1Texts.recallTotal : merged.renderedTexts.length,
      adapterKind,
      pageErrors: pageErrors.slice(0, 10),
      auditUiPngBuffer: uiShotBuf,
      auditFullPngBuffer: fullShotBuf,
    };
  } catch (err) {
    out = {
      auditUrl,
      error: String(err && err.message ? err.message : err),
      metrics: null,
      evaluation: null,
      mutationApplied: false,
    };
  }
  await context.close().catch(() => {});
  return out;
}

function compactAuditRun(run) {
  if (!run) return null;
  const { auditUiPngBuffer, auditFullPngBuffer, ...rest } = run;
  return rest;
}

// ---------------------------------------------------------------------------
// 主流程（main 返回退出码，不直接调用 process.exit，便于纯 Node 测试与 CLI 复用）
export async function runMutationGate(args, options = {}) {
  const cwd = options.cwd || process.cwd();
  if (!args || !args.siteRoot) throw new GateCliError('缺少必填参数 --site-root <站点目录>');
  if (!args.out) throw new GateCliError('缺少必填参数 --out <报告输出目录>');
  const siteRoot = path.resolve(cwd, args.siteRoot);
  const outDir = path.resolve(resolveOutDir(args.out, cwd));
  if (!fs.existsSync(siteRoot) || !fs.statSync(siteRoot).isDirectory()) {
    throw new GateCliError(`--site-root 目录不存在: ${siteRoot}`);
  }
  if (isForbiddenOutDir(outDir, AUDIT_DIR)) {
    throw new GateCliError(`拒绝写入 audit/reports 目录（大小写不敏感守卫命中）: ${outDir}`);
  }
  if (isForbiddenOutDir(outDir, path.resolve(options.auditDir || AUDIT_DIR))) {
    throw new GateCliError(`拒绝写入 audit/reports 目录: ${outDir}`);
  }

  const env = options.env || process.env;
  const thresholds = resolveGateThresholds({}).thresholds;
  const { playwright, PNG } = options.deps || loadPlaywrightAndPng({
    playwrightFrom: args.playwrightFrom,
    env,
    cwd,
  });
  const chromeHit = options.chromeHit || resolveChromeExecutable({ explicit: args.chrome, env });
  if (!chromeHit || !chromeHit.path) {
    throw new GateCliError(`找不到 Chrome 可执行文件（--chrome=${args.chrome || '(空)'}，已尝试 ${(chromeHit && chromeHit.tried || []).join(', ')}）`);
  }

  fs.mkdirSync(outDir, { recursive: true });
  const startedAt = new Date().toISOString();
  let slotHandle = null;
  let server = null;
  let browser = null;
  const results = [];

  try {
    if (!args.ci) {
      const found = findSlotsDir({ cwd, siteRoot, auditDir: options.auditDir || AUDIT_DIR });
      if (!found) {
        throw new GateCliError('非 --ci 模式需要真实 .team/slots 目录（未找到；请在本机主检出运行或显式加 --ci）');
      }
      slotHandle = acquireVisualGateSlot(found.slotsDir, {});
    }

    server = await startMutationServer(siteRoot);
    browser = await playwright.chromium.launch({
      executablePath: chromeHit.path,
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });

    for (const gameId of args.games) {
      const auditRel = resolveAuditEntryRel(gameId);
      const normalAuditUrl = `${server.url}/${auditRel}`;
      const gameArtifactDir = path.join(outDir, gameId);
      fs.mkdirSync(gameArtifactDir, { recursive: true });

      const original = await collectOriginalForGame(browser, {
        baseUrl: server.url, siteRoot, gameId, PNG,
      });
      fs.writeFileSync(path.join(gameArtifactDir, 'original-ui.png'), original.originalUiPngBuffer);

      const baseline = await collectAuditCase(browser, {
        auditUrl: normalAuditUrl,
        origUiImg: original.origUiImg,
        originalFullImg: original.originalFullImg,
        sourceTexts: original.sourceTexts,
        pageInnerText: original.pageInnerText,
        thresholds,
        PNG,
        isBaseline: true,
        specId: 'baseline',
      });
      if (baseline.auditUiPngBuffer) {
        fs.writeFileSync(path.join(gameArtifactDir, 'baseline-audit-ui.png'), baseline.auditUiPngBuffer);
      }

      for (const spec of MUTATION_SPECS) {
        if (spec.scope !== 'case') continue;
        const mutUrl = `${normalAuditUrl}?__mut=${encodeURIComponent(spec.id)}`;
        const mutated = await collectAuditCase(browser, {
          auditUrl: mutUrl,
          origUiImg: original.origUiImg,
          originalFullImg: original.originalFullImg,
          sourceTexts: original.sourceTexts,
          pageInnerText: original.pageInnerText,
          thresholds,
          PNG,
          isBaseline: false,
          specId: spec.id,
        });
        if (mutated.auditUiPngBuffer) {
          fs.writeFileSync(path.join(gameArtifactDir, `${spec.id}-audit-ui.png`), mutated.auditUiPngBuffer);
        }
        const verdict = assessCaseMutation(spec, baseline, mutated);
        results.push({
          ...verdict,
          game: gameId,
          title: spec.title,
          targetCheckValue: {
            baseline: spec.targetCheck === 'degraded'
              ? baseline.metrics ? baseline.metrics.degradedSnapshot : null
              : (baseline.evaluation && baseline.evaluation.checks ? baseline.evaluation.checks[spec.targetCheck] : null),
            mutated: spec.targetCheck === 'degraded'
              ? mutated.metrics ? mutated.metrics.degradedSnapshot : null
              : (mutated.evaluation && mutated.evaluation.checks ? mutated.evaluation.checks[spec.targetCheck] : null),
          },
          maskMethod: mutated.maskMethod || null,
          removedCount: mutated.removedCount !== undefined ? mutated.removedCount : null,
          baseline: compactAuditRun(baseline),
          mutated: compactAuditRun(mutated),
        });
      }

      const flowSpec = MUTATION_SPECS.find((s) => s.scope === 'flow');
      const flowCase = FLOW_CASES[gameId] || null;
      if (!flowCase) {
        results.push({
          game: gameId,
          id: flowSpec.id,
          title: flowSpec.title,
          scope: 'flow',
          targetCheck: flowSpec.targetCheck,
          caught: false,
          ok: false,
          vacuousBaseline: true,
          reason: `FLOW_CASES 缺少游戏 ${gameId} 的流程定义（fail-closed）`,
        });
      } else {
        // flow 分流与主门一致：AIR1 页用 runAir1GameFlow（文案点击），overlay 用 runGameFlow。
        // baseline 的 adapterKind 已在 collectAuditCase 探得，直接复用不另开探针 context。
        const flowIsAir1 = baseline && baseline.adapterKind === 'air1';
        const runFlow = flowIsAir1 ? runAir1GameFlow : runGameFlow;
        const baseFlowCfg = flowIsAir1
          ? { auditUrl: normalAuditUrl, bootTimeoutMs: 25000 }
          : { auditUrl: normalAuditUrl, waitAdapterReady: true, bootTimeoutMs: 25000 };
        const mutFlowCfg = flowIsAir1
          ? { auditUrl: `${normalAuditUrl}?__mut=${encodeURIComponent(flowSpec.id)}`, bootTimeoutMs: 25000 }
          : {
            auditUrl: `${normalAuditUrl}?__mut=${encodeURIComponent(flowSpec.id)}`,
            waitAdapterReady: true,
            bootTimeoutMs: 25000,
          };
        const baseFlow = await runFlow(browser, baseFlowCfg, flowCase, gameId);
        const mutFlow = await runFlow(browser, mutFlowCfg, flowCase, gameId);
        const verdict = assessFlowMutation(flowSpec, baseFlow, mutFlow);
        results.push({
          ...verdict,
          game: gameId,
          title: flowSpec.title,
        });
      }
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (server) await server.close().catch(() => {});
    if (slotHandle) {
      try { releaseVisualGateSlot(slotHandle); } catch { /* 释放失败不掩盖结果 */ }
    }
  }

  const summary = buildMutationSummary(results);
  const report = {
    schema: MUTATION_GATE_SCHEMA,
    windowValid: false,
    formalGate: false,
    ciMode: Boolean(args.ci),
    chromeLockHeld: false,
    siteRoot,
    outDir,
    viewport: VIEWPORT,
    games: args.games.slice(),
    thresholds: { ...thresholds },
    defaultThresholds: { ...DEFAULT_GATE_THRESHOLDS },
    chrome: { path: chromeHit.path, source: chromeHit.source },
    startedAt,
    finishedAt: new Date().toISOString(),
    allCaught: summary.pass,
    summary,
    results,
  };
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'mutation-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
  return { report, reportPath: path.join(outDir, 'mutation-report.json') };
}

export async function main(argv = process.argv.slice(2), options = {}) {
  const errOut = options.stderr || ((msg) => process.stderr.write(String(msg) + '\n'));
  const outLog = options.stdout || ((msg) => process.stdout.write(String(msg) + '\n'));
  let args;
  try {
    args = parseArgs(argv);
    if (!args.siteRoot) throw new GateCliError('缺少必填参数 --site-root');
    if (!args.out) throw new GateCliError('缺少必填参数 --out');
    const cwd = options.cwd || process.cwd();
    const outDir = path.resolve(cwd, args.out);
    if (isForbiddenOutDir(outDir, options.auditDir || AUDIT_DIR)) {
      throw new GateCliError(`拒绝将 --out 指向 audit/reports: ${outDir}`);
    }
    const { report, reportPath } = await runMutationGate(args, options);
    outLog(`[mutation-gate] total=${report.summary.total} caught=${report.summary.caught} failed=${report.summary.failed} pass=${report.summary.pass} allCaught=${report.allCaught} -> ${reportPath}`);
    for (const r of report.results) {
      if (!r.ok || !r.caught || r.vacuousBaseline) {
        errOut(`  NOT-CAUGHT ${r.game}/${r.id} target=${r.targetCheck} baselineTargetPass=${r.baselineTargetPass} mutatedTargetPass=${r.mutatedTargetPass} vacuousBaseline=${r.vacuousBaseline}`);
      }
    }
    return report.summary.pass ? 0 : 1;
  } catch (err) {
    const code = err && err.exitCode === 2 ? 2 : (err instanceof GateCliError ? 2 : (err && err.code === 'ENOENT' ? 2 : 2));
    errOut(`[mutation-gate] 失败 (exit ${code}): ${err && err.message ? err.message : err}`);
    return code;
  }
}

const invokedAsScript = (() => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
  } catch {
    return false;
  }
})();

if (invokedAsScript) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    console.error(`[mutation-gate] 未预期错误 (exit 2): ${err && err.stack ? err.stack : err}`);
    process.exitCode = 2;
  });
}
