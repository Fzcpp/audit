// M465 S6-2: v2 128-word StyleRecord reader parity for air-input.
// Proves hit-test readStyleInfo / defaultStyleOfNode / hitTestDocument and the
// bridge overflow + touch gesture readers produce identical results for an
// 80-word v1 record and the equivalent 128-word v2 row.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  readStyleInfo, defaultStyleOfNode, hitTestDocument,
} from '../../src/air-input/hit-test.mjs';
import { createAirInputBridge as createAirInputBridgeCore } from '../../src/air-input/index.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import {
  DISPLAY, OVERFLOW, POINTER_EVENTS, POSITION, STYLE_U32, VISIBILITY,
  createStyleRecord, writeStyleF32, writeStyleI32, writeStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import {
  STYLE_RECORD_V2_STRIDE_WORDS, STYLE_V2_KIND, STYLE_V2_REV1_WORD, STYLE_V2_WORD,
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';
import { getHitCore } from './helpers.mjs';

const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });

function v2FromFields(fields) {
  return encodeStyleRecordV2(fields || {});
}

function withV2Words(fields, extra) {
  const row = encodeStyleRecordV2(fields || {});
  if (extra) {
    for (const [word, value] of Object.entries(extra)) row[Number(word)] = value >>> 0;
  }
  return row;
}

function v1Record(apply) {
  const rec = createStyleRecord();
  apply(rec);
  return rec;
}

function infoSnapshot(info) {
  return {
    displayNone: info.displayNone,
    visibilityHidden: info.visibilityHidden,
    pointerEventsNone: info.pointerEventsNone,
    zIndex: info.zIndex,
    effectiveZ: info.effectiveZ,
    stackingContext: info.stackingContext,
    visibilityState: info.visibilityState,
    pointerState: info.pointerState,
    overflowClipX: info.overflowClipX,
    overflowClipY: info.overflowClipY,
    positionStr: info.positionStr,
    displaySpecified: info.displaySpecified,
    displayContents: info.displayContents,
  };
}

test('M465 hit-test: readStyleInfo v1 record vs v2 row parity (display/position/overflow/vis/pe/z/opacity/transform)', () => {
  const cases = [
    {
      name: 'defaults',
      v1: (r) => {},
      v2: v2FromFields({}),
    },
    {
      name: 'display:none',
      v1: (r) => writeStyleU32(r, STYLE_U32.DISPLAY, DISPLAY.NONE),
      v2: v2FromFields({ display: 'none' }),
    },
    {
      name: 'display:contents',
      v1: (r) => writeStyleU32(r, STYLE_U32.DISPLAY, DISPLAY.CONTENTS),
      v2: v2FromFields({ display: 'contents' }),
    },
    {
      name: 'display:flex position:relative z-index:5 opacity:0.5',
      v1: (r) => {
        writeStyleU32(r, STYLE_U32.DISPLAY, DISPLAY.FLEX);
        writeStyleU32(r, STYLE_U32.POSITION, POSITION.RELATIVE);
        writeStyleI32(r, STYLE_U32.Z_INDEX, 5);
        writeStyleF32(r, STYLE_U32.OPACITY, 0.5);
      },
      v2: v2FromFields({
        display: 'flex', position: 'relative', zIndex: 5, opacity: 0.5,
      }),
    },
    {
      name: 'display:grid position:absolute z-index:-3 opacity:0.25',
      v1: (r) => {
        writeStyleU32(r, STYLE_U32.DISPLAY, DISPLAY.GRID);
        writeStyleU32(r, STYLE_U32.POSITION, POSITION.ABSOLUTE);
        writeStyleI32(r, STYLE_U32.Z_INDEX, -3);
        writeStyleF32(r, STYLE_U32.OPACITY, 0.25);
      },
      v2: v2FromFields({
        display: 'grid', position: 'absolute', zIndex: -3, opacity: 0.25,
      }),
    },
    {
      name: 'visibility:hidden pointer-events:none',
      v1: (r) => {
        writeStyleU32(r, STYLE_U32.VISIBILITY, VISIBILITY.HIDDEN);
        writeStyleU32(r, STYLE_U32.POINTER_EVENTS, POINTER_EVENTS.NONE);
      },
      v2: withV2Words({}, { 87: VISIBILITY.HIDDEN, 88: POINTER_EVENTS.NONE }),
    },
    {
      name: 'visibility:collapse pointer-events:auto',
      v1: (r) => {
        writeStyleU32(r, STYLE_U32.VISIBILITY, VISIBILITY.COLLAPSE);
        writeStyleU32(r, STYLE_U32.POINTER_EVENTS, POINTER_EVENTS.AUTO);
      },
      v2: withV2Words({}, { 87: VISIBILITY.COLLAPSE, 88: POINTER_EVENTS.AUTO }),
    },
    {
      name: 'overflow hidden/auto',
      v1: (r) => {
        writeStyleU32(r, STYLE_U32.OVERFLOW_X, OVERFLOW.HIDDEN);
        writeStyleU32(r, STYLE_U32.OVERFLOW_Y, OVERFLOW.AUTO);
      },
      v2: v2FromFields({ overflowX: 'hidden', overflowY: 'auto' }),
    },
    {
      name: 'overflow clip/scroll',
      v1: (r) => {
        writeStyleU32(r, STYLE_U32.OVERFLOW_X, OVERFLOW.CLIP);
        writeStyleU32(r, STYLE_U32.OVERFLOW_Y, OVERFLOW.SCROLL);
      },
      v2: v2FromFields({ overflowX: 'clip', overflowY: 'scroll' }),
    },
    {
      name: 'transform ref present (stacking context)',
      v1: (r) => {
        writeStyleU32(r, STYLE_U32.DISPLAY, DISPLAY.BLOCK);
        writeStyleU32(r, STYLE_U32.POSITION, POSITION.RELATIVE);
        writeStyleU32(r, STYLE_U32.TRANSFORM_REF, 2);
      },
      v2: withV2Words({ display: 'block', position: 'relative' }, { 110: 1 }),
    },
    {
      name: 'position:fixed + z-index',
      v1: (r) => {
        writeStyleU32(r, STYLE_U32.DISPLAY, DISPLAY.BLOCK);
        writeStyleU32(r, STYLE_U32.POSITION, POSITION.FIXED);
        writeStyleI32(r, STYLE_U32.Z_INDEX, 7);
      },
      v2: v2FromFields({ display: 'block', position: 'fixed', zIndex: 7 }),
    },
  ];

  for (const c of cases) {
    const v1Info = readStyleInfo(v1Record(c.v1));
    const v2Info = readStyleInfo(c.v2);
    assert.deepEqual(infoSnapshot(v2Info), infoSnapshot(v1Info), `${c.name}: snapshot`);
    assert.deepEqual(Object.keys(v2Info), Object.keys(v1Info), `${c.name}: enumerable keys`);
  }
});

test('M465 hit-test: v2 rev1 displayOverride (word 120) overrides word 1 like the v1 display slot', () => {
  const base = encodeStyleRecordV2({ display: 'block' });
  base[STYLE_V2_WORD.SCHEMA_REV] = 1;
  base[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] = 1; // none
  const infoNone = readStyleInfo(base);
  assert.equal(infoNone.displayNone, true);
  assert.equal(infoNone.displayContents, false);

  const contents = encodeStyleRecordV2({ display: 'block' });
  contents[STYLE_V2_WORD.SCHEMA_REV] = 1;
  contents[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] = 12; // contents
  const infoContents = readStyleInfo(contents);
  assert.equal(infoContents.displayContents, true);
  assert.equal(infoContents.displayNone, false);

  const v1None = readStyleInfo(v1Record((r) => writeStyleU32(r, STYLE_U32.DISPLAY, DISPLAY.NONE)));
  assert.deepEqual(infoSnapshot(infoNone), infoSnapshot(v1None), 'rev1 none override == v1 DISPLAY.NONE');
  const v1Contents = readStyleInfo(v1Record((r) => writeStyleU32(r, STYLE_U32.DISPLAY, DISPLAY.CONTENTS)));
  assert.deepEqual(infoSnapshot(infoContents), infoSnapshot(v1Contents), 'rev1 contents override == v1 DISPLAY.CONTENTS');
});

test('M465 hit-test: v2 opacity kind/value words decode like v1 OPACITY f32 slot', () => {
  const row = encodeStyleRecordV2({ opacity: 0.25 });
  assert.equal(row[STYLE_V2_WORD.OPACITY_KIND], STYLE_V2_KIND.scalar.value);
  const v2Info = readStyleInfo(row);
  const v1Info = readStyleInfo(v1Record((r) => writeStyleF32(r, STYLE_U32.OPACITY, 0.25)));
  assert.equal(v2Info.stackingContext, true);
  assert.equal(v1Info.stackingContext, true);
  assert.deepEqual(infoSnapshot(v2Info), infoSnapshot(v1Info));
});

test('M465 hit-test: defaultStyleOfNode prefers styleRecordV2 over styleRecord', () => {
  const node = { nodeType: 1 };
  node.styleRecord = v1Record((r) => writeStyleU32(r, STYLE_U32.DISPLAY, DISPLAY.BLOCK));
  node.styleRecordV2 = v2FromFields({ display: 'none' });
  assert.equal(defaultStyleOfNode(node), node.styleRecordV2);
  assert.equal(readStyleInfo(defaultStyleOfNode(node)).displayNone, true);
  delete node.styleRecordV2;
  assert.equal(defaultStyleOfNode(node), node.styleRecord);
  assert.equal(readStyleInfo(defaultStyleOfNode(node)).displayNone, false);
});

test('M465 hit-test: hitTestDocument v1 vs v2 row parity (display none / visibility hidden / pointer-events none)', () => {
  function run(applyStyle) {
    const d = createVirtualDocument();
    d.body.innerHTML = '<div id="target"></div>';
    const target = d.getElementById('target');
    applyStyle(target);
    const layout = new Map([[target, { x: 0, y: 0, width: 100, height: 100 }]]);
    const hit = hitTestDocument({
      doc: d, x: 10, y: 10, getLayoutOf: (n) => layout.get(n) || null,
    });
    return { hit: !!hit && hit.target === target, path: hit && hit.path ? hit.path.length : 0 };
  }
  const pairs = [
    [
      'display:none',
      (n) => { n.styleRecord = v1Record((r) => writeStyleU32(r, STYLE_U32.DISPLAY, DISPLAY.NONE)); },
      (n) => { n.styleRecordV2 = v2FromFields({ display: 'none' }); },
    ],
    [
      'visibility:hidden',
      (n) => { n.styleRecord = v1Record((r) => writeStyleU32(r, STYLE_U32.VISIBILITY, VISIBILITY.HIDDEN)); },
      (n) => { n.styleRecordV2 = withV2Words({}, { 87: VISIBILITY.HIDDEN }); },
    ],
    [
      'pointer-events:none',
      (n) => { n.styleRecord = v1Record((r) => writeStyleU32(r, STYLE_U32.POINTER_EVENTS, POINTER_EVENTS.NONE)); },
      (n) => { n.styleRecordV2 = withV2Words({}, { 88: POINTER_EVENTS.NONE }); },
    ],
  ];
  for (const [name, applyV1, applyV2] of pairs) {
    assert.deepEqual(run(applyV2), run(applyV1), `${name}: hit-test parity`);
  }
});

function bridgeScene(applyStyle) {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="sc"><div id="item">x</div></div>';
  const sc = d.getElementById('sc');
  const item = d.getElementById('item');
  applyStyle(sc);
  const layout = new Map([
    [sc, { x: 0, y: 0, width: 200, height: 100 }],
    [item, { x: 10, y: 10, width: 50, height: 300 }],
  ]);
  const bridge = createAirInputBridge({
    doc: d,
    getLayoutOf: (n) => layout.get(n) || null,
    viewport: { width: 1000, height: 700, dpr: 1 },
  });
  return { d, bridge, sc, item };
}

test('M465 bridge: overflowAxesOf v1 record vs v2 row parity (wheel scroll chain)', () => {
  const cases = [
    ['auto', OVERFLOW.AUTO, 'auto', 100],
    ['hidden', OVERFLOW.HIDDEN, 'hidden', 0],
    ['scroll', OVERFLOW.SCROLL, 'scroll', 100],
    ['visible', OVERFLOW.VISIBLE, 'visible', 0],
    ['clip', OVERFLOW.CLIP, 'clip', 0],
  ];
  for (const [name, v1Code, v2Keyword, expected] of cases) {
    const v1 = bridgeScene((n) => {
      n.styleRecord = v1Record((r) => {
        writeStyleU32(r, STYLE_U32.OVERFLOW_X, v1Code);
        writeStyleU32(r, STYLE_U32.OVERFLOW_Y, v1Code);
      });
    });
    const v2 = bridgeScene((n) => {
      n.styleRecordV2 = v2FromFields({ overflowX: v2Keyword, overflowY: v2Keyword });
    });
    const wheel = { type: 'wheel', x: 20, y: 20, button: 0, buttons: 0, deltaX: 0, deltaY: 100, deltaMode: 0, timeStamp: 1 };
    v1.bridge.handleInput(wheel);
    v2.bridge.handleInput(wheel);
    assert.equal(v1.sc.scrollTop, expected, `${name}: v1`);
    assert.equal(v2.sc.scrollTop, v1.sc.scrollTop, `${name}: v2 parity`);
    v1.bridge.dispose();
    v2.bridge.dispose();
  }
});

test('M465 bridge: gestureOverflowAxesOf v1 record vs v2 row parity (touch pan takeover)', () => {
  function touchRun(applyStyle) {
    const { bridge, item } = bridgeScene(applyStyle);
    const log = [];
    for (const t of ['pointerdown', 'pointermove', 'pointercancel', 'pointerup']) {
      item.addEventListener(t, (e) => log.push(e.type));
    }
    bridge.handleInput({ type: 'touchstart', x: 30, y: 30, button: 0, buttons: 1, identifier: 9, timeStamp: 1 });
    const moveResult = bridge.handleInput({ type: 'touchmove', x: 30, y: 70, button: 0, buttons: 1, identifier: 9, timeStamp: 2 });
    bridge.handleInput({ type: 'touchend', x: 30, y: 95, button: 0, buttons: 0, identifier: 9, timeStamp: 3 });
    const cancels = bridge.getState().stats.touchScrollCancels;
    bridge.dispose();
    return { log, moveResult, cancels };
  }
  const v1Auto = touchRun((n) => {
    n.styleRecord = v1Record((r) => {
      writeStyleU32(r, STYLE_U32.OVERFLOW_X, OVERFLOW.VISIBLE);
      writeStyleU32(r, STYLE_U32.OVERFLOW_Y, OVERFLOW.AUTO);
    });
  });
  const v2Auto = touchRun((n) => {
    n.styleRecordV2 = v2FromFields({ overflowX: 'visible', overflowY: 'auto' });
  });
  assert.deepEqual(v2Auto, v1Auto, 'overflow-y:auto takeover parity');
  assert.equal(v2Auto.moveResult, false);
  assert.equal(v2Auto.cancels, 1);

  const v1Hidden = touchRun((n) => {
    n.styleRecord = v1Record((r) => {
      writeStyleU32(r, STYLE_U32.OVERFLOW_X, OVERFLOW.VISIBLE);
      writeStyleU32(r, STYLE_U32.OVERFLOW_Y, OVERFLOW.HIDDEN);
    });
  });
  const v2Hidden = touchRun((n) => {
    n.styleRecordV2 = v2FromFields({ overflowX: 'visible', overflowY: 'hidden' });
  });
  assert.deepEqual(v2Hidden, v1Hidden, 'overflow-y:hidden non-gesture parity');
  assert.equal(v2Hidden.cancels, 0);

  // A v2 row's v1 slots 50/51 hold v2 words 50/51 (top/left layout words),
  // which must not be mistaken for overflow enum codes.
  const row = encodeStyleRecordV2({ overflowX: 'hidden', overflowY: 'hidden' });
  assert.equal(row[STYLE_V2_WORD.OVERFLOW_X], 2);
  assert.equal(row[STYLE_V2_WORD.OVERFLOW_Y], 2);
  assert.equal(row.length, STYLE_RECORD_V2_STRIDE_WORDS);
});
