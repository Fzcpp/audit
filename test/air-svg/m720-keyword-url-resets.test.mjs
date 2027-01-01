import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { resolvedStyleSignature } from '../../src/air-svg/svg-query.mjs';
import { createSvgResourceRegistry } from '../../src/air-svg/registry.mjs';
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

test('M720: resolved keyword/URL props bake from a Map over authored attrs', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><rect width="3" height="3" display="inline" pointer-events="auto" '
      + 'mix-blend-mode="normal" clip-path="none" cursor="auto"/></svg>',
  );
  const rect = svg.childNodes[0];
  const out = serializeSvgNode(svg, {
    resolveStyle: new Map([[rect, {
      'text-decoration': 'underline',
      'paint-order': 'stroke fill markers',
      'vector-effect': 'non-scaling-stroke',
      'shape-rendering': 'crispEdges',
      'text-rendering': 'optimizeSpeed',
      'image-rendering': 'pixelated',
      'color-interpolation': 'linearRGB',
      'color-rendering': 'optimizeSpeed',
      'pointer-events': 'none',
      'dominant-baseline': 'central',
      'alignment-baseline': 'middle',
      'baseline-shift': 'super',
      'mix-blend-mode': 'multiply',
      display: 'none',
      overflow: 'hidden',
      'clip-path': 'url(#clip)',
      mask: 'url(#m)',
      filter: 'url(#f)',
      'marker-start': 'url(#arrow)',
      'marker-mid': 'url(#dot)',
      'marker-end': 'url(#arrow2)',
      cursor: 'pointer',
      'font-variant-numeric': 'tabular-nums',
    }]]),
  });
  const tag = out.match(/<rect[^>]*\/>/)[0];
  for (const [prop, val] of [
    ['text-decoration', 'underline'],
    ['paint-order', 'stroke fill markers'],
    ['vector-effect', 'non-scaling-stroke'],
    ['shape-rendering', 'crispEdges'],
    ['text-rendering', 'optimizeSpeed'],
    ['image-rendering', 'pixelated'],
    ['color-interpolation', 'linearRGB'],
    ['color-rendering', 'optimizeSpeed'],
    ['pointer-events', 'none'],
    ['dominant-baseline', 'central'],
    ['alignment-baseline', 'middle'],
    ['baseline-shift', 'super'],
    ['mix-blend-mode', 'multiply'],
    ['display', 'none'],
    ['overflow', 'hidden'],
    ['clip-path', 'url(#clip)'],
    ['mask', 'url(#m)'],
    ['filter', 'url(#f)'],
    ['marker-start', 'url(#arrow)'],
    ['marker-mid', 'url(#dot)'],
    ['marker-end', 'url(#arrow2)'],
    ['cursor', 'pointer'],
    ['font-variant-numeric', 'tabular-nums'],
  ]) {
    assert.match(tag, new RegExp(`${prop.replace(/[-]/g, '\\-')}="${val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`), prop);
  }
  assert.doesNotMatch(tag, /display="inline"|pointer-events="auto"|mix-blend-mode="normal"|clip-path="none"/);
});

test('M720: camelCase resolved keyword props drop the inline declarations they override', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><rect width="3" style="display: block; shape-rendering: auto; stroke-width: 3px"/></svg>',
  );
  const rect = svg.childNodes[0];
  const out = serializeSvgNode(svg, {
    resolveStyle: (n) => (n === rect ? {
      display: 'none',
      shapeRendering: 'crispEdges',
      paintOrder: 'stroke fill',
      markerStart: 'url(#arrow)',
    } : null),
  });
  const tag = out.match(/<rect[^>]*\/>/)[0];
  assert.match(tag, /display="none"/);
  assert.match(tag, /shape-rendering="crispEdges"/);
  assert.match(tag, /paint-order="stroke fill"/);
  assert.match(tag, /marker-start="url\(#arrow\)"/);
  assert.doesNotMatch(tag, /display: block|shape-rendering: auto/);
  assert.match(tag, /style="stroke-width: 3px"/);
});

test('M720: kernel keyword rules bake; parent visibility inherits to child', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 SVG keyword/URL 槽位与 cascade provenance（同 m566）' } , () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><text class="t" x="1" y="9">T</text>'
      + '<g class="hidden"><rect width="4" height="4"/></g></svg>',
  );
  const resolver = createKernelTestHarness();
  resolver.setRules([
    { selector: '.t', declarations: {
      'text-decoration': 'underline',
      'paint-order': 'stroke fill',
      'dominant-baseline': 'central',
      'vector-effect': 'non-scaling-stroke',
      'shape-rendering': 'crispEdges',
      'pointer-events': 'none',
      'mix-blend-mode': 'multiply',
      'font-variant-numeric': 'tabular-nums',
    } },
    { selector: '.hidden', declarations: { visibility: 'hidden' } },
  ]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver, width: 24, height: 24 });
  const textTag = out.match(/<text[^>]*>/)[0];
  assert.match(textTag, /text-decoration="underline"/);
  assert.match(textTag, /paint-order="stroke fill"/);
  assert.match(textTag, /dominant-baseline="central"/);
  assert.match(textTag, /vector-effect="non-scaling-stroke"/);
  assert.match(textTag, /shape-rendering="crispEdges"/);
  assert.match(textTag, /pointer-events="none"/);
  assert.match(textTag, /mix-blend-mode="multiply"/);
  assert.match(textTag, /font-variant-numeric="tabular-nums"/);
  assert.match(out, /<rect width="4" height="4"[^>]*visibility="hidden"/);
});

test('M720: resolvedStyleSignature covers keyword/URL props; registry refresh detects change', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><rect width="3"/></svg>');
  const rect = svg.childNodes[0];
  const a = resolvedStyleSignature(rect, new Map([[rect, { display: 'none' }]]));
  const b = resolvedStyleSignature(rect, new Map([[rect, { display: 'block' }]]));
  assert.match(a, /display=none/);
  assert.notEqual(a, b);
  assert.match(
    resolvedStyleSignature(rect, new Map([[rect, { 'clip-path': 'url(#c)' }]])),
    /clip-path=url\(#c\)/,
  );
  assert.match(
    resolvedStyleSignature(rect, new Map([[rect, { 'font-variant-numeric': 'tabular-nums' }]])),
    /font-variant-numeric=tabular-nums/,
  );

  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 24 24"><rect width="4" height="4"/></svg>';
  doc.body.appendChild(host);
  const svg2 = host.firstChild;
  const rect2 = svg2.childNodes[0];
  let mode = 'none';
  const registry = createSvgResourceRegistry({
    doc,
    decodeImage: fakeDecoder().decodeImage,
    resolveStyle: (n) => (n === rect2 ? { display: mode } : null),
  });
  assert.equal(registry.refresh().unchanged, 1);
  mode = 'block';
  assert.equal(registry.refresh().changed, 1);
  assert.equal(registry.refresh().unchanged, 1);
  registry.dispose();
});

test('M720: wide-keyword resets of keyword/URL props replace stale authored attrs', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 SVG keyword/URL 槽位与 cascade provenance（同 m566）' } , () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><rect class="r" width="3" text-decoration="underline" paint-order="fill" '
      + 'vector-effect="non-scaling-stroke" shape-rendering="crispEdges" text-rendering="optimizeSpeed" '
      + 'image-rendering="pixelated" color-interpolation="linearRGB" color-rendering="optimizeSpeed" '
      + 'pointer-events="none" dominant-baseline="central" font-variant-numeric="tabular-nums" '
      + 'mix-blend-mode="multiply" display="none" clip-path="url(#c)" mask="url(#m)" filter="url(#f)" '
      + 'marker-start="url(#a)" cursor="pointer"/></svg>',
  );
  const resolver = createKernelTestHarness();
  resolver.setRules([{ selector: '.r', declarations: {
    'text-decoration': 'initial',
    'paint-order': 'initial',
    'vector-effect': 'initial',
    'shape-rendering': 'initial',
    'text-rendering': 'initial',
    'image-rendering': 'initial',
    'color-interpolation': 'initial',
    'color-rendering': 'initial',
    'pointer-events': 'initial',
    'dominant-baseline': 'initial',
    'font-variant-numeric': 'initial',
    'mix-blend-mode': 'initial',
    display: 'initial',
    'clip-path': 'initial',
    mask: 'initial',
    filter: 'initial',
    'marker-start': 'initial',
    cursor: 'initial',
  } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver, width: 24, height: 24 });
  const tag = out.match(/<rect[^>]*\/>/)[0];
  for (const [prop, val] of [
    ['text-decoration', 'none'],
    ['paint-order', 'normal'],
    ['vector-effect', 'none'],
    ['shape-rendering', 'auto'],
    ['text-rendering', 'auto'],
    ['image-rendering', 'auto'],
    ['color-interpolation', 'sRGB'],
    ['color-rendering', 'auto'],
    ['pointer-events', 'visiblePainted'],
    ['dominant-baseline', 'auto'],
    ['font-variant-numeric', 'normal'],
    ['mix-blend-mode', 'normal'],
    ['display', 'inline'],
    ['clip-path', 'none'],
    ['mask', 'none'],
    ['filter', 'none'],
    ['marker-start', 'none'],
    ['cursor', 'auto'],
  ]) {
    assert.match(tag, new RegExp(`${prop.replace(/[-]/g, '\\-')}="${val}"`), prop);
  }
  assert.doesNotMatch(tag, /text-decoration="underline"|paint-order="fill"|display="none"|pointer-events="none"|mix-blend-mode="multiply"|clip-path="url\(#c\)"|cursor="pointer"/);
});

test('M720: unset inherits inherited keyword props and resets non-inherited ones', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 SVG keyword/URL 槽位与 cascade provenance（同 m566）' } , () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g dominant-baseline="central" pointer-events="none" clip-path="url(#c)">'
      + '<rect class="r" width="3" dominant-baseline="auto" pointer-events="auto" '
      + 'clip-path="none" mix-blend-mode="multiply" display="block"/></g></svg>',
  );
  const resolver = createKernelTestHarness();
  resolver.setRules([{ selector: '.r', declarations: {
    'dominant-baseline': 'unset',
    'pointer-events': 'inherit',
    'clip-path': 'unset',
    'mix-blend-mode': 'unset',
    display: 'revert',
  } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver, width: 24, height: 24 });
  const tag = out.match(/<rect[^>]*\/>/)[0];
  assert.match(tag, /dominant-baseline="central"/);
  assert.match(tag, /pointer-events="none"/);
  assert.match(tag, /clip-path="none"/);
  assert.match(tag, /mix-blend-mode="normal"/);
  assert.match(tag, /display="inline"/);
  assert.doesNotMatch(tag, /dominant-baseline="auto"|pointer-events="auto"|mix-blend-mode="multiply"|display="block"/);
});

test('M720: inherit on non-inherited clip-path reads only the direct parent', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 SVG keyword/URL 槽位与 cascade provenance（同 m566）' } , () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g clip-path="url(#outer)"><g>'
      + '<rect class="r" width="3" clip-path="url(#stale)"/></g></g></svg>',
  );
  const resolver = createKernelTestHarness();
  resolver.setRules([{ selector: '.r', declarations: { 'clip-path': 'inherit' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver, width: 24, height: 24 });
  const tag = out.match(/<rect[^>]*\/>/)[0];
  assert.match(tag, /clip-path="none"/);
  assert.doesNotMatch(tag, /clip-path="url\(#outer\)"|clip-path="url\(#stale\)"/);
});

test('M720: unsafe resolved keyword/URL values fail closed over authored attrs', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><rect width="3" display="block" pointer-events="auto" '
      + 'clip-path="url(#own)" marker-start="url(#arrow)" cursor="pointer"/></svg>',
  );
  const rect = svg.childNodes[0];
  const out = serializeSvgNode(svg, {
    resolveStyle: new Map([[rect, {
      display: 'url(https://evil.example/x)',
      'pointer-events': 'none; fill: red',
      'clip-path': 'url(https://evil.example/c)',
      'marker-start': 'url(https://evil.example/m) red',
      cursor: 'javascript:alert(1)',
    }]]),
  });
  assert.doesNotMatch(out, /evil\.example|javascript|fill: red/);
  assert.match(out, /display="block"/);
  assert.match(out, /pointer-events="auto"/);
  assert.match(out, /clip-path="url\(#own\)"/);
  assert.match(out, /marker-start="url\(#arrow\)"/);
  assert.match(out, /cursor="pointer"/);
});

test('M720: inherited-only cascade values do not clobber authored attrs; direct rules still win', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 SVG keyword/URL 槽位与 cascade provenance（同 m566）' } , () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 30"><g class="p"><text x="5" y="20" font-size="12" visibility="visible">Hi</text></g></svg>',
  );
  const inherited = createKernelTestHarness();
  inherited.setRules([{ selector: '.p', declarations: { 'font-size': '20px', visibility: 'hidden' } }]);
  const outInherited = serializeSvgNode(svg, { resolveStyle: inherited, width: 100, height: 30 });
  const textTag = outInherited.match(/<text[^>]*>/)[0];
  assert.match(textTag, /font-size="12"/);
  assert.match(textTag, /visibility="visible"/);
  assert.doesNotMatch(textTag, /font-size="20px"|visibility="hidden"/);
  // The parent itself carries the baked rule.
  assert.match(outInherited, /<g class="p"[^>]*font-size="20px"[^>]*visibility="hidden"/);

  const svg2 = parseSvg(
    doc,
    '<svg viewBox="0 0 100 30"><g class="p"><text class="t" x="5" y="20" font-size="12">Hi</text></g></svg>',
  );
  const direct = createKernelTestHarness();
  direct.setRules([
    { selector: '.p', declarations: { 'font-size': '20px' } },
    { selector: '.t', declarations: { 'font-size': '9px' } },
  ]);
  const outDirect = serializeSvgNode(svg2, { resolveStyle: direct, width: 100, height: 30 });
  assert.match(outDirect.match(/<text[^>]*>/)[0], /font-size="9px"/);
  assert.doesNotMatch(outDirect, /font-size="12"/);

  // Inline style on the child also outranks the inherited value.
  const svg3 = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g class="p"><rect width="3" style="visibility: visible"/></g></svg>',
  );
  const outInline = serializeSvgNode(svg3, { resolveStyle: inherited, width: 24, height: 24 });
  assert.match(outInline, /style="visibility: visible"/);
  assert.doesNotMatch(outInline.match(/<rect[^>]*\/>/)[0], /visibility="hidden"/);
});

test('M720: inherited color does not outrank an authored color attribute', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 SVG keyword/URL 槽位与 cascade provenance（同 m566）' } , () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g class="p"><path d="M0 0" color="#00ff00" fill="currentColor"/></g></svg>',
  );
  const resolver = createKernelTestHarness();
  resolver.setRules([{ selector: '.p', declarations: { color: '#ff0000' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver, width: 24, height: 24 });
  assert.match(out, /fill="#00ff00"/);
  assert.doesNotMatch(out, /fill="rgb\(255, 0, 0\)"/);
});

test('M720: comment between url and ( cannot hide an external target in style', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><style>.a{fill:url/*c*/(https://ext.example/g)}</style><rect class="a" width="3"/></svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.doesNotMatch(out, /ext\.example/);
  assert.doesNotMatch(out, /<style>/);
});

test('M720: comment between url and ( cannot hide an external target in inline style', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><rect width="3" style="fill: url/*c*/(https://ext.example/g)"/><rect width="3" style="fill: red"/></svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.doesNotMatch(out, /ext\.example/);
  assert.match(out, /<rect width="3" style="fill: red"\/>/);
});
