/**
 * M560: canvas host color parsing is kernel-only through the bound value-core
 * adapter (`resolveValueCoreAdapter().parseColor`) on the committed dist
 * unified core (`crates/audit-core/dist/audit_core.wasm`).
 *
 * Covers:
 *  1. Real dist kernel spy (`air_style_value_parse_color` wrapped BEFORE
 *     `createValueCoreAdapter`, bound via `setValueCoreAdapterProvider`):
 *     `parseShadowColorAlpha` AND draw calls alone (`fillRect`/`strokeRect`/
 *     `fillText`, with no manual helper calls inside draw assertions) reach
 *     `air_style_value_parse_color` for #rgb short hex (`#f00`), rgba(), named,
 *     hsl(), and color-mix() tokens across `enhanceContext` true and false and
 *     `shadowBlur` 0 and >0, with short-hex parity against the kernel record.
 *  2. Non-string fillStyle/strokeStyle (gradient/pattern objects) are skipped
 *     without parseColor calls and draw normally.
 *  3. Invalid CSS strings (kernel status 2 -> adapter `null` under
 *     `strict: false`) keep existing canvas verdicts without kernel fault:
 *     `parseShadowColorAlpha` reports NaN (malformed), 1 (plain identifier),
 *     0 (`''`), and draw calls with invalid CSS strings never throw and still
 *     reach the host draw (CSSOM ignore semantics stay host-owned).
 *  4. Unbound adapter (`setValueCoreAdapterProvider(null)` or a provider
 *     yielding `null`) fails closed with typed `ValueCoreAdapterError` and
 *     zero host draw calls — both at setters/parse helper and at draw preflight
 *     after setters ran while bound. Invalid provider bindings throw too.
 *  5. Kernel status 11 (OOB) fault injection throws `ValueCoreAdapterError`
 *     (code `OOB`, status 11) out of `parseShadowColorAlpha` and out of
 *     `ctx.fillRect`/`ctx.strokeRect` alone — both fault-before-setters and
 *     fault-after-setters-before-draw — with zero new host draw calls. A
 *     `ValueCoreAdapterError` thrown from a `shadowColor` getter is rethrown
 *     by every enclosing dirty/preflight catch (never swallowed to FULL_DIRTY).
 *  6. Module named exports are 100% unchanged and `src` importers
 *     (`air-canvas-host/canvas-backend.mjs`, `air-web-boot/boot.mjs`) import cleanly.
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

const DIST_V5_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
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
  const spy = { parseColor: 0, texts: [] };
  const decoder = new TextDecoder();
  const spiedExports = wrapExports({
    air_style_value_parse_color: (...args) => {
      spy.parseColor += 1;
      spy.texts.push(decoder.decode(new Uint8Array(realMemory.buffer, args[0], args[1])));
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
    filter: 'none',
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

function makeElement(size = 64) {
  return {
    tagName: 'canvas',
    width: size,
    height: size,
    getAttribute: (n) => (n === 'width' || n === 'height' ? String(size) : null),
  };
}

function isFailClosedAdapterError(err) {
  return err instanceof ValueCoreAdapterError
    && typeof err.code === 'string'
    && err.code.startsWith('VALUE_CORE_ADAPTER_');
}

function isOobError(err) {
  return err instanceof ValueCoreAdapterError
    && err.code === VALUE_CORE_ADAPTER_ERROR.OOB
    && err.status === 11;
}

test('M560 canvas-backend module named exports are unchanged and src importers import cleanly', async () => {
  assert.deepEqual(Object.keys(canvasBackendNs).sort(), EXPECTED_EXPORTS.slice().sort());

  const presenterNs = await import('../../src/air-canvas-host/texture-presenter.mjs');
  const errorsNs = await import('../../src/air-canvas-host/errors.mjs');
  assert.equal(typeof presenterNs.createCanvasTexturePresenter, 'function');
  assert.equal(typeof errorsNs.CANVAS_HOST_ERROR_CODES, 'object');

  const bootNs = await import('../../src/air-web-boot/boot.mjs');
  assert.ok(bootNs && typeof bootNs === 'object');
});

test('M560 parseShadowColorAlpha routes every color form (incl. #f00 short hex) through dist kernel with parity', () => {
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

test('M560 draw calls alone (fillRect/strokeRect/fillText) drive kernel parseColor across enhanceContext and shadowBlur modes', () => {
  const previous = getValueCoreAdapterProvider();
  const { spy, adapter } = createSpyBinding();
  try {
    setValueCoreAdapterProvider(adapter);
    const paintColors = [
      '#f00',
      'rgba(10, 20, 30, 0.5)',
      'goldenrod',
      'hsl(120, 100%, 50%)',
      'color-mix(in srgb, red 40%, blue 60%)',
    ];

    for (const enhanceContext of [false, true]) {
      for (const shadowBlur of [0, 8]) {
        for (const method of ['fillRect', 'strokeRect', 'fillText']) {
          for (const color of paintColors) {
            const { canvas: hostCanvas, context: raw, calls } = createRecordingHostCanvas();
            const backend = createCanvasBackend({
              createHostCanvas: () => hostCanvas,
              enhanceContext,
            });
            try {
              const ctx = backend.getContext(makeElement(64), '2d');
              assert.equal(getUnwrappedContext2D(ctx), raw);
              ctx.fillStyle = color;
              ctx.strokeStyle = color;
              ctx.shadowBlur = shadowBlur;
              ctx.shadowOffsetX = shadowBlur > 0 ? 2 : 0;
              ctx.shadowColor = color;

              const beforeSpy = spy.parseColor;
              const beforeDraws = calls.filter((c) => c[0] === method).length;
              if (method === 'fillText') ctx.fillText('hi', 2, 12);
              else if (method === 'strokeRect') ctx.strokeRect(1, 1, 8, 8);
              else ctx.fillRect(0, 0, 10, 10);

              assert.ok(
                spy.parseColor > beforeSpy,
                `draw ${method} alone must reach air_style_value_parse_color (enhance=${enhanceContext}, blur=${shadowBlur}, color=${color})`,
              );
              assert.equal(
                calls.filter((c) => c[0] === method).length,
                beforeDraws + 1,
                'host draw call forwarded',
              );
              assert.equal(ctx.fillStyle, color, 'fillStyle forwarded verbatim');
              assert.equal(ctx.strokeStyle, color, 'strokeStyle forwarded verbatim');
              assert.equal(ctx.shadowColor, color, 'shadowColor forwarded verbatim');
            } finally {
              backend.dispose();
            }
          }
        }
      }
    }
  } finally {
    setValueCoreAdapterProvider(previous);
  }
});

test('M560 non-string gradient/pattern fillStyle/strokeStyle skip parseColor and still draw when adapter is bound', () => {
  const previous = getValueCoreAdapterProvider();
  const { spy, adapter } = createSpyBinding();
  try {
    setValueCoreAdapterProvider(adapter);
    for (const enhanceContext of [false, true]) {
      const { canvas: hostCanvas, calls } = createRecordingHostCanvas();
      const backend = createCanvasBackend({ createHostCanvas: () => hostCanvas, enhanceContext });
      try {
        const ctx = backend.getContext(makeElement(64), '2d');
        const gradient = { addColorStop() {} };
        const pattern = { setTransform() {} };
        ctx.fillStyle = gradient;
        ctx.strokeStyle = pattern;
        const before = spy.parseColor;
        const beforeTexts = spy.texts.length;
        ctx.fillRect(0, 0, 10, 10);
        ctx.strokeRect(1, 1, 8, 8);
        const parsedTexts = spy.texts.slice(beforeTexts);
        assert.ok(spy.parseColor >= before, 'kernel spy counter monotonic');
        assert.ok(parsedTexts.length > 0, 'shadowColor string still parsed via kernel');
        assert.ok(
          parsedTexts.every((t) => t === 'rgba(0, 0, 0, 0)'),
          `only shadowColor string reaches parseColor, got ${JSON.stringify(parsedTexts)}`,
        );
        assert.equal(calls.filter((c) => c[0] === 'fillRect').length, 1);
        assert.equal(calls.filter((c) => c[0] === 'strokeRect').length, 1);
      } finally {
        backend.dispose();
      }
    }
  } finally {
    setValueCoreAdapterProvider(previous);
  }
});

test('M560 invalid CSS colors return null from kernel strict:false and keep existing canvas verdicts on helper and draw', () => {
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

    assert.ok(Number.isNaN(parseShadowColorAlpha('rgba(1,2)')));
    assert.equal(parseShadowColorAlpha(''), 0, 'empty transparent sentinel alpha 0');
    assert.equal(parseShadowColorAlpha('currentcolor'), 1, 'plain identifier keyword verdict stays opaque 1');
    assert.equal(parseShadowColorAlpha('canvastext'), 1, 'system color keyword verdict stays opaque 1');
    assert.ok(Number.isNaN(parseShadowColorAlpha(null)));
    assert.ok(Number.isNaN(parseShadowColorAlpha(42)));

    for (const enhanceContext of [false, true]) {
      for (const shadowBlur of [0, 6]) {
        const { canvas: hostCanvas, calls } = createRecordingHostCanvas();
        const backend = createCanvasBackend({ createHostCanvas: () => hostCanvas, enhanceContext });
        try {
          const ctx = backend.getContext(makeElement(64), '2d');
          ctx.fillStyle = '#00ff00';
          ctx.fillStyle = 'rgba(0,0)';
          ctx.strokeStyle = '!!!not-a-color';
          ctx.shadowBlur = shadowBlur;
          ctx.shadowColor = 'rgb(1,2,)';
          ctx.fillRect(0, 0, 10, 10);
          ctx.strokeRect(1, 1, 8, 8);
          assert.equal(calls.filter((c) => c[0] === 'fillRect').length, 1, 'invalid CSS draw reaches host without kernel fault');
          assert.equal(calls.filter((c) => c[0] === 'strokeRect').length, 1);
        } finally {
          backend.dispose();
        }
      }
    }
    assert.ok(spy.parseColor > 0, 'kernel spy was used throughout invalid CSS handling');
  } finally {
    setValueCoreAdapterProvider(previous);
  }
});

test('M560 unbound value-core adapter fails closed with typed ValueCoreAdapterError on helper, setters, and draw with 0 draws', () => {
  const previous = getValueCoreAdapterProvider();
  const { spy, adapter, binding } = createSpyBinding();
  try {
    for (const unbound of [null, () => null]) {
      for (const enhanceContext of [false, true]) {
        for (const shadowBlur of [0, 10]) {
          const { canvas: hostCanvas, calls } = createRecordingHostCanvas();
          setValueCoreAdapterProvider(adapter);
          const backend = createCanvasBackend({ createHostCanvas: () => hostCanvas, enhanceContext });
          try {
            const ctx = backend.getContext(makeElement(64), '2d');
            setValueCoreAdapterProvider(unbound);
            assert.equal(resolveValueCoreAdapter(), null);

            assert.throws(() => parseShadowColorAlpha('#f00'), isFailClosedAdapterError);
            assert.throws(() => ctx.fillRect(0, 0, 10, 10), isFailClosedAdapterError, 'draw alone unbound throws');
            assert.equal(calls.filter((c) => c[0] === 'fillRect').length, 0, 'unbound draw issues 0 host fillRect calls');

            setValueCoreAdapterProvider(adapter);
            ctx.fillStyle = '#f00';
            ctx.strokeStyle = 'rgba(0, 0, 255, 0.5)';
            ctx.shadowBlur = shadowBlur;
            ctx.shadowColor = 'goldenrod';
            const beforeDraws = calls.length;

            setValueCoreAdapterProvider(unbound);
            assert.throws(() => ctx.fillRect(0, 0, 10, 10), isFailClosedAdapterError, 'fillRect after setters while bound throws unbound');
            assert.throws(() => ctx.strokeRect(0, 0, 10, 10), isFailClosedAdapterError, 'strokeRect throws unbound');
            assert.equal(calls.length, beforeDraws, 'no new host calls when unbound preflight fails closed');
          } finally {
            backend.dispose();
          }
        }
      }
    }

    setValueCoreAdapterProvider(null);
    assert.throws(() => parseShadowColorAlpha('rgba(0, 255, 255, 0.5)'), isFailClosedAdapterError);
    assert.throws(() => parseShadowColorAlpha(''), isFailClosedAdapterError);
    setValueCoreAdapterProvider({});
    assert.throws(() => parseShadowColorAlpha('#f00'), isFailClosedAdapterError);

    setValueCoreAdapterProvider(binding);
    assert.ok(approxEqual(parseShadowColorAlpha('#f00'), 1, 1e-12), 'rebinding restores kernel-backed operation');
    assert.ok(spy.parseColor > 0);
  } finally {
    setValueCoreAdapterProvider(previous);
  }
});

test('M560 kernel status 11 (OOB) fault injection throws ValueCoreAdapterError from draw alone with 0 new host draws', () => {
  const previous = getValueCoreAdapterProvider();
  const status11Exports = wrapExports({
    air_style_value_parse_color: () => 11,
    air_style_value_error_code: () => 11,
  });
  const faultAdapter = createValueCoreAdapter({ exports: status11Exports, memory: realMemory });
  const { adapter: okAdapter } = createSpyBinding();

  try {
    setValueCoreAdapterProvider(faultAdapter);
    assert.throws(() => parseShadowColorAlpha('rgba(0, 255, 255, 0.5)'), isOobError);
    assert.throws(() => parseShadowColorAlpha('#f00'), isOobError);
    assert.throws(() => parseShadowColorAlpha('!!!not-a-color'), isOobError);

    for (const enhanceContext of [false, true]) {
      for (const shadowBlur of [0, 12]) {
        for (const method of ['fillRect', 'strokeRect', 'fillText']) {
          // Case A: fault active BEFORE color setters (setters themselves still forward to host).
          {
            const { canvas: hostCanvas, calls } = createRecordingHostCanvas();
            const backend = createCanvasBackend({ createHostCanvas: () => hostCanvas, enhanceContext });
            try {
              const ctx = backend.getContext(makeElement(64), '2d');
              setValueCoreAdapterProvider(faultAdapter);
              ctx.fillStyle = '#f00';
              ctx.strokeStyle = '#0f0';
              ctx.shadowBlur = shadowBlur;
              ctx.shadowColor = 'rgba(0, 255, 255, 0.5)';
              const beforeDraws = calls.filter((c) => ['fillRect', 'strokeRect', 'fillText'].includes(c[0])).length;
              const drawOnly = () => {
                if (method === 'fillText') ctx.fillText('x', 2, 12);
                else if (method === 'strokeRect') ctx.strokeRect(0, 0, 10, 10);
                else ctx.fillRect(0, 0, 10, 10);
              };
              assert.throws(drawOnly, isOobError, `fault-before-setters ${method} (enhance=${enhanceContext}, blur=${shadowBlur})`);
              assert.equal(
                calls.filter((c) => ['fillRect', 'strokeRect', 'fillText'].includes(c[0])).length,
                beforeDraws,
                'fault-before-setters causes 0 new host draw calls',
              );
            } finally {
              backend.dispose();
            }
          }

          // Case B: setters ran while kernel healthy, fault injected AFTER setters BEFORE draw.
          {
            const { canvas: hostCanvas, calls } = createRecordingHostCanvas();
            const backend = createCanvasBackend({ createHostCanvas: () => hostCanvas, enhanceContext });
            try {
              const ctx = backend.getContext(makeElement(64), '2d');
              setValueCoreAdapterProvider(okAdapter);
              ctx.fillStyle = '#f00';
              ctx.strokeStyle = 'rgba(10, 20, 30, 0.4)';
              ctx.shadowBlur = shadowBlur;
              ctx.shadowColor = 'hsl(200, 50%, 50%)';

              setValueCoreAdapterProvider(faultAdapter);
              const beforeDraws = calls.filter((c) => ['fillRect', 'strokeRect', 'fillText'].includes(c[0])).length;
              const drawOnly = () => {
                if (method === 'fillText') ctx.fillText('x', 2, 12);
                else if (method === 'strokeRect') ctx.strokeRect(0, 0, 10, 10);
                else ctx.fillRect(0, 0, 10, 10);
              };
              assert.throws(drawOnly, isOobError, `fault-after-setters ${method} (enhance=${enhanceContext}, blur=${shadowBlur})`);
              assert.equal(
                calls.filter((c) => ['fillRect', 'strokeRect', 'fillText'].includes(c[0])).length,
                beforeDraws,
                'fault-after-setters causes 0 new host draw calls (preflight before host draw)',
              );
            } finally {
              backend.dispose();
            }
          }
        }
      }
    }
  } finally {
    setValueCoreAdapterProvider(previous);
  }
});

test('M560 ValueCoreAdapterError thrown from shadowColor getter is rethrown out of draw preflight (never swallowed to FULL_DIRTY)', () => {
  const previous = getValueCoreAdapterProvider();
  const { adapter: okAdapter } = createSpyBinding();
  try {
    for (const enhanceContext of [false, true]) {
      for (const mode of ['status11', 'unbound']) {
        const status11Exports = wrapExports({
          air_style_value_parse_color: () => 11,
          air_style_value_error_code: () => 11,
        });
        const faultAdapter = createValueCoreAdapter({ exports: status11Exports, memory: realMemory });
        const { canvas: hostCanvas, context: raw, calls } = createRecordingHostCanvas();

        Object.defineProperty(raw, 'shadowColor', {
          configurable: true,
          get() {
            parseShadowColorAlpha('red');
            return 'red';
          },
        });

        setValueCoreAdapterProvider(okAdapter);
        const backend = createCanvasBackend({ createHostCanvas: () => hostCanvas, enhanceContext });
        try {
          const ctx = backend.getContext(makeElement(64), '2d');
          if (mode === 'status11') setValueCoreAdapterProvider(faultAdapter);
          else setValueCoreAdapterProvider(null);

          const beforeDraws = calls.filter((c) => c[0] === 'fillRect').length;
          let caught = null;
          try {
            ctx.fillRect(0, 0, 10, 10);
          } catch (err) {
            caught = err;
          }
          assert.ok(caught instanceof ValueCoreAdapterError, `expected ValueCoreAdapterError, got ${caught}`);
          if (mode === 'status11') assert.ok(isOobError(caught));
          assert.equal(
            calls.filter((c) => c[0] === 'fillRect').length,
            beforeDraws,
            'ValueCoreAdapterError from shadowColor getter yields 0 new host draws',
          );
        } finally {
          backend.dispose();
        }
      }
    }
  } finally {
    setValueCoreAdapterProvider(previous);
  }
});

test('M560 throwing kernel parse_color export propagates typed ValueCoreAdapterError (KERNEL_FAILURE) through draw', () => {
  const previous = getValueCoreAdapterProvider();
  const throwingExports = wrapExports({
    air_style_value_parse_color: () => {
      throw new Error('injected dist parse_color crash');
    },
  });
  const isKernelFailure = (err) => err instanceof ValueCoreAdapterError
    && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
    && err.cause instanceof Error
    && err.cause.message === 'injected dist parse_color crash';
  try {
    const adapter = createValueCoreAdapter({ exports: throwingExports, memory: realMemory });
    setValueCoreAdapterProvider(adapter);
    assert.throws(() => parseShadowColorAlpha('goldenrod'), isKernelFailure);

    for (const enhanceContext of [false, true]) {
      const { canvas: hostCanvas, calls } = createRecordingHostCanvas();
      const backend = createCanvasBackend({ createHostCanvas: () => hostCanvas, enhanceContext });
      try {
        const ctx = backend.getContext(makeElement(64), '2d');
        ctx.fillStyle = 'goldenrod';
        const beforeDraws = calls.filter((c) => c[0] === 'fillRect').length;
        assert.throws(() => ctx.fillRect(0, 0, 10, 10), isKernelFailure);
        assert.equal(calls.filter((c) => c[0] === 'fillRect').length, beforeDraws);
      } finally {
        backend.dispose();
      }
    }
  } finally {
    setValueCoreAdapterProvider(previous);
  }
});
