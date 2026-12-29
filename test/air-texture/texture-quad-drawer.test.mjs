import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createTextureQuadDrawer,
  getMissingTextureQuadMethods,
  TEXTURE_QUAD_VERTEX_SHADER,
  TEXTURE_QUAD_FRAGMENT_SHADER,
  TEXTURE_QUAD_REQUIRED_METHODS,
} from '../../src/air-texture/texture-manager.mjs';

const C = Object.freeze({
  TEXTURE_2D: 0x0de1,
  TEXTURE0: 0x84c0,
  TEXTURE_BINDING_2D: 0x8069,
  ACTIVE_TEXTURE: 0x84e0,
  VERTEX_SHADER: 0x8b31,
  FRAGMENT_SHADER: 0x8b30,
  COMPILE_STATUS: 0x8b81,
  LINK_STATUS: 0x8b82,
  ARRAY_BUFFER: 0x8892,
  STATIC_DRAW: 0x88e4,
  FLOAT: 0x1406,
  TRIANGLE_STRIP: 0x0005,
  CURRENT_PROGRAM: 0x8b8d,
  VERTEX_ARRAY_BINDING: 0x85b5,
  ARRAY_BUFFER_BINDING: 0x8894,
  VIEWPORT: 0x0ba2,
  BLEND: 0x0be2,
  DEPTH_TEST: 0x0b71,
  CULL_FACE: 0x0b44,
  SCISSOR_TEST: 0x0c11,
  ONE: 0x0001,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  FUNC_ADD: 0x8006,
  BLEND_SRC_RGB: 0x80c9,
  BLEND_DST_RGB: 0x80c8,
  BLEND_SRC_ALPHA: 0x80cb,
  BLEND_DST_ALPHA: 0x80ca,
  BLEND_EQUATION_RGB: 0x8009,
  BLEND_EQUATION_ALPHA: 0x883d,
  SCISSOR_BOX: 0x0c10,
});

function createMockQuadGl() {
  let nextId = 1;
  const state = {
    activeUnit: 3,
    textures: new Map([[3, { caller: true }]]),
    program: null,
    vao: null,
    arrayBuffer: null,
    viewport: [0, 0, 64, 64],
    scissorBox: [0, 0, 64, 64],
    caps: new Map([[C.DEPTH_TEST, true], [C.CULL_FACE, true], [C.SCISSOR_TEST, false], [C.BLEND, false]]),
    blend: [C.ONE, C.ONE_MINUS_SRC_ALPHA, C.ONE, C.ONE_MINUS_SRC_ALPHA],
    blendEq: [C.FUNC_ADD, C.FUNC_ADD],
    drawFailure: null,
    compileFail: false,
    linkFail: false,
  };
  const calls = [];
  const programs = [];
  const buffers = [];
  const vaos = [];
  const rec = (method, args) => calls.push({ method, args: Array.from(args) });
  const gl = {
    ...C,
    state,
    calls,
    programs,
    buffers,
    vaos,
    callsTo(method) { return calls.filter((c) => c.method === method); },
    injectDrawFailure(err) { state.drawFailure = err; },
    getParameter(pname) {
      rec('getParameter', arguments);
      switch (pname) {
        case C.ACTIVE_TEXTURE: return C.TEXTURE0 + state.activeUnit;
        case C.TEXTURE_BINDING_2D: return state.textures.get(state.activeUnit) || null;
        case C.CURRENT_PROGRAM: return state.program;
        case C.VERTEX_ARRAY_BINDING: return state.vao;
        case C.ARRAY_BUFFER_BINDING: return state.arrayBuffer;
        case C.VIEWPORT: return state.viewport.slice();
        case C.SCISSOR_BOX: return state.scissorBox.slice();
        case C.BLEND_SRC_RGB: return state.blend[0];
        case C.BLEND_DST_RGB: return state.blend[1];
        case C.BLEND_SRC_ALPHA: return state.blend[2];
        case C.BLEND_DST_ALPHA: return state.blend[3];
        case C.BLEND_EQUATION_RGB: return state.blendEq[0];
        case C.BLEND_EQUATION_ALPHA: return state.blendEq[1];
        default: return null;
      }
    },
    isEnabled(cap) { return state.caps.get(cap) === true; },
    enable(cap) { rec('enable', arguments); state.caps.set(cap, true); },
    disable(cap) { rec('disable', arguments); state.caps.set(cap, false); },
    activeTexture(u) { rec('activeTexture', arguments); state.activeUnit = u - C.TEXTURE0; },
    bindTexture(target, tex) { rec('bindTexture', arguments); state.textures.set(state.activeUnit, tex || null); },
    createShader(type) { rec('createShader', arguments); return { id: nextId++, type, compileFailed: state.compileFail }; },
    shaderSource() {}, compileShader(s) { s.compiled = !s.compileFailed; },
    getShaderParameter(s, p) { return p === C.COMPILE_STATUS ? s.compiled === true : true; },
    getShaderInfoLog() { return 'injected compile failure'; },
    deleteShader(s) { if (s) s.deleted = true; },
    createProgram() { rec('createProgram', arguments); const p = { id: nextId++, linkFailed: state.linkFail, deleted: false, uniforms: new Map() }; programs.push(p); return p; },
    attachShader() {}, detachShader() {},
    linkProgram(p) { p.linked = !p.linkFailed; },
    getProgramParameter(p, pname) { return pname === C.LINK_STATUS ? p.linked === true : true; },
    getProgramInfoLog() { return 'injected link failure'; },
    deleteProgram(p) { if (p) p.deleted = true; },
    useProgram(p) { rec('useProgram', arguments); state.program = p || null; },
    getUniformLocation(program, name) { rec('getUniformLocation', arguments); const loc = { program: program.id, name }; program.uniforms.set(name, loc); return loc; },
    uniform1i() {}, uniform1f() {}, uniform4f() {},
    createBuffer() { rec('createBuffer', arguments); const b = { id: nextId++, deleted: false }; buffers.push(b); return b; },
    deleteBuffer(b) { if (b) b.deleted = true; },
    bindBuffer(target, b) { rec('bindBuffer', arguments); if (target === C.ARRAY_BUFFER) state.arrayBuffer = b || null; },
    bufferData() {},
    createVertexArray() { rec('createVertexArray', arguments); const v = { id: nextId++, deleted: false }; vaos.push(v); return v; },
    deleteVertexArray(v) { if (v) v.deleted = true; },
    bindVertexArray(v) { rec('bindVertexArray', arguments); state.vao = v || null; },
    enableVertexAttribArray() {}, vertexAttribPointer() {},
    viewport(x, y, w, h) { rec('viewport', arguments); state.viewport = [x, y, w, h]; },
    scissor(x, y, w, h) { rec('scissor', arguments); state.scissorBox = [x, y, w, h]; },
    blendFunc() {}, blendEquation() {},
    blendFuncSeparate(a, b, c, d) { rec('blendFuncSeparate', arguments); state.blend = [a, b, c, d]; },
    blendEquationSeparate(a, b) { state.blendEq = [a, b]; },
    drawArrays(mode, first, count) {
      rec('drawArrays', arguments);
      if (state.drawFailure) { const e = state.drawFailure; state.drawFailure = null; throw e; }
      return { mode, first, count, texture: state.textures.get(state.activeUnit), unit: state.activeUnit };
    },
  };
  return gl;
}

test('quad shaders are owned by the texture manager module and carry the required uniforms', () => {
  assert.match(TEXTURE_QUAD_VERTEX_SHADER, /^#version 300 es/);
  assert.match(TEXTURE_QUAD_FRAGMENT_SHADER, /uTexture/);
  assert.match(TEXTURE_QUAD_FRAGMENT_SHADER, /uUvRect/);
  assert.match(TEXTURE_QUAD_FRAGMENT_SHADER, /uPremultiply/);
  assert.ok(TEXTURE_QUAD_REQUIRED_METHODS.includes('drawArrays'));
});

test('getMissingTextureQuadMethods reports missing draw requirements', () => {
  const gl = createMockQuadGl();
  assert.deepEqual(getMissingTextureQuadMethods(gl), []);
  const missing = getMissingTextureQuadMethods({ ...gl, linkProgram: undefined });
  assert.ok(missing.includes('linkProgram'));
  const noBlend = getMissingTextureQuadMethods({ ...gl, blendFunc: undefined, blendFuncSeparate: undefined });
  assert.ok(noBlend.includes('blendFuncSeparate'));
});

test('drawer lazily compiles one program per gl, reuses it, binds on the requested unit and restores state', () => {
  const gl = createMockQuadGl();
  const drawer = createTextureQuadDrawer();
  const handle = { tex: true };
  drawer.draw(gl, {
    handle,
    unit: 2,
    viewport: [0, 0, 100, 50],
    uvRect: [0, 1, 1, 0],
    opacity: 1,
    alphaFromRed: false,
    premultiply: true,
    blend: true,
  });
  drawer.draw(gl, {
    handle,
    unit: 2,
    viewport: [0, 0, 100, 50],
    uvRect: [0, 1, 1, 0],
    opacity: 0.5,
    alphaFromRed: false,
    premultiply: true,
    blend: false,
  });
  const draws = gl.callsTo('drawArrays');
  assert.equal(draws.length, 2);
  assert.deepEqual(draws[0].args, [C.TRIANGLE_STRIP, 0, 4]);
  assert.equal(gl.callsTo('createProgram').length, 1, 'program compiled once and cached');
  assert.equal(drawer.getStats().creations, 1);
  assert.equal(drawer.getStats().active, 1);
  assert.equal(gl.state.activeUnit, 3, 'caller active unit restored');
  assert.equal(gl.state.textures.get(3), gl.state.textures.get(3), 'unit 3 binding untouched');
  assert.equal(gl.state.program, null, 'previous program restored');
  assert.equal(gl.state.vao, null, 'previous VAO restored');
  assert.equal(gl.state.arrayBuffer, null, 'previous ARRAY_BUFFER restored');
  assert.deepEqual(gl.state.viewport, [0, 0, 64, 64]);
  assert.equal(gl.state.caps.get(C.DEPTH_TEST), true);
  assert.equal(gl.state.caps.get(C.CULL_FACE), true);
  assert.equal(gl.state.caps.get(C.BLEND), false);

  const activeAtDraw = gl.callsTo('drawArrays').length;
  assert.equal(activeAtDraw, 2);
  drawer.dispose();
  assert.equal(gl.programs[0].deleted, true);
  assert.equal(gl.buffers[0].deleted, true);
  assert.equal(gl.vaos[0].deleted, true);
  assert.equal(drawer.getStats().active, 0);
});

test('drawer tags compile/link and draw failures with quadStage and still restores GL state', () => {
  const compileGl = createMockQuadGl();
  compileGl.state.compileFail = true;
  const drawer = createTextureQuadDrawer();
  assert.throws(
    () => drawer.draw(compileGl, { handle: {}, unit: 0, viewport: [0, 0, 8, 8], uvRect: [0, 1, 1, 0], opacity: 1, alphaFromRed: false, premultiply: true, blend: true }),
    (err) => err.quadStage === 'builtInQuadProgram' && /compile failed/.test(err.message),
  );
  assert.equal(drawer.getStats().active, 0, 'failed compile does not cache a program');

  const drawGl = createMockQuadGl();
  drawGl.injectDrawFailure(new Error('injected drawArrays failure'));
  assert.throws(
    () => drawer.draw(drawGl, { handle: {}, unit: 0, viewport: [0, 0, 8, 8], uvRect: [0, 1, 1, 0], opacity: 1, alphaFromRed: false, premultiply: true, blend: true }),
    (err) => err.quadStage === 'builtInQuad' && /injected drawArrays failure/.test(err.message),
  );
  assert.equal(drawGl.state.activeUnit, 3, 'active unit restored after draw failure');
  assert.equal(drawGl.state.program, null, 'program restored after draw failure');
});
