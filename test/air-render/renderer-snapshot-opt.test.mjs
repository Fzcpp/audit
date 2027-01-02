import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentRendererModule from '../../src/air-render/renderer.mjs';
import { writeRenderInstance } from '../../src/air-render/batch.mjs';
import { INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { isFullyTrackedContext } from '../../src/air-composite/gl-state-tracker.mjs';
import { createMockGL2 } from './mock-gl.mjs';

const BASE_SHA = 'ea3f87a66bc56bc07e75fc797aeda3e863820555';
const WORKTREE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const MIRROR_ROOT = path.join(WORKTREE_ROOT, 'out', `snapshot-opt-oracle-${process.pid}`);
const MIRROR_RENDERER = path.join(MIRROR_ROOT, 'src', 'air-render', 'renderer.mjs');

let baselineModule = null;

test.before(async () => {
  try {
    const mirrorSrc = path.join(MIRROR_ROOT, 'src');
    mkdirSync(path.join(mirrorSrc, 'air-render'), { recursive: true });
    for (const entry of readdirSync(path.join(WORKTREE_ROOT, 'src'))) {
      if (entry === 'air-render') continue;
      const from = path.join(WORKTREE_ROOT, 'src', entry);
      const to = path.join(mirrorSrc, entry);
      if (statSync(from).isDirectory()) symlinkSync(from, to, 'junction');
      else copyFileSync(from, to);
    }
    for (const entry of readdirSync(path.join(WORKTREE_ROOT, 'src', 'air-render'))) {
      if (entry === 'renderer.mjs') continue;
      const from = path.join(WORKTREE_ROOT, 'src', 'air-render', entry);
      const to = path.join(mirrorSrc, 'air-render', entry);
      if (statSync(from).isDirectory()) symlinkSync(from, to, 'junction');
      else copyFileSync(from, to);
    }
    const source = execFileSync('git', ['show', `${BASE_SHA}:src/air-render/renderer.mjs`], {
      cwd: WORKTREE_ROOT,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    writeFileSync(MIRROR_RENDERER, source, 'utf8');
    baselineModule = await import(pathToFileURL(MIRROR_RENDERER).href);
  } catch (err) {
    rmSync(MIRROR_ROOT, { recursive: true, force: true });
    throw err;
  }
});

test.after(() => {
  rmSync(MIRROR_ROOT, { recursive: true, force: true });
});

function createTrackedMockGL() {
  const gl = createMockGL2();
  Object.assign(gl, {
    FRAMEBUFFER_BINDING: 0x8ca6,
    READ_FRAMEBUFFER_BINDING: 0x8caa,
    DRAW_FRAMEBUFFER_BINDING: 0x8ca9,
    FRAMEBUFFER: 0x8d40,
    READ_FRAMEBUFFER: 0x8ca8,
    DRAW_FRAMEBUFFER: 0x8ca9,
    ELEMENT_ARRAY_BUFFER_BINDING: 0x8895,
    DEPTH_WRITEMASK: 0x0b70,
    DEPTH_FUNC: 0x0b74,
    CULL_FACE_MODE: 0x0b45,
    FRONT_FACE: 0x0b46,
    BLEND_COLOR: 0x8005,
    COLOR_CLEAR_VALUE: 0x0c22,
    CCW: 0x0901,
    CW: 0x0900,
    LESS: 0x0201,
    LEQUAL: 0x0203,
    GREATER: 0x0204,
    BACK: 0x0405,
    FRONT: 0x0404,
    drawingBufferWidth: 960,
    drawingBufferHeight: 540,
  });

  const s = gl.state;
  s.readFramebuffer = null;
  s.drawFramebuffer = null;
  s.blendColor = [0.1, 0.2, 0.3, 0.4];
  s.depthMask = true;
  s.depthFunc = gl.LEQUAL;
  s.cullFaceMode = gl.BACK;
  s.frontFace = gl.CCW;
  s.blendEquation = gl.FUNC_ADD;
  s.blendEquationAlpha = gl.FUNC_ADD;
  s.pixelStore = { 0x9240: false, 0x9241: false, 0x0cf2: 0, 0x0cf5: 4 };
  s.scissor = [3, 4, 500, 300];

  const rawGetParameter = gl.getParameter;
  gl.getParameter = (pname) => {
    switch (pname) {
      case gl.FRAMEBUFFER_BINDING:
      case gl.DRAW_FRAMEBUFFER_BINDING:
        return s.drawFramebuffer;
      case gl.READ_FRAMEBUFFER_BINDING:
        return s.readFramebuffer;
      case gl.BLEND_COLOR:
        return s.blendColor.slice();
      case gl.COLOR_CLEAR_VALUE:
        return s.clearColor ? s.clearColor.slice() : [0, 0, 0, 1];
      case gl.ELEMENT_ARRAY_BUFFER_BINDING: {
        const rec = s.boundVao ? s.vaos.get(s.boundVao) : null;
        return rec && rec.elementBuffer ? rec.elementBuffer : null;
      }
      case gl.DEPTH_WRITEMASK:
        return s.depthMask;
      case gl.DEPTH_FUNC:
        return s.depthFunc;
      case gl.CULL_FACE_MODE:
        return s.cullFaceMode;
      case gl.FRONT_FACE:
        return s.frontFace;
      default:
        if (Object.prototype.hasOwnProperty.call(s.pixelStore, pname)) return s.pixelStore[pname];
        return rawGetParameter(pname);
    }
  };

  const rawBindFramebuffer = gl.bindFramebuffer;
  gl.bindFramebuffer = (target, fb) => {
    const bound = fb || null;
    if (target === gl.READ_FRAMEBUFFER) s.readFramebuffer = bound;
    else if (target === gl.DRAW_FRAMEBUFFER) s.drawFramebuffer = bound;
    else s.readFramebuffer = s.drawFramebuffer = bound;
    if (typeof rawBindFramebuffer === 'function') rawBindFramebuffer(target, bound);
  };
  gl.pixelStorei = (pname, value) => { s.pixelStore[pname] = value; };
  gl.depthMask = (v) => { s.depthMask = Boolean(v); };
  gl.depthFunc = (v) => { s.depthFunc = v; };
  gl.cullFace = (v) => { s.cullFaceMode = v; };
  gl.frontFace = (v) => { s.frontFace = v; };
  gl.blendColor = (r, g, b, a) => { s.blendColor = [r, g, b, a]; };
  gl.bindRenderbuffer = () => {};
  gl.deleteRenderbuffer = () => {};
  gl.deleteFramebuffer = () => {};
  gl.blendEquationSeparate = (rgb, alpha) => { s.blendEquation = rgb; s.blendEquationAlpha = alpha; };
  gl.blendEquation = (mode) => { s.blendEquation = mode; s.blendEquationAlpha = mode; };
  return gl;
}

function handleTag(value) {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (value.__mockGlObject) return `${value.kind}#${value.id}`;
  return value;
}

function captureRealState(gl) {
  const s = gl.state;
  const vaoRec = s.boundVao ? s.vaos.get(s.boundVao) : null;
  const unitBindings = [];
  for (let unit = 0; unit < 6; unit += 1) {
    const map = s.textureUnits.get(gl.TEXTURE0 + unit);
    unitBindings.push(map && map[gl.TEXTURE_2D] ? handleTag(map[gl.TEXTURE_2D]) : null);
  }
  return {
    drawFb: handleTag(s.drawFramebuffer),
    readFb: handleTag(s.readFramebuffer),
    viewport: s.viewport.slice(),
    scissorBox: s.scissor ? s.scissor.slice() : null,
    prog: handleTag(s.currentProgram),
    vao: handleTag(s.boundVao),
    elementArrayBuffer: vaoRec && vaoRec.elementBuffer ? handleTag(vaoRec.elementBuffer) : null,
    arrayBuffer: handleTag(s.arrayBuffer),
    clearColor: s.clearColor ? s.clearColor.slice() : null,
    caps: [gl.BLEND, gl.DEPTH_TEST, gl.CULL_FACE, gl.SCISSOR_TEST, gl.STENCIL_TEST].map((c) => s.enabledCaps.has(c)),
    blend: s.blendFunc ? s.blendFunc.slice() : null,
    blendEquation: [s.blendEquation, s.blendEquationAlpha],
    blendColor: s.blendColor.slice(),
    colorMask: s.colorMask.slice(),
    depth: [s.depthMask, s.depthFunc, s.cullFaceMode, s.frontFace],
    activeTex: s.activeTextureUnit,
    unitBindings,
  };
}

function normalizeSnapshot(snap) {
  if (!snap || !snap.valid) return snap ? { valid: Boolean(snap.valid) } : null;
  const out = {};
  for (const key of Object.keys(snap).sort()) {
    if (key === '_seq') continue;
    const value = snap[key];
    if (key === 'textures') {
      const t = {};
      for (const unit of Object.keys(value).sort()) t[unit] = handleTag(value[unit]);
      out[key] = t;
    } else if (key === 'caps') {
      const c = {};
      for (const cap of Object.keys(value).sort()) c[cap] = value[cap];
      out[key] = c;
    } else if (Array.isArray(value)) {
      out[key] = value.slice();
    } else {
      out[key] = handleTag(value);
    }
  }
  return out;
}

function normalizeTraceEntry(entry) {
  const out = { m: entry.method };
  if (entry.method === 'getParameter') {
    out.args = entry.args.slice();
    const v = entry.result;
    out.r = Array.isArray(v) || ArrayBuffer.isView(v) ? Array.from(v) : handleTag(v);
  } else if (entry.method !== 'drawArraysInstanced' && entry.method !== 'drawArrays') {
    out.args = entry.args.map(handleTag);
  }
  return out;
}

function buildPlan(gl, tag) {
  const instances = new Float32Array(4 * INSTANCE_STRIDE_FLOATS);
  for (let i = 0; i < 4; i += 1) {
    writeRenderInstance(instances, i, {
      kind: RENDER_KIND.BOX,
      rect: [10 + i * 12 + tag, 20, 30, 16],
      color: [0.2, 0.4, 0.6, 0.8],
    });
  }
  return {
    instances,
    count: 4,
    batchesInfo: [{ firstInstance: 0, count: 2 }, { firstInstance: 2, count: 2, scissor: [0, 0, 320, 200] }],
  };
}

function runScenario(createRenderer, { proxied = false } = {}) {
  const gl = createTrackedMockGL();
  const hooks = [];
  const realSequence = [];
  const snapshots = [];
  const errors = [];
  let r = null;

  if (proxied) {
    const rawScissor = gl.scissor;
    const rawViewport = gl.viewport;
    const scissorProxy = (x, y, w, h) => rawScissor(x, y, w, h);
    scissorProxy.__airScissorProxyState = { mapping: null, nativeW: 960, nativeH: 540, bypass: false };
    const viewportProxy = (x, y, w, h) => rawViewport(x, y, w, h);
    viewportProxy.__airViewportProxyState = { mapping: null, nativeW: 960, nativeH: 540, bypass: false };
    gl.scissor = scissorProxy;
    gl.viewport = viewportProxy;
    gl.__airScissorProxyState = scissorProxy.__airScissorProxyState;
    gl.__airViewportProxyState = viewportProxy.__airViewportProxyState;
  }

  const foreignVao = gl.createVertexArray();
  const foreignVao2 = gl.createVertexArray();
  const foreignBuf = gl.createBuffer();
  const foreignElem = gl.createBuffer();
  const foreignProg = gl.createProgram();
  const foreignTex0 = gl.createTexture();
  const foreignTex1 = gl.createTexture();
  const foreignTex2 = gl.createTexture();
  const foreignFbo = { kind: 'ForeignFbo', id: 901 };
  const offscreenFbo = { kind: 'ForeignFbo', id: 902 };

  const seedForeign = (variant) => {
    const fbo = variant % 2 === 0 ? foreignFbo : null;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.useProgram(foreignProg);
    gl.bindVertexArray(variant % 3 === 0 ? foreignVao2 : foreignVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, foreignBuf);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, foreignElem);
    gl.activeTexture(gl.TEXTURE0 + 3);
    gl.bindTexture(gl.TEXTURE_2D, foreignTex2);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, foreignTex0);
    gl.activeTexture(gl.TEXTURE0 + 1);
    gl.bindTexture(gl.TEXTURE_2D, foreignTex1);
    gl.activeTexture(gl.TEXTURE0 + (variant % 4));
    gl.viewport(5 + variant, 7, 640, 360);
    gl.scissor(11, 13, 300, 200);
    gl.clearColor(0.12 + variant * 0.01, 0.22, 0.32, 0.9);
    gl.colorMask(variant % 2 === 0, true, false, true);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ZERO);
    gl.blendEquationSeparate(gl.FUNC_ADD, gl.MAX);
    gl.blendColor(0.2, 0.3, 0.4, 0.5);
    gl.depthMask(variant % 2 === 1);
    gl.depthFunc(variant % 2 === 0 ? gl.LESS : gl.GREATER);
    gl.cullFace(variant % 2 === 0 ? gl.BACK : gl.FRONT);
    gl.frontFace(variant % 2 === 0 ? gl.CCW : gl.CW);
    if (variant % 2 === 0) gl.enable(gl.DEPTH_TEST);
    else gl.disable(gl.DEPTH_TEST);
    if (variant % 3 === 0) gl.enable(gl.SCISSOR_TEST);
    else gl.disable(gl.SCISSOR_TEST);
    if (variant % 2 === 0) gl.disable(gl.BLEND);
    else gl.enable(gl.BLEND);
    gl.pixelStorei(0x9240, variant % 2 === 0);
  };

  const observe = (label) => {
    hooks.push({ label, state: captureRealState(gl) });
  };

  r = createRenderer({ gl, width: 960, height: 540, dpr: 1 });
  const planA = buildPlan(gl, 0);
  const planB = buildPlan(gl, 50);
  const missingPlan = {
    instances: planA.instances,
    count: 2,
    textures: {},
    batchesInfo: [{ firstInstance: 0, count: 2 }],
  };

  const directSnap1 = r._snapshotContextState();
  const directSnap2 = r._snapshotContextState();
  assert.notEqual(directSnap1, directSnap2);
  assert.notEqual(directSnap1.viewport, directSnap2.viewport);
  assert.notEqual(directSnap1.scissorBox, directSnap2.scissorBox);
  assert.notEqual(directSnap1.colorMask, directSnap2.colorMask);
  assert.notEqual(directSnap1.clearColor, directSnap2.clearColor);
  assert.notEqual(directSnap1.blendColor, directSnap2.blendColor);
  assert.notEqual(directSnap1.textures, directSnap2.textures);
  assert.notEqual(directSnap1.caps, directSnap2.caps);
  directSnap1.viewport[0] = -777;
  directSnap1.caps.BLEND = !directSnap1.caps.BLEND;
  snapshots.push(normalizeSnapshot(directSnap2));

  seedForeign(0);
  assert.equal(isFullyTrackedContext(gl), true);
  observe('initial-foreign');
  realSequence.push(['initial', captureRealState(gl)]);

  r.captureExternalGlState();
  realSequence.push(['capture', captureRealState(gl)]);
  snapshots.push(normalizeSnapshot(r._externalGlState));

  seedForeign(1);
  r.beginFrame({ clear: true, color: [0.05, 0.1, 0.15, 1] });
  observe('after-beginFrame');
  realSequence.push(['begin1', captureRealState(gl)]);
  snapshots.push(normalizeSnapshot(r._savedState));

  r.drawPlan(planA);
  observe('inframe-drawPlan-A');
  realSequence.push(['inframeA', captureRealState(gl)]);

  r.drawPlan(planB, undefined, { target: { framebuffer: offscreenFbo, viewport: [4, 6, 320, 180] } });
  observe('inframe-drawPlanToTarget');
  realSequence.push(['inframeTarget', captureRealState(gl)]);

  gl.viewport(77, 88, 222, 111);
  r.restoreRendererContextState();
  observe('restoreRendererContextState');
  realSequence.push(['restoreRendererContextState', captureRealState(gl)]);

  r.drawPlan(planA, undefined, { target: { framebuffer: offscreenFbo, viewport: [1, 2, 640, 360] } });
  observe('offscreen-inframe');
  realSequence.push(['offscreenInFrame', captureRealState(gl)]);

  r.endFrame();
  observe('after-endFrame');
  realSequence.push(['end1', captureRealState(gl)]);

  seedForeign(2);
  observe('pre-standalone-A');
  realSequence.push(['preStandaloneA', captureRealState(gl)]);
  r.drawPlan(planA);
  observe('post-standalone-A');
  realSequence.push(['postStandaloneA', captureRealState(gl)]);

  seedForeign(3);
  observe('pre-standalone-B');
  realSequence.push(['preStandaloneB', captureRealState(gl)]);
  r.drawPlan(planB);
  observe('post-standalone-B');
  realSequence.push(['postStandaloneB', captureRealState(gl)]);

  r.drawPlan(planA, undefined, { target: { framebuffer: offscreenFbo, viewport: [0, 0, 400, 300] } });
  observe('standalone-offscreen');
  realSequence.push(['standaloneOffscreen', captureRealState(gl)]);

  r.endFrame();
  observe('standalone-endFrame');
  realSequence.push(['standaloneEnd', captureRealState(gl)]);

  seedForeign(4);
  r.captureExternalGlState();
  snapshots.push(normalizeSnapshot(r._externalGlState));
  try {
    r.drawPlan(missingPlan);
  } catch (err) {
    errors.push(err && (err.code || err.message));
  }
  observe('after-throwing-standalone-drawPlan');
  realSequence.push(['throwingStandalone', captureRealState(gl)]);

  r.beginFrame({ clear: false });
  try {
    r.drawPlan(missingPlan);
  } catch (err) {
    errors.push(err && (err.code || err.message));
  }
  observe('after-throwing-inframe-drawPlan');
  r.endFrame();
  observe('after-throwing-endFrame');
  realSequence.push(['throwingInFrameEnd', captureRealState(gl)]);

  seedForeign(5);
  r.drawPlan(planB, undefined, { target: { framebuffer: offscreenFbo, viewport: [3, 3, 200, 120] } });
  observe('final-offscreen');
  realSequence.push(['finalOffscreen', captureRealState(gl)]);
  r.endFrame();
  observe('final-endFrame');
  realSequence.push(['finalEnd', captureRealState(gl)]);

  r.dispose();
  assert.ok(existsSync(MIRROR_RENDERER), 'oracle mirror module exists during comparison');
  return { hooks, realSequence, snapshots, errors, draws: gl.state.draws.length };
}

test('drawPlan/_drawPlanToTarget/beginFrame/endFrame mixed sequences match fixed-sha oracle realState and hooks (tracked + proxied GL)', () => {
  for (const options of [{ proxied: false }, { proxied: true }]) {
    const expected = runScenario(baselineModule.createWebGL2Renderer, options);
    const actual = runScenario(currentRendererModule.createWebGL2Renderer, options);
    assert.deepEqual(actual.errors, expected.errors, `errors match baseline (${JSON.stringify(options)})`);
    assert.deepEqual(actual.hooks, expected.hooks, `hook-observed GL state sequence matches baseline (${JSON.stringify(options)})`);
    assert.deepEqual(actual.realSequence, expected.realSequence, `realState sequence matches baseline (${JSON.stringify(options)})`);
    assert.deepEqual(actual.snapshots, expected.snapshots, `snapshot fields match baseline (${JSON.stringify(options)})`);
    assert.equal(actual.draws, expected.draws, 'emitted draw calls match baseline');
    assert.ok(actual.draws > 10, 'scenario emitted real AIR draws');
  }
});

test('_snapshotContextState output shape and non-aliasing contract hold on bare and fully tracked GL', () => {
  const bare = createMockGL2();
  const rBare = currentRendererModule.createWebGL2Renderer({ gl: bare, width: 640, height: 480 });
  const bareSnap = rBare._snapshotContextState();
  assert.ok(bareSnap && bareSnap.valid === true);
  assert.deepEqual(Object.keys(bareSnap), Object.keys(baselineModule.WebGL2InstancedRenderer.prototype._snapshotContextState.call({ gl: createMockGL2() })));
  assert.deepEqual(Object.keys(bareSnap.textures), ['0', '1', '2']);
  assert.deepEqual(Object.keys(bareSnap.caps).sort(), ['BLEND', 'CULL_FACE', 'DEPTH_TEST', 'SCISSOR_TEST', 'STENCIL_TEST']);
  rBare.dispose();

  const glA = createTrackedMockGL();
  const glB = createTrackedMockGL();
  const rA = currentRendererModule.createWebGL2Renderer({ gl: glA, width: 640, height: 480 });
  const rB = baselineModule.createWebGL2Renderer({ gl: glB, width: 640, height: 480 });
  try {
    for (const step of [0, 1, 2, 3]) {
      for (const gl of [glA, glB]) {
        gl.clearColor(0.1 * (step + 1), 0.2 * step, 0.3, 1);
        gl.colorMask(step % 2 === 0, step % 3 === 0, true, false);
        gl.blendColor(0.05 * step, 0.1 * step, 0.15 * step, 1);
        gl.blendFuncSeparate(gl.ONE, gl.ZERO, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      }
      const sa = rA._snapshotContextState();
      const sb = rB._snapshotContextState();
      assert.deepEqual(normalizeSnapshot(sa), normalizeSnapshot(sb), `snapshot fields match baseline at step ${step}`);
      assert.equal(sa.clearColor.length, 4);
      assert.equal(sa.blendColor.length, 4);
      assert.equal(sa.colorMask.length, 4);
    }
  } finally {
    rA.dispose();
    rB.dispose();
  }
});

test('public exports and function arities are unchanged from fixed-sha oracle', () => {
  assert.deepEqual(Object.keys(currentRendererModule).sort(), Object.keys(baselineModule).sort());
  for (const key of Object.keys(baselineModule)) {
    const value = baselineModule[key];
    if (typeof value === 'function') {
      assert.equal(currentRendererModule[key].length, value.length, `${key}.length unchanged`);
    }
  }
  for (const method of ['_snapshotContextState', '_startFrame', '_drawPlanImpl', 'drawPlan', '_drawPlanToTarget', 'beginFrame', 'endFrame']) {
    assert.equal(currentRendererModule.WebGL2InstancedRenderer.prototype[method].length, baselineModule.WebGL2InstancedRenderer.prototype[method].length, `${method}.length unchanged`);
  }
});
