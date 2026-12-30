import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { createCompositePipeline } from '../../src/air-composite/composite-pipeline.mjs';
import { RENDER_KIND, INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { RenderContractError } from '../../src/air-contracts/scene-validate.mjs';

const VIEWPORT = Object.freeze({ width: 800, height: 600, dpr: 1 });
const STRIDE = INSTANCE_STRIDE_FLOATS;
const KERNEL_STREAM = 'kernel-expanded';

function makeTarget(env, width, height) {
  const tex = env.createTexture();
  env.gl.bindTexture(env.gl.TEXTURE_2D, tex);
  env.gl.texStorage2D(env.gl.TEXTURE_2D, 1, env.gl.RGBA8, width, height);
  env.gl.bindTexture(env.gl.TEXTURE_2D, null);
  const fb = env.createFramebuffer();
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, fb);
  env.gl.framebufferTexture2D(env.gl.DRAW_FRAMEBUFFER, env.gl.COLOR_ATTACHMENT0, env.gl.TEXTURE_2D, tex, 0);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, null);
  return { tex, fb };
}

function setup() {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const host = makeTarget(env, VIEWPORT.width, VIEWPORT.height);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
  const pipeline = createCompositePipeline({
    gl: env.gl,
    fboPool: pool,
    viewport: { ...VIEWPORT },
  });
  return { env, pool, host, pipeline };
}

function boxItem(nodeId, rect, role = 'background') {
  return {
    kind: RENDER_KIND.BOX,
    role,
    nodeId,
    rect: rect.slice(),
    color: [1, 0, 0, 1],
    borderColor: [0, 0, 0, 0],
    borderWidth: 0,
  };
}

function markerItem(nodeId, rect, boundary, mode, groupId = 0, opacity = 1) {
  return {
    kind: RENDER_KIND.LAYER_QUAD,
    role: boundary === 'open' ? 'group-open' : 'group-close',
    nodeId,
    rect: rect.slice(),
    groupId,
    groupBoundary: boundary,
    blendMode: mode,
    mixBlendMode: mode,
    opacity,
    isolated: true,
  };
}

function makeRecordingRenderer(env) {
  const calls = [];
  const renderer = {
    drawPlan(input, packed, ctx) {
      calls.push({
        input,
        packed,
        ctx,
        boundFramebuffer: env.state.framebuffers.draw,
      });
      return { drawCalls: 1, instanceCount: input.count };
    },
  };
  return { renderer, calls };
}

function groupCtx(plan, packed, renderer) {
  return {
    viewport: { ...VIEWPORT },
    plan,
    packed,
    groups: plan.groups,
    renderer,
    textures: [{ texture: 'page0' }],
    timestamp: 5,
  };
}

function kernelPacked(plan, ranges) {
  let total = 0;
  const table = new Uint32Array(plan.items.length * 2);
  for (let i = 0; i < plan.items.length; i += 1) {
    const [start, count] = ranges[i];
    table[i * 2] = start;
    table[i * 2 + 1] = count;
    total = Math.max(total, start + count);
  }
  const buffer = new Float32Array(total * STRIDE);
  for (let j = 0; j < total; j += 1) {
    for (let f = 0; f < STRIDE; f += 1) buffer[j * STRIDE + f] = 1000 + j * 100 + f;
  }
  return {
    buffer,
    instanceCount: total,
    strideFloats: STRIDE,
    floatLength: total * STRIDE,
    byteLength: total * STRIDE * 4,
    gradTable: null,
    instanceStream: KERNEL_STREAM,
    itemInstanceRanges: table,
    itemInstanceRangeCount: plan.items.length,
  };
}

function instanceValues(buffer, index) {
  return Array.from(buffer.subarray(index * STRIDE, (index + 1) * STRIDE));
}

test('M414 group-fbo: applyGroups slices kernel-expanded instance ranges and carries the instanceStream marker', () => {
  const { env, pool, host, pipeline } = setup();
  const bounds = [10, 20, 100, 50];
  const items = [
    boxItem(1, [0, 0, VIEWPORT.width, VIEWPORT.height]),
    markerItem(2, bounds, 'open', 'multiply'),
    boxItem(2, bounds),
    markerItem(2, bounds, 'close', 'multiply'),
  ];
  const group = {
    groupId: 0, nodeId: 2, openItemIndex: 1, closeItemIndex: 3, itemStart: 2, itemEnd: 3,
    bounds: bounds.slice(), rect: bounds.slice(), opacity: 1, blendMode: 'multiply',
    mixBlendMode: 'multiply', isolation: 'auto', isolated: true,
  };
  const plan = {
    items, boxes: [], textRuns: [], images: [], backdropBlurs: [], filters: [],
    groups: [group], gradTable: null, viewport: { ...VIEWPORT },
  };
  // item0 -> instances [0,2), item1 -> [2,3), item2 -> [3,6), item3 -> [6,7)
  const packed = kernelPacked(plan, [[0, 2], [2, 1], [3, 3], [6, 1]]);
  const { renderer, calls } = makeRecordingRenderer(env);
  const result = pipeline.applyGroups(groupCtx(plan, packed, renderer));
  assert.equal(result.ok, true);
  assert.equal(result.appliedCount, 1);
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.deepEqual(call.input.items.map((item) => item.nodeId), [2]);
  assert.equal(call.input.itemCount, 1, 'itemCount is the picked item count');
  assert.equal(call.input.count, 3, 'count is the expanded instance count for the picked range');
  assert.equal(call.input.instanceCount, 3);
  assert.equal(call.input.instances.length, 3 * STRIDE);
  for (let k = 0; k < 3; k += 1) {
    assert.deepEqual(
      instanceValues(call.input.instances, k),
      instanceValues(packed.buffer, 3 + k),
      `slice instance ${k} comes from full-plan instance ${3 + k}`,
    );
  }
  assert.equal(call.packed.instanceCount, 3);
  assert.equal(call.packed.instanceStream, KERNEL_STREAM, 'subPacked carries the kernel-expanded marker');
  assert.deepEqual(Array.from(call.packed.itemInstanceRanges), [0, 3], 'slice range table is rebased onto the sub-buffer');
  assert.equal(call.packed.itemInstanceRangeCount, 1);
  assert.equal(call.input.meta, undefined, 'meta is withheld when items.length !== instanceCount');
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(env.state.framebuffers.draw, host.fb);
});

test('M414 group-fbo: kernel-expanded slice aggregates multiple picked items in paint order', () => {
  const { env, pipeline } = setup();
  const items = [
    boxItem(1, [0, 0, 20, 20]),
    boxItem(2, [20, 0, 20, 20]),
    boxItem(3, [40, 0, 20, 20]),
    boxItem(4, [60, 0, 20, 20]),
  ];
  const group = {
    groupId: 0, nodeId: 9, itemStart: 1, itemEnd: 3,
    bounds: [0, 0, 100, 100], opacity: 1, blendMode: 'normal', mixBlendMode: 'normal',
  };
  const plan = { items, groups: [group], viewport: { ...VIEWPORT } };
  // item0 -> [0,2), item1 -> [2,4), item2 -> [4,5), item3 -> [5,6)
  const packed = kernelPacked(plan, [[0, 2], [2, 2], [4, 1], [5, 1]]);
  const { renderer, calls } = makeRecordingRenderer(env);
  const result = pipeline.applyGroups(groupCtx(plan, packed, renderer));
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.deepEqual(call.input.items.map((item) => item.nodeId), [2, 3]);
  assert.equal(call.input.itemCount, 2);
  assert.equal(call.input.count, 3);
  assert.deepEqual(
    [0, 1, 2].map((k) => instanceValues(call.input.instances, k)),
    [instanceValues(packed.buffer, 2), instanceValues(packed.buffer, 3), instanceValues(packed.buffer, 4)],
  );
  assert.deepEqual(Array.from(call.packed.itemInstanceRanges), [0, 2, 2, 1]);
  assert.equal(call.packed.itemInstanceRangeCount, 2);
  assert.equal(call.packed.instanceStream, KERNEL_STREAM);
});

test('M414 group-fbo: 1:1 kernel-expanded slice (gradient-only frame) keeps the marker and meta', () => {
  const { env, pipeline } = setup();
  const items = [
    boxItem(1, [0, 0, 20, 20]),
    boxItem(2, [20, 0, 20, 20]),
    boxItem(3, [40, 0, 20, 20]),
  ];
  const group = {
    groupId: 0, nodeId: 2, itemStart: 1, itemEnd: 2,
    bounds: [0, 0, 100, 100], opacity: 1, blendMode: 'normal', mixBlendMode: 'normal',
  };
  const plan = { items, groups: [group], viewport: { ...VIEWPORT } };
  const packed = kernelPacked(plan, [[0, 1], [1, 1], [2, 1]]);
  const { renderer, calls } = makeRecordingRenderer(env);
  const result = pipeline.applyGroups(groupCtx(plan, packed, renderer));
  assert.equal(result.ok, true);
  const call = calls[0];
  assert.equal(call.input.count, 1);
  assert.equal(call.input.itemCount, 1);
  assert.equal(call.packed.instanceStream, KERNEL_STREAM, 'marker survives a 1:1 slice');
  assert.equal(call.input.meta, call.input.items, 'meta stays attached when items.length === instanceCount');
  assert.deepEqual(instanceValues(call.input.instances, 0), instanceValues(packed.buffer, 1));
});

test('M414 group-fbo: malformed kernel-expanded range table fails closed with group.packed and no FBO leak', () => {
  const bounds = [10, 20, 100, 50];
  const buildPlan = () => {
    const items = [
      boxItem(1, [0, 0, VIEWPORT.width, VIEWPORT.height]),
      markerItem(2, bounds, 'open', 'multiply'),
      boxItem(2, bounds),
      markerItem(2, bounds, 'close', 'multiply'),
    ];
    const group = {
      groupId: 0, nodeId: 2, openItemIndex: 1, closeItemIndex: 3, itemStart: 2, itemEnd: 3,
      bounds: bounds.slice(), rect: bounds.slice(), opacity: 1, blendMode: 'multiply',
      mixBlendMode: 'multiply', isolation: 'auto', isolated: true,
    };
    return {
      items,
      groups: [group],
      viewport: { ...VIEWPORT },
    };
  };
  const cases = [
    {
      label: 'missing range table',
      mutate(packed) { delete packed.itemInstanceRanges; },
    },
    {
      label: 'range table shorter than plan items',
      mutate(packed) { packed.itemInstanceRanges = new Uint32Array(2); packed.itemInstanceRangeCount = 1; },
    },
    {
      label: 'range out of bounds',
      mutate(packed) { packed.itemInstanceRanges[2 * 2] = 6; packed.itemInstanceRanges[2 * 2 + 1] = 4; },
    },
    {
      label: 'zero-count range row',
      mutate(packed) { packed.itemInstanceRanges[2 * 2 + 1] = 0; },
    },
    {
      label: 'buffer shorter than declared instance count',
      mutate(packed) { packed.instanceCount = packed.instanceCount + 1; },
    },
  ];
  for (const entry of cases) {
    const { env, pool, host, pipeline } = setup();
    const plan = buildPlan();
    const packed = kernelPacked(plan, [[0, 2], [2, 1], [3, 3], [6, 1]]);
    entry.mutate(packed);
    const { renderer } = makeRecordingRenderer(env);
    assert.throws(
      () => pipeline.applyGroups(groupCtx(plan, packed, renderer)),
      (err) => {
        assert.ok(err instanceof RenderContractError, `${entry.label}: RenderContractError`);
        assert.equal(err.code, 'RENDER_CONTRACT_INVALID');
        assert.ok(err.errors.some((e) => e.field === 'group.packed'), `${entry.label}: group.packed field`);
        return true;
      },
      entry.label,
    );
    assert.equal(pool.getStats().inUse, 0, `${entry.label}: FBO released`);
    assert.equal(env.state.framebuffers.draw, host.fb, `${entry.label}: host FBO restored`);
    pipeline.dispose();
  }
});
