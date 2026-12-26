// M375: compiled_style hot-path style keys use the Field enum / integer index fast path
// (CompiledStyle::get(Field) / field_keyword / resolved_px(Field) / resolve_length_slot(Field),
// plus CompiledStyle::extra_raw for known non-Field extras) instead of field_index's 90-key
// string binary search. Expectations below were captured against the M363 base artifact
// (sha256 ff2d5bc5…c23d, 525,322 B) before this change; this file passes on both the base
// and the M375 wasm. Rust unit tests m375_* additionally assert get(Field) == raw(key) for
// all 90 fields, extra_raw == raw for non-Field keys, and length/resolved_px equivalence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { createAuditKernelSession } from '../../kernel/session.mjs';
import { createOwnKernelLayoutBridge } from '../../src/layout-l2-own/bridge.mjs';
import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import {
  createFullSceneBundle,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';
import {
  makeFixedTextProvider,
  bridgeResultToKeyRectMap,
  readOwnWasm,
} from './helpers.mjs';

const VIEWPORT = Object.freeze({ width: 640, height: 900, dpr: 1 });
const FONT = makeFixedTextProvider({ advance: 10, spaceAdvance: 8, lineHeight: 20 });

function makeHotTree() {
  return {
    templateId: 'm375.field.hot',
    nodes: [{
      key: 'root', tag: 'div',
      style: { display: 'block', width: '600px', paddingLeft: '8px', paddingTop: '6px', boxSizing: 'border-box', fontSize: '16px', lineHeight: '20px' },
      children: [
        { key: 'minH', tag: 'div', style: { display: 'block', width: '100px', minHeight: '40px', boxSizing: 'border-box' } },
        { key: 'minHPct', tag: 'div', style: { display: 'block', width: '100px', height: '20px', minHeight: '50%', boxSizing: 'border-box' } },
        { key: 'maxHPx', tag: 'div', style: { display: 'block', width: '100px', height: '80px', maxHeight: '30px', boxSizing: 'border-box' } },
        { key: 'maxHPct', tag: 'div', style: { display: 'block', width: '100px', height: '80px', maxHeight: '50%', boxSizing: 'border-box' } },
        { key: 'heightPctBox', tag: 'div', style: { display: 'block', width: '200px', height: '100px', boxSizing: 'border-box' }, children: [
          { key: 'heightPctChild', tag: 'div', style: { display: 'block', height: '50%', boxSizing: 'border-box' } },
        ] },
        { key: 'heightPctZero', tag: 'div', style: { display: 'block', width: '100px', height: '50%', boxSizing: 'border-box' } },
        { key: 'aspect', tag: 'div', style: { display: 'block', width: '160px', aspectRatio: '16 / 9', boxSizing: 'border-box' } },
        { key: 'aspectAuto', tag: 'div', style: { display: 'block', width: '90px', height: '20px', aspectRatio: 'auto', boxSizing: 'border-box' } },
        { key: 'lineClamp', tag: 'div', style: { display: 'block', width: '22px', height: '200px', fontSize: '16px', lineHeight: '20px', webkitLineClamp: '2', overflow: 'hidden' }, text: 'aa bb cc dd ee' },
        { key: 'lineClampNone', tag: 'div', style: { display: 'block', width: '22px', height: '40px', fontSize: '16px', lineHeight: '20px', overflow: 'hidden' }, text: 'aa bb' },
        { key: 'ovHidden', tag: 'div', style: { display: 'block', width: '120px', height: '30px', overflow: 'hidden', boxSizing: 'border-box' } },
        { key: 'ovVisible', tag: 'div', style: { display: 'block', width: '120px', height: '30px', overflow: 'visible', boxSizing: 'border-box' }, text: 'vis' },
        { key: 'ovExtra', tag: 'div', style: { display: 'block', width: '120px', height: '30px', overflow: 'hidden', overflowX: 'visible', overflowY: 'scroll', boxSizing: 'border-box' } },
        { key: 'ovExtraY', tag: 'div', style: { display: 'block', width: '120px', height: '30px', overflow: 'hidden', overflowY: 'scroll', boxSizing: 'border-box' } },
        { key: 'floatLeft', tag: 'div', style: { display: 'block', width: '80px', height: '24px', float: 'left', boxSizing: 'border-box' } },
        { key: 'marginAuto', tag: 'div', style: { display: 'block', width: '100px', height: '30px', marginLeft: 'auto', marginRight: 'auto', marginTop: 'auto', marginBottom: 'auto', boxSizing: 'border-box' } },
        { key: 'textAlignRtl', tag: 'div', style: { display: 'block', width: '120px', height: '20px', direction: 'rtl', textAlign: 'start', boxSizing: 'border-box' }, text: 'ab' },
        { key: 'containerSize', tag: 'div', style: { display: 'block', width: '150px', height: '30px', containerType: 'size', boxSizing: 'border-box' } },
        { key: 'wsPre', tag: 'div', style: { display: 'block', width: '120px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'pre' }, text: 'a b' },
        { key: 'wsNowrap', tag: 'div', style: { display: 'block', width: '120px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'nowrap' }, text: 'aa bb cc dd ee ff' },
        { key: 'fontEm', tag: 'div', style: { display: 'block', width: '150px', fontSize: '1.5em', lineHeight: '1.5' }, text: 'fg' },
        { key: 'fontCh', tag: 'div', style: { display: 'block', width: '120px', fontSize: '2ch', lineHeight: '20px', chWidth: '8px' }, text: 'ch' },
        { key: 'fontDefault', tag: 'div', style: { display: 'block', width: '120px', height: '20px' }, text: 'def' },
        { key: 'edgeUnits', tag: 'div', style: {
          display: 'block', width: '200px', height: '20px', boxSizing: 'border-box', chWidth: '6px',
          marginTop: '1rem', marginRight: '2em', marginBottom: '10%', marginLeft: '1ch',
          paddingTop: '5px', paddingRight: '10%', paddingBottom: '1em', paddingLeft: '2rem',
          borderLeftWidth: '1px', borderRightWidth: '2px', borderTopWidth: '1ch', borderBottomWidth: '0.1rem',
        } },
        { key: 'dynLen', tag: 'div', style: { display: 'block', width: 'min(25rem, 100%)', height: 'calc(10px + 2em)', fontSize: '10px', marginLeft: 'calc(5px + 1em)', boxSizing: 'border-box' }, text: 'dyn' },
        { key: 'flexBox', tag: 'div', style: { display: 'flex', width: '200px', height: '40px', boxSizing: 'border-box' }, children: [
          { key: 'flexA', tag: 'div', style: { display: 'block', flexGrow: '1', flexBasis: '50px', height: '20px' } },
          { key: 'flexB', tag: 'div', style: { display: 'block', flexGrow: '2', flexBasis: '50px', height: '20px' } },
        ] },
        { key: 'gridBox', tag: 'div', style: { display: 'grid', width: '200px', height: '40px', gridTemplateColumns: '1fr 2fr', boxSizing: 'border-box' }, children: [
          { key: 'gridA', tag: 'div', style: { display: 'block', height: '10px' } },
          { key: 'gridB', tag: 'div', style: { display: 'block', height: '10px' } },
        ] },
        { key: 'gridAreaBox', tag: 'div', style: { display: 'grid', width: '200px', height: '40px', gridTemplateColumns: '1fr 1fr', gridAutoColumns: '20px', gridAutoRows: '15px', gridAutoFlow: 'column dense', gridTemplateAreas: '"a b"', boxSizing: 'border-box' }, children: [
          { key: 'gridAreaA', tag: 'div', style: { display: 'block', gridArea: 'a', height: '10px' } },
          { key: 'gridAreaB', tag: 'div', style: { display: 'block', gridArea: 'b', height: '12px' } },
        ] },
        { key: 'tableBox', tag: 'div', style: { display: 'table', width: '150px', borderCollapse: 'collapse', borderSpacing: '2px' }, children: [
          { key: 'tableCaption', tag: 'div', style: { display: 'table-caption', captionSide: 'top', width: '150px', height: '12px' } },
          { key: 'tableCell', tag: 'div', style: { display: 'table-cell', width: '150px', height: '20px', verticalAlign: 'middle' }, text: 'tc' },
          { key: 'tableRow', tag: 'div', style: { display: 'table-row' } },
        ] },
        { key: 'multiCol', tag: 'div', style: { display: 'block', width: '200px', columns: '2', columnGap: '10px', columnFill: 'balance', boxSizing: 'border-box' }, children: [
          { key: 'mcA', tag: 'div', style: { display: 'block', height: '10px' } },
          { key: 'mcB', tag: 'div', style: { display: 'block', height: '10px' } },
        ] },
      ],
    }],
  };
}

const DELTA_1 = { nodes: [
  { key: 'minH', style: { width: '140px' } },
  { key: 'minHPct', style: { height: '30px' } },
  { key: 'maxHPx', style: { maxHeight: '50px' } },
  { key: 'maxHPct', style: { height: '60px' } },
  { key: 'aspect', style: { width: '200px' } },
  { key: 'lineClamp', style: { webkitLineClamp: '3', height: '120px' } },
  { key: 'lineClampNone', style: { webkitLineClamp: '1' } },
  { key: 'ovHidden', style: { overflow: 'visible' } },
  { key: 'ovExtra', style: { overflowY: 'hidden', overflowX: 'hidden' } },
  { key: 'marginAuto', style: { width: '140px', marginLeft: '10px' } },
  { key: 'textAlignRtl', style: { direction: 'ltr', textAlign: 'center' } },
  { key: 'containerSize', style: { containerType: 'inline-size' } },
  { key: 'fontEm', style: { fontSize: '1.25em' } },
  { key: 'edgeUnits', style: { marginTop: '2rem', paddingLeft: '1em' } },
  { key: 'dynLen', style: { width: 'min(20rem, 100%)' } },
] };

const DELTA_2 = { nodes: [
  { key: 'flexA', style: { flexGrow: '3' } },
  { key: 'gridBox', style: { gridTemplateColumns: '2fr 1fr' } },
  { key: 'gridAreaA', style: { gridArea: 'b' } },
  { key: 'gridAreaB', style: { gridArea: 'a' } },
  { key: 'tableCell', style: { verticalAlign: 'bottom' } },
  { key: 'multiCol', style: { columns: '3' } },
  { key: 'minH', style: { minHeight: '60px', height: '20px' } },
  { key: 'ovExtraY', style: { overflowY: 'visible', overflow: 'visible' } },
  { key: 'lineClamp', style: { height: '80px' } },
] };

function rectMapObject(map) {
  const out = {};
  for (const key of [...map.keys()].sort()) {
    out[key] = [...map.get(key)].map((v) => Math.fround(v));
  }
  return out;
}

function boxesSoAObject(res) {
  const b = res.boxesSoA;
  const out = {};
  for (let i = 0; i < b.nodeKeys.length; i += 1) {
    out[String(b.nodeKeys[i])] = [b.x[i], b.y[i], b.w[i], b.h[i]].map((v) => Math.fround(v));
  }
  return out;
}

function hashJson(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function assertRect(map, key, expected, tolerance = 1e-5) {
  const actual = map.get(key);
  assert.ok(actual, `missing rect for ${key}`);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) <= tolerance,
      `${key}[${i}] expected ${expected[i]}, got ${actual[i]}`,
    );
  }
}

// Full-map SHA-256 of the base artifact (M363, 525,322 B) fixture output; covers every
// converted hot key (minHeight/maxHeight/height %, aspectRatio, webkitLineClamp, overflow,
// float, boxSizing, margin auto, whiteSpace, direction/textAlign, containerType, font
// size/line-height Field resolution, edge units, dynamic lengths).
const MOUNT_HASH = '578000c2500005ddc28ccc9141169aa021a88e81bcd998ad4203789965dbc1dc';
const DELTA1_HASH = '0a71ef1e75214af101e3a87ffbb38fbde3c651455b99cdaca862ba024908d73c';
const DELTA2_HASH = 'c51a73baa5a7d6562bb406a7387eaf8ccc9be7c25e9d423a1a9ed5de10e4341e';
const CASES_HASH = '436ab998869618aad86ac38f70ad31e980f3a1ec25f373d0454b2c2440013861';

const MOUNT_RECTS = [
  ['root', [0, 0, 600, 1083.800048828125]],
  ['minH', [8, 6, 100, 40]],
  ['minHPct', [8, 46, 100, 20]],
  ['maxHPx', [8, 66, 100, 30]],
  ['maxHPct', [8, 96, 100, 80]],
  ['heightPctChild', [8, 176, 200, 50]],
  ['heightPctZero', [8, 276, 100, 0]],
  ['aspect', [8, 276, 160, 90]],
  ['aspectAuto', [8, 366, 90, 20]],
  ['lineClamp', [8, 386, 22, 40]],
  ['lineClampNone', [8, 426, 22, 40]],
  ['ovHidden', [8, 466, 120, 30]],
  ['ovExtra', [8, 526, 120, 30]],
  ['ovExtraY', [8, 556, 120, 30]],
  ['floatLeft', [8, 586, 80, 24]],
  ['marginAuto', [254, 586, 100, 30]],
  ['textAlignRtl', [8, 616, 120, 20]],
  ['containerSize', [8, 636, 150, 30]],
  ['wsPre', [8, 666, 120, 20]],
  ['wsNowrap', [8, 686, 120, 20]],
  ['fontEm', [8, 706, 150, 54]],
  ['fontCh', [8, 760, 120, 20]],
  ['fontDefault', [8, 780, 120, 20]],
  ['edgeUnits', [14, 816, 200, 28.600000381469727]],
  ['dynLen', [23, 903.7999877929688, 400, 30]],
];

const DELTA1_RECTS = [
  ['minH', [8, 6, 140, 40]],
  ['minHPct', [8, 46, 100, 30]],
  ['maxHPx', [8, 76, 100, 50]],
  ['maxHPct', [8, 126, 100, 60]],
  ['heightPctBox', [8, 186, 200, 100]],
  ['heightPctChild', [8, 186, 200, 50]],
  ['aspect', [8, 286, 200, 112.5]],
  ['lineClamp', [8, 418.5, 22, 60]],
  ['lineClampNone', [8, 478.5, 22, 20]],
  ['marginAuto', [18, 618.5, 140, 30]],
  ['containerSize', [8, 668.5, 150, 30]],
  ['fontEm', [8, 738.5, 150, 37.5]],
  ['dynLen', [23, 935.7999877929688, 320, 30]],
];

const DELTA2_RECTS = [
  ['flexA', [8, 985.7999877929688, 110, 20]],
  ['flexB', [118, 985.7999877929688, 90, 20]],
  ['gridA', [8, 1025.800048828125, 133.3333282470703, 10]],
  ['gridB', [141.3333282470703, 1025.800048828125, 66.66666412353516, 10]],
  ['gridAreaA', [108, 1065.800048828125, 100, 10]],
  ['gridAreaB', [8, 1065.800048828125, 100, 12]],
  ['multiCol', [8, 1125.800048828125, 200, 10]],
  ['mcA', [8, 1125.800048828125, 60, 10]],
  ['mcB', [78, 1125.800048828125, 60, 10]],
  ['minH', [8, 6, 140, 60]],
  ['lineClamp', [8, 438.5, 22, 60]],
];

const CASES_BASE = {
  'known-trim': { root: [0, 0, 105, 40] },
  'extra-trim': { root: [0, 0, 100, 40] },
  case: { root: [0, 0, 80, 40] },
  blank: { root: [0, 0, 200, 0] },
  ovY: { root: [0, 0, 50, 20] },
  'unknown-values': { root: [0, 0, 60, 20] },
  minBlank: { root: [0, 0, 100, 25] },
  valueCase: { root: [0, 0, 70, 30] },
  disableFixExtra: { root: [0, 0, 100, 15], child: [0, 0, 100, 15] },
  fieldOverrideExtra: { root: [0, 0, 80, 30], child: [0, 0, 80, 15] },
};

test('M375 Field fast path keeps hot box geometry and delta cache results bit-identical to base', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const m = bridge.mount('hot', makeHotTree(), { treeKey: 'm375:hot', viewport: VIEWPORT });
    assert.equal(m.status, 0);
    assert.equal(m.ok, true);
    const rects = bridgeResultToKeyRectMap(m);
    assert.equal(rects.size, 43);
    assert.equal(hashJson(rectMapObject(rects)), MOUNT_HASH);
    for (const [key, expected] of MOUNT_RECTS) assertRect(rects, key, expected);
    assert.equal(rects.get('lineClamp')[3], 40, 'webkitLineClamp 2 lines clamps 200px height to 40');
    assert.equal(rects.get('lineClampNone')[3], 40, 'absent webkitLineClamp keeps explicit height');

    const d1 = bridge.updateInstance('hot', DELTA_1);
    assert.equal(d1.status, 0);
    const r1 = bridgeResultToKeyRectMap(d1);
    assert.equal(hashJson(rectMapObject(r1)), DELTA1_HASH);
    for (const [key, expected] of DELTA1_RECTS) assertRect(r1, key, expected);

    const d2 = bridge.updateInstance('hot', DELTA_2);
    assert.equal(d2.status, 0);
    const r2 = bridgeResultToKeyRectMap(d2);
    assert.equal(hashJson(rectMapObject(r2)), DELTA2_HASH);
    for (const [key, expected] of DELTA2_RECTS) assertRect(r2, key, expected);

    const m2 = bridge.mount('hot2', makeHotTree(), { treeKey: 'm375:hot2', viewport: VIEWPORT });
    assert.equal(m2.status, 0);
    const fresh = bridgeResultToKeyRectMap(m2);
    assert.equal(hashJson(rectMapObject(fresh)), MOUNT_HASH, 'fresh remount matches base hash');
    for (const key of rects.keys()) {
      assert.deepEqual(
        [...fresh.get(key)].map((v) => Math.fround(v)),
        [...rects.get(key)].map((v) => Math.fround(v)),
        `${key} remount matches initial mount`,
      );
    }
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('M375 extras/unknown keys/trim/case/blank fallback match base boxes via session.mountTree', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  try {
    const cases = {
      'known-trim': { display: 'block', width: ' 100px ', height: ' 40px ', paddingLeft: ' 5px ' },
      'extra-trim': { display: 'block', width: ' 100px ', height: ' 40px ', zzzUnknown: '  x  ', overflowY: '  hidden  ' },
      case: { display: 'block', width: '80px', height: '40px', Height: '99px', WIDTH: '70px' },
      blank: { display: 'block', width: '   ', height: '  ', minHeight: '   ', zzzUnknown: '   ' },
      ovY: { display: 'block', width: '50px', height: '20px', overflow: 'hidden', overflowY: 'visible' },
      'unknown-values': { display: 'block', width: '60px', height: '20px', zzzA: '   ', zzzB: '  q  ', overflowY: '  visible  ' },
      minBlank: { display: 'block', width: '100px', height: '25px', minHeight: '   ', maxHeight: '  ' },
      valueCase: { display: 'block', width: '70px', height: '30px', overflow: 'HIDDEN', whiteSpace: 'PRE', boxSizing: 'BORDER-BOX' },
      disableFixExtra: { display: 'grid', width: '100px', gridTemplateColumns: '1fr', __typoraDisableFlexWrapCrossIntrinsicFix: '1' },
      fieldOverrideExtra: { display: 'block', width: '80px', height: '40px', minHeight: '10px', MinHeight: '99px', maxHeight: '30px', MaxHeight: '99px', webkitLineClamp: '2', WebkitLineClamp: '9' },
    };
    const actualCases = {};
    for (const [name, style] of Object.entries(cases)) {
      const nodes = [{ key: 'root', tag: 'div', style }];
      if (name === 'disableFixExtra' || name === 'fieldOverrideExtra') {
        nodes.push({ key: 'child', tag: 'div', parentKey: 'root', style: { display: 'block', height: '15px' } });
      }
      const res = session.mountTree(`case:${name}`, { viewport: { width: 200, height: 100, dpr: 1 }, nodes });
      assert.equal(res.status, 0, `${name}: mount status`);
      actualCases[name] = boxesSoAObject(res);
      assert.deepEqual(actualCases[name], CASES_BASE[name], `${name}: base boxes`);
    }
    assert.equal(hashJson(actualCases), CASES_HASH);
  } finally {
    session.disposeAll();
  }
});

test('M375 session delta with extras/trim/case keeps base boxes', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  try {
    const res1 = session.mountTree('dExtra', {
      viewport: { width: 200, height: 100, dpr: 1 },
      nodes: [
        {
          key: 'root', tag: 'div',
          style: {
            display: 'block', width: '120px', height: '40px', overflow: 'hidden',
            overflowY: 'visible', minHeight: '20px', zzzUnknown: '  keep  ',
            __typoraDisableFlexWrapCrossIntrinsicFix: '0',
          },
        },
        { key: 'child', tag: 'div', parentKey: 'root', style: { display: 'block', width: '50px', height: '15px' } },
      ],
    });
    assert.equal(res1.status, 0);
    assert.deepEqual(boxesSoAObject(res1), { root: [0, 0, 120, 40], child: [0, 0, 50, 15] });
    const res2 = session.updateDelta('dExtra', {
      nodes: [{
        key: 'root',
        style: {
          display: 'block', width: ' 90px ', height: '80px', overflow: 'visible',
          overflowY: '  scroll  ', minHeight: ' 60px ', zzzUnknown: '  changed  ',
          Height: ' 123px ',
        },
      }],
    });
    assert.equal(res2.status, 0);
    assert.deepEqual(boxesSoAObject(res2), { root: [0, 0, 90, 80], child: [0, 0, 50, 15] });
  } finally {
    session.disposeAll();
  }
});

test('M375 241-node FULL computeKernelBoxReport hash stays on base baseline 8f3ea1b6...fb83', async () => {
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
  } finally {
    try { h.dispose?.(); } catch {}
  }
});
