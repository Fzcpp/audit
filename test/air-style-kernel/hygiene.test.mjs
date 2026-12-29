/**
 * M15 hygiene: committed wasm artifact structure (0 imports, air_style_*
 * exports) and cross-language contract constant parity between
 * `src/air-contracts/style-record-v2.mjs` / `style-side-tables-core.mjs` and
 * `crates/audit-style-kernel/src/contract.rs`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  STYLE_V2_ENUM,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
  STYLE_RECORD_V2_SCHEMA_REV,
  STYLE_RECORD_V2_STRIDE_WORDS,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_REF_WORD,
  SIDE_TABLE_KIND,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-style/style-record-v2-emit.mjs';
import { loadWasmBytes, WASM_PATH } from './wasm.mjs';

const CONTRACT_RS = readFileSync(
  new URL('../../crates/audit-style-kernel/src/contract.rs', import.meta.url),
  'utf8',
).replace(/\r\n?/g, '\n');

function rustConst(name) {
  const m = new RegExp(`pub const ${name}: [a-z0-9]+ = (\\d+);`).exec(CONTRACT_RS);
  assert.ok(m, `contract.rs must declare ${name}`);
  return Number(m[1]);
}

function rustUsizeConst(name) {
  const m = new RegExp(`pub const ${name}: usize = (\\d+);`).exec(CONTRACT_RS);
  assert.ok(m, `contract.rs must declare ${name}`);
  return Number(m[1]);
}

test('M15 wasm artifact: exists, valid module, 0 imports, air_style_* exports only from the expected surface', () => {
  const bytes = loadWasmBytes();
  assert.ok(bytes.length > 0, `${WASM_PATH} must exist and be non-empty`);
  // wasm magic + version 1
  assert.deepEqual(Array.from(bytes.slice(0, 8)), [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const mod = new WebAssembly.Module(bytes);
  const imports = WebAssembly.Module.imports(mod);
  assert.deepEqual(imports, [], 'wasm32 build must have 0 imports (no host globals)');
  const exportNames = WebAssembly.Module.exports(mod).map((e) => e.name);
  for (const required of [
    'memory',
    'air_style_abi_version',
    'air_style_session_new',
    'air_style_session_free',
    'air_style_input_ensure',
    'air_style_input_ptr',
    'air_style_register_rules',
    'air_style_set_tree',
    'air_style_resolve',
    'air_style_node_count',
    'air_style_styles_ptr',
    'air_style_errors_ptr',
    'air_style_recomputed_count',
    'air_style_side_bytes_ptr',
    'air_style_side_bytes_len',
    'air_style_side_row_count',
  ]) {
    assert.ok(exportNames.includes(required), `wasm exports must include ${required}`);
  }
  for (const name of exportNames) {
    assert.ok(
      name === 'memory' || name === '__data_end' || name === '__heap_base' || name.startsWith('air_style_'),
      `unexpected wasm export ${name}`,
    );
  }
  assert.ok(bytes.length < 2 * 1024 * 1024, `PoC wasm size budget (actual ${bytes.length} B)`);
});

test('M15 contract cross-check: STYLE_V2_WORD / units / enums / side refs / paint words match contract.rs', () => {
  assert.equal(STYLE_RECORD_V2_SCHEMA_REV, rustUsizeConst('W_SCHEMA_REV'));
  for (const [key, value] of Object.entries(STYLE_V2_WORD)) {
    assert.equal(rustUsizeConst(`W_${key}`), value, `STYLE_V2_WORD.${key} must equal contract.rs W_${key}`);
  }
  // Unit tags
  assert.equal(rustConst('U2_NONE'), STYLE_V2_UNIT.autoNone);
  assert.equal(rustConst('U2_PX'), STYLE_V2_UNIT.px);
  assert.equal(rustConst('U2_PERCENT'), STYLE_V2_UNIT.percent);
  assert.equal(rustConst('U2_EM'), STYLE_V2_UNIT.em);
  assert.equal(rustConst('U2_REM'), STYLE_V2_UNIT.rem);
  assert.equal(rustConst('U2_VW'), STYLE_V2_UNIT.vw);
  assert.equal(rustConst('U2_VH'), STYLE_V2_UNIT.vh);
  assert.equal(rustConst('U2_AUTO'), STYLE_V2_UNIT.autoKeyword);
  // Side-table ref words 108..119
  const refRust = {
    gradients: rustUsizeConst('W_GRADIENT_REF'),
    shadows: rustUsizeConst('W_SHADOW_REF'),
    transforms: rustUsizeConst('W_TRANSFORM_REF'),
    clipShapes: rustUsizeConst('W_CLIP_SHAPE_REF'),
    filters: rustUsizeConst('W_FILTER_REF'),
    backdropFilters: rustUsizeConst('W_BACKDROP_FILTER_REF'),
    backgroundLayers: rustUsizeConst('W_BG_LAYERS_REF'),
    gridTracks: rustUsizeConst('W_GRID_TRACKS_REF'),
    animations: rustUsizeConst('W_ANIMATION_REF'),
    textExtras: rustUsizeConst('W_TEXT_EXTRAS_REF'),
    tableStyles: rustUsizeConst('W_TABLE_STYLE_REF'),
    images: rustUsizeConst('W_IMAGE_REF'),
  };
  assert.deepEqual(Object.keys(refRust), [...SIDE_TABLE_KIND]);
  for (const kind of SIDE_TABLE_KIND) {
    assert.equal(refRust[kind], SIDE_TABLE_REF_WORD[kind], `ref word for ${kind}`);
  }
  // Paint/font words 86..107
  const paintMap = {
    BORDER_STYLE: 'W_BORDER_STYLE',
    VISIBILITY: 'W_VISIBILITY',
    POINTER_EVENTS: 'W_POINTER_EVENTS',
    BACKGROUND_COLOR_R: 'W_BG_COLOR_R',
    BACKGROUND_COLOR_G: 'W_BG_COLOR_G',
    BACKGROUND_COLOR_B: 'W_BG_COLOR_B',
    BACKGROUND_COLOR_A: 'W_BG_COLOR_A',
    COLOR_R: 'W_COLOR_R',
    COLOR_G: 'W_COLOR_G',
    COLOR_B: 'W_COLOR_B',
    COLOR_A: 'W_COLOR_A',
    BORDER_COLOR_R: 'W_BORDER_COLOR_R',
    BORDER_COLOR_G: 'W_BORDER_COLOR_G',
    BORDER_COLOR_B: 'W_BORDER_COLOR_B',
    BORDER_COLOR_A: 'W_BORDER_COLOR_A',
    BORDER_RADIUS_TOP_LEFT: 'W_RADIUS_TL',
    BORDER_RADIUS_TOP_RIGHT: 'W_RADIUS_TR',
    BORDER_RADIUS_BOTTOM_RIGHT: 'W_RADIUS_BR',
    BORDER_RADIUS_BOTTOM_LEFT: 'W_RADIUS_BL',
    LETTER_SPACING: 'W_LETTER_SPACING',
    FONT_WEIGHT: 'W_FONT_WEIGHT',
    TEXT_TRANSFORM: 'W_TEXT_TRANSFORM',
  };
  for (const [key, word] of Object.entries(STYLE_V2_PAINT_WORD)) {
    assert.equal(rustUsizeConst(paintMap[key]), word, `paint word ${key}`);
  }
  // Enum tables used by contract.rs lookup tables (spot cross-check via schema)
  assert.equal(STYLE_V2_ENUM.display.block, 2);
  assert.equal(STYLE_V2_ENUM.alignment.auto, 9);
  assert.equal(STYLE_V2_ENUM.alignment.normal, 8);
  assert.equal(STYLE_RECORD_V2_STRIDE_WORDS, 128);
  assert.ok(CONTRACT_RS.includes('pub const W_OPACITY_VALUE: usize = 84;'));
});
