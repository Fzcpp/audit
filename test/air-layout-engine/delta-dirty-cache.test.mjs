// M42: engine.mjs result-cache correctness on top of the minimal-dirty delta
// bridge. A cache hit must not re-enter the Rust session; a miss must produce
// boxes bit-identical to a fresh engine, and topology changes must fall back
// to the full `set_tree` path without serving stale boxes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setDefaultLayoutWasmSource } from '../../src/air-layout/rust-layout.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';

const WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
setDefaultLayoutWasmSource(WASM_BYTES);
const BASE_EXPORTS = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES)).exports;

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function f32Bits(v) {
  f32Scratch[0] = v;
  return u32Scratch[0] >>> 0;
}

function measureTextRun({ text }) {
  return { width: Array.from(text).length * 8, height: 19.2 };
}

const VP = { width: 400, height: 300 };
const opts = () => ({ viewport: { ...VP }, measureTextRun });

function node(fields, kids = []) {
  const item = { nodeType: 1, tagName: 'DIV', childNodes: kids, __fields: fields };
  item.styleRecordV2 = encodeStyleRecordV2(fields);
  return item;
}

function setFields(item, fields) {
  item.__fields = fields;
  item.styleRecordV2 = encodeStyleRecordV2(fields);
}

function assertSameBoxes(actual, oracle, label) {
  assert.equal(actual.nodes.size, oracle.nodes.size, `${label}: node count`);
  for (const [key, box] of actual.nodes) {
    const expect = oracle.nodes.get(key);
    assert.ok(expect, `${label}: missing oracle box`);
    for (const prop of ['x', 'y', 'w', 'h', 'contentX', 'contentY', 'contentW', 'contentH']) {
      assert.equal(f32Bits(box[prop]), f32Bits(expect[prop]), `${label}: ${prop} bit mismatch`);
    }
    assert.equal(box.lines.length, expect.lines.length, `${label}: line count`);
  }
}

function spiedExports(counters) {
  const spy = {};
  for (const key of Object.keys(BASE_EXPORTS)) spy[key] = BASE_EXPORTS[key];
  spy.air_layout_set_tree = (...args) => { counters.setTree += 1; return BASE_EXPORTS.air_layout_set_tree(...args); };
  spy.air_layout_apply_delta = (...args) => { counters.applyDelta += 1; return BASE_EXPORTS.air_layout_apply_delta(...args); };
  spy.air_layout_relayout = (...args) => { counters.relayout += 1; return BASE_EXPORTS.air_layout_relayout(...args); };
  return spy;
}

function buildFixture() {
  const label = { nodeType: 3, data: 'score 10' };
  const left = node({ display: 'block', width: 80, height: 40, paddingLeft: 2 });
  const right = node({ display: 'block', width: 120, height: 40, marginLeft: 'auto' }, [label]);
  const root = node({ display: 'flex', flexDirection: 'row', alignItems: 'flex-start', width: 360, gap: 6 }, [left, right]);
  return { root, left, right, label };
}

test('M42 engine cache: minimal-dirty delta misses stay bit-identical to a fresh engine', () => {
  const counters = { setTree: 0, applyDelta: 0, relayout: 0 };
  const fixture = buildFixture();
  const engine = createLayoutEngine({ layoutExports: spiedExports(counters) });
  const oracleEngine = createLayoutEngine();

  const first = engine.layoutTree(fixture.root, opts());
  assertSameBoxes(first, oracleEngine.layoutTree(fixture.root, opts()), 'first pass');
  assert.equal(counters.setTree, 1, 'first pass submits set_tree');
  assert.equal(engine.getStats().layoutPasses, 1);

  const hit = engine.layoutTree(fixture.root, opts());
  assert.equal(hit, first, 'unchanged inputs serve the cached result object');
  assert.equal(engine.getStats().cacheHits, 1);
  assert.equal(engine.getStats().layoutPasses, 1, 'cache hit never re-enters the Rust session');
  assert.equal(counters.relayout, 1, 'no relayout on a cache hit');

  setFields(fixture.left, { ...fixture.left.__fields, width: 63.5, paddingLeft: 5.5 });
  const styleMiss = engine.layoutTree(fixture.root, opts());
  assert.notEqual(styleMiss, first, 'style mutation misses the cache');
  assert.equal(counters.setTree, 1, 'style mutation stays on the delta path');
  assert.equal(counters.applyDelta, 1, 'style mutation rides apply_delta');
  assert.equal(engine.getStats().layoutPasses, 2);
  assertSameBoxes(styleMiss, oracleEngine.layoutTree(fixture.root, opts()), 'style mutation');

  fixture.label.data = 'score 1234567';
  const textMiss = engine.layoutTree(fixture.root, opts());
  assert.notEqual(textMiss, styleMiss, 'text mutation misses the cache');
  assert.equal(counters.setTree, 1, 'text mutation stays on the delta path');
  assert.equal(counters.applyDelta, 2, 'text mutation rides apply_delta');
  assertSameBoxes(textMiss, oracleEngine.layoutTree(fixture.root, opts()), 'text mutation');

  // Same inputs but a forced pass (host hook closure state could have changed).
  const forced = engine.layoutTree(fixture.root, { ...opts(), dirtyNodes: [fixture.left] });
  assert.notEqual(forced, textMiss, 'dirtyNodes forces a fresh result object');
  assert.equal(engine.getStats().dirtyForced, 1);
  assertSameBoxes(forced, oracleEngine.layoutTree(fixture.root, opts()), 'forced pass');

  engine.invalidateCache();
  const replayed = engine.layoutTree(fixture.root, opts());
  assert.notEqual(replayed, forced, 'invalidateCache drops the cached result');
  assertSameBoxes(replayed, oracleEngine.layoutTree(fixture.root, opts()), 'after invalidateCache');

  // Topology change: delta bridge must fall back to set_tree, engine must not
  // serve the previous result's boxes.
  fixture.root.childNodes.push(node({ display: 'block', width: 30, height: 10 }));
  const topologyMiss = engine.layoutTree(fixture.root, opts());
  assert.equal(counters.setTree, 2, 'topology change falls back to set_tree');
  assertSameBoxes(topologyMiss, oracleEngine.layoutTree(fixture.root, opts()), 'topology change');

  // Box lookups stay consistent with the latest result.
  assert.equal(engine.getLayoutBox(fixture.left), topologyMiss.nodes.get(fixture.left));
  assert.deepEqual([...engine.layoutBoxes().keys()], [...topologyMiss.nodes.keys()]);

  engine.dispose();
  oracleEngine.dispose();
});

test('M42 engine cache: resetStats keeps the cache warm while clearing counters', () => {
  const fixture = buildFixture();
  const engine = createLayoutEngine();
  const first = engine.layoutTree(fixture.root, opts());
  engine.layoutTree(fixture.root, opts());
  assert.equal(engine.getStats().cacheHits, 1);
  engine.resetStats();
  const stats = engine.getStats();
  assert.equal(stats.cacheHits, 0);
  assert.equal(stats.cacheMisses, 0);
  assert.equal(stats.dirtyForced, 0);
  assert.equal(stats.layoutPasses, 0);
  assert.equal(engine.layoutTree(fixture.root, opts()), first, 'resetStats does not clear the cached result');
  engine.dispose();
});

test('INCDELTA engine cache: reparent and text-run growth sequences stay bit-identical to a fresh engine', () => {
  // Reparenting keeps nodeCount fixed and textRunCount fixed; the engine cache
  // must miss (the preorder row order changed), the delta bridge must stay on
  // the delta path (no set_tree) and every frame must match a fresh full
  // layout oracle bit-for-bit across repeated frames.
  const counters = { setTree: 0, applyDelta: 0, relayout: 0 };
  const labelA = { nodeType: 3, data: 'alpha' };
  const labelB = { nodeType: 3, data: 'beta beta' };
  const child1 = node({ display: 'block', width: 70, height: 18 }, [labelA]);
  const child2 = node({ display: 'block', width: 90, height: 22 }, [labelB]);
  const left = node({ display: 'block', width: 140, paddingTop: 3 }, [child1]);
  const right = node({ display: 'flex', flexDirection: 'column', width: 150, gap: 2 }, [child2]);
  const root = node({ display: 'flex', flexDirection: 'row', alignItems: 'flex-start', width: 360, gap: 5 }, [left, right]);

  const engine = createLayoutEngine({ layoutExports: spiedExports(counters) });
  const oracleEngine = createLayoutEngine();

  assertSameBoxes(engine.layoutTree(root, opts()), oracleEngine.layoutTree(root, opts()), 'reparent initial');
  assert.equal(counters.setTree, 1, 'first pass submits set_tree');

  const sequence = [
    () => { left.childNodes.pop(); right.childNodes.push(child1); },
    () => { right.childNodes.pop(); left.childNodes.push(child1); },
    () => { labelA.data = 'alpha gamma'; },
    () => { left.childNodes.pop(); right.childNodes.unshift(child1); },
    () => { setFields(right, { ...right.__fields, gap: 7, width: 170 }); },
    () => { labelB.data = 'beta beta delta'; },
    () => { right.childNodes.shift(); left.childNodes.push(child1); },
  ];
  for (let i = 0; i < sequence.length; i += 1) {
    sequence[i]();
    const beforeSetTree = counters.setTree;
    const beforeRelayout = counters.relayout;
    const actual = engine.layoutTree(root, opts());
    assertSameBoxes(actual, oracleEngine.layoutTree(root, opts()), `reparent frame ${i}`);
    assert.equal(counters.setTree, beforeSetTree, `reparent frame ${i}: stays on the delta path`);
    assert.ok(counters.relayout > beforeRelayout, `reparent frame ${i}: delta path relayouted`);
  }

  // Element -> text row swap grows textRunCount with nodeCount fixed: the
  // delta path must stage the new run and keep boxes bit-identical.
  const placeholder = node({ display: 'block', width: 14, height: 14 });
  const swapParent = node({ display: 'block', width: 200, height: 40 }, [placeholder]);
  const swapRoot = node({ display: 'block', width: 300 }, [swapParent, { nodeType: 3, data: 'tail' }]);
  assertSameBoxes(engine.layoutTree(swapRoot, opts()), oracleEngine.layoutTree(swapRoot, opts()), 'run growth initial');
  const setTreeBeforeSwap = counters.setTree;
  swapParent.childNodes[0] = { nodeType: 3, data: 'fresh run' };
  assertSameBoxes(engine.layoutTree(swapRoot, opts()), oracleEngine.layoutTree(swapRoot, opts()), 'run growth frame');
  assert.equal(counters.setTree, setTreeBeforeSwap, 'textRunCount growth stays on the delta path');
  swapParent.childNodes[0].data = 'fresh run with longer text';
  assertSameBoxes(engine.layoutTree(swapRoot, opts()), oracleEngine.layoutTree(swapRoot, opts()), 'run text change frame');
  assert.equal(counters.setTree, setTreeBeforeSwap, 'text content change stays on the delta path');

  engine.dispose();
  oracleEngine.dispose();
});
