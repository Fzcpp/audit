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
  STYLE_V2_KIND,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
  STYLE_RECORD_V2_SCHEMA_REV,
  STYLE_RECORD_V2_STRIDE_WORDS,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_V2_ANIMATION_DIRECTION,
  SIDE_V2_ANIMATION_ENTRY_KIND,
  SIDE_V2_AXIS_KIND,
  SIDE_V2_EASING_KEYWORD,
  SIDE_V2_EASING_KIND,
  SIDE_V2_FILL_MODE,
  SIDE_V2_GRADIENT_KIND,
  SIDE_V2_GRADIENT_SHAPE,
  SIDE_V2_GRADIENT_SIZE,
  SIDE_V2_GRID_AUTO_FLOW,
  SIDE_V2_GRID_AXIS,
  SIDE_V2_GRID_FLAG,
  SIDE_V2_GRID_LINE_KIND,
  SIDE_V2_GRID_REPEAT_KIND,
  SIDE_V2_GRID_TRACK_KIND,
  SIDE_V2_ITERATION_KIND,
  SIDE_V2_PLAY_STATE,
  SIDE_V2_STEPS_POSITION,
  SIDE_TABLE_REF_WORD,
  SIDE_TABLE_KIND,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-style/style-record-v2-emit.mjs';
import { TREE_FLAG_MEDIA_CONTEXT, TREE_FLAG_SAFE_AREA_INSETS } from './tree-encode.mjs';
import { loadWasmBytes, WASM_PATH } from './wasm.mjs';
import {
  STYLE_KERNEL_SST1_STRING_POOL_COUNT,
  STYLE_KERNEL_SST1_VERSION,
  STYLE_KERNEL_UST1_MAGIC,
  STYLE_KERNEL_UST1_VERSION,
} from '../../src/air-kernel-bridge/style-kernel-bridge.mjs';

const CONTRACT_RS = readFileSync(
  new URL('../../crates/audit-style-kernel/src/contract.rs', import.meta.url),
  'utf8',
).replace(/\r\n?/g, '\n');

const SIDE_TABLES_RS = readFileSync(
  new URL('../../crates/audit-style-kernel/src/side_tables.rs', import.meta.url),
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
  // ABI function count stays unchanged: 15 air_style_* functions, 18 total
  // module exports (memory + __data_end + __heap_base).
  assert.equal(exportNames.filter((name) => name.startsWith('air_style_')).length, 15);
  assert.equal(exportNames.length, 18);
  // M116 SST1 format constants stay in sync between Rust and the JS bridge.
  const rustSst1Version = /pub const SST1_VERSION: u32 = (\d+);/.exec(SIDE_TABLES_RS);
  assert.ok(rustSst1Version, 'side_tables.rs must declare SST1_VERSION');
  assert.equal(Number(rustSst1Version[1]), STYLE_KERNEL_SST1_VERSION);
  assert.equal(STYLE_KERNEL_SST1_VERSION, 2);
  const rustPoolCount = /pub const SST1_STRING_POOL_COUNT: u32 = (\d+);/.exec(SIDE_TABLES_RS);
  assert.ok(rustPoolCount, 'side_tables.rs must declare SST1_STRING_POOL_COUNT');
  assert.equal(Number(rustPoolCount[1]), STYLE_KERNEL_SST1_STRING_POOL_COUNT);
  assert.equal(STYLE_KERNEL_SST1_STRING_POOL_COUNT, 4);
  // M182: the live side-table payload is a non-canonical UST1 v1 stream; the
  // bridge UST1 constants stay pinned against crates/audit-ust1.
  const UST1_CONSTANTS_RS = readFileSync(
    new URL('../../crates/audit-ust1/src/constants.rs', import.meta.url),
    'utf8',
  ).replace(/\r\n?/g, '\n');
  const rustUst1Version = /pub const UST1_VERSION: u32 = (\d+);/.exec(UST1_CONSTANTS_RS);
  assert.ok(rustUst1Version, 'audit-ust1 constants.rs must declare UST1_VERSION');
  assert.equal(Number(rustUst1Version[1]), STYLE_KERNEL_UST1_VERSION);
  assert.equal(STYLE_KERNEL_UST1_VERSION, 1);
  assert.equal(STYLE_KERNEL_UST1_MAGIC, 'UST1');
  assert.ok(UST1_CONSTANTS_RS.includes('pub const UST1_MAGIC_BYTES: [u8; 4] = *b"UST1";'));
  const STYLE_CARGO_TOML = readFileSync(
    new URL('../../crates/audit-style-kernel/Cargo.toml', import.meta.url),
    'utf8',
  ).replace(/\r\n?/g, '\n');
  assert.ok(
    STYLE_CARGO_TOML.includes('audit-ust1 = { path = "../audit-ust1", default-features = false }'),
    'audit-style-kernel must depend on audit-ust1 via path dependency with the wasm ABI disabled',
  );
  const UST1_CARGO_TOML = readFileSync(
    new URL('../../crates/audit-ust1/Cargo.toml', import.meta.url),
    'utf8',
  ).replace(/\r\n?/g, '\n');
  assert.ok(UST1_CARGO_TOML.includes('[features]'), 'audit-ust1 must declare features');
  assert.ok(UST1_CARGO_TOML.includes('default = ["wasm-abi"]'), 'audit-ust1 default feature keeps the wasm ABI');
  assert.ok(UST1_CARGO_TOML.includes('wasm-abi = []'), 'audit-ust1 wasm-abi feature');
  const UST1_LIB_RS = readFileSync(
    new URL('../../crates/audit-ust1/src/lib.rs', import.meta.url),
    'utf8',
  ).replace(/\r\n?/g, '\n');
  assert.ok(
    UST1_LIB_RS.includes('#[cfg(feature = "wasm-abi")]\n#[allow(unsafe_code)]\npub mod wasm_abi;'),
    'audit-ust1 wasm_abi module must be gated by the wasm-abi feature',
  );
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

test('M15 slice2 contract cross-check: gradient / axis / animation enums match contract.rs', () => {
  const eq = (rustName, value, label) => {
    assert.equal(rustConst(rustName), value, `${label}: contract.rs ${rustName} must equal ${value}`);
  };
  // Gradient kinds / shape / size
  eq('GRADIENT_KIND_LINEAR', SIDE_V2_GRADIENT_KIND.linear, 'gradient kind linear');
  eq('GRADIENT_KIND_RADIAL', SIDE_V2_GRADIENT_KIND.radial, 'gradient kind radial');
  eq('GRADIENT_KIND_CONIC', SIDE_V2_GRADIENT_KIND.conic, 'gradient kind conic');
  eq('GRADIENT_KIND_REPEATING_LINEAR', SIDE_V2_GRADIENT_KIND.repeatingLinear, 'gradient kind repeatingLinear');
  eq('GRADIENT_KIND_REPEATING_RADIAL', SIDE_V2_GRADIENT_KIND.repeatingRadial, 'gradient kind repeatingRadial');
  eq('GRADIENT_KIND_REPEATING_CONIC', SIDE_V2_GRADIENT_KIND.repeatingConic, 'gradient kind repeatingConic');
  eq('GRADIENT_SHAPE_UNSET', SIDE_V2_GRADIENT_SHAPE.unset, 'gradient shape unset');
  eq('GRADIENT_SHAPE_CIRCLE', SIDE_V2_GRADIENT_SHAPE.circle, 'gradient shape circle');
  eq('GRADIENT_SHAPE_ELLIPSE', SIDE_V2_GRADIENT_SHAPE.ellipse, 'gradient shape ellipse');
  eq('GRADIENT_SIZE_UNSET', SIDE_V2_GRADIENT_SIZE.unset, 'gradient size unset');
  eq('GRADIENT_SIZE_CLOSEST_SIDE', SIDE_V2_GRADIENT_SIZE.closestSide, 'gradient size closestSide');
  eq('GRADIENT_SIZE_FARTHEST_SIDE', SIDE_V2_GRADIENT_SIZE.farthestSide, 'gradient size farthestSide');
  eq('GRADIENT_SIZE_CLOSEST_CORNER', SIDE_V2_GRADIENT_SIZE.closestCorner, 'gradient size closestCorner');
  eq('GRADIENT_SIZE_FARTHEST_CORNER', SIDE_V2_GRADIENT_SIZE.farthestCorner, 'gradient size farthestCorner');
  eq('GRADIENT_SIZE_EXPLICIT', SIDE_V2_GRADIENT_SIZE.explicit, 'gradient size explicit');
  // Axis kinds (3 = edgeOffset for 3/4-value positions)
  eq('AXIS_KIND_UNSET', SIDE_V2_AXIS_KIND.unset, 'axis kind unset');
  eq('AXIS_KIND_KEYWORD', SIDE_V2_AXIS_KIND.keyword, 'axis kind keyword');
  eq('AXIS_KIND_LENGTH', SIDE_V2_AXIS_KIND.length, 'axis kind length');
  eq('AXIS_KIND_EDGE_OFFSET', SIDE_V2_AXIS_KIND.edgeOffset, 'axis kind edgeOffset');
  // Animation / transition entries
  eq('ANIM_ENTRY_ANIMATION', SIDE_V2_ANIMATION_ENTRY_KIND.animation, 'animation entry kind');
  eq('ANIM_ENTRY_TRANSITION', SIDE_V2_ANIMATION_ENTRY_KIND.transition, 'transition entry kind');
  eq('EASING_KIND_UNSET', SIDE_V2_EASING_KIND.unset, 'easing kind unset');
  eq('EASING_KIND_KEYWORD', SIDE_V2_EASING_KIND.keyword, 'easing kind keyword');
  eq('EASING_KIND_CUBIC_BEZIER', SIDE_V2_EASING_KIND.cubicBezier, 'easing kind cubicBezier');
  eq('EASING_KIND_STEPS', SIDE_V2_EASING_KIND.steps, 'easing kind steps');
  eq('EASING_KEYWORD_LINEAR', SIDE_V2_EASING_KEYWORD.linear, 'easing keyword linear');
  eq('EASING_KEYWORD_EASE', SIDE_V2_EASING_KEYWORD.ease, 'easing keyword ease');
  eq('EASING_KEYWORD_EASE_IN', SIDE_V2_EASING_KEYWORD.easeIn, 'easing keyword easeIn');
  eq('EASING_KEYWORD_EASE_OUT', SIDE_V2_EASING_KEYWORD.easeOut, 'easing keyword easeOut');
  eq('EASING_KEYWORD_EASE_IN_OUT', SIDE_V2_EASING_KEYWORD.easeInOut, 'easing keyword easeInOut');
  eq('EASING_KEYWORD_STEP_START', SIDE_V2_EASING_KEYWORD.stepStart, 'easing keyword stepStart');
  eq('EASING_KEYWORD_STEP_END', SIDE_V2_EASING_KEYWORD.stepEnd, 'easing keyword stepEnd');
  eq('STEPS_JUMP_START', SIDE_V2_STEPS_POSITION.jumpStart, 'steps position jumpStart');
  eq('STEPS_JUMP_END', SIDE_V2_STEPS_POSITION.jumpEnd, 'steps position jumpEnd');
  eq('STEPS_JUMP_NONE', SIDE_V2_STEPS_POSITION.jumpNone, 'steps position jumpNone');
  eq('STEPS_JUMP_BOTH', SIDE_V2_STEPS_POSITION.jumpBoth, 'steps position jumpBoth');
  eq('STEPS_START', SIDE_V2_STEPS_POSITION.start, 'steps position start');
  eq('STEPS_END', SIDE_V2_STEPS_POSITION.end, 'steps position end');
  eq('ITERATION_KIND_UNSET', SIDE_V2_ITERATION_KIND.unset, 'iteration kind unset');
  eq('ITERATION_KIND_FINITE', SIDE_V2_ITERATION_KIND.finite, 'iteration kind finite');
  eq('ITERATION_KIND_INFINITE', SIDE_V2_ITERATION_KIND.infinite, 'iteration kind infinite');
  eq('ANIM_DIRECTION_UNSET', SIDE_V2_ANIMATION_DIRECTION.unset, 'animation direction unset');
  eq('ANIM_DIRECTION_NORMAL', SIDE_V2_ANIMATION_DIRECTION.normal, 'animation direction normal');
  eq('ANIM_DIRECTION_REVERSE', SIDE_V2_ANIMATION_DIRECTION.reverse, 'animation direction reverse');
  eq('ANIM_DIRECTION_ALTERNATE', SIDE_V2_ANIMATION_DIRECTION.alternate, 'animation direction alternate');
  eq('ANIM_DIRECTION_ALTERNATE_REVERSE', SIDE_V2_ANIMATION_DIRECTION.alternateReverse, 'animation direction alternateReverse');
  eq('FILL_MODE_UNSET', SIDE_V2_FILL_MODE.unset, 'fill mode unset');
  eq('FILL_MODE_NONE', SIDE_V2_FILL_MODE.none, 'fill mode none');
  eq('FILL_MODE_FORWARDS', SIDE_V2_FILL_MODE.forwards, 'fill mode forwards');
  eq('FILL_MODE_BACKWARDS', SIDE_V2_FILL_MODE.backwards, 'fill mode backwards');
  eq('FILL_MODE_BOTH', SIDE_V2_FILL_MODE.both, 'fill mode both');
  eq('PLAY_STATE_UNSET', SIDE_V2_PLAY_STATE.unset, 'play state unset');
  eq('PLAY_STATE_RUNNING', SIDE_V2_PLAY_STATE.running, 'play state running');
  eq('PLAY_STATE_PAUSED', SIDE_V2_PLAY_STATE.paused, 'play state paused');
});

test('M141 rev1 contract cross-check: words 120-127, enum/unit tables, transform mask and AST1 rev1 flag', () => {
  const treeRs = readFileSync(
    new URL('../../crates/audit-style-kernel/src/tree.rs', import.meta.url),
    'utf8',
  ).replace(/\r\n?/g, '\n');
  // Rev1 word layout (M112) and schema rev markers.
  assert.equal(rustConst('STYLE_SCHEMA_REV_0'), 0);
  assert.equal(rustConst('STYLE_SCHEMA_REV_1'), 1);
  assert.equal(rustUsizeConst('W_DISPLAY_OVERRIDE'), 120);
  assert.equal(rustUsizeConst('W_TEXT_OVERFLOW'), 121);
  assert.equal(rustUsizeConst('W_VERTICAL_ALIGN_UNIT'), 122);
  assert.equal(rustUsizeConst('W_VERTICAL_ALIGN_VALUE'), 123);
  assert.equal(rustUsizeConst('W_FONT_CHAIN_ID'), 124);
  assert.equal(rustUsizeConst('W_TRANSFORM_PCT_FLAGS'), 125);
  assert.equal(rustUsizeConst('W_RESERVED_126'), 126);
  assert.equal(rustUsizeConst('W_RESERVED_127'), 127);
  // displayOverride 1..21 matches layout SIDE_DISPLAY_* (M136 contract table).
  const displayCodes = {
    SIDE_DISPLAY_NONE: 1,
    SIDE_DISPLAY_BLOCK: 2,
    SIDE_DISPLAY_INLINE: 3,
    SIDE_DISPLAY_INLINE_BLOCK: 4,
    SIDE_DISPLAY_FLEX: 5,
    SIDE_DISPLAY_INLINE_FLEX: 6,
    SIDE_DISPLAY_GRID: 7,
    SIDE_DISPLAY_INLINE_GRID: 8,
    SIDE_DISPLAY_TABLE: 9,
    SIDE_DISPLAY_INLINE_TABLE: 10,
    SIDE_DISPLAY_LIST_ITEM: 11,
    SIDE_DISPLAY_CONTENTS: 12,
    SIDE_DISPLAY_FLOW_ROOT: 13,
    SIDE_DISPLAY_TABLE_ROW: 14,
    SIDE_DISPLAY_TABLE_ROW_GROUP: 15,
    SIDE_DISPLAY_TABLE_HEADER_GROUP: 16,
    SIDE_DISPLAY_TABLE_FOOTER_GROUP: 17,
    SIDE_DISPLAY_TABLE_CAPTION: 18,
    SIDE_DISPLAY_TABLE_COLUMN: 19,
    SIDE_DISPLAY_TABLE_COLUMN_GROUP: 20,
    SIDE_DISPLAY_TABLE_CELL: 21,
  };
  assert.equal(rustConst('SIDE_DISPLAY_UNSET'), 0);
  for (const [name, value] of Object.entries(displayCodes)) {
    assert.equal(rustConst(name), value, name);
  }
  // textOverflow / vertical-align unit tags / transformPctFlags bits.
  assert.equal(rustConst('TEXT_OVERFLOW_UNSET'), 0);
  assert.equal(rustConst('TEXT_OVERFLOW_CLIP'), 1);
  assert.equal(rustConst('TEXT_OVERFLOW_ELLIPSIS'), 2);
  assert.equal(rustConst('VA_UNIT_NONE'), 0);
  assert.equal(rustConst('VA_UNIT_PX'), 1);
  assert.equal(rustConst('VA_UNIT_PERCENT'), 2);
  assert.equal(rustConst('VA_UNIT_EM'), 3);
  assert.equal(rustConst('VA_UNIT_REM'), 4);
  assert.equal(rustConst('VA_UNIT_VW'), 5);
  assert.equal(rustConst('VA_UNIT_VH'), 6);
  assert.equal(rustConst('TRANSFORM_PCT_TRANSLATE_X'), 1);
  assert.equal(rustConst('TRANSFORM_PCT_TRANSLATE_Y'), 2);
  assert.equal(rustConst('TRANSFORM_PCT_SCALE_X'), 4);
  assert.equal(rustConst('TRANSFORM_PCT_SCALE_Y'), 8);
  assert.equal(rustConst('TRANSFORM_PCT_MASK'), 15);
  // AST1 header flag bit1 opts into rev1 emission; bit0 remains UA defaults.
  assert.ok(treeRs.includes('pub const TREE_FLAG_UA_DEFAULTS: u32 = 1 << 0;'));
  assert.ok(treeRs.includes('pub const TREE_FLAG_SCHEMA_REV1: u32 = 1 << 1;'));
  // ABI version stays 1: rev1 is opt-in through the tree flag, default rev0
  // output and the 18-export surface are unchanged.
  const instance = new WebAssembly.Instance(new WebAssembly.Module(loadWasmBytes()), {});
  assert.equal(instance.exports.air_style_abi_version(), 1);
});

test('M236 grid contract cross-check: gridTracks enums and AST1 safe-area flag match JS contracts', () => {
  const eq = (rustName, value, label) => {
    assert.equal(rustConst(rustName), value, `${label}: contract.rs ${rustName} must equal ${value}`);
  };
  eq('GRID_AXIS_COLUMNS', SIDE_V2_GRID_AXIS.columns, 'grid axis columns');
  eq('GRID_AXIS_ROWS', SIDE_V2_GRID_AXIS.rows, 'grid axis rows');
  eq('GRID_AXIS_BOTH', SIDE_V2_GRID_AXIS.both, 'grid axis both');
  eq('GRID_TRACK_AUTO', SIDE_V2_GRID_TRACK_KIND.auto, 'track kind auto');
  eq('GRID_TRACK_LENGTH', SIDE_V2_GRID_TRACK_KIND.length, 'track kind length');
  eq('GRID_TRACK_FR', SIDE_V2_GRID_TRACK_KIND.fr, 'track kind fr');
  eq('GRID_TRACK_MIN_CONTENT', SIDE_V2_GRID_TRACK_KIND.minContent, 'track kind minContent');
  eq('GRID_TRACK_MAX_CONTENT', SIDE_V2_GRID_TRACK_KIND.maxContent, 'track kind maxContent');
  eq('GRID_TRACK_MINMAX', SIDE_V2_GRID_TRACK_KIND.minmax, 'track kind minmax');
  eq('GRID_TRACK_FIT_CONTENT', SIDE_V2_GRID_TRACK_KIND.fitContent, 'track kind fitContent');
  eq('GRID_TRACK_REPEAT', SIDE_V2_GRID_TRACK_KIND.repeat, 'track kind repeat');
  eq('GRID_TRACK_LINE_NAMES', SIDE_V2_GRID_TRACK_KIND.lineNames, 'track kind lineNames');
  eq('GRID_REPEAT_UNSET', SIDE_V2_GRID_REPEAT_KIND.unset, 'repeat kind unset');
  eq('GRID_REPEAT_INTEGER', SIDE_V2_GRID_REPEAT_KIND.integer, 'repeat kind integer');
  eq('GRID_REPEAT_AUTO_FILL', SIDE_V2_GRID_REPEAT_KIND.autoFill, 'repeat kind autoFill');
  eq('GRID_REPEAT_AUTO_FIT', SIDE_V2_GRID_REPEAT_KIND.autoFit, 'repeat kind autoFit');
  eq('GRID_AUTO_FLOW_ROW', SIDE_V2_GRID_AUTO_FLOW.row, 'autoFlow row');
  eq('GRID_AUTO_FLOW_COLUMN', SIDE_V2_GRID_AUTO_FLOW.column, 'autoFlow column');
  eq('GRID_AUTO_FLOW_DENSE', SIDE_V2_GRID_AUTO_FLOW.dense, 'autoFlow dense');
  eq('GRID_AUTO_FLOW_KNOWN', SIDE_V2_GRID_AUTO_FLOW.known, 'autoFlow known mask');
  eq('GRID_FLAG_EXPLICIT', SIDE_V2_GRID_FLAG.explicit, 'grid flags explicit');
  eq('GRID_FLAGS_KNOWN', SIDE_V2_GRID_FLAG.known, 'grid flags known mask');
  eq('GRID_LINE_AUTO', SIDE_V2_GRID_LINE_KIND.auto, 'grid line auto');
  eq('GRID_LINE_INTEGER', SIDE_V2_GRID_LINE_KIND.integer, 'grid line integer');
  eq('GRID_LINE_SPAN', SIDE_V2_GRID_LINE_KIND.span, 'grid line span');
  eq('GRID_LINE_NAMED', SIDE_V2_GRID_LINE_KIND.named, 'grid line named');
  eq('GRID_LINE_SPAN_NAMED', SIDE_V2_GRID_LINE_KIND.spanNamed, 'grid line spanNamed');
  // AST1 header flag bit2 (safe-area insets) stays in sync with the Rust
  // decoder and the test encoder.
  assert.equal(TREE_FLAG_SAFE_AREA_INSETS, 1 << 2);
  eq('TREE_FLAG_SAFE_AREA_INSETS', TREE_FLAG_SAFE_AREA_INSETS, 'AST1 safe-area flag');
  const treeRs = readFileSync(
    new URL('../../crates/audit-style-kernel/src/tree.rs', import.meta.url),
    'utf8',
  ).replace(/\r\n?/g, '\n');
  assert.ok(treeRs.includes('pub const TREE_FLAG_SAFE_AREA_INSETS: u32 = 1 << 2;'));
  // AST1 header flag bit3 (M248 media-context + global pseudo-state block)
  // stays in sync with the Rust decoder and the test encoder.
  assert.equal(TREE_FLAG_MEDIA_CONTEXT, 1 << 3);
  eq('TREE_FLAG_MEDIA_CONTEXT', TREE_FLAG_MEDIA_CONTEXT, 'AST1 media-context flag');
  assert.ok(treeRs.includes('pub const TREE_FLAG_MEDIA_CONTEXT: u32 = 1 << 3;'));
  assert.ok(treeRs.includes('pub const TREE_FLAG_KNOWN_MASK: u32 ='));
  assert.ok(treeRs.includes('pub const PSEUDO_STATE_BITS_KNOWN: u32 = 0xff;'));
  // M236 keeps the 15 unconditional air_style_* exports / 18 wasm exports
  // (no new export added for grid/env; results ride existing outputs).
  assert.equal(rustUsizeConst('W_GRID_TRACKS_REF'), 115);
});

test('M272 gap-word contract cross-check: order/aspect-ratio kind codes and vertical-align/alignment enum tables', () => {
  const rustTable = (name) => {
    const match = new RegExp(`pub const ${name}: &\\[\\(&str, u32\\)\\] = &\\[([\\s\\S]*?)\\n\\];`).exec(CONTRACT_RS);
    assert.ok(match, `contract.rs must declare ${name}`);
    const out = {};
    for (const entry of match[1].matchAll(/\("([^"]+)",\s*(\d+)\)/g)) {
      out[entry[1]] = Number(entry[2]);
    }
    return out;
  };
  assert.deepEqual(rustTable('V2_ALIGNMENT'), STYLE_V2_ENUM.alignment, 'V2_ALIGNMENT mirrors STYLE_V2_ENUM.alignment');
  assert.deepEqual(rustTable('V2_VERTICAL_ALIGN'), STYLE_V2_ENUM.verticalAlign, 'V2_VERTICAL_ALIGN mirrors STYLE_V2_ENUM.verticalAlign');
  assert.equal(rustConst('ORDER_KIND_UNSET'), STYLE_V2_KIND.order.unset);
  assert.equal(rustConst('ORDER_KIND_INTEGER'), STYLE_V2_KIND.order.integer);
  assert.equal(rustConst('ASPECT_RATIO_KIND_UNSET'), STYLE_V2_KIND.aspectRatio.unset);
  assert.equal(rustConst('ASPECT_RATIO_KIND_RATIO'), STYLE_V2_KIND.aspectRatio.ratio);
  // The gap words ride existing StyleRecord v2 contract slots (no new export,
  // no rev bump): word indices stay frozen at 65/66/70/73/74/85.
  assert.equal(STYLE_V2_WORD.ORDER_KIND, 65);
  assert.equal(STYLE_V2_WORD.ORDER_VALUE, 66);
  assert.equal(STYLE_V2_WORD.ALIGN_CONTENT, 70);
  assert.equal(STYLE_V2_WORD.ASPECT_RATIO_KIND, 73);
  assert.equal(STYLE_V2_WORD.ASPECT_RATIO_VALUE, 74);
  assert.equal(STYLE_V2_WORD.VERTICAL_ALIGN, 85);
});
