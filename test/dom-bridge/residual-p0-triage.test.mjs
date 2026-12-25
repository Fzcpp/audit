import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  setAttributeGuarded,
  removeAttributeGuarded,
  applyAttributeDiff,
  createDataset,
  createGuardedClassList,
} from '../../src/dom-bridge/value-guards.mjs';
import {
  makeInnerHTMLInterceptor,
  describeInnerHTMLInput,
} from '../../src/dom-bridge/innerhtml-bridge.mjs';
import { executePlanOnBackend } from '../../tools/dom-p0-verify/plan-executor.mjs';
import { createBridgeBackend } from '../../tools/dom-p0-verify/bridge-backends.mjs';
import { compareTraces } from '../../tools/dom-p0-verify/normalizer.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');
const RESULTS_JSON_PATH = path.join(AUDIT_ROOT, 'reports', 'dom-p0', 'dom-p0-results.json');

function makeNode(tag = 'div') {
  return {
    tagName: tag.toUpperCase(),
    nodeType: 1,
    attrs: {},
    _id: '',
    _classes: new Set(),
    _children: [],
    style: { _values: Object.create(null) },
    parentElement: null,
    parentNode: null,
  };
}

function trackingCtx() {
  const dirty = [];
  const mutations = [];
  let imgLoads = 0;
  return {
    dirty,
    mutations,
    get imgLoads() { return imgLoads; },
    markDirty(node, kind, detail) { dirty.push({ node, kind, detail }); },
    recordMutation(node, m) { mutations.push(m); },
    startImgLoad() { imgLoads += 1; },
  };
}

function readCommittedReport() {
  return JSON.parse(fs.readFileSync(RESULTS_JSON_PATH, 'utf8').replace(/\r\n?/g, '\n'));
}

async function replayCommitted(cr) {
  const trace = await executePlanOnBackend({ id: cr.caseId, steps: cr.plan }, createBridgeBackend('pure-js-bridge-core'));
  assert.equal(trace.errors.length, 0, `${cr.caseId} executor errors`);
  const cmp = compareTraces(cr.traces.chrome, trace, {
    caseId: cr.caseId,
    category: cr.category,
    armMode: 'pure-js-bridge-core',
    compareMo: cr.compareMo !== false,
    maxDiffs: 50,
  });
  return { trace, cmp };
}

const SAME_VALUE_MO_RESIDUALS = ['ds-014', 'cl-005', 'cl-013', 'attr-002', 'attr-015', 'attr-016', 'geo-008'];
const ID_MO_RESIDUAL = 'attr-013';
const CLASS_MODEL_RESIDUALS = ['cl-004', 'cl-014'];
const TEXT_IDENTITY_RESIDUALS = ['html-010', 'html-015'];

// ===========================================================================
// M348 update of the M212 triage verdict: the former 12 pure-js residuals are
// all closed — pure-js replay now matches Chromium 140 on 146/146 cases.
//  - 7 same-value MO cases: value-guards now performs the host attribute
//    storage write for same-value setAttribute/dataset/classList update steps
//    while keeping the short-circuit return contract (changed:false /
//    dirty:'none' / no dirty or reload hooks); pure-mo/driver deliver the
//    Chrome attributes records (oldValue = previous raw string).
//  - attr-013: fixed by M254 pure-mo `wrapId` (kept).
//  - cl-004/cl-014: pure-JS host keeps the raw class attribute string in
//    `_classAttr` (Chrome getAttribute/className raw string) while `_classes`
//    remains the dedup ordered token Set and `attrs.class` stays absent.
//  - html-010/html-015: MemoryUINode.textContent replaces the Text node on
//    every assignment like Chrome (innerhtml-bridge textOnly same-value noop
//    keeps its own documented Text-identity behavior).
// The tests below pin the new matched traces and the bridge contracts.
// ===========================================================================

test('M348 update (was M212 triage): 7 same-value MO cases now match Chromium 140 outright (host storage write + MO records)', async () => {
  const report = readCommittedReport();
  for (const id of SAME_VALUE_MO_RESIDUALS) {
    const cr = report.caseResults.find((c) => c.caseId === id);
    assert.ok(cr, `${id} must exist in committed oracle report`);
    const { trace, cmp } = await replayCommitted(cr);
    // M348 update (old assertion expected matched=false with MO-only diffs): same-value
    // setAttribute/dataset/classList writes now reach host storage so the observers emit
    // the attributes records Chrome emits.
    assert.equal(cmp.matched, true, `${id} must match the Chromium 140 oracle, diffs: ${JSON.stringify(cmp.diffs)}`);
    assert.deepEqual(cmp.diffs, []);
    assert.deepEqual(trace.events, cr.traces.chrome.events, `${id} event traces must stay identical to Chrome`);
    assert.equal(trace.finalDom.outerHTML, cr.traces.chrome.finalDom.outerHTML, `${id} final DOM must stay identical to Chrome`);
    assert.deepEqual(trace.moBatches, cr.traces.chrome.moBatches, `${id} MO batches must match Chrome`);
  }
});

test('M254 triage update: attr-013 matches Chromium 140 outright — pure-mo wrapId observes host `_id` writes (tools gap fixed; _id-only host storage)', async () => {
  const report = readCommittedReport();
  const cr = report.caseResults.find((c) => c.caseId === ID_MO_RESIDUAL);
  assert.ok(cr);
  const { trace, cmp } = await replayCommitted(cr);
  assert.equal(cmp.matched, true, `attr-013 must match the Chromium 140 oracle after the wrapId fix, diffs: ${JSON.stringify(cmp.diffs)}`);
  assert.deepEqual(cmp.diffs, []);
  assert.deepEqual(trace.events, cr.traces.chrome.events);
  assert.equal(trace.finalDom.outerHTML, cr.traces.chrome.finalDom.outerHTML);
  assert.deepEqual(trace.moBatches, cr.traces.chrome.moBatches, 'attr-013 MO batches must match Chrome (incl. id records via wrapId)');
  assert.equal(trace.moBatches.some((b) => b.some((r) => r.attributeName === 'id')), true,
    'pure-js MO observes host `_id` writes through the wrapId accessor (tools/dom-p0-verify)');

  // Bridge-side contract (docs/05 §5.2.2): id lives in `_id`, never in attrs.
  const node = makeNode('div');
  assert.equal(setAttributeGuarded(node, 'id', 'panel-main').changed, true);
  assert.equal(node._id, 'panel-main');
  assert.equal('id' in node.attrs, false);
  assert.equal(removeAttributeGuarded(node, 'id').changed, true);
  assert.equal(node._id, '');
  assert.equal('id' in node.attrs, false);
});

test('M348 update: cl-004/cl-014 match Chromium 140 — raw class attribute in _classAttr, _classes stays dedup token Set, MO matches Chrome', async () => {
  const report = readCommittedReport();
  for (const id of CLASS_MODEL_RESIDUALS) {
    const cr = report.caseResults.find((c) => c.caseId === id);
    assert.ok(cr);
    const { trace, cmp } = await replayCommitted(cr);
    // M348 update (old assertion expected matched=false under the D-CL-01 class-string
    // model): the pure-JS host now preserves the raw class attribute string, so these
    // cases match the stored Chromium 140 trace with zero diffs.
    assert.equal(cmp.matched, true, `${id} must match the Chromium 140 oracle, diffs: ${JSON.stringify(cmp.diffs)}`);
    assert.deepEqual(cmp.diffs, []);
    assert.deepEqual(trace.moBatches, cr.traces.chrome.moBatches, `${id} MO batches must match Chrome`);
    assert.equal(trace.moRecordCount, cr.traces.chrome.moRecordCount);
  }

  // D-CL-01 convention (M106 R2 test: `_classes` storage convention unchanged):
  // class tokens live in a dedup ordered Set; attrs.class stays absent; raw authored class
  // attribute string lives in the host `_classAttr` field (Chrome getAttribute('class')).
  const node = makeNode('div');
  node._classAttr = undefined;
  const r = setAttributeGuarded(node, 'class', ' b  a b ');
  assert.equal(r.changed, true);
  assert.deepEqual(Array.from(node._classes), ['b', 'a']);
  assert.equal('class' in node.attrs, false);
  assert.equal(node._classAttr, ' b  a b ', 'raw authored class string preserved verbatim');
  assert.equal(setAttributeGuarded(node, 'class', 'b a').changed, false, 'same token order is the documented same-value write');
  assert.equal(node._classAttr, 'b a', 'same-value write still updates the raw host class attribute string');
  assert.deepEqual(Array.from(node._classes), ['b', 'a'], 'token Set unchanged by raw-only rewrite');
});

test('M348 update: html-010/html-015 match Chromium 140 — host textContent replaces the Text node like Chrome; innerhtml-bridge textOnly noop keeps its documented identity behavior', async () => {
  const report = readCommittedReport();
  for (const id of TEXT_IDENTITY_RESIDUALS) {
    const cr = report.caseResults.find((c) => c.caseId === id);
    assert.ok(cr);
    const { trace, cmp } = await replayCommitted(cr);
    // M348 update (old assertion expected matched=false with steps[N].value false vs true):
    // MemoryUINode.textContent now always replaces children with a fresh Text node (HTML
    // spec / Chrome), so the identity checks return false exactly like Chromium 140.
    assert.equal(cmp.matched, true, `${id} must match the Chromium 140 oracle, diffs: ${JSON.stringify(cmp.diffs)}`);
    assert.deepEqual(cmp.diffs, []);
    assert.deepEqual(trace.events, cr.traces.chrome.events);
    assert.equal(trace.finalDom.outerHTML, cr.traces.chrome.finalDom.outerHTML);
  }
  const cr10 = report.caseResults.find((c) => c.caseId === 'html-010');
  const cr15 = report.caseResults.find((c) => c.caseId === 'html-015');
  assert.deepEqual(
    [cr10.traces.chrome.steps[7].value, cr10.traces.chrome.steps[9].value, cr15.traces.chrome.steps[3].value],
    [false, false, false],
    'Chrome oracle replaces the Text node on same-value textContent write (false)',
  );

  const host = { tagName: 'DIV', nodeType: 1, _children: [], attrs: {}, _classes: new Set(), _text: '' };
  let created = 0;
  const bridge = makeInnerHTMLInterceptor({
    reconcileFn: () => ({ ops: [] }),
    adapter: {
      createTextNode: (t) => {
        created += 1;
        return { nodeType: 3, tagName: '#TEXT', _text: String(t), textContent: String(t), attrs: {}, _classes: new Set(), _children: [] };
      },
    },
  });
  bridge(host, 'same text');
  assert.equal(created, 1);
  const firstText = host._children[0];
  const again = bridge(host, 'same text');
  assert.equal(again.noop, true);
  assert.equal(host._children[0], firstText, 'textOnly same-value noop retains Text identity');
});

test('M212 triage: same-value short-circuits emit no dirty/mutation hooks and never reload images (docs/05 §6.3.2/§8.3)', () => {
  const ctx = trackingCtx();

  const titleNode = makeNode('div');
  setAttributeGuarded(titleNode, 'title', 'same', ctx);
  const dirtyBefore = ctx.dirty.length;
  const moBefore = ctx.mutations.length;
  const same = setAttributeGuarded(titleNode, 'title', 'same', ctx);
  assert.equal(same.changed, false);
  assert.equal(same.dirty, 'none');
  assert.equal(same.reason, 'same-value');
  assert.equal(ctx.dirty.length, dirtyBefore);
  assert.equal(ctx.mutations.length, moBefore);

  const dsNode = makeNode('div');
  const ds = createDataset(dsNode, ctx);
  ds.counter = 1;
  const dsDirty = ctx.dirty.length;
  const dsMo = ctx.mutations.length;
  ds.counter = 1;
  assert.equal(dsNode.attrs['data-counter'], '1');
  assert.equal(ctx.dirty.length, dsDirty, 'dataset same-value write stays short-circuited');
  assert.equal(ctx.mutations.length, dsMo);

  const diffNode = makeNode('div');
  setAttributeGuarded(diffNode, 'data-a', '1', ctx);
  setAttributeGuarded(diffNode, 'data-b', '2', ctx);
  const diffDirty = ctx.dirty.length;
  const diffMo = ctx.mutations.length;
  const diffRes = applyAttributeDiff(diffNode, { 'data-a': '1', 'data-b': '3', 'data-c': '4' }, ctx);
  assert.equal(diffRes[0].changed, false, 'unchanged data-a is skipped by applyAttributeDiff');
  assert.equal(diffRes[1].changed, true);
  assert.equal(diffRes[2].changed, true);
  assert.equal(ctx.mutations.length - diffMo, 2, 'only changed target attrs emit mutation records');

  const clNode = makeNode('div');
  const cl = createGuardedClassList(clNode, ctx);
  cl.add('x', 'y');
  const clDirty = ctx.dirty.length;
  const clMo = ctx.mutations.length;
  cl.add('x');
  assert.equal(ctx.dirty.length, clDirty, 'classList.add existing token stays short-circuited');
  assert.equal(ctx.mutations.length, clMo);
  assert.equal(cl.replace('x', 'x'), true);
  assert.equal(ctx.dirty.length, clDirty);
  assert.equal(ctx.mutations.length, clMo);

  const styleNode = makeNode('div');
  const styleRaw = 'position:absolute;left:33px;top:44px;width:64px;height:28px';
  setAttributeGuarded(styleNode, 'style', styleRaw, ctx);
  const styleDirty = ctx.dirty.length;
  const styleMo = ctx.mutations.length;
  const styleRes = setAttributeGuarded(styleNode, 'style', styleRaw, ctx);
  assert.equal(styleRes.changed, false);
  assert.equal(ctx.dirty.length, styleDirty);
  assert.equal(ctx.mutations.length, styleMo);

  const imgNode = makeNode('img');
  const imgCtx = trackingCtx();
  setAttributeGuarded(imgNode, 'src', 'assets/icon.png', imgCtx);
  const imgDirty = imgCtx.dirty.length;
  const imgMo = imgCtx.mutations.length;
  const imgLoads = imgCtx.imgLoads;
  const srcRes = setAttributeGuarded(imgNode, 'src', 'assets/icon.png', imgCtx);
  assert.equal(srcRes.changed, false);
  assert.equal(srcRes.reloaded, false);
  assert.equal(imgCtx.dirty.length, imgDirty);
  assert.equal(imgCtx.mutations.length, imgMo);
  assert.equal(imgCtx.imgLoads, imgLoads, 'same-value setAttribute(src) does not retrigger image load');
});

// ===========================================================================
// M212 red-green: WebIDL DOMString conversion must throw TypeError for Symbol
// values/arguments (M189 established this for setAttributeGuarded / setSrcGuarded;
// these entry points still coerced Symbol via String()).
// ===========================================================================

test('M212 red-green: dataset set/defineProperty reject Symbol values (TypeError) before writing, object conversions run once', () => {
  const node = makeNode('div');
  const ds = createDataset(node);

  assert.throws(() => { ds.sym = Symbol('v'); }, TypeError);
  assert.deepEqual(Object.keys(node.attrs), [], 'rejected Symbol value must not write data-sym');
  assert.equal('sym' in ds, false);

  assert.throws(() => {
    Object.defineProperty(ds, 'symProp', { value: Symbol('v'), configurable: true, enumerable: true, writable: true });
  }, TypeError);
  assert.deepEqual(Object.keys(node.attrs), [], 'rejected defineProperty Symbol value must not write data-sym-prop');

  // Conversion precedes name validation (WebIDL converts arguments before the body throws SyntaxError).
  assert.throws(() => { ds['bad-key'] = Symbol('v'); }, TypeError);

  let calls = 0;
  ds.converted = { toString() { calls += 1; return 'ok'; } };
  assert.equal(calls, 1, 'dataset value is converted exactly once');
  assert.equal(node.attrs['data-converted'], 'ok');

  assert.throws(() => { ds.boom = { toString() { throw new Error('ts-boom'); } }; }, /ts-boom/);
  assert.equal('data-boom' in node.attrs, false);

  // Existing stringification semantics are preserved for non-Symbol values.
  ds.nullVal = null;
  ds.undefVal = undefined;
  ds.zeroVal = 0;
  assert.equal(node.attrs['data-null-val'], 'null');
  assert.equal(node.attrs['data-undef-val'], 'undefined');
  assert.equal(node.attrs['data-zero-val'], '0');
});

test('M212 red-green: classList token methods reject Symbol tokens and convert each object token once atomically', () => {
  const node = makeNode('div');
  const cl = createGuardedClassList(node);
  cl.add('keep');

  assert.throws(() => cl.add(Symbol('t')), TypeError);
  assert.throws(() => cl.remove(Symbol('t')), TypeError);
  assert.throws(() => cl.toggle(Symbol('t')), TypeError);
  assert.throws(() => cl.replace(Symbol('t'), 'x'), TypeError);
  assert.throws(() => cl.replace('keep', Symbol('t')), TypeError);
  assert.throws(() => cl.contains(Symbol('t')), TypeError);
  assert.throws(() => { cl.value = Symbol('t'); }, TypeError);
  assert.deepEqual(Array.from(node._classes), ['keep'], 'Symbol token rejections leave classes unchanged');

  // WebIDL converts every argument before the body validates tokens: Symbol (arg 2)
  // throws TypeError before InvalidCharacterError can be raised for arg 1.
  assert.throws(() => cl.add('a b', Symbol('t')), TypeError);
  assert.throws(() => cl.replace('a b', Symbol('t')), TypeError);
  assert.deepEqual(Array.from(node._classes), ['keep'], 'rejected argument lists are atomic');

  let adds = 0;
  cl.add({ toString() { adds += 1; return 'one'; } });
  assert.equal(adds, 1, 'object token is converted exactly once in add');
  assert.deepEqual(Array.from(node._classes), ['keep', 'one']);
  let removes = 0;
  cl.remove({ toString() { removes += 1; return 'one'; } });
  assert.equal(removes, 1, 'object token is converted exactly once in remove');
  assert.deepEqual(Array.from(node._classes), ['keep']);
  let toggles = 0;
  assert.equal(cl.toggle({ toString() { toggles += 1; return 'two'; } }), true);
  assert.equal(toggles, 1, 'object token is converted exactly once in toggle');
  let replaces = 0;
  assert.equal(cl.replace('two', { toString() { replaces += 1; return 'three'; } }), true);
  assert.equal(replaces, 1, 'object token is converted exactly once in replace');
  assert.deepEqual(Array.from(node._classes), ['keep', 'three']);

  // Existing atomic validation behavior for illegal tokens is preserved.
  assert.throws(() => cl.add('ok1', 'a b'), (err) => err && err.name === 'InvalidCharacterError');
  assert.deepEqual(Array.from(node._classes), ['keep', 'three']);
});

test('M212 red-green: classList.item applies WebIDL unsigned long conversion (fractions/strings/negative/Symbol)', () => {
  const node = makeNode('div');
  const cl = createGuardedClassList(node);
  cl.add('p', 'q', 'r');

  assert.equal(cl.item(0), 'p');
  assert.equal(cl.item(1.9), 'q', 'unsigned long truncates 1.9 to 1');
  assert.equal(cl.item('2'), 'r', 'string index converts to unsigned long');
  assert.equal(cl.item(-1), null);
  assert.equal(cl.item(99), null);
  assert.throws(() => cl.item(Symbol('i')), TypeError);
});

test('M212 red-green: innerHTML bridge and installed textContent accessor reject Symbol input before mutating', () => {
  assert.throws(() => describeInnerHTMLInput(Symbol('s')), TypeError);
  assert.equal(describeInnerHTMLInput('plain').kind, 'textOnly');

  const makeHost = () => ({ tagName: 'DIV', nodeType: 1, _children: [], attrs: {}, _classes: new Set(), _text: '' });
  const bridge = makeInnerHTMLInterceptor({
    reconcileFn: () => ({ ops: [] }),
    adapter: {
      createTextNode: (t) => ({ nodeType: 3, tagName: '#TEXT', _text: String(t), textContent: String(t), attrs: {}, _classes: new Set(), _children: [] }),
    },
  });

  const host = makeHost();
  bridge(host, 'seed');
  assert.equal(host.textContent, 'seed');
  const childBefore = host._children[0];
  assert.throws(() => bridge(host, Symbol('s')), TypeError);
  assert.equal(host.textContent, 'seed');
  assert.equal(host._children.length, 1);
  assert.equal(host._children[0], childBefore);

  // Bridge-installed textContent accessor (host lacks its own setter) follows WebIDL.
  assert.throws(() => { host.textContent = Symbol('s'); }, TypeError);
  assert.equal(host.textContent, 'seed');
  assert.equal(host._children[0], childBefore);
  host.textContent = 'next';
  assert.equal(host.textContent, 'next');
});
