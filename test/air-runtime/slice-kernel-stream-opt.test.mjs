// M1042 SLICESTREAMHOISTOPT: per-segment kernel stream slice shares the
// full-plan identity index (fullIndexByItem Map) across segments of a frame
// instead of rebuilding it per segment, while keeping baseline return shapes,
// item references, float buffers and fallback behavior bit-for-bit identical.
//
// Differential oracle: fixed baseline sha (no branch/HEAD refs), materialised
// into an out/ mirror directory with junctions to real src/ siblings so its
// relative imports resolve unchanged, and removed in finally.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { KERNEL_EXPANDED_INSTANCE_STREAM } from '../../src/air-runtime/render-plan-core.mjs';
import { createAirRuntime, planBackdropDrawSegments, RUNTIME_KERNEL_ERROR_CODES } from '../../src/air-runtime/runtime.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import {
  createSideTables,
  STYLE_V2_PAINT_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';

const BASELINE_SHA = '9922440ad2dec813b644256daa0a2d1833246a9d';
const WT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const STRIDE = INSTANCE_STRIDE_FLOATS;

const V5_WASM = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
const V5_CORE = (() => {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(V5_WASM), {});
  return { exports: instance.exports, memory: instance.exports.memory };
})();

async function withBaselineModules(fn) {
  const mirrorRoot = path.join(WT_ROOT, 'out', `m1042-oracle-${process.pid}-${Date.now()}`);
  const mirrorSrc = path.join(mirrorRoot, 'src');
  const mirrorRuntimeDir = path.join(mirrorSrc, 'air-runtime');
  const links = [];
  try {
    fs.mkdirSync(mirrorRuntimeDir, { recursive: true });
    for (const entry of fs.readdirSync(path.join(WT_ROOT, 'src'), { withFileTypes: true })) {
      const srcPath = path.join(WT_ROOT, 'src', entry.name);
      const dstPath = path.join(mirrorSrc, entry.name);
      if (entry.name === 'air-runtime') {
        for (const sub of fs.readdirSync(srcPath, { withFileTypes: true })) {
          if (sub.name === 'runtime.mjs') continue;
          const subSrc = path.join(srcPath, sub.name);
          const subDst = path.join(dstPath, sub.name);
          if (sub.isDirectory()) {
            fs.symlinkSync(subSrc, subDst, 'junction');
            links.push(subDst);
          } else if (sub.isFile()) {
            fs.copyFileSync(subSrc, subDst);
          }
        }
      } else if (entry.isDirectory()) {
        fs.symlinkSync(srcPath, dstPath, 'junction');
        links.push(dstPath);
      } else if (entry.isFile()) {
        fs.copyFileSync(srcPath, dstPath);
      }
    }
    const baseSrc = execFileSync(
      'git',
      ['show', `${BASELINE_SHA}:src/air-runtime/runtime.mjs`],
      { cwd: WT_ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
    );
    assert.ok(!baseSrc.includes('prepareKernelStreamSliceContext'), 'oracle sha is pre-change baseline');
    fs.writeFileSync(
      path.join(mirrorRuntimeDir, 'runtime.mjs'),
      `${baseSrc}\nexport { sliceKernelStreamForSegment as __sliceForSegment };\n`,
      'utf8',
    );
    const currentSrc = fs.readFileSync(path.join(WT_ROOT, 'src/air-runtime/runtime.mjs'), 'utf8');
    fs.writeFileSync(
      path.join(mirrorRuntimeDir, 'runtime-current.mjs'),
      `${currentSrc}\nexport { sliceKernelStreamForSegment as __sliceForSegment, prepareKernelStreamSliceContext as __prepareCtx };\n`,
      'utf8',
    );
    const baselineMod = await import(pathToFileURL(path.join(mirrorRuntimeDir, 'runtime.mjs')).href);
    const currentMod = await import(pathToFileURL(path.join(mirrorRuntimeDir, 'runtime-current.mjs')).href);
    assert.equal(Object.keys(baselineMod).filter((k) => !k.startsWith('__')).sort().join(','),
      Object.keys(currentMod).filter((k) => !k.startsWith('__')).sort().join(','), 'public export names unchanged');
    return await fn({
      baselineSlice: baselineMod.__sliceForSegment,
      baselineRuntime: baselineMod.createAirRuntime,
      currentSlice: currentMod.__sliceForSegment,
      prepareCtx: currentMod.__prepareCtx,
    });
  } finally {
    for (const link of links) {
      try { fs.unlinkSync(link); } catch {}
    }
    try { fs.rmSync(mirrorRoot, { recursive: true, force: true }); } catch {}
  }
}

function assertSliceEqual(actual, expected, label) {
  if (expected === null) {
    assert.equal(actual, null, `${label}: expected null`);
    return;
  }
  assert.notEqual(actual, null, `${label}: expected non-null slice`);
  assert.deepEqual(Object.keys(actual), Object.keys(expected), `${label}: exact key set and order`);
  for (const key of Object.keys(expected)) {
    if (key === 'meta') continue;
    if (key === 'gradTable' || key === 'clipTable') {
      assert.equal(actual[key], expected[key], `${label}.${key}: same reference/value`);
    } else {
      assert.deepStrictEqual(actual[key], expected[key], `${label}.${key}`);
    }
  }
  assert.equal(actual.meta.length, expected.meta.length, `${label}.meta length`);
  for (let i = 0; i < expected.meta.length; i += 1) {
    assert.equal(actual.meta[i], expected.meta[i], `${label}.meta[${i}] identical item reference`);
  }
  assert.ok(actual.buffer instanceof Float32Array);
  assert.ok(actual.itemInstanceRanges instanceof Uint32Array);
}

function makeSyntheticStream() {
  const gradTable = { stops: [0, 1] };
  const clipTable = { shapes: [{ id: 1 }] };
  const filterOk = { role: 'filter', kind: 99, filterState: { steps: [{ kind: 1 }] } };
  const filterBareRole = { role: 'filter', kind: 100, rect: [0, 0, 5, 5] };
  const groupOpen = { role: 'group-open', kind: 101 };
  const groupBoundary = { kind: 102, groupBoundary: 'open' };
  const dup = { kind: 103, rect: [1, 2, 3, 4], tag: 'dup' };
  const items = [
    { kind: 1, rect: [0, 0, 10, 10], tag: 'a' },
    filterOk,
    { kind: 2, rect: [10, 0, 20, 20], tag: 'b' },
    groupOpen,
    { kind: 3, rect: [20, 0, 30, 30], tag: 'c' },
    dup,
    dup,
    null,
    filterBareRole,
    groupBoundary,
    { kind: 4, rect: [30, 0, 40, 40], tag: 'd' },
  ];
  const counts = [1, 3, 2, 1, 4, 2, 1, 1, 3, 1, 5];
  const ranges = new Uint32Array(items.length * 2);
  let total = 0;
  for (let i = 0; i < items.length; i += 1) {
    ranges[i * 2] = total;
    ranges[i * 2 + 1] = counts[i];
    total += counts[i];
  }
  const buffer = new Float32Array(total * STRIDE);
  for (let i = 0; i < buffer.length; i += 1) buffer[i] = (i % 97) * 0.25 - 12;
  const fullPacked = {
    instanceStream: KERNEL_EXPANDED_INSTANCE_STREAM,
    buffer,
    instanceCount: total,
    strideFloats: STRIDE,
    itemInstanceRanges: ranges,
    itemInstanceRangeCount: items.length,
    gradTable,
    clipTable,
  };
  const plan = { items, gradTable };
  const planNoGrad = { items };
  const pick = (...idxs) => ({ drawItems: idxs.map((i) => ({ item: items[i], fullIndex: i })) });
  const segs = [
    pick(0, 2, 4),
    pick(1, 3, 5, 6, 9, 10),
    pick(7, 8),
    { drawItems: [] },
    { drawItems: [{ item: filterOk }, { item: groupOpen }, { item: items[10] }] },
  ];
  return { items, ranges, buffer, total, fullPacked, plan, planNoGrad, segs };
}

test('M1042 shared slice context matches baseline for positive, filter/group-skip and meta reference cases', async () => {
  await withBaselineModules(({ baselineSlice, currentSlice, prepareCtx }) => {
    const f = makeSyntheticStream();
    const ctx = prepareCtx(f.plan, f.fullPacked, f.ranges, f.fullPacked.itemInstanceRangeCount, f.total, STRIDE);
    assert.equal(ctx.ok, true);
    for (const plan of [f.plan, f.planNoGrad]) {
      const fullPackedNoGrad = { ...f.fullPacked };
      delete fullPackedNoGrad.gradTable;
      delete fullPackedNoGrad.clipTable;
      for (const seg of f.segs) {
        const expected = baselineSlice(plan, seg, f.fullPacked, f.buffer, f.ranges, f.items.length, f.total, STRIDE);
        const standalone = currentSlice(plan, seg, f.fullPacked, f.buffer, f.ranges, f.items.length, f.total, STRIDE);
        const shared = currentSlice(plan, seg, f.fullPacked, f.buffer, f.ranges, f.items.length, f.total, STRIDE, ctx);
        assertSliceEqual(standalone, expected, 'standalone');
        assertSliceEqual(shared, expected, 'shared');
        const noGradExpected = baselineSlice(plan, seg, fullPackedNoGrad, f.buffer, f.ranges, f.items.length, f.total, STRIDE);
        const noGradShared = currentSlice(plan, seg, fullPackedNoGrad, f.buffer, f.ranges, f.items.length, f.total, STRIDE, ctx);
        assertSliceEqual(noGradShared, noGradExpected, 'no-grad shared');
      }
    }
    const nonDefaultStride = 7;
    const smallBuffer = new Float32Array(f.total * nonDefaultStride).fill(0.375);
    const smallPacked = { ...f.fullPacked, buffer: smallBuffer, strideFloats: nonDefaultStride };
    const smallCtx = prepareCtx(f.plan, smallPacked, f.ranges, f.items.length, f.total, nonDefaultStride);
    for (const seg of f.segs) {
      const expected = baselineSlice(f.plan, seg, smallPacked, smallBuffer, f.ranges, f.items.length, f.total, nonDefaultStride);
      const shared = currentSlice(f.plan, seg, smallPacked, smallBuffer, f.ranges, f.items.length, f.total, nonDefaultStride, smallCtx);
      assertSliceEqual(shared, expected, 'non-default stride shared');
    }
  });
});

test('M1042 global full-table invariants and guard failures produce null on every segment with shared ctx', async () => {
  await withBaselineModules(({ baselineSlice, currentSlice, prepareCtx }) => {
    const base = makeSyntheticStream();
    const mutations = [
      ['middle rowStart non-contiguous', (f) => { f.ranges[4 * 2] += 1; }],
      ['middle rowStart off by -1', (f) => { f.ranges[5 * 2] -= 1; }],
      ['rowCount zero in middle', (f) => { f.ranges[3 * 2 + 1] = 0; }],
      ['rowCount zero in last row', (f) => { f.ranges[10 * 2 + 1] = 0; }],
      ['expectedStart != fullInstanceCount (-1)', (f) => { f.fullPacked.instanceCount -= 1; f.total -= 1; }],
      ['expectedStart != fullInstanceCount (+1)', (f) => { f.fullPacked.instanceCount += 1; f.total += 1; }],
      ['fullBuffer length short by one float', (f) => { f.buffer = f.buffer.subarray(0, f.buffer.length - 1); f.fullPacked.buffer = f.buffer; }],
      ['fullRanges length short', (f) => { f.ranges = f.ranges.subarray(0, f.ranges.length - 1); f.fullPacked.itemInstanceRanges = f.ranges; }],
      ['fullRangeCount mismatch', (f) => { f.fullPacked.itemInstanceRangeCount += 1; }],
      ['fullRanges plain Array', (f) => { f.ranges = Array.from(f.ranges); f.fullPacked.itemInstanceRanges = f.ranges; }],
      ['fullBuffer plain Array', (f) => { f.buffer = Array.from(f.buffer); f.fullPacked.buffer = f.buffer; }],
      ['fullInstanceCount negative', (f) => { f.total = -1; f.fullPacked.instanceCount = -1; }],
      ['fullInstanceCount non-integer', (f) => { f.total = 1.5; f.fullPacked.instanceCount = 1.5; }],
      ['instanceStream not kernel-expanded', (f) => { f.fullPacked.instanceStream = 'legacy'; }],
      ['missing instanceStream', (f) => { delete f.fullPacked.instanceStream; }],
      ['stride zero', (f) => { f.stride = 0; }],
      ['stride negative', (f) => { f.stride = -4; }],
      ['stride non-integer', (f) => { f.stride = 2.5; }],
    ];
    for (const [label, mutate] of mutations) {
      const f = makeSyntheticStream();
      f.stride = STRIDE;
      mutate(f);
      const rangeCount = f.fullPacked.itemInstanceRangeCount;
      const ctx = prepareCtx(f.plan, f.fullPacked, f.ranges, rangeCount, f.total, f.stride);
      assert.equal(ctx.ok, false, `${label}: prepareCtx must fail closed`);
      for (let s = 0; s < f.segs.length; s += 1) {
        const seg = f.segs[s];
        const expected = baselineSlice(f.plan, seg, f.fullPacked, f.buffer, f.ranges, rangeCount, f.total, f.stride);
        assert.equal(expected, null, `${label}: baseline seg ${s} null`);
        assertSliceEqual(
          currentSlice(f.plan, seg, f.fullPacked, f.buffer, f.ranges, rangeCount, f.total, f.stride, ctx),
          expected,
          `${label} seg ${s} shared`,
        );
        assertSliceEqual(
          currentSlice(f.plan, seg, f.fullPacked, f.buffer, f.ranges, rangeCount, f.total, f.stride),
          expected,
          `${label} seg ${s} standalone`,
        );
      }
    }
  });
});

test('M1042 segment-local failures stay isolated per segment when reusing one shared ctx', async () => {
  await withBaselineModules(({ baselineSlice, currentSlice, prepareCtx }) => {
    const f = makeSyntheticStream();
    const ctx = prepareCtx(f.plan, f.fullPacked, f.ranges, f.items.length, f.total, STRIDE);
    assert.equal(ctx.ok, true);
    const goodA = { drawItems: [{ item: f.items[0] }, { item: f.items[2] }] };
    const goodB = { drawItems: [{ item: f.items[10] }, { item: f.items[4] }] };
    const badCases = [
      ['entry.item not in fullItems', { drawItems: [{ item: f.items[0] }, { item: { kind: 999 } }] }],
      ['entry.item clone with equal fields not in fullItems', { drawItems: [{ item: { ...f.items[0] } }] }],
      ['entry null', { drawItems: [null] }],
      ['entry missing item', { drawItems: [{}] }],
      ['entry.item primitive', { drawItems: [{ item: 7 }] }],
      ['seg without drawItems array', {}],
      ['seg null', null],
    ];
    const sequence = [goodA, ...badCases.map(([, seg]) => seg), goodB];
    for (let i = 0; i < sequence.length; i += 1) {
      const seg = sequence[i];
      const expected = baselineSlice(f.plan, seg, f.fullPacked, f.buffer, f.ranges, f.items.length, f.total, STRIDE);
      const shared = currentSlice(f.plan, seg, f.fullPacked, f.buffer, f.ranges, f.items.length, f.total, STRIDE, ctx);
      const standalone = currentSlice(f.plan, seg, f.fullPacked, f.buffer, f.ranges, f.items.length, f.total, STRIDE);
      assertSliceEqual(shared, expected, `sequence[${i}] shared`);
      assertSliceEqual(standalone, expected, `sequence[${i}] standalone`);
    }
    for (const [label, badPlan] of [
      ['plan null', null],
      ['plan.items not array', { items: {} }],
    ]) {
      const expected = baselineSlice(badPlan, goodA, f.fullPacked, f.buffer, f.ranges, f.items.length, f.total, STRIDE);
      assertSliceEqual(
        currentSlice(badPlan, goodA, f.fullPacked, f.buffer, f.ranges, f.items.length, f.total, STRIDE, ctx),
        expected,
        label,
      );
    }
    const badFullPacked = { ...f.fullPacked, instanceStream: 'other' };
    const expectedFp = baselineSlice(f.plan, goodA, badFullPacked, f.buffer, f.ranges, f.items.length, f.total, STRIDE);
    assertSliceEqual(
      currentSlice(f.plan, goodA, badFullPacked, f.buffer, f.ranges, f.items.length, f.total, STRIDE, ctx),
      expectedFp,
      'fullPacked mismatch with stale ctx',
    );
    const replacedPlan = { ...f.plan, items: [...f.items].reverse() };
    const expectedRev = baselineSlice(replacedPlan, goodA, f.fullPacked, f.buffer, f.ranges, f.items.length, f.total, STRIDE);
    assertSliceEqual(
      currentSlice(replacedPlan, goodA, f.fullPacked, f.buffer, f.ranges, f.items.length, f.total, STRIDE, ctx),
      expectedRev,
      'replaced plan.items array ignores stale ctx map',
    );
  });
});

function f32Bits(value) {
  return new Uint32Array(new Float32Array([value]).buffer)[0] >>> 0;
}

function styleRow(fields, { bgColor = null, color = null, backdropRef = 0, border = null } = {}) {
  const row = encodeStyleRecordV2(fields);
  if (bgColor) {
    row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R] = f32Bits(bgColor[0]);
    row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G] = f32Bits(bgColor[1]);
    row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B] = f32Bits(bgColor[2]);
    row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A] = f32Bits(bgColor[3]);
  }
  if (color) {
    row[STYLE_V2_PAINT_WORD.COLOR_R] = f32Bits(color[0]);
    row[STYLE_V2_PAINT_WORD.COLOR_G] = f32Bits(color[1]);
    row[STYLE_V2_PAINT_WORD.COLOR_B] = f32Bits(color[2]);
    row[STYLE_V2_PAINT_WORD.COLOR_A] = f32Bits(color[3]);
  }
  if (border) {
    row[STYLE_V2_PAINT_WORD.BORDER_STYLE] = border.style ?? 1;
    row[STYLE_V2_PAINT_WORD.BORDER_COLOR_R] = f32Bits(border.color[0]);
    row[STYLE_V2_PAINT_WORD.BORDER_COLOR_G] = f32Bits(border.color[1]);
    row[STYLE_V2_PAINT_WORD.BORDER_COLOR_B] = f32Bits(border.color[2]);
    row[STYLE_V2_PAINT_WORD.BORDER_COLOR_A] = f32Bits(border.color[3]);
  }
  if (backdropRef) row[113] = backdropRef;
  return row;
}

function executeFixture(createFn, onSnapshot = null, packOptions = undefined, expectedCode = null) {
  const built = buildFixture(createFn, onSnapshot, packOptions);
  const res = built.runtime.renderFrame(0);
  if (expectedCode !== null) {
    assert.equal(res.rendered, false, JSON.stringify(res));
    assert.equal(res.code, expectedCode, JSON.stringify(res));
    assert.equal(res.phase, 'draw', JSON.stringify(res));
    assert.equal(built.runtime.getStats().failedFrames, 1);
  } else {
    assert.equal(res.rendered, true, JSON.stringify(res));
  }
  return { drawCalls: built.drawCalls, res };
}

function buildFixture(createFn, onSnapshot, packOptions) {
  const root = { nodeId: 1, tagName: 'BODY', nodeType: 1, childNodes: [] };
  const card = { nodeId: 2, tagName: 'DIV', nodeType: 1, childNodes: [], parentNode: root };
  const badge = { nodeId: 3, tagName: 'DIV', nodeType: 1, childNodes: [], parentNode: root };
  const badgeLabel = { nodeId: 31, nodeType: 3, textContent: 'BADGE', childNodes: [], parentNode: badge };
  const cta = { nodeId: 4, tagName: 'DIV', nodeType: 1, childNodes: [], parentNode: root };
  const ctaLabel = { nodeId: 41, nodeType: 3, textContent: 'CTA', childNodes: [], parentNode: cta };
  const deck = { nodeId: 5, tagName: 'DIV', nodeType: 1, childNodes: [], parentNode: root };
  const deckLabel = { nodeId: 51, nodeType: 3, textContent: 'DECK', childNodes: [], parentNode: deck };
  const footer = { nodeId: 6, nodeType: 3, textContent: 'FOOTER', childNodes: [], parentNode: root };
  badge.childNodes = [badgeLabel];
  cta.childNodes = [ctaLabel];
  deck.childNodes = [deckLabel];
  root.childNodes = [card, badge, cta, deck, footer];
  const white = [1, 1, 1, 1];
  const sideTables = createSideTables();
  for (const blur of [10, 8]) {
    sideTables.backdropFilters.push({
      steps: [{ kind: 1, value: blur, blur, offsetX: 0, offsetY: 0, color: [0, 0, 0, 0], resourceId: 0, shadowRef: 0 }],
    });
  }
  const rows = new Map([
    [root, styleRow({ display: 'block', width: 1000, height: 900 }, { bgColor: [0.02, 0.03, 0.05, 1] })],
    [card, styleRow(
      { display: 'block', width: 300, height: 80, borderTopWidth: 2, borderRightWidth: 4, borderBottomWidth: 6, borderLeftWidth: 8 },
      { bgColor: white, border: { style: 1, color: [1, 0.8, 0.2, 1] } },
    )],
    [badge, styleRow({ display: 'block', width: 320, height: 60 }, { bgColor: white, backdropRef: 1 })],
    [badgeLabel, styleRow({ display: 'inline', fontSize: 16 }, { color: white })],
    [cta, styleRow({ display: 'block', width: 460, height: 76 }, { bgColor: white, backdropRef: 2 })],
    [ctaLabel, styleRow({ display: 'inline', fontSize: 16 }, { color: white })],
    [deck, styleRow({ display: 'block', width: 460, height: 46 }, { bgColor: white, backdropRef: 2 })],
    [deckLabel, styleRow({ display: 'inline', fontSize: 16 }, { color: white })],
    [footer, styleRow({ display: 'inline', fontSize: 16 }, { color: white })],
  ]);
  const boxesMap = new Map([
    [root, { x: 0, y: 0, width: 1000, height: 900 }],
    [card, { x: 50, y: 100, width: 300, height: 80 }],
    [badge, { x: 50, y: 236, width: 320, height: 60 }],
    [badgeLabel, { x: 60, y: 250, width: 100, height: 20 }],
    [cta, { x: 50, y: 439, width: 460, height: 76 }],
    [ctaLabel, { x: 60, y: 460, width: 100, height: 20 }],
    [deck, { x: 50, y: 726, width: 460, height: 46 }],
    [deckLabel, { x: 60, y: 740, width: 100, height: 20 }],
    [footer, { x: 0, y: 850, width: 200, height: 20 }],
  ]);
  const drawCalls = [];
  const renderer = {
    beginFrame() {},
    drawPlan(input, packed, ctx) {
      drawCalls.push({ input, packed, ctx });
      return { drawCalls: 1, instanceCount: input.count, textureUploads: 0, drawMs: 0.1 };
    },
    endFrame() {},
  };
  const composite = {
    snapshot(ctx) {
      if (onSnapshot) onSnapshot(ctx, { drawCalls });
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
  const runtimeDeps = {
    unifiedCore: V5_CORE,
    styleResolver: {
      styleOf: (n) => rows.get(n) || null,
      resolveTree: () => resolvedRows(),
      resolveDirty: () => resolvedRows(),
      getStyleRecordV2: (n, pseudo) => (pseudo === undefined || pseudo === null ? rows.get(n) || null : null),
      getStyleRecordV2SideTables: () => sideTables,
    },
    layoutEngine: { layoutTree() { return { layoutOf: (n) => boxesMap.get(n) || null }; } },
    fontEngine: {
      layoutTree() {},
      layoutText(node) {
        if (node.nodeType !== 3) return null;
        return {
          runs: [{
            text: node.textContent,
            rect: [0, 0, 100, 20],
            glyphs: [{ rect: [0, 0, 10, 20], uvs: [0, 0, 0.1, 1], textureRef: 1 }],
          }],
        };
      },
    },
    renderer,
    composite,
    viewport: { width: 1000, height: 900 },
    now: () => 1000,
  };
  if (packOptions !== undefined) runtimeDeps.packOptions = packOptions;
  const runtime = createFn(runtimeDeps);
  runtime.init({ root });
  return { runtime, drawCalls };
}

function assertDrawCallStreamsEqual(actualCalls, expectedCalls, label) {
  assert.equal(actualCalls.length, expectedCalls.length, `${label}: draw call count`);
  assert.ok(actualCalls.length >= 4, `${label}: multi-segment frame`);
  for (let i = 0; i < expectedCalls.length; i += 1) {
    const a = actualCalls[i];
    const b = expectedCalls[i];
    assert.deepStrictEqual(Object.keys(a.packed), Object.keys(b.packed), `${label} seg ${i} packed keys`);
    for (const key of Object.keys(b.packed)) {
      if (key === 'meta') continue;
      assert.deepStrictEqual(a.packed[key], b.packed[key], `${label} seg ${i} packed.${key}`);
    }
    assert.deepStrictEqual(a.packed.meta, b.packed.meta, `${label} seg ${i} packed.meta values`);
    assert.deepStrictEqual(a.input.items, b.input.items, `${label} seg ${i} input.items`);
    assert.equal(a.input.count, b.input.count, `${label} seg ${i} input.count`);
    assert.equal(a.ctx.segmentIndex, b.ctx.segmentIndex, `${label} seg ${i} segmentIndex`);
  }
}

test('ADR-037 end-to-end segmented draws fail closed on stream corruption or custom writer (clean path matches baseline)', async () => {
  await withBaselineModules(({ baselineRuntime }) => {
    const cleanBase = executeFixture(baselineRuntime);
    const cleanCur = executeFixture(createAirRuntime);
    assertDrawCallStreamsEqual(cleanCur.drawCalls, cleanBase.drawCalls, 'clean');
    assert.ok(cleanCur.drawCalls.every((c) => c.packed.instanceStream === KERNEL_EXPANDED_INSTANCE_STREAM), 'clean frame slices every segment');

    const scenarios = [
      ['non-contiguous rowStart after seg 0', (ctx) => { ctx.packed.itemInstanceRanges[4] += 1; }],
      ['rowCount=0 after seg 0', (ctx) => { ctx.packed.itemInstanceRanges[5] = 0; }],
      ['non-kernel instanceStream after seg 0', (ctx) => { delete ctx.packed.instanceStream; }],
      ['instanceCount drift after seg 0', (ctx) => { ctx.packed.instanceCount -= 1; }],
      ['itemInstanceRangeCount drift after seg 0', (ctx) => { ctx.packed.itemInstanceRangeCount += 1; }],
      ['short itemInstanceRanges after seg 0', (ctx) => { ctx.packed.itemInstanceRanges = ctx.packed.itemInstanceRanges.subarray(0, ctx.packed.itemInstanceRanges.length - 2); }],
      ['short fullBuffer after seg 0', (ctx) => { ctx.packed.buffer = ctx.packed.buffer.subarray(0, ctx.packed.buffer.length - 4); }],
    ];
    for (const [label, corrupt] of scenarios) {
      const makeHook = () => {
        let fired = false;
        return (ctx) => {
          if (!fired) { fired = true; corrupt(ctx); }
        };
      };
      const b = executeFixture(baselineRuntime, makeHook());
      const c = executeFixture(createAirRuntime, makeHook(), undefined, RUNTIME_KERNEL_ERROR_CODES.SEGMENT_STREAM_SLICE_FAILED);
      assert.ok(b.drawCalls.length >= 4, `${label}: baseline fallback used to draw all segments`);
      assert.equal(c.drawCalls.length, 1, `${label}: only seg 0 drew before fail-closed abort`);
      assert.equal(c.drawCalls[0].packed.instanceStream, KERNEL_EXPANDED_INSTANCE_STREAM, `${label}: seg0 stays sliced`);
      for (let m = 0; m < c.drawCalls[0].packed.meta.length; m += 1) {
        assert.equal(c.drawCalls[0].packed.meta[m], c.drawCalls[0].input.items[m], `${label}: seg0 meta mirrors its plan items by reference`);
      }
    }

    const customWriter = (target, offset, fields) => {
      target[offset] = (fields.aPosSize ? fields.aPosSize[0] : 0) + 1000;
    };
    const bCustom = executeFixture(baselineRuntime, null, { writeInstance: customWriter });
    const cCustom = executeFixture(createAirRuntime, null, { writeInstance: customWriter }, RUNTIME_KERNEL_ERROR_CODES.SEGMENT_STREAM_SLICE_FAILED);
    assert.ok(bCustom.drawCalls.length >= 4, 'baseline custom writer re-packed segments');
    assert.equal(cCustom.drawCalls.length, 0, 'custom writer fails closed before any segment draws');
  });
});

test('M1042 r1 P1: in-place plan.items element replace/swap with unchanged array ref rebuilds shared Map like baseline', async () => {
  await withBaselineModules(({ baselineSlice, currentSlice, prepareCtx }) => {
    const runSeq = (label, steps) => {
      const f = makeSyntheticStream();
      const ctx = prepareCtx(f.plan, f.fullPacked, f.ranges, f.items.length, f.total, STRIDE);
      assert.equal(ctx.ok, true);
      for (let i = 0; i < steps.length; i += 1) {
        const { mutate, seg } = steps[i](f, i);
        void mutate;
        const expected = baselineSlice(f.plan, seg, f.fullPacked, f.buffer, f.ranges, f.items.length, f.total, STRIDE);
        const shared = currentSlice(f.plan, seg, f.fullPacked, f.buffer, f.ranges, f.items.length, f.total, STRIDE, ctx);
        assertSliceEqual(shared, expected, `${label} step ${i} shared`);
        assert.equal(shared === null, expected === null, `${label} step ${i} null parity`);
      }
    };

    runSeq('replace plan.items[2] old/new drawItems refs', [
      (f) => ({ seg: { drawItems: [{ item: f.items[0] }, { item: f.items[4] }] } }),
      (f) => {
        const oldItem = f.items[2];
        const freshItem = { kind: 77, rect: [50, 60, 70, 80], tag: 'replacement' };
        f.plan.items[2] = freshItem;
        assert.equal(f.plan.items, f.items, 'same plan.items array reference');
        assert.equal(f.items[2], freshItem, 'in-place element replace');
        f.segOldRef = { drawItems: [{ item: oldItem }, { item: f.items[0] }] };
        f.segNewRef = { drawItems: [{ item: freshItem }, { item: f.items[4] }] };
        return { seg: f.segOldRef };
      },
      (f) => ({ seg: f.segNewRef }),
      (f) => ({ seg: { drawItems: [{ item: f.items[4] }, { item: f.items[10] }] } }),
    ]);

    runSeq('swap plan.items[0] and plan.items[4] in place repeatedly', [
      (f) => ({ seg: { drawItems: [{ item: f.items[0] }, { item: f.items[4] }] } }),
      (f) => {
        const tmp = f.plan.items[0];
        f.plan.items[0] = f.plan.items[4];
        f.plan.items[4] = tmp;
        return { seg: { drawItems: [{ item: f.items[4] }, { item: f.items[0] }, { item: f.items[2] }] } };
      },
      (f) => {
        const tmp = f.plan.items[1];
        f.plan.items[1] = f.plan.items[10];
        f.plan.items[10] = tmp;
        return { seg: { drawItems: [{ item: f.items[1] }, { item: f.items[10] }] } };
      },
    ]);

    runSeq('replace then restore original reference across many segments', [
      (f) => {
        f.saved = f.plan.items[5];
        f.plan.items[5] = { kind: 55, tag: 'temp' };
        return { seg: { drawItems: [{ item: f.saved }] } };
      },
      (f) => {
        f.plan.items[5] = f.saved;
        return { seg: { drawItems: [{ item: f.saved }, { item: f.items[2] }] } };
      },
      (f) => ({ seg: { drawItems: [{ item: f.items[2] }] } }),
    ]);
  });
});

test('M1042 r1 P1: outer segment loop hooks mutating ctx.plan.items in place match fixed-sha baseline per segment', async () => {
  await withBaselineModules(({ baselineRuntime }) => {
    const pickDrawIndices = (plan, count) => {
      const segs = planBackdropDrawSegments(plan);
      const out = [];
      for (const seg of segs) {
        for (const entry of seg.drawItems) {
          if (entry && entry.item && Number.isInteger(entry.fullIndex) && !out.includes(entry.fullIndex)) {
            out.push(entry.fullIndex);
            if (out.length === count) return out;
          }
        }
      }
      return out;
    };
    const scenarios = [
      ['hook replaces later-segment item in place after seg 0 (old seg.drawItems ref falls back)', (ctx, fired) => {
        if (fired.n === 0) {
          fired.n += 1;
          const idx = pickDrawIndices(ctx.plan, 3)[1];
          fired.targetIndex = idx;
          ctx.plan.items[idx] = { ...ctx.plan.items[idx], tag: 'replaced-in-place' };
        }
      }],
      ['hook swaps two draw items in place after seg 0 (ranges/buffer order changes)', (ctx, fired) => {
        if (fired.n === 0) {
          fired.n += 1;
          const idxs = pickDrawIndices(ctx.plan, 3);
          const a = idxs[1];
          const b = idxs[2];
          const tmp = ctx.plan.items[a];
          ctx.plan.items[a] = ctx.plan.items[b];
          ctx.plan.items[b] = tmp;
        }
      }],
      ['hook mutates plan.items on every segment boundary consecutively', (ctx, fired) => {
        fired.n += 1;
        const idxs = pickDrawIndices(ctx.plan, 4);
        const slot = idxs[fired.n % idxs.length];
        ctx.plan.items[slot] = { ...ctx.plan.items[slot], tag: `step-${fired.n}` };
      }],
    ];
    for (const [label, mutateHook] of scenarios) {
      const makeHook = () => {
        const state = { n: 0, targetIndex: -1 };
        return (ctx) => { mutateHook(ctx, state); };
      };
      const b = executeFixture(baselineRuntime, makeHook());
      const c = executeFixture(createAirRuntime, makeHook());
      assertDrawCallStreamsEqual(c.drawCalls, b.drawCalls, label);
      assert.ok(c.drawCalls[0].packed.instanceStream === KERNEL_EXPANDED_INSTANCE_STREAM, `${label}: seg0 sliced before hook`);
    }
  });
});
