// M184: kernel-resolver side-table decode for linear (unit 8) calc lengths.
//
// The Rust style kernel emits percentage-bearing affine calc() values as a
// `linear` side-row length `{ unit: 8, value: pctCoefficient, pxTerm }`
// (style-side-tables-core.mjs SIDE_V2_UNIT.linear). kernel-resolver.mjs
// decoded only px/%/em/rem/vw/vh/ch, so every unit-8 row collapsed to null:
// - clip-path polygon/inset/circle/ellipse calc coordinates lost their point;
// - transform-origin calc axes became null instead of the token string the
//   BoxExtras strict validator and computed-style consumers expect.
// This suite pins the decoded shapes against the real dist-v5 unified core.
//
// Parity limit (Rust-side, out of this JS scope): non-affine piecewise math
// with mixed %/px branches (clamp(10px,50%,100px), min(10px,50%)) fails in
// the kernel emitter's calc_length_or_linear as typed row error 1
// (NON_REPRESENTABLE). The resolver must keep failing closed on it rather
// than fabricating a value; the pure-unit / affine forms below resolve.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { doc, el } from './helpers.mjs';
import { validateBoxExtrasRecord } from '../../src/air-contracts/side-records.mjs';
import { STYLE_KERNEL_RESOLVER_ERROR } from '../../src/air-style/kernel-common.mjs';
import { SIDE_V2_UNIT } from '../../src/air-contracts/style-side-tables-core.mjs';

const VP = { width: 1000, height: 800 };

const POLYGON_CALC = 'polygon(0 0, 100% calc(100% - 14px), 0 100%)';
const ORIGIN_CALC = 'calc(100% - 10px) 50%';

function resolveOne(declarations) {
  const harness = createKernelTestHarness([{ selector: '.x', declarations }]);
  const node = el('div', { className: 'x' });
  try {
    harness.resolveTree(doc([node]), { viewport: VP });
    return {
      box: harness.getComputedBox(node),
      tables: harness.getStyleRecordV2SideTables(node),
    };
  } finally {
    harness.dispose();
  }
}

test('M184 clip-path calc point decodes from the linear side row and strict-validates', () => {
  const { box, tables } = resolveOne({ 'clip-path': POLYGON_CALC });

  // Raw side row carries the decomposed linear length (pct coefficient + px).
  const row = tables.clipShapes[0];
  assert.deepEqual(row.points[1].y, {
    value: 100,
    unit: SIDE_V2_UNIT.linear,
    pxTerm: -14,
  });

  // getComputedBox decodes it to the strict BoxExtras calc-length shape.
  assert.deepEqual(box.clipPath.points[1], {
    x: { type: 'length', value: 100, unit: '%' },
    y: { type: 'length', value: 0, unit: 'calc', expression: 'calc(100% - 14px)' },
  });
  assert.equal(box.clipPath.points[1].y.unit, 'calc');
  assert.equal(box.clipPath.points[1].y.expression, 'calc(100% - 14px)');
  assert.equal(box.clipPath.points[1].y.value, 0);

  const strict = validateBoxExtrasRecord({ clipPath: box.clipPath }, { strict: true });
  assert.deepEqual(strict, { ok: true, errors: [] });
});

test('M184 clip-path calc radius/inset/position decode from linear rows and strict-validate', () => {
  const circle = resolveOne({ 'clip-path': 'circle(calc(50% - 10px) at 50% 50%)' });
  assert.deepEqual(circle.box.clipPath.radius, {
    type: 'length',
    value: 0,
    unit: 'calc',
    expression: 'calc(50% - 10px)',
  });
  assert.deepEqual(
    validateBoxExtrasRecord({ clipPath: circle.box.clipPath }, { strict: true }),
    { ok: true, errors: [] },
  );

  const inset = resolveOne({ 'clip-path': 'inset(10% calc(20% + 5px))' });
  assert.deepEqual(inset.box.clipPath.right, {
    type: 'length',
    value: 0,
    unit: 'calc',
    expression: 'calc(20% + 5px)',
  });
  assert.deepEqual(
    validateBoxExtrasRecord({ clipPath: inset.box.clipPath }, { strict: true }),
    { ok: true, errors: [] },
  );
});

test('M184 transform-origin calc axis decodes to a token string and strict-validates', () => {
  const { box, tables } = resolveOne({ 'transform-origin': ORIGIN_CALC });

  const row = tables.transforms[0];
  assert.deepEqual(row.originX, { value: 100, unit: SIDE_V2_UNIT.linear, pxTerm: -10 });
  assert.deepEqual(row.originY, { value: 50, unit: SIDE_V2_UNIT.percent });

  assert.deepEqual(box.transformOrigin, {
    x: 'calc(100% - 10px)',
    y: '50%',
    z: null,
  });
  assert.deepEqual(
    validateBoxExtrasRecord({ transformOrigin: box.transformOrigin }, { strict: true }),
    { ok: true, errors: [] },
  );
});

test('M184 transform-origin both axes calc and negative pxTerm decode', () => {
  const both = resolveOne({ 'transform-origin': 'calc(100% - 10px) calc(50% + 2px)' });
  assert.deepEqual(both.box.transformOrigin, {
    x: 'calc(100% - 10px)',
    y: 'calc(50% + 2px)',
    z: null,
  });
  assert.deepEqual(
    validateBoxExtrasRecord({ transformOrigin: both.box.transformOrigin }, { strict: true }),
    { ok: true, errors: [] },
  );

  const positive = resolveOne({ 'transform-origin': 'calc(10% + 2px) 20%' });
  assert.deepEqual(positive.box.transformOrigin, {
    x: 'calc(10% + 2px)',
    y: '20%',
    z: null,
  });
  assert.deepEqual(
    validateBoxExtrasRecord({ transformOrigin: positive.box.transformOrigin }, { strict: true }),
    { ok: true, errors: [] },
  );
});

test('M184 pure-unit clamp()/min() resolve to plain lengths and strict-validate', () => {
  const clampPx = resolveOne({ 'transform-origin': 'clamp(10px,20px,30px) 50%' });
  assert.deepEqual(clampPx.box.transformOrigin, { x: '20px', y: '50%', z: null });
  assert.deepEqual(
    validateBoxExtrasRecord({ transformOrigin: clampPx.box.transformOrigin }, { strict: true }),
    { ok: true, errors: [] },
  );

  const minPct = resolveOne({ 'transform-origin': 'min(50%, 100%) 50%' });
  assert.deepEqual(minPct.box.transformOrigin, { x: '50%', y: '50%', z: null });
});

test('M184 non-polygon clip shapes omit fillRule (producer shape) and strict-validate', () => {
  const circle = resolveOne({ 'clip-path': 'circle(calc(50% - 10px))' });
  assert.equal('fillRule' in circle.box.clipPath, false, 'circle carries no fillRule field');
  assert.deepEqual(
    validateBoxExtrasRecord({ clipPath: circle.box.clipPath }, { strict: true }),
    { ok: true, errors: [] },
  );

  const inset = resolveOne({ 'clip-path': 'inset(1px 2px 3px 4px)' });
  assert.equal('fillRule' in inset.box.clipPath, false, 'inset carries no fillRule field');
  assert.deepEqual(
    validateBoxExtrasRecord({ clipPath: inset.box.clipPath }, { strict: true }),
    { ok: true, errors: [] },
  );

  const ellipse = resolveOne({ 'clip-path': 'ellipse(calc(50% - 5px) calc(30% + 2px) at 25% 50%)' });
  assert.equal('fillRule' in ellipse.box.clipPath, false, 'ellipse carries no fillRule field');
  assert.deepEqual(ellipse.box.clipPath.radiusX, {
    type: 'length',
    value: 0,
    unit: 'calc',
    expression: 'calc(50% - 5px)',
  });
  assert.deepEqual(ellipse.box.clipPath.radiusY, {
    type: 'length',
    value: 0,
    unit: 'calc',
    expression: 'calc(30% + 2px)',
  });
  assert.deepEqual(
    validateBoxExtrasRecord({ clipPath: ellipse.box.clipPath }, { strict: true }),
    { ok: true, errors: [] },
  );

  const polygon = resolveOne({ 'clip-path': 'polygon(evenodd, 0 0, 100% 0, 0 100%)' });
  assert.equal(polygon.box.clipPath.fillRule, 'evenodd');
});

test('M184 shared sideLengthCss decode also restores object-position and gradient centers', () => {
  const objPos = resolveOne({ 'object-position': 'calc(10% + 5px) 25%' });
  assert.equal(objPos.box.objectPosition, 'calc(10% + 5px) 25%');
  assert.deepEqual(
    validateBoxExtrasRecord({ objectPosition: objPos.box.objectPosition }, { strict: true }),
    { ok: true, errors: [] },
  );

  const harness = createKernelTestHarness([{
    selector: '.g',
    declarations: { 'background-image': 'radial-gradient(circle at calc(10% + 2px) 20%, red, blue)' },
  }]);
  const node = el('div', { className: 'g' });
  try {
    harness.resolveTree(doc([node]), { viewport: VP });
    const layers = harness.getBackgroundLayers(node);
    assert.equal(layers[0].gradient.descriptor, 'circle at calc(10% + 2px) 20%');
  } finally {
    harness.dispose();
  }
});

test('M184 negative control: malformed declarations never fabricate a length', () => {
  const badClip = resolveOne({ 'clip-path': 'polygon(0 0, 100% calc(bogus), 0 100%)' });
  assert.equal(badClip.box.clipPath, null);
  assert.equal(badClip.tables.clipShapes.length, 0);

  const badOrigin = resolveOne({ 'transform-origin': 'bogus' });
  assert.equal(badOrigin.box.transformOrigin, null);
  assert.equal(badOrigin.tables.transforms.length, 0);

  // A row that decodes to a non-representable shape is still rejected by the
  // strict validator (no silent repair in the decoder).
  const forged = {
    clipPath: {
      type: 'polygon',
      fillRule: 'nonzero',
      points: [
        { x: { type: 'length', value: 0, unit: 'px' }, y: { type: 'length', value: 0, unit: 'px' } },
        { x: { type: 'length', value: 0, unit: 'calc', expression: 'calc(bogus)' }, y: { type: 'length', value: 0, unit: 'px' } },
        { x: { type: 'length', value: 0, unit: 'px' }, y: { type: 'length', value: 100, unit: '%' } },
      ],
    },
  };
  assert.equal(validateBoxExtrasRecord(forged, { strict: true }).ok, false);
});

test('M184 parity limit: mixed %/px clamp()/min() stays a typed kernel error', () => {
  for (const css of ['clamp(10px,50%,100px) 50%', 'min(10px,50%) 50%']) {
    const harness = createKernelTestHarness([{ selector: '.x', declarations: { 'transform-origin': css } }]);
    const node = el('div', { className: 'x' });
    try {
      assert.throws(
        () => harness.resolveTree(doc([node]), { viewport: VP }),
        (err) => err.code === STYLE_KERNEL_RESOLVER_ERROR.NODE_NON_REPRESENTABLE,
        `${css} must fail closed with NODE_NON_REPRESENTABLE`,
      );
    } finally {
      harness.dispose();
    }
  }
});
