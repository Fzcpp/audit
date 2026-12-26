// M396 contract tests: layout_box_inner cold-branch split must keep layout semantics,
// cache warm-hit results, delta updates and 241-node FULL box output bit-identical to
// the M383 baseline artifact (523,029 B / sha256 c5b58d46...8905). Fixture hashes and
// rects below were captured from that base artifact before this change; every test
// passes on both the base and M396 wasm. The artifact pin test tracks the current
// committed artifact (M426 supersedes the M415 525,973 B / ca7b037c...57a2, M408
// 520,139 B / 3d78f8f8...6427 and M396 519,216 B / 5cd5d932...b774 artifacts),
// because the test reads the single committed crates/audit-layout-kernel/dist wasm.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { AUDIT_STATUS_OK, createAuditKernelSession } from '../../kernel/session.mjs';
import { createOwnKernelLayoutBridge } from '../../src/layout-l2-own/bridge.mjs';
import {
  VIEWPORT,
  makeFixedTextProvider,
  bridgeResultToKeyRectMap,
  readOwnWasm,
} from './helpers.mjs';
import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import {
  createFullSceneBundle,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';

const FONT = makeFixedTextProvider({ advance: 10, spaceAdvance: 8, lineHeight: 20 });
const M396_SHA = '5cd5d9329b102a43caadc1c68acdba3a433ddbd6d8883c19f4f32ced5817b774';
const M415_SHA = 'ca7b037ceca2ab8330c0b81d2c4d7e79bffc5e4c2f14bba6cc3f0fa304da57a2';
const M426_SIZE = 525926;
const M426_SHA = '6ffcd596a2aa0b062ecc0e339961828bb5218864eb3cad312085d00e9285ac0a';
const MOUNT_HASH = '0447520213ffe4a3319103c83b0b8e377a354d29f2e8240f45baa1dd1829c256';
const DELTA1_HASH = '7216fe932bf26f575e73cdb1ec1e54d9be9d010b69216f5366f1172f8c3769c3';
const DELTA2_HASH = '263388b7579c78f860adbf7955730d517332e19368428233e3c27b4ee4139ff4';
const DELTA3_HASH = '20f805ef1c49bf1c1d9f46a941fd63e8a6553089754b5873d1c0e6b31b22a73a';
const PCT_HASH = '26cf208a3f93e14a326017bfffdcd932f6d1a7a3418000a054066f89c9ae260c';
const BOX241_ROWS_HASH = '96691f212c808489fd598b34978ff8b288ae213939c140d241fa9bcf674fcbbd';

const f32 = (v) => Math.fround(v);
const hashJson = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function f32Rows(map) {
  const out = {};
  for (const [k, v] of [...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    out[k] = v.map(f32);
  }
  return out;
}

function rowsOf(res) {
  const s = res.boxesSoA;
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

function assertRect(map, key, expected, tolerance = 0.02) {
  const actual = map.get(key);
  assert.ok(actual, `missing rect for ${key}`);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) <= tolerance,
      `${key}[${i}] expected ${expected[i]}, got ${actual[i]}`,
    );
  }
}

function makeColdTree() {
  return {
    templateId: 'm396.cold.kitchen-sink',
    nodes: [{
      key: 'root', tag: 'div',
      style: { display: 'block', position: 'relative', width: '600px', height: '560px', paddingLeft: '10px', paddingTop: '8px', overflow: 'hidden', boxSizing: 'border-box' },
      children: [
        { key: 'autoCenterBlock', tag: 'div', style: { display: 'block', width: '120px', height: '20px', marginLeft: 'auto', marginRight: 'auto', boxSizing: 'border-box' } },
        { key: 'autoLeftBlock', tag: 'div', style: { display: 'block', width: '100px', height: '20px', marginLeft: 'auto', boxSizing: 'border-box' } },
        { key: 'unitPercent', tag: 'div', style: { display: 'block', width: '50%', height: '40px', boxSizing: 'border-box' } },
        { key: 'unitEm', tag: 'div', style: { display: 'block', width: '12em', height: '2em', fontSize: '10px', boxSizing: 'border-box' } },
        { key: 'unitRem', tag: 'div', style: { display: 'block', width: '5rem', height: '1rem', boxSizing: 'border-box' } },
        { key: 'unitCh', tag: 'div', style: { display: 'block', width: '20ch', height: '10px', boxSizing: 'border-box' } },
        { key: 'unitCalc', tag: 'div', style: { display: 'block', width: 'calc(50% + 10px)', height: 'calc(20px + 5px)', boxSizing: 'border-box' } },
        { key: 'minMaxUnits', tag: 'div', style: { display: 'block', width: '100px', minWidth: '2em', maxWidth: '300px', height: '20px', minHeight: '1rem', maxHeight: '50px', fontSize: '10px', boxSizing: 'border-box' } },
        { key: 'minMaxPx', tag: 'div', style: { display: 'block', width: '50px', minWidth: '80px', maxWidth: '90px', height: '10px', minHeight: '15px', maxHeight: '25px', boxSizing: 'border-box' } },
        { key: 'autoHeightParent', tag: 'div', style: { display: 'block', width: '200px', boxSizing: 'border-box' }, children: [
          { key: 'pctMinChild', tag: 'div', style: { display: 'block', width: '60px', height: '10px', minHeight: '50%', boxSizing: 'border-box' } },
        ] },
        { key: 'containSize', tag: 'div', style: { display: 'block', containerType: 'size', boxSizing: 'border-box' }, children: [
          { key: 'containSizeIn', tag: 'div', style: { display: 'block', width: '150px', height: '25px' } },
        ] },
        { key: 'containInline', tag: 'div', style: { display: 'block', containerType: 'inline-size', width: '140px', boxSizing: 'border-box' }, children: [
          { key: 'containInlineIn', tag: 'div', style: { display: 'block', width: '90px', height: '20px' } },
        ] },
        { key: 'containExplicit', tag: 'div', style: { display: 'block', containerType: 'size', width: '120px', height: '40px', boxSizing: 'border-box' } },
        { key: 'tableWrap', tag: 'div', style: { display: 'block', width: '380px', boxSizing: 'border-box' }, children: [
          { key: 'tbl', tag: 'div', style: { display: 'table', borderSpacing: '4px', boxSizing: 'border-box' }, children: [
            { key: 'tc1', tag: 'div', style: { display: 'table-cell', width: '80px', paddingLeft: '4px', boxSizing: 'border-box' }, text: 'AB' },
            { key: 'tc2', tag: 'div', style: { display: 'table-cell', width: '60px', boxSizing: 'border-box' }, text: 'CD' },
            { key: 'tc3', tag: 'div', style: { display: 'table-cell', colSpan: 2, boxSizing: 'border-box' }, children: [
              { key: 'tc3in', tag: 'div', style: { display: 'block', height: '18px', width: '50px' } },
            ] },
          ] },
          { key: 'tblFixed', tag: 'div', style: { display: 'table', tableLayout: 'fixed', width: '240px', borderCollapse: 'collapse' }, children: [
            { key: 'tf1', tag: 'div', style: { display: 'table-cell', width: '40%' }, text: 'x' },
            { key: 'tf2', tag: 'div', style: { display: 'table-cell', width: '60%' }, text: 'y' },
          ] },
        ] },
        { key: 'flexWrap', tag: 'div', style: { display: 'flex', flexWrap: 'wrap', width: '260px', rowGap: '6px', columnGap: '10px', boxSizing: 'border-box' }, children: [
          { key: 'fw1', tag: 'div', style: { display: 'block', width: '120px', height: '20px', order: '2' } },
          { key: 'fw2', tag: 'div', style: { display: 'block', width: '120px', height: '30px', order: '1' } },
          { key: 'fw3', tag: 'div', style: { display: 'block', width: '160px', height: '25px', flexGrow: '1' } },
        ] },
        { key: 'flexAutoMargin', tag: 'div', style: { display: 'flex', width: '200px', height: '40px', boxSizing: 'border-box' }, children: [
          { key: 'fam1', tag: 'div', style: { display: 'block', width: '30px', height: '20px', marginLeft: 'auto' } },
          { key: 'fam2', tag: 'div', style: { display: 'block', width: '30px', height: '20px' } },
        ] },
        { key: 'gridAuto', tag: 'div', style: { display: 'grid', width: '240px', gridTemplateColumns: '1fr 2fr', columnGap: '10px', boxSizing: 'border-box' }, children: [
          { key: 'ga1', tag: 'div', style: { display: 'block', height: '20px' } },
          { key: 'ga2', tag: 'div', style: { display: 'block', height: '30px' } },
        ] },
        { key: 'aspectWrap', tag: 'div', style: { display: 'block', width: '360px', boxSizing: 'border-box' }, children: [
          { key: 'ar1', tag: 'div', style: { display: 'block', width: '160px', aspectRatio: '16 / 9', boxSizing: 'border-box' } },
          { key: 'ar2', tag: 'div', style: { display: 'block', height: '90px', aspectRatio: '4/3', minWidth: '60px', maxWidth: '200px', boxSizing: 'border-box' } },
          { key: 'ar3', tag: 'div', style: { display: 'block', width: '120px', height: '40px', aspectRatio: '2', boxSizing: 'border-box' } },
          { key: 'ar4', tag: 'div', style: { display: 'block', width: '100px', aspectRatio: 'auto', boxSizing: 'border-box' }, text: 'auto' },
        ] },
        { key: 'clamp1', tag: 'div', style: { display: 'block', width: '60px', height: '100px', overflow: 'hidden', fontSize: '16px', lineHeight: '20px', webkitLineClamp: '2', boxSizing: 'border-box' }, text: 'abcdefghij klmnop' },
        { key: 'clamp2', tag: 'div', style: { display: 'block', width: '60px', fontSize: '16px', lineHeight: '20px', webkitLineClamp: '1', boxSizing: 'border-box' }, text: 'abcd efgh' },
        { key: 'clampZero', tag: 'div', style: { display: 'block', width: '60px', height: '40px', overflow: 'hidden', fontSize: '16px', lineHeight: '20px', webkitLineClamp: '0', boxSizing: 'border-box' }, text: 'abc' },
        { key: 'btn1', tag: 'button', style: { display: 'block', width: '100px', height: '60px', boxSizing: 'border-box' }, text: 'OK' },
        { key: 'btn2', tag: 'button', style: { display: 'flex', width: '120px', height: '60px', justifyContent: 'center', alignItems: 'center', boxSizing: 'border-box' }, children: [
          { key: 'btn2t', tag: 'span', style: { display: 'block', width: '30px', height: '20px' }, text: 'Hi' },
        ] },
        { key: 'btn3', tag: 'button', style: { display: 'inline-block', boxSizing: 'border-box', paddingLeft: '4px' }, text: 'GoGo' },
        { key: 'btn4', tag: 'button', style: { display: 'block', width: '80px', boxSizing: 'border-box' }, text: 'Hi' },
        { key: 'input1', tag: 'input', style: { display: 'inline-block', boxSizing: 'border-box' } },
        { key: 'select1', tag: 'select', style: { display: 'block', boxSizing: 'border-box' }, text: 'abc' },
        { key: 'textarea1', tag: 'textarea', style: { display: 'inline-block', width: '80px', height: '30px', boxSizing: 'border-box' } },
        { key: 'canvas1', tag: 'canvas', intrinsic: [120, 80], style: { display: 'block', width: '60px', boxSizing: 'border-box' } },
        { key: 'canvas2', tag: 'canvas', intrinsic: [120, 80], style: { display: 'block', height: '60px', boxSizing: 'border-box' } },
        { key: 'canvas3', tag: 'canvas', intrinsic: [120, 80], style: { display: 'block', boxSizing: 'border-box' } },
        { key: 'canvas4', tag: 'canvas', intrinsic: [120, 80], style: { display: 'block', width: '60px', height: '60px', boxSizing: 'border-box' } },
        { key: 'multi1', tag: 'div', style: { display: 'block', width: '300px', columns: '2', columnGap: '10px', boxSizing: 'border-box' }, children: [
          { key: 'm1a', tag: 'div', style: { display: 'block', width: '80px', height: '30px' } },
          { key: 'm1b', tag: 'div', style: { display: 'block', width: '80px', height: '30px' } },
        ] },
        { key: 'multi2', tag: 'div', style: { display: 'block', width: '240px', columnCount: '3', boxSizing: 'border-box' }, children: [
          { key: 'm2a', tag: 'div', style: { display: 'block', height: '20px' } },
          { key: 'm2b', tag: 'div', style: { display: 'block', height: '20px' } },
          { key: 'm2c', tag: 'div', style: { display: 'block', height: '20px' } },
        ] },
        { key: 'relativeBfc', tag: 'div', style: { display: 'block', width: '200px', overflow: 'hidden', boxSizing: 'border-box' }, children: [
          { key: 'relChild', tag: 'div', style: { display: 'block', width: '50%', height: '20px', boxSizing: 'border-box' } },
          { key: 'absChild', tag: 'div', style: { display: 'block', position: 'absolute', left: '10px', top: '5px', width: '20px', height: '20px', boxSizing: 'border-box' } },
        ] },
        { key: 'floatContainer', tag: 'div', style: { display: 'block', width: '200px', overflow: 'hidden', boxSizing: 'border-box' }, children: [
          { key: 'floatBox', tag: 'div', style: { display: 'block', float: 'left', width: '50px', height: '30px', boxSizing: 'border-box' } },
          { key: 'afterFloat', tag: 'div', style: { display: 'block', width: '100px', height: '20px', overflow: 'hidden', boxSizing: 'border-box' } },
        ] },
        { key: 'inlineFlow', tag: 'div', style: { display: 'block', width: '220px', fontSize: '16px', lineHeight: '20px', boxSizing: 'border-box' }, children: [
          { key: 'ifT1', tag: 'span', style: { display: 'inline' }, text: 'AA' },
          { key: 'ifBr', tag: 'br', style: { display: 'inline' } },
          { key: 'ifT2', tag: 'span', style: { display: 'inline' }, text: 'BB' },
        ] },
        { key: 'hidden1', tag: 'div', style: { display: 'none', width: '50px', height: '50px' } },
      ],
    }],
  };
}

const DELTA_1 = { nodes: [
  { key: 'unitPercent', style: { width: '60%' } },
  { key: 'unitEm', style: { height: '3em' } },
  { key: 'autoCenterBlock', style: { width: '150px' } },
  { key: 'containInline', style: { width: '180px' } },
  { key: 'clamp1', text: 'short' },
  { key: 'btn1', style: { height: '80px' } },
  { key: 'ar1', style: { width: '200px' } },
  { key: 'minMaxPx', style: { minWidth: '95px' } },
  { key: 'ga1', style: { height: '40px' } },
  { key: 'fw3', style: { flexGrow: '2' } },
  { key: 'relativeBfc', style: { width: '220px' } },
] };
const DELTA_2 = { nodes: [
  { key: 'unitRem', style: { width: '6rem' } },
  { key: 'unitCh', style: { width: '16ch' } },
  { key: 'ar2', style: { height: '120px' } },
  { key: 'clamp1', text: 'abcdefghij klmnop qrstu' },
  { key: 'canvas1', intrinsic: [90, 60] },
  { key: 'containExplicit', style: { width: '130px' } },
  { key: 'tableWrap', style: { width: '400px' } },
  { key: 'multi1', style: { columns: '3' } },
  { key: 'minMaxUnits', style: { minHeight: '2rem' } },
] };
const DELTA_3 = { nodes: [
  { key: 'btn2', style: { height: '70px' } },
  { key: 'm2b', style: { height: '26px' } },
  { key: 'autoLeftBlock', style: { width: '140px' } },
  { key: 'flexAutoMargin', style: { width: '240px' } },
  { key: 'containSize', style: { width: '110px' } },
  { key: 'unitCalc', style: { width: 'calc(25% + 4px)' } },
] };

function makePctTree() {
  return {
    templateId: 'm396.pct',
    nodes: [{
      key: 'root', tag: 'div',
      style: { display: 'block', width: '300px', height: '100px', boxSizing: 'border-box' },
      children: [
        { key: 'fixedParent', tag: 'div', style: { display: 'block', width: '200px', height: '100px', boxSizing: 'border-box' }, children: [
          { key: 'pctMin150', tag: 'div', style: { display: 'block', width: '100px', height: '10px', minHeight: '150%', boxSizing: 'border-box' } },
          { key: 'pctHeight50', tag: 'div', style: { display: 'block', width: '100px', height: '50%', boxSizing: 'border-box' } },
          { key: 'pctMax10', tag: 'div', style: { display: 'block', width: '100px', height: '50px', maxHeight: '10%', boxSizing: 'border-box' } },
        ] },
        { key: 'autoParent', tag: 'div', style: { display: 'block', width: '200px', boxSizing: 'border-box' }, children: [
          { key: 'autoPctMin150', tag: 'div', style: { display: 'block', width: '100px', height: '10px', minHeight: '150%', boxSizing: 'border-box' } },
          { key: 'autoPctHeight50', tag: 'div', style: { display: 'block', width: '100px', height: '50%', boxSizing: 'border-box' }, text: 'AB' },
          { key: 'autoPctMax10', tag: 'div', style: { display: 'block', width: '100px', height: '50px', maxHeight: '10%', boxSizing: 'border-box' } },
        ] },
      ],
    }],
  };
}

test('M396/M426 artifact pin: current cold-branch split wasm matches M426, 0 imports / 23 exports', () => {
  const bytes = readOwnWasm();
  assert.equal(bytes.byteLength, M426_SIZE, `audit_layout_kernel.wasm size expected ${M426_SIZE}, got ${bytes.byteLength}`);
  assert.ok(bytes.byteLength <= 584723, `wasm size budget 584723 exceeded: ${bytes.byteLength}`);
  const sha = createHash('sha256').update(bytes).digest('hex');
  assert.equal(sha, M426_SHA, 'wasm sha256 matches M426 artifact');
  assert.notEqual(sha, M396_SHA);
  assert.notEqual(sha, M415_SHA);
  const mod = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(mod).length, 0, 'wasm has 0 external imports');
  assert.equal(WebAssembly.Module.exports(mod).length, 23, 'wasm keeps the 23 frozen ABI exports');
});

test('M396 241-node FULL computeKernelBoxReport hash and 241 box rows stay bit-identical to M383 baseline', async () => {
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
    assert.equal(hash, '8f3ea1b6225696fc07823fbf93629c9888a1302d8ab2fd58323739776be5fb83');
    const soa = h.ownKernelController?.lastKernelResult?.boxesSoA;
    assert.ok(soa && soa.boxCount === 241, '241 box rows captured from last kernel result');
    const rows = {};
    for (let i = 0; i < soa.boxCount; i += 1) {
      rows[i] = [soa.x[i], soa.y[i], soa.w[i], soa.h[i], soa.contentX[i], soa.contentY[i], soa.contentW[i], soa.contentH[i], soa.baselineY[i], soa.flags[i], soa.lineCount[i]].map(f32);
    }
    assert.equal(hashJson(rows), BOX241_ROWS_HASH, 'all 241 rows bit-identical to M383 baseline');
  } finally {
    try { h.dispose?.(); } catch {}
  }
});

test('M396 cold-branch fixture keeps M383 baseline boxes (units/min-max/auto-margin/containment/table/flex/grid/multicol/aspect/clamp/button/form/replaced/relative-float-inline)', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const res = bridge.mount('cold', makeColdTree(), { treeKey: 'm396:fixture', viewport: VIEWPORT });
    assert.equal(res.status, AUDIT_STATUS_OK);
    assert.equal(res.ok, true);
    const rects = bridgeResultToKeyRectMap(res);
    assert.equal(rects.size, 74);
    assert.equal(hashJson(f32Rows(rects)), MOUNT_HASH, 'all 74 fixture boxes bit-identical to M383 baseline');
    // cold length-unit resolution (percent/em/rem/ch/calc)
    assertRect(rects, 'unitPercent', [10, 48, 295, 40]);
    assertRect(rects, 'unitEm', [10, 88, 120, 20]);
    assertRect(rects, 'unitRem', [10, 108, 80, 16]);
    assertRect(rects, 'unitCh', [10, 124, 590, 10]);
    assertRect(rects, 'unitCalc', [10, 134, 305, 25]);
    // min/max width/height resolution
    assertRect(rects, 'minMaxUnits', [10, 159, 100, 20]);
    assertRect(rects, 'minMaxPx', [10, 179, 80, 15]);
    assertRect(rects, 'pctMinChild', [10, 194, 60, 10]);
    // horizontal auto margins (both/left-only) and flex stretched item guard
    assertRect(rects, 'autoCenterBlock', [245, 8, 120, 20]);
    assertRect(rects, 'autoLeftBlock', [500, 28, 100, 20]);
    assertRect(rects, 'fam1', [150, 439, 30, 20]);
    assertRect(rects, 'fam2', [180, 439, 30, 20]);
    // container-type containment
    assertRect(rects, 'containSize', [10, 204, 0, 0]);
    assertRect(rects, 'containInline', [10, 204, 140, 20]);
    assertRect(rects, 'containExplicit', [10, 224, 120, 40]);
    // table auto width + fixed table
    assertRect(rects, 'tbl', [10, 264, 88, 74]);
    assertRect(rects, 'tf1', [10, 338, 96, 20]);
    assertRect(rects, 'tf2', [10, 358, 96, 20]);
    // flex wrap/order/grow, grid, multicol
    assertRect(rects, 'flexWrap', [10, 378, 260, 61]);
    assertRect(rects, 'fw1', [140, 409, 120, 20]);
    assertRect(rects, 'fw2', [10, 409, 120, 30]);
    assertRect(rects, 'ga1', [10, 479, 76.6667, 20]);
    assertRect(rects, 'ga2', [96.6667, 479, 153.3333, 30]);
    assertRect(rects, 'multi1', [10, 1318.5599, 300, 30]);
    assertRect(rects, 'm2b', [95.3333, 1348.5599, 69.3333, 20]);
    // aspect-ratio + line-clamp
    assertRect(rects, 'ar1', [10, 509, 160, 90]);
    assertRect(rects, 'ar2', [10, 599, 120, 90]);
    assertRect(rects, 'ar3', [10, 689, 120, 40]);
    assertRect(rects, 'ar4', [10, 729, 100, 20]);
    assertRect(rects, 'clamp1', [10, 749, 60, 40]);
    assertRect(rects, 'clamp2', [10, 789, 60, 20]);
    assertRect(rects, 'clampZero', [10, 809, 60, 40]);
    // button centering guards, form-control shrink, replaced intrinsic sizing
    assertRect(rects, 'btn1', [10, 849, 100, 60]);
    assertRect(rects, 'btn2', [10, 909, 120, 60]);
    assertRect(rects, 'btn2t', [55, 929, 30, 20]);
    assertRect(rects, 'btn3', [10, 969.36, 44, 20]);
    assertRect(rects, 'btn4', [10, 989.36, 80, 20]);
    assertRect(rects, 'input1', [10, 1024.72, 0, 0]);
    assertRect(rects, 'select1', [10, 1028.5599, 30, 20]);
    assertRect(rects, 'textarea1', [10, 1048.5599, 80, 30]);
    assertRect(rects, 'canvas1', [10, 1078.5599, 60, 40]);
    assertRect(rects, 'canvas2', [10, 1118.5599, 90, 60]);
    assertRect(rects, 'canvas3', [10, 1178.5599, 120, 80]);
    assertRect(rects, 'canvas4', [10, 1258.5599, 60, 60]);
    // relative BFC cache key + absolute child + float + inline flow + display:none
    assertRect(rects, 'relativeBfc', [10, 1368.5599, 200, 20]);
    assertRect(rects, 'relChild', [10, 1368.5599, 100, 20]);
    assertRect(rects, 'absChild', [10, 5, 20, 20]);
    assertRect(rects, 'floatContainer', [10, 1388.5599, 200, 20]);
    assertRect(rects, 'afterFloat', [10, 1388.5599, 100, 20]);
    assertRect(rects, 'inlineFlow', [10, 1408.5599, 220, 42]);
    assertRect(rects, 'ifT2', [10, 1430.5599, 20, 20]);
    assertRect(rects, 'hidden1', [0, 0, 0, 0]);
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('M396 warm delta frames and remount keep cache hit/restore geometry identical to M383 baseline', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const m = bridge.mount('f', makeColdTree(), { treeKey: 'm396:warm', viewport: VIEWPORT });
    assert.equal(m.status, AUDIT_STATUS_OK);
    const r0 = bridgeResultToKeyRectMap(m);
    assert.equal(hashJson(f32Rows(r0)), MOUNT_HASH);

    const d1 = bridge.updateInstance('f', DELTA_1);
    assert.equal(d1.status, AUDIT_STATUS_OK);
    const r1 = bridgeResultToKeyRectMap(d1);
    assert.equal(hashJson(f32Rows(r1)), DELTA1_HASH, 'delta frame 1 boxes match baseline');
    assertRect(r1, 'unitPercent', [10, 48, 354, 40]);
    assertRect(r1, 'unitEm', [10, 88, 120, 30]);
    assertRect(r1, 'autoCenterBlock', [230, 8, 150, 20]);
    assertRect(r1, 'containInline', [10, 214, 180, 20]);
    assertRect(r1, 'clamp1', [10, 791.5, 60, 40]);
    assertRect(r1, 'btn1', [10, 891.5, 100, 80]);
    assertRect(r1, 'ar1', [10, 529, 200, 112.5]);
    assertRect(r1, 'minMaxPx', [10, 189, 95, 15]);
    assertRect(r1, 'ga1', [10, 489, 76.6667, 40]);
    assertRect(r1, 'fw3', [10, 388, 260, 25]);
    assertRect(r1, 'relativeBfc', [10, 1431.0599, 220, 20]);
    assertRect(r1, 'relChild', [10, 1431.0599, 110, 20]);

    const d2 = bridge.updateInstance('f', DELTA_2);
    assert.equal(d2.status, AUDIT_STATUS_OK);
    const r2 = bridgeResultToKeyRectMap(d2);
    assert.equal(hashJson(f32Rows(r2)), DELTA2_HASH, 'delta frame 2 boxes match baseline');
    assertRect(r2, 'unitRem', [10, 118, 96, 16]);
    assertRect(r2, 'unitCh', [10, 134, 590, 10]);
    assertRect(r2, 'ar2', [10, 653.5, 160, 120]);
    assertRect(r2, 'clamp1', [10, 833.5, 60, 40]);
    assertRect(r2, 'canvas1', [10, 1183.0599, 60, 40]);
    assertRect(r2, 'containExplicit', [10, 246, 130, 40]);
    assertRect(r2, 'tableWrap', [10, 286, 400, 114]);
    assertRect(r2, 'multi1', [10, 1423.0599, 300, 30]);
    assertRect(r2, 'minMaxUnits', [10, 169, 100, 32]);

    const d3 = bridge.updateInstance('f', DELTA_3);
    assert.equal(d3.status, AUDIT_STATUS_OK);
    const r3 = bridgeResultToKeyRectMap(d3);
    assert.equal(hashJson(f32Rows(r3)), DELTA3_HASH, 'delta frame 3 boxes match baseline');
    assertRect(r3, 'btn2', [10, 1013.5, 120, 70]);
    assertRect(r3, 'm2b', [95.3333, 1463.0599, 69.3333, 26]);
    assertRect(r3, 'autoLeftBlock', [460, 28, 140, 20]);
    assertRect(r3, 'flexAutoMargin', [10, 461, 240, 40]);
    assertRect(r3, 'containSize', [10, 226, 110, 0]);
    assertRect(r3, 'unitCalc', [10, 144, 151.5, 25]);

    const m2 = bridge.mount('f2', makeColdTree(), { treeKey: 'm396:warm2', viewport: VIEWPORT });
    assert.equal(m2.status, AUDIT_STATUS_OK);
    assert.equal(hashJson(f32Rows(bridgeResultToKeyRectMap(m2))), MOUNT_HASH, 'fresh remount matches frame 0');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('M396 min/max-height and height percentage guards keep M383 baseline boxes (indefinite containing height)', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const res = bridge.mount('p', makePctTree(), { treeKey: 'm396:pct', viewport: VIEWPORT });
    assert.equal(res.status, AUDIT_STATUS_OK);
    const rects = bridgeResultToKeyRectMap(res);
    assert.equal(rects.size, 9);
    assert.equal(hashJson(f32Rows(rects)), PCT_HASH, 'percentage-guard fixture matches M383 baseline');
    // definite containing height (100px) resolves 150% min-height / 50% height / 10% max-height
    assertRect(rects, 'pctMin150', [0, 0, 100, 150]);
    assertRect(rects, 'pctHeight50', [0, 150, 100, 50]);
    assertRect(rects, 'pctMax10', [0, 200, 100, 10]);
    // indefinite auto parent: percent min/max-height fall back to auto; percent height resolves to content height
    assertRect(rects, 'autoPctMin150', [0, 100, 100, 10]);
    assertRect(rects, 'autoPctHeight50', [0, 110, 100, 20]);
    assertRect(rects, 'autoPctMax10', [0, 130, 100, 50]);
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});
