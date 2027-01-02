import test from 'node:test';
import assert from 'node:assert/strict';
import {
  inputTypeOf,
  readAttr,
  computeQueryFlagsA,
  VQ1_PSEUDO_BITS,
} from '../../src/air-vnode/query-state.mjs';

const KEYWORDS = [
  'hidden', 'text', 'search', 'tel', 'url', 'email', 'password', 'date', 'month',
  'week', 'time', 'datetime-local', 'number', 'range', 'color', 'checkbox',
  'radio', 'file', 'submit', 'image', 'reset', 'button',
];

function elWithType(type) {
  const attrs = new Map();
  if (type !== undefined) attrs.set('type', type);
  return { nodeType: 1, _attrs: attrs, _pseudo: new Set() };
}

function oracleFlagsA(el) {
  let flags = 0;
  for (const [name, bit] of Object.entries(VQ1_PSEUDO_BITS)) {
    if (el && el._pseudo && typeof el._pseudo.has === 'function' && el._pseudo.has(name)) flags |= bit;
  }
  return flags >>> 0;
}

test('inputTypeOf keeps keyword table, case-folding and fallback semantics', () => {
  for (const kw of KEYWORDS) {
    assert.equal(inputTypeOf(elWithType(kw)), kw);
    assert.equal(inputTypeOf(elWithType(kw.toUpperCase())), kw);
    assert.equal(inputTypeOf(elWithType(` ${kw} `)), 'text');
  }
  assert.equal(inputTypeOf(elWithType('foo')), 'text');
  assert.equal(inputTypeOf(elWithType('')), 'text');
  assert.equal(inputTypeOf(elWithType(123)), 'text');
  assert.equal(inputTypeOf(elWithType()), 'text');
  assert.equal(inputTypeOf({ nodeType: 1 }), 'text');
  assert.equal(inputTypeOf(null), 'text');
  assert.equal(inputTypeOf(undefined), 'text');
  // non-string raw values go through String(raw).toLowerCase()
  assert.equal(inputTypeOf({ _attrs: { get: () => 'NUMBER' } }), 'number');
  assert.equal(inputTypeOf({ _attrs: { get: () => true } }), 'text');
});

test('inputTypeOf does not build or scan a per-call keyword array', () => {
  const originalIncludes = Array.prototype.includes;
  let keywordScanCalls = 0;
  Array.prototype.includes = function patchedIncludes(...args) {
    if (Array.isArray(this) && this.length === KEYWORDS.length && typeof args[0] === 'string') {
      keywordScanCalls++;
    }
    return originalIncludes.apply(this, args);
  };
  try {
    for (let i = 0; i < 64; i++) {
      assert.equal(inputTypeOf(elWithType(KEYWORDS[i % KEYWORDS.length])), KEYWORDS[i % KEYWORDS.length]);
      assert.equal(inputTypeOf(elWithType('bogus')), 'text');
    }
  } finally {
    Array.prototype.includes = originalIncludes;
  }
  assert.equal(keywordScanCalls, 0);
});

test('computeQueryFlagsA matches Object.entries oracle across pseudo subsets', () => {
  const names = Object.keys(VQ1_PSEUDO_BITS);
  const subsets = [
    [],
    ['hover'],
    ['hover', 'active', 'focus'],
    ['disabled', 'checked', 'required'],
    ['focus-visible', 'focus-within', 'visited', 'target'],
    ['read-only', 'read-write', 'placeholder-shown', 'autofill'],
    ['user-invalid', 'user-valid', 'valid', 'invalid'],
    ['in-range', 'out-of-range', 'link', 'any-link'],
    ['local-link', 'lang', 'dir'],
    names,
  ];
  for (const subset of subsets) {
    const el = { _pseudo: new Set(subset) };
    const got = computeQueryFlagsA(el);
    assert.equal(got, oracleFlagsA(el), `subset=${subset.join(',')}`);
    assert.ok(Number.isInteger(got) && got >= 0, 'flags stay unsigned 32-bit');
  }
  assert.equal(computeQueryFlagsA({ _pseudo: new Set(names) }), 0x0fffffff);
  for (const name of names) {
    assert.equal(computeQueryFlagsA({ _pseudo: new Set([name]) }), VQ1_PSEUDO_BITS[name]);
  }
});

test('computeQueryFlagsA ignores unknown pseudo names and tolerates missing maps', () => {
  assert.equal(computeQueryFlagsA({ _pseudo: new Set(['nope', 'hover', 'weird']) }), VQ1_PSEUDO_BITS.hover);
  assert.equal(computeQueryFlagsA({ _pseudo: new Set() }), 0);
  assert.equal(computeQueryFlagsA({}), 0);
  assert.equal(computeQueryFlagsA(null), 0);
  assert.equal(computeQueryFlagsA(undefined), 0);
  // duck-typed predicate map (hasPseudo requires a function `has`)
  assert.equal(computeQueryFlagsA({ _pseudo: { has: (n) => n === 'active' } }), VQ1_PSEUDO_BITS.active);
});

test('computeQueryFlagsA does not rebuild Object.entries(VQ1_PSEUDO_BITS) per call', () => {
  const originalEntries = Object.entries;
  let entriesOfPseudoBits = 0;
  Object.entries = function patchedEntries(obj) {
    if (obj === VQ1_PSEUDO_BITS) entriesOfPseudoBits++;
    return originalEntries.call(Object, obj);
  };
  try {
    for (let i = 0; i < 100; i++) {
      const el = { _pseudo: new Set(i % 2 === 0 ? ['hover', 'checked'] : ['disabled']) };
      const expected = (i % 2 === 0 ? ['hover', 'checked'] : ['disabled'])
        .reduce((acc, n) => acc | VQ1_PSEUDO_BITS[n], 0) >>> 0;
      assert.equal(computeQueryFlagsA(el), expected);
    }
  } finally {
    Object.entries = originalEntries;
  }
  assert.equal(entriesOfPseudoBits, 0);
});

test('VQ1_PSEUDO_BITS stays frozen and complete after repeated flag derivations', () => {
  assert.ok(Object.isFrozen(VQ1_PSEUDO_BITS));
  const expectedKeys = [
    'hover', 'active', 'focus', 'focus-visible', 'focus-within', 'visited', 'target',
    'checked', 'disabled', 'required', 'optional', 'indeterminate', 'default',
    'read-only', 'read-write', 'placeholder-shown', 'autofill', 'user-invalid',
    'user-valid', 'valid', 'invalid', 'in-range', 'out-of-range', 'link',
    'any-link', 'local-link', 'lang', 'dir',
  ];
  assert.deepEqual(Object.keys(VQ1_PSEUDO_BITS), expectedKeys);
  for (let i = 0; i < 8; i++) computeQueryFlagsA({ _pseudo: new Set(expectedKeys) });
  assert.equal(VQ1_PSEUDO_BITS.hover, 1);
  assert.equal(VQ1_PSEUDO_BITS.dir, 1 << 27);
  assert.deepEqual(Object.keys(VQ1_PSEUDO_BITS), expectedKeys);
});

test('readAttr propagates prototype getter faults fail-closed instead of swallowing into fallback', () => {
  const protoBoom = new Error('proto getAttribute boom');
  const exoticProto = Object.create(null);
  Object.defineProperty(exoticProto, 'getAttribute', {
    get() { throw protoBoom; },
  });
  const el = Object.create(exoticProto);
  el._attrs = new Map();
  assert.throws(() => readAttr(el, 'x'), (err) => err === protoBoom);
});
