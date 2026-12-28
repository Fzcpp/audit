import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeBatchKey,
  normalizeTextureSet,
  normalizeBlendState,
  normalizeCompositeOperation,
  packBatchKey,
  batchKeyEquals,
  canonicalizeStyleState,
  createClipSetInterner,
} from '../../src/render-plan/batch-key.mjs';
import { buildDrawPlan } from '../../src/render-plan/order.mjs';

// M1293: batchKey must separate texture resource, blend/composite and
// gradient identity. Two items identical in colour/position but with a
// different texture id / atlas page / blend / composite op / gradient ref
// must never pack to the same words; identical items must still share.

const TEX_KEYS = ['texBinding', 'textureId', 'texId', 'imageId', 'imageResourceId', 'atlasPage', 'atlasPageId', 'page', 'pageIndex', 'texPage', 'textureRef'];
const AUX_KEYS = ['auxTexId', 'auxTextureId'];

test('texture identity: different texBinding/textureId/atlasPage split the key', () => {
  const base = { programFamily: 'tex-b', blendMode: 'straight-alpha', texBinding: 5, scissorId: 0, clipSetId: 0 };
  assert.equal(batchKeyEquals(base, { ...base }), true, 'identical items share a key');
  assert.equal(batchKeyEquals(base, { ...base, texBinding: 6 }), false);
  for (const key of TEX_KEYS) {
    const a = { programFamily: 'tex-b' };
    a[key] = 5;
    const b = { programFamily: 'tex-b' };
    b[key] = 6;
    assert.equal(batchKeyEquals(a, b), false, `${key} 5 vs 6 must differ`);
    const c = { programFamily: 'tex-b', texBinding: 5 };
    assert.equal(batchKeyEquals(a, c), true, `${key}=5 equals texBinding=5 spelling`);
  }
  assert.equal(normalizeBatchKey({ textureId: 7, programFamily: 'tex-b' }).texBinding, 7);
  assert.equal(normalizeBatchKey({ atlasPage: 3, programFamily: 'tex-b' }).texBinding, 3);
  assert.equal(normalizeTextureSet({ textureId: 9 }).texBinding, 9);
  assert.equal(normalizeTextureSet({ atlasPage: 9 }).texBinding, 9);
});

test('texture identity: conflicting aliases fail closed instead of silently coalescing', () => {
  assert.throws(() => normalizeBatchKey({ texBinding: 3, textureId: 4 }), RangeError);
  assert.throws(() => normalizeBatchKey({ texBinding: 3, atlasPage: 4 }), RangeError);
  assert.throws(() => normalizeBatchKey({ auxTexId: 1, auxTextureId: 2 }), RangeError);
  assert.equal(normalizeBatchKey({ texBinding: 4, textureId: 4 }).texBinding, 4);
});

test('texture identity: aux texture separates dual-texture batches', () => {
  assert.equal(batchKeyEquals({ programFamily: 'clip-text-b', texBinding: 5, auxTexId: 0 }, { programFamily: 'clip-text-b', texBinding: 5, auxTexId: 3 }), false);
  assert.equal(batchKeyEquals({ programFamily: 'clip-text-b', texBinding: 5, auxTextureId: 3 }, { programFamily: 'clip-text-b', texBinding: 5, auxTexId: 3 }), true);
  assert.equal(normalizeTextureSet({ auxTextureId: 3 }).auxTexId, 3);
  for (const key of AUX_KEYS) {
    const a = { programFamily: 'clip-text-b', texBinding: 1 };
    a[key] = 2;
    assert.equal(normalizeBatchKey(a).auxTexId, 2, key);
  }
});

test('blend: different blendState/blendMode split the key, identical share', () => {
  const base = { programFamily: 'vec-a', texBinding: 0, blendMode: 'straight-alpha' };
  assert.equal(batchKeyEquals(base, { ...base, blendMode: 'premult-accumulate' }), false);
  assert.equal(batchKeyEquals(base, { ...base, blendMode: 'premult-over' }), false);
  assert.equal(batchKeyEquals(base, { ...base, blendMode: 'none' }), false);
  assert.equal(batchKeyEquals(base, { ...base }), true);
  assert.equal(normalizeBlendState('normal'), 0);
  assert.equal(normalizeBlendState('premult-over'), 2);
});

test('composite: source-over equals straight-alpha, additive/screen fail closed (no coalesce)', () => {
  assert.equal(normalizeCompositeOperation('source-over'), 0);
  assert.equal(normalizeBlendState('source-over'), 0);
  assert.equal(batchKeyEquals({ compositeOperation: 'source-over' }, { blendMode: 'straight-alpha' }), true);
  assert.equal(batchKeyEquals({ compositeOperation: 'source-over' }, { compositeOperation: 'source-over' }), true);
  for (const op of ['lighter', 'additive', 'screen', 'multiply']) {
    assert.throws(() => normalizeBatchKey({ compositeOperation: op }), RangeError, op);
    assert.throws(() => normalizeBlendState(op), RangeError, op);
    assert.throws(() => normalizeBatchKey({ blendMode: op }), RangeError, op);
  }
  assert.throws(() => normalizeBatchKey({ compositeOperation: 'lighter', blendMode: 'straight-alpha' }), RangeError);
  assert.throws(() => normalizeBatchKey({ blendMode: { compositeOperation: 'screen' } }), RangeError);
});

test('gradient: different gradientRef/gradRef/stopBase/stops split the key, identical share', () => {
  assert.equal(batchKeyEquals({ gradRef: 1 }, { gradRef: 2 }), false);
  assert.equal(batchKeyEquals({ gradRef: 1 }, { gradRef: 1 }), true);
  assert.equal(batchKeyEquals({ gradientRef: 1 }, { gradRef: 1 }), true);
  assert.equal(batchKeyEquals({ gradientRef: 1 }, { gradientRef: 2 }), false);
  assert.equal(batchKeyEquals({ gradientId: 1 }, { gradientId: 2 }), false);
  assert.equal(batchKeyEquals({ stopBase: 0, stopCount: 2 }, { stopBase: 5, stopCount: 2 }), false);
  assert.equal(batchKeyEquals({ stopBase: 0, stopCount: 2 }, { stopBase: 0, stopCount: 3 }), false);
  assert.equal(batchKeyEquals({ gradient: { stopBase: 0, stopCount: 2 } }, { gradient: { stopBase: 0, stopCount: 2 } }), true);
  assert.equal(batchKeyEquals({ gradient: { stopBase: 0, stopCount: 2 } }, { gradient: { stopBase: 7, stopCount: 2 } }), false);
  const red = { gradient: { stops: [['red', 0], ['blue', 1]] } };
  const blue = { gradient: { stops: [['green', 0], ['yellow', 1]] } };
  assert.equal(batchKeyEquals(red, blue), false);
  assert.equal(batchKeyEquals(red, { gradient: { stops: [['red', 0], ['blue', 1]] } }), true);
  assert.equal(batchKeyEquals({ gradRef: 1 }, {}), false, 'gradient item must not coalesce with a plain item');
});

test('gradient: sharing texBinding words with a textured item fails closed', () => {
  assert.throws(() => normalizeBatchKey({ gradRef: 1, textureId: 5 }), RangeError);
  assert.throws(() => normalizeBatchKey({ gradRef: 1, texBinding: 5 }), RangeError);
  assert.throws(() => normalizeBatchKey({ gradient: { stops: [['red', 0]] }, textureSet: [5, 0] }), RangeError);
});

test('clip/layer: clipSetId and passIsland/targetId still split the key', () => {
  assert.equal(batchKeyEquals({ clipSetId: 0 }, { clipSetId: 99 }), false);
  assert.equal(batchKeyEquals({ clipSetId: 99 }, { clipSetId: 99 }), true);
  assert.equal(batchKeyEquals({}, { passIsland: { kind: 'group', id: 2 } }), false);
  assert.equal(batchKeyEquals({}, { targetId: 2 }), false);
  assert.equal(batchKeyEquals({ targetId: 2 }, { passIsland: { kind: 'group', id: 2 } }), true);
});

test('identical items share words end-to-end (batching stays effective)', () => {
  const item = { programFamily: 'tex-b', blendMode: 'straight-alpha', textureId: 5, auxTexId: 0, clipSetId: 7, scissorId: 0 };
  const same = { programFamily: 'tex-b', blendMode: 'normal', texBinding: 5, auxTexId: 0, clipSetId: 7, scissorId: 0 };
  assert.equal(batchKeyEquals(item, same), true);
  assert.deepEqual(packBatchKey(item), packBatchKey(same));
  const canonA = canonicalizeStyleState({ textureId: 5, blendMode: 'straight-alpha' });
  const canonB = canonicalizeStyleState({ texBinding: 5, blendMode: 'normal' });
  assert.deepEqual(canonA.words, canonB.words);
  const clipA = canonicalizeStyleState({ clipSetId: 42, textureId: 5 });
  const clipB = canonicalizeStyleState({ clipSetId: 43, textureId: 5 });
  assert.notDeepEqual(clipA.words, clipB.words);
});

test('canonicalizeStyleState honours texture/composite aliases and rejects additive composites', () => {
  assert.throws(() => canonicalizeStyleState({ compositeOperation: 'lighter' }), RangeError);
  assert.throws(() => canonicalizeStyleState({ compositeOperation: 'screen', textureId: 1 }), RangeError);
  const a = canonicalizeStyleState({ compositeOperation: 'source-over', textureId: 5 });
  const b = canonicalizeStyleState({ blendMode: 'straight-alpha', texBinding: 5 });
  assert.deepEqual(a.words, b.words);
  const interner = createClipSetInterner();
  const chain = [{ rect: [0, 0, 10, 10] }];
  const withChain = canonicalizeStyleState({ clipChain: chain, textureId: 5 }, { clipInterner: interner });
  assert.ok(withChain.clipSetId > 0);
});

test('numeric composite ops map to their blendState standalone and split/share correctly', () => {
  for (const [op, state] of [[1, 1], [2, 2], ['premult-over', 2], ['premult-accumulate', 1], ['straight-alpha', 0]]) {
    assert.equal(normalizeBatchKey({ compositeOperation: op }).blendState, state, `compositeOperation=${String(op)}`);
  }
  assert.equal(normalizeBatchKey({ globalCompositeOperation: 1 }).blendState, 1);
  assert.equal(normalizeBatchKey({ compositeOperation: 1 }).blendState, normalizeBlendState({ compositeOperation: 1 }));
  assert.equal(batchKeyEquals({ compositeOperation: 2 }, { blendMode: 'premult-over' }), true);
  assert.equal(batchKeyEquals({ compositeOperation: 1 }, { compositeOperation: 0 }), false);
  assert.equal(batchKeyEquals({ compositeOperation: 1 }, { blendState: 1 }), true);
  assert.throws(() => normalizeBatchKey({ compositeOperation: 1, blendState: 0 }), RangeError);
  assert.throws(() => normalizeBatchKey({ compositeOperation: 1, blendMode: 'straight-alpha' }), RangeError);
  assert.throws(() => normalizeBatchKey({ compositeOperation: 4 }), RangeError);
  assert.equal(canonicalizeStyleState({ compositeOperation: 1 }).normalized.blendState, 1);
});

function planItem(overrides) {
  return {
    id: overrides.id,
    slotId: overrides.slotId,
    orderPath: [overrides.slotId],
    positioned: false,
    zClass: 'zero',
    programFamily: 'tex-b',
    primitiveKind: 'rect',
    primMode: 0,
    visible: true,
    ...overrides,
  };
}

function drawCommands(plan) {
  return plan.commands.filter((cmd) => Array.isArray(cmd.items) && cmd.kind !== 'barrier');
}

test('buildDrawPlan separates texture/gradient/composite aliases at the grouping boundary', () => {
  const tex = drawCommands(buildDrawPlan([
    planItem({ id: 'a', slotId: 1, textureId: 5 }),
    planItem({ id: 'b', slotId: 2, textureId: 6 }),
  ]));
  assert.equal(tex.length, 2, 'textureId 5 vs 6 must produce 2 draw commands');
  assert.deepEqual(tex.map((c) => c.count), [1, 1]);

  const aliasSplit = drawCommands(buildDrawPlan([
    planItem({ id: 'a', slotId: 1, textureId: 5 }),
    planItem({ id: 'b', slotId: 2, texBinding: 6 }),
  ]));
  assert.equal(aliasSplit.length, 2, 'textureId vs texBinding spelling of different ids must split');

  const atlas = drawCommands(buildDrawPlan([
    planItem({ id: 'a', slotId: 1, atlasPage: 3 }),
    planItem({ id: 'b', slotId: 2, atlasPage: 4 }),
  ]));
  assert.equal(atlas.length, 2, 'atlasPage 3 vs 4 must split');

  const grads = drawCommands(buildDrawPlan([
    planItem({ id: 'a', slotId: 1, programFamily: 'vec-a', gradRef: 1 }),
    planItem({ id: 'b', slotId: 2, programFamily: 'vec-a', gradRef: 2 }),
  ]));
  assert.equal(grads.length, 2, 'gradRef 1 vs 2 must split');

  const gradStops = drawCommands(buildDrawPlan([
    planItem({ id: 'a', slotId: 1, programFamily: 'vec-a', gradient: { stopBase: 0 } }),
    planItem({ id: 'b', slotId: 2, programFamily: 'vec-a', stopBase: 5 }),
  ]));
  assert.equal(gradStops.length, 2, 'gradient stopBase mismatch must split');

  const composite = drawCommands(buildDrawPlan([
    planItem({ id: 'a', slotId: 1, programFamily: 'vec-a', compositeOperation: 2 }),
    planItem({ id: 'b', slotId: 2, programFamily: 'vec-a', compositeOperation: 'source-over' }),
  ]));
  assert.equal(composite.length, 2, 'compositeOperation numeric vs source-over must split');
  assert.throws(() => buildDrawPlan([planItem({ id: 'a', slotId: 1, compositeOperation: 'lighter' })]), RangeError);
});

test('buildDrawPlan still coalesces identical alias-bearing items (batching stays effective)', () => {
  const sameTex = drawCommands(buildDrawPlan([
    planItem({ id: 'a', slotId: 1, textureId: 5 }),
    planItem({ id: 'b', slotId: 2, texBinding: 5 }),
    planItem({ id: 'c', slotId: 3, textureId: 5 }),
  ]));
  assert.equal(sameTex.length, 1);
  assert.equal(sameTex[0].count, 3);

  const sameGrad = drawCommands(buildDrawPlan([
    planItem({ id: 'a', slotId: 1, programFamily: 'vec-a', gradRef: 3 }),
    planItem({ id: 'b', slotId: 2, programFamily: 'vec-a', gradientRef: 3 }),
  ]));
  assert.equal(sameGrad.length, 1);
  assert.equal(sameGrad[0].count, 2);
});

test('projection fails closed on non-extensible alias items; canonical frozen items still work', () => {
  assert.throws(() => canonicalizeStyleState(Object.freeze({ textureId: 5 })), TypeError);
  const frozen = Object.freeze({ texBinding: 5, textureSet: [5, 0], blendMode: 'straight-alpha', samplerMode: 'texture-2d' });
  assert.equal(canonicalizeStyleState(frozen).normalized.texBinding, 5);
  // Non-enumerable projection leaves the item's own visible keys untouched.
  const item = { id: 'a', slotId: 1, textureId: 5 };
  canonicalizeStyleState(item);
  assert.deepEqual(Object.keys(item), ['id', 'slotId', 'textureId']);
});

test('buildDrawPlan splits gradient items carrying explicit zero texture bindings', () => {
  const zeroSpellings = [
    { textureSet: [0, 0] },
    { textureSet: 0 },
    { textureSet: {} },
    { texBinding: 0 },
    { auxTexId: 0 },
  ];
  for (let i = 0; i < zeroSpellings.length; i += 1) {
    const zeroTex = zeroSpellings[i];
    const cmds = drawCommands(buildDrawPlan([
      planItem({ id: 'a', slotId: 1, programFamily: 'vec-a', gradRef: 1, ...zeroTex }),
      planItem({ id: 'b', slotId: 2, programFamily: 'vec-a' }),
    ]));
    assert.equal(cmds.length, 2, `gradRef with ${JSON.stringify(zeroTex)} must split from a plain item`);
    assert.deepEqual(cmds.map((c) => c.count), [1, 1]);
  }

  const twoGrads = drawCommands(buildDrawPlan([
    planItem({ id: 'a', slotId: 1, programFamily: 'vec-a', gradRef: 1, textureSet: [0, 0] }),
    planItem({ id: 'b', slotId: 2, programFamily: 'vec-a', gradRef: 2, textureSet: [0, 0] }),
  ]));
  assert.equal(twoGrads.length, 2, 'gradRef 1 vs 2 with textureSet:[0,0] must produce 2 draw commands');
  assert.deepEqual(twoGrads.map((c) => c.count), [1, 1]);

  const nestedGrad = drawCommands(buildDrawPlan([
    planItem({ id: 'a', slotId: 1, programFamily: 'vec-a', gradient: { stopBase: 0 }, textureSet: [0, 0] }),
    planItem({ id: 'b', slotId: 2, programFamily: 'vec-a' }),
  ]));
  assert.equal(nestedGrad.length, 2, 'nested gradient stopBase with textureSet:[0,0] must split from a plain item');

  assert.throws(
    () => buildDrawPlan([planItem({ id: 'a', slotId: 1, programFamily: 'vec-a', gradRef: 1, textureSet: [5, 0] })]),
    RangeError,
    'gradient identity with a non-zero texture binding still fails closed',
  );
});

test('buildDrawPlan coalesces identical gradient items across zero texture spellings and is idempotent', () => {
  const same = drawCommands(buildDrawPlan([
    planItem({ id: 'a', slotId: 1, programFamily: 'vec-a', gradRef: 3, textureSet: [0, 0] }),
    planItem({ id: 'b', slotId: 2, programFamily: 'vec-a', gradRef: 3, textureSet: 0 }),
    planItem({ id: 'c', slotId: 3, programFamily: 'vec-a', gradientRef: 3, texBinding: 0 }),
  ]));
  assert.equal(same.length, 1);
  assert.equal(same[0].count, 3);

  const item = planItem({ id: 'a', slotId: 1, programFamily: 'vec-a', gradRef: 4, textureSet: [0, 0] });
  const first = drawCommands(buildDrawPlan([item]));
  const second = drawCommands(buildDrawPlan([item]));
  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  assert.deepEqual(first[0].batchKeyWords, second[0].batchKeyWords);

  const rawGrad = { gradRef: 1, textureSet: [0, 0] };
  const canon1 = canonicalizeStyleState(rawGrad);
  const canon2 = canonicalizeStyleState(rawGrad);
  assert.deepEqual(canon1.words, canon2.words);
  assert.equal(canon1.normalized.texBinding, canon2.normalized.texBinding);
  assert.equal(canon1.normalized.auxTexId, canon2.normalized.auxTexId);
});
