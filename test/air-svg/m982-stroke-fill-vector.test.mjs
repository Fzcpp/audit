import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { svgToDataUrl, svgViewportTransform } from '../../src/air-svg/svg-query.mjs';
import { createSvgRasterCache } from '../../src/air-svg/raster-cache.mjs';
import { serializeSvgNode } from '../../src/air-svg/svg-serialize.mjs';
import {
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { parseSvg, makeDoc, fakeDecoder, svgCore } from './helpers.mjs';

const previousInlineProvider = getInlineCoreAdapterProvider();

before(() => {
  setInlineCoreAdapterProvider({ exports: svgCore.exports, memory: svgCore.memory });
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

// M982: line icons (`fill="none" stroke="currentColor" stroke-width="2"
// stroke-linecap="round" stroke-dasharray="…"`, or
// `vector-effect="non-scaling-stroke"`) must never paint as filled
// blobs. air-svg rasterizes by serializing the subtree to a standalone
// SVG string and decoding it, so fidelity lives in what the serializer
// emits: `fill="none"` (attribute, inline style, or resolved value)
// must survive as the effective fill with ZERO filled paint, the true
// stroke (color/width/linecap/dash, scaled or non-scaling) must be
// present for the decoder to stroke, and hostile stroke attributes
// must never throw.

function pathTag(out) {
  const m = out.match(/<path[^>]*\/>/);
  assert.ok(m, `expected a <path> tag in: ${out}`);
  return m[0];
}

test('M982: fill="none" line icon keeps zero fill and the full stroke set', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="none" stroke="red" '
    + 'stroke-width="2" stroke-linecap="round" stroke-dasharray="4 2"/></svg>',
  );
  const out = serializeSvgNode(svg, { width: 100, height: 100 });
  const tag = pathTag(out);
  assert.match(tag, /fill="none"/);
  assert.match(tag, /stroke="red"/);
  assert.match(tag, /stroke-width="2"/);
  assert.match(tag, /stroke-linecap="round"/);
  assert.match(tag, /stroke-dasharray="4 2"/);
  // No second fill carrier may contradict `none`.
  assert.doesNotMatch(tag, /fill="(?!none")[^"]*"/);
  assert.doesNotMatch(tag, /fill:\s*(?!none\b)/);
});

test('M982: stroke-only path (no fill attr) does not gain a fill', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 10" stroke="red" stroke-width="1"/></svg>',
  );
  const tag = pathTag(serializeSvgNode(svg));
  assert.match(tag, /stroke="red"/);
  assert.doesNotMatch(tag, /fill=/);
  assert.doesNotMatch(tag, /fill:/);
});

test('M982: inline style fill:none beats the presentation fill attribute (both carriers agree)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="blue" stroke="red" '
    + 'style="fill:none; stroke:#fff"/></svg>',
  );
  const tag = pathTag(serializeSvgNode(svg));
  assert.match(tag, /fill="none"/);
  assert.match(tag, /stroke="#fff"/);
  assert.doesNotMatch(tag, /blue|stroke="red"/);
  assert.match(tag, /style="fill: none; stroke: #fff"/);
});

test('M982: inline style fill:blue beats fill="none" attribute (style wins both ways)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="none" stroke="red" style="fill:blue"/></svg>',
  );
  const tag = pathTag(serializeSvgNode(svg));
  assert.match(tag, /fill="blue"/);
  assert.doesNotMatch(tag, /fill="none"/);
});

test('M982: !important inline fill:none folds over the attribute', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="blue" style="fill: none !important"/></svg>',
  );
  const tag = pathTag(serializeSvgNode(svg));
  assert.match(tag, /fill="none"/);
  assert.match(tag, /fill: none !important/);
  assert.doesNotMatch(tag, /blue/);
});

test('M982: ancestor fill does not repaint a child fill="none"; child stroke keeps its own width', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><g fill="blue"><path d="M0 0L10 0" fill="none" stroke="red" stroke-width="2"/></g></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.match(out, /<g fill="blue">/);
  const tag = pathTag(out);
  assert.match(tag, /fill="none"/);
  assert.match(tag, /stroke-width="2"/);
});

test('M982: resolved fill:none / stroke values win over attrs and inline paint', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="blue" stroke="red" style="fill: green"/></svg>',
  );
  const path = svg.childNodes[0];
  const tag = pathTag(serializeSvgNode(svg, {
    resolveStyle: new Map([[path, { fill: 'none', stroke: '#fff' }]]),
  }));
  assert.match(tag, /fill="none"/);
  assert.match(tag, /stroke="#fff"/);
  assert.doesNotMatch(tag, /blue|green|stroke="red"/);
});

test('M982: kernel fill:none rule beats authored fill attr; inline beats a normal rule', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 SVG fill/stroke 槽位（同 m566）' }, () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path class="i" d="M0 0L10 0" fill="blue" stroke="red"/></svg>',
  );
  const h = createKernelTestHarness([{ selector: '.i', declarations: { fill: 'none' } }]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const tag = pathTag(serializeSvgNode(svg, { resolveStyle: h.kernel }));
    assert.match(tag, /fill="none"/);
    assert.doesNotMatch(tag, /fill="blue"/);

    // True cascade: a normal inline declaration outranks a normal rule,
    // so the resolved winner (green) folds over the attribute and the
    // rule's `none` does not paint.
    const inlineSvg = parseSvg(
      doc,
      '<svg viewBox="0 0 10 10"><path class="i" d="M0 0L10 0" fill="blue" stroke="red" style="fill: green"/></svg>',
    );
    h.resolveTree(inlineSvg, { viewport: { width: 1000, height: 800 } });
    const inlineTag = pathTag(serializeSvgNode(inlineSvg, { resolveStyle: h.kernel }));
    assert.match(inlineTag, /fill="green"/);
    assert.doesNotMatch(inlineTag, /fill="none"|fill="blue"/);
  } finally {
    h.dispose();
  }
});

test('M982: currentColor stroke bakes; fill="none" stays none', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path d="M0 0L24 0" fill="none" stroke="currentColor" stroke-width="2"/></svg>',
  );
  const tag = pathTag(serializeSvgNode(svg, { color: '#123456' }));
  assert.match(tag, /fill="none"/);
  assert.match(tag, /stroke="#123456"/);
  assert.match(tag, /stroke-width="2"/);
  assert.doesNotMatch(tag, /currentColor/i);
});

test('M982: stroke-width scales with the viewBox transform unless non-scaling (markup + transform proof)', () => {
  const doc = makeDoc();
  // Scaling stroke: viewBox 0 0 10 10 rasterized at 100x100 => CTM scale
  // 10, so stroke-width 1 paints 10 device px. The serializer bakes the
  // root width/height and keeps the user unit; the decoder's
  // preserveAspectRatio mapping applies the scale.
  const scaling = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="none" stroke="red" stroke-width="1"/></svg>',
  );
  const scalingOut = serializeSvgNode(scaling, { width: 100, height: 100 });
  assert.match(scalingOut, /width="100" height="100"/);
  assert.match(pathTag(scalingOut), /stroke-width="1"/);
  assert.doesNotMatch(pathTag(scalingOut), /vector-effect/);
  const m = svgViewportTransform(scaling, 100, 100);
  assert.deepEqual(m, [10, 0, 0, 10, 0, 0]);
  const detScale = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
  assert.equal(detScale, 10);
  assert.equal(1 * detScale, 10); // 1 user unit -> 10 device px

  // Non-scaling stroke: the same user-unit width stays 1 viewport px
  // because the decoder honors vector-effect; both carriers (authored
  // attr and resolved value) must survive serialization.
  const nonScaling = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="none" stroke="red" stroke-width="1" '
    + 'vector-effect="non-scaling-stroke"/></svg>',
  );
  const nsOut = serializeSvgNode(nonScaling, { width: 100, height: 100 });
  const nsTag = pathTag(nsOut);
  assert.match(nsTag, /stroke-width="1"/);
  assert.match(nsTag, /vector-effect="non-scaling-stroke"/);
  assert.match(nsTag, /fill="none"/);

  const path = nonScaling.childNodes[0];
  const resolvedOut = serializeSvgNode(nonScaling, {
    width: 100,
    height: 100,
    resolveStyle: new Map([[path, { 'vector-effect': 'non-scaling-stroke', 'stroke-width': '1' }]]),
  });
  assert.match(pathTag(resolvedOut), /vector-effect="non-scaling-stroke"/);
  assert.match(pathTag(resolvedOut), /stroke-width="1"/);
});

test('M982: resolved vector-effect camelCase and kernel rule bake non-scaling-stroke', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 vector-effect/stroke-width 槽位（同 m566）' }, () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path class="i" d="M0 0L10 0" fill="none" stroke="red" stroke-width="1"/></svg>',
  );
  const path = svg.childNodes[0];
  const byMap = serializeSvgNode(svg, {
    width: 100,
    height: 100,
    resolveStyle: new Map([[path, { vectorEffect: 'non-scaling-stroke' }]]),
  });
  assert.match(pathTag(byMap), /vector-effect="non-scaling-stroke"/);

  const h = createKernelTestHarness([{ selector: '.i', declarations: { 'vector-effect': 'non-scaling-stroke', 'stroke-width': '1' } }]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const byRule = serializeSvgNode(svg, { width: 100, height: 100, resolveStyle: h.kernel });
    assert.match(pathTag(byRule), /vector-effect="non-scaling-stroke"/);
    assert.match(pathTag(byRule), /stroke-width="1"/);
  } finally {
    h.dispose();
  }
});

test('M982: vector-effect var() resolves strictly from inline style, attribute and resolved value', () => {
  const doc = makeDoc();
  const customProps = { '--ve': 'non-scaling-stroke' };

  const inlineSvg = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="none" stroke="red" stroke-width="1" '
    + 'style="vector-effect: var(--ve, non-scaling-stroke)"/></svg>',
  );
  const inlineOut = serializeSvgNode(inlineSvg, { width: 100, height: 100, customProps });
  assert.match(inlineOut, /vector-effect: non-scaling-stroke/);
  assert.doesNotMatch(inlineOut, /var\(--ve/);

  const attrSvg = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="none" stroke="red" stroke-width="1" vector-effect="var(--ve)"/></svg>',
  );
  const attrOut = serializeSvgNode(attrSvg, { width: 100, height: 100, customProps });
  assert.match(pathTag(attrOut), /vector-effect="non-scaling-stroke"/);
  // Unresolvable token keeps its authored form (P2-2 contract).
  const bareOut = serializeSvgNode(attrSvg, { width: 100, height: 100 });
  assert.match(pathTag(bareOut), /vector-effect="var\(--ve\)"/);

  const path = attrSvg.childNodes[0];
  const resolvedOut = serializeSvgNode(attrSvg, {
    width: 100,
    height: 100,
    customProps,
    resolveStyle: new Map([[path, { 'vector-effect': 'var(--ve, non-scaling-stroke)' }]]),
  });
  assert.match(pathTag(resolvedOut), /vector-effect="non-scaling-stroke"/);
});

test('M982: inline vector-effect folds over a stale vector-effect="none" attribute', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="none" stroke="red" stroke-width="1" '
    + 'vector-effect="none" style="vector-effect: non-scaling-stroke"/></svg>',
  );
  const tag = pathTag(serializeSvgNode(svg, { width: 100, height: 100 }));
  assert.match(tag, /vector-effect="non-scaling-stroke"/);
  assert.doesNotMatch(tag, /vector-effect="none"/);
});

test('M982: stroke-linecap round/square/butt and dasharray pass through attrs, style and resolved', () => {
  const doc = makeDoc();
  for (const cap of ['round', 'square', 'butt']) {
    const svg = parseSvg(
      doc,
      `<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="none" stroke="red" stroke-linecap="${cap}" stroke-dasharray="4 2"/></svg>`,
    );
    const tag = pathTag(serializeSvgNode(svg));
    assert.match(tag, new RegExp(`stroke-linecap="${cap}"`));
    assert.match(tag, /stroke-dasharray="4 2"/);
  }
  const styled = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="none" stroke="red" '
    + 'style="stroke-dasharray: 4 2; stroke-linecap: round; vector-effect: non-scaling-stroke"/></svg>',
  );
  const styledTag = pathTag(serializeSvgNode(styled, { width: 100, height: 100 }));
  assert.match(styledTag, /stroke-dasharray: 4 2/);
  assert.match(styledTag, /stroke-linecap: round/);
  assert.match(styledTag, /vector-effect: non-scaling-stroke/);

  // Resolved dash replaces authored dash; unrelated inline width stays.
  const svg2 = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="none" stroke="red" stroke-dasharray="9 9" style="stroke-width: 7"/></svg>',
  );
  const p2 = svg2.childNodes[0];
  const tag2 = pathTag(serializeSvgNode(svg2, {
    resolveStyle: new Map([[p2, { 'stroke-dasharray': '4 2' }]]),
  }));
  assert.match(tag2, /stroke-dasharray="4 2"/);
  assert.doesNotMatch(tag2, /stroke-dasharray="9 9"/);
  assert.match(tag2, /style="stroke-width: 7"/);
});

test('M982: inline stroke-width/dash fold over stale attributes without a resolver', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="none" stroke="red" stroke-width="9" '
    + 'stroke-dasharray="9 9" style="stroke-width: 2; stroke-dasharray: 4 2"/></svg>',
  );
  const tag = pathTag(serializeSvgNode(svg));
  assert.match(tag, /stroke-width="2"/);
  assert.match(tag, /stroke-dasharray="4 2"/);
  assert.doesNotMatch(tag, /stroke-width="9"|stroke-dasharray="9 9"/);
});

test('M982: rect/circle/line/polyline stroke passthrough keeps fill="none" and stroke set', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><line x1="0" y1="0" x2="10" y2="0" stroke="red" fill="none" stroke-width="2"/>'
    + '<polyline points="0,0 5,5" stroke="blue" fill="none" stroke-linecap="round"/>'
    + '<rect width="4" height="4" fill="none" stroke="green" stroke-dasharray="3 1"/>'
    + '<circle r="3" fill="none" stroke="#000" vector-effect="non-scaling-stroke"/></svg>',
  );
  const out = serializeSvgNode(svg, { width: 100, height: 100 });
  assert.match(out, /<line[^>]*stroke="red" fill="none"[^>]*stroke-width="2"/);
  assert.match(out, /<polyline[^>]*stroke="blue" fill="none"[^>]*stroke-linecap="round"/);
  assert.match(out, /<rect[^>]*fill="none" stroke="green" stroke-dasharray="3 1"/);
  assert.match(out, /<circle[^>]*fill="none" stroke="#000"[^>]*vector-effect="non-scaling-stroke"/);
});

test('M982: fill-opacity="0" and stroke="none" survive (zero-alpha fill is not a fill paint)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="blue" fill-opacity="0" stroke="red"/></svg>',
  );
  const tag = pathTag(serializeSvgNode(svg));
  assert.match(tag, /fill-opacity="0"/);
  assert.match(tag, /stroke="red"/);

  const svg2 = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="red" stroke="none" stroke-width="2"/></svg>',
  );
  const tag2 = pathTag(serializeSvgNode(svg2));
  assert.match(tag2, /stroke="none"/);
  assert.match(tag2, /fill="red"/);
});

test('M982: hostile stroke attributes never throw and fail closed', () => {
  const doc = makeDoc();
  const payloads = [
    'none; background:url(https://evil.example/x)',
    'red" onload="boot()',
    'url(https://evil.example/x.svg#g)',
    '4;fill:blue',
    'javascript:alert(1)',
    'expression(alert(1))',
  ];
  for (const bad of payloads) {
    const svg = parseSvg(
      doc,
      `<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="${bad}" stroke="red" stroke-width="2"/></svg>`,
    );
    let out = '';
    assert.doesNotThrow(() => { out = serializeSvgNode(svg); }, bad);
    assert.doesNotMatch(out, /evil\.example|onload|javascript|expression/i, bad);
  }
  for (const badWidth of ['NaN', '-2', '2; zoom: 1', 'var(--w)expression(x)']) {
    const svg = parseSvg(
      doc,
      `<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="none" stroke="red" stroke-width="${badWidth}"/></svg>`,
    );
    assert.doesNotThrow(() => serializeSvgNode(svg), badWidth);
  }
  // Hostile style getter on a duck-typed path node: degrade, keep attrs.
  const evil = {
    nodeType: 1,
    tagName: 'path',
    childNodes: [],
    _attrs: new Map([['d', 'M0 0L10 0'], ['fill', 'none'], ['stroke', 'red'], ['stroke-width', '2']]),
  };
  Object.defineProperty(evil, 'style', { get() { throw new Error('hostile'); } });
  const host = {
    nodeType: 1,
    tagName: 'svg',
    childNodes: [evil],
    _attrs: new Map([['viewBox', '0 0 10 10']]),
    style: {},
  };
  let out = '';
  assert.doesNotThrow(() => { out = serializeSvgNode(host); });
  assert.match(out, /fill="none"/);
  assert.match(out, /stroke="red"/);
});

test('M982: raster cache decodes the serialized line icon at the scaled size (decoder receives stroke markup)', async () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="none" stroke="red" stroke-width="1"/></svg>',
  );
  const decoder = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage: decoder.decodeImage });
  const result = await cache.rasterize(svg, { width: 100, height: 100 });
  assert.equal(result.width, 100);
  assert.equal(result.height, 100);
  assert.equal(decoder.calls.length, 1);
  const markup = decodeURIComponent(decoder.calls[0].slice('data:image/svg+xml;charset=utf-8,'.length));
  assert.match(markup, /width="100" height="100"/);
  assert.match(markup, /fill="none"/);
  assert.match(markup, /stroke="red"/);
  assert.match(markup, /stroke-width="1"/);
  // The data URL is exactly the serialized standalone string.
  assert.equal(decoder.calls[0], svgToDataUrl(serializeSvgNode(svg, { width: 100, height: 100 })));
  cache.clear();
});

// ---- M982 r2 (review rev-m982-h-n1w8): fold guard pins ----

test('M982 r2 P2-1: CSS-wide inline winner never folds into the presentation attribute', () => {
  const doc = makeDoc();
  // `fill="inherit"` as an attribute is viewer-dependent; the inline
  // declaration must stay the sole wide-keyword carrier and the stale
  // authored attribute stays exactly as authored (base behavior).
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><g fill="#00aa00">'
    + '<path d="M0 0L10 0" fill="red" style="fill: inherit"/></g></svg>',
  );
  const tag = pathTag(serializeSvgNode(svg));
  assert.match(tag, /style="fill: inherit"/);
  assert.match(tag, /fill="red"/);
  assert.doesNotMatch(tag, /fill="inherit"/);
});

test('M982 r2 P2-1: every CSS-wide keyword skips the fold (initial/unset/revert/revert-layer)', () => {
  const doc = makeDoc();
  for (const kw of ['initial', 'unset', 'revert', 'revert-layer', 'INHERIT']) {
    const svg = parseSvg(
      doc,
      `<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="blue" style="fill: ${kw}"/></svg>`,
    );
    const tag = pathTag(serializeSvgNode(svg));
    assert.match(tag, new RegExp(`style="fill: ${kw}"`), kw);
    assert.match(tag, /fill="blue"/, kw);
    assert.doesNotMatch(tag, new RegExp(`fill="${kw.toLowerCase()}"`, 'i'), kw);
  }
  // Strict prop with a wide keyword under a parent value: attr stays authored.
  const svg2 = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><g stroke-width="7">'
    + '<path d="M0 0L10 0" stroke-width="9" style="stroke-width: inherit"/></g></svg>',
  );
  const tag2 = pathTag(serializeSvgNode(svg2));
  assert.match(tag2, /stroke-width="9"/);
  assert.match(tag2, /stroke-width: inherit/);
  assert.doesNotMatch(tag2, /stroke-width="inherit"/);
});

test('M982 r2 P2-2: literal-fallback var() folds the strict value over the stale attribute', () => {
  const doc = makeDoc();
  // stroke-width: the strict inline substitution consumed the fallback;
  // the attribute must carry the same concrete value, not the stale `9`.
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" stroke-width="9" style="stroke-width: var(--w, 2)"/></svg>',
  );
  const tag = pathTag(serializeSvgNode(svg));
  assert.match(tag, /stroke-width="2"/);
  assert.match(tag, /stroke-width: 2/);
  assert.doesNotMatch(tag, /stroke-width="9"/);

  // vector-effect: the scaling `none` attribute must not survive.
  const svg2 = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" vector-effect="none" '
    + 'style="vector-effect: var(--ve, non-scaling-stroke)"/></svg>',
  );
  const tag2 = pathTag(serializeSvgNode(svg2));
  assert.match(tag2, /vector-effect="non-scaling-stroke"/);
  assert.match(tag2, /vector-effect: non-scaling-stroke/);
  assert.doesNotMatch(tag2, /vector-effect="none"/);
});

test('M982 r2 P2-2: opacity/dasharray literal-fallback var() folds the strict value', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill-opacity="0.9" style="fill-opacity: var(--o, 0.25)"/></svg>',
  );
  const tag = pathTag(serializeSvgNode(svg));
  assert.match(tag, /fill-opacity="0\.25"/);
  assert.match(tag, /fill-opacity: 0\.25/);
  assert.doesNotMatch(tag, /fill-opacity="0\.9"/);

  const svg2 = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" stroke-dasharray="9" style="stroke-dasharray: var(--d, 4 2)"/></svg>',
  );
  const tag2 = pathTag(serializeSvgNode(svg2));
  assert.match(tag2, /stroke-dasharray="4 2"/);
  assert.doesNotMatch(tag2, /stroke-dasharray="9"/);
});

test('M982 r2 P2-3: invalid numeric winner keeps the valid authored carrier', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="blue" fill-opacity="0" '
    + 'style="fill-opacity: bogus-value-xyz"/></svg>',
  );
  const tag = pathTag(serializeSvgNode(svg));
  assert.match(tag, /fill-opacity="0"/);
  assert.doesNotMatch(tag, /fill-opacity="bogus-value-xyz"/);
  assert.match(tag, /fill-opacity: bogus-value-xyz/);

  const svg2 = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" stroke-width="3" style="stroke-width: bogus-value-xyz"/></svg>',
  );
  const tag2 = pathTag(serializeSvgNode(svg2));
  assert.match(tag2, /stroke-width="3"/);
  assert.doesNotMatch(tag2, /stroke-width="bogus-value-xyz"/);
});

test('M982 r2: unresolvable var() still skips the fold (authored token preserved)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" stroke-width="9" style="stroke-width: var(--w)"/></svg>',
  );
  const tag = pathTag(serializeSvgNode(svg));
  assert.match(tag, /stroke-width="9"/);
  assert.match(tag, /stroke-width: var\(--w\)/);
});
