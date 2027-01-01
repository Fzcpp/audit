// M545/M142: dist links values-parse-ext (9 + 24 VALABI = 33 exports) and inline-parse-ext
// (3 exports) under existing caps 0x7ffffffe, and drops the clip test probe
// air_style_clip_parse_box_kind (moved to default-off clip-parse-box-probe).
// Pure Node, self-contained: reads committed dist/audit_core.wasm.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createValueCoreAdapter } from '../../src/air-style/value-core-adapter.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { encodeTree } from '../air-style-kernel/tree-encode.mjs';
import {
  CORE_FUNCTION_EXPORTS_V5,
  CORE_REQUIRED_EXPORTS_V5,
  CORE_STYLE_EXPORTS_V5,
} from '../../src/air-kernel-core/core-loader.mjs';

const { bakeCssTextsToPrecompiledTable } = await import('../../tools/air-compiler/bake-rules.mjs');
const coreGate = await import('../../tools/air-core-gate/core-gate.mjs');
const wxLoader = await import('../../src/platform/wx/wx-wasm-loader.mjs');
const packageGate = await import('../../tools/wx-package-gate/package-gate.mjs');

const WASM_BYTES = readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));

const EXT_VALUE_EXPORTS = Object.freeze([
  'air_style_value_parse_shadow_list',
  'air_style_value_parse_font_style',
  'air_style_value_parse_gradient',
  'air_style_value_parse_object_position',
  'air_style_value_parse_background_position',
  'air_style_value_parse_background_size',
  'air_style_value_parse_clip_path',
  'air_style_value_parse_animation_shorthand',
  'air_style_value_parse_transition_shorthand',
]);

// M142 VALABI: the 24 additive value-kernel exports linked into dist.
const VALABI_VALUE_EXPORTS = Object.freeze([
  'air_style_value_evaluate_calc',
  'air_style_value_resolve_length',
  'air_style_value_resolve_vars',
  'air_style_value_expand_shorthand',
  'air_style_value_decompose_affine_percent_calc',
  'air_style_value_parse_background_image_layers',
  'air_style_value_parse_keyframes',
  'air_style_value_resolve_clip_path',
  'air_style_value_serialize_animation_shorthand',
  'air_style_value_serialize_transition_shorthand',
  'air_style_value_evaluate_timing_function',
  'air_style_value_sample_animation_progress',
  'air_style_value_is_valid_mix_blend_mode',
  'air_style_value_is_valid_isolation',
  'air_style_value_is_valid_text_decoration',
  'air_style_value_normalize_grid_line',
  'air_style_value_parse_alignment_keyword',
  'air_style_value_parse_animation_longhands',
  'air_style_value_parse_transition_longhands',
  'air_style_value_parse_flex_basis',
  'air_style_value_parse_font_variant_numeric',
  'air_style_value_parse_css_content',
  'air_style_value_parse_grid_auto_flow',
  'air_style_value_parse_grid_track_list',
]);

const EXT_INLINE_EXPORTS = Object.freeze([
  'air_style_inline_serialize_entries',
  'air_style_inline_serialize_result_ptr',
  'air_style_inline_serialize_result_len',
]);

function instantiate() {
  const module = new WebAssembly.Module(WASM_BYTES);
  assert.equal(WebAssembly.Module.imports(module).length, 0, 'dist must have zero imports');
  const instance = new WebAssembly.Instance(module, {});
  return instance.exports;
}

function assertSameSet(actual, expected, label) {
  const a = new Set(actual);
  const b = new Set(expected);
  const missing = [...b].filter((name) => !a.has(name));
  const extra = [...a].filter((name) => !b.has(name));
  assert.deepEqual(missing, [], `${label}: missing=${JSON.stringify(missing)}`);
  assert.deepEqual(extra, [], `${label}: extra=${JSON.stringify(extra)}`);
  assert.equal(a.size, actual.length, `${label}: entries must be unique`);
}

function stageUtf8(ex, text) {
  const bytes = new TextEncoder().encode(text);
  const ptr = ex.air_style_input_ensure(bytes.length);
  assert.ok(ptr > 0, 'air_style_input_ensure returns non-zero pointer');
  new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  return { ptr, len: bytes.length };
}

function readResultWords(ex, wordCount) {
  const ptr = ex.air_style_value_result_ptr();
  assert.ok(ptr > 0 && ptr % 4 === 0, 'result pointer aligned');
  return Array.from(new Uint32Array(ex.memory.buffer, ptr, wordCount));
}

function readResultText(ex) {
  const len = ex.air_style_value_text_len();
  if (len === 0) return '';
  const ptr = ex.air_style_value_text_ptr();
  return new TextDecoder().decode(new Uint8Array(ex.memory.buffer, ptr, len));
}

test('dist export surface matches pins: 325 total / 324 fns / 104 style, probe absent, 33 value ext present', () => {
  const ex = instantiate();
  const moduleExports = WebAssembly.Module.exports(new WebAssembly.Module(WASM_BYTES));
  const allNames = moduleExports.map((entry) => entry.name);
  const fnNames = moduleExports.filter((entry) => entry.kind === 'function').map((entry) => entry.name);
  const styleNames = fnNames.filter((name) => name.startsWith('air_style_'));

  assert.equal(allNames.length, 325);
  assert.equal(fnNames.length, 324);
  assert.equal(styleNames.length, 104);
  assert.ok(ex.memory instanceof WebAssembly.Memory);
  assert.equal(ex.__data_end, undefined, '__data_end global export stripped');
  assert.equal(ex.__heap_base, undefined, '__heap_base global export stripped');

  assert.equal(ex.air_core_abi_version(), 5);
  assert.equal(ex.air_core_capabilities() >>> 0, 0x7ffffffe);
  assert.equal(ex.air_style_clip_parse_box_kind, undefined, 'clip probe must not be compiled into dist');

  assertSameSet(CORE_FUNCTION_EXPORTS_V5, fnNames, 'CORE_FUNCTION_EXPORTS_V5');
  assertSameSet(CORE_REQUIRED_EXPORTS_V5, [...fnNames, 'memory'], 'CORE_REQUIRED_EXPORTS_V5');
  assertSameSet(CORE_STYLE_EXPORTS_V5, styleNames, 'CORE_STYLE_EXPORTS_V5');

  const gateV5Names = coreGate.EXPECTED_EXPORTS_V5.map((entry) => (typeof entry === 'string' ? entry : entry.name));
  assertSameSet(gateV5Names, allNames, 'core-gate EXPECTED_EXPORTS_V5');
  assert.equal(coreGate.EXPECTED_EXPORT_COUNT_V5, 325);
  assert.equal(coreGate.ABI_PROFILES[5].functionCount, 324);

  assertSameSet(wxLoader.AUDIT_CORE_V5_EXPORTS, allNames, 'wx AUDIT_CORE_V5_EXPORTS');
  assertSameSet(wxLoader.AUDIT_CORE_V5_REQUIRED_EXPORTS, [...fnNames, 'memory'], 'wx AUDIT_CORE_V5_REQUIRED_EXPORTS');
  assert.equal(wxLoader.AUDIT_CORE_V5_ADDITIVE_EXPORTS.length, 119);
  assert.equal(new Set(wxLoader.AUDIT_CORE_V5_ADDITIVE_EXPORTS).size, 119);
  for (const name of wxLoader.AUDIT_CORE_V5_ADDITIVE_EXPORTS) {
    assert.ok(fnNames.includes(name), `dist must export additive v5 symbol ${name}`);
  }
  for (const name of [...EXT_VALUE_EXPORTS, ...VALABI_VALUE_EXPORTS, ...EXT_INLINE_EXPORTS]) {
    assert.ok(wxLoader.AUDIT_CORE_V5_ADDITIVE_EXPORTS.includes(name), `additive list must include ext export ${name}`);
  }
  assert.ok(!wxLoader.AUDIT_CORE_V5_ADDITIVE_EXPORTS.includes('air_style_clip_parse_box_kind'));

  const profile = packageGate.AUDIT_WASM_FINAL_FORM_CORE_PROFILES[5];
  assertSameSet(profile.allNames, allNames, 'package-gate allNames');
  assertSameSet(profile.requiredNames, [...fnNames, 'memory'], 'package-gate requiredNames');

  for (const name of [...EXT_VALUE_EXPORTS, ...VALABI_VALUE_EXPORTS, ...EXT_INLINE_EXPORTS]) {
    assert.equal(typeof ex[name], 'function', `${name} must be exported`);
    assert.ok(CORE_FUNCTION_EXPORTS_V5.includes(name), `${name} must be in CORE_FUNCTION_EXPORTS_V5`);
  }
});

test('nine air_style_value_parse_* ext exports parse valid and reject invalid inputs over direct C ABI', () => {
  const ex = instantiate();
  const colorArgs = [1, 1, 0, 0, 1];
  const shadowArgs = [0, 0, 0, 0, 16, 16, 800, 600];
  const f32 = (bits) => new Float32Array(new Uint32Array([bits]).buffer)[0];

  // 1. shadow_list: (ptr, len, has_current, cur_r, cur_g, cur_b, cur_a, parent_fs, root_fs, vw, vh)
  {
    const ok = stageUtf8(ex, '1px 2px 3px rgba(255, 0, 0, 0.5), inset 0 0 2px black');
    assert.equal(ex.air_style_value_parse_shadow_list(ok.ptr, ok.len, ...shadowArgs), 0);
    assert.equal(ex.air_style_value_result_count(), 2);
    assert.equal(ex.air_style_value_result_stride(), 40);
    const w = readResultWords(ex, 10);
    assert.equal(f32(w[0]), 1);
    assert.equal(f32(w[1]), 2);
    assert.equal(f32(w[2]), 3);
    assert.ok(Math.abs(f32(w[7]) - 0.5) < 1e-6);

    const bad = stageUtf8(ex, 'not-a-shadow ???');
    assert.equal(ex.air_style_value_parse_shadow_list(bad.ptr, bad.len, ...shadowArgs), 2);
    assert.equal(ex.air_style_value_result_count(), 0);
    assert.equal(ex.air_style_value_result_ptr(), 0);
    assert.equal(ex.air_style_value_error_code(), 2);
  }

  // 2. font_style: (ptr, len)
  {
    const ok = stageUtf8(ex, 'oblique 12deg');
    assert.equal(ex.air_style_value_parse_font_style(ok.ptr, ok.len), 0);
    assert.equal(ex.air_style_value_result_count(), 1);
    assert.equal(ex.air_style_value_result_stride(), 16);
    const w = readResultWords(ex, 4);
    assert.equal(w[0], 3);
    assert.equal(w[1], 1);
    assert.ok(Math.abs(f32(w[2]) - 12) < 1e-6);

    const bad = stageUtf8(ex, 'bogus-style');
    assert.equal(ex.air_style_value_parse_font_style(bad.ptr, bad.len), 2);
    assert.equal(ex.air_style_value_result_count(), 0);
    assert.equal(ex.air_style_value_error_code(), 2);
  }

  // 3. gradient: (ptr, len, has_current, cur_r, cur_g, cur_b, cur_a)
  {
    const ok = stageUtf8(ex, 'linear-gradient(to right, red 0%, blue 100%)');
    assert.equal(ex.air_style_value_parse_gradient(ok.ptr, ok.len, ...colorArgs), 0);
    assert.equal(ex.air_style_value_result_count(), 1);
    assert.equal(ex.air_style_value_result_stride(), 1184);
    const w = readResultWords(ex, 8);
    assert.equal(w[0], 1);
    assert.equal(w[6], 2, 'stop count = 2');

    const bad = stageUtf8(ex, 'linear-gradient(bogus');
    assert.equal(ex.air_style_value_parse_gradient(bad.ptr, bad.len, ...colorArgs), 2);
    assert.equal(ex.air_style_value_result_count(), 0);
    assert.equal(ex.air_style_value_error_code(), 2);
  }

  // 4. 40-stop gradient limit (cap 32 stops) -> status 4
  {
    const stops = Array.from({ length: 40 }, (_, i) => `rgb(${i}, 0, 0) ${(i * 2.5).toFixed(2)}%`).join(', ');
    const many = stageUtf8(ex, `linear-gradient(to right, ${stops})`);
    assert.equal(ex.air_style_value_parse_gradient(many.ptr, many.len, ...colorArgs), 4);
    assert.equal(ex.air_style_value_result_count(), 0);
    assert.equal(ex.air_style_value_result_ptr(), 0);
    assert.equal(ex.air_style_value_error_code(), 4);
  }

  // 5. object_position: (ptr, len)
  {
    const ok = stageUtf8(ex, 'right 10px');
    assert.equal(ex.air_style_value_parse_object_position(ok.ptr, ok.len), 0);
    assert.equal(ex.air_style_value_result_count(), 1);
    assert.equal(ex.air_style_value_result_stride(), 48);
    assert.equal(readResultText(ex), 'right 10px');

    const bad = stageUtf8(ex, 'bogus-value');
    assert.equal(ex.air_style_value_parse_object_position(bad.ptr, bad.len), 2);
    assert.equal(ex.air_style_value_result_count(), 0);
    assert.equal(ex.air_style_value_error_code(), 2);
  }

  // 6. background_position: (ptr, len)
  {
    const ok = stageUtf8(ex, 'left 10px top 20%, center');
    assert.equal(ex.air_style_value_parse_background_position(ok.ptr, ok.len), 0);
    assert.equal(ex.air_style_value_result_count(), 2);
    assert.equal(ex.air_style_value_result_stride(), 48);
    assert.equal(readResultText(ex), 'left 10px top 20%, center center');

    const bad = stageUtf8(ex, '10px 20px 30px');
    assert.equal(ex.air_style_value_parse_background_position(bad.ptr, bad.len), 2);
    assert.equal(ex.air_style_value_result_count(), 0);
    assert.equal(ex.air_style_value_error_code(), 2);
  }

  // 7. background_size: (ptr, len)
  {
    const ok = stageUtf8(ex, 'cover, 10px 20%');
    assert.equal(ex.air_style_value_parse_background_size(ok.ptr, ok.len), 0);
    assert.equal(ex.air_style_value_result_count(), 2);
    assert.equal(ex.air_style_value_result_stride(), 48);
    assert.equal(readResultText(ex), 'cover, 10px 20%');

    const bad = stageUtf8(ex, '10px 20px 30px');
    assert.equal(ex.air_style_value_parse_background_size(bad.ptr, bad.len), 2);
    assert.equal(ex.air_style_value_result_count(), 0);
    assert.equal(ex.air_style_value_error_code(), 2);
  }

  // 8. clip_path: (ptr, len)
  {
    const ok = stageUtf8(ex, 'inset(10% 20%) padding-box');
    assert.equal(ex.air_style_value_parse_clip_path(ok.ptr, ok.len), 0);
    assert.equal(ex.air_style_value_result_count(), 1);
    // Dynamic single-record stride: non-polygon shapes carry the 112-word
    // (448-byte) fixed prefix; polygons add pointCount * 8 words.
    assert.equal(ex.air_style_value_result_stride(), 448);
    const w = readResultWords(ex, 4);
    assert.equal(w[0], 2, 'shape kind 2 = inset');
    assert.equal(w[1], 2, 'reference box 2 = padding-box');
    const poly = stageUtf8(ex, 'polygon(0 0, 10px 0, 0 10px)');
    assert.equal(ex.air_style_value_parse_clip_path(poly.ptr, poly.len), 0);
    assert.equal(ex.air_style_value_result_stride(), (112 + 3 * 8) * 4);

    const bad = stageUtf8(ex, 'rect(1px, 2px, 3px, 4px)');
    assert.equal(ex.air_style_value_parse_clip_path(bad.ptr, bad.len), 2);
    assert.equal(ex.air_style_value_result_count(), 0);
    assert.equal(ex.air_style_value_error_code(), 2);
  }

  // 9. animation_shorthand: (ptr, len)
  {
    const ok = stageUtf8(ex, 'fade 1s ease-in 0.5s 2 alternate');
    assert.equal(ex.air_style_value_parse_animation_shorthand(ok.ptr, ok.len), 0);
    assert.equal(ex.air_style_value_result_count(), 1);
    assert.equal(ex.air_style_value_result_stride(), 64);
    assert.ok(readResultText(ex).includes('fade'));

    const bad = stageUtf8(ex, '1s 2s 3s 4s 5s bogus(');
    assert.equal(ex.air_style_value_parse_animation_shorthand(bad.ptr, bad.len), 2);
    assert.equal(ex.air_style_value_result_count(), 0);
    assert.equal(ex.air_style_value_error_code(), 2);
  }

  // 10. transition_shorthand: (ptr, len)
  {
    const ok = stageUtf8(ex, 'opacity 200ms linear 50ms, transform 1s ease');
    assert.equal(ex.air_style_value_parse_transition_shorthand(ok.ptr, ok.len), 0);
    assert.equal(ex.air_style_value_result_count(), 2);
    assert.equal(ex.air_style_value_result_stride(), 48);

    const bad = stageUtf8(ex, 'opacity bogus( 10s');
    assert.equal(ex.air_style_value_parse_transition_shorthand(bad.ptr, bad.len), 2);
    assert.equal(ex.air_style_value_result_count(), 0);
    assert.equal(ex.air_style_value_error_code(), 2);
  }
});

test('inline ext serialize round-trip and pre-existing color/filter/clip map still work on dist', () => {
  const ex = instantiate();
  const seed = 'color: red; margin-top: 4px; opacity: 0.5;';
  const staged = stageUtf8(ex, seed);
  assert.equal(ex.air_style_inline_parse_css_text(staged.ptr, staged.len), 0);
  assert.equal(ex.air_style_inline_entry_count(), 3);

  assert.equal(ex.air_style_inline_serialize_entries(), 0);
  assert.equal(ex.air_style_inline_error_code(), 0);
  const resultLen = ex.air_style_inline_serialize_result_len();
  const resultPtr = ex.air_style_inline_serialize_result_ptr();
  assert.ok(resultLen > 0 && resultPtr > 0);
  const css = new TextDecoder().decode(new Uint8Array(ex.memory.buffer, resultPtr, resultLen));
  assert.equal(css, 'color: red; margin-top: 4px; opacity: 0.5');
});

test('149-color table, filter vw/vh and clip refbox map still work on dist', () => {
  const ex = instantiate();
  const adapter = createValueCoreAdapter({ exports: ex, memory: ex.memory });

  const goldenrod = adapter.parseColor('goldenrod');
  assert.ok(goldenrod !== null);
  assert.ok(Math.abs(goldenrod.r - 0xda / 255) < 1e-6);
  assert.ok(Math.abs(goldenrod.g - 0xa5 / 255) < 1e-6);
  assert.ok(Math.abs(goldenrod.b - 0x20 / 255) < 1e-6);
  assert.equal(goldenrod.a, 1);

  const filter = adapter.parseFilterList('blur(2vw)', { lengthCtx: { viewport: { width: 800, height: 600 } } });
  assert.equal(filter.length, 1);
  assert.equal(filter[0].type, 'blur');
  assert.equal(filter[0].value, 16);

  assert.equal(typeof ex.air_style_clip_refbox_map_ptr, 'function');
  assert.equal(typeof ex.air_style_clip_refbox_map_len, 'function');

  const root = {
    nodeType: 1, nodeId: 1, tagName: 'DIV', parentNode: null, childNodes: [],
    textContent: '', className: 'a', attributes: {}, style: {}, flags: 0,
  };
  const kid = {
    nodeType: 1, nodeId: 2, tagName: 'DIV', parentNode: root, childNodes: [],
    textContent: '', className: 'a', attributes: {}, style: {}, flags: 0,
  };
  root.childNodes.push(kid);
  const baked = bakeCssTextsToPrecompiledTable(['.a { clip-path: padding-box inset(0); }']);
  const core = { exports: ex, memory: ex.memory };
  const resolver = createStyleKernelResolver({ core, precompiledRules: baked.bytes });
  try {
    const resolved = resolver.resolveTree(root, { viewport: { width: 800, height: 600, dpr: 1 } });
    assert.equal(resolved.nodeErrors.length, 0);
    const mapLen = ex.air_style_clip_refbox_map_len();
    const mapPtr = ex.air_style_clip_refbox_map_ptr();
    assert.ok(mapLen > 0 && mapPtr > 0);
    assert.equal(mapLen % 2, 0);
    const mapWords = Array.from(new Uint32Array(ex.memory.buffer, mapPtr, mapLen));
    assert.deepEqual(mapWords, [0, 2, 1, 2], 'packed [nodeIndex, code=2 padding-box] map from air_style_resolve');
  } finally {
    resolver.dispose();
  }
});

// M591: SCX1 (48-word computed extras) and SCR1 (raw custom properties)
// carriers linked into dist behind `computed-extras`, plus the layout
// native math override setter behind `math-expr-v1`. Exercises the raw C ABI
// on a real style session over the committed dist wasm.
test('M591 carriers on dist: SCX1/SCR1 headers, stride exports and math clear call', () => {
  const ex = instantiate();
  assert.equal(ex.air_style_extras_stride_u32(), 48);
  assert.equal(ex.air_style_custom_props_stride_u32(), 5);

  // Before resolve: count/ptr/len are zero for a live session and for bad handles.
  const session = ex.air_style_session_new();
  assert.notEqual(session, 0);
  try {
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
    const css = '.a { cursor: url(cur.png), zoom-in; outline: 2px solid rgb(10, 20, 30); translate: 10px 20px; width: min(20px, 50%); --brand: #123456; }';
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
    const tree = encodeTree(root, { viewport: { width: 800, height: 600 }, schemaRev: 3 });
    const rulesPtr = stage(baked.bytes);
    assert.equal(ex.air_style_register_rules(session, rulesPtr, baked.bytes.length), 0);
    const treePtr = stage(tree);
    assert.equal(ex.air_style_set_tree(session, treePtr, tree.length), 0);
    assert.equal(ex.air_style_resolve(session), 0);

    const nodeCount = ex.air_style_node_count(session);
    assert.equal(nodeCount, 2, 'root div + child span rows');

    // SCX1: 24-byte header + aligned pool + nodeCount * 192-byte rows.
    const scxCount = ex.air_style_extras_count(session);
    const scxPtr = ex.air_style_extras_ptr(session);
    const scxLen = ex.air_style_extras_len(session);
    assert.equal(scxCount, nodeCount);
    assert.ok(scxPtr > 0 && scxLen >= 24);
    const scx = new DataView(ex.memory.buffer, scxPtr, scxLen);
    assert.equal(scx.getUint32(0, true), 0x31584353, 'SCX1 magic');
    assert.equal(scx.getUint32(4, true), 1, 'SCX1 version');
    assert.equal(scx.getUint32(8, true), nodeCount, 'SCX1 nodeCount');
    const stringCount = scx.getUint32(12, true);
    const poolBytes = scx.getUint32(16, true);
    assert.equal(scx.getUint32(20, true), 0, 'SCX1 header flags');
    const rowsOffset = 24 + ((poolBytes + 3) & ~3);
    assert.equal(scxLen, rowsOffset + scxCount * 192, 'SCX1 exact total length');
    assert.ok(stringCount > 0 && poolBytes > 0, 'styled node must intern pool strings');

    // Row 0 is the styled root: cursor zoom-in (33), outline 2px solid rgb(10,20,30),
    // translate 10px 20px, width math string.
    const row0 = rowsOffset;
    assert.equal(scx.getUint32(row0 + 1 * 4, true), 33, 'cursor zoom-in code');
    assert.equal(scx.getUint32(row0, true), 0x30, 'outline color+width specified flag bits');
    assert.equal(scx.getUint32(row0 + 14 * 4, true), 1, 'translate two-component kind');
    assert.ok(Math.abs(scx.getFloat32(row0 + 15 * 4, true) - 10) < 1e-6);
    assert.ok(Math.abs(scx.getFloat32(row0 + 16 * 4, true) - 20) < 1e-6);
    assert.ok(scx.getUint32(row0 + 32 * 4, true) > 0, 'width math string interned');

    // Row 1 is the child: cursor inherits (33), no own outline/translate.
    const row1 = rowsOffset + 192;
    assert.equal(scx.getUint32(row1 + 1 * 4, true), 33, 'cursor inherited by child');
    assert.equal(scx.getUint32(row1, true), 0, 'child has no own flags');
    assert.equal(scx.getUint32(row1 + 14 * 4, true), 0, 'child has no translate');

    // SCR1: 20-byte header + E * 20-byte entries + packed pool, exact length.
    const scrCount = ex.air_style_custom_props_count(session);
    const scrPtr = ex.air_style_custom_props_ptr(session);
    const scrLen = ex.air_style_custom_props_len(session);
    assert.equal(scrCount, 2, '--brand on root and inherited by child');
    assert.ok(scrPtr > 0 && scrLen > 20);
    const scr = new DataView(ex.memory.buffer, scrPtr, scrLen);
    assert.equal(scr.getUint32(0, true), 0x31524353, 'SCR1 magic');
    assert.equal(scr.getUint32(4, true), 1, 'SCR1 version');
    assert.equal(scr.getUint32(8, true), scrCount, 'SCR1 entryCount');
    const scrPoolBytes = scr.getUint32(16, true);
    assert.equal(scrLen, 20 + scrCount * 20 + scrPoolBytes, 'SCR1 exact total length');
    assert.equal(scr.getUint32(20, true), 0, 'first entry rowIndex (root)');
    assert.equal(scr.getUint32(40, true), 1, 'second entry rowIndex (child inherits)');
  } finally {
    ex.air_style_session_free(session);
  }
  // Freed handle reads zero across all carrier accessors.
  assert.equal(ex.air_style_extras_count(session), 0);
  assert.equal(ex.air_style_custom_props_len(session), 0);

  // Layout math override setter: empty stream clears overrides and succeeds.
  assert.equal(ex.air_layout_set_math_expressions(0, 0), 0, 'empty stream clears math overrides');
});
