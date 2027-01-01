/**
 * KT05 (M58): kernel-only verification of StyleRecord v2 128-word emission
 * from the Rust style kernel on the committed unified core wasm
 * `crates/audit-core/dist/audit_core.wasm` (ABI 5, 322 exports = 321
 * functions + memory, 0 imports, 101 `air_style_*` exports).
 *
 * Every expectation is a literal value derived from CSS / StyleRecord v2
 * contract semantics (f32 bit patterns via Math.fround, enum codes, side-table
 * row numbers, pool strings) — never a comparison of a function against
 * itself. The file exercises the Rust kernel and the public kernel adapters
 * only (`style-core-adapter.mjs`, `kernel-resolver.mjs`, the inline/value core
 * adapters and the canonical `style-side-tables-kernel-codec.mjs` decoder). It deliberately does NOT
 * import the retired legacy JS value/resolver modules or the JS style-record
 * emitter: every import is pinned to an explicit allowlist below.
 *
 * Fixture rules are encoded into APR1 with `encodePrecompiledRules`; selectors
 * are parsed by the JS selector parser (`parseSelectorList`, pure grammar
 * module with only allowlisted imports) — kernel-side selector parsing is
 * separately exercised through `adapter.parseSelectorList`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  STYLE_RECORD_V2_SCHEMA_REV,
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_RECORD_V2_SCHEMA_REV_V3,
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_ENUM,
  STYLE_V2_REV1_DISPLAY_OVERRIDE,
  STYLE_V2_REV1_TEXT_OVERFLOW,
  STYLE_V2_REV1_TRANSFORM_PCT,
  STYLE_V2_REV1_VERTICAL_ALIGN_UNIT,
  STYLE_V2_REV1_WORD,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_WORD,
  STYLE_V2_REV3_FLAG,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
  StyleRecordV2DecodeError,
  decodeStyleRecordV2Strict,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_KIND,
  SIDE_TABLE_REF_WORD,
  SIDE_V2_ANIMATION_DIRECTION,
  SIDE_V2_ANIMATION_ENTRY_KIND,
  SIDE_V2_ANGLE_UNIT,
  SIDE_V2_AXIS_KIND,
  SIDE_V2_BG_ATTACHMENT,
  SIDE_V2_BG_CLIP,
  SIDE_V2_BG_LAYER_KIND,
  SIDE_V2_BG_ORIGIN,
  SIDE_V2_BG_REPEAT,
  SIDE_V2_BG_SIZE_KIND,
  SIDE_V2_BORDER_COLLAPSE,
  SIDE_V2_CAPTION_SIDE,
  SIDE_V2_CLIP_KIND,
  SIDE_V2_CLIP_RADIUS_KEYWORD,
  SIDE_V2_EASING_KEYWORD,
  SIDE_V2_EASING_KIND,
  SIDE_V2_EMPTY_CELLS,
  SIDE_V2_FILL_MODE,
  SIDE_V2_FILL_RULE,
  SIDE_V2_FILTER_KIND,
  SIDE_V2_FONT_STYLE,
  SIDE_V2_FONT_VARIANT_NUMERIC_BITS,
  SIDE_V2_GRADIENT_KIND,
  SIDE_V2_GRADIENT_SHAPE,
  SIDE_V2_GRADIENT_SIZE,
  SIDE_V2_GRID_AXIS,
  SIDE_V2_GRID_FLAG,
  SIDE_V2_GRID_TRACK_KIND,
  SIDE_V2_ITERATION_KIND,
  SIDE_V2_OBJECT_FIT,
  SIDE_V2_OVERFLOW_WRAP,
  SIDE_V2_PLAY_STATE,
  SIDE_V2_POSITION_KEYWORD,
  SIDE_V2_SHADOW_TARGET,
  SIDE_V2_STEPS_POSITION,
  SIDE_V2_TABLE_LAYOUT,
  SIDE_V2_UNIT,
  SIDE_V2_WHITE_SPACE,
  SIDE_V2_WORD_BREAK,
  STYLE_V2_PAINT_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { BORDER_STYLE, POINTER_EVENTS, TEXT_TRANSFORM, VISIBILITY } from '../../src/air-contracts/style-contract.mjs';
import {
  STYLE_CORE_ADAPTER_ERROR,
  STYLE_CORE_CAPABILITY,
  STYLE_CORE_FUNCTION_EXPORTS,
  STYLE_CORE_KNOWN_CAPABILITIES_V5,
  STYLE_CORE_NODE_ERROR,
  STYLE_CORE_REQUIRED_EXPORTS,
  STYLE_CORE_STATUS,
  STYLE_KERNEL_ABI_VERSION,
  StyleCoreAdapterError,
  createStyleCoreAdapter,
  getStyleCoreRowIndex,
} from '../../src/air-style/style-core-adapter.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import {
  STYLE_KERNEL_ROW_ERROR,
  STYLE_KERNEL_RESOLVER_ERROR,
  StyleKernelResolverError,
} from '../../src/air-style/kernel-common.mjs';
import {
  decodeSideTables,
  STYLE_KERNEL_UST1_MAGIC,
  STYLE_KERNEL_UST1_VERSION,
} from '../../src/air-contracts/style-side-tables-kernel-codec.mjs';
import {
  getValueCoreAdapterProvider,
  resolveValueCoreAdapter,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  getInlineCoreAdapterProvider,
  resolveInlineCoreAdapter,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el } from '../air-style/helpers.mjs';
import {
  TREE_FLAG_SCHEMA_REV1,
  TREE_FLAG_SCHEMA_REV2,
  TREE_FLAG_SCHEMA_REV3,
  collectTreeEntries,
  encodeTreeV2,
} from '../../src/air-style/kernel-tree-encode.mjs';

const CORE_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const CORE_BYTES = new Uint8Array(readFileSync(CORE_WASM_PATH));
const CORE_MODULE = new WebAssembly.Module(CORE_BYTES);
const VIEWPORT = Object.freeze({ width: 1000, height: 800 });
const EPS = 1e-4;

// Every kernel session runs on a fresh instance: linear memory (and the 64 MiB
// input arena) is per-instance, and tests must never observe each other's rows.
function freshExports() {
  return new WebAssembly.Instance(CORE_MODULE, {}).exports;
}

function rulesToApr1(rules) {
  return encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const ast = parseSelectorList(rule.selector);
      return {
        selector: ast,
        declarations: Object.entries(rule.declarations).map(([prop, value]) => ({
          prop,
          value: String(value),
          important: false,
        })),
        media: null,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

function encodeFixtureTree(root, schemaRev = 1) {
  return encodeTreeV2(root, {
    viewport: VIEWPORT,
    schemaRev,
    uaDefaults: true,
    safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
  });
}

/** One-shot kernel session on explicit exports: stage bytes, resolve, copy out. */
function runStyleSession(exports, rulesBytes, treeBytes) {
  const session = exports.air_style_session_new();
  assert.notEqual(session >>> 0, 0, 'air_style_session_new must return a live handle');
  try {
    const stage = (bytes) => {
      const ptr = exports.air_style_input_ensure(bytes.length) >>> 0;
      assert.notEqual(ptr, 0, `air_style_input_ensure(${bytes.length}) returned 0`);
      assert.equal(ptr % 4, 0, 'input arena pointer must be 4-byte aligned');
      // Fresh view after input_ensure: the arena may have grown linear memory.
      new Uint8Array(exports.memory.buffer, ptr, bytes.length).set(bytes);
      return ptr;
    };
    const rulesPtr = stage(rulesBytes);
    const rulesStatus = exports.air_style_register_rules(session, rulesPtr, rulesBytes.length) >>> 0;
    const treePtr = stage(treeBytes);
    const treeStatus = exports.air_style_set_tree(session, treePtr, treeBytes.length) >>> 0;
    const status = rulesStatus === 0 && treeStatus === 0
      ? exports.air_style_resolve(session) >>> 0
      : 0xffffffff;
    const nodeCount = exports.air_style_node_count(session) >>> 0;
    const stylesPtr = exports.air_style_styles_ptr(session) >>> 0;
    const errorsPtr = exports.air_style_errors_ptr(session) >>> 0;
    // Refresh every typed view after resolve: memory.buffer may have been
    // replaced by memory.grow during the call.
    const buffer = exports.memory.buffer;
    const records = [];
    const errors = [];
    if (nodeCount > 0 && stylesPtr !== 0) {
      assert.equal(stylesPtr % 4, 0, 'styles pointer must be 4-byte aligned');
      assert.ok(
        stylesPtr + nodeCount * STYLE_RECORD_V2_STRIDE_WORDS * 4 <= buffer.byteLength,
        'style rows must fit in wasm memory',
      );
      const flat = new Uint32Array(buffer, stylesPtr, nodeCount * STYLE_RECORD_V2_STRIDE_WORDS);
      for (let i = 0; i < nodeCount; i += 1) {
        records.push(flat.slice(i * STYLE_RECORD_V2_STRIDE_WORDS, (i + 1) * STYLE_RECORD_V2_STRIDE_WORDS));
      }
    }
    if (nodeCount > 0 && errorsPtr !== 0) {
      const errorView = new Uint32Array(buffer, errorsPtr, nodeCount);
      for (let i = 0; i < nodeCount; i += 1) errors.push(errorView[i] >>> 0);
    }
    const sidePtr = exports.air_style_side_bytes_ptr(session) >>> 0;
    const sideLen = exports.air_style_side_bytes_len(session) >>> 0;
    const sideBytes = sidePtr !== 0 && sideLen > 0
      ? new Uint8Array(buffer, sidePtr, sideLen).slice()
      : new Uint8Array(0);
    const sideRowCounts = [];
    for (let kind = 0; kind < SIDE_TABLE_KIND.length; kind += 1) {
      sideRowCounts.push(exports.air_style_side_row_count(session, kind) >>> 0);
    }
    return {
      status,
      rulesStatus,
      treeStatus,
      nodeCount,
      recomputedCount: exports.air_style_recomputed_count(session) >>> 0,
      records,
      errors,
      sideBytes,
      sideRowCounts,
    };
  } finally {
    exports.air_style_session_free(session);
  }
}

/** Single-node fixture: returns the element's 128-word row, error code, side tables, pools. */
function emitOne(rule, schemaRev = 1) {
  const exports = freshExports();
  const root = doc([el('div', { className: rule.selector.slice(1) })]);
  const run = runStyleSession(exports, rulesToApr1([rule]), encodeFixtureTree(root, schemaRev));
  assert.equal(run.status, 0, `${rule.selector}: resolve status`);
  assert.equal(run.rulesStatus, 0, `${rule.selector}: register_rules status`);
  assert.equal(run.treeStatus, 0, `${rule.selector}: set_tree status`);
  const entries = collectTreeEntries(root, { pseudoElements: [] }).entries;
  const element = entries.find((entry) => entry.isElement);
  assert.ok(element, `${rule.selector}: encoded tree must carry one element node`);
  assert.equal(run.nodeCount, entries.length, `${rule.selector}: node count matches AST1 entries`);
  return {
    words: run.records[element.index],
    error: run.errors[element.index],
    sideBytes: run.sideBytes,
    sideRowCounts: run.sideRowCounts,
    side: decodeSideTables(run.sideBytes),
    run,
  };
}

function f32Bits(value) {
  const scratch = new Float32Array(1);
  new Uint32Array(scratch.buffer)[0] = 0;
  scratch[0] = value;
  return new Uint32Array(scratch.buffer)[0] >>> 0;
}

function f32FromBits(bits) {
  const scratch = new Float32Array(1);
  new Uint32Array(scratch.buffer)[0] = bits >>> 0;
  return scratch[0];
}

function assertClose(actual, expected, label) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= EPS,
    `${label}: expected ${expected} (±${EPS}), got ${actual}`,
  );
}

function assertF32Word(words, word, expected, label) {
  const actual = f32FromBits(words[word]);
  assertClose(actual, expected, `${label} (word ${word})`);
  assert.equal(words[word], f32Bits(expected), `${label} (word ${word} f32 bit pattern)`);
}

// ---------------------------------------------------------------------------
// Artifact / export surface
// ---------------------------------------------------------------------------

test('KT05 committed dist core: 0 imports, 322 exports (321 fns), ABI 5 / caps 0x7ffffffe, style namespace present', () => {
  assert.deepEqual(Array.from(CORE_BYTES.slice(0, 8)), [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00], 'wasm magic + version 1');
  assert.deepEqual(WebAssembly.Module.imports(CORE_MODULE), [], 'unified core wasm must have 0 imports');

  const moduleExports = WebAssembly.Module.exports(CORE_MODULE);
  const names = moduleExports.map((entry) => entry.name);
  assert.equal(names.length, 322, 'dist core exports 322 entries (321 functions + memory)');
  assert.equal(moduleExports.filter((entry) => entry.kind === 'function').length, 321, '321 function exports');
  assert.equal(moduleExports.filter((entry) => entry.kind === 'memory').length, 1, 'one shared linear memory export');
  assert.ok(names.includes('memory'));
  assert.equal(names.includes('__data_end'), false);
  assert.equal(names.includes('__heap_base'), false);

  const styleNames = names.filter((name) => name.startsWith('air_style_'));
  assert.equal(styleNames.length, 101, 'dist links 101 air_style_* exports');
  for (const name of STYLE_CORE_REQUIRED_EXPORTS) {
    assert.ok(names.includes(name), `unified core must export ${name}`);
  }
  for (const name of STYLE_CORE_FUNCTION_EXPORTS) {
    assert.ok(names.includes(name), `unified core must export adapter function ${name}`);
  }
  assert.ok(
    names.some((name) => name.startsWith('air_style_extras_')),
    'committed dist carries the M591 air_style_extras_* exports',
  );

  const exports = freshExports();
  assert.equal(exports.air_core_abi_version(), 5, 'unified core ABI version');
  assert.equal(exports.air_core_capabilities() >>> 0, STYLE_CORE_KNOWN_CAPABILITIES_V5, 'capabilities mask 0x7ffffffe');
  assert.equal(exports.air_style_abi_version(), STYLE_KERNEL_ABI_VERSION, 'style namespace ABI version 1');
  assert.equal(STYLE_KERNEL_ABI_VERSION, 1);
  assert.equal(STYLE_KERNEL_UST1_MAGIC, 'UST1');
  assert.equal(STYLE_KERNEL_UST1_VERSION, 1);
  // WebAssembly export properties are non-writable / non-configurable: fault
  // injection has to go through a wrapper object (see the negative tests).
  const descriptor = Object.getOwnPropertyDescriptor(exports, 'air_style_resolve');
  assert.equal(descriptor.writable, false, 'wasm export air_style_resolve must be non-writable');
  assert.equal(descriptor.configurable, false, 'wasm export air_style_resolve must be non-configurable');
});

// ---------------------------------------------------------------------------
// Word 0..85 layout grammar, paint words 86..107, ref words 108..119, rev1
// ---------------------------------------------------------------------------

const BOX_RULE = {
  selector: '.box',
  declarations: {
    display: 'flex',
    position: 'relative',
    'box-sizing': 'border-box',
    width: '250px',
    height: '50%',
    'min-width': '20px',
    'max-width': '400px',
    'min-height': '10px',
    'max-height': 'none',
    margin: '10px 20px 30px 40px',
    padding: '1rem 2% 3px 4vw',
    'border-width': '1px 2px 3px 4px',
    'border-style': 'solid',
    'border-color': '#abcdef',
    'overflow-x': 'hidden',
    'overflow-y': 'auto',
    'text-align': 'center',
    'letter-spacing': '1.5px',
    opacity: '0.75',
    'z-index': '7',
    'background-color': 'rgba(1, 2, 3, 0.25)',
    color: '#112233',
    'font-size': '18px',
    'line-height': '1.5',
    'font-weight': '600',
    'text-transform': 'uppercase',
    visibility: 'hidden',
    'pointer-events': 'none',
    'border-top-left-radius': '6px',
    'border-top-right-radius': '12px',
    'border-bottom-left-radius': '10px',
  },
};

test('KT05 kernel emits StyleRecord v2 layout words 0..85 from spec semantics (box model, flex, font, gaps)', () => {
  const { words, error, sideRowCounts } = emitOne(BOX_RULE, 1);
  assert.equal(error, STYLE_KERNEL_ROW_ERROR.NONE, 'box fixture resolves with row error 0');
  assert.equal(words.length, STYLE_RECORD_V2_STRIDE_WORDS, '128-word row');
  assert.equal(words[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V1, 'word 0 = schema rev 1 under AST1 TREE_FLAG_SCHEMA_REV1');

  // Enum words (STYLE_V2_ENUM keyword table indices).
  assert.equal(words[STYLE_V2_WORD.DISPLAY], STYLE_V2_ENUM.display.flex, 'display: flex -> 5');
  assert.equal(words[STYLE_V2_WORD.DISPLAY], 5);
  assert.equal(words[STYLE_V2_WORD.POSITION], STYLE_V2_ENUM.position.relative, 'position: relative -> 2');
  assert.equal(words[STYLE_V2_WORD.BOX_SIZING], STYLE_V2_ENUM.boxSizing['border-box'], 'box-sizing: border-box -> 2');
  // overflow-x hidden / overflow-y auto differ, so the shorthand word 4 stays 0.
  assert.equal(words[STYLE_V2_WORD.OVERFLOW], 0, 'mismatched overflow longhands leave shorthand word unset');
  assert.equal(words[STYLE_V2_WORD.OVERFLOW_X], STYLE_V2_ENUM.overflow.hidden, 'overflow-x: hidden -> 2');
  assert.equal(words[STYLE_V2_WORD.OVERFLOW_Y], STYLE_V2_ENUM.overflow.auto, 'overflow-y: auto -> 4');
  assert.equal(words[STYLE_V2_WORD.FLEX_DIRECTION], STYLE_V2_ENUM.flexDirection.row, 'flex-direction initial row -> 1');
  assert.equal(words[STYLE_V2_WORD.FLEX_WRAP], STYLE_V2_ENUM.flexWrap.nowrap, 'flex-wrap initial nowrap -> 1');
  assert.equal(words[STYLE_V2_WORD.JUSTIFY_CONTENT], STYLE_V2_ENUM.alignment['flex-start'], 'justify-content initial flex-start -> 2');
  assert.equal(words[STYLE_V2_WORD.ALIGN_ITEMS], STYLE_V2_ENUM.alignment.stretch, 'align-items initial stretch -> 1');
  assert.equal(words[STYLE_V2_WORD.TEXT_ALIGN], STYLE_V2_ENUM.textAlign.center, 'text-align: center -> 3');
  assert.equal(words[STYLE_V2_WORD.WHITE_SPACE], STYLE_V2_ENUM.whiteSpace.normal, 'white-space initial normal -> 1');
  assert.equal(words[STYLE_V2_WORD.VERTICAL_ALIGN], 0, 'vertical-align unset keyword word');

  // Length slots: unit tag + f32 value bits.
  const expectPx = (unitWord, valueWord, expected, label) => {
    assert.equal(words[unitWord], STYLE_V2_UNIT.px, `${label} unit tag = px (1)`);
    assertF32Word(words, valueWord, expected, label);
  };
  expectPx(STYLE_V2_WORD.WIDTH_UNIT, STYLE_V2_WORD.WIDTH_VALUE, 250, 'width: 250px');
  assert.equal(words[STYLE_V2_WORD.HEIGHT_UNIT], STYLE_V2_UNIT.percent, 'height: 50% keeps percent unit tag 2');
  assertF32Word(words, STYLE_V2_WORD.HEIGHT_VALUE, 50, 'height: 50%');
  expectPx(STYLE_V2_WORD.MIN_WIDTH_UNIT, STYLE_V2_WORD.MIN_WIDTH_VALUE, 20, 'min-width: 20px');
  expectPx(STYLE_V2_WORD.MAX_WIDTH_UNIT, STYLE_V2_WORD.MAX_WIDTH_VALUE, 400, 'max-width: 400px');
  expectPx(STYLE_V2_WORD.MIN_HEIGHT_UNIT, STYLE_V2_WORD.MIN_HEIGHT_VALUE, 10, 'min-height: 10px');
  assert.equal(words[STYLE_V2_WORD.MAX_HEIGHT_UNIT], STYLE_V2_UNIT.autoNone, 'max-height: none -> unit tag 0');
  assert.equal(words[STYLE_V2_WORD.MAX_HEIGHT_VALUE], 0, 'max-height: none -> value word 0');

  // margin: 10px 20px 30px 40px -> top/right/bottom/left.
  expectPx(STYLE_V2_WORD.MARGIN_TOP_UNIT, STYLE_V2_WORD.MARGIN_TOP_VALUE, 10, 'margin-top');
  expectPx(STYLE_V2_WORD.MARGIN_RIGHT_UNIT, STYLE_V2_WORD.MARGIN_RIGHT_VALUE, 20, 'margin-right');
  expectPx(STYLE_V2_WORD.MARGIN_BOTTOM_UNIT, STYLE_V2_WORD.MARGIN_BOTTOM_VALUE, 30, 'margin-bottom');
  expectPx(STYLE_V2_WORD.MARGIN_LEFT_UNIT, STYLE_V2_WORD.MARGIN_LEFT_VALUE, 40, 'margin-left');

  // padding: 1rem 2% 3px 4vw at 1000x800 viewport. The element declares
  // font-size: 18px, so it is the root element and the rem base is 18px:
  // 1rem -> 18px. vw resolves to px (4vw = 40px); percentage padding stays a
  // px-resolved slot value (2% of the 1000px resolve percent base = 20px; the
  // CSS padding longhand keeps no percent unit in the layout slot).
  expectPx(STYLE_V2_WORD.PADDING_TOP_UNIT, STYLE_V2_WORD.PADDING_TOP_VALUE, 18, 'padding-top: 1rem @ 18px root font-size');
  expectPx(STYLE_V2_WORD.PADDING_RIGHT_UNIT, STYLE_V2_WORD.PADDING_RIGHT_VALUE, 20, 'padding-right: 2% of 1000px');
  expectPx(STYLE_V2_WORD.PADDING_BOTTOM_UNIT, STYLE_V2_WORD.PADDING_BOTTOM_VALUE, 3, 'padding-bottom: 3px');
  expectPx(STYLE_V2_WORD.PADDING_LEFT_UNIT, STYLE_V2_WORD.PADDING_LEFT_VALUE, 40, 'padding-left: 4vw @ 1000px');

  // border-width: 1px 2px 3px 4px -> top/right/bottom/left.
  expectPx(STYLE_V2_WORD.BORDER_TOP_WIDTH_UNIT, STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE, 1, 'border-top-width');
  expectPx(STYLE_V2_WORD.BORDER_RIGHT_WIDTH_UNIT, STYLE_V2_WORD.BORDER_RIGHT_WIDTH_VALUE, 2, 'border-right-width');
  expectPx(STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_UNIT, STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_VALUE, 3, 'border-bottom-width');
  expectPx(STYLE_V2_WORD.BORDER_LEFT_WIDTH_UNIT, STYLE_V2_WORD.BORDER_LEFT_WIDTH_VALUE, 4, 'border-left-width');

  // Insets: initial `auto` on all four sides -> unit tag 7.
  for (const [unitWord, valueWord, side] of [
    [STYLE_V2_WORD.TOP_UNIT, STYLE_V2_WORD.TOP_VALUE, 'top'],
    [STYLE_V2_WORD.RIGHT_UNIT, STYLE_V2_WORD.RIGHT_VALUE, 'right'],
    [STYLE_V2_WORD.BOTTOM_UNIT, STYLE_V2_WORD.BOTTOM_VALUE, 'bottom'],
    [STYLE_V2_WORD.LEFT_UNIT, STYLE_V2_WORD.LEFT_VALUE, 'left'],
  ]) {
    assert.equal(words[unitWord], STYLE_V2_UNIT.autoKeyword, `${side} initial auto unit tag 7`);
    assert.equal(words[valueWord], 0, `${side} auto value word 0`);
  }

  // Gap words: unset row/column gap resolve to px 0 in their slots.
  assert.equal(words[STYLE_V2_WORD.ROW_GAP_UNIT], STYLE_V2_UNIT.px, 'row-gap slot unit');
  assert.equal(words[STYLE_V2_WORD.ROW_GAP_VALUE], 0, 'row-gap 0');
  assert.equal(words[STYLE_V2_WORD.COLUMN_GAP_UNIT], STYLE_V2_UNIT.px, 'column-gap slot unit');
  assert.equal(words[STYLE_V2_WORD.COLUMN_GAP_VALUE], 0, 'column-gap 0');
  assert.equal(words[STYLE_V2_WORD.GAP_UNIT], STYLE_V2_UNIT.autoNone, 'gap shorthand word unset');
  assert.equal(words[STYLE_V2_WORD.GAP_VALUE], 0, 'gap shorthand value 0');

  // Flex scalars: flex-grow 0, flex-shrink 1 (CSS initial values, kind 1).
  assert.equal(words[STYLE_V2_WORD.FLEX_GROW_KIND], 1, 'flex-grow kind value');
  assert.equal(words[STYLE_V2_WORD.FLEX_GROW_VALUE], f32Bits(0), 'flex-grow initial 0');
  assert.equal(words[STYLE_V2_WORD.FLEX_SHRINK_KIND], 1, 'flex-shrink kind value');
  assert.equal(words[STYLE_V2_WORD.FLEX_SHRINK_VALUE], f32Bits(1), 'flex-shrink initial 1');
  assert.equal(words[STYLE_V2_WORD.FLEX_BASIS_UNIT], STYLE_V2_UNIT.autoNone, 'flex-basis unset unit tag');
  assert.equal(words[STYLE_V2_WORD.ORDER_KIND], 0, 'order unset kind 0');
  assert.equal(words[STYLE_V2_WORD.ORDER_VALUE], 0, 'order unset value 0');
  assert.equal(words[STYLE_V2_WORD.ASPECT_RATIO_KIND], 0, 'aspect-ratio unset kind 0');
  assert.equal(words[STYLE_V2_WORD.ASPECT_RATIO_VALUE], 0, 'aspect-ratio unset value 0');

  // Font / text scalars: font-size 18px, line-height 1.5 * 18 = 27px,
  // z-index 7 integer, opacity 0.75.
  assert.equal(words[STYLE_V2_WORD.FONT_SIZE_KIND], 1, 'font-size kind value');
  assertF32Word(words, STYLE_V2_WORD.FONT_SIZE_VALUE, 18, 'font-size: 18px');
  assert.equal(words[STYLE_V2_WORD.LINE_HEIGHT_KIND], 2, 'line-height unitless 1.5 resolves to px kind 2');
  assertF32Word(words, STYLE_V2_WORD.LINE_HEIGHT_VALUE, 27, 'line-height: 1.5 * 18px = 27px');
  assert.equal(words[STYLE_V2_WORD.Z_INDEX_KIND], 1, 'z-index integer kind 1');
  assert.equal(words[STYLE_V2_WORD.Z_INDEX_VALUE], 7, 'z-index: 7');
  assert.equal(words[STYLE_V2_WORD.OPACITY_KIND], 1, 'opacity kind value');
  assertF32Word(words, STYLE_V2_WORD.OPACITY_VALUE, 0.75, 'opacity: 0.75');

  // Box fixture allocates no side-table rows at all.
  assert.deepEqual(sideRowCounts, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 'no side rows interned for the layout-only box');
});

test('KT05 kernel emits paint/font words 86..107 with exact f32 colors, radii, spacing and legacy enum codes', () => {
  const { words, error } = emitOne(BOX_RULE, 1);
  assert.equal(error, 0);

  // Paint/font enum words 86..88, 107 carry the frozen legacy enum codes.
  assert.equal(words[STYLE_V2_PAINT_WORD.BORDER_STYLE], BORDER_STYLE.SOLID, 'border-style solid -> 1');
  assert.equal(words[STYLE_V2_PAINT_WORD.BORDER_STYLE], 1);
  assert.equal(words[STYLE_V2_PAINT_WORD.VISIBILITY], VISIBILITY.HIDDEN, 'visibility hidden -> 1');
  assert.equal(words[STYLE_V2_PAINT_WORD.POINTER_EVENTS], POINTER_EVENTS.NONE, 'pointer-events none -> 1');
  assert.equal(words[STYLE_V2_PAINT_WORD.TEXT_TRANSFORM], TEXT_TRANSFORM.UPPERCASE, 'text-transform uppercase -> 1');

  // background-color rgba(1, 2, 3, 0.25) -> 1/255, 2/255, 3/255, 0.25 as f32.
  assertF32Word(words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R, 1 / 255, 'background-color r = 1/255');
  assertF32Word(words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G, 2 / 255, 'background-color g = 2/255');
  assertF32Word(words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B, 3 / 255, 'background-color b = 3/255');
  assertF32Word(words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A, 0.25, 'background-color a = 0.25');

  // color #112233 -> 0x11/255, 0x22/255, 0x33/255, alpha 1.
  assertF32Word(words, STYLE_V2_PAINT_WORD.COLOR_R, 0x11 / 255, 'color r = 0x11/255');
  assertF32Word(words, STYLE_V2_PAINT_WORD.COLOR_G, 0x22 / 255, 'color g = 0x22/255');
  assertF32Word(words, STYLE_V2_PAINT_WORD.COLOR_B, 0x33 / 255, 'color b = 0x33/255');
  assertF32Word(words, STYLE_V2_PAINT_WORD.COLOR_A, 1, 'color a = 1');

  // border-color #abcdef -> 0xab/255, 0xcd/255, 0xef/255, alpha 1.
  assertF32Word(words, STYLE_V2_PAINT_WORD.BORDER_COLOR_R, 0xab / 255, 'border-color r = 0xab/255');
  assertF32Word(words, STYLE_V2_PAINT_WORD.BORDER_COLOR_G, 0xcd / 255, 'border-color g = 0xcd/255');
  assertF32Word(words, STYLE_V2_PAINT_WORD.BORDER_COLOR_B, 0xef / 255, 'border-color b = 0xef/255');
  assertF32Word(words, STYLE_V2_PAINT_WORD.BORDER_COLOR_A, 1, 'border-color a = 1');

  // Radii: TL 6, TR 12, BR unset (0), BL 10.
  assertF32Word(words, STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT, 6, 'border-top-left-radius 6px');
  assertF32Word(words, STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_RIGHT, 12, 'border-top-right-radius 12px');
  assertF32Word(words, STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_RIGHT, 0, 'border-bottom-right-radius unset 0');
  assertF32Word(words, STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_LEFT, 10, 'border-bottom-left-radius 10px');

  assertF32Word(words, STYLE_V2_PAINT_WORD.LETTER_SPACING, 1.5, 'letter-spacing 1.5px');
  assertF32Word(words, STYLE_V2_PAINT_WORD.FONT_WEIGHT, 600, 'font-weight 600');

  // Literal bit patterns for the two-tone channels (IEEE-754 f32).
  assert.equal(words[STYLE_V2_PAINT_WORD.COLOR_R], 0x3d888889, '0x11/255 as f32 bits');
  assert.equal(words[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A], 0x3e800000, '0.25 as f32 bits');
  assert.equal(words[STYLE_V2_PAINT_WORD.FONT_WEIGHT], 0x44160000, '600 as f32 bits');
  assert.equal(words[STYLE_V2_PAINT_WORD.LETTER_SPACING], 0x3fc00000, '1.5 as f32 bits');
});

test('KT05 kernel rev1 extension words 120..125: displayOverride, textOverflow, vertical-align unit/value, transform flags', () => {
  // inline-table keeps its own STYLE_V2_ENUM code (12) in the layout display
  // word 1 while word 120 carries SIDE_DISPLAY code 10.
  const rv1 = emitOne({
    selector: '.rv1',
    declarations: {
      display: 'inline-table',
      'text-overflow': 'ellipsis',
      'vertical-align': '10%',
      transform: 'translate(50%, 25%)',
    },
  }, 1);
  assert.equal(rv1.error, 0, 'rev1 fixture resolves');
  const w = rv1.words;
  assert.equal(w[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V1);
  assert.equal(w[STYLE_V2_WORD.DISPLAY], STYLE_V2_ENUM.display['inline-table'], 'layout display word = STYLE_V2_ENUM inline-table 12');
  assert.equal(w[STYLE_V2_WORD.DISPLAY], 12);
  assert.equal(w[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE], STYLE_V2_REV1_DISPLAY_OVERRIDE['inline-table'], 'word 120 = SIDE_DISPLAY inline-table code 10');
  assert.equal(w[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE], 10);
  assert.equal(w[STYLE_V2_REV1_WORD.TEXT_OVERFLOW], STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis, 'word 121 = ellipsis code 2');
  assert.equal(w[STYLE_V2_REV1_WORD.TEXT_OVERFLOW], 2);
  assert.equal(w[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT], STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.percent, 'word 122 = percent unit 2');
  assert.equal(w[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT], 2);
  assert.equal(w[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE], f32Bits(10), 'word 123 = 10% magnitude as f32 bits');
  assert.equal(w[STYLE_V2_REV1_WORD.FONT_CHAIN_ID], 0, 'word 124 fontChainId placeholder 0');
  assert.equal(w[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS], STYLE_V2_REV1_TRANSFORM_PCT.translateX | STYLE_V2_REV1_TRANSFORM_PCT.translateY, 'word 125 = translate X|Y flags 3');
  assert.equal(w[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS], 3);
  assert.equal(w[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 0, 'rev1 keeps word 126 zero');
  assert.equal(w[STYLE_V2_REV2_WORD.EXTRAS_REF], 0, 'rev1 keeps word 127 zero');

  // The transform side row carries the percentage translate coefficients.
  assert.equal(w[SIDE_TABLE_REF_WORD.transforms], 1, 'one transforms row interned');
  const row = rv1.side.transforms[0];
  assert.deepEqual(row.matrix, [1, 0, 0, 1, 0, 0], 'translate-only matrix keeps identity linear part');
  assert.equal(row.translatePercentX, 50, 'translatePercentX = 50');
  assert.equal(row.translatePercentY, 25, 'translatePercentY = 25');
  assert.equal(row.translatePercentCrossX, 0, 'no rotated cross coefficient');
  assert.equal(row.translatePercentCrossY, 0, 'no rotated cross coefficient');

  // table-row: layout word degrades to block (2), word 120 carries code 14.
  const tableRow = emitOne({ selector: '.tr', declarations: { display: 'table-row' } }, 1);
  assert.equal(tableRow.error, 0);
  assert.equal(tableRow.words[STYLE_V2_WORD.DISPLAY], STYLE_V2_ENUM.display.block, 'table-internal display degrades to block (2) in the layout word');
  assert.equal(tableRow.words[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE], STYLE_V2_REV1_DISPLAY_OVERRIDE['table-row'], 'word 120 = table-row code 14');
  assert.equal(tableRow.words[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE], 14);

  // vertical-align keyword -> word 85 (STYLE_V2_ENUM.verticalAlign), numeric words 0/0.
  const vaKeyword = emitOne({ selector: '.va', declarations: { 'vertical-align': 'middle' } }, 1);
  assert.equal(vaKeyword.error, 0);
  assert.equal(vaKeyword.words[STYLE_V2_WORD.VERTICAL_ALIGN], STYLE_V2_ENUM.verticalAlign.middle, 'vertical-align: middle -> word 85 code 2');
  assert.equal(vaKeyword.words[STYLE_V2_WORD.VERTICAL_ALIGN], 2);
  assert.equal(vaKeyword.words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT], 0, 'keyword vertical-align leaves word 122 unset');
  assert.equal(vaKeyword.words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE], 0, 'keyword vertical-align leaves word 123 unset');

  // vertical-align plain zero -> px 0 (unit 1, value bits 0), keyword word 0.
  const vaZero = emitOne({ selector: '.va0', declarations: { 'vertical-align': '0' } }, 1);
  assert.equal(vaZero.error, 0);
  assert.equal(vaZero.words[STYLE_V2_WORD.VERTICAL_ALIGN], 0, 'numeric vertical-align leaves word 85 at 0');
  assert.equal(vaZero.words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT], STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.px, 'plain 0 resolves to px unit 1');
  assert.equal(vaZero.words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE], 0, 'plain 0 value bits 0');

  // vertical-align 2.5rem -> rem unit 4, value 2.5 f32.
  const vaRem = emitOne({ selector: '.vaRem', declarations: { 'vertical-align': '2.5rem' } }, 1);
  assert.equal(vaRem.error, 0);
  assert.equal(vaRem.words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT], STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.rem, '2.5rem -> rem unit 4');
  assert.equal(vaRem.words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE], f32Bits(2.5), '2.5rem magnitude bits');

  // text-overflow clip -> 1; unknown keyword stays unset 0 (JS drop parity).
  assert.equal(emitOne({ selector: '.toc', declarations: { 'text-overflow': 'clip' } }, 1).words[STYLE_V2_REV1_WORD.TEXT_OVERFLOW], 1, 'text-overflow: clip -> 1');
  assert.equal(emitOne({ selector: '.tob', declarations: { 'text-overflow': 'bogus' } }, 1).words[STYLE_V2_REV1_WORD.TEXT_OVERFLOW], 0, 'invalid text-overflow stays unset 0');

  // transformPctFlags: translateX(50%) -> X bit 1; translateY(25%) -> Y bit 2;
  // translate(10px, 20px) has no percentage -> 0.
  assert.equal(emitOne({ selector: '.tx', declarations: { transform: 'translateX(50%)' } }, 1).words[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS], 1, 'translateX(50%) -> flag 1');
  assert.equal(emitOne({ selector: '.ty', declarations: { transform: 'translateY(25%)' } }, 1).words[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS], 2, 'translateY(25%) -> flag 2');
  assert.equal(emitOne({ selector: '.tpx', declarations: { transform: 'translate(10px, 20px)' } }, 1).words[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS], 0, 'px-only translate -> flags 0');
});

test('KT05 kernel schema rev 0 keeps words 120..127 zero while rev 2/3 pack extras words 126/127 and background-clip:text', () => {
  // The AST1 header flags select the emitted schema rev: bit1 (rev1) is
  // always set for rev >= 1, bit4 adds rev2, bit5 adds rev3.
  const flagTree = doc([el('div', { className: 'f' })]);
  const headerFlags = (schemaRev) => {
    const bytes = encodeFixtureTree(flagTree, schemaRev);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    assert.equal(String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]), 'AST1', 'AST1 magic');
    assert.equal(view.getUint32(4, true), 1, 'AST1 version 1');
    return view.getUint32(36, true) >>> 0;
  };
  assert.equal(headerFlags(0) & TREE_FLAG_SCHEMA_REV1, 0, 'rev0 tree has no schema rev1 flag');
  assert.equal(headerFlags(1) & TREE_FLAG_SCHEMA_REV1, TREE_FLAG_SCHEMA_REV1, 'rev1 tree sets schema rev1 flag');
  assert.equal(headerFlags(2) & TREE_FLAG_SCHEMA_REV2, TREE_FLAG_SCHEMA_REV2, 'rev2 tree sets schema rev2 flag');
  assert.equal(headerFlags(3) & TREE_FLAG_SCHEMA_REV3, TREE_FLAG_SCHEMA_REV3, 'rev3 tree sets schema rev3 flag');
  assert.equal(headerFlags(3), 55, 'rev3 header flags = UA defaults(1) | rev1(2) | safe-area(4) | media(8) | rev2(16) | rev3(32)');

  // Rev 0 tree: no rev1/rev2/rev3 words, schema word 0 = 0.
  const rev0 = emitOne({ selector: '.r0', declarations: { color: '#ff0000', width: '10px' } }, 0);
  assert.equal(rev0.error, 0);
  assert.equal(rev0.words[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV, 'rev0 schema word 0');
  for (let word = 120; word <= 127; word += 1) {
    assert.equal(rev0.words[word], 0, `rev0 reserved word ${word} must be zero`);
  }

  // Rev 2 extras: mix-blend-mode multiply(1), isolation isolate(1),
  // text-decoration underline|line-through(3), outline solid(4) + width
  // present, radius percent TL(1)+BR(4).
  const all = emitOne({
    selector: '.all',
    declarations: {
      'mix-blend-mode': 'multiply',
      isolation: 'isolate',
      'text-decoration': 'underline line-through',
      outline: '2px solid red',
      'border-top-left-radius': '50%',
      'border-bottom-right-radius': '10%',
    },
  }, 2);
  assert.equal(all.error, 0);
  assert.equal(all.words[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V2, 'extras record upgrades word 0 to schema rev 2');
  assert.equal(all.words[STYLE_V2_WORD.SCHEMA_REV], 2);
  const expectedAllFlags = (1 << STYLE_V2_REV2_FLAG.MIX_BLEND_SHIFT)
    | (1 << STYLE_V2_REV2_FLAG.ISOLATION_SHIFT)
    | (3 << STYLE_V2_REV2_FLAG.TEXT_DECORATION_SHIFT)
    | (0b0101 << STYLE_V2_REV2_FLAG.RADIUS_PERCENT_SHIFT)
    | (4 << STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT)
    | STYLE_V2_REV2_FLAG.OUTLINE_WIDTH_PRESENT_BIT;
  assert.equal(all.words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], expectedAllFlags, 'word 126 packs all rev2 extras');
  assert.equal(all.words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 666017, 'packed rev2 extras literal');
  assert.equal(all.words[STYLE_V2_REV2_WORD.EXTRAS_REF], 0, 'no text-gradient ref');

  // Single-feature rows: only the matching bits are set.
  const blend = emitOne({ selector: '.blend', declarations: { 'mix-blend-mode': 'color-burn' } }, 2);
  assert.equal(blend.words[STYLE_V2_WORD.SCHEMA_REV], 2);
  assert.equal(blend.words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 7, 'mix-blend-mode color-burn code 7');
  assert.equal(blend.words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 1 << STYLE_V2_REV2_FLAG.MIX_BLEND_SHIFT | 6);
  const iso = emitOne({ selector: '.iso', declarations: { isolation: 'isolate' } }, 2);
  assert.equal(iso.words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 1 << STYLE_V2_REV2_FLAG.ISOLATION_SHIFT, 'isolation isolate bit 5 = 32');
  assert.equal(iso.words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 32);
  const deco = emitOne({ selector: '.deco', declarations: { 'text-decoration': 'underline' } }, 2);
  assert.equal(deco.words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 1 << STYLE_V2_REV2_FLAG.TEXT_DECORATION_SHIFT, 'underline bit 7 = 128');
  const outline = emitOne({ selector: '.outline', declarations: { outline: '3px dashed blue' } }, 2);
  assert.equal(outline.words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], (3 << STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT) | STYLE_V2_REV2_FLAG.OUTLINE_WIDTH_PRESENT_BIT, 'dashed style code 3 + width present');
  assert.equal(outline.words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 622592);
  // border-radius: 10% 4px expands to TL/BR 10% and TR/BL 4px, so the
  // per-corner percent mask is TL(1) | BR(4) = 0b0101.
  const radius = emitOne({ selector: '.radius', declarations: { 'border-radius': '10% 4px' } }, 2);
  assert.equal(
    radius.words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS],
    0b0101 << STYLE_V2_REV2_FLAG.RADIUS_PERCENT_SHIFT,
    'percentage corners TL + BR set mask 0b0101',
  );
  assert.equal(radius.words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 10240);

  // Defaults / invalid extras stay rev1 bytes (word 0 = 1, words 126/127 = 0).
  const defaults = emitOne({
    selector: '.defaults',
    declarations: { 'mix-blend-mode': 'normal', isolation: 'auto', 'text-decoration': 'none', outline: 'none' },
  }, 2);
  assert.equal(defaults.words[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V1, 'all-default extras keep schema rev 1');
  assert.equal(defaults.words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 0, 'no rev2 bits set');
  assert.equal(defaults.words[STYLE_V2_REV2_WORD.EXTRAS_REF], 0, 'no rev2 ref');

  // text-gradient interns a gradients row and sets word 127 + presence bit 10.
  const grad = emitOne({ selector: '.grad', declarations: { 'text-gradient': 'linear-gradient(red, blue)' } }, 2);
  assert.equal(grad.error, 0);
  assert.equal(grad.words[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V2);
  assert.equal(grad.words[STYLE_V2_REV2_WORD.EXTRAS_REF], 1, 'text-gradient refs gradients row 1');
  assert.equal(grad.words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 1 << STYLE_V2_REV2_FLAG.TEXT_GRADIENT_SHIFT, 'presence bit 10 = 1024');
  assert.equal(grad.words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 1024);
  assert.equal(grad.side.gradients.length, 1, 'one gradients row interned for text-gradient');
  const textGradRow = grad.side.gradients[0];
  assert.equal(textGradRow.kind, SIDE_V2_GRADIENT_KIND.linear, 'text-gradient row kind linear');
  assert.equal(textGradRow.stops.length, 2, 'two stops');
  assert.deepEqual(textGradRow.stops[0].color, [1, 0, 0, 1], 'first stop red');
  assert.deepEqual(textGradRow.stops[1].color, [0, 0, 1, 1], 'second stop blue');

  // Rev 3: single-keyword background-clip:text sets word 126 bit 20 and word 0 = 3.
  const bct = emitOne({ selector: '.bct', declarations: { 'background-clip': 'text', color: '#ff0000' } }, 3);
  assert.equal(bct.error, 0, 'rev3 tree resolves background-clip:text');
  assert.equal(bct.words[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V3, 'word 0 = schema rev 3');
  assert.equal(bct.words[STYLE_V2_WORD.SCHEMA_REV], 3);
  assert.equal(bct.words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT, 'word 126 bit 20 set');
  assert.equal(bct.words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 1048576);
  assert.equal(bct.words[STYLE_V2_REV2_WORD.EXTRAS_REF], 0, 'no text-gradient ref');
  // A sibling without extras stays rev1 even on a rev3 tree.
  const plain = emitOne({ selector: '.plain', declarations: { 'min-height': '1px' } }, 3);
  assert.equal(plain.error, 0);
  assert.equal(plain.words[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V1, 'no extras -> rev1 bytes on a rev3 tree');
  assert.equal(plain.words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 0);
});

// ---------------------------------------------------------------------------
// Side tables: gradients, background layers, transforms, clip shapes,
// shadows, filters, animations, tableStyles, gridTracks, textExtras, images
// ---------------------------------------------------------------------------

test('KT05 kernel gradients + backgroundLayers rows: linear/radial/conic/repeating spec values and multi-layer lists', () => {
  // linear-gradient(90deg, #ff0000 0%, #00ff00 100%) with explicit
  // background-size/position/repeat.
  const lin = emitOne({
    selector: '.lin',
    declarations: {
      'background-image': 'linear-gradient(90deg, #ff0000 0%, #00ff00 100%)',
      'background-color': '#0000ff',
      'background-size': '100px 50px',
      'background-position': '10% 20%',
      'background-repeat': 'no-repeat',
    },
  });
  assert.equal(lin.error, 0);
  assert.equal(lin.words[SIDE_TABLE_REF_WORD.gradients], 1, 'word 108 gradients ref 1');
  assert.equal(lin.words[SIDE_TABLE_REF_WORD.backgroundLayers], 1, 'word 114 backgroundLayers ref 1');
  const linGrad = lin.side.gradients[0];
  assert.equal(linGrad.kind, SIDE_V2_GRADIENT_KIND.linear, 'gradient kind linear');
  assert.equal(linGrad.angle.value, 90, '90deg angle value');
  assert.equal(linGrad.angle.unit, SIDE_V2_ANGLE_UNIT.deg, 'angle unit deg (1)');
  assert.equal(linGrad.stops.length, 2);
  assert.equal(linGrad.stops[0].offset.value, 0, 'first stop offset 0');
  assert.equal(linGrad.stops[0].offset.unit, SIDE_V2_UNIT.percent, 'percent offset unit 2');
  assert.deepEqual(linGrad.stops[0].color, [1, 0, 0, 1], 'stop 1 #ff0000');
  assert.equal(linGrad.stops[1].offset.value, 100, 'second stop offset 100%');
  assert.deepEqual(linGrad.stops[1].color, [0, 1, 0, 1], 'stop 2 #00ff00');
  const linLayer = lin.side.backgroundLayers[0].layers[0];
  assert.equal(linLayer.kind, SIDE_V2_BG_LAYER_KIND.gradient, 'bg layer kind gradient 2');
  assert.equal(linLayer.gradientRef, 1, 'bg layer points at gradients row 1');
  assert.equal(linLayer.sizeKind, SIDE_V2_BG_SIZE_KIND.explicit, 'explicit size kind 4');
  assert.equal(linLayer.sizeX.value, 100, 'background-size x 100px');
  assert.equal(linLayer.sizeX.unit, SIDE_V2_UNIT.px, 'sizeX px unit 1');
  assert.equal(linLayer.sizeY.value, 50, 'background-size y 50px');
  assert.equal(linLayer.positionX.kind, SIDE_V2_AXIS_KIND.length, 'position x length axis kind 2');
  assert.equal(linLayer.positionX.value, 10, 'background-position x 10%');
  assert.equal(linLayer.positionX.unit, SIDE_V2_UNIT.percent, 'position x percent unit 2');
  assert.equal(linLayer.positionY.value, 20, 'background-position y 20%');
  assert.equal(linLayer.repeatX, SIDE_V2_BG_REPEAT.noRepeat, 'no-repeat x code 2');
  assert.equal(linLayer.repeatY, SIDE_V2_BG_REPEAT.noRepeat, 'no-repeat y code 2');
  assert.equal(linLayer.clip, SIDE_V2_BG_CLIP.borderBox, 'initial clip border-box 1');
  assert.equal(linLayer.origin, SIDE_V2_BG_ORIGIN.paddingBox, 'initial origin padding-box 2');
  assert.equal(linLayer.attachment, SIDE_V2_BG_ATTACHMENT.scroll, 'initial attachment scroll 1');

  // radial-gradient defaults: shape ellipse, farthest-corner size, 50% 50% center.
  const rad = emitOne({ selector: '.rad', declarations: { 'background-image': 'radial-gradient(red, blue)' } });
  assert.equal(rad.error, 0);
  const radGrad = rad.side.gradients[0];
  assert.equal(radGrad.kind, SIDE_V2_GRADIENT_KIND.radial, 'radial kind 2');
  assert.equal(radGrad.shape, SIDE_V2_GRADIENT_SHAPE.ellipse, 'omitted shape -> ellipse 2');
  assert.equal(radGrad.sizeKind, SIDE_V2_GRADIENT_SIZE.farthestCorner, 'default size farthest-corner 4');
  assert.equal(radGrad.center.x.value, 50, 'default center x 50%');
  assert.equal(radGrad.center.y.value, 50, 'default center y 50%');
  assert.equal(radGrad.stops[0].offset.unit, SIDE_V2_UNIT.unset, 'unspecified stop offset stays unset unit 0');

  // radial-gradient(circle, ...) -> shape circle 1.
  const radc = emitOne({ selector: '.radc', declarations: { 'background-image': 'radial-gradient(circle, #ff0000, #0000ff)' } });
  assert.equal(radc.side.gradients[0].shape, SIDE_V2_GRADIENT_SHAPE.circle, 'explicit circle -> shape 1');
  assert.equal(radc.side.gradients[0].sizeKind, SIDE_V2_GRADIENT_SIZE.farthestCorner, 'circle default size farthest-corner 4');

  // radial-gradient(10px, ...) -> single <length> implies circle + explicit size.
  const radl = emitOne({ selector: '.radl', declarations: { 'background-image': 'radial-gradient(10px, red, blue)' } });
  const radlGrad = radl.side.gradients[0];
  assert.equal(radlGrad.shape, SIDE_V2_GRADIENT_SHAPE.circle, 'single length implies circle 1');
  assert.equal(radlGrad.sizeKind, SIDE_V2_GRADIENT_SIZE.explicit, 'explicit size kind 5');
  assert.equal(radlGrad.sizeX.value, 10, 'explicit radius 10px');
  assert.equal(radlGrad.sizeX.unit, SIDE_V2_UNIT.px, 'radius px unit 1');
  assert.equal(radlGrad.sizeY.unit, SIDE_V2_UNIT.unset, 'unset second radius');

  // radial-gradient(circle at 25% 75%, ..., 100%): center + explicit stop offset.
  const radat = emitOne({
    selector: '.radat',
    declarations: { 'background-image': 'radial-gradient(circle at 25% 75%, rgb(255 0 0), rgb(0 0 255) 100%)' },
  });
  assert.equal(radat.side.gradients[0].center.x.value, 25, 'at x 25%');
  assert.equal(radat.side.gradients[0].center.y.value, 75, 'at y 75%');
  assert.equal(radat.side.gradients[0].stops[0].color[0], 1, 'rgb(255 0 0) r = 1');
  assert.equal(radat.side.gradients[0].stops[1].offset.value, 100, 'explicit 100% stop offset');

  // conic-gradient(from 45deg, red, blue 90deg, green 180deg): kind 3, angle
  // 45deg, angle stop offsets convert deg -> percent of the 360deg turn.
  const con = emitOne({
    selector: '.con',
    declarations: { 'background-image': 'conic-gradient(from 45deg, red, blue 90deg, green 180deg)' },
  });
  const conGrad = con.side.gradients[0];
  assert.equal(conGrad.kind, SIDE_V2_GRADIENT_KIND.conic, 'conic kind 3');
  assert.equal(conGrad.angle.value, 45, 'from 45deg');
  assert.equal(conGrad.stops.length, 3, 'three stops');
  assert.equal(conGrad.stops[0].offset.unit, SIDE_V2_UNIT.unset, 'first stop has no offset');
  assert.equal(conGrad.stops[1].offset.value, 25, '90deg -> 25%');
  assert.equal(conGrad.stops[1].offset.unit, SIDE_V2_UNIT.percent, 'converted stop unit percent 2');
  assert.equal(conGrad.stops[2].offset.value, 50, '180deg -> 50%');
  assertClose(conGrad.stops[2].color[1], 128 / 255, 'CSS green #008000 g = 128/255');

  // repeating-linear-gradient(45deg, #112233 0px, #445566 10px): kind 4, px stops.
  const rep = emitOne({
    selector: '.rep',
    declarations: { 'background-image': 'repeating-linear-gradient(45deg, #112233 0px, #445566 10px)' },
  });
  const repGrad = rep.side.gradients[0];
  assert.equal(repGrad.kind, SIDE_V2_GRADIENT_KIND.repeatingLinear, 'repeating-linear kind 4');
  assert.equal(repGrad.angle.value, 45, '45deg');
  assert.equal(repGrad.stops[0].offset.unit, SIDE_V2_UNIT.px, 'px stop unit 1');
  assert.equal(repGrad.stops[0].offset.value, 0, 'stop 0px');
  assert.equal(repGrad.stops[1].offset.value, 10, 'stop 10px');
  assertClose(repGrad.stops[0].color[0], 0x11 / 255, '#112233 r');
  assertClose(repGrad.stops[1].color[1], 0x55 / 255, '#445566 g');

  // Multi-layer background list: 3 layers (2 gradients + url image) with
  // per-layer size/position/repeat/clip/origin/attachment lists, and the url
  // interned into the resources pool with an images row.
  const multi = emitOne({
    selector: '.multi',
    declarations: {
      'background-image': 'radial-gradient(circle at 10% 20%, rgba(255, 0, 0, 0.5), transparent), linear-gradient(45deg, #112233, #445566), url("bg.png")',
      'background-position': 'left 10px top, right 10px bottom 20px, 25% 75%',
      'background-size': 'cover, 100px 50px, auto',
      'background-repeat': 'no-repeat, repeat-x, repeat',
      'background-clip': 'border-box, padding-box, content-box',
      'background-origin': 'padding-box, border-box, content-box',
      'background-attachment': 'scroll, fixed, local',
    },
  });
  assert.equal(multi.error, 0, 'multi-layer background fixture resolves');
  assert.equal(multi.words[SIDE_TABLE_REF_WORD.backgroundLayers], 1, 'one backgroundLayers row for the node');
  assert.equal(multi.words[SIDE_TABLE_REF_WORD.images], 0, 'multi-url layers ride bgLayers imageRef; word 119 stays 0');
  assert.equal(multi.side.backgroundLayers[0].layers.length, 3, 'three background layers');
  const [layer0, layer1, layer2] = multi.side.backgroundLayers[0].layers;
  assert.equal(layer0.kind, SIDE_V2_BG_LAYER_KIND.gradient, 'layer 0 gradient');
  assert.equal(layer0.sizeKind, SIDE_V2_BG_SIZE_KIND.cover, 'layer 0 size cover 2');
  assert.equal(layer0.positionX.kind, SIDE_V2_AXIS_KIND.edgeOffset, 'layer 0 left 10px -> edgeOffset kind 3');
  assert.equal(layer0.positionX.keyword, SIDE_V2_POSITION_KEYWORD.left, 'layer 0 x edge left 1');
  assert.equal(layer0.positionX.unit, SIDE_V2_UNIT.px, 'layer 0 x offset px unit 1');
  assert.equal(layer0.positionX.value, 10, 'layer 0 x offset 10px');
  assert.equal(layer0.positionY.kind, SIDE_V2_AXIS_KIND.keyword, 'layer 0 y keyword top');
  assert.equal(layer0.positionY.keyword, SIDE_V2_POSITION_KEYWORD.top, 'layer 0 y top code 3');
  assert.equal(layer0.repeatX, SIDE_V2_BG_REPEAT.noRepeat, 'layer 0 no-repeat x 2');
  assert.equal(layer0.repeatY, SIDE_V2_BG_REPEAT.noRepeat, 'layer 0 no-repeat y 2');
  // background-clip longhand lists are rejected at cascade validation (only a
  // single keyword is accepted; see the dedicated single-keyword check below),
  // so every layer falls back to the default computed box clip border-box (1).
  // background-origin lists ARE honored per layer.
  assert.equal(layer0.clip, SIDE_V2_BG_CLIP.borderBox, 'layer 0 clip falls back to border-box 1 (list dropped)');
  assert.equal(layer0.origin, SIDE_V2_BG_ORIGIN.paddingBox, 'layer 0 origin padding-box 2');
  assert.equal(layer0.attachment, SIDE_V2_BG_ATTACHMENT.scroll, 'layer 0 attachment scroll 1');
  assert.equal(layer1.kind, SIDE_V2_BG_LAYER_KIND.gradient, 'layer 1 gradient');
  assert.equal(layer1.sizeKind, SIDE_V2_BG_SIZE_KIND.explicit, 'layer 1 explicit size');
  assert.equal(layer1.sizeX.value, 100, 'layer 1 size x 100px');
  assert.equal(layer1.sizeY.value, 50, 'layer 1 size y 50px');
  assert.equal(layer1.positionX.kind, SIDE_V2_AXIS_KIND.edgeOffset, 'layer 1 right 10px -> edgeOffset');
  assert.equal(layer1.positionX.keyword, SIDE_V2_POSITION_KEYWORD.right, 'layer 1 x edge right 2');
  assert.equal(layer1.positionX.value, 10, 'layer 1 x offset 10px');
  assert.equal(layer1.positionY.kind, SIDE_V2_AXIS_KIND.edgeOffset, 'layer 1 bottom 20px -> edgeOffset');
  assert.equal(layer1.positionY.keyword, SIDE_V2_POSITION_KEYWORD.bottom, 'layer 1 y edge bottom 4');
  assert.equal(layer1.positionY.value, 20, 'layer 1 y offset 20px');
  assert.equal(layer1.repeatX, SIDE_V2_BG_REPEAT.repeat, 'layer 1 repeat-x -> x repeat 1');
  assert.equal(layer1.repeatY, SIDE_V2_BG_REPEAT.noRepeat, 'layer 1 repeat-x -> y no-repeat 2');
  assert.equal(layer1.clip, SIDE_V2_BG_CLIP.borderBox, 'layer 1 clip falls back to border-box 1 (list dropped)');
  assert.equal(layer1.origin, SIDE_V2_BG_ORIGIN.borderBox, 'layer 1 origin border-box 1');
  assert.equal(layer1.attachment, SIDE_V2_BG_ATTACHMENT.fixed, 'layer 1 attachment fixed 2');
  assert.equal(layer2.kind, SIDE_V2_BG_LAYER_KIND.image, 'layer 2 image kind 3');
  assert.equal(layer2.gradientRef, 0, 'image layer carries no gradientRef');
  assert.equal(layer2.imageRef, 1, 'image layer refs images row 1');
  assert.equal(layer2.sizeKind, SIDE_V2_BG_SIZE_KIND.auto, 'layer 2 auto size 1');
  assert.equal(layer2.positionX.kind, SIDE_V2_AXIS_KIND.length, 'layer 2 25% length axis');
  assert.equal(layer2.positionX.value, 25, 'layer 2 x 25%');
  assert.equal(layer2.positionY.value, 75, 'layer 2 y 75%');
  assert.equal(layer2.clip, SIDE_V2_BG_CLIP.borderBox, 'layer 2 clip falls back to border-box 1 (list dropped)');
  assert.equal(layer2.origin, SIDE_V2_BG_ORIGIN.contentBox, 'layer 2 origin content-box 3');
  assert.equal(layer2.attachment, SIDE_V2_BG_ATTACHMENT.local, 'layer 2 attachment local 3');
  // Single-keyword background-clip: content-box is accepted and maps to code 3.
  const clipSingle = emitOne({
    selector: '.cs',
    declarations: { 'background-image': 'linear-gradient(red, blue)', 'background-clip': 'content-box' },
  });
  assert.equal(clipSingle.error, 0);
  assert.equal(clipSingle.side.backgroundLayers[0].layers[0].clip, SIDE_V2_BG_CLIP.contentBox, 'single background-clip content-box -> 3');
  assert.equal(clipSingle.side.backgroundLayers[0].layers[0].clip, 3);
  assert.deepEqual(multi.side.resources, ['bg.png'], 'url("bg.png") interned in the resources pool');
  assert.equal(multi.side.images.length, 1, 'one images row for the url layer');
  assert.equal(multi.side.images[0].resourceId, 1, 'images row references resources id 1');
  assert.equal(multi.side.images[0].objectFit, SIDE_V2_OBJECT_FIT.unset, 'layer image row keeps objectFit unset');

  // background shorthand: `background: #ff0000` sets only the background color
  // (paint words), no gradient / bgLayers row, and a default textExtras row.
  const shColor = emitOne({ selector: '.shc', declarations: { background: '#ff0000' } });
  assert.equal(shColor.error, 0);
  assert.equal(shColor.words[SIDE_TABLE_REF_WORD.gradients], 0, 'background color shorthand interns no gradient');
  assert.equal(shColor.words[SIDE_TABLE_REF_WORD.backgroundLayers], 0, 'background color shorthand interns no bgLayers row');
  assertF32Word(shColor.words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R, 1, 'background shorthand color red r = 1');
  assert.equal(shColor.words[SIDE_TABLE_REF_WORD.textExtras], 1, 'background shorthand still interns the default textExtras row (box relevant)');
});

test('KT05 kernel transforms rows: translate/scale matrix, rotate sin/cos, skew tan, percentage translate coefficients', () => {
  // translate(10px, 20px) scale(1.5) -> [1.5, 0, 0, 1.5, 10, 20], origin 25% 75%.
  const xf = emitOne({
    selector: '.xf',
    declarations: { transform: 'translate(10px, 20px) scale(1.5)', 'transform-origin': '25% 75%' },
  });
  assert.equal(xf.error, 0);
  assert.equal(xf.words[SIDE_TABLE_REF_WORD.transforms], 1, 'word 110 transforms ref 1');
  assert.equal(xf.words[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS], 0, 'no percentage translate -> flags 0');
  const xfRow = xf.side.transforms[0];
  assert.deepEqual(xfRow.matrix, [1.5, 0, 0, 1.5, 10, 20], 'translate+scale matrix');
  assert.equal(xfRow.originX.value, 25, 'origin x 25%');
  assert.equal(xfRow.originX.unit, SIDE_V2_UNIT.percent, 'origin x percent unit 2');
  assert.equal(xfRow.originY.value, 75, 'origin y 75%');
  assert.equal(xfRow.originZ.unit, SIDE_V2_UNIT.unset, 'no z origin');
  assert.equal(xfRow.translatePercentX, 0, 'no percentage translate coefficient');
  assert.equal(xfRow.translatePercentY, 0, 'no percentage translate coefficient');
  assert.equal(xfRow.perspective.unit, SIDE_V2_UNIT.unset, 'perspective unset');

  // rotate(30deg): cos 30 = 0.8660254, sin 30 = 0.5.
  const rot = emitOne({ selector: '.rot', declarations: { transform: 'rotate(30deg)', 'transform-origin': '25% 75%' } });
  assert.equal(rot.error, 0);
  const rotRow = rot.side.transforms[0];
  assertClose(rotRow.matrix[0], Math.cos(Math.PI / 6), 'rotate 30deg a = cos 30');
  assertClose(rotRow.matrix[1], Math.sin(Math.PI / 6), 'rotate 30deg b = sin 30');
  assertClose(rotRow.matrix[2], -Math.sin(Math.PI / 6), 'rotate 30deg c = -sin 30');
  assertClose(rotRow.matrix[3], Math.cos(Math.PI / 6), 'rotate 30deg d = cos 30');
  assert.equal(rotRow.matrix[4], 0, 'rotate e = 0');
  assert.equal(rotRow.matrix[5], 0, 'rotate f = 0');
  assert.equal(rotRow.originX.value, 25, 'rotate keeps explicit origin x');
  assert.equal(rotRow.originY.value, 75, 'rotate keeps explicit origin y');

  // skew(ax, ay) per CSS Transforms 1: matrix(1, tan(ay), tan(ax), 1, 0, 0),
  // so skew(10deg, 20deg) -> [1, tan(20deg), tan(10deg), 1, 0, 0].
  const skew = emitOne({ selector: '.skew', declarations: { transform: 'skew(10deg, 20deg)' } });
  assert.equal(skew.error, 0);
  const skewRow = skew.side.transforms[0];
  assert.equal(skewRow.matrix[0], 1, 'skew a = 1');
  assertClose(skewRow.matrix[1], Math.tan(Math.PI / 9), 'skew b = tan(ay) = tan(20deg)');
  assertClose(skewRow.matrix[2], Math.tan(Math.PI / 18), 'skew c = tan(ax) = tan(10deg)');
  assert.equal(skewRow.matrix[3], 1, 'skew d = 1');
  assert.equal(skewRow.matrix[4], 0, 'skew e = 0');
  assert.equal(skewRow.matrix[5], 0, 'skew f = 0');
  // Default transform-origin is 50% 50%.
  assert.equal(skewRow.originX.value, 50, 'default origin x 50%');
  assert.equal(skewRow.originY.value, 50, 'default origin y 50%');

  // translate(50%, 25%) rotate(30deg): percentage translate coefficients ride
  // the row (not the matrix) and word 125 sets both flags.
  const pct = emitOne({ selector: '.pct', declarations: { transform: 'translate(50%, 25%) rotate(30deg)' } });
  assert.equal(pct.error, 0);
  const pctRow = pct.side.transforms[0];
  assert.equal(pctRow.translatePercentX, 50, 'translatePercentX 50');
  assert.equal(pctRow.translatePercentY, 25, 'translatePercentY 25');
  assert.equal(pctRow.translatePercentCrossX, 0, 'no rotated x coefficient');
  assert.equal(pctRow.translatePercentCrossY, 0, 'no rotated y coefficient');
  assertClose(pctRow.matrix[0], Math.cos(Math.PI / 6), 'rotate part a');
  assertClose(pctRow.matrix[1], Math.sin(Math.PI / 6), 'rotate part b');
  assert.equal(pct.words[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS], 3, 'word 125 = both percentage translate flags');
  assert.equal(pct.words[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS], STYLE_V2_REV1_TRANSFORM_PCT.translateX | STYLE_V2_REV1_TRANSFORM_PCT.translateY);

  // rotate(0.25rad): cos/sin of 0.25 rad.
  const rad = emitOne({ selector: '.rad', declarations: { transform: 'rotate(0.25rad)' } });
  const radRow = rad.side.transforms[0];
  assertClose(radRow.matrix[0], Math.cos(0.25), 'rotate 0.25rad a');
  assertClose(radRow.matrix[1], Math.sin(0.25), 'rotate 0.25rad b');

  // transform-origin calc(10% + 2px) 20%: percentage-bearing affine calc
  // decomposes into a `linear` length (value = pct coefficient, pxTerm = px).
  const originCalc = emitOne({
    selector: '.oc',
    declarations: { transform: 'rotate(10deg)', 'transform-origin': 'calc(10% + 2px) 20%' },
  });
  assert.equal(originCalc.error, 0);
  const ocRow = originCalc.side.transforms[0];
  assert.equal(ocRow.originX.unit, SIDE_V2_UNIT.linear, 'calc(10% + 2px) -> linear unit 8');
  assert.equal(ocRow.originX.value, 10, 'linear pct coefficient 10');
  assert.equal(ocRow.originX.pxTerm, 2, 'linear px term 2');
  assert.equal(ocRow.originY.unit, SIDE_V2_UNIT.percent, 'origin y 20% percent unit 2');
  assert.equal(ocRow.originY.value, 20, 'origin y 20');
});

test('KT05 kernel clipShapes, shadows, filters rows: polygon/inset/circle/ellipse geometry, combined shadows, filter chain kinds', () => {
  // polygon(0 0, 100% 0, 100% 50%, 0 100%) over the 1000x800 viewport ref box.
  const poly = emitOne({ selector: '.poly', declarations: { 'clip-path': 'polygon(0 0, 100% 0, 100% 50%, 0 100%)' } });
  assert.equal(poly.error, 0);
  assert.equal(poly.words[SIDE_TABLE_REF_WORD.clipShapes], 1, 'word 111 clipShapes ref 1');
  const polyRow = poly.side.clipShapes[0];
  assert.equal(polyRow.kind, SIDE_V2_CLIP_KIND.polygon, 'clip kind polygon 1');
  assert.equal(polyRow.fillRule, SIDE_V2_FILL_RULE.nonzero, 'default fill-rule nonzero 1');
  assert.equal(polyRow.points.length, 4, 'four polygon points');
  assert.deepEqual(polyRow.points[0], { x: { value: 0, unit: SIDE_V2_UNIT.px }, y: { value: 0, unit: SIDE_V2_UNIT.px } }, 'point 0 = (0px, 0px)');
  assert.deepEqual(polyRow.points[1], { x: { value: 100, unit: SIDE_V2_UNIT.percent }, y: { value: 0, unit: SIDE_V2_UNIT.px } }, 'point 1 = (100%, 0px)');
  assert.deepEqual(polyRow.points[2], { x: { value: 100, unit: SIDE_V2_UNIT.percent }, y: { value: 50, unit: SIDE_V2_UNIT.percent } }, 'point 2 = (100%, 50%)');
  assert.deepEqual(polyRow.points[3], { x: { value: 0, unit: SIDE_V2_UNIT.px }, y: { value: 100, unit: SIDE_V2_UNIT.percent } }, 'point 3 = (0px, 100%)');
  assert.equal(polyRow.refBoxX, 0, 'refBox x 0');
  assert.equal(polyRow.refBoxY, 0, 'refBox y 0');
  assert.equal(polyRow.refBoxW, 1000, 'refBox width = viewport width');
  assert.equal(polyRow.refBoxH, 800, 'refBox height = viewport height');

  // inset(10px 5% 20px 0 round 8px 12px / 4px).
  const inset = emitOne({
    selector: '.inset',
    declarations: { 'clip-path': 'inset(10px 5% 20px 0 round 8px 12px / 4px)' },
  });
  assert.equal(inset.error, 0);
  const insetRow = inset.side.clipShapes[0];
  assert.equal(insetRow.kind, SIDE_V2_CLIP_KIND.inset, 'clip kind inset 2');
  assert.deepEqual(insetRow.insetTop, { value: 10, unit: SIDE_V2_UNIT.px }, 'inset top 10px');
  assert.deepEqual(insetRow.insetRight, { value: 5, unit: SIDE_V2_UNIT.percent }, 'inset right 5%');
  assert.deepEqual(insetRow.insetBottom, { value: 20, unit: SIDE_V2_UNIT.px }, 'inset bottom 20px');
  assert.deepEqual(insetRow.insetLeft, { value: 0, unit: SIDE_V2_UNIT.px }, 'inset left 0px');
  assert.deepEqual(
    insetRow.roundHorizontal,
    [
      { value: 8, unit: SIDE_V2_UNIT.px },
      { value: 12, unit: SIDE_V2_UNIT.px },
      { value: 8, unit: SIDE_V2_UNIT.px },
      { value: 12, unit: SIDE_V2_UNIT.px },
    ],
    'round horizontal repeats 8px 12px 8px 12px',
  );
  assert.deepEqual(
    insetRow.roundVertical,
    [
      { value: 4, unit: SIDE_V2_UNIT.px },
      { value: 4, unit: SIDE_V2_UNIT.px },
      { value: 4, unit: SIDE_V2_UNIT.px },
      { value: 4, unit: SIDE_V2_UNIT.px },
    ],
    'round vertical repeats 4px four times',
  );

  // circle(40% at 25% 75%): radius 40% (kind length 1), positions 25%/75%.
  const circ = emitOne({ selector: '.circ', declarations: { 'clip-path': 'circle(40% at 25% 75%)' } });
  assert.equal(circ.error, 0);
  const circRow = circ.side.clipShapes[0];
  assert.equal(circRow.kind, SIDE_V2_CLIP_KIND.circle, 'clip kind circle 3');
  assert.equal(circRow.radius.kind, 1, 'radius kind length 1');
  assert.equal(circRow.radius.value, 40, 'radius 40%');
  assert.equal(circRow.radius.unit, SIDE_V2_UNIT.percent, 'radius percent unit 2');
  assert.equal(circRow.positionX.kind, SIDE_V2_AXIS_KIND.length, 'position x length axis 2');
  assert.equal(circRow.positionX.value, 25, 'position x 25%');
  assert.equal(circRow.positionY.value, 75, 'position y 75%');

  // ellipse(50% 25% at 75% center): radiusX/Y, x 75%, y keyword center 5.
  const ell = emitOne({ selector: '.ell', declarations: { 'clip-path': 'ellipse(50% 25% at 75% center)' } });
  assert.equal(ell.error, 0);
  const ellRow = ell.side.clipShapes[0];
  assert.equal(ellRow.kind, SIDE_V2_CLIP_KIND.ellipse, 'clip kind ellipse 4');
  assert.equal(ellRow.radiusX.value, 50, 'radiusX 50%');
  assert.equal(ellRow.radiusX.unit, SIDE_V2_UNIT.percent, 'radiusX percent');
  assert.equal(ellRow.radiusY.value, 25, 'radiusY 25%');
  assert.equal(ellRow.positionX.value, 75, 'position x 75%');
  assert.equal(ellRow.positionY.kind, SIDE_V2_AXIS_KIND.keyword, 'center -> keyword axis kind 1');
  assert.equal(ellRow.positionY.keyword, SIDE_V2_POSITION_KEYWORD.center, 'center keyword code 5');
  assert.equal(ellRow.positionY.unit, 0, 'keyword axis carries no unit');
  assert.equal(ellRow.radius.kind, 0, 'circle-only radius slot stays unset on ellipse');
  // A circle keyword radius resolves through the radius keyword table.
  const circKeyword = emitOne({ selector: '.ck', declarations: { 'clip-path': 'circle(closest-side at 50% 50%)' } });
  assert.equal(circKeyword.error, 0);
  assert.equal(circKeyword.side.clipShapes[0].radius.kind, 2, 'closest-side radius kind keyword 2');
  assert.equal(circKeyword.side.clipShapes[0].radius.keyword, SIDE_V2_CLIP_RADIUS_KEYWORD.closestSide, 'closest-side code 1');
  assert.equal(circKeyword.side.clipShapes[0].radius.unit, 0, 'keyword radius has no unit');

  // Combined box + text shadows: one combined row (target 3), boxLayers 2,
  // textLayers 1, merged layers in order with the inset flag and colors.
  const sh = emitOne({
    selector: '.sh',
    declarations: {
      'box-shadow': '2px 3px 4px rgba(0, 0, 0, 0.5), inset -1px -2px 0 5px red',
      'text-shadow': '0 1px 2px #00ff00',
    },
  });
  assert.equal(sh.error, 0);
  assert.equal(sh.words[SIDE_TABLE_REF_WORD.shadows], 1, 'word 109 shadows ref 1');
  const shRow = sh.side.shadows[0];
  assert.equal(shRow.target, SIDE_V2_SHADOW_TARGET.combined, 'combined shadows target 3');
  assert.equal(shRow.boxLayers, 2, 'boxLayers 2');
  assert.equal(shRow.textLayers, 1, 'textLayers 1');
  assert.equal(shRow.layers.length, 3, 'three merged shadow layers');
  assert.deepEqual(shRow.layers[0], { offsetX: 2, offsetY: 3, blur: 4, spread: 0, color: [0, 0, 0, 0.5], inset: false }, 'layer 0 box shadow');
  assert.deepEqual(shRow.layers[1], { offsetX: -1, offsetY: -2, blur: 0, spread: 5, color: [1, 0, 0, 1], inset: true }, 'layer 1 inset red box shadow');
  assert.deepEqual(shRow.layers[2], { offsetX: 0, offsetY: 1, blur: 2, spread: 0, color: [0, 1, 0, 1], inset: false }, 'layer 2 text shadow #00ff00');

  // filter: blur(2px) brightness(120%) -> steps kinds 1/2 with 2 and 1.2;
  // backdrop-filter: blur(4px) -> kind 1 value 4.
  const filt = emitOne({
    selector: '.f',
    declarations: { filter: 'blur(2px) brightness(120%)', 'backdrop-filter': 'blur(4px)' },
  });
  assert.equal(filt.error, 0);
  assert.equal(filt.words[SIDE_TABLE_REF_WORD.filters], 1, 'word 112 filters ref 1');
  assert.equal(filt.words[SIDE_TABLE_REF_WORD.backdropFilters], 1, 'word 113 backdropFilters ref 1');
  const fSteps = filt.side.filters[0].steps;
  assert.equal(fSteps.length, 2, 'two filter steps');
  assert.equal(fSteps[0].kind, SIDE_V2_FILTER_KIND.blur, 'step 0 blur kind 1');
  assert.equal(fSteps[0].value, 2, 'blur 2px');
  assert.equal(fSteps[1].kind, SIDE_V2_FILTER_KIND.brightness, 'step 1 brightness kind 2');
  assertClose(fSteps[1].value, 1.2, 'brightness 120% -> 1.2');
  const bSteps = filt.side.backdropFilters[0].steps;
  assert.equal(bSteps.length, 1, 'one backdrop step');
  assert.equal(bSteps[0].kind, SIDE_V2_FILTER_KIND.blur, 'backdrop blur kind 1');
  assert.equal(bSteps[0].value, 4, 'backdrop blur 4px');

  // hue-rotate(100grad) -> 100grad = 90deg -> kind 9 value 90.
  const hue = emitOne({ selector: '.hue', declarations: { filter: 'hue-rotate(100grad)' } });
  assert.equal(hue.error, 0);
  assert.equal(hue.side.filters[0].steps[0].kind, SIDE_V2_FILTER_KIND.hueRotate, 'hue-rotate kind 9');
  assert.equal(hue.side.filters[0].steps[0].value, 90, '100grad converts to 90deg');
});

test('KT05 kernel animations rows: duration/delay seconds, easing kinds/keywords, bezier, steps, iteration/direction/fill/play codes and pools', () => {
  // animation: fade 200ms ease-in 100ms 2 alternate both paused.
  const af = emitOne({ selector: '.af', declarations: { animation: 'fade 200ms ease-in 100ms 2 alternate both paused' } });
  assert.equal(af.error, 0);
  assert.equal(af.words[SIDE_TABLE_REF_WORD.animations], 1, 'word 116 animations ref 1');
  const afEntry = af.side.animations[0].entries[0];
  assert.equal(afEntry.entryKind, SIDE_V2_ANIMATION_ENTRY_KIND.animation, 'entry kind animation 1');
  assert.equal(afEntry.keyframesRef, 1, 'keyframes ref 1 ("fade")');
  assertClose(afEntry.duration, 0.2, '200ms -> 0.2s');
  assertClose(afEntry.delay, 0.1, '100ms -> 0.1s');
  assert.equal(afEntry.easingKind, SIDE_V2_EASING_KIND.keyword, 'easing kind keyword 1');
  assert.equal(afEntry.easingKeyword, SIDE_V2_EASING_KEYWORD.easeIn, 'ease-in keyword code 3');
  assert.equal(afEntry.iterationKind, SIDE_V2_ITERATION_KIND.finite, 'finite iteration kind 1');
  assert.equal(afEntry.iterationCount, 2, 'iteration count 2');
  assert.equal(afEntry.direction, SIDE_V2_ANIMATION_DIRECTION.alternate, 'alternate direction 3');
  assert.equal(afEntry.fillMode, SIDE_V2_FILL_MODE.both, 'fill both code 4');
  assert.equal(afEntry.playState, SIDE_V2_PLAY_STATE.paused, 'paused play state 2');
  assert.deepEqual(af.side.keyframes, ['fade'], 'keyframes pool holds "fade"');

  // cubic-bezier(0.1, 0.7, 1, 0.1) with 0.5s / 2s / 3 / reverse / forwards / running.
  const am = emitOne({
    selector: '.am',
    declarations: { animation: 'fade 0.5s cubic-bezier(0.1, 0.7, 1, 0.1) 2s 3 reverse forwards running' },
  });
  assert.equal(am.error, 0);
  const amEntry = am.side.animations[0].entries[0];
  assertClose(amEntry.duration, 0.5, '0.5s duration');
  assert.equal(amEntry.delay, 2, '2s delay');
  assert.equal(amEntry.easingKind, SIDE_V2_EASING_KIND.cubicBezier, 'cubic-bezier easing kind 2');
  assertClose(amEntry.bezierX1, 0.1, 'bezier x1 0.1');
  assertClose(amEntry.bezierY1, 0.7, 'bezier y1 0.7');
  assert.equal(amEntry.bezierX2, 1, 'bezier x2 1');
  assertClose(amEntry.bezierY2, 0.1, 'bezier y2 0.1');
  assert.equal(amEntry.iterationKind, SIDE_V2_ITERATION_KIND.finite, 'finite iteration');
  assert.equal(amEntry.iterationCount, 3, 'iteration count 3');
  assert.equal(amEntry.direction, SIDE_V2_ANIMATION_DIRECTION.reverse, 'reverse direction 2');
  assert.equal(amEntry.fillMode, SIDE_V2_FILL_MODE.forwards, 'forwards fill 2');
  assert.equal(amEntry.playState, SIDE_V2_PLAY_STATE.running, 'running play state 1');

  // steps(4, jump-end) infinite: easing kind steps 3, count 4, position 2, infinite iteration 2.
  const as = emitOne({ selector: '.as', declarations: { animation: 'blink 1s steps(4, jump-end) infinite' } });
  assert.equal(as.error, 0);
  const asEntry = as.side.animations[0].entries[0];
  assert.equal(asEntry.duration, 1, '1s duration');
  assert.equal(asEntry.easingKind, SIDE_V2_EASING_KIND.steps, 'steps easing kind 3');
  assert.equal(asEntry.stepsCount, 4, 'steps count 4');
  assert.equal(asEntry.stepsPosition, SIDE_V2_STEPS_POSITION.jumpEnd, 'jump-end position code 2');
  assert.equal(asEntry.iterationKind, SIDE_V2_ITERATION_KIND.infinite, 'infinite iteration kind 2');
  assert.equal(asEntry.iterationCount, 0, 'infinite iteration count word 0');
  assert.equal(asEntry.direction, SIDE_V2_ANIMATION_DIRECTION.normal, 'default direction normal 1');
  assert.equal(asEntry.fillMode, SIDE_V2_FILL_MODE.none, 'default fill none 1');
  assert.equal(asEntry.playState, SIDE_V2_PLAY_STATE.running, 'default running 1');
  assert.deepEqual(as.side.keyframes, ['blink'], 'keyframes pool holds "blink"');

  // transition: opacity 0.3s ease, transform 200ms linear 50ms -> one row
  // with two transition entries, properties interned in the properties pool.
  const tr = emitOne({ selector: '.tr', declarations: { transition: 'opacity 0.3s ease, transform 200ms linear 50ms' } });
  assert.equal(tr.error, 0);
  assert.equal(tr.side.animations[0].entries.length, 2, 'two transition entries');
  const [t0, t1] = tr.side.animations[0].entries;
  assert.equal(t0.entryKind, SIDE_V2_ANIMATION_ENTRY_KIND.transition, 'transition entry kind 2');
  assert.equal(t0.keyframesRef, 0, 'transitions carry no keyframes ref');
  assert.equal(t0.propertyId, 1, 'opacity property id 1');
  assertClose(t0.duration, 0.3, '0.3s transition duration');
  assert.equal(t0.easingKind, SIDE_V2_EASING_KIND.keyword, 'ease keyword kind 1');
  assert.equal(t0.easingKeyword, SIDE_V2_EASING_KEYWORD.ease, 'ease keyword code 2');
  assert.equal(t1.propertyId, 2, 'transform property id 2');
  assertClose(t1.duration, 0.2, '200ms transition duration');
  assertClose(t1.delay, 0.05, '50ms transition delay');
  assert.equal(t1.easingKeyword, SIDE_V2_EASING_KEYWORD.linear, 'linear keyword code 1');
  assert.deepEqual(tr.side.properties, ['opacity', 'transform'], 'properties pool holds transition property names');
});

test('KT05 kernel gridTracks, tableStyles, textExtras and images rows: fr/length tracks, table semantics, font/white-space codes, object-fit/position', () => {
  // display: grid; 1fr 1fr columns + auto-columns 40px / auto-rows 20px.
  const grid = emitOne({
    selector: '.grid',
    declarations: {
      display: 'grid',
      'grid-template-columns': '1fr 1fr',
      'grid-auto-columns': '40px',
      'grid-auto-rows': '20px',
    },
  });
  assert.equal(grid.error, 0);
  assert.equal(grid.words[STYLE_V2_WORD.DISPLAY], STYLE_V2_ENUM.display.grid, 'display grid word 1 = 7');
  assert.equal(grid.words[STYLE_V2_WORD.ALIGN_SELF], STYLE_V2_ENUM.alignment.auto, 'grid align-self auto 9');
  assert.equal(grid.words[STYLE_V2_WORD.JUSTIFY_ITEMS], STYLE_V2_ENUM.alignment.normal, 'grid justify-items normal 8');
  assert.equal(grid.words[STYLE_V2_WORD.JUSTIFY_SELF], STYLE_V2_ENUM.alignment.auto, 'grid justify-self auto 9');
  assert.equal(grid.words[SIDE_TABLE_REF_WORD.gridTracks], 1, 'word 115 gridTracks ref 1');
  const gridRow = grid.side.gridTracks[0];
  assert.equal(gridRow.axis, SIDE_V2_GRID_AXIS.columns, 'columns-only row axis 1');
  assert.equal(gridRow.tracks.length, 2, 'two 1fr column tracks');
  assert.equal(gridRow.tracks[0].kind, SIDE_V2_GRID_TRACK_KIND.fr, 'track kind fr 3');
  assert.equal(gridRow.tracks[0].value, 1, 'fr value 1');
  assert.equal(gridRow.tracks[1].value, 1, 'second fr value 1');
  assert.equal(gridRow.flags, SIDE_V2_GRID_FLAG.explicit, 'explicit extension payload flag 1');
  assert.equal(gridRow.autoColumns.length, 1, 'autoColumns list');
  assert.equal(gridRow.autoColumns[0].kind, SIDE_V2_GRID_TRACK_KIND.length, 'autoColumns length kind 2');
  assert.equal(gridRow.autoColumns[0].unit, SIDE_V2_UNIT.px, 'autoColumns px unit 1');
  assert.equal(gridRow.autoColumns[0].value, 40, 'autoColumns 40px');
  assert.equal(gridRow.autoRows[0].value, 20, 'autoRows 20px');
  assert.equal(gridRow.autoRows[0].unit, SIDE_V2_UNIT.px, 'autoRows px unit');

  // table fixture: display table word 9, width 100% (percent unit 2 + value 100),
  // tableStyles row codes and px border-spacing.
  const table = emitOne({
    selector: '.table',
    declarations: {
      display: 'table',
      'table-layout': 'fixed',
      'border-collapse': 'collapse',
      'border-spacing': '4px 8px',
      'caption-side': 'bottom',
      'empty-cells': 'hide',
      width: '100%',
    },
  });
  assert.equal(table.error, 0);
  assert.equal(table.words[STYLE_V2_WORD.DISPLAY], STYLE_V2_ENUM.display.table, 'display table word 1 = 9');
  assert.equal(table.words[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE], STYLE_V2_REV1_DISPLAY_OVERRIDE.table, 'displayOverride table code 9');
  assert.equal(table.words[STYLE_V2_WORD.WIDTH_UNIT], STYLE_V2_UNIT.percent, 'width 100% percent unit 2');
  assertF32Word(table.words, STYLE_V2_WORD.WIDTH_VALUE, 100, 'width 100%');
  assert.equal(table.words[SIDE_TABLE_REF_WORD.tableStyles], 1, 'word 118 tableStyles ref 1');
  const tableRow = table.side.tableStyles[0];
  assert.equal(tableRow.tableLayout, SIDE_V2_TABLE_LAYOUT.fixed, 'table-layout fixed 2');
  assert.equal(tableRow.borderCollapse, SIDE_V2_BORDER_COLLAPSE.collapse, 'border-collapse collapse 2');
  assert.deepEqual(tableRow.borderSpacingX, { value: 4, unit: SIDE_V2_UNIT.px }, 'border-spacing x 4px');
  assert.deepEqual(tableRow.borderSpacingY, { value: 8, unit: SIDE_V2_UNIT.px }, 'border-spacing y 8px');
  assert.equal(tableRow.borderSpacingCount, 2, 'two-value border-spacing count 2');
  assert.equal(tableRow.captionSide, SIDE_V2_CAPTION_SIDE.bottom, 'caption-side bottom 2');
  assert.equal(tableRow.emptyCells, SIDE_V2_EMPTY_CELLS.hide, 'empty-cells hide 2');

  // textExtras fixture: text stroke, tabular-nums bit 16, italic 2, nowrap 2,
  // break-all 2, anywhere 3, font family interned, flex-basis 20% in words 63/64.
  const extras = emitOne({
    selector: '.extras',
    declarations: {
      '-webkit-text-stroke': '1px #ff0000',
      'font-variant-numeric': 'tabular-nums',
      'font-style': 'italic',
      'white-space': 'nowrap',
      'word-break': 'break-all',
      'overflow-wrap': 'anywhere',
      'font-family': '"Test Font", monospace',
      'flex-basis': '20%',
      'flex-grow': '1',
      'flex-shrink': '0',
    },
  });
  assert.equal(extras.error, 0);
  assert.equal(extras.words[SIDE_TABLE_REF_WORD.textExtras], 1, 'word 117 textExtras ref 1');
  const textRow = extras.side.textExtras[0];
  assert.equal(textRow.hasTextStroke, true, 'text stroke present');
  assert.equal(textRow.textStrokeWidth, 1, 'text stroke width 1px');
  assert.deepEqual(textRow.textStrokeColor, [1, 0, 0, 1], 'text stroke color red');
  assert.equal(textRow.hasTextFillColor, false, 'no text fill color');
  assert.equal(textRow.fontVariantNumericMask, SIDE_V2_FONT_VARIANT_NUMERIC_BITS.tabularNums, 'tabular-nums bit 16');
  assert.equal(textRow.fontVariantNumericMask, 16);
  assert.equal(textRow.fontFamilyId, 1, 'font family interned id 1');
  assert.equal(textRow.fontStyle, SIDE_V2_FONT_STYLE.italic, 'font-style italic code 2');
  assert.equal(textRow.whiteSpace, SIDE_V2_WHITE_SPACE.nowrap, 'white-space nowrap code 2');
  assert.equal(textRow.wordBreak, SIDE_V2_WORD_BREAK.breakAll, 'word-break break-all code 2');
  assert.equal(textRow.overflowWrap, SIDE_V2_OVERFLOW_WRAP.anywhere, 'overflow-wrap anywhere code 3');
  assert.deepEqual(extras.side.fontFamilies, ['"Test Font", monospace'], 'fontFamilies pool holds the declared family list');
  // flex words: grow 1 (kind 1 + 1.0), shrink 0 (kind 1 + 0.0), basis 20% (unit 2 + 20).
  assert.equal(extras.words[STYLE_V2_WORD.FLEX_GROW_KIND], 1, 'flex-grow kind');
  assert.equal(extras.words[STYLE_V2_WORD.FLEX_GROW_VALUE], f32Bits(1), 'flex-grow 1');
  assert.equal(extras.words[STYLE_V2_WORD.FLEX_SHRINK_VALUE], f32Bits(0), 'flex-shrink 0');
  assert.equal(extras.words[STYLE_V2_WORD.FLEX_BASIS_UNIT], STYLE_V2_UNIT.percent, 'flex-basis 20% percent unit 2');
  assertF32Word(extras.words, STYLE_V2_WORD.FLEX_BASIS_VALUE, 20, 'flex-basis 20%');

  // object-fit: cover (3) + object-position: 25% 75% -> word 119 images row 1.
  const obj = emitOne({
    selector: '.obj',
    declarations: { 'object-fit': 'cover', 'object-position': '25% 75%' },
  });
  assert.equal(obj.error, 0);
  assert.equal(obj.words[SIDE_TABLE_REF_WORD.images], 1, 'word 119 images ref 1 (paint-relevant object-fit/position)');
  const imageRow = obj.side.images[0];
  assert.equal(imageRow.resourceId, 0, 'no image url resource');
  assert.equal(imageRow.intrinsicWidth, 0, 'intrinsic width 0');
  assert.equal(imageRow.intrinsicHeight, 0, 'intrinsic height 0');
  assert.equal(imageRow.objectFit, SIDE_V2_OBJECT_FIT.cover, 'object-fit cover code 3');
  assert.equal(imageRow.objectPositionX.kind, SIDE_V2_AXIS_KIND.length, 'object-position x length axis 2');
  assert.equal(imageRow.objectPositionX.value, 25, 'object-position x 25%');
  assert.equal(imageRow.objectPositionX.unit, SIDE_V2_UNIT.percent, 'object-position x percent');
  assert.equal(imageRow.objectPositionY.value, 75, 'object-position y 75%');
});

// ---------------------------------------------------------------------------
// Color pipeline (words 89..100) through kernel color parsing
// ---------------------------------------------------------------------------

test('KT05 kernel color functions emit CSS-spec RGBA in paint words (hsl, hwb, srgb, srgb-linear, color-mix, currentcolor, invalid)', () => {
  const hsl = emitOne({ selector: '.hsl', declarations: { color: 'hsl(120 100% 50%)', 'background-color': 'hsla(240, 100%, 50%, 0.25)' } });
  assert.equal(hsl.error, 0);
  assertF32Word(hsl.words, STYLE_V2_PAINT_WORD.COLOR_R, 0, 'hsl(120 100% 50%) r = 0');
  assertF32Word(hsl.words, STYLE_V2_PAINT_WORD.COLOR_G, 1, 'hsl(120 100% 50%) g = 1');
  assertF32Word(hsl.words, STYLE_V2_PAINT_WORD.COLOR_B, 0, 'hsl(120 100% 50%) b = 0');
  assertF32Word(hsl.words, STYLE_V2_PAINT_WORD.COLOR_A, 1, 'hsl alpha 1');
  assertF32Word(hsl.words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R, 0, 'hsla(240 100% 50%) r = 0');
  assertF32Word(hsl.words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G, 0, 'hsla(240 100% 50%) g = 0');
  assertF32Word(hsl.words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B, 1, 'hsla(240 100% 50%) b = 1');
  assertF32Word(hsl.words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A, 0.25, 'hsla alpha 0.25');

  // hwb(30 20% 10%): pure hue 30deg = (1, 0.5, 0); whiteness 0.2 + blackness 0.1
  // scale the channel by 1 - 0.2 - 0.1 = 0.7 and add 0.2 -> (0.9, 0.55, 0.2).
  const hwb = emitOne({ selector: '.hwb', declarations: { color: 'hwb(30 20% 10%)', 'border-color': 'hwb(0 20% 30%)' } });
  assert.equal(hwb.error, 0);
  assertF32Word(hwb.words, STYLE_V2_PAINT_WORD.COLOR_R, 0.9, 'hwb(30 20% 10%) r = 0.9');
  assertF32Word(hwb.words, STYLE_V2_PAINT_WORD.COLOR_G, 0.55, 'hwb(30 20% 10%) g = 0.55');
  assertF32Word(hwb.words, STYLE_V2_PAINT_WORD.COLOR_B, 0.2, 'hwb(30 20% 10%) b = 0.2');
  // hwb(0 20% 30%): red hue (1, 0, 0) * 0.5 + 0.2 = (0.7, 0.2, 0.2).
  assertF32Word(hwb.words, STYLE_V2_PAINT_WORD.BORDER_COLOR_R, 0.7, 'hwb(0 20% 30%) r = 0.7');
  assertF32Word(hwb.words, STYLE_V2_PAINT_WORD.BORDER_COLOR_G, 0.2, 'hwb(0 20% 30%) g = 0.2');
  assertF32Word(hwb.words, STYLE_V2_PAINT_WORD.BORDER_COLOR_B, 0.2, 'hwb(0 20% 30%) b = 0.2');

  // color(srgb 1 0.5 0) is already sRGB; color(srgb-linear 0.5 0.25 0)
  // converts linear -> sRGB: f(0.5) = 0.7353569, f(0.25) = 0.5370987, f(0) = 0.
  const srgb = emitOne({
    selector: '.srgb',
    declarations: { color: 'color(srgb 1 0.5 0)', 'background-color': 'color(srgb-linear 0.5 0.25 0)' },
  });
  assert.equal(srgb.error, 0);
  assertF32Word(srgb.words, STYLE_V2_PAINT_WORD.COLOR_R, 1, 'color(srgb 1 0.5 0) r = 1');
  assertF32Word(srgb.words, STYLE_V2_PAINT_WORD.COLOR_G, 0.5, 'color(srgb 1 0.5 0) g = 0.5');
  assertF32Word(srgb.words, STYLE_V2_PAINT_WORD.COLOR_B, 0, 'color(srgb 1 0.5 0) b = 0');
  assertF32Word(srgb.words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R, 0.7353569865226746, 'srgb-linear 0.5 -> 0.7353569');
  assertF32Word(srgb.words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G, 0.5370987057685852, 'srgb-linear 0.25 -> 0.5370987');
  assertF32Word(srgb.words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B, 0, 'srgb-linear 0 -> 0');

  // color-mix(in srgb, red 50%, blue) = (0.5, 0, 0.5);
  // color-mix(in srgb, red, blue 25%) = red 75% + blue 25% = (0.75, 0, 0.25).
  const mix = emitOne({
    selector: '.mix',
    declarations: { color: 'color-mix(in srgb, red 50%, blue)', 'background-color': 'color-mix(in srgb, red, blue 25%)' },
  });
  assert.equal(mix.error, 0);
  assertF32Word(mix.words, STYLE_V2_PAINT_WORD.COLOR_R, 0.5, 'mix 50/50 r = 0.5');
  assertF32Word(mix.words, STYLE_V2_PAINT_WORD.COLOR_G, 0, 'mix 50/50 g = 0');
  assertF32Word(mix.words, STYLE_V2_PAINT_WORD.COLOR_B, 0.5, 'mix 50/50 b = 0.5');
  assertF32Word(mix.words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R, 0.75, 'mix 75/25 r = 0.75');
  assertF32Word(mix.words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B, 0.25, 'mix 75/25 b = 0.25');

  // currentcolor resolves against the element's own color: #336699 is
  // (0.2, 0.4, 0.6); color-mix(in srgb, currentcolor 25%, white) =
  // 0.25 * (0.2, 0.4, 0.6) + 0.75 * 1 = (0.8, 0.85, 0.9).
  const current = emitOne({
    selector: '.cur',
    declarations: { color: '#336699', 'background-color': 'color-mix(in srgb, currentcolor 25%, white)' },
  });
  assert.equal(current.error, 0);
  assertF32Word(current.words, STYLE_V2_PAINT_WORD.COLOR_R, 0.2, '#336699 r = 0.2');
  assertF32Word(current.words, STYLE_V2_PAINT_WORD.COLOR_G, 0.4, '#336699 g = 0.4');
  assertF32Word(current.words, STYLE_V2_PAINT_WORD.COLOR_B, 0.6, '#336699 b = 0.6');
  assertF32Word(current.words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R, 0.8, 'currentcolor 25% + white r = 0.8');
  assertF32Word(current.words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G, 0.85, 'currentcolor 25% + white g = 0.85');
  assertF32Word(current.words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B, 0.9, 'currentcolor 25% + white b = 0.9');

  // Invalid color function is dropped (JS drop parity, error 0): initial
  // color black alpha 1, transparent background alpha 0.
  const bad = emitOne({ selector: '.bad', declarations: { color: 'hsl(bogus)' } });
  assert.equal(bad.error, 0, 'invalid hsl() keeps row error 0 (drop parity)');
  assertF32Word(bad.words, STYLE_V2_PAINT_WORD.COLOR_R, 0, 'invalid color falls back to initial black r');
  assertF32Word(bad.words, STYLE_V2_PAINT_WORD.COLOR_G, 0, 'invalid color falls back to initial black g');
  assertF32Word(bad.words, STYLE_V2_PAINT_WORD.COLOR_B, 0, 'invalid color falls back to initial black b');
  assertF32Word(bad.words, STYLE_V2_PAINT_WORD.COLOR_A, 1, 'initial color alpha 1');
  assertF32Word(bad.words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A, 0, 'initial background transparent alpha 0');
});

// ---------------------------------------------------------------------------
// Adapter + facade cross-checks (kernel paths only, no JS resolver/emitter)
// ---------------------------------------------------------------------------

test('KT05 style-core-adapter and kernel-resolver facade emit the same 128-word rows and UST1 side tables as direct kernel calls', () => {
  const rules = [
    {
      selector: '.box',
      declarations: {
        display: 'flex',
        width: '250px',
        color: '#112233',
        transform: 'rotate(30deg)',
        'background-image': 'linear-gradient(90deg, #ff0000, #00ff00)',
        'box-shadow': '2px 3px 4px rgba(0, 0, 0, 0.5)',
        'font-family': '"Test Font", monospace',
      },
    },
    { selector: '.bad', declarations: { width: 'env(no-such-var)' } },
  ];
  const rulesBytes = rulesToApr1(rules);
  const root = doc([el('div', { className: 'box' }), el('div', { className: 'bad' })]);
  const tree = encodeFixtureTree(root, 1);

  // Direct wasm run is the reference for the adapter/facade outputs.
  const direct = runStyleSession(freshExports(), rulesBytes, tree);
  assert.equal(direct.status, 0, 'direct resolve status');
  assert.equal(direct.nodeCount, 3, 'document + two elements');
  assert.equal(direct.errors[1], 0, 'box resolves cleanly');
  assert.equal(direct.errors[2], STYLE_KERNEL_ROW_ERROR.UNSUPPORTED, 'unresolvable env() fails closed with row error 2');

  const adapter2 = createStyleCoreAdapter({ core: (() => { const e = freshExports(); return { exports: e, memory: e.memory }; })() });
  assert.equal(adapter2.mode, 'unified-core', 'adapter mode unified-core');
  assert.equal(adapter2.coreAbiVersion, 5, 'adapter core ABI 5');
  assert.equal(adapter2.capabilities >>> 0, STYLE_CORE_KNOWN_CAPABILITIES_V5, 'adapter capabilities 0x7ffffffe');
  assert.equal(adapter2.hasCapability(STYLE_CORE_CAPABILITY.STYLE), true, 'adapter advertises style namespace capability');
  assert.equal(adapter2.selectorParseAvailable, true, 'dist carries the selector-parse surface');
  const adapterOut = adapter2.resolve({ rules: rulesBytes, tree, allowNodeErrors: true });
  assert.equal(adapterOut.status, 0, 'adapter resolve status');
  assert.equal(adapterOut.nodeCount, direct.nodeCount, 'adapter node count matches direct run');
  assert.deepEqual(Array.from(adapterOut.errors), Array.from(direct.errors), 'adapter per-row error codes match direct run');
  assert.deepEqual(adapterOut.sideRowCounts, direct.sideRowCounts, 'adapter side row counts match direct run');
  assert.deepEqual(Array.from(adapterOut.sideBytes), Array.from(direct.sideBytes), 'adapter UST1 side bytes match direct run');
  for (let i = 0; i < direct.nodeCount; i += 1) {
    assert.ok(adapterOut.records[i] instanceof Uint32Array, `adapter row ${i} is a Uint32Array`);
    assert.equal(adapterOut.records[i].length, 128, `adapter row ${i} has 128 words`);
    assert.deepEqual(Array.from(adapterOut.records[i]), Array.from(direct.records[i]), `adapter row ${i} equals direct kernel row`);
    assert.equal(getStyleCoreRowIndex(adapterOut.records[i]), i, `adapter row ${i} carries its 0-based kernel node index`);
  }
  // Adapter-side nodeErrors are typed descriptions of the failing row.
  assert.equal(adapterOut.nodeErrors.length, 1, 'one typed node error');
  assert.equal(adapterOut.nodeErrors[0].nodeIndex, 2, 'node error points at the env() node');
  assert.equal(adapterOut.nodeErrors[0].code, STYLE_CORE_NODE_ERROR.UNSUPPORTED, 'node error code UNSUPPORTED 2');
  assert.equal(adapterOut.nodeErrors[0].errorCode, STYLE_CORE_ADAPTER_ERROR.NODE_UNSUPPORTED, 'typed adapter error code');
  // The failing row is fully zeroed (never a silent partial record).
  assert.ok(adapterOut.records[2].every((word) => word === 0), 'error row must be zeroed');

  // UST1 side-table stream header facts (magic, version, table count).
  assert.equal(String.fromCharCode(...adapterOut.sideBytes.slice(0, 4)), STYLE_KERNEL_UST1_MAGIC, 'UST1 magic');
  const sideView = new DataView(adapterOut.sideBytes.buffer, adapterOut.sideBytes.byteOffset, adapterOut.sideBytes.byteLength);
  assert.equal(sideView.getUint32(4, true), STYLE_KERNEL_UST1_VERSION, 'UST1 version 1');
  assert.equal(sideView.getUint32(28, true), SIDE_TABLE_KIND.length, 'UST1 table count 12');

  // The decoded side tables must carry the four live rows the box interned.
  const decoded = decodeSideTables(adapterOut.sideBytes);
  assert.equal(decoded.gradients.length, 1, 'one gradients row');
  assert.equal(decoded.shadows.length, 1, 'one shadows row');
  assert.equal(decoded.transforms.length, 1, 'one transforms row');
  assert.equal(decoded.backgroundLayers.length, 1, 'one backgroundLayers row');
  assert.equal(decoded.textExtras.length, 1, 'one textExtras row');
  assert.deepEqual(decoded.fontFamilies, ['"Test Font", monospace'], 'font family pool');
  assert.equal(decoded.transforms[0].matrix[0] > 0.86 && decoded.transforms[0].matrix[0] < 0.87, true, 'rotate 30deg matrix a ~= cos 30');

  // Kernel-resolver facade over the same core: same rows, same side tables.
  const facade = createStyleKernelResolver({
    core: (() => { const e = freshExports(); return { exports: e, memory: e.memory }; })(),
    precompiledRules: rulesBytes,
    includeBaseHideRules: false,
    allowNodeErrors: true,
  });
  assert.equal(facade.mode, 'unified-core', 'facade mode unified-core');
  assert.equal(facade.report().kernelKind, 'adapter', 'facade kernelKind adapter');
  assert.equal(facade.report().schemaRev, 3, 'facade negotiates AST1 schema rev 3 with dist');
  assert.equal(facade.report().hasKernelContent, true, 'dist exposes the SCT1 content table');
  const facadeOut = facade.resolveTree(root, { viewport: VIEWPORT, allowNodeErrors: true });
  assert.equal(facadeOut.nodeCount, direct.nodeCount, 'facade node count');
  assert.equal(facadeOut.nodeErrors.length, 1, 'facade reports one typed node error');
  assert.equal(facadeOut.nodeErrors[0].code, STYLE_KERNEL_ROW_ERROR.UNSUPPORTED, 'facade node error code 2');
  assert.equal(facadeOut.nodeErrors[0].errorCode, STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED, 'facade typed error code');
  const elements = collectTreeEntries(root, { pseudoElements: [] }).entries.filter((entry) => entry.isElement);
  const facadeBoxRow = facade.getStyleRecordV2(elements[0].node);
  assert.ok(facadeBoxRow instanceof Uint32Array, 'facade row is a Uint32Array');
  assert.equal(facadeBoxRow.length, 128, 'facade row has 128 words');
  assert.equal(facadeBoxRow[STYLE_V2_WORD.DISPLAY], STYLE_V2_ENUM.display.flex, 'facade row display flex 5');
  assert.equal(facadeBoxRow[STYLE_V2_WORD.WIDTH_UNIT], STYLE_V2_UNIT.px, 'facade row width px unit');
  assertF32Word(facadeBoxRow, STYLE_V2_WORD.WIDTH_VALUE, 250, 'facade row width 250px');
  assertF32Word(facadeBoxRow, STYLE_V2_PAINT_WORD.COLOR_R, 0x11 / 255, 'facade row color r');
  assert.equal(facade.getStyleRecordV2(elements[1].node), null, 'failing node has no v2 row');
  const facadeError = facade.getStyleRecordV2Error(elements[1].node);
  assert.equal(facadeError.code, STYLE_KERNEL_ROW_ERROR.UNSUPPORTED, 'facade getStyleRecordV2Error code 2');
  assert.equal(facadeError.name, 'UNSUPPORTED', 'facade error name');
  const facadeSide = facade.getStyleRecordV2SideTables();
  assert.deepEqual(
    Object.keys(facadeSide).filter((key) => Array.isArray(facadeSide[key])),
    [...SIDE_TABLE_KIND, 'resources', 'fontFamilies', 'keyframes', 'properties'],
    'facade side tables carry the 12 typed tables + 4 string pools',
  );
  assert.equal(facadeSide.gradients.length, decoded.gradients.length, 'facade gradients row count');
  assert.equal(facadeSide.transforms.length, decoded.transforms.length, 'facade transforms row count');
  assert.deepEqual(facadeSide.fontFamilies, decoded.fontFamilies, 'facade font family pool');
  assert.equal(facade.getRootFontSize(elements[0].node), 16, 'facade root font size 16');
  // Facade method parity with the adapter row: byte-identical 128 words.
  assert.deepEqual(Array.from(facadeBoxRow), Array.from(adapterOut.records[1]), 'facade row equals adapter row word for word');

  facade.dispose();
  adapter2.dispose();
  assert.equal(adapter2.dispose(), false, 'second adapter dispose is a no-op false');
});

test('KT05 kernel selector parser + value/inline core adapters operate on the committed core without JS fallbacks', () => {
  // Kernel selector parser: parses a complex selector into the AST shape and
  // reports specificity [0, 2, 0] for `.a > .b` (two class selectors).
  const exports = freshExports();
  const adapter = createStyleCoreAdapter({ core: { exports, memory: exports.memory } });
  const parsed = adapter.parseSelector('.box > .child:hover');
  assert.equal(parsed.ok, true, 'kernel selector parse ok');
  assert.equal(parsed.status, 0, 'selector parse status 0');
  assert.equal(parsed.dialect, 'style', 'style dialect');
  assert.equal(parsed.ast.kind, 'list', 'selector list AST');
  assert.equal(parsed.ast.selectors.length, 1, 'one selector');
  const specificity = parsed.ast.specificity;
  assert.deepEqual(specificity, [0, 3, 0], 'specificity of .box > .child:hover = (0,3,0)');
  // A syntactically invalid selector fails closed with a typed error.
  assert.throws(
    () => adapter.parseSelector('.box >'),
    (err) => err instanceof Error && err.name === 'SelectorError',
    'invalid selector must throw SelectorError',
  );

  // Value core adapter bound through the module-level provider (try/finally
  // restore): color + length + filter parses go through the Rust value kernel.
  const previousValueProvider = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider({ exports, memory: exports.memory });
    const valueAdapter = resolveValueCoreAdapter();
    assert.ok(valueAdapter, 'value core adapter resolves from the bound provider');
    const color = valueAdapter.parseColor('#112233');
    assert.deepEqual(
      [color.r, color.g, color.b, color.a],
      [0x11 / 255, 0x22 / 255, 0x33 / 255, 1].map((n) => Math.fround(n)),
      'value adapter parseColor #112233 f32 channels',
    );
    assert.equal(valueAdapter.parseColor('bogus'), null, 'invalid color fails closed to null');
    assert.deepEqual(
      valueAdapter.parseLength('1.5rem', { parentFontSize: 16, rootFontSize: 16, viewport: VIEWPORT }),
      { value: 1.5, unit: 'rem' },
      'parseLength keeps the rem unit symbolically',
    );
    assert.equal(
      valueAdapter.parseLength('bogus', { parentFontSize: 16, rootFontSize: 16, viewport: VIEWPORT }),
      null,
      'invalid length fails closed to null',
    );
    const filters = valueAdapter.parseFilterList('blur(2px) brightness(120%)', {
      lengthCtx: { parentFontSize: 16, rootFontSize: 16, viewport: VIEWPORT },
    });
    assert.equal(filters.length, 2, 'two filter steps');
    assert.equal(filters[0].type, 'blur', 'first step blur');
    assert.equal(filters[0].value, 2, 'blur 2px');
    assert.equal(filters[1].type, 'brightness', 'second step brightness');
    assertClose(filters[1].value, 1.2, 'brightness 120% -> 1.2');
  } finally {
    setValueCoreAdapterProvider(previousValueProvider);
  }
  assert.equal(getValueCoreAdapterProvider(), previousValueProvider, 'value core provider restored');

  // Inline core adapter bound through the module-level provider (try/finally
  // restore): shorthand expansion and longhand validation run in Rust.
  const previousInlineProvider = getInlineCoreAdapterProvider();
  try {
    setInlineCoreAdapterProvider({ exports, memory: exports.memory });
    const inlineAdapter = resolveInlineCoreAdapter();
    assert.ok(inlineAdapter, 'inline core adapter resolves from the bound provider');
    assert.deepEqual(
      inlineAdapter.parseCssText('padding: 1em 2% 3px 4vw'),
      [
        ['paddingTop', '1em', ''],
        ['paddingRight', '2%', ''],
        ['paddingBottom', '3px', ''],
        ['paddingLeft', '4vw', ''],
      ],
      'padding shorthand expands into four longhands in TRBL order',
    );
    const expanded = inlineAdapter.expandNewProperty('margin', '10px 20px 30px 40px');
    assert.equal(expanded.invalid, false, 'margin shorthand expands cleanly');
    assert.deepEqual(
      expanded.entries,
      [
        ['marginTop', '10px', ''],
        ['marginRight', '20px', ''],
        ['marginBottom', '30px', ''],
        ['marginLeft', '40px', ''],
      ],
      'margin shorthand TRBL expansion',
    );
    assert.equal(inlineAdapter.validateLonghand('color', '#112233'), true, 'valid color longhand accepted');
    assert.equal(inlineAdapter.validateLonghand('color', 'bogus'), false, 'invalid color longhand rejected');
  } finally {
    setInlineCoreAdapterProvider(previousInlineProvider);
  }
  assert.equal(getInlineCoreAdapterProvider(), previousInlineProvider, 'inline core provider restored');

  adapter.dispose();
});

// ---------------------------------------------------------------------------
// Negative / fail-closed cases
// ---------------------------------------------------------------------------

/** Build an injectable exports wrapper: wasm exports are non-writable, so overrides live on a plain copy. */
function wrapExports(baseExports, overrides = {}) {
  const wrapped = { ...baseExports, memory: baseExports.memory, ...overrides };
  return { exports: wrapped, memory: baseExports.memory };
}

test('KT05 negative: invalid APR1/tree bytes, bad handles, out-of-bounds and missing registrations fail closed with typed statuses', () => {
  // Direct kernel ABI statuses (no silent success anywhere).
  const exports = freshExports();
  const rulesBytes = rulesToApr1([{ selector: '.ok', declarations: { color: '#00ff00' } }]);
  const treeBytes = encodeFixtureTree(doc([el('div', { className: 'ok' })]), 1);
  const session = exports.air_style_session_new();
  try {
    const memBytes = exports.memory.buffer.byteLength;
    // 11 = out-of-bounds ptr/len; 10 = bad session handle.
    assert.equal(exports.air_style_register_rules(session, memBytes + 16, 8) >>> 0, STYLE_CORE_STATUS.OUT_OF_BOUNDS, 'register_rules OOB -> 11');
    assert.equal(exports.air_style_register_rules(session, 0xfffffff0, 64) >>> 0, STYLE_CORE_STATUS.OUT_OF_BOUNDS, 'register_rules u32 overflow -> 11');
    assert.equal(exports.air_style_register_rules(session, memBytes - 2, 4) >>> 0, STYLE_CORE_STATUS.OUT_OF_BOUNDS, 'register_rules crossing memory end -> 11');
    assert.equal(exports.air_style_set_tree(session, memBytes, 1) >>> 0, STYLE_CORE_STATUS.OUT_OF_BOUNDS, 'set_tree OOB -> 11');
    assert.equal(exports.air_style_register_rules(0, 1024, 8) >>> 0, STYLE_CORE_STATUS.BAD_HANDLE, 'register_rules bad handle -> 10');
    assert.equal(exports.air_style_set_tree(0, 1024, 8) >>> 0, STYLE_CORE_STATUS.BAD_HANDLE, 'set_tree bad handle -> 10');
    assert.equal(exports.air_style_resolve(0) >>> 0, STYLE_CORE_STATUS.BAD_HANDLE, 'resolve bad handle -> 10');
    // 20 = rules not set; 21 = tree not set.
    assert.equal(exports.air_style_resolve(session) >>> 0, STYLE_CORE_STATUS.RULES_NOT_SET, 'resolve without rules -> 20');
    const rulesPtr = exports.air_style_input_ensure(rulesBytes.length) >>> 0;
    new Uint8Array(exports.memory.buffer, rulesPtr, rulesBytes.length).set(rulesBytes);
    assert.equal(exports.air_style_register_rules(session, rulesPtr, rulesBytes.length) >>> 0, 0, 'valid rules register with status 0');
    assert.equal(exports.air_style_resolve(session) >>> 0, STYLE_CORE_STATUS.TREE_NOT_SET, 'resolve without tree -> 21');
    // Bad tree magic -> 100 + TREE_ERR_MAGIC(1) = 101.
    const badTree = treeBytes.slice();
    badTree[0] = 0x58;
    const treePtr = exports.air_style_input_ensure(badTree.length) >>> 0;
    new Uint8Array(exports.memory.buffer, treePtr, badTree.length).set(badTree);
    assert.equal(exports.air_style_set_tree(session, treePtr, badTree.length) >>> 0, 101, 'bad AST1 magic -> 101');
    // Bad APR1 magic -> status 2.
    const badRules = rulesBytes.slice();
    badRules[0] = 0x58;
    const badPtr = exports.air_style_input_ensure(badRules.length) >>> 0;
    new Uint8Array(exports.memory.buffer, badPtr, badRules.length).set(badRules);
    assert.equal(exports.air_style_register_rules(session, badPtr, badRules.length) >>> 0, 2, 'bad APR1 magic -> status 2');
    // Input arena cap: over 64 MiB returns pointer 0 (allocation refused).
    assert.equal(exports.air_style_input_ensure(64 * 1024 * 1024 + 1) >>> 0, 0, 'input_ensure over 64 MiB cap returns 0');
    // Unknown side-table kind reports 0 rows rather than garbage.
    assert.equal(exports.air_style_side_row_count(session, SIDE_TABLE_KIND.length + 3) >>> 0, 0, 'unknown side row kind -> 0');
  } finally {
    exports.air_style_session_free(session);
  }

  // Adapter rejects the same broken bytes with typed StyleCoreAdapterError.
  const adapter = createStyleCoreAdapter({ core: (() => { const e = freshExports(); return { exports: e, memory: e.memory }; })() });
  try {
    const badApr1 = rulesBytes.slice();
    badApr1[0] = 0x58;
    assert.throws(
      () => adapter.resolve({ rules: badApr1, tree: treeBytes, allowNodeErrors: true }),
      (err) => err instanceof StyleCoreAdapterError
        && err.code === STYLE_CORE_ADAPTER_ERROR.APR1_REJECTED
        && err.status === 2
        && err.details.apr1Name === 'BAD_MAGIC',
      'adapter maps bad APR1 magic to APR1_REJECTED status 2',
    );
    const badAst1 = treeBytes.slice();
    badAst1[0] = 0x58;
    assert.throws(
      () => adapter.resolve({ rules: rulesBytes, tree: badAst1, allowNodeErrors: true }),
      (err) => err instanceof StyleCoreAdapterError
        && err.code === STYLE_CORE_ADAPTER_ERROR.TREE_REJECTED
        && err.status === 101
        && err.details.treeName === 'MAGIC',
      'adapter maps bad AST1 magic to TREE_REJECTED status 101',
    );
    assert.throws(
      () => adapter.resolve({ rules: rulesBytes }),
      (err) => err instanceof StyleCoreAdapterError && err.code === STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      'missing tree bytes -> INVALID_OPTIONS',
    );
    assert.throws(
      () => adapter.resolve({ rules: 'not-bytes', tree: treeBytes }),
      (err) => err instanceof StyleCoreAdapterError && err.code === STYLE_CORE_ADAPTER_ERROR.INVALID_BYTES,
      'non-bytes rules -> INVALID_BYTES',
    );
    const freshSession = adapter.createSession();
    try {
      assert.throws(
        () => freshSession.resolve(),
        (err) => err instanceof StyleCoreAdapterError && err.code === STYLE_CORE_ADAPTER_ERROR.RULES_NOT_SET && err.status === 20,
        'session resolve before registerRules -> RULES_NOT_SET 20',
      );
    } finally {
      freshSession.dispose();
    }
  } finally {
    adapter.dispose();
  }

  // Row-error policy: without allowNodeErrors the adapter throws the typed
  // node error instead of returning a silent zero row.
  const strictAdapter = createStyleCoreAdapter({ core: (() => { const e = freshExports(); return { exports: e, memory: e.memory }; })() });
  try {
    const envRules = rulesToApr1([{ selector: '.bad', declarations: { width: 'env(no-such-var)' } }]);
    const envTree = encodeFixtureTree(doc([el('div', { className: 'bad' })]), 1);
    assert.throws(
      () => strictAdapter.resolve({ rules: envRules, tree: envTree }),
      (err) => err instanceof StyleCoreAdapterError
        && err.code === STYLE_CORE_ADAPTER_ERROR.NODE_UNSUPPORTED
        && err.rowErrorCode === STYLE_CORE_NODE_ERROR.UNSUPPORTED,
      'adapter resolve without allowNodeErrors throws NODE_UNSUPPORTED',
    );
  } finally {
    strictAdapter.dispose();
  }
});

test('KT05 negative: fault-injected export wrappers fail closed (typed errors, never silent success)', () => {
  const rulesBytes = rulesToApr1([{ selector: '.ok', declarations: { color: '#00ff00', width: '10px' } }]);
  const treeBytes = encodeFixtureTree(doc([el('div', { className: 'ok' })]), 1);
  const realExports = freshExports();

  // Baseline: the untouched wrapper (plain copy + shared memory) works.
  const okAdapter = createStyleCoreAdapter(wrapExports(realExports));
  const okOut = okAdapter.resolve({ rules: rulesBytes, tree: treeBytes });
  assert.equal(okOut.status, 0, 'wrapper over real exports resolves');
  assert.equal(okOut.nodeCount, 2, 'wrapper node count');
  okAdapter.dispose();

  const expectAdapterError = (label, options, expectedCode) => {
    assert.throws(
      () => createStyleCoreAdapter(options),
      (err) => {
        assert.ok(err instanceof StyleCoreAdapterError, `${label}: expected StyleCoreAdapterError, got ${err && err.name}`);
        assert.equal(err.code, expectedCode, `${label}: error code`);
        return true;
      },
      label,
    );
  };

  // ABI version mismatch fails at construction.
  expectAdapterError(
    'style ABI version 2',
    wrapExports(realExports, { air_style_abi_version: () => 2 }),
    STYLE_CORE_ADAPTER_ERROR.ABI_VERSION_MISMATCH,
  );
  // Unified-core ABI version must be 5.
  expectAdapterError(
    'core ABI version 4',
    wrapExports(realExports, { air_core_abi_version: () => 4 }),
    STYLE_CORE_ADAPTER_ERROR.CORE_ABI_VERSION_MISMATCH,
  );
  // Capabilities without the style namespace bit fail closed.
  expectAdapterError(
    'capabilities without style bit',
    wrapExports(realExports, { air_core_capabilities: () => (STYLE_CORE_KNOWN_CAPABILITIES_V5 & ~STYLE_CORE_CAPABILITY.STYLE) >>> 0 }),
    STYLE_CORE_ADAPTER_ERROR.CAPABILITY_UNSUPPORTED,
  );
  // Reserved capability bit 0 set fails closed.
  expectAdapterError(
    'capabilities with reserved bit',
    wrapExports(realExports, { air_core_capabilities: () => 0x7fffffff }),
    STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
  );
  // Missing required export fails at construction.
  {
    const broken = { ...realExports, memory: realExports.memory };
    delete broken.air_style_resolve;
    expectAdapterError('missing air_style_resolve', { exports: broken, memory: realExports.memory }, STYLE_CORE_ADAPTER_ERROR.MISSING_EXPORTS);
  }
  // A throwing export probe fails closed.
  expectAdapterError(
    'throwing air_style_abi_version',
    wrapExports(realExports, { air_style_abi_version: () => { throw new Error('boom'); } }),
    STYLE_CORE_ADAPTER_ERROR.ABI_PROBE_FAILED,
  );

  // Runtime fault injection: a broken session/resolve export must surface as a
  // typed error, never a silent success or a garbage row.
  const runWithFault = (label, overrides, expectedCode) => {
    const adapter = createStyleCoreAdapter(wrapExports(realExports, overrides));
    try {
      assert.throws(
        () => adapter.resolve({ rules: rulesBytes, tree: treeBytes, allowNodeErrors: true }),
        (err) => {
          assert.ok(err instanceof StyleCoreAdapterError, `${label}: expected StyleCoreAdapterError, got ${err && err.name}`);
          assert.equal(err.code, expectedCode, `${label}: error code`);
          return true;
        },
        label,
      );
    } finally {
      adapter.dispose();
    }
  };
  runWithFault('session_new returns 0', { air_style_session_new: () => 0 }, STYLE_CORE_ADAPTER_ERROR.SESSION_ALLOC_FAILED);
  runWithFault('resolve returns non-zero status 42', { air_style_resolve: () => 42 }, STYLE_CORE_ADAPTER_ERROR.RESOLVE_FAILED);
  runWithFault('register_rules returns OOB 11', { air_style_register_rules: () => 11 }, STYLE_CORE_ADAPTER_ERROR.OUT_OF_BOUNDS);
  runWithFault('set_tree returns 101', { air_style_set_tree: () => 101 }, STYLE_CORE_ADAPTER_ERROR.TREE_REJECTED);
  runWithFault('node_count returns non-integer', { air_style_node_count: () => 1.5 }, STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION);
  runWithFault('styles_ptr returns 0 with rows', { air_style_styles_ptr: () => 0 }, STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION);
  runWithFault(
    'air_style_input_ensure throws',
    { air_style_input_ensure: () => { throw new Error('arena fault'); } },
    STYLE_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED,
  );

  // Fault injection through the resolver facade: adapter errors are wrapped in
  // the typed StyleKernelResolverError with the original cause preserved.
  assert.throws(
    () => createStyleKernelResolver({
      core: (() => { const e = freshExports(); return { exports: { ...e, memory: e.memory, air_style_abi_version: () => 2 }, memory: e.memory }; })(),
      precompiledRules: rulesBytes,
      includeBaseHideRules: false,
    }),
    (err) => err instanceof StyleKernelResolverError
      && err.code === STYLE_KERNEL_RESOLVER_ERROR.KERNEL_REQUIRED
      && err.cause instanceof StyleCoreAdapterError
      && err.cause.code === STYLE_CORE_ADAPTER_ERROR.ABI_VERSION_MISMATCH,
    'facade wraps a bad style ABI as KERNEL_REQUIRED with typed cause',
  );
  {
    const e = freshExports();
    const facade = createStyleKernelResolver({
      core: { exports: { ...e, memory: e.memory, air_style_resolve: () => 42 }, memory: e.memory },
      precompiledRules: rulesBytes,
      includeBaseHideRules: false,
    });
    try {
      assert.throws(
        () => facade.resolveTree(doc([el('div', { className: 'ok' })]), { viewport: VIEWPORT }),
        (err) => err instanceof StyleKernelResolverError
          && err.code === STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED
          && err.cause instanceof StyleCoreAdapterError
          && err.cause.code === STYLE_CORE_ADAPTER_ERROR.RESOLVE_FAILED,
        'facade wraps a resolve failure as RESOLVE_FAILED with typed cause',
      );
    } finally {
      facade.dispose();
    }
  }
  // A default-policy facade throws the typed node error instead of returning a
  // zeroed row for the failing node.
  {
    const e = freshExports();
    const envRules = rulesToApr1([{ selector: '.bad', declarations: { width: 'env(no-such-var)' } }]);
    const facade = createStyleKernelResolver({
      core: { exports: e, memory: e.memory },
      precompiledRules: envRules,
      includeBaseHideRules: false,
    });
    try {
      assert.throws(
        () => facade.resolveTree(doc([el('div', { className: 'bad' })]), { viewport: VIEWPORT }),
        (err) => err instanceof StyleKernelResolverError
          && err.code === STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED
          && err.details.rowErrorCode === STYLE_KERNEL_ROW_ERROR.UNSUPPORTED,
        'facade default policy throws typed NODE_UNSUPPORTED',
      );
    } finally {
      facade.dispose();
    }
  }

  // Unsupported facade members stay fail-closed stubs (no silent shims).
  {
    const e = freshExports();
    const facade = createStyleKernelResolver({
      core: { exports: e, memory: e.memory },
      precompiledRules: rulesBytes,
      includeBaseHideRules: false,
    });
    try {
      for (const method of ['setRules', 'getBoxExtras', 'getSideTables', 'getCalcLengths']) {
        assert.throws(
          () => facade[method](),
          (err) => err instanceof StyleKernelResolverError && err.code === STYLE_KERNEL_RESOLVER_ERROR.UNSUPPORTED_METHOD,
          `${method} must fail closed with UNSUPPORTED_METHOD`,
        );
      }
      facade.dispose();
      assert.throws(
        () => facade.resolveTree(doc([el('div', { className: 'ok' })]), { viewport: VIEWPORT }),
        (err) => err instanceof StyleKernelResolverError && err.code === STYLE_KERNEL_RESOLVER_ERROR.DISPOSED,
        'disposed facade fails closed with DISPOSED',
      );
    } finally {
      if (!facade.report().disposed) facade.dispose();
    }
  }

  // Disposed adapter fails closed on every entry point.
  {
    const e = freshExports();
    const adapter = createStyleCoreAdapter({ core: { exports: e, memory: e.memory } });
    const live = adapter.createSession();
    try {
      assert.throws(
        () => adapter.dispose(),
        (err) => err instanceof StyleCoreAdapterError && err.code === STYLE_CORE_ADAPTER_ERROR.LIVE_SESSIONS,
        'dispose with a live session fails closed',
      );
    } finally {
      live.dispose();
    }
    assert.equal(adapter.dispose(), true, 'dispose succeeds after sessions released');
    assert.throws(
      () => adapter.resolve({ rules: rulesBytes, tree: treeBytes }),
      (err) => err instanceof StyleCoreAdapterError && err.code === STYLE_CORE_ADAPTER_ERROR.DISPOSED,
      'disposed adapter resolve fails closed',
    );
  }
});

// ---------------------------------------------------------------------------
// Strict contract validation + determinism/hygiene
// ---------------------------------------------------------------------------

test('KT05 emitted records pass decodeStyleRecordV2Strict and mutated payloads fail closed with typed decode errors', () => {
  const rev1 = emitOne({
    selector: '.rv1',
    declarations: {
      display: 'inline-table',
      'text-overflow': 'ellipsis',
      'vertical-align': '10%',
      transform: 'translate(50%, 25%)',
    },
  }, 1);
  assert.equal(rev1.error, 0);
  const decoded = decodeStyleRecordV2Strict(rev1.words, {
    expectedTransformPctFlags: STYLE_V2_REV1_TRANSFORM_PCT.translateX | STYLE_V2_REV1_TRANSFORM_PCT.translateY,
  });
  assert.equal(decoded.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V1, 'strict decoder accepts rev1 row');
  assert.equal(decoded.displayOverrideKeyword, 'inline-table', 'decoded displayOverride keyword');
  assert.equal(decoded.textOverflowKeyword, 'ellipsis', 'decoded textOverflow keyword');
  assert.equal(decoded.verticalAlign.unitName, 'percent', 'decoded vertical-align unit');
  assert.equal(decoded.verticalAlign.value, 10, 'decoded vertical-align value');
  assert.equal(decoded.transformPctFlags, 3, 'decoded transformPctFlags');

  const expectDecodeError = (label, mutate, code, options = {}) => {
    const words = rev1.words.slice();
    mutate(words);
    assert.throws(
      () => decodeStyleRecordV2Strict(words, options),
      (err) => {
        assert.ok(err instanceof StyleRecordV2DecodeError, `${label}: expected StyleRecordV2DecodeError`);
        assert.equal(err.code, code, `${label}: decode error code`);
        return true;
      },
      label,
    );
  };
  expectDecodeError('rev1 reserved word 126 non-zero', (w) => { w[126] = 1; }, 'ReservedWordNonZero');
  expectDecodeError('rev1 reserved word 127 non-zero', (w) => { w[127] = 1; }, 'ReservedWordNonZero');
  expectDecodeError('unknown schema rev 9', (w) => { w[0] = 9; }, 'UnsupportedSchemaRev');
  expectDecodeError('displayOverride out of range', (w) => { w[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] = 22; }, 'InvalidEnum');
  expectDecodeError('textOverflow out of range', (w) => { w[STYLE_V2_REV1_WORD.TEXT_OVERFLOW] = 3; }, 'InvalidEnum');
  expectDecodeError('vertical-align unit out of range', (w) => { w[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT] = 7; }, 'InvalidUnit');
  expectDecodeError('vertical-align unit 0 with non-zero value', (w) => {
    w[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT] = 0;
    w[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE] = 1;
  }, 'UnitValueMismatch');
  expectDecodeError('vertical-align NaN value bits', (w) => { w[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE] = 0x7fc00000; }, 'NonFiniteF32');
  expectDecodeError('transformPctFlags mask overflow', (w) => { w[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS] = 16; }, 'InvalidTransformPctFlags');
  expectDecodeError(
    'transformPctFlags disagrees with expected derivation',
    (w) => { w[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS] = 1; },
    'TransformPctFlagsMismatch',
    { expectedTransformPctFlags: 3 },
  );
  // Rev0 record with non-zero reserved words fails closed.
  expectDecodeError('rev0 reserved word non-zero', (w) => {
    w[0] = STYLE_RECORD_V2_SCHEMA_REV;
    w[120] = 1;
  }, 'ReservedWordNonZero');
  // Rev2 record with bit 20 set (rev3-only) fails closed.
  const rev2 = emitOne({
    selector: '.all',
    declarations: { 'mix-blend-mode': 'multiply', isolation: 'isolate' },
  }, 2);
  const rev2Words = rev2.words.slice();
  rev2Words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] |= STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT;
  assert.throws(
    () => decodeStyleRecordV2Strict(rev2Words, {}),
    (err) => err instanceof StyleRecordV2DecodeError && err.code === 'InvalidExtrasFlags',
    'rev2 record with rev3 bit 20 fails closed',
  );
  // The untouched rev2 row decodes cleanly.
  const decodedRev2 = decodeStyleRecordV2Strict(rev2.words, {});
  assert.equal(decodedRev2.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V2, 'rev2 row accepted');
  assert.equal(decodedRev2.mixBlendModeKeyword, 'multiply', 'rev2 mix-blend-mode keyword');
  assert.equal(decodedRev2.isolationKeyword, 'isolate', 'rev2 isolation keyword');
});

test('KT05 determinism and module hygiene: identical inputs produce byte-identical rows/side bytes, and the test imports no JS resolver/emitter oracle', async () => {
  // Determinism: two fresh instances on identical rules+tree must produce
  // identical rows, errors, side bytes and row counts; repeat runs are stable.
  const rules = [
    {
      selector: '.multi',
      declarations: {
        'background-image': 'radial-gradient(circle at 10% 20%, rgba(255, 0, 0, 0.5), transparent), linear-gradient(45deg, #112233, #445566)',
        'box-shadow': '2px 3px 4px rgba(0, 0, 0, 0.5), inset -1px -2px 0 5px red',
        transform: 'translate(10px, 20px) rotate(30deg) scale(1.5)',
        'clip-path': 'polygon(0 0, 100% 0, 100% 50%, 0 100%)',
        filter: 'blur(2px) brightness(120%)',
        animation: 'spin 1s linear',
        transition: 'opacity 0.3s ease',
        display: 'grid',
        'grid-template-columns': '1fr 2fr',
        'table-layout': 'fixed',
        'font-family': '"Test Font", monospace',
        'object-fit': 'cover',
        'object-position': '25% 75%',
        color: '#112233',
      },
    },
    { selector: '.other', declarations: { color: '#445566', width: '10px' } },
  ];
  const rulesBytes = rulesToApr1(rules);
  const root = doc([el('div', { className: 'multi' }), el('div', { className: 'other' })]);
  const tree = encodeFixtureTree(root, 1);

  const runA = runStyleSession(freshExports(), rulesBytes, tree);
  const runB = runStyleSession(freshExports(), rulesBytes, tree);
  assert.equal(runA.status, 0, 'run A status');
  assert.equal(runB.status, 0, 'run B status');
  assert.deepEqual(runA.errors, runB.errors, 'error codes deterministic');
  assert.deepEqual(runA.sideRowCounts, runB.sideRowCounts, 'side row counts deterministic');
  assert.deepEqual(Array.from(runA.sideBytes), Array.from(runB.sideBytes), 'UST1 side bytes deterministic');
  assert.equal(runA.nodeCount, 3, 'document + two elements');
  for (let i = 0; i < runA.nodeCount; i += 1) {
    assert.deepEqual(Array.from(runA.records[i]), Array.from(runB.records[i]), `row ${i} deterministic`);
  }
  // Same-instance repeat resolve is deterministic as well.
  const exports = freshExports();
  const first = runStyleSession(exports, rulesBytes, tree);
  const second = runStyleSession(exports, rulesBytes, tree);
  assert.deepEqual(Array.from(first.sideBytes), Array.from(second.sideBytes), 'repeat resolve on same instance keeps side bytes identical');
  for (let i = 0; i < first.nodeCount; i += 1) {
    assert.deepEqual(Array.from(first.records[i]), Array.from(second.records[i]), `same-instance repeat row ${i} identical`);
  }

  // Hygiene: the test source must import only its explicit allowlisted modules
  // (kernel-only verification), must stay LF (0 CR bytes) and must not rely on
  // the unmerged air_style_extras_* exports.
  const selfPath = fileURLToPath(import.meta.url);
  const sourceBytes = readFileSync(selfPath);
  let crCount = 0;
  for (const byte of sourceBytes) if (byte === 0x0d) crCount += 1;
  assert.equal(crCount, 0, 'test source must be LF-only (0 CR bytes)');
  const sourceText = sourceBytes.toString('utf8');
  const TEST_IMPORT_ALLOWLIST = new Set([
    'node:test',
    'node:assert/strict',
    'node:fs',
    'node:url',
    '../../src/air-contracts/style-record-v2.mjs',
    '../../src/air-contracts/style-side-tables-core.mjs',
    '../../src/air-contracts/style-contract.mjs',
    '../../src/air-style/style-core-adapter.mjs',
    '../../src/air-style/kernel-resolver.mjs',
    '../../src/air-style/kernel-common.mjs',
    '../../src/air-contracts/style-side-tables-kernel-codec.mjs',
    '../../src/air-style/value-core-adapter.mjs',
    '../../src/air-vnode/inline-core-adapter.mjs',
    '../../src/air-style/selector.mjs',
    '../../tools/air-compiler/precompiled-rules.mjs',
    '../air-style/helpers.mjs',
    '../../src/air-style/kernel-tree-encode.mjs',
  ]);
  const isAllowlistedSpecifier = (allowed, specifier) => allowed.has(specifier);
  const testSpecs = [];
  for (const match of sourceText.matchAll(/^\s*(?:import|export)\s+(?:[\w*\s{},$]+)\s+from\s+['"]([^'"]+)['"]/gm)) testSpecs.push(match[1]);
  for (const match of sourceText.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) testSpecs.push(match[1]);
  for (const match of sourceText.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) testSpecs.push(match[1]);
  assert.deepEqual([...new Set(testSpecs)].sort(), [...TEST_IMPORT_ALLOWLIST].sort(), 'test imports equal the allowlist');
  for (const spec of testSpecs) {
    assert.ok(isAllowlistedSpecifier(TEST_IMPORT_ALLOWLIST, spec), `test import ${spec} is outside the allowlist`);
  }
  assert.equal(
    isAllowlistedSpecifier(TEST_IMPORT_ALLOWLIST, './evil-external-value-parser.mjs'),
    false,
    'mutation self-check: test allowlist rejects an unknown external value parser',
  );
  assert.equal(/\bStyleResolver\b/.test(sourceText), false, 'test must not reference the JS resolver class');
  assert.equal(sourceText.includes('air_style_extras_'), true, 'test only mentions air_style_extras_ to assert its absence');
  assert.equal(/air_style_extras_[a-z_]+\(/.test(sourceText), false, 'test must never call an unmerged air_style_extras_* export');
});
