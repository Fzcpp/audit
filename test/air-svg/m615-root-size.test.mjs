import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { makeDoc, parseSvg, svgCore } from './helpers.mjs';
import { serializeSvgNode } from '../../src/air-svg/svg-serialize.mjs';
import { createInlineCoreAdapter, getInlineCoreAdapterProvider, setInlineCoreAdapterProvider } from '../../src/air-vnode/inline-core-adapter.mjs';

const previousInlineProvider = getInlineCoreAdapterProvider();
const inlineCoreAdapter = createInlineCoreAdapter({ exports: svgCore.exports, memory: svgCore.memory });

before(() => {
  setInlineCoreAdapterProvider(inlineCoreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

test('M615 F1: root inline width/height dropped when explicit options bake the size', () => {
  const doc = makeDoc();
  const px = parseSvg(doc, '<svg viewBox="0 0 24 24" style="width: 10px; height: 20px"><rect width="4" height="4"/></svg>');
  const pxOut = serializeSvgNode(px, { width: 24, height: 24 });
  assert.match(pxOut, /width="24" height="24"/);
  assert.doesNotMatch(pxOut, /width: 10px/);
  assert.doesNotMatch(pxOut, /height: 20px/);

  const pct = parseSvg(doc, '<svg viewBox="0 0 24 24" style="width: 100%; height: 100%"><rect width="4" height="4"/></svg>');
  const pctOut = serializeSvgNode(pct, { width: 100, height: 100 });
  assert.match(pctOut, /width="100" height="100"/);
  assert.doesNotMatch(pctOut, /width:\s*100%/);

  const imp = parseSvg(doc, '<svg viewBox="0 0 24 24" style="width: 10px !important; height: 10px; opacity: .5"><rect width="4" height="4"/></svg>');
  const impOut = serializeSvgNode(imp, { width: 48, height: 48 });
  assert.doesNotMatch(impOut, /width:/);
  assert.match(impOut, /opacity: \.5/);
});

test('M615 F1: root inline width/height dropped when authored attributes carry the size', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg width="30" height="30" viewBox="0 0 24 24" style="width: 10px; height: 10px"><rect width="4" height="4"/></svg>');
  const out = serializeSvgNode(svg);
  assert.match(out, /width="30" height="30"/);
  assert.doesNotMatch(out, /width: 10px/);
  assert.doesNotMatch(out, /height: 10px/);
});

test('M615 F1: root inline size kept when no option or attribute determines it', () => {
  const doc = makeDoc();
  const vb = parseSvg(doc, '<svg viewBox="0 0 24 24" style="width: 10px; height: 10px"><rect width="4" height="4"/></svg>');
  const vbOut = serializeSvgNode(vb);
  assert.match(vbOut, /width: 10px/);
  assert.match(vbOut, /height: 10px/);

  const noVb = parseSvg(doc, '<svg style="width: 100%; height: 50%"><rect width="4" height="4"/></svg>');
  const noVbOut = serializeSvgNode(noVb);
  assert.match(noVbOut, /width: 100%/);
  assert.match(noVbOut, /height: 50%/);
});

test('M615 F1: one-sided option drops only that dimension inline size', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24" style="width: 10px; height: 10px"><rect width="4" height="4"/></svg>');
  const out = serializeSvgNode(svg, { width: 48 });
  assert.match(out, /width="48"/);
  assert.doesNotMatch(out, /width: 10px/);
  assert.match(out, /height: 10px/);
});

test('M615 F1: nested svg and non-size root declarations are untouched', () => {
  const doc = makeDoc();
  const nested = parseSvg(doc, '<svg viewBox="0 0 24 24"><svg style="width: 50%; height: 50%" viewBox="0 0 5 5"><rect width="5" height="5"/></svg></svg>');
  const nestedOut = serializeSvgNode(nested, { width: 24, height: 24 });
  // M910 rev-m910-xe3n P1-corrected pin: a style-sized nested svg with
  // a viewBox now bakes its viewport transform (50% of 24 = 12px;
  // viewBox 5x5 -> scale 2.4) and the emitted nested element carries
  // the resolved px size with the viewBox/style size dropped, so a
  // standalone viewer applies the transform exactly once. The old
  // "verbatim pass-through" expectation double-applied
  // preserveAspectRatio in top-level viewers.
  assert.match(nestedOut, /<svg width="12" height="12"><g transform="matrix\(2\.4 0 0 2\.4 0 0\)">/);
  assert.doesNotMatch(nestedOut, /viewBox="0 0 5 5"/);
  assert.doesNotMatch(nestedOut, /width: 50%/);

  const rect = parseSvg(doc, '<svg viewBox="0 0 24 24" style="opacity: .9"><rect style="width: 10px" height="4"/></svg>');
  const rectOut = serializeSvgNode(rect, { width: 24, height: 24 });
  assert.match(rectOut, /opacity: \.9/);
  assert.match(rectOut, /<rect height="4" style="width: 10px"\/>/);
});
