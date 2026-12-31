import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutTree } from './helpers.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';

const LENGTH_PROPS = ['width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'left', 'top', 'right', 'bottom'];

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
  for (const prop of LENGTH_PROPS) if (spec[prop] !== undefined) fields[prop] = lenSpec(spec[prop]);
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

test('clipRect is null everywhere when no ancestor clips overflow', () => {
  const leaf = el({ width: 10, height: 10 });
  const root = el({ width: 100 }, [leaf]);
  const res = layout(root);
  assert.equal(res.nodes.get(root).clipRect, null);
  assert.equal(res.nodes.get(leaf).clipRect, null);
  assert.equal('scrollWidth' in res.nodes.get(root), false);
  assert.equal('scrollWidth' in res.nodes.get(leaf), false);
});

test('overflow:hidden clips descendants at padding box; element itself is not clipped by own overflow', () => {
  const grand = el({ height: 300 });
  const clip = el({ overflow: 'hidden', boxSizing: 'border-box', width: 150, height: 80, padding: 10, border: 5 }, [grand]);
  const root = el({ width: 300 }, [clip]);
  const res = layout(root);
  const c = res.nodes.get(clip);
  assert.equal(c.clipRect, null);
  assert.deepEqual(c.paddingBox ? c.paddingBox : [c.x + 5, c.y + 5, c.w - 10, c.h - 10], [5, 5, 140, 70]);
  assert.deepEqual(res.nodes.get(grand).clipRect, [5, 5, 140, 70]);
});

test('nested overflow:hidden clipRects intersect ancestor clip rect', () => {
  const leaf = el({ width: 20, height: 20 });
  const inner = el({ overflow: 'hidden', boxSizing: 'border-box', width: 80, height: 100, marginTop: 60 }, [leaf]);
  const outer = el({ overflow: 'hidden', boxSizing: 'border-box', width: 100, height: 100, padding: 10, border: 2 }, [inner]);
  const root = el({ width: 300 }, [outer]);
  const res = layout(root);
  assert.equal(res.nodes.get(outer).clipRect, null);
  assert.deepEqual(res.nodes.get(inner).clipRect, [2, 2, 96, 96]);
  // inner 位于 outer content(12,12) + marginTop 60 → (12,72)，padding box 80x100，与 outer 裁剪框 [2,2,96,96] 交集
  assert.deepEqual(res.nodes.get(leaf).clipRect, [12, 72, 80, 26]);
});

test('overflow:hidden scrollWidth falls back to padding-box width when content fits', () => {
  const box = el({ overflow: 'hidden', boxSizing: 'border-box', width: 100, height: 50, padding: 10, border: 5 }, [el({ width: 30, height: 20 })]);
  const root = el({ width: 400 }, [box]);
  const res = layout(root);
  assert.equal(res.nodes.get(box).scrollWidth, 90);
});

test('absolute child is clipped by its clipping containing block', () => {
  const abs = el({ position: 'absolute', left: 0, top: 0, width: 150, height: 20 });
  const parent = el({ position: 'relative', overflow: 'hidden', boxSizing: 'border-box', width: 100, height: 100 }, [abs]);
  const root = el({ width: 300 }, [parent]);
  const res = layout(root);
  assert.deepEqual(res.nodes.get(abs).clipRect, [0, 0, 100, 100]);
});

test('fixed child of overflow:hidden ancestor has clipRect null', () => {
  const fixed = el({ position: 'fixed', left: 0, top: 0, width: 20, height: 20 });
  const clip = el({ position: 'relative', overflow: 'hidden', width: 50, height: 50 }, [fixed]);
  const root = el({ width: 100 }, [clip]);
  const res = layout(root);
  assert.equal(res.nodes.get(fixed).clipRect, null);
});

test('clipRect propagates to nested flow descendants through multiple clip containers', () => {
  const deep = el({ width: 10, height: 10 });
  const mid = el({ width: 200, height: 200 }, [deep]);
  const clipA = el({ overflow: 'hidden', boxSizing: 'border-box', width: 100, height: 100, padding: 5, border: 4 }, [mid]);
  const clipB = el({ overflow: 'auto', boxSizing: 'border-box', width: 60, height: 80, marginLeft: 20, marginTop: 10 }, [clipA]);
  const root = el({ width: 300 }, [clipB]);
  const res = layout(root);
  // clipB padding box（border 0）在 (20,10) 60x80；clipA padding box 为 (24,14) 92x92，交集 = [24,14,56,76]
  assert.deepEqual(res.nodes.get(clipA).clipRect, [20, 10, 60, 80]);
  assert.deepEqual(res.nodes.get(mid).clipRect, [24, 14, 56, 76]);
  assert.deepEqual(res.nodes.get(deep).clipRect, [24, 14, 56, 76]);
});
