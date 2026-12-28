import test from 'node:test';
import assert from 'node:assert/strict';

import {
  Lk2EncodeError,
  buildDeltaFrame,
  buildDeltaInsertTemplate,
  buildFullFrame,
  compileDeltaFrame,
  compileFullFrame,
  encodeFullFrameFromState,
  encodeLk2Header,
  encodeNodeRecord,
  encodeNormalizedStyleRecord,
  encodeNormalizedTextBundle,
  encodeStyleRecord,
  encodeTextBundle,
  isAlreadyNormalizedBundleForMount,
  normalizeDeltaOp,
  normalizeDeltaOps,
  normalizeFirstLineText,
  normalizeFontMetrics,
  normalizeFrameFlags,
  normalizeFullPayload,
  normalizeNodeRecord,
  normalizeStyle,
  normalizeTextBundle,
  normalizeTextMetrics,
  normalizeViewport,
  styleContentKey,
  styleContentKeyNormalized,
  styleFontMetricsCacheKey,
  textBundleContentKey,
} from '../../src/lk2/frame.mjs';

const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const EMPTY_TEXT = { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };

function defineOwn(obj, key, value) {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

function assertLk2Error(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof Lk2EncodeError, `expected Lk2EncodeError, got ${error?.constructor?.name}: ${error?.message}`);
    if (code !== undefined) assert.equal(error.code, code);
    assert.equal(typeof error.code, 'string');
    return true;
  });
}

test('throwing Symbol.toStringTag getters fail closed as Lk2EncodeError, never raw throws', () => {
  const makeTagged = (props) => {
    const o = { ...props };
    Object.defineProperty(o, Symbol.toStringTag, {
      enumerable: false,
      configurable: true,
      get() { throw new Error('tag getter exploded'); },
    });
    return o;
  };
  assertLk2Error(() => normalizeViewport(makeTagged({ width: 1, height: 1, dpr: 1 })), 'INVALID_TYPE');
  assertLk2Error(() => normalizeStyle(makeTagged({ a: 1 })), 'INVALID_TYPE');
  assertLk2Error(() => normalizeTextBundle(makeTagged({ text: 'x' })), 'INVALID_TYPE');
  assertLk2Error(() => normalizeNodeRecord(makeTagged({ id: 1, styleId: 1, textRef: 1, tag: 'div' })), 'INVALID_TYPE');
  assertLk2Error(() => encodeLk2Header(makeTagged({ viewport: VIEWPORT, treeKey: 't' })), 'INVALID_TYPE');
  assertLk2Error(() => styleContentKey(makeTagged({ a: 1 })), 'INVALID_TYPE');
});

test('revoked proxies fail closed as Lk2EncodeError instead of TypeError', () => {
  const revoked = (target) => {
    const { proxy, revoke } = Proxy.revocable(target, {});
    revoke();
    return proxy;
  };
  assertLk2Error(() => normalizeViewport(revoked({ width: 1, height: 1, dpr: 1 })), 'INVALID_TYPE');
  assertLk2Error(() => normalizeStyle(revoked({ a: 1 })), 'INVALID_TYPE');
  assertLk2Error(() => normalizeTextBundle(revoked({ text: 'x' })), 'INVALID_TYPE');
});

test('throwing ownKeys proxies fail closed as Lk2EncodeError without partial output', () => {
  const throwingOwnKeys = new Proxy({ a: 1 }, {
    ownKeys() { throw new Error('ownKeys exploded'); },
  });
  assert.throws(() => normalizeStyle(throwingOwnKeys), (error) => {
    assert.ok(error instanceof Lk2EncodeError, `expected Lk2EncodeError, got ${error}`);
    return true;
  });
});

test('__proto__ style keys never pollute prototypes or escape as setter hijacks', () => {
  // Documented legacy semantics (pinned by content-key + M331 tests): the
  // '__proto__' key is validated but dropped by the plain-object assignment
  // (null value => null prototype; primitive => ignored), and the content
  // key skips it. Hardening must preserve that exactly while guaranteeing
  // no Object.prototype pollution and no prototype replacement beyond the
  // legacy null case. {display:block}-equivalence is asserted in M331.
  for (const value of ['x', 5, false, null]) {
    const input = {};
    defineOwn(input, '__proto__', value);
    defineOwn(input, 'b', 2);
    const out = normalizeStyle(input);
    assert.equal({}.polluted, undefined);
    assert.equal(Object.prototype.polluted, undefined);
    assert.notEqual(Object.getPrototypeOf(out), { polluted: 1 });
    if (value === null) {
      assert.equal(Object.getPrototypeOf(out), null, 'legacy null __proto__ yields null-prototype output');
    } else {
      assert.equal(Object.getPrototypeOf(out), Object.prototype, `__proto__=${String(value)} must not replace output prototype`);
    }
    assert.equal(out.b, 2);
    const bytes = encodeStyleRecord(input);
    assert.ok(bytes instanceof Uint8Array && bytes.length > 0);
    // Content key follows legacy: __proto__ does not contribute.
    assert.equal(styleContentKey(input), styleContentKey(normalizeStyle(input)));
    assert.equal(styleContentKey(input), styleContentKey({ b: 2 }));
  }
  // Object-valued __proto__ still rejects as unsupported (no setter hijack).
  const evil = {};
  defineOwn(evil, '__proto__', { polluted: 1 });
  assertLk2Error(() => normalizeStyle(evil), 'INVALID_STYLE_VALUE');
  assert.equal({}.polluted, undefined);
});

test('transformContainingBlock must be boolean when present (no silent coercion)', () => {
  const base = { id: 1, styleId: 1, textRef: 1, tag: 'div' };
  for (const bad of ['yes', 'true', 1, 0, null, {}, []]) {
    assertLk2Error(() => normalizeNodeRecord({ ...base, transformContainingBlock: bad }), 'INVALID_TYPE');
    assertLk2Error(() => normalizeNodeRecord({ ...base, transform_containing_block: bad }), 'INVALID_TYPE');
  }
  assert.equal(normalizeNodeRecord({ ...base, transformContainingBlock: true }).transformContainingBlock, true);
  assert.equal(normalizeNodeRecord({ ...base, transformContainingBlock: false }).transformContainingBlock, false);
  assert.equal(normalizeNodeRecord({ ...base }).transformContainingBlock, false);
  // flags agreement still enforced for booleans.
  assertLk2Error(() => normalizeNodeRecord({ ...base, flags: 4, transformContainingBlock: false }), 'INVALID_NODE');
  assertLk2Error(() => normalizeNodeRecord({ ...base, flags: 0, transformContainingBlock: true }), 'INVALID_NODE');
  assert.equal(normalizeNodeRecord({ ...base, flags: 4, transformContainingBlock: true }).transformContainingBlock, true);
  assert.equal(normalizeNodeRecord({ ...base, flags: 4 }).transformContainingBlock, true);
});

test('intrinsic must be exactly a [width, height] pair (extra elements rejected)', () => {
  const base = { id: 1, styleId: 1, textRef: 1, tag: 'div' };
  assert.deepEqual(normalizeNodeRecord({ ...base, intrinsic: [1, 2] }).intrinsic, [1, 2]);
  assert.deepEqual(normalizeNodeRecord({ ...base, intrinsic: new Float32Array([3, 4]) }).intrinsic, [3, 4]);
  assertLk2Error(() => normalizeNodeRecord({ ...base, intrinsic: [1, 2, 999] }), 'INVALID_TYPE');
  assertLk2Error(() => normalizeNodeRecord({ ...base, intrinsic: new Float32Array([1, 2, 3]) }), 'INVALID_TYPE');
  assertLk2Error(() => normalizeNodeRecord({ ...base, intrinsic: [1] }), 'INVALID_TYPE');
  assertLk2Error(() => normalizeNodeRecord({ ...base, intrinsic: [] }), 'INVALID_TYPE');
});

test('top-level w/h viewport aliases are honored by full and delta frame builders', () => {
  const full = compileFullFrame({
    w: 800, h: 600, dpr: 1, treeKey: 't', roots: [], styles: [], texts: [], nodes: [],
  });
  assert.deepEqual(full.viewport, { width: 800, height: 600, dpr: 1 });
  const delta = compileDeltaFrame({ w: 1024, h: 768, dpr: 2, treeKey: 't', ops: [] });
  assert.deepEqual(delta.viewport, { width: 1024, height: 768, dpr: 2 });
  // Canonical width/height still win over w/h when both present.
  const mixed = compileFullFrame({
    viewport: VIEWPORT, w: 1, h: 1, treeKey: 't', roots: [], styles: [], texts: [], nodes: [],
  });
  assert.deepEqual(mixed.viewport, { width: 800, height: 600, dpr: 1 });
  const plain = buildFullFrame({
    w: 10, h: 20, dpr: 1, treeKey: 't', roots: [], styles: [], texts: [], nodes: [],
  });
  assert.ok(plain instanceof Uint8Array);
  const plainDelta = buildDeltaFrame({ w: 10, h: 20, dpr: 1, treeKey: 't', ops: [] });
  assert.ok(plainDelta instanceof Uint8Array);
});

test('hostile label/index/path arguments never escape as TypeError', () => {
  const throwingToString = { toString() { throw new Error('label exploded'); } };
  // null inputs short-circuit before label interpolation; bad inputs must
  // still produce Lk2EncodeError with a usable message.
  assertLk2Error(() => normalizeFontMetrics(5, throwingToString), 'INVALID_TYPE');
  assertLk2Error(() => normalizeTextMetrics(5, throwingToString), 'INVALID_TYPE');
  assertLk2Error(() => normalizeFirstLineText(5, Symbol('L')), 'INVALID_TYPE');
  assertLk2Error(() => normalizeNodeRecord(null, Symbol('P')), 'INVALID_TYPE');
  assertLk2Error(() => normalizeNodeRecord(null, throwingToString), 'INVALID_TYPE');
  assertLk2Error(() => normalizeDeltaOp(null, Symbol('i')), 'INVALID_TYPE');
  assertLk2Error(() => normalizeDeltaOp(null, throwingToString), 'INVALID_TYPE');
  // Valid inputs with odd labels still normalize (label only affects errors).
  assert.equal(normalizeFontMetrics(null, throwingToString), null);
  assert.equal(normalizeFirstLineText(null, Symbol('L')), null);
  const reset = normalizeDeltaOp({ op: 'Reset' }, Symbol('i'));
  assert.equal(reset.op, 0x0b);
});

test('hostile kind values fail with Lk2EncodeError (throwing toJSON contained)', () => {
  const evilKind = { toJSON() { throw new Error('toJSON exploded'); } };
  assertLk2Error(() => encodeLk2Header({ kind: evilKind, viewport: VIEWPORT, treeKey: 't' }), 'INVALID_KIND');
  // Circular kind must not blow up error formatting either.
  const circular = {};
  circular.self = circular;
  assertLk2Error(() => encodeLk2Header({ kind: circular, viewport: VIEWPORT, treeKey: 't' }), 'INVALID_KIND');
  assertLk2Error(() => encodeLk2Header({ kind: Symbol('k'), viewport: VIEWPORT, treeKey: 't' }), 'INVALID_KIND');
  assertLk2Error(() => encodeLk2Header({ kind: 10n, viewport: VIEWPORT, treeKey: 't' }), 'INVALID_KIND');
});

test('invalid inline kind with hostile rawKind fails as Lk2EncodeError', () => {
  const evil = { kind: { toJSON() { throw new Error('kind toJSON exploded'); } }, width: 1 };
  assertLk2Error(() => normalizeTextBundle({ inline: [evil] }), 'INVALID_ENUM');
  const circularKind = {};
  circularKind.self = circularKind;
  assertLk2Error(() => normalizeTextBundle({ inline: [{ kind: circularKind }] }), 'INVALID_ENUM');
});

test('encodeStyleRecord tolerates non-object options but rejects hostile getters as Lk2EncodeError', () => {
  const plain = Array.from(encodeStyleRecord({ a: 1 }));
  assert.deepEqual(Array.from(encodeStyleRecord({ a: 1 }, null)), plain);
  assert.deepEqual(Array.from(encodeStyleRecord({ a: 1 }, undefined)), plain);
  assert.deepEqual(Array.from(encodeStyleRecord({ a: 1 }, 5)), plain);
  assert.deepEqual(Array.from(encodeStyleRecord({ a: 1 }, 'opts')), plain);
  const hostile = new Proxy({}, {
    get() { throw new Error('options getter exploded'); },
  });
  assert.throws(() => encodeStyleRecord({ a: 1 }, hostile), (error) => {
    assert.ok(error instanceof Lk2EncodeError, `expected Lk2EncodeError, got ${error}`);
    return true;
  });
});

test('encodeFullFrameFromState rejects null/garbage header as Lk2EncodeError', () => {
  const state = { roots: [], styles: new Map(), texts: new Map(), nodes: new Map() };
  assertLk2Error(() => encodeFullFrameFromState(state, null), 'INVALID_TYPE');
  assertLk2Error(() => encodeFullFrameFromState(null, { viewport: VIEWPORT, treeKey: 't' }), 'INVALID_STATE');
  assertLk2Error(() => encodeFullFrameFromState(state, 5), 'INVALID_TYPE');
});

test('styleFontMetricsCacheKey never throws on hostile inputs and stays sound', () => {
  const withThrowingFont = {};
  Object.defineProperty(withThrowingFont, 'fontSize', {
    enumerable: true,
    get() { throw new Error('fontSize getter exploded'); },
  });
  defineOwn(withThrowingFont, 'fontFamily', 'Arial');
  let key;
  assert.doesNotThrow(() => { key = styleFontMetricsCacheKey(withThrowingFont); });
  assert.equal(typeof key, 'string');
  // Soundness: the throwing key is well-formed JSON of present pairs and
  // contains the readable fontFamily entry.
  assert.deepEqual(JSON.parse(key), ['fontFamily', 'Arial']);

  const revoked = (() => {
    const { proxy, revoke } = Proxy.revocable({ fontSize: '1px' }, {});
    revoke();
    return proxy;
  })();
  assert.doesNotThrow(() => styleFontMetricsCacheKey(revoked));
  assert.equal(styleFontMetricsCacheKey(revoked), '[]');

  const throwingTrap = new Proxy({ fontSize: '1px' }, {
    getOwnPropertyDescriptor() { throw new Error('trap exploded'); },
  });
  assert.doesNotThrow(() => styleFontMetricsCacheKey(throwingTrap));

  // Normal semantics unchanged.
  assert.equal(styleFontMetricsCacheKey({ fontSize: '1px' }), JSON.stringify(['fontSize', '1px']));
  assert.equal(styleFontMetricsCacheKey(null), '[]');
  assert.equal(styleFontMetricsCacheKey(5), '[]');
});

test('Lk2EncodeError sanitizes hostile message/code/path into plain strings', () => {
  const throwingToString = { toString() { throw new Error('toString exploded'); } };
  const e1 = new Lk2EncodeError(throwingToString);
  assert.equal(typeof e1.message, 'string');
  const e2 = new Lk2EncodeError('m', throwingToString, throwingToString);
  assert.equal(typeof e2.code, 'string');
  assert.equal(typeof e2.path, 'string');
  const e3 = new Lk2EncodeError('m', Symbol('c'), Symbol('p'));
  assert.equal(typeof e3.code, 'string');
  assert.equal(typeof e3.path, 'string');
  // Ordinary construction unchanged.
  const e4 = new Lk2EncodeError('boom', 'MY_CODE', 'some.path');
  assert.equal(e4.code, 'MY_CODE');
  assert.equal(e4.path, 'some.path');
  assert.equal(e4.name, 'Lk2EncodeError');
});

test('numeric coercion never happens for boxed/BigInt/Symbol/valueOf inputs (error-type consistency)', () => {
  assertLk2Error(() => normalizeViewport({ width: { valueOf() { return 5; } }, height: 1, dpr: 1 }), 'INVALID_NUMBER');
  assertLk2Error(() => normalizeViewport({ width: new String('5'), height: 1, dpr: 1 }), 'INVALID_NUMBER');
  assertLk2Error(() => normalizeViewport({ width: 5n, height: 1, dpr: 1 }), 'INVALID_NUMBER');
  assertLk2Error(() => normalizeViewport({ width: Symbol('x'), height: 1, dpr: 1 }), 'INVALID_NUMBER');
  assertLk2Error(() => normalizeFrameFlags({ valueOf() { return 4; } }), 'OUT_OF_RANGE');
  assertLk2Error(() => normalizeFrameFlags(Symbol('f')), 'OUT_OF_RANGE');
  assertLk2Error(() => normalizeNodeRecord({ id: 1n, styleId: 1, textRef: 1, tag: 'div' }), 'OUT_OF_RANGE');
  assertLk2Error(() => normalizeDeltaOp({ op: 5n, nodeId: 1, styleId: 1 }, 0), 'INVALID_OP');
  assertLk2Error(() => normalizeDeltaOp({ op: Symbol('x') }, 0), 'INVALID_OP');
  // -0 normalizes to +0 everywhere (Object.is distinguishes them).
  assert.equal(Object.is(normalizeViewport({ width: -0, height: 1, dpr: 1 }).width, -0), false);
  assert.equal(Object.is(normalizeNodeRecord({ id: 1, styleId: 1, textRef: 1, tag: 'div', order: -0 }).order, -0), false);
});

test('inputs are never mutated and normalized outputs are fresh objects', () => {
  const frozen = Object.freeze({ b: 1, a: 2 });
  assert.deepEqual(normalizeStyle(frozen), { a: 2, b: 1 });
  assert.deepEqual({ ...frozen }, { b: 1, a: 2 });

  const adv = [1, 2];
  const bundleOut = normalizeTextBundle({ inline: [{ kind: 'text', advances: adv }] });
  assert.notEqual(bundleOut.inline[0].advances, adv);
  bundleOut.inline[0].advances.push(99);
  assert.deepEqual(adv, [1, 2]);

  const callerNode = { id: 1, parentId: null, order: 5, styleId: 1, textRef: 1, tag: 'div' };
  const compiled = compileFullFrame({
    viewport: VIEWPORT, treeKey: 't', roots: [1],
    styles: [{ id: 1, style: { display: 'block' } }],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: [callerNode],
  });
  assert.equal(callerNode.order, 5, 'caller node order must not be rewritten');
  assert.equal(compiled.state.nodes.get(1).order, 0, 'state order follows roots position');
});

test('valid documented behavior is preserved (smoke of happy paths)', () => {
  assert.deepEqual(normalizeViewport({ w: 800, h: 600, dpr: 1 }), { width: 800, height: 600, dpr: 1 });
  assert.equal(normalizeFrameFlags(undefined), 4);
  assert.deepEqual(normalizeStyle({ '': undefined }), {});
  assertLk2Error(() => normalizeStyle({ '': 5 }), 'INVALID_STYLE_KEY');
  const bytes = buildFullFrame({
    viewport: VIEWPORT, treeKey: 't', roots: [1],
    styles: [{ id: 1, style: { display: 'block' } }],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: [{ id: 1, parentId: null, styleId: 1, textRef: 1, tag: 'div' }],
  });
  assert.ok(bytes instanceof Uint8Array);
});

test('throwing value getters fail closed as Lk2EncodeError on every normalize entry point (M1156 round-1 P2)', () => {
  const throwing = (obj, key, msg) => {
    Object.defineProperty(obj, key, {
      enumerable: true,
      configurable: true,
      get() { throw new Error(msg); },
    });
    return obj;
  };
  const base = { id: 1, styleId: 1, textRef: 1, tag: 'div' };
  const cases = [
    ['normalizeViewport.width', () => normalizeViewport(throwing({ height: 1, dpr: 1 }, 'width', 'vp width exploded'))],
    ['normalizeViewport.proxy-gopd', () => normalizeViewport(new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('vp gopd exploded'); } }))],
    ['normalizeStyle.filter-read', () => normalizeStyle(throwing({ b: 2 }, 'a', 'style filter exploded'))],
    ['normalizeStyle.__proto__', () => {
      const o = throwing({}, '__proto__', 'style proto exploded');
      defineOwn(o, 'b', 2);
      return normalizeStyle(o);
    }],
    ['styleContentKey.filter-read', () => styleContentKey(throwing({}, 'a', 'sck exploded'))],
    ['styleContentKeyNormalized.fast-read', () => styleContentKeyNormalized(throwing({}, 'a', 'sckn exploded'))],
    ['styleContentKey.proxy-ownKeys', () => styleContentKey(new Proxy({ a: 1 }, { ownKeys() { throw new Error('sck ownKeys exploded'); } }))],
    ['styleContentKeyNormalized.proxy-ownKeys', () => styleContentKeyNormalized(new Proxy({ a: 1 }, { ownKeys() { throw new Error('sckn ownKeys exploded'); } }))],
    ['normalizeNodeRecord.id', () => normalizeNodeRecord(throwing({ styleId: 1, textRef: 1, tag: 'div' }, 'id', 'id exploded'))],
    ['normalizeNodeRecord.order', () => normalizeNodeRecord(throwing({ ...base }, 'order', 'order exploded'))],
    ['normalizeNodeRecord.tag', () => normalizeNodeRecord(throwing({ id: 1, styleId: 1, textRef: 1 }, 'tag', 'tag exploded'))],
    ['encodeLk2Header.kind', () => encodeLk2Header(throwing({ viewport: VIEWPORT, treeKey: 't' }, 'kind', 'kind exploded'))],
    ['encodeLk2Header.flags', () => encodeLk2Header(throwing({ viewport: VIEWPORT, treeKey: 't' }, 'flags', 'flags exploded'))],
    ['encodeLk2Header.treeKey', () => encodeLk2Header(throwing({ viewport: VIEWPORT }, 'treeKey', 'treeKey exploded'))],
    ['normalizeFontMetrics.ascent', () => normalizeFontMetrics(throwing({}, 'ascent', 'fm ascent exploded'))],
    ['normalizeTextMetrics.width', () => normalizeTextMetrics(throwing({}, 'width', 'tm width exploded'))],
    ['normalizeFirstLineText.width', () => normalizeFirstLineText(throwing({}, 'width', 'fl width exploded'))],
    ['normalizeTextBundle.text', () => normalizeTextBundle(throwing({}, 'text', 'tb text exploded'))],
    ['normalizeTextBundle.inline-width', () => normalizeTextBundle({ inline: [throwing({ kind: 'text' }, 'width', 'inline width exploded')] })],
    ['normalizeTextBundle.advances-el', () => {
      const adv = [1];
      Object.defineProperty(adv, '0', { enumerable: true, configurable: true, get() { throw new Error('advances el exploded'); } });
      return normalizeTextBundle({ inline: [{ kind: 'text', advances: adv }] });
    }],
    ['normalizeDeltaOp.op', () => normalizeDeltaOp(throwing({}, 'op', 'op exploded'))],
    ['normalizeDeltaOps.element', () => normalizeDeltaOps([throwing({}, 'op', 'ops el exploded')])],
    ['textBundleContentKey.text', () => textBundleContentKey(throwing({}, 'text', 'tbck text exploded'))],
    ['textBundleContentKey.inline-width', () => textBundleContentKey({ inline: [throwing({ kind: 'text' }, 'width', 'tbck width exploded')] })],
    ['normalizeFullPayload.flags', () => normalizeFullPayload(throwing({ roots: [], styles: [], texts: [], nodes: [], treeKey: 't', w: 1, h: 1, dpr: 1 }, 'flags', 'full flags exploded'))],
    ['compileFullFrame.nodes-el', () => compileFullFrame({ viewport: VIEWPORT, treeKey: 't', roots: [], styles: [], texts: [], nodes: [throwing({}, 'id', 'node id exploded')] })],
    ['compileDeltaFrame.ops-el', () => compileDeltaFrame({ viewport: VIEWPORT, treeKey: 't', ops: [throwing({}, 'op', 'delta op exploded')] })],
    ['encodeFullFrameFromState.header.flags', () => encodeFullFrameFromState(
      { roots: [], styles: new Map(), texts: new Map(), nodes: new Map() },
      throwing({ viewport: VIEWPORT, treeKey: 't' }, 'flags', 'header flags exploded'),
    )],
    ['encodeStyleRecord.options.fontMetricsId', () => encodeStyleRecord({ a: 1 }, throwing({}, 'fontMetricsId', 'opts fmid exploded'))],
    ['encodeNormalizedStyleRecord.style', () => encodeNormalizedStyleRecord(throwing({}, 'a', 'ensr exploded'))],
    ['buildDeltaInsertTemplate.parentLocalIndex', () => buildDeltaInsertTemplate({ viewport: VIEWPORT, treeKey: 't', nodes: [throwing({ id: 9, styleId: 1, textRef: 1, tag: 'div' }, 'parentLocalIndex', 'pli exploded')] })],
    ['encodeTextBundle.text', () => encodeTextBundle(throwing({}, 'text', 'etb text exploded'))],
    ['encodeNodeRecord.id', () => encodeNodeRecord(throwing({ styleId: 1, textRef: 1, tag: 'div' }, 'id', 'enc id exploded'))],
    ['buildFullFrame.nodes-el', () => buildFullFrame({ viewport: VIEWPORT, treeKey: 't', roots: [], styles: [], texts: [], nodes: [throwing({}, 'id', 'bf node exploded')] })],
    ['buildDeltaFrame.ops-el', () => buildDeltaFrame({ viewport: VIEWPORT, treeKey: 't', ops: [throwing({}, 'op', 'bdf op exploded')] })],
  ];
  for (const [name, fn] of cases) {
    assert.throws(fn, (error) => {
      assert.ok(
        error instanceof Lk2EncodeError,
        `${name}: expected Lk2EncodeError, got ${error?.constructor?.name}: ${error?.message}`,
      );
      assert.equal(typeof error.code, 'string', `${name}: code must be a string`);
      assert.notEqual(error.code.length, 0, `${name}: code must be non-empty`);
      return true;
    }, `${name} must throw Lk2EncodeError`);
  }
});

test('throwing value getters preserve documented read counts and fail closed (non-throwing reads unchanged)', () => {
  // normalizeStyle 2-read accessor semantics: first read returns, second throws.
  let reads = 0;
  const secondThrows = {};
  Object.defineProperty(secondThrows, 'a', {
    enumerable: true,
    configurable: true,
    get() {
      reads += 1;
      if (reads === 1) return 1;
      throw new Error('second read exploded');
    },
  });
  assertLk2Error(() => normalizeStyle(secondThrows), 'INVALID_TYPE');
  assert.equal(reads, 2, 'normalizeStyle must perform exactly the documented 2 reads');

  // Non-throwing accessor behavior is unchanged.
  let okReads = 0;
  const okStyle = {};
  Object.defineProperty(okStyle, 'a', {
    enumerable: true,
    configurable: true,
    get() { okReads += 1; return okReads === 1 ? 1 : 2; },
  });
  assert.deepEqual(normalizeStyle(okStyle), { a: 2 });
  assert.equal(okReads, 2);

  // normalizeViewport: a defined first alias wins; the later alias is never read.
  const vp = { width: 800, height: 600, dpr: 1 };
  Object.defineProperty(vp, 'w', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('w must never be read when width is defined'); },
  });
  assert.deepEqual(normalizeViewport(vp), { width: 800, height: 600, dpr: 1 });

  // isAlreadyNormalizedBundleForMount stays a pure predicate: hostile inputs return false.
  const hostile = {};
  Object.defineProperty(hostile, 'text', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('sniff text exploded'); },
  });
  assert.equal(isAlreadyNormalizedBundleForMount(hostile), false);

  // encodeNormalized* fast paths reject garbage with Lk2EncodeError, never raw TypeError.
  assertLk2Error(
    () => encodeNormalizedTextBundle({ text: 5, inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 }),
    'INVALID_TYPE',
  );
});
