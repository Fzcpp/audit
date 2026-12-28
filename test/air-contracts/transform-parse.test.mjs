import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CSS_TRANSFORM_DETERMINANT_EPSILON,
  CSS_TRANSFORM_IDENTITY,
  applyCssTransformMatrix,
  applyCssTransformPercent,
  composeCssTransformMatrix,
  computeCssTransformMatrix,
  invertCssTransformMatrix,
  isIdentityCssTransformMatrix,
  multiplyCssTransformMatrices,
  normalizeCssTransformMatrix,
  parseCssTransformList,
  parseCssTransformOrigin,
  readCssStyleTransform,
  readCssTransformOriginField,
  readCssTransformPercentCoeffs,
  resolveCssTransformPercentMatrix,
  resolveCssTransformRef,
  transformCssRectAabb,
} from '../../src/air-contracts/transform-parse.mjs';
import {
  AUX_NONE,
  STYLE_U32,
  createStyleRecord,
  writeStyleU32,
} from '../../src/air-contracts/style-contract.mjs';

function assertClose(actual, expected, eps = 1e-9, msg = 'value') {
  assert.ok(
    typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${msg}: expected ${expected} (+/-${eps}), got ${actual}`,
  );
}

function assertMatrixClose(actual, expected, eps = 1e-9, msg = 'matrix') {
  assert.ok(actual && actual.length === 6, `${msg}: expected a 6-tuple, got ${JSON.stringify(actual)}`);
  for (let i = 0; i < 6; i += 1) assertClose(actual[i], expected[i], eps, `${msg}[${i}]`);
}

function assertPointClose(actual, expected, eps = 1e-9) {
  assert.ok(actual, 'point must exist');
  assertClose(actual.x, expected.x, eps, 'point.x');
  assertClose(actual.y, expected.y, eps, 'point.y');
}

const BOX200x100 = { percentBaseWidth: 200, percentBaseHeight: 100 };

// ---- canonical list structure ----

test('parseCssTransformList returns canonical structure for 2D function lists', () => {
  const parsed = parseCssTransformList('translate(10px, 20px) rotate(90deg)');
  assert.ok(parsed);
  assert.deepEqual(parsed.matrix, [0, 1, -1, 0, 10, 20]);
  assert.deepEqual(parsed.pctW, [0, 0]);
  assert.deepEqual(parsed.pctH, [0, 0]);
  assert.equal(parsed.hasPercent, false);
  assert.equal(parsed.functions.length, 2);
  assert.deepEqual(parsed.functions[0], {
    name: 'translate',
    args: ['10px', '20px'],
    matrix: [1, 0, 0, 1, 10, 20],
  });
  assert.equal(parsed.functions[1].name, 'rotate');
  assert.deepEqual(parsed.functions[1].args, ['90deg']);
  assert.deepEqual(parsed.functions[1].matrix, [0, 1, -1, 0, 0, 0]);
});

test('parseCssTransformList tracks percentage translate coefficients like resolver records', () => {
  const parsed = parseCssTransformList('translate(50%, 25%)');
  assert.ok(parsed);
  assert.deepEqual(parsed.matrix, [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(parsed.pctW, [50, 0]);
  assert.deepEqual(parsed.pctH, [0, 25]);
  assert.equal(parsed.hasPercent, true);

  // Percentage translate after a linear prefix (scale(2)) contributes 2 * 25% to tx.
  const scaled = parseCssTransformList('scale(2) translateX(25%)');
  assert.ok(scaled);
  assert.deepEqual(scaled.matrix, [2, 0, 0, 2, 0, 0]);
  assert.deepEqual(scaled.pctW, [50, 0]);
  assert.deepEqual(scaled.pctH, [0, 0]);
  assert.equal(scaled.hasPercent, true);
  assertMatrixClose(computeCssTransformMatrix('scale(2) translateX(25%)', BOX200x100), [2, 0, 0, 2, 100, 0]);

  // Rotated prefix rotates the percentage translation column too.
  const rotated = parseCssTransformList('rotate(90deg) translate(10%, 0%)');
  assert.ok(rotated);
  assert.deepEqual(rotated.matrix, [0, 1, -1, 0, 0, 0]);
  assert.deepEqual(rotated.pctW, [0, 10]);
  assert.deepEqual(rotated.pctH, [0, 0]);
  assertMatrixClose(computeCssTransformMatrix('rotate(90deg) translate(10%, 0%)', BOX200x100), [0, 1, -1, 0, 0, 20]);

  // translateY percentage keys off box height only; translate3d percentages track x/y.
  const mixed = parseCssTransformList('translate(10px, -5px) translateY(-25%)');
  assert.ok(mixed);
  assert.deepEqual(mixed.matrix, [1, 0, 0, 1, 10, -5]);
  assert.deepEqual(mixed.pctW, [0, 0]);
  assert.deepEqual(mixed.pctH, [0, -25]);
  assertMatrixClose(computeCssTransformMatrix('translate(10px, -5px) translateY(-25%)', BOX200x100), [1, 0, 0, 1, 10, -30]);

  const threeD = parseCssTransformList('translate3d(10%, 20%, 5px)');
  assert.ok(threeD);
  assert.deepEqual(threeD.matrix, [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(threeD.pctW, [10, 0]);
  assert.deepEqual(threeD.pctH, [0, 20]);
  assert.equal(threeD.hasPercent, true);
});

test('parseCssTransformList rejects empty, none, CSS-wide keywords, var() and malformed input', () => {
  const bad = [
    '', '   ', 'none', 'NONE', 'None', 'initial', 'inherit', 'unset', 'revert', 'auto',
    null, undefined, 42, true, {}, [],
    'foo(1)', 'bogus', 'translate()', 'translate(10px, 20px, 30px)', 'translateX(1px, 2px)',
    'rotate()', 'rotate(45deg, 10deg)', 'rotate(45foo)', 'rotate(45deg', 'translate(10px',
    'matrix(1, 2, 3, 4, 5)', 'matrix(1, 2, 3, 4, 5, 6, 7)', 'matrix(1, 2, 3, 4, 5, six)',
    'scale()', 'scaleX()', 'scale(1, 2, 3)', 'skew()', 'skewX(10deg, 5deg)', 'skew(1deg, 2deg, 3deg)',
    'translate(10px) garbage', 'translate(10px))', '((translate(10px))', 'translate(10px)()',
    'translate(10px) rotate(45deg) bogus', 'matrix(1,2,3,4,5,6) junk', 'translate(var(--x))',
    'translate(calc(var(--x)))', 'translate(calc(10px-5px))', 'calc(10px)', 'translate(calc(10px + ))',
    'translate(calc(1 0px + 5px))', 'translate(calc(clamp(10px, 20px)))', 'translate(calc(min()))',
    'translate(calc(10% * 10%))', 'translate(calc(10px / 0))', 'scale(calc(2px))', 'scale(calc(50%))',
    'rotate(calc(45deg))', 'translate(calc(10))', 'matrix(50%, 0, 0, 1, 0, 0)',
  ];
  for (const input of bad) {
    assert.equal(parseCssTransformList(input), null, JSON.stringify(input));
    assert.equal(computeCssTransformMatrix(input, BOX200x100), null, JSON.stringify(input));
  }
});

test('parseCssTransformList accepts legacy space/comma separators and adjacent functions', () => {
  assert.deepEqual(parseCssTransformList('translate(10px 20px)').matrix, [1, 0, 0, 1, 10, 20]);
  assert.deepEqual(parseCssTransformList('translate(10px, 20px)').matrix, [1, 0, 0, 1, 10, 20]);
  assert.deepEqual(parseCssTransformList('matrix(1 2 3 4 5 6)').matrix, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(parseCssTransformList('translate(10px)rotate(90deg)').matrix, [0, 1, -1, 0, 10, 0]);
  assert.deepEqual(parseCssTransformList('translate( 10px , 20px )').matrix, [1, 0, 0, 1, 10, 20]);
  assert.deepEqual(parseCssTransformList('translate(10px,,20px)').matrix, [1, 0, 0, 1, 10, 20]);
  assert.deepEqual(parseCssTransformList('ROTATE(90DEG)').matrix, [0, 1, -1, 0, 0, 0]);
  assert.deepEqual(parseCssTransformList('TranslateX(10PX)').matrix, [1, 0, 0, 1, 10, 0]);
  // Legacy unitless lengths/angles default to px/deg (keeps air-input callers such as translate(5, 0)).
  assert.deepEqual(parseCssTransformList('translate(5, 0)').matrix, [1, 0, 0, 1, 5, 0]);
  assert.deepEqual(parseCssTransformList('rotate(90)').matrix, [0, 1, -1, 0, 0, 0]);
});

// ---- spec spot checks ----

test('function list composition order matches CSS (leftmost outermost)', () => {
  assert.deepEqual(parseCssTransformList('translate(10px, 0px) rotate(90deg)').matrix, [0, 1, -1, 0, 10, 0]);
  assert.deepEqual(parseCssTransformList('rotate(90deg) translate(10px, 0px)').matrix, [0, 1, -1, 0, 0, 10]);
  assert.deepEqual(parseCssTransformList('translate(10px, 0px) scale(2)').matrix, [2, 0, 0, 2, 10, 0]);
  assert.deepEqual(parseCssTransformList('scale(2) translate(10px, 0px)').matrix, [2, 0, 0, 2, 20, 0]);
  assertMatrixClose(
    parseCssTransformList('translate(10px, 0px) scale(2) rotate(90deg)').matrix,
    [0, 2, -2, 0, 10, 0],
  );
  // Two-angle skew() is the single spec matrix (1, tan(ay), tan(ax), 1).
  assertMatrixClose(parseCssTransformList('skew(45deg, 45deg)').matrix, [1, 1, 1, 1, 0, 0]);
  assertPointClose(applyCssTransformMatrix(parseCssTransformList('skew(45deg, 45deg)').matrix, 10, 10), { x: 20, y: 20 });
});

test('angle units deg/rad/grad/turn agree and rotate sign is clockwise in y-down space', () => {
  const quarter = parseCssTransformList('rotate(0.25turn)').matrix;
  assertMatrixClose(quarter, [0, 1, -1, 0, 0, 0]);
  assertMatrixClose(parseCssTransformList('rotate(100grad)').matrix, quarter);
  assertMatrixClose(parseCssTransformList('rotate(1.5707963267948966rad)').matrix, quarter);
  assertMatrixClose(parseCssTransformList('rotate(90deg)').matrix, quarter);
  assertPointClose(applyCssTransformMatrix(quarter, 1, 0), { x: 0, y: 1 });
  assertPointClose(applyCssTransformMatrix(quarter, 0, 1), { x: -1, y: 0 });
  assertMatrixClose(parseCssTransformList('rotate(-90deg)').matrix, [0, -1, 1, 0, 0, 0]);
  assertMatrixClose(parseCssTransformList('rotate(45deg)').matrix, [Math.SQRT1_2, Math.SQRT1_2, -Math.SQRT1_2, Math.SQRT1_2, 0, 0]);
});

test('matrix(a,b,c,d,tx,ty) maps directly and transforms points as x\'=a*x+c*y+tx, y\'=b*x+d*y+ty', () => {
  assert.deepEqual(parseCssTransformList('matrix(1, 2, 3, 4, 5, 6)').matrix, [1, 2, 3, 4, 5, 6]);
  const m = parseCssTransformList('matrix(0, 1, -1, 0, 30, 40)').matrix;
  assert.deepEqual(m, [0, 1, -1, 0, 30, 40]);
  assertPointClose(applyCssTransformMatrix(m, 1, 0), { x: 30, y: 41 });
  assertPointClose(applyCssTransformMatrix(m, 0, 1), { x: 29, y: 40 });
});

test('scale percentages and scaleX/Y defaults parse like CSS', () => {
  assert.deepEqual(parseCssTransformList('scale(1.5)').matrix, [1.5, 0, 0, 1.5, 0, 0]);
  assert.deepEqual(parseCssTransformList('scale(1.2, 0.8)').matrix, [1.2, 0, 0, 0.8, 0, 0]);
  assert.deepEqual(parseCssTransformList('scale(50%, 25%)').matrix, [0.5, 0, 0, 0.25, 0, 0]);
  assert.deepEqual(parseCssTransformList('scaleX(3) scaleY(-2)').matrix, [3, 0, 0, -2, 0, 0]);
  assert.deepEqual(parseCssTransformList('scaleX(-1)').matrix, [-1, 0, 0, 1, 0, 0]);
});

test('skew/skewX/skewY place tan values in c (x shear) and b (y shear)', () => {
  assertMatrixClose(parseCssTransformList('skewX(45deg)').matrix, [1, 0, 1, 1, 0, 0]);
  assertMatrixClose(parseCssTransformList('skewY(45deg)').matrix, [1, 1, 0, 1, 0, 0]);
  assertMatrixClose(parseCssTransformList('skew(45deg, 0deg)').matrix, [1, 0, 1, 1, 0, 0]);
  assertMatrixClose(
    parseCssTransformList('skew(10deg, 5deg)').matrix,
    [1, Math.tan((5 * Math.PI) / 180), Math.tan((10 * Math.PI) / 180), 1, 0, 0],
  );
});

// ---- resolver-parity 2D projections and true-3D rejection ----

test('exact 2D projections of 3D functions match resolver conventions', () => {
  assert.deepEqual(parseCssTransformList('translate3d(10px, 20px, 0)').matrix, [1, 0, 0, 1, 10, 20]);
  // Without perspective the z translation does not affect the 2D x/y projection.
  assert.deepEqual(parseCssTransformList('translate3d(5px, 7px, 9px)').matrix, [1, 0, 0, 1, 5, 7]);
  assert.deepEqual(parseCssTransformList('translateZ(10px)').matrix, [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(parseCssTransformList('translateZ(50%)').matrix, [1, 0, 0, 1, 0, 0]);
  assert.equal(parseCssTransformList('translateZ(bogus)'), null);
  assert.equal(parseCssTransformList('translate3d(1px, bogus, 3px)'), null);
  assert.equal(parseCssTransformList('translate3d(1px, 2px, bogus)'), null);

  assert.deepEqual(parseCssTransformList('scale3d(2, 3, 4)').matrix, [2, 0, 0, 3, 0, 0]);
  assert.deepEqual(parseCssTransformList('scaleZ(2)').matrix, [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(parseCssTransformList('scaleZ(150%)').matrix, [1, 0, 0, 1, 0, 0]);
  assert.equal(parseCssTransformList('scaleZ(bogus)'), null);
  assert.equal(parseCssTransformList('scale3d(2, 3, bogus)'), null);

  assertMatrixClose(parseCssTransformList('rotateZ(45deg)').matrix, parseCssTransformList('rotate(45deg)').matrix);
  assert.deepEqual(parseCssTransformList('rotateZ(0.25turn)').matrix, [0, 1, -1, 0, 0, 0]);
  assert.deepEqual(parseCssTransformList('rotate3d(0, 0, 1, 90deg)').matrix, [0, 1, -1, 0, 0, 0]);
  assert.deepEqual(parseCssTransformList('rotate3d(0, 0, 2, 90deg)').matrix, [0, 1, -1, 0, 0, 0]);
  assert.deepEqual(parseCssTransformList('rotate3d(0, 0, -1, 90deg)').matrix, [0, -1, 1, 0, 0, 0]);
  assert.deepEqual(parseCssTransformList('rotate3d(0, 0, -2, 90deg)').matrix, [0, -1, 1, 0, 0, 0]);
  assert.deepEqual(parseCssTransformList('rotate3d(0, 0, -1, -90deg)').matrix, [0, 1, -1, 0, 0, 0]);
  assert.deepEqual(parseCssTransformList('rotate3d(0, 0, 0, 360deg)').matrix, [1, 0, 0, 1, 0, 0]);
  assert.equal(parseCssTransformList('rotate3d(0, 0, 0, 45deg)'), null);
  assert.equal(parseCssTransformList('rotate3d(1, 1, 0, 45deg)'), null);
  assert.equal(parseCssTransformList('rotate3d(0, 0, 1, bogus)'), null);
  assert.equal(parseCssTransformList('rotate3d(0, 0, 1)'), null);

  assert.deepEqual(parseCssTransformList('rotateX(0deg)').matrix, [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(parseCssTransformList('rotateY(360deg)').matrix, [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(parseCssTransformList('rotateX(-720deg)').matrix, [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(parseCssTransformList('rotateX(0deg) scale(2)').matrix, [2, 0, 0, 2, 0, 0]);
  assert.equal(parseCssTransformList('rotateX(45deg)'), null);
  assert.equal(parseCssTransformList('rotateY(45deg)'), null);
  assert.equal(parseCssTransformList('rotateX(bogus)'), null);

  assert.deepEqual(parseCssTransformList('matrix3d(1,0,0,0, 0,1,0,0, 0,0,1,0, 10,20,0,1)').matrix, [1, 0, 0, 1, 10, 20]);
  assert.deepEqual(
    parseCssTransformList('matrix3d(1e0, 0, 0, 0, 0, 1e0, 0, 0, 0, 0, 1, 0, 5, 6, 0, 1)').matrix,
    [1, 0, 0, 1, 5, 6],
  );
  assert.equal(parseCssTransformList('matrix3d(1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16)'), null);
  assert.equal(parseCssTransformList('matrix3d(1,0,0,0, 0,1,0,0.5, 0,0,1,0, 10,20,0,1)'), null);
  assert.equal(parseCssTransformList('matrix3d(1,0,0,0, 0,1,0,0, 0,0,1,0, 10,20,5,1)'), null);
  assert.equal(parseCssTransformList('matrix3d(1,0,0,0, 0,1,0,0, 0,0,1,0, 10,20,0)'), null);
  // translateZ chain projects exactly like resolver (translateX + translateZ + scaleZ + rotateZ).
  assert.deepEqual(
    parseCssTransformList('translateX(5px) translateZ(3px) scaleZ(2) rotateZ(90deg)').matrix,
    [0, 1, -1, 0, 5, 0],
  );
});

test('true 3D funcs are rejected (null) and poison the whole chain', () => {
  const true3d = [
    'perspective(800px)', 'perspective(none)', 'perspective(0px)', 'perspective(0px) translate(1px, 2px)',
    'rotateX(30deg)', 'rotateY(-30deg)', 'rotate3d(1, 1, 0, 45deg)', 'rotate3d(0, 1, 0, 90deg)',
    'matrix3d(1,0,0,0, 0,1,0,0, 0,0,1,0.001, 10,20,0,1)',
    'translate(1px, 2px) perspective(500px)', 'translate(1px, 2px) rotateX(15deg) translate(3px, 4px)',
  ];
  for (const input of true3d) {
    assert.equal(parseCssTransformList(input), null, input);
    assert.equal(computeCssTransformMatrix(input, BOX200x100), null, input);
  }
});

// ---- calc() ----

test('calc() works for translate lengths (px and linear percent), scale factors, matrices and angle numbers', () => {
  assertMatrixClose(computeCssTransformMatrix('translate(calc(10px + 5px))'), [1, 0, 0, 1, 15, 0]);
  assertMatrixClose(computeCssTransformMatrix('translate(calc(50% + 10px), 20px)', BOX200x100), [1, 0, 0, 1, 110, 20]);
  assertMatrixClose(computeCssTransformMatrix('translate(calc(100% / 4))', BOX200x100), [1, 0, 0, 1, 50, 0]);
  assertMatrixClose(computeCssTransformMatrix('translate(calc(50% * 2))', BOX200x100), [1, 0, 0, 1, 200, 0]);
  assertMatrixClose(computeCssTransformMatrix('translate(calc(clamp(10px, 20px, 30px)))'), [1, 0, 0, 1, 20, 0]);
  assertMatrixClose(computeCssTransformMatrix('translate(calc(min(10px, 20px)))'), [1, 0, 0, 1, 10, 0]);
  assertMatrixClose(computeCssTransformMatrix('translate(calc(max(10px, 20px)))'), [1, 0, 0, 1, 20, 0]);
  assertMatrixClose(
    computeCssTransformMatrix('translate(calc(50% + min(10px, 20px)))', BOX200x100),
    [1, 0, 0, 1, 110, 0],
  );
  assertMatrixClose(computeCssTransformMatrix('translate(calc(10px) calc(20px))'), [1, 0, 0, 1, 10, 20]);
  // calc percentage is linearized into pctW/pctH like resolver.
  const parsedCalc = parseCssTransformList('translate(calc(50% + 10px))');
  assert.deepEqual(parsedCalc.matrix, [1, 0, 0, 1, 10, 0]);
  assert.deepEqual(parsedCalc.pctW, [50, 0]);
  assert.equal(parsedCalc.hasPercent, true);

  assert.deepEqual(parseCssTransformList('scale(calc(2))').matrix, [2, 0, 0, 2, 0, 0]);
  assert.deepEqual(parseCssTransformList('scale(calc(1 + 0.5), calc(0.5 * 2))').matrix, [1.5, 0, 0, 1, 0, 0]);
  assert.deepEqual(parseCssTransformList('matrix(calc(1), 0, 0, calc(1), 5, 6)').matrix, [1, 0, 0, 1, 5, 6]);
  assert.deepEqual(parseCssTransformList('rotate(calc(90))').matrix, [0, 1, -1, 0, 0, 0]);
  assert.deepEqual(parseCssTransformList('rotate(calc(45 + 45))').matrix, [0, 1, -1, 0, 0, 0]);
  assertMatrixClose(
    parseCssTransformList('skew(calc(10), calc(5))').matrix,
    [1, Math.tan((5 * Math.PI) / 180), Math.tan((10 * Math.PI) / 180), 1, 0, 0],
  );
});

test('calc() rejects nonlinear percent branches, angle units, unknown functions, var() and bad syntax', () => {
  const bad = [
    'translate(calc(min(50%, 100px)))',
    'translate(calc(max(50%, 100px)))',
    'translate(calc(clamp(10%, 50%, 100%)))',
    'translate(calc(50% / 1%))',
    'translate(calc(10px / 0))',
    'translate(calc(10px-5px))',
    'translate(calc(10px + ))',
    'translate(calc(10))',
    'translate(calc(0))',
    'translate(calc(45deg))',
    'rotate(calc(45deg))',
    'rotate(calc(1turn))',
    'scale(calc(2px))',
    'scale(calc(50%))',
    'translate(var(--x))',
    'translate(calc(var(--x) + 1px))',
    'translate(calc(env(safe-area-inset-top) + 1px))',
    'translate(calc(foo(1px)))',
    'matrix(calc(1px), 0, 0, 1, 0, 0)',
    'rotate(calc(45deg + 45deg))',
  ];
  for (const input of bad) {
    assert.equal(computeCssTransformMatrix(input, BOX200x100), null, input);
  }
});

// ---- options: units, viewport, font sizes ----

test('em/rem/vw/vh and viewport/fontSize options follow air-input context contract', () => {
  // Legacy default 16px for both em and rem.
  assert.deepEqual(computeCssTransformMatrix('translate(1em, 2rem)'), [1, 0, 0, 1, 16, 32]);
  // air-input's fontSize option historically drove both em and rem.
  assert.deepEqual(computeCssTransformMatrix('translate(1em, 2rem)', { fontSize: 20 }), [1, 0, 0, 1, 20, 40]);
  // Explicit rootFontSize splits rem from em.
  assert.deepEqual(
    computeCssTransformMatrix('translate(1em, 2rem)', { fontSize: 20, rootFontSize: 10 }),
    [1, 0, 0, 1, 20, 20],
  );
  // vw/vh require a usable viewport (absent viewport rejects like air-input without options).
  assert.equal(computeCssTransformMatrix('translate(10vw, 10vh)'), null);
  assert.deepEqual(
    computeCssTransformMatrix('translate(10vw, 10vh)', { viewport: { width: 1000, height: 500 } }),
    [1, 0, 0, 1, 100, 50],
  );
  // Each viewport axis resolves independently; a missing height only rejects vh terms.
  assert.deepEqual(computeCssTransformMatrix('translate(10vw)', { viewport: { width: 1000 } }), [1, 0, 0, 1, 100, 0]);
  assert.equal(computeCssTransformMatrix('translate(10vh)', { viewport: { width: 1000 } }), null);
  assert.deepEqual(
    computeCssTransformMatrix('translate(10vw, 10vh)', { viewport: { width: 0, height: 0 } }),
    [1, 0, 0, 1, 0, 0],
  );
  // calc() with viewport-dependent units also requires the viewport.
  assert.equal(computeCssTransformMatrix('translate(calc(10vw + 5px))'), null);
  assert.deepEqual(
    computeCssTransformMatrix('translate(calc(10vw + 5px))', { viewport: { width: 1000, height: 500 } }),
    [1, 0, 0, 1, 105, 0],
  );
  assert.deepEqual(
    computeCssTransformMatrix('translate(calc(1em + 1rem))', { fontSize: 20, rootFontSize: 10 }),
    [1, 0, 0, 1, 30, 0],
  );
});

test('percentage translate uses percentBaseWidth/Height with boxWidth/width aliases and 0 fallback', () => {
  assert.deepEqual(computeCssTransformMatrix('translate(50%, 50%)', BOX200x100), [1, 0, 0, 1, 100, 50]);
  assert.deepEqual(computeCssTransformMatrix('translate(50%, 50%)', { boxWidth: 200, boxHeight: 100 }), [1, 0, 0, 1, 100, 50]);
  assert.deepEqual(computeCssTransformMatrix('translate(50%, 50%)', { width: 200, height: 100 }), [1, 0, 0, 1, 100, 50]);
  assert.deepEqual(computeCssTransformMatrix('translate(50%, 50%)', { boxWidth: 200 }), [1, 0, 0, 1, 100, 0]);
  assert.deepEqual(computeCssTransformMatrix('translate(50%, 50%)'), [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(computeCssTransformMatrix('translate(-50%, -50%)', { width: 50, height: 50 }), [1, 0, 0, 1, -25, -25]);
  assert.deepEqual(
    computeCssTransformMatrix('translate(50%, 50%)', { width: 200, height: 100, percentBaseWidth: 40, percentBaseHeight: 20 }),
    [1, 0, 0, 1, 20, 10],
  );
  // Non-finite bases fall back to 0, never NaN.
  assert.deepEqual(computeCssTransformMatrix('translate(50%, 50%)', { boxWidth: Infinity, boxHeight: 'nope' }), [1, 0, 0, 1, 0, 0]);
});

test('scientific notation is accepted for lengths/factors and rejected when non-finite or malformed', () => {
  assert.deepEqual(computeCssTransformMatrix('translate(1e2px, 2e1px)'), [1, 0, 0, 1, 100, 20]);
  assert.deepEqual(parseCssTransformList('scale(2e0)').matrix, [2, 0, 0, 2, 0, 0]);
  assert.deepEqual(parseCssTransformList('matrix(1e2, 0, 0, 2.5e-1, 1e1, -2e0)').matrix, [100, 0, 0, 0.25, 10, -2]);
  assertMatrixClose(parseCssTransformList('rotate(9.0e1deg)').matrix, [0, 1, -1, 0, 0, 0]);
  assert.equal(parseCssTransformList('matrix(1e400, 0, 0, 1, 0, 0)'), null);
  assert.equal(parseCssTransformList('matrix(1e, 0, 0, 1, 0, 0)'), null);
});

// ---- matrix normalization / percent records ----

test('normalizeCssTransformMatrix accepts arrays, typed arrays, objects, strings and never mutates input', () => {
  assert.deepEqual(normalizeCssTransformMatrix([1, 2, 3, 4, 5, 6]), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(normalizeCssTransformMatrix(new Float32Array([1, 0, 0, 1, 10, 20])), [1, 0, 0, 1, 10, 20]);
  assert.deepEqual(normalizeCssTransformMatrix({ a: 1, b: 0, c: 0, d: 1, tx: 10, ty: 20 }), [1, 0, 0, 1, 10, 20]);
  assert.deepEqual(normalizeCssTransformMatrix({ a: 2, b: 0, c: 0, d: 3, e: 4, f: 5 }), [2, 0, 0, 3, 4, 5]);
  assert.deepEqual(normalizeCssTransformMatrix({ matrix: [1, 0, 0, 1, 7, 8] }), [1, 0, 0, 1, 7, 8]);
  assert.deepEqual(normalizeCssTransformMatrix({ a: '2', b: '0', c: '0', d: '4', tx: '1', ty: '-2' }), [2, 0, 0, 4, 1, -2]);
  assert.deepEqual(normalizeCssTransformMatrix('translate(50%, 0)', { boxWidth: 80, boxHeight: 30 }), [1, 0, 0, 1, 40, 0]);
  assert.deepEqual(normalizeCssTransformMatrix('none'), null);
  assert.equal(CSS_TRANSFORM_DETERMINANT_EPSILON, 1e-12);
  assert.deepEqual([...CSS_TRANSFORM_IDENTITY], [1, 0, 0, 1, 0, 0]);

  const src = [1, 0, 0, 1, 3, 4];
  const out = normalizeCssTransformMatrix(src);
  assert.notEqual(out, src);
  assert.deepEqual(src, [1, 0, 0, 1, 3, 4]);

  const badInputs = [
    null, undefined, 42, true, {}, [], [1, 2, 3], [1, 0, 0, 1, 0, NaN],
    [1, 0, 0, 1, 0, Infinity], { a: 1 }, { matrix: {} }, 'bogus(1)', 'none', '',
  ];
  for (const bad of badInputs) {
    assert.equal(normalizeCssTransformMatrix(bad), null, JSON.stringify(bad));
  }
});

test('normalizeCssTransformMatrix resolves {matrix,pctW,pctH} records, legacy pctX/pctY and array props', () => {
  const record = { matrix: [1, 0, 0, 1, 0, 0], pctW: [-50, 0], pctH: [0, 0] };
  assert.deepEqual(normalizeCssTransformMatrix(record, BOX200x100), [1, 0, 0, 1, -100, 0]);
  assert.deepEqual(normalizeCssTransformMatrix(record, { width: 200, height: 80 }), [1, 0, 0, 1, -100, 0]);
  assert.deepEqual(normalizeCssTransformMatrix(record), [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(
    normalizeCssTransformMatrix({ matrix: [1, 0, 0, 1, 5, 0], pctX: 10, pctY: -50 }, { boxWidth: 200, boxHeight: 40 }),
    [1, 0, 0, 1, 25, -20],
  );
  const arr = [1, 0, 0, 1, 0, 0];
  arr.pctW = [-50, 0];
  arr.pctH = [0, -25];
  assert.deepEqual(normalizeCssTransformMatrix(arr, { boxWidth: 200, boxHeight: 80 }), [1, 0, 0, 1, -100, -20]);
  // Nested matrix record recurses (string base + outer record coefficients).
  assert.deepEqual(
    normalizeCssTransformMatrix({ matrix: 'translate(50%, 0)', pctX: 10 }, { boxWidth: 100, boxHeight: 50 }),
    [1, 0, 0, 1, 60, 0],
  );
  // Hostile coefficient getter leaves the base matrix intact (air-input parity).
  const hostileCoeffs = { matrix: [1, 0, 0, 1, 5, 5] };
  Object.defineProperty(hostileCoeffs, 'pctW', { get() { throw new Error('boom'); } });
  assert.deepEqual(normalizeCssTransformMatrix(hostileCoeffs, BOX200x100), [1, 0, 0, 1, 5, 5]);
});

test('normalizeCssTransformMatrix rejects cycles and hostile getters without throwing', () => {
  const selfRec = { pctW: [-50, 0] };
  selfRec.matrix = selfRec;
  const a = {};
  const b = { matrix: a };
  a.matrix = b;
  const hostile = {};
  Object.defineProperty(hostile, 'matrix', { get() { throw new Error('boom'); } });
  const hostileFields = {};
  Object.defineProperty(hostileFields, 'a', { get() { throw new Error('boom'); } });
  const hostileOpts = {};
  Object.defineProperty(hostileOpts, 'viewport', { get() { throw new Error('boom'); } });
  for (const bad of [selfRec, a, hostile, hostileFields]) {
    assert.doesNotThrow(() => normalizeCssTransformMatrix(bad, BOX200x100));
    assert.equal(normalizeCssTransformMatrix(bad, BOX200x100), null);
  }
  assert.equal(normalizeCssTransformMatrix('translate(1px)', hostileOpts), null);
});

test('percent record helpers expose coefficient reading and folding', () => {
  assert.deepEqual(readCssTransformPercentCoeffs({ pctW: [10, 20], pctH: [30, 40] }), [10, 20, 30, 40]);
  assert.deepEqual(readCssTransformPercentCoeffs({ pctX: 10, pctY: -20 }), [10, 0, 0, -20]);
  assert.deepEqual(readCssTransformPercentCoeffs({ pctW: ['x', 1], pctX: 5 }), [5, 0, 0, 0]);
  assert.deepEqual(readCssTransformPercentCoeffs(null), [0, 0, 0, 0]);
  const hostile = {};
  Object.defineProperty(hostile, 'pctW', { get() { throw new Error('boom'); } });
  assert.equal(readCssTransformPercentCoeffs(hostile), null);

  assert.deepEqual(
    applyCssTransformPercent([1, 0, 0, 1, 5, 0], { pctW: [50, 0], pctH: [0, -50] }, 200, 40),
    [1, 0, 0, 1, 105, -20],
  );
  assert.deepEqual(applyCssTransformPercent([1, 0, 0, 1, 5, 0], null, 200, 40), [1, 0, 0, 1, 5, 0]);
  assert.deepEqual(applyCssTransformPercent([1, 0, 0, 1, 5, 0], hostile, 200, 40), [1, 0, 0, 1, 5, 0]);

  const record = { matrix: [1, 0, 0, 1, 5, 0], pctW: [50, 0], pctH: [0, -50] };
  assert.deepEqual(resolveCssTransformPercentMatrix(record, 200, 40), [1, 0, 0, 1, 105, -20]);
  assert.deepEqual(resolveCssTransformPercentMatrix({ matrix: [1, 0, 0, 1, 0, 0], pctX: -50 }, 200, 80), [1, 0, 0, 1, -100, 0]);
  const arrayRecord = [1, 0, 0, 1, 0, 0];
  arrayRecord.pctW = [25, 0];
  assert.deepEqual(resolveCssTransformPercentMatrix(arrayRecord, 80, 40), [1, 0, 0, 1, 20, 0]);
  assert.deepEqual(
    resolveCssTransformPercentMatrix({ matrix: 'translate(50%, 0)', pctX: 10 }, 100, 50),
    [1, 0, 0, 1, 60, 0],
  );
  assert.equal(resolveCssTransformPercentMatrix(null, 10, 10), null);
  assert.equal(resolveCssTransformPercentMatrix({ matrix: [1, 2, 3] }, 10, 10), null);
  assert.equal(resolveCssTransformPercentMatrix({}, 10, 10), null);
});

// ---- matrix math helpers ----

test('multiplyCssTransformMatrices composes m1 after m2 and validates inputs', () => {
  assert.deepEqual(multiplyCssTransformMatrices([1, 0, 0, 1, 10, 0], [2, 0, 0, 2, 0, 0]), [2, 0, 0, 2, 10, 0]);
  assert.deepEqual(multiplyCssTransformMatrices([2, 0, 0, 2, 0, 0], [1, 0, 0, 1, 10, 0]), [2, 0, 0, 2, 20, 0]);
  assert.deepEqual(multiplyCssTransformMatrices([1, 0, 0, 1, 0, 0], [1, 0, 0, 1, 0, 0]), [1, 0, 0, 1, 0, 0]);
  assert.equal(multiplyCssTransformMatrices(null, [1, 0, 0, 1, 0, 0]), null);
  assert.equal(multiplyCssTransformMatrices([1, 0, 0, 1, 0, 0], 'bogus'), null);
});

test('invertCssTransformMatrix inverts affine matrices and rejects singular/degenerate ones', () => {
  assert.deepEqual(invertCssTransformMatrix([2, 0, 0, 4, 10, 20]), [0.5, 0, 0, 0.25, -5, -5]);
  assertMatrixClose(invertCssTransformMatrix([0, 1, -1, 0, 0, 0]), [0, -1, 1, 0, 0, 0]);
  assertMatrixClose(invertCssTransformMatrix([2, 1, -1, 3, 10, 20]), [3 / 7, -1 / 7, 1 / 7, 2 / 7, -50 / 7, -30 / 7]);
  for (const m of [
    [1, 0, 0, 1, 15, -8],
    [2, 0, 0, 0.5, 0, 0],
    [2, 1, -0.5, 3, 10, -4],
    [-1, 0, 0, 1, 5, 5],
    [2, 0, 0, 2, 0, 0],
  ]) {
    const inv = invertCssTransformMatrix(m);
    assert.ok(inv);
    assertMatrixClose(multiplyCssTransformMatrices(inv, m), [1, 0, 0, 1, 0, 0]);
    assertMatrixClose(multiplyCssTransformMatrices(m, inv), [1, 0, 0, 1, 0, 0]);
  }
  assert.equal(invertCssTransformMatrix([0, 0, 0, 0, 10, 20]), null);
  assert.equal(invertCssTransformMatrix([2, 4, 1, 2, 0, 0]), null);
  assert.equal(invertCssTransformMatrix([0, 0, 0, 1, 0, 0]), null);
  assert.equal(invertCssTransformMatrix([1, 0, 0, CSS_TRANSFORM_DETERMINANT_EPSILON / 2, 0, 0]), null);
  assert.notEqual(invertCssTransformMatrix([1, 0, 0, CSS_TRANSFORM_DETERMINANT_EPSILON * 10, 0, 0]), null);
  assert.equal(invertCssTransformMatrix(null), null);
  assert.equal(invertCssTransformMatrix('translate(1px)'), null);
});

test('applyCssTransformMatrix and isIdentityCssTransformMatrix handle valid and invalid inputs', () => {
  assert.deepEqual(applyCssTransformMatrix([0, 1, -1, 0, 100, 0], 1, 2), { x: 98, y: 1 });
  assert.deepEqual(applyCssTransformMatrix([2, 0, 0, 3, 4, 5], 10, 20), { x: 24, y: 65 });
  assert.equal(applyCssTransformMatrix(null, 1, 2), null);
  assert.equal(applyCssTransformMatrix([1, 0, 0, 1, 0, 0], NaN, 2), null);
  assert.equal(applyCssTransformMatrix([1, 0, 0, 1, 0, 0], 1, Infinity), null);
  assert.equal(applyCssTransformMatrix([1, 0, 0, 1, 0, 0], '1', 2), null);
  assert.equal(isIdentityCssTransformMatrix([1, 0, 0, 1, 0, 0]), true);
  assert.equal(isIdentityCssTransformMatrix([1, 0, 0, 1, 0.0001, 0]), false);
  assert.equal(isIdentityCssTransformMatrix([2, 0, 0, 2, 0, 0]), false);
  assert.equal(isIdentityCssTransformMatrix(null), false);
  assert.equal(isIdentityCssTransformMatrix('matrix(1, 0, 0, 1, 0, 0)'), false);
});

test('parseCssTransformOrigin defaults to center and parses keywords, percentages, lengths and arrays', () => {
  const box = { x: 100, y: 50, width: 80, height: 40 };
  assert.deepEqual(parseCssTransformOrigin(undefined, box), { x: 40, y: 20 });
  assert.deepEqual(parseCssTransformOrigin(null, box), { x: 40, y: 20 });
  assert.deepEqual(parseCssTransformOrigin('50% 50%', box), { x: 40, y: 20 });
  assert.deepEqual(parseCssTransformOrigin('center', box), { x: 40, y: 20 });
  assert.deepEqual(parseCssTransformOrigin('', box), { x: 40, y: 20 });
  assert.deepEqual(parseCssTransformOrigin(null, null), { x: 0, y: 0 });
  assert.deepEqual(parseCssTransformOrigin('0 0', box), { x: 0, y: 0 });
  assert.deepEqual(parseCssTransformOrigin('left top', box), { x: 0, y: 0 });
  assert.deepEqual(parseCssTransformOrigin('top left', box), { x: 0, y: 0 });
  assert.deepEqual(parseCssTransformOrigin('right bottom', box), { x: 80, y: 40 });
  assert.deepEqual(parseCssTransformOrigin('bottom right', box), { x: 80, y: 40 });
  assert.deepEqual(parseCssTransformOrigin('top center', box), { x: 40, y: 0 });
  assert.deepEqual(parseCssTransformOrigin('center left', box), { x: 0, y: 20 });
  assert.deepEqual(parseCssTransformOrigin('right 25%', box), { x: 80, y: 10 });
  assert.deepEqual(parseCssTransformOrigin('10px 20px', box), { x: 10, y: 20 });
  assert.deepEqual(parseCssTransformOrigin([10, 20], box), { x: 10, y: 20 });
  assert.deepEqual(parseCssTransformOrigin(new Float32Array([10, 20]), box), { x: 10, y: 20 });
  assert.deepEqual(parseCssTransformOrigin(['right', 'bottom'], box), { x: 80, y: 40 });
  assert.deepEqual(parseCssTransformOrigin({ x: '25%', y: '50%' }, box), { x: 20, y: 20 });
  assert.deepEqual(parseCssTransformOrigin('top', box), { x: 40, y: 0 });
  assert.deepEqual(parseCssTransformOrigin('25%', box), { x: 20, y: 20 });
  assert.deepEqual(parseCssTransformOrigin('left', box), { x: 0, y: 20 });
  assert.deepEqual(parseCssTransformOrigin('25% 75% 10px', box), { x: 20, y: 30 });
  assert.deepEqual(parseCssTransformOrigin('bogus 10px', box), { x: 40, y: 10 });
  assert.deepEqual(parseCssTransformOrigin('nonsense', box), { x: 40, y: 20 });
  assert.deepEqual(parseCssTransformOrigin({}, box), { x: 40, y: 20 });
  assert.deepEqual(parseCssTransformOrigin(null, { w: 100, h: 60 }), { x: 50, y: 30 });
});

test('composeCssTransformMatrix bakes box offset and origin into the matrix', () => {
  const box = { x: 100, y: 100, width: 50, height: 50 };
  assert.deepEqual(composeCssTransformMatrix([1, 0, 0, 1, 0, 0], null, box), [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(composeCssTransformMatrix([1, 0, 0, 1, 10, 20], null, box), [1, 0, 0, 1, 10, 20]);
  assert.deepEqual(composeCssTransformMatrix([2, 0, 0, 2, 0, 0], null, box), [2, 0, 0, 2, -125, -125]);
  assert.deepEqual(composeCssTransformMatrix([2, 0, 0, 2, 0, 0], '0 0', box), [2, 0, 0, 2, -100, -100]);
  assert.deepEqual(composeCssTransformMatrix([2, 0, 0, 2, 0, 0], { x: 0, y: 0 }, box), [2, 0, 0, 2, -100, -100]);
  assert.deepEqual(composeCssTransformMatrix([2, 0, 0, 2, 0, 0], undefined, box), [2, 0, 0, 2, -125, -125]);
  assert.deepEqual(composeCssTransformMatrix([0, 1, -1, 0, 0, 0], null, { x: 0, y: 0, width: 100, height: 40 }), [0, 1, -1, 0, 70, -30]);
  assertPointClose(applyCssTransformMatrix(composeCssTransformMatrix([0, 1, -1, 0, 0, 0], null, { x: 0, y: 0, width: 100, height: 40 }), 0, 0), { x: 70, y: -30 });
  assert.equal(composeCssTransformMatrix(null, null, box), null);
  assert.equal(composeCssTransformMatrix('rotate(90deg)', null, box), null);
  assert.deepEqual(composeCssTransformMatrix([2, 0, 0, 2, 0, 0], null, null), [2, 0, 0, 2, 0, 0]);
});

test('transformCssRectAabb transforms corners to an axis-aligned box', () => {
  const r = { x: 0, y: 0, width: 50, height: 40 };
  assert.deepEqual(transformCssRectAabb(r, null), { x: 0, y: 0, width: 50, height: 40 });
  assert.deepEqual(transformCssRectAabb(r, [1, 0, 0, 1, 10, 20]), { x: 10, y: 20, width: 50, height: 40 });
  assert.deepEqual(transformCssRectAabb(r, [-1, 0, 0, 1, 100, 0]), { x: 50, y: 0, width: 50, height: 40 });
  const box = { x: 0, y: 0, width: 100, height: 100 };
  const rotated = transformCssRectAabb(box, composeCssTransformMatrix(
    parseCssTransformList('rotate(45deg)').matrix,
    null,
    box,
  ));
  const halfDiag = 50 * Math.SQRT2;
  assertClose(rotated.x, 50 - halfDiag, 1e-9);
  assertClose(rotated.y, 50 - halfDiag, 1e-9);
  assertClose(rotated.width, 2 * halfDiag, 1e-9);
  assertClose(rotated.height, 2 * halfDiag, 1e-9);
  assert.deepEqual(
    transformCssRectAabb({ x: 5, y: 6, width: 0, height: 0 }, [2, 0, 0, 2, 1, 1]),
    { x: 11, y: 13, width: 0, height: 0 },
  );
  assert.deepEqual(transformCssRectAabb([5, 6, 3, 4], [1, 0, 0, 1, 1, 1]), { x: 6, y: 7, width: 3, height: 4 });
  assert.equal(transformCssRectAabb(null, null), null);
  assert.equal(transformCssRectAabb(r, 'bogus'), null);
});

// ---- side-table refs / origin field / style transform reading ----

test('resolveCssTransformRef handles direct values, side tables, handles and percent records', () => {
  assert.deepEqual(resolveCssTransformRef(null, [1, 0, 0, 1, 3, 4]), [1, 0, 0, 1, 3, 4]);
  assert.deepEqual(resolveCssTransformRef(null, { a: 1, b: 0, c: 0, d: 1, tx: 2, ty: 4 }), [1, 0, 0, 1, 2, 4]);
  assert.equal(resolveCssTransformRef(null, null), null);
  assert.equal(resolveCssTransformRef(null, undefined), null);
  assert.equal(resolveCssTransformRef({ transforms: [[1, 0, 0, 1, 0, 0]] }, AUX_NONE), null);
  assert.equal(resolveCssTransformRef({ transforms: [[1, 0, 0, 1, 0, 0]] }, -1), null);
  assert.equal(resolveCssTransformRef({ transforms: [[1, 0, 0, 1, 0, 0]] }, Infinity), null);
  assert.equal(resolveCssTransformRef({ transforms: [[1, 0, 0, 1, 0, 0]] }, '0'), null);
  assert.equal(resolveCssTransformRef({ transforms: [[1, 0, 0, 1, 0, 0]] }, 5), null);
  assert.equal(resolveCssTransformRef({ transforms: () => { throw new Error('table'); } }, 0), null);
  assert.equal(resolveCssTransformRef({ transforms: [[1, 2]] }, 0), null);
  assert.deepEqual(resolveCssTransformRef({ transforms: [null, 'translate(4px, 5px)'] }, 1), [1, 0, 0, 1, 4, 5]);
  assert.deepEqual(resolveCssTransformRef({ transform: [[1, 0, 0, 1, 7, 8]] }, 0), [1, 0, 0, 1, 7, 8]);
  assert.deepEqual(resolveCssTransformRef({ transforms: new Map([[3, [1, 0, 0, 1, 7, 8]]]) }, 3), [1, 0, 0, 1, 7, 8]);
  assert.deepEqual(resolveCssTransformRef({ transforms: { 4: [1, 0, 0, 1, 9, 10] } }, 4), [1, 0, 0, 1, 9, 10]);
  assert.deepEqual(resolveCssTransformRef({ transforms: [new Float32Array([1, 0, 0, 1, 11, 12])] }, 0), [1, 0, 0, 1, 11, 12]);
  assert.deepEqual(
    resolveCssTransformRef(
      { transforms: [{ matrix: [1, 0, 0, 1, 0, 0], pctW: [-50, 0], pctH: [0, 0] }] },
      0,
      { boxWidth: 200, boxHeight: 100 },
    ),
    [1, 0, 0, 1, -100, 0],
  );
  const hostile = { get transform() { throw new Error('getter'); } };
  assert.equal(resolveCssTransformRef(hostile, 0), null);
});

test('readCssTransformOriginField follows transformOrigin -> transform-origin -> boxExtras priority', () => {
  assert.equal(readCssTransformOriginField({ transformOrigin: '0 0', 'transform-origin': 'left top' }), '0 0');
  assert.equal(readCssTransformOriginField({ 'transform-origin': 'left top', transformOrigin: '' }), 'left top');
  assert.equal(readCssTransformOriginField({ transformOrigin: '', boxExtras: { transformOrigin: 'top' } }), 'top');
  assert.equal(readCssTransformOriginField({}), undefined);
  assert.equal(readCssTransformOriginField(null), undefined);
  const hostile = {};
  Object.defineProperty(hostile, 'transformOrigin', { get() { throw new Error('boom'); } });
  assert.equal(readCssTransformOriginField(hostile), undefined);
});

test('readCssStyleTransform reads plain styles, refs, records, ArrayBuffer views and origins', () => {
  assert.deepEqual(
    readCssStyleTransform({ transform: [1, 0, 0, 1, 10, 20], transformOrigin: '0 0' }),
    { matrix: [1, 0, 0, 1, 10, 20], origin: '0 0' },
  );
  const src = [2, 0, 0, 2, 0, 0];
  const fromArray = readCssStyleTransform({ transform: src });
  assert.deepEqual(fromArray.matrix, [2, 0, 0, 2, 0, 0]);
  assert.notEqual(fromArray.matrix, src);
  assert.equal(fromArray.origin, undefined);
  assert.deepEqual(
    readCssStyleTransform({ transform: 'translate(10px, 20px) rotate(90deg)' }),
    { matrix: [0, 1, -1, 0, 10, 20], origin: undefined },
  );
  assert.deepEqual(
    readCssStyleTransform({ transform: 'translate(50%, 0)' }, null, { boxWidth: 80, boxHeight: 30 }),
    { matrix: [1, 0, 0, 1, 40, 0], origin: undefined },
  );
  assert.deepEqual(
    readCssStyleTransform({ transform: { a: 1, b: 0, c: 0, d: 1, tx: 4, ty: 5 }, 'transform-origin': 'left top' }),
    { matrix: [1, 0, 0, 1, 4, 5], origin: 'left top' },
  );
  assert.deepEqual(
    readCssStyleTransform({ transform: null, transformRef: 1 }, { transforms: [[1, 0, 0, 1, 0, 0], [2, 0, 0, 2, 3, 4]] }),
    { matrix: [2, 0, 0, 2, 3, 4], origin: undefined },
  );
  assert.deepEqual(
    readCssStyleTransform({ transform: 1 }, { transforms: [[1, 0, 0, 1, 1, 1], [1, 0, 0, 1, 2, 2]] }),
    { matrix: [1, 0, 0, 1, 2, 2], origin: undefined },
  );
  assert.deepEqual(
    readCssStyleTransform(
      { transform: { matrix: [1, 0, 0, 1, 0, 0], pctW: [-50, 0], pctH: [0, 0] } },
      null,
      { boxWidth: 200, boxHeight: 100 },
    ),
    { matrix: [1, 0, 0, 1, -100, 0], origin: undefined },
  );
  assert.equal(readCssStyleTransform({ transform: 'none' }), null);
  assert.equal(readCssStyleTransform({ transform: 'bogus(1)' }), null);
  assert.equal(readCssStyleTransform({ transform: [1, 2, 3] }), null);
  assert.equal(readCssStyleTransform({ transform: 'none', transformRef: 99 }, { transforms: [[1, 0, 0, 1, 0, 0]] }), null);
  assert.equal(readCssStyleTransform(null), null);
  assert.equal(readCssStyleTransform({}), null);
  assert.equal(readCssStyleTransform(42), null);

  // StyleRecord TRANSFORM_REF: AUX_NONE default is no transform, handle 0 is a valid table index.
  const rec = createStyleRecord();
  assert.equal(readCssStyleTransform(rec, { transforms: [[1, 0, 0, 1, 5, 5]] }), null);
  writeStyleU32(rec, STYLE_U32.TRANSFORM_REF, 0);
  assert.deepEqual(
    readCssStyleTransform(rec, { transforms: [[1, 0, 0, 1, 5, 5]] }),
    { matrix: [1, 0, 0, 1, 5, 5], origin: undefined },
  );
  assert.deepEqual(
    readCssStyleTransform(rec.buffer, { transform: [[0, 1, -1, 0, 10, 0]] }),
    { matrix: [0, 1, -1, 0, 10, 0], origin: undefined },
  );
  assert.deepEqual(
    readCssStyleTransform(new Uint32Array(rec.buffer), { transforms: [[2, 0, 0, 2, 0, 0]] }),
    { matrix: [2, 0, 0, 2, 0, 0], origin: undefined },
  );
  const rec2 = createStyleRecord();
  writeStyleU32(rec2, STYLE_U32.TRANSFORM_REF, 2);
  assert.deepEqual(
    readCssStyleTransform(rec2, { transforms: [[1, 0, 0, 1, 0, 0], [1, 0, 0, 1, 1, 1], [3, 0, 0, 3, 4, 4]] }),
    { matrix: [3, 0, 0, 3, 4, 4], origin: undefined },
  );
  const recOutOfRange = createStyleRecord();
  writeStyleU32(recOutOfRange, STYLE_U32.TRANSFORM_REF, 7);
  assert.equal(readCssStyleTransform(recOutOfRange, { transforms: [[1, 0, 0, 1, 0, 0]] }), null);
  assert.equal(readCssStyleTransform(rec, null), null, 'handle without side tables');

  // Fake styleRecord fallback + TRANSFORM_REF priority over direct .transform.
  const fake = { f32: new Float32Array(80), u32: new Uint32Array(80) };
  assert.equal(readCssStyleTransform(fake, null), null);
  fake.transform = [1, 0, 0, 1, 6, 7];
  fake.transformOrigin = '0 0';
  assert.deepEqual(readCssStyleTransform(fake, null), { matrix: [1, 0, 0, 1, 6, 7], origin: '0 0' });
  fake.transform = 'scale(2)';
  assert.deepEqual(readCssStyleTransform(fake, null), { matrix: [2, 0, 0, 2, 0, 0], origin: '0 0' });
  const recPriority = createStyleRecord();
  writeStyleU32(recPriority, STYLE_U32.TRANSFORM_REF, 0);
  recPriority.transform = [9, 0, 0, 9, 0, 0];
  assert.deepEqual(
    readCssStyleTransform(recPriority, { transforms: [[1, 0, 0, 1, 2, 3]] }),
    { matrix: [1, 0, 0, 1, 2, 3], origin: undefined },
  );
  assert.deepEqual(
    readCssStyleTransform({ transform: null, transformRef: 2 }, { transform: [[1, 0, 0, 1, 0, 0], null, [0, 1, -1, 0, 5, 0]] }),
    { matrix: [0, 1, -1, 0, 5, 0], origin: undefined },
  );
  const throwing = { get transform() { throw new Error('boom'); } };
  assert.equal(readCssStyleTransform(throwing), null);
});
