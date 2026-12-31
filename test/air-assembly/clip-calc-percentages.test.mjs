// M1026: calc()/min()/max() and mixed %/px lengths inside clip-path shapes
// evaluate against the reference box when geometry is known.
//
// The concrete game evidence is clash-royale game.css: `.brand-title` uses
// `polygon(0 0, 100% 0, 100% calc(100% - 10px), calc(100% - 10px) 100%, 0 100%)`
// and `.menu-btn.battle-cta` uses the 14px chamfer variant; M1000/M962 observed
// the chamfer geometry differing. The remaining gap this mission closes is
// `inset(... round <percentage>)`: a single radius list (no `/` pair) must
// resolve horizontal radii against the width and vertical radii against the
// height (CSS Backgrounds per-axis percentages, mirroring the value core
// kernel `resolveClipPath` pinned by M770), instead of leaving `vertical`
// null so downstream code reuses the width-axis values for both axes.
//
// Mutation teeth: dropping the height-axis re-resolution in resolveInset
// turns the single-list percentage tests red; resolving circle % against
// width instead of sqrt(w^2+h^2)/sqrt(2) turns the circle tests red;
// resolving ellipse % against a shared axis turns the ellipse tests red;
// weakening the fail-closed nulls turns the invalid tests red.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  attachResolvedClipPath,
  clipShapeContainsPoint,
  parseBasicClipPath,
  resolveClipPathForBox,
  resolveClipPathString,
} from '../../src/air-assembly/clip-path.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)))),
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
const styleResolveClipPath = (shape, box) => (box && typeof box === 'object' ? adapter.resolveClipPath(shape, box) : null);

const BOX = { x: 10, y: 20, w: 200, h: 100 };
const CTX = { fontSize: 20, rootFontSize: 16, viewport: { width: 1000, height: 1000 } };
const STYLE_BOX = { width: 200, height: 100, parentFontSize: 20, rootFontSize: 16, viewport: { width: 1000, height: 1000 } };

function close(actual, expected, label) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: ${actual} ~= ${expected}`);
}

function len(value, unit = 'px', extra = {}) {
  return { type: 'length', value, unit, ...extra };
}

// ---------------------------------------------------------------------------
// polygon(): the clash-royale chamfer declarations resolve per axis
// ---------------------------------------------------------------------------

test('M1026 battle-cta 14px chamfer polygon resolves to concrete points', () => {
  const resolved = resolveClipPathString(
    'polygon(14px 0, 100% 0, 100% calc(100% - 14px), calc(100% - 14px) 100%, 0 100%, 0 14px)',
    BOX,
    CTX,
  );
  assert.ok(resolved, 'calc chamfer polygon must resolve');
  assert.equal(resolved.type, 'polygon');
  assert.equal(resolved.fillRule, 'nonzero');
  // x % against width 200, y % against height 100; origin (10, 20) included.
  assert.deepEqual(resolved.points, [
    { x: 24, y: 20 },
    { x: 210, y: 20 },
    { x: 210, y: 106 },
    { x: 196, y: 120 },
    { x: 10, y: 120 },
    { x: 10, y: 34 },
  ]);
  // The cut-off chamfer corner is outside, the retained body is inside.
  assert.equal(clipShapeContainsPoint(resolved, 205, 115), false, 'point past the chamfer edge');
  assert.equal(clipShapeContainsPoint(resolved, 205, 100), true, 'point above the chamfer edge');
  assert.equal(clipShapeContainsPoint(resolved, 30, 30), true, 'body below the top chamfer');
  assert.equal(clipShapeContainsPoint(resolved, 12, 22), false, 'cut off by the top-left chamfer edge');
});

test('M1026 brand-title 10px chamfer polygon resolves per axis', () => {
  const resolved = resolveClipPathString(
    'polygon(0 0, 100% 0, 100% calc(100% - 10px), calc(100% - 10px) 100%, 0 100%)',
    BOX,
    CTX,
  );
  assert.ok(resolved);
  assert.deepEqual(resolved.points, [
    { x: 10, y: 20 },
    { x: 210, y: 20 },
    { x: 210, y: 110 },
    { x: 200, y: 120 },
    { x: 10, y: 120 },
  ]);
});

test('M1026 polygon calc() respects precedence, parentheses and nested min/max expressions', () => {
  const resolved = resolveClipPathString(
    'polygon(0 0, calc(100% - 10px * 2) calc((100% - 14px) / 2), calc(100% - min(12px, 5%)) 100%)',
    BOX,
    CTX,
  );
  assert.ok(resolved);
  // x: 200 - 10*2 = 180 -> 190. y: (100 - 14)/2 = 43 -> 63.
  // third x: 200 - min(12px, 5% of 200 = 10) = 190 -> 200.
  assert.deepEqual(resolved.points, [
    { x: 10, y: 20 },
    { x: 190, y: 63 },
    { x: 200, y: 120 },
  ]);

  const functions = resolveClipPathString(
    'polygon(clamp(10px, 50%, 40px) 0, min(100%, 30px) max(10px, 20%), 0 100%)',
    BOX,
    CTX,
  );
  assert.ok(functions);
  assert.deepEqual(functions.points, [
    { x: 50, y: 20 },
    { x: 40, y: 40 },
    { x: 10, y: 120 },
  ]);

  const emRem = resolveClipPathString('polygon(0 0, calc(100% - 14px - 2em) 1rem, 0 100%)', BOX, CTX);
  assert.ok(emRem);
  // fontSize 20: 200 - 14 - 40 = 146 -> 156; y: 1rem = 16 -> 36.
  assert.deepEqual(emRem.points[1], { x: 156, y: 36 });
});

// ---------------------------------------------------------------------------
// circle()/ellipse(): percentage radii resolve per spec
// ---------------------------------------------------------------------------

test('M1026 circle(50%) resolves against sqrt((w^2+h^2)/2), calc() keeps mixed units', () => {
  const half = resolveClipPathString('circle(50% at 50% 50%)', BOX, CTX);
  assert.ok(half);
  assert.deepEqual(half.center, { x: 110, y: 70 });
  close(half.radius, 0.5 * (Math.hypot(200, 100) / Math.SQRT2), 'circle 50% diagonal radius');
  // The diagonal reference (≈158.11) differs from both axes, so a width- or
  // height-based resolution would land observably elsewhere.
  assert.ok(Math.abs(half.radius - 100) > 1, 'not width-based');
  assert.ok(Math.abs(half.radius - 50) > 1, 'not height-based');

  const calc = resolveClipPathString('circle(calc(50% - 10px) at calc(50% - 5px) calc(50% + 5px))', BOX, CTX);
  assert.ok(calc);
  assert.deepEqual(calc.center, { x: 105, y: 75 });
  close(calc.radius, 0.5 * (Math.hypot(200, 100) / Math.SQRT2) - 10, 'circle calc radius');

  const minRadius = resolveClipPathString('circle(min(50%, 40px) at center)', BOX, CTX);
  assert.ok(minRadius);
  assert.equal(minRadius.radius, 40, 'min() picks the px arm against the diagonal base');
});

test('M1026 ellipse radii resolve % against width/height respectively, calc() per axis', () => {
  const pct = resolveClipPathString('ellipse(50% 25% at 50% 50%)', BOX, CTX);
  assert.ok(pct);
  assert.deepEqual(pct.center, { x: 110, y: 70 });
  assert.equal(pct.radiusX, 100, '50% of width 200');
  assert.equal(pct.radiusY, 25, '25% of height 100');

  const calc = resolveClipPathString('ellipse(calc(50% - 5px) calc(25% + 2px) at 50% 50%)', BOX, CTX);
  assert.ok(calc);
  assert.equal(calc.radiusX, 95);
  assert.equal(calc.radiusY, 27);

  const functions = resolveClipPathString('ellipse(min(50%, 80px) max(10px, 20%) at 50% 50%)', BOX, CTX);
  assert.ok(functions);
  assert.equal(functions.radiusX, 80, 'min(50% of 200, 80px)');
  assert.equal(functions.radiusY, 20, 'max(10px, 20% of 100)');
});

// ---------------------------------------------------------------------------
// inset round: single percentage list resolves per axis (the M1026 gap)
// ---------------------------------------------------------------------------

test('M1026 inset single-list % round resolves vertical radii against height', () => {
  const resolved = resolveClipPathString('inset(10px round 10%)', BOX, CTX);
  assert.ok(resolved);
  assert.deepEqual(resolved.rect, { x: 20, y: 30, w: 180, h: 80 });
  assert.deepEqual(
    resolved.round,
    { horizontal: [20, 20, 20, 20], vertical: [10, 10, 10, 10] },
    '10% against width 200 horizontally, against height 100 vertically',
  );
  const oracle = styleResolveClipPath(parseClipPath('inset(10px round 10%)'), STYLE_BOX);
  assert.deepEqual(resolved.round.horizontal, oracle.round.horizontal, 'matches the air-style oracle');
  assert.deepEqual(resolved.round.vertical, oracle.round.vertical, 'matches the air-style oracle');

  const mixed = resolveClipPathString('inset(10px round 10% 5px)', BOX, CTX);
  assert.ok(mixed);
  assert.deepEqual(mixed.round.horizontal, [20, 5, 20, 5]);
  assert.deepEqual(mixed.round.vertical, [10, 5, 10, 5], 'px arm is axis-independent, % arm is not');

  const four = resolveClipPathString('inset(10px round 10% 20% 30% 40%)', BOX, CTX);
  assert.ok(four);
  assert.deepEqual(four.round.horizontal, [20, 40, 60, 80]);
  assert.deepEqual(four.round.vertical, [10, 20, 30, 40]);
});

test('M1026 inset single-list round calc()/min()/max() radii resolve per axis', () => {
  const calc = resolveClipPathString('inset(10px round calc(10% + 2px))', BOX, CTX);
  assert.ok(calc);
  assert.deepEqual(calc.round.horizontal, [22, 22, 22, 22]);
  assert.deepEqual(calc.round.vertical, [12, 12, 12, 12]);

  const minmax = resolveClipPathString('inset(10px round min(10%, 30px) max(5%, 12px))', BOX, CTX);
  assert.ok(minmax);
  assert.deepEqual(minmax.round.horizontal, [20, 12, 20, 12]);
  assert.deepEqual(minmax.round.vertical, [10, 12, 10, 12]);

  // Negative-evaluating calc radii still clamp to 0 on both axes (M775
  // contract) instead of failing the whole inset closed.
  const negative = resolveClipPathString('inset(10px round calc(10% - 2000px))', BOX, CTX);
  assert.ok(negative);
  assert.deepEqual(negative.round, { horizontal: [0, 0, 0, 0], vertical: null });
});

test('M1026 inset(0 round 50%) is the axis-correct half-size ellipse corner', () => {
  const resolved = resolveClipPathString('inset(0 round 50%)', BOX, CTX);
  assert.ok(resolved);
  assert.deepEqual(resolved.rect, { x: 10, y: 20, w: 200, h: 100 });
  assert.deepEqual(resolved.round, { horizontal: [100, 100, 100, 100], vertical: [50, 50, 50, 50] });
  // (40, 40) sits inside the top-left elliptical corner only when the
  // vertical radius is 50 (height-based): reusing the horizontal 100 for
  // the y axis would report it outside.
  assert.equal(clipShapeContainsPoint(resolved, 40, 40), true, 'inside the elliptical corner');
  assert.equal(clipShapeContainsPoint(resolved, 15, 25), false, 'past the elliptical corner arc');
});

test('M1026 inset round corner-overlap scaling sees the height-axis radii', () => {
  // 60% single-list: horizontal 120 vs width 200 fits pairwise (240 > 200
  // scales by 5/6), vertical 60 vs height 100 scales by 5/6 too, leaving the
  // full-box radii at exactly half the box on both axes.
  const resolved = resolveClipPathString('inset(0 round 60%)', BOX, CTX);
  assert.ok(resolved);
  assert.deepEqual(resolved.round.horizontal, [100, 100, 100, 100]);
  assert.deepEqual(resolved.round.vertical, [50, 50, 50, 50]);
});

test('M1026 inset explicit slash round keeps its authored groups', () => {
  const slash = resolveClipPathString('inset(10px round 10% / 20%)', BOX, CTX);
  assert.ok(slash);
  assert.deepEqual(slash.round.horizontal, [20, 20, 20, 20]);
  assert.deepEqual(slash.round.vertical, [20, 20, 20, 20], '20% of height 100');

  const pair = resolveClipPathString('inset(10px round 10% 5px / 20% 8px)', BOX, CTX);
  assert.ok(pair);
  assert.deepEqual(pair.round.horizontal, [20, 5, 20, 5]);
  assert.deepEqual(pair.round.vertical, [20, 8, 20, 8]);
});

test('M1026 length-only / square / zero single-list rounds keep the legacy vertical:null shape', () => {
  const px = resolveClipPathString('inset(10px round 4px)', BOX, CTX);
  assert.ok(px);
  assert.deepEqual(px.round, { horizontal: [4, 4, 4, 4], vertical: null });

  const calcPx = resolveClipPathString('inset(10px round calc(5px + 1px))', BOX, CTX);
  assert.ok(calcPx);
  assert.deepEqual(calcPx.round, { horizontal: [6, 6, 6, 6], vertical: null });

  const square = resolveClipPathString('inset(0 round 10%)', { x: 0, y: 0, w: 100, h: 100 }, CTX);
  assert.ok(square);
  assert.deepEqual(square.round, { horizontal: [10, 10, 10, 10], vertical: null }, 'coinciding axes keep null');

  const zero = resolveClipPathString('inset(10px round 0%)', BOX, CTX);
  assert.ok(zero);
  assert.deepEqual(zero.round, { horizontal: [0, 0, 0, 0], vertical: null });
});

test('M1026 rect()/xywh() single-list % round resolves per axis like inset()', () => {
  const rect = resolveClipPathString('rect(10px 100px 50px 10px round 10%)', BOX, CTX);
  assert.ok(rect);
  assert.deepEqual(rect.rect, { x: 20, y: 30, w: 90, h: 40 });
  assert.deepEqual(rect.round.horizontal, [20, 20, 20, 20]);
  assert.deepEqual(rect.round.vertical, [10, 10, 10, 10]);

  const xywh = resolveClipPathString('xywh(10px 10px 50px 50px round 10%)', BOX, CTX);
  assert.ok(xywh);
  assert.deepEqual(xywh.rect, { x: 20, y: 30, w: 50, h: 50 });
  assert.deepEqual(xywh.round.horizontal, [20, 20, 20, 20]);
  assert.deepEqual(xywh.round.vertical, [10, 10, 10, 10]);
});

// ---------------------------------------------------------------------------
// Symbolic parse cache stays backward-compatible (additive resolution only)
// ---------------------------------------------------------------------------

test('M1026 parseBasicClipPath keeps calc/% tokens symbolic (cache shape unchanged)', () => {
  const poly = parseBasicClipPath('polygon(0 0, 100% calc(100% - 14px), 0 100%)');
  assert.ok(poly);
  assert.deepEqual(poly.points[1].x, len(100, '%'));
  assert.deepEqual(poly.points[1].y, len(0, 'calc', { expression: 'calc(100% - 14px)' }));

  const inset = parseBasicClipPath('inset(10px round 10%)');
  assert.ok(inset);
  assert.deepEqual(
    inset.round,
    { horizontal: [len(10, '%'), len(10, '%'), len(10, '%'), len(10, '%')], vertical: null },
    'parse output is untouched: one authored list, vertical null',
  );

  const circle = parseBasicClipPath('circle(50% at 50% 50%)');
  assert.deepEqual(circle.radius, len(50, '%'));
});

// ---------------------------------------------------------------------------
// Invalid / unresolvable input fails closed to null (symbolic preserved)
// ---------------------------------------------------------------------------

test('M1026 malformed calc() and bad round radii fail closed', () => {
  assert.equal(parseBasicClipPath('polygon(0 0, 100% calc(100% - ), 0 100%)'), null);
  assert.equal(parseBasicClipPath('inset(10px round)'), null);
  assert.equal(resolveClipPathString('polygon(0 0, bogus, 0 100%)', BOX, CTX), null);
  assert.equal(resolveClipPathString('circle(calc(50% + ) at center)', BOX, CTX), null);

  const badPoint = {
    type: 'polygon',
    points: [
      { x: len(0, 'calc', { expression: 'calc(100% - )' }), y: len(0) },
      { x: len(0), y: len(0) },
      { x: len(0), y: len(0) },
    ],
  };
  assert.equal(resolveClipPathForBox(badPoint, BOX, CTX), null, 'malformed calc expression');

  const missingExpr = {
    type: 'polygon',
    points: [
      { x: { type: 'length', value: 0, unit: 'calc' }, y: len(0) },
      { x: len(0), y: len(0) },
      { x: len(0), y: len(0) },
    ],
  };
  assert.equal(resolveClipPathForBox(missingExpr, BOX, CTX), null, 'calc record without expression');

  const badRound = {
    type: 'inset',
    top: len(10), right: len(10), bottom: len(10), left: len(10),
    round: { horizontal: [len(0, 'calc', { expression: 'calc(10% + )' })], vertical: null },
  };
  assert.equal(resolveClipPathForBox(badRound, BOX, CTX), null, 'one bad round radius fails the whole inset');

  const wrongAxisList = resolveClipPathString('inset(10px round 10%)', BOX, CTX);
  assert.ok(wrongAxisList, 'valid % round still resolves after the failures above');
});

test('M1026 attachResolvedClipPath attaches % round geometry and leaves failures unchanged', () => {
  const extras = { clipPath: parseClipPath('inset(10px round 10%)') };
  const attached = attachResolvedClipPath(extras, BOX, CTX);
  assert.notEqual(attached, extras);
  assert.equal(attached.clipPath, extras.clipPath, 'symbolic clip preserved verbatim');
  assert.deepEqual(attached.resolvedClipPath.round.horizontal, [20, 20, 20, 20]);
  assert.deepEqual(attached.resolvedClipPath.round.vertical, [10, 10, 10, 10]);
  assert.equal('resolvedClipPath' in extras, false, 'input never mutated');

  const badExtras = {
    clipPath: {
      type: 'inset',
      top: len(10), right: len(10), bottom: len(10), left: len(10),
      round: { horizontal: [len(0, 'calc', { expression: 'calc(10% + )' })], vertical: null },
    },
  };
  assert.equal(attachResolvedClipPath(badExtras, BOX, CTX), badExtras, 'unresolvable record returned by reference');
});
