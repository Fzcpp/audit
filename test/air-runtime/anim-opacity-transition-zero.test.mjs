import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  createTransitionRegistryOracle,
  applyTransitionStyleOverrides,
  captureTransitionComputed,
  resolveTransitionRecordsForStyle,
} from '../../src/air-runtime/render-plan-anim-records.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const wasmExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH))),
  {},
).exports;
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: wasmExports,
  memory: wasmExports.memory,
});
let priorProvider = null;
test.before(() => {
  priorProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => VALUE_CORE_ADAPTER);
});
test.after(() => {
  setValueCoreAdapterProvider(priorProvider);
});

const DURATION_MS = 250;
const MARGIN_MS = 750;

function hudTransitionRecords() {
  const records = resolveTransitionRecordsForStyle({ transition: 'opacity 0.25s ease' }, null);
  assert.ok(Array.isArray(records) && records.length === 1, 'transition shorthand parsed to one record');
  assert.equal(records[0].property, 'opacity');
  assert.ok(Math.abs(records[0].duration - 0.25) < 1e-9, `duration seconds ${records[0].duration}`);
  return records;
}

function computedOf(opacity) {
  return captureTransitionComputed({ opacity }, null);
}

function effectiveOpacity(computed, overrides) {
  return applyTransitionStyleOverrides(computed, overrides).opacity;
}

test('opacity 1 -> 0 transition settles to exact 0 with no stale override residue', () => {
  const registry = createTransitionRegistryOracle();
  const node = { nodeId: 1 };
  const records = hudTransitionRecords();
  const atOne = computedOf(1);
  const atZero = computedOf(0);

  const baseline = registry.advance({ node, computed: atOne, transitionRecords: records, timeMs: 0, startMs: 0 });
  assert.equal(baseline.overrides, null, 'first visit adopts baseline without overrides');
  assert.equal(baseline.runningCount, 0);

  const start = registry.advance({ node, computed: atZero, transitionRecords: records, timeMs: 0, startMs: 0 });
  assert.equal(start.runningCount, 1);
  assert.equal(start.startedCount, 1);
  assert.equal(start.overrides.opacity, 1, 'change frame paints the before-change opacity');

  const mid = registry.advance({ node, computed: atZero, transitionRecords: records, timeMs: 125, startMs: 0 });
  assert.equal(mid.runningCount, 1);
  assert.ok(mid.overrides.opacity > 0 && mid.overrides.opacity < 1, `mid opacity ${mid.overrides.opacity}`);

  const settled = registry.advance({
    node,
    computed: atZero,
    transitionRecords: records,
    timeMs: DURATION_MS + MARGIN_MS,
    startMs: 0,
  });
  assert.equal(settled.runningCount, 0, 'transition no longer running after duration + margin');
  assert.equal(settled.trackCount, 0, 'no active track residue');
  assert.equal(settled.settledCount, 1);
  assert.equal(settled.overrides, null, 'no stale override after settle');
  assert.equal(effectiveOpacity(atZero, settled.overrides), 0);
  assert.ok(Object.is(effectiveOpacity(atZero, settled.overrides), 0), 'settled opacity is exact 0');
  assert.equal(registry.inspect(node).tracks.length, 0, 'inspect reports no tracks');

  const later = registry.advance({
    node,
    computed: atZero,
    transitionRecords: records,
    timeMs: DURATION_MS + MARGIN_MS + 500,
    startMs: 0,
  });
  assert.equal(later.overrides, null);
  assert.equal(later.runningCount, 0);
  assert.ok(Object.is(effectiveOpacity(atZero, later.overrides), 0), 'opacity stays exact 0 on later frames');
});

test('same element transitioning to 0.6 after settling at 0 is not stuck at 0', () => {
  const registry = createTransitionRegistryOracle();
  const node = { nodeId: 2 };
  const records = hudTransitionRecords();
  const atOne = computedOf(1);
  const atZero = computedOf(0);
  const atPointSix = computedOf(0.6);

  registry.advance({ node, computed: atOne, transitionRecords: records, timeMs: 0, startMs: 0 });
  registry.advance({ node, computed: atZero, transitionRecords: records, timeMs: 0, startMs: 0 });
  const settledZero = registry.advance({
    node,
    computed: atZero,
    transitionRecords: records,
    timeMs: DURATION_MS + MARGIN_MS,
    startMs: 0,
  });
  assert.equal(settledZero.overrides, null);
  assert.ok(Object.is(effectiveOpacity(atZero, settledZero.overrides), 0));

  const start = registry.advance({ node, computed: atPointSix, transitionRecords: records, timeMs: 2000, startMs: 0 });
  assert.equal(start.startedCount, 1);
  assert.equal(start.runningCount, 1);
  assert.equal(start.overrides.opacity, 0, 'retarget starts from the settled 0 value');

  const mid = registry.advance({ node, computed: atPointSix, transitionRecords: records, timeMs: 2125, startMs: 0 });
  assert.equal(mid.runningCount, 1);
  assert.ok(mid.overrides.opacity > 0 && mid.overrides.opacity < 0.6, `mid opacity ${mid.overrides.opacity}`);

  const settled = registry.advance({
    node,
    computed: atPointSix,
    transitionRecords: records,
    timeMs: 2000 + DURATION_MS + MARGIN_MS,
    startMs: 0,
  });
  assert.equal(settled.runningCount, 0);
  assert.equal(settled.overrides, null);
  assert.equal(effectiveOpacity(atPointSix, settled.overrides), 0.6);
  assert.equal(registry.inspect(node).computed.opacity, 0.6);
});

test('static opacity 0 without transition stays exact 0 and real 0.5 is not collapsed', () => {
  const registry = createTransitionRegistryOracle();
  const node = { nodeId: 3 };
  const staticZero = computedOf(0);
  assert.ok(Object.is(staticZero.opacity, 0), 'captured static opacity 0 is exact 0');

  const first = registry.advance({ node, computed: staticZero, transitionRecords: null, timeMs: 0, startMs: 0 });
  assert.equal(first.overrides, null);
  assert.equal(first.runningCount, 0);
  const second = registry.advance({ node, computed: staticZero, transitionRecords: null, timeMs: 1000, startMs: 0 });
  assert.equal(second.overrides, null);
  assert.equal(second.runningCount, 0);
  assert.ok(Object.is(effectiveOpacity(staticZero, second.overrides), 0), 'static opacity 0 remains exact 0');
  assert.equal(applyTransitionStyleOverrides(staticZero, null).opacity, 0);

  const half = computedOf(0.5);
  assert.equal(half.opacity, 0.5, 'captured 0.5 stays 0.5');
  const halfRegistry = createTransitionRegistryOracle();
  const halfNode = { nodeId: 4 };
  halfRegistry.advance({ node: halfNode, computed: computedOf(1), transitionRecords: hudTransitionRecords(), timeMs: 0, startMs: 0 });
  halfRegistry.advance({ node: halfNode, computed: half, transitionRecords: hudTransitionRecords(), timeMs: 0, startMs: 0 });
  const halfSettled = halfRegistry.advance({
    node: halfNode,
    computed: half,
    transitionRecords: hudTransitionRecords(),
    timeMs: DURATION_MS + MARGIN_MS,
    startMs: 0,
  });
  assert.equal(halfSettled.overrides, null);
  assert.equal(effectiveOpacity(half, halfSettled.overrides), 0.5, 'real opacity 0.5 settles to 0.5, not 0');
});
