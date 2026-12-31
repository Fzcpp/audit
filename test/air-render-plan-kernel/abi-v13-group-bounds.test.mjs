// M506 COMP-1d: abi-v13 bounded, stateless group paint bounds / outset ABI.
// Mirrors the JS `group-layer.mjs` outset / bounds math from the Rust kernel:
//   air_render_group_bounds_abi_version() -> 1
//   air_render_group_shadow_outset(dx, dy, blur, spread, insetFlag) -> f32
//   air_render_group_blur_outset(blur) -> f32
//   air_render_group_bounds_in_stride_floats() -> 8
//   air_render_group_bounds_out_stride_floats() -> 5
//   air_render_group_bounds_compute(inPtr, itemCount, outPtr) -> status
//   air_render_group_bounds_max_dimension() -> 16384
//
// Input row (8 f32): [x, y, w, h, boxShadowOutset, textShadowOutset,
// filterOutset, validFlag]; output row (5 f32): [x, y, w, h, flags].
// Status: 0 ok, 1 empty, 2 invalid argument, 11 out-of-bounds, 12 misaligned.
//
// The committed feature-off `dist/` structure checks never skip. The feature
// wasm checks skip unless `out/abi-v13/audit_render_plan_kernel.wasm` is built
// (or AUDIT_ABI_V13_WASM points at a rebuilt artifact).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  GROUP_LAYER_MAX_DIMENSION,
  computeGroupPaintBounds,
  filterBlurOutset,
  parseShadowOutset,
  shadowOutsetFor,
} from '../../src/air-composite/group-layer.mjs';
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');

const ABI_V13_WASM_PATH = process.env.AUDIT_ABI_V13_WASM
  || process.env.AUDIT_RENDER_ABI_V13_WASM
  || path.join(REPO_ROOT, 'out', 'abi-v13', 'audit_render_plan_kernel.wasm');
const ABI_V13_SKIP = existsSync(ABI_V13_WASM_PATH)
  ? false
  : `abi-v13 wasm not built at ${ABI_V13_WASM_PATH} (cargo build --offline --locked --release --target wasm32-unknown-unknown --features abi-v13 --manifest-path crates/audit-render-plan-kernel/Cargo.toml, then copy to out/abi-v13/audit_render_plan_kernel.wasm)`;

const COMMITTED_DIST_PATH = path.join(
  REPO_ROOT, 'crates', 'audit-render-plan-kernel', 'dist', 'audit_render_plan_kernel.wasm',
);

const STATUS_OK = 0;
const STATUS_EMPTY = 1;
const STATUS_INVALID_ARG = 2;
const STATUS_OOB = 11;
const STATUS_MISALIGNED = 12;

const ABI_VERSION = 1;
const IN_STRIDE = 8;
const OUT_STRIDE = 5;
const OUT_FLAG_UNION = 1;
const INSET_SENTINEL = -1;

const GROUP_BOUNDS_EXPORTS = [
  'air_render_group_bounds_abi_version',
  'air_render_group_shadow_outset',
  'air_render_group_blur_outset',
  'air_render_group_bounds_in_stride_floats',
  'air_render_group_bounds_out_stride_floats',
  'air_render_group_bounds_compute',
  'air_render_group_bounds_max_dimension',
];

function abiV13Test(name, fn) {
  test(name, { skip: ABI_V13_SKIP }, fn);
}

let kernelPromise = null;
function abiV13Kernel() {
  if (!kernelPromise) {
    const bytes = readFileSync(ABI_V13_WASM_PATH);
    const module = new WebAssembly.Module(bytes);
    kernelPromise = {
      bytes,
      module,
      imports: WebAssembly.Module.imports(module),
      exports: WebAssembly.Module.exports(module),
      wasm: new WebAssembly.Instance(module, {}).exports,
    };
  }
  return kernelPromise;
}

/** Deterministic PRNG (mulberry32) so the differential suite is reproducible. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function assertRelClose(actual, expected, eps, label) {
  const denom = Math.max(1, Math.abs(expected));
  const rel = Math.abs(actual - expected) / denom;
  assert.ok(
    rel <= eps,
    `${label}: got ${actual} expected ${expected} (rel ${rel} > ${eps})`,
  );
}

/**
 * Stage `rows` (each 8 f32) in the shared Render input slot and call
 * `air_render_group_bounds_compute`, with the 5-f32 output row in the same
 * slot after an 8-byte aligned gap. Pre-fills the output with 7.0 so failure
 * paths that must clear it are observable.
 */
function computeBounds(kernel, rows) {
  const e = kernel.wasm;
  const inFloats = [];
  for (const row of rows) {
    assert.equal(row.length, IN_STRIDE);
    for (const v of row) inFloats.push(v);
  }
  const inBytes = inFloats.length * 4;
  const outOffset = (inBytes + 7) & ~7;
  const total = outOffset + OUT_STRIDE * 4;
  const base = e.air_render_input_ensure_capacity(total) >>> 0;
  assert.notEqual(base, 0, 'input staging must return a non-null base');
  new Float32Array(e.memory.buffer, base, inFloats.length).set(inFloats);
  const outPtr = base + outOffset;
  new Float32Array(e.memory.buffer, outPtr, OUT_STRIDE).fill(7);
  const status = e.air_render_group_bounds_compute(base, rows.length, outPtr) >>> 0;
  const out = Array.from(new Float32Array(e.memory.buffer, outPtr, OUT_STRIDE));
  return { status, out, inPtr: base, outPtr };
}

/**
 * Test-side mirror of JS `filterOutsetsFor` restricted to the generated
 * filter shapes (`blur(Npx)`, `drop-shadow(...)`, and the
 * `{ functions, shadows, blurPx }` descriptor), using the imported
 * `filterBlurOutset` / `parseShadowOutset` owners.
 */
function filterOutsetForChild(child) {
  const filter = child.filter;
  if (filter === null || filter === undefined) return 0;
  const outsets = [];
  const walk = (name, value) => {
    const key = String(name || '').trim().toLowerCase();
    if (key === 'blur') {
      const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(?:px)?$/i.exec(String(value).trim());
      if (m) outsets.push(filterBlurOutset(Number(m[1])));
    } else if (key === 'drop-shadow' || key === 'drop_shadow' || key === 'dropshadow') {
      const reach = parseShadowOutset(value);
      if (reach > 0) outsets.push(reach);
    }
  };
  if (typeof filter === 'string') {
    let i = 0;
    const n = filter.length;
    while (i < n) {
      while (i < n && /\s/.test(filter[i])) i += 1;
      if (i >= n) break;
      const nameStart = i;
      while (i < n && /[a-zA-Z0-9_-]/.test(filter[i])) i += 1;
      if (i === nameStart) { i += 1; continue; }
      const name = filter.slice(nameStart, i);
      while (i < n && /\s/.test(filter[i])) i += 1;
      if (i >= n || filter[i] !== '(') continue;
      i += 1;
      const argsStart = i;
      let depth = 1;
      while (i < n && depth > 0) {
        const ch = filter[i];
        if (ch === '(') depth += 1;
        else if (ch === ')') depth -= 1;
        if (depth === 0) break;
        i += 1;
      }
      if (depth !== 0) break;
      walk(name, filter.slice(argsStart, i).trim());
      i += 1;
    }
    return outsets.length ? Math.max(...outsets) : 0;
  }
  if (Array.isArray(filter.functions)) {
    for (const fn of filter.functions) walk(fn.name, fn.value);
  }
  if (Array.isArray(filter.shadows)) {
    for (const shadow of filter.shadows) {
      const reach = parseShadowOutset(shadow);
      if (reach > 0) outsets.push(reach);
    }
  }
  if (filter.blurPx !== undefined && filter.blurPx !== null) {
    outsets.push(filterBlurOutset(Number(filter.blurPx)));
  }
  return outsets.length ? Math.max(...outsets) : 0;
}

/** Build the kernel input row for one JS child descriptor. */
function childRowFromJs(kernel, child) {
  const [x, y, w, h] = child.bounds;
  let boxOutset = 0;
  if (child.boxShadow !== undefined) {
    if (child.boxShadow && typeof child.boxShadow === 'object' && !Array.isArray(child.boxShadow) && child.boxShadow.inset) {
      // Inset box-shadow: the kernel outset function returns the skip
      // sentinel -1.0; the compute `grow` guard ignores it (JS: outset 0).
      boxOutset = kernel.wasm.air_render_group_shadow_outset(
        child.boxShadow.offsetX || 0,
        child.boxShadow.offsetY || 0,
        child.boxShadow.blur || 0,
        child.boxShadow.spread || 0,
        1,
      );
      assert.equal(boxOutset, INSET_SENTINEL);
    } else {
      boxOutset = parseShadowOutset(child.boxShadow, { boxShadow: true });
    }
  }
  const textOutset = child.textShadow === undefined ? 0 : parseShadowOutset(child.textShadow);
  const filterOutset = filterOutsetForChild(child);
  return [x, y, w, h, boxOutset, textOutset, filterOutset, 1];
}

function expectedJsBounds(baseRect, children) {
  const b = computeGroupPaintBounds(baseRect, children);
  assert.ok(b, 'JS oracle must produce bounds for generated cases');
  return b;
}

// ---------------------------------------------------------------------------
// Committed feature-off dist structure (never skips)
// ---------------------------------------------------------------------------

test('abi-v13: committed feature-off dist stays 46 exports / 43 functions / 0 imports (no abi-v13 exports)', () => {
  const bytes = readFileSync(COMMITTED_DIST_PATH);
  const module = new WebAssembly.Module(bytes);
  const exports = WebAssembly.Module.exports(module);
  const imports = WebAssembly.Module.imports(module);
  const functions = exports.filter((e) => e.kind === 'function').map((e) => e.name);
  assert.equal(imports.length, 0, '0 imports');
  assert.equal(functions.length, 43, '43 function exports');
  assert.equal(exports.length, 46, '46 total exports');
  for (const name of GROUP_BOUNDS_EXPORTS) {
    assert.ok(!functions.includes(name), `feature-off dist must not export ${name}`);
  }
  const wasm = new WebAssembly.Instance(module, {}).exports;
  assert.equal(wasm.air_render_abi_version(), 3, 'abi version 3');
  assert.equal(wasm.air_render_item_stride_floats(), 72);
  assert.equal(wasm.air_render_instance_stride_floats(), 44);
  assert.equal(wasm.air_render_batch_stride_u32(), 8);
});

// ---------------------------------------------------------------------------
// Feature wasm: export surface / stride getters
// ---------------------------------------------------------------------------

abiV13Test('abi-v13 surface: 101 functions / 104 exports, 0 imports, strides 8/5, abi version 1, max dim 16384', () => {
  const kernel = abiV13Kernel();
  assert.equal(kernel.imports.length, 0, '0 imports');
  const funcExports = kernel.exports.filter((e) => e.kind === 'function').map((e) => e.name);
  assert.equal(funcExports.length, 101, '101 function exports');
  assert.equal(kernel.exports.length, 104, '104 total exports');
  for (const name of GROUP_BOUNDS_EXPORTS) {
    assert.ok(funcExports.includes(name), `missing export ${name}`);
  }
  // Lower-profile exports stay present.
  for (const name of [
    'air_render_bg_conic_count',
    'air_render_bg_conic_ptr',
    'air_render_bg_conic_stride_floats',
    'air_render_bg_geometry_count',
    'air_render_bg_geometry_ptr',
    'air_render_bg_geometry_stride_floats',
    'air_render_filter_step_matrix_count',
    'air_render_filter_step_matrix_ptr',
    'air_render_filter_step_matrix_stride_floats',
    'air_render_bg_layer_info_count',
    'air_render_bg_layer_info_ptr',
    'air_render_bg_layer_info_stride_floats',
    'air_render_set_context',
    'air_render_abi_version',
  ]) {
    assert.ok(funcExports.includes(name), `missing lower-profile export ${name}`);
  }
  const e = kernel.wasm;
  assert.equal(e.air_render_abi_version(), 3);
  assert.equal(e.air_render_group_bounds_abi_version(), ABI_VERSION);
  assert.equal(e.air_render_group_bounds_in_stride_floats(), IN_STRIDE);
  assert.equal(e.air_render_group_bounds_out_stride_floats(), OUT_STRIDE);
  assert.equal(e.air_render_group_bounds_max_dimension(), 16384);
  assert.equal(GROUP_LAYER_MAX_DIMENSION, 16384);
  // Existing table strides untouched.
  assert.equal(e.air_render_bg_conic_stride_floats(), 16);
  assert.equal(e.air_render_bg_geometry_stride_floats(), 24);
  assert.equal(e.air_render_filter_step_matrix_stride_floats(), 16);
  assert.equal(e.air_render_item_stride_floats(), 72);
  assert.equal(e.air_render_instance_stride_floats(), 44);
  assert.equal(e.air_render_batch_stride_u32(), 8);
});

// ---------------------------------------------------------------------------
// Outset differential: shadowOutsetFor / filterBlurOutset
// ---------------------------------------------------------------------------

abiV13Test('abi-v13 outset parity: air_render_group_shadow_outset / blur_outset match JS shadowOutsetFor / filterBlurOutset', () => {
  const e = abiV13Kernel().wasm;
  const rng = mulberry32(0x506a13);
  const integerPairs = [[0, 0], [0, 10], [3, 4], [6, 8], [5, 12], [8, 15], [9, 12], [-3, 4], [0, -10]];
  const blurs = [0, 2, 10, 20, 30, 60, -4];
  const spreads = [0, 1, 2, 5, -3, 12];

  // Exact JS examples from test/air-composite/group-bounds-outset.test.mjs.
  assert.equal(e.air_render_group_shadow_outset(0, 10, 30, 0, 0), 55);
  assert.equal(e.air_render_group_shadow_outset(3, 4, 0, 2, 0), 7);
  assert.equal(e.air_render_group_shadow_outset(0, 0, 0, 0, 0), 0);
  assert.equal(e.air_render_group_shadow_outset(0, 0, -20, -3, 0), 3);
  assert.equal(e.air_render_group_blur_outset(30), 45);
  assert.equal(e.air_render_group_blur_outset(0), 0);
  assert.equal(e.air_render_group_blur_outset(-5), 0);

  let checked = 0;
  for (let i = 0; i < 80; i += 1) {
    const [dx, dy] = integerPairs[Math.floor(rng() * integerPairs.length)];
    const blur = blurs[Math.floor(rng() * blurs.length)];
    const spread = spreads[Math.floor(rng() * spreads.length)];
    const js = shadowOutsetFor({ offsetX: dx, offsetY: dy, blur, spread });
    const kernel = e.air_render_group_shadow_outset(dx, dy, blur, spread, 0);
    assertRelClose(kernel, js, 1e-5, `shadowOutsetFor(${dx},${dy},${blur},${spread})`);
    checked += 1;
  }
  // Fractional f32 inputs (one rounding at the end).
  for (let i = 0; i < 40; i += 1) {
    const dx = Math.fround((rng() - 0.5) * 40);
    const dy = Math.fround((rng() - 0.5) * 40);
    const blur = Math.fround(rng() * 50);
    const spread = Math.fround((rng() - 0.5) * 20);
    const js = shadowOutsetFor({ offsetX: dx, offsetY: dy, blur, spread });
    const kernel = e.air_render_group_shadow_outset(dx, dy, blur, spread, 0);
    assertRelClose(kernel, js, 1e-5, `fractional shadowOutsetFor(${dx},${dy},${blur},${spread})`);
    checked += 1;
  }
  for (let i = 0; i < 40; i += 1) {
    const blur = Math.fround((rng() - 0.2) * 120);
    const js = filterBlurOutset(blur);
    const kernel = e.air_render_group_blur_outset(blur);
    assertRelClose(kernel, js, 1e-5, `filterBlurOutset(${blur})`);
    checked += 1;
  }
  assert.ok(checked >= 150, `outset differential cases: ${checked}`);

  // Inset sentinel: inset_flag != 0 returns -1.0 (JS parseShadowOutset with
  // boxShadow:true treats inset as zero outset).
  assert.equal(e.air_render_group_shadow_outset(0, 10, 30, 0, 1), INSET_SENTINEL);
  assert.equal(e.air_render_group_shadow_outset(5, 5, 5, 5, 2), INSET_SENTINEL);
  assert.equal(parseShadowOutset('inset 0 10px 30px red', { boxShadow: true }), 0);

  // Non-finite geometry -> 16384 sentinel (kernel ABI spec; JS
  // `finiteOrZero` reads non-finite as 0, the kernel widens the JS overflow
  // guard to non-finite inputs so a hostile declaration cannot poison the
  // union with NaN/Infinity).
  const fin = (v) => (Number.isFinite(v) ? v : 0);
  for (const [dx, dy, blur, spread] of [
    [NaN, 0, 10, 0],
    [0, Infinity, 10, 0],
    [0, 0, NaN, 0],
    [0, 0, 10, -Infinity],
  ]) {
    assert.equal(e.air_render_group_shadow_outset(dx, dy, blur, spread, 0), GROUP_LAYER_MAX_DIMENSION);
    // JS reference reads each non-finite slot as zero (finiteOrZero) and
    // still returns a finite reach.
    const js = shadowOutsetFor({ offsetX: fin(dx), offsetY: fin(dy), blur: fin(blur), spread: fin(spread) });
    assert.ok(Number.isFinite(js), "JS finiteOrZero reach stays finite");
  }
  for (const blur of [NaN, Infinity, -Infinity]) {
    assert.equal(e.air_render_group_blur_outset(blur), GROUP_LAYER_MAX_DIMENSION);
    assert.equal(filterBlurOutset(fin(blur)), filterBlurOutset(0));
  }

  // Huge finite blur is finite and returned unclamped by both (JS returns the
  // finite reach; only non-finite reach falls back to 16384).
  assertRelClose(e.air_render_group_shadow_outset(0, 0, 1e9, 0, 0), shadowOutsetFor({ blur: 1e9 }), 1e-5, 'huge finite blur');
  assert.ok(Number.isFinite(shadowOutsetFor({ blur: 1e9 })));
  assertRelClose(e.air_render_group_blur_outset(1e9), filterBlurOutset(1e9), 1e-5, 'huge finite blur()');
});

// ---------------------------------------------------------------------------
// Compute differential: computeDesiredGroupPaintBounds / computeGroupPaintBounds
// ---------------------------------------------------------------------------

abiV13Test('abi-v13 bounds parity: 120 differential cases against JS computeGroupPaintBounds (mixed children / shadows / filters / insets)', () => {
  const kernel = abiV13Kernel();
  const rng = mulberry32(0x506b0d);
  const insetBoxShadows = [
    'inset 0 10px 30px red',
    '0 10px 30px rgba(0, 0, 0, 0.5) inset',
    { offsetX: 0, offsetY: 10, blur: 30, spread: 0, inset: true },
  ];
  const outerBoxShadows = [
    '0 10px 30px red',
    '2px 2px 4px blue',
    'inset 0 10px 30px red, 2px 2px 4px blue',
    { offsetX: 3, offsetY: 4, blur: 0, spread: 2 },
    '0 0 0 6px #000',
  ];
  const textShadows = ['0 10px 30px red', '3px 4px 0 blue', '0 0 20px rgba(1, 2, 3, 0.4)'];
  const filters = [
    'blur(20px)',
    'drop-shadow(0 10px 30px rgba(0,0,0,0.5))',
    'drop-shadow(3px 4px 0 red)',
    { functions: [{ name: 'blur', value: '10px' }, { name: 'drop-shadow', value: '0 10px 30px red' }] },
    { blurPx: 12 },
    { shadows: ['0 10px 30px red', '3px 4px 0 blue'] },
  ];

  let cases = 0;
  for (let i = 0; i < 120; i += 1) {
    const baseRect = {
      x: Math.floor(rng() * 400) - 100,
      y: Math.floor(rng() * 300) - 80,
      width: 1 + Math.floor(rng() * 200),
      height: 1 + Math.floor(rng() * 150),
    };
    const childCount = 1 + Math.floor(rng() * 5);
    const children = [];
    for (let c = 0; c < childCount; c += 1) {
      const cx = baseRect.x + Math.floor((rng() - 0.5) * 300);
      const cy = baseRect.y + Math.floor((rng() - 0.5) * 240);
      const cw = 1 + Math.floor(rng() * 160);
      const ch = 1 + Math.floor(rng() * 120);
      const child = { bounds: [cx, cy, cw, ch] };
      const shape = Math.floor(rng() * 6);
      if (shape === 0) {
        child.boxShadow = outerBoxShadows[Math.floor(rng() * outerBoxShadows.length)];
      } else if (shape === 1) {
        child.boxShadow = insetBoxShadows[Math.floor(rng() * insetBoxShadows.length)];
      } else if (shape === 2) {
        child.textShadow = textShadows[Math.floor(rng() * textShadows.length)];
      } else if (shape === 3) {
        child.filter = filters[Math.floor(rng() * filters.length)];
      } else if (shape === 4) {
        child.boxShadow = outerBoxShadows[Math.floor(rng() * outerBoxShadows.length)];
        child.filter = filters[Math.floor(rng() * filters.length)];
      } else {
        child.textShadow = textShadows[Math.floor(rng() * textShadows.length)];
        child.boxShadow = insetBoxShadows[Math.floor(rng() * insetBoxShadows.length)];
      }
      children.push(child);
    }
    const expected = expectedJsBounds(baseRect, children);
    // Guard: keep the generated case well inside the standalone 16384 cap so
    // computeGroupPaintBounds === computeDesiredGroupPaintBounds.
    assert.ok(Math.abs(expected.x) < 8000 && Math.abs(expected.y) < 8000, 'case within cap');
    assert.ok(expected.width < 8000 && expected.height < 8000, 'case within cap');

    const rows = [childRowFromJs(kernel, { bounds: [baseRect.x, baseRect.y, baseRect.width, baseRect.height] })];
    for (const child of children) rows.push(childRowFromJs(kernel, child));

    const { status, out } = computeBounds(kernel, rows);
    assert.equal(status, STATUS_OK, `case ${i} status`);
    assert.equal(out.length, OUT_STRIDE);
    assert.equal(out[0], expected.x, `case ${i} x`);
    assert.equal(out[1], expected.y, `case ${i} y`);
    assert.equal(out[2], expected.width, `case ${i} width`);
    assert.equal(out[3], expected.height, `case ${i} height`);
    assert.equal(out[4], OUT_FLAG_UNION, `case ${i} flags`);
    cases += 1;
  }
  assert.equal(cases, 120);
});

abiV13Test('abi-v13 bounds: floor/ceil union parity on fractional rects and children outside the parent', () => {
  const kernel = abiV13Kernel();
  const baseRect = { x: 10.25, y: 20.75, width: 30.5, height: 40.5 };
  const children = [
    { bounds: [-3.5, 5.1, 2, 2] },
    { bounds: [150.4, 70.6, 60.2, 50.9], filter: 'blur(20px)' },
  ];
  const expected = expectedJsBounds(baseRect, children);
  const rows = [childRowFromJs(kernel, { bounds: [baseRect.x, baseRect.y, baseRect.width, baseRect.height] })];
  for (const child of children) rows.push(childRowFromJs(kernel, child));
  const { status, out } = computeBounds(kernel, rows);
  assert.equal(status, STATUS_OK);
  assert.deepEqual(out, [expected.x, expected.y, expected.width, expected.height, 1]);
  // JS floor/ceil: x0=-3.5->-4, y0=5.1->5; x1=210.6+30=240.6->241, y1=121.5+30=151.5->152.
  assert.deepEqual(expected, { x: -4, y: 5, width: 245, height: 147 });
  assert.deepEqual(out, [-4, 5, 245, 147, 1]);
});

abiV13Test('abi-v13 bounds: inset box-shadow skipped, zero children -> base rect, item_count 0 -> EMPTY + cleared', () => {
  const kernel = abiV13Kernel();
  const PARENT = { x: 100, y: 50, width: 80, height: 40 };
  const baseRow = [100, 50, 80, 40, 0, 0, 0, 1];

  // Inset-only child: kernel outset function returns the -1 sentinel and the
  // compute `grow` guard ignores it, matching JS (no expansion).
  {
    const child = { bounds: [100, 50, 80, 40], boxShadow: { offsetX: 0, offsetY: 10, blur: 30, inset: true } };
    const row = childRowFromJs(kernel, child);
    assert.equal(row[4], INSET_SENTINEL);
    const { status, out } = computeBounds(kernel, [baseRow, row]);
    assert.equal(status, STATUS_OK);
    assert.deepEqual(out, [100, 50, 80, 40, 1]);
    assert.deepEqual(computeGroupPaintBounds(PARENT, [child]), PARENT);
  }
  // Inset CSS string list: JS parseShadowOutset(boxShadow:true) -> 0.
  {
    const child = { bounds: [100, 50, 80, 40], boxShadow: 'inset 0 10px 30px red' };
    const row = childRowFromJs(kernel, child);
    assert.equal(row[4], 0);
    const { status, out } = computeBounds(kernel, [baseRow, row]);
    assert.equal(status, STATUS_OK);
    assert.deepEqual(out, [100, 50, 80, 40, 1]);
  }
  // Mixed inset + outer list: only the outer shadow expands (max reach).
  {
    const child = { bounds: [100, 50, 80, 40], boxShadow: 'inset 0 10px 30px red, 2px 2px 4px blue' };
    const outerOnly = { bounds: [100, 50, 80, 40], boxShadow: '2px 2px 4px blue' };
    const rows = [baseRow, childRowFromJs(kernel, child)];
    const { status, out } = computeBounds(kernel, rows);
    assert.equal(status, STATUS_OK);
    const js = expectedJsBounds(PARENT, [outerOnly]);
    assert.deepEqual(out, [js.x, js.y, js.width, js.height, 1]);
  }
  // Zero children: kernel rows = [base] matches JS computeGroupPaintBounds(PARENT, []).
  {
    const { status, out } = computeBounds(kernel, [baseRow]);
    assert.equal(status, STATUS_OK);
    assert.deepEqual(out, [100, 50, 80, 40, 1]);
    assert.deepEqual(computeGroupPaintBounds(PARENT, []), PARENT);
  }
  // item_count == 0: EMPTY status, output cleared to zero; JS null base -> null.
  {
    const { status, out } = computeBounds(kernel, []);
    assert.equal(status, STATUS_EMPTY);
    assert.deepEqual(out, [0, 0, 0, 0, 0]);
    assert.equal(computeGroupPaintBounds(null, []), null);
  }
  // Unreadable base (NaN / negative width): EMPTY + cleared (JS null).
  for (const badBase of [
    [NaN, 0, 10, 10, 0, 0, 0, 1],
    [0, Infinity, 10, 10, 0, 0, 0, 1],
    [0, 0, -1, 10, 0, 0, 0, 1],
    [0, 0, 10, -0.5, 0, 0, 0, 1],
  ]) {
    const { status, out } = computeBounds(kernel, [badBase]);
    assert.equal(status, STATUS_EMPTY);
    assert.deepEqual(out, [0, 0, 0, 0, 0]);
  }
});

abiV13Test('abi-v13 bounds: huge / non-finite reach behavior (unclamped desired rect, 16384 sentinel outsets ignored by grow)', () => {
  const kernel = abiV13Kernel();
  const e = kernel.wasm;
  const PARENT = { x: 100, y: 50, width: 80, height: 40 };

  // Non-finite shadow geometry -> 16384 sentinel outset; JS computeGroupPaintBounds
  // expands by 16384 then caps to GROUP_LAYER_MAX_DIMENSION (16384) per axis.
  {
    const child = { bounds: [100, 50, 80, 40], boxShadow: { offsetX: 0, offsetY: 0, blur: 1e9 } };
    const jsCapped = computeGroupPaintBounds(PARENT, [child]);
    assert.equal(jsCapped.width, GROUP_LAYER_MAX_DIMENSION);
    assert.equal(jsCapped.height, GROUP_LAYER_MAX_DIMENSION);
    // Kernel compute is UNCLAMPED (desired rect): base + 1.5e9 outset.
    const outset = Math.fround(shadowOutsetFor({ blur: 1e9 }));
    const row = [100, 50, 80, 40, outset, 0, 0, 1];
    const { status, out } = computeBounds(kernel, [[100, 50, 80, 40, 0, 0, 0, 1], row]);
    assert.equal(status, STATUS_OK);
    assert.equal(out[0], Math.fround(Math.floor(100 - outset)));
    assert.equal(out[1], Math.fround(Math.floor(50 - outset)));
    assert.equal(out[2], Math.fround(Math.ceil(180 + outset) - Math.floor(100 - outset)));
    assert.equal(out[3], Math.fround(Math.ceil(90 + outset) - Math.floor(50 - outset)));
    assert.equal(out[4], 1);
  }
  // Non-finite outset columns are ignored by the JS grow guard.
  {
    const rows = [
      [100, 50, 80, 40, 0, 0, 0, 1],
      [100, 50, 80, 40, NaN, Infinity, -Infinity, 1],
    ];
    const { status, out } = computeBounds(kernel, rows);
    assert.equal(status, STATUS_OK);
    assert.deepEqual(out, [100, 50, 80, 40, 1]);
    // Same JS guard: non-finite geometry reads as zero reach.
    assert.deepEqual(
      computeGroupPaintBounds(PARENT, [{ bounds: [100, 50, 80, 40], boxShadow: { offsetX: NaN, offsetY: 0, blur: 10 } }]),
      PARENT,
    );
  }
  // A 16384 sentinel outset expands the union unclamped (not capped).
  {
    const rows = [
      [0, 0, 10, 10, 0, 0, 0, 1],
      [0, 0, 10, 10, e.air_render_group_shadow_outset(NaN, 0, 0, 0, 0), 0, 0, 1],
    ];
    assert.equal(rows[1][4], 16384);
    const { status, out } = computeBounds(kernel, rows);
    assert.equal(status, STATUS_OK);
    assert.deepEqual(out, [-16384, -16384, 32778, 32778, 1]);
  }
  // Degenerate zero-area base with no expanding child -> EMPTY (JS null).
  {
    const { status, out } = computeBounds(kernel, [[5, 5, 0, 10, 0, 0, 0, 1]]);
    assert.equal(status, STATUS_EMPTY);
    assert.deepEqual(out, [0, 0, 0, 0, 0]);
  }
});

// ---------------------------------------------------------------------------
// Hostile / invalid inputs fail closed
// ---------------------------------------------------------------------------

abiV13Test('abi-v13 hostile inputs: typed statuses 1/2/11/12 and cleared output', () => {
  const kernel = abiV13Kernel();
  const e = kernel.wasm;
  const goodRows = [[0, 0, 10, 10, 0, 0, 0, 1], [0, 0, 10, 10, 5, 0, 0, 1]];

  // validFlag outside {0, 1} -> INVALID_ARG (2) + cleared output.
  {
    const { status, out } = computeBounds(kernel, [goodRows[0], [0, 0, 10, 10, 0, 0, 0, 2]]);
    assert.equal(status, STATUS_INVALID_ARG);
    assert.deepEqual(out, [0, 0, 0, 0, 0]);
  }
  {
    const { status, out } = computeBounds(kernel, [[0, 0, 10, 10, 0, 0, 0, NaN]]);
    assert.equal(status, STATUS_INVALID_ARG);
    assert.deepEqual(out, [0, 0, 0, 0, 0]);
  }
  // validFlag == 0 rows are skipped (JS ignores unreadable children).
  {
    const { status, out } = computeBounds(kernel, [goodRows[0], [500, 500, 10, 10, 0, 0, 0, 0]]);
    assert.equal(status, STATUS_OK);
    assert.deepEqual(out, [0, 0, 10, 10, 1]);
  }

  // Prepare a staging region with a valid output row pointer.
  const inBytes = goodRows.length * IN_STRIDE * 4;
  const outOffset = (inBytes + 7) & ~7;
  const base = e.air_render_input_ensure_capacity(outOffset + OUT_STRIDE * 4) >>> 0;
  assert.notEqual(base, 0);
  const inFlat = goodRows.flat();
  new Float32Array(e.memory.buffer, base, inFlat.length).set(inFlat);
  const outPtr = base + outOffset;
  const outView = () => Array.from(new Float32Array(e.memory.buffer, outPtr, OUT_STRIDE));
  const prefill = () => new Float32Array(e.memory.buffer, outPtr, OUT_STRIDE).fill(7);

  // item_count == 0 -> EMPTY (1), output cleared.
  prefill();
  assert.equal(e.air_render_group_bounds_compute(base, 0, outPtr) >>> 0, STATUS_EMPTY);
  assert.deepEqual(outView(), [0, 0, 0, 0, 0]);

  // item_count > 65536 -> INVALID_ARG (2), output cleared.
  prefill();
  assert.equal(e.air_render_group_bounds_compute(base, 65537, outPtr) >>> 0, STATUS_INVALID_ARG);
  assert.deepEqual(outView(), [0, 0, 0, 0, 0]);

  // Null input pointer -> OOB (11), output cleared.
  prefill();
  assert.equal(e.air_render_group_bounds_compute(0, 2, outPtr) >>> 0, STATUS_OOB);
  assert.deepEqual(outView(), [0, 0, 0, 0, 0]);

  // Null output pointer -> OOB (11).
  assert.equal(e.air_render_group_bounds_compute(base, 2, 0) >>> 0, STATUS_OOB);

  // Out-of-bounds input pointer -> OOB (11), output cleared.
  prefill();
  assert.equal(e.air_render_group_bounds_compute(0xfffffff0, 2, outPtr) >>> 0, STATUS_OOB);
  assert.deepEqual(outView(), [0, 0, 0, 0, 0]);

  // Out-of-bounds output pointer -> OOB (11).
  assert.equal(e.air_render_group_bounds_compute(base, 2, 0xfffffff0) >>> 0, STATUS_OOB);

  // Misaligned input pointer -> MISALIGNED (12), output cleared.
  prefill();
  assert.equal(e.air_render_group_bounds_compute(base + 1, 2, outPtr) >>> 0, STATUS_MISALIGNED);
  assert.deepEqual(outView(), [0, 0, 0, 0, 0]);

  // Misaligned output pointer -> MISALIGNED (12), never written.
  const misalignedOut = outPtr + 1;
  new Uint8Array(e.memory.buffer, misalignedOut, OUT_STRIDE * 4).fill(0x5a);
  assert.equal(e.air_render_group_bounds_compute(base, 2, misalignedOut) >>> 0, STATUS_MISALIGNED);
  assert.deepEqual(
    Array.from(new Uint8Array(e.memory.buffer, misalignedOut, OUT_STRIDE * 4)),
    new Array(OUT_STRIDE * 4).fill(0x5a),
    "misaligned output must stay untouched",
  );

  // A valid call after failures still succeeds and writes the union.
  prefill();
  assert.equal(e.air_render_group_bounds_compute(base, 2, outPtr) >>> 0, STATUS_OK);
  assert.deepEqual(outView(), [-5, -5, 20, 20, 1]);
});
