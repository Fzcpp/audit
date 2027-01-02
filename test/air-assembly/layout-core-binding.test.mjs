// M132: air-assembly accepts injected unified-core layout bindings (M113
// surface: unifiedCore/layoutCore/core wrappers, layoutExports/Instance, shared
// memory aliases) at the top level or inside layoutOptions, forwards them to
// createLayoutEngine, skips the standalone auto-loader, and fails closed on
// conflicting/invalid bindings. Kernel-only ABI 5: the injected binding is the
// committed dist unified core (`crates/audit-core/dist/audit_core.wasm`,
// capabilities 0x7ffffffe), the render-plan and style kernels run
// unconditionally with no mode selection, and the retired standalone layout
// auto-load path fails closed. wx-air-boot instance wiring stays compatible.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { resolveAssemblyLayoutCoreOptions } from '../../src/air-assembly/layout-options.mjs';
import {
  clearDefaultLayoutWasmExports,
  setDefaultLayoutWasmSource,
} from '../../src/air-layout/rust-layout.mjs';
import { createWxAirBoot } from '../../src/platform/wx/wx-air-boot.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import {
  createFakePlatform,
  createMockGL2,
  NO_DEFAULT_UNIFIED_CORE,
  readFontShaperWasm,
  readLayoutWasm,
} from './helpers.mjs';
import { createAir1RuntimeAssembly } from './helpers.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const FONT_WASM = readFontShaperWasm();
const EMPTY_RULES = bakeCssTextsToPrecompiledTable([]).bytes;
const LAYOUT_WASM = readLayoutWasm();
const BOX_HTML = '<div id="box" style="width:120px;height:40px;background:#ff0000"></div>';
const CORE_V5_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
const CORE_V5_CAPS = 0x7ffffffe;

const priorInlineProvider = getInlineCoreAdapterProvider();
const coreV5Instance = new WebAssembly.Instance(new WebAssembly.Module(CORE_V5_BYTES), {});
const coreV5InlineAdapter = createInlineCoreAdapter({
  exports: coreV5Instance.exports,
  memory: coreV5Instance.exports.memory,
});

test.before(() => {
  setInlineCoreAdapterProvider(coreV5InlineAdapter);
});

test.after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
});

function withClearedDefaultLayout(fn) {
  clearDefaultLayoutWasmExports();
  try {
    return fn();
  } finally {
    setDefaultLayoutWasmSource(LAYOUT_WASM);
  }
}

function freshLayout() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(CORE_V5_BYTES), {});
  const real = instance.exports;
  const funcs = {};
  for (const key of Object.keys(real)) {
    if (key !== '__data_end' && key !== '__heap_base') funcs[key] = real[key];
  }
  return { instance, real, funcs };
}

function freshLayoutBinding() {
  const { real } = freshLayout();
  return { exports: real, memory: real.memory };
}

function spyLayoutExports(exportsObj) {
  const calls = {};
  const spied = {};
  for (const key of Object.keys(exportsObj)) {
    const value = exportsObj[key];
    if (typeof value === 'function') {
      spied[key] = (...args) => {
        calls[key] = (calls[key] || 0) + 1;
        return value(...args);
      };
    } else {
      spied[key] = value;
    }
  }
  return { spied, calls };
}

function createAssembly(extraOptions = {}) {
  const platform = createFakePlatform({});
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: FONT_WASM,
    html: BOX_HTML,
    precompiledRules: EMPTY_RULES,
    ...extraOptions,
  });
  return { handle, platform };
}

function assertBoxRendered(handle) {
  const frame = handle.renderFrame(16);
  assert.equal(frame.rendered, true, frame.error || 'frame rendered');
  const box = handle.runtime.getLayoutBox(handle.doc.getElementById('box'));
  assert.ok(box, 'layout box exists');
  assert.equal(box.w, 120);
  assert.equal(box.h, 40);
}

function closeHandle(handle) {
  try {
    if (handle) handle.dispose();
  } catch (_disposeError) {
    // test teardown is best effort
  }
}

function expectAssemblyError(fn, code, check) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `expected AirAssemblyError(${code})`);
  assert.equal(caught.name, 'AirAssemblyError', `expected AirAssemblyError, got ${caught.name}: ${caught.message}`);
  assert.equal(caught.code, code, `expected ${code}, got ${caught.code}: ${caught.message}`);
  if (check) check(caught);
  return caught;
}

// ---------------------------------------------------------------------------
// Option resolver unit coverage
// ---------------------------------------------------------------------------

test('M132 resolveAssemblyLayoutCoreOptions normalizes unified-core wrapper and alias bindings', () => {
  const { instance, real, funcs } = freshLayout();
  const wrapper = { exports: funcs, memory: real.memory, capabilities: CORE_V5_CAPS };
  const fromWrapper = resolveAssemblyLayoutCoreOptions({ unifiedCore: wrapper }, {});
  assert.equal(fromWrapper.injected, true);
  assert.equal(fromWrapper.hasExplicitLayoutSource, true);
  assert.equal(fromWrapper.layoutEngineOptions.unifiedCore, wrapper);
  assert.equal(fromWrapper.binding.exports, funcs);
  assert.equal(fromWrapper.binding.memory, real.memory);
  assert.equal(fromWrapper.binding.capabilities, CORE_V5_CAPS);
  assert.equal(fromWrapper.binding.sourceValue, wrapper);
  assert.deepEqual(fromWrapper.binding.sources, ['options.unifiedCore']);

  const fromAliases = resolveAssemblyLayoutCoreOptions({
    layoutExports: real,
    layoutInstance: instance,
    layoutMemory: real.memory,
  }, {});
  assert.equal(fromAliases.binding.exports, real);
  assert.equal(fromAliases.binding.memory, real.memory);
  assert.equal(fromAliases.binding.capabilities, CORE_V5_CAPS);
  assert.deepEqual(fromAliases.binding.sources, ['options.layoutExports', 'options.layoutInstance']);
  assert.equal(fromAliases.layoutEngineOptions.layoutExports, real);
  assert.equal(fromAliases.layoutEngineOptions.layoutInstance, instance);
  assert.equal(fromAliases.layoutEngineOptions.layoutMemory, real.memory);

  const inLayoutOptions = resolveAssemblyLayoutCoreOptions({
    layoutOptions: { layoutCore: { exports: funcs, memory: real.memory } },
  }, { layoutCore: { exports: funcs, memory: real.memory } });
  assert.equal(inLayoutOptions.binding.exports, funcs);
  assert.deepEqual(inLayoutOptions.binding.sources, ['layoutOptions.layoutCore']);
  assert.equal(inLayoutOptions.hasExplicitLayoutSource, true);

  // Capability masks can also come from exports.air_core_capabilities().
  const coreFuncs = { ...funcs, air_core_abi_version: () => 5, air_core_capabilities: () => 0x7ffffffe };
  const probed = resolveAssemblyLayoutCoreOptions({ layoutExports: coreFuncs, memory: real.memory }, {});
  assert.equal(probed.binding.capabilities, 0x7ffffffe);
  assert.deepEqual(probed.binding.capabilitySources, ['options.layoutExports.exports.air_core_capabilities']);

  // ABI 5 known mask is 0x7ffffffe (bits 1..30); layout bit 0x02 is required.
  for (const capabilities of [0x02, 0x06, 0x7ffffffe, 0x1002]) {
    const maskFuncs = { ...funcs, air_core_abi_version: () => 5, air_core_capabilities: () => capabilities };
    const resolved = resolveAssemblyLayoutCoreOptions({
      unifiedCore: { exports: maskFuncs, memory: real.memory, capabilities },
    }, {});
    assert.equal(resolved.binding.capabilities, capabilities, `ABI5 known mask accepts ${capabilities.toString(16)}`);
  }

  // No injection leaves legacy defaults untouched (mask validation still pin
  const none = resolveAssemblyLayoutCoreOptions({ html: '<div></div>' }, {});
  assert.equal(none.injected, false);
  assert.equal(none.hasExplicitLayoutSource, false);
  assert.equal(none.binding, null);
  assert.deepEqual(none.layoutEngineOptions, {});
});

test('M132 resolver treats same exports+memory across aliases/scopes as one binding and rejects conflicts', () => {
  const a = freshLayout();
  const b = freshLayout();
  const same = resolveAssemblyLayoutCoreOptions({
    layoutExports: a.funcs,
    memory: a.real.memory,
    unifiedCore: { exports: a.funcs, memory: a.real.memory },
    layoutOptions: {
      layoutExports: a.funcs,
      layoutMemory: a.real.memory,
      unifiedCore: { exports: a.funcs, memory: a.real.memory },
    },
  }, {
    layoutExports: a.funcs,
    layoutMemory: a.real.memory,
  });
  assert.equal(same.binding.exports, a.funcs);
  assert.equal(same.binding.memory, a.real.memory);
  assert.deepEqual(same.binding.sourceValue, { exports: a.funcs, memory: a.real.memory });

  assert.throws(
    () => resolveAssemblyLayoutCoreOptions({
      layoutExports: a.funcs,
      unifiedCore: { exports: b.funcs, memory: b.real.memory },
    }, {}),
    (err) => err.code === AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_CONFLICT
      && err.details.group === 'exports'
      && err.details.conflict.includes('options.layoutExports')
      && err.details.conflict.includes('options.unifiedCore'),
  );
  assert.throws(
    () => resolveAssemblyLayoutCoreOptions({
      layoutOptions: { layoutExports: { exports: a.funcs, memory: a.real.memory, capabilities: 0x02 } },
      layoutExports: { exports: a.funcs, memory: a.real.memory, capabilities: 0x06 },
    }, { layoutExports: { exports: a.funcs, memory: a.real.memory, capabilities: 0x02 } }),
    (err) => err.code === AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_CONFLICT
      && err.details.group === 'capabilities'
      && err.details.expected === 0x02
      && err.details.actual === 0x06,
  );
  assert.throws(
    () => resolveAssemblyLayoutCoreOptions({
      layoutExports: a.funcs,
      memory: a.real.memory,
      layoutOptions: { memory: b.real.memory },
    }, { memory: b.real.memory }),
    (err) => err.code === AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_CONFLICT
      && err.details.group === 'memory',
  );
  assert.throws(
    () => resolveAssemblyLayoutCoreOptions({
      layoutWasmBytes: new Uint8Array([1]),
      layoutOptions: { layoutWasmBytes: new Uint8Array([2]) },
    }, { layoutWasmBytes: new Uint8Array([2]) }),
    (err) => err.code === AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_CONFLICT
      && err.details.group === 'source'
      && err.details.key === 'layoutWasmBytes',
  );
});

// ---------------------------------------------------------------------------
// Real assembly forwarding
// ---------------------------------------------------------------------------

test('M132 unifiedCore binding renders through the injected layout exports and skips the standalone loader', () => {
  withClearedDefaultLayout(() => {
    const { real, funcs } = freshLayout();
    const { spied, calls } = spyLayoutExports(funcs);
    const { handle, platform } = createAssembly({
      unifiedCore: { exports: spied, memory: real.memory },
    });
    try {
      assertBoxRendered(handle);
      assert.equal(platform.__state.fetchCalls.length, 0, 'no layout wasm fetch when a core binding is injected');
      const totalLayoutCalls = Object.values(calls).reduce((sum, n) => sum + n, 0);
      assert.ok(totalLayoutCalls > 0, 'injected layout functions were invoked');
      assert.ok((calls.air_layout_set_tree || 0) > 0, 'injected air_layout_set_tree used');
    } finally {
      closeHandle(handle);
    }
  });
});

test('M132 all M113 layout binding aliases forward from options and layoutOptions', () => {
  withClearedDefaultLayout(() => {
    const variants = [
      ['unifiedCore', (x) => ({ unifiedCore: { exports: x.funcs, memory: x.real.memory } })],
      ['layoutCore', (x) => ({ layoutCore: { exports: x.funcs, memory: x.real.memory } })],
      ['core', (x) => ({ core: { exports: x.funcs, memory: x.real.memory } })],
      ['layoutExports+layoutMemory', (x) => ({ layoutExports: x.funcs, layoutMemory: x.real.memory })],
      ['layoutExports+memory', (x) => ({ layoutExports: x.funcs, memory: x.real.memory })],
      ['layoutExports+sharedMemory', (x) => ({ layoutExports: x.funcs, sharedMemory: x.real.memory })],
      ['layoutExports+wasmMemory', (x) => ({ layoutExports: x.funcs, wasmMemory: x.real.memory })],
      ['layoutExports+coreMemory', (x) => ({ layoutExports: x.funcs, coreMemory: x.real.memory })],
      ['coreExports+coreMemory', (x) => ({ coreExports: x.funcs, coreMemory: x.real.memory })],
      ['exports+memory', (x) => ({ exports: x.funcs, memory: x.real.memory })],
      ['wasmExports+layoutMemory', (x) => ({ wasmExports: x.funcs, layoutMemory: x.real.memory })],
      ['layoutWasmExports+layoutMemory', (x) => ({ layoutWasmExports: x.funcs, layoutMemory: x.real.memory })],
      ['layoutInstance', (x) => ({ layoutInstance: x.instance })],
      ['layoutWasmInstance', (x) => ({ layoutWasmInstance: x.instance })],
      ['wasmInstance', (x) => ({ wasmInstance: x.instance })],
      ['instance', (x) => ({ instance: x.instance })],
      ['layoutOptions.unifiedCore', (x) => ({ layoutOptions: { unifiedCore: { exports: x.funcs, memory: x.real.memory } } })],
      ['layoutOptions.layoutExports', (x) => ({ layoutOptions: { layoutExports: x.funcs, layoutMemory: x.real.memory } })],
    ];
    for (const [label, build] of variants) {
      const fresh = freshLayout();
      const { handle, platform } = createAssembly(build(fresh));
      try {
        assertBoxRendered(handle);
        assert.equal(platform.__state.fetchCalls.length, 0, `${label}: no auto-load fetch`);
      } finally {
        closeHandle(handle);
      }
    }
  });
});

test('M132 wx-air-boot instance wiring shape (layoutExports alongside layoutInstance/layoutWasmInstance) stays compatible', () => {
  withClearedDefaultLayout(() => {
    const shapes = [
      ['layoutExports+layoutInstance', (x) => ({ layoutExports: x.real, layoutInstance: x.instance })],
      ['layoutExports+layoutWasmInstance', (x) => ({ layoutExports: x.real, layoutWasmInstance: x.instance })],
      ['layoutExports+both', (x) => ({ layoutExports: x.real, layoutInstance: x.instance, layoutWasmInstance: x.instance })],
      ['layoutExports+instance+layoutMemory', (x) => ({
        layoutExports: x.real,
        layoutInstance: x.instance,
        layoutMemory: x.real.memory,
      })],
    ];
    for (const [label, build] of shapes) {
      const fresh = freshLayout();
      const { handle, platform } = createAssembly(build(fresh));
      try {
        assertBoxRendered(handle);
        assert.equal(platform.__state.fetchCalls.length, 0, `${label}: injected instance suppresses auto-load`);
      } finally {
        closeHandle(handle);
      }
    }
  });
});

test('M132 real createWxAirBoot forwards the injected unified core through the assembly without any wx wasm loader', async () => {
  const gl = createMockGL2({});
  const screenCanvas = {
    width: 390,
    height: 844,
    getContext(type) {
      return type === 'webgl2' ? gl : null;
    },
  };
  const wx = {
    getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 2 }),
    createCanvas: () => ({ width: 16, height: 16, getContext: () => ({}) }),
    onTouchStart() {},
    offTouchStart() {},
    onTouchMove() {},
    offTouchMove() {},
    onTouchEnd() {},
    offTouchEnd() {},
    onTouchCancel() {},
    offTouchCancel() {},
    onWindowResize() {},
    offWindowResize() {},
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
  };
  // M223/M273 retired the standalone layout/font wasm options and the metrics
  // provider injection; the single unified core is the only wasm source and
  // the baked FontAsset is the metrics authority. The Box fixture has no text,
  // so an ASCII-covering FontAsset is sufficient.
  const codePoints = Array.from({ length: 0x5f }, (_, i) => 0x20 + i);
  const fontAsset = encodeFontAsset({
    version: 2,
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 0,
    faceIndex: 0,
    fontHash: 0x05ec1735,
    codePoints,
    advancesUnits: codePoints.map(() => 500),
  });
  const coreBytes = CORE_V5_BYTES;
  const cases = [
    ['coreExports', () => ({ coreExports: new WebAssembly.Instance(new WebAssembly.Module(coreBytes), {}).exports })],
    ['coreInstance', () => ({
      coreInstance: new WebAssembly.Instance(new WebAssembly.Module(coreBytes), {}),
    })],
    ['coreWasmInstance', () => ({
      coreWasmInstance: new WebAssembly.Instance(new WebAssembly.Module(coreBytes), {}),
    })],
  ];
  clearDefaultLayoutWasmExports();
  try {
    for (const [label, coreOption] of cases) {
      const boot = await createWxAirBoot({
        wx,
        screenCanvas,
        html: BOX_HTML,
        fontAsset,
        precompiledRules: EMPTY_RULES,
        ...coreOption(),
      });
      try {
        assert.equal(boot.coreWasm && boot.coreWasm.injected, true, `${label}: injected core provenance`);
        assert.equal(boot.coreWasm && boot.coreWasm.mode, 'injected', `${label}: no wx wasm loader path`);
        const frame = boot.renderFrame(16);
        assert.equal(frame.rendered, true, `${label}: frame rendered`);
        const box = boot.runtime.getLayoutBox(boot.doc.getElementById('box'));
        assert.ok(box, `${label}: box exists`);
        assert.equal(box.w, 120);
        assert.equal(box.h, 40);
      } finally {
        boot.dispose();
      }
    }
  } finally {
    setDefaultLayoutWasmSource(LAYOUT_WASM);
  }
});

test('M132 kernel-only default path: dist unified core renders without fetches and absent sources fail closed typed', async () => {
  {
    const { handle, platform } = createAssembly({ unifiedCore: freshLayoutBinding() });
    try {
      assertBoxRendered(handle);
      assert.equal(platform.__state.fetchCalls.length, 0, 'injected core used without fetch');
    } finally {
      closeHandle(handle);
    }
  }
  clearDefaultLayoutWasmExports();
  const platform = createFakePlatform({});
  try {
    assert.throws(
      () => createAir1RuntimeAssembly({
        ...NO_DEFAULT_UNIFIED_CORE,
        platform,
        shaperWasmBytes: FONT_WASM,
        html: BOX_HTML,
        precompiledRules: EMPTY_RULES,
      }),
      (err) => err && err.name === 'AirAssemblyError' && typeof err.code === 'string',
      'kernel-only assembly without a unified core fails closed at construction',
    );
    assert.equal(
      platform.__state.fetchCalls.some((url) => String(url).includes('audit_layout_kernel.wasm')),
      false,
      'the retired standalone layout kernel is never fetched',
    );
  } finally {
    setDefaultLayoutWasmSource(LAYOUT_WASM);
  }
});

// ---------------------------------------------------------------------------
// Fail-closed conflicts and invalid bindings
// ---------------------------------------------------------------------------

test('M132 conflicting bindings across aliases or options/layoutOptions fail closed at assembly construction', () => {
  const a = freshLayout();
  const b = freshLayout();
  const base = { platform: createFakePlatform({}), shaperWasmBytes: FONT_WASM, html: '<div></div>', precompiledRules: EMPTY_RULES };

  const exportConflict = expectAssemblyError(
    () => createAir1RuntimeAssembly({
      ...base,
      layoutExports: a.funcs,
      unifiedCore: { exports: b.funcs, memory: b.real.memory },
    }),
    AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_CONFLICT,
    (err) => {
      assert.equal(err.details.group, 'exports');
      assert.deepEqual(err.details.conflict, ['options.unifiedCore', 'options.layoutExports']);
    },
  );
  assert.match(exportConflict.message, /conflicting layout wasm bindings/);

  expectAssemblyError(
    () => createAir1RuntimeAssembly({
      ...base,
      layoutOptions: { unifiedCore: { exports: a.funcs, memory: a.real.memory } },
      layoutExports: b.funcs,
      layoutMemory: b.real.memory,
    }),
    AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_CONFLICT,
    (err) => {
      assert.equal(err.details.group, 'exports');
      assert.ok(err.details.conflict.includes('layoutOptions.unifiedCore'));
      assert.ok(err.details.conflict.includes('options.layoutExports'));
    },
  );

  expectAssemblyError(
    () => createAir1RuntimeAssembly({
      ...base,
      layoutExports: a.funcs,
      memory: a.real.memory,
      unifiedCore: { exports: a.funcs, memory: b.real.memory },
    }),
    AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_CONFLICT,
    (err) => {
      assert.equal(err.details.group, 'memory');
      assert.deepEqual(err.details.conflict, ['options.unifiedCore.exports.memory', 'options.unifiedCore.memory']);
    },
  );

  expectAssemblyError(
    () => createAir1RuntimeAssembly({
      ...base,
      unifiedCore: { exports: a.real, memory: b.real.memory },
    }),
    AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_CONFLICT,
    (err) => {
      assert.equal(err.details.group, 'memory');
      assert.deepEqual(err.details.conflict, ['options.unifiedCore.exports.memory', 'options.unifiedCore.memory']);
    },
  );

  expectAssemblyError(
    () => createAir1RuntimeAssembly({
      ...base,
      layoutCore: { exports: a.funcs, memory: a.real.memory, capabilities: 0x02 },
      layoutExports: { exports: a.funcs, memory: a.real.memory, capabilities: 0x06 },
    }),
    AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_CONFLICT,
    (err) => {
      assert.equal(err.details.group, 'capabilities');
      assert.equal(err.details.expected, 0x02);
      assert.equal(err.details.actual, 0x06);
    },
  );

  expectAssemblyError(
    () => createAir1RuntimeAssembly({
      ...base,
      layoutExports: a.funcs,
      memory: a.real.memory,
      layoutOptions: { memory: b.real.memory },
    }),
    AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_CONFLICT,
    (err) => {
      assert.equal(err.details.group, 'memory');
      assert.deepEqual(err.details.conflict, ['options.layoutExports.exports.memory', 'layoutOptions.memory']);
    },
  );

  expectAssemblyError(
    () => createAir1RuntimeAssembly({
      ...base,
      layoutWasmBytes: new Uint8Array([1, 2, 3]),
      layoutOptions: { layoutWasmBytes: new Uint8Array([4, 5, 6]) },
    }),
    AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_CONFLICT,
    (err) => {
      assert.equal(err.details.group, 'source');
      assert.equal(err.details.key, 'layoutWasmBytes');
    },
  );

  // Same normalized exports + memory across aliases and scopes is one binding.
  const { handle } = createAssembly({
    layoutExports: a.real,
    wasmExports: a.real,
    layoutInstance: a.instance,
    layoutWasmInstance: a.instance,
    memory: a.real.memory,
    unifiedCore: { exports: a.real, memory: a.real.memory },
    layoutOptions: { layoutExports: a.real, layoutMemory: a.real.memory },
  });
  try {
    assertBoxRendered(handle);
  } finally {
    closeHandle(handle);
  }
});

test('M132 resolver enforces ABI5 capability mask rules and cross-checks exports.air_core_capabilities() (P2-2)', () => {
  const { real, funcs } = freshLayout();
  const base = { platform: createFakePlatform({}), shaperWasmBytes: FONT_WASM, html: '<div></div>', precompiledRules: EMPTY_RULES };

  // Invalid wrapper masks: reserved bit 0, unknown bits outside 0x7ffffffe, missing LAYOUT bit.
  const invalidMasks = [
    [0x03, 'reserved-bit-set'],
    [0x80000002, 'unknown-bits'],
    [0x10, 'missing-layout-bit'],
    [{ mask: 0x04 }, 'missing-layout-bit'],
  ];
  for (const [capabilities, reason] of invalidMasks) {
    assert.throws(
      () => resolveAssemblyLayoutCoreOptions({
        unifiedCore: { exports: funcs, memory: real.memory, capabilities },
      }, {}),
      (err) => err.code === AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID
        && err.details.source === 'options.unifiedCore'
        && err.details.reason === reason
        && err.details.capabilities === capabilities,
      `resolver rejects wrapper mask ${JSON.stringify(capabilities)} (${reason})`,
    );
    expectAssemblyError(
      () => createAir1RuntimeAssembly({
        ...base,
        unifiedCore: { exports: funcs, memory: real.memory, capabilities },
      }),
      AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID,
      (err) => assert.equal(err.details.reason, reason),
    );
  }

  // Invalid masks returned by exports.air_core_capabilities() fail closed as well.
  const invalidExportCaps = [
    [() => 0x03, 'reserved-bit-set'],
    [() => 0x80000002, 'unknown-bits'],
    [() => 0x10, 'missing-layout-bit'],
  ];
  for (const [airCoreCapabilities, reason] of invalidExportCaps) {
    const exportsObj = { ...funcs, air_core_abi_version: () => 5, air_core_capabilities: airCoreCapabilities };
    assert.throws(
      () => resolveAssemblyLayoutCoreOptions({ layoutExports: exportsObj, memory: real.memory }, {}),
      (err) => err.code === AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID
        && err.details.source === 'options.layoutExports.exports.air_core_capabilities'
        && err.details.reason === reason,
    );
    expectAssemblyError(
      () => createAir1RuntimeAssembly({
        ...base,
        layoutExports: exportsObj,
        memory: real.memory,
      }),
      AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID,
      (err) => assert.equal(err.details.reason, reason),
    );
  }
  let capsProbeCalls = 0;
  const throwingExports = {
    ...funcs,
    air_core_abi_version: () => 5,
    air_core_capabilities: () => {
      capsProbeCalls += 1;
      throw new Error('caps exploded');
    },
  };
  const beforeProbeFailure = capsProbeCalls;
  assert.throws(
    () => resolveAssemblyLayoutCoreOptions({ layoutExports: throwingExports, memory: real.memory }, {}),
    (err) => err.name === 'AirAssemblyError'
      && err.code === AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID
      && err.details.operation === 'air_core_capabilities'
      && err.cause instanceof Error
      && err.cause.message === 'caps exploded'
      && err.details.cause === err.cause
      && /air_core_capabilities\(\) probe threw: caps exploded/.test(err.message),
  );
  assert.equal(capsProbeCalls, beforeProbeFailure + 1, 'capability probe failure is not swallowed into a fallback mask');
  expectAssemblyError(
    () => createAir1RuntimeAssembly({
      ...base,
      layoutExports: throwingExports,
      memory: real.memory,
    }),
    AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID,
    (err) => {
      assert.equal(err.details.operation, 'air_core_capabilities');
      assert.ok(err.cause instanceof Error);
      assert.equal(err.cause.message, 'caps exploded');
    },
  );

  // Wrapper capabilities disagreeing with exports.air_core_capabilities() fail at
  // construction (typed conflict), not on the first layout frame.
  // 0x0e = LAYOUT|STYLE|RENDER; 0x1e adds FONT.
  const exportCaps = { ...funcs, air_core_abi_version: () => 5, air_core_capabilities: () => 0x0e };
  assert.throws(
    () => resolveAssemblyLayoutCoreOptions({
      unifiedCore: { exports: exportCaps, memory: real.memory, capabilities: 0x1e },
    }, {}),
    (err) => err.code === AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_CONFLICT
      && err.details.group === 'capabilities'
      && err.details.expected === 0x0e
      && err.details.actual === 0x1e
      && err.details.conflict.includes('options.unifiedCore')
      && err.details.conflict.includes('options.unifiedCore.exports.air_core_capabilities'),
  );
  expectAssemblyError(
    () => createAir1RuntimeAssembly({
      ...base,
      unifiedCore: { exports: exportCaps, memory: real.memory, capabilities: 0x1e },
    }),
    AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_CONFLICT,
    (err) => {
      assert.equal(err.details.group, 'capabilities');
      assert.equal(err.details.expected, 0x0e);
      assert.equal(err.details.actual, 0x1e);
      assert.match(err.message, /disagrees with options\.unifiedCore\.exports\.air_core_capabilities\(\) mask 14/);
    },
  );

  // Matching wrapper and export masks are accepted and both sources are recorded.
  const matched = resolveAssemblyLayoutCoreOptions({
    unifiedCore: { exports: exportCaps, memory: real.memory, capabilities: 0x0e },
  }, {});
  assert.equal(matched.binding.capabilities, 0x0e);
  assert.deepEqual(matched.binding.capabilitySources, [
    'options.unifiedCore',
    'options.unifiedCore.exports.air_core_capabilities',
  ]);
  // A full ABI 5 render-capable core with a matching wrapper mask renders.
  const fullCaps = { ...funcs, air_core_abi_version: () => 5, air_core_capabilities: () => CORE_V5_CAPS };
  const { handle } = createAssembly({
    unifiedCore: { exports: fullCaps, memory: real.memory, capabilities: CORE_V5_CAPS },
  });
  try {
    assertBoxRendered(handle);
  } finally {
    closeHandle(handle);
  }
});

test('M132 malformed layout bindings, memories and capability masks fail closed with typed errors', () => {
  const a = freshLayout();
  const base = { platform: createFakePlatform({}), shaperWasmBytes: FONT_WASM, html: '<div></div>', precompiledRules: EMPTY_RULES };

  expectAssemblyError(
    () => createAir1RuntimeAssembly({ ...base, unifiedCore: 42 }),
    AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID,
    (err) => {
      assert.equal(err.details.source, 'options.unifiedCore');
      assert.match(err.message, /not a layout wasm exports table/);
    },
  );

  expectAssemblyError(
    () => createAir1RuntimeAssembly({ ...base, unifiedCore: { exports: 'nope', memory: a.real.memory } }),
    AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID,
    (err) => assert.equal(err.details.source, 'options.unifiedCore'),
  );

  expectAssemblyError(
    () => createAir1RuntimeAssembly({ ...base, layoutExports: a.funcs, layoutMemory: {} }),
    AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID,
    (err) => {
      assert.equal(err.details.source, 'options.layoutMemory');
      assert.equal(err.details.group, 'memory');
    },
  );

  expectAssemblyError(
    () => createAir1RuntimeAssembly({ ...base, unifiedCore: { exports: a.funcs, memory: {} } }),
    AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID,
    (err) => {
      assert.equal(err.details.source, 'options.unifiedCore.memory');
      assert.equal(err.details.group, 'memory');
    },
  );

  expectAssemblyError(
    () => createAir1RuntimeAssembly({
      ...base,
      layoutCore: { exports: a.funcs, memory: a.real.memory, capabilities: '0x02' },
    }),
    AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID,
    (err) => {
      assert.equal(err.details.source, 'options.layoutCore');
      assert.equal(err.details.capabilities, '0x02');
    },
  );

  expectAssemblyError(
    () => createAir1RuntimeAssembly({
      ...base,
      layoutCore: { exports: a.funcs, memory: a.real.memory, capabilities: 1.5 },
    }),
    AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID,
    (err) => assert.equal(err.details.source, 'options.layoutCore'),
  );

  const hostile = { ...base };
  Object.defineProperty(hostile, 'unifiedCore', {
    enumerable: true,
    get() {
      throw new Error('hostile getter');
    },
  });
  expectAssemblyError(
    () => createAir1RuntimeAssembly(hostile),
    AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID,
    (err) => {
      assert.equal(err.details.source, 'options.unifiedCore');
      assert.ok(err.cause instanceof Error);
      assert.match(err.cause.message, /hostile getter/);
    },
  );
});
