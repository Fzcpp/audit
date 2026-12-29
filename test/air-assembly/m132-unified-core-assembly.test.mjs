// M132 (M129 real-assembly gap): a unified-core binding injected as
// `options.unifiedCore` reaches all three assembly consumers:
//   - layout engine (M113 binding forwarding; layout renders from core exports),
//   - font engine (FONT capability -> createFontShaper({ exports }) without
//     shaperWasmBytes, explicit shaper inputs still win),
//   - runtime deps (RENDER capability + renderPlanKernelResolver ->
//     deps.unifiedCore resolved through air-runtime's M114 resolver).
// The unified core wasm here is a single-memory synthetic handle: real committed
// audit-layout-kernel exports + real memory + minimal fs_* stubs + core ABI
// probes (the branch's crates/audit-core/dist stub is only 158 B), so the
// assembly construction/layout paths run for real without a linked M115 core.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { AIR_ASSEMBLY_ERROR, createAssemblyFontEngine } from '../../src/air-assembly/index.mjs';
import {
  AirFontShaper,
  FONT_SHAPER_REQUIRED_FUNCTIONS,
} from '../../src/air-font/font-shaper.mjs';
import {
  clearDefaultLayoutWasmExports,
  setDefaultLayoutWasmSource,
} from '../../src/air-layout/rust-layout.mjs';
import { resolveRenderPlanKernel } from '../../src/air-runtime/index.mjs';
import {
  buildTestTtf,
  createFakePlatform,
  readFontShaperWasm,
  readLayoutWasm,
} from './helpers.mjs';
import { createAir1RuntimeAssembly } from './helpers.mjs';

const FONT_WASM = readFontShaperWasm();
const LAYOUT_WASM = readLayoutWasm();
const RENDER_WASM = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-render-plan-kernel/dist/audit_render_plan_kernel.wasm', import.meta.url)),
);
const BOX_HTML = '<div id="box" style="width:120px;height:40px;background:#ff0000"></div>';

function withClearedDefaultLayout(fn) {
  clearDefaultLayoutWasmExports();
  try {
    return fn();
  } finally {
    setDefaultLayoutWasmSource(LAYOUT_WASM);
  }
}

function closeHandle(handle) {
  try {
    if (handle) handle.dispose();
  } catch (_disposeError) {
    // best-effort teardown
  }
}

function buildUnifiedCoreHandle(options = {}) {
  const capabilities = options.capabilities === undefined ? 0x7e : options.capabilities;
  const includeFontStubs = options.includeFontStubs !== false;
  const stripExportsMemory = options.stripExportsMemory === true;
  const instance = new WebAssembly.Instance(new WebAssembly.Module(LAYOUT_WASM));
  const memory = instance.exports.memory;
  const coreExports = {};
  const calls = { setTree: 0 };
  for (const key of Object.keys(instance.exports)) {
    if (key === 'memory' || key === '__data_end' || key === '__heap_base') continue;
    const value = instance.exports[key];
    if (key === 'air_layout_set_tree') {
      coreExports[key] = (...args) => {
        calls.setTree += 1;
        return value(...args);
      };
    } else {
      coreExports[key] = value;
    }
  }
  if (!stripExportsMemory) coreExports.memory = memory;
  if (includeFontStubs) {
    for (const name of FONT_SHAPER_REQUIRED_FUNCTIONS) coreExports[name] = () => 0;
    // Canonical font-core adapter validates the complete 15-function font namespace
    // (ABI.md §7); the bridge constant above lists the 14 functions it calls itself.
    coreExports.fs_glyph_bbox = () => 0;
  }
  coreExports.air_core_abi_version = () => 1;
  coreExports.air_core_capabilities = () => capabilities;
  const handle = { exports: coreExports, memory, capabilities };
  return { handle, exports: coreExports, memory, calls };
}

function buildRenderCoreHandle() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(RENDER_WASM));
  const coreExports = { ...instance.exports };
  coreExports.air_core_abi_version = () => 1;
  coreExports.air_core_capabilities = () => 0x0e;
  return { exports: coreExports, memory: instance.exports.memory, capabilities: 0x0e };
}

test('M132 core-only real assembly: unifiedCore feeds layout and font shapers without legacy wasm inputs or fetches', () => {
  withClearedDefaultLayout(() => {
    const { handle: coreHandle, exports: coreExports, calls } = buildUnifiedCoreHandle();
    const platform = createFakePlatform({});
    const assembly = createAir1RuntimeAssembly({
      platform,
      html: BOX_HTML,
      unifiedCore: coreHandle,
    });
    try {
      assert.equal(platform.__state.fetchCalls.length, 0, 'no standalone layout wasm fetch with unifiedCore');
      const frame = assembly.renderFrame(16);
      assert.equal(frame.rendered, true);
      const box = assembly.runtime.getLayoutBox(assembly.doc.getElementById('box'));
      assert.ok(box, 'box laid out');
      assert.equal(box.w, 120);
      assert.equal(box.h, 40);
      assert.ok(calls.setTree > 0, 'injected core layout exports were called');
      assert.ok(assembly.shaper instanceof AirFontShaper, 'font shaper created from unified core exports');
      assert.equal(assembly.shaper.exports, coreExports, 'shaper wraps the unified core exports table');
      assert.equal(assembly.runtime.renderPlanKernel, null, 'no resolver -> default pure-JS render plan');
    } finally {
      closeHandle(assembly);
    }
  });
});

test('M132 unifiedCore font binding attaches the shared memory when exports omit it', () => {
  withClearedDefaultLayout(() => {
    const { handle: coreHandle, exports: coreExports, memory } = buildUnifiedCoreHandle({ stripExportsMemory: true });
    assert.equal('memory' in coreExports, false);
    const platform = createFakePlatform({});
    const assembly = createAir1RuntimeAssembly({
      platform,
      html: BOX_HTML,
      unifiedCore: coreHandle,
    });
    try {
      assert.equal(assembly.renderFrame(16).rendered, true);
      assert.ok(assembly.shaper instanceof AirFontShaper);
      assert.notEqual(assembly.shaper.exports, coreExports, 'font engine binds the wrapper memory into a copy');
      assert.equal(assembly.shaper.exports.memory, memory);
      assert.equal(assembly.shaper.exports.fs_parse_face, coreExports.fs_parse_face);
    } finally {
      closeHandle(assembly);
    }
  });
});

test('M132 explicit shaperWasmBytes still wins over unifiedCore FONT capability', () => {
  withClearedDefaultLayout(() => {
    const { handle: coreHandle, exports: coreExports } = buildUnifiedCoreHandle();
    const platform = createFakePlatform({});
    const assembly = createAir1RuntimeAssembly({
      platform,
      shaperWasmBytes: FONT_WASM,
      html: BOX_HTML,
      unifiedCore: coreHandle,
    });
    try {
      assert.equal(assembly.renderFrame(16).rendered, true);
      assert.ok(assembly.shaper instanceof AirFontShaper);
      assert.notEqual(assembly.shaper.exports, coreExports, 'explicit shaper bytes win over core exports');
    } finally {
      closeHandle(assembly);
    }
  });
});

test('M132 font capability bit gates core shaper creation; missing fs_* exports fail closed SHAPER_FAILED', () => {
  withClearedDefaultLayout(() => {
    // FONT bit absent even though fs_* stub exports exist: no shaper is built from the core.
    const noFontCap = buildUnifiedCoreHandle({ capabilities: 0x02, includeFontStubs: true });
    assert.throws(
      () => createAir1RuntimeAssembly({
        platform: createFakePlatform({}),
        html: BOX_HTML,
        unifiedCore: noFontCap.handle,
      }),
      (err) => err.name === 'AirAssemblyError' && err.code === AIR_ASSEMBLY_ERROR.SHAPER_REQUIRED,
    );
    // FONT bit present but required fs_* exports missing: typed fail-closed.
    const missingFontExports = buildUnifiedCoreHandle({ capabilities: 0x12, includeFontStubs: false });
    assert.throws(
      () => createAir1RuntimeAssembly({
        platform: createFakePlatform({}),
        html: BOX_HTML,
        unifiedCore: missingFontExports.handle,
      }),
      (err) => {
        assert.equal(err.name, 'AirAssemblyError');
        assert.equal(err.code, AIR_ASSEMBLY_ERROR.SHAPER_FAILED);
        assert.match(err.message, /missing font shaper exports/);
        assert.ok(Array.isArray(err.details.missing) && err.details.missing.includes('fs_parse_face'));
        return true;
      },
    );
  });
});

test('M132 unifiedCore with renderPlanKernelResolver forwards RENDER-capable core to runtime deps (resolver spy)', () => {
  withClearedDefaultLayout(() => {
    const { handle: coreHandle } = buildUnifiedCoreHandle();
    const platform = createFakePlatform({});
    const resolverCalls = [];
    const fakeKernel = {
      disposed: false,
      invoke(input) {
        return { invoked: true, input };
      },
      dispose() {
        return true;
      },
    };
    const assembly = createAir1RuntimeAssembly({
      platform,
      html: BOX_HTML,
      unifiedCore: coreHandle,
      renderPlanKernelResolver(source) {
        resolverCalls.push(source);
        return fakeKernel;
      },
    });
    try {
      assert.equal(resolverCalls.length, 1);
      assert.equal(resolverCalls[0] && resolverCalls[0].unifiedCore, coreHandle, 'raw unifiedCore handle forwarded verbatim');
      assert.equal(assembly.runtime.renderPlanKernel, fakeKernel);
      assert.deepEqual(assembly.runtime.invokeRenderPlanKernel({ probe: 7 }), { invoked: true, input: { probe: 7 } });
      const frame = assembly.renderFrame(16);
      assert.equal(frame.rendered, true, 'default pure-JS frame path still renders with a kernel injected');
      assert.equal(platform.__state.fetchCalls.length, 0);
    } finally {
      closeHandle(assembly);
    }
  });
});

test('M132 unifiedCore RENDER-capable exports resolve a real M114 unified-core kernel through the resolver', () => {
  withClearedDefaultLayout(() => {
    const renderCore = buildRenderCoreHandle();
    const platform = createFakePlatform({});
    const assembly = createAir1RuntimeAssembly({
      platform,
      shaperWasmBytes: FONT_WASM,
      html: '<div style="width:10px;height:10px"></div>',
      unifiedCore: renderCore,
      renderPlanKernelResolver: resolveRenderPlanKernel,
    });
    try {
      const kernel = assembly.runtime.renderPlanKernel;
      assert.ok(kernel, 'runtime kernel resolved from unifiedCore');
      assert.equal(kernel.mode, 'unified-core');
      assert.equal(kernel.coreAbiVersion, 1);
      assert.equal(kernel.capabilities, 0x0e);
      assert.equal(platform.__state.fetchCalls.length, 0);
    } finally {
      closeHandle(assembly);
    }
  });
});

test('M132 runtime kernel resolution fails closed with a typed error when the resolver yields no kernel', () => {
  withClearedDefaultLayout(() => {
    const { handle: coreHandle } = buildUnifiedCoreHandle();
    const platform = createFakePlatform({});
    assert.throws(
      () => createAir1RuntimeAssembly({
        platform,
        html: BOX_HTML,
        unifiedCore: coreHandle,
        renderPlanKernelResolver: () => null,
      }),
      (err) => {
        assert.equal(err.name, 'AirAssemblyError');
        assert.equal(err.code, AIR_ASSEMBLY_ERROR.RUNTIME_FAILED);
        assert.ok(err.cause, 'runtime error preserved as cause');
        assert.equal(err.cause.name, 'RenderPlanKernelError');
        assert.equal(err.cause.code, 'INVALID_SOURCE');
        assert.match(err.cause.message, /renderPlanKernelResolver returned no kernel/);
        return true;
      },
    );
  });
});

test('M132 without the RENDER namespace capability the core is not handed to runtime (resolver source stays empty)', () => {
  withClearedDefaultLayout(() => {
    const layoutCore = buildUnifiedCoreHandle({ capabilities: 0x02, includeFontStubs: false });
    const platform = createFakePlatform({});
    const resolverCalls = [];
    const assembly = createAir1RuntimeAssembly({
      platform,
      shaperWasmBytes: FONT_WASM,
      html: BOX_HTML,
      unifiedCore: layoutCore.handle,
      renderPlanKernelResolver(source) {
        resolverCalls.push(source);
        return null;
      },
    });
    try {
      assert.equal(assembly.runtime.renderPlanKernel, null);
      assert.equal(assembly.renderFrame(16).rendered, true);
      for (const source of resolverCalls) {
        assert.equal(source, undefined, 'layout-only core is not forwarded as a render-plan source');
      }
    } finally {
      closeHandle(assembly);
    }
  });
});

test('M132 pre-resolved render-plan kernel/bridge/core wins over RENDER-capable unifiedCore forwarding (P2-1)', () => {
  withClearedDefaultLayout(() => {
    const kernelHandle = {
      disposed: false,
      invoke(input) {
        return { via: 'kernel', input };
      },
      dispose() {
        return true;
      },
    };
    const bridge = {
      build(input) {
        return { via: 'bridge', input };
      },
    };
    const renderCoreHandle = {
      disposed: false,
      invoke(input) {
        return { via: 'core', input };
      },
      dispose() {
        return true;
      },
    };
    const variants = [
      ['renderPlanKernel', kernelHandle, 'kernel'],
      ['renderPlanBridge', bridge, 'bridge'],
      ['renderPlanCore', renderCoreHandle, 'core'],
    ];
    for (const [label, preResolved, via] of variants) {
      const { handle: coreHandle } = buildUnifiedCoreHandle();
      const resolverCalls = [];
      const assembly = createAir1RuntimeAssembly({
        platform: createFakePlatform({}),
        shaperWasmBytes: FONT_WASM,
        html: BOX_HTML,
        unifiedCore: coreHandle,
        renderPlanKernelResolver(source, deps) {
          resolverCalls.push(source);
          assert.notEqual(deps.unifiedCore, coreHandle, `${label}: raw unifiedCore must not be combined with a pre-resolved source`);
          return null;
        },
        [label]: preResolved,
      });
      try {
        assert.equal(resolverCalls.length, 0, `${label}: resolver unused when a pre-resolved source is supplied`);
        assert.equal(assembly.renderFrame(16).rendered, true, `${label}: frame renders`);
        assert.deepEqual(assembly.runtime.invokeRenderPlanKernel({ probe: label }), {
          via,
          input: { probe: label },
        });
      } finally {
        closeHandle(assembly);
      }
    }
  });
});

test('M132 null pre-resolved render-plan options count as absent so unifiedCore forwarding still applies (P2-1)', () => {
  withClearedDefaultLayout(() => {
    const { handle: coreHandle } = buildUnifiedCoreHandle();
    const resolverCalls = [];
    const fakeKernel = {
      disposed: false,
      invoke(input) {
        return { via: 'resolver', input };
      },
      dispose() {
        return true;
      },
    };
    const assembly = createAir1RuntimeAssembly({
      platform: createFakePlatform({}),
      shaperWasmBytes: FONT_WASM,
      html: BOX_HTML,
      unifiedCore: coreHandle,
      renderPlanKernel: null,
      renderPlanBridge: null,
      renderPlanCore: null,
      renderPlanKernelResolver(source) {
        resolverCalls.push(source);
        return fakeKernel;
      },
    });
    try {
      assert.equal(resolverCalls.length, 1);
      assert.equal(resolverCalls[0] && resolverCalls[0].unifiedCore, coreHandle, 'null pre-resolved options are treated as absent');
      assert.equal(assembly.runtime.renderPlanKernel, fakeKernel);
      assert.equal(assembly.renderFrame(16).rendered, true);
    } finally {
      closeHandle(assembly);
    }
  });
});

test('M132 createAssemblyFontEngine wraps shaperExports via createFontShaper({ exports }) and opens real faces', () => {
  const fontInstance = new WebAssembly.Instance(new WebAssembly.Module(FONT_WASM));
  const ttf = buildTestTtf();
  const engine = createAssemblyFontEngine({
    shaperExports: fontInstance.exports,
    fontBytes: ttf,
    fontFamily: 'TestSans',
  });
  try {
    assert.ok(engine.shaper instanceof AirFontShaper);
    assert.equal(engine.shaper.exports, fontInstance.exports);
    assert.equal(engine.faceOpened, true);
    const advance = engine.shaper.getAdvance({ family: 'TestSans', sizePx: 20 }, 65);
    assert.ok(Math.abs(advance - 12) < 1e-3, `expected A advance 12px, got ${advance}`);
  } finally {
    engine.dispose();
  }

  // Explicit shaperWasmBytes wins even when shaperExports is malformed.
  const fromBytes = createAssemblyFontEngine({
    shaperWasmBytes: FONT_WASM,
    shaperExports: { notExports: true },
  });
  try {
    assert.ok(fromBytes.shaper instanceof AirFontShaper);
  } finally {
    fromBytes.dispose();
  }

  // An explicitly empty shaperWasmBytes does not silently fall back to core exports.
  assert.throws(
    () => createAssemblyFontEngine({
      shaperWasmBytes: new Uint8Array(0),
      shaperExports: fontInstance.exports,
    }),
    (err) => err.name === 'AirAssemblyError' && err.code === AIR_ASSEMBLY_ERROR.SHAPER_REQUIRED,
  );
});
