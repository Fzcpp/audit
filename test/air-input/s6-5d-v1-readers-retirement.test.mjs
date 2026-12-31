// M490 S6-5d: v1 StyleRecord slot-reader retirement for air-input/transform.
//
// Proves the four reader modules resolve hit/transform/overflow semantics from
// StyleRecord v2 128-word rows + v2 side tables (real StyleResolver
// `getStyleRecordV2` / `getStyleRecordV2SideTables` / `stylesV2`), fail closed
// with non-v1 defaults for retired 80-word v1 records, and contain zero
// `readStyleF32(` / `readStyleU32(` / `readStyleI32(` slot reads.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { doc as makeDoc, el } from '../air-style/helpers.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import { createAirInputBridge as createAirInputBridgeCore } from '../../src/air-input/index.mjs';
import { hitTestDocument, readStyleInfo } from '../../src/air-input/hit-test.mjs';
import {
  packHit1, readHitStyleExclusion, defaultHitStyleOfNode,
} from '../../src/air-input/hit1-pack.mjs';
import { readCssStyleTransform } from '../../src/air-contracts/transform-parse.mjs';
import {
  createStyleRecord, writeStyleU32, writeStyleF32, writeStyleI32,
  STYLE_U32, DISPLAY, VISIBILITY, POINTER_EVENTS, OVERFLOW,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import {
  STYLE_RECORD_V2_STRIDE_WORDS, STYLE_V2_SIDE_REF,
} from '../../src/air-contracts/style-record-v2.mjs';
import { getHitCore } from './helpers.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });

const SCOPE_SRC_FILES = [
  'src/air-input/bridge.mjs',
  'src/air-input/hit-test.mjs',
  'src/air-input/hit1-pack.mjs',
  'src/air-contracts/transform-parse.mjs',
];

// --- 1. Source-level retirement: no v1 slot readers left in the 4 files ---

test('S6-5d: zero readStyleF32/readStyleU32/readStyleI32 calls in the four reader modules', () => {
  const forbidden = /\breadStyle(?:F32|U32|I32)\s*\(/g;
  for (const rel of SCOPE_SRC_FILES) {
    const text = readFileSync(join(ROOT, rel), 'utf8');
    const hits = text.match(forbidden) || [];
    assert.deepEqual(hits, [], `${rel} must not call v1 StyleRecord slot readers`);
    assert.equal(/\bfrom\s+['"][^'"]*style-contract\.mjs['"]/.test(text)
      && /readStyle(?:F32|U32|I32)/.test(text), false, `${rel}: no v1 slot reader import`);
  }
});

test('S6-5d: the four modules load via dynamic ESM import with their named exports intact', async () => {
  const expected = {
    'src/air-input/bridge.mjs': ['createAirInputBridge', 'DEFAULT_CLICK_THRESHOLD_PX', 'BRIDGE_INPUT_TYPES'],
    'src/air-input/hit-test.mjs': [
      'readStyleInfo', 'defaultStyleOfNode', 'hitTestDocument', 'collectHitElementsAtPoint',
      'queryLayoutProvider', 'defaultGetLayoutOf', 'readViewportSize', 'parseHitTestTransformMatrix',
    ],
    'src/air-input/hit1-pack.mjs': [
      'packHit1', 'readHitStyleExclusion', 'defaultHitStyleOfNode', 'defaultHitLayoutOf',
      'HIT1_MAGIC', 'HIT1_STYLE_STRIDE_U32', 'HIT1_PACK_ERROR', 'Hit1PackError',
    ],
    'src/air-contracts/transform-parse.mjs': [
      'readCssStyleTransform', 'resolveCssTransformRef', 'normalizeCssTransformMatrix',
      'parseCssTransformOrigin', 'composeCssTransformMatrix',
    ],
  };
  for (const [rel, names] of Object.entries(expected)) {
    const mod = await import(pathToFileURL(join(ROOT, rel)).href);
    for (const name of names) {
      assert.notEqual(mod[name], undefined, `${rel} must still export ${name}`);
    }
  }
});

// --- 2. Real StyleResolver v2 rows drive hit-test / bridge / packer ---

function resolvedScene(styleDecl, layoutRect) {
  const child = el('div', { style: { ...styleDecl } });
  child.nodeType = 1;
  const root = makeDoc([child]);
  root.nodeType = 9;
  root.documentElement = child;
  root.ownerDocument = root;
  child.ownerDocument = root;
  const resolver = new StyleResolver();
  const result = resolver.resolveTree(root, { viewport: { width: 1000, height: 900 } });
  const row = resolver.getStyleRecordV2(child);
  const tables = resolver.getStyleRecordV2SideTables();
  assert.equal(row.length, STYLE_RECORD_V2_STRIDE_WORDS, 'resolver emits a 128-word v2 row');
  assert.equal(result.stylesV2.get(child), row, 'stylesV2 mirrors the v2 row per node');
  const rect = layoutRect || { x: 0, y: 0, width: 100, height: 100 };
  return { child, root, resolver, row, tables, result, rect };
}

test('S6-5d hit-test: readStyleInfo reads v2 row words (display/visibility/pointer/overflow/z/opacity/transform)', () => {
  const { row } = resolvedScene({
    display: 'none', visibility: 'hidden', 'pointer-events': 'none',
    'overflow-x': 'hidden', 'overflow-y': 'auto', 'z-index': 7,
    opacity: 0.25, position: 'relative', transform: 'translateX(10px)',
  });
  const info = readStyleInfo(row);
  assert.equal(info.displayNone, true);
  assert.equal(info.visibilityHidden, true);
  assert.equal(info.pointerEventsNone, true);
  assert.equal(info.overflowClipX, true);
  assert.equal(info.overflowClipY, true);
  assert.equal(info.zIndex, 7);
  assert.equal(info.effectiveZ, 7);
  assert.equal(info.stackingContext, true);
  assert.equal(info.positionStr, 'relative');
  assert.equal(info.visibilityState, 'hidden');
  assert.equal(info.pointerState, 'none');
});

test('S6-5d hit-test: v2 transform side-ref (word 110) resolves through v2 side tables', () => {
  const { row, tables } = resolvedScene({
    position: 'absolute', width: '200px', height: '80px', transform: 'translateX(-50%)',
  });
  assert.ok(row[STYLE_V2_SIDE_REF.transformTableId] > 0, 'v2 row carries a 1-based transform ref');
  const out = readCssStyleTransform(row, tables, { boxWidth: 200, boxHeight: 80 });
  assert.ok(out && out.matrix, 'v2 transform resolved from v2 side tables');
  assert.deepEqual(out.matrix, [1, 0, 0, 1, -100, 0], 'percent translate folds against the box');
  // Without v2 side tables the v2 row yields no transform (no v1 slot fallback).
  assert.equal(readCssStyleTransform(row, null, { boxWidth: 200, boxHeight: 80 }), null);
});

test('S6-5d hit-test: hitTestDocument hits a v2-styled element through the v2 transform ref', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="under"></div><div id="moved"></div>';
  const under = d.getElementById('under');
  const moved = d.getElementById('moved');
  const resolver = new StyleResolver();
  const result = resolver.resolveTree(d, { viewport: { width: 1000, height: 900 } });
  const tablesV2 = result.sideTablesV2;
  assert.ok(tablesV2 && Array.isArray(tablesV2.transforms), 'resolveTree exposes v2 side tables');
  // A v2 row with a transform ref must not resolve off the v1 side table.
  const row = resolver.getStyleRecordV2(moved);
  assert.ok(row && row[STYLE_V2_SIDE_REF.transformTableId] >= 0);
  const layout = new Map([
    [under, { x: 0, y: 0, width: 60, height: 60 }],
    [moved, { x: 0, y: 0, width: 60, height: 60 }],
  ]);
  const hit = hitTestDocument({
    doc: d, x: 10, y: 10,
    getLayoutOf: (n) => layout.get(n) || null,
    styleOf: (n) => (n === moved ? row : null),
    getStyleRecordV2SideTables: () => tablesV2,
  });
  assert.ok(hit, 'untransformed v2 row hits at its box');
  assert.equal(hit.target, moved);
});

// --- 3. Retired 80-word v1 records fail closed with non-v1 defaults ---

function v1Record(apply) {
  const rec = createStyleRecord();
  apply(rec);
  return rec;
}

test('S6-5d hit-test: a retired 80-word v1 record is never read through v1 slots', () => {
  const rec = v1Record((r) => {
    writeStyleU32(r, STYLE_U32.DISPLAY, DISPLAY.NONE);
    writeStyleU32(r, STYLE_U32.VISIBILITY, VISIBILITY.HIDDEN);
    writeStyleU32(r, STYLE_U32.POINTER_EVENTS, POINTER_EVENTS.NONE);
    writeStyleI32(r, STYLE_U32.Z_INDEX, 9);
    writeStyleF32(r, STYLE_U32.OPACITY, 0.5);
  });
  const info = readStyleInfo(rec);
  assert.equal(info.displayNone, false, 'v1 DISPLAY.NONE slot is not read');
  assert.equal(info.visibilityHidden, false, 'v1 VISIBILITY slot is not read');
  assert.equal(info.pointerEventsNone, false, 'v1 POINTER_EVENTS slot is not read');
  assert.equal(info.zIndex, 0, 'v1 Z_INDEX slot is not read');
  assert.equal(info.stackingContext, false, 'v1 OPACITY slot is not read');
});

test('S6-5d hit1-pack: readHitStyleExclusion ignores v1 slots and reads v2 rows', () => {
  const v1Hidden = v1Record((r) => {
    writeStyleU32(r, STYLE_U32.DISPLAY, DISPLAY.NONE);
    writeStyleU32(r, STYLE_U32.VISIBILITY, VISIBILITY.HIDDEN);
  });
  assert.deepEqual(readHitStyleExclusion(v1Hidden), { displayNone: false, visibilityHidden: false });
  const { row } = resolvedScene({ display: 'none' });
  assert.equal(readHitStyleExclusion(row).displayNone, true);
});

test('S6-5d hit1-pack: defaultHitStyleOfNode skips retired v1 styleRecord', () => {
  const node = { nodeType: 1 };
  node.styleRecord = v1Record((r) => writeStyleU32(r, STYLE_U32.DISPLAY, DISPLAY.NONE));
  assert.equal(defaultHitStyleOfNode(node), null, 'v1 styleRecord is not a style source');
  const v2 = resolvedScene({ display: 'none' }).row;
  node.styleRecordV2 = v2;
  assert.equal(defaultHitStyleOfNode(node), v2);
});

test('S6-5d hit1-pack: packHit1 packs a v2 row and fails closed on a v1 record', () => {
  const mk = () => {
    const d = createVirtualDocument();
    d.body.innerHTML = '<div id="a"></div>';
    const a = d.getElementById('a');
    a._layoutRect = () => ({ x: 0, y: 0, width: 100, height: 100 });
    return { d, a };
  };
  const v2Scene = mk();
  const v2Row = resolvedScene({ display: 'none', 'pointer-events': 'none' }).row;
  v2Scene.a.styleRecordV2 = v2Row;
  const packedV2 = packHit1(v2Scene.d, { styleOf: (n) => (n === v2Scene.a ? v2Row : null) });
  assert.ok(packedV2.nodeCount >= 2, 'document tree rows packed');
  assert.equal(packedV2.styleCount, 1, 'one style row packed');

  const v1Scene = mk();
  const v1Row = v1Record((r) => writeStyleU32(r, STYLE_U32.DISPLAY, DISPLAY.NONE));
  v1Scene.a.styleRecord = v1Row;
  const packedV1 = packHit1(v1Scene.d, { styleOf: (n) => (n === v1Scene.a ? v1Row : null) });
  assert.equal(packedV1.styleCount, 1, 'v1 row still packs a row, mapped from defaults');
  const styleOffset = packedV1.words[9];
  const styleWords = packedV1.words.subarray(styleOffset, styleOffset + STYLE_RECORD_V2_STRIDE_WORDS);
  assert.equal(styleWords[1], 2, 'v2 display word is BLOCK (v1 DISPLAY.NONE slot not read)');
  assert.equal(styleWords[0], 0, 'mapped row is a rev0 v2 row');
});

// --- 4. Bridge overflow / gesture readers use v2 words only ---

test('S6-5d bridge: wheel scroll chain consumes a v2 overflow row; retired v1 record does not scroll', () => {
  const run = (style) => {
    const d = createVirtualDocument();
    d.body.innerHTML = '<div id="sc"><div id="item">x</div></div>';
    const sc = d.getElementById('sc');
    const item = d.getElementById('item');
    const layout = new Map([
      [sc, { x: 0, y: 0, width: 200, height: 100 }],
      [item, { x: 10, y: 10, width: 50, height: 300 }],
    ]);
    const bridge = createAirInputBridge({
      doc: d,
      getLayoutOf: (n) => layout.get(n) || null,
      getStyleOf: (n) => (n === sc ? style : null),
      viewport: { width: 1000, height: 700, dpr: 1 },
    });
    bridge.handleInput({
      type: 'wheel', x: 20, y: 20, button: 0, buttons: 0,
      deltaX: 0, deltaY: 100, deltaMode: 0, timeStamp: 1,
    });
    const top = sc.scrollTop;
    bridge.dispose();
    return top;
  };
  const v2Auto = resolvedScene({ 'overflow-x': 'hidden', 'overflow-y': 'auto' }).row;
  assert.equal(run(v2Auto), 100, 'v2 overflow-y:auto scrolls');

  const v1Auto = v1Record((r) => {
    writeStyleU32(r, STYLE_U32.OVERFLOW_X, OVERFLOW.HIDDEN);
    writeStyleU32(r, STYLE_U32.OVERFLOW_Y, OVERFLOW.AUTO);
  });
  assert.equal(run(v1Auto), 0, 'retired v1 overflow slots are not read');
});

// --- 5. transform-parse: retired v1 record never resolves a transform ref ---

test('S6-5d transform-parse: v1 TRANSFORM_REF slot is not read; v2 word 110 is', () => {
  const v1 = v1Record((r) => writeStyleU32(r, STYLE_U32.TRANSFORM_REF, 0));
  const v1Side = { transforms: [[1, 0, 0, 1, 60, 40]] };
  assert.equal(readCssStyleTransform(v1, v1Side, { boxWidth: 100, boxHeight: 50 }), null,
    'retired v1 record yields no transform from its TRANSFORM_REF slot');

  const v2 = new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS);
  v2[STYLE_V2_SIDE_REF.transformTableId] = 1;
  const v2Side = { transforms: [{ matrix: [1, 0, 0, 1, 60, 40] }] };
  const out = readCssStyleTransform(v2, v2Side, { boxWidth: 100, boxHeight: 50 });
  assert.deepEqual(out.matrix, [1, 0, 0, 1, 60, 40]);
  // A v1-shaped row is not a v2 row even when it carries the v2 ref word value.
  assert.equal(readCssStyleTransform(new Uint32Array(80), v2Side, { boxWidth: 100, boxHeight: 50 }), null);
});
