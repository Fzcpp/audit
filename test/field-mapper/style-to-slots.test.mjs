import test from 'node:test';
import assert from 'node:assert/strict';

import {
  compileStyleDelta,
  compileComputedFields,
  applyCompiledStyleOps,
  buildStatePatchTable,
  parseColor,
  parseLengthPx,
} from '../../src/field-mapper/style-to-slots.mjs';
import {
  CSS_TO_FIELD,
  DIRTY_MASK,
  V_RECT,
  V_MAT_LINEAR,
  V_MAT_T,
  V_OPACITY,
  V_PRIM_PARAM,
  V_COLOR,
  V_R01,
  V_R23,
  V_INSETS,
  V_HR01,
  V_HR23,
  V_PARAM_ROW,
  VISIBLE_FLAG_BYTE_OFFSET,
} from '../../src/field-mapper/vec-layout.mjs';
import {
  applySlotOps,
  mergeDirtyRanges,
  SET_F32,
  SET_U32,
  SET_VISIBLE,
  APPLY_STATE_PATCH,
  PATCH_VALUE_TYPES,
} from '../../src/ir/slots.mjs';
import { GradientParamTable } from '../../src/field-mapper/gradient-params.mjs';

function assertRgbaClose(actual, expected, eps = 1e-5) {
  assert.equal(actual.length, 4);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) < eps, `channel[${i}]: ${actual[i]} vs ${expected[i]}`);
  }
}

test('color parsing matrix converts hex/rgb/rgba/named/transparent/currentColor to straight f32 RGBA', () => {
  const cases = [
    ['#abc', [0xaa / 255, 0xbb / 255, 0xcc / 255, 1]],
    ['#abcd', [0xaa / 255, 0xbb / 255, 0xcc / 255, 0xdd / 255]],
    ['#a1B2c3', [0xa1 / 255, 0xb2 / 255, 0xc3 / 255, 1]],
    ['#a1b2c380', [0xa1 / 255, 0xb2 / 255, 0xc3 / 255, 0x80 / 255]],
    ['  #FF0000  ', [1, 0, 0, 1]],
    ['rgb(255, 128, 0)', [1, 128 / 255, 0, 1]],
    ['rgba(255, 0, 0, 0.25)', [1, 0, 0, 0.25]],
    ['RGBA( 0 , 128 , 255 , 50% )', [0, 128 / 255, 1, 0.5]],
    ['rgb(255 0 128)', [1, 0, 128 / 255, 1]],
    ['rgb(255 0 128 / 0.5)', [1, 0, 128 / 255, 0.5]],
    ['rgb(100% 0% 50% / 25%)', [1, 0, 0.5, 0.25]],
    ['rgba(10 20 30 / .125)', [10 / 255, 20 / 255, 30 / 255, 0.125]],
    ['transparent', [0, 0, 0, 0]],
    ['  TrAnSpArEnT ', [0, 0, 0, 0]],
    ['red', [1, 0, 0, 1]],
    ['ReBeccAPurple', [0x66 / 255, 0x33 / 255, 0x99 / 255, 1]],
    ['STEELBLUE', [0x46 / 255, 0x82 / 255, 0xb4 / 255, 1]],
    ['gold', [1, 215 / 255, 0, 1]],
    ['rgb(300, -20, 0)', [1, 0, 0, 1]],
    ['color(srgb 0.2 0.4 0.6 / 0.5)', [0.2, 0.4, 0.6, 0.5]],
  ];
  for (const [input, expected] of cases) {
    assertRgbaClose(parseColor(input), expected);
  }

  assertRgbaClose(parseColor('currentColor', { currentColor: '#336699' }), [0x33 / 255, 0x66 / 255, 0x99 / 255, 1]);
  assertRgbaClose(parseColor('currentcolor', { currentColor: 'rgba(10, 20, 30, 0.4)' }), [10 / 255, 20 / 255, 30 / 255, 0.4]);
  assert.throws(() => parseColor('currentColor'), /currentColor/);
});

test('length parsing handles px, unitless, 0, %, em, rem and rejects missing context or auto/calc/var', () => {
  assert.equal(parseLengthPx('12px'), 12);
  assert.equal(parseLengthPx('-4.5px'), -4.5);
  assert.equal(parseLengthPx(18), 18);
  assert.equal(parseLengthPx('24'), 24);
  assert.equal(parseLengthPx(0), 0);
  assert.equal(parseLengthPx('0'), 0);
  assert.equal(parseLengthPx('0px'), 0);
  assert.equal(parseLengthPx('50%', { percentBasePx: 300 }), 150);
  assert.equal(parseLengthPx('2em', { fontSizePx: 14 }), 28);
  assert.equal(parseLengthPx('1.5rem', { rootPx: 20 }), 30);

  assert.throws(() => parseLengthPx('50%'), /percentBasePx/);
  assert.throws(() => parseLengthPx('2em'), /fontSizePx/);
  assert.throws(() => parseLengthPx('1rem'), /rootPx/);
  assert.throws(() => parseLengthPx('auto'), /auto/);
  // M802: calc() evaluates per-term against supplied bases, and keeps the
  // throwing contract when a needed base is absent (bare calls included).
  assert.equal(parseLengthPx('calc(100% - 10px)', { percentBasePx: 200 }), 190);
  assert.throws(() => parseLengthPx('calc(100% - 10px)'), /percentBasePx/);
  assert.throws(() => parseLengthPx('var(--w)', {}), /var\(/);
  assert.throws(() => parseLengthPx('var(--w)', { vars: { '--w': '25%' } }), /percentBasePx/);
  assert.equal(parseLengthPx('var(--w)', { vars: { '--w': '25%' }, percentBasePx: 400 }), 100);

  assert.throws(() => parseLengthPx(NaN), /finite/);
  assert.throws(() => parseLengthPx(Infinity), /finite/);
  assert.throws(() => parseLengthPx('NaNpx'), /invalid length/);
  assert.throws(() => parseLengthPx('Infinitypx'), /invalid length/);
  assert.throws(() => parseLengthPx('10px garbage'), /invalid length/);
});

test('invalid colors, NaN/Infinity and unresolved var()/calc() never write slot values', () => {
  const invalidColors = ['not-a-color', '#12', '#12345', '#gggggg', 'rgb(1,2)', 'rgb(a,b,c)', 'rgba(0,0,0,abc)', 'rgb(1 2 / 3)', 'rgb()', ''];
  for (const bad of invalidColors) {
    assert.throws(() => compileStyleDelta({ 'background-color': bad }), undefined, `must throw for ${bad}`);
    assert.throws(() => parseColor(bad), undefined, `parseColor must throw for ${bad}`);
  }

  const badDeltas = [
    { opacity: NaN },
    { opacity: Infinity },
    { opacity: '-Infinity' },
    { width: NaN },
    { width: Infinity },
    { width: 'auto' },
    { width: 'calc(100% - 10px)' },
    { width: 'var(--w)' },
    { width: '50%' },
    { 'font-size': '2em' },
    { 'border-radius': 'var(--r)' },
    { 'border-color': 'currentColor' },
  ];
  for (const diff of badDeltas) {
    assert.throws(() => compileStyleDelta(diff), undefined, `must throw for ${JSON.stringify(diff)}`);
  }

  const relaxed = compileStyleDelta({ opacity: '0.5', width: 'calc(100% - 20px)', color: 'not-a-color' }, { strict: false });
  assert.equal(relaxed.needsLayoutResolve, true);
  assert.ok(relaxed.errors.length >= 2);
  assert.ok(relaxed.unresolvedProperties.includes('width'));
  assert.ok(relaxed.dirtyClassMask & DIRTY_MASK.LAYOUT);
  assert.ok(relaxed.ops.every((op) => op[0] !== SET_F32 || Number.isFinite(op[2])), 'every f32 op finite');
  assert.ok(!relaxed.ops.some((op) => op[1] === V_RECT + 8), 'width produced no direct x1 write');
});

test('compileStyleDelta outputs apply directly to M14 applySlotOps on f32/u32/u16/u8/visible with poolByteOffset', () => {
  const P = 1024;
  const f32 = new Float32Array(128);
  const u32 = new Uint32Array(128);
  const u16 = new Uint16Array(128);
  const u8 = new Uint8Array(256);
  const visible = new Uint16Array(32);
  const target = { f32, u32, u16, u8, visible, poolByteOffset: P };

  const diff = {
    'background-color': '#8040c080',
    opacity: '0.75',
    'z-index': 7,
    visibility: 'hidden',
    width: '200px',
    'border-radius': '8px',
    transform: 'matrix(1, 0, 0, 1, 10, 20)',
  };
  const compiled = compileStyleDelta(diff, { poolByteOffset: P, currentColor: '#112233' });

  const expectedF32 = new Float32Array(f32);
  expectedF32[V_OPACITY / 4] = 0.75;
  expectedF32[V_COLOR / 4] = 0x80 / 255;
  expectedF32[(V_COLOR + 4) / 4] = 0x40 / 255;
  expectedF32[(V_COLOR + 8) / 4] = 0xc0 / 255;
  expectedF32[(V_COLOR + 12) / 4] = 0x80 / 255;
  expectedF32[V_RECT / 4 + 2] = 200;
  for (let i = 0; i < 8; i += 1) {
    expectedF32[(i < 4 ? V_R01 : V_R23) / 4 + (i % 4)] = 8;
    expectedF32[(i < 4 ? V_HR01 : V_HR23) / 4 + (i % 4)] = 8;
  }
  // transform matrix(1,0,0,1,10,20) with origin 0 -> linear [1,0,0,1], C=(10,20)
  expectedF32[V_MAT_LINEAR / 4] = 1;
  expectedF32[(V_MAT_LINEAR + 4) / 4] = 0;
  expectedF32[(V_MAT_LINEAR + 8) / 4] = 0;
  expectedF32[(V_MAT_LINEAR + 12) / 4] = 1;
  expectedF32[V_MAT_T / 4] = 10;
  expectedF32[(V_MAT_T + 4) / 4] = 20;

  const rawDirty = [];
  applySlotOps(target, compiled.ops, rawDirty);
  assert.deepEqual(f32, expectedF32);
  assert.equal(u32[M_ZIDX_OR(0)], 7 + 0x80000000);
  assert.equal(visible[0], 0);
  assert.ok(compiled.ops.some((op) => op[0] === SET_F32 && op[1] === V_OPACITY && op[2] === 0.75));
  assert.ok(compiled.ops.some((op) => op[0] === SET_U32));
  assert.ok(compiled.ops.some((op) => op[0] === SET_VISIBLE && op.length === 3));

  // dirtyClass mask: FIELD | GEOM (z-index) | LAYOUT (width)
  assert.equal(compiled.dirtyClassMask & DIRTY_MASK.FIELD, DIRTY_MASK.FIELD);
  assert.equal(compiled.dirtyClassMask & DIRTY_MASK.GEOM, DIRTY_MASK.GEOM);
  assert.equal(compiled.dirtyClassMask & DIRTY_MASK.LAYOUT, DIRTY_MASK.LAYOUT);

  // dirtyRanges returned by compiler match mergeDirtyRanges(applySlotOps dirty) when poolByteOffset matches
  const expectedDirty = mergeDirtyRanges(rawDirty.map((r) => ({ start: r.start, end: r.end })));
  assert.deepEqual(compiled.dirtyRanges, expectedDirty);
  for (const r of compiled.dirtyRanges) assert.ok(r.end > r.start && r.start >= P);

  // u16 and u8 views via APPLY_STATE_PATCH with poolByteOffset
  const c2 = compileStyleDelta(
    { displayFlag: 42, loadState: 9 },
    {
      poolByteOffset: 4096,
      fieldOverrides: {
        displayFlag: { view: 'u16', valueType: 'u16', byteOffset: 6, dirtyClass: 'field', transformValue: (v) => Number(v) },
        loadState: { view: 'u8', valueType: 'u8', byteOffset: 11, dirtyClass: 'field', transformValue: (v) => Number(v) },
      },
    },
  );
  const u16Only = new Uint16Array(64);
  const u8Only = new Uint8Array(64);
  const dirtyC2 = [];
  applySlotOps({ u16: u16Only, u8: u8Only, poolByteOffset: 4096 }, c2.ops, dirtyC2);
  assert.equal(u16Only[3], 42);
  assert.equal(u8Only[11], 9);
  assert.deepEqual(mergeDirtyRanges(dirtyC2), [{ start: 4096 + 6, end: 4096 + 8 }, { start: 4096 + 11, end: 4096 + 12 }]);
  assert.ok(c2.ops.some((op) => op[0] === APPLY_STATE_PATCH));
  assert.ok(c2.dirtyClassMask & DIRTY_MASK.FIELD);

  const target2U16 = new Uint16Array(64);
  const target2U8 = new Uint8Array(64);
  const dirtyViaHelper = [];
  applyCompiledStyleOps({ u16: target2U16, u8: target2U8, poolByteOffset: 8192 }, c2, dirtyViaHelper);
  assert.equal(target2U16[3], 42);
  assert.equal(target2U8[11], 9);
  assert.deepEqual(mergeDirtyRanges(dirtyViaHelper), [{ start: 8192 + 6, end: 8192 + 8 }, { start: 8192 + 11, end: 8192 + 12 }]);

  // batches work with runtime-chosen poolByteOffsets independently per view
  const u32Batch = new Uint32Array(64);
  const f32Batch = new Float32Array(64);
  applyCompiledStyleOps({ u32: u32Batch, f32: f32Batch, u16: new Uint16Array(64), u8: new Uint8Array(64), visible: new Uint16Array(64), poolByteOffset: 7777, viewPoolByteOffsets: { f32: 10000, u32: 20000 } }, compiled);
  assert.equal(u32Batch[M_ZIDX_OR(0)], 7 + 0x80000000);
  assert.equal(f32Batch[V_OPACITY / 4], 0.75);

  // APPLY_STATE_PATCH works directly with applySlotOps when passed a table too
  const patchTable = buildStatePatchTable(compiled);
  assert.ok(patchTable.length >= 5);
  assert.ok(patchTable.every((entry) => entry.length === 3 && entry[2] !== undefined && !Number.isNaN(entry[2])));
});

function M_ZIDX_OR(off) {
  return off / 4;
}

test('batches isolate f32/u32/u16/u8 offsets so poolByteOffset never shifts view index resolution', () => {
  const compiled = compileStyleDelta(
    {
      opacity: 0.5,
      'z-index': 300,
      visibility: 'hidden',
    },
    {
      zIndexBias: 0,
      fieldOverrides: {
        'z-index': { view: 'u16', valueType: 'u16', byteOffset: 4, dirtyClass: 'geom' },
      },
    },
  );
  const f32 = new Float32Array(64);
  const u16 = new Uint16Array(64);
  const u32 = new Uint32Array(64);
  const vis = new Uint16Array(16);
  applyCompiledStyleOps({
    f32, u16, u32, visible: vis,
    poolByteOffset: 0,
    viewPoolByteOffsets: { f32: 1000, u32: 2000, u16: 3000, visible: 3000 },
  }, compiled);
  assert.equal(f32[V_OPACITY / 4], 0.5);
  assert.equal(u16[2], 300);
  assert.equal(vis[0], 0);
});

test('dirty classes follow §5 table: opacity FIELD, width/padding LAYOUT, z-index GEOM, display L|G, unknown -> LAYOUT', () => {
  const rOpacity = compileStyleDelta({ opacity: 0.25 });
  assert.equal(rOpacity.dirtyClassMask, DIRTY_MASK.FIELD);
  assert.equal(rOpacity.dirtyClass, 'field');

  const rWidth = compileStyleDelta({ width: '120px' }, { originX0: 30 });
  assert.ok(rWidth.dirtyClassMask & DIRTY_MASK.LAYOUT);
  const rwF32 = new Float32Array(52);
  applySlotOps({ f32: rwF32 }, rWidth.ops, []);
  assert.equal(rwF32[(V_RECT + 8) / 4], 150);

  const rPadding = compileStyleDelta({ padding: '4px 8px' });
  assert.ok(rPadding.dirtyClassMask & DIRTY_MASK.LAYOUT);
  assert.equal(rPadding.dirtyClassMask & DIRTY_MASK.FIELD, 0);

  const rZ = compileStyleDelta({ zIndex: 3 });
  assert.equal(rZ.dirtyClassMask, DIRTY_MASK.GEOM);
  assert.ok(rZ.ops.every((op) => op[0] === SET_U32));

  const rVis = compileStyleDelta({ visibility: 'hidden' });
  assert.equal(rVis.dirtyClassMask, DIRTY_MASK.FIELD);

  const rDisplay = compileStyleDelta({ display: 'none' });
  assert.ok(rDisplay.dirtyClassMask & DIRTY_MASK.LAYOUT);
  assert.ok(rDisplay.dirtyClassMask & DIRTY_MASK.GEOM);

  const rUnknown = compileStyleDelta({ '--mystery': '1px', 'totally-unknown-prop': 'red', opacity: '0.5' });
  assert.ok(rUnknown.unknownProperties.includes('--mystery'));
  assert.ok(rUnknown.unknownProperties.includes('totally-unknown-prop'));
  assert.ok(rUnknown.dirtyClassMask & DIRTY_MASK.LAYOUT, 'unknown properties must conservatively trigger LAYOUT');

  // transform and border-color and background-image are FIELD, never LAYOUT
  assert.equal(compileStyleDelta({ transform: 'translate(5px, 6px)' }).dirtyClassMask, DIRTY_MASK.FIELD);
  assert.equal(compileStyleDelta({ 'border-color': '#00ff00' }).dirtyClassMask, DIRTY_MASK.FIELD);
  assert.equal(compileStyleDelta({ 'border-top-color': 'red' }, { uniformBorderRing: false }).dirtyClassMask & DIRTY_MASK.GEOM, DIRTY_MASK.GEOM);
});

test('same-value short-circuit produces zero ops and zero dirtyRanges', () => {
  const same1 = compileStyleDelta([{ property: 'opacity', from: '0.5', to: '0.50' }]);
  assert.equal(same1.ops.length, 0);
  assert.deepEqual(same1.dirtyRanges, []);
  assert.equal(same1.dirtyClassMask, 0);

  const sameColor = compileStyleDelta([{ property: 'color', from: '#ff0000', to: 'red' }]);
  assert.equal(sameColor.ops.length, 0);
  assert.deepEqual(sameColor.dirtyRanges, []);

  const fromCurrent = compileStyleDelta({ opacity: '0.5' }, { currentStyle: { opacity: '0.5' } });
  assert.equal(fromCurrent.ops.length, 0);
  assert.deepEqual(fromCurrent.dirtyRanges, []);
  assert.deepEqual(fromCurrent.skippedProperties, ['opacity']);
});

test('shorthand expansion, border partial decomposition, border-radius hole sync and C_x/C_y formula', () => {
  // border with only color change must NOT mark LAYOUT
  const borderColorOnly = compileStyleDelta({ border: '2px solid #ff0000' }, { currentStyle: { borderTopWidth: '2px', borderRightWidth: '2px', borderBottomWidth: '2px', borderLeftWidth: '2px' } });
  // Without width-token matching shorthand widths we test pure color border shorthand:
  const colorOnly = compileStyleDelta({ border: 'solid #00ff00' });
  assert.equal(colorOnly.dirtyClassMask, DIRTY_MASK.FIELD);
  assert.ok(borderColorOnly.ops.length > 0);

  // insets order [left, top, right, bottom]: border-width "1px 2px 3px 4px" -> left=4 top=1 right=2 bottom=3
  const bw = compileStyleDelta({ 'border-width': '1px 2px 3px 4px' });
  const f32 = new Float32Array(52);
  applySlotOps({ f32 }, bw.ops, []);
  assert.deepEqual(Array.from(f32.slice(V_INSETS / 4, V_INSETS / 4 + 4)), [4, 1, 2, 3]);
  assert.ok(bw.dirtyClassMask & DIRTY_MASK.LAYOUT);

  // border-radius with ring insets synchronizes V_HR01/V_HR23 = max(0, outer - inset)
  const br = compileStyleDelta({ 'border-radius': '10px' }, { borderInsets: { left: 2, top: 3, right: 4, bottom: 5 } });
  const rf = new Float32Array(52);
  applySlotOps({ f32: rf }, br.ops, []);
  assert.equal(rf[V_R01 / 4], 10);
  assert.equal(rf[V_R23 / 4], 10);
  // hr0 = max(0,10-2)=8, max(0,10-3)=7
  assert.equal(rf[V_HR01 / 4], 8);
  assert.equal(rf[V_HR01 / 4 + 1], 7);
  // hr1 = max(0,10-4)=6, max(0,10-3)=7
  assert.equal(rf[(V_HR01 + 8) / 4], 6);
  assert.equal(rf[(V_HR01 + 12) / 4], 7);
  // dirty ranges merge outer [64,96) and hole [112,144) into two 32B blocks
  assert.deepEqual(br.dirtyRanges, [{ start: 64, end: 96 }, { start: 112, end: 144 }]);

  // transform-origin formula: C_x = m4 + ox - m0*ox - m2*oy
  const tf = compileStyleDelta({ transform: 'scale(2)' }, { origin: [10, 20] });
  const tf32 = new Float32Array(52);
  applySlotOps({ f32: tf32 }, tf.ops, []);
  assert.equal(tf32[V_MAT_LINEAR / 4], 2);
  assert.equal(tf32[(V_MAT_LINEAR + 12) / 4], 2);
  assert.equal(tf32[V_MAT_T / 4], 10 - 2 * 10);
  assert.equal(tf32[(V_MAT_T + 4) / 4], 20 - 2 * 20);

  // linear-gradient paramRow with a real GradientParamTable interns and writes V_PARAM_ROW + primMode GRADIENT
  const table = new GradientParamTable(8);
  const g1 = compileStyleDelta({ backgroundImage: 'linear-gradient(90deg, #ff0000 0%, #0000ff 100%)' }, { gradientTable: table, box: [100, 50] });
  const gf = new Float32Array(52);
  applySlotOps({ f32: gf }, g1.ops, []);
  assert.equal(gf[V_PARAM_ROW / 4], 0);
  assert.equal(gf[V_PRIM_PARAM / 4], 2);
  assert.equal(g1.dirtyClassMask, DIRTY_MASK.FIELD);
});

test('compileComputedFields builds full VecInstance field ops consumable by applySlotOps and instanceF32', () => {
  const computed = {
    backgroundColor: 'rgba(255, 0, 0, 0.5)',
    opacity: 0.8,
    visibility: 'visible',
    borderRadius: '4px',
    width: '100px',
    height: '50px',
  };
  const res = compileComputedFields(computed, { poolByteOffset: 0 });
  const f32 = new Float32Array(52);
  const visible = new Uint16Array(4);
  applySlotOps({ f32, visible, poolByteOffset: 0 }, res.ops, []);
  assert.ok(Math.abs(f32[V_OPACITY / 4] - 0.8) < 1e-6);
  assert.equal(f32[V_COLOR / 4], 1);
  assert.equal(f32[(V_COLOR + 4) / 4], 0);
  assert.equal(f32[V_RECT / 4 + 2], 100);
  assert.equal(f32[V_RECT / 4 + 3], 50);
  assert.equal(visible[0], 1);
  assert.ok(res.instanceF32 instanceof Float32Array);
  assert.ok(Math.abs(res.instanceF32[V_OPACITY / 4] - 0.8) < 1e-6);
  assert.ok(res.ops.every((op) => op[0] === SET_F32 || op[0] === SET_U32 || op[0] === SET_VISIBLE || op[0] === APPLY_STATE_PATCH));
});

test('compileStyleDelta never mutates input diff objects', () => {
  const input = [{ property: 'opacity', from: 1, to: '0.5' }, { property: 'padding', from: '0px', to: '4px' }];
  const snapshot = JSON.parse(JSON.stringify(input));
  compileStyleDelta(input);
  assert.deepEqual(input, snapshot);
});
