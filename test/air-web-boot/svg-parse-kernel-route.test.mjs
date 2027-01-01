/**
 * M892 SVGPDF: parseViewBox / parseSvgLengthAttr / parseCssLengthPx route
 * through the active `activeSvgQueryKernel` adapter (SVG_QUERY_OP 6/7/8)
 * when a kernel is bound, with exact parity against the unbound JS oracle
 * and a bounded per-function result cache invalidated on kernel switch.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { CORE_WASM_RELATIVE_PATH } from '../../src/air-kernel-core/core-loader.mjs';
import * as query from '../../src/air-svg/svg-query.mjs';

const WASM_URL = new URL(`../../${CORE_WASM_RELATIVE_PATH}`, import.meta.url);
const wasmModule = new WebAssembly.Module(readFileSync(WASM_URL));
const wasmExports = new WebAssembly.Instance(wasmModule, {}).exports;

const QUERY_EXPORT_NAMES = [
  'air_svg_query_abi_version',
  'air_svg_query_input_ensure',
  'air_svg_query_last_status',
  'air_svg_query_output_len',
  'air_svg_query_output_ptr',
  'air_svg_query_run',
];

function wrapQueryExports() {
  const counts = Object.create(null);
  const exportsObj = {};
  for (const key of Object.keys(wasmExports)) {
    const value = wasmExports[key];
    if (typeof value !== 'function') {
      exportsObj[key] = value;
      continue;
    }
    counts[key] = 0;
    exportsObj[key] = (...args) => {
      counts[key] += 1;
      return value.apply(wasmExports, args);
    };
  }
  return { exportsObj, memory: wasmExports.memory, counts };
}

function withKernel(adapter, fn) {
  const prev = query.getSvgQueryKernel();
  query.configureSvgQueryKernel(adapter);
  try {
    return fn();
  } finally {
    if (prev === null) query.clearSvgQueryKernel();
    else query.configureSvgQueryKernel(prev);
  }
}

function withUnbound(fn) {
  const prev = query.getSvgQueryKernel();
  query.clearSvgQueryKernel();
  try {
    return fn();
  } finally {
    if (prev !== null) query.configureSvgQueryKernel(prev);
  }
}

function viewBoxEqual(a, b) {
  if (a === null || b === null) return a === b;
  return Object.is(a.minX, b.minX) && Object.is(a.minY, b.minY)
    && Object.is(a.width, b.width) && Object.is(a.height, b.height)
    && Object.keys(a).join(',') === Object.keys(b).join(',');
}

const VIEWBOX_INPUTS = [
  '0 0 24 24', '-10.5 2.25 100 50', '0,0,24,24', '0, 0 , 24 , 24', ' 0 0 24 24 ',
  '0   0\t24\n24', '-0.5 -0.5 34.2 18.7', '1e1 2 3 4', '1E-2 +3 .5 4', '0x10 0b10 0o10 4',
  '1.5e+2 -2.5e-1 3 4', '5. 6. 7. 8.', '0 0 0 10', '0 0 10 -1', '0 0 10 0', '0 0 -1 -1',
  '0 0 1e309 1', '0 0 1e-400 1', '0 0 Infinity 1', '0 0 -Infinity 1', '0 0 NaN 1',
  'a b c d', '', '   ', '0 0 1', '0 0 1 1 1', '0 0 1 1 1 1', '1,2,3', '1 2 3,4',
  '0x10 0B11 01 1', '10.5.2 0 1 1', '1_0 0 10 10', '0\u00a00\u00a010\u00a010',
  '0\u30000\u300010\u300010', null, undefined, 123, {}, ['0 0 1 1'],
];

const LENGTH_INPUTS = [
  '32', '32px', '32PX', '32Px', '0', '0px', '0.0', '-0', '-5', '0.5', '.5', '1.', '1.5px',
  ' 32 ', ' 12.5px ', '32 px', '32px ', ' 32px', '1e2', '1e2px', '0x10', '01', '1_0', '.',
  '..5', '.px', 'px', '32%', '32em', '32rem', '32vw', '32cm', '32mm', '32pt', '32pc',
  '32in', '32pxx', '32 px', 'abc', '', '   ', '999999999999999999999px',
  '1e309', 'Infinity', 'NaN', '-Infinity', null, undefined, 32, {},
];

const CSS_INPUTS = [
  ['304px', undefined], ['304', undefined], ['304PX', undefined], ['19rem', 16],
  ['19rem', undefined], ['2em', 16], ['2em', 0], ['2em', -1], ['2em', NaN],
  ['2em', Infinity], ['2em', -Infinity], ['2EM', 16], ['2Rem', 16], ['2rEm', 16],
  ['50%', 16], ['min(19rem, 100%)', 16], ['0px', 16], ['-1px', 16], ['1e2px', 16],
  ['.5px', 16], ['1.px', 16], [' 304px', 16], ['304px ', 16], ['304 px', 16],
  ['304px\n', 16], ['2vw', 16], ['2vh', 16], ['2cm', 16], ['2mm', 16], ['2pt', 16],
  ['2pc', 16], ['2in', 16], ['2e1px', 16], ['0x10px', 16], ['abc', 16], ['', 16],
  ['2em', 16.5], ['2em', 12.25], ['2rem', '16'], ['2rem', null], ['2rem', true],
  ['1e309px', 16], ['2em', 1e308], ['999999999999999999999px', 16],
  ['2px', undefined], ['2px', 0], ['2px', -5], ['2px', NaN],
];

test('M892 parse helpers: kernel-bound output equals unbound JS oracle across edge inputs', () => {
  const adapter = query.createSvgQueryKernelAdapter(wasmExports);
  const [vbOracle, lenOracle, cssOracle] = withUnbound(() => [
    VIEWBOX_INPUTS.map((raw) => {
      try { return { threw: false, value: query.parseViewBox(raw) }; } catch (err) { return { threw: true, name: err.name }; }
    }),
    LENGTH_INPUTS.map((raw) => {
      try { return { threw: false, value: query.parseSvgLengthAttr(raw) }; } catch (err) { return { threw: true, name: err.name }; }
    }),
    CSS_INPUTS.map(([text, rfs]) => {
      try { return { threw: false, value: query.parseCssLengthPx(text, rfs) }; } catch (err) { return { threw: true, name: err.name }; }
    }),
  ]);

  withKernel(adapter, () => {
    VIEWBOX_INPUTS.forEach((raw, i) => {
      let actual;
      try { actual = { threw: false, value: query.parseViewBox(raw) }; } catch (err) { actual = { threw: true, name: err.name }; }
      if (vbOracle[i].threw) {
        assert.equal(actual.threw, true, `parseViewBox(${JSON.stringify(raw)}) throws like oracle`);
        assert.equal(actual.name, vbOracle[i].name);
      } else {
        assert.equal(actual.threw, false, `parseViewBox(${JSON.stringify(raw)}) does not throw`);
        assert.ok(viewBoxEqual(actual.value, vbOracle[i].value), `parseViewBox(${JSON.stringify(raw)}) parity: ${JSON.stringify(actual.value)} vs ${JSON.stringify(vbOracle[i].value)}`);
      }
    });
    LENGTH_INPUTS.forEach((raw, i) => {
      let actual;
      try { actual = { threw: false, value: query.parseSvgLengthAttr(raw) }; } catch (err) { actual = { threw: true, name: err.name }; }
      if (lenOracle[i].threw) {
        assert.equal(actual.threw, true, `parseSvgLengthAttr(${JSON.stringify(raw)}) throws like oracle`);
        assert.equal(actual.name, lenOracle[i].name);
      } else {
        assert.equal(actual.threw, false, `parseSvgLengthAttr(${JSON.stringify(raw)}) does not throw`);
        assert.ok(Object.is(actual.value, lenOracle[i].value), `parseSvgLengthAttr(${JSON.stringify(raw)}) parity: ${actual.value} vs ${lenOracle[i].value}`);
      }
    });
    CSS_INPUTS.forEach(([text, rfs], i) => {
      let actual;
      try { actual = { threw: false, value: query.parseCssLengthPx(text, rfs) }; } catch (err) { actual = { threw: true, name: err.name }; }
      if (cssOracle[i].threw) {
        assert.equal(actual.threw, true, `parseCssLengthPx(${JSON.stringify(text)}, ${String(rfs)}) throws like oracle`);
        assert.equal(actual.name, cssOracle[i].name);
      } else {
        assert.equal(actual.threw, false, `parseCssLengthPx(${JSON.stringify(text)}, ${String(rfs)}) does not throw`);
        assert.ok(Object.is(actual.value, cssOracle[i].value), `parseCssLengthPx(${JSON.stringify(text)}, ${String(rfs)}) parity: ${actual.value} vs ${cssOracle[i].value}`);
      }
    });
  });
});

test('M892 parse helpers: kernel-bound return shapes and fresh objects match the public contract', () => {
  const adapter = query.createSvgQueryKernelAdapter(wasmExports);
  withKernel(adapter, () => {
    const vb = query.parseViewBox('0 0 24 12');
    assert.deepEqual(vb, { minX: 0, minY: 0, width: 24, height: 12 });
    assert.deepEqual(Object.keys(vb), ['minX', 'minY', 'width', 'height']);
    // Mutating a returned object must never leak into the cache or later calls.
    vb.minX = 999;
    assert.deepEqual(query.parseViewBox('0 0 24 12'), { minX: 0, minY: 0, width: 24, height: 12 });

    assert.equal(query.parseViewBox('0 0 0 10'), null);
    assert.equal(query.parseViewBox('0 0 10 -1'), null);
    assert.equal(query.parseViewBox(null), null);
    assert.equal(query.parseViewBox(123), null);

    assert.equal(query.parseSvgLengthAttr('32px'), 32);
    assert.equal(query.parseSvgLengthAttr('.5'), 0.5);
    assert.equal(query.parseSvgLengthAttr('1.'), 1);
    assert.equal(query.parseSvgLengthAttr('0'), null);
    assert.equal(query.parseSvgLengthAttr('-5'), null);
    assert.equal(query.parseSvgLengthAttr('32'), 32);
    assert.equal(query.parseSvgLengthAttr('32em'), null);
    assert.equal(query.parseSvgLengthAttr('32%'), null);
    assert.equal(query.parseSvgLengthAttr('32 px'), null);
    assert.equal(query.parseSvgLengthAttr(32), null);

    assert.equal(query.parseCssLengthPx('304px', 16), 304);
    assert.equal(query.parseCssLengthPx('304', undefined), 304);
    assert.equal(query.parseCssLengthPx('19rem', 16), 304);
    assert.equal(query.parseCssLengthPx('2em', 16), 32);
    assert.equal(query.parseCssLengthPx('2EM', 16), 32);
    assert.equal(query.parseCssLengthPx('2rEm', 16), 32);
    assert.equal(query.parseCssLengthPx('2em', 0), null);
    assert.equal(query.parseCssLengthPx('2em', -1), null);
    assert.equal(query.parseCssLengthPx('2em'), null);
    assert.equal(query.parseCssLengthPx('50%', 16), null);
    assert.equal(query.parseCssLengthPx('0px', 16), null);
    assert.equal(query.parseCssLengthPx('.5px', 16), 0.5);
  });
});

test('M892 parse helpers: bound kernel is invoked once per distinct key, cache returns clones, kernel faults fail closed', () => {
  const { exportsObj, memory, counts } = wrapQueryExports();
  const adapter = query.createSvgQueryKernelAdapter(exportsObj, memory);
  withKernel(adapter, () => {
    const runCount = () => counts.air_svg_query_run || 0;

    let before = runCount();
    assert.deepEqual(query.parseViewBox('0 0 24 12'), { minX: 0, minY: 0, width: 24, height: 12 });
    assert.equal(runCount(), before + 1, 'first parseViewBox call invokes the kernel');
    const first = query.parseViewBox('0 0 24 12');
    assert.equal(runCount(), before + 1, 'second identical parseViewBox call is served from cache');
    assert.notEqual(first, query.parseViewBox('0 0 24 12'), 'each call returns a fresh object');
    assert.deepEqual(first, query.parseViewBox('0 0 24 12'));

    before = runCount();
    assert.equal(query.parseSvgLengthAttr('32px'), 32);
    assert.equal(runCount(), before + 1, 'first parseSvgLengthAttr call invokes the kernel');
    assert.equal(query.parseSvgLengthAttr('32px'), 32);
    assert.equal(runCount(), before + 1, 'second identical parseSvgLengthAttr call is served from cache');

    before = runCount();
    assert.equal(query.parseCssLengthPx('2em', 16), 32);
    assert.equal(runCount(), before + 1, 'first parseCssLengthPx call invokes the kernel');
    assert.equal(query.parseCssLengthPx('2em', 16), 32);
    assert.equal(runCount(), before + 1, 'same text + same rootFontSize is served from cache');
    assert.equal(query.parseCssLengthPx('2em', 20), 40);
    assert.equal(runCount(), before + 2, 'same text + different rootFontSize is a distinct cache key');
    assert.equal(query.parseCssLengthPx('2em'), null);
    assert.equal(runCount(), before + 3, 'missing rootFontSize is a distinct cache key');

    // Unbound JS oracle path must not consult or populate the kernel cache.
    query.clearSvgQueryKernel();
    before = runCount();
    assert.deepEqual(query.parseViewBox('0 0 24 12'), { minX: 0, minY: 0, width: 24, height: 12 });
    assert.equal(query.parseSvgLengthAttr('32px'), 32);
    assert.equal(query.parseCssLengthPx('2em', 16), 32);
    assert.equal(runCount(), before, 'unbound JS oracle never calls the kernel');

    query.configureSvgQueryKernel(adapter);
    before = runCount();
    assert.deepEqual(query.parseViewBox('0 0 24 12'), { minX: 0, minY: 0, width: 24, height: 12 });
    assert.equal(runCount(), before, 'rebinding the same kernel keeps its cache');
  });
});

test('M892 parse helpers: cache is cleared when the active kernel changes (no stale cross-kernel hits)', () => {
  const real = query.createSvgQueryKernelAdapter(wasmExports);
  const calls = [];
  const stub = {
    resolveVarTokens: () => '',
    resolveVarTokenValue: () => null,
    customScope: () => new Map(),
    intrinsicSizeOf: () => null,
    aspectRatioOf: () => null,
    cssWidthPxOf: () => ({ kind: 'none', value: null }),
    resolvedStyleSignature: () => '',
    parseViewBox(raw) { calls.push(['vb', raw]); return { minX: 7, minY: 7, width: 7, height: 7 }; },
    parseSvgLengthAttr(raw) { calls.push(['len', raw]); return 77; },
    parseCssLengthPx(text, rfs) { calls.push(['css', text, rfs]); return 777; },
  };

  withKernel(real, () => {
    assert.deepEqual(query.parseViewBox('0 0 24 12'), { minX: 0, minY: 0, width: 24, height: 12 });
    assert.equal(query.parseSvgLengthAttr('32px'), 32);
    assert.equal(query.parseCssLengthPx('2em', 16), 32);
  });
  withKernel(stub, () => {
    assert.deepEqual(query.parseViewBox('0 0 24 12'), { minX: 7, minY: 7, width: 7, height: 7 });
    assert.equal(query.parseSvgLengthAttr('32px'), 77);
    assert.equal(query.parseCssLengthPx('2em', 16), 777);
    assert.deepEqual(calls, [['vb', '0 0 24 12'], ['len', '32px'], ['css', '2em', 16]]);
  });
  // Returning to the real kernel must not serve the stub's cached values.
  withKernel(real, () => {
    assert.deepEqual(query.parseViewBox('0 0 24 12'), { minX: 0, minY: 0, width: 24, height: 12 });
    assert.equal(query.parseSvgLengthAttr('32px'), 32);
    assert.equal(query.parseCssLengthPx('2em', 16), 32);
  });
});

test('M892 parse helpers: kernel faults propagate and are never cached (no JS fallback)', () => {
  let runs = 0;
  let fail = true;
  const stub = {
    resolveVarTokens: () => '',
    resolveVarTokenValue: () => null,
    customScope: () => new Map(),
    intrinsicSizeOf: () => null,
    aspectRatioOf: () => null,
    cssWidthPxOf: () => ({ kind: 'none', value: null }),
    resolvedStyleSignature: () => '',
    parseViewBox() {
      runs += 1;
      if (fail) throw new RangeError('svg-query kernel: op 6 failed with status 304');
      return { minX: 1, minY: 2, width: 3, height: 4 };
    },
    parseSvgLengthAttr() { throw new RangeError('svg-query kernel: op 7 failed with status 304'); },
    parseCssLengthPx() { throw new RangeError('svg-query kernel: op 8 failed with status 304'); },
  };
  withKernel(stub, () => {
    assert.throws(() => query.parseViewBox('0 0 24 12'), /op 6 failed with status 304/);
    assert.equal(runs, 1);
    assert.throws(() => query.parseViewBox('0 0 24 12'), /op 6 failed with status 304/);
    assert.equal(runs, 2, 'thrown faults are not cached as results');
    assert.throws(() => query.parseSvgLengthAttr('32px'), /op 7 failed with status 304/);
    assert.throws(() => query.parseCssLengthPx('2em', 16), /op 8 failed with status 304/);
    fail = false;
    assert.deepEqual(query.parseViewBox('0 0 24 12'), { minX: 1, minY: 2, width: 3, height: 4 });
    assert.equal(runs, 3);
    assert.deepEqual(query.parseViewBox('0 0 24 12'), { minX: 1, minY: 2, width: 3, height: 4 });
    assert.equal(runs, 3);
  });

  // A bound kernel object without the parse methods fails closed (TypeError),
  // it does not silently fall back to the JS oracle.
  const partial = {
    resolveVarTokens: () => '',
    resolveVarTokenValue: () => null,
    customScope: () => new Map(),
    intrinsicSizeOf: () => null,
    aspectRatioOf: () => null,
    cssWidthPxOf: () => ({ kind: 'none', value: null }),
    resolvedStyleSignature: () => '',
  };
  withKernel(partial, () => {
    assert.throws(() => query.parseViewBox('0 0 24 12'), TypeError);
    assert.throws(() => query.parseSvgLengthAttr('32px'), TypeError);
    assert.throws(() => query.parseCssLengthPx('2em', 16), TypeError);
  });
});

test('M892 parse helpers: per-function cache is bounded (oldest entries evicted)', () => {
  const { exportsObj, memory, counts } = wrapQueryExports();
  const adapter = query.createSvgQueryKernelAdapter(exportsObj, memory);
  withKernel(adapter, () => {
    const runCount = () => counts.air_svg_query_run || 0;
    // Warm a single key first, then push it out with 128 more distinct keys.
    assert.deepEqual(query.parseViewBox('0 0 5 5'), { minX: 0, minY: 0, width: 5, height: 5 });
    for (let i = 1; i <= 128; i += 1) {
      assert.deepEqual(query.parseViewBox(`0 0 ${i + 100} ${i + 100}`), { minX: 0, minY: 0, width: i + 100, height: i + 100 });
    }
    const before = runCount();
    // The most recent key is still cached.
    assert.deepEqual(query.parseViewBox('0 0 228 228'), { minX: 0, minY: 0, width: 228, height: 228 });
    assert.equal(runCount(), before, 'recent key still cached');
    // The oldest key was evicted and must re-run the kernel.
    assert.deepEqual(query.parseViewBox('0 0 5 5'), { minX: 0, minY: 0, width: 5, height: 5 });
    assert.equal(runCount(), before + 1, 'oldest key re-invokes the kernel after eviction');

    for (let i = 1; i <= 140; i += 1) {
      assert.equal(query.parseSvgLengthAttr(`${i}px`), i);
    }
    let b2 = runCount();
    assert.equal(query.parseSvgLengthAttr('1px'), 1);
    assert.equal(runCount(), b2 + 1, 'parseSvgLengthAttr cache bounded at 128');
    b2 = runCount();
    assert.equal(query.parseSvgLengthAttr('140px'), 140);
    assert.equal(runCount(), b2, 'parseSvgLengthAttr recent key cached');

    for (let i = 1; i <= 140; i += 1) {
      assert.equal(query.parseCssLengthPx(`${i}px`, 16), i);
    }
    let b3 = runCount();
    assert.equal(query.parseCssLengthPx('1px', 16), 1);
    assert.equal(runCount(), b3 + 1, 'parseCssLengthPx cache bounded at 128');
    b3 = runCount();
    assert.equal(query.parseCssLengthPx('140px', 16), 140);
    assert.equal(runCount(), b3, 'parseCssLengthPx recent key cached');
  });
});

function runOutcome(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    return { ok: false, ctor: err.constructor && err.constructor.name, message: err.message };
  }
}

function assertSameOutcome(actual, expected, label) {
  assert.equal(actual.ok, expected.ok, `${label} throw parity`);
  if (!expected.ok) {
    assert.equal(actual.ctor, expected.ctor, `${label} error ctor parity`);
    assert.equal(actual.message, expected.message, `${label} error message parity`);
  }
  return actual.value;
}

test('M892 r2 P1-1: Symbol and non-string inputs match baseline ToString / type contracts (bound vs unbound)', () => {
  const adapter = query.createSvgQueryKernelAdapter(wasmExports);
  const nonStringInputs = [
    Symbol('x'), Symbol(), 0, 12, 12.5, -1, NaN, Infinity, 1n, 10n,
    null, undefined, true, false, {}, [], { toString: () => '12px' },
  ];
  for (const input of nonStringInputs) {
    const desc = typeof input === 'symbol' || typeof input === 'bigint'
      ? String(input)
      : String(JSON.stringify(input));
    for (const rfs of [undefined, 16, 20]) {
      const oracle = withUnbound(() => runOutcome(() => query.parseCssLengthPx(input, rfs)));
      const bound = withKernel(adapter, () => runOutcome(() => query.parseCssLengthPx(input, rfs)));
      assertSameOutcome(bound, oracle, `parseCssLengthPx(${desc}, ${rfs})`);
      if (oracle.ok) {
        assert.deepEqual(bound.value, oracle.value, `parseCssLengthPx(${desc}, ${rfs}) value`);
      }
    }
    for (const fnName of ['parseViewBox', 'parseSvgLengthAttr']) {
      const oracle = withUnbound(() => runOutcome(() => query[fnName](input)));
      const bound = withKernel(adapter, () => runOutcome(() => query[fnName](input)));
      assertSameOutcome(bound, oracle, `${fnName}(${desc})`);
      if (oracle.ok) assert.deepEqual(bound.value, oracle.value, `${fnName}(${desc}) value`);
    }
  }

  // Symbol throws TypeError with the exact baseline message and is never cached.
  const sym = Symbol('never-cached');
  withKernel(adapter, () => {
    for (let i = 0; i < 3; i += 1) {
      const r = runOutcome(() => query.parseCssLengthPx(sym, 16));
      assert.equal(r.ok, false);
      assert.equal(r.ctor, 'TypeError');
      assert.equal(r.message, 'Cannot convert a Symbol value to a string');
    }
    // Same Symbol description as a plain string input must still work independently.
    assert.equal(query.parseCssLengthPx('12px', 16), 12);
  });
});

test('M892 r2 P1-2: long radix tokens use exact Number() precision; short radix and decimals use the kernel', () => {
  const adapter = query.createSvgQueryKernelAdapter(wasmExports);
  const repros = [
    '0o6462156161677762015 0 24 24',
    '0x71758cf785e3ea9e748b336c47f 0 24 24',
  ];
  for (const raw of repros) {
    const oracle = withUnbound(() => query.parseViewBox(raw));
    withKernel(adapter, () => {
      const a = query.parseViewBox(raw);
      const b = query.parseViewBox(raw);
      assert.deepEqual(a, oracle);
      assert.deepEqual(b, oracle);
      assert.notEqual(a, b);
      assert.ok(Object.is(a.minX, oracle.minX), `${raw} minX exact`);
      assert.ok(Object.is(a.minY, oracle.minY), `${raw} minY exact`);
      assert.ok(Object.is(a.width, oracle.width), `${raw} width exact`);
      assert.ok(Object.is(a.height, oracle.height), `${raw} height exact`);
    });
  }

  const { exportsObj, memory, counts } = wrapQueryExports();
  const countingAdapter = query.createSvgQueryKernelAdapter(exportsObj, memory);
  withKernel(countingAdapter, () => {
    const runCount = () => counts.air_svg_query_run || 0;
    // Short radix (< 12 chars) still routes through the kernel adapter.
    let before = runCount();
    assert.deepEqual(query.parseViewBox('0x10 0o10 0b10 0x2A'), withUnbound(() => query.parseViewBox('0x10 0o10 0b10 0x2A')));
    assert.equal(runCount(), before + 1, 'short radix viewBox routes through adapter');
    before = runCount();
    assert.deepEqual(query.parseViewBox('0x12345 0xabcde 0x12 0x34'), withUnbound(() => query.parseViewBox('0x12345 0xabcde 0x12 0x34')));
    assert.equal(runCount(), before + 1, '11-char hex token (incl. prefix) still routes through adapter');

    // Long radix (> 11 chars) bypasses the adapter for exact Number() precision.
    before = runCount();
    assert.deepEqual(query.parseViewBox('0x71758cf785e3ea9e748b336c47f 0x123456789abc 24 24'), withUnbound(() => query.parseViewBox('0x71758cf785e3ea9e748b336c47f 0x123456789abc 24 24')));
    assert.equal(runCount(), before, 'long radix viewBox bypasses adapter');
  });
});

test('M892 r2 P1-2: 5000 random >53-bit hex/oct/bin viewBox tokens match baseline with 0 differences', () => {
  const adapter = query.createSvgQueryKernelAdapter(wasmExports);
  let seed = 0x5eed1234;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const alphabets = [
    ['0x', '0123456789abcdefABCDEF', 14],
    ['0o', '01234567', 20],
    ['0b', '01', 58],
  ];
  withKernel(adapter, () => {
    for (let i = 0; i < 5000; i += 1) {
      const parts = [];
      for (let j = 0; j < 4; j += 1) {
        const [prefix, digits, minLen] = alphabets[Math.floor(rnd() * alphabets.length)];
        const len = minLen + Math.floor(rnd() * 40);
        let tok = prefix;
        for (let k = 0; k < len; k += 1) tok += digits[Math.floor(rnd() * digits.length)];
        if (j < 2 && rnd() < 0.5) tok = tok.toUpperCase();
        parts.push(tok);
      }
      // Ensure width/height positions (indices 2,3) are always finite (> 2^53)
      // by forcing positive sign and varying radix placement across positions.
      const raw = i % 2 === 0
        ? `${parts[0]} ${parts[1]} ${parts[2]} ${parts[3]}`
        : `0 ${parts[0]} ${parts[2]} ${parts[3]}`;
      const oracle = withUnbound(() => query.parseViewBox(raw));
      const first = query.parseViewBox(raw);
      const second = query.parseViewBox(raw);
      if (oracle === null || first === null) {
        assert.equal(first, oracle, `case ${i} null parity: ${raw}`);
      } else {
        assert.ok(
          Object.is(first.minX, oracle.minX) && Object.is(first.minY, oracle.minY)
          && Object.is(first.width, oracle.width) && Object.is(first.height, oracle.height),
          `case ${i} exact parity: ${raw} -> ${JSON.stringify(first)} vs ${JSON.stringify(oracle)}`,
        );
      }
      if (second === null || oracle === null) {
        assert.equal(second, oracle, `case ${i} cached null parity`);
      } else {
        assert.ok(
          Object.is(second.minX, oracle.minX) && Object.is(second.minY, oracle.minY)
          && Object.is(second.width, oracle.width) && Object.is(second.height, oracle.height),
          `case ${i} cached exact parity: ${raw}`,
        );
      }
    }
  });
});
