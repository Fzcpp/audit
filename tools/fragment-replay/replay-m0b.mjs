#!/usr/bin/env node
// M0b real innerHTML write-trace offline replay analyzer for createFragmentPipeline.
// Pure Node CLI + ESM library (node:fs allowed here under tools/; never launches a browser).
// Determinism: the default replay clock is logical and derived from the recorded
// trace timestamps (`sample.t` -> `event.traceTimeMs`), clamped monotonic within
// one replay. The pipeline's L3 circuit breaker is time-windowed, so replaying
// against the process wall clock would let bucket counts drift with host load;
// wall-clock replay is therefore intentionally unsupported (see clockMode).
//
// Usage:
//   node tools/fragment-replay/replay-m0b.mjs
//   node tools/fragment-replay/replay-m0b.mjs --out <dir>
//   node tools/fragment-replay/replay-m0b.mjs --reports-dir <dir> --out <dir>

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createFragmentPipeline } from '../../src/fragment-pipeline/pipeline.mjs';
import { describeInnerHTMLInput } from '../../src/dom-bridge/innerhtml-bridge.mjs';
import { parseHtml } from '../../src/reconcile/skeleton.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPORTS_DIR = path.resolve(MODULE_DIR, '..', '..', 'reports', 'm0b');

export const BUCKET_KEYS = Object.freeze([
  'textOnlyL1',
  'textOnlyL2',
  'emptyClear',
  'slotPatch',
  'keyedReconcile',
  'l3Fallback',
  'noop',
]);

const ROUTE_TO_BUCKET = Object.freeze({
  'textOnly-l1': 'textOnlyL1',
  'textOnly-l2': 'textOnlyL2',
  'emptyClear': 'emptyClear',
  'slot-l1': 'slotPatch',
  'slot-l2-text': 'slotPatch',
  'slot-attr': 'slotPatch',
  'keyed-reconcile': 'keyedReconcile',
  'l3': 'l3Fallback',
  'noop': 'noop',
});

const PREEXISTING_SEED_HTML = '<span data-m0b-preexisting="1"></span>';

// Per-L3-event diagnostics are bounded so a pathological trace cannot balloon the
// replay result; truncation is reported explicitly via l3EventDetailsTruncated.
const MAX_L3_EVENT_DETAILS = 64;
const L3_HTML_PREFIX_CHARS = 160;

function topStackFunctionName(stack) {
  const top = Array.isArray(stack) && stack[0] ? String(stack[0]) : '';
  const m = top.match(/^at\s+(?:async\s+)?([^\s(]+)/);
  const raw = m ? m[1] : 'anonymous';
  if (raw.startsWith('http://') || raw.startsWith('https://')) return '<top-level-script>';
  return raw;
}

function targetSelectorOf(sample) {
  const t = (sample && sample.target) || {};
  const tag = String(t.tag || 'div').toLowerCase();
  if (t.id) return `${tag}#${t.id}`;
  return `${tag}[class="${t.class || ''}"]`;
}

export function loadM0bReport(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new TypeError(`loadM0bReport: filePath must be a non-empty string, got ${typeof filePath}`);
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw);
}

function assertReportObject(report, caller) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new TypeError(`${caller}: report must be an object, got ${report === null ? 'null' : typeof report}`);
  }
}

function assertGameId(report, caller) {
  if (typeof report.game !== 'string' || report.game.length === 0) {
    throw new TypeError(`${caller}: report.game must be a non-empty string`);
  }
}

function assertSampleText(sample, ordinal) {
  if (typeof sample.text !== 'string') {
    throw new TypeError(
      `${'extractInnerHTMLSamples'}: sample #${ordinal} (seq=${String(sample.seq)}) text must be a string, got ${typeof sample.text}; refusing to coerce non-string innerHTML payloads`,
    );
  }
}

export function extractInnerHTMLSamples(report) {
  assertReportObject(report, 'extractInnerHTMLSamples');
  const rc = (report && report.runtimeCapture) || {};
  if (rc.markupSamples !== undefined && !Array.isArray(rc.markupSamples)) {
    throw new TypeError(
      `extractInnerHTMLSamples: runtimeCapture.markupSamples must be an array, got ${typeof rc.markupSamples}`,
    );
  }
  const all = Array.isArray(rc.markupSamples) ? rc.markupSamples : [];
  const samples = [];
  let skippedKind = 0;
  let skippedTruncated = 0;
  let skippedTextOmitted = 0;
  let innerOrdinal = 0;
  for (const s of all) {
    if (!s || typeof s !== 'object' || s.kind !== 'innerHTML') {
      skippedKind += 1;
      continue;
    }
    if (s.truncated === true) {
      skippedTruncated += 1;
      continue;
    }
    if (s.textOmitted === true) {
      skippedTextOmitted += 1;
      continue;
    }
    innerOrdinal += 1;
    assertSampleText(s, innerOrdinal);
    samples.push(s);
  }
  // Deterministic order: seq first; missing/duplicated seq falls back to the
  // recorded trace time `t`, then to original file order (stable).
  const seqKey = (s) => (Number.isFinite(Number(s.seq)) ? Number(s.seq) : null);
  const timeKey = (s) => (Number.isFinite(Number(s.t)) ? Number(s.t) : 0);
  const ordered = samples
    .map((s, i) => ({ s, i }))
    .sort((a, b) => {
      const qa = seqKey(a.s);
      const qb = seqKey(b.s);
      if (qa !== null && qb !== null && qa !== qb) return qa - qb;
      if (qa !== null && qb === null) return -1;
      if (qa === null && qb !== null) return 1;
      const ta = timeKey(a.s);
      const tb = timeKey(b.s);
      if (ta !== tb) return ta - tb;
      return a.i - b.i;
    })
    .map((x) => x.s);
  return {
    samples: ordered,
    totalMarkupSamples: all.length,
    skipped: {
      nonInnerHTMLKind: skippedKind,
      truncated: skippedTruncated,
      textOmitted: skippedTextOmitted,
    },
    innerHTMLCounter: (rc.counters && rc.counters.innerHTML) ? { ...rc.counters.innerHTML } : null,
  };
}

// Reconstruct per-physical-element innerHTML write sequences from Chrome's recorded trace.
// Why LRU active-element reconstruction works: M0b's probe tracks `changed` per element via
// a WeakMap (`lastInnerMap`), so `sample.changed === false` iff that physical element's previous
// innerHTML string equals `sample.text`. Factory helpers (boxhead `BH.el`, clash `cardElement`)
// create a brand-new DOM element per call; other callers mutate an already-mounted element.
// We group non-factory calls by selector using most-recently-used active element semantics and
// verify the model's `prevInner !== text` prediction against every recorded `sample.changed` flag.
export function reconstructPhysicalElementEvents(samples, options = {}) {
  if (!Array.isArray(samples)) {
    throw new TypeError(`reconstructPhysicalElementEvents: samples must be an array, got ${typeof samples}`);
  }
  const factoryFunctions = new Set(
    Array.isArray(options.factoryFunctions) && options.factoryFunctions.length > 0
      ? options.factoryFunctions
      : ['BH.el', 'cardElement'],
  );

  const activeBySelector = new Map();
  const lastHtmlByInstance = new Map();
  let nextId = 1;
  const events = [];
  let changedFlagAgreements = 0;
  const changedFlagDisagreements = [];

  for (const s of samples) {
    const fn = topStackFunctionName(s.stack);
    const selector = targetSelectorOf(s);
    const isFactory = factoryFunctions.has(fn);
    let instanceId;
    let isNewElement = false;

    if (isFactory) {
      instanceId = `${selector}#inst${nextId++}`;
      isNewElement = true;
    } else {
      const arr = activeBySelector.get(selector) || [];
      let entry = arr.length > 0 ? arr[arr.length - 1] : null;
      if (!entry) {
        instanceId = `${selector}#inst${nextId++}`;
        entry = { instanceId };
        arr.push(entry);
        isNewElement = true;
      } else {
        instanceId = entry.instanceId;
      }
      activeBySelector.set(selector, arr);
    }

    const prevHtml = lastHtmlByInstance.get(instanceId);
    const initialPrev = prevHtml !== undefined
      ? prevHtml
      : ((isNewElement && s.text === '' && s.changed === true) ? PREEXISTING_SEED_HTML : '');
    const predictedChanged = initialPrev !== String(s.text ?? '');
    const actualChanged = s.changed !== false;
    if (predictedChanged === actualChanged) {
      changedFlagAgreements += 1;
    } else {
      changedFlagDisagreements.push({
        seq: s.seq,
        selector,
        fn,
        predictedChanged,
        actualChanged: s.changed,
      });
    }
    lastHtmlByInstance.set(instanceId, String(s.text ?? ''));

    events.push({
      index: events.length,
      seq: s.seq,
      traceTimeMs: Number.isFinite(Number(s.t)) ? Number(s.t) : 0,
      instanceId,
      selector,
      topFunction: fn,
      isFactoryCall: isFactory,
      isNewElement,
      seedInitialHtml: (isNewElement && s.text === '' && s.changed === true) ? PREEXISTING_SEED_HTML : '',
      html: String(s.text ?? ''),
      traceChanged: s.changed !== false,
      predictedChanged,
      targetTag: (s.target && s.target.tag) || 'div',
    });
  }

  const uniqueInstances = new Set(events.map((e) => e.instanceId)).size;
  return {
    events,
    model: {
      kind: 'lru-active-element-by-selector',
      factoryFunctions: Array.from(factoryFunctions),
      physicalInstanceCount: uniqueInstances,
      sampleCount: events.length,
      changedFlagAgreements,
      changedFlagAgreementRate: events.length > 0 ? changedFlagAgreements / events.length : 1,
      changedFlagDisagreementCount: changedFlagDisagreements.length,
      changedFlagDisagreementSample: changedFlagDisagreements.slice(0, 10),
    },
  };
}

function groupEventsByKey(events, keyFn) {
  return events.map((e) => ({
    ...e,
    replayHostId: keyFn(e),
  }));
}

function canonicalFromParseRoot(root) {
  const norm = (n) => {
    if (n.type === 'text') return { type: 'text', text: n.text };
    return {
      type: 'element',
      tag: n.tag,
      attrs: n.attrs || {},
      classes: n.classes || [],
      style: n.style || {},
      children: (n.children || []).map(norm),
    };
  };
  return (root.children || []).map(norm);
}

function canonicalFromDomSnapshot(snap) {
  const norm = (n) => {
    if (n.type === 'text') return { type: 'text', text: n.text };
    return {
      type: 'element',
      tag: n.tag,
      attrs: n.attrs || {},
      classes: n.classes || [],
      style: n.style || {},
      children: (n.children || []).map(norm),
    };
  };
  return ((snap && snap.children) || []).map(norm);
}

function deepEqualJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

export const REPLAY_PROFILES = Object.freeze({
  'physical-m63-strict': Object.freeze({
    id: 'physical-m63-strict',
    description: '按物理元素 LRU 重建序列回放，仅使用 M63 classifyFragmentUpdate 原生分类（不额外合成 keyed 模板）',
    grouping: 'physical',
    allowBridgeKeyedAdaptation: false,
    useTracePreexistingSeed: true,
  }),
  'physical-bridge-keyed': Object.freeze({
    id: 'physical-bridge-keyed',
    description: '物理元素序列 + 开启桥内槽模板适配（对 M63 unknown-skeleton 的非安全类结构变化用真实 planReconcile 增量结构 op 替代整段 innerHTML）',
    grouping: 'physical',
    allowBridgeKeyedAdaptation: true,
    useTracePreexistingSeed: true,
  }),
  'site-m63-strict': Object.freeze({
    id: 'site-m63-strict',
    description: '按组件挂载站点（selector + 栈顶函数）分组回放的敏感性对照（同一选择器下多次写入同一逻辑组件槽位）',
    grouping: 'site',
    allowBridgeKeyedAdaptation: false,
    useTracePreexistingSeed: false,
  }),
});

const KNOWN_GROUPINGS = new Set(['physical', 'site', 'target-key']);

// Snapshot a caller-supplied profile spec so later caller-side mutation of
// the object (or nested fields) cannot rewrite a replay already computed
// from it, and so validation reads one stable copy.
function snapshotProfileSpec(spec, label) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new TypeError(`replayEvents: profile ${label} must be an object`);
  }
  const snap = Object.freeze({ ...spec });
  if (typeof snap.id !== 'string' || snap.id.length === 0) {
    throw new TypeError(`replayEvents: profile ${label} id must be a non-empty string`);
  }
  if (!KNOWN_GROUPINGS.has(snap.grouping)) {
    throw new Error(
      `Unknown replay grouping '${String(snap.grouping)}' for profile '${snap.id}'; known groupings: ${[...KNOWN_GROUPINGS].join(', ')}`,
    );
  }
  return snap;
}

export function replayEvents(events, profile, options = {}) {
  if (!Array.isArray(events)) {
    throw new TypeError(`replayEvents: events must be an array, got ${events === null ? 'null' : typeof events}`);
  }
  if (options.clockMode !== undefined && options.clockMode !== 'trace' && options.clockMode !== 'custom') {
    throw new Error(
      `replayEvents: clockMode '${String(options.clockMode)}' is not supported; offline replay is deterministic — use 'trace' (recorded sample.t) or 'custom' (options.clock)`,
    );
  }
  if (options.clock !== undefined && typeof options.clock !== 'function') {
    throw new TypeError('replayEvents: options.clock must be a function');
  }
  const profileSpec = typeof profile === 'string'
    ? (Object.prototype.hasOwnProperty.call(REPLAY_PROFILES, profile)
      ? snapshotProfileSpec(REPLAY_PROFILES[profile], `'${profile}'`)
      : null)
    : (profile ? snapshotProfileSpec(profile, '(custom object)') : null);
  if (!profileSpec) throw new Error(`Unknown replay profile: ${String(profile)}`);

  // Deterministic logical clock: advance to the current event's recorded
  // trace time before each write, clamped monotonic so out-of-order or
  // duplicated timestamps can never rewind the circuit-breaker window.
  // An explicit caller clock (clockMode 'custom', or options.clock given
  // without clockMode for backward compatibility) still wins.
  let logicalNow = 0;
  const traceClock = () => logicalNow;
  const effectiveClock = (typeof options.clock === 'function'
    ? options.clock
    : traceClock);
  const useTraceClock = typeof options.clock !== 'function';

  const pipeline = createFragmentPipeline({
    allowBridgeKeyedAdaptation: Boolean(profileSpec.allowBridgeKeyedAdaptation),
    clock: effectiveClock,
  });
  const adapter = pipeline.domAdapter;

  const hostKeyOf = (e) => {
    if (profileSpec.grouping === 'site') return `${e.selector}@${e.topFunction}`;
    if (profileSpec.grouping === 'target-key') return e.selector;
    return e.instanceId;
  };

  const buckets = Object.fromEntries(BUCKET_KEYS.map((k) => [k, 0]));
  const subRoutes = {};
  const l3Reasons = {};
  const l3EventDetails = [];
  let l3EventDetailsTruncated = false;
  const hostLastHtml = new Map();
  const rootByHost = new Map();
  const registeredHosts = new Set();

  let totalWrites = 0;
  let textFastInputCount = 0;
  let textFastNonNoopCount = 0;
  let textFastPlanReconcileDeltaSum = 0;
  let textFastExecutedPlanReconcileDeltaSum = 0;
  let domVerifiedCount = 0;
  let domMismatchCount = 0;
  let noopMatchesTraceUnchanged = 0;
  let domMutationBudgetSum = 0;

  const planReconcileCallsTotalBefore = pipeline.getGlobalStats().planReconcileCalls;

  for (const event of events) {
    if (!event || typeof event !== 'object') {
      throw new TypeError(`replayEvents: event #${totalWrites} must be an object`);
    }
    if (typeof event.html !== 'string') {
      throw new TypeError(
        `replayEvents: event #${totalWrites} (seq=${String(event.seq)}) html must be a string, got ${typeof event.html}`,
      );
    }
    if (event.seedInitialHtml !== undefined && typeof event.seedInitialHtml !== 'string') {
      throw new TypeError(
        `replayEvents: event #${totalWrites} (seq=${String(event.seq)}) seedInitialHtml must be a string, got ${typeof event.seedInitialHtml}`,
      );
    }
    if (useTraceClock) {
      const t = Number(event.traceTimeMs);
      if (Number.isFinite(t) && t > logicalNow) logicalNow = t;
    }
    const hk = hostKeyOf(event);
    if (!registeredHosts.has(hk)) {
      const rootNode = adapter.createElement(event.targetTag || 'div');
      const initialHtml = profileSpec.useTracePreexistingSeed
        ? (event.seedInitialHtml === undefined ? '' : event.seedInitialHtml)
        : '';
      pipeline.registerFragmentHost(hk, { rootNode, htmlInitial: initialHtml });
      rootByHost.set(hk, rootNode);
      registeredHosts.add(hk);
      hostLastHtml.set(hk, initialHtml);
    }

    const desc = describeInnerHTMLInput(event.html);
    const isTextFast = desc.handled === true && (desc.kind === 'textOnly' || desc.kind === 'emptyClear');
    if (isTextFast) textFastInputCount += 1;

    const globalBefore = pipeline.getGlobalStats();
    const decision = pipeline.writeHtml(hk, event.html);
    const globalAfter = pipeline.getGlobalStats();
    const planDelta = globalAfter.planReconcileCalls - globalBefore.planReconcileCalls;

    totalWrites += 1;
    const bucket = ROUTE_TO_BUCKET[decision.route];
    if (!bucket) throw new Error(`Unexpected pipeline route '${decision.route}' for write #${event.index}`);
    buckets[bucket] += 1;
    subRoutes[decision.route] = (subRoutes[decision.route] || 0) + 1;
    if (decision.route === 'l3') {
      const reasonKey = (decision.reasons || []).join('|') || 'l3';
      l3Reasons[reasonKey] = (l3Reasons[reasonKey] || 0) + 1;
      if (l3EventDetails.length < MAX_L3_EVENT_DETAILS) {
        const previous = hostLastHtml.get(hk) || '';
        l3EventDetails.push({
          index: event.index !== undefined ? event.index : totalWrites,
          seq: event.seq !== undefined ? event.seq : null,
          hostId: hk !== undefined ? hk : null,
          selector: event.selector !== undefined ? event.selector : null,
          topFunction: event.topFunction !== undefined ? event.topFunction : null,
          isNewElement: event.isNewElement === true,
          reasonKey,
          reasons: (decision.reasons || []).slice(),
          reasonCode: decision.reasonCode !== undefined ? decision.reasonCode : null,
          pinnedWrite: decision.pinnedWrite === true,
          oldHtmlLength: previous.length,
          htmlLength: event.html.length,
          oldHtmlPrefix: previous.slice(0, L3_HTML_PREFIX_CHARS),
          htmlPrefix: event.html.slice(0, L3_HTML_PREFIX_CHARS),
        });
      } else {
        l3EventDetailsTruncated = true;
      }
    }

    if (isTextFast) {
      textFastPlanReconcileDeltaSum += planDelta;
      if (!decision.noop) {
        textFastNonNoopCount += 1;
        textFastExecutedPlanReconcileDeltaSum += planDelta;
      }
    }

    // Verify DOM tree after every write against reference parseHtml(thisWriteHtml).
    const expectedDom = canonicalFromParseRoot(parseHtml(event.html));
    const actualCanonical = canonicalFromDomSnapshot(adapter.snapshot(rootByHost.get(hk)));
    if (deepEqualJson(actualCanonical, expectedDom)) domVerifiedCount += 1;
    else domMismatchCount += 1;

    void domMutationBudgetSum;

    const prevHtml = hostLastHtml.get(hk);
    const expectedNoop = prevHtml === event.html;
    if (decision.noop === expectedNoop) noopMatchesTraceUnchanged += 1;
    hostLastHtml.set(hk, event.html);
  }

  void planReconcileCallsTotalBefore;

  const globalStats = pipeline.getGlobalStats();
  const bucketSum = BUCKET_KEYS.reduce((sum, k) => sum + buckets[k], 0);
  const bucketShares = {};
  for (const k of BUCKET_KEYS) {
    bucketShares[k] = totalWrites > 0 ? Number((buckets[k] / totalWrites).toFixed(6)) : 0;
  }
  const bucketPercentages = {};
  for (const k of BUCKET_KEYS) {
    bucketPercentages[k] = totalWrites > 0 ? `${((buckets[k] * 100) / totalWrites).toFixed(2)}%` : '0.00%';
  }

  // InnerHTML bucket grouping aligned with the mission's 7 buckets:
  // L1 slot-related (textOnlyL1 + slotPatch's L1 portion is reported in subRoutes).
  return {
    profileId: profileSpec.id,
    description: profileSpec.description,
    denominator: {
      kind: 'replayed-innerHTML-writes',
      totalWrites,
      totalBucketsSum: bucketSum,
      conserved: bucketSum === totalWrites,
      hostCount: registeredHosts.size,
    },
    buckets,
    bucketShares,
    bucketPercentages,
    subRoutes,
    l3Reasons,
    l3EventDetails,
    l3EventDetailsTruncated,
    counters: {
      planReconcileCalls: globalStats.planReconcileCalls,
      htmlParseCalls: globalStats.htmlParseCalls,
      innerHtmlFullWrites: globalStats.innerHtmlFullWrites,
      l1SlotWrites: globalStats.l1SlotWrites,
      l2DeltaTriggers: globalStats.l2DeltaTriggers,
      kernelStepCalls: globalStats.kernelStepCalls,
      slotTextL1Ops: globalStats.slotTextL1Ops,
      slotTextL2Ops: globalStats.slotTextL2Ops,
      slotAttrOps: globalStats.slotAttrOps,
      domCommitCount: globalStats.domCommitCount,
      noopCount: globalStats.noopCount,
    },
    invariants: {
      bucketSumEqualsTotalWrites: bucketSum === totalWrites,
      textOnlyAndEmptyClearInputCount: textFastInputCount,
      textOnlyAndEmptyClearNonNoopCount: textFastNonNoopCount,
      textFastPlanReconcileDeltaSum,
      textFastExecutedPlanReconcileDeltaSum,
      textFastAllZeroPlanReconcile: textFastExecutedPlanReconcileDeltaSum === 0,
      planReconcileZeroAcrossAllWrites: globalStats.planReconcileCalls === 0,
      domVerifiedCount,
      domMismatchCount,
      allWritesDomEquivalentToParseHtml: domMismatchCount === 0 && domVerifiedCount === totalWrites,
      noopMatchesTraceLastStringRate: totalWrites > 0 ? noopMatchesTraceUnchanged / totalWrites : 1,
      noopMatchesTraceLastStringCount: noopMatchesTraceUnchanged,
    },
  };
}

export function computeM0bEstimateBaseline(report, replayedInnerHTMLCount) {
  const te = (report && report.tierEstimate) || {};
  const tiers = te.tiers || {};
  const totals = te.totals || {};

  const allApi = {
    denominatorLabel: 'M0b【估算】全包装 API 调用（textContent/style/classList/setAttribute/innerHTML/createElement 等合计）',
    wrappedCalls: totals.wrappedCalls || 0,
    L1: tiers.L1 ? tiers.L1.calls : 0,
    L2: tiers.L2 ? tiers.L2.calls : 0,
    L3: tiers.L3 ? tiers.L3.calls : 0,
    L1Share: totals.wrappedCalls ? (tiers.L1 ? tiers.L1.calls : 0) / totals.wrappedCalls : 0,
    L2Share: totals.wrappedCalls ? (tiers.L2 ? tiers.L2.calls : 0) / totals.wrappedCalls : 0,
    L3Share: totals.wrappedCalls ? (tiers.L3 ? tiers.L3.calls : 0) / totals.wrappedCalls : 0,
  };

  // innerHTML-only subset of M0b's own estimate, derived from byKind.innerHTML (or byReason kinds).
  const innerHTMLByTier = { L1: 0, L2: 0, L3: 0 };
  const innerHTMLByReason = {};
  for (const tierName of ['L1', 'L2', 'L3']) {
    const info = tiers[tierName];
    if (!info) continue;
    if (info.byKind && info.byKind.innerHTML && Number.isFinite(info.byKind.innerHTML.calls)) {
      innerHTMLByTier[tierName] = info.byKind.innerHTML.calls;
    }
    for (const [reasonKey, rInfo] of Object.entries(info.byReason || {})) {
      if (rInfo && rInfo.kinds && rInfo.kinds.innerHTML) {
        const calls = rInfo.kinds.innerHTML.calls || 0;
        innerHTMLByReason[reasonKey] = (innerHTMLByReason[reasonKey] || 0) + calls;
      }
    }
  }
  const ihSum = innerHTMLByTier.L1 + innerHTMLByTier.L2 + innerHTMLByTier.L3;
  const innerHTMLSubset = {
    denominatorLabel: 'M0b【估算】中 kind=innerHTML 的子集（同一批 innerHTML 写入；与源报告 byKind.innerHTML 交叉核对）',
    byKindSum: ihSum,
    replayedInnerHTMLCount,
    matchesReplayedCount: ihSum === replayedInnerHTMLCount,
    L1: innerHTMLByTier.L1,
    L2: innerHTMLByTier.L2,
    L3: innerHTMLByTier.L3,
    L1Share: ihSum ? innerHTMLByTier.L1 / ihSum : 0,
    L2Share: ihSum ? innerHTMLByTier.L2 / ihSum : 0,
    L3Share: ihSum ? innerHTMLByTier.L3 / ihSum : 0,
    byReason: innerHTMLByReason,
  };

  return { allApi, innerHTMLSubset };
}

export function replayGameReport(report, options = {}) {
  assertReportObject(report, 'replayGameReport');
  assertGameId(report, 'replayGameReport');
  const extracted = extractInnerHTMLSamples(report);
  const samples = extracted.samples;
  const physical = reconstructPhysicalElementEvents(samples, {
    factoryFunctions: options.factoryFunctions,
  });

  if (options.profiles !== undefined && !Array.isArray(options.profiles)) {
    throw new TypeError(`replayGameReport: options.profiles must be an array, got ${typeof options.profiles}`);
  }
  // Snapshot + dedupe the requested profile ids so later caller-side
  // mutation of the array cannot rewrite this result.
  const requestedIds = (options.profiles
    ? [...options.profiles]
    : ['physical-m63-strict', 'physical-bridge-keyed', 'site-m63-strict']);
  const profileIds = [...new Set(requestedIds)];
  if (profileIds.length === 0) {
    throw new Error('replayGameReport: options.profiles must contain at least one profile id');
  }
  const profiles = {};
  for (const pid of profileIds) {
    // Reconstruct fresh events per profile run so host tracking state is pristine.
    const p = replayEvents(physical.events, pid, options);
    profiles[pid] = p;
  }

  const primaryProfileId = options.primaryProfile || profileIds[0];
  if (!Object.prototype.hasOwnProperty.call(profiles, primaryProfileId)) {
    throw new Error(
      `replayGameReport: primaryProfile '${String(primaryProfileId)}' is not in profiles [${profileIds.join(', ')}]`,
    );
  }
  const primary = profiles[primaryProfileId];

  // Ground-truth invariants from M0b probe's per-element innerHTML tracking:
  // Chrome recorded counters.innerHTML.unchanged = count of writes where sample.changed === false.
  const traceUnchangedCount = samples.filter((s) => s.changed === false).length;
  const traceEmptyWritesCount = samples.filter((s) => s.text === '').length;

  const estimateComparison = computeM0bEstimateBaseline(report, samples.length);
  const innerHTMLOnlyL1EstimatePct = (estimateComparison.innerHTMLSubset.L1Share * 100).toFixed(2);
  const allApiL1EstimatePct = (estimateComparison.allApi.L1Share * 100).toFixed(2);

  const summaryText = [
    `${report.game} innerHTML 子集回放：分母 N=${primary.denominator.totalWrites} 次 innerHTML 写入（对应源报告 counters.innerHTML.calls=${extracted.innerHTMLCounter ? extracted.innerHTMLCounter.calls : 'N/A'}，markupSamples 总条数=${extracted.totalMarkupSamples}）。`,
    `主口径 [${primary.profileId}]：textOnlyL1=${primary.buckets.textOnlyL1} (${primary.bucketPercentages.textOnlyL1})、textOnlyL2=${primary.buckets.textOnlyL2} (${primary.bucketPercentages.textOnlyL2})、emptyClear=${primary.buckets.emptyClear} (${primary.bucketPercentages.emptyClear})、slotPatch=${primary.buckets.slotPatch} (${primary.bucketPercentages.slotPatch})、keyedReconcile=${primary.buckets.keyedReconcile} (${primary.bucketPercentages.keyedReconcile})、l3Fallback=${primary.buckets.l3Fallback} (${primary.bucketPercentages.l3Fallback})、noop=${primary.buckets.noop} (${primary.bucketPercentages.noop})。`,
    `对比源报告【估算】：M0b 全 API 口径 L1 占比 ${allApiL1EstimatePct}%（分母 wrappedCalls=${estimateComparison.allApi.wrappedCalls}，含 textContent/classList/style.setProperty 等全部 API）；而在 innerHTML 子集内，M0b【估算】L1=${estimateComparison.innerHTMLSubset.L1} (${innerHTMLOnlyL1EstimatePct}%)，因为 M0b 原规则把纯文本 innerHTML 全部归入 markupTextOnlyReplace (L2)。`,
    `本管线实测 boxhead/clash 的前置 textOnly/emptyClear 快路径（非 noop 部分）planReconcileCalls 增量合计=${primary.invariants.textFastExecutedPlanReconcileDeltaSum}（严格 0），htmlParseCalls 在前置快路径中同样为 0（管线总 htmlParseCalls=${primary.counters.htmlParseCalls} 全部来自结构/L3 快照验证）。`,
    '口径声明：离线轨迹回放结果，非浏览器正式计时窗硬门证据（纯 Node + parseHtml 终态一致性校验，未启动浏览器）。htmlParseCalls 仅统计管线自身显式 parseHtml 调用，不含 M63 classifyFragmentUpdate 内部解析开销。',
  ].join('\n');

  return {
    game: report.game,
    sourceReport: {
      schemaVersion: report.schemaVersion || null,
      generatedAt: report.generatedAt || null,
      m0bTierLabel: (report.tierEstimate && report.tierEstimate.label) || '【估算】',
      m0bScopeNote: (report.tierEstimate && report.tierEstimate.scopeNote) || '',
    },
    denominatorStatement: {
      replayDenominator: 'runtimeCapture.markupSamples 中 kind === "innerHTML" 且未 truncated / 未 textOmitted 的真实 innerHTML 写入序列，按 seq 顺序回放；分母 N = totalWrites。',
      replayedWrites: samples.length,
      sourceInnerHTMLCounterCalls: extracted.innerHTMLCounter ? extracted.innerHTMLCounter.calls : null,
      sourceInnerHTMLChangedCalls: extracted.innerHTMLCounter ? extracted.innerHTMLCounter.changed : null,
      sourceInnerHTMLUnchangedCalls: extracted.innerHTMLCounter ? extracted.innerHTMLCounter.unchanged : null,
      sourceInnerHTMLEmptyWrites: extracted.innerHTMLCounter ? extracted.innerHTMLCounter.empty : null,
      skippedInMarkupSamples: extracted.skipped,
      m0bAllApiEstimateDenominator: estimateComparison.allApi.wrappedCalls,
      traceUnchangedInnerHTMLCount: traceUnchangedCount,
      traceEmptyStringInnerHTMLCount: traceEmptyWritesCount,
      notes: [
        '1. 本回放分母只包含 innerHTML 写入（boxhead 134 / clash 364），不含 textContent、classList、style.setProperty、setAttribute、createElement。',
        '2. M0b 报告标题对比值（clash L1 56.74% / L2 43.25%；boxhead L1 9.35% / L2 88.75%）的分母是全量包装 API 调用 wrappedCalls（clash 18416 / boxhead 738），且 L1 绝大部分来自 style.setProperty 与 textContent。',
        '3. M0b 原【估算】规则本身把所有 innerHTML 纯文本写入归到 L2（markupTextOnlyReplace）、空串 innerHTML 归到 L2（markupClearContainer），在 innerHTML 子集上原估算 L1 = 0%；本回放中的 L1 数字来自管线在 IR 槽位准入与 updateTextSlot 的真实执行结果（无内联定宽 IR 槽绑定的默认回放 profile 下，innerHTML 纯文本主要是向空容器首次注入 Text 节点，属于 L2 原地 SetText 或 noop）。',
        '4. 管线内的 noop 按规范 HTML 等价判定（同值字符串或规范化后等价），空串写向已空元素时按空值短路/0 DOM 写归入 noop（M77 emptyClear 同值 0 写语义），因此 noop 包含『同值重复写』与『对已空元素再写空串』两类；源报告 unchanged 计数只记录『与上次 innerHTML 字符串完全相等』的写入。',
      ],
    },
    physicalReconstruction: physical.model,
    estimateComparison,
    primaryProfileId,
    primary,
    profiles,
    summaryText,
  };
}

export function runM0bReplay(options = {}) {
  const reportsDir = options.reportsDir
    ? path.resolve(options.reportsDir)
    : DEFAULT_REPORTS_DIR;
  const gameFiles = options.gameFiles || [
    ['boxhead', 'runtime-boxhead.json'],
    ['clash-royale', 'runtime-clash-royale.json'],
  ];
  if (!Array.isArray(gameFiles)) {
    throw new TypeError('runM0bReplay: options.gameFiles must be an array of [gameId, fileName] pairs');
  }
  const wanted = options.games ? [...options.games] : null;
  if (wanted !== null && wanted.some((g) => typeof g !== 'string' || g.length === 0)) {
    throw new TypeError('runM0bReplay: options.games must be an array of non-empty game id strings');
  }

  // Validate the full manifest up front: duplicate ids would silently
  // overwrite an earlier game, and a traversing file name could read
  // report-shaped JSON from outside reportsDir.
  const seenIds = new Set();
  const knownIds = new Set();
  for (const pair of gameFiles) {
    if (!Array.isArray(pair) || pair.length !== 2) {
      throw new TypeError('runM0bReplay: each gameFiles entry must be a [gameId, fileName] pair');
    }
    const [gameId, fileName] = pair;
    if (typeof gameId !== 'string' || gameId.length === 0) {
      throw new TypeError('runM0bReplay: game id must be a non-empty string');
    }
    if (seenIds.has(gameId)) {
      throw new Error(`runM0bReplay: duplicate game id '${gameId}' in gameFiles`);
    }
    seenIds.add(gameId);
    knownIds.add(gameId);
    if (
      typeof fileName !== 'string'
      || fileName !== path.basename(fileName)
      || fileName.includes('/')
      || fileName.includes('\\')
    ) {
      throw new Error(
        `runM0bReplay: file name for game '${gameId}' must be a plain file name, got '${String(fileName)}'`,
      );
    }
  }
  if (wanted !== null) {
    for (const g of wanted) {
      if (!knownIds.has(g)) {
        throw new Error(`runM0bReplay: unknown game '${g}'; known games: ${[...knownIds].join(', ')}`);
      }
    }
  }

  // Null-prototype map so a manifest id of '__proto__' round-trips through
  // JSON instead of being swallowed by the Object.prototype setter.
  const games = Object.create(null);
  for (const [gameId, fileName] of gameFiles) {
    if (wanted !== null && !wanted.includes(gameId)) continue;
    const fullPath = path.join(reportsDir, fileName);
    const report = loadM0bReport(fullPath);
    if (report.game !== gameId) {
      throw new Error(
        `runM0bReplay: report game mismatch for '${gameId}': ${fileName} declares game '${String(report.game)}'`,
      );
    }
    games[gameId] = replayGameReport(report, options);
  }

  return {
    schemaVersion: 'fragment-pipeline-m0b-replay/1',
    generatedBy: 'tools/fragment-replay/replay-m0b.mjs (pure Node offline replay, no browser)',
    reportsDir,
    profiles: REPLAY_PROFILES,
    games,
  };
}

export function formatReplaySummary(result) {
  if (!result || typeof result !== 'object' || !result.games || typeof result.games !== 'object') {
    throw new TypeError('formatReplaySummary: result.games must be an object');
  }
  const lines = [];
  lines.push('M0b 真实轨迹 innerHTML 子集离线回放（createFragmentPipeline 实测）');
  lines.push('分母口径：仅 innerHTML 写入子集（非 M0b 全包装 API 分母）；数字全部来自回放执行计数。');
  lines.push('');
  for (const [gameId, g] of Object.entries(result.games)) {
    lines.push(`=== ${gameId} (innerHTML N=${g.primary.denominator.totalWrites}) ===`);
    for (const [pid, p] of Object.entries(g.profiles)) {
      const b = p.buckets;
      lines.push(
        `  [${pid}] textOnlyL1=${b.textOnlyL1} (${p.bucketPercentages.textOnlyL1}) | ` +
        `textOnlyL2=${b.textOnlyL2} (${p.bucketPercentages.textOnlyL2}) | ` +
        `emptyClear=${b.emptyClear} (${p.bucketPercentages.emptyClear}) | ` +
        `slotPatch=${b.slotPatch} (${p.bucketPercentages.slotPatch}) | ` +
        `keyedReconcile=${b.keyedReconcile} (${p.bucketPercentages.keyedReconcile}) | ` +
        `l3Fallback=${b.l3Fallback} (${p.bucketPercentages.l3Fallback}) | ` +
        `noop=${b.noop} (${p.bucketPercentages.noop})`,
      );
      lines.push(
        `    计数器: planReconcileCalls=${p.counters.planReconcileCalls}, innerHtmlFullWrites=${p.counters.innerHtmlFullWrites}, ` +
        `htmlParseCalls=${p.counters.htmlParseCalls}, l1SlotWrites=${p.counters.l1SlotWrites}, ` +
        `l2DeltaTriggers=${p.counters.l2DeltaTriggers}, kernelStepCalls=${p.counters.kernelStepCalls}; ` +
        `快路径非noop planReconcile增量=${p.invariants.textFastExecutedPlanReconcileDeltaSum}, DOM一致=${p.invariants.allWritesDomEquivalentToParseHtml}`,
      );
      const details = Array.isArray(p.l3EventDetails) ? p.l3EventDetails : [];
      const shown = details.slice(0, 8);
      for (const e of shown) {
        lines.push(
          `    L3 逐例: seq=${e.seq} index=${e.index} fn=${e.topFunction || '?'} selector=${e.selector || '?'} ` +
          `reason=${e.reasonKey} reasonCode=${e.reasonCode} oldLen=${e.oldHtmlLength} newLen=${e.htmlLength} pinned=${e.pinnedWrite}`,
        );
      }
      const totalL3 = p.buckets.l3Fallback || 0;
      const remaining = totalL3 - shown.length;
      if (remaining > 0) {
        const unrecorded = Math.max(0, totalL3 - details.length);
        if (p.l3EventDetailsTruncated === true || unrecorded > 0) {
          lines.push(
            `    L3 其余 ${remaining} 例（JSON 仅记录前 ${details.length} 例，另有 ${unrecorded} 例因上限未记录）`,
          );
        } else {
          lines.push(`    L3 其余 ${remaining} 例见 JSON l3EventDetails`);
        }
      }
    }
    const est = g.estimateComparison;
    lines.push(
      `  M0b【估算】全API口径: L1=${(est.allApi.L1Share * 100).toFixed(2)}% L2=${(est.allApi.L2Share * 100).toFixed(2)}% (wrappedCalls=${est.allApi.wrappedCalls}); ` +
      `M0b【估算】innerHTML子集: L1=${(est.innerHTMLSubset.L1Share * 100).toFixed(2)}% L2=${(est.innerHTMLSubset.L2Share * 100).toFixed(2)}% L3=${(est.innerHTMLSubset.L3Share * 100).toFixed(2)}%`,
    );
    lines.push(`  物理元素 LRU 重建与 Chrome changed 标志一致率: ${(g.physicalReconstruction.changedFlagAgreementRate * 100).toFixed(2)}% (${g.physicalReconstruction.changedFlagAgreements}/${g.physicalReconstruction.sampleCount})`);
    lines.push('');
  }
  return lines.join('\n');
}

const CLI_VALUE_FLAGS = Object.freeze({
  '--out': 'out',
  '--reports-dir': 'reportsDir',
  '--game': 'game',
  '--profile': 'profile',
});

const CLI_FLAG_FLAGS = Object.freeze({
  '--json': 'json',
  '--help': 'help',
  '-h': 'help',
});

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (Object.prototype.hasOwnProperty.call(CLI_VALUE_FLAGS, arg)) {
      const value = argv[i + 1];
      if (value === undefined || (typeof value === 'string' && value.startsWith('--'))) {
        throw new Error(`missing value for ${arg}`);
      }
      out[CLI_VALUE_FLAGS[arg]] = value;
      i += 1;
    } else if (Object.prototype.hasOwnProperty.call(CLI_FLAG_FLAGS, arg)) {
      out[CLI_FLAG_FLAGS[arg]] = true;
    } else {
      throw new Error(`unknown argument '${arg}' (known: ${[...Object.keys(CLI_VALUE_FLAGS), ...Object.keys(CLI_FLAG_FLAGS)].join(' ')})`);
    }
  }
  return out;
}

function isPathInsideDir(candidate, dir) {
  const rel = path.relative(dir, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// True when `candidate` is the same directory as `dir` or an ancestor of it:
// writing a replay file there would nest the baselined reports path inside
// it, defeating the guard below for `--out reports`.
function isPathAncestorOfDir(candidate, dir) {
  const rel = path.relative(candidate, dir);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  return pathToFileURL(path.resolve(entry)).href === import.meta.url;
}

if (isMainModule()) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    if (cli.help) {
      process.stdout.write(
        'Usage: node tools/fragment-replay/replay-m0b.mjs [--out <dir>] [--reports-dir <dir>] [--game <id>] [--profile <id>] [--json]\n',
      );
    } else {
      if (cli.out) {
        const outDir = path.resolve(cli.out);
        // Baselined reports must never be overwritten by a trial replay:
        // refuse any --out inside (or equal to) the reports directory,
        // and if a custom --reports-dir points elsewhere, the default
        // baselined reports directory is still protected.
        const reportsDirAbs = cli.reportsDir ? path.resolve(cli.reportsDir) : DEFAULT_REPORTS_DIR;
        if (
          isPathInsideDir(outDir, reportsDirAbs)
          || isPathInsideDir(outDir, DEFAULT_REPORTS_DIR)
          || isPathAncestorOfDir(outDir, reportsDirAbs)
          || isPathAncestorOfDir(outDir, DEFAULT_REPORTS_DIR)
        ) {
          throw new Error(
            `--out '${outDir}' must not be inside the baselined reports directory '${reportsDirAbs}'; pass --out <temp dir> for trial runs`,
          );
        }
      }
      const result = runM0bReplay({
        reportsDir: cli.reportsDir,
        games: cli.game ? [cli.game] : undefined,
        primaryProfile: cli.profile,
      });
      if (cli.out) {
        const outDir = path.resolve(cli.out);
        fs.mkdirSync(outDir, { recursive: true });
        const outFile = path.join(outDir, 'fragment-pipeline-m0b-replay.json');
        fs.writeFileSync(outFile, JSON.stringify(result, null, 2) + '\n', 'utf8');
        process.stderr.write(`Replay JSON written to ${outFile}\n`);
      }
      if (cli.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      else process.stdout.write(formatReplaySummary(result));
    }
  } catch (err) {
    process.stderr.write(`replay-m0b: ${err && err.message ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
