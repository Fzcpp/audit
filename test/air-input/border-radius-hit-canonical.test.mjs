import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  cornerRadiusPair,
  expandBorderRadiusValues,
  overlapScaleFactor,
  pointInRoundedRect,
  resolveRadiusLength,
  scaleCornerRadiiForOverlap,
} from '../../src/air-contracts/border-radius-geom.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { createHitCoreAdapter } from '../../src/air-input/hit-core-adapter.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';

const WASM_BYTES = readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const CORE = loadCoreWasm({ bytes: WASM_BYTES, abi: 5 });
const hitAdapter = createHitCoreAdapter({ core: CORE });

after(() => {
  hitAdapter.dispose();
});

function assertRadiiClose(actual, expected, label) {
  assert.equal(actual.length, 4, `${label}: four corners`);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(
      Math.abs(actual[i][0] - expected[i][0]) <= 1e-9
        && Math.abs(actual[i][1] - expected[i][1]) <= 1e-9,
      `${label}: corner ${i} expected [${expected[i]}], got [${actual[i]}]`,
    );
  }
}

test('M1472 shorthand expansion: 1-4 values, slash lists and mixed units', () => {
  assertRadiiClose(
    expandBorderRadiusValues('12px', { width: 200, height: 80 }),
    [[12, 12], [12, 12], [12, 12], [12, 12]], 'one value',
  );
  assertRadiiClose(
    expandBorderRadiusValues('10px 20px / 30px', { width: 200, height: 80 }),
    [[10, 30], [20, 30], [10, 30], [20, 30]], 'two-by-one slash (TL/BR share, TR/BL share)',
  );
  assertRadiiClose(
    expandBorderRadiusValues('10px 20px 30px', { width: 200, height: 80 }),
    [[10, 10], [20, 20], [30, 30], [20, 20]], 'three values (BL repeats TR)',
  );
  assertRadiiClose(
    expandBorderRadiusValues('5% 10px 15% 20px / 2px 4px', { width: 200, height: 80 }),
    [[10, 2], [10, 4], [30, 2], [20, 4]], 'mixed %/px with two-value vertical list',
  );
  assertRadiiClose(
    expandBorderRadiusValues(['10px', '20px', '/', '30px'], { width: 200, height: 80 }),
    [[10, 30], [20, 30], [10, 30], [20, 30]], 'token array with slash separator',
  );
  assertRadiiClose(
    expandBorderRadiusValues([8, '4px'], { width: 200, height: 80 }),
    [[8, 8], [4, 4], [8, 8], [4, 4]], 'programmatic numeric tokens',
  );
  assertRadiiClose(
    expandBorderRadiusValues(7, { width: 200, height: 80 }),
    [[7, 7], [7, 7], [7, 7], [7, 7]], 'bare number shorthand',
  );
  // em/rem follow the font metrics the hit-test layer already supplies.
  assertRadiiClose(
    expandBorderRadiusValues('1em 0.5rem', { width: 200, height: 80, fontSize: 20, rootFontSize: 10 }),
    [[20, 20], [5, 5], [20, 20], [5, 5]], 'em against fontSize, rem against rootFontSize',
  );
  assertRadiiClose(
    expandBorderRadiusValues('1rem', { width: 200, height: 80, fontSize: 20 }),
    [[20, 20], [20, 20], [20, 20], [20, 20]], 'rem falls back to fontSize when no root size given',
  );
});

test('M1472 shorthand expansion rejects unparseable input instead of guessing', () => {
  const opts = { width: 200, height: 80 };
  assert.equal(expandBorderRadiusValues('', opts), null);
  assert.equal(expandBorderRadiusValues('1px 2px 3px 4px 5px', opts), null, 'five values is invalid');
  assert.equal(expandBorderRadiusValues('10px / 20px / 30px', opts), null, 'two slashes is invalid');
  assert.equal(expandBorderRadiusValues('10px /', opts), null, 'empty vertical list is invalid');
  assert.equal(expandBorderRadiusValues('-5px', opts), null, 'negative radius invalidates the declaration');
  assert.equal(expandBorderRadiusValues('calc(10px) 20px', opts), null, 'calc must be resolved by the caller');
  assert.equal(expandBorderRadiusValues('bogus', opts), null);
  assert.equal(expandBorderRadiusValues({ width: 10 }, opts), null);
  assert.equal(resolveRadiusLength('10vw', 100), null, 'unsupported unit is unparseable');
  assert.equal(resolveRadiusLength('-1px', 100), null);
  assert.equal(resolveRadiusLength('12', 100), 12, 'unitless string is px');
});

test('M1472 percentage basis: horizontal against width, vertical against height', () => {
  assertRadiiClose(
    expandBorderRadiusValues('10%', { width: 200, height: 80 }),
    [[20, 8], [20, 8], [20, 8], [20, 8]], '10% on a 200x80 box gives rx=20, ry=8',
  );
  assertRadiiClose(
    expandBorderRadiusValues('10% / 10%', { width: 200, height: 80 }),
    [[20, 8], [20, 8], [20, 8], [20, 8]], 'same with explicit slash',
  );
  assert.deepEqual(cornerRadiusPair('10% 25%', 200, 80), [20, 20], 'single-corner %-basis pair');
  assert.deepEqual(cornerRadiusPair('10px', 200, 80), [10, 10], 'single token is a circular corner');
  assert.deepEqual(cornerRadiusPair('-4px', 200, 80), [0, 0], 'negative corner clamps to sharp');
  assert.deepEqual(cornerRadiusPair(9, 200, 80), [9, 9], 'numeric corner value');
  assert.deepEqual(cornerRadiusPair(undefined, 200, 80), [0, 0], 'missing corner is sharp');
});

test('M1472 global overlap scaling: one factor f scales all eight radii', () => {
  // Concrete spec case: 100x50 box, `60px 20px 80px 10px / 40px 60px 30px 50px`.
  const raw = expandBorderRadiusValues('60px 20px 80px 10px / 40px 60px 30px 50px', { width: 100, height: 50 });
  assertRadiiClose(raw, [[60, 40], [20, 60], [80, 30], [10, 50]], 'unscaled radii');
  // CSS Backgrounds 3 section 5.1 factors, computed independently here:
  const fTop = 100 / (60 + 20); // 1.25
  const fBottom = 100 / (10 + 80); // 1.111...
  const fLeft = 50 / (40 + 50); // 0.555...
  const fRight = 50 / (60 + 30); // 0.555...
  const f = Math.min(1, fTop, fBottom, fLeft, fRight);
  assert.ok(Math.abs(f - 5 / 9) <= 1e-12, `expected governing factor 5/9, got ${f}`);
  assert.ok(Math.abs(overlapScaleFactor(raw, 100, 50) - f) <= 1e-12);
  const scaled = scaleCornerRadiiForOverlap(raw, 100, 50);
  assertRadiiClose(scaled, raw.map(([rx, ry]) => [rx * f, ry * f]), 'every radius scaled by the same f');
  // A per-corner clamp would cap each radius at min(w, h) / 2 = 25; the
  // global factor leaves e.g. BR rx at 80 * 5/9 = 44.44, far above 25.
  assert.ok(scaled[2][0] > 25, 'BR rx exceeds any per-corner h/2 clamp');
  assert.ok(Math.abs(scaled[1][1] - 60 * f) <= 1e-9, 'TR ry scaled by shared f, not clamped to 25');
});

test('M1472 global overlap scaling preserves corner proportions on a wide shallow box', () => {
  // 100x50 box, `40px 30px`: TL/BR are 40, TR/BL are 30. Vertical sums
  // pair a 40 with a 30 (TLy+BLy = 40+30 = 70 > 50), so the governing
  // factor is f = 50/70 for every corner at once.
  const raw = expandBorderRadiusValues('40px 30px', { width: 100, height: 50 });
  const f = Math.min(1, 100 / (40 + 30), 100 / (30 + 40), 50 / (40 + 30), 50 / (30 + 40));
  assert.ok(Math.abs(f - 50 / 70) <= 1e-12);
  const scaled = scaleCornerRadiiForOverlap(raw, 100, 50);
  assertRadiiClose(
    scaled,
    [[40 * f, 40 * f], [30 * f, 30 * f], [40 * f, 40 * f], [30 * f, 30 * f]],
    'TL/BR 40*f, TR/BL 30*f',
  );
  // Ratios between corners survive scaling exactly (per-corner clamping
  // to h/2 would flatten 40 and 30 both to 25 and destroy the ratio).
  assert.ok(Math.abs(scaled[0][0] / scaled[1][0] - 40 / 30) <= 1e-12, 'TL:TR ratio preserved');
  // No overlap -> factor 1, values untouched; negative input clamps to 0.
  const roomy = expandBorderRadiusValues('10px', { width: 100, height: 50 });
  assert.equal(overlapScaleFactor(roomy, 100, 50), 1);
  assertRadiiClose(scaleCornerRadiiForOverlap(roomy, 100, 50), roomy, 'factor 1 is identity');
  assertRadiiClose(
    scaleCornerRadiiForOverlap([[-5, 10], [10, 10], [10, 10], [10, 10]], 100, 50),
    [[0, 10], [10, 10], [10, 10], [10, 10]], 'negative radius component clamps to 0 before scaling',
  );
  assert.equal(scaleCornerRadiiForOverlap([[1, 1]], 100, 50), null, 'malformed radii rejected');
  assert.equal(overlapScaleFactor([[1, 1], [1, 1], [1, 1], [1, 1]], -1, 50), null, 'negative box rejected');
});

test('M1472 point containment: ellipse curve, interior cross and cut-out corners', () => {
  const rect = { x: 0, y: 0, width: 200, height: 100 };
  const radii = [[40, 20], [40, 20], [40, 20], [40, 20]]; // no overlap: sums 80<=200, 40<=100
  assert.ok(Math.abs(overlapScaleFactor(radii, 200, 100) - 1) <= 1e-12);
  // Exact ellipse quarter points for the TL corner (center (40, 20)).
  for (const deg of [0, 30, 45, 60, 90]) {
    const t = (deg * Math.PI) / 180;
    const px = 40 - 40 * Math.cos(t);
    const py = 20 - 20 * Math.sin(t);
    assert.equal(pointInRoundedRect(px, py, rect, radii), true, `ellipse point at ${deg}deg is inside`);
    // 1.5px further out along the same ray leaves the ellipse.
    const ox = 40 - 41.5 * Math.cos(t);
    const oy = 20 - 21.5 * Math.sin(t);
    assert.equal(pointInRoundedRect(ox, oy, rect, radii), false, `ray point at ${deg}deg pushed outside misses`);
  }
  // Inside the bounding box and inside the corner square, but outside
  // the ellipse: must miss even though a plain rect test would hit.
  assert.equal(pointInRoundedRect(2, 2, rect, radii), false, 'near-corner point outside ellipse excluded');
  assert.equal(pointInRoundedRect(38, 18, rect, radii), true, 'near ellipse center hits');
  assert.equal(pointInRoundedRect(100, 50, rect, radii), true, 'inner cross region hits');
  // Other corners follow the same ellipse rule (BR center (160, 80)).
  assert.equal(pointInRoundedRect(198, 98, rect, radii), false, 'BR cut-out excluded');
  assert.equal(pointInRoundedRect(162, 82, rect, radii), true, 'BR near center hits');
  assert.equal(pointInRoundedRect(2, 98, rect, radii), false, 'BL cut-out excluded');
  assert.equal(pointInRoundedRect(198, 2, rect, radii), false, 'TR cut-out excluded');
});

test('M1472 point containment: boundary convention, degenerate and negative radii', () => {
  const rect = { x: 10, y: 20, width: 100, height: 50 };
  const sharp = [[0, 0], [0, 0], [0, 0], [0, 0]];
  // Half-open (default, matches the input layer rect contract):
  assert.equal(pointInRoundedRect(10, 20, rect, sharp), true, 'left/top edges closed');
  assert.equal(pointInRoundedRect(110, 45, rect, sharp), false, 'right edge open');
  assert.equal(pointInRoundedRect(60, 70, rect, sharp), false, 'bottom edge open');
  assert.equal(pointInRoundedRect(9.999, 45, rect, sharp), false, 'outside left misses');
  // Inclusive mode closes all four edges.
  assert.equal(pointInRoundedRect(110, 45, rect, sharp, { boundary: 'inclusive' }), true);
  assert.equal(pointInRoundedRect(60, 70, rect, sharp, { boundary: 'inclusive' }), true);
  assert.equal(pointInRoundedRect(110.001, 45, rect, sharp, { boundary: 'inclusive' }), false);
  // Null radii == plain rectangle in both modes.
  assert.equal(pointInRoundedRect(10, 20, rect, null), true);
  assert.equal(pointInRoundedRect(110, 45, rect, null), false);
  assert.equal(pointInRoundedRect(110, 45, rect, null, { boundary: 'inclusive' }), true);
  // Degenerate corners are sharp and never divide by zero.
  const mixed = [[0, 15], [30, 0], [30, 30], [-8, -8]];
  assert.equal(pointInRoundedRect(11, 21, rect, mixed), true, 'rx=0 corner keeps the square corner point');
  assert.equal(pointInRoundedRect(109, 21, rect, mixed), true, 'ry=0 corner keeps the square corner point');
  assert.equal(pointInRoundedRect(109, 69, rect, mixed), false, 'BR ellipse still cuts its corner');
  assert.equal(pointInRoundedRect(11, 69, rect, mixed), true, 'negative radii clamp to a sharp corner');
  // Zero-size rect never contains anything, even inclusively at its origin.
  assert.equal(pointInRoundedRect(0, 0, { x: 0, y: 0, width: 0, height: 10 }, null, { boundary: 'inclusive' }), false);
  assert.equal(pointInRoundedRect(Number.NaN, 0, rect, sharp), false, 'NaN point rejected');
});

function makeScene() {
  const d = createVirtualDocument();
  const layout = new Map();
  const styles = new Map();
  return {
    d,
    set(node, x, y, width, height, extra = {}) {
      layout.set(node, { x, y, width, height, ...extra });
      return node;
    },
    style(node, value) {
      styles.set(node, value);
      return node;
    },
    idAt(x, y, extra = {}) {
      const res = hitAdapter.hitTestDocument({
        doc: d,
        x,
        y,
        getLayoutOf: (n) => layout.get(n) || null,
        styleOf: (n) => (styles.has(n) ? styles.get(n) : null),
        ...extra,
      });
      return res ? res.target.id : null;
    },
  };
}

test('M1472 hitTestDocument: elliptical corner exclusion in local coordinates', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="card"></div>';
  const card = s.d.getElementById('card');
  s.set(card, 0, 0, 200, 100);
  // TL 60x30 ellipse, other corners sharp.
  s.style(card, { borderRadius: '60px 0 0 0 / 30px 0 0 0' });
  assert.equal(s.idAt(2, 2), null, 'inside TL corner square but outside ellipse misses');
  assert.equal(s.idAt(58, 28), 'card', 'near TL ellipse center hits');
  assert.equal(s.idAt(2, 98), 'card', 'sharp BL corner still hits');
  assert.equal(s.idAt(199, 99), 'card', 'default half-open far interior hits');
  assert.equal(s.idAt(200, 50), null, 'right edge stays half-open with radii');
});

test('M1472 hitTestDocument: longhands, percentage radii and rotated elliptical corner', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="viaLong"></div><div id="viaPct"></div><div id="tilted"></div>';
  const viaLong = s.d.getElementById('viaLong');
  const viaPct = s.d.getElementById('viaPct');
  const tilted = s.d.getElementById('tilted');

  s.set(viaLong, 0, 0, 100, 100);
  s.style(viaLong, { borderTopLeftRadius: '30px' });
  assert.equal(s.idAt(5, 5), null, 'longhand TL radius cuts the corner');
  assert.equal(s.idAt(50, 50), 'viaLong', 'longhand box interior hits');

  // 100x50 box at (300,0), radius 50% -> rx=50, ry=25 ellipse per corner.
  s.set(viaPct, 300, 0, 100, 50);
  s.style(viaPct, { borderRadius: '50%' });
  assert.equal(s.idAt(301, 25), 'viaPct', 'leftmost ellipse midpoint hits');
  assert.equal(s.idAt(310, 3), null, 'near top-left outside the ellipse misses');

  // Rotated 90deg about the box center: the local TL corner lands at the
  // visual top-right. Local point (5,5) (cut out by the 30px corner) maps
  // to visual (295,5) for a box at (200,0) sized 100x100, center (250,50):
  // local offset (-45,-45) rotated 90deg CW -> (45,-45) -> visual (295,5).
  s.set(tilted, 200, 0, 100, 100);
  s.style(tilted, { borderRadius: '30px', transform: 'rotate(90deg)' });
  assert.equal(s.idAt(295, 5), null, 'rotated cut-out corner excludes in local coordinates');
  assert.equal(s.idAt(250, 50), 'tilted', 'box center hits under rotation');
  assert.equal(s.idAt(205, 5), null, 'visual TL maps to local BL which is also cut out at radius 30');
  assert.equal(s.idAt(218, 18), 'tilted', 'local interior point hits under rotation');
});
