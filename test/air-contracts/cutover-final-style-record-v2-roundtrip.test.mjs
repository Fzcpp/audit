/**
 * KT29: kernel-only verification of the 128-word StyleRecord v2 contract
 * (`src/air-contracts/style-record-v2.mjs`) against the committed unified core
 * `crates/audit-core/dist/audit_core.wasm` present in this worktree
 * (core ABI 5, style ABI 1, layout ABI 2, value ABI 1, inline ABI 1; 291
 * exports). Every case exercises real Rust kernel/facade/adapter paths:
 *
 *   - `src/air-style/style-core-adapter.mjs` (`air_style_*` session exports,
 *     selector-parse kernel surface, typed `StyleCoreAdapterError` statuses);
 *   - `src/air-style/kernel-resolver.mjs` (`createStyleKernelResolver` over
 *     the same unified core: resolved 128-word rows, per-node error getter);
 *   - `src/air-style/value-core-adapter.mjs` (`air_style_value_*` length /
 *     color / filter / transform / transition / animation shorthands);
 *   - `src/air-vnode/inline-core-adapter.mjs` + `src/air-vnode/style.mjs`
 *     (`air_style_inline_*` CSSOM parse / expand / serialize, bound through
 *     `setInlineCoreAdapterProvider` with try/finally restore);
 *   - `src/air-runtime/anim-kernel-adapter.mjs` (`air_anim_sample` easing
 *     sampling of a 128-word row over KEY1/UST1 side tables);
 *   - direct `air_layout_set_tree` / `air_layout_relayout` ABI v2 calls with
 *     raw ptr/len memory writes (views refreshed after every call that can
 *     grow memory) pinning the Rust `style_from_typed_words` decoder:
 *     reserved words, schema rev, enum/unit/kind range, non-finite f32 and
 *     rev1/rev2/rev3 fail-closed statuses.
 *
 * Literal expectations are derived from CSS spec semantics (box model, flex
 * grow distribution, percentage resolution, color channel normalization,
 * cubic-bezier easing, matrix composition) and were cross-checked against the
 * committed wasm; nothing here compares a function to itself. Every import
 * specifier in this file and in its adapter import graph stays inside an exact
 * positive allowlist (no retired JS value parser / style resolver).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  STYLE_RECORD_V2_LAYOUT_WORDS,
  STYLE_RECORD_V2_SCHEMA_REV,
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_RECORD_V2_SCHEMA_REV_V3,
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_REV1_WORD,
  STYLE_V2_REV2_BLEND,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_ISOLATION,
  STYLE_V2_REV2_OUTLINE_STYLE,
  STYLE_V2_REV2_TEXT_DECORATION,
  STYLE_V2_REV2_WORD,
  STYLE_V2_REV3_FLAG,
  STYLE_V2_WORD,
  StyleRecordV2DecodeError,
  decodeStyleRecordV2Strict,
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  STYLE_CORE_ADAPTER_ERROR,
  StyleCoreAdapterError,
  createStyleCoreAdapter,
} from '../../src/air-style/style-core-adapter.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { encodeTreeV2 } from '../../src/air-style/kernel-tree-encode.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  INLINE_CORE_ADAPTER_ERROR,
  InlineCoreAdapterError,
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { VStyleDeclaration } from '../../src/air-vnode/style.mjs';
import {
  createAnimKernelAdapter,
  encodeKey1Keyframes,
  packUst1SideTables,
} from '../../src/air-runtime/anim-kernel-adapter.mjs';
import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const WASM_BYTES = new Uint8Array(readFileSync(WASM_PATH));
const CORE_MODULE = new WebAssembly.Module(WASM_BYTES);
const CORE_INSTANCE = new WebAssembly.Instance(CORE_MODULE, {});
const EXPORTS = CORE_INSTANCE.exports;
const MEMORY = EXPORTS.memory;

const VIEWPORT = Object.freeze({ width: 1000, height: 800 });
const OUTPUT_STRIDE = 136;
const OUT_OFF_RECT_BORDER = 8;
const OUT_OFF_RECT_CONTENT = 24;
const OUT_OFF_RECT_MARGIN = 40;
const OUT_OFF_EXTERNAL_NODE_ID = 132;
const V2_ABI_VERSION = 2;
const HEADER_FULL = 1;
const FONT_ASSET_NONE = 0xffffffff;
const NONE_TEXT_RUN = 0xffffffff;
const ERR_OK = 0;
const ERR_STYLE_DECODE = 11;

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function f32Bits(value) {
  f32Scratch[0] = value;
  return u32Scratch[0] >>> 0;
}
function bitsF32(bits) {
  u32Scratch[0] = bits >>> 0;
  return f32Scratch[0];
}

function assertNear(actual, expected, label, tolerance = 1e-4) {
  assert.ok(
    typeof actual === 'number' && Number.isFinite(actual),
    `${label}: expected finite number, got ${String(actual)}`,
  );
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${expected} ± ${tolerance}, got ${actual}`,
  );
}

function assertWordsAt(record, expectedPairs, label) {
  assert.ok(record instanceof Uint32Array, `${label}: record must be Uint32Array`);
  assert.equal(record.length, STYLE_RECORD_V2_STRIDE_WORDS, `${label}: stride`);
  for (const [word, expected] of expectedPairs) {
    assert.equal(
      record[word] >>> 0,
      expected >>> 0,
      `${label}: word ${word} expected 0x${(expected >>> 0).toString(16)}, got 0x${(record[word] >>> 0).toString(16)}`,
    );
  }
}

function makeElement(tagName, options = {}) {
  return {
    nodeId: options.nodeId === undefined ? 1 : options.nodeId,
    tagName: String(tagName).toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: options.className === undefined ? '' : options.className,
    attributes: {},
    style: {},
    flags: 0,
  };
}

function makeDocument(children) {
  const root = {
    nodeId: 0,
    tagName: '#DOCUMENT',
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
  for (const child of children || []) {
    child.parentNode = root;
    root.childNodes.push(child);
  }
  return root;
}

function rulesFromDeclarations(adapter, className, declarations) {
  const ast = adapter.parseSelectorList(`.${className}`);
  return encodePrecompiledRules({
    version: 1,
    rules: [{
      selector: ast,
      declarations: declarations.map(([prop, value]) => ({ prop, value: String(value), important: false })),
      media: null,
      specificity: ast.specificity,
      order: 0,
    }],
  });
}

function styleAdapter() {
  return createStyleCoreAdapter({ exports: EXPORTS, memory: MEMORY });
}

function resolveRow(rulesBytes, className) {
  const facade = createStyleKernelResolver({
    core: { exports: EXPORTS, memory: MEMORY },
    precompiledRules: rulesBytes,
    viewport: VIEWPORT,
  });
  try {
    const root = makeDocument([makeElement('div', { className, nodeId: 1 })]);
    facade.resolveTree(root, { viewport: VIEWPORT });
    return {
      row: facade.getStyleRecordV2(root.childNodes[0]),
      error: facade.getStyleRecordV2Error(root.childNodes[0]),
    };
  } finally {
    facade.dispose();
  }
}

// ---- Direct layout ABI v2 harness (raw ptr/len staging) --------------------

let arenaPos = 0;
function arenaReserve(bytes) {
  const base = EXPORTS.air_layout_input_ensure_capacity(bytes + 64) >>> 0;
  assert.notEqual(base, 0, 'air_layout_input_ensure_capacity must return a non-null slot');
  arenaPos = base;
}
function arenaAlloc(bytes) {
  arenaPos = (arenaPos + 3) & ~3;
  const ptr = arenaPos;
  arenaPos += bytes;
  return ptr;
}
function arenaView() {
  return new DataView(MEMORY.buffer);
}
function arenaZero(ptr, bytes) {
  new Uint8Array(MEMORY.buffer, ptr, bytes).fill(0);
}
function arenaU32(ptr, value) {
  arenaView().setUint32(ptr, value >>> 0, true);
}
function arenaI32(ptr, value) {
  arenaView().setInt32(ptr, value | 0, true);
}
function arenaU16(ptr, value) {
  arenaView().setUint16(ptr, value, true);
}
function arenaF32(ptr, value) {
  arenaView().setFloat32(ptr, value, true);
}

function writeLayoutHeader(ptr, nodeCount, styleCount, viewport = { width: 400, height: 300 }) {
  arenaZero(ptr, 48);
  arenaU32(ptr + 0, V2_ABI_VERSION);
  arenaU32(ptr + 4, HEADER_FULL);
  arenaF32(ptr + 8, viewport.width);
  arenaF32(ptr + 12, viewport.height);
  arenaF32(ptr + 16, 16);
  arenaU32(ptr + 20, nodeCount);
  arenaU32(ptr + 24, styleCount);
  arenaU32(ptr + 28, 0);
  arenaU32(ptr + 32, FONT_ASSET_NONE);
  arenaF32(ptr + 36, 0);
  arenaF32(ptr + 40, 0);
  arenaF32(ptr + 44, 1);
}

function runLayout(styles, nodes, viewport = { width: 400, height: 300 }) {
  arenaReserve(131072);
  const nodeCount = nodes.length;
  const header = arenaAlloc(48);
  writeLayoutHeader(header, nodeCount, styles.length, viewport);
  const parent = arenaAlloc(Math.max(1, nodeCount) * 4);
  const styleId = arenaAlloc(Math.max(1, nodeCount) * 4);
  const flags = arenaAlloc(Math.max(1, nodeCount) * 4);
  const textRunId = arenaAlloc(Math.max(1, nodeCount) * 4);
  const intrinsicW = arenaAlloc(Math.max(1, nodeCount) * 4);
  const intrinsicH = arenaAlloc(Math.max(1, nodeCount) * 4);
  const colSpan = arenaAlloc(Math.max(1, nodeCount) * 2);
  const rowSpan = arenaAlloc(Math.max(1, nodeCount) * 2);
  const external = arenaAlloc(Math.max(1, nodeCount) * 4);
  for (let i = 0; i < nodeCount; i += 1) {
    arenaI32(parent + i * 4, nodes[i].parent);
    arenaU32(styleId + i * 4, nodes[i].style);
    arenaU32(flags + i * 4, nodes[i].flags || 0);
    arenaU32(textRunId + i * 4, NONE_TEXT_RUN);
    arenaF32(intrinsicW + i * 4, 0);
    arenaF32(intrinsicH + i * 4, 0);
    arenaU16(colSpan + i * 2, 1);
    arenaU16(rowSpan + i * 2, 1);
    arenaU32(external + i * 4, nodes[i].external === undefined ? i : nodes[i].external);
  }
  const styleTable = arenaAlloc(Math.max(1, styles.length) * 512);
  arenaZero(styleTable, Math.max(1, styles.length) * 512);
  for (let i = 0; i < styles.length; i += 1) {
    for (let word = 0; word < STYLE_RECORD_V2_STRIDE_WORDS; word += 1) {
      arenaU32(styleTable + i * 512 + word * 4, styles[i][word]);
    }
  }
  const handle = EXPORTS.air_layout_session_new();
  assert.notEqual(handle, 0, 'air_layout_session_new must return a live handle');
  try {
    const rc = EXPORTS.air_layout_set_tree(
      handle, header, parent, styleId, flags, textRunId,
      intrinsicW, intrinsicH, colSpan, rowSpan, external, styleTable,
    );
    if (rc !== ERR_OK) return { rc, relayoutRc: null, rows: [] };
    const relayoutRc = EXPORTS.air_layout_relayout(handle, header, 0, 0);
    assert.equal(relayoutRc, ERR_OK, 'relayout must succeed for a valid tree');
    const count = EXPORTS.air_layout_output_count(handle) >>> 0;
    const outPtr = EXPORTS.air_layout_output_ptr(handle) >>> 0;
    // Refresh the DataView after all kernel calls that may have grown memory.
    const dv = new DataView(MEMORY.buffer);
    const rows = [];
    for (let i = 0; i < count; i += 1) {
      const base = outPtr + i * OUTPUT_STRIDE;
      rows.push({
        rectBorder: [0, 1, 2, 3].map((k) => dv.getFloat32(base + OUT_OFF_RECT_BORDER + k * 4, true)),
        rectContent: [0, 1, 2, 3].map((k) => dv.getFloat32(base + OUT_OFF_RECT_CONTENT + k * 4, true)),
        rectMargin: [0, 1, 2, 3].map((k) => dv.getFloat32(base + OUT_OFF_RECT_MARGIN + k * 4, true)),
        external: dv.getUint32(base + OUT_OFF_EXTERNAL_NODE_ID, true) >>> 0,
      });
    }
    return { rc, relayoutRc, rows };
  } finally {
    EXPORTS.air_layout_session_free(handle);
  }
}

function layoutRcForWords(styleWords) {
  const result = runLayout([styleWords], [{ parent: -1, style: 0, external: 1 }]);
  return result.rc;
}

// ---- Kernel export surface + module hygiene --------------------------------

test('KT29 kernel surface: committed dist wasm exports the style/layout/value/inline namespaces with locked ABI versions', () => {
  const exportNames = WebAssembly.Module.exports(CORE_MODULE).map((entry) => entry.name);
  assert.equal(WebAssembly.Module.imports(CORE_MODULE).length, 0, 'kernel wasm must stay import-free');
  assert.equal(new Set(exportNames).size, exportNames.length, 'export names must be unique');
  assert.equal(exportNames.length, 322, 'dist export count is 322 (321 fn + 1 memory)');

  // Required unified-core exports are asserted present below.
  for (const name of [
    'air_core_abi_version',
    'air_core_capabilities',
    'air_style_abi_version',
    'air_style_session_new',
    'air_style_session_free',
    'air_style_register_rules',
    'air_style_set_tree',
    'air_style_resolve',
    'air_style_node_count',
    'air_style_styles_ptr',
    'air_style_errors_ptr',
    'air_style_input_ensure',
    'air_style_input_ptr',
    'air_style_selector_abi_version',
    'air_style_selector_parse',
    'air_style_value_abi_version',
    'air_style_value_parse_length',
    'air_style_value_parse_color',
    'air_style_value_parse_transform',
    'air_style_value_parse_filter',
    'air_style_inline_abi_version',
    'air_style_inline_parse_css_text',
    'air_style_inline_set_property',
    'air_style_inline_serialize_entries',
    'air_anim_abi_version',
    'air_anim_session_new',
    'air_anim_sample',
    'air_layout_abi_version',
    'air_layout_session_new',
    'air_layout_set_tree',
    'air_layout_relayout',
    'air_layout_output_ptr',
    'air_layout_output_count',
  ]) {
    assert.ok(exportNames.includes(name), `${name} must be exported by the committed wasm`);
  }
  assert.ok(exportNames.some((name) => name.startsWith('air_style_extras_')),
    'M591 air_style_extras_* exports are present on unified core');

  assert.equal(EXPORTS.air_core_abi_version(), 5);
  assert.equal(EXPORTS.air_core_capabilities() >>> 0, 0x7ffffffe);
  assert.equal(EXPORTS.air_style_abi_version(), 1);
  assert.equal(EXPORTS.air_style_selector_abi_version(), 1);
  assert.equal(EXPORTS.air_style_value_abi_version(), 1);
  assert.equal(EXPORTS.air_style_inline_abi_version(), 1);
  assert.equal(EXPORTS.air_anim_abi_version(), 1);
  assert.equal(EXPORTS.air_layout_abi_version(), 2);
});

const KT29_TEST_IMPORT_ALLOWLIST = new Set([
  'node:assert/strict',
  'node:fs',
  'node:test',
  'node:url',
  '../../src/air-contracts/style-record-v2.mjs',
  '../../src/air-contracts/style-side-tables-core.mjs',
  '../../src/air-contracts/ust1-codec.mjs',
  '../../src/air-runtime/anim-kernel-adapter.mjs',
  '../../src/air-style/kernel-resolver.mjs',
  '../../src/air-style/kernel-tree-encode.mjs',
  '../../src/air-style/style-core-adapter.mjs',
  '../../src/air-style/value-core-adapter.mjs',
  '../../src/air-vnode/inline-core-adapter.mjs',
  '../../src/air-vnode/style.mjs',
  '../../tools/air-compiler/precompiled-rules.mjs',
]);

const KT29_IMPORT_GRAPH_ALLOWLIST = new Set([
  'src/air-contracts/style-record-v2.mjs',
  'src/air-contracts/style-side-tables-codec.mjs',
  'src/air-contracts/style-side-tables-core.mjs',
  'src/air-contracts/style-side-tables-validate.mjs',
  'src/air-contracts/ust1-codec.mjs',
  'src/air-contracts/vnode-contract.mjs',
  'src/air-kernel-bridge/style-kernel-bridge.mjs',
  'src/air-kernel-core/capability-router.mjs',
  'src/air-kernel-core/core-loader.mjs',
  'src/air-kernel-core/handoff-segments.mjs',
  'src/air-runtime/anim-kernel-adapter.mjs',
  'src/air-style/kernel-common.mjs',
  'src/air-style/kernel-resolver.mjs',
  'src/air-style/kernel-rules.mjs',
  'src/air-style/kernel-tree-encode.mjs',
  'src/air-style/selector.mjs',
  'src/air-style/style-core-adapter.mjs',
  'src/air-style/value-core-adapter.mjs',
  'src/air-vnode/helpers.mjs',
  'src/air-vnode/inline-core-adapter.mjs',
  'src/air-vnode/style.mjs',
  'src/viewport-env/safe-area.mjs',
  'tools/air-compiler/precompiled-rules.mjs',
]);

function isAllowlistedImport(specifier, allowlist) {
  return allowlist.has(specifier);
}

test('KT29 hygiene: test file and its adapter import graph stay inside the positive import allowlists', () => {
  const source = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.equal(source.includes('\r'), false, 'test file must be LF only');

  // Scan the test's own import statements (not comments) against the exact
  // positive allowlist and reject a forged specifier in the predicate itself.
  const importSpecRe = /(?:^|\n)\s*import\b[^;]*?from\s+['"]([^'"]+)['"]/g;
  const testSpecifiers = [...source.matchAll(importSpecRe)].map((match) => match[1]);
  assert.ok(testSpecifiers.length >= 10, 'test file declares its static imports');
  for (const spec of testSpecifiers) {
    assert.equal(
      isAllowlistedImport(spec, KT29_TEST_IMPORT_ALLOWLIST),
      true,
      `test import specifier must be on the positive allowlist (got ${spec})`,
    );
  }
  assert.deepEqual(
    [...new Set(testSpecifiers)].sort(),
    [...KT29_TEST_IMPORT_ALLOWLIST].sort(),
    'test import specifier set equals the positive allowlist',
  );
  assert.equal(
    isAllowlistedImport('./evil-external-value-parser.mjs', KT29_TEST_IMPORT_ALLOWLIST),
    false,
    'test allowlist predicate rejects a forged specifier outside the allowlist',
  );
  assert.equal(/import\s*\{[^}]*\bStyleResolver\b[^}]*\}\s*from/.test(source), false,
    'test must not import StyleResolver');
  assert.equal(/new\s+StyleResolver\b/.test(source), false, 'test must not construct StyleResolver');

  const rootUrl = new URL('../../', import.meta.url);
  const visited = new Set();
  const stack = [
    'src/air-contracts/style-record-v2.mjs',
    'src/air-style/style-core-adapter.mjs',
    'src/air-style/kernel-resolver.mjs',
    'src/air-style/kernel-tree-encode.mjs',
    'src/air-style/value-core-adapter.mjs',
    'src/air-vnode/inline-core-adapter.mjs',
    'src/air-vnode/style.mjs',
    'src/air-runtime/anim-kernel-adapter.mjs',
    'tools/air-compiler/precompiled-rules.mjs',
  ];
  const relativeImportRe = /\bfrom\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]/g;
  while (stack.length > 0) {
    const rel = stack.pop();
    if (visited.has(rel)) continue;
    visited.add(rel);
    const text = readFileSync(fileURLToPath(new URL(rel, rootUrl)), 'utf8');
    for (const match of text.matchAll(relativeImportRe)) {
      const spec = match[1] || match[2];
      if (!spec.startsWith('.')) continue;
      const parts = rel.split('/');
      parts.pop();
      for (const seg of spec.split('/')) {
        if (seg === '..') parts.pop();
        else if (seg !== '.' && seg.length > 0) parts.push(seg);
      }
      const resolved = parts.join('/');
      assert.equal(
        isAllowlistedImport(resolved, KT29_IMPORT_GRAPH_ALLOWLIST),
        true,
        `${rel} must only import allowlisted modules (got ${spec} -> ${resolved})`,
      );
      stack.push(resolved);
    }
  }
  assert.ok(visited.size >= 20, `import graph should traverse the adapter modules (visited ${visited.size})`);
  for (const modulePath of visited) {
    assert.ok(
      KT29_IMPORT_GRAPH_ALLOWLIST.has(modulePath),
      `visited module must be on the positive allowlist (got ${modulePath})`,
    );
  }
  assert.deepEqual(
    [...visited].sort(),
    [...KT29_IMPORT_GRAPH_ALLOWLIST].sort(),
    'import graph module set equals the positive allowlist',
  );
  assert.equal(
    isAllowlistedImport('src/air-style/evil-external-value-parser.mjs', KT29_IMPORT_GRAPH_ALLOWLIST),
    false,
    'import graph allowlist predicate rejects a forged module path outside the allowlist',
  );
});

// ---- 128-word strict encode/decode contract (literal word values) ----------

test('KT29 strict 128-word encode: enum, length, scalar and i32 words land at exact Rust indices with literal f32 bits', () => {
  const record = encodeStyleRecordV2({
    display: 'flex',
    position: 'relative',
    boxSizing: 'border-box',
    overflow: 'hidden',
    overflowX: 'auto',
    overflowY: 'scroll',
    width: { value: 60, unit: 'px' },
    height: { value: 24, unit: 'px' },
    minWidth: { value: 10, unit: 'px' },
    maxWidth: { value: 500, unit: 'px' },
    marginTop: { value: 10, unit: 'px' },
    marginRight: 'auto',
    paddingLeft: { value: 8, unit: 'px' },
    borderTopWidth: { value: 2, unit: 'px' },
    flexDirection: 'column',
    flexGrow: 2,
    flexShrink: 0.5,
    flexBasis: { value: 25, unit: '%' },
    order: -3,
    justifyContent: 'space-between',
    alignItems: 'center',
    aspectRatio: 1.5,
    fontSize: 16,
    lineHeight: { value: 20, unit: 'px' },
    textAlign: 'center',
    whiteSpace: 'pre-wrap',
    zIndex: 7,
    opacity: 0.5,
    verticalAlign: 'middle',
  });

  assertWordsAt(record, [
    [0, STYLE_RECORD_V2_SCHEMA_REV],
    [STYLE_V2_WORD.DISPLAY, 5],
    [STYLE_V2_WORD.POSITION, 2],
    [STYLE_V2_WORD.BOX_SIZING, 2],
    [STYLE_V2_WORD.OVERFLOW, 2],
    [STYLE_V2_WORD.OVERFLOW_X, 4],
    [STYLE_V2_WORD.OVERFLOW_Y, 3],
    [STYLE_V2_WORD.WIDTH_UNIT, 1],
    [STYLE_V2_WORD.WIDTH_VALUE, 0x42700000],
    [STYLE_V2_WORD.HEIGHT_UNIT, 1],
    [STYLE_V2_WORD.HEIGHT_VALUE, 0x41c00000],
    [STYLE_V2_WORD.MIN_WIDTH_UNIT, 1],
    [STYLE_V2_WORD.MIN_WIDTH_VALUE, 0x41200000],
    [STYLE_V2_WORD.MAX_WIDTH_UNIT, 1],
    [STYLE_V2_WORD.MAX_WIDTH_VALUE, 0x43fa0000],
    [STYLE_V2_WORD.MARGIN_TOP_UNIT, 1],
    [STYLE_V2_WORD.MARGIN_TOP_VALUE, 0x41200000],
    [STYLE_V2_WORD.MARGIN_RIGHT_UNIT, 7],
    [STYLE_V2_WORD.MARGIN_RIGHT_VALUE, 0],
    [STYLE_V2_WORD.PADDING_LEFT_UNIT, 1],
    [STYLE_V2_WORD.PADDING_LEFT_VALUE, 0x41000000],
    [STYLE_V2_WORD.BORDER_TOP_WIDTH_UNIT, 1],
    [STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE, 0x40000000],
    [STYLE_V2_WORD.FLEX_DIRECTION, 3],
    [STYLE_V2_WORD.FLEX_GROW_KIND, 1],
    [STYLE_V2_WORD.FLEX_GROW_VALUE, 0x40000000],
    [STYLE_V2_WORD.FLEX_SHRINK_KIND, 1],
    [STYLE_V2_WORD.FLEX_SHRINK_VALUE, 0x3f000000],
    [STYLE_V2_WORD.FLEX_BASIS_UNIT, 2],
    [STYLE_V2_WORD.FLEX_BASIS_VALUE, 0x41c80000],
    [STYLE_V2_WORD.ORDER_KIND, 1],
    [STYLE_V2_WORD.ORDER_VALUE, (-3) >>> 0],
    [STYLE_V2_WORD.JUSTIFY_CONTENT, 10],
    [STYLE_V2_WORD.ALIGN_ITEMS, 4],
    [STYLE_V2_WORD.ASPECT_RATIO_KIND, 1],
    [STYLE_V2_WORD.ASPECT_RATIO_VALUE, 0x3fc00000],
    [STYLE_V2_WORD.FONT_SIZE_KIND, 1],
    [STYLE_V2_WORD.FONT_SIZE_VALUE, 0x41800000],
    [STYLE_V2_WORD.LINE_HEIGHT_KIND, 2],
    [STYLE_V2_WORD.LINE_HEIGHT_VALUE, 0x41a00000],
    [STYLE_V2_WORD.TEXT_ALIGN, 3],
    [STYLE_V2_WORD.WHITE_SPACE, 4],
    [STYLE_V2_WORD.Z_INDEX_KIND, 1],
    [STYLE_V2_WORD.Z_INDEX_VALUE, 7],
    [STYLE_V2_WORD.OPACITY_KIND, 1],
    [STYLE_V2_WORD.OPACITY_VALUE, 0x3f000000],
    [STYLE_V2_WORD.VERTICAL_ALIGN, 2],
  ], 'encoded record');

  // Word 0 is schema rev 0; every non-decoded word 86..127 stays zero.
  assert.equal(record.length, 128);
  assert.equal(record.byteLength, 512);
  assert.equal(STYLE_RECORD_V2_LAYOUT_WORDS, 86);
  for (let word = STYLE_RECORD_V2_LAYOUT_WORDS; word < STYLE_RECORD_V2_STRIDE_WORDS; word += 1) {
    assert.equal(record[word], 0, `word ${word} (paint/ref/reserved) must stay 0`);
  }

  // Negative zero canonicalizes to +0 f32 bits (Rust Display normalization).
  const negZero = encodeStyleRecordV2({ width: { value: -0, unit: 'px' }, opacity: -0 });
  assertWordsAt(negZero, [
    [STYLE_V2_WORD.WIDTH_UNIT, 1],
    [STYLE_V2_WORD.WIDTH_VALUE, 0],
    [STYLE_V2_WORD.OPACITY_KIND, 1],
    [STYLE_V2_WORD.OPACITY_VALUE, 0],
  ], 'negative zero');

  // i32 two's-complement extremes for order / zIndex.
  assertWordsAt(encodeStyleRecordV2({ order: -2147483648 }), [
    [STYLE_V2_WORD.ORDER_KIND, 1],
    [STYLE_V2_WORD.ORDER_VALUE, 0x80000000],
  ], 'order INT32_MIN');
  assertWordsAt(encodeStyleRecordV2({ zIndex: -2147483648 }), [
    [STYLE_V2_WORD.Z_INDEX_KIND, 1],
    [STYLE_V2_WORD.Z_INDEX_VALUE, 0x80000000],
  ], 'zIndex INT32_MIN');
});

test('KT29 strict decode: rev0/rev1/rev2/rev3 records round-trip through the typed decoder and reject corrupted words fail-closed', () => {
  // Rev 0: zeroed overlay, reserved words 120..127 must be zero.
  const rev0 = encodeStyleRecordV2({ display: 'flex', width: { value: 60, unit: 'px' } });
  const decodedRev0 = decodeStyleRecordV2Strict(rev0);
  assert.equal(decodedRev0.schemaRev, STYLE_RECORD_V2_SCHEMA_REV);
  assert.equal(decodedRev0.displayOverride, 0);
  assert.equal(decodedRev0.textOverflowKeyword, null);
  assert.equal(decodedRev0.verticalAlign.unitName, 'none');
  assert.equal(decodedRev0.mixBlendModeKeyword, null);
  assert.equal(decodedRev0.backgroundClipKeyword, null);

  // Rev 1 payload: displayOverride block (2), textOverflow ellipsis (2),
  // numeric vertical-align 10px (unit 1 + f32 10.0), fontChainId 5,
  // transformPctFlags 3 (translateX|translateY).
  const rev1 = new Uint32Array(rev0);
  rev1[0] = STYLE_RECORD_V2_SCHEMA_REV_V1;
  rev1[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] = 2;
  rev1[STYLE_V2_REV1_WORD.TEXT_OVERFLOW] = 2;
  rev1[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT] = 1;
  rev1[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE] = 0x41200000;
  rev1[STYLE_V2_REV1_WORD.FONT_CHAIN_ID] = 5;
  rev1[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS] = 3;
  const decodedRev1 = decodeStyleRecordV2Strict(rev1, {
    fontChainRegistrySize: 5,
    expectedTransformPctFlags: 3,
  });
  assert.equal(decodedRev1.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V1);
  assert.equal(decodedRev1.displayOverride, 2);
  assert.equal(decodedRev1.displayOverrideKeyword, 'block');
  assert.equal(decodedRev1.textOverflow, 2);
  assert.equal(decodedRev1.textOverflowKeyword, 'ellipsis');
  assert.equal(decodedRev1.verticalAlign.unit, 1);
  assert.equal(decodedRev1.verticalAlign.unitName, 'px');
  assert.equal(decodedRev1.verticalAlign.valueBits, 0x41200000);
  assert.equal(decodedRev1.verticalAlign.value, 10);
  assert.equal(decodedRev1.fontChainId, 5);
  assert.equal(decodedRev1.transformPctFlags, 3);

  // Rev 2 extras: mixBlendMode multiply (1), isolation isolate (1),
  // textDecoration underline (1<<7), selectionStyle (1<<9), radiusPercent
  // topLeft+topRight (0b0011 << 11), outlineStyle solid (4 << 15),
  // outlineWidthPresent (1 << 19); no textGradient (word 127 = 0).
  const rev2 = new Uint32Array(rev0);
  rev2[0] = STYLE_RECORD_V2_SCHEMA_REV_V2;
  rev2[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] =
    STYLE_V2_REV2_BLEND.multiply
    | (STYLE_V2_REV2_ISOLATION.isolate << STYLE_V2_REV2_FLAG.ISOLATION_SHIFT)
    | (STYLE_V2_REV2_TEXT_DECORATION.underline << STYLE_V2_REV2_FLAG.TEXT_DECORATION_SHIFT)
    | STYLE_V2_REV2_FLAG.SELECTION_STYLE_BIT
    | (0b0011 << STYLE_V2_REV2_FLAG.RADIUS_PERCENT_SHIFT)
    | (STYLE_V2_REV2_OUTLINE_STYLE.solid << STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT)
    | STYLE_V2_REV2_FLAG.OUTLINE_WIDTH_PRESENT_BIT;
  rev2[STYLE_V2_REV2_WORD.EXTRAS_REF] = 0;
  const decodedRev2 = decodeStyleRecordV2Strict(rev2);
  assert.equal(decodedRev2.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V2);
  assert.equal(decodedRev2.mixBlendMode, 1);
  assert.equal(decodedRev2.mixBlendModeKeyword, 'multiply');
  assert.equal(decodedRev2.isolationKeyword, 'isolate');
  assert.equal(decodedRev2.textDecoration.bits, 1);
  assert.equal(decodedRev2.textDecoration.keyword, 'underline');
  assert.equal(decodedRev2.selectionStyle, true);
  assert.equal(decodedRev2.radiusPercent, 0b0011);
  assert.equal(decodedRev2.outlineStyle, 4);
  assert.equal(decodedRev2.outlineStyleKeyword, 'solid');
  assert.equal(decodedRev2.outlineWidthPresent, true);
  assert.equal(decodedRev2.textGradientRef, 0);
  assert.equal(decodedRev2.backgroundClipText, false);

  // Rev 3 adds word 126 bit 20 background-clip:text (known mask 0x1fffff).
  const rev3 = new Uint32Array(rev2);
  rev3[0] = STYLE_RECORD_V2_SCHEMA_REV_V3;
  rev3[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT | (STYLE_V2_REV2_OUTLINE_STYLE.dotted << STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT);
  const decodedRev3 = decodeStyleRecordV2Strict(rev3);
  assert.equal(decodedRev3.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V3);
  assert.equal(decodedRev3.backgroundClipText, true);
  assert.equal(decodedRev3.backgroundClipKeyword, 'text');
  assert.equal(decodedRev3.outlineStyleKeyword, 'dotted');
  assert.equal(STYLE_V2_REV3_FLAG.KNOWN_MASK, 0x1fffff);
  assert.equal(STYLE_V2_REV2_FLAG.KNOWN_MASK, 0xfffff);

  // Corrupted words fail closed with the typed StyleRecordV2DecodeError code.
  const expectDecodeError = (mutate, expectedCode, expectedWord, label, options) => {
    const words = new Uint32Array(rev0);
    mutate(words);
    assert.throws(
      () => decodeStyleRecordV2Strict(words, options),
      (error) => {
        assert.ok(error instanceof StyleRecordV2DecodeError, `${label}: expected StyleRecordV2DecodeError`);
        assert.equal(error.name, 'StyleRecordV2DecodeError', label);
        assert.equal(error.code, expectedCode, `${label}: code`);
        if (expectedWord !== null) assert.equal(error.word, expectedWord, `${label}: word`);
        return true;
      },
      label,
    );
  };
  expectDecodeError((w) => { w[120] = 1; }, 'ReservedWordNonZero', 120, 'rev0 reserved 120');
  expectDecodeError((w) => { w[127] = 1; }, 'ReservedWordNonZero', 127, 'rev0 reserved 127');
  expectDecodeError((w) => { w[0] = 9; }, 'UnsupportedSchemaRev', 0, 'schema rev 9');
  expectDecodeError((w) => { w[0] = 1; w[126] = 1; }, 'ReservedWordNonZero', 126, 'rev1 reserved 126');
  expectDecodeError((w) => { w[0] = 1; w[120] = 22; }, 'InvalidEnum', 120, 'rev1 displayOverride 22');
  expectDecodeError((w) => { w[0] = 1; w[121] = 3; }, 'InvalidEnum', 121, 'rev1 textOverflow 3');
  expectDecodeError((w) => { w[0] = 1; w[122] = 7; }, 'InvalidUnit', 122, 'rev1 verticalAlign unit 7');
  expectDecodeError((w) => { w[0] = 1; w[123] = 1; }, 'UnitValueMismatch', 123, 'rev1 verticalAlign unit0 value1');
  expectDecodeError((w) => { w[0] = 1; w[122] = 1; w[123] = 0x7fc00000; }, 'NonFiniteF32', 123, 'rev1 verticalAlign NaN');
  expectDecodeError((w) => { w[0] = 1; w[125] = 0x10; }, 'InvalidTransformPctFlags', 125, 'rev1 transformPctFlags 0x10');
  expectDecodeError((w) => { w[0] = 1; w[124] = 5; }, 'FontChainOutOfRange', 124, 'rev1 fontChainId out of range', { fontChainRegistrySize: 4 });
  expectDecodeError((w) => { w[0] = 1; w[125] = 3; }, 'TransformPctFlagsMismatch', 125, 'rev1 expectedTransformPctFlags mismatch', { expectedTransformPctFlags: 1 });
  expectDecodeError((w) => { w[0] = 2; w[126] = 1 << 20; }, 'InvalidExtrasFlags', 126, 'rev2 bit 20 rejected');
  expectDecodeError((w) => { w[0] = 2; w[126] = 1 << 31; }, 'InvalidExtrasFlags', 126, 'rev2 bit 31 rejected');
  expectDecodeError((w) => { w[0] = 2; w[126] = 17; }, 'InvalidEnum', 126, 'rev2 mixBlendMode 17');
  expectDecodeError((w) => { w[0] = 2; w[126] = 2 << 5; }, 'InvalidEnum', 126, 'rev2 isolation 2');
  expectDecodeError((w) => { w[0] = 2; w[126] = 10 << 15; }, 'InvalidEnum', 126, 'rev2 outlineStyle 10');
  expectDecodeError((w) => { w[0] = 2; w[126] = 1 << 10; }, 'ExtrasRefMismatch', 127, 'rev2 textGradient presence mismatch');
  expectDecodeError((w) => { w[0] = 2; w[126] = 1 << 10; w[127] = 3; }, 'GradientRefOutOfRange', 127, 'rev2 gradient ref out of range', { gradientRegistrySize: 2 });
  expectDecodeError((w) => { w[0] = 3; w[126] = 1 << 21; }, 'InvalidExtrasFlags', 126, 'rev3 bit 21 rejected');

  // Shape errors are plain TypeError / RangeError (never silent success).
  assert.throws(() => decodeStyleRecordV2Strict(new Uint16Array(128)), TypeError);
  assert.throws(() => decodeStyleRecordV2Strict(new Uint32Array(127)), RangeError);
});

// ---- Layout kernel consumes the 128-word record (spec geometry) ------------

test('KT29 layout kernel: content-box border box follows CSS box model (margin + border + padding + content)', () => {
  const rootStyle = encodeStyleRecordV2({
    display: 'block',
    width: { value: 400, unit: 'px' },
    height: { value: 300, unit: 'px' },
  });
  const contentBox = encodeStyleRecordV2({
    display: 'block',
    boxSizing: 'content-box',
    width: { value: 100, unit: 'px' },
    height: { value: 50, unit: 'px' },
    marginTop: { value: 10, unit: 'px' },
    marginRight: { value: 20, unit: 'px' },
    marginBottom: { value: 30, unit: 'px' },
    marginLeft: { value: 40, unit: 'px' },
    paddingTop: { value: 5, unit: 'px' },
    paddingRight: { value: 6, unit: 'px' },
    paddingBottom: { value: 7, unit: 'px' },
    paddingLeft: { value: 8, unit: 'px' },
    borderTopWidth: { value: 2, unit: 'px' },
    borderRightWidth: { value: 3, unit: 'px' },
    borderBottomWidth: { value: 4, unit: 'px' },
    borderLeftWidth: { value: 5, unit: 'px' },
  });

  const run = runLayout([rootStyle, contentBox], [
    { parent: -1, style: 0, external: 1 },
    { parent: 0, style: 1, external: 2 },
  ]);
  assert.equal(run.rc, ERR_OK);
  assert.equal(run.rows.length, 2);

  // Spec: border-box width = content(100) + paddingL(8) + paddingR(6) +
  // borderL(5) + borderR(3) = 122; height = 50 + 5 + 7 + 2 + 4 = 68.
  // Content origin x = marginLeft(40) + borderLeft(5) + paddingLeft(8) = 53;
  // y = marginTop(10) + borderTop(2) + paddingTop(5) = 17.
  const box = run.rows[1];
  assert.equal(box.external, 2);
  assert.deepEqual(box.rectContent, [53, 17, 100, 50], 'content box origin/size');
  assert.deepEqual(box.rectBorder, [40, 10, 122, 68], 'border box origin/size');
  // Margin box width = 122 + marginLeft(40) + marginRight(20) = 182;
  // height = 68 + marginTop(10) + marginBottom(30) = 108.
  assert.equal(box.rectMargin[2], 182, 'margin box width');
  assert.equal(box.rectMargin[3], 108, 'margin box height');
});

test('KT29 layout kernel: border-box sizing keeps declared width/height as border box; percentages resolve against parent', () => {
  const rootStyle = encodeStyleRecordV2({
    display: 'block',
    width: { value: 400, unit: 'px' },
    height: { value: 300, unit: 'px' },
  });
  const borderBox = encodeStyleRecordV2({
    display: 'block',
    boxSizing: 'border-box',
    width: { value: 100, unit: 'px' },
    height: { value: 50, unit: 'px' },
    paddingTop: { value: 10, unit: 'px' },
    paddingRight: { value: 10, unit: 'px' },
    paddingBottom: { value: 10, unit: 'px' },
    paddingLeft: { value: 10, unit: 'px' },
    borderTopWidth: { value: 2, unit: 'px' },
    borderRightWidth: { value: 2, unit: 'px' },
    borderBottomWidth: { value: 2, unit: 'px' },
    borderLeftWidth: { value: 2, unit: 'px' },
  });
  const borderBoxRun = runLayout([rootStyle, borderBox], [
    { parent: -1, style: 0, external: 1 },
    { parent: 0, style: 1, external: 2 },
  ]);
  assert.equal(borderBoxRun.rc, ERR_OK);
  const bb = borderBoxRun.rows[1];
  // border-box declared 100x50: content shrinks to 100-2*(10+2)=76 and
  // 50-2*(10+2)=26 at origin (12, 12).
  assert.deepEqual(bb.rectBorder, [0, 0, 100, 50], 'border box keeps declared size');
  assert.deepEqual(bb.rectContent, [12, 12, 76, 26], 'content box inset by padding + border');

  // 50% x 25% of the 400x300 parent = 200 x 75.
  const pctStyle = encodeStyleRecordV2({
    display: 'block',
    width: { value: 50, unit: '%' },
    height: { value: 25, unit: '%' },
  });
  const pctRun = runLayout([rootStyle, pctStyle], [
    { parent: -1, style: 0, external: 1 },
    { parent: 0, style: 1, external: 2 },
  ]);
  assert.equal(pctRun.rc, ERR_OK);
  assert.deepEqual(pctRun.rows[1].rectBorder, [0, 0, 200, 75], 'percent resolved against parent content box');

  // margin-left/right auto centers a 100px child inside 400px: x = (400-100)/2 = 150.
  const autoMargin = encodeStyleRecordV2({
    display: 'block',
    width: { value: 100, unit: 'px' },
    height: { value: 40, unit: 'px' },
    marginLeft: 'auto',
    marginRight: 'auto',
  });
  const autoRun = runLayout([rootStyle, autoMargin], [
    { parent: -1, style: 0, external: 1 },
    { parent: 0, style: 1, external: 2 },
  ]);
  assert.equal(autoRun.rc, ERR_OK);
  assert.deepEqual(autoRun.rows[1].rectBorder, [150, 0, 100, 40], 'auto horizontal margins center the box');
  assert.deepEqual(autoRun.rows[1].rectMargin, [0, 0, 0, 0], 'auto margin side carries no margin-box extent');
});

test('KT29 layout kernel: flex row distributes free space by flex-grow ratio (1:2 of 300px -> 100px and 200px)', () => {
  const rootStyle = encodeStyleRecordV2({
    display: 'block',
    width: { value: 400, unit: 'px' },
    height: { value: 300, unit: 'px' },
  });
  const container = encodeStyleRecordV2({
    display: 'flex',
    flexDirection: 'row',
    width: { value: 300, unit: 'px' },
    height: { value: 100, unit: 'px' },
  });
  const grow1 = encodeStyleRecordV2({
    display: 'block',
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: { value: 0, unit: 'px' },
  });
  const grow2 = encodeStyleRecordV2({
    display: 'block',
    flexGrow: 2,
    flexShrink: 1,
    flexBasis: { value: 0, unit: 'px' },
  });

  const run = runLayout([rootStyle, container, grow1, grow2], [
    { parent: -1, style: 0, external: 1 },
    { parent: 0, style: 1, external: 2 },
    { parent: 1, style: 2, external: 3 },
    { parent: 1, style: 3, external: 4 },
  ]);
  assert.equal(run.rc, ERR_OK);
  assert.deepEqual(run.rows[1].rectBorder, [0, 0, 300, 100], 'flex container box');
  assert.deepEqual(run.rows[2].rectBorder, [0, 0, 100, 100], 'grow 1 of 3 = 100px');
  assert.deepEqual(run.rows[3].rectBorder, [100, 0, 200, 100], 'grow 2 of 3 = 200px starting at x=100');
});

test('KT29 style-core session + kernel-resolver facade: resolved 128-word rows carry exact spec word values and agree across paths', () => {
  const adapter = styleAdapter();
  const rulesBytes = rulesFromDeclarations(adapter, 'ok', [
    ['display', 'flex'],
    ['width', '60px'],
    ['height', '24px'],
    ['opacity', '0.5'],
    ['z-index', '7'],
    ['flex-grow', '2'],
    ['padding-left', '8px'],
    ['margin-top', '10px'],
    ['text-align', 'center'],
  ]);
  const treeBytes = encodeTreeV2(makeDocument([makeElement('div', { className: 'ok', nodeId: 1 })]), { viewport: VIEWPORT });

  const session = adapter.createSession();
  let sessionRow;
  try {
    session.registerRules(rulesBytes);
    session.setTree(treeBytes);
    session.resolve();
    const outputs = session.readOutputs();
    assert.equal(outputs.nodeCount, 2);
    assert.deepEqual(outputs.errors, [0, 0], 'no per-node kernel errors');
    assert.equal(outputs.nodeErrors.length, 0);
    sessionRow = outputs.records[1];
    assert.ok(sessionRow instanceof Uint32Array);
    assert.equal(sessionRow.length, STYLE_RECORD_V2_STRIDE_WORDS);
  } finally {
    session.dispose();
  }

  // The session path emits rev0 bytes; the resolver facade negotiates rev1 and
  // fills the display override word. Words 1..119 must be identical.
  assert.equal(sessionRow[0], STYLE_RECORD_V2_SCHEMA_REV, 'style-core session emits schema rev 0');
  const { row, error } = resolveRow(rulesBytes, 'ok');
  assert.equal(error, null, 'facade row must carry no kernel error');
  assert.equal(row[0], STYLE_RECORD_V2_SCHEMA_REV_V1, 'facade negotiates rev1');
  assert.equal(row[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE], 5, 'rev1 displayOverride flex = 5');
  for (let word = 1; word < 120; word += 1) {
    assert.equal(row[word], sessionRow[word], `word ${word} must agree between session and facade`);
  }

  // Spec word values from the CSS declarations above.
  assertWordsAt(row, [
    [STYLE_V2_WORD.DISPLAY, 5],
    [STYLE_V2_WORD.POSITION, 1],
    [STYLE_V2_WORD.BOX_SIZING, 1],
    [STYLE_V2_WORD.WIDTH_UNIT, 1],
    [STYLE_V2_WORD.WIDTH_VALUE, 0x42700000],
    [STYLE_V2_WORD.HEIGHT_UNIT, 1],
    [STYLE_V2_WORD.HEIGHT_VALUE, 0x41c00000],
    [STYLE_V2_WORD.MARGIN_TOP_UNIT, 1],
    [STYLE_V2_WORD.MARGIN_TOP_VALUE, 0x41200000],
    [STYLE_V2_WORD.PADDING_LEFT_UNIT, 1],
    [STYLE_V2_WORD.PADDING_LEFT_VALUE, 0x41000000],
    [STYLE_V2_WORD.FLEX_GROW_KIND, 1],
    [STYLE_V2_WORD.FLEX_GROW_VALUE, 0x40000000],
    [STYLE_V2_WORD.FONT_SIZE_KIND, 1],
    [STYLE_V2_WORD.FONT_SIZE_VALUE, 0x41800000],
    [STYLE_V2_WORD.LINE_HEIGHT_KIND, 2],
    [STYLE_V2_WORD.LINE_HEIGHT_VALUE, 0x4199999a],
    [STYLE_V2_WORD.TEXT_ALIGN, 3],
    [STYLE_V2_WORD.Z_INDEX_KIND, 1],
    [STYLE_V2_WORD.Z_INDEX_VALUE, 7],
    [STYLE_V2_WORD.OPACITY_KIND, 1],
    [STYLE_V2_WORD.OPACITY_VALUE, 0x3f000000],
  ], 'facade row');

  // The rev1 row decodes strictly with the typed decoder.
  const decoded = decodeStyleRecordV2Strict(row);
  assert.equal(decoded.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V1);
  assert.equal(decoded.displayOverrideKeyword, 'flex');
});

test('KT29 facade paint words: resolved colors normalize to spec sRGB channels and paint words 86..107 carry them', () => {
  const adapter = styleAdapter();
  const rulesBytes = rulesFromDeclarations(adapter, 'bg', [
    ['background-color', '#ff8000'],
    ['color', 'rgb(51 102 153)'],
    ['border-top-color', 'rgba(0, 128, 255, 0.25)'],
    ['border-top-width', '3px'],
    ['border-top-style', 'solid'],
    ['border-top-left-radius', '12px'],
    ['font-weight', '700'],
    ['visibility', 'hidden'],
  ]);
  const { row, error } = resolveRow(rulesBytes, 'bg');
  assert.equal(error, null);
  assertWordsAt(row, [
    [86, 1], // border-style solid
    [87, 1], // visibility hidden
    [89, 0x3f800000], // bg r = 255/255 = 1
    [90, 0x3f008081], // bg g = 128/255 ≈ 0.5019608
    [91, 0], // bg b = 0
    [92, 0x3f800000], // bg a = 1
    [93, 0x3e4ccccd], // color r = 51/255 = 0.2
    [94, 0x3ecccccd], // color g = 102/255 = 0.4
    [95, 0x3f19999a], // color b = 153/255 = 0.6
    [96, 0x3f800000], // color a = 1
    [97, 0], // border color r = 0
    [98, 0x3f008081], // border color g = 128/255
    [99, 0x3f800000], // border color b = 255/255 = 1
    [100, 0x3e800000], // border color a = 0.25
    [101, 0x41400000], // radius TL = 12
    [106, 0x442f0000], // font-weight 700
  ], 'paint words');

  // Spec cross-check: g = 128/255, r = 51/255, b = 153/255, a = 0.25.
  assertNear(bitsF32(row[90]), 128 / 255, 'bg g channel');
  assertNear(bitsF32(row[93]), 51 / 255, 'color r channel');
  assertNear(bitsF32(row[94]), 102 / 255, 'color g channel');
  assertNear(bitsF32(row[95]), 153 / 255, 'color b channel');
  assertNear(bitsF32(row[100]), 0.25, 'border alpha');
});

test('KT29 value kernel: length/color/transform/filter/transition/animation parsers return spec values (f32 tolerance 1e-4)', () => {
  const values = createValueCoreAdapter({ exports: EXPORTS, memory: MEMORY });

  // Lengths: unit + f32 value.
  assert.deepEqual(values.parseLength('12.5px'), { value: 12.5, unit: 'px' });
  assert.deepEqual(values.parseLength('2em'), { value: 2, unit: 'em' });
  assert.deepEqual(values.parseLength('1.5rem'), { value: 1.5, unit: 'rem' });
  assert.deepEqual(values.parseLength('50%'), { value: 50, unit: '%' });
  assert.deepEqual(values.parseLength('25vw'), { value: 25, unit: 'vw' });
  assert.deepEqual(values.parseLength('-2.5em'), { value: -2.5, unit: 'em' });
  assert.deepEqual(values.parseLength('auto'), { value: 0, unit: 'auto' });
  assert.deepEqual(values.parseLength('none'), { value: 0, unit: 'none' });
  assert.deepEqual(values.parseLength('calc(50% - 10px)'), { value: 0, unit: 'calc', expression: 'calc(50% - 10px)' });

  // Colors: channels normalized 0..1.
  const hex = values.parseColor('#ff8000');
  assertNear(hex.r, 1, 'hex r');
  assertNear(hex.g, 128 / 255, 'hex g');
  assertNear(hex.b, 0, 'hex b');
  assertNear(hex.a, 1, 'hex a');
  const rgb = values.parseColor('rgb(51 102 153)');
  assertNear(rgb.r, 51 / 255, 'rgb r');
  assertNear(rgb.g, 102 / 255, 'rgb g');
  assertNear(rgb.b, 153 / 255, 'rgb b');
  const rgba = values.parseColor('rgba(0, 128, 255, 0.25)');
  assertNear(rgba.r, 0, 'rgba r');
  assertNear(rgba.g, 128 / 255, 'rgba g');
  assertNear(rgba.b, 1, 'rgba b');
  assertNear(rgba.a, 0.25, 'rgba a');
  const hsl = values.parseColor('hsl(120 100% 50%)');
  assertNear(hsl.r, 0, 'hsl r');
  assertNear(hsl.g, 1, 'hsl g');
  assertNear(hsl.b, 0, 'hsl b');
  const current = values.parseColor('currentcolor', { currentColor: 'rgb(10 20 30)' });
  assertNear(current.r, 10 / 255, 'currentColor r');
  assertNear(current.g, 20 / 255, 'currentColor g');
  assertNear(current.b, 30 / 255, 'currentColor b');

  // Transforms: 2D matrix [a, b, c, d, tx, ty] per CSS matrix composition.
  const translateScale = values.parseTransform('translate(10px, 20px) scale(2)');
  assert.deepEqual(Array.from(translateScale), [2, 0, 0, 2, 10, 20], 'translate then scale');
  const rotate90 = values.parseTransform('rotate(90deg)');
  assertNear(rotate90[0], 0, 'rotate90 a', 1e-6);
  assertNear(rotate90[1], 1, 'rotate90 b', 1e-6);
  assertNear(rotate90[2], -1, 'rotate90 c', 1e-6);
  assertNear(rotate90[3], 0, 'rotate90 d', 1e-6);
  const rotate45pct = values.parseTransform('rotate(45deg) translateX(50%)', { viewport: { width: 400, height: 300 } });
  const root2 = Math.SQRT1_2;
  assertNear(rotate45pct.matrix[0], root2, 'rot45 a');
  assertNear(rotate45pct.matrix[1], root2, 'rot45 b');
  assertNear(rotate45pct.matrix[2], -root2, 'rot45 c');
  assertNear(rotate45pct.matrix[3], root2, 'rot45 d');
  // translateX(50%) contributes 50% of width; rotated by 45deg the resolved
  // percentage vector becomes [50*cos45, 50*sin45] = [35.3553, 35.3553].
  assertNear(rotate45pct.pctW[0], 50 * root2, 'rot45 pctW x');
  assertNear(rotate45pct.pctW[1], 50 * root2, 'rot45 pctW y');
  const emTransform = values.parseTransform('translateX(2em) scale(1.5)', { parentFontSize: 16, rootFontSize: 16 });
  assertNear(emTransform[0], 1.5, 'em scale a');
  assertNear(emTransform[4], 32, 'em translateX = 2*16px');
  // CSS skew(ax, ay) = matrix(1, tan(ay), tan(ax), 1, 0, 0): the second
  // matrix entry is the y-axis skew (b = tan(ay)) and the third is the x-axis
  // skew (c = tan(ax)).
  const skew = values.parseTransform('skew(30deg, 15deg)');
  assertNear(skew[1], Math.tan(Math.PI / 12), 'skew b = tan(15deg)');
  assertNear(skew[2], Math.tan(Math.PI / 6), 'skew c = tan(30deg)');

  // Filters: kind + value pairs.
  assert.deepEqual(values.parseFilterList('blur(4px) brightness(0.5) hue-rotate(90deg)'), [
    { type: 'blur', value: 4 },
    { type: 'brightness', value: 0.5 },
    { type: 'hue-rotate', value: 90 },
  ]);
  const shadow = values.parseFilterList('drop-shadow(2px 4px 6px rgba(0,0,0,0.5))');
  assert.equal(shadow.length, 1);
  assert.equal(shadow[0].type, 'drop-shadow');
  assertNear(shadow[0].offsetX, 2, 'shadow offsetX');
  assertNear(shadow[0].offsetY, 4, 'shadow offsetY');
  assertNear(shadow[0].blur, 6, 'shadow blur');
  assertNear(shadow[0].color.a, 0.5, 'shadow alpha');

  // Easing keywords + shorthands.
  const transition = values.parseTransitionShorthand('opacity 200ms cubic-bezier(0.1, 0.2, 0.3, 0.4)');
  assert.equal(transition.property, 'opacity');
  assertNear(transition.duration, 0.2, 'transition duration seconds');
  assert.equal(transition.timingFunction, 'cubic-bezier(0.1, 0.2, 0.3, 0.4)');
  const animation = values.parseAnimationShorthand('pulse 2s linear 0s 3 alternate both running');
  assert.equal(animation.name, 'pulse');
  assertNear(animation.duration, 2, 'animation duration');
  assert.equal(animation.timingFunction, 'linear');
  assert.equal(animation.iterationCount, 3);
  assert.equal(animation.direction, 'alternate');
  assert.equal(animation.fillMode, 'both');
  assert.equal(animation.playState, 'running');
});

test('KT29 inline kernel CSSOM: parse/expand/serialize produce exact CSS text and longhand triples through bound provider', () => {
  const inline = createInlineCoreAdapter({ exports: EXPORTS, memory: MEMORY });
  assert.deepEqual(inline.parseCssText('margin: 10px 20px; color: red'), [
    ['marginTop', '10px', ''],
    ['marginRight', '20px', ''],
    ['marginBottom', '10px', ''],
    ['marginLeft', '20px', ''],
    ['color', 'red', ''],
  ]);
  assert.deepEqual(inline.parseCssText(''), [], 'empty cssText parses to zero entries');
  assert.deepEqual(inline.expandNewProperty('padding', '4px 8px', ''), {
    invalid: false,
    entries: [
      ['paddingTop', '4px', ''],
      ['paddingRight', '8px', ''],
      ['paddingBottom', '4px', ''],
      ['paddingLeft', '8px', ''],
    ],
  });
  assert.deepEqual(inline.expandNewProperty('color', 'notacolor!!', ''), { invalid: true, entries: [] });
  assert.equal(inline.validateLonghand('color', 'red'), true);
  assert.equal(inline.validateLonghand('color', 'notacolor!!'), false);
  assert.equal(
    inline.serializeEntries([['marginTop', '10px', ''], ['marginRight', '20px', '']]),
    'margin-top: 10px; margin-right: 20px',
  );

  // CSSOM declaration routes through the bound kernel provider.
  const previous = getInlineCoreAdapterProvider();
  try {
    setInlineCoreAdapterProvider(() => inline);
    const decl = new VStyleDeclaration();
    decl.setProperty('margin', '10px 20px');
    decl.setProperty('color', 'red');
    assert.equal(decl.cssText, 'margin-top: 10px; margin-right: 20px; margin-bottom: 10px; margin-left: 20px; color: red');
    assert.equal(decl.getPropertyValue('margin-left'), '20px');
    decl.cssText = 'padding: 1px 2px 3px 4px; color: blue';
    assert.deepEqual(decl._entriesArray(), [
      ['paddingTop', '1px', ''],
      ['paddingRight', '2px', ''],
      ['paddingBottom', '3px', ''],
      ['paddingLeft', '4px', ''],
      ['color', 'blue', ''],
    ]);
  } finally {
    setInlineCoreAdapterProvider(previous);
  }
  assert.equal(getInlineCoreAdapterProvider(), previous, 'inline provider restored after CSSOM binding');
});

test('KT29 animation kernel easing: linear and CSS ease cubic-bezier(0.25, 0.1, 0.25, 1) sample opacity per spec curve', () => {
  const anim = createAnimKernelAdapter({ core: { exports: EXPORTS, memory: MEMORY } });
  const keyframes = [{
    name: 'fade',
    frames: [
      { offset: 0, declarations: 'opacity: 0' },
      { offset: 1, declarations: 'opacity: 1' },
    ],
  }];
  const keyframesWords = encodeKey1Keyframes({ keyframes });

  const styleRow = encodeStyleRecordV2({ opacity: 0.9, fontSize: 16 });
  styleRow[116] = 1; // animations side-table ref word
  assertWordsAt(styleRow, [
    [STYLE_V2_WORD.FONT_SIZE_KIND, 1],
    [STYLE_V2_WORD.FONT_SIZE_VALUE, 0x41800000],
    [STYLE_V2_WORD.OPACITY_KIND, 1],
    [STYLE_V2_WORD.OPACITY_VALUE, 0x3f666666],
    [116, 1],
  ], 'animation style row');

  const sampleAt = (easing, timeMs) => {
    const tables = createSideTables();
    tables.animations = [{
      entries: [{
        entryKind: 1,
        keyframesRef: 1,
        propertyId: 0,
        duration: 1,
        delay: 0,
        ...easing,
        iterationKind: 1,
        iterationCount: 1,
        direction: 1,
        fillMode: 1,
        playState: 1,
        easingStops: [],
      }],
    }];
    const ust1Bytes = encodeUst1({ tables, strings: ['fade'], styleCount: 0 });
    const result = anim.sampleOnce({
      ust1: packUst1SideTables(ust1Bytes),
      keyframes: keyframesWords,
      styleRows: [styleRow],
      nodeRows: [{ nodeId: 1, styleRow: 0 }],
      timeMs,
      flags: 1,
    });
    assert.equal(result.status, 0, `sample status at ${timeMs}ms`);
    return bitsF32(result.rows[0][STYLE_V2_WORD.OPACITY_VALUE]);
  };

  const linear = {
    easingKind: 1, easingKeyword: 1, bezierX1: 0, bezierY1: 0,
    bezierX2: 0, bezierY2: 0, stepsCount: 0, stepsPosition: 0,
  };
  const ease = {
    easingKind: 1, easingKeyword: 2, bezierX1: 0, bezierY1: 0,
    bezierX2: 0, bezierY2: 0, stepsCount: 0, stepsPosition: 0,
  };

  // Linear: opacity is exactly the keyframe interpolation factor at t in [0,1].
  for (const [timeMs, expected] of [[0, 0], [250, 0.25], [500, 0.5], [750, 0.75]]) {
    assertNear(sampleAt(linear, timeMs), expected, `linear opacity at ${timeMs}ms`, 1e-5);
  }
  assertNear(sampleAt(linear, 1000), 0.9, 'final keyframe opacity', 1e-5);

  // CSS `ease` = cubic-bezier(0.25, 0.1, 0.25, 1): y at x = 0.25, 0.5, 0.75.
  assertNear(sampleAt(ease, 0), 0, 'ease opacity at 0ms', 1e-5);
  assertNear(sampleAt(ease, 250), 0.4085106, 'ease opacity at 250ms');
  assertNear(sampleAt(ease, 500), 0.8024034, 'ease opacity at 500ms');
  assertNear(sampleAt(ease, 750), 0.9604590, 'ease opacity at 750ms');
  assertNear(sampleAt(ease, 1000), 0.9, 'ease final keyframe opacity', 1e-5);

  // cubic-bezier(0, 0, 1, 1) is the identity curve -> linear progression.
  const identity = {
    easingKind: 2, easingKeyword: 0, bezierX1: 0, bezierY1: 0,
    bezierX2: 1, bezierY2: 1, stepsCount: 0, stepsPosition: 0,
  };
  assertNear(sampleAt(identity, 250), 0.25, 'identity bezier at 250ms', 1e-5);
  assertNear(sampleAt(identity, 500), 0.5, 'identity bezier at 500ms', 1e-5);
});

// ---- Negative / fail-closed cases ------------------------------------------

test('KT29 layout kernel rejects corrupted 128-word records fail-closed (ERR_STYLE_DECODE 11, never silent success)', () => {
  const base = Array.from(encodeStyleRecordV2({
    display: 'block',
    width: { value: 100, unit: 'px' },
    height: { value: 50, unit: 'px' },
  }));
  const mutate = (fn) => {
    const words = base.slice();
    fn(words);
    return words;
  };
  assert.equal(layoutRcForWords(base), ERR_OK, 'baseline record decodes');

  const rejected = [
    ['reserved word 120', mutate((w) => { w[120] = 1; })],
    ['reserved word 127', mutate((w) => { w[127] = 1; })],
    ['unsupported schema rev 9', mutate((w) => { w[0] = 9; })],
    ['display enum code 99', mutate((w) => { w[STYLE_V2_WORD.DISPLAY] = 99; })],
    ['unknown width unit tag 99', mutate((w) => { w[STYLE_V2_WORD.WIDTH_UNIT] = 99; })],
    ['NaN width payload', mutate((w) => { w[STYLE_V2_WORD.WIDTH_VALUE] = 0x7fc00000; })],
    ['+Infinity height payload', mutate((w) => { w[STYLE_V2_WORD.HEIGHT_VALUE] = 0x7f800000; })],
    ['unit auto on non-auto-capable padding-left', mutate((w) => { w[STYLE_V2_WORD.PADDING_LEFT_UNIT] = 7; })],
    ['unknown flexGrow kind 5', mutate((w) => { w[STYLE_V2_WORD.FLEX_GROW_KIND] = 5; })],
    ['unknown lineHeight kind 9', mutate((w) => { w[STYLE_V2_WORD.LINE_HEIGHT_KIND] = 9; })],
    ['unknown zIndex kind 9', mutate((w) => { w[STYLE_V2_WORD.Z_INDEX_KIND] = 9; })],
    ['rev1 reserved 126 non-zero', mutate((w) => { w[0] = 1; w[126] = 1; })],
    ['rev1 verticalAlign unit 0 with non-zero value', mutate((w) => { w[0] = 1; w[123] = 1; })],
    ['rev1 transformPctFlags 0x10', mutate((w) => { w[0] = 1; w[125] = 0x10; })],
    ['rev2 extras bit 20 rejected', mutate((w) => { w[0] = 2; w[126] = 1 << 20; })],
    ['rev2 mixBlendMode 17', mutate((w) => { w[0] = 2; w[126] = 17; })],
    ['rev2 isolation 2', mutate((w) => { w[0] = 2; w[126] = 2 << 5; })],
    ['rev2 outlineStyle 10', mutate((w) => { w[0] = 2; w[126] = 10 << 15; })],
    ['rev2 textGradient presence/ref mismatch', mutate((w) => { w[0] = 2; w[126] = 1 << 10; })],
    ['rev3 reserved bit 21', mutate((w) => { w[0] = 3; w[126] = 1 << 21; })],
  ];
  for (const [label, words] of rejected) {
    assert.equal(layoutRcForWords(words), ERR_STYLE_DECODE, `${label} must fail closed with ERR_STYLE_DECODE`);
  }

  // Valid rev1/rev2/rev3 records still decode (positive control).
  assert.equal(layoutRcForWords(mutate((w) => { w[0] = 1; w[122] = 1; w[123] = 0x41200000; })), ERR_OK, 'valid rev1 record');
  assert.equal(layoutRcForWords(mutate((w) => { w[0] = 2; w[126] = (4 << 15) | (1 << 5) | 1; })), ERR_OK, 'valid rev2 record');
  assert.equal(layoutRcForWords(mutate((w) => { w[0] = 3; w[126] = 1 << 20; })), ERR_OK, 'valid rev3 record');
});

test('KT29 style core adapter fails closed: session statuses, fault-injected exports and missing exports raise typed StyleCoreAdapterError', () => {
  const adapter = styleAdapter();
  const rulesBytes = rulesFromDeclarations(adapter, 'ok', [['display', 'flex']]);
  const treeBytes = encodeTreeV2(makeDocument([makeElement('div', { className: 'ok', nodeId: 1 })]), { viewport: VIEWPORT });

  const expectStyleError = (fn, expectedCode, label) => {
    assert.throws(
      fn,
      (error) => {
        assert.ok(error instanceof StyleCoreAdapterError, `${label}: expected StyleCoreAdapterError`);
        assert.equal(error.name, 'StyleCoreAdapterError', label);
        assert.equal(error.code, expectedCode, `${label}: code`);
        return true;
      },
      label,
    );
  };

  // Session state machine: resolve without rules/tree, bad bytes, disposed read.
  {
    const session = adapter.createSession();
    try {
      session.setTree(treeBytes);
      expectStyleError(() => session.resolve(), STYLE_CORE_ADAPTER_ERROR.RULES_NOT_SET, 'resolve without rules');
    } finally {
      session.dispose();
    }
  }
  {
    const session = adapter.createSession();
    try {
      session.registerRules(rulesBytes);
      expectStyleError(() => session.resolve(), STYLE_CORE_ADAPTER_ERROR.TREE_NOT_SET, 'resolve without tree');
    } finally {
      session.dispose();
    }
  }
  {
    const session = adapter.createSession();
    try {
      expectStyleError(() => session.registerRules(new Uint8Array([1, 2, 3, 4])), STYLE_CORE_ADAPTER_ERROR.APR1_REJECTED, 'truncated APR1 rules');
    } finally {
      session.dispose();
    }
  }
  {
    const session = adapter.createSession();
    try {
      session.registerRules(rulesBytes);
      expectStyleError(() => session.setTree(new Uint8Array([1, 2, 3, 4])), STYLE_CORE_ADAPTER_ERROR.TREE_REJECTED, 'bad AST1 magic');
    } finally {
      session.dispose();
    }
  }
  {
    const session = adapter.createSession();
    session.dispose();
    expectStyleError(() => session.readOutputs(), STYLE_CORE_ADAPTER_ERROR.DISPOSED, 'read after dispose');
  }

  // Fault-injected export wrappers: wasm exports are non-writable, so the
  // wrapper is a fresh plain object spreading the real exports and overriding
  // specific functions.
  const wrappedExports = (overrides) => ({ ...EXPORTS, memory: MEMORY, ...overrides });

  {
    const faultAdapter = createStyleCoreAdapter({
      exports: wrappedExports({ air_style_resolve: () => 10 }),
      memory: MEMORY,
    });
    const session = faultAdapter.createSession();
    try {
      session.registerRules(rulesBytes);
      session.setTree(treeBytes);
      expectStyleError(() => session.resolve(), STYLE_CORE_ADAPTER_ERROR.BAD_HANDLE, 'injected resolve status 10');
    } finally {
      session.dispose();
    }
  }
  {
    const faultAdapter = createStyleCoreAdapter({
      exports: wrappedExports({ air_style_styles_ptr: () => 0 }),
      memory: MEMORY,
    });
    const session = faultAdapter.createSession();
    try {
      session.registerRules(rulesBytes);
      session.setTree(treeBytes);
      session.resolve();
      expectStyleError(() => session.readOutputs(), STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION, 'injected null styles_ptr');
    } finally {
      session.dispose();
    }
  }
  {
    const faultAdapter = createStyleCoreAdapter({
      exports: wrappedExports({ air_style_resolve: () => { throw new Error('injected kernel trap'); } }),
      memory: MEMORY,
    });
    const session = faultAdapter.createSession();
    try {
      session.registerRules(rulesBytes);
      session.setTree(treeBytes);
      expectStyleError(() => session.resolve(), STYLE_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED, 'injected resolve throw');
    } finally {
      session.dispose();
    }
  }
  {
    const faultAdapter = createStyleCoreAdapter({
      exports: wrappedExports({ air_style_input_ensure: () => 0 }),
      memory: MEMORY,
    });
    const session = faultAdapter.createSession();
    try {
      expectStyleError(() => session.registerRules(rulesBytes), STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION, 'injected input_ensure 0');
    } finally {
      session.dispose();
    }
  }
  {
    const badAbi = createStyleCoreAdapter;
    expectStyleError(
      () => badAbi({ exports: wrappedExports({ air_style_abi_version: () => 99 }), memory: MEMORY }),
      STYLE_CORE_ADAPTER_ERROR.ABI_VERSION_MISMATCH,
      'injected wrong style ABI',
    );
  }
  {
    const missing = { ...EXPORTS, memory: MEMORY };
    delete missing.air_style_resolve;
    expectStyleError(
      () => createStyleCoreAdapter({ exports: missing, memory: MEMORY }),
      STYLE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      'missing air_style_resolve export',
    );
  }
  {
    const missing = { ...EXPORTS, memory: MEMORY };
    delete missing.air_style_styles_ptr;
    expectStyleError(
      () => createStyleCoreAdapter({ exports: missing, memory: MEMORY }),
      STYLE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      'missing air_style_styles_ptr export',
    );
  }
  expectStyleError(() => createStyleCoreAdapter(null), STYLE_CORE_ADAPTER_ERROR.INVALID_SOURCE, 'null source');
});

test('KT29 value and inline adapters fail closed on fault-injected exports and invalid inputs (typed errors, never silent success)', () => {
  const expectValueError = (fn, expectedCode, label) => {
    assert.throws(
      fn,
      (error) => {
        assert.ok(error instanceof ValueCoreAdapterError, `${label}: expected ValueCoreAdapterError`);
        assert.equal(error.name, 'ValueCoreAdapterError', label);
        assert.equal(error.code, expectedCode, `${label}: code`);
        return true;
      },
      label,
    );
  };
  const expectInlineError = (fn, expectedCode, label) => {
    assert.throws(
      fn,
      (error) => {
        assert.ok(error instanceof InlineCoreAdapterError, `${label}: expected InlineCoreAdapterError`);
        assert.equal(error.name, 'InlineCoreAdapterError', label);
        assert.equal(error.code, expectedCode, `${label}: code`);
        return true;
      },
      label,
    );
  };

  const values = createValueCoreAdapter({ exports: EXPORTS, memory: MEMORY });
  // Invalid CSS values: null in loose mode, typed error in strict mode.
  assert.equal(values.parseLength('nope'), null);
  expectValueError(() => values.parseLength('nope', { strict: true }), VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE, 'strict invalid length');
  expectValueError(() => values.parseLength(42), VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID, 'non-string length');
  expectValueError(() => values.parseColor(null), VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID, 'non-string color');

  // Fault-injected kernel status: error slot mismatch fails closed as
  // KERNEL_FAILURE; aligned status 4 maps to LIMIT_EXCEEDED; unknown 77 stays
  // KERNEL_FAILURE (never silent success).
  {
    const fault = { ...EXPORTS, memory: MEMORY, air_style_value_parse_length: () => 4 };
    const adapter = createValueCoreAdapter({ exports: fault, memory: MEMORY });
    expectValueError(() => adapter.parseLength('12px'), VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE, 'status 4 with mismatched error slot');
  }
  {
    const fault = {
      ...EXPORTS,
      memory: MEMORY,
      air_style_value_parse_length: () => 4,
      air_style_value_error_code: () => 4,
    };
    const adapter = createValueCoreAdapter({ exports: fault, memory: MEMORY });
    expectValueError(() => adapter.parseLength('12px'), VALUE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED, 'aligned status 4');
  }
  {
    const fault = {
      ...EXPORTS,
      memory: MEMORY,
      air_style_value_parse_length: () => 77,
      air_style_value_error_code: () => 77,
    };
    const adapter = createValueCoreAdapter({ exports: fault, memory: MEMORY });
    expectValueError(() => adapter.parseLength('12px'), VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE, 'unknown status 77');
  }
  {
    const fault = {
      ...EXPORTS,
      memory: MEMORY,
      air_style_value_parse_color: () => 2,
      air_style_value_error_code: () => 2,
    };
    const adapter = createValueCoreAdapter({ exports: fault, memory: MEMORY });
    assert.equal(adapter.parseColor('bogus'), null, 'loose invalid color returns null');
    expectValueError(() => adapter.parseColor('bogus', { strict: true }), VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE, 'strict invalid color');
  }
  {
    const missing = { ...EXPORTS, memory: MEMORY };
    delete missing.air_style_value_parse_length;
    expectValueError(
      () => createValueCoreAdapter({ exports: missing, memory: MEMORY }),
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      'missing value export',
    );
  }
  {
    const wrongAbi = { ...EXPORTS, memory: MEMORY, air_style_value_abi_version: () => 7 };
    expectValueError(
      () => createValueCoreAdapter({ exports: wrongAbi, memory: MEMORY }),
      VALUE_CORE_ADAPTER_ERROR.ABI_MISMATCH,
      'wrong value ABI',
    );
  }

  // Inline adapter: invalid declaration is reported (never silently accepted),
  // injected kernel statuses map to typed errors.
  {
    const fault = { ...EXPORTS, memory: MEMORY, air_style_inline_serialize_entries: () => 4 };
    const adapter = createInlineCoreAdapter({ exports: fault, memory: MEMORY });
    expectInlineError(() => adapter.serializeEntries([['color', 'red', '']]), INLINE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED, 'inline serialize status 4');
  }
  {
    const fault = { ...EXPORTS, memory: MEMORY, air_style_inline_serialize_entries: () => 77 };
    const adapter = createInlineCoreAdapter({ exports: fault, memory: MEMORY });
    expectInlineError(() => adapter.serializeEntries([['color', 'red', '']]), INLINE_CORE_ADAPTER_ERROR.KERNEL_ERROR, 'inline serialize status 77');
  }
  {
    const fault = { ...EXPORTS, memory: MEMORY, air_style_inline_parse_css_text: () => 4 };
    const adapter = createInlineCoreAdapter({ exports: fault, memory: MEMORY });
    expectInlineError(() => adapter.parseCssText('color: red'), INLINE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED, 'inline parse status 4');
  }
  {
    const fault = { ...EXPORTS, memory: MEMORY, air_style_inline_parse_css_text: () => 11 };
    const adapter = createInlineCoreAdapter({ exports: fault, memory: MEMORY });
    expectInlineError(() => adapter.parseCssText('color: red'), INLINE_CORE_ADAPTER_ERROR.OUT_OF_BOUNDS, 'inline parse status 11');
  }
  {
    const fault = { ...EXPORTS, memory: MEMORY, air_style_inline_parse_css_text: () => 12 };
    const adapter = createInlineCoreAdapter({ exports: fault, memory: MEMORY });
    expectInlineError(() => adapter.parseCssText('color: red'), INLINE_CORE_ADAPTER_ERROR.MISALIGNED, 'inline parse status 12');
  }
  {
    const missing = { ...EXPORTS, memory: MEMORY };
    delete missing.air_style_inline_serialize_entries;
    const adapter = createInlineCoreAdapter({ exports: missing, memory: MEMORY });
    expectInlineError(
      () => adapter.serializeEntries([['color', 'red', '']]),
      INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      'missing inline serialize export at call time',
    );
  }
  {
    const missing = { ...EXPORTS, memory: MEMORY };
    delete missing.air_style_inline_parse_css_text;
    expectInlineError(
      () => createInlineCoreAdapter({ exports: missing, memory: MEMORY }),
      INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      'missing inline parse export at creation',
    );
  }
});
