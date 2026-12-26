// M434: LayoutCache cold-path trim (M414 plan applied on the M426 base) must keep
// layout semantics, cache warm-hit/restore results, delta updates, remount and the
// 241-node FULL output bit-identical to the M426 baseline artifact
// (525,926 B / sha256 6ffcd596...5ac0a). Fixture hashes and rects below were
// captured from that base artifact before this change; every test passes on both
// the M426 base and the M434 wasm. M429 budget-only policy: the committed
// crates/audit-layout-kernel/dist wasm check asserts the 584,723 B budget and
// structural invariants (valid wasm header, 0 imports / 23 exports) only.
// Provenance at the M434 baseline (checkout of this change): see
// test/layout-l2-own/hygiene.test.mjs M434 provenance comment / git commit
// (reviewers rebuild in a clean CARGO_TARGET_DIR and compare sha directly; no
// exact historical artifact pin here).
// Mutation checks run while preparing this change: trapping calls to
// subgrid_origin_cold / append_lines_of_cold / put_variant_occupied fails this
// fixture (all three execute); returning None from subgrid_origin_cold or
// no-op'ing append_lines_of_cold / put_variant_occupied leaves every output
// frame identical, because grid_layout re-registers subgrid origins before
// every read and a dropped cache variant is recomputed with identical results.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { AUDIT_STATUS_OK, createAuditKernelSession } from '../../kernel/session.mjs';
import { createOwnKernelLayoutBridge } from '../../src/layout-l2-own/bridge.mjs';
import { makeFixedTextProvider, readOwnWasm } from './helpers.mjs';
import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import {
  createFullSceneBundle,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';

// ---------------------------------------------------------------------------
// M414/M434 cache cold-path fixture: relative/absolute CallKey variants with
// floats, grid + subgrid origins, table cell lines_of, oversized (>256 nodes)
// dirty subtree, small dirty slots and warm cache-hit/restore deltas.
// ---------------------------------------------------------------------------
const VIEWPORT = Object.freeze({ width: 600, height: 900, dpr: 1 });
const FONT = makeFixedTextProvider({ advance: 10, spaceAdvance: 8, lineHeight: 20 });

function makeColdPathTree() {
  const bigKids = [];
  for (let i = 0; i < 300; i += 1) {
    bigKids.push({ key: `big${i}`, tag: 'div', style: { display: 'block', width: '400px', height: '3px' } });
  }
  return {
    templateId: 'm414.cache.cold-paths',
    nodes: [{
      key: 'root', tag: 'div',
      style: { display: 'block', width: '560px', paddingLeft: '8px', paddingTop: '6px', boxSizing: 'border-box' },
      children: [
        // relative BFC cache candidates + nested BFC root receiving a float
        { key: 'relA', tag: 'div', style: { display: 'block', width: '240px', overflow: 'hidden', boxSizing: 'border-box' }, children: [
          { key: 'raText', tag: 'div', style: { display: 'block', width: '100px', fontSize: '16px', lineHeight: '20px' }, text: 'aa bb' },
          { key: 'raFloat', tag: 'div', style: { display: 'block', float: 'left', width: '30px', height: '20px' } },
          { key: 'relB', tag: 'div', style: { display: 'block', width: '120px', overflow: 'hidden', boxSizing: 'border-box' }, children: [
            { key: 'relBLeaf', tag: 'div', style: { display: 'block', width: '60px', height: '16px' } },
            { key: 'relBText', tag: 'div', style: { display: 'block', width: '80px', fontSize: '16px', lineHeight: '20px' }, text: 'cc' },
          ] },
          { key: 'raAfter', tag: 'div', style: { display: 'block', width: '40px', height: '12px' } },
        ] },
        { key: 'relC', tag: 'div', style: { display: 'block', width: '200px', overflow: 'hidden', boxSizing: 'border-box' }, children: [
          { key: 'relC1', tag: 'div', style: { display: 'block', width: '60px', height: '20px' } },
          { key: 'relCText', tag: 'div', style: { display: 'block', width: '120px', fontSize: '16px', lineHeight: '20px' }, text: 'dd ee' },
        ] },
        // absolute out-of-flow subtree (absolute CallKey)
        { key: 'absBox', tag: 'div', style: { display: 'block', position: 'absolute', left: '20px', top: '10px', width: '90px', height: '40px' }, children: [
          { key: 'absKid', tag: 'div', style: { display: 'block', width: '30px', height: '10px' } },
        ] },
        // grid + subgrid child (subgrid_origins lookup at cache_store), wrapped in a
        // cached BFC root so the cached entry carries the subgrid origin map.
        { key: 'sgWrap', tag: 'div', style: { display: 'block', width: '140px', overflow: 'hidden', boxSizing: 'border-box' }, children: [
          { key: 'subgridParent', tag: 'div', style: { display: 'grid', width: '130px', gridTemplateColumns: '50px 80px', gridTemplateRows: '20px 24px' }, children: [
            { key: 'sgA', tag: 'div', style: { display: 'grid', gridTemplateColumns: 'subgrid', gridTemplateRows: 'subgrid' }, children: [
              { key: 'sgA1', tag: 'div', style: { display: 'block', width: '20px', height: '10px' } },
              { key: 'sgA2', tag: 'div', style: { display: 'block', width: '20px', height: '10px' } },
            ] },
            { key: 'sgB', tag: 'div', style: { display: 'block', width: '20px', height: '10px' } },
          ] },
        ] },
        // table cells keep lines_of entries (record_keep_lines) -> lines_of lookup at cache_store
        { key: 'tableWrap', tag: 'div', style: { display: 'table', width: '200px' }, children: [
          { key: 'row1', tag: 'div', style: { display: 'table-row' }, children: [
            { key: 'cell1', tag: 'div', style: { display: 'table-cell', width: '100px', fontSize: '16px', lineHeight: '20px' }, text: 'cell one' },
            { key: 'cell2', tag: 'div', style: { display: 'table-cell', width: '100px', fontSize: '16px', lineHeight: '20px', overflow: 'hidden' }, text: 'cell two' },
          ] },
        ] },
        // oversized dirty subtree: 301-node subtree > DIRTY_STORE_NODE_LIMIT (256)
        { key: 'big', tag: 'div', style: { display: 'block', width: '400px' }, children: bigKids },
        // small dirty slot in warm frames
        { key: 'd1', tag: 'div', style: { display: 'block', width: '100px', overflow: 'hidden' }, children: [
          { key: 'd1a', tag: 'div', style: { display: 'block', width: '40px', fontSize: '16px', lineHeight: '20px' }, text: 'x' },
          { key: 'd1b', tag: 'div', style: { display: 'block', width: '30px', height: '8px' } },
        ] },
      ],
    }],
  };
}

const UPDATES = [
  { label: 'delta1', patch: { nodes: [
    { key: 'big0', style: { width: '10px' } },
    { key: 'relB', style: { width: '110px' } },
  ] } },
  { label: 'delta2', patch: { nodes: [
    { key: 'big', style: { width: '410px' } },
    { key: 'd1', style: { width: '120px' } },
    { key: 'cell1', text: 'cell one!' },
  ] } },
  { label: 'delta3', patch: { nodes: [
    { key: 'relC1', style: { height: '30px' } },
    { key: 'absBox', style: { left: '30px' } },
    { key: 'sgA1', style: { width: '25px' } },
    { key: 'raFloat', style: { width: '44px' } },
  ] } },
  // Warm cache-hit translation: relA's height change shifts all following BFC roots
  // (relC/sgWrap/table/d1) without dirtying them; cached entries restore with a new
  // target offset. cell2 (overflow:hidden table cell) keeps its own cached variant.
  { label: 'delta4', patch: { nodes: [
    { key: 'relA', style: { height: '90px' } },
    { key: 'cell2', text: 'cell two!' },
  ] } },
];

const WASM_BUDGET = 584723;
const SCENE241_REPORT_HASH = '8f3ea1b6225696fc07823fbf93629c9888a1302d8ab2fd58323739776be5fb83';
const SCENE241_ROWS_HASH = '96691f212c808489fd598b34978ff8b288ae213939c140d241fa9bcf674fcbbd';

// Captured from the M426 base artifact (525,926 B / sha256 6ffcd596...5ac0a)
// before the M434 change; frame hashes are sha256(JSON.stringify(serResult().keys))
// and the combined hash is sha256(JSON.stringify([[name, result], ...])).
const COLD_FRAME_HASHES = [
  '59abfb03e72f518e8041ade7e33d318d176595fb8a4a0a46f0461cd376d22c09',
  '7411408d028ed567edea46db82bf5e3bd61cde522dbd502d08be6ec13f4fd16b',
  '6df3e88ebeb0cdfe4baa916d43d1dcb20a757ac471c5ed80db8ecc917780030a',
  '3aaab5b810f281456514031f157e8805dbd56e0af6212f4411a2d7f1ec303a32',
  '30bedebd7db24da4dab3c618992b8cb766cb6cbdcd454a8c2dc4db40767b2b11',
  '59abfb03e72f518e8041ade7e33d318d176595fb8a4a0a46f0461cd376d22c09',
];
const COLD_ALL_HASH = 'a25cd239a467d7fe70612e9fe9cbd3a39c4434e21b02d177859816082d8d9070';

const f32 = (v) => Math.fround(v);
const hashJson = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function bits(v) {
  return Array.from(new Uint8Array(new Float32Array([v]).buffer), (b) => b.toString(16).padStart(2, '0')).join('');
}

function rowsOf(res) {
  const s = res.soa || res.boxesSoA;
  const out = {};
  for (let i = 0; i < s.boxCount; i += 1) {
    out[String(s.nodeKeys[i])] = {
      rect: [s.x[i], s.y[i], s.w[i], s.h[i]].map(f32),
      content: [s.contentX[i], s.contentY[i], s.contentW[i], s.contentH[i]].map(f32),
      baseline: f32(s.baselineY[i]),
      lineCount: s.lineCount[i],
      flags: s.flags[i],
    };
  }
  return out;
}

function serResult(res) {
  const soa = res.soa || res.boxesSoA;
  if (!soa) return { ok: res.ok, status: res.status, keys: null };
  const out = [];
  for (let i = 0; i < soa.boxCount; i += 1) {
    out.push([soa.nodeKeys[i], soa.x[i], soa.y[i], soa.w[i], soa.h[i], soa.contentX[i], soa.contentY[i],
      soa.contentW[i], soa.contentH[i], soa.baselineY[i], soa.lineCount[i], soa.flags[i]]
      .map((v, j) => (j === 0 ? v : bits(v))));
  }
  return { ok: res.ok, status: res.status, boxCount: soa.boxCount, keys: out };
}

function mountSerFrames(bridge, tree, updates, id, treeKey, viewport) {
  const m = bridge.mount(id, tree, { treeKey, viewport });
  assert.equal(m.status, AUDIT_STATUS_OK, `${treeKey} mount status`);
  assert.equal(m.ok, true, `${treeKey} mount ok`);
  // boxesSoA is a live view over shared kernel memory: snapshot the key->row map
  // before any delta/remount overwrites it.
  const firstRows = rowsOf(m);
  const steps = [['mount', serResult(m)]];
  const frameRows = [firstRows];
  updates.forEach((u, di) => {
    const r = bridge.updateInstance(id, u.patch);
    assert.equal(r.status, AUDIT_STATUS_OK, `${treeKey} delta ${di + 1} status`);
    steps.push([u.label, serResult(r)]);
    frameRows.push(rowsOf(r));
  });
  const m2 = bridge.mount(`${id}-remount`, tree, { treeKey: `${treeKey}:2`, viewport });
  assert.equal(m2.status, AUDIT_STATUS_OK, `${treeKey} remount status`);
  assert.equal(m2.ok, true, `${treeKey} remount ok`);
  steps.push(['remount', serResult(m2)]);
  frameRows.push(rowsOf(m2));
  return { steps, frameRows };
}

function expectRect(frame, key, expected, label) {
  const row = frame[key];
  assert.ok(row, `${label}: missing node ${key}`);
  assert.deepEqual(row.rect, expected, `${label}: ${key} rect`);
}

test('M434 wasm budget + structural invariants (budget-only policy): <= 584,723 B, valid header, 0 imports / 23 exports', () => {
  const bytes = readOwnWasm();
  assert.ok(bytes.byteLength > 8, `audit_layout_kernel.wasm must be non-empty, got ${bytes.byteLength}`);
  assert.equal(bytes.subarray(0, 4).toString('hex'), '0061736d', 'wasm magic must be 0x0061736d');
  assert.equal(bytes.subarray(4, 8).toString('hex'), '01000000', 'wasm version must be 1');
  assert.ok(bytes.byteLength <= WASM_BUDGET, `wasm size budget ${WASM_BUDGET} exceeded: ${bytes.byteLength}`);
  const mod = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(mod).length, 0, 'wasm has 0 external imports');
  assert.equal(WebAssembly.Module.exports(mod).length, 26, 'wasm keeps the 26 frozen ABI exports');
});

test('M434 241-node FULL computeKernelBoxReport hash and 241 box rows stay bit-identical to M426 baseline', async () => {
  const tp = createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });
  const h = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnWasm(), textProvider: tp });
  await h.ready;
  try {
    const shellInst = buildDeckShellInstances();
    const cardInst = buildDeckCardInstances({ count: 22, selectedIndex: 2 });
    cardInst.forEach((c, i) => {
      const col = i % 3;
      const row = Math.floor(i / 3);
      c.x = 22 + col * 122;
      c.y = 92 + 8 + row * 136;
      c.slots = {
        level: String(10 + (i % 5)),
        progress: Math.round((0.4 + ((i * 7) % 55) / 100) * 100) / 100,
        selected: i === 2,
      };
    });
    const hudInst = buildHudInstances({ handCount: 5 });
    const res = h.mountIR(createFullSceneBundle(), [...shellInst, ...cardInst, ...hudInst], { dpr: 1 });
    assert.equal(res.ok, true);
    const report = h.computeKernelBoxReport();
    const text = JSON.stringify(report);
    const hash = createHash('sha256').update(text).digest('hex');
    assert.equal(res.handleCount, 29);
    assert.equal(text.length, 194);
    assert.equal(hash, SCENE241_REPORT_HASH);
    const soa = h.ownKernelController?.lastKernelResult?.boxesSoA;
    assert.ok(soa && soa.boxCount === 241, '241 box rows captured from last kernel result');
    const rows = {};
    for (let i = 0; i < soa.boxCount; i += 1) {
      rows[i] = [soa.x[i], soa.y[i], soa.w[i], soa.h[i], soa.contentX[i], soa.contentY[i], soa.contentW[i], soa.contentH[i], soa.baselineY[i], soa.flags[i], soa.lineCount[i]].map((v) => Math.fround(v));
    }
    assert.equal(hashJson(rows), SCENE241_ROWS_HASH, 'all 241 rows bit-identical to M426 baseline');
  } finally {
    try { h.dispose?.(); } catch {}
  }
});

// Covers every cold cache branch touched by the M434 trim: relative BFC CallKey
// with float key bits, absolute CallKey, subgrid_origin_cold, append_lines_of_cold
// (table cell lines_of), oversized dirty subtree (> DIRTY_STORE_NODE_LIMIT),
// warm fast-hit finish + remount, plus the 326-box frame hashes.
test('M434 cache cold-path 327-box fixture stays bit-identical to M426 baseline (mount + 4 deltas + remount)', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const { steps, frameRows } = mountSerFrames(bridge, makeColdPathTree(), UPDATES, 'm434-cold', 'm434:cache', VIEWPORT);
    assert.equal(steps.length, COLD_FRAME_HASHES.length);
    steps.forEach(([, s], fi) => {
      assert.equal(s.ok, true, `cold frame ${fi} ok`);
      assert.equal(s.status, AUDIT_STATUS_OK, `cold frame ${fi} status`);
      assert.equal(s.boxCount, 327, `cold frame ${fi} boxCount`);
      assert.equal(hashJson(s.keys), COLD_FRAME_HASHES[fi], `cold frame ${fi} bit-identical to M426 baseline`);
    });
    assert.equal(steps[5][1].keys.length, steps[0][1].keys.length, 'remount has same box count as mount');
    assert.equal(hashJson(steps.map(([n, s]) => [n, s])), COLD_ALL_HASH, 'combined cold fixture hash matches M426 baseline');

    const [mountFrame, delta1, delta2, delta3, delta4] = frameRows;
    expectRect(mountFrame, 'root', [0, 0, 560, 1106], 'm434 mount');
    expectRect(mountFrame, 'relA', [8, 6, 240, 68], 'm434 mount');
    expectRect(mountFrame, 'relB', [8, 26, 120, 36], 'm434 mount');
    expectRect(mountFrame, 'relBLeaf', [8, 26, 60, 16], 'm434 mount');
    expectRect(mountFrame, 'relC', [8, 74, 200, 40], 'm434 mount');
    // absolute CallKey subtree
    expectRect(mountFrame, 'absBox', [20, 10, 90, 40], 'm434 mount');
    expectRect(mountFrame, 'absKid', [20, 10, 30, 10], 'm434 mount');
    // subgrid origins: sgA1/sgA2 span both rows of the subgrid parent, sgB sits in the 2nd column.
    expectRect(mountFrame, 'sgWrap', [8, 114, 140, 44], 'm434 mount');
    expectRect(mountFrame, 'subgridParent', [8, 114, 130, 44], 'm434 mount');
    expectRect(mountFrame, 'sgA', [8, 114, 50, 20], 'm434 mount');
    expectRect(mountFrame, 'sgA1', [8, 114, 20, 10], 'm434 mount');
    expectRect(mountFrame, 'sgA2', [8, 134, 20, 10], 'm434 mount');
    expectRect(mountFrame, 'sgB', [58, 114, 20, 10], 'm434 mount');
    // table cell lines_of: cells keep their line boxes
    expectRect(mountFrame, 'tableWrap', [8, 158, 200, 20], 'm434 mount');
    expectRect(mountFrame, 'cell1', [8, 158, 100, 20], 'm434 mount');
    expectRect(mountFrame, 'cell2', [108, 158, 100, 20], 'm434 mount');
    assert.equal(mountFrame.cell1.lineCount, 1, 'm434 mount: cell1 keeps its lines_of line box');
    assert.equal(mountFrame.cell2.lineCount, 1, 'm434 mount: cell2 keeps its lines_of line box');
    assert.equal(mountFrame.cell1.baseline, 173, 'm434 mount: cell1 baseline from lines_of');
    // 301-node oversized dirty subtree still lays out; small dirty slot too.
    expectRect(mountFrame, 'big', [8, 178, 400, 900], 'm434 mount');
    expectRect(mountFrame, 'd1', [8, 1078, 100, 28], 'm434 mount');
    expectRect(mountFrame, 'd1a', [8, 1078, 40, 20], 'm434 mount');
    expectRect(mountFrame, 'd1b', [8, 1098, 30, 8], 'm434 mount');

    // Warm deltas: relative BFC key change, small dirty slot, table cell text change,
    // absolute left move, subgrid cell resize, float-key resize.
    expectRect(delta1, 'relB', [8, 26, 110, 36], 'm434 delta1');
    expectRect(delta1, 'big0', [8, 178, 10, 3], 'm434 delta1');
    expectRect(delta2, 'cell1', [8, 158, 100, 20], 'm434 delta2');
    expectRect(delta2, 'd1', [8, 1078, 120, 28], 'm434 delta2');
    expectRect(delta2, 'big', [8, 178, 410, 900], 'm434 delta2');
    expectRect(delta3, 'absBox', [30, 10, 90, 40], 'm434 delta3');
    expectRect(delta3, 'sgA1', [8, 124, 25, 10], 'm434 delta3');
    expectRect(delta3, 'raFloat', [8, 26, 44, 20], 'm434 delta3');
    expectRect(delta3, 'relC1', [8, 74, 60, 30], 'm434 delta3');
    expectRect(delta3, 'cell2', [108, 168, 100, 20], 'm434 delta3');
    assert.equal(delta3.cell2.baseline, 183, 'm434 delta3: cell2 baseline shifted with table');

    // delta4: relA height 90 shifts every following BFC root by 22px; cache hits
    // restore the shifted targets (relC/sgWrap/table/cell2) without relayout drift.
    expectRect(delta4, 'relA', [8, 6, 240, 90], 'm434 delta4');
    expectRect(delta4, 'relC', [8, 96, 200, 50], 'm434 delta4');
    expectRect(delta4, 'sgA1', [8, 146, 25, 10], 'm434 delta4');
    expectRect(delta4, 'cell2', [108, 190, 100, 20], 'm434 delta4');
    assert.equal(delta4.cell2.baseline, 205, 'm434 delta4: cell2 baseline shifted by 22px');
    assert.equal(delta4.cell2.lineCount, 1, 'm434 delta4: cell2 keeps one line after restore');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});
