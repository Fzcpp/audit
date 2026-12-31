/**
 * M1492 — elliptical 4-corner border-radius SDF pipeline (ellipseSdfFull).
 *
 * Pure Node: recording mock GL + CPU mirrors of the shader SDF. Covers:
 * 1. render-plan emits 8 non-collapsed radii (radius horizontal + radiusY
 *    vertical) and CSS global corner-overlap scaling uses one factor f over
 *    all eight radii (width for horizontal sums, height for vertical sums);
 * 2. cache-key / packing separation for ellipses sharing the same min(rx, ry);
 * 3. elliptical SDF math (boundary / 1.15 outside / 0.85 inside, circle-case
 *    exactness vs legacy circular SDF within 1e-4 relative, per-quadrant
 *    asymmetric corner selection);
 * 4. packing + renderer VAO/attribute binding on mock GL for the new
 *    aRadiusY vec4 attribute (stride 176 B, offset 160 B, instanceBuffer);
 * 5. CSS inner border radius shaving for per-side border widths.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createMockGL2, fetchInstancedAttribute } from './mock-gl.mjs';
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
  QUAD_ATTRIB,
  INSTANCE_ATTRIBS,
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_STRIDE_BYTES,
  RENDER_KIND,
  writeInstance,
} from '../../src/air-contracts/instance-layout.mjs';
import {
  packRenderPlan,
  renderPlanItemToInstanceFields,
} from '../../src/air-runtime/render-plan-pack.mjs';
import {
  normalizeStyle,
  resolveBoxRadii,
} from '../../src/air-runtime/render-plan-style.mjs';
import {
  createInstanceFields,
  RenderBatcher,
  groupInstances,
} from '../../src/air-render/batch.mjs';
import {
  MAIN_VERTEX_SHADER,
  MAIN_FRAGMENT_SHADER,
  cornerRadiiAtPx,
  sdEllipticalRoundedBoxPx,
  boxCoveragePx,
  innerEllipticalRadiiPx,
  borderPerimeterS,
} from '../../src/air-render/shaders.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import {
  computeElementFilterRegion,
  createElementFilterPass,
} from '../../src/air-composite/filter-exec.mjs';
import {
  computeBackdropBlurRegion,
  createBackdropBlurPass,
} from '../../src/air-composite/backdrop-blur-pass.mjs';
import { computeBackdropRoundedRectCoverage } from '../../src/air-composite/blur.mjs';
import { buildFilterState } from '../../src/air-composite/filters.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { createCanvasTexturePresenter } from '../../src/air-canvas-host/texture-presenter.mjs';
import { createMockGL as createCompositeMockGL } from '../air-composite/helpers.mjs';
import {
  createMockGL as createCanvasHostMockGL,
  createFakeHostCanvas,
} from '../air-canvas-host/helpers.mjs';

const LOC = Object.fromEntries(INSTANCE_ATTRIBS.map((a) => [a.name, a.location]));
const OFF = Object.fromEntries(INSTANCE_ATTRIBS.map((a) => [a.name, a.offsetFloats]));

function el(id = 1) {
  return {
    nodeType: 1,
    nodeId: id,
    tagName: 'DIV',
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

function planFor(style, width, height, id = 1) {
  const norm = normalizeStyle({ ...style, borderRadius: style.borderRadius, bgColor: style.backgroundColor });
  const { radius, radiusY } = resolveBoxRadii(norm, { w: width, h: height });
  const elliptical = radiusY.some((v, i) => v !== radius[i]);
  const item = {
    kind: RENDER_KIND.BOX,
    role: 'background',
    nodeId: id,
    rect: [0, 0, width, height],
    bounds: [0, 0, width, height],
    color: norm.bgColor,
    opacity: 1,
    radius,
  };
  if (elliptical) item.radiusY = radiusY;
  const box = {
    nodeId: id,
    itemIndex: 0,
    role: 'background',
    rect: [0, 0, width, height],
    radius,
    color: norm.bgColor,
  };
  if (elliptical) box.radiusY = radiusY;
  return {
    viewport: { width: 800, height: 600, dpr: 1 },
    items: [item],
    boxes: [box],
  };
}

function closeArray(actual, expected, tolerance, label) {
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) <= tolerance,
      `${label}[${i}]: ${actual[i]} != ${expected[i]} (tol ${tolerance})`,
    );
  }
}

function close(actual, expected, tolerance, label) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: ${actual} != ${expected} (tol ${tolerance})`,
  );
}

// ---------------------------------------------------------------------------
// (1) render-plan emits 8 non-collapsed elliptical radii
// ---------------------------------------------------------------------------

test('M1492 render-plan emits radius + radiusY (8 values) for border-radius: 60px / 10px on 200x80', () => {
  const plan = planFor({ borderRadius: '60px / 10px', backgroundColor: [1, 0, 0, 1] }, 200, 80);
  assert.equal(plan.items.length, 1);
  const item = plan.items[0];
  assert.equal(item.role, 'background');
  // CSS: horizontal sums 60+60=120 <= 200, vertical sums 10+10=20 <= 80 -> f = 1.
  assert.deepEqual(item.radius, [60, 60, 60, 60], 'horizontal radii rx kept intact (not min(rx,ry))');
  assert.deepEqual(item.radiusY, [10, 10, 10, 10], 'vertical radii ry kept separate');
  assert.notDeepEqual(item.radius, item.radiusY, 'ellipse must not collapse to a circle');
  const eight = [...item.radius, ...item.radiusY];
  assert.deepEqual(eight, [60, 60, 60, 60, 10, 10, 10, 10]);

  // plan.boxes mirror carries the same pair.
  assert.deepEqual(plan.boxes[0].radius, [60, 60, 60, 60]);
  assert.deepEqual(plan.boxes[0].radiusY, [10, 10, 10, 10]);

  // Instance field mapping keeps both vec4s.
  const fields = renderPlanItemToInstanceFields(item);
  assert.deepEqual(fields.aRadius, [60, 60, 60, 60]);
  assert.deepEqual(fields.aRadiusY, [10, 10, 10, 10]);
});

test('M1492 CSS global corner-overlap factor scales all eight radii uniformly (width for horizontal sums, height for vertical)', () => {
  // 100x60 box, border-radius 80px / 50px:
  // horizontal side sums 80+80=160 > 100 -> 100/160 = 0.625
  // vertical side sums 50+50=100 > 60  -> 60/100  = 0.6
  // CSS global factor f = min = 0.6 applied to BOTH rx and ry.
  const plan = planFor({ borderRadius: '80px / 50px', backgroundColor: [1, 0, 0, 1] }, 100, 60);
  const item = plan.items[0];
  closeArray(item.radius, [48, 48, 48, 48], 1e-6, 'scaled rx');
  closeArray(item.radiusY, [30, 30, 30, 30], 1e-6, 'scaled ry');
  const fx = item.radius[0] / 80;
  const fy = item.radiusY[0] / 50;
  close(fx, 0.6, 1e-9, 'rx scaled by global f');
  close(fy, 0.6, 1e-9, 'ry scaled by the SAME global f');
  close(fx, fy, 1e-12, 'uniform global scaling');
  assert.notEqual(item.radius[0], item.radiusY[0], 'still elliptical after scaling');
});

test('M1492 per-corner slash pairs map to TL/TR/BR/BL independently for rx and ry', () => {
  const plan = planFor(
    { borderRadius: '60px 10px 30px 20px / 10px 40px 20px 50px', backgroundColor: [1, 0, 0, 1] },
    400,
    400,
  );
  const item = plan.items[0];
  // Side sums: horizontal 60+10=70, 30+20=50 (<=400); vertical 10+40=50, 20+50=70 (<=400) -> f=1.
  assert.deepEqual(item.radius, [60, 10, 30, 20], 'horizontal TL/TR/BR/BL');
  assert.deepEqual(item.radiusY, [10, 40, 20, 50], 'vertical TL/TR/BR/BL');
});

test('M1492 circular border-radius plans stay byte-identical (radiusY omitted when equal)', () => {
  const plan = planFor({ borderRadius: '12px', backgroundColor: [1, 0, 0, 1] }, 100, 80);
  const item = plan.items[0];
  assert.deepEqual(item.radius, [12, 12, 12, 12]);
  assert.equal(Object.prototype.hasOwnProperty.call(item, 'radiusY'), false, 'circle keeps legacy item shape');
  const fields = renderPlanItemToInstanceFields(item);
  assert.deepEqual(fields.aRadiusY, [12, 12, 12, 12], 'packer mirrors horizontal radii for circles');
});

// ---------------------------------------------------------------------------
// (2) cache-key / packing separation (same min(rx, ry), different aspect)
// ---------------------------------------------------------------------------

test('M1492 ellipses with identical min(rx, ry) never collide in packed instances', () => {
  // 200x160 keeps both ellipses inside the CSS overlap limit (f=1): 60px / 10px
  // and 10px / 60px share min(rx, ry)=10 but swap the axes.
  const planA = planFor({ borderRadius: '60px / 10px', backgroundColor: [1, 0, 0, 1] }, 200, 160);
  const planB = planFor({ borderRadius: '10px / 60px', backgroundColor: [1, 0, 0, 1] }, 200, 160);
  const packedA = packRenderPlan(planA);
  const packedB = packRenderPlan(planB);
  const xA = Array.from(packedA.buffer.slice(OFF.aRadius, OFF.aRadius + 4));
  const yA = Array.from(packedA.buffer.slice(OFF.aRadiusY, OFF.aRadiusY + 4));
  const xB = Array.from(packedB.buffer.slice(OFF.aRadius, OFF.aRadius + 4));
  const yB = Array.from(packedB.buffer.slice(OFF.aRadiusY, OFF.aRadiusY + 4));
  assert.deepEqual(xA, [60, 60, 60, 60]);
  assert.deepEqual(yA, [10, 10, 10, 10]);
  assert.deepEqual(xB, [10, 10, 10, 10]);
  assert.deepEqual(yB, [60, 60, 60, 60]);
  assert.notDeepEqual(xA, xB, 'horizontal radii differ');
  assert.notDeepEqual(yA, yB, 'vertical radii differ');
  // Old scalar min(rx,ry) would have produced [10,10,10,10] for both plans.
  assert.notDeepEqual(Array.from(packedA.buffer), Array.from(packedB.buffer), 'packed buffers must differ');
});

test('M1492 corner-position swap 60px 10px vs 10px 60px and RenderBatcher packing stay distinct', () => {
  const planC = planFor({ borderRadius: '60px 10px', backgroundColor: [1, 0, 0, 1] }, 200, 80);
  const planD = planFor({ borderRadius: '10px 60px', backgroundColor: [1, 0, 0, 1] }, 200, 80);
  assert.deepEqual(planC.items[0].radius, [60, 10, 60, 10]);
  assert.deepEqual(planD.items[0].radius, [10, 60, 10, 60]);

  const specA = {
    kind: RENDER_KIND.BOX,
    rect: [10, 20, 200, 80],
    radius: [60, 60, 60, 60],
    radiusY: [10, 10, 10, 10],
    color: [1, 0, 0, 1],
  };
  const specB = {
    kind: RENDER_KIND.BOX,
    rect: [10, 120, 200, 80],
    radius: [10, 10, 10, 10],
    radiusY: [60, 60, 60, 60],
    color: [0, 1, 0, 1],
  };
  const fieldsA = createInstanceFields(specA);
  const fieldsB = createInstanceFields(specB);
  assert.deepEqual(fieldsA.aRadius, [60, 60, 60, 60]);
  assert.deepEqual(fieldsA.aRadiusY, [10, 10, 10, 10]);
  assert.deepEqual(fieldsB.aRadius, [10, 10, 10, 10]);
  assert.deepEqual(fieldsB.aRadiusY, [60, 60, 60, 60]);

  const batcher = new RenderBatcher();
  const res = batcher.batch([specA, specB]);
  assert.equal(res.instanceCount, 2);
  const read = (inst, name) => Array.from(
    res.instances.slice(inst * INSTANCE_STRIDE_FLOATS + OFF[name], inst * INSTANCE_STRIDE_FLOATS + OFF[name] + 4),
  );
  assert.deepEqual(read(0, 'aRadius'), [60, 60, 60, 60]);
  assert.deepEqual(read(0, 'aRadiusY'), [10, 10, 10, 10]);
  assert.deepEqual(read(1, 'aRadius'), [10, 10, 10, 10]);
  assert.deepEqual(read(1, 'aRadiusY'), [60, 60, 60, 60]);

  // groupInstances over plan items keeps the same distinction.
  const grouped = groupInstances([planC.items[0], planD.items[0]], 2, {});
  const gx0 = Array.from(grouped.instances.slice(OFF.aRadius, OFF.aRadius + 4));
  const gx1 = Array.from(grouped.instances.slice(INSTANCE_STRIDE_FLOATS + OFF.aRadius, INSTANCE_STRIDE_FLOATS + OFF.aRadius + 4));
  assert.deepEqual(gx0, [60, 10, 60, 10]);
  assert.deepEqual(gx1, [10, 60, 10, 60]);

  // 8-length interleaved [rxTL, ryTL, ...] input is accepted by the packer.
  const interleaved = createInstanceFields({
    rect: [0, 0, 200, 80],
    radius: [60, 10, 60, 10, 60, 10, 60, 10],
  });
  assert.deepEqual(interleaved.aRadius, [60, 60, 60, 60]);
  assert.deepEqual(interleaved.aRadiusY, [10, 10, 10, 10]);
});

// ---------------------------------------------------------------------------
// (3) elliptical SDF math + shader wiring
// ---------------------------------------------------------------------------

function legacyCircleSdRoundedBox(px, py, halfW, halfH, radii) {
  const hb = [Math.max(halfW, 0), Math.max(halfH, 0)];
  const pickCorner = (x, y) => (x < 0 ? (y < 0 ? radii[0] : radii[3]) : (y < 0 ? radii[1] : radii[2]));
  const r = Math.min(Math.max(pickCorner(px, py), 0), Math.min(hb[0], hb[1]));
  const qx = Math.abs(px) - hb[0] + r;
  const qy = Math.abs(py) - hb[1] + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

test('M1492 elliptical SDF: boundary on ellipse, 1.15 outside, 0.85 inside — not a 20px circle', () => {
  // Wide box 300x120 (half 150x60), single TL elliptical corner rx=80, ry=20.
  const rx = [80, 0, 0, 0];
  const ry = [20, 0, 0, 0];
  const cx = -(150 - 80); // -70
  const cy = -(60 - 20); // -40
  for (const theta of [0.35, 0.6, 0.9, 1.2]) {
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    const bx = cx - 80 * c;
    const by = cy - 20 * s;
    const d = sdEllipticalRoundedBoxPx(bx, by, 150, 60, rx, ry);
    assert.ok(Math.abs(d) < 1e-3, `theta ${theta}: boundary |sdf|=${Math.abs(d)} must be ~0`);
    assert.deepEqual(cornerRadiiAtPx(bx, by, rx, ry), [80, 20]);

    const out = sdEllipticalRoundedBoxPx(cx - 1.15 * 80 * c, cy - 1.15 * 20 * s, 150, 60, rx, ry);
    assert.ok(out > 1, `theta ${theta}: 1.15x outside sdf ${out} must be clearly positive`);
    const inn = sdEllipticalRoundedBoxPx(cx - 0.85 * 80 * c, cy - 0.85 * 20 * s, 150, 60, rx, ry);
    assert.ok(inn < -1, `theta ${theta}: 0.85x inside sdf ${inn} must be clearly negative`);

    assert.ok(boxCoveragePx(bx, by, 150, 60, rx, ry) > 0.499 && boxCoveragePx(bx, by, 150, 60, rx, ry) < 0.501,
      'boundary coverage stays at the 0.5 AA midpoint (0.5px convention preserved)');
    assert.ok(boxCoveragePx(cx - 1.15 * 80 * c, cy - 1.15 * 20 * s, 150, 60, rx, ry) < 0.5);
    assert.ok(boxCoveragePx(cx - 0.85 * 80 * c, cy - 0.85 * 20 * s, 150, 60, rx, ry) > 0.5);
  }
  // Mid-arc ellipse boundary point must NOT be on the circle of radius 20
  // (the old min(rx, ry) collapse): legacy circle SDF differs strongly.
  const theta = 0.6;
  const px = cx - 80 * Math.cos(theta);
  const py = cy - 20 * Math.sin(theta);
  const legacy = legacyCircleSdRoundedBox(px, py, 150, 60, [20, 20, 20, 20]);
  assert.ok(Math.abs(legacy) > 1, `legacy 20px circle SDF ${legacy} must differ from the ellipse boundary`);
  close(sdEllipticalRoundedBoxPx(px, py, 150, 60, rx, ry), 0, 1e-3, 'ellipse boundary');
});

test('M1492 circle case rx == ry equals legacy circular SDF within 1e-4 relative error', () => {
  const halfW = 100;
  const halfH = 60;
  const samples = [];
  for (let gx = -112; gx <= 112; gx += 8) {
    for (let gy = -72; gy <= 72; gy += 8) samples.push([gx, gy]);
  }
  const radiusSets = [
    [0, 0, 0, 0],
    [8, 8, 8, 8],
    [20, 20, 20, 20],
    [37, 37, 37, 37],
    [10, 20, 30, 40],
  ];
  for (const radii of radiusSets) {
    for (const [px, py] of samples) {
      const legacy = legacyCircleSdRoundedBox(px, py, halfW, halfH, radii);
      const next = sdEllipticalRoundedBoxPx(px, py, halfW, halfH, radii, radii);
      const tol = 1e-4 * Math.max(1, Math.abs(legacy));
      assert.ok(
        Math.abs(next - legacy) <= tol,
        `radii ${radii} p(${px},${py}): ellipseSdf ${next} vs legacy ${legacy} exceeds 1e-4 relative`,
      );
      const legacyCov = Math.min(1, Math.max(0, 0.5 - legacy));
      close(boxCoveragePx(px, py, halfW, halfH, radii, radii), legacyCov, 1e-4, `coverage p(${px},${py})`);
    }
  }
});

test('M1492 asymmetric corners TL(40,10)/BR(10,40) select the right per-corner radii in all four quadrants', () => {
  const rx = [40, 15, 10, 25];
  const ry = [10, 30, 40, 5];
  const halfW = 120;
  const halfH = 80;
  // Quadrant selection contract (y down: p.y < 0 = top, y >= 0 = bottom).
  assert.deepEqual(cornerRadiiAtPx(-10, -10, rx, ry), [40, 10], 'TL');
  assert.deepEqual(cornerRadiiAtPx(10, -10, rx, ry), [15, 30], 'TR');
  assert.deepEqual(cornerRadiiAtPx(10, 10, rx, ry), [10, 40], 'BR');
  assert.deepEqual(cornerRadiiAtPx(-10, 10, rx, ry), [25, 5], 'BL');

  const corners = [
    { name: 'TL', cx: -(halfW - 40), cy: -(halfH - 10), rx: 40, ry: 10, sx: -1, sy: -1 },
    { name: 'TR', cx: halfW - 15, cy: -(halfH - 30), rx: 15, ry: 30, sx: 1, sy: -1 },
    { name: 'BR', cx: halfW - 10, cy: halfH - 40, rx: 10, ry: 40, sx: 1, sy: 1 },
    { name: 'BL', cx: -(halfW - 25), cy: halfH - 5, rx: 25, ry: 5, sx: -1, sy: 1 },
  ];
  for (const corner of corners) {
    for (const theta of [0.35, 0.7, 1.1]) {
      const px = corner.cx + corner.sx * corner.rx * Math.cos(theta);
      const py = corner.cy + corner.sy * corner.ry * Math.sin(theta);
      const d = sdEllipticalRoundedBoxPx(px, py, halfW, halfH, rx, ry);
      assert.ok(Math.abs(d) < 1e-3, `${corner.name} theta ${theta}: |sdf|=${Math.abs(d)}`);
      assert.deepEqual(cornerRadiiAtPx(px, py, rx, ry), [corner.rx, corner.ry], `${corner.name} radii pick`);
    }
  }

  // Swapping TL radii to (10,40) breaks the TL boundary point: proves the
  // selected pair drives the distance rather than a single global radius.
  const swappedRx = [10, 15, 10, 25];
  const swappedRy = [40, 30, 40, 5];
  {
    const theta = 0.8;
    const px = -(halfW - 40) - 40 * Math.cos(theta);
    const py = -(halfH - 10) - 10 * Math.sin(theta);
    close(sdEllipticalRoundedBoxPx(px, py, halfW, halfH, rx, ry), 0, 1e-3, 'TL correct radii boundary');
    assert.ok(Math.abs(sdEllipticalRoundedBoxPx(px, py, halfW, halfH, swappedRx, swappedRy)) > 0.5,
      'TL boundary point is far off when corner radii are swapped');
  }
  // BR boundary with (10,40) likewise differs when swapped to (40,10).
  {
    const theta = 0.8;
    const px = (halfW - 10) + 10 * Math.cos(theta);
    const py = (halfH - 40) + 40 * Math.sin(theta);
    close(sdEllipticalRoundedBoxPx(px, py, halfW, halfH, rx, ry), 0, 1e-3, 'BR correct radii boundary');
    const swappedBRx = [40, 15, 40, 25];
    const swappedBRy = [10, 30, 10, 5];
    assert.ok(Math.abs(sdEllipticalRoundedBoxPx(px, py, halfW, halfH, swappedBRx, swappedBRy)) > 0.5,
      'BR boundary point is far off when corner radii are swapped');
  }
});

test('M1492 shader carries elliptical 4-corner radii through vertex + fragment stages and every SDF call site', () => {
  // Attribute declaration comes from the frozen instance layout contract.
  const radiusY = INSTANCE_ATTRIBS.find((a) => a.name === 'aRadiusY');
  assert.ok(radiusY, 'aRadiusY attribute declared in instance-layout');
  assert.equal(radiusY.location, 11);
  assert.equal(radiusY.offsetFloats, 40);
  assert.equal(radiusY.size, 4);
  assert.equal(radiusY.divisor, 1);
  assert.equal(INSTANCE_STRIDE_FLOATS, 44);
  assert.equal(INSTANCE_STRIDE_BYTES, 176);
  assert.equal(INSTANCE_STRIDE_BYTES, INSTANCE_STRIDE_FLOATS * 4);
  assert.equal(INSTANCE_ATTRIBS.length, 11);
  assert.equal(INSTANCE_ATTRIBS.reduce((acc, a) => acc + a.size, 0), INSTANCE_STRIDE_FLOATS);
  const allLocs = [QUAD_ATTRIB, ...INSTANCE_ATTRIBS].map((a) => a.location);
  assert.deepEqual(allLocs, Array.from({ length: 12 }, (_, i) => i), 'locations contiguous 0..11');
  for (const a of INSTANCE_ATTRIBS) assert.equal(a.offsetFloats, (a.location - 1) * 4, `${a.name} packed offset`);

  assert.ok(MAIN_VERTEX_SHADER.includes('layout(location = 11) in vec4 aRadiusY;'));
  assert.ok(MAIN_VERTEX_SHADER.includes('flat out vec4 vRadiusY;'));
  assert.ok(MAIN_VERTEX_SHADER.includes('vRadiusY = aRadiusY;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('flat in vec4 vRadiusY;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vec4 radiiYPx = vRadiusY * uDpr;'));

  // Elliptical SDF definition + no per-corner circle collapse / clamp.
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vec2 cornerRadiiAt(vec2 p, vec4 rx, vec4 ry) {'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float sdEllipticalRoundedBox(vec2 p, vec2 b, vec4 rx, vec4 ry) {'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float k0 = length(q / r);'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float k1 = length(q / (r * r));'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('return k0 * (k0 - 1.0) / max(k1, 1.0e-6);'));
  assert.equal(MAIN_FRAGMENT_SHADER.includes('min(max(cornerRadiusAt'), false, 'min(rx,ry) collapse removed');
  assert.equal(MAIN_FRAGMENT_SHADER.includes('min(hb.x, hb.y)'), false, 'per-corner independent clamp removed');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float sdRoundedBox(vec2 p, vec2 b, vec4 radiiX, vec4 radiiY) {'));

  // CSS inner border radius shaving helpers wired in the BOX branch.
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vec4 shaveRadiiX(vec4 rx, float leftW, float rightW) {'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vec4 shaveRadiiY(vec4 ry, float topW, float bottomW) {'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('innerRx = shaveRadiiX(radiiPx, sideW.w, sideW.y);'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('innerRy = shaveRadiiY(radiiYPx, sideW.x, sideW.z);'));

  // Every box SDF / coverage / perimeter call site passes both radius pairs.
  const sitePatterns = [
    'sdRoundedBox(vLocalPx, vHalfSizePx, radiiPx, radiiYPx)',
    'boxCoverage(vLocalPx, vHalfSizePx, radiiPx, radiiYPx)',
    'borderPerimeterS(vLocalPx, vHalfSizePx, radiiPx, radiiYPx)',
    'max(radiiPx + vec4(spreadPx), vec4(0.0)), max(radiiYPx + vec4(spreadPx), vec4(0.0))',
    'max(radiiPx - vec4(spreadPx), vec4(0.0)), max(radiiYPx - vec4(spreadPx), vec4(0.0))',
    'float dOuter = sdRoundedBox(vLocalPx, bOuter, rOuter, rOuterY);',
    'float dInner = sdRoundedBox(vLocalPx, bInner, rInner, rInnerY);',
    'max(radiiPx - vec4(bwPx), vec4(0.0)), max(radiiYPx - vec4(bwPx), vec4(0.0))',
    'max(radiiPx - vec4(borderW), vec4(0.0)), max(radiiYPx - vec4(borderW), vec4(0.0))',
  ];
  for (const pattern of sitePatterns) {
    assert.ok(MAIN_FRAGMENT_SHADER.includes(pattern), `missing elliptical call site: ${pattern}`);
  }
  const radiiYRefs = MAIN_FRAGMENT_SHADER.split('radiiYPx').length - 1;
  assert.ok(radiiYRefs >= 16, `expected radiiYPx threaded across all SDF branches, saw ${radiiYRefs}`);
  // Local-space evaluation: all SDF inputs are vLocalPx (not screen-space).
  assert.equal(MAIN_FRAGMENT_SHADER.includes('sdRoundedBox(vScreenPos'), false);
  assert.ok(MAIN_FRAGMENT_SHADER.includes('sdRoundedBox(vLocalPx - offsetPx, b,'));
});

// ---------------------------------------------------------------------------
// (4) packing + renderer attribute binding on recording mock GL
// ---------------------------------------------------------------------------

test('M1492 writeInstance mirrors aRadius-only callers into aRadiusY and overwrites stale bytes', () => {
  const target = new Float32Array(INSTANCE_STRIDE_FLOATS).fill(-99);
  writeInstance(target, 0, { aRadius: [5, 6, 7, 8] });
  assert.deepEqual(Array.from(target.slice(OFF.aRadius, OFF.aRadius + 4)), [5, 6, 7, 8]);
  assert.deepEqual(Array.from(target.slice(OFF.aRadiusY, OFF.aRadiusY + 4)), [5, 6, 7, 8], 'circle fallback mirrors rx');

  writeInstance(target, 0, { aRadius: [60, 60, 60, 60], aRadiusY: [10, 10, 10, 10] });
  assert.deepEqual(Array.from(target.slice(OFF.aRadius, OFF.aRadius + 4)), [60, 60, 60, 60]);
  assert.deepEqual(Array.from(target.slice(OFF.aRadiusY, OFF.aRadiusY + 4)), [10, 10, 10, 10]);

  // Reusing the slot for a circle must not leave stale elliptical ry bytes.
  writeInstance(target, 0, { aRadius: [4, 4, 4, 4] });
  assert.deepEqual(Array.from(target.slice(OFF.aRadiusY, OFF.aRadiusY + 4)), [4, 4, 4, 4]);
});

test('M1492 renderer binds aRadiusY at loc 11 with stride 176, offset 160, on instanceBuffer and draws elliptical instances', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1, initialCapacity: 16 });
  try {
    const batcher = new RenderBatcher();
    const packed = batcher.batch([
      {
        kind: RENDER_KIND.BOX,
        rect: [10, 20, 200, 80],
        radius: [60, 60, 60, 60],
        radiusY: [10, 10, 10, 10],
        color: [1, 0, 0, 1],
      },
      {
        kind: RENDER_KIND.BOX,
        rect: [10, 120, 200, 80],
        radius: [10, 10, 10, 10],
        radiusY: [60, 60, 60, 60],
        color: [0, 1, 0, 1],
      },
    ]);
    assert.equal(packed.instanceCount, 2);

    r.beginFrame({ clear: false });
    gl.clearCallLog();
    const stats = r.drawPlan({ instances: packed.instances, count: packed.instanceCount, batchesInfo: packed.batches });
    const end = r.endFrame();

    const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
    assert.equal(draws.length, 1, 'two BOX instances group into one draw call');
    const draw = draws[0];
    assert.equal(draw.instances, 2);
    for (const name of ['aRadius', 'aRadiusY']) {
      const attrib = draw.vaoAttribs.find((a) => a.location === LOC[name]);
      assert.ok(attrib, `${name} enabled in draw VAO`);
      assert.equal(attrib.size, 4);
      assert.equal(attrib.stride, INSTANCE_STRIDE_BYTES, `${name} stride 176 B`);
      assert.equal(attrib.stride, 176);
      assert.equal(attrib.offset, OFF[name] * 4, `${name} byte offset`);
      assert.equal(attrib.offset, name === 'aRadius' ? 48 : 160);
      assert.equal(attrib.divisor, 1);
      assert.equal(attrib.buffer, r.instanceBuffer, `${name} pointer captured instanceBuffer`);
    }
    assert.deepEqual(fetchInstancedAttribute(draw, LOC.aRadius, 0), [60, 60, 60, 60]);
    assert.deepEqual(fetchInstancedAttribute(draw, LOC.aRadiusY, 0), [10, 10, 10, 10]);
    assert.deepEqual(fetchInstancedAttribute(draw, LOC.aRadius, 1), [10, 10, 10, 10]);
    assert.deepEqual(fetchInstancedAttribute(draw, LOC.aRadiusY, 1), [60, 60, 60, 60]);

    // Every instance vertexAttribPointer in drawPlan uses stride 176 and the
    // contract byte offsets with instanceBuffer bound at call time.
    // (_setupVao ran during construction before clearCallLog, so only the
    // drawPlan repoint calls are recorded here.)
    const drawPointers = gl.callsOf('vertexAttribPointer');
    assert.equal(drawPointers.length, 11, 'all 11 instance attribs repointed for the batch');
    for (const [loc, size, , , stride, offset] of drawPointers) {
      const spec = INSTANCE_ATTRIBS.find((a) => a.location === loc);
      assert.ok(spec, `pointer loc ${loc} is an instance attribute`);
      assert.equal(size, spec.size);
      assert.equal(stride, 176);
      assert.equal(offset, spec.offsetFloats * 4);
    }
    const vaoRec = gl.state.vaos.get(r.vao);
    for (const spec of INSTANCE_ATTRIBS) {
      assert.equal(vaoRec.attribs.get(spec.location).buffer, r.instanceBuffer, `${spec.name} captured instanceBuffer`);
    }

    // Direct _bindInstanceAttribOffsets(firstInstance) advances loc 11 by
    // firstInstance * 176 + 160.
    gl.clearCallLog();
    r._bindInstanceAttribOffsets(2);
    const directPointers = gl.callsOf('vertexAttribPointer');
    assert.equal(directPointers.length, 11);
    const loc11 = directPointers.find((p) => p[0] === LOC.aRadiusY);
    assert.ok(loc11, 'loc 11 repointed');
    assert.equal(loc11[4], 176);
    assert.equal(loc11[5], 2 * 176 + OFF.aRadiusY * 4);
    assert.equal(vaoRec.attribs.get(LOC.aRadiusY).buffer, r.instanceBuffer);

    // Existing renderer stats fields stay intact.
    assert.equal(end.instanceCount, 2);
    assert.equal(end.drawCalls, 1);
    assert.equal(end.drawCallsByReason.total, end.drawCalls);
    assert.equal(end.drawCallsByReason.program + end.drawCallsByReason.texture
      + end.drawCallsByReason.grad + end.drawCallsByReason.clip
      + end.drawCallsByReason.scissor + end.drawCallsByReason.pass
      + end.drawCallsByReason.blend + end.drawCallsByReason.other,
    end.drawCallsByReason.total);
    assert.equal(stats.instanceBufferBytes, r.instanceBufferBytes);
    assert.ok(Number.isFinite(end.instanceUploadBytes));
    assert.ok(Number.isFinite(end.uploadBytes));

    // M1447 dirty upload still tracks changes inside the new attribute bytes:
    // mutate instance 0's aRadiusY in the source buffer and re-draw.
    gl.clearCallLog();
    packed.instances[OFF.aRadiusY] = 12;
    r.beginFrame({ clear: false });
    r.drawPlan({ instances: packed.instances, count: packed.instanceCount, batchesInfo: packed.batches });
    r.endFrame();
    const uploads = gl.callsOf('bufferSubData');
    assert.ok(uploads.length >= 1, 'dirty upload issued for aRadiusY mutation');
    assert.ok(
      uploads.some(([, dstOffset, data]) => dstOffset <= OFF.aRadiusY * 4 && dstOffset + data.byteLength >= (OFF.aRadiusY + 4) * 4),
      'bufferSubData range covers the mutated aRadiusY bytes',
    );
  } finally {
    r.dispose();
  }
});

// ---------------------------------------------------------------------------
// (5) CSS inner border radii for per-side border widths
// ---------------------------------------------------------------------------

test('M1492 inner border radii shave horizontal by left/right width and vertical by top/bottom width', () => {
  const rx = [30, 30, 30, 30];
  const ry = [12, 12, 12, 12];
  // sideWidths = [top, right, bottom, left]
  const uneven = innerEllipticalRadiiPx(rx, ry, [2, 4, 6, 8]);
  assert.deepEqual(uneven.x, [22, 26, 26, 22], 'horizontal inner radii: left on TL/BL, right on TR/BR');
  assert.deepEqual(uneven.y, [10, 10, 6, 6], 'vertical inner radii: top on TL/TR, bottom on BR/BL');

  const uniform = innerEllipticalRadiiPx(rx, ry, [4, 4, 4, 4]);
  assert.deepEqual(uniform.x, [26, 26, 26, 26]);
  assert.deepEqual(uniform.y, [8, 8, 8, 8]);

  const asymmetric = innerEllipticalRadiiPx([40, 15, 10, 25], [10, 30, 40, 5], [2, 4, 6, 8]);
  assert.deepEqual(asymmetric.x, [32, 11, 6, 17]);
  assert.deepEqual(asymmetric.y, [8, 28, 34, 0], 'negative inner radii clamp to 0');

  // Elliptical perimeter mirror: circle case stays exact, ellipse differs.
  const circleArc = borderPerimeterS(0, -30, 50, 30, [20, 20, 20, 20]);
  const ellipseArc = borderPerimeterS(0, -30, 50, 30, [30, 30, 30, 30], [10, 10, 10, 10]);
  assert.ok(Number.isFinite(circleArc) && circleArc > 0);
  assert.ok(Number.isFinite(ellipseArc) && ellipseArc > 0);
  assert.notEqual(circleArc, ellipseArc);
});

// ---------------------------------------------------------------------------
// (6) radiusY consumers: backdrop blur mask, element filter mask, presenter
// ---------------------------------------------------------------------------

test('M1492 backdrop-blur pass routes elliptical radiusY into native verticalRadii / shapeRect (u_radiusY)', () => {
  const item = {
    kind: RENDER_KIND.BACKDROP_BLUR,
    role: 'backdrop-blur',
    nodeId: 3,
    bounds: [10, 10, 200, 80],
    rect: [10, 10, 200, 80],
    radius: [60, 60, 60, 60],
    radiusY: [10, 10, 10, 10],
    blur: 4,
    opacity: 1,
    clipRect: null,
  };
  const geo = computeBackdropBlurRegion(item, { viewport: [0, 0, 400, 300] });
  assert.equal(geo.mask, null, 'plain elliptical border-radius stays on the rounded-rect mask path');
  assert.equal(geo.maskType, 'rounded-rect');
  assert.deepEqual(geo.radii, [60, 60, 60, 60], 'horizontal rx normalized against width (<= w/2)');
  assert.deepEqual(geo.verticalRadii, [10, 10, 10, 10], 'vertical ry from item.radiusY normalized against height');
  assert.deepEqual(geo.shapeRect, [10, 10, 200, 80], 'SDF evaluated over unclipped scaled bounds');

  // Native M1489 rounded-box SDF (u_shapeRect/u_radius/u_radiusY): a point on
  // the TL rx=60/ry=10 ellipse boundary is half covered, outside/inside scale.
  const [sx, sy] = geo.shapeRect;
  const rx = geo.radii[0];
  const ry = geo.verticalRadii[0];
  const cx = sx + rx;
  const cy = sy + ry;
  const theta = 0.8;
  const cov = (scale) => computeBackdropRoundedRectCoverage(
    geo.shapeRect,
    geo.radii,
    cx - scale * rx * Math.cos(theta),
    cy - scale * ry * Math.sin(theta),
    { verticalRadii: geo.verticalRadii },
  );
  const boundary = cov(1);
  assert.ok(boundary > 0.4 && boundary < 0.6, `ellipse boundary coverage ${boundary} stays near AA midpoint`);
  assert.equal(cov(1.2), 0);
  assert.equal(cov(0.8), 1);

  // Legacy circular item (no radiusY) keeps verticalRadii mirrored to radii.
  const circleGeo = computeBackdropBlurRegion({ ...item, radiusY: undefined }, { viewport: [0, 0, 400, 300] });
  assert.equal(circleGeo.mask, null);
  assert.equal(circleGeo.maskType, 'rounded-rect');
  assert.deepEqual(circleGeo.radii, [40, 40, 40, 40], 'circular radius keeps min(w,h)/2 clamp');
  assert.deepEqual(circleGeo.verticalRadii, circleGeo.radii, 'circular vertical quad mirrors horizontal');

  // Pass-level: custom blur executor receives top-level verticalRadii + shapeRect.
  const env = createCompositeMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  let captured = null;
  const pass = createBackdropBlurPass({
    gl: env.gl,
    fboPool: pool,
    blur: (opts) => {
      captured = opts;
      return { passCount: 1, drawCalls: 1 };
    },
  });
  const res = pass.apply({ items: [item] }, { viewport: { width: 400, height: 300, dpr: 1 } });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1);
  assert.deepEqual(captured.radii, [60, 60, 60, 60]);
  assert.deepEqual(captured.verticalRadii, [10, 10, 10, 10], 'blur executor receives vertical radii quad');
  assert.deepEqual(captured.shapeRect, [10, 10, 200, 80]);
  assert.equal(captured.mask, null);
  assert.deepEqual(env.errors, []);

  // Default blur.mjs executor uploads the vertical quad to the composite shader.
  const defaultPass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const defaultRes = defaultPass.apply({ items: [item] }, { viewport: { width: 400, height: 300, dpr: 1 } });
  assert.equal(defaultRes.ok, true);
  const backdropDraws = env.state.drawHistory.filter((d) => d.uniforms && d.uniforms.u_radiusY !== undefined);
  assert.ok(backdropDraws.length >= 1, 'default pass uploaded u_radiusY');
  const backdropDraw = backdropDraws[backdropDraws.length - 1];
  assert.deepEqual(Array.from(backdropDraw.uniforms.u_radius), [60, 60, 60, 60]);
  assert.deepEqual(Array.from(backdropDraw.uniforms.u_radiusY), [10, 10, 10, 10]);
  assert.deepEqual(Array.from(backdropDraw.uniforms.u_shapeRect), [10, 10, 200, 80]);
  assert.deepEqual(env.errors, []);
});

test('M1492 element filter threads item.radiusY to geo + elliptical group shader uniform u_radiusY', () => {
  const state = buildFilterState('contrast(1.2) blur(2px)');
  const item = {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 7,
    rect: [100, 50, 80, 40],
    bounds: [100, 50, 80, 40],
    radius: [20, 20, 20, 20],
    radiusY: [6, 6, 6, 6],
    matrix: [1, 0, 0, 1, 0, 0],
    clipRect: null,
    opacity: 0.8,
    blur: 2,
    extra: [2, 0, 0, 0],
    filterState: state,
    filter: {
      blur: 2,
      blurPx: 2,
      steps: state.steps,
      alpha: 1,
      filterAlpha: 1,
      needsOffscreenPass: state.needsOffscreenPass,
      supported: state.supported,
      unsupported: state.unsupported,
      state,
    },
  };
  const geo = computeElementFilterRegion(item, { viewport: [0, 0, 320, 240] });
  assert.deepEqual(geo.radius, [20, 20, 20, 20]);
  assert.deepEqual(geo.verticalRadii, [6, 6, 6, 6]);
  assert.ok(geo.mask && geo.mask.round);
  assert.deepEqual(geo.mask.round.verticalRadii, [6, 6, 6, 6]);

  const circleGeo = computeElementFilterRegion({ ...item, radiusY: undefined }, { viewport: [0, 0, 320, 240] });
  assert.equal(Object.prototype.hasOwnProperty.call(circleGeo, 'verticalRadii'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(circleGeo, 'mask'), false);

  const env = createCompositeMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1);
  assert.deepEqual(res.items[0].verticalRadii, [6, 6, 6, 6]);
  const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.deepEqual(draw.uniforms.u_radius, [20, 20, 20, 20]);
  assert.deepEqual(draw.uniforms.u_radiusY, [6, 6, 6, 6], 'elliptical group program receives vertical radii');
  assert.deepEqual(env.errors, []);

  // Circular filter item keeps the base groupLayer program (no u_radiusY upload).
  const resCircle = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [{ ...item, radius: [4, 4, 4, 4], radiusY: undefined }] } });
  assert.equal(resCircle.ok, true);
  const circleDraw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(circleDraw.uniforms.u_radiusY, undefined, 'legacy circular path unchanged');
  assert.equal(Object.prototype.hasOwnProperty.call(resCircle.items[0], 'verticalRadii'), false);
});

test('M1492 texture presenter defaultQuadFields / overrides honor aRadiusY and mirror aRadius-only overrides', () => {
  const gl = createCanvasHostMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  presenter.upload(createFakeHostCanvas(100, 50), { frameId: 1 });
  const radii = (inst) => Array.from(inst.slice(OFF.aRadius, OFF.aRadius + 4));
  const radiiY = (inst) => Array.from(inst.slice(OFF.aRadiusY, OFF.aRadiusY + 4));

  const ellipse = presenter.buildQuadInstance({
    rect: [0, 0, 100, 50],
    radius: [60, 60, 60, 60],
    radiusY: [10, 10, 10, 10],
  });
  assert.equal(ellipse.length, INSTANCE_STRIDE_FLOATS);
  assert.deepEqual(radii(ellipse), [60, 60, 60, 60]);
  assert.deepEqual(radiiY(ellipse), [10, 10, 10, 10]);

  // Explicit aRadius override mirrors into aRadiusY when aRadiusY is not
  // specified in the same source.
  const mirrored = presenter.buildQuadInstance({ rect: [0, 0, 100, 50], radius: [4, 4, 4, 4], aRadius: [20, 21, 22, 23] });
  assert.deepEqual(radii(mirrored), [20, 21, 22, 23]);
  assert.deepEqual(radiiY(mirrored), [20, 21, 22, 23]);

  // Both explicit overrides apply independently.
  const both = presenter.buildQuadInstance({ rect: [0, 0, 100, 50], aRadius: [20, 21, 22, 23], aRadiusY: [5, 6, 7, 8] });
  assert.deepEqual(radii(both), [20, 21, 22, 23]);
  assert.deepEqual(radiiY(both), [5, 6, 7, 8]);

  // Instance-level explicit aRadiusY wins over an outer aRadius mirror.
  const nested = presenter.buildQuadInstance({
    aRadius: [30, 31, 32, 33],
    instance: { aRadiusY: [9, 10, 11, 12] },
  });
  assert.deepEqual(radii(nested), [30, 31, 32, 33]);
  assert.deepEqual(radiiY(nested), [9, 10, 11, 12]);
});
