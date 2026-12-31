/**
 * M1435: non-solid CSS outline paint (dashed / dotted / double / groove / ridge /
 * inset / outset) in batch + shaders. Pure Node: no Chrome, mock GL only.
 *
 * The fragment OUTLINE branch is mirrored 1:1 in JS (sdRoundedBox /
 * borderPerimeterS / borderDashCoverage are the exported CPU mirrors from
 * shaders.mjs) and the sampler consumes the REAL packed instance fields from
 * createInstanceFields, so the coverage profiles assert what the shader will
 * rasterize for the actual aExtra/aColor/aRadius/aPosSize slots.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  RenderBatcher,
  createInstanceFields,
  expandOutlineSpecs,
  expandShadowSpecs,
  groupInstances,
  normalizeOutlineSpec,
  writeInstanceWithOutline,
  OUTLINE_PAINT_STYLES,
  OUTLINE_DECLARED_STYLES,
  MAX_OUTLINE_WIDTH_PX,
  MAX_OUTLINE_OFFSET_PX,
} from '../../src/air-render/batch.mjs';
import {
  INSTANCE_FLAGS,
  INSTANCE_FLAGS_KNOWN_MASK,
  EXTRA_SLOTS,
  OUTLINE_STYLE,
  BORDER_PATTERN,
  MAIN_FRAGMENT_SHADER,
  MAIN_VERTEX_SHADER,
  borderPerimeterS,
  borderDashCoverage,
} from '../../src/air-render/shaders.mjs';
import { WebGL2InstancedRenderer } from '../../src/air-render/renderer.mjs';
import { createMockGL2, fetchInstancedAttribute } from './mock-gl.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_ATTRIBS,
  RENDER_KIND,
  writeInstance,
} from '../../src/air-contracts/instance-layout.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)))),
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

const OFF_PARAMS = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats;
const OFF_COLOR = INSTANCE_ATTRIBS.find((a) => a.name === 'aColor').offsetFloats;
const OFF_EXTRA = INSTANCE_ATTRIBS.find((a) => a.name === 'aExtra').offsetFloats;
const LOC = Object.fromEntries(INSTANCE_ATTRIBS.map((a) => [a.name, a.location]));

function boxSpec(extra = {}) {
  return {
    kind: RENDER_KIND.BOX,
    rect: [10, 10, 100, 50],
    color: [1, 0, 0, 1],
    ...extra,
  };
}

function closeArray(actual, expected, eps = 1e-9, msg) {
  assert.ok(actual && typeof actual.length === 'number', msg || 'expected array');
  assert.equal(actual.length, expected.length, msg);
  for (let i = 0; i < expected.length; i += 1) {
    if (Number.isNaN(expected[i])) {
      assert.ok(Number.isNaN(actual[i]), `${msg || 'array'}[${i}]: expected NaN, got ${actual[i]}`);
    } else {
      assert.ok(Math.abs(actual[i] - expected[i]) <= eps,
        `${msg || 'array'}[${i}]: expected ${expected[i]}, got ${actual[i]}`);
    }
  }
}

function approx(actual, expected, eps = 1e-6, msg) {
  assert.ok(Math.abs(actual - expected) <= eps, `${msg || 'approx'}: expected ${expected}, got ${actual}`);
}

function clamp01(v) {
  return Math.min(1, Math.max(0, v));
}

// ---- JS mirror of MAIN_FRAGMENT_SHADER helpers/OUTLINE branch -----------------

function sdRoundedBox(px, py, hxIn, hyIn, radii) {
  const hx = Math.max(hxIn, 0);
  const hy = Math.max(hyIn, 0);
  let cornerR;
  if (px < 0) cornerR = py < 0 ? radii[0] : radii[3];
  else cornerR = py < 0 ? radii[1] : radii[2];
  const r = Math.min(Math.max(cornerR, 0), Math.min(hx, hy));
  const qx = Math.abs(px) - hx + r;
  const qy = Math.abs(py) - hy + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

// Sample the shader's (flags & FLAG_OUTLINE) branch for a packed instance at
// absolute canvas CSS coordinates (cssX, cssY) with device pixel ratio dpr.
function sampleOutlinePacked(packed, cssX, cssY, dpr = 1) {
  const flags = Math.round(packed.aParams[3]);
  assert.equal(flags & INSTANCE_FLAGS.OUTLINE, INSTANCE_FLAGS.OUTLINE, 'sampleOutlinePacked requires an OUTLINE instance');
  const [rx, ry, rw, rh] = packed.aPosSize;
  const cx = rx + rw / 2;
  const cy = ry + rh / 2;
  const lx = (cssX - cx) * dpr;
  const ly = (cssY - cy) * dpr;
  const hx = (rw / 2) * dpr;
  const hy = (rh / 2) * dpr;
  const radiiPx = packed.aRadius.map((r) => r * dpr);
  const ow = Math.max(packed.aExtra[0] * dpr, 0);
  const off = packed.aExtra[1] * dpr;
  const oStyle = Math.round(packed.aExtra[2]);
  const color = packed.aColor.slice();
  const bOuter = [Math.max(hx + off + ow, 0), Math.max(hy + off + ow, 0)];
  const rOuter = radiiPx.map((r) => Math.max(r + off + ow, 0));
  const bInner = [Math.max(hx + off, 0), Math.max(hy + off, 0)];
  const rInner = radiiPx.map((r) => Math.max(r + off, 0));
  const dOuter = sdRoundedBox(lx, ly, bOuter[0], bOuter[1], rOuter);
  const dInner = sdRoundedBox(lx, ly, bInner[0], bInner[1], rInner);
  const covOuterO = clamp01(0.5 - dOuter);
  const covInnerO = clamp01(0.5 - dInner);
  let bandCov = clamp01(covOuterO - covInnerO);
  let outlineCol = color;
  if (oStyle === OUTLINE_STYLE.DOUBLE) {
    const third = Math.max(ow / 3, 0);
    const covOuterLine = clamp01(0.5 - dOuter) - clamp01(0.5 - (dOuter + third));
    const covInnerLine = clamp01(0.5 - (dInner - third)) - clamp01(0.5 - dInner);
    bandCov = Math.min(clamp01(covOuterLine) + clamp01(covInnerLine), 1);
  } else if (oStyle === OUTLINE_STYLE.DASHED || oStyle === OUTLINE_STYLE.DOTTED) {
    const arc = borderPerimeterS(lx, ly, bOuter[0], bOuter[1], rOuter);
    bandCov = clamp01(bandCov * borderDashCoverage(arc, ow, oStyle));
  } else if (oStyle === OUTLINE_STYLE.GROOVE || oStyle === OUTLINE_STYLE.RIDGE
    || oStyle === OUTLINE_STYLE.INSET || oStyle === OUTLINE_STYLE.OUTSET) {
    const odx = Math.abs(lx) - hx;
    const ody = Math.abs(ly) - hy;
    const topLeftSide = lx < 0 ? (ly < 0 || odx > ody) : (ly < 0 && ody > odx);
    const darkTopLeft = oStyle === OUTLINE_STYLE.GROOVE || oStyle === OUTLINE_STYLE.INSET;
    const useDark = darkTopLeft ? topLeftSide : !topLeftSide;
    const light = [
      color[0] + (1 - color[0]) * 0.35,
      color[1] + (1 - color[1]) * 0.35,
      color[2] + (1 - color[2]) * 0.35,
      color[3],
    ];
    const dark = [color[0] * 0.5, color[1] * 0.5, color[2] * 0.5, color[3]];
    outlineCol = useDark ? dark : light;
  }
  const a = outlineCol[3] * bandCov;
  return {
    coverage: bandCov,
    alpha: a,
    rgb: outlineCol.slice(0, 3),
    premul: [outlineCol[0] * a, outlineCol[1] * a, outlineCol[2] * a, a],
  };
}

function packItemsLike(items) {
  const buffer = new Float32Array(items.length * INSTANCE_STRIDE_FLOATS);
  items.forEach((item, i) => {
    writeInstance(buffer, i, {
      aPosSize: item.rect,
      aMatLoc1: [1, 0, 0, 1],
      aMatLoc2: [0, 0, 0, 0],
      aRadius: item.radius || [0, 0, 0, 0],
      aColor: item.color || [1, 1, 1, 1],
      aParams: [item.kind, item.texOrAtlasPage || 0, -1, item.flags || 0],
      aExtra: item.extra || [0, 0, 0, 0],
      aBorderColor: [0, 0, 0, 0],
      aClipRect: [0, 0, -1, 0],
      aUVRect: item.uvRect || [0, 0, 1, 1],
    });
  });
  return {
    buffer,
    instanceCount: items.length,
    strideFloats: INSTANCE_STRIDE_FLOATS,
    byteLength: buffer.byteLength,
    floatLength: buffer.length,
  };
}

function makePlan(items) {
  const packed = packItemsLike(items);
  return {
    plan: {
      items,
      count: items.length,
      instances: packed.buffer,
      texturePages: [0],
      viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, dpr: 1 },
    },
    packed,
  };
}

function assertMirrorMatchesFormula(packed, style, width, offset, dpr = 1) {
  // Cross-check the JS mirror against the independent shader helper formula
  // along the straight part of the top side (the shader's OUTLINE outer box
  // takes radius max(radius + offset + width, 0), so a sharp element still
  // gets a rounded outer corner of radius offset + width).
  const [rx, ry, rw, rh] = packed.aPosSize;
  const cx = rx + rw / 2;
  const cy = ry + rh / 2;
  const outerHx = (rw / 2 + offset + width) * dpr;
  const outerRadius = (offset + width) * dpr;
  const topStart = cx - outerHx + outerRadius; // CSS px, arc length 0
  const outerList = [];
  for (let step = 0; step < 80; step += 1) {
    const x = topStart + 0.25 + step * 0.5;
    const y = cy - rh / 2 - offset - width / 2;
    const res = sampleOutlinePacked(packed, x, y, dpr);
    const arc = (x - topStart) * dpr;
    const expected = borderDashCoverage(
      arc,
      width * dpr,
      style === 'dashed' ? BORDER_PATTERN.DASHED : BORDER_PATTERN.DOTTED,
    );
    approx(res.coverage, expected, 1e-9, `${style} formula parity at step ${step}`);
    outerList.push(res.coverage);
  }
  return outerList;
}

// ---- A. Packing / slot contract ----------------------------------------------

test('M1435 OUTLINE_STYLE codes: dashed/dotted reuse M1391 BORDER_PATTERN values; solid stays 0', () => {
  assert.equal(OUTLINE_STYLE.SOLID, 0);
  assert.equal(OUTLINE_STYLE.DASHED, 2);
  assert.equal(OUTLINE_STYLE.DOTTED, 3);
  assert.equal(OUTLINE_STYLE.DOUBLE, 4);
  assert.equal(OUTLINE_STYLE.GROOVE, 5);
  assert.equal(OUTLINE_STYLE.RIDGE, 6);
  assert.equal(OUTLINE_STYLE.INSET, 7);
  assert.equal(OUTLINE_STYLE.OUTSET, 8);
  assert.equal(OUTLINE_STYLE.DASHED, BORDER_PATTERN.DASHED, 'dashed code feeds borderDashCoverage directly');
  assert.equal(OUTLINE_STYLE.DOTTED, BORDER_PATTERN.DOTTED, 'dotted code feeds borderDashCoverage directly');
  assert.equal(EXTRA_SLOTS.outlineStyle, 2);
  assert.equal(EXTRA_SLOTS.outlineWidth, 0);
  assert.equal(EXTRA_SLOTS.outlineOffset, 1);
  assert.equal(INSTANCE_FLAGS_KNOWN_MASK & INSTANCE_FLAGS.OUTLINE, INSTANCE_FLAGS.OUTLINE);
  for (const style of ['solid', 'dashed', 'dotted', 'double', 'groove', 'ridge', 'inset', 'outset']) {
    assert.ok(OUTLINE_PAINT_STYLES.includes(style), `${style} is paintable`);
    assert.ok(OUTLINE_DECLARED_STYLES.includes(style), `${style} is a declared CSS style`);
  }
  for (const style of ['none', 'hidden', 'auto']) {
    assert.equal(OUTLINE_PAINT_STYLES.includes(style), false, `${style} is declared but unpainted`);
  }
});

test('M1435 normalizeOutlineSpec: dashed/dotted/double/groove/ridge/inset/outset paint; none/hidden/auto do not', () => {
  const color = [0.25, 0.5, 0.75, 1];
  for (const style of ['dashed', 'dotted', 'double', 'groove', 'ridge', 'inset', 'outset']) {
    const norm = normalizeOutlineSpec({ width: 3, offset: 2, color, style });
    assert.deepEqual(norm, { valid: true, present: true, width: 3, offset: 2, color, style },
      `${style} normalizes with its style keyword`);
  }
  for (const style of ['none', 'hidden', 'auto']) {
    assert.deepEqual(
      normalizeOutlineSpec({ width: 3, color, style }),
      { valid: false, present: true },
      `${style} stays declared-but-unpainted`,
    );
  }
  // Shorthand string carries the non-solid style keyword.
  const str = normalizeOutlineSpec('3px dashed rgb(0 0 255)');
  assert.equal(str.valid, true);
  assert.equal(str.style, 'dashed');
  assert.equal(str.width, 3);
  closeArray(str.color, [0, 0, 1, 1], 1e-9);
  // Clamps apply to non-solid styles too.
  const clamped = normalizeOutlineSpec({ width: 1e9, offset: -1e9, color, style: 'double' });
  assert.equal(clamped.width, MAX_OUTLINE_WIDTH_PX);
  assert.equal(clamped.offset, -MAX_OUTLINE_OFFSET_PX);
  assert.equal(clamped.style, 'double');
});

test('M1435 createInstanceFields packs the style code in aExtra[2]; solid slots unchanged', () => {
  const color = [0, 1, 0, 1];
  const styles = [
    ['solid', 0],
    ['dashed', 2],
    ['dotted', 3],
    ['double', 4],
    ['groove', 5],
    ['ridge', 6],
    ['inset', 7],
    ['outset', 8],
  ];
  for (const [style, code] of styles) {
    const fields = createInstanceFields(boxSpec({
      outline: { width: 2, offset: 3, color, style },
    }));
    assert.equal(fields.aParams[0], RENDER_KIND.BOX, `${style}: BOX kind`);
    assert.equal(fields.aParams[3] & INSTANCE_FLAGS.OUTLINE, INSTANCE_FLAGS.OUTLINE, `${style}: OUTLINE bit`);
    closeArray(fields.aExtra, [2, 3, code, 0], 0, `${style}: aExtra = [width, offset, styleCode, 0]`);
    closeArray(fields.aColor, color, 0, `${style}: outline color in aColor`);
    closeArray(fields.aBorderColor, [0, 0, 0, 0], 0, `${style}: aBorderColor stays transparent`);
    closeArray(fields.aPosSize, [10, 10, 100, 50], 0, `${style}: element rect kept (shader offsets)`);
  }
  // Flat outlineStyle alias works too.
  const flat = createInstanceFields(boxSpec({
    outlineWidth: 2, outlineOffset: 1, outlineColor: color, outlineStyle: 'dotted',
  }));
  closeArray(flat.aExtra, [2, 1, 3, 0], 0, 'flat outlineStyle packs code 3');
  assert.equal(flat.aParams[3] & INSTANCE_FLAGS.OUTLINE, INSTANCE_FLAGS.OUTLINE);
});

test('M1435 pure role=outline items read style from extra[2] / aExtra[2] / outlineStyle', () => {
  const color = [0, 0, 1, 1];
  const numeric = createInstanceFields(boxSpec({ role: 'outline', color, radius: 6, extra: [2, 3, 2, 0] }));
  assert.equal(numeric.aParams[3] & INSTANCE_FLAGS.OUTLINE, INSTANCE_FLAGS.OUTLINE);
  closeArray(numeric.aExtra, [2, 3, 2, 0], 0, 'numeric style code 2 (dashed) from extra[2]');
  closeArray(numeric.aRadius, [6, 6, 6, 6], 0);

  const keyword = createInstanceFields(boxSpec({ role: 'outline', color, extra: [2, 3, 'double', 0] }));
  closeArray(keyword.aExtra, [2, 3, 4, 0], 0, 'keyword style in extra[2]');

  const fromAExtra = createInstanceFields(boxSpec({ role: 'outline', color, aExtra: [3, 1, 3, 0] }));
  closeArray(fromAExtra.aExtra, [3, 1, 3, 0], 0, 'aExtra carries dotted');

  const flat = createInstanceFields(boxSpec({ role: 'outline', color, extra: [2, 0, 0, 0], outlineStyle: 'ridge' }));
  closeArray(flat.aExtra, [2, 0, 6, 0], 0, 'flat outlineStyle overrides solid slot');

  const solid = createInstanceFields(boxSpec({ role: 'outline', color, extra: [2, 3, 0, 0] }));
  closeArray(solid.aExtra, [2, 3, 0, 0], 0, 'solid role band byte-identical to M852');

  const none = createInstanceFields(boxSpec({ role: 'outline', color, extra: [2, 3, 'none', 0] }));
  assert.equal(none.aParams[3] & INSTANCE_FLAGS.OUTLINE, 0, 'none style clears the OUTLINE bit');
});

// ---- B. Expansion / emission ------------------------------------------------

test('M1435 expandOutlineSpecs/writeInstanceWithOutline/groupInstances/RenderBatcher emit non-solid band before fill', () => {
  const cases = [['dashed', 2], ['dotted', 3], ['double', 4], ['groove', 5], ['ridge', 6], ['inset', 7], ['outset', 8]];
  for (const [style, code] of cases) {
    const spec = boxSpec({ outline: { width: 3, offset: 2, color: [0, 1, 0, 1], style } });
    const out = expandOutlineSpecs(spec);
    assert.equal(out.length, 2, `${style}: band + stripped fill`);
    assert.equal(out[0].role, 'outline');
    assert.equal(out[1].outline, undefined, `${style}: fill clone has outline stripped`);
    const band = createInstanceFields(out[0]);
    assert.equal(band.aParams[3] & INSTANCE_FLAGS.OUTLINE, INSTANCE_FLAGS.OUTLINE);
    closeArray(band.aExtra, [3, 2, code, 0], 0, `${style}: copy packs [width, offset, styleCode, 0]`);
    closeArray(band.aColor, [0, 1, 0, 1], 0);
    const fill = createInstanceFields(out[1]);
    assert.equal(fill.aParams[3] & INSTANCE_FLAGS.OUTLINE, 0);
    closeArray(fill.aColor, [1, 0, 0, 1], 0);

    const target = new Float32Array(INSTANCE_STRIDE_FLOATS * 2);
    assert.equal(writeInstanceWithOutline(target, 0, spec), 2, `${style}: writes 2 instances`);
    assert.equal(Math.round(target[OFF_PARAMS + 3]) & INSTANCE_FLAGS.OUTLINE, INSTANCE_FLAGS.OUTLINE);
    closeArray(Array.from(target.subarray(OFF_EXTRA, OFF_EXTRA + 4)), [3, 2, code, 0], 0, `${style}: written band aExtra`);
    closeArray(Array.from(target.subarray(OFF_COLOR, OFF_COLOR + 4)), [0, 1, 0, 1], 0);
    assert.equal(Math.round(target[INSTANCE_STRIDE_FLOATS + OFF_PARAMS + 3]) & INSTANCE_FLAGS.OUTLINE, 0);

    const grouped = groupInstances([spec]);
    assert.equal(grouped.instanceCount, 2, `${style}: grouped fill + band`);
    const batcher = new RenderBatcher();
    assert.equal(batcher.push(spec), 1, `${style}: band precedes returned fill index`);
    assert.equal(batcher.instanceCount, 2);
  }
});

test('M1435 composition: dashed outline composes with box-shadow and form-control focus ring', () => {
  const shadowed = boxSpec({
    outline: { width: 2, offset: 3, color: [0, 1, 0, 1], style: 'dashed' },
    boxShadow: [{ x: 0, y: 6, blur: 12, spread: 4, color: [0, 0, 0, 0.5] }],
  });
  const out = expandShadowSpecs(shadowed);
  assert.equal(out.length, 3, 'shadow copy + dashed band + fill');
  assert.equal(createInstanceFields(out[0]).aParams[3] & INSTANCE_FLAGS.OUTER_SHADOW, INSTANCE_FLAGS.OUTER_SHADOW);
  closeArray(createInstanceFields(out[1]).aExtra, [2, 3, 2, 0], 0, 'dashed band survives composition');
  assert.equal(createInstanceFields(out[2]).aParams[3] & INSTANCE_FLAGS.OUTLINE, 0);

  const control = boxSpec({
    rect: [10, 10, 20, 20],
    formControl: { kind: 'checkbox', checked: true, accentColor: [0, 1, 0, 1] },
    outline: { width: 2, offset: 3, color: [0, 0, 1, 1], style: 'dotted' },
  });
  const ring = expandShadowSpecs(control);
  assert.equal(ring.length, 2, 'focus-ring band + control primitive');
  assert.equal(ring[0].role, 'outline');
  assert.equal(ring[1].role, 'form-control');
  closeArray(createInstanceFields(ring[0]).aExtra, [2, 3, 3, 0], 0, 'dotted focus ring keeps style code 3');
});

// ---- C. Dashed outline paint -------------------------------------------------

test('M1435 dashed outline: dash/gap runs along the top edge match 2w/2w period; interior empty', () => {
  const packed = createInstanceFields(boxSpec({
    rect: [10, 10, 100, 50],
    radius: 0,
    outline: { width: 2, offset: 0, color: [1, 0, 0, 1], style: 'dashed' },
  }));
  closeArray(packed.aExtra, [2, 0, 2, 0], 0);
  // Outer box left edge = 10 - 0 - 2 = 8 with outer corner radius w = 2 (the
  // shader's max(radius + offset + width, 0)), so the top straight edge runs
  // x in [10, 110] with arc length s = x - 10. Sample the top band pixel row
  // y=9.5 (inside (8,10)).
  const topStart = 10;
  const w = 2;
  const period = 4 * w; // 2w dash + 2w gap
  const dashLen = 2 * w;
  const covs = [];
  for (let k = 0; k < 100; k += 1) {
    const x = 10.5 + k;
    const res = sampleOutlinePacked(packed, x, 9.5, 1);
    const s = x - topStart;
    const t = ((s % period) + period) % period;
    const expected = clamp01(Math.min(t, dashLen - t) + 0.5);
    approx(res.coverage, expected, 1e-9, `dashed top edge x=${x}`);
    covs.push(res.coverage);
  }
  assert.equal(Math.max(...covs), 1, 'full dash coverage present');
  assert.equal(Math.min(...covs), 0, 'transparent gaps present');

  // 100 pixel centers = 25 exact 4px runs alternating 4px dashes / 4px gaps.
  const runs = [];
  for (const c of covs) {
    const state = c > 0.99 ? 'on' : (c < 0.01 ? 'off' : 'aa');
    if (runs.length && runs[runs.length - 1].state === state) runs[runs.length - 1].length += 1;
    else runs.push({ state, length: 1 });
  }
  assert.equal(runs.length, 25, '25 full runs across 100px');
  runs.forEach((r, i) => {
    assert.equal(r.state, i % 2 === 0 ? 'on' : 'off', `run ${i} alternates on/off`);
    assert.equal(r.length, dashLen, `run ${i} is ${dashLen}px (2w)`);
  });
  // Rising-edge spacing equals the full period 4w.
  const rising = [];
  for (let k = 1; k < covs.length; k += 1) {
    if (covs[k] > 0.5 && covs[k - 1] <= 0.5) rising.push(k);
  }
  assert.ok(rising.length >= 12);
  for (let i = 1; i < rising.length; i += 1) assert.equal(rising[i] - rising[i - 1], period);

  // Soft dash ends: half coverage exactly at the dash boundary, ramp across 1px.
  const boundaryX = topStart + dashLen; // s = 4
  approx(sampleOutlinePacked(packed, boundaryX, 9.5, 1).coverage, 0.5, 1e-9, 'boundary half coverage');
  approx(sampleOutlinePacked(packed, boundaryX - 0.25, 9.5, 1).coverage, 0.75, 1e-9, 'ramp inside dash');
  approx(sampleOutlinePacked(packed, boundaryX + 0.25, 9.5, 1).coverage, 0.25, 1e-9, 'ramp inside gap');

  // Zero interior fill: center and every sampled interior point of the element.
  const center = sampleOutlinePacked(packed, 60, 35, 1);
  assert.equal(center.coverage, 0, 'center of element has no outline coverage');
  assert.equal(center.premul[3], 0);
  for (let gx = 12; gx <= 108; gx += 4) {
    for (let gy = 12; gy <= 58; gy += 4) {
      assert.equal(sampleOutlinePacked(packed, gx, gy, 1).coverage, 0,
        `interior point (${gx},${gy}) must stay unpainted`);
    }
  }
});

test('M1435 dashed outline: arc length is continuous around rounded corners (no holes)', () => {
  const packed = createInstanceFields(boxSpec({
    rect: [10, 10, 100, 50],
    radius: 8,
    outline: { width: 2, offset: 0, color: [1, 0, 0, 1], style: 'dashed' },
  }));
  // Outer outline box: center (60,35), half 52x27, radius 8+2=10.
  const cx = 60;
  const cy = 35;
  const hxO = 52;
  const hyO = 27;
  const rOuter = [10, 10, 10, 10];
  const ow = 2;
  const path = [];
  // Top edge midline y = 9 from x=22 to the top-right arc start x=102.
  for (let x = 22; x < 102; x += 0.5) path.push([x, 9, 'top']);
  // Top-right corner arc at mid-band radius 9 around corner center (102, 18).
  for (let deg = -90; deg <= 0; deg += 1) {
    const a = (deg * Math.PI) / 180;
    path.push([102 + 9 * Math.cos(a), 18 + 9 * Math.sin(a), 'arc']);
  }
  // Right edge midline x = 111 from y=18 down to y=40.
  for (let y = 18; y <= 40; y += 0.5) path.push([111, y, 'right']);

  const perim = perimeterOf(hxO, hyO, rOuter);
  const period = 4 * ow; // 8px dashed period (2w dash / 2w gap)
  const dashLen = 2 * ow;
  let prevS = null;
  let arcOn = 0;
  let arcOff = 0;
  for (let i = 0; i < path.length; i += 1) {
    const [x, y, where] = path[i];
    const res = sampleOutlinePacked(packed, x, y, 1);
    const s = borderPerimeterS(x - cx, y - cy, hxO, hyO, rOuter);
    // Coverage is a pure function of the continuous arc length s (so a
    // corner can never introduce a hole the straight edges do not have).
    approx(res.coverage, borderDashCoverage(s, ow, BORDER_PATTERN.DASHED), 1e-9, `corner arc function of s at ${i}`);
    if (prevS !== null) {
      let ds = s - prevS;
      if (ds < -10) ds += perim;
      assert.ok(ds >= 0 && ds <= 0.6, `arc length continuous at point ${i}: ds=${ds}`);
    }
    prevS = s;
    // Along the band midline the geometry keeps full coverage: only the dash
    // mask modulates. Partial coverage (0 < c < 1) is allowed only inside the
    // 0.5px AA ramp around a regular dash endpoint (mod period 0 or dashLen);
    // any value in between would be a corner hole/seam.
    if (res.coverage > 0.01 && res.coverage < 0.99) {
      const t = ((s % period) + period) % period;
      const distToEdge = Math.min(Math.abs(t), Math.abs(t - dashLen), Math.abs(period - t));
      assert.ok(distToEdge <= 0.5 + 1e-9,
        `partial coverage only at dash endpoints (s=${s}, t=${t}, cov=${res.coverage})`);
    }
    if (where === 'arc') {
      if (res.coverage > 0.99) arcOn += 1;
      else if (res.coverage < 0.01) arcOff += 1;
    }
  }
  assert.ok(arcOn > 5, `dashes continue across the rounded corner arc (${arcOn} on samples)`);
  assert.ok(arcOff > 5, `gaps continue across the rounded corner arc (${arcOff} off samples)`);
  // Corner interior is empty.
  assert.equal(sampleOutlinePacked(packed, 60, 35, 1).coverage, 0);
  assert.equal(sampleOutlinePacked(packed, 102, 18, 1).coverage, 0, 'corner center stays unpainted');
});

function perimeterOf(hx, hy, radii) {
  const minH = Math.min(hx, hy);
  const r = radii.map((v) => Math.min(Math.max(v, 0), minH));
  const top = Math.max(2 * hx - r[0] - r[1], 0);
  const right = Math.max(2 * hy - r[1] - r[2], 0);
  const bottom = Math.max(2 * hx - r[2] - r[3], 0);
  const left = Math.max(2 * hy - r[3] - r[0], 0);
  return top + right + bottom + left + (Math.PI / 2) * (r[0] + r[1] + r[2] + r[3]);
}

// ---- D. Dotted outline paint -------------------------------------------------

test('M1435 dotted outline: dot centers on the perimeter with 2w gaps; interior empty', () => {
  const packed = createInstanceFields(boxSpec({
    rect: [10, 10, 100, 50],
    radius: 0,
    outline: { width: 2, offset: 0, color: [0, 0, 1, 1], style: 'dotted' },
  }));
  closeArray(packed.aExtra, [2, 0, 3, 0], 0);
  // Top straight outer edge starts at x=10 (outer corner radius w=2);
  // dotted = w dot / w gap -> period 2w = 4, dot 2.
  const topStart = 10;
  const w = 2;
  const period = 2 * w;
  // Exact dot centers at s = w/2 mod 2w (= 1 mod 4) -> x = 11 + 4k.
  let centers = 0;
  for (let k = 0; k <= 24; k += 1) {
    const x = topStart + w / 2 + k * period; // 11 + 4k
    if (x > 108) break;
    approx(sampleOutlinePacked(packed, x, 9.5, 1).coverage, 1, 1e-9, `dot center at x=${x}`);
    centers += 1;
  }
  assert.ok(centers >= 20, 'dot centers repeat along the top edge');
  // Gap centers at s = 1.5*period? dot spans [0,2), gap [2,4): gap center at s=3.
  for (let k = 0; k <= 24; k += 1) {
    const x = topStart + 3 + k * period; // 13 + 4k
    if (x > 108) break;
    assert.equal(sampleOutlinePacked(packed, x, 9.5, 1).coverage, 0, `gap center at x=${x}`);
  }
  // 1px pixel-center row: 25 exact periods of 2 on / 2 off (50 runs of 2).
  const covs = [];
  for (let k = 0; k < 100; k += 1) covs.push(sampleOutlinePacked(packed, 10.5 + k, 9.5, 1).coverage);
  const runs = [];
  for (const c of covs) {
    const state = c > 0.99 ? 'on' : (c < 0.01 ? 'off' : 'aa');
    if (runs.length && runs[runs.length - 1].state === state) runs[runs.length - 1].length += 1;
    else runs.push({ state, length: 1 });
  }
  assert.equal(runs.length, 50, '50 runs (25 dots + 25 gaps) across 100px');
  runs.forEach((r, i) => {
    assert.equal(r.state, i % 2 === 0 ? 'on' : 'off', `run ${i} alternates dot/gap`);
    assert.equal(r.length, w, `run ${i} is ${w}px (w)`);
  });
  // Dots also appear on the right and bottom/left sides.
  const rightCovs = [];
  for (let y = 12; y <= 58; y += 1) rightCovs.push(sampleOutlinePacked(packed, 111.5, y, 1).coverage);
  assert.ok(rightCovs.some((c) => c > 0.99), 'dots on the right outline edge');
  assert.ok(rightCovs.some((c) => c < 0.01), 'gaps between dots on the right edge');
  const leftCovs = [];
  for (let y = 12; y <= 58; y += 1) leftCovs.push(sampleOutlinePacked(packed, 8.5, y, 1).coverage);
  assert.ok(leftCovs.some((c) => c > 0.99), 'dots on the left outline edge');
  assert.ok(leftCovs.some((c) => c < 0.01), 'gaps between dots on the left edge');
  // Interior empty.
  for (let gx = 14; gx <= 106; gx += 6) {
    for (let gy = 14; gy <= 56; gy += 6) {
      assert.equal(sampleOutlinePacked(packed, gx, gy, 1).coverage, 0, `dotted interior (${gx},${gy})`);
    }
  }
});

// ---- E. Double outline paint -------------------------------------------------

test('M1435 double outline: coverage profile [0, band, 0 gap, band, 0 inside]', () => {
  const color = [0.2, 0.4, 0.6, 1];
  const packed = createInstanceFields(boxSpec({
    rect: [10, 10, 100, 50],
    radius: 0,
    outline: { width: 9, offset: 0, color, style: 'double' },
  }));
  closeArray(packed.aExtra, [9, 0, 4, 0], 0);
  // Horizontal line through vertical center y=35 crossing the left strip:
  // outer edge x=1, inner edge x=10, width 9 -> 3px lines / 3px gap.
  const xs = [];
  const covs = [];
  for (let x = 0.5; x <= 14.5; x += 1) {
    xs.push(x);
    covs.push(sampleOutlinePacked(packed, x, 35, 1).coverage);
  }
  assert.deepEqual(covs, [0, 1, 1, 1, 0, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0],
    'outside 0 | outer band 3 | gap 3 | inner band 3 | interior 0');

  // Run-length summary of the coverage profile: exactly two stroke bands with a
  // transparent gap between them (catches a single-ring / solid-fallback bug).
  const segments = [];
  for (let i = 0; i < covs.length; i += 1) {
    const kind = covs[i] > 0.99 ? 'band' : (covs[i] < 0.01 ? 'empty' : 'aa');
    if (segments.length && segments[segments.length - 1].kind === kind) segments[segments.length - 1].len += 1;
    else segments.push({ kind, len: 1 });
  }
  assert.deepEqual(segments.map((s) => s.kind), ['empty', 'band', 'empty', 'band', 'empty']);
  assert.deepEqual(segments.map((s) => s.len), [1, 3, 3, 3, 5]);
  const bandIndices = [1, 2, 3, 7, 8, 9];
  for (const idx of bandIndices) {
    const res = sampleOutlinePacked(packed, xs[idx], 35, 1);
    closeArray(res.rgb, color.slice(0, 3), 1e-9, `double band color at x=${xs[idx]}`);
    approx(res.alpha, 1, 1e-9, `double band alpha at x=${xs[idx]}`);
  }
  for (const idx of [4, 5, 6]) {
    const res = sampleOutlinePacked(packed, xs[idx], 35, 1);
    assert.equal(res.alpha, 0, `transparent gap at x=${xs[idx]}`);
  }
  // Interior deep inside the element stays empty.
  for (let gx = 12; gx <= 108; gx += 4) {
    for (let gy = 12; gy <= 58; gy += 4) {
      assert.equal(sampleOutlinePacked(packed, gx, gy, 1).coverage, 0, `double interior (${gx},${gy})`);
    }
  }
});

test('M1435 double outline: fractional width 7.5 splits into exact width/3 strips via SDF AA', () => {
  const packed = createInstanceFields(boxSpec({
    rect: [10, 10, 100, 50],
    radius: 0,
    outline: { width: 7.5, offset: 0, color: [1, 1, 1, 1], style: 'double' },
  }));
  // Outer edge x=2.5; outer line [2.5,5.0], gap (5.0,7.5), inner line [7.5,10.0].
  approx(sampleOutlinePacked(packed, 3.75, 35, 1).coverage, 1, 1e-9, 'outer band center');
  assert.equal(sampleOutlinePacked(packed, 6.25, 35, 1).coverage, 0, 'gap center transparent');
  approx(sampleOutlinePacked(packed, 8.75, 35, 1).coverage, 1, 1e-9, 'inner band center');

  // Integrate coverage across the full strip at 0.02px resolution: two bands of
  // 7.5/3 = 2.5px each -> total covered length 5px.
  const dx = 0.02;
  let integral = 0;
  let positiveRuns = 0;
  let inPositive = false;
  for (let x = 0; x <= 14; x += dx) {
    const c = sampleOutlinePacked(packed, x, 35, 1).coverage;
    integral += c * dx;
    if (c > 1e-6 && !inPositive) { inPositive = true; positiveRuns += 1; }
    if (c <= 1e-6) inPositive = false;
  }
  approx(integral, 2 * (7.5 / 3), 0.02, 'integrated coverage equals two width/3 bands');
  assert.equal(positiveRuns, 2, 'exactly two positive runs');
  // The gap at x in (5, 7.5) is empty with a sharp AA edge.
  approx(sampleOutlinePacked(packed, 5.0, 35, 1).coverage, 0.5, 1e-9, 'outer line AA edge at 5.0');
  approx(sampleOutlinePacked(packed, 7.5, 35, 1).coverage, 0.5, 1e-9, 'inner line AA edge at 7.5');
});

test('M1435 double outline: DPR 2 produces the same CSS-px coverage profile', () => {
  const packed = createInstanceFields(boxSpec({
    rect: [10, 10, 100, 50],
    radius: 0,
    outline: { width: 9, offset: 0, color: [0.2, 0.4, 0.6, 1], style: 'double' },
  }));
  const dpr1 = [];
  const dpr2 = [];
  for (let x = 0.5; x <= 12.5; x += 1) {
    dpr1.push(sampleOutlinePacked(packed, x, 35, 1).coverage);
    dpr2.push(sampleOutlinePacked(packed, x, 35, 2).coverage);
  }
  closeArray(dpr2, dpr1, 1e-9, 'DPR 2 scales ow to device px before the /3 split');
  assert.deepEqual(dpr1, [0, 1, 1, 1, 0, 0, 0, 1, 1, 1, 0, 0, 0]);
});

// ---- F. Solid parity + outline-offset ---------------------------------------

test('M1435 solid outline parity: exact single band, same slot values and instance counts as M852', () => {
  const spec = boxSpec({ outline: { width: 2, offset: 3, color: [0, 1, 0, 1], style: 'solid' } });
  const expanded = expandOutlineSpecs(spec);
  assert.equal(expanded.length, 2, 'solid still emits band + fill');
  const band = createInstanceFields(expanded[0]);
  assert.equal(band.aParams[3] & INSTANCE_FLAGS.OUTLINE, INSTANCE_FLAGS.OUTLINE);
  closeArray(band.aExtra, [2, 3, 0, 0], 0, 'solid aExtra byte-identical to M852');
  const grouped = groupInstances([spec]);
  assert.equal(grouped.instanceCount, 2);
  const batcher = new RenderBatcher();
  assert.equal(batcher.push(spec), 1);
  assert.equal(batcher.instanceCount, 2);

  // Coverage profile along y=35 for offset 3 width 2: band on x in (5,7).
  const packed = createInstanceFields(spec);
  const profile = [];
  for (let x = 3.5; x <= 10.5; x += 1) profile.push(sampleOutlinePacked(packed, x, 35, 1).coverage);
  assert.deepEqual(profile, [0, 0, 1, 1, 0, 0, 0, 0], 'single solid band [0, 1, 1, 0]');
  // Offset shifts the band outward by outlineOffset.
  const offsetPacked = createInstanceFields(boxSpec({
    outline: { width: 2, offset: 3, color: [1, 0, 0, 1], style: 'solid' },
  }));
  approx(sampleOutlinePacked(offsetPacked, 6, 35, 1).coverage, 1, 1e-9, 'offset band middle');
  assert.equal(sampleOutlinePacked(offsetPacked, 9.5, 35, 1).coverage, 0, 'unoffset position between inner edge and box is empty');
  assert.equal(sampleOutlinePacked(offsetPacked, 60, 35, 1).coverage, 0, 'solid interior empty');
  // Zero-offset solid: band on x in (8,10).
  const zeroOff = createInstanceFields(boxSpec({ outline: { width: 2, color: [1, 0, 0, 1] } }));
  const zProfile = [];
  for (let x = 7.5; x <= 10.5; x += 1) zProfile.push(sampleOutlinePacked(zeroOff, x, 35, 1).coverage);
  assert.deepEqual(zProfile, [0, 1, 1, 0], 'zero-offset solid band [0, 1, 1, 0]');
});

test('M1435 outline-offset honored for dashed/dotted/double', () => {
  const offset = 3;
  // Dashed width 2 offset 3: outer box left = 10-3-2 = 5, top edge y=5, band y in (5,7).
  const dashed = createInstanceFields(boxSpec({
    rect: [10, 10, 100, 50],
    radius: 0,
    outline: { width: 2, offset, color: [1, 0, 0, 1], style: 'dashed' },
  }));
  closeArray(dashed.aExtra, [2, offset, 2, 0], 0);
  // Outer box left = 10-3-2 = 5, outer corner radius = offset+width = 5, so
  // the top straight edge runs x in [10, 110] (offset band y in (5,7)).
  const topStart = 10;
  for (let k = 0; k < 40; k += 1) {
    const x = topStart + 0.25 + k * 0.5;
    const s = x - topStart;
    const t = ((s % 8) + 8) % 8;
    const expected = clamp01(Math.min(t, 4 - t) + 0.5);
    approx(sampleOutlinePacked(dashed, x, 6, 1).coverage, expected, 1e-9, `offset dashed top band x=${x}`);
  }
  assert.equal(sampleOutlinePacked(dashed, 60, 9.5, 1).coverage, 0, 'unoffset band row stays empty');
  // Dotted width 2 offset 3: dot center at s = 1 mod 4 on the offset outer box.
  const dotted = createInstanceFields(boxSpec({
    rect: [10, 10, 100, 50],
    radius: 0,
    outline: { width: 2, offset, color: [0, 0, 1, 1], style: 'dotted' },
  }));
  approx(sampleOutlinePacked(dotted, topStart + 1, 6, 1).coverage, 1, 1e-9, 'offset dotted center');
  assert.equal(sampleOutlinePacked(dotted, topStart + 3, 6, 1).coverage, 0, 'offset dotted gap');
  // Double width 9 offset 3: outer edge x = -2, lines [-2,1] and [4,7], gap (1,4).
  const dbl = createInstanceFields(boxSpec({
    rect: [10, 10, 100, 50],
    radius: 0,
    outline: { width: 9, offset, color: [0.2, 0.4, 0.6, 1], style: 'double' },
  }));
  const profile = [];
  for (let x = -1.5; x <= 8.5; x += 1) profile.push(sampleOutlinePacked(dbl, x, 35, 1).coverage);
  assert.deepEqual(profile, [1, 1, 1, 0, 0, 0, 1, 1, 1, 0, 0],
    'offset double: outer band [-2,1], gap (1,4), inner band [4,7], interior after 7');
});

test('M1435 width 0 / style none / hidden / auto / transparent paint nothing (no OUTLINE bit, one fill)', () => {
  const cases = [
    ['width 0', { width: 0, color: [1, 0, 0, 1] }],
    ['style none', { width: 2, color: [1, 0, 0, 1], style: 'none' }],
    ['style hidden', { width: 2, color: [1, 0, 0, 1], style: 'hidden' }],
    ['style auto', { width: 2, color: [1, 0, 0, 1], style: 'auto' }],
    ['transparent color', { width: 2, color: [1, 0, 0, 0], style: 'dashed' }],
  ];
  for (const [label, outline] of cases) {
    const spec = boxSpec({ outline });
    const norm = normalizeOutlineSpec(outline);
    assert.equal(norm.valid, false, `${label}: normalizeOutlineSpec invalid`);
    assert.equal(norm.present, true, `${label}: still reported present`);
    assert.equal(expandOutlineSpecs(spec)[0], spec, `${label}: expands to identity`);
    const fields = createInstanceFields(spec);
    assert.equal(fields.aParams[3] & INSTANCE_FLAGS.OUTLINE, 0, `${label}: no OUTLINE bit`);
    const batcher = new RenderBatcher();
    batcher.push(spec);
    assert.equal(batcher.instanceCount, 1, `${label}: one plain fill instance`);
    assert.equal(groupInstances([spec]).instanceCount, 1, `${label}: grouped as one fill`);
  }
  // A pre-packed OUTLINE instance with zero width never paints: shader mirror check.
  const zeroPacked = createInstanceFields(boxSpec({ flags: INSTANCE_FLAGS.OUTLINE, color: [1, 0, 0, 1] }));
  assert.equal(zeroPacked.aParams[3] & INSTANCE_FLAGS.OUTLINE, 0);
  // Direct shader-mirror guard for width 0: outer and inner boxes collapse.
  const fakePacked = {
    aParams: [RENDER_KIND.BOX, 0, -1, INSTANCE_FLAGS.OUTLINE],
    aPosSize: [10, 10, 100, 50],
    aRadius: [0, 0, 0, 0],
    aColor: [1, 0, 0, 1],
    aExtra: [0, 0, 2, 0],
  };
  assert.equal(sampleOutlinePacked(fakePacked, 8, 35, 1).coverage, 0, 'zero-width dashed band is empty');
});

// ---- G. Bevel styles (groove/ridge/inset/outset) + auto ----------------------

test('M1435 groove/ridge/inset/outset: two-tone top/left vs bottom/right bevel shading', () => {
  const color = [0.6, 0.2, 0.4, 1];
  const dark = color.slice(0, 3).map((c) => c * 0.5);
  const light = color.slice(0, 3).map((c) => c + (1 - c) * 0.35);
  const samples = {
    top: [60, 9], // y band (8,10), mid y=9
    bottom: [60, 61], // y band (60,62), mid 61
    left: [8, 35], // x band (8,10)
    right: [112, 35], // x band (110,112)
  };
  const expectedDarkTopLeft = {
    groove: { top: true, left: true, bottom: false, right: false },
    inset: { top: true, left: true, bottom: false, right: false },
    ridge: { top: false, left: false, bottom: true, right: true },
    outset: { top: false, left: false, bottom: true, right: true },
  };
  const codes = { groove: 5, ridge: 6, inset: 7, outset: 8 };
  for (const [style, map] of Object.entries(expectedDarkTopLeft)) {
    const packed = createInstanceFields(boxSpec({
      rect: [10, 10, 100, 50],
      radius: 0,
      outline: { width: 4, offset: 0, color, style },
    }));
    closeArray(packed.aExtra, [4, 0, codes[style], 0], 0, `${style}: style code`);
    for (const [side, [x, y]] of Object.entries(samples)) {
      const res = sampleOutlinePacked(packed, x, y, 1);
      approx(res.coverage, 1, 1e-9, `${style} ${side}: full band coverage`);
      closeArray(res.rgb, map[side] ? dark : light, 1e-9, `${style} ${side}: shade`);
      approx(res.alpha, 1, 1e-9, `${style} ${side}: alpha`);
      // Premultiplied output mirrors the shader's vec4(rgb*oa, oa).
      closeArray(res.premul, [...res.rgb, 1], 1e-9, `${style} ${side}: premul`);
    }
    // Corner diagonal splits: top-right corner (od.y > od.x = top side,
    // od.x > od.y = right side); bottom-left corner (od.x > od.y = left side).
    const topRightTop = sampleOutlinePacked(packed, 111, 7, 1); // local (51,-28): odx=1, ody=3 -> top
    const topRightRight = sampleOutlinePacked(packed, 112, 8, 1); // local (52,-27): odx=2, ody=2 -> right
    approx(topRightTop.coverage, 1, 1e-9);
    approx(topRightRight.coverage, 1, 1e-9);
    closeArray(topRightTop.rgb, map.top ? dark : light, 1e-9, `${style}: top-right corner top side`);
    closeArray(topRightRight.rgb, map.right ? dark : light, 1e-9, `${style}: top-right corner right side`);
    const bottomLeftLeft = sampleOutlinePacked(packed, 7, 61, 1); // local (-53,26): odx=3, ody=1 -> left
    const bottomLeftBottom = sampleOutlinePacked(packed, 8, 62, 1); // local (-52,27): odx=2, ody=2 -> bottom
    approx(bottomLeftLeft.coverage, 1, 1e-9);
    approx(bottomLeftBottom.coverage, 1, 1e-9);
    closeArray(bottomLeftLeft.rgb, map.left ? dark : light, 1e-9, `${style}: bottom-left corner left side`);
    closeArray(bottomLeftBottom.rgb, map.bottom ? dark : light, 1e-9, `${style}: bottom-left corner bottom side`);
    // Interior stays empty.
    assert.equal(sampleOutlinePacked(packed, 60, 35, 1).coverage, 0, `${style}: interior empty`);
  }
  // auto remains declared-but-unpainted.
  const autoSpec = boxSpec({ outline: { width: 2, color, style: 'auto' } });
  assert.equal(expandOutlineSpecs(autoSpec)[0], autoSpec);
  assert.equal(createInstanceFields(autoSpec).aParams[3] & INSTANCE_FLAGS.OUTLINE, 0);
});

// ---- H. Renderer + mock GL: flags / slots / uniforms / vertex expansion -----

test('M1435 WebGL2InstancedRenderer + mock GL: non-solid flags/slots/uniforms/vertex expansion', () => {
  const items = [
    {
      kind: RENDER_KIND.BOX,
      role: 'background',
      nodeId: 1435,
      rect: [10, 10, 100, 50],
      color: [1, 0, 0, 1],
      extra: [0, 0, 0, 0],
      flags: 0,
      outline: { width: 2, offset: 3, color: [0, 1, 0, 1], style: 'dashed' },
    },
    {
      kind: RENDER_KIND.BOX,
      role: 'background',
      nodeId: 1436,
      rect: [120, 10, 100, 50],
      color: [1, 1, 0, 1],
      extra: [0, 0, 0, 0],
      flags: 0,
      outline: { width: 2, offset: 0, color: [0, 0, 1, 1], style: 'dotted' },
    },
    {
      kind: RENDER_KIND.BOX,
      role: 'background',
      nodeId: 1437,
      rect: [10, 80, 100, 50],
      color: [0, 1, 1, 1],
      extra: [0, 0, 0, 0],
      flags: 0,
      outline: { width: 9, offset: 0, color: [0.5, 0.5, 0.5, 1], style: 'double' },
    },
    {
      kind: RENDER_KIND.BOX,
      role: 'background',
      nodeId: 1438,
      rect: [120, 80, 100, 50],
      color: [1, 0, 1, 1],
      extra: [0, 0, 0, 0],
      flags: 0,
      outline: { width: 2, offset: 3, color: [1, 0, 0, 1], style: 'solid' },
    },
    {
      kind: RENDER_KIND.BOX,
      role: 'outline',
      nodeId: 1439,
      rect: [240, 10, 100, 50],
      color: [0, 1, 1, 1],
      radius: [6, 6, 6, 6],
      extra: [2, 3, 2, 0],
      flags: 0,
    },
  ];
  const { plan, packed } = makePlan(items);
  plan.viewport.dpr = 2;
  const gl = createMockGL2();
  const tex = gl.createTexture();
  const r = new WebGL2InstancedRenderer({ gl, width: 800, height: 600, dpr: 2, textures: [tex] });
  r.beginFrame({ plan, packed, viewport: plan.viewport });
  const stats = r.drawPlan(plan, packed, { viewport: plan.viewport });
  r.endFrame();

  // 4 outlined boxes x (band + fill) + 1 pure role=outline band = 9 instances.
  assert.equal(stats.instanceCount, 9, 'non-solid outlines repack into band + fill instances');
  assert.equal(stats.drawCalls, 1, 'all instances merge into one instanced draw');
  const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
  assert.equal(draws.length, 1);
  assert.equal(draws[0].instances, 9);

  const expected = [
    { extra: [2, 3, 2, 0], color: [0, 1, 0, 1], pos: [10, 10, 100, 50], band: true },
    { extra: [0, 0, 0, 0], color: [1, 0, 0, 1], pos: [10, 10, 100, 50], band: false },
    { extra: [2, 0, 3, 0], color: [0, 0, 1, 1], pos: [120, 10, 100, 50], band: true },
    { extra: [0, 0, 0, 0], color: [1, 1, 0, 1], pos: [120, 10, 100, 50], band: false },
    { extra: [9, 0, 4, 0], color: [0.5, 0.5, 0.5, 1], pos: [10, 80, 100, 50], band: true },
    { extra: [0, 0, 0, 0], color: [0, 1, 1, 1], pos: [10, 80, 100, 50], band: false },
    { extra: [2, 3, 0, 0], color: [1, 0, 0, 1], pos: [120, 80, 100, 50], band: true },
    { extra: [0, 0, 0, 0], color: [1, 0, 1, 1], pos: [120, 80, 100, 50], band: false },
    { extra: [2, 3, 2, 0], color: [0, 1, 1, 1], pos: [240, 10, 100, 50], band: true },
  ];
  for (let i = 0; i < expected.length; i += 1) {
    const exp = expected[i];
    const params = fetchInstancedAttribute(draws[0], LOC.aParams, i);
    const extra = fetchInstancedAttribute(draws[0], LOC.aExtra, i);
    const color = fetchInstancedAttribute(draws[0], LOC.aColor, i);
    assert.equal(params[0], RENDER_KIND.BOX, `instance ${i}: BOX kind`);
    const flags = Math.round(params[3]);
    assert.equal(flags & INSTANCE_FLAGS.OUTLINE, exp.band ? INSTANCE_FLAGS.OUTLINE : 0, `instance ${i}: OUTLINE bit`);
    closeArray(extra, exp.extra, 0, `instance ${i}: aExtra`);
    closeArray(color, exp.color, 1e-6, `instance ${i}: aColor`);
    closeArray(fetchInstancedAttribute(draws[0], LOC.aPosSize, i), exp.pos, 0, `instance ${i}: aPosSize`);
  }
  // Pure role=outline band keeps its radius.
  closeArray(fetchInstancedAttribute(draws[0], LOC.aRadius, 8), [6, 6, 6, 6], 0, 'pure band radius');

  // Uniforms: uViewport = renderer size, uDpr = 2 (slot values above stay CSS px).
  closeArray(gl.state.uniform_uViewport, [800, 600], 0, 'uViewport uniform');
  assert.equal(gl.state.uniform_uDpr, 2, 'uDpr uniform');

  // Vertex shader expansion mirror: expand = max(width + offset, 0) + 1 CSS px.
  assert.ok(MAIN_VERTEX_SHADER.includes('expand = max(aExtra.x + aExtra.y, 0.0) + 1.0;'),
    'vertex shader expands the quad by width + offset + 1');
  const bandIndices = [0, 2, 4, 6, 8];
  for (const i of bandIndices) {
    const extra = fetchInstancedAttribute(draws[0], LOC.aExtra, i);
    const [x, y, w, h] = fetchInstancedAttribute(draws[0], LOC.aPosSize, i);
    const expandCss = Math.max(extra[0] + extra[1], 0) + 1;
    const quadLeft = x - expandCss;
    const quadTop = y - expandCss;
    const quadRight = x + w + expandCss;
    const quadBottom = y + h + expandCss;
    const bandOuterLeft = x - extra[1] - extra[0];
    const bandOuterTop = y - extra[1] - extra[0];
    const bandOuterRight = x + w + extra[1] + extra[0];
    const bandOuterBottom = y + h + extra[1] + extra[0];
    assert.ok(quadLeft <= bandOuterLeft + 1e-6, `instance ${i}: quad covers outer band left`);
    assert.ok(quadTop <= bandOuterTop + 1e-6, `instance ${i}: quad covers outer band top`);
    assert.ok(quadRight >= bandOuterRight - 1e-6, `instance ${i}: quad covers outer band right`);
    assert.ok(quadBottom >= bandOuterBottom - 1e-6, `instance ${i}: quad covers outer band bottom`);
    // The expanded quad is actually used to offset vLocalPx in the vertex shader.
    assert.ok(MAIN_VERTEX_SHADER.includes('(aQuadPos - 0.5) * (size + vec2(2.0 * expand)) + halfSize'));
  }
  // Negative offset does not shrink/expand below the box: max(width + offset, 0) + 1.
  const negBand = createInstanceFields(boxSpec({
    outline: { width: 2, offset: -1, color: [0, 1, 0, 1], style: 'dashed' },
  }));
  closeArray(negBand.aExtra, [2, -1, 2, 0], 1e-9, 'negative offset kept in slot 1');
  // Shader source wiring for the non-solid OUTLINE branch.
  assert.ok(MAIN_FRAGMENT_SHADER.includes('const int FLAG_OUTLINE = 512;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('const int OUTLINE_STYLE_DOUBLE = 4;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('const int OUTLINE_STYLE_DASHED = 2;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('const int OUTLINE_STYLE_DOTTED = 3;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('const int OUTLINE_STYLE_GROOVE = 5;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('const int OUTLINE_STYLE_OUTSET = 8;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('int oStyle = int(vExtra.z + 0.5);'), 'style code read from vExtra.z');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float arc = borderPerimeterS(vLocalPx, bOuter, rOuter, rOuterY);'),
    'dashed/dotted use outer-box arc length');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('borderDashCoverage(arc, ow, oStyle)'),
    'dashed/dotted reuse the M1391 dash mask');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float covOuterLine = clamp(0.5 - dOuter, 0.0, 1.0) - clamp(0.5 - (dOuter + third), 0.0, 1.0);'),
    'double outer strip SDF');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float covInnerLine = clamp(0.5 - (dInner - third), 0.0, 1.0) - clamp(0.5 - dInner, 0.0, 1.0);'),
    'double inner strip SDF');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('mix(vColor.rgb, vec3(1.0), 0.35)'),
    'bevel light side derived from the outline color');
  const outlineIdx = MAIN_FRAGMENT_SHADER.indexOf('if ((flags & FLAG_OUTLINE) != 0) {');
  const boxIdx = MAIN_FRAGMENT_SHADER.indexOf('if (kind == KIND_SOLID || kind == KIND_BOX)');
  assert.ok(outlineIdx > 0 && boxIdx > outlineIdx, 'OUTLINE branch still precedes BOX fill');
});

test('M1435 renderer drawPlan: dashed/dotted/double plan items repack; mirror profile comes from drawn slots', () => {
  const items = [
    {
      kind: RENDER_KIND.BOX,
      role: 'background',
      nodeId: 1440,
      rect: [10, 10, 100, 50],
      color: [1, 0, 0, 1],
      extra: [0, 0, 0, 0],
      flags: 0,
      outline: { width: 9, offset: 0, color: [0.2, 0.4, 0.6, 1], style: 'double' },
    },
  ];
  const { plan, packed } = makePlan(items);
  const gl = createMockGL2();
  const tex = gl.createTexture();
  const r = new WebGL2InstancedRenderer({ gl, width: 800, height: 600, textures: [tex] });
  r.beginFrame({ plan, packed, viewport: plan.viewport });
  const stats = r.drawPlan(plan, packed, { viewport: plan.viewport });
  r.endFrame();
  assert.equal(stats.instanceCount, 2);
  const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
  assert.equal(draws.length, 1);
  const band = {
    aParams: fetchInstancedAttribute(draws[0], LOC.aParams, 0),
    aExtra: fetchInstancedAttribute(draws[0], LOC.aExtra, 0),
    aColor: fetchInstancedAttribute(draws[0], LOC.aColor, 0),
    aPosSize: fetchInstancedAttribute(draws[0], LOC.aPosSize, 0),
    aRadius: fetchInstancedAttribute(draws[0], LOC.aRadius, 0),
  };
  assert.equal(Math.round(band.aParams[3]) & INSTANCE_FLAGS.OUTLINE, INSTANCE_FLAGS.OUTLINE);
  closeArray(band.aExtra, [9, 0, 4, 0], 0, 'drawn double band slots');
  // Profile from the actually drawn band attributes.
  const profile = [];
  for (let x = 0.5; x <= 10.5; x += 1) profile.push(sampleOutlinePacked(band, x, 35, 1).coverage);
  assert.deepEqual(profile, [0, 1, 1, 1, 0, 0, 0, 1, 1, 1, 0],
    'drawn double band profile has two bands and a transparent gap');
  const fillParams = fetchInstancedAttribute(draws[0], LOC.aParams, 1);
  assert.equal(Math.round(fillParams[3]) & INSTANCE_FLAGS.OUTLINE, 0, 'drawn fill has no OUTLINE bit');
  closeArray(fetchInstancedAttribute(draws[0], LOC.aColor, 1), [1, 0, 0, 1], 0, 'drawn fill color');
});

test('M1435 mirror parity: dashed/dotted profile equals borderDashCoverage over a straight side', () => {
  for (const style of ['dashed', 'dotted']) {
    const packed = createInstanceFields(boxSpec({
      rect: [10, 10, 100, 50],
      radius: 0,
      outline: { width: 2, offset: 0, color: [1, 0, 0, 1], style },
    }));
    const res = assertMirrorMatchesFormula(packed, style, 2, 0, 1);
    assert.ok(res.some((c) => c > 0.99) && res.some((c) => c < 0.01), `${style}: on and off samples`);
  }
});
