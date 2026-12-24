import test from 'node:test';
import assert from 'node:assert/strict';

import {
  compileStyleDelta,
  compileComputedFields,
  applyCompiledStyleOps,
  encodeZIndex,
  decodeZIndex,
  encodePrimParam,
  decodePrimParam,
  Z_INDEX_BIAS,
  DIRTY_MASK,
} from '../../src/field-mapper/style-to-slots.mjs';
import {
  CSS_TO_FIELD,
  V_COLOR,
  V_PRIM_PARAM,
  V_PARAM_ROW,
  V_INSETS,
  V_MAT_LINEAR,
  V_MAT_T,
  PRIM_MODE,
} from '../../src/field-mapper/vec-layout.mjs';
import { PRIM_MODE as M21_PRIM_MODE, V_OFFSETS as M21_V_OFFSETS } from '../../prototypes/batch/instance-layout.mjs';
import {
  applySlotOps,
  mergeDirtyRanges,
  SET_F32,
  SET_U32,
  SET_VISIBLE,
} from '../../src/ir/slots.mjs';
import { STYLE_FIELD_KEYS } from '../../src/ir/lk2-patch.mjs';
import { GradientParamTable } from '../../src/field-mapper/gradient-params.mjs';

const TYPICAL_COMPUTED_90 = {
  display: 'block',
  position: 'static',
  boxSizing: 'border-box',
  width: '100px',
  height: '50px',
  minWidth: '0px',
  minHeight: '0px',
  maxWidth: 'none',
  maxHeight: 'none',
  marginTop: '0px',
  marginRight: '0px',
  marginBottom: '0px',
  marginLeft: '0px',
  paddingTop: '0px',
  paddingRight: '0px',
  paddingBottom: '0px',
  paddingLeft: '0px',
  borderTopWidth: '0px',
  borderRightWidth: '0px',
  borderBottomWidth: '0px',
  borderLeftWidth: '0px',
  top: 'auto',
  right: 'auto',
  bottom: 'auto',
  left: 'auto',
  float: 'none',
  clear: 'none',
  overflow: 'visible',
  overflowX: 'visible',
  flexDirection: 'row',
  flexWrap: 'nowrap',
  flexGrow: '0',
  flexShrink: '1',
  flexBasis: 'auto',
  justifyContent: 'normal',
  justifyItems: 'normal',
  alignItems: 'normal',
  alignSelf: 'auto',
  alignContent: 'normal',
  justifySelf: 'auto',
  order: '0',
  rowGap: 'normal',
  columnGap: 'normal',
  gap: 'normal',
  columnCount: 'auto',
  columnWidth: 'auto',
  columnFill: 'balance',
  columns: 'auto',
  gridTemplateColumns: 'none',
  gridTemplateRows: 'none',
  gridTemplateAreas: 'none',
  gridAutoFlow: 'row',
  gridAutoColumns: 'auto',
  gridAutoRows: 'auto',
  gridColumnStart: 'auto',
  gridColumnEnd: 'auto',
  gridRowStart: 'auto',
  gridRowEnd: 'auto',
  gridArea: 'auto',
  gridColumn: 'auto',
  gridRow: 'auto',
  tableLayout: 'auto',
  borderCollapse: 'separate',
  borderSpacing: '0px',
  captionSide: 'top',
  containerType: 'normal',
  containerName: 'none',
  aspectRatio: 'auto',
  webkitLineClamp: 'none',
  fontSize: '16px',
  lineHeight: 'normal',
  letterSpacing: 'normal',
  wordSpacing: 'normal',
  textTransform: 'none',
  textAlign: 'start',
  textIndent: '0px',
  whiteSpace: 'normal',
  direction: 'ltr',
  fontFamily: 'sans-serif',
  fontWeight: '400',
  fontStyle: 'normal',
  fontStretch: 'normal',
  fontVariantNumeric: 'normal',
  fontFeatureSettings: 'normal',
  fontKerning: 'auto',
  verticalAlign: 'baseline',
  chWidth: '8px',
  opacity: '1',
  visibility: 'visible',
  zIndex: 'auto',
};

test('P1-1: typical Chrome computed keywords across all 90 STYLE_FIELD_KEYS produce 0 unresolved / 0 errors', () => {
  assert.equal(STYLE_FIELD_KEYS.length, 90);
  for (const key of STYLE_FIELD_KEYS) assert.ok(key in TYPICAL_COMPUTED_90, `fixture covers ${key}`);

  const res = compileComputedFields(TYPICAL_COMPUTED_90, { strict: false });
  assert.deepEqual(res.errors, [], `unexpected errors: ${JSON.stringify(res.errors)}`);
  assert.deepEqual(res.unresolvedProperties, [], `unexpected unresolved: ${JSON.stringify(res.unresolvedProperties)}`);
  assert.equal(res.needsLayoutResolve, false);

  // Default strict mode must also not throw on valid computed keywords
  const strictRes = compileComputedFields(TYPICAL_COMPUTED_90);
  assert.deepEqual(strictRes.errors, []);
  assert.deepEqual(strictRes.unresolvedProperties, []);

  // Auto / percentage values that genuinely need layout context go to deferredProperties (layout tokens), never crash
  const withAuto = { ...TYPICAL_COMPUTED_90, width: 'auto', height: 'auto', marginLeft: '10%' };
  const resAuto = compileComputedFields(withAuto, { strict: false });
  const remaining = [...resAuto.unresolvedProperties].sort();
  assert.deepEqual(remaining, ['height', 'margin-left', 'width'], `only layout-context-requiring auto/% items remain, got ${JSON.stringify(remaining)}`);
  for (const e of resAuto.errors) {
    assert.ok(/auto|percentBasePx/.test(e.message), `unexpected error message: ${e.message}`);
  }
  for (const forbiddenKw of ['sans-serif', 'normal', 'bold', 'separate', 'row', 'top', 'balance']) {
    assert.ok(!resAuto.unresolvedProperties.includes(forbiddenKw));
  }

  // Explicit font-weight / line-height / word-spacing conversions
  assert.equal(CSS_TO_FIELD['font-weight'].transformValue('normal'), 400);
  assert.equal(CSS_TO_FIELD['font-weight'].transformValue('bold'), 700);
  assert.equal(CSS_TO_FIELD['font-weight'].transformValue('650'), 650);
  assert.equal(CSS_TO_FIELD['line-height'].transformValue('normal'), 'normal');
  assert.equal(CSS_TO_FIELD['word-spacing'].transformValue('normal'), 0);
  assert.equal(CSS_TO_FIELD['justify-content'].transformValue('normal'), 0);
  assert.equal(CSS_TO_FIELD['border-collapse'].transformValue('separate'), 0);
  assert.equal(CSS_TO_FIELD['text-wrap'].transformValue('balance'), 2);
  assert.equal(CSS_TO_FIELD['font-family'].transformValue('sans-serif'), 'sans-serif');

  // CSS-wide keywords on layout props stay as layout tokens without error
  const cssWide = compileComputedFields({ ...TYPICAL_COMPUTED_90, display: 'inherit', overflow: 'initial' }, { strict: false });
  assert.deepEqual(cssWide.errors, []);
});

test('P1-2: border-style solid writes PRIM_MODE.RING (1), never GRADIENT; none hides without FILL; non-solid defers with GEOM', () => {
  assert.equal(PRIM_MODE.FILL, 0);
  assert.equal(PRIM_MODE.RING, 1);
  assert.equal(PRIM_MODE.GRADIENT, 2);
  assert.equal(PRIM_MODE.RING, M21_PRIM_MODE.RING);

  const solid = compileStyleDelta({ 'border-style': 'solid' });
  assert.equal(solid.dirtyClassMask, DIRTY_MASK.FIELD);
  const fSolid = new Float32Array(52);
  applySlotOps({ f32: fSolid }, solid.ops, []);
  assert.equal(fSolid[V_PRIM_PARAM / 4], 1, 'solid border must encode RING primMode=1');
  assert.equal(decodePrimParam(fSolid[V_PRIM_PARAM / 4]).primMode, PRIM_MODE.RING);

  // border shorthand 1px solid #00ff00 -> primParam at @44 is RING (1)
  const bShort = compileStyleDelta({ border: '1px solid #00ff00' });
  const fShort = new Float32Array(52);
  applySlotOps({ f32: fShort }, bShort.ops, []);
  assert.equal(fShort[M21_V_OFFSETS.MAT_T_OPACITY_PRIM / 4 + 3], 1);
  assert.deepEqual(Array.from(fShort.slice(V_INSETS / 4, V_INSETS / 4 + 4)), [1, 1, 1, 1]);
  assert.equal(fShort[V_COLOR / 4 + 1], 1);

  // none / hidden never overwrite @44 with 0 (FILL)
  for (const kw of ['none', 'hidden']) {
    const rNone = compileStyleDelta({ 'border-style': kw });
    assert.ok(!rNone.ops.some((op) => op[0] === SET_F32 && op[1] === V_PRIM_PARAM), `${kw} must not SET_F32 @44`);
    assert.ok(rNone.dirtyClassMask & DIRTY_MASK.GEOM);
    assert.ok(rNone.deferredProperties.some((d) => d.reason === 'border-style-none-hide-ring'));

    const fNone = new Float32Array(52);
    fNone[V_PRIM_PARAM / 4] = 1;
    applySlotOps({ f32: fNone }, rNone.ops, []);
    assert.equal(fNone[V_PRIM_PARAM / 4], 1, 'existing primMode preserved (not turned into FILL)');
  }
  const rHiddenVis = compileStyleDelta({ 'border-style': 'hidden' }, { borderVisibleByteOffset: 0, visibleBytesPerElement: 2 });
  assert.ok(rHiddenVis.ops.some((op) => op[0] === SET_VISIBLE && op[2] === 0));

  // dashed / dotted / double etc. do not fake primMode or subFlags; GEOM dirty, listed in deferred/unsupportedForDirectPrim
  for (const kw of ['dashed', 'dotted', 'double', 'groove', 'ridge', 'inset', 'outset']) {
    const r = compileStyleDelta({ 'border-style': kw });
    assert.ok(r.dirtyClassMask & DIRTY_MASK.GEOM, `${kw} must mark GEOM`);
    assert.ok(r.dirtyClassMask !== DIRTY_MASK.FIELD, `${kw} must not be pure FIELD`);
    assert.ok(!r.ops.some((op) => op[0] === SET_F32 && op[1] === V_PRIM_PARAM), `${kw} must not write V_PRIM_PARAM`);
    assert.ok(r.deferredProperties.some((d) => d.property === 'border-style'));
    assert.equal(r.unsupportedForDirectPrim[0].value, kw);
  }

  // 4-side border-style expansion handles mixed styles via quad rules
  const qStyles = compileStyleDelta({ 'border-style': 'solid none dashed dotted' });
  assert.ok(qStyles.dirtyClassMask & DIRTY_MASK.GEOM);
});

test('P1-3a: color routes to text target and never clobbers V_COLOR regardless of key order', () => {
  const orderA = { color: '#000000', backgroundColor: '#ff0000' };
  const orderB = { backgroundColor: '#ff0000', color: '#000000' };
  const rA = compileComputedFields(orderA);
  const rB = compileComputedFields(orderB);

  const fA = new Float32Array(52);
  const fB = new Float32Array(52);
  applySlotOps({ f32: fA }, rA.ops, []);
  applySlotOps({ f32: fB }, rB.ops, []);
  assert.deepEqual(Array.from(fA.slice(V_COLOR / 4, V_COLOR / 4 + 4)), [1, 0, 0, 1]);
  assert.deepEqual(Array.from(fB.slice(V_COLOR / 4, V_COLOR / 4 + 4)), [1, 0, 0, 1]);
  assert.deepEqual(Array.from(fA), Array.from(fB), 'byte-identical VecInstance independent of insertion order');
  assert.deepEqual(rA.textColor, [0, 0, 0, 1]);
  assert.ok(rA.deferredProperties.some((d) => d.property === 'color'));

  // Pure color-only compile produces no write into V_COLOR background slot
  const onlyTextColor = compileStyleDelta({ color: '#000000' });
  assert.ok(!onlyTextColor.ops.some((op) => op[0] === SET_F32 && op[1] >= V_COLOR && op[1] < V_COLOR + 16), 'color-only never writes V_COLOR');
});

test('P1-3b: multi-side border-color detects uniform vs non-uniform and never silently drops sides', () => {
  const multi = compileStyleDelta({ 'border-color': 'red green blue yellow' });
  assert.equal(multi.ops.length, 0);
  assert.equal(multi.dirtyClassMask, DIRTY_MASK.GEOM);
  assert.ok(multi.deferredProperties.some((d) => d.property === 'border-color' && d.reason === 'border-side-color-split-required'));

  const uniform = compileStyleDelta({ 'border-color': 'red red #f00 red' });
  assert.equal(uniform.dirtyClassMask, DIRTY_MASK.FIELD);
  const uf = new Float32Array(52);
  applySlotOps({ f32: uf }, uniform.ops, []);
  assert.deepEqual(Array.from(uf.slice(V_COLOR / 4, V_COLOR / 4 + 4)), [1, 0, 0, 1]);

  const sideOffsets = { top: 0, right: 16, bottom: 32, left: 48 };
  const fourSubInstances = compileStyleDelta({ 'border-color': 'red green blue yellow' }, { sideColorOffsets: sideOffsets });
  assert.equal(fourSubInstances.dirtyClassMask, DIRTY_MASK.FIELD);
  assert.equal(fourSubInstances.deferredProperties.filter((d) => d.reason === 'border-side-color-split-required').length, 0);
  const subF32 = new Float32Array(16);
  applySlotOps({ f32: subF32 }, fourSubInstances.ops, []);
  assert.deepEqual(Array.from(subF32.slice(0, 4)), [1, 0, 0, 1]);
  assert.ok(Math.abs(subF32[5] - 128 / 255) < 1e-6);
  assert.deepEqual(Array.from(subF32.slice(8, 12)), [0, 0, 1, 1]);
  assert.deepEqual(Array.from(subF32.slice(12, 16)), [1, 1, 0, 1]);

  const singleSideNoSplit = compileStyleDelta({ 'border-top-color': 'red' });
  assert.ok(singleSideNoSplit.dirtyClassMask & DIRTY_MASK.GEOM);
  assert.ok(singleSideNoSplit.deferredProperties.some((d) => d.reason === 'border-side-color-split-required'));
});

test('P1-3c: gradient -> none resets V_PRIM_PARAM back to FILL primMode=0 and paramRow=0', () => {
  const f = new Float32Array(52);
  const g1 = compileStyleDelta({ backgroundImage: 'linear-gradient(90deg, #f00, #00f)' }, { paramRow: 5 });
  applySlotOps({ f32: f }, g1.ops, []);
  assert.equal(f[V_PRIM_PARAM / 4], PRIM_MODE.GRADIENT);
  assert.equal(f[V_PRIM_PARAM / 4], 2);
  assert.equal(f[V_PARAM_ROW / 4], 5);

  const gNone = compileStyleDelta({ backgroundImage: 'none' });
  assert.equal(gNone.dirtyClassMask, DIRTY_MASK.FIELD);
  applySlotOps({ f32: f }, gNone.ops, []);
  assert.equal(f[V_PRIM_PARAM / 4], PRIM_MODE.FILL);
  assert.equal(f[V_PRIM_PARAM / 4], 0);
  assert.equal(f[V_PARAM_ROW / 4], 0);
});

test('P1-3d: textColorOffset / fieldOverrides.byteOffset expand to contiguous channel offsets', () => {
  const r = compileStyleDelta({ color: '#112233' }, { targetKind: 'text', textColorOffset: 16 });
  const f = new Float32Array(8); // 32 bytes exactly -> proves no overflow to byte 32+
  applySlotOps({ f32: f }, r.ops, []);
  assert.ok(Math.abs(f[4] - 0x11 / 255) < 1e-6);
  assert.ok(Math.abs(f[5] - 0x22 / 255) < 1e-6);
  assert.ok(Math.abs(f[6] - 0x33 / 255) < 1e-6);
  assert.equal(f[7], 1);
  assert.deepEqual(r.dirtyRanges, [{ start: 16, end: 32 }]);

  const overrideR = compileStyleDelta({ 'background-color': '#010203' }, { fieldOverrides: { 'background-color': { byteOffset: 20 } } });
  const f2 = new Float32Array(12);
  applySlotOps({ f32: f2 }, overrideR.ops, []);
  assert.ok(Math.abs(f2[5] - 1 / 255) < 1e-6);
  assert.ok(Math.abs(f2[6] - 2 / 255) < 1e-6);
  assert.ok(Math.abs(f2[7] - 3 / 255) < 1e-6);
  assert.equal(f2[8], 1);

  const texBg = compileStyleDelta({ color: '#ff0000' }, { targetKind: 'tex' });
  const ft = new Float32Array(32);
  applySlotOps({ f32: ft }, texBg.ops, []);
  assert.deepEqual(Array.from(ft.slice(12, 16)), [1, 0, 0, 1]);
});

test('P2-1: standalone translate/rotate/scale and transform-origin parse valid CSS values', () => {
  const tr = compileStyleDelta({ translate: '10px 20px' });
  const fTr = new Float32Array(52);
  applySlotOps({ f32: fTr }, tr.ops, []);
  assert.equal(fTr[V_MAT_T / 4], 10);
  assert.equal(fTr[(V_MAT_T + 4) / 4], 20);
  assert.equal(fTr[V_MAT_LINEAR / 4], 1);

  const rot = compileStyleDelta({ rotate: '90deg' });
  const fRot = new Float32Array(52);
  applySlotOps({ f32: fRot }, rot.ops, []);
  assert.ok(Math.abs(fRot[V_MAT_LINEAR / 4]) < 1e-9);
  assert.ok(Math.abs(fRot[(V_MAT_LINEAR + 4) / 4] - 1) < 1e-9);

  const rotAxis = compileStyleDelta({ rotate: '45deg 0 0 1' });
  assert.equal(rotAxis.errors.length, 0);
  const fRa = new Float32Array(52);
  applySlotOps({ f32: fRa }, rotAxis.ops, []);
  assert.ok(Math.abs(fRa[V_MAT_LINEAR / 4] - Math.SQRT1_2) < 1e-6);

  const sc = compileStyleDelta({ scale: '2' });
  const fSc = new Float32Array(52);
  applySlotOps({ f32: fSc }, sc.ops, []);
  assert.equal(fSc[V_MAT_LINEAR / 4], 2);
  assert.equal(fSc[(V_MAT_LINEAR + 12) / 4], 2);
  const sc2 = compileStyleDelta({ scale: '2 1.5' });
  const fSc2 = new Float32Array(52);
  applySlotOps({ f32: fSc2 }, sc2.ops, []);
  assert.equal(fSc2[V_MAT_LINEAR / 4], 2);
  assert.equal(fSc2[(V_MAT_LINEAR + 12) / 4], 1.5);

  const orig = compileStyleDelta({ 'transform-origin': '10px 20px' }, { baseTransform: 'scale(3)' });
  const fO = new Float32Array(52);
  applySlotOps({ f32: fO }, orig.ops, []);
  assert.ok(orig.ops.some((op) => op[1] === 32 && op[2] === 10 - 3 * 10) && orig.ops.some((op) => op[1] === 36 && op[2] === 20 - 3 * 20), 'origin participates in C_x/C_y at @32/@36');
  assert.ok(orig.ops.every((op) => !(op[0] === SET_F32 && op[1] >= 192 && op[1] < 208)), 'never writes V_AUX2');
});

test('P2-2: negative z-index encoded with Z_INDEX_BIAS sorts ascending in u32 and round-trips', () => {
  assert.equal(typeof Z_INDEX_BIAS, 'number');
  assert.equal(Z_INDEX_BIAS, 0x80000000);
  const eMinus1 = encodeZIndex(-1);
  const e0 = encodeZIndex(0);
  const e1 = encodeZIndex(1);
  assert.ok(eMinus1 < e0 && e0 < e1, 'u32 ascending order preserves CSS z-index order');
  assert.equal(decodeZIndex(eMinus1), -1);
  assert.equal(decodeZIndex(e0), 0);
  assert.equal(decodeZIndex(e1), 1);

  const r = compileStyleDelta({ 'z-index': -5 });
  assert.equal(r.dirtyClassMask, DIRTY_MASK.GEOM);
  const u = new Uint32Array(4);
  applySlotOps({ u32: u }, r.ops, []);
  assert.equal(u[0], Z_INDEX_BIAS - 5);
  assert.equal(decodeZIndex(u[0]), -5);
});

test('P2-3: SET_VISIBLE dirtyRanges match applySlotOps for both Uint8Array and Uint16Array visible views', () => {
  const u8 = new Uint8Array(16);
  const compiledU8View = compileStyleDelta({ visibility: 'hidden' }, { poolByteOffset: 500, target: { visible: u8 } });
  const dirtyU8 = [];
  applySlotOps({ visible: u8, poolByteOffset: 500 }, compiledU8View.ops, dirtyU8);
  assert.deepEqual(mergeDirtyRanges(dirtyU8), compiledU8View.dirtyRanges);
  assert.deepEqual(compiledU8View.dirtyRanges, [{ start: 500, end: 501 }]);
  assert.deepEqual(compiledU8View.batches[0].dirtyRanges, [{ start: 500, end: 501 }]);

  const u8b = new Uint8Array(16);
  const compiledU8 = compileStyleDelta({ visibility: 'visible' }, { poolByteOffset: 500, visibleBytesPerElement: 1 });
  const dirtyU8b = [];
  applySlotOps({ visible: u8b, poolByteOffset: 500 }, compiledU8.ops, dirtyU8b);
  assert.deepEqual(compiledU8.dirtyRanges, mergeDirtyRanges(dirtyU8b));

  const u16 = new Uint16Array(16);
  const compiledU16View = compileStyleDelta({ visibility: 'hidden' }, { poolByteOffset: 500, target: { visible: u16 } });
  const dirtyU16 = [];
  applySlotOps({ visible: u16, poolByteOffset: 500 }, compiledU16View.ops, dirtyU16);
  assert.deepEqual(mergeDirtyRanges(dirtyU16), compiledU16View.dirtyRanges);
  assert.deepEqual(compiledU16View.dirtyRanges, [{ start: 500, end: 502 }]);

  // Runtime applyCompiledStyleOps collects dirty from applySlotOps directly for either BPE
  const genericCompiled = compileStyleDelta({ visibility: 'hidden' });
  const rtU8 = new Uint8Array(8);
  const rtDirtyU8 = applyCompiledStyleOps({ visible: rtU8, poolByteOffset: 500 }, genericCompiled).dirtyRanges;
  assert.deepEqual(mergeDirtyRanges(rtDirtyU8), [{ start: 500, end: 501 }]);

  // applyCompiledStyleOps with u8 visible view at non-zero offset (byteOffset 2)
  const compiledOff2 = compileStyleDelta({ visibility: 'hidden' }, { poolByteOffset: 1000, visibleByteOffset: 2, visibleBytesPerElement: 1 });
  const u8c = new Uint8Array(8);
  const rawD = [];
  applySlotOps({ visible: u8c, poolByteOffset: 1000 }, compiledOff2.ops, rawD);
  assert.equal(u8c[2], 0);
  assert.deepEqual(mergeDirtyRanges(rawD), compiledOff2.dirtyRanges);
});

test('P2-4: GradientParamTable firstRow=2, capacity=8 semantics and build().rowCount match ParamTableBuilder convention', () => {
  const t = new GradientParamTable({ capacity: 8, firstRow: 2 });
  assert.equal(t.capacity, 8);
  assert.equal(t.firstRow, 2);
  assert.equal(t.freeCount, 6);
  assert.equal(t.size, 0);
  assert.equal(t.rowCount, 0);

  const r0 = t.intern('linear-gradient(90deg, red, blue)');
  const r1 = t.intern('linear-gradient(90deg, red, lime)');
  assert.equal(r0, 2, 'first allocated row is firstRow=2');
  assert.equal(r1, 3);

  const built1 = t.build();
  assert.equal(built1.height, 8);
  assert.equal(built1.capacity, 8);
  assert.equal(built1.rowCount, 2, 'rowCount = occupied row count (matches M21 ParamTableBuilder)');
  assert.equal(built1.data.length, 8 * 128);
  assert.ok(built1.data.subarray(0, 2 * 128).every((v) => v === 0), 'rows 0..firstRow-1 remain zeroed');

  t.release(r1);
  assert.equal(t.rowCount, 1);
  assert.equal(t.build().rowCount, 1);

  // Fill remaining capacity (6 slots total -> indices 2..7)
  for (let i = 0; i < 5; i += 1) {
    t.intern(`linear-gradient(45deg, #ff0000 ${i}%, #0000ff ${i + 20}%)`);
  }
  assert.equal(t.size, 6);
  assert.equal(t.freeCount, 0);
  assert.throws(() => t.intern('linear-gradient(10deg, red, blue)'), /capacity/i);
  assert.equal(t.getRow(0), null);
});

test('R2-P2-1: vendor-prefixed property names normalize with single hyphen and map to -webkit-line-clamp', async () => {
  const { normalizeCssPropertyName } = await import('../../src/field-mapper/values.mjs');
  const { getCssFieldDescriptor } = await import('../../src/field-mapper/vec-layout.mjs');

  assert.equal(normalizeCssPropertyName('webkitLineClamp'), '-webkit-line-clamp');
  assert.equal(normalizeCssPropertyName('WebkitLineClamp'), '-webkit-line-clamp');
  assert.equal(normalizeCssPropertyName('-webkit-line-clamp'), '-webkit-line-clamp');
  assert.equal(normalizeCssPropertyName('webkit-line-clamp'), '-webkit-line-clamp');
  assert.equal(normalizeCssPropertyName('WebkitTransform'), '-webkit-transform');
  assert.equal(normalizeCssPropertyName('webkitTransform'), '-webkit-transform');
  assert.equal(normalizeCssPropertyName('MozAppearance'), '-moz-appearance');
  assert.equal(normalizeCssPropertyName('msTransform'), '-ms-transform');

  assert.ok(getCssFieldDescriptor('webkitLineClamp'));
  assert.equal(getCssFieldDescriptor('webkitLineClamp'), getCssFieldDescriptor('-webkit-line-clamp'));

  const computed = { ...TYPICAL_COMPUTED_90, webkitLineClamp: '3' };
  const r = compileComputedFields(computed);
  assert.deepEqual(r.unknownProperties, [], 'webkitLineClamp must not fall into unknownProperties');
  assert.equal(r.errors.length, 0);
  const lcDeferred = r.deferredProperties.find((d) => d.property === '-webkit-line-clamp');
  assert.ok(lcDeferred, '-webkit-line-clamp mapped as layout-prop deferred item');
  assert.equal(lcDeferred.value, 3);

  for (const spelling of ['webkitLineClamp', '-webkit-line-clamp', 'webkit-line-clamp']) {
    const res = compileStyleDelta({ [spelling]: '2' });
    assert.deepEqual(res.unknownProperties, [], `${spelling} must not be unknown`);
  }
});

test('R2-P2-2: transform-origin writes C_x/C_y at @32/@36 via §5.1 formula, never V_AUX2 @192', () => {
  // Exact case from review report
  const r1 = compileComputedFields({ transform: 'scale(2)', transformOrigin: '10px 20px' }, { boxWidthPx: 100, boxHeightPx: 100 });
  const f1 = new Float32Array(52);
  applySlotOps({ f32: f1 }, r1.ops, []);
  assert.deepEqual(Array.from(f1.slice(V_MAT_LINEAR / 4, V_MAT_LINEAR / 4 + 4)), [2, 0, 0, 2]);
  assert.equal(f1[V_MAT_T / 4], -10);
  assert.equal(f1[(V_MAT_T + 4) / 4], -20);
  assert.equal(f1[192 / 4], 0);
  assert.equal(f1[(192 + 4) / 4], 0);
  assert.ok(r1.ops.every((op) => !(op[0] === SET_F32 && op[1] >= 192 && op[1] < 208)), 'no writes to V_AUX2 region');

  // Key order reversed yields identical output
  const r1Rev = compileComputedFields({ transformOrigin: '10px 20px', transform: 'scale(2)' }, { boxWidthPx: 100, boxHeightPx: 100 });
  assert.deepEqual(r1Rev.ops, r1.ops);

  // Standalone origin change with ctx.baseTransform recomputes @32/@36 and does not touch @192
  const r2 = compileStyleDelta({ 'transform-origin': '10px 20px' }, { baseTransform: 'scale(2)', originX: 50, originY: 50 });
  assert.ok(r2.ops.every((op) => !(op[0] === SET_F32 && (op[1] === 192 || op[1] === 196))), 'never writes V_AUX2 @192/196');
  assert.ok(r2.ops.some((op) => op[0] === SET_F32 && op[1] === 32 && op[2] === -10));
  assert.ok(r2.ops.some((op) => op[0] === SET_F32 && op[1] === 36 && op[2] === -20));

  // rotate(45deg) around non-center origin (10, 20): T(origin) * R * T(-origin)
  const deg = Math.PI / 4;
  const c = Math.cos(deg);
  const s = Math.sin(deg);
  const ox = 10;
  const oy = 20;
  // T(ox,oy) * R * T(-ox,-oy): m4 = ox - c*ox + s*oy, m5 = oy - s*ox - c*oy
  const expectedM4 = ox - c * ox + s * oy;
  const expectedM5 = oy - s * ox - c * oy;

  for (const entries of [
    { transform: 'rotate(45deg)', transformOrigin: '10px 20px' },
    { transformOrigin: '10px 20px', transform: 'rotate(45deg)' },
  ]) {
    const rc = compileComputedFields(entries, { boxWidthPx: 100, boxHeightPx: 100 });
    const fc = new Float32Array(52);
    applySlotOps({ f32: fc }, rc.ops, []);
    assert.ok(Math.abs(fc[V_MAT_LINEAR / 4] - c) < 1e-6);
    assert.ok(Math.abs(fc[(V_MAT_LINEAR + 4) / 4] - s) < 1e-6);
    assert.ok(Math.abs(fc[(V_MAT_LINEAR + 8) / 4] + s) < 1e-6);
    assert.ok(Math.abs(fc[(V_MAT_LINEAR + 12) / 4] - c) < 1e-6);
    assert.ok(Math.abs(fc[V_MAT_T / 4] - expectedM4) < 1e-6, `Cx ${fc[V_MAT_T / 4]} vs ${expectedM4}`);
    assert.ok(Math.abs(fc[(V_MAT_T + 4) / 4] - expectedM5) < 1e-6, `Cy ${fc[(V_MAT_T + 4) / 4]} vs ${expectedM5}`);
    assert.equal(fc[48], 0, 'V_AUX2 @192 untouched');
  }

  // Percentage transform-origin (50% 50% on 100x80 box -> origin 50,40)
  const rp = compileComputedFields({ transform: 'scale(2)', transformOrigin: '50% 50%' }, { boxWidthPx: 100, boxHeightPx: 80 });
  const fp = new Float32Array(52);
  applySlotOps({ f32: fp }, rp.ops, []);
  assert.equal(fp[V_MAT_T / 4], 50 - 2 * 50);
  assert.equal(fp[(V_MAT_T + 4) / 4], 40 - 2 * 40);
});
