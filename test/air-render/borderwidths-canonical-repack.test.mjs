import test from 'node:test';
import assert from 'node:assert/strict';

import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { expandShadowSpecs } from '../../src/air-render/batch.mjs';
import { normalizeStyle } from '../../src/air-runtime/render-plan-style.mjs';
import { packRenderPlan } from '../../src/air-runtime/render-plan-pack.mjs';
import { INSTANCE_ATTRIBS, INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createMockGL2, fetchInstancedAttribute } from './mock-gl.mjs';

const VP = Object.freeze({ width: 800, height: 600, dpr: 1 });
const LOC = Object.fromEntries(INSTANCE_ATTRIBS.map((a) => [a.name, a.location]));
const OFF_EXTRA = INSTANCE_ATTRIBS.find((a) => a.name === 'aExtra').offsetFloats;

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
  const plan = { items: [borderItem], gradTable: null };
  const packed = packRenderPlan(plan);
  return { plan, packed };
}

function drawViaRenderer(plan, packed, { sentinelFirstExtra = null } = {}) {
  const drawBuffer = new Float32Array(packed.buffer);
  if (sentinelFirstExtra !== null) drawBuffer[OFF_EXTRA] = sentinelFirstExtra;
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
        radius: fetchInstancedAttribute(d, LOC.aRadius, i),
        color: fetchInstancedAttribute(d, LOC.aColor, i),
        params: fetchInstancedAttribute(d, LOC.aParams, i),
        extra: fetchInstancedAttribute(d, LOC.aExtra, i),
        borderColor: fetchInstancedAttribute(d, LOC.aBorderColor, i),
      });
    }
  }
  return { stats, draws, instances, repackCalls };
}

function closeArray(actual, expected, msg) {
  assert.ok(Array.isArray(actual), `${msg}: expected array`);
  assert.equal(actual.length, expected.length, msg);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) < 1e-6, `${msg}[${i}]: ${actual[i]} != ${expected[i]}`);
  }
}

test('M1069 canonical trigger: non-uniform borderWidths routes drawPlan through canonical repack (end-to-end renderPlan)', () => {
  const { plan, packed } = buildPlanFor({ borderTop: '1px solid #ff0000', backgroundColor: '#336699' });
  assert.equal(plan.items.length, 1);
  const item = plan.items[0];
  assert.equal(item.borderWidth, 1, 'scalar borderWidth preserved');
  assert.deepEqual(item.borderWidths, [1, 0, 0, 0], 'item carries per-side borderWidths');
  assert.deepEqual(Array.from(packed.buffer.slice(OFF_EXTRA, OFF_EXTRA + 4)), [1, 0, 0, 0], 'legacy pack alone keeps 1px uniform ring');

  const out = drawViaRenderer(plan, packed, { sentinelFirstExtra: 77 });
  assert.equal(out.repackCalls, 1, 'planItemRequiresCanonicalization triggered canonical repack');
  assert.equal(out.stats.instanceCount >= 1, true, 'renderer drew at least the border item');
  assert.ok(out.instances.length >= 1);
  assert.ok(out.instances.every((inst) => Math.round(inst.params[0]) === RENDER_KIND.BOX));

  const batchExpands = expandShadowSpecs(item).length > 1;
  if (!batchExpands) {
    assert.equal(out.instances.length, 1, 'canonical repack writes the plan item when batch expansion is absent');
    closeArray(out.instances[0].extra, [1, 0, 0, 0], 'repacked aExtra rebuilt from item borderWidth');
    assert.notEqual(out.instances[0].extra[0], 77, 'upload came from repack buffer, not sentinel-packed buffer');
  } else {
    assert.equal(out.instances.length, 2, 'fill + 1 top strip (collapsed 4-sided outline gone)');
    const [fill, strip] = out.instances;
    closeArray(fill.pos, [10, 20, 100, 40], 'fill rect is full box');
    closeArray(fill.color, [0.2, 0.4, 0.6, 1], 'fill keeps background color');
    assert.equal(fill.extra[0], 0, 'fill instance has NO 4-sided border ring');
    closeArray(strip.pos, [10, 20, 100, 1], 'top strip rect is 1px tall top band only');
    if (strip.extra[0] > 0) {
      assert.equal(strip.extra[0], 1, 'ring-mode strip width = 1px');
      closeArray(strip.borderColor, [1, 0, 0, 1], 'ring-mode strip border color');
    } else {
      closeArray(strip.color, [1, 0, 0, 1], 'fill-mode strip paints border color directly');
      closeArray(strip.borderColor, [0, 0, 0, 0], 'fill-mode strip has no border ring color');
    }
  }
});

test('M1069 canonical trigger: border-left 3px accent routes through repack and preserves accent borderColor', () => {
  const { plan, packed } = buildPlanFor({ borderLeft: '3px solid #ff8800' });
  const item = plan.items[0];
  assert.equal(item.role, 'border');
  assert.equal(item.borderWidth, 3);
  assert.deepEqual(item.borderWidths, [0, 0, 0, 3]);

  const out = drawViaRenderer(plan, packed, { sentinelFirstExtra: 55 });
  assert.equal(out.repackCalls, 1, 'left-only non-uniform border triggers canonical repack');
  assert.ok(out.instances.length >= 1);

  const batchExpands = expandShadowSpecs(item).length > 1;
  if (!batchExpands) {
    assert.equal(out.instances.length, 1);
    closeArray(out.instances[0].extra, [3, 0, 0, 0], 'repacked aExtra rebuilt from item borderWidth (not 55 sentinel)');
    closeArray(out.instances[0].borderColor, [1, 0.5333333333, 0, 1], 'accent border color survives repack');
  } else {
    assert.equal(out.instances.length, 2, 'transparent fill + 1 left strip');
    const [fill, strip] = out.instances;
    assert.equal(fill.extra[0], 0, 'fill has no 3px four-sided outline');
    closeArray(strip.pos, [10, 20, 3, 40], 'left accent strip rect (full height, 3px wide)');
    if (strip.extra[0] > 0) {
      assert.equal(strip.extra[0], 3);
      closeArray(strip.borderColor, [1, 0.5333333333, 0, 1], 'accent border color on strip ring');
    } else {
      closeArray(strip.color, [1, 0.5333333333, 0, 1], 'accent border color on pure strip fill');
    }
  }
});

test('M1069 uniform 2px all-sides does NOT trigger canonical per-side repack (byte-identical direct fast path)', () => {
  const { plan, packed } = buildPlanFor({ border: '2px solid #00ff00', backgroundColor: '#112233' });
  assert.equal(plan.items.length, 1);
  const item = plan.items[0];
  assert.equal(item.borderWidth, 2);
  assert.equal('borderWidths' in item, false, 'uniform item omits borderWidths');
  assert.deepEqual(item.extra, [2, 0, 0, 0]);

  const out = drawViaRenderer(plan, packed, { sentinelFirstExtra: 99 });
  assert.equal(out.repackCalls, 0, 'uniform border stays on the direct non-repack path');
  assert.equal(out.stats.instanceCount, 1);
  assert.equal(out.instances.length, 1);
  closeArray(out.instances[0].extra, [99, 0, 0, 0], 'uploaded verbatim from packed.buffer (sentinel visible)');
  closeArray(out.instances[0].pos, [10, 20, 100, 40]);
});

test('M1069 planItemRequiresCanonicalization gates: explicit uniform borderWidths, all-zero, negative-clamped, non-box, hostile', () => {
  const cases = [
    ['explicit uniform [2,2,2,2]', { kind: RENDER_KIND.BOX, rect: [0, 0, 50, 40], borderWidth: 2, borderWidths: [2, 2, 2, 2], extra: [2, 0, 0, 0] }, false],
    ['all-zero [0,0,0,0]', { kind: RENDER_KIND.BOX, rect: [0, 0, 50, 40], borderWidth: 0, borderWidths: [0, 0, 0, 0], extra: [0, 0, 0, 0] }, false],
    ['scalar only borderWidth 2', { kind: RENDER_KIND.BOX, rect: [0, 0, 50, 40], borderWidth: 2, extra: [2, 0, 0, 0] }, false],
    ['non-uniform [0,0,0,3]', { kind: RENDER_KIND.BOX, rect: [0, 0, 50, 40], borderWidth: 3, borderWidths: [0, 0, 0, 3], extra: [3, 0, 0, 0] }, true],
    ['non-uniform [1,2,3,4]', { kind: RENDER_KIND.BOX, rect: [0, 0, 50, 40], borderWidth: 4, borderWidths: [1, 2, 3, 4], extra: [4, 0, 0, 0] }, true],
    ['clamped [-1,0,0,0] -> all zero', { kind: RENDER_KIND.BOX, rect: [0, 0, 50, 40], borderWidth: 1, borderWidths: [-1, 0, 0, 0], extra: [0, 0, 0, 0] }, false],
    ['clamped [-1,0,0,2] -> [0,0,0,2]', { kind: RENDER_KIND.BOX, rect: [0, 0, 50, 40], borderWidth: 2, borderWidths: [-1, 0, 0, 2], extra: [2, 0, 0, 0] }, true],
    ['TEXTURE_QUAD with non-uniform borderWidths', { kind: RENDER_KIND.TEXTURE_QUAD, rect: [0, 0, 50, 40], borderWidth: 2, borderWidths: [0, 0, 0, 2] }, false],
    ['GLYPH with non-uniform borderWidths', { kind: RENDER_KIND.GLYPH, rect: [0, 0, 50, 40], borderWidth: 2, borderWidths: [0, 0, 0, 2] }, false],
    ['zero-area rect non-uniform', { kind: RENDER_KIND.BOX, rect: [0, 0, 0, 40], borderWidth: 2, borderWidths: [0, 0, 0, 2] }, false],
    ['fields-nested non-uniform', { kind: RENDER_KIND.BOX, rect: [0, 0, 50, 40], fields: { borderWidths: [0, 0, 0, 3], borderWidth: 3 } }, true],
    ['role per-side-border strip never re-expands', { kind: RENDER_KIND.BOX, role: 'per-side-border', rect: [0, 0, 50, 1], borderWidth: 1, borderWidths: [1, 0, 0, 0] }, false],
  ];

  for (const [label, rawItem, expected] of cases) {
    const item = { color: [1, 1, 1, 1], borderColor: [0, 0, 0, 1], flags: 0, ...rawItem };
    const packed = {
      buffer: new Float32Array(INSTANCE_STRIDE_FLOATS * 4),
      instanceCount: 1,
    };
    const out = drawViaRenderer({ items: [item], gradTable: null }, packed);
    assert.equal(out.repackCalls > 0, expected, label);
  }

  const hostile = { kind: RENDER_KIND.BOX, rect: [0, 0, 50, 40], borderWidth: 2, borderColor: [0, 0, 0, 1], color: [1, 1, 1, 1], extra: [2, 0, 0, 0] };
  Object.defineProperty(hostile, 'borderWidths', {
    configurable: true,
    get() { throw new Error('hostile borderWidths getter'); },
  });
  const hostileOut = drawViaRenderer({ items: [hostile], gradTable: null }, { buffer: new Float32Array(INSTANCE_STRIDE_FLOATS), instanceCount: 1 });
  assert.equal(hostileOut.repackCalls, 0, 'hostile borderWidths getter degrades to non-triggering fast path');
});
