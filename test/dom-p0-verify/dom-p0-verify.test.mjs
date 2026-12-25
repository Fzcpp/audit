import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { generateP0Cases, assertUniqueCaseIds, COVERAGE_GROUPS } from '../../tools/dom-p0-verify/cases.mjs';
import {
  normalizeTrace,
  compareTraces,
  diffValues,
  stableStringify,
} from '../../tools/dom-p0-verify/normalizer.mjs';
import { canonicalizeOuterHtml, serializeNodeOuter, serializeNodeInner, attributesSnapshot } from '../../tools/dom-p0-verify/serializer.mjs';
import { executePlanOnBackend } from '../../tools/dom-p0-verify/plan-executor.mjs';
import { createBridgeBackend } from '../../tools/dom-p0-verify/bridge-backends.mjs';
import { createPureMutationObserver } from '../../tools/dom-p0-verify/pure-mo.mjs';
import { makeHostFacade } from '../../tools/dom-p0-verify/host-adapter.mjs';
import { buildRootCauseFindings } from '../../tools/dom-p0-verify/findings.mjs';
import { buildBrowserRunnerSource } from '../../tools/dom-p0-verify/bundle.mjs';
import { buildComparisonReport } from '../../tools/dom-p0-verify/run-dom-p0.mjs';
import { renderMarkdownReport } from '../../tools/dom-p0-verify/report-md.mjs';
import { applyFaultInjection } from '../../tools/dom-p0-verify/browser-entry.mjs';
import { setAttributeGuarded } from '../../src/dom-bridge/value-guards.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');
const REPORT_DIR = path.join(AUDIT_ROOT, 'reports', 'dom-p0');
const RESULTS_JSON_PATH = path.join(REPORT_DIR, 'dom-p0-results.json');
const REPORT_MD_PATH = path.join(REPORT_DIR, 'DOM-P0-DIFF-REPORT.md');

function readCommittedReport() {
  return JSON.parse(fs.readFileSync(RESULTS_JSON_PATH, 'utf8'));
}

test('plan generator: >=80 cases, unique ids, JSON-serializable, all required categories covered', () => {
  const cases = generateP0Cases();
  assert.ok(cases.length >= 80, `expected >=80 cases, got ${cases.length}`);
  assert.equal(cases.length, 146);
  assert.equal(assertUniqueCaseIds(cases), true);
  const roundTrip = JSON.parse(JSON.stringify(cases));
  assert.equal(roundTrip.length, cases.length);

  const cats = new Set(cases.map((c) => c.category));
  for (const g of COVERAGE_GROUPS) assert.ok(cats.has(g.key), `missing coverage group ${g.key}`);

  const allJson = JSON.stringify(cases);
  for (const needle of ['datasetSet', 'datasetDelete', 'classList', 'innerHTML', 'passive', 'once', 'stopPropagation', 'stopImmediatePropagation', 'preventDefault', 'removeEventListener', 'checkbox', 'label', 'geometryGet']) {
    assert.ok(allJson.includes(needle), `plan corpus must include ${needle}`);
  }
  for (const ent of ['&amp;', '&lt;', '&gt;', '&quot;', '&#39;', '&nbsp;']) {
    assert.ok(allJson.includes(ent), `innerHTML cases must cover entity ${ent}`);
  }
});

test('plan generator determinism: two independent generations produce byte-identical plans', () => {
  assert.equal(JSON.stringify(generateP0Cases()), JSON.stringify(generateP0Cases()));
});

test('trace normalizer: strips irrelevant node-id noise while preserving event order and relative target paths', () => {
  const t = {
    caseId: 'c1',
    events: [
      { type: 'click', targetPath: '$root/div0/span0', currentTargetPath: '$root', eventPhase: 3, defaultPrevented: false, cancelable: true, cancelBubble: false, nodeId: '__node_id_991__' },
      { type: 'click', targetPath: '$root/div0/span0', currentTargetPath: '$root/div0', eventPhase: 3, defaultPrevented: false, cancelable: true, cancelBubble: true },
    ],
    steps: [],
    moBatches: [],
    finalDom: { outerHTML: '<div><span></span></div>' },
  };
  const n1 = normalizeTrace(t);
  const t2 = JSON.parse(JSON.stringify(t));
  t2.events[0].nodeId = '__node_id_42__';
  t2.events[0].irrelevantTimestamp = 12345;
  assert.equal(stableStringify(n1), stableStringify(normalizeTrace(t2)));

  const tSwap = JSON.parse(JSON.stringify(t));
  [tSwap.events[0], tSwap.events[1]] = [tSwap.events[1], tSwap.events[0]];
  assert.equal(compareTraces(t, tSwap).matched, false);

  const tPath = JSON.parse(JSON.stringify(t));
  tPath.events[0].targetPath = '$root/div1/span0';
  assert.equal(compareTraces(t, tPath).matched, false);
});

test('comparator teeth across every documented field: cancelBubble, class, textContent, currentTargetPath, defaultPrevented, eventPhase, classTokens order', () => {
  const baseTrace = () => ({
    caseId: 'tooth',
    events: [{ label: 'a', type: 'click', targetPath: '$root/div0', currentTargetPath: '$root', eventPhase: 2, defaultPrevented: false, cancelable: true, cancelBubble: false }],
    steps: [{ index: 0, op: 'snapshot', snapshot: { textContent: 'abc', attributes: { class: 'x' } } }],
    moBatches: [],
    finalDom: { outerHTML: '<div class="x">abc</div>', innerHTML: '<span>abc</span>', textContent: 'abc', attributes: { class: 'x' }, classTokens: ['x'], dataset: {} },
  });

  const mutations = [
    ['cancelBubble false -> true', (t) => { t.events[0].cancelBubble = true; }],
    ['cancelBubble true -> false (when already true)', (t) => { t.events[0].cancelBubble = true; }],
    ['class attribute changed', (t) => { t.finalDom.attributes.class = 'y'; t.finalDom.outerHTML = '<div class="y">abc</div>'; }],
    ['textContent changed', (t) => { t.finalDom.textContent = 'abd'; }],
    ['step snapshot textContent changed', (t) => { t.steps[0].snapshot.textContent = 'different'; }],
    ['currentTargetPath changed', (t) => { t.events[0].currentTargetPath = '$root/div9'; }],
    ['defaultPrevented flipped', (t) => { t.events[0].defaultPrevented = true; }],
    ['eventPhase changed', (t) => { t.events[0].eventPhase = 3; }],
    ['classTokens order changed', (t) => { t.finalDom.classTokens = ['y', 'x']; }],
  ];

  for (const [name, mut] of mutations) {
    const a = baseTrace();
    const b = baseTrace();
    mut(b);
    if (stableStringify(normalizeTrace(a)) === stableStringify(normalizeTrace(b))) {
      // For the identity-case row above (both became true), build distinct base to still assert flip detection
      const c = baseTrace();
      c.events[0].cancelBubble = true;
      assert.equal(compareTraces(c, b).matched, true, `${name}: same value both true must match`);
      assert.equal(compareTraces(baseTrace(), c).matched, false, 'cancelBubble true vs false must mismatch');
      continue;
    }
    const cmp = compareTraces(a, b);
    assert.equal(cmp.matched, false, `mutation must be detected: ${name}`);
    assert.ok(cmp.diffs.length > 0);
  }
});

test('trace normalizer: does not reorder class tokens or child order inside outerHTML / classTokens', () => {
  const a = normalizeTrace({ caseId: 'x', events: [], steps: [], finalDom: { outerHTML: '<div class="b a"></div>', classTokens: ['b', 'a'] } });
  const b = normalizeTrace({ caseId: 'x', events: [], steps: [], finalDom: { outerHTML: '<div class="a b"></div>', classTokens: ['a', 'b'] } });
  assert.equal(compareTraces(a, b).matched, false);
});

test('canonicalizeOuterHtml normalizes attribute order & class whitespace but preserves tags/text', () => {
  const s1 = canonicalizeOuterHtml('<div title="x" class=" a  b "><span>S</span></div>');
  const s2 = canonicalizeOuterHtml('<div class="a b" title="x"><span>S</span></div>');
  assert.equal(s1, s2);
  assert.notEqual(canonicalizeOuterHtml('<span></span>'), canonicalizeOuterHtml('<div></div>'));
});

test('3 remote negative controls are 100% detected as mismatch by the real comparator', () => {
  const base = {
    caseId: 'neg-base',
    events: [
      { label: 'e1', type: 'ping', targetPath: '$root/div0', currentTargetPath: '$root/div0', eventPhase: 2, defaultPrevented: false, cancelable: true },
      { label: 'e2', type: 'ping', targetPath: '$root/div0', currentTargetPath: '$root/div0', eventPhase: 2, defaultPrevented: false, cancelable: true },
      { label: 'once-1', type: 'once', targetPath: '$root', currentTargetPath: '$root', eventPhase: 3, defaultPrevented: false, cancelable: true },
    ],
    steps: [],
    moBatches: [],
    finalDom: { outerHTML: '<div></div>', textContent: 'ok' },
  };
  assert.equal(compareTraces(base, base).matched, true);
  for (const kind of ['swap-event-order', 'drop-once-second-suppression', 'corrupt-dataset-delete']) {
    const faulted = applyFaultInjection(base, kind);
    assert.equal(compareTraces(base, faulted).matched, false, `negative control ${kind} must mismatch`);
  }
});

test('P1-2 fnRegistry: same fnId always resolves to identical function reference across add/remove/on*; different fnId differs', async () => {
  const addRefs = [];
  const removeRefs = [];
  const fakeBackend = {
    name: 'spy', armMode: 'pure-js-bridge-core',
    createContext() {
      const host = { tagName: 'DIV', nodeType: 1, _children: [], parentElement: null, parentNode: null, childNodes: [] };
      const root = { tagName: 'DIV', nodeType: 1, _children: [host], parentElement: null, parentNode: null, childNodes: [host] };
      host.parentElement = root; host.parentNode = root;
      const named = new Map([['$root', root], ['host', host]]);
      return {
        rootHandle: root, bodyHandle: null, named, fnMap: new Map(), handlers: new Map(),
        events: [], steps: [], moBatches: [], moRecordCount: 0, checkpoints: [], errors: [], reusedEvents: new Map(),
        pathOf: (n) => (n === root ? '$root' : '$root/host'),
        resolveNode(r) { return named.get(r) || root; },
        nameNode(k, n) { named.set(k, n); },
        readCheckedIfInput() { return undefined; },
      };
    },
    describeBackend() { return {}; },
    async checkpoint() {},
    tagNameOf(el) { return el.tagName; },
    childCountOf(el) { return el._children.length; },
    readOuterHTML() { return '<div></div>'; },
    readInnerHTML() { return ''; },
    readTextContent() { return ''; },
    attributesOf() { return {}; },
    datasetOf() { return {}; },
    classTokensOf() { return []; },
    addListener(ctx, el, type, fn, opts, fnId) { addRefs.push({ fn, fnId, opts }); },
    removeListener(ctx, el, type, fn, opts, fnId) { removeRefs.push({ fn, fnId, opts }); },
    setOnHandler(ctx, el, type, fn) { if (fn) addRefs.push({ fn, fnId: 'on-' + type }); },
    lookupListener() { return null; },
  };

  const plan = {
    id: 'fn-id-registry',
    steps: [
      { op: 'createElement', tag: 'div', as: 'host' },
      { op: 'addEventListener', targetRef: 'host', type: 'x', fnId: 'sharedFn', label: 'firstLabel', actions: [{ kind: 'log' }] },
      { op: 'addEventListener', targetRef: 'host', type: 'x', fnId: 'sharedFn', label: 'secondLabelShouldBeIgnored', options: { once: true }, actions: [{ kind: 'log' }] },
      { op: 'addEventListener', targetRef: 'host', type: 'y', fnId: 'otherFn', label: 'otherLabel', actions: [{ kind: 'log' }] },
      { op: 'removeEventListener', targetRef: 'host', type: 'x', handlerFnId: 'sharedFn', options: { capture: false } },
      { op: 'setOnEventHandler', targetRef: 'host', type: 'x', handlerFnId: 'sharedFn', label: 'onLabelIgnored' },
    ],
  };
  const trace = await executePlanOnBackend(plan, fakeBackend);
  assert.equal(addRefs.length, 4); // 3 addEventListener + 1 setOnEventHandler reusing the same reference
  assert.equal(addRefs[0].fn, addRefs[1].fn, 'same fnId must pass identical function reference to addListener');
  assert.notEqual(addRefs[0].fn, addRefs[2].fn, 'different fnId must be a different function reference');
  assert.equal(removeRefs.length, 1);
  assert.equal(removeRefs[0].fn, addRefs[0].fn, 'removeEventListener must receive the exact same registered reference');
  assert.equal(trace.fnRegistrySummary.sharedFn, 1, 'fnRegistrySummary must show exactly 1 distinct function reference for sharedFn');
});

test('P1-2 same-fn semantics on real events.mjs (pure-js-bridge-core) for ev-016..ev-021', async () => {
  const cases = generateP0Cases();
  const expectedEventCounts = {
    'ev-016': 1, // capture=true left after removing capture=false; removing capture=true then empties
    'ev-017': 1, // bubble left after removing capture=true (label fixed to first registration 'cap')
    'ev-018': 1, // same with boolean true
    'ev-019': 1, // duplicate add dedup -> only 1 call ('first'), never 'second-ignored'
    'ev-020': 2, // non-once registered first; later once:true ignored -> fires on both dispatches as 'firstNonOnce'
    'ev-021': 2, // same fn registered capture:true and capture:false both fire (same label fixed to 'capListener')
  };
  for (const id of Object.keys(expectedEventCounts)) {
    const plan = cases.find((c) => c.id === id);
    const trace = await executePlanOnBackend(plan, createBridgeBackend('pure-js-bridge-core'));
    assert.equal(trace.errors.length, 0, `${id} executor errors`);
    assert.equal(trace.events.length, expectedEventCounts[id], `${id} same-handler event count`);
    const fnIds = plan.steps.filter((s) => s.op === 'addEventListener' || s.op === 'removeEventListener');
    const fnIdsList = fnIds.map((s) => s.fnId || s.handlerFnId);
    for (const fid of fnIdsList) {
      assert.equal(trace.fnRegistrySummary[fid], 1, `${id} fnId ${fid} must map to exactly one function reference`);
    }
  }
  const t19 = await executePlanOnBackend(cases.find((c) => c.id === 'ev-019'), createBridgeBackend('pure-js-bridge-core'));
  assert.equal(t19.events[0].label, 'first', 'ev-019 must never emit second-ignored label');
  const t17 = await executePlanOnBackend(cases.find((c) => c.id === 'ev-017'), createBridgeBackend('pure-js-bridge-core'));
  assert.equal(t17.events[0].label, 'cap', 'ev-017 remaining listener must carry first registered label');
});

test('P1-1: harness contains no validateTokenOrThrow pre-validation and createGuardedClassList behavior is unwrapped', async () => {
  const src = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'dom-p0-verify', 'bridge-backends.mjs'), 'utf8');
  assert.ok(!src.includes('validateTokenOrThrow'), 'harness must not contain validateTokenOrThrow pre-validation');

  const report = readCommittedReport();
  const dcl2 = report.findings.find((f) => f.id === 'D-CL-02');
  if (dcl2) {
    assert.ok(dcl2.rootCause.includes('createGuardedClassList'));
    for (const id of dcl2.affectedCaseIds) {
      const cr = report.caseResults.find((c) => c.caseId === id);
      assert.ok(cr, `${id} must be present in caseResults`);
      for (const arm of ['pure-js-bridge-core', 'bridge-over-dom-adapter']) {
        assert.equal(cr[arm].matched, false, `${id} listed by D-CL-02 must mismatch ${arm} (no false PASS)`);
        assert.ok(report.mismatchList.some((m) => m.caseId === id && m.armMode === arm), `${id} must appear in mismatchList for ${arm}`);
      }
      for (const arm of dcl2.affectedArmModes) assert.ok(dcl2.caseIdsByArm[arm].includes(id));
    }
    assert.ok(dcl2.affectedArmModes.includes('pure-js-bridge-core') && dcl2.affectedArmModes.includes('bridge-over-dom-adapter'));
  } else {
    // No D-CL-02 entry: the formerly mismatching illegal-token cases must now PASS on both arms.
    for (const id of ['cl-009', 'cl-010', 'cl-011']) {
      const cr = report.caseResults.find((c) => c.caseId === id);
      assert.ok(cr, `${id} must be present in caseResults`);
      assert.equal(cr['pure-js-bridge-core'].matched, true, `${id} must PASS pure-js-bridge-core when D-CL-02 is absent`);
      assert.equal(cr['bridge-over-dom-adapter'].matched, true, `${id} must PASS bridge-over-dom-adapter when D-CL-02 is absent`);
      assert.ok(!report.mismatchList.some((m) => m.caseId === id), `${id} must not appear in mismatchList when D-CL-02 is absent`);
    }
  }
});

test('P1-3 findings armModes and affected caseIds strictly match real mismatch results; no contradictory D-OTHER-05 or attr-011 text', () => {
  const report = readCommittedReport();
  const crById = new Map(report.caseResults.map((c) => [c.caseId, c]));

  const seenPairs = new Set();
  for (const f of report.findings) {
    assert.ok(!f.id.startsWith('D-OTHER-05'), 'D-OTHER-05 must not exist');
    assert.ok(!f.title.includes('D-OTHER'));
    assert.ok(Array.isArray(f.affectedArmModes) && f.affectedArmModes.length > 0);
    assert.ok(f.caseIdsByArm, `finding ${f.id} must expose caseIdsByArm`);

    for (const arm of f.affectedArmModes) {
      assert.ok(['pure-js-bridge-core', 'bridge-over-dom-adapter'].includes(arm));
      const idsForArm = f.caseIdsByArm[arm] || [];
      assert.ok(idsForArm.length > 0, `${f.id} arm ${arm} must have non-empty caseIdsByArm`);
      for (const cid of idsForArm) {
        const cr = crById.get(cid);
        assert.ok(cr, `${f.id} references unknown caseId ${cid}`);
        assert.equal(cr[arm].matched, false, `Invariant: ${f.id} claims ${arm}×${cid} mismatch, but caseResults matched !== false`);
        assert.ok(report.mismatchList.some((m) => m.caseId === cid && m.armMode === arm));
        seenPairs.add(`${arm}::${cid}`);
      }
      // Every actual mismatch for this finding's candidate cases in that arm must be declared in caseIdsByArm
      for (const cid of f.affectedCaseIds) {
        const cr = crById.get(cid);
        if (cr && cr[arm].matched === false && f.caseIdsByArm[arm].includes(cid)) {
          assert.ok(idsForArm.includes(cid));
        }
      }
    }
  }

  // Completeness: findings partition ALL mismatches (nothing dropped or duplicated)
  assert.equal(seenPairs.size, report.mismatchList.length, 'every mismatch entry must be covered by exactly one finding pair');
  for (const m of report.mismatchList) {
    assert.ok(seenPairs.has(`${m.armMode}::${m.caseId}`), `mismatch ${m.armMode}×${m.caseId} missing from findings`);
  }

  // InnerHTML reconcile cases that still mismatch must belong to their root-cause
  // finding with BOTH arms; cases that now PASS must be absent from every finding.
  const expectations = {
    'D-HTML-01': ['html-013'],
    'D-HTML-04': ['html-019'],
    'D-HTML-02': ['html-020', 'html-029'],
  };
  for (const [fid, ids] of Object.entries(expectations)) {
    const f = report.findings.find((x) => x.id === fid);
    if (!f) {
      for (const cid of ids) {
        const cr = crById.get(cid);
        assert.ok(cr, `${cid} must exist`);
        assert.equal(cr['pure-js-bridge-core'].matched, true, `${cid} must PASS pure-js-bridge-core when ${fid} is absent`);
        assert.equal(cr['bridge-over-dom-adapter'].matched, true, `${cid} must PASS bridge-over-dom-adapter when ${fid} is absent`);
      }
      continue;
    }
    for (const arm of ['pure-js-bridge-core', 'bridge-over-dom-adapter']) {
      assert.ok(f.affectedArmModes.includes(arm), `${fid} must declare ${arm} affected`);
      for (const cid of ids) assert.ok(f.caseIdsByArm[arm].includes(cid), `${fid} must list ${cid} for ${arm}`);
    }
    for (const cid of ids) {
      const cr = crById.get(cid);
      for (const arm of ['pure-js-bridge-core', 'bridge-over-dom-adapter']) {
        const routes = (cr.innerHTMLRoutes[arm] || []);
        assert.ok(routes.length > 0, `${cid} must have recorded innerHTMLRoutes`);
        assert.equal(routes[routes.length - 1].kind, 'reconcile', `${cid} failing innerHTML write on ${arm} must have taken reconcile route, got ${JSON.stringify(routes)}`);
      }
    }
    assert.ok(f.rootCause.includes('reconcile'), `${fid} rootCause must explain reconcile route`);
  }

  const md = fs.readFileSync(REPORT_MD_PATH, 'utf8');
  assert.ok(!md.includes('D-OTHER-05'));
  assert.ok(!md.includes('该臂此处一致'));
  assert.ok(!md.includes('bridge-over-dom-adapter 用原生 DOM 回退解析与 Chrome 一致'));
  const dAttr02 = report.findings.find((f) => f.id === 'D-ATTR-02');
  if (dAttr02) assert.ok(!dAttr02.affectedCaseIds.includes('attr-011'), 'attr-011 passes on both arms and must not be claimed affected by D-ATTR-02');
});

test('P1-4 coverageBoundary coalesce disclosure is recorded in JSON and rendered into Markdown', () => {
  const report = readCommittedReport();
  assert.ok(report.coverageBoundary.coalesceHarnessOrchestrationDisclosure);
  const disc = report.coverageBoundary.coalesceHarnessOrchestrationDisclosure;
  assert.ok(disc.includes('coalesceSameFrameWrites'));
  assert.ok(disc.includes('harness'));
  const md = renderMarkdownReport(report);
  assert.ok(md.includes(disc), 'renderMarkdownReport must embed coalesceHarnessOrchestrationDisclosure verbatim');
  assert.ok(fs.readFileSync(REPORT_MD_PATH, 'utf8').includes(disc), 'committed MD must embed coalesce disclosure');
});

test('P2 return-shape alignment: applyAttributeDiff step returns { changedAttributes: [...] } identically across all 3 arms', () => {
  const report = readCommittedReport();
  const cr = report.caseResults.find((c) => c.caseId === 'attr-015');
  const sChrome = cr.traces.chrome.steps.find((s) => s.op === 'applyAttributeDiff');
  const sPure = cr.traces['pure-js-bridge-core'].steps.find((s) => s.op === 'applyAttributeDiff');
  const sDom = cr.traces['bridge-over-dom-adapter'].steps.find((s) => s.op === 'applyAttributeDiff');
  for (const s of [sChrome, sPure, sDom]) {
    assert.ok(s && s.value && Array.isArray(s.value.changedAttributes), 'value must be { changedAttributes: [...] }');
    assert.deepEqual(Object.keys(s.value), ['changedAttributes']);
  }
  assert.equal(JSON.stringify(sChrome.value), JSON.stringify(sPure.value));
  assert.equal(JSON.stringify(sChrome.value), JSON.stringify(sDom.value));

  // attr-015 mismatches (if any) must come only from MO / semantic state, not the return schema
  if (!cr['pure-js-bridge-core'].matched) {
    const mm = report.mismatchList.find((m) => m.caseId === 'attr-015' && m.armMode === 'pure-js-bridge-core');
    assert.ok(mm.diffs.every((d) => !d.path.includes('.changedAttributes') && !d.path.endsWith('steps[5].value')),
      `attr-015 must not fail on non-aligned return schema: ${JSON.stringify(mm.diffs)}`);
  }

  // Recompute compareTraces from stored traces to ensure committed matched flags and summary are self-consistent
  for (const c of report.caseResults) {
    const opts = { compareMo: c.compareMo !== false };
    const p = compareTraces(c.traces.chrome, c.traces['pure-js-bridge-core'], opts);
    const d = compareTraces(c.traces.chrome, c.traces['bridge-over-dom-adapter'], opts);
    assert.equal(c['pure-js-bridge-core'].matched, p.matched, `${c.caseId} pure matched flag consistency`);
    assert.equal(c['bridge-over-dom-adapter'].matched, d.matched, `${c.caseId} dom matched flag consistency`);
  }
});

test('pure-JS bridge core executor runs 30 sampled cases deterministically in pure Node (0 browser)', async () => {
  const cases = generateP0Cases().slice(0, 30);
  for (const c of cases) {
    const t1 = await executePlanOnBackend(c, createBridgeBackend('pure-js-bridge-core'));
    const t2 = await executePlanOnBackend(c, createBridgeBackend('pure-js-bridge-core'));
    assert.equal(t1.errors.length, 0, `case ${c.id} must have zero plan execution errors`);
    assert.equal(stableStringify(normalizeTrace(t1)), stableStringify(normalizeTrace(t2)), `case ${c.id} pure-js determinism`);
    assert.equal(t1.caseId, c.id);
  }
});

test('compareTraces ignores non-semantic nodeId fields but flags semantic diffs with exact path', () => {
  const a = { caseId: 'a', events: [], steps: [{ index: 0, nodeId: 'r1', value: 1 }], finalDom: { outerHTML: '<div></div>' } };
  const b = { caseId: 'a', events: [], steps: [{ index: 0, nodeId: 'r99', value: 2 }], finalDom: { outerHTML: '<div></div>' } };
  const cmp = compareTraces(a, b);
  assert.equal(cmp.matched, false);
  assert.ok(cmp.diffs.some((d) => d.path === '$.steps[0].value'));
  const diffs = diffValues({ a: [1, 2] }, { a: [1, 3] }, '$');
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0].path, '$.a[1]');
});

test('browser bundle builds, parses, and loads bridge modules in an isolated VM context', () => {
  const src = buildBrowserRunnerSource(AUDIT_ROOT);
  assert.ok(src.length > 100000);
  assert.ok(!/require\(['"]node:/.test(src));
  const ctx = vm.createContext({ console, Promise, setTimeout, clearTimeout });
  vm.runInContext(src, ctx);
  const loader = ctx.__DomP0Modules && ctx.__DomP0Modules.__load;
  assert.equal(typeof loader, 'function');
  assert.equal(typeof loader('src/dom-bridge/events.mjs').dispatchEventW3C, 'function');
  assert.equal(typeof loader('tools/dom-p0-verify/browser-entry.mjs').runPlanBatchInBrowser, 'function');
});

test('tools and tests contain no dynamic code construction or token references and never write to src/dom-bridge or games/', () => {
  for (const dirName of ['tools/dom-p0-verify', 'test/dom-p0-verify']) {
    const dirPath = path.join(AUDIT_ROOT, dirName);
    for (const file of fs.readdirSync(dirPath)) {
      if (!file.endsWith('.mjs')) continue;
      const text = fs.readFileSync(path.join(dirPath, file), 'utf8');
      const reEval = new RegExp('ev' + 'al\\s*\\(');
      const reFnCtor = new RegExp('new\\s+' + 'Func' + 'tion');
      const reTokenEnv = new RegExp('GITHUB' + '_TOKEN|GH' + '_TOKEN');
      assert.ok(!reEval.test(text), `${file} must not contain dynamic eval calls`);
      assert.ok(!reFnCtor.test(text), `${file} must not construct Function dynamically`);
      assert.ok(!reTokenEnv.test(text), `${file} must not reference token env vars`);
      assert.ok(!/writeFileSync\([^)]*src[\\/]dom-bridge/.test(text));
      assert.ok(!/writeFileSync\([^)]*games[\\/]/.test(text));
    }
  }
});

test('committed JSON report structure, summary invariants, and byte-identical Markdown re-render', () => {
  const json = readCommittedReport();
  assert.equal(json.mission, 'M116');
  assert.equal(json.schemaVersion, 'dom-p0-results/1');
  assert.ok(json.stats.totalCases >= 80);
  assert.equal(json.caseResults.length, json.stats.totalCases);

  const ids = new Set(json.caseResults.map((c) => c.caseId));
  assert.equal(ids.size, json.stats.totalCases);

  for (const armName of ['pure-js-bridge-core', 'bridge-over-dom-adapter']) {
    const a = json.stats.arms[armName];
    assert.equal(a.armMode, armName);
    assert.equal(a.pass + a.fail, json.stats.totalCases);
    assert.equal(a.mismatchCount, a.fail);
    const passCounted = json.caseResults.filter((c) => c[armName].matched).length;
    assert.equal(passCounted, a.pass, `${armName} per-case matches must sum to arm pass count`);
  }
  assert.equal(typeof json.stats.bridgeCoreP0PassRate, 'number');
  // M365: report regenerated by a fresh remote Chromium 140 run (ssh audit-tencent inside
  // audit-with-browser-lock) after M348. Pure-JS core reaches 146/146; bridge-over-dom-adapter
  // remains at 139/146 (7 disclosed residuals) and must stay honestly recorded.
  assert.equal(json.stats.arms['pure-js-bridge-core'].pass, 146);
  assert.equal(json.stats.arms['pure-js-bridge-core'].fail, 0);
  assert.equal(json.stats.bridgeCoreP0PassRate, 100);
  assert.equal(json.stats.arms['bridge-over-dom-adapter'].pass, 139);
  assert.equal(json.stats.arms['bridge-over-dom-adapter'].fail, 7);
  assert.equal(json.stats.bridgeOverDomP0PassRate, 95.21);
  assert.deepEqual(json.findings.map((f) => f.id), ['D-ATTR-01', 'D-CL-01', 'D-HTML-05']);
  for (const f of json.findings) assert.deepEqual(f.affectedArmModes, ['bridge-over-dom-adapter']);
  assert.deepEqual(
    json.mismatchList.map((m) => m.caseId).sort(),
    ['cl-004', 'cl-005', 'cl-012', 'cl-013', 'cl-014', 'cl-017', 'html-026'],
  );

  assert.equal(json.selfCheck.chromeNativeDeterministic, true);
  assert.equal(json.selfCheck.negativeControlsTotal, 3);
  assert.equal(json.selfCheck.negativeControlsDetected, 3);
  assert.equal(json.selfCheck.negativeControlsAllDetected, true);
  assert.equal(json.selfCheck.gatesPassed, true);

  // Categories in Markdown must match JSON counts
  const md = fs.readFileSync(REPORT_MD_PATH, 'utf8');
  assert.equal(renderMarkdownReport(json), md, 'renderMarkdownReport(json) must be byte-identical to committed MD');
  assert.ok(md.includes('非正式计时窗'));
  assert.ok(md.includes(String(json.stats.bridgeCoreP0PassRate)));
  assert.ok(md.includes(String(json.stats.bridgeOverDomP0PassRate)));
});

test('buildComparisonReport + renderMarkdownReport produce consistent synthetic end-to-end results', () => {
  const cases = generateP0Cases().slice(0, 8);
  const mkTrace = (plan) => ({
    caseId: plan.id,
    events: [{ label: 'a', type: 'ping', targetPath: '$root', currentTargetPath: '$root', eventPhase: 2, defaultPrevented: false, cancelable: true, cancelBubble: false }],
    steps: [{ index: 0, op: 'snapshot' }],
    moBatches: [], moBatchCount: 0, moRecordCount: 0, checkpoints: [],
    finalDom: { outerHTML: '<div></div>', innerHTML: '', textContent: '', attributes: {}, dataset: {}, classTokens: [], childCount: 0 },
    errors: [], innerHTMLRoutes: [], fnRegistrySummary: {},
  });
  const chrome = cases.map((c) => mkTrace(c));
  const pureJs = cases.map((c, i) => {
    const t = mkTrace(c);
    if (i === 2) t.events = [];
    return t;
  });
  const domAd = cases.map((c) => mkTrace(c));
  const negRuns = [
    { caseId: cases[0].id, faultKind: 'swap-event-order', cleanTrace: chrome[0], faultedTrace: { ...chrome[0], events: [...chrome[0].events, { ...chrome[0].events[0], label: 'b' }] } },
    { caseId: cases[1].id, faultKind: 'drop-once-second-suppression', cleanTrace: chrome[1], faultedTrace: { ...chrome[1], moBatches: [[{ type: 'attributes' }]] } },
    { caseId: cases[2].id, faultKind: 'corrupt-dataset-delete', cleanTrace: chrome[2], faultedTrace: { ...chrome[2], finalDom: { ...chrome[2].finalDom, outerHTML: '<div data-corrupted="1"></div>' } } },
  ];
  const report = buildComparisonReport({
    cases,
    chromeTraces: chrome,
    chromeTraces2: cases.map((c) => mkTrace(c)),
    domAdapterTraces: domAd,
    domAdapterTraces2: cases.map((c) => mkTrace(c)),
    pureJsTraces: pureJs,
    pureJsTraces2: pureJs.map((t) => JSON.parse(JSON.stringify(t))),
    negativeControlRuns: negRuns,
    environment: { userAgent: 'synthetic' },
  });
  assert.equal(report.stats.arms['pure-js-bridge-core'].pass, 7);
  assert.equal(report.stats.arms['bridge-over-dom-adapter'].pass, 8);
  assert.equal(report.selfCheck.gatesPassed, true);
  assert.equal(report.mismatchList.length, 1);
  const md = renderMarkdownReport(report);
  assert.ok(md.includes('# DOM Bridge P0 差分验证报告'));
});

test('ssh remote re-run on Tencent Cloud is skipped by default (runs only when AUDIT_RUN_REMOTE_DOM_P0=1)', async (t) => {
  if (process.env.AUDIT_RUN_REMOTE_DOM_P0 !== '1') {
    t.skip('Set AUDIT_RUN_REMOTE_DOM_P0=1 to execute live Tencent Cloud Chromium P0 re-run');
    return;
  }
  const outTmp = path.join(AUDIT_ROOT, 'out', `dom-p0-rerun-${Date.now()}`);
  fs.mkdirSync(outTmp, { recursive: true });
  try {
    execFileSync(process.execPath, [
      path.join(AUDIT_ROOT, 'tools', 'dom-p0-verify', 'run-dom-p0.mjs'),
      '--out-dir', outTmp,
    ], { stdio: 'inherit', timeout: 300000 });
    const fresh = JSON.parse(fs.readFileSync(path.join(outTmp, 'dom-p0-results.json'), 'utf8'));
    assert.ok(fresh.stats.totalCases >= 80);
    assert.equal(fresh.selfCheck.chromeNativeDeterministic, true);
    assert.equal(fresh.selfCheck.negativeControlsAllDetected, true);
  } finally {
    fs.rmSync(outTmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Harness fidelity regression tests (MO class oldValue & serializer class format)

function classMoOldValues(trace) {
  return trace.moBatches
    .flat()
    .filter((r) => r.type === 'attributes' && r.attributeName === 'class')
    .map((r) => (Object.prototype.hasOwnProperty.call(r, 'oldValue') ? r.oldValue : null));
}

function makeClassSteps(ops) {
  return [
    { op: 'createElement', tag: 'div', as: 'host', recordCheckpoint: false },
    { op: 'appendChild', targetRef: '$root', childRef: 'host', recordCheckpoint: false },
    ...ops.map((o) => ({ ...o, targetRef: 'host', recordCheckpoint: false })),
  ];
}

test('pure-mo oldValue fidelity: absent class -> add (null), class="" -> remove/clear (""), class="a" -> remove ("a"), removeAttribute resets to null', async () => {
  // 1. Initial no class -> add: class attribute absent before mutation -> oldValue is null (omitted in normalized trace).
  const t1 = await executePlanOnBackend({
    id: 'mo-no-class-add',
    steps: makeClassSteps([
      { op: 'classList', method: 'add', args: ['a'] },
      { op: 'microtaskCheckpoint' },
    ]),
  }, createBridgeBackend('pure-js-bridge-core'));
  assert.deepEqual(classMoOldValues(t1), [null]);
  assert.equal(t1.moBatches.flat().find((r) => r.attributeName === 'class').oldValue, undefined);

  // 2a. class="" present (after removing only token, Chrome keeps class="") -> add another token: oldValue must be ''.
  const t2a = await executePlanOnBackend({
    id: 'mo-empty-class-add',
    steps: makeClassSteps([
      { op: 'classList', method: 'add', args: ['a'] },
      { op: 'classList', method: 'remove', args: ['a'] },
      { op: 'classList', method: 'add', args: ['b'] },
      { op: 'microtaskCheckpoint' },
    ]),
  }, createBridgeBackend('pure-js-bridge-core'));
  assert.deepEqual(classMoOldValues(t2a), [null, 'a', '']);

  // 2b. class="a" -> remove "a" (clears tokens, class="" remains in Chrome): oldValue must be 'a', and the
  //     immediately following re-add in the next microtask must observe oldValue ''.
  const t2b = await executePlanOnBackend({
    id: 'mo-remove-last-token',
    steps: makeClassSteps([
      { op: 'setAttribute', name: 'class', value: 'a' },
      { op: 'classList', method: 'remove', args: ['a'] },
      { op: 'microtaskCheckpoint' },
      { op: 'classList', method: 'add', args: ['c'] },
      { op: 'microtaskCheckpoint' },
    ]),
  }, createBridgeBackend('pure-js-bridge-core'));
  assert.deepEqual(classMoOldValues(t2b), [null, 'a', '']);

  // 2c. Direct createPureMutationObserver unit check on raw _classes Set (non-batched Set.add / Set.clear):
  //     starting from empty _classes with present empty class string, set.add must report oldValue '' (not null).
  {
    const host = makeHostFacade({});
    const root = host.createElement('div');
    const child = host.createElement('span');
    child.attrs.class = '';
    root._children.push(child);
    child.parentNode = root;
    child.parentElement = root;
    const ctx = {
      rootHandle: root,
      moBatches: [],
      moRecordCount: 0,
      pathOf: (n) => (n === root ? '$root' : (n === child ? '$root/span0' : '?detached')),
    };
    const mo = createPureMutationObserver(ctx);
    mo.attachTo(root);
    child._classes.add('a');
    child._classes.add('b');
    mo.flush();
    mo.disconnect();
    assert.deepEqual(ctx.moBatches.flat().map((r) => ('oldValue' in r ? r.oldValue : null)), ['', 'a']);
  }

  // 3. Explicit removeAttribute('class') removes the attribute itself: a subsequent classList.add must see oldValue null.
  const t3 = await executePlanOnBackend({
    id: 'mo-remove-attribute-then-add',
    steps: makeClassSteps([
      { op: 'classList', method: 'add', args: ['x'] },
      { op: 'setAttribute', name: 'class', value: '' },
      { op: 'classList', method: 'add', args: ['y'] },
      { op: 'removeAttribute', name: 'class' },
      { op: 'classList', method: 'add', args: ['z'] },
      { op: 'microtaskCheckpoint' },
    ]),
  }, createBridgeBackend('pure-js-bridge-core'));
  assert.deepEqual(classMoOldValues(t3), [null, 'x', '', 'y', null]);

  // Source-level guard: pure-mo must never collapse an empty-string class value to null via `|| null`.
  const pureMoSrc = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'dom-p0-verify', 'pure-mo.mjs'), 'utf8');
  assert.ok(!/oldCls\s*\|\|\s*null/.test(pureMoSrc), 'pure-mo must not use `oldCls || null` which loses empty-string oldValue');
});

test('pure-mo classAttrState cache fidelity: read-only/no-op batches and direct attrs.class writes never drift oldValue (P2)', async () => {
  // P2-1 (backend path): backend.classList wraps EVERY method (incl. read-only contains
  // and no-op remove) in runClassBatchOn with its DOMTokenList update-steps hint. Only
  // read-only batches (contains/item/length) emit no record and must not overwrite the
  // cached RAW class string with the normalized join: after setAttribute('class', ' b  a ')
  // (hint 'set' caches the RAW string), a contains() read-only batch emits no record and
  // leaves the cached raw string untouched. Update-steps batches (hint updateSteps=true,
  // incl. add-existing / remove-missing / toggle flip) re-serialize the class attribute
  // from the ordered token set, so later ops observe the serialized string, not the raw.
  // M348 update (old assertion expected only [null, ' b  a ']): Chrome DOMTokenList
  // remove('missing') still runs the update steps — it re-serializes the class attribute
  // from the ordered token set (' b  a ' -> 'b a') and queues an attributes record whose
  // oldValue is the raw ' b  a '; the following add('c') therefore observes oldValue 'b a'.
  // contains() stays a read-only no-op batch with no record.
  const t1 = await executePlanOnBackend({
    id: 'p2-readonly-batch-keeps-raw-class',
    steps: makeClassSteps([
      { op: 'setAttribute', name: 'class', value: ' b  a ' },
      { op: 'classList', method: 'contains', args: ['b'] },
      { op: 'classList', method: 'remove', args: ['missing'] },
      { op: 'microtaskCheckpoint' },
      { op: 'classList', method: 'add', args: ['c'] },
      { op: 'microtaskCheckpoint' },
    ]),
  }, createBridgeBackend('pure-js-bridge-core'));
  assert.deepEqual(classMoOldValues(t1), [null, ' b  a ', 'b a']);

  function directClassOldValues(setup) {
    const host = makeHostFacade({});
    const root = host.createElement('div');
    const child = host.createElement('span');
    root._children.push(child);
    child.parentNode = root;
    child.parentElement = root;
    const ctx = {
      rootHandle: root,
      moBatches: [],
      moRecordCount: 0,
      pathOf: (n) => (n === root ? '$root' : '$root/span0'),
    };
    const mo = createPureMutationObserver(ctx);
    mo.attachTo(root);
    setup(child, mo);
    mo.flush();
    mo.disconnect();
    return ctx.moBatches.flat()
      .filter((r) => r.type === 'attributes' && r.attributeName === 'class')
      .map((r) => (Object.prototype.hasOwnProperty.call(r, 'oldValue') ? r.oldValue : null));
  }

  // P2-2a: direct attrs.class write (initial present class with raw whitespace) ->
  // empty no-op batch -> _classes.add. The attrs write itself emits the leading null
  // record; the batch add must then read the RAW ' b  a ' from the synced cache
  // (previously the stale cache said present:false/value:'' and reported '').
  assert.deepEqual(directClassOldValues((el, mo) => {
    el.attrs.class = ' b  a ';
    mo.runClassBatch(el, () => {});
    mo.runClassBatch(el, () => el._classes.add('c'));
  }), [null, ' b  a ']);

  // P2-2b: cache primed to {present:true, value:'a'} by a batch add, then a direct
  // attrs.class='z' write (through the Proxy), then a batch add('b'): oldValue must
  // be 'z', not the stale cached 'a'. (Middle null is the attrs write's own record,
  // whose previous attrs.class was absent.)
  assert.deepEqual(directClassOldValues((el, mo) => {
    mo.runClassBatch(el, () => el._classes.add('a'));
    el.attrs.class = 'z';
    mo.runClassBatch(el, () => el._classes.add('b'));
  }), [null, null, 'z']);

  // P2-2d control: deleting attrs.class through the Proxy must restore present:false
  // (cache deleted -> re-derived as absent), so the next batch add reports null —
  // never the empty string of the deleted class="".
  const deletedSeq = directClassOldValues((el, mo) => {
    el.attrs.class = '';
    delete el.attrs.class;
    mo.runClassBatch(el, () => el._classes.add('c'));
  });
  assert.deepEqual(deletedSeq, [null, '', null]);
  assert.equal(deletedSeq[deletedSeq.length - 1], null);
});

test('cl-007 pure-js replay matches committed Chromium 140 trace on MO batches and oldValue', async () => {
  const report = readCommittedReport();
  const cr = report.caseResults.find((c) => c.caseId === 'cl-007');
  assert.ok(cr, 'cl-007 must exist in committed oracle report');
  const plan = { id: cr.caseId, steps: cr.plan };
  const trace = await executePlanOnBackend(plan, createBridgeBackend('pure-js-bridge-core'));
  assert.equal(trace.errors.length, 0);
  assert.deepEqual(classMoOldValues(trace), classMoOldValues(cr.traces.chrome));
  const cmp = compareTraces(cr.traces.chrome, trace, { compareMo: cr.compareMo !== false, maxDiffs: 50 });
  assert.equal(cmp.matched, true, `cl-007 must match Chromium 140 oracle, diffs: ${JSON.stringify(cmp.diffs)}`);
});

test('attr-013 pure-js replay matches committed Chromium 140 trace: pure-mo observes host _id writes/removals (M254)', async () => {
  const report = readCommittedReport();
  const cr = report.caseResults.find((c) => c.caseId === 'attr-013');
  assert.ok(cr, 'attr-013 must exist in committed oracle report');
  const trace = await executePlanOnBackend({ id: cr.caseId, steps: cr.plan }, createBridgeBackend('pure-js-bridge-core'));
  assert.equal(trace.errors.length, 0);
  assert.deepEqual(trace.moBatches, cr.traces.chrome.moBatches, 'attr-013 MO batches must match Chrome');
  const cmp = compareTraces(cr.traces.chrome, trace, { compareMo: cr.compareMo !== false, maxDiffs: 50 });
  assert.equal(cmp.matched, true, `attr-013 must match Chromium 140 oracle, diffs: ${JSON.stringify(cmp.diffs)}`);
});

test('serializer class format matches Chrome oracle: canonicalize collapses HTML whitespace but never dedups tokens; empty class omitted in HTML/attributes but kept as MO oldValue', () => {
  assert.equal(canonicalizeOuterHtml('<div class=" b  a b "></div>'), '<div class="b a b"></div>');
  assert.equal(canonicalizeOuterHtml('<div title="x" class="first   second  first"></div>'), '<div class="first second first" title="x"></div>');

  assert.equal(
    serializeNodeOuter({ nodeType: 1, tagName: 'DIV', _classes: new Set(['b', 'a']), attrs: {}, _children: [] }),
    '<div class="b a"></div>',
  );

  assert.equal(canonicalizeOuterHtml('<div class=""></div>'), '<div></div>');
  assert.equal(canonicalizeOuterHtml('<div class="   "></div>'), '<div></div>');
  assert.equal(
    serializeNodeOuter({ nodeType: 1, tagName: 'DIV', attrs: { class: '' }, _classes: new Set(), _children: [] }),
    '<div></div>',
  );
  assert.deepEqual(
    attributesSnapshot({ nodeType: 1, tagName: 'DIV', attrs: { class: '', 'data-on': '' }, _classes: new Set(), _children: [] }),
    { 'data-on': '' },
  );

  const report = readCommittedReport();
  const attr010 = report.caseResults.find((c) => c.caseId === 'attr-010');
  const sHidden = attr010.traces.chrome.steps.find((s) => s.snapshot && s.snapshot.attributes.hidden === '');
  assert.ok(sHidden, 'attr-010 Chrome oracle must retain empty-string hidden="" in snapshot.attributes');
  assert.ok(sHidden.snapshot.outerHTML.includes('hidden=""'), 'attr-010 Chrome oracle outerHTML retains hidden=""');
  for (const c of report.caseResults) {
    const t = c.traces.chrome;
    assert.ok(!t.finalDom.outerHTML.includes('class=""'), `${c.caseId} Chrome finalDom must not contain class=""`);
    assert.notEqual(t.finalDom.attributes.class, '', `${c.caseId} Chrome finalDom.attributes.class must not be ''`);
  }
});

test('cl-004 and cl-014 match Chromium 140: raw class attribute preserved in _classAttr while _classes stays the dedup token Set (was D-CL-01 mismatch)', async () => {
  const report = readCommittedReport();
  for (const id of ['cl-004', 'cl-014']) {
    const cr = report.caseResults.find((c) => c.caseId === id);
    const trace = await executePlanOnBackend({ id: cr.caseId, steps: cr.plan }, createBridgeBackend('pure-js-bridge-core'));
    const cmp = compareTraces(cr.traces.chrome, trace, { compareMo: cr.compareMo !== false, maxDiffs: 50 });
    // M348 update (old assertion expected matched=false under D-CL-01): the pure-JS host now
    // keeps the authored class attribute string in `_classAttr` (Chrome getAttribute/className
    // raw string) and serializes the collapsed-but-not-deduped class attribute, so the replay
    // matches the stored Chromium 140 trace outright with zero diffs.
    assert.equal(cmp.matched, true, `${id} must match the Chromium 140 oracle, diffs: ${JSON.stringify(cmp.diffs)}`);
    assert.deepEqual(cmp.diffs, []);
    assert.deepEqual(trace.moBatches, cr.traces.chrome.moBatches, `${id} MO batches must match Chrome`);
    assert.equal(trace.moRecordCount, cr.traces.chrome.moRecordCount);
  }

  // D-CL-01 convention (M106 R2 test: `_classes` storage convention unchanged):
  // class tokens live in a dedup ordered Set; attrs.class stays absent; the raw authored
  // class attribute string lives in the host `_classAttr` field (Chrome getAttribute('class')).
  const host = makeHostFacade({});
  const node = host.createElement('div');
  const r = setAttributeGuarded(node, 'class', ' b  a b ');
  assert.equal(r.changed, true);
  assert.deepEqual(Array.from(node._classes), ['b', 'a']);
  assert.equal('class' in node.attrs, false);
  assert.equal(node._classAttr, ' b  a b ', 'raw authored class string preserved verbatim');
  assert.equal(setAttributeGuarded(node, 'class', 'b a').changed, false, 'same token order is the documented same-value write');
  assert.equal(node._classAttr, 'b a', 'same-value write still updates the raw host class attribute string');
  assert.deepEqual(Array.from(node._classes), ['b', 'a'], 'token Set unchanged by raw-only rewrite');
});

test('full offline 146-case replay against committed Chrome oracle: 146/146 match on the M365 regenerated report, 0 regressions, no residuals', async () => {
  const report = readCommittedReport();
  assert.equal(report.caseResults.length, 146);

  // Expected pass set is read from the committed report JSON (never hardcoded):
  // the replay below must reproduce exactly the pure-js matched set recorded there.
  const committedPassIds = report.caseResults.filter((c) => c['pure-js-bridge-core'].matched).map((c) => c.caseId);
  assert.equal(committedPassIds.length, report.stats.arms['pure-js-bridge-core'].pass);

  const passIds = new Set();
  const failIds = [];
  const mismatchList = [];
  for (const cr of report.caseResults) {
    const trace = await executePlanOnBackend(
      { id: cr.caseId, steps: cr.plan },
      createBridgeBackend('pure-js-bridge-core'),
    );
    assert.equal(trace.errors.length, 0, `${cr.caseId} pure-js executor must have 0 errors`);
    const cmp = compareTraces(cr.traces.chrome, trace, {
      caseId: cr.caseId,
      category: cr.category,
      armMode: 'pure-js-bridge-core',
      compareMo: cr.compareMo !== false,
      maxDiffs: 12,
    });
    if (cmp.matched) passIds.add(cr.caseId);
    else {
      failIds.push(cr.caseId);
      mismatchList.push({
        caseId: cr.caseId, category: cr.category, title: cr.title, armMode: 'pure-js-bridge-core',
        compareMo: cr.compareMo !== false, diffs: cmp.diffs, reproPlan: cr.plan,
        chromeTraceExcerpt: { events: cr.traces.chrome.events, finalDom: cr.traces.chrome.finalDom, moBatches: cr.traces.chrome.moBatches },
        bridgeTraceExcerpt: { events: trace.events, finalDom: trace.finalDom, moBatches: trace.moBatches },
      });
    }
  }

  // M348 update (old assertion expected 135/146 with 11 documented residuals): the bridge
  // value-guards now write same-value attribute updates to host storage (Chrome queues
  // MutationObserver attribute records even for identical values), classList runs the DOM
  // update steps (including same-token add/replace), the pure-JS host preserves the raw
  // class attribute string, and MemoryUINode.textContent replaces the Text node like Chrome.
  // M365 update: the committed JSON has now been regenerated by a fresh remote Chromium 140
  // run (ssh audit-tencent inside audit-with-browser-lock) on this M348 code, so the stored
  // oracle report itself records pure-js-bridge-core 146/146 (bridge-over-dom-adapter stays
  // 139/146 with 7 residuals disclosed in section 6 of the report). The offline replay must
  // match the committed 146-case PASS set against the fresh Chromium traces with no residuals.
  for (const id of committedPassIds) {
    assert.ok(passIds.has(id), `committed PASS case ${id} regressed to FAIL in offline replay`);
  }
  assert.equal(passIds.size, 146, `M348 offline replay must match 146/146; replay fails: ${failIds.join(', ')}`);
  assert.deepEqual(failIds, [], 'no pure-js-bridge-core replay mismatch may remain');
  assert.equal(passIds.has('attr-013'), true, 'attr-013 must match after the pure-mo _id observation fix');
  assert.equal(passIds.has('cl-007'), true, 'cl-007 must match the Chromium 140 oracle after the pure-mo oldValue fix');

  const findings = buildRootCauseFindings(mismatchList, { caseResults: report.caseResults });
  assert.deepEqual(findings, [], 'no findings may be emitted when every case matches the Chrome oracle');
});

test('compareTraces honesty: non-JSON trace values never silently match different values (M177 adversarial)', () => {
  const mk = (v) => ({ caseId: 'adv', events: [], steps: [{ index: 0, op: 'x', v }], moBatches: [], finalDom: { outerHTML: '<div></div>' } });
  // Different Date instants must mismatch (previously both collapsed to {} -> false PASS).
  assert.equal(compareTraces(mk(new Date(0)), mk(new Date(1000))).matched, false, 'different Date values must mismatch');
  assert.equal(compareTraces(mk(new Date(0)), mk(new Date(0))).matched, true, 'same Date values must match');
  assert.equal(compareTraces(mk(new Date(0)), mk({})).matched, false, 'Date vs empty object must mismatch');
  // A symbol/function value must never equal its String() rendering string.
  assert.equal(compareTraces(mk(Symbol('A')), mk('Symbol(A)')).matched, false, 'symbol vs its string form must mismatch');
  assert.equal(compareTraces(mk(Symbol('A')), mk(Symbol('A'))).matched, true, 'two symbols normalize to the same valueless non-JSON marker (no string semantics leak)');
  assert.equal(compareTraces(mk(() => 1), mk('() => 1')).matched, false, 'function vs its source string must mismatch');
  // A bigint must never equal the same-digit string/number it would coerce to.
  assert.equal(compareTraces(mk(1n), mk('1')).matched, false, 'bigint 1n vs "1" must mismatch');
  assert.equal(compareTraces(mk(1n), mk(2n)).matched, false, 'different bigints must mismatch');
  // An object with a custom toJSON must not hide its real fields: {a:1,toJSON:()=>"x"} vs {a:2,toJSON:()=>"x"}.
  assert.equal(compareTraces(mk({ a: 1, toJSON: () => 'x' }), mk({ a: 2, toJSON: () => 'x' })).matched, false, 'objects differing only in own fields (same toJSON) must mismatch');
});

test('compareTraces honesty: Map/Set/class-instance values are extracted structurally, never folded by String() (M177 P2-1 regression)', () => {
  const mk = (v) => ({ caseId: 'adv', events: [], steps: [{ index: 0, op: 'x', v }], moBatches: [], finalDom: { outerHTML: '<div></div>' } });
  // Map/Set String() is constant ('[object Map]'/'[object Set]'): entry differences must mismatch.
  assert.equal(compareTraces(mk(new Map([['a', 1]])), mk(new Map([['a', 2]]))).matched, false, 'Map values differing must mismatch');
  assert.equal(compareTraces(mk(new Map([['a', 1]])), mk(new Map([['a', 1]]))).matched, true, 'identical Maps must match');
  assert.equal(compareTraces(mk(new Map([['a', 1], ['b', 2]])), mk(new Map([['b', 2], ['a', 1]]))).matched, true, 'Map entry insertion order must not matter (set semantics)');
  assert.equal(compareTraces(mk(new Set([1])), mk(new Set([2]))).matched, false, 'Set members differing must mismatch');
  assert.equal(compareTraces(mk(new Set([1, 2])), mk(new Set([2, 1]))).matched, true, 'Set insertion order must not matter');
  assert.equal(compareTraces(mk({ m: new Map([['k', 1]]) }), mk({ m: new Map([['k', 2]]) })).matched, false, 'nested Map difference must mismatch');
  // Cross-realm collections (different intrinsics) must still be recognized structurally.
  const foreign = vm.createContext({});
  const foreignMap = vm.runInContext('new Map([["a", 2]])', foreign);
  assert.equal(compareTraces(mk(new Map([['a', 1]])), mk(foreignMap)).matched, false, 'cross-realm Map with different entries must mismatch');
  const foreignSame = vm.runInContext('new Map([["a", 1]])', foreign);
  assert.equal(compareTraces(mk(new Map([['a', 1]])), mk(foreignSame)).matched, true, 'cross-realm Map with identical entries must match');
  // A hand-forged plain object mimicking the exotic marker shape must never equal a real Map.
  assert.equal(compareTraces(mk(new Map([['a', 1]])), mk({ $nonJson: 'object', ctor: 'Map', entries: [['a', 1]] })).matched, false, 'forged $nonJson marker must not equal a real Map');
  assert.equal(compareTraces(mk({ $nonJson: 'x' }), mk({ $nonJson: 'x' })).matched, true, 'identical forged-shape plain objects still match each other');
  // Class instances: own fields are compared even when toString() is identical/leaky.
  class Box { constructor(x) { this.x = x; } toString() { return 'Box'; } }
  assert.equal(compareTraces(mk(new Box(1)), mk(new Box(2))).matched, false, 'class instances with same toString but different fields must mismatch');
  assert.equal(compareTraces(mk(new Box(1)), mk(new Box(1))).matched, true, 'class instances with identical fields must match');
  // Private-field-only instances cannot be enumerated from JS: distinct instances must
  // never match (identity fallback), the same reference must match.
  class Priv { #x; constructor(x) { this.#x = x; } toString() { return 'Priv'; } get x() { return this.#x; } }
  const p1 = new Priv(1);
  assert.equal(compareTraces(mk(new Priv(1)), mk(new Priv(2))).matched, false, 'distinct private-field instances must never match');
  assert.equal(compareTraces(mk(p1), mk(p1)).matched, true, 'same private-field instance reference must match');
  // Unenumerable containers (Promise/WeakMap) keep identity semantics.
  const prom = Promise.resolve(1);
  assert.equal(compareTraces(mk(prom), mk(prom)).matched, true, 'same Promise reference must match');
  assert.equal(compareTraces(mk(Promise.resolve(1)), mk(Promise.resolve(1))).matched, false, 'distinct Promises must never match on structure');
  const wm = new WeakMap();
  assert.equal(compareTraces(mk(wm), mk(wm)).matched, true, 'same WeakMap reference must match');
  assert.equal(compareTraces(mk(new WeakMap()), mk(new WeakMap())).matched, false, 'distinct WeakMaps must never match');
  // Adjacent same-class folds: symbol-keyed fields, RegExp lastIndex, function identity.
  const sym = Symbol('k');
  assert.equal(compareTraces(mk({ [sym]: 1 }), mk({ [sym]: 2 })).matched, false, 'symbol-keyed field difference must mismatch');
  assert.equal(compareTraces(mk({ [sym]: 1 }), mk({ [sym]: 1 })).matched, true, 'identical symbol-keyed fields must match');
  const r1 = /a/g; r1.lastIndex = 1;
  const r2 = /a/g; r2.lastIndex = 2;
  assert.equal(compareTraces(mk(r1), mk(r2)).matched, false, 'RegExp lastIndex difference must mismatch');
  const fn = () => 1;
  assert.equal(compareTraces(mk(fn), mk(fn)).matched, true, 'same function reference must match');
  assert.equal(compareTraces(mk(() => 1), mk(() => 1)).matched, false, 'distinct same-source functions must never match on source text');
});

test('compareTraces honesty: extra own properties on exotic/array values never fold away (M177 P2-1\' residual)', () => {
  const mk = (v) => ({ caseId: 'adv', events: [], steps: [{ index: 0, op: 'x', v }], moBatches: [], finalDom: { outerHTML: '<div></div>' } });
  // Extra own properties (beyond the structural payload) must participate in comparison:
  // Map/Set entries, Date ms, RegExp source/lastIndex, bytes were compared, but attached
  // own fields were silently dropped, so values differing only there falsely matched.
  const mapA = new Map([['a', 1]]); mapA.extra = 1;
  const mapB = new Map([['a', 1]]); mapB.extra = 2;
  assert.equal(compareTraces(mk(mapA), mk(mapB)).matched, false, 'Maps differing only in an attached own property must mismatch');
  const mapC = new Map([['a', 1]]); mapC.extra = 1;
  assert.equal(compareTraces(mk(mapA), mk(mapC)).matched, true, 'Maps with identical entries and attached properties must match');
  const setA = new Set([1]); setA.extra = 1;
  const setB = new Set([1]); setB.extra = 2;
  assert.equal(compareTraces(mk(setA), mk(setB)).matched, false, 'Sets differing only in an attached own property must mismatch');
  const dateA = new Date(0); dateA.extra = 1;
  const dateB = new Date(0); dateB.extra = 2;
  assert.equal(compareTraces(mk(dateA), mk(dateB)).matched, false, 'Dates differing only in an attached own property must mismatch');
  const reA = /a/g; reA.extra = 1;
  const reB = /a/g; reB.extra = 2;
  assert.equal(compareTraces(mk(reA), mk(reB)).matched, false, 'RegExps differing only in an attached own property must mismatch');
  const taA = new Uint8Array([1, 2]); taA.extra = 1;
  const taB = new Uint8Array([1, 2]); taB.extra = 2;
  assert.equal(compareTraces(mk(taA), mk(taB)).matched, false, 'TypedArrays differing only in an attached own property must mismatch');
  const abA = new ArrayBuffer(2); new Uint8Array(abA).set([1, 2]); abA.extra = 1;
  const abB = new ArrayBuffer(2); new Uint8Array(abB).set([1, 2]); abB.extra = 2;
  assert.equal(compareTraces(mk(abA), mk(abB)).matched, false, 'ArrayBuffers differing only in an attached own property must mismatch');
  const arrA = [1, 2]; arrA.extra = 1;
  const arrB = [1, 2]; arrB.extra = 2;
  assert.equal(compareTraces(mk(arrA), mk(arrB)).matched, false, 'arrays differing only in an attached own property must mismatch');
  const arrC = [1, 2]; arrC.extra = 1;
  assert.equal(compareTraces(mk(arrA), mk(arrC)).matched, true, 'arrays with identical elements and attached properties must match');
  assert.equal(compareTraces(mk([1, 2]), mk([1, 2])).matched, true, 'plain arrays without attached properties still match structurally');
});

test('compareTraces honesty: non-enumerable own fields participate, throwing-getter fallback keeps identity (M177 P2-1\' residual)', () => {
  const mk = (v) => ({ caseId: 'adv', events: [], steps: [{ index: 0, op: 'x', v }], moBatches: [], finalDom: { outerHTML: '<div></div>' } });
  // Object.keys() only sees enumerable fields: a class instance whose enumerable fields are
  // identical but whose non-enumerable own field differs must not silently match.
  class NE {
    constructor(x) {
      this.tag = 'same';
      Object.defineProperty(this, 'x', { value: x, enumerable: false });
    }
  }
  assert.equal(compareTraces(mk(new NE(1)), mk(new NE(2))).matched, false, 'non-enumerable own field difference must mismatch');
  assert.equal(compareTraces(mk(new NE(1)), mk(new NE(1))).matched, true, 'identical non-enumerable own fields must match');
  // The exotic-marker catch fallback carries an identity token: two distinct instances whose
  // own getter throws (and whose toString is constant) must never match; the same reference must.
  class OwnThrow {
    constructor(x) {
      this._x = x;
      Object.defineProperty(this, 'boom', { enumerable: true, get() { throw new Error('nope'); } });
    }
    toString() { return 'OwnThrow'; }
  }
  const t1 = new OwnThrow(1);
  assert.equal(compareTraces(mk(t1), mk(new OwnThrow(2))).matched, false, 'distinct throwing-getter instances must never match via the catch fallback');
  assert.equal(compareTraces(mk(t1), mk(t1)).matched, true, 'same throwing-getter instance reference must match');
});

test('compareTraces honesty: missing/empty trace on either arm never matches (both-empty is honest mismatch, M177 adversarial)', () => {
  const real = { caseId: 'real', events: [{ label: 'a', type: 'click', targetPath: '$root', currentTargetPath: '$root', eventPhase: 2, defaultPrevented: false, cancelable: true }], steps: [], moBatches: [], finalDom: { outerHTML: '<div></div>' } };
  assert.equal(compareTraces(real, real).matched, true, 'same real trace must match');
  assert.equal(compareTraces(real, null).matched, false, 'null bridge trace must never match a real Chrome trace');
  assert.equal(compareTraces(null, real).matched, false, 'null Chrome trace must never match a real bridge trace');
  assert.equal(compareTraces(null, null).matched, false, 'both arms missing is an honest mismatch, never a pass');
  assert.equal(compareTraces(undefined, undefined).matched, false, 'both arms undefined is an honest mismatch, never a pass');
  assert.equal(compareTraces({}, {}).matched, false, 'both arms empty objects carry no trace evidence and must not match');
  assert.equal(compareTraces({}, real).matched, false, 'empty-object trace must never match a real trace');
});
