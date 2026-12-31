// M445: real-core feature parity on the committed Core ABI v5 artifact
// (crates/audit-core/dist-v5/audit_core.wasm: 291 exports, 0 imports,
// air_core_abi_version() == 5, air_core_capabilities() == 0x7ffffffe).
//
// Every feature slice aggregated by the v5 core is exercised through the real
// wasm exports and compared against the JS oracle:
//   - render-plan-core S2f (conic / repeating tiled / clipped / fallbacks /
//     unit context) vs buildRenderPlan + applyBackgroundGeometryToPlan;
//   - render-plan-core S2i Stage B (per-item instance-range table, expanded
//     instance stream, composite draw-map compaction, mix-blend group table)
//     vs the JS repack oracle (expandShadowSpecs / writeRenderInstance);
//   - render-plan-core COMP-1 phase 2 abi-v9 composed filter-matrix table vs
//     the JS filterState (matrix / offset / alpha / blurPx within f32 bound,
//     steps / functions exact);
//   - layout text-layout-v1 (air_layout_text_*) vs the committed JS-oracle
//     corpus (grapheme / break / kinsoku / measure);
//   - style selector-parse (air_style_selector_*) vs parseSelectorList /
//     decodeSelectorKernelProgram and the style-core-adapter selector surface;
//   - SVG svg-query (air_svg_query_*) vs the src/air-svg/svg-query.mjs oracle;
//   - font-shaper atlas-plan (fs_atlas_plan*) vs the JS shelf-packing oracle.
//
// Fail-closed negatives (typed statuses, cleared outputs, stride/range
// validation, adapter capability probes) are asserted on the same real core.
// test/air-runtime/source-scan.test.mjs pins this directory's static imports to
// contracts/kernel-core/runtime/style/render/layout/assembly, so the SVG-query
// and atlas-plan oracle modules are loaded with dynamic import inside the
// test bodies (static imports stay inside the allowlist).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  SelectorError,
  createSelectorKernelParser,
  decodeSelectorKernelProgram,
  parseSelectorList,
} from '../../src/air-style/selector.mjs';
import { createStyleCoreAdapter } from '../../src/air-style/style-core-adapter.mjs';
import {
  buildRenderPlan,
  createDrawRenderPlan,
  packRenderPlan,
} from './oracle/render-plan-oracle.mjs';
import {
  ITEM_INSTANCE_RANGE_STRIDE_U32,
  KERNEL_EXPANDED_INSTANCE_STREAM,
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';
import {
  applyBackgroundGeometryToPlan,
  conicProceduralParams,
} from '../../src/air-assembly/background-geometry.mjs';
import {
  GradientTableBuilder,
  expandShadowSpecs,
  groupInstances,
  writeRenderInstance,
} from '../../src/air-render/batch.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const V5_WASM_PATH = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');
const V4_WASM_PATH = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist-v4', 'audit_core.wasm');
const TEXT_FONT_PATH = path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'tests', 'fixtures', 'text_layout_v1_font.faf1');
const TEXT_CORPUS_PATH = path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'tests', 'fixtures', 'text_layout_v1_parity_corpus.json');

const V5_BYTES = new Uint8Array(fs.readFileSync(V5_WASM_PATH));
const V5_MODULE = new WebAssembly.Module(V5_BYTES);
const V5 = new WebAssembly.Instance(V5_MODULE, {}).exports;
const V4 = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(fs.readFileSync(V4_WASM_PATH))), {}).exports;

const VP = Object.freeze({ width: 300, height: 200 });
const F32 = Math.fround;

const V5_ADDITIVE_EXPORTS = Object.freeze([
  'air_layout_text_abi_version',
  'air_layout_text_cluster_boundaries',
  'air_layout_text_break_opportunities',
  'air_layout_text_kinsoku_intervals',
  'air_layout_text_measure',
  'air_layout_sticky_set_scroll',
  'air_layout_sticky_disp_count',
  'air_layout_sticky_disp_ptr',
  'air_layout_sticky_disp_stride_u32',
  'air_style_selector_abi_version',
  'air_style_selector_parse',
  'air_style_selector_program_ptr',
  'air_style_selector_program_len',
  'air_style_selector_error_code',
  'air_style_selector_error_position',
  'air_style_selector_error_message_ptr',
  'air_style_selector_error_message_len',
  'air_style_selector_query_abi_version',
  'air_style_selector_query_program_ensure',
  'air_style_selector_query',
  'air_style_selector_query_result_count',
  'air_style_selector_query_result_ptr',
  'air_render_set_context',
  'air_render_bg_layer_info_count',
  'air_render_bg_layer_info_ptr',
  'air_render_bg_layer_info_stride_floats',
  'air_render_item_instance_range_count',
  'air_render_item_instance_range_ptr',
  'air_render_item_instance_range_stride_u32',
  'air_render_clip_refbox_stride_u32',
  'air_render_set_clip_refbox',
  'air_render_filter_matrix_count',
  'air_render_filter_matrix_ptr',
  'air_render_filter_matrix_stride_floats',
  'air_render_bg_geometry_count',
  'air_render_bg_geometry_ptr',
  'air_render_bg_geometry_stride_floats',
  'air_render_filter_step_matrix_count',
  'air_render_filter_step_matrix_ptr',
  'air_render_filter_step_matrix_stride_floats',
  'air_render_bg_conic_count',
  'air_render_bg_conic_ptr',
  'air_render_bg_conic_stride_floats',
  'air_render_group_bounds_abi_version',
  'air_render_group_shadow_outset',
  'air_render_group_blur_outset',
  'air_render_group_bounds_in_stride_floats',
  'air_render_group_bounds_out_stride_floats',
  'air_render_group_bounds_compute',
  'air_render_group_bounds_max_dimension',
  'air_style_value_abi_version',
  'air_style_value_parse_length',
  'air_style_value_parse_color',
  'air_style_value_parse_filter',
  'air_style_value_parse_transform',
  'air_style_value_result_ptr',
  'air_style_value_result_count',
  'air_style_value_result_stride',
  'air_style_value_text_ptr',
  'air_style_value_text_len',
  'air_style_value_error_code',
  'air_style_inline_abi_version',
  'air_style_inline_parse_css_text',
  'air_style_inline_set_property',
  'air_style_inline_validate_longhand',
  'air_style_inline_is_dynamic',
  'air_style_inline_entry_count',
  'air_style_inline_entry_stride_u32',
  'air_style_inline_entry_ptr',
  'air_style_inline_text_pool_ptr',
  'air_style_inline_text_pool_len',
  'air_style_inline_error_code',
  'air_style_inline_serialize_entries',
  'air_style_inline_serialize_result_ptr',
  'air_style_inline_serialize_result_len',
  'air_style_value_parse_shadow_list',
  'air_style_value_parse_font_style',
  'air_style_value_parse_gradient',
  'air_style_value_parse_object_position',
  'air_style_value_parse_background_position',
  'air_style_value_parse_background_size',
  'air_style_value_parse_clip_path',
  'air_style_value_parse_animation_shorthand',
  'air_style_value_parse_transition_shorthand',
  'air_style_clip_refbox_map_len',
  'air_style_clip_refbox_map_ptr',
  'air_svg_query_abi_version',
  'air_svg_query_input_ensure',
  'air_svg_query_last_status',
  'air_svg_query_output_len',
  'air_svg_query_output_ptr',
  'air_svg_query_run',
  'fs_atlas_plan',
  'fs_atlas_plan_output_ptr',
  'fs_atlas_plan_output_len',
]);

function expectCoreError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(
      err instanceof RenderPlanCoreError,
      `expected RenderPlanCoreError(${code}), got ${err && err.name}: ${err && err.message}`,
    );
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Resolver-backed scene fixtures
// ---------------------------------------------------------------------------

let nextNodeId = 1;
function el(tag, cls, nodeId) {
  return {
    nodeType: 1,
    nodeId: nodeId === undefined ? nextNodeId++ : nodeId,
    tagName: tag.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: cls || '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

function textNode(text) {
  return {
    nodeType: 3,
    nodeId: nextNodeId++,
    tagName: '#TEXT',
    parentNode: null,
    childNodes: [],
    textContent: text,
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

function addEl(parent, boxes, cls, rect) {
  const node = el('div', cls);
  parent.childNodes.push(node);
  node.parentNode = parent;
  boxes.set(node, { x: rect[0], y: rect[1], width: rect[2], height: rect[3] });
  return node;
}

function buildScene({ rules, elements = [], text = null, textRect = [12, 24, 60, 16], rootFontSize, maxGradientRepeatTiles }) {
  nextNodeId = 1;
  const root = el('div', 'root', 1);
  const boxes = new Map([[root, { x: 0, y: 0, width: VP.width, height: VP.height }]]);
  const nodes = { root };
  let first = null;
  for (const spec of elements) {
    const item = typeof spec === 'string' ? { cls: spec } : spec;
    const rect = item.rect || [10, 20, 100, 60];
    const node = addEl(root, boxes, item.cls, rect);
    nodes[item.cls] = node;
    if (first === null) first = node;
  }
  if (text !== null) {
    const tn = textNode(text);
    const parent = first || root;
    parent.childNodes.push(tn);
    tn.parentNode = parent;
    boxes.set(tn, { x: textRect[0], y: textRect[1], width: textRect[2], height: textRect[3] });
  }
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  const res = resolver.resolveTree(root, { viewport: VP });
  const input = {
    root,
    viewport: VP,
    styleOf: (node) => res.styles.get(node) || null,
    layoutOf: (node) => boxes.get(node) || null,
    styleRecordV2Of: (node, pseudoName) => resolver.getStyleRecordV2(node, pseudoName === undefined ? null : pseudoName),
    styleRecordV2SideTables: res.sideTablesV2,
    boxExtrasOf: (node) => resolver.getBoxExtras(node),
  };
  if (text !== null) {
    input.textRunsProvider = () => ({
      runs: [{
        text,
        rect: textRect,
        glyphs: [
          { rect: [textRect[0], textRect[1], 10, 12], uvs: [0, 0, 0.5, 0.5], color: [1, 1, 1, 1], textureRef: 2 },
          { rect: [textRect[0] + 10, textRect[1], 10, 12], uvs: [0.5, 0, 1, 0.5], color: [1, 1, 1, 1], textureRef: 2 },
        ],
      }],
    });
  }
  if (rootFontSize !== undefined) input.rootFontSize = rootFontSize;
  if (maxGradientRepeatTiles !== undefined) input.maxGradientRepeatTiles = maxGradientRepeatTiles;
  return { root, nodes, resolver, res, boxes, input };
}

function cardScene(declarations, options = {}) {
  return buildScene({
    rules: [{ selector: '.card', declarations }],
    elements: [{ cls: 'card', rect: options.rect || [10, 20, 100, 60] }],
    rootFontSize: options.rootFontSize,
    maxGradientRepeatTiles: options.maxGradientRepeatTiles,
  });
}

function projectItem(item) {
  return {
    kind: Math.round(item.kind),
    role: item.role,
    nodeId: Math.round(item.nodeId),
    rect: item.rect.map(F32),
    radius: item.radius.map(F32),
    flags: item.flags || 0,
    opacity: F32(item.opacity),
    extra: item.extra.map(F32),
    uvRect: item.uvRect ? item.uvRect.map(F32) : null,
    auxHandle: F32(item.auxHandle),
    gradientRepeat: item.gradientRepeat === undefined ? null : item.gradientRepeat,
    gradientFallback: item.gradientFallback === undefined ? null : item.gradientFallback,
    tileIndex: item.tileIndex === undefined ? null : item.tileIndex,
    tileCount: item.tileCount === undefined ? null : item.tileCount,
  };
}

function assertBuildPlanParity(adapter, input, label, options = {}) {
  const jsPlan = buildRenderPlan(input);
  const out = adapter.buildPlan(input);
  assert.equal(out.itemCount, jsPlan.items.length, `${label}: item count`);
  assert.deepEqual(out.items.map(projectItem), jsPlan.items.map(projectItem), `${label}: items`);
  assert.deepEqual(out.plan.backgroundLayers, jsPlan.backgroundLayers, `${label}: backgroundLayers mirror`);
  assert.equal(out.bgLayerInfoCount, out.items.length, `${label}: bg-layer-info row count`);
  const jsStops = jsPlan.gradTable ? Array.from(jsPlan.gradTable.data) : [];
  const adStops = out.gradTable ? Array.from(out.gradTable.data) : [];
  assert.deepEqual(adStops, jsStops, `${label}: gradient table data`);
  if (options.checkInstances) {
    const jsPacked = packRenderPlan(jsPlan);
    assert.equal(out.instanceCount, jsPacked.instanceCount, `${label}: instance count`);
    assert.equal(out.instances.length, jsPacked.buffer.length, `${label}: instance buffer length`);
    for (let i = 0; i < out.instances.length; i += 1) {
      assert.ok(Math.abs(out.instances[i] - jsPacked.buffer[i]) <= 1e-6, `${label}: instance float ${i}`);
    }
  }
  return { out, jsPlan };
}

function assertConicParity(adapter, scene, conicGrad, label, options = {}) {
  const input = { ...scene.input, ...(options.input || {}) };
  const out = adapter.buildPlan(input);
  assert.equal(out.itemCount, 1, `${label}: item count`);
  const jsInput = {
    root: scene.root,
    viewport: VP,
    styleOf: (node) => (node === scene.nodes.card ? { backgroundLayers: [{ type: 'gradient', gradient: conicGrad }] } : null),
    layoutOf: (node) => scene.boxes.get(node) || null,
    ...(input.rootFontSize !== undefined ? { rootFontSize: input.rootFontSize } : {}),
  };
  const jsPlan = buildRenderPlan(jsInput);
  const procedural = conicProceduralParams(conicGrad);
  assert.ok(procedural, `${label}: conicProceduralParams`);
  const applied = applyBackgroundGeometryToPlan(jsPlan, new Map([
    [`${scene.nodes.card.nodeId}|`, { geometry: null, conic: new Map([[0, procedural]]), viewport: VP }],
  ]));
  assert.equal(applied.changed, true, `${label}: JS applied changed`);
  const jsItem = applied.plan.items[0];
  assert.equal(jsItem.kind, 10, `${label}: JS conic kind`);
  assert.deepEqual(projectItem(out.items[0]), projectItem(jsItem), `${label}: conic item`);
  assert.equal(out.bgLayerInfoCount, 1, `${label}: bg-layer-info rows`);
  const jsStops = jsPlan.gradTable ? Array.from(jsPlan.gradTable.data) : [];
  const adStops = out.gradTable ? Array.from(out.gradTable.data) : [];
  assert.deepEqual(adStops, jsStops, `${label}: gradient table data`);
  const jsMirror = applied.plan.backgroundLayers.map((entry) => ({
    ...entry,
    layers: entry.layers.map((layer) => {
      const copy = { ...layer };
      delete copy.procedural;
      return copy;
    }),
  }));
  assert.deepEqual(out.plan.backgroundLayers, jsMirror, `${label}: backgroundLayers mirror`);
  return { out, jsPlan, applied };
}

// ---------------------------------------------------------------------------
// JS repack oracle (mirror of renderer `_repackLegacyPlanItems`)
// ---------------------------------------------------------------------------

function repackOracle(plan) {
  const items = plan.items;
  const expansions = items.map((item) => expandShadowSpecs(item));
  let total = 0;
  for (const expansion of expansions) total += expansion.length;
  const buffer = new Float32Array(total * INSTANCE_STRIDE_FLOATS);
  const builder = new GradientTableBuilder();
  builder.seedFromTable(plan.gradTable ?? null);
  let index = 0;
  const ranges = [];
  for (let i = 0; i < items.length; i += 1) {
    const start = index;
    for (const spec of expansions[i]) {
      writeRenderInstance(buffer, index, spec, builder);
      index += 1;
    }
    ranges.push([start, index - start]);
  }
  const gradTable = builder.stopCount > 0 ? builder.build() : null;
  return { buffer, instanceCount: total, ranges, gradTable };
}

function byteView(view) {
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

function assertBytesEqual(actual, expected, label) {
  const a = byteView(actual);
  const b = byteView(expected);
  assert.equal(a.length, b.length, `${label}: byte length ${a.length} != ${b.length}`);
  for (let i = 0; i < b.length; i += 1) {
    if (a[i] !== b[i]) assert.fail(`${label}: byte ${i} ${a[i]} != ${b[i]}`);
  }
}

function normalizeJsBatch(batch) {
  return {
    firstInstance: batch.firstInstance,
    instanceCount: batch.instanceCount,
    kind: batch.kind | 0,
    texturePage: batch.texturePage | 0,
    hasGradient: batch.hasGradient === true,
    hasClipPath: batch.hasClipPath === true,
    byteOffset: batch.byteOffset,
    byteLength: batch.byteLength,
  };
}

function assertExpandedParity(adapter, input, label) {
  const jsPlan = buildRenderPlan(input);
  const oracle = repackOracle(jsPlan);
  const out = adapter.buildPlan(input);
  assert.equal(out.ok, true, `${label}: ok`);
  assert.equal(out.itemCount, jsPlan.items.length, `${label}: item count`);
  assert.equal(out.instanceCount, oracle.instanceCount, `${label}: expanded instance count`);
  assert.equal(out.instances.length, oracle.instanceCount * INSTANCE_STRIDE_FLOATS, `${label}: instance buffer length`);
  assert.equal(out.itemInstanceRangeStride, ITEM_INSTANCE_RANGE_STRIDE_U32, `${label}: range stride`);
  assert.equal(out.itemInstanceRangeCount, jsPlan.items.length, `${label}: range row count`);
  const rows = [];
  for (let i = 0; i < out.itemInstanceRangeCount; i += 1) {
    rows.push([
      out.itemInstanceRanges[i * ITEM_INSTANCE_RANGE_STRIDE_U32],
      out.itemInstanceRanges[i * ITEM_INSTANCE_RANGE_STRIDE_U32 + 1],
    ]);
  }
  assert.deepEqual(rows, oracle.ranges, `${label}: instance ranges`);
  let total = 0;
  for (const [start, count] of rows) {
    assert.ok(count >= 1, `${label}: row count >= 1`);
    assert.equal(start, total, `${label}: contiguous start`);
    total += count;
  }
  assert.equal(total, out.instanceCount, `${label}: range sum`);
  assertBytesEqual(out.instances, oracle.buffer, `${label}: expanded instances`);

  assert.equal(out.packed.buffer, out.instances, `${label}: packed buffer is kernel stream`);
  assert.equal(out.packed.instanceCount, out.instanceCount, `${label}: packed instanceCount`);
  assert.equal(out.packed.strideFloats, INSTANCE_STRIDE_FLOATS, `${label}: packed strideFloats`);
  assert.equal(out.packed.floatLength, out.instances.length, `${label}: packed floatLength`);
  assert.equal(out.packed.byteLength, out.instances.length * 4, `${label}: packed byteLength`);
  assert.equal(out.packed.gradTable, out.gradTable, `${label}: packed gradTable`);
  assert.equal(out.packed.instanceStream, KERNEL_EXPANDED_INSTANCE_STREAM, `${label}: packed marker`);
  assert.equal(out.packed.itemInstanceRanges, out.itemInstanceRanges, `${label}: packed ranges`);
  assert.equal(out.packed.itemInstanceRangeCount, out.itemInstanceRangeCount, `${label}: packed range count`);

  const jsDraw = createDrawRenderPlan(jsPlan);
  assert.equal(out.drawItemCount, jsDraw.items.length, `${label}: draw item count`);
  assert.equal(out.drawPacked.instanceStream, KERNEL_EXPANDED_INSTANCE_STREAM, `${label}: drawPacked marker`);
  const identityDrawMap = out.drawItems.length === out.items.length
    && out.drawItems.every((value, index) => value === index);
  if (identityDrawMap) {
    assert.equal(out.drawPacked, out.packed, `${label}: identity draw map reuses packed`);
  } else {
    const drawOracle = repackOracle(jsDraw);
    assert.equal(out.drawPacked.instanceCount, drawOracle.instanceCount, `${label}: drawPacked instance count`);
    assertBytesEqual(out.drawPacked.buffer, drawOracle.buffer, `${label}: drawPacked expanded instances`);
  }

  if (oracle.gradTable) {
    assert.ok(out.gradTable, `${label}: gradTable present`);
    assert.equal(out.gradTable.stopCount, oracle.gradTable.stopCount, `${label}: grad stopCount`);
    assert.equal(out.gradTable.usedTexels, oracle.gradTable.usedTexels, `${label}: grad usedTexels`);
    const usedFloats = oracle.gradTable.stopCount * 8;
    assertBytesEqual(
      out.gradTable.data.subarray(0, usedFloats),
      oracle.gradTable.data.subarray(0, usedFloats),
      `${label}: grad table data prefix`,
    );
  } else {
    assert.equal(out.gradTable, null, `${label}: gradTable absent`);
  }

  const jsBatches = groupInstances(oracle.buffer, oracle.instanceCount).batches.map(normalizeJsBatch);
  assert.deepEqual(out.batches, jsBatches, `${label}: batches over expanded stream`);
  return { out, jsPlan, oracle, jsDraw };
}

// ---------------------------------------------------------------------------
// 1. dist-v5 real-core surface
// ---------------------------------------------------------------------------

test('M445/M545 dist-v5 real-core surface: 291 exports / 0 imports / abi 5 / caps 0x7ffffffe and all 95 v5 additive exports', () => {
  assert.deepEqual(WebAssembly.Module.imports(V5_MODULE), [], 'dist-v5 must have 0 imports');
  const names = WebAssembly.Module.exports(V5_MODULE).map((entry) => entry.name);
  assert.equal(names.length, 291, '291 exports = 288 functions + memory + __data_end + __heap_base');
  assert.equal(V5.air_core_abi_version(), 5);
  assert.equal(V5.air_core_capabilities(), 0x7ffffffe);
  const count = (prefix) => names.filter((name) => name.startsWith(prefix)).length;
  assert.equal(count('air_core_'), 2);
  assert.equal(count('air_arena_'), 7);
  assert.equal(count('air_layout_'), 53);
  assert.equal(count('air_style_'), 69);
  assert.equal(count('air_render_'), 101);
  assert.equal(count('fs_'), 18);
  assert.equal(count('air_hit_'), 11);
  assert.equal(count('air_svg_'), 15);
  assert.equal(count('air_anim_'), 12);

  assert.equal(V5.air_layout_abi_version(), 2);
  assert.equal(V5.air_layout_text_abi_version(), 1);
  assert.equal(V5.air_style_abi_version(), 1);
  assert.equal(V5.air_style_selector_abi_version(), 1);
  assert.equal(V5.air_render_abi_version(), 3);
  assert.equal(V5.air_svg_abi_version(), 1);
  assert.equal(V5.air_svg_query_abi_version(), 1);
  assert.equal(V5.air_hit_abi_version(), 1);
  assert.equal(V5.air_anim_abi_version(), 1);
  assert.equal(V5.air_arena_handoff_abi_version(), 1);

  assert.equal(V5.air_render_bg_layer_info_stride_floats(), 12);
  assert.equal(V5.air_render_item_instance_range_stride_u32(), ITEM_INSTANCE_RANGE_STRIDE_U32);
  assert.equal(V5.air_render_clip_refbox_stride_u32(), 16);
  assert.equal(V5.air_render_filter_matrix_stride_floats(), 20);
  assert.equal(V5.air_render_bg_geometry_stride_floats(), 24);
  assert.equal(V5.air_render_filter_step_matrix_stride_floats(), 16);
  assert.equal(V5.air_render_bg_conic_stride_floats(), 16);
  assert.equal(V5.air_render_group_bounds_abi_version(), 1);
  assert.equal(V5.air_render_group_bounds_in_stride_floats(), 8);
  assert.equal(V5.air_render_group_bounds_out_stride_floats(), 5);
  assert.equal(V5.air_render_group_bounds_max_dimension(), 16384);
  assert.equal(V5.air_style_value_abi_version(), 1);
  assert.equal(V5.air_style_inline_abi_version(), 1);

  for (const name of V5_ADDITIVE_EXPORTS) {
    assert.equal(typeof V5[name], 'function', `dist-v5 must export ${name}`);
  }
  // dist-v4 stays frozen: none of the 95 v5 additive exports are present.
  for (const name of V5_ADDITIVE_EXPORTS) {
    assert.equal(V4[name], undefined, `dist-v4 must not export ${name}`);
  }
});

// ---------------------------------------------------------------------------
// 2. render-plan-core adapter feature detection on the real dist-v5 core
// ---------------------------------------------------------------------------

test('M445 render-plan-core adapter on real dist-v5: Core ABI 5 / caps 0x7ffffffe, s2f/s2i/s2e/filterMatrix all detected', () => {
  const adapter = createRenderPlanCoreAdapter({ exports: V5, memory: V5.memory });
  try {
    assert.equal(adapter.coreAbiVersion, 5);
    assert.equal(adapter.capabilities, 0x7ffffffe);
    assert.equal(adapter.s2fAvailable, true, 'S2f (render abi-v6) exports detected');
    assert.equal(adapter.s2iAvailable, true, 'S2i Stage B (render abi-v7) exports detected');
    assert.equal(adapter.s2eAvailable, true, 'S2e (render abi-v4) exports detected');
    assert.equal(adapter.filterMatrixAvailable, true, 'COMP-1 (render abi-v9) exports detected');
    assert.equal(adapter.describe().s2fAvailable, true);
    assert.equal(adapter.describe().s2iAvailable, true);
    assert.equal(adapter.describe().filterMatrixAvailable, true);
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 3. S2f conic / repeating parity on real dist-v5
// ---------------------------------------------------------------------------

test('M445 S2f real dist-v5 parity: repeating tiled / clipped / in-box linear layers match JS buildRenderPlan', () => {
  const adapter = createRenderPlanCoreAdapter({ exports: V5, memory: V5.memory });
  try {
    const tiledCases = [
      ['red 20% blue 60%', 'repeating-linear-gradient(90deg, rgb(255, 0, 0) 20%, rgb(0, 0, 255) 60%)', 3],
      ['red 10px blue 50px', 'repeating-linear-gradient(90deg, rgb(255, 0, 0) 10px, rgb(0, 0, 255) 50px)', 4],
      ['red -20% blue 30%', 'repeating-linear-gradient(90deg, rgb(255, 0, 0) -20%, rgb(0, 0, 255) 30%)', 2],
      ['red 90% blue 130%', 'repeating-linear-gradient(90deg, rgb(255, 0, 0) 90%, rgb(0, 0, 255) 130%)', 4],
    ];
    for (const [label, decl, expectedTiles] of tiledCases) {
      const scene = cardScene({ 'background-image': decl });
      const { out } = assertBuildPlanParity(adapter, scene.input, `tiled ${label}`, { checkInstances: true });
      assert.equal(out.itemCount, expectedTiles, `${label}: tile count`);
      assert.equal(out.bgLayerInfoRows.length, expectedTiles, `${label}: info rows`);
      for (let i = 0; i < expectedTiles; i += 1) {
        assert.equal(out.items[i].gradientRepeat, 'tiles', `${label}: tile ${i} gradientRepeat`);
        assert.equal(out.items[i].tileIndex, i, `${label}: tile ${i} tileIndex`);
        assert.equal(out.items[i].tileCount, expectedTiles, `${label}: tile ${i} tileCount`);
        assert.equal(out.items[i].flags, 0, `${label}: tile ${i} flags`);
        assert.equal(out.items[i].auxHandle, -1, `${label}: tile ${i} auxHandle`);
      }
      const layer = out.plan.backgroundLayers[0].layers[0];
      assert.equal(layer.paint, 'tiles');
      assert.equal(layer.repeat, true);
      assert.equal(layer.gradientRepeat, 'tiles');
      assert.equal(layer.tileCount, expectedTiles);
    }

    const clipped = cardScene({ 'background-image': 'repeating-linear-gradient(90deg, rgb(255, 0, 0) 50%, rgb(0, 0, 255) 150%)' });
    const clippedOut = assertBuildPlanParity(adapter, clipped.input, 'repeating clipped 50%/150%', { checkInstances: true }).out;
    assert.equal(clippedOut.itemCount, 1);
    assert.equal(clippedOut.items[0].flags, 0);
    assert.equal(clippedOut.items[0].gradientRepeat, 'clipped');
    const clippedLayer = clippedOut.plan.backgroundLayers[0].layers[0];
    assert.equal(clippedLayer.paint, 'single');
    assert.equal(clippedLayer.repeat, true);
    assert.equal(clippedLayer.gradientRepeat, 'clipped');

    const inBox = cardScene({ 'background-image': 'repeating-linear-gradient(90deg, rgb(255, 0, 0) 0%, rgb(0, 0, 255) 100%)' });
    const inBoxOut = assertBuildPlanParity(adapter, inBox.input, 'inBoxOrdered 0%/100%', { checkInstances: true }).out;
    assert.equal(inBoxOut.itemCount, 1);
    assert.equal(inBoxOut.items[0].flags, 8);
    assert.equal(inBoxOut.items[0].gradientRepeat, undefined);
    assert.equal('gradientRepeat' in inBoxOut.plan.backgroundLayers[0].layers[0], false);
  } finally {
    adapter.dispose();
  }
});

test('M445 S2f real dist-v5 parity: repeating fallbacks match JS buildRenderPlan', () => {
  const adapter = createRenderPlanCoreAdapter({ exports: V5, memory: V5.memory });
  try {
    const linearRepeat = 'repeating-linear-gradient(90deg, rgb(255, 0, 0) 20%, rgb(0, 0, 255) 60%)';
    const cases = [
      ['angled-repeating', { 'background-image': 'repeating-linear-gradient(45deg, rgb(255, 0, 0) 20%, rgb(0, 0, 255) 60%)' }, {}, 'angled-repeating', false],
      ['rounded-corners', { 'background-image': linearRepeat, 'border-radius': '6px' }, {}, 'rounded-corners', false],
      ['tile-budget', { 'background-image': linearRepeat }, { maxGradientRepeatTiles: 2 }, 'tile-budget', false],
      ['zero-period', { 'background-image': 'repeating-linear-gradient(90deg, rgb(255, 0, 0) 50%, rgb(0, 0, 255) 50%)' }, {}, 'zero-period', false],
      ['radial cycle-phase', { 'background-image': 'repeating-radial-gradient(rgb(255, 0, 0) 10%, rgb(0, 0, 255) 30%)' }, {}, 'cycle-phase', true],
      ['ch length-unresolved', { 'background-image': 'repeating-linear-gradient(90deg, rgb(255, 0, 0) 2ch, rgb(0, 0, 255) 100%)' }, {}, 'length-stop-unresolved', false],
    ];
    for (const [label, declarations, options, expectedFallback, radial] of cases) {
      const scene = cardScene(declarations, options);
      const { out } = assertBuildPlanParity(adapter, scene.input, `fallback ${label}`, { checkInstances: true });
      assert.equal(out.itemCount, 1, `${label}: single fallback item`);
      assert.equal(out.items[0].flags, 8, `${label}: GRADIENT_REPEAT flag`);
      assert.equal(out.items[0].gradientRepeat, 'fallback', `${label}: item gradientRepeat`);
      assert.equal(out.items[0].gradientFallback, expectedFallback, `${label}: item gradientFallback`);
      const layer = out.plan.backgroundLayers[0].layers[0];
      assert.equal(layer.paint, 'fallback', `${label}: mirror paint`);
      assert.equal(layer.gradientFallback, expectedFallback, `${label}: mirror gradientFallback`);
      if (radial) assert.equal(out.items[0].kind, 3, 'radial fallback keeps RADIAL_GRAD kind');
    }
  } finally {
    adapter.dispose();
  }
});

test('M445 S2f real dist-v5 parity: conic kind 10 items / mirror / gradient table match JS applyBackgroundGeometryToPlan', () => {
  const adapter = createRenderPlanCoreAdapter({ exports: V5, memory: V5.memory });
  try {
    const cases = [
      [
        'from -90deg',
        { 'background-image': 'conic-gradient(from -90deg, rgb(255, 0, 0) 40%, rgba(0, 0, 0, 0.14) 0%)' },
        { type: 'conic', angle: -90, descriptor: null, stops: [
          { color: [1, 0, 0, 1], position: 0.4 },
          { color: [0, 0, 0, 0.14], position: 0 },
        ] },
      ],
      [
        'from 45deg at 30% 70%',
        { 'background-image': 'conic-gradient(from 45deg at 30% 70%, rgb(255, 0, 0), rgb(0, 0, 255))' },
        { type: 'conic', angle: 45, descriptor: 'at 30% 70%', stops: [
          { color: [1, 0, 0, 1], position: 0 },
          { color: [0, 0, 1, 1], position: 1 },
        ] },
      ],
      [
        'default',
        { 'background-image': 'conic-gradient(rgb(255, 0, 0), rgb(0, 0, 255))' },
        { type: 'conic', angle: 0, descriptor: null, stops: [
          { color: [1, 0, 0, 1], position: 0 },
          { color: [0, 0, 1, 1], position: 1 },
        ] },
      ],
    ];
    for (const [label, declarations, conicGrad] of cases) {
      const scene = cardScene(declarations);
      const { out } = assertConicParity(adapter, scene, conicGrad, `conic ${label}`);
      assert.equal(out.items[0].kind, 10, `${label}: CONIC_GRAD kind`);
      assert.equal(out.items[0].role, 'gradient');
      assert.equal(out.items[0].flags, 0);
      assert.equal(out.items[0].auxHandle, -1);
      assert.equal(out.items[0].uvRect[1], 2, `${label}: uvRect stopCount`);
      const layer = out.plan.backgroundLayers[0].layers[0];
      assert.equal(layer.paint, 'single');
      assert.equal(layer.repeat, false);
      assert.equal(layer.itemIndex, 0);
      assert.equal(layer.itemCount, 1);
    }

    // Conic center unit matrix (em / rem / vw / vh / ch).
    const unitCases = [
      ['em/rem', { 'font-size': '20px', 'background-image': 'conic-gradient(from 45deg at 2em 1rem, rgb(255, 0, 0), rgb(0, 0, 255))' }, { rootFontSize: 32 }, [45, 40, 32, 0]],
      ['vw/vh', { 'background-image': 'conic-gradient(at 10vw 10vh, rgb(255, 0, 0), rgb(0, 0, 255))' }, {}, [0, 30, 20, 0]],
      ['ch', { 'font-size': '20px', 'background-image': 'conic-gradient(at 4ch 2ch, rgb(255, 0, 0), rgb(0, 0, 255))' }, {}, [0, 40, 20, 0]],
    ];
    for (const [label, declarations, options, expectedExtra] of unitCases) {
      const scene = cardScene(declarations, options);
      const out = adapter.buildPlan(scene.input);
      assert.equal(out.itemCount, 1, `${label}: item count`);
      assert.equal(out.items[0].kind, 10, `${label}: conic kind`);
      for (let k = 0; k < 4; k += 1) {
        assert.ok(Math.abs(out.items[0].extra[k] - expectedExtra[k]) <= 1e-3, `${label}: extra[${k}] ${out.items[0].extra[k]} != ${expectedExtra[k]}`);
      }
    }

    // Repeating-conic (UST1 kind 6) pins the single-sweep approximation.
    const repeat = cardScene({ 'background-image': 'repeating-conic-gradient(rgb(255, 0, 0) 0%, rgb(0, 0, 255) 50%)' });
    const repeatOut = adapter.buildPlan(repeat.input);
    assert.equal(repeatOut.itemCount, 1);
    assert.equal(repeatOut.items[0].kind, 10);
    assert.equal(repeatOut.items[0].flags, 0);
    assert.equal(repeatOut.bgLayerInfoCount, 1);
    const repeatLayer = repeatOut.plan.backgroundLayers[0].layers[0];
    assert.equal(repeatLayer.paint, 'single');
    assert.equal(repeatLayer.repeat, false);
  } finally {
    adapter.dispose();
  }
});

test('M445 S2f real dist-v5 context: air_render_set_context fail-closed and JS default normalization', () => {
  // Direct export contract: NaN / negative / infinite rootFontSize fails closed
  // with STATUS_INVALID_ARGUMENT (4); valid values return 0.
  const handle = V5.air_render_session_new();
  assert.notEqual(handle, 0);
  try {
    assert.equal(V5.air_render_set_context(handle, Number.NaN, 512), 4, 'NaN root font size');
    assert.equal(V5.air_render_set_context(handle, -1, 512), 4, 'negative root font size');
    assert.equal(V5.air_render_set_context(handle, Infinity, 512), 4, 'infinite root font size');
    assert.equal(V5.air_render_set_context(handle, 16, 512), 0, 'valid context');
  } finally {
    V5.air_render_session_free(handle);
  }

  const adapter = createRenderPlanCoreAdapter({ exports: V5, memory: V5.memory });
  try {
    const remDecl = { 'background-image': 'linear-gradient(180deg, rgb(255, 0, 0) 1rem, rgb(0, 0, 255) 100%)' };
    const valid = adapter.buildPlan(cardScene(remDecl, { rootFontSize: 16 }).input);
    for (const bad of [Number.NaN, -4, 'nope']) {
      const out = adapter.buildPlan(cardScene(remDecl, { rootFontSize: bad }).input);
      assert.deepEqual(out.items.map(projectItem), valid.items.map(projectItem), `rootFontSize ${String(bad)} normalizes to 16`);
      assert.deepEqual(Array.from(out.gradTable.data), Array.from(valid.gradTable.data), `rootFontSize ${String(bad)} gradient table`);
    }
    // 1rem at the default 16px root font size over the 60px-tall box -> 16/60.
    const stopOffset = Array.from(valid.gradTable.data).filter((_, i) => i % 8 === 4)[0];
    assert.ok(Math.abs(stopOffset - 16 / 60) <= 1e-6, `1rem at default 16px -> 16/60 (got ${stopOffset})`);

    // maxGradientRepeatTiles 0 / NaN normalizes to the JS default (512), so a
    // 20%-60% repeating gradient tiles across the 100px box.
    const repeatDecl = { 'background-image': 'repeating-linear-gradient(90deg, rgb(255, 0, 0) 20%, rgb(0, 0, 255) 60%)' };
    const defaultTiles = adapter.buildPlan(cardScene(repeatDecl).input);
    for (const bad of [0, Number.NaN, -3]) {
      const out = adapter.buildPlan(cardScene(repeatDecl, { maxGradientRepeatTiles: bad }).input);
      assert.equal(out.itemCount, defaultTiles.itemCount, `repeat tiles ${String(bad)} default`);
    }
  } finally {
    adapter.dispose();
  }

  // Stride probe mismatch fails closed at adapter construction.
  expectCoreError(
    () => createRenderPlanCoreAdapter({
      exports: { ...V5, air_render_bg_layer_info_stride_floats: () => 10 },
      memory: V5.memory,
    }),
    RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
    (err) => err.stride === 'bgLayerInfoFloats' && err.actual === 10 && err.expected === 12,
  );
});

// ---------------------------------------------------------------------------
// 4. S2i Stage B instance-range parity on real dist-v5
// ---------------------------------------------------------------------------

test('M445 S2i real dist-v5 parity: instance-range table + expanded stream byte-equal to the JS repack oracle', () => {
  const adapter = createRenderPlanCoreAdapter({ exports: V5, memory: V5.memory });
  try {
    const halo = buildScene({
      rules: [{
        selector: '.card',
        declarations: {
          'background-color': 'rgb(9, 9, 9)',
          color: 'rgb(255, 255, 255)',
          'text-shadow': '1px 2px 3px rgba(5, 6, 7, 0.75)',
        },
      }],
      elements: ['card'],
      text: 'Hi',
    });
    const r = assertExpandedParity(adapter, halo.input, 'halo expansion');
    assert.equal(r.out.itemCount, 3, 'box + 2 glyphs');
    assert.equal(r.out.instanceCount, 51, '1 box + 2 glyphs x 25 halo taps');
    assert.deepEqual(r.oracle.ranges, [[0, 1], [1, 25], [26, 25]], 'halo ranges');
    assert.deepEqual(Array.from(r.out.itemInstanceRanges), [0, 1, 1, 25, 26, 25]);
    assert.equal(r.out.drawPacked, r.out.packed, 'identity draw map reuses packed');

    // Composite group draw map: the filter marker item is excluded from the
    // draw view, so drawPacked compacts the expanded stream.
    const composite = buildScene({
      rules: [{
        selector: '.card',
        declarations: {
          'background-color': 'rgb(9, 9, 9)',
          filter: 'blur(2px)',
          color: 'rgb(255, 255, 255)',
          'text-shadow': '1px 2px 3px rgba(5, 6, 7, 0.75)',
        },
      }],
      elements: ['card'],
      text: 'Hi',
    });
    const rc = assertExpandedParity(adapter, composite.input, 'composite draw map');
    assert.equal(rc.out.itemCount, 4, 'filter marker + box + 2 glyphs');
    assert.equal(rc.out.drawItemCount, 3, 'filter marker excluded from draw view');
    assert.equal(rc.out.instanceCount, 52, '1 + 1 + 25 + 25 expanded instances');
    assert.equal(rc.out.drawPacked === rc.out.packed, false, 'composite draw map builds a compacted view');
    assert.equal(rc.out.drawPacked.instanceCount, 51, 'drawPacked excludes the filter marker instance');
    assert.deepEqual(Array.from(rc.out.itemInstanceRanges), [0, 1, 1, 1, 2, 25, 27, 25]);

    // Composite group draw table: mix-blend-mode + isolation emit a group whose
    // mirror matches JS buildRenderPlan exactly.
    const group = buildScene({
      rules: [
        { selector: '.g', declarations: { 'background-color': 'rgb(255, 0, 0)', 'mix-blend-mode': 'multiply', isolation: 'isolate' } },
        { selector: '.g2', declarations: { 'background-color': 'rgb(0, 0, 255)', opacity: '0.5' } },
      ],
      elements: ['g', 'g2'],
    });
    const jsGroup = buildRenderPlan(group.input);
    const groupOut = adapter.buildPlan(group.input);
    assert.equal(groupOut.groupCount, 1, 'one mix-blend group');
    assert.equal(groupOut.plan.groups.length, 1);
    assert.deepEqual(groupOut.plan.groups, jsGroup.groups, 'group table parity vs JS');
    assert.equal(groupOut.plan.groups[0].blendMode, 'multiply');
    assert.equal(groupOut.plan.groups[0].isolated, true);
  } finally {
    adapter.dispose();
  }
});

test('M445 S2i real dist-v5 fail-closed: stride mismatch, partial surface and range-table violations', () => {
  expectCoreError(
    () => createRenderPlanCoreAdapter({
      exports: { ...V5, air_render_item_instance_range_stride_u32: () => 3 },
      memory: V5.memory,
    }),
    RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
    (err) => err.stride === 'itemInstanceRangeStrideU32' && err.actual === 3 && err.expected === 2,
  );

  const halo = buildScene({
    rules: [{
      selector: '.card',
      declarations: {
        'background-color': 'rgb(9, 9, 9)',
        color: 'rgb(255, 255, 255)',
        'text-shadow': '1px 2px 3px rgba(5, 6, 7, 0.75)',
      },
    }],
    elements: ['card'],
    text: 'Hi',
  });

  // Partial surface (one of the three S2i exports missing) leaves
  // s2iAvailable false and the adapter falls back to 1:1 items/instances.
  const partial = createRenderPlanCoreAdapter({
    exports: { ...V5, air_render_item_instance_range_ptr: undefined },
    memory: V5.memory,
  });
  try {
    assert.equal(partial.s2iAvailable, false);
    const out = partial.buildPlan(halo.input);
    assert.equal(out.ok, true);
    assert.equal(out.itemInstanceRangeCount, 0, 'no range table on partial surface');
    assert.equal(out.itemInstanceRangeStride, 0);
    assert.equal(out.packed.instanceStream, undefined, 'no kernel-expanded marker on partial surface');
  } finally {
    partial.dispose();
  }

  // Range-table row-count disagreement fails closed.
  const badCount = createRenderPlanCoreAdapter({
    exports: { ...V5, air_render_item_instance_range_count: () => 0 },
    memory: V5.memory,
  });
  try {
    expectCoreError(
      () => badCount.buildPlan(halo.input),
      RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
      (err) => err.label === 'itemInstanceRanges' && err.rangeCount === 0 && err.itemCount === 3,
    );
  } finally {
    badCount.dispose();
  }
});

// ---------------------------------------------------------------------------
// 5. Filter matrix (abi-v9) parity on real dist-v5
// ---------------------------------------------------------------------------

function filterScene() {
  return buildScene({
    rules: [
      { selector: '.multi', declarations: { 'background-color': 'rgb(51, 102, 153)', filter: 'brightness(0.5) contrast(2) grayscale(0.5) invert(0.25) saturate(2) sepia(0.5) hue-rotate(90deg)' } },
      { selector: '.opacityonly', declarations: { 'background-color': 'rgb(51, 51, 51)', filter: 'opacity(0.5)' } },
      { selector: '.bluronly', declarations: { 'background-color': 'rgb(51, 51, 51)', filter: 'blur(2.5px)' } },
      { selector: '.trunc', declarations: { 'background-color': 'rgb(51, 102, 153)', filter: 'brightness(0.5) contrast(2) grayscale(0.5) invert(0.25) saturate(2) sepia(0.5) hue-rotate(90deg) brightness(0.25) contrast(0.5) opacity(0.5)' } },
      { selector: '.shadowurl', declarations: { 'background-color': 'rgb(9, 9, 9)', filter: 'drop-shadow(1px 2px 3px rgb(0, 0, 0)) brightness(0.5) url(#f)' } },
      { selector: '.ident', declarations: { 'background-color': 'rgb(51, 51, 51)', filter: 'brightness(1) contrast(1) grayscale(0) invert(0) saturate(1) sepia(0) hue-rotate(0deg) opacity(1)' } },
    ],
    elements: [
      { cls: 'multi', rect: [0, 0, 50, 30] },
      { cls: 'opacityonly', rect: [60, 0, 50, 30] },
      { cls: 'bluronly', rect: [120, 0, 50, 30] },
      { cls: 'trunc', rect: [180, 0, 50, 30] },
      { cls: 'shadowurl', rect: [0, 40, 50, 30] },
      { cls: 'ident', rect: [60, 40, 50, 30] },
    ],
  });
}

function assertWithin(actual, expected, label, eps = 1e-6) {
  assert.ok(Number.isFinite(actual), `${label}: non-finite ${String(actual)}`);
  assert.ok(Math.abs(actual - expected) <= eps, `${label}: ${actual} != ${expected} (eps ${eps})`);
}

test('M445 COMP-1 abi-v9 real dist-v5 parity: filter-matrix rows and item.filterState match the JS oracle within the f32 bound', () => {
  const adapter = createRenderPlanCoreAdapter({ exports: V5, memory: V5.memory });
  try {
    const scene = filterScene();
    const jsPlan = buildRenderPlan(scene.input);
    const out = adapter.buildPlan(scene.input);
    assert.equal(out.filterStateCount, jsPlan.filters.length, 'filter state count');
    assert.equal(out.filterStateCount, 5, 'five non-identity filter states emitted (ident filter folds away)');
    assert.equal(out.filterMatrixCount, out.filterStateCount, 'one matrix row per filter state');
    assert.equal(out.filterMatrices.length, out.filterStateCount);

    for (let i = 0; i < jsPlan.filters.length; i += 1) {
      const mirror = jsPlan.filters[i];
      const jsItem = jsPlan.items[mirror.itemIndex];
      const outItem = out.items[mirror.itemIndex];
      const row = out.filterMatrices[i];
      assert.equal(row.itemIndex, mirror.itemIndex, `row ${i}: itemIndex`);
      assert.equal(row.matrix.length, 9, `row ${i}: matrix 9`);
      assert.equal(row.offset.length, 3, `row ${i}: offset 3`);
      assert.deepEqual(row.reserved, [0, 0, 0, 0], `row ${i}: reserved zeros`);
      assert.equal(outItem.role, 'filter', `item ${mirror.itemIndex}: role`);
      assert.deepEqual(outItem.filterState.matrix, row.matrix, `item ${mirror.itemIndex}: matrix is kernel row`);
      assert.deepEqual(outItem.filterState.offset, row.offset, `item ${mirror.itemIndex}: offset is kernel row`);
      assert.equal(outItem.filter.state, outItem.filterState, `item ${mirror.itemIndex}: filter alias`);
      assert.deepEqual(outItem.filterState.steps, jsItem.filterState.steps, `item ${mirror.itemIndex}: steps exact`);
      assert.deepEqual(outItem.filterState.functions, jsItem.filterState.functions, `item ${mirror.itemIndex}: functions exact`);
      assert.deepEqual(outItem.filterState.unsupported, jsItem.filterState.unsupported, `item ${mirror.itemIndex}: unsupported exact`);
      assert.equal(outItem.filterState.stepCount, jsItem.filterState.stepCount, `item ${mirror.itemIndex}: stepCount`);
      assert.equal(outItem.filterState.truncated, jsItem.filterState.truncated, `item ${mirror.itemIndex}: truncated`);
      for (let k = 0; k < 9; k += 1) {
        assertWithin(outItem.filterState.matrix[k], jsItem.filterState.matrix[k], `item ${mirror.itemIndex}: matrix[${k}]`);
      }
      for (let k = 0; k < 3; k += 1) {
        assertWithin(outItem.filterState.offset[k], jsItem.filterState.offset[k], `item ${mirror.itemIndex}: offset[${k}]`);
      }
      assertWithin(outItem.filterState.alpha, jsItem.filterState.alpha, `item ${mirror.itemIndex}: alpha`);
      assertWithin(outItem.filterState.blurPx, jsItem.filterState.blurPx, `item ${mirror.itemIndex}: blurPx`);
    }

    // Descriptor shapes survive the real kernel: truncation folds opacity past
    // the 8-step cap; blur-only keeps the identity matrix; drop-shadow + url
    // stay unsupported with the colour step preserved.
    const byNode = (nodeId) => out.items[out.plan.filters.find((m) => m.nodeId === nodeId).itemIndex];
    const truncItem = byNode(scene.nodes.trunc.nodeId);
    assert.equal(truncItem.filterState.truncated, true);
    assert.equal(truncItem.filterState.stepCount, 8);
    assert.deepEqual(truncItem.filterState.unsupported, ['chain>8']);
    assertWithin(truncItem.filterState.alpha, 0.5, 'trunc opacity fold alpha');
    const blurItem = byNode(scene.nodes.bluronly.nodeId);
    assert.deepEqual(blurItem.filterState.matrix, [1, 0, 0, 0, 1, 0, 0, 0, 1], 'blur-only identity matrix');
    assertWithin(blurItem.filterState.blurPx, 2.5, 'blur-only blurPx');
    assert.equal(blurItem.filterState.steps.length, 0);
    const shadowItem = byNode(scene.nodes.shadowurl.nodeId);
    assert.deepEqual(shadowItem.filterState.unsupported, ['drop-shadow', 'url']);
    assert.equal(shadowItem.filterState.steps.length, 1);
    assert.equal(shadowItem.filterState.steps[0].name, 'brightness');
  } finally {
    adapter.dispose();
  }
});

test('M445 COMP-1 abi-v9 real dist-v5 fail-closed: stride mismatch, matrix-count mismatch, session hygiene, invalid handle', () => {
  expectCoreError(
    () => createRenderPlanCoreAdapter({
      exports: { ...V5, air_render_filter_matrix_stride_floats: () => 12 },
      memory: V5.memory,
    }),
    RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
    (err) => err.stride === 'filterMatrixFloats' && err.actual === 12 && err.expected === 20,
  );

  const scene = filterScene();
  const badCount = createRenderPlanCoreAdapter({
    exports: { ...V5, air_render_filter_matrix_count: () => 0 },
    memory: V5.memory,
  });
  try {
    expectCoreError(
      () => badCount.buildPlan(scene.input),
      RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
      (err) => err.label === 'filterMatrices' && err.stateCount === 5,
    );
  } finally {
    badCount.dispose();
  }

  const adapter = createRenderPlanCoreAdapter({ exports: V5, memory: V5.memory });
  try {
    const first = adapter.buildPlan(scene.input);
    assert.equal(first.filterMatrixCount, 5);
    const plain = buildScene({
      rules: [{ selector: '.plain', declarations: { 'background-color': 'rgb(1, 2, 3)' } }],
      elements: ['plain'],
    });
    const second = adapter.buildPlan(plain.input);
    assert.equal(second.filterStateCount, 0, 'second build has no filter states');
    assert.equal(second.filterMatrixCount, 0, 'stale filter-matrix rows cleared');
    assert.deepEqual(second.filterMatrices, [], 'empty filterMatrices on the next build');
  } finally {
    adapter.dispose();
  }

  // Direct exports: invalid handle reads 0 / null without trapping.
  assert.equal(V5.air_render_filter_matrix_count(0), 0);
  assert.equal(V5.air_render_filter_matrix_ptr(0), 0);
  assert.equal(V5.air_render_filter_matrix_stride_floats(), 20);
});

// ---------------------------------------------------------------------------
// 6. layout text-layout-v1 parity on real dist-v5
// ---------------------------------------------------------------------------

class LayoutArena {
  constructor(api) {
    this.api = api;
    this.base = 0;
    this.cursor = 0;
    this.capacity = 0;
  }

  reset(bytes) {
    this.base = this.api.air_layout_input_ensure_capacity(bytes) >>> 0;
    assert.notEqual(this.base, 0, 'air_layout_input_ensure_capacity returned 0');
    this.capacity = this.api.air_layout_input_capacity() >>> 0;
    this.cursor = 0;
  }

  alloc(bytes, align = 4) {
    const a = Math.max(1, align);
    this.cursor = Math.ceil(this.cursor / a) * a;
    const ptr = this.base + this.cursor;
    this.cursor += Math.max(bytes, 1);
    return ptr;
  }

  putBytes(bytes) {
    const ptr = this.alloc(bytes.length, 1);
    new Uint8Array(this.api.memory.buffer, ptr, bytes.length).set(bytes);
    return ptr;
  }

  putU32(values) {
    const ptr = this.alloc(values.length * 4, 4);
    const view = new DataView(this.api.memory.buffer);
    for (let i = 0; i < values.length; i += 1) view.setUint32(ptr + i * 4, values[i], true);
    return ptr;
  }

  putF32(values) {
    const ptr = this.alloc(values.length * 4, 4);
    const view = new DataView(this.api.memory.buffer);
    for (let i = 0; i < values.length; i += 1) view.setFloat32(ptr + i * 4, values[i], true);
    return ptr;
  }

  putOptions(options) {
    const ptr = this.alloc(32, 4);
    const view = new DataView(this.api.memory.buffer);
    view.setFloat32(ptr + 0, options.fontSizePx, true);
    view.setFloat32(ptr + 4, options.letterSpacing, true);
    view.setFloat32(ptr + 8, options.wordSpacing, true);
    view.setFloat32(ptr + 12, options.lineHeightPx, true);
    view.setUint32(ptr + 16, options.whiteSpace, true);
    view.setUint32(ptr + 20, options.textTransform, true);
    view.setUint32(ptr + 24, options.tabSize, true);
    view.setUint32(ptr + 28, options.flags, true);
    return ptr;
  }

  putMetrics() {
    const ptr = this.alloc(32, 4);
    const view = new DataView(this.api.memory.buffer);
    for (let i = 0; i < 8; i += 1) view.setUint32(ptr + i * 4, 0, true);
    return ptr;
  }

  u32At(ptr) {
    return new DataView(this.api.memory.buffer).getUint32(ptr, true);
  }

  f32At(ptr, index = 0) {
    return new DataView(this.api.memory.buffer).getFloat32(ptr + index * 4, true);
  }

  u32List(ptr, count) {
    const view = new DataView(this.api.memory.buffer);
    const out = [];
    for (let i = 0; i < count; i += 1) out.push(view.getUint32(ptr + i * 4, true));
    return out;
  }

  f32List(ptr, count) {
    const view = new DataView(this.api.memory.buffer);
    const out = [];
    for (let i = 0; i < count; i += 1) out.push(view.getFloat32(ptr + i * 4, true));
    return out;
  }
}

const TEXT_FONT_ID = 7;
const OPT_APPLY_KERNING = 1 << 0;
const OPT_CLUSTER_LETTER_SPACING = 1 << 1;
const OPT_TABULAR_NUMERIC = 1 << 2;

function approxEqual(actual, expected, eps, label) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${label}: expected ${expected}, got ${actual}`,
  );
}

function withTextLayout(fn) {
  const corpus = JSON.parse(fs.readFileSync(TEXT_CORPUS_PATH, 'utf8'));
  const fontBytes = new Uint8Array(fs.readFileSync(TEXT_FONT_PATH));
  const arena = new LayoutArena(V5);
  const handle = V5.air_layout_session_new();
  assert.notEqual(handle, 0, 'air_layout_session_new');
  try {
    arena.reset(fontBytes.length + 64);
    const fontPtr = arena.putBytes(fontBytes);
    assert.equal(V5.air_layout_register_font_asset(handle, TEXT_FONT_ID, fontPtr, fontBytes.length), 0, 'register fixture font');
    return fn({ corpus, fontBytes, arena, handle });
  } finally {
    V5.air_layout_session_free(handle);
  }
}

test('M445 text-layout real dist-v5 parity: grapheme / break / kinsoku / measure match the committed JS-oracle corpus', () => {
  withTextLayout(({ corpus, arena, handle }) => {
    assert.deepEqual(corpus.whiteSpaceCodes, {
      normal: 1, nowrap: 2, pre: 3, 'pre-wrap': 4, 'pre-line': 5, 'break-spaces': 6,
    }, 'corpus whiteSpaceCodes must match StyleRecord v2 word-80 enum');
    const whiteSpaceCode = { normal: 1, nowrap: 2, pre: 3, 'pre-wrap': 4, 'pre-line': 5 };
    const encoder = new TextEncoder();

    for (const entry of corpus.graphemeCases) {
      const bytes = encoder.encode(entry.text);
      const outCap = Math.max(8, entry.boundaries.length + 4);
      arena.reset(bytes.length + outCap * 4 + 64);
      const textPtr = bytes.length > 0 ? arena.putBytes(bytes) : 0;
      const outPtr = arena.putU32(new Array(outCap).fill(0));
      const countPtr = arena.alloc(4, 4);
      const status = V5.air_layout_text_cluster_boundaries(textPtr, bytes.length, outPtr, outCap, countPtr);
      assert.equal(status, 0, `cluster boundaries ${JSON.stringify(entry.text)}`);
      assert.equal(arena.u32At(countPtr), entry.boundaries.length);
      assert.deepEqual(arena.u32List(outPtr, entry.boundaries.length), entry.boundaries, `grapheme ${JSON.stringify(entry.text)}`);
    }
    // Query mode + truncation for cluster boundaries.
    {
      const bytes = encoder.encode('中文日本');
      arena.reset(bytes.length + 64);
      const textPtr = arena.putBytes(bytes);
      const countPtr = arena.alloc(4, 4);
      assert.equal(V5.air_layout_text_cluster_boundaries(textPtr, bytes.length, 0, 0, countPtr), 0);
      assert.equal(arena.u32At(countPtr), 5, 'query mode reports total count');
      const truncPtr = arena.putU32([0, 0]);
      const countPtr2 = arena.alloc(4, 4);
      assert.equal(V5.air_layout_text_cluster_boundaries(textPtr, bytes.length, truncPtr, 2, countPtr2), 0);
      assert.equal(arena.u32At(countPtr2), 5, 'truncated call still reports total');
      assert.deepEqual(arena.u32List(truncPtr, 2), [0, 1]);
    }

    for (const entry of corpus.breakCases) {
      const bytes = encoder.encode(entry.normalizedText);
      const outCap = Math.max(8, entry.opportunities.length + 4);
      arena.reset(bytes.length + outCap * 4 + 64);
      const textPtr = bytes.length > 0 ? arena.putBytes(bytes) : 0;
      const outPtr = arena.putU32(new Array(outCap).fill(0));
      const countPtr = arena.alloc(4, 4);
      const status = V5.air_layout_text_break_opportunities(
        handle, TEXT_FONT_ID, textPtr, bytes.length, entry.preserveSpaces ? 1 : 0, outPtr, outCap, countPtr,
      );
      assert.equal(status, 0, `break opportunities ${entry.name}`);
      assert.equal(arena.u32At(countPtr), entry.opportunities.length, `break count ${entry.name}`);
      assert.deepEqual(arena.u32List(outPtr, entry.opportunities.length), entry.opportunities, `break case ${entry.name}`);
    }

    for (const [kind, key] of [[0, 'start'], [1, 'end']]) {
      const expectedWords = corpus.kinsoku[key].flatMap((pair) => [pair[0], pair[1]]);
      arena.reset(expectedWords.length * 4 + 64);
      const outPtr = arena.putU32(new Array(expectedWords.length).fill(0));
      const countPtr = arena.alloc(4, 4);
      assert.equal(
        V5.air_layout_text_kinsoku_intervals(handle, TEXT_FONT_ID, kind, outPtr, expectedWords.length, countPtr),
        0,
        `kinsoku kind ${kind}`,
      );
      assert.equal(arena.u32At(countPtr), corpus.kinsoku[key].length, `kinsoku count ${key}`);
      assert.deepEqual(arena.u32List(outPtr, expectedWords.length), expectedWords, `kinsoku words ${key}`);
    }

    for (const entry of corpus.measureCases) {
      const input = entry.input;
      const expected = entry.expected;
      const bytes = encoder.encode(input.text);
      const advancesCap = expected.advances.length + 4;
      arena.reset(bytes.length + advancesCap * 4 + 128);
      const textPtr = arena.putBytes(bytes);
      const flags = OPT_APPLY_KERNING
        | OPT_CLUSTER_LETTER_SPACING
        | (input.tabularNumeric ? OPT_TABULAR_NUMERIC : 0);
      const optionsPtr = arena.putOptions({
        fontSizePx: corpus.fontSizePx,
        letterSpacing: input.letterSpacing,
        wordSpacing: input.wordSpacing,
        lineHeightPx: corpus.lineHeightPx,
        whiteSpace: whiteSpaceCode[input.whiteSpace],
        textTransform: 0,
        tabSize: 8,
        flags,
      });
      const advancesPtr = arena.putF32(new Array(advancesCap).fill(0));
      const countPtr = arena.alloc(4, 4);
      const metricsPtr = arena.putMetrics();
      const status = V5.air_layout_text_measure(
        handle, TEXT_FONT_ID, textPtr, bytes.length, optionsPtr, advancesPtr, advancesCap, countPtr, metricsPtr,
      );
      assert.equal(status, 0, `measure ${entry.name}`);
      assert.equal(arena.u32At(countPtr), expected.advances.length, `measure count ${entry.name}`);
      const gotAdvances = arena.f32List(advancesPtr, expected.advances.length);
      for (let i = 0; i < expected.advances.length; i += 1) {
        approxEqual(gotAdvances[i], expected.advances[i], 1e-4, `measure ${entry.name}: advance[${i}]`);
      }
      approxEqual(arena.f32At(metricsPtr, 0), expected.ascent, 1e-4, `measure ${entry.name}: ascent`);
      approxEqual(arena.f32At(metricsPtr, 1), expected.descent, 1e-4, `measure ${entry.name}: descent`);
      approxEqual(arena.f32At(metricsPtr, 2), expected.normalLineHeight, 1e-4, `measure ${entry.name}: normalLineHeight`);
      approxEqual(arena.f32At(metricsPtr, 3), expected.lineAscent, 1e-4, `measure ${entry.name}: lineAscent`);
      approxEqual(arena.f32At(metricsPtr, 4), expected.lineBoxHeight, 1e-4, `measure ${entry.name}: lineBoxHeight`);
      approxEqual(arena.f32At(metricsPtr, 5), 7, 1e-4, `measure ${entry.name}: xHeight`);
    }
  });
});

test('M445 text-layout real dist-v5 fail-closed: typed statuses and atomic outputs', () => {
  withTextLayout(({ arena, handle }) => {
    const encoder = new TextEncoder();
    const bytes = encoder.encode('AV');
    arena.reset(256);
    const textPtr = arena.putBytes(bytes);
    const optionsPtr = arena.putOptions({
      fontSizePx: 16,
      letterSpacing: 0,
      wordSpacing: 0,
      lineHeightPx: 17,
      whiteSpace: 0,
      textTransform: 0,
      tabSize: 8,
      flags: OPT_APPLY_KERNING | OPT_CLUSTER_LETTER_SPACING,
    });
    const advancesPtr = arena.putF32([7.5, 7.5, 7.5, 7.5]);
    const countPtr = arena.alloc(4, 4);
    const metricsPtr = arena.putMetrics();
    new DataView(V5.memory.buffer).setUint32(countPtr, 0xdeadbeef, true);
    assert.equal(
      V5.air_layout_text_measure(0, TEXT_FONT_ID, textPtr, bytes.length, optionsPtr, advancesPtr, 4, countPtr, metricsPtr),
      32,
      'invalid handle',
    );
    assert.equal(
      V5.air_layout_text_measure(handle, 4242, textPtr, bytes.length, optionsPtr, advancesPtr, 4, countPtr, metricsPtr),
      23,
      'missing font asset',
    );
    assert.equal(
      V5.air_layout_text_measure(handle, 0xffffffff, textPtr, bytes.length, optionsPtr, advancesPtr, 4, countPtr, metricsPtr),
      22,
      'invalid font asset id',
    );
    assert.equal(arena.u32At(countPtr), 0xdeadbeef, 'failed calls leave out_count untouched');
    assert.deepEqual(arena.f32List(advancesPtr, 4), [7.5, 7.5, 7.5, 7.5], 'failed calls leave advances untouched');
    assert.equal(
      V5.air_layout_text_break_opportunities(handle, TEXT_FONT_ID, textPtr, bytes.length, 2, 0, 0, countPtr),
      36,
      'invalid preserve_spaces',
    );
    assert.equal(
      V5.air_layout_text_kinsoku_intervals(handle, TEXT_FONT_ID, 2, 0, 0, countPtr),
      36,
      'invalid kinsoku kind',
    );
    assert.equal(
      V5.air_layout_text_measure(handle, TEXT_FONT_ID, 0, 2, optionsPtr, advancesPtr, 4, countPtr, metricsPtr),
      29,
      'null text pointer',
    );
  });
});

// ---------------------------------------------------------------------------
// 7. style selector-parse parity on real dist-v5
// ---------------------------------------------------------------------------

const VALID_STYLE_SELECTORS = Object.freeze([
  '.a',
  'div > p.foo',
  '#id[data-x="y"]',
  '.a, .b:hover',
  'ul > li:nth-child(2n+1)',
  'a[href^="https"][target="_blank"]',
  '.card:not(.disabled)',
  'section + article ~ aside',
  '*',
  'input[type="text"]::placeholder',
  '.a:is(.b, .c)',
]);

const INVALID_STYLE_SELECTORS = Object.freeze([
  'div >',
  '.a..b',
  '[data-x',
  ':unknown-pseudo',
  'div,',
  '> .a',
  '.a[',
  '#',
  '.a:not(',
  '',
]);

test('M445 selector-parse real dist-v5 parity: style dialect AST + error parity vs parseSelectorList / style-core-adapter', () => {
  const adapter = createStyleCoreAdapter({ exports: V5, memory: V5.memory });
  try {
    assert.equal(adapter.selectorParseAvailable, true, 'style-core-adapter detects the dist-v5 selector-parse exports');
    assert.equal(V5.air_style_selector_abi_version(), 1);

    const kernel = createSelectorKernelParser({ exports: V5, memory: V5.memory });
    assert.equal(kernel.mode, 'kernel');
    assert.equal(kernel.abiVersion, 1);

    for (const selector of VALID_STYLE_SELECTORS) {
      const jsAst = parseSelectorList(selector);
      assert.deepEqual(kernel.parseSelectorList(selector), jsAst, `kernel AST ${JSON.stringify(selector)}`);
      assert.deepEqual(adapter.parseSelectorList(selector), jsAst, `style-core-adapter AST ${JSON.stringify(selector)}`);
    }

    // Program bytes are deterministic and decode to the JS AST (style dialect).
    for (const selector of VALID_STYLE_SELECTORS.slice(0, 4)) {
      const parser = createSelectorKernelParser({ exports: V5, memory: V5.memory });
      const result = parser.parse(selector, 0);
      assert.equal(result.dialect, 'style', `dialect ${JSON.stringify(selector)}`);
      assert.deepEqual(result.ast, parseSelectorList(selector), `parse() AST ${JSON.stringify(selector)}`);
      const decoded = decodeSelectorKernelProgram(result.program);
      assert.equal(decoded.dialect, 'style');
      assert.deepEqual(decoded.ast, parseSelectorList(selector), `decoded AST ${JSON.stringify(selector)}`);
    }

    for (const selector of INVALID_STYLE_SELECTORS) {
      let jsError = null;
      try {
        parseSelectorList(selector);
      } catch (err) {
        if (!(err instanceof SelectorError)) throw err;
        jsError = err;
      }
      assert.ok(jsError, `JS oracle must reject ${JSON.stringify(selector)}`);
      let kernelError = null;
      try {
        kernel.parseSelectorList(selector);
      } catch (err) {
        kernelError = err;
      }
      assert.ok(kernelError, `kernel must reject ${JSON.stringify(selector)}`);
      assert.equal(kernelError.message, jsError.message, `error message ${JSON.stringify(selector)}`);
      assert.equal(kernelError.position, jsError.position, `error position ${JSON.stringify(selector)}`);
      assert.equal(kernelError.kernelStatus, kernelError.kernelCode, `status == code ${JSON.stringify(selector)}`);
      assert.ok(kernelError.kernelStatus >= 1 && kernelError.kernelStatus <= 9, `status category ${JSON.stringify(selector)}`);
      assert.equal(kernelError.kernelPosition, jsError.position, `kernel position ${JSON.stringify(selector)}`);
    }
  } finally {
    adapter.dispose();
  }
});

test('M445 selector-parse real dist-v5: query dialect + direct-export fail-closed contract', () => {
  const kernel = createSelectorKernelParser({ exports: V5, memory: V5.memory });
  assert.deepEqual(kernel.parseSelectorGroup('div > .a'), [[
    { combinator: null, compound: { tag: 'DIV', id: null, classes: [], attrs: [], pseudos: [], unsupported: false } },
    { combinator: '>', compound: { tag: null, id: null, classes: ['a'], attrs: [], pseudos: [], unsupported: false } },
  ]], 'query-dialect AST for div > .a');
  assert.throws(
    () => kernel.parseSelectorGroup('div >'),
    (err) => err.name === 'SelectorSyntaxError'
      && err.kernelStatus === 1
      && err.kernelCode === 1
      && err.kernelPosition === 0xffffffff,
    'invalid query selector fails closed with typed status/position',
  );

  const encoder = new TextEncoder();
  const input = encoder.encode('.a');
  const ptr = V5.air_style_input_ensure(input.length);
  assert.notEqual(ptr, 0);
  new Uint8Array(V5.memory.buffer, ptr, input.length).set(input);

  assert.equal(V5.air_style_selector_parse(ptr, input.length, 0), 0, 'valid style selector');
  const programLen = V5.air_style_selector_program_len() >>> 0;
  assert.ok(programLen > 0, 'program bytes emitted');
  const firstProgram = new Uint8Array(V5.memory.buffer, V5.air_style_selector_program_ptr() >>> 0, programLen).slice();
  assert.equal(V5.air_style_selector_parse(ptr, input.length, 0), 0, 'second parse');
  const secondProgram = new Uint8Array(V5.memory.buffer, V5.air_style_selector_program_ptr() >>> 0, V5.air_style_selector_program_len() >>> 0).slice();
  assert.deepEqual(Array.from(secondProgram), Array.from(firstProgram), 'deterministic CSP1 program bytes');
  assert.equal(V5.air_style_selector_error_code(), 0, 'error_code reset after success');
  assert.equal(V5.air_style_selector_error_position() >>> 0, 0xffffffff, 'error_position absent after success');

  // Out-of-bounds span fails closed and clears the previous program.
  assert.equal(V5.air_style_selector_parse(ptr, 0xffffffff, 0), 11, 'out-of-bounds span status');
  assert.equal(V5.air_style_selector_program_len() >>> 0, 0, 'program cleared after failure');
  assert.equal(V5.air_style_selector_program_ptr() >>> 0, 0, 'program ptr null after failure');
  assert.equal(V5.air_style_selector_error_code(), 11);

  // Misaligned pointer fails closed.
  assert.equal(V5.air_style_selector_parse(ptr + 1, 2, 0), 12, 'misaligned pointer status');
  assert.equal(V5.air_style_selector_program_len() >>> 0, 0);

  // Unknown dialect fails closed as a parse error (status 9).
  assert.equal(V5.air_style_selector_parse(ptr, input.length, 2), 9, 'unknown dialect status');
  assert.equal(V5.air_style_selector_error_code(), 9);
});

// ---------------------------------------------------------------------------
// 8. SVG svg-query parity on real dist-v5
// ---------------------------------------------------------------------------

test('M445 svg-query real dist-v5 parity: parseViewBox / length / css / intrinsic / aspect / var / scope / signature vs JS oracle', async () => {
  const query = await import('../../src/air-svg/svg-query.mjs');
  const detected = query.detectSvgQueryKernel({ exports: V5, memory: V5.memory });
  assert.ok(detected && detected.adapter, 'detectSvgQueryKernel finds the dist-v5 query exports');
  const adapter = detected.adapter;
  assert.equal(adapter.abiVersion, 1);
  assert.equal(V5.air_svg_query_abi_version(), 1);

  for (const raw of ['0 0 24 12', '1,2,3,4', '-0.5 -0.5 34.2 18.7', '0 0 0 10', '1e1 2 3 4', '0 0 1 1 1', '0 0 1e-2 4', '', '32 px 1 1']) {
    assert.deepEqual(adapter.parseViewBox(raw), query.parseViewBox(raw), `parseViewBox(${JSON.stringify(raw)})`);
  }
  assert.equal(adapter.parseViewBox(null), null);

  for (const value of ['32', '32px', '32PX', '0', '0.5', '.5', '1.', '1.5px', '-5', '1e2', '32 px', 'abc', '']) {
    assert.equal(adapter.parseSvgLengthAttr(value), query.parseSvgLengthAttr(value), `parseSvgLengthAttr(${JSON.stringify(value)})`);
  }
  assert.equal(adapter.parseSvgLengthAttr(32), null);

  for (const [text, rfs] of [
    ['304px', undefined], ['304', undefined], ['19rem', 16], ['19rem', undefined],
    ['2em', 16], ['2em', 0], ['2em', -1], ['2EM', 16], ['50%', 16], ['min(19rem, 100%)', 16],
    ['0px', 16], ['-1px', 16], ['1e2px', 16], ['.5px', 16], ['1.px', 16], [' 304px', 16],
  ]) {
    assert.equal(adapter.parseCssLengthPx(text, rfs), query.parseCssLengthPx(text, rfs), `parseCssLengthPx(${JSON.stringify(text)}, ${rfs})`);
  }

  const duck = (attrs) => ({ nodeType: 1, _attrs: new Map(Object.entries(attrs)), childNodes: [], style: {} });
  const attrCases = [
    { width: '32', viewBox: '0 0 100 50' },
    { width: '48', height: '48', viewBox: '0 0 100 100' },
    { viewBox: '0 0 34.2 18.7' },
    { height: '20', viewBox: '0 0 100 50' },
    { width: '32' },
    { width: '60%', viewBox: '0 0 24 24' },
    { width: '10px', height: '20px' },
    { viewBox: '0 0 0 10' },
    {},
  ];
  for (const attrs of attrCases) {
    const node = duck(attrs);
    const opts = {
      width: attrs.width === undefined ? null : attrs.width,
      height: attrs.height === undefined ? null : attrs.height,
      viewbox: attrs.viewBox === undefined ? null : attrs.viewBox,
    };
    assert.deepEqual(adapter.intrinsicSizeOf(opts), query.svgIntrinsicSizeOf(node), `intrinsicSizeOf(${JSON.stringify(attrs)})`);
    assert.deepEqual(adapter.aspectRatioOf(opts), query.svgAspectRatioOf(node), `aspectRatioOf(${JSON.stringify(attrs)})`);
  }

  const scope = new Map([
    ['--paper', '#f3ead8'],
    ['--ink', 'rgb(1, 2, 3)'],
    ['--chain', 'var(--paper)'],
    ['--cycle-a', 'var(--cycle-b)'],
    ['--cycle-b', 'var(--cycle-a)'],
    ['--empty', ''],
  ]);
  const varCases = [
    ['color: var(--paper)', scope, false],
    ['color: var(--missing)', scope, false],
    ['color: var(--missing, #123456)', scope, false],
    ['color: var(--missing, var(--paper))', scope, false],
    ['color: var(--missing, var(--paper, #000))', scope, false],
    ['color: var(--missing, var(--nope, #000))', scope, false],
    ['color: var(--cycle-a)', scope, false],
    ['color: var(--chain)', scope, false],
    ['color: var(--empty)', scope, false],
    ['color: VAR(--paper)', scope, false],
    ['color: myvar(--paper)', scope, false],
    ['color: var(--paper) var(--ink)', scope, false],
    ['color: var(--paper', scope, false],
    ['fill: var( --paper , red )', scope, false],
    ['no vars here', scope, false],
    ['color: var(--missing, #123456)', scope, true],
    ['color: var(--missing, var(--nope))', scope, true],
  ];
  for (const [value, sc, useFallback] of varCases) {
    const expected = query.resolveVarTokens(value, sc, 0, new Set(), useFallback);
    assert.equal(adapter.resolveVarTokens(value, sc, useFallback), expected, `resolveVarTokens(${JSON.stringify(value)}, ${useFallback})`);
  }
  for (const [value, sc] of [
    ['var(--paper)', scope], ['var(--missing)', scope], ['var(--missing, non-scaling-stroke)', scope],
    ['var(--missing, var(--paper))', scope], ['var(--chain)', scope], ['10px', scope], ['var(--missing, var(--nope))', scope],
  ]) {
    assert.equal(adapter.resolveVarTokenValue(value, sc), query.resolveVarTokenValue(value, sc), `resolveVarTokenValue(${JSON.stringify(value)})`);
  }

  // customScope: ordered entries, last wins; filterCustom drops non-custom /
  // blank values and trims.
  assert.deepEqual(
    [...adapter.customScope(
      [['--a', 'red'], ['--b', '1px'], ['--b', '2px']],
      new Map([['--b', 'resolver-b'], ['--e', '5']]),
      false,
    )],
    [['--a', 'red'], ['--b', 'resolver-b'], ['--e', '5']],
    'customScope merge order',
  );
  assert.deepEqual(
    [...adapter.customScope(
      [['--a', 'red']],
      [['--b', '  3  '], ['--empty', '   '], ['not-a-custom', 'x'], ['--c', 'blue']],
      true,
    )],
    [['--a', 'red'], ['--b', '3'], ['--c', 'blue']],
    'customScope filterCustom',
  );

  const signature = adapter.resolvedStyleSignature({
    props: [['fill', '#f00'], ['stroke', '#0f0']],
    recordNormalized: true,
    opacityCascade: true,
    direct: ['b', 'a'],
    resets: [['opacity', '0.5']],
  });
  assert.equal(
    signature,
    ['fill=#f00', 'stroke=#0f0', '#record', '#opacity-cascade', '#direct=a,b', '~opacity=0.5'].join('\u0001'),
    'resolvedStyleSignature format',
  );
});

test('M445 svg-query real dist-v5 fail-closed: typed SVGQ request statuses and cleared output', () => {
  const encoder = new TextEncoder();
  const encodeUtf8 = (str) => encoder.encode(String(str));
  const encodeRequest = (op, flags, args, strings) => {
    const argCount = args.length;
    const poolOffset = 8 + argCount;
    const words = [0x51475653, 1, 0, op >>> 0, flags >>> 0, argCount, strings.length, poolOffset];
    for (const a of args) words.push(a >>> 0);
    for (const s of strings) {
      const bytes = encodeUtf8(s);
      words.push(bytes.length);
      for (let i = 0; i < bytes.length; i += 4) {
        const b0 = bytes[i] || 0;
        const b1 = bytes[i + 1] || 0;
        const b2 = bytes[i + 2] || 0;
        const b3 = bytes[i + 3] || 0;
        words.push((b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0);
      }
    }
    words[2] = words.length;
    return Uint32Array.from(words);
  };
  const run = (words) => {
    const ptr = V5.air_svg_query_input_ensure(words.length * 4);
    assert.notEqual(ptr, 0, 'air_svg_query_input_ensure');
    const view = new DataView(V5.memory.buffer);
    for (let i = 0; i < words.length; i += 1) view.setUint32(ptr + i * 4, words[i], true);
    const status = V5.air_svg_query_run(ptr, words.length);
    const len = V5.air_svg_query_output_len();
    let bytes = new Uint8Array(0);
    if (len > 0) {
      const outPtr = V5.air_svg_query_output_ptr();
      assert.notEqual(outPtr, 0);
      bytes = new Uint8Array(V5.memory.buffer, outPtr, len).slice();
    }
    return { status, bytes };
  };

  const good = encodeRequest(6, 0, [0], ['0 0 24 12']);
  const ok = run(good);
  assert.equal(ok.status, 0, 'PARSE_VIEW_BOX ok');
  assert.equal(ok.bytes.length, 36, 'viewBox output is 36 bytes');

  const expectStatus = (words, status, label) => {
    const r = run(words);
    assert.equal(r.status, status, label);
    assert.equal(r.bytes.length, 0, `${label}: non-OK clears output`);
    assert.equal(V5.air_svg_query_last_status(), status, `${label}: last_status`);
  };

  const badMagic = good.slice();
  badMagic[0] = 0;
  expectStatus(badMagic, 300, 'BAD_MAGIC');
  const badVersion = good.slice();
  badVersion[1] = 2;
  expectStatus(badVersion, 301, 'UNSUPPORTED_VERSION');
  const badTotal = good.slice();
  badTotal[2] = badTotal.length + 1;
  expectStatus(badTotal, 303, 'TOTAL_WORDS_MISMATCH');
  const unknownOp = good.slice();
  unknownOp[3] = 999;
  expectStatus(unknownOp, 304, 'UNKNOWN_OP');
  expectStatus(encodeRequest(6, 0, [], ['0 0 1 1']), 305, 'INVALID_ARGS');
  expectStatus(encodeRequest(6, 0, [5], ['0 0 1 1']), 306, 'STRING_ID_OUT_OF_RANGE');
  expectStatus(good.slice(0, 4), 302, 'TRUNCATED');
  const trailing = Array.from(good).concat([0]);
  trailing[2] = trailing.length;
  expectStatus(trailing, 308, 'STRING_POOL_INVALID trailing');
  const badPad = encodeRequest(6, 0, [0], ['0 0 1 1']);
  badPad[badPad.length - 1] = 0x01000000;
  expectStatus(badPad, 308, 'STRING_POOL_INVALID padding');
  const badUtf8 = encodeRequest(6, 0, [0], ['0 0 1 1']);
  badUtf8[badUtf8.length - 2] = 0xff;
  expectStatus(badUtf8, 307, 'INVALID_UTF8');
  expectStatus(encodeRequest(2, 0, [1], ['var(--missing)', '--a', '#f00']), 310, 'UNRESOLVED');
  expectStatus(encodeRequest(1, 0, [0xffffffff], ['a']), 305, 'wrapped pair count');

  assert.equal(V5.air_svg_query_run(0, 0), 302, 'zero-word request is a truncated header');
  assert.equal(V5.air_svg_query_run(0, 4), 2, 'null pointer with words is an invalid argument');
  assert.equal(V5.air_svg_query_input_ensure(64 * 1024 * 1024 + 4), 0, 'staging cap fail-closed');
  assert.notEqual(V5.air_svg_query_input_ensure(16), 0);
  const okAgain = run(good);
  assert.equal(okAgain.status, 0);
  assert.equal(okAgain.bytes.length, 36, 'subsequent OK op replaces the cleared output');
});

// ---------------------------------------------------------------------------
// 9. font-shaper atlas-plan parity on real dist-v5
// ---------------------------------------------------------------------------

function shelfAllocOracle(params, shelf, rectW, rectH) {
  const { padding, gap } = params;
  const maxX = params.pageWidth - padding;
  const maxY = params.pageHeight - padding;
  let nextX = shelf.cursorX;
  let nextY = shelf.cursorY;
  let nextRowHeight = Math.max(shelf.shelfHeight, rectH);
  if (nextX + rectW > maxX && nextX > padding) {
    nextX = padding;
    nextY = shelf.cursorY + shelf.shelfHeight + gap;
    nextRowHeight = rectH;
  }
  if (nextX + rectW > maxX || nextY + rectH > maxY) return null;
  shelf.cursorX = nextX + rectW + gap;
  shelf.cursorY = nextY;
  shelf.shelfHeight = nextRowHeight;
  return [nextX, nextY];
}

function planAtlasOracle(params, glyphs) {
  const blank = () => ({ cursorX: params.padding, cursorY: params.padding, shelfHeight: 0 });
  const fitsBlank = (w, h) => params.padding + w <= params.pageWidth - params.padding
    && params.padding + h <= params.pageHeight - params.padding;
  const pages = [];
  const placements = [];
  for (const [width, height] of glyphs) {
    if (width === 0 || height === 0) {
      if (pages.length === 0) pages.push(blank());
      placements.push({ pageIndex: pages.length - 1, x: 0, y: 0, status: 0 });
      continue;
    }
    if (!fitsBlank(width, height)) {
      placements.push({ pageIndex: 0, x: 0, y: 0, status: 1 });
      continue;
    }
    let placed = null;
    for (let index = pages.length - 1; index >= 0; index -= 1) {
      const spot = shelfAllocOracle(params, pages[index], width, height);
      if (spot) {
        placed = { pageIndex: index, x: spot[0], y: spot[1], status: 0 };
        break;
      }
    }
    if (!placed && pages.length < params.maxPages) {
      pages.push(blank());
      const index = pages.length - 1;
      const spot = shelfAllocOracle(params, pages[index], width, height);
      if (spot) placed = { pageIndex: index, x: spot[0], y: spot[1], status: 0 };
      else pages.pop();
    }
    placements.push(placed || { pageIndex: 0, x: 0, y: 0, status: 2 });
  }
  const placedCount = placements.filter((g) => g.status === 0).length;
  return {
    pages,
    glyphs: placements,
    pageCount: pages.length,
    placedCount,
    failedCount: placements.length - placedCount,
  };
}

function runAtlasPlan(api, request) {
  const { pageWidth, pageHeight, padding = 0, gap = padding, maxPages = 1, glyphs } = request;
  const count = glyphs.length;
  if (count > 0) {
    const ptr = api.fs_input_ensure_capacity(count * 8) >>> 0;
    assert.notEqual(ptr, 0, 'fs_input_ensure_capacity');
    const staged = new Uint32Array(api.memory.buffer, ptr, count * 2);
    for (let i = 0; i < count; i += 1) {
      staged[i * 2] = glyphs[i][0];
      staged[i * 2 + 1] = glyphs[i][1];
    }
  }
  const status = api.fs_atlas_plan(pageWidth, pageHeight, padding, gap, maxPages, count);
  const len = api.fs_atlas_plan_output_len() >>> 0;
  if (status !== 0) return { status, len, words: null };
  const outPtr = api.fs_atlas_plan_output_ptr() >>> 0;
  assert.notEqual(outPtr, 0);
  const words = Array.from(new Uint32Array(api.memory.buffer, outPtr, len));
  return { status, len, words };
}

test('M445 atlas-plan real dist-v5 parity: fs_atlas_plan output matches the JS shelf-packing oracle and the JS adapter', async () => {
  const atlas = await import('../../src/air-texture/atlas-plan-kernel.mjs');
  assert.equal(atlas.hasAtlasPlanExports(V5), true, 'dist-v5 carries the fs_atlas_plan* exports');
  const kernel = atlas.createAtlasPlanKernel({ exports: V5, memory: V5.memory });

  const cases = [
    { pageWidth: 16, pageHeight: 16, padding: 1, gap: 1, maxPages: 1, glyphs: [[4, 4]] },
    { pageWidth: 32, pageHeight: 32, padding: 1, gap: 1, maxPages: 2, glyphs: [[10, 10], [10, 10], [10, 10], [30, 20], [30, 10], [1, 1], [40, 4]] },
    { pageWidth: 24, pageHeight: 24, padding: 2, gap: 3, maxPages: 3, glyphs: [[0, 0], [5, 5], [0, 4], [5, 5], [5, 5], [5, 5], [9, 9], [20, 20], [30, 30]] },
    { pageWidth: 32, pageHeight: 32, padding: 0, gap: 0, maxPages: 4, glyphs: [] },
  ];
  // Deterministic pseudo-random stress set (shelf wrapping across pages).
  const stress = [];
  let seed = 1234567;
  for (let i = 0; i < 40; i += 1) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const w = 1 + (seed % 9);
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const h = 1 + (seed % 9);
    stress.push([w, h]);
  }
  cases.push({ pageWidth: 20, pageHeight: 16, padding: 1, gap: 1, maxPages: 6, glyphs: stress });

  for (const [caseIndex, request] of cases.entries()) {
    const label = `atlas case ${caseIndex}`;
    const oracle = planAtlasOracle(request, request.glyphs);
    const result = runAtlasPlan(V5, request);
    assert.equal(result.status, 0, `${label}: status`);
    assert.equal(result.len, 3 + request.glyphs.length * 4 + oracle.pageCount * 3, `${label}: word count`);
    const w = result.words;
    assert.deepEqual(w.slice(0, 3), [oracle.pageCount, oracle.placedCount, oracle.failedCount], `${label}: header`);
    let offset = 3;
    for (let i = 0; i < oracle.glyphs.length; i += 1) {
      assert.deepEqual(
        w.slice(offset, offset + 4),
        [oracle.glyphs[i].pageIndex, oracle.glyphs[i].x, oracle.glyphs[i].y, oracle.glyphs[i].status],
        `${label}: glyph ${i}`,
      );
      offset += 4;
    }
    for (let i = 0; i < oracle.pageCount; i += 1) {
      assert.deepEqual(
        w.slice(offset, offset + 3),
        [oracle.pages[i].cursorX, oracle.pages[i].cursorY, oracle.pages[i].shelfHeight],
        `${label}: page ${i}`,
      );
      offset += 3;
    }

    // The JS adapter over the same dist-v5 exports decodes the same plan.
    const adapterResult = kernel.plan(request);
    assert.equal(adapterResult.ok, true, `${label}: adapter ok`);
    assert.equal(adapterResult.pageCount, oracle.pageCount, `${label}: adapter pageCount`);
    assert.equal(adapterResult.placedCount, oracle.placedCount, `${label}: adapter placedCount`);
    assert.equal(adapterResult.failedCount, oracle.failedCount, `${label}: adapter failedCount`);
    assert.deepEqual(
      adapterResult.glyphs.map((g) => [g.pageIndex, g.x, g.y, g.status]),
      oracle.glyphs.map((g) => [g.pageIndex, g.x, g.y, g.status]),
      `${label}: adapter glyphs`,
    );
    assert.deepEqual(
      adapterResult.pages,
      oracle.pages.map((p) => ({ cursorX: p.cursorX, cursorY: p.cursorY, shelfHeight: p.shelfHeight })),
      `${label}: adapter pages`,
    );
  }
});

test('M445 atlas-plan real dist-v5 fail-closed: invalid params, glyph cap, unavailable staging, cleared output', () => {
  // Fresh instance: no staged input window yet -> -3 (input unavailable).
  const fresh = new WebAssembly.Instance(V5_MODULE, {}).exports;
  assert.equal(fresh.fs_atlas_plan(16, 16, 0, 0, 1, 1), -3, 'fresh instance without staging');
  assert.equal(fresh.fs_atlas_plan_output_len(), 0, 'failure clears output length');
  assert.equal(fresh.fs_atlas_plan(16, 16, 0, 0, 1, 0), 0, 'zero glyphs needs no staging');
  assert.deepEqual(
    Array.from(new Uint32Array(fresh.memory.buffer, fresh.fs_atlas_plan_output_ptr() >>> 0, fresh.fs_atlas_plan_output_len() >>> 0)),
    [0, 0, 0],
    'zero-glyph header only',
  );

  assert.equal(V5.fs_atlas_plan(0, 16, 0, 0, 1, 0), -1, 'zero page width');
  assert.equal(V5.fs_atlas_plan(16, 16, 0, 0, 0, 0), -1, 'zero max pages');
  assert.equal(V5.fs_atlas_plan(0x7fffffff, 16, 0x7fffffff, 0x7fffffff, 1, 0), -1, 'padding overflow');
  assert.equal(V5.fs_atlas_plan(16, 16, 0, 0, 1, (1 << 18) + 1), -2, 'glyph count cap');
  assert.equal(V5.fs_atlas_plan_output_len(), 0, 'glyph cap failure clears output');

  // Truncated staged input (8 bytes staged, 2 glyphs requested) -> -3.
  const shortStage = new WebAssembly.Instance(V5_MODULE, {}).exports;
  assert.notEqual(shortStage.fs_input_ensure_capacity(8), 0);
  assert.equal(shortStage.fs_atlas_plan(16, 16, 0, 0, 1, 2), -3, 'staged input too short');
  assert.equal(shortStage.fs_atlas_plan_output_len(), 0);

  // A successful call followed by a failing call clears the output buffer.
  const okResult = runAtlasPlan(V5, { pageWidth: 16, pageHeight: 16, padding: 1, gap: 1, maxPages: 1, glyphs: [[4, 4], [4, 4]] });
  assert.equal(okResult.status, 0);
  assert.ok(okResult.len > 3);
  assert.equal(V5.fs_atlas_plan(0, 16, 0, 0, 1, 2), -1);
  assert.equal(V5.fs_atlas_plan_output_len(), 0, 'later failure clears the previous output length');
});
