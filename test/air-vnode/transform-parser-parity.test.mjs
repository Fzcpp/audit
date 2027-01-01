import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  composeTransformMatrix,
  inverseTransform,
  inverseTransformPoint,
  normalizeTransformMatrix,
  transformPoint,
} from '../../src/air-input/transform.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { createHitCoreAdapter } from '../../src/air-input/hit-core-adapter.mjs';
import {
  computeCssTransformMatrix,
  normalizeCssTransformMatrix,
  parseCssTransformList,
} from '../../src/air-contracts/transform-parse.mjs';

const BOX = { width: 200, height: 100 };
const AIR_INPUT_OPTS = { boxWidth: BOX.width, boxHeight: BOX.height };
const CANONICAL_OPTS = { percentBaseWidth: BOX.width, percentBaseHeight: BOX.height };

const CORE = loadCoreWasm({
  bytes: new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))),
});
const hitAdapter = createHitCoreAdapter({ core: CORE });
after(() => {
  hitAdapter.dispose();
});

function assertClose(actual, expected, eps = 1e-9, msg = 'value') {
  assert.ok(
    typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${msg}: expected ${expected} (+/-${eps}), got ${actual}`,
  );
}

function assertMatrixClose(actual, expected, eps = 1e-9, msg = 'matrix') {
  assert.ok(actual && actual.length === 6, `${msg}: expected 6-tuple, got ${JSON.stringify(actual)}`);
  for (let i = 0; i < 6; i += 1) assertClose(actual[i], expected[i], eps, `${msg}[${i}]`);
}

function assertPointClose(actual, expected, eps = 1e-9) {
  assert.ok(actual, 'point must exist');
  assertClose(actual.x, expected.x, eps, 'point.x');
  assertClose(actual.y, expected.y, eps, 'point.y');
}

function matrixEqual(a, b, eps = 1e-9) {
  if (a === null || b === null) return a === b;
  if (a.length !== 6 || b.length !== 6) return false;
  for (let i = 0; i < 6; i += 1) {
    if (!Number.isFinite(a[i]) || !Number.isFinite(b[i]) || Math.abs(a[i] - b[i]) > eps) return false;
  }
  return true;
}

const PARITY_STRINGS = [
  // translations
  'translate(50%,10px)', 'translate(50%, 25%)', 'translate(10px)', 'translate(0,0)',
  'translate(-10px, -20px)', 'translate(1.5em, 2rem)', 'translate(10vw, 10vh)',
  'translate(10, 20)', 'translate(10px 20px)', 'translate(1e2px, 2e1px)',
  'translateX(10px)', 'translateY(10px)', 'translateX(50%)', 'translateY(50%)',
  'translate3d(10px,20px,0)', 'translate3d(10px,20px,5px)', 'translateZ(10px)',
  'translateZ(50%)', 'translateZ(bogus)', 'translate3d(10%, 20%, 5px)',
  // rotations
  'rotate(45deg)', 'rotate(0.25turn)', 'rotate(100grad)', 'rotate(1.5708rad)',
  'rotate(-90deg)', 'rotate(0)', 'rotate(45)', 'rotate(360deg)', 'rotateZ(45deg)',
  'rotate3d(1,1,0,45deg)', 'rotate3d(0,0,1,45deg)', 'rotate3d(0,0,2,90deg)',
  'rotate3d(0,0,-2,90deg)', 'rotate3d(0,0,-1,-90deg)', 'rotate3d(0,0,0,360deg)',
  'rotate3d(0,0,0,45deg)', 'rotateX(0deg)', 'rotateY(360deg)', 'rotateX(10deg)',
  'rotateY(10deg)', 'rotateX(45deg)',
  // scales
  'scale(1.5)', 'scale(1.2,0.8)', 'scale(1.2 0.8)', 'scale(50%)', 'scale(50%, 25%)',
  'scaleX(2)', 'scaleY(0.5)', 'scaleX(-1) scaleY(-1)', 'scale3d(2, 3, 4)',
  'scaleZ(2)', 'scaleZ(150%)', 'scale()', 'scaleX()', 'scale(abc)', 'scale(0)',
  'scale(-1, 1)',
  // skews
  'skew(10deg,5deg)', 'skew(10deg)', 'skewX(10deg)', 'skewY(10deg)',
  'skew(45deg, 45deg)', 'skewX(45deg)', 'skewY(-45deg)', 'skewX(12deg)',
  'skew(calc(10), calc(5))',
  // matrices
  'matrix(1,2,3,4,5,6)', 'matrix(1 2 3 4 5 6)', 'matrix(1, 0, 0, 1, 10, 20)',
  'matrix(0,1,-1,0,100,0)', 'matrix(1,0,0,1,0,0)', 'matrix(+1,-2,.5,4e1,5,6)',
  'matrix(1e2, 0, 0, 2.5e-1, 1e1, -2e0)', 'matrix(1,2,3,4,5)', 'matrix(1,2,3,4,5,6,7)',
  'matrix3d(1,0,0,0, 0,1,0,0, 0,0,1,0, 10,20,0,1)',
  'matrix3d(1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16)',
  'matrix3d(1,0,0,0, 0,1,0,0.5, 0,0,1,0, 10,20,0,1)',
  // true 3D / unknown
  'perspective(800px)', 'perspective(none)', 'perspective(0px) translate(1px, 2px)', 'foo(1)',
  // chains and composition order
  'translate(10px, 20px) rotate(45deg) scale(1.2)',
  'translate(50%, 50%) rotate(30deg) scale(2)',
  'translate(10px, 0px) rotate(90deg)', 'rotate(90deg) translate(10px, 0px)',
  'scale(2) translate(10px, 20px)', 'translate(10px, 20px) scale(2)',
  'translate(10px) rotate(45deg) scale(1.2) skewX(10deg) matrix(1,0,0,1,5,5)',
  'matrix(1,0,0,1,10,0) translate(50%,0)', 'translate(50%,0) matrix(2,0,0,2,0,0)',
  'rotate(45deg)translate(10px,20px)', 'translate(10px)  rotate(45deg)',
  'translateX(5px) translateZ(3px) scaleZ(2) rotateZ(90deg)',
  // calc and var
  'translate(calc(10px + 5px))', 'translate(calc(50% + 10px), 20px)',
  'translate(calc(100% / 4))', 'translate(calc(50% * 2))',
  'translate(calc(clamp(10px, 20px, 30px)))', 'translate(calc(min(50%, 100px)))',
  'translate(calc(10))', 'translate(calc(45deg))', 'rotate(calc(90))',
  'rotate(calc(45deg))', 'scale(calc(2))', 'scale(calc(2px))',
  'matrix(calc(1), 0, 0, calc(1), 5, 6)', 'translate(calc(10px) calc(20px))',
  'translate(var(--x))', 'translate(calc(var(--x) + 1px))',
  // whitespace / case / lenient separators
  '  translate( 10px , 20px )  ', 'translate(10px,,20px)', 'translate(10px,)',
  'translate(,10px)', ',translate(10px)', 'translate(10px) , rotate(45deg)',
  'translate(10px),rotate(45deg)', 'translate(10PX, 20PX)', 'ROTATE(45DEG)',
  'TranslateX(10px)', 'translate(50% , 25%)',
  // invalid values / keywords / malformed syntax
  '', '   ', 'none', 'NONE', 'None', 'initial', 'inherit', 'unset', 'revert',
  'rotate(45deg', 'translate()', 'translate(10px) garbage', 'rotate(45foo)',
  'translate(1px, 2px, 3px)', 'translate(10px) none', 'translate(10px)()',
  'translate(10px))', '((translate(10px))', 'translate(10px) rotate(45deg) bogus',
  'matrix(1,2,3,4,5,6) junk', 'translate(10px) rotate(45deg', 'translate(1.5em)',
  'translate(2rem, 1em)', 'skew()', 'skew(1deg,2deg,3deg)', 'translate(calc(10px-5px))',
  'translate(calc(10% * 10%))', 'scale(calc(50%))',
];

test('(a) 120+ transform strings yield identical matrices from air-input and canonical production parsers', () => {
  let validCount = 0;
  let invalidCount = 0;
  for (const input of PARITY_STRINGS) {
    const fromTransform = normalizeTransformMatrix(input, AIR_INPUT_OPTS);
    const fromCanonical = computeCssTransformMatrix(input, CANONICAL_OPTS);
    const fromNormalizedCanonical = normalizeCssTransformMatrix(input, CANONICAL_OPTS);
    const ok = matrixEqual(fromTransform, fromCanonical)
      && matrixEqual(fromTransform, fromNormalizedCanonical);
    assert.ok(
      ok,
      `parity mismatch for ${JSON.stringify(input)}: air-input=${JSON.stringify(fromTransform)} canonical=${JSON.stringify(fromCanonical)} normalized=${JSON.stringify(fromNormalizedCanonical)}`,
    );
    if (fromTransform === null) invalidCount += 1;
    else validCount += 1;
  }
  assert.ok(PARITY_STRINGS.length >= 120, `expected 120+ probe strings, got ${PARITY_STRINGS.length}`);
  assert.ok(validCount >= 80, `expected 80+ accepted strings for matrix parity, got ${validCount}`);
  assert.ok(invalidCount >= 25, `expected 25+ rejected strings for null parity, got ${invalidCount}`);
});

test('(a2) matrix record/array inputs resolve identically through both wrappers, including percent records', () => {
  const arrayWithPct = [1, 0, 0, 1, 0, 0];
  arrayWithPct.pctW = [-50, 0];
  arrayWithPct.pctH = [0, -25];
  const inputs = [
    [1, 2, 3, 4, 5, 6],
    new Float32Array([1, 0, 0, 1, 10, 20]),
    { a: 1, b: 0, c: 0, d: 1, tx: 5, ty: 6 },
    { a: 2, b: 0, c: 0, d: 3, e: 4, f: 5 },
    { matrix: [1, 0, 0, 1, 7, 8] },
    { matrix: [1, 0, 0, 1, 0, 0], pctW: [-50, 0], pctH: [0, -25] },
    { matrix: [1, 0, 0, 1, 5, 0], pctX: 10, pctY: -50 },
    arrayWithPct,
  ];
  for (const value of inputs) {
    const fromTransform = normalizeTransformMatrix(value, AIR_INPUT_OPTS);
    const fromCanonical = normalizeCssTransformMatrix(value, CANONICAL_OPTS);
    assert.ok(
      matrixEqual(fromTransform, fromCanonical),
      `record parity mismatch for ${JSON.stringify(value)}: transform=${JSON.stringify(fromTransform)} canonical=${JSON.stringify(fromCanonical)}`,
    );
  }
  assert.deepEqual(
    normalizeTransformMatrix({ matrix: [1, 0, 0, 1, 0, 0], pctW: [-50, 0], pctH: [0, -25] }, AIR_INPUT_OPTS),
    [1, 0, 0, 1, -100, -25],
  );
  assert.deepEqual(
    normalizeCssTransformMatrix({ matrix: [1, 0, 0, 1, 0, 0], pctW: [-50, 0], pctH: [0, -25] }, CANONICAL_OPTS),
    [1, 0, 0, 1, -100, -25],
  );
});

test('(a3) air-input viewport/fontSize options keep working; default no-viewport/no-fontSize parsing keeps its 16px em default', () => {
  assert.deepEqual(
    normalizeTransformMatrix('translate(10vw, 10vh)', {
      boxWidth: 200,
      boxHeight: 100,
      viewport: { width: 1000, height: 500 },
    }),
    [1, 0, 0, 1, 100, 50],
  );
  assert.equal(normalizeTransformMatrix('translate(10vw, 10vh)', AIR_INPUT_OPTS), null);
  assert.equal(normalizeCssTransformMatrix('translate(10vw, 10vh)', CANONICAL_OPTS), null);
  assert.deepEqual(
    normalizeTransformMatrix('translate(1em, 2rem)', { boxWidth: 200, boxHeight: 100, fontSize: 20 }),
    [1, 0, 0, 1, 20, 40],
  );
  assert.deepEqual(normalizeTransformMatrix('translate(1em, 2rem)', AIR_INPUT_OPTS), [1, 0, 0, 1, 16, 32]);
  assert.deepEqual(normalizeCssTransformMatrix('translate(1em, 2rem)', CANONICAL_OPTS), [1, 0, 0, 1, 16, 32]);
});

test('(b) spec spot checks: translate/rotate order, percentage box resolution and matrix mapping', () => {
  // translate before rotate shifts the origin to (10, 0); rotate before translate moves it to (0, 10).
  const translateThenRotate = 'translate(10px, 0px) rotate(90deg)';
  const rotateThenTranslate = 'rotate(90deg) translate(10px, 0px)';
  const m1 = normalizeTransformMatrix(translateThenRotate, AIR_INPUT_OPTS);
  const m1Canonical = normalizeCssTransformMatrix(translateThenRotate, CANONICAL_OPTS);
  const m2 = normalizeTransformMatrix(rotateThenTranslate, AIR_INPUT_OPTS);
  const m2Canonical = normalizeCssTransformMatrix(rotateThenTranslate, CANONICAL_OPTS);
  assert.deepEqual(m1, [0, 1, -1, 0, 10, 0]);
  assert.deepEqual(m1Canonical, [0, 1, -1, 0, 10, 0]);
  assert.deepEqual(m2, [0, 1, -1, 0, 0, 10]);
  assert.deepEqual(m2Canonical, [0, 1, -1, 0, 0, 10]);
  assert.deepEqual(transformPoint(m1, 0, 0), { x: 10, y: 0 });
  assert.deepEqual(transformPoint(m2, 0, 0), { x: 0, y: 10 });
  assert.notDeepEqual(m1, m2);
  assert.deepEqual(transformPoint('translate(10px, 0px) scale(2)', 10, 20), { x: 30, y: 40 });
  assert.deepEqual(transformPoint('scale(2) translate(10px, 0px)', 10, 20), { x: 40, y: 40 });

  // Percentage translate resolves against box width/height (200x100 -> (100, 50)).
  for (const css of ['translate(50%, 50%)', 'translateX(50%) translateY(50%)']) {
    assert.deepEqual(normalizeTransformMatrix(css, AIR_INPUT_OPTS), [1, 0, 0, 1, 100, 50], css);
    assert.deepEqual(normalizeCssTransformMatrix(css, CANONICAL_OPTS), [1, 0, 0, 1, 100, 50], css);
    assert.deepEqual(computeCssTransformMatrix(css, CANONICAL_OPTS), [1, 0, 0, 1, 100, 50], css);
  }

  // matrix(a,b,c,d,e,f) maps directly to [a,b,c,d,tx,ty] and applies x'=a*x+c*y+tx, y'=b*x+d*y+ty.
  const matrixCss = 'matrix(1.5, 2, -3, 4, 5, 6)';
  assert.deepEqual(normalizeTransformMatrix(matrixCss, AIR_INPUT_OPTS), [1.5, 2, -3, 4, 5, 6]);
  assert.deepEqual(normalizeCssTransformMatrix(matrixCss, CANONICAL_OPTS), [1.5, 2, -3, 4, 5, 6]);
  assert.deepEqual(transformPoint(matrixCss, 1, 1), { x: 1.5 + -3 + 5, y: 2 + 4 + 6 });
  assert.deepEqual(transformPoint([1.5, 2, -3, 4, 5, 6], 0, 1), { x: 2, y: 10 });

  // Three-function chain and skew matrix remain consistent in both wrappers.
  assertMatrixClose(normalizeTransformMatrix('translate(10px, 0px) scale(2) rotate(90deg)', AIR_INPUT_OPTS), [0, 2, -2, 0, 10, 0]);
  assertMatrixClose(normalizeCssTransformMatrix('translate(10px, 0px) scale(2) rotate(90deg)', CANONICAL_OPTS), [0, 2, -2, 0, 10, 0]);
  assertMatrixClose(normalizeTransformMatrix('skew(45deg, 45deg)', AIR_INPUT_OPTS), [1, 1, 1, 1, 0, 0]);
  assertMatrixClose(normalizeCssTransformMatrix('skew(45deg, 45deg)', CANONICAL_OPTS), [1, 1, 1, 1, 0, 0]);
});

test('(b2) 3D functions reduce consistently across both wrappers and true 3D stays null', () => {
  const projected = [
    ['translate3d(10px, 20px, 0)', [1, 0, 0, 1, 10, 20]],
    ['translate3d(10px, 20px, 5px)', [1, 0, 0, 1, 10, 20]],
    ['translateZ(10px)', [1, 0, 0, 1, 0, 0]],
    ['scale3d(2, 3, 4)', [2, 0, 0, 3, 0, 0]],
    ['scaleZ(150%)', [1, 0, 0, 1, 0, 0]],
    ['rotate3d(0, 0, 1, 90deg)', [0, 1, -1, 0, 0, 0]],
    ['rotate3d(0, 0, -1, 90deg)', [0, -1, 1, 0, 0, 0]],
    ['rotateZ(90deg)', [0, 1, -1, 0, 0, 0]],
    ['rotateX(0deg)', [1, 0, 0, 1, 0, 0]],
    ['rotateY(360deg)', [1, 0, 0, 1, 0, 0]],
    ['matrix3d(1,0,0,0, 0,1,0,0, 0,0,1,0, 10,20,0,1)', [1, 0, 0, 1, 10, 20]],
  ];
  for (const [css, expected] of projected) {
    const fromTransform = normalizeTransformMatrix(css, AIR_INPUT_OPTS);
    const fromCanonical = normalizeCssTransformMatrix(css, CANONICAL_OPTS);
    assertMatrixClose(fromTransform, expected, 1e-9, `${css} air-input`);
    assertMatrixClose(fromCanonical, expected, 1e-9, `${css} canonical`);
  }
  const rejected = [
    'perspective(800px)',
    'perspective(500px)',
    'perspective(none)',
    'perspective(0px) translate(1px, 2px)',
    'rotateX(30deg)',
    'rotateY(-30deg)',
    'rotate3d(1, 1, 0, 45deg)',
    'rotate3d(0, 0, 0, 45deg)',
    'matrix3d(1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16)',
    'matrix3d(1,0,0,0, 0,1,0,0.5, 0,0,1,0, 10,20,0,1)',
  ];
  for (const css of rejected) {
    assert.equal(normalizeTransformMatrix(css, AIR_INPUT_OPTS), null, `${css} air-input`);
    assert.equal(normalizeCssTransformMatrix(css, CANONICAL_OPTS), null, `${css} canonical`);
  }
});

test('(c) invalid inputs are rejected identically by both wrappers (null parity)', () => {
  const invalid = [
    '', '   ', 'none', 'NONE', 'None', 'initial', 'inherit', 'unset', 'revert', 'auto',
    'foo(1)', 'bogus', 'translate()', 'translate(10px) garbage', 'translate(10px',
    'translate(10px))', '((translate(10px))', 'translate(10px)()',
    'translate(1px, 2px, 3px)', 'translateX(1px, 2px)', 'rotate(45foo)', 'rotate(45deg',
    'rotate()', 'skew()', 'skewX(10deg, 5deg)', 'scale(abc)', 'scale(1, 2, 3)',
    'matrix(1,2,3,4,5)', 'matrix(1,2,3,4,5,6,7)', 'matrix(1,2,3,4,5,six)',
    'perspective(800px)', 'rotateX(45deg)', 'rotateY(45deg)', 'rotate3d(1,1,0,45deg)',
    'matrix3d(1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16)',
    'translate(var(--x))', 'translate(calc(var(--x)))', 'translate(calc(10px-5px))',
    'translate(calc(10))', 'translate(calc(45deg))', 'rotate(calc(45deg))',
    'scale(calc(2px))', 'translate(calc(min(50%, 100px)))',
    'translate(10px) none', 'translate(10px) rotate(45deg) bogus',
  ];
  for (const input of invalid) {
    const fromTransform = normalizeTransformMatrix(input, AIR_INPUT_OPTS);
    const fromCanonical = normalizeCssTransformMatrix(input, CANONICAL_OPTS);
    assert.equal(fromTransform, null, `air-input should reject ${JSON.stringify(input)}`);
    assert.equal(fromCanonical, null, `canonical should reject ${JSON.stringify(input)}`);
    assert.equal(fromTransform, fromCanonical, `null parity for ${JSON.stringify(input)}`);
  }
  for (const bad of [null, undefined, 42, true, {}, [], [1, 2, 3], { a: 1 }, { matrix: {} }]) {
    assert.equal(normalizeTransformMatrix(bad, AIR_INPUT_OPTS), null, JSON.stringify(bad));
    assert.equal(normalizeCssTransformMatrix(bad, CANONICAL_OPTS), null, JSON.stringify(bad));
  }
});

function hitTestAtPoint(box, style, x, y) {
  const node = {
    nodeType: 1,
    tagName: 'DIV',
    childNodes: [],
    style,
    _layoutRect: () => box,
  };
  return hitAdapter.collectHitElementsAtPoint({ documentElement: node }, x, y).includes(node);
}

test('(d) hit-test inverse consistency: forward matrix then kernel hit-test/inverse maps back to local within 1e-6', () => {
  const box = { x: 100, y: 50, width: 80, height: 40 };
  const cases = [
    { css: 'translate(30px, 40px)', origin: undefined },
    { css: 'rotate(90deg)', origin: undefined },
    { css: 'rotate(37deg)', origin: '0 0' },
    { css: 'scale(2)', origin: '0 0' },
    { css: 'skewX(20deg)', origin: undefined },
    { css: 'scale(1.5, 0.75) rotate(20deg) skewX(10deg)', origin: undefined },
    { css: 'translate(10px, 20px) rotate(45deg) scale(1.2)', origin: 'left top' },
    { css: 'matrix(1.2, 0.3, -0.4, 0.9, 15, -7)', origin: '25% 75%' },
    { css: 'translate(50%, 25%) rotate(10deg)', origin: undefined },
  ];
  const localInside = [
    { x: 5, y: 4 },
    { x: box.width / 2, y: box.height / 2 },
    { x: box.width * 0.83, y: box.height * 0.21 },
  ];
  const localRoundTrip = [{ x: 0, y: 0 }, ...localInside];
  const localOutside = [
    { x: -5, y: box.height / 2 },
    { x: box.width + 3, y: box.height + 2 },
  ];
  for (const { css, origin } of cases) {
    const localMatrix = normalizeTransformMatrix(css, { boxWidth: box.width, boxHeight: box.height });
    assert.ok(localMatrix, `${css} parsed`);
    const canonicalMatrix = normalizeCssTransformMatrix(css, { percentBaseWidth: box.width, percentBaseHeight: box.height });
    assertMatrixClose(canonicalMatrix, localMatrix, 1e-9, `${css} parser parity`);
    const docMatrix = composeTransformMatrix(localMatrix, origin, box);
    assert.ok(docMatrix, `${css} composed`);
    assertMatrixClose(
      composeTransformMatrix(canonicalMatrix, origin, box),
      docMatrix,
      1e-9,
      `${css} composed matrix parity`,
    );
    const inverse = inverseTransform(docMatrix);
    assert.ok(inverse, `${css} invertible`);
    assertMatrixClose(
      [
        docMatrix[0] * inverse[0] + docMatrix[2] * inverse[1],
        docMatrix[1] * inverse[0] + docMatrix[3] * inverse[1],
        docMatrix[0] * inverse[2] + docMatrix[2] * inverse[3],
        docMatrix[1] * inverse[2] + docMatrix[3] * inverse[3],
        docMatrix[0] * inverse[4] + docMatrix[2] * inverse[5] + docMatrix[4],
        docMatrix[1] * inverse[4] + docMatrix[3] * inverse[5] + docMatrix[5],
      ],
      [1, 0, 0, 1, 0, 0],
      1e-6,
      `${css} D * D^-1`,
    );
    const style = origin === undefined ? { transform: css } : { transform: css, transformOrigin: origin };
    for (const local of localRoundTrip) {
      const docPt = transformPoint(docMatrix, box.x + local.x, box.y + local.y);
      assert.ok(docPt, `${css} forward point`);
      const back = inverseTransformPoint(docMatrix, docPt);
      assert.ok(back, `${css} inverse point`);
      assertPointClose(back, { x: box.x + local.x, y: box.y + local.y }, 1e-6);
      assertPointClose({ x: back.x - box.x, y: back.y - box.y }, local, 1e-6);
    }
    for (const local of localInside) {
      const docPt = transformPoint(docMatrix, box.x + local.x, box.y + local.y);
      assert.ok(docPt, `${css} forward interior point`);
      assert.equal(hitTestAtPoint(box, style, docPt.x, docPt.y), true, `${css} hits at transformed local ${JSON.stringify(local)}`);
    }
    for (const local of localOutside) {
      const docPt = transformPoint(docMatrix, box.x + local.x, box.y + local.y);
      assert.ok(docPt, `${css} forward outside point`);
      const back = inverseTransformPoint(docMatrix, docPt);
      assertPointClose({ x: back.x - box.x, y: back.y - box.y }, local, 1e-6);
      assert.equal(hitTestAtPoint(box, style, docPt.x, docPt.y), false, `${css} misses at transformed local ${JSON.stringify(local)}`);
    }
  }
  // A pure translation moves the hit region: original center misses, translated center hits.
  const translateBox = { x: 100, y: 50, width: 80, height: 40 };
  const translateStyle = { transform: 'translate(30px, 40px)' };
  assert.equal(hitTestAtPoint(translateBox, translateStyle, 140, 70), false, 'original center no longer hits');
  assert.equal(hitTestAtPoint(translateBox, translateStyle, 170, 110), true, 'translated center hits');
  const translatedMatrix = composeTransformMatrix(
    normalizeTransformMatrix('translate(30px, 40px)', { boxWidth: 80, boxHeight: 40 }),
    undefined,
    translateBox,
  );
  assertPointClose(inverseTransformPoint(translatedMatrix, 170, 110), { x: 140, y: 70 }, 1e-6);
});

test('(d2) singular transforms are unhittable and have no inverse in both pipelines', () => {
  const box = { x: 0, y: 0, width: 100, height: 100 };
  const localMatrix = normalizeTransformMatrix('scale(0)', { boxWidth: 100, boxHeight: 100 });
  assert.deepEqual(localMatrix, [0, 0, 0, 0, 0, 0]);
  assert.deepEqual(normalizeCssTransformMatrix('scale(0)', { percentBaseWidth: 100, percentBaseHeight: 100 }), [0, 0, 0, 0, 0, 0]);
  const docMatrix = composeTransformMatrix(localMatrix, undefined, box);
  assert.ok(docMatrix);
  assert.equal(inverseTransform(docMatrix), null);
  assert.equal(inverseTransformPoint(docMatrix, 50, 50), null);
  assert.equal(hitTestAtPoint(box, { transform: 'scale(0)' }, 50, 50), false, 'singular scale(0) never hits');
  assert.equal(hitTestAtPoint(box, { transform: 'matrix(2, 4, 1, 2, 0, 0)' }, 50, 50), false, 'singular matrix never hits');
});

test('canonical transform parser: parsed record percent coefficients and composed matrices match CSS spec literals', () => {
  // The retired air-style JS value module re-exported this canonical parser
  // with === identity; the canonical module is now the only import site.
  assert.deepEqual(
    computeCssTransformMatrix('translate(10px, 20px) rotate(90deg)', CANONICAL_OPTS),
    [0, 1, -1, 0, 10, 20],
  );
  const parsed = parseCssTransformList('translate(50%, 0) scale(2)');
  assert.ok(parsed);
  // 50% stays symbolic in pctW (percent coefficient = 50) so callers can
  // resolve it against any box; the static matrix carries the scale only.
  assert.deepEqual(parsed.pctW, [50, 0]);
  assert.deepEqual(parsed.pctH, [0, 0]);
  assert.deepEqual(parsed.matrix, [2, 0, 0, 2, 0, 0]);
  // Against a 200x100 box: translate 50% = 100px, then scale(2) doubles the
  // translation term -> [2, 0, 0, 2, 100, 0].
  assert.deepEqual(computeCssTransformMatrix('translate(50%, 0) scale(2)', CANONICAL_OPTS), [2, 0, 0, 2, 100, 0]);
});
