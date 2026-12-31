import test from 'node:test';
import assert from 'node:assert/strict';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { layoutTree } from './helpers.mjs';

// M845 Phase A (plan: M822 §5 / §9.1): sticky boxes stay in flow at their
// static position — insets never shift the LayoutBox and layoutTree takes
// no scroll input — and `result.sticky` carries side-band metadata keyed by
// node: static border box, margin box + resolved margins, resolved px
// insets (null = auto or unresolved percentage), the clamp CB (parent
// content box), the inset-resolution CB (parent content box, or the grid
// area for grid items), and the [start, end) subtree record range.

function makeStyle(spec = {}) {
  const fields = {};
  for (const [key, value] of Object.entries(spec)) {
    if (key === 'padding' || key === 'margin' || key === 'border') continue;
    fields[key] = value;
  }
  if (spec.padding !== undefined) {
    for (const key of ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft']) fields[key] = spec.padding;
  }
  if (spec.margin !== undefined) {
    for (const key of ['marginTop', 'marginRight', 'marginBottom', 'marginLeft']) fields[key] = spec.margin;
  }
  if (spec.border !== undefined) {
    for (const key of ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth']) fields[key] = spec.border;
  }
  return encodeStyleRecordV2(fields);
}

function el(styleSpec = {}, children = []) {
  const record = makeStyle(styleSpec);
  const node = { tag: 'DIV', nodeType: 1, children, childNodes: children, record, styleRecordV2: record };
  for (const child of children) child.parentNode = node;
  return node;
}

function text(value, styleSpec = {}) {
  const record = makeStyle(styleSpec);
  return { type: 'text', nodeType: 3, text: value, textContent: value, record, styleRecordV2: record };
}

function charMeasurer(charWidth = 10, lineHeight = 20) {
  const calls = [];
  const fn = (input) => {
    calls.push(input);
    return { width: input.text.length * charWidth, height: lineHeight };
  };
  fn.calls = calls;
  return fn;
}

function layout(root, options = {}) {
  const { viewport = { width: 800, height: 600 }, ...rest } = options;
  return layoutTree(root, {
    getStyleRecordV2: (node) => (node && node.styleRecordV2 ? node.styleRecordV2 : null),
    viewport,
    ...rest,
  });
}

function boxOf(res, node) {
  const b = res.nodes.get(node);
  return [b.x, b.y, b.w, b.h];
}

test('S1: block sticky records meta with resolved insets and scroller CB; static box ignores insets', () => {
  const inner = el({ height: 10 });
  const st = el({ position: 'sticky', top: 10, left: 3, height: 30 }, [inner]);
  const after = el({ height: 20 });
  const scroller = el({ overflow: 'auto', width: 300, height: 200 }, [el({ height: 100 }), st, after]);
  const root = el({ width: 800 }, [scroller]);
  const res = layout(root);
  assert.deepEqual(boxOf(res, st), [0, 100, 300, 30]);
  assert.equal(res.nodes.get(after).y, 130);
  const m = res.sticky.get(st);
  assert.ok(m, 'sticky meta present');
  assert.equal(m.node, st);
  assert.equal(m.parentNode, scroller);
  assert.deepEqual(m.box, { x: 0, y: 100, w: 300, h: 30 });
  assert.deepEqual(m.marginBox, { x: 0, y: 100, w: 300, h: 30 });
  assert.deepEqual(m.margins, { top: 0, right: 0, bottom: 0, left: 0 });
  assert.deepEqual(m.insets, { top: 10, right: null, bottom: null, left: 3 });
  assert.deepEqual(m.cbContentBox, { x: 0, y: 0, w: 300, h: 200 });
  assert.deepEqual(m.insetCbBox, { x: 0, y: 0, w: 300, h: 200 });
  assert.deepEqual(m.recordRange, [3, 5]);
  assert.equal(res.nodes.get(inner).y, 100);
});

test('S2: sticky with all insets auto records all-null insets and matches its static twin', () => {
  const st = el({ position: 'sticky', height: 30 });
  const twin = el({ height: 30 });
  const root = el({ width: 300, height: 200 }, [st, twin]);
  const res = layout(root);
  const m = res.sticky.get(st);
  assert.ok(m);
  assert.deepEqual(m.insets, { top: null, right: null, bottom: null, left: null });
  assert.deepEqual(boxOf(res, st), [0, 0, 300, 30]);
  assert.deepEqual(boxOf(res, twin), [0, 30, 300, 30]);
  assert.equal(res.sticky.size, 1);
});

test('S3: sticky occupies flow space; parent auto height includes it at the static position', () => {
  const st = el({ position: 'sticky', top: 10, height: 30 });
  const after = el({ height: 20 });
  const parent = el({}, [el({ height: 100 }), st, after]);
  const root = el({ width: 300 }, [parent]);
  const res = layout(root);
  assert.equal(res.nodes.get(st).y, 100);
  assert.equal(res.nodes.get(after).y, 130);
  assert.equal(res.nodes.get(parent).h, 150);
});

test('S5: over-constrained top+bottom keeps both insets in meta (displacement is Phase B)', () => {
  const st = el({ position: 'sticky', top: 10, bottom: 15, height: 20 });
  const root = el({ width: 400, height: 200 }, [st]);
  const res = layout(root);
  const m = res.sticky.get(st);
  assert.deepEqual(m.insets, { top: 10, right: null, bottom: 15, left: null });
  assert.deepEqual(boxOf(res, st), [0, 0, 400, 20]);
});

test('S6: clamp CB excludes parent padding and border (parent content box)', () => {
  const st = el({ position: 'sticky', top: 0, height: 20 });
  const par = el({ width: 300, height: 200, padding: 20, border: 5 }, [st]);
  const root = el({ width: 800 }, [par]);
  const res = layout(root);
  const m = res.sticky.get(st);
  assert.deepEqual(m.cbContentBox, { x: 25, y: 25, w: 300, h: 200 });
  assert.deepEqual(m.insetCbBox, { x: 25, y: 25, w: 300, h: 200 });
  assert.deepEqual([m.box.x, m.box.y], [25, 25]);
});

test('S8: sticky box is a positioned CB for absolute descendants (padding box)', () => {
  const abs = el({ position: 'absolute', left: 5, top: 8, width: 50, height: 30 });
  const st = el({ position: 'sticky', top: 0, width: 300, height: 100, padding: 10, border: 2 }, [abs]);
  const root = el({ width: 800 }, [st]);
  const res = layout(root);
  assert.deepEqual(boxOf(res, abs), [7, 10, 50, 30]);
  assert.ok(res.sticky.get(st));
});

test('S9: sticky inside overflow:hidden ancestor still lays out in flow with meta', () => {
  const st = el({ position: 'sticky', top: 0, height: 20 });
  const after = el({ height: 10 });
  const par = el({ overflow: 'hidden', width: 300, height: 100 }, [st, after]);
  const root = el({ width: 800 }, [par]);
  const res = layout(root);
  assert.deepEqual(boxOf(res, st), [0, 0, 300, 20]);
  assert.equal(res.nodes.get(after).y, 20);
  assert.ok(res.sticky.get(st));
});

test('S10: margins participate — margin box extends past the border box', () => {
  const st = el({ position: 'sticky', top: 10, height: 30, marginTop: 15, marginLeft: 7, marginBottom: 4, marginRight: 9 });
  const scroller = el({ overflow: 'auto', width: 300, height: 200 }, [el({ height: 100 }), st]);
  const root = el({ width: 800 }, [scroller]);
  const res = layout(root);
  const m = res.sticky.get(st);
  assert.deepEqual(m.box, { x: 7, y: 115, w: 284, h: 30 });
  assert.deepEqual(m.margins, { top: 15, right: 9, bottom: 4, left: 7 });
  assert.deepEqual(m.marginBox, { x: 0, y: 100, w: 300, h: 49 });
  assert.deepEqual(m.marginsDeclared, { top: 15, right: 9, bottom: 4, left: 7 });
});

test('S11: inline-block sticky in a text line records meta covering its subtree range', () => {
  const kid = el({ height: 5 });
  const ib = el({ display: 'inline-block', position: 'sticky', top: 5, width: 40, height: 15 }, [kid]);
  const par = el({ width: 300, height: 100 }, [text('ab'), ib, text('cd')]);
  const res = layout(par, { measureTextRun: charMeasurer(10, 20) });
  assert.deepEqual(boxOf(res, ib), [20, 0, 40, 15]);
  const m = res.sticky.get(ib);
  assert.ok(m);
  assert.equal(m.insets.top, 5);
  assert.deepEqual(m.recordRange, [2, 4]);
  assert.deepEqual(m.cbContentBox, { x: 0, y: 0, w: 300, h: 100 });
});

test('S12: flex item sticky with align-items stretch records the flex-placed static box', () => {
  const kid = el({ height: 20 });
  const st = el({ position: 'sticky', top: 0, left: 5, width: 50 }, [kid]);
  const flex = el({ display: 'flex', width: 300, height: 100, alignItems: 'stretch' }, [st]);
  const root = el({ width: 800 }, [flex]);
  const res = layout(root);
  assert.deepEqual(boxOf(res, st), [0, 0, 50, 100]);
  const m = res.sticky.get(st);
  assert.ok(m);
  assert.deepEqual(m.insets, { top: 0, right: null, bottom: null, left: 5 });
  assert.equal(m.parentNode, flex);
  assert.deepEqual(m.cbContentBox, { x: 0, y: 0, w: 300, h: 100 });
});

test('S15: display:none subtree containing sticky records no meta and no box', () => {
  const st = el({ position: 'sticky', top: 0, height: 20 });
  const hidden = el({ display: 'none' }, [st]);
  const root = el({ width: 300, height: 200 }, [hidden, el({ height: 10 })]);
  const res = layout(root);
  assert.equal(res.sticky.size, 0);
  assert.equal(res.nodes.has(st), false);
  assert.equal(res.nodes.has(hidden), false);
});

test('S16: speculative measurement passes never register sticky meta (exactly one entry)', () => {
  // Flex/grid measurement runs speculativeLayout passes over the sticky
  // item before real placement; only the real placement may register.
  // The speculativeDepth === 0 gate at the seed point is the guard the
  // mission specifies (M822 §5.2.4); the final recordRange/parent/box are
  // read lazily from the settled records, so a stray speculative seed
  // cannot survive into the emitted meta (duplicate seeds for one node
  // resolve last-wins to the real placement). Mutation probe 2026-12-28:
  // removing the gate on these shapes still yields size 1 with the real
  // range — recorded honestly; the gate stays as the cheap first line.
  const kid = el({ height: 20 });
  const st = el({ position: 'sticky', top: 7, height: 30 }, [kid]);
  const flex = el({ display: 'flex', flexDirection: 'column', width: 300 }, [st, el({ height: 10 })]);
  const root = el({ width: 800 }, [flex]);
  const res = layout(root);
  assert.equal(res.sticky.size, 1);
  const m = res.sticky.get(st);
  assert.ok(m);
  assert.equal(m.insets.top, 7);
  assert.deepEqual(boxOf(res, st), [0, 0, 300, 30]);
  assert.deepEqual(m.recordRange, [2, 4]);
  assert.equal(m.parentNode, flex);
});

test('Phase A: sticky side-band is empty for non-sticky trees and LayoutBox shape is unchanged', () => {
  const rel = el({ position: 'relative', left: 3, top: 4, height: 10 });
  const abs = el({ position: 'absolute', left: 0, top: 0, width: 10, height: 10 });
  const root = el({ width: 200, height: 100 }, [rel, abs]);
  const res = layout(root);
  assert.ok(res.sticky instanceof Map);
  assert.equal(res.sticky.size, 0);
  assert.deepEqual(Object.keys(res.nodes.get(root)).sort(),
    ['clipRect', 'contentH', 'contentW', 'contentX', 'contentY', 'h', 'lines', 'w', 'x', 'y']);
});

test('Phase A: sticky root uses the viewport as its CB', () => {
  const st = el({ position: 'sticky', top: 5, width: 200, height: 50 });
  const res = layout(st, { viewport: { width: 800, height: 600 } });
  const m = res.sticky.get(st);
  assert.ok(m);
  assert.equal(m.parentNode, null);
  assert.deepEqual(m.cbContentBox, { x: 0, y: 0, w: 800, h: 600 });
  assert.deepEqual(m.insets, { top: 5, right: null, bottom: null, left: null });
  assert.deepEqual(boxOf(res, st), [0, 0, 200, 50]);
});

test('Phase A: engine.mjs threads the sticky Map and exposes layoutSticky', () => {
  const st = el({ position: 'sticky', top: 10, height: 30 });
  const root = el({ width: 300, height: 200 }, [st]);
  const engine = createLayoutEngine();
  const res = engine.layoutTree(root, { viewport: { width: 800, height: 600 } });
  assert.ok(res.sticky instanceof Map);
  assert.equal(res.sticky.get(st).insets.top, 10);
  const viaHelper = typeof engine.layoutSticky === 'function'
    ? engine.layoutSticky(root, { viewport: { width: 800, height: 600 } })
    : null;
  assert.ok(viaHelper instanceof Map);
  assert.equal(viaHelper.get(st).insets.top, 10);
  // Direct layoutTree helper agrees.
  const direct = layout(root, { viewport: { width: 800, height: 600 } });
  assert.ok(direct.sticky instanceof Map);
  assert.equal(direct.sticky.size, 1);
});
