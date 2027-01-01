import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  expandPerSideBorderSpecs,
  expandShadowSpecs,
  normalizePerSideBorderWidths,
  parseColor,
} from '../../src/air-render/batch.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { normalizeStyle } from '../../src/air-runtime/render-plan-style.mjs';
import { packRenderPlan } from '../../src/air-runtime/render-plan-pack.mjs';
import { INSTANCE_ATTRIBS, INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createMockGL2, fetchInstancedAttribute } from './mock-gl.mjs';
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

const VP = Object.freeze({ width: 800, height: 600, dpr: 1 });
const LOC = Object.fromEntries(INSTANCE_ATTRIBS.map((a) => [a.name, a.location]));

const GOLD = '#f4c44d';
const DIM = 'rgba(244, 196, 77, 0.16)';
const GOLD_RGBA = parseColor(GOLD);
const DIM_RGBA = parseColor(DIM);

function closeArray(actual, expected, msg, eps = 1e-6) {
  assert.ok(Array.isArray(actual), `${msg}: expected array`);
  assert.equal(actual.length, expected.length, msg);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps,
      `${msg}[${i}]: expected ${expected[i]}, got ${actual[i]}`);
  }
}

function boxSpec(extra = {}) {
  return {
    kind: RENDER_KIND.BOX,
    role: 'background',
    rect: [10, 20, 100, 40],
    radius: [4, 4, 4, 4],
    color: [0.2, 0.4, 0.6, 1],
    borderColor: DIM_RGBA.slice(),
    borderWidth: 1,
    extra: [1, 0, 0, 0],
    ...extra,
  };
}

function assertStripsDisjoint(strips, label) {
  for (let i = 0; i < strips.length; i += 1) {
    for (let j = i + 1; j < strips.length; j += 1) {
      const a = strips[i].rect;
      const b = strips[j].rect;
      const overlaps = a[0] < b[0] + b[2] && b[0] < a[0] + a[2]
        && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
      assert.equal(overlaps, false, `${label}: strips ${i} and ${j} overlap`);
    }
  }
}

test('M584 uniform widths with non-uniform borderColors expands fill + 4 single-color strips', () => {
  const spec = boxSpec({
    borderWidth: 1,
    extra: [1, 0, 0, 0],
    borderColors: [GOLD, DIM, DIM, DIM],
  });
  assert.equal(normalizePerSideBorderWidths(spec), null, 'widths are uniform (scalar path)');
  const out = expandShadowSpecs(spec);
  assert.equal(out.length, 5, 'fill + 4 strips');
  const [fill, ...strips] = out;
  closeArray(fill.color, [0.2, 0.4, 0.6, 1], 'fill color untouched');
  assert.equal(fill.borderWidth, 0);
  assert.deepEqual(fill.extra, [0, 0, 0, 0]);
  assert.equal(fill.borderColors, undefined, 'fill must not carry borderColors (no double expansion)');
  assert.equal(out.filter((s) => s.role !== 'per-side-border').length, 1, 'fill appears exactly once');
  assert.equal(strips.length, 4);

  const bySide = {
    top: strips.find((s) => s.rect[0] === 10 && s.rect[1] === 20 && s.rect[2] === 100 && s.rect[3] === 1),
    right: strips.find((s) => s.rect[0] === 109 && s.rect[2] === 1),
    bottom: strips.find((s) => s.rect[0] === 10 && s.rect[1] === 59 && s.rect[2] === 100 && s.rect[3] === 1),
    left: strips.find((s) => s.rect[0] === 10 && s.rect[1] === 21 && s.rect[2] === 1 && s.rect[3] === 38),
  };
  assert.ok(bySide.top && bySide.right && bySide.bottom && bySide.left, 'all four side strips exist');
  closeArray(bySide.top.color, GOLD_RGBA, 'top strip is gold');
  closeArray(bySide.left.color, DIM_RGBA, 'left strip is dim gold');
  closeArray(bySide.right.color, DIM_RGBA, 'right strip is dim gold');
  closeArray(bySide.bottom.color, DIM_RGBA, 'bottom strip is dim gold');
  for (const s of strips) {
    closeArray(s.borderColor, [0, 0, 0, 0], 'strip border ring cleared');
    closeArray(s.aBorderColor, [0, 0, 0, 0], 'strip aBorderColor cleared');
    assert.equal(s.borderWidth, 0);
    assert.deepEqual(s.extra, [0, 0, 0, 0]);
    assert.equal(s.role, 'per-side-border');
    assert.equal(s.borderColors, undefined, 'strip clone carries no borderColors');
    assert.equal(s.opacity, undefined);
  }
  assertStripsDisjoint(strips, 'uniform-width color strips');
  // Fill is painted first, strips above it.
  assert.notEqual(out[0], out[1]);
});

test('M584 non-uniform widths [1,1,1,3] with borderColors: left strip keeps 3px width and its own color', () => {
  const spec = boxSpec({
    borderWidths: [1, 1, 1, 3],
    borderWidth: 3,
    extra: [3, 0, 0, 0],
    borderColors: [DIM, DIM, DIM, GOLD],
  });
  const out = expandPerSideBorderSpecs(spec);
  assert.equal(out.length, 5, 'fill + 4 strips');
  const [fill, ...strips] = out;
  assert.equal(fill.borderWidth, 0);
  assert.equal(fill.borderColors, undefined);
  const left = strips.find((s) => s.rect[2] === 3 && s.rect[0] === 10);
  assert.ok(left, 'left strip exists with 3px width');
  closeArray(left.rect, [10, 21, 3, 38], 'left strip band');
  closeArray(left.color, GOLD_RGBA, 'left strip carries the gold side color');
  const top = strips.find((s) => s.rect[3] === 1 && s.rect[2] === 100);
  closeArray(top.rect, [10, 20, 100, 1], 'top strip 1px');
  closeArray(top.color, DIM_RGBA, 'top strip dim');
  assertStripsDisjoint(strips, 'non-uniform-width color strips');
  // Idempotent: a strip never re-expands.
  assert.deepEqual(expandPerSideBorderSpecs(strips[0]), [strips[0]]);
});

test('M584 four identical borderColors keep the single-instance path byte-identically', () => {
  const uniform = boxSpec({ borderColors: [GOLD_RGBA, GOLD_RGBA.slice(), GOLD_RGBA.slice(), GOLD_RGBA.slice()] });
  const out = expandPerSideBorderSpecs(uniform);
  assert.equal(out.length, 1);
  assert.equal(out[0], uniform, 'identity element returned');
  assert.equal(JSON.stringify(out).length, JSON.stringify([uniform]).length);
  // All four transparent (even with distinct rgb) is visually uniform: no strips.
  const invisible = boxSpec({
    borderColors: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [1, 1, 1, 0]],
  });
  const outInvisible = expandPerSideBorderSpecs(invisible);
  assert.equal(outInvisible.length, 1);
  assert.equal(outInvisible[0], invisible);
});

test('M584 stripPerSideBorders clears borderColors on the fill to prevent re-expansion', () => {
  const spec = boxSpec({ borderColors: [GOLD, DIM, DIM, DIM] });
  const out = expandPerSideBorderSpecs(spec);
  const fill = out[0];
  assert.equal('borderColors' in fill, false, 'fill clone dropped borderColors');
  assert.equal('borderWidths' in fill, false, 'fill clone dropped borderWidths');
  assert.equal(expandPerSideBorderSpecs(fill).length, 1, 'fill cannot re-expand');
  assert.equal(expandShadowSpecs(fill).length, 1, 'fill is a plain fill through the combined path');
});

test('M584 strip colors follow the borderColor opacity convention: declared alpha carried, opacity not re-applied', () => {
  const spec = boxSpec({
    opacity: 0.5,
    borderColors: [DIM, DIM, DIM, DIM].map((c, i) => (i === 0 ? GOLD : c)),
  });
  const out = expandPerSideBorderSpecs(spec);
  assert.equal(out.length, 5);
  const strips = out.slice(1);
  for (const s of strips) {
    assert.equal(s.opacity, undefined, 'strip drops opacity');
  }
  const gold = strips.find((s) => Math.abs(s.color[3] - 1) < 1e-9);
  assert.ok(gold, 'gold strip present');
  closeArray(gold.color, GOLD_RGBA, 'gold alpha stays 1 (opacity not multiplied into strip color)');
  const dim = strips.find((s) => Math.abs(s.color[3] - DIM_RGBA[3]) < 1e-9);
  assert.ok(dim, 'dim strip present');
  closeArray(dim.color, DIM_RGBA, 'declared dim alpha carried verbatim, matching uniform borderColor convention');
});

function buildPlanFor(declarations, layout = { x: 10, y: 20, width: 100, height: 40 }) {
  const root = {
    nodeType: 1, nodeId: 1, tagName: 'DIV', parentNode: null, childNodes: [],
    className: '', attributes: {}, style: {}, flags: 0,
  };
  const h = createKernelTestHarness([{ selector: 'div', declarations }]);
  let words;
  let tables;
  let st;
  try {
    const res = h.resolveTree(root, { viewport: VP });
    assert.equal(res.nodeErrors.length, 0, 'kernel resolve produced no node errors');
    words = h.getStyleRecordV2(root);
    tables = h.getStyleRecordV2SideTables();
    st = normalizeStyle(null, null, null, { words, tables });
  } finally {
    h.dispose();
  }
  const rect = [layout.x, layout.y, layout.width, layout.height];
  const maxBw = Math.max(st.borderWidths[0], st.borderWidths[1], st.borderWidths[2], st.borderWidths[3]);
  const borderColor = maxBw > 0 ? st.borderColor : [0, 0, 0, 0];
  const borderItem = {
    kind: RENDER_KIND.BOX,
    role: 'border',
    nodeId: 1,
    rect,
    radius: st.radius,
    radiusY: st.radius,
    color: st.bgColor,
    borderColor,
    borderWidth: st.borderWidth,
    ...(st.borderWidths.every((w) => w === st.borderWidths[0])
      ? { extra: [st.borderWidth, 0, 0, 0] }
      : { borderWidths: st.borderWidths.slice(), extra: [st.borderWidth, 0, 0, 0] }),
    borderStyle: st.borderStyle,
    matrix: [1, 0, 0, 1, 0, 0],
    clipRect: [0, 0, VP.width, VP.height],
    uvRect: [0, 0, 1, 1],
    texOrAtlasPage: 0,
    textureRef: 0,
    auxHandle: -1,
    opacity: st.opacity,
    flags: 0,
  };
  return { borderItem, borderColor, maxBw };
}

function drawPlanItem(item, { sentinelFirstExtra = null } = {}) {
  const plan = { items: [item], gradTable: null };
  const packed = packRenderPlan(plan);
  const drawBuffer = new Float32Array(packed.buffer);
  if (sentinelFirstExtra !== null) {
    const offExtra = INSTANCE_ATTRIBS.find((a) => a.name === 'aExtra').offsetFloats;
    drawBuffer[offExtra] = sentinelFirstExtra;
  }
  const drawPacked = { ...packed, buffer: drawBuffer };
  const drawInput = {
    ...plan,
    instances: drawBuffer,
    count: packed.instanceCount,
    instanceCount: packed.instanceCount,
    gradTable: plan.gradTable || packed.gradTable || null,
  };
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl, width: VP.width, height: VP.height });
  let repackCalls = 0;
  const originalRepack = renderer._repackLegacyPlanItems.bind(renderer);
  renderer._repackLegacyPlanItems = (...args) => {
    repackCalls += 1;
    return originalRepack(...args);
  };
  const stats = renderer.drawPlan(drawInput, drawPacked, { viewport: VP });
  const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
  const instances = [];
  for (const d of draws) {
    for (let i = 0; i < d.instances; i += 1) {
      instances.push({
        pos: fetchInstancedAttribute(d, LOC.aPosSize, i),
        color: fetchInstancedAttribute(d, LOC.aColor, i),
        params: fetchInstancedAttribute(d, LOC.aParams, i),
        extra: fetchInstancedAttribute(d, LOC.aExtra, i),
        borderColor: fetchInstancedAttribute(d, LOC.aBorderColor, i),
      });
    }
  }
  return { stats, instances, repackCalls };
}

test('M584 renderer repack trigger: non-uniform borderColors repacks, uniform does not', () => {
  const { borderItem } = buildPlanFor({ border: '1px solid #f4c44d', backgroundColor: '#336699' });
  assert.ok(borderItem, 'kernel plan built');

  const perColor = {
    ...borderItem,
    borderColors: [GOLD, DIM, DIM, DIM].map((c) => (typeof c === 'string' ? parseColor(c) : c)),
  };
  const outColor = drawPlanItem(perColor, { sentinelFirstExtra: 77 });
  assert.equal(outColor.repackCalls, 1, 'non-uniform borderColors triggers canonical repack');
  assert.equal(outColor.instances.length, 5, 'fill + 4 single-color strips');
  const fill = outColor.instances[0];
  closeArray(fill.extra, [0, 0, 0, 0], 'fill carries no border ring');
  const goldStrips = outColor.instances.filter((inst) => Math.abs(inst.color[0] - GOLD_RGBA[0]) < 1e-5
    && Math.abs(inst.color[3] - 1) < 1e-5);
  const dimStrips = outColor.instances.filter((inst) => Math.abs(inst.color[3] - DIM_RGBA[3]) < 1e-5);
  assert.equal(goldStrips.length, 1, 'exactly one gold strip');
  assert.equal(dimStrips.length, 3, 'three dim strips');
  assert.ok(outColor.instances.every((inst) => Math.round(inst.params[0]) === RENDER_KIND.BOX));

  const uniform = {
    ...borderItem,
    borderColors: [GOLD, GOLD, GOLD, GOLD].map((c) => parseColor(c)),
  };
  const outUniform = drawPlanItem(uniform, { sentinelFirstExtra: 99 });
  assert.equal(outUniform.repackCalls, 0, 'uniform borderColors stays on the direct path');
  assert.equal(outUniform.instances.length, 1);
  closeArray(outUniform.instances[0].extra, [99, 0, 0, 0], 'uploaded verbatim from packed buffer');
});
