import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_NODE_FLAGS,
  AUDIT_OUTPUT_STRIDE,
  AUDIT_STATUS_OK,
  AUDIT_STATUS_RESYNC,
  createAuditKernelSession,
  createAuditKernelSessionSync,
} from '../../kernel/session.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(TEST_DIR, '..', '..', 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');

function wasmBytes() {
  return readFileSync(WASM_PATH);
}

function makeFlexDescriptor() {
  return {
    viewport: { width: 400, height: 300, dpr: 1 },
    nodes: [
      { key: 'root', tag: 'div', style: { display: 'flex', width: '300px', height: '100px', columnGap: '10px' } },
      { key: 'a', parentKey: 'root', tag: 'div', style: { width: '50px', height: '40px' } },
      { key: 'b', parentKey: 'root', tag: 'div', style: { width: '80px', height: '40px' } },
      { key: 'c', parentKey: 'root', tag: 'div', style: { width: '40px', height: '40px' } },
    ],
  };
}

test('self-contained audit_layout_kernel.wasm loads via instantiate and runs flex/grid/text layout', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  assert.equal(session.exports.audit_output_stride(), AUDIT_OUTPUT_STRIDE);

  const result = session.mountTree('main', makeFlexDescriptor());
  assert.equal(result.status, AUDIT_STATUS_OK);
  assert.equal(result.needsFull, false);
  assert.equal(result.boxCount, 4);
  assert.equal(result.boxesSoA.boxCount, 4);
  const { nodeKeys, w, h, x, y } = result.boxesSoA;
  const byKey = new Map(nodeKeys.map((k, i) => [k, { x: x[i], y: y[i], w: w[i], h: h[i] }]));
  assert.equal(byKey.get('root').w, 300);
  assert.equal(byKey.get('root').h, 100);
  assert.equal(byKey.get('a').w, 50);
  assert.equal(byKey.get('b').w, 80);
  assert.equal(byKey.get('a').x, 0);
  assert.equal(byKey.get('b').x, 60);
  assert.equal(byKey.get('c').x, 150);

  const grid = session.mountTree('grid-tree', {
    viewport: { width: 600, height: 400, dpr: 1 },
    nodes: [
      { key: 'g', tag: 'div', style: { display: 'grid', width: '400px', gridTemplateColumns: '100px 200px', rowGap: '8px', columnGap: '12px' } },
      { key: 'g1', parentKey: 'g', tag: 'div', style: { height: '30px' } },
      { key: 'g2', parentKey: 'g', tag: 'div', style: { height: '30px' } },
      { key: 'g3', parentKey: 'g', tag: 'div', style: { gridColumn: 'span 2', height: '20px' } },
    ],
  });
  assert.equal(grid.status, AUDIT_STATUS_OK);
  assert.ok(grid.boxCount >= 3);
  for (const width of grid.boxesSoA.w) assert.ok(Number.isFinite(width));

  const textResult = session.mountTree('text-tree', {
    viewport: { width: 220, height: 200, dpr: 1 },
    nodes: [
      { key: 'p', tag: 'div', style: { display: 'block', width: '60px', fontSize: '14px', lineHeight: '20px' } },
    ],
  });
  assert.equal(textResult.status, AUDIT_STATUS_OK);

  const wrappedText = session.mountTree('wrap-text', {
    viewport: { width: 220, height: 200, dpr: 1 },
    nodes: [
      {
        key: 'p',
        tag: 'div',
        style: { display: 'block', width: '60px', fontSize: '14px', lineHeight: '20px' },
        text: 'ab cd ef gh',
        advances: [10, 10, 8, 10, 10, 8, 10, 10, 8, 10, 10],
      },
    ],
  });
  assert.equal(wrappedText.status, AUDIT_STATUS_OK);
  assert.ok(wrappedText.boxesSoA.h[0] >= 40, `expected wrapped text height >= 40, got ${wrappedText.boxesSoA.h[0]}`);
  session.disposeAll();
});

test('updateDelta updates one child width, preserves untouched siblings, and survives 1000 deltas with stable input buffer capacity', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  const mounted = session.mountTree('delta-main', makeFlexDescriptor());
  assert.equal(mounted.status, AUDIT_STATUS_OK);

  const d1 = session.updateDelta('delta-main', {
    nodes: [{ key: 'a', style: { width: '90px', height: '40px' } }],
  });
  assert.equal(d1.status, AUDIT_STATUS_OK);
  assert.equal(d1.boxCount, 4);
  const idxOf = (res, key) => res.boxesSoA.nodeKeys.indexOf(key);
  const aIdx = idxOf(d1, 'a');
  const bIdx = idxOf(d1, 'b');
  const cIdx = idxOf(d1, 'c');
  assert.ok(aIdx >= 0 && bIdx >= 0 && cIdx >= 0);
  assert.equal(d1.boxesSoA.w[aIdx], 90);
  assert.equal(d1.boxesSoA.w[bIdx], 80, 'untouched sibling width must not be cleared');
  assert.equal(d1.boxesSoA.h[bIdx], 40);
  assert.equal(d1.boxesSoA.x[bIdx], 100);

  const capacityAfterFirst = session.exports.audit_input_capacity();
  assert.ok(capacityAfterFirst >= 64);
  for (let i = 0; i < 1000; i += 1) {
    const targetW = 50 + (i % 7) * 5;
    const res = session.updateDelta('delta-main', {
      nodes: [{ key: 'b', style: { width: `${targetW}px`, height: '40px' } }],
    });
    assert.equal(res.status, AUDIT_STATUS_OK, `delta #${i} failed with status=${res.status}`);
    const b = res.boxesSoA.nodeKeys.indexOf('b');
    assert.equal(res.boxesSoA.w[b], targetW);
  }
  const capacityAfter1000 = session.exports.audit_input_capacity();
  assert.equal(capacityAfter1000, capacityAfterFirst, 'input shared buffer capacity must stay stable across 1000 small deltas');
  assert.ok(capacityAfter1000 < 1024, `input capacity should remain small, got ${capacityAfter1000}`);

  const ins = session.updateDelta('delta-main', {
    ops: [{ op: 'InsertNode', record: { key: 'd', parentKey: 'root', order: 3, style: { width: '30px', height: '30px' }, tag: 'div' } }],
  });
  assert.equal(ins.status, AUDIT_STATUS_OK);
  assert.equal(ins.boxCount, 5);
  const rem = session.updateDelta('delta-main', { ops: [{ op: 'RemoveNode', nodeId: 'd' }] });
  assert.equal(rem.status, AUDIT_STATUS_OK);
  assert.equal(rem.boxCount, 4);
  session.disposeAll();
});

test('RESYNC auto Full recovery, protocol error reporting, and dispose/re-mount isolation', async () => {
  const bytes = wasmBytes();
  const syncWrapped = createAuditKernelSessionSync(await WebAssembly.instantiate(bytes));
  assert.equal(typeof syncWrapped.mountTree, 'function');
  syncWrapped.disposeAll();

  const instance = await WebAssembly.instantiate(bytes);
  const session = await createAuditKernelSession(instance.instance.exports);

  const first = session.mountTree('tree-a', makeFlexDescriptor());
  assert.equal(first.status, AUDIT_STATUS_OK);

  session.mountTree('tree-b', {
    viewport: { width: 200, height: 200, dpr: 1 },
    nodes: [
      { key: 'root', tag: 'div', style: { display: 'block', width: '120px', height: '60px' } },
      { key: 'only', parentKey: 'root', tag: 'div', style: { width: '33px', height: '22px' } },
    ],
  });

  const resyncSession = await createAuditKernelSession(bytes);
  resyncSession.mountTree('resync-me', makeFlexDescriptor());
  const realApi = resyncSession.exports;
  const originalStep = realApi.audit_step;
  let forcedResyncCount = 0;
  resyncSession.exports = {
    ...realApi,
    audit_step: (sessionId, kind, count, w, h) => {
      if (kind === 1 && forcedResyncCount === 0) {
        forcedResyncCount += 1;
        return AUDIT_STATUS_RESYNC;
      }
      return originalStep(sessionId, kind, count, w, h);
    },
  };

  const healed = resyncSession.updateDelta('resync-me', {
    nodes: [{ key: 'a', style: { width: '77px', height: '40px' } }],
  });
  assert.equal(healed.status, AUDIT_STATUS_OK);
  assert.equal(healed.resyncRecovered, true);
  assert.equal(healed.needsFull, false);
  assert.equal(forcedResyncCount, 1);
  const aIndex = healed.boxesSoA.nodeKeys.indexOf('a');
  assert.equal(healed.boxesSoA.w[aIndex], 77);

  let forceNextResync = true;
  resyncSession.exports = {
    ...realApi,
    audit_step: (sessionId, kind, count, w, h) => {
      if (kind === 1 && forceNextResync) {
        forceNextResync = false;
        return AUDIT_STATUS_RESYNC;
      }
      return originalStep(sessionId, kind, count, w, h);
    },
  };
  const noAuto = resyncSession.updateDelta('resync-me', {
    nodes: [{ key: 'a', style: { width: '12px', height: '40px' } }],
  }, { autoResync: false });
  assert.equal(noAuto.status, AUDIT_STATUS_RESYNC);
  assert.equal(noAuto.needsFull, true);
  resyncSession.exports = realApi;
  const recoveredNext = resyncSession.updateDelta('resync-me', {
    nodes: [{ key: 'a', style: { width: '15px', height: '40px' } }],
  });
  assert.equal(recoveredNext.status, AUDIT_STATUS_OK);
  assert.equal(recoveredNext.kind, 'full');

  assert.equal(session.dispose('tree-a'), true);
  assert.equal(session.hasTree('tree-a'), false);

  const bStillAlive = session.updateDelta('tree-b', {
    nodes: [{ key: 'only', style: { width: '44px', height: '22px' } }],
  });
  assert.equal(bStillAlive.status, AUDIT_STATUS_OK);
  assert.equal(bStillAlive.boxesSoA.w[bStillAlive.boxesSoA.nodeKeys.indexOf('only')], 44);

  const remounted = session.mountTree('tree-a', makeFlexDescriptor());
  assert.equal(remounted.status, AUDIT_STATUS_OK);
  assert.equal(remounted.boxCount, 4);
  assert.deepEqual([...remounted.boxesSoA.w].sort((x, y) => x - y), [40, 50, 80, 300]);

  assert.equal(session.dispose('nonexistent'), false);
  assert.throws(() => session.updateDelta('tree-a-typo', { nodes: [] }), /not mounted/);
  session.dispose('tree-a');
  session.dispose('tree-b');
  assert.equal(session.dispose('tree-a'), false);
});
