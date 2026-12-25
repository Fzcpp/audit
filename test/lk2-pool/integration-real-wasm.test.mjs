import test from 'node:test';
import assert from 'node:assert/strict';

import { createLk2SessionFromWasm } from '../../src/lk2/session.mjs';
import { FLAG_TYPED_STYLE, buildDeltaInsertTemplate } from '../../src/lk2/frame.mjs';
import { createResultSoA } from '../../src/lk2/result.mjs';
import { createTreeKeyPool } from '../../src/lk2-pool/tree-key-allocator.mjs';
import { createNodeIdAllocator, writeNodeIdsSlot } from '../../src/lk2-pool/node-id-allocator.mjs';
import { requireTypora } from '../lk2/helpers.mjs';

const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const EMPTY_TEXT = { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };

function fullForTree(treeKey, frameId, baseId, widthPx) {
  return {
    frameId,
    flags: FLAG_TYPED_STYLE,
    viewport: VIEWPORT,
    treeKey,
    roots: [baseId],
    styles: [{ id: 1, style: { display: 'block', width: `${widthPx}px`, height: '50px' } }],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: [{ id: baseId, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' }],
  };
}

test('real wasm: concurrent L2 tenants on pooled tree_keys with disjoint NodeId blocks never cross-write trees', async (t) => {
  const info = requireTypora(t);
  if (!info) return;

  const treePool = createTreeKeyPool({
    size: 2,
    forbiddenPrefixes: ['ir:root', 'main', 'ui', 'audit-legacy-'],
    reservedKeys: ['ir:l2:foreign-l3'],
    policy: 'evict-lru',
  });
  const idPool = createNodeIdAllocator({ alignTo: 256 });

  const session = await createLk2SessionFromWasm(info.wasmBytes, {
    treeKeys: treePool.treeKeys,
    capacity: 64,
    idToSlot: null,
  });
  session.acquireTreeKey('ir:l2:1');

  const leaseA = treePool.acquire('comp-A');
  const leaseB = treePool.acquire('comp-B');
  assert.notEqual(leaseA.treeKey, leaseB.treeKey);

  const blockA = idPool.allocateBlock('comp-A', 8);
  const blockB = idPool.allocateBlock('comp-B', 8);

  session.selectTreeKey(leaseA.treeKey);
  treePool.assertLease(leaseA.slotIndex, leaseA.generation, 'comp-A');
  const fullA = session.sendFull(fullForTree(leaseA.treeKey, 10, blockA.baseId, 120));
  assert.equal(fullA.status, 0);
  assert.equal(session.soa.boxIds[0], blockA.baseId);
  assert.deepEqual(Array.from(session.soa.boxRect.slice(0, 4)), [0, 0, 120, 50]);

  session.selectTreeKey(leaseB.treeKey);
  treePool.assertLease(leaseB.slotIndex, leaseB.generation, 'comp-B');
  const fullB = session.sendFull(fullForTree(leaseB.treeKey, 11, blockB.baseId, 240));
  assert.equal(fullB.status, 0);
  assert.equal(session.soa.boxIds[0], blockB.baseId);
  assert.deepEqual(Array.from(session.soa.boxRect.slice(0, 4)), [0, 0, 240, 50]);

  const tpl = buildDeltaInsertTemplate({
    frameId: 12,
    viewport: VIEWPORT,
    treeKey: leaseA.treeKey,
    nodes: [{ parentId: blockA.baseId, order: 0, styleId: 1, textRef: 1, tag: 'div' }],
  });
  const patched = tpl.bytes.slice();
  writeNodeIdsSlot(patched, tpl.nodeIdOffsets[0], blockA.baseId + 1);

  treePool.assertLease(leaseA.slotIndex, leaseA.generation, 'comp-A');
  const soaA = createResultSoA({ capacity: 64, idToSlot: null });
  const rawA = session.rawStep(patched, { soa: soaA });
  assert.equal(rawA.result.status, 0);
  assert.equal(soaA.boxCount, 1);
  assert.equal(soaA.boxIds[0], blockA.baseId + 1, 'Delta LKO2 contains only the inserted node from tree A');

  const fullAAfter = session.sendFull({
    ...fullForTree(leaseA.treeKey, 12, blockA.baseId, 120),
    roots: [blockA.baseId],
    nodes: [
      { id: blockA.baseId, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
      { id: blockA.baseId + 1, parentId: blockA.baseId, order: 0, styleId: 1, textRef: 1, tag: 'div' },
    ],
  });
  assert.equal(fullAAfter.status, 0);
  assert.deepEqual(Array.from(session.soa.boxIds.slice(0, session.soa.boxCount)), [blockA.baseId, blockA.baseId + 1]);

  session.selectTreeKey(leaseB.treeKey);
  const checkB = session.sendFull(fullForTree(leaseB.treeKey, 15, blockB.baseId, 240));
  assert.equal(checkB.status, 0);
  assert.deepEqual(Array.from(session.soa.boxIds.slice(0, session.soa.boxCount)), [blockB.baseId], 'tenant B tree contains zero IDs from tenant A');
  assert.deepEqual(Array.from(session.soa.boxRect.slice(0, 4)), [0, 0, 240, 50], 'tenant B geometry not touched by tenant A frames');

  treePool.pin(leaseA.slotIndex, leaseA.generation, 'comp-A');
  const leaseC = treePool.acquire('comp-C');
  assert.equal(leaseC.treeKey, leaseB.treeKey, 'unpinned LRU tenant B slot evicted for C');
  assert.ok(leaseC.generation > leaseB.generation);

  const staleAccess = treePool.checkLease(leaseB.slotIndex, leaseB.generation, 'comp-B');
  assert.equal(staleAccess.ok, false);
  assert.equal(staleAccess.status, 'evicted');
  assert.throws(
    () => treePool.assertLease(leaseB.slotIndex, leaseB.generation, 'comp-B'),
    (err) => err.code === 'EVICTED',
  );

  session.releaseTreeKey(leaseB.treeKey);
  session.acquireTreeKey(leaseC.treeKey);

  const blockC = idPool.allocateBlock('comp-C', 8);
  treePool.assertLease(leaseC.slotIndex, leaseC.generation, 'comp-C');
  const fullC = session.sendFull(fullForTree(leaseC.treeKey, 13, blockC.baseId, 333));
  assert.equal(fullC.status, 0);
  assert.deepEqual(fullC.attempts.map((a) => a.kind), ['reset', 'full'], 'reused pool key sends Reset before Full');

  treePool.assertLease(leaseA.slotIndex, leaseA.generation, 'comp-A');
  const checkA = session.sendFull(fullForTree(leaseA.treeKey, 14, blockA.baseId, 121));
  assert.equal(checkA.status, 0);
  assert.deepEqual(checkA.attempts.map((a) => a.kind), ['full'], 'pinned tenant A kept its live tree without Reset');
  assert.equal(session.soa.boxIds[0], blockA.baseId);
  assert.deepEqual(Array.from(session.soa.boxRect.slice(0, 4)), [0, 0, 121, 50]);
  assert.ok(idPool.owns('comp-A', blockA.baseId));
  assert.equal(idPool.owns('comp-C', blockA.baseId), false);
});
