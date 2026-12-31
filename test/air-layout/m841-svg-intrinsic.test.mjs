import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutTree, assertClose } from './helpers.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';

// M841: inline <svg viewBox=...> without width/height attributes gets an
// intrinsic size / aspect ratio from the viewBox (or the authored
// width/height attributes), so `width: <definite>; height: auto` yields a
// non-zero height instead of collapsing to 0 (M839 BH.logo() diagnosis:
// viewBox='-0.5 -0.5 34.2 18.7' with CSS `.logo svg { width: min(19rem,100%);
// height: auto }` — the 19rem definite width stands in here).

function lenSpec(spec) {
  if (spec === null || spec === undefined) return spec;
  if (typeof spec === 'number') return { value: spec, unit: 'px' };
  if (typeof spec === 'string') {
    const s = spec.trim().toLowerCase();
    if (s === 'auto' || s === 'none') return s;
    if (s.endsWith('%')) return { value: Number(s.slice(0, -1)), unit: 'percent' };
    if (s.endsWith('px')) return { value: Number(s.slice(0, -2)), unit: 'px' };
    if (s.endsWith('rem')) return { value: Number(s.slice(0, -3)), unit: 'rem' };
    if (s.endsWith('em')) return { value: Number(s.slice(0, -2)), unit: 'em' };
    if (s.endsWith('vw')) return { value: Number(s.slice(0, -2)), unit: 'vw' };
    if (s.endsWith('vh')) return { value: Number(s.slice(0, -2)), unit: 'vh' };
    return { value: Number(s), unit: 'px' };
  }
  if (typeof spec === 'object') {
    const unit = spec.unit !== undefined ? spec.unit : (spec.u !== undefined ? spec.u : 'px');
    const value = spec.value !== undefined ? spec.value : spec.v;
    return { value: Number(value), unit };
  }
  return spec;
}

function makeV2Style(spec = {}) {
  const fields = {};
  for (const prop of ['width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'left', 'top', 'right', 'bottom']) {
    if (spec[prop] !== undefined) fields[prop] = lenSpec(spec[prop]);
  }
  for (const prop of ['marginTop', 'marginRight', 'marginBottom', 'marginLeft', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft']) {
    if (spec[prop] !== undefined) fields[prop] = lenSpec(spec[prop]);
  }
  for (const prop of ['borderTop', 'borderRight', 'borderBottom', 'borderLeft']) {
    if (spec[prop] !== undefined) fields[`${prop}Width`] = lenSpec(spec[prop]);
  }
  if (spec.border !== undefined) for (const side of ['Top', 'Right', 'Bottom', 'Left']) fields[`border${side}Width`] = lenSpec(spec.border);
  if (spec.padding !== undefined) for (const side of ['Top', 'Right', 'Bottom', 'Left']) fields[`padding${side}`] = lenSpec(spec.padding);
  if (spec.margin !== undefined) for (const side of ['Top', 'Right', 'Bottom', 'Left']) fields[`margin${side}`] = lenSpec(spec.margin);
  if (spec.gapX !== undefined) fields.columnGap = lenSpec(spec.gapX);
  if (spec.gapY !== undefined) fields.rowGap = lenSpec(spec.gapY);
  if (spec.gap !== undefined) fields.gap = lenSpec(spec.gap);
  if (spec.flexGrow !== undefined) fields.flexGrow = spec.flexGrow;
  if (spec.flexShrink !== undefined) fields.flexShrink = spec.flexShrink;
  if (spec.fontSize !== undefined) fields.fontSize = spec.fontSize;
  if (spec.lineHeight !== undefined) fields.lineHeight = spec.lineHeight;
  if (spec.opacity !== undefined) fields.opacity = spec.opacity;
  if (spec.aspectRatio !== undefined) fields.aspectRatio = spec.aspectRatio;
  if (spec.order !== undefined) fields.order = spec.order;
  for (const prop of ['display', 'position', 'boxSizing', 'overflowX', 'overflowY', 'flexDirection', 'flexWrap', 'alignItems', 'justifyContent', 'alignSelf', 'alignContent', 'justifyItems', 'whiteSpace', 'textAlign', 'verticalAlign']) {
    if (spec[prop] !== undefined) fields[prop] = spec[prop];
  }
  if (spec.overflow !== undefined) {
    fields.overflowX = spec.overflow;
    fields.overflowY = spec.overflow;
  }
  return encodeStyleRecordV2(fields);
}

function el(styleSpec, children = [], extra = {}) {
  const node = Object.assign({ tag: 'DIV', nodeType: 1, children, childNodes: children, styleRecordV2: makeV2Style(styleSpec || {}) }, extra);
  for (const child of children) if (child && typeof child === 'object') child.parentNode = node;
  return node;
}

const getStyleRecord = (node) => (node && node.styleRecordV2 ? node.styleRecordV2 : null);

function layout(root, options = {}) {
  const { viewport = { width: 800, height: 600 }, ...rest } = options;
  return layoutTree(root, { getStyleRecord, viewport, ...rest });
}

function svgEl(styleSpec, attrs = {}, children = []) {
  return el(styleSpec, children, {
    tag: 'svg',
    nodeType: 1,
    _tagLower: 'svg',
    _attrs: new Map(Object.entries(attrs)),
    getAttribute(name) {
      const v = this._attrs.get(name);
      return v === undefined ? null : v;
    },
  });
}

test('M841 viewBox-only block svg: both axes auto takes the natural (viewBox) size, not block-fill', () => {
  const svg = svgEl({}, { viewBox: '0 0 24 24' });
  const root = el({ width: 800 }, [svg]);
  const res = layout(root);
  const box = res.nodes.get(svg);
  assert.equal(box.w, 24);
  assert.equal(box.h, 24);
});

test('M841 authored width/height attributes win over the viewBox as intrinsic size', () => {
  const svg = svgEl({}, { width: '48', height: '48', viewBox: '0 0 100 100' });
  const root = el({ width: 800 }, [svg]);
  const res = layout(root);
  const box = res.nodes.get(svg);
  assert.equal(box.w, 48);
  assert.equal(box.h, 48);
});

test('M841 one authored axis rescales the other through the viewBox aspect', () => {
  const wide = svgEl({}, { width: '32', viewBox: '0 0 100 50' });
  const root1 = el({ width: 800 }, [wide]);
  const b1 = layout(root1).nodes.get(wide);
  assert.equal(b1.w, 32);
  assert.equal(b1.h, 16);

  const tall = svgEl({}, { height: '25', viewBox: '0 0 100 50' });
  const root2 = el({ width: 800 }, [tall]);
  const b2 = layout(root2).nodes.get(tall);
  assert.equal(b2.w, 50);
  assert.equal(b2.h, 25);
});

test('M841 no viewBox: authored pair is the intrinsic size; a lone axis keeps content sizing', () => {
  const pair = svgEl({}, { width: '32', height: '16' });
  const root1 = el({ width: 800 }, [pair]);
  const b1 = layout(root1).nodes.get(pair);
  assert.equal(b1.w, 32);
  assert.equal(b1.h, 16);

  // Lone width without a viewBox: no size pair, no ratio; block fill stands.
  const lone = svgEl({}, { width: '32' });
  const root2 = el({ width: 800 }, [lone]);
  const b2 = layout(root2).nodes.get(lone);
  assert.equal(b2.w, 800);
  assert.equal(b2.h, 0);
});

test('M841 height definite + width auto derives width from the viewBox aspect', () => {
  const svg = svgEl({ height: 50 }, { viewBox: '0 0 100 50' });
  const root = el({ width: 800 }, [svg]);
  const box = layout(root).nodes.get(svg);
  assert.equal(box.w, 100);
  assert.equal(box.h, 50);
});

test('M841 percentage width attribute is ignored as intrinsic size', () => {
  const svg = svgEl({}, { width: '60%', viewBox: '0 0 24 24' });
  const root = el({ width: 800 }, [svg]);
  const box = layout(root).nodes.get(svg);
  assert.equal(box.w, 24);
  assert.equal(box.h, 24);
});

test('M841 invalid / zero-area viewBox yields no intrinsic size (block fill, zero height)', () => {
  const svg = svgEl({}, { viewBox: '0 0 0 10' });
  const root = el({ width: 800 }, [svg]);
  const box = layout(root).nodes.get(svg);
  assert.equal(box.w, 800);
  assert.equal(box.h, 0);
});

test('M841 inline svg: natural size in the line box; declared width scales height through the ratio', () => {
  const plain = svgEl({ display: 'inline' }, { viewBox: '0 0 24 24' });
  const root1 = el({ width: 400 }, [plain]);
  const b1 = layout(root1).nodes.get(plain);
  assert.equal(b1.w, 24);
  assert.equal(b1.h, 24);

  const scaled = svgEl({ display: 'inline', width: 200 }, { viewBox: '0 0 100 50' });
  const root2 = el({ width: 400 }, [scaled]);
  const b2 = layout(root2).nodes.get(scaled);
  assert.equal(b2.w, 200);
  assert.equal(b2.h, 100);
});

test('M841 inline-block svg: definite height derives width from the viewBox aspect', () => {
  const svg = svgEl({ display: 'inline-block', height: 25 }, { viewBox: '0 0 100 50' });
  const root = el({ width: 400 }, [svg]);
  const box = layout(root).nodes.get(svg);
  assert.equal(box.w, 50);
  assert.equal(box.h, 25);
});

test('M841 svg with in-flow children keeps ratio-derived height (no natural-size branch)', () => {
  const kid = el({ height: 10 });
  const svg = svgEl({ width: 200 }, { viewBox: '0 0 100 50' }, [kid]);
  const root = el({ width: 800 }, [svg]);
  const box = layout(root).nodes.get(svg);
  assert.equal(box.w, 200);
  assert.equal(box.h, 100);
});
