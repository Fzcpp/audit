import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createCompositePipeline } from '../../src/air-composite/composite-pipeline.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { GL_CONSTANTS } from './helpers.mjs';

const BASELINE_SHA = 'ea3f87a66bc56bc07e75fc797aeda3e863820555';
const SOURCE_REL = 'src/air-composite/composite-pipeline.mjs';
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PIPELINE_DIR = path.join(REPO_ROOT, 'src', 'air-composite');

const GL = Object.freeze({
  ...GL_CONSTANTS,
  READ_FRAMEBUFFER_BINDING: 0x8caa,
  DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
  VERTEX_ARRAY_BINDING: 0x85b5,
  RENDERBUFFER_BINDING: 0x8ca7,
  ACTIVE_TEXTURE: 0x84e0,
  TEXTURE_BINDING_2D: 0x8069,
  COLOR_CLEAR_VALUE: 0x0c22,
  BLEND_SRC_RGB: 0x80c9,
  BLEND_DST_RGB: 0x80ca,
  BLEND_SRC_ALPHA: 0x80cb,
  BLEND_DST_ALPHA: 0x80cd,
  BLEND_EQUATION_RGB: 0x8009,
  BLEND_EQUATION_ALPHA: 0x883d,
  FUNC_ADD: 0x8006,
  FUNC_SUBTRACT: 0x800a,
  SRC_ALPHA: 0x0302,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  ONE: 1,
  ZERO: 0,
  MAX_TEXTURE_SIZE: 0x0d33,
});

function cloneRealState(state) {
  return {
    drawFb: state.drawFb,
    readFb: state.readFb,
    viewport: state.viewport.slice(),
    scissorBox: state.scissorBox.slice(),
    prog: state.prog ? state.prog.tag : null,
    vao: state.vao ? state.vao.tag : null,
    clearColor: state.clearColor.slice(),
    blendFunc: state.blendFunc.slice(),
    blendEquation: state.blendEquation.slice(),
    activeTexture: state.activeTexture,
    texturesByUnit: Array.from(state.texturesByUnit.entries()).map(([k, v]) => [k, v ? v.tag : null]),
    caps: Object.fromEntries(Object.entries(state.caps)),
    cullFace: state.cullFace,
  };
}

function createRealGL() {
  const objs = {
    fbA: { tag: 'fbA' },
    fbB: { tag: 'fbB' },
    fbOther: { tag: 'fbOther' },
    progA: { tag: 'progA' },
    progB: { tag: 'progB' },
    vaoA: { tag: 'vaoA' },
    vaoB: { tag: 'vaoB' },
    tex0: { tag: 'tex0' },
    tex1: { tag: 'tex1' },
    tex2: { tag: 'tex2' },
  };
  const realState = {
    drawFb: objs.fbA,
    readFb: objs.fbB,
    viewport: [3, 4, 600, 450],
    scissorBox: [5, 6, 500, 400],
    prog: objs.progA,
    vao: objs.vaoA,
    clearColor: [0.1, 0.2, 0.3, 0.4],
    blendFunc: [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ZERO],
    blendEquation: [GL.FUNC_ADD, GL.FUNC_SUBTRACT],
    activeTexture: GL.TEXTURE0 + 1,
    texturesByUnit: new Map([
      [GL.TEXTURE0, objs.tex0],
      [GL.TEXTURE0 + 1, objs.tex1],
    ]),
    caps: {
      [GL.BLEND]: true,
      [GL.SCISSOR_TEST]: false,
      [GL.STENCIL_TEST]: true,
      [GL.DEPTH_TEST]: true,
      [GL.CULL_FACE]: false,
    },
    cullFace: 0x0405,
  };
  const queries = { scissorBox: 0, getParameter: 0 };
  const gl = { ...GL, FRAMEBUFFER_COMPLETE: 0x8cd5, COLOR_ATTACHMENT0: 0x8ce0, TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800, LINEAR: 0x2601, RGBA: 0x1908, UNSIGNED_BYTE: 0x1401 };
  gl.getParameter = (pname) => {
    queries.getParameter += 1;
    switch (pname) {
      case GL.FRAMEBUFFER_BINDING:
      case GL.DRAW_FRAMEBUFFER_BINDING: return realState.drawFb;
      case GL.READ_FRAMEBUFFER_BINDING: return realState.readFb;
      case GL.VIEWPORT: return realState.viewport.slice();
      case GL.SCISSOR_BOX: queries.scissorBox += 1; return realState.scissorBox.slice();
      case GL.ACTIVE_TEXTURE: return realState.activeTexture;
      case GL.TEXTURE_BINDING_2D: return realState.texturesByUnit.get(realState.activeTexture) || null;
      case GL.CURRENT_PROGRAM: return realState.prog;
      case GL.VERTEX_ARRAY_BINDING: return realState.vao;
      case GL.COLOR_CLEAR_VALUE: return realState.clearColor.slice();
      case GL.BLEND_SRC_RGB: return realState.blendFunc[0];
      case GL.BLEND_DST_RGB: return realState.blendFunc[1];
      case GL.BLEND_SRC_ALPHA: return realState.blendFunc[2];
      case GL.BLEND_DST_ALPHA: return realState.blendFunc[3];
      case GL.BLEND_EQUATION_RGB: return realState.blendEquation[0];
      case GL.BLEND_EQUATION_ALPHA: return realState.blendEquation[1];
      case GL.MAX_TEXTURE_SIZE: return 4096;
      default: return 0;
    }
  };
  gl.isEnabled = (cap) => Boolean(realState.caps[cap]);
  gl.bindFramebuffer = (target, fb) => {
    const v = fb || null;
    if (target === GL.FRAMEBUFFER) { realState.drawFb = v; realState.readFb = v; }
    else if (target === GL.DRAW_FRAMEBUFFER) realState.drawFb = v;
    else if (target === GL.READ_FRAMEBUFFER) realState.readFb = v;
  };
  gl.viewport = (x, y, w, h) => { realState.viewport = [x, y, w, h]; };
  gl.scissor = (x, y, w, h) => { realState.scissorBox = [x, y, w, h]; };
  gl.useProgram = (p) => { realState.prog = p || null; };
  gl.bindVertexArray = (v) => { realState.vao = v || null; };
  gl.clearColor = (r, g, b, a) => { realState.clearColor = [r, g, b, a]; };
  gl.blendFunc = (s, d) => { realState.blendFunc = [s, d, s, d]; };
  gl.blendFuncSeparate = (sr, dr, sa, da) => { realState.blendFunc = [sr, dr, sa, da]; };
  gl.blendEquation = (m) => { realState.blendEquation = [m, m]; };
  gl.blendEquationSeparate = (m, a) => { realState.blendEquation = [m, a]; };
  gl.enable = (cap) => { realState.caps[cap] = true; };
  gl.disable = (cap) => { realState.caps[cap] = false; };
  gl.activeTexture = (u) => {
    realState.activeTexture = u;
    if (!realState.texturesByUnit.has(u)) realState.texturesByUnit.set(u, null);
  };
  gl.bindTexture = (target, tex) => {
    if (target === GL.TEXTURE_2D) realState.texturesByUnit.set(realState.activeTexture, tex || null);
  };
  gl.deleteFramebuffer = (fb) => {
    if (realState.drawFb === fb) realState.drawFb = null;
    if (realState.readFb === fb) realState.readFb = null;
  };
  gl.deleteTexture = (tex) => {
    for (const [k, v] of realState.texturesByUnit) if (v === tex) realState.texturesByUnit.set(k, null);
  };
  gl.deleteVertexArray = (v) => { if (realState.vao === v) realState.vao = null; };
  gl.pixelStorei = () => {};
  gl.depthMask = () => {};
  gl.depthFunc = () => {};
  gl.cullFace = (m) => { realState.cullFace = m; };
  gl.frontFace = () => {};
  gl.colorMask = () => {};
  gl.blendColor = () => {};
  gl.clear = () => {};
  gl.flush = () => {};
  gl.copyTexSubImage2D = () => {};
  gl.blitFramebuffer = () => {};
  gl.drawArrays = () => {};
  gl.drawElements = () => {};
  gl.drawArraysInstanced = () => {};
  gl.bindRenderbuffer = () => {};
  gl.viewportCalls = 0;
  const origViewport = gl.viewport;
  gl.viewport = (x, y, w, h) => { gl.viewportCalls += 1; origViewport(x, y, w, h); };

  return { gl, realState, objs, queries };
}

async function loadBaselineCreate() {
  const source = execFileSync('git', ['show', `${BASELINE_SHA}:${SOURCE_REL}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const rebased = source.replace(/from '(\.[^']+)'/g, (_m, rel) => {
    const abs = path.resolve(PIPELINE_DIR, rel);
    return `from '${pathToFileURL(abs).href}'`;
  });
  const mirrorRoot = path.join(REPO_ROOT, 'out', `m1074-baseline-${process.pid}-${Date.now()}`);
  const file = path.join(mirrorRoot, 'src', 'air-composite', 'composite-pipeline.mjs');
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, rebased, 'utf8');
    const mod = await import(pathToFileURL(file).href);
    return mod.createCompositePipeline;
  } finally {
    rmSync(mirrorRoot, { recursive: true, force: true });
  }
}

function backdropItem(id, blur = 4) {
  return {
    kind: RENDER_KIND.BACKDROP_BLUR,
    role: 'backdrop-blur',
    nodeId: id,
    bounds: [20 + id, 30, 80, 50],
    rect: [20 + id, 30, 80, 50],
    radius: [6, 6, 6, 6],
    blur,
    opacity: 1,
  };
}

function makeFakePool(env) {
  let counter = 0;
  const live = new Set();
  return {
    acquire() {
      counter += 1;
      const fb = { tag: `pool-fb-${counter}` };
      const tex = { tag: `pool-tex-${counter}` };
      live.add(fb);
      return { framebuffer: fb, texture: tex, width: 640, height: 480 };
    },
    release(handle) {
      if (handle && handle.framebuffer) live.delete(handle.framebuffer);
    },
    getStats() { return { inUse: live.size }; },
  };
}

function filterItem(id) {
  return {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: id,
    bounds: [40, 50, 80, 60],
    rect: [40, 50, 80, 60],
    radius: [4, 4, 4, 4],
    blur: 0,
    opacity: 1,
    filter: { blur: 0, steps: [{ type: 'brightness', amount: 1.2 }] },
  };
}

function groupPlan() {
  const box = (id, rect) => ({ kind: RENDER_KIND.BOX, role: 'background', nodeId: id, rect, color: [1, 0, 0, 1] });
  const open = { kind: RENDER_KIND.LAYER_QUAD, role: 'group-open', nodeId: 90, groupBoundary: 'open', groupId: 0, blendMode: 'normal', opacity: 0.8, rect: [10, 10, 100, 100] };
  const close = { kind: RENDER_KIND.LAYER_QUAD, role: 'group-close', nodeId: 91, groupBoundary: 'close', groupId: 0, blendMode: 'normal', opacity: 0.8, rect: [10, 10, 100, 100] };
  const items = [open, box(92, [15, 15, 30, 30]), close];
  return {
    items,
    groups: [{ groupId: 0, nodeId: 90, openItemIndex: 0, closeItemIndex: 2, itemStart: 1, itemEnd: 2, bounds: [10, 10, 100, 100], opacity: 0.8, blendMode: 'normal', mixBlendMode: 'normal', isolated: true }],
    viewport: { width: 640, height: 480, dpr: 1 },
  };
}

function runTenSegmentSequence(createPipeline, isBaseline = false) {
  const env = createRealGL();
  const { gl, realState, objs, queries } = env;
  const hookLog = [];
  const outcomes = [];
  const throwSegs = new Set([3, 7]);

  const blur = (opts) => {
    gl.viewport(70, 80, 90, 100);
    gl.scissor(71, 81, 80, 90);
    gl.useProgram(objs.progB);
    gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, objs.fbOther);
    return { passCount: 1, drawCalls: 1, blurPx: (opts && opts.blurPx) || 0 };
  };

  const layers = [
    {
      name: 'before-probe',
      phase: 'before-blur',
      run(ctx) {
        hookLog.push({ phase: 'before-blur', state: cloneRealState(realState) });
        ctx.gl.viewport(11, 12, 300, 200);
        ctx.gl.scissor(13, 14, 150, 120);
        ctx.gl.useProgram(objs.progB);
        ctx.gl.activeTexture(GL.TEXTURE0 + 3);
        ctx.gl.bindTexture(GL.TEXTURE_2D, objs.tex2);
      },
    },
    {
      name: 'present-probe',
      phase: 'present',
      run(ctx) {
        hookLog.push({ phase: 'present', state: cloneRealState(realState) });
        if (ctx.ctx && throwSegs.has(ctx.ctx.segmentIndex)) {
          throw new Error(`segment-${ctx.ctx.segmentIndex}-boom`);
        }
      },
    },
  ];

  const pool = makeFakePool(env);
  const pipeline = createPipeline({
    gl,
    fboPool: pool,
    blur,
    layers,
    viewport: { width: 640, height: 480, dpr: 1 },
  });

  // Seed tracker once with initial state, then measure the 10-segment sequence.
  pipeline.composite({
    viewport: { width: 640, height: 480, dpr: 1 },
    plan: { items: [] },
    segmentIndex: -1,
  });
  hookLog.length = 0;

  const kinds = ['blur', 'group', 'blur', 'filter', 'group', 'blur', 'group', 'blur', 'filter', 'group'];
  for (let seg = 0; seg < 10; seg += 1) {
    const kind = kinds[seg];
    const item = backdropItem(100 + seg, 2 + (seg % 3));
    const fItem = filterItem(200 + seg);
    const baseCtx = {
      viewport: { width: 640, height: 480, dpr: 1 },
      timestamp: 1000 + seg,
      segmentIndex: seg,
      phase: 'segment',
      backdropItems: kind === 'blur' ? [item] : [],
      filterItems: kind === 'filter' ? [fItem] : [],
    };

    // Simulate host painting between segments (runtime draws between segments).
    gl.bindFramebuffer(GL.FRAMEBUFFER, objs.fbOther);
    gl.viewport(30 + seg, 40, 500, 380);
    gl.scissor(31 + seg, 41, 400, 300);
    const preSegState = cloneRealState(realState);

    if (kind === 'group') {
      const gp = groupPlan();
      let res;
      try {
        res = pipeline.applyGroups({
          plan: gp,
          groups: gp.groups,
          viewport: gp.viewport,
          segmentIndex: seg,
          drawGroupContent(info) {
            hookLog.push({ phase: 'drawGroupContent', seg, state: cloneRealState(realState) });
            info.renderer = null;
            if (throwSegs.has(seg)) throw new Error(`segment-${seg}-boom`);
            gl.viewport(50, 60, 70, 80);
            gl.scissor(51, 61, 62, 63);
            gl.useProgram(objs.progB);
            gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, objs.fbA);
          },
        });
      } catch (err) {
        res = { ok: false, code: err.code || 'THROWN' };
      }
      outcomes.push({ kind, ok: Boolean(res.ok), noop: Boolean(res.noop), code: res.code || null });
      assert.deepEqual(cloneRealState(realState), preSegState, `segment ${seg} applyGroups restores entry state`);
    } else {
      const ctx = {
        ...baseCtx,
        plan: { viewport: baseCtx.viewport, items: kind === 'filter' ? [fItem] : [item] },
      };
      let res;
      try {
        const snap = pipeline.snapshot(ctx);
        if (snap && typeof snap.present === 'function') {
          hookLog.push({ phase: 'after-snapshot', seg, state: cloneRealState(realState) });
          res = snap.present(ctx);
          if (isBaseline) snap.release();
        } else {
          res = pipeline.composite(ctx);
        }
      } catch (err) {
        res = { ok: false, code: err.code || 'THROWN' };
      }
      outcomes.push({ kind, ok: Boolean(res && res.ok), noop: Boolean(res && res.noop), code: (res && res.code) || null });
      assert.deepEqual(cloneRealState(realState), preSegState, `segment ${seg} snapshot/present restores entry state`);
    }
  }

  const finalState = cloneRealState(realState);
  pipeline.dispose();
  return { finalState, hookLog, outcomes, queries };
}

test('M1074 ten mixed blur/filter/group segments with throws restore realState and hook-observed states identically to pinned baseline', async () => {
  const baselineCreate = await loadBaselineCreate();
  const base = runTenSegmentSequence(baselineCreate, true);
  const cur = runTenSegmentSequence(createCompositePipeline);

  assert.equal(base.hookLog.length > 0, true);
  assert.deepEqual(cur.finalState, base.finalState, 'final realState deepStrictEqual baseline');
  assert.deepEqual(cur.hookLog, base.hookLog, 'hook-observed GL state sequence deepStrictEqual baseline');
  assert.deepEqual(cur.outcomes, base.outcomes, 'per-segment success/failure outcomes match baseline');
  assert.ok(cur.outcomes.some((o) => o.ok === false), 'middle-segment throws exercised catch/finally');
});

test('M1074 single-segment snapshot handle is single-shot: second present fails closed without extra snapshotGLState query', async () => {
  const env = createRealGL();
  const pipeline = createCompositePipeline({
    gl: env.gl,
    fboPool: makeFakePool(env),
    blur: () => ({ passCount: 1, drawCalls: 1 }),
    viewport: { width: 640, height: 480, dpr: 1 },
  });
  const item = backdropItem(7, 3);
  const ctx = {
    viewport: { width: 640, height: 480, dpr: 1 },
    phase: 'segment',
    plan: { items: [item] },
    backdropItems: [item],
  };
  assert.throws(
    () => {
      const s = pipeline.snapshot(ctx);
      try {
        s.present(ctx, { throwOnError: false });
      } finally {
        s.release();
      }
    },
    (err) => err.code === 'ERR_AIR_COMPOSITE_PIPELINE_INVALID_OPTIONS' && err.name === 'CompositePipelineError',
  );
  const before = cloneRealState(env.realState);
  const snap = pipeline.snapshot(ctx);
  assert.ok(snap && typeof snap.present === 'function');
  const first = snap.present(ctx);
  assert.equal(first.ok, true);
  const qAfterFirst = env.queries.scissorBox;
  assert.throws(
    () => snap.present(ctx),
    (err) => err.name === 'CompositePipelineError' && err.code === 'ERR_AIR_COMPOSITE_PIPELINE_FAILED' && /already presented/.test(err.message),
  );
  assert.equal(env.queries.scissorBox, qAfterFirst, 'rejected second present issues zero snapshot scissor queries');
  assert.deepEqual(cloneRealState(env.realState), before, 'entry GL state preserved');
  pipeline.dispose();
});
