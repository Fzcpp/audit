import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ClipSetInterner,
  batchKeyEquals,
  canonicalizeClipChain,
  canonicalizeClipEntry,
  canonicalizeStyleState,
  createClipSetInterner,
  fnv1a32,
  normalizeBatchKey,
  normalizeBlendState,
  normalizePassIsland,
  normalizeProgramKind,
  normalizeSamplerMode,
  normalizeTextureSet,
  packBatchKey,
  packBatchKeyWords,
  unpackBatchKey,
} from '../../src/render-plan/batch-key.mjs';

test('invariant: word-triple arrays route through the packed path instead of zeroing descriptive fields', () => {
  const words = [0x2 | (2 << 3) | (37 << 6) | (1 << 12), 0xdeadbeef, 0x1234 | (0x56 << 16)];
  const packed = { word0: words[0], word1: words[1], word2: words[2] };
  assert.deepEqual(packBatchKey(words), packed);
  assert.deepEqual(packBatchKeyWords(words), words);
  assert.deepEqual(packBatchKey(new Uint32Array(words)), packed);
  assert.equal(normalizeBatchKey(words).programKind, 2);
  assert.equal(normalizeBatchKey(words).targetId, 37);
  assert.equal(normalizeBatchKey(new Uint32Array(words)).clipSetId, 0xdeadbeef);
  assert.deepEqual(packBatchKey(unpackBatchKey([1, 2, 3])), { word0: 1, word1: 2, word2: 3 });
  assert.ok(batchKeyEquals(words, packed));
  // Reserved bits in either array slot must still be rejected.
  assert.throws(() => packBatchKey([1 << 26, 0, 0]), RangeError);
  assert.throws(() => normalizeBatchKey([0, 0, 1 << 24]), RangeError);
  assert.throws(() => packBatchKey([1, 2]), RangeError);
});

test('invariant: reserved markers accept only numeric zero (false/""/String object rejected)', () => {
  assert.deepEqual(normalizeBatchKey({ reserved: 0 }), normalizeBatchKey({}));
  assert.deepEqual(normalizeBatchKey({ reserved0: -0 }), normalizeBatchKey({}));
  for (const bad of [false, '', '0', new String('0'), 0n, true, [], {}]) {
    assert.throws(() => normalizeBatchKey({ reserved: bad }), RangeError, `reserved=${String(bad)}`);
  }
});

test('invariant: -0 normalizes to +0 in every batch-key field', () => {
  const k = normalizeBatchKey({ programKind: -0, scissorId: -0, clipSetId: -0, texBinding: -0, fragVariant: -0 });
  for (const field of ['programKind', 'scissorId', 'clipSetId', 'texBinding', 'fragVariant']) {
    assert.ok(Object.is(k[field], 0) && !Object.is(k[field], -0), field);
  }
  assert.equal(Object.is(normalizeProgramKind(-0), -0), false);
  assert.equal(Object.is(normalizeSamplerMode(-0), -0), false);
  const t = normalizeTextureSet({ texBinding: -0, auxTexId: -0 });
  assert.ok(Object.is(t.texBinding, 0) && !Object.is(t.texBinding, -0));
  assert.ok(Object.is(t.auxTexId, 0) && !Object.is(t.auxTexId, -0));
});

test('invariant: error messages never invoke hostile coercion (throwing toString/valueOf)', () => {
  const hostile = {
    toString() { throw new Error('bang-string'); },
    valueOf() { throw new Error('bang-value'); },
    [Symbol.toPrimitive]() { throw new Error('bang-prim'); },
  };
  assert.throws(() => normalizeBatchKey({ scissorId: hostile }), RangeError);
  assert.throws(() => unpackBatchKey({ word0: hostile, word1: 0, word2: 0 }), RangeError);
  assert.throws(() => normalizeProgramKind(hostile), RangeError);
  assert.throws(() => normalizeSamplerMode(hostile), RangeError);
  assert.throws(() => normalizeBlendState({ srcRGB: hostile, dstRGB: 0 }), RangeError);
  assert.throws(() => normalizeTextureSet(true), TypeError);
  assert.throws(() => normalizePassIsland(hostile), TypeError);
});

test('invariant: fnv1a32 rejects non-integer / BigInt / object words instead of coercing them', () => {
  assert.throws(() => fnv1a32([1n]), TypeError);
  assert.throws(() => fnv1a32([NaN]), TypeError);
  assert.throws(() => fnv1a32([Infinity]), TypeError);
  assert.throws(() => fnv1a32([1.5]), TypeError);
  assert.throws(() => fnv1a32(['1']), TypeError);
  assert.throws(() => fnv1a32([null]), TypeError);
  assert.throws(() => fnv1a32([undefined]), TypeError);
  assert.throws(() => fnv1a32([{}]), TypeError);
  assert.throws(() => fnv1a32([{ valueOf() { return 1; } }]), TypeError);
  assert.throws(() => fnv1a32({}), TypeError);
  assert.throws(() => fnv1a32({ [Symbol.iterator]: undefined }), TypeError);
  // Valid integer words keep the documented u32 coercion (mod 2^32).
  assert.equal(fnv1a32([-1]), fnv1a32([0xffffffff]));
  assert.equal(fnv1a32([0x100000001]), fnv1a32([1]));
  assert.equal(fnv1a32('abc'), fnv1a32('abc'));
  assert.equal(fnv1a32(new Uint32Array([1, 2])), fnv1a32([1, 2]));
});

test('invariant: fnv1a32 hostile length / iterator / element access fails closed as TypeError', () => {
  const getLen = {};
  Object.defineProperty(getLen, 'length', { get() { throw new Error('nope'); } });
  assert.throws(() => fnv1a32(getLen), TypeError);

  const iterBang = { [Symbol.iterator]() { throw new Error('bang'); } };
  assert.throws(() => fnv1a32(iterBang), TypeError);

  const elemBang = [1, 2];
  Object.defineProperty(elemBang, '0', { get() { throw new Error('bang'); } });
  assert.throws(() => fnv1a32(elemBang), TypeError);

  const revoked = Proxy.revocable([1, 2], {});
  const proxy = revoked.proxy;
  revoked.revoke();
  assert.throws(() => fnv1a32(proxy), TypeError);
});

test('invariant: blend factors accept only string names and numeric codes (no object coercion)', () => {
  assert.throws(() => normalizeBlendState({ srcRGB: { valueOf() { return 1; } }, dstRGB: 0 }), RangeError);
  assert.throws(() => normalizeBlendState([new Number(1), 0]), RangeError);
  assert.throws(() => normalizeBlendState([true, 0]), RangeError);
  assert.throws(() => normalizeBlendState([1n, 0n]), RangeError);
  assert.throws(() => normalizeBlendState(['1', '3']), RangeError);
  // String factor names with the documented spellings still work.
  assert.equal(normalizeBlendState({ srcRGB: 'ONE', dstRGB: 'ZERO' }), 3);
  assert.equal(normalizeBlendState([0x0302, 0x0303]), 0);
});

test('invariant: radii are clamped to >= 0 in every entry form (negative never interned)', () => {
  const neg = canonicalizeClipEntry({ rect: [0, 0, 10, 10], radii: [-1, -2, 0, 0, 0, 0, 0, 0] });
  assert.deepEqual([...neg.radii], [0, 0, 0, 0, 0, 0, 0, 0]);
  const negPair = canonicalizeClipEntry({ rect: [0, 0, 10, 10], radius: -5 });
  assert.deepEqual([...negPair.radii], [0, 0, 0, 0, 0, 0, 0, 0]);
  const negArr = canonicalizeClipEntry({ rect: [0, 0, 10, 10], radius: [-3, 4] });
  assert.equal(negArr.radii[0], 0);
  assert.equal(negArr.radii[1], 4);
  const negNested = canonicalizeClipEntry({ rect: [0, 0, 10, 10], radii: [[-1, 2], [3, -4], [0, 0], [5, 6]] });
  assert.equal(negNested.radii[0], 0);
  assert.equal(negNested.radii[1], 2);
  assert.equal(negNested.radii[3], 0);
  const negStyle = canonicalizeClipEntry({ rect: [0, 0, 10, 10], style: { borderRadius: '-5px' } });
  assert.deepEqual([...negStyle.radii], [0, 0, 0, 0, 0, 0, 0, 0]);
  const negPct = canonicalizeClipEntry({ rect: [0, 0, 10, 10], style: { borderRadius: '-50%' } });
  assert.deepEqual([...negPct.radii], [0, 0, 0, 0, 0, 0, 0, 0]);
  // Positive radii untouched.
  const pos = canonicalizeClipEntry({ rect: [0, 0, 10, 10], radii: [1, 2, 3, 4, 5, 6, 7, 8] });
  assert.deepEqual([...pos.radii], [1, 2, 3, 4, 5, 6, 7, 8]);
  // Interning: negative and zero radii canonicalize identically.
  const interner = createClipSetInterner();
  assert.equal(
    interner.internClipSet([{ rect: [0, 0, 10, 10], radii: [-1, 0, 0, 0, 0, 0, 0, 0] }]),
    interner.internClipSet([{ rect: [0, 0, 10, 10], radii: [0, 0, 0, 0, 0, 0, 0, 0] }]),
  );
});

test('invariant: non-finite CSS radius tokens throw instead of slipping into the canonical key', () => {
  assert.throws(() => canonicalizeClipEntry({ rect: [0, 0, 10, 10], style: { borderRadius: 'Infinitypx' } }), RangeError);
  assert.throws(() => canonicalizeClipEntry({ rect: [0, 0, 10, 10], style: { borderRadius: Infinity } }), RangeError);
  assert.throws(() => canonicalizeClipEntry({ rect: [0, 0, 10, 10], style: { borderRadius: NaN } }), RangeError);
  assert.throws(() => canonicalizeClipEntry({ rect: [0, 0, 10, 10], radius: 'Infinitypx' }), RangeError);
  assert.equal(canonicalizeClipEntry({ rect: [0, 0, 10, 10], style: { borderRadius: 'abc' } }).radii[0], 0);
  // Overflow from percent scaling must fail closed: distinct oversized radii
  // must never collapse onto the zero-radius canonical key.
  assert.throws(
    () => canonicalizeClipEntry({ rect: [0, 0, 1e38, 1e38], style: { borderRadius: '1e308%' } }),
    RangeError,
  );
});

test('invariant: clipPath objects with throwing getters fail closed as TypeError', () => {
  const hostile = {};
  Object.defineProperty(hostile, 'radius', { enumerable: true, get() { throw new Error('bang'); } });
  assert.throws(
    () => canonicalizeClipEntry({ rect: [0, 0, 10, 10], clipPath: hostile }),
    TypeError,
  );
  const nested = { inner: hostile };
  assert.throws(
    () => canonicalizeClipEntry({ rect: [0, 0, 10, 10], clipPath: nested }),
    TypeError,
  );
});

test('invariant: ClipSetInterner constructor tolerates null/undefined options and rejects hostile getters', () => {
  assert.ok(createClipSetInterner(null) instanceof ClipSetInterner);
  assert.ok(new ClipSetInterner(null) instanceof ClipSetInterner);
  assert.ok(createClipSetInterner() instanceof ClipSetInterner);
  const hostileOpts = new Proxy({}, { get() { throw new Error('bang'); } });
  assert.throws(() => new ClipSetInterner(hostileOpts), TypeError);
  // Interning works after null-options construction.
  const i = createClipSetInterner(null);
  assert.ok(i.internClipSet([{ rect: [0, 0, 1, 1] }]) > 0);
});

test('invariant: custom hash failures surface as fail-closed errors and never allocate an id', () => {
  const i1 = createClipSetInterner({ hash() { throw new Error('hashbang'); } });
  assert.throws(() => i1.internClipSet([{ rect: [0, 0, 1, 1] }]), TypeError);
  assert.equal(i1.size, 0);
  const i2 = createClipSetInterner({ secondaryHash() { throw new Error('secbang'); } });
  assert.throws(() => i2.internClipSet([{ rect: [0, 0, 1, 1] }]), TypeError);
  assert.equal(i2.size, 0);
  // RangeError/TypeError from the hash itself pass through unchanged.
  const i3 = createClipSetInterner({ hash() { throw new RangeError('inner'); } });
  assert.throws(() => i3.internClipSet([{ rect: [0, 0, 1, 1] }]), RangeError);
  assert.equal(i3.size, 0);
});

test('invariant: canonicalizeStyleState wraps hostile interner/opts/input access as TypeError', () => {
  const chain = [{ rect: [0, 0, 1, 1] }];
  assert.throws(
    () => canonicalizeStyleState({ clipChain: chain }, { clipInterner: { internClipSet() { throw new Error('custom'); } } }),
    TypeError,
  );
  const hostileOpts = new Proxy({}, { get() { throw new Error('bang'); } });
  // opts getter failure is swallowed to "no interner" only when no chain is present.
  assert.equal(canonicalizeStyleState({ clipSetId: 7 }, hostileOpts).clipSetId, 7);
  const hostileInput = {};
  Object.defineProperty(hostileInput, 'clipChain', { get() { throw new Error('bang'); } });
  assert.throws(
    () => canonicalizeStyleState(hostileInput, { clipInterner: createClipSetInterner() }),
    TypeError,
  );
});

test('invariant: prototype pollution keys in inputs never pollute Object.prototype', () => {
  const polluted = JSON.parse('{"word0":0,"word1":0,"word2":0,"__proto__":{"polluted":1}}');
  assert.deepEqual(packBatchKey(polluted), { word0: 0, word1: 0, word2: 0 });
  assert.equal({}.polluted, undefined);
  const cp = canonicalizeClipEntry({ rect: [0, 0, 10, 10], clipPath: JSON.parse('{"__proto__":1,"type":"x"}') });
  assert.equal(cp.clipPath, '{"__proto__":1,"type":"x"}');
  assert.equal({}.polluted, undefined);
  const styled = canonicalizeStyleState(JSON.parse('{"__proto__":{"polluted":1},"clipSetId":3}'));
  assert.equal(styled.clipSetId, 3);
  assert.equal({}.polluted, undefined);
});

test('invariant: documented valid aliases and sampler inference are unchanged', () => {
  assert.equal(normalizeProgramKind(' 7 '), 7);
  assert.equal(normalizeProgramKind('kind-7'), 7);
  assert.equal(normalizeSamplerMode('ARRAY'), 1);
  assert.equal(normalizeSamplerMode(null), undefined);
  assert.equal(normalizeBatchKey({ samplerMode: null }).samplerMode, 0);
  assert.equal(normalizeBatchKey({ textureSet: null }).samplerMode, 0);
  assert.equal(normalizeBatchKey({}).samplerMode, 0);
  assert.equal(unpackBatchKey([7, 8, 9]).programKind, 7);
  assert.equal(canonicalizeClipChain(null).key, '');
  assert.deepEqual(canonicalizeClipChain(undefined).entries, []);
});
