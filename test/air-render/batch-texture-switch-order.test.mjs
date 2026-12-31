/**
 * M1294 (wave-25): batch builder flushes on texture switch without
 * reordering overlap.
 *
 * Paint order is instance order. The builder groups *contiguous* runs
 * (batch.firstInstance/count) sharing one texture binding; it must flush
 * (start a new batch) when the texture changes and must never reorder
 * items by texture to improve batching — overlapping sprites from
 * different textures (card back under card front) would draw inverted.
 *
 * The main-texture sampler unit is fixed by the program
 * (`TEXTURE_UNIT_MAIN` in shaders.mjs); what a batch carries is the
 * handle to bind on that unit (`batch.texture` / `textureKey` /
 * `texturePage`). The binding invariant checked here: every instance
 * inside a batch must resolve to that batch's texture — a batch must
 * never bind tex1 for a tex2 quad.
 *
 * Items are minimal specs matching the builder inputs: kind
 * TEXTURE_QUAD / GLYPH / BOX with x-positions encoding item identity so
 * buffer order and draw order can be read back exactly. Overlapping
 * geometry: A at x=0 w=10, B at x=5, C at x=7 — every pair overlaps, so
 * any reordering is a visible z-order inversion.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  RenderBatcher,
  groupInstances,
  writeRenderInstance,
} from '../../src/air-render/batch.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const priorValueProvider = getValueCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url))))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });
setValueCoreAdapterProvider(valueCoreAdapter);
test.after(() => {
  setValueCoreAdapterProvider(priorValueProvider);
});
import {
  RENDER_KIND,
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_ATTRIBS,
} from '../../src/air-contracts/instance-layout.mjs';

const texA = { id: 'texA' };
const texB = { id: 'texB' };

const X_OFF = INSTANCE_ATTRIBS.find((a) => a.name === 'aPosSize').offsetFloats;

function quadAt(x, extra = {}, kind = RENDER_KIND.TEXTURE_QUAD) {
  return { kind, x, y: 0, w: 10, h: 10, ...extra };
}

const abcHandles = () => [
  quadAt(0, { texture: texA }),
  quadAt(5, { texture: texB }),
  quadAt(7, { texture: texA }),
];

/** Instance indices in final draw order: batches in array order, instances in buffer order. */
function drawSequence(result) {
  const seq = [];
  for (const b of result.batches) {
    for (let i = 0; i < b.count; i += 1) seq.push(b.firstInstance + i);
  }
  return seq;
}

function bufferXs(result) {
  return Array.from(
    { length: result.instanceCount },
    (_, i) => result.instances[i * INSTANCE_STRIDE_FLOATS + X_OFF],
  );
}

function assertPaintOrder(result, label = '') {
  const identity = Array.from({ length: result.instanceCount }, (_, i) => i);
  assert.deepEqual(
    drawSequence(result),
    identity,
    `${label} draw order must equal paint order (no texture-based reordering)`,
  );
  let cursor = 0;
  for (const b of result.batches) {
    assert.equal(b.firstInstance, cursor, `${label} batches must be contiguous runs in instance order`);
    cursor += b.count;
  }
  assert.equal(cursor, result.instanceCount, `${label} batches must cover the buffer exactly once`);
}

/**
 * Binding invariant: wherever the expected bound texture is known, the
 * batch containing that instance must bind exactly that handle.
 */
function assertBindsExpectedTextures(result, expectedByInstance, label = '') {
  for (const batch of result.batches) {
    for (let i = 0; i < batch.count; i += 1) {
      const idx = batch.firstInstance + i;
      const expected = expectedByInstance[idx];
      if (expected === undefined) continue;
      assert.equal(
        batch.texture,
        expected,
        `${label} instance ${idx} sits in a batch binding ${batch.texture?.id ?? batch.texture}`
          + ` instead of ${expected?.id ?? expected}`,
      );
    }
  }
}

test('A(tex1) -> B(tex2) -> C(tex1) overlapping: flushes on texture switch, draws A,B,C', () => {
  for (const [label, result] of [
    ['RenderBatcher.batch', new RenderBatcher().batch(abcHandles())],
    ['groupInstances', groupInstances(abcHandles())],
  ]) {
    assert.equal(result.drawCalls, 3, `${label}: texture switch must flush; C must not batch with A across B`);
    assert.deepEqual(
      result.batches.map((b) => b.texture),
      [texA, texB, texA],
      `${label}: per-batch bound texture`,
    );
    assertPaintOrder(result, label);
    assert.deepEqual(bufferXs(result), [0, 5, 7], `${label}: instance buffer order unchanged`);
    assertBindsExpectedTextures(result, [texA, texB, texA], label);
  }
});

test('texturePage 0 -> 1 -> 0 with a textures table binds the per-run handle', () => {
  const items = () => [
    quadAt(0, { texturePage: 0 }),
    quadAt(5, { texturePage: 1 }),
    quadAt(7, { texturePage: 0 }),
  ];
  for (const [label, result] of [
    ['batch', new RenderBatcher().batch(items(), { textures: [texA, texB] })],
    ['group', groupInstances(items(), undefined, { textures: [texA, texB] })],
  ]) {
    assert.equal(result.drawCalls, 3, label);
    assert.deepEqual(
      result.batches.map((b) => [b.texturePage, b.texture]),
      [[0, texA], [1, texB], [0, texA]],
      label,
    );
    assertPaintOrder(result, label);
    assertBindsExpectedTextures(result, [texA, texB, texA], label);
  }
});

test('mixed kinds (GLYPH / TEXTURE_QUAD) flush on texture switch in both directions', () => {
  const items = [
    quadAt(0, { texture: texA }, RENDER_KIND.GLYPH),
    quadAt(5, { texture: texB }, RENDER_KIND.TEXTURE_QUAD),
    quadAt(7, { texture: texA }, RENDER_KIND.GLYPH),
  ];
  const result = new RenderBatcher().batch(items);
  assert.equal(result.drawCalls, 3);
  assert.deepEqual(result.batches.map((b) => b.texture), [texA, texB, texA]);
  assertPaintOrder(result);
  assertBindsExpectedTextures(result, [texA, texB, texA]);
});

test('identical explicit textureKey with different handles never merges (key alone is not a binding)', () => {
  const items = [
    quadAt(0, { texture: texA, textureKey: 'shared' }),
    quadAt(5, { texture: texB, textureKey: 'shared' }),
    quadAt(7, { texture: texA, textureKey: 'shared' }),
  ];
  const result = new RenderBatcher().batch(items);
  assert.equal(result.drawCalls, 3, 'same key must not merge different handles into one binding');
  assert.deepEqual(result.batches.map((b) => b.texture), [texA, texB, texA]);
  assertPaintOrder(result);
  assertBindsExpectedTextures(result, [texA, texB, texA]);
});

test('identical textureKey across pages with a textures table splits and binds per-page handles', () => {
  const items = [
    quadAt(0, { texturePage: 0, textureKey: 'shared' }),
    quadAt(5, { texturePage: 1, textureKey: 'shared' }),
  ];
  const result = groupInstances(items, undefined, { textures: [texA, texB] });
  assert.equal(result.drawCalls, 2);
  assert.deepEqual(
    result.batches.map((b) => [b.texturePage, b.texture]),
    [[0, texA], [1, texB]],
  );
  assertPaintOrder(result);
  assertBindsExpectedTextures(result, [texA, texB]);
});

test('identical textureKey across pages with no resolvable handle splits on page', () => {
  const items = [
    quadAt(0, { texturePage: 0, textureKey: 'shared' }),
    quadAt(5, { texturePage: 1, textureKey: 'shared' }),
  ];
  const result = groupInstances(items);
  assert.equal(result.drawCalls, 2, 'with no handle to prove a shared binding, page remains the flush key');
  assert.deepEqual(result.batches.map((b) => b.texturePage), [0, 1]);
  assertPaintOrder(result);
});

test('a handled item never lands in a null/other binding under a shared key', () => {
  const items = [
    quadAt(0, { textureKey: 'shared' }),
    quadAt(5, { texture: texB, textureKey: 'shared' }),
    quadAt(7, { textureKey: 'shared' }),
  ];
  const result = new RenderBatcher().batch(items);
  assertPaintOrder(result);
  assertBindsExpectedTextures(result, [undefined, texB, undefined]);
  const host = result.batches.find((b) => b.firstInstance <= 1 && 1 < b.firstInstance + b.count);
  assert.equal(host.texture, texB, 'the batch containing the texB quad must bind texB');
});

test('different explicit textureKeys split even for the identical handle (declared identity wins)', () => {
  const items = [
    quadAt(0, { texture: texA, textureKey: 'k1' }),
    quadAt(5, { texture: texA, textureKey: 'k2' }),
    quadAt(7, { texture: texA, textureKey: 'k1' }),
  ];
  const result = new RenderBatcher().batch(items);
  assert.equal(result.drawCalls, 3);
  assert.deepEqual(result.batches.map((b) => b.texture), [texA, texA, texA]);
  assertPaintOrder(result);
});

test('one proven shared handle across pages merges under that explicit binding', () => {
  const items = [
    quadAt(0, { texturePage: 0 }),
    quadAt(5, { texturePage: 1 }),
    quadAt(7, { texturePage: 0 }),
  ];
  const result = groupInstances(items, undefined, { textures: [texA, texA] });
  assert.equal(result.drawCalls, 1);
  assert.equal(result.batches[0].texture, texA);
  assert.equal(
    result.batches[0].texturePage,
    -1,
    'mixed pages are reported only when one handle is proven shared',
  );
  assertPaintOrder(result);
  assertBindsExpectedTextures(result, [texA, texA, texA]);
});

test('long alternating overlap run keeps exact paint order (no batching reorders)', () => {
  const texes = [texA, texB, texA, texB, texA];
  const items = texes.map((t, i) => quadAt(i, { texture: t }));
  const result = new RenderBatcher().batch(items);
  assert.equal(result.drawCalls, 5);
  assertPaintOrder(result);
  assert.deepEqual(bufferXs(result), [0, 1, 2, 3, 4]);
  assertBindsExpectedTextures(result, texes);
});

test('a non-textured item between same-texture quads preserves paint order', () => {
  const items = [
    quadAt(0, { texture: texA }),
    { kind: RENDER_KIND.BOX, x: 5, y: 0, w: 10, h: 10 },
    quadAt(7, { texture: texA }),
  ];
  const result = new RenderBatcher().batch(items);
  assertPaintOrder(result);
  assertBindsExpectedTextures(result, [texA, undefined, texA]);
});

test('pre-packed instances flush on per-instance meta texture and keep order', () => {
  const raw = new Float32Array(3 * INSTANCE_STRIDE_FLOATS);
  [0, 5, 7].forEach((x, i) => writeRenderInstance(raw, i, quadAt(x)));
  const result = groupInstances(raw, 3, {
    meta: [{ texture: texA }, { texture: texB }, { texture: texA }],
  });
  assert.equal(result.drawCalls, 3);
  assert.deepEqual(result.batches.map((b) => b.texture), [texA, texB, texA]);
  assertPaintOrder(result);
  assertBindsExpectedTextures(result, [texA, texB, texA]);
});

// An expanding spec (box-shadow copy written before its fill) must not
// shift later specs' caller meta onto the wrong instances: meta is
// indexed per input spec, and every expanded copy inherits its own
// spec's meta.
const shadowBoxTexA = () => ({
  kind: RENDER_KIND.BOX,
  x: 0,
  y: 0,
  w: 10,
  h: 10,
  texture: texA,
  boxShadow: [{ x: 2, y: 2, blur: 4, spread: 0, color: 'rgba(0, 0, 0, 0.5)' }],
});
const quadTexB = () => quadAt(5, { texture: texB });

test('groupInstances: per-spec caller meta stays with its spec when an earlier spec expands', () => {
  const result = groupInstances([shadowBoxTexA(), quadTexB()], undefined, {
    meta: [{ texture: texA }, { texture: texB }],
  });
  assert.equal(result.instanceCount, 3, 'shadow copy + fill + quad');
  assertPaintOrder(result);
  assert.deepEqual(result.batches.map((b) => [b.texture, b.count]), [[texA, 2], [texB, 1]]);
  assertBindsExpectedTextures(result, [texA, texA, texB]);
});

test('RenderBatcher.batch: per-spec caller meta stays with its spec when an earlier spec expands', () => {
  const result = new RenderBatcher().batch([shadowBoxTexA(), quadTexB()], {
    meta: [{ texture: texA }, { texture: texB }],
  });
  assert.equal(result.instanceCount, 3, 'shadow copy + fill + quad');
  assertPaintOrder(result);
  assert.deepEqual(result.batches.map((b) => [b.texture, b.count]), [[texA, 2], [texB, 1]]);
  assertBindsExpectedTextures(result, [texA, texA, texB]);
});

test('spec-carried handles survive shadow expansion without caller meta', () => {
  for (const [label, result] of [
    ['groupInstances', groupInstances([shadowBoxTexA(), quadTexB()])],
    ['RenderBatcher.batch', new RenderBatcher().batch([shadowBoxTexA(), quadTexB()])],
  ]) {
    assert.deepEqual(
      result.batches.map((b) => [b.texture, b.count]),
      [[texA, 2], [texB, 1]],
      label,
    );
    assertPaintOrder(result, label);
    assertBindsExpectedTextures(result, [texA, texA, texB], label);
  }
});
