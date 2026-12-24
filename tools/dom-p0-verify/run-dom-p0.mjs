#!/usr/bin/env node
// Orchestrates P0 differential verification against native Chrome on Tencent Cloud.
//
// Safety / discipline rules enforced here:
//  - Never starts a local browser on Windows. Chrome runs ONLY on `audit-tencent` via ssh.
//  - Remote command runs inside `audit-with-browser-lock` with AUDIT_BROWSER_LOCK_TIMEOUT_SEC=900.
//  - chromium.launch uses args: ['--no-sandbox'] and explicit Chromium 140 path.
//  - Remote working dir is created with `mktemp -d` and always `rm -rf` cleaned in `finally`.
//  - Never prints or persists any token. Never modifies games/* or typora-wt-audit or src/dom-bridge.
//
// Usage:
//   node tools/dom-p0-verify/run-dom-p0.mjs [--out-dir reports/dom-p0] [--local-only]

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { generateP0Cases, assertUniqueCaseIds, COVERAGE_GROUPS } from './cases.mjs';
import { buildBrowserRunnerSource } from './bundle.mjs';
import { executePlanOnBackend } from './plan-executor.mjs';
import { createBridgeBackend } from './bridge-backends.mjs';
import { compareTraces, summarizeTrace, normalizeTrace, stableStringify } from './normalizer.mjs';
import { renderMarkdownReport } from './report-md.mjs';
import { buildRootCauseFindings } from './findings.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_ROOT = path.resolve(HERE, '..', '..');

export function selectNegativeControlCases(cases) {
  // 3 stable, rich cases for the 3 required fault injections:
  //   1) event-order case (swap first two event entries -> mismatch)
  //   2) once case (inject extra firing -> mismatch)
  //   3) dataset-delete case (corrupt attribute/final DOM -> mismatch)
  const pick = (id) => cases.find((c) => c.id === id);
  return [pick('ev-001'), pick('ev-005'), pick('ds-003')].filter(Boolean);
}

export function runPureJsBridgeCoreLocally(plans) {
  return (async () => {
    const traces = [];
    for (const p of plans) {
      const t = await executePlanOnBackend(p, createBridgeBackend('pure-js-bridge-core'));
      traces.push(t);
    }
    return traces;
  })();
}

export function runPureJsBridgeCoreTwiceLocally(plans) {
  return (async () => {
    const [p1, p2] = await Promise.all([runPureJsBridgeCoreLocally(plans), runPureJsBridgeCoreLocally(plans)]);
    return { p1, p2 };
  })();
}

function negIdsFromCases(arr) {
  return (arr || []).map((c) => (typeof c === 'string' ? c : c.id));
}

export async function runRemoteChrome({ cases, negativeControlCases, timeoutMs = 600000, onLog = console.error } = {}) {
  const bundleSource = buildBrowserRunnerSource(AUDIT_ROOT);
  const negSpecs = [
    { caseId: 'ev-001', faultKind: 'swap-event-order' },
    { caseId: 'ev-005', faultKind: 'drop-once-second-suppression' },
    { caseId: 'ds-003', faultKind: 'corrupt-dataset-delete' },
  ];

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dom-p0-local-staging-'));
  let remoteTmpDir = null;
  try {
    const inputJson = JSON.stringify({
      bundleSource,
      plans: cases,
      negativeControlCaseIds: negIdsFromCases(negativeControlCases),
      negativeControlSpecs: negSpecs,
      chromePath: '/opt/audit-runner-tools/ms-playwright/chromium-1187/chrome-linux/chrome',
    });
    fs.writeFileSync(path.join(tmpRoot, 'input.json'), inputJson, 'utf8');
    fs.copyFileSync(path.join(HERE, 'remote-worker.mjs'), path.join(tmpRoot, 'remote-worker.mjs'));

    // Create remote mktemp -d directory
    const mk = execFileSync('ssh', [
      '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', 'audit-tencent',
      'mktemp -d /tmp/dom-p0-verify-XXXXXX',
    ], { encoding: 'utf8', timeout: 30000 }).trim();
    if (!/^\/tmp\/dom-p0-verify-[A-Za-z0-9]+$/.test(mk)) {
      throw new Error(`Unexpected remote mktemp dir: ${mk}`);
    }
    remoteTmpDir = mk;
    onLog(`[dom-p0] remote temp dir: ${remoteTmpDir}`);

    execFileSync('scp', [
      '-q', '-o', 'BatchMode=yes',
      path.join(tmpRoot, 'input.json'),
      path.join(tmpRoot, 'remote-worker.mjs'),
      `audit-tencent:${remoteTmpDir}/`,
    ], { stdio: ['ignore', 'inherit', 'inherit'], timeout: 120000 });

    const remoteCmd = [
      'export AUDIT_BROWSER_LOCK_TIMEOUT_SEC=900',
      'export PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright',
      'export NODE_PATH=/opt/audit-runner-tools/node_modules',
      `audit-with-browser-lock timeout 480 node '${remoteTmpDir}/remote-worker.mjs' '${remoteTmpDir}/input.json' '${remoteTmpDir}/raw.json'`,
    ].join(' && ');
    onLog('[dom-p0] launching remote Chromium 140 inside audit-with-browser-lock ...');
    execFileSync('ssh', [
      '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=15', 'audit-tencent', remoteCmd,
    ], { stdio: ['ignore', 'inherit', 'inherit'], timeout: timeoutMs });

    execFileSync('scp', [
      '-q', '-o', 'BatchMode=yes', `audit-tencent:${remoteTmpDir}/raw.json`, path.join(tmpRoot, 'raw.json'),
    ], { stdio: ['ignore', 'inherit', 'inherit'], timeout: 120000 });

    const raw = JSON.parse(fs.readFileSync(path.join(tmpRoot, 'raw.json'), 'utf8'));
    return raw;
  } finally {
    if (remoteTmpDir) {
      try {
        execFileSync('ssh', ['-o', 'BatchMode=yes', 'audit-tencent', `rm -rf '${remoteTmpDir}'`], {
          stdio: ['ignore', 'inherit', 'inherit'], timeout: 30000,
        });
        onLog(`[dom-p0] cleaned remote temp dir ${remoteTmpDir}`);
      } catch (err) {
        onLog(`[dom-p0] WARNING failed to clean remote temp dir: ${err.message}`);
      }
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

export function buildComparisonReport({ cases, chromeTraces, chromeTraces2, domAdapterTraces, domAdapterTraces2, pureJsTraces, pureJsTraces2, negativeControlRuns, environment }) {
  const byId = (arr) => {
    const m = new Map();
    for (const t of arr) m.set(t.caseId, t);
    return m;
  };
  const chromeMap = byId(chromeTraces);
  const chrome2Map = byId(chromeTraces2);
  const domMap = byId(domAdapterTraces);
  const dom2Map = byId(domAdapterTraces2);
  const pureMap = byId(pureJsTraces);
  const pure2Map = byId(pureJsTraces2);

  const mismatchList = [];
  const caseResults = [];
  const armStats = {
    'pure-js-bridge-core': { pass: 0, fail: 0, byCategory: {}, mismatches: [] },
    'bridge-over-dom-adapter': { pass: 0, fail: 0, byCategory: {}, mismatches: [] },
  };

  for (const c of cases) {
    const chromeT = chromeMap.get(c.id);
    const pPure = pureMap.get(c.id);
    const pDom = domMap.get(c.id);
    const opts = c.compareOptions || {};
    const rPure = compareTraces(chromeT, pPure, { caseId: c.id, category: c.category, armMode: 'pure-js-bridge-core', maxDiffs: 12, compareMo: opts.compareMo });
    const rDom = compareTraces(chromeT, pDom, { caseId: c.id, category: c.category, armMode: 'bridge-over-dom-adapter', maxDiffs: 12, compareMo: opts.compareMo });

    for (const [arm, r] of [['pure-js-bridge-core', rPure], ['bridge-over-dom-adapter', rDom]]) {
      const stats = armStats[arm];
      if (!stats.byCategory[c.category]) stats.byCategory[c.category] = { total: 0, pass: 0, fail: 0 };
      stats.byCategory[c.category].total += 1;
      if (r.matched) {
        stats.pass += 1;
        stats.byCategory[c.category].pass += 1;
      } else {
        stats.fail += 1;
        stats.byCategory[c.category].fail += 1;
        stats.mismatches.push({ caseId: c.id, category: c.category, diffCountSampled: r.diffCountSampled, firstPath: r.diffs[0] ? r.diffs[0].path : null });
        mismatchList.push({
          caseId: c.id,
          category: c.category,
          title: c.title,
          armMode: arm,
          compareMo: opts.compareMo !== false,
          diffs: r.diffs,
          expectedSummary: r.expectedSummary,
          actualSummary: r.actualSummary,
          reproPlan: c.steps,
          chromeTraceExcerpt: {
            events: normalizeTrace(chromeT).events,
            finalDom: normalizeTrace(chromeT).finalDom,
            moBatches: normalizeTrace(chromeT).moBatches,
          },
          bridgeTraceExcerpt: {
            events: normalizeTrace(arm === 'pure-js-bridge-core' ? pPure : pDom).events,
            finalDom: normalizeTrace(arm === 'pure-js-bridge-core' ? pPure : pDom).finalDom,
            moBatches: normalizeTrace(arm === 'pure-js-bridge-core' ? pPure : pDom).moBatches,
          },
        });
      }
    }

    const ch1 = normalizeTrace(chromeT);
    const ch2 = normalizeTrace(chrome2Map.get(c.id));
    const chromeDeterministic = stableStringify(ch1) === stableStringify(ch2);
    const dom1 = normalizeTrace(pDom);
    const dom2 = normalizeTrace(dom2Map.get(c.id));
    const domArmDeterministic = stableStringify(dom1) === stableStringify(dom2);
    const pureDeterministic = stableStringify(normalizeTrace(pPure)) === stableStringify(normalizeTrace(pure2Map.get(c.id)));

    caseResults.push({
      caseId: c.id,
      category: c.category,
      title: c.title,
      compareMo: opts.compareMo !== false,
      tags: c.tags || [],
      chromeDeterministic,
      domAdapterArmDeterministic: domArmDeterministic,
      pureJsCoreDeterministic: pureDeterministic,
      'pure-js-bridge-core': {
        matched: rPure.matched,
        diffCountSampled: rPure.diffCountSampled,
        traceSummary: rPure.actualSummary,
        firstDiffs: rPure.diffs.slice(0, 3),
      },
      'bridge-over-dom-adapter': {
        matched: rDom.matched,
        diffCountSampled: rDom.diffCountSampled,
        traceSummary: rDom.actualSummary,
        firstDiffs: rDom.diffs.slice(0, 3),
      },
      chromeTraceSummary: summarizeTrace(chromeT),
      innerHTMLRoutes: {
        'pure-js-bridge-core': (pPure.innerHTMLRoutes || []),
        'bridge-over-dom-adapter': (pDom.innerHTMLRoutes || []),
      },
      fnRegistrySummary: {
        chrome: (chromeT.fnRegistrySummary || {}),
        'pure-js-bridge-core': (pPure.fnRegistrySummary || {}),
        'bridge-over-dom-adapter': (pDom.fnRegistrySummary || {}),
      },
      traces: {
        chrome: ch1,
        'pure-js-bridge-core': normalizeTrace(pPure),
        'bridge-over-dom-adapter': normalizeTrace(pDom),
      },
      plan: c.steps,
    });
  }

  // Negative controls check
  const negativeControls = (negativeControlRuns || []).map((nc, idx) => {
    const clean = compareTraces(nc.cleanTrace, nc.cleanTrace, { compareMo: true });
    const compared = compareTraces(nc.cleanTrace, nc.faultedTrace, { compareMo: true });
    return {
      index: idx + 1,
      caseId: nc.caseId,
      faultKind: nc.faultKind,
      selfMatchClean: clean.matched,
      detectedAsMismatch: !compared.matched,
      diffSample: compared.diffs.slice(0, 3),
    };
  });

  const total = cases.length;
  const purePass = armStats['pure-js-bridge-core'].pass;
  const domPass = armStats['bridge-over-dom-adapter'].pass;
  const allChromeDeterministic = caseResults.every((r) => r.chromeDeterministic);
  const negAllDetected = negativeControls.length === 3 && negativeControls.every((n) => n.detectedAsMismatch);

  return {
    schemaVersion: 'dom-p0-results/1',
    mission: 'M102',
    generatedAt: new Date().toISOString(),
    oracle: 'Tencent Cloud native Chromium 140 real DOM (armMode="chrome-native"); never typora shim',
    coverageBoundary: {
      formalTimingWindow: false,
      formalTimingStatement: '非正式计时窗：本报告为 DOM P0 行为差分正确性测量（腾讯云 audit-with-browser-lock 串行锁内执行），不测量帧预算/延迟，不作为 M1/M2 性能达标或正式 windowValid=true 基线证据。',
      arms: {
        'chrome-native': '腾讯云原生 Chromium 140 DOM 直接执行计划并录制事件/DOM/属性/dataset/MO/几何真值（Oracle）。',
        'pure-js-bridge-core': '纯 JS 宿主模拟层（无浏览器 DOM）执行 audit 桥模块：事件完全由 events.mjs（addEventListenerW3C/removeEventListenerW3C/dispatchEventW3C/setOnEventHandler）分发；属性/class/dataset 由 value-guards.mjs 处理；innerHTML 由 describeInnerHTMLInput + makeInnerHTMLInterceptor（含 parseTemplate/planReconcile）处理，bridge 未命中回退时由纯 JS 片段解析器（tokenizeHtml + decodeHtmlEntities，均来自 src/reconcile/skeleton.mjs）解析，序列化由纯 JS 序列化器完成；checkbox/label 默认激活与 input/change 调度属于桥宿主输入层契约（docs/05 §6.2.1，tree.js:4888-4964 保留层），在该适配层实现并以 dispatchEventW3C 派发；MO 为纯 JS 微任务批模型（记录真实属性/子树变更）。',
        'bridge-over-dom-adapter': '桥接逻辑（同一套 events.mjs / value-guards.mjs / innerhtml-bridge.mjs）运行在原生 DOM 存储适配器之上（UINode 形状字段代理到真实 DOM 属性/childNodes/classList/style），几何/MO/innerHTML 回退解析来自原生 DOM。该臂只证明「桥守卫、事件注册/分发包装与 innerHTML 拦截桥在原生 DOM 存储上未破坏语义」，绝不宣称它证明纯 JS HTML 解析器或自研序列化器独立 100% 等价。',
      },
      compareMoPolicy: 'dataset / classlist / attributes（除 disabled IDL setter 用例 attr-011 外）严格比对 MO 批次与记录数；innerHTML / coalesce / activation 类别因桥 innerHTML 为 keyed-reconcile（内部 TreeMutationObserver 不等同于 W3C MutationObserver，见 docs/08 A4.8）设置 compareMo=false 不比对中间态 MO 批次条数，但 DOM outerHTML/innerHTML/textContent、属性/dataset 快照与事件序列仍 100% 严格比对。',
      coalesceHarnessOrchestrationDisclosure: '【coalesce 覆盖边界诚实披露】8 个 coal-* 用例中的同帧写队列与屏障触发时机由 harness 在桥宿主适配层编排（非桥内部原生调度器自主批处理）：harness 收到 {coalesce:true} 写入时先推入 harness 自有的 ctx.coalesceQueue（此时未调用桥的 innerHTML 拦截器）；仅在显式 flushCoalescer / barrierFlush 步骤时才调用一次桥 innerhtml-bridge.mjs 导出的纯函数 coalesceSameFrameWrites 做按目标合并（保留每个目标最后一次写入）后逐条走 innerHTML 拦截器写回；查询（textContent/innerHTML/query）、几何（getBoundingClientRect）与事件（dispatchEvent）屏障由 harness 的 flushCoalesceBefore* 函数按作用域重叠判断触发（屏障命中时逐条 applyCoalesced 写回、不经合并压缩）。原生 Chrome 臂不识别 {coalesce:true}，而是立即按步骤顺序执行原生 innerHTML 写入，作为「最终可观察终态基准」。因此 8 个 coal-* 用例验证的是：harness 屏障编排 + 桥 coalesceSameFrameWrites 纯合并函数的结果与 Chrome 顺序执行终态的一致性；它们不构成「桥 innerHTML 自研同帧调度器与 Chrome 同帧语义 100% 等价」的证明。',
    },
    stats: {
      totalCases: total,
      coverageGroups: COVERAGE_GROUPS.map((g) => ({
        key: g.key,
        label: g.label,
        count: cases.filter((c) => c.category === g.key).length,
      })),
      arms: {
        'pure-js-bridge-core': {
          armMode: 'pure-js-bridge-core',
          pass: purePass,
          fail: total - purePass,
          passRate: total ? round4(purePass / total) : 0,
          passPercent: total ? Number(((purePass / total) * 100).toFixed(2)) : 0,
          byCategory: armStats['pure-js-bridge-core'].byCategory,
          mismatchCount: armStats['pure-js-bridge-core'].mismatches.length,
        },
        'bridge-over-dom-adapter': {
          armMode: 'bridge-over-dom-adapter',
          pass: domPass,
          fail: total - domPass,
          passRate: total ? round4(domPass / total) : 0,
          passPercent: total ? Number(((domPass / total) * 100).toFixed(2)) : 0,
          byCategory: armStats['bridge-over-dom-adapter'].byCategory,
          mismatchCount: armStats['bridge-over-dom-adapter'].mismatches.length,
        },
      },
      // bridgeCoreP0PassRate is the self-contained pure-JS bridge core pass rate (the
      // non-DOM-storage-bound P0 number), and we also report bridgeOverDomP0PassRate explicitly.
      bridgeCoreP0PassRate: total ? Number(((purePass / total) * 100).toFixed(2)) : 0,
      bridgeOverDomP0PassRate: total ? Number(((domPass / total) * 100).toFixed(2)) : 0,
    },
    selfCheck: {
      chromeNativeDeterministic: allChromeDeterministic,
      chromeNativeRunsCompared: 2,
      pureJsCoreDeterministic: caseResults.every((r) => r.pureJsCoreDeterministic),
      bridgeOverDomAdapterDeterministic: caseResults.every((r) => r.domAdapterArmDeterministic),
      negativeControlsTotal: negativeControls.length,
      negativeControlsDetected: negativeControls.filter((n) => n.detectedAsMismatch).length,
      negativeControlsAllDetected: negAllDetected,
      negativeControls: negativeControls,
      gatesPassed: allChromeDeterministic && negAllDetected,
    },
    environment: environment || {},
    mismatchList,
    findings: buildRootCauseFindings(mismatchList, { caseResults }),
    caseResults,
  };
}

function round4(v) {
  return Math.round(v * 10000) / 10000;
}

export async function runFullPipeline({ outDir, localOnly = false, onLog = console.error } = {}) {
  const cases = generateP0Cases();
  assertUniqueCaseIds(cases);
  if (cases.length < 80) throw new Error(`Expected >=80 cases, got ${cases.length}`);

  const negCases = selectNegativeControlCases(cases);
  const outAbs = outDir || path.join(AUDIT_ROOT, 'reports', 'dom-p0');
  fs.mkdirSync(outAbs, { recursive: true });

  // Pure-JS core runs in pure Node (deterministic 2 passes)
  const [pure1, pure2] = await Promise.all([runPureJsBridgeCoreLocally(cases), runPureJsBridgeCoreLocally(cases)]);

  let raw;
  if (localOnly) {
    throw new Error('--local-only is only for synthetic pipeline tests with provided chrome traces; use runComparisonWithSuppliedChrome');
  } else {
    raw = await runRemoteChrome({ cases, negativeControlCases: negCases });
  }

  const report = buildComparisonReport({
    cases,
    chromeTraces: raw.chromePass1,
    chromeTraces2: raw.chromePass2,
    domAdapterTraces: raw.domAdapterPass1,
    domAdapterTraces2: raw.domAdapterPass2,
    pureJsTraces: pure1,
    pureJsTraces2: pure2,
    negativeControlRuns: raw.negFaulted,
    environment: {
      ...raw.environment,
      localNodeVersion: process.version,
      localPlatform: process.platform,
      remoteRunDurationMsApprox: Date.parse(raw.finishedAt) - Date.parse(raw.startedAt),
    },
  });

  fs.writeFileSync(path.join(outAbs, 'dom-p0-results.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
  const md = renderMarkdownReport(report);
  fs.writeFileSync(path.join(outAbs, 'DOM-P0-DIFF-REPORT.md'), md, 'utf8');
  onLog(`[dom-p0] reports written to ${outAbs}`);
  onLog(`[dom-p0] pure-js-bridge-core pass: ${report.stats.arms['pure-js-bridge-core'].pass}/${report.stats.totalCases} (${report.stats.bridgeCoreP0PassRate}%), bridge-over-dom-adapter pass: ${report.stats.arms['bridge-over-dom-adapter'].pass}/${report.stats.totalCases} (${report.stats.bridgeOverDomP0PassRate}%)`);
  onLog(`[dom-p0] selfCheck gatesPassed=${report.selfCheck.gatesPassed}`);
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out-dir');
  const outDir = outIdx >= 0 ? path.resolve(args[outIdx + 1]) : undefined;
  runFullPipeline({ outDir, localOnly: args.includes('--local-only') }).catch((err) => {
    console.error(err && err.stack ? err.stack : String(err));
    process.exit(1);
  });
}
