// M1150: PenRunPlanner / measureSlotText slot guards. Before this
// hardening:
//  - PenRunPlanner.plan spread {...this.defaults, ...slotSpec} and
//    {...this.deps, ...overrides}: an enumerable throwing getter or a
//    revoked Proxy aborted planning, and a `__proto__` key in a JSON-parsed
//    slot spec was copied through the merge.
//  - measureSlotText treated a BigInt/Infinity slot.width (fallthrough
//    availWidth) or Symbol slot.fixedWidth as a finite box width, and
//    Symbol slot.lineHeight / throwing slot.whiteSpace coercions escaped
//    or misclassified the pen.
// After: the planner merges through a guarded spread (throwing getters
// degrade per-key, revoked proxies degrade to {}, __proto__/constructor/
// prototype keys are skipped); width fallthrough only accepts finite
// numbers; enum/coercion fields degrade to defaults. Valid planning,
// buffer reuse and tier classification are unaffected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PenRunPlanner, measureSlotText, penRun } from '../../src/text-l1/pen-run.mjs';

const MAP = () => new Map([[97, 10], [98, 10]]);
const BASE = { fontKeyId: 1, advancesRef: MAP(), fixedWidth: true, intrinsicWidthIsolation: true, availWidth: 100, whiteSpace: 'nowrap' };

test('M1150: planner plan() survives hostile getters and revoked proxies', () => {
  const planner = new PenRunPlanner(BASE);
  const evil = {};
  Object.defineProperty(evil, 'textAlign', { enumerable: true, get() { throw new Error('align boom'); } });
  const r1 = planner.plan(evil, 'ab');
  assert.equal(r1.pen.count, 2, 'throwing enumerable getter degrades per-key, text still lays out');
  assert.equal(r1.pen.textAlign, 'left');
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  const r2 = planner.plan(revoked.proxy, 'ab', revoked.proxy);
  assert.equal(r2.pen.count, 2, 'revoked slotSpec/overrides degrade to empty merge');
  assert.equal(new PenRunPlanner(revoked.proxy).plan({}, 'ab').pen.count, 2, 'revoked defaults degrade to {}');
  assert.equal(new PenRunPlanner(null, null).plan(null, 'ab').pen.count, 2, 'null defaults/deps/slot still plan');
});

test('M1150: planner merge never copies prototype-pollution keys', () => {
  const planner = new PenRunPlanner(BASE);
  const slot = JSON.parse('{"__proto__":{"polluted1150":1},"constructor":{"polluted1150":2}}');
  const r = planner.plan(slot, 'ab');
  assert.equal(r.pen.count, 2);
  assert.equal({}.polluted1150, undefined, 'Object.prototype untouched');
  assert.equal(Object.getPrototypeOf(r.pen).polluted1150, undefined);
});

test('M1150: planner valid behaviour is preserved (deltas, lastPen, reset)', () => {
  const planner = new PenRunPlanner({ ...BASE, textAlign: 'center' });
  const r1 = planner.plan({}, 'ab');
  assert.equal(r1.tier, 1);
  assert.equal(r1.delta, null);
  const r2 = planner.plan({ x: 5 }, 'ab');
  assert.equal(r2.delta.translationOnly, true);
  assert.equal(r2.delta.dx, 5);
  planner.reset();
  const r3 = planner.plan({}, 'ab');
  assert.equal(r3.delta, null, 'reset clears previous pen');
});

test('M1150: slot width fallthrough only accepts finite numbers', () => {
  // availWidth falls back to slot.width only when it is a finite number;
  // BigInt/Infinity widths must not become a box width that clips/wraps.
  for (const bad of [100n, Infinity, NaN, Symbol('w')]) {
    const r = measureSlotText({ advancesRef: MAP(), width: bad, intrinsicWidthIsolation: true, fixedWidth: true }, 'ab');
    assert.equal(r.pen.count, 2, `width=${String(bad)}`);
    assert.equal(r.pen.firstLineWidth, 20);
    assert.equal(r.pen.lineCount, 1, `width=${String(bad)}: no bogus wrap from non-finite width`);
  }
  // fixedWidth as Symbol/BigInt is ignored (no explicit fixed box), Symbol
  // lineHeight degrades to 0 -- neither throws nor NaNs the geometry.
  const sym = measureSlotText({ advancesRef: MAP(), fixedWidth: Symbol('f'), lineHeight: Symbol('lh') }, 'ab');
  assert.equal(sym.pen.firstLineWidth, 20);
  assert.equal(sym.pen.lineHeight, 0);
  assert.ok(Number.isFinite(sym.pen.totalHeight));
  const big = penRun({ text: 'ab', advancesRef: MAP(), fixedWidth: 100n, lineHeight: 10n });
  assert.equal(big.firstLineWidth, 20);
  assert.equal(big.lineHeight, 0);
});

test('M1150: slot whiteSpace/direction throwing coercions degrade to defaults', () => {
  const hostile = { [Symbol.toPrimitive]() { throw new Error('ws boom'); } };
  const ws = measureSlotText({ ...BASE, whiteSpace: hostile }, 'ab');
  assert.equal(ws.pen.whiteSpace, '', 'throwing whiteSpace -> empty (unsupported path)');
  assert.equal(ws.tier, 2);
  const dir = measureSlotText({ ...BASE, direction: hostile }, 'ab');
  assert.equal(dir.pen.count, 2);
  assert.equal(dir.tier, 1, 'throwing direction -> not rtl, valid advances still tier 1');
});
