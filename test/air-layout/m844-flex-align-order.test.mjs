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

function xyz(res, node) {
  const b = res.nodes.get(node);
  return [b.x, b.y, b.w, b.h];
}

test('M844: align-self overrides align-items per item (getAlignSelf hook)', () => {
  const a = el({ width: 50, height: 20 });
  const b = el({ width: 50, height: 20 });
  const c = el({ width: 50, height: 20 });
  const root = el({ display: 'flex', width: 300, height: 100, alignItems: 'flex-start' }, [a, b, c]);
  const res = layout(root, {
    getAlignSelf: (n) => (n === b ? 'flex-end' : n === c ? 'center' : undefined),
  });
  assert.deepEqual(xyz(res, a), [0, 0, 50, 20]);
  assert.deepEqual(xyz(res, b), [50, 80, 50, 20]);
  assert.deepEqual(xyz(res, c), [100, 40, 50, 20]);
});

test('M844: align-self stretch stretches an auto-height item while siblings keep explicit height', () => {
  const a = el({ width: 50 }, [el({ height: 20 })]);
  const b = el({ width: 50, height: 20 });
  const root = el({ display: 'flex', width: 200, height: 80, alignItems: 'flex-start' }, [a, b]);
  const res = layout(root, {
    getFlexStyle: (n) => (n === a ? { alignSelf: 'stretch' } : null),
  });
  assert.deepEqual(xyz(res, a), [0, 0, 50, 80]);
  assert.deepEqual(xyz(res, b), [50, 0, 50, 20]);
});

test('M844: align-self auto inherits the container align-items', () => {
  const a = el({ width: 50, height: 20 });
  const b = el({ width: 50, height: 20 });
  const root = el({ display: 'flex', width: 200, height: 80, alignItems: 'center' }, [a, b]);
  const res = layout(root, {
    getAlignSelf: (n) => (n === a ? 'auto' : undefined),
  });
  assert.deepEqual(xyz(res, a), [0, 30, 50, 20]);
  assert.deepEqual(xyz(res, b), [50, 30, 50, 20]);
});

test('M844: align-self in column flex overrides cross alignment (align-items flex-start + self center)', () => {
  const a = el({ width: 40, height: 20 });
  const b = el({ width: 40, height: 20 });
  const root = el({
    display: 'flex', flexDirection: 'column', width: 200, alignItems: 'flex-start',
  }, [a, b]);
  const res = layout(root, {
    getAlignSelf: (n) => (n === b ? 'center' : undefined),
  });
  assert.deepEqual(xyz(res, a), [0, 0, 40, 20]);
  assert.deepEqual(xyz(res, b), [80, 20, 40, 20]);
});

test('M844: align-self stretch in column flex widens an auto-width item only', () => {
  const a = el({ height: 20 }, [el({ width: 30, height: 20 })]);
  const b = el({ width: 60, height: 20 });
  const root = el({
    display: 'flex', flexDirection: 'column', width: 200, alignItems: 'flex-start',
  }, [a, b]);
  const res = layout(root, {
    getAlignSelf: (n) => (n === a ? 'stretch' : undefined),
  });
  assert.deepEqual(xyz(res, a), [0, 0, 200, 20]);
  assert.deepEqual(xyz(res, b), [0, 20, 60, 20]);
});

test('M844: align-content center packs wrapped lines in the middle of the definite-height container', () => {
  const a = el({ width: 60, height: 20 });
  const b = el({ width: 60, height: 20 });
  const c = el({ width: 60, height: 20 });
  const d = el({ width: 60, height: 20 });
  const root = el({
    display: 'flex', flexWrap: 'wrap', width: 120, height: 200, alignItems: 'flex-start',
  }, [a, b, c, d]);
  const res = layout(root, { getAlignContent: (n) => (n === root ? 'center' : undefined) });
  // Two 20px lines + no gap = 40 used, free = 160, centered lead = 80.
  assert.deepEqual(xyz(res, a), [0, 80, 60, 20]);
  assert.deepEqual(xyz(res, b), [60, 80, 60, 20]);
  assert.deepEqual(xyz(res, c), [0, 100, 60, 20]);
  assert.deepEqual(xyz(res, d), [60, 100, 60, 20]);
});

test('M844: align-content flex-end pushes wrapped lines to the cross end', () => {
  const a = el({ width: 60, height: 20 });
  const b = el({ width: 60, height: 20 });
  const root = el({
    display: 'flex', flexWrap: 'wrap', width: 100, height: 100, alignItems: 'flex-start',
  }, [a, b]);
  const res = layout(root, { getFlexStyle: (n) => (n === root ? { alignContent: 'flex-end' } : null) });
  assert.deepEqual(xyz(res, a), [0, 60, 60, 20]);
  assert.deepEqual(xyz(res, b), [0, 80, 60, 20]);
});

test('M844: align-content space-between spreads wrapped lines across the container', () => {
  const a = el({ width: 60, height: 20 });
  const b = el({ width: 60, height: 20 });
  const c = el({ width: 60, height: 20 });
  const root = el({
    display: 'flex', flexWrap: 'wrap', width: 100, height: 200, alignItems: 'flex-start',
  }, [a, b, c]);
  const res = layout(root, { getAlignContent: () => 'space-between' });
  // 3 lines of 20 = 60 used, free = 140, gaps of 70 between lines.
  assert.equal(res.nodes.get(a).y, 0);
  assert.equal(res.nodes.get(b).y, 90);
  assert.equal(res.nodes.get(c).y, 180);
});

test('M844: align-content stretch grows wrapped lines to fill the container cross size', () => {
  const a = el({ width: 60 }, [el({ height: 20 })]);
  const b = el({ width: 60 }, [el({ height: 20 })]);
  const root = el({
    display: 'flex', flexWrap: 'wrap', width: 100, height: 100,
  }, [a, b]);
  const res = layout(root, { getAlignContent: (n) => (n === root ? 'stretch' : undefined) });
  // Two single-item lines, each stretched from 20 to 50.
  assert.deepEqual(xyz(res, a), [0, 0, 60, 50]);
  assert.deepEqual(xyz(res, b), [0, 50, 60, 50]);
});

test('M844: align-content is ignored for a single-line container', () => {
  const a = el({ width: 50, height: 20 });
  const root = el({
    display: 'flex', width: 200, height: 100, alignItems: 'flex-start',
  }, [a]);
  const res = layout(root, { getAlignContent: (n) => (n === root ? 'center' : undefined) });
  assert.deepEqual(xyz(res, a), [0, 0, 50, 20]);
});

test('M844: order reorders the main axis stably (getFlexOrder hook)', () => {
  const a = el({ width: 50, height: 10 });
  const b = el({ width: 50, height: 10 });
  const c = el({ width: 50, height: 10 });
  const root = el({ display: 'flex', width: 300, alignItems: 'flex-start' }, [a, b, c]);
  const orders = new Map([[a, 2], [b, 0], [c, -1]]);
  const res = layout(root, { getFlexOrder: (n) => orders.get(n) });
  assert.equal(res.nodes.get(c).x, 0);
  assert.equal(res.nodes.get(b).x, 50);
  assert.equal(res.nodes.get(a).x, 100);
});

test('M844: equal order values keep document order (stable sort)', () => {
  const a = el({ width: 50, height: 10 });
  const b = el({ width: 50, height: 10 });
  const c = el({ width: 50, height: 10 });
  const root = el({ display: 'flex', width: 300, alignItems: 'flex-start' }, [a, b, c]);
  const res = layout(root, {
    getFlexStyle: (n) => (n === c ? { order: -1 } : null),
  });
  assert.equal(res.nodes.get(c).x, 0);
  assert.equal(res.nodes.get(a).x, 50);
  assert.equal(res.nodes.get(b).x, 100);
});

test('M844: order drives line breaking in a wrapping row container', () => {
  const a = el({ width: 60, height: 20 });
  const b = el({ width: 60, height: 20 });
  const c = el({ width: 60, height: 20 });
  const root = el({
    display: 'flex', flexWrap: 'wrap', width: 120, alignItems: 'flex-start',
  }, [a, b, c]);
  const res = layout(root, {
    getFlexOrder: (n) => (n === c ? -1 : 0),
  });
  assert.deepEqual(xyz(res, c), [0, 0, 60, 20]);
  assert.deepEqual(xyz(res, a), [60, 0, 60, 20]);
  assert.deepEqual(xyz(res, b), [0, 20, 60, 20]);
});

test('M844: invalid order values fall back to document order', () => {
  const a = el({ width: 50, height: 10 });
  const b = el({ width: 50, height: 10 });
  const root = el({ display: 'flex', width: 200, alignItems: 'flex-start' }, [a, b]);
  const res = layout(root, {
    getFlexStyle: (n) => (n === a ? { order: 'banana' } : null),
  });
  assert.equal(res.nodes.get(a).x, 0);
  assert.equal(res.nodes.get(b).x, 50);
});

// P1-1 (review round 1): align-content on wrap-reverse containers must
// mirror the distributed line stack against the definite cross size.
// Before the fix every mode put items outside the container (negative
// coordinates). Expected values mirror the normal-wrap results:
// logical lead L(li) becomes physical definiteCross - (packed + L + size).
function wrapReverseAlign(root, mode) {
  return layout(root, { getAlignContent: (n) => (n === root ? mode : undefined) });
}

test('M844 P1-1: align-content center on row wrap-reverse centers lines inside the container', () => {
  const a = el({ width: 60, height: 20 });
  const b = el({ width: 60, height: 20 });
  const root = el({
    display: 'flex', flexWrap: 'wrap-reverse', width: 100, height: 100, alignItems: 'flex-start',
  }, [a, b]);
  const res = wrapReverseAlign(root, 'center');
  // Two 20px lines = 40 used, free = 60, centered lead 30 in logical
  // space -> physical centers at 30..70, mirrored: a at 50, b at 30.
  assert.deepEqual(xyz(res, a), [0, 50, 60, 20]);
  assert.deepEqual(xyz(res, b), [0, 30, 60, 20]);
});

test('M844 P1-1: align-content flex-end on row wrap-reverse pushes lines to the physical top', () => {
  const a = el({ width: 60, height: 20 });
  const b = el({ width: 60, height: 20 });
  const root = el({
    display: 'flex', flexWrap: 'wrap-reverse', width: 100, height: 100, alignItems: 'flex-start',
  }, [a, b]);
  const res = layout(root, { getFlexStyle: (n) => (n === root ? { alignContent: 'flex-end' } : null) });
  assert.deepEqual(xyz(res, a), [0, 20, 60, 20]);
  assert.deepEqual(xyz(res, b), [0, 0, 60, 20]);
});

test('M844 P1-1: align-content flex-start on row wrap-reverse stacks from the physical bottom', () => {
  const a = el({ width: 60, height: 20 });
  const b = el({ width: 60, height: 20 });
  const root = el({
    display: 'flex', flexWrap: 'wrap-reverse', width: 100, height: 100, alignItems: 'flex-start',
  }, [a, b]);
  const res = wrapReverseAlign(root, 'flex-start');
  assert.deepEqual(xyz(res, a), [0, 80, 60, 20]);
  assert.deepEqual(xyz(res, b), [0, 60, 60, 20]);
});

test('M844 P1-1: align-content space-between on row wrap-reverse spreads lines without negatives', () => {
  const a = el({ width: 60, height: 20 });
  const b = el({ width: 60, height: 20 });
  const c = el({ width: 60, height: 20 });
  const root = el({
    display: 'flex', flexWrap: 'wrap-reverse', width: 100, height: 200, alignItems: 'flex-start',
  }, [a, b, c]);
  const res = wrapReverseAlign(root, 'space-between');
  // 3 lines of 20 = 60 used, free = 140, gaps of 70; mirrored.
  assert.deepEqual(xyz(res, a), [0, 180, 60, 20]);
  assert.deepEqual(xyz(res, b), [0, 90, 60, 20]);
  assert.deepEqual(xyz(res, c), [0, 0, 60, 20]);
});

test('M844 P1-1: align-content space-around on row wrap-reverse stays inside the container', () => {
  const a = el({ width: 60, height: 20 });
  const b = el({ width: 60, height: 20 });
  const root = el({
    display: 'flex', flexWrap: 'wrap-reverse', width: 100, height: 100, alignItems: 'flex-start',
  }, [a, b]);
  const res = wrapReverseAlign(root, 'space-around');
  // free 60, spacing 30 -> logical lines at 15 and 65 (starts),
  // mirrored physical starts 65 and 15.
  assert.deepEqual(xyz(res, a), [0, 65, 60, 20]);
  assert.deepEqual(xyz(res, b), [0, 15, 60, 20]);
});

test('M844 P1-1: align-content space-evenly on row wrap-reverse stays inside the container', () => {
  const a = el({ width: 60, height: 20 });
  const b = el({ width: 60, height: 20 });
  const root = el({
    display: 'flex', flexWrap: 'wrap-reverse', width: 100, height: 100, alignItems: 'flex-start',
  }, [a, b]);
  const res = wrapReverseAlign(root, 'space-evenly');
  // free 60, spacing 20 -> logical starts 20 and 60, mirrored 60 and 20.
  assert.deepEqual(xyz(res, a), [0, 60, 60, 20]);
  assert.deepEqual(xyz(res, b), [0, 20, 60, 20]);
});

test('M844 P1-1: align-content stretch on row wrap-reverse still grows lines (unchanged)', () => {
  const a = el({ width: 60 }, [el({ height: 20 })]);
  const b = el({ width: 60 }, [el({ height: 20 })]);
  const root = el({
    display: 'flex', flexWrap: 'wrap-reverse', width: 100, height: 100,
  }, [a, b]);
  const res = layout(root, { getAlignContent: (n) => (n === root ? 'stretch' : undefined) });
  assert.deepEqual(xyz(res, a), [0, 50, 60, 50]);
  assert.deepEqual(xyz(res, b), [0, 0, 60, 50]);
});

test('M844 P1-1: definite-height wrap-reverse without align-content keeps legacy packed stack', () => {
  const a = el({ width: 60, height: 20 });
  const b = el({ width: 60, height: 20 });
  const root = el({
    display: 'flex', flexWrap: 'wrap-reverse', width: 100, height: 100, alignItems: 'flex-start',
  }, [a, b]);
  const res = layout(root);
  assert.deepEqual(xyz(res, a), [0, 20, 60, 20]);
  assert.deepEqual(xyz(res, b), [0, 0, 60, 20]);
});

test('M844 P1-1: column wrap-reverse keeps legacy cross placement with align-content (freeCross 0)', () => {
  const a = el({ height: 60, width: 20 });
  const b = el({ height: 60, width: 20 });
  const root = el({
    display: 'flex', flexDirection: 'column', flexWrap: 'wrap-reverse', width: 100, height: 100, alignItems: 'flex-start',
  }, [a, b]);
  const legacy = layout(root);
  const centered = layout(root, { getAlignContent: (n) => (n === root ? 'center' : undefined) });
  // Each column line spans the full cross width (freeCross 0), so
  // align-content has no effect and both runs agree.
  assert.deepEqual(xyz(centered, a), xyz(legacy, a));
  assert.deepEqual(xyz(centered, b), xyz(legacy, b));
  assert.deepEqual(xyz(centered, a), [180, 0, 20, 60]);
  assert.deepEqual(xyz(centered, b), [80, 0, 20, 60]);
});

// P1-2 (review round 1): cyclic order wrapper objects must not overflow
// the stack. parseFlexOrderValue now caps unwrap depth at 8 and falls
// back to order 0 (document order) on cycles / over-deep chains.
test('M844 P1-2: two-node cyclic order object falls back to order 0 without throwing', () => {
  const a = el({ width: 50, height: 10 });
  const b = el({ width: 50, height: 10 });
  const oa = {};
  const ob = {};
  oa.order = ob;
  ob.order = oa;
  const root = el({ display: 'flex', width: 200, alignItems: 'flex-start' }, [a, b]);
  let res;
  assert.doesNotThrow(() => {
    res = layout(root, { getFlexStyle: (n) => (n === a ? { order: oa } : null) });
  });
  assert.equal(res.nodes.get(a).x, 0);
  assert.equal(res.nodes.get(b).x, 50);
});

test('M844 P1-2: self-referencing order object falls back to order 0', () => {
  const a = el({ width: 50, height: 10 });
  const b = el({ width: 50, height: 10 });
  const self = {};
  self.order = self;
  const root = el({ display: 'flex', width: 200, alignItems: 'flex-start' }, [a, b]);
  const res = layout(root, { getFlexStyle: (n) => (n === a ? { order: self } : null) });
  assert.equal(res.nodes.get(a).x, 0);
  assert.equal(res.nodes.get(b).x, 50);
});

test('M844 P1-2: over-deep order wrapper chain falls back to order 0 without throwing', () => {
  const a = el({ width: 50, height: 10 });
  const b = el({ width: 50, height: 10 });
  let deep = -1;
  for (let i = 0; i < 20; i++) deep = { order: deep };
  const root = el({ display: 'flex', width: 200, alignItems: 'flex-start' }, [a, b]);
  let res;
  assert.doesNotThrow(() => {
    res = layout(root, { getFlexStyle: (n) => (n === a ? { order: deep } : null) });
  });
  assert.equal(res.nodes.get(a).x, 0);
  assert.equal(res.nodes.get(b).x, 50);
});

test('M844 P1-2: shallow nested order wrapper still parses', () => {
  const a = el({ width: 50, height: 10 });
  const b = el({ width: 50, height: 10 });
  const root = el({ display: 'flex', width: 200, alignItems: 'flex-start' }, [a, b]);
  const res = layout(root, { getFlexStyle: (n) => (n === a ? { order: { value: -1 } } : null) });
  assert.equal(res.nodes.get(a).x, 0);
  assert.equal(res.nodes.get(b).x, 50);
});

// P2-1 (review round 2): a hostile order wrapper with a throwing accessor
// must fall back to order 0 instead of escaping layout. parseFlexOrderValue
// and its flexStyleOf call site now guard the accessor reads, matching the
// guarded-accessor contract used by readPseudoDescriptorFields.
function throwingGetter(prop) {
  const o = {};
  Object.defineProperty(o, prop, {
    enumerable: true,
    get() { throw new Error(`boom:${prop}`); },
  });
  return o;
}

test('M844 P2-1: throwing inner getter via getFlexStyle {order: evil} falls back to order 0', () => {
  const a = el({ width: 50, height: 10 });
  const b = el({ width: 50, height: 10 });
  const root = el({ display: 'flex', width: 200, alignItems: 'flex-start' }, [a, b]);
  let res;
  assert.doesNotThrow(() => {
    res = layout(root, { getFlexStyle: (n) => (n === a ? { order: throwingGetter('order') } : null) });
  });
  assert.equal(res.nodes.get(a).x, 0);
  assert.equal(res.nodes.get(b).x, 50);
});

test('M844 P2-1: throwing inner getter via getFlexOrder and nested wrapper falls back to order 0', () => {
  const a = el({ width: 50, height: 10 });
  const b = el({ width: 50, height: 10 });
  const root = el({ display: 'flex', width: 200, alignItems: 'flex-start' }, [a, b]);
  let res;
  assert.doesNotThrow(() => {
    res = layout(root, { getFlexOrder: (n) => (n === a ? throwingGetter('value') : undefined) });
  });
  assert.equal(res.nodes.get(a).x, 0);
  assert.equal(res.nodes.get(b).x, 50);
  assert.doesNotThrow(() => {
    res = layout(root, { getFlexStyle: (n) => (n === a ? { order: { order: throwingGetter('order') } } : null) });
  });
  assert.equal(res.nodes.get(a).x, 0);
  assert.equal(res.nodes.get(b).x, 50);
});

test('M844 P2-1: Proxy order with throwing get trap falls back to order 0', () => {
  const a = el({ width: 50, height: 10 });
  const b = el({ width: 50, height: 10 });
  const root = el({ display: 'flex', width: 200, alignItems: 'flex-start' }, [a, b]);
  const evilProxy = new Proxy({}, { get() { throw new Error('boom:proxy'); } });
  let res;
  assert.doesNotThrow(() => {
    res = layout(root, { getFlexStyle: (n) => (n === a ? { order: evilProxy } : null) });
  });
  assert.equal(res.nodes.get(a).x, 0);
  assert.equal(res.nodes.get(b).x, 50);
});
