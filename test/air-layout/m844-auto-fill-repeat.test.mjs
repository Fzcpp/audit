import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutTree } from './helpers.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';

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

function gridLayout(root, styleEntries, options = {}) {
  const map = styleEntries instanceof Map ? styleEntries : new Map(styleEntries);
  return layout(root, { ...options, getGridStyle: (node) => (map.get(node) ?? null) });
}

function box(res, node) {
  const b = res.nodes.get(node);
  return [b.x, b.y, b.w, b.h];
}

test('M844: repeat(auto-fill, minmax(118px, 1fr)) regression — clash card-collection grid keeps sole-column fallback gone', () => {
  const kids = [0, 1, 2, 3].map(() => el({ height: 30 }));
  const root = el({ display: 'grid', width: 380 }, kids);
  const res = gridLayout(root, [[root, {
    gridTemplateColumns: 'repeat(auto-fill, minmax(118px, 1fr))',
    gap: '10px',
  }]]);
  // 118*3 + 2*10 = 374 <= 380, 118*4 + 3*10 = 502 > 380 => 3 columns, first row holds 3 items.
  assert.equal(res.nodes.get(kids[1]).y, 0);
  assert.equal(res.nodes.get(kids[2]).y, 0);
  assert.equal(res.nodes.get(kids[3]).y, 40);
  assert.ok(res.nodes.get(kids[1]).x > 0, 'second item must not collapse to sole column');
  assert.equal(res.nodes.get(root).h, 70);
});

test('M844: repeat(auto-fill, 100px) fixed-size tracks fill the container', () => {
  const kids = [0, 1, 2, 3].map(() => el({ height: 10 }));
  const root = el({ display: 'grid', width: 300 }, kids);
  const res = gridLayout(root, [[root, {
    gridTemplateColumns: 'repeat(auto-fill, 100px)',
    justifyContent: 'start',
  }]]);
  assert.deepEqual(box(res, kids[0]), [0, 0, 100, 10]);
  assert.deepEqual(box(res, kids[1]), [100, 0, 100, 10]);
  assert.deepEqual(box(res, kids[2]), [200, 0, 100, 10]);
  assert.deepEqual(box(res, kids[3]), [0, 10, 100, 10]);
});

test('M844: repeat(auto-fit, minmax(120px, 1fr)) behaves like auto-fill for track count', () => {
  const kids = [0, 1, 2].map(() => el({ height: 10 }));
  const root = el({ display: 'grid', width: 360 }, kids);
  const res = gridLayout(root, [[root, {
    gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))',
  }]]);
  // 120*3 = 360 fits exactly => 3 columns of 120.
  assert.deepEqual(box(res, kids[0]), [0, 0, 120, 10]);
  assert.deepEqual(box(res, kids[1]), [120, 0, 120, 10]);
  assert.deepEqual(box(res, kids[2]), [240, 0, 120, 10]);
});

test('M844: auto-repeat with a fixed sibling accounts for the sibling size and gap', () => {
  const kids = [0, 1, 2, 3, 4].map(() => el({ height: 10 }));
  const root = el({ display: 'grid', width: 400 }, kids);
  const res = gridLayout(root, [[root, {
    gridTemplateColumns: '50px repeat(auto-fill, 100px)',
    columnGap: '10px',
    justifyContent: 'start',
  }]]);
  // fixed 50 + N*100 + 10*N (gaps between N+1 tracks = N) <= 400 => N=3 (50+300+30=380).
  assert.deepEqual(box(res, kids[0]), [0, 0, 50, 10]);
  assert.deepEqual(box(res, kids[1]), [60, 0, 100, 10]);
  assert.deepEqual(box(res, kids[2]), [170, 0, 100, 10]);
  assert.deepEqual(box(res, kids[3]), [280, 0, 100, 10]);
  assert.deepEqual(box(res, kids[4]), [0, 10, 50, 10]);
});

test('M844: auto-repeat never drops below one repetition when nothing fits', () => {
  const kids = [0, 1].map(() => el({ height: 10 }));
  const root = el({ display: 'grid', width: 50 }, kids);
  const res = gridLayout(root, [[root, {
    gridTemplateColumns: 'repeat(auto-fill, minmax(98px, 1fr))',
  }]]);
  // One repetition kept: the fr track freezes at its 98px minimum base and overflows the 50px container.
  assert.deepEqual(box(res, kids[0]), [0, 0, 98, 10]);
  assert.deepEqual(box(res, kids[1]), [0, 10, 98, 10]);
});

test('M844: auto-repeat with a percentage minimum resolves against the container width', () => {
  const kids = [0, 1, 2, 3].map(() => el({ height: 10 }));
  const root = el({ display: 'grid', width: 400 }, kids);
  const res = gridLayout(root, [[root, {
    gridTemplateColumns: 'repeat(auto-fill, minmax(25%, 1fr))',
    justifyContent: 'start',
  }]]);
  // 25% of 400 = 100 => 4 tracks of 100 (fr expands to fill).
  assert.deepEqual(box(res, kids[0]), [0, 0, 100, 10]);
  assert.deepEqual(box(res, kids[1]), [100, 0, 100, 10]);
  assert.deepEqual(box(res, kids[2]), [200, 0, 100, 10]);
  assert.deepEqual(box(res, kids[3]), [300, 0, 100, 10]);
});

test('M844: auto-repeat without a definite minimum falls back to one repetition', () => {
  const kids = [0, 1].map(() => el({ width: 40, height: 10 }));
  const root = el({ display: 'grid', width: 300 }, kids);
  const res = gridLayout(root, [[root, {
    gridTemplateColumns: 'repeat(auto-fill, auto)',
    justifyContent: 'start',
  }]]);
  // auto minimum is indefinite => single repetition; the lone auto track sizes to content (40px).
  assert.deepEqual(box(res, kids[0]), [0, 0, 40, 10]);
  assert.deepEqual(box(res, kids[1]), [0, 10, 40, 10]);
});

test('M844: auto-repeat count is capped at the axis track cap', () => {
  const a = el({ height: 10 });
  const root = el({ display: 'grid', width: 100000 }, [a]);
  const res = gridLayout(root, [[root, {
    gridTemplateColumns: 'repeat(auto-fill, 1px)',
    justifyContent: 'start',
  }]]);
  const b = res.nodes.get(a);
  assert.ok([b.x, b.y, b.w, b.h].every(Number.isFinite));
  assert.equal(b.w, 1);
});
