import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentModule from '../../src/air-render/renderer.mjs';
import { writeRenderInstance } from '../../src/air-render/batch.mjs';
import { INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createMockGL2 } from './mock-gl.mjs';

const BASE_SHA = '08545378c8c2ad42298a8ea8341310e2301d4efe';
const WORKTREE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const RENDERER_DIR = path.join(WORKTREE_ROOT, 'src', 'air-render');
const RENDERER_FILE = path.join(RENDERER_DIR, 'renderer.mjs');

function importSourceAsDataModule(source) {
  const rewritten = source.replace(/((?:from|import)\s*['"])(\.[^'"]+)(['"])/g, (_m, pre, rel, post) => {
    const abs = path.resolve(RENDERER_DIR, rel);
    return `${pre}${pathToFileURL(abs).href}${post}`;
  });
  const url = `data:text/javascript;base64,${Buffer.from(rewritten, 'utf8').toString('base64')}`;
  return import(url);
}

const baselineSource = execFileSync('git', ['show', `${BASE_SHA}:src/air-render/renderer.mjs`], {
  cwd: WORKTREE_ROOT,
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
});
const baselineModule = await importSourceAsDataModule(baselineSource);

function createHotPathMockGL({ proxied = true } = {}) {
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
  const counts = new Map();
  let track = false;
  gl.getParameter = (pname) => {
    if (track) counts.set(pname, (counts.get(pname) || 0) + 1);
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

  const rawBindFramebuffer = gl.bindFramebuffer || ((t, fb) => { s.framebuffer = fb; });
  gl.bindFramebuffer = (target, fb) => {
    const bound = fb || null;
    if (target === gl.READ_FRAMEBUFFER) s.readFramebuffer = bound;
    else if (target === gl.DRAW_FRAMEBUFFER) s.drawFramebuffer = bound;
    else s.readFramebuffer = s.drawFramebuffer = bound;
    rawBindFramebuffer(target, bound);
  };
  gl.pixelStorei = (p, v) => { s.pixelStore[p] = v; };
  gl.depthMask = (v) => { s.depthMask = Boolean(v); };
  gl.depthFunc = (v) => { s.depthFunc = v; };
  gl.cullFace = (v) => { s.cullFaceMode = v; };
  gl.frontFace = (v) => { s.frontFace = v; };
  gl.blendColor = (r, g, b, a) => { s.blendColor = [r, g, b, a]; };
  gl.bindRenderbuffer = () => {};
  gl.deleteRenderbuffer = () => {};
  gl.deleteFramebuffer = () => {};
  gl.blendEquationSeparate = (a, b) => { s.blendEquation = a; s.blendEquationAlpha = b; };
  gl.blendEquation = (m) => { s.blendEquation = m; s.blendEquationAlpha = m; };

  let proxyState = null;
  if (proxied) {
    const origSc = gl.scissor;
    const origVp = gl.viewport;
    const st = {
      original: origSc,
      originalScissor: origSc,
      gl,
      bypass: false,
      mapping: { offsetXPx: 10, offsetYPx: 20, ratioX: 1, ratioY: 1 },
      nativeW: 960,
      nativeH: 540,
    };
    const mapSc = function (x, y, w, h) {
      if (st.bypass || s.drawFramebuffer !== null) return origSc.call(this, x, y, w, h);
      st.mapping = { offsetXPx: 10, offsetYPx: 20, ratioX: 1, ratioY: 1 };
      return origSc.call(this, x + 10, y + 20, w, h);
    };
    const mapVp = function (x, y, w, h) {
      if (st.bypass || s.drawFramebuffer !== null) return origVp.call(this, x, y, w, h);
      st.mapping = { offsetXPx: 10, offsetYPx: 20, ratioX: 1, ratioY: 1 };
      return origVp.call(this, x + 10, y + 20, w, h);
    };
    Object.defineProperty(mapSc, '__airScissorProxyState', { value: st });
    Object.defineProperty(mapVp, '__airViewportProxyState', { value: st });
    gl.scissor = mapSc;
    gl.viewport = mapVp;
    gl.__airScissorProxyState = st;
    gl.__airViewportProxyState = st;
    proxyState = st;
  }

  return {
    gl,
    proxyState,
    withBypass(fn) {
      if (!proxyState) return fn();
      const prev = proxyState.bypass;
      proxyState.bypass = true;
      try { return fn(); } finally { proxyState.bypass = prev; }
    },
    startCounting() { counts.clear(); track = true; },
    stopCounting() {
      track = false;
      return {
        total: Array.from(counts.values()).reduce((a, b) => a + b, 0),
        scissor: counts.get(gl.SCISSOR_BOX) || 0,
        viewport: counts.get(gl.VIEWPORT) || 0,
        arrayBuffer: counts.get(gl.ARRAY_BUFFER_BINDING) || 0,
        elementArrayBuffer: counts.get(gl.ELEMENT_ARRAY_BUFFER_BINDING) || 0,
      };
    },
  };
}

function handleTag(value) {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (value.__mockGlObject) return `${value.kind}#${value.id}`;
  return value;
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

function buildPlan(tag) {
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

function runScenario(createRenderer, { proxied, clocked = false }) {
  const env = createHotPathMockGL({ proxied });
  const { gl, withBypass } = env;
  let clock = 100;
  const r = createRenderer({
    gl,
    width: 960,
    height: 540,
    dpr: 1,
    ...(clocked ? { now: () => { clock += 7; return clock; } } : {}),
  });
  const planA = buildPlan(0);
  const planB = buildPlan(50);
  const offscreen = { framebuffer: { kind: 'ForeignFbo', id: 902 }, viewport: [4, 6, 320, 180] };
  const snapshots = [];
  const realSequence = [];
  const errors = [];
  const retainedSaved = [];

  const seedForeign = (variant) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, variant % 2 === 0 ? { kind: 'ForeignFbo', id: 901 } : null);
    gl.bindVertexArray(gl.createVertexArray());
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.viewport(5 + variant, 7, 640, 360);
    gl.scissor(11 + variant, 13, 300, 200);
    gl.colorMask(variant % 2 === 0, true, false, true);
    gl.clearColor(0.12, 0.22, 0.32, 0.9);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ZERO);
    if (variant % 2 === 0) gl.enable(gl.DEPTH_TEST);
    else gl.disable(gl.DEPTH_TEST);
  };

  const record = (label) => {
    realSequence.push([label, captureRealState(gl)]);
    snapshots.push(normalizeSnapshot(r._savedState));
    if (r._savedState) retainedSaved.push(r._savedState);
  };

  seedForeign(0);
  r.captureExternalGlState();
  snapshots.push(normalizeSnapshot(r._externalGlState));

  // Stand-alone drawPlans open an implicit frame via _startFrame; interleave
  // direct _snapshotContextState() calls and foreign mutations between them.
  withBypass(() => r.drawPlan(planA));
  record('standalone-1');
  const directMid = r._snapshotContextState();
  snapshots.push(normalizeSnapshot(directMid));
  withBypass(() => r.drawPlan(planB, undefined, { target: offscreen }));
  record('target-1');

  seedForeign(1);
  r.drawPlan(planA);
  record('standalone-2-after-external');
  r.drawPlan(planB);
  record('standalone-3-implicit-frame');

  // Explicit frame path with nested offscreen drawPlans and external drain brackets.
  seedForeign(2);
  withBypass(() => r.beginFrame({ clear: true, color: [0.05, 0.1, 0.15, 1] }));
  record('beginFrame');
  r.drawPlan(planA);
  record('inframe-drawPlan');
  withBypass(() => r.drawPlan(planB, undefined, { target: offscreen }));
  record('inframe-drawPlanToTarget');
  gl.scissor(77, 88, 99, 66);
  withBypass(() => r.restoreRendererContextState());
  record('restoreRendererContextState');
  withBypass(() => r.endFrame());
  record('endFrame-1');

  // Throwing stand-alone drawPlan must still restore exact entry state.
  seedForeign(3);
  try {
    r.drawPlan({ instances: planA.instances, count: 2, textures: {}, batchesInfo: [{ firstInstance: 0, count: 2 }] });
  } catch (err) {
    errors.push(err && (err.code || err.message));
  }
  record('after-throwing-standalone');
  withBypass(() => r.endFrame());
  record('standalone-endFrame');

  assert.equal(retainedSaved.length > 2, true);
  const distinctSavedCheck = retainedSaved.filter((s) => s !== retainedSaved[0]);
  for (const s of distinctSavedCheck) {
    assert.notEqual(s.viewport, retainedSaved[0].viewport, 'saved snapshot viewport arrays never alias across snapshots');
    assert.notEqual(s.scissorBox, retainedSaved[0].scissorBox, 'saved snapshot scissorBox arrays never alias across snapshots');
    assert.notEqual(s.textures, retainedSaved[0].textures, 'saved snapshot textures never alias across snapshots');
  }

  r.dispose();
  return { snapshots, realSequence, errors, keys: Object.keys(directMid) };
}

function measureStandaloneHotPath(mod, iterations = 20) {
  const env = createHotPathMockGL({ proxied: true });
  const { gl, withBypass, proxyState } = env;
  const r = mod.createWebGL2Renderer({ gl, width: 960, height: 540, dpr: 1 });
  const plan = buildPlan(0);

  // Warm up tracker seed and arm proxyBypassSeen exactly once (as boot's drain does).
  withBypass(() => r.drawPlan(plan));
  r.endFrame();
  proxyState.bypass = true;
  r._snapshotContextState();
  proxyState.bypass = false;

  let snapshotSweeps = 0;
  const origSnap = r._snapshotContextState.bind(r);
  r._snapshotContextState = () => { snapshotSweeps += 1; return origSnap(); };

  env.startCounting();
  for (let i = 0; i < iterations; i += 1) {
    // Boot wraps standalone drawPlan and endFrame in withViewportProxyBypassed.
    withBypass(() => r.drawPlan(plan));
    withBypass(() => r.endFrame());
  }
  const counts = env.stopCounting();
  r.dispose();
  return { ...counts, snapshotSweeps };
}

test('M1124 standalone drawPlan implicit-frame hot path cuts duplicate snapshot sweeps and getParameter vs fixed-sha baseline', () => {
  const base = measureStandaloneHotPath(baselineModule, 20);
  const cur = measureStandaloneHotPath(currentModule, 20);
  assert.equal(base.snapshotSweeps, 40, 'baseline takes 2 full context snapshots per stand-alone drawPlan+endFrame');
  assert.equal(cur.snapshotSweeps, 20, 'optimized path takes 1 full context snapshot per stand-alone drawPlan+endFrame');
  assert.ok(base.arrayBuffer >= 40, `baseline re-queries ARRAY_BUFFER_BINDING (${base.arrayBuffer})`);
  assert.ok(cur.arrayBuffer * 2 <= base.arrayBuffer,
    `ARRAY_BUFFER_BINDING getParameter halved: ${cur.arrayBuffer} vs baseline ${base.arrayBuffer}`);
  assert.ok(cur.elementArrayBuffer * 2 <= base.elementArrayBuffer,
    `ELEMENT_ARRAY_BUFFER_BINDING getParameter halved: ${cur.elementArrayBuffer} vs baseline ${base.elementArrayBuffer}`);
  assert.ok(cur.total < base.total, `total getParameter reduced: ${cur.total} < ${base.total}`);
  assert.ok(cur.scissor <= base.scissor && cur.viewport <= base.viewport,
    `SCISSOR_BOX/VIEWPORT queries never increase (scissor ${cur.scissor} vs ${base.scissor}, viewport ${cur.viewport} vs ${base.viewport})`);
});

test('M1124 snapshot shape/fields and restore realState deep-equal fixed-sha baseline across mixed sequences', () => {
  for (const options of [{ proxied: false }, { proxied: true }, { proxied: true, clocked: true }]) {
    const expected = runScenario(baselineModule.createWebGL2Renderer, options);
    const actual = runScenario(currentModule.createWebGL2Renderer, options);
    assert.deepEqual(actual.errors, expected.errors, `errors match baseline ${JSON.stringify(options)}`);
    assert.deepEqual(actual.keys, expected.keys, `snapshot Object.keys order/shape matches baseline ${JSON.stringify(options)}`);
    assert.deepEqual(actual.snapshots, expected.snapshots, `snapshot fields match baseline ${JSON.stringify(options)}`);
    assert.deepEqual(actual.realSequence, expected.realSequence, `GL restore sequences match baseline ${JSON.stringify(options)}`);
  }

  const bare = createMockGL2();
  const rBare = currentModule.createWebGL2Renderer({ gl: bare, width: 320, height: 200 });
  const bareCur = rBare._snapshotContextState();
  const bareBase = baselineModule.WebGL2InstancedRenderer.prototype._snapshotContextState.call({ gl: createMockGL2() });
  assert.deepEqual(Object.keys(bareCur), Object.keys(bareBase), 'bare mock snapshot keys match baseline');
  rBare.dispose();
});

test('M1124 direct _snapshotContextState stays live and never reuses the implicit-frame snapshot', () => {
  const env = createHotPathMockGL({ proxied: false });
  const { gl } = env;
  const r = currentModule.createWebGL2Renderer({ gl, width: 640, height: 480 });
  r._snapshotContextState();
  env.startCounting();
  const s1 = r._snapshotContextState();
  const c1 = env.stopCounting();
  env.startCounting();
  const s2 = r._snapshotContextState();
  const c2 = env.stopCounting();
  assert.equal(c1.arrayBuffer, 1, 'direct snapshot still queries live ARRAY_BUFFER_BINDING');
  assert.equal(c1.elementArrayBuffer, 1, 'direct snapshot still queries live ELEMENT_ARRAY_BUFFER_BINDING');
  assert.equal(c2.arrayBuffer, 1, 'second direct snapshot also queries live ARRAY_BUFFER_BINDING');
  assert.notEqual(s1, s2);
  assert.notEqual(s1.viewport, s2.viewport);

  const foreignBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, foreignBuf);
  assert.equal(r._snapshotContextState().arrayBuffer, foreignBuf, 'direct snapshot sees external ARRAY_BUFFER mutation immediately');
  r.dispose();
});

function verifyClockGuardParity(mod) {
  const env = createHotPathMockGL({ proxied: false });
  const { gl } = env;
  const clockBuf = gl.createBuffer();
  let tick = 0;
  // User-supplied now() callback runs inside _resetFrameState, i.e. AFTER
  // drawPlan's entry snapshot and BEFORE _startFrame's _savedState capture.
  // When now() binds a new ARRAY_BUFFER, a fresh _startFrame snapshot captures
  // that newer binding for _savedState (while entryState still holds pre-now).
  const r = mod.createWebGL2Renderer({
    gl,
    width: 640,
    height: 480,
    now: () => {
      tick += 1;
      if (tick > 0) gl.bindBuffer(gl.ARRAY_BUFFER, clockBuf);
      return tick;
    },
  });
  const plan = buildPlan(0);
  r.drawPlan(plan);
  // After _restoreAfterDrawPlan(entryState), endFrame's _restoreContextState
  // restores _savedState (captured after now() rebound ARRAY_BUFFER).
  r.endFrame();
  const afterArrayBuffer = gl.state.arrayBuffer;
  r.dispose();
  return { afterArrayBuffer, tick };
}

test('M1124 guard: options.now clock callback runs between snapshots and still gets a fresh _startFrame snapshot', () => {
  const base = verifyClockGuardParity(baselineModule);
  const cur = verifyClockGuardParity(currentModule);
  assert.equal(base.afterArrayBuffer.id, cur.afterArrayBuffer.id, 'endFrame restores the post-clock ARRAY_BUFFER just like baseline');
  assert.equal(cur.afterArrayBuffer.kind, 'Buffer', 'clock-bound ARRAY_BUFFER was captured into _savedState and restored');
  assert.equal(base.tick, cur.tick, 'clock callback invocation count unchanged');
});

test('M1124 mutation negative: disabling reuse or aliasing snapshots turns the hot-path verifier RED', async () => {
  const liveSrc = readFileSync(RENDERER_FILE, 'utf8');
  assert.ok(liveSrc.includes('reuse && reuse.valid ? cloneContextSnapshotForFrame(reuse) : this._snapshotContextState()'),
    'reuse site present in live renderer source');

  const verifyQueryReduction = (mod) => {
    const base = measureStandaloneHotPath(baselineModule, 10);
    const cur = measureStandaloneHotPath(mod, 10);
    assert.ok(cur.arrayBuffer * 2 <= base.arrayBuffer && cur.snapshotSweeps < base.snapshotSweeps,
      `hot-path query reduction holds (arrayBuffer ${cur.arrayBuffer} vs ${base.arrayBuffer}, sweeps ${cur.snapshotSweeps} vs ${base.snapshotSweeps})`);
  };

  const noReuseSrc = liveSrc.replace(
    'this._savedState = reuse && reuse.valid ? cloneContextSnapshotForFrame(reuse) : this._snapshotContextState();',
    'this._savedState = this._snapshotContextState();',
  );
  assert.notEqual(noReuseSrc, liveSrc, 'no-reuse mutation replaced source');
  const noReuseMod = await importSourceAsDataModule(noReuseSrc);
  assert.throws(
    () => verifyQueryReduction(noReuseMod),
    (err) => {
      assert.equal(err && err.name, 'AssertionError', `no-reuse mutant fails via AssertionError (got ${err && err.stack})`);
      assert.ok(String(err.message).includes('hot-path query reduction holds'), `no-reuse mutant fails on query reduction assertion: ${err.message}`);
      return true;
    },
    'disabling snapshot reuse makes query-count assertion RED',
  );

  const verifyNonAliasing = (mod) => {
    const env = createHotPathMockGL({ proxied: true });
    const r = mod.createWebGL2Renderer({ gl: env.gl, width: 640, height: 480 });
    let entryCaptured = null;
    const origRestore = r._restoreAfterDrawPlan.bind(r);
    r._restoreAfterDrawPlan = (entryState) => {
      entryCaptured = entryState;
      return origRestore(entryState);
    };
    r.drawPlan(buildPlan(0));
    assert.ok(entryCaptured && r._savedState, 'entry and frame snapshots captured');
    assert.notEqual(r._savedState, entryCaptured, 'frame _savedState is a distinct object from drawPlan entryState');
    assert.notEqual(r._savedState.viewport, entryCaptured.viewport, 'viewport arrays are independent');
    assert.notEqual(r._savedState.scissorBox, entryCaptured.scissorBox, 'scissorBox arrays are independent');
    assert.notEqual(r._savedState.textures, entryCaptured.textures, 'textures objects are independent');
    assert.notEqual(r._savedState.caps, entryCaptured.caps, 'caps objects are independent');
    r.dispose();
  };
  verifyNonAliasing(baselineModule);
  verifyNonAliasing(currentModule);

  const aliasSrc = liveSrc.replace('cloneContextSnapshotForFrame(reuse)', 'reuse');
  assert.notEqual(aliasSrc, liveSrc, 'aliasing mutation replaced source');
  const aliasMod = await importSourceAsDataModule(aliasSrc);
  assert.throws(
    () => verifyNonAliasing(aliasMod),
    (err) => {
      assert.equal(err && err.name, 'AssertionError', `aliasing mutant fails via AssertionError (got ${err && err.stack})`);
      assert.ok(String(err.message).includes('distinct object from drawPlan entryState'), `aliasing mutant fails on identity assertion: ${err.message}`);
      return true;
    },
    'aliasing _savedState with entryState turns non-aliasing assertion RED',
  );
});
