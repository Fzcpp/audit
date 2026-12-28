// Table-consistency contract for the vec-offsets surface (M1359).
// Pure Node: no Chrome. The offset table is the single source that writers
// alias into packed VecInstance / TexInstance records; a duplicated offset
// or a size guess that overruns a neighbour silently makes one style field
// overwrite another (radius writes landing in the colour row, opacity in
// the transform row, ...). This test therefore derives every field's byte
// span from the authoritative VEC_FIELDS/TEX_FIELDS row tables plus the
// scalar/component tiling documented in vec-layout.mjs, and checks:
//   1. every exported offset is an integer >= 0, 4-aligned, inside its
//      family's stride;
//   2. spans of distinct (non-alias) fields never overlap;
//   3. the documented alias/union groups are exactly the overlaps that
//      exist — no undocumented sharing, no stale alias claim;
//   4. VEC_FIELDS/TEX_FIELDS tile [0, stride) and stride covers the
//      largest field end;
//   5. the live CSS writer writes each property at the offset its
//      descriptor/name claims (border-radius never lands on V_COLOR,
//      background-color never lands on a radius row, ...).
// Field spans are derived here (helpers self-contained in this file);
// vec-offsets.mjs re-exports plain numbers, so its only in-scope fixability
// is the offset values themselves — which live in vec-layout.mjs. If a
// span/overlap failure ever points at vec-layout.mjs, this test reports it
// and the fix is filed out-of-scope; no offset is silently patched here.

import test from 'node:test';
import assert from 'node:assert/strict';

import * as Off from '../../src/field-mapper/vec-offsets.mjs';
import * as L from '../../src/field-mapper/vec-layout.mjs';
import { compileStyleDelta, applyCompiledStyleOps } from '../../src/field-mapper/style-to-slots.mjs';

const at = (f32, byte) => f32[byte / 4];

// ---------------------------------------------------------------------------
// Span model, derived from vec-layout.mjs structures (not guessed):
//  - each VEC_FIELDS/TEX_FIELDS row is one vec4: [offset, offset+16);
//  - V_R0..V_R3 / V_HR0..V_HR3 are vec2 corner pairs (8 B) inside the
//    V_R01/V_R23/V_HR01/V_HR23 rows;
//  - V_MAT_CX/CY, V_OPACITY, V_PRIM_PARAM are the four f32 scalars of row 2;
//    V_HOLE_OFF_X/Y, V_COV_POW, V_PARAM_ROW the four scalars of row 9;
//  - T_MAT_CX/CY, T_OPACITY, T_TEX_MODE_PARAM the scalars of Tex row 5;
//    T_PARAM(==T_TEX_LAYER/T_GLYPH) is a scalar alias of Tex row 6's first
//    slot, T_FILTER_PARAM_ROW/T_AUX_U/T_AUX_V its siblings;
//  - V_BORDER_INSET_* are the four f32 scalars of the V_INSETS row.
// A name not listed here gets the conservative 4-byte scalar span unless it
// aliases a row base, in which case its span is that row's span (resolved
// through the alias table below).
// ---------------------------------------------------------------------------

const VEC2_PAIRS = ['V_R0', 'V_R1', 'V_R2', 'V_R3', 'V_HR0', 'V_HR1', 'V_HR2', 'V_HR3'];
const VEC_SCALARS = [
  'V_MAT_CX', 'V_MAT_CY', 'V_OPACITY',
  // V_PRIM_PARAM/V_PRIM/V_PRIM_MODE are one scalar slot (row 2's 4th f32).
  'V_PRIM_PARAM', 'V_PRIM', 'V_PRIM_MODE',
  'V_BORDER_INSET_LEFT', 'V_BORDER_INSET_TOP', 'V_BORDER_INSET_RIGHT', 'V_BORDER_INSET_BOTTOM',
  'V_HOLE_OFF_X', 'V_HOLE_OFF_Y', 'V_COV_POW',
  // V_PARAM_ROW/V_GRADIENT_ROW are one scalar slot (row 9's 4th f32).
  'V_PARAM_ROW', 'V_GRADIENT_ROW',
];
const TEX_SCALARS = ['T_MAT_CX', 'T_MAT_CY', 'T_OPACITY', 'T_TEX_MODE_PARAM', 'T_PARAM', 'T_FILTER_PARAM_ROW', 'T_AUX_U', 'T_AUX_V'];

// Intentional sharing, verified against vec-layout.mjs comments and the
// writers (style-to-slots / CSS descriptors):
//  - component-wise aliases note (vec-layout "Component-wise aliases ..."):
//    V_BORDER_WIDTHS==V_INSETS row, V_BORDER_COLOR==V_COLOR row,
//    V_PROGRESS/V_SCALE_X==V_MAT_LINEAR[0] consumer reinterpretations of
//    the row base, V_VALUE==V_AUX0 row base;
//  - V_RADII==V_R01 (row-base alias), V_PRIM/V_PRIM_MODE==V_PRIM_PARAM
//    (same scalar slot under three names), V_GRADIENT_ROW==V_PARAM_ROW
//    (same scalar slot; background-image descriptor writes there);
//  - a row base doubling as its first component: V_MAT_T==V_MAT_CX,
//    V_HOLE_COV_PARAM==V_HOLE_OFF_X, T_MAT_T_OP==T_MAT_CX,
//    T_PARAM==T_TEX_LAYER==T_GLYPH (row 6 first slot);
//  - cross-view names that never enter the f32 record: V_ZINDEX/M_ZINDEX
//    (MetaU32 view) and V_VISIBLE/VISIBLE_FLAG_BYTE_OFFSET (u16 view).
// Each entry lists names whose spans intentionally coincide or nest.
// The overlap sweep must find overlaps ONLY inside one of these groups
// (or where a scalar sits inside its row base's span).
const ALIAS_GROUPS = [
  ['V_INSETS', 'V_BORDER_WIDTHS'],
  ['V_COLOR', 'V_BORDER_COLOR'],
  ['V_MAT_LINEAR', 'V_PROGRESS', 'V_SCALE_X'],
  ['V_AUX0', 'V_VALUE'],
  ['V_R01', 'V_RADII'],
  ['V_PRIM_PARAM', 'V_PRIM', 'V_PRIM_MODE'],
  ['V_PARAM_ROW', 'V_GRADIENT_ROW'],
  ['V_MAT_T', 'V_MAT_CX'],
  ['V_HOLE_COV_PARAM', 'V_HOLE_OFF_X'],
  ['T_MAT_T_OP', 'T_MAT_CX'],
  ['T_PARAM', 'T_TEX_LAYER', 'T_GLYPH'],
  ['T_UV_RECT', 'T_UV'],
  ['M_ZINDEX', 'V_ZINDEX'],
  ['VISIBLE_FLAG_BYTE_OFFSET', 'V_VISIBLE'],
];
const groupOf = new Map();
for (const g of ALIAS_GROUPS) for (const name of g) groupOf.set(name, g);

function spanFor(name, offset) {
  if (VEC2_PAIRS.includes(name)) return [offset, offset + 8];
  if (VEC_SCALARS.includes(name) || TEX_SCALARS.includes(name)) return [offset, offset + 4];
  // Row-base names (and aliases of them) span the full vec4 row unless the
  // name is a known scalar component; TS_* are TextSlot-view offsets.
  if (name.startsWith('TS_')) return name === 'TS_COLOR_RGBA' ? [offset, offset + 16] : [offset, offset + 4];
  if (name === 'M_ZINDEX' || name === 'V_ZINDEX') return [offset, offset + 4]; // MetaU32 view
  if (name === 'V_VISIBLE' || name === 'VISIBLE_FLAG_BYTE_OFFSET') return [offset, offset + 2]; // u16 view
  return [offset, offset + 16];
}

const overlaps = (a, b) => a[0] < b[1] && b[0] < a[1];

// Family split: offsets live in disjoint views and must never be compared
// across views (a VecInstance byte 16 and a TexInstance byte 16 are
// different records; MetaU32/visible/TextSlot are separate allocations).
function family(name) {
  if (name.startsWith('T_')) return 'tex';
  if (name.startsWith('TS_')) return 'textslot';
  if (name === 'M_ZINDEX' || name === 'V_ZINDEX') return 'meta';
  if (name === 'V_VISIBLE' || name === 'VISIBLE_FLAG_BYTE_OFFSET') return 'visible';
  return 'vec';
}

test('every vec-offsets value is a non-negative 4-aligned integer inside its stride', () => {
  const strides = { vec: L.VEC_STRIDE_BYTES, tex: L.TEX_STRIDE_BYTES, textslot: 32, meta: 4, visible: 2 };
  const keys = Object.keys(Off);
  assert.ok(keys.length >= 60, `surface actually enumerated (${keys.length} exports)`);
  for (const name of keys) {
    const value = Off[name];
    assert.equal(typeof value, 'number', `${name} must be a plain number`);
    assert.ok(Number.isInteger(value) && value >= 0, `${name} = ${value} must be integer >= 0`);
    assert.equal(value % 4, 0, `${name} = ${value} must be 4-byte aligned`);
    const [lo, hi] = spanFor(name, value);
    assert.ok(hi <= strides[family(name)], `${name} span [${lo},${hi}) inside ${family(name)} stride ${strides[family(name)]}`);
  }
});

test('distinct (non-alias) field spans never overlap; overlaps are exactly the documented alias groups', () => {
  const entries = Object.keys(Off).map((name) => ({ name, span: spanFor(name, Off[name]), fam: family(name) }));
  const groupKey = (name) => {
    const g = groupOf.get(name);
    return g ? g.join('|') : name;
  };
  let pairsChecked = 0;
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      const a = entries[i];
      const b = entries[j];
      if (a.fam !== b.fam) continue; // disjoint views
      pairsChecked += 1;
      if (!overlaps(a.span, b.span)) continue;
      // A scalar/component inside its own row base is nesting, not aliasing:
      // the row name is the unique field whose span starts at the same
      // 16-byte base and covers the scalar (V_MAT_T/V_HOLE_COV_PARAM are in
      // ALIAS_GROUPS already; this covers row names like V_R01 vs V_R1).
      const nestedInRow = (a.span[1] - a.span[0] === 16 && b.span[0] >= a.span[0] && b.span[1] <= a.span[1])
        || (b.span[1] - b.span[0] === 16 && a.span[0] >= b.span[0] && a.span[1] <= b.span[1]);
      assert.ok(
        nestedInRow || groupKey(a.name) === groupKey(b.name),
        `undocumented overlap: ${a.name} ${JSON.stringify(a.span)} vs ${b.name} ${JSON.stringify(b.span)}`,
      );
    }
  }
  assert.ok(pairsChecked > 1000, `sweep covered the table (${pairsChecked} pairs)`);
  // Reverse direction: every documented alias group really does coincide —
  // a group whose members drifted apart would be a stale claim hiding a bug.
  for (const g of ALIAS_GROUPS) {
    const spans = g.map((n) => spanFor(n, Off[n]));
    // Scalar-alias groups coincide at one slot; row-base groups coincide at
    // the row base. Either way every member must share the group's start.
    for (const s of spans) assert.equal(s[0], spans[0][0], `alias group ${g.join('/')} shares its base offset`);
  }
});

test('scalar and vec2 component spans exactly tile their vec4 rows', () => {
  // Row 2 scalars + row 9 scalars + tex rows 5/6 scalars + inset row.
  const row = (...names) => names.map((n) => spanFor(n, Off[n])).sort((x, y) => x[0] - y[0]);
  const tiles = (spans, base) => {
    assert.equal(spans[0][0], base, 'first component starts at row base');
    for (let i = 1; i < spans.length; i += 1) assert.equal(spans[i][0], spans[i - 1][1], 'components abut, no gap/overlap');
    assert.equal(spans.at(-1)[1], base + 16, 'components end at row end');
  };
  tiles(row('V_MAT_CX', 'V_MAT_CY', 'V_OPACITY', 'V_PRIM_PARAM'), Off.V_MAT_T);
  tiles(row('V_BORDER_INSET_LEFT', 'V_BORDER_INSET_TOP', 'V_BORDER_INSET_RIGHT', 'V_BORDER_INSET_BOTTOM'), Off.V_INSETS);
  tiles(row('V_HOLE_OFF_X', 'V_HOLE_OFF_Y', 'V_COV_POW', 'V_PARAM_ROW'), Off.V_HOLE_COV_PARAM);
  tiles(row('T_MAT_CX', 'T_MAT_CY', 'T_OPACITY', 'T_TEX_MODE_PARAM'), Off.T_MAT_T_OP);
  tiles(row('T_PARAM', 'T_FILTER_PARAM_ROW', 'T_AUX_U', 'T_AUX_V'), Off.T_PARAM);
  // vec2 corner pairs tile the two radius rows (outer + hole).
  tiles(row('V_R0', 'V_R1'), Off.V_R01);
  tiles(row('V_R2', 'V_R3'), Off.V_R23);
  tiles(row('V_HR0', 'V_HR1'), Off.V_HR01);
  tiles(row('V_HR2', 'V_HR3'), Off.V_HR23);
  // Colour rows are single vec4s that no other named vec scalar may enter.
  const colourRowSpan = spanFor('V_COLOR', Off.V_COLOR);
  for (const name of [...VEC_SCALARS, ...VEC2_PAIRS]) {
    const s = spanFor(name, Off[name]);
    assert.ok(!overlaps(s, colourRowSpan), `${name} must not alias into V_COLOR row`);
  }
});

test('VEC_FIELDS/TEX_FIELDS tile [0, stride) and stride covers every field end', () => {
  for (const [label, fields, stride] of [['VecInstance', L.VEC_FIELDS, L.VEC_STRIDE_BYTES], ['TexInstance', L.TEX_FIELDS, L.TEX_STRIDE_BYTES]]) {
    const sorted = [...fields].sort((a, b) => a.offset - b.offset);
    assert.equal(sorted[0].offset, 0, `${label} starts at 0`);
    for (let i = 1; i < sorted.length; i += 1) {
      assert.equal(sorted[i].offset, sorted[i - 1].offset + sorted[i - 1].byteLength, `${label} ${sorted[i].name} abuts previous row`);
    }
    const maxEnd = Math.max(...sorted.map((f) => f.offset + f.byteLength));
    assert.equal(maxEnd, stride, `${label} stride equals max field end (${maxEnd})`);
    // Total vector length: every exported offset of this family plus its
    // span must fit inside the stride (no field written past the record).
    const fam = label === 'VecInstance' ? 'vec' : 'tex';
    for (const name of Object.keys(Off)) {
      if (family(name) !== fam) continue;
      if (name === 'V_ZINDEX' || name === 'V_VISIBLE') continue; // other views, offset 0 screens
      const [, hi] = spanFor(name, Off[name]);
      assert.ok(hi <= stride, `${name} end ${hi} <= ${label} stride ${stride}`);
    }
  }
  // Stride arithmetic itself: vec4 count x 16 == bytes, floats x 4 == bytes.
  assert.equal(L.MAX_VEC4_ATTRIBUTES * 16, L.VEC_STRIDE_BYTES);
  assert.equal(L.MAX_TEX4_ATTRIBUTES * 16, L.TEX_STRIDE_BYTES);
  assert.equal(L.V_FLOATS * 4, L.VEC_STRIDE_BYTES);
  assert.equal(L.T_FLOATS * 4, L.TEX_STRIDE_BYTES);
  assert.equal(L.VEC_FIELDS.length, L.MAX_VEC4_ATTRIBUTES);
  assert.equal(L.TEX_FIELDS.length, L.MAX_TEX4_ATTRIBUTES);
});

test('writer lands each property at its documented offset (radius never hits colour, colour never hits radius)', () => {
  // Regression shape from the mission: setting border-radius overwriting
  // the colour channel (black/wrong-coloured boxes). Drive the real
  // field-mapper writer and read the packed record back at the offsets
  // vec-offsets.mjs advertises.
  const style = {
    'background-color': 'rgb(200, 30, 90)',
    'border-radius': '6px 8px',
    opacity: '0.25',
    transform: 'translate(11px, 13px)',
    'border-width': '2px',
  };
  const compiled = compileStyleDelta(style, {});
  assert.deepEqual(compiled.errors, []);
  const f = new Float32Array(L.V_FLOATS);
  applyCompiledStyleOps({ f32: f }, compiled, []);

  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} ~= ${b}`);
  // Colour lives in the V_COLOR row and nowhere else.
  near(at(f, Off.V_COLOR), 200 / 255);
  near(at(f, Off.V_COLOR + 4), 30 / 255);
  near(at(f, Off.V_COLOR + 8), 90 / 255);
  near(at(f, Off.V_COLOR + 12), 1);
  // Radius pairs live in V_R01/V_R23 rows (rx,ry per corner) ...
  assert.deepEqual([at(f, Off.V_R0), at(f, Off.V_R0 + 4), at(f, Off.V_R1), at(f, Off.V_R1 + 4)], [6, 6, 8, 8]);
  assert.deepEqual([at(f, Off.V_R2), at(f, Off.V_R2 + 4), at(f, Off.V_R3), at(f, Off.V_R3 + 4)], [6, 6, 8, 8]);
  // ... and did not smear into colour or insets.
  assert.deepEqual([at(f, Off.V_BORDER_INSET_LEFT), at(f, Off.V_BORDER_INSET_TOP), at(f, Off.V_BORDER_INSET_RIGHT), at(f, Off.V_BORDER_INSET_BOTTOM)], [2, 2, 2, 2]);
  // Opacity scalar inside row 2, transform translation in the same row,
  // neither clobbering the identity linear part.
  near(at(f, Off.V_OPACITY), 0.25);
  near(at(f, Off.V_MAT_CX), 11);
  near(at(f, Off.V_MAT_CY), 13);
  assert.deepEqual([at(f, Off.V_MAT_LINEAR), at(f, Off.V_MAT_LINEAR + 4), at(f, Off.V_MAT_LINEAR + 8), at(f, Off.V_MAT_LINEAR + 12)], [1, 0, 0, 1]);
  // Every f32 op the writer emitted is 4-aligned and inside the stride.
  for (const op of compiled.ops) {
    if (op[0] !== 1) continue;
    assert.equal(op[1] % 4, 0, `op offset ${op[1]} aligned`);
    assert.ok(op[1] >= 0 && op[1] + 4 <= L.VEC_STRIDE_BYTES, `op offset ${op[1]} inside VecInstance`);
  }
});

test('CSS descriptors agree with the offset names they claim to write', () => {
  // For each direct-write descriptor, offsets[0] must equal byteOffset and
  // every offset must sit inside the row of the field the descriptor names
  // (scalar fields resolve against the row containing them).
  const rows = [...L.VEC_FIELDS, ...L.TEX_FIELDS];
  const rowContaining = (byte) => rows.find((r) => byte >= r.offset && byte < r.offset + r.byteLength);
  const multiRow = new Set(['transform', 'translate', 'rotate', 'scale', 'border-radius']);
  let checked = 0;
  for (const [prop, d] of Object.entries(L.CSS_TO_FIELD)) {
    if (!d.directFieldWrite) continue;
    assert.equal(d.offsets[0], d.byteOffset, `${prop}: offsets[0] === byteOffset`);
    const named = rows.find((r) => r.name === d.field);
    for (const off of d.offsets) {
      checked += 1;
      if (multiRow.has(prop)) {
        assert.ok(off >= 0 && off + 4 <= L.VEC_STRIDE_BYTES, `${prop} offset ${off} inside VecInstance (multi-row)`);
        continue;
      }
      if (named && d.view === 'f32') {
        assert.ok(off >= named.offset && off + 4 <= named.offset + named.byteLength, `${prop} offset ${off} inside named row ${d.field}`);
      } else {
        // Scalar descriptor (V_PARAM_ROW, T_FILTER_PARAM_ROW, ...): must at
        // least land inside whichever row contains it, in its own family.
        const host = rowContaining(off);
        assert.ok(host, `${prop} offset ${off} lands in a declared row`);
      }
    }
  }
  assert.ok(checked > 50, `descriptor sweep covered ${checked} offsets`);
  // The two sides of the classic aliasing bug, pinned by name:
  const radius = L.CSS_TO_FIELD['border-radius'];
  assert.equal(radius.field, 'V_R01');
  for (const off of radius.offsets) {
    assert.ok(!(off >= Off.V_COLOR && off < Off.V_COLOR + 16), `border-radius offset ${off} must not be in V_COLOR row`);
  }
  const bg = L.CSS_TO_FIELD['background-color'];
  assert.equal(bg.field, 'V_COLOR');
  assert.deepEqual(bg.offsets, [Off.V_COLOR, Off.V_COLOR + 4, Off.V_COLOR + 8, Off.V_COLOR + 12]);
});
