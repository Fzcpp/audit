// M1092 SEGSTATFIX: segmented drawing under beginFrame({ keepFrameStats: true })
// returns whole-frame cumulative drawStats per segment (drawCalls 1,2,3,4 and
// instanceCount 5,17,20,40 and drawMs 0.5,1,1.5,2 for segment instance counts
// [5, 12, 3, 20]). Adding those cumulative values per segment produces a
// triangular double-sum (10 draws / 82 instances / 5 ms instead of the real
// 4 drawArraysInstanced calls / 40 instances / 2 ms). These tests drive the real
// createAirRuntime + createWebGL2Renderer over createMockGL2, verify the exact
// 8-key diagnostics.lastFrame shape and unchanged draw/snapshot ordering, keep
// incremental mock renderers summing per segment, and include baseline + source
// mutant negative controls pinned to a fixed 40-char BASE_SHA.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import {
  createSideTables,
  SIDE_V2_FILTER_KIND,
  STYLE_V2_PAINT_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { createMockGL2 } from '../air-render/mock-gl.mjs';

const BASE_SHA = '53cc9625806a73030b571f2685d66da2811b01cb';
const MODULE_REL = 'src/air-runtime/runtime.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE_ROOT = path.resolve(HERE, '..', '..');
const LAST_FRAME_KEYS = [
  'buildMs',
  'drawCalls',
  'drawMs',
  'frameMs',
  'instanceCount',
  'layoutMs',
  'textureUploads',
  'uploadMs',
];

assert.match(BASE_SHA, /^[0-9a-f]{40}$/);

function materialiseRuntime(source, tag) {
  const moduleDir = path.dirname(path.join(WORKTREE_ROOT, MODULE_REL));
  const rewritten = source.replace(
    /(from\s+['"])(\.{1,2}\/[^'"]+)(['"])/g,
    (_m, pre, spec, post) => `${pre}${pathToFileURL(path.resolve(moduleDir, spec)).href}${post}`,
  );
  const dir = mkdtempSync(path.join(tmpdir(), `m1092-${tag}-`));
  const file = path.join(dir, 'runtime.mjs');
  writeFileSync(file, rewritten, 'utf8');
  return { dir, url: pathToFileURL(file).href };
}

const baselineSrc = execFileSync('git', ['show', `${BASE_SHA}:${MODULE_REL}`], {
  cwd: WORKTREE_ROOT,
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
});
const baselinePkg = materialiseRuntime(baselineSrc, 'base');
const baselineRuntime = await import(baselinePkg.url);

const currentSrc = readFileSync(new URL('../../src/air-runtime/runtime.mjs', import.meta.url), 'utf8');
const segmentCumBranch = 'if (segmentStatsCumulative) {\n          if (segStats) {';
const segEndSyncBranch = 'if (segmentStatsCumulative) {\n              const syncedStats';
assert.ok(currentSrc.includes(segmentCumBranch), 'segment cumulative branch anchor exists');
assert.ok(currentSrc.includes(segEndSyncBranch), 'segEnd cumulative sync anchor exists');
const triangularMutSrc = currentSrc
  .replace(segmentCumBranch, 'if (false) {\n          if (segStats) {')
  .replace(segEndSyncBranch, 'if (false) {\n              const syncedStats');
assert.notEqual(triangularMutSrc, currentSrc);
const mutantPkg = materialiseRuntime(triangularMutSrc, 'triangular-mut');
const mutantRuntime = await import(mutantPkg.url);

test.after(() => {
  for (const pkg of [baselinePkg, mutantPkg]) {
    try { rmSync(pkg.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

const V5_WASM = new Uint8Array(
  readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
const V5_CORE = (() => {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(V5_WASM), {});
  return { exports: Object.fromEntries(Object.entries(instance.exports)), memory: instance.exports.memory };
})();

const f32Bits = (v) => new Uint32Array(new Float32Array([v]).buffer)[0] >>> 0;

function styleRow(fields, { bg = [0.2, 0.4, 0.6, 1], backdropRef = 0 } = {}) {
  const row = encodeStyleRecordV2(fields);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R] = f32Bits(bg[0]);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G] = f32Bits(bg[1]);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B] = f32Bits(bg[2]);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A] = f32Bits(bg[3]);
  if (backdropRef) row[113] = backdropRef;
  return row;
}

function blurRow(px) {
  return {
    steps: [{
      kind: SIDE_V2_FILTER_KIND.blur,
      value: px,
      blur: px,
      offsetX: 0,
      offsetY: 0,
      color: [0, 0, 0, 0],
      resourceId: 0,
      shadowRef: 0,
    }],
  };
}

const el = (id) => ({ nodeId: id, tagName: 'DIV', nodeType: 1, childNodes: [] });

// Paint order per segment (a backdrop-blur item emits before its own card's bg):
//   seg0: root bg(1) + 4 plain boxes(4) = 5 instances, then blur(10) item of card 1
//   seg1: card 1 bg(1) + 11 plain boxes(11) = 12 instances, then blur(8) item of card 2
//   seg2: card 2 bg(1) + 2 plain boxes(2) = 3 instances, then blur(10) item of card 3
//   seg3: card 3 bg(1) + 19 plain boxes(19) = 20 instances (trailing segment)
function buildFourSegmentFixture() {
  const root = el(1);
  const rows = new Map([[root, styleRow({ display: 'block', width: 800, height: 600 })]]);
  const boxesMap = new Map([[root, { x: 0, y: 0, width: 800, height: 600 }]]);
  const sideTables = createSideTables();
  sideTables.backdropFilters.push(blurRow(10), blurRow(8));
  const children = [];
  let nextId = 10;
  const addEl = (backdropRef = 0) => {
    const node = el(nextId++);
    rows.set(node, styleRow({ display: 'block', width: 40, height: 20 }, { backdropRef }));
    boxesMap.set(node, { x: 10, y: 10 + nextId * 25, width: 40, height: 20 });
    node.parentNode = root;
    children.push(node);
    return node;
  };
  for (let i = 0; i < 4; i += 1) addEl(0);
  addEl(1);
  for (let i = 0; i < 11; i += 1) addEl(0);
  addEl(2);
  for (let i = 0; i < 2; i += 1) addEl(0);
  addEl(1);
  for (let i = 0; i < 19; i += 1) addEl(0);
  root.childNodes = children;
  return { root, rows, boxesMap, sideTables };
}

function buildSingleSegmentFixture() {
  const root = el(1);
  const rows = new Map([[root, styleRow({ display: 'block', width: 800, height: 600 })]]);
  const boxesMap = new Map([[root, { x: 0, y: 0, width: 800, height: 600 }]]);
  const sideTables = createSideTables();
  const children = [];
  let nextId = 10;
  for (let i = 0; i < 7; i += 1) {
    const node = el(nextId++);
    rows.set(node, styleRow({ display: 'block', width: 40, height: 20 }));
    boxesMap.set(node, { x: 10, y: 10 + nextId * 25, width: 40, height: 20 });
    node.parentNode = root;
    children.push(node);
  }
  root.childNodes = children;
  return { root, rows, boxesMap, sideTables };
}

function makeClock(step = 0.25) {
  let t = 1000;
  return () => {
    t += step;
    return t;
  };
}

function runRealRendererFrame(createFn, fixture, { frames = 1, wrapRenderer = null } = {}) {
  const gl = createMockGL2();
  const clock = makeClock(0.25);
  const rendererClock = makeClock(0.5);
  const baseRenderer = createWebGL2Renderer({ gl, width: 800, height: 600, now: rendererClock });
  const renderer = wrapRenderer ? wrapRenderer(baseRenderer) : baseRenderer;
  const segResults = [];
  const beginOptions = [];
  const snapshotIndices = [];
  const presentIndices = [];
  const origDrawPlan = baseRenderer.drawPlan.bind(baseRenderer);
  const origBeginFrame = baseRenderer.beginFrame.bind(baseRenderer);
  const origEndFrame = baseRenderer.endFrame.bind(baseRenderer);
  if (!wrapRenderer) {
    renderer.beginFrame = (opts) => {
      beginOptions.push(opts ? { clear: opts.clear, keepFrameStats: opts.keepFrameStats, segmentIndex: opts.segmentIndex } : null);
      return origBeginFrame(opts);
    };
    renderer.drawPlan = (input, packed, ctx) => {
      const stats = origDrawPlan(input, packed, ctx);
      segResults.push({ ...stats, inputCount: input.count });
      return stats;
    };
    renderer.endFrame = (opts) => origEndFrame(opts);
  }
  const composite = {
    snapshot(ctx) {
      snapshotIndices.push(ctx.segmentIndex);
      return { ok: true };
    },
    composite(ctx) {
      presentIndices.push(ctx.segmentIndex);
      return { ok: true };
    },
  };
  const resolvedRows = () => ({
    styles: null,
    stylesV2: fixture.rows,
    sideTables: null,
    sideTablesV2: fixture.sideTables,
    recomputedNodes: [...fixture.rows.keys()],
    recomputedCount: fixture.rows.size,
    cacheHitCount: 0,
    nodeErrors: [],
  });
  const runtime = createFn({
    unifiedCore: V5_CORE,
    styleResolver: {
      styleOf: (n) => fixture.rows.get(n) || null,
      resolveTree: resolvedRows,
      resolveDirty: resolvedRows,
      getStyleRecordV2: (n, pseudo) => (pseudo === undefined || pseudo === null ? fixture.rows.get(n) || null : null),
      getStyleRecordV2SideTables: () => fixture.sideTables,
    },
    layoutEngine: { layoutTree() { return { layoutOf: (n) => fixture.boxesMap.get(n) || null }; } },
    fontEngine: { layoutTree() {}, layoutText() { return null; } },
    renderer,
    composite,
    viewport: { width: 800, height: 600, dpr: 1 },
    now: clock,
  });
  runtime.init({ root: fixture.root });
  const perFrame = [];
  for (let f = 0; f < frames; f += 1) {
    if (f > 0) runtime.markRenderOnlyDirty('seg-draw-stats-opt');
    gl.state.draws.length = 0;
    const beforeSegResults = segResults.length;
    const beforeSnaps = snapshotIndices.length;
    const beforePresents = presentIndices.length;
    const res = runtime.renderFrame(100 + f * 16);
    const glDraws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
    perFrame.push({
      res,
      lastFrame: { ...runtime.getDiagnostics().lastFrame },
      diagDrawCalls: runtime.getDiagnostics().drawCalls,
      glDrawCount: glDraws.length,
      glInstanceCount: glDraws.reduce((sum, d) => sum + d.instances, 0),
      glDrawSizes: glDraws.map((d) => d.instances),
      segResults: segResults.slice(beforeSegResults),
      snapshotIndices: snapshotIndices.slice(beforeSnaps),
      presentIndices: presentIndices.slice(beforePresents),
    });
  }
  runtime.stop();
  return {
    perFrame,
    beginOptions,
    lastFrameKeys: Object.keys(perFrame[0].lastFrame).sort(),
    rendererStats: { ...renderer.getStats() },
  };
}

function assertRealFourSegmentFrame(actual, expectedReal) {
  assert.deepEqual(actual.lastFrameKeys, LAST_FRAME_KEYS, 'lastFrame exact 8-key set unchanged');
  assertRealFourSegmentFrameValues(actual.frame.lastFrame, expectedReal);
  assert.equal(actual.frame.diagDrawCalls, expectedReal.drawCalls, 'diagnostics.drawCalls matches');
  assert.equal(actual.frame.res.instanceCount, expectedReal.instanceCount, 'renderFrame result instanceCount');
  assert.equal(actual.frame.res.drawCalls, expectedReal.drawCalls, 'renderFrame result drawCalls');
  assert.equal(actual.frame.glDrawCount, expectedReal.drawCalls, 'real drawArraysInstanced count');
  assert.equal(actual.frame.glInstanceCount, expectedReal.instanceCount, 'real GL drawn instances');
  assert.deepEqual(actual.frame.glDrawSizes, [5, 12, 3, 20], 'per-segment GL draw sizes unchanged');
  assert.deepEqual(actual.frame.snapshotIndices, [0, 1, 2], 'snapshot segment positions unchanged');
  assert.deepEqual(actual.frame.presentIndices, [0, 1, 2], 'present segment positions unchanged');
}

function assertRealFourSegmentFrameValues(lf, expectedReal) {
  assert.equal(lf.drawCalls, expectedReal.drawCalls, 'drawCalls is real whole-frame draws (not 1+2+3+4=10)');
  assert.equal(lf.instanceCount, expectedReal.instanceCount, 'instanceCount is real whole-frame instances (not 82)');
  assert.ok(typeof lf.drawMs === 'number' && Number.isFinite(lf.drawMs) && lf.drawMs >= 0, 'drawMs finite and >= 0');
  assert.equal(lf.drawMs, expectedReal.drawMs, 'drawMs is whole-frame cumulative drawMs (not 0.5+1+1.5+2=5)');
}

test('M1092: 4-segment backdrop frame reports true whole-frame drawCalls/instanceCount/drawMs matching mock GL drawArraysInstanced', () => {
  const expectedReal = { drawCalls: 4, instanceCount: 40, drawMs: 2 };
  const currentRun = runRealRendererFrame(createAirRuntime, buildFourSegmentFixture(), { frames: 4 });

  for (let f = 0; f < currentRun.perFrame.length; f += 1) {
    const frame = currentRun.perFrame[f];
    assert.equal(frame.res.rendered, true, JSON.stringify(frame.res));
    assertRealFourSegmentFrame({ lastFrameKeys: currentRun.lastFrameKeys, frame }, expectedReal);
    const segStats = frame.segResults;
    assert.deepEqual(segStats.map((s) => s.inputCount), [5, 12, 3, 20], 'each segment still draws only its own instances once');
    assert.deepEqual(segStats.map((s) => s.drawCalls), [1, 2, 3, 4], 'drawPlan really returned cumulative drawCalls');
    assert.deepEqual(segStats.map((s) => s.instanceCount), [5, 17, 20, 40], 'drawPlan really returned cumulative instanceCount');
    assert.deepEqual(segStats.map((s) => s.drawMs), [0.5, 1, 1.5, 2], 'drawPlan really returned cumulative drawMs');
  }

  const firstFrameBegins = currentRun.beginOptions.slice(0, 4);
  assert.equal(firstFrameBegins[0].keepFrameStats, undefined, 'segBegin keeps default beginFrame');
  assert.deepEqual(
    firstFrameBegins.slice(1).map((b) => [b.clear, b.keepFrameStats]),
    [[false, true], [false, true], [false, true]],
    'segRebegin still uses clear:false + keepFrameStats:true',
  );

  const baselineRun = runRealRendererFrame(baselineRuntime.createAirRuntime, buildFourSegmentFixture(), { frames: 1 });
  const baseFrame = baselineRun.perFrame[0];
  assert.equal(baseFrame.res.rendered, true);
  assert.deepEqual(baselineRun.lastFrameKeys, LAST_FRAME_KEYS, 'baseline and current lastFrame key sets identical');
  assert.deepEqual(baseFrame.glDrawSizes, [5, 12, 3, 20], 'baseline and current GL draw sequence identical');
  assert.equal(baseFrame.glDrawCount, 4, 'baseline real GL drawArraysInstanced count is 4');
  assert.equal(baseFrame.glInstanceCount, 40, 'baseline real GL instance count is 40');
  assert.equal(baseFrame.lastFrame.drawCalls, 10, 'baseline reproduces the triangular drawCalls sum 1+2+3+4=10');
  assert.equal(baseFrame.lastFrame.instanceCount, 82, 'baseline reproduces triangular instanceCount sum 5+17+20+40=82');
  assert.equal(baseFrame.lastFrame.drawMs, 5.5, 'baseline drawMs aliases segStats on seg 0, so seg 1 doubles 1.0->2.0 then adds 1.5+2 = 5.5');
  assert.ok(currentRun.perFrame[0].lastFrame.drawMs < baseFrame.lastFrame.drawMs, 'fixed drawMs is strictly below buggy summed drawMs');

  assert.throws(() => assertRealFourSegmentFrameValues(baseFrame.lastFrame, expectedReal), assert.AssertionError, 'baseline lastFrame fails the fixed assertions');
  const baseDeepCopy = JSON.parse(JSON.stringify(baseFrame.lastFrame));
  assert.throws(() => assert.deepEqual(currentRun.perFrame[0].lastFrame, baseDeepCopy), assert.AssertionError);

  const mutRun = runRealRendererFrame(mutantRuntime.createAirRuntime, buildFourSegmentFixture(), { frames: 1 });
  const mutFrame = mutRun.perFrame[0];
  assert.deepEqual(mutRun.lastFrameKeys, LAST_FRAME_KEYS, 'mutant also keeps 8 keys');
  assert.deepEqual(mutFrame.glDrawSizes, [5, 12, 3, 20], 'mutant GL draws unchanged');
  assert.equal(mutFrame.lastFrame.drawCalls, 10, 'mutant reintroduces triangular drawCalls 10');
  assert.equal(mutFrame.lastFrame.instanceCount, 82, 'mutant reintroduces triangular instanceCount 82');
  assert.equal(mutFrame.lastFrame.drawMs, 5.5, 'mutant reintroduces aliased cumulative drawMs 5.5');
  assert.throws(() => assertRealFourSegmentFrameValues(mutFrame.lastFrame, expectedReal), assert.AssertionError, 'triangular mutant fails the test oracle');
});

test('M1092: single-segment frames (legacy non-segment and wholeDraw segment path) match baseline exactly', () => {
  for (const withSnapshot of [false, true]) {
    const makeSingleComposite = () => ({
      snapshot() { return { ok: true }; },
      composite() { return { ok: true }; },
    });
    const runOne = (createFn) => {
      const fixture = buildSingleSegmentFixture();
      const clock = makeClock();
      const gl = createMockGL2();
      const renderer = createWebGL2Renderer({ gl, width: 800, height: 600, now: clock });
      const composite = withSnapshot ? makeSingleComposite() : { composite() { return { ok: true }; } };
      const resolved = () => ({
        styles: null, stylesV2: fixture.rows, sideTables: null, sideTablesV2: fixture.sideTables,
        recomputedNodes: [...fixture.rows.keys()], recomputedCount: fixture.rows.size, cacheHitCount: 0, nodeErrors: [],
      });
      const rt = createFn({
        unifiedCore: V5_CORE,
        styleResolver: {
          styleOf: (n) => fixture.rows.get(n) || null,
          resolveTree: resolved,
          resolveDirty: resolved,
          getStyleRecordV2: (n) => fixture.rows.get(n) || null,
          getStyleRecordV2SideTables: () => fixture.sideTables,
        },
        layoutEngine: { layoutTree() { return { layoutOf: (n) => fixture.boxesMap.get(n) || null }; } },
        fontEngine: { layoutTree() {}, layoutText() { return null; } },
        renderer,
        composite,
        viewport: { width: 800, height: 600, dpr: 1 },
        now: clock,
      });
      rt.init({ root: fixture.root });
      const res = rt.renderFrame(16);
      const lf = { ...rt.getDiagnostics().lastFrame };
      const glDraws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
      rt.stop();
      return { res, lf, keys: Object.keys(lf).sort(), glSizes: glDraws.map((d) => d.instances) };
    };
    const base = runOne(baselineRuntime.createAirRuntime);
    const cur = runOne(createAirRuntime);
    assert.equal(cur.res.rendered, true);
    assert.deepEqual(cur.keys, LAST_FRAME_KEYS);
    assert.deepEqual(cur.lf, base.lf, `single-segment lastFrame matches baseline (withSnapshot=${withSnapshot})`);
    assert.deepEqual(cur.glSizes, base.glSizes, `single-segment GL draws match baseline (withSnapshot=${withSnapshot})`);
    assert.equal(cur.lf.instanceCount, 8, 'root bg + 7 boxes = 8 instances');
    assert.ok(cur.lf.drawCalls >= 1);
  }
});

test('M1092: incremental mock renderers (returning fresh per-segment stats and endFrame void/this) still sum per segment', () => {
  const runIncrementalMock = (endFrameMode) => {
    const fixture = buildFourSegmentFixture();
    const beginCalls = [];
    let segDrawCalls = 0;
    const perSegmentCounts = [];
    const renderer = {
      beginFrame(opts) { beginCalls.push(opts); },
      drawPlan(input) {
        segDrawCalls += 1;
        perSegmentCounts.push(input.count);
        return { drawCalls: 1, instanceCount: input.count, textureUploads: 0, drawMs: 0.25 };
      },
      endFrame() {
        if (endFrameMode === 'this') return this;
        return undefined;
      },
    };
    const composite = { snapshot() { return { ok: true }; }, composite() { return { ok: true }; } };
    const resolved = () => ({
      styles: null, stylesV2: fixture.rows, sideTables: null, sideTablesV2: fixture.sideTables,
      recomputedNodes: [...fixture.rows.keys()], recomputedCount: fixture.rows.size, cacheHitCount: 0, nodeErrors: [],
    });
    const rt = createAirRuntime({
      unifiedCore: V5_CORE,
      styleResolver: {
        styleOf: (n) => fixture.rows.get(n) || null,
        resolveTree: resolved,
        resolveDirty: resolved,
        getStyleRecordV2: (n) => fixture.rows.get(n) || null,
        getStyleRecordV2SideTables: () => fixture.sideTables,
      },
      layoutEngine: { layoutTree() { return { layoutOf: (n) => fixture.boxesMap.get(n) || null }; } },
      fontEngine: { layoutTree() {}, layoutText() { return null; } },
      renderer,
      composite,
      viewport: { width: 800, height: 600, dpr: 1 },
      now: () => 1000,
    });
    rt.init({ root: fixture.root });
    const res = rt.renderFrame(16);
    const lf = { ...rt.getDiagnostics().lastFrame };
    rt.stop();
    return { res, lf, keys: Object.keys(lf).sort(), beginCalls, segDrawCalls, perSegmentCounts };
  };

  for (const mode of ['undefined', 'this']) {
    const out = runIncrementalMock(mode);
    assert.equal(out.res.rendered, true, JSON.stringify(out.res));
    assert.deepEqual(out.keys, LAST_FRAME_KEYS);
    assert.equal(out.segDrawCalls, 4);
    assert.deepEqual(out.perSegmentCounts, [5, 12, 3, 20]);
    assert.equal(out.beginCalls.filter((o) => o && o.keepFrameStats === true).length, 3, 'incremental renderer still receives keepFrameStats re-begins');
    assert.equal(out.lf.drawCalls, 4, `incremental drawCalls sum for endFrame=${mode}`);
    assert.equal(out.lf.instanceCount, 40, `incremental instanceCount sum for endFrame=${mode}`);
    assert.ok(Math.abs(out.lf.drawMs - 1) < 1e-9, `incremental drawMs sum 0.25*4 = 1 for endFrame=${mode}`);
  }
});

test('M1092: cumulative renderer advertising keepFrameStats capability (fresh segStats objects) uses segEnd() frame totals once', () => {
  const fixture = buildFourSegmentFixture();
  let cumDraws = 0;
  let cumInstances = 0;
  let cumMs = 0;
  let inFrame = false;
  const frameStats = { drawCalls: 0, instanceCount: 0, drawMs: 0, textureUploads: 0 };
  const renderer = {
    keepFrameStats: true,
    beginFrame(opts) {
      if (!inFrame || !opts || opts.keepFrameStats !== true) {
        cumDraws = 0;
        cumInstances = 0;
        cumMs = 0;
      }
      inFrame = true;
    },
    drawPlan(input) {
      cumDraws += 1;
      cumInstances += input.count;
      cumMs += 0.5;
      frameStats.drawCalls = cumDraws;
      frameStats.instanceCount = cumInstances;
      frameStats.drawMs = cumMs;
      return { ...frameStats };
    },
    endFrame() {
      inFrame = false;
      return { ...frameStats };
    },
  };
  const composite = { snapshot() { return { ok: true }; }, composite() { return { ok: true }; } };
  const resolved = () => ({
    styles: null, stylesV2: fixture.rows, sideTables: null, sideTablesV2: fixture.sideTables,
    recomputedNodes: [...fixture.rows.keys()], recomputedCount: fixture.rows.size, cacheHitCount: 0, nodeErrors: [],
  });
  const rt = createAirRuntime({
    unifiedCore: V5_CORE,
    styleResolver: {
      styleOf: (n) => fixture.rows.get(n) || null,
      resolveTree: resolved,
      resolveDirty: resolved,
      getStyleRecordV2: (n) => fixture.rows.get(n) || null,
      getStyleRecordV2SideTables: () => fixture.sideTables,
    },
    layoutEngine: { layoutTree() { return { layoutOf: (n) => fixture.boxesMap.get(n) || null }; } },
    fontEngine: { layoutTree() {}, layoutText() { return null; } },
    renderer,
    composite,
    viewport: { width: 800, height: 600, dpr: 1 },
    now: () => 1000,
  });
  rt.init({ root: fixture.root });
  for (let f = 0; f < 3; f += 1) {
    if (f > 0) rt.markRenderOnlyDirty('repeat');
    const res = rt.renderFrame(16 + f * 16);
    const lf = { ...rt.getDiagnostics().lastFrame };
    assert.equal(res.rendered, true, JSON.stringify(res));
    assert.deepEqual(Object.keys(lf).sort(), LAST_FRAME_KEYS);
    assert.equal(lf.drawCalls, 4);
    assert.equal(lf.instanceCount, 40);
    assert.equal(lf.drawMs, 2);
    assert.equal(res.drawCalls, 4);
    assert.equal(res.instanceCount, 40);
    assert.equal(res.drawMs, 2);
  }
  rt.stop();
});
