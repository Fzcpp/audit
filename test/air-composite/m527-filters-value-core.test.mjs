// M527: route filters.mjs parseCssFilter through the value core adapter.
//
// The committed `values-parse` profile wasm is instantiated through
// `node:fs` + `WebAssembly` and installed as the module-level provider with
// `setValueCoreAdapterProvider`. The previous provider is restored in a
// `finally` after every test so no binding leaks across files.
//
// Layers:
//  1. Spy/counting exports prove `air_style_value_parse_filter` is called when
//     a provider is bound and never called when the provider is unbound.
//  2. Oracle vs kernel-bound parity for valid filter chains (f32 tolerance
//     <= 1e-5): blur, brightness, contrast, drop-shadow (incl. colour and
//     currentColor), grayscale, hue-rotate, invert, opacity, saturate, sepia,
//     url(#f), multi-step chains, >8 matrix steps and lengthCtx units.
//  3. Invalid-chain partial diagnosis parity: the full chain returns kernel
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

import { parseCssFilter } from '../../src/air-composite/filters.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-style-kernel/dist-values-parse/audit_style_kernel.wasm', import.meta.url),
);
const wasmBytes = await readFile(WASM_PATH);
const wasmModule = new WebAssembly.Module(new Uint8Array(wasmBytes));
const realExports = new WebAssembly.Instance(wasmModule, {}).exports;
const realBinding = { exports: realExports, memory: realExports.memory };

const EPS = 1e-5;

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

function oracleParse(css, options) {
  const restore = bindProvider(null);
  try {
    return parseCssFilter(css, options);
  } finally {
    restore();
  }
}

const VALID_CASES = [
  'blur(2px)',
  'blur()',
  'brightness(0.8)',
  'brightness(80%)',
  'contrast(1.2)',
  'drop-shadow(0 5px 6px rgba(0,0,0,0.35))',
  'drop-shadow(2px 3px red)',
  'drop-shadow(1px 2px 3px currentcolor)',
  'drop-shadow(1em 2px 0 black)',
  'grayscale(1)',
  'grayscale(50%)',
  'hue-rotate(90deg)',
  'hue-rotate(0.5turn)',
  'hue-rotate(-1.5rad)',
  'invert(100%)',
  'opacity(0.5)',
  'saturate(1.5)',
  'sepia(0.5)',
  'url(#f)',
  'url("filter.svg#blur")',
  'url(#f) url(#g)',
  'brightness(0.8) grayscale(1) blur(4px) contrast(1.2) saturate(1.5)',
  'blur(2px) blur(3px)',
  'grayscale() brightness() blur(0)',
  'drop-shadow(0 0 0 red) drop-shadow(1px 2px 3px blue)',
  'blur(calc(2px))',
  'blur(4em)',
  'brightness(1) contrast(1) saturate(1) grayscale(0) sepia(0) invert(0) hue-rotate(0deg) brightness(1) opacity(0.5) opacity(0.25)',
  'brightness(1) contrast(1) saturate(1) grayscale(0) sepia(0) invert(0) hue-rotate(0deg) brightness(1) contrast(1)',
  'none',
  '',
];

const INVALID_CASES = [
  'blur(2px) bogus(3) contrast(1.2)',
  'bloom(2) brightness(1.1)',
  'blur(bad)',
  'blur(2px) contrast(1.2) bloom(2)',
  'drop-shadow(bad) brightness(1.1)',
  'drop-shadow(1px 2px 3px 4px) grayscale(0.5)',
  'blur(-1px) opacity(0.5)',
  'blur(2px) url() contrast(1.2)',
  'blur(2px) none',
  'none blur(2px)',
  'blur (2px)',
];

test('M527 spy: bound adapter calls air_style_value_parse_filter; unbound oracle never touches it', () => {
  const counts = { parseFilter: 0 };
  const spiedBinding = { exports: wrapExports(null, counts), memory: realExports.memory };

  const restoreUnbound = bindProvider(null);
  try {
    const before = counts.parseFilter;
    const unbound = parseCssFilter('brightness(0.8) blur(2px)');
    assert.equal(unbound.supported, true);
    assert.equal(counts.parseFilter, before, 'unbound path must not invoke the kernel');
  } finally {
    restoreUnbound();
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

test('M527 parity: oracle vs kernel-bound parseCssFilter on valid filter matrix (f32 <= 1e-5)', () => {
  const currentColor = { r: 0.25, g: 0.5, b: 0.75, a: 0.5 };
  const optionSets = [
    undefined,
    { currentColor },
    { lengthCtx: { parentFontSize: 16, rootFontSize: 20, viewport: { width: 800, height: 600 } } },
  ];
  for (const options of optionSets) {
    const restore = bindProvider(realBinding);
    try {
      for (const css of VALID_CASES) {
        const bound = parseCssFilter(css, options);
        const oracle = oracleParse(css, options);
        assertShapeParity(bound, oracle, `${JSON.stringify(css)} options=${JSON.stringify(options)}`);
      }
    } finally {
      restore();
    }
  }
});

test('M527 parity: invalid chains keep partial diagnosis through per-token kernel recovery', () => {
  const restore = bindProvider(realBinding);
  try {
    for (const css of INVALID_CASES) {
      const bound = parseCssFilter(css);
      const oracle = oracleParse(css);
      assertShapeParity(bound, oracle, `invalid ${JSON.stringify(css)}`);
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

test('M527 parity: url() and chain>8 reporting are identical when bound', () => {
  const restore = bindProvider(realBinding);
  try {
    const url = parseCssFilter('url(#f)');
    assert.deepEqual(url.unsupported, ['url']);
    assert.equal(url.supported, false);
    assert.deepEqual(url.functions, [{ name: 'url', value: '#f', raw: 'url(#f)' }]);

    const chain9 = 'brightness(1) contrast(1) saturate(1) grayscale(0) sepia(0) invert(0) hue-rotate(0deg) brightness(1) contrast(1)';
    const boundChain = parseCssFilter(chain9);
    const oracleChain = oracleParse(chain9);
    assertShapeParity(boundChain, oracleChain, 'chain>8');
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
