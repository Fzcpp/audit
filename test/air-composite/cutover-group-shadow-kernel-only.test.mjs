// Cutover group-layer CSS shadow outset parsing to the value-core kernel only.
//
// Loads the real crates/audit-core/dist-v5/audit_core.wasm instance, installs a
// spy on `air_style_value_parse_shadow_list` on an exports view derived from
// `WebAssembly.Instance.exports` before `createValueCoreAdapter`, and binds via
// `setValueCoreAdapterProvider` (prior providers restored in `finally`).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  parseShadowOutsetInput,
  parseShadowOutset,
  computeGroupPaintBounds,
  shouldAllocateGroupLayer,
  setGroupBoundsKernel,
  getGroupBoundsKernel,
} from '../../src/air-composite/group-layer.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
  ValueCoreAdapterError,
  VALUE_CORE_ADAPTER_ERROR,
} from '../../src/air-style/value-core-adapter.mjs';

const WASM_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const GROUP_LAYER_URL = new URL('../../src/air-composite/group-layer.mjs', import.meta.url);
const coreModule = new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(WASM_URL))));

const EPS = 1e-4;
const SHADOW_EXPORT = 'air_style_value_parse_shadow_list';

function makeSpiedCore({ faultStatus = null } = {}) {
  const instance = new WebAssembly.Instance(coreModule, {});
  const real = instance.exports;
  let shadowCalls = 0;
  // `instance.exports` own properties are non-writable/non-configurable, so
  // shadow them via own properties on an Object.create(instance.exports) view
  // installed BEFORE createValueCoreAdapter.
  const exportsView = Object.create(real);
  Object.defineProperty(exportsView, 'memory', { value: real.memory, enumerable: true });
  Object.defineProperty(exportsView, SHADOW_EXPORT, {
    enumerable: true,
    value: (...args) => {
      shadowCalls += 1;
      const realStatus = real[SHADOW_EXPORT](...args);
      return faultStatus !== null ? faultStatus : realStatus;
    },
  });
  if (faultStatus !== null) {
    Object.defineProperty(exportsView, 'air_style_value_error_code', {
      enumerable: true,
      value: () => faultStatus,
    });
  }
  const binding = { exports: exportsView, memory: real.memory };
  return {
    instance,
    binding,
    adapter: createValueCoreAdapter(binding),
    shadowCalls: () => shadowCalls,
  };
}

function jsLayerReach(geom) {
  return (3 * Math.max(0, geom.blur)) / 2 + Math.abs(geom.spread) + Math.hypot(geom.offsetX, geom.offsetY);
}

// Literal CSS Backgrounds 3 / Text Decoration 3 shadow layer geometry:
// `[offsetX, offsetY, blur, spread, inset]` per comma-separated layer, hand
// derived from the CSS spec (length order: offset-x offset-y [blur [spread]]),
// `null` for invalid / empty / `none` declarations. Deliberately independent
// of the kernel and of the retired JS value module.
const SHADOW_SPECS = new Map([
  ['2px 3px 4px 5px rgba(0, 0, 0, 0.5)', [[2, 3, 4, 5, false]]],
  ['10px -20px 30px -5px inset', [[10, -20, 30, -5, true]]],
  ['inset 1px 2px 3px 4px red', [[1, 2, 3, 4, true]]],
  ['#00ff00 7px -8px 9px', [[7, -8, 9, 0, false]]],
  ['1px 2px', [[1, 2, 0, 0, false]]],
  ['0 4px 8px #123456', [[0, 4, 8, 0, false]]],
  ['rgba(0, 128, 255, 0.25) -12px 24px 36px 48px', [[-12, 24, 36, 48, false]]],
  ['inset 5px -6px 7px 8px', [[5, -6, 7, 8, true]]],
  ['2px 3px 4px, -6px 7px 8px 9px', [[2, 3, 4, 0, false], [-6, 7, 8, 9, false]]],
  [
    'inset 2px 4px 6px 8px rgba(255, 0, 0, 0.4), 10px 12px 14px blue, -3px -5px 6px',
    [[2, 4, 6, 8, true], [10, 12, 14, 0, false], [-3, -5, 6, 0, false]],
  ],
  [
    'rgba(10, 20, 30, 0.5) 1px 2px 3px 4px, inset rgb(200, 100, 50) -4px 6px 8px',
    [[1, 2, 3, 4, false], [-4, 6, 8, 0, true]],
  ],
  ['0 0 0, 20px 30px 10px 5px red', [[0, 0, 0, 0, false], [20, 30, 10, 5, false]]],
  ['2px 3px 4px 5px, 10px 0px 6px 2px inset', [[2, 3, 4, 5, false], [10, 0, 6, 2, true]]],
  ['inset 1px 2px 3px 4px red, 5px 6px 7px 8px blue', [[1, 2, 3, 4, true], [5, 6, 7, 8, false]]],
  ['2px 3px 4px rgba(0,0,0,0.5), -6px -7px 8px', [[2, 3, 4, 0, false], [-6, -7, 8, 0, false]]],
  ['3px -4px 5px 6px rgba(0,0,0,0.5)', [[3, -4, 5, 6, false]]],
  ['2px 3px 4px rgba(0,0,0,0.5)', [[2, 3, 4, 0, false]]],
  ['inset 2px 3px 4px red', [[2, 3, 4, 0, true]]],
  ['1px 2px 3px', [[1, 2, 3, 0, false]]],
  ['2px 3px 4px', [[2, 3, 4, 0, false]]],
  ['1px 2px 3px, 4px 5px 6px', [[1, 2, 3, 0, false], [4, 5, 6, 0, false]]],
  // Invalid / empty / `none` declarations (kernel status 1/2).
  ['not-a-shadow', null],
  ['1px', null],
  ['1px 2px 3px 4px 5px', null],
  ['1px 2px, bad-layer', null],
  ['inset inset 1px 2px', null],
  ['', null],
  ['   ', null],
  ['none', null],
  ['1em 2px 3px', null],
  ['invalid shadow here', null],
]);

function shadowSpecLayers(text) {
  if (!SHADOW_SPECS.has(text)) throw new Error(`missing literal shadow spec for ${JSON.stringify(text)}`);
  return SHADOW_SPECS.get(text);
}

function expectedInputFromSpec(text) {
  const layers = shadowSpecLayers(text);
  if (!Array.isArray(layers) || layers.length !== 1) return null;
  const [offsetX, offsetY, blur, spread] = layers[0];
  return { offsetX, offsetY, blur: Math.max(0, blur), spread };
}

function expectedOutsetFromSpec(text, { boxShadow = false } = {}) {
  const layers = shadowSpecLayers(text);
  if (!Array.isArray(layers) || layers.length === 0) return 0;
  let best = 0;
  for (const [offsetX, offsetY, blur, spread, inset] of layers) {
    if (boxShadow && inset === true) continue;
    const reach = jsLayerReach({ offsetX, offsetY, blur, spread });
    if (reach > best) best = reach;
  }
  return best;
}

function assertClose(actual, expected, label) {
  assert.equal(typeof actual, 'number', `${label}: expected number, got ${typeof actual}`);
  assert.ok(
    Math.abs(actual - expected) <= EPS * Math.max(1, Math.abs(expected)),
    `${label}: expected ${expected} (±${EPS}), got ${actual}`,
  );
}

function assertInputMatchesSpec(actual, text) {
  const expected = expectedInputFromSpec(text);
  if (expected === null) {
    assert.equal(actual, null, `parseShadowOutsetInput(${JSON.stringify(text)}) should be null`);
    return;
  }
  assert.ok(actual !== null, `parseShadowOutsetInput(${JSON.stringify(text)}) should be non-null`);
  assertClose(actual.offsetX, expected.offsetX, 'offsetX');
  assertClose(actual.offsetY, expected.offsetY, 'offsetY');
  assertClose(actual.blur, expected.blur, 'blur');
  assertClose(actual.spread, expected.spread, 'spread');
}

function isUnboundOrKernelValueError(err) {
  return err instanceof ValueCoreAdapterError;
}

function expectedDesiredBounds(contentRect, children) {
  let x0 = contentRect.x;
  let y0 = contentRect.y;
  let x1 = contentRect.x + contentRect.width;
  let y1 = contentRect.y + contentRect.height;
  const grow = (g, rect) => {
    if (!Number.isFinite(g) || g <= 0) return;
    x0 = Math.min(x0, rect.x - g);
    y0 = Math.min(y0, rect.y - g);
    x1 = Math.max(x1, rect.x + rect.width + g);
    y1 = Math.max(y1, rect.y + rect.height + g);
  };
  for (const child of children) {
    const rect = child.bounds;
    const r = { x: rect[0], y: rect[1], width: rect[2], height: rect[3] };
    grow(expectedOutsetFromSpec(child.boxShadow, { boxShadow: true }), r);
    grow(expectedOutsetFromSpec(child.textShadow, { boxShadow: false }), r);
    if (child.dropShadowInner) {
      grow(expectedOutsetFromSpec(child.dropShadowInner, { boxShadow: false }), r);
    }
    if (child.blurPx) {
      grow(1.5 * child.blurPx, r);
    }
  }
  const ix0 = Math.floor(x0);
  const iy0 = Math.floor(y0);
  const ix1 = Math.ceil(x1);
  const iy1 = Math.ceil(y1);
  return { x: ix0, y: iy0, width: ix1 - ix0, height: iy1 - iy0 };
}

test('group-layer.mjs source has 0 legacy JS value-module imports, 0 node: imports, LF endings', () => {
  const raw = readFileSync(fileURLToPath(GROUP_LAYER_URL), 'utf8');
  assert.equal(raw.includes('\r'), false, 'CR characters forbidden');
  assert.equal(raw.includes(['values', 'mjs'].join('.')), false, 'legacy JS value module must not be referenced');
  assert.equal(/from\s+['"]node:|import\s*\(\s*['"]node:/.test(raw), false, 'node: imports forbidden');
});

test('bound kernel: single & comma-separated CSS shadows route through air_style_value_parse_shadow_list', () => {
  const prevProvider = getValueCoreAdapterProvider();
  const prevBoundsKernel = getGroupBoundsKernel();
  const spied = makeSpiedCore();
  try {
    setGroupBoundsKernel(null);
    setValueCoreAdapterProvider(spied.adapter);

    const singleCases = [
      '2px 3px 4px 5px rgba(0, 0, 0, 0.5)',
      '10px -20px 30px -5px inset',
      'inset 1px 2px 3px 4px red',
      '#00ff00 7px -8px 9px',
      '1px 2px',
      '0 4px 8px #123456',
      'rgba(0, 128, 255, 0.25) -12px 24px 36px 48px',
      'inset 5px -6px 7px 8px',
    ];
    for (const css of singleCases) {
      assertInputMatchesSpec(parseShadowOutsetInput(css), css);
      for (const boxShadow of [false, true]) {
        const expected = expectedOutsetFromSpec(css, { boxShadow });
        assertClose(
          parseShadowOutset(css, { boxShadow }),
          expected,
          `parseShadowOutset(${JSON.stringify(css)}, { boxShadow: ${boxShadow} })`,
        );
      }
    }

    const listCases = [
      '2px 3px 4px, -6px 7px 8px 9px',
      'inset 2px 4px 6px 8px rgba(255, 0, 0, 0.4), 10px 12px 14px blue, -3px -5px 6px',
      'rgba(10, 20, 30, 0.5) 1px 2px 3px 4px, inset rgb(200, 100, 50) -4px 6px 8px',
      '0 0 0, 20px 30px 10px 5px red',
    ];
    for (const css of listCases) {
      assert.equal(parseShadowOutsetInput(css), null, 'multi-layer list returns null from single-input helper');
      for (const boxShadow of [false, true]) {
        const expected = expectedOutsetFromSpec(css, { boxShadow });
        assertClose(
          parseShadowOutset(css, { boxShadow }),
          expected,
          `list parseShadowOutset(${JSON.stringify(css)}, { boxShadow: ${boxShadow} })`,
        );
      }
    }

    assert.ok(spied.shadowCalls() > 0, 'air_style_value_parse_shadow_list spy must be called');

    const groupKernelBinding = spied.binding;
    const beforeGroupKernelCalls = spied.shadowCalls();
    const kernelOutset = parseShadowOutset('2px 3px 4px 5px, 10px 0px 6px 2px inset', {
      boxShadow: true,
      groupBoundsKernel: groupKernelBinding,
    });
    assertClose(kernelOutset, expectedOutsetFromSpec('2px 3px 4px 5px, 10px 0px 6px 2px inset', { boxShadow: true }), 'kernel-bound group outset');
    assert.ok(spied.shadowCalls() > beforeGroupKernelCalls, 'group bounds kernel path still parses via value kernel');
  } finally {
    setGroupBoundsKernel(prevBoundsKernel);
    setValueCoreAdapterProvider(prevProvider);
  }
});

test('bound kernel: ordinary invalid CSS yields null / 0 outset (never throws) while adapter is consulted', () => {
  const prevProvider = getValueCoreAdapterProvider();
  const spied = makeSpiedCore();
  try {
    setValueCoreAdapterProvider(spied.adapter);
    const invalidCases = [
      'not-a-shadow',
      '1px',
      '1px 2px 3px 4px 5px',
      '1px 2px, bad-layer',
      'inset inset 1px 2px',
      '',
      '   ',
      'none',
      '1em 2px 3px',
    ];
    for (const css of invalidCases) {
      const before = spied.shadowCalls();
      assert.equal(parseShadowOutsetInput(css), null, `invalid input -> null: ${JSON.stringify(css)}`);
      assert.equal(parseShadowOutset(css), 0, `invalid outset -> 0: ${JSON.stringify(css)}`);
      assert.equal(parseShadowOutset(css, { boxShadow: true }), 0, `invalid box outset -> 0: ${JSON.stringify(css)}`);
      assert.ok(spied.shadowCalls() >= before, 'calls complete without throwing');
    }
    assert.ok(spied.shadowCalls() > 0, 'kernel shadow export invoked for invalid px strings');
  } finally {
    setValueCoreAdapterProvider(prevProvider);
  }
});

test('exported group outset helpers (computeGroupPaintBounds, shouldAllocateGroupLayer) use kernel shadow parsing', () => {
  const prevProvider = getValueCoreAdapterProvider();
  const prevBoundsKernel = getGroupBoundsKernel();
  const spied = makeSpiedCore();
  try {
    setValueCoreAdapterProvider(spied.adapter);
    setGroupBoundsKernel(null);
    const contentRect = { x: 10, y: 20, width: 100, height: 50 };
    const specs = [
      {
        bounds: [10, 20, 100, 50],
        boxShadow: 'inset 1px 2px 3px 4px red, 5px 6px 7px 8px blue',
        textShadow: '2px 3px 4px rgba(0,0,0,0.5), -6px -7px 8px',
        filter: 'drop-shadow(3px -4px 5px 6px rgba(0,0,0,0.5)) blur(4px)',
        dropShadowInner: '3px -4px 5px 6px rgba(0,0,0,0.5)',
        blurPx: 4,
      },
    ];
    const expected = expectedDesiredBounds(contentRect, specs);
    const beforeJs = spied.shadowCalls();
    const jsBounds = computeGroupPaintBounds(contentRect, specs, { groupBoundsKernel: null });
    assert.deepEqual(jsBounds, expected, 'JS-reach group bounds match spec-derived shadow geometry');
    assert.ok(spied.shadowCalls() > beforeJs, 'computeGroupPaintBounds (JS reach) calls kernel shadow parser');

    const beforeKernel = spied.shadowCalls();
    const kernelBounds = computeGroupPaintBounds(contentRect, specs, { groupBoundsKernel: spied.binding });
    assert.deepEqual(kernelBounds, expected, 'kernel-reach group bounds match spec-derived shadow geometry');
    assert.ok(spied.shadowCalls() > beforeKernel, 'computeGroupPaintBounds (group kernel) calls kernel shadow parser');

    setGroupBoundsKernel(spied.binding);
    assert.deepEqual(computeGroupPaintBounds(contentRect, specs), expected, 'ambient group bounds kernel matches');

    const beforeAlloc = spied.shadowCalls();
    assert.equal(shouldAllocateGroupLayer({ boxShadow: '2px 3px 4px rgba(0,0,0,0.5)' }), true);
    assert.equal(shouldAllocateGroupLayer({ boxShadow: 'inset 2px 3px 4px red' }), false);
    assert.equal(shouldAllocateGroupLayer({ textShadow: 'invalid shadow here' }), false);
    assert.ok(spied.shadowCalls() >= beforeAlloc + 3, 'shouldAllocateGroupLayer probes shadows via kernel');
  } finally {
    setGroupBoundsKernel(prevBoundsKernel);
    setValueCoreAdapterProvider(prevProvider);
  }
});

test('unbound value core adapter fails closed with typed ValueCoreAdapterError (never null/0/JS fallback)', () => {
  const prevProvider = getValueCoreAdapterProvider();
  const prevBoundsKernel = getGroupBoundsKernel();
  const spied = makeSpiedCore();
  try {
    setGroupBoundsKernel(null);
    setValueCoreAdapterProvider(null);

    assert.throws(() => parseShadowOutsetInput('1px 2px 3px'), isUnboundOrKernelValueError);
    assert.throws(() => parseShadowOutset('1px 2px 3px'), isUnboundOrKernelValueError);
    assert.throws(() => parseShadowOutset('1px 2px 3px', { boxShadow: true }), isUnboundOrKernelValueError);
    assert.throws(() => parseShadowOutset('inset 1px 2px 3px', { boxShadow: true }), isUnboundOrKernelValueError);
    assert.throws(() => parseShadowOutset('none'), isUnboundOrKernelValueError);

    let unboundErr = null;
    try {
      parseShadowOutset('1px 2px 3px');
    } catch (err) {
      unboundErr = err;
    }
    assert.ok(unboundErr instanceof ValueCoreAdapterError);
    assert.equal(typeof unboundErr.code, 'string');
    assert.equal(unboundErr.details.reason, 'value-core-adapter-unbound');

    const contentRect = { x: 0, y: 0, width: 40, height: 30 };
    assert.throws(
      () => computeGroupPaintBounds(contentRect, [{ bounds: [0, 0, 40, 30], boxShadow: '1px 2px 3px' }], { groupBoundsKernel: null }),
      isUnboundOrKernelValueError,
    );
    assert.throws(
      () => computeGroupPaintBounds(contentRect, [{ bounds: [0, 0, 40, 30], textShadow: '1px 2px 3px' }], { groupBoundsKernel: spied.binding }),
      isUnboundOrKernelValueError,
    );
    setGroupBoundsKernel(spied.binding);
    assert.throws(
      () => computeGroupPaintBounds(contentRect, [{ bounds: [0, 0, 40, 30], boxShadow: '1px 2px 3px' }]),
      isUnboundOrKernelValueError,
    );
    setGroupBoundsKernel(null);

    assert.throws(() => shouldAllocateGroupLayer({ boxShadow: '1px 2px 3px' }), isUnboundOrKernelValueError);
    assert.throws(() => shouldAllocateGroupLayer({ children: [{ textShadow: '1px 2px 3px' }] }), isUnboundOrKernelValueError);

    setValueCoreAdapterProvider(() => null);
    assert.throws(() => parseShadowOutsetInput('1px 2px'), isUnboundOrKernelValueError);
    assert.throws(() => parseShadowOutset('1px 2px'), isUnboundOrKernelValueError);

    // Structured object / tuple shapes do not parse CSS strings and stay usable.
    assert.deepEqual(parseShadowOutsetInput({ offsetX: 3, offsetY: 4 }), { offsetX: 3, offsetY: 4, blur: 0, spread: 0 });
    assert.equal(parseShadowOutset([3, 4, 0, 0]), 5);
  } finally {
    setGroupBoundsKernel(prevBoundsKernel);
    setValueCoreAdapterProvider(prevProvider);
  }
});

test('kernel fault injection (status 11 + air_style_value_error_code 11) throws ValueCoreAdapterError out of all shadow outset paths', () => {
  const prevProvider = getValueCoreAdapterProvider();
  const prevBoundsKernel = getGroupBoundsKernel();
  const spied = makeSpiedCore({ faultStatus: 11 });
  try {
    setValueCoreAdapterProvider(spied.adapter);
    setGroupBoundsKernel(null);

    const checkOob = (fn, label) => {
      let caught = null;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof ValueCoreAdapterError, `${label}: expected ValueCoreAdapterError, got ${String(caught)}`);
      assert.equal(caught.code, VALUE_CORE_ADAPTER_ERROR.OOB, `${label}: code OOB`);
      assert.equal(caught.status, 11, `${label}: status 11`);
      assert.equal(caught.kernelStatus, 11, `${label}: kernelStatus 11`);
      assert.equal(caught.operation, 'parseShadowList', `${label}: operation parseShadowList`);
    };

    checkOob(() => parseShadowOutsetInput('2px 3px 4px'), 'parseShadowOutsetInput string');
    checkOob(() => parseShadowOutset('2px 3px 4px'), 'parseShadowOutset string');
    checkOob(() => parseShadowOutset('2px 3px 4px', { boxShadow: true }), 'parseShadowOutset boxShadow string');
    checkOob(() => parseShadowOutset('1px 2px 3px, 4px 5px 6px'), 'parseShadowOutset list string');

    const contentRect = { x: 0, y: 0, width: 50, height: 40 };
    checkOob(
      () => computeGroupPaintBounds(contentRect, [{ bounds: [0, 0, 50, 40], boxShadow: '2px 3px 4px' }], { groupBoundsKernel: null }),
      'computeGroupPaintBounds JS branch',
    );
    checkOob(
      () => computeGroupPaintBounds(contentRect, [{ bounds: [0, 0, 50, 40], boxShadow: '2px 3px 4px' }], { groupBoundsKernel: spied.binding }),
      'computeGroupPaintBounds kernel branch',
    );
    setGroupBoundsKernel(spied.binding);
    checkOob(
      () => computeGroupPaintBounds(contentRect, [{ bounds: [0, 0, 50, 40], textShadow: '2px 3px 4px' }]),
      'computeGroupPaintBounds ambient kernel',
    );
    checkOob(
      () => computeGroupPaintBounds(contentRect, [{ bounds: [0, 0, 50, 40], filter: 'drop-shadow(2px 3px 4px red)' }]),
      'computeGroupPaintBounds drop-shadow filter',
    );
    setGroupBoundsKernel(null);

    checkOob(() => shouldAllocateGroupLayer({ boxShadow: '2px 3px 4px' }), 'shouldAllocateGroupLayer top boxShadow');
    checkOob(() => shouldAllocateGroupLayer({ children: [{ textShadow: '2px 3px 4px' }] }), 'shouldAllocateGroupLayer child textShadow');

    assert.ok(spied.shadowCalls() >= 10, `spy called on every faulting parse (got ${spied.shadowCalls()})`);

    // Non-ValueCoreAdapterError throws from the provider also surface as ValueCoreAdapterError.
    setValueCoreAdapterProvider(() => {
      throw new Error('provider exploded');
    });
    assert.throws(() => parseShadowOutsetInput('1px 2px'), isUnboundOrKernelValueError);
    assert.throws(() => parseShadowOutset('1px 2px'), isUnboundOrKernelValueError);
  } finally {
    setGroupBoundsKernel(prevBoundsKernel);
    setValueCoreAdapterProvider(prevProvider);
  }
});
