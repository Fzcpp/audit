// M727: strict clip-path validation mirrors the producer. The style kernel
// (values.rs ClipValue::Offset / LenUnit::Ch, decoded by value-core-adapter
// parseClipPath and kernel-resolver clipPositionFromAxis) emits `ch` lengths
// and { type:'offset', keyword, offset } position tokens; CLIP_LENGTH_UNITS
// and validateClipPositionInner previously rejected both. Mutation teeth:
// dropping 'ch' turns the ch polygon/offset assertions red; dropping the
// offset branch turns the circle(at right calc(...) top) assertions red;
// loosening the keyword/unit checks turns the negative cases red.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { validateBoxExtrasRecord, validateClipPathRecord } from '../../src/air-contracts/side-records.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { normalizeStyleRecordV2Only } from '../../src/air-runtime/style-record-v2-normalize.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { doc, el } from '../air-style/helpers.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
).exports;
const adapter = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => adapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});
const parseClipPath = (text, options) => adapter.parseClipPath(text, options);

const VP = { width: 1000, height: 800 };
const LEN = (value, unit) => ({ type: 'length', value, unit });
const KW = (value) => ({ type: 'keyword', value });
const CENTER = { x: KW('center'), y: KW('center') };
const OFFSET_CALC = { type: 'length', value: 0, unit: 'calc', expression: 'calc(10% + 2px)' };

test('M727 producer parseClipPath ch polygon and offset circle strict-validate', () => {
  const poly = parseClipPath('polygon(0 0, 10ch 0, 0 10ch)');
  assert.deepEqual(poly.points[1].x, LEN(10, 'ch'), 'producer keeps the ch unit token');
  assert.deepEqual(validateClipPathRecord(poly, { strict: true }), { ok: true, errors: [] }, 'ch polygon');
  assert.deepEqual(validateBoxExtrasRecord({ clipPath: poly }, { strict: true }), { ok: true, errors: [] });

  const circle = parseClipPath('circle(at right calc(10% + 2px) top)');
  assert.deepEqual(circle.position, {
    x: { type: 'offset', keyword: 'right', offset: OFFSET_CALC },
    y: KW('top'),
  }, 'producer emits the edge-offset position token');
  assert.deepEqual(validateClipPathRecord(circle, { strict: true }), { ok: true, errors: [] }, 'offset circle');
  assert.deepEqual(validateBoxExtrasRecord({ clipPath: circle }, { strict: true }), { ok: true, errors: [] });

  const ellipse = parseClipPath('ellipse(10ch 20% at left 10px bottom 2ch)');
  assert.deepEqual(ellipse.position, {
    x: { type: 'offset', keyword: 'left', offset: LEN(10, 'px') },
    y: { type: 'offset', keyword: 'bottom', offset: LEN(2, 'ch') },
  }, 'both axes carry offset tokens');
  assert.deepEqual(validateClipPathRecord(ellipse, { strict: true }), { ok: true, errors: [] }, 'offset ellipse');
});

test('M727 kernel v2 clip side rows emit ch lengths and offset positions that strict-validate', () => {
  const polyNode = el('div', { className: 'clippy-ch' });
  const polyHarness = createKernelTestHarness([{
    selector: '.clippy-ch',
    declarations: { 'clip-path': 'polygon(0 0, 10ch 0, 0 10ch)' },
  }]);
  try {
    const res = polyHarness.resolveTree(doc([polyNode]), { viewport: VP });
    assert.equal(res.nodeErrors.length, 0, 'kernel resolves ch polygon clip-path');
    const normalized = normalizeStyleRecordV2Only({
      words: polyHarness.getStyleRecordV2(polyNode),
      tables: polyHarness.getStyleRecordV2SideTables(),
    });
    assert.deepEqual(normalized.clipPath.points[1].x, LEN(10, 'ch'), 'kernel v2 side row keeps ch');
    assert.deepEqual(validateClipPathRecord(normalized.clipPath, { strict: true }), { ok: true, errors: [] });
    const raw = polyHarness.getComputedBox(polyNode);
    assert.deepEqual(validateClipPathRecord(raw.clipPath, { strict: true }), { ok: true, errors: [] }, 'computedBox ch polygon');
  } finally {
    polyHarness.dispose();
  }

  const circleNode = el('div', { className: 'clippy-offset' });
  const circleHarness = createKernelTestHarness([{
    selector: '.clippy-offset',
    declarations: { 'clip-path': 'circle(at right calc(10% + 2px) top)' },
  }]);
  try {
    const res = circleHarness.resolveTree(doc([circleNode]), { viewport: VP });
    assert.equal(res.nodeErrors.length, 0, 'kernel resolves offset circle clip-path');
    const normalized = normalizeStyleRecordV2Only({
      words: circleHarness.getStyleRecordV2(circleNode),
      tables: circleHarness.getStyleRecordV2SideTables(),
    });
    assert.deepEqual(normalized.clipPath.position, {
      x: { type: 'offset', keyword: 'right', offset: OFFSET_CALC },
      y: KW('top'),
    }, 'kernel v2 edgeOffset row decodes to the offset token');
    assert.deepEqual(validateClipPathRecord(normalized.clipPath, { strict: true }), { ok: true, errors: [] });
    assert.deepEqual(validateBoxExtrasRecord({ clipPath: normalized.clipPath }, { strict: true }), { ok: true, errors: [] });
    const raw = circleHarness.getComputedBox(circleNode);
    assert.deepEqual(raw.clipPath.position, normalized.clipPath.position, 'computedBox decodes the same offset token');
    assert.deepEqual(validateClipPathRecord(raw.clipPath, { strict: true }), { ok: true, errors: [] }, 'computedBox offset circle');
  } finally {
    circleHarness.dispose();
  }
});

test('M727 strict clip validation stays fail-closed for unknown units, ex and bad offset shapes', () => {
  const polygonWithUnit = (unit) => ({
    type: 'polygon',
    fillRule: 'nonzero',
    points: [
      { x: LEN(1, unit), y: LEN(0, 'px') },
      { x: LEN(0, 'px'), y: LEN(0, 'px') },
      { x: LEN(0, 'px'), y: LEN(1, 'px') },
    ],
  });
  const exResult = validateClipPathRecord(polygonWithUnit('ex'), { strict: true });
  assert.equal(exResult.ok, false, 'ex is not a producer clip unit');
  assert.match(exResult.errors.join(' '), /clipPath\.points\[0\]\.x\.unit must be one of px\|%\|em\|rem\|vw\|vh\|ch\|calc/);
  assert.equal(validateClipPathRecord(polygonWithUnit('zz'), { strict: true }).ok, false, 'unknown unit still rejected');
  assert.equal(validateClipPathRecord({
    type: 'inset', top: LEN(1, 'pt'), right: LEN(0, 'px'), bottom: LEN(0, 'px'), left: LEN(0, 'px'), round: null,
  }, { strict: true }).ok, false, 'pt inset offset rejected');

  const circleAt = (position) => ({ type: 'circle', radius: KW('closest-side'), position });
  assert.deepEqual(validateClipPathRecord(circleAt(CENTER), { strict: true }), { ok: true, errors: [] });

  const goodOffset = { type: 'offset', keyword: 'left', offset: LEN(2, 'ch') };
  assert.deepEqual(validateClipPathRecord(circleAt({ x: goodOffset, y: KW('bottom') }), { strict: true }), { ok: true, errors: [] });

  const badKeyword = validateClipPathRecord(
    circleAt({ x: { type: 'offset', keyword: 'bogus', offset: LEN(2, 'px') }, y: KW('top') }),
    { strict: true },
  );
  assert.equal(badKeyword.ok, false, 'unknown offset keyword rejected');
  assert.match(badKeyword.errors.join(' '), /clipPath\.position\.x\.keyword must be one of left\|right\|top\|bottom\|center/);

  const badOffsetUnit = validateClipPathRecord(
    circleAt({ x: { type: 'offset', keyword: 'left', offset: LEN(0, 'zz') }, y: KW('top') }),
    { strict: true },
  );
  assert.equal(badOffsetUnit.ok, false, 'offset length unit checked');
  assert.match(badOffsetUnit.errors.join(' '), /clipPath\.position\.x\.offset\.unit must be one of/);

  const badOffsetType = validateClipPathRecord(
    circleAt({ x: { type: 'offset', keyword: 'left', offset: KW('center') }, y: KW('top') }),
    { strict: true },
  );
  assert.equal(badOffsetType.ok, false, 'offset payload must be a length object');
  assert.match(badOffsetType.errors.join(' '), /clipPath\.position\.x\.offset\.type must be 'length'/);

  const missingOffset = validateClipPathRecord(
    circleAt({ x: { type: 'offset', keyword: 'left' }, y: KW('top') }),
    { strict: true },
  );
  assert.equal(missingOffset.ok, false, 'offset field required');
  assert.match(missingOffset.errors.join(' '), /clipPath\.position\.x\.offset must be a plain/);

  const calcWithBadExpression = validateClipPathRecord(
    circleAt({ x: { type: 'offset', keyword: 'right', offset: { type: 'length', value: 0, unit: 'calc', expression: 'garbage((' } }, y: KW('top') }),
    { strict: true },
  );
  assert.equal(calcWithBadExpression.ok, false, 'offset calc expression validated');
  assert.match(calcWithBadExpression.errors.join(' '), /clipPath\.position\.x\.offset\.expression/);

  const extraOnOffset = { ...goodOffset, extra: 1 };
  assert.equal(validateClipPathRecord(circleAt({ x: extraOnOffset, y: KW('bottom') }), { strict: true }).ok, false, 'strict closes offset fields');
  assert.equal(validateClipPathRecord(circleAt({ x: extraOnOffset, y: KW('bottom') })).ok, true, 'non-strict tolerates stray offset field');
});
