import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setDefaultLayoutWasmSource } from '../../src/air-layout/rust-layout.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import {
  STYLE_V2_SIDE_REF,
  STYLE_V2_WORD,
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  createSideTables,
  addSideRowRuntime,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  STYLE_U32,
  UNIT,
  createStyleRecord,
  writeStyleF32,
  writeStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';

setDefaultLayoutWasmSource(new Uint8Array(fs.readFileSync(new URL('../../crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', import.meta.url))));

const VP = { width: 800, height: 600 };
const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function f32Bits(v) { f32Scratch[0] = v; return u32Scratch[0] >>> 0; }

function v2Words(fields) { return encodeStyleRecordV2(fields); }
function node(records, kids = [], extra = {}) {
  return Object.assign({
    tag: 'DIV',
    nodeType: 1,
    children: kids,
    childNodes: kids,
  }, records, extra);
}
function rootAndChild(childFields, rootFields = { display: 'block', width: 400, height: 100 }) {
  const child = node({ styleRecordV2: v2Words(childFields) });
  const root = node({ styleRecordV2: v2Words(rootFields) }, [child]);
  return { root, child };
}
const autoChild = (width) => ({
  display: 'block', width, height: 40, marginLeft: 'auto', marginRight: 'auto',
});

// P2-4 repro: pure-v2 (stamped) mutation used to serve the stale box.
test('M13 P2-4: stamped pure-v2 record replacement invalidates cache (x 150 -> 100)', () => {
  const { root, child } = rootAndChild(autoChild(100));
  const e = createLayoutEngine();
  const r1 = e.layoutTree(root, { viewport: { ...VP } });
  assert.equal(r1.nodes.get(child).x, 150, '100px child auto-centered in 400px root');
  assert.equal(r1.nodes.get(child).w, 100);

  const hit = e.layoutTree(root, { viewport: { ...VP } });
  assert.equal(hit, r1, 'unchanged pure-v2 inputs hit cache');
  assert.equal(e.getStats().cacheHits, 1);
  assert.equal(e.getStats().layoutPasses, 1);

  child.styleRecordV2 = v2Words(autoChild(200));
  const r2 = e.layoutTree(root, { viewport: { ...VP } });
  assert.notEqual(r2, r1, 'pure-v2 width change must miss cache');
  assert.equal(r2.nodes.get(child).w, 200);
  assert.equal(r2.nodes.get(child).x, 100, '200px child auto-centered in 400px root');
  assert.equal(e.getStats().cacheHits, 1, 'stale hit not served after v2 mutation');
  assert.equal(e.getStats().layoutPasses, 2);
  assert.equal(e.getLayoutBox(child).x, 100);
});

test('M13 P2-4: in-place pure-v2 word mutation invalidates cache', () => {
  const { root, child } = rootAndChild(autoChild(100));
  const e = createLayoutEngine();
  const r1 = e.layoutTree(root, { viewport: { ...VP } });
  assert.equal(r1.nodes.get(child).x, 150);
  assert.equal(e.layoutTree(root, { viewport: { ...VP } }), r1, 'unchanged hit');

  child.styleRecordV2[STYLE_V2_WORD.WIDTH_VALUE] = f32Bits(300);
  const r2 = e.layoutTree(root, { viewport: { ...VP } });
  assert.notEqual(r2, r1, 'in-place v2 width edit must miss');
  assert.equal(r2.nodes.get(child).w, 300);
  assert.equal(r2.nodes.get(child).x, 50);
});

test('M13 P2-4: removing the stamped v2 record flips validity and misses', () => {
  const { root, child } = rootAndChild(autoChild(100));
  const e = createLayoutEngine();
  const r1 = e.layoutTree(root, { viewport: { ...VP } });
  assert.equal(r1.nodes.get(child).w, 100);
  assert.equal(e.layoutTree(root, { viewport: { ...VP } }), r1);

  delete child.styleRecordV2;
  const r2 = e.layoutTree(root, { viewport: { ...VP } });
  assert.notEqual(r2, r1, 'v2 removal must miss (falls back to default style)');
  assert.notEqual(r2.nodes.get(child).w, 100);
});

test('M13 P2-4: hooked getStyleRecordV2 output change invalidates cache', () => {
  const { root, child } = rootAndChild(autoChild(100));
  const records = new Map([
    [root, root.styleRecordV2],
    [child, child.styleRecordV2],
  ]);
  delete root.styleRecordV2;
  delete child.styleRecordV2;
  const getStyleRecordV2 = (n) => records.get(n) || null;
  const e = createLayoutEngine();
  const opts = { viewport: { ...VP }, getStyleRecordV2 };
  const r1 = e.layoutTree(root, opts);
  assert.equal(r1.nodes.get(child).x, 150, 'hooked v2 100px child centered');
  assert.equal(e.layoutTree(root, opts), r1, 'unchanged hooked inputs hit');

  records.set(child, v2Words(autoChild(200)));
  const r2 = e.layoutTree(root, opts);
  assert.notEqual(r2, r1, 'hooked v2 width change must miss');
  assert.equal(r2.nodes.get(child).w, 200);
  assert.equal(r2.nodes.get(child).x, 100);
  assert.equal(e.getStats().layoutPasses, 2);
});

test('M13 P2-4: fresh getStyleRecordV2 wrapper with identical outputs still hits', () => {
  const { root, child } = rootAndChild(autoChild(100));
  const records = new Map([
    [root, root.styleRecordV2],
    [child, child.styleRecordV2],
  ]);
  delete root.styleRecordV2;
  delete child.styleRecordV2;
  const e = createLayoutEngine();
  const r1 = e.layoutTree(root, { viewport: { ...VP }, getStyleRecordV2: (n) => records.get(n) || null });
  assert.equal(r1.nodes.get(child).x, 150);
  const r2 = e.layoutTree(root, { viewport: { ...VP }, getStyleRecordV2: (n) => records.get(n) || null });
  assert.equal(r2, r1, 'assembly-style fresh wrappers replay to a hit');
  assert.equal(e.getStats().layoutPasses, 1);
});

test('M13 P2-4: typed side-table row mutation invalidates cache; engine-level provider forwarded', () => {
  const tables = createSideTables();
  const rowId = addSideRowRuntime(tables, 'transforms', {
    matrix: [1, 0, 0, 1, 40, 0],
    originX: { unit: 0, value: 0 },
    originY: { unit: 0, value: 0 },
    originZ: { unit: 0, value: 0 },
    translatePercentX: 0,
    translatePercentY: 0,
    translatePercentCrossX: 0,
    translatePercentCrossY: 0,
    perspective: { unit: 0, value: 0 },
  });
  const childWords = v2Words(autoChild(100));
  childWords[STYLE_V2_SIDE_REF.transformTableId] = rowId;
  const child = node({ styleRecordV2: childWords });
  const root = node({ styleRecordV2: v2Words({ display: 'block', width: 400, height: 100 }) }, [child]);

  let providerCalls = 0;
  const getStyleRecordV2SideTables = () => { providerCalls += 1; return tables; };
  const e = createLayoutEngine({ getStyleRecordV2SideTables });
  const r1 = e.layoutTree(root, { viewport: { ...VP } });
  assert.ok(providerCalls >= 1, 'engine-level getStyleRecordV2SideTables is consulted (forwarded)');
  assert.equal(e.layoutTree(root, { viewport: { ...VP } }), r1, 'unchanged side rows hit');
  assert.equal(e.getStats().layoutPasses, 1);

  tables.transforms[rowId - 1].matrix[4] = 90;
  const r2 = e.layoutTree(root, { viewport: { ...VP } });
  assert.notEqual(r2, r1, 'in-place typed side-row mutation must miss');
  assert.equal(e.getStats().cacheHits, 1, 'only the pre-mutation hit counted');
  assert.equal(e.getStats().layoutPasses, 2);

  // Fresh engine with the mutated table agrees box-for-box (no stale serve).
  const fresh = createLayoutEngine({ getStyleRecordV2SideTables });
  const rf = fresh.layoutTree(root, { viewport: { ...VP } });
  assert.equal(r2.nodes.get(child).x, rf.nodes.get(child).x);
  assert.equal(r2.nodes.get(child).w, rf.nodes.get(child).w);
});

test('M13 P2-4: per-call getStyleRecordV2SideTables row mutation invalidates cache', () => {
  const tables = createSideTables();
  const rowId = addSideRowRuntime(tables, 'transforms', {
    matrix: [1, 0, 0, 1, 10, 0],
    originX: { unit: 0, value: 0 },
    originY: { unit: 0, value: 0 },
    originZ: { unit: 0, value: 0 },
    translatePercentX: 0,
    translatePercentY: 0,
    translatePercentCrossX: 0,
    translatePercentCrossY: 0,
    perspective: { unit: 0, value: 0 },
  });
  const childWords = v2Words({ display: 'block', width: 100, height: 40 });
  childWords[STYLE_V2_SIDE_REF.transformTableId] = rowId;
  const child = node({ styleRecordV2: childWords });
  const root = node({ styleRecordV2: v2Words({ display: 'block', width: 400, height: 100 }) }, [child]);

  const e = createLayoutEngine();
  const opts = { viewport: { ...VP }, getStyleRecordV2SideTables: () => tables };
  const r1 = e.layoutTree(root, opts);
  assert.equal(e.layoutTree(root, opts), r1, 'unchanged per-call side rows hit');

  tables.transforms[rowId - 1].matrix[4] = 60;
  const r2 = e.layoutTree(root, opts);
  assert.notEqual(r2, r1, 'per-call typed side-row mutation must miss');
  assert.equal(e.getStats().layoutPasses, 2);
});

test('M13 P2-1: record-carries-v2 words win — stamped v2 mutation hits, 128-word record mutation misses with new box', () => {
  const childRecord = v2Words(autoChild(100));
  const child = node({
    styleRecordV2: v2Words(autoChild(40)),
  });
  const root = node({ styleRecordV2: v2Words({ display: 'block', width: 400, height: 100 }) }, [child]);
  const getStyleRecord = (n) => (n === child ? childRecord : null);
  const e = createLayoutEngine();
  const opts = { viewport: { ...VP }, getStyleRecord };
  const r1 = e.layoutTree(root, opts);
  assert.equal(r1.nodes.get(child).w, 100, '128-word hooked record wins over the 40px stamp');
  assert.equal(r1.nodes.get(child).x, 150, '100px record child auto-centered in 400px root');
  const hit = e.layoutTree(root, opts);
  assert.equal(hit, r1, 'unchanged record-carried inputs hit');
  assert.equal(e.getStats().cacheHits, 1);
  assert.equal(e.getStats().layoutPasses, 1);

  // P2-1 regression: rust-layout never reads the stamp when the record
  // carries valid v2 words, so mutating only the stamp must still hit.
  child.styleRecordV2 = v2Words(autoChild(200));
  const r2 = e.layoutTree(root, opts);
  assert.equal(r2, r1, 'stamp-only mutation must hit (record-carried words win)');
  assert.equal(e.getStats().cacheHits, 2);
  assert.equal(e.getStats().layoutPasses, 1);

  childRecord[STYLE_V2_WORD.WIDTH_VALUE] = f32Bits(200);
  const r3 = e.layoutTree(root, opts);
  assert.notEqual(r3, r1, '128-word record mutation must miss');
  assert.equal(r3.nodes.get(child).w, 200);
  assert.equal(r3.nodes.get(child).x, 100, '200px record child auto-centered in 400px root');
  assert.equal(e.getStats().cacheHits, 2, 'no extra hit after record mutation');
  assert.equal(e.getStats().layoutPasses, 2);
  assert.equal(e.getLayoutBox(child).x, 100);
});

test('M13 regression guard: v1-only record mutation still invalidates', () => {
  const rec = createStyleRecord();
  writeStyleU32(rec, STYLE_U32.WIDTH_U, UNIT.PX); writeStyleF32(rec, STYLE_U32.WIDTH_V, 50);
  writeStyleU32(rec, STYLE_U32.HEIGHT_U, UNIT.PX); writeStyleF32(rec, STYLE_U32.HEIGHT_V, 20);
  const child = node({ record: rec });
  const rootRec = createStyleRecord();
  writeStyleU32(rootRec, STYLE_U32.WIDTH_U, UNIT.PX); writeStyleF32(rootRec, STYLE_U32.WIDTH_V, 200);
  const root = node({ record: rootRec }, [child]);
  const opts = { viewport: { ...VP }, getStyleRecord: (n) => n.record || null };
  const e = createLayoutEngine();
  const r1 = e.layoutTree(root, opts);
  assert.equal(r1.nodes.get(child).w, 50);
  assert.equal(e.layoutTree(root, opts), r1, 'unchanged v1 inputs hit');
  writeStyleF32(rec, STYLE_U32.WIDTH_V, 80);
  const r2 = e.layoutTree(root, opts);
  assert.notEqual(r2, r1, 'v1 width mutation misses');
  assert.equal(r2.nodes.get(child).w, 80);
});
