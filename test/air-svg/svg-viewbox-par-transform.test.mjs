import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDoc, parseSvg } from './helpers.mjs';
import { svgViewportTransform, svgNestedViewportSize, svgIntrinsicSizeOf, svgAspectRatioOf } from '../../src/air-svg/svg-query.mjs';
import { serializeSvgNode } from '../../src/air-svg/svg-serialize.mjs';

// M1053: viewBox -> viewport transform parity for preserveAspectRatio.
// Reference formulas (SVG 1.1 §7.8 / SVG2 §8):
//   meet:  s = min(vw/vbw, vh/vbh); slice: s = max(...)
//   tx = alignOffsetX - vbx*s,  ty = alignOffsetY - vby*s
//   alignOffset: Min -> 0, Mid -> (vw - vbw*s)/2, Max -> vw - vbw*s
//   none: sx = vw/vbw, sy = vh/vbh (non-uniform), tx = -vbx*sx, ty = -vby*sy
// Default (missing/invalid preserveAspectRatio) is xMidYMid meet.

function duckEl(tag, attrs, kids = [], extra = {}) {
  return {
    nodeType: 1,
    _tagLower: tag,
    tagName: tag.toUpperCase(),
    childNodes: kids,
    _attrs: new Map(Object.entries(attrs || {})),
    style: {},
    parentNode: null,
    ownerDocument: null,
    ...extra,
  };
}

function matrixOf(out) {
  const m = /transform="matrix\(([^)]+)\)"/.exec(out);
  assert.ok(m, `expected a matrix transform in: ${out}`);
  return m[1].trim().split(/\s+/).map(Number);
}

function assertMatrixClose(actual, expected, label) {
  assert.ok(Array.isArray(actual), `${label}: expected a matrix, got ${actual}`);
  assert.equal(actual.length, expected.length, label);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(Number.isFinite(actual[i]),
      `${label}: component ${i} must be finite, got ${actual[i]}`);
    assert.ok(
      Math.abs(actual[i] - expected[i]) < 1e-9,
      `${label}: component ${i} expected ${expected[i]} got ${actual[i]}`,
    );
  }
}

// Reference implementation of the spec formulas, independent of the
// code under test.
function refTransform(vw, vh, vb, par) {
  const [vbx, vby, vbw, vbh] = vb;
  if (par === 'none') {
    const sx = vw / vbw;
    const sy = vh / vbh;
    return [sx, 0, 0, sy, -vbx * sx, -vby * sy];
  }
  const align = par || 'xMidYMid meet';
  const [alignTok, mosTok] = align.split(/\s+/);
  const mos = mosTok || 'meet';
  const sx = vw / vbw;
  const sy = vh / vbh;
  const s = mos === 'slice' ? Math.max(sx, sy) : Math.min(sx, sy);
  const off = (tok, vp, scaled) => {
    if (tok.endsWith('Min')) return 0;
    if (tok.endsWith('Max')) return vp - scaled;
    return (vp - scaled) / 2;
  };
  const m = /^x(Min|Mid|Max)Y(Min|Mid|Max)$/.exec(alignTok);
  return [
    s, 0, 0, s,
    off(`x${m[1]}`, vw, vbw * s) - vbx * s,
    off(`Y${m[2]}`, vh, vbh * s) - vby * s,
  ];
}

// ---------------------------------------------------------------------------
// Default xMidYMid meet: uniform scale + letterbox centering (the
// "squash bug" regression shape: square viewBox in a non-square viewport)
// ---------------------------------------------------------------------------

test('M1053: default meet centers a square viewBox in a wide viewport (no squash)', () => {
  const node = duckEl('svg', { viewBox: '0 0 24 24' });
  // 48x24 viewport: s = min(2, 1) = 1, drawn 24x24, free x = 24 -> e = 12.
  // A squash bug would give [2,0,0,1,0,0]; a top-left bug would give e = 0.
  assertMatrixClose(svgViewportTransform(node, 48, 24), [1, 0, 0, 1, 12, 0], 'wide default');
  assertMatrixClose(svgViewportTransform(node, 48, 24),
    refTransform(48, 24, [0, 0, 24, 24], null), 'wide default ref');
  // 24x48 viewport: s = min(1, 2) = 1, free y = 24 -> f = 12.
  assertMatrixClose(svgViewportTransform(node, 24, 48), [1, 0, 0, 1, 0, 12], 'tall default');
});

test('M1053: default meet applies viewBox min offsets after centering', () => {
  const node = duckEl('svg', { viewBox: '10 20 24 24' });
  // s = 1; e = 12 - 10*1 = 2, f = 0 - 20*1 = -20.
  assertMatrixClose(svgViewportTransform(node, 48, 24), [1, 0, 0, 1, 2, -20], 'min offset');
  assertMatrixClose(svgViewportTransform(node, 48, 24),
    refTransform(48, 24, [10, 20, 24, 24], null), 'min offset ref');
});

test('M1053: explicit xMidYMid meet matches the default exactly', () => {
  const explicit = duckEl('svg', { viewBox: '0 0 24 24', preserveAspectRatio: 'xMidYMid meet' });
  const implicit = duckEl('svg', { viewBox: '0 0 24 24' });
  assert.deepEqual(svgViewportTransform(explicit, 48, 24), svgViewportTransform(implicit, 48, 24));
  assertMatrixClose(svgViewportTransform(explicit, 48, 24), [1, 0, 0, 1, 12, 0], 'explicit meet');
});

test('M1053: fractional viewport/viewBox scales stay uniform under meet', () => {
  const node = duckEl('svg', { viewBox: '0 0 100 50' });
  // 333x222: sx = 3.33, sy = 4.44 -> s = 3.33; scaled 333x166.5; f = 27.75.
  assertMatrixClose(svgViewportTransform(node, 333, 222),
    refTransform(333, 222, [0, 0, 100, 50], null), 'fractional meet');
  const m = svgViewportTransform(node, 333, 222);
  assert.equal(m[0], m[3], 'meet scale is uniform (a === d)');
});

// ---------------------------------------------------------------------------
// xMin/xMax x YMin/YMid/YMax alignment clusters under meet and slice
// ---------------------------------------------------------------------------

test('M1053: meet alignment clusters pin the letterbox free space', () => {
  const cases = [
    ['xMinYMin meet', [1, 0, 0, 1, 0, 0]],
    ['xMinYMid meet', [1, 0, 0, 1, 0, 0]],
    ['xMinYMax meet', [1, 0, 0, 1, 0, 0]],
    ['xMidYMin meet', [1, 0, 0, 1, 12, 0]],
    ['xMidYMid meet', [1, 0, 0, 1, 12, 0]],
    ['xMidYMax meet', [1, 0, 0, 1, 12, 0]],
    ['xMaxYMin meet', [1, 0, 0, 1, 24, 0]],
    ['xMaxYMid meet', [1, 0, 0, 1, 24, 0]],
    ['xMaxYMax meet', [1, 0, 0, 1, 24, 0]],
  ];
  for (const [par, want] of cases) {
    const node = duckEl('svg', { viewBox: '0 0 24 24', preserveAspectRatio: par });
    // Wide viewport: free space is only on x, so Y tokens all give f = 0.
    assertMatrixClose(svgViewportTransform(node, 48, 24), want, `wide ${par}`);
    assertMatrixClose(svgViewportTransform(node, 48, 24),
      refTransform(48, 24, [0, 0, 24, 24], par), `wide ${par} ref`);
  }
  // Tall viewport: free space is only on y.
  const tall = [
    ['xMinYMin meet', [1, 0, 0, 1, 0, 0]],
    ['xMidYMid meet', [1, 0, 0, 1, 0, 12]],
    ['xMaxYMax meet', [1, 0, 0, 1, 0, 24]],
    ['xMinYMax meet', [1, 0, 0, 1, 0, 24]],
    ['xMaxYMin meet', [1, 0, 0, 1, 0, 0]],
  ];
  for (const [par, want] of tall) {
    const node = duckEl('svg', { viewBox: '0 0 24 24', preserveAspectRatio: par });
    assertMatrixClose(svgViewportTransform(node, 24, 48), want, `tall ${par}`);
    assertMatrixClose(svgViewportTransform(node, 24, 48),
      refTransform(24, 48, [0, 0, 24, 24], par), `tall ${par} ref`);
  }
});

test('M1053: slice uses max scale and negative (crop) offsets by alignment', () => {
  const cases = [
    // Wide 48x24, square 24 viewBox: s = max(2, 1) = 2, scaled 48x48,
    // free y = -24 (overflow cropped).
    ['xMinYMin slice', [2, 0, 0, 2, 0, 0]],
    ['xMidYMid slice', [2, 0, 0, 2, 0, -12]],
    ['xMaxYMax slice', [2, 0, 0, 2, 0, -24]],
    ['xMinYMax slice', [2, 0, 0, 2, 0, -24]],
    ['xMaxYMin slice', [2, 0, 0, 2, 0, 0]],
  ];
  for (const [par, want] of cases) {
    const node = duckEl('svg', { viewBox: '0 0 24 24', preserveAspectRatio: par });
    assertMatrixClose(svgViewportTransform(node, 48, 24), want, `slice ${par}`);
    assertMatrixClose(svgViewportTransform(node, 48, 24),
      refTransform(48, 24, [0, 0, 24, 24], par), `slice ${par} ref`);
  }
  // Tall viewport under slice: overflow is on x.
  const tall = duckEl('svg', { viewBox: '0 0 24 24', preserveAspectRatio: 'xMidYMid slice' });
  assertMatrixClose(svgViewportTransform(tall, 24, 48), [2, 0, 0, 2, -12, 0], 'tall slice mid');
  assertMatrixClose(svgViewportTransform(tall, 24, 48),
    refTransform(24, 48, [0, 0, 24, 24], 'xMidYMid slice'), 'tall slice ref');
});

test('M1053: bare alignment (no meet/slice token) defaults to meet', () => {
  const bare = duckEl('svg', { viewBox: '0 0 24 24', preserveAspectRatio: 'xMaxYMax' });
  assertMatrixClose(svgViewportTransform(bare, 48, 24), [1, 0, 0, 1, 24, 0], 'bare xMaxYMax');
  const explicit = duckEl('svg', { viewBox: '0 0 24 24', preserveAspectRatio: 'xMaxYMax meet' });
  assert.deepEqual(svgViewportTransform(bare, 48, 24), svgViewportTransform(explicit, 48, 24));
});

// ---------------------------------------------------------------------------
// none: non-uniform stretch
// ---------------------------------------------------------------------------

test('M1053: none stretches non-uniformly with min-offset translation', () => {
  const node = duckEl('svg', { viewBox: '0 0 24 24', preserveAspectRatio: 'none' });
  // sx = 48/24 = 2, sy = 24/24 = 1 — the squash shape, correct ONLY here.
  assertMatrixClose(svgViewportTransform(node, 48, 24), [2, 0, 0, 1, 0, 0], 'none wide');
  const shifted = duckEl('svg', { viewBox: '10 20 100 50', preserveAspectRatio: 'none' });
  // sx = 2, sy = 4; e = -10*2 = -20, f = -20*4 = -80.
  assertMatrixClose(svgViewportTransform(shifted, 200, 200), [2, 0, 0, 4, -20, -80], 'none shifted');
  assertMatrixClose(svgViewportTransform(shifted, 200, 200),
    refTransform(200, 200, [10, 20, 100, 50], 'none'), 'none ref');
});

// ---------------------------------------------------------------------------
// Case sensitivity + whitespace + defer (M1053 fix)
// ---------------------------------------------------------------------------

test('M1053: preserveAspectRatio is case-sensitive; wrong case falls back to default', () => {
  const want = [1, 0, 0, 1, 12, 0]; // xMidYMid meet in 48x24
  for (const par of ['NONE', 'xmidymid meet', 'XMIDYMID MEET', 'xMidYMid MEET',
    'xMidYMid Meet', 'xMinYMin SLICE', 'xMinYMin Slice', 'xMINymin meet']) {
    const node = duckEl('svg', { viewBox: '0 0 24 24', preserveAspectRatio: par });
    assertMatrixClose(svgViewportTransform(node, 48, 24), want, `wrong-case ${JSON.stringify(par)}`);
  }
  // Exact-case tokens still parse (guard against an over-strict fix).
  assertMatrixClose(
    svgViewportTransform(duckEl('svg', { viewBox: '0 0 24 24', preserveAspectRatio: 'none' }), 48, 24),
    [2, 0, 0, 1, 0, 0], 'exact none');
  assertMatrixClose(
    svgViewportTransform(duckEl('svg', { viewBox: '0 0 24 24', preserveAspectRatio: 'xMinYMin slice' }), 48, 24),
    [2, 0, 0, 2, 0, 0], 'exact slice');
});

test('M1053: extra tokens invalidate the whole value (default applies)', () => {
  const want = [1, 0, 0, 1, 12, 0];
  for (const par of ['xMinYMin meet extra', 'xMinYMin slice extra', 'none extra',
    'xMinYMin meet slice', 'defer xMinYMin meet extra']) {
    const node = duckEl('svg', { viewBox: '0 0 24 24', preserveAspectRatio: par });
    assertMatrixClose(svgViewportTransform(node, 48, 24), want, `extra ${JSON.stringify(par)}`);
  }
  // Missing meet/slice with a bogus second token also invalidates.
  const bogus = duckEl('svg', { viewBox: '0 0 24 24', preserveAspectRatio: 'xMinYMin bogus' });
  assertMatrixClose(svgViewportTransform(bogus, 48, 24), want, 'bogus second token');
});

test('M1053: leading defer is skipped; surrounding whitespace is trimmed', () => {
  const defer = duckEl('svg', { viewBox: '0 0 24 24', preserveAspectRatio: 'defer xMinYMin meet' });
  assertMatrixClose(svgViewportTransform(defer, 48, 24), [1, 0, 0, 1, 0, 0], 'defer meet');
  const deferNone = duckEl('svg', { viewBox: '0 0 24 24', preserveAspectRatio: 'defer none' });
  assertMatrixClose(svgViewportTransform(deferNone, 48, 24), [2, 0, 0, 1, 0, 0], 'defer none');
  const deferBare = duckEl('svg', { viewBox: '0 0 24 24', preserveAspectRatio: 'defer xMaxYMax' });
  assertMatrixClose(svgViewportTransform(deferBare, 48, 24), [1, 0, 0, 1, 24, 0], 'defer bare');
  const padded = duckEl('svg', { viewBox: '0 0 24 24', preserveAspectRatio: '  xMaxYMax   slice  ' });
  assertMatrixClose(svgViewportTransform(padded, 48, 24), [2, 0, 0, 2, 0, -24], 'padded slice');
  assertMatrixClose(svgViewportTransform(padded, 48, 24),
    refTransform(48, 24, [0, 0, 24, 24], 'xMaxYMax slice'), 'padded slice ref');
  // A lone `defer` (and case-wrong `DEFER`) carries no alignment -> default.
  for (const par of ['defer', 'DEFER xMinYMin meet']) {
    const node = duckEl('svg', { viewBox: '0 0 24 24', preserveAspectRatio: par });
    assertMatrixClose(svgViewportTransform(node, 48, 24), [1, 0, 0, 1, 12, 0], `lone/wrong ${par}`);
  }
});

// ---------------------------------------------------------------------------
// Degenerate viewBox / viewport: null, never Infinity/NaN matrices
// ---------------------------------------------------------------------------

test('M1053: degenerate viewBox yields null (no divide-by-zero transform)', () => {
  for (const vb of ['0 0 0 24', '0 0 24 0', '0 0 -24 24', '0 0 24 -24', '0 0 0 0',
    '0 0 NaN 24', '0 0 24 Infinity', '0 0 24', '0 0 24 24 24', 'garbage', '']) {
    const node = duckEl('svg', { viewBox: vb });
    assert.equal(svgViewportTransform(node, 48, 24), null, `viewBox ${JSON.stringify(vb)}`);
    const noneNode = duckEl('svg', { viewBox: vb, preserveAspectRatio: 'none' });
    assert.equal(svgViewportTransform(noneNode, 48, 24), null, `none viewBox ${JSON.stringify(vb)}`);
  }
  assert.equal(svgViewportTransform(duckEl('svg', {}), 48, 24), null, 'missing viewBox');
});

test('M1053: degenerate viewport yields null', () => {
  const node = duckEl('svg', { viewBox: '0 0 24 24' });
  for (const [w, h] of [[0, 24], [48, 0], [-1, 24], [48, -1],
    [Number.NaN, 24], [48, Number.NaN], [Infinity, 24], [48, Infinity],
    [undefined, 24], [48, undefined], [null, 24]]) {
    assert.equal(svgViewportTransform(node, w, h), null, `viewport ${w}x${h}`);
  }
});

test('M1053: extreme-but-finite inputs never produce Infinity/NaN components', () => {
  // Subnormal viewBox: scale overflows to Infinity; `none` previously
  // returned [Infinity,0,0,Infinity,NaN,NaN]. Must be null now.
  const tiny = duckEl('svg', { viewBox: '0 0 5e-324 5e-324', preserveAspectRatio: 'none' });
  assert.equal(svgViewportTransform(tiny, 100, 100), null, 'subnormal none');
  assert.equal(svgViewportTransform(duckEl('svg', { viewBox: '0 0 5e-324 5e-324' }), 100, 100),
    null, 'subnormal meet');
  // Huge min offsets: minX*s overflows even though s is finite.
  const hugeMin = duckEl('svg', { viewBox: '1e308 1e308 24 24' });
  assert.equal(svgViewportTransform(hugeMin, 100, 100), null, 'huge minX meet');
  const hugeMinNone = duckEl('svg', { viewBox: '1e308 1e308 24 24', preserveAspectRatio: 'none' });
  assert.equal(svgViewportTransform(hugeMinNone, 100, 100), null, 'huge minX none');
  // A merely large-but-finite transform still computes (guard: the
  // finiteness gate must not reject legitimate big scales).
  const big = svgViewportTransform(duckEl('svg', { viewBox: '0 0 24 24' }), 24000, 24000);
  assertMatrixClose(big, [1000, 0, 0, 1000, 0, 0], 'big finite scale');
});

// ---------------------------------------------------------------------------
// viewBox parsing shapes that must keep working
// ---------------------------------------------------------------------------

test('M1053: comma-separated and scientific-notation viewBox parse', () => {
  assertMatrixClose(svgViewportTransform(duckEl('svg', { viewBox: '0,0,24,24' }), 48, 24),
    [1, 0, 0, 1, 12, 0], 'comma viewBox');
  assertMatrixClose(svgViewportTransform(duckEl('svg', { viewBox: '0 0 2.4e1 24' }), 48, 24),
    [1, 0, 0, 1, 12, 0], 'exp viewBox');
  assertMatrixClose(svgViewportTransform(duckEl('svg', { viewBox: '-12 -12 24 24' }), 48, 24),
    [1, 0, 0, 1, 24, 12], 'negative min meet');
});

// ---------------------------------------------------------------------------
// Nested viewport sizes: percentages, zero, overflow (M1053 fix)
// ---------------------------------------------------------------------------

test('M1053: nested viewport resolves percentages against the parent axis', () => {
  assert.deepEqual(svgNestedViewportSize(duckEl('svg', { width: '50%', height: '25%' }), 200, 400),
    { width: 100, height: 100 });
  assert.deepEqual(svgNestedViewportSize(duckEl('svg', { width: '150%', height: '10' }), 100, 100),
    { width: 150, height: 10 });
  assert.deepEqual(svgNestedViewportSize(duckEl('svg', { width: '50%', height: '50%' }), null, null),
    { width: null, height: null });
});

test('M1053: nested 0% resolves to a concrete 0 (never the viewBox size)', () => {
  // Previously 0% fell through to the viewBox-aspect fill (0x0 here only
  // by arithmetic accident with a zero parent guards; with a viewBox it
  // could aspect-fill the other axis from a phantom 0). Now 0% is 0 and
  // the other axis fills from it deterministically.
  assert.deepEqual(svgNestedViewportSize(duckEl('svg', { width: '0%', height: '10' }), 200, 200),
    { width: 0, height: 10 });
  assert.deepEqual(
    svgNestedViewportSize(duckEl('svg', { width: '0%', viewBox: '0 0 24 24' }), 200, 200),
    { width: 0, height: 0 });
  // An absolute `0` width stays unresolvable (M615 contract), unchanged.
  assert.deepEqual(svgNestedViewportSize(duckEl('svg', { width: '0', height: '10' }), 100, 100),
    { width: null, height: 10 });
});

test('M1053: nested percentage overflow to Infinity stays unresolvable', () => {
  const node = duckEl('svg', { width: '1e308%', height: '10' });
  const size = svgNestedViewportSize(node, 1e308, 100);
  assert.equal(size.width, null, 'overflowed % width');
  assert.equal(size.height, 10);
  const infParent = svgNestedViewportSize(duckEl('svg', { width: '50%', height: '10' }), Infinity, 100);
  assert.equal(infParent.width, null, 'infinite parent width');
});

test('M1053: intrinsic size / aspect helpers agree with degenerate fallbacks', () => {
  assert.deepEqual(svgIntrinsicSizeOf(duckEl('svg', { viewBox: '0 0 24 24' })),
    { width: 24, height: 24 });
  assert.equal(svgIntrinsicSizeOf(duckEl('svg', { viewBox: '0 0 0 24' })), null);
  assert.equal(svgAspectRatioOf(duckEl('svg', { viewBox: '0 0 0 24' })), null);
  assert.deepEqual(svgIntrinsicSizeOf(duckEl('svg', { width: '32', viewBox: '0 0 100 50' })),
    { width: 32, height: 16 });
});

// ---------------------------------------------------------------------------
// Serializer integration: nested bake uses the same corrected math;
// degenerate nested viewBox passes through unbaked (viewer disables it)
// ---------------------------------------------------------------------------

test('M1053: nested bake centers square viewBox in wide nested viewport', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 100">'
      + '<svg x="10" y="5" width="48" height="24" viewBox="0 0 24 24">'
      + '<rect width="24" height="24" fill="red"/></svg></svg>',
  );
  const out = serializeSvgNode(svg, { width: 100, height: 100 });
  // Default meet: s = min(48/24, 24/24) = 1, e = 12 + x(10) = 22, f = 5.
  // A squash bake would emit sx=2, sy=1.
  assertMatrixClose(matrixOf(out), [1, 0, 0, 1, 22, 5], 'nested default meet bake');
  assert.match(out, /<svg width="48" height="24">/);
  assert.doesNotMatch(out, /preserveAspectRatio/);
});

test('M1053: nested bake honors case-sensitive PAR (wrong case bakes as default)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 100">'
      + '<svg width="48" height="24" viewBox="0 0 24 24" preserveAspectRatio="NONE">'
      + '<rect width="24" height="24"/></svg></svg>',
  );
  const out = serializeSvgNode(svg, { width: 100, height: 100 });
  // `NONE` is invalid -> default meet, NOT the none-stretch [2,0,0,1,0,0].
  assertMatrixClose(matrixOf(out), [1, 0, 0, 1, 12, 0], 'wrong-case NONE bake');
});

test('M1053: nested bake honors defer + slice', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 100">'
      + '<svg width="48" height="24" viewBox="0 0 24 24" preserveAspectRatio="defer xMidYMid slice">'
      + '<rect width="24" height="24"/></svg></svg>',
  );
  const out = serializeSvgNode(svg, { width: 100, height: 100 });
  // slice s = 2, scaled 48x48, free y = -24 -> f = -12.
  assertMatrixClose(matrixOf(out), [2, 0, 0, 2, 0, -12], 'defer slice bake');
});

test('M1053: degenerate nested viewBox passes through unbaked and finite', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 100">'
      + '<svg width="20" height="20" viewBox="0 0 0 10" preserveAspectRatio="xMidYMid meet">'
      + '<rect width="4" height="4"/></svg></svg>',
  );
  const out = serializeSvgNode(svg, { width: 100, height: 100 });
  assert.doesNotMatch(out, /matrix\(/, 'no baked matrix for degenerate viewBox');
  assert.doesNotMatch(out, /NaN|Infinity/, 'no non-finite tokens emitted');
  assert.match(out, /viewBox="0 0 0 10"/, 'authored degenerate viewBox preserved verbatim');
});

test('M1053: nested 0% viewport is not baked to a phantom viewBox size', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 100">'
      + '<svg width="0%" height="50" viewBox="0 0 24 24"><rect width="4" height="4"/></svg></svg>',
  );
  const out = serializeSvgNode(svg, { width: 200, height: 100 });
  // Width resolves to a concrete 0 -> the `> 0` gate rejects the bake;
  // the authored 0% passes through instead of a baked 0x50 viewport or
  // a viewBox-sized fallback.
  assert.doesNotMatch(out, /matrix\(/, 'no bake for a 0-width nested viewport');
  assert.doesNotMatch(out, /NaN|Infinity/);
});

test('M1053: root serializer keeps viewBox + authored PAR for the viewer to map', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><rect width="24" height="24"/></svg>');
  const out = serializeSvgNode(svg, { width: 48, height: 24 });
  // Root: width/height attrs + viewBox; the standalone viewer applies
  // default xMidYMid meet (s=1, centered) — the serializer must not
  // squash by rewriting the viewBox.
  assert.match(out, /viewBox="0 0 24 24" width="48" height="24"/);
});
