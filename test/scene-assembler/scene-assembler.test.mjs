import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createSceneBuilder,
  NumericClipInterner,
  createNumericClipInterner,
  VEC_OFFSETS,
} from '../../src/scene-assembler/scene-builder.mjs';
import { createUploadTracker, buildUploadBatches } from '../../src/scene-assembler/dirty-upload.mjs';
import { buildDrawPlan, planItemIds } from '../../src/render-plan/order.mjs';
import { buildOrderIb, diffOrderIndex, buildPackedSubmissions } from '../../src/render-plan/order-ib.mjs';

function drawIds(plan) {
  return planItemIds(plan);
}

function drawCommands(plan) {
  return plan.commands.filter((cmd) => cmd.kind !== 'barrier');
}

test('scene-assembler source files are browser-safe (no node:* imports, no eval/new Function, LF only)', () => {
  for (const rel of ['../../src/scene-assembler/scene-builder.mjs', '../../src/scene-assembler/dirty-upload.mjs']) {
    const raw = readFileSync(new URL(rel, import.meta.url), 'utf8');
    const text = raw.replace(/\r\n?/g, '\n');
    assert.equal(raw.includes('\r'), false, `${rel} must use LF line endings`);
    assert.equal(/from\s+['"]node:/.test(text), false, `${rel} must not import node:*`);
    assert.equal(/import\s*\(\s*['"]node:/.test(text), false, `${rel} must not dynamic-import node:*`);
    assert.equal(text.includes('eval('), false, `${rel} must not use eval(`);
    assert.equal(text.includes('new Function'), false, `${rel} must not use new Function`);
  }
});

test('1) ClipInterner interns by numeric content (not array ref), buildDrawPlan merges/splits by clipSetId', () => {
  const interner = createNumericClipInterner();
  assert.equal(interner.internClipSet([]), 0);
  assert.equal(interner.internClipSet(null), 0);

  const chainA1 = [{ rect: [10, 20, 100, 50], radii: 8, flags: 1 }];
  const chainA2 = [{ flags: 1, radii: [8, 8, 8, 8, 8, 8, 8, 8], rect: [10, 20, 100, 50] }];
  const chainB = [{ rect: [10, 20, 100, 50], radii: 8.01, flags: 1 }];

  const idA1 = interner.internClipSet(chainA1);
  const idA2 = interner.internClipSet(chainA2);
  const idB = interner.internClipSet(chainB);
  assert.ok(Number.isInteger(idA1) && idA1 > 0);
  assert.equal(idA1, idA2, 'same numeric content in different array/object instances must share clipSetId');
  assert.notEqual(idB, idA1, '0.01px difference must produce a different clipSetId');
  assert.equal(interner.internClipSet(chainA1), idA1, 'repeat intern is idempotent');

  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('card', [
    { localRect: [0, 0, 80, 20], primitiveKind: 'rect', programFamily: 'vec-a', blendMode: 'straight-alpha', textureSet: 0, subOrder: 0 },
  ]);
  const parentClipsA1 = [{ rect: [0, 0, 300, 300], radii: 12, flags: 1 }];
  const parentClipsA2 = [{ rect: [0, 0, 300, 300], radii: 12, flags: 1 }]; // distinct array ref
  const parentClipsB = [{ rect: [0, 0, 300, 300], radii: 14, flags: 1 }]; // different value

  builder.addComponent({ componentId: 'c1', templateId: 'card', originX: 0, originY: 0, parentClipChain: parentClipsA1 });
  builder.addComponent({ componentId: 'c2', templateId: 'card', originX: 90, originY: 0, parentClipChain: parentClipsA2 });
  builder.addComponent({ componentId: 'c3', templateId: 'card', originX: 180, originY: 0, parentClipChain: parentClipsB });
  builder.addComponent({ componentId: 'c4', templateId: 'card', originX: 270, originY: 0, parentClipChain: [{ rect: [0, 0, 300, 300], radii: 12, flags: 1 }] });

  const frame = builder.commitFrame([0, 0, 800, 600]);
  assert.equal(frame.stats.drawCalls, 3, 'A,A,B,A produces 3 instanced draw commands');
  assert.equal(frame.stats.instancedDrawCalls, 3);
  assert.equal(frame.stats.instanceCount, 4);
  assert.equal(frame.stats.barrierCount, 0);
  assert.deepEqual(frame.stats.culledCount, 0);
  const cmds = drawCommands(frame.plan);
  assert.deepEqual(cmds.map((c) => c.kind), ['instanced', 'instanced', 'instanced']);
  assert.deepEqual(cmds.map((c) => c.count), [2, 1, 1]);
  assert.deepEqual(Array.from(cmds[0].instanceIndices), [0, 1]);
  assert.deepEqual(Array.from(cmds[1].instanceIndices), [2]);
  assert.deepEqual(Array.from(cmds[2].instanceIndices), [3]);
  assert.equal(cmds[0].clipSetId, cmds[2].clipSetId, 'non-adjacent same clipSetId reuses the same id');
  assert.notEqual(cmds[0].clipSetId, cmds[1].clipSetId);

  // Adjacent A,B,A with identical template clip chains merges A1+A2 into count=2, A3+A4 into count=2.
  const builder2 = createSceneBuilder();
  builder2.registerTemplateDrawItems('row', [
    { localRect: [0, 0, 50, 10], primitiveKind: 'rect', programFamily: 'vec-a', subOrder: 0 },
  ]);
  const makeC = (id, ox, clips) => builder2.addComponent({ componentId: id, templateId: 'row', originX: ox, originY: 0, parentClipChain: clips });
  makeC('a1', 0, parentClipsA1);
  makeC('a2', 60, [{ rect: [0, 0, 300, 300], radii: 12, flags: 1 }]);
  makeC('b', 120, parentClipsB);
  makeC('a3', 180, parentClipsA2);
  makeC('a4', 240, parentClipsA1);
  // Note: zIndex all 0 -> compOrder is insertion order [a1, a2, b, a3, a4]; a1+a2 merge (count 2), b (1), a3+a4 merge (count 2).
  const f2 = builder2.commitFrame([0, 0, 800, 600]);
  assert.deepEqual(drawCommands(f2.plan).map((c) => c.count), [2, 1, 2]);

  // Passing clipChain directly to real buildDrawPlan with our interner also works.
  const pDirect = buildDrawPlan([
    { id: 'x1', slotId: 11, orderPath: [0], clipChain: parentClipsA1, programFamily: 'vec-a' },
    { id: 'x2', slotId: 12, orderPath: [1], clipChain: parentClipsA2, programFamily: 'vec-a' },
    { id: 'x3', slotId: 13, orderPath: [2], clipChain: parentClipsB, programFamily: 'vec-a' },
  ], { clipInterner: interner });
  assert.deepEqual(pDirect.commands.map((c) => c.count), [2, 1]);
});

test('2) non-positioned before positioned, negative zClass first within bucket, two components with same batchKey merge with exact count', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('btn', [
    { localRect: [0, 0, 100, 40], primitiveKind: 'rect', programFamily: 'vec-a', blendMode: 'straight-alpha', textureSet: 0, zClass: 'zero', subOrder: 2, isOutOfFlow: false },
    { localRect: [0, 0, 100, 40], primitiveKind: 'rect', programFamily: 'vec-a', blendMode: 'straight-alpha', textureSet: 0, zClass: 'negative', subOrder: 0, isOutOfFlow: false },
    { localRect: [0, 0, 100, 40], primitiveKind: 'rect', programFamily: 'vec-a', blendMode: 'straight-alpha', textureSet: 0, zClass: 'zero', subOrder: 3, isOutOfFlow: true },
    { localRect: [4, 4, 92, 32], primitiveKind: 'rect', programFamily: 'vec-a', blendMode: 'straight-alpha', textureSet: 0, zClass: 'positive', subOrder: 4, isOutOfFlow: true },
  ]);

  builder.addComponent({ componentId: 'b1', templateId: 'btn', originX: 10, originY: 10, zIndex: 0, visible: true });
  builder.addComponent({ componentId: 'b2', templateId: 'btn', originX: 130, originY: 10, zIndex: 0, visible: true });

  const frame = builder.commitFrame([0, 0, 800, 600]);
  assert.equal(drawCommands(frame.plan).length, 1, 'all 8 items share batchKey and have no barrier -> 1 instanced command');
  assert.equal(drawCommands(frame.plan)[0].count, 8);
  assert.equal(frame.stats.drawCalls, 1);
  assert.equal(frame.stats.instancedDrawCalls, 1);
  assert.equal(frame.stats.instanceCount, 8);

  const ids = drawIds(frame.plan);
  assert.deepEqual(ids, [
    'b1::t1', // c1 neg flow
    'b1::t0', // c1 zero flow
    'b2::t1', // c2 neg flow
    'b2::t0', // c2 zero flow
    'b1::t2', // c1 zero positioned
    'b1::t3', // c1 positive positioned
    'b2::t2', // c2 zero positioned
    'b2::t3', // c2 positive positioned
  ], 'non-positioned before positioned, negative zClass first within each bucket');

  // Interleaving a different batchKey between two single-item flow components splits runs: A(2), B(1), A(2).
  const bSplit = createSceneBuilder();
  bSplit.registerTemplateDrawItems('a', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a', textureSet: 0, zClass: 'zero', subOrder: 0 }]);
  bSplit.registerTemplateDrawItems('b', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a', textureSet: 5, zClass: 'zero', subOrder: 0 }]);
  bSplit.addComponent({ componentId: 'a1', templateId: 'a', originX: 0, originY: 0, zIndex: 1 });
  bSplit.addComponent({ componentId: 'a2', templateId: 'a', originX: 20, originY: 0, zIndex: 2 });
  bSplit.addComponent({ componentId: 'b1', templateId: 'b', originX: 10, originY: 0, zIndex: 3 });
  bSplit.addComponent({ componentId: 'a3', templateId: 'a', originX: 30, originY: 0, zIndex: 4 });
  const frame2 = bSplit.commitFrame([0, 0, 800, 600]);
  assert.deepEqual(drawCommands(frame2.plan).map((c) => c.count), [2, 1, 1], 'A(2), B(1), A(1) -> 3 runs, never merge across B');
});

test('3) progress 0.62 -> 0.78 changes only width field byte ranges and dirty-upload merges into few ranges (>90% byte reduction vs pool)', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('progressCard', [
    { localRect: [0, 0, 300, 20], primitiveKind: 'rect', programFamily: 'vec-a', subOrder: 0 }, // track (static)
    {
      localRect: [2, 2, 296, 16],
      primitiveKind: 'rect',
      programFamily: 'vec-a',
      subOrder: 1,
      fieldBindings: [
        { slotName: 'fillColor', kind: 'color', fieldByteOffset: VEC_OFFSETS.COLOR },
        { slotName: 'progress', kind: 'progressWidth', fieldByteOffset: VEC_OFFSETS.RECT + 8, trackWidth: 296 },
      ],
    },
  ]);

  // Add many components so the pool is sizable.
  for (let i = 0; i < 20; i += 1) {
    builder.addComponent({ componentId: `p${i}`, templateId: 'progressCard', originX: i * 320, originY: 10, visible: true });
  }
  builder.commitFrame([0, 0, 8000, 100]);
  builder.consumeUploads(); // clear initial dirty state

  // Only update component p0's progress from default (0.62 via initialSlots? Set initial 0.62 first and consume, then 0.78).
  builder.updateSlot('p0', 'progress', 0.62);
  builder.commitFrame([0, 0, 8000, 100]);
  builder.consumeUploads();

  const res = builder.updateSlot('p0', 'progress', 0.78);
  assert.equal(res.changed, true);
  builder.commitFrame([0, 0, 8000, 100]);

  const dirtyMap = builder.uploadTracker.getDirtyRangesBySlot();
  assert.deepEqual(Array.from(dirtyMap.keys()), [1], 'only the bound fill slot (slot 1) is dirty, track slot 0 is untouched');
  assert.deepEqual(dirtyMap.get(1), [[VEC_OFFSETS.RECT + 8, VEC_OFFSETS.RECT + 12]], 'only x1 (width right edge) 4 bytes are dirty');

  const uploads = builder.consumeUploads();
  assert.equal(uploads.length, 1, 'single field change produces exactly 1 upload batch');
  assert.deepEqual(uploads[0], { slotStart: 1, slotCount: 1, byteOffset: VEC_OFFSETS.RECT + 8, byteLength: 4 });
  const poolBytes = builder.getPoolByteLength();
  assert.ok(uploads.stats.uploadBytes < poolBytes * 0.1, `upload ${uploads.stats.uploadBytes} must be >90% smaller than pool ${poolBytes}`);
  assert.ok(uploads.stats.poolReductionRatio > 0.9);

  // Verify the packed-pool byte at that offset matches x0 + trackWidth * 0.78.
  const poolBytesView = builder.getPoolBytes();
  const slotBaseInPool = uploads[0].slotStart * builder._poolSpan() + uploads[0].byteOffset;
  const f32 = new Float32Array(poolBytesView.buffer, slotBaseInPool, 1)[0];
  assert.ok(Math.abs(f32 - (2 + 296 * 0.78)) < 1e-4, `V_RECT.x1 reflects progress width, got ${f32}`);

  // Also verify item passed to buildDrawPlan carries expected geometry and progress works via origin/rect.
  const frame = builder.commitFrame([0, 0, 8000, 100]);
  const fillItem = frame.plan.commands.flatMap((c) => c.items || []).find((it) => it.componentId === 'p0' && it.templateIndex === 1);
  assert.ok(fillItem);
});

test('4) unchanged string/number values produce no dirty ranges; second consumeUploads() returns []', () => {
  const tracker = createUploadTracker(208);
  tracker.markInstanceFieldDirty(3, VEC_OFFSETS.COLOR, 4);
  tracker.markInstanceFieldDirty(3, VEC_OFFSETS.COLOR + 4, 4);
  tracker.markInstanceFieldDirty(3, VEC_OFFSETS.COLOR + 8, 4);
  tracker.markInstanceFieldDirty(3, VEC_OFFSETS.COLOR + 12, 4);
  const first = tracker.consumeUploads();
  assert.equal(first.length, 1, '4 channel writes merge into one 16B vec4 upload');
  assert.deepEqual(first[0], { slotStart: 3, slotCount: 1, byteOffset: VEC_OFFSETS.COLOR, byteLength: 16 });
  assert.deepEqual(tracker.consumeUploads(), [], 'second consumeUploads() returns empty array');

  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('labelCard', [
    {
      localRect: [0, 0, 120, 30],
      primitiveKind: 'rect',
      programFamily: 'vec-a',
      fieldBindings: [
        { slotName: 'text', kind: 'textWidth', fieldByteOffset: VEC_OFFSETS.RECT + 8 },
        { slotName: 'count', kind: 'gradientRow', fieldByteOffset: VEC_OFFSETS.PARAM_ROW },
      ],
    },
  ]);
  builder.addComponent({ componentId: 'lc', templateId: 'labelCard', originX: 0, originY: 0 });
  builder.commitFrame([0, 0, 800, 600]);
  builder.consumeUploads();

  builder.updateSlot('lc', 'text', 42);
  builder.updateSlot('lc', 'count', 7);
  builder.commitFrame([0, 0, 800, 600]);
  const u1 = builder.consumeUploads();
  assert.ok(u1.length >= 1);
  assert.deepEqual(builder.consumeUploads(), []);

  const rStrSame = builder.updateSlot('lc', 'text', 42);
  const rNumSame = builder.updateSlot('lc', 'count', 7);
  assert.equal(rStrSame.changed, false);
  assert.equal(rNumSame.changed, false);
  assert.equal(builder.uploadTracker.hasDirty, false, 'same-value writes produce zero dirty ranges');
  assert.deepEqual(builder.consumeUploads(), []);

  // Arrays/objects with equal contents are also short-circuited.
  builder.updateSlot('lc', 'rectArr', [1, 2, 3, 4]);
  builder.consumeUploads();
  builder.updateSlot('lc', 'rectArr', [1, 2, 3, 4]);
  assert.deepEqual(builder.consumeUploads(), []);
});

test('4b) origin-only G0 translation marks only translation bytes (offset 32, 8B) and multi-slot fields merge into contiguous upload batches', () => {
  const tracker = createUploadTracker(208, { maxMergeGapBytes: 64 });
  tracker.markOriginDirty(0);
  tracker.markOriginDirty(1);
  tracker.markOriginDirty(2);
  const originBatches = tracker.consumeUploads();
  assert.equal(originBatches.length, 1, '3 contiguous slots with identical 8B origin span merge into 1 batch');
  assert.deepEqual(originBatches[0], { slotStart: 0, slotCount: 3, byteOffset: 32, byteLength: 8 });
  assert.equal(originBatches[0].byteLength, 8, 'origin dirty span is only C_x/C_y 8B, not 208B stride');

  // Two fields separated by gap <= 64 merge into one upload, reporting saved bytes vs slots.
  tracker.markInstanceFieldDirty(4, 0, 16);
  tracker.markInstanceFieldDirty(4, 48, 16); // gap = 32B <= 64B -> merges
  const mergedGap = tracker.consumeUploads();
  assert.equal(mergedGap.length, 1);
  assert.deepEqual(mergedGap[0], { slotStart: 4, slotCount: 1, byteOffset: 0, byteLength: 64 });
  assert.ok(mergedGap.stats.savedBytes > 0, 'savedBytes vs full touched slot bytes reported');
  assert.ok(mergedGap.stats.mergeGapExtraBytes === 64 - 32);

  // With maxMergeGapBytes = 0, only adjacent/overlapping ranges merge.
  const strict = createUploadTracker(208, { maxMergeGapBytes: 0 });
  strict.markInstanceFieldDirty(1, 0, 16);
  strict.markInstanceFieldDirty(1, 48, 16);
  assert.equal(strict.consumeUploads().length, 2);

  // End-to-end G0 translation via builder.setOrigin marks only C_x/C_y (8B) per translated slot.
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('box', [
    { localRect: [0, 0, 30, 30], programFamily: 'vec-a' },
    { localRect: [5, 5, 20, 20], programFamily: 'vec-a' },
  ]);
  builder.addComponent({ componentId: 'm1', templateId: 'box', originX: 10, originY: 20 });
  builder.addComponent({ componentId: 'm2', templateId: 'box', originX: 50, originY: 20 });
  builder.commitFrame([0, 0, 800, 600]);
  builder.consumeUploads();
  builder.setOrigin('m1', 25, 40);
  builder.commitFrame([0, 0, 800, 600]);
  const g0Uploads = builder.consumeUploads();
  assert.equal(g0Uploads.length, 1);
  assert.deepEqual(g0Uploads[0], { slotStart: 0, slotCount: 2, byteOffset: 32, byteLength: 8 });
});

test('5) visibility:false and alpha=0 omit items from draw plan but preserve instanceSlot; visible=true restores exact position', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('unit', [
    {
      localRect: [0, 0, 40, 40],
      primitiveKind: 'rect',
      programFamily: 'vec-a',
      subOrder: 0,
      fieldBindings: [
        { slotName: 'visibleFlag', kind: 'visibility', fieldByteOffset: null },
        { slotName: 'tint', kind: 'color', fieldByteOffset: VEC_OFFSETS.COLOR },
      ],
    },
  ]);

  builder.addComponent({ componentId: 'cA', templateId: 'unit', originX: 0, originY: 0, visible: true });
  builder.addComponent({ componentId: 'cB', templateId: 'unit', originX: 50, originY: 0, visible: true });
  builder.addComponent({ componentId: 'cC', templateId: 'unit', originX: 100, originY: 0, visible: true });

  const f0 = builder.commitFrame([0, 0, 800, 600]);
  const slotA = builder.getInstanceSlot('cA');
  const slotB = builder.getInstanceSlot('cB');
  const slotC = builder.getInstanceSlot('cC');
  assert.notEqual(slotA, slotB);
  assert.deepEqual(Array.from(f0.orderIndex), [slotA, slotB, slotC]);
  assert.equal(f0.stats.instanceCount, 3);

  // Component-level visible:false
  builder.updateComponent('cB', { visible: false });
  const f1 = builder.commitFrame([0, 0, 800, 600]);
  assert.deepEqual(drawIds(f1.plan), ['cA::t0', 'cC::t0']);
  assert.deepEqual(Array.from(f1.orderIndex), [slotA, slotC]);
  assert.equal(f1.stats.hiddenCount, 1, 'hidden item passed to buildDrawPlan with visible:false is counted in hiddenCount');
  assert.equal(f1.stats.instanceCount, 2);
  assert.equal(f1.stats.culledCount, 1, 'culledCount matches visibility.mjs convention (hidden + outside-viewport)');
  assert.equal(f1.stats.culledOutsideViewportCount, 0);
  assert.equal(builder.getInstanceSlot('cB'), slotB, 'instanceSlot identity unchanged while hidden');
  assert.ok(f1.slotByteRanges.has(slotB), 'hidden slot still has an entry in slotByteRanges');

  // Re-enable -> back to exact position in orderIndex.
  builder.updateComponent('cB', { visible: true });
  const f2 = builder.commitFrame([0, 0, 800, 600]);
  assert.deepEqual(Array.from(f2.orderIndex), [slotA, slotB, slotC]);
  assert.deepEqual(drawIds(f2.plan), ['cA::t0', 'cB::t0', 'cC::t0']);

  // Slot-level visibility binding false hides the bound item without removing slot.
  builder.updateSlot('cB', 'visibleFlag', false);
  const f3 = builder.commitFrame([0, 0, 800, 600]);
  assert.deepEqual(drawIds(f3.plan), ['cA::t0', 'cC::t0']);
  assert.equal(builder.getInstanceSlot('cB'), slotB);

  builder.updateSlot('cB', 'visibleFlag', true);
  assert.deepEqual(Array.from(builder.commitFrame([0, 0, 800, 600]).orderIndex), [slotA, slotB, slotC]);

  // alpha=0 color slot hides emission, alpha=1 restores.
  builder.updateSlot('cB', 'tint', [1, 0, 0, 0]);
  const f4 = builder.commitFrame([0, 0, 800, 600]);
  assert.deepEqual(drawIds(f4.plan), ['cA::t0', 'cC::t0']);
  builder.updateSlot('cB', 'tint', [1, 0, 0, 1]);
  assert.deepEqual(Array.from(builder.commitFrame([0, 0, 800, 600]).orderIndex), [slotA, slotB, slotC]);

  // Out-of-viewport items are culled with culledCount > 0 and keep their instanceSlot.
  builder.updateComponent('cC', { originX: 5000 });
  const f5 = builder.commitFrame([0, 0, 800, 600]);
  assert.equal(f5.stats.culledOutsideViewportCount, 1);
  assert.equal(f5.stats.culledCount, 1);
  assert.deepEqual(Array.from(f5.orderIndex), [slotA, slotB]);
  assert.equal(builder.getInstanceSlot('cC'), slotC);
});

test('6) orderIndex from buildOrderIb / commitFrame changes under zIndex reorder and diffOrderIndex reports exact changed intervals', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('chip', [
    { localRect: [0, 0, 20, 20], primitiveKind: 'rect', programFamily: 'vec-a', subOrder: 0 },
  ]);
  builder.addComponent({ componentId: 'c0', templateId: 'chip', originX: 0, originY: 0, zIndex: 1 });
  builder.addComponent({ componentId: 'c1', templateId: 'chip', originX: 30, originY: 0, zIndex: 2 });
  builder.addComponent({ componentId: 'c2', templateId: 'chip', originX: 60, originY: 0, zIndex: 3 });
  builder.addComponent({ componentId: 'c3', templateId: 'chip', originX: 90, originY: 0, zIndex: 4 });

  const f1 = builder.commitFrame([0, 0, 800, 600]);
  const prevOrder = new Uint32Array(f1.orderIndex);
  assert.deepEqual(Array.from(prevOrder), [0, 1, 2, 3]);

  // Change c0 zIndex from 1 -> 5: order becomes c1(z2), c2(z3), c3(z4), c0(z5) -> [1,2,3,0].
  builder.updateComponent('c0', { zIndex: 5 });
  const f2 = builder.commitFrame([0, 0, 800, 600]);
  assert.deepEqual(Array.from(f2.orderIndex), [1, 2, 3, 0]);

  const diffs = diffOrderIndex(prevOrder, f2.orderIndex);
  assert.deepEqual(diffs, [{ start: 0, end: 4, byteStart: 0, byteEnd: 16 }]);

  // Swap adjacent components with non-contiguous separated positions: c1 (z2 -> 10) -> order [2,3,0,1]
  // Two separated changed windows: [2,3,0,1] vs prev [1,2,3,0] all differ; craft minimal single-window change:
  // [0,1,2,3] -> [0,3,2,1] gives one contiguous window [1,4).
  const orderA = new Uint32Array([0, 1, 2, 3]);
  const orderB = new Uint32Array([0, 3, 2, 1]);
  assert.deepEqual(diffOrderIndex(orderA, orderB), [
    { start: 1, end: 2, byteStart: 4, byteEnd: 8 },
    { start: 3, end: 4, byteStart: 12, byteEnd: 16 },
  ]);
  assert.deepEqual(diffOrderIndex(orderA, new Uint32Array([0, 3, 1, 2])), [
    { start: 1, end: 4, byteStart: 4, byteEnd: 16 },
  ]);

  // Verify pure order-ib path directly with real buildOrderIb(plan) driven by zIndex changes.
  const planA = buildDrawPlan([
    { id: 'a', slotId: 10, orderPath: [0], positioned: true, zIndex: 1, programFamily: 'vec-a' },
    { id: 'b', slotId: 11, orderPath: [1], positioned: true, zIndex: 2, programFamily: 'vec-a' },
    { id: 'c', slotId: 12, orderPath: [2], positioned: true, zIndex: 3, programFamily: 'vec-a' },
  ]);
  const planB = buildDrawPlan([
    { id: 'a', slotId: 10, orderPath: [0], positioned: true, zIndex: 1, programFamily: 'vec-a' },
    { id: 'b', slotId: 11, orderPath: [1], positioned: true, zIndex: 2, programFamily: 'vec-a' },
    { id: 'c', slotId: 12, orderPath: [2], positioned: true, zIndex: 0, programFamily: 'vec-a' },
  ]);
  const ibA = buildOrderIb(planA);
  const ibB = buildOrderIb(planB);
  assert.deepEqual(Array.from(ibA.orderIndex), [10, 11, 12]);
  assert.deepEqual(Array.from(ibB.orderIndex), [12, 10, 11]);
  assert.deepEqual(diffOrderIndex(ibA.orderIndex, ibB.orderIndex), [{ start: 0, end: 3, byteStart: 0, byteEnd: 12 }]);
  assert.deepEqual(diffOrderIndex(f2.orderIndex, f2.orderIndex), []);

  // buildPackedSubmissions consumes slotByteRanges (slotRange tuples) cleanly for visible slots.
  const subs = buildPackedSubmissions(f2.ib, [{ slotId: 1, ranges: [[0, 16]] }]);
  assert.equal(subs.length, 1);
  assert.equal(subs[0].byteLength, 16);
});

test('extra integration: opacityGroupId/passIsland/renderGroupChain produce barriers via real buildDrawPlan and stats.barrierCount reflects them', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('panel', [
    { localRect: [0, 0, 60, 60], primitiveKind: 'rect', programFamily: 'vec-a', subOrder: 0, opacityGroupId: 7 },
  ]);
  builder.addComponent({ componentId: 'p1', templateId: 'panel', originX: 0, originY: 0 });
  const frame = builder.commitFrame([0, 0, 800, 600]);
  assert.equal(frame.stats.barrierCount, 2, 'opacity pass island emits open+close barriers');
  assert.equal(frame.plan.barrierCount, 2);
  assert.equal(frame.stats.drawCalls, 1);
});

test('extra validation: invalid inputs throw deterministic errors without side effects', () => {
  const interner = new NumericClipInterner();
  assert.throws(() => interner.internClipSet([{ rect: [0, 0, NaN, 10] }]), RangeError);

  const builder = createSceneBuilder();
  assert.throws(() => builder.addComponent({ componentId: 'x', templateId: 'missing' }), /not registered/);
  builder.registerTemplateDrawItems('t', [{
    localRect: [0, 0, 10, 10],
    fieldBindings: [{ slotName: 'prog', kind: 'progressWidth', fieldByteOffset: VEC_OFFSETS.RECT + 8 }],
  }]);
  builder.addComponent({ componentId: 'x', templateId: 't' });
  assert.throws(() => builder.addComponent({ componentId: 'x', templateId: 't' }), /duplicate componentId/);
  assert.throws(() => builder.updateSlot('unknown', 'a', 1), /unknown componentId/);
  assert.throws(() => builder.updateSlot('x', 'prog', Number.NaN), RangeError);

  // Build-upload-batches pure function handles Map and plain objects equally.
  const bMap = buildUploadBatches(new Map([[2, [[0, 4], [4, 16]]]]));
  const bObj = buildUploadBatches({ 2: [[0, 16]] });
  assert.deepEqual(Array.from(bMap), Array.from(bObj));
});
