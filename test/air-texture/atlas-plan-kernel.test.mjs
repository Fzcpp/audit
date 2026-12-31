// M395 RES-1: atlas-plan ABI surface + JS adapter fail-closed contract.
//
// Pins:
//   1. the unified core artifact (`crates/audit-core/dist-v5/audit_core.wasm`)
//      carries the full 18 fs_* function exports (0 imports / ABI 5) and the
//      adapter accepts it;
//   2. an ABI-5 core binding without the three `fs_atlas_plan*` exports is
//      rejected fail-closed by the adapter (`MISSING_EXPORTS`);
//   3. the adapter validates injected bindings, stages request pairs in the
//      shared Font slot, decodes the output word layout and maps every
//      fail-closed path to a typed `AtlasPlanKernelError`;
//   4. `ATLAS_PLAN_ABI.ARTIFACT` points at the unified dist-v5 core artifact
//      (which includes the atlas-plan slice exports).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  ATLAS_PLAN_ABI,
  ATLAS_PLAN_ERROR,
  ATLAS_PLAN_RETURN,
  ATLAS_PLAN_STATUS,
  AtlasPlanKernelError,
  createAtlasPlanKernel,
  hasAtlasPlanExports,
} from '../../src/air-texture/atlas-plan-kernel.mjs';
import { createAtlasPlanKernel as createFromIndex } from '../../src/air-texture/index.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const CORE_BYTES = new Uint8Array(readFileSync(CORE_WASM_URL));

// ABI-5 unified-core binding with the three additive fs_atlas_plan* exports
// removed: models a core without the atlas-plan surface (adapter must reject
// fail-closed).
function bindingWithoutAtlasPlan() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(CORE_BYTES), {});
  const exportsTable = {};
  for (const key of Object.keys(instance.exports)) {
    if (key === 'fs_atlas_plan' || key === 'fs_atlas_plan_output_ptr' || key === 'fs_atlas_plan_output_len') continue;
    exportsTable[key] = instance.exports[key];
  }
  return { exports: exportsTable, memory: instance.exports.memory };
}

function expectKernelError(fn, code, check = () => {}) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, `expected AtlasPlanKernelError(${code})`);
  assert.ok(caught instanceof AtlasPlanKernelError, `expected AtlasPlanKernelError, got ${caught && caught.name}`);
  assert.equal(caught.code, code);
  assert.equal(caught.errorCode, code);
  check(caught);
  return caught;
}

// Minimal synthetic binding over an ArrayBuffer-backed memory. `words` are
// written at offset 0 and reported by the output pointer/length exports.
function makeMockBinding(options = {}) {
  const buffer = new ArrayBuffer(256);
  const words = new Uint32Array(buffer, 0, 64);
  const output = options.output || [];
  for (let i = 0; i < output.length; i += 1) words[i] = output[i];
  const calls = [];
  const memory = { buffer };
  const exportsTable = {
    memory,
    fs_input_ensure_capacity(bytes) {
      calls.push(['fs_input_ensure_capacity', bytes]);
      if (options.ensureCapacity) return options.ensureCapacity(bytes);
      return 64;
    },
    fs_atlas_plan(...args) {
      calls.push(['fs_atlas_plan', ...args]);
      if (options.plan) return options.plan(...args);
      return ATLAS_PLAN_RETURN.OK;
    },
    fs_atlas_plan_output_ptr() {
      calls.push(['fs_atlas_plan_output_ptr']);
      if (options.outputPtr) return options.outputPtr();
      return 0;
    },
    fs_atlas_plan_output_len() {
      calls.push(['fs_atlas_plan_output_len']);
      if (options.outputLen) return options.outputLen();
      return output.length;
    },
  };
  if (options.omit) {
    for (const name of options.omit) delete exportsTable[name];
  }
  return { exports: exportsTable, memory, calls, buffer };
}

test('unified dist-v5 core carries the 18 fs_* exports (0 imports / ABI 5 / 1 memory) and the adapter accepts it', () => {
  const mod = new WebAssembly.Module(CORE_BYTES);
  assert.equal(WebAssembly.Module.imports(mod).length, 0);
  const entries = WebAssembly.Module.exports(mod);
  const fsNames = entries.filter((e) => e.kind === 'function' && e.name.startsWith('fs_')).map((e) => e.name).sort();
  assert.equal(fsNames.length, 18, 'unified core exposes the 15 required + 3 atlas-plan fs_* functions');
  for (const name of ['fs_atlas_plan', 'fs_atlas_plan_output_ptr', 'fs_atlas_plan_output_len', 'fs_input_ensure_capacity']) {
    assert.ok(fsNames.includes(name), `unified core missing export ${name}`);
  }
  assert.equal(entries.filter((e) => e.kind === 'memory').length, 1, 'exactly one memory export');
  const instance = new WebAssembly.Instance(mod, {});
  assert.equal(instance.exports.air_core_abi_version(), 5);
  assert.equal(hasAtlasPlanExports(instance.exports), true);
});

test('a core binding without the three fs_atlas_plan* exports is rejected fail-closed by the atlas-plan adapter', () => {
  const binding = bindingWithoutAtlasPlan();
  assert.equal(hasAtlasPlanExports(binding.exports), false);
  expectKernelError(
    () => createAtlasPlanKernel(binding),
    ATLAS_PLAN_ERROR.MISSING_EXPORTS,
    (error) => {
      assert.deepEqual(
        [...error.missing].sort(),
        ['fs_atlas_plan', 'fs_atlas_plan_output_len', 'fs_atlas_plan_output_ptr'],
      );
    },
  );
});

test('unified core adds the three additive fs_atlas_* exports over a surface without them (0 imports / 1 memory)', () => {
  const coreMod = new WebAssembly.Module(CORE_BYTES);
  assert.equal(WebAssembly.Module.imports(coreMod).length, 0);
  const coreNames = WebAssembly.Module.exports(coreMod).map((entry) => entry.name).sort();
  const reducedNames = Object.keys(bindingWithoutAtlasPlan().exports).sort();
  assert.deepEqual(
    coreNames,
    [...reducedNames, 'fs_atlas_plan', 'fs_atlas_plan_output_len', 'fs_atlas_plan_output_ptr'].sort(),
  );
  const memoryExports = WebAssembly.Module.exports(coreMod).filter((entry) => entry.kind === 'memory');
  assert.equal(memoryExports.length, 1);
  const instance = new WebAssembly.Instance(coreMod, {});
  assert.equal(hasAtlasPlanExports(instance.exports), true);
  assert.equal(hasAtlasPlanExports(instance.exports), hasAtlasPlanExports({ ...instance.exports }));
  assert.equal(hasAtlasPlanExports(null), false);
  assert.equal(hasAtlasPlanExports({}), false);
});

test('adapter accepts raw exports, { exports, memory } wrapper and Instance-like bindings', () => {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(CORE_BYTES), {});
  const variants = [
    ['instance', instance],
    ['raw exports', instance.exports],
    ['exports+memory wrapper', { exports: instance.exports, memory: instance.exports.memory }],
  ];
  for (const [label, source] of variants) {
    const kernel = createAtlasPlanKernel(source);
    const result = kernel.plan({ pageWidth: 16, pageHeight: 16, padding: 1, gap: 1, maxPages: 1, glyphs: [[4, 4]] });
    assert.equal(result.ok, true, label);
    assert.equal(result.pageCount, 1, label);
    assert.equal(result.placedCount, 1, label);
    assert.equal(result.failedCount, 0, label);
    assert.deepEqual(result.glyphs[0], {
      pageIndex: 0,
      x: 1,
      y: 1,
      status: ATLAS_PLAN_STATUS.PLACED,
      statusName: 'placed',
      placed: true,
    }, label);
    assert.deepEqual(result.pages, [{ cursorX: 6, cursorY: 1, shelfHeight: 4 }], label);
  }
  assert.equal(createFromIndex, createAtlasPlanKernel, 'index.mjs re-exports the adapter');
});

test('plan decodes mixed placement statuses and page shelf state from the unified core', () => {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(CORE_BYTES), {});
  const kernel = createAtlasPlanKernel(instance);
  // 32x32, padding 1, gap 1, maxPages 2: page 0 fills row by row, (30,20) opens
  // page 1, (30,10) hits max-pages, (1,1) wraps onto page 1, (40,4) is too large.
  const result = kernel.plan({
    pageWidth: 32,
    pageHeight: 32,
    padding: 1,
    gap: 1,
    maxPages: 2,
    glyphs: [[10, 10], [10, 10], [10, 10], [30, 20], [30, 10], [1, 1], [40, 4]],
  });
  assert.equal(result.pageCount, 2);
  assert.equal(result.placedCount, 5);
  assert.equal(result.failedCount, 2);
  assert.deepEqual(result.glyphs.map((g) => [g.pageIndex, g.x, g.y, g.statusName]), [
    [0, 1, 1, 'placed'],
    [0, 12, 1, 'placed'],
    [0, 1, 12, 'placed'],
    [1, 1, 1, 'placed'],
    [0, 0, 0, 'max-pages'],
    [1, 1, 22, 'placed'],
    [0, 0, 0, 'glyph-too-large'],
  ]);
  assert.deepEqual(result.pages, [
    { cursorX: 12, cursorY: 12, shelfHeight: 10 },
    { cursorX: 3, cursorY: 22, shelfHeight: 1 },
  ]);
  // Empty request plans zero pages and zero glyphs without staging input.
  const empty = kernel.plan({ pageWidth: 16, pageHeight: 16, padding: 1, gap: 1, maxPages: 1, glyphs: [] });
  assert.deepEqual(empty, { ok: true, pageCount: 0, placedCount: 0, failedCount: 0, glyphs: [], pages: [] });
  // Object-form glyph entries are accepted too.
  const objects = kernel.plan({
    pageWidth: 16,
    pageHeight: 16,
    padding: 1,
    gap: 1,
    maxPages: 1,
    glyphs: [{ width: 4, height: 4 }, { width: 2, height: 3 }],
  });
  assert.deepEqual(objects.glyphs.map((g) => [g.x, g.y]), [[1, 1], [6, 1]]);
});

test('adapter rejects malformed sources, exports and memory fail-closed', () => {
  for (const bad of [null, undefined, 42, 'wasm', true]) {
    expectKernelError(() => createAtlasPlanKernel(bad), ATLAS_PLAN_ERROR.INVALID_SOURCE);
  }
  const missingEach = ['fs_atlas_plan', 'fs_atlas_plan_output_ptr', 'fs_atlas_plan_output_len', 'fs_input_ensure_capacity'];
  for (const name of missingEach) {
    const binding = makeMockBinding({ omit: [name] });
    expectKernelError(() => createAtlasPlanKernel(binding), ATLAS_PLAN_ERROR.MISSING_EXPORTS, (error) => {
      assert.deepEqual(error.missing, [name]);
    });
  }
  const noMemory = makeMockBinding();
  delete noMemory.exports.memory;
  delete noMemory.memory;
  expectKernelError(() => createAtlasPlanKernel(noMemory), ATLAS_PLAN_ERROR.MEMORY_INVALID);
  const emptyMemory = makeMockBinding();
  emptyMemory.exports.memory = { buffer: new ArrayBuffer(0) };
  emptyMemory.memory = emptyMemory.exports.memory;
  expectKernelError(() => createAtlasPlanKernel(emptyMemory), ATLAS_PLAN_ERROR.MEMORY_INVALID);
  const throwingGetter = makeMockBinding();
  Object.defineProperty(throwingGetter.exports, 'fs_atlas_plan', {
    get() { throw new Error('hostile getter'); },
  });
  expectKernelError(() => createAtlasPlanKernel(throwingGetter), ATLAS_PLAN_ERROR.MISSING_EXPORTS);
});

test('adapter validates plan request arguments before touching the kernel', () => {
  const binding = makeMockBinding({ output: [0, 0, 0] });
  const kernel = createAtlasPlanKernel(binding);
  expectKernelError(() => kernel.plan(null), ATLAS_PLAN_ERROR.INVALID_ARGUMENT);
  expectKernelError(() => kernel.plan({ glyphs: [] }), ATLAS_PLAN_ERROR.INVALID_ARGUMENT);
  expectKernelError(() => kernel.plan({ pageWidth: 0, pageHeight: 16, glyphs: [] }), ATLAS_PLAN_ERROR.INVALID_ARGUMENT);
  expectKernelError(() => kernel.plan({ pageWidth: 16, pageHeight: 16, padding: -1, glyphs: [] }), ATLAS_PLAN_ERROR.INVALID_ARGUMENT);
  expectKernelError(() => kernel.plan({ pageWidth: 16, pageHeight: 16, maxPages: 0, glyphs: [] }), ATLAS_PLAN_ERROR.INVALID_ARGUMENT);
  expectKernelError(() => kernel.plan({ pageWidth: 16, pageHeight: 16, glyphs: 'nope' }), ATLAS_PLAN_ERROR.INVALID_ARGUMENT);
  expectKernelError(() => kernel.plan({ pageWidth: 16, pageHeight: 16, glyphs: [{ width: -1, height: 2 }] }), ATLAS_PLAN_ERROR.INVALID_ARGUMENT);
  expectKernelError(() => kernel.plan({ pageWidth: 16, pageHeight: 16, glyphs: [['4', 4]] }), ATLAS_PLAN_ERROR.INVALID_ARGUMENT);
  expectKernelError(() => kernel.plan({ pageWidth: 16.5, pageHeight: 16, glyphs: [] }), ATLAS_PLAN_ERROR.INVALID_ARGUMENT);
  // The glyph cap is enforced before any export call.
  binding.calls.length = 0;
  expectKernelError(
    () => kernel.plan({ pageWidth: 16, pageHeight: 16, glyphs: new Array(ATLAS_PLAN_ABI.MAX_GLYPHS + 1) }),
    ATLAS_PLAN_ERROR.TOO_MANY_GLYPHS,
  );
  assert.deepEqual(binding.calls, []);
});

test('adapter maps native failure codes, traps and malformed native results to typed errors', () => {
  const validRequest = { pageWidth: 16, pageHeight: 16, padding: 1, gap: 1, maxPages: 1, glyphs: [[4, 4]] };
  const codeCases = [
    [ATLAS_PLAN_RETURN.INVALID_PARAMS, ATLAS_PLAN_ERROR.INVALID_ARGUMENT],
    [ATLAS_PLAN_RETURN.TOO_MANY_GLYPHS, ATLAS_PLAN_ERROR.TOO_MANY_GLYPHS],
    [ATLAS_PLAN_RETURN.INPUT_UNAVAILABLE, ATLAS_PLAN_ERROR.INPUT_STAGE_FAILED],
    [ATLAS_PLAN_RETURN.ALLOCATION, ATLAS_PLAN_ERROR.KERNEL_FAILED],
    [-99, ATLAS_PLAN_ERROR.KERNEL_FAILED],
  ];
  for (const [nativeCode, expected] of codeCases) {
    const binding = makeMockBinding({ plan: () => nativeCode, output: [1, 1, 0, 0, 1, 1, 0, 6, 1, 4] });
    const kernel = createAtlasPlanKernel(binding);
    expectKernelError(() => kernel.plan(validRequest), expected, (error) => {
      assert.equal(error.nativeCode, nativeCode);
    });
  }
  const trap = makeMockBinding({ plan: () => { throw new Error('unreachable'); } });
  expectKernelError(() => createAtlasPlanKernel(trap).plan(validRequest), ATLAS_PLAN_ERROR.EXPORT_CALL_FAILED);
  const nonInteger = makeMockBinding({ plan: () => '0' });
  expectKernelError(() => createAtlasPlanKernel(nonInteger).plan(validRequest), ATLAS_PLAN_ERROR.INVALID_RESULT);
  const nullStage = makeMockBinding({ ensureCapacity: () => 0 });
  expectKernelError(() => createAtlasPlanKernel(nullStage).plan(validRequest), ATLAS_PLAN_ERROR.INPUT_STAGE_FAILED);
  const misalignedStage = makeMockBinding({ ensureCapacity: () => 62 });
  expectKernelError(() => createAtlasPlanKernel(misalignedStage).plan(validRequest), ATLAS_PLAN_ERROR.INVALID_RESULT);
  const outOfBoundsStage = makeMockBinding({ ensureCapacity: () => 252 });
  expectKernelError(() => createAtlasPlanKernel(outOfBoundsStage).plan(validRequest), ATLAS_PLAN_ERROR.INVALID_RESULT);
  // Output header/count inconsistencies fail closed.
  const badHeader = makeMockBinding({ output: [1, 0, 0, 0, 1, 1, 0, 6, 1, 4] });
  expectKernelError(() => createAtlasPlanKernel(badHeader).plan(validRequest), ATLAS_PLAN_ERROR.INVALID_RESULT);
  const shortOutput = makeMockBinding({ output: [1, 1, 0] });
  expectKernelError(() => createAtlasPlanKernel(shortOutput).plan(validRequest), ATLAS_PLAN_ERROR.INVALID_RESULT);
  const badStatus = makeMockBinding({ output: [1, 1, 0, 0, 1, 1, 9, 6, 1, 4] });
  expectKernelError(() => createAtlasPlanKernel(badStatus).plan(validRequest), ATLAS_PLAN_ERROR.INVALID_RESULT);
  const emptyOutput = makeMockBinding({ output: [] });
  expectKernelError(() => createAtlasPlanKernel(emptyOutput).plan(validRequest), ATLAS_PLAN_ERROR.INVALID_RESULT);
});

test('adapter stages request pairs into the shared Font slot in order', () => {
  // 1 page, 2 placed glyphs, 0 failures: header(3) + 2*4 glyph words + 1*3 page words.
  const binding = makeMockBinding({ output: [1, 2, 0, 0, 2, 2, 0, 0, 10, 2, 0, 12, 2, 5] });
  const kernel = createAtlasPlanKernel(binding);
  const result = kernel.plan({ pageWidth: 32, pageHeight: 32, padding: 2, gap: 3, maxPages: 4, glyphs: [[7, 8], [9, 10]] });
  assert.equal(result.ok, true);
  assert.equal(result.pageCount, 1);
  assert.deepEqual(result.glyphs.map((g) => [g.pageIndex, g.x, g.y, g.statusName]), [
    [0, 2, 2, 'placed'],
    [0, 10, 2, 'placed'],
  ]);
  assert.deepEqual(binding.calls[0], ['fs_input_ensure_capacity', 16]);
  const staged = new Uint32Array(binding.buffer, 64, 4);
  assert.deepEqual(Array.from(staged), [7, 8, 9, 10]);
  assert.deepEqual(binding.calls[1], ['fs_atlas_plan', 32, 32, 2, 3, 4, 2]);
});

test('ATLAS_PLAN_ABI.ARTIFACT points to the unified dist-v5 core exporting the atlas-plan surface', () => {
  assert.equal(ATLAS_PLAN_ABI.ARTIFACT, 'crates/audit-core/dist-v5/audit_core.wasm');
  const artifactUrl = new URL(`../../${ATLAS_PLAN_ABI.ARTIFACT}`, import.meta.url);
  const bytes = new Uint8Array(readFileSync(artifactUrl));
  const mod = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(mod).length, 0);
  const instance = new WebAssembly.Instance(mod, {});
  assert.equal(instance.exports.air_core_abi_version(), 5);
  assert.equal(hasAtlasPlanExports(instance.exports), true);
  const kernel = createAtlasPlanKernel(instance);
  const result = kernel.plan({ pageWidth: 16, pageHeight: 16, padding: 1, gap: 1, maxPages: 1, glyphs: [[4, 4]] });
  assert.equal(result.ok, true);
  assert.equal(result.placedCount, 1);
});

test('default dist is untouched by the adapter: JS oracle modules stay the default path', () => {
  const source = readFileSync(new URL('../../src/air-font/glyph-atlas.mjs', import.meta.url), 'utf8');
  assert.ok(source.includes('createGlyphPageSurface({'), 'glyph-atlas keeps its canonical JS shelf surface');
  assert.ok(source.includes('../air-texture/atlas-dirty.mjs'), 'glyph-atlas keeps the JS oracle module reference');
  assert.equal(ATLAS_PLAN_ABI.FEATURE, 'atlas-plan');
  assert.equal(ATLAS_PLAN_ABI.ARTIFACT, 'crates/audit-core/dist-v5/audit_core.wasm');
  assert.equal(ATLAS_PLAN_ABI.MAX_GLYPHS, 1 << 18);
  assert.equal(ATLAS_PLAN_ABI.HEADER_WORDS + 4 * ATLAS_PLAN_ABI.GLYPH_WORDS, 3 + 16);
});
