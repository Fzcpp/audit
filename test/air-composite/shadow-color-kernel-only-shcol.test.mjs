// M141 SHCOL: composite drop-shadow / tint color strings parse kernel-only
// through the unified value core (`air_style_value_parse_color`, via
// `parseColorStringViaValueCore` in blur.mjs). The old 20-entry
// NAMED_SHADOW_COLORS table and the hand-written rgba()/hex parsers are gone.
//
// The committed unified core `crates/audit-core/dist/audit_core.wasm` is
// instantiated through `node:fs` + `WebAssembly` and installed as the
// module-level provider with `setValueCoreAdapterProvider`; the previous
// provider is restored in `afterEach`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
  ValueCoreAdapterError,
  VALUE_CORE_ADAPTER_ERROR,
} from '../../src/air-style/value-core-adapter.mjs';
import { normalizeTintColor } from '../../src/air-composite/blur.mjs';
import { buildFilterState } from '../../src/air-composite/filters.mjs';
import {
  computeElementFilterRegion,
  createElementFilterPass,
  ELEMENT_FILTER_ERROR_CODES,
} from '../../src/air-composite/filter-exec.mjs';
import { createBackdropBlurPass } from '../../src/air-composite/backdrop-blur-pass.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { createMockGL } from './helpers.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const wasmModule = new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH)));
const realExports = new WebAssembly.Instance(wasmModule, {}).exports;
const realBinding = { exports: realExports, memory: realExports.memory };

const INITIAL_PROVIDER = getValueCoreAdapterProvider();
test.afterEach(() => {
  setValueCoreAdapterProvider(INITIAL_PROVIDER);
});

// Kernel color records are f32; expected literals are pinned to the exact
// f32 values of the spec channels so the assertions are exact, not tolerant.
const COMPOSITE_IMPORT_ALLOWLISTS = new Map([
  ['filter-exec.mjs', new Set([
    '../air-contracts/scene-validate.mjs',
    './blur.mjs',
    '../air-style/value-core-adapter.mjs',
    './fbo-pool.mjs',
    './backdrop-blur-pass.mjs',
    './filters.mjs',
    './group-layer.mjs',
    './gl-state-tracker.mjs',
  ])],
  ['blur.mjs', new Set([
    './fbo-pool.mjs',
    '../air-style/value-core-adapter.mjs',
    './gl-state-tracker.mjs',
  ])],
  ['backdrop-blur-pass.mjs', new Set([
    '../air-contracts/scene-validate.mjs',
    './blur.mjs',
    './fbo-pool.mjs',
    '../air-style/value-core-adapter.mjs',
    './gl-state-tracker.mjs',
  ])],
]);

function collectImportSpecifiers(source) {
  const specs = [];
  for (const match of source.matchAll(/^\s*(?:import|export)\s+(?:[\w*\s{},$]+)\s+from\s+['"]([^'"]+)['"]/gm)) {
    specs.push(match[1]);
  }
  for (const match of source.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) {
    specs.push(match[1]);
  }
  for (const match of source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    specs.push(match[1]);
  }
  return specs;
}

function isAllowlistedSpecifier(allowed, specifier) {
  return allowed.has(specifier);
}

const f32 = (value) => Math.fround(value);
const HEX_FF8800 = [1, f32(136 / 255), 0, 1];
const HEX_FF880080 = [1, f32(136 / 255), 0, f32(128 / 255)];
const REBECCAPURPLE = [f32(0.4), f32(0.2), f32(0.6), 1];
const RGB_255_136_0 = [1, f32(136 / 255), 0, 1];
const RGBA_HALF = [1, f32(136 / 255), 0, 0.5];

function withProvider(provider, fn) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(provider);
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
}

function makeSpiedCore({ faultStatus = null } = {}) {
  const instance = new WebAssembly.Instance(wasmModule, {});
  const real = instance.exports;
  const counts = { parseColor: 0 };
  const exportsView = Object.create(real);
  Object.defineProperty(exportsView, 'memory', { value: real.memory, enumerable: true });
  Object.defineProperty(exportsView, 'air_style_value_parse_color', {
    enumerable: true,
    value: (...args) => {
      counts.parseColor += 1;
      const realStatus = real.air_style_value_parse_color(...args);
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
    binding,
    adapter: createValueCoreAdapter(binding),
    counts,
  };
}

function shadowItem(colorValue) {
  const state = buildFilterState({
    functions: [{ name: 'drop-shadow', value: { type: 'drop-shadow', offsetX: 1, offsetY: 2, blur: 0, color: colorValue } }],
  });
  return {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 7,
    rect: [100, 50, 80, 40],
    bounds: [100, 50, 80, 40],
    radius: [0, 0, 0, 0],
    matrix: [1, 0, 0, 1, 0, 0],
    clipRect: null,
    opacity: 1,
    blur: 0,
    extra: [0, 0, 0, 0],
    filterState: state,
    filter: {
      blur: 0,
      blurPx: 0,
      steps: state.steps,
      alpha: state.alpha,
      filterAlpha: state.filterAlpha,
      needsOffscreenPass: state.needsOffscreenPass,
      supported: state.supported,
      unsupported: state.unsupported,
      state,
    },
  };
}

function shadowStringItem(cssShadow) {
  const state = buildFilterState({ functions: [{ name: 'drop-shadow', value: cssShadow }] });
  const item = shadowItem({ r: 0, g: 0, b: 0, a: 1 });
  item.filterState = state;
  item.filter = {
    ...item.filter,
    steps: state.steps,
    alpha: state.alpha,
    filterAlpha: state.filterAlpha,
    needsOffscreenPass: state.needsOffscreenPass,
    supported: state.supported,
    unsupported: state.unsupported,
    state,
  };
  return item;
}

function shadowColorOf(item) {
  return computeElementFilterRegion(item, { viewport: [0, 0, 320, 240] }).shadows[0].color;
}

test('SHCOL: named/hex/rgb()/rgba() strings normalize to canonical RGBA literals through the bound kernel', () => {
  withProvider(realBinding, () => {
    assert.deepEqual(normalizeTintColor('rebeccapurple'), REBECCAPURPLE);
    assert.deepEqual(normalizeTintColor('transparent'), [0, 0, 0, 0]);
    assert.deepEqual(normalizeTintColor('#ff8800'), HEX_FF8800);
    assert.deepEqual(normalizeTintColor('#ff880080'), HEX_FF880080);
    assert.deepEqual(normalizeTintColor('rgb(255, 136, 0)'), RGB_255_136_0);
    assert.deepEqual(normalizeTintColor('rgba(255, 136, 0, 0.5)'), RGBA_HALF);
    assert.deepEqual(normalizeTintColor('#f80'), HEX_FF8800);
  });
});

test('SHCOL: drop-shadow color strings (named, hex, transparent, rgb/rgba) resolve through the kernel', () => {
  withProvider(realBinding, () => {
    assert.deepEqual(shadowColorOf(shadowItem('rebeccapurple')), REBECCAPURPLE);
    assert.deepEqual(shadowColorOf(shadowItem('transparent')), [0, 0, 0, 0]);
    assert.deepEqual(shadowColorOf(shadowItem('#ff8800')), HEX_FF8800);
    assert.deepEqual(shadowColorOf(shadowItem('#ff880080')), HEX_FF880080);
    assert.deepEqual(shadowColorOf(shadowItem('rgb(255, 136, 0)')), RGB_255_136_0);
    assert.deepEqual(shadowColorOf(shadowItem('rgba(255, 136, 0, 0.5)')), RGBA_HALF);

    // CSS string drop-shadow seat (tokenizer path -> parseColorToken).
    assert.deepEqual(shadowColorOf(shadowStringItem('2px 3px 0 rebeccapurple')), REBECCAPURPLE);
    assert.deepEqual(shadowColorOf(shadowStringItem('2px 3px 0 #ff8800')), HEX_FF8800);
    assert.deepEqual(shadowColorOf(shadowStringItem('2px 3px 0 rgba(255, 136, 0, 0.5)')), RGBA_HALF);
    assert.deepEqual(shadowColorOf(shadowStringItem('2px 3px 0 transparent')), [0, 0, 0, 0]);
  });
});

test('SHCOL: backdrop tintColor string reaches u_tintColor as the kernel record', () => {
  withProvider(realBinding, () => {
    const env = createMockGL({ defaultViewportWidth: 200, defaultViewportHeight: 150 });
    env.gl.viewport(0, 0, 200, 150);
    const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
    const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool, tintColor: '#ff880080' });
    const res = pass.apply([{ kind: 8, bounds: [10, 10, 40, 40], blur: 4, radius: 2, opacity: 1 }]);
    assert.equal(res.ok, true);
    const draws = env.state.drawHistory.filter((d) => d.uniforms && d.uniforms.u_tintColor);
    assert.equal(draws.length, 1);
    assert.deepEqual(draws[0].uniforms.u_tintColor, HEX_FF880080);

    pass.apply([{ kind: 8, bounds: [10, 10, 40, 40], blur: 4, radius: 2, opacity: 1 }], { tintColor: 'rebeccapurple' });
    const draws2 = env.state.drawHistory.filter((d) => d.uniforms && d.uniforms.u_tintColor);
    assert.deepEqual(draws2[1].uniforms.u_tintColor, REBECCAPURPLE);
  });
});

test('SHCOL: drop-shadow color reaches u_shadowColor as the kernel record', () => {
  withProvider(realBinding, () => {
    const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
    env.gl.viewport(0, 0, 320, 240);
    const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
    const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
    const res = pass.composite({
      viewport: { width: 320, height: 240, dpr: 1 },
      plan: { items: [shadowItem('#ff8800')] },
    });
    assert.equal(res.ok, true);
    const shadows = env.state.drawHistory.filter((d) => d.uniforms && d.uniforms.u_shadowColor !== undefined);
    assert.equal(shadows.length, 1);
    assert.deepEqual(shadows[0].uniforms.u_shadowColor, HEX_FF8800);
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
  });
});

test('SHCOL: spy proves every color string path invokes air_style_value_parse_color', () => {
  const spied = makeSpiedCore();
  withProvider(spied.adapter, () => {
    spied.counts.parseColor = 0;
    normalizeTintColor('#ff8800');
    assert.equal(spied.counts.parseColor, 1, 'blur normalizeTintColor hit parse_color once');
    shadowColorOf(shadowItem('rebeccapurple'));
    assert.equal(spied.counts.parseColor, 2, 'drop-shadow color string hit parse_color');
    shadowColorOf(shadowStringItem('2px 3px 0 rgb(255, 136, 0)'));
    assert.equal(spied.counts.parseColor, 3, 'drop-shadow CSS token hit parse_color');
  });
});

test('SHCOL: kernel fault (status 11) propagates ValueCoreAdapterError out of every color entry (never null/black)', () => {
  const spied = makeSpiedCore({ faultStatus: 11 });
  withProvider(spied.adapter, () => {
    const check = (fn, label) => {
      let caught = null;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof ValueCoreAdapterError, `${label}: expected ValueCoreAdapterError, got ${String(caught)}`);
      assert.equal(caught.code, VALUE_CORE_ADAPTER_ERROR.OOB, `${label}: code OOB`);
      assert.equal(caught.status, 11, `${label}: status 11`);
    };

    check(() => normalizeTintColor('#ff8800'), 'blur normalizeTintColor hex');
    check(() => normalizeTintColor('rebeccapurple'), 'blur normalizeTintColor named');
    check(() => shadowColorOf(shadowItem('#ff8800')), 'drop-shadow structured color string');
    check(() => shadowColorOf(shadowStringItem('2px 3px 0 rebeccapurple')), 'drop-shadow CSS token color');

    const env = createMockGL({ defaultViewportWidth: 200, defaultViewportHeight: 150 });
    env.gl.viewport(0, 0, 200, 150);
    check(() => createBackdropBlurPass({ gl: env.gl, tintColor: '#ff8800' }), 'backdrop factory tintColor');

    const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
    const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
    check(
      () => pass.apply([{ kind: 8, bounds: [10, 10, 40, 40], blur: 4, radius: 2, opacity: 1 }], { tintColor: 'rebeccapurple' }),
      'backdrop per-call tintColor',
    );
    assert.ok(spied.counts.parseColor >= 6, `parse_color spy invoked on every fault (got ${spied.counts.parseColor})`);
  });
});

test('SHCOL: provider throw and unbound provider fail closed with ValueCoreAdapterError (no JS fallback)', () => {
  const providerThrow = () => {
    throw new ValueCoreAdapterError(
      'injected provider fault',
      VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
      { reason: 'injected' },
    );
  };
  withProvider(providerThrow, () => {
    assert.throws(() => normalizeTintColor('#ff8800'), ValueCoreAdapterError);
    assert.throws(() => normalizeTintColor('rebeccapurple'), ValueCoreAdapterError);
    assert.throws(() => shadowColorOf(shadowItem('#ff8800')), ValueCoreAdapterError);
    const env = createMockGL({ defaultViewportWidth: 200, defaultViewportHeight: 150 });
    env.gl.viewport(0, 0, 200, 150);
    assert.throws(() => createBackdropBlurPass({ gl: env.gl, tintColor: '#ff8800' }), ValueCoreAdapterError);
  });

  withProvider(null, () => {
    assert.throws(
      () => normalizeTintColor('#ff8800'),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS
        && err.details.reason === 'value-core-adapter-unbound',
    );
    assert.throws(
      () => shadowColorOf(shadowItem('#ff8800')),
      (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    );
    const env = createMockGL({ defaultViewportWidth: 200, defaultViewportHeight: 150 });
    env.gl.viewport(0, 0, 200, 150);
    assert.throws(
      () => createBackdropBlurPass({ gl: env.gl, tintColor: '#ff8800' }),
      (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    );
  });
});

test('SHCOL: invalid color strings still fail closed (kernel null -> typed error, never default black)', () => {
  withProvider(realBinding, () => {
    assert.throws(() => normalizeTintColor('not-a-color'), TypeError);
    assert.throws(
      () => shadowColorOf(shadowItem('not-a-color')),
      (err) => err.code === ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
    );
    const env = createMockGL({ defaultViewportWidth: 200, defaultViewportHeight: 150 });
    env.gl.viewport(0, 0, 200, 150);
    const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
    const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
    assert.throws(
      () => pass.apply([{ kind: 8, bounds: [10, 10, 40, 40], blur: 4, radius: 2, opacity: 1 }], { tintColor: 'not-a-color' }),
      (err) => {
        assert.equal(err.name, 'BackdropBlurPassError');
        assert.ok(err instanceof TypeError);
        assert.ok(err.cause instanceof TypeError);
        assert.match(err.cause.message, /normalizeTintColor: unsupported color string 'not-a-color'/);
        return true;
      },
    );
    assert.equal(env.state.drawHistory.length, 0);
  });
});

test('SHCOL: composite sources no longer carry JS named color tables or hex/rgba parsers', () => {
  const read = (rel) => readFileSync(new URL(`../../src/air-composite/${rel}`, import.meta.url), 'utf8');
  const filterExec = read('filter-exec.mjs');
  const blur = read('blur.mjs');
  const backdrop = read('backdrop-blur-pass.mjs');

  assert.ok(!filterExec.includes('NAMED_SHADOW_COLORS'), 'filter-exec.mjs must not define NAMED_SHADOW_COLORS');
  assert.ok(!/\/\^rgba\?\\\(/.test(filterExec), 'filter-exec.mjs must not hand-parse rgba()');
  assert.ok(filterExec.includes('parseColorStringViaValueCore'), 'filter-exec.mjs routes color strings through the kernel helper');
  assert.ok(!blur.includes('parseInt('), 'blur.mjs must not hex-parse nibbles with parseInt');
  assert.ok(!/\^#\(\[0-9a-f\]/.test(blur), 'blur.mjs must not carry the hex regex');
  assert.ok(blur.includes('resolveValueCoreAdapter'), 'blur.mjs resolves the value core adapter');
  assert.ok(!backdrop.includes('NAMED_SHADOW_COLORS'), 'backdrop-blur-pass.mjs must not define NAMED_SHADOW_COLORS');
  for (const [name, source] of [['filter-exec.mjs', filterExec], ['blur.mjs', blur], ['backdrop-blur-pass.mjs', backdrop]]) {
    assert.ok(!/from\s+['"]node:/.test(source), `${name}: zero node: imports`);
    assert.ok(!source.includes('\r'), `${name}: LF endings`);
    const allowed = COMPOSITE_IMPORT_ALLOWLISTS.get(name);
    assert.ok(allowed instanceof Set, `${name}: allowlist present`);
    const specs = collectImportSpecifiers(source);
    assert.deepEqual([...new Set(specs)].sort(), [...allowed].sort(), `${name}: imports equal the allowlist`);
    for (const spec of specs) {
      assert.ok(isAllowlistedSpecifier(allowed, spec), `${name}: import specifier ${spec} is outside the allowlist`);
    }
    assert.equal(
      isAllowlistedSpecifier(allowed, './evil-external-value-parser.mjs'),
      false,
      `${name}: mutation self-check rejects an unknown external value parser`,
    );
  }
});
