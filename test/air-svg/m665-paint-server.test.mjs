import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { resolvedStyleSignature } from '../../src/air-svg/svg-query.mjs';
import { serializeSvgNode } from '../../src/air-svg/svg-serialize.mjs';
import { createInlineCoreAdapter, getInlineCoreAdapterProvider, setInlineCoreAdapterProvider } from '../../src/air-vnode/inline-core-adapter.mjs';
import { parseSvg, makeDoc, svgCore } from './helpers.mjs';

// StyleRecord v2 has no stop-color / flood-color / lighting-color paint words:
// stylesheet rules for these SVG-only paint props are a documented kernel
// carrier gap (same as m566). Those assertions keep their CSS literal
// expectation and are marked as honest todos.

const previousInlineProvider = getInlineCoreAdapterProvider();
const inlineCoreAdapter = createInlineCoreAdapter({ exports: svgCore.exports, memory: svgCore.memory });

before(() => {
  setInlineCoreAdapterProvider(inlineCoreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

const PAINT_TODO = '内核 SVG 载体缺口：StyleRecord v2 无 stop/flood/lighting-color 槽位（同 m566）';
const VIEWPORT = { width: 1000, height: 800 };

test('M665: stylesheet stop-color reaches standalone gradient stops (resolver paint set)', { todo: PAINT_TODO }, () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><defs><linearGradient id="g"><stop class="st" offset="0"/></linearGradient></defs><rect width="2" fill="url(#g)"/></svg>',
  );
  const h = createKernelTestHarness([{ selector: '.st', declarations: { 'stop-color': '#00ff00' } }]);
  try {
    h.resolveTree(svg, { viewport: VIEWPORT });
    const out = serializeSvgNode(svg, { resolveStyle: h.kernel });
    assert.match(out, /<stop class="st" offset="0"[^>]*stop-color="#00ff00"\/>/);
  } finally {
    h.dispose();
  }
});

test('M665: stylesheet stop-color currentColor bakes to the stop effective color', { todo: PAINT_TODO }, () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" style="color:teal"><defs><linearGradient id="g"><stop class="st" offset="0"/></linearGradient></defs><rect width="2" fill="url(#g)"/></svg>',
  );
  const h = createKernelTestHarness([{ selector: '.st', declarations: { 'stop-color': 'currentColor' } }]);
  try {
    h.resolveTree(svg, { viewport: VIEWPORT });
    const out = serializeSvgNode(svg, { resolveStyle: h.kernel });
    assert.match(out, /<stop class="st" offset="0"[^>]*stop-color="rgb\(0, 128, 128\)"\/>/);
    assert.doesNotMatch(out, /stop-color="currentColor"/);
  } finally {
    h.dispose();
  }
});

test('M665: stylesheet flood-color reaches feFlood primitives', { todo: PAINT_TODO }, () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><defs><filter id="f"><feFlood class="fl"/></filter></defs><rect width="2" filter="url(#f)"/></svg>',
  );
  const h = createKernelTestHarness([{ selector: '.fl', declarations: { 'flood-color': '#123456' } }]);
  try {
    h.resolveTree(svg, { viewport: VIEWPORT });
    const out = serializeSvgNode(svg, { resolveStyle: h.kernel });
    assert.match(out, /<feFlood class="fl"[^>]*flood-color="#123456"\/>/);
  } finally {
    h.dispose();
  }
});

test('M665: stylesheet lighting-color reaches feDiffuseLighting primitives', { todo: PAINT_TODO }, () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><defs><filter id="f"><feDiffuseLighting class="li"><feDistantLight/></feDiffuseLighting></filter></defs><rect width="2" filter="url(#f)"/></svg>',
  );
  const h = createKernelTestHarness([{ selector: '.li', declarations: { 'lighting-color': '#abcdef' } }]);
  try {
    h.resolveTree(svg, { viewport: VIEWPORT });
    const out = serializeSvgNode(svg, { resolveStyle: h.kernel });
    assert.match(out, /<feDiffuseLighting class="li"[^>]*lighting-color="#abcdef">/);
  } finally {
    h.dispose();
  }
});

test('M665: plain-object resolveStyle stop-color is honored and unsafe values dropped', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><defs><linearGradient id="g"><stop offset="0"/></linearGradient></defs><rect width="2" fill="url(#g)"/></svg>',
  );
  const stop = svg.childNodes[0].childNodes[0].childNodes[0];
  const ok = serializeSvgNode(svg, { resolveStyle: new Map([[stop, { 'stop-color': '#ff0000' }]]) });
  assert.match(ok, /stop-color="#ff0000"/);
  const bad = serializeSvgNode(svg, {
    resolveStyle: new Map([[stop, { 'stop-color': 'url(https://evil.example/x)' }]]),
  });
  assert.doesNotMatch(bad, /evil\.example/);
  assert.doesNotMatch(bad, /stop-color=/);
});

test('M665: resolvedStyleSignature includes stop-color so registry invalidates on change', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><defs><linearGradient id="g"><stop offset="0"/></linearGradient></defs><rect width="2" fill="url(#g)"/></svg>',
  );
  const stop = svg.childNodes[0].childNodes[0].childNodes[0];
  const a = resolvedStyleSignature(stop, new Map([[stop, { 'stop-color': '#ff0000' }]]));
  const b = resolvedStyleSignature(stop, new Map([[stop, { 'stop-color': '#00ff00' }]]));
  assert.match(a, /stop-color=#ff0000/);
  assert.notEqual(a, b);
});

test('M665: authored stop-color without resolver stays untouched (backward compat)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><defs><linearGradient id="g"><stop offset="0" stop-color="#fff"/></linearGradient></defs><rect width="2" fill="url(#g)"/></svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.match(out, /<stop offset="0" stop-color="#fff"\/>/);
});
