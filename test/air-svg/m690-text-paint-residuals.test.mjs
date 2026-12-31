import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { resolvedStyleSignature, createSvgResourceRegistry } from '../../src/air-svg/index.mjs';
import { serializeSvgNode } from '../../src/air-svg/serialize.mjs';
import { createInlineCoreAdapter, getInlineCoreAdapterProvider, setInlineCoreAdapterProvider } from '../../src/air-vnode/inline-core-adapter.mjs';
import { parseSvg, makeDoc, fakeDecoder, svgCore } from './helpers.mjs';

const previousInlineProvider = getInlineCoreAdapterProvider();
const inlineCoreAdapter = createInlineCoreAdapter({ exports: svgCore.exports, memory: svgCore.memory });

before(() => {
  setInlineCoreAdapterProvider(inlineCoreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

test('M690: resolved font/text properties bake onto <text> from a Map (kebab keys)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 30"><text x="5" y="20" font-size="20">Hello</text></svg>',
  );
  const text = svg.childNodes[0];
  const out = serializeSvgNode(svg, {
    resolveStyle: new Map([[text, {
      'font-size': '28px',
      'font-family': 'serif',
      'font-weight': '700',
      'font-style': 'italic',
      'letter-spacing': '2px',
      'word-spacing': '3px',
      'text-anchor': 'middle',
      fill: '#0000ff',
    }]]),
  });
  assert.match(out, /font-size="28px"/);
  assert.match(out, /font-family="serif"/);
  assert.match(out, /font-weight="700"/);
  assert.match(out, /font-style="italic"/);
  assert.match(out, /letter-spacing="2px"/);
  assert.match(out, /word-spacing="3px"/);
  assert.match(out, /text-anchor="middle"/);
  assert.doesNotMatch(out, /font-size="20"/);
});

test('M690: camelCase font keys and stop/flood opacity bake as numbers', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 30"><text x="5" y="20">Hello</text></svg>',
  );
  const text = svg.childNodes[0];
  const out = serializeSvgNode(svg, {
    resolveStyle: (n) => (n === text
      ? { fontSize: '9px', textAnchor: 'end', stopOpacity: '50%', floodOpacity: 0.25 }
      : null),
  });
  assert.match(out, /<text[^>]*font-size="9px"/);
  assert.match(out, /stop-opacity="0\.5"/);
  assert.match(out, /flood-opacity="0\.25"/);
  assert.match(out, /text-anchor="end"/);
});

test('M690: kernel text rules bake font-size/letter-spacing/fonts', { todo: '内核 SVG 载体缺口：serialize normalizeResolved 仅从 v2 行取 color/opacity，SVG font 属性未接入（同 m566）' }, () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><text x="1" y="9">T</text></svg>',
  );
  const h = createKernelTestHarness([{
    selector: 'text',
    declarations: {
      'font-size': '30px',
      'letter-spacing': '2px',
      'font-family': 'serif',
      fill: '#00ff00',
    },
  }]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const out = serializeSvgNode(svg, { resolveStyle: h.kernel });
    assert.match(out, /<text x="1" y="9"[^>]*font-size="30px"/);
    assert.match(out, /letter-spacing="2px"/);
    assert.match(out, /font-family="serif"/);
  } finally {
    h.dispose();
  }
});

test('M690: resolved stop-opacity replaces inline style; flood-opacity/flood-color bake', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><defs>'
      + '<linearGradient id="g"><stop offset="0" style="stop-opacity: 0.9"/></linearGradient>'
      + '<filter id="f"><feFlood flood-color="#000000"/></filter>'
      + '</defs></svg>',
  );
  const stop = svg.childNodes[0].childNodes[0].childNodes[0];
  const flood = svg.childNodes[0].childNodes[1].childNodes[0];
  const out = serializeSvgNode(svg, {
    resolveStyle: new Map([
      [stop, { 'stop-opacity': '25%' }],
      [flood, { 'flood-opacity': '0.4', 'flood-color': '#112233' }],
    ]),
  });
  assert.match(out, /<stop offset="0" stop-opacity="0\.25"\/>/);
  assert.doesNotMatch(out, /stop-opacity: 0\.9/);
  assert.match(out, /<feFlood flood-color="#112233" flood-opacity="0\.4"\/>/);
});

test('M690: unsafe or unparsable resolved font/opacity values fail closed', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 30"><text x="5" y="20" font-size="20">Hello</text></svg>',
  );
  const text = svg.childNodes[0];
  const out = serializeSvgNode(svg, {
    resolveStyle: new Map([[text, {
      'font-size': 'url(https://evil.example/x)',
      'stop-opacity': 'banana',
    }]]),
  });
  assert.doesNotMatch(out, /evil\.example|url\(|banana/);
  assert.match(out, /font-size="20"/);
});

test('M690: resolvedStyleSignature covers the new props (registry invalidation teeth)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><text x="1" y="9">T</text></svg>');
  const text = svg.childNodes[0];
  const a = resolvedStyleSignature(text, new Map([[text, { 'font-size': '12px' }]]));
  const b = resolvedStyleSignature(text, new Map([[text, { 'font-size': '14px' }]]));
  const c = resolvedStyleSignature(text, new Map([[text, { 'stop-opacity': '0.5' }]]));
  assert.match(a, /font-size=12px/);
  assert.notEqual(a, b);
  assert.match(c, /stop-opacity=0\.5/);
});

test('M690: registry refresh detects a resolved font-size change via the signature', async () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 100 30"><text x="5" y="20">Hi</text></svg>';
  doc.body.appendChild(host);
  const svg = host.firstChild;
  const text = svg.childNodes[0];
  let fontSize = '12px';
  const fake = fakeDecoder();
  const registry = createSvgResourceRegistry({
    doc,
    decodeImage: fake.decodeImage,
    resolveStyle: (n) => (n === text ? { 'font-size': fontSize } : null),
  });
  assert.equal(registry.refresh().unchanged, 1);
  fontSize = '20px';
  const summary = registry.refresh();
  assert.equal(summary.changed, 1);
  assert.equal(registry.refresh().unchanged, 1);
  registry.dispose();
});

test('M690: percent lengths and use/href pass through; external use is dropped', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 200 100"><defs><rect id="i" width="4" height="4"/></defs>'
      + '<use href="#i" x="50%" y="10" width="75%" height="2em"/>'
      + '<use href="sprite.svg#ext"/>'
      + '<rect x="10%" y="20%" width="50%" height="25%"/>'
      + '<circle cx="50%" cy="50%" r="10%"/></svg>',
  );
  const out = serializeSvgNode(svg, { width: 200, height: 100 });
  assert.match(out, /<use href="#i" x="50%" y="10" width="75%" height="2em"\/>/);
  assert.match(out, /<use\/>/);
  assert.doesNotMatch(out, /sprite\.svg/);
  assert.match(out, /x="10%" y="20%" width="50%" height="25%"/);
  assert.match(out, /cx="50%" cy="50%" r="10%"/);
});

test('M690: gradient/pattern percent geometry, href chains and transforms survive', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 100"><defs>'
      + '<linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%" spreadMethod="repeat" gradientTransform="rotate(45)">'
      + '<stop offset="0%"/><stop offset="100%"/></linearGradient>'
      + '<linearGradient id="h" href="#g" x1="10%"/>'
      + '<radialGradient id="r" cx="50%" cy="50%" r="50%" fx="25%" fy="25%"/>'
      + '<pattern id="p" width="10%" height="10%" patternTransform="translate(5 5)"><rect width="5" height="5"/></pattern>'
      + '</defs><rect width="100" height="100" fill="url(#g)"/></svg>',
  );
  const out = serializeSvgNode(svg, { width: 100, height: 100 });
  assert.match(out, /x1="0%" y1="0%" x2="100%" y2="100%" spreadMethod="repeat" gradientTransform="rotate\(45\)"/);
  assert.match(out, /<linearGradient id="h" href="#g" x1="10%"\/>/);
  assert.match(out, /cx="50%" cy="50%" r="50%" fx="25%" fy="25%"/);
  assert.match(out, /<pattern id="p" width="10%" height="10%" patternTransform="translate\(5 5\)">/);
});

test('M690: non-local paint without fallback and marker paint still fail closed', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><defs><marker id="m">'
      + '<path d="M0 0" fill="url(https://ext.example/a.svg) red"/></marker></defs>'
      + '<path d="M0 0" marker-start="url(https://ext.example/m.svg) red" '
      + 'fill="url(https://ext.example/bare.svg)" style="stroke: url(https://ext.example/s.svg) #00ff00"/></svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.doesNotMatch(out, /ext\.example|marker-start|url\(/);
  assert.match(out, /<path d="M0 0" fill="red"\/>/);
  assert.match(out, /style="stroke: #00ff00"/);
});
