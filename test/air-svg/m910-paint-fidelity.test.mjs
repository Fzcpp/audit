import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeDoc, parseSvg, svgCore } from './helpers.mjs';
import {
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { svgViewportTransform, svgNestedViewportSize, svgIntrinsicSizeOf, svgAspectRatioOf, svgCssWidthPxOf } from '../../src/air-svg/svg-query.mjs';
import { serializeSvgNode } from '../../src/air-svg/svg-serialize.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';

const previousInlineProvider = getInlineCoreAdapterProvider();

before(() => {
  setInlineCoreAdapterProvider({ exports: svgCore.exports, memory: svgCore.memory });
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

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

function linkParents(node) {
  for (const c of node.childNodes || []) {
    c.parentNode = node;
    linkParents(c);
  }
  return node;
}

function matrixOf(out) {
  const m = /transform="matrix\(([^)]+)\)"/.exec(out);
  assert.ok(m, `expected a matrix transform in: ${out}`);
  return m[1].trim().split(/\s+/).map(Number);
}

function assertMatrixClose(actual, expected, label) {
  assert.equal(actual.length, expected.length, label);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) < 1e-9,
      `${label}: component ${i} expected ${expected[i]} got ${actual[i]}`,
    );
  }
}

// Compose two affine matrices [a,b,c,d,e,f] (SVG column-vector form).
function composeM(outer, inner) {
  return [
    outer[0] * inner[0] + outer[2] * inner[1],
    outer[1] * inner[0] + outer[3] * inner[1],
    outer[0] * inner[2] + outer[2] * inner[3],
    outer[1] * inner[2] + outer[3] * inner[3],
    outer[0] * inner[4] + outer[2] * inner[5] + outer[4],
    outer[1] * inner[4] + outer[3] * inner[5] + outer[5],
  ];
}

// A standalone viewer's mapping for an emitted nested <svg>: an
// authored viewBox maps via svgViewportTransform into the emitted
// width/height viewport (at emitted x/y); with no viewBox the nested
// svg contributes only the x/y translation (identity otherwise).
function emittedNestedMapping(out) {
  const tag = /<svg\b([^>]*)>/.exec(out.slice(out.indexOf('<svg', 1)));
  assert.ok(tag, `expected a nested <svg> in: ${out}`);
  const attrs = tag[1];
  const get = (name) => {
    const m = new RegExp(`${name}="([^"]*)"`).exec(attrs);
    return m ? m[1] : null;
  };
  const parseLen = (v) => {
    if (v === null) return null;
    const n = Number.parseFloat(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const x = parseLen(get('x')) || 0;
  const y = parseLen(get('y')) || 0;
  const vbStr = get('viewBox');
  if (vbStr === null) return [1, 0, 0, 1, x, y];
  const width = parseLen(get('width'));
  const height = parseLen(get('height'));
  assert.ok(width !== null && height !== null,
    `emitted nested svg carries viewBox but no absolute size: ${out}`);
  const duck = duckEl('svg', {
    viewBox: vbStr,
    preserveAspectRatio: get('preserveAspectRatio') || 'xMidYMid meet',
  });
  const m = svgViewportTransform(duck, width, height);
  assert.ok(m !== null, `emitted nested mapping unusable: ${out}`);
  return [m[0], m[1], m[2], m[3], m[4] + x, m[5] + y];
}

// rev-m910-xe3n P1: the composed end geometry — emitted nested-svg
// mapping ∘ baked matrix — must equal translate(x,y) ∘ the authored
// viewport transform exactly once, for every alignment mode.
function assertComposedNestedGeometry(out, nestedDuck, w, h, x, y, label) {
  const expected = svgViewportTransform(nestedDuck, w, h);
  assert.ok(expected !== null, `${label}: authored transform unusable`);
  const want = [expected[0], expected[1], expected[2], expected[3], expected[4] + x, expected[5] + y];
  const composed = composeM(emittedNestedMapping(out), matrixOf(out));
  assertMatrixClose(composed, want, `${label} composed`);
}

// ---------------------------------------------------------------------------
// preserveAspectRatio transform math (numeric)
// ---------------------------------------------------------------------------

test('M910: svgViewportTransform meet centers with min scale', () => {
  const node = duckEl('svg', { viewBox: '0 0 100 50', preserveAspectRatio: 'xMidYMid meet' });
  // viewport 200x200: sx=2, sy=4 -> meet s=2; scaled 200x100; free y=100 -> f=50
  assertMatrixClose(svgViewportTransform(node, 200, 200), [2, 0, 0, 2, 0, 50], 'meet center');
});

test('M910: svgViewportTransform slice uses max scale and negative offsets', () => {
  const node = duckEl('svg', { viewBox: '0 0 100 50', preserveAspectRatio: 'xMidYMid slice' });
  // sx=2, sy=4 -> slice s=4; scaled 400x200; free x=-200 -> e=-100
  assertMatrixClose(svgViewportTransform(node, 200, 200), [4, 0, 0, 4, -100, 0], 'slice center');
});

test('M910: svgViewportTransform honors xMin/xMax/YMin/YMax alignment', () => {
  const minNode = duckEl('svg', { viewBox: '0 0 100 50', preserveAspectRatio: 'xMinYMin meet' });
  assertMatrixClose(svgViewportTransform(minNode, 200, 200), [2, 0, 0, 2, 0, 0], 'min/min');
  const maxNode = duckEl('svg', { viewBox: '0 0 100 50', preserveAspectRatio: 'xMaxYMax meet' });
  assertMatrixClose(svgViewportTransform(maxNode, 200, 200), [2, 0, 0, 2, 0, 100], 'max/max');
  const sliceMax = duckEl('svg', { viewBox: '0 0 100 50', preserveAspectRatio: 'xMaxYMax slice' });
  // s=4, scaled 400x200, free x=-200 -> xMax e=-200, yMax f=0
  assertMatrixClose(svgViewportTransform(sliceMax, 200, 200), [4, 0, 0, 4, -200, 0], 'slice max');
});

test('M910: svgViewportTransform none stretches independently', () => {
  const node = duckEl('svg', { viewBox: '10 20 100 50', preserveAspectRatio: 'none' });
  assertMatrixClose(svgViewportTransform(node, 200, 200), [2, 0, 0, 4, -20, -80], 'none');
});

test('M910: svgViewportTransform applies viewBox min offsets and defaults', () => {
  const node = duckEl('svg', { viewBox: '10 20 100 50' });
  // default xMidYMid meet: s=2, e=0-10*2=-20, f=50-20*2=10
  assertMatrixClose(svgViewportTransform(node, 200, 200), [2, 0, 0, 2, -20, 10], 'default par');
  const bare = duckEl('svg', { viewBox: '0 0 100 50', preserveAspectRatio: 'xMinYMax' });
  // bare alignment defaults to meet: s=2, e=0, f=100
  assertMatrixClose(svgViewportTransform(bare, 200, 200), [2, 0, 0, 2, 0, 100], 'bare align meet');
});

test('M910: svgViewportTransform returns null for garbage and never throws', () => {
  assert.equal(svgViewportTransform(null, 100, 100), null);
  assert.equal(svgViewportTransform(duckEl('svg', { viewBox: '0 0 NaN 50' }), 100, 100), null);
  assert.equal(svgViewportTransform(duckEl('svg', { viewBox: '0 0 0 50' }), 100, 100), null);
  assert.equal(svgViewportTransform(duckEl('svg', { viewBox: '0 0 10 10', preserveAspectRatio: 'bogus' }), 100, 100) !== null, true);
  // garbage PAR falls back to the default (xMidYMid meet), not null
  const fb = svgViewportTransform(duckEl('svg', { viewBox: '0 0 100 50', preserveAspectRatio: 'bogus' }), 200, 200);
  assertMatrixClose(fb, [2, 0, 0, 2, 0, 50], 'garbage par default');
  assert.equal(svgViewportTransform(duckEl('svg', { viewBox: '0 0 10 10' }), 0, 100), null);
  assert.equal(svgViewportTransform(duckEl('svg', { viewBox: '0 0 10 10' }), Number.NaN, 100), null);
});

// ---------------------------------------------------------------------------
// Nested viewport sizes (% and px) + serializer bake
// ---------------------------------------------------------------------------

test('M910: svgNestedViewportSize resolves % and px against the parent', () => {
  const pct = duckEl('svg', { width: '50%', height: '25%' });
  assert.deepEqual(svgNestedViewportSize(pct, 200, 400), { width: 100, height: 100 });
  const px = duckEl('svg', { width: '40px', height: '30' });
  assert.deepEqual(svgNestedViewportSize(px, 200, 400), { width: 40, height: 30 });
  const oneAxis = duckEl('svg', { width: '50%', viewBox: '0 0 10 20' });
  const resolved = svgNestedViewportSize(oneAxis, 200, 400);
  assert.equal(resolved.width, 100);
  assert.equal(resolved.height, 200);
  assert.deepEqual(svgNestedViewportSize(null, 10, 10), { width: null, height: null });
  assert.deepEqual(svgNestedViewportSize(duckEl('svg', {}), 10, 10), { width: null, height: null });
});

test('M910: nested svg bakes the preserveAspectRatio viewport transform', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 100">'
      + '<svg x="10" y="5" width="50%" height="50" viewBox="0 0 10 10" preserveAspectRatio="xMidYMid meet">'
      + '<rect width="10" height="10" fill="red"/></svg></svg>',
  );
  const out = serializeSvgNode(svg, { width: 200, height: 100 });
  // parent 200x100; nested 50% x 50px = 100x50 viewport at (10,5);
  // viewBox 10x10 meet -> s=min(10,5)=5, scaled 50x50, free x=50 -> e=25+10=35, f=0+5=5
  assertMatrixClose(matrixOf(out), [5, 0, 0, 5, 35, 5], 'nested bake');
  assert.match(out, /overflow="hidden"/);
  // rev-m910-xe3n P1: single application — the emitted nested svg must
  // not re-apply the viewport transform (no viewBox/x/y left, px size).
  assert.match(out, /<svg width="100" height="50">/);
  assert.doesNotMatch(out, /viewBox="0 0 10 10"/);
  assert.doesNotMatch(out, /preserveAspectRatio/);
  const nested = duckEl('svg', { viewBox: '0 0 10 10', preserveAspectRatio: 'xMidYMid meet' });
  assertComposedNestedGeometry(out, nested, 100, 50, 10, 5, 'meet %');
});

test('M910: nested svg with slice crops via negative translate', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 100">'
      + '<svg width="20" height="20" viewBox="0 0 10 5" preserveAspectRatio="xMidYMid slice">'
      + '<rect width="10" height="5"/></svg></svg>',
  );
  const out = serializeSvgNode(svg, { width: 100, height: 100 });
  // sx=2, sy=4 -> slice s=4; scaled 40x20; free x=-20 -> e=-10
  assertMatrixClose(matrixOf(out), [4, 0, 0, 4, -10, 0], 'nested slice');
  assert.match(out, /<svg width="20" height="20">/);
  const nested = duckEl('svg', { viewBox: '0 0 10 5', preserveAspectRatio: 'xMidYMid slice' });
  assertComposedNestedGeometry(out, nested, 20, 20, 0, 0, 'slice px');
});

test('M910: nested svg meet with non-zero offset applies the transform exactly once', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 100"><svg width="100" height="50" viewBox="0 0 10 10" '
      + 'preserveAspectRatio="xMidYMid meet"><rect width="10" height="10" fill="red"/></svg></svg>',
  );
  const out = serializeSvgNode(svg, { width: 200, height: 200 });
  // Authored: s=5, e=25. A double-applying viewer would land at 50.
  assertMatrixClose(matrixOf(out), [5, 0, 0, 5, 25, 0], 'meet px matrix');
  assert.match(out, /<svg width="100" height="50">/);
  const nested = duckEl('svg', { viewBox: '0 0 10 10', preserveAspectRatio: 'xMidYMid meet' });
  assertComposedNestedGeometry(out, nested, 100, 50, 0, 0, 'meet px');
});

test('M910: nested svg none + slice alignments compose to the authored transform', () => {
  const doc = makeDoc();
  const cases = [
    {
      label: 'none', w: 100, h: 50, vb: '5 5 20 10', par: 'none', x: 3, y: 7,
      want: [5, 0, 0, 5, -22, -18],
    },
    {
      label: 'slice xMaxYMid', w: 20, h: 20, vb: '0 0 10 5', par: 'xMaxYMid slice', x: 0, y: 0,
      want: [4, 0, 0, 4, -20, 0],
    },
    {
      label: 'meet with min offsets', w: 200, h: 200, vb: '10 20 100 50', par: 'xMidYMid meet', x: 0, y: 0,
      want: [2, 0, 0, 2, -20, 10],
    },
  ];
  for (const c of cases) {
    const nested = duckEl('svg', { viewBox: c.vb, preserveAspectRatio: c.par });
    const svg = parseSvg(
      doc,
      `<svg viewBox="0 0 100 100"><svg x="${c.x}" y="${c.y}" width="${c.w}" height="${c.h}" `
        + `viewBox="${c.vb}" preserveAspectRatio="${c.par}"><rect width="4" height="4"/></svg></svg>`,
    );
    const out = serializeSvgNode(svg, { width: 400, height: 400 });
    assertMatrixClose(matrixOf(out), c.want, `${c.label} matrix`);
    assert.doesNotMatch(out, new RegExp(`viewBox="${c.vb.replace(/ /g, '\\s+')}"`));
    assertComposedNestedGeometry(out, nested, c.w, c.h, c.x, c.y, c.label);
  }
});

test('M910: nested svg sized only via inline style bakes against the style viewport', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 100"><svg style="width:50%;height:40%" viewBox="0 0 10 10">'
      + '<rect width="10" height="10"/></svg></svg>',
  );
  const out = serializeSvgNode(svg, { width: 200, height: 100 });
  // Style viewport = 50% of 200 x 40% of 100 = 100x40; viewBox 10x10
  // meet -> s=4, scaled 40x40, free x=60 -> e=30. The emitted nested
  // svg carries the resolved px viewport and no width/height style.
  assertMatrixClose(matrixOf(out), [4, 0, 0, 4, 30, 0], 'style-sized bake');
  assert.match(out, /<svg width="100" height="40">/);
  assert.doesNotMatch(out, /style="[^"]*width/);
  const nested = duckEl('svg', { viewBox: '0 0 10 10' });
  assertComposedNestedGeometry(out, nested, 100, 40, 0, 0, 'style %');
});

test('M910: nested svg with one style axis and one attribute axis resolves both', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 100"><svg width="25%" style="height:30px" viewBox="0 0 10 10">'
      + '<rect width="10" height="10"/></svg></svg>',
  );
  const out = serializeSvgNode(svg, { width: 200, height: 100 });
  // width = 25% of 200 = 50; height = 30px style; meet s=3, e=10
  assertMatrixClose(matrixOf(out), [3, 0, 0, 3, 10, 0], 'mixed axes bake');
  assert.match(out, /<svg width="50" height="30">/);
  const nested = duckEl('svg', { viewBox: '0 0 10 10' });
  assertComposedNestedGeometry(out, nested, 50, 30, 0, 0, 'mixed axes');
});

test('M910: nested svg without viewBox passes through unbaked', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 100"><svg x="1" y="2" width="50%" height="50%">'
      + '<rect width="10" height="10"/></svg></svg>',
  );
  const out = serializeSvgNode(svg, { width: 200, height: 200 });
  assert.doesNotMatch(out, /matrix\(/);
  assert.match(out, /width="50%" height="50%"/);
});

// ---------------------------------------------------------------------------
// currentColor propagation (incl. <use> shadow + <g> chains)
// ---------------------------------------------------------------------------

test('M910: currentColor bakes through nested <g> color chain', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" style="color: rgb(10, 20, 30)">'
      + '<g><g><path d="M0 0" fill="currentColor" stroke="currentColor"/></g></g></svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.match(out, /fill="rgb\(10, 20, 30\)" stroke="rgb\(10, 20, 30\)"/);
  assert.doesNotMatch(out, /currentColor/i);
});

test('M910: <g> color attribute overrides the root inline color for descendants', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" style="color: red">'
      + '<g color="rgb(1, 2, 3)"><path d="M0 0" fill="currentColor"/></g>'
      + '<path d="M1 1" fill="currentColor"/></svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.match(out, /<g color="rgb\(1, 2, 3\)"><path[^>]*fill="rgb\(1, 2, 3\)"/);
  assert.match(out, /<path d="M1 1" fill="red"/);
});

test('M910: resolver class color on <use> rides onto the emitted use element', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><defs><path id="i" fill="currentColor" d="M0 0"/></defs>'
      + '<use class="u" href="#i"/></svg>',
  );
  const h = createKernelTestHarness([{ selector: '.u', declarations: { color: 'rgb(0, 0, 255)' } }]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const out = serializeSvgNode(svg, { resolveStyle: h.kernel, width: 24, height: 24 });
    // The use element carries its instance color so standalone viewers
    // re-resolve the shadow tree's currentColor against it.
    assert.match(out, /<use class="u" href="#i" color="rgb\(0, 0, 255\)"\/>/);
  } finally {
    h.dispose();
  }
});

test('M910: <use> inline color stays authoritative for its shadow content', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" style="color:red">'
      + '<defs><path id="i" d="M0 0" fill="currentColor"/></defs>'
      + '<use href="#i" style="color: blue"/></svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.match(out, /<use href="#i" style="color: blue"\/>/);
});

// ---------------------------------------------------------------------------
// Style cascade priority: presentation attr vs inline vs class
// ---------------------------------------------------------------------------

test('M910: inherited parent fill does not clobber a child authored fill attribute', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g class="p"><path d="M0 0" fill="red" stroke="red"/></g></svg>',
  );
  const h = createKernelTestHarness([{ selector: '.p', declarations: { fill: 'blue', stroke: 'blue' } }]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const out = serializeSvgNode(svg, { resolveStyle: h.kernel, width: 24, height: 24 });
    assert.match(out, /<g class="p"[^>]*fill="#0000ff"[^>]*stroke="#0000ff"/);
    assert.match(out, /<path d="M0 0" fill="red" stroke="red"/);
  } finally {
    h.dispose();
  }
});

test('M910: direct class rule beats the authored presentation attribute', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path class="c" d="M0 0" fill="red" stroke-width="3"/></svg>',
  );
  const h = createKernelTestHarness([{
    selector: '.c',
    declarations: { fill: 'blue', 'stroke-width': '5px', 'stroke-linecap': 'round' },
  }]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const out = serializeSvgNode(svg, { resolveStyle: h.kernel, width: 24, height: 24 });
    const tag = out.match(/<path[^>]*\/>/)[0];
    assert.match(tag, /fill="#0000ff"/);
    assert.match(tag, /stroke-width="5px"/);
    assert.match(tag, /stroke-linecap="round"/);
  } finally {
    h.dispose();
  }
});

test('M910: inline style beats the presentation attribute without a resolver', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path d="M0 0" fill="red" style="fill: blue; stroke-width: 2px"/></svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  // M982 correction: the winning inline declaration is folded into the
  // stale attribute (both carriers now agree on `blue`); the pre-M982
  // output kept `fill="red"` and relied on the standalone viewer
  // re-applying inline > attribute priority.
  assert.match(out, /fill="blue" style="fill: blue; stroke-width: 2px"/);
});

test('M910: fill-opacity/stroke-opacity inherit resets copy the ancestor value', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g fill-opacity="0.4"><g>'
      + '<rect class="r" width="3" height="3" fill-opacity="0.9"/></g></g></svg>',
  );
  const h = createKernelTestHarness([{ selector: '.r', declarations: { 'fill-opacity': 'inherit' } }]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const out = serializeSvgNode(svg, { resolveStyle: h.kernel, width: 24, height: 24 });
    const tag = out.match(/<rect[^>]*\/>/)[0];
    assert.match(tag, /fill-opacity="0\.4"/);
  } finally {
    h.dispose();
  }
});

// ---------------------------------------------------------------------------
// Gradient / paint-server definition order independence
// ---------------------------------------------------------------------------

test('M910: url(#id) resolves whether the gradient is defined before or after use', () => {
  const doc = makeDoc();
  const before = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><defs><linearGradient id="g">'
      + '<stop offset="0" stop-color="red"/></linearGradient></defs>'
      + '<rect width="3" fill="url(#g)"/></svg>',
  );
  const after = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><rect width="3" fill="url(#g)"/>'
      + '<defs><linearGradient id="g"><stop offset="0" stop-color="red"/>'
      + '</linearGradient></defs></svg>',
  );
  const outBefore = serializeSvgNode(before, { width: 24, height: 24 });
  const outAfter = serializeSvgNode(after, { width: 24, height: 24 });
  assert.match(outBefore, /fill="url\(#g\)"/);
  assert.match(outAfter, /fill="url\(#g\)"/);
  assert.match(outAfter, /<linearGradient id="g">/);
});

test('M910: external paint-server url degrades to its fallback regardless of order', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><rect width="3" fill="url(https://ext.example/a.svg#g) #ff8800"/>'
      + '<defs><linearGradient id="g"><stop offset="0" stop-color="red"/>'
      + '</linearGradient></defs></svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.match(out, /fill="#ff8800"/);
  assert.doesNotMatch(out, /ext\.example/);
});

test('M910: malformed gradient stops and paths serialize without throwing', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><defs><linearGradient id="g">'
      + '<stop offset="notanumber" stop-color="red"/>'
      + '<stop offset="200%" stop-color=""/></linearGradient></defs>'
      + '<rect width="3" fill="url(#g)"/><path d="M0 0 !!!" fill="red"/></svg>',
  );
  let out = null;
  assert.doesNotThrow(() => { out = serializeSvgNode(svg, { width: 24, height: 24 }); });
  assert.match(out, /fill="url\(#g\)"/);
  assert.match(out, /<path d="M0 0 !!!" fill="red"\/>/);
});

// ---------------------------------------------------------------------------
// Hostile / malformed inputs never throw (fail-closed, pre-existing throws kept)
// ---------------------------------------------------------------------------

test('M910: throwing style getter degrades instead of throwing', () => {
  const child = duckEl('path', { d: 'M0 0', fill: 'red' }, []);
  Object.defineProperty(child, 'style', {
    configurable: true,
    get() { throw new Error('boom'); },
  });
  const root = linkParents(duckEl('svg', { viewBox: '0 0 24 24' }, [child]));
  let out = null;
  assert.doesNotThrow(() => { out = serializeSvgNode(root, { width: 24, height: 24 }); });
  assert.match(out, /fill="red"/);
});

test('M910: throwing getAttributeNames degrades to the attribute maps', () => {
  const root = {
    nodeType: 1,
    _tagLower: 'svg',
    tagName: 'svg',
    childNodes: [],
    style: {},
    _attrs: new Map([['viewBox', '0 0 24 24']]),
    getAttributeNames() { throw new Error('boom'); },
    getAttribute(name) { throw new Error('boom'); },
  };
  let out = null;
  assert.doesNotThrow(() => { out = serializeSvgNode(root); });
  assert.match(out, /viewBox="0 0 24 24"/);
});

test('M910: throwing resolver callback fails closed with typed error and cause (ADR-037)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path d="M0 0" fill="red"/></svg>',
  );
  const boom = new Error('resolver boom');
  assert.throws(
    () => serializeSvgNode(svg, { width: 24, height: 24, resolveStyle: () => { throw boom; } }),
    (err) => {
      assert.equal(err instanceof Error, true);
      assert.equal(err.code, 'SVG_RESOLVE_STYLE_FAILED');
      assert.equal(err.cause, boom);
      return true;
    },
  );
});

test('M910: throwing parentNode getter on the root fails closed with typed error and cause (ADR-037)', () => {
  const root = duckEl('svg', { viewBox: '0 0 24 24' }, []);
  const boom = new Error('boom');
  Object.defineProperty(root, 'parentNode', {
    configurable: true,
    get() { throw boom; },
  });
  assert.throws(
    () => serializeSvgNode(root, { width: 24, height: 24 }),
    (err) => {
      assert.equal(err instanceof Error, true);
      assert.equal(err.code, 'SVG_QUERY_PROPERTY_READ_FAILED');
      assert.equal(err.cause, boom);
      return true;
    },
  );
});

test('M910: throwing nodeType getter fails closed with typed error and cause at entry helpers (ADR-037)', () => {
  const hostile = { _tagLower: 'svg', tagName: 'svg', childNodes: [], style: {} };
  const boom = new Error('boom');
  Object.defineProperty(hostile, 'nodeType', {
    configurable: true,
    get() { throw boom; },
  });
  const checkTyped = (err) => {
    assert.equal(err instanceof Error, true);
    assert.equal(err.code, 'SVG_QUERY_PROPERTY_READ_FAILED');
    assert.equal(err.cause, boom);
    return true;
  };
  assert.throws(() => serializeSvgNode(hostile), checkTyped);
  assert.throws(() => svgIntrinsicSizeOf(hostile), checkTyped);
  assert.throws(() => svgAspectRatioOf(hostile), checkTyped);
  assert.throws(() => svgCssWidthPxOf(hostile), checkTyped);
});

test('M910: NaN viewBox yields intrinsic nulls and no NaN dimensions in output', () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 NaN 24"><rect width="3"/></svg>';
  const svg = host.firstChild;
  assert.equal(svgIntrinsicSizeOf(svg), null);
  assert.equal(svgAspectRatioOf(svg), null);
  const out = serializeSvgNode(svg);
  // No derived NaN root dimensions are emitted (the authored viewBox
  // string itself passes through verbatim, as before).
  assert.doesNotMatch(out, /width="NaN"|height="NaN"/);
  assert.doesNotMatch(out, /width="\d+(\.\d+)?" height="\d+(\.\d+)?"\s*\/?>.*NaN.*width=/);
});

test('M910: cyclic subtree still fails closed (pinned contract)', () => {
  const cycGroup = duckEl('g', {}, []);
  const cycSvg = duckEl('svg', { viewBox: '0 0 1 1' }, [cycGroup]);
  cycGroup.childNodes.push(cycSvg);
  assert.throws(() => serializeSvgNode(cycSvg), /cyclic/);
});
