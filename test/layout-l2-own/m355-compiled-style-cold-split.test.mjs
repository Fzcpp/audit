// M355: compiled_style cold-branch splits (finish_compile / compile_font_signature /
// cached_font_signature / font-signature cache helpers / length parsers / layout-flag helpers)
// must keep layout geometry bit-identical to the M351 baseline artifact
// (sha256 37c1a16e…e9cf, 530,888 B). Base-box expectations below were captured from that
// base artifact before the split; this file passes against the base wasm.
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
  makeFixedTextProvider,
  bridgeResultToKeyRectMap,
  readOwnWasm,
} from './helpers.mjs';

const VIEWPORT = Object.freeze({ width: 640, height: 900, dpr: 1 });
const FONT = makeFixedTextProvider({ advance: 10, spaceAdvance: 8, lineHeight: 20 });

function makeTree() {
  return {
    templateId: 'm355.compiled-style.cold.kitchen-sink',
    nodes: [{
      key: 'root', tag: 'div',
      style: { display: 'block', width: '600px', paddingLeft: '8px', paddingTop: '6px', boxSizing: 'border-box' },
      children: [
        { key: 'fontFull', tag: 'div', style: {
          display: 'block', width: '300px', fontSize: '18px', lineHeight: '24px',
          fontFamily: 'Arial, "Noto Sans SC", serif', fontWeight: '700', fontStyle: 'italic', fontStretch: 'condensed',
          letterSpacing: '1.5px', wordSpacing: '2px', textTransform: 'uppercase',
          fontVariantNumeric: 'ordinal tnum slashed-zero', fontFeatureSettings: '"liga" 0, "kern" on',
          fontKerning: 'none', direction: 'rtl',
          writingMode: 'vertical-rl', textOrientation: 'upright', unicodeBidi: 'bidi-override',
          lang: 'zh-CN', opticalSizing: 'none', variationSettings: '"wght" 700', synthesis: 'weight style',
        }, text: 'Ab cd' },
        { key: 'fontRawA', tag: 'div', style: {
          display: 'block', width: '280px', height: '60px',
          fontFamily: '"Weird Family"', fontSize: '1.5em', fontWeight: 'heavy', fontStyle: 'oblique 12deg',
          fontStretch: '120%', letterSpacing: '0.5em', wordSpacing: 'calc(1px + 2px)', textTransform: 'capitalize',
          fontVariantNumeric: 'weird-token', fontFeatureSettings: '"unterminated', fontKerning: 'weird', direction: 'diagonal',
          writingMode: 'vertical-lr', textOrientation: 'sideways', unicodeBidi: 'isolate',
          lang: 'en-US', opticalSizing: 'auto', variationSettings: '"wght" 400', synthesis: 'none',
        }, text: 'Xy' },
        { key: 'fontRawB', tag: 'div', style: {
          display: 'block', width: '260px', height: '40px',
          fontSize: '2ch', fontWeight: 'normal', fontStyle: 'oblique', fontStretch: 'ultra-expanded',
          letterSpacing: 'normal', wordSpacing: 'normal', textTransform: 'uppercase',
          fontFeatureSettings: '"tnum" 1, "liga" 0, "kern" on', fontVariantNumeric: 'normal',
          fontKerning: 'auto', direction: 'ltr',
        }, text: 'Q' },
        { key: 'fontRawC', tag: 'div', style: {
          display: 'block', width: '240px', height: '30px',
          fontSize: '16', fontWeight: '600', fontStyle: 'normal', fontStretch: 'semi-condensed',
          textTransform: 'lowercase', fontKerning: 'normal', direction: 'rtl',
        }, text: 'r t l' },
        { key: 'fontRawD', tag: 'div', style: {
          display: 'block', width: '200px', height: '24px',
          fontSize: '13px', fontStyle: 'sideways', textTransform: 'weird',
          fontStretch: 'wide', fontFeatureSettings: 'liga 2',
        }, text: 'D' },
        { key: 'fontCache1', tag: 'div', style: {
          display: 'block', width: '160px', height: '22px', fontSize: '20px', lineHeight: '26px',
          fontFamily: 'Georgia, serif', fontWeight: 'bold',
        }, text: 'cache' },
        { key: 'fontCache2', tag: 'div', style: {
          display: 'block', width: '160px', height: '22px', fontSize: '20px', lineHeight: '26px',
          fontFamily: 'Georgia, serif', fontWeight: 'bold',
        }, text: 'hit' },
        { key: 'fontDefault', tag: 'div', style: { display: 'block', width: '120px', height: '20px' }, text: 'def' },
        { key: 'chWidthBox', tag: 'div', style: {
          display: 'block', width: '40ch', height: '22px', chWidth: '8px', fontSize: '16px', lineHeight: '20px',
          paddingLeft: '2ch', marginLeft: '3px', borderLeftWidth: '1px', boxSizing: 'border-box',
        }, text: 'chw' },
        { key: 'chWidthChild', tag: 'div', style: { display: 'inline-block', width: '3.5ch', height: '12px', chWidth: '8px' } },
        { key: 'lenPct', tag: 'div', style: { display: 'block', width: '50%', height: '24px' }, text: 'pct' },
        { key: 'lenRem', tag: 'div', style: { display: 'block', width: '10rem', height: '2rem', paddingLeft: '1rem', marginTop: '0.5rem' } },
        { key: 'lenEm', tag: 'div', style: { display: 'block', width: '10em', height: '1.5em', fontSize: '16px', paddingTop: '0.25em', borderTopWidth: '2px', boxSizing: 'border-box' } },
        { key: 'lenBadPct', tag: 'div', style: { display: 'block', width: 'abc%', height: '20px' }, text: 'inv' },
        { key: 'lenCm', tag: 'div', style: { display: 'block', width: '2cm', height: '10px' } },
        { key: 'lenCalc', tag: 'div', style: { display: 'block', width: 'min(25rem, 100%)', height: '20px', marginLeft: 'calc(10px + 1em)', boxSizing: 'border-box' }, text: 'calc' },
        { key: 'lineFactor', tag: 'div', style: { display: 'block', width: '150px', fontSize: '16px', lineHeight: '1.5' }, text: 'factor line' },
        { key: 'lineRem', tag: 'div', style: { display: 'block', width: '150px', fontSize: '16px', lineHeight: '1.25rem' }, text: 'rem line' },
        { key: 'linePct', tag: 'div', style: { display: 'block', width: '150px', fontSize: '16px', lineHeight: '120%' }, text: 'pct line' },
        { key: 'lineNormal', tag: 'div', style: { display: 'block', width: '150px', fontSize: '16px', lineHeight: 'normal' }, text: 'normal line' },
        { key: 'lineZero', tag: 'div', style: { display: 'block', width: '150px', height: '20px', fontSize: '16px', lineHeight: '0' }, text: 'zero' },
        { key: 'marginAutoX', tag: 'div', style: { display: 'block', width: '100px', height: '30px', marginLeft: 'auto', marginRight: 'auto', boxSizing: 'border-box' } },
        { key: 'marginAutoY', tag: 'div', style: { display: 'block', width: '120px', height: '20px', marginLeft: 'auto', marginRight: 'auto', marginTop: 'auto', marginBottom: 'auto' } },
        { key: 'marginUnits', tag: 'div', style: {
          display: 'block', width: '200px', height: '20px', chWidth: '6px', boxSizing: 'border-box',
          marginTop: '1rem', marginRight: '2em', marginBottom: '10%', marginLeft: '1ch',
          paddingTop: '5px', paddingRight: '10%', paddingBottom: '1em', paddingLeft: '2rem',
          borderLeftWidth: '1px', borderRightWidth: '2px', borderTopWidth: '1ch', borderBottomWidth: '0.1rem',
        } },
        { key: 'overflowFastHidden', tag: 'div', style: { display: 'block', width: '120px', height: '30px', overflow: 'hidden' } },
        { key: 'overflowFastVisible', tag: 'div', style: { display: 'block', width: '120px', height: '30px', overflow: 'visible' }, text: 'vis' },
        { key: 'overflowExtra', tag: 'div', style: { display: 'block', width: '120px', height: '30px', overflow: 'hidden', overflowX: 'visible', overflowY: 'scroll' } },
        { key: 'overflowExtra2', tag: 'div', style: { display: 'block', width: '120px', height: '30px', overflow: 'hidden', overflowY: 'scroll' } },
        { key: 'displayWrap', tag: 'div', style: { display: 'block', width: '420px', fontSize: '16px', lineHeight: '20px', boxSizing: 'border-box' }, children: [
          { key: 'dispBlock', tag: 'div', style: { display: 'block', width: '60px', height: '10px' } },
          { key: 'dispNone', tag: 'div', style: { display: 'none', width: '50px', height: '50px' } },
          { key: 'dispInline', tag: 'span', style: { display: 'inline' }, text: 'inl' },
          { key: 'dispInlineBlock', tag: 'span', style: { display: 'inline-block', width: '40px', height: '18px' }, text: 'ib' },
          { key: 'dispFlex', tag: 'div', style: { display: 'flex', width: '100px', height: '20px', boxSizing: 'border-box' }, children: [
            { key: 'dispFlexIn', tag: 'div', style: { display: 'block', width: '30px', height: '10px' } },
          ] },
          { key: 'dispInlineFlex', tag: 'span', style: { display: 'inline-flex', width: '80px', height: '20px', boxSizing: 'border-box' }, children: [
            { key: 'dispInlineFlexIn', tag: 'div', style: { display: 'block', width: '20px', height: '10px' } },
          ] },
          { key: 'dispGrid', tag: 'div', style: { display: 'grid', width: '120px', height: '20px', gridTemplateColumns: '1fr 1fr', boxSizing: 'border-box' }, children: [
            { key: 'dispGridIn', tag: 'div', style: { display: 'block', height: '10px' } },
          ] },
          { key: 'dispInlineGrid', tag: 'span', style: { display: 'inline-grid', width: '90px', height: '20px', gridTemplateColumns: '1fr 1fr', boxSizing: 'border-box' }, children: [
            { key: 'dispInlineGridIn', tag: 'div', style: { display: 'block', height: '10px' } },
          ] },
          { key: 'dispFlowRoot', tag: 'div', style: { display: 'flow-root', width: '80px', height: '20px', boxSizing: 'border-box' }, children: [
            { key: 'dispFlowRootIn', tag: 'div', style: { display: 'block', width: '40px', height: '10px' } },
          ] },
          { key: 'dispTable', tag: 'div', style: { display: 'table', width: '100px', height: '20px', boxSizing: 'border-box' }, children: [
            { key: 'dispTableCell', tag: 'div', style: { display: 'table-cell', width: '70px', height: '20px' }, text: 'tc' },
          ] },
          { key: 'dispInlineTable', tag: 'span', style: { display: 'inline-table', width: '80px', height: '20px', boxSizing: 'border-box' }, children: [
            { key: 'dispInlineTableCell', tag: 'span', style: { display: 'table-cell', width: '50px', height: '20px' }, text: 'IT' },
          ] },
        ] },
        { key: 'containSize', tag: 'div', style: { display: 'block', containerType: 'size', width: '150px', height: '30px', boxSizing: 'border-box' }, children: [
          { key: 'containSizeIn', tag: 'div', style: { display: 'block', width: '100px', height: '20px' } },
        ] },
        { key: 'containInline', tag: 'div', style: { display: 'block', containerType: 'inline-size', width: '160px', height: '24px', boxSizing: 'border-box' }, children: [
          { key: 'containInlineIn', tag: 'div', style: { display: 'block', width: '80px', height: '10px' } },
        ] },
        { key: 'containNormal', tag: 'div', style: { display: 'block', containerType: 'normal', width: '50px', height: '10px' } },
        { key: 'aspect1', tag: 'div', style: { display: 'block', width: '160px', aspectRatio: '16 / 9', boxSizing: 'border-box' } },
        { key: 'aspectAuto', tag: 'div', style: { display: 'block', width: '90px', height: '20px', aspectRatio: 'auto', boxSizing: 'border-box' }, text: 'auto' },
        { key: 'multiCols', tag: 'div', style: { display: 'block', width: '300px', columns: '2', boxSizing: 'border-box' }, children: [
          { key: 'multiColsA', tag: 'div', style: { display: 'block', width: '80px', height: '20px' } },
          { key: 'multiColsB', tag: 'div', style: { display: 'block', width: '80px', height: '20px' } },
        ] },
        { key: 'multiCount', tag: 'div', style: { display: 'block', width: '240px', columnCount: '3', boxSizing: 'border-box' }, children: [
          { key: 'multiCountA', tag: 'div', style: { display: 'block', height: '20px' } },
          { key: 'multiCountB', tag: 'div', style: { display: 'block', height: '20px' } },
        ] },
        { key: 'multiWidth', tag: 'div', style: { display: 'block', width: '240px', columnWidth: '80px', boxSizing: 'border-box' }, children: [
          { key: 'multiWidthA', tag: 'div', style: { display: 'block', height: '20px' } },
          { key: 'multiWidthB', tag: 'div', style: { display: 'block', height: '20px' } },
        ] },
      ],
    }],
  };
}

const DELTA_1 = { nodes: [
  { key: 'chWidthBox', style: { width: '30ch' } },
  { key: 'fontFull', style: { fontWeight: '400', fontStyle: 'normal', fontFamily: 'serif' } },
  { key: 'lenPct', style: { width: '25%' } },
  { key: 'marginAutoX', style: { width: '140px' } },
  { key: 'aspect1', style: { width: '200px' } },
  { key: 'overflowExtra', style: { overflowY: 'hidden' } },
  { key: 'dispFlex', style: { display: 'grid', gridTemplateColumns: '1fr 1fr' } },
  { key: 'containInline', style: { containerType: 'size' } },
  { key: 'fontRawA', text: 'Zz', style: { fontSize: '20px' } },
] };

const DELTA_2 = { nodes: [
  { key: 'fontFull', style: { writingMode: 'horizontal-tb', lang: 'fr', opticalSizing: 'auto', synthesis: 'none' } },
  { key: 'fontRawA', style: { fontWeight: 'bold', fontStretch: '50%' } },
  { key: 'fontRawB', style: { fontVariantNumeric: 'tnum', fontSize: '14px' } },
  { key: 'lenRem', style: { height: '3rem' } },
  { key: 'lineFactor', style: { lineHeight: '2' } },
  { key: 'multiCount', style: { columnCount: '2' } },
  { key: 'dispInlineBlock', text: 'IB2' },
  { key: 'marginAutoY', style: { marginLeft: '0px' } },
] };

const DELTA_3_OPS = { ops: [
  { op: 'insert', key: 'insertedNode', parentKey: 'root', tag: 'div', style: {
    display: 'block', width: '90px', height: '14px', marginLeft: 'auto', marginRight: 'auto',
    overflow: 'hidden', containerType: 'size', fontSize: '13px',
  }, text: 'new' },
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

const MOUNT_BASELINE = [
    ['root', [0, 0, 600, 1245.04]],
    ['fontFull', [8, 6, 300, 24]],
    ['fontRawA', [8, 30, 280, 60]],
    ['fontRawB', [8, 90, 260, 40]],
    ['fontRawC', [8, 130, 240, 30]],
    ['fontRawD', [8, 160, 200, 24]],
    ['fontCache1', [8, 184, 160, 22]],
    ['fontCache2', [8, 206, 160, 22]],
    ['fontDefault', [8, 228, 120, 20]],
    ['chWidthBox', [11, 248, 320, 22]],
    ['chWidthChild', [8, 273.36, 28, 12]],
    ['lenPct', [8, 289.2, 296, 24]],
    ['lenRem', [8, 321.2, 176, 32]],
    ['lenEm', [8, 353.2, 160, 24]],
    ['lenBadPct', [8, 377.2, 592, 20]],
    ['lenCm', [8, 397.2, 592, 10]],
    ['lenCalc', [34, 407.2, 400, 20]],
    ['lineFactor', [8, 427.2, 150, 24]],
    ['lineRem', [8, 451.2, 150, 20]],
    ['linePct', [8, 471.2, 150, 23.04]],
    ['lineNormal', [8, 494.24, 150, 20]],
    ['lineZero', [8, 514.24, 150, 20]],
    ['marginAutoX', [254, 534.24, 100, 30]],
    ['marginAutoY', [244, 564.24, 120, 20]],
    ['marginUnits', [14, 600.24, 200, 28.6]],
    ['overflowFastHidden', [8, 688.04, 120, 30]],
    ['overflowFastVisible', [8, 718.04, 120, 30]],
    ['overflowExtra', [8, 748.04, 120, 30]],
    ['overflowExtra2', [8, 778.04, 120, 30]],
    ['displayWrap', [8, 808.04, 420, 203]],
    ['dispBlock', [8, 808.04, 60, 10]],
    ['dispNone', [0, 0, 0, 0]],
    ['dispInline', [8, 819.04, 30, 20]],
    ['dispInlineBlock', [8, 840.04, 40, 18]],
    ['dispFlex', [8, 859.04, 100, 20]],
    ['dispFlexIn', [8, 859.04, 30, 10]],
    ['dispInlineFlex', [8, 885.04, 80, 20]],
    ['dispInlineFlexIn', [8, 885.04, 20, 10]],
    ['dispGrid', [8, 905.04, 120, 20]],
    ['dispGridIn', [8, 905.04, 60, 10]],
    ['dispInlineGrid', [8, 931.04, 90, 20]],
    ['dispInlineGridIn', [8, 931.04, 45, 10]],
    ['dispFlowRoot', [8, 951.04, 80, 20]],
    ['dispFlowRootIn', [8, 951.04, 40, 10]],
    ['dispTable', [8, 971.04, 100, 20]],
    ['dispTableCell', [8, 971.04, 100, 20]],
    ['dispInlineTable', [8, 991.04, 80, 20]],
    ['dispInlineTableCell', [8, 991.04, 80, 20]],
    ['containSize', [8, 1011.04, 150, 30]],
    ['containSizeIn', [8, 1011.04, 100, 20]],
    ['containInline', [8, 1041.04, 160, 24]],
    ['containInlineIn', [8, 1041.04, 80, 10]],
    ['containNormal', [8, 1065.04, 50, 10]],
    ['aspect1', [8, 1075.04, 160, 90]],
    ['aspectAuto', [8, 1165.04, 90, 20]],
    ['multiCols', [8, 1185.04, 300, 20]],
    ['multiColsA', [8, 1185.04, 80, 20]],
    ['multiColsB', [166, 1185.04, 80, 20]],
    ['multiCount', [8, 1205.04, 240, 20]],
    ['multiCountA', [8, 1205.04, 69.3333, 20]],
    ['multiCountB', [93.3333, 1205.04, 69.3333, 20]],
    ['multiWidth', [8, 1225.04, 240, 20]],
    ['multiWidthA', [8, 1225.04, 112, 20]],
    ['multiWidthB', [136, 1225.04, 112, 20]],
];

const D1_BASELINE = [
    ['root', [0, 0, 600, 1267.54]],
    ['chWidthBox', [11, 248, 240, 22]],
    ['fontFull', [8, 6, 300, 24]],
    ['fontRawA', [8, 30, 280, 60]],
    ['lenPct', [8, 289.2, 148, 24]],
    ['marginAutoX', [234, 534.24, 140, 30]],
    ['aspect1', [8, 1075.04, 200, 112.5]],
    ['dispFlex', [8, 859.04, 100, 20]],
    ['dispFlexIn', [8, 859.04, 30, 10]],
    ['containInline', [8, 1041.04, 160, 24]],
];

const D2_BASELINE = [
    ['root', [0, 0, 600, 1291.54]],
    ['fontFull', [8, 6, 300, 24]],
    ['fontRawA', [8, 30, 280, 60]],
    ['fontRawB', [8, 90, 260, 40]],
    ['lenRem', [8, 321.2, 176, 48]],
    ['lineFactor', [8, 443.2, 150, 32]],
    ['multiCount', [8, 1251.54, 240, 20]],
    ['dispInlineBlock', [8, 864.04, 40, 18]],
    ['marginAutoY', [8, 588.24, 120, 20]],
];

const D3_BASELINE = [
    ['root', [0, 0, 600, 1305.54]],
    ['insertedNode', [259, 1291.54, 90, 14]],
];

test('M355 cold-branch contract: font extras/raw/variant, length units, auto margins, overflow axes, containers, aspect ratio, multicol and display variants match M351 baseline boxes', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const res = bridge.mount('cold', makeTree(), { treeKey: 'm355:cold', viewport: VIEWPORT });
    assert.equal(res.status, AUDIT_STATUS_OK);
    assert.equal(res.ok, true);
    const rects = bridgeResultToKeyRectMap(res);
    assert.equal(rects.size, 64);
    const baseline = new Map(MOUNT_BASELINE);
    for (const [key, expected] of baseline) assertRect(rects, key, expected);
    assert.equal(rects.get('dispNone')[2], 0, 'display:none leaf collapses');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('M355 warm delta updates and insert op keep cache/delta geometry bit-identical to M351 baseline', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const m = bridge.mount('warm', makeTree(), { treeKey: 'm355:warm', viewport: VIEWPORT });
    assert.equal(m.status, AUDIT_STATUS_OK);
    const initial = bridgeResultToKeyRectMap(m);

    const d1 = bridge.updateInstance('warm', DELTA_1);
    assert.equal(d1.status, AUDIT_STATUS_OK);
    const r1 = bridgeResultToKeyRectMap(d1);
    for (const [key, expected] of D1_BASELINE) assertRect(r1, key, expected);

    const d2 = bridge.updateInstance('warm', DELTA_2);
    assert.equal(d2.status, AUDIT_STATUS_OK);
    const r2 = bridgeResultToKeyRectMap(d2);
    for (const [key, expected] of D2_BASELINE) assertRect(r2, key, expected);

    const d3 = bridge.updateInstance('warm', DELTA_3_OPS);
    assert.equal(d3.status, AUDIT_STATUS_OK);
    const r3 = bridgeResultToKeyRectMap(d3);
    assert.equal(r3.size, 65);
    for (const [key, expected] of D3_BASELINE) assertRect(r3, key, expected);
    // Previously cached siblings keep their geometry across the structural insert.
    assertRect(r3, 'fontFull', [8,6,300,24]);

    const m2 = bridge.mount('cold2', makeTree(), { treeKey: 'm355:cold2', viewport: VIEWPORT });
    assert.equal(m2.status, AUDIT_STATUS_OK);
    const fresh = bridgeResultToKeyRectMap(m2);
    for (const key of initial.keys()) {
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

test('M355 cold font-signature paths keep Rust↔JS FontSignature parity for extras/raw/unknown-key styles', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  try {
    const cases = [
      {
        label: 'full font fields + sorted extras/optional/unsupported',
        style: {
          display: 'block', width: '200px', height: '100px',
          fontFamily: '"Noto Sans SC", serif', fontSize: '18px', fontWeight: '700', fontStyle: 'italic',
          fontStretch: 'condensed', letterSpacing: '1.5px', wordSpacing: '2px', textTransform: 'uppercase',
          fontVariantNumeric: 'ordinal tnum slashed-zero', fontFeatureSettings: '"liga" 0, "kern" on',
          fontKerning: 'none', direction: 'rtl',
          writingMode: 'vertical-rl', textOrientation: 'upright', unicodeBidi: 'bidi-override',
          lang: 'zh-CN', opticalSizing: 'none', variationSettings: '"wght" 700', synthesis: 'weight style',
        },
      },
      {
        label: 'raw/unresolved fields + extras',
        style: {
          display: 'block', width: '200px', height: '100px',
          fontSize: '1.5em', fontWeight: 'heavy', fontStyle: 'oblique 12deg', fontStretch: '120%',
          letterSpacing: '0.5em', wordSpacing: 'calc(1px + 2px)', textTransform: 'capitalize',
          fontVariantNumeric: 'weird-token', fontFeatureSettings: '"unterminated',
          fontKerning: 'weird', direction: 'diagonal',
          writingMode: 'vertical-lr', textOrientation: 'sideways', unicodeBidi: 'isolate',
          lang: 'en-US', opticalSizing: 'auto', variationSettings: '"wght" 400', synthesis: 'none',
        },
      },
      {
        label: 'raw fontStyle kind=3 + raw textTransform + raw feature list',
        style: {
          display: 'block', width: '200px', height: '100px',
          fontSize: '13px', fontStyle: 'sideways', textTransform: 'weird',
          fontStretch: 'wide', fontFeatureSettings: 'liga 2',
        },
      },
      {
        label: 'unsorted variant numeric + extras',
        style: {
          display: 'block', width: '200px', height: '100px',
          fontVariantNumeric: 'stacked-fractions diagonal-fractions oldstyle-nums lining-nums proportional-nums tabular-nums small-caps ordinal',
          writingMode: 'vertical-lr', textOrientation: 'sideways', unicodeBidi: 'isolate',
          lang: 'en-US', opticalSizing: 'none', variationSettings: '"wght" 700', synthesis: 'none',
          direction: 'ltr',
        },
      },
      {
        label: 'overflowY unknown extra key + overflowX known field',
        style: {
          display: 'block', width: '200px', height: '100px',
          overflow: 'hidden', overflowX: 'visible', overflowY: 'scroll', fontSize: '17px',
        },
      },
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const { label, style } = cases[i];
      assert.equal(typeof computeFontMetricsId(style), 'number', `${label}: JS oracle id`);
      const res = session.mountTree(`m355-font-${i}`, {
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

test('M355 font signature cache eviction above the 32-entry limit keeps geometry identical across remounts', async () => {
  const makeEvictTree = () => ({
    templateId: 'm355.font-cache-evict',
    nodes: [{
      key: 'root', tag: 'div',
      style: { display: 'block', width: '300px', height: '400px' },
      children: Array.from({ length: 33 }, (_, i) => ({
        key: `fs${i}`, tag: 'div',
        style: { display: 'block', width: '100px', height: '10px', fontSize: `${11 + i}px`, lineHeight: '12px' },
      })),
    }],
  });
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const m1 = bridge.mount('evictA', makeEvictTree(), { treeKey: 'm355:evictA', viewport: VIEWPORT });
    assert.equal(m1.status, AUDIT_STATUS_OK);
    const r1 = bridgeResultToKeyRectMap(m1);
    assert.equal(r1.size, 34, 'root + 33 unique fontSize children');
    assertRect(r1, 'fs0', [0, 0, 100, 10]);
    assertRect(r1, 'fs32', [0, 320, 100, 10]);
    const m2 = bridge.mount('evictB', makeEvictTree(), { treeKey: 'm355:evictB', viewport: VIEWPORT });
    assert.equal(m2.status, AUDIT_STATUS_OK);
    const r2 = bridgeResultToKeyRectMap(m2);
    for (const key of r1.keys()) {
      assert.deepEqual(
        [...r2.get(key)].map((v) => Math.fround(v)),
        [...r1.get(key)].map((v) => Math.fround(v)),
        `${key} remount matches after font-signature cache eviction`,
      );
    }
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});
