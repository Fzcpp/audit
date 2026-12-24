import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as L from '../../src/field-mapper/vec-layout.mjs';
import * as Off from '../../src/field-mapper/vec-offsets.mjs';
import { STYLE_FIELD_KEYS } from '../../src/ir/lk2-patch.mjs';
import * as M21 from '../../prototypes/batch/instance-layout.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');

const DOC_V_ROWS = [
  ['V_RECT', 0],
  ['V_MAT_LINEAR', 16],
  ['V_MAT_T', 32],
  ['V_COLOR', 48],
  ['V_R01', 64],
  ['V_R23', 80],
  ['V_INSETS', 96],
  ['V_HR01', 112],
  ['V_HR23', 128],
  ['V_HOLE_COV_PARAM', 144],
  ['V_AUX0', 160],
  ['V_AUX1', 176],
  ['V_AUX2', 192],
];

const DOC_T_ROWS = [
  ['T_RECT', 0],
  ['T_UV_RECT', 16],
  ['T_CLAMP', 32],
  ['T_TINT', 48],
  ['T_MAT_LINEAR', 64],
  ['T_MAT_T_OP', 80],
  ['T_PARAM', 96],
  ['T_AUX_UV', 112],
];

test('VecInstance offsets match docs/02 §5.1 verbatim and M21 V_OFFSETS', () => {
  const doc = readFileSync(path.join(AUDIT_ROOT, 'docs', '02-IR-SPEC-AND-SLOTS.md'), 'utf8').replace(/\r\n?/g, '\n');
  assert.ok(L.VEC_STRIDE_BYTES === 208 && L.V_STRIDE === 208);
  assert.equal(M21.V_STRIDE, L.VEC_STRIDE_BYTES);
  assert.equal(L.VEC_FIELDS.length, 13);

  for (const [name, offset] of DOC_V_ROWS) {
    assert.equal(L[name], offset, `${name} constant`);
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rowRe = new RegExp(`\\|\\s*${offset}(?:（[^|]*)?\\s*\\|\\s*\`${escaped}\``);
    assert.ok(rowRe.test(doc), `docs/02 §5.1 contains ${name} at ${offset}`);
  }

  assert.equal(L.V_MAT_CX, 32);
  assert.equal(L.V_MAT_CY, 36);
  assert.equal(L.V_OPACITY, 40);
  assert.equal(L.V_PRIM_PARAM, 44);
  assert.equal(L.V_HOLE_OFF_X, 144);
  assert.equal(L.V_HOLE_OFF_Y, 148);
  assert.equal(L.V_COV_POW, 152);
  assert.equal(L.V_PARAM_ROW, 156);
  assert.equal(L.V_GRADIENT_ROW, 156);

  assert.equal(M21.V_OFFSETS.RECT, L.V_RECT);
  assert.equal(M21.V_OFFSETS.MAT_LINEAR, L.V_MAT_LINEAR);
  assert.equal(M21.V_OFFSETS.MAT_T_OPACITY_PRIM, L.V_MAT_T);
  assert.equal(M21.V_OFFSETS.COLOR, L.V_COLOR);
  assert.equal(M21.V_OFFSETS.R01, L.V_R01);
  assert.equal(M21.V_OFFSETS.R23, L.V_R23);
  assert.equal(M21.V_OFFSETS.INSETS, L.V_INSETS);
  assert.equal(M21.V_OFFSETS.HR01, L.V_HR01);
  assert.equal(M21.V_OFFSETS.HR23, L.V_HR23);
  assert.equal(M21.V_OFFSETS.HOLE_COV_PARAM, L.V_HOLE_COV_PARAM);
  assert.equal(M21.V_OFFSETS.AUX0, L.V_AUX0);
  assert.equal(M21.V_OFFSETS.AUX1, L.V_AUX1);
  assert.equal(M21.V_OFFSETS.AUX2, L.V_AUX2);

  // Baseline scene.js IDENTITY is [1,0,0,1]; docs prose [1,0,1,0] is a typo verified against M21.
  assert.deepEqual(L.IDENTITY_LINEAR, [1, 0, 0, 1]);
  assert.deepEqual(M21.IDENTITY_LINEAR, [1, 0, 0, 1]);

  for (let i = 0; i < L.VEC_FIELDS.length; i += 1) {
    const a = L.VEC_FIELDS[i];
    assert.equal(a.offset % 16, 0);
    assert.equal(a.byteLength, 16);
    assert.ok(a.offset + a.byteLength <= L.VEC_STRIDE_BYTES);
    for (let j = i + 1; j < L.VEC_FIELDS.length; j += 1) {
      const b = L.VEC_FIELDS[j];
      const overlap = a.offset < b.offset + b.byteLength && b.offset < a.offset + a.byteLength;
      assert.equal(overlap, false, `${a.name} overlaps ${b.name}`);
    }
  }
});

test('TexInstance offsets match docs/02 §5.1 and do not overlap', () => {
  const doc = readFileSync(path.join(AUDIT_ROOT, 'docs', '02-IR-SPEC-AND-SLOTS.md'), 'utf8').replace(/\r\n?/g, '\n');
  assert.equal(L.TEX_STRIDE_BYTES, 128);
  assert.equal(L.T_STRIDE, 128);
  assert.equal(L.TEX_FIELDS.length, 8);
  for (const [name, offset] of DOC_T_ROWS) {
    assert.equal(L[name], offset, `${name} constant`);
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rowRe = new RegExp(`\\|\\s*${offset}(?:（[^|]*)?\\s*\\|\\s*\`${escaped}\``);
    assert.ok(rowRe.test(doc), `docs/02 §5.1 contains ${name} at ${offset}`);
  }
  assert.equal(L.T_OPACITY, 88);
  assert.equal(L.T_TEX_MODE_PARAM, 92);
  assert.equal(L.T_TEX_LAYER, 96);
  assert.equal(L.T_FILTER_PARAM_ROW, 100);
  assert.equal(L.T_AUX_U, 104);
  assert.equal(L.T_AUX_V, 108);

  for (let i = 0; i < L.TEX_FIELDS.length; i += 1) {
    const a = L.TEX_FIELDS[i];
    assert.equal(a.offset % 16, 0);
    assert.equal(a.byteLength, 16);
    assert.ok(a.offset + a.byteLength <= L.TEX_STRIDE_BYTES);
    for (let j = i + 1; j < L.TEX_FIELDS.length; j += 1) {
      const b = L.TEX_FIELDS[j];
      assert.equal(a.offset < b.offset + b.byteLength && b.offset < a.offset + a.byteLength, false);
    }
  }
});

test('named offset constants, radius pairs and V_OFFSETS aliases are consistent', () => {
  for (const [key, value] of Object.entries(Off)) {
    assert.equal(typeof value, 'number', `${key} is numeric byte offset`);
    assert.ok(Number.isInteger(value) && value >= 0, `${key} >= 0`);
    assert.equal(value, L[key]);
  }
  assert.equal(L.V_BORDER_WIDTHS, L.V_INSETS);
  assert.equal(L.V_BORDER_COLOR, L.V_COLOR);
  assert.equal(L.V_RADII, L.V_R01);
  assert.deepEqual([L.V_R0, L.V_R1, L.V_R2, L.V_R3], [64, 72, 80, 88]);
  assert.equal(L.T_UV, L.T_UV_RECT);
  assert.equal(L.T_GLYPH, L.T_TEX_LAYER);
});

test('byteOffsetToViewIndex enforces 4/2/1 alignment and accepts view aliases', () => {
  assert.equal(L.byteOffsetToViewIndex(0, 'f32'), 0);
  assert.equal(L.byteOffsetToViewIndex(48, 'f32'), 12);
  assert.equal(L.byteOffsetToViewIndex(40, 'u32'), 10);
  assert.equal(L.byteOffsetToViewIndex(52, 'i32'), 13);
  assert.equal(L.byteOffsetToViewIndex(46, 'u16'), 23);
  assert.equal(L.byteOffsetToViewIndex(47, 'u8'), 47);
  assert.equal(L.byteOffsetToViewIndex(48, 'visible'), 24);
  assert.equal(L.byteOffsetToViewIndex(49, 'u8'), 49);
  assert.equal(L.byteOffsetToViewIndex(52, Float32Array), 13);
  assert.equal(L.byteOffsetToViewIndex(52, new Uint16Array(4)), 26);

  assert.throws(() => L.byteOffsetToViewIndex(2, 'f32'), /4-byte aligned/);
  assert.throws(() => L.byteOffsetToViewIndex(6, 'u32'), /4-byte aligned/);
  assert.throws(() => L.byteOffsetToViewIndex(3, 'u16'), /2-byte aligned/);
  assert.throws(() => L.byteOffsetToViewIndex(-4, 'f32'), RangeError);
  assert.throws(() => L.byteOffsetToViewIndex(4.5, 'f32'), RangeError);
  assert.throws(() => L.byteOffsetToViewIndex(4, 'unknown-view'), RangeError);
});

test('CSS_TO_FIELD exposes required fields and covers all 90 wire STYLE_FIELD_KEYS', () => {
  for (const prop of ['opacity', 'visibility', 'z-index', 'zIndex', 'background-color', 'backgroundColor', 'color', 'border-color', 'border-radius', 'width', 'height', 'padding', 'transform', 'background-image', 'display']) {
    const d = L.CSS_TO_FIELD[prop];
    assert.ok(d, `${prop} mapped`);
    assert.equal(typeof d.transformValue, 'function');
    assert.ok(['field', 'geom', 'layout', 'layout|geom', 'geom|field', 'layout|geom|field', 'layout|field'].includes(d.dirtyClass), `${prop} dirtyClass ${d.dirtyClass}`);
    assert.equal(typeof d.dirtyClassMask, 'number');
  }
  assert.equal(STYLE_FIELD_KEYS.length, 90);
  for (const key of STYLE_FIELD_KEYS) {
    assert.ok(L.CSS_TO_FIELD[key], `wire key ${key} present (camelCase)`);
    assert.ok(L.getCssFieldDescriptor(key), `wire key ${key} resolvable`);
  }
  assert.equal(Object.prototype.propertyIsEnumerable.call(L.CSS_TO_FIELD, 'backgroundColor'), false);
  assert.equal(L.CSS_TO_FIELD.backgroundColor, L.CSS_TO_FIELD['background-color']);
  assert.equal(L.CSS_TO_FIELD.opacity.dirtyClass, 'field');
  assert.equal(L.CSS_TO_FIELD.opacity.dirtyClassMask, L.DIRTY_MASK.FIELD);
  assert.equal(L.CSS_TO_FIELD['width'].dirtyClassMask, L.DIRTY_MASK.LAYOUT);
  assert.equal(L.CSS_TO_FIELD.padding.dirtyClassMask, L.DIRTY_MASK.LAYOUT);
  assert.equal(L.CSS_TO_FIELD['z-index'].dirtyClass, 'geom');
  assert.equal(L.CSS_TO_FIELD['z-index'].dirtyClassMask & L.DIRTY_MASK.LAYOUT, 0);

  assert.equal(L.CSS_TO_FIELD.opacity.transformValue('50%'), 0.5);
  assert.deepEqual(L.CSS_TO_FIELD['background-color'].transformValue('rgba(0, 255, 0, 0.5)'), [0, 1, 0, 0.5]);
  assert.throws(() => L.CSS_TO_FIELD['width'].transformValue('auto'), /auto/);
});

test('src/field-mapper runtime sources are pure browser-safe JS with LF and no eval/Function', () => {
  const srcDir = path.join(AUDIT_ROOT, 'src', 'field-mapper');
  const files = readdirSync(srcDir).filter((f) => f.endsWith('.mjs'));
  assert.ok(files.includes('vec-layout.mjs') && files.includes('style-to-slots.mjs') && files.includes('gradient-params.mjs'));
  for (const file of files) {
    const text = readFileSync(path.join(srcDir, file), 'utf8');
    assert.equal(text.includes('\r'), false, `${file} must use LF line endings`);
    assert.equal(/(?:from|import)\s*['"]node:/.test(text), false, `${file} must not import node: builtins`);
    assert.equal(/(?:^|[^\w$])eval\s*\(/m.test(text), false, `${file} must not use eval`);
    assert.equal(/new\s+Function\b/.test(text), false, `${file} must not use new Function`);
    assert.equal(/\bTextEncoder\b|\bTextDecoder\b/.test(text), false, `${file} must not rely on TextEncoder/TextDecoder`);
  }
});
