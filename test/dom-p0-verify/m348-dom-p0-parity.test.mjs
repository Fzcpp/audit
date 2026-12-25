import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { executePlanOnBackend } from '../../tools/dom-p0-verify/plan-executor.mjs';
import { createBridgeBackend } from '../../tools/dom-p0-verify/bridge-backends.mjs';
import { compareTraces } from '../../tools/dom-p0-verify/normalizer.mjs';
import { makeHostFacade } from '../../tools/dom-p0-verify/host-adapter.mjs';
import { createPureMutationObserver } from '../../tools/dom-p0-verify/pure-mo.mjs';
import { serializeNodeOuter, attributesSnapshot, canonicalizeOuterHtml } from '../../tools/dom-p0-verify/serializer.mjs';
import {
  setAttributeGuarded,
  removeAttributeGuarded,
  applyAttributeDiff,
  createGuardedClassList,
  createDataset,
} from '../../src/dom-bridge/value-guards.mjs';
import { makeInnerHTMLInterceptor } from '../../src/dom-bridge/innerhtml-bridge.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');
const RESULTS_JSON_PATH = path.join(AUDIT_ROOT, 'reports', 'dom-p0', 'dom-p0-results.json');

// The 12 pure-js-bridge-core mismatches recorded in the frozen M116 report (pure-js 134/146).
// The committed JSON stays frozen evidence; this task's offline replay must make all 12 match
// the stored Chromium 140 oracle traces (146/146 total).
const ORIGINAL_12_MISMATCH_IDS = [
  'ds-014', 'cl-004', 'cl-005', 'cl-013', 'cl-014',
  'attr-002', 'attr-013', 'attr-015', 'attr-016', 'html-010', 'html-015', 'geo-008',
];

function readCommittedReport() {
  return JSON.parse(fs.readFileSync(RESULTS_JSON_PATH, 'utf8').replace(/\r\n?/g, '\n'));
}

const VG_CTX = Object.freeze({ useNativeDomMethods: false, deferDomEffectsToBridge: true });

function makeObservedHost() {
  const host = makeHostFacade({});
  const root = host.createElement('div');
  const el = host.createElement('div');
  root._children.push(el);
  el.parentNode = root;
  el.parentElement = root;
  const ctx = {
    rootHandle: root,
    moBatches: [],
    moRecordCount: 0,
    pathOf: (n) => (n === root ? '$root' : (n === el ? '$root/div0' : '?detached')),
  };
  const mo = createPureMutationObserver(ctx);
  mo.attachTo(root);
  return { host, root, el, ctx, mo };
}

function flatRecords(ctx) {
  return ctx.moBatches.flat().map((r) => {
    const out = {
      type: r.type,
      attributeName: r.attributeName,
      addedCount: r.addedCount,
      removedCount: r.removedCount,
      targetPath: r.targetPath,
    };
    if (Object.prototype.hasOwnProperty.call(r, 'oldValue') && r.oldValue !== null && r.oldValue !== undefined) out.oldValue = String(r.oldValue);
    return out;
  });
}

function plainAttrRecord(name, oldValue) {
  const rec = { type: 'attributes', attributeName: name, addedCount: 0, removedCount: 0, targetPath: '$root/div0' };
  if (oldValue !== null && oldValue !== undefined) rec.oldValue = String(oldValue);
  return rec;
}

test('M348 offline replay: pure-js-bridge-core matches stored Chromium 140 oracle on all 146 cases, including all 12 committed mismatches', async () => {
  const report = readCommittedReport();
  assert.equal(report.schemaVersion, 'dom-p0-results/1');
  assert.equal(report.caseResults.length, 146);

  const matchedIds = new Set();
  const failIds = [];
  for (const cr of report.caseResults) {
    const trace = await executePlanOnBackend(
      { id: cr.caseId, steps: cr.plan },
      createBridgeBackend('pure-js-bridge-core'),
    );
    assert.equal(trace.errors.length, 0, `${cr.caseId} executor errors: ${JSON.stringify(trace.errors)}`);
    const cmp = compareTraces(cr.traces.chrome, trace, {
      caseId: cr.caseId,
      category: cr.category,
      armMode: 'pure-js-bridge-core',
      compareMo: cr.compareMo !== false,
      maxDiffs: 50,
    });
    if (cmp.matched) matchedIds.add(cr.caseId);
    else failIds.push({ caseId: cr.caseId, diffs: cmp.diffs.slice(0, 5) });
  }

  assert.deepEqual(failIds, [], `pure-js-bridge-core offline replay mismatch: ${JSON.stringify(failIds)}`);
  assert.equal(matchedIds.size, 146, 'offline replay must match 146/146');
  for (const id of ORIGINAL_12_MISMATCH_IDS) {
    assert.ok(report.caseResults.some((c) => c.caseId === id), `${id} must exist in stored oracle report`);
    assert.equal(matchedIds.has(id), true, `${id} (one of the original 12 mismatches) must now match the stored Chrome oracle`);
  }
  assert.equal(new Set(ORIGINAL_12_MISMATCH_IDS).size, 12);
});

test('M348 MO: same-value setAttribute/dataset writes reach host storage, batch per microtask, oldValue = previous raw string, short-circuit contract intact', async () => {
  const { el, ctx, mo } = makeObservedHost();

  let dirtyCalls = 0;
  let mutationCalls = 0;
  const tracking = { ...VG_CTX, markDirty() { dirtyCalls += 1; }, recordMutation() { mutationCalls += 1; } };

  const r1 = setAttributeGuarded(el, 'title', 'same', tracking);
  assert.equal(r1.changed, true);
  assert.equal(r1.dirty, 'none');
  mo.flush();
  assert.deepEqual(flatRecords(ctx), [plainAttrRecord('title', null)]);
  assert.deepEqual(ctx.moBatches[0], [{ type: 'attributes', targetPath: '$root/div0', addedCount: 0, removedCount: 0, attributeName: 'title' }]);

  dirtyCalls = 0;
  mutationCalls = 0;
  const r2 = setAttributeGuarded(el, 'title', 'same', tracking);
  // Same-value short-circuit contract stays: no dirty/reload/mutation hooks, unchanged result shape.
  assert.deepEqual(r2, { changed: false, dirty: 'none', reloaded: false });
  assert.equal(r2.reason, 'same-value');
  assert.equal(dirtyCalls, 0);
  assert.equal(mutationCalls, 0);
  assert.equal(el.getAttribute('title'), 'same');
  mo.flush();
  assert.equal(ctx.moBatches.length, 2);
  assert.deepEqual(flatRecords(ctx)[1], plainAttrRecord('title', 'same'));

  // Same-value dataset write: createDataset -> setAttributeGuarded -> host attrs proxy record.
  const ds = createDataset(el, tracking);
  ds.counter = '1';
  mo.flush();
  ds.counter = '1';
  mo.flush();
  ds.counter = '2';
  mo.flush();
  const recs = flatRecords(ctx);
  assert.deepEqual(recs.slice(2), [
    plainAttrRecord('data-counter', null),
    plainAttrRecord('data-counter', '1'),
    plainAttrRecord('data-counter', '1'),
  ]);
  // Multiple same-turn mutations coalesce into ONE batch at flush; no synthetic record without a write.
  const beforeBatchCount = ctx.moBatches.length;
  setAttributeGuarded(el, 'title', 'same', tracking);
  setAttributeGuarded(el, 'title', 'next', tracking);
  setAttributeGuarded(el, 'title', 'next', tracking);
  mo.flush();
  assert.equal(ctx.moBatches.length, beforeBatchCount + 1, 'three synchronous writes form one MO batch');
  assert.deepEqual(ctx.moBatches[ctx.moBatches.length - 1].map((r) => [r.attributeName, r.oldValue]), [
    ['title', 'same'],
    ['title', 'same'],
    ['title', 'next'],
  ]);
});

test('M348 classList: DOMTokenList update steps queue records for same-token add/replace and normalize raw class attr; no-op toggle/read-only/invalid emit nothing', async () => {
  const { el, ctx, mo } = makeObservedHost();
  const cl = createGuardedClassList(el, VG_CTX);

  mo.runClassBatch(el, () => cl.add('x', 'y'), { type: 'classList', method: 'add', updateSteps: true });
  mo.flush();
  assert.deepEqual(flatRecords(ctx), [plainAttrRecord('class', null)]);
  assert.equal(el.getAttribute('class'), 'x y');

  mo.runClassBatch(el, () => cl.add('x'), { type: 'classList', method: 'add', updateSteps: true });
  mo.flush();
  assert.deepEqual(flatRecords(ctx)[1], plainAttrRecord('class', 'x y'));

  mo.runClassBatch(el, () => cl.replace('x', 'x'), { type: 'classList', method: 'replace', updateSteps: true });
  mo.flush();
  assert.deepEqual(flatRecords(ctx)[2], plainAttrRecord('class', 'x y'));

  const batchesBeforeNoops = ctx.moBatches.length;
  mo.runClassBatch(el, () => cl.toggle('x', true), { type: 'classList', method: 'toggle', updateSteps: false });
  mo.runClassBatch(el, () => cl.contains('x'), { type: 'classList', method: 'contains', updateSteps: false });
  mo.runClassBatch(el, () => { try { cl.add('bad token'); } catch { /* expected InvalidCharacterError */ } }, { type: 'classList', method: 'add', updateSteps: true, failed: true });
  mo.flush();
  assert.equal(ctx.moBatches.length, batchesBeforeNoops, 'no-op toggle / read-only contains / invalid token emit no record');

  // remove('missing') runs update steps (Chrome): record old raw and normalize raw to serialized tokens.
  setAttributeGuarded(el, 'class', ' b  a b ', VG_CTX);
  mo.flush();
  const beforeRemoveMissing = ctx.moBatches.length;
  mo.runClassBatch(el, () => cl.remove('missing'), { type: 'classList', method: 'remove', updateSteps: true });
  mo.flush();
  assert.equal(ctx.moBatches.length, beforeRemoveMissing + 1);
  assert.deepEqual(flatRecords(ctx).at(-1), plainAttrRecord('class', ' b  a b '));
  assert.equal(el.getAttribute('class'), 'b a');
});

test('M348 class raw: MemoryUINode keeps authored class string (className/getAttribute/serializer) while _classes stays dedup tokens; classList mutation serializes tokens', () => {
  const host = makeHostFacade({});
  const el = host.createElement('div');
  setAttributeGuarded(el, 'class', ' b  a b ', VG_CTX);
  assert.equal(el.getAttribute('class'), ' b  a b ');
  assert.equal(el.className, ' b  a b ');
  assert.equal(el.hasAttribute('class'), true);
  assert.deepEqual(Array.from(el._classes), ['b', 'a']);
  assert.deepEqual(Array.from(createGuardedClassList(el, VG_CTX)), ['b', 'a']);
  // Whitespace collapsed, duplicates preserved (Chrome canonical class snapshot / outerHTML).
  assert.equal(serializeNodeOuter(el), '<div class="b a b"></div>');
  assert.deepEqual(attributesSnapshot(el), { class: 'b a b' });
  assert.equal(canonicalizeOuterHtml(serializeNodeOuter(el)), '<div class="b a b"></div>');

  // DOMTokenList update steps re-serialize the ordered token set into the class attribute.
  const cl = createGuardedClassList(el, VG_CTX);
  cl.add('b');
  assert.equal(el.getAttribute('class'), 'b a');
  assert.equal(el.className, 'b a');
  assert.equal(serializeNodeOuter(el), '<div class="b a"></div>');
  assert.deepEqual(Array.from(el._classes), ['b', 'a']);

  // class="" is present; removeAttribute('class') must actually remove it (not early-return absent).
  const el2 = host.createElement('div');
  setAttributeGuarded(el2, 'class', '', VG_CTX);
  assert.equal(el2.hasAttribute('class'), true);
  assert.equal(el2.getAttribute('class'), '');
  assert.equal(serializeNodeOuter(el2), '<div></div>');
  const rm = removeAttributeGuarded(el2, 'class', VG_CTX);
  assert.equal(rm.changed, true);
  assert.equal(el2.hasAttribute('class'), false);
  assert.equal(el2.getAttribute('class'), null);
  assert.deepEqual(Array.from(el2._classes), []);
});

test('M348 applyAttributeDiff: writes every target attr (Chrome records unchanged data-a too) while changedAttributes reports only real changes', async () => {
  const trace = await executePlanOnBackend({
    id: 'm348-apply-attr-diff',
    steps: [
      { op: 'createElement', tag: 'div', as: 'host', recordCheckpoint: false },
      { op: 'appendChild', targetRef: '$root', childRef: 'host', recordCheckpoint: false },
      { op: 'setAttribute', targetRef: 'host', name: 'data-a', value: '1', checkpoint: false },
      { op: 'setAttribute', targetRef: 'host', name: 'data-b', value: '2', checkpoint: false },
      { op: 'microtaskCheckpoint', checkpoint: false },
      { op: 'applyAttributeDiff', targetRef: 'host', attrs: { 'data-a': '1', 'data-b': '3', 'data-c': '4' }, checkpoint: false },
      { op: 'microtaskCheckpoint', checkpoint: false },
      { op: 'snapshot', targetRef: 'host', recordCheckpoint: false },
    ],
  }, createBridgeBackend('pure-js-bridge-core'));
  assert.deepEqual(trace.errors, []);
  assert.deepEqual(trace.steps.find((s) => s.op === 'applyAttributeDiff').value, { changedAttributes: ['data-b', 'data-c'] });
  assert.deepEqual(trace.moBatches[3], [
    { type: 'attributes', targetPath: '$root/div0', addedCount: 0, removedCount: 0, attributeName: 'data-a', oldValue: '1' },
    { type: 'attributes', targetPath: '$root/div0', addedCount: 0, removedCount: 0, attributeName: 'data-b', oldValue: '2' },
    { type: 'attributes', targetPath: '$root/div0', addedCount: 0, removedCount: 0, attributeName: 'data-c' },
  ]);
  assert.equal(trace.finalDom.outerHTML, '<div><div data-a="1" data-b="3" data-c="4"></div></div>');

  // Direct value-guards return array: unchanged entry keeps changed:false, all entries written.
  const { el, ctx, mo } = makeObservedHost();
  setAttributeGuarded(el, 'data-a', '1', VG_CTX);
  setAttributeGuarded(el, 'data-b', '2', VG_CTX);
  mo.flush();
  const res = applyAttributeDiff(el, { 'data-a': '1', 'data-b': '3', 'data-c': '4' }, VG_CTX);
  assert.deepEqual(res.map((r) => r.changed), [false, true, true]);
  assert.equal(el.getAttribute('data-a'), '1');
  assert.equal(el.getAttribute('data-b'), '3');
  assert.equal(el.getAttribute('data-c'), '4');
  mo.flush();
  assert.deepEqual(ctx.moBatches.at(-1).map((r) => [r.attributeName, r.oldValue]), [
    ['data-a', '1'],
    ['data-b', '2'],
    ['data-c', undefined],
  ]);
});

test('M348 textContent/Text: MemoryUINode.textContent always replaces the Text node like Chrome; innerhtml-bridge textOnly noop keeps its documented identity behavior', async () => {
  const host = makeHostFacade({});
  const el = host.createElement('div');
  el.textContent = 'stable';
  assert.equal(el._children.length, 1);
  const first = el._children[0];
  assert.equal(first.nodeType, 3);
  el.textContent = 'stable';
  const second = el._children[0];
  assert.notEqual(second, first, 'same-value textContent replaces the Text node (Chrome identity check false)');
  assert.equal(second.nodeType, 3);
  assert.equal(el.textContent, 'stable');
  el.textContent = '';
  assert.equal(el._children.length, 0);
  const emptyBefore = el._children[0] || null;
  el.textContent = '';
  assert.equal(el._children[0] || null, emptyBefore, 'empty textContent on empty element keeps null null (identity true like Chrome)');

  const report = readCommittedReport();
  for (const [id, indices] of [['html-010', [7, 9]], ['html-015', [3]]]) {
    const cr = report.caseResults.find((c) => c.caseId === id);
    const trace = await executePlanOnBackend({ id: cr.caseId, steps: cr.plan }, createBridgeBackend('pure-js-bridge-core'));
    assert.deepEqual(trace.errors, []);
    for (const idx of indices) {
      assert.equal(trace.steps[idx].value, false, `${id} step ${idx} textContentIdentityCheck must be false like Chromium 140`);
      assert.equal(cr.traces.chrome.steps[idx].value, false);
    }
  }

  // innerhtml-bridge textOnly same-value write stays an idempotent noop that retains the Text
  // node (documented bridge-level tradeoff, separate from the host textContent setter above).
  const refHost = { tagName: 'DIV', nodeType: 1, _children: [], attrs: {}, _classes: new Set(), _text: '' };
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
  bridge(refHost, 'same text');
  assert.equal(created, 1);
  const firstText = refHost._children[0];
  const again = bridge(refHost, 'same text');
  assert.equal(again.noop, true);
  assert.equal(created, 1, 'textOnly same-value noop does not create another Text node');
  assert.equal(refHost._children[0], firstText, 'textOnly same-value noop retains Text identity');
});
