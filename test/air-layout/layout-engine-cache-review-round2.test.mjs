import test from 'node:test';
import assert from 'node:assert/strict';
import './wasm-default.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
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
  return encodeStyleRecordV2(fields);
}

function el(styleSpec, children = [], extra = {}) {
  const record = makeStyle(styleSpec || {});
  return Object.assign({ tag: 'DIV', nodeType: 1, children, childNodes: children, record }, extra);
}

function text(value, styleSpec = {}) {
  const record = makeStyle(styleSpec);
  return { type: 'text', text: value, record, styleRecordV2: record };
}

function charMeasurer(charWidth = 10, lineHeight = 20) {
  return (input) => ({ width: input.text.length * charWidth, height: lineHeight });
}

const getStyleRecord = (node) => (node && node.record ? node.record : null);

const VP = { width: 200, height: 100 };
function baseOpts(extra = {}) { return { getStyleRecord, viewport: { ...VP }, ...extra }; }
function assertMatchesFresh(root, opts, actualRes, nodesToCheck) {
  const fresh = createLayoutEngine().layoutTree(root, opts);
  for (const n of nodesToCheck) {
    const e = fresh.nodes.get(n), g = actualRes.nodes.get(n);
    assert.ok(e && g);
    assert.equal(g.x, e.x); assert.equal(g.y, e.y); assert.equal(g.w, e.w); assert.equal(g.h, e.h);
  }
}

test('M1044 r2 P1: adding previously-absent hook does not throw and relayouts', () => {
  const child = el({ width: 40, height: 20 });
  const root = el({ width: 200 }, [child]);
  const e = createLayoutEngine();
  const r1 = e.layoutTree(root, baseOpts());
  assert.equal(e.layoutTree(root, baseOpts()), r1, 'sanity hit');
  for (const [name, val] of [['getFlexBasis', () => '60px'], ['getAspectRatio', () => '2'], ['getVerticalAlign', () => 'middle'], ['getMarginAuto', () => true], ['getPseudoContent', () => null]]) {
    const r2 = e.layoutTree(root, baseOpts({ [name]: val }));
    assert.ok(r2.nodes.get(child), name + ' relayout without throw');
    // drop it again: previously-present -> absent also graceful
    const r3 = e.layoutTree(root, baseOpts());
    assert.ok(r3.nodes.get(child), name + ' removal without throw');
  }
});

test('M1044 r2 P1: margin shorthand key (string + in-place array) and lowercase alias invalidate', () => {
  // keep marginLeft pinned so that dropping it cannot mask the margin-key gap
  const child = el({ width: 40, height: 20 }, [], { style: { marginLeft: '0', margin: ['0', '0'] } });
  const root = el({ width: 200 }, [child]);
  const e = createLayoutEngine();
  const opts = baseOpts();
  let r = e.layoutTree(root, opts);
  assert.equal(r.nodes.get(child).x, 0);
  assert.equal(e.layoutTree(root, opts), r);
  child.style.margin[1] = 'auto';
  r = e.layoutTree(root, opts);
  assert.notEqual(r.nodes.get(child).x, 0, 'in-place margin array edit misses (x fresh=' + createLayoutEngine().layoutTree(root, opts).nodes.get(child).x + ')');
  assertMatchesFresh(root, opts, r, [child]);
  child.style.margin = '0 auto';
  r = e.layoutTree(root, opts);
  assertMatchesFresh(root, opts, r, [child]);
  // lowercase alias
  const c2 = el({ width: 40, height: 20 }, [], { style: { marginleft: '0' } });
  const root2 = el({ width: 200 }, [c2]);
  const e2 = createLayoutEngine();
  const o2 = baseOpts();
  const a = e2.layoutTree(root2, o2);
  assert.equal(a.nodes.get(c2).x, 0);
  c2.style.marginleft = 'auto';
  const b = e2.layoutTree(root2, o2);
  assert.equal(b.nodes.get(c2).x, 160, 'lowercase marginleft auto centers');
  assertMatchesFresh(root2, o2, b, [c2]);
});

test('M1044 r2 P1: getPropertyValue consulted even when cssText is a string', () => {
  // M679 shape: empty cssText decl falls through to getPropertyValue
  const ib = el({ display: 'inline-block', width: 30, height: 10 }, [], {
    style: {
      cssText: 'vertical-align: ; color: red',
      getPropertyValue: (p) => (p === 'vertical-align' ? 'baseline' : ''),
    },
  });
  const root = el({ width: 800 }, [text('hi'), ib]);
  const opts = baseOpts({ measureTextRun: charMeasurer(10, 20), viewport: { width: 800, height: 100 } });
  const e = createLayoutEngine();
  let r = e.layoutTree(root, opts);
  assert.equal(r.nodes.get(ib).y, 10, 'baseline');
  ib.style.getPropertyValue = (p) => (p === 'vertical-align' ? 'middle' : '');
  r = e.layoutTree(root, opts);
  // M535 (1339e240) flipped the kernel middle offset to
  // `shared_ascent - x_height / 2 - outer / 2`: shared_ascent is the text run's
  // half-leading ascent (20 - 16) / 2 + 0.8 * 16 = 14.8, x_height = 0.5 * 16 = 8,
  // outer = 10, so y = 14.8 - 4 - 5 = 5.8 and the box midpoint lands at 10.8 =
  // line baseline 14.8 minus x_height / 2. The pre-M535 `+ x_height / 2` sign
  // put it at 13.8.
  assert.ok(Math.abs(r.nodes.get(ib).y - 5.8) < 0.01, `middle after getPropertyValue change, got ${r.nodes.get(ib).y}`);
  assertMatchesFresh(root, opts, r, [ib]);
  // aspect-ratio via getPropertyValue with empty cssText
  const box = el({ width: 40, height: 'auto' }, [], {
    style: { cssText: '', getPropertyValue: (p) => (p === 'aspect-ratio' ? '' : '') },
  });
  const root2 = el({ width: 200 }, [box]);
  const opts2 = baseOpts();
  const e2 = createLayoutEngine();
  const s1 = e2.layoutTree(root2, opts2);
  assert.equal(s1.nodes.get(box).h, 0);
  box.style.getPropertyValue = (p) => (p === 'aspect-ratio' ? '2' : '');
  const s2 = e2.layoutTree(root2, opts2);
  assert.notEqual(s2.nodes.get(box).h, 0, 'aspect-ratio via getPropertyValue invalidates');
  assertMatchesFresh(root2, opts2, s2, [box]);
});

test('M1044 r2 P1: plain-object svg attributes.viewBox invalidates', () => {
  const svg = {
    tag: 'svg', nodeType: 1, record: makeStyle({}),
    attributes: { viewBox: '0 0 24 24' },
  };
  const root = el({ width: 200 }, [svg]);
  const opts = baseOpts();
  const e = createLayoutEngine();
  const r1 = e.layoutTree(root, opts);
  const w1 = r1.nodes.get(svg).w;
  assert.equal(e.layoutTree(root, opts), r1);
  svg.attributes.viewBox = '0 0 48 24';
  const r2 = e.layoutTree(root, opts);
  assert.notEqual(r2.nodes.get(svg).w, w1, 'viewBox mutation misses');
  assertMatchesFresh(root, opts, r2, [svg]);
});

test('M1044 r2 P2: StyleRecord side-field change with fresh hook closure invalidates (valueEq)', () => {
  const child = el({ width: 40, height: 0 });
  const root = el({ width: 200 }, [child]);
  const makeHook = (ar) => () => {
    const rec = makeStyle({ width: 40, height: 0 });
    rec.aspectRatio = ar;
    return rec;
  };
  // Drive aspect-ratio through pseudo style is awkward; use record side-field via getStyleRecord wrapper instead:
  // Simpler: getPseudoStyle returning StyleRecord with side field, fresh closure each pass.
  const origin = el({ width: 100, height: 100 });
  const root2 = el({ width: 200 }, [origin]);
  const e = createLayoutEngine();
  const opts1 = baseOpts({ getPseudoStyle: (n, p) => (p === '::before' ? (() => { const r = makeStyle({ display: 'block', width: 'auto', height: 20 }); r.aspectRatio = '1 / 1'; return r; })() : null) });
  const r1 = e.layoutTree(root2, opts1);
  const before1 = r1.pseudos.get(origin)?.get('::before');
  assert.ok(before1, 'pseudo box produced pass1');
  const opts2 = baseOpts({ getPseudoStyle: (n, p) => (p === '::before' ? (() => { const r = makeStyle({ display: 'block', width: 'auto', height: 20 }); r.aspectRatio = '4 / 1'; return r; })() : null) });
  const r2 = e.layoutTree(root2, opts2);
  const fresh = createLayoutEngine().layoutTree(root2, opts2);
  const fBefore = fresh.pseudos.get(origin)?.get('::before');
  assert.ok(fBefore);
  assert.equal(r2.pseudos.get(origin).get('::before').w, fBefore.w, 'pseudo width matches fresh engine (side field compared)');
  assert.equal(e.getStats().cacheHits >= 0, true);
});
