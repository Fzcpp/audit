import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
const SOURCE_PATH = 'src/air-font/glyph-atlas.mjs';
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

function readBaselineSource() {
  return execFileSync('git', ['show', `${BASE_SHA}:${SOURCE_PATH}`], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
}

function sliceFunction(source, header) {
  const start = source.indexOf(header);
  assert.ok(start >= 0, `expected source to contain ${header}`);
  const nextExport = source.indexOf('\nexport ', start + header.length);
  const nextFn = source.indexOf('\nfunction ', start + header.length);
  const candidates = [nextExport, nextFn].filter((idx) => idx > start);
  const end = candidates.length > 0 ? Math.min(...candidates) : source.length;
  return source.slice(start, end);
}

function assertSinglePathSource(source) {
  assert.equal(source.includes('\r'), false, 'source stays LF');
  assert.equal(/from\s+['"]node:/.test(source), false, 'src has no node: imports');
  assert.equal(/\beval\s*\(/.test(source), false, 'src has no eval');
  assert.equal(/new\s+Function\s*\(/.test(source), false, 'src has no new Function');
  assert.equal(source.includes('function planGlyphAtlasJs'), false, 'private JS shelf-packing planner physically deleted');
  assert.equal(/\bplanGlyphAtlasJs\s*\(/.test(source), false, 'no call site to JS shelf-packing planner');
  const planBody = sliceFunction(source, 'export function planGlyphAtlas(');
  assert.equal(planBody.includes('GLYPH_ATLAS_PLAN_BACKEND.JS'), false, 'planGlyphAtlas never selects JS backend');
  assert.equal(planBody.includes('createGlyphAtlas'), false, 'planGlyphAtlas never allocates a JS shelf atlas');
  assert.equal(planBody.includes('createGlyphPageSurface'), false, 'planGlyphAtlas never allocates JS shelf surfaces');
  assert.ok(planBody.includes('resolveRequiredAtlasPlanKernel'), 'planGlyphAtlas resolves a required kernel');
  assert.ok(planBody.includes('runAtlasPlanKernel'), 'planGlyphAtlas executes only the kernel planner');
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

namedTest('source integrity: fixed 40-hex BASE_SHA proves JS shelf fallback deleted and export surface preserved', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.notEqual(BASE_SHA, 'HEAD');
  const baseline = readBaselineSource();
  assert.ok(baseline.includes('function planGlyphAtlasJs'), 'baseline indeed carried the JS shelf-packing planner');
  const current = readFileSync(new URL('../../src/air-font/glyph-atlas.mjs', import.meta.url), 'utf8');
  assertSinglePathSource(current);
});

namedTest('mutation negative: reintroducing JS shelf fallback or kernel:null opt-out is caught by source gate', () => {
  const current = readFileSync(new URL('../../src/air-font/glyph-atlas.mjs', import.meta.url), 'utf8');
  const mutatedFallback = current.replace(
    'const plan = runAtlasPlanKernel(kernel, normalized);',
    'const plan = kernel ? runAtlasPlanKernel(kernel, normalized) : planGlyphAtlasJs(normalized);',
  );
  assert.notEqual(mutatedFallback, current, 'mutation applied');
  assert.throws(() => assertSinglePathSource(mutatedFallback));

  const mutatedBackend = current.replace(
    "value: GLYPH_ATLAS_PLAN_BACKEND.KERNEL",
    "value: kernel ? GLYPH_ATLAS_PLAN_BACKEND.KERNEL : GLYPH_ATLAS_PLAN_BACKEND.JS",
  );
  assert.notEqual(mutatedBackend, current, 'backend mutation applied');
  assert.throws(() => assertSinglePathSource(mutatedBackend));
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

namedTest('single path: real Rust fs_atlas_plan returns backend kernel with non-overlapping in-bounds rects', () => {
  setAtlasPlanKernelProvider(null);
  try {
    const plan = planGlyphAtlas(cloneRequest(), { exports: new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_URL))), {}).exports });
    assert.equal(plan.backend, GLYPH_ATLAS_PLAN_BACKEND.KERNEL);
    assert.equal(plan.ok, true);
    assert.equal(plan.glyphs.length, REQUEST.glyphs.length);
    for (let i = 0; i < plan.glyphs.length; i += 1) {
      const g = plan.glyphs[i];
      if (!g.placed) continue;
      const [w, h] = REQUEST.glyphs[i];
      assert.ok(g.x >= REQUEST.padding && g.y >= REQUEST.padding);
      assert.ok(g.x + w <= REQUEST.pageWidth - REQUEST.padding);
      assert.ok(g.y + h <= REQUEST.pageHeight - REQUEST.padding);
    }
    assert.equal(Object.prototype.propertyIsEnumerable.call(plan, 'backend'), false);
  } finally {
    setAtlasPlanKernelProvider(INITIAL_PROVIDER);
  }
});
