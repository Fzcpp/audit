// Slot offset/stride/alignment contract for vec-layout (M1309).
// Pure Node: no Chrome launch. Reconciles vec-layout.mjs against
// vec-offsets.mjs (read-only re-export), the docs/02 §5.1 tables, the
// cross-module consumer tables (scene-builder, glyph-atlas-index,
// prototypes/batch instance-layout), and a synthetic packing round-trip
// through the field-mapper writer (compileStyleDelta + applySlotOps).
import test from 'node:test';
import assert from 'node:assert/strict';

import * as L from '../../src/field-mapper/vec-layout.mjs';
import * as Off from '../../src/field-mapper/vec-offsets.mjs';
import * as SB from '../../src/scene-assembler/scene-builder.mjs';
import * as GA from '../../src/text-pack/glyph-atlas-index.mjs';
import * as M21 from '../../prototypes/batch/instance-layout.mjs';
import { compileStyleDelta, applyCompiledStyleOps } from '../../src/field-mapper/style-to-slots.mjs';
import { applySlotOps } from '../../src/ir/slots.mjs';

const at = (f32, byte) => f32[byte / 4];
const f32eq = (a, b) => Math.abs(a - b) < 1e-6;

test('strides are vec4 multiples and float counts agree (208/13 vec4, 128/8 vec4)', () => {
  assert.equal(L.VEC_STRIDE_BYTES, 208);
  assert.equal(L.V_STRIDE, L.VEC_STRIDE_BYTES);
  assert.equal(L.TEX_STRIDE_BYTES, 128);
  assert.equal(L.T_STRIDE, L.TEX_STRIDE_BYTES);
  // std140/std430-style struct rule for this module: every vec4 row is
  // 16-byte aligned and the struct stride is a multiple of 16.
  assert.equal(L.VEC_STRIDE_BYTES % 16, 0);
  assert.equal(L.TEX_STRIDE_BYTES % 16, 0);
  assert.equal(L.V_FLOATS, 52);
  assert.equal(L.T_FLOATS, 32);
  assert.equal(L.V_FLOATS * 4, L.VEC_STRIDE_BYTES);
  assert.equal(L.T_FLOATS * 4, L.TEX_STRIDE_BYTES);
  assert.equal(L.MAX_VEC4_ATTRIBUTES, 13);
  assert.equal(L.MAX_TEX4_ATTRIBUTES, 8);
  assert.equal(L.MAX_VEC4_ATTRIBUTES * 16, L.VEC_STRIDE_BYTES);
  assert.equal(L.MAX_TEX4_ATTRIBUTES * 16, L.TEX_STRIDE_BYTES);
  // Cross-module stride consumers must agree.
  assert.equal(SB.VEC_STRIDE, L.VEC_STRIDE_BYTES);
  assert.equal(SB.TEX_STRIDE, L.TEX_STRIDE_BYTES);
  assert.equal(GA.TEX_STRIDE, L.TEX_STRIDE_BYTES);
  assert.equal(GA.TEX_FLOATS, L.T_FLOATS);
  assert.equal(M21.V_STRIDE, L.VEC_STRIDE_BYTES);
  assert.equal(M21.V_FLOATS, L.V_FLOATS);
});

test('every vec4 row base is 16-byte aligned and rows tile [0, stride) with no gaps', () => {
  for (const [label, fields, stride] of [
    ['VecInstance', L.VEC_FIELDS, L.VEC_STRIDE_BYTES],
    ['TexInstance', L.TEX_FIELDS, L.TEX_STRIDE_BYTES],
  ]) {
    assert.equal(fields.length * 16, stride, `${label} field count covers stride`);
    for (let i = 0; i < fields.length; i += 1) {
      const f = fields[i];
      assert.equal(f.offset % 16, 0, `${label} ${f.name} vec4-aligned`);
      assert.equal(f.offset, i * 16, `${label} ${f.name} tiles in order`);
      assert.equal(f.byteLength, 16, `${label} ${f.name} is one vec4`);
      assert.equal(f.vec4Index, i, `${label} ${f.name} vec4Index`);
      assert.equal(f.view, 'f32');
      assert.ok(f.offset + f.byteLength <= stride);
    }
    const sorted = [...fields].sort((a, b) => a.offset - b.offset);
    for (let i = 1; i < sorted.length; i += 1) {
      assert.equal(sorted[i].offset, sorted[i - 1].offset + sorted[i - 1].byteLength, `${label} rows abut`);
    }
    assert.equal(sorted.at(-1).offset + sorted.at(-1).byteLength, stride, `${label} last row ends at stride`);
  }
});

test('vec2 corner pairs are 8-byte aligned and scalar components are 4-byte aligned', () => {
  // vec2 (two f32 = 8 B) pairs: V_R0..V_R3 / V_HR0..V_HR3 step by 8.
  assert.deepEqual([L.V_R0, L.V_R1, L.V_R2, L.V_R3], [64, 72, 80, 88]);
  assert.deepEqual([L.V_HR0, L.V_HR1, L.V_HR2, L.V_HR3], [112, 120, 128, 136]);
  for (const v of [L.V_R0, L.V_R1, L.V_R2, L.V_R3, L.V_HR0, L.V_HR1, L.V_HR2, L.V_HR3]) {
    assert.equal(v % 8, 0, `vec2 pair at ${v} is 8-aligned`);
  }
  // Every named V_/T_/M_/TS_ offset is a non-negative 4-aligned integer
  // (f32/u32 scalar alignment), checked through the vec-offsets surface too.
  for (const table of [L, Off]) {
    for (const [key, value] of Object.entries(table)) {
      if (!/^(V_|T_|M_|TS_)/.test(key) || typeof value !== 'number') continue;
      assert.ok(Number.isInteger(value) && value >= 0, `${key}=${value}`);
      assert.equal(value % 4, 0, `${key}=${value} must be 4-byte aligned`);
    }
  }
});

test('scalar components exactly fill their vec4 rows (no gaps, no overlaps)', () => {
  // Row 2 (V_MAT_T_OPACITY_PRIM): [Cx, Cy, opacity, primParam]
  assert.deepEqual([L.V_MAT_CX, L.V_MAT_CY, L.V_OPACITY, L.V_PRIM_PARAM], [32, 36, 40, 44]);
  assert.equal(L.V_MAT_T, L.V_MAT_CX);
  // Row 9 (V_HOLE_COV_PARAM): [holeOffX, holeOffY, covPow, paramRow]
  assert.deepEqual([L.V_HOLE_OFF_X, L.V_HOLE_OFF_Y, L.V_COV_POW, L.V_PARAM_ROW], [144, 148, 152, 156]);
  assert.equal(L.V_HOLE_COV_PARAM, L.V_HOLE_OFF_X);
  assert.equal(L.V_GRADIENT_ROW, L.V_PARAM_ROW);
  // Tex row 5 (T_MAT_T_OP): [Cx, Cy, opacity, texModeParam]
  assert.deepEqual([L.T_MAT_CX, L.T_MAT_CY, L.T_OPACITY, L.T_TEX_MODE_PARAM], [80, 84, 88, 92]);
  assert.equal(L.T_MAT_T_OP, L.T_MAT_CX);
  // Tex row 6 (T_PARAM): [texLayer, filterParamRow, auxU, auxV]
  assert.deepEqual([L.T_PARAM, L.T_FILTER_PARAM_ROW, L.T_AUX_U, L.T_AUX_V], [96, 100, 104, 108]);
  assert.equal(L.T_TEX_LAYER, L.T_PARAM);
  assert.equal(L.T_GLYPH, L.T_TEX_LAYER);
  // Border insets row: [left, top, right, bottom]
  assert.deepEqual(
    [L.V_BORDER_INSET_LEFT, L.V_BORDER_INSET_TOP, L.V_BORDER_INSET_RIGHT, L.V_BORDER_INSET_BOTTOM],
    [L.V_INSETS, L.V_INSETS + 4, L.V_INSETS + 8, L.V_INSETS + 12],
  );
  // Distinct scalar spans within one record must not overlap.
  const vecScalars = [L.V_MAT_CX, L.V_MAT_CY, L.V_OPACITY, L.V_PRIM_PARAM, L.V_HOLE_OFF_X, L.V_HOLE_OFF_Y, L.V_COV_POW, L.V_PARAM_ROW];
  const texScalars = [L.T_MAT_CX, L.T_MAT_CY, L.T_OPACITY, L.T_TEX_MODE_PARAM, L.T_FILTER_PARAM_ROW, L.T_AUX_U, L.T_AUX_V];
  for (const spans of [vecScalars, texScalars]) {
    assert.equal(new Set(spans).size, spans.length, 'scalar offsets are distinct within a record');
  }
});

test('TextSlot f32/u32 layouts tile their 32-byte blocks', () => {
  assert.deepEqual(L.TEXT_SLOT_F32_LAYOUT, {
    colorRGBA: 0, availWidth: 16, lineHeight: 20, letterSpacing: 24, textAlign: 28, sizeBytes: 32,
  });
  // colorRGBA is a vec4 (16 B); the four following scalars fill the rest.
  assert.equal(L.TEXT_SLOT_F32_LAYOUT.availWidth - L.TEXT_SLOT_F32_LAYOUT.colorRGBA, 16);
  assert.deepEqual(L.TEXT_SLOT_U32_LAYOUT, {
    fontKeyId: 0, layoutFontStyleId: 4, textStrIdx: 8, overrideStrIdx: 12,
    fontMetricsRev: 16, glyphSliceStart: 20, glyphSliceCount: 24, modeFlags: 28, sizeBytes: 32,
  });
  for (const layout of [L.TEXT_SLOT_F32_LAYOUT, L.TEXT_SLOT_U32_LAYOUT]) {
    for (const v of Object.values(layout)) assert.equal(v % 4, 0);
  }
  assert.equal(L.TS_COLOR_RGBA, L.TEXT_SLOT_F32_LAYOUT.colorRGBA);
  assert.equal(L.TS_FONT_KEY_ID, L.TEXT_SLOT_U32_LAYOUT.fontKeyId);
  assert.equal(L.TS_TEXT_STR_IDX, L.TEXT_SLOT_U32_LAYOUT.textStrIdx);
});

test('vec-offsets.mjs re-exports match vec-layout constants exactly', () => {
  // vec-offsets is the consumer-facing offset table; every key it exports
  // must carry the vec-layout value (no independent constants to drift).
  for (const [key, value] of Object.entries(Off)) {
    assert.equal(value, L[key], `vec-offsets ${key} must equal vec-layout ${key}`);
  }
  // And every documented named offset constant must be present there.
  for (const key of [
    'V_RECT', 'V_MAT_LINEAR', 'V_MAT_T', 'V_COLOR', 'V_OPACITY', 'V_PRIM_PARAM',
    'V_R01', 'V_R23', 'V_INSETS', 'V_HR01', 'V_HR23', 'V_HOLE_COV_PARAM', 'V_PARAM_ROW',
    'V_AUX0', 'V_AUX1', 'V_AUX2', 'T_RECT', 'T_UV_RECT', 'T_CLAMP', 'T_TINT',
    'T_MAT_LINEAR', 'T_MAT_T_OP', 'T_OPACITY', 'T_PARAM', 'T_TEX_LAYER', 'T_FILTER_PARAM_ROW', 'T_AUX_UV',
  ]) {
    assert.ok(key in Off, `vec-offsets exports ${key}`);
  }
});

test('V_OFFSETS/T_OFFSETS agree with every cross-module consumer table', () => {
  // scene-builder (render-plan SoA + scene assembler), glyph-atlas-index
  // (text packer) and the M21 prototype layout are independent copies of
  // the same §5.1 tables; any drift shows up as a wrong attribute offset
  // in slot-compiled rendering. Every key present in a consumer table
  // must match vec-layout, and vec-layout must not miss consumer keys.
  for (const [label, table] of [['scene-builder VEC_OFFSETS', SB.VEC_OFFSETS], ['prototype V_OFFSETS', M21.V_OFFSETS]]) {
    for (const [key, value] of Object.entries(table)) {
      assert.equal(L.V_OFFSETS[key], value, `${label}.${key} must match vec-layout V_OFFSETS`);
    }
  }
  for (const [label, table] of [['scene-builder TEX_OFFSETS', SB.TEX_OFFSETS], ['glyph-atlas T_OFFSETS', GA.T_OFFSETS]]) {
    for (const [key, value] of Object.entries(table)) {
      assert.equal(L.T_OFFSETS[key], value, `${label}.${key} must match vec-layout T_OFFSETS`);
    }
  }
  // Scalar convenience keys the consumers rely on must exist in vec-layout
  // tables (M1309 fix: MAT_T/OPACITY/PRIM_PARAM/PARAM_ROW were missing).
  assert.equal(L.V_OFFSETS.MAT_T, 32);
  assert.equal(L.V_OFFSETS.OPACITY, 40);
  assert.equal(L.V_OFFSETS.PRIM_PARAM, 44);
  assert.equal(L.V_OFFSETS.PARAM_ROW, 156);
  assert.equal(L.T_OFFSETS.OPACITY, 88);
  // Row bases in the tables must equal the named constants / field rows.
  const vecRowByOffset = new Map(L.VEC_FIELDS.map((f) => [f.offset, f.name]));
  for (const [key, value] of Object.entries(L.V_OFFSETS)) {
    assert.equal(value % 4, 0, `V_OFFSETS.${key} aligned`);
    assert.ok(value < L.VEC_STRIDE_BYTES, `V_OFFSETS.${key} inside stride`);
    if (value % 16 === 0) assert.ok(vecRowByOffset.has(value) || key === 'NONE', `V_OFFSETS.${key}@${value} is a row base`);
  }
  for (const f of L.VEC_FIELDS) assert.ok(Object.values(L.V_OFFSETS).includes(f.offset), `row ${f.name} represented in V_OFFSETS`);
  for (const f of L.TEX_FIELDS) assert.ok(Object.values(L.T_OFFSETS).includes(f.offset), `row ${f.name} represented in T_OFFSETS`);
});

test('glyph-atlas float indices agree with TexInstance byte offsets', () => {
  // T_INDEX is in float units; byte = index * 4 must land on the declared
  // T_* offsets (this is the packing side of the tex packer).
  assert.equal(GA.T_INDEX.TEX_LAYER * 4, L.T_PARAM);
  assert.equal(GA.T_INDEX.OPACITY * 4, L.T_OPACITY);
  assert.equal(GA.T_INDEX.TEX_MODE_PARAM * 4, L.T_TEX_MODE_PARAM);
  assert.equal(GA.T_INDEX.FILTER_PARAM_ROW * 4, L.T_FILTER_PARAM_ROW);
  assert.equal(GA.T_INDEX.AUX_U * 4, L.T_AUX_U);
  assert.equal(GA.T_INDEX.AUX_V * 4, L.T_AUX_V);
  assert.equal(GA.T_INDEX.R * 4, L.T_TINT);
  assert.equal(GA.T_INDEX.U * 4, L.T_UV_RECT);
  assert.equal(GA.T_INDEX.CX0 * 4, L.T_CLAMP);
  assert.equal(GA.T_INDEX.M0 * 4, L.T_MAT_LINEAR);
});

test('packing a synthetic record lands values at the offsets vec-layout declares', () => {
  const style = {
    'background-color': 'rgb(10, 20, 30)',
    opacity: '0.5',
    transform: 'translate(5px, 7px)',
    'border-width': '2px',
    'border-radius': '3px 4px',
  };
  const compiled = compileStyleDelta(style, {});
  assert.deepEqual(compiled.errors, []);
  const f = new Float32Array(L.V_FLOATS);
  applyCompiledStyleOps({ f32: f }, compiled, []);

  // Color at V_COLOR (the classic garbled-color regression slot).
  assert.ok(f32eq(at(f, L.V_COLOR), 10 / 255));
  assert.ok(f32eq(at(f, L.V_COLOR + 4), 20 / 255));
  assert.ok(f32eq(at(f, L.V_COLOR + 8), 30 / 255));
  assert.ok(f32eq(at(f, L.V_COLOR + 12), 1));
  // Opacity scalar inside the MAT_T row.
  assert.equal(at(f, L.V_OPACITY), 0.5);
  assert.equal(L.V_OFFSETS.OPACITY, L.V_OPACITY);
  // Transform: linear part at V_MAT_LINEAR, translation in the next row.
  assert.deepEqual(
    [at(f, L.V_MAT_LINEAR), at(f, L.V_MAT_LINEAR + 4), at(f, L.V_MAT_LINEAR + 8), at(f, L.V_MAT_LINEAR + 12)],
    [1, 0, 0, 1],
  );
  assert.equal(at(f, L.V_MAT_CX), 5);
  assert.equal(at(f, L.V_MAT_CY), 7);
  // Insets [left, top, right, bottom] all 2.
  assert.deepEqual(
    [at(f, L.V_INSETS), at(f, L.V_BORDER_INSET_TOP), at(f, L.V_BORDER_INSET_RIGHT), at(f, L.V_BORDER_INSET_BOTTOM)],
    [2, 2, 2, 2],
  );
  // Radii: outer pairs at V_R01/V_R23, hole pairs at V_HR01/V_HR23. The
  // style-delta path writes hole radii equal to the outer pairs (inset
  // subtraction happens in borderRadiusFields when ctx insets are given,
  // covered in the corner test below), so both rows carry [3,3,4,4] here.
  assert.deepEqual([at(f, L.V_R0), at(f, L.V_R0 + 4), at(f, L.V_R1), at(f, L.V_R1 + 4)], [3, 3, 4, 4]);
  assert.deepEqual([at(f, L.V_HR0), at(f, L.V_HR0 + 4), at(f, L.V_HR1), at(f, L.V_HR1 + 4)], [3, 3, 4, 4]);
  // Every emitted f32 op byte offset is 4-aligned and inside the stride.
  for (const op of compiled.ops) {
    if (op[0] !== 1) continue;
    assert.equal(op[1] % 4, 0, `op offset ${op[1]} aligned`);
    assert.ok(op[1] >= 0 && op[1] + 4 <= L.VEC_STRIDE_BYTES, `op offset ${op[1]} inside VecInstance`);
  }
});

test('two instances packed at V_STRIDE do not bleed into each other', () => {
  const f = new Float32Array(L.V_FLOATS * 2);
  const red = compileStyleDelta({ 'background-color': 'rgb(255, 0, 0)' }, {});
  const green = compileStyleDelta({ 'background-color': 'rgb(0, 255, 0)' }, {});
  const dirty = [];
  applySlotOps({ f32: f }, red.ops, dirty);
  // Second instance starts exactly one stride later; shift its ops by stride.
  const shifted = green.ops.map((op) => op[0] === 1 ? [op[0], op[1] + L.VEC_STRIDE_BYTES, op[2]] : op);
  applySlotOps({ f32: f }, shifted, dirty);
  assert.deepEqual([at(f, L.V_COLOR), at(f, L.V_COLOR + 4), at(f, L.V_COLOR + 8), at(f, L.V_COLOR + 12)], [1, 0, 0, 1]);
  const base1 = L.VEC_STRIDE_BYTES;
  assert.deepEqual(
    [at(f, base1 + L.V_COLOR), at(f, base1 + L.V_COLOR + 4), at(f, base1 + L.V_COLOR + 8), at(f, base1 + L.V_COLOR + 12)],
    [0, 1, 0, 1],
  );
  // Instance 0's trailing AUX2 row stays zero (no stride overflow write).
  assert.deepEqual(
    [at(f, L.V_AUX2), at(f, L.V_AUX2 + 4), at(f, L.V_AUX2 + 8), at(f, L.V_AUX2 + 12)],
    [0, 0, 0, 0],
  );
});

test('direct-write CSS descriptors stay inside their declared rows and stride', () => {
  const fieldRow = new Map([...L.VEC_FIELDS, ...L.TEX_FIELDS].map((f) => [f.name, f]));
  // Documented multi-row descriptors: transform spans MAT_LINEAR+MAT_T
  // (6 floats), border-radius spans R01+R23 plus hole rows via transform().
  const multiRowOk = new Set(['transform', 'translate', 'rotate', 'scale', 'border-radius']);
  let checked = 0;
  for (const [prop, d] of Object.entries(L.CSS_TO_FIELD)) {
    if (!d.directFieldWrite) continue;
    assert.equal(d.count, d.offsets.length, `${prop} count matches offsets`);
    assert.equal(d.offsets[0], d.byteOffset, `${prop} offsets[0] equals byteOffset`);
    const bpe = d.view === 'f32' || d.view === 'u32' || d.view === 'i32' ? 4 : d.view === 'visible' ? 2 : 4;
    for (const off of d.offsets) {
      assert.equal(off % bpe, 0, `${prop} offset ${off} aligned for ${d.view}`);
      checked += 1;
    }
    if (multiRowOk.has(prop)) continue;
    const row = fieldRow.get(d.field);
    if (!row) continue; // scalar fields (V_PARAM_ROW, T_FILTER_PARAM_ROW, ...) live inside a row
    for (const off of d.offsets) {
      assert.ok(off >= row.offset && off + 4 <= row.offset + row.byteLength, `${prop} offset ${off} inside ${d.field} row`);
    }
  }
  assert.ok(checked > 50, 'descriptor sweep actually covered offsets');
  // Scalar-row fields must still land inside their parent vec4 row.
  assert.ok(L.V_PARAM_ROW >= L.V_HOLE_COV_PARAM && L.V_PARAM_ROW < L.V_HOLE_COV_PARAM + 16);
  assert.ok(L.T_FILTER_PARAM_ROW >= L.T_PARAM && L.T_FILTER_PARAM_ROW < L.T_PARAM + 16);
  assert.ok(L.T_OPACITY >= L.T_MAT_T_OP && L.T_OPACITY < L.T_MAT_T_OP + 16);
});

test('corner-radius descriptors and borderRadiusFields agree on every corner offset', () => {
  const full = L.borderRadiusFields('1px 2px 3px 4px / 5px 6px 7px 8px', {});
  const fullOffsets = full.map((f) => f.byteOffset);
  assert.deepEqual(fullOffsets, [64, 68, 72, 76, 80, 84, 88, 92, 112, 116, 120, 124, 128, 132, 136, 140]);
  // Each single-corner descriptor's transform() must emit that corner's
  // outer pair at the descriptor offsets and the hole pair 48 bytes later
  // (V_HR01 - V_R01), never into a neighbouring corner.
  const corners = [
    ['border-top-left-radius', 0],
    ['border-top-right-radius', 1],
    ['border-bottom-right-radius', 2],
    ['border-bottom-left-radius', 3],
  ];
  for (const [prop, idx] of corners) {
    const d = L.CSS_TO_FIELD[prop];
    // Elliptical corner: horizontal radius before '/', vertical after.
    const fields = d.transform('10px / 20px', {});
    assert.deepEqual(fields.map((f) => f.byteOffset), [...d.offsets, d.offsets[0] + 48, d.offsets[1] + 48], `${prop} outer+hole offsets`);
    assert.equal(fields[0].value, 10);
    assert.equal(fields[1].value, 20);
    void idx;
  }
  // With border insets supplied, hole radii subtract the matching inset
  // (TL: left/top, TR: right/top, BR: right/bottom, BL: left/bottom).
  const holed = L.borderRadiusFields('10px', { borderInsets: { left: 2, top: 3, right: 4, bottom: 5 } });
  assert.deepEqual(holed.slice(8).map((f) => f.value), [8, 7, 6, 7, 6, 5, 8, 5]);
  // border-width shorthand order is [left, top, right, bottom] at V_INSETS..+12.
  const bw = L.CSS_TO_FIELD['border-width'];
  assert.deepEqual(bw.offsets, [L.V_INSETS, L.V_INSETS + 4, L.V_INSETS + 8, L.V_INSETS + 12]);
  assert.deepEqual(bw.transformValue('1px 2px 3px 4px', {}), [4, 1, 2, 3]);
});
