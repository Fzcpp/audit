import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  GLYPH_ATLAS_PLAN_BACKEND,
  createGlyphAtlas,
  getAtlasPlanKernelProvider,
  planGlyphAtlas,
  setAtlasPlanKernelProvider,
} from '../../src/air-font/glyph-atlas.mjs';
import {
  FONT_CORE_ERROR,
  FontCoreAdapterError,
  createFontCoreAdapter,
} from '../../src/air-font/font-core-adapter.mjs';

const BASE_SHA = 'd0e1246cb677a628ceeb5e79377a452792691ac0';
const SOURCE_URL = new URL('../../src/air-font/glyph-atlas.mjs', import.meta.url);
const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const INITIAL_PROVIDER = getAtlasPlanKernelProvider();

const REQUEST = Object.freeze({
  pageWidth: 32,
  pageHeight: 32,
  padding: 1,
  gap: 1,
  maxPages: 2,
  glyphs: Object.freeze([[8, 8], [8, 8], [10, 6], [30, 30]]),
});

function cloneRequest() {
  return { ...REQUEST, glyphs: REQUEST.glyphs.map((g) => g.slice()) };
}

function makeStubKernel(response, calls) {
  return (request) => {
    calls.push(request);
    return typeof response === 'function' ? response(request) : response;
  };
}

function canonicalOnePageFixture() {
  return {
    ok: true,
    pageCount: 1,
    placedCount: 2,
    failedCount: 0,
    glyphs: [
      { pageIndex: 0, x: 1, y: 1, status: 0, extraIgnored: true },
      { pageIndex: 0, x: 11, y: 1, status: 0 },
    ],
    pages: [{ cursorX: 21, cursorY: 1, shelfHeight: 8, extraIgnored: true }],
  };
}

function assertUnavailable(fn) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof FontCoreAdapterError, `expected FontCoreAdapterError, got ${caught && caught.constructor && caught.constructor.name}`);
  assert.equal(caught.code, FONT_CORE_ERROR.ATLAS_PLAN_UNAVAILABLE);
  assert.equal(caught.errorCode, FONT_CORE_ERROR.ATLAS_PLAN_UNAVAILABLE);
  return caught;
}

function namedTest(name, fn) {
  test(name, (t) => {
    console.log(`[M1153] ${name}`);
    return fn(t);
  });
}

function coreWithoutPlanExports() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_URL))), {});
  const exportsTable = {};
  for (const key of Object.keys(instance.exports)) {
    if (key === 'fs_atlas_plan' || key === 'fs_atlas_plan_output_ptr' || key === 'fs_atlas_plan_output_len') continue;
    exportsTable[key] = instance.exports[key];
  }
  return { exports: exportsTable, memory: instance.exports.memory };
}

namedTest('source hygiene LF/no node:/no eval and GLYPH_ATLAS_PLAN_BACKEND export shape preserved', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.notEqual(BASE_SHA, 'HEAD');
  const current = readFileSync(SOURCE_URL, 'utf8');
  assert.equal(current.includes('\r'), false, 'source stays LF');
  assert.equal(/from\s+['"]node:/.test(current), false, 'src has no node: imports');
  assert.equal(/\beval\s*\(/.test(current), false, 'src has no eval');
  assert.equal(/new\s+Function\s*\(/.test(current), false, 'src has no new Function');
  assert.deepEqual(GLYPH_ATLAS_PLAN_BACKEND, { KERNEL: 'kernel', JS: 'js' });
  assert.equal(Object.isFrozen(GLYPH_ATLAS_PLAN_BACKEND), true);
  assert.equal(planGlyphAtlas.length, 1);
  assert.equal(createGlyphAtlas.length, 0);
});

namedTest('planGlyphAtlas normalizes request defaults, passes only normalized fields to kernel and stamps kernel backend', () => {
  const calls = [];
  const plan = planGlyphAtlas(
    {
      pageWidth: 32,
      pageHeight: 16,
      glyphs: [{ width: 4, height: 5 }, [6, 7]],
    },
    { kernel: makeStubKernel(canonicalOnePageFixture(), calls) },
  );
  assert.equal(calls.length, 1, 'kernel planner called exactly once');
  assert.deepEqual(calls[0], {
    pageWidth: 32,
    pageHeight: 16,
    padding: 0,
    gap: 0,
    maxPages: 1,
    glyphs: [[4, 5], [6, 7]],
  }, 'defaults padding=0, gap=padding, maxPages=1 and tuple glyph conversion');
  assert.equal(plan.backend, GLYPH_ATLAS_PLAN_BACKEND.KERNEL);
  assert.equal(Object.prototype.propertyIsEnumerable.call(plan, 'backend'), false);
  assert.deepEqual(plan, {
    ok: true,
    pageCount: 1,
    placedCount: 2,
    failedCount: 0,
    glyphs: [
      { pageIndex: 0, x: 1, y: 1, status: 0, statusName: 'placed', placed: true },
      { pageIndex: 0, x: 11, y: 1, status: 0, statusName: 'placed', placed: true },
    ],
    pages: [{ cursorX: 21, cursorY: 1, shelfHeight: 8 }],
  }, 'canonical plan strips unknown fields and maps status names');
});

namedTest('mutation negatives: corrupt kernel outputs (bad counts, page overflow, malformed records) and invalid requests throw typed errors', () => {
  const corruptOutputs = [
    { ...canonicalOnePageFixture(), ok: false },
    { ...canonicalOnePageFixture(), placedCount: 1 },
    { ...canonicalOnePageFixture(), pageCount: 2 },
    { ...canonicalOnePageFixture(), pages: [] },
    { ...canonicalOnePageFixture(), glyphs: [{ pageIndex: 5, x: 1, y: 1, status: 0 }, canonicalOnePageFixture().glyphs[1]] },
    { ...canonicalOnePageFixture(), glyphs: [{ pageIndex: 0, x: 3, y: 0, status: 1 }, canonicalOnePageFixture().glyphs[1]] },
    { ...canonicalOnePageFixture(), glyphs: [{ pageIndex: 0, x: -1, y: 0, status: 0 }, canonicalOnePageFixture().glyphs[1]] },
    { ...canonicalOnePageFixture(), pages: [{ cursorX: -1, cursorY: 0, shelfHeight: 4 }] },
  ];
  for (const bad of corruptOutputs) {
    const calls = [];
    assert.throws(
      () => planGlyphAtlas(cloneRequest(), { kernel: makeStubKernel(bad, calls) }),
      (err) => err instanceof RangeError && /planGlyphAtlas/.test(err.message),
    );
    assert.equal(calls.length, 1, 'corrupt plan never retried');
  }

  const calls = [];
  const kernel = makeStubKernel(canonicalOnePageFixture(), calls);
  for (const badReq of [
    null,
    [],
    { ...cloneRequest(), pageWidth: 0 },
    { ...cloneRequest(), pageWidth: 1.5 },
    { ...cloneRequest(), padding: -1 },
    { ...cloneRequest(), glyphs: 'nope' },
    { ...cloneRequest(), glyphs: [[-1, 4]] },
    { ...cloneRequest(), glyphs: [[1.5, 4]] },
    { ...cloneRequest(), glyphs: ['8x8'] },
  ]) {
    assert.throws(() => planGlyphAtlas(badReq, { kernel }), (err) => err instanceof TypeError || err instanceof RangeError);
  }
  assert.equal(calls.length, 0, 'invalid request rejected before invoking kernel');

  const atlas = createGlyphAtlas({ maxWidth: 32, maxHeight: 32, padding: 1, maxPages: 1 });
  assert.equal(atlas.addGlyph({ key: 'too-big', width: 31, height: 10 }), null);
  assert.equal(atlas.lastError.code, 'glyph-too-large');
  assert.equal(atlas.pageCount, 0, 'oversized glyph never allocates a page');
});

namedTest('fail-closed: missing fs_atlas_plan export throws ATLAS_PLAN_UNAVAILABLE with 0 fallback packing', () => {
  const binding = coreWithoutPlanExports();
  const adapter = createFontCoreAdapter(binding);
  assert.equal(adapter.hasAtlasPlan, false);

  setAtlasPlanKernelProvider(null);
  try {
    assertUnavailable(() => planGlyphAtlas(cloneRequest(), { exports: binding.exports }));
    assertUnavailable(() => planGlyphAtlas(cloneRequest(), { adapter }));

    let addGlyphCalls = 0;
    const atlas = createGlyphAtlas({ maxWidth: 32, maxHeight: 32, padding: 1, maxPages: 2 });
    const originalAddGlyph = atlas.addGlyph;
    atlas.addGlyph = (...args) => {
      addGlyphCalls += 1;
      return originalAddGlyph(...args);
    };
    assertUnavailable(() => atlas.planGlyphs(cloneRequest().glyphs));
    assert.equal(addGlyphCalls, 0, '0 addGlyph fallback packing calls');
    assert.equal(atlas.pageCount, 0, '0 pages allocated by fallback shelf packing');
    assert.equal(atlas.getPages().length, 0);
    assert.equal(atlas.size, 0);
  } finally {
    setAtlasPlanKernelProvider(INITIAL_PROVIDER);
  }
});

namedTest('fail-closed: unbound provider, provider null, kernel:null and partial exports all throw ATLAS_PLAN_UNAVAILABLE', () => {
  setAtlasPlanKernelProvider(null);
  try {
    assertUnavailable(() => planGlyphAtlas(cloneRequest()));
    assertUnavailable(() => planGlyphAtlas(cloneRequest(), { kernel: null }));
    assertUnavailable(() => planGlyphAtlas(cloneRequest(), { atlasPlanKernel: null }));
    assertUnavailable(() => planGlyphAtlas(cloneRequest(), { kernel: {} }));
    assertUnavailable(() => planGlyphAtlas(cloneRequest(), { exports: { fs_atlas_plan: () => 0 } }));

    setAtlasPlanKernelProvider(() => null);
    assertUnavailable(() => planGlyphAtlas(cloneRequest()));
  } finally {
    setAtlasPlanKernelProvider(INITIAL_PROVIDER);
  }
});

namedTest('fail-closed: fs_atlas_plan native failure and trap propagate typed errors with cause, never shelf rects', () => {
  const real = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_URL))), {});
  const baseExports = {};
  for (const key of Object.keys(real.exports)) baseExports[key] = real.exports[key];

  let failingPlanCalls = 0;
  const failingExports = {
    ...baseExports,
    fs_atlas_plan: (...args) => {
      failingPlanCalls += 1;
      return -4;
    },
  };
  const failingAdapter = createFontCoreAdapter({ exports: failingExports, memory: real.exports.memory });
  assert.equal(failingAdapter.hasAtlasPlan, true);
  assert.throws(
    () => planGlyphAtlas(cloneRequest(), { adapter: failingAdapter }),
    (error) => error instanceof FontCoreAdapterError && error.code === FONT_CORE_ERROR.ATLAS_PLAN_FAILED && error.nativeCode === -4,
  );
  assert.equal(failingPlanCalls, 1, 'fs_atlas_plan invoked once and never retried on a JS path');

  const trapCause = new WebAssembly.RuntimeError('unreachable');
  let trapCalls = 0;
  const trapExports = {
    ...baseExports,
    fs_atlas_plan: () => {
      trapCalls += 1;
      throw trapCause;
    },
  };
  const trapAdapter = createFontCoreAdapter({ exports: trapExports, memory: real.exports.memory });
  assert.throws(
    () => planGlyphAtlas(cloneRequest(), { adapter: trapAdapter }),
    (error) => error instanceof FontCoreAdapterError
      && error.code === FONT_CORE_ERROR.EXPORT_CALL_FAILED
      && error.cause === trapCause,
  );
  assert.equal(trapCalls, 1);

  let kernelFnCalls = 0;
  assert.throws(
    () => planGlyphAtlas(cloneRequest(), {
      kernel: () => {
        kernelFnCalls += 1;
        return { ok: false, pageCount: 0, placedCount: 0, failedCount: 0, glyphs: [], pages: [] };
      },
    }),
    (error) => error instanceof Error && error.code !== 'js',
  );
  assert.equal(kernelFnCalls, 1);
});

namedTest('single path: real Rust fs_atlas_plan returns backend kernel with non-overlapping in-bounds rects and exact statuses', () => {
  setAtlasPlanKernelProvider(null);
  try {
    const plan = planGlyphAtlas(cloneRequest(), { exports: new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_URL))), {}).exports });
    assert.equal(plan.backend, GLYPH_ATLAS_PLAN_BACKEND.KERNEL);
    assert.equal(plan.ok, true);
    assert.equal(plan.glyphs.length, REQUEST.glyphs.length);
    assert.equal(plan.pageCount, 2);
    assert.equal(plan.placedCount, 4);
    assert.equal(plan.failedCount, 0);
    assert.deepEqual(plan.glyphs.map((g) => [g.pageIndex, g.x, g.y, g.statusName]), [
      [0, 1, 1, 'placed'],
      [0, 10, 1, 'placed'],
      [0, 19, 1, 'placed'],
      [1, 1, 1, 'placed'],
    ]);
    assert.deepEqual(plan.pages, [
      { cursorX: 30, cursorY: 1, shelfHeight: 8 },
      { cursorX: 32, cursorY: 1, shelfHeight: 30 },
    ]);

    const overflow = planGlyphAtlas(
      { pageWidth: 32, pageHeight: 32, padding: 1, gap: 1, maxPages: 2, glyphs: [[30, 30], [30, 30], [30, 30], [33, 8]] },
      { exports: new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_URL))), {}).exports },
    );
    assert.equal(overflow.pageCount, 2);
    assert.equal(overflow.placedCount, 2);
    assert.equal(overflow.failedCount, 2);
    assert.deepEqual(overflow.glyphs.slice(2), [
      { pageIndex: 0, x: 0, y: 0, status: 2, statusName: 'max-pages', placed: false },
      { pageIndex: 0, x: 0, y: 0, status: 1, statusName: 'glyph-too-large', placed: false },
    ]);

    const placedRects = [];
    for (let i = 0; i < plan.glyphs.length; i += 1) {
      const g = plan.glyphs[i];
      assert.equal(g.placed, g.status === 0);
      if (!g.placed) continue;
      const [w, h] = REQUEST.glyphs[i];
      assert.ok(g.x >= REQUEST.padding && g.y >= REQUEST.padding);
      assert.ok(g.x + w <= REQUEST.pageWidth - REQUEST.padding);
      assert.ok(g.y + h <= REQUEST.pageHeight - REQUEST.padding);
      assert.ok(g.pageIndex >= 0 && g.pageIndex < plan.pageCount);
      for (const other of placedRects) {
        if (other.pageIndex !== g.pageIndex) continue;
        const separated = g.x + w + REQUEST.gap <= other.x || other.x + other.w + REQUEST.gap <= g.x
          || g.y + h + REQUEST.gap <= other.y || other.y + other.h + REQUEST.gap <= g.y;
        assert.ok(separated, `placed glyph ${i} must not overlap another placed glyph`);
      }
      placedRects.push({ pageIndex: g.pageIndex, x: g.x, y: g.y, w, h });
    }
    assert.equal(plan.placedCount, 4);
    assert.equal(Object.prototype.propertyIsEnumerable.call(plan, 'backend'), false);

    const empty = planGlyphAtlas({ pageWidth: 16, pageHeight: 16, glyphs: [] }, {
      exports: new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_URL))), {}).exports,
    });
    assert.equal(empty.ok, true);
    assert.equal(empty.placedCount, 0);
    assert.equal(empty.failedCount, 0);
    assert.deepEqual(empty.glyphs, []);
  } finally {
    setAtlasPlanKernelProvider(INITIAL_PROVIDER);
  }
});
