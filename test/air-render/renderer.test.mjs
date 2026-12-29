import test from 'node:test';
import assert from 'node:assert/strict';

import { createMockGL2 } from './mock-gl.mjs';
import {
  createWebGL2Renderer,
  WebGL2InstancedRenderer,
  compileShaderProgram,
  assertWebGL2,
  WEBGL2_REQUIRED_METHODS,
} from '../../src/air-render/renderer.mjs';
import { RenderBatcher, writeRenderInstance } from '../../src/air-render/batch.mjs';
import {
  QUAD_ATTRIB,
  INSTANCE_ATTRIBS,
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_STRIDE_BYTES,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';
import {
  LAST_FRAME_REQUIRED_FIELDS,
  LAST_FRAME_TIMING_FIELDS,
  validateDiagnosticsSnapshot,
  AUDIT_ENGINE_TAG,
} from '../../src/air-contracts/diagnostics-contract.mjs';

function createRenderer(opts = {}) {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1, ...opts });
  return { gl, r };
}

test('createWebGL2Renderer throws exact Error("WebGL2 required") for null or missing WebGL2 methods', () => {
  assert.throws(() => createWebGL2Renderer({ gl: null }), (err) => err instanceof Error && err.message === 'WebGL2 required');
  assert.throws(() => createWebGL2Renderer({ gl: {} }), (err) => err instanceof Error && err.message === 'WebGL2 required');

  for (const method of WEBGL2_REQUIRED_METHODS) {
    const gl = createMockGL2();
    gl[method] = undefined;
    assert.throws(() => createWebGL2Renderer({ gl, width: 100, height: 100 }), (err) => err instanceof Error && err.message === 'WebGL2 required', `missing ${method} must fail fast`);
  }
  assert.throws(() => assertWebGL2(null), /WebGL2 required/);
});

test('compile errors and link errors carry infoLog in thrown Error message and infoLog property', () => {
  const glC = createMockGL2();
  glC.compileOk = false;
  glC.shaderInfoLogText = 'ERROR: 0:42: synthetic compile failure detail';
  assert.throws(() => createWebGL2Renderer({ gl: glC, width: 10, height: 10 }), (err) => {
    assert.ok(err.message.includes('ERROR: 0:42: synthetic compile failure detail'));
    assert.equal(err.infoLog, glC.shaderInfoLogText);
    return true;
  });

  const glL = createMockGL2();
  glL.linkOk = false;
  glL.programInfoLogText = 'ERROR: link stage cannot resolve varying mismatch xyz';
  assert.throws(() => createWebGL2Renderer({ gl: glL, width: 10, height: 10 }), (err) => {
    assert.ok(err.message.includes('link stage cannot resolve varying mismatch xyz'));
    assert.equal(err.infoLog, glL.programInfoLogText);
    return true;
  });

  assert.throws(() => compileShaderProgram(glL, undefined, undefined));
});

test('VAO setup configures quad at loc 0 (vec2, stride 0, divisor 0) and instance attribs per contract', () => {
  const { gl, r } = createRenderer();
  assert.equal(gl.callsOf('createVertexArray').length, 1);
  const vaoRec = gl.state.vaos.get(r.vao);
  assert.ok(vaoRec, 'VAO state recorded');

  const quad = vaoRec.attribs.get(QUAD_ATTRIB.location);
  assert.equal(quad.size, QUAD_ATTRIB.size);
  assert.equal(quad.size, 2);
  assert.equal(quad.type, gl.FLOAT);
  assert.equal(quad.normalized, false);
  assert.equal(quad.divisor, 0);
  assert.equal(quad.offset, QUAD_ATTRIB.offsetFloats * 4);
  assert.equal(quad.stride, 0);
  assert.equal(quad.enabled, true);
  assert.equal(quad.buffer, r.quadBuffer);

  assert.equal(INSTANCE_ATTRIBS.length, 11);
  for (const spec of INSTANCE_ATTRIBS) {
    const a = vaoRec.attribs.get(spec.location);
    assert.ok(a && a.enabled, `attrib ${spec.name} enabled at location ${spec.location}`);
    assert.equal(a.size, spec.size, `${spec.name} size`);
    assert.equal(a.size, 4);
    assert.equal(a.stride, INSTANCE_STRIDE_BYTES, `${spec.name} stride 176 bytes`);
    assert.equal(a.stride, 176);
    assert.equal(a.offset, spec.offsetFloats * 4, `${spec.name} byte offset`);
    assert.equal(a.offset, spec.offsetFloats * Float32Array.BYTES_PER_ELEMENT);
    assert.equal(a.divisor, spec.divisor, `${spec.name} divisor 1`);
    assert.equal(a.divisor, 1);
    assert.equal(a.type, gl.FLOAT);
    assert.equal(a.normalized, false);
    assert.equal(a.buffer, r.instanceBuffer, `${spec.name} points at instance VBO`);
  }

  assert.ok(gl.callsOf('vertexAttribPointer').length >= 11);
  assert.ok(gl.callsOf('vertexAttribDivisor').some(([loc, d]) => loc === 0 && d === 0));
});

test('beginFrame applies viewport, disable DEPTH_TEST, premultiplied blend ONE/ONE_MINUS_SRC_ALPHA and clear', () => {
  const { gl, r } = createRenderer({ width: 400, height: 300, dpr: 2 });
  gl.clearCallLog();
  r.beginFrame({ clear: true, color: [0.1, 0.2, 0.3, 1] });

  assert.deepEqual(gl.callsOf('viewport').pop(), [0, 0, 800, 600]);
  assert.deepEqual(gl.callsOf('clearColor').pop(), [0.1, 0.2, 0.3, 1]);
  assert.deepEqual(gl.callsOf('clear').pop(), [gl.COLOR_BUFFER_BIT]);
  assert.equal(gl.state.enabledCaps.has(gl.BLEND), true);
  assert.equal(gl.state.enabledCaps.has(gl.DEPTH_TEST), false);
  assert.equal(gl.state.enabledCaps.has(gl.CULL_FACE), false);
  assert.ok(gl.callsOf('disable').some(([cap]) => cap === gl.DEPTH_TEST));
  assert.ok(gl.callsOf('enable').some(([cap]) => cap === gl.BLEND));
  assert.deepEqual(gl.callsOf('blendFunc').pop(), [gl.ONE, gl.ONE_MINUS_SRC_ALPHA]);

  r.endFrame();
  gl.clearCallLog();
  r.beginFrame({ clear: false });
  assert.equal(gl.callsOf('clear').length, 0, 'clear:false skips clear');
  assert.deepEqual(gl.callsOf('viewport').pop(), [0, 0, 800, 600]);
  r.endFrame();
});

test('drawPlan uploads instances, draws TRIANGLE_STRIP 4 vertices instanced per batch and counts stats', () => {
  const { gl, r } = createRenderer();
  const b = new RenderBatcher();
  const batchOut = b.batch([
    { kind: 1, x: 0, w: 10, h: 10 },
    { kind: 1, x: 20, w: 10, h: 10 },
    { kind: 1, x: 40, w: 10, h: 10 },
  ]);

  r.beginFrame({ clear: true });
  r.drawPlan({
    instances: batchOut.instances,
    count: batchOut.instanceCount,
    batchesInfo: batchOut.batches,
  });
  const stats = r.endFrame();

  const draws = gl.callsOf('drawArraysInstanced');
  assert.equal(draws.length, 1);
  assert.deepEqual(draws[0], [gl.TRIANGLE_STRIP, 0, 4, 3]);
  assert.equal(stats.drawCalls, 1);
  assert.equal(stats.instanceCount, 3);
  assert.equal(stats.programSwitches, 1);
  assert.equal(stats.uploadBytes >= 3 * INSTANCE_STRIDE_BYTES, true);
  assert.equal(stats.instanceUploadBytes, 3 * INSTANCE_STRIDE_BYTES);
  assert.equal(typeof stats.frameIndex, 'number');
  assert.ok(Number.isInteger(stats.frameIndex) && stats.frameIndex >= 0);
  assert.ok(Number.isInteger(stats.instanceBufferBytes) && stats.instanceBufferBytes >= 3 * INSTANCE_STRIDE_BYTES);

  for (const key of [
    'drawCalls', 'instanceCount', 'programSwitches', 'textureBinds', 'clipChanges',
    'uploadBytes', 'frameIndex', 'instanceBufferBytes',
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(stats, key), `lastFrame must contain ${key}`);
  }
  assert.ok(gl.state.uploads.some((u) => u.byteLength === 3 * INSTANCE_STRIDE_BYTES));
});

test('drawPlan without batchesInfo computes contiguous texture-batching from instances and binds textures', () => {
  const { gl, r } = createRenderer();
  const texA = { tex: 'A' };
  const texB = { tex: 'B' };
  const data = new Float32Array(5 * INSTANCE_STRIDE_FLOATS);
  [0, 0, 1, 1, 0].forEach((page, i) => {
    writeRenderInstance(data, i, { kind: RENDER_KIND.TEXTURE_QUAD, x: i * 10, w: 8, h: 8, texturePage: page });
  });

  r.beginFrame();
  const s = r.drawPlan({ instances: data, count: 5, textures: [texA, texB] });
  assert.equal(gl.state.textureUnits.get(gl.TEXTURE0)[gl.TEXTURE_2D], texA, 'last batch texture bound on unit 0 during frame');
  r.endFrame();

  assert.equal(s.drawCalls, 3);
  assert.equal(s.instanceCount, 5);
  assert.equal(s.textureBinds, 3);
  assert.equal(gl.state.textureUnits.get(gl.TEXTURE0)[gl.TEXTURE_2D], null, 'endFrame restores previous unit 0 binding');
});

test('drawPlan accepts RenderBatcher result object directly and tracks frameIndex monotonically', () => {
  const { r } = createRenderer();
  const b = new RenderBatcher();
  b.batch([{ kind: 1, w: 10, h: 10 }]);
  r.beginFrame();
  r.drawPlan(b.batch([{ kind: 1, w: 10, h: 10 }]));
  const f0 = r.endFrame();
  assert.equal(f0.drawCalls, 1);
  assert.equal(f0.instanceCount, 1);
  assert.equal(f0.frameIndex, 0);

  r.beginFrame();
  r.drawPlan(b.batch([{ kind: 1, w: 10, h: 10 }, { kind: 1, x: 20, w: 10, h: 10 }]));
  const f1 = r.endFrame();
  assert.equal(f1.frameIndex, 1);
  assert.equal(f1.instanceCount, 2);
  assert.equal(f0.instanceCount, 1, 'previous frame lastFrame snapshot was not mutated');
});

test('lastFrame clipChanges counts clip rect state transitions and treats w<0 sentinels as one disabled state', () => {
  const { r } = createRenderer();
  const data = new Float32Array(5 * INSTANCE_STRIDE_FLOATS);
  const clips = [
    [0, 0, -1, 0],
    [10, 0, -1, 500], // still disabled because w (.z) < 0 -> same effective state
    [0, 0, 100, 100],
    [0, 0, 100, 100],
    [50, 50, 10, 10],
  ];
  clips.forEach((c, i) => writeRenderInstance(data, i, { kind: 1, w: 10, h: 10, aClipRect: c }));
  r.beginFrame();
  r.drawPlan({ instances: data, count: 5, batchesInfo: [{ firstInstance: 0, count: 5 }] });
  const s = r.endFrame();
  assert.equal(s.drawCalls, 1, 'shader clip differences do not split draw calls');
  assert.equal(s.clipChanges, 2);
});

test('gradTable uploads use RGBA32F texStorage2D once, texSubImage2D on version change, and null fallbacks on unmeasured timings', () => {
  const { gl, r } = createRenderer();
  const batcher = new RenderBatcher();
  const gtB = batcher.gradientTable;
  gtB.addStops([[1, 0, 0, 1, 0], [0, 0, 1, 1, 1]]);

  const inst = new Float32Array(INSTANCE_STRIDE_FLOATS);
  writeRenderInstance(inst, 0, { kind: RENDER_KIND.LINEAR_GRAD, x: 0, y: 0, w: 40, h: 20, angle: 90, stopBase: 0, stopCount: 2 });

  r.beginFrame();
  r.drawPlan({ instances: inst, count: 1, gradTable: gtB.build() });
  const s1 = r.endFrame();
  assert.equal(s1.textureUploads, 1);
  for (const k of LAST_FRAME_TIMING_FIELDS) {
    assert.equal(s1[k], null, `${k} must be null when not sampled`);
  }
  assert.equal(gl.callsOf('texStorage2D').some((args) => args[2] === gl.RGBA32F), true);

  // Second frame with same table version -> cached, no re-upload
  r.beginFrame();
  r.drawPlan({ instances: inst, count: 1, gradTable: gtB.build() });
  const s2 = r.endFrame();
  assert.equal(s2.textureUploads, 0, 'unchanged gradTable version skips texture re-upload');

  // Bump stops -> version changes -> re-upload
  gtB.addStops([[0, 1, 0, 1, 0], [1, 1, 0, 1, 1]]);
  r.beginFrame();
  r.drawPlan({ instances: inst, count: 1, gradTable: gtB.build() });
  const s3 = r.endFrame();
  assert.equal(s3.textureUploads, 1);
});

test('lastFrame satisfies diagnostics-contract LAST_FRAME fields and full validateDiagnosticsSnapshot', () => {
  const { r } = createRenderer();
  r.beginFrame();
  r.drawPlan({ instances: new Float32Array(INSTANCE_STRIDE_FLOATS), count: 1, batchesInfo: [{ firstInstance: 0, count: 1 }] });
  const last = r.endFrame();
  for (const f of LAST_FRAME_REQUIRED_FIELDS) {
    assert.ok(Object.prototype.hasOwnProperty.call(last, f), `missing ${f}`);
  }
  const snap = {
    engine: AUDIT_ENGINE_TAG,
    ready: true,
    frameCount: 1,
    layoutCount: 1,
    drawnBoxes: 1,
    drawnTextRuns: 0,
    drawnGlyphs: 0,
    drawCalls: last.drawCalls,
    nonBlankSample: { alphaPixelRatio: 0.5 },
    renderedRuns: [{ kind: 'box', rect: [0, 0, 10, 10], instanceIndex: 0 }],
    lastFrame: last,
    timing: { bootPrewarmMs: null, mountMs: null, firstFrameMs: null },
  };
  const check = validateDiagnosticsSnapshot(snap);
  assert.deepEqual(check.errors, []);
  assert.equal(check.ok, true);
});

test('optional injected now() timer produces measured non-negative frameMs/uploadMs/drawMs instead of null', () => {
  let t = 100;
  const now = () => {
    const cur = t;
    t += 2.5;
    return cur;
  };
  const { r } = createRenderer({ now });
  r.beginFrame();
  r.drawPlan({ instances: new Float32Array(INSTANCE_STRIDE_FLOATS), count: 1 });
  const last = r.endFrame();
  assert.equal(typeof last.frameMs, 'number');
  assert.ok(last.frameMs >= 0);
  assert.equal(typeof last.uploadMs, 'number');
  assert.equal(typeof last.drawMs, 'number');
});

test('explicit program per batch counts programSwitches accurately and binds custom programs', () => {
  const { gl, r } = createRenderer();
  const pAlt = gl.createProgram();
  const data = new Float32Array(3 * INSTANCE_STRIDE_FLOATS);
  r.beginFrame();
  r.drawPlan({
    instances: data,
    count: 3,
    batchesInfo: [
      { firstInstance: 0, count: 2, program: r.program },
      { firstInstance: 2, count: 1, program: pAlt },
    ],
  });
  const s = r.endFrame();
  assert.equal(s.drawCalls, 2);
  assert.equal(s.programSwitches, 2);
  assert.ok(gl.callsOf('useProgram').some(([p]) => p === pAlt));
});

test('GPU instance buffer grows to exact instance capacity on large drawPlan (no power-of-two over-allocation) and is reused later', () => {
  const { r } = createRenderer({ initialCapacity: 16 });
  const initialBytes = r.instanceBufferBytes;
  assert.equal(initialBytes, 16 * INSTANCE_STRIDE_BYTES, 'initial capacity is exact, not power-of-two rounded');
  const large = new Float32Array(1000 * INSTANCE_STRIDE_FLOATS);
  r.beginFrame();
  const s1 = r.drawPlan({ instances: large, count: 1000, batchesInfo: [{ firstInstance: 0, count: 1000 }] });
  r.endFrame();
  assert.ok(s1.instanceBufferBytes > initialBytes);
  assert.equal(s1.instanceBufferBytes, 1000 * INSTANCE_STRIDE_BYTES, 'growth sizing is exact (1000 * 176), no power-of-two over-allocation');

  const grown = s1.instanceBufferBytes;
  r.beginFrame();
  const s2 = r.drawPlan({ instances: large, count: 10, batchesInfo: [{ firstInstance: 0, count: 10 }] });
  r.endFrame();
  assert.equal(s2.instanceBufferBytes, grown, 'no shrink or realloc for smaller subsequent frames');
});

test('drawPlan handles zero count, explicit scissor batches and resize updates viewport', () => {
  const { gl, r } = createRenderer();
  r.beginFrame();
  const z = r.drawPlan({ instances: new Float32Array(0), count: 0 });
  assert.equal(z.drawCalls, 0);
  assert.equal(z.instanceCount, 0);
  assert.equal(gl.callsOf('drawArraysInstanced').length, 0);

  r.drawPlan({
    instances: new Float32Array(2 * INSTANCE_STRIDE_FLOATS),
    count: 2,
    batchesInfo: [
      { firstInstance: 0, count: 1, scissor: [0, 0, 50, 50] },
      { firstInstance: 1, count: 1 },
    ],
  });
  r.endFrame();
  assert.equal(gl.callsOf('drawArraysInstanced').length, 2);

  r.resize(640, 480, 1.5);
  r.beginFrame();
  assert.deepEqual(gl.callsOf('viewport').pop(), [0, 0, 960, 720]);
  r.endFrame();
});

test('unbinding VAO at endFrame leaves shared context clean and dispose releases GPU resources', () => {
  const { gl, r } = createRenderer();
  r.beginFrame();
  r.drawPlan({ instances: new Float32Array(INSTANCE_STRIDE_FLOATS), count: 1 });
  r.endFrame();
  assert.equal(gl.state.boundVao, null);
  assert.ok(gl.byMethod.bindVertexArray.some(([v]) => v === null));

  r.dispose();
  assert.equal(r._disposed, true);
  assert.throws(() => r.beginFrame(), /disposed/);
  assert.ok(gl.byMethod.deleteBuffer.length >= 2);
});

test('WebGL2InstancedRenderer class and createWebGL2Renderer factory produce equivalent instances', () => {
  const { gl } = createRenderer();
  const direct = new WebGL2InstancedRenderer({ gl, width: 200, height: 100 });
  assert.ok(direct instanceof WebGL2InstancedRenderer);
  assert.equal(direct.width, 200);
  assert.equal(direct.dpr, 1);
});

test('RenderBatcher batch drawPlan integration with gradTable + textures produces expected textureBinds and drawCalls', () => {
  const { gl, r } = createRenderer();
  const tex0 = { id: 'tex0' };
  const tex1 = { id: 'tex1' };
  const b = new RenderBatcher();
  const out = b.batch([
    { kind: RENDER_KIND.TEXTURE_QUAD, x: 0, w: 20, h: 20, texturePage: 0 },
    { kind: RENDER_KIND.TEXTURE_QUAD, x: 30, w: 20, h: 20, texturePage: 0 },
    { kind: RENDER_KIND.TEXTURE_QUAD, x: 60, w: 20, h: 20, texturePage: 1 },
  ], { textures: [tex0, tex1] });

  r.beginFrame();
  r.drawPlan({
    instances: out.instances,
    count: out.instanceCount,
    batchesInfo: out.batches,
    textures: [tex0, tex1],
    gradTable: out.gradTable,
  });
  const s = r.endFrame();
  assert.equal(s.drawCalls, 2);
  assert.equal(s.textureBinds, 2);
  assert.equal(s.instanceCount, 3);
  assert.ok(gl.callsOf('bindTexture').some(([, tex]) => tex === tex1));
});
