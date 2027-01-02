// M404 RES-1 / ADR-037: single-path Rust atlas-plan kernel wiring for
// `planGlyphAtlas` / `createGlyphAtlas().planGlyphs` and the canonical
// font-core adapter (`hasAtlasPlan` / `planAtlas`).
//
// Pins:
//   1. a unified-core binding without the three `fs_atlas_plan*` exports is
//      reported as having no atlas-plan surface: `adapter.hasAtlasPlan === false`,
//      `adapter.planAtlas` and `planGlyphAtlas` / `atlas.planGlyphs` all fail
//      closed with `FontCoreAdapterError` code `ATLAS_PLAN_UNAVAILABLE` (no JS
//      shelf packing fallback);
//   2. the unified `dist` core (`crates/audit-core/dist/audit_core.wasm`)
//      carries the atlas-plan slice exports and is bound: the adapter stages
//      request pairs in the shared Font slot and decodes the output word
//      layout, and `planGlyphAtlas` routes to the Rust kernel;
//   3. Rust kernel vs adapter vs `createGlyphAtlas` / `createGlyphPageSurface`
//      reference parity over randomized fresh-atlas sequences (gap === padding
//      and arbitrary gap);
//   4. fail-closed paths (bad requests, glyph cap, native status codes, traps,
//      malformed output headers/records, partial export surfaces).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  ATLAS_ADD_ERROR,
  GLYPH_ATLAS_PLAN_BACKEND,
  createGlyphAtlas,
  detectAtlasPlanKernel,
  getAtlasPlanKernelProvider,
  planGlyphAtlas,
  setAtlasPlanKernelProvider,
} from '../../src/air-font/glyph-atlas.mjs';
import {
  FONT_CORE_ATLAS_PLAN_ABI,
  FONT_CORE_ATLAS_PLAN_FUNCTIONS,
  FONT_CORE_ATLAS_PLAN_RETURN,
  FONT_CORE_ATLAS_PLAN_STATUS,
  FONT_CORE_ERROR,
  FontCoreAdapterError,
  createFontCoreAdapter,
} from '../../src/air-font/font-core-adapter.mjs';
import {
  ATLAS_PLAN_ERROR,
  createAtlasPlanKernel,
  hasAtlasPlanExports,
} from '../../src/air-texture/atlas-plan-kernel.mjs';
import { createGlyphPageSurface } from '../../src/air-texture/atlas-dirty.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const CORE_BYTES = new Uint8Array(readFileSync(CORE_WASM_URL));
const CORE_MODULE = new WebAssembly.Module(CORE_BYTES);

function freshCoreInstance() {
  return new WebAssembly.Instance(CORE_MODULE, {});
}

// ABI-5 core binding with the three additive fs_atlas_plan* exports removed:
// models a core without the atlas-plan surface (planning must fail closed).
function coreWithoutAtlasPlan() {
  const instance = freshCoreInstance();
  const exportsTable = {};
  for (const key of Object.keys(instance.exports)) {
    if (key === 'fs_atlas_plan' || key === 'fs_atlas_plan_output_ptr' || key === 'fs_atlas_plan_output_len') continue;
    exportsTable[key] = instance.exports[key];
  }
  return { exports: exportsTable, memory: instance.exports.memory };
}

function expectAdapterError(fn, code, check = () => {}) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, `expected FontCoreAdapterError(${code})`);
  assert.ok(caught instanceof FontCoreAdapterError, `expected FontCoreAdapterError, got ${caught && caught.name}`);
  assert.equal(caught.code, code);
  assert.equal(caught.errorCode, code);
  check(caught);
  return caught;
}

function expectPlanUnavailable(fn, check = () => {}) {
  return expectAdapterError(fn, FONT_CORE_ERROR.ATLAS_PLAN_UNAVAILABLE, check);
}

// Minimal mock binding: the 15 required fs_* exports plus the 3 optional
// atlas-plan exports (each overridable / omittable).
function makeAtlasPlanMock(options = {}) {
  const state = {
    buffer: new ArrayBuffer(options.memorySize ?? 1024),
    capacity: 0,
    calls: [],
  };
  const inputPtr = options.inputPtr ?? 256;
  const outputPtr = options.outputPtr ?? 512;
  const memory = { get buffer() { return state.buffer; } };
  const outputWords = options.outputWords || [];
  const record = (name, ...args) => {
    state.calls.push([name, ...args]);
  };
  const exportsTable = {
    memory,
    fs_input_ptr: () => {
      record('fs_input_ptr');
      return inputPtr;
    },
    fs_input_capacity: () => {
      record('fs_input_capacity');
      return state.capacity;
    },
    fs_input_ensure_capacity: (bytes) => {
      record('fs_input_ensure_capacity', bytes);
      if (options.ensureCapacity) return options.ensureCapacity(bytes, state);
      state.capacity = bytes;
      if (inputPtr + bytes > state.buffer.byteLength) {
        state.buffer = new ArrayBuffer(Math.max(inputPtr + bytes, state.buffer.byteLength * 2, 1024));
      }
      return inputPtr;
    },
    fs_parse_face: () => 0,
    fs_units_per_em: () => 0,
    fs_font_hash: () => 0,
    fs_ascender_px: () => 0,
    fs_descender_px: () => 0,
    fs_line_height_px: () => 0,
    fs_advance_of: () => 0,
    fs_kern_of: () => 0,
    fs_glyph_bbox: () => 1,
    fs_output_ptr: () => outputPtr,
    fs_fill_advances: () => 0,
    fs_check_shaping: () => 0,
    fs_atlas_plan: (...args) => {
      record('fs_atlas_plan', ...args);
      const status = options.plan ? options.plan(...args) : FONT_CORE_ATLAS_PLAN_RETURN.OK;
      if (status === FONT_CORE_ATLAS_PLAN_RETURN.OK && outputWords.length > 0) {
        const words = new Uint32Array(state.buffer, outputPtr, outputWords.length);
        for (let i = 0; i < outputWords.length; i += 1) words[i] = outputWords[i];
      }
      return status;
    },
    fs_atlas_plan_output_ptr: () => {
      record('fs_atlas_plan_output_ptr');
      if (options.outputPtrFn) return options.outputPtrFn(state);
      return outputPtr;
    },
    fs_atlas_plan_output_len: () => {
      record('fs_atlas_plan_output_len');
      if (options.outputLen) return options.outputLen(state);
      return outputWords.length;
    },
  };
  if (options.omit) {
    for (const name of options.omit) delete exportsTable[name];
  }
  if (options.overrides) Object.assign(exportsTable, options.overrides);
  return { exports: exportsTable, memory, state, calls: state.calls, inputPtr, outputPtr };
}

function callsFor(mock, name) {
  return mock.calls.filter((entry) => entry[0] === name);
}

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function randomSizes(rng, pageWidth, pageHeight, count) {
  const sizes = [];
  for (let i = 0; i < count; i += 1) {
    const roll = rng();
    if (roll < 0.06) {
      const pick = Math.floor(rng() * 3);
      const w = pick === 0 ? 0 : 1 + Math.floor(rng() * 8);
      const h = pick === 1 ? 0 : 1 + Math.floor(rng() * 8);
      sizes.push([pick === 2 ? 0 : w, pick === 2 ? h : 0]);
    } else if (roll < 0.16) {
      const w = Math.max(1, Math.floor(pageWidth * (0.55 + rng() * 0.55)));
      const h = Math.max(1, Math.floor(pageHeight * (0.55 + rng() * 0.55)));
      sizes.push([w, h]);
    } else if (roll < 0.24) {
      sizes.push([Math.max(1, pageWidth - 2), 1 + Math.floor(rng() * 5)]);
    } else {
      sizes.push([
        1 + Math.floor(rng() * Math.max(1, Math.floor(pageWidth * 0.45))),
        1 + Math.floor(rng() * Math.max(1, Math.floor(pageHeight * 0.45))),
      ]);
    }
  }
  return sizes;
}

const STATUS_BY_ATLAS_ERROR = Object.freeze({
  'glyph-too-large': FONT_CORE_ATLAS_PLAN_STATUS.GLYPH_TOO_LARGE,
  'max-pages': FONT_CORE_ATLAS_PLAN_STATUS.MAX_PAGES,
});

function runJsAtlasOracle({ pageWidth, pageHeight, padding, maxPages }, sizes) {
  const atlas = createGlyphAtlas({
    maxWidth: pageWidth,
    maxHeight: pageHeight,
    padding,
    format: 'r8',
    maxPages,
    overflowPolicy: 'fail',
  });
  const glyphs = [];
  for (let i = 0; i < sizes.length; i += 1) {
    const [width, height] = sizes[i];
    const info = atlas.addGlyph({ key: `g${i}`, width, height });
    if (info) {
      glyphs.push({ pageIndex: info.pageIndex, x: info.x, y: info.y, status: 0 });
    } else {
      const code = atlas.lastError && atlas.lastError.code;
      assert.ok(code === ATLAS_ADD_ERROR.GLYPH_TOO_LARGE || code === ATLAS_ADD_ERROR.MAX_PAGES, `unexpected atlas error ${code}`);
      glyphs.push({ pageIndex: 0, x: 0, y: 0, status: STATUS_BY_ATLAS_ERROR[code] });
    }
  }
  const pages = atlas.getPages().map((page) => ({
    cursorX: page.shelf.cursorX,
    cursorY: page.shelf.cursorY,
    shelfHeight: page.shelf.shelfHeight,
  }));
  return { glyphs, pages, pageCount: atlas.pageCount };
}

function assertPlanMatchesOracle(result, oracle, label) {
  assert.equal(result.ok, true, `${label}: ok`);
  assert.equal(result.pageCount, oracle.pageCount, `${label}: pageCount`);
  assert.equal(result.placedCount, oracle.glyphs.filter((g) => g.status === 0).length, `${label}: placedCount`);
  assert.equal(result.failedCount, oracle.glyphs.filter((g) => g.status !== 0).length, `${label}: failedCount`);
  assert.equal(result.glyphs.length, oracle.glyphs.length, `${label}: glyph count`);
  for (let i = 0; i < oracle.glyphs.length; i += 1) {
    const want = oracle.glyphs[i];
    const got = result.glyphs[i];
    assert.equal(got.status, want.status, `${label}: glyph ${i} status`);
    assert.equal(got.placed, want.status === 0, `${label}: glyph ${i} placed flag`);
    if (want.status === 0) {
      assert.equal(got.pageIndex, want.pageIndex, `${label}: glyph ${i} pageIndex`);
      assert.equal(got.x, want.x, `${label}: glyph ${i} x`);
      assert.equal(got.y, want.y, `${label}: glyph ${i} y`);
    }
  }
  assert.deepEqual(result.pages, oracle.pages, `${label}: final page shelf states`);
}

// ---------------------------------------------------------------------------
// Feature detection
// ---------------------------------------------------------------------------

test('a core without the atlas-plan surface: adapter and glyph-atlas fail closed with ATLAS_PLAN_UNAVAILABLE', () => {
  const mod = CORE_MODULE;
  assert.equal(WebAssembly.Module.imports(mod).length, 0);
  const binding = coreWithoutAtlasPlan();
  const instance = { exports: binding.exports, memory: binding.memory };
  for (const name of Object.keys(binding.exports)) {
    if (name.startsWith('fs_atlas_')) assert.fail(`reduced binding must not export ${name}`);
  }

  assert.equal(hasAtlasPlanExports(instance.exports), false);
  const adapter = createFontCoreAdapter(instance);
  assert.equal(adapter.hasAtlasPlan, false);
  assert.deepEqual([...adapter.atlasPlanMissing], [...FONT_CORE_ATLAS_PLAN_FUNCTIONS]);
  assert.equal(adapter.describe().atlasPlanAvailable, false);
  assert.deepEqual(Object.keys(adapter.describe()), ['mode', 'namespace', 'coreAbiVersion', 'capabilities', 'disposed']);
  assert.equal(Object.isFrozen(adapter.atlasPlanMissing), true);

  const request = { pageWidth: 16, pageHeight: 16, padding: 1, gap: 1, maxPages: 1, glyphs: [[4, 4]] };
  expectAdapterError(() => adapter.planAtlas(request), FONT_CORE_ERROR.ATLAS_PLAN_UNAVAILABLE, (error) => {
    assert.deepEqual([...error.missing], [...FONT_CORE_ATLAS_PLAN_FUNCTIONS]);
  });
  expectAdapterError(() => adapter.plan_atlas(request), FONT_CORE_ERROR.ATLAS_PLAN_UNAVAILABLE);

  assert.equal(detectAtlasPlanKernel(instance), null);
  assert.equal(detectAtlasPlanKernel(instance.exports), null);
  assert.equal(detectAtlasPlanKernel(adapter), null);
  assert.equal(detectAtlasPlanKernel({}), null);
  assert.equal(detectAtlasPlanKernel(null), null);

  const initialProvider = getAtlasPlanKernelProvider();
  try {
    setAtlasPlanKernelProvider(null);
    expectPlanUnavailable(() => planGlyphAtlas(request));
    expectPlanUnavailable(() => planGlyphAtlas(request, { adapter }));
    expectPlanUnavailable(() => planGlyphAtlas(request, { exports: instance.exports }));
    expectPlanUnavailable(() => planGlyphAtlas(request, { instance: binding }));
    expectPlanUnavailable(() => planGlyphAtlas(request, { kernel: null }));
    expectPlanUnavailable(() => planGlyphAtlas(request, { kernel: {} }));
  } finally {
    setAtlasPlanKernelProvider(initialProvider);
  }
});

test('unified dist core is detected: adapter exposes planAtlas and stages/decodes the ABI words', () => {
  const mod = CORE_MODULE;
  assert.equal(WebAssembly.Module.imports(mod).length, 0);
  const coreNames = WebAssembly.Module.exports(mod).map((entry) => entry.name);
  const fsNames = coreNames.filter((name) => name.startsWith('fs_')).sort();
  assert.equal(fsNames.length, 18, 'unified core carries the 15 required fs_* + 3 atlas-plan exports');

  const instance = freshCoreInstance();
  assert.equal(hasAtlasPlanExports(instance.exports), true);
  const adapter = createFontCoreAdapter(instance);
  assert.equal(adapter.hasAtlasPlan, true);
  assert.deepEqual([...adapter.atlasPlanMissing], []);
  assert.equal(adapter.describe().atlasPlanAvailable, true);
  assert.deepEqual(Object.keys(adapter.describe()), ['mode', 'namespace', 'coreAbiVersion', 'capabilities', 'disposed']);
  assert.equal(adapter.plan_atlas, adapter.planAtlas);

  // 32x32, padding 2, gap 3, maxPages 4: [7,8] at (2,2) -> cursorX 12; [9,10]
  // at (12,2) -> cursorX 24, shelfHeight 10.
  const request = { pageWidth: 32, pageHeight: 32, padding: 2, gap: 3, maxPages: 4, glyphs: [[7, 8], [9, 10]] };
  const result = adapter.planAtlas(request);
  assert.deepEqual(result, {
    ok: true,
    pageCount: 1,
    placedCount: 2,
    failedCount: 0,
    glyphs: [
      { pageIndex: 0, x: 2, y: 2, status: 0, statusName: 'placed', placed: true },
      { pageIndex: 0, x: 12, y: 2, status: 0, statusName: 'placed', placed: true },
    ],
    pages: [{ cursorX: 24, cursorY: 2, shelfHeight: 10 }],
  });

  // Request pairs are staged little-endian u32 in input order at fs_input_ptr().
  const stagedPtr = adapter.inputPtr();
  assert.ok(adapter.inputCapacity() >= 16, 'Font slot capacity covers the 2 * 8-byte request');
  assert.deepEqual(Array.from(new Uint32Array(adapter.memory.buffer, stagedPtr, 4)), [7, 8, 9, 10]);

  // Empty request plans zero pages/glyphs and leaves a 3-word zero header.
  const empty = adapter.planAtlas({ pageWidth: 16, pageHeight: 16, glyphs: [] });
  assert.deepEqual(empty, { ok: true, pageCount: 0, placedCount: 0, failedCount: 0, glyphs: [], pages: [] });
  assert.equal(adapter.exports.fs_atlas_plan_output_len(), FONT_CORE_ATLAS_PLAN_ABI.HEADER_WORDS);

  // Default gap = padding and default padding = 0.
  const defaults = adapter.planAtlas({ pageWidth: 16, pageHeight: 16, padding: 1, maxPages: 1, glyphs: [[4, 4]] });
  assert.deepEqual(defaults.glyphs[0], {
    pageIndex: 0, x: 1, y: 1, status: 0, statusName: 'placed', placed: true,
  });
  assert.deepEqual(defaults.pages, [{ cursorX: 6, cursorY: 1, shelfHeight: 4 }]);
  const zeroPad = adapter.planAtlas({ pageWidth: 16, pageHeight: 16, glyphs: [[4, 4]] });
  assert.deepEqual(zeroPad.glyphs[0], {
    pageIndex: 0, x: 0, y: 0, status: 0, statusName: 'placed', placed: true,
  });

  // Feature detection through the adapter routes planGlyphAtlas to the kernel.
  const viaAdapter = planGlyphAtlas(request, { adapter });
  const viaKernel = planGlyphAtlas(request, { kernel: createAtlasPlanKernel(instance) });
  assert.equal(viaAdapter.backend, GLYPH_ATLAS_PLAN_BACKEND.KERNEL);
  assert.equal(viaKernel.backend, GLYPH_ATLAS_PLAN_BACKEND.KERNEL);
  assert.deepEqual(viaAdapter, viaKernel);
  assert.deepEqual(viaAdapter, adapter.planAtlas(request));
  assert.equal(detectAtlasPlanKernel(instance).plan(request).placedCount, 2);
  assert.equal(detectAtlasPlanKernel(instance.exports).plan(request).placedCount, 2);
  assert.equal(detectAtlasPlanKernel(adapter).plan(request).placedCount, 2);
});

// ---------------------------------------------------------------------------
// Kernel vs JS fallback vs oracle parity
// ---------------------------------------------------------------------------

test('planGlyphAtlas Rust kernel matches adapter.planAtlas and the createGlyphAtlas reference (gap === padding)', () => {
  const configs = [
    { pageWidth: 32, pageHeight: 32, padding: 1, maxPages: 1, seed: 0x4041 },
    { pageWidth: 64, pageHeight: 48, padding: 2, maxPages: 3, seed: 0x4042 },
    { pageWidth: 40, pageHeight: 40, padding: 3, maxPages: 2, seed: 0x4043 },
    { pageWidth: 16, pageHeight: 16, padding: 1, maxPages: 4, seed: 0x4044 },
    { pageWidth: 128, pageHeight: 64, padding: 2, maxPages: 2, seed: 0x4045 },
    { pageWidth: 24, pageHeight: 20, padding: 0, maxPages: 3, seed: 0x4046 },
  ];
  const instance = freshCoreInstance();
  const kernel = createAtlasPlanKernel(instance);
  const adapter = createFontCoreAdapter(freshCoreInstance());
  for (const config of configs) {
    const rng = makeRng(config.seed);
    const sizes = randomSizes(rng, config.pageWidth, config.pageHeight, 200);
    const request = {
      pageWidth: config.pageWidth,
      pageHeight: config.pageHeight,
      padding: config.padding,
      gap: config.padding,
      maxPages: config.maxPages,
      glyphs: sizes,
    };
    const oracle = runJsAtlasOracle(config, sizes);
    const kernelResult = planGlyphAtlas(request, { kernel });
    const adapterResult = planGlyphAtlas(request, { adapter });
    assert.equal(kernelResult.backend, GLYPH_ATLAS_PLAN_BACKEND.KERNEL);
    assert.equal(adapterResult.backend, GLYPH_ATLAS_PLAN_BACKEND.KERNEL);
    assert.deepEqual(kernelResult, adapterResult, `seed 0x${config.seed.toString(16)}: kernel vs adapter`);
    assertPlanMatchesOracle(kernelResult, oracle, `kernel seed 0x${config.seed.toString(16)}`);
    assertPlanMatchesOracle(adapterResult, oracle, `adapter seed 0x${config.seed.toString(16)}`);
    assert.ok(kernelResult.placedCount > 0, 'fixture placed glyphs');
    assert.ok(kernelResult.failedCount > 0, 'fixture exercised overflow/oversize failures');
    // `backend` is non-enumerable: the plan shape stays the canonical 6 keys.
    assert.deepEqual(Object.keys(kernelResult), ['ok', 'pageCount', 'placedCount', 'failedCount', 'glyphs', 'pages']);
  }
});

test('planGlyphAtlas kernel matches the canonical page-surface reference for arbitrary gap (kernel-only parameter)', () => {
  const cases = [
    { pageWidth: 64, pageHeight: 48, padding: 2, gap: 0, maxPages: 1, seed: 0x4051 },
    { pageWidth: 48, pageHeight: 32, padding: 1, gap: 3, maxPages: 1, seed: 0x4052 },
    { pageWidth: 32, pageHeight: 32, padding: 4, gap: 2, maxPages: 1, seed: 0x4053 },
  ];
  const kernel = createAtlasPlanKernel(freshCoreInstance());
  for (const spec of cases) {
    const rng = makeRng(spec.seed);
    const sizes = randomSizes(rng, spec.pageWidth, spec.pageHeight, 150);
    const request = {
      pageWidth: spec.pageWidth,
      pageHeight: spec.pageHeight,
      padding: spec.padding,
      gap: spec.gap,
      maxPages: spec.maxPages,
      glyphs: sizes,
    };
    const kernelResult = planGlyphAtlas(request, { kernel });
    const adapterResult = planGlyphAtlas(request, { kernel: createFontCoreAdapter(freshCoreInstance()) });
    assert.equal(kernelResult.backend, GLYPH_ATLAS_PLAN_BACKEND.KERNEL);
    assert.deepEqual(kernelResult, adapterResult, `gap ${spec.gap}: kernel vs adapter`);

    // Single-page oracle: canonical page-surface shelf allocator with explicit gap.
    const reference = createGlyphPageSurface({
      width: spec.pageWidth,
      height: spec.pageHeight,
      format: 'r8',
      padding: spec.padding,
      gap: spec.gap,
    });
    const fits = (w, h) => spec.padding + w <= spec.pageWidth - spec.padding && spec.padding + h <= spec.pageHeight - spec.padding;
    const singlePageOracle = [];
    for (const [width, height] of sizes) {
      if (width === 0 || height === 0) {
        singlePageOracle.push({ pageIndex: 0, x: 0, y: 0, status: 0 });
        continue;
      }
      if (!fits(width, height)) {
        singlePageOracle.push({ pageIndex: 0, x: 0, y: 0, status: FONT_CORE_ATLAS_PLAN_STATUS.GLYPH_TOO_LARGE });
        continue;
      }
      const spot = reference.alloc(width, height);
      singlePageOracle.push(spot
        ? { pageIndex: 0, x: spot.x, y: spot.y, status: 0 }
        : { pageIndex: 0, x: 0, y: 0, status: FONT_CORE_ATLAS_PLAN_STATUS.MAX_PAGES });
    }
    assertPlanMatchesOracle(
      kernelResult,
      {
        glyphs: singlePageOracle,
        pages: [{ cursorX: reference.shelf.cursorX, cursorY: reference.shelf.cursorY, shelfHeight: reference.shelf.shelfHeight }],
        pageCount: 1,
      },
      `gap ${spec.gap} single-page oracle`,
    );
  }
});

test('planGlyphAtlas edge cases match the oracle (zero-size, oversized padding, exact fit, empty)', () => {
  const kernel = createAtlasPlanKernel(freshCoreInstance());
  const adapter = createFontCoreAdapter(freshCoreInstance());
  const check = (config, sizes, label) => {
    const request = { ...config, gap: config.padding, glyphs: sizes };
    const kernelResult = planGlyphAtlas(request, { kernel });
    const adapterResult = planGlyphAtlas(request, { adapter });
    assert.deepEqual(kernelResult, adapterResult, `${label}: kernel vs adapter`);
    assertPlanMatchesOracle(kernelResult, runJsAtlasOracle(config, sizes), label);
    return kernelResult;
  };

  // Exact fit + shelf-breaker failure on a 1-page atlas.
  check({ pageWidth: 16, pageHeight: 16, padding: 1, maxPages: 1 }, [[14, 14], [14, 1], [1, 1]], 'exact-fit');
  // Zero-size glyphs: first opens the page at (0,0), later ones stay on the
  // last page and never consume shelf space.
  const zero = check({ pageWidth: 16, pageHeight: 16, padding: 1, maxPages: 1 }, [[0, 0], [4, 4], [0, 7], [7, 0], [0, 0]], 'zero-size');
  assert.deepEqual(zero.glyphs.map((g) => [g.x, g.y, g.statusName]), [
    [0, 0, 'placed'],
    [1, 1, 'placed'],
    [0, 0, 'placed'],
    [0, 0, 'placed'],
    [0, 0, 'placed'],
  ]);
  // Padding larger than the page: positive glyphs are glyph-too-large, a
  // zero-size glyph still opens the first page at (0, 0).
  check({ pageWidth: 8, pageHeight: 8, padding: 5, maxPages: 2 }, [[1, 1], [0, 0], [2, 2]], 'oversized padding');
  // Empty request plans zero pages / zero glyphs without staging.
  const empty = planGlyphAtlas({ pageWidth: 16, pageHeight: 16, padding: 1, gap: 1, maxPages: 1, glyphs: [] }, { kernel });
  assert.deepEqual(empty, { ok: true, pageCount: 0, placedCount: 0, failedCount: 0, glyphs: [], pages: [] });
  // Reverse page scan reuses earlier shelf space before opening a page.
  const reverse = check({ pageWidth: 24, pageHeight: 24, padding: 1, maxPages: 2 }, [[20, 16], [20, 12], [2, 2], [20, 1], [1, 1]], 'reverse scan');
  assert.deepEqual(reverse.glyphs.map((g) => [g.pageIndex, g.x, g.y]), [
    [0, 1, 1],
    [1, 1, 1],
    [1, 1, 14],
    [1, 1, 17],
    [1, 22, 17],
  ]);
  // Mixed failure statuses: max-pages then glyph-too-large.
  const mixed = check(
    { pageWidth: 32, pageHeight: 32, padding: 1, maxPages: 2 },
    [[10, 10], [10, 10], [10, 10], [30, 20], [30, 10], [1, 1], [40, 4]],
    'mixed statuses',
  );
  assert.deepEqual(mixed.glyphs.map((g) => [g.pageIndex, g.x, g.y, g.statusName]), [
    [0, 1, 1, 'placed'],
    [0, 12, 1, 'placed'],
    [0, 1, 12, 'placed'],
    [1, 1, 1, 'placed'],
    [0, 0, 0, 'max-pages'],
    [1, 1, 22, 'placed'],
    [0, 0, 0, 'glyph-too-large'],
  ]);
  assert.deepEqual(mixed.pages, [
    { cursorX: 12, cursorY: 12, shelfHeight: 10 },
    { cursorX: 3, cursorY: 22, shelfHeight: 1 },
  ]);
});

// ---------------------------------------------------------------------------
// Adapter fail-closed validation (mock binding)
// ---------------------------------------------------------------------------

test('adapter planAtlas validates requests, enforces the glyph cap and respects dispose', () => {
  const mock = makeAtlasPlanMock({ outputWords: [1, 1, 0, 0, 2, 2, 0, 6, 1, 4] });
  const adapter = createFontCoreAdapter(mock);
  assert.equal(adapter.hasAtlasPlan, true);
  const valid = { pageWidth: 16, pageHeight: 16, padding: 1, gap: 1, maxPages: 1, glyphs: [[4, 4]] };
  assert.deepEqual(adapter.planAtlas(valid), {
    ok: true,
    pageCount: 1,
    placedCount: 1,
    failedCount: 0,
    glyphs: [{ pageIndex: 0, x: 2, y: 2, status: 0, statusName: 'placed', placed: true }],
    pages: [{ cursorX: 6, cursorY: 1, shelfHeight: 4 }],
  });
  // Object-form glyph entries are accepted too.
  const obj = adapter.planAtlas({ pageWidth: 16, pageHeight: 16, padding: 1, gap: 1, maxPages: 1, glyphs: [{ width: 4, height: 4 }] });
  assert.equal(obj.placedCount, 1);

  const invalidCases = [
    null,
    42,
    'plan',
    [],
    new Uint8Array(4),
    { glyphs: [] },
    { pageWidth: 0, pageHeight: 16, glyphs: [] },
    { pageWidth: 16, pageHeight: 0, glyphs: [] },
    { pageWidth: 0x80000000, pageHeight: 16, glyphs: [] },
    { pageWidth: 16.5, pageHeight: 16, glyphs: [] },
    { pageWidth: 16, pageHeight: 16, padding: -1, glyphs: [] },
    { pageWidth: 16, pageHeight: 16, padding: 0x80000000, glyphs: [] },
    { pageWidth: 16, pageHeight: 16, gap: -1, glyphs: [] },
    { pageWidth: 16, pageHeight: 16, maxPages: 0, glyphs: [] },
    { pageWidth: 16, pageHeight: 16, maxPages: 1.5, glyphs: [] },
    { pageWidth: 16, pageHeight: 16, glyphs: 'nope' },
    { pageWidth: 16, pageHeight: 16, glyphs: [{ width: -1, height: 2 }] },
    { pageWidth: 16, pageHeight: 16, glyphs: [[4, 4.5]] },
    { pageWidth: 16, pageHeight: 16, glyphs: [['4', 4]] },
    { pageWidth: 16, pageHeight: 16, glyphs: [null] },
    { pageWidth: 16, pageHeight: 16, glyphs: [[4]] },
  ];
  for (const request of invalidCases) {
    expectAdapterError(() => adapter.planAtlas(request), FONT_CORE_ERROR.INVALID_ARGUMENT);
  }

  // Hostile request getter fails closed as INVALID_ARGUMENT.
  const hostile = { pageHeight: 16, glyphs: [] };
  Object.defineProperty(hostile, 'pageWidth', { get() { throw new Error('hostile width'); } });
  expectAdapterError(() => adapter.planAtlas(hostile), FONT_CORE_ERROR.INVALID_ARGUMENT);

  // Glyph cap is enforced before any export call.
  mock.calls.length = 0;
  expectAdapterError(
    () => adapter.planAtlas({ pageWidth: 16, pageHeight: 16, glyphs: new Array(FONT_CORE_ATLAS_PLAN_ABI.MAX_GLYPHS + 1) }),
    FONT_CORE_ERROR.ATLAS_PLAN_TOO_MANY_GLYPHS,
  );
  assert.deepEqual(mock.calls, []);

  // dispose invalidates planAtlas.
  assert.equal(adapter.dispose(), true);
  expectAdapterError(() => adapter.planAtlas(valid), FONT_CORE_ERROR.DISPOSED);
});

test('adapter planAtlas maps native failures, traps and malformed output to typed errors', () => {
  const valid = { pageWidth: 16, pageHeight: 16, padding: 1, gap: 1, maxPages: 1, glyphs: [[4, 4]] };
  const goodWords = [1, 1, 0, 0, 1, 1, 0, 6, 1, 4];
  const codeCases = [
    [FONT_CORE_ATLAS_PLAN_RETURN.INVALID_PARAMS, FONT_CORE_ERROR.INVALID_ARGUMENT],
    [FONT_CORE_ATLAS_PLAN_RETURN.TOO_MANY_GLYPHS, FONT_CORE_ERROR.ATLAS_PLAN_TOO_MANY_GLYPHS],
    [FONT_CORE_ATLAS_PLAN_RETURN.INPUT_UNAVAILABLE, FONT_CORE_ERROR.ATLAS_PLAN_INPUT_STAGE_FAILED],
    [FONT_CORE_ATLAS_PLAN_RETURN.ALLOCATION, FONT_CORE_ERROR.ATLAS_PLAN_FAILED],
    [-99, FONT_CORE_ERROR.ATLAS_PLAN_FAILED],
  ];
  for (const [nativeCode, expected] of codeCases) {
    const mock = makeAtlasPlanMock({ plan: () => nativeCode, outputWords: goodWords });
    expectAdapterError(() => createFontCoreAdapter(mock).planAtlas(valid), expected, (error) => {
      assert.equal(error.nativeCode, nativeCode);
    });
  }

  const trap = makeAtlasPlanMock({ plan: () => { throw new Error('unreachable'); } });
  expectAdapterError(() => createFontCoreAdapter(trap).planAtlas(valid), FONT_CORE_ERROR.EXPORT_CALL_FAILED);

  const nonInteger = makeAtlasPlanMock({ plan: () => '0' });
  expectAdapterError(() => createFontCoreAdapter(nonInteger).planAtlas(valid), FONT_CORE_ERROR.INVALID_RESULT);

  // Input staging failure: capacity short of the request.
  const shortStage = makeAtlasPlanMock({ ensureCapacity: () => 0 });
  expectAdapterError(() => createFontCoreAdapter(shortStage).planAtlas(valid), FONT_CORE_ERROR.INPUT_CAPACITY_SHORT);

  // Malformed output lengths / headers / glyph statuses.
  const badCases = [
    { outputWords: [] },
    { outputWords: [1, 1] },
    { outputWords: [1, 0, 0, 0, 1, 1, 0, 6, 1, 4] },
    { outputWords: [1, 1, 0] },
    { outputWords: [1, 1, 0, 0, 1, 1, 9, 6, 1, 4] },
    { outputWords: [1, 1, 0, 0, 1, 1, 0, 6, 1, 4, 9] },
  ];
  for (const spec of badCases) {
    const mock = makeAtlasPlanMock(spec);
    expectAdapterError(() => createFontCoreAdapter(mock).planAtlas(valid), FONT_CORE_ERROR.ATLAS_PLAN_INVALID_RESULT);
  }

  const nonIntLen = makeAtlasPlanMock({ outputWords: goodWords, outputLen: () => '10' });
  expectAdapterError(() => createFontCoreAdapter(nonIntLen).planAtlas(valid), FONT_CORE_ERROR.INVALID_RESULT);

  const nonIntPtr = makeAtlasPlanMock({ outputWords: goodWords, outputPtrFn: () => 1.5 });
  expectAdapterError(() => createFontCoreAdapter(nonIntPtr).planAtlas(valid), FONT_CORE_ERROR.INVALID_RESULT);

  const nullPtr = makeAtlasPlanMock({ outputWords: goodWords, outputPtrFn: () => 0 });
  expectAdapterError(() => createFontCoreAdapter(nullPtr).planAtlas(valid), FONT_CORE_ERROR.MEMORY_OUT_OF_BOUNDS);

  const misaligned = makeAtlasPlanMock({ outputWords: goodWords, outputPtrFn: () => 513 });
  expectAdapterError(() => createFontCoreAdapter(misaligned).planAtlas(valid), FONT_CORE_ERROR.MEMORY_ALIGNMENT);

  const outOfBounds = makeAtlasPlanMock({ outputWords: goodWords, outputPtrFn: () => 1020, outputLen: () => 10 });
  expectAdapterError(() => createFontCoreAdapter(outOfBounds).planAtlas(valid), FONT_CORE_ERROR.MEMORY_OUT_OF_BOUNDS);
});

test('partial or hostile atlas-plan export surfaces fail closed with ATLAS_PLAN_UNAVAILABLE', () => {
  const valid = { pageWidth: 16, pageHeight: 16, padding: 1, gap: 1, maxPages: 1, glyphs: [[4, 4]] };
  for (const omitted of FONT_CORE_ATLAS_PLAN_FUNCTIONS) {
    const mock = makeAtlasPlanMock({ omit: [omitted], outputWords: [1, 1, 0, 0, 1, 1, 0, 6, 1, 4] });
    const adapter = createFontCoreAdapter(mock);
    assert.equal(adapter.hasAtlasPlan, false, `omitting ${omitted}`);
    assert.deepEqual([...adapter.atlasPlanMissing], [omitted]);
    expectAdapterError(() => adapter.planAtlas(valid), FONT_CORE_ERROR.ATLAS_PLAN_UNAVAILABLE, (error) => {
      assert.deepEqual([...error.missing], [omitted]);
    });
    expectPlanUnavailable(() => planGlyphAtlas(valid, { exports: mock.exports }));
    expectPlanUnavailable(() => planGlyphAtlas(valid, { adapter }));
    assert.equal(detectAtlasPlanKernel(mock.exports), null);
  }

  // Hostile getter on an optional export degrades to "unavailable" instead of
  // failing adapter construction (the required surface is still intact).
  const hostile = makeAtlasPlanMock();
  Object.defineProperty(hostile.exports, 'fs_atlas_plan_output_len', {
    get() { throw new Error('hostile optional getter'); },
  });
  const adapter = createFontCoreAdapter(hostile);
  assert.equal(adapter.hasAtlasPlan, false);
  assert.deepEqual([...adapter.atlasPlanMissing], ['fs_atlas_plan_output_len']);
  expectAdapterError(() => adapter.planAtlas(valid), FONT_CORE_ERROR.ATLAS_PLAN_UNAVAILABLE);
});

// ---------------------------------------------------------------------------
// glyph-atlas planGlyphAtlas / createGlyphAtlas wiring fail-closed paths
// ---------------------------------------------------------------------------

test('planGlyphAtlas rejects malformed requests, kernels and kernel results fail-closed', () => {
  const valid = { pageWidth: 16, pageHeight: 16, padding: 1, gap: 1, maxPages: 1, glyphs: [[4, 4]] };
  const invalidRequests = [
    null,
    undefined,
    42,
    'plan',
    [],
    { glyphs: [] },
    { pageWidth: 0, pageHeight: 16, glyphs: [] },
    { pageWidth: 16, pageHeight: 16.5, glyphs: [] },
    { pageWidth: 16, pageHeight: 16, padding: -1, glyphs: [] },
    { pageWidth: 16, pageHeight: 16, padding: 0x80000000, glyphs: [] },
    { pageWidth: 16, pageHeight: 16, maxPages: 0, glyphs: [] },
    { pageWidth: 16, pageHeight: 16, glyphs: 'nope' },
    { pageWidth: 16, pageHeight: 16, glyphs: [{ width: -1, height: 2 }] },
    { pageWidth: 16, pageHeight: 16, glyphs: [[4, 4.5]] },
    { pageWidth: 16, pageHeight: 16, glyphs: [null] },
  ];
  for (const request of invalidRequests) {
    assert.throws(() => planGlyphAtlas(request), (error) => error instanceof TypeError || error instanceof RangeError);
  }

  // Glyph cap is enforced before any kernel call.
  let kernelCalls = 0;
  const countingKernel = { plan: () => { kernelCalls += 1; return { ok: true }; } };
  assert.throws(
    () => planGlyphAtlas(
      { pageWidth: 16, pageHeight: 16, glyphs: new Array(FONT_CORE_ATLAS_PLAN_ABI.MAX_GLYPHS + 1) },
      { kernel: countingKernel },
    ),
    RangeError,
  );
  assert.equal(kernelCalls, 0);

  // Explicitly injected kernel must be a valid kernel surface (typed fail-closed error).
  for (const bad of [{}, { plan: 1 }, 'kernel', 42]) {
    assert.throws(() => planGlyphAtlas(valid, { kernel: bad }), FontCoreAdapterError);
  }

  // Function kernels are accepted.
  const fnKernel = (request) => ({
    ok: true,
    pageCount: 1,
    placedCount: request.glyphs.length,
    failedCount: 0,
    glyphs: request.glyphs.map(() => ({ pageIndex: 0, x: 1, y: 1, status: 0 })),
    pages: [{ cursorX: 6, cursorY: 1, shelfHeight: 4 }],
  });
  const viaFn = planGlyphAtlas(valid, { kernel: fnKernel });
  assert.equal(viaFn.backend, GLYPH_ATLAS_PLAN_BACKEND.KERNEL);
  assert.equal(viaFn.glyphs[0].statusName, 'placed');
  assert.equal(viaFn.glyphs[0].placed, true);

  // Malformed kernel results fail closed.
  const badResults = [
    null,
    {},
    { ok: false },
    { ok: true, pageCount: 1, placedCount: 0, failedCount: 0, glyphs: [], pages: [] },
    { ok: true, pageCount: 1, placedCount: 1, failedCount: 1, glyphs: [], pages: [] },
    { ok: true, pageCount: 1, placedCount: 1, failedCount: 0, glyphs: [], pages: [] },
    { ok: true, pageCount: 0, placedCount: 1, failedCount: 0, glyphs: [{ pageIndex: 0, x: 1, y: 1, status: 0 }], pages: [] },
    { ok: true, pageCount: 1, placedCount: 1, failedCount: 0, glyphs: [{ pageIndex: 0, x: 1, y: 1, status: 9 }], pages: [{ cursorX: 6, cursorY: 1, shelfHeight: 4 }] },
    { ok: true, pageCount: 1, placedCount: 1, failedCount: 0, glyphs: [{ pageIndex: 0, x: -1, y: 1, status: 0 }], pages: [{ cursorX: 6, cursorY: 1, shelfHeight: 4 }] },
    { ok: true, pageCount: 1, placedCount: 1, failedCount: 0, glyphs: [{ pageIndex: 0, x: 1, y: 1, status: 0 }], pages: [{ cursorX: 6, cursorY: 1 }] },
  ];
  for (const result of badResults) {
    assert.throws(() => planGlyphAtlas(valid, { kernel: () => result }), RangeError);
  }
});

test('createGlyphAtlas planGlyphs requires the Rust kernel and fails closed without one', () => {
  const profileAdapter = createFontCoreAdapter(freshCoreInstance());
  const defaultAdapter = createFontCoreAdapter(coreWithoutAtlasPlan());

  const sizes = [[10, 10], [10, 10], [10, 10], [30, 20], [30, 10], [1, 1], [0, 0], [40, 4]];
  const config = { maxWidth: 32, maxHeight: 32, padding: 1, maxPages: 2 };
  const oracle = runJsAtlasOracle({ pageWidth: 32, pageHeight: 32, padding: 1, maxPages: 2 }, sizes);

  // Default atlas with no provider bound: planGlyphs fails closed, never runs JS shelf packing.
  const initialProvider = getAtlasPlanKernelProvider();
  let plainPlan;
  try {
    setAtlasPlanKernelProvider(null);
    const plain = createGlyphAtlas(config);
    assert.equal(plain.hasAtlasPlanKernel, false);
    expectPlanUnavailable(() => plain.planGlyphs(sizes));
    assert.equal(plain.pageCount, 0, 'failed planGlyphs does not mutate the atlas');
    assert.equal(plain.size, 0);
    assert.throws(() => plain.planGlyphs('nope'), TypeError);
    assert.throws(() => plain.planGlyphs([[4, 4.5]]), RangeError);
  } finally {
    setAtlasPlanKernelProvider(initialProvider);
  }

  // Kernel-injected atlas routes planGlyphs to the Rust planner.
  const withKernel = createGlyphAtlas({ ...config, kernel: createAtlasPlanKernel(freshCoreInstance()) });
  assert.equal(withKernel.hasAtlasPlanKernel, true);
  const kernelPlan = withKernel.planGlyphs(sizes);
  assert.equal(kernelPlan.backend, GLYPH_ATLAS_PLAN_BACKEND.KERNEL);
  assertPlanMatchesOracle(kernelPlan, oracle, 'kernel atlas planGlyphs');
  assert.equal(withKernel.pageCount, 0, 'planGlyphs does not mutate the atlas');
  assert.equal(withKernel.size, 0);
  plainPlan = kernelPlan;

  // Adapter injection requires hasAtlasPlan === true; otherwise fail closed at planGlyphs.
  const withAdapter = createGlyphAtlas({ ...config, adapter: profileAdapter });
  assert.equal(withAdapter.hasAtlasPlanKernel, true);
  assert.equal(withAdapter.planGlyphs(sizes).backend, GLYPH_ATLAS_PLAN_BACKEND.KERNEL);
  const withDefaultAdapter = createGlyphAtlas({ ...config, adapter: defaultAdapter });
  assert.equal(withDefaultAdapter.hasAtlasPlanKernel, false);
  expectPlanUnavailable(() => withDefaultAdapter.planGlyphs(sizes));
  assert.throws(() => withDefaultAdapter.planGlyphs('nope'), TypeError);
  assert.throws(() => withDefaultAdapter.planGlyphs([[4, 4.5]]), RangeError);
  assert.deepEqual(plainPlan, kernelPlan);

  // Explicit kernel: null never opts into JS fallback: planGlyphs fails closed.
  const nullKernelAtlas = createGlyphAtlas({ ...config, kernel: null });
  assert.equal(nullKernelAtlas.hasAtlasPlanKernel, false);
  expectPlanUnavailable(() => nullKernelAtlas.planGlyphs(sizes));

  // The stateful addGlyph storage path is unchanged.
  const live = createGlyphAtlas({ ...config, kernel: createAtlasPlanKernel(freshCoreInstance()) });
  const first = live.addGlyph({ key: 'a', width: 10, height: 10 });
  assert.equal(first.pageIndex, 0);
  assert.equal(first.x, 1);
  assert.equal(first.y, 1);
  assert.equal(live.pageCount, 1);
  assert.equal(live.size, 1);
});

test('glyph-atlas and adapter expose the optional atlas-plan ABI constants', () => {
  assert.deepEqual([...FONT_CORE_ATLAS_PLAN_FUNCTIONS], ['fs_atlas_plan', 'fs_atlas_plan_output_ptr', 'fs_atlas_plan_output_len']);
  assert.equal(FONT_CORE_ATLAS_PLAN_ABI.FEATURE, 'atlas-plan');
  assert.equal(FONT_CORE_ATLAS_PLAN_ABI.HEADER_WORDS, 3);
  assert.equal(FONT_CORE_ATLAS_PLAN_ABI.GLYPH_WORDS, 4);
  assert.equal(FONT_CORE_ATLAS_PLAN_ABI.PAGE_WORDS, 3);
  assert.equal(FONT_CORE_ATLAS_PLAN_ABI.REQUEST_BYTES_PER_GLYPH, 8);
  assert.equal(FONT_CORE_ATLAS_PLAN_ABI.MAX_GLYPHS, 1 << 18);
  assert.equal(FONT_CORE_ATLAS_PLAN_STATUS.PLACED, 0);
  assert.equal(FONT_CORE_ATLAS_PLAN_STATUS.GLYPH_TOO_LARGE, 1);
  assert.equal(FONT_CORE_ATLAS_PLAN_STATUS.MAX_PAGES, 2);
  assert.equal(FONT_CORE_ATLAS_PLAN_RETURN.OK, 0);
  assert.equal(FONT_CORE_ATLAS_PLAN_RETURN.INVALID_PARAMS, -1);
  assert.equal(FONT_CORE_ATLAS_PLAN_RETURN.TOO_MANY_GLYPHS, -2);
  assert.equal(FONT_CORE_ATLAS_PLAN_RETURN.INPUT_UNAVAILABLE, -3);
  assert.equal(FONT_CORE_ATLAS_PLAN_RETURN.ALLOCATION, -4);
  assert.equal(GLYPH_ATLAS_PLAN_BACKEND.KERNEL, 'kernel');
  assert.equal(GLYPH_ATLAS_PLAN_BACKEND.JS, 'js');
  assert.equal(FONT_CORE_ERROR.ATLAS_PLAN_UNAVAILABLE, 'ATLAS_PLAN_UNAVAILABLE');
  assert.equal(FONT_CORE_ERROR.ATLAS_PLAN_TOO_MANY_GLYPHS, 'ATLAS_PLAN_TOO_MANY_GLYPHS');
  assert.equal(FONT_CORE_ERROR.ATLAS_PLAN_INPUT_STAGE_FAILED, 'ATLAS_PLAN_INPUT_STAGE_FAILED');
  assert.equal(FONT_CORE_ERROR.ATLAS_PLAN_FAILED, 'ATLAS_PLAN_FAILED');
  assert.equal(FONT_CORE_ERROR.ATLAS_PLAN_INVALID_RESULT, 'ATLAS_PLAN_INVALID_RESULT');
  // The unified core carries the 3 atlas-plan exports over a reduced core
  // surface that omits them.
  const coreNames = WebAssembly.Module.exports(CORE_MODULE).map((e) => e.name).sort();
  const reducedNames = Object.keys(coreWithoutAtlasPlan().exports).sort();
  assert.deepEqual(coreNames, [...reducedNames, 'fs_atlas_plan', 'fs_atlas_plan_output_len', 'fs_atlas_plan_output_ptr'].sort());
  assert.equal(ATLAS_PLAN_ERROR.MISSING_EXPORTS, 'ATLAS_PLAN_MISSING_EXPORTS');
});
