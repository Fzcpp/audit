import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  detectOwnRustKernel,
  createOwnRustKernelAdapter,
  createBaselineLk2SessionForComparison,
  buildOwnKernelScenarios,
  toOwnKernelDescriptor,
  toLk2FullPayload,
  extractOwnBoxesMap,
  extractBaselineBoxesMap,
  maxRectDiff,
} from '../../tools/ms1/rust-kernel-adapter.mjs';

test('rust-kernel-adapter pure conversion and diff helpers work without fabricating wasm', () => {
  const scenarios = buildOwnKernelScenarios();
  assert.ok(scenarios.length >= 3);
  const kinds = new Set(scenarios.map((s) => s.kind));
  assert.ok(kinds.has('block') && kinds.has('flex') && kinds.has('grid'));

  const desc = toOwnKernelDescriptor(scenarios[1]);
  assert.equal(desc.viewport.width, 800);
  assert.equal(desc.nodes.length, 4);
  assert.equal(desc.nodes[1].key, 'k2');
  assert.equal(desc.nodes[1].parentKey, 'k1');

  const payload = toLk2FullPayload('test:key', scenarios[1]);
  assert.equal(payload.nodes.length, 4);
  assert.equal(payload.styles.length, 4);
  assert.ok(Array.isArray(payload.texts));

  const ownMap = extractOwnBoxesMap({
    boxCount: 2,
    boxesSoA: {
      boxCount: 2,
      nodeKeys: ['k1', 'k2'],
      x: [0, 60],
      y: [0, 0],
      w: [50, 80],
      h: [40, 40],
    },
  });
  assert.deepEqual(ownMap.get(2), [60, 0, 80, 40]);

  const baseMap = new Map([[1, [0, 0, 50, 40]], [2, [60, 0, 80, 40]]]);
  assert.deepEqual(maxRectDiff(baseMap, ownMap), { maxErr: 0, missingId: null });
  ownMap.set(2, [60.03, 0, 80, 40]);
  assert.ok(maxRectDiff(baseMap, ownMap).maxErr < 0.05);
  ownMap.set(2, [60.5, 0, 80, 40]);
  assert.ok(maxRectDiff(baseMap, ownMap).maxErr > 0.05);

  const detection = detectOwnRustKernel({
    auditDir: process.cwd(),
    wasmPath: 'nonexistent-ms1-path/fake.wasm',
    sessionPath: 'nonexistent-ms1-path/session.mjs',
  });
  assert.equal(detection.merged, false);
  assert.equal(detection.wasmExists, false);
  assert.equal(detection.sessionExists, false);
  assert.ok(typeof extractBaselineBoxesMap === 'function');
});

test('M71 own Rust kernel integration: mountTree/updateDelta block/flex/grid vs baseline LK2 (or non-zero sanity when baseline absent)', async (t) => {
  const detection = detectOwnRustKernel();
  if (!detection.merged) {
    t.skip('M71 own Rust kernel not merged yet in this checkout');
    return;
  }

  const sourceText = fs.readFileSync(detection.sessionPath, 'utf8');
  assert.ok(sourceText.includes('createAuditKernelSession') || sourceText.includes('export'), 'session.mjs read from checkout');

  const adapter = await createOwnRustKernelAdapter();
  assert.equal(adapter.merged, true);
  const scenarios = buildOwnKernelScenarios();

  const baseline = await createBaselineLk2SessionForComparison({
    capacity: 256,
    poolSize: 8,
    treeKeys: scenarios.map((_, i) => `baseline-ms1-cmp:${i}`),
  });

  const scenarioResults = [];
  try {
    for (let i = 0; i < scenarios.length; i += 1) {
      const sc = scenarios[i];
      const treeKey = `ms1-own-${sc.kind}-${i}`;
      const ownRes = adapter.mountTree(treeKey, toOwnKernelDescriptor(sc));
      assert.equal(ownRes.status, 0, `${sc.name}: own kernel mountTree status must be 0, got ${ownRes.status}`);
      assert.equal(ownRes.needsFull, false, `${sc.name}: mountTree needsFull must be false`);
      assert.ok(ownRes.boxCount >= 2, `${sc.name}: expected non-zero layout boxes`);

      const ownBoxes = extractOwnBoxesMap(ownRes);
      assert.ok(ownBoxes.size >= 2, `${sc.name}: boxesSoA extracted`);
      for (const rect of ownBoxes.values()) {
        assert.ok(Number.isFinite(rect[2]) && Number.isFinite(rect[3]) && rect[2] >= 0 && rect[3] >= 0, `${sc.name}: non-negative finite w/h`);
      }

      let baselineMaxErr = null;
      if (baseline) {
        const lk2 = baseline.session;
        const baselineKey = lk2.poolKeys[i];
        if (!lk2.ownedTreeKeys().includes(baselineKey)) {
          lk2.acquireTreeKey(baselineKey);
        }
        const fullSummary = lk2.sendFull(toLk2FullPayload(baselineKey, sc));
        assert.equal(fullSummary.status, 0, `${sc.name}: baseline sendFull status=0`);
        const baseBoxes = extractBaselineBoxesMap(lk2, fullSummary);
        const { maxErr, missingId } = maxRectDiff(baseBoxes, ownBoxes);
        assert.equal(missingId, null, `${sc.name}: missing box id ${missingId} in own kernel output`);
        assert.ok(maxErr <= 0.05, `${sc.name}: max box error ${maxErr}px must be <= 0.05px vs baseline`);
        baselineMaxErr = maxErr;
      } else {
        t.diagnostic(`${sc.name}: baseline layout_kernel.wasm not found; asserted non-zero own kernel boxes only`);
      }

      const childId = sc.nodes[1].id;
      const childKey = `k${childId}`;
      const updatedDescriptor = toOwnKernelDescriptor(sc);
      const deltaRes = adapter.updateDelta(treeKey, {
        nodes: [{ key: childKey, style: { width: '150px', height: sc.nodes[1].style.height || '40px' } }],
      }, updatedDescriptor);
      assert.equal(deltaRes.result.status, 0, `${sc.name}: updateDelta result status must be 0`);
      let updatedChildWidth = null;
      if (!deltaRes.recoveredViaFull) {
        const afterBoxes = extractOwnBoxesMap(deltaRes.result);
        const targetRect = afterBoxes.get(childId) || afterBoxes.get(childKey);
        assert.ok(targetRect, `${sc.name}: updated child box present after delta`);
        assert.ok(Math.abs(targetRect[2] - 150) <= 0.05, `${sc.name}: child width updated to ~150px (got ${targetRect[2]})`);
        updatedChildWidth = targetRect[2];
      }

      scenarioResults.push({
        kind: sc.kind,
        name: sc.name,
        boxCount: ownRes.boxCount,
        baselineMaxErrPx: baselineMaxErr,
        updateDeltaRecoveredViaFull: deltaRes.recoveredViaFull,
        updatedChildWidthPx: updatedChildWidth,
      });
      adapter.dispose(treeKey);
    }
  } finally {
    adapter.disposeAll();
  }
  t.diagnostic(`M71 scenario results: ${JSON.stringify(scenarioResults)}`);
});
