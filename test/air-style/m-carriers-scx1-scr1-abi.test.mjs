// M591: CARRA SCX1/SCR1 computed-extras carriers and the layout native
// math-expression setter linked into the unified dist-v5 core.
//
// Exercises the committed crates/audit-core/dist-v5/audit_core.wasm via raw
// WebAssembly (no browser, no cargo):
//   - 298 exports = 297 functions + memory (the __data_end/__heap_base linker
//     globals are stripped at build time), abi 5, caps 0x7ffffffe, zero imports;
//   - the 8 style computed-extras exports (air_style_extras_* /
//     air_style_custom_props_*) and air_layout_set_math_expressions are
//     exported; the stride accessors return 48 (SCX1 words/row) and 5
//     (SCR1 words/entry);
//   - a real style session resolved over the raw C ABI emits a valid SCX1 v1
//     table (magic 0x31584353, version 1, nodeCount == air_style_node_count,
//     24-byte header + align4(poolBytes) pool + nodeCount*192-byte rows) with
//     non-zero cursor/outline/translate/math carriers, and a valid SCR1 v1
//     table (magic 0x31524353, version 1, 20 + E*20 + poolByteLen exact length)
//     with inherited custom properties;
//   - pre-resolve / bad / freed handles read count=0 ptr=0 len=0;
//   - air_layout_set_math_expressions(0, 0) clears the override table (status 0);
//   - the default-off feature gating is pinned on the style/layout Cargo
//     manifests (`computed-extras` / `math-expr-v1` are not default features),
//     since the retired standalone style (M130) and layout (M131) dists no
//     longer exist; the unified core still links both opt-in feature surfaces.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { encodeTree } from '../air-style-kernel/tree-encode.mjs';

const { bakeCssTextsToPrecompiledTable } = await import('../../tools/air-compiler/bake-rules.mjs');

const WASM_BYTES = readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url));

const SCX1_MAGIC = 0x31584353;
const SCR1_MAGIC = 0x31524353;
const SCX1_STRIDE_U32 = 48;
const SCX1_ROW_BYTES = SCX1_STRIDE_U32 * 4;
const SCR1_STRIDE_U32 = 5;
const SCR1_ENTRY_BYTES = SCR1_STRIDE_U32 * 4;

const CARRIER_EXPORTS = Object.freeze([
  'air_style_extras_count',
  'air_style_extras_ptr',
  'air_style_extras_len',
  'air_style_extras_stride_u32',
  'air_style_custom_props_count',
  'air_style_custom_props_ptr',
  'air_style_custom_props_len',
  'air_style_custom_props_stride_u32',
  'air_layout_set_math_expressions',
]);

function instantiate(bytes) {
  const module = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(module).length, 0, 'dist-v5 must have zero imports');
  return { module, exports: new WebAssembly.Instance(module, {}).exports };
}

test('M591 dist-v5 surface: >=298 exports / >=297 functions / abi 5 / caps 0x7ffffffe and all 9 carrier exports', () => {
  const { module, exports: ex } = instantiate(WASM_BYTES);
  const all = WebAssembly.Module.exports(module);
  const fns = all.filter((e) => e.kind === 'function').map((e) => e.name);
  // Additive ABI exports grow the unified core; pin the abi-v5 floor so the
  // check survives additive growth while still failing on any surface loss.
  assert.ok(all.length >= 298, `unified core keeps at least the 298-export surface (${all.length})`);
  assert.ok(fns.length >= 297, `unified core keeps at least 297 function exports (${fns.length})`);
  assert.deepEqual(all.filter((e) => e.kind !== 'function').map((e) => e.name), ['memory']);
  assert.equal(ex.air_core_abi_version(), 5);
  assert.equal(ex.air_core_capabilities() >>> 0, 0x7ffffffe);
  for (const name of CARRIER_EXPORTS) {
    assert.ok(fns.includes(name), `dist-v5 must export ${name}`);
    assert.equal(typeof ex[name], 'function', `${name} must be callable`);
  }
  assert.equal(ex.air_style_extras_stride_u32(), SCX1_STRIDE_U32);
  assert.equal(ex.air_style_custom_props_stride_u32(), SCR1_STRIDE_U32);
});

test('M591 SCX1/SCR1 wire tables over a real style session on dist-v5', () => {
  const { exports: ex } = instantiate(WASM_BYTES);
  assert.equal(ex.air_style_extras_stride_u32(), 48);
  assert.equal(ex.air_style_custom_props_stride_u32(), 5);

  const session = ex.air_style_session_new();
  assert.notEqual(session, 0);
  try {
    // Before resolve: zero counts/pointers/lengths for live + invalid handles.
    for (const h of [session, 0, 999999]) {
      assert.equal(ex.air_style_extras_count(h), 0);
      assert.equal(ex.air_style_extras_ptr(h), 0);
      assert.equal(ex.air_style_extras_len(h), 0);
      assert.equal(ex.air_style_custom_props_count(h), 0);
      assert.equal(ex.air_style_custom_props_ptr(h), 0);
      assert.equal(ex.air_style_custom_props_len(h), 0);
    }

    const stage = (bytes) => {
      const ptr = ex.air_style_input_ensure(bytes.length);
      assert.notEqual(ptr, 0, `air_style_input_ensure(${bytes.length}) returned 0`);
      new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
      return ptr;
    };
    const css = '.a { cursor: url(cur.png), zoom-in; outline: 2px solid rgb(10, 20, 30); '
      + 'translate: 10px 20px; width: min(20px, 50%); --brand: #123456; }';
    const baked = bakeCssTextsToPrecompiledTable([css]);
    const root = {
      nodeType: 1, nodeId: 1, tagName: 'DIV', parentNode: null, childNodes: [],
      textContent: '', className: 'a', attributes: {}, style: {}, flags: 0,
    };
    const kid = {
      nodeType: 1, nodeId: 2, tagName: 'SPAN', parentNode: root, childNodes: [],
      textContent: '', className: '', attributes: {}, style: {}, flags: 0,
    };
    root.childNodes.push(kid);
    // schemaRev 3 carries outline in the rev2 extras payload (no fail-closed).
    const tree = encodeTree(root, { viewport: { width: 800, height: 600 }, schemaRev: 3 });

    const rulesPtr = stage(baked.bytes);
    assert.equal(ex.air_style_register_rules(session, rulesPtr, baked.bytes.length), 0);
    const treePtr = stage(tree);
    assert.equal(ex.air_style_set_tree(session, treePtr, tree.length), 0);
    assert.equal(ex.air_style_resolve(session), 0);

    const nodeCount = ex.air_style_node_count(session);
    assert.equal(nodeCount, 2, 'root div + child span rows');

    // SCX1 v1 table.
    const scxCount = ex.air_style_extras_count(session);
    const scxPtr = ex.air_style_extras_ptr(session);
    const scxLen = ex.air_style_extras_len(session);
    assert.equal(scxCount, nodeCount, 'SCX1 count equals node count after resolve');
    assert.ok(scxPtr > 0 && scxLen >= 24);
    const scx = new DataView(ex.memory.buffer, scxPtr, scxLen);
    assert.equal(scx.getUint32(0, true), SCX1_MAGIC, 'SCX1 magic');
    assert.equal(scx.getUint32(4, true), 1, 'SCX1 version');
    assert.equal(scx.getUint32(8, true), nodeCount, 'SCX1 nodeCount');
    assert.equal(scx.getUint32(20, true), 0, 'SCX1 header flags');
    const stringCount = scx.getUint32(12, true);
    const poolBytes = scx.getUint32(16, true);
    assert.ok(stringCount > 0 && poolBytes > 0, 'styled node must intern pool strings');
    const rowsOffset = 24 + ((poolBytes + 3) & ~3);
    assert.equal(scxLen, rowsOffset + scxCount * SCX1_ROW_BYTES, 'SCX1 exact total length');
    for (let p = 24 + poolBytes; p < rowsOffset; p += 1) {
      assert.equal(scx.getUint8(p), 0, 'SCX1 pool padding must be zero');
    }

    // Styled root row 0: cursor zoom-in 33, outline flags bits 4/5, translate kind 1, math string id.
    const row0 = rowsOffset;
    assert.equal(scx.getUint32(row0 + 1 * 4, true), 33, 'cursor zoom-in code');
    assert.equal(scx.getUint32(row0, true) & 0x30, 0x30, 'outline color+width specified flags');
    assert.equal(scx.getUint32(row0 + 14 * 4, true), 1, 'translate two-component kind');
    assert.ok(Math.abs(scx.getFloat32(row0 + 15 * 4, true) - 10) < 1e-6);
    assert.ok(Math.abs(scx.getFloat32(row0 + 16 * 4, true) - 20) < 1e-6);
    assert.ok(Math.abs(scx.getFloat32(row0 + 7 * 4, true) - 2) < 1e-6, 'outline width 2px');
    assert.ok(scx.getUint32(row0 + 32 * 4, true) > 0, 'width math string interned');
    // Child row 1 inherits cursor only.
    const row1 = rowsOffset + SCX1_ROW_BYTES;
    assert.equal(scx.getUint32(row1 + 1 * 4, true), 33, 'cursor inherited by child');
    assert.equal(scx.getUint32(row1, true), 0, 'child has no own flags');
    assert.equal(scx.getUint32(row1 + 14 * 4, true), 0, 'child has no translate');

    // SCR1 v1 table.
    const scrCount = ex.air_style_custom_props_count(session);
    const scrPtr = ex.air_style_custom_props_ptr(session);
    const scrLen = ex.air_style_custom_props_len(session);
    assert.equal(scrCount, 2, '--brand on root and inherited by child');
    assert.ok(scrPtr > 0 && scrLen > 20);
    const scr = new DataView(ex.memory.buffer, scrPtr, scrLen);
    assert.equal(scr.getUint32(0, true), SCR1_MAGIC, 'SCR1 magic');
    assert.equal(scr.getUint32(4, true), 1, 'SCR1 version');
    assert.equal(scr.getUint32(8, true), scrCount, 'SCR1 entryCount');
    const scrPoolBytes = scr.getUint32(16, true);
    assert.equal(scrLen, 20 + scrCount * SCR1_ENTRY_BYTES + scrPoolBytes, 'SCR1 exact total length');
    assert.equal(scr.getUint32(20, true), 0, 'first entry rowIndex (root)');
    assert.equal(scr.getUint32(40, true), 1, 'second entry rowIndex (child inherits)');
  } finally {
    ex.air_style_session_free(session);
  }
  // Freed handle reads zero across all carrier accessors.
  assert.equal(ex.air_style_extras_count(session), 0);
  assert.equal(ex.air_style_extras_ptr(session), 0);
  assert.equal(ex.air_style_extras_len(session), 0);
  assert.equal(ex.air_style_custom_props_count(session), 0);
  assert.equal(ex.air_style_custom_props_ptr(session), 0);
  assert.equal(ex.air_style_custom_props_len(session), 0);
});

test('M591 layout math setter: empty stream clears overrides and returns status 0', () => {
  const { exports: ex } = instantiate(WASM_BYTES);
  assert.equal(typeof ex.air_layout_set_math_expressions, 'function');
  assert.equal(ex.air_layout_set_math_expressions(0, 0), 0, 'empty stream clears math overrides');
  // Null pointer with non-zero length fails closed (status 29 V2_ABI_ERR_NULL_POINTER).
  assert.notEqual(ex.air_layout_set_math_expressions(0, 8), 0, 'null ptr + len > 0 must fail closed');
});

test('M591 default-off features: computed-extras / math-expr-v1 stay opt-in in the style/layout manifests while the unified core links them', () => {
  // The standalone default-feature style (SDBA/M130) and layout (SDBL/M131)
  // dist artifacts are retired; the default-off contract is pinned on the
  // Cargo manifests: `default = []` and the two feature gates are separate
  // opt-in features.
  const styleToml = readFileSync(new URL('../../crates/audit-style-kernel/Cargo.toml', import.meta.url), 'utf8');
  const layoutToml = readFileSync(new URL('../../crates/audit-layout-kernel/Cargo.toml', import.meta.url), 'utf8');
  const styleDefault = /^default\s*=\s*\[([^\]]*)\]/m.exec(styleToml);
  const layoutDefault = /^default\s*=\s*\[([^\]]*)\]/m.exec(layoutToml);
  assert.ok(styleDefault, 'audit-style-kernel declares a default feature list');
  assert.ok(layoutDefault, 'audit-layout-kernel declares a default feature list');
  assert.equal(styleDefault[1].trim(), '', 'audit-style-kernel default features stay empty');
  assert.equal(layoutDefault[1].trim(), '', 'audit-layout-kernel default features stay empty');
  assert.match(styleToml, /^computed-extras\s*=\s*\[\s*\]\s*$/m, 'computed-extras is an opt-in style feature');
  assert.match(layoutToml, /^math-expr-v1\s*=\s*\[\s*\]\s*$/m, 'math-expr-v1 is an opt-in layout feature');

  // The unified core links both opt-in features (the retired standalone
  // default dists carried neither symbol).
  const module = new WebAssembly.Module(WASM_BYTES);
  assert.equal(WebAssembly.Module.imports(module).length, 0, 'unified core has zero wasm imports');
  const exports = WebAssembly.Module.exports(module);
  const fns = exports.filter((entry) => entry.kind === 'function').map((entry) => entry.name);
  assert.deepEqual(
    exports.filter((entry) => entry.kind !== 'function').map((entry) => entry.name),
    ['memory'],
    'unified core exports exactly one memory',
  );
  assert.ok(exports.length >= 298, `unified core keeps at least the 298-export abi-v5 surface (${exports.length})`);
  const airLayout = fns.filter((name) => name.startsWith('air_layout_'));
  assert.ok(airLayout.length >= 54, `unified core links the air_layout_* namespace (${airLayout.length})`);
  assert.equal(airLayout.includes('air_layout_set_math_expressions'), true, 'math-expr-v1 setter is linked');
  for (const name of CARRIER_EXPORTS) {
    assert.ok(fns.includes(name), `unified core must export ${name}`);
  }
});
