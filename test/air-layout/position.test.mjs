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

function text(value, styleSpec = {}) {
  return { type: 'text', nodeType: 3, text: value, textContent: value, styleRecordV2: makeV2Style(styleSpec) };
}

const getStyleRecord = (node) => (node && node.styleRecordV2 ? node.styleRecordV2 : null);

function layout(root, options = {}) {
  const { viewport = { width: 800, height: 600 }, ...rest } = options;
  return layoutTree(root, { getStyleRecord, viewport, ...rest });
}

test('absolute positions against nearest relative ancestor padding box', () => {
  const abs = el({ position: 'absolute', left: 5, top: 8, width: 50, height: 30 });
  const parent = el({ position: 'relative', width: 300, height: 200, padding: 10, border: 2 }, [abs]);
  const root = el({ width: 800 }, [parent]);
  const res = layout(root);
  const p = res.nodes.get(parent);
  assert.deepEqual([p.w, p.h], [324, 224]);
  const a = res.nodes.get(abs);
  assert.deepEqual([a.x, a.y, a.w, a.h], [7, 10, 50, 30]);
});

test('absolute right + bottom anchor with explicit size', () => {
  const abs = el({ position: 'absolute', right: 10, bottom: 20, width: 40, height: 30 });
  const parent = el({ position: 'relative', width: 200, height: 100 }, [abs]);
  const root = el({ width: 800 }, [parent]);
  const res = layout(root);
  const a = res.nodes.get(abs);
  assert.deepEqual([a.x, a.y, a.w, a.h], [150, 50, 40, 30]);
});

test('absolute bottom-only anchor with auto height shifts subtree to final y', () => {
  const inner = el({ height: 30 });
  const abs = el({ position: 'absolute', right: 10, bottom: 20, width: 40 }, [inner]);
  const parent = el({ position: 'relative', width: 200, height: 100 }, [abs]);
  const root = el({ width: 800 }, [parent]);
  const res = layout(root);
  const a = res.nodes.get(abs);
  assert.deepEqual([a.x, a.y, a.w, a.h], [150, 50, 40, 30]);
  assert.equal(res.nodes.get(inner).y, 50);
});

test('absolute left+right and top+bottom stretch when width/height are auto', () => {
  const abs = el({ position: 'absolute', left: 10, right: 30, top: 5, bottom: 15 });
  const parent = el({ position: 'relative', width: 200, height: 100 }, [abs]);
  const root = el({ width: 800 }, [parent]);
  const res = layout(root);
  const a = res.nodes.get(abs);
  assert.deepEqual([a.x, a.y, a.w, a.h], [10, 5, 160, 80]);
});

test('absolute with no positioned ancestor uses viewport as containing block', () => {
  const abs = el({ position: 'absolute', left: 100, top: 50, width: 20, height: 20 });
  const wrapper = el({ width: 300, padding: 20, height: 100 }, [abs]);
  const root = el({ width: 800 }, [wrapper]);
  const res = layout(root, { viewport: { width: 800, height: 600 } });
  const a = res.nodes.get(abs);
  assert.deepEqual([a.x, a.y, a.w, a.h], [100, 50, 20, 20]);
});

test('fixed is positioned against viewport and escapes ancestor overflow clipping', () => {
  const fixed = el({ position: 'fixed', right: 10, bottom: 5, width: 40, height: 20 });
  const clip = el({ position: 'relative', left: 100, top: 50, overflow: 'hidden', width: 100, height: 100 }, [fixed]);
  const root = el({ position: 'relative', width: 300, height: 200 }, [clip]);
  const res = layout(root, { viewport: { width: 800, height: 600 } });
  const f = res.nodes.get(fixed);
  assert.deepEqual([f.x, f.y, f.w, f.h], [750, 575, 40, 20]);
  assert.equal(f.clipRect, null);
});

test('absolute children are excluded from parent auto height', () => {
  const abs = el({ position: 'absolute', left: 0, top: 0, width: 30, height: 100 });
  const block = el({ height: 30 });
  const root = el({ width: 200 }, [abs, block]);
  const res = layout(root);
  assert.equal(res.nodes.get(root).h, 30);
  assert.equal(res.nodes.get(abs).h, 100);
  assert.equal(res.nodes.has(abs), true);
});

test('absolute with explicit left/top/right over-constrained keeps width and left wins', () => {
  const abs = el({ position: 'absolute', left: 10, right: 10, top: 0, width: 50, height: 20 });
  const parent = el({ position: 'relative', width: 200, height: 100 }, [abs]);
  const root = el({ width: 200 }, [parent]);
  const res = layout(root);
  assert.deepEqual([res.nodes.get(abs).x, res.nodes.get(abs).w], [10, 50]);
});

test('absolute percentage insets resolve against containing block padding box', () => {
  const abs = el({ position: 'absolute', left: '50%', top: '25%', width: '10%', height: 10 });
  const parent = el({ position: 'relative', width: 200, height: 100 }, [abs]);
  const root = el({ width: 200 }, [parent]);
  const res = layout(root);
  const a = res.nodes.get(abs);
  assert.deepEqual([a.x, a.y, a.w], [100, 25, 20]);
});

test('absolute shrink-to-fit uses max-content preferred width capped by available space', () => {
  const inner = el({ width: 120, height: 10 });
  const abs = el({ position: 'absolute', left: 0, top: 0 }, [inner]);
  const parent = el({ position: 'relative', width: 200, height: 100 }, [abs]);
  const root = el({ width: 200 }, [parent]);
  const res = layout(root);
  assert.equal(res.nodes.get(abs).w, 120);
});

test('multiple absolute siblings keep document order in nodes map', () => {
  const a1 = el({ position: 'absolute', left: 1, top: 1, width: 10, height: 10 });
  const a2 = el({ position: 'absolute', left: 2, top: 2, width: 10, height: 10 });
  const parent = el({ position: 'relative', width: 100, height: 100 }, [a1, a2]);
  const root = el({ width: 100 }, [parent]);
  const res = layout(root);
  assert.equal(res.nodes.get(a1).x, 1);
  assert.equal(res.nodes.get(a2).x, 2);
});
