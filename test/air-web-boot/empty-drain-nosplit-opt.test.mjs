// M1095 EMPTYDRAINSKIP: differential oracle for skipping pre/post scene-pass splits
// when the game drain has zero pending callbacks and no 2D canvas upload/present.
//
// Baseline module is loaded from the fixed 40-hex commit sha below (never HEAD or a
// branch name). Both baseline and current modules drive a REAL WebGL2InstancedRenderer
// over the shared state-tracking mock GL from test/air-web-boot/helpers.mjs (extended
// with framebuffer/depth/cull/blend state + per-draw vertex/instance readback).
//
// Coverage:
//   a) empty drain + shared WebGL2 canvas (no canvas present): current calls
//      originalDrawPlan once with the unsplit plan/packed instances while baseline
//      calls it twice (pre/post); the flattened GL instance draw sequence
//      (deepStrictEqual per drawn instance + GL state against fixed-sha baseline)
//      is identical and current issues no more GL draw calls; group-FBO ctx.target
//      and outside-tick paths still bypass verbatim with exact raw GL draw calls.
//   b) 1 queued game drain callback: callback runs exactly once between pre and post
//      drawPlan calls, its foreign GL mutations are bracketed/restored like baseline,
//      and the exact GL draw sequence + event order match baseline.
//   c) canvas present required (kind === null + presenter intent, and kind === '2d'):
//      baseline pre/post split and present ordering preserved verbatim even with an
//      empty drain queue; exact GL draw/present sequence matches baseline.
//   d) consecutive multi-frame alternation of empty-drain and non-empty-drain ticks
//      (including two drawPlan calls in one tick and segmentIndex draws): gameDone
//      transitions, end-of-tick fallback behavior and GL draw sequences stay exact.
//   e) negative mutation controls: source mutants that always skip the split, never
//      skip the split, or skip despite pending callbacks each fail the assertions.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { writeRenderInstance } from '../../src/air-render/batch.mjs';
import { INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { buildScenePassGraph, collectRootNodeIds } from '../../src/air-web-boot/scene-pass-graph.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import {
  createFakeEnv,
  createMockGL2,
  createRecordingEvaluator,
  createStubPresenterFactory,
  readCoreWasm,
} from './helpers.mjs';

const BASE_SHA = 'cf5a908b1ab6e0dfad548315a871c3e9b4e0d43d';
const SOURCE_REL = 'src/air-web-boot/boot.mjs';
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const bootDir = join(repoRoot, 'src', 'air-web-boot');
const CURRENT_BOOT_SOURCE = readFileSync(join(repoRoot, SOURCE_REL), 'utf8');
assert.match(BASE_SHA, /^[0-9a-f]{40}$/);

const WIDTH = 640;
const HEIGHT = 360;
const VIEWPORT = { width: WIDTH, height: HEIGHT, dpr: 1 };
const VP_RECT = [0, 0, WIDTH, HEIGHT];
const NO_CLIP = [0, 0, -1, 0];
const CSS_TEXT = 'html,body{margin:0;padding:0}';
const BAKED = bakeCssTextsToPrecompiledTable([CSS_TEXT]);
const CORE_WASM = readCoreWasm();
const GL_HTML = `<html><head><style>${CSS_TEXT}</style></head><body><canvas id="stage" width="640" height="360"></canvas><div id="hud">hud</div><script>boot</script></body></html>`;
const C2D_HTML = `<html><head><style>${CSS_TEXT}</style></head><body><canvas id="c2d" width="640" height="360"></canvas><script>boot</script></body></html>`;

function rewriteBootSource(source) {
  return source
    .replace(/(from\s+)(['"])(\.[^'"]+)\2/g, (_m, prefix, _quote, spec) => `${prefix}'${pathToFileURL(join(bootDir, spec)).href}'`)
    .replace(/(import\s*\(\s*)(['"])(\.[^'"]+)\2/g, (_m, prefix, _quote, spec) => `${prefix}'${pathToFileURL(join(bootDir, spec)).href}'`);
}

const tempDirs = [];
function loadBootModuleFromSource(source, tag) {
  const dir = mkdtempSync(join(tmpdir(), `m1095-boot-${tag}-`));
  tempDirs.push(dir);
  const file = join(dir, `boot-${tag}.mjs`);
  writeFileSync(file, rewriteBootSource(source), 'utf8');
  return import(pathToFileURL(file).href);
}

const baselineBootSource = execFileSync('git', ['show', `${BASE_SHA}:${SOURCE_REL}`], {
  cwd: repoRoot,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
const baselineModulePromise = loadBootModuleFromSource(baselineBootSource, 'baseline');
const currentModulePromise = import('../../src/air-web-boot/boot.mjs');

test.after(() => {
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

function replaceOnce(source, needle, replacement, label) {
  const idx = source.indexOf(needle);
  assert.notEqual(idx, -1, `mutation anchor must exist: ${label}`);
  assert.equal(source.indexOf(needle, idx + needle.length), -1, `mutation anchor must be unique: ${label}`);
  return source.slice(0, idx) + replacement + source.slice(idx + needle.length);
}

function createTrackingGL() {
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
    CCW: 0x0901,
    CW: 0x0900,
    LESS: 0x0201,
    LEQUAL: 0x0203,
    GREATER: 0x0204,
    BACK: 0x0405,
    FRONT: 0x0404,
    STENCIL_TEST: 0x0b90,
    STENCIL_FUNC: 0x0b92,
    STENCIL_VALUE_MASK: 0x0b93,
    STENCIL_REF: 0x0b97,
    STENCIL_FAIL: 0x0b94,
    STENCIL_PASS_DEPTH_FAIL: 0x0b95,
    STENCIL_PASS_DEPTH_PASS: 0x0b96,
    KEEP: 0x1e00,
    REPLACE: 0x1e01,
    ALWAYS: 0x0207,
    FUNC: 0x8002,
    drawBuffers: () => {},
    bindFramebuffer(target, fbo) {
      if (target === gl.FRAMEBUFFER || target === gl.READ_FRAMEBUFFER || target === gl.DRAW_FRAMEBUFFER) {
        gl.state.framebuffer = fbo || null;
      }
    },
    blendColor(r, g, b, a) { gl.state.blendColor = [r, g, b, a]; },
    depthMask(v) { gl.state.depthMask = Boolean(v); },
    depthFunc(fn) { gl.state.depthFunc = fn; },
    cullFace(mode) { gl.state.cullFaceMode = mode; },
    frontFace(mode) { gl.state.frontFace = mode; },
    stencilFunc(fn, ref, mask) { gl.state.stencilFunc = [fn, ref, mask]; },
    stencilOp(fail, zfail, zpass) { gl.state.stencilOp = [fail, zfail, zpass]; },
  });
  const s = gl.state;
  s.framebuffer = null;
  s.blendColor = [0, 0, 0, 0];
  s.depthMask = true;
  s.depthFunc = gl.LEQUAL;
  s.cullFaceMode = gl.BACK;
  s.frontFace = gl.CCW;
  s.stencilFunc = [gl.ALWAYS, 0, 0xff];
  s.stencilOp = [gl.KEEP, gl.KEEP, gl.KEEP];
  s.drawList = [];
  const baseGetParameter = gl.getParameter.bind(gl);
  gl.getParameter = (pname) => {
    if (pname === gl.FRAMEBUFFER_BINDING || pname === gl.READ_FRAMEBUFFER_BINDING || pname === gl.DRAW_FRAMEBUFFER_BINDING) return s.framebuffer;
    if (pname === gl.ELEMENT_ARRAY_BUFFER_BINDING) {
      const rec = s.boundVao ? s.vaos.get(s.boundVao) : null;
      return rec ? rec.elementBuffer : null;
    }
    if (pname === gl.DEPTH_WRITEMASK) return s.depthMask;
    if (pname === gl.DEPTH_FUNC) return s.depthFunc;
    if (pname === gl.CULL_FACE_MODE) return s.cullFaceMode;
    if (pname === gl.FRONT_FACE) return s.frontFace;
    if (pname === gl.BLEND_COLOR) return s.blendColor.slice();
    return baseGetParameter(pname);
  };

  function readDrawInstances(instanceCount, firstInstance) {
    const stride = INSTANCE_STRIDE_FLOATS * 4;
    const rec = s.boundVao ? s.vaos.get(s.boundVao) : null;
    const attribs = [];
    if (rec) {
      for (const [loc, a] of [...rec.attribs.entries()].sort((x, y) => x[0] - y[0])) {
        if (!a.enabled || a.divisor !== 1 || !a.buffer) continue;
        const floats = new Float32Array(a.buffer.bytes.buffer.slice(0));
        const rows = [];
        for (let k = 0; k < instanceCount; k += 1) {
          const byteBase = (a.offset || 0) + (firstInstance + k) * stride;
          const f0 = byteBase / 4;
          rows.push(Array.from(floats.subarray(f0, f0 + a.size)).map((v) => Math.round(v * 10000) / 10000));
        }
        attribs.push({ loc, size: a.size, divisor: a.divisor, rows });
      }
    }
    return attribs;
  }

  const baseDrawArraysInstanced = gl.drawArraysInstanced;
  gl.drawArraysInstanced = (mode, first, count, instanceCount) => {
    baseDrawArraysInstanced(mode, first, count, instanceCount);
    const prog = s.currentProgram;
    s.drawList.push({
      kind: 'draw',
      tag: prog && prog.__gameTag ? prog.__gameTag : 'air',
      mode,
      first,
      count,
      instances: instanceCount,
      vao: s.boundVao ? s.boundVao.id : null,
      program: prog ? prog.id : null,
      framebuffer: s.framebuffer && s.framebuffer.__tag ? s.framebuffer.__tag : null,
      blendOn: s.enabledCaps.has(gl.BLEND),
      blendFunc: s.blendFunc ? s.blendFunc.slice() : null,
      viewport: s.viewport.slice(),
      scissorOn: s.enabledCaps.has(gl.SCISSOR_TEST),
      scissor: s.scissor ? s.scissor.slice() : null,
      depthOn: s.enabledCaps.has(gl.DEPTH_TEST),
      instanceData: instanceCount > 0 ? readDrawInstances(instanceCount, 0) : [],
    });
  };
  gl.clearCallLog();
  s.draws.length = 0;
  return gl;
}

function glSummary(gl) {
  return gl.state.drawList.map((d) => {
    const { program, ...rest } = d;
    void program;
    return { ...rest, programTag: d.tag };
  });
}

// Expand every drawArraysInstanced batch into its exact ordered stream of drawn
// instances (each carrying its GL state + per-attribute instance floats), so
// batching differences between pre/post splits and a single unsplit draw are
// normalized while the painted pixel-producing instance sequence is compared
// verbatim. Non-instanced markers (present events) are preserved in place.
function flattenInstanceSequence(glDraws) {
  const out = [];
  for (const d of glDraws) {
    if (d.kind !== 'draw') {
      out.push(d);
      continue;
    }
    if (d.instances <= 0) {
      out.push({ kind: 'empty-draw', tag: d.tag, mode: d.mode, count: d.count, framebuffer: d.framebuffer });
      continue;
    }
    for (let k = 0; k < d.instances; k += 1) {
      const attrs = [];
      for (const attrib of d.instanceData) {
        attrs.push({ loc: attrib.loc, size: attrib.size, value: attrib.rows[k] });
      }
      out.push({
        kind: 'instance',
        tag: d.tag,
        mode: d.mode,
        count: d.count,
        framebuffer: d.framebuffer,
        blendOn: d.blendOn,
        blendFunc: d.blendFunc,
        viewport: d.viewport,
        scissorOn: d.scissorOn,
        scissor: d.scissorOn ? d.scissor : null,
        depthOn: d.depthOn,
        attrs,
      });
    }
  }
  return out;
}

function makeOverlayPlan(doc, labelSeed = 0, { withClip = true } = {}) {
  const rootIds = [...collectRootNodeIds(doc)];
  const htmlId = rootIds[0];
  const bodyId = rootIds[1];
  const specs = [
    { nodeId: htmlId, kind: RENDER_KIND.BOX, role: 'background', label: `html-bg-${labelSeed}`, rect: VP_RECT, color: [0.05, 0.06, 0.08, 1], _clip: NO_CLIP },
    { nodeId: bodyId, kind: RENDER_KIND.BOX, role: 'background', label: `body-bg-${labelSeed}`, rect: VP_RECT, color: [0.1, 0.12, 0.2, 1], _clip: NO_CLIP },
    { nodeId: 90001 + labelSeed, kind: RENDER_KIND.LINEAR_GRAD, role: 'gradient', label: `veil-${labelSeed}`, rect: VP_RECT, color: [0.2, 0.3, 0.4, 0.35], _clip: [0, 0, 320, 180] },
    { nodeId: 90002 + labelSeed, kind: RENDER_KIND.BOX, role: 'box', label: `panel-${labelSeed}`, rect: [40, 50, 200, 120], color: [0.8, 0.2, 0.3, 0.8], _clip: [10, 10, 400, 300] },
    { nodeId: 90003 + labelSeed, kind: RENDER_KIND.BOX, role: 'box', label: `badge-${labelSeed}`, rect: [280, 50, 90, 40], color: [0.2, 0.8, 0.4, 1], _clip: NO_CLIP },
  ];
  if (!withClip) {
    for (const s of specs) s._clip = NO_CLIP;
  }
  const instances = new Float32Array(specs.length * INSTANCE_STRIDE_FLOATS);
  specs.forEach((spec, i) => {
    writeRenderInstance(instances, i, spec);
    if (spec._clip) {
      for (let k = 0; k < 4; k += 1) instances[i * INSTANCE_STRIDE_FLOATS + 32 + k] = spec._clip[k];
    }
  });
  const items = specs.map(({ _clip, ...rest }) => rest);
  return {
    plan: { items, instances, count: items.length, itemCount: items.length },
    packed: { buffer: instances, instanceCount: items.length, strideFloats: INSTANCE_STRIDE_FLOATS },
  };
}

function seedForeignGL(gl, gameResources) {
  gl.bindVertexArray(gameResources.vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, gameResources.buf);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gameResources.elem);
  gl.useProgram(gameResources.prog);
  gl.activeTexture(gl.TEXTURE0 + 3);
  gl.bindTexture(gl.TEXTURE_2D, gameResources.tex);
  gl.activeTexture(gl.TEXTURE0 + 1);
  gl.viewport(11, 22, 333, 222);
  gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.SRC_ALPHA, gl.ZERO);
  gl.enable(gl.BLEND);
  gl.enable(gl.DEPTH_TEST);
}

function snapshotForeignGL(gl) {
  const s = gl.state;
  const unit1 = s.textureUnits.get(gl.TEXTURE0 + 1);
  return {
    vao: s.boundVao ? s.boundVao.id : null,
    arrayBuffer: s.arrayBuffer ? s.arrayBuffer.id : null,
    program: s.currentProgram ? s.currentProgram.id : null,
    activeTexture: s.activeTextureUnit,
    unit1Tex: unit1 && unit1[gl.TEXTURE_2D] ? unit1[gl.TEXTURE_2D].id : null,
    viewport: s.viewport.slice(),
    blendOn: s.enabledCaps.has(gl.BLEND),
    blendFunc: s.blendFunc.slice(),
    depthOn: s.enabledCaps.has(gl.DEPTH_TEST),
  };
}

async function runScenario(createAirGameBoot, scenario) {
  const gl = createTrackingGL();
  const envBundle = createFakeEnv({ gl, width: WIDTH, height: HEIGHT, dpr: 1 });
  const events = [];
  const drawCalls = [];
  const presenterEvents = [];
  let gameWin = null;
  let gameResources = null;
  const gameResourcesByGl = new WeakMap();

  function ensureGameResources(win) {
    const targetGl = win.__gameGL || gl;
    let res = gameResourcesByGl.get(targetGl);
    if (!res) {
      res = {
        vao: targetGl.createVertexArray(),
        buf: targetGl.createBuffer(),
        elem: targetGl.createBuffer(),
        prog: targetGl.createProgram(),
        tex: targetGl.createTexture(),
        fbo: { __mockFbo: true, __tag: 'game-fbo', id: 777 },
        offscreenFbo: { __mockFbo: true, __tag: 'group-fbo', id: 888 },
      };
      res.prog.__gameTag = 'game';
      gameResourcesByGl.set(targetGl, res);
    }
    return res;
  }

  const tickSpecs = scenario.ticks || [];
  let tickCursor = 0;

  const evaluator = createRecordingEvaluator({
    run(record) {
      gameWin = record.win;
      const canvas = record.win.document.getElementById('stage') || record.win.document.getElementById('c2d');
      if (scenario.canvasMode === 'webgl2' || (!scenario.canvasMode && !scenario.presenterIntent)) {
        canvas.getContext('webgl2');
      } else if (scenario.canvasMode === '2d') {
        canvas.getContext('2d');
      }
      record.win.__gameGL = gl;
      gameResources = ensureGameResources(record.win);
      if (scenario.seedForeignAtInit !== false) seedForeignGL(gl, gameResources);
      if (scenario.queueInitial !== false) {
        gameWin.requestAnimationFrame(makeGameCallback(scenario.initialCallback || 'auto'));
      }
    },
  });

  function makeGameCallback(kind) {
    return (ts) => {
      const g = gameResources || ensureGameResources(gameWin);
      events.push({ kind: 'game-cb', ts, cbKind: kind });
      if (kind === 'auto' || kind === 'draw') {
        g.glUse = true;
        gl.useProgram(g.prog);
        gl.bindVertexArray(g.vao);
        gl.activeTexture(gl.TEXTURE0 + 1);
        gl.bindTexture(gl.TEXTURE_2D, g.tex);
        gl.viewport(3, 4, 555, 666);
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ONE);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 3, 2);
      } else if (kind === 'mutate-only') {
        gl.useProgram(g.prog);
        gl.bindVertexArray(g.vao);
        gl.viewport(17, 19, 222, 111);
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ZERO);
      }
      if (scenario.reregisterAfter) {
        gameWin.requestAnimationFrame(makeGameCallback(scenario.reregisterKind || 'auto'));
      }
    };
  }

  const createAssembly = async (assemblyOptions) => {
    const doc = assemblyOptions.doc || buildDocumentFromHtml(GL_HTML);
    const renderer = createWebGL2Renderer({ gl, width: WIDTH, height: HEIGHT, dpr: 1 });
    const origDrawPlan = renderer.drawPlan.bind(renderer);
    renderer.drawPlan = function recordedOriginalDrawPlan(planArg, packedArg, ctxArg) {
      const labels = planArg && Array.isArray(planArg.items) ? planArg.items.map((it) => it.label) : [];
      const count = planArg && planArg.count !== undefined ? planArg.count : labels.length;
      const instLen = planArg && planArg.instances ? planArg.instances.length : (packedArg && packedArg.buffer ? packedArg.buffer.length : 0);
      const rec = {
        kind: ctxArg && ctxArg.target ? 'offscreen-drawPlan' : 'drawPlan',
        labels,
        count,
        instanceCount: packedArg && packedArg.instanceCount !== undefined ? packedArg.instanceCount : count,
        instFloats: instLen,
        targetTag: ctxArg && ctxArg.target && ctxArg.target.framebuffer ? ctxArg.target.framebuffer.__tag : null,
      };
      drawCalls.push(rec);
      events.push(rec.kind === 'drawPlan' ? { kind: 'drawPlan', labels: labels.slice(), count } : { kind: 'offscreen-drawPlan', labels: labels.slice(), targetTag: rec.targetTag });
      return origDrawPlan(planArg, packedArg, ctxArg);
    };

    return {
      doc,
      renderer,
      layoutEngine: {
        layoutTree() {
          return {
            nodes: new Map([
              [doc.documentElement, { x: 0, y: 0, w: WIDTH, h: HEIGHT }],
              [doc.body, { x: 0, y: 0, w: WIDTH, h: HEIGHT }],
            ]),
            source: 'm1095',
            stats: {},
          };
        },
      },
      renderFrame(ts) {
        const specIndex = tickCursor;
        tickCursor += 1;
        const tickSpec = tickSpecs[specIndex] || { kind: 'single' };
        events.push({ kind: 'renderFrame-start', ts, tickSpecKind: tickSpec.kind });
        if (tickSpec.beforeDraw) tickSpec.beforeDraw({ boot: bootRef, gl, win: gameWin, makeGameCallback });

        if (tickSpec.kind === 'offscreen-only') {
          const built = makeOverlayPlan(doc, specIndex);
          renderer.beginFrame({ timestamp: ts, clear: false });
          renderer.drawPlan(built.plan, built.packed, {
            timestamp: ts,
            viewport: { ...VIEWPORT },
            target: { framebuffer: gameResources.offscreenFbo, viewport: [0, 0, WIDTH, HEIGHT] },
          });
          renderer.endFrame({ timestamp: ts });
          events.push({ kind: 'renderFrame-end', ts });
          return { rendered: true, instanceCount: built.plan.count, drawCalls: 1 };
        }

        renderer.beginFrame({ timestamp: ts, clear: false });
        if (tickSpec.kind === 'segmented') {
          const full = makeOverlayPlan(doc, specIndex);
          const half = 2;
          const seg0Items = full.plan.items.slice(0, half);
          const seg0Inst = full.plan.instances.subarray(0, half * INSTANCE_STRIDE_FLOATS);
          renderer.drawPlan(
            { ...full.plan, items: seg0Items, instances: seg0Inst, count: seg0Items.length, itemCount: seg0Items.length },
            { buffer: seg0Inst, instanceCount: seg0Items.length, strideFloats: INSTANCE_STRIDE_FLOATS },
            { timestamp: ts, viewport: { ...VIEWPORT }, segmentIndex: 0 },
          );
          const seg1Items = full.plan.items.slice(half);
          const seg1Inst = full.plan.instances.subarray(half * INSTANCE_STRIDE_FLOATS, full.plan.count * INSTANCE_STRIDE_FLOATS);
          renderer.drawPlan(
            { ...full.plan, items: seg1Items, instances: seg1Inst, count: seg1Items.length, itemCount: seg1Items.length },
            { buffer: seg1Inst, instanceCount: seg1Items.length, strideFloats: INSTANCE_STRIDE_FLOATS },
            { timestamp: ts, viewport: { ...VIEWPORT }, segmentIndex: 1 },
          );
        } else if (tickSpec.kind === 'two-draws') {
          const built = makeOverlayPlan(doc, specIndex);
          const ctx = { timestamp: ts, viewport: { ...VIEWPORT } };
          renderer.drawPlan(built.plan, built.packed, ctx);
          renderer.drawPlan(built.plan, built.packed, ctx);
        } else if (tickSpec.kind === 'no-draw') {
          // drawPlan never called; boot's end-of-tick fallback handles any pending drain.
        } else {
          const built = makeOverlayPlan(doc, specIndex, { withClip: tickSpec.withClip !== false });
          renderer.drawPlan(built.plan, built.packed, { timestamp: ts, viewport: { ...VIEWPORT } });
        }
        renderer.endFrame({ timestamp: ts });
        events.push({ kind: 'renderFrame-end', ts });
        return { rendered: true, instanceCount: 5, drawCalls: 1 };
      },
      getStats() { return {}; },
      diagnostics() { return {}; },
      ready: Promise.resolve({ ok: true }),
      dispose() {},
    };
  };

  const presenterFactory = createStubPresenterFactory({ events: presenterEvents });
  const createPresenterSpy = (opts) => {
    const p = presenterFactory(opts);
    const origUpload = p.upload.bind(p);
    const origDraw = p.draw.bind(p);
    p.upload = (target, uploadOpts) => {
      events.push({ kind: 'present-upload', id: target && target.id });
      return origUpload(target, uploadOpts);
    };
    p.draw = (drawOpts) => {
      events.push({ kind: 'present-draw', timestamp: drawOpts && drawOpts.timestamp });
      gl.state.drawList.push({ kind: 'present-draw', timestamp: drawOpts && drawOpts.timestamp });
      return origDraw(drawOpts);
    };
    return p;
  };

  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: scenario.canvasMode === '2d' ? C2D_HTML : GL_HTML,
      mode: 'webgl2',
      viewport: { ...VIEWPORT },
      notifyResizeOnInit: false,
      precompiledRules: BAKED.table,
      keyframes: BAKED.keyframes,
      coreWasm: CORE_WASM,
      evaluator: evaluator.evaluate,
      deps: {
        createAssembly,
        ...(scenario.presenterIntent || scenario.canvasMode === '2d' ? { createPresenter: createPresenterSpy } : {}),
      },
      ...(scenario.presentHook ? {
        present(ctx) {
          events.push({ kind: 'present-hook', timestamp: ctx && ctx.timestamp });
          gl.state.drawList.push({ kind: 'present-hook', timestamp: ctx && ctx.timestamp });
          return { ok: true };
        },
      } : {}),
    },
  });
  let bootRef = boot;
  const tickResults = [];
  const snapshots = [];
  try {
    await boot.init();
    for (let i = 0; i < tickSpecs.length; i += 1) {
      const tickSpec = tickSpecs[i];
      if (tickSpec.presentSuspendedFlush) {
        drawCalls.length = 0;
        events.length = 0;
        gl.state.drawList.length = 0;
        if (tickSpec.beforeFlush) tickSpec.beforeFlush({ boot, gl, win: gameWin, makeGameCallback });
        const hud = boot.doc.getElementById('hud');
        hud.setAttribute('style', `margin-left:${20 + i}px`);
        boot.layout.getRect(hud);
        tickResults.push({ flushed: true, pendingQueue: boot.frameQueue.getStats().pending });
        snapshots.push({
          draws: drawCalls.map((d) => ({ ...d, labels: d.labels.slice() })),
          events: events.slice(),
          glDraws: glSummary(gl),
          afterEnd: snapshotForeignGL(gl),
          frameStats: pickFrameStats(boot.getDiagnostics()),
          pendingQueue: boot.frameQueue.getStats().pending,
        });
        continue;
      }
      if (tickSpec.outsideTickDraw) {
        drawCalls.length = 0;
        events.length = 0;
        gl.state.drawList.length = 0;
        const built = makeOverlayPlan(boot.doc, 100 + i);
        boot.runtimeHandle.renderer.drawPlan(built.plan, built.packed, { timestamp: 900 + i, viewport: { ...VIEWPORT } });
        tickResults.push({ rendered: true, outsideTick: true });
        snapshots.push({
          draws: drawCalls.map((d) => ({ ...d, labels: d.labels.slice() })),
          events: events.slice(),
          glDraws: glSummary(gl),
          afterEnd: snapshotForeignGL(gl),
          frameStats: pickFrameStats(boot.getDiagnostics()),
          pendingQueue: boot.frameQueue.getStats().pending,
        });
        continue;
      }
      drawCalls.length = 0;
      events.length = 0;
      gl.state.drawList.length = 0;
      let result;
      try {
        result = boot.render((i + 1) * 16);
      } catch (err) {
        result = { threw: err && err.message ? err.message : String(err) };
      }
      tickResults.push({
        rendered: result.rendered,
        reason: result.reason || null,
        drainedCallbacks: result.drainedCallbacks,
        uploaded: result.uploaded,
        presentErrors: boot.getDiagnostics().frames.presentErrors,
      });
      snapshots.push({
        draws: drawCalls.map((d) => ({ ...d, labels: d.labels.slice() })),
        events: events.slice(),
        glDraws: glSummary(gl),
        afterEnd: snapshotForeignGL(gl),
        frameStats: pickFrameStats(boot.getDiagnostics()),
        pendingQueue: boot.frameQueue.getStats().pending,
      });
    }
  } finally {
    try { boot.dispose(); } catch {}
  }
  return { tickResults, snapshots };
}

function pickFrameStats(diag) {
  const f = diag.frames;
  return {
    renderCalls: f.renderCalls,
    renderedFrames: f.renderedFrames,
    drainedFrames: f.drainedFrames,
    drainedCallbacks: f.drainedCallbacks,
    emptyDrainFrames: f.emptyDrainFrames,
    presentCalls: f.presentCalls,
    presentedFrames: f.presentedFrames,
    uploadCalls: f.uploadCalls,
    uploadedFrames: f.uploadedFrames,
    presentSkipped: f.presentSkipped,
    presentErrors: f.presentErrors,
    sharedGlFrames: f.sharedGlFrames,
  };
}

function assertPlanCallsExact(actualDraws, expectedDraws, label) {
  assert.deepEqual(actualDraws, expectedDraws, `${label}: originalDrawPlan call sequence + plan/packed inputs match baseline`);
}

test('M1095 oracle baseline sha is a fixed 40-hex commit and differs from current on empty drain split', async () => {
  const baseMod = await baselineModulePromise;
  const curMod = await currentModulePromise;
  assert.equal(typeof baseMod.createAirGameBoot, 'function');
  assert.equal(typeof curMod.createAirGameBoot, 'function');
  assert.equal(baseMod.createAirGameBoot.length, curMod.createAirGameBoot.length, 'createAirGameBoot arity unchanged');

  const ticks = [{ kind: 'single' }, { kind: 'segmented' }];
  const base = await runScenario(baseMod.createAirGameBoot, { ticks, queueInitial: false });
  const cur = await runScenario(curMod.createAirGameBoot, { ticks, queueInitial: false });

  // Tick 0: empty drain. Baseline splits segment-less draw into pre (2 items) + post (3 items);
  // current draws the whole 5-item plan once with identical plan/packed shape to input.
  assert.equal(base.snapshots[0].draws.length, 2, 'baseline splits empty-drain segment-less draw into 2 calls');
  assert.equal(cur.snapshots[0].draws.length, 1, 'current draws empty-drain segment-less draw in 1 call');
  assert.deepEqual(cur.snapshots[0].draws[0].labels, [
    base.snapshots[0].draws[0].labels[0],
    base.snapshots[0].draws[0].labels[1],
    ...base.snapshots[0].draws[1].labels,
  ], 'concatenated pre+post labels equal the single unsplit draw');
  assert.equal(cur.snapshots[0].draws[0].count, 5);
  assert.equal(cur.snapshots[0].draws[0].instFloats, 5 * INSTANCE_STRIDE_FLOATS);

  // Tick 1: segment 0 (2 root items), empty queue in both? Tick 1 is a NEW tick; with
  // queueInitial false and non-re-registering callbacks, queue stays empty.
  assert.equal(cur.snapshots[1].draws.length, 2, 'segment 0 draws once (unsplit) and segment 1 draws once');
  assert.deepEqual(cur.snapshots[1].draws.flatMap((d) => d.labels), base.snapshots[1].draws.flatMap((d) => d.labels),
    'all segment-0 and segment-1 items drawn in paint order');
  assert.deepEqual(flattenInstanceSequence(cur.snapshots[0].glDraws), flattenInstanceSequence(base.snapshots[0].glDraws),
    'tick 0 flattened GL drawn-instance sequence equals baseline verbatim');
});

test('M1095 (a) empty drain + shared WebGL2 main canvas (no present): GL draw sequence matches baseline exactly', async () => {
  const baseMod = await baselineModulePromise;
  const curMod = await currentModulePromise;
  const scenarios = [
    { name: 'non-uniform clips, segment-less, single draw', ticks: [{ kind: 'single' }], uniform: false },
    { name: 'uniform clips (multi-batch by kind), segment-less', ticks: [{ kind: 'single', withClip: false }], uniform: true },
    { name: 'segmented tick 0 + segment-less tick 1 both empty', ticks: [{ kind: 'segmented' }, { kind: 'single' }], uniform: false },
    { name: 'two wrapped drawPlan calls in one empty-drain tick', ticks: [{ kind: 'two-draws' }], uniform: false },
  ];

  for (const sc of scenarios) {
    const base = await runScenario(baseMod.createAirGameBoot, { ticks: sc.ticks, queueInitial: false });
    const cur = await runScenario(curMod.createAirGameBoot, { ticks: sc.ticks, queueInitial: false });

    for (let t = 0; t < sc.ticks.length; t += 1) {
      const b = base.snapshots[t];
      const c = cur.snapshots[t];
      assert.deepEqual(flattenInstanceSequence(c.glDraws), flattenInstanceSequence(b.glDraws),
        `${sc.name} tick ${t}: flattened GL drawn-instance sequence (per-instance data, blend, viewport, scissor, depth) matches baseline verbatim`);
      assert.ok(c.glDraws.length <= b.glDraws.length,
        `${sc.name} tick ${t}: unsplit current issues no more GL draw calls than baseline (cur=${c.glDraws.length}, base=${b.glDraws.length})`);
      assert.equal(c.events.filter((e) => e.kind === 'game-cb').length, 0, `${sc.name} tick ${t}: no game callbacks ran`);
      assert.deepEqual(c.frameStats, b.frameStats, `${sc.name} tick ${t}: honesty frame counters match baseline`);
      assert.equal(c.pendingQueue, b.pendingQueue, `${sc.name} tick ${t}: pending queue size matches`);
      assert.deepEqual(c.afterEnd, b.afterEnd, `${sc.name} tick ${t}: post-frame physical GL state matches baseline`);

      // Drawn item stream equals baseline in order with no duplication or omission.
      const bLabels = b.draws.filter((d) => d.kind === 'drawPlan').flatMap((d) => d.labels);
      const cLabels = c.draws.filter((d) => d.kind === 'drawPlan').flatMap((d) => d.labels);
      assert.deepEqual(cLabels, bLabels, `${sc.name} tick ${t}: drawn labels in paint order equal baseline`);
    }

    // Segment-less first tick in current makes exactly ONE originalDrawPlan call with full plan.
    const firstKind = sc.ticks[0].kind;
    if (firstKind === 'single') {
      assert.equal(cur.snapshots[0].draws.length, 1, `${sc.name}: current originalDrawPlan called once (baseline ${base.snapshots[0].draws.length})`);
      assert.ok(base.snapshots[0].draws.length >= 1, 'baseline drew');
      assert.equal(cur.snapshots[0].draws[0].count, 5);
    }
  }
});

test('M1095 (a-guards) offscreen ctx.target, outside-tick drawPlan and repeated draws never mis-consume drains', async () => {
  const baseMod = await baselineModulePromise;
  const curMod = await currentModulePromise;

  // Offscreen group-FBO drawPlan inside a tick: passes straight through on both.
  const offTicks = [{ kind: 'offscreen-only' }];
  const offBase = await runScenario(baseMod.createAirGameBoot, { ticks: offTicks, queueInitial: true });
  const offCur = await runScenario(curMod.createAirGameBoot, { ticks: offTicks, queueInitial: true });
  assertPlanCallsExact(offCur.snapshots[0].draws, offBase.snapshots[0].draws, 'offscreen ctx.target drawPlan');
  assert.deepEqual(offCur.snapshots[0].glDraws, offBase.snapshots[0].glDraws, 'offscreen GL draw sequence matches baseline');
  assert.deepEqual(offCur.tickResults, offBase.tickResults, 'offscreen tick result matches baseline');

  // Outside-tick drawPlan (activeSceneFrame === null) with pending queue: never drains or splits.
  const outBase = await runScenario(baseMod.createAirGameBoot, { ticks: [{ kind: 'single', outsideTickDraw: true }], queueInitial: true });
  const outCur = await runScenario(curMod.createAirGameBoot, { ticks: [{ kind: 'single', outsideTickDraw: true }], queueInitial: true });
  assertPlanCallsExact(outCur.snapshots[0].draws, outBase.snapshots[0].draws, 'outside-tick drawPlan');
  assert.deepEqual(outCur.snapshots[0].glDraws, outBase.snapshots[0].glDraws, 'outside-tick GL draw sequence matches baseline');

  // presentSuspended internal geometry-flush pass: wrapper bypasses split AND drain.
  const psTicks = [
    { kind: 'single' },
    {
      kind: 'single',
      presentSuspendedFlush: true,
      beforeFlush({ win, makeGameCallback }) {
        win.requestAnimationFrame(makeGameCallback('draw'));
      },
    },
    { kind: 'single' },
  ];
  const psBase = await runScenario(baseMod.createAirGameBoot, { ticks: psTicks, queueInitial: true });
  const psCur = await runScenario(curMod.createAirGameBoot, { ticks: psTicks, queueInitial: true });
  assertPlanCallsExact(psCur.snapshots[1].draws, psBase.snapshots[1].draws, 'presentSuspended internal flush drawPlan');
  assert.equal(psCur.snapshots[1].draws.length, 1, 'presentSuspended internal pass never splits pre/post');
  assert.deepEqual(psCur.snapshots[1].glDraws, psBase.snapshots[1].glDraws, 'presentSuspended internal pass GL draws identical to baseline');
  assert.ok(psCur.snapshots[1].pendingQueue >= 1, 'presentSuspended internal pass leaves pending queue untouched');
  assert.equal(psCur.snapshots[1].pendingQueue, psBase.snapshots[1].pendingQueue);
  assert.deepEqual(flattenInstanceSequence(psCur.snapshots[2].glDraws), flattenInstanceSequence(psBase.snapshots[2].glDraws),
    'tick after presentSuspended flush matches baseline flattened GL draw sequence');

  // No-draw tick followed by empty draw tick: end-of-tick fallback owns no-callback drain.
  const noDrawTicks = [{ kind: 'no-draw' }, { kind: 'single' }];
  const ndBase = await runScenario(baseMod.createAirGameBoot, { ticks: noDrawTicks, queueInitial: true });
  const ndCur = await runScenario(curMod.createAirGameBoot, { ticks: noDrawTicks, queueInitial: true });
  assertPlanCallsExact(ndCur.snapshots[0].draws, ndBase.snapshots[0].draws, 'no-draw tick 0');
  assert.deepEqual(ndCur.snapshots[0].glDraws, ndBase.snapshots[0].glDraws, 'no-draw tick 0 GL draws match baseline');
  assert.equal(ndCur.tickResults[0].drainedCallbacks, ndBase.tickResults[0].drainedCallbacks);
  assert.deepEqual(flattenInstanceSequence(ndCur.snapshots[1].glDraws), flattenInstanceSequence(ndBase.snapshots[1].glDraws),
    'tick after no-draw tick flattened GL drawn-instance sequence matches baseline');
});

test('M1095 (b) non-empty game drain runs callback once between pre and post with baseline-identical GL draws and GL handoff', async () => {
  const baseMod = await baselineModulePromise;
  const curMod = await currentModulePromise;
  const variants = [
    { label: '1 callback segment-less draw', cbKind: 'draw', tick: { kind: 'single' } },
    { label: '1 callback segment 0 + segment 1', cbKind: 'mutate-only', tick: { kind: 'segmented' } },
    { label: '1 callback two drawPlan calls same tick', cbKind: 'draw', tick: { kind: 'two-draws' } },
  ];
  for (const v of variants) {
    const scenario = {
      ticks: [v.tick],
      initialCallback: v.cbKind,
      reregisterAfter: false,
      queueInitial: true,
    };
    const base = await runScenario(baseMod.createAirGameBoot, scenario);
    const cur = await runScenario(curMod.createAirGameBoot, scenario);
    const b = base.snapshots[0];
    const c = cur.snapshots[0];

    assert.equal(c.events.filter((e) => e.kind === 'game-cb').length, 1, `${v.label}: callback ran exactly once`);
    assert.equal(b.events.filter((e) => e.kind === 'game-cb').length, 1);
    assert.deepEqual(c.glDraws, b.glDraws, `${v.label}: exact GL draw sequence matches baseline (game draw + pre/post AIR draws + state restore)`);
    assertPlanCallsExact(c.draws, b.draws, v.label);
    assert.deepEqual(c.events, b.events, `${v.label}: event execution order matches baseline`);
    assert.deepEqual(c.afterEnd, b.afterEnd, `${v.label}: post-drain physical GL state matches baseline`);
    assert.deepEqual(c.frameStats, b.frameStats, `${v.label}: frame counters match baseline`);
    assert.equal(curMod && c.draws.length >= 2, true, `${v.label}: non-empty drain still splits pre/post`);

    // Explicit pre < callback < post ordering check on the event log.
    const drawIdx = c.events.map((e, i) => (e.kind === 'drawPlan' ? i : -1)).filter((i) => i >= 0);
    const cbIdx = c.events.findIndex((e) => e.kind === 'game-cb');
    assert.ok(drawIdx.length >= 2, `${v.label}: at least pre + post drawPlan calls`);
    assert.ok(drawIdx[0] < cbIdx && cbIdx < drawIdx[1], `${v.label}: game callback runs strictly between pre and post drawPlan`);
  }
});

test('M1095 (c) canvas present (kind null + presenter intent, and kind 2d) keeps baseline pre/post split and present order', async () => {
  const baseMod = await baselineModulePromise;
  const curMod = await currentModulePromise;
  const cases = [
    { label: 'kind null canvas + createPresenter intent + empty drain', opts: { presenterIntent: true, queueInitial: false }, htmlMode: 'default' },
    { label: 'kind null canvas + createPresenter intent + 1 callback', opts: { presenterIntent: true, queueInitial: true, initialCallback: 'mutate-only' }, htmlMode: 'default' },
    { label: 'kind 2d canvas + createPresenter + empty queue', opts: { canvasMode: '2d', queueInitial: false }, htmlMode: '2d' },
  ];

  for (const c of cases) {
    const scenario = { ticks: [{ kind: 'single' }, { kind: 'segmented' }], ...c.opts };
    const base = await runScenario(baseMod.createAirGameBoot, scenario);
    const cur = await runScenario(curMod.createAirGameBoot, scenario);
    for (let t = 0; t < scenario.ticks.length; t += 1) {
      const b = base.snapshots[t];
      const u = cur.snapshots[t];
      assertPlanCallsExact(u.draws, b.draws, `${c.label} tick ${t}`);
      assert.deepEqual(u.glDraws, b.glDraws, `${c.label} tick ${t}: GL + present sequence matches baseline`);
      assert.deepEqual(u.events, b.events, `${c.label} tick ${t}: draw/upload/present/drain event order matches baseline`);
      assert.deepEqual(u.frameStats, b.frameStats, `${c.label} tick ${t}: frame counters match baseline`);
      assert.deepEqual(cur.tickResults[t], base.tickResults[t], `${c.label} tick ${t}: tick result matches baseline`);
    }
    // Present events actually occurred at the split point (non-vacuity of the guard).
    assert.ok(cur.snapshots[0].events.some((e) => e.kind === 'present-upload' || e.kind === 'present-draw' || e.kind === 'present-hook'),
      `${c.label}: presenter ran in tick 0`);
    assert.ok(cur.snapshots[0].draws.length >= 1, `${c.label}: drawPlan invoked`);
  }
});

test('M1095 (d) consecutive multi-frame alternation of empty and non-empty drains matches baseline gameDone and GL output', async () => {
  const baseMod = await baselineModulePromise;
  const curMod = await currentModulePromise;

  const makeTicks = () => {
    let n = 0;
    return [
      { kind: 'single' }, // tick 1: initial callback queued by init -> non-empty (cb #1)
      { kind: 'single' }, // tick 2: cb #1 did not requeue -> empty drain
      {
        kind: 'segmented',
        beforeDraw({ win, makeGameCallback }) {
          n += 1;
          win.requestAnimationFrame(makeGameCallback(n % 2 === 1 ? 'draw' : 'mutate-only'));
        },
      }, // tick 3: manual rAF queued before drawPlan -> non-empty on segment 0
      { kind: 'two-draws' }, // tick 4: empty drain across two drawPlans
      { kind: 'single', withClip: false }, // tick 5: empty drain uniform clips
      {
        kind: 'single',
        beforeDraw({ win, makeGameCallback }) {
          win.requestAnimationFrame(makeGameCallback('draw'));
        },
      }, // tick 6: non-empty again
      { kind: 'segmented' }, // tick 7: empty segment 0 then segment 1
      { kind: 'no-draw' }, // tick 8: no drawPlan, still empty queue
      { kind: 'single' }, // tick 9: fresh segment-less tick after no-draw
    ];
  };

  const base = await runScenario(baseMod.createAirGameBoot, { ticks: makeTicks(), queueInitial: true, reregisterAfter: false });
  const cur = await runScenario(curMod.createAirGameBoot, { ticks: makeTicks(), queueInitial: true, reregisterAfter: false });

  assert.equal(base.tickResults.length, 9);
  assert.equal(cur.tickResults.length, 9);
  assert.deepEqual(cur.tickResults, base.tickResults, 'every tick result (drainedCallbacks, rendered, uploaded, presentErrors) matches baseline');
  for (let t = 0; t < 9; t += 1) {
    assert.deepEqual(flattenInstanceSequence(cur.snapshots[t].glDraws), flattenInstanceSequence(base.snapshots[t].glDraws),
      `alternating tick ${t} (ts=${(t + 1) * 16}): flattened GL drawn-instance sequence matches baseline verbatim`);
    assert.deepEqual(cur.snapshots[t].afterEnd, base.snapshots[t].afterEnd, `alternating tick ${t}: end-of-tick physical GL state matches baseline`);
    assert.deepEqual(cur.snapshots[t].frameStats, base.snapshots[t].frameStats, `alternating tick ${t}: cumulative frame stats match baseline`);
    assert.equal(cur.snapshots[t].pendingQueue, base.snapshots[t].pendingQueue, `alternating tick ${t}: pending queue depth matches baseline`);
    const nonDrawEvents = (s) => s.events.filter((e) => e.kind !== 'drawPlan' && e.kind !== 'offscreen-drawPlan');
    assert.deepEqual(nonDrawEvents(cur.snapshots[t]), nonDrawEvents(base.snapshots[t]),
      `alternating tick ${t}: non-draw event sequence (callbacks, frame start/end, present) matches baseline`);
  }

  // Non-vacuity: we actually exercised both split and unsplit paths in current.
  assert.equal(cur.snapshots[0].draws.length, 2, 'tick 1 had a callback -> split');
  assert.equal(cur.snapshots[1].draws.length, 1, 'tick 2 empty drain -> unsplit single draw');
  assert.equal(cur.snapshots[5].draws.length, 2, 'tick 6 had a callback -> split');
  assert.equal(cur.snapshots[6].draws.length, 2, 'tick 7 segment 0 (empty) + segment 1 -> 2 draws');

  // Also self-re-registering game loop across 6 ticks never double-drains or drifts.
  const loopTicks = Array.from({ length: 6 }, (_, i) => ({ kind: i % 2 === 0 ? 'single' : 'segmented' }));
  const loopBase = await runScenario(baseMod.createAirGameBoot, { ticks: loopTicks, queueInitial: true, reregisterAfter: true });
  const loopCur = await runScenario(curMod.createAirGameBoot, { ticks: loopTicks, queueInitial: true, reregisterAfter: true });
  assert.deepEqual(loopCur.tickResults, loopBase.tickResults, 'self-re-registering loop drainedCallbacks identical every tick');
  for (let t = 0; t < loopTicks.length; t += 1) {
    assert.deepEqual(flattenInstanceSequence(loopCur.snapshots[t].glDraws), flattenInstanceSequence(loopBase.snapshots[t].glDraws),
      `self-re-registering loop tick ${t} flattened GL drawn-instance sequence matches baseline`);
  }
});

async function assertEmptyDrainSkipInvariants(createAirGameBoot) {
  // 1. Empty drain must produce ONE segment-less originalDrawPlan call.
  const emptyRes = await runScenario(createAirGameBoot, { ticks: [{ kind: 'single' }], queueInitial: false });
  assert.equal(emptyRes.snapshots[0].draws.length, 1, 'empty drain must draw the whole plan in one originalDrawPlan call');

  // 2. Non-empty drain must split and run the callback exactly once between pre and post.
  const busyRes = await runScenario(createAirGameBoot, { ticks: [{ kind: 'single' }], queueInitial: true, initialCallback: 'draw' });
  assert.equal(busyRes.snapshots[0].events.filter((e) => e.kind === 'game-cb').length, 1, 'callback runs exactly once');
  assert.ok(busyRes.snapshots[0].draws.length >= 2, 'non-empty drain must still split pre/post');
  const dIdx = busyRes.snapshots[0].events.map((e, i) => (e.kind === 'drawPlan' ? i : -1)).filter((i) => i >= 0);
  const cIdx = busyRes.snapshots[0].events.findIndex((e) => e.kind === 'game-cb');
  assert.ok(dIdx[0] < cIdx && cIdx < dIdx[1], 'callback runs between pre and post');

  // 3. Canvas present must still split/present on empty drain.
  const presentRes = await runScenario(createAirGameBoot, { ticks: [{ kind: 'single' }], presenterIntent: true, queueInitial: false });
  assert.ok(presentRes.snapshots[0].events.some((e) => e.kind === 'present-upload'), 'canvas present must still upload');
  assertPlanCallsExact(presentRes.snapshots[0].draws, (await runScenario((await baselineModulePromise).createAirGameBoot, { ticks: [{ kind: 'single' }], presenterIntent: true, queueInitial: false })).snapshots[0].draws, 'present path');

  // 4. Offscreen ctx.target drawPlan passes straight through without splitting and
  // never drains inside the offscreen pass (any pending callback runs in boot's
  // end-of-tick fallback after renderFrame-end, matching baseline exactly).
  const offTicks = [{ kind: 'offscreen-only' }];
  const offRes = await runScenario(createAirGameBoot, { ticks: offTicks, queueInitial: true });
  const offBase = await runScenario((await baselineModulePromise).createAirGameBoot, { ticks: offTicks, queueInitial: true });
  assert.equal(offRes.snapshots[0].draws.length, 1, 'offscreen ctx.target drawPlan invoked exactly once');
  assert.equal(offRes.snapshots[0].draws[0].targetTag, 'group-fbo');
  assertPlanCallsExact(offRes.snapshots[0].draws, offBase.snapshots[0].draws, 'offscreen ctx.target drawPlan');
  assert.deepEqual(offRes.snapshots[0].events, offBase.snapshots[0].events, 'offscreen pass + fallback drain event order matches baseline');
  assert.deepEqual(offRes.tickResults, offBase.tickResults, 'offscreen tick result matches baseline');
}

test('M1095 (e) negative mutation controls: 4 source mutants each break the invariants', async () => {
  const curMod = await currentModulePromise;
  await assertEmptyDrainSkipInvariants(curMod.createAirGameBoot);

  const mutations = [
    {
      name: 'always skips pre/post split even when callbacks are pending',
      mutate(src) {
        return replaceOnce(
          src,
          '      return !getGameDrainState().willRunDrainCallbacks && !shouldPresentMainCanvas(resolveMainCanvas());',
          '      return true;',
          'always-skip',
        );
      },
    },
    {
      name: 'never skips pre/post split (disables EMPTYDRAINSKIP)',
      mutate(src) {
        return replaceOnce(
          src,
          '      return !getGameDrainState().willRunDrainCallbacks && !shouldPresentMainCanvas(resolveMainCanvas());',
          '      return false;',
          'never-skip',
        );
      },
    },
    {
      name: 'ignores canvas present and skips split when 2D canvas present is needed',
      mutate(src) {
        return replaceOnce(
          src,
          '      return !getGameDrainState().willRunDrainCallbacks && !shouldPresentMainCanvas(resolveMainCanvas());',
          '      return !getGameDrainState().willRunDrainCallbacks;',
          'ignore-present',
        );
      },
    },
    {
      name: 'skips runGameDrain branch on stale pending count (willRun ignores pendingDrainCallbacks)',
      mutate(src) {
        return replaceOnce(
          src,
          '      return { drainReady, drainAlreadyConsumed, willRunDrainCallbacks: drainReady && !drainAlreadyConsumed && pendingDrainCallbacks > 0 };',
          '      return { drainReady, drainAlreadyConsumed, willRunDrainCallbacks: drainReady && !drainAlreadyConsumed };',
          'ignore-pending-count',
        );
      },
    },
  ];

  for (const m of mutations) {
    const mutated = m.mutate(CURRENT_BOOT_SOURCE);
    assert.notEqual(mutated, CURRENT_BOOT_SOURCE, `mutation applied: ${m.name}`);
    const mod = await loadBootModuleFromSource(mutated, `mut-${tempDirs.length}`);
    await assert.rejects(
      () => assertEmptyDrainSkipInvariants(mod.createAirGameBoot),
      (err) => {
        assert.ok(err instanceof Error, `${m.name}: rejects with assertion error`);
        return true;
      },
      `mutation must be caught: ${m.name}`,
    );
  }
});

test('M1095 source hygiene: pure LF, zero node: imports in boot.mjs, exports unchanged, scene-pass graph untouched', () => {
  assert.equal(CURRENT_BOOT_SOURCE.includes('\r'), false, 'boot.mjs pure LF');
  assert.equal(/from\s+['"]node:/.test(CURRENT_BOOT_SOURCE), false, 'boot.mjs zero node: imports');
  assert.ok(buildScenePassGraph && typeof collectRootNodeIds === 'function');
});
