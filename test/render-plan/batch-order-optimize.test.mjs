import test from 'node:test';
import assert from 'node:assert/strict';
import {
  batchKeyEquals,
  canonicalizeStyleState,
  createClipSetInterner,
  normalizeBatchKey,
  packBatchKey,
} from '../../src/render-plan/batch-key.mjs';
import { buildDrawPlan, planItemIds } from '../../src/render-plan/order.mjs';
import { cullItemsByViewport } from '../../src/render-plan/visibility.mjs';

function mk(overrides = {}) {
  return {
    id: overrides.id !== undefined ? overrides.id : `item-${overrides.slotId}`,
    slotId: overrides.slotId,
    orderPath: overrides.orderPath !== undefined ? overrides.orderPath : [overrides.slotId],
    positioned: false,
    zClass: 'zero',
    programFamily: 'vec-a',
    blendMode: 'straight-alpha',
    textureSet: 0,
    clipSetId: 0,
    scissorId: 0,
    primitiveKind: 'rect',
    primMode: 0,
    visible: true,
    ...overrides,
  };
}

function drawIds(plan) {
  const ids = [];
  for (const cmd of plan.commands) {
    if (!cmd.items) continue;
    for (const item of cmd.items) ids.push(item.id);
  }
  return ids;
}

// Independent pixel-equivalence oracle: paints every item's rect (clipped when a clipRect
// is present) in plan draw order onto a small RGBA buffer and returns the bytes.
function oraclePaint(plan, width, height) {
  const pixels = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) pixels[i * 4 + 3] = 255;
  for (const cmd of plan.commands) {
    if (!cmd.items) continue;
    for (const item of cmd.items) {
      const color = item.color || [255, 0, 0, 255];
      let x0 = item.rect[0];
      let y0 = item.rect[1];
      let x1 = item.rect[0] + item.rect[2];
      let y1 = item.rect[1] + item.rect[3];
      if (item.clipRect) {
        x0 = Math.max(x0, item.clipRect[0]);
        y0 = Math.max(y0, item.clipRect[1]);
        x1 = Math.min(x1, item.clipRect[0] + item.clipRect[2]);
        y1 = Math.min(y1, item.clipRect[1] + item.clipRect[3]);
      }
      const ix0 = Math.max(0, Math.floor(x0));
      const iy0 = Math.max(0, Math.floor(y0));
      const ix1 = Math.min(width, Math.ceil(x1));
      const iy1 = Math.min(height, Math.ceil(y1));
      for (let y = iy0; y < iy1; y += 1) {
        for (let x = ix0; x < ix1; x += 1) {
          const at = (y * width + x) * 4;
          pixels[at] = color[0];
          pixels[at + 1] = color[1];
          pixels[at + 2] = color[2];
          pixels[at + 3] = color[3];
        }
      }
    }
  }
  return pixels;
}

test('M914 canonical keys: alias spellings and explicit defaults pack to identical words', () => {
  const a = packBatchKey({ programFamily: 'vec-a', blendMode: 'straight-alpha', textureSet: [3, 0], samplerMode: 0, scissorId: 0, flags: 0, clipSetId: 9 });
  const b = packBatchKey({ programKind: 0, blendState: 0, texBinding: 3, auxTexId: 0, samplerMode: 'texture-2d', scissorId: 0, fragVariant: 0, clipSetId: 9 });
  const c = packBatchKey({ programFamily: 'vec', blendMode: 'normal', textureSet: 3, clipSetId: 9 });
  assert.deepEqual(a, b);
  assert.deepEqual(b, c);
  assert.ok(batchKeyEquals(a, c));

  // Blend factor tuples spelling straight-alpha canonicalize to state 0.
  const d = packBatchKey({ blendMode: { srcRGB: 'SRC_ALPHA', dstRGB: 'ONE_MINUS_SRC_ALPHA' }, clipSetId: 9 });
  assert.equal(normalizeBatchKey({ blendMode: { srcRGB: 'SRC_ALPHA', dstRGB: 'ONE_MINUS_SRC_ALPHA' } }).blendState, 0);
  assert.deepEqual(d, packBatchKey({ clipSetId: 9 }));

  // Different real state must NOT merge: blend, texture, scissor, clip and fragVariant differ.
  assert.notDeepEqual(a, packBatchKey({ blendMode: 'premult-over', textureSet: [3, 0], clipSetId: 9 }));
  assert.notDeepEqual(a, packBatchKey({ textureSet: [4, 0], clipSetId: 9 }));
  assert.notDeepEqual(a, packBatchKey({ textureSet: [3, 0], scissorId: 1, clipSetId: 9 }));
  assert.notDeepEqual(a, packBatchKey({ textureSet: [3, 0], clipSetId: 10 }));
  assert.notDeepEqual(a, packBatchKey({ textureSet: [3, 0], clipSetId: 9, flags: 1 }));

  // Per-instance fields never enter the key.
  assert.deepEqual(
    packBatchKey({ textureSet: [3, 0], clipSetId: 9 }),
    normalizeBatchKey({ textureSet: [3, 0], clipSetId: 9 }) && packBatchKey({ textureSet: [3, 0], clipSetId: 9, opacity: 0.5 }),
  );
});

test('M914 canonicalizeStyleState resolves clipChain vs precomputed clipSetId identically', () => {
  const interner = createClipSetInterner();
  const chain = [{ flags: 1, rect: [10, 10, 40, 40], radii: [4, 4, 4, 4, 4, 4, 4, 4] }];
  const fromChain = canonicalizeStyleState(
    { programFamily: 'vec-a', clipChain: chain },
    { clipInterner: interner },
  );
  const id = interner.internClipSet(chain);
  const fromId = canonicalizeStyleState({ programFamily: 'vec-a', clipSetId: id });
  assert.equal(fromChain.clipSetId, id);
  assert.deepEqual(fromChain.packed, fromId.packed);
  assert.deepEqual(fromChain.words, [fromChain.packed.word0, fromChain.packed.word1, fromChain.packed.word2]);
  assert.ok(Object.isFrozen(fromChain));

  assert.throws(
    () => canonicalizeStyleState({ clipChain: chain }),
    /clipInterner/,
  );
  const empty = canonicalizeStyleState({});
  assert.equal(empty.clipSetId, 0);
  assert.deepEqual(empty.packed, { word0: 0, word1: 0, word2: 0 });
});

test('M914 buildDrawPlan merges alias-spelled equal states and chain-form clips in one batch', () => {
  const interner = createClipSetInterner();
  const chain = [{ flags: 1, rect: [0, 0, 50, 50], radii: [2, 2, 2, 2, 2, 2, 2, 2] }];
  const clipId = interner.internClipSet(chain);
  const items = [
    mk({ id: 'a', slotId: 1, orderPath: [0], clipChain: chain, clipSetId: undefined }),
    mk({ id: 'b', slotId: 2, orderPath: [1], clipSetId: clipId, textureSet: [0, 0] }),
    mk({ id: 'c', slotId: 3, orderPath: [2], programKind: 0, blendState: 0, texBinding: 0, clipSetId: clipId }),
  ];
  const plan = buildDrawPlan(items, { clipInterner: interner });
  assert.equal(plan.commands.length, 1);
  assert.equal(plan.commands[0].kind, 'instanced');
  assert.deepEqual(Array.from(plan.commands[0].instanceIndices), [1, 2, 3]);
  assert.equal(plan.commands[0].clipSetId, clipId);
});

test('M914 clip/scissor coalescing: unchanged clip state does not split or re-emit', () => {
  const items = [
    mk({ id: 'a', slotId: 1, orderPath: [0], clipSetId: 7, scissorId: 3, textureSet: [1, 0] }),
    mk({ id: 'b', slotId: 2, orderPath: [1], clipSetId: 7, scissorId: 3, textureSet: [1, 0] }),
    mk({ id: 'c', slotId: 3, orderPath: [2], clipSetId: 7, scissorId: 3, textureSet: [2, 0] }),
    mk({ id: 'd', slotId: 4, orderPath: [3], clipSetId: 8, scissorId: 3, textureSet: [2, 0] }),
    mk({ id: 'e', slotId: 5, orderPath: [4], clipSetId: 8, scissorId: 4, textureSet: [2, 0] }),
  ];
  const plan = buildDrawPlan(items);
  assert.deepEqual(plan.commands.map((cmd) => cmd.count), [2, 1, 1, 1]);
  assert.deepEqual(plan.commands.map((cmd) => cmd.clipSetId), [7, 7, 8, 8]);
  assert.deepEqual(plan.commands.map((cmd) => cmd.scissorId), [3, 3, 3, 4]);
  // Run 1 emits (7,3). Run 2 changes only texture, so its (7,3) state record coalesces.
  // Runs 3 and 4 change clip/scissor and emit fresh records. The coalesced second item
  // inside run 1 never splits the batch.
  assert.equal(plan.stateRecordsEmitted, 3);
  assert.equal(plan.stateRecordsCoalesced, 1);
});

test('M914 state records coalesce across single items with identical clip state but not across barriers', () => {
  const items = [
    mk({ id: 'a', slotId: 1, orderPath: [0], clipSetId: 5, scissorId: 2, single: true }),
    mk({ id: 'b', slotId: 2, orderPath: [1], clipSetId: 5, scissorId: 2, single: true }),
    { id: 'bd', orderPath: [2], barrier: 'backdrop' },
    mk({ id: 'c', slotId: 3, orderPath: [3], clipSetId: 5, scissorId: 2, single: true }),
  ];
  const plan = buildDrawPlan(items);
  assert.equal(plan.stateRecordsEmitted, 2, 'second single coalesces; explicit barrier forces re-emit');
  assert.equal(plan.stateRecordsCoalesced, 1);
});

test('M914 reorderNonOverlapping regroups disjoint rects and is pixel-equivalent', () => {
  const items = [
    mk({ id: 'red-a', slotId: 1, orderPath: [0], textureSet: [1, 0], rect: [0, 0, 20, 20], color: [255, 0, 0, 255] }),
    mk({ id: 'blue', slotId: 2, orderPath: [1], textureSet: [2, 0], rect: [40, 0, 20, 20], color: [0, 0, 255, 255] }),
    mk({ id: 'red-b', slotId: 3, orderPath: [2], textureSet: [1, 0], rect: [80, 0, 20, 20], color: [255, 0, 0, 255] }),
  ];
  const plain = buildDrawPlan(items);
  assert.equal(plain.stats.batches, 3);
  const reordered = buildDrawPlan(items, { reorderNonOverlapping: true });
  assert.equal(reordered.stats.batches, 2);
  assert.deepEqual(planItemIds(reordered), ['red-a', 'red-b', 'blue']);
  assert.deepEqual(oraclePaint(reordered, 120, 40), oraclePaint(plain, 120, 40));
});

test('M914 reorder never crosses overlapping rects (pixel oracle proves the guard)', () => {
  const items = [
    mk({ id: 'red', slotId: 1, orderPath: [0], textureSet: [1, 0], rect: [0, 0, 40, 40], color: [255, 0, 0, 255] }),
    mk({ id: 'blue', slotId: 2, orderPath: [1], textureSet: [2, 0], rect: [20, 20, 40, 40], color: [0, 0, 255, 255] }),
    mk({ id: 'red2', slotId: 3, orderPath: [2], textureSet: [1, 0], rect: [60, 0, 40, 40], color: [255, 0, 0, 255] }),
  ];
  const plain = buildDrawPlan(items);
  const reordered = buildDrawPlan(items, { reorderNonOverlapping: true });
  // red2 may not jump blue (rects overlap in x 60..60? red2 x0=60, blue x1=60 edge-touch
  // only) — verify the painted result matches the plain order exactly either way.
  assert.deepEqual(oraclePaint(reordered, 120, 80), oraclePaint(plain, 120, 80));
  // blue overlaps red positively, so blue must stay after red.
  const ids = drawIds(reordered);
  assert.ok(ids.indexOf('red') < ids.indexOf('blue'), 'overlapping pair keeps relative order');
});

test('M914 reorder keeps overlapping triple in exact order', () => {
  const items = [
    mk({ id: 'r1', slotId: 1, orderPath: [0], textureSet: [1, 0], rect: [0, 0, 50, 50], color: [255, 0, 0, 255] }),
    mk({ id: 'b', slotId: 2, orderPath: [1], textureSet: [2, 0], rect: [25, 25, 50, 50], color: [0, 0, 255, 255] }),
    mk({ id: 'r2', slotId: 3, orderPath: [2], textureSet: [1, 0], rect: [10, 10, 50, 50], color: [255, 0, 0, 255] }),
  ];
  const plain = buildDrawPlan(items);
  const reordered = buildDrawPlan(items, { reorderNonOverlapping: true });
  assert.deepEqual(drawIds(reordered), ['r1', 'b', 'r2']);
  assert.deepEqual(oraclePaint(reordered, 100, 100), oraclePaint(plain, 100, 100));
});

test('M914 reorder never crosses stacking-context / island / textPass / barrier boundaries', () => {
  const islandItems = [
    mk({ id: 'a', slotId: 1, orderPath: [0], textureSet: [1, 0], rect: [0, 0, 10, 10], color: [255, 0, 0, 255], passIsland: { kind: 'group', id: 1 } }),
    mk({ id: 'b', slotId: 2, orderPath: [1], textureSet: [2, 0], rect: [50, 0, 10, 10], color: [0, 0, 255, 255] }),
    mk({ id: 'c', slotId: 3, orderPath: [2], textureSet: [1, 0], rect: [100, 0, 10, 10], color: [255, 0, 0, 255] }),
  ];
  const islandPlan = buildDrawPlan(islandItems, { reorderNonOverlapping: true });
  assert.deepEqual(drawIds(islandPlan), ['a', 'b', 'c'], 'island item stays pinned in place');
  assert.equal(islandPlan.stats.batches, 3);

  const textItems = [
    mk({ id: 't1', slotId: 1, orderPath: [0], textureSet: [1, 0], rect: [0, 0, 10, 10], color: [255, 0, 0, 255] }),
    mk({ id: 'tp', slotId: 2, orderPath: [1], textureSet: [2, 0], rect: [50, 0, 10, 10], color: [0, 0, 255, 255], textPass: true }),
    mk({ id: 't2', slotId: 3, orderPath: [2], textureSet: [1, 0], rect: [100, 0, 10, 10], color: [255, 0, 0, 255] }),
  ];
  const textPlan = buildDrawPlan(textItems, { reorderNonOverlapping: true });
  assert.ok(drawIds(textPlan).indexOf('tp') > drawIds(textPlan).indexOf('t1'), 'textPass never reordered before its host-side neighbors');

  const barrierItems = [
    mk({ id: 'a', slotId: 1, orderPath: [0], textureSet: [1, 0], rect: [0, 0, 10, 10], color: [255, 0, 0, 255] }),
    { id: 'bd', orderPath: [1], barrier: 'backdrop' },
    mk({ id: 'b', slotId: 2, orderPath: [2], textureSet: [2, 0], rect: [50, 0, 10, 10], color: [0, 0, 255, 255] }),
    mk({ id: 'c', slotId: 3, orderPath: [3], textureSet: [1, 0], rect: [100, 0, 10, 10], color: [255, 0, 0, 255] }),
  ];
  const barrierPlan = buildDrawPlan(barrierItems, { reorderNonOverlapping: true });
  assert.deepEqual(drawIds(barrierPlan), ['a', 'b', 'c'], 'barrier segments never merge across the barrier');
});

test('M914 reorder pins items without provable rects', () => {
  const items = [
    mk({ id: 'a', slotId: 1, orderPath: [0], textureSet: [1, 0], rect: [0, 0, 10, 10], color: [255, 0, 0, 255] }),
    mk({ id: 'no-rect', slotId: 2, orderPath: [1], textureSet: [2, 0] }),
    mk({ id: 'c', slotId: 3, orderPath: [2], textureSet: [1, 0], rect: [100, 0, 10, 10], color: [255, 0, 0, 255] }),
  ];
  const reordered = buildDrawPlan(items, { reorderNonOverlapping: true });
  assert.deepEqual(drawIds(reordered), ['a', 'no-rect', 'c'], 'rectless item blocks regrouping across it');
  assert.equal(reordered.stats.batches, 3);

  // Hostile rect getter: the paint-rect probe itself fails closed to a pin (no throw from
  // tryEntryPaintRect), and the canonical-key path surfaces a TypeError instead of leaking
  // the raw getter error.
  const hostile = mk({ id: 'h', slotId: 4, orderPath: [3], textureSet: [1, 0] });
  Object.defineProperty(hostile, 'rect', {
    enumerable: true,
    get() { throw new Error('hostile getter'); },
  });
  assert.throws(
    () => buildDrawPlan([hostile], { reorderNonOverlapping: true, cullZeroArea: true }),
    TypeError,
  );
  assert.throws(() => canonicalizeStyleState(hostile), TypeError);
});

test('M914 cullZeroArea drops only provable zero-area non-barrier items', () => {
  const items = [
    mk({ id: 'ok', slotId: 1, orderPath: [0], rect: [0, 0, 10, 10] }),
    mk({ id: 'flat', slotId: 2, orderPath: [1], rect: [0, 0, 0, 10] }),
    mk({ id: 'line', slotId: 3, orderPath: [2], rect: [0, 0, 10, 0] }),
    mk({ id: 'no-rect', slotId: 4, orderPath: [3] }),
    { id: 'bd', orderPath: [4], barrier: 'backdrop', rect: [0, 0, 0, 0] },
  ];
  const plain = buildDrawPlan(items);
  assert.equal(plain.stats.instanceCount, 4);
  assert.equal(plain.culledZeroAreaCount, 0);
  const culled = buildDrawPlan(items, { cullZeroArea: true });
  assert.deepEqual(drawIds(culled), ['ok', 'no-rect']);
  assert.equal(culled.culledZeroAreaCount, 2);
  assert.equal(culled.stats.instanceCount, 2);
  assert.ok(culled.commands.some((cmd) => cmd.kind === 'barrier' && cmd.barrierKind === 'backdrop'), 'barrier passes through');
});

test('M914 visibility clipAware culls clip-empty and zero-area items, keeps overflow painters', () => {
  const clipEmpty = { id: 'clip-empty', slotId: 1, rect: [0, 0, 100, 100], clipRect: [200, 200, 10, 10] };
  const clipPartial = { id: 'clip-partial', slotId: 2, rect: [0, 0, 100, 100], clipRect: [50, 0, 100, 100] };
  const flat = { id: 'flat', slotId: 3, rect: [10, 10, 0, 10] };
  const spill = { id: 'spill', slotId: 4, rect: [10, 10, 0, 10], paintOutsideRect: true };
  const noRect = { id: 'no-rect', slotId: 5 };
  const chainClipped = {
    id: 'chain-clipped', slotId: 6, rect: [0, 0, 50, 50],
    clipChain: [{ rect: [500, 500, 10, 10] }],
  };
  const items = [clipEmpty, clipPartial, flat, spill, noRect, chainClipped];
  const plain = cullItemsByViewport(items, { width: 100, height: 100 }, { cullMargin: 0 });
  assert.deepEqual(plain.visible.map((i) => i.id), ['clip-empty', 'clip-partial', 'flat', 'spill', 'no-rect', 'chain-clipped']);
  assert.equal(plain.zeroAreaCount, 0);

  const aware = cullItemsByViewport(items, { width: 100, height: 100 }, { cullMargin: 0, clipAware: true });
  assert.deepEqual(aware.visible.map((i) => i.id), ['clip-partial', 'spill', 'no-rect']);
  assert.deepEqual(aware.culled.map((e) => e.id), ['clip-empty', 'flat', 'chain-clipped']);
  assert.deepEqual(aware.culled.map((e) => e.reason), ['zero-area', 'zero-area', 'zero-area']);
  assert.deepEqual(aware.culledSlotIds, [1, 3, 6]);
  assert.equal(aware.zeroAreaCount, 3);
  assert.equal(aware.clipAware, true);
});

test('M914 1000-item synthetic UI scene reduces batches under reorder with pixel equivalence', () => {
  const items = [];
  for (let i = 0; i < 1000; i += 1) {
    const col = i % 10;
    const row = Math.floor(i / 10);
    const key = i % 2 === 0 ? [1, 0] : [2, 0];
    items.push(mk({
      id: `cell-${i}`,
      slotId: i + 1,
      orderPath: [i],
      textureSet: key,
      rect: [col * 12, row * 12, 10, 10],
      color: i % 2 === 0 ? [255, 0, 0, 255] : [0, 0, 255, 255],
    }));
  }
  const plain = buildDrawPlan(items);
  assert.equal(plain.stats.batches, 1000);
  const reordered = buildDrawPlan(items, { reorderNonOverlapping: true });
  assert.equal(reordered.stats.batches, 2);
  assert.equal(reordered.stats.instanceCount, 1000);
  assert.deepEqual(oraclePaint(reordered, 120, 1200), oraclePaint(plain, 120, 1200));
  // Permutation of the input must not change the reordered plan's draw order.
  const shuffled = items.slice().reverse();
  const reordered2 = buildDrawPlan(shuffled, { reorderNonOverlapping: true });
  assert.deepEqual(planItemIds(reordered2), planItemIds(reordered));
});

test('M914 reorder is off by default and preserves exact order invariants', () => {
  const items = [
    mk({ id: 'a', slotId: 1, orderPath: [0], textureSet: [1, 0], rect: [0, 0, 10, 10] }),
    mk({ id: 'b', slotId: 2, orderPath: [1], textureSet: [2, 0], rect: [50, 0, 10, 10] }),
    mk({ id: 'c', slotId: 3, orderPath: [2], textureSet: [1, 0], rect: [100, 0, 10, 10] }),
  ];
  const plain = buildDrawPlan(items);
  assert.deepEqual(drawIds(plain), ['a', 'b', 'c']);
  assert.equal(plain.stats.batches, 3);
  assert.equal(plain.culledZeroAreaCount, 0);
});
