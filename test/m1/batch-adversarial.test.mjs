// M206 二次对抗复核回归：实例池/参数表/裁剪内联边界与非法输入诚实拒绝。
// 纯 Node 证据；不冒充浏览器像素门。浏览器重验证未做（见 batch-prototype-static 的报告自洽门）。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  V_FLOATS,
  V_STRIDE,
  normalizeRadii,
  normalizeInsets,
  computeRingGeometry,
  packFillInstance,
  packRingInstance,
  packGradientInstance,
  makeBatchKey,
  buildRuns,
} from '../../prototypes/batch/instance-layout.mjs';
import { InstancePool } from '../../prototypes/batch/instance-pool.mjs';
import { ClipInterner } from '../../prototypes/batch/clip-intern.mjs';
import {
  buildGradientSpec,
  encodeGradientRow,
  decodeGradientRow,
  gradientLineLength,
  ParamTableBuilder,
} from '../../prototypes/batch/param-table.mjs';
import {
  buildSceneModel,
  buildSlotInstance,
  computeOrderSlots,
  rgbaFromHex,
  progressWidthFor,
} from '../../prototypes/batch/scene-spec.mjs';

const inst = (id) => { const a = new Float32Array(V_FLOATS); a[0] = id; return a; };

test('M206: InstancePool.addSlot rejects bad length without consuming capacity', () => {
  const pool = new InstancePool(2);
  assert.throws(() => pool.addSlot(new Float32Array(3)), RangeError);
  assert.equal(pool.slotCount, 0);
  assert.equal(pool.addSlot(inst(1)), 0);
  assert.equal(pool.addSlot(inst(2)), 1);
  assert.throws(() => pool.addSlot(inst(3)), RangeError);
});

test('M206: InstancePool.setOrder is atomic on invalid order (duplicate / out-of-range)', () => {
  const pool = new InstancePool(3);
  pool.addSlot(inst(10)); pool.addSlot(inst(20)); pool.addSlot(inst(30));
  pool.setOrder([0, 1, 2]);
  pool.flush();
  const snap = () => ({
    order: [...pool.order],
    slotToPack: Array.from(pool.slotToPack),
    packToSlot: Array.from(pool.packToSlot),
    packed: [pool.packedF32[0], pool.packedF32[V_FLOATS], pool.packedF32[2 * V_FLOATS]],
    fullRepack: pool.fullRepack,
    orderChanges: pool.stats.orderChanges,
  });
  const before = snap();
  assert.throws(() => pool.setOrder([0, 0, 1]), RangeError);
  assert.deepEqual(snap(), before);
  assert.throws(() => pool.setOrder([0, 1, 7]), RangeError);
  assert.deepEqual(snap(), before);
  // Pending dirty block survives a failed setOrder and still flushes to the right packed offset.
  pool.writeInstance(1, inst(21));
  assert.throws(() => pool.setOrder([2, 2, 0]), RangeError);
  assert.deepEqual(pool.flush(), [{ byteOffset: V_STRIDE, byteLength: 16 }]);
  assert.equal(pool.packedF32[V_FLOATS], 21);
  // Shorter order repacks fully and stale pack mappings are cleared.
  pool.setOrder([1]);
  assert.deepEqual(pool.flush(), [{ byteOffset: 0, byteLength: V_STRIDE }]);
  assert.equal(pool.slotToPack[0], -1);
  assert.equal(pool.slotToPack[2], -1);
  assert.throws(() => { pool.writeInstance(0, inst(99)); pool.flush(); }, Error);
});

test('M206: InstancePool.writeInstance rejects non-finite source values honestly', () => {
  const pool = new InstancePool(1);
  pool.addSlot(new Float32Array(V_FLOATS));
  pool.setOrder([0]);
  pool.flush();
  const nanSrc = new Float32Array(V_FLOATS); nanSrc[5] = NaN;
  assert.throws(() => pool.writeInstance(0, nanSrc), RangeError);
  const infSrc = new Float32Array(V_FLOATS); infSrc[0] = Infinity;
  assert.throws(() => pool.writeInstance(0, infSrc), RangeError);
  assert.equal(pool.slotF32[0], 0);
  assert.deepEqual(pool.flush(), []);
});

test('M206: normalizeRadii clamps negatives and rejects non-finite in every form', () => {
  assert.deepEqual(normalizeRadii([-1, 2, -3, 4, -5, 6, -7, 8]), [[0, 2], [0, 4], [0, 6], [0, 8]]);
  assert.deepEqual(normalizeRadii([-1, [-2, 3], 4, [-5, -6]]), [[0, 0], [0, 3], [4, 4], [0, 0]]);
  assert.throws(() => normalizeRadii([1, 2, 3, 4, 5, 6, 7, NaN]), RangeError);
  assert.throws(() => normalizeRadii([1, 2, 3, 4, 5, 6, 7, Infinity]), RangeError);
  assert.throws(() => normalizeRadii([1, 2, 3, NaN]), RangeError);
  assert.throws(() => packFillInstance({ rect: [0, 0, 10, 10], radii: [1, 2, 3, 4, 5, 6, 7, NaN], color: [1, 1, 1, 1] }), RangeError);
});

test('M206: normalizeInsets/ring geometry reject falsy non-numbers; opacity/covPow must be finite', () => {
  assert.deepEqual(normalizeInsets({ left: undefined, top: 2 }), [0, 2, 0, 0]);
  assert.throws(() => normalizeInsets({ left: NaN }), RangeError);
  assert.throws(() => normalizeInsets({ left: null }), RangeError);
  assert.throws(() => normalizeInsets({ left: false }), RangeError);
  assert.throws(() => normalizeInsets({ left: '' }), RangeError);
  assert.throws(() => computeRingGeometry([NaN, 0, 100, 100], 5, 2), RangeError);
  assert.throws(() => computeRingGeometry([0, 0], 5, 2), TypeError);
  assert.throws(() => packFillInstance({ rect: [0, 0, 10, 10], color: [1, 1, 1, 1], opacity: NaN }), RangeError);
  assert.throws(() => packFillInstance({ rect: [0, 0, 10, 10], color: [1, 1, 1, 1], covPow: Infinity }), RangeError);
  assert.throws(() => packRingInstance({ rect: [0, 0, 10, 10], color: [1, 1, 1, 1], opacity: Infinity }), RangeError);
});

test('M206: packGradientInstance keeps paramRow in exact f32 range; makeBatchKey(null) rejected', () => {
  assert.throws(() => packGradientInstance({ rect: [0, 0, 10, 10], paramRow: 0x1000000 }), RangeError);
  const ok = packGradientInstance({ rect: [0, 0, 10, 10], paramRow: 0xffffff });
  assert.equal(ok[144 / 4 + 3], 0xffffff);
  assert.throws(() => makeBatchKey(null), TypeError);
  assert.deepEqual(makeBatchKey(undefined), { w0: 0, w1: 0, w2: 0 });
});

test('M206: buildRuns rejects malformed keys instead of collapsing them to zero keys', () => {
  assert.throws(() => buildRuns([0], () => null), TypeError);
  assert.throws(() => buildRuns([0], () => undefined), TypeError);
  assert.throws(() => buildRuns([0], () => 'key'), TypeError);
  assert.throws(() => buildRuns([0, 1], () => [1, 2]), TypeError);
  assert.throws(() => buildRuns([0], () => ({ w0: NaN, w1: 0, w2: 0 })), RangeError);
  assert.throws(() => buildRuns([0], () => ({ w0: 1.5, w1: 0, w2: 0 })), RangeError);
  assert.throws(() => buildRuns([0], () => ({ w0: 1 })), RangeError);
  assert.throws(() => buildRuns([0], () => ({ w0: -1, w1: 0, w2: 0 })), RangeError);
  // Valid keys still merge as before.
  const keyA = makeBatchKey({ clipSetId: 1 });
  const runs = buildRuns([0, 1], () => keyA);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].count, 2);
});

test('M206: ParamTableBuilder.addRow rejects non-finite row content', () => {
  const builder = new ParamTableBuilder();
  const nanRow = new Float32Array(128); nanRow[5] = NaN;
  assert.throws(() => builder.addRow(nanRow), RangeError);
  assert.equal(builder.rowCount, 0);
  assert.throws(() => builder.addRow('x'.repeat(128)), RangeError);
  const okRow = new Float32Array(128); okRow[0] = 1;
  assert.equal(builder.addRow(okRow), 0);
});

test('M206: decodeGradientRow rejects fractional/NaN stopCount instead of rounding silently', () => {
  const spec = buildGradientSpec({ box: [10, 10], stops: [{ color: [1, 1, 1, 1], pos: 0 }, { color: [0, 0, 0, 1], pos: 1 }] });
  const fractional = encodeGradientRow(spec);
  fractional[12] = 2.6;
  assert.throws(() => decodeGradientRow(fractional), Error);
  const nanCount = encodeGradientRow(spec);
  nanCount[12] = NaN;
  assert.throws(() => decodeGradientRow(nanCount), Error);
  const valid = decodeGradientRow(encodeGradientRow(spec));
  assert.equal(valid.stopCount, 2);
});

test('M206: gradient spec/encode reject negative box dims, out-of-range pos and negative len', () => {
  assert.throws(() => buildGradientSpec({ box: [-10, 10], stops: [{ color: [1, 1, 1, 1], pos: 0 }, { color: [0, 0, 0, 1], pos: 1 }] }), RangeError);
  assert.throws(() => buildGradientSpec({ box: [10, 10], stops: [{ color: [1, 1, 1, 1], pos: 0 }, { color: [0, 0, 0, 1], pos: 1.5 }] }), RangeError);
  assert.throws(() => gradientLineLength(NaN, 10, [0, 1]), RangeError);
  assert.throws(() => gradientLineLength(10, 10, [1]), TypeError);
  assert.throws(() => gradientLineLength(10, 10, null), TypeError);
  assert.throws(() => encodeGradientRow({ box: [10, 10], dir: [0, 1], len: -1, stops: [{ color: [1, 1, 1, 1], pos: 0 }, { color: [0, 0, 0, 1], pos: 10 }] }), RangeError);
  assert.throws(() => encodeGradientRow({ box: [10, 10], dir: [0, 1], len: 10, stops: [{ color: [1, 1, 1, 1], pos: -5 }, { color: [0, 0, 0, 1], pos: 10 }] }), RangeError);
  // Typed-array box/dir are accepted uniformly (Array.from copies values).
  const row = encodeGradientRow({ box: new Float32Array([10, 20]), dir: new Float32Array([0, 1]), len: 20, stops: [{ color: [1, 0, 0, 1], pos: 0 }, { color: [0, 0, 1, 1], pos: 20 }] });
  assert.equal(row[4], 10);
  assert.equal(row[5], 20);
});

test('M206: ClipInterner template list is a copy; failed intern leaves stats untouched', () => {
  const interner = new ClipInterner();
  interner.internChain([{ rect: [0, 0, 10, 10], radii: 5 }]);
  const shapes = interner.getTemplateShapes();
  shapes.push({ fake: true });
  shapes.length = 0;
  assert.equal(interner.shapeCount, 1);
  assert.equal(interner.snapshot().shapes.length, 1);
  assert.throws(() => interner.intern(0, { rect: [NaN, 0, 1, 1], radii: 0 }), RangeError);
  assert.deepEqual(interner.stats, {
    shapeLookups: 1, shapeHits: 0, shapeMisses: 1,
    clipSetLookups: 1, clipSetHits: 0, clipSetMisses: 1,
  });
  assert.equal(interner.getClipSet(0).shapeCount, 0);
});

test('M206: scene-spec guards reject unknown clip, bad alpha and out-of-range progress', () => {
  assert.throws(() => computeOrderSlots([{ clip: 'weird' }]), RangeError);
  assert.throws(() => computeOrderSlots(null), TypeError);
  assert.throws(() => rgbaFromHex('#ff0000', NaN), RangeError);
  assert.throws(() => rgbaFromHex('#ff0000', Infinity), RangeError);
  assert.throws(() => progressWidthFor(2), RangeError);
  assert.throws(() => progressWidthFor(-1), RangeError);
  assert.throws(() => progressWidthFor(NaN), RangeError);
  assert.equal(progressWidthFor(0.5), 177);
  assert.deepEqual(rgbaFromHex('ff0000'), [1, 0, 0, 1]);
});

test('M206 r2: computeOrderSlots rejects prototype-chain clip names', () => {
  for (const clip of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf']) {
    assert.throws(() => computeOrderSlots([{ clip }]), RangeError, `clip ${clip}`);
  }
  assert.throws(() => computeOrderSlots([{ clip: 'inner' }, { clip: 'toString' }, { clip: 'none' }]), RangeError);
  assert.deepEqual(
    computeOrderSlots([{ clip: 'inner' }, { clip: 'none' }, { clip: 'outer' }, { clip: 'none' }]),
    [1, 3, 2, 0],
  );
});

test('M206 r2: InstancePool.addSlot rejects non-finite initial values without consuming capacity', () => {
  const pool = new InstancePool(2);
  const nanInit = new Float32Array(V_FLOATS); nanInit[0] = NaN;
  assert.throws(() => pool.addSlot(nanInit), RangeError);
  const infInit = new Float32Array(V_FLOATS); infInit[5] = Infinity;
  assert.throws(() => pool.addSlot(infInit), RangeError);
  const arrInit = new Array(V_FLOATS).fill(0); arrInit[3] = -Infinity;
  assert.throws(() => pool.addSlot(arrInit), RangeError);
  assert.equal(pool.slotCount, 0);
  assert.equal(pool.stats.slotAdds, 0);
  assert.ok(pool.slotF32.every((v) => v === 0));
  assert.equal(pool.addSlot(inst(7)), 0);
  assert.equal(pool.slotCount, 1);
  assert.equal(pool.slotF32[0], 7);
});

test('M206 r2: normalizeInsets treats 4-element typed arrays as insets and rejects non-finite entries', () => {
  assert.deepEqual(normalizeInsets(new Float32Array([1, 2, 3, 4])), [1, 2, 3, 4]);
  assert.deepEqual(normalizeInsets(new Float64Array([4, 3, 2, 1])), [4, 3, 2, 1]);
  assert.throws(() => normalizeInsets(new Float32Array([NaN, 0, 0, 0])), RangeError);
  assert.throws(() => normalizeInsets(new Float32Array([0, 0, 0, Infinity])), RangeError);
  assert.throws(() => normalizeInsets(new Float32Array(3)), TypeError);
  const ring = packRingInstance({ rect: [0, 0, 100, 100], radii: 10, color: [1, 1, 1, 1], insets: new Float32Array([2, 3, 4, 5]) });
  assert.deepEqual(Array.from(ring.subarray(24, 28)), [2, 3, 4, 5]);
  assert.deepEqual(normalizeInsets({ left: 1 }), [1, 0, 0, 0]);
});

test('M206: repeated scene builds are deterministic (packed bytes identical across runs)', () => {
  const buildAll = () => {
    const model = buildSceneModel();
    return model.slots.map((slot) => {
      const bytes = buildSlotInstance(slot, { selectedCard: 1, progress: 0.62 });
      return Array.from(bytes, (v) => (Object.is(v, -0) ? 0 : v));
    });
  };
  assert.deepEqual(buildAll(), buildAll());
  const first = buildSceneModel();
  first.slots[0].name = 'MUTATED';
  assert.equal(buildSceneModel().slots[0].name, 'panel.bg');
});
