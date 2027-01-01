import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createSvgResourceRegistry } from '../../src/air-svg/registry.mjs';
import { serializeSvgNode } from '../../src/air-svg/svg-serialize.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { parseSvg, makeDoc, fakeDecoder } from './helpers.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const previousProvider = getInlineCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const coreAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(coreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousProvider);
});

const PREFIX = 'data:image/svg+xml;charset=utf-8,';
const VIEWPORT = { width: 1000, height: 800 };

// The M937 fruit-ninja speaker: the muted slash is a `<path class="sound-off">`
// inside the `<svg>` in `#sound-btn.hud-icon`, hidden purely by the document
// stylesheet rule `.hud-icon .sound-off { opacity: 0 }` (styles.css:214) —
// and shown again by `.hud-icon.is-muted .sound-off { opacity: 1 }` when the
// button gains `is-muted`. AIR previously emitted the slash anyway because
// `opacity="0"` was the only carrier it respected for a stylesheet rule.
const SOUND_INNER = '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true">'
  + '<path d="M4 9.2v5.6h3.6L12.8 19V5L7.6 9.2H4Z" fill="currentColor"/>'
  + '<path class="sound-wave" d="M16 8.4a5.1 5.1 0 0 1 0 7.2M18.7 5.7a8.9 8.9 0 0 1 0 12.6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>'
  + '<path class="sound-off" d="m5.2 4.8 13.6 14.4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>'
  + '</svg>';

function soundSetup({ muted = false } = {}) {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = `<button class="hud-icon${muted ? ' is-muted' : ''}" id="sound-btn">${SOUND_INNER}</button>`;
  doc.body.appendChild(host);
  const svg = host.firstChild.firstChild;
  const resolver = createKernelTestHarness([
    { selector: ':root', declarations: { '--paper': '#f3ead8' } },
    { selector: '.hud-icon', declarations: { color: 'var(--paper)' } },
    // Exact fruit-ninja styles.css:214-215.
    { selector: '.hud-icon .sound-off', declarations: { opacity: '0' } },
    { selector: '.hud-icon.is-muted .sound-off', declarations: { opacity: '1' } },
  ]);
  resolver.resolveTree(doc.documentElement, { viewport: VIEWPORT });
  return { doc, svg, resolver };
}

test('M1007 stylesheet opacity 0 omits the .sound-off path while visible siblings stay', () => {
  const { svg, resolver } = soundSetup();
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.doesNotMatch(out, /sound-off/);
  assert.doesNotMatch(out, /m5\.2 4\.8 13\.6 14\.4/);
  assert.match(out, /M4 9\.2v5\.6h3\.6L12\.8 19V5L7\.6 9\.2H4Z/);
  assert.match(out, /class="sound-wave"/);
  // currentColor still baked through the resolved --paper.
  assert.match(out, /fill="rgb\(243, 234, 216\)"/);
});

test('M1007 .is-muted flip re-shows the slash (opacity 1 wins the cascade)', () => {
  const { svg, resolver } = soundSetup({ muted: true });
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /class="sound-off"/);
  assert.match(out, /m5\.2 4\.8 13\.6 14\.4/);
});

test('M1007 plain-object resolveStyle opacity 0 omits the path', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SOUND_INNER);
  const off = svg.childNodes[2];
  const out = serializeSvgNode(svg, {
    resolveStyle: (node) => (node === off ? { opacity: '0' } : null),
  });
  assert.doesNotMatch(out, /sound-off/);
  assert.match(out, /class="sound-wave"/);
});

test('M1007 Map resolveStyle opacity 0 omits the path', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SOUND_INNER);
  const off = svg.childNodes[2];
  const out = serializeSvgNode(svg, {
    resolveStyle: new Map([[off, { opacity: '0' }]]),
  });
  assert.doesNotMatch(out, /sound-off/);
  assert.match(out, /class="sound-wave"/);
});

test('M1007 fractional stylesheet opacity multiplies/emits instead of omitting', () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<button class="hud-icon"><svg viewBox="0 0 24 24">'
    + '<path class="fade" d="M2 2h2"/></svg></button>';
  doc.body.appendChild(host);
  const svg = host.firstChild.firstChild;
  const resolver = createKernelTestHarness([
    { selector: '.hud-icon .fade', declarations: { opacity: '0.25' } },
  ]);
  resolver.resolveTree(doc.documentElement, { viewport: VIEWPORT });
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /class="fade"/);
  assert.match(out, /opacity="0\.25"/);
  resolver.dispose();
});

test('M1007 display none on a <g> hides the whole subtree', () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<button class="hud-icon"><svg viewBox="0 0 24 24">'
    + '<g class="layer-hidden"><circle cx="5" cy="5" r="2"/><path d="M1 1h2"/></g>'
    + '<rect width="4" height="4"/></svg></button>';
  doc.body.appendChild(host);
  const svg = host.firstChild.firstChild;
  const resolver = createKernelTestHarness([
    { selector: '.layer-hidden', declarations: { display: 'none' } },
  ]);
  resolver.resolveTree(doc.documentElement, { viewport: VIEWPORT });
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  // Kernel v2 rows carry `display: none` as a presentation carrier, not a
  // subtree-omission provenance flag (parity.test.mjs "resolved display none
  // keeps attr"; finding 20270101-wk-sc-322-bn): the group is kept with an
  // explicit `display="none"` attribute, which hides the whole subtree in any
  // standalone viewer, and the visible sibling rect stays.
  assert.match(out, /<g class="layer-hidden"[^>]*display="none"/);
  assert.match(out, /<circle cx="5" cy="5" r="2"/);
  assert.match(out, /<rect width="4" height="4"/);
  resolver.dispose();
});

test('M1007 visibility hidden rides as attribute and a visible child still shows', () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<button class="hud-icon"><svg viewBox="0 0 24 24">'
    + '<g class="layer-vis"><rect width="4" height="4"/><path class="vis-child" d="M1 1h2"/></g>'
    + '</svg></button>';
  doc.body.appendChild(host);
  const svg = host.firstChild.firstChild;
  const resolver = createKernelTestHarness([
    { selector: '.layer-vis', declarations: { visibility: 'hidden' } },
    { selector: '.layer-vis .vis-child', declarations: { visibility: 'visible' } },
  ]);
  resolver.resolveTree(doc.documentElement, { viewport: VIEWPORT });
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /<g class="layer-vis"[^>]*visibility="hidden"/);
  assert.match(out, /<rect width="4" height="4"[^>]*visibility="hidden"\/>/);
  // StyleRecord v2 visibility word 87 only encodes hidden/collapse; a direct
  // `visible` equals the initial value, so the kernel row cannot carry the
  // override. The resolver-entry `effective` map (production bridge shape)
  // does carry it and the child keeps the visible carrier.
  const g = svg.childNodes[0];
  const cache = new Map([
    [g, { effective: new Map([['visibility', 'hidden']]) }],
    [g.childNodes[0], { effective: new Map([['visibility', 'hidden']]) }],
    [g.childNodes[1], { effective: new Map([['visibility', 'visible']]) }],
  ]);
  const bridged = serializeSvgNode(svg, {
    resolveStyle: { _cache: cache, resolveNode: (n) => cache.get(n) || null },
  });
  assert.match(bridged, /<path class="vis-child"[^>]*visibility="visible"\/>/);
  resolver.dispose();
});

test('M1007 :root CSS variable fill and stroke on a class path bake concretely', { todo: 'StyleRecord v2 has no SVG fill/stroke carrier (finding 20270101-wk-fma-41041): stylesheet fill/stroke declarations cannot reach standalone SVG markup on the kernel-only path' }, () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<button class="hud-icon"><svg viewBox="0 0 24 24">'
    + '<circle class="painted" cx="9" cy="9" r="3"/>'
    + '<path class="wave-line" d="M1 1h4"/></svg></button>';
  doc.body.appendChild(host);
  const svg = host.firstChild.firstChild;
  const resolver = createKernelTestHarness([
    { selector: ':root', declarations: { '--paper': '#f3ead8', '--ink': '#112233' } },
    { selector: '.painted', declarations: { fill: 'var(--paper)', stroke: '#445566' } },
    { selector: '.hud-icon .wave-line', declarations: { stroke: 'var(--ink)' } },
  ]);
  resolver.resolveTree(doc.documentElement, { viewport: VIEWPORT });
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /<circle class="painted"[^>]*fill="#f3ead8" stroke="#445566"/);
  assert.match(out, /<path class="wave-line"[^>]*stroke="#112233"/);
  assert.doesNotMatch(out, /var\(--/);
  resolver.dispose();
});

test('M1007 inline opacity 1 overrides a stylesheet opacity 0 rule', () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<button class="hud-icon"><svg viewBox="0 0 24 24">'
    + '<path class="sound-off" d="m5 5 14 14" style="opacity: 1"/></svg></button>';
  doc.body.appendChild(host);
  const svg = host.firstChild.firstChild;
  const resolver = createKernelTestHarness([
    { selector: '.hud-icon .sound-off', declarations: { opacity: '0' } },
  ]);
  resolver.resolveTree(doc.documentElement, { viewport: VIEWPORT });
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /class="sound-off"/);
  resolver.dispose();
});

test('M1007 inline opacity 0 omits even when the stylesheet says opacity 1', () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<button class="hud-icon"><svg viewBox="0 0 24 24">'
    + '<path class="sound-off" d="m5 5 14 14" style="opacity: 0"/></svg></button>';
  doc.body.appendChild(host);
  const svg = host.firstChild.firstChild;
  const resolver = createKernelTestHarness([
    { selector: '.hud-icon .sound-off', declarations: { opacity: '1' } },
  ]);
  resolver.resolveTree(doc.documentElement, { viewport: VIEWPORT });
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.doesNotMatch(out, /sound-off/);
  resolver.dispose();
});

test('M1007 presentation attribute opacity 0 still omits without a resolver', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path d="M1 1h2" opacity="0"/><rect width="3" height="3"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /M1 1h2/);
  assert.match(out, /<rect width="3" height="3"/);
});

test('M1007 inline display none omits without a resolver', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g style="display: none"><circle cx="1" cy="1" r="1"/></g><rect width="3" height="3"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /<circle/);
  assert.match(out, /<rect width="3" height="3"/);
});

test('M1007 registry ensure routes the stylesheet-hidden path out of the raster markup', async () => {
  const { doc, svg, resolver } = soundSetup();
  const { decodeImage, calls } = fakeDecoder();
  const registry = createSvgResourceRegistry({ doc, decodeImage, resolveStyle: resolver });
  doc.flushDirtyBatch({ notify: false });

  await registry.ensure(svg);
  assert.equal(calls.length, 1);
  const markup = decodeURIComponent(calls[0].slice(PREFIX.length));
  assert.doesNotMatch(markup, /sound-off/);
  assert.match(markup, /class="sound-wave"/);
});
