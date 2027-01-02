/**
 * M980 VALUECOREWRAP: differential test for the optimized value core adapter
 * packaging layer against the audit-tower-base baseline module.
 *
 * Every case records each kernel export call (name, argument values in order)
 * and compares:
 *   - call names + argument values/order (100% identical, no skipped/cached calls)
 *   - returned values (deep equal, key order, f32 precision)
 *   - thrown error name/code/message on error paths
 *   - buffer growth: views are rebuilt after an external or in-call grow
 *   - spy counts on success and error-code paths
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const ADAPTER_PATH = fileURLToPath(new URL('../../src/air-style/value-core-adapter.mjs', import.meta.url));
const WASM_PATH = fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));

const current = await import(pathToFileURL(ADAPTER_PATH).href);

function loadBaseline() {
  const source = execFileSync('git', ['show', '345512bd6f9b996a956c7a80fc5f98ca8829360f:src/air-style/value-core-adapter.mjs'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const dir = mkdtempSync(join(tmpdir(), 'm980-value-core-wrapper-'));
  const file = join(dir, 'value-core-adapter.baseline.mjs');
  writeFileSync(file, source, 'utf8');
  return { dir, url: pathToFileURL(file).href };
}

const baselineLocation = loadBaseline();
const baseline = await import(baselineLocation.url);

process.on('exit', () => {
  try {
    rmSync(baselineLocation.dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
});

const wasmBytes = new Uint8Array(readFileSync(WASM_PATH));
const wasmModule = new WebAssembly.Module(wasmBytes);
const realExports = new WebAssembly.Instance(wasmModule, {}).exports;
const realMemory = realExports.memory;

function normalizeValue(value) {
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return { __num: '-0' };
    if (Number.isNaN(value)) return { __num: 'NaN' };
    if (!Number.isFinite(value)) return { __num: String(value) };
    if (!Number.isInteger(value)) {
      const dv = new DataView(new ArrayBuffer(8));
      dv.setFloat64(0, value, true);
      return { __float: value, __bits: [dv.getUint32(0, true), dv.getUint32(4, true)] };
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(normalizeValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = normalizeValue(value[key]);
    const extra = {};
    for (const key of Object.getOwnPropertyNames(value)) {
      if (!Object.prototype.hasOwnProperty.call(out, key) && key !== 'length') {
        const desc = Object.getOwnPropertyDescriptor(value, key);
        if (desc && desc.enumerable === false) extra[key] = normalizeValue(value[key]);
      }
    }
    if (Object.keys(extra).length > 0) return { __obj: out, __nonEnumerable: extra };
    return out;
  }
  return value;
}

function normalizeArgs(args) {
  return args.map((arg) => normalizeValue(arg));
}

function makeRecordingBinding(options = {}) {
  const record = {
    calls: [],
    errorSlot: null,
    parseStatus: undefined,
    throwOn: null,
    grow: options.grow || 0,
  };
  const wrapped = { memory: realMemory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    const original = realExports[key];
    wrapped[key] = (...args) => {
      record.calls.push({ name: key, args: normalizeArgs(args) });
      if (key === record.throwOn) throw new Error('injected export failure');
      const result = original(...args);
      if (record.grow > 0 && /^air_style_value_parse_/.test(key)) {
        record.grow -= 1;
        realMemory.grow(1);
      }
      if (key === 'air_style_value_parse_length' && record.parseStatus !== undefined) {
        return record.parseStatus;
      }
      if (key === 'air_style_value_error_code' && record.errorSlot !== null) {
        return record.errorSlot;
      }
      return result;
    };
  }
  const binding = { exports: wrapped, memory: realMemory };
  return { binding, record, wrapped };
}

function runBoth(method, args, options = {}) {
  const recCurrent = makeRecordingBinding(options);
  const recBaseline = makeRecordingBinding(options);
  if (options.configure) {
    options.configure(recCurrent.record);
    options.configure(recBaseline.record);
  }
  const baselineAdapter = baseline.createValueCoreAdapter(recBaseline.binding);
  const currentAdapter = current.createValueCoreAdapter(recCurrent.binding);
  let baselineResult;
  try {
    baselineResult = { ok: true, value: normalizeValue(baselineAdapter[method](...args)) };
  } catch (error) {
    baselineResult = {
      ok: false,
      name: error && error.name,
      code: error && error.code,
      message: error && error.message,
      status: error && error.status,
    };
  }
  let currentResult;
  try {
    currentResult = { ok: true, value: normalizeValue(currentAdapter[method](...args)) };
  } catch (error) {
    currentResult = {
      ok: false,
      name: error && error.name,
      code: error && error.code,
      message: error && error.message,
      status: error && error.status,
    };
  }
  return {
    baselineResult,
    currentResult,
    baselineCalls: recBaseline.record.calls,
    currentCalls: recCurrent.record.calls,
  };
}

test('M980 export surface matches the baseline module', () => {
  const currentKeys = Object.keys(current).sort();
  const baselineKeys = Object.keys(baseline).sort();
  assert.deepEqual(currentKeys, baselineKeys);
});

test('M980 base methods: call names/args/results identically recorded for success and invalid inputs', () => {
  const cases = [
    ['parseLength', ['12.5px']],
    ['parseLength', ['2em']],
    ['parseLength', ['calc(100% - 10px)']],
    ['parseLength', ['calc(1px + 2px)']],
    ['parseLength', ['not-a-length']],
    ['parseLength', ['']],
    ['parseLength', ['12px', { strict: true }]],
    ['parseColor', ['#rrggbb']],
    ['parseColor', ['rgba(10, 20, 30, 0.5)']],
    ['parseColor', ['#00ff00']],
    ['parseColor', ['transparent']],
    ['parseColor', ['#00ff00', { currentColor: 'red' }]],
    ['parseColor', ['1px', { strict: true }]],
    ['parseFilterList', ['blur(2px)']],
    ['parseFilterList', ['url("a b.svg") blur(2px)']],
    ['parseFilterList', ['drop-shadow(1px 2px 3px red)']],
    ['parseFilterList', ['url(x.svg)', {}]],
    ['parseFilterList', ['blur(1em)', { lengthCtx: { parentFontSize: 20, rootFontSize: 16, viewport: { width: 300, height: 200 } } }]],
    ['parseFilterList', ['not-a-filter', { strict: true }]],
    ['parseTransform', ['translate(4px, 6px)']],
    ['parseTransform', ['rotate(45deg) translate(10%, 20%)']],
    ['parseTransform', ['matrix(1, 0, 0, 1, 2, 3)']],
    ['parseTransform', ['nope', { strict: true }]],
  ];
  for (const [method, args] of cases) {
    const out = runBoth(method, args);
    assert.deepEqual(out.currentCalls, out.baselineCalls, `calls differ for ${method}(${JSON.stringify(args)})`);
    assert.deepEqual(out.currentResult, out.baselineResult, `result differs for ${method}(${JSON.stringify(args)})`);
  }
});

test('M980 ext methods: call names/args/results identical across base + ext surface', () => {
  const cases = [
    ['evaluateCalc', ['10px + 2em', { parentFontSize: 16, rootFontSize: 16 }]],
    ['evaluateCalc', ['calc(100% - 10px)', { percentBase: 200 }]],
    ['evaluateCalc', ['not-calc']],
    ['resolveLength', [{ value: 12, unit: 'px' }]],
    ['resolveLength', [{ value: 0, unit: 'calc', expression: '1px + 2px' }]],
    ['resolveLength', [{ value: 'bad', unit: 'px' }]],
    ['resolveVars', ['var(--a)', new Map([['--a', '12px']])]],
    ['resolveVars', ['var(--a)', { '--a': '2em' }]],
    ['resolveVars', ['var(--a)', [['--a', '3px']]]],
    ['expandShorthand', ['margin', '1px 2px']],
    ['expandShorthand', ['background', 'red']],
    ['decomposeAffinePercentCalc', ['translate(10%, 20%)']],
    ['decomposeAffinePercentCalc', ['nope']],
    ['parseBackgroundImageLayers', ['url(a.png), linear-gradient(red, blue)']],
    ['parseKeyframes', ['from { opacity: 0; } to { opacity: 1; }']],
    ['resolveClipPath', [{ type: 'inset', top: { unit: 'px', value: 1 }, right: { unit: 'px', value: 2 }, bottom: { unit: 'px', value: 3 }, left: { unit: 'px', value: 4 }, round: null }, { width: 100, height: 100 }]],
    ['serializeAnimationShorthand', [{ name: 'x', duration: 1, delay: 0, timingFunction: 'ease' }]],
    ['serializeTransitionShorthand', [{ property: 'all', duration: 1, delay: 0, timingFunction: 'ease' }]],
    ['evaluateTimingFunction', ['ease', 0.5]],
    ['evaluateTimingFunction', ['cubic-bezier(0.1, 0.2, 0.3, 0.4)', 0.25]],
    ['sampleAnimationProgress', [{ duration: 2, delay: 0, iterationCount: 'infinite', direction: 'normal', fillMode: 'none' }, 500]],
    ['isValidMixBlendMode', ['multiply']],
    ['isValidIsolation', ['isolate']],
    ['isValidTextDecoration', ['underline']],
    ['normalizeGridLine', ['span 2 / 3']],
    ['parseAlignmentKeyword', ['align-items', 'center']],
    ['parseAnimationLonghands', [{ duration: '1s', name: 'x' }]],
    ['parseTransitionLonghands', [{ property: 'all', duration: '1s' }]],
    ['parseFlexBasis', ['10px']],
    ['parseFlexBasis', ['auto']],
    ['parseFlexBasis', ['content']],
    ['parseFontVariantNumeric', ['tabular-nums']],
    ['parseCssContent', ['"hello"']],
    ['parseGridAutoFlow', ['row dense']],
    ['parseGridTrackList', ['10px 20px']],
    ['parseShadowList', ['1px 2px 3px red']],
    ['parseFontStyle', ['italic 12deg']],
    ['parseGradient', ['linear-gradient(red, blue)']],
    ['parseObjectPosition', ['50% 50%']],
    ['parseBackgroundPosition', ['center top']],
    ['parseBackgroundSize', ['cover']],
    ['parseClipPath', ['inset(10px round 5px)']],
    ['parseAnimationShorthand', ['1s ease x']],
    ['parseTransitionShorthand', ['all 1s ease']],
  ];
  for (const [method, args] of cases) {
    const out = runBoth(method, args);
    assert.deepEqual(out.currentCalls, out.baselineCalls, `calls differ for ${method}(${JSON.stringify(args)})`);
    assert.deepEqual(out.currentResult, out.baselineResult, `result differs for ${method}(${JSON.stringify(args)})`);
  }
});

test('M980 error paths: typed error name/code/message and spy counts identical', () => {
  const scenarios = [
    { name: 'parse_status_99', configure: (record) => { record.parseStatus = 99; record.errorSlot = 99; }, method: 'parseLength', args: ['12px'] },
    { name: 'error_slot_mismatch', configure: (record) => { record.errorSlot = 7; }, method: 'parseLength', args: ['12px'] },
    { name: 'export_throws', configure: (record) => { record.throwOn = 'air_style_value_parse_length'; }, method: 'parseLength', args: ['12px'] },
    { name: 'strict_invalid', configure: () => {}, method: 'parseColor', args: ['nope', { strict: true }] },
  ];
  for (const scenario of scenarios) {
    const out = runBoth(scenario.method, scenario.args, { configure: scenario.configure });
    assert.deepEqual(out.currentCalls, out.baselineCalls, `calls differ for ${scenario.name}`);
    assert.deepEqual(out.currentResult, out.baselineResult, `result differs for ${scenario.name}`);
    assert.equal(out.currentResult.ok, false, `expected error for ${scenario.name}`);
  }
});

test('M980 memory grow: views rebuilt after external and in-call memory.grow', () => {
  for (const method of ['parseLength', 'parseFilterList', 'parseTransform']) {
    const args = method === 'parseLength' ? ['12.5px']
      : method === 'parseFilterList' ? ['url(grow.svg) blur(2px)'] : ['translate(3px, 4px)'];
    const out = runBoth(method, args, {
      configure: (record) => { record.grow = 1; },
    });
    assert.deepEqual(out.currentCalls, out.baselineCalls);
    assert.deepEqual(out.currentResult, out.baselineResult);
  }
  // External grow between calls on the same adapter instance.
  const adapter = current.createValueCoreAdapter({ exports: realExports, memory: realMemory });
  assert.deepEqual(adapter.parseLength('12.5px'), { value: 12.5, unit: 'px' });
  realMemory.grow(1);
  const after = adapter.parseLength('calc(1px + 2px)');
  assert.equal(after.unit, 'calc');
  assert.equal(after.expression, 'calc(1px + 2px)');
});

test('M980 safe-area / lengthCtx options and missing-export error parity', () => {
  const cases = [
    ['parseFilterList', ['blur(1ch)', { lengthCtx: { safeAreaInsetTop: 2, viewport: { width: 320, height: 200, safeArea: { top: 5 } } } }]],
    ['parseFilterList', ['blur(1em)', { lengthCtx: { safeAreaInsets: { left: 3 }, viewport: { safeAreaInsets: { bottom: 7 } } } }]],
    ['evaluateCalc', ['calc(env(safe-area-inset-top) + 1px)', { safeAreaInsetTop: 10, viewport: { safeArea: { top: 4 } } }]],
    ['parseColor', ['red', { strict: 'yes' }]],
    ['parseLength', [123]],
    ['parseLength', ['12px', 42]],
    ['resolveLength', [{ value: 1, unit: 'unknown' }]],
    ['sampleAnimationProgress', [null, 10]],
  ];
  for (const [method, args] of cases) {
    const out = runBoth(method, args);
    assert.deepEqual(out.currentCalls, out.baselineCalls, `calls differ for ${method}`);
    assert.deepEqual(out.currentResult, out.baselineResult, `result differs for ${method}`);
  }

  for (const extName of ['air_style_value_parse_gradient', 'air_style_value_parse_font_style']) {
    for (const mode of ['missing', 'non-function', 'throwing-getter']) {
      const makeBinding = (mod) => {
        const baseExports = {};
        for (const key of Object.keys(realExports)) {
          if (key === 'memory') continue;
          baseExports[key] = realExports[key];
        }
        baseExports.memory = realMemory;
        if (mode === 'missing') delete baseExports[extName];
        else if (mode === 'non-function') baseExports[extName] = 123;
        else Object.defineProperty(baseExports, extName, { get() { throw new Error('boom'); } });
        return { exports: baseExports, memory: realMemory };
      };
      const m = extName === 'air_style_value_parse_gradient' ? 'parseGradient' : 'parseFontStyle';
      const a = extName === 'air_style_value_parse_gradient' ? 'linear-gradient(red, blue)' : 'italic';
      const ab = baseline.createValueCoreAdapter(makeBinding(baseline));
      const ac = current.createValueCoreAdapter(makeBinding(current));
      const cap = (fn) => {
        try { return { ok: true, v: fn() }; } catch (e) { return { ok: false, name: e.name, code: e.code, message: e.message, exportName: e.exportName }; }
      };
      assert.deepEqual(cap(() => ac[m](a)), cap(() => ab[m](a)), `${extName} ${mode}`);
    }
  }

  // Non-integer kernel return value must throw structural error identically.
  for (const badRet of [NaN, 1.5, '0', null]) {
    const wrap = () => {
      const ex = { memory: realMemory };
      for (const key of Object.keys(realExports)) {
        if (key === 'memory') continue;
        ex[key] = realExports[key];
      }
      ex.air_style_value_error_code = () => 0;
      ex.air_style_value_parse_length = () => badRet;
      return { exports: ex, memory: realMemory };
    };
    const ab = baseline.createValueCoreAdapter(wrap());
    const ac = current.createValueCoreAdapter(wrap());
    const cap = (fn) => {
      try { return { ok: true, v: fn() }; } catch (e) { return { ok: false, name: e.name, code: e.code, message: e.message }; }
    };
    assert.deepEqual(cap(() => ac.parseLength('1px')), cap(() => ab.parseLength('1px')));
  }
});
