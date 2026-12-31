// M527: route filters.mjs parseCssFilter through the value core adapter.
//
// The committed unified core `crates/audit-core/dist-v5/audit_core.wasm` is
// instantiated through `node:fs` + `WebAssembly` and installed as the
// module-level provider with `setValueCoreAdapterProvider`. The previous provider is restored in a
// `finally` after every test so no binding leaks across files.
//
// Layers:
//  1. Spy/counting exports prove `air_style_value_parse_filter` is called when
//     a provider is bound, and an unbound provider fails closed with typed
//     `ValueCoreAdapterError` without invoking the kernel or a JS fallback.
//  2. CSS Filter Effects §6 spec literals for valid filter chains (f32
//     tolerance <= 1e-5): blur, brightness, contrast, drop-shadow (incl. colour
//     and currentColor), grayscale, hue-rotate, invert, opacity, saturate,
//     sepia, url(#f), multi-step chains, >8 matrix steps and lengthCtx units.
//     Expected summaries/functions are handwritten spec literals — the retired
//     JS value parser oracle is gone; kernel adapter coverage of the same
//     inputs lives in test/air-style-kernel/cutover-final-filter-shadow-parse.test.mjs.
//  3. Invalid-chain partial diagnosis literals: the full chain returns kernel
//     status 2 -> null, then each token is re-parsed through the kernel and
//     invalid tokens keep their unsupported/warning diagnostics.
//  4. Fail-closed: a stub binding whose filter export throws or returns
//     status 11 raises a typed ValueCoreAdapterError out of parseCssFilter
//     instead of being swallowed into invalid-token warnings.
//
// Known kernel boundary (closed by M530): literal `vw` / `vh` filter lengths
// resolve through the kernel when a usable viewport is supplied and fail
// closed (null) without one; percent filter lengths stay rejected.
// `calc()` with vw/vh also works.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { FILTER_MAX_OPS, clamp01, parseCssFilter } from '../../src/air-composite/filters.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);
const wasmBytes = await readFile(WASM_PATH);
const wasmModule = new WebAssembly.Module(new Uint8Array(wasmBytes));
const realExports = new WebAssembly.Instance(wasmModule, {}).exports;
const realBinding = { exports: realExports, memory: realExports.memory };

const INITIAL_PROVIDER = getValueCoreAdapterProvider();
const EPS = 1e-5;

test.afterEach(() => {
  setValueCoreAdapterProvider(INITIAL_PROVIDER);
});

function approxEqual(actual, expected, eps = EPS) {
  return typeof actual === 'number' && typeof expected === 'number'
    && Math.abs(actual - expected) <= eps * Math.max(1, Math.abs(expected));
}

function wrapExports(overrides, counts) {
  const spied = { memory: realExports.memory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    const fn = realExports[key];
    spied[key] = (...args) => {
      if (counts && key === 'air_style_value_parse_filter') counts.parseFilter += 1;
      return fn(...args);
    };
  }
  if (overrides) Object.assign(spied, overrides);
  return spied;
}

function bindProvider(provider) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(provider);
  return () => setValueCoreAdapterProvider(previous);
}

// Recursive structural comparison: every number within the f32 tolerance,
// every string / boolean / null / key set exact.
function assertShapeParity(actual, expected, label, path = '') {
  const where = path ? `${label}${path}` : label;
  if (typeof expected === 'number') {
    assert.equal(typeof actual, 'number', `${where}: number expected, got ${typeof actual}`);
    assert.ok(
      approxEqual(actual, expected),
      `${where}: expected ${expected} ± ${EPS}, got ${actual}`,
    );
    return;
  }
  if (expected === null || typeof expected !== 'object') {
    assert.equal(actual, expected, `${where}: primitive mismatch`);
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${where}: array expected`);
    assert.equal(actual.length, expected.length, `${where}: length mismatch`);
    for (let i = 0; i < expected.length; i += 1) {
      assertShapeParity(actual[i], expected[i], label, `${path}[${i}]`);
    }
    return;
  }
  assert.ok(actual && typeof actual === 'object' && !Array.isArray(actual), `${where}: object expected`);
  const expectedKeys = Object.keys(expected).sort();
  const actualKeys = Object.keys(actual).sort();
  assert.deepEqual(actualKeys, expectedKeys, `${where}: key set mismatch`);
  for (const key of expectedKeys) {
    assertShapeParity(actual[key], expected[key], label, `${path}.${key}`);
  }
}

// CSS Filter Effects §6 spec literals: every expected summary/function entry
// is hand-verified against the CSS filter function definitions (blur length px,
// brightness/contrast/saturate/opacity unitless or %, grayscale/sepia/invert
// clamped 0..1, hue-rotate angle degrees, drop-shadow offsets/blur px + color,
// url() recorded unsupported, chains > FILTER_MAX_OPS matrix steps reported).
const COLOR_FUNCTIONS = new Set([
  'brightness', 'contrast', 'grayscale', 'sepia', 'saturate', 'hue-rotate', 'invert', 'opacity',
]);

const FILTER_DEFAULTS = Object.freeze({
  brightness: 1,
  grayscale: 0,
  contrast: 1,
  saturate: 1,
  sepia: 0,
  invert: 0,
  hueRotateDeg: 0,
  blurPx: 0,
  opacity: 1,
  supported: true,
  unsupported: [],
  functions: [],
  warnings: [],
});

function emptySummary() {
  return {
    ...FILTER_DEFAULTS,
    unsupported: [],
    functions: [],
    warnings: [],
  };
}

// Independent spec expectation builder: applies one parsed filter step to a
// summary. Steps are handwritten literal records (never produced by a JS parser).
function applySpecStep(result, step) {
  result.functions.push(step);
  const type = step.name;
  if (type === 'url') {
    if (!result.unsupported.includes('url')) result.unsupported.push('url');
    result.supported = false;
    return;
  }
  if (type === 'drop-shadow') return;
  if (type === 'blur') {
    result.blurPx += step.value;
    return;
  }
  if (type === 'hue-rotate') {
    result.hueRotateDeg += step.value;
    return;
  }
  if (!COLOR_FUNCTIONS.has(type)) return;
  switch (type) {
    case 'brightness':
      result.brightness *= step.value;
      break;
    case 'grayscale':
      result.grayscale = clamp01(1 - (1 - result.grayscale) * (1 - step.value));
      break;
    case 'contrast':
      result.contrast *= step.value;
      break;
    case 'saturate':
      result.saturate *= step.value;
      break;
    case 'sepia':
      result.sepia = clamp01(1 - (1 - result.sepia) * (1 - step.value));
      break;
    case 'invert':
      result.invert = clamp01(result.invert + step.value - 2 * result.invert * step.value);
      break;
    case 'opacity':
      result.opacity *= step.value;
      break;
    default:
      break;
  }
}

// Expected summaries per valid filter chain. Each entry lists the literal
// `functions[]` records; scalar summaries derive from them with the CSS §6
// composition rules above.
const VALID_EXPECTATIONS = [
  ['blur(2px)', { functions: [{ name: 'blur', value: 2, raw: 'blur(2px)' }] }],
  ['blur()', { functions: [{ name: 'blur', value: 0, raw: 'blur()' }] }],
  ['brightness(0.8)', { functions: [{ name: 'brightness', value: 0.8, raw: 'brightness(0.8)' }] }],
  ['brightness(80%)', { functions: [{ name: 'brightness', value: 0.8, raw: 'brightness(80%)' }] }],
  ['contrast(1.2)', { functions: [{ name: 'contrast', value: 1.2, raw: 'contrast(1.2)' }] }],
  ['drop-shadow(0 5px 6px rgba(0,0,0,0.35))', {
    functions: [{
      name: 'drop-shadow',
      value: { type: 'drop-shadow', offsetX: 0, offsetY: 5, blur: 6, color: { r: 0, g: 0, b: 0, a: 0.35 } },
      raw: 'drop-shadow(0 5px 6px rgba(0,0,0,0.35))',
    }],
  }],
  ['drop-shadow(2px 3px red)', {
    functions: [{
      name: 'drop-shadow',
      value: { type: 'drop-shadow', offsetX: 2, offsetY: 3, blur: 0, color: { r: 1, g: 0, b: 0, a: 1 } },
      raw: 'drop-shadow(2px 3px red)',
    }],
  }],
  ['drop-shadow(1px 2px 3px currentcolor)', {
    currentColor: { r: 0.25, g: 0.5, b: 0.75, a: 0.5 },
    functions: [{
      name: 'drop-shadow',
      value: { type: 'drop-shadow', offsetX: 1, offsetY: 2, blur: 3, color: { r: 0.25, g: 0.5, b: 0.75, a: 0.5 } },
      raw: 'drop-shadow(1px 2px 3px currentcolor)',
    }],
  }],
  ['drop-shadow(1em 2px 0 black)', {
    functions: [{
      name: 'drop-shadow',
      value: { type: 'drop-shadow', offsetX: 16, offsetY: 2, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 } },
      raw: 'drop-shadow(1em 2px 0 black)',
    }],
  }],
  ['grayscale(1)', { functions: [{ name: 'grayscale', value: 1, raw: 'grayscale(1)' }] }],
  ['grayscale(50%)', { functions: [{ name: 'grayscale', value: 0.5, raw: 'grayscale(50%)' }] }],
  ['hue-rotate(90deg)', { functions: [{ name: 'hue-rotate', value: 90, raw: 'hue-rotate(90deg)' }] }],
  ['hue-rotate(0.5turn)', { functions: [{ name: 'hue-rotate', value: 180, raw: 'hue-rotate(0.5turn)' }] }],
  ['hue-rotate(-1.5rad)', {
    functions: [{ name: 'hue-rotate', value: (-1.5 * 180) / Math.PI, raw: 'hue-rotate(-1.5rad)' }],
  }],
  ['invert(100%)', { functions: [{ name: 'invert', value: 1, raw: 'invert(100%)' }] }],
  ['opacity(0.5)', { functions: [{ name: 'opacity', value: 0.5, raw: 'opacity(0.5)' }] }],
  ['saturate(1.5)', { functions: [{ name: 'saturate', value: 1.5, raw: 'saturate(1.5)' }] }],
  ['sepia(0.5)', { functions: [{ name: 'sepia', value: 0.5, raw: 'sepia(0.5)' }] }],
  ['url(#f)', { functions: [{ name: 'url', value: '#f', raw: 'url(#f)' }], unsupported: ['url'], supported: false }],
  ['url("filter.svg#blur")', {
    functions: [{ name: 'url', value: 'filter.svg#blur', raw: 'url("filter.svg#blur")' }],
    unsupported: ['url'],
    supported: false,
  }],
  ['url(#f) url(#g)', {
    functions: [
      { name: 'url', value: '#f', raw: 'url(#f)' },
      { name: 'url', value: '#g', raw: 'url(#g)' },
    ],
    unsupported: ['url'],
    supported: false,
  }],
  ['brightness(0.8) grayscale(1) blur(4px) contrast(1.2) saturate(1.5)', {
    functions: [
      { name: 'brightness', value: 0.8, raw: 'brightness(0.8)' },
      { name: 'grayscale', value: 1, raw: 'grayscale(1)' },
      { name: 'blur', value: 4, raw: 'blur(4px)' },
      { name: 'contrast', value: 1.2, raw: 'contrast(1.2)' },
      { name: 'saturate', value: 1.5, raw: 'saturate(1.5)' },
    ],
  }],
  ['blur(2px) blur(3px)', {
    functions: [
      { name: 'blur', value: 2, raw: 'blur(2px)' },
      { name: 'blur', value: 3, raw: 'blur(3px)' },
    ],
  }],
  ['grayscale() brightness() blur(0)', {
    functions: [
      { name: 'grayscale', value: 1, raw: 'grayscale()' },
      { name: 'brightness', value: 1, raw: 'brightness()' },
      { name: 'blur', value: 0, raw: 'blur(0)' },
    ],
  }],
  ['drop-shadow(0 0 0 red) drop-shadow(1px 2px 3px blue)', {
    functions: [
      {
        name: 'drop-shadow',
        value: { type: 'drop-shadow', offsetX: 0, offsetY: 0, blur: 0, color: { r: 1, g: 0, b: 0, a: 1 } },
        raw: 'drop-shadow(0 0 0 red)',
      },
      {
        name: 'drop-shadow',
        value: { type: 'drop-shadow', offsetX: 1, offsetY: 2, blur: 3, color: { r: 0, g: 0, b: 1, a: 1 } },
        raw: 'drop-shadow(1px 2px 3px blue)',
      },
    ],
  }],
  ['blur(calc(2px))', { functions: [{ name: 'blur', value: 2, raw: 'blur(calc(2px))' }] }],
  ['blur(4em)', { functions: [{ name: 'blur', value: 64, raw: 'blur(4em)' }] }],
  ['brightness(1) contrast(1) saturate(1) grayscale(0) sepia(0) invert(0) hue-rotate(0deg) brightness(1) opacity(0.5) opacity(0.25)', {
    functions: [
      { name: 'brightness', value: 1, raw: 'brightness(1)' },
      { name: 'contrast', value: 1, raw: 'contrast(1)' },
      { name: 'saturate', value: 1, raw: 'saturate(1)' },
      { name: 'grayscale', value: 0, raw: 'grayscale(0)' },
      { name: 'sepia', value: 0, raw: 'sepia(0)' },
      { name: 'invert', value: 0, raw: 'invert(0)' },
      { name: 'hue-rotate', value: 0, raw: 'hue-rotate(0deg)' },
      { name: 'brightness', value: 1, raw: 'brightness(1)' },
      { name: 'opacity', value: 0.5, raw: 'opacity(0.5)' },
      { name: 'opacity', value: 0.25, raw: 'opacity(0.25)' },
    ],
  }],
  ['brightness(1) contrast(1) saturate(1) grayscale(0) sepia(0) invert(0) hue-rotate(0deg) brightness(1) contrast(1)', {
    functions: [
      { name: 'brightness', value: 1, raw: 'brightness(1)' },
      { name: 'contrast', value: 1, raw: 'contrast(1)' },
      { name: 'saturate', value: 1, raw: 'saturate(1)' },
      { name: 'grayscale', value: 0, raw: 'grayscale(0)' },
      { name: 'sepia', value: 0, raw: 'sepia(0)' },
      { name: 'invert', value: 0, raw: 'invert(0)' },
      { name: 'hue-rotate', value: 0, raw: 'hue-rotate(0deg)' },
      { name: 'brightness', value: 1, raw: 'brightness(1)' },
      { name: 'contrast', value: 1, raw: 'contrast(1)' },
    ],
    unsupported: ['chain>8'],
    warnings: ['chain>8'],
    supported: false,
  }],
  ['none', { functions: [] }],
  ['', { functions: [] }],
];

function expectedFilterSummary(expectation) {
  const result = emptySummary();
  for (const step of expectation.functions) applySpecStep(result, step);
  if (expectation.unsupported) {
    for (const item of expectation.unsupported) {
      if (!result.unsupported.includes(item)) result.unsupported.push(item);
    }
  }
  if (expectation.warnings) result.warnings.push(...expectation.warnings);
  if (expectation.supported !== undefined) result.supported = expectation.supported;
  // `none` / `''` return the early empty summary (no hueRotate alias).
  if (result.functions.length > 0) result.hueRotate = result.hueRotateDeg;
  const matrixOpCount = result.functions.filter((fn) => COLOR_FUNCTIONS.has(fn.name) && fn.name !== 'opacity').length;
  if (matrixOpCount > FILTER_MAX_OPS) {
    const label = `chain>${FILTER_MAX_OPS}`;
    if (!result.warnings.includes(label)) result.warnings.push(label);
    if (!result.unsupported.includes(label)) result.unsupported.push(label);
    result.supported = false;
  }
  return result;
}

// Invalid chains: the kernel rejects the whole chain (status 2 -> null), then
// re-parses each function token, keeping valid siblings and recording literal
// per-token diagnostics for the invalid ones.
const INVALID_EXPECTATIONS = [
  ['blur(2px) bogus(3) contrast(1.2)', {
    functions: [
      { name: 'blur', value: 2, raw: 'blur(2px)' },
      { name: 'contrast', value: 1.2, raw: 'contrast(1.2)' },
    ],
    unsupported: ['bogus'],
    warnings: ["bogus: invalid filter function 'bogus(3)'"],
  }],
  ['bloom(2) brightness(1.1)', {
    functions: [{ name: 'brightness', value: 1.1, raw: 'brightness(1.1)' }],
    unsupported: ['bloom'],
    warnings: ["bloom: invalid filter function 'bloom(2)'"],
  }],
  ['blur(bad)', {
    functions: [],
    unsupported: ['blur'],
    warnings: ["blur: invalid filter function 'blur(bad)'"],
  }],
  ['blur(2px) contrast(1.2) bloom(2)', {
    functions: [
      { name: 'blur', value: 2, raw: 'blur(2px)' },
      { name: 'contrast', value: 1.2, raw: 'contrast(1.2)' },
    ],
    unsupported: ['bloom'],
    warnings: ["bloom: invalid filter function 'bloom(2)'"],
  }],
  ['drop-shadow(bad) brightness(1.1)', {
    functions: [
      { name: 'drop-shadow', value: 'bad', raw: 'drop-shadow(bad)' },
      { name: 'brightness', value: 1.1, raw: 'brightness(1.1)' },
    ],
    unsupported: ['drop-shadow'],
    warnings: ["drop-shadow: invalid shadow arguments 'bad'"],
  }],
  ['drop-shadow(1px 2px 3px 4px) grayscale(0.5)', {
    functions: [
      { name: 'drop-shadow', value: '1px 2px 3px 4px', raw: 'drop-shadow(1px 2px 3px 4px)' },
      { name: 'grayscale', value: 0.5, raw: 'grayscale(0.5)' },
    ],
    unsupported: ['drop-shadow'],
    warnings: ["drop-shadow: invalid shadow arguments '1px 2px 3px 4px'"],
  }],
  ['blur(-1px) opacity(0.5)', {
    functions: [{ name: 'opacity', value: 0.5, raw: 'opacity(0.5)' }],
    unsupported: ['blur'],
    warnings: ["blur: invalid filter function 'blur(-1px)'"],
  }],
  ['blur(2px) url() contrast(1.2)', {
    functions: [
      { name: 'blur', value: 2, raw: 'blur(2px)' },
      { name: 'contrast', value: 1.2, raw: 'contrast(1.2)' },
    ],
    unsupported: ['url'],
    warnings: ["url: invalid filter function 'url()'"],
  }],
  ['blur(2px) none', {
    functions: [{ name: 'blur', value: 2, raw: 'blur(2px)' }],
    unsupported: ["none: missing '('"],
    warnings: [],
  }],
  ['none blur(2px)', {
    functions: [],
    unsupported: ["none: missing '('", ')'],
    warnings: [],
  }],
  ['blur (2px)', {
    functions: [],
    unsupported: ['blur'],
    warnings: ["blur: invalid filter function 'blur (2px)'"],
  }],
];

function expectedInvalidSummary(expectation) {
  const result = emptySummary();
  for (const step of expectation.functions) applySpecStep(result, step);
  result.supported = false;
  result.unsupported = expectation.unsupported.slice();
  result.warnings = expectation.warnings.slice();
  result.hueRotate = result.hueRotateDeg;
  return result;
}

test('M527 spy: bound adapter calls air_style_value_parse_filter; unbound fails closed without kernel calls', () => {
  const counts = { parseFilter: 0 };
  const spiedBinding = { exports: wrapExports(null, counts), memory: realExports.memory };

  for (const unboundProvider of [null, () => null]) {
    const restoreUnbound = bindProvider(unboundProvider);
    try {
      const before = counts.parseFilter;
      for (const css of ['brightness(0.8) blur(2px)', 'none', '']) {
        assert.throws(
          () => parseCssFilter(css),
          (err) => err instanceof ValueCoreAdapterError
            && err.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
          `unbound parseCssFilter(${JSON.stringify(css)}) must throw ValueCoreAdapterError`,
        );
      }
      assert.equal(counts.parseFilter, before, 'unbound path must not invoke the kernel');
      assert.equal(getValueCoreAdapterProvider(), unboundProvider, 'unbound provider stays untouched');
    } finally {
      restoreUnbound();
    }
  }

  const restoreBound = bindProvider(spiedBinding);
  try {
    const before = counts.parseFilter;
    const bound = parseCssFilter('brightness(0.8) blur(2px)');
    assert.equal(bound.supported, true);
    assert.ok(counts.parseFilter > before, 'bound path must invoke air_style_value_parse_filter');

    // Invalid chain: one full-chain call plus one per function token.
    const beforeInvalid = counts.parseFilter;
    const invalid = parseCssFilter('blur(2px) bogus(3) contrast(1.2)');
    assert.equal(invalid.supported, false);
    assert.ok(
      counts.parseFilter >= beforeInvalid + 4,
      `invalid chain must call the kernel for the full chain and each of the 3 tokens (got ${counts.parseFilter - beforeInvalid})`,
    );
  } finally {
    restoreBound();
  }
});

test('M527 spec: kernel-bound parseCssFilter matches CSS Filter Effects §6 literals on valid filter matrix (f32 <= 1e-5)', () => {
  const restore = bindProvider(realBinding);
  try {
    for (const [css, expectation] of VALID_EXPECTATIONS) {
      const options = expectation.currentColor === undefined
        ? undefined
        : { currentColor: expectation.currentColor };
      const bound = parseCssFilter(css, options);
      assert.equal(getValueCoreAdapterProvider(), realBinding, 'provider stays bound');
      assertShapeParity(bound, expectedFilterSummary(expectation), `${JSON.stringify(css)} options=${JSON.stringify(options)}`);
    }
  } finally {
    restore();
  }
});

test('M527 spec: lengthCtx options resolve em/rem/vw filter lengths with CSS unit arithmetic', () => {
  const lengthCtx = { parentFontSize: 10, rootFontSize: 20, viewport: { width: 800, height: 600 } };
  const restore = bindProvider(realBinding);
  try {
    // 4em at parentFontSize 10 = 40px; 2rem at rootFontSize 20 = 40px;
    // 2vw at viewport width 800 = 16px.
    const em = parseCssFilter('blur(4em)', { lengthCtx });
    assert.equal(em.supported, true);
    assert.ok(approxEqual(em.blurPx, 40), `blur(4em) with parentFontSize 10 = 40px, got ${em.blurPx}`);

    const rem = parseCssFilter('blur(2rem)', { lengthCtx });
    assert.equal(rem.supported, true);
    assert.ok(approxEqual(rem.blurPx, 40), `blur(2rem) with rootFontSize 20 = 40px, got ${rem.blurPx}`);

    const vw = parseCssFilter('blur(2vw)', { lengthCtx });
    assert.equal(vw.supported, true);
    assert.ok(approxEqual(vw.blurPx, 16), `blur(2vw) at width 800 = 16px, got ${vw.blurPx}`);

    const shadow = parseCssFilter('drop-shadow(1em 2rem 3px black)', { lengthCtx });
    assert.equal(shadow.supported, true);
    assertShapeParity(shadow, expectedFilterSummary({
      functions: [{
        name: 'drop-shadow',
        value: { type: 'drop-shadow', offsetX: 10, offsetY: 40, blur: 3, color: { r: 0, g: 0, b: 0, a: 1 } },
        raw: 'drop-shadow(1em 2rem 3px black)',
      }],
    }), 'drop-shadow(1em 2rem 3px black) with lengthCtx');
  } finally {
    restore();
  }
});

test('M527 spec: invalid chains keep partial diagnosis through per-token kernel recovery', () => {
  const restore = bindProvider(realBinding);
  try {
    for (const [css, expectation] of INVALID_EXPECTATIONS) {
      const bound = parseCssFilter(css);
      assertShapeParity(bound, expectedInvalidSummary(expectation), `invalid ${JSON.stringify(css)}`);
      assert.equal(bound.supported, false, `${css}: fail-closed`);
      assert.ok(
        bound.unsupported.length + bound.warnings.length > 0,
        `${css}: diagnostics retained`,
      );
    }
  } finally {
    restore();
  }
});

test('M527 spec: url() and chain>8 reporting are identical when bound', () => {
  const restore = bindProvider(realBinding);
  try {
    const url = parseCssFilter('url(#f)');
    assert.deepEqual(url.unsupported, ['url']);
    assert.equal(url.supported, false);
    assert.deepEqual(url.functions, [{ name: 'url', value: '#f', raw: 'url(#f)' }]);

    const chain9 = 'brightness(1) contrast(1) saturate(1) grayscale(0) sepia(0) invert(0) hue-rotate(0deg) brightness(1) contrast(1)';
    const boundChain = parseCssFilter(chain9);
    assert.equal(boundChain.functions.length, 9, 'nine colour-matrix steps recorded');
    assert.equal(boundChain.blurPx, 0);
    assert.equal(boundChain.brightness, 1);
    assert.equal(boundChain.contrast, 1);
    assert.equal(boundChain.saturate, 1);
    assert.equal(boundChain.grayscale, 0);
    assert.equal(boundChain.sepia, 0);
    assert.equal(boundChain.invert, 0);
    assert.equal(boundChain.hueRotateDeg, 0);
    assert.equal(boundChain.opacity, 1);
    assert.equal(boundChain.supported, false);
    assert.ok(boundChain.unsupported.includes('chain>8'));
    assert.ok(boundChain.warnings.includes('chain>8'));
  } finally {
    restore();
  }
});

test('M527 fail-closed: kernel export throw propagates ValueCoreAdapterError (never swallowed)', () => {
  const throwingBinding = {
    exports: wrapExports({ air_style_value_parse_filter: () => { throw new Error('kernel boom'); } }),
    memory: realExports.memory,
  };
  const restore = bindProvider(throwingBinding);
  try {
    assert.throws(
      () => parseCssFilter('blur(2px)'),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
        && err.cause instanceof Error
        && err.cause.message === 'kernel boom',
      'throwing kernel export must raise ValueCoreAdapterError',
    );
  } finally {
    restore();
  }
});

test('M527 fail-closed: kernel status 11 (out-of-bounds) propagates ValueCoreAdapterError', () => {
  const status11Binding = {
    exports: wrapExports({
      air_style_value_parse_filter: () => 11,
      air_style_value_error_code: () => 11,
    }),
    memory: realExports.memory,
  };
  const restore = bindProvider(status11Binding);
  try {
    assert.throws(
      () => parseCssFilter('blur(2px)'),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.OOB
        && err.status === 11,
      'status 11 must raise ValueCoreAdapterError OOB',
    );
  } finally {
    restore();
  }

  // Full chain returns status 2 (invalid -> null), then the per-token
  // diagnostic recovery call returns status 11: the typed error must escape
  // instead of being reported as an invalid-token warning.
  let calls = 0;
  let status = 2;
  const tokenFailBinding = {
    exports: wrapExports({
      air_style_value_parse_filter: () => {
        calls += 1;
        status = calls === 1 ? 2 : 11;
        return status;
      },
      air_style_value_error_code: () => status,
    }),
    memory: realExports.memory,
  };
  const restoreToken = bindProvider(tokenFailBinding);
  try {
    assert.throws(
      () => parseCssFilter('blur(2px) bogus(3)'),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.OOB
        && calls >= 2,
      'status 11 on the per-token branch must raise instead of emitting warnings',
    );
  } finally {
    restoreToken();
  }
});

test('M530 literal vw/vh filter lengths resolve with a usable viewport and fail closed without one', () => {
  const options = { lengthCtx: { viewport: { width: 800, height: 600 } } };
  const restore = bindProvider(realBinding);
  try {
    const literal = parseCssFilter('blur(2vw)', options);
    assert.equal(literal.supported, true, 'kernel resolves literal vw filter length');
    assert.ok(approxEqual(literal.blurPx, 16), `blur(2vw) = 16px, got ${literal.blurPx}`);
    assert.deepEqual(literal.unsupported, []);
    assert.deepEqual(literal.warnings, []);

    const vh = parseCssFilter('blur(2vh)', options);
    assert.equal(vh.supported, true, 'kernel resolves literal vh filter length');
    assert.ok(approxEqual(vh.blurPx, 12), `blur(2vh) = 12px, got ${vh.blurPx}`);

    const narrow = parseCssFilter('blur(2vw)', { lengthCtx: { viewport: { width: 375, height: 812 } } });
    assert.equal(narrow.supported, true);
    assert.ok(approxEqual(narrow.blurPx, 7.5), `blur(2vw)@375 = 7.5px, got ${narrow.blurPx}`);

    const calc = parseCssFilter('blur(calc(2vw))', options);
    assert.equal(calc.supported, true, 'calc(vw) resolves in the kernel');
    assert.ok(approxEqual(calc.blurPx, 16), `calc(2vw) = 16px, got ${calc.blurPx}`);

    // drop-shadow vw/vh offsets resolve, negative offsets are allowed, a
    // negative blur radius is rejected, and percent lengths stay rejected.
    const shadow = parseCssFilter('drop-shadow(2vw -1vh 4px rgb(0,0,0,0.5))', options);
    assert.equal(shadow.supported, true, 'drop-shadow vw/vh offsets resolve');
    assert.deepEqual(shadow.unsupported, []);

    const negative = parseCssFilter('drop-shadow(-2vw 1vh 4px rgb(0,0,0,0.5))', options);
    assert.equal(negative.supported, true, 'negative drop-shadow offsets are allowed');

    const negativeBlur = parseCssFilter('drop-shadow(2vw 1vh -4px rgb(0,0,0,0.5))', options);
    assert.equal(negativeBlur.supported, false, 'negative drop-shadow blur is rejected');

    const percent = parseCssFilter('blur(10%)', options);
    assert.equal(percent.supported, false, 'percent filter length stays rejected');
    assert.deepEqual(percent.unsupported, ['blur']);
    assert.deepEqual(percent.warnings, ["blur: invalid filter function 'blur(10%)'"]);

    const percentShadow = parseCssFilter('drop-shadow(10%, 0, 2px)', options);
    assert.equal(percentShadow.supported, false, 'percent drop-shadow length stays rejected');

    // Missing / unusable viewport fails closed.
    const noCtx = parseCssFilter('blur(2vw)');
    assert.equal(noCtx.supported, false, 'missing lengthCtx fails closed');
    assert.deepEqual(noCtx.unsupported, ['blur']);

    const noViewport = parseCssFilter('blur(2vw)', { lengthCtx: {} });
    assert.equal(noViewport.supported, false, 'lengthCtx without viewport fails closed');

    const negativeVp = parseCssFilter('blur(2vw)', { lengthCtx: { viewport: { width: -1, height: 600 } } });
    assert.equal(negativeVp.supported, false, 'negative viewport fails closed');

    // A 0x0 viewport is usable and resolves to 0px (JS parity).
    const zeroVp = parseCssFilter('blur(2vw)', { lengthCtx: { viewport: { width: 0, height: 0 } } });
    assert.equal(zeroVp.supported, true, '0x0 viewport is usable');
    assert.equal(zeroVp.blurPx, 0, '0x0 viewport resolves 2vw to 0px');
  } finally {
    restore();
  }
});

test('M527 provider restoration: nested binding overrides the prior provider and restores it', () => {
  const sentinel = { sentinel: 'value-provider' };
  const restoreSentinel = bindProvider(sentinel);
  try {
    assert.equal(getValueCoreAdapterProvider(), sentinel);
    const restoreKernel = bindProvider(realBinding);
    try {
      assert.equal(getValueCoreAdapterProvider(), realBinding);
      const bound = parseCssFilter('blur(2px)');
      assert.equal(bound.supported, true);
      assert.equal(bound.blurPx, 2);
    } finally {
      restoreKernel();
    }
    assert.equal(getValueCoreAdapterProvider(), sentinel, 'nested restore returns to sentinel');
  } finally {
    restoreSentinel();
  }
  assert.notEqual(getValueCoreAdapterProvider(), sentinel, 'original provider restored in finally');
});
