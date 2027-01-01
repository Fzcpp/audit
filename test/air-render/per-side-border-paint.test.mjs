import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  RenderBatcher,
  GradientTableBuilder,
  createInstanceFields,
  expandPerSideBorderSpecs,
  expandShadowSpecs,
  groupInstances,
  normalizePerSideBorderWidths,
  writeInstanceWithPerSideBorders,
} from '../../src/air-render/batch.mjs';
import {
  INSTANCE_FLAGS,
  INSTANCE_FLAGS_KNOWN_MASK,
  EXTRA_SLOTS,
  MAIN_FRAGMENT_SHADER,
  MAIN_VERTEX_SHADER,
} from '../../src/air-render/shaders.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_STRIDE_BYTES,
  INSTANCE_ATTRIBS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
);
const priorValueCoreProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(createValueCoreAdapter({
  exports: valueCoreInstance.exports,
  memory: valueCoreInstance.exports.memory,
}));
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const OFF = (name) => INSTANCE_ATTRIBS.find((a) => a.name === name).offsetFloats;
const OFF_POS = OFF('aPosSize');
const OFF_MAT1 = OFF('aMatLoc1');
const OFF_MAT2 = OFF('aMatLoc2');
const OFF_RADIUS = OFF('aRadius');
const OFF_COLOR = OFF('aColor');
const OFF_PARAMS = OFF('aParams');
const OFF_EXTRA = OFF('aExtra');
const OFF_BORDER = OFF('aBorderColor');
const OFF_CLIP = OFF('aClipRect');

function inst(data, i) {
  const base = i * INSTANCE_STRIDE_FLOATS;
  const slice = (off) => Array.from(data.slice(base + off, base + off + 4));
  return {
    pos: slice(OFF_POS),
    mat1: slice(OFF_MAT1),
    mat2: slice(OFF_MAT2),
    radius: slice(OFF_RADIUS),
    color: slice(OFF_COLOR),
    params: slice(OFF_PARAMS),
    extra: slice(OFF_EXTRA),
    borderColor: slice(OFF_BORDER),
    clip: slice(OFF_CLIP),
  };
}

function closeArray(actual, expected, eps = 1e-9, msg = 'array') {
  assert.equal(actual.length, expected.length, msg);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps,
      `${msg}[${i}]: expected ${expected[i]}, got ${actual[i]}`);
  }
}

function planSpec(extra = {}) {
  return {
    kind: RENDER_KIND.BOX,
    role: 'background',
    rect: [10, 20, 100, 40],
    radius: [4, 4, 4, 4],
    color: [1, 0, 0, 1],
    borderColor: [0, 0, 1, 1],
    borderWidth: 3,
    borderWidths: [1, 0, 0, 0],
    extra: [3, 0, 0, 0],
    ...extra,
  };
}

// --- Pure-Node port of MAIN_VERTEX_SHADER + MAIN_FRAGMENT_SHADER BOX path ---
// Mirrors shaders.mjs: sdRoundedBox (391-396), toPremul (415-417),
// combineFillAndBorder (483-492), and the KIND_BOX branch (709-724), plus the
// vertex mapping (306-316) and premultiplied src-over compositing. Clip is
// pinned to no-clip ([0,0,-1,0]) in these tests and asserted below.

function glClamp(x, a, b) {
  return Math.min(b, Math.max(a, x));
}

function cornerRadiusAt(px, py, r) {
  if (px < 0) return py < 0 ? r[0] : r[3];
  return py < 0 ? r[1] : r[2];
}

function sdRoundedBox(px, py, bx, by, radii) {
  const hbx = Math.max(bx, 0);
  const hby = Math.max(by, 0);
  const r = Math.min(Math.max(cornerRadiusAt(px, py, radii), 0), Math.min(hbx, hby));
  const qx = Math.abs(px) - hbx + r;
  const qy = Math.abs(py) - hby + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function boxCoverage(px, py, hx, hy, radii) {
  return glClamp(0.5 - sdRoundedBox(px, py, hx, hy, radii), 0, 1);
}

function combineFillAndBorder(fillPremul, covOuter, covInner, borderW, bCol) {
  if (borderW <= 0 || bCol[3] <= 0) {
    return fillPremul.map((c) => c * covOuter);
  }
  const ringCov = glClamp(covOuter - covInner, 0, 1);
  const ringA = bCol[3] * ringCov;
  const ringPremul = [bCol[0] * ringA, bCol[1] * ringA, bCol[2] * ringA, ringA];
  const fillPart = fillPremul.map((c) => c * covInner * (1 - ringA));
  return ringPremul.map((c, i) => c + fillPart[i]);
}

function mapLocalToScreen(it, localX, localY) {
  // Vertex shader: localPoint = local (CSS px relative to instance top-left).
  const [ox, oy] = [it.mat2[2], it.mat2[3]];
  const relX = localX - ox;
  const relY = localY - oy;
  const affX = it.mat1[0] * relX + it.mat1[2] * relY;
  const affY = it.mat1[1] * relX + it.mat1[3] * relY;
  return [it.pos[0] + ox + affX + it.mat2[0], it.pos[1] + oy + affY + it.mat2[1]];
}

function mapScreenToLocal(it, sx, sy) {
  // Inverse of the vertex mapping: solve pos.xy + o + M*(p - o) + t = s.
  const ox = it.mat2[2];
  const oy = it.mat2[3];
  const rhsX = sx - (it.pos[0] + ox + it.mat2[0]);
  const rhsY = sy - (it.pos[1] + oy + it.mat2[1]);
  const [a, b, c, d] = it.mat1;
  const det = a * d - b * c;
  assert.ok(Math.abs(det) > 1e-12, 'matrix must be invertible');
  const relX = (d * rhsX - c * rhsY) / det;
  const relY = (-b * rhsX + a * rhsY) / det;
  return [relX + ox, relY + oy];
}

function shadeBoxInstance(it, localX, localY, dpr) {
  const kind = Math.round(it.params[0]);
  assert.ok(kind === RENDER_KIND.BOX || kind === 0, `shadeBoxInstance only handles BOX, got kind ${kind}`);
  const flags = Math.round(it.params[3]);
  assert.equal(flags & (INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW
    | INSTANCE_FLAGS.OUTLINE | INSTANCE_FLAGS.FORM_CONTROL | INSTANCE_FLAGS.CLIP_PATH), 0,
  'packed BOX strip/fill must not carry shadow/outline/form-control/clip flags');
  assert.ok(it.clip[2] <= 0, 'BOX test instance has no clipRect');

  const halfX = (it.pos[2] * 0.5) * dpr;
  const halfY = (it.pos[3] * 0.5) * dpr;
  const vLocalPxX = (localX - it.pos[2] * 0.5) * dpr;
  const vLocalPxY = (localY - it.pos[3] * 0.5) * dpr;
  const radiiPx = it.radius.map((r) => r * dpr);
  const borderW = Math.max(it.extra[0] * dpr, 0);
  const covOuter = boxCoverage(vLocalPxX, vLocalPxY, halfX, halfY, radiiPx);
  let covInner = covOuter;
  if (borderW > 0) {
    const bInX = Math.max(halfX - borderW, 0);
    const bInY = Math.max(halfY - borderW, 0);
    const rIn = radiiPx.map((r) => Math.max(r - borderW, 0));
    covInner = glClamp(0.5 - sdRoundedBox(vLocalPxX, vLocalPxY, bInX, bInY, rIn), 0, 1);
  }
  const a = it.color[3];
  const fillPremul = [it.color[0] * a, it.color[1] * a, it.color[2] * a, a];
  return combineFillAndBorder(fillPremul, covOuter, covInner, borderW, it.borderColor);
}

function renderInstancesOver(data, count, px, py, dpr, bg) {
  // bg is straight RGBA [r,g,b,a]; start from premultiplied bg.
  let dst = [bg[0] * bg[3], bg[1] * bg[3], bg[2] * bg[3], bg[3]];
  for (let i = 0; i < count; i += 1) {
    const it = inst(data, i);
    const [lx, ly] = mapScreenToLocal(it, px, py);
    // Quad local bounds (no shadow/outline expand on strips/fill): a fragment
    // outside the instance rect has zero coverage.
    if (lx < 0 || ly < 0 || lx > it.pos[2] || ly > it.pos[3]) continue;
    const src = shadeBoxInstance(it, lx, ly, dpr);
    if (src[3] <= 0) continue;
    dst = src.map((c, k) => c + dst[k] * (1 - src[3]));
  }
  // Un-premultiply for readable RGBA assertions when alpha > 0.
  return dst[3] > 1e-9 ? [dst[0] / dst[3], dst[1] / dst[3], dst[2] / dst[3], dst[3]] : [0, 0, 0, 0];
}

test('M996 normalizePerSideBorderWidths: per-side, longhand, broadcast, clamps, null gates', () => {
  assert.deepEqual(normalizePerSideBorderWidths(planSpec()), [1, 0, 0, 0]);
  assert.deepEqual(normalizePerSideBorderWidths(planSpec({ borderWidths: [2, 1, 2, 1] })), [2, 1, 2, 1]);
  assert.deepEqual(normalizePerSideBorderWidths({ borderWidthLeft: 3 }), [0, 0, 0, 3]);
  assert.deepEqual(normalizePerSideBorderWidths({ borderWidthTop: 1, borderWidthBottom: 2 }), [1, 0, 2, 0]);
  // Nested fields carrier resolves like createInstanceFields' pick.
  assert.deepEqual(normalizePerSideBorderWidths({ fields: { borderWidths: [0, 0, 5, 0] } }), [0, 0, 5, 0]);
  // Inherited borderWidth scalar: no per-side payload.
  assert.equal(normalizePerSideBorderWidths({ borderWidth: 2 }), null);
  assert.equal(normalizePerSideBorderWidths(planSpec({ borderWidths: [2, 2, 2, 2] })), null);
  assert.equal(normalizePerSideBorderWidths(planSpec({ borderWidths: 2 })), null);
  assert.equal(normalizePerSideBorderWidths(planSpec({ borderWidths: [0, 0, 0, 0] })), null);
  assert.equal(normalizePerSideBorderWidths(null), null);
  assert.equal(normalizePerSideBorderWidths([1, 2, 3, 4]), null);
  // Negative / non-finite components clamp to 0.
  assert.deepEqual(normalizePerSideBorderWidths({ borderWidths: [-4, NaN, 2, 0] }), [0, 0, 2, 0]);
});

test('M996 expandPerSideBorderSpecs: border-top:1px expands fill + plain-fill top strip (no 4-sided outline)', () => {
  const spec = planSpec();
  const out = expandPerSideBorderSpecs(spec);
  assert.equal(out.length, 2);
  const [fill, strip] = out;
  // Fill keeps the full rect/radius/color; border collapsed width cleared.
  closeArray(fill.rect, [10, 20, 100, 40], 0, 'fill.rect');
  closeArray(fill.radius, [4, 4, 4, 4], 0, 'fill.radius');
  closeArray(fill.color, [1, 0, 0, 1], 0, 'fill.color');
  assert.equal(fill.borderWidth, 0);
  assert.deepEqual(fill.extra, [0, 0, 0, 0]);
  assert.equal(fill.borderWidths, undefined);
  // Top strip owns the full width incl. corners and paints borderColor as a
  // plain BOX fill (extra[0] = 0, transparent aBorderColor — NO ring).
  assert.equal(strip.role, 'per-side-border');
  assert.equal(strip.kind, RENDER_KIND.BOX);
  closeArray(strip.rect, [10, 20, 100, 1], 0, 'strip.rect');
  closeArray(strip.radius, [4, 4, 0, 0], 0, 'strip.radius');
  closeArray(strip.color, [0, 0, 1, 1], 0, 'strip.color is borderColor fill');
  closeArray(strip.borderColor, [0, 0, 0, 0], 0, 'strip.borderColor cleared');
  assert.equal(strip.borderWidth, 0);
  assert.deepEqual(strip.extra, [0, 0, 0, 0]);
  // Idempotent: the strip never re-expands.
  assert.deepEqual(expandPerSideBorderSpecs(strip), [strip]);
});

test('M996 expandPerSideBorderSpecs: border-left accent bar (clash .brand-title shape)', () => {
  const spec = {
    kind: RENDER_KIND.BOX,
    role: 'border',
    rect: [0, 0, 50, 20],
    radius: [0, 0, 0, 0],
    color: [0, 0, 0, 0],
    borderColor: [1, 0.5, 0, 1],
    borderWidth: 3,
    borderWidths: [0, 0, 0, 3],
    extra: [3, 0, 0, 0],
  };
  const out = expandPerSideBorderSpecs(spec);
  assert.equal(out.length, 2);
  const strip = out[1];
  closeArray(strip.rect, [0, 0, 3, 20], 0, 'left strip rect (inset between zero top/bottom)');
  closeArray(strip.color, [1, 0.5, 0, 1], 0, 'accent color carried as fill');
  closeArray(strip.borderColor, [0, 0, 0, 0], 0, 'accent borderColor slot cleared');
  assert.equal(strip.borderWidth, 0);
  assert.deepEqual(strip.extra, [0, 0, 0, 0]);
  assert.equal(out[0].borderWidth, 0);
});

test('M996 expandPerSideBorderSpecs: two-side and four-side non-uniform widths, corner abutment', () => {
  const two = expandPerSideBorderSpecs(planSpec({ borderWidths: [2, 0, 3, 0] }));
  assert.equal(two.length, 3);
  closeArray(two[1].rect, [10, 20, 100, 2], 0, 'top strip');
  closeArray(two[1].radius, [4, 4, 0, 0], 0, 'top radius');
  closeArray(two[2].rect, [10, 57, 100, 3], 0, 'bottom strip');
  closeArray(two[2].radius, [0, 0, 4, 4], 0, 'bottom radius');

  const four = expandPerSideBorderSpecs(planSpec({ borderWidths: [1, 2, 3, 4] }));
  assert.equal(four.length, 5);
  const strips = four.slice(1);
  closeArray(strips[0].rect, [10, 20, 100, 1], 0, 'top full width (owns TL/TR corners)');
  closeArray(strips[0].radius, [4, 4, 0, 0], 0, 'top radius');
  closeArray(strips[1].rect, [10, 57, 100, 3], 0, 'bottom full width (owns BR/BL corners)');
  closeArray(strips[1].radius, [0, 0, 4, 4], 0, 'bottom radius');
  closeArray(strips[2].rect, [10, 21, 4, 36], 0, 'left inset between top/bottom');
  closeArray(strips[2].radius, [0, 0, 0, 0], 0, 'left radius square');
  closeArray(strips[3].rect, [108, 21, 2, 36], 0, 'right inset between top/bottom');
  assertDisjoint(strips, 'four-side non-uniform');
  // Every strip paints its band as a solid fill (borderWidth = 0), never a ring.
  assert.ok(strips.every((s) => s.borderWidth === 0 && s.extra[0] === 0));
  assert.deepEqual(strips.map((s) => s.color), strips.map(() => [0, 0, 1, 1]));
});

test('M996 uniform widths keep the single-instance fast path (identity)', () => {
  const uniform = planSpec({ borderWidths: [2, 2, 2, 2], borderWidth: 2, extra: [2, 0, 0, 0] });
  assert.deepEqual(expandPerSideBorderSpecs(uniform), [uniform]);
  assert.equal(expandShadowSpecs(uniform)[0], uniform);
  const scalarOnly = planSpec({ borderWidths: undefined });
  delete scalarOnly.borderWidths;
  assert.deepEqual(expandPerSideBorderSpecs(scalarOnly), [scalarOnly]);
  assert.equal(expandShadowSpecs(scalarOnly)[0], scalarOnly);
  const zero = planSpec({ borderWidths: [0, 0, 0, 0], borderWidth: 0, extra: [0, 0, 0, 0] });
  assert.deepEqual(expandShadowSpecs(zero), [zero]);
});

test('M996 guardrails: textured kinds, shadow/outline/form-control carriers pass through; uniform colors identity and non-uniform colors expand', () => {
  const textured = planSpec({ kind: RENDER_KIND.TEXTURE_QUAD });
  assert.deepEqual(expandPerSideBorderSpecs(textured), [textured]);
  const shadowed = planSpec({ boxShadow: [{ x: 0, y: 0, blur: 4, spread: 0, color: [0, 0, 0, 0.5] }] });
  assert.deepEqual(expandPerSideBorderSpecs(shadowed), [shadowed]);
  const outlined = planSpec({ outline: { width: 2, offset: 0, color: [0, 1, 0, 1] } });
  assert.deepEqual(expandPerSideBorderSpecs(outlined), [outlined]);
  const control = planSpec({ formControl: { kind: 'checkbox' } });
  assert.deepEqual(expandPerSideBorderSpecs(control), [control]);
  const perColor = planSpec({ borderColors: [[1, 0, 0, 1], [0, 1, 0, 1], [0, 0, 1, 1], [1, 1, 0, 1]] });
  const uniformColors = planSpec({ borderWidths: [1, 1, 1, 1], borderWidth: 1, borderColors: [[1, 0, 0, 1], [1, 0, 0, 1], [1, 0, 0, 1], [1, 0, 0, 1]] });
  assert.deepEqual(expandPerSideBorderSpecs(uniformColors), [uniformColors]);
  assert.ok(expandPerSideBorderSpecs(perColor).length > 1, 'non-uniform borderColors expand per M584 contract');
  assert.deepEqual(expandPerSideBorderSpecs(null), [null]);
  const hostile = {};
  Object.defineProperty(hostile, 'borderWidths', { get() { throw new Error('boom'); } });
  assert.doesNotThrow(() => expandPerSideBorderSpecs(hostile));
  assert.deepEqual(expandPerSideBorderSpecs(hostile), [hostile]);
});

test('M996 packing: fill + strips via RenderBatcher / groupInstances / writeInstanceWithPerSideBorders (push returns fill index)', () => {
  const spec = planSpec();

  const target = new Float32Array(INSTANCE_STRIDE_FLOATS * 4);
  const next = writeInstanceWithPerSideBorders(target, 0, spec);
  assert.equal(next, 2);
  const fill = inst(target, 0);
  const strip = inst(target, 1);
  assert.equal(Math.round(fill.params[0]), RENDER_KIND.BOX);
  closeArray(fill.pos, [10, 20, 100, 40], 0, 'fill pos');
  assert.equal(fill.extra[EXTRA_SLOTS.borderWidth], 0, 'fill border slot cleared');
  assert.equal(Math.round(strip.params[0]), RENDER_KIND.BOX);
  closeArray(strip.pos, [10, 20, 100, 1], 0, 'strip pos');
  closeArray(strip.radius, [4, 4, 0, 0], 0, 'strip radius');
  closeArray(strip.color, [0, 0, 1, 1], 0, 'strip fill color = borderColor');
  closeArray(strip.borderColor, [0, 0, 0, 0], 0, 'strip border color cleared');
  assert.equal(strip.extra[EXTRA_SLOTS.borderWidth], 0, 'strip borderWidth = 0 (plain fill, no ring)');

  const batcher = new RenderBatcher();
  const fillIndex = batcher.push(spec);
  assert.equal(batcher.instanceCount, 2);
  assert.equal(fillIndex, 0, 'returned index is the fill instance (strips follow it)');
  const built = batcher.build();
  assert.equal(built.count, 2);

  const grouped = groupInstances([spec]);
  assert.equal(grouped.count, 2);
  assert.equal(grouped.instances.length, 2 * INSTANCE_STRIDE_FLOATS);
  closeArray(inst(grouped.instances, 1).pos, [10, 20, 100, 1], 0, 'grouped strip pos');

  // Four-side non-uniform: 1 fill + 4 strips, stride untouched, all strips plain fills.
  const four = groupInstances([planSpec({ borderWidths: [1, 2, 3, 4] })]);
  assert.equal(four.count, 5);
  assert.equal(INSTANCE_STRIDE_BYTES, 176);
  assert.equal(INSTANCE_STRIDE_FLOATS * Float32Array.BYTES_PER_ELEMENT, INSTANCE_STRIDE_BYTES);
  assert.deepEqual(
    [0, 1, 2, 3, 4].map((i) => inst(four.instances, i).extra[EXTRA_SLOTS.borderWidth]),
    [0, 0, 0, 0, 0],
  );
  assert.deepEqual(
    [1, 2, 3, 4].map((i) => inst(four.instances, i).color),
    [[0, 0, 1, 1], [0, 0, 1, 1], [0, 0, 1, 1], [0, 0, 1, 1]],
  );
});

test('M996 shader contract: strip paint uses plain BOX fill branch, no new slot/flag (176B stride pinned)', () => {
  assert.equal(INSTANCE_STRIDE_BYTES, 176);
  assert.equal(INSTANCE_FLAGS_KNOWN_MASK, 0x7ff, 'no new flag bit claimed');
  assert.equal(EXTRA_SLOTS.borderWidth, 0, 'BOX border slot unchanged');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('combineFillAndBorder'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('sdRoundedBox'));
  assert.ok(MAIN_VERTEX_SHADER.includes('vExtra'));
  assert.ok(MAIN_FRAGMENT_SHADER.length > 0);
});

function assertDisjoint(strips, label) {
  const rects = strips.map((s) => s.rect);
  for (let i = 0; i < rects.length; i += 1) {
    for (let j = i + 1; j < rects.length; j += 1) {
      const a = rects[i];
      const b = rects[j];
      const overlapW = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]);
      const overlapH = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
      assert.ok(!(overlapW > 0 && overlapH > 0), `${label}: strips ${i}/${j} overlap`);
    }
  }
}

test('M996 fields-nested aPosSize carrier: strip rewrites aPosSize/aRadius (no whole-box fill)', () => {
  const spec = {
    kind: RENDER_KIND.BOX,
    fields: {
      aPosSize: [10, 20, 100, 40],
      aRadius: [4, 4, 4, 4],
      aColor: [1, 0, 0, 1],
      aBorderColor: [0, 0, 1, 1],
      aExtra: [3, 0, 0, 0],
      borderWidths: [1, 0, 0, 0],
      borderWidth: 3,
    },
  };
  const out = expandPerSideBorderSpecs(spec);
  assert.equal(out.length, 2);
  const [fill, strip] = out;
  closeArray(strip.fields.aPosSize, [10, 20, 100, 1], 0, 'strip fields.aPosSize');
  closeArray(strip.fields.aRadius, [4, 4, 0, 0], 0, 'strip fields.aRadius');
  const packedStrip = createInstanceFields(strip);
  closeArray(packedStrip.aPosSize, [10, 20, 100, 1], 0, 'packed strip pos (top band only)');
  closeArray(packedStrip.aRadius, [4, 4, 0, 0], 0, 'packed strip radius');
  assert.deepEqual(packedStrip.aExtra, [0, 0, 0, 0]);
  assert.deepEqual(packedStrip.aColor, [0, 0, 1, 1], 'packed strip paints borderColor as fill');
  assert.deepEqual(packedStrip.aBorderColor, [0, 0, 0, 0]);
  const packedFill = createInstanceFields(fill);
  closeArray(packedFill.aPosSize, [10, 20, 100, 40], 0, 'packed fill pos (full box)');
  assert.deepEqual(packedFill.aExtra, [0, 0, 0, 0]);
  // Outer aPosSize/aRadius carriers rewrite too.
  const outer = {
    kind: RENDER_KIND.BOX,
    aPosSize: [10, 20, 100, 40],
    aRadius: [4, 4, 4, 4],
    aColor: [1, 0, 0, 1],
    aBorderColor: [0, 0, 1, 1],
    aExtra: [3, 0, 0, 0],
    borderWidths: [0, 0, 0, 3],
    borderWidth: 3,
  };
  const outerOut = expandPerSideBorderSpecs(outer);
  assert.equal(outerOut.length, 2);
  closeArray(outerOut[1].aPosSize, [10, 20, 3, 40], 0, 'outer strip aPosSize (left band)');
  const packedOuter = createInstanceFields(outerOut[1]);
  closeArray(packedOuter.aPosSize, [10, 20, 3, 40], 0, 'packed outer strip pos');
  assert.equal(packedOuter.aExtra[EXTRA_SLOTS.borderWidth], 0);
  closeArray(packedOuter.aColor, [0, 0, 1, 1], 0, 'outer strip fill color');
});

test('M996 gradient kinds keep their slots: fill zeroes only its border slot (LINEAR/RADIAL/CONIC)', () => {
  const stops = [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }];
  // LINEAR gradient-spec carrier: angle/stopBase/stopCount survive, border slot 3 -> 0.
  const lin = {
    kind: RENDER_KIND.LINEAR_GRAD, rect: [10, 20, 100, 40], radius: [4, 4, 4, 4],
    color: [1, 1, 1, 1], borderColor: [0, 0, 1, 1], borderWidth: 3, borderWidths: [1, 0, 0, 0],
    gradient: { kind: 'linear', angle: 45, stops },
  };
  assert.deepEqual(createInstanceFields(lin, new GradientTableBuilder()).aExtra, [45, 0, 2, 3]);
  const linOut = expandPerSideBorderSpecs(lin);
  assert.equal(linOut.length, 2);
  assert.equal(linOut[0].kind, RENDER_KIND.LINEAR_GRAD, 'fill keeps the gradient kind');
  assert.deepEqual(createInstanceFields(linOut[0], new GradientTableBuilder()).aExtra, [45, 0, 2, 0]);
  assert.deepEqual(createInstanceFields(linOut[1], new GradientTableBuilder()).aExtra, [0, 0, 0, 0],
    'strip is a plain-fill BOX instance (extra zeroed), not a gradient');
  assert.equal(Math.round(createInstanceFields(linOut[1], new GradientTableBuilder()).aParams[0]), RENDER_KIND.BOX);
  // LINEAR explicit-aExtra carrier: the verbatim-copy path keeps the slots too.
  const linX = { ...lin, gradient: undefined, aExtra: [45, 0, 2, 3] };
  delete linX.gradient;
  const linXOut = expandPerSideBorderSpecs(linX);
  assert.deepEqual(linXOut[0].aExtra, [45, 0, 2, 0]);
  assert.deepEqual(createInstanceFields(linXOut[0], new GradientTableBuilder()).aExtra, [45, 0, 2, 0]);
  // RADIAL: no border slot exists — rx/ry/center pass through untouched.
  const rad = {
    kind: RENDER_KIND.RADIAL_GRAD, rect: [10, 20, 100, 40], radius: [4, 4, 4, 4],
    color: [1, 1, 1, 1], borderColor: [0, 0, 1, 1], borderWidth: 3, borderWidths: [1, 0, 0, 0],
    aExtra: [50, 20, 0, 0], aUVRect: [0, 2, 0, 0],
  };
  assert.deepEqual(createInstanceFields(rad, new GradientTableBuilder()).aExtra, [50, 20, 0, 0]);
  const radOut = expandPerSideBorderSpecs(rad);
  assert.equal(radOut.length, 2);
  assert.deepEqual(radOut[0].aExtra, [50, 20, 0, 0], 'radial fill keeps rx/ry/center');
  assert.deepEqual(createInstanceFields(radOut[0], new GradientTableBuilder()).aExtra, [50, 20, 0, 0]);
  // CONIC: border slot 3 -> 0, fromAngle/center survive.
  const conic = {
    kind: 10, rect: [10, 20, 100, 40], radius: [4, 4, 4, 4],
    color: [1, 1, 1, 1], borderColor: [0, 0, 1, 1], borderWidth: 3, borderWidths: [1, 0, 0, 0],
    aExtra: [0, 50, 20, 3], aUVRect: [0, 2, 0, 0],
  };
  assert.deepEqual(createInstanceFields(conic, new GradientTableBuilder()).aExtra, [0, 50, 20, 3]);
  const conicOut = expandPerSideBorderSpecs(conic);
  assert.equal(conicOut.length, 2);
  assert.deepEqual(conicOut[0].aExtra, [0, 50, 20, 0]);
  assert.deepEqual(createInstanceFields(conicOut[0], new GradientTableBuilder()).aExtra, [0, 50, 20, 0]);
});

test('M996 oversized widths clamp to the box: strips stay pairwise disjoint (no double-blend band)', () => {
  const vertical = planSpec({ borderWidths: [30, 2, 30, 2], borderWidth: 30, extra: [30, 0, 0, 0] });
  const vOut = expandPerSideBorderSpecs(vertical);
  const vStrips = vOut.slice(1);
  closeArray(vStrips[0].rect, [10, 20, 100, 30], 0, 'top takes min(topW, bh)');
  closeArray(vStrips[1].rect, [10, 50, 100, 10], 0, 'bottom takes the remainder below top');
  assert.equal(vStrips.length, 2, 'no vertical room left for side strips');
  assertDisjoint(vStrips, 'oversized vertical');
  const horizontal = planSpec({ borderWidths: [1, 120, 1, 120], borderWidth: 120, extra: [120, 0, 0, 0] });
  const hOut = expandPerSideBorderSpecs(horizontal);
  const hStrips = hOut.slice(1);
  closeArray(hStrips[2].rect, [10, 21, 100, 38], 0, 'left takes min(leftW, bw)');
  assert.equal(hStrips.length, 3, 'right strip has no width left');
  assertDisjoint(hStrips, 'oversized horizontal');
  const rightOnly = planSpec({ borderWidths: [0, 150, 0, 0], borderWidth: 150, extra: [150, 0, 0, 0] });
  const rOut = expandPerSideBorderSpecs(rightOnly);
  assert.equal(rOut.length, 2);
  closeArray(rOut[1].rect, [10, 20, 100, 40], 0, 'right-only oversized covers the box');
});

test('M996 non-vacuous: without the expansion the collapsed scalar paints all four sides', () => {
  const spec = planSpec({ borderWidths: [0, 0, 0, 3] });
  const collapsed = Math.max(0, spec.borderWidth);
  assert.equal(collapsed, 3);
  const expanded = expandPerSideBorderSpecs(spec);
  assert.equal(expanded.length, 2, 'accent case must expand, not stay one 4-sided instance');
  assert.equal(expanded[0].extra[0], 0, 'fill no longer carries the 4-sided ring');
  assert.ok(expanded.slice(1).every((s) => s.rect[2] === 3 && s.rect[3] === 40),
    'only the left 3px strip exists — top/right/bottom paint nothing');

  // Shader-level non-vacuous proof: on the UNEXPANDED collapsed scalar item the
  // shader's own BOX ring paints top/right/bottom blue, whereas expanded
  // instances paint ONLY the left strip blue.
  const unexpanded = groupInstances([planSpec({ borderWidths: undefined, borderWidth: 3 })]);
  const blue = [0, 0, 1, 1];
  closeArray(renderInstancesOver(unexpanded.instances, unexpanded.count, 50.5, 20.5, 1, [1, 1, 1, 1]), blue, 1e-6,
    'unexpanded collapsed scalar paints top blue (bug baseline)');
  closeArray(renderInstancesOver(unexpanded.instances, unexpanded.count, 50.5, 59.5, 1, [1, 1, 1, 1]), blue, 1e-6,
    'unexpanded collapsed scalar paints bottom blue (bug baseline)');
  const expandedPacked = groupInstances([spec]);
  closeArray(renderInstancesOver(expandedPacked.instances, expandedPacked.count, 11.5, 40.5, 1, [1, 1, 1, 1]), blue, 1e-6,
    'expanded left border paints blue (at box local x=1.5, away from 4px rounded corners)');
  closeArray(renderInstancesOver(expandedPacked.instances, expandedPacked.count, 50.5, 20.5, 1, [1, 1, 1, 1]), [1, 0, 0, 1], 1e-6,
    'expanded top is pure red fill, not blue');
});

test('M996 SDF coverage (P1-1): border-top:1px blue on red fill renders pure blue row at DPR 1 and DPR 2 (no centerline trench)', () => {
  const spec = planSpec({
    rect: [0, 0, 100, 20], radius: [0, 0, 0, 0], color: [1, 0, 0, 1],
    borderColor: '#00f', borderWidths: [1, 0, 0, 0], borderWidth: 1, extra: [1, 0, 0, 0],
  });
  const packed = groupInstances([spec]);
  assert.equal(packed.count, 2);
  const white = [1, 1, 1, 1];
  const blue = [0, 0, 1, 1];
  const red = [1, 0, 0, 1];
  for (const x of [0.5, 10.5, 50.5, 99.5]) {
    closeArray(renderInstancesOver(packed.instances, packed.count, x, 0.5, 1, white), blue, 1e-6,
      `DPR1 row y=0.5 at x=${x} must be solid blue, not purple`);
    closeArray(renderInstancesOver(packed.instances, packed.count, x, 1.5, 1, white), red, 1e-6,
      `DPR1 row y=1.5 at x=${x} must be pure red fill`);
  }
  // At DPR 2, the 1 CSS px border spans 2 device px: device centers at CSS y = 0.25 and 0.75.
  for (const y of [0.25, 0.75]) {
    closeArray(renderInstancesOver(packed.instances, packed.count, 50.5, y, 2, white), blue, 1e-6,
      `DPR2 device row at CSS y=${y} must be solid blue`);
  }
  for (const y of [1.25, 1.75]) {
    closeArray(renderInstancesOver(packed.instances, packed.count, 50.5, y, 2, white), red, 1e-6,
      `DPR2 device row at CSS y=${y} (below 1 CSS px border) must be pure red`);
  }

  // Symmetry: right/bottom strips never carve a centerline trench either.
  const rb = groupInstances([planSpec({
    rect: [0, 0, 100, 40], radius: [0, 0, 0, 0], color: [0, 0, 0, 0],
    borderColor: [0, 1, 0, 1], borderWidths: [0, 2, 3, 0], borderWidth: 3, extra: [3, 0, 0, 0],
  })]);
  closeArray(renderInstancesOver(rb.instances, rb.count, 98.5, 20.5, 1, white), [0, 1, 0, 1], 1e-6, 'right col 0 green');
  closeArray(renderInstancesOver(rb.instances, rb.count, 99.5, 20.5, 1, white), [0, 1, 0, 1], 1e-6, 'right col 1 green');
  closeArray(renderInstancesOver(rb.instances, rb.count, 50.5, 37.5, 1, white), [0, 1, 0, 1], 1e-6, 'bottom row 0 green');
  closeArray(renderInstancesOver(rb.instances, rb.count, 50.5, 38.5, 1, white), [0, 1, 0, 1], 1e-6, 'bottom row 1 green');
  closeArray(renderInstancesOver(rb.instances, rb.count, 50.5, 39.5, 1, white), [0, 1, 0, 1], 1e-6, 'bottom row 2 green');
  closeArray(renderInstancesOver(rb.instances, rb.count, 50.5, 36.5, 1, white), white, 1e-6, 'above bottom border untouched bg');
});

test('M996 SDF coverage (P1-1): border-left:3px orange accent paints 3 solid columns at DPR 1 (no 50% seam)', () => {
  const spec = {
    kind: RENDER_KIND.BOX,
    role: 'background',
    rect: [0, 0, 50, 20],
    radius: [0, 0, 0, 0],
    color: [0, 0, 0, 0],
    borderColor: [1, 0.5, 0, 1],
    borderWidth: 3,
    borderWidths: [0, 0, 0, 3],
    extra: [3, 0, 0, 0],
  };
  const packed = groupInstances([spec]);
  const darkBg = [0.1, 0.1, 0.1, 1];
  const orange = [1, 0.5, 0, 1];
  for (const x of [0.5, 1.5, 2.5]) {
    closeArray(renderInstancesOver(packed.instances, packed.count, x, 10.5, 1, darkBg), orange, 1e-6,
      `accent column x=${x} must be pure opaque orange`);
  }
  closeArray(renderInstancesOver(packed.instances, packed.count, 3.5, 10.5, 1, darkBg), darkBg, 1e-6,
    'column past 3px accent stays background');
});

test('M996 SDF coverage: borderColor with alpha < 1 and element opacity matches uniform aBorderColor alpha (no double opacity scaling)', () => {
  // Non-plan spec with opacity 0.5 and borderColor alpha 0.5: uniform aBorderColor
  // alpha in createInstanceFields is 0.5 (not scaled by opacity), so plain-fill
  // strip aColor alpha must ALSO pack as 0.5 (strip deletes its opacity carrier).
  const spec = {
    kind: RENDER_KIND.BOX,
    rect: [0, 0, 20, 20],
    radius: [0, 0, 0, 0],
    color: [1, 0, 0, 1],
    opacity: 0.5,
    borderColor: [0, 0, 1, 0.5],
    borderWidths: [2, 0, 0, 0],
    borderWidth: 2,
  };
  const packed = groupInstances([spec]);
  const stripPacked = inst(packed.instances, 1);
  assert.equal(stripPacked.extra[0], 0);
  closeArray(stripPacked.color, [0, 0, 1, 0.5], 1e-6, 'strip packed color alpha equals uniform aBorderColor alpha');
  const uniformFields = createInstanceFields(spec);
  assert.equal(stripPacked.color[3], uniformFields.aBorderColor[3]);
  // Over the 0.5-alpha red fill on white: blue 0.5 over (pink premul [1, 0.5, 0.5]) = [0.5, 0.25, 0.75].
  closeArray(renderInstancesOver(packed.instances, packed.count, 10.5, 1, 1, [1, 1, 1, 1]), [0.5, 0.25, 0.75, 1], 1e-6,
    'translucent blue strip composites once over translucent red fill');
  // With a transparent fill, the strip alone blends once onto white -> [0.5, 0.5, 1, 1].
  const noFill = groupInstances([{ ...spec, color: [0, 0, 0, 0] }]);
  closeArray(renderInstancesOver(noFill.instances, noFill.count, 10.5, 1, 1, [1, 1, 1, 1]), [0.5, 0.5, 1, 1], 1e-6,
    'translucent blue strip alone over white blends once at alpha 0.5');
});

test('M996 transforms (P2-3): strips stay welded to the box under rotation with object % origin and origin:"center"', () => {
  for (const origin of [{ x: '50%', y: '50%' }, 'center', { x: '25%', y: '75%' }, [40, 10], 'left top']) {
    // Also cover explicit originX/originY carriers on a spec with no `origin` token.
    const baseSpec = {
      kind: RENDER_KIND.BOX,
      rect: [100, 50, 80, 20],
      matrix: [0, 1, -1, 0],
      borderWidths: [0, 0, 0, 3],
      color: [0.2, 0.2, 0.2, 1],
      borderColor: [0, 0, 1, 1],
      borderWidth: 3,
      extra: [3, 0, 0, 0],
    };
    const spec = origin === 'originXY'
      ? { ...baseSpec, originX: 20, originY: 5 }
      : { ...baseSpec, origin };
    const label = `origin=${JSON.stringify(origin)}`;
    const packed = groupInstances([spec]);
    assert.equal(packed.count, 2, label);
    const fill = inst(packed.instances, 0);
    const strip = inst(packed.instances, 1);
    assert.equal(strip.mat2[2], fill.mat2[2], `${label}: strip ox matches fill ox`);
    assert.equal(strip.mat2[3], fill.mat2[3], `${label}: strip oy matches fill oy`);

    // Sample points across the 3px left border in box-local coords; their screen
    // position via the FILL transform must render orange from the packed instances.
    for (const lx of [0.5, 1.5, 2.5]) {
      for (const ly of [2, 10, 18]) {
        const [sx, sy] = mapLocalToScreen(fill, lx, ly);
        const got = renderInstancesOver(packed.instances, packed.count, sx, sy, 1, [1, 1, 1, 1]);
        closeArray(got, [0, 0, 1, 1], 1e-5, `${label} border point (${lx},${ly}) -> screen (${sx},${sy})`);
      }
    }
    // Points outside the left border (box-local x > 3) must NOT be painted blue.
    for (const lx of [5, 40, 79]) {
      for (const ly of [5, 15]) {
        const [sx, sy] = mapLocalToScreen(fill, lx, ly);
        const got = renderInstancesOver(packed.instances, packed.count, sx, sy, 1, [1, 1, 1, 1]);
        closeArray(got, [0.2, 0.2, 0.2, 1], 1e-5, `${label} interior point (${lx},${ly}) stays fill color`);
      }
    }
  }
});

test('M996 transforms (P2-1): non-zero band offsets stay welded under rotation (boxMat1 * (dx,dy) pinned)', () => {
  // Left-only [0,0,0,3] has dx=dy=0 for its strip, so it cannot catch a
  // forgotten rotation of the band offset. Bottom/right bands have
  // dx/dy != 0 and detach by tens of px under matrix [0,1,-1,0] if the
  // offset is added unrotated (e.g. [0,6,5,0] bottom dy=35).
  const boxRect = [30, 40, 100, 40];
  const [, , bw, bh] = boxRect;
  for (const borderWidths of [[4, 2, 5, 0], [0, 6, 5, 0], [1, 2, 3, 4]]) {
    const [topW, rightW, bottomW, leftW] = borderWidths;
    const label = `borderWidths=${JSON.stringify(borderWidths)}`;
    const spec = {
      kind: RENDER_KIND.BOX,
      rect: boxRect.slice(),
      radius: [0, 0, 0, 0],
      matrix: [0, 1, -1, 0],
      origin: { x: '50%', y: '50%' },
      borderWidths,
      borderWidth: Math.max(...borderWidths),
      color: [0.2, 0.2, 0.2, 1],
      borderColor: [0, 0, 1, 1],
      extra: [Math.max(...borderWidths), 0, 0, 0],
    };
    const expanded = expandPerSideBorderSpecs(spec);
    const packed = groupInstances([spec]);
    assert.equal(packed.count, expanded.length, label);
    const fill = inst(packed.instances, 0);
    // Direct pin: packed strip pos.xy = fill pos.xy + fillMat1 * (dx, dy),
    // where (dx, dy) is the strip rect offset from the box rect top-left.
    for (let i = 1; i < expanded.length; i += 1) {
      const strip = inst(packed.instances, i);
      const dx = expanded[i].rect[0] - boxRect[0];
      const dy = expanded[i].rect[1] - boxRect[1];
      if (dx === 0 && dy === 0) continue; // top band: offset trivially zero
      closeArray(
        strip.pos.slice(0, 2),
        [fill.pos[0] + fill.mat1[0] * dx + fill.mat1[2] * dy,
          fill.pos[1] + fill.mat1[1] * dx + fill.mat1[3] * dy],
        1e-6, `${label} strip ${i} packed pos (dx=${dx},dy=${dy})`,
      );
    }
    // Pixel weld: strip centers sampled in box-local coords via the fill
    // transform must render solid blue; the box center stays fill grey.
    const topBand = Math.min(topW, bh);
    const bottomBand = Math.max(0, Math.min(bottomW, bh - topBand));
    const sideH = Math.max(0, bh - topBand - bottomBand);
    const sideY = topBand + sideH / 2;
    const points = [];
    if (topW > 0) points.push([bw / 2, topW / 2]);
    if (bottomW > 0) points.push([bw / 2, bh - bottomW / 2]);
    if (leftW > 0) points.push([leftW / 2, sideY]);
    if (rightW > 0) points.push([bw - rightW / 2, sideY]);
    assert.ok(points.length >= 2, label);
    for (const [lx, ly] of points) {
      const [sx, sy] = mapLocalToScreen(fill, lx, ly);
      closeArray(renderInstancesOver(packed.instances, packed.count, sx, sy, 1, [1, 1, 1, 1]),
        [0, 0, 1, 1], 1e-5, `${label} strip center (${lx},${ly})`);
    }
    const [cx, cy] = mapLocalToScreen(fill, bw / 2, bh / 2);
    closeArray(renderInstancesOver(packed.instances, packed.count, cx, cy, 1, [1, 1, 1, 1]),
      [0.2, 0.2, 0.2, 1], 1e-5, `${label} box center stays fill`);
  }
});

test('M996 rounded corners (P2-2): documented band approximation — outer radii carried and sdRoundedBox-clamped to band, no ring hole', () => {
  // Documented approximation (see expandPerSideBorderSpecs header comment):
  // strip radii carry outer corner radii on that band's outer corners and 0
  // elsewhere; sdRoundedBox clamps them to min(bandHalfW, bandHalfH) so a 1px
  // band renders ~0.5px corner rounding. Non-uniform rounded CSS miter seams
  // are NOT reproduced, and left/right bands start below topBand.
  const spec = planSpec({
    rect: [0, 0, 100, 40], radius: [12, 12, 12, 12],
    color: [0, 0, 0, 0], borderColor: [0, 0, 1, 1], borderWidths: [1, 2, 3, 4],
  });
  const out = expandPerSideBorderSpecs(spec);
  assert.equal(out.length, 5);
  assert.deepEqual(out[1].radius, [12, 12, 0, 0], 'top band carries TL/TR outer radii');
  assert.deepEqual(out[2].radius, [0, 0, 12, 12], 'bottom band carries BR/BL outer radii');
  assert.deepEqual(out[3].radius, [0, 0, 0, 0], 'left band square, inset below topBand');
  assert.deepEqual(out[4].radius, [0, 0, 0, 0], 'right band square, inset below topBand');
  closeArray(out[3].rect, [0, 1, 4, 36], 0, 'left band starts at by + topBand');
  assert.ok(out.every((s) => s.borderWidth === 0), 'rounded strips paint as plain fills (never 4-sided ring)');

  // Pixel-level verification of the documented approximation on packed instances.
  const packed = groupInstances([spec]);
  const bg = [1, 1, 1, 1];
  const blue = [0, 0, 1, 1];
  // Top band center row (y=0.5) is solid blue all the way into its ~0.5px rounded corner;
  // there is no inner ring hole anywhere along the band.
  for (const x of [0.5, 5.5, 50.5, 99.5]) {
    closeArray(renderInstancesOver(packed.instances, packed.count, x, 0.5, 1, bg), blue, 1e-6,
      `top band y=0.5 solid blue at x=${x}`);
  }
  // Left band (x=4 wide) starts at y = topBand (1px), so at (2, 0.5) only the top band
  // paints (both are blue anyway), while at (2, 5.5) left band paints solid blue.
  closeArray(renderInstancesOver(packed.instances, packed.count, 2, 5.5, 1, bg), blue, 1e-6,
    'left band interior solid blue');
  // Interior away from all 4 bands (x=50.5, y=20.5) stays page background on transparent fill.
  closeArray(renderInstancesOver(packed.instances, packed.count, 50.5, 20.5, 1, bg), bg, 1e-6,
    'interior of border-only rounded box stays transparent');
  closeArray(renderInstancesOver(packed.instances, packed.count, 50.5, -0.5, 1, bg), bg, 1e-6,
    'outside box stays background');
});
