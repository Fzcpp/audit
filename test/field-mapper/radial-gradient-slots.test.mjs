// M1255: radial-gradient slot encoding in the field-mapper (legacy slot
// compiler) path. Consumer contract (docs/03 §3.4 + prototypes/batch/param-table.mjs):
// rowKind 0x01 (linear) 6..7=dir, 8=len, 9..10=originOffset, 11=repeat, stops in px;
// rowKind 0x02 (radial) 6..7=center (normalized), 8..9=radii (px), 10=originOffsetY
// slot reused (0), 11=repeat (normalized), 12=stopCount, stops 13.. [r,g,b,a,pos]
// with pos = normalized elliptical distance t (percent exact; px pre-divided by rx).
// PRIM_MODE.GRADIENT (2) at V_PRIM_PARAM + paramRow at V_PARAM_ROW is shared.
// R1 (rev-radial-slots-m1255 P2-1/P2-2/P2-3): prototype shaders still read 0x02 as
// linear, so style-to-slots only emits radial rows behind
// ctx.gradientConsumerSupportsRadial; field-mapper decodeGradientRow dispatches
// 0x02 to the radial decoder; currentColor-first stops defer via needsCurrentColor.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseRadialGradient,
  parseLinearGradient,
  parseGradient,
  packGradientRow,
  radialGradientSpec,
  encodeRadialGradientRow,
  decodeRadialGradientRow,
  decodeGradientRow,
  GradientParamTable,
} from '../../src/field-mapper/gradient-params.mjs';
import {
  PARAM_ROW_FLOATS,
  PARAM_ROW_KIND,
  GRADIENT_SLOTS,
} from '../../prototypes/batch/param-table.mjs';
import { compileStyleDelta } from '../../src/field-mapper/style-to-slots.mjs';
import { V_PRIM_PARAM, V_PARAM_ROW, PRIM_MODE } from '../../src/field-mapper/vec-layout.mjs';

test('parseRadialGradient: ellipse at 50% 45%, transparent -> rgba stops/pos preserved', () => {
  const p = parseRadialGradient('radial-gradient(ellipse at 50% 45%, transparent 42%, rgba(4, 8, 13, 0.62) 100%)');
  assert.equal(p.type, 'radial-gradient');
  assert.equal(p.shape, 'ellipse');
  assert.equal(p.repeating, false);
  assert.equal(p.stops.length, 2);
  assert.deepEqual(p.stops[0].color, [0, 0, 0, 0]);
  assert.deepEqual(p.stops[1].color, [4 / 255, 8 / 255, 13 / 255, 0.62]);
  // position normalized fractions
  assert.ok(Math.abs(p.center[0] - 0.5) < 1e-12);
  assert.ok(Math.abs(p.center[1] - 0.45) < 1e-12);
});

test('parseRadialGradient: circle at center, #fff 0% #000 100%', () => {
  const p = parseRadialGradient('radial-gradient(circle at center, #fff 0%, #000 100%)');
  assert.equal(p.shape, 'circle');
  assert.deepEqual(p.center, [0.5, 0.5]);
  assert.deepEqual(p.stops[0].color, [1, 1, 1, 1]);
  assert.deepEqual(p.stops[1].color, [0, 0, 0, 1]);
});

test('parseRadialGradient: position keywords left top / right bottom, px lengths', () => {
  const p = parseRadialGradient('radial-gradient(circle at left top, red, blue)');
  assert.deepEqual(p.center, [0, 0]);
  const q = parseRadialGradient('radial-gradient(ellipse at right bottom, red, blue)');
  assert.deepEqual(q.center, [1, 1]);
  const r = parseRadialGradient('radial-gradient(circle at 25% 75%, red, blue)');
  assert.deepEqual(r.center, [0.25, 0.75]);
  // px position resolves against box in spec step; parse keeps px token
  const px = parseRadialGradient('radial-gradient(circle at 10px 20px, red, blue)');
  assert.equal(px.centerPx[0], 10);
  assert.equal(px.centerPx[1], 20);
});

test('parseRadialGradient: explicit radii and extent keywords', () => {
  const p = parseRadialGradient('radial-gradient(circle 40px at center, red, blue)');
  assert.equal(p.shape, 'circle');
  assert.equal(p.radiiPx[0], 40);
  const e = parseRadialGradient('radial-gradient(ellipse 30% 40% at 50% 50%, red, blue)');
  assert.equal(e.radiiPercent[0], 0.3);
  assert.equal(e.radiiPercent[1], 0.4);
  const f = parseRadialGradient('radial-gradient(farthest-side at left top, red, blue)');
  assert.equal(f.extent, 'farthest-side');
  const c = parseRadialGradient('radial-gradient(closest-corner at center, red, blue)');
  assert.equal(c.extent, 'closest-corner');
});

test('parseGradient dispatches radial + linear, rejects conic / invalid', () => {
  const r = parseGradient('radial-gradient(circle at center, #fff, #000)');
  assert.equal(r.type, 'radial-gradient');
  const l = parseGradient('linear-gradient(to right, red, blue)');
  assert.equal(l.type, 'linear-gradient');
  assert.equal(l.angleDeg, 90);
  assert.throws(() => parseGradient('conic-gradient(red, blue)'), /conic|unsupported/);
  assert.throws(() => parseRadialGradient('linear-gradient(red, blue)'), /radial/);
  assert.throws(() => parseRadialGradient('radial-gradient(red)'), /2/);
});

test('encodeRadialGradientRow: rowKind 0x02, center 6..7, radii 8..9, stops 13.. with alpha', () => {
  const spec = radialGradientSpec('radial-gradient(ellipse at 50% 45%, transparent 42%, rgba(4, 8, 13, 0.62) 100%)', null, { box: [200, 100] });
  const row = encodeRadialGradientRow(spec);
  assert.equal(row.length, PARAM_ROW_FLOATS);
  assert.equal(row[GRADIENT_SLOTS.rowKind], PARAM_ROW_KIND.GRADIENT_RADIAL);
  assert.equal(row[GRADIENT_SLOTS.rowKind], 0x02);
  // center is descriptor-relative [0..1]x[0..1] (documented in gradient-params)
  assert.ok(Math.abs(row[6] - 0.5) < 1e-6);
  assert.ok(Math.abs(row[7] - 0.45) < 1e-6);
  // ellipse default farthest-corner radii for 200x100 at center .5,.45:
  // rx base = max(100,100)=100, ry base = max(45,55)=55, scales hypot(dx/rx,dy/ry)
  // corners (100,45),(100,55) -> hypot(1, .818); hypot(1,1)=1.414 -> rx=141.42, ry=77.78 approx
  assert.ok(Math.abs(row[8] - 141.42135) < 0.01, `rx=${row[8]}`);
  assert.ok(Math.abs(row[9] - 77.78175) < 0.01, `ry=${row[9]}`);
  assert.equal(row[GRADIENT_SLOTS.stopCount], 2);
  const b0 = GRADIENT_SLOTS.stopBase;
  assert.equal(row[b0 + 3], 0); // transparent alpha
  assert.ok(Math.abs(row[b0 + GRADIENT_SLOTS.stopStride + 3] - 0.62) < 1e-6);
  // stop positions normalized then scaled by 1 (len slot 8 reused as rx? no:
  // radial pos = normalized fraction; check first stop 0.42, last 1)
  assert.ok(Math.abs(row[b0 + 4] - 0.42) < 1e-6);
  assert.ok(Math.abs(row[b0 + GRADIENT_SLOTS.stopStride + 4] - 1) < 1e-6);
});

test('encodeRadial: circle at center farthest-corner radius = hypot(w/2,h/2)', () => {
  const row = packGradientRow('radial-gradient(circle at center, #fff 0%, #000 100%)', null, { box: [200, 100] });
  assert.equal(row[0], 0x02);
  const exp = Math.hypot(100, 50);
  assert.ok(Math.abs(row[8] - exp) < 1e-4);
  assert.ok(Math.abs(row[9] - exp) < 1e-4);
  assert.deepEqual([row[6], row[7]], [0.5, 0.5]);
});

test('decodeRadialGradientRow round-trips encoded radial row', () => {
  const row = packGradientRow('radial-gradient(circle at center, #fff 0%, #000 100%)', null, { box: [200, 100] });
  const dec = decodeRadialGradientRow(row);
  assert.equal(dec.rowKind, 0x02);
  assert.equal(dec.stopCount, 2);
  assert.deepEqual(dec.center, [0.5, 0.5]);
  assert.deepEqual(dec.stops[0].color, [1, 1, 1, 1]);
  assert.deepEqual(dec.stops[1].color, [0, 0, 0, 1]);
});

test('repeating-radial-gradient sets repeat slot 11', () => {
  const row = packGradientRow('repeating-radial-gradient(circle at center, red 0%, blue 25%)', null, { box: [100, 100] });
  assert.equal(row[0], 0x02);
  assert.ok(Math.abs(row[11] - 0.25) < 1e-6);
});

test('px stop positions scale by radii (distance px / rx)', () => {
  // circle 40px at center on 200x100: radii=40, stop 10px -> 0.25 normalized
  const row = packGradientRow('radial-gradient(circle 40px at center, red 10px, blue 40px)', null, { box: [200, 100] });
  assert.equal(row[8], 40);
  assert.ok(Math.abs(row[GRADIENT_SLOTS.stopBase + 4] - 0.25) < 1e-6);
  assert.ok(Math.abs(row[GRADIENT_SLOTS.stopBase + GRADIENT_SLOTS.stopStride + 4] - 1) < 1e-6);
});

test('GradientParamTable interns radial css string distinctly from linear', () => {
  const table = new GradientParamTable(4);
  const a = table.intern('radial-gradient(circle at center, #fff 0%, #000 100%)', null, { box: [200, 100] });
  const b = table.intern('radial-gradient(circle at center, #fff 0%, #000 100%)', null, { box: [200, 100] });
  assert.equal(a, b);
  const c = table.intern('linear-gradient(to right, #fff, #000)', null, { box: [200, 100] });
  assert.notEqual(c, a);
  assert.equal(table.getRow(a)[0], 0x02);
  assert.equal(table.getRow(c)[0], 0x01);
});

test('compileStyleDelta: radial background-image emits GRADIENT primMode + paramRow, no defer (consumer-capable)', () => {
  const table = new GradientParamTable(4);
  const res = compileStyleDelta(
    { backgroundImage: 'radial-gradient(ellipse at 50% 45%, transparent 42%, rgba(4, 8, 13, 0.62) 100%)' },
    { gradientTable: table, box: [200, 100], ctx: { gradientConsumerSupportsRadial: true } },
  );
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  assert.equal(res.paramRows.length, 1);
  assert.equal(res.paramRows[0].paramRow, 0);
  assert.equal(res.paramRows[0].data[0], 0x02);
  assert.ok(Math.abs(res.paramRows[0].data[GRADIENT_SLOTS.stopBase + GRADIENT_SLOTS.stopStride + 3] - 0.62) < 1e-6);
  // ops: primParam=GRADIENT(2) at V_PRIM_PARAM, paramRow at V_PARAM_ROW
  const SET_F32 = 1; // verified from ir/slots below if mismatch test will show
  const prim = res.ops.find((o) => o[1] === V_PRIM_PARAM);
  const rowOp = res.ops.find((o) => o[1] === V_PARAM_ROW);
  assert.ok(prim, `ops=${JSON.stringify(res.ops)}`);
  assert.equal(prim[2], PRIM_MODE.GRADIENT);
  assert.ok(rowOp);
  assert.equal(rowOp[2], 0);
  assert.equal(res.deferredProperties.some((d) => d.property === 'background-image'), false);
  assert.ok((res.dirtyClassMask & 4) !== 0, 'FIELD dirty');
});

test('compileStyleDelta: circle at center radial also compiles (no non-linear defer)', () => {
  const table = new GradientParamTable(4);
  const res = compileStyleDelta(
    { backgroundImage: 'radial-gradient(circle at center, #fff 0%, #000 100%)' },
    { gradientTable: table, box: [200, 100], ctx: { gradientConsumerSupportsRadial: true } },
  );
  assert.equal(res.paramRows.length, 1);
  assert.equal(res.paramRows[0].data[0], 0x02);
});

test('P2-2: currentColor-first radial stops parse without ctx (needsCurrentColor parity with linear)', () => {
  const p = parseRadialGradient('radial-gradient(currentColor 0%, blue 100%)');
  assert.equal(p.stops.length, 2);
  assert.equal(p.stops[0].needsCurrentColor, true);
  assert.equal(p.stops[1].needsCurrentColor, false);
  assert.deepEqual(p.stops[1].color, [0, 0, 1, 1]);
  const q = parseRadialGradient('radial-gradient(circle at center, currentColor 0%, blue 100%)');
  assert.equal(q.shape, 'circle');
  assert.equal(q.stops.length, 2);
  assert.equal(q.stops[0].needsCurrentColor, true);
  // linear parity
  const l = parseLinearGradient('linear-gradient(currentColor 0%, blue 100%)');
  assert.equal(l.stops[0].needsCurrentColor, true);
  // with ctx.currentColor the deferred stop resolves to a concrete color
  const withCtx = parseRadialGradient('radial-gradient(currentColor 0%, blue 100%)', { currentColor: '#ff0000' });
  assert.deepEqual(withCtx.stops[0].color, [1, 0, 0, 1]);
  assert.equal(withCtx.stops[0].needsCurrentColor, false);
  // spec-build resolves once a resolver/currentColor is supplied at spec time
  const spec = radialGradientSpec('radial-gradient(currentColor 0%, blue 100%)', { currentColor: '#00ff00' }, { box: [100, 100] });
  assert.deepEqual(spec.stops[0].color, [0, 1, 0, 1]);
});

test('P2-2: regression — color-first radial gradients are never misclassified as preambles', () => {
  for (const css of [
    'radial-gradient(var(--c) 0%, blue 100%)',
    'radial-gradient(red 0%, blue 100%)',
    'radial-gradient(#fff 0%, #000 100%)',
    'radial-gradient(transparent 42%, rgba(4, 8, 13, 0.62) 100%)',
    'radial-gradient(rgb(255, 0, 0) 0%, blue 100%)',
    'radial-gradient(hsl(120, 100%, 50%) 0%, blue 100%)',
  ]) {
    const p = parseRadialGradient(css, { vars: { '--c': '#00ff00' } });
    assert.equal(p.stops.length, 2, css);
    assert.equal(p.shape, 'ellipse', css);
  }
  // genuine preambles still detected
  assert.equal(parseRadialGradient('radial-gradient(circle, red, blue)').shape, 'circle');
  assert.equal(parseRadialGradient('radial-gradient(50% at center, red, blue)').stops.length, 2);
});

test('P2-1: field-mapper decodeGradientRow dispatches radial rows (0x02) and keeps linear (0x01) intact', () => {
  const radialRow = packGradientRow('radial-gradient(circle at center, #fff 0%, #000 100%)', null, { box: [200, 100] });
  const dec = decodeGradientRow(radialRow);
  assert.equal(dec.rowKind, PARAM_ROW_KIND.GRADIENT_RADIAL);
  assert.deepEqual(dec.center, [0.5, 0.5]);
  assert.ok(Math.abs(dec.radii[0] - Math.hypot(100, 50)) < 1e-4);
  assert.equal(dec.stopCount, 2);
  assert.deepEqual(dec.stops[0].color, [1, 1, 1, 1]);
  // linear still decodes via the prototype path with dir/len intact
  const linearRow = packGradientRow('linear-gradient(to right, #fff, #000)', null, { box: [200, 100] });
  const ldec = decodeGradientRow(linearRow);
  assert.equal(ldec.rowKind, PARAM_ROW_KIND.GRADIENT_LINEAR);
  assert.deepEqual(ldec.dir, [1, 0]);
  assert.equal(ldec.stopCount, 2);
});

test('P2-1: compileStyleDelta defers radial by default, emits only with consumer-capable ctx; linear unaffected', () => {
  const css = 'radial-gradient(ellipse at 50% 45%, transparent 42%, rgba(4, 8, 13, 0.62) 100%)';
  // default: no flag -> defer, no paramRow, no GRADIENT prim write, no error
  const table = new GradientParamTable(4);
  const res = compileStyleDelta({ backgroundImage: css }, { gradientTable: table, box: [200, 100] });
  assert.equal(res.errors.length, 0);
  assert.equal(res.paramRows.length, 0);
  assert.equal(table.size, 0);
  const defer = res.deferredProperties.find((d) => d.property === 'background-image');
  assert.ok(defer, JSON.stringify(res.deferredProperties));
  assert.match(defer.reason, /gradientConsumerSupportsRadial/);
  assert.equal(res.ops.some((o) => o[1] === V_PRIM_PARAM), false);
  // explicit false defers too
  const resFalse = compileStyleDelta({ backgroundImage: css }, { gradientTable: new GradientParamTable(4), box: [200, 100], ctx: { gradientConsumerSupportsRadial: false } });
  assert.equal(resFalse.paramRows.length, 0);
  // capable ctx emits
  const resCapable = compileStyleDelta({ backgroundImage: css }, { gradientTable: new GradientParamTable(4), box: [200, 100], ctx: { gradientConsumerSupportsRadial: true } });
  assert.equal(resCapable.paramRows.length, 1);
  assert.equal(resCapable.paramRows[0].data[0], 0x02);
  // opts-level flag also works
  const resOpts = compileStyleDelta({ backgroundImage: css }, { gradientTable: new GradientParamTable(4), box: [200, 100], gradientConsumerSupportsRadial: true });
  assert.equal(resOpts.paramRows.length, 1);
  // linear is emitted regardless of the radial flag
  const resLinear = compileStyleDelta({ backgroundImage: 'linear-gradient(to right, red, blue)' }, { gradientTable: new GradientParamTable(4), box: [200, 100] });
  assert.equal(resLinear.paramRows.length, 1);
  assert.equal(resLinear.paramRows[0].data[0], 0x01);
  // multi-layer radial still defers with the layer-table reason even when capable
  const resMulti = compileStyleDelta(
    { backgroundImage: 'radial-gradient(circle at center, red, blue), radial-gradient(circle at center, red, blue)' },
    { gradientTable: new GradientParamTable(4), box: [200, 100], ctx: { gradientConsumerSupportsRadial: true } },
  );
  assert.equal(resMulti.paramRows.length, 0);
  assert.ok(resMulti.deferredProperties.some((d) => /multi-layer/.test(d.reason)));
});

test('P2-3: ellipse px stops are documented rx-normalized t (exact for circles, percent exact for ellipses)', () => {
  // circle: px/radius exact
  const circle = radialGradientSpec('radial-gradient(circle 40px at center, red 10px, blue 40px)', null, { box: [200, 100] });
  assert.deepEqual(circle.radii, [40, 40]);
  assert.ok(Math.abs(circle.stops[0].pos - 0.25) < 1e-12);
  assert.ok(Math.abs(circle.stops[1].pos - 1) < 1e-12);
  // ellipse: px stops pre-divided by rx (documented approximation);
  // percent stops are exact normalized t regardless of axis.
  const ellipsePx = radialGradientSpec('radial-gradient(ellipse 100px 50px at center, red 50px, blue 100px)', null, { box: [200, 100] });
  assert.deepEqual(ellipsePx.radii, [100, 50]);
  assert.ok(Math.abs(ellipsePx.stops[0].pos - 0.5) < 1e-12, `pos=${ellipsePx.stops[0].pos}`);
  assert.ok(Math.abs(ellipsePx.stops[1].pos - 1) < 1e-12);
  const ellipsePct = radialGradientSpec('radial-gradient(ellipse 100px 50px at center, red 50%, blue 100%)', null, { box: [200, 100] });
  assert.ok(Math.abs(ellipsePct.stops[0].pos - 0.5) < 1e-12);
  assert.ok(Math.abs(ellipsePct.stops[1].pos - 1) < 1e-12);
  // encoded row carries the same t values (consumer treats pos as elliptical t)
  const row = packGradientRow('radial-gradient(ellipse 100px 50px at center, red 50px, blue 100px)', null, { box: [200, 100] });
  assert.ok(Math.abs(row[GRADIENT_SLOTS.stopBase + 4] - 0.5) < 1e-6);
  assert.deepEqual(decodeRadialGradientRow(row).radii, [100, 50]);
});
