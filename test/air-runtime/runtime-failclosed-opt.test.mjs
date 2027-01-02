// ADR-037 RUNTIMEFAILCLOSED: segment kernel-stream slice failure and small
// pure-helper catch swallows in src/air-runtime/runtime.mjs fail closed with
// typed errors instead of falling back to packRenderPlan or returning defaults.
// Includes a fixed 40-hex BASE_SHA historical baseline comparison and source
// mutation negatives that restore the removed fallback/swallow behavior.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { KERNEL_EXPANDED_INSTANCE_STREAM } from '../../src/air-runtime/render-plan-core.mjs';
import {
  createAirRuntime,
  planBackdropDrawSegments,
  createSegmentDrawPlan,
  RUNTIME_EXPORTS,
  RUNTIME_KERNEL_ERROR_CODES,
  RuntimeRenderPlanKernelError,
} from '../../src/air-runtime/runtime.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import {
  createSideTables,
  SIDE_V2_FILTER_KIND,
  STYLE_V2_PAINT_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';

const BASE_SHA = 'be5a4489841b058959f19c97eecd9851c31ea457';
const MODULE_REL = 'src/air-runtime/runtime.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE_ROOT = path.resolve(HERE, '..', '..');
assert.match(BASE_SHA, /^[0-9a-f]{40}$/);

const V5_WASM = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
const V5_CORE = (() => {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(V5_WASM), {});
  return { exports: instance.exports, memory: instance.exports.memory };
})();

function materialiseSource(source, tag) {
  const moduleDir = path.join(WORKTREE_ROOT, 'src', 'air-runtime');
  const rewritten = source.replace(
    /(from\s+['"])(\.\.{0,1}\/[^'"]+)(['"])/g,
    (_m, pre, spec, post) => pre + pathToFileURL(path.resolve(moduleDir, spec)).href + post,
  );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `m1162-${tag}-`));
  const file = path.join(dir, 'runtime.mjs');
  fs.writeFileSync(file, rewritten, 'utf8');
  return { dir, url: pathToFileURL(file).href };
}

async function withModules(transformCurrent, fn) {
  const baseSrc = execFileSync('git', ['show', `${BASE_SHA}:${MODULE_REL}`], {
    cwd: WORKTREE_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const rawCur = fs.readFileSync(path.join(WORKTREE_ROOT, MODULE_REL), 'utf8');
  const curSrc = transformCurrent ? transformCurrent(rawCur) : rawCur;
  if (transformCurrent) assert.notEqual(curSrc, rawCur, 'mutation transform matched its anchor');
  const basePkg = materialiseSource(baseSrc, 'base');
  const curPkg = materialiseSource(curSrc, 'cur');
  try {
    const baseMod = await import(basePkg.url);
    const curMod = await import(curPkg.url);
    return await fn(baseMod, curMod);
  } finally {
    for (const pkg of [basePkg, curPkg]) {
      fs.rmSync(pkg.dir, { recursive: true, force: true });
    }
  }
}

function f32Bits(value) {
  return new Uint32Array(new Float32Array([value]).buffer)[0] >>> 0;
}

function styleRow(fields, { bgColor = null, backdropRef = 0 } = {}) {
  const row = encodeStyleRecordV2(fields);
  if (bgColor) {
    row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R] = f32Bits(bgColor[0]);
    row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G] = f32Bits(bgColor[1]);
    row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B] = f32Bits(bgColor[2]);
    row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A] = f32Bits(bgColor[3]);
  }
  if (backdropRef) row[113] = backdropRef;
  return row;
}

function makeSegmentedRuntime(createFn = createAirRuntime, onSnapshot = null, extraDeps = {}) {
  const root = { nodeId: 1, nodeType: 1, tagName: 'DIV', childNodes: [] };
  const mkEl = (id, blurRef) => {
    const el = { nodeId: id, nodeType: 1, tagName: 'DIV', childNodes: [], parentNode: root, blurRef };
    root.childNodes.push(el);
    return el;
  };
  const els = [mkEl(2, 1), mkEl(3, 2), mkEl(4, 2), mkEl(5, 0)];
  const sideTables = createSideTables();
  for (const blurPx of [10, 8]) {
    sideTables.backdropFilters.push({
      steps: [{
        kind: SIDE_V2_FILTER_KIND.blur, value: blurPx, blur: blurPx,
        offsetX: 0, offsetY: 0, color: [0, 0, 0, 0], resourceId: 0, shadowRef: 0,
      }],
    });
  }
  const white = [1, 1, 1, 1];
  const rows = new Map([
    [root, styleRow({ display: 'block', width: 600, height: 600 }, { bgColor: [0.02, 0.03, 0.05, 1] })],
    ...els.map((el, i) => [
      el,
      styleRow(
        { display: 'block', width: 300 + i * 10, height: 60 },
        { bgColor: white, backdropRef: el.blurRef },
      ),
    ]),
  ]);
  const boxesMap = new Map([
    [root, { x: 0, y: 0, width: 600, height: 600 }],
    ...els.map((el, i) => [el, { x: 20, y: 20 + i * 110, width: 300 + i * 10, height: 60 }]),
  ]);
  const drawCalls = [];
  const endFrames = [];
  const renderer = {
    beginFrame() {},
    drawPlan(input, packed) {
      drawCalls.push({ input, packed });
      return { drawCalls: 1, instanceCount: input.count, textureUploads: 0, drawMs: 0.1 };
    },
    endFrame(info) {
      endFrames.push(info);
      return { drawCalls: drawCalls.length, instanceCount: drawCalls.reduce((s, c) => s + c.packed.instanceCount, 0) };
    },
  };
  const composite = {
    snapshot(ctx) {
      if (onSnapshot) onSnapshot(ctx);
      return { ok: true };
    },
    composite() { return { ok: true }; },
  };
  const resolvedRows = () => ({
    styles: null,
    stylesV2: rows,
    sideTables: null,
    sideTablesV2: sideTables,
    recomputedNodes: [...rows.keys()],
    recomputedCount: rows.size,
    cacheHitCount: 0,
    nodeErrors: [],
  });
  const runtime = createFn({
    unifiedCore: V5_CORE,
    styleResolver: {
      styleOf: (n) => rows.get(n) || null,
      resolveTree: () => resolvedRows(),
      resolveDirty: () => resolvedRows(),
      getStyleRecordV2: (n, pseudo) => (pseudo === undefined || pseudo === null ? rows.get(n) || null : null),
      getStyleRecordV2SideTables: () => sideTables,
    },
    layoutEngine: { layoutTree() { return { layoutOf: (n) => boxesMap.get(n) || null }; } },
    fontEngine: { layoutTree() {} },
    renderer,
    composite,
    viewport: { width: 600, height: 600, dpr: 1 },
    now: () => 1000,
    ...extraDeps,
  });
  runtime.init({ root });
  return { runtime, drawCalls, endFrames };
}

function onceCorruptHook(mutatePacked) {
  let fired = false;
  return (ctx) => {
    if (!fired) {
      fired = true;
      mutatePacked(ctx.packed);
    }
  };
}

test('export surface, RUNTIME_EXPORTS and fn.length pins stay unchanged', () => {
  assert.deepEqual(Object.keys(RUNTIME_EXPORTS).sort(), [
    'computeStickyDisplacement',
    'createAirRuntime',
    'createSegmentDrawPlan',
    'normalizeStickyMeta',
    'planBackdropDrawSegments',
    'readStyleRecordV2Metrics',
  ]);
  assert.equal(createAirRuntime.length, 1);
  assert.equal(planBackdropDrawSegments.length, 1);
  assert.equal(createSegmentDrawPlan.length, 3);
  assert.equal(RUNTIME_KERNEL_ERROR_CODES.SEGMENT_STREAM_SLICE_FAILED, 'SEGMENT_STREAM_SLICE_FAILED');
});

test('ADR-037: segment stream corruption fails closed instead of packRenderPlan fallback (vs fixed BASE_SHA baseline)', async () => {
  await withModules(null, (baseMod) => {
    const corruptions = [
      ['delete instanceStream', (p) => { delete p.instanceStream; }],
      ['non-contiguous ranges', (p) => { p.itemInstanceRanges[4] += 1; }],
      ['short ranges', (p) => { p.itemInstanceRanges = p.itemInstanceRanges.subarray(0, p.itemInstanceRanges.length - 2); }],
      ['short buffer', (p) => { p.buffer = p.buffer.subarray(0, p.buffer.length - 4); }],
      ['instanceCount drift', (p) => { p.instanceCount -= 1; }],
    ];
    for (const [label, corrupt] of corruptions) {
      const baseBuilt = makeSegmentedRuntime(baseMod.createAirRuntime, onceCorruptHook(corrupt));
      const baseRes = baseBuilt.runtime.renderFrame(0);
      assert.equal(baseRes.rendered, true, `${label}: historical baseline rendered via fallback`);
      assert.ok(baseBuilt.drawCalls.length >= 3, `${label}: baseline drew all segments via fallback`);
      assert.ok(
        baseBuilt.drawCalls.slice(1).some((c) => c.packed.instanceStream !== KERNEL_EXPANDED_INSTANCE_STREAM),
        `${label}: baseline packed fallback segments via packRenderPlan`,
      );
      baseBuilt.runtime.stop();

      const curBuilt = makeSegmentedRuntime(createAirRuntime, onceCorruptHook(corrupt));
      const curRes = curBuilt.runtime.renderFrame(0);
      assert.equal(curRes.rendered, false, `${label}: ${JSON.stringify(curRes)}`);
      assert.equal(curRes.code, RUNTIME_KERNEL_ERROR_CODES.SEGMENT_STREAM_SLICE_FAILED, `${label}: ${JSON.stringify(curRes)}`);
      assert.equal(curRes.phase, 'draw');
      assert.equal(curBuilt.drawCalls.length, 1, `${label}: no fallback segment draw occurred`);
      assert.equal(curBuilt.drawCalls[0].packed.instanceStream, KERNEL_EXPANDED_INSTANCE_STREAM);
      assert.equal(curBuilt.endFrames.length, 1, `${label}: try...finally closed the opened renderer frame`);
      assert.equal(curBuilt.runtime.getDiagnostics().errorPhase, 'draw');
      assert.equal(curBuilt.runtime.getStats().failedFrames, 1);
      curBuilt.runtime.stop();
    }
  });
});

test('ADR-037: custom packOptions.writeInstance on multi-segment draw fails closed instead of packRenderPlan bypass', () => {
  let calls = 0;
  const writer = () => { calls += 1; };
  const built = makeSegmentedRuntime(createAirRuntime, null, { packOptions: { writeInstance: writer } });
  const res = built.runtime.renderFrame(0);
  assert.equal(res.rendered, false, JSON.stringify(res));
  assert.equal(res.code, RUNTIME_KERNEL_ERROR_CODES.SEGMENT_STREAM_SLICE_FAILED, JSON.stringify(res));
  assert.equal(res.phase, 'draw');
  assert.equal(calls, 0, 'custom writer never invoked');
  assert.equal(built.drawCalls.length, 0, 'no segment drawn via packRenderPlan');
  assert.equal(built.endFrames.length, 0, 'frame never opened');
  built.runtime.stop();
});

test('ADR-037: non-error multi-segment boundaries on clean kernel stream remain intact', () => {
  const clean = makeSegmentedRuntime();
  const res = clean.runtime.renderFrame(0);
  assert.equal(res.rendered, true, JSON.stringify(res));
  assert.ok(clean.drawCalls.length >= 3);
  for (const call of clean.drawCalls) {
    assert.equal(call.packed.instanceStream, KERNEL_EXPANDED_INSTANCE_STREAM);
  }
  clean.runtime.stop();
});

test('ADR-037: silent catch swallows in small pure helpers propagate typed/diagnostic errors', async () => {
  await withModules(null, (baseMod) => {
    const evilSymbol = { [Symbol.toPrimitive]() { throw new Error('coerce-boom'); } };
    const baseVp = makeSegmentedRuntime(baseMod.createAirRuntime, null, {
      viewport: { width: 600, height: 600, dpr: 1, safeAreaInsetTop: evilSymbol },
    });
    const baseVpRes = baseVp.runtime.renderFrame(0);
    assert.equal(baseVpRes.rendered, true, `baseline swallowed Symbol->Number TypeError and used top=0: ${JSON.stringify(baseVpRes)}`);
    baseVp.runtime.stop();

    const curVp = makeSegmentedRuntime(createAirRuntime, null, {
      viewport: { width: 600, height: 600, dpr: 1, safeAreaInsetTop: evilSymbol },
    });
    const curVpRes = curVp.runtime.renderFrame(0);
    assert.equal(curVpRes.rendered, false);
    assert.match(curVpRes.error, /coerce-boom/);
    assert.equal(curVpRes.phase, 'viewport');
    curVp.runtime.stop();

    const makeSvgMap = (errMsg) => ({
      svgResourceOf: () => null,
      get svgResourceVersion() { throw new Error(errMsg); },
    });
    const baseSvg = makeSegmentedRuntime(baseMod.createAirRuntime, null, { resourceMap: makeSvgMap('svg-version-boom') });
    const baseSvgRes = baseSvg.runtime.renderFrame(0);
    assert.equal(baseSvgRes.rendered, true, `baseline swallowed svgResourceVersion throw into null: ${JSON.stringify(baseSvgRes)}`);
    baseSvg.runtime.stop();

    const curSvg = makeSegmentedRuntime(createAirRuntime, null, { resourceMap: makeSvgMap('svg-version-boom') });
    const curSvgRes = curSvg.runtime.renderFrame(0);
    assert.equal(curSvgRes.rendered, false, JSON.stringify(curSvgRes));
    assert.match(curSvgRes.error, /svg-version-boom/);
    curSvg.runtime.stop();

    const verErr = new Error('provider-version-boom');
    const baseProv = makeSegmentedRuntime(baseMod.createAirRuntime, null, { getRenderPlanProviderVersion() { throw verErr; } });
    const baseProvRes = baseProv.runtime.renderFrame(0);
    assert.equal(baseProvRes.rendered, true, `baseline swallowed getRenderPlanProviderVersion throw: ${JSON.stringify(baseProvRes)}`);
    baseProv.runtime.stop();

    const curProv = makeSegmentedRuntime(createAirRuntime, null, { getRenderPlanProviderVersion() { throw verErr; } });
    const curProvRes = curProv.runtime.renderFrame(0);
    assert.equal(curProvRes.rendered, false, JSON.stringify(curProvRes));
    assert.equal(curProvRes.code, RUNTIME_KERNEL_ERROR_CODES.INVALID_SOURCE);
    assert.match(curProvRes.error, /getRenderPlanProviderVersion\(\) failed/);
    curProv.runtime.stop();

    const tokenErr = new Error('version-token-boom');
    let throwOnToken = false;
    const layoutEngine = {
      layoutTree() { return { layoutOf: () => ({ x: 0, y: 0, width: 10, height: 10 }) }; },
      get version() {
        if (throwOnToken) throw tokenErr;
        return 1;
      },
    };
    const baseTok = makeSegmentedRuntime(baseMod.createAirRuntime, null, { layoutEngine });
    throwOnToken = true;
    const baseTokRes = baseTok.runtime.renderFrame(0);
    assert.equal(baseTokRes.rendered, true, `baseline swallowed provider version getter throw into 'opaque': ${JSON.stringify(baseTokRes)}`);
    baseTok.runtime.stop();

    throwOnToken = false;
    const curTok = makeSegmentedRuntime(createAirRuntime, null, { layoutEngine });
    throwOnToken = true;
    const curTokRes = curTok.runtime.renderFrame(0);
    assert.equal(curTokRes.rendered, false, JSON.stringify(curTokRes));
    assert.equal(curTokRes.code, RUNTIME_KERNEL_ERROR_CODES.INVALID_SOURCE);
    assert.match(curTokRes.error, /provider version token read failed/);
    curTok.runtime.stop();
  });
});

test('ADR-037: direct RuntimeRenderPlanKernelError shape carries code/cause contract', () => {
  const cause = new Error('inner');
  const err = new RuntimeRenderPlanKernelError('outer', RUNTIME_KERNEL_ERROR_CODES.SEGMENT_STREAM_SLICE_FAILED, { cause });
  assert.equal(err.name, 'RenderPlanKernelError');
  assert.equal(err.code, 'SEGMENT_STREAM_SLICE_FAILED');
  assert.equal(err.cause, cause);
});

test('ADR-037 mutation negatives: restoring packRenderPlan fallback or helper catch swallows turns tests red', async () => {
  const restoreFallback = (src) => src
    .replace('const segStreamSliceable = packed !== null && typeof packed === \'object\'', 'const segStreamSliceable = true && packed !== null && typeof packed === \'object\'')
    .replace('if (segSliced === null) {', 'if (false && segSliced === null) {')
    .replace('segDrawPacked = segSliced;', 'segDrawPacked = segSliced || drawPacked;');
  await withModules(restoreFallback, (_baseMod, mutMod) => {
    const built = makeSegmentedRuntime(mutMod.createAirRuntime, onceCorruptHook((p) => { delete p.instanceStream; }));
    const res = built.runtime.renderFrame(0);
    assert.equal(res.rendered, true, 'restored fallback branch renders instead of failing closed');
    assert.ok(built.drawCalls.length >= 3, 'mutated fallback drew later segments');
    built.runtime.stop();
  });

  const restoreSwallow = (src) => src.replace(
    "throw runtimeKernelError('air-runtime: getRenderPlanProviderVersion() failed', RUNTIME_KERNEL_ERROR_CODES.INVALID_SOURCE, { cause: error, stage: 'provider-version' });",
    'return null;',
  );
  await withModules(restoreSwallow, (_baseMod, mutMod) => {
    const built = makeSegmentedRuntime(mutMod.createAirRuntime, null, { getRenderPlanProviderVersion() { throw new Error('mut-swallow'); } });
    const res = built.runtime.renderFrame(0);
    assert.equal(res.rendered, true, 'restored provider version catch-swallow renders successfully again');
    built.runtime.stop();
  });
});
