import test from 'node:test';
import assert from 'node:assert/strict';
import './wasm-default.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';

// M365: runLayout must not pay for a redundant full-tree captureSnapshot per
// pass. These tests pin the public cache contract: repeated clean passes hit
// (identical result/boxes), mutations of style/text/size/topology and forced
// dirty passes miss and match a fresh engine instance box for box.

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
  return { type: 'text', text: value, textContent: value, record, styleRecordV2: record };
}

function charMeasurer(charWidth = 10, lineHeight = 20) {
  return (input) => ({ width: input.text.length * charWidth, height: lineHeight });
}

const getStyleRecord = (node) => (node && node.record ? node.record : null);

function baseOpts(extra = {}) {
  return { getStyleRecord, viewport: { width: 200, height: 100 }, ...extra };
}

function boxOf(result, node) {
  const b = result.nodes.get(node);
  assert.ok(b, 'node has a box in the result');
  return { x: b.x, y: b.y, w: b.w, h: b.h };
}

function assertBoxesMatchFresh(root, opts, result, nodes) {
  const fresh = createLayoutEngine().layoutTree(root, opts);
  for (const node of nodes) {
    assert.deepEqual(boxOf(result, node), boxOf(fresh, node), 'box matches a fresh engine instance');
  }
}

test('M365 repeated identical passes hit the cache and keep boxes identical', () => {
  const engine = createLayoutEngine();
  const child = el({ width: 50, height: 20 });
  const label = text('ab');
  const root = el({ width: 200, height: 100 }, [child, label]);
  const opts = baseOpts({ measureTextRun: charMeasurer(10, 20) });

  const first = engine.layoutTree(root, opts);
  const firstBoxes = new Map([...first.nodes.keys()].map((n) => [n, boxOf(first, n)]));
  assert.equal(engine.getStats().layoutPasses, 1);
  assert.equal(engine.getStats().cacheMisses, 1);
  assert.equal(engine.getStats().cacheHits, 0);

  for (let i = 0; i < 3; i++) {
    const again = engine.layoutTree(root, opts);
    assert.equal(again, first, 'clean repeat returns the same result object');
    assert.equal(again.nodes, first.nodes, 'nodes map identity is stable');
    for (const [node, box] of firstBoxes) {
      assert.deepEqual(boxOf(again, node), box, 'box values unchanged on hit');
      assert.equal(again.nodes.get(node), first.nodes.get(node), 'box object identity is stable');
    }
  }
  const stats = engine.getStats();
  assert.equal(stats.layoutPasses, 1, 'hits never rerun the layout pass');
  assert.equal(stats.cacheHits, 3);
  assert.equal(stats.cacheMisses, 1);
  assertBoxesMatchFresh(root, opts, first, [root, child, label]);
});

test('M365 child style size mutation misses and matches a fresh engine', () => {
  const engine = createLayoutEngine();
  const child = el({ width: 50, height: 20 });
  const root = el({ width: 200, height: 100 }, [child]);
  const opts = baseOpts();

  const first = engine.layoutTree(root, opts);
  assert.equal(boxOf(first, child).w, 50);
  assert.equal(engine.layoutTree(root, opts), first, 'clean repeat hits');

  // Out-of-place record swap.
  child.record = makeStyle({ width: 80, height: 20 });
  const second = engine.layoutTree(root, opts);
  assert.notEqual(second, first, 'width change reruns layout');
  assert.notEqual(second.nodes, first.nodes);
  assert.equal(boxOf(second, child).w, 80);
  assert.equal(engine.getLayoutBox(child).w, 80);
  assert.equal(engine.getStats().layoutPasses, 2);
  assert.equal(engine.getStats().cacheMisses, 2);
  assertBoxesMatchFresh(root, opts, second, [root, child]);

  // In-place word mutation of the same record object.
  child.record.set(makeStyle({ width: 120, height: 20 }));
  const third = engine.layoutTree(root, opts);
  assert.notEqual(third, second, 'in-place record word change reruns layout');
  assert.equal(boxOf(third, child).w, 120);
  assert.equal(engine.getStats().layoutPasses, 3);
  assertBoxesMatchFresh(root, opts, third, [root, child]);

  assert.equal(engine.layoutTree(root, opts), third, 'clean repeat after mutation hits');
  assert.equal(engine.getStats().layoutPasses, 3);
});

test('M365 child text mutation misses and matches a fresh engine', () => {
  const engine = createLayoutEngine();
  const t = text('ab');
  const root = el({ width: 200, height: 100 }, [t]);
  const opts = baseOpts({ measureTextRun: charMeasurer(10, 20) });

  const first = engine.layoutTree(root, opts);
  assert.equal(boxOf(first, t).w, 20);
  assert.equal(engine.layoutTree(root, opts), first, 'clean repeat hits');

  t.text = 'abcd';
  t.textContent = 'abcd';
  const second = engine.layoutTree(root, opts);
  assert.notEqual(second, first, 'text change reruns layout');
  assert.equal(boxOf(second, t).w, 40);
  assert.equal(engine.getStats().layoutPasses, 2);
  assertBoxesMatchFresh(root, opts, second, [root, t]);

  assert.equal(engine.layoutTree(root, opts), second, 'clean repeat after text change hits');
  assert.equal(engine.getStats().layoutPasses, 2);
});

test('M365 child topology mutation misses and matches a fresh engine', () => {
  const engine = createLayoutEngine();
  const a = el({ width: 40, height: 10 });
  const b = el({ width: 30, height: 10 });
  const root = el({ width: 200, height: 100 }, [a]);
  const opts = baseOpts();

  const first = engine.layoutTree(root, opts);
  assert.equal(first.nodes.has(b), false);
  assert.equal(engine.layoutTree(root, opts), first, 'clean repeat hits');

  root.children.push(b);
  const second = engine.layoutTree(root, opts);
  assert.notEqual(second, first, 'added child reruns layout');
  assert.equal(second.nodes.has(b), true);
  assert.equal(engine.getStats().layoutPasses, 2);
  assertBoxesMatchFresh(root, opts, second, [root, a, b]);

  assert.equal(engine.layoutTree(root, opts), second, 'clean repeat after topology change hits');
  assert.equal(engine.getStats().layoutPasses, 2);
});

test('M365 dirtyNodes forced passes rerun and rebuild a reusable cache', () => {
  const engine = createLayoutEngine();
  const child = el({ width: 50, height: 20 });
  const root = el({ width: 200, height: 100 }, [child]);
  const opts = baseOpts();

  const first = engine.layoutTree(root, opts);
  assert.equal(engine.getStats().layoutPasses, 1);

  const forcedArray = engine.layoutTree(root, { ...opts, dirtyNodes: [child] });
  assert.notEqual(forcedArray, first, 'dirtyNodes array forces a pass');
  assert.equal(engine.getStats().dirtyForced, 1);
  assert.equal(engine.getStats().layoutPasses, 2);
  assertBoxesMatchFresh(root, opts, forcedArray, [root, child]);

  const forcedSet = engine.layoutTree(root, { ...opts, dirtyNodes: new Set([child]) });
  assert.notEqual(forcedSet, forcedArray, 'dirtyNodes Set forces another pass');
  assert.equal(engine.getStats().dirtyForced, 2);
  assert.equal(engine.getStats().layoutPasses, 3);
  assertBoxesMatchFresh(root, opts, forcedSet, [root, child]);

  const clean = engine.layoutTree(root, opts);
  assert.equal(clean, forcedSet, 'clean repeat after forced pass hits the rebuilt cache');
  assert.equal(engine.getStats().layoutPasses, 3);
  assert.equal(engine.getStats().cacheHits, 1);
  assertBoxesMatchFresh(root, opts, clean, [root, child]);
});

test('M365 swapping the root node misses and boxes match a fresh engine', () => {
  const engine = createLayoutEngine();
  const childA = el({ width: 40, height: 20 });
  const childB = el({ width: 60, height: 20 });
  const rootA = el({ width: 200, height: 100 }, [childA]);
  const rootB = el({ width: 200, height: 100 }, [childB]);
  const opts = baseOpts();

  const first = engine.layoutTree(rootA, opts);
  assert.equal(engine.layoutTree(rootA, opts), first, 'clean repeat hits');

  const second = engine.layoutTree(rootB, opts);
  assert.notEqual(second, first, 'different root misses');
  assert.equal(boxOf(second, childB).w, 60);
  assert.equal(second.nodes.has(childA), false);
  assert.equal(engine.getStats().layoutPasses, 2);
  assert.equal(engine.getStats().cacheMisses, 2);
  assertBoxesMatchFresh(rootB, opts, second, [rootB, childB]);

  assert.equal(engine.layoutTree(rootB, opts), second, 'clean repeat on new root hits');
  assert.equal(engine.getStats().layoutPasses, 2);

  const back = engine.layoutTree(rootA, opts);
  assert.notEqual(back, second, 'switching back to the old root misses');
  assert.equal(boxOf(back, childA).w, 40);
  assert.equal(engine.getStats().layoutPasses, 3);
  assertBoxesMatchFresh(rootA, opts, back, [rootA, childA]);
});
