// M986: renderer.mjs per-frame draw-loop allocation cuts must keep the exact
// GL call trace (method, order, argument objects/values, argument counts) of
// the frozen baseline commit `4f16ed153ee3b1dd972c0133d7fb5ebdb58602cb`.
// Pure Node, strict mock GL only (no browser); the baseline module source is
// read from the pinned commit (not HEAD) so the test keeps comparing against
// the same oracle after this branch merges.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { createMockGL2 } from './mock-gl.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { ClipShapeTableBuilder, GradientTableBuilder, writeRenderInstance } from '../../src/air-render/batch.mjs';
import { INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

const BASELINE_COMMIT = '4f16ed153ee3b1dd972c0133d7fb5ebdb58602cb';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const RENDERER_DIR = path.resolve(HERE, '../../src/air-render');

function loadBaselineRenderer() {
  let source;
  try {
    source = execFileSync('git', ['show', `${BASELINE_COMMIT}:src/air-render/renderer.mjs`], {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
  // Data-URL modules cannot resolve relative specifiers: rewrite each static
  // import/export-from specifier to an absolute file URL of the same repo file.
  const rewritten = source.replace(/((?:from|import)\s*['"])(\.[^'"]+)(['"])/g, (_m, pre, rel, post) => {
    const abs = path.resolve(RENDERER_DIR, rel);
    return `${pre}${new URL(`file:///${abs.replace(/\\/g, '/')}`).href}${post}`;
  });
  const url = `data:text/javascript;base64,${Buffer.from(rewritten, 'utf8').toString('base64')}`;
  return import(url);
}

function snapshotArg(value) {
  if (ArrayBuffer.isView(value)) return { view: value.constructor.name, data: Array.from(value) };
  if (Array.isArray(value)) return value.map(snapshotArg);
  if (value && typeof value === 'object') {
    if (value.__mockGlObject) {
      const out = { mock: value.kind, id: value.id };
      if (value.program !== undefined) out.program = value.program;
      if (value.name !== undefined) out.name = value.name;
      return out;
    }
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = snapshotArg(value[k]);
    return out;
  }
  if (typeof value === 'number' && Number.isNaN(value)) return 'NaN';
  return value;
}

function traceOf(gl) {
  return gl.calls.map((c) => [c.method, c.args.map(snapshotArg), snapshotArg(c.result)]);
}

function tri(ox) {
  return { type: 'polygon', fillRule: 'nonzero', points: [{ x: ox, y: 0 }, { x: ox + 100, y: 0 }, { x: ox + 50, y: 100 }] };
}

function buildScenario() {
  return (gl, createRenderer) => {
    const r = createRenderer({ gl, width: 800, height: 600, dpr: 1 });
    const pAlt = gl.createProgram();
    const clipBuilder = new ClipShapeTableBuilder();
    const gradBuilder = new GradientTableBuilder();
    const clipTable = (() => {
      const specs = [
        { kind: RENDER_KIND.TEXTURE_QUAD, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], texture: gl.createTexture() },
        { kind: RENDER_KIND.GLYPH, rect: [10, 0, 8, 8], color: [1, 1, 1, 1], uvRect: [0, 0, 1, 1] },
        { kind: RENDER_KIND.BOX, rect: [20, 0, 10, 10], color: [1, 0, 0, 1], resolvedClipPath: tri(0) },
        { kind: RENDER_KIND.BOX, rect: [30, 0, 10, 10], color: [0, 1, 0, 1], resolvedClipPath: tri(200) },
        { kind: RENDER_KIND.LINEAR_GRAD, rect: [40, 0, 10, 10], color: [1, 1, 1, 1], gradient: { kind: 'linear', angleDeg: 90, stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }] } },
      ];
      const data = new Float32Array(specs.length * INSTANCE_STRIDE_FLOATS);
      specs.forEach((s, i) => writeRenderInstance(data, i, s, undefined, clipBuilder));
      return { data, count: specs.length, table: clipBuilder.build(), grad: gradBuilder.build() };
    })();
    const tex = gl.createTexture();
    const plan = {
      instances: clipTable.data,
      count: clipTable.count,
      textures: { 0: tex, 1: tex },
      gradTable: clipTable.grad,
      clipTable: clipTable.table,
      batchesInfo: [
        { firstInstance: 0, count: 2, texture: tex },
        { firstInstance: 2, count: 1, scissor: [0, 0, 400, 300], hasClipPath: true, clipTable: clipTable.table },
        { firstInstance: 3, count: 1, program: pAlt, scissor: [0, 0, 400, 300], hasClipPath: true, clipTable: clipTable.table },
        { firstInstance: 4, count: 1, hasGradient: true, gradTable: clipTable.grad },
      ],
    };
    r.beginFrame({ clear: true, color: [0.25, 0.5, 0.75, 1] });
    r.drawPlan(plan);
    r.endFrame();

    // Stand-alone drawPlan (snapshot + restore), foreign program batch path and
    // empty-batch / skip policy path.
    r.beginFrame({ plan, packed: { gradTable: clipTable.grad }, clear: false });
    r.drawPlan({ instances: clipTable.data, count: 3, textures: { 0: tex }, batchesInfo: [{ firstInstance: 0, count: 2, program: pAlt }] });
    r.endFrame();
    r.drawPlan(plan);
    r.endFrame();

    // beginFrame viewport/dpr option, resize, clipScroll option exercised through
    // drawPlan ctx and plan viewport fields.
    r.beginFrame({ viewport: { width: 400, height: 300, dpr: 1 }, clipScroll: { x: 3, y: 4 }, clear: false });
    r.drawPlan(plan, undefined, { viewport: { width: 400, height: 300, dpr: 1 }, clipScrollX: 5, clipScrollY: 6 });
    r.endFrame();
    r.drawPlan(plan, undefined, { target: { framebuffer: gl.createFramebuffer ? gl.createFramebuffer() : null, viewport: [0, 0, 320, 240] } });
    r.endFrame();

    // Missing texture path (fail closed: throws after identical trace), then
    // skip policy.
    const missingPlan = { instances: clipTable.data, count: 2, textures: {}, batchesInfo: [{ firstInstance: 0, count: 2 }] };
    let err = null;
    r.beginFrame({ clear: false });
    try { r.drawPlan(missingPlan); } catch (e) { err = e; }
    r.endFrame();
    assert.equal(err && err.code, 'ERR_AIR_RENDER_TEXTURE_MISSING');
    const skipRenderer = createRenderer({ gl, width: 800, height: 600, dpr: 1, missingTexturePolicy: 'skip' });
    skipRenderer.beginFrame({ clear: false });
    skipRenderer.drawPlan(missingPlan);
    skipRenderer.endFrame();
    skipRenderer.dispose();
    r.dispose();
  };
}

test('M986 renderer GL call trace is deep-equal to pinned baseline commit across draw-path scenarios', async (t) => {
  const baseline = await loadBaselineRenderer();
  if (!baseline) {
    t.skip('pinned baseline commit not available in this checkout');
    return;
  }
  const scenario = buildScenario();
  const glCur = createMockGL2();
  const glBase = createMockGL2();
  scenario(glCur, createWebGL2Renderer);
  scenario(glBase, baseline.createWebGL2Renderer);
  const tCur = traceOf(glCur);
  const tBase = traceOf(glBase);
  assert.ok(tBase.length > 50, 'scenario emits a substantial GL trace');
  assert.deepEqual(tCur, tBase, 'GL method/order/args/result trace matches baseline exactly');
  assert.deepEqual(
    glCur.calls.map((c) => c.method),
    glBase.calls.map((c) => c.method),
    'GL method sequence (including uniform call arity) matches baseline',
  );
});

test('M986 uniform write cache updates entries in place and keeps dedup semantics', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  try {
    const loc = gl.getUniformLocation(r.program, 'uViewport');
    r._setUniform2f(loc, 1, 2);
    const firstEntry = r._uniformWriteCache.get(loc);
    assert.deepEqual(firstEntry, [3, 1, 2]);
    r._setUniform2f(loc, 1, 2);
    assert.equal(r._uniformWriteCache.get(loc), firstEntry, 'dedup hit keeps the same entry object');
    r._setUniform2f(loc, 3, 4);
    const after = r._uniformWriteCache.get(loc);
    assert.equal(after, firstEntry, 'value change mutates the existing entry in place');
    assert.deepEqual(after, [3, 3, 4]);
    const writesBefore = gl.callsOf('uniform2f').length;
    r._setUniform2f(loc, 3, 4);
    assert.equal(gl.callsOf('uniform2f').length, writesBefore, 'identical repeat issues no GL call');
    r._setUniform1i(loc, 7);
    const switched = r._uniformWriteCache.get(loc);
    assert.equal(switched, firstEntry, 'type switch reuses the entry object');
    assert.equal(switched[0], 1);
    assert.equal(switched[1], 7);
    r._setUniform1i(loc, 7);
    assert.equal(gl.callsOf('uniform1i').length, 1, 'uniform1i dedup still applies');
    r._uniformWriteCache.clear();
    assert.equal(r._uniformWriteCache.size, 0);
  } finally {
    r.dispose();
  }
});

test('M986 offscreen target normalization validates without map/every allocations and preserves errors', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  try {
    assert.throws(() => r.drawPlan({ instances: new Float32Array(INSTANCE_STRIDE_FLOATS), count: 0, instancesInfo: 0 }, undefined, { target: { viewport: [0, 0, -1, 10] } }), RangeError);
    assert.throws(() => r.drawPlan({ instances: new Float32Array(INSTANCE_STRIDE_FLOATS), count: 0 }, undefined, { target: { viewport: [0, 0, 10] } }), RangeError);
    assert.throws(() => r.drawPlan({ instances: new Float32Array(INSTANCE_STRIDE_FLOATS), count: 0 }, undefined, { target: { viewport: [0, Number.NaN, 10, 10] } }), RangeError);
    assert.equal(gl.callsOf('viewport').length, 0, 'malformed targets fail before any GL viewport call');
  } finally {
    r.dispose();
  }
});
