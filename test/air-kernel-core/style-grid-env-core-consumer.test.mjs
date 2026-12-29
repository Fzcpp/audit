/**
 * M244 unified-core M236 style gridTracks + env() safe-area acceptance test
 * (pure Node, read-only on committed artifacts).
 *
 * M236 merged gridTracks side-table emission and env(safe-area-inset-*)
 * resolution into audit-style-kernel (standalone dist 674783 B, sha256
 * 3e7a69e13b07dd4a8e346c2e25d90458b58723e54d1459020debf335cb8fc2ec, 15
 * air_style_* functions). M244 rebuilt both committed unified core profiles
 * deterministically against that kernel: v1 dist/audit_core.wasm 1707811 B
 * sha256 a75d7d164dbb392e7322199283f515a79270f7d0b715c6bf45f8720cab8bc46f
 * (112 exports / abi 1 / 0x7e), v2 dist-v2/audit_core.wasm 2278696 B sha256
 * 1ad647b431f93dadf61cd3eea990d0cafa0b9679eb33dabe92982a4f3afe0efc
 * (159 exports = 156 functions / abi 2 / 0xffe); the style namespace still
 * exposes 15 air_style_* functions in both profiles.
 *
 * Pins through both committed cores (`dist/` and `dist-v2/`):
 *   - the linked style namespace emits non-empty gridTracks side-table rows
 *     (UST1 gridTracks field mask 0x1f with autoColumns + autoRows) and the
 *     whole 128-word record array, per-node errors and side-table bytes are
 *     identical to the standalone M236 style kernel on the same rules+tree;
 *   - env(safe-area-inset-*) resolves from the AST1 safe-area header
 *     (TREE_FLAG_SAFE_AREA_INSETS + four f64 insets) like the standalone
 *     kernel, and differs from the no-insets arm;
 *   - unknown env() without a fallback fails closed (node error 2, zeroed
 *     row) inside the unified core.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { decodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el } from '../air-style/helpers.mjs';
import { encodeTree, elementNodeIndices } from '../air-style-kernel/tree-encode.mjs';
import { decodeSideTables } from '../air-style-kernel/wasm.mjs';

const V1_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const V2_WASM_URL = new URL('../../crates/audit-core/dist-v2/audit_core.wasm', import.meta.url);
const STYLE_WASM_URL = new URL(
  '../../crates/audit-style-kernel/dist/audit_style_kernel.wasm',
  import.meta.url,
);

const VIEWPORT = { width: 1000, height: 800 };
const INSETS = Object.freeze({ top: 47, right: 5, bottom: 34, left: 2 });

function readBytes(url) {
  const buf = readFileSync(url);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
}

function rulesToApr1(rules) {
  const tableRules = rules.map((rule, index) => {
    const ast = parseSelectorList(rule.selector);
    const declarations = Object.entries(rule.declarations).map(([prop, value]) => ({
      prop,
      value: String(value),
      important: false,
    }));
    return {
      selector: ast,
      declarations,
      media: rule.media === undefined ? null : rule.media,
      specificity: ast.specificity,
      order: index,
    };
  });
  return encodePrecompiledRules({ version: 1, rules: tableRules });
}

function runStyleOnExports(exports, rulesBytes, treeBytes) {
  const session = exports.air_style_session_new();
  try {
    const writeInput = (bytes) => {
      const ptr = exports.air_style_input_ensure(bytes.length);
      assert.notEqual(ptr, 0, `air_style_input_ensure(${bytes.length}) returned 0`);
      new Uint8Array(exports.memory.buffer, ptr, bytes.length).set(bytes);
      return ptr;
    };
    const rulesPtr = writeInput(rulesBytes);
    const rulesStatus = exports.air_style_register_rules(session, rulesPtr, rulesBytes.length);
    const treePtr = writeInput(treeBytes);
    const treeStatus = exports.air_style_set_tree(session, treePtr, treeBytes.length);
    let status = 0;
    if (rulesStatus === 0 && treeStatus === 0) status = exports.air_style_resolve(session);
    const nodeCount = exports.air_style_node_count(session);
    const records = [];
    const stylesPtr = exports.air_style_styles_ptr(session);
    if (nodeCount > 0 && stylesPtr !== 0) {
      const flat = new Uint32Array(exports.memory.buffer, stylesPtr, nodeCount * 128);
      for (let i = 0; i < nodeCount; i += 1) {
        records.push(Array.from(flat.slice(i * 128, (i + 1) * 128)));
      }
    }
    const errors = [];
    const errorsPtr = exports.air_style_errors_ptr(session);
    if (nodeCount > 0 && errorsPtr !== 0) {
      const errView = new Uint32Array(exports.memory.buffer, errorsPtr, nodeCount);
      for (let i = 0; i < nodeCount; i += 1) errors.push(errView[i]);
    }
    let sideBytes = new Uint8Array(0);
    const sidePtr = exports.air_style_side_bytes_ptr(session);
    const sideLen = exports.air_style_side_bytes_len(session);
    if (sidePtr !== 0 && sideLen > 0) {
      sideBytes = new Uint8Array(exports.memory.buffer, sidePtr, sideLen).slice();
    }
    return { status, rulesStatus, treeStatus, nodeCount, records, errors, sideBytes };
  } finally {
    exports.air_style_session_free(session);
  }
}

const RULES = [
  { selector: '.g-cols', declarations: { display: 'grid', 'grid-template-columns': '1fr 1fr' } },
  {
    selector: '.g-both',
    declarations: {
      display: 'grid',
      'grid-template-columns': '1fr',
      'grid-auto-columns': '40px',
      'grid-auto-rows': '20px',
    },
  },
  { selector: '.e-pad', declarations: { 'padding-left': 'calc(10px + env(safe-area-inset-left))' } },
  { selector: '.e-fb', declarations: { 'padding-left': 'env(unknown-var, 12px)' } },
  { selector: '.e-nofb', declarations: { width: 'env(no-such-var)' } },
];
const RULES_BYTES = rulesToApr1(RULES);
const ROOT = doc(RULES.map((rule) => el('div', { className: rule.selector.slice(1) })));
const TREE_BYTES = encodeTree(ROOT, { viewport: VIEWPORT, safeAreaInsets: INSETS });
const LEGACY_TREE_BYTES = encodeTree(ROOT, { viewport: VIEWPORT });
const BY_CLASS = new Map();
for (const { node, index } of elementNodeIndices(ROOT)) BY_CLASS.set(node.className, index);

function f32Bits(value) {
  return new Uint32Array(new Float32Array([value]).buffer)[0];
}

for (const [label, url] of [['v1', V1_WASM_URL], ['v2', V2_WASM_URL]]) {
  test(`M244 ${label} core style namespace emits M236 gridTracks + env() parity with the standalone style kernel`, async () => {
    const coreBytes = readBytes(url);
    const { instance: coreInstance } = await WebAssembly.instantiate(coreBytes, {});
    const coreExports = coreInstance.exports;
    const { instance: styleInstance } = await WebAssembly.instantiate(readBytes(STYLE_WASM_URL), {});
    const styleExports = styleInstance.exports;

    for (const name of [
      'air_style_abi_version',
      'air_style_session_new',
      'air_style_session_free',
      'air_style_input_ensure',
      'air_style_register_rules',
      'air_style_set_tree',
      'air_style_resolve',
      'air_style_side_bytes_ptr',
      'air_style_side_bytes_len',
    ]) {
      assert.equal(typeof coreExports[name], 'function', `${label} core must export ${name}`);
    }
    assert.equal(coreExports.air_style_abi_version(), 1, `${label} style namespace ABI version`);

    const coreRun = runStyleOnExports(coreExports, RULES_BYTES, TREE_BYTES);
    const styleRun = runStyleOnExports(styleExports, RULES_BYTES, TREE_BYTES);

    assert.equal(coreRun.status, 0, `${label} resolve status`);
    assert.equal(coreRun.rulesStatus, 0, `${label} register_rules status`);
    assert.equal(coreRun.treeStatus, 0, `${label} set_tree status (safe-area header accepted)`);
    assert.equal(coreRun.nodeCount, styleRun.nodeCount, `${label} node count`);

    // Whole-output parity with the standalone M236 style kernel: records,
    // per-node errors and the UST1 side-table bytes must be identical.
    assert.deepEqual(coreRun.errors, styleRun.errors, `${label} error codes match standalone`);
    assert.deepEqual(coreRun.records, styleRun.records, `${label} 128-word records match standalone`);
    assert.deepEqual(coreRun.sideBytes, styleRun.sideBytes, `${label} UST1 side-table bytes match standalone`);

    // gridTracks emission (M236): non-empty rows, extension mask 0x1f.
    const decoded = decodeUst1(coreRun.sideBytes);
    assert.equal(decoded.directory[7].fieldMaskLo, 0x1f, `${label} gridTracks field mask (base + autoColumns + autoRows)`);
    const gridRows = decodeSideTables(coreRun.sideBytes).gridTracks;
    assert.ok(Array.isArray(gridRows) && gridRows.length >= 2, `${label} gridTracks rows emitted`);
    const at = (cls) => coreRun.records[BY_CLASS.get(cls)];
    assert.equal(gridRows[0].axis, 1, `${label} columns-only row axis`);
    assert.equal(gridRows[0].tracks.length, 2, `${label} 1fr 1fr column tracks`);
    assert.equal(gridRows[1].autoColumns[0].value, 40, `${label} autoColumns track value`);
    assert.equal(gridRows[1].autoRows[0].value, 20, `${label} autoRows track value`);

    // env() safe-area resolution from the AST1 header (left = 2, top = 47).
    assert.equal(at('e-pad')[STYLE_V2_WORD.PADDING_LEFT_VALUE], f32Bits(12), `${label} calc(10px + env(left)=2)`);
    assert.equal(at('e-fb')[STYLE_V2_WORD.PADDING_LEFT_VALUE], f32Bits(12), `${label} env fallback 12px`);
    assert.equal(coreRun.errors[BY_CLASS.get('e-nofb')], 2, `${label} unknown env() fails closed with error 2`);
    assert.ok(at('e-nofb').every((word) => word === 0), `${label} error-2 node row is zeroed`);

    // Without the safe-area header the same env() expression resolves to 10px
    // (0 insets), proving the header block is consumed.
    const legacyRun = runStyleOnExports(coreExports, RULES_BYTES, LEGACY_TREE_BYTES);
    assert.equal(legacyRun.status, 0, `${label} legacy tree resolve status`);
    assert.equal(legacyRun.treeStatus, 0, `${label} legacy tree status`);
    const legacyRecords = legacyRun.records;
    assert.equal(
      legacyRecords[BY_CLASS.get('e-pad')][STYLE_V2_WORD.PADDING_LEFT_VALUE],
      f32Bits(10),
      `${label} no-insets arm resolves to 10px`,
    );
  });
}
