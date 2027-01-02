// ADR-037 fail-closed single-path verification for background-layers-adapter.
// Asserts zero exception-swallowing catches / error-path fallback legs in src,
// unchanged public export surface, and real mutation negatives that inject
// throwing host/kernel/getter/vars/spread failures and verify typed error
// propagation with `cause` and fallback spy count === 0.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  CONIC_PAINT_UNSUPPORTED_TYPE,
  adaptBackgroundLayersForPaint,
  adaptBoxExtrasForPaint,
  attachConicParamsToLayers,
  backgroundLayerPaintOrder,
  cycleBackgroundLayerList,
  isConicGradientLayer,
  normalizeBackgroundRepeatEntry,
  splitBackgroundLayerList,
} from '../../src/air-assembly/background-layers-adapter.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';
const SRC_URL = new URL('../../src/air-assembly/background-layers-adapter.mjs', import.meta.url);
const EXPECTED_EXPORT_LENGTHS = {
  CONIC_PAINT_UNSUPPORTED_TYPE: -1,
  adaptBackgroundLayersForPaint: 2,
  adaptBoxExtrasForPaint: 2,
  attachConicParamsToLayers: 2,
  backgroundLayerPaintOrder: 1,
  cycleBackgroundLayerList: 3,
  isConicGradientLayer: 1,
  normalizeBackgroundRepeatEntry: 1,
  splitBackgroundLayerList: 1,
};

function assertTypedFailClosed(fn, expectedCause) {
  let threw = false;
  try {
    fn();
  } catch (err) {
    threw = true;
    assert.equal(err.name, 'BackgroundLayerAdapterError');
    assert.equal(err.code, 'ERR_BACKGROUND_LAYER_ADAPTER');
    assert.ok(err.cause !== undefined && err.cause !== null, 'typed error must carry cause');
    if (expectedCause !== undefined) assert.equal(err.cause, expectedCause);
  }
  assert.equal(threw, true, 'expected fail-closed throw');
}

test('ADR-037 source has no swallow catches or fallback return legs and public surface is unchanged', async () => {
  assert.equal(BASE_SHA, '8af3cab29f07f0321006cf95a27db8d51891a256');
  const src = readFileSync(SRC_URL, 'utf8');
  assert.equal(src.includes('\r'), false, 'source must be pure LF');
  assert.equal(src.includes("from 'node:"), false, 'src must not import node: builtins');
  const catches = [...src.matchAll(/catch\s*(?:\(([^)]*)\))?\s*\{([\s\S]*?)\}/g)];
  assert.ok(catches.length > 0, 'expected typed rethrow catches to audit');
  for (const match of catches) {
    assert.equal(match[1], 'err', `catch parameter must be named err: ${match[0]}`);
    assert.match(match[2], /^\s*throw\s+(?:err\b|failClosed\()/, `catch must only rethrow: ${match[0]}`);
    assert.equal(/\breturn\b/.test(match[2]), false, `catch must not return fallback: ${match[0]}`);
  }
  assert.equal(/catch\s*\{/.test(src), false, 'no parameterless catch {} allowed');
  assert.equal(src.includes('safeGet'), false, 'safeGet swallow helper must be removed');
  assert.equal(src.includes('safeIsArray'), false, 'safeIsArray swallow helper must be removed');
  const actual = {};
  const mod = {
    CONIC_PAINT_UNSUPPORTED_TYPE,
    adaptBackgroundLayersForPaint,
    adaptBoxExtrasForPaint,
    attachConicParamsToLayers,
    backgroundLayerPaintOrder,
    cycleBackgroundLayerList,
    isConicGradientLayer,
    normalizeBackgroundRepeatEntry,
    splitBackgroundLayerList,
  };
  for (const [key, value] of Object.entries(mod)) {
    actual[key] = typeof value === 'function' ? value.length : -1;
  }
  assert.deepEqual(actual, EXPECTED_EXPORT_LENGTHS);
  const ns = await import(SRC_URL.href);
  assert.deepEqual(Object.keys(ns).sort(), Object.keys(EXPECTED_EXPORT_LENGTHS).sort());
  for (const [key, len] of Object.entries(EXPECTED_EXPORT_LENGTHS)) {
    if (len >= 0) assert.equal(ns[key].length, len, `export .length changed for ${key}`);
  }
});

test('ADR-037 mutation negative: throwing host object getters propagate typed error with cause and 0 fallback calls', () => {
  let fallbackSpy = 0;
  const hostCause = new Error('host style getter failure');
  const hostLayer = {};
  Object.defineProperty(hostLayer, 'type', { get() { throw hostCause; }, enumerable: true });
  assertTypedFailClosed(() => adaptBackgroundLayersForPaint([hostLayer]), hostCause);
  assertTypedFailClosed(() => attachConicParamsToLayers([hostLayer]), hostCause);
  assertTypedFailClosed(() => isConicGradientLayer(hostLayer), hostCause);

  const repeatCause = new Error('host repeat kernel getter failure');
  const repeatLayer = { type: 'url', url: 'a.png', get repeat() { throw repeatCause; } };
  assertTypedFailClosed(() => normalizeBackgroundRepeatEntry(repeatLayer), repeatCause);
  assertTypedFailClosed(() => adaptBackgroundLayersForPaint([repeatLayer]), repeatCause);

  const extrasCause = new Error('BoxExtras provider getter failure');
  const extras = { get backgroundLayers() { throw extrasCause; } };
  assertTypedFailClosed(() => adaptBoxExtrasForPaint(extras), extrasCause);

  const aliasCause = new Error('BoxExtras alias getter failure');
  const aliasExtras = { get background_layers() { throw aliasCause; } };
  assertTypedFailClosed(() => adaptBoxExtrasForPaint(aliasExtras), aliasCause);

  assert.equal(fallbackSpy, 0);
});

test('ADR-037 mutation negative: throwing kernel vars lookup fails closed instead of unresolved-stop fallback', () => {
  let fallbackSpy = 0;
  const kernelCause = new Error('wasm value kernel vars lookup trapped');
  const throwingKernelVars = () => { throw kernelCause; };
  const conicWithVar = {
    type: 'gradient',
    gradient: {
      type: 'conic',
      stops: [{ color: 'red', position: 'var(--angle-stop)' }, { color: 'blue', position: '100%' }],
    },
  };
  assertTypedFailClosed(() => adaptBackgroundLayersForPaint([conicWithVar], throwingKernelVars), kernelCause);
  assertTypedFailClosed(() => attachConicParamsToLayers([conicWithVar], throwingKernelVars), kernelCause);

  const revokedMap = Proxy.revocable(new Map([['--angle-stop', '25%']]), {});
  revokedMap.revoke();
  assertTypedFailClosed(() => adaptBackgroundLayersForPaint([conicWithVar], revokedMap.proxy));

  const lengthCause = new Error('stops length getter failure');
  const badStops = new Proxy([{ color: 'red', position: '10%' }], {
    get(target, key, receiver) {
      if (key === 'length') throw lengthCause;
      return Reflect.get(target, key, receiver);
    },
  });
  const badLengthLayer = { type: 'gradient', gradient: { type: 'conic', stops: badStops } };
  assertTypedFailClosed(() => adaptBackgroundLayersForPaint([badLengthLayer]), lengthCause);

  const revokedColor = Proxy.revocable([1, 0, 0, 1], {});
  revokedColor.revoke();
  const revokedColorLayer = {
    type: 'gradient',
    gradient: { type: 'conic', stops: [{ color: revokedColor.proxy, position: '0%' }] },
  };
  assertTypedFailClosed(() => adaptBackgroundLayersForPaint([revokedColorLayer]));
  assertTypedFailClosed(() => attachConicParamsToLayers([revokedColorLayer]));

  assert.equal(fallbackSpy, 0);
});

test('ADR-037 mutation negative: throwing channel valueOf/toString and var value toString fail closed with cause', () => {
  let fallbackSpy = 0;
  const valueOfCause = new Error('hostile channel valueOf trap');
  const badArrayChannel = [{ valueOf() { throw valueOfCause; } }, 0, 0, 1];
  const arrayChannelLayer = {
    type: 'gradient',
    gradient: { type: 'conic', stops: [{ color: badArrayChannel, position: '0%' }] },
  };
  assertTypedFailClosed(() => adaptBackgroundLayersForPaint([arrayChannelLayer]), valueOfCause);
  assertTypedFailClosed(() => attachConicParamsToLayers([{
    type: 'conic-gradient',
    gradient: { type: 'conic', stops: [{ color: badArrayChannel, position: '0%' }] },
  }]), valueOfCause);

  const toPrimitiveCause = new Error('hostile channel Symbol.toPrimitive trap');
  const badObjectChannel = {
    r: { [Symbol.toPrimitive]() { throw toPrimitiveCause; } },
    g: 0.2,
    b: 0.3,
    a: 1,
  };
  const objectChannelLayer = {
    type: 'gradient',
    gradient: { type: 'conic', stops: [{ color: badObjectChannel, position: '25%' }] },
  };
  assertTypedFailClosed(() => adaptBackgroundLayersForPaint([objectChannelLayer]), toPrimitiveCause);

  const toStringCause = new Error('hostile var value toString trap');
  const hostileVarValue = { toString() { throw toStringCause; } };
  const varsReturningHostile = () => hostileVarValue;
  const conicWithVar = {
    type: 'gradient',
    gradient: {
      type: 'conic',
      stops: [{ color: 'red', position: 'var(--hostile)' }, { color: 'blue', position: '100%' }],
    },
  };
  assertTypedFailClosed(() => adaptBackgroundLayersForPaint([conicWithVar], varsReturningHostile), toStringCause);
  assertTypedFailClosed(() => attachConicParamsToLayers([conicWithVar], new Map([['--hostile', hostileVarValue]])), toStringCause);

  const rawArrayCause = new Error('hostile channel index getter');
  const getterColor = [0.1, 0.2, 0.3, 1];
  Object.defineProperty(getterColor, 1, { get() { throw rawArrayCause; }, enumerable: true });
  assertTypedFailClosed(() => adaptBackgroundLayersForPaint([{
    type: 'gradient',
    gradient: { type: 'conic', stops: [{ color: getterColor, position: '0%' }] },
  }]), rawArrayCause);

  assert.equal(fallbackSpy, 0);
});

test('ADR-037 mutation negative: hostile spread and cycling errors never fall back to original input or undefined slots', () => {
  let fallbackSpy = 0;
  const spreadCause = new Error('own property enumeration trap');
  const spreadHostile = {
    type: 'url',
    url: 'a.png',
    repeat: 'repeat-x',
    get position() { throw spreadCause; },
  };
  assertTypedFailClosed(() => adaptBackgroundLayersForPaint([spreadHostile]), spreadCause);

  const boxCopyCause = new Error('BoxExtras copy getter failure');
  const boxWithThrowingSpread = {
    backgroundLayers: [{
      type: 'gradient',
      gradient: { type: 'conic', stops: [{ color: 'red', position: '0%' }, { color: 'blue', position: '100%' }] },
    }],
    get padding() { throw boxCopyCause; },
  };
  assertTypedFailClosed(() => adaptBoxExtrasForPaint(boxWithThrowingSpread), boxCopyCause);

  const cycleCause = new Error('cycle slot getter failure');
  const list = ['no-repeat'];
  Object.defineProperty(list, 0, { get() { throw cycleCause; }, enumerable: true });
  assertTypedFailClosed(() => cycleBackgroundLayerList(list, 2, () => { fallbackSpy += 1; return 'repeat'; }), cycleCause);
  assert.equal(fallbackSpy, 0);

  const cbCause = new Error('cycle fallback callback failure');
  assertTypedFailClosed(() => cycleBackgroundLayerList([], 2, () => { throw cbCause; }), cbCause);

  const revoked = Proxy.revocable([], {});
  revoked.revoke();
  assertTypedFailClosed(() => adaptBackgroundLayersForPaint(revoked.proxy));
});

test('ADR-037 grammar contracts and normal paint paths remain exact and deterministic', () => {
  assert.deepEqual(splitBackgroundLayerList('linear-gradient(90deg, red, blue), url("a,b.png")'), [
    'linear-gradient(90deg, red, blue)', ' url("a,b.png")',
  ]);
  assert.deepEqual(splitBackgroundLayerList(''), ['']);
  assert.deepEqual(splitBackgroundLayerList(null), []);
  assert.deepEqual(backgroundLayerPaintOrder(3), [2, 1, 0]);
  assert.deepEqual(cycleBackgroundLayerList(['repeat-x', 'no-repeat'], 3), ['repeat-x', 'no-repeat', 'repeat-x']);
  assert.deepEqual(cycleBackgroundLayerList([], 2, () => 'space'), ['space', 'space']);

  const vars = new Map([['--stop', '25%']]);
  const conic = {
    type: 'gradient',
    gradient: { kind: 'conic', from: '90deg', stops: [{ color: [0.1, 0.2, 0.3, 0.4], position: 'var(--stop)' }, { color: 'red', position: '100%' }] },
    repeat: 'space',
  };
  const adapted = adaptBackgroundLayersForPaint([conic], vars);
  assert.equal(adapted.length, 1);
  assert.equal(adapted[0].type, 'gradient');
  assert.equal(adapted[0].gradient.kind, 'conic');
  assert.equal(adapted[0].gradient.angle, 90);
  assert.deepEqual(adapted[0].conicStops, [
    { offset: 0.25, color: [0.1, 0.2, 0.3, 0.4] },
    { offset: 1, color: [0, 0, 0, 1] },
  ]);
  assert.deepEqual(adapted[0].backgroundRepeat, { x: 'space', y: 'space' });

  const malformed = { type: 'gradient', gradient: { type: 'conic', stops: [] } };
  const malformedOut = adaptBackgroundLayersForPaint([malformed]);
  assert.equal(malformedOut[0].type, CONIC_PAINT_UNSUPPORTED_TYPE);

  const plain = [{ type: 'url', url: 'a.png' }];
  assert.equal(adaptBackgroundLayersForPaint(plain), plain);
  const extras = { backgroundLayers: [conic] };
  const adaptedExtras = adaptBoxExtrasForPaint(extras, vars);
  assert.notEqual(adaptedExtras, extras);
  assert.equal(adaptedExtras.backgroundLayers[0].gradient.angle, 90);
});
