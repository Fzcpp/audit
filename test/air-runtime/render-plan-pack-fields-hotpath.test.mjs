import test from 'node:test';
import assert from 'node:assert/strict';

import {
  INSTANCE_FLAGS,
  packRenderPlan,
  renderPlanItemToInstanceFields,
} from '../../src/air-runtime/render-plan-pack.mjs';
import { INSTANCE_STRIDE_FLOATS, writeInstance } from '../../src/air-contracts/instance-layout.mjs';
import { ClipShapeTableBuilder } from '../../src/air-render/batch.mjs';
import { finiteOr } from '../../src/air-runtime/style-record-v2-normalize.mjs';

function bytesOf(ta) {
  return Buffer.from(ta.buffer, ta.byteOffset, ta.byteLength);
}

// Reference oracle: the pre-optimization packRenderPlan loop, expressed only
// through the public fields mapper + writeInstance contract. The direct
// Float32Array writer must stay byte-identical to this for every item shape.
function referencePack(items, clipEntries = null) {
  const buffer = new Float32Array(items.length * INSTANCE_STRIDE_FLOATS);
  let builder = null;
  let clipped = false;
  for (let i = 0; i < items.length; i += 1) {
    const fields = renderPlanItemToInstanceFields(items[i]);
    if (clipEntries !== null) {
      clipped = true;
      const entry = clipEntries[i];
      const params = fields.aParams;
      if (entry.shape !== null && entry.shape !== undefined) {
        if (builder === null) builder = new ClipShapeTableBuilder();
        const slot = builder.addShape(entry.shape);
        if (slot >= 0) {
          params[2] = slot;
          params[3] = Math.round(finiteOr(params[3], 0)) | INSTANCE_FLAGS.CLIP_PATH;
        } else {
          params[3] = Math.round(finiteOr(params[3], 0)) & ~INSTANCE_FLAGS.CLIP_PATH;
          params[2] = -1;
        }
      } else if (entry.slot !== null) {
        params[2] = entry.slot;
        params[3] = Math.round(finiteOr(params[3], 0)) | INSTANCE_FLAGS.CLIP_PATH;
      }
    }
    writeInstance(buffer, i, fields);
  }
  return { buffer, clipTable: clipped && builder !== null ? builder.build() : null };
}

function edgeCorpus() {
  return [
    {},
    { kind: 0 },
    { rect: [10, 20, 30, 40], color: [0.2, 0.4, 0.6, 1], kind: 1 },
    { rect: ['10', -4, 3.5, 0], color: { r: 1.2, g: -0.3, b: 0.5, a: 0.9 }, kind: '2', texOrAtlasPage: 3 },
    { rect: [1, 2, 3], color: [1], borderColor: [0, 0, 0], kind: 1 },
    { rect: new Float32Array([1, 2, 3, 4]), color: new Float32Array([0.5, 0.5, 0.5, 0.5]), kind: 1 },
    { rect: [1, 2, 3, 4], color: 'bad', borderColor: 'bad', kind: 1 },
    { rect: [5, 6, 7, 8], color: [NaN, 0, 0, 1], borderColor: { r: 1, g: 0, b: 0, a: NaN }, kind: 1 },
    { rect: [1, 2, 3, 4], color: [0.1, 0.2, 0.3], borderColor: { r: 1, g: 0, b: 0 }, kind: 1 },
    { rect: [1, 2, 3, 4], matrix: [2, 0, 0, 3, 5, 6], radius: [1, 2, 3, 4], kind: 1 },
    { rect: [1, 2, 3, 4], matrix: ['2', 0, NaN, 3, 5, 6], radius: [-1, 2, 3, 4], kind: 1 },
    { rect: [1, 2, 3, 4], matrix: [1, 0, 0], radius: [1, 2, 3, 4], kind: 1 },
    { rect: [1, 2, 3, 4], radius: [1, 2, 3, 4], radiusY: [5, 6, 7, 8], kind: 1 },
    { rect: [1, 2, 3, 4], radiusY: [5, 6, 7, 8], kind: 1 },
    { rect: [1, 2, 3, 4], extra: [1, 2, 3, 4], kind: 1 },
    { rect: [1, 2, 3, 4], extra: [0, 1, 7, 0], borderStyle: 'dashed', kind: 1 },
    { rect: [1, 2, 3, 4], extra: [0, 2, 0, 0], borderStyle: 'dotted', borderWidths: [1, 1, 1, 1], kind: 1 },
    { rect: [1, 2, 3, 4], extra: [0, 1, 0, 0], borderStyle: 'dashed', borderWidths: [1, 2, 3, 4], kind: 1 },
    { rect: [1, 2, 3, 4], borderStyle: 'dashed', kind: 0 },
    { rect: [1, 2, 3, 4], borderStyle: 'dashed', uvRect: [0.1, 0.2, 0.3, 0.4], kind: 1 },
    { rect: [1, 2, 3, 4], aExtra: [9, 8, 7, 6], borderStyle: 'solid', kind: 1 },
    { rect: [1, 2, 3, 4], aExtra: [9, 1, 7, 6], borderWidths: [2, 2, 2, 2], kind: 1 },
    { rect: [1, 2, 3, 4], extra: [1, 1, 0, 0], role: 'shadow', borderStyle: 'dashed', kind: 1 },
    { rect: [1, 2, 3, 4], extra: [1, 1, 0, 0], flags: INSTANCE_FLAGS.OUTER_SHADOW, kind: 1 },
    { rect: [1, 2, 3, 4], clipRect: [0, 0, 100, 100], kind: 1 },
    { rect: [1, 2, 3, 4], clipRect: ['0', 1, 2, 3], kind: 1 },
    { kind: 5, glyphUvs: [0.1, 0.2, 0.3, 0.4], textStroke: { width: 2, color: [0, 0, 1, 1] } },
    { kind: 5, uvRect: [0.5, 0.5, 0.5, 0.5], textStroke: { widthPx: '3', strokeColor: { r: 1, g: 1, b: 1, a: 1 } } },
    { kind: 5, glyphUvs: [0.1, 0.2, 0.3], textStroke: { width: 0, color: [0, 0, 1, 1] } },
    { kind: 5, textStroke: { width: 2, color: [0, 0, 0, 0] } },
    { kind: 5, textStroke: { width: -1, color: [0, 0, 1, 1] } },
    { kind: 5, textStroke: null },
    { rect: [1, 2, 3, 4], transformOrigin: 'center', kind: 1 },
    { rect: [1, 2, 3, 4], transformOrigin: 'right bottom', kind: 1 },
    { rect: [1, 2, 3, 4], origin: { x: '25%', y: 10 }, kind: 1 },
    { rect: [1, 2, 3, 4], origin: 'bad-token', kind: 1 },
    { rect: [1, 2, 3, 4], transformOrigin: '10px 20px', originPx: [7, 8], kind: 1 },
    { rect: [1, 2, 3, 4], originX: 5, originY: '6', kind: 1 },
    { rect: [1, 2, 3, 4], originX: NaN, kind: 1 },
    { rect: [1, 2, 3, 4], texOrAtlasPage: -2, auxHandle: 7, flags: 3, textureRef: 4, kind: 2 },
    { rect: [1, 2, 3, 4], textureRef: 4, auxHandle: -0, flags: 0, kind: 2 },
    { rect: [1, 2, 3, 4], color: [0, 0, 0, 0], borderColor: [1, 1, 1, 1], kind: 0 },
  ];
}

test('hotpath: direct pack writer is byte-identical to fields + writeInstance oracle', () => {
  const items = edgeCorpus();
  const packed = packRenderPlan({ items });
  const ref = referencePack(items);
  assert.equal(packed.instanceCount, items.length);
  assert.equal(packed.floatLength, items.length * INSTANCE_STRIDE_FLOATS);
  assert.ok(bytesOf(packed.buffer).equals(bytesOf(ref.buffer)), 'packed buffer must match fields oracle byte-for-byte');
  assert.equal(packed.clipTable, undefined);
});

test('hotpath: target buffer reuse and repeated packs stay byte-identical', () => {
  const items = edgeCorpus();
  const floatLength = items.length * INSTANCE_STRIDE_FLOATS;
  const target = new Float32Array(floatLength + 8);
  target.fill(12345);
  const first = packRenderPlan({ items }, { target });
  assert.equal(first.buffer, target);
  const snapshot = Buffer.from(target.buffer, 0, floatLength * 4).toString('hex');
  const second = packRenderPlan({ items }, { target });
  assert.equal(Buffer.from(second.buffer.buffer, 0, floatLength * 4).toString('hex'), snapshot);
  assert.ok(Buffer.from(first.buffer.buffer, 0, floatLength * 4).equals(bytesOf(referencePack(items).buffer)));
  assert.equal(target[floatLength], 12345, 'trailing target floats stay untouched');
});

test('hotpath: clip-path stamping stays byte-identical and shares clip table slots', () => {
  const polygon = { type: 'polygon', fillRule: 'evenodd', points: [[0, 0], [10, 0], [10, 10]] };
  const circle = { type: 'circle', center: [5, 5], radius: 3 };
  const items = [
    { rect: [0, 0, 10, 10], resolvedClipPath: polygon, kind: 1 },
    { rect: [0, 0, 10, 10], resolvedClipPath: polygon, kind: 1 },
    { rect: [0, 0, 10, 10], clipSlot: 3, kind: 1 },
    { rect: [0, 0, 10, 10], kind: 1 },
    { rect: [0, 0, 10, 10], resolvedClipPath: circle, kind: 1 },
  ];
  const entries = [
    { shape: polygon, slot: null },
    { shape: polygon, slot: null },
    { shape: null, slot: 3 },
    { shape: null, slot: null },
    { shape: circle, slot: null },
  ];
  const packed = packRenderPlan({ items });
  const ref = referencePack(items, entries);
  assert.ok(bytesOf(packed.buffer).equals(bytesOf(ref.buffer)), 'clip-stamped buffer must match oracle');
  assert.ok(packed.clipTable, 'clipTable descriptor must be returned');
  assert.equal(packed.clipTable.shapeCount, ref.clipTable.shapeCount);
  assert.ok(Buffer.from(packed.clipTable.data.buffer).equals(Buffer.from(ref.clipTable.data.buffer)));
  assert.equal(packed.buffer[20 + 2] | 0, 0, 'first polygon takes slot 0');
  assert.equal(packed.buffer[23] | 0, INSTANCE_FLAGS.CLIP_PATH | 0);
  assert.equal(packed.buffer[2 * INSTANCE_STRIDE_FLOATS + 22] | 0, 3, 'explicit clipSlot is stamped');
});

test('hotpath: invalid clip shape fails closed to rect-only like the oracle', () => {
  const items = [
    { rect: [0, 0, 10, 10], resolvedClipPath: { type: 'bogus' }, kind: 1, flags: INSTANCE_FLAGS.CLIP_PATH },
  ];
  const packed = packRenderPlan({ items });
  const ref = referencePack(items, [{ shape: { type: 'bogus' }, slot: null }]);
  assert.ok(bytesOf(packed.buffer).equals(bytesOf(ref.buffer)));
  assert.equal(packed.buffer[22], -1);
  assert.equal(packed.buffer[23] & INSTANCE_FLAGS.CLIP_PATH, 0);
});

test('hotpath: custom writeInstance still receives mapped fields and matches output', () => {
  const items = edgeCorpus();
  const seen = [];
  const defaultWrite = writeInstance;
  const custom = packRenderPlan({ items }, {
    writeInstance(buffer, i, fields) {
      seen.push(fields);
      defaultWrite(buffer, i, fields);
    },
  });
  assert.equal(seen.length, items.length);
  for (let i = 0; i < items.length; i += 1) {
    assert.deepEqual(seen[i], renderPlanItemToInstanceFields(items[i]));
  }
  assert.ok(bytesOf(custom.buffer).equals(bytesOf(referencePack(items).buffer)));
});

test('hotpath: invalid item throws the same TypeError as the fields mapper', () => {
  assert.throws(
    () => renderPlanItemToInstanceFields(null),
    (err) => err instanceof TypeError && err.message === 'renderPlanItemToInstanceFields: item is required',
  );
  assert.throws(
    () => packRenderPlan({ items: [null] }),
    (err) => err instanceof TypeError && err.message === 'renderPlanItemToInstanceFields: item is required',
  );
});
