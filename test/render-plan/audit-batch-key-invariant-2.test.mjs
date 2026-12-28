import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalizeClipChain,
  canonicalizeClipEntry,
  canonicalizeStyleState,
  createClipSetInterner,
  fnv1a32,
  normalizeBatchKey,
  packBatchKey,
  unpackBatchKey,
} from '../../src/render-plan/batch-key.mjs';

test('invariant: overflowing radii throw instead of collapsing onto the zero-radius key', () => {
  const zeroKey = canonicalizeClipEntry({ rect: [0, 0, 10, 10] }).key;
  // px overflow through the style path (pair sums become Infinity downstream).
  assert.throws(
    () => canonicalizeClipEntry({ rect: [0, 0, 10, 10], style: { borderRadius: '1e308px' } }),
    RangeError,
  );
  // Overflowed percent scaling must fail closed, never clamp to 0 / finite.
  assert.throws(
    () => canonicalizeClipEntry({ rect: [0, 0, 1e38, 1e38], style: { borderRadius: '1e308%' } }),
    RangeError,
  );
  // f64-finite but f32-overflowing radii throw in every input form.
  assert.throws(
    () => canonicalizeClipEntry({ rect: [0, 0, 10, 10], style: { borderRadius: '1e39px' } }),
    RangeError,
  );
  assert.throws(
    () => canonicalizeClipEntry({ rect: [0, 0, 10, 10], radius: '1e40%' }),
    RangeError,
  );
  assert.throws(
    () => canonicalizeClipEntry({ rect: [0, 0, 10, 10], radius: 1e39 }),
    RangeError,
  );
  assert.throws(
    () => canonicalizeClipEntry({ rect: [0, 0, 10, 10], radii: [1e39, 0, 0, 0, 0, 0, 0, 0] }),
    RangeError,
  );
  // Distinct large-but-f32-valid radii intern distinctly from zero and each
  // other (single-corner longhand on a huge box: no corner-sum saturation).
  const bigBox = [0, 0, 1e38, 1e38];
  const hugeA = canonicalizeClipEntry({ rect: bigBox, style: { borderTopLeftRadius: '5e37px' } });
  const hugeB = canonicalizeClipEntry({ rect: bigBox, style: { borderTopLeftRadius: '1e38px' } });
  const hugeZero = canonicalizeClipEntry({ rect: bigBox });
  assert.notEqual(hugeA.key, hugeZero.key);
  assert.notEqual(hugeB.key, hugeZero.key);
  assert.notEqual(hugeA.key, hugeB.key);
  assert.ok(hugeA.radii.every((v) => Number.isFinite(v)));
  assert.ok(hugeB.radii[0] > 0);
});

test('invariant: the same semantic radius canonicalizes identically in every input form', () => {
  const rect = [0, 0, 10, 10];
  const flat = canonicalizeClipEntry({ rect, radii: [5, 5, 5, 5, 5, 5, 5, 5] });
  const nested = canonicalizeClipEntry({ rect, radii: [[5, 5], [5, 5], [5, 5], [5, 5]] });
  const scalar = canonicalizeClipEntry({ rect, radius: 5 });
  const pair = canonicalizeClipEntry({ rect, radius: [5, 5] });
  const cssString = canonicalizeClipEntry({ rect, radius: '5px' });
  const styleString = canonicalizeClipEntry({ rect, style: { borderRadius: '5px' } });
  const styleNumber = canonicalizeClipEntry({ rect, style: { borderRadius: 5 } });
  const pct = canonicalizeClipEntry({ rect, radius: '50%' });
  for (const other of [nested, scalar, pair, cssString, styleString, styleNumber]) {
    assert.equal(other.key, flat.key);
  }
  assert.equal(pct.key, flat.key);
});

test('invariant: DataView is not a word/entry sequence anywhere (fail closed, never empty)', () => {
  const emptyView = new DataView(new ArrayBuffer(8));
  const nonEmptyView = new DataView(new ArrayBuffer(16));
  assert.throws(() => canonicalizeClipChain(emptyView), TypeError);
  assert.throws(() => canonicalizeClipChain(nonEmptyView), TypeError);
  assert.throws(() => fnv1a32(emptyView), TypeError);
  assert.throws(() => fnv1a32(nonEmptyView), TypeError);
  // A non-empty DataView carrying would-be clip data must never intern to id 0.
  const interner = createClipSetInterner();
  assert.throws(() => interner.internClipSet(nonEmptyView), TypeError);
  assert.equal(interner.size, 0);
  // Style-state path fails closed too: a chain input without an interner throws,
  // and a DataView chain never slips through as clipSetId 0.
  assert.throws(() => canonicalizeStyleState({ clipChain: emptyView }), TypeError);
  assert.throws(
    () => canonicalizeStyleState({ clipChain: emptyView }, { clipInterner: createClipSetInterner() }),
    TypeError,
  );
  // Genuine typed arrays keep working as word sequences.
  assert.equal(fnv1a32(new Uint32Array([1, 2])), fnv1a32([1, 2]));
  assert.deepEqual(unpackBatchKey(new Uint32Array([1, 2, 3])), unpackBatchKey([1, 2, 3]));
});

test('invariant: fnv1a32 empty-input contract is uniform (basis), invalid lengths fail closed', () => {
  const basis = 2166136261;
  assert.equal(fnv1a32(''), basis);
  assert.equal(fnv1a32([]), basis);
  assert.equal(fnv1a32(new Uint32Array(0)), basis);
  assert.equal(fnv1a32(new Set()), basis);
  assert.equal(fnv1a32({ length: 0 }), basis);
  function* emptyGen() {}
  assert.equal(fnv1a32(emptyGen()), basis);
  assert.throws(() => fnv1a32({ length: -1 }), TypeError);
  assert.throws(() => fnv1a32({ length: 1.5 }), TypeError);
  assert.throws(() => fnv1a32({ length: NaN }), TypeError);
  assert.throws(() => fnv1a32({ length: Infinity }), TypeError);
  // Valid array-like objects and iterables keep hashing their words.
  assert.equal(fnv1a32({ length: 2, 0: 1, 1: 2 }), fnv1a32([1, 2]));
  assert.equal(fnv1a32(new Set([1, 2])), fnv1a32([1, 2]));
});

test('invariant: samplerMode:null is consistently absent (packed, descriptive, textureSet)', () => {
  assert.deepEqual(
    normalizeBatchKey({ word0: 0, word1: 0, word2: 0, samplerMode: null }),
    normalizeBatchKey({ word0: 0, word1: 0, word2: 0 }),
  );
  assert.deepEqual(
    packBatchKey({ word0: 0, word1: 0, word2: 0, samplerMode: null }),
    { word0: 0, word1: 0, word2: 0 },
  );
  assert.equal(normalizeBatchKey({ word0: 0, word1: 0, word2: 0, samplerMode: null }).samplerMode, 0);
  // Disagreeing non-null samplerMode on the packed path still fails.
  assert.throws(
    () => normalizeBatchKey({ word0: 0, word1: 0, word2: 0, samplerMode: 1 }),
    RangeError,
  );
  // textureSet.samplerMode:null is absent too, on both paths.
  assert.equal(normalizeBatchKey({ word0: 0, word1: 0, word2: 0, textureSet: { samplerMode: null } }).samplerMode, 0);
  assert.equal(normalizeBatchKey({ textureSet: { texture0: 0, samplerMode: null } }).samplerMode, 0);
});

test('invariant: hostile getters on the direct paths fail closed as TypeError, never raw leaks', () => {
  const direct = {};
  Object.defineProperty(direct, 'scissorId', { get() { throw new Error('bang-get'); } });
  assert.throws(() => normalizeBatchKey(direct), TypeError);
  assert.throws(() => packBatchKey(direct), TypeError);

  const packedBang = {};
  Object.defineProperty(packedBang, 'word0', { get() { throw new Error('bang-get'); } });
  Object.defineProperty(packedBang, 'word1', { value: 0 });
  Object.defineProperty(packedBang, 'word2', { value: 0 });
  assert.throws(() => normalizeBatchKey(packedBang), TypeError);
  assert.throws(() => unpackBatchKey(packedBang), TypeError);
  assert.throws(() => packBatchKey(packedBang), TypeError);

  const word1Bang = { word0: 0, word2: 0 };
  Object.defineProperty(word1Bang, 'word1', { get() { throw new Error('bang-get'); } });
  assert.throws(() => unpackBatchKey(word1Bang), TypeError);

  // Valid packed/descriptive inputs are unaffected.
  assert.deepEqual(normalizeBatchKey({ word0: 1, word1: 2, word2: 3 }), normalizeBatchKey([1, 2, 3]));
  assert.equal(normalizeBatchKey({ scissorId: 7 }).scissorId, 7);
});
