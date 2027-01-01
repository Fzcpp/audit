import test from 'node:test';
import assert from 'node:assert/strict';
import './wasm-default.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';

// M731 (LAYOUTENGHP): hotpath contract for the air-layout result cache. The
// clean per-frame hit preflight compares the live tree straight against the
// cached snapshot with reusable scratch instead of building fresh per-node
// probe/pair/part arrays for a result that is discarded on a hit. These tests
// pin that the preflight is behaviourally identical to the full re-capture
// path: identical results on hit, invalidation on every input / dirty change,
// and the documented stable-identity (read-only result) contract the runtime
// caller relies on.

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

test('M731 cache hit returns identical result, nodes map and box objects', () => {
  const engine = createLayoutEngine();
  const child = el({ width: 50, height: 20 });
  const label = text('ab');
  const grand = el({ width: 30, height: 10 }, [label]);
  const root = el({ width: 200, height: 100 }, [child, grand]);
  const opts = baseOpts({ measureTextRun: charMeasurer(10, 20) });

  const first = engine.layoutTree(root, opts);
  const boxes = new Map([...first.nodes.keys()].map((n) => [n, first.nodes.get(n)]));
  assert.equal(engine.getStats().layoutPasses, 1);
  assert.equal(engine.getStats().cacheMisses, 1);
  assert.equal(engine.getStats().cacheHits, 0);

  for (let i = 0; i < 4; i++) {
    const again = engine.layoutTree(root, opts);
    assert.equal(again, first, 'hit returns the same result object');
    assert.equal(again.nodes, first.nodes, 'nodes map identity stable on hit');
    for (const [node, box] of boxes) {
      assert.equal(again.nodes.get(node), box, 'box object identity stable on hit');
      assert.deepEqual(boxOf(again, node), boxOf(first, node), 'box values equal on hit');
    }
  }
  // layoutPseudos/layoutSticky route through the same cached result.
  assert.equal(engine.layoutPseudos(root, opts), first.pseudos);
  assert.equal(engine.layoutSticky(root, opts), first.sticky);
  const stats = engine.getStats();
  assert.equal(stats.layoutPasses, 1, 'hits never rerun the layout pass');
  assert.equal(stats.cacheHits, 6);
  assert.equal(stats.cacheMisses, 1);
  assertBoxesMatchFresh(root, opts, first, [root, child, grand, label]);
});

test('M731 hit preflight compares NaN number fields and every style part push shape', () => {
  const engine = createLayoutEngine();
  const gpState = { order: '2' };
  const style = {
    marginTop: NaN,
    cssText: 'color: red',
    margins: { top: 1 },
    getPropertyValue: (p) => (p === 'order' ? gpState.order : ''),
  };
  const svg = el({ width: 40, height: 20 }, [], {
    tag: 'svg',
    style,
    attributes: new Map([['colspan', '2'], ['viewBox', '0 0 24 24']]),
    _attrs: { rowspan: '2' },
    getAttribute: (name) => ((name === 'width') ? '10' : (name === 'colspan' ? '2' : null)),
  });
  const child = el({ width: 30, height: 10 }, [], { style: { marginLeft: NaN } });
  const root = el({ width: 200, height: 100 }, [child, svg]);
  const opts = baseOpts();
  const nodes = [root, child, svg];

  let prev = engine.layoutTree(root, opts);
  assert.equal(engine.layoutTree(root, opts), prev, 'NaN fields compare NaN-equal on hit');
  assert.equal(engine.layoutTree(root, opts), prev, 'repeated hit with 3-arg part pushes');

  gpState.order = '3';
  let next = engine.layoutTree(root, opts);
  assert.notEqual(next, prev, 'getPropertyValue output change misses');
  assertBoxesMatchFresh(root, opts, next, nodes);
  prev = next;

  style.marginTop = 5;
  next = engine.layoutTree(root, opts);
  assert.notEqual(next, prev, 'NaN style field replaced by a number misses');
  assertBoxesMatchFresh(root, opts, next, nodes);
  prev = next;

  svg.attributes.set('viewBox', '0 0 48 24');
  next = engine.layoutTree(root, opts);
  assert.notEqual(next, prev, 'svg plain/Map attribute viewBox change misses');
  assertBoxesMatchFresh(root, opts, next, nodes);
  prev = next;

  svg._attrs.rowspan = '3';
  next = engine.layoutTree(root, opts);
  assert.notEqual(next, prev, 'svg _attrs span attribute change misses');
  assertBoxesMatchFresh(root, opts, next, nodes);
  prev = next;

  child.style.marginLeft = NaN;
  assert.equal(engine.layoutTree(root, opts), prev, 'unchanged NaN field still hits');
  child.style.marginLeft = 4;
  next = engine.layoutTree(root, opts);
  assert.notEqual(next, prev, 'NaN to number change on a second node misses');
  assertBoxesMatchFresh(root, opts, next, nodes);
  prev = next;

  assert.equal(engine.layoutTree(root, opts), prev, 'clean repeat after mutations hits');
  assertBoxesMatchFresh(root, opts, prev, nodes);
});

test('M731 typed side-table ref rows are value-fingerprinted on the hit path', () => {
  const engine = createLayoutEngine();
  const words = new Uint32Array(128);
  words[108] = 1; // gradients ref 1
  words[110] = 2; // transforms ref 2
  const rootWords = new Uint32Array(128);
  const child = { tag: 'DIV', nodeType: 1, children: [], childNodes: [], v2: words };
  const root = { tag: 'DIV', nodeType: 1, children: [child], childNodes: [child], v2: rootWords };
  const tables = { gradients: [{ a: 1 }], transforms: { 2: { y: 2 } } };
  const hook = (node) => node.v2;
  const opts = { viewport: { width: 200, height: 100 }, getStyleRecordV2: hook, sideTablesV2: tables };

  const first = engine.layoutTree(root, opts);
  assert.equal(engine.getStats().layoutPasses, 1);
  assert.ok(first.nodes.get(child), 'child laid out');
  assert.equal(engine.layoutTree(root, opts), first, 'clean repeat hits');

  // Fresh wrapper closure + value-equal fresh tables hit via replay/descriptors.
  const freshOpts = {
    viewport: { width: 200, height: 100 },
    getStyleRecordV2: (node) => node.v2,
    sideTablesV2: { gradients: [{ a: 1 }], transforms: { 2: { y: 2 } } },
  };
  assert.equal(engine.layoutTree(root, freshOpts), first, 'fresh closure and equal tables hit');

  tables.gradients[0].a = 2;
  const second = engine.layoutTree(root, opts);
  assert.notEqual(second, first, 'in-place side-table row mutation misses');
  assert.ok(second.nodes.get(child));
  assert.equal(engine.layoutTree(root, opts), second, 'clean repeat after row mutation hits');

  tables.transforms[2].y = 9;
  const third = engine.layoutTree(root, opts);
  assert.notEqual(third, second, 'object-form side-table row mutation misses');
  assert.equal(engine.layoutTree(root, opts), third);

  words[108] = 3; // gradients ref 3 is missing (table length 1)
  const fourth = engine.layoutTree(root, opts);
  assert.notEqual(fourth, third, 'ref word change to a missing row misses');
  assert.ok(fourth.nodes.get(child));
  assert.equal(engine.layoutTree(root, opts), fourth);

  words[108] = 1;
  const fifth = engine.layoutTree(root, opts);
  assert.notEqual(fifth, fourth, 'ref word restored misses against the missing-row snapshot');
  assert.equal(engine.layoutTree(root, opts), fifth);
});

test('M731 hook identity change replays recorded calls: equal output hits, changed output misses', () => {
  const child = el({ width: 40, height: 20 }, [], { aspect: '1 / 1' });
  const root = el({ width: 200, height: 100 }, [child]);
  const engine = createLayoutEngine();
  const first = engine.layoutTree(root, baseOpts({ getAspectRatio: (n) => n.aspect }));
  const hit = engine.layoutTree(root, baseOpts({ getAspectRatio: (n) => n.aspect }));
  assert.equal(hit, first, 'fresh wrapper closure with equal output hits');
  assert.equal(engine.getStats().layoutPasses, 1);

  child.aspect = '2 / 1';
  const second = engine.layoutTree(root, baseOpts({ getAspectRatio: (n) => n.aspect }));
  assert.notEqual(second, first, 'changed hook output misses');
  assertBoxesMatchFresh(root, baseOpts({ getAspectRatio: (n) => n.aspect }), second, [root, child]);

  const again = engine.layoutTree(root, baseOpts({ getAspectRatio: (n) => n.aspect }));
  assert.equal(again, second, 'fresh closure with equal new output hits the rebuilt cache');
});

test('M731 dirtyNodes and invalidateCache force misses and rebuild a reusable cache', () => {
  const engine = createLayoutEngine();
  const child = el({ width: 50, height: 20 });
  const root = el({ width: 200, height: 100 }, [child]);
  const opts = baseOpts();
  const first = engine.layoutTree(root, opts);
  assert.equal(engine.layoutTree(root, opts), first, 'sanity hit');
  assert.equal(engine.layoutTree(root, { ...opts, dirtyNodes: [] }), first, 'empty dirty array still hits');
  assert.equal(engine.layoutTree(root, { ...opts, dirtyNodes: new Set() }), first, 'empty dirty Set still hits');

  const forced = engine.layoutTree(root, { ...opts, dirtyNodes: [child] });
  assert.notEqual(forced, first, 'non-empty dirtyNodes array forces a pass');
  assert.equal(engine.getStats().dirtyForced, 1);
  const forcedSet = engine.layoutTree(root, { ...opts, dirtyNodes: new Set([child]) });
  assert.notEqual(forcedSet, forced, 'non-empty dirtyNodes Set forces another pass');
  assert.equal(engine.getStats().dirtyForced, 2);
  assert.equal(engine.layoutTree(root, opts), forcedSet, 'clean pass hits the rebuilt cache');
  assertBoxesMatchFresh(root, opts, forcedSet, [root, child]);

  engine.invalidateCache();
  assert.equal(engine.getLayoutBox(child), null);
  assert.equal(engine.layoutBoxes().size, 0);
  const after = engine.layoutTree(root, opts);
  assert.notEqual(after, forcedSet, 'invalidateCache forces the next layoutTree to rerun');
  assertBoxesMatchFresh(root, opts, after, [root, child]);
  assert.equal(engine.layoutTree(root, opts), after, 'cache rebuilt after invalidateCache');
});

test('M731 returned result stays read-only stable and later misses never mutate earlier results', () => {
  const engine = createLayoutEngine();
  const child = el({ width: 50, height: 20 });
  const root = el({ width: 200, height: 100 }, [child]);
  const opts = baseOpts();
  const first = engine.layoutTree(root, opts);
  const firstBoxes = new Map([...first.nodes.keys()].map((n) => [n, first.nodes.get(n)]));
  const firstChildBox = boxOf(first, child);

  // Callers receive the cached result by identity (read-only contract); the
  // layoutBoxes() snapshot is an independent Map a caller may mutate freely.
  assert.equal(engine.layoutTree(root, opts), first);
  const snapshot = engine.layoutBoxes();
  assert.notEqual(snapshot, first.nodes);
  snapshot.delete(child);
  assert.deepEqual(boxOf(engine.layoutTree(root, opts), child), firstChildBox);
  assert.equal(engine.getLayoutBox(child), first.nodes.get(child));
  assert.equal(engine.layoutBoxes().size, first.nodes.size);

  child.record = makeStyle({ width: 80, height: 20 });
  const second = engine.layoutTree(root, opts);
  assert.notEqual(second, first, 'record change misses');
  assert.notEqual(second.nodes, first.nodes, 'miss builds a fresh nodes map');
  assert.equal(boxOf(second, child).w, 80);
  for (const [node, box] of firstBoxes) {
    assert.equal(first.nodes.get(node), box, 'earlier result box identity untouched by the later pass');
  }
  assert.deepEqual(boxOf(first, child), firstChildBox, 'earlier result box values untouched by the later pass');
  assert.notEqual(first.nodes.get(child), second.nodes.get(child), 'miss allocates a distinct box object');
  assert.equal(engine.getLayoutBox(child), second.nodes.get(child), 'lookups track the latest pass');
});
