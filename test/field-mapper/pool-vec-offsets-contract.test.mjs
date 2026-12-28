import test from 'node:test';
import assert from 'node:assert/strict';

import * as L from '../../src/field-mapper/vec-layout.mjs';
import * as Off from '../../src/field-mapper/vec-offsets.mjs';

// vec-offsets.mjs documents itself as re-exporting "every named byte-offset
// constant (V_* / T_* / M_* / TS_*)" from vec-layout.mjs. Strides, float
// counts and the V_OFFSETS/T_OFFSETS objects are sizes/shapes, not byte
// offsets, so the namespace stays numeric-offset-only.
const EXPECTED_KEYS = [
  'V_RECT', 'V_MAT_LINEAR', 'V_MAT_T', 'V_MAT_CX', 'V_MAT_CY', 'V_OPACITY',
  'V_PRIM_PARAM', 'V_PRIM', 'V_PRIM_MODE', 'V_COLOR', 'V_R01', 'V_R23',
  'V_INSETS', 'V_HR01', 'V_HR23', 'V_HOLE_COV_PARAM', 'V_HOLE_OFF_X',
  'V_HOLE_OFF_Y', 'V_COV_POW', 'V_PARAM_ROW', 'V_GRADIENT_ROW', 'V_AUX0',
  'V_AUX1', 'V_AUX2', 'V_RADII', 'V_R0', 'V_R1', 'V_R2', 'V_R3', 'V_HR0',
  'V_HR1', 'V_HR2', 'V_HR3', 'V_BORDER_WIDTHS', 'V_BORDER_INSET_LEFT',
  'V_BORDER_INSET_TOP', 'V_BORDER_INSET_RIGHT', 'V_BORDER_INSET_BOTTOM',
  'V_BORDER_COLOR', 'V_PROGRESS', 'V_SCALE_X', 'V_VALUE', 'M_ZINDEX',
  'V_ZINDEX', 'VISIBLE_FLAG_BYTE_OFFSET', 'V_VISIBLE', 'T_RECT',
  'T_UV_RECT', 'T_UV', 'T_CLAMP', 'T_TINT', 'T_MAT_LINEAR', 'T_MAT_T_OP',
  'T_MAT_CX', 'T_MAT_CY', 'T_OPACITY', 'T_TEX_MODE_PARAM', 'T_PARAM',
  'T_TEX_LAYER', 'T_GLYPH', 'T_FILTER_PARAM_ROW', 'T_AUX_U', 'T_AUX_V',
  'T_AUX_UV', 'TS_COLOR_RGBA', 'TS_FONT_KEY_ID', 'TS_TEXT_STR_IDX',
];

test('vec-offsets re-exports every documented byte-offset constant, TS_* included', () => {
  assert.deepEqual(Object.keys(Off).sort(), [...EXPECTED_KEYS].sort());
  for (const key of EXPECTED_KEYS) {
    assert.equal(Off[key], L[key], `${key} must re-export the vec-layout value`);
  }
  // The TS_* trio was missing despite the header listing TS_*; pin it
  // against the TextSlot layouts so a dropped re-export turns red here.
  assert.equal(Off.TS_COLOR_RGBA, L.TEXT_SLOT_F32_LAYOUT.colorRGBA);
  assert.equal(Off.TS_FONT_KEY_ID, L.TEXT_SLOT_U32_LAYOUT.fontKeyId);
  assert.equal(Off.TS_TEXT_STR_IDX, L.TEXT_SLOT_U32_LAYOUT.textStrIdx);
});

test('every vec-offsets value is a finite non-negative 4-aligned integer within its family stride', () => {
  for (const [key, value] of Object.entries(Off)) {
    assert.equal(typeof value, 'number', `${key} must escape as a number, not a shared object`);
    assert.ok(Number.isInteger(value) && value >= 0, `${key} = ${value}`);
    assert.equal(value % 4, 0, `${key} = ${value} must be f32-aligned`);
    if (key.startsWith('T_')) {
      assert.ok(value < L.TEX_STRIDE_BYTES, `${key} = ${value} inside TexInstance stride`);
    } else if (key.startsWith('V_')) {
      // V_ZINDEX/V_VISIBLE live in their own meta/visible views at 0.
      assert.ok(value < L.VEC_STRIDE_BYTES, `${key} = ${value} inside VecInstance stride`);
    } else {
      // MetaU32 / visibility / TextSlot offsets live in their own views at 0.
      assert.ok(
        key.startsWith('TS_') || key === 'M_ZINDEX' || key === 'VISIBLE_FLAG_BYTE_OFFSET',
        `${key} family`,
      );
      assert.ok(value < L.TEXT_SLOT_F32_LAYOUT.sizeBytes, `${key} = ${value} inside TextSlot`);
    }
  }
});

test('vec-offsets aliases stay identical to their base offsets', () => {
  assert.equal(Off.V_RADII, Off.V_R01);
  assert.equal(Off.V_BORDER_WIDTHS, Off.V_INSETS);
  assert.equal(Off.V_BORDER_COLOR, Off.V_COLOR);
  assert.equal(Off.V_PRIM, Off.V_PRIM_PARAM);
  assert.equal(Off.V_PRIM_MODE, Off.V_PRIM_PARAM);
  assert.equal(Off.V_PROGRESS, Off.V_MAT_LINEAR);
  assert.equal(Off.V_SCALE_X, Off.V_MAT_LINEAR);
  assert.equal(Off.V_VALUE, Off.V_AUX0);
  assert.equal(Off.V_GRADIENT_ROW, Off.V_PARAM_ROW);
  assert.equal(Off.V_ZINDEX, Off.M_ZINDEX);
  assert.equal(Off.V_VISIBLE, Off.VISIBLE_FLAG_BYTE_OFFSET);
  assert.equal(Off.T_UV, Off.T_UV_RECT);
  assert.equal(Off.T_GLYPH, Off.T_TEX_LAYER);
  assert.equal(Off.T_TEX_LAYER, Off.T_PARAM);
  assert.deepEqual(
    [Off.V_BORDER_INSET_LEFT, Off.V_BORDER_INSET_TOP, Off.V_BORDER_INSET_RIGHT, Off.V_BORDER_INSET_BOTTOM],
    [Off.V_INSETS, Off.V_INSETS + 4, Off.V_INSETS + 8, Off.V_INSETS + 12],
  );
});

test('component offsets tile their vec4 rows without drifting into neighbours', () => {
  // V_MAT_T row aliases its first float; CX/CY/opacity/prim follow.
  assert.deepEqual([Off.V_MAT_T, Off.V_MAT_CX, Off.V_MAT_CY, Off.V_OPACITY, Off.V_PRIM_PARAM],
    [L.V_MAT_T, L.V_MAT_T, L.V_MAT_T + 4, L.V_MAT_T + 8, L.V_MAT_T + 12]);
  assert.equal(Off.V_COLOR, Off.V_MAT_T + 16);
  // Hole row: [covParam, offX, offY, covPow] packed before paramRow.
  assert.deepEqual([Off.V_HOLE_COV_PARAM, Off.V_HOLE_OFF_X, Off.V_HOLE_OFF_Y, Off.V_COV_POW],
    [144, 144, 148, 152]);
  assert.equal(Off.V_PARAM_ROW, Off.V_COV_POW + 4);
  // Radius pairs step 8 bytes (rx, ry) per corner.
  assert.deepEqual([Off.V_R0, Off.V_R1, Off.V_R2, Off.V_R3], [64, 72, 80, 88]);
  assert.deepEqual([Off.V_HR0, Off.V_HR1, Off.V_HR2, Off.V_HR3], [112, 120, 128, 136]);
  // Tex mat row: [tOp, cx, cy, opacity, texMode] before T_PARAM.
  assert.deepEqual([Off.T_MAT_T_OP, Off.T_MAT_CX, Off.T_MAT_CY, Off.T_OPACITY, Off.T_TEX_MODE_PARAM],
    [80, 80, 84, 88, 92]);
  assert.equal(Off.T_PARAM, Off.T_TEX_MODE_PARAM + 4);
});
