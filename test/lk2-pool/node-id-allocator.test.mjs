import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_NODE_ID,
  NodeIdAllocator,
  NodeIdRangeExhaustedError,
  ROOT_SENTINEL,
  StaleBlockError,
  VARINT_SLOT_BYTES,
  createNodeIdAllocator,
  patchNodeIds,
  writeNodeIdsSlot,
} from '../../src/lk2-pool/node-id-allocator.mjs';
import { ByteWriter, encodeVarint5, readVarint5, writeVarint5At } from '../../src/ir/bytes.mjs';
import { buildDeltaInsertTemplate } from '../../src/lk2/frame.mjs';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function assertBlocksConsistent(allocator, live, alignTo) {
  const sorted = live.slice().sort((x, y) => x.baseId - y.baseId);
  for (let i = 0; i < sorted.length; i += 1) {
    const block = sorted[i];
    assert.equal(block.baseId % alignTo, 0, `baseId ${block.baseId} aligned to ${alignTo}`);
    assert.ok(block.baseId >= 1);
    assert.ok(block.baseId + block.span - 1 < ROOT_SENTINEL);
    if (i > 0) {
      const prev = sorted[i - 1];
      assert.ok(prev.baseId + prev.span <= block.baseId, `block ${prev.baseId}+${prev.span} overlaps ${block.baseId}`);
    }
    for (let local = 0; local < block.nodeCount; local += 1) {
      assert.equal(allocator.owns(block.ownerId, block.baseId + local), true);
    }
  }
  assert.equal(allocator.activeBlockCount, sorted.length);
}

test('allocateBlock / freeBlock produce disjoint aligned intervals and merge adjacent free ranges back to full capacity', () => {
  const allocator = createNodeIdAllocator({ alignTo: 256 });
  const a = allocator.allocateBlock('a', 10);
  const b = allocator.allocateBlock('b', 300);
  const c = allocator.allocateBlock('c', 1);

  assert.equal(a.baseId, 256);
  assert.equal(a.span, 256);
  assert.equal(b.baseId, 512);
  assert.equal(b.span, 512);
  assert.equal(c.baseId, 1024);
  assert.equal(c.span, 256);

  assertBlocksConsistent(allocator, [a, b, c], 256);
  assert.equal(allocator.owns('a', b.baseId), false, 'b.baseId belongs to b, not a');
  assert.equal(allocator.owns('b', a.baseId), false);

  allocator.freeBlock('b', b.baseId);
  allocator.freeBlock('a', a.baseId);
  allocator.freeBlock('c', c.baseId);
  assert.equal(allocator.freeRangeCount, 1, 'adjacent free intervals merged into one contiguous range');
  assert.deepEqual(allocator.freeRanges(), [{ start: 256, end: MAX_NODE_ID + 1 }]);

  const d = allocator.allocateBlock('d', 4096);
  assert.equal(d.baseId, 256, 'coalesced low region reused from front');
});

test('random 10,000 allocate/free operations preserve non-overlap, alignment, merge coalescence and bounded high-water', () => {
  const alignTo = 64;
  const allocator = createNodeIdAllocator({ alignTo, maxNodeId: 60000 });
  const rand = mulberry32(0x20261224);
  const live = [];
  let ops = 0;
  let exhaustedHits = 0;

  for (; ops < 10000; ops += 1) {
    if (live.length > 0 && (live.length >= 120 || rand() < 0.45)) {
      const pickIndex = Math.floor(rand() * live.length);
      const block = live[pickIndex];
      allocator.freeBlock(block.ownerId, block.baseId);
      live.splice(pickIndex, 1);
    } else {
      const nodeCount = 1 + Math.floor(rand() * 900);
      try {
        const block = allocator.allocateBlock(`owner-${Math.floor(rand() * 50)}`, nodeCount);
        live.push(block);
      } catch (error) {
        assert.ok(error instanceof NodeIdRangeExhaustedError, `unexpected error: ${error}`);
        assert.equal(error.code, 'NODE_ID_RANGE_EXHAUSTED');
        exhaustedHits += 1;
      }
    }
    if (ops % 100 === 0) assertBlocksConsistent(allocator, live, alignTo);
  }
  assertBlocksConsistent(allocator, live, alignTo);
  assert.ok(exhaustedHits > 0, 'bounded namespace exercised explicit exhaustion path');

  for (const block of live) allocator.freeBlock(block.ownerId, block.baseId);
  assert.equal(allocator.activeBlockCount, 0);
  assert.equal(allocator.freeRangeCount, 1, 'after freeing everything, all free holes coalesce into one interval');
  const freeRange = allocator.freeRanges()[0];
  assert.equal(freeRange.start, 64);
  assert.equal(freeRange.end, 60001);
});

test('4KB and 64KB boundaries: spans and reserved gaps remain disjoint without overflow into ROOT_SENTINEL', () => {
  const allocator = createNodeIdAllocator({ alignTo: 4096, maxNodeId: MAX_NODE_ID });
  const blocks = [];
  for (let i = 0; i < 40; i += 1) {
    const b = allocator.allocateBlock(`cross-${i}`, 1 + (i % 5000));
    blocks.push(b);
  }
  assertBlocksConsistent(allocator, blocks, 4096);

  const topBase = allocator.allocateBlock('top', 4096, { alignTo: 65536 });
  assert.equal(topBase.baseId % 65536, 0);
  assert.ok(topBase.baseId + topBase.span - 1 < ROOT_SENTINEL);
  blocks.push(topBase);
  assertBlocksConsistent(allocator, blocks, 4096);

  const tail = allocator.allocateBlock('tail', 16, { alignTo: 65536, exactSpan: true });
  assert.equal(tail.baseId % 65536, 0);
  assert.equal(tail.span, 16);
  assert.ok(tail.baseId + tail.span - 1 < ROOT_SENTINEL);
  blocks.push(tail);
  assertBlocksConsistent(allocator, blocks, 4096);

  assert.throws(() => allocator.allocateBlock('overflow', MAX_NODE_ID), NodeIdRangeExhaustedError);
  assert.throws(() => allocator.allocateBlock('huge', MAX_NODE_ID + 1), RangeError);
  assert.throws(() => allocator.allocateBlock('zero', 0), RangeError);
  assert.throws(() => allocator.allocateBlock('neg', -5), RangeError);
  assert.throws(() => allocator.allocateBlock('nan', NaN), RangeError);
  for (const block of blocks) allocator.freeBlock(block.ownerId, block.baseId);
  assert.equal(allocator.freeRangeCount, 1);
});

test('strict freeBlock owner/generation guard rejects stale or foreign free without releasing live block', () => {
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const a = allocator.allocateBlock('tenant-1', 100);
  assert.throws(() => allocator.freeBlock('tenant-2', a.baseId), StaleBlockError);
  assert.throws(() => allocator.freeBlock('tenant-1', a.baseId + 1), StaleBlockError, 'must pass baseId, not an interior nodeId');
  assert.throws(() => allocator.freeBlock('tenant-1', -1), RangeError);
  assert.equal(allocator.owns('tenant-1', a.baseId), true);

  allocator.freeBlock(a);
  const b = allocator.allocateBlock('tenant-2', 100);
  assert.equal(b.baseId, a.baseId, 'address reused by new tenant');
  assert.throws(() => allocator.freeBlock('tenant-1', a.baseId), StaleBlockError, 'old tenant cannot free re-allocated block');
  assert.equal(allocator.owns('tenant-2', b.baseId), true);
});

test('writeNodeIdsSlot produces exact 5-byte non-minimal LEB128 matching writeVarint5At/encodeVarint5 and patchNodeIds', () => {
  const values = [1, 127, 128, 300, 65535, 0x0fffffff, MAX_NODE_ID];
  const buf = new Uint8Array(values.length * 8 + 16).fill(0xee);
  for (let i = 0; i < values.length; i += 1) {
    const offset = i * 8 + 3;
    const ret = writeNodeIdsSlot(buf, offset, values[i]);
    assert.equal(ret, buf);
    assert.deepEqual(buf.subarray(offset, offset + 5), encodeVarint5(values[i]));
    assert.deepEqual(buf.subarray(offset, offset + 5), writeVarint5At(new Uint8Array(5), 0, values[i]).subarray(0, 5));
    assert.equal(readVarint5(buf, offset), values[i]);
    for (let b = 0; b < 4; b += 1) assert.equal(buf[offset + b] & 0x80, 0x80);
    assert.equal(buf[offset + 4] & 0x80, 0x00);
    assert.equal(buf[offset + 4] <= 0x0f, true);
    assert.equal(buf[offset - 1], 0xee, 'preceding byte untouched');
    assert.equal(buf[offset + 5], 0xee, 'following byte untouched');
  }
  assert.throws(() => writeNodeIdsSlot(buf, buf.length - 4, 1), RangeError);
  assert.throws(() => writeNodeIdsSlot(buf, 0, 0x100000000), RangeError);
  assert.equal(VARINT_SLOT_BYTES, 5);

  const tpl = buildDeltaInsertTemplate({
    frameId: 7,
    viewport: { width: 320, height: 240, dpr: 1 },
    treeKey: 'ir:l2:0',
    nodes: [
      { tag: 'div', order: 0, styleId: 1, textRef: 1, parentLocalIndex: null },
      { tag: 'span', order: 0, styleId: 1, textRef: 1, parentLocalIndex: 0 },
    ],
  });

  const refBytes = tpl.bytes.slice();
  const expectedBase = 256;
  patchNodeIds(refBytes, expectedBase, tpl.slots);

  const allocBytes = tpl.bytes.slice();
  const nodeAlloc = createNodeIdAllocator({ alignTo: 256 });
  const base = nodeAlloc.allocateBlock('comp', tpl.slots.length);
  assert.equal(base.baseId, expectedBase);
  writeNodeIdsSlot(allocBytes, tpl.slots[0].nodeIdOffset, base.baseId + tpl.slots[0].localIndex);
  writeNodeIdsSlot(allocBytes, tpl.slots[0].parentIdOffset, ROOT_SENTINEL);
  writeNodeIdsSlot(allocBytes, tpl.slots[1].nodeIdOffset, base.baseId + tpl.slots[1].localIndex);
  writeNodeIdsSlot(allocBytes, tpl.slots[1].parentIdOffset, base.baseId);
  assert.deepEqual(allocBytes, refBytes, 'writeNodeIdsSlot output matches patchNodeIds reference byte-for-byte');
});

test('patchNodeIds accepts blocks allocated from NodeIdAllocator for real LK2 templates', () => {
  const nodeAlloc = createNodeIdAllocator({ alignTo: 256 });
  const tpl = buildDeltaInsertTemplate({
    frameId: 1,
    viewport: { width: 100, height: 100, dpr: 1 },
    treeKey: 'ir:l2:0',
    nodes: [
      { tag: 'div', order: 0, styleId: 1, textRef: 1, parentLocalIndex: null },
      { tag: 'span', order: 0, styleId: 1, textRef: 1, parentLocalIndex: 0 },
    ],
  });
  const block = nodeAlloc.allocateBlock('comp-a', tpl.slots.length);
  const patched = patchNodeIds(tpl.bytes.slice(), block.baseId, tpl.slots);
  const w = new ByteWriter(4);
  w.varint5(block.baseId + 1);
  assert.deepEqual(patched.subarray(tpl.nodeIdOffsets[1], tpl.nodeIdOffsets[1] + 5), w.finish());
  assert.equal(readVarint5(patched, tpl.parentIdOffsets[1]), block.baseId);
});

test('NodeIdAllocator options validate alignment and capacity bounds', () => {
  assert.throws(() => createNodeIdAllocator({ alignTo: 0 }), RangeError);
  assert.throws(() => createNodeIdAllocator({ alignTo: -4 }), RangeError);
  assert.throws(() => createNodeIdAllocator({ alignTo: 1, minBaseId: MAX_NODE_ID, maxNodeId: MAX_NODE_ID - 1 }), RangeError);
  assert.throws(() => createNodeIdAllocator({ minBaseId: 500, maxNodeId: 100 }), RangeError);
  const small = new NodeIdAllocator({ alignTo: 100, maxNodeId: 350 });
  assert.deepEqual(small.freeRanges(), [{ start: 100, end: 351 }]);
  assert.throws(() => small.allocateBlock('a', 10, { alignTo: 150 }), RangeError, 'alignTo override must be a multiple of pool alignTo');
});
