import test from 'node:test';
import assert from 'node:assert/strict';

import {
  clientToDocumentPoint,
  documentToClientPoint,
  normalizeClientPoint,
  normalizeScrollOffsets,
  rectContainsPoint,
} from '../../src/air-input/geometry.mjs';
import { createHitCoreAdapter } from '../../src/air-input/hit-core-adapter.mjs';
import {
  getHitRect,
  normalizeTransformMatrix,
  readStyleTransform,
  documentToLocalPoint,
  inverseTransform,
  inverseTransformPoint,
  localToDocumentPoint,
  localToScreenPoint,
  offsetPointOf,
  screenToLocalPoint,
  transformPoint,
} from '../../src/air-input/transform.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { resolveTransformPercentMatrix } from '../../src/air-style/transform-percent.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  resolveValueCoreAdapter,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import fs from 'node:fs';
import { layoutTree } from '../air-layout/helpers.mjs';
import { STYLE_V2_SIDE_REF } from '../../src/air-contracts/style-record-v2.mjs';
import { doc, el } from '../air-style/helpers.mjs';

// The transform parser lives in the unified value core; bind the committed
// dist core once so `parseTransform` returns the kernel's {matrix, pctW, pctH}
// record (the retired JS value parser is not consulted as an oracle).
const TRANSFORM_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(fs.readFileSync(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  ))),
  {},
).exports;
const priorValueProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(createValueCoreAdapter({
  exports: TRANSFORM_CORE_EXPORTS,
  memory: TRANSFORM_CORE_EXPORTS.memory,
}));
const HIT_CORE = {
  exports: TRANSFORM_CORE_EXPORTS,
  memory: TRANSFORM_CORE_EXPORTS.memory,
  capabilities: TRANSFORM_CORE_EXPORTS.air_core_capabilities(),
};
const hitAdapter = createHitCoreAdapter({ core: HIT_CORE });
test.after(() => {
  setValueCoreAdapterProvider(priorValueProvider);
  hitAdapter.dispose();
});

function parseTransform(css) {
  return resolveValueCoreAdapter().parseTransform(css);
}

function assertClose(actual, expected, eps = 1e-9, msg = 'value') {
  assert.ok(
    typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${msg}: expected ${expected} (+/-${eps}), got ${actual}`,
  );
}

function assertPointClose(actual, expected, eps = 1e-9) {
  assert.ok(actual && typeof actual === 'object', 'point must exist');
  assertClose(actual.x, expected.x, eps, 'point.x');
  assertClose(actual.y, expected.y, eps, 'point.y');
}

function assertMatrixClose(actual, expected, eps = 1e-12) {
  assert.ok(actual && actual.length === 6, 'matrix must be a 6-tuple');
  for (let i = 0; i < 6; i += 1) assertClose(actual[i], expected[i], eps, `m[${i}]`);
}

function assertFinitePoint(p) {
  assert.ok(p && Number.isFinite(p.x) && Number.isFinite(p.y), `point must be finite, got ${JSON.stringify(p)}`);
}



const BOX = { x: 100, y: 100, width: 50, height: 50 };
const SCROLL = { scrollX: 5, scrollY: 7 };

test('inverseTransform uses det = a*d - b*c (no b/c swap, negative-det safe)', () => {
  // m = [2, 1, -1, 3, 10, 20], det = 2*3 - 1*(-1) = 7.
  // inv = [d, -b, -c, a, c*ty - d*tx, b*tx - a*ty] / det
  //     = [3, -1, 1, 2, -50, -30] / 7.
  assertMatrixClose(inverseTransform([2, 1, -1, 3, 10, 20]), [3 / 7, -1 / 7, 1 / 7, 2 / 7, -50 / 7, -30 / 7]);
  assert.deepEqual(transformPoint([2, 1, -1, 3, 10, 20], 3, 4), { x: 12, y: 35 });
  assertPointClose(inverseTransformPoint([2, 1, -1, 3, 10, 20], 12, 35), { x: 3, y: 4 });

  // Negative determinant (x-flip): det = -1 must not drop the sign.
  assertMatrixClose(inverseTransform([-1, 0, 0, 1, 5, 5]), [-1, 0, 0, 1, 5, -5]);
  assert.deepEqual(transformPoint([-1, 0, 0, 1, 5, 5], 3, 4), { x: 2, y: 9 });
  assertPointClose(inverseTransformPoint([-1, 0, 0, 1, 5, 5], 2, 9), { x: 3, y: 4 });

  // Rotation 90deg: inverse is rotation -90deg, i.e. [0, -1, 1, 0, 0, 0].
  assertMatrixClose(inverseTransform('rotate(90deg)'), [0, -1, 1, 0, 0, 0]);
});

test('singular / non-invertible matrices degrade to null, never NaN or Infinity points', () => {
  for (const m of ['scale(0)', [0, 0, 0, 0, 10, 20], [2, 4, 1, 2, 0, 0], [1, 0, 0, 1e-15, 0, 0]]) {
    assert.equal(inverseTransform(m), null, `inverse of ${JSON.stringify(m)}`);
    assert.equal(inverseTransformPoint(m, 125, 125), null);
    assert.equal(screenToLocalPoint(BOX, m, 125, 125), null);
    assert.equal(offsetPointOf(BOX, m, { clientX: 125, clientY: 125 }), null);
    assert.equal(documentToLocalPoint(BOX, m, 125, 125), null);
  }
  // Forward mapping of a singular matrix is still defined (everything collapses
  // to the origin point) and must stay finite.
  assertFinitePoint(localToDocumentPoint(BOX, 'scale(0)', 10, 10));
  assertFinitePoint(localToScreenPoint(BOX, 'scale(0)', 10, 10));
  // Overflow in the forward product degrades to null rather than Infinity.
  assert.equal(transformPoint([1e308, 0, 0, 1e308, 0, 0], 10, 10), null);
  assert.equal(inverseTransform([1e200, 0, 0, 1e200, 0, 0]), null);
});

test('client <-> document conversion adds/subtracts scroll exactly once', () => {
  assert.deepEqual(clientToDocumentPoint(105, 113, SCROLL), { x: 110, y: 120 });
  assert.deepEqual(documentToClientPoint(110, 120, SCROLL), { x: 105, y: 113 });
  assert.deepEqual(documentToClientPoint({ x: 110, y: 120 }, SCROLL), { x: 105, y: 113 });
  assert.deepEqual(clientToDocumentPoint({ x: 105, y: 113 }, SCROLL), { x: 110, y: 120 });
  // scrollLeft/scrollTop element aliases are accepted.
  assert.deepEqual(clientToDocumentPoint(105, 113, { scrollLeft: 5, scrollTop: 7 }), { x: 110, y: 120 });
  // No scroll supplied behaves as zero offset (never NaN).
  assert.deepEqual(clientToDocumentPoint(105, 113), { x: 105, y: 113 });
  assert.deepEqual(documentToClientPoint(105, 113, null), { x: 105, y: 113 });
  assert.deepEqual(normalizeScrollOffsets({ scrollX: NaN, scrollTop: 7 }), { scrollX: 0, scrollY: 7 });
  assert.deepEqual(normalizeScrollOffsets(undefined), { scrollX: 0, scrollY: 0 });

  for (const p of [{ x: 0, y: 0 }, { x: -12.5, y: 3.25 }, { x: 999.5, y: -0.5 }]) {
    const client = documentToClientPoint(p, SCROLL);
    assertFinitePoint(client);
    assertPointClose(clientToDocumentPoint(client, SCROLL), p);
    assertPointClose(documentToClientPoint(clientToDocumentPoint(p, SCROLL), SCROLL), p);
  }
  assert.equal(clientToDocumentPoint(NaN, 1, SCROLL), null);
  assert.equal(documentToClientPoint(1, Infinity, SCROLL), null);
});

test('normalizeClientPoint prefers client+scroll, then page, then x/y — with no double scroll', () => {
  assert.deepEqual(normalizeClientPoint({ clientX: 105, clientY: 113 }, SCROLL), { x: 110, y: 120 });
  // pageX/pageY are already document coordinates: scroll must not be added again.
  assert.deepEqual(normalizeClientPoint({ pageX: 110, pageY: 120 }, SCROLL), { x: 110, y: 120 });
  assert.deepEqual(normalizeClientPoint({ x: 110, y: 120 }, SCROLL), { x: 110, y: 120 });
  // Non-finite client fields fall through to the next source instead of poisoning.
  assert.deepEqual(normalizeClientPoint({ clientX: NaN, clientY: 113, pageX: 110, pageY: 120 }, SCROLL), { x: 110, y: 120 });
  assert.deepEqual(normalizeClientPoint({ clientX: 105, clientY: Infinity, pageY: 120 }, SCROLL), { x: 110, y: 120 });
  assert.equal(normalizeClientPoint({ clientX: NaN, clientY: NaN }, SCROLL), null);
  assert.equal(normalizeClientPoint({}, SCROLL), null);
  assert.equal(normalizeClientPoint(null, SCROLL), null);
  assert.equal(normalizeClientPoint(105, SCROLL), null);
});

test('local <-> document mapping for identity, translate and scale(2) about the center origin', () => {
  assert.deepEqual(localToDocumentPoint(BOX, null, 10, 20), { x: 110, y: 120 });
  assert.deepEqual(documentToLocalPoint(BOX, null, 110, 120), { x: 10, y: 20 });
  assert.deepEqual(localToDocumentPoint(BOX, 'translate(30px, -10px)', 10, 20), { x: 140, y: 110 });
  assert.deepEqual(documentToLocalPoint(BOX, 'translate(30px, -10px)', 140, 110), { x: 10, y: 20 });

  // scale(2) about the default 50%/50% origin (box center 125,125):
  // corners (0,0)/(50,50) map to (75,75)/(175,175), center stays fixed.
  assert.deepEqual(localToDocumentPoint(BOX, 'scale(2)', 0, 0), { x: 75, y: 75 });
  assert.deepEqual(localToDocumentPoint(BOX, 'scale(2)', 50, 50), { x: 175, y: 175 });
  assert.deepEqual(documentToLocalPoint(BOX, 'scale(2)', 125, 125), { x: 25, y: 25 });
  assert.deepEqual(documentToLocalPoint(BOX, 'scale(2)', 75, 75), { x: 0, y: 0 });
});

test('local <-> document mapping for combined translate+scale and rotated boxes', () => {
  // translate(30,-10) scale(0.5) about center (125,125):
  // doc pt (110,120) -> rel (-15,-5) -> 0.5*rel + (30,-10) + center = (147.5, 112.5).
  assert.deepEqual(localToDocumentPoint(BOX, 'translate(30px, -10px) scale(0.5)', 10, 20), { x: 147.5, y: 112.5 });
  assert.deepEqual(documentToLocalPoint(BOX, 'translate(30px, -10px) scale(0.5)', 147.5, 112.5), { x: 10, y: 20 });

  // rotate(90deg) about the top-left corner: local (10,0) -> doc (100,110).
  const rot = { transform: 'rotate(90deg)', origin: '0 0' };
  assertPointClose(localToDocumentPoint(BOX, rot, 10, 0), { x: 100, y: 110 });
  assertPointClose(documentToLocalPoint(BOX, rot, 100, 110), { x: 10, y: 0 });
  // rotate(90deg) about the default center: local (10,20) -> doc (130,110).
  assertPointClose(localToDocumentPoint(BOX, 'rotate(90deg)', 10, 20), { x: 130, y: 110 });
  assertPointClose(documentToLocalPoint(BOX, 'rotate(90deg)', 130, 110), { x: 10, y: 20 });
});

test('localToScreenPoint(screenToLocalPoint(p)) round-trips for scaled/translated/rotated/flipped boxes', () => {
  const cases = [
    ['identity + scroll', null, { x: 10, y: 20 }, { scroll: SCROLL }],
    ['scale(2) + scroll', 'scale(2)', { x: 10, y: 20 }, { scroll: SCROLL }],
    ['scale(0.5)', 'scale(0.5)', { x: 49, y: 1 }, {}],
    ['rotate(37deg) origin 0 0 + scroll', { transform: 'rotate(37deg)', origin: '0 0' }, { x: 12, y: 34 }, { scroll: SCROLL }],
    ['rotate(90deg) center origin', 'rotate(90deg)', { x: 10, y: 20 }, {}],
    ['translate+scale', 'translate(30px, -10px) scale(0.5)', { x: 10, y: 20 }, {}],
    ['flip scale(-1,1)', 'scale(-1, 1)', { x: 10, y: 20 }, {}],
    ['skewX(20deg)', 'skewX(20deg)', { x: 10, y: 20 }, {}],
    ['raw matrix [2,1,-1,3,0,0]', [2, 1, -1, 3, 0, 0], { x: 3, y: 4 }, {}],
    ['zero-area box scale(2)', 'scale(2)', { x: 0, y: 0 }, {}],
  ];
  for (const [label, transform, p, opts] of cases) {
    const box = label.startsWith('zero-area') ? { x: 10, y: 10, width: 0, height: 0 } : BOX;
    const screen = localToScreenPoint(box, transform, p.x, p.y, opts);
    assertFinitePoint(screen);
    assertClose(screen.clientX, screen.x, 0, `${label} clientX alias`);
    assertClose(screen.clientY, screen.y, 0, `${label} clientY alias`);
    // Numeric, plain-object and {clientX, clientY} input forms must all agree.
    assertPointClose(screenToLocalPoint(box, transform, screen.x, screen.y, opts), p, 1e-9, label);
    assertPointClose(screenToLocalPoint(box, transform, screen, opts), p, 1e-9, `${label} (object form)`);
    assertPointClose(
      screenToLocalPoint(box, transform, { clientX: screen.clientX, clientY: screen.clientY }, opts),
      p, 1e-9, `${label} (clientX form)`,
    );
    // Document-space round-trip through the same box/transform.
    const doc = localToDocumentPoint(box, transform, p.x, p.y);
    assertFinitePoint(doc);
    assertPointClose(documentToLocalPoint(box, transform, doc), p, 1e-9, `${label} (document)`);
  }
});

test('offsetPointOf matches pointer offset semantics under scale, rotation-independent scroll and page coords', () => {
  // Center of a scale(2) box: pointer at the visual center is offset (25,25) local.
  assert.deepEqual(offsetPointOf(BOX, 'scale(2)', { x: 125, y: 125 }), { x: 25, y: 25 });
  assert.deepEqual(offsetPointOf(BOX, null, { clientX: 105, clientY: 113 }, { scroll: SCROLL }), { x: 10, y: 20 });
  // pageX/pageY express the same document point without any scroll adjustment.
  assert.deepEqual(offsetPointOf(BOX, null, { pageX: 110, pageY: 120 }, { scroll: SCROLL }), { x: 10, y: 20 });
  assert.deepEqual(offsetPointOf(BOX, null, { x: 110, y: 120 }), { x: 10, y: 20 });
  // The object returned by localToScreenPoint feeds straight back as an offset point.
  const screen = localToScreenPoint(BOX, 'scale(2)', 10, 20, { scroll: SCROLL });
  assertPointClose(offsetPointOf(BOX, 'scale(2)', screen, { scroll: SCROLL }), { x: 10, y: 20 });
  // Offsets are pure math (not hit testing): the right-edge point maps to x = width.
  assert.deepEqual(offsetPointOf(BOX, null, { x: 150, y: 125 }), { x: 50, y: 25 });
  assert.equal(rectContainsPoint(BOX, 150, 125), false, 'half-open containment still excludes the right edge');
});

test('scroll is applied consistently: mismatched scroll shifts the recovered local point', () => {
  const screenNoScroll = localToScreenPoint(BOX, null, 10, 20);
  const screenScrolled = localToScreenPoint(BOX, null, 10, 20, { scroll: SCROLL });
  assert.deepEqual(screenNoScroll, { x: 110, y: 120, clientX: 110, clientY: 120 });
  assert.deepEqual(screenScrolled, { x: 105, y: 113, clientX: 105, clientY: 113 });
  // Feeding the scrolled screen point back with the matching scroll recovers (10,20);
  // with zero scroll it recovers (5,13) — exactly the scroll difference, proving the
  // offset is applied once and in the right direction.
  assert.deepEqual(screenToLocalPoint(BOX, null, screenScrolled.x, screenScrolled.y, { scroll: SCROLL }), { x: 10, y: 20 });
  assert.deepEqual(screenToLocalPoint(BOX, null, screenScrolled.x, screenScrolled.y), { x: 5, y: 13 });
});

test('zero-area boxes and bad inputs never produce NaN', () => {
  const flat = { x: 10, y: 10, width: 0, height: 0 };
  assert.deepEqual(localToScreenPoint(flat, null, 0, 0), { x: 10, y: 10, clientX: 10, clientY: 10 });
  assert.deepEqual(screenToLocalPoint(flat, null, 10, 10), { x: 0, y: 0 });
  assertFinitePoint(localToScreenPoint(flat, 'scale(2)', 0, 0));
  assertPointClose(screenToLocalPoint(flat, 'scale(2)', 10, 10), { x: 0, y: 0 });

  assert.equal(screenToLocalPoint(BOX, null, NaN, 5), null);
  assert.equal(screenToLocalPoint(BOX, null, 5, Infinity), null);
  assert.equal(offsetPointOf(BOX, null, { clientX: NaN, clientY: 0 }), null);
  assert.equal(offsetPointOf(BOX, null, null), null);
  assert.equal(localToScreenPoint(null, null, 1, 1), null);
  assert.equal(localToScreenPoint({ x: 0, y: 0 }, null, 1, 1), null);
  assert.equal(screenToLocalPoint(BOX, 'bogus(', 125, 125), null);
  assert.equal(localToDocumentPoint(BOX, 'bogus(', 1, 1), null);
});

test("CSS 'none' transform degrades to identity in local/screen/offset helpers (P2-1)", () => {
  // Mirrors getHitRect: null/undefined/'none' all mean "no transform".
  const identityDoc = { x: 110, y: 120 };
  for (const t of [null, undefined, 'none', ' NONE ', 'None', 'matrix(1, 0, 0, 1, 0, 0)', [1, 0, 0, 1, 0, 0]]) {
    assert.deepEqual(localToDocumentPoint(BOX, t, 10, 20), identityDoc, `localToDocumentPoint(${JSON.stringify(t)})`);
    assert.deepEqual(documentToLocalPoint(BOX, t, 110, 120), { x: 10, y: 20 }, `documentToLocalPoint(${JSON.stringify(t)})`);
    assert.deepEqual(offsetPointOf(BOX, t, { x: 110, y: 120 }), { x: 10, y: 20 }, `offsetPointOf(${JSON.stringify(t)})`);
    assert.deepEqual(screenToLocalPoint(BOX, t, 110, 120), { x: 10, y: 20 }, `screenToLocalPoint(${JSON.stringify(t)})`);
    assert.deepEqual(
      localToScreenPoint(BOX, t, 10, 20, { scroll: SCROLL }),
      { x: 105, y: 113, clientX: 105, clientY: 113 },
      `localToScreenPoint(${JSON.stringify(t)})`,
    );
  }
  // Descriptor form carrying 'none' behaves the same (raw style strings reach
  // boxTransformParams through the {matrix|transform} unwrapping too).
  assert.deepEqual(localToDocumentPoint(BOX, { transform: 'none' }, 10, 20), identityDoc);
  assert.deepEqual(localToDocumentPoint(BOX, { matrix: ' none ' }, 10, 20), identityDoc);
  // A 'none' with an origin override still contributes no rotation/scale:
  // the origin term cancels for the identity matrix.
  assert.deepEqual(localToDocumentPoint(BOX, { transform: 'none', origin: '0 0' }, 10, 20), identityDoc);
  // Malformed transforms still degrade to null (never NaN) alongside 'none'.
  assert.equal(localToDocumentPoint(BOX, 'bogus(', 10, 20), null);
  assert.equal(screenToLocalPoint(BOX, 'none ', NaN, 5), null);
});

test('page-only and client-only host events normalize to the same document point (P2-2 contract)', () => {
  // In-scope contract for the follow-up bridge mission: when bridge.readNormalized
  // adopts normalizeClientPoint, page-only and client+scroll events for the same
  // document point must agree exactly (and page coords must not be double-scrolled).
  const docPt = { x: 110, y: 120 };
  assert.deepEqual(normalizeClientPoint({ pageX: 110, pageY: 120 }, SCROLL), docPt);
  assert.deepEqual(normalizeClientPoint({ clientX: 105, clientY: 113 }, SCROLL), docPt);
  assert.deepEqual(normalizeClientPoint({ pageX: 110, pageY: 120, clientX: 105, clientY: 113 }, SCROLL), docPt);
  // Same agreement through the offset helper on a scrolled, scaled box.
  assert.deepEqual(offsetPointOf(BOX, 'scale(2)', { pageX: 125, pageY: 125 }, { scroll: SCROLL }), { x: 25, y: 25 });
  assert.deepEqual(offsetPointOf(BOX, 'scale(2)', { clientX: 120, clientY: 118 }, { scroll: SCROLL }), { x: 25, y: 25 });
  // Non-finite client fields fall through to page coords instead of poisoning.
  assert.deepEqual(normalizeClientPoint({ clientX: NaN, clientY: Infinity, pageX: 110, pageY: 120 }, SCROLL), docPt);
});

test('hit-test agrees with screenToLocalPoint for a rotated element (shared inverse convention)', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<div id="rot"></div>';
  const el = doc.getElementById('rot');
  const layout = new Map([[el, { x: 100, y: 100, width: 50, height: 50 }]]);
  const styles = new Map([[el, { transform: 'rotate(90deg)', transformOrigin: '0 0' }]]);
  const hit = (x, y) => hitAdapter.hitTestDocument({
    doc,
    x,
    y,
    getLayoutOf: (n) => layout.get(n) || null,
    styleOf: (n) => styles.get(n) || null,
  });

  // Local (10,5) rotates to document (95,110): hit-test must find the element there,
  // and screenToLocalPoint at the same document point must give back (10,5).
  assert.equal(hit(95, 110)?.target, el);
  assertPointClose(screenToLocalPoint(BOX, { transform: 'rotate(90deg)', origin: '0 0' }, 95, 110), { x: 10, y: 5 });
  // The unrotated box interior point (105,105) maps to local (5,-5): outside the box.
  assert.equal(hit(105, 105), null);
  assertPointClose(screenToLocalPoint(BOX, { transform: 'rotate(90deg)', origin: '0 0' }, 105, 105), { x: 5, y: -5 });
});

test('CSS percentage translate resolves against box size before identity check (P1-1)', () => {
  // BOX = {x:100, y:100, width:50, height:50}: translate(-50%, -50%) shifts by (-25, -25).
  assert.deepEqual(localToDocumentPoint(BOX, 'translate(-50%, -50%)', 10, 20), { x: 85, y: 95 });
  assertPointClose(documentToLocalPoint(BOX, 'translate(-50%, -50%)', 85, 95), { x: 10, y: 20 });
  assertPointClose(screenToLocalPoint(BOX, 'translate(-50%, -50%)', { x: 85, y: 95 }), { x: 10, y: 20 });
  assert.deepEqual(getHitRect(BOX, 'translate(-50%, -50%)'), { x: 75, y: 75, width: 50, height: 50 });

  // translate(50%, -50%) shifts by (+25, -25) — non-zero % must never short-circuit to identity.
  assert.deepEqual(localToDocumentPoint(BOX, 'translate(50%, -50%)', 10, 20), { x: 135, y: 95 });
  assertPointClose(screenToLocalPoint(BOX, 'translate(50%, -50%)', 135, 95), { x: 10, y: 20 });
  assertPointClose(localToScreenPoint(BOX, 'translate(50%, -50%)', { x: 10, y: 20 }, { scroll: SCROLL }), { x: 130, y: 88 });
  assert.deepEqual(getHitRect(BOX, 'translate(50%, -50%)'), { x: 125, y: 75, width: 50, height: 50 });

  // translateX(0%) / translate(0%, 0%) genuinely resolve to identity on non-zero box dims.
  assert.deepEqual(localToDocumentPoint(BOX, 'translate(0%, 0%)', 10, 20), { x: 110, y: 120 });
  assert.deepEqual(localToDocumentPoint(BOX, 'translateX(0%)', 10, 20), { x: 110, y: 120 });
  // Zero-area box resolves % against 0 without NaN.
  const flat = { x: 10, y: 10, width: 0, height: 0 };
  assert.deepEqual(localToDocumentPoint(flat, 'translate(-50%, -50%)', 0, 0), { x: 10, y: 10 });

  // Compound CSS percentages agree with air-style parseTransform + percent resolution.
  for (const css of [
    'translate(50%, -50%)',
    'translate(-50%, -50%)',
    'scale(2) translateX(25%)',
    'translate(10%, 20%) scale(1.5) rotate(30deg)',
    'translate(10px, -5px) translateY(-25%)',
  ]) {
    const fromCss = normalizeTransformMatrix(css, { boxWidth: BOX.width, boxHeight: BOX.height });
    const fromStyleParser = resolveTransformPercentMatrix(parseTransform(css), BOX.width, BOX.height);
    // The kernel transform parser stores its matrix in f32 words, so the
    // resolved record carries ~1e-7 precision vs the JS double path.
    assertMatrixClose(fromCss, fromStyleParser, 1e-6, css);
    const docPt = localToDocumentPoint(BOX, css, 12, 18);
    assertFinitePoint(docPt);
    assertPointClose(documentToLocalPoint(BOX, css, docPt), { x: 12, y: 18 }, 1e-9, `${css} round-trip`);
    assertPointClose(
      documentToLocalPoint(BOX, fromStyleParser, docPt),
      documentToLocalPoint(BOX, css, docPt),
      1e-6,
      `${css} css vs kernel-parsed matrix`,
    );
  }
});

test('M922/M947 {matrix, pctW, pctH} records and descriptors keep percent coefficients (P1-1)', () => {
  const record = { matrix: [1, 0, 0, 1, 0, 0], pctW: [-50, 0], pctH: [0, -50] };
  assert.deepEqual(localToDocumentPoint(BOX, record, 10, 20), { x: 85, y: 95 });
  assertPointClose(documentToLocalPoint(BOX, record, 85, 95), { x: 10, y: 20 });
  assertPointClose(offsetPointOf(BOX, record, { x: 85, y: 95 }), { x: 10, y: 20 });

  // Real air-style parseTransform record (direct, in descriptor, and via style.transform).
  const parsed = parseTransform('translate(-50%, -50%)');
  assert.ok(parsed && !Array.isArray(parsed) && parsed.pctW, 'parseTransform returns {matrix, pctW, pctH} record');
  assert.deepEqual(localToDocumentPoint(BOX, parsed, 10, 20), { x: 85, y: 95 });
  assert.deepEqual(localToDocumentPoint(BOX, { transform: parsed }, 10, 20), { x: 85, y: 95 });
  assertPointClose(screenToLocalPoint(BOX, { transform: parsed }, { x: 85, y: 95 }), { x: 10, y: 20 });

  // Legacy {pctX, pctY}: tx = 5 + 10%*50 = 10, ty = -50%*50 = -25 → local (0,0) maps to doc (110, 75).
  assert.deepEqual(
    localToDocumentPoint(BOX, { matrix: [1, 0, 0, 1, 5, 0], pctX: 10, pctY: -50 }, 0, 0),
    { x: 110, y: 75 },
  );
  // base [2,0,0,2,10,0] + pctW [50,0] on W=50 → tx = 10 + 25 = 35; scale about center (125,125).
  const combinedRecord = { matrix: [2, 0, 0, 2, 10, 0], pctW: [50, 0], pctH: [0, 0] };
  const combinedExpected = localToDocumentPoint(BOX, [2, 0, 0, 2, 35, 0], 10, 20);
  assertPointClose(localToDocumentPoint(BOX, combinedRecord, 10, 20), combinedExpected);

  // End-to-end style-kernel transform side-table + StyleRecord ref + layout box (pre-transform rect).
  const child = el('div', {
    style: {
      position: 'absolute', left: '100px', top: '100px', width: '50px', height: '50px',
      transform: 'translate(-50%, -50%)',
    },
  });
  child.nodeType = 1;
  const root = doc([child]);
  root.nodeType = 9;
  root.documentElement = child;
  root.ownerDocument = root;
  child.ownerDocument = root;
  const resolver = createKernelTestHarness([]);
  const res = resolver.resolveTree(root, { viewport: { width: 1000, height: 900 } });
  const v2Tables = resolver.getStyleRecordV2SideTables();
  const layout = layoutTree(root, {
    viewport: { width: 1000, height: 900 },
    getStyleRecordV2: (n) => resolver.getStyleRecordV2(n) || null,
    getStyleRecordV2SideTables: () => v2Tables,
  });
  const layoutBox = layout.nodes.get(child);
  const row = resolver.getStyleRecordV2(child);
  const ref = row[STYLE_V2_SIDE_REF.transformTableId] >>> 0;
  const rawSideRecord = v2Tables.transforms[ref - 1];
  assert.ok(rawSideRecord && rawSideRecord.matrix, 'v2 side table stores transform record');
  const sideRecord = {
    matrix: rawSideRecord.matrix,
    pctW: [rawSideRecord.translatePercentX || 0, rawSideRecord.translatePercentCrossY || 0],
    pctH: [rawSideRecord.translatePercentCrossX || 0, rawSideRecord.translatePercentY || 0],
  };
  const preBox = {
    x: layoutBox.x - (layoutBox.resolvedTransform ? layoutBox.resolvedTransform[4] : 0),
    y: layoutBox.y - (layoutBox.resolvedTransform ? layoutBox.resolvedTransform[5] : 0),
    width: layoutBox.w,
    height: layoutBox.h,
  };
  const info = readStyleTransform(row, v2Tables, { boxWidth: preBox.width, boxHeight: preBox.height });
  assert.ok(info);
  const viaSideRecord = localToDocumentPoint(preBox, sideRecord, 10, 20);
  const viaResolvedInfo = localToDocumentPoint(preBox, { matrix: info.matrix, origin: info.origin }, 10, 20);
  assertPointClose(viaSideRecord, viaResolvedInfo, 1e-9);
  assertPointClose(
    screenToLocalPoint(preBox, info.matrix, viaResolvedInfo),
    { x: 10, y: 20 },
    1e-9,
  );
  resolver.dispose();

  // ADR-037 fail-closed: throwing matrix getters propagate instead of degrading to null.
  const matrixCause = new Error('boom');
  const hostile = {};
  Object.defineProperty(hostile, 'matrix', { get() { throw matrixCause; } });
  assert.throws(() => localToDocumentPoint(BOX, hostile, 1, 2), (err) => err === matrixCause);
  assert.throws(() => documentToLocalPoint(BOX, hostile, 1, 2), (err) => err === matrixCause);
  const pctHostile = { matrix: [1, 0, 0, 1, 0, 0] };
  Object.defineProperty(pctHostile, 'pctW', { get() { throw matrixCause; } });
  assert.throws(() => localToDocumentPoint(BOX, pctHostile, 1, 2), (err) => err === matrixCause);
});

test('percentage-translated boxes agree with hitTestDocument across a point grid (P1-1)', () => {
  for (const transform of [
    'translate(50%, 0%)',
    'translate(-50%, -50%)',
    parseTransform('translate(-50%, -50%)'),
    { transform: parseTransform('translate(50%, -50%)') },
  ]) {
    const doc = createVirtualDocument();
    doc.body.innerHTML = '<div id="pct"></div>';
    const elNode = doc.getElementById('pct');
    const layout = new Map([[elNode, BOX]]);
    const styles = new Map([[elNode, {
      transform: transform && transform.transform !== undefined ? transform.transform : transform,
    }]]);
    const adapter = createHitCoreAdapter({ core: HIT_CORE });
    try {
      adapter.setScene(doc, {
        getLayoutOf: (n) => layout.get(n) || null,
        styleOf: (n) => styles.get(n) || null,
      });
      const hit = (x, y) => adapter.testAt(x, y);
      let insideCount = 0;
      let compared = 0;
      for (let x = 60; x <= 190; x += 1) {
        for (let y = 60; y <= 190; y += 1) {
          const local = screenToLocalPoint(BOX, transform, { x, y });
          assert.ok(local && Number.isFinite(local.x) && Number.isFinite(local.y), `finite local at ${x},${y}`);
          const inLocal = rectContainsPoint({ x: 0, y: 0, width: BOX.width, height: BOX.height }, local.x, local.y);
          const hitTarget = hit(x, y).target === elNode;
          assert.equal(inLocal, hitTarget, `hit/local mismatch at (${x},${y}) for ${JSON.stringify(transform)}`);
          if (inLocal) insideCount += 1;
          compared += 1;
        }
      }
      assert.equal(compared, 131 * 131);
      assert.ok(insideCount > 500, `non-vacuous interior sample count, got ${insideCount}`);
      // Interior classification is a real subregion of the 131x131 grid (not all-in / all-out).
      assert.ok(insideCount < 131 * 131, `non-vacuous exterior sample count, inside=${insideCount}`);
    } finally {
      adapter.dispose();
    }
  }
});

test('origin / transformOrigin / scroll options work in all positional overloads (P1-2)', () => {
  // rotate(90deg) about origin '0 0' (doc point (100,100)): local (10,5) <-> doc (95,110).
  const expectedLocal = { x: 10, y: 5 };
  const expectedDoc = { x: 95, y: 110 };

  // offsetPointOf with origin and transformOrigin aliases.
  assertPointClose(offsetPointOf(BOX, 'rotate(90deg)', { x: 95, y: 110 }, { origin: '0 0' }), expectedLocal);
  assertPointClose(offsetPointOf(BOX, 'rotate(90deg)', { x: 95, y: 110 }, { transformOrigin: '0 0' }), expectedLocal);
  assertPointClose(
    offsetPointOf(BOX, 'rotate(90deg)', { clientX: 90, clientY: 103 }, { origin: '0 0', scroll: SCROLL }),
    expectedLocal,
  );
  assertPointClose(
    offsetPointOf(BOX, 'rotate(90deg)', { pageX: 95, pageY: 110 }, { origin: '0 0', scroll: SCROLL }),
    expectedLocal,
  );

  // screenToLocalPoint: numeric (5th-arg opts), {x,y} object (4th/5th-arg opts), clientX/Y, pageX/Y.
  assertPointClose(screenToLocalPoint(BOX, 'rotate(90deg)', 95, 110, { origin: '0 0' }), expectedLocal);
  assertPointClose(screenToLocalPoint(BOX, 'rotate(90deg)', 95, 110, { transformOrigin: '0 0' }), expectedLocal);
  assertPointClose(screenToLocalPoint(BOX, 'rotate(90deg)', { x: 95, y: 110 }, { origin: '0 0' }), expectedLocal);
  assertPointClose(screenToLocalPoint(BOX, 'rotate(90deg)', { x: 95, y: 110 }, undefined, { origin: '0 0' }), expectedLocal);
  assertPointClose(screenToLocalPoint(BOX, 'rotate(90deg)', { clientX: 95, clientY: 110 }, { origin: '0 0' }), expectedLocal);
  assertPointClose(screenToLocalPoint(BOX, 'rotate(90deg)', { clientX: 90, clientY: 103 }, { origin: '0 0', scroll: SCROLL }), expectedLocal);
  assertPointClose(screenToLocalPoint(BOX, 'rotate(90deg)', { pageX: 95, pageY: 110 }, { origin: '0 0', scroll: SCROLL }), expectedLocal);

  // localToDocumentPoint / documentToLocalPoint with object point + 4th-arg options (and 5th-arg).
  assertPointClose(localToDocumentPoint(BOX, 'rotate(90deg)', { x: 10, y: 5 }, { origin: '0 0' }), expectedDoc);
  assertPointClose(localToDocumentPoint(BOX, 'rotate(90deg)', { x: 10, y: 5 }, undefined, { origin: '0 0' }), expectedDoc);
  assertPointClose(documentToLocalPoint(BOX, 'rotate(90deg)', { x: 95, y: 110 }, { origin: '0 0' }), expectedLocal);
  assertPointClose(documentToLocalPoint(BOX, 'rotate(90deg)', { x: 95, y: 110 }, undefined, { origin: '0 0' }), expectedLocal);
  assertPointClose(localToDocumentPoint(BOX, 'rotate(90deg)', 10, 5, { origin: '0 0' }), expectedDoc);

  // localToScreenPoint must read scroll from the same effective options (incl. 4th-arg scroll).
  assert.deepEqual(
    localToScreenPoint(BOX, null, { x: 10, y: 20 }, { scroll: { scrollX: 5, scrollY: 7 } }),
    { x: 105, y: 113, clientX: 105, clientY: 113 },
  );
  assert.deepEqual(
    localToScreenPoint(BOX, 'rotate(90deg)', { x: 10, y: 5 }, { origin: '0 0', scroll: SCROLL }),
    { x: 90, y: 103, clientX: 90, clientY: 103 },
  );
  assert.deepEqual(
    localToScreenPoint(BOX, 'rotate(90deg)', { x: 10, y: 5 }, undefined, { origin: '0 0', scroll: SCROLL }),
    { x: 90, y: 103, clientX: 90, clientY: 103 },
  );
  assert.deepEqual(
    localToScreenPoint(BOX, 'rotate(90deg)', 10, 5, { origin: '0 0', scroll: SCROLL }),
    { x: 90, y: 103, clientX: 90, clientY: 103 },
  );

  // Round-trip local -> screen -> local through 4th-arg options on both sides.
  const screen = localToScreenPoint(BOX, 'rotate(37deg)', { x: 12, y: 34 }, { transformOrigin: '10% 20%', scroll: SCROLL });
  assertPointClose(
    screenToLocalPoint(BOX, 'rotate(37deg)', { clientX: screen.clientX, clientY: screen.clientY }, { transformOrigin: '10% 20%', scroll: SCROLL }),
    { x: 12, y: 34 },
    1e-9,
  );

  // Options object in 4th slot is not mistaken for a point's coordinates; invalid point stays null.
  assert.equal(localToDocumentPoint(BOX, 'rotate(90deg)', { origin: '0 0' }), null);
  assert.equal(screenToLocalPoint(BOX, 'rotate(90deg)', { clientX: 95 }, { origin: '0 0' }), null);
  // Descriptor without origin still honors options.origin; descriptor origin wins when present (getHitRect parity).
  assertPointClose(
    localToDocumentPoint(BOX, { transform: 'rotate(90deg)' }, { x: 10, y: 5 }, { origin: '0 0' }),
    expectedDoc,
  );
});
