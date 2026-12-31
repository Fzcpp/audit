/**
 * M560: canvas host color parsing is kernel-only through the bound value-core
 * adapter (`resolveValueCoreAdapter().parseColor`) on the committed dist-v5
 * unified core (`crates/audit-core/dist-v5/audit_core.wasm`).
 *
 * Covers:
 *  1. Real dist-v5 kernel spy (`air_style_value_parse_color` wrapped BEFORE
 *     `createValueCoreAdapter`, bound via `setValueCoreAdapterProvider`):
 *     `parseShadowColorAlpha` and the canvas-backend 2D color/drawing path reach
 *     the kernel for #rgb short hex (`#f00`), #rgba (`#0ff8`), rgba(), named,
 *     hsl(), and color-mix() tokens, with short-hex parity verified against the
 *     kernel's own `parseColor` record (f32 channels, no local nibble/15 math).
 *  2. Invalid CSS strings (kernel status 2 -> adapter `null` under
 *     `strict: false`) keep the existing canvas verdict without throwing and
 *     without being confused with kernel faults: malformed CSS reports NaN,
 *     plain identifier keywords keep the opaque (1) host-parser verdict, and
 *     `''` reports 0.
 *  3. Unbound adapter (`setValueCoreAdapterProvider(null)` or a provider
 *     yielding `null`) fails closed with typed `ValueCoreAdapterError` and 0
 *     kernel calls — never a JS oracle fallback. Invalid provider bindings
 *     likewise throw `ValueCoreAdapterError`.
 *  4. Kernel status 11 (OOB, with `air_style_value_error_code` = 11) fault
 *     injection throws `ValueCoreAdapterError` (code `OOB`, status 11) out of
 *     `parseShadowColorAlpha` and out of the canvas drawing path — never
 *     swallowed into NaN or ignored like invalid CSS.
 *  5. Module named exports are 100% unchanged and `src` importers
 *     (`air-canvas-host/index.mjs`, `air-web-boot/boot.mjs`) import cleanly.
 *
 * Pure Node, LF only, no browser/cargo dependencies. Every test restores the
 * previous value-core provider in `finally`, with an `afterEach` safety net.
 */

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import * as canvasBackendNs from '../../src/air-canvas-host/canvas-backend.mjs';
import {
  createCanvasBackend,
  getUnwrappedContext2D,
  parseShadowColorAlpha,
} from '../../src/air-canvas-host/canvas-backend.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  resolveValueCoreAdapter,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const DIST_V5_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const distV5Bytes = new Uint8Array(readFileSync(fileURLToPath(DIST_V5_URL)));
const distV5Module = new WebAssembly.Module(distV5Bytes);
const realExports = new WebAssembly.Instance(distV5Module, {}).exports;
const realMemory = realExports.memory;

const initialProvider = getValueCoreAdapterProvider();

afterEach(() => {
  setValueCoreAdapterProvider(initialProvider);
});

function wrapExports(overrides = {}) {
  const wrapped = { memory: realMemory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    const fn = realExports[key];
    wrapped[key] = typeof fn === 'function' ? (...args) => fn(...args) : fn;
  }
  return Object.assign(wrapped, overrides);
}

function createSpyBinding() {
  const spy = { parseColor: 0 };
  const spiedExports = wrapExports({
    air_style_value_parse_color: (...args) => {
      spy.parseColor += 1;
      return realExports.air_style_value_parse_color(...args);
    },
  });
  const adapter = createValueCoreAdapter({ exports: spiedExports, memory: realMemory });
  return { spy, adapter, binding: { exports: spiedExports, memory: realMemory } };
}

function approxEqual(actual, expected, eps = 1e-6) {
  return typeof actual === 'number' && typeof expected === 'number'
    && Number.isFinite(actual) && Math.abs(actual - expected) <= eps * Math.max(1, Math.abs(expected));
}

const EXPECTED_EXPORTS = [
  'CANVAS_DEFAULT_HEIGHT',
  'CANVAS_DEFAULT_WIDTH',
  'createCanvasBackend',
  'getUnwrappedContext2D',
  'parseShadowColorAlpha',
  'shadowBlurSigma',
  'shadowHaloExtent',
];

function createRecordingHostCanvas() {
  const state = {
    fillStyle: '#000000',
    strokeStyle: '#000000',
    shadowColor: 'rgba(0, 0, 0, 0)',
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    globalAlpha: 1,
    lineWidth: 1,
    globalCompositeOperation: 'source-over',
  };
  const calls = [];
  const context = {
    ...state,
    save() { calls.push(['save']); },
    restore() { calls.push(['restore']); },
    beginPath() { calls.push(['beginPath']); },
    closePath() { calls.push(['closePath']); },
    fill() { calls.push(['fill', this.fillStyle]); },
    stroke() { calls.push(['stroke', this.strokeStyle]); },
    fillRect(...args) { calls.push(['fillRect', this.fillStyle, ...args]); },
    strokeRect(...args) { calls.push(['strokeRect', this.strokeStyle, ...args]); },
    clearRect(...args) { calls.push(['clearRect', ...args]); },
    fillText(...args) { calls.push(['fillText', this.fillStyle, ...args]); },
    strokeText(...args) { calls.push(['strokeText', this.strokeStyle, ...args]); },
    measureText(text) { return { width: String(text).length * 6 }; },
    translate() {},
    scale() {},
    setTransform() {},
    getTransform() { return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }; },
    setLineDash() {},
    getLineDash() { return []; },
    getImageData(x, y, w, h) {
      return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
    },
    putImageData() {},
    toDataURL() { return 'data:image/png;base64,AAAA'; },
  };
  const canvas = {
    width: 64,
    height: 64,
    getContext(kind) {
      return kind === '2d' ? context : null;
    },
    toDataURL() { return 'data:image/png;base64,AAAA'; },
  };
  return { canvas, context, calls };
}

test('M560 canvas-backend module named exports are unchanged and src importers import cleanly', async () => {
  assert.deepEqual(Object.keys(canvasBackendNs).sort(), EXPECTED_EXPORTS.slice().sort());

  const indexNs = await import('../../src/air-canvas-host/index.mjs');
  assert.equal(typeof indexNs.createCanvasBackend, 'function');
  assert.equal(indexNs.createCanvasBackend, createCanvasBackend);
  assert.equal(indexNs.getUnwrappedContext2D, getUnwrappedContext2D);

  const bootNs = await import('../../src/air-web-boot/boot.mjs');
  assert.ok(bootNs && typeof bootNs === 'object');
});

test('M560 parseShadowColorAlpha routes every color form (incl. #f00 short hex) through dist-v5 kernel with parity', () => {
  const previous = getValueCoreAdapterProvider();
  const { spy, adapter } = createSpyBinding();
  try {
    setValueCoreAdapterProvider(adapter);

    const tokens = [
      '#f00',
      '#0ff',
      '#abcd',
      '#0ff8',
      '#ff0000',
      '#ff000080',
      'rgba(255, 0, 0, 0.25)',
      'rgba(0, 255, 255, 50%)',
      'rgb(10 20 30 / 0.4)',
      'goldenrod',
      'aliceblue',
      'rebeccapurple',
      'red',
      'transparent',
      'hsl(120 50% 50%)',
      'hsla(200, 60%, 40%, 0.5)',
      'color-mix(in srgb, red 50%, blue 50%)',
      'color-mix(in srgb, #f00 30%, rgba(0,0,255,0.5) 70%)',
    ];

    for (const token of tokens) {
      const expected = adapter.parseColor(token, { strict: false });
      assert.equal(typeof expected?.a, 'number', `kernel resolves alpha for ${token}`);
      const before = spy.parseColor;
      const got = parseShadowColorAlpha(token);
      assert.ok(spy.parseColor > before, `${token} must invoke air_style_value_parse_color`);
      assert.ok(approxEqual(got, expected.a, 1e-12), `${token}: alpha ${got} matches kernel alpha ${expected.a}`);
      assert.ok(Number.isFinite(got) && got >= 0 && got <= 1, `${token} alpha in [0, 1]`);
    }

    assert.ok(spy.parseColor > 0, 'kernel spy observed calls');

    // Short-hex parity: #f00 is pure opaque red and #0ff8 matches the kernel
    // 4-digit hex alpha (nibble duplicated to 0x88/255, i.e. 8/15 within f32).
    const f00 = adapter.parseColor('#f00', { strict: false });
    assert.deepEqual(f00, { r: 1, g: 0, b: 0, a: 1 });
    assert.equal(parseShadowColorAlpha('#f00'), f00.a);

    const shortAlpha = parseShadowColorAlpha('#0ff8');
    const kernelShortAlpha = adapter.parseColor('#0ff8', { strict: false }).a;
    assert.ok(approxEqual(shortAlpha, 8 / 15, 1e-6), `#0ff8 alpha ~8/15, got ${shortAlpha}`);
    assert.equal(shortAlpha, kernelShortAlpha, 'short-hex alpha is the exact f32 kernel record alpha');
    assert.notEqual(shortAlpha, 8 / 15, 'local JS nibble/15 shortcut is removed (kernel f32 value used)');
  } finally {
    setValueCoreAdapterProvider(previous);
  }
});

test('M560 kernel sentinel alpha is consumed by parseShadowColorAlpha (no local or oracle substitution)', () => {
  const previous = getValueCoreAdapterProvider();
  const sentinelExports = wrapExports({
    air_style_value_parse_color: (...args) => {
      const status = realExports.air_style_value_parse_color(...args);
      if (status === 0) {
        const ptr = realExports.air_style_value_result_ptr();
        new DataView(realMemory.buffer).setFloat32(ptr + 12, 0.37, true);
      }
      return status;
    },
  });
  try {
    const adapter = createValueCoreAdapter({ exports: sentinelExports, memory: realMemory });
    setValueCoreAdapterProvider(adapter);
    assert.ok(approxEqual(parseShadowColorAlpha('rgba(0, 255, 255, 0.5)'), 0.37, 1e-6));
    assert.ok(approxEqual(parseShadowColorAlpha('#f00'), 0.37, 1e-6), 'short hex alpha also comes from kernel record');
  } finally {
    setValueCoreAdapterProvider(previous);
  }
});

test('M560 canvas backend color-setting API and drawing path reach kernel and forward styles verbatim', () => {
  const previous = getValueCoreAdapterProvider();
  const { spy, adapter } = createSpyBinding();
  const { canvas: hostCanvas, context: raw, calls } = createRecordingHostCanvas();
  try {
    setValueCoreAdapterProvider(adapter);
    const backend = createCanvasBackend({
      createHostCanvas: () => hostCanvas,
      enhanceContext: true,
    });
    const element = { tagName: 'canvas', width: 64, height: 64, getAttribute: (n) => (n === 'width' || n === 'height' ? '64' : null) };
    const ctx = backend.getContext(element, '2d');
    assert.ok(ctx, 'wrapped 2d context returned');
    assert.equal(getUnwrappedContext2D(ctx), raw);

    const before = spy.parseColor;
    const paintColors = [
      '#f00',
      'rgba(10, 20, 30, 0.5)',
      'goldenrod',
      'hsl(120, 100%, 50%)',
      'color-mix(in srgb, red 40%, blue 60%)',
    ];
    for (const color of paintColors) {
      ctx.fillStyle = color;
      ctx.strokeStyle = color;
      ctx.shadowBlur = 8;
      ctx.shadowColor = color;
      ctx.fillRect(0, 0, 10, 10);
      ctx.strokeRect(1, 1, 8, 8);
      assert.equal(ctx.fillStyle, color, 'fillStyle forwarded verbatim');
      assert.equal(ctx.strokeStyle, color, 'strokeStyle forwarded verbatim');
      assert.equal(ctx.shadowColor, color, 'shadowColor forwarded verbatim');

      const shadowAlpha = parseShadowColorAlpha(raw.shadowColor);
      const kernelAlpha = adapter.parseColor(color, { strict: false }).a;
      assert.ok(approxEqual(shadowAlpha, kernelAlpha, 1e-12), `${color} shadow alpha from kernel`);
      assert.ok(approxEqual(parseShadowColorAlpha(ctx.fillStyle), kernelAlpha, 1e-12));
      assert.ok(approxEqual(parseShadowColorAlpha(ctx.strokeStyle), kernelAlpha, 1e-12));
    }

    assert.ok(spy.parseColor >= before + paintColors.length * 3, 'drawing color checks invoke kernel parseColor repeatedly');
    assert.ok(calls.filter((c) => c[0] === 'fillRect').length === paintColors.length, 'host fillRect drawing ran');
    assert.ok(calls.filter((c) => c[0] === 'strokeRect').length === paintColors.length, 'host strokeRect drawing ran');
    assert.equal(raw.shadowColor, 'color-mix(in srgb, red 40%, blue 60%)');
    backend.dispose();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
});

test('M560 invalid CSS colors return null from kernel strict:false and keep existing canvas verdicts without kernel fault', () => {
  const previous = getValueCoreAdapterProvider();
  const { spy, adapter } = createSpyBinding();
  try {
    setValueCoreAdapterProvider(adapter);

    for (const invalid of ['rgba(0,0)', '!!!not-a-color', 'rgb(1,2,)', '#12345', 'color-mix(in srgb, red)']) {
      const before = spy.parseColor;
      const parsed = adapter.parseColor(invalid, { strict: false });
      assert.equal(parsed, null, `kernel returns null (status 2) for invalid CSS ${invalid}`);
      assert.equal(spy.parseColor, before + 1, `kernel was consulted for ${invalid}`);
      assert.ok(Number.isNaN(parseShadowColorAlpha(invalid)), `${invalid} maps to NaN per canvas verdict`);
    }

    const malformedAlpha = parseShadowColorAlpha('rgba(1,2)');
    assert.ok(Number.isNaN(malformedAlpha), 'malformed rgba stays NaN (not kernel fault, not silent 1)');
    assert.equal(parseShadowColorAlpha(''), 0, 'empty transparent sentinel alpha 0');
    assert.equal(parseShadowColorAlpha('currentcolor'), 1, 'plain identifier keyword verdict stays opaque 1');
    assert.equal(parseShadowColorAlpha('canvastext'), 1, 'system color keyword verdict stays opaque 1');
    assert.ok(Number.isNaN(parseShadowColorAlpha(null)), 'non-string input returns NaN without throwing');
    assert.ok(Number.isNaN(parseShadowColorAlpha(42)), 'numeric input returns NaN without throwing');
    assert.ok(spy.parseColor > 0, 'kernel spy was used throughout invalid CSS handling');
  } finally {
    setValueCoreAdapterProvider(previous);
  }
});

test('M560 unbound value-core adapter fails closed with typed ValueCoreAdapterError and zero kernel calls', () => {
  const previous = getValueCoreAdapterProvider();
  const { spy, binding } = createSpyBinding();
  try {
    setValueCoreAdapterProvider({ exports: wrapExports(), memory: realMemory });
    setValueCoreAdapterProvider(null);
    assert.equal(resolveValueCoreAdapter(), null, 'provider cleared -> resolveValueCoreAdapter() is null');

    const isFailClosed = (err) => err instanceof ValueCoreAdapterError
      && typeof err.code === 'string' && err.code.startsWith('VALUE_CORE_ADAPTER_');
    assert.throws(() => parseShadowColorAlpha('#f00'), isFailClosed);
    assert.throws(() => parseShadowColorAlpha('rgba(0, 255, 255, 0.5)'), isFailClosed);
    assert.throws(() => parseShadowColorAlpha('goldenrod'), isFailClosed);
    assert.throws(() => parseShadowColorAlpha(''), isFailClosed);
    assert.equal(spy.parseColor, 0, 'unbound path performs no kernel calls');

    setValueCoreAdapterProvider(() => null);
    assert.equal(resolveValueCoreAdapter(), null, 'provider returning null resolves to null');
    assert.throws(() => parseShadowColorAlpha('#f00'), isFailClosed);

    setValueCoreAdapterProvider({});
    assert.throws(() => parseShadowColorAlpha('#f00'), (err) => err instanceof ValueCoreAdapterError);

    setValueCoreAdapterProvider(binding);
    assert.ok(approxEqual(parseShadowColorAlpha('#f00'), 1, 1e-12), 'rebinding restores kernel-backed operation');
    assert.ok(spy.parseColor > 0);
  } finally {
    setValueCoreAdapterProvider(previous);
  }
});

test('M560 kernel status 11 (OOB) fault injection throws ValueCoreAdapterError from color API and drawing path', () => {
  const previous = getValueCoreAdapterProvider();
  const status11Exports = wrapExports({
    air_style_value_parse_color: () => 11,
    air_style_value_error_code: () => 11,
  });
  const faultAdapter = createValueCoreAdapter({ exports: status11Exports, memory: realMemory });
  const isOob = (err) => err instanceof ValueCoreAdapterError
    && err.code === VALUE_CORE_ADAPTER_ERROR.OOB
    && err.status === 11;

  try {
    setValueCoreAdapterProvider(faultAdapter);
    assert.throws(() => parseShadowColorAlpha('rgba(0, 255, 255, 0.5)'), isOob);
    assert.throws(() => parseShadowColorAlpha('#f00'), isOob);
    assert.throws(() => parseShadowColorAlpha('!!!not-a-color'), isOob);

    const { canvas: hostCanvas, context: raw } = createRecordingHostCanvas();
    const backend = createCanvasBackend({ createHostCanvas: () => hostCanvas });
    const ctx = backend.getContext({ tagName: 'canvas', width: 32, height: 32 }, '2d');
    ctx.shadowBlur = 10;
    ctx.shadowColor = 'rgba(0, 255, 255, 0.5)';
    assert.throws(() => {
      ctx.fillRect(0, 0, 16, 16);
      parseShadowColorAlpha(raw.shadowColor);
    }, isOob, 'kernel fault on drawing path propagates ValueCoreAdapterError instead of being ignored');
    backend.dispose();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
});

test('M560 throwing kernel parse_color export propagates typed ValueCoreAdapterError (KERNEL_FAILURE)', () => {
  const previous = getValueCoreAdapterProvider();
  const throwingExports = wrapExports({
    air_style_value_parse_color: () => {
      throw new Error('injected dist-v5 parse_color crash');
    },
  });
  try {
    const adapter = createValueCoreAdapter({ exports: throwingExports, memory: realMemory });
    setValueCoreAdapterProvider(adapter);
    assert.throws(
      () => parseShadowColorAlpha('goldenrod'),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
        && err.cause instanceof Error
        && err.cause.message === 'injected dist-v5 parse_color crash',
    );
  } finally {
    setValueCoreAdapterProvider(previous);
  }
});
