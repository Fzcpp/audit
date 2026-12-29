/**
 * M107 cross-kernel ABI matrix (pure Node, read-only).
 *
 * Loads the four committed `dist/*.wasm` artifacts (layout, style,
 * render-plan, font-shaper), reads their export/import surfaces through
 * `WebAssembly.Module` (no instantiation, no execution, no mutation of any
 * artifact) and pins the exact namespace-prefixed export lists.
 *
 * Count reconciliation (mission wording vs. artifacts on disk):
 * the four shipped dists currently export, per module,
 *   layout 34 `air_layout_*` + 3 host, style 15 `air_style_*` + 3 host,
 *   render 43 `air_render_*` + 3 host, font 15 `fs_*` + 3 host
 * (host = `memory` + `__data_end` + `__heap_base`), i.e. 107 distinct
 * functions in union (no cross-kernel duplicates) and 0 imports each.
 * The unified-core contract adds the two `air_core_*` entry points from the
 * future `crates/audit-core` (M94): 107 + 2 = 109 functions, plus the single
 * shared host triple = 112 exports. The sibling gate
 * `tools/air-core-gate/core-gate.mjs` (M111) pins the same 112-name surface
 * and its composition comment (core 2 / layout 34 / style 15 / render 43 /
 * font 15 / host 3); this test anchors that contract to the shipped dists
 * (union + the two `air_core_*` functions) so drift in any dist, a renamed
 * namespace, a duplicated function name, or a stray `air_core_*` export
 * appearing in a per-kernel dist before the unified core lands all fail
 * closed and demand an expectation-table update in the same change.
 *
 * Evidence level: L1-static-bytes (module structure only; no browser/wx
 * loading behaviour is proved here).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// Expectation table (exact, sorted function-export names per shipped dist)
// ---------------------------------------------------------------------------

const HOST_EXPORTS = [
  { name: '__data_end', kind: 'global' },
  { name: '__heap_base', kind: 'global' },
  { name: 'memory', kind: 'memory' },
];
const HOST_NAMES = HOST_EXPORTS.map((e) => e.name).sort();

const KERNELS = [
  {
    id: 'layout',
    wasmRelPath: '../../crates/audit-layout-kernel/dist/audit_layout_kernel.wasm',
    wasmFileName: 'audit_layout_kernel.wasm',
    prefix: 'air_layout_',
    expectedFunctions: [
      'air_layout_abi_version',
      'air_layout_apply_delta',
      'air_layout_clip_count',
      'air_layout_clip_ptr',
      'air_layout_input_capacity',
      'air_layout_input_ensure_capacity',
      'air_layout_input_ptr',
      'air_layout_lines_count',
      'air_layout_lines_ptr',
      'air_layout_lines_stride',
      'air_layout_output_count',
      'air_layout_output_ptr',
      'air_layout_output_stride',
      'air_layout_pseudo_count',
      'air_layout_pseudo_ptr',
      'air_layout_register_font_asset',
      'air_layout_relayout',
      'air_layout_relayout_viewport',
      'air_layout_session_free',
      'air_layout_session_new',
      'air_layout_set_clip_shapes',
      'air_layout_set_pseudo_specs',
      'air_layout_set_side_tables',
      'air_layout_set_tree',
      'air_layout_set_tree_flat_styles',
      'air_layout_stage_text_run',
      'air_layout_sticky_count',
      'air_layout_sticky_ptr',
      'air_layout_touched_count',
      'air_layout_touched_ptr',
      'air_layout_touched_range_count',
      'air_layout_touched_range_stride',
      'air_layout_touched_ranges_ptr',
      'air_layout_touched_stride',
    ],
  },
  {
    id: 'style',
    wasmRelPath: '../../crates/audit-style-kernel/dist/audit_style_kernel.wasm',
    wasmFileName: 'audit_style_kernel.wasm',
    prefix: 'air_style_',
    expectedFunctions: [
      'air_style_abi_version',
      'air_style_errors_ptr',
      'air_style_input_ensure',
      'air_style_input_ptr',
      'air_style_node_count',
      'air_style_recomputed_count',
      'air_style_register_rules',
      'air_style_resolve',
      'air_style_session_free',
      'air_style_session_new',
      'air_style_set_tree',
      'air_style_side_bytes_len',
      'air_style_side_bytes_ptr',
      'air_style_side_row_count',
      'air_style_styles_ptr',
    ],
  },
  {
    id: 'render',
    wasmRelPath: '../../crates/audit-render-plan-kernel/dist/audit_render_plan_kernel.wasm',
    wasmFileName: 'audit_render_plan_kernel.wasm',
    prefix: 'air_render_',
    expectedFunctions: [
      'air_render_abi_version',
      'air_render_batch_count',
      'air_render_batch_stride_u32',
      'air_render_batches_ptr',
      'air_render_build',
      'air_render_glyph_stride_u32',
      'air_render_grad_table_len',
      'air_render_grad_table_present',
      'air_render_grad_table_ptr',
      'air_render_grad_table_stop_count',
      'air_render_grad_table_used_texels',
      'air_render_grad_table_version',
      'air_render_grad_table_width',
      'air_render_gradient_stop_stride_u32',
      'air_render_gradient_stride_u32',
      'air_render_input_capacity_u32',
      'air_render_input_ensure_capacity',
      'air_render_instance_count',
      'air_render_instance_stride_floats',
      'air_render_instances_ptr',
      'air_render_item_count',
      'air_render_item_matrices_ptr',
      'air_render_item_matrix_stride_floats',
      'air_render_item_stride_floats',
      'air_render_items_ptr',
      'air_render_last_status',
      'air_render_node_stride_u32',
      'air_render_plan_version',
      'air_render_protocol_error_len',
      'air_render_protocol_error_ptr',
      'air_render_run_stride_u32',
      'air_render_session_free',
      'air_render_session_new',
      'air_render_set_gradients',
      'air_render_set_styles',
      'air_render_set_text',
      'air_render_set_transforms',
      'air_render_set_tree',
      'air_render_set_viewport',
      'air_render_style_stride_u32',
      'air_render_transform_stride_u32',
      'air_render_unsupported_feature',
      'air_render_unsupported_node',
    ],
  },
  {
    id: 'font',
    wasmRelPath: '../../crates/audit-font-shaper/dist/audit_font_shaper.wasm',
    wasmFileName: 'audit_font_shaper.wasm',
    // Historical shipped namespace; a rename to `air_font_*` in the unified
    // core must update this table (and the M111 gate pin) explicitly.
    prefix: 'fs_',
    expectedFunctions: [
      'fs_advance_of',
      'fs_ascender_px',
      'fs_check_shaping',
      'fs_descender_px',
      'fs_fill_advances',
      'fs_font_hash',
      'fs_glyph_bbox',
      'fs_input_capacity',
      'fs_input_ensure_capacity',
      'fs_input_ptr',
      'fs_kern_of',
      'fs_line_height_px',
      'fs_output_ptr',
      'fs_parse_face',
      'fs_units_per_em',
    ],
  },
];

const ALL_PREFIXES = [...KERNELS.map((k) => k.prefix), 'air_core_'];

// The unified-core delta (M94 `crates/audit-core`): not present in any of
// the four per-kernel dists today.
const CORE_DELTA_FUNCTIONS = ['air_core_abi_version', 'air_core_capabilities'];
const CORE_PREFIX = 'air_core_';

const EXPECTED_SHIPPED_FUNCTION_COUNT = 107; // 34 + 15 + 43 + 15
const EXPECTED_UNIFIED_FUNCTION_COUNT = 109; // 107 + 2 air_core_*
const EXPECTED_UNIFIED_EXPORT_COUNT = 112; // 109 + memory/__data_end/__heap_base

// ---------------------------------------------------------------------------
// Loading + pure validation helpers (shared by real checks and teeth tests)
// ---------------------------------------------------------------------------

function loadKernelModule(kernel) {
  const wasmPath = fileURLToPath(new URL(kernel.wasmRelPath, import.meta.url));
  // Fail closed: a missing dist is an error, never a skip.
  const bytes = new Uint8Array(readFileSync(wasmPath));
  assert.ok(bytes.length > 0, `${kernel.id}: ${kernel.wasmFileName} must exist and be non-empty`);
  assert.deepEqual(
    Array.from(bytes.slice(0, 8)),
    [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
    `${kernel.id}: wasm magic + version 1 required`,
  );
  // Construction validates the module; it does not instantiate or run it.
  const mod = new WebAssembly.Module(bytes);
  return {
    kernel,
    wasmPath,
    bytes,
    imports: WebAssembly.Module.imports(mod),
    exports: WebAssembly.Module.exports(mod),
  };
}

const LOADED = KERNELS.map(loadKernelModule);

/**
 * Return coded violations for one kernel surface row
 * ({ id, prefix, expectedFunctions, imports, exports: [{name, kind}] }).
 * Empty array means the surface matches the expectation table exactly.
 */
function kernelSurfaceViolations(row) {
  const violations = [];
  const expectedSorted = [...row.expectedFunctions].sort();
  if (row.imports.length !== 0) {
    violations.push(`imports:${row.id}:${row.imports.length}`);
  }
  const names = row.exports.map((e) => e.name);
  if (new Set(names).size !== names.length) {
    violations.push(`duplicate-export:${row.id}`);
  }
  const functions = row.exports.filter((e) => e.kind === 'function').map((e) => e.name).sort();
  for (const missing of expectedSorted.filter((n) => !functions.includes(n))) {
    violations.push(`missing-function:${row.id}:${missing}`);
  }
  for (const extra of functions.filter((n) => !expectedSorted.includes(n))) {
    violations.push(`extra-function:${row.id}:${extra}`);
  }
  for (const name of functions) {
    if (!name.startsWith(row.prefix)) violations.push(`wrong-prefix:${row.id}:${name}`);
  }
  const host = row.exports
    .filter((e) => e.name === 'memory' || e.name === '__data_end' || e.name === '__heap_base')
    .map((e) => `${e.name}:${e.kind}`)
    .sort();
  const hostExpected = HOST_EXPORTS.map((e) => `${e.name}:${e.kind}`).sort();
  if (host.length !== hostExpected.length || host.some((h, i) => h !== hostExpected[i])) {
    violations.push(`host-exports:${row.id}:${host.join(',')}`);
  }
  const tables = row.exports.filter((e) => e.kind === 'table').map((e) => e.name);
  if (tables.length !== 0) violations.push(`table-exports:${row.id}:${tables.join(',')}`);
  const knownKinds = new Set(['function', 'memory', 'global']);
  for (const e of row.exports) {
    if (!knownKinds.has(e.kind)) violations.push(`unknown-kind:${row.id}:${e.name}:${e.kind}`);
  }
  return violations;
}

function rowsFromLoaded(loaded) {
  return loaded.map(({ kernel, imports, exports }) => ({
    id: kernel.id,
    prefix: kernel.prefix,
    expectedFunctions: kernel.expectedFunctions,
    imports,
    exports,
  }));
}

/** Map function names to their namespace prefix (`other` if unrecognised). */
function namespaceCounts(functionNames) {
  const counts = {};
  for (const name of functionNames) {
    const ns = ALL_PREFIXES.find((p) => name.startsWith(p)) ?? 'other';
    counts[ns] = (counts[ns] ?? 0) + 1;
  }
  return counts;
}

function shippedFunctionNames(loaded = LOADED) {
  return loaded.flatMap(({ exports }) =>
    exports.filter((e) => e.kind === 'function').map((e) => e.name),
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('all four dist artifacts exist, are valid wasm modules, and stay struct-valid', () => {
  assert.equal(LOADED.length, 4);
  for (const { kernel, wasmPath, bytes } of LOADED) {
    assert.ok(wasmPath.endsWith(kernel.wasmFileName), `${kernel.id}: unexpected artifact ${wasmPath}`);
    assert.ok(KERNELS.some((k) => k.wasmRelPath.endsWith(kernel.wasmFileName)));
    assert.ok(bytes.length > 1024, `${kernel.id}: suspiciously small artifact (${bytes.length} B)`);
  }
});

test('each kernel has exactly 0 imports', () => {
  for (const { kernel, imports } of LOADED) {
    assert.deepEqual(imports, [], `${kernel.id}: wasm must have 0 imports`);
  }
});

test('each kernel exports exactly its pinned function list, kinds, and host triple', () => {
  const expectedCounts = { layout: 34, style: 15, render: 43, font: 15 };
  for (const row of rowsFromLoaded(LOADED)) {
    assert.equal(
      row.expectedFunctions.length,
      expectedCounts[row.id],
      `${row.id}: expectation table count drifted from the pinned count`,
    );
    const functions = row.exports
      .filter((e) => e.kind === 'function')
      .map((e) => e.name)
      .sort();
    assert.deepEqual(functions, [...row.expectedFunctions].sort(), `${row.id}: function export drift`);
    assert.equal(row.exports.length, row.expectedFunctions.length + 3, `${row.id}: total exports`);
    assert.deepEqual(kernelSurfaceViolations(row), [], `${row.id}: surface violations`);
  }
});

test('every shipped function carries only its own kernel namespace prefix', () => {
  for (const { kernel, exports } of LOADED) {
    for (const e of exports.filter((x) => x.kind === 'function')) {
      assert.ok(e.name.startsWith(kernel.prefix), `${kernel.id}: ${e.name} lacks ${kernel.prefix}`);
      for (const other of ALL_PREFIXES) {
        if (other !== kernel.prefix) {
          assert.ok(!e.name.startsWith(other), `${kernel.id}: ${e.name} leaks into ${other}`);
        }
      }
    }
  }
});

test('no duplicate function names within or across kernels; shipped union is 107', () => {
  const all = shippedFunctionNames();
  assert.equal(all.length, EXPECTED_SHIPPED_FUNCTION_COUNT);
  assert.equal(new Set(all).size, all.length, 'duplicate function names across kernels');
  assert.deepEqual(namespaceCounts(all), {
    air_layout_: 34,
    air_style_: 15,
    air_render_: 43,
    fs_: 15,
  });
});

test('unified-core contract: 107 shipped + 2 air_core_* = 109 functions, 112 exports with host triple', () => {
  const shipped = shippedFunctionNames();
  // The delta is disjoint from everything shipped today.
  for (const coreName of CORE_DELTA_FUNCTIONS) {
    assert.ok(coreName.startsWith(CORE_PREFIX));
    assert.ok(!shipped.includes(coreName), `${coreName} unexpectedly already in a per-kernel dist`);
  }
  const unifiedFunctions = [...shipped, ...CORE_DELTA_FUNCTIONS];
  assert.equal(unifiedFunctions.length, EXPECTED_UNIFIED_FUNCTION_COUNT);
  assert.equal(new Set(unifiedFunctions).size, EXPECTED_UNIFIED_FUNCTION_COUNT);
  assert.deepEqual(namespaceCounts(unifiedFunctions), {
    air_core_: 2,
    air_layout_: 34,
    air_style_: 15,
    air_render_: 43,
    fs_: 15,
  });

  const unifiedExports = [
    ...unifiedFunctions.map((name) => ({ name, kind: 'function' })),
    ...HOST_EXPORTS,
  ];
  assert.equal(unifiedExports.length, EXPECTED_UNIFIED_EXPORT_COUNT);
  assert.equal(new Set(unifiedExports.map((e) => e.name)).size, EXPECTED_UNIFIED_EXPORT_COUNT);
  assert.deepEqual(
    unifiedExports.filter((e) => e.kind !== 'function').map((e) => e.name).sort(),
    HOST_NAMES,
  );
  assert.deepEqual(
    unifiedExports.filter((e) => e.name.startsWith(CORE_PREFIX)).map((e) => e.name).sort(),
    [...CORE_DELTA_FUNCTIONS].sort(),
  );
});

test('expectation table itself is well-formed (sorted pins, disjoint prefixes, no overlaps)', () => {
  const allPinned = KERNELS.flatMap((k) => k.expectedFunctions);
  assert.equal(new Set(allPinned).size, allPinned.length, 'expectation table overlaps across kernels');
  for (const kernel of KERNELS) {
    assert.deepEqual(kernel.expectedFunctions, [...kernel.expectedFunctions].sort(), `${kernel.id}: pins must be sorted`);
    assert.equal(new Set(kernel.expectedFunctions).size, kernel.expectedFunctions.length);
    for (const name of kernel.expectedFunctions) {
      assert.ok(name.startsWith(kernel.prefix), `${kernel.id}: pinned ${name} lacks its prefix`);
    }
  }
  assert.equal(
    KERNELS.reduce((sum, k) => sum + k.expectedFunctions.length, 0),
    EXPECTED_SHIPPED_FUNCTION_COUNT,
  );
});

// Teeth: the same validator used above must reject drifted synthetic
// surfaces, proving the pins are not vacuous (in-memory only; dists untouched).
test('fail-closed teeth: validator rejects imports, missing/extra/wrong-prefix functions and host drift', () => {
  const goodExportsFor = (kernel) => [
    ...kernel.expectedFunctions.map((name) => ({ name, kind: 'function' })),
    { name: 'memory', kind: 'memory' },
    { name: '__data_end', kind: 'global' },
    { name: '__heap_base', kind: 'global' },
  ];
  const layout = KERNELS[0];
  const baseRow = (overrides = {}) => ({
    id: layout.id,
    prefix: layout.prefix,
    expectedFunctions: layout.expectedFunctions,
    imports: [],
    exports: goodExportsFor(layout),
    ...overrides,
  });
  assert.deepEqual(kernelSurfaceViolations(baseRow()), [], 'control row must pass');

  const withImport = kernelSurfaceViolations(
    baseRow({ imports: [{ module: 'env', name: 'x', kind: 'function' }] }),
  );
  assert.ok(withImport.some((v) => v.startsWith('imports:layout:')), withImport.join(','));

  const missingOne = layout.expectedFunctions[0];
  const missing = kernelSurfaceViolations(
    baseRow({ exports: goodExportsFor(layout).filter((e) => e.name !== missingOne) }),
  );
  assert.ok(missing.includes(`missing-function:layout:${missingOne}`), missing.join(','));

  const extra = kernelSurfaceViolations(
    baseRow({ exports: [...goodExportsFor(layout), { name: 'air_layout_bogus', kind: 'function' }] }),
  );
  assert.ok(extra.includes('extra-function:layout:air_layout_bogus'), extra.join(','));

  const wrongPrefix = kernelSurfaceViolations(
    baseRow({
      exports: [
        ...goodExportsFor(layout).filter((e) => e.name !== missingOne),
        { name: 'air_style_resolve', kind: 'function' },
      ],
    }),
  );
  assert.ok(wrongPrefix.some((v) => v.startsWith('wrong-prefix:layout:')), wrongPrefix.join(','));

  const coreLeak = kernelSurfaceViolations(
    baseRow({
      exports: [...goodExportsFor(layout), { name: 'air_core_capabilities', kind: 'function' }],
    }),
  );
  assert.ok(coreLeak.includes('extra-function:layout:air_core_capabilities'), coreLeak.join(','));

  const noHeapBase = kernelSurfaceViolations(
    baseRow({ exports: goodExportsFor(layout).filter((e) => e.name !== '__heap_base') }),
  );
  assert.ok(noHeapBase.some((v) => v.startsWith('host-exports:layout:')), noHeapBase.join(','));

  const duplicated = kernelSurfaceViolations(
    baseRow({ exports: [...goodExportsFor(layout), { name: 'memory', kind: 'memory' }] }),
  );
  assert.ok(duplicated.includes('duplicate-export:layout'), duplicated.join(','));
});

test('fail-closed teeth: cross-kernel duplicates break the union-count invariant', () => {
  // Feed the union logic a synthetic duplicate (same name in two kernels):
  // length and distinct-count diverge, which the real assertions above reject.
  const synthetic = [
    { exports: [{ name: 'air_layout_session_new', kind: 'function' }] },
    { exports: [{ name: 'air_layout_session_new', kind: 'function' }] },
  ];
  const names = shippedFunctionNames(synthetic);
  assert.equal(names.length, 2);
  assert.notEqual(new Set(names).size, names.length);
});
