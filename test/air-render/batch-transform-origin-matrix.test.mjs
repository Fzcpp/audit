import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createInstanceFields } from '../../src/air-render/batch.mjs';
import { MAIN_VERTEX_SHADER } from '../../src/air-render/shaders.mjs';

// M1392: `transform-origin` keyword/percent conversion into the packed
// `aMatLoc2.zw` origin slots, verified through the vertex shader formula
// `screen = pos.xy + origin + M*(local - origin) + t` (shaders.mjs) — i.e.
// the CSS `T(origin) * M * T(-origin)` compensation, evaluated CPU-side
// from the packed floats the shader will consume. Box: x=200 y=300 w=100
// h=40; `scaleX(0.5)` matrix is [0.5, 0, 0, 1, 0, 0].
const RECT = [200, 300, 100, 40];
const SCALEX_HALF = [0.5, 0, 0, 1, 0, 0];
const ROT90 = [0, 1, -1, 0, 0, 0]; // CSS rotate(90deg), y-down
const COLOR = [1, 1, 1, 1];

function screenPoint(fields, local) {
  const [a, b, c, d] = fields.aMatLoc1;
  const [tx, ty, ox, oy] = fields.aMatLoc2;
  const relX = local[0] - ox;
  const relY = local[1] - oy;
  return [
    RECT[0] + ox + a * relX + c * relY + tx,
    RECT[1] + oy + b * relX + d * relY + ty,
  ];
}

function fields(matrix, extra) {
  return createInstanceFields({ rect: RECT, color: COLOR, matrix, ...extra });
}

test('M1392 shader contract: vertex applies origin compensation T(o)*M*T(-o)', () => {
  assert.ok(MAIN_VERTEX_SHADER.includes('vec2 origin = aMatLoc2.zw;'));
  assert.ok(MAIN_VERTEX_SHADER.includes('vec2 rel = localPoint - origin;'));
  assert.ok(MAIN_VERTEX_SHADER.includes('vec2 screenPos = aPosSize.xy + origin + affine + aMatLoc2.xy;'));
});

test('M1392 left-anchored scaleX (boxhead .combo-bar i: origin 0 50%) keeps left edge fixed', () => {
  // Every carrier shape for the same left-center pivot must pack (0, 20).
  const carriers = [
    { transformOrigin: '0 50%' },
    { transformOrigin: '0% 50%' },
    { transformOrigin: 'left' },
    { transformOrigin: 'left center' },
    { transformOrigin: { x: '0%', y: '50%' } },
    { transformOrigin: { x: 'left', y: 'center' } },
    { transformOrigin: { x: 0, y: 20 } },
    { origin: [0, 20] },
    { origin: ['0%', '50%'] },
    { origin: ['left', 'center'] },
    { originX: 0, originY: 20 },
  ];
  for (const carrier of carriers) {
    const f = fields(SCALEX_HALF, carrier);
    assert.deepEqual(f.aMatLoc1, [0.5, 0, 0, 1], JSON.stringify(carrier));
    assert.deepEqual(f.aMatLoc2, [0, 0, 0, 20], JSON.stringify(carrier));
    // Left edge stays at x=200; right edge halves toward it: 300 -> 250.
    assert.deepEqual(screenPoint(f, [0, 20]), [200, 320], JSON.stringify(carrier));
    assert.deepEqual(screenPoint(f, [100, 20]), [250, 320], JSON.stringify(carrier));
  }
});

test('M1392 CSS-default center origin (50% 50%) scaleX moves left edge to 225, center fixed', () => {
  const carriers = [
    { transformOrigin: '50% 50%' },
    { transformOrigin: 'center' },
    { transformOrigin: { x: '50%', y: '50%', z: null } },
    { transformOrigin: { x: 'center', y: 'center' } },
    { origin: [50, 20] },
  ];
  for (const carrier of carriers) {
    const f = fields(SCALEX_HALF, carrier);
    assert.deepEqual(f.aMatLoc2, [0, 0, 50, 20], JSON.stringify(carrier));
    assert.deepEqual(screenPoint(f, [0, 20]), [225, 320], JSON.stringify(carrier));
    assert.deepEqual(screenPoint(f, [50, 20]), [250, 320], JSON.stringify(carrier));
    assert.deepEqual(screenPoint(f, [100, 20]), [275, 320], JSON.stringify(carrier));
  }
});

test('M1392 keyword pairs incl vertical-first swap: bottom center, left top, top left', () => {
  // 'bottom center' names (x=50%, y=100%) — bottom must land on y, not x.
  const bottomCenter = fields(SCALEX_HALF, { transformOrigin: 'bottom center' });
  assert.deepEqual(bottomCenter.aMatLoc2, [0, 0, 50, 40]);
  assert.deepEqual(screenPoint(bottomCenter, [50, 40]), [250, 340]);
  assert.deepEqual(screenPoint(bottomCenter, [0, 40]), [225, 340]);

  const leftTop = fields(SCALEX_HALF, { transformOrigin: 'left top' });
  assert.deepEqual(leftTop.aMatLoc2, [0, 0, 0, 0]);
  const topLeft = fields(SCALEX_HALF, { transformOrigin: 'top left' });
  assert.deepEqual(topLeft.aMatLoc2, [0, 0, 0, 0], 'vertical-first order swaps axes');
  assert.deepEqual(screenPoint(topLeft, [0, 0]), [200, 300]);
  assert.deepEqual(screenPoint(topLeft, [100, 0]), [250, 300]);

  const centerBottom = fields(SCALEX_HALF, { transformOrigin: 'center bottom' });
  assert.deepEqual(centerBottom.aMatLoc2, [0, 0, 50, 40]);
});

test('M1392 single keywords: left/right name x (y center), top/bottom name y (x center)', () => {
  assert.deepEqual(fields(SCALEX_HALF, { transformOrigin: 'left' }).aMatLoc2, [0, 0, 0, 20]);
  assert.deepEqual(fields(SCALEX_HALF, { transformOrigin: 'right' }).aMatLoc2, [0, 0, 100, 20]);
  assert.deepEqual(fields(SCALEX_HALF, { transformOrigin: 'top' }).aMatLoc2, [0, 0, 50, 0]);
  assert.deepEqual(fields(SCALEX_HALF, { transformOrigin: 'bottom' }).aMatLoc2, [0, 0, 50, 40]);
  assert.deepEqual(fields(SCALEX_HALF, { transformOrigin: 'center' }).aMatLoc2, [0, 0, 50, 20]);
  // Random-dice style two-value form.
  assert.deepEqual(fields(SCALEX_HALF, { transformOrigin: 'left top' }).aMatLoc2, [0, 0, 0, 0]);
  // Single array token follows the same axis rule.
  assert.deepEqual(fields(SCALEX_HALF, { origin: ['left'] }).aMatLoc2, [0, 0, 0, 20]);
  assert.deepEqual(fields(SCALEX_HALF, { origin: ['bottom'] }).aMatLoc2, [0, 0, 50, 40]);
});

test('M1392 percentage origins resolve against the matching box axis', () => {
  // 'center 80%': x center (50), y 80% of h=40 (32). Swapped axes would
  // give (80, 20) and fail here.
  const f = fields(SCALEX_HALF, { transformOrigin: 'center 80%' });
  assert.deepEqual(f.aMatLoc2, [0, 0, 50, 32]);
  assert.deepEqual(screenPoint(f, [50, 32]), [250, 332]);

  assert.deepEqual(fields(SCALEX_HALF, { transformOrigin: '25% 10px' }).aMatLoc2, [0, 0, 25, 10]);
  assert.deepEqual(fields(SCALEX_HALF, { transformOrigin: '80% center' }).aMatLoc2, [0, 0, 80, 20]);
  assert.deepEqual(
    fields(SCALEX_HALF, { transformOrigin: { x: '25%', y: '10px' } }).aMatLoc2,
    [0, 0, 25, 10],
  );
  // Overflow percentages are legal CSS positions, kept verbatim.
  assert.deepEqual(fields(SCALEX_HALF, { transformOrigin: '120% -10%' }).aMatLoc2, [0, 0, 120, -4]);
  // A third (z) token is ignored, mirroring air-input resolveTransformOrigin.
  assert.deepEqual(fields(SCALEX_HALF, { transformOrigin: '0 0 5px' }).aMatLoc2, [0, 0, 0, 0]);
});

test('M1392 partial {x}/{y} objects center the missing axis (CSS default), given axis verbatim', () => {
  assert.deepEqual(fields(SCALEX_HALF, { transformOrigin: { x: 'left' } }).aMatLoc2, [0, 0, 0, 20]);
  assert.deepEqual(fields(SCALEX_HALF, { transformOrigin: { y: 'bottom' } }).aMatLoc2, [0, 0, 50, 40]);
  assert.deepEqual(fields(SCALEX_HALF, { transformOrigin: { x: 30 } }).aMatLoc2, [0, 0, 30, 20]);
  // Numeric single-element array keeps the historical px-only reading.
  assert.deepEqual(fields(SCALEX_HALF, { origin: [30] }).aMatLoc2, [0, 0, 30, 0]);
});

test('M1392 rotate(90deg) around top-left (0 0) and around center', () => {
  const tl = fields(ROT90, { transformOrigin: '0 0' });
  assert.deepEqual(tl.aMatLoc1, [0, 1, -1, 0]);
  assert.deepEqual(tl.aMatLoc2, [0, 0, 0, 0]);
  assert.deepEqual(screenPoint(tl, [0, 0]), [200, 300]);
  assert.deepEqual(screenPoint(tl, [100, 0]), [200, 400]);
  assert.deepEqual(screenPoint(tl, [100, 40]), [160, 400]);
  assert.deepEqual(screenPoint(tl, [0, 40]), [160, 300]);

  const center = fields(ROT90, { transformOrigin: '50% 50%' });
  assert.deepEqual(center.aMatLoc2, [0, 0, 50, 20]);
  // The pivot itself never moves; the top-left corner swings around it.
  assert.deepEqual(screenPoint(center, [50, 20]), [250, 320]);
  assert.deepEqual(screenPoint(center, [0, 0]), [270, 270]);
});

test('M1392 matrix translation stays in aMatLoc2.xy, independent of the origin slots', () => {
  const f = createInstanceFields({
    rect: RECT,
    color: COLOR,
    matrix: [0.5, 0, 0, 1, 10, 20],
    transformOrigin: '0 50%',
  });
  assert.deepEqual(f.aMatLoc1, [0.5, 0, 0, 1]);
  assert.deepEqual(f.aMatLoc2, [10, 20, 0, 20]);
  assert.deepEqual(screenPoint(f, [0, 20]), [210, 340]);
  assert.deepEqual(screenPoint(f, [100, 20]), [260, 340]);
});

test('M1392 legacy paths stay byte-identical: no origin, bogus tokens, explicit aMatLoc2', () => {
  // No origin carrier: historical (0, 0) top-left pivot slots.
  assert.deepEqual(fields(SCALEX_HALF, {}).aMatLoc2, [0, 0, 0, 0]);
  // Wholly invalid string tokens resolve to (0, 0), never throw.
  assert.deepEqual(fields(SCALEX_HALF, { transformOrigin: 'bogus nope' }).aMatLoc2, [0, 0, 0, 0]);
  assert.deepEqual(fields(SCALEX_HALF, { transformOrigin: '' }).aMatLoc2, [0, 0, 0, 0]);
  assert.deepEqual(
    fields(SCALEX_HALF, { transformOrigin: { x: 'bogus', y: 'nope' } }).aMatLoc2,
    [0, 0, 0, 0],
  );
  // Invalid axis falls back to the originX/originY picks (M712 behavior).
  assert.deepEqual(
    fields(SCALEX_HALF, { transformOrigin: { x: 'bogus', y: 20 }, originX: 7 }).aMatLoc2,
    [0, 0, 7, 20],
  );
  assert.deepEqual(
    fields(SCALEX_HALF, { origin: ['nope', 20], originX: 7 }).aMatLoc2,
    [0, 0, 7, 20],
  );
  // Explicit prepacked aMatLoc2 wins over every origin carrier.
  assert.deepEqual(
    createInstanceFields({
      rect: RECT, color: COLOR, matrix: SCALEX_HALF, aMatLoc2: [1, 2, 3, 4], transformOrigin: 'left',
    }).aMatLoc2,
    [1, 2, 3, 4],
  );
  // Typed-array origins keep reading as numeric px pairs.
  assert.deepEqual(
    fields(SCALEX_HALF, { transformOrigin: new Float32Array([0, 20]) }).aMatLoc2,
    [0, 0, 0, 20],
  );
  // Nested fields-form string origin resolves the same way.
  assert.deepEqual(
    createInstanceFields({ rect: RECT, color: COLOR, matrix: SCALEX_HALF, fields: { transformOrigin: 'left' } }).aMatLoc2,
    [0, 0, 0, 20],
  );
});

test('M1392 hygiene: LF endings in touched sources', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of ['../../src/air-render/batch.mjs', './batch-transform-origin-matrix.test.mjs']) {
    const src = fs.readFileSync(path.join(here, rel), 'utf8');
    assert.ok(!src.includes('\r'), `${rel} stays LF`);
  }
});
