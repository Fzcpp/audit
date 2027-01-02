// CATCHSWALLOW P0-3: typed `ValueCoreAdapterError` kernel faults must fail
// closed (propagate) out of the background geometry / conic helpers and the
// assembly background collection + draw-boundary wrapper, never silently
// degrade to null / empty Map / "no background painted".
//
// Coverage:
//  1. background-geometry conic helpers (`conicProceduralParams`,
//     `conicParamsForLayers`, `conicParamsFromBackgroundImage`) rethrow a
//     typed `ValueCoreAdapterError` raised by the bound value-core provider
//     (provider function throwing + kernel export trap) instead of returning
//     null / an empty Map.
//  2. Non-kernel hostile input keeps the documented fail-safe contract: no
//     conic -> null / empty Map; throwing getters / iterators degrade; an
//     invalid CSS declaration still returns an empty Map. An unbound
//     provider (M162 VC3, no JS fallback) fails closed with a typed
//     `ValueCoreAdapterError` (`adapter-unbound`).
//  3. `applyBackgroundGeometryToPlan` / `applyKernelBackgroundGeometryToPlan`
//     propagate typed errors raised while resolving geometry instead of
//     swallowing them into `{ changed: false }` / `invalid: true`.
//  4. Assembly `collectBackgroundInfo` (the draw-boundary collector) rethrows
//     a typed `ValueCoreAdapterError` from the conic center / background
//     geometry kernel parse, and the wrapped `renderer.drawPlan` rethrows a
//     typed `ValueCoreAdapterError` raised during the retile / repack path
//     while non-kernel errors keep the legacy full-plan fallback.
//  5. The normal (unfaulted) value-core adapter keeps producing conic params
//     and retiled plans byte-identical to the pre-fix behavior, and the
//     provider is restored between tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  applyBackgroundGeometryToPlan,
  applyKernelBackgroundGeometryToPlan,
  backgroundGeometryForNode,
  conicParamsForLayers,
  conicParamsFromBackgroundImage,
  conicProceduralParams,
  resolveBackgroundGeometry,
  resolveBackgroundPositionPx,
  resolveBackgroundSizePx,
  resolveLayerImageGeometry,
} from '../../src/air-assembly/background-geometry.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { createFakePlatform, createMockGL2, readFontShaperWasm } from './helpers.mjs';

const WASM = readFontShaperWasm();
const CORE_WASM_BYTES = fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const CORE_EXPORTS = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM_BYTES), {}).exports;
const VIEWPORT = { width: 800, height: 600, dpr: 1 };

const INITIAL_PROVIDER = getValueCoreAdapterProvider();

test.afterEach(() => {
  setValueCoreAdapterProvider(INITIAL_PROVIDER);
});

function withProvider(provider, fn) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(provider);
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
}

function assertTypedFault(err, label) {
  assert.ok(err instanceof ValueCoreAdapterError, `${label}: expected ValueCoreAdapterError, got ${err && err.name}: ${err && err.message}`);
  assert.equal(err.code, VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE, `${label}: expected KERNEL_FAILURE code`);
}

// Provider that throws a typed error before any binding is resolved: exercises
// the fail-closed contract even when the value core surface is unavailable.
function throwingProvider() {
  throw new ValueCoreAdapterError('value core provider exploded', VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE, {
    reason: 'test-provider-throw',
  });
}

// Real adapter over dist exports with one kernel export replaced by a trap,
// mirroring a genuine wasm kernel failure (the adapter wraps it into a typed
// KERNEL_FAILURE error).
function trapAdapter(faultName) {
  const target = {};
  for (const name of Object.keys(CORE_EXPORTS)) {
    const value = CORE_EXPORTS[name];
    target[name] = name === faultName ? () => { throw new Error(`injected kernel trap: ${faultName}`); } : value;
  }
  return createValueCoreAdapter({ exports: target, memory: CORE_EXPORTS.memory });
}

function realAdapter() {
  return createValueCoreAdapter({ exports: CORE_EXPORTS, memory: CORE_EXPORTS.memory });
}

const CONIC_GRADIENT = Object.freeze({
  type: 'conic',
  angle: -90,
  descriptor: 'at 30% 70%',
  stops: [
    { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
    { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
  ],
});

const CONIC_LAYERS = Object.freeze([
  { type: 'gradient', gradient: CONIC_GRADIENT },
]);

const CONIC_TEXT = 'conic-gradient(from -90deg at 30% 70%, red, blue)';

// ---------------------------------------------------------------------------
// 1. background-geometry conic helpers: typed kernel faults propagate
// ---------------------------------------------------------------------------

test('CSC P0-3 conicProceduralParams rethrows ValueCoreAdapterError instead of returning null', () => {
  const providerFault = new ValueCoreAdapterError('provider fault', VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE, { reason: 'test' });
  withProvider(() => { throw providerFault; }, () => {
    let caught = null;
    try {
      conicProceduralParams(CONIC_GRADIENT);
    } catch (err) {
      caught = err;
    }
    assert.equal(caught, providerFault, 'the exact typed provider error propagates');
    assertTypedFault(caught, 'conicProceduralParams provider throw');
  });

  // A real kernel export trap (conic center `at ...` parse routes through
  // parseBackgroundPosition) must surface as a typed KERNEL_FAILURE.
  withProvider(trapAdapter('air_style_value_parse_background_position'), () => {
    assert.throws(
      () => conicProceduralParams(CONIC_GRADIENT),
      (err) => {
        assertTypedFault(err, 'conicProceduralParams kernel trap');
        return true;
      },
    );
  });
});

test('CSC P0-3 conicParamsForLayers rethrows ValueCoreAdapterError instead of returning an empty Map', () => {
  withProvider(throwingProvider, () => {
    assert.throws(
      () => conicParamsForLayers(CONIC_LAYERS),
      (err) => {
        assertTypedFault(err, 'conicParamsForLayers provider throw');
        return true;
      },
    );
  });

  withProvider(trapAdapter('air_style_value_parse_background_position'), () => {
    assert.throws(
      () => conicParamsForLayers(CONIC_LAYERS),
      (err) => {
        assertTypedFault(err, 'conicParamsForLayers kernel trap');
        return true;
      },
    );
  });
});

test('CSC P0-3 conicParamsFromBackgroundImage rethrows ValueCoreAdapterError instead of returning an empty Map', () => {
  withProvider(throwingProvider, () => {
    assert.throws(
      () => conicParamsFromBackgroundImage(CONIC_TEXT),
      (err) => {
        assertTypedFault(err, 'conicParamsFromBackgroundImage provider throw');
        return true;
      },
    );
  });

  withProvider(trapAdapter('air_style_value_parse_background_position'), () => {
    assert.throws(
      () => conicParamsFromBackgroundImage(CONIC_TEXT),
      (err) => {
        assertTypedFault(err, 'conicParamsFromBackgroundImage kernel trap');
        return true;
      },
    );
  });
});

test('CSC P0-3 non-conic geometry helpers propagate ValueCoreAdapterError (background-position / background-size)', () => {
  withProvider(trapAdapter('air_style_value_parse_background_position'), () => {
    assert.throws(
      () => resolveBackgroundGeometry(new Map([['background-position', '5px 6px']]), { layerCount: 1 }),
      (err) => {
        assertTypedFault(err, 'resolveBackgroundGeometry position trap');
        return true;
      },
    );
    assert.throws(
      () => backgroundGeometryForNode(
        { _lookupSideEntry: () => ({ effective: new Map([['background-position', '5px 6px']]) }) },
        {},
        null,
        { layerCount: 1 },
      ),
      (err) => {
        assertTypedFault(err, 'backgroundGeometryForNode position trap');
        return true;
      },
    );
  });

  withProvider(trapAdapter('air_style_value_parse_background_size'), () => {
    assert.throws(
      () => resolveBackgroundGeometry(new Map([['background-size', '20px 10px']]), { layerCount: 1 }),
      (err) => {
        assertTypedFault(err, 'resolveBackgroundGeometry size trap');
        return true;
      },
    );
  });
});

// ---------------------------------------------------------------------------
// 2. Non-kernel input keeps the documented fail-safe contract
// ---------------------------------------------------------------------------

test('CSC P0-3 non-kernel invalid input returns empty/null and hostile stops fail closed', () => {
  withProvider(realAdapter(), () => {
    assert.equal(conicProceduralParams(null), null);
    assert.equal(conicProceduralParams('conic'), null);
    assert.equal(conicParamsForLayers(null).size, 0);
    assert.equal(conicParamsFromBackgroundImage(null).size, 0);
    assert.equal(conicParamsFromBackgroundImage('not-a-gradient').size, 0, 'invalid CSS text -> empty Map');
    assert.equal(conicParamsFromBackgroundImage('linear-gradient(red, blue)').size, 0, 'non-conic layer -> empty Map');

    // Hostile gradient whose stops iterable throws: fails closed with
    // BackgroundGeometryError carrying the original cause.
    const hostileStops = [{ color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 }];
    hostileStops[Symbol.iterator] = () => { throw new Error('boom-iter'); };
    assert.throws(
      () => conicProceduralParams({ type: 'conic', angle: 0, stops: hostileStops }),
      (err) => err && err.name === 'BackgroundGeometryError' && err.code === 'AIR_ASSEMBLY_BG_CONIC_FAILED'
        && err.cause instanceof Error && err.cause.message === 'boom-iter',
    );
  });

  // M162 VC3: the background geometry parsers have no JS fallback; an unbound
  // provider fails closed with a typed ValueCoreAdapterError (adapter-unbound)
  // instead of silently resolving conic params through a JS parser.
  withProvider(null, () => {
    for (const [label, call] of [
      ['conicProceduralParams', () => conicProceduralParams(CONIC_GRADIENT)],
      ['conicParamsForLayers', () => conicParamsForLayers(CONIC_LAYERS)],
      ['conicParamsFromBackgroundImage', () => conicParamsFromBackgroundImage(CONIC_TEXT)],
    ]) {
      assert.throws(
        call,
        (err) => {
          assert.ok(err instanceof ValueCoreAdapterError, `${label}: expected ValueCoreAdapterError, got ${err && err.name}`);
          assert.equal(err.details && err.details.reason, 'adapter-unbound', `${label}: unbound adapter fails closed`);
          return true;
        },
      );
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Plan-apply boundaries propagate typed errors
// ---------------------------------------------------------------------------

function conicPlan() {
  return {
    items: [{
      kind: 2,
      role: 'gradient',
      nodeId: 6,
      rect: [0, 0, 44, 44],
      gradient: { kind: 'linear', angle: 0, stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }] },
    }],
    boxes: [],
    images: [],
    textRuns: [],
    backgroundLayers: [{
      nodeId: 6,
      layerCount: 1,
      layers: [{ index: 0, type: 'gradient', repeat: false, paint: 'single', itemIndex: 0, itemCount: 1 }],
    }],
    itemCount: 1,
    texturePages: [0],
  };
}

test('CSC P0-3 applyBackgroundGeometryToPlan propagates ValueCoreAdapterError from geometry resolution', () => {
  // The exported helpers the plan apply delegates to route size/position text
  // through the bound kernel: a kernel trap must propagate, never degrade to
  // a 0x0 / centered / null geometry record.
  withProvider(trapAdapter('air_style_value_parse_background_size'), () => {
    assert.throws(
      () => resolveBackgroundSizePx('20px 10px', { w: 100, h: 50 }, null, {}),
      (err) => {
        assertTypedFault(err, 'resolveBackgroundSizePx size trap');
        return true;
      },
    );
  });
  withProvider(trapAdapter('air_style_value_parse_background_position'), () => {
    assert.throws(
      () => resolveBackgroundPositionPx('5px 6px', { w: 100, h: 50 }, { w: 20, h: 10 }, {}),
      (err) => {
        assertTypedFault(err, 'resolveBackgroundPositionPx position trap');
        return true;
      },
    );
    assert.throws(
      () => resolveLayerImageGeometry(
        { x: 0, y: 0, w: 100, h: 50 },
        { size: '20px 10px', position: '5px 6px', repeat: 'no-repeat' },
        {},
        null,
        {},
      ),
      (err) => {
        assertTypedFault(err, 'resolveLayerImageGeometry position trap');
        return true;
      },
    );
  });

  // A typed error surfacing inside the plan-apply try (the catch previously
  // returned { changed: false } and dropped the background) must rethrow.
  const info = withProvider(realAdapter(), () => new Map([['6|', {
    geometry: resolveBackgroundGeometry(
      new Map([['background-size', '20px 10px'], ['background-position', '5px 6px'], ['background-repeat', 'no-repeat']]),
      { layerCount: 1, viewport: VIEWPORT },
    ),
    conic: null,
    viewport: VIEWPORT,
  }]]));
  const typed = new ValueCoreAdapterError('typed plan fault', VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE, { reason: 'test' });
  const hostilePlan = conicPlan();
  Object.defineProperty(hostilePlan, 'backgroundLayers', { enumerable: true, get() { throw typed; } });
  assert.throws(
    () => applyBackgroundGeometryToPlan(hostilePlan, info),
    (err) => {
      assert.equal(err, typed);
      return true;
    },
  );
});

test('CSC P0-3 applyKernelBackgroundGeometryToPlan propagates ValueCoreAdapterError instead of invalid:true', () => {
  const typed = new ValueCoreAdapterError('typed row fault', VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE, { reason: 'test' });
  const plan = {
    items: [],
    bgGeometry: [{
      nodeId: 6,
      layerIndex: 0,
      layerCount: 1,
      tileIndex: 0,
      tileCount: 1,
      layerKind: 2,
      layerKindName: 'gradient',
      sizeKind: 4,
      sizeKindName: 'explicit',
      repeatX: 2,
      repeatY: 2,
      repeatXName: 'no-repeat',
      repeatYName: 'no-repeat',
      clip: 1,
      clipName: 'border-box',
      origin: 2,
      originName: 'padding-box',
      flags: 0,
      keepLegacy: false,
      empty: false,
      tileBudget: false,
      clipText: false,
      tileRect: [5, 6, 20, 10],
      areaRect: [0, 0, 100, 50],
      imageRect: [5, 6, 20, 10],
    }],
  };
  Object.defineProperty(plan, 'backgroundLayers', { enumerable: true, get() { throw typed; } });
  assert.throws(
    () => applyKernelBackgroundGeometryToPlan(plan, { infoByKey: new Map() }),
    (err) => {
      assert.equal(err, typed);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// 4. Assembly: collectBackgroundInfo + drawPlan wrapper fail closed
// ---------------------------------------------------------------------------

// Load assembly.mjs with relative imports rewritten to absolute file URLs and
// one test-only hook exported for the module-internal collectBackgroundInfo,
// mirroring the established `loadAssemblyFilterHelpers` pattern in
// assembly-kernel-mode-and-filter.test.mjs.
let helperModulePromise = null;
const ASSEMBLY_URL = new URL('../../src/air-assembly/assembly.mjs', import.meta.url);
function loadAssemblyBackgroundHook() {
  if (helperModulePromise) return helperModulePromise;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csc-p03-asm-'));
  const filePath = path.join(dir, 'assembly-under-test.mjs');
  let source = fs.readFileSync(ASSEMBLY_URL, 'utf8');
  source = source.replace(/(from\s+['"])(\.[^'"]*)(['"])/g, (_m, pre, rel, post) => pre + new URL(rel, ASSEMBLY_URL.href).href + post);
  const anchor = '    const deps = {';
  assert.equal(source.split(anchor).length - 1, 1, 'collectBackgroundInfo anchor is unique');
  source = source.replace(anchor, '    globalThis.__cscP03CollectBackgroundInfo = collectBackgroundInfo;\n' + anchor);
  fs.writeFileSync(filePath, source, 'utf8');
  helperModulePromise = import(pathToFileURL(filePath).href)
    .then((mod) => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (_cleanupError) {
        // best-effort temp cleanup
      }
      return mod;
    });
  return helperModulePromise;
}

function buildAssembly(rules, html, factory = createAir1RuntimeAssembly) {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: VIEWPORT });
  const plans = [];
  const handle = factory({
    platform,
    shaperWasmBytes: WASM,
    html,
    precompiledRules: bakeCssTextsToPrecompiledTable(rules).bytes,
    unifiedCore: { exports: CORE_EXPORTS, memory: CORE_EXPORTS.memory },
    viewport: { width: VIEWPORT.width, height: VIEWPORT.height },
    composite: {
      present(ctx) {
        if (ctx && ctx.plan) plans.push(ctx.plan);
      },
    },
  });
  return { gl, handle, plans };
}

function closeHandle(handle) {
  try {
    if (handle) handle.dispose();
  } catch (_disposeError) {
    // best-effort teardown
  }
}

test('CSC P0-3 assembly collectBackgroundInfo rethrows ValueCoreAdapterError from the conic center parse', async () => {
  const mod = await loadAssemblyBackgroundHook();
  const { handle } = buildAssembly(
    ['#orb { width: 44px; height: 44px; background-image: conic-gradient(from -90deg at 30% 70%, red, blue); }'],
    '<div id="orb"></div>',
    mod.createAir1RuntimeAssembly,
  );
  try {
    handle.renderFrame(10);
    const orb = handle.doc.getElementById('orb');
    const layers = handle.styleResolver.getBackgroundLayers(orb);
    assert.ok(Array.isArray(layers) && layers.length === 1, 'resolver exposes the conic layer');
    const collect = globalThis.__cscP03CollectBackgroundInfo;
    assert.equal(typeof collect, 'function', 'test hook exported collectBackgroundInfo');

    // Normal adapter: collection succeeds and records the conic params.
    withProvider(realAdapter(), () => {
      assert.doesNotThrow(() => collect(orb, null, layers));
    });

    // Faulted provider: the typed error escapes instead of the catch silently
    // dropping the conic params.
    withProvider(throwingProvider, () => {
      assert.throws(
        () => collect(orb, null, layers),
        (err) => {
          assertTypedFault(err, 'collectBackgroundInfo provider throw');
          return true;
        },
      );
    });

    // Kernel export trap on the conic center parse: same fail-closed outcome.
    withProvider(trapAdapter('air_style_value_parse_background_position'), () => {
      assert.throws(
        () => collect(orb, null, layers),
        (err) => {
          assertTypedFault(err, 'collectBackgroundInfo kernel trap');
          return true;
        },
      );
    });

    // Hostile layer type getter propagates its error (no silent drop); null/empty args stay inert.
    withProvider(realAdapter(), () => {
      assert.throws(
        () => collect({ nodeId: 1 }, null, [{ get type() { throw new Error('boom-type'); } }]),
        (err) => err instanceof Error && err.message === 'boom-type',
      );
      assert.doesNotThrow(() => collect(null, null, layers));
      assert.doesNotThrow(() => collect(orb, null, null));
    });
  } finally {
    closeHandle(handle);
  }
});

test('CSC P0-3 wrapped renderer.drawPlan rethrows ValueCoreAdapterError from retile/repack instead of falling back', () => {
  const { handle, plans } = buildAssembly(
    ['#box { width: 100px; height: 50px; background-image: linear-gradient(red, blue); background-size: 20px 10px; background-position: 5px 6px; background-repeat: no-repeat; }'],
    '<div id="box"></div>',
  );
  try {
    assert.equal(handle.renderFrame(10).rendered, true, 'baseline frame renders');
    const captured = plans[0];
    assert.ok(captured && Array.isArray(captured.items) && captured.items.length === 1, 'captured kernel plan');
    assert.ok(Array.isArray(captured.bgGeometry) && captured.bgGeometry.length > 0, 'kernel bgGeometry rows present');

    // A kernel `parseColor` trap during the retile repack (`packRenderPlan`
    // -> batch normalizeStops -> parseColor) must escape the wrapper.
    const repackPlan = {
      ...captured,
      items: [{
        ...captured.items[0],
        gradient: { kind: 'linear', angle: 0, stops: [{ offset: 0, color: 'red' }, { offset: 1, color: 'blue' }] },
      }],
    };
    withProvider(trapAdapter('air_style_value_parse_color'), () => {
      assert.throws(
        () => handle.renderer.drawPlan(repackPlan, { buffer: new Float32Array(4000), instanceCount: 1 }, {}),
        (err) => {
          assertTypedFault(err, 'drawPlan wrapper parseColor trap');
          return true;
        },
      );
    });

    // A typed error raised inside the apply path (here a throwing getter on
    // the draw view) must also escape the wrapper instead of resetting to the
    // legacy plan.
    const typed = new ValueCoreAdapterError('typed draw fault', VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE, { reason: 'test' });
    const hostilePlan = { ...captured };
    Object.defineProperty(hostilePlan, 'backgroundLayers', { enumerable: true, get() { throw typed; } });
    assert.throws(
      () => handle.renderer.drawPlan(hostilePlan, { buffer: new Float32Array(4000), instanceCount: 1 }, {}),
      (err) => {
        assert.equal(err, typed, 'the typed error is rethrown unchanged');
        return true;
      },
    );

    // Non-kernel failure also fails closed: applyKernelBackgroundGeometryToPlan
    // wraps the plain error in BackgroundGeometryError and no fallback draw runs.
    const plain = new Error('non-kernel draw fault');
    const plainPlan = { ...captured };
    Object.defineProperty(plainPlan, 'backgroundLayers', { enumerable: true, get() { throw plain; } });
    assert.throws(
      () => handle.renderer.drawPlan(plainPlan, { buffer: new Float32Array(4000), instanceCount: 1 }, {}),
      (err) => err && err.name === 'BackgroundGeometryError' && err.code === 'AIR_ASSEMBLY_BG_KERNEL_GEOMETRY_FAILED'
        && err.cause === plain,
      'non-kernel draw-boundary error fails closed with cause',
    );

    // The normal wrapper path still retiles/paints without throwing.
    const normalPacked = { buffer: new Float32Array(4000), instanceCount: 1 };
    assert.doesNotThrow(() => {
      handle.renderer.drawPlan(captured, normalPacked, {});
    }, 'normal drawPlan path unaffected');
  } finally {
    closeHandle(handle);
  }
});

// ---------------------------------------------------------------------------
// 5. Normal path parity + provider restoration
// ---------------------------------------------------------------------------

test('CSC P0-3 normal value-core path produces the same conic params and retiled plan', () => {
  withProvider(realAdapter(), () => {
    const params = conicProceduralParams(CONIC_GRADIENT);
    assert.equal(params.kind, 'conic');
    assert.equal(params.angleDeg, 270);
    assert.equal(params.fromAngleDeg, -90);
    assert.deepEqual(params.center.x, { type: 'length', length: { value: 30, unit: '%' } });
    assert.deepEqual(params.center.y, { type: 'length', length: { value: 70, unit: '%' } });
    assert.deepEqual(params.stops.map((s) => s.offset), [0, 1]);

    const fromText = conicParamsFromBackgroundImage(CONIC_TEXT);
    assert.equal(fromText.size, 1);
    assert.equal(fromText.get(0).angleDeg, 270);
    const fromLayers = conicParamsForLayers(CONIC_LAYERS);
    assert.equal(fromLayers.size, 1);
    assert.equal(fromLayers.get(0).fromAngleDeg, -90);

    const info = new Map([['6|', {
      geometry: resolveBackgroundGeometry(
        new Map([
          ['background-size', '20px 10px'],
          ['background-position', '5px 6px'],
          ['background-repeat', 'no-repeat'],
        ]),
        { layerCount: 1, viewport: VIEWPORT },
      ),
      conic: null,
      viewport: VIEWPORT,
    }]]);
    const applied = applyBackgroundGeometryToPlan(conicPlan(), info);
    assert.equal(applied.changed, true);
    assert.deepEqual(applied.plan.items[0].rect, [5, 6, 20, 10], 'sized gradient retiled at the resolved rect');
  });

  assert.equal(getValueCoreAdapterProvider(), INITIAL_PROVIDER, 'provider restored after the test');
});
