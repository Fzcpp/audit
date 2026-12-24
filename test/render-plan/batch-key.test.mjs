import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BATCH_KEY_FIELDS,
  BATCH_KEY_WORD_COUNT,
  BLEND_FACTOR,
  BLEND_MODE,
  BLEND_STATE,
  BLEND_STATE_FACTORS,
  BLEND_STATE_NAMES,
  PASS_ISLAND_KIND,
  PROGRAM_FAMILY,
  PROGRAM_KIND,
  STYLE_STATE_KEY_MAP,
  ClipSetInterner,
  batchKeyEquals,
  canonicalizeClipChain,
  canonicalizeClipEntry,
  createClipSetInterner,
  decodePassIslandId,
  describeBatchKey,
  fnv1a32,
  normalizeBatchKey,
  normalizeBlendState,
  normalizePassIsland,
  normalizeProgramKind,
  normalizeSamplerMode,
  normalizeTextureSet,
  packBatchKey,
  packBatchKeyWords,
  packPassIslandId,
  passIslandKindName,
  programFamilyName,
  unpackBatchKey,
} from '../../src/render-plan/batch-key.mjs';

test('batchKey packs/unpacks the 3-u32 layout defined by docs/03 §2.3', () => {
  const input = {
    programFamily: 'clip-text-b',
    samplerMode: 'dual',
    passIsland: { kind: 'group', id: 37 },
    blendMode: { srcRGB: 'SRC_ALPHA', dstRGB: 'ONE_MINUS_SRC_ALPHA', srcAlpha: 'ONE', dstAlpha: 'ONE_MINUS_SRC_ALPHA' },
    scissorId: 0xa5,
    flags: 0x9,
    clipSetId: 0xdeadbeef,
    textureSet: [0x1234, 0x56],
  };
  const expectedWord0 = (
    PROGRAM_KIND.CLIP_TEXT_B
    | (2 << 3)
    | (37 << 6)
    | (BLEND_STATE.PREMULT_ACCUMULATE << 12)
    | (0xa5 << 14)
    | (9 << 22)
  ) >>> 0;
  const packed = packBatchKey(input);
  assert.deepEqual(packed, {
    word0: expectedWord0,
    word1: 0xdeadbeef,
    word2: (0x1234 | (0x56 << 16)) >>> 0,
  });
  assert.deepEqual(packBatchKeyWords(input), [expectedWord0, 0xdeadbeef, (0x1234 | (0x56 << 16)) >>> 0]);

  const decoded = unpackBatchKey(packed);
  assert.equal(decoded.programKind, 2);
  assert.equal(decoded.programFamily, 'clip-text-b');
  assert.equal(decoded.samplerMode, 2);
  assert.equal(decoded.targetId, 37);
  assert.equal(decoded.blendState, 1);
  assert.equal(decoded.blendMode, 'premult-accumulate');
  assert.equal(decoded.scissorId, 0xa5);
  assert.equal(decoded.fragVariant, 9);
  assert.equal(decoded.clipSetId, 0xdeadbeef);
  assert.equal(decoded.texBinding, 0x1234);
  assert.equal(decoded.auxTexId, 0x56);
  assert.deepEqual(decoded.textureSet, [0x1234, 0x56]);

  assert.deepEqual(normalizeBatchKey(decoded), normalizeBatchKey(input));
  assert.deepEqual(packBatchKey(unpackBatchKey([expectedWord0, 0xdeadbeef, (0x1234 | (0x56 << 16)) >>> 0])), packed);
  assert.ok(batchKeyEquals(packed, normalizeBatchKey(input)));
  assert.equal(batchKeyEquals(packed, { ...input, scissorId: 1 }), false);
  assert.match(describeBatchKey(packed), /clip-text-b.*clip=3735928559/);
});

test('batchKey bit-field table has non-overlapping 32-bit words and covers boundary values', () => {
  assert.equal(BATCH_KEY_WORD_COUNT, 3);
  const used = [0, 0, 0];
  for (const field of BATCH_KEY_FIELDS) {
    assert.ok(Number.isInteger(field.word) && field.word >= 0 && field.word < BATCH_KEY_WORD_COUNT);
    assert.ok(Number.isInteger(field.shift) && field.shift >= 0);
    assert.ok(Number.isInteger(field.width) && field.width >= 1 && field.width <= 32);
    assert.ok(field.shift + field.width <= 32, `${field.name} exceeds u32 word`);
    const mask = field.width === 32 ? 0xffffffff : (((1 << field.width) - 1) << field.shift) >>> 0;
    assert.equal((used[field.word] & mask) >>> 0, 0, `${field.name} overlaps another field in word${field.word}`);
    used[field.word] = (used[field.word] | mask) >>> 0;
  }
  assert.deepEqual(used, [0xffffffff, 0xffffffff, 0xffffffff]);

  const maxKey = {
    programKind: 7,
    samplerMode: 7,
    targetId: 63,
    blendState: 3,
    scissorId: 255,
    fragVariant: 15,
    clipSetId: 0xffffffff,
    texBinding: 0xffff,
    auxTexId: 255,
  };
  const packed = packBatchKey(maxKey);
  assert.deepEqual(packed, { word0: 0x03ffffff, word1: 0xffffffff, word2: 0x00ffffff });
  const decoded = unpackBatchKey(packed);
  for (const [key, value] of Object.entries(maxKey)) assert.equal(decoded[key], value, key);

  const zeroPacked = packBatchKey({});
  assert.deepEqual(zeroPacked, { word0: 0, word1: 0, word2: 0 });
  assert.equal(programFamilyName(0), PROGRAM_FAMILY.VEC_A);
  assert.equal(programFamilyName(3), 'vec-filter-a');
  assert.equal(programFamilyName(7), 'kind-7');
});

test('batchKey rejects out-of-range fields, conflicting aliases, and non-zero reserved bits', () => {
  assert.throws(() => normalizeProgramKind(8), RangeError);
  assert.throws(() => normalizeProgramKind('nope'), RangeError);
  assert.throws(() => normalizeBatchKey({ targetId: 64 }), RangeError);
  assert.throws(() => normalizeBatchKey({ scissorId: 256 }), RangeError);
  assert.throws(() => normalizeBatchKey({ flags: 16 }), RangeError);
  assert.throws(() => normalizeBatchKey({ clipSetId: -1 }), RangeError);
  assert.throws(() => normalizeBatchKey({ clipSetId: 0x100000000 }), RangeError);
  assert.throws(() => normalizeBatchKey({ textureSet: [0x10000, 0] }), RangeError);
  assert.throws(() => normalizeBatchKey({ textureSet: [1, 0, 2] }), RangeError);
  assert.throws(() => normalizeBatchKey({ reserved: 1 }), RangeError);
  assert.throws(() => normalizeBatchKey({ reserved2: 2 }), RangeError);
  assert.throws(() => normalizeBatchKey({ blendMode: 'straight-alpha', blendState: 2 }), RangeError);
  assert.throws(() => normalizeBatchKey({ textureSet: [4, 0], texBinding: 5 }), RangeError);
  assert.throws(() => normalizeBatchKey({ passIsland: { kind: 'group', id: 3 }, targetId: 4 }), RangeError);
  assert.throws(() => normalizeBatchKey({ fragVariant: 1, flags: 2 }), RangeError);
  assert.throws(() => unpackBatchKey({ word0: 1 << 26, word1: 0, word2: 0 }), RangeError);
  assert.throws(() => unpackBatchKey({ word0: 0, word1: 0, word2: 1 << 24 }), RangeError);
  assert.throws(() => packBatchKey({ word0: 1 << 26, word1: 0, word2: 0 }), RangeError);
  assert.throws(() => packBatchKey({ word0: 0, word1: 0, word2: 1 << 24 }), RangeError);
  assert.deepEqual(packBatchKey({ word0: 3, word1: 4, word2: 5 }), { word0: 3, word1: 4, word2: 5 });
  assert.throws(() => unpackBatchKey([1, 2]), RangeError);
  assert.throws(() => normalizeBatchKey(null), TypeError);
});

test('blendMode four-factor descriptors map onto the 4-value batchKey blendState enum', () => {
  assert.deepEqual(BLEND_STATE_NAMES, ['straight-alpha', 'premult-accumulate', 'premult-over', 'none']);
  assert.equal(BLEND_FACTOR.SRC_ALPHA, 0x0302);
  assert.equal(BLEND_FACTOR.ONE_MINUS_SRC_ALPHA, 0x0303);
  assert.equal(BLEND_STATE_FACTORS[0].srcRGB, 'SRC_ALPHA');
  assert.equal(BLEND_STATE_FACTORS[1].srcAlpha, 'ONE');
  assert.equal(BLEND_STATE_FACTORS[2].dstRGB, 'ONE_MINUS_SRC_ALPHA');
  assert.equal(BLEND_STATE_FACTORS[3].dstRGB, 'ZERO');

  assert.equal(normalizeBlendState(undefined), 0);
  assert.equal(normalizeBlendState(BLEND_MODE.STRAIGHT_ALPHA), 0);
  assert.equal(normalizeBlendState('normal'), 0);
  assert.equal(normalizeBlendState('premultiplied'), 1);
  assert.equal(normalizeBlendState('premult-over'), 2);
  assert.equal(normalizeBlendState('disabled'), 3);
  assert.equal(normalizeBlendState(3), 3);
  assert.equal(normalizeBlendState([0x0302, 0x0303]), 0);
  assert.equal(normalizeBlendState({ srcRGB: 'SRC_ALPHA', dstRGB: 'ONE_MINUS_SRC_ALPHA', srcAlpha: 'ONE', dstAlpha: 'ONE_MINUS_SRC_ALPHA' }), 1);
  assert.equal(normalizeBlendState({ srcRGB: 1, dstRGB: 0x0303, srcAlpha: 1, dstAlpha: 0x0303 }), 2);
  assert.equal(normalizeBlendState({ src: 'ONE', dst: 'ZERO' }), 3);
  assert.equal(normalizeBlendState({ srcRgb: 'ONE', dstRgb: 'ONE_MINUS_SRC_ALPHA' }), 2);
  assert.throws(() => normalizeBlendState({ srcRGB: 'SRC_ALPHA', dstRGB: 'ZERO' }), RangeError);
  assert.throws(() => normalizeBlendState('additive'), RangeError);

  assert.equal(STYLE_STATE_KEY_MAP.blendMode.batchField, 'blendState');
  assert.equal(STYLE_STATE_KEY_MAP.programFamily.batchField, 'programKind');
  assert.equal(STYLE_STATE_KEY_MAP.opacity.batchField, null);
  assert.equal(STYLE_STATE_KEY_MAP.opacity.kind, 'per-instance');
  assert.ok(Object.isFrozen(STYLE_STATE_KEY_MAP));
});

test('textureSet and passIsland normalize to deterministic batchKey fields', () => {
  assert.deepEqual(normalizeTextureSet(undefined), { texBinding: 0, auxTexId: 0, samplerMode: undefined });
  assert.deepEqual(normalizeTextureSet(42), { texBinding: 42, auxTexId: 0, samplerMode: undefined });
  assert.deepEqual(normalizeTextureSet([5]), { texBinding: 5, auxTexId: 0, samplerMode: undefined });
  assert.deepEqual(normalizeTextureSet([5, 2]), { texBinding: 5, auxTexId: 2, samplerMode: undefined });
  assert.deepEqual(normalizeTextureSet({ texBinding: 9, auxTexId: 3, samplerMode: 'array' }), {
    texBinding: 9,
    auxTexId: 3,
    samplerMode: 1,
  });
  assert.throws(() => normalizeTextureSet([1, 2, 3]), RangeError);
  assert.throws(() => normalizeTextureSet({ texBinding: 70000 }), RangeError);

  assert.equal(normalizeSamplerMode('texture-2d-array'), 1);
  assert.equal(normalizeBatchKey({ programFamily: 'clip-text-b', textureSet: [7, 8] }).samplerMode, 2);
  assert.equal(normalizeBatchKey({ programFamily: 'vec-a', textureSet: [7, 8] }).samplerMode, 2);
  assert.equal(normalizeBatchKey({ programFamily: 'vec-a', textureSet: 7 }).samplerMode, 0);

  assert.equal(PASS_ISLAND_KIND.GROUP, 1);
  assert.equal(PASS_ISLAND_KIND.BACKDROP, 4);
  const island = normalizePassIsland({ kind: 'opacity', id: 5 });
  assert.equal(island.kind, 'group');
  assert.equal(island.kindCode, 1);
  assert.equal(island.targetId, 5);
  assert.equal(island.passIslandId, 1 * 64 + 5);
  assert.equal(packPassIslandId('mask', 63), 2 * 64 + 63);
  assert.deepEqual(decodePassIslandId(69), { kindCode: 1, kind: 'group', slot: 5, passIslandId: 69 });
  assert.equal(decodePassIslandId(0), null);
  assert.equal(passIslandKindName(4), 'backdrop');
  assert.deepEqual(normalizePassIsland(['backdrop', 12]), { kindCode: 4, kind: 'backdrop', slot: 12, targetId: 12, passIslandId: 4 * 64 + 12 });
  assert.equal(normalizeBatchKey({ passIsland: { kind: 'backdrop', id: 12 } }).targetId, 12);
  assert.throws(() => normalizePassIsland({ kind: 'group', id: 0 }), RangeError);
  assert.throws(() => normalizePassIsland({ kind: 'group', id: 64 }), RangeError);
  assert.throws(() => decodePassIslandId(64), RangeError);
});

test('clipSet interning canonicalizes rect/radii/world/clipPath values regardless of array identity', () => {
  const interner = createClipSetInterner();
  assert.equal(interner.internClipSet(null), 0);
  assert.equal(interner.internClipSet([]), 0);
  assert.equal(interner.size, 0);
  assert.equal(interner.lookup([{ rect: [0, 0, 1, 1] }]), 0);

  const chainA = [{ flags: 1, rect: [1, 2, 30.5, 40], radii: [4, 4, 4, 4, 4, 4, 4, 4] }];
  const chainB = [{ isRadiusShape: true, rect: new Float32Array([1, 2, 30.5, 40]), radii: new Float64Array([4, 4, 4, 4, 4, 4, 4, 4]) }];
  const idA = interner.internClipSet(chainA);
  const idB = interner.internClipSet(chainB);
  assert.ok(idA > 0);
  assert.equal(idA, idB);
  assert.equal(interner.size, 1);
  assert.equal(interner.lookup(chainB), idA);
  assert.equal(interner.stats().collisions, 0);

  const idDifferentRadius = interner.internClipSet([{ flags: 1, rect: [1, 2, 30.5, 40], radii: [4, 4, 4, 4, 4, 4, 4, 4.01] }]);
  const idDifferentRect = interner.internClipSet([{ flags: 1, rect: [1, 2, 30.5, 40.01], radii: [4, 4, 4, 4, 4, 4, 4, 4] }]);
  const idDifferentFlags = interner.internClipSet([{ flags: 0, rect: [1, 2, 30.5, 40], radii: [4, 4, 4, 4, 4, 4, 4, 4] }]);
  assert.notEqual(idDifferentRadius, idA);
  assert.notEqual(idDifferentRect, idA);
  assert.notEqual(idDifferentFlags, idA);
  assert.equal(new Set([idA, idDifferentRadius, idDifferentRect, idDifferentFlags]).size, 4);

  const twoShapeOrderA = [chainA[0], { flags: 1, rect: [5, 5, 9, 9], radii: [1, 1, 1, 1, 1, 1, 1, 1] }];
  const twoShapeOrderB = [twoShapeOrderA[1], chainA[0]];
  const chainOrderAB = interner.internClipSet(twoShapeOrderA);
  const chainOrderBA = interner.internClipSet(twoShapeOrderB);
  assert.notEqual(chainOrderAB, chainOrderBA);

  const negZeroId = interner.internClipSet([{ flags: 2, rect: [-0, -0, 10, 10], world: [1, 0, 0, 1, -0, 0], radii: [0, 0, 0, 0, 0, 0, 0, 0] }]);
  const noWorldId = interner.internClipSet([{ isClipShape: true, rect: [0, 0, 10, 10], radii: [0, 0, 0, 0, 0, 0, 0, 0] }]);
  assert.equal(negZeroId, noWorldId, 'identity world and -0 normalize to the same canonical record');

  const translatedId = interner.internClipSet([{ flags: 2, rect: [0, 0, 10, 10], world: [1, 0, 0, 1, 3, 4] }]);
  assert.notEqual(translatedId, noWorldId);
  assert.equal(canonicalizeClipEntry({ flags: 2, rect: [0, 0, 10, 10], world: [1, 0, 0, 1, 3, 4] }).flags, 6, 'non-identity world sets hasWorld bit');

  const clipPathA = interner.internClipSet([{ rect: [0, 0, 10, 10], clipPath: 'circle( 50% at 50% 50% )' }]);
  const clipPathB = interner.internClipSet([{ rect: [0, 0, 10, 10], clipPath: 'circle(50% at 50% 50%)' }]);
  assert.equal(clipPathA, clipPathB);
  assert.notEqual(clipPathA, interner.internClipSet([{ rect: [0, 0, 10, 10], clipPath: 'circle(40% at 50% 50%)' }]));
  assert.equal(
    interner.internClipSet([{ rect: [0, 0, 10, 10], clipPath: { radius: 50, type: 'circle' } }]),
    interner.internClipSet([{ rect: [0, 0, 10, 10], clipPath: { type: 'circle', radius: 50 } }]),
  );
  assert.equal(
    interner.internClipSet([{ rect: [0, 0, 10, 10], clipPath: { type: 'circle', radius: -0 } }]),
    interner.internClipSet([{ rect: [0, 0, 10, 10], clipPath: { type: 'circle', radius: 0 } }]),
  );
  assert.notEqual(
    interner.internClipSet([{ rect: [0, 0, 10, 10], clipPath: { type: 'circle', radius: 0 } }]),
    interner.internClipSet([{ rect: [0, 0, 10, 10], clipPath: { type: 'circle', radius: 1 } }]),
  );

  assert.throws(() => interner.internClipSet([{ rect: [0, 0, Number.NaN, 10] }]), RangeError);
  assert.throws(() => interner.internClipSet([{ rect: [0, 0, Infinity, 10] }]), RangeError);
  assert.throws(() => interner.internClipSet([{ rect: [0, 0, 10, 10], radii: [1, 2] }]), RangeError);
  assert.throws(() => interner.internClipSet([{ flags: 8, rect: [0, 0, 10, 10] }]), RangeError);

  const canonical = canonicalizeClipChain(chainA);
  assert.equal(canonical.entries.length, 1);
  assert.equal(canonical.entries[0].radii[0], 4);
  assert.equal(Object.isFrozen(canonical.entries[0]), true);
  assert.equal(interner.getKey(idA), canonical.key);
});

test('P1-2 baseline clipChain style.borderRadius / style.clipPath and [x,y,w,h] rect normalization', () => {
  const interner = createClipSetInterner();
  const baseRect = [10, 20, 100, 50];
  const idArray = interner.internClipSet([{ flags: 1, rect: baseRect, style: { borderRadius: '0px' } }]);
  const idObject = interner.internClipSet([{ flags: 1, rect: { x: 10, y: 20, width: 100, height: 50 }, style: { borderRadius: '0px' } }]);
  const idEdges = interner.internClipSet([{ flags: 1, rect: { x0: 10, y0: 20, x1: 110, y1: 70 }, style: { borderRadius: '0px' } }]);
  assert.equal(idArray, idObject, '[x,y,w,h] array and {x,y,width,height} are the same rect');
  assert.equal(idArray, idEdges, 'normalized edges match [x,y,w,h]');
  assert.notEqual(idArray, interner.internClipSet([{ flags: 1, rect: { x0: 10, y0: 20, x1: 100, y1: 50 } }]));

  const idRadius0 = interner.internClipSet([{ rect: baseRect, style: { borderRadius: '0px' } }]);
  const idRadius30 = interner.internClipSet([{ rect: baseRect, style: { borderRadius: '30px' } }]);
  const idRadius30Again = interner.internClipSet([{ rect: baseRect, style: { borderRadius: 30 } }]);
  assert.notEqual(idRadius30, idRadius0, 'style.borderRadius 30px must change clipSetId');
  assert.equal(idRadius30, idRadius30Again);

  const idLonghand = interner.internClipSet([{
    rect: baseRect,
    style: {
      borderTopLeftRadius: '30px',
      borderTopRightRadius: '30px',
      borderBottomRightRadius: '30px',
      borderBottomLeftRadius: '30px',
    },
  }]);
  assert.equal(idLonghand, idRadius30, 'longhand corners equal shorthand for equal values');

  const idScaled = interner.internClipSet([{ rect: baseRect, style: { borderRadius: '60px' } }]);
  assert.equal(idScaled, idRadius30, 'radiusOf uniform overflow clamp scales 60px to 25px on 50px height like 30px->25px');
  const idPercent = interner.internClipSet([{ rect: baseRect, style: { borderRadius: '50%' } }]);
  assert.equal(
    idPercent,
    interner.internClipSet([{ rect: baseRect, radii: [[50, 25], [50, 25], [50, 25], [50, 25]] }]),
    '50% resolves to [50,25] per corner like radiusOf',
  );

  const radiiFlat = interner.internClipSet([{ flags: 1, rect: baseRect, radii: [3, 4, 3, 4, 3, 4, 3, 4] }]);
  const radiiNested = interner.internClipSet([{ flags: 1, rect: baseRect, radii: [[3, 4], [3, 4], [3, 4], [3, 4]] }]);
  assert.equal(radiiNested, radiiFlat, '4 x [rx, ry] nested radii accept renderer.js radiusShape format');
  const radiiRadiusField = interner.internClipSet([{ flags: 1, rect: baseRect, radius: 5 }]);
  const radiiRadiusPairs = interner.internClipSet([{ flags: 1, rect: baseRect, radius: [5, 5] }]);
  assert.equal(radiiRadiusPairs, radiiRadiusField);

  const clipInset10 = interner.internClipSet([{ rect: baseRect, style: { clipPath: 'inset(10px)' }, clipPathOnly: true }]);
  const clipInset30 = interner.internClipSet([{ rect: baseRect, style: { clipPath: 'inset(30px)' }, clipPathOnly: true }]);
  const clipInset10Entry = interner.internClipSet([{ rect: baseRect, clipPath: 'inset( 10PX )', clipPathOnly: true }]);
  assert.notEqual(clipInset10, clipInset30, 'style.clipPath inset(10px) vs inset(30px) must differ');
  assert.equal(clipInset10, clipInset10Entry, 'clipPath whitespace/case normalization');
  assert.equal(
    interner.internClipSet([{ rect: baseRect, clipPath: { radius: 10, type: 'inset' }, clipPathOnly: true }]),
    interner.internClipSet([{ rect: baseRect, clipPath: { type: 'inset', radius: 10 }, clipPathOnly: true }]),
    'clipPath object key order is normalized',
  );

  const pathOnly0 = interner.internClipSet([{ rect: baseRect, style: { borderRadius: '0px', clipPath: 'inset(10px)' }, clipPathOnly: true }]);
  const pathOnly30 = interner.internClipSet([{ rect: baseRect, style: { borderRadius: '30px', clipPath: 'inset(10px)' }, clipPathOnly: true }]);
  assert.equal(pathOnly0, pathOnly30, 'clipPathOnly entries ignore style.borderRadius like clipShapesForClip radiusShape=null');

  const nonePath = interner.internClipSet([{ rect: baseRect, style: { borderRadius: '0px', clipPath: 'none' } }]);
  assert.equal(nonePath, idRadius0, 'clipPath none is normalized to no clip shape');
});

test('P1-3 clipSet canonical key JSON encoding prevents U+0001 clipPath injection collisions', () => {
  const c1 = { rect: [0, 0, 10, 10], clipPath: 'inset(1px)', clipPathOnly: true };
  const c2 = { rect: [20, 0, 10, 10], clipPath: 'inset(2px)', clipPathOnly: true };
  const k2 = canonicalizeClipChain([c2]).entries[0].key;
  const injected = [{ rect: [0, 0, 10, 10], clipPath: `inset(1px)${k2}`, clipPathOnly: true }];
  const interner = createClipSetInterner();
  const idInjected = interner.internClipSet(injected);
  const idTwoEntries = interner.internClipSet([c1, c2]);
  assert.notEqual(idInjected, idTwoEntries, 'embedded canonical entry bytes must not collide with a two-entry chain');
  assert.equal(interner.size, 2);
  const injectedKey = canonicalizeClipChain(injected).entries[0].key;
  assert.equal(injectedKey.includes(''), false, 'JSON key escapes control characters');
  assert.notEqual(canonicalizeClipChain([c1]).entries[0].key, injectedKey);
});

test('P2-6 clipSet interning is insertion-order independent under a constant colliding primary hash', () => {
  const chains = [1, 2, 3, 4, 5, 6].map((n) => [{ flags: 1, rect: [n, 0, 10, 10], radii: [0, 0, 0, 0, 0, 0, 0, 0] }]);
  const forward = createClipSetInterner({ hash: () => 42 });
  const reverse = createClipSetInterner({ hash: () => 42 });
  const forwardIds = chains.map((chain) => forward.internClipSet(chain));
  const reverseRaw = chains.slice().reverse().map((chain) => reverse.internClipSet(chain));
  const reverseIds = reverseRaw.slice().reverse();
  assert.deepEqual(forwardIds, reverseIds, 'same chain gets same id regardless of intern order');
  assert.equal(new Set(forwardIds).size, chains.length);
  assert.ok(forwardIds.every((id) => id > 0));
  assert.equal(forward.collisions, 0);
  assert.equal(reverse.collisions, 0);

  const sequence = [[chains[0][0]], [chains[1][0]], [chains[0][0]]];
  const freshA = createClipSetInterner();
  const freshB = createClipSetInterner();
  assert.deepEqual(
    sequence.map((chain) => freshA.internClipSet(chain)),
    sequence.map((chain) => freshB.internClipSet(chain)),
  );
});

test('clipSet interning collision path probes deterministically and never reuses ids', () => {
  const interner = createClipSetInterner({ hash: () => 42, secondaryHash: () => 7 });
  const chains = [1, 2, 3, 4, 5].map((n) => [{ flags: 1, rect: [n, 0, 10, 10], radii: [0, 0, 0, 0, 0, 0, 0, 0] }]);
  const ids = chains.map((chain) => interner.internClipSet(chain));
  assert.equal(new Set(ids).size, 5);
  assert.ok(ids.every((id) => id > 0));
  assert.equal(interner.collisions, 4);
  assert.equal(interner.probes, 10);
  assert.deepEqual(interner.stats(), { count: 5, collisions: 4, probes: 10 });
  const repeatId = interner.internClipSet(chains[2]);
  assert.equal(repeatId, ids[2]);
  assert.equal(interner.collisions, 4, 'repeat lookup never increments collision counter');
  assert.equal(interner.probes, 10, 'repeat lookup never probes');
  assert.equal(interner.lookup(chains[4]), ids[4]);
  assert.equal(interner.getKey(ids[4]), canonicalizeClipChain(chains[4]).key);
  assert.ok(new ClipSetInterner() instanceof ClipSetInterner);
  assert.equal(fnv1a32('abc'), fnv1a32('abc'));
  assert.notEqual(fnv1a32('abc'), fnv1a32('abd'));
});
