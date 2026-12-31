// M524: render kernel abi-v13 group paint bounds / outset wiring in
// `src/air-composite/group-layer.mjs`.
//
// Reads the committed standalone `abi-v13` feature profile wasm
// (`crates/audit-render-plan-kernel/dist-group-bounds/audit_render_plan_kernel.wasm`,
// built with `--features abi-v13`) and verifies:
//   1. export surface: 0 imports, 101 function exports / 104 total, all 7
//      `air_render_group_*` exports present, abi version 1, strides 8/5,
//      max dimension 16384; the committed default `dist/` artifact stays
//      untouched (same bytes as its pinned 43-function surface);
//   2. parity matrix (>= 60 cases) of drop-shadow / box-shadow / blur
//      combinations (0 blur, large blur, negative spread, negative offsets,
//      fractional values, multi-shadow lists, chained filters) comparing the
//      kernel-backed `group-layer.mjs` result against the pure JS formula
//      within a documented relative bound, and asserting the kernel-backed
//      bounds NEVER under-cover the JS f64 bounds (outward non-shrink);
//   3. export spies proving the kernel `air_render_group_*` exports are
//      actually invoked by `shadowOutsetFor` / `filterBlurOutset` /
//      `parseShadowOutset` / `computeGroupPaintBounds` and the `beginGroup`
//      hot path (auto-expanded layer rect matches the kernel-backed bounds);
//   4. fail-closed behavior: a throwing kernel export, a non-finite kernel
//      output, a bad status and a missing export all throw
//      `GroupBoundsKernelError` (typed) and never silently fall back to JS;
//   5. pure-JS behavior with no binding installed is unchanged.
//
// Pure Node, self-contained: no cargo needed, nothing skipped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createMockGL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';

const groupLayer = await import(srcModuleUrl('group-layer.mjs'));
const {
  computeGroupPaintBounds,
  createLayerCompositor,
  filterBlurOutset,
  parseShadowOutset,
  setGroupBoundsKernel,
  clearGroupBoundsKernel,
  getGroupBoundsKernel,
  shadowOutsetFor,
  GroupBoundsKernelError,
  GROUP_BOUNDS_KERNEL_ERROR_CODE,
  GROUP_LAYER_MAX_DIMENSION,
  GROUP_BOUNDS_KERNEL_ABI_VERSION,
  GROUP_BOUNDS_KERNEL_IN_STRIDE_FLOATS,
  GROUP_BOUNDS_KERNEL_OUT_STRIDE_FLOATS,
  GROUP_BOUNDS_KERNEL_INSET_SENTINEL,
} = groupLayer;

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-render-plan-kernel/dist-group-bounds/audit_render_plan_kernel.wasm', import.meta.url),
);
const DEFAULT_DIST_PATH = fileURLToPath(
  new URL('../../crates/audit-render-plan-kernel/dist/audit_render_plan_kernel.wasm', import.meta.url),
);

const GROUP_BOUNDS_EXPORTS = [
  'air_render_group_bounds_abi_version',
  'air_render_group_shadow_outset',
  'air_render_group_blur_outset',
  'air_render_group_bounds_in_stride_floats',
  'air_render_group_bounds_out_stride_floats',
  'air_render_group_bounds_compute',
  'air_render_group_bounds_max_dimension',
];

// Documented parity bound: kernel f64 math with one f32 rounding + one-ulp
// outward widening of the f32 result. Relative error stays <= 1e-5 (the
// kernel f32 ULP is ~1.19e-7 relative, the extra outward ulp doubles it).
const REL_EPS = 1e-5;

const bytes = new Uint8Array(readFileSync(WASM_PATH));
const wasmModule = new WebAssembly.Module(bytes);
const wasmInstance = new WebAssembly.Instance(wasmModule, {});
const wasmExports = wasmInstance.exports;

function realBinding() {
  return { exports: wasmExports, memory: wasmExports.memory };
}

// Spy wrapper around the real binding: counts every kernel export call and
// forwards to the real wasm export.
function spyBinding() {
  const counts = new Map();
  const exportsProxy = {};
  for (const key of Object.keys(wasmExports)) {
    const value = wasmExports[key];
    if (typeof value === 'function') {
      exportsProxy[key] = (...args) => {
        counts.set(key, (counts.get(key) || 0) + 1);
        return value(...args);
      };
    } else {
      exportsProxy[key] = value;
    }
  }
  return {
    counts,
    binding: { exports: exportsProxy, memory: wasmExports.memory },
  };
}

function withKernel(fn) {
  setGroupBoundsKernel(realBinding());
  try {
    return fn();
  } finally {
    clearGroupBoundsKernel();
  }
}

function relClose(actual, expected, eps, label) {
  const denom = Math.max(1, Math.abs(expected));
  const rel = Math.abs(actual - expected) / denom;
  assert.ok(rel <= eps, `${label}: got ${actual}, expected ${expected} (rel ${rel} > ${eps})`);
}

function covers(kernelRect, jsRect, label) {
  assert.ok(kernelRect.x <= jsRect.x, `${label}: left edge shrunk ${kernelRect.x} > ${jsRect.x}`);
  assert.ok(kernelRect.y <= jsRect.y, `${label}: top edge shrunk ${kernelRect.y} > ${jsRect.y}`);
  assert.ok(kernelRect.x + kernelRect.width >= jsRect.x + jsRect.width,
    `${label}: right edge shrunk ${kernelRect.x + kernelRect.width} < ${jsRect.x + jsRect.width}`);
  assert.ok(kernelRect.y + kernelRect.height >= jsRect.y + jsRect.height,
    `${label}: bottom edge shrunk ${kernelRect.y + kernelRect.height} < ${jsRect.y + jsRect.height}`);
}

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

// ---------------------------------------------------------------------------
// 1. Committed wasm profiles: export surface + dist untouched
// ---------------------------------------------------------------------------

test('m524: committed dist-group-bounds wasm is the abi-v13 profile (0 imports, 101/104, 7 group exports, strides 8/5, abi 1, max dim 16384)', () => {
  const module = new WebAssembly.Module(bytes);
  const imports = WebAssembly.Module.imports(module);
  const exports = WebAssembly.Module.exports(module);
  const fnNames = exports.filter((e) => e.kind === 'function').map((e) => e.name);
  assert.equal(imports.length, 0, '0 imports');
  assert.equal(fnNames.length, 101, '101 function exports');
  assert.equal(exports.length, 104, '104 total exports');
  for (const name of GROUP_BOUNDS_EXPORTS) {
    assert.ok(fnNames.includes(name), `missing export ${name}`);
  }
  assert.equal(wasmExports.air_render_group_bounds_abi_version(), 1);
  assert.equal(wasmExports.air_render_group_bounds_in_stride_floats(), 8);
  assert.equal(wasmExports.air_render_group_bounds_out_stride_floats(), 5);
  assert.equal(wasmExports.air_render_group_bounds_max_dimension(), 16384);
  assert.equal(wasmExports.air_render_group_bounds_max_dimension(), GROUP_LAYER_MAX_DIMENSION);
  assert.equal(wasmExports.air_render_abi_version(), 3);
  assert.equal(GROUP_BOUNDS_KERNEL_ABI_VERSION, 1);
  assert.equal(GROUP_BOUNDS_KERNEL_IN_STRIDE_FLOATS, 8);
  assert.equal(GROUP_BOUNDS_KERNEL_OUT_STRIDE_FLOATS, 5);
  assert.equal(GROUP_BOUNDS_KERNEL_INSET_SENTINEL, -1);
  assert.equal(typeof wasmExports.air_render_input_ensure_capacity, 'function');
});

test('m524: existing committed dist/ wasm is unchanged (43 functions / 46 exports, no abi-v13 exports)', () => {
  const defaultBytes = readFileSync(DEFAULT_DIST_PATH);
  const module = new WebAssembly.Module(defaultBytes);
  const exports = WebAssembly.Module.exports(module);
  const fnNames = exports.filter((e) => e.kind === 'function').map((e) => e.name);
  assert.equal(WebAssembly.Module.imports(module).length, 0);
  assert.equal(fnNames.length, 43, '43 function exports');
  assert.equal(exports.length, 46, '46 total exports');
  for (const name of GROUP_BOUNDS_EXPORTS) {
    assert.ok(!fnNames.includes(name), `default dist must not export ${name}`);
  }
});

// ---------------------------------------------------------------------------
// 2. Outset parity matrix: shadowOutsetFor / filterBlurOutset
// ---------------------------------------------------------------------------

test('m524: shadowOutsetFor kernel parity across shadow combos (>= 60 cases, outward non-shrink)', () => {
  const shadowCases = [
    { offsetX: 0, offsetY: 0, blur: 0, spread: 0 },
    { offsetX: 0, offsetY: 10, blur: 30, spread: 0 },
    { offsetX: 3, offsetY: 4, blur: 0, spread: 2 },
    { offsetX: -3, offsetY: -4, blur: 0, spread: -2 },
    { offsetX: 0, offsetY: 0, blur: 100, spread: 0 },
    { offsetX: 0, offsetY: 0, blur: 1000, spread: 0 },
    { offsetX: 0, offsetY: 0, blur: 0, spread: 24 },
    { offsetX: 0, offsetY: 0, blur: 0, spread: -24 },
    { offsetX: -20, offsetY: 35, blur: 12, spread: -7 },
    { offsetX: 2000, offsetY: 1500, blur: 50, spread: 0 },
    { offsetX: 0.5, offsetY: 0.25, blur: 1.5, spread: 0.125 },
    { offsetX: -0.75, offsetY: 0.375, blur: 2.25, spread: -0.5 },
    { offsetX: 12.345, offsetY: -67.891, blur: 23.456, spread: 7.89 },
    { offsetX: -4.137510247528553, offsetY: 57.96882710419595, blur: 54.574603168293834, spread: -14.021799368783832 },
    { offsetX: 1e-3, offsetY: 2e-3, blur: 3e-3, spread: 4e-3 },
    { offsetX: 1e6, offsetY: 1e6, blur: 1e5, spread: 1e4 },
  ];
  const rng = mulberry32(0x524a);
  for (let i = 0; i < 64; i += 1) {
    shadowCases.push({
      offsetX: Math.fround((rng() - 0.5) * 400),
      offsetY: Math.fround((rng() - 0.5) * 400),
      blur: Math.fround(rng() * 200),
      spread: Math.fround((rng() - 0.5) * 60),
    });
  }
  assert.ok(shadowCases.length >= 60, 'shadow case count');
  let checked = 0;
  for (const geom of shadowCases) {
    const pure = shadowOutsetFor(geom);
    const kernel = withKernel(() => shadowOutsetFor(geom));
    relClose(kernel, pure, REL_EPS, `shadowOutsetFor(${JSON.stringify(geom)})`);
    assert.ok(kernel >= pure - 1e-12,
      `shadowOutsetFor kernel reach must not shrink below JS f64 (${kernel} < ${pure})`);
    checked += 1;
  }
  assert.ok(checked >= 60, `shadow parity cases: ${checked}`);
});

test('m524: filterBlurOutset kernel parity across blur combos (0, large, negative, fractional)', () => {
  const blurs = [0, -0.5, -20, 0.5, 1, 2.5, 10, 12, 20, 30, 60, 100, 1000, 1e5,
    0.125, 3.333, 7.777, 33.333, 123.456, 1e-4];
  let checked = 0;
  for (const blur of blurs) {
    const pure = filterBlurOutset(blur);
    const kernel = withKernel(() => filterBlurOutset(blur));
    relClose(kernel, pure, REL_EPS, `filterBlurOutset(${blur})`);
    assert.ok(kernel >= pure - 1e-12, `filterBlurOutset(${blur}) kernel reach must not shrink (${kernel} < ${pure})`);
    checked += 1;
  }
  assert.ok(checked >= 20);
  // Kernel pure-JS parity on exact values: 3*sigma = 1.5*blur.
  withKernel(() => {
    assert.ok(Math.abs(filterBlurOutset(30) - 45) <= 1e-4);
    assert.ok(Math.abs(filterBlurOutset(0) - 0) <= 1e-12);
    assert.ok(Math.abs(filterBlurOutset(-5) - 0) <= 1e-12);
  });
});

test('m524: parseShadowOutset inset/outer/multi-layer parity with kernel installed', () => {
  const cases = [
    ['0 10px 30px red', false],
    ['inset 0 10px 30px red', true],
    ['inset 0 10px 30px red, 2px 2px 4px blue', true],
    ['0 10px 30px rgba(0, 0, 0, 0.5) inset', true],
    ['3px 4px 0 blue', false],
    ['0 0 0 6px #000', true],
    ['-5px -7px 11px 3px red', false],
  ];
  for (const [text, boxShadow] of cases) {
    const pure = parseShadowOutset(text, { boxShadow });
    const kernel = withKernel(() => parseShadowOutset(text, { boxShadow }));
    relClose(kernel, pure, REL_EPS, `parseShadowOutset(${text}, boxShadow=${boxShadow})`);
    assert.ok(kernel >= pure - 1e-12, `parseShadowOutset kernel must not shrink (${kernel} < ${pure})`);
  }
  // Inset-only declaration stays exactly 0 on both paths.
  assert.equal(parseShadowOutset('inset 0 10px 30px red', { boxShadow: true }), 0);
  withKernel(() => {
    assert.equal(parseShadowOutset('inset 0 10px 30px red', { boxShadow: true }), 0);
    assert.equal(parseShadowOutset({ offsetX: 0, offsetY: 10, blur: 30, inset: true }, { boxShadow: true }), 0);
  });
});

// ---------------------------------------------------------------------------
// 3. Bounds parity matrix: computeGroupPaintBounds
// ---------------------------------------------------------------------------

function buildBoundsCases() {
  const base = { x: 100, y: 50, width: 80, height: 40 };
  const cases = [];
  const boxShadows = [
    '0 10px 30px red',
    '0 0 0 6px #000',
    '2px 2px 4px blue',
    'inset 0 10px 30px red',
    'inset 0 10px 30px red, 2px 2px 4px blue',
    { offsetX: 0, offsetY: 10, blur: 30, spread: 0 },
    { offsetX: -7.5, offsetY: 12.25, blur: 9.75, spread: -3.5 },
    { offsetX: 0, offsetY: 0, blur: 0, spread: -12 },
    { offsetX: 3, offsetY: 4, blur: 0, spread: 2, inset: true },
  ];
  const textShadows = ['0 10px 30px red', '3px 4px 0 blue', '0 0 20px rgba(1, 2, 3, 0.4)', '-6px -8px 14px 2px black'];
  const filters = [
    'blur(20px)',
    'blur(0px)',
    'blur(120px)',
    'drop-shadow(0 10px 30px rgba(0,0,0,0.5))',
    'drop-shadow(3px 4px 0 red)',
    'drop-shadow(-11px 7px 18px 3px red) blur(14px)',
    'blur(9.5px) drop-shadow(2.25px -3.75px 7.5px 1.25px black)',
    { functions: [{ name: 'blur', value: '10px' }, { name: 'drop-shadow', value: '0 10px 30px red' }] },
    { blurPx: 12 },
    { shadows: ['0 10px 30px red', '3px 4px 0 blue'] },
  ];
  // Deterministic matrix over single-feature children.
  for (const boxShadow of boxShadows) {
    cases.push([base, [{ bounds: [100, 50, 80, 40], boxShadow }]]);
  }
  for (const textShadow of textShadows) {
    cases.push([base, [{ bounds: [100, 50, 80, 40], textShadow }]]);
  }
  for (const filter of filters) {
    cases.push([base, [{ bounds: [100, 50, 80, 40], filter }]]);
  }
  // Combined box-shadow + text-shadow + filter on one child.
  for (let i = 0; i < boxShadows.length; i += 1) {
    cases.push([base, [{
      bounds: [100, 50, 80, 40],
      boxShadow: boxShadows[i],
      textShadow: textShadows[i % textShadows.length],
      filter: filters[i % filters.length],
    }]]);
  }
  // Multi-child, fractional and out-of-parent rects.
  cases.push([base, [
    { bounds: [150, 70, 60, 50], filter: 'blur(10px)' },
    { bounds: [-3.5, 5.1, 2, 2], boxShadow: '0 0 12px 3px red' },
  ]]);
  cases.push([{ x: 10.25, y: 20.75, width: 30.5, height: 40.5 }, [
    { bounds: [-3.5, 5.1, 2, 2] },
    { bounds: [150.4, 70.6, 60.2, 50.9], filter: 'blur(20px)' },
  ]]);
  cases.push([base, []]);
  cases.push([base, [{ bounds: [100, 50, 80, 40], boxShadow: 'inset 0 10px 30px red' }]]);
  // Randomized fractional cases (>= 30) with a fixed seed.
  const rng = mulberry32(0x524b);
  for (let i = 0; i < 36; i += 1) {
    const b = {
      x: (rng() - 0.5) * 600,
      y: (rng() - 0.5) * 500,
      width: 1 + rng() * 240,
      height: 1 + rng() * 180,
    };
    const children = [];
    const n = 1 + Math.floor(rng() * 4);
    for (let c = 0; c < n; c += 1) {
      const child = {
        bounds: [
          b.x + (rng() - 0.5) * 400,
          b.y + (rng() - 0.5) * 320,
          1 + rng() * 160,
          1 + rng() * 120,
        ],
      };
      const pick = Math.floor(rng() * 4);
      if (pick === 0) child.boxShadow = boxShadows[Math.floor(rng() * boxShadows.length)];
      else if (pick === 1) child.textShadow = textShadows[Math.floor(rng() * textShadows.length)];
      else if (pick === 2) child.filter = filters[Math.floor(rng() * filters.length)];
      else {
        child.boxShadow = boxShadows[Math.floor(rng() * boxShadows.length)];
        child.filter = filters[Math.floor(rng() * filters.length)];
      }
      children.push(child);
    }
    cases.push([b, children]);
  }
  return cases;
}

test('m524: computeGroupPaintBounds kernel parity matrix (>= 60 cases) with outward non-shrink', () => {
  const cases = buildBoundsCases();
  assert.ok(cases.length >= 60, `bounds case count ${cases.length}`);
  let checked = 0;
  for (let i = 0; i < cases.length; i += 1) {
    const [base, children] = cases[i];
    const pure = computeGroupPaintBounds(base, children);
    const kernel = withKernel(() => computeGroupPaintBounds(base, children));
    if (pure === null) {
      assert.equal(kernel, null, `case ${i}: both null`);
      checked += 1;
      continue;
    }
    assert.ok(kernel !== null, `case ${i}: kernel must produce bounds`);
    assert.ok(Number.isInteger(kernel.x) && Number.isInteger(kernel.y)
      && Number.isInteger(kernel.width) && Number.isInteger(kernel.height),
    `case ${i}: kernel bounds must be integers`);
    // Outward non-shrink: the kernel-backed rect never clips JS f64 bounds.
    covers(kernel, pure, `case ${i}`);
    // Documented precision bound: outward widening is at most one pixel
    // beyond the JS integer bounds (f32 rect staging + one-ulp outset bump).
    assert.ok(kernel.x >= pure.x - 1 && kernel.y >= pure.y - 1, `case ${i}: left/top expansion <= 1px`);
    assert.ok(kernel.x + kernel.width <= pure.x + pure.width + 1, `case ${i}: right expansion <= 1px`);
    assert.ok(kernel.y + kernel.height <= pure.y + pure.height + 1, `case ${i}: bottom expansion <= 1px`);
    checked += 1;
  }
  assert.ok(checked >= 60, `bounds parity cases: ${checked}`);
});

test('m524: computeGroupPaintBounds outward non-shrink on adversarial f32 rounding edge cases', () => {
  const base = { x: 100, y: 50, width: 80, height: 40 };
  const children = [
    // Reach 154.0000005180578: f32 rounds to 154 (down), kernel returns 154
    // and the wrapper widens one ulp; the f64 JS ceil would be 255 while the
    // kernel's 154 reaches 254 -> outward staging of the rect restores 255.
    {
      bounds: [100, 50, 80, 40],
      boxShadow: {
        offsetX: -4.137510247528553,
        offsetY: 57.96882710419595,
        blur: 54.574603168293834,
        spread: -14.021799368783832,
      },
    },
    // Fractional rect edges (0.3/0.7) plus fractional outsets.
    {
      bounds: [100.3, 50.7, 80.1, 40.9],
      filter: 'drop-shadow(2.25px -3.75px 7.5px 1.25px black)',
    },
    // Very large but finite reach near the standalone 16384 cap.
    {
      bounds: [100, 50, 80, 40],
      boxShadow: { offsetX: 8000, offsetY: 6000, blur: 500, spread: 10 },
    },
  ];
  for (const child of children) {
    const pure = computeGroupPaintBounds(base, [child]);
    const kernel = withKernel(() => computeGroupPaintBounds(base, [child]));
    assert.ok(kernel !== null && pure !== null);
    covers(kernel, pure, `edge ${JSON.stringify(child)}`);
  }
});

// ---------------------------------------------------------------------------
// 4. Kernel export spies: the wiring actually invokes the kernel
// ---------------------------------------------------------------------------

test('m524: kernel export spies prove air_render_group_* exports are invoked (outset + bounds + inset)', () => {
  const { counts, binding } = spyBinding();
  setGroupBoundsKernel(binding);
  try {
    shadowOutsetFor({ offsetX: 3, offsetY: 4, blur: 10, spread: 2 });
    filterBlurOutset(12);
    parseShadowOutset('0 10px 30px red');
    parseShadowOutset('inset 0 10px 30px red', { boxShadow: true });
    computeGroupPaintBounds(
      { x: 100, y: 50, width: 80, height: 40 },
      [{ bounds: [100, 50, 80, 40], boxShadow: '0 10px 30px red', filter: 'blur(20px)' }],
    );
    assert.ok((counts.get('air_render_group_shadow_outset') || 0) >= 4,
      'shadow outset export invoked for each shadow layer (outer, inset, box + drop-shadow)');
    assert.ok((counts.get('air_render_group_blur_outset') || 0) >= 2,
      'blur outset export invoked for filter blur');
    assert.ok((counts.get('air_render_group_bounds_compute') || 0) >= 1,
      'bounds compute export invoked');
    assert.ok((counts.get('air_render_input_ensure_capacity') || 0) >= 1,
      'input staging export invoked for bounds rows');
  } finally {
    clearGroupBoundsKernel();
  }
});

test('m524: beginGroup hot path uses the kernel binding for auto-expanded layer bounds', () => {
  const { counts, binding } = spyBinding();
  const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 600 });
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({
    gl: env.gl,
    fboPool: pool,
    viewport: [0, 0, 800, 600],
    groupBoundsKernel: binding,
  });
  const h = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    children: [{ bounds: [100, 50, 80, 40], filter: 'drop-shadow(0 10px 30px red)' }],
  });
  // Kernel-backed desired bounds (outward-staged) expand the layer rect past
  // the content box on every side; the pure JS value would be {45,-5,190,150}.
  assert.ok(h.layerRect.x <= 45 && h.layerRect.y <= -5,
    `layerRect top-left covers JS halo (${JSON.stringify(h.layerRect)})`);
  assert.ok(h.layerRect.x + h.layerRect.width >= 235 && h.layerRect.y + h.layerRect.height >= 145,
    `layerRect bottom-right covers JS halo (${JSON.stringify(h.layerRect)})`);
  assert.ok((counts.get('air_render_group_bounds_compute') || 0) >= 1,
    'beginGroup invoked air_render_group_bounds_compute');
  assert.ok((counts.get('air_render_group_shadow_outset') || 0) >= 1,
    'beginGroup invoked air_render_group_shadow_outset');
  const params = comp.endGroup(h);
  assert.deepEqual(params.quadSizePx, [h.layerRect.width, h.layerRect.height]);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m524: module-level provider is used when no compositor option is passed', () => {
  const { counts, binding } = spyBinding();
  setGroupBoundsKernel(() => binding);
  try {
    const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 600 });
    const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
    const comp = createLayerCompositor({ gl: env.gl, fboPool: pool, viewport: [0, 0, 800, 600] });
    const h = comp.beginGroup({
      opacity: 0.5,
      bounds: [100, 50, 80, 40],
      children: [{ bounds: [100, 50, 80, 40], boxShadow: '0 10px 30px red' }],
    });
    assert.ok((counts.get('air_render_group_bounds_compute') || 0) >= 1,
      'module provider reached the beginGroup hot path');
    assert.ok(h.layerRect.x <= 45 && h.layerRect.y <= -5);
    comp.endGroup(h);
    assert.equal(getGroupBoundsKernel() !== null, true);
  } finally {
    clearGroupBoundsKernel();
  }
});

// ---------------------------------------------------------------------------
// 5. Fail-closed: kernel errors and non-finite outputs never fall back
// ---------------------------------------------------------------------------

function stubBinding(overrides = {}) {
  const exportsStub = {
    air_render_group_bounds_abi_version: () => 1,
    air_render_group_shadow_outset: (...args) => wasmExports.air_render_group_shadow_outset(...args),
    air_render_group_blur_outset: (...args) => wasmExports.air_render_group_blur_outset(...args),
    air_render_group_bounds_in_stride_floats: () => 8,
    air_render_group_bounds_out_stride_floats: () => 5,
    air_render_group_bounds_compute: (...args) => wasmExports.air_render_group_bounds_compute(...args),
    air_render_group_bounds_max_dimension: () => 16384,
    air_render_input_ensure_capacity: (...args) => wasmExports.air_render_input_ensure_capacity(...args),
    memory: wasmExports.memory,
    ...overrides,
  };
  return { exports: exportsStub, memory: wasmExports.memory };
}

test('m524: throwing kernel exports fail closed with typed GroupBoundsKernelError (no JS fallback)', () => {
  const cases = [
    ['shadowOutsetFor', () => shadowOutsetFor({ offsetX: 0, offsetY: 10, blur: 30 }),
      { air_render_group_shadow_outset: () => { throw new Error('boom shadow'); } }],
    ['filterBlurOutset', () => filterBlurOutset(30),
      { air_render_group_blur_outset: () => { throw new Error('boom blur'); } }],
    ['computeGroupPaintBounds', () => computeGroupPaintBounds(
      { x: 0, y: 0, width: 10, height: 10 },
      [{ bounds: [0, 0, 10, 10], filter: 'blur(10px)' }],
    ), { air_render_group_bounds_compute: () => { throw new Error('boom compute'); } }],
  ];
  for (const [label, run, overrides] of cases) {
    const binding = stubBinding(overrides);
    setGroupBoundsKernel(binding);
    try {
      assert.throws(run, (err) => err instanceof GroupBoundsKernelError
        && err.code === GROUP_BOUNDS_KERNEL_ERROR_CODE.KERNEL_ERROR
        && /boom/.test(err.message), `${label}: throws typed kernel error`);
    } finally {
      clearGroupBoundsKernel();
    }
  }
});

test('m524: non-finite kernel output, bad status and missing export fail closed', () => {
  // Non-finite outset result.
  setGroupBoundsKernel(stubBinding({ air_render_group_shadow_outset: () => NaN }));
  try {
    assert.throws(
      () => shadowOutsetFor({ offsetX: 0, offsetY: 10, blur: 30 }),
      (err) => err instanceof GroupBoundsKernelError
        && err.code === GROUP_BOUNDS_KERNEL_ERROR_CODE.NON_FINITE,
    );
  } finally {
    clearGroupBoundsKernel();
  }
  // Non-finite blur result.
  setGroupBoundsKernel(stubBinding({ air_render_group_blur_outset: () => Infinity }));
  try {
    assert.throws(
      () => filterBlurOutset(30),
      (err) => err instanceof GroupBoundsKernelError
        && err.code === GROUP_BOUNDS_KERNEL_ERROR_CODE.NON_FINITE,
    );
  } finally {
    clearGroupBoundsKernel();
  }
  // Unexpected compute status (e.g. OOB 11) -> typed INVALID_STATUS.
  setGroupBoundsKernel(stubBinding({ air_render_group_bounds_compute: () => 11 }));
  try {
    assert.throws(
      () => computeGroupPaintBounds(
        { x: 0, y: 0, width: 10, height: 10 },
        [{ bounds: [0, 0, 10, 10], filter: 'blur(10px)' }],
      ),
      (err) => err instanceof GroupBoundsKernelError
        && err.code === GROUP_BOUNDS_KERNEL_ERROR_CODE.INVALID_STATUS,
    );
  } finally {
    clearGroupBoundsKernel();
  }
  // Missing required export -> typed MISSING_EXPORT.
  setGroupBoundsKernel(stubBinding({ air_render_group_bounds_compute: undefined }));
  try {
    assert.throws(
      () => computeGroupPaintBounds({ x: 0, y: 0, width: 10, height: 10 }, []),
      (err) => err instanceof GroupBoundsKernelError
        && err.code === GROUP_BOUNDS_KERNEL_ERROR_CODE.MISSING_EXPORT,
    );
  } finally {
    clearGroupBoundsKernel();
  }
  // Missing staging export -> typed MISSING_EXPORT on the bounds path.
  setGroupBoundsKernel(stubBinding({ air_render_input_ensure_capacity: undefined }));
  try {
    assert.throws(
      () => computeGroupPaintBounds({ x: 0, y: 0, width: 10, height: 10 }, []),
      (err) => err instanceof GroupBoundsKernelError
        && err.code === GROUP_BOUNDS_KERNEL_ERROR_CODE.MISSING_EXPORT,
    );
  } finally {
    clearGroupBoundsKernel();
  }
  // ABI version mismatch -> typed ABI_MISMATCH.
  setGroupBoundsKernel(stubBinding({ air_render_group_bounds_abi_version: () => 2 }));
  try {
    assert.throws(
      () => filterBlurOutset(30),
      (err) => err instanceof GroupBoundsKernelError
        && err.code === GROUP_BOUNDS_KERNEL_ERROR_CODE.ABI_MISMATCH,
    );
  } finally {
    clearGroupBoundsKernel();
  }
  // Provider returning a non-binding -> typed INVALID_BINDING.
  setGroupBoundsKernel(() => ({ nope: true }));
  try {
    assert.throws(
      () => filterBlurOutset(30),
      (err) => err instanceof GroupBoundsKernelError
        && err.code === GROUP_BOUNDS_KERNEL_ERROR_CODE.INVALID_BINDING,
    );
  } finally {
    clearGroupBoundsKernel();
  }
  // Provider that throws -> typed KERNEL_ERROR.
  setGroupBoundsKernel(() => { throw new Error('provider boom'); });
  try {
    assert.throws(
      () => filterBlurOutset(30),
      (err) => err instanceof GroupBoundsKernelError
        && err.code === GROUP_BOUNDS_KERNEL_ERROR_CODE.KERNEL_ERROR,
    );
  } finally {
    clearGroupBoundsKernel();
  }
});

test('m524: kernel error inside beginGroup propagates (never silently falls back to JS bounds)', () => {
  const binding = stubBinding({ air_render_group_bounds_compute: () => { throw new Error('boom begin'); } });
  const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 600 });
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({
    gl: env.gl,
    fboPool: pool,
    viewport: [0, 0, 800, 600],
    groupBoundsKernel: binding,
  });
  assert.throws(
    () => comp.beginGroup({
      opacity: 0.5,
      bounds: [100, 50, 80, 40],
      children: [{ bounds: [100, 50, 80, 40], filter: 'blur(20px)' }],
    }),
    (err) => err instanceof GroupBoundsKernelError
      && err.code === GROUP_BOUNDS_KERNEL_ERROR_CODE.KERNEL_ERROR,
  );
  assert.equal(pool.getStats().inUse, 0, 'no FBO leaked on kernel failure');
  assert.equal(comp.getStackDepth(), 0);
});

// ---------------------------------------------------------------------------
// 6. Pure-JS behavior with no binding installed is unchanged
// ---------------------------------------------------------------------------

test('m524: no kernel binding installed keeps the pure JS math (and clearing restores it)', () => {
  clearGroupBoundsKernel();
  assert.equal(getGroupBoundsKernel(), null);
  assert.equal(shadowOutsetFor({ offsetX: 0, offsetY: 10, blur: 30 }), 55);
  assert.equal(shadowOutsetFor({ offsetX: 3, offsetY: 4, blur: 0, spread: 2 }), 7);
  assert.equal(filterBlurOutset(30), 45);
  assert.equal(filterBlurOutset(0), 0);
  assert.equal(filterBlurOutset(-5), 0);
  const PARENT = { x: 100, y: 50, width: 80, height: 40 };
  assert.deepEqual(
    computeGroupPaintBounds(PARENT, [{ bounds: [100, 50, 80, 40], filter: 'drop-shadow(0 10px 30px red)' }]),
    { x: 45, y: -5, width: 190, height: 150 },
  );
  // Install then clear restores the exact pure JS values.
  setGroupBoundsKernel(realBinding());
  computeGroupPaintBounds(PARENT, [{ bounds: [100, 50, 80, 40], filter: 'blur(20px)' }]);
  clearGroupBoundsKernel();
  assert.deepEqual(
    computeGroupPaintBounds(PARENT, [{ bounds: [100, 50, 80, 40], filter: 'blur(20px)' }]),
    { x: 70, y: 20, width: 140, height: 100 },
  );
});
