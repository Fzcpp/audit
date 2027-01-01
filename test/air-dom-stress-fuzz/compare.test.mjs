import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  compareSnapshots,
  normalizeStyleValue,
  normalizeRectComponent,
  isForbiddenOutPath,
} from '../../tools/air-dom-stress-fuzz/compare.mjs';

function el(id, over = {}) {
  return {
    id,
    parentFuzzId: over.parentFuzzId ?? 'ROOT',
    tag: over.tag ?? 'div',
    childElementCount: over.childElementCount ?? 0,
    ownText: over.ownText ?? '',
    rect: over.rect ?? [0, 0, 100, 20],
    nonFiniteRect: over.nonFiniteRect ?? false,
    style: over.style ?? { display: 'block' },
  };
}

function snap(over = {}) {
  return {
    elements: over.elements ?? [el('n0')],
    domOrderIds: over.domOrderIds ?? ['n0'],
    eventLog: over.eventLog ?? [],
    skippedSteps: over.skippedSteps ?? 0,
    errors: [],
  };
}

function result(batches, extra = {}) {
  return { batches, errors: extra.errors ?? [], stepsExecuted: extra.stepsExecuted ?? 1, skippedSteps: 0 };
}

test('compare: identical snapshots -> ok true with zero counters', () => {
  const r = compareSnapshots(result([snap()]), result([snap()]));
  assert.equal(r.ok, true);
  assert.equal(r.mismatchTotal, 0);
  assert.equal(r.unmeasuredTotal, 0);
  assert.equal(r.executionErrorsTotal, 0);
  assert.equal(r.byType['box-diff'], 0);
});

test('compare: 0.4px rect delta within 0.5px tolerance passes; 0.6px fails', () => {
  const near = snap({ elements: [el('n0', { rect: [10, 10, 100.4, 20] })] });
  const base = snap({ elements: [el('n0', { rect: [10, 10, 100, 20] })] });
  const ok = compareSnapshots(result([base]), result([near]));
  assert.equal(ok.ok, true);
  assert.ok(Math.abs(ok.maxBoxDeltaPx - 0.4) < 1e-9);

  const far = snap({ elements: [el('n0', { rect: [10, 10, 100.6, 20] })] });
  const bad = compareSnapshots(result([base]), result([far]));
  assert.equal(bad.ok, false);
  assert.equal(bad.byType['box-diff'], 1);
  assert.equal(bad.firstMismatch.component, 'width');
  assert.ok(bad.maxBoxDeltaPx > 0.5);
});

test('compare: swapped event order fails event-diff even with equal multiset', () => {
  const a = snap({ eventLog: ['click|BUBBLE|n0|n1', 'click|CAPTURE|n0|n2'] });
  const b = snap({ eventLog: ['click|CAPTURE|n0|n2', 'click|BUBBLE|n0|n1'] });
  const r = compareSnapshots(result([a]), result([b]));
  assert.equal(r.ok, false);
  assert.equal(r.byType['event-diff'], 1);
  const m = r.firstMismatch;
  assert.equal(m.index, 0);
  assert.ok(m.origContext.length <= 4);
});

test('compare: missing audit batch -> fail-closed unmeasured', () => {
  const r = compareSnapshots(result([snap(), snap()]), result([snap()]));
  assert.equal(r.ok, false);
  assert.ok(r.unmeasuredTotal >= 1);
  assert.equal(r.unmeasured[0].reason, 'batch-count-mismatch');
});

test('compare: null/undefined sides and empty batches are fail-closed', () => {
  const r1 = compareSnapshots(null, result([snap()]));
  assert.equal(r1.ok, false);
  assert.ok(r1.unmeasuredTotal >= 1);
  const r2 = compareSnapshots(result([snap()]), undefined);
  assert.equal(r2.ok, false);
  const r3 = compareSnapshots(result([]), result([]));
  assert.equal(r3.ok, false);
  assert.ok(r3.unmeasuredTotal >= 1);
});

test('compare: null/NaN rect component -> unmeasured, never treated as 0', () => {
  const base = snap({ elements: [el('n0', { rect: [0, 0, 100, 20] })] });
  const withNull = snap({ elements: [el('n0', { rect: [null, 0, 100, 20], nonFiniteRect: true })] });
  const r = compareSnapshots(result([base]), result([withNull]));
  assert.equal(r.ok, false);
  assert.ok(r.unmeasuredTotal >= 1);
  assert.equal(r.byType['box-diff'], 0);

  const withNaN = snap({ elements: [el('n0', { rect: [0, NaN, 100, 20] })] });
  const r2 = compareSnapshots(result([base]), result([withNaN]));
  assert.equal(r2.ok, false);
  assert.ok(r2.unmeasuredTotal >= 1);
  // maxBoxDeltaPx must not be fabricated as 0 when no valid box sample exists.
  const r3 = compareSnapshots(
    result([snap({ elements: [el('n0', { rect: [null, null, null, null], nonFiniteRect: true })] })]),
    result([snap({ elements: [el('n0', { rect: [null, null, null, null], nonFiniteRect: true })] })]),
  );
  assert.equal(r3.maxBoxDeltaPx, null);
  assert.equal(r3.ok, false);
});

test('compare: 500 style diffs -> mismatchTotal 500 and sample bounded to <=150', () => {
  const oEls = [];
  const aEls = [];
  for (let i = 0; i < 500; i += 1) {
    const id = `n${i}`;
    oEls.push(el(id, { style: { color: 'rgb(1, 2, 3)' } }));
    aEls.push(el(id, { style: { color: 'rgb(9, 9, 9)' } }));
  }
  const r = compareSnapshots(result([snap({ elements: oEls })]), result([snap({ elements: aEls })]));
  assert.equal(r.mismatchTotal, 500);
  assert.equal(r.byType['style-diff'], 500);
  assert.ok(r.mismatchesSample.length <= 150);
  assert.equal(r.ok, false);
});

test('compare: execution errors on both sides still fail ok (errors are never consistency)', () => {
  const err = [{ stepIndex: 3, op: 'style', message: 'boom' }];
  const r = compareSnapshots(
    result([snap()], { errors: err }),
    result([snap()], { errors: err }),
  );
  assert.equal(r.ok, false);
  assert.equal(r.executionErrorsTotal, 2);
  assert.equal(r.byType['execution-error'], 0);
  assert.equal(r.ok, r.mismatchTotal === 0 && r.unmeasuredTotal === 0 && r.executionErrorsTotal === 0);
});

test('compare: structure/text/order/style differences each classified', () => {
  const base = snap({ elements: [el('n0', { parentFuzzId: 'ROOT', tag: 'div', ownText: 'a', style: { color: ' #FFF ' } })], domOrderIds: ['n0'] });
  const diff = snap({ elements: [el('n0', { parentFuzzId: 'n1', tag: 'span', ownText: 'b', style: { color: '#000' } })], domOrderIds: ['n1'] });
  const r = compareSnapshots(result([base]), result([diff]));
  assert.equal(r.ok, false);
  assert.equal(r.byType['structure-diff'], 2);
  assert.equal(r.byType['text-diff'], 1);
  assert.equal(r.byType['style-diff'], 1);
  assert.equal(r.byType['order-diff'], 1);
});

test('compare: missing nodes on either side counted in missingInOrig/missingInAudit', () => {
  const orig = snap({ elements: [el('n0'), el('n1')], domOrderIds: ['n0', 'n1'] });
  const audit = snap({ elements: [el('n0'), el('n2')], domOrderIds: ['n0', 'n2'] });
  const r = compareSnapshots(result([orig]), result([audit]));
  assert.equal(r.missingInOrig, 1);
  assert.equal(r.missingInAudit, 1);
  assert.equal(r.ok, false);
  assert.equal(r.byType['missing-node'], 2);
  assert.ok(r.mismatchTotal >= 2);
});

test('compare: style normalisation trims, lowercases and collapses whitespace; colour spaces removed', () => {
  assert.equal(normalizeStyleValue('  RGB(1,2,3)  '), 'rgb(1,2,3)');
  assert.equal(normalizeStyleValue('rgba( 1 , 2 , 3 , 0.5 )'), 'rgba( 1 , 2 , 3 , 0.5 )');
  assert.equal(normalizeRectComponent('12.5'), 12.5);
  assert.equal(normalizeRectComponent(null), null);
  assert.equal(normalizeRectComponent(Infinity), null);
});

test('path guard: reports variants rejected case-insensitively incl. traversal', () => {
  for (const bad of ['reports', 'reports/', 'Reports/x', 'REPORTS', 'a/../reports', 'x/./Reports/y', 'C:/w/out/../REPORTS', '', '   ', null, undefined]) {
    assert.equal(isForbiddenOutPath(bad), true, `expected reject: ${String(bad)}`);
  }
  for (const ok of ['out/dom-fuzz-shared', 'out/m828-reports-ok', 'D:/tmp/air-fuzz', 'out/myreports']) {
    assert.equal(isForbiddenOutPath(ok), false, `expected allow: ${ok}`);
  }
});
