// M536 / ADR-037: module-level atlas-plan kernel default provider wiring.
//
// The committed unified core (`crates/audit-core/dist/audit_core.wasm`)
// carries the `fs_atlas_plan` / `fs_atlas_plan_output_ptr` /
// `fs_atlas_plan_output_len` exports. This suite pins:
//   1. `setAtlasPlanKernelProvider` binds a core binding for standalone
//      `planGlyphAtlas` calls: the plan routes through the Rust kernel
//      (`backend === 'kernel'`, spy count > 0) and placements are in-bounds,
//      non-overlapping and complete;
//   2. the unbound path (provider null or returning null) and explicit
//      `options.kernel: null` fail closed with `FontCoreAdapterError` code
//      `ATLAS_PLAN_UNAVAILABLE` (never JS shelf packing);
//   3. an explicit kernel option wins over the provider;
//   4. an invalid or throwing provider source fails closed with
//      `FontCoreAdapterError` (`ATLAS_PLAN_UNAVAILABLE`), no JS fallback;
//   5. `createAssemblyFontEngine` binds the provider from its own unified-core
//      exports for its lifetime and restores the previous provider on dispose()
//      (LIFO-safe for nested engines); when its core has no atlas-plan surface
//      the provider is left untouched and `planGlyphs` fails closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  GLYPH_ATLAS_PLAN_BACKEND,
  createGlyphAtlas,
  detectAtlasPlanKernel,
  getAtlasPlanKernelProvider,
  planGlyphAtlas,
  setAtlasPlanKernelProvider,
} from '../../src/air-font/glyph-atlas.mjs';
import { FontCoreAdapterError, FONT_CORE_ERROR } from '../../src/air-font/font-core-adapter.mjs';
import { createAssemblyFontEngine } from '../../src/air-assembly/font-engine.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const FAF1_FIXTURE_URL = new URL(
  '../../crates/audit-layout-kernel/tests/fixtures/text_layout_v1_font.faf1',
  import.meta.url,
);
const CORE_BYTES = new Uint8Array(readFileSync(CORE_WASM_URL));
const FAF1_BYTES = new Uint8Array(readFileSync(FAF1_FIXTURE_URL));
const CORE_MODULE = new WebAssembly.Module(CORE_BYTES);

const INITIAL_PROVIDER = getAtlasPlanKernelProvider();

test.afterEach(() => {
  setAtlasPlanKernelProvider(INITIAL_PROVIDER);
});

function instantiateCore() {
  return new WebAssembly.Instance(CORE_MODULE, {}).exports;
}

// ABI-5 unified-core exports table with the three additive atlas-plan exports
// removed: models a core binding that carries the 15 required fs_* exports but
// no fs_atlas_plan* surface.
function coreExportsWithoutAtlasPlan() {
  const core = instantiateCore();
  const out = {};
  for (const key of Object.keys(core)) {
    if (key === 'fs_atlas_plan' || key === 'fs_atlas_plan_output_ptr' || key === 'fs_atlas_plan_output_len') continue;
    out[key] = core[key];
  }
  out.memory = core.memory;
  return out;
}

// Wraps the real dist exports so every `fs_atlas_plan` call is counted while
// the underlying kernel still runs against the shared core memory.
function spyAtlasPlanExports(exports) {
  const counts = { plan: 0, outputPtr: 0, outputLen: 0 };
  const spied = {};
  for (const key of Object.keys(exports)) {
    if (key === 'memory') continue;
    const value = exports[key];
    if (key === 'fs_atlas_plan') {
      spied[key] = (...args) => {
        counts.plan += 1;
        return value(...args);
      };
    } else if (key === 'fs_atlas_plan_output_ptr') {
      spied[key] = (...args) => {
        counts.outputPtr += 1;
        return value(...args);
      };
    } else if (key === 'fs_atlas_plan_output_len') {
      spied[key] = (...args) => {
        counts.outputLen += 1;
        return value(...args);
      };
    } else {
      spied[key] = value;
    }
  }
  spied.memory = exports.memory;
  return { exports: spied, counts };
}

function realisticSizes() {
  // 24 glyphs of varied sizes (tall, wide, square, tiny, and two oversized).
  const sizes = [];
  for (let i = 0; i < 24; i += 1) {
    const width = 3 + ((i * 5) % 11);
    const height = 3 + ((i * 7) % 9);
    sizes.push([width, height]);
  }
  sizes.push([70, 10]); // glyph-too-large for a 64x64 page with padding 1
  sizes.push([6, 6]);
  return sizes;
}

function requestFor(sizes) {
  return {
    pageWidth: 64,
    pageHeight: 64,
    padding: 1,
    gap: 1,
    maxPages: 4,
    glyphs: sizes,
  };
}

// Verifies the canonical plan invariants against the request: every glyph has
// a record, placed glyphs are inside the page bounds with padding, pairwise
// non-overlapping, and the counts add up.
function assertPlanInvariants(plan, sizes, { pageWidth, pageHeight, padding }) {
  assert.equal(plan.ok, true);
  assert.equal(plan.pageCount, plan.pages.length);
  assert.equal(plan.glyphs.length, sizes.length);
  assert.equal(plan.placedCount + plan.failedCount, sizes.length);
  assert.deepEqual(
    Object.keys(plan),
    ['ok', 'pageCount', 'placedCount', 'failedCount', 'glyphs', 'pages'],
    'backend stays a non-enumerable property on the canonical 6-key plan',
  );
  const rectsByPage = new Map();
  let placed = 0;
  for (let i = 0; i < sizes.length; i += 1) {
    const g = plan.glyphs[i];
    const [w, h] = sizes[i];
    assert.ok(Number.isInteger(g.pageIndex) && g.pageIndex >= 0, `glyph ${i}: pageIndex`);
    assert.equal(typeof g.statusName, 'string', `glyph ${i}: statusName`);
    assert.equal(g.placed, g.status === 0, `glyph ${i}: placed mirrors status`);
    if (!g.placed) continue;
    placed += 1;
    assert.ok(g.pageIndex < plan.pageCount, `glyph ${i}: pageIndex in range`);
    assert.ok(g.x >= padding && g.y >= padding, `glyph ${i}: padding origin`);
    assert.ok(g.x + w <= pageWidth - padding, `glyph ${i}: right padding`);
    assert.ok(g.y + h <= pageHeight - padding, `glyph ${i}: bottom padding`);
    if (!rectsByPage.has(g.pageIndex)) rectsByPage.set(g.pageIndex, []);
    rectsByPage.get(g.pageIndex).push({ index: i, x: g.x, y: g.y, w, h });
  }
  assert.equal(placed, plan.placedCount, 'placed count matches placed glyph records');
  for (const [pageIndex, rects] of rectsByPage) {
    for (let a = 0; a < rects.length; a += 1) {
      for (let b = a + 1; b < rects.length; b += 1) {
        const ra = rects[a];
        const rb = rects[b];
        const overlap = ra.x < rb.x + rb.w && rb.x < ra.x + ra.w
          && ra.y < rb.y + rb.h && rb.y < ra.y + ra.h;
        assert.equal(
          overlap,
          false,
          `page ${pageIndex}: glyph ${ra.index} and ${rb.index} must not overlap`,
        );
      }
    }
  }
}

test('M536 dist core exports the fs_atlas_plan* surface', () => {
  const exports = instantiateCore();
  assert.equal(typeof exports.fs_atlas_plan, 'function');
  assert.equal(typeof exports.fs_atlas_plan_output_ptr, 'function');
  assert.equal(typeof exports.fs_atlas_plan_output_len, 'function');
  assert.equal(typeof exports.fs_input_ensure_capacity, 'function');
});

function expectAtlasPlanUnavailable(fn, pattern) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof FontCoreAdapterError, `expected FontCoreAdapterError, got ${error && error.name}`);
    assert.equal(error.code, FONT_CORE_ERROR.ATLAS_PLAN_UNAVAILABLE);
    assert.equal(error.errorCode, FONT_CORE_ERROR.ATLAS_PLAN_UNAVAILABLE);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

test('M536 provider-bound planGlyphAtlas runs the fs_atlas_plan kernel and unbound calls fail closed', () => {
  const sizes = realisticSizes();
  const request = requestFor(sizes);
  setAtlasPlanKernelProvider(null);

  expectAtlasPlanUnavailable(() => planGlyphAtlas(request), /no module provider or explicit kernel/);

  const core = instantiateCore();
  const { exports: spied, counts } = spyAtlasPlanExports(core);
  const binding = { exports: spied, memory: core.memory };
  const installed = setAtlasPlanKernelProvider(() => binding);
  assert.equal(typeof installed, 'function', 'setAtlasPlanKernelProvider returns the stored provider');
  assert.equal(getAtlasPlanKernelProvider(), installed, 'getter returns the exact stored provider');

  const bound = planGlyphAtlas(request);
  assert.equal(bound.backend, GLYPH_ATLAS_PLAN_BACKEND.KERNEL, 'provider-bound planGlyphAtlas uses the kernel');
  assert.ok(counts.plan > 0, 'fs_atlas_plan was invoked');
  assert.ok(counts.outputPtr > 0, 'fs_atlas_plan_output_ptr was invoked');
  assert.ok(counts.outputLen > 0, 'fs_atlas_plan_output_len was invoked');
  assertPlanInvariants(bound, sizes, request);
  assert.ok(bound.placedCount > 0, 'kernel placed glyphs');
  assert.ok(bound.failedCount > 0, 'kernel exercised the oversized glyph failure');
  assert.equal(Object.prototype.propertyIsEnumerable.call(bound, 'backend'), false);
});

test('M536 unbound provider and explicit options.kernel: null fail closed with ATLAS_PLAN_UNAVAILABLE', () => {
  const sizes = realisticSizes();
  const request = requestFor(sizes);
  setAtlasPlanKernelProvider(null);

  expectAtlasPlanUnavailable(() => planGlyphAtlas(request));

  const core = instantiateCore();
  const { exports: spied, counts } = spyAtlasPlanExports(core);
  setAtlasPlanKernelProvider({ exports: spied, memory: core.memory });

  expectAtlasPlanUnavailable(() => planGlyphAtlas(request, { kernel: null }), /options\.kernel is null/);
  assert.equal(counts.plan, 0, 'fs_atlas_plan is never called when kernel: null is passed');

  // Explicit non-null kernel options still win over the provider.
  const explicitPlan = planGlyphAtlas(request, { kernel: () => ({
    ok: true,
    pageCount: 0,
    placedCount: 0,
    failedCount: sizes.length,
    glyphs: sizes.map(() => ({ pageIndex: 0, x: 0, y: 0, status: 2 })),
    pages: [],
  }) });
  assert.equal(explicitPlan.backend, GLYPH_ATLAS_PLAN_BACKEND.KERNEL, 'explicit kernel option wins');
  assert.equal(counts.plan, 0, 'provider kernel was not used for the explicit override');
});

test('M536 invalid provider sources fail closed with FontCoreAdapterError (no silent JS fallback)', () => {
  const request = requestFor(realisticSizes());

  setAtlasPlanKernelProvider(() => ({ foo: 1 }));
  expectAtlasPlanUnavailable(() => planGlyphAtlas(request), /provider returned an invalid source/);

  setAtlasPlanKernelProvider(() => ({ exports: { fs_atlas_plan: () => 0 }, memory: { buffer: new ArrayBuffer(64) } }));
  expectAtlasPlanUnavailable(() => planGlyphAtlas(request), /missing atlas-plan exports/);

  setAtlasPlanKernelProvider(() => { throw new Error('boom'); });
  assert.throws(
    () => planGlyphAtlas(request),
    (error) => error instanceof FontCoreAdapterError
      && error.code === FONT_CORE_ERROR.ATLAS_PLAN_UNAVAILABLE
      && /provider threw/.test(error.message)
      && error.cause instanceof Error
      && error.cause.message === 'boom',
    'throwing provider fails closed with cause preserved',
  );

  setAtlasPlanKernelProvider(() => null);
  expectAtlasPlanUnavailable(() => planGlyphAtlas(request), /provider returned no kernel/);

  assert.throws(() => setAtlasPlanKernelProvider(42), TypeError);
  assert.throws(() => setAtlasPlanKernelProvider('core'), TypeError);
});

test('M536 explicit kernel sources fail closed when they lack fs_atlas_plan (ABI-5 core without the surface)', () => {
  const shaperExports = coreExportsWithoutAtlasPlan();
  const request = requestFor(realisticSizes());

  expectAtlasPlanUnavailable(
    () => planGlyphAtlas(request, { kernel: { exports: shaperExports, memory: shaperExports.memory } }),
    /options\.kernel is not an atlas-plan kernel/,
  );
  expectAtlasPlanUnavailable(
    () => planGlyphAtlas(request, { exports: shaperExports }),
    /lacks the required fs_atlas_plan surface/,
  );

  assert.equal(detectAtlasPlanKernel({ exports: shaperExports, memory: shaperExports.memory }), null);
  assert.throws(
    () => detectAtlasPlanKernel({ exports: instantiateCore(), memory: {} }),
    (error) => error && error.code === 'ATLAS_PLAN_MEMORY_INVALID',
    'broken kernel binding is not swallowed into null',
  );
});

test('M536 createGlyphAtlas binds the provider kernel when created without an explicit option', () => {
  const sizes = realisticSizes();
  const core = instantiateCore();
  const { exports: spied, counts } = spyAtlasPlanExports(core);
  setAtlasPlanKernelProvider({ exports: spied, memory: core.memory });

  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1, maxPages: 4 });
  assert.equal(atlas.hasAtlasPlanKernel, true, 'atlas resolved the provider kernel');
  const plan = atlas.planGlyphs(sizes);
  assert.equal(plan.backend, GLYPH_ATLAS_PLAN_BACKEND.KERNEL);
  assert.ok(counts.plan > 0, 'fs_atlas_plan was invoked through atlas.planGlyphs');
  assertPlanInvariants(plan, sizes, { pageWidth: 64, pageHeight: 64, padding: 1 });
  assert.equal(atlas.pageCount, 0, 'planGlyphs never mutates the atlas');
  assert.equal(atlas.size, 0);
});

test('M536 fontEngine binds the atlas-plan provider from its unified core and restores it on dispose (LIFO)', () => {
  const core = instantiateCore();
  const { exports: spied, counts } = spyAtlasPlanExports(core);
  spied.memory = core.memory;
  const sentinel = () => null;
  setAtlasPlanKernelProvider(sentinel);

  const engine = createAssemblyFontEngine({
    shaperExports: spied,
    fontAsset: FAF1_BYTES,
    fontFamily: 'FixtureSans',
    defaultFontSizePx: 16,
  });
  const installed = getAtlasPlanKernelProvider();
  try {
    assert.notEqual(installed, sentinel, 'font engine installed its own provider');
    assert.equal(typeof installed, 'function');
    assert.equal(engine.atlas.hasAtlasPlanKernel, true, 'engine atlas uses the atlas-plan kernel');

    const sizes = realisticSizes();
    const standalone = planGlyphAtlas(requestFor(sizes));
    assert.equal(standalone.backend, GLYPH_ATLAS_PLAN_BACKEND.KERNEL, 'standalone planGlyphAtlas uses the bound kernel');
    assert.ok(counts.plan > 0, 'fs_atlas_plan was invoked by the standalone call');

    const viaAtlas = engine.atlas.planGlyphs(sizes);
    assert.equal(viaAtlas.backend, GLYPH_ATLAS_PLAN_BACKEND.KERNEL);
    assertPlanInvariants(viaAtlas, sizes, {
      pageWidth: engine.atlas.maxWidth,
      pageHeight: engine.atlas.maxHeight,
      padding: engine.atlas.padding,
    });

    // Nested engine installs its own provider; disposing it restores the outer.
    const inner = createAssemblyFontEngine({
      shaperExports: spied,
      fontAsset: FAF1_BYTES,
      fontFamily: 'FixtureSans',
      defaultFontSizePx: 16,
    });
    const innerInstalled = getAtlasPlanKernelProvider();
    assert.notEqual(innerInstalled, installed, 'inner engine installs a distinct provider');
    inner.dispose();
    assert.equal(getAtlasPlanKernelProvider(), installed, 'inner dispose restores the outer provider');
  } finally {
    engine.dispose();
  }
  assert.equal(getAtlasPlanKernelProvider(), sentinel, 'dispose restores the previous provider');
});

test('M536 fontEngine leaves the provider untouched for a core without fs_atlas_plan and honours atlasPlanKernel: null', () => {
  const sentinel = () => null;
  setAtlasPlanKernelProvider(sentinel);

  // ABI-5 core without the atlas-plan surface: no fs_atlas_plan*, engine provider
  // stays untouched and planning fails closed with ATLAS_PLAN_UNAVAILABLE.
  const shaperExports = coreExportsWithoutAtlasPlan();
  const plain = createAssemblyFontEngine({ shaperExports, fontFamily: 'TestSans' });
  try {
    assert.equal(getAtlasPlanKernelProvider(), sentinel, 'provider untouched when the core has no atlas-plan surface');
    assert.equal(plain.atlas.hasAtlasPlanKernel, false);
    expectAtlasPlanUnavailable(() => plain.atlas.planGlyphs(realisticSizes()));
  } finally {
    plain.dispose();
  }
  assert.equal(getAtlasPlanKernelProvider(), sentinel);

  // dist core with explicit atlasPlanKernel: null: construction leaves the
  // module provider untouched and atlas binding disabled, while planGlyphs
  // fails closed with ATLAS_PLAN_UNAVAILABLE (0 fs_atlas_plan calls, no JS path).
  const core = instantiateCore();
  const { exports: spied, counts } = spyAtlasPlanExports(core);
  spied.memory = core.memory;
  const disabled = createAssemblyFontEngine({
    shaperExports: spied,
    fontAsset: FAF1_BYTES,
    fontFamily: 'FixtureSans',
    defaultFontSizePx: 16,
    atlasPlanKernel: null,
  });
  try {
    assert.equal(getAtlasPlanKernelProvider(), sentinel, 'explicit null leaves the module provider untouched');
    assert.equal(disabled.atlas.hasAtlasPlanKernel, false, 'atlas kernel is not bound');
    expectAtlasPlanUnavailable(() => disabled.atlas.planGlyphs(realisticSizes()));
    assert.equal(counts.plan, 0, 'fs_atlas_plan never called');
  } finally {
    disabled.dispose();
  }
  assert.equal(getAtlasPlanKernelProvider(), sentinel);
});
