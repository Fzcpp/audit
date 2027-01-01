import test from 'node:test';
import assert from 'node:assert/strict';

import {
  packRenderPlan,
  renderPlanItemToInstanceFields,
} from '../../src/air-runtime/render-plan-pack.mjs';
import { INSTANCE_STRIDE_FLOATS, writeInstance } from '../../src/air-contracts/instance-layout.mjs';

function bytesOf(ta) {
  return Buffer.from(ta.buffer, ta.byteOffset, ta.byteLength);
}

function defaultItems() {
  return [
    { rect: [10, 20, 30, 40], color: [0.2, 0.4, 0.6, 1], kind: 0 },
    { rect: [0, 0, 5, 5], borderColor: [1, 0, 0, 1], kind: 1, radius: [1, 2, 3, 4] },
    { kind: 1, glyphUvs: [0.1, 0.2, 0.3, 0.4], textStroke: { width: 2, color: [0, 0, 1, 1] } },
    { rect: [1, 2, 3, 4], matrix: [2, 0, 0, 3, 5, 6], originPx: [7, 8], type: 'x' },
  ];
}

test('alloc-fast: consecutive pack of distinct items is bit-identical', () => {
  const runs = [];
  for (let r = 0; r < 3; r += 1) {
    const plan = { items: defaultItems() };
    const out = packRenderPlan(plan);
    assert.equal(out.instanceCount, 4);
    assert.equal(out.buffer.length, 4 * INSTANCE_STRIDE_FLOATS);
    runs.push(Buffer.from(bytesOf(out.buffer)));
  }
  assert.ok(runs[0].equals(runs[1]));
  assert.ok(runs[1].equals(runs[2]));
});

test('alloc-fast: default quads are frozen shared constants and pack does not mutate fields', () => {
  const bare = { kind: 0 };
  const f1 = renderPlanItemToInstanceFields(bare);
  const f2 = renderPlanItemToInstanceFields(bare);
  assert.equal(f1.aPosSize, f2.aPosSize, 'default aPosSize reuses the frozen constant');
  assert.equal(f1.aRadius, f2.aRadius);
  assert.equal(f1.aRadiusY, f2.aRadiusY);
  assert.equal(f1.aExtra, f2.aExtra);
  assert.equal(f1.aClipRect, f2.aClipRect);
  assert.equal(f1.aUVRect, f2.aUVRect);
  assert.equal(f1.aColor, f2.aColor);
  assert.equal(f1.aBorderColor, f2.aBorderColor);
  for (const key of ['aPosSize', 'aRadius', 'aRadiusY', 'aExtra', 'aClipRect', 'aUVRect', 'aColor', 'aBorderColor']) {
    assert.ok(Object.isFrozen(f1[key]), `${key} default must be frozen`);
  }
  // aParams stays a fresh array so packRenderPlan can stamp clip slots.
  assert.notEqual(f1.aParams, f2.aParams);

  const buffer = new Float32Array(2 * INSTANCE_STRIDE_FLOATS);
  const snapshot = JSON.stringify(f1);
  writeInstance(buffer, 0, f1);
  assert.equal(JSON.stringify(f1), snapshot, 'writeInstance must not write into fields');
  // Calling pack after writeInstance with a shared default still yields the same bytes.
  const before = Buffer.from(bytesOf(packRenderPlan({ items: [bare, bare] }).buffer));
  writeInstance(buffer, 1, renderPlanItemToInstanceFields(bare));
  const after = Buffer.from(bytesOf(packRenderPlan({ items: [bare, bare] }).buffer));
  assert.ok(before.equals(after));
});

test('alloc-fast: tampering with inputs or shared defaults never poisons later frames', () => {
  const items = defaultItems();
  const first = Buffer.from(bytesOf(packRenderPlan({ items }).buffer));

  // Mutating caller-owned input arrays must not touch the already-packed frame.
  items[0].rect[0] = 999;
  items[1].radius[1] = 888;
  assert.ok(first.equals(Buffer.from(bytesOf(packRenderPlan({ items: defaultItems() }).buffer))));
  const tampered = Buffer.from(bytesOf(packRenderPlan({ items }).buffer));
  assert.ok(!tampered.equals(first));

  // Writing into returned frozen defaults throws and leaves later packs intact.
  const fields = renderPlanItemToInstanceFields({ kind: 0 });
  assert.throws(() => { fields.aRadius[0] = 123; }, TypeError);
  assert.throws(() => { fields.aPosSize.push(1); }, TypeError);
  assert.ok(first.equals(Buffer.from(bytesOf(packRenderPlan({ items: defaultItems() }).buffer))));

  // Non-frozen defaults (color/borderColor from normalizeColor4 fallback) are fresh per call.
  const c1 = renderPlanItemToInstanceFields({ kind: 0, color: 'bad' });
  const c2 = renderPlanItemToInstanceFields({ kind: 0, color: 'bad' });
  assert.notEqual(c1.aColor, c2.aColor);
  assert.deepEqual(c1.aColor, [0, 0, 0, 1]);
});
