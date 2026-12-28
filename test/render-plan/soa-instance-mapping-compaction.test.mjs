// Mapping-compaction coverage for render-plan/soa/instance-mapping.mjs:
// sequential vs sparse/non-sequential row ids, row<->slot inverse consistency,
// capacity growth preserving existing slot assignment, and deterministic reset.
// Pure Node only (no Chrome). Helpers are self-contained in this file.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  resolveSoaMapping,
  writeSoaBoxesToInstancePool,
  buildPoolByteRangesFromSlotRanges,
} from '../../src/render-plan/soa/instance-mapping.mjs';

// Synthetic boxesSoA source with sparse, non-sequential nodeIds (100, 107, 114, ...)
// and per-row x = (i+1)*10 so pool bytes reveal exactly which row landed in a slot.
function makeSoa(rows) {
  const count = rows.length;
  const soa = {
    boxCount: count,
    nodeKeys: rows.map((r) => r.nodeKey),
    nodeIds: rows.map((r, i) => (r.nodeId !== undefined ? r.nodeId : 100 + i * 7)),
    x: rows.map((r, i) => (r.x !== undefined ? r.x : (i + 1) * 10)),
    y: rows.map(() => 0),
    w: rows.map(() => 10),
    h: rows.map(() => 10),
    contentX: rows.map(() => 0),
    contentY: rows.map(() => 0),
    contentW: rows.map(() => 10),
    contentH: rows.map(() => 10),
    baselineY: rows.map(() => 0),
    flags: rows.map(() => 0),
    lineCount: rows.map(() => 1),
  };
  return soa;
}

function rowsOf(keys) {
  return keys.map((nodeKey) => ({ nodeKey }));
}

function entryByKey(resolved, nodeKey) {
  return resolved.entries.find((e) => e.nodeKey === nodeKey);
}

test('sequential mapping: rows 0..N-1 auto-claim slots 0..N-1 with matching slotIds', () => {
  const keys = ['a', 'b', 'c', 'd', 'e'];
  const resolved = resolveSoaMapping(makeSoa(rowsOf(keys)), null);
  assert.equal(resolved.entries.length, 5);
  assert.equal(resolved.unmappedCount, 0);
  assert.equal(resolved.overflowCount, 0);
  keys.forEach((key, i) => {
    const e = entryByKey(resolved, key);
    assert.equal(e.soaIndex, i, `${key} keeps its row index`);
    assert.equal(e.slotIndexInPool, i);
    assert.equal(e.slotId, i);
    assert.equal(e.overflow, false);
  });
});

test('non-sequential row ids: nodeIds 100/107/114 resolve by key and by numeric id, not by row position', () => {
  const soa = makeSoa(rowsOf(['a', 'b', 'c']));
  assert.deepEqual(soa.nodeIds, [100, 107, 114]);
  // By nodeKey with sparse explicit slots.
  const byKey = resolveSoaMapping(soa, { a: { instanceSlot: 5 }, c: { instanceSlot: 2 }, b: {} });
  assert.equal(entryByKey(byKey, 'a').slotIndexInPool, 5);
  assert.equal(entryByKey(byKey, 'c').slotIndexInPool, 2);
  assert.equal(entryByKey(byKey, 'b').slotIndexInPool, 0, 'auto claim starts at first free slot 0');
  assert.deepEqual(byKey.reservedSlots, [2, 5]);
  // By numeric nodeId through a Map (sparse ids must match the rows carrying them).
  const byId = resolveSoaMapping(soa, new Map([[114, { instanceSlot: 6 }], [100, { instanceSlot: 1 }]]), { mapUnmapped: true });
  assert.equal(entryByKey(byId, 'a').slotIndexInPool, 1);
  assert.equal(entryByKey(byId, 'c').slotIndexInPool, 6);
  assert.equal(entryByKey(byId, 'b').slotIndexInPool, 0);
  // Object mapping keyed by the string form of a sparse nodeId.
  const byIdObj = resolveSoaMapping(soa, { 107: { instanceSlot: 4 } }, { mapUnmapped: true });
  assert.equal(entryByKey(byIdObj, 'b').slotIndexInPool, 4);
});

test('round-trip inverse: slot->row and row->slot agree, and pool bytes carry the owning row', () => {
  const keys = ['a', 'b', 'c', 'd'];
  const mapping = { a: { instanceSlot: 3 }, b: {}, c: { instanceSlot: 1 }, d: {} };
  const resolved = resolveSoaMapping(makeSoa(rowsOf(keys)), mapping);
  // Row -> slot.
  const slotByKey = new Map(resolved.entries.map((e) => [e.nodeKey, e.slotIndexInPool]));
  assert.equal(new Set(slotByKey.values()).size, keys.length, 'no two rows share a pool slot');
  // Slot -> row must invert exactly.
  const rowBySlot = new Map(resolved.entries.map((e) => [e.slotIndexInPool, e.nodeKey]));
  for (const [key, slot] of slotByKey) {
    assert.equal(rowBySlot.get(slot), key, `slot ${slot} inverts back to ${key}`);
  }
  // Pool bytes: slot s holds the rect of the row that owns s (x = (rowIndex+1)*10).
  const write = writeSoaBoxesToInstancePool(makeSoa(rowsOf(keys)), mapping, { capacitySlots: 6, slotSpan: 256 });
  assert.equal(new Set(write.slotMap.values()).size, keys.length);
  for (const [key, slot] of write.slotMap) {
    assert.equal(write.slotToNodeKey.get(slot), key);
    const rowIndex = keys.indexOf(key);
    assert.equal(write.poolF32[(slot * 256) / 4], (rowIndex + 1) * 10, `slot ${slot} bytes belong to ${key}`);
  }
  // Byte-range addressing inverts the same way: slot 2 range starts at byte 512.
  assert.deepEqual(
    buildPoolByteRangesFromSlotRanges(new Map([[2, [[0, 16]]]]), { slotSpan: 256 }),
    [[512, 528]],
  );
});

test('explicit conflicts resolve per-row: duplicate keys and duplicate slots never alias', () => {
  // Two rows carrying the same nodeKey get distinct auto slots (mapping covers both keys here,
  // since a non-null mapping with mapUnmapped off skips unmapped rows entirely).
  const dupAuto = resolveSoaMapping(makeSoa(rowsOf(['a', 'a', 'b'])), { a: {}, b: {} });
  assert.deepEqual(dupAuto.entries.map((e) => e.slotIndexInPool), [0, 1, 2]);
  assert.deepEqual(dupAuto.entries.map((e) => e.slotId), [0, 1, 2]);
  // Same explicit slot requested twice: first row (in row order) keeps it, second is reassigned.
  const dupExplicit = resolveSoaMapping(
    makeSoa(rowsOf(['a', 'b'])),
    { a: { instanceSlot: 0 }, b: { instanceSlot: 0 } },
  );
  assert.equal(entryByKey(dupExplicit, 'a').slotIndexInPool, 0);
  assert.equal(entryByKey(dupExplicit, 'b').slotIndexInPool, 1);
  assert.deepEqual(dupExplicit.slotReassignments, [{ nodeKey: 'b', fromSlot: 0, toSlot: 1, reason: 'slot-conflict' }]);
  // A later explicit slot is reserved before earlier auto claims, so auto rows skip over it.
  const later = makeSoa([
    { nodeKey: 'b0', x: 10 }, { nodeKey: 'b1', x: 20 }, { nodeKey: 'b2', x: 30 }, { nodeKey: 'b3', x: 40 }, { nodeKey: 'a3', x: 99 },
  ]);
  const write = writeSoaBoxesToInstancePool(later, { b0: {}, b1: {}, b2: {}, b3: {}, a3: 3 }, { capacitySlots: 8, slotSpan: 256 });
  assert.equal(write.slotMap.get('a3'), 3);
  assert.notEqual(write.slotMap.get('b3'), 3);
  assert.equal(write.poolF32[(3 * 256) / 4], 99, 'slot 3 bytes are a3 (x=99), not b3 (x=40)');
});

test('grow beyond initial capacity preserves slotCache assignments and pool bytes', () => {
  const cache = new Map();
  const small = resolveSoaMapping(makeSoa(rowsOf(['a', 'b'])), null, { slotCache: cache, capacitySlots: 2 });
  assert.deepEqual(small.entries.map((e) => e.slotIndexInPool), [0, 1]);
  assert.deepEqual([...cache.entries()], [['a', 0], ['b', 1]]);
  // Same rows past the old capacity: a/b keep their cached slots, new rows overflow (count mode).
  const over = resolveSoaMapping(makeSoa(rowsOf(['a', 'b', 'c', 'd'])), null, { slotCache: cache, capacitySlots: 2 });
  assert.equal(entryByKey(over, 'a').slotIndexInPool, 0);
  assert.equal(entryByKey(over, 'b').slotIndexInPool, 1);
  assert.equal(over.overflowCount, 2);
  assert.deepEqual(over.overflowKeys, ['c', 'd']);
  // Wider capacity: cached rows stay put, newcomers extend cleanly (no reset to zeros/duplicates).
  const grown = resolveSoaMapping(makeSoa(rowsOf(['a', 'b', 'c', 'd'])), null, { slotCache: cache, capacitySlots: 8 });
  assert.deepEqual(grown.entries.map((e) => e.slotIndexInPool), [0, 1, 2, 3]);
  assert.equal(grown.overflowCount, 0);
  // Pool writer with overflowPolicy 'grow' extends the reused pool buffer without losing bytes.
  const w1 = writeSoaBoxesToInstancePool(makeSoa(rowsOf(['a', 'b'])), null, { capacitySlots: 2, slotSpan: 256 });
  assert.equal(w1.poolF32[0], 10);
  assert.equal(w1.poolF32[64], 20);
  const w2 = writeSoaBoxesToInstancePool(makeSoa(rowsOf(['a', 'b', 'c'])), null, {
    capacitySlots: 2, slotSpan: 256, overflowPolicy: 'grow', poolF32: w1.poolF32,
  });
  assert.equal(w2.capacitySlots, 3);
  assert.equal(w2.poolF32.length, (3 * 256) / 4);
  assert.equal(w2.overflowCount, 0);
  assert.equal(w2.poolF32[0], 10, 'existing slot 0 mapping/bytes preserved across growth');
  assert.equal(w2.poolF32[64], 20, 'existing slot 1 mapping/bytes preserved across growth');
  assert.equal(w2.poolF32[128], 30, 'new row c extends into fresh slot 2');
  // Explicit slot beyond declared capacity grows too; 'count' overflows it instead.
  const explicitGrow = writeSoaBoxesToInstancePool(
    makeSoa(rowsOf(['a', 'b'])),
    { a: { instanceSlot: 0 }, b: { instanceSlot: 5 } },
    { capacitySlots: 2, slotSpan: 256, overflowPolicy: 'grow' },
  );
  assert.equal(explicitGrow.capacitySlots, 6);
  assert.equal(explicitGrow.slotMap.get('b'), 5);
  assert.equal(explicitGrow.poolF32[(5 * 256) / 4], 20);
  const explicitCount = writeSoaBoxesToInstancePool(
    makeSoa(rowsOf(['a', 'b'])),
    { a: { instanceSlot: 0 }, b: { instanceSlot: 5 } },
    { capacitySlots: 2, slotSpan: 256, overflowPolicy: 'count' },
  );
  assert.equal(explicitCount.capacitySlots, 2);
  assert.deepEqual(explicitCount.overflowSlots, [5]);
  assert.deepEqual(explicitCount.overflowKeys, ['b']);
});

test('reset/clear is deterministic: cleared slotCache reassigns from firstSlotIndex without leaking the old generation', () => {
  const cache = new Map();
  resolveSoaMapping(makeSoa(rowsOf(['a', 'b', 'c'])), null, { slotCache: cache });
  assert.deepEqual([...cache.entries()], [['a', 0], ['b', 1], ['c', 2]]);
  // Removing a row compacts around cached holes: survivors keep slots, newcomers fill the hole.
  const compacted = resolveSoaMapping(makeSoa(rowsOf(['a', 'c'])), null, { slotCache: cache });
  assert.equal(entryByKey(compacted, 'a').slotIndexInPool, 0);
  assert.equal(entryByKey(compacted, 'c').slotIndexInPool, 2, 'survivor c keeps slot 2 (no silent compaction shift)');
  const refilled = resolveSoaMapping(makeSoa(rowsOf(['a', 'c', 'd'])), null, { slotCache: cache });
  assert.equal(entryByKey(refilled, 'd').slotIndexInPool, 1, 'new row d fills the freed slot 1 hole');
  assert.equal(new Set(refilled.entries.map((e) => e.slotIndexInPool)).size, 3);
  // Explicit reset: clearing the cache drops the old generation entirely.
  cache.clear();
  assert.equal(cache.size, 0);
  const fresh = resolveSoaMapping(makeSoa(rowsOf(['c', 'a'])), null, { slotCache: cache, firstSlotIndex: 4 });
  assert.equal(entryByKey(fresh, 'c').slotIndexInPool, 4, 'after clear, assignment follows row order from firstSlotIndex');
  assert.equal(entryByKey(fresh, 'a').slotIndexInPool, 5);
  assert.equal(cache.has('b'), false, 'previous-generation handle b does not leak back');
  assert.deepEqual([...cache.entries()], [['c', 4], ['a', 5]]);
  // A fresh cache object gives the identical deterministic result.
  const freshCache = new Map();
  const again = resolveSoaMapping(makeSoa(rowsOf(['c', 'a'])), null, { slotCache: freshCache, firstSlotIndex: 4 });
  assert.deepEqual(again.entries.map((e) => [e.nodeKey, e.slotIndexInPool]), [['c', 4], ['a', 5]]);
});

test('capacity edges: exact fit, one-short overflow, and unmapped rows stay out of the map', () => {
  const exact = resolveSoaMapping(makeSoa(rowsOf(['a', 'b', 'c'])), null, { capacitySlots: 3 });
  assert.equal(exact.overflowCount, 0);
  assert.deepEqual(exact.entries.map((e) => e.slotIndexInPool), [0, 1, 2]);
  const short = resolveSoaMapping(makeSoa(rowsOf(['a', 'b', 'c'])), null, { capacitySlots: 2 });
  assert.equal(short.entries.length, 3, 'overflow rows are reported, not dropped');
  assert.equal(entryByKey(short, 'c').overflow, true);
  assert.equal(entryByKey(short, 'c').slotIndexInPool, null);
  assert.deepEqual(short.overflowKeys, ['c']);
  // With a partial mapping and mapUnmapped off (the default for a non-null mapping),
  // unmapped rows are skipped entirely and never consume a slot.
  const partial = resolveSoaMapping(makeSoa(rowsOf(['a', 'b'])), { a: {} });
  assert.equal(partial.entries.length, 1);
  assert.equal(partial.unmappedCount, 1);
  // false spec is an explicit opt-out even when mapUnmapped is on.
  const opted = resolveSoaMapping(makeSoa(rowsOf(['a', 'b'])), { a: false, b: {} }, { mapUnmapped: true });
  assert.deepEqual(opted.entries.map((e) => e.nodeKey), ['b']);
  assert.equal(opted.unmappedCount, 1);
});

test('invalid and negative explicit slots overflow without corrupting neighbour slots', () => {
  const soa = makeSoa(rowsOf(['a', 'b', 'c']));
  const resolved = resolveSoaMapping(soa, { a: { instanceSlot: -3 }, b: { instanceSlot: 9 }, c: { instanceSlot: 1 } }, { capacitySlots: 4 });
  assert.equal(entryByKey(resolved, 'a').overflow, true);
  assert.equal(entryByKey(resolved, 'a').overflowReason, 'invalid-explicit-slot');
  assert.equal(entryByKey(resolved, 'b').overflow, true);
  assert.equal(entryByKey(resolved, 'b').overflowReason, 'explicit-slot-out-of-capacity');
  assert.equal(entryByKey(resolved, 'c').slotIndexInPool, 1);
  // overflowSlots lists only real pool slots (>= 0); the negative request stays in requestedExplicitSlot.
  assert.deepEqual(resolved.overflowSlots, [9]);
  assert.equal(entryByKey(resolved, 'a').requestedExplicitSlot, -3);
  // Non-integer explicit slots are invalid for the same reason.
  const frac = resolveSoaMapping(soa, { a: { instanceSlot: 1.5 } }, { capacitySlots: 4, mapUnmapped: true });
  assert.equal(entryByKey(frac, 'a').overflowReason, 'invalid-explicit-slot');
  assert.equal(entryByKey(frac, 'a').slotIndexInPool, null);
  // Pool writer: overflow rows write nothing; valid neighbour bytes stay intact.
  const write = writeSoaBoxesToInstancePool(soa, { a: { instanceSlot: -3 }, b: { instanceSlot: 9 }, c: { instanceSlot: 1 } }, { capacitySlots: 4, slotSpan: 256 });
  assert.equal(write.writtenBoxes, 1);
  assert.deepEqual(write.overflowSlots, [9]);
  assert.deepEqual(write.overflowKeys, ['a', 'b']);
  assert.equal(write.poolF32[64], 30, 'slot 1 holds c (x=30); overflow rows touched nothing else');
  assert.equal(write.poolF32[0], 0, 'slot 0 untouched');
});

test('slot canonicalization: -0 explicit/cached slots resolve to +0 and never shift auto claims', () => {
  const resolved = resolveSoaMapping(makeSoa(rowsOf(['a', 'b', 'c'])), { a: { instanceSlot: -0 } }, { capacitySlots: 4, mapUnmapped: true });
  assert.equal(entryByKey(resolved, 'a').overflow, false);
  assert.equal(Object.is(entryByKey(resolved, 'a').slotIndexInPool, -0), false, 'explicit -0 canonicalizes to +0');
  assert.equal(entryByKey(resolved, 'a').slotIndexInPool, 0);
  assert.equal(entryByKey(resolved, 'b').slotIndexInPool, 1, 'slot 0 is claimed by a, so b auto-claims 1 (no aliasing)');
  const cache = new Map([['a', -0], ['b', -0]]);
  const cached = resolveSoaMapping(makeSoa(rowsOf(['a', 'b'])), null, { slotCache: cache, capacitySlots: 4 });
  assert.equal(Object.is(entryByKey(cached, 'a').slotIndexInPool, -0), false);
  assert.equal(entryByKey(cached, 'a').slotIndexInPool, 0);
  assert.equal(entryByKey(cached, 'b').slotIndexInPool, 1);
  assert.equal(Object.is(cache.get('a'), -0), false, 'cache rewrite stores canonical +0');
});

test('slotCache shrink then regrow: out-of-capacity cache entries are dropped, survivors stay stable', () => {
  const cache = new Map([['a', 3], ['b', 4]]);
  const shrunk = resolveSoaMapping(makeSoa(rowsOf(['a', 'b'])), null, { slotCache: cache, capacitySlots: 2 });
  assert.deepEqual(shrunk.entries.map((e) => e.slotIndexInPool), [0, 1]);
  assert.deepEqual([...cache.entries()], [['a', 0], ['b', 1]], 'cache rewritten to in-capacity slots');
  const regrown = resolveSoaMapping(makeSoa(rowsOf(['a', 'b', 'c'])), null, { slotCache: cache, capacitySlots: 8 });
  assert.deepEqual(regrown.entries.map((e) => e.slotIndexInPool), [0, 1, 2]);
  // firstSlotIndex beyond capacity overflows auto rows but never steals an explicit valid slot.
  const far = resolveSoaMapping(makeSoa(rowsOf(['a', 'b'])), { a: { instanceSlot: 0 } }, { capacitySlots: 4, firstSlotIndex: 10, mapUnmapped: true });
  assert.equal(entryByKey(far, 'a').slotIndexInPool, 0);
  assert.equal(entryByKey(far, 'b').overflow, true);
  assert.equal(entryByKey(far, 'b').overflowReason, 'no-free-slot-in-capacity');
});

test('empty SoA resolves to an empty map with zero counts', () => {
  const resolved = resolveSoaMapping(makeSoa([]), null);
  assert.deepEqual(resolved.entries, []);
  assert.equal(resolved.unmappedCount, 0);
  assert.equal(resolved.overflowCount, 0);
  assert.deepEqual(resolved.overflowSlots, []);
  assert.deepEqual(resolved.reservedSlots, []);
});
