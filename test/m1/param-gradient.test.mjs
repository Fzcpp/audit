import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PARAM_ROW_FLOATS,
  PARAM_TEXELS_PER_ROW,
  PARAM_ROW_KIND,
  GRADIENT_SLOTS,
  MAX_GRADIENT_STOPS,
  gradientLineLength,
  buildGradientSpec,
  encodeGradientRow,
  decodeGradientRow,
  paramSlotTexel,
  ParamTableBuilder,
} from '../../prototypes/batch/param-table.mjs';
import {
  VERTEX_SHADER,
  FRAGMENT_SHADER,
  VERTEX_ATTRIBUTE_NAMES,
} from '../../prototypes/batch/shader-source.mjs';
import { V_ATTRS, MAX_VEC4_ATTRIBUTES, TOTAL_DECLARED_ATTRIBUTES } from '../../prototypes/batch/instance-layout.mjs';
import {
  buildSceneModel,
  computeOrderSlots,
  buildSlotInstance,
  BASE_STATE,
  UPDATED_STATE,
  progressWidthFor,
  SCENE_WIDTH,
  SCENE_HEIGHT,
} from '../../prototypes/batch/scene-spec.mjs';

const f32 = (value) => new Float32Array([value])[0];
const approx = (actual, expected, eps = 1e-5) => {
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} ~= ${expected}`);
};

test('parameter row layout constants match 03 §3.4: 128 f32, 32 texels, gradient row kind 0x01', () => {
  assert.equal(PARAM_ROW_FLOATS, 128);
  assert.equal(PARAM_TEXELS_PER_ROW, 32);
  assert.equal(PARAM_ROW_KIND.GRADIENT_LINEAR, 0x01);
  assert.equal(GRADIENT_SLOTS.rowKind, 0);
  assert.equal(GRADIENT_SLOTS.fieldCount, 1);
  assert.equal(GRADIENT_SLOTS.versionTag, 2);
  assert.equal(GRADIENT_SLOTS.reserved, 3);
  assert.equal(GRADIENT_SLOTS.boxW, 4);
  assert.equal(GRADIENT_SLOTS.boxH, 5);
  assert.equal(GRADIENT_SLOTS.dirX, 6);
  assert.equal(GRADIENT_SLOTS.dirY, 7);
  assert.equal(GRADIENT_SLOTS.length, 8);
  assert.equal(GRADIENT_SLOTS.originOffX, 9);
  assert.equal(GRADIENT_SLOTS.originOffY, 10);
  assert.equal(GRADIENT_SLOTS.repeat, 11);
  assert.equal(GRADIENT_SLOTS.stopCount, 12);
  assert.equal(GRADIENT_SLOTS.stopBase, 13);
  assert.equal(GRADIENT_SLOTS.stopStride, 5);
  assert.equal(GRADIENT_SLOTS.maxStops, 8);
  assert.equal(13 + 8 * 5 <= PARAM_ROW_FLOATS, true);
  assert.equal(paramSlotTexel(0).texelX, 0);
  assert.equal(paramSlotTexel(0).component, 0);
  assert.equal(paramSlotTexel(13).texelX, 3);
  assert.equal(paramSlotTexel(13).component, 1);
  assert.equal(paramSlotTexel(52).texelX, 13);
  assert.equal(paramSlotTexel(52).component, 0);
  assert.throws(() => paramSlotTexel(128), RangeError);
  assert.throws(() => paramSlotTexel(-1), RangeError);
});

test('buildGradientSpec matches CSS linear-gradient geometry used by the baseline parser', () => {
  const vertical = buildGradientSpec({
    angleDeg: 180,
    box: [108, 148],
    stops: [
      { color: [0.1, 0.2, 0.3, 1], pos: 0 },
      { color: [0.4, 0.5, 0.6, 1], pos: 0.5 },
      { color: [0.7, 0.8, 0.9, 1], pos: 1 },
    ],
  });
  assert.deepEqual(vertical.dir, [0, 1]);
  assert.equal(vertical.len, 148);
  assert.deepEqual(vertical.box, [108, 148]);
  assert.deepEqual(vertical.originOffset, [0, 0]);
  assert.equal(vertical.repeat, 0);
  assert.deepEqual(vertical.stops.map((stop) => stop.pos), [0, 74, 148]);

  const horizontal = buildGradientSpec({
    angleDeg: 90,
    box: [96, 34],
    stops: [
      { color: [1, 0, 0, 1], pos: 0 },
      { color: [0, 0, 1, 1], pos: 1 },
    ],
  });
  assert.deepEqual(horizontal.dir, [1, 0]);
  assert.equal(horizontal.len, 96);
  assert.deepEqual(horizontal.stops.map((stop) => stop.pos), [0, 96]);

  assert.equal(gradientLineLength(120, 60, [0, 1]), 60);
  assert.equal(gradientLineLength(120, 60, [1, 0]), 120);
  assert.equal(gradientLineLength(120, 60, [0.6, 0.8]), Math.abs(120 * 0.6) + Math.abs(60 * 0.8));
  assert.throws(() => buildGradientSpec({ box: [0, 0], stops: [{ color: [1, 1, 1, 1], pos: 0 }, { color: [0, 0, 0, 1], pos: 1 }] }), RangeError);
  assert.throws(() => buildGradientSpec({ box: [10, 10], stops: [{ color: [1, 1, 1, 1], pos: 0 }] }), RangeError);
  assert.throws(() => buildGradientSpec({ box: [10, 10], stops: new Array(9).fill({ color: [1, 1, 1, 1], pos: 0.5 }) }), RangeError);
});

test('encodeGradientRow/decodeGradientRow round-trip a 4-stop linear gradient at 03 §3.4 slots', () => {
  const spec = buildGradientSpec({
    angleDeg: 180,
    box: [108, 148],
    stops: [
      { color: [0.42, 0.18, 0.58, 1], pos: 0 },
      { color: [0.34, 0.15, 0.49, 1], pos: 0.35 },
      { color: [0.23, 0.1, 0.39, 1], pos: 0.7 },
      { color: [0.16, 0.06, 0.27, 1], pos: 1 },
    ],
  });
  const row = encodeGradientRow(spec);
  assert.equal(row instanceof Float32Array, true);
  assert.equal(row.length, 128);
  assert.equal(row[GRADIENT_SLOTS.rowKind], 1);
  assert.equal(row[GRADIENT_SLOTS.fieldCount], 4 * 5);
  assert.equal(row[GRADIENT_SLOTS.versionTag], 1);
  assert.equal(row[GRADIENT_SLOTS.reserved], 0);
  assert.equal(row[GRADIENT_SLOTS.boxW], 108);
  assert.equal(row[GRADIENT_SLOTS.boxH], 148);
  assert.equal(row[GRADIENT_SLOTS.dirX], 0);
  assert.equal(row[GRADIENT_SLOTS.dirY], 1);
  assert.equal(row[GRADIENT_SLOTS.length], 148);
  assert.equal(row[GRADIENT_SLOTS.originOffX], 0);
  assert.equal(row[GRADIENT_SLOTS.originOffY], 0);
  assert.equal(row[GRADIENT_SLOTS.repeat], 0);
  assert.equal(row[GRADIENT_SLOTS.stopCount], 4);

  // Stop i occupies slots 13 + i*5 .. 13 + i*5 + 4 = [r, g, b, a, pos].
  assert.equal(row[13], f32(0.42));
  assert.equal(row[14], f32(0.18));
  assert.equal(row[15], f32(0.58));
  assert.equal(row[16], 1);
  assert.equal(row[17], 0);
  assert.equal(row[13 + 5 * 3], f32(0.16));
  assert.equal(row[13 + 5 * 3 + 4], 148);
  // Unused slots after the last stop stay zero.
  for (let slot = 13 + 4 * 5; slot < PARAM_ROW_FLOATS; slot += 1) assert.equal(row[slot], 0);

  const decoded = decodeGradientRow(row);
  assert.equal(decoded.rowKind, 0x01);
  assert.equal(decoded.fieldCount, 20);
  assert.equal(decoded.versionTag, 1);
  assert.deepEqual(decoded.box, [108, 148]);
  assert.deepEqual(decoded.dir, [0, 1]);
  assert.equal(decoded.len, 148);
  assert.deepEqual(decoded.originOffset, [0, 0]);
  assert.equal(decoded.repeat, 0);
  assert.equal(decoded.stopCount, 4);
  assert.equal(decoded.stops.length, 4);
  approx(decoded.stops[0].color[0], 0.42);
  approx(decoded.stops[1].pos, 0.35 * 148);
  approx(decoded.stops[2].pos, 0.7 * 148);
  assert.equal(decoded.stops[3].pos, 148);
});

test('encodeGradientRow validates stop counts/bounds and row length; decode rejects foreign rows', () => {
  const baseSpec = {
    box: [10, 20],
    dir: [0, 1],
    len: 20,
    originOffset: [1, 2],
    repeat: 5,
    stops: [
      { color: [1, 0, 0, 1], pos: 0 },
      { color: [0, 0, 1, 1], pos: 20 },
    ],
  };
  const row = encodeGradientRow(baseSpec);
  assert.equal(row[GRADIENT_SLOTS.originOffX], 1);
  assert.equal(row[GRADIENT_SLOTS.originOffY], 2);
  assert.equal(row[GRADIENT_SLOTS.repeat], 5);

  assert.throws(() => encodeGradientRow({ ...baseSpec, stops: baseSpec.stops.slice(0, 1) }), RangeError);
  assert.throws(() => encodeGradientRow({ ...baseSpec, stops: new Array(MAX_GRADIENT_STOPS + 1).fill({ color: [1, 1, 1, 1], pos: 0 }) }), RangeError);
  assert.throws(() => encodeGradientRow({ ...baseSpec, stops: [{ color: [1, 1, 1, 1], pos: 0 }, { color: [1, 1, 1, 1], pos: Number.NaN }] }), RangeError);
  assert.throws(() => encodeGradientRow({ ...baseSpec, box: [Number.POSITIVE_INFINITY, 20] }), RangeError);
  assert.throws(() => encodeGradientRow({ ...baseSpec, originOffset: [0] }), TypeError);

  assert.throws(() => decodeGradientRow(new Float32Array(64)), RangeError);
  const wrongKind = encodeGradientRow(baseSpec);
  wrongKind[GRADIENT_SLOTS.rowKind] = 0x02;
  assert.throws(() => decodeGradientRow(wrongKind), Error);
  const badCount = encodeGradientRow(baseSpec);
  badCount[GRADIENT_SLOTS.stopCount] = 0;
  assert.throws(() => decodeGradientRow(badCount), Error);
});

test('ParamTableBuilder packs gradient rows contiguously into a 32-texel RGBA32F table', () => {
  const builder = new ParamTableBuilder();
  const specA = buildGradientSpec({ angleDeg: 180, box: [10, 20], stops: [{ color: [1, 0, 0, 1], pos: 0 }, { color: [0, 1, 0, 1], pos: 1 }] });
  const specB = buildGradientSpec({ angleDeg: 90, box: [30, 40], stops: [{ color: [0, 0, 1, 1], pos: 0 }, { color: [1, 1, 1, 1], pos: 1 }] });
  const rowA = builder.addGradient(specA);
  const rowB = builder.addGradient(specB);
  assert.equal(rowA, 0);
  assert.equal(rowB, 1);
  assert.equal(builder.rowCount, 2);
  const table = builder.build();
  assert.equal(table.width, 32);
  assert.equal(table.height, 2);
  assert.equal(table.floatsPerRow, 128);
  assert.equal(table.rowCount, 2);
  assert.equal(table.data.length, 2 * 128);
  assert.deepEqual(Array.from(table.data.subarray(0, 13)), Array.from(encodeGradientRow(specA).subarray(0, 13)));
  assert.deepEqual(Array.from(table.data.subarray(128, 141)), Array.from(encodeGradientRow(specB).subarray(0, 13)));
  assert.equal(table.data[128 + GRADIENT_SLOTS.boxW], 30);
  assert.throws(() => builder.addRow(new Float32Array(64)), RangeError);
  const empty = new ParamTableBuilder().build();
  assert.equal(empty.height, 1);
  assert.equal(empty.rowCount, 0);
  assert.equal(empty.data.length, 128);
});

test('scene model: 32 slots, 8 gradients (including a 4-stop gradient), clip chains and update key map', () => {
  const model = buildSceneModel();
  assert.equal(model.width, SCENE_WIDTH);
  assert.equal(model.height, SCENE_HEIGHT);
  assert.equal(model.slots.length, 32);
  assert.equal(model.gradients.length, 8);
  assert.equal(model.gradients.filter((gradient) => gradient.spec.stops.length === 4).length, 1);
  assert.equal(model.gradients.find((gradient) => gradient.name === 'card-epic-bg').spec.stops.length, 4);
  for (const gradient of model.gradients) {
    assert.equal(gradient.spec.stops.length >= 2 && gradient.spec.stops.length <= 8, true);
    assert.equal(gradient.index === model.gradients.indexOf(gradient), true);
  }

  // Every gradient slot's rect box matches the gradient row box (static geometry contract).
  for (const slot of model.slots) {
    if (!slot.name.includes('.bg') && !slot.name.includes('.band') && !slot.name.includes('.swipe')) continue;
    if (slot.build) continue;
    const prim = slot.instance[32 / 4 + 3];
    if (Math.trunc(prim) !== 2) continue;
    const paramRow = slot.instance[144 / 4 + 3];
    const gradient = model.gradients[paramRow];
    assert.ok(gradient, `${slot.name} paramRow ${paramRow} must reference a gradient`);
    const rect = [slot.instance[0], slot.instance[1], slot.instance[2], slot.instance[3]];
    assert.equal(rect[2] - rect[0], gradient.box[0], `${slot.name} width must match gradient box`);
    assert.equal(rect[3] - rect[1], gradient.box[1], `${slot.name} height must match gradient box`);
  }

  // Dynamic update slots: selectedCard touches 3 cards x (halo,border,indicator) = 9 slots; progress touches 1.
  assert.equal(model.updateKeys.selectedCard.length, 9);
  assert.deepEqual(
    model.updateKeys.selectedCard.map((index) => model.slots[index].name),
    [
      'card0.halo', 'card0.border', 'card0.indicator',
      'card1.halo', 'card1.border', 'card1.indicator',
      'card2.halo', 'card2.border', 'card2.indicator',
    ],
  );
  assert.deepEqual(model.updateKeys.progress.map((index) => model.slots[index].name), ['progress.fill']);

  // order is grouped by clip rank (none -> outer -> inner) and stable inside each group.
  const order = computeOrderSlots(model.slots);
  assert.equal(order.length, 32);
  const rank = { none: 0, outer: 1, inner: 2 };
  for (let i = 1; i < order.length; i += 1) {
    assert.ok(rank[model.slots[order[i - 1]].clip] <= rank[model.slots[order[i]].clip]);
  }
  assert.equal(model.slots[order[0]].clip, 'none');
  assert.equal(model.slots[order[order.length - 1]].clip, 'inner');

  // Base / updated state drive the expected dynamic fields.
  const progressSlot = model.slots.find((slot) => slot.name === 'progress.fill');
  const baseProgress = buildSlotInstance(progressSlot, { ...BASE_STATE });
  const updatedProgress = buildSlotInstance(progressSlot, { ...UPDATED_STATE });
  assert.equal(progressWidthFor(BASE_STATE.progress), 219);
  assert.equal(progressWidthFor(UPDATED_STATE.progress), 276);
  assert.equal(baseProgress[2] - baseProgress[0], 219);
  assert.equal(updatedProgress[2] - updatedProgress[0], 276);
  assert.equal(baseProgress[3] - baseProgress[1], 14);

  const halo1 = model.slots.find((slot) => slot.name === 'card1.halo');
  const halo2 = model.slots.find((slot) => slot.name === 'card2.halo');
  const baseHalo1 = buildSlotInstance(halo1, { ...BASE_STATE });
  const baseHalo2 = buildSlotInstance(halo2, { ...BASE_STATE });
  const updatedHalo1 = buildSlotInstance(halo1, { ...UPDATED_STATE });
  const updatedHalo2 = buildSlotInstance(halo2, { ...UPDATED_STATE });
  assert.equal(baseHalo1[48 / 4 + 3], f32(0.55));
  assert.equal(baseHalo2[48 / 4 + 3], 0);
  assert.equal(updatedHalo1[48 / 4 + 3], 0);
  assert.equal(updatedHalo2[48 / 4 + 3], f32(0.55));
  // Halo geometry: outer rect expanded by 3, radius 17, insets 3 -> hole radii 14 (card radius).
  assert.deepEqual([baseHalo1[0], baseHalo1[1], baseHalo1[2], baseHalo1[3]], [138, 147, 252, 301]);
  assert.deepEqual([baseHalo1[64 / 4], baseHalo1[64 / 4 + 1]], [17, 17]);
  assert.deepEqual([baseHalo1[112 / 4], baseHalo1[112 / 4 + 1]], [14, 14]);
});

test('shader source declares 13 vec4 instance attributes + a_pos (14 attributes) with unique locations', () => {
  const attrRe = /layout\(location = (\d+)\) in (vec[234]) (a_\w+);/g;
  const vertexAttrs = [];
  let match;
  while ((match = attrRe.exec(VERTEX_SHADER)) !== null) {
    vertexAttrs.push({ location: Number(match[1]), type: match[2], name: match[3] });
  }
  assert.equal(vertexAttrs.length, 14);
  assert.equal(TOTAL_DECLARED_ATTRIBUTES, 14);
  assert.equal(vertexAttrs[0].name, 'a_pos');
  assert.equal(vertexAttrs[0].type, 'vec2');
  assert.equal(vertexAttrs[0].location, 0);
  const vec4Attrs = vertexAttrs.filter((attr) => attr.type === 'vec4');
  assert.equal(vec4Attrs.length, MAX_VEC4_ATTRIBUTES);
  assert.equal(vec4Attrs.length, 13);
  assert.deepEqual(vec4Attrs.map((attr) => attr.name), V_ATTRS.map((attr) => attr.name));
  assert.deepEqual(vec4Attrs.map((attr) => attr.location), V_ATTRS.map((attr) => attr.location));
  assert.deepEqual(vertexAttrs.map((attr) => attr.name), VERTEX_ATTRIBUTE_NAMES);
  assert.equal(new Set(vertexAttrs.map((attr) => attr.location)).size, 14);
  assert.deepEqual(vertexAttrs.map((attr) => attr.location), Array.from({ length: 14 }, (_, i) => i));

  // Fragment shader reads gradient parameters with texelFetch from the RGBA32F table.
  assert.ok(FRAGMENT_SHADER.includes('texelFetch(u_paramTex'));
  assert.ok(FRAGMENT_SHADER.includes('u_paramTex'));
  assert.ok(FRAGMENT_SHADER.includes('uniform float u_scale;'));
  assert.ok(VERTEX_SHADER.includes('uniform float u_scale;'));
  assert.ok(VERTEX_SHADER.includes('a_pos - 0.5') && VERTEX_SHADER.includes('* u_scale'));

  // Baseline AA rules preserved: fill straight edge uses step(), ring straight edge uses clamp(0.5 - max(e)).
  assert.ok(FRAGMENT_SHADER.includes('step(max(e.x, e.y), 0.0)'));
  assert.ok(FRAGMENT_SHADER.includes('clamp(0.5 - max(e.x, e.y), 0.0, 1.0)'));
  assert.ok(FRAGMENT_SHADER.includes('clamp(0.5 - d, 0.0, 1.0)'));
  assert.ok(FRAGMENT_SHADER.includes('mixPremul'));
  assert.ok(FRAGMENT_SHADER.includes('primMode == 0') && FRAGMENT_SHADER.includes('primMode == 1') && FRAGMENT_SHADER.includes('primMode == 2'));
  assert.equal(FRAGMENT_SHADER.includes('eval('), false);
  assert.equal(VERTEX_SHADER.includes('eval('), false);
});
