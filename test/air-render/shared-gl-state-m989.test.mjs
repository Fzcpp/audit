// M989: shared WebGL2 context isolation between AIR and foreign game code.
//
// Regression shape (live-Chrome causal proof in M937): AIR's drawPlan leaves
// its instance VAO (loc 1..10, divisor 1) bound on the shared context; the
// game's Three.js WebGLBindingStates cache then believes its own VAO is
// still current and draws with AIR's VAO attributes. These tests pin the
// fix at the GL-state level with the mock GL:
//
// - a stand-alone drawPlan restores the exact entry state (VAO incl. the
//   foreign VAO's element buffer, ARRAY_BUFFER, program, framebuffer,
//   active texture, units 0..2, viewport/scissor/colorMask, blend factors/
//   equations/color, caps, depthMask/depthFunc/cullFace/frontFace);
// - restore also runs when drawPlan throws;
// - _bindInstanceAttribOffsets binds(instanceBuffer) explicitly before
//   vertexAttribPointer, even with a foreign ARRAY_BUFFER bound;
// - restoreRendererContextState() rewinds to the beginFrame pre-AIR snapshot
//   without consuming it (boot's split-drain bracketing), and endFrame still
//   owns the final restore;
// - minimal mock GLs (getParameter removed, optional enums undefined)
//   never crash the snapshot/restore paths.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { createMockGL2 } from './mock-gl.mjs';
import { writeRenderInstance } from '../../src/air-render/batch.mjs';
import { INSTANCE_ATTRIBS, INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

// Extend the shared mock with the optional WebGL2 state M989 snapshots.
// The mock file itself is shared by many suites and stays untouched here.
function extendMockGL(gl) {
  const FBO_BINDING = 0x8ca6;
  const READ_BINDING = 0x8caa;
  const DRAW_BINDING = 0x8ca9;
  const ELEM_BINDING = 0x8895;
  const DEPTH_WRITEMASK = 0x0b70;
  const DEPTH_FUNC = 0x0b74;
  const CULL_FACE_MODE = 0x0b45;
  const FRONT_FACE = 0x0b46;
  const BLEND_COLOR = 0x8005;
  Object.assign(gl, {
    FRAMEBUFFER_BINDING: FBO_BINDING,
    READ_FRAMEBUFFER: 0x8ca8,
    DRAW_FRAMEBUFFER: 0x8ca9,
    READ_FRAMEBUFFER_BINDING: READ_BINDING,
    DRAW_FRAMEBUFFER_BINDING: DRAW_BINDING,
    FRAMEBUFFER: 0x8d40,
    ELEMENT_ARRAY_BUFFER_BINDING: ELEM_BINDING,
    DEPTH_WRITEMASK,
    DEPTH_FUNC,
    CULL_FACE_MODE,
    FRONT_FACE,
    BLEND_COLOR,
    CCW: 0x0901,
    CW: 0x0900,
    LEQUAL: 0x0203,
    GREATER: 0x0204,
    BACK: 0x0405,
    FRONT: 0x0404,
  });
  const s = gl.state;
  s.framebuffer = null;
  s.readFramebuffer = null;
  s.drawFramebuffer = null;
  s.blendColor = [0, 0, 0, 0];
  s.depthMask = true;
  s.depthFunc = 0x0203; // LEQUAL
  s.cullFaceMode = 0x0405; // BACK
  s.frontFace = 0x0901; // CCW
  s.bindFramebufferCalls = [];
  const baseGetParameter = gl.getParameter;
  gl.getParameter = (pname) => {
    if (pname === FBO_BINDING) return s.framebuffer;
    if (pname === READ_BINDING) return s.readFramebuffer;
    if (pname === DRAW_BINDING) return s.drawFramebuffer;
    if (pname === ELEM_BINDING) {
      const rec = s.boundVao ? s.vaos.get(s.boundVao) : null;
      return rec ? rec.elementBuffer : null;
    }
    if (pname === DEPTH_WRITEMASK) return s.depthMask;
    if (pname === DEPTH_FUNC) return s.depthFunc;
    if (pname === CULL_FACE_MODE) return s.cullFaceMode;
    if (pname === FRONT_FACE) return s.frontFace;
    if (pname === BLEND_COLOR) return s.blendColor.slice();
    return baseGetParameter(pname);
  };
  gl.bindFramebuffer = (target, fbo) => {
    s.bindFramebufferCalls.push([target, fbo]);
    if (target === gl.FRAMEBUFFER) { s.framebuffer = fbo || null; s.readFramebuffer = fbo || null; s.drawFramebuffer = fbo || null; }
    else if (target === gl.READ_FRAMEBUFFER) s.readFramebuffer = fbo || null;
    else if (target === gl.DRAW_FRAMEBUFFER) s.drawFramebuffer = fbo || null;
  };
  gl.blendColor = (r, g, b, a) => { s.blendColor = [r, g, b, a]; };
  gl.depthMask = (v) => { s.depthMask = Boolean(v); };
  gl.depthFunc = (fn) => { s.depthFunc = fn; };
  gl.cullFace = (mode) => { s.cullFaceMode = mode; };
  gl.frontFace = (mode) => { s.frontFace = mode; };
  return gl;
}

function readExtendedState(gl) {
  const s = gl.state;
  const unitTex = (unit) => {
    const m = s.textureUnits.get(gl.TEXTURE0 + unit);
    return m ? (m[gl.TEXTURE_2D] || null) : null;
  };
  const elemOf = (vao) => (vao && s.vaos.get(vao) ? s.vaos.get(vao).elementBuffer : null);
  return {
    vao: s.boundVao,
    arrayBuffer: s.arrayBuffer,
    elementArrayBuffer: elemOf(s.boundVao),
    program: s.currentProgram,
    framebuffer: s.framebuffer,
    readFramebuffer: s.readFramebuffer,
    drawFramebuffer: s.drawFramebuffer,
    activeTexture: s.activeTextureUnit,
    tex0: unitTex(0),
    tex1: unitTex(1),
    tex2: unitTex(2),
    viewport: s.viewport ? s.viewport.slice() : null,
    scissor: s.scissor ? s.scissor.slice() : null,
    colorMask: s.colorMask.slice(),
    blendFunc: s.blendFunc ? s.blendFunc.slice() : null,
    blendEquation: s.blendEquation,
    blendEquationAlpha: s.blendEquationAlpha,
    blendColor: s.blendColor.slice(),
    depthMask: s.depthMask,
    depthFunc: s.depthFunc,
    cullFaceMode: s.cullFaceMode,
    frontFace: s.frontFace,
    caps: [gl.BLEND, gl.DEPTH_TEST, gl.CULL_FACE, gl.SCISSOR_TEST, gl.STENCIL_TEST]
      .map((cap) => s.enabledCaps.has(cap)),
  };
}

function setForeignState(gl, foreign) {
  const { vao, buf, elem, prog, tex0, tex1, tex2, fbo } = foreign;
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, elem);
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.useProgram(prog);
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, tex0);
  gl.activeTexture(gl.TEXTURE0 + 1);
  gl.bindTexture(gl.TEXTURE_2D, tex1);
  gl.activeTexture(gl.TEXTURE0 + 2);
  gl.bindTexture(gl.TEXTURE_2D, tex2);
  gl.activeTexture(gl.TEXTURE0 + 5);
  gl.viewport(7, 8, 111, 222);
  gl.scissor(1, 2, 33, 44);
  gl.colorMask(false, true, false, true);
  gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ZERO);
  gl.blendEquationSeparate(gl.MAX, gl.FUNC_ADD);
  gl.blendColor(0.1, 0.2, 0.3, 0.4);
  gl.depthMask(false);
  gl.depthFunc(gl.GREATER);
  gl.cullFace(gl.FRONT);
  gl.frontFace(gl.CW);
  gl.enable(gl.DEPTH_TEST);
  gl.enable(gl.CULL_FACE);
  gl.disable(gl.BLEND);
  gl.disable(gl.SCISSOR_TEST);
  gl.disable(gl.STENCIL_TEST);
}

function makeForeignHandles(gl) {
  return {
    vao: gl.createVertexArray(),
    buf: gl.createBuffer(),
    elem: gl.createBuffer(),
    prog: gl.createProgram(),
    tex0: gl.createTexture(),
    tex1: gl.createTexture(),
    tex2: gl.createTexture(),
    fbo: { __mockFbo: true, id: 4242 },
  };
}

test('m989 stand-alone drawPlan restores exact entry GL state (incl. foreign VAO element buffer)', () => {
  const gl = extendMockGL(createMockGL2());
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  const foreign = makeForeignHandles(gl);
  setForeignState(gl, foreign);
  const entry = readExtendedState(gl);
  assert.equal(entry.elementArrayBuffer, foreign.elem, 'precondition: foreign VAO element buffer bound');

  const texA = gl.createTexture();
  const stats = r.drawPlan({
    instances: new Float32Array(INSTANCE_STRIDE_FLOATS),
    count: 1,
    batchesInfo: [{ firstInstance: 0, count: 1 }],
    textures: [texA],
  });
  assert.equal(stats.drawCalls, 1, 'draw actually happened');
  assert.equal(gl.state.draws.length, 1);

  const after = readExtendedState(gl);
  assert.deepEqual(after, entry, 'every snapshotted field returns to its drawPlan-entry value');
  assert.notEqual(gl.state.boundVao, r.vao, 'AIR VAO is not left bound');
  const foreignRec = gl.state.vaos.get(foreign.vao);
  assert.equal(foreignRec.elementBuffer, foreign.elem, 'foreign VAO element buffer untouched by AIR restore order');
  const airRec = gl.state.vaos.get(r.vao);
  assert.equal(airRec.elementBuffer, null, 'AIR VAO element buffer never clobbered either');
});

test('m989 stand-alone drawPlan restores entry state even when the draw throws', () => {
  const gl = extendMockGL(createMockGL2());
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  const foreign = makeForeignHandles(gl);
  setForeignState(gl, foreign);
  const entry = readExtendedState(gl);

  // Missing texture page -> drawPlan throws mid-draw, after binding state.
  const data = new Float32Array(INSTANCE_STRIDE_FLOATS * 2);
  writeRenderInstance(data, 0, { kind: RENDER_KIND.TEXTURE_QUAD, x: 0, w: 8, h: 8, texturePage: 0 });
  writeRenderInstance(data, 1, { kind: RENDER_KIND.TEXTURE_QUAD, x: 20, w: 8, h: 8, texturePage: 0 });
  assert.throws(
    () => r.drawPlan({
      instances: data,
      count: 2,
      batchesInfo: [{ firstInstance: 0, count: 2 }],
      textures: [],
    }),
    /missing WebGLTexture|texture/i,
  );
  const after = readExtendedState(gl);
  assert.deepEqual(after, entry, 'entry state restored on the throw path too');
  assert.notEqual(gl.state.boundVao, r.vao, 'AIR VAO not left bound after throw');
});

test('m989 _bindInstanceAttribOffsets binds instanceBuffer explicitly before vertexAttribPointer', () => {
  const gl = extendMockGL(createMockGL2());
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  gl.bindVertexArray(r.vao);
  const foreignBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, foreignBuf);
  gl.clearCallLog();

  r._bindInstanceAttribOffsets(3);
  const binds = gl.callsOf('bindBuffer');
  assert.ok(binds.length >= 1, 'explicit bindBuffer issued');
  assert.equal(binds[0][0], gl.ARRAY_BUFFER);
  assert.equal(binds[0][1], r.instanceBuffer, 'binds r.instanceBuffer, not the ambient foreign buffer');
  const pointers = gl.callsOf('vertexAttribPointer');
  assert.equal(pointers.length, INSTANCE_ATTRIBS.length, 'all 11 instance attribs repointed');
  const vaoRec = gl.state.vaos.get(r.vao);
  for (const [, size, , , stride] of pointers) {
    void size; void stride;
  }
  const strideBytes = INSTANCE_STRIDE_FLOATS * Float32Array.BYTES_PER_ELEMENT;
  for (let loc = 1; loc <= INSTANCE_ATTRIBS.length; loc += 1) {
    const spec = INSTANCE_ATTRIBS.find((a) => a.location === loc);
    assert.equal(vaoRec.attribs.get(loc).buffer, r.instanceBuffer, `loc ${loc} captured instanceBuffer`);
    assert.equal(
      vaoRec.attribs.get(loc).offset,
      3 * strideBytes + spec.offsetFloats * Float32Array.BYTES_PER_ELEMENT,
      `loc ${loc} offset = first*stride + attrib offset`,
    );
  }
});

test('m989 restoreRendererContextState rewinds to the beginFrame snapshot without consuming it', () => {
  const gl = extendMockGL(createMockGL2());
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  const foreign = makeForeignHandles(gl);
  setForeignState(gl, foreign);
  const entry = readExtendedState(gl);

  r.beginFrame({ clear: false });
  assert.equal(gl.state.boundVao, r.vao, 'beginFrame binds AIR VAO');
  const airStats = r.drawPlan({
    instances: new Float32Array(INSTANCE_STRIDE_FLOATS),
    count: 1,
    batchesInfo: [{ firstInstance: 0, count: 1 }],
  });
  assert.equal(airStats.drawCalls, 1);

  // Foreign game pass mutates everything after the AIR prefix draw.
  const gameVao = gl.createVertexArray();
  gl.bindVertexArray(gameVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.useProgram(gl.createProgram());
  gl.viewport(0, 0, 999, 999);
  gl.depthMask(true);

  assert.equal(r.restoreRendererContextState(), true, 'pre-drain restore reports success');
  assert.deepEqual(readExtendedState(gl), entry, 'pre-AIR snapshot reapplied before foreign code (foreign VAO back, AIR VAO gone)');
  assert.notEqual(gl.state.boundVao, r.vao);

  // Mutate again (the game pass), then post-drain restore returns the same snapshot.
  gl.bindVertexArray(gameVao);
  gl.useProgram(null);
  gl.viewport(5, 5, 5, 5);
  assert.equal(r.restoreRendererContextState(), true);
  assert.deepEqual(readExtendedState(gl), entry, 'post-drain restore reapplies the same pre-AIR snapshot');

  // Snapshot not consumed: suffix draws, then endFrame still restores it.
  const suffix = r.drawPlan({
    instances: new Float32Array(INSTANCE_STRIDE_FLOATS),
    count: 1,
    batchesInfo: [{ firstInstance: 0, count: 1 }],
  });
  assert.equal(suffix.drawCalls, 2, 'suffix drawPlan still draws after the bracketing restores (stats accumulate across the frame)');
  r.endFrame();
  assert.deepEqual(readExtendedState(gl), entry, 'endFrame final restore intact');
});

test('m989 minimal mock GL (no getParameter, optional enums undefined) never crashes snapshot/restore/drawPlan', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 200, height: 100, dpr: 1 });
  const savedGetParameter = gl.getParameter;
  gl.getParameter = undefined;
  assert.equal(r.restoreRendererContextState(), false, 'no snapshot -> restore is a safe no-op');
  const stats = r.drawPlan({ instances: new Float32Array(INSTANCE_STRIDE_FLOATS), count: 1, batchesInfo: [{ firstInstance: 0, count: 1 }] });
  assert.equal(stats.drawCalls, 1, 'stand-alone drawPlan still draws without getParameter');
  assert.notEqual(gl.state.boundVao, r.vao, 'AIR VAO unbound on the no-snapshot path');
  r.endFrame();
  gl.getParameter = savedGetParameter;
});

test('m989 throwing getParameter for optional fields degrades to the core snapshot', () => {
  const gl = extendMockGL(createMockGL2());
  const r = createWebGL2Renderer({ gl, width: 200, height: 100, dpr: 1 });
  const base = gl.getParameter;
  gl.getParameter = (pname) => {
    if (pname === gl.BLEND_COLOR || pname === gl.DEPTH_WRITEMASK || pname === gl.FRAMEBUFFER_BINDING) {
      throw new Error('mock: optional param unavailable');
    }
    return base(pname);
  };
  const snap = r._snapshotContextState();
  assert.ok(snap && snap.valid, 'core snapshot survives optional-param throws');
  assert.equal(snap.blendColor, null);
  assert.equal(snap.depthMask, undefined);
  const stats = r.drawPlan({ instances: new Float32Array(INSTANCE_STRIDE_FLOATS), count: 1, batchesInfo: [{ firstInstance: 0, count: 1 }] });
  assert.equal(stats.drawCalls, 1);
  r.endFrame();
});
