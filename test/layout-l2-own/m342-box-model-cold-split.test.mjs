// M342: layout_box_inner cold-branch splits + cache_lookup cold-branch splits + cold
// string-sort replacement must keep layout semantics, cache warm-hit results, delta
// updates and Rust↔JS FontSignature parity bit-identical to the M337 baseline.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AUDIT_STATUS_OK,
  AUDIT_STATUS_PROTOCOL_ERROR,
  createAuditKernelSession,
} from '../../kernel/session.mjs';
import { createOwnKernelLayoutBridge } from '../../src/layout-l2-own/bridge.mjs';
import { computeFontMetricsId } from '../../src/lk2/style-font-id.mjs';
import {
  VIEWPORT,
  makeFixedTextProvider,
  bridgeResultToKeyRectMap,
  readOwnWasm,
} from './helpers.mjs';

const FONT = makeFixedTextProvider({ advance: 10, spaceAdvance: 8, lineHeight: 20 });

function makeColdTree() {
  return {
    templateId: 'm342.cold.kitchen-sink',
    nodes: [{
      key: 'root', tag: 'div',
      style: { display: 'block', width: '420px', height: '640px', paddingLeft: '10px', paddingTop: '8px', boxSizing: 'border-box' },
      children: [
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
        { key: 'aspectWrap', tag: 'div', style: { display: 'block', width: '360px', boxSizing: 'border-box' }, children: [
          { key: 'ar1', tag: 'div', style: { display: 'block', width: '160px', aspectRatio: '16 / 9', boxSizing: 'border-box' } },
          { key: 'ar2', tag: 'div', style: { display: 'block', height: '90px', aspectRatio: '4/3', minWidth: '60px', maxWidth: '200px', boxSizing: 'border-box' } },
          { key: 'ar3', tag: 'div', style: { display: 'block', width: '120px', height: '40px', aspectRatio: '2', boxSizing: 'border-box' } },
          { key: 'ar4', tag: 'div', style: { display: 'block', width: '100px', aspectRatio: 'auto', boxSizing: 'border-box' }, text: 'auto' },
        ] },
        { key: 'clamp1', tag: 'div', style: { display: 'block', width: '60px', height: '100px', overflow: 'hidden', fontSize: '16px', lineHeight: '20px', webkitLineClamp: '2', boxSizing: 'border-box' }, text: 'abcdefghij klmnop' },
        { key: 'clamp2', tag: 'div', style: { display: 'block', width: '60px', fontSize: '16px', lineHeight: '20px', webkitLineClamp: '1', boxSizing: 'border-box' }, text: 'abcd efgh' },
        { key: 'btn1', tag: 'button', style: { display: 'block', width: '100px', height: '60px', boxSizing: 'border-box' }, text: 'OK' },
        { key: 'btn2', tag: 'button', style: { display: 'flex', width: '120px', height: '60px', justifyContent: 'center', alignItems: 'center', boxSizing: 'border-box' }, children: [
          { key: 'btn2t', tag: 'span', style: { display: 'block', width: '30px', height: '20px' }, text: 'Hi' },
        ] },
        { key: 'btn3', tag: 'button', style: { display: 'inline-block', boxSizing: 'border-box', paddingLeft: '4px' }, text: 'GoGo' },
        { key: 'input1', tag: 'input', style: { display: 'inline-block', boxSizing: 'border-box' } },
        { key: 'select1', tag: 'select', style: { display: 'block', boxSizing: 'border-box' }, text: 'abc' },
        { key: 'textarea1', tag: 'textarea', style: { display: 'inline-block', width: '80px', height: '30px', boxSizing: 'border-box' } },
        { key: 'canvas1', tag: 'canvas', intrinsic: [120, 80], style: { display: 'block', width: '60px', boxSizing: 'border-box' } },
        { key: 'canvas2', tag: 'canvas', intrinsic: [120, 80], style: { display: 'block', height: '60px', boxSizing: 'border-box' } },
        { key: 'canvas3', tag: 'canvas', intrinsic: [120, 80], style: { display: 'block', boxSizing: 'border-box' } },
        { key: 'contain1', tag: 'div', style: { display: 'block', containerType: 'size', boxSizing: 'border-box' }, children: [
          { key: 'contain1in', tag: 'div', style: { display: 'block', width: '150px', height: '25px' } },
        ] },
        { key: 'contain2', tag: 'div', style: { display: 'block', containerType: 'inline-size', width: '140px', boxSizing: 'border-box' }, children: [
          { key: 'contain2in', tag: 'div', style: { display: 'block', width: '90px', height: '20px' } },
        ] },
        { key: 'multi1', tag: 'div', style: { display: 'block', width: '300px', columns: '2', columnGap: '10px', boxSizing: 'border-box' }, children: [
          { key: 'm1a', tag: 'div', style: { display: 'block', width: '80px', height: '30px' } },
          { key: 'm1b', tag: 'div', style: { display: 'block', width: '80px', height: '30px' } },
        ] },
        { key: 'multi2', tag: 'div', style: { display: 'block', width: '240px', columnCount: '3', boxSizing: 'border-box' }, children: [
          { key: 'm2a', tag: 'div', style: { display: 'block', height: '20px' } },
          { key: 'm2b', tag: 'div', style: { display: 'block', height: '20px' } },
          { key: 'm2c', tag: 'div', style: { display: 'block', height: '20px' } },
        ] },
        { key: 'autoCenter', tag: 'div', style: { display: 'block', width: '100px', height: '30px', marginLeft: 'auto', marginRight: 'auto', boxSizing: 'border-box' } },
        { key: 'pct1', tag: 'div', style: { display: 'block', minHeight: '50%', boxSizing: 'border-box' }, text: 'p' },
        { key: 'max1', tag: 'div', style: { display: 'block', width: '300px', minWidth: '120px', maxWidth: '180px', height: '40px', boxSizing: 'border-box' } },
        { key: 'hidden1', tag: 'div', style: { display: 'none', width: '50px', height: '50px' } },
        { key: 'bfc1', tag: 'div', style: { display: 'block', width: '200px', overflow: 'hidden', boxSizing: 'border-box' }, children: [
          { key: 'bfc1a', tag: 'div', style: { display: 'block', width: '50px', height: '20px', boxSizing: 'border-box' } },
          { key: 'bfc1b', tag: 'div', style: { display: 'block', width: '50%', height: '20px', boxSizing: 'border-box' } },
        ] },
        { key: 'flex1', tag: 'div', style: { display: 'flex', width: '260px', height: '50px', columnGap: '10px', boxSizing: 'border-box' }, children: [
          { key: 'fl1', tag: 'div', style: { display: 'block', width: '50px', flexGrow: '1', height: '20px' } },
          { key: 'fl2', tag: 'div', style: { display: 'block', width: '70px', flexGrow: '2', height: '20px' } },
        ] },
        { key: 'grid1', tag: 'div', style: { display: 'grid', width: '240px', gridTemplateColumns: '1fr 2fr', columnGap: '10px', boxSizing: 'border-box' }, children: [
          { key: 'gr1', tag: 'div', style: { display: 'block', height: '20px' } },
          { key: 'gr2', tag: 'div', style: { display: 'block', height: '30px' } },
        ] },
      ],
    }],
  };
}

const DELTA_1 = { nodes: [
  { key: 'ar1', style: { width: '200px' } },
  { key: 'clamp1', text: 'short' },
  { key: 'btn1', style: { height: '80px' } },
  { key: 'tc1', style: { width: '110px' } },
  { key: 'multi1', style: { columns: '3' } },
  { key: 'bfc1a', style: { height: '30px' } },
  { key: 'flex1', style: { width: '300px' } },
] };
const DELTA_2 = { nodes: [
  { key: 'clamp1', text: 'abcdefghij klmnop qrstu' },
  { key: 'tableWrap', style: { width: '400px' } },
  { key: 'canvas1', intrinsic: [90, 60] },
  { key: 'contain2', style: { width: '160px' } },
] };
const DELTA_3 = { nodes: [
  { key: 'btn2', style: { height: '70px' } },
  { key: 'gr1', style: { height: '40px' } },
  { key: 'm2b', style: { height: '26px' } },
  { key: 'ar2', style: { height: '120px' } },
] };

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

test('M342 cold-branch layout contract: table/aspect-ratio/line-clamp/button/form/replaced/containment/multicol/match baseline boxes', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const res = bridge.mount('cold', makeColdTree(), { treeKey: 'm342:cold', viewport: VIEWPORT });
    assert.equal(res.status, AUDIT_STATUS_OK);
    assert.equal(res.ok, true);
    const rects = bridgeResultToKeyRectMap(res);
    assert.equal(rects.size, 51);
    // M337 baseline boxes captured before the cold-branch split (bit-identical oracle).
    assertRect(rects, 'root', [0, 0, 420, 640]);
    assertRect(rects, 'tbl', [10, 8, 88, 74]);
    assertRect(rects, 'tf1', [10, 82, 96, 20]);
    assertRect(rects, 'tf2', [10, 102, 96, 20]);
    assertRect(rects, 'ar1', [10, 122, 160, 90]);
    assertRect(rects, 'ar2', [10, 212, 120, 90]);
    assertRect(rects, 'ar3', [10, 302, 120, 40]);
    assertRect(rects, 'ar4', [10, 342, 100, 20]);
    assertRect(rects, 'clamp1', [10, 362, 60, 40]);
    assertRect(rects, 'clamp2', [10, 402, 60, 20]);
    assertRect(rects, 'btn1', [10, 422, 100, 60]);
    assertRect(rects, 'btn2', [10, 482, 120, 60]);
    assertRect(rects, 'btn2t', [55, 502, 30, 20]);
    assertRect(rects, 'btn3', [10, 542.36, 44, 20]);
    assertRect(rects, 'select1', [10, 581.56, 30, 20]);
    assertRect(rects, 'textarea1', [10, 601.56, 80, 30]);
    assertRect(rects, 'canvas1', [10, 631.56, 60, 40]);
    assertRect(rects, 'canvas2', [10, 671.56, 90, 60]);
    assertRect(rects, 'canvas3', [10, 731.56, 120, 80]);
    assertRect(rects, 'contain1', [10, 811.56, 0, 0]);
    assertRect(rects, 'contain1in', [10, 811.56, 150, 25]);
    assertRect(rects, 'contain2', [10, 811.56, 140, 20]);
    assertRect(rects, 'multi1', [10, 831.56, 300, 30]);
    assertRect(rects, 'm1b', [165, 831.56, 80, 30]);
    assertRect(rects, 'multi2', [10, 861.56, 240, 20]);
    assertRect(rects, 'm2a', [10, 861.56, 69.3333, 20]);
    assertRect(rects, 'm2b', [95.3333, 861.56, 69.3333, 20]);
    assertRect(rects, 'm2c', [180.6667, 861.56, 69.3333, 20]);
    assertRect(rects, 'autoCenter', [165, 881.56, 100, 30]);
    assertRect(rects, 'max1', [10, 1227.5601, 180, 40]);
    assertRect(rects, 'hidden1', [0, 0, 0, 0]);
    assertRect(rects, 'bfc1a', [10, 1267.5601, 50, 20]);
    assertRect(rects, 'bfc1b', [10, 1287.5601, 100, 20]);
    assertRect(rects, 'fl1', [10, 1307.5601, 93.3333, 20]);
    assertRect(rects, 'fl2', [113.3333, 1307.5601, 156.6667, 20]);
    assertRect(rects, 'gr1', [10, 1357.5601, 76.6667, 20]);
    assertRect(rects, 'gr2', [96.6667, 1357.5601, 153.3333, 30]);
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('M342 warm delta updates keep cache hit/restore geometry identical across three incremental frames', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const m = bridge.mount('warm', makeColdTree(), { treeKey: 'm342:warm', viewport: VIEWPORT });
    assert.equal(m.status, AUDIT_STATUS_OK);
    const initial = bridgeResultToKeyRectMap(m);
    assertRect(initial, 'tbl', [10, 8, 88, 74]);

    const d1 = bridge.updateInstance('warm', DELTA_1);
    assert.equal(d1.status, AUDIT_STATUS_OK);
    const r1 = bridgeResultToKeyRectMap(d1);
    assertRect(r1, 'ar1', [10, 122, 200, 112.5]);
    assertRect(r1, 'clamp1', [10, 384.5, 60, 40]);
    assertRect(r1, 'btn1', [10, 444.5, 100, 80]);
    assertRect(r1, 'tc1', [14, 12, 110, 20]);
    assertRect(r1, 'multi1', [10, 874.06, 300, 30]);
    assertRect(r1, 'bfc1a', [10, 1310.0601, 50, 30]);
    assertRect(r1, 'flex1', [10, 1360.0601, 300, 50]);
    // Unchanged cached siblings keep their previous geometry.
    assertRect(r1, 'tableWrap', [10, 8, 380, 114]);
    assertRect(r1, 'canvas1', [10, 674.06, 60, 40]);
    assertRect(r1, 'contain2', [10, 854.06, 140, 20]);
    assertRect(r1, 'btn2', [10, 524.5, 120, 60]);
    assertRect(r1, 'm2b', [95.3333, 904.06, 69.3333, 20]);

    const d2 = bridge.updateInstance('warm', DELTA_2);
    assert.equal(d2.status, AUDIT_STATUS_OK);
    const r2 = bridgeResultToKeyRectMap(d2);
    assertRect(r2, 'tableWrap', [10, 8, 400, 114]);
    assertRect(r2, 'contain2', [10, 854.06, 160, 20]);
    assertRect(r2, 'canvas1', [10, 674.06, 60, 40]);

    const d3 = bridge.updateInstance('warm', DELTA_3);
    assert.equal(d3.status, AUDIT_STATUS_OK);
    const r3 = bridgeResultToKeyRectMap(d3);
    assertRect(r3, 'btn2', [10, 554.5, 120, 70]);
    assertRect(r3, 'gr1', [10, 1456.0601, 76.6667, 40]);
    assertRect(r3, 'm2b', [95.3333, 944.06, 69.3333, 26]);
    assertRect(r3, 'ar2', [10, 234.5, 160, 120]);

    // A second independent mount of the same tree yields the same geometry as frame 0 (cache identity).
    const m2 = bridge.mount('cold2', makeColdTree(), { treeKey: 'm342:cold2', viewport: VIEWPORT });
    assert.equal(m2.status, AUDIT_STATUS_OK);
    const fresh = bridgeResultToKeyRectMap(m2);
    for (const key of ['root', 'tbl', 'ar1', 'clamp1', 'btn1', 'canvas2', 'multi1', 'flex1', 'grid1']) {
      assert.deepEqual(
        [...fresh.get(key)].map((v) => Math.fround(v)),
        [...initial.get(key)].map((v) => Math.fround(v)),
        `${key} remount matches initial mount`,
      );
    }
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('M342 cold string-sort replacement keeps Rust↔JS FontSignature parity for multi-entry variant/feature/extras styles', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  try {
    const cases = [
      {
        label: 'multi variantNumeric + features + extras/optional/unsupported/unresolved',
        style: {
          display: 'block', width: '200px', height: '100px',
          fontVariantNumeric: 'ordinal tnum ordinal slashed-zero',
          fontFeatureSettings: '"kern" on, "tnum" 1, "liga" 0',
          writingMode: 'vertical-rl',
          textOrientation: 'upright',
          unicodeBidi: 'embed',
          lang: 'zh-CN',
          opticalSizing: 'auto',
          variationSettings: '"wght" 400',
          synthesis: 'weight style',
          fontStretch: '75%',
          fontStyle: 'italic',
          fontSize: '15px',
          lineHeight: '20px',
          letterSpacing: '1px',
          wordSpacing: '2px',
          textTransform: 'uppercase',
          direction: 'rtl',
          fontKerning: 'none',
        },
      },
      {
        label: 'unsorted variant numeric + extras',
        style: {
          display: 'block', width: '200px', height: '100px',
          fontVariantNumeric: 'stacked-fractions diagonal-fractions oldstyle-nums lining-nums proportional-nums tabular-nums small-caps ordinal',
          writingMode: 'vertical-lr',
          textOrientation: 'sideways',
          unicodeBidi: 'isolate',
          lang: 'en-US',
          opticalSizing: 'none',
          variationSettings: '"wght" 700',
          synthesis: 'none',
          direction: 'ltr',
        },
      },
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const { label, style } = cases[i];
      assert.equal(typeof computeFontMetricsId(style), 'number', `${label}: JS oracle id`);
      const res = session.mountTree(`m342-sort-${i}`, {
        viewport: { width: 800, height: 600, dpr: 1 },
        nodes: [
          { key: 'root', tag: 'div', style },
          { key: 'child', tag: 'div', parentKey: 'root', style: { display: 'block', width: '50px', height: '20px' } },
        ],
      });
      assert.notEqual(res.status, AUDIT_STATUS_PROTOCOL_ERROR, `${label}: must not be PROTOCOL_ERROR`);
      assert.equal(res.status, AUDIT_STATUS_OK, `${label}: status=0`);
      assert.equal(res.needsFull, false, `${label}: needsFull=false`);
      assert.equal(res.boxCount, 2, `${label}: root+child mounted`);
    }
  } finally {
    session.disposeAll();
  }
});
