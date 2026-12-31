import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { layoutTree } from './helpers.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';

function len(spec) {
  if (typeof spec === 'number') return spec;
  const s = String(spec).trim().toLowerCase();
  if (s === 'auto') return 'auto';
  if (s === 'none') return 'none';
  if (s.endsWith('%')) return { value: Number(s.slice(0, -1)), unit: 'percent' };
  if (s.endsWith('px')) return { value: Number(s.slice(0, -2)), unit: 'px' };
  return { value: Number(s), unit: 'px' };
}

const LENGTH_PROPS = [
  'left', 'top', 'right', 'bottom', 'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight',
  'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
];
const ENUM_PROPS = ['display', 'position', 'boxSizing', 'overflowX', 'overflowY', 'flexDirection', 'flexWrap', 'alignItems', 'justifyContent', 'whiteSpace'];
const SCALAR_PROPS = ['flexGrow', 'flexShrink', 'fontSize', 'opacity'];

function makeStyle(spec = {}) {
  const fields = {};
  for (const prop of LENGTH_PROPS) if (spec[prop] !== undefined) fields[prop] = len(spec[prop]);
  for (const prop of ENUM_PROPS) if (spec[prop] !== undefined) fields[prop] = spec[prop];
  for (const prop of SCALAR_PROPS) if (spec[prop] !== undefined) fields[prop] = spec[prop];
  if (spec.gapX !== undefined) fields.columnGap = len(spec.gapX);
  if (spec.gapY !== undefined) fields.rowGap = len(spec.gapY);
  if (spec.overflow !== undefined) { fields.overflowX = spec.overflow; fields.overflowY = spec.overflow; }
  if (spec.padding !== undefined) for (const s of ['Top', 'Right', 'Bottom', 'Left']) fields[`padding${s}`] = len(spec.padding);
  if (spec.border !== undefined) for (const s of ['Top', 'Right', 'Bottom', 'Left']) fields[`border${s}Width`] = len(spec.border);
  if (spec.margin !== undefined) for (const s of ['Top', 'Right', 'Bottom', 'Left']) fields[`margin${s}`] = len(spec.margin);
  return encodeStyleRecordV2(fields);
}

function el(styleSpec, children = [], extra = {}) {
  const record = styleSpec && styleSpec.__record ? styleSpec.__record : makeStyle(styleSpec || {});
  return Object.assign({ tag: 'DIV', nodeType: 1, children, childNodes: children, record }, extra);
}

const getStyleRecord = (node) => (node && node.record ? node.record : null);

function layout(root, options = {}) {
  const { viewport = { width: 800, height: 600 }, ...rest } = options;
  return layoutTree(root, { getStyleRecord, viewport, ...rest });
}

function rect(res, node) {
  const b = res.nodes.get(node);
  return b ? [b.x, b.y, b.w, b.h] : null;
}

// ---------------------------------------------------------------------------
// Block flow horizontal auto margins
// ---------------------------------------------------------------------------

test('block: margin-left/right:auto centers a fixed-width child (NaN slot markers)', () => {
  const box = el({ width: 100, height: 20, marginLeft: 'auto', marginRight: 'auto' });
  const root = el({ width: 300 }, [box]);
  const res = layout(root);
  assert.deepEqual(rect(res, box), [100, 0, 100, 20]);
  assert.equal(res.nodes.get(root).h, 20);
  assert.equal(res.nodes.get(root).w, 300);
});

test('block: auto margins center .shell-like box inside a padded container', () => {
  const shell = el({ width: 720, height: 50, marginLeft: 'auto', marginRight: 'auto' });
  const root = el({ width: 1000, padding: 40, boxSizing: 'border-box' }, [shell]);
  const res = layout(root);
  assert.equal(res.nodes.get(root).contentX, 40);
  assert.equal(res.nodes.get(root).contentW, 920);
  assert.deepEqual(rect(res, shell), [140, 40, 720, 50]);
  assert.equal(res.nodes.get(root).h, 130);
});

test('block: margin-left:auto alone right-aligns a fixed-width child', () => {
  const box = el({ width: 80, height: 20, marginLeft: 'auto' });
  const root = el({ width: 300 }, [box]);
  const res = layout(root);
  assert.deepEqual(rect(res, box), [220, 0, 80, 20]);
});

test('block: margin-right:auto alone keeps the child at the left edge', () => {
  const box = el({ width: 80, height: 20, marginRight: 'auto' });
  const root = el({ width: 300 }, [box]);
  const res = layout(root);
  assert.deepEqual(rect(res, box), [0, 0, 80, 20]);
});

test('block: width:auto ignores horizontal auto margins and fills the containing block', () => {
  const box = el({ height: 20, marginLeft: 'auto', marginRight: 'auto' });
  const root = el({ width: 300 }, [box]);
  const res = layout(root);
  assert.deepEqual(rect(res, box), [0, 0, 300, 20]);
});

test('block: over-wide fixed child gets zero auto margins (negative free space)', () => {
  const box = el({ width: 250, height: 20, marginLeft: 'auto', marginRight: 'auto' });
  const root = el({ width: 200 }, [box]);
  const res = layout(root);
  assert.deepEqual(rect(res, box), [0, 0, 250, 20]);
});

test('block: width:auto capped by max-width still centers via auto margins', () => {
  const box = el({ maxWidth: 100, height: 20, marginLeft: 'auto', marginRight: 'auto' });
  const root = el({ width: 300 }, [box]);
  const res = layout(root);
  assert.deepEqual(rect(res, box), [100, 0, 100, 20]);
});

test('block: vertical auto margins resolve to zero in normal flow', () => {
  const a = el({ height: 30, marginTop: 'auto', marginBottom: 'auto' });
  const b = el({ height: 30, marginTop: 'auto' });
  const root = el({ width: 200 }, [a, b]);
  const res = layout(root);
  assert.deepEqual(rect(res, a), [0, 0, 200, 30]);
  assert.deepEqual(rect(res, b), [0, 30, 200, 30]);
  assert.equal(res.nodes.get(root).h, 60);
});

// ---------------------------------------------------------------------------
// Auto marker channels: styleRecord string fields, node.style, hook, engine
// ---------------------------------------------------------------------------

test('style record string fields: marginLeft / margin shorthand mark auto margins', () => {
  const rec1 = makeStyle({ width: 80, height: 20 });
  rec1.marginLeft = 'auto';
  const b1 = el({ __record: rec1 });
  let root = el({ width: 300 }, [b1]);
  assert.equal(layout(root).nodes.get(b1).x, 220);

  const rec2 = makeStyle({ width: 80, height: 20 });
  rec2.margin = '0 auto';
  const b2 = el({ __record: rec2 });
  root = el({ width: 300 }, [b2]);
  assert.equal(layout(root).nodes.get(b2).x, 110);
});

test('node.style string, object, shorthand and CSSStyleDeclaration-like forms mark auto margins', () => {
  const cases = [
    { style: 'margin-left: auto', x: 220 },
    { style: { marginLeft: 'auto' }, x: 220 },
    { style: { margin: '0 auto' }, x: 110 },
    { style: { getPropertyValue: (prop) => (prop === 'margin-left' ? 'auto' : '') }, x: 220 },
  ];
  for (const c of cases) {
    const box = el({ width: 80, height: 20 }, [], { style: c.style });
    const root = el({ width: 300 }, [box]);
    assert.equal(layout(root).nodes.get(box).x, c.x);
  }
});

function centeredX(hookResult) {
  const box = el({ width: 80, height: 20 });
  const root = el({ width: 300 }, [box]);
  const res = layout(root, {
    getMarginAuto: (n) => (n === box ? hookResult : null),
  });
  return res.nodes.get(box).x;
}

test('options.getMarginAuto accepts object forms', () => {
  assert.equal(centeredX({ left: true }), 220);
  assert.equal(centeredX({ marginLeft: 'auto' }), 220);
  assert.equal(centeredX({ 'margin-left': 'auto' }), 220);
  assert.equal(centeredX({ margin: '0 auto' }), 110);
  assert.equal(centeredX({ marginRight: 'auto' }), 0);
  assert.equal(centeredX({ left: true, right: true }), 110);
  assert.equal(centeredX({ mt: 'auto', mb: 'auto' }), 0);
});

test('createLayoutEngine getMarginAuto default hook and per-call override precedence', () => {
  const box = el({ width: 80, height: 20 });
  const root = el({ width: 300 }, [box]);
  const engine = createLayoutEngine({ getMarginAuto: (n) => (n === box ? 'left' : null) });
  const opts = { getStyleRecord, viewport: { width: 300, height: 100 } };
  const r1 = engine.layoutTree(root, opts);
  assert.equal(r1.nodes.get(box).x, 220);
  const r2 = engine.layoutTree(root, { ...opts, getMarginAuto: () => null });
  assert.equal(r2.nodes.get(box).x, 0);
});

// ---------------------------------------------------------------------------
// Flex auto margins (main and cross axes)
// ---------------------------------------------------------------------------

test('flex row: item auto margin absorbs free space before justify-content', () => {
  const a = el({ width: 50, height: 10 });
  const b = el({ width: 50, height: 10, marginLeft: 'auto' });
  const root = el({ display: 'flex', width: 300, justifyContent: 'center', alignItems: 'flex-start' }, [a, b]);
  const res = layout(root);
  assert.deepEqual(rect(res, a), [0, 0, 50, 10]);
  assert.deepEqual(rect(res, b), [250, 0, 50, 10]);
});

test('flex row: two auto margins split the free space evenly', () => {
  const a = el({ width: 50, height: 10, marginLeft: 'auto' });
  const b = el({ width: 50, height: 10, marginRight: 'auto' });
  const root = el({ display: 'flex', width: 300, alignItems: 'flex-start' }, [a, b]);
  const res = layout(root);
  assert.deepEqual(rect(res, a), [100, 0, 50, 10]);
  assert.deepEqual(rect(res, b), [150, 0, 50, 10]);
});

test('flex row-reverse: auto margin maps to the physical main-start side', () => {
  const a1 = el({ width: 50, height: 10, marginRight: 'auto' });
  const b1 = el({ width: 50, height: 10 });
  const root1 = el({ display: 'flex', flexDirection: 'row-reverse', width: 300, alignItems: 'flex-start' }, [a1, b1]);
  const res1 = layout(root1);
  assert.deepEqual(rect(res1, a1), [50, 0, 50, 10]);
  assert.deepEqual(rect(res1, b1), [0, 0, 50, 10]);

  const a2 = el({ width: 50, height: 10 });
  const b2 = el({ width: 50, height: 10, marginRight: 'auto' });
  const root2 = el({ display: 'flex', flexDirection: 'row-reverse', width: 300, alignItems: 'flex-start' }, [a2, b2]);
  const res2 = layout(root2);
  assert.deepEqual(rect(res2, a2), [250, 0, 50, 10]);
  assert.deepEqual(rect(res2, b2), [0, 0, 50, 10]);
});

test('flex column: margin-top:auto pushes the item to the bottom with definite height', () => {
  const a = el({ height: 30 });
  const b = el({ height: 30, marginTop: 'auto' });
  const root = el({ display: 'flex', flexDirection: 'column', width: 100, height: 200 }, [a, b]);
  const res = layout(root);
  assert.deepEqual(rect(res, a), [0, 0, 100, 30]);
  assert.deepEqual(rect(res, b), [0, 170, 100, 30]);
  assert.equal(res.nodes.get(root).h, 200);
});

test('flex column: main-axis auto margin is zero when container height is auto', () => {
  const a = el({ height: 30 });
  const b = el({ height: 30, marginTop: 'auto' });
  const root = el({ display: 'flex', flexDirection: 'column', width: 100 }, [a, b]);
  const res = layout(root);
  assert.deepEqual(rect(res, a), [0, 0, 100, 30]);
  assert.deepEqual(rect(res, b), [0, 30, 100, 30]);
  assert.equal(res.nodes.get(root).h, 60);
});

test('flex row: negative free space gives auto margins zero (no shrink)', () => {
  const a = el({ width: 50, height: 10, flexShrink: 0 });
  const b = el({ width: 60, height: 10, flexShrink: 0, marginLeft: 'auto' });
  const root = el({ display: 'flex', width: 80, alignItems: 'flex-start' }, [a, b]);
  const res = layout(root);
  assert.deepEqual(rect(res, a), [0, 0, 50, 10]);
  assert.deepEqual(rect(res, b), [50, 0, 60, 10]);
  assert.equal(res.nodes.get(root).h, 10);
});

test('flex row cross axis: auto margins center the item and override align-items', () => {
  const a1 = el({ width: 50, height: 20, marginTop: 'auto', marginBottom: 'auto' });
  const root1 = el({ display: 'flex', width: 200, height: 100, alignItems: 'flex-start' }, [a1]);
  const res1 = layout(root1);
  assert.deepEqual(rect(res1, a1), [0, 40, 50, 20]);

  const a2 = el({ width: 50, height: 20, marginTop: 'auto' });
  const root2 = el({ display: 'flex', width: 200, height: 100, alignItems: 'center' }, [a2]);
  const res2 = layout(root2);
  assert.deepEqual(rect(res2, a2), [0, 80, 50, 20]);
});

test('flex row cross axis: tallest sibling sizes the line, auto margin bottom-aligns item', () => {
  const a = el({ width: 50, height: 20, marginTop: 'auto' });
  const b = el({ width: 50, height: 60 });
  const root = el({ display: 'flex', width: 200, alignItems: 'flex-start' }, [a, b]);
  const res = layout(root);
  assert.deepEqual(rect(res, a), [0, 40, 50, 20]);
  assert.deepEqual(rect(res, b), [50, 0, 50, 60]);
  assert.equal(res.nodes.get(root).h, 60);
});

test('flex column cross axis: auto margins center an explicit-width item without stretch', () => {
  const a = el({ width: 80, height: 20, marginLeft: 'auto', marginRight: 'auto' });
  const root = el({ display: 'flex', flexDirection: 'column', width: 200, alignItems: 'stretch' }, [a]);
  const res = layout(root);
  assert.deepEqual(rect(res, a), [60, 0, 80, 20]);
  assert.equal(res.nodes.get(root).h, 20);
});

test('flex column cross axis: auto-width item with auto margins shrinks to fit and centers', () => {
  const inner = el({ width: 40, height: 15 });
  const a = el({ marginLeft: 'auto', marginRight: 'auto' }, [inner]);
  const root = el({ display: 'flex', flexDirection: 'column', width: 200 }, [a]);
  const res = layout(root);
  assert.deepEqual(rect(res, a), [80, 0, 40, 15]);
  assert.deepEqual(rect(res, inner), [80, 0, 40, 15]);
});

// ---------------------------------------------------------------------------
// Absolute / fixed auto margins
// ---------------------------------------------------------------------------

test('absolute: auto margins center a fixed-size box on both axes', () => {
  const abs = el({
    position: 'absolute', left: 0, right: 0, top: 0, bottom: 0,
    width: 80, height: 40,
    marginLeft: 'auto', marginRight: 'auto', marginTop: 'auto', marginBottom: 'auto',
  });
  const parent = el({ position: 'relative', width: 200, height: 100 }, [abs]);
  const root = el({ width: 200 }, [parent]);
  const res = layout(root);
  assert.deepEqual(rect(res, abs), [60, 30, 80, 40]);
});

test('absolute: auto margins split leftover space after both insets', () => {
  const abs = el({
    position: 'absolute', left: 10, right: 20, top: 0,
    width: 80, height: 20, marginLeft: 'auto', marginRight: 'auto',
  });
  const parent = el({ position: 'relative', width: 200, height: 100 }, [abs]);
  const root = el({ width: 200 }, [parent]);
  const res = layout(root);
  assert.equal(res.nodes.get(abs).x, 55);
});

test('absolute: single auto margin right-aligns / bottom-aligns within insets', () => {
  const absX = el({
    position: 'absolute', left: 0, right: 0, top: 0,
    width: 80, height: 40, marginLeft: 'auto',
  });
  const parentX = el({ position: 'relative', width: 200, height: 100 }, [absX]);
  const resX = layout(el({ width: 200 }, [parentX]));
  assert.deepEqual(rect(resX, absX), [120, 0, 80, 40]);

  const absY = el({
    position: 'absolute', left: 0, top: 0, bottom: 0,
    width: 50, height: 20, marginTop: 'auto',
  });
  const parentY = el({ position: 'relative', width: 200, height: 100 }, [absY]);
  const resY = layout(el({ width: 200 }, [parentY]));
  assert.deepEqual(rect(resY, absY), [0, 80, 50, 20]);
});

test('absolute: width:auto with left/right treats auto margins as zero and stretches', () => {
  const abs = el({
    position: 'absolute', left: 0, right: 0, top: 0, height: 20,
    marginLeft: 'auto', marginRight: 'auto',
  });
  const parent = el({ position: 'relative', width: 200, height: 100 }, [abs]);
  const res = layout(el({ width: 200 }, [parent]));
  assert.deepEqual(rect(res, abs), [0, 0, 200, 20]);
});

test('absolute: over-constrained fixed width gets zero auto margins', () => {
  const abs = el({
    position: 'absolute', left: 0, right: 0, top: 0, width: 250, height: 20,
    marginLeft: 'auto', marginRight: 'auto',
  });
  const parent = el({ position: 'relative', width: 200, height: 100 }, [abs]);
  const res = layout(el({ width: 200 }, [parent]));
  assert.deepEqual(rect(res, abs), [0, 0, 250, 20]);
});

// ---------------------------------------------------------------------------
// Grid item auto margins
// ---------------------------------------------------------------------------

test('grid: auto margins center an item horizontally inside its grid area', () => {
  const a = el({ width: 80, height: 20, marginLeft: 'auto', marginRight: 'auto' });
  const root = el({ display: 'grid', width: 300 }, [a]);
  const res = layout(root, {
    getGridStyle: (n) => (n === root ? { gridTemplateColumns: '1fr' } : null),
  });
  assert.deepEqual(rect(res, a), [110, 0, 80, 20]);
  assert.equal(res.nodes.get(root).h, 20);
});

test('grid: auto margins center an item on both axes inside a fixed row', () => {
  const a = el({
    width: 80, height: 20,
    marginLeft: 'auto', marginRight: 'auto', marginTop: 'auto', marginBottom: 'auto',
  });
  const root = el({ display: 'grid', width: 300, height: 100 }, [a]);
  const res = layout(root, {
    getGridStyle: (n) => (n === root ? { gridTemplateColumns: '1fr', gridTemplateRows: '100px' } : null),
  });
  assert.deepEqual(rect(res, a), [110, 40, 80, 20]);
});
