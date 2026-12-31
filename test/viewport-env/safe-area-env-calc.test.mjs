import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  ENV_SAFE_AREA_INSET_BOTTOM,
  ENV_SAFE_AREA_INSET_LEFT,
  ENV_SAFE_AREA_INSET_RIGHT,
  ENV_SAFE_AREA_INSET_TOP,
  SAFE_AREA_EDGES,
  SAFE_AREA_ENV_NAMES,
  beginSafeAreaPass,
  endSafeAreaPass,
  getSafeAreaInset,
  getSafeAreaInsets,
  invalidateSafeAreaCache,
  normalizeSafeAreaEdge,
  readSafeAreaInset,
  safeAreaEdgeForEnvName,
} from '../../src/viewport-env/safe-area.mjs';
import {
  createEnvState,
  parseSafeAreaEnvName,
  resolveSafeAreaEnv,
  resolveSafeAreaLengthPx,
} from '../../src/viewport-env/env-state.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { el } from '../air-style/helpers.mjs';

// ADR-030/033: math evaluation runs on the real Rust value kernel through
// value-core-adapter (the retired JS value parser has no fallback).
const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(
    new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
  ))),
  {},
).exports;
const valueCoreAdapter = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
const priorValueProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(() => valueCoreAdapter);
test.after(() => {
  setValueCoreAdapterProvider(priorValueProvider);
});

const evaluateCalc = (text, ctx) => valueCoreAdapter.evaluateCalc(text, ctx);
// The kernel resolveVars takes a Map / plain object / [k, v] entries (no
// callback lookup). This test only ever passes plain objects, so pass them
// straight through.
const resolveVars = (text, vars, options) => valueCoreAdapter.resolveVars(text, vars, options);

const INSETS = { top: 47, right: 21, bottom: 34, left: 13 };
const VIEWPORT = { width: 390, height: 844 };
const EDGE_BITS = {
  top: ENV_SAFE_AREA_INSET_TOP,
  right: ENV_SAFE_AREA_INSET_RIGHT,
  bottom: ENV_SAFE_AREA_INSET_BOTTOM,
  left: ENV_SAFE_AREA_INSET_LEFT,
};

function notchedEnv(overrides = {}) {
  return createEnvState({
    ...VIEWPORT,
    safeAreaInsets: { ...INSETS, ...overrides },
  });
}

function calcViewport(env, extra = {}) {
  return {
    ...VIEWPORT,
    rootPx: env.rootPx,
    safeAreaInsets: getSafeAreaInsets(env),
    ...extra,
  };
}

function assertNeverNaN(value, label) {
  assert.ok(!Number.isNaN(value), `${label}: must never produce NaN (got ${String(value)})`);
  if (typeof value === 'number') assert.ok(Number.isFinite(value), `${label}: finite number`);
  if (value && typeof value === 'object' && 'value' in value) {
    if (value.value !== null) assert.ok(Number.isFinite(value.value), `${label}: finite value field`);
  }
}

test('M1070 exports and edge-name contract: four edge bits, aliases and normalization', () => {
  assert.deepEqual(SAFE_AREA_EDGES, ['top', 'right', 'bottom', 'left']);
  assert.equal(new Set(Object.values(EDGE_BITS)).size, 4);
  assert.deepEqual(SAFE_AREA_ENV_NAMES, {
    top: 'safe-area-inset-top',
    right: 'safe-area-inset-right',
    bottom: 'safe-area-inset-bottom',
    left: 'safe-area-inset-left',
  });

  for (const edge of SAFE_AREA_EDGES) {
    const envName = `safe-area-inset-${edge}`;
    const camel = `safeAreaInset${edge[0].toUpperCase()}${edge.slice(1)}`;
    assert.equal(safeAreaEdgeForEnvName(envName), edge);
    assert.equal(safeAreaEdgeForEnvName(`  ${envName}  `), edge);
    assert.equal(safeAreaEdgeForEnvName(camel), edge);
    assert.equal(normalizeSafeAreaEdge(envName, 'test'), edge);
    assert.equal(normalizeSafeAreaEdge(edge.toUpperCase(), 'test'), edge);
  }

  assert.equal(safeAreaEdgeForEnvName('keyboard-inset-height'), null);
  assert.equal(safeAreaEdgeForEnvName(''), null);
  assert.equal(safeAreaEdgeForEnvName('safe-area-inset-middle'), null);
  assert.throws(() => normalizeSafeAreaEdge('safe-area-inset-middle', 'test'), RangeError);
});

test('M1070 insets: top/right/bottom/left resolve bare, with fallback and in calc/max/min/clamp', () => {
  const env = notchedEnv();
  for (const edge of SAFE_AREA_EDGES) {
    const px = INSETS[edge];
    const envCall = `env(safe-area-inset-${edge})`;
    assert.equal(readSafeAreaInset(env, edge), px, `readSafeAreaInset ${edge}`);
    assert.equal(getSafeAreaInset(env, edge), px);
    assert.equal(getSafeAreaInset(env, `safe-area-inset-${edge}`), px);
    assert.equal(env.getSafeAreaInset(edge), px);

    assert.deepEqual(resolveSafeAreaEnv(envCall, env), {
      value: px,
      edge,
      name: `safe-area-inset-${edge}`,
      fallback: null,
      known: true,
    });
    assert.equal(resolveSafeAreaLengthPx(envCall, env), px);
    assert.equal(resolveSafeAreaLengthPx(`env(safe-area-inset-${edge}, 99px)`, env), px);
    assert.equal(resolveSafeAreaLengthPx(`calc(10px + env(safe-area-inset-${edge}, 0px))`, env), 10 + px);
    assert.equal(resolveSafeAreaLengthPx(`calc(env(safe-area-inset-${edge}) * 2 - 4px)`, env), px * 2 - 4);
    assert.equal(resolveSafeAreaLengthPx(`max(16px, env(safe-area-inset-${edge}))`, env), Math.max(16, px));
    assert.equal(resolveSafeAreaLengthPx(`min(40px, env(safe-area-inset-${edge}))`, env), Math.min(40, px));

    const calcRes = evaluateCalc(`calc(10px + env(safe-area-inset-${edge}, 0px))`, {
      viewport: calcViewport(env),
    });
    assert.deepEqual(calcRes, { value: 10 + px, unit: 'px' }, `evaluateCalc ${edge}`);
  }
});

test('M1070 env() function name is ASCII case-insensitive and args trim whitespace', () => {
  const env = notchedEnv();
  assert.equal(resolveSafeAreaLengthPx('ENV(safe-area-inset-bottom)', env), 34);
  assert.equal(resolveSafeAreaLengthPx('eNv(safe-area-inset-top)', env), 47);
  assert.equal(resolveSafeAreaLengthPx('Env(  safe-area-inset-right  ,  8px  )', env), 21);

  const trimmed = resolveSafeAreaEnv('env(  safe-area-inset-bottom  ,    8px    )', env);
  assert.deepEqual(trimmed, {
    value: 34, edge: 'bottom', name: 'safe-area-inset-bottom', fallback: '8px', known: true,
  });
  const unknownTrimmed = resolveSafeAreaEnv('env(  unknown-safe-var  ,    8px    )', env);
  assert.deepEqual(unknownTrimmed, {
    value: null, edge: null, name: 'unknown-safe-var', fallback: '8px', known: false,
  });
  assert.equal(resolveSafeAreaLengthPx('env(  unknown-safe-var  ,    8px    )', env), 8);
});

test('M1070 fallback contract: known safe-area inset (including explicit 0 and default zero policy) never uses fallback', () => {
  for (const edge of SAFE_AREA_EDGES) {
    const explicitZero = notchedEnv({ [edge]: 0 });
    assert.equal(resolveSafeAreaLengthPx(`env(safe-area-inset-${edge}, 8px)`, explicitZero), 0,
      `${edge}: explicit 0 inset wins over 8px fallback`);
    assert.equal(resolveSafeAreaLengthPx(`calc(10px + env(safe-area-inset-${edge}, 8px))`, explicitZero), 10,
      `${edge}: calc adds 0px, not the 8px fallback`);

    const desktop = createEnvState({ ...VIEWPORT });
    assert.equal(resolveSafeAreaLengthPx(`env(safe-area-inset-${edge}, 8px)`, desktop), 0,
      `${edge}: default zero-policy desktop inset is defined 0px, fallback is not substituted`);

    const missingEdge = createEnvState({ ...VIEWPORT, safeAreaInsets: { [edge]: 7 } });
    for (const other of SAFE_AREA_EDGES.filter((e) => e !== edge)) {
      assert.equal(resolveSafeAreaLengthPx(`env(safe-area-inset-${other}, 8px)`, missingEdge), 0,
        `${other}: unset edge in this module reads 0 (defined), not the 8px fallback`);
    }
  }

  const bottomZero = notchedEnv({ bottom: 0 });
  assert.equal(resolveSafeAreaLengthPx('calc(10px + env(safe-area-inset-bottom, 0px))', bottomZero), 10);
  assert.equal(resolveSafeAreaLengthPx('calc(10px + env(safe-area-inset-bottom, 0px))', notchedEnv()), 44);
  assert.deepEqual(
    evaluateCalc('calc(10px + env(safe-area-inset-bottom, 0px))', { viewport: calcViewport(notchedEnv()) }),
    { value: 44, unit: 'px' },
  );
});

test('M1070 fallback contract: unknown env names use fallback and fail closed (never NaN) without fallback', () => {
  const env = notchedEnv();

  assert.deepEqual(resolveSafeAreaEnv('env(keyboard-inset-height, 8px)', env), {
    value: null, edge: null, name: 'keyboard-inset-height', fallback: '8px', known: false,
  });
  assert.equal(resolveSafeAreaLengthPx('env(keyboard-inset-height, 8px)', env), 8);
  assert.equal(resolveSafeAreaLengthPx('calc(10px + env(keyboard-inset-height, 8px))', env), 18);
  assert.equal(resolveSafeAreaLengthPx('env(unknown-custom-ident, calc(4px + 6px))', env), 10);
  assert.equal(resolveSafeAreaLengthPx('env(unknown-a, max(8px, env(safe-area-inset-bottom)))', env), 34);
  assert.equal(resolveSafeAreaLengthPx('env(unknown-a, max(8px, env(safe-area-inset-bottom)))', notchedEnv({ bottom: 0 })), 8);

  assert.deepEqual(resolveSafeAreaEnv('env(keyboard-inset-height)', env), {
    value: null, edge: null, name: 'keyboard-inset-height', fallback: null, known: false,
  });
  assert.equal(resolveSafeAreaLengthPx('env(keyboard-inset-height)', env), null);
  assert.equal(resolveSafeAreaLengthPx('calc(10px + env(keyboard-inset-height))', env), null);
  assert.equal(evaluateCalc('calc(10px + env(keyboard-inset-height))', { viewport: VIEWPORT }), null);

  assert.equal(resolveSafeAreaLengthPx('env(safe-area-inset-bottom, env(unknown-b, env(unknown-c, 6px)))', env), 34,
    'known outer inset ignores nested env() in its fallback');
  assert.equal(resolveSafeAreaLengthPx('env(unknown-a, env(unknown-b, env(safe-area-inset-left, 2px)))', env), 13,
    'nested unknown fallbacks reach the inner known inset');
  assert.equal(parseSafeAreaEnvName('safe-area-inset-left, max(10px, 20px)'), 'safe-area-inset-left');
  assert.equal(parseSafeAreaEnvName('keyboard-inset-height, 8px'), null);
});

test('M1070 nested var() resolution composes with env() fallback and calc()', () => {
  const env = notchedEnv();
  const vp = calcViewport(env);

  const missingVarFallbackEnv = resolveVars(
    'var(--missing-bottom, env(safe-area-inset-bottom, 0px))',
    {},
  );
  assert.equal(missingVarFallbackEnv, 'env(safe-area-inset-bottom, 0px)');
  assert.equal(resolveSafeAreaLengthPx(missingVarFallbackEnv, env), 34);

  const nestedVars = resolveVars(
    'calc(10px + var(--a, var(--b, env(safe-area-inset-bottom, 0px))))',
    {},
  );
  assert.equal(resolveSafeAreaLengthPx(nestedVars, env), 44);
  assert.deepEqual(evaluateCalc(nestedVars, { viewport: vp }), { value: 44, unit: 'px' });

  const definedVar = resolveVars(
    'calc(10px + var(--bottom-pad))',
    { '--bottom-pad': 'env(safe-area-inset-bottom, 0px)' },
  );
  assert.equal(resolveSafeAreaLengthPx(definedVar, env), 44);

  const envFallbackVar = resolveVars(
    'env(unknown-inset, var(--safe-pad, var(--inner-pad, 5px)))',
    { '--safe-pad': '7px' },
  );
  assert.equal(resolveSafeAreaLengthPx(envFallbackVar, env), 7);

  const envFallbackMissingVar = resolveVars('env(unknown-inset, var(--missing-pad))', {});
  assert.equal(envFallbackMissingVar, null, 'unresolvable var() inside unknown env fallback stays fail-closed');

  const r = createKernelTestHarness([{
    selector: '.box',
    declarations: {
      '--top-offset': '12px',
      paddingTop: 'calc(var(--top-offset) + env(safe-area-inset-top, 0px))',
      paddingBottom: 'calc(10px + env(safe-area-inset-bottom, 0px))',
      paddingLeft: 'var(--missing-left, env(safe-area-inset-left, 0px))',
      paddingRight: 'env(unknown-right, var(--right-fallback, env(safe-area-inset-right, 3px)))',
    },
  }]);
  const node = el('div', { className: 'box' });
  const record = r.resolveNode(node, { viewport: env });
  const readValue = (rec, offset) => new DataView(rec.buffer, rec.byteOffset, rec.byteLength).getFloat32(offset * 4, true);
  assert.ok(record instanceof Uint32Array && record.length === 128);
  assert.equal(readValue(record, STYLE_V2_WORD.PADDING_TOP_VALUE), 59);
  assert.equal(readValue(record, STYLE_V2_WORD.PADDING_BOTTOM_VALUE), 44);
  assert.equal(readValue(record, STYLE_V2_WORD.PADDING_LEFT_VALUE), 13);
  assert.equal(readValue(record, STYLE_V2_WORD.PADDING_RIGHT_VALUE), 21);

  const zeroEnv = notchedEnv({ top: 0, bottom: 0, left: 0, right: 0 });
  const zeroRecord = r.resolveNode(node, { viewport: zeroEnv });
  assert.equal(readValue(zeroRecord, STYLE_V2_WORD.PADDING_TOP_VALUE), 12);
  assert.equal(readValue(zeroRecord, STYLE_V2_WORD.PADDING_BOTTOM_VALUE), 10);
  assert.equal(readValue(zeroRecord, STYLE_V2_WORD.PADDING_LEFT_VALUE), 0);
  assert.equal(readValue(zeroRecord, STYLE_V2_WORD.PADDING_RIGHT_VALUE), 0);
  r.dispose();
});

test('M1070 malformed env() inputs never produce NaN or throw', () => {
  const env = notchedEnv();
  const vp = calcViewport(env);
  const malformed = [
    '',
    'env(',
    'env()',
    'env( )',
    'env(, 8px)',
    'env(safe-area-inset-bottom',
    'env(safe-area-inset-bottom, 8px',
    'env("safe-area-inset-bottom")',
    'env("unterminated)',
    'env(unknown-no-fallback)',
    'env(unknown-empty-fallback,)',
    'env(unknown-empty-fallback,   )',
    'env(unknown-bad-fallback, auto)',
    'env(unknown-bad-fallback, 10px +)',
    'env(unknown-div-zero, calc(10px / 0))',
    'calc(10px + env(unknown-no-fallback))',
    'calc(10px + env(safe-area-inset-bottom,))',
    'calc(env(safe-area-inset-top) + )',
    'myenv(safe-area-inset-top)',
    'foo-env(safe-area-inset-top)',
    'env(unknown, "unclosed)',
  ];
  for (const text of malformed) {
    let lenPx;
    let calcRes;
    let envRes;
    assert.doesNotThrow(() => {
      lenPx = resolveSafeAreaLengthPx(text, env);
      calcRes = evaluateCalc(text, { viewport: vp });
      envRes = resolveSafeAreaEnv(text, env);
    }, `must not throw for ${JSON.stringify(text)}`);
    assertNeverNaN(lenPx, `resolveSafeAreaLengthPx(${text})`);
    assertNeverNaN(calcRes, `evaluateCalc(${text})`);
    assertNeverNaN(envRes, `resolveSafeAreaEnv(${text})`);
    assert.notEqual(lenPx, Infinity);
    if (lenPx !== null) assert.ok(lenPx !== undefined, `not undefined for ${text}`);
  }

  for (const bad of [null, undefined, 123, NaN, {}, [], true]) {
    assert.equal(resolveSafeAreaLengthPx(bad, env), null);
    assert.equal(resolveSafeAreaEnv(bad, env), null);
    // The kernel adapter fails closed on non-string math input with a typed
    // ValueCoreAdapterError (INPUT_INVALID) instead of coercing.
    assert.throws(
      () => evaluateCalc(bad, { viewport: vp }),
      (error) => error instanceof ValueCoreAdapterError
        && error.code === VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID
        && error.details.operation === 'evaluateCalc',
      `evaluateCalc(${String(bad)}) fails closed`,
    );
  }
});

test('M1070 safe-area source hardening: Symbol/coercion-throwing raws and hostile getters never throw or NaN', () => {
  const throwingCoercion = {
    valueOf() { throw new Error('coercion failed'); },
    toString() { throw new Error('string coercion failed'); },
  };
  const symbolEnv = {
    safeAreaInsetTop: Symbol('top'),
    safeAreaInsetRight: throwingCoercion,
    safeAreaInsets: { bottom: Symbol('bottom'), left: 17 },
  };
  let allInsets;
  assert.doesNotThrow(() => { allInsets = getSafeAreaInsets(symbolEnv); });
  assert.deepEqual(allInsets, { top: 0, right: 0, bottom: 0, left: 17 });
  assert.equal(readSafeAreaInset(symbolEnv, 'top'), 0);
  assert.equal(readSafeAreaInset(symbolEnv, 'right'), 0);
  assert.equal(resolveSafeAreaLengthPx('calc(10px + env(safe-area-inset-top, 0px))', symbolEnv), 10);
  assert.equal(resolveSafeAreaLengthPx('calc(10px + env(safe-area-inset-bottom, 0px))', symbolEnv), 10);
  assert.equal(resolveSafeAreaLengthPx('env(safe-area-inset-left, 0px)', symbolEnv), 17);

  const hostileGetterEnv = {
    safeAreaInsetTop: 11,
    get safeAreaInsetBottom() { throw new Error('provider offline'); },
    get safeAreaInsets() { throw new Error('safeAreaInsets trap'); },
  };
  assert.doesNotThrow(() => getSafeAreaInsets(hostileGetterEnv));
  assert.equal(readSafeAreaInset(hostileGetterEnv, 'bottom'), 0);
  assert.equal(readSafeAreaInset(hostileGetterEnv, 'top'), 11);
  assert.equal(resolveSafeAreaLengthPx('calc(5px + env(safe-area-inset-bottom, 0px))', hostileGetterEnv), 5);
  assert.equal(resolveSafeAreaLengthPx('calc(5px + env(safe-area-inset-top, 0px))', hostileGetterEnv), 16);

  const proxyEnv = new Proxy({}, {
    getOwnPropertyDescriptor() { throw new Error('descriptor trap'); },
    get() { throw new Error('get trap'); },
  });
  assert.doesNotThrow(() => {
    assert.deepEqual(getSafeAreaInsets(proxyEnv), { top: 0, right: 0, bottom: 0, left: 0 });
    assert.equal(readSafeAreaInset(proxyEnv, 'left'), 0);
  });
  // Hostile viewport getters fail closed with a typed adapter error rather
  // than being swallowed into null.
  assert.throws(
    () => evaluateCalc('calc(10px + env(safe-area-inset-left, 0px))', { viewport: proxyEnv }),
    (error) => error instanceof ValueCoreAdapterError
      && error.code === VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS
      && error.details.operation === 'evaluateCalc',
  );

  for (const badEdge of ['', '   ', 'middle', 'unknown-inset', null, undefined, 42, Symbol('edge')]) {
    assert.doesNotThrow(() => {
      assert.equal(readSafeAreaInset({ safeAreaInsetTop: 11 }, badEdge), 0);
    }, `readSafeAreaInset bad edge ${String(badEdge)}`);
  }
});

test('M1070 memoization preservation: reference reuse, mutation freshness, pass scope and invalidation', () => {
  const env = { safeAreaInsets: { top: 10, right: 2, bottom: 34, left: 4 } };
  const first = getSafeAreaInsets(env);
  assert.ok(Object.isFrozen(first));
  for (let i = 0; i < 100; i++) {
    assert.equal(getSafeAreaInsets(env), first, 'unchanged raw primitives reuse frozen snapshot object');
    assert.equal(getSafeAreaInsets(env).bottom, 34);
  }

  env.safeAreaInsets.bottom = 20;
  assert.equal(getSafeAreaInsets(env).bottom, 20, 'nested mutation invalidates by raw comparison');
  assert.equal(resolveSafeAreaLengthPx('calc(10px + env(safe-area-inset-bottom, 0px))', env), 30);
  assert.notEqual(resolveSafeAreaLengthPx('env(unknown, env(safe-area-inset-bottom, 0px))', env), 30,
    'known bottom ignores unknown-env branch entirely');

  let getterReads = 0;
  const spied = { width: 390, height: 844 };
  Object.defineProperty(spied, 'safeAreaInsetTop', {
    get() { getterReads += 1; return 44; },
    enumerable: true,
    configurable: true,
  });
  beginSafeAreaPass();
  try {
    for (let i = 0; i < 50; i++) {
      assert.equal(readSafeAreaInset(spied, 'top'), 44);
      assert.equal(resolveSafeAreaLengthPx('env(safe-area-inset-top)', spied), 44);
    }
    assert.equal(getterReads, 1, 'pass scope reads inset provider once across 100+ reads');
    invalidateSafeAreaCache(spied);
    assert.equal(readSafeAreaInset(spied, 'top'), 44);
    assert.equal(getterReads, 2, 'invalidateSafeAreaCache(env) refreshes mid-pass cache');
  } finally {
    endSafeAreaPass();
  }
});
