import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { StyleResolver } from '../../src/air-style/index.mjs';
import { resolvedStyleSignature } from '../../src/air-svg/index.mjs';
import { serializeSvgNode } from '../../src/air-svg/serialize.mjs';
import { createInlineCoreAdapter, getInlineCoreAdapterProvider, setInlineCoreAdapterProvider } from '../../src/air-vnode/inline-core-adapter.mjs';
import { parseSvg, makeDoc, svgCore } from './helpers.mjs';

const previousInlineProvider = getInlineCoreAdapterProvider();
const inlineCoreAdapter = createInlineCoreAdapter({ exports: svgCore.exports, memory: svgCore.memory });

before(() => {
  setInlineCoreAdapterProvider(inlineCoreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

test('M665: stylesheet stop-color reaches standalone gradient stops (resolver paint set)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><defs><linearGradient id="g"><stop class="st" offset="0"/></linearGradient></defs><rect width="2" fill="url(#g)"/></svg>',
  );
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.st', declarations: { 'stop-color': '#00ff00' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /<stop class="st" offset="0"[^>]*stop-color="#00ff00"\/>/);
});

test('M665: stylesheet stop-color currentColor bakes to the stop effective color', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" style="color:teal"><defs><linearGradient id="g"><stop class="st" offset="0"/></linearGradient></defs><rect width="2" fill="url(#g)"/></svg>',
  );
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.st', declarations: { 'stop-color': 'currentColor' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /<stop class="st" offset="0"[^>]*stop-color="rgb\(0, 128, 128\)"\/>/);
  assert.doesNotMatch(out, /stop-color="currentColor"/);
});

test('M665: stylesheet flood-color reaches feFlood primitives', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><defs><filter id="f"><feFlood class="fl"/></filter></defs><rect width="2" filter="url(#f)"/></svg>',
  );
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.fl', declarations: { 'flood-color': '#123456' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /<feFlood class="fl"[^>]*flood-color="#123456"\/>/);
});

test('M665: stylesheet lighting-color reaches feDiffuseLighting primitives', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><defs><filter id="f"><feDiffuseLighting class="li"><feDistantLight/></feDiffuseLighting></filter></defs><rect width="2" filter="url(#f)"/></svg>',
  );
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.li', declarations: { 'lighting-color': '#abcdef' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /<feDiffuseLighting class="li"[^>]*lighting-color="#abcdef">/);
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
