// M1150: pen-run public-contract invariants against throwing coercions and
// hostile spec accessors. Before this hardening:
/// penRun/iterateCodePoints/codePointsOf/countCodePoints re-threw hostile
// toString/valueOf/Symbol.toPrimitive errors out of String(text);
// penRun re-threw hostile spec.text/textAlign/whiteSpace getters and
// String() failures on textAlign/whiteSpace;
// measureSlotText re-threw hostile slot/deps getters (advanceProvider,
// textAlign, epoch, controller fields, prebakedVerified, ...);
// createTextAdvanceProvider re-threw a hostile resolver function.
// After: every such input degrades to the documented empty/default
// behaviour and the functions return normally. Valid inputs (including a
// throwing textAlign on an otherwise valid slot keeping its advances) are
// unaffected. Callback exceptions in iterateCodePoints still propagate --
// that is caller code, not input coercion.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  penRun,
  measureSlotText,
  iterateCodePoints,
  codePointsOf,
  countCodePoints,
  createTextAdvanceProvider,
} from '../../src/text-l1/pen-run.mjs';

const MAP = () => new Map([[97, 10], [98, 10], [50, 10], [58, 5], [53, 10], [55, 10]]);
const BASE = { fontKeyId: 1, advancesRef: MAP(), fixedWidth: true, intrinsicWidthIsolation: true, availWidth: 100, whiteSpace: 'nowrap' };

function hostileString() {
  return { [Symbol.toPrimitive]() { throw new Error('hostile coercion'); } };
}
function hostileSpec(key) {
  return Object.defineProperty({}, key, { enumerable: true, get() { throw new Error(`${key} boom`); } });
}

test('M1150: throwing text coercion degrades to empty string in every text entry point', () => {
  assert.equal(penRun({ text: hostileString(), advancesRef: MAP() }).count, 0);
  assert.equal(penRun({ text: { toString() { throw new Error('no'); } }, advancesRef: MAP() }).count, 0);
  assert.equal(iterateCodePoints(hostileString(), () => { assert.fail('callback must not run for empty text'); }), 0);
  assert.deepEqual(Array.from(codePointsOf(hostileString())), []);
  assert.equal(countCodePoints(hostileString()), 0);
  const measured = measureSlotText(BASE, hostileString());
  assert.equal(measured.pen.count, 0);
  assert.equal(measured.width, 0);
});

test('M1150: hostile spec getters degrade instead of aborting penRun', () => {
  for (const key of ['text', 'textAlign', 'whiteSpace', 'direction', 'letterSpacing', 'lineHeight', 'fixedWidth', 'availWidth', 'fontKeyId', 'baselineY', 'x']) {
    const spec = { ...BASE, text: 'ab' };
    Object.defineProperty(spec, key, { enumerable: true, get() { throw new Error(`${key} boom`); } });
    const r = penRun(spec);
    assert.equal(typeof r.count, 'number', `${key}: penRun returns a pen`);
    if (key !== 'text') {
      assert.equal(r.count, 2, `${key}: unrelated text still lays out`);
    }
  }
  const revoked = Proxy.revocable({ text: 'ab' }, {});
  revoked.revoke();
  assert.equal(penRun(revoked.proxy).count, 0, 'revoked Proxy spec degrades to empty pen');
  assert.equal(
    penRun(new Proxy({ text: 'ab' }, { get() { throw new Error('trap boom'); } })).count,
    0,
    'always-throwing get trap degrades to empty pen',
  );
});

test('M1150: throwing String() coercions for enum-like fields fall back to defaults', () => {
  const align = penRun({ ...BASE, text: 'ab', textAlign: hostileString() });
  assert.equal(align.textAlign, 'left', 'unreadable textAlign -> left');
  assert.equal(align.firstLineWidth, 20, 'valid advances still apply');
  const ws = penRun({ ...BASE, text: 'ab', whiteSpace: hostileString() });
  assert.equal(ws.whiteSpace, '', 'unreadable whiteSpace -> empty (unsupported-white-space path)');
  assert.equal(ws.fastPath, false);
  // needsLayout is false here: with a fixedWidth+isolated slot the empty
  // whiteSpace only rejects the fast path; the line still fits the box, so
  // no layout is required. The tier still falls to 2 via fastPath.
  assert.equal(ws.needsLayout, false);
  assert.equal(ws.tier, 2);
});

test('M1150: hostile slot/deps accessors never abort measureSlotText', () => {
  assert.equal(measureSlotText(hostileSpec('advanceProvider'), 'ab').tier, 2, 'hostile slot degrades to tier 2 (no advances)');
  const slotAlign = { ...BASE };
  Object.defineProperty(slotAlign, 'textAlign', { enumerable: true, get() { throw new Error('align boom'); } });
  const m = measureSlotText(slotAlign, 'ab');
  assert.equal(m.pen.count, 2);
  assert.equal(m.pen.textAlign, 'left');
  const depsEpoch = measureSlotText(BASE, 'ab', hostileSpec('epoch'));
  assert.equal(depsEpoch.tier, 1, 'hostile deps.epoch degrades to no epoch constraint');
  const depsThrowing = measureSlotText(BASE, 'ab', hostileSpec('generation'));
  assert.equal(depsThrowing.tier, 1);
  // Hostile controller fields read through safeField.
  const ctrl = {};
  Object.defineProperty(ctrl, 'epoch', { enumerable: true, get() { throw new Error('epoch boom'); } });
  Object.defineProperty(ctrl, 'metricsRev', { enumerable: true, get() { throw new Error('rev boom'); } });
  Object.defineProperty(ctrl, 'prebakedVerified', { enumerable: true, get() { throw new Error('verified boom'); } });
  assert.equal(measureSlotText(BASE, 'ab', { generation: ctrl }).tier, 1, 'unreadable controller fields impose no mismatch');
  const slotVerified = { ...BASE };
  Object.defineProperty(slotVerified, 'prebakedVerified', { enumerable: true, get() { throw new Error('verified boom'); } });
  assert.equal(measureSlotText(slotVerified, 'ab').tier, 1, 'hostile slot.prebakedVerified degrades to undefined');
  // Valid path is unaffected by the guards.
  const good = measureSlotText(BASE, 'ab');
  assert.equal(good.tier, 1);
  assert.equal(good.width, 20);
});

test('M1150: createTextAdvanceProvider swallows a throwing resolver fn to NaN', () => {
  const provider = createTextAdvanceProvider(() => { throw new Error('resolver boom'); });
  let value;
  assert.doesNotThrow(() => { value = provider('ab', {}); });
  assert.ok(Number.isNaN(value), 'throwing resolver -> NaN (not tier-1 width)');
  const good = createTextAdvanceProvider(BASE);
  assert.equal(good('ab', {}), 20, 'normal provider still returns tier-1 width');
});

test('M1150: iterateCodePoints still propagates genuine callback errors', () => {
  assert.throws(
    () => iterateCodePoints('ab', () => { throw new Error('callback boom'); }),
    /callback boom/,
  );
});
