import test from 'node:test';
import assert from 'node:assert/strict';

import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { expandShadowSpecs } from '../../src/air-render/batch.mjs';
import { packRenderPlan } from '../../src/air-runtime/render-plan-pack.mjs';
import { INSTANCE_ATTRIBS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createMockGL2, fetchInstancedAttribute } from './mock-gl.mjs';

const VP = Object.freeze({ width: 800, height: 600, dpr: 1 });
const LOC = Object.fromEntries(INSTANCE_ATTRIBS.map((a) => [a.name, a.location]));
const ROUNDED = { radius: [8, 8, 8, 8], radiusY: [8, 8, 8, 8] };
const UNIFORM = { borderWidth: 2, extra: [2, 0, 0, 0], borderWidths: [2, 2, 2, 2] };

function item(x, overrides = {}) {
  return {
    kind: RENDER_KIND.BOX, role: 'border', rect: [x, 0, 20, 20], radius: [0, 0, 0, 0], radiusY: [0, 0, 0, 0],
    color: [0.2, 0.4, 0.6, 1], borderColor: [1, 0, 0, 1], borderWidth: 1, extra: [1, 0, 0, 0], borderStyle: 1,
    matrix: [1, 0, 0, 1, 0, 0], clipRect: [0, 0, VP.width, VP.height], uvRect: [0, 0, 1, 1], texOrAtlasPage: 0,
    textureRef: 0, auxHandle: -1, opacity: 1, flags: 0, ...overrides,
  };
}

function tri(ox) {
  return { type: 'polygon', fillRule: 'nonzero', points: [{ x: ox, y: 0 }, { x: ox + 40, y: 0 }, { x: ox + 20, y: 40 }] };
}

function mount(items) {
  const plan = { items, gradTable: null };
  const packed = packRenderPlan(plan);
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl, width: VP.width, height: VP.height });
  let repackCalls = 0;
  const original = renderer._repackLegacyPlanItems.bind(renderer);
  renderer._repackLegacyPlanItems = (...args) => { repackCalls += 1; return original(...args); };
  const buffer = new Float32Array(packed.buffer);
  const input = {
    ...plan, instances: buffer, count: packed.instanceCount,
    instanceCount: packed.instanceCount, gradTable: packed.gradTable || null,
  };
  let seen = 0;
  const draw = () => {
    const before = repackCalls;
    renderer.drawPlan(input, { ...packed, buffer });
    const draws = gl.state.draws.slice(seen).filter((d) => d.type === 'drawArraysInstanced');
    seen = gl.state.draws.length;
    const out = [];
    for (const d of draws) {
      for (let i = 0; i < d.instances; i += 1) {
        const f = (a) => fetchInstancedAttribute(d, LOC[a], i).join(',');
        out.push([f('aPosSize'), f('aRadius'), f('aParams'), f('aExtra'), f('aBorderColor')]);
      }
    }
    return { repacked: repackCalls - before, instances: out, snapshot: JSON.stringify(out) };
  };
  return { renderer, draw };
}

const expectedCount = (items) => items.reduce((n, it) => n + expandShadowSpecs(it).length, 0);

test('M809 canonicalization predicates: direct fast path, carrier repack parity across draws', () => {
  const plainItems = [item(0), item(30, UNIFORM), item(60, ROUNDED)];
  const plain = mount(plainItems);
  try {
    for (let k = 0; k < 3; k += 1) {
      const res = plain.draw();
      assert.equal(res.repacked, 0, 'uniform/plain/rounded items stay on the direct fast path');
      assert.equal(res.instances.length, plainItems.length);
    }
  } finally { plain.renderer.dispose(); }

  const items = [
    item(0), item(30, UNIFORM), item(60, ROUNDED),
    item(90, { borderWidth: 4, extra: [4, 0, 0, 0], borderWidths: [1, 2, 3, 4] }),
    item(120, {
      borderWidth: 1, borderWidths: [1, 1, 1, 1],
      borderColors: [[1, 0, 0, 1], [0, 1, 0, 1], [0, 0, 1, 1], [1, 1, 0, 1]],
    }),
    item(150, { resolvedClipPath: tri(150) }),
  ];
  const expected = expectedCount(items);
  assert.ok(expected > items.length, 'non-uniform carriers expand through the canonical repack');
  const m = mount(items);
  try {
    const first = m.draw();
    assert.equal(first.repacked, 1);
    assert.equal(first.instances.length, expected);
    assert.ok(first.instances.every((row) => row[2].split(',')[0] === String(RENDER_KIND.BOX)));
    const second = m.draw();
    const third = m.draw();
    assert.equal(second.repacked, 1);
    assert.equal(third.repacked, 1);
    assert.equal(second.snapshot, first.snapshot, 'second draw matches the first');
    assert.equal(third.snapshot, first.snapshot, 'third draw matches the first');
    const fresh = mount(structuredClone(items));
    try { assert.equal(fresh.draw().snapshot, first.snapshot, 'fresh renderer on a cloned plan matches'); }
    finally { fresh.renderer.dispose(); }
  } finally { m.renderer.dispose(); }

  const mutable = item(30, { ...UNIFORM, borderWidths: [2, 2, 2, 2] });
  const mutItems = [item(0), mutable, item(60, ROUNDED)];
  const mut = mount(mutItems);
  try {
    const base = mut.draw();
    assert.equal(base.repacked, 0);
    assert.equal(base.instances.length, mutItems.length);
    mutable.borderWidths[1] = 0;
    const changed = mut.draw();
    assert.equal(changed.repacked, 1, 'modified border-width item repacks on the next draw');
    assert.equal(changed.instances.length, expectedCount(mutItems));
    assert.ok(changed.instances.length > mutItems.length);
    mutable.borderWidths[1] = 2;
    const restored = mut.draw();
    assert.equal(restored.repacked, 0, 'restoring uniform widths returns to the fast path');
    assert.equal(restored.snapshot, base.snapshot, 'restored draw matches the original uniform snapshot');
  } finally { mut.renderer.dispose(); }
});
