// M1079 RTSTREAMSCANOPT: sliceKernelStreamForSegment and scanTextContents
// differential parity against pinned 40-char BASELINE_SHA oracle, golden sha256
// digest, export list / fn.length surface pins, and mutation negative cases.
// Pure Node; loads committed ABI 5 wasm from crates/audit-core/dist read-only.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createAirRuntime, planBackdropDrawSegments, createSegmentDrawPlan, RUNTIME_EXPORTS } from '../../src/air-runtime/runtime.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';

const BASELINE_SHA = '1202bf096488fd98496b4f1bf36e58d7488f3a3c';
const GOLDEN_CORPUS_SHA256 = '8b9ffd3a9fa32edd64118d6aa8aab227212145f39721e6c818093811428ac77a';
const MODULE_REL = 'src/air-runtime/runtime.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE_ROOT = path.resolve(HERE, '..', '..');
const WASM_BYTES = new Uint8Array(fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));

const EXPECTED_PUBLIC_EXPORTS = [
  'RUNTIME_EXPORTS',
  'RUNTIME_KERNEL_ERROR_CODES',
  'RuntimeRenderPlanKernelError',
  'computeStickyDisplacement',
  'createAirRuntime',
  'createSegmentDrawPlan',
  'normalizeStickyMeta',
  'planBackdropDrawSegments',
  'readStyleRecordV2Metrics',
];

function materialiseRuntime(source, tag) {
  const moduleDir = path.join(WORKTREE_ROOT, 'src', 'air-runtime');
  const rewritten = source.replace(
    /(from\s+['"])(\.{1,2}\/[^'"]+)(['"])/g,
    (_m, pre, spec, post) => pre + pathToFileURL(path.resolve(moduleDir, spec)).href + post,
  );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1079-' + tag + '-'));
  const file = path.join(dir, 'runtime.mjs');
  fs.writeFileSync(
    file,
    rewritten + '\nexport { sliceKernelStreamForSegment as __m1079Slice, prepareKernelStreamSliceContext as __m1079PrepareCtx };\n',
    'utf8',
  );
  return { dir, file, url: pathToFileURL(file).href };
}

const baseSrc = execFileSync('git', ['show', BASELINE_SHA + ':' + MODULE_REL], {
  cwd: WORKTREE_ROOT,
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
});
assert.match(BASELINE_SHA, /^[0-9a-f]{40}$/);
const curSrc = fs.readFileSync(path.join(WORKTREE_ROOT, MODULE_REL), 'utf8');
const basePkg = materialiseRuntime(baseSrc, 'base');
const curPkg = materialiseRuntime(curSrc, 'cur');
const baseline = await import(basePkg.url);
const currentMod = await import(curPkg.url);
test.after(() => {
  for (const pkg of [basePkg, curPkg]) {
    try { fs.rmSync(pkg.dir, { recursive: true, force: true }); } catch {}
  }
});

function toProbeMod(ns, sliceFn) {
  return {
    ...ns,
    __m1079Slice: sliceFn,
    __m1079PrepareCtx: ns.__m1079PrepareCtx,
    __m1079WasmBytes: WASM_BYTES,
  };
}
function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

test('M1079 export surface and fn.length stay unchanged', () => {
  assert.deepEqual(Object.keys(currentMod).filter((k) => !k.startsWith('__m1079')).sort(), EXPECTED_PUBLIC_EXPORTS);
  assert.deepEqual(Object.keys(baseline).filter((k) => !k.startsWith('__m1079')).sort(), EXPECTED_PUBLIC_EXPORTS);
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
  assert.equal(currentMod.createAirRuntime.length, baseline.createAirRuntime.length);
  assert.equal(currentMod.planBackdropDrawSegments.length, baseline.planBackdropDrawSegments.length);
  assert.equal(currentMod.createSegmentDrawPlan.length, baseline.createSegmentDrawPlan.length);
  assert.equal(currentMod.__m1079Slice.length, baseline.__m1079Slice.length);
  assert.equal(currentMod.__m1079Slice.length, 8);
  assert.equal(currentMod.__m1079PrepareCtx.length, baseline.__m1079PrepareCtx.length);
  assert.equal(currentMod.__m1079PrepareCtx.length, 6);
});

test('M1079 sliceKernelStreamForSegment and scanTextContents match pinned BASELINE_SHA and golden sha256', () => {
  const baseOut = runDifferentialCorpus(createHash, toProbeMod(baseline, baseline.__m1079Slice));
  const curOut = runDifferentialCorpus(createHash, toProbeMod(currentMod, currentMod.__m1079Slice));
  assert.deepStrictEqual(curOut, baseOut);
  assert.equal(sha256Hex(JSON.stringify(baseOut)), GOLDEN_CORPUS_SHA256);
  assert.equal(sha256Hex(JSON.stringify(curOut)), GOLDEN_CORPUS_SHA256);

  assert.ok(curOut.slice.some((r) => r.r !== null && r.r.ranges.length > 0), "non-empty slice cases exercised");
  assert.ok(curOut.slice.some((r) => r.r !== null && r.r.ranges.length === 0), "empty slice segments exercised");
  assert.ok(curOut.slice.some((r) => r.neg && r.r === null), "validation failures return null");
  assert.ok(curOut.sliceEndToEnd[0].drawPacked.length > 0, "multi-segment runtime draw frames exercised end-to-end");
  assert.ok(curOut.slice.some((r) => !r.neg && r.ctxKind === "good" && r.r !== null && r.r.ranges.length >= 4), "shared-context multi-item slices exercised");
});

test('M1079 mutation negative cases diverge from baseline digest and fail pairwise parity', async () => {
  const baseOut = runDifferentialCorpus(createHash, toProbeMod(baseline, baseline.__m1079Slice));
  const baseSha = sha256Hex(JSON.stringify(baseOut));
  assert.equal(baseSha, GOLDEN_CORPUS_SHA256);

  // 1. Slice wrapper mutant: corrupt local range count of first row and bump instanceCount.
  const baseSlice = baseline.__m1079Slice;
  const corruptSlice = (plan, seg, fullPacked, fullBuffer, fullRanges, fullRangeCount, fullInstanceCount, stride, sharedCtx) => {
    const r = baseSlice(plan, seg, fullPacked, fullBuffer, fullRanges, fullRangeCount, fullInstanceCount, stride, sharedCtx);
    if (r && r.itemInstanceRanges.length >= 2) {
      const ranges = new Uint32Array(r.itemInstanceRanges);
      ranges[1] += 1;
      return { ...r, itemInstanceRanges: ranges, instanceCount: r.instanceCount + 1 };
    }
    return r;
  };
  const sliceMutOut = runDifferentialCorpus(createHash, toProbeMod(baseline, corruptSlice));
  assert.equal(sha256Hex(JSON.stringify(sliceMutOut)) === baseSha, false, 'slice range mutation must change digest');
  assert.notDeepStrictEqual(sliceMutOut, baseOut);

  // 2. Slice wrapper mutant: fabricate empty non-null slice instead of returning null on invalid draw items.
  const laxSlice = (plan, seg, fullPacked, fullBuffer, fullRanges, fullRangeCount, fullInstanceCount, stride, sharedCtx) => {
    const r = baseSlice(plan, seg, fullPacked, fullBuffer, fullRanges, fullRangeCount, fullInstanceCount, stride, sharedCtx);
    if (r === null && plan && seg && Array.isArray(seg.drawItems) && seg.drawItems.some((e) => e && e.item && typeof e.item === "object")) {
      return { fabricatedNullFallback: true, rangesMarker: null };
    }
    return r;
  };
  const laxOut = runDifferentialCorpus(createHash, toProbeMod(baseline, laxSlice));
  assert.equal(sha256Hex(JSON.stringify(laxOut)) === baseSha, false);
  assert.notDeepStrictEqual(laxOut, baseOut);
  assert.ok(laxOut.slice.some((row, i) => JSON.stringify(row) !== JSON.stringify(baseOut.slice[i])));

  // 3. Source-level mutant check on current runtime module text (proves pinned sha sensitivity to body mutations).
  const mutatedSliceSrc = curSrc.replace("if (segStarts[p] * stride !== endFloat) break;", "if (false) break;");
  assert.notEqual(mutatedSliceSrc, curSrc, 'slice contiguous-run mutant anchor exists');
  const mutPkg = materialiseRuntime(mutatedSliceSrc, 'mut');
  try {
    const mutMod = await import(mutPkg.url);
    const mutFull = runDifferentialCorpus(createHash, toProbeMod(mutMod, mutMod.__m1079Slice));
    assert.notEqual(sha256Hex(JSON.stringify(mutFull)), baseSha);
    assert.notDeepStrictEqual(mutFull, baseOut);
  } finally {
    try { fs.rmSync(mutPkg.dir, { recursive: true, force: true }); } catch {}
  }
});

test('M1079 explicit non-dividing stride slice checks and scan dirty negative control', async () => {
  const itemA = { kind: 1, tag: "a" };
  const itemB = { kind: 2, tag: "b" };
  const itemC = { kind: 3, tag: "c" };
  const ranges = new Uint32Array([0, 1, 1, 2, 3, 3]);
  const buf = new Float32Array(6 * 7);
  for (let i = 0; i < buf.length; i++) buf[i] = i * 0.5;
  const fp = { instanceStream: "kernel-expanded", buffer: buf, instanceCount: 6, gradTable: { g: 1 }, clipTable: { c: 1 } };
  const p = { items: [itemA, itemB, itemC], gradTable: null };
  const stride = 7;
  const segNonDiv = { drawItems: [{ item: itemC }, { item: itemA }] };
  const expectedSlice = baseline.__m1079Slice(p, segNonDiv, fp, buf, ranges, 3, 6, stride);
  const gotSlice = currentMod.__m1079Slice(p, segNonDiv, fp, buf, ranges, 3, 6, stride);
  assert.deepStrictEqual(gotSlice, expectedSlice);
  assert.deepStrictEqual(Object.keys(gotSlice), ["buffer", "instanceCount", "strideFloats", "byteLength", "floatLength", "gradTable", "clipTable", "meta", "instanceStream", "itemInstanceRanges", "itemInstanceRangeCount"]);
  const expectedBuf = [];
  for (let i = 3 * stride; i < 6 * stride; i++) expectedBuf.push(i * 0.5);
  for (let i = 0; i < stride; i++) expectedBuf.push(i * 0.5);
  assert.deepStrictEqual(Array.from(gotSlice.buffer), expectedBuf);
  assert.deepStrictEqual(Array.from(gotSlice.itemInstanceRanges), [0, 3, 3, 1]);
  assert.equal(gotSlice.meta[0], itemC);
  assert.equal(gotSlice.meta[1], itemA);
  assert.equal(gotSlice.gradTable, null, "plan.gradTable null (defined) takes precedence over fullPacked.gradTable");
  const pUndefGrad = { items: [itemA, itemB, itemC] };
  assert.equal(currentMod.__m1079Slice(pUndefGrad, segNonDiv, fp, buf, ranges, 3, 6, stride).gradTable, fp.gradTable);
  assert.equal(currentMod.__m1079Slice(p, { drawItems: [{ item: { ...itemA } }] }, fp, buf, ranges, 3, 6, stride), null);
  assert.equal(currentMod.__m1079Slice(p, { drawItems: [null] }, fp, buf, ranges, 3, 6, stride), null);
  const ctx = currentMod.__m1079PrepareCtx(p, fp, ranges, 3, 6, stride);
  assert.equal(ctx.ok, true);
  assert.equal(currentMod.__m1079Slice(p, { drawItems: [{ item: { ...itemB } }] }, fp, buf, ranges, 3, 6, stride, ctx), null);
  assert.deepStrictEqual(currentMod.__m1079Slice(p, segNonDiv, fp, buf, ranges, 3, 6, stride, ctx), expectedSlice);

  // scanTextContents negative control: same text mutation -> clean render; mutant wrapper that hides mutation from font layout
  // still must trigger dirty layout, proving scan compares text strings directly and not downstream layout caches.
  const runScanOnce = (api) => {
    const t = { nodeType: 3, nodeId: 500, tagName: "#TEXT", textContent: "初始中文 🚀" };
    const t2 = { nodeType: 3, nodeId: 501, tagName: "#TEXT", textContent: "second\u00A0line\uD800" };
    const root = { nodeType: 1, nodeId: 1, tagName: "DIV", childNodes: [t, t2] };
    const boxes = new Map([[root, { x: 0, y: 0, width: 200, height: 60 }], [t, { x: 0, y: 0, width: 100, height: 20 }], [t2, { x: 0, y: 20, width: 100, height: 20 }]]);
    const rows = new Map([[root, encodeStyleRecordV2({ display: "block", width: 200, height: 60 })]]);
    const tables = createSideTables();
    const seenDirty = [];
    const inst = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {});
    const rt = api.createAirRuntime({
      renderPlanCore: { exports: Object.fromEntries(Object.entries(inst.exports)), memory: inst.exports.memory },
      styleResolver: {
        styleOf: (n) => rows.get(n) || null,
        resolveTree: () => ({ styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables }),
        resolveDirty: (nodes) => ({ styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables, recomputedNodes: Array.isArray(nodes) ? nodes : [root], recomputedCount: rows.size }),
        getStyleRecordV2: (n, pseudo) => (pseudo !== undefined && pseudo !== null ? null : (rows.get(n) || null)),
        getStyleRecordV2SideTables: () => tables,
      },
      layoutEngine: {
        layoutTree(_r, opts) {
          if (opts && Array.isArray(opts.dirtyNodes)) seenDirty.push(opts.dirtyNodes.map((n) => n.nodeId));
          return { layoutOf: (n) => boxes.get(n) || null };
        },
        layoutOf: (n) => boxes.get(n) || null,
      },
      fontEngine: { layoutTree() {}, layoutText(node) { return node && node.nodeType === 3 ? { runs: [{ text: node.textContent, rect: [0, 0, 80, 16] }] } : null; } },
      renderer: { beginFrame() {}, drawPlan() { return { drawCalls: 1, instanceCount: 1, drawMs: 0.1, textureUploads: 0 }; }, endFrame() {} },
      viewport: { width: 320, height: 240, dpr: 1 },
      now: (() => { let c = 10; return () => ++c; })(),
    });
    rt.init({ root });
    const r1 = rt.renderFrame(16);
    t.textContent = "静默修改😀\u2003样式: font-weight: bold;";
    const r2 = rt.renderFrame(32);
    const r3 = rt.renderFrame(48);
    rt.stop();
    return { r1Rendered: r1.rendered, r2Rendered: r2.rendered, r2RenderOnly: r2.renderOnly, r3Reason: r3.reason, seenDirty };
  };
  const cleanScan = runScanOnce(baseline);
  const curScan = runScanOnce({ ...currentMod });
  assert.deepStrictEqual(curScan, cleanScan);
  assert.equal(curScan.r2Rendered, true);
  assert.equal(curScan.r2RenderOnly, false);
  assert.equal(curScan.r3Reason, "clean");
  assert.ok(curScan.seenDirty.some((d) => d.includes(500)));

  // Text source-mutation check: removing textDirty comparison (`if (textContentSnapshot.get(node) === text) continue;`)
  // breaks promoteChangedTextNodes and is caught by comparing mutated module output.
  const scanMutSrc = curSrc.replace("if (textContentSnapshot.get(node) === text) continue;", "if (false) continue;");
  assert.notEqual(scanMutSrc, curSrc);
  const scanMutPkg = materialiseRuntime(scanMutSrc, "scan-mut");
  try {
    const scanMutMod = await import(scanMutPkg.url);
    const mutScan = runScanOnce(scanMutMod);
    assert.notDeepStrictEqual(mutScan, cleanScan);
  } finally {
    try { fs.rmSync(scanMutPkg.dir, { recursive: true, force: true }); } catch {}
  }
});

export function runDifferentialCorpus(createHash, mod) {
  const hashBuf = (buf) => createHash('sha256').update(Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)).digest('hex');
  const sliceFn = mod.__m1079Slice;
  const prepFn = mod.__m1079PrepareCtx;
  const STRIDE_STD = 40;
  const KERNEL_STREAM = 'kernel-expanded';
  const out = { surface: {}, slice: [], sliceEndToEnd: [], scan: [] };

  const sliceSig = (r) => {
    if (r === null) return null;
    if (typeof r !== 'object') return { nonObject: typeof r, value: String(r) };
    const sig = {
      keys: Object.keys(r),
      bufferType: r.buffer && r.buffer.constructor ? r.buffer.constructor.name : typeof r.buffer,
      bufferLen: r.buffer ? r.buffer.length : -1,
      bufferSha: r.buffer && r.buffer.length >= 0 ? hashBuf(r.buffer) : null,
      instanceCount: r.instanceCount,
      strideFloats: r.strideFloats,
      byteLength: r.byteLength,
      floatLength: r.floatLength,
      gradTag: r.gradTable && typeof r.gradTable === 'object' ? r.gradTable.tag : (r.gradTable === undefined ? '__undef' : r.gradTable),
      hasClip: 'clipTable' in r,
      clipTag: 'clipTable' in r ? (r.clipTable && typeof r.clipTable === 'object' ? r.clipTable.tag : r.clipTable) : undefined,
      metaNodeIds: Array.isArray(r.meta) ? r.meta.map((m) => (m && typeof m === 'object' ? m.nodeId : m)) : null,
      instanceStream: r.instanceStream,
      rangeType: r.itemInstanceRanges && r.itemInstanceRanges.constructor ? r.itemInstanceRanges.constructor.name : typeof r.itemInstanceRanges,
      ranges: r.itemInstanceRanges ? Array.from(r.itemInstanceRanges) : null,
      itemInstanceRangeCount: r.itemInstanceRangeCount,
    };
    return sig;
  };

  const buildStream = (nItems, stride, seedOffset = 0, emptyPlan = false) => {
    const items = [];
    if (!emptyPlan) {
      const dupItem = { kind: 7, nodeId: 90000 + seedOffset, tag: 'dup-item' };
      for (let i = 0; i < nItems; i += 1) {
        const k = i + seedOffset;
        let item;
        if (k % 19 === 0) item = { kind: 50, nodeId: 1000 + k, role: 'filter', filterState: { steps: [{ kind: 1 }] } };
        else if (k % 23 === 0) item = { kind: 51, nodeId: 1000 + k, role: 'FILTER_FILTER', filter: { filterAlpha: 0.5 } };
        else if (k % 31 === 0) item = { kind: 52, nodeId: 1000 + k, role: 'filter' };
        else if (k % 29 === 0) item = { kind: 53, nodeId: 1000 + k, role: 'group-open' };
        else if (k % 37 === 0) item = { kind: 54, nodeId: 1000 + k, groupBoundary: 'close' };
        else if (k % 41 === 0) item = { kind: 55, nodeId: 1000 + k, groupBoundary: 'open' };
        else if (k % 53 === 0 && items.length > 3) item = items[items.length - 3];
        else item = { kind: 1 + (k % 4), nodeId: 1000 + k, rect: [k, k + 1, 12, 8], texOrAtlasPage: k % 5 };
        items.push(item);
      }
      if (nItems > 6) {
        items.push(dupItem, null, dupItem);
      }
    }
    const n = items.length;
    const counts = [];
    let total = 0;
    for (let i = 0; i < n; i += 1) {
      const c = (i % 4) + 1;
      counts.push(c);
      total += c;
    }
    const ranges = new Uint32Array(n * 2);
    let acc = 0;
    for (let i = 0; i < n; i += 1) {
      ranges[i * 2] = acc;
      ranges[i * 2 + 1] = counts[i];
      acc += counts[i];
    }
    const buffer = new Float32Array(total * stride);
    for (let i = 0; i < buffer.length; i += 1) buffer[i] = ((i * 7 + seedOffset) % 113) * 0.25 - 40;
    const fullPacked = {
      instanceStream: KERNEL_STREAM,
      buffer,
      instanceCount: total,
      strideFloats: stride,
      itemInstanceRanges: ranges,
      itemInstanceRangeCount: n,
      gradTable: { tag: 'full-grad', id: seedOffset },
      clipTable: { tag: 'full-clip', id: seedOffset },
    };
    const plan = { items, gradTable: { tag: 'plan-grad', id: seedOffset } };
    const segs = [];
    if (n > 0) {
      segs.push({ drawItems: [] });
      segs.push({ drawItems: [{ item: items[0], fullIndex: 999 }, { item: items[n - 1], fullIndex: -5 }] });
      segs.push({ drawItems: items.filter((it) => it && (it.role === 'filter' || it.groupBoundary || it.role === 'group-open')).map((item) => ({ item })) });
      const step = Math.max(1, Math.floor(n / 5));
      for (let s = 0; s < 6; s += 1) {
        const start = Math.floor((s * n) / 6);
        const end = Math.floor(((s + 1) * n) / 6);
        const drawItems = [];
        for (let i = end - 1; i >= start; i -= 1) drawItems.push({ item: items[i], fullIndex: i });
        segs.push({ drawItems, backdropItems: [], filterItems: [] });
      }
      const rotated = items.slice(step).concat(items.slice(0, step));
      segs.push({ drawItems: rotated.map((item, idx) => ({ item, fullIndex: idx })) });
      if (n > 2) segs.push({ drawItems: [{ item: items[1] }, { item: items[1] }, { item: items[2] }] });
    } else {
      segs.push({ drawItems: [] });
    }
    return { items, plan, fullPacked, ranges, buffer, total, stride, segs };
  };

  out.surface.fnLengths = {
    createAirRuntime: mod.createAirRuntime.length,
    createSegmentDrawPlan: mod.createSegmentDrawPlan.length,
    planBackdropDrawSegments: mod.planBackdropDrawSegments.length,
    sliceKernelStreamForSegment: sliceFn.length,
    prepareKernelStreamSliceContext: prepFn.length,
  };
  out.surface.publicExportKeys = Object.keys(mod).filter((k) => !k.startsWith('__m1079')).sort();
  out.surface.runtimeExportKeys = Object.keys(mod.RUNTIME_EXPORTS).sort();

  const streamConfigs = [
    [0, 40, 0, true],
    [1, 40, 1, false],
    [4, 7, 2, false],
    [17, 13, 3, false],
    [43, 3, 4, false],
    [65, 40, 5, false],
    [38, 1, 6, false],
    [53, 28, 7, false],
  ];
  for (const [nItems, stride, seed, emptyPlan] of streamConfigs) {
    const f = buildStream(nItems, stride, seed, emptyPlan);
    const goodCtx = prepFn(f.plan, f.fullPacked, f.ranges, f.items.length, f.total, stride);
    const handCtx = {
      ok: true,
      fullIndexByItem: new Map(f.items.filter((it) => it && typeof it === 'object').map((it, idx) => [it, f.items.indexOf(it)])),
      fullItems: f.items,
      fullItemsSnapshot: f.items.slice(),
    };
    const wrongMapCtx = {
      ok: true,
      fullIndexByItem: new Map(f.items.filter((it) => it && typeof it === 'object').map((it, idx) => [it, (idx + 3) % Math.max(1, f.items.length)])),
      fullItems: f.items,
      fullItemsSnapshot: f.items.slice(),
    };
    const ctxVariants = [null, { ok: false }, goodCtx, handCtx];
    for (const ctx of ctxVariants) {
      for (let s = 0; s < f.segs.length; s += 1) {
        const r = sliceFn(f.plan, f.segs[s], f.fullPacked, f.buffer, f.ranges, f.items.length, f.total, stride, ctx);
        out.slice.push({ cfg: [nItems, stride, seed], ctxKind: ctx === null ? 'null' : (ctx === goodCtx ? 'good' : (ctx === handCtx ? 'hand' : 'bad')), s, r: sliceSig(r) });
      }
    }
    // Stale ctx after in-place mutation of plan.items (shared ctx must rebuild)
    const staleCtx = prepFn(f.plan, f.fullPacked, f.ranges, f.items.length, f.total, stride);
    if (f.items.length > 3) {
      const saved = f.items[2];
      const fresh = { kind: 99, nodeId: 777000 + seed, tag: 'fresh-replacement' };
      f.items[2] = fresh;
      const segOld = { drawItems: [{ item: saved }, { item: f.items[1] }] };
      const segNew = { drawItems: [{ item: fresh }, { item: f.items[1] }] };
      out.slice.push({ stale: 'old-ref', r: sliceSig(sliceFn(f.plan, segOld, f.fullPacked, f.buffer, f.ranges, f.items.length, f.total, stride, staleCtx)) });
      out.slice.push({ stale: 'new-ref', r: sliceSig(sliceFn(f.plan, segNew, f.fullPacked, f.buffer, f.ranges, f.items.length, f.total, stride, staleCtx)) });
      out.slice.push({ stale: 'old-ref-again', r: sliceSig(sliceFn(f.plan, segOld, f.fullPacked, f.buffer, f.ranges, f.items.length, f.total, stride, staleCtx)) });
      f.items[2] = saved;
      // Mutate handCtx.fullIndexByItem contents while snapshot unchanged: slice trusts ctx map like baseline
      const customOrdMap = new Map(handCtx.fullIndexByItem);
      for (const [k, v] of customOrdMap) customOrdMap.set(k, (v + 1) % f.items.length);
      const shiftedCtx = { ok: true, fullIndexByItem: customOrdMap, fullItems: f.items, fullItemsSnapshot: f.items.slice() };
      void wrongMapCtx;
      out.slice.push({ stale: 'custom-ord-map', r: sliceSig(sliceFn(f.plan, segNew, f.fullPacked, f.buffer, f.ranges, f.items.length, f.total, stride, shiftedCtx)) });
    }
    // gradTable / clipTable precedence variants
    const fpNoGrad = { ...f.fullPacked };
    delete fpNoGrad.gradTable;
    delete fpNoGrad.clipTable;
    const pNoGrad = { items: f.items };
    out.slice.push({ grad: 'neither', r: sliceSig(sliceFn(pNoGrad, f.segs[1] || { drawItems: [] }, fpNoGrad, f.buffer, f.ranges, f.items.length, f.total, stride)) });
    out.slice.push({ grad: 'full-only', r: sliceSig(sliceFn(pNoGrad, f.segs[1] || { drawItems: [] }, f.fullPacked, f.buffer, f.ranges, f.items.length, f.total, stride)) });
    out.slice.push({ grad: 'full-null-grad', r: sliceSig(sliceFn(pNoGrad, f.segs[1] || { drawItems: [] }, { ...fpNoGrad, gradTable: null, clipTable: null }, f.buffer, f.ranges, f.items.length, f.total, stride)) });
    out.slice.push({ grad: 'plan-null', r: sliceSig(sliceFn({ items: f.items, gradTable: null }, f.segs[1] || { drawItems: [] }, f.fullPacked, f.buffer, f.ranges, f.items.length, f.total, stride)) });

    // Validation negative mutations on fresh copies per mutation
    const negCases = [
      ['plan-null', (c) => { c.plan = null; }],
      ['plan-empty-obj', (c) => { c.plan = {}; }],
      ['plan-items-non-array', (c) => { c.plan = { items: 'x' }; }],
      ['seg-null', (c) => { c.seg = null; }],
      ['seg-no-drawItems', (c) => { c.seg = {}; }],
      ['seg-drawItems-non-array', (c) => { c.seg = { drawItems: 'x' }; }],
      ['fp-null', (c) => { c.fp = null; }],
      ['fp-instanceStream-wrong', (c) => { c.fp.instanceStream = 'legacy'; }],
      ['fp-instanceStream-missing', (c) => { delete c.fp.instanceStream; }],
      ['ranges-array', (c) => { c.ranges = Array.from(c.ranges); }],
      ['ranges-short', (c) => { c.ranges = c.ranges.subarray(0, Math.max(0, c.ranges.length - 1)); }],
      ['buffer-array', (c) => { c.buf = Array.from(c.buf); }],
      ['buffer-short-one', (c) => { c.buf = c.buf.subarray(0, Math.max(0, c.buf.length - 1)); }],
      ['rangeCount-plus1', (c) => { c.rangeCount += 1; }],
      ['rangeCount-nonint', (c) => { c.rangeCount = 2.5; }],
      ['total-neg', (c) => { c.total = -1; }],
      ['total-nonint', (c) => { c.total = 3.5; }],
      ['total-plus1', (c) => { c.total += 1; }],
      ['stride-zero', (c) => { c.stride = 0; }],
      ['stride-neg', (c) => { c.stride = -4; }],
      ['stride-nonint', (c) => { c.stride = 2.5; }],
      ['ranges-rowStart-jump', (c) => { if (c.ranges.length >= 4) c.ranges[2] += 1; }],
      ['ranges-rowCount-zero-mid', (c) => { if (c.ranges.length >= 6) c.ranges[5] = 0; }],
      ['ranges-rowCount-zero-last', (c) => { if (c.ranges.length >= 2) c.ranges[c.ranges.length - 1] = 0; }],
      ['drawItem-null-entry', (c) => { c.seg = { drawItems: [null] }; }],
      ['drawItem-primitive-entry', (c) => { c.seg = { drawItems: [42] }; }],
      ['drawItem-missing-item', (c) => { c.seg = { drawItems: [{}] }; }],
      ['drawItem-null-item', (c) => { c.seg = { drawItems: [{ item: null }] }; }],
      ['drawItem-primitive-item', (c) => { c.seg = { drawItems: [{ item: 7 }] }; }],
      ['drawItem-foreign-item', (c) => { c.seg = { drawItems: [{ item: { kind: 1, nodeId: 999999 } }] }; }],
      ['drawItem-clone-item', (c) => {
        const src = f.items.find((it) => it && typeof it === 'object' && it.role !== 'filter' && !it.groupBoundary);
        c.seg = { drawItems: [{ item: src ? { ...src } : { kind: 1 } }] };
      }],
      ['drawItem-good-then-bad', (c) => {
        const good = f.items.find((it) => it && typeof it === 'object' && !it.role && !it.groupBoundary);
        c.seg = { drawItems: [{ item: good }, { item: { kind: 123 } }] };
      }],
    ];
    for (const [label, mutate] of negCases) {
      const c = {
        plan: { items: f.items.slice(), gradTable: f.plan.gradTable },
        seg: f.segs[1] ? { drawItems: f.segs[1].drawItems.slice() } : { drawItems: [] },
        fp: { ...f.fullPacked },
        buf: f.buffer,
        ranges: f.ranges.slice(),
        rangeCount: f.items.length,
        total: f.total,
        stride: f.stride,
      };
      c.fp.buffer = c.buf;
      mutate(c);
      const r = sliceFn(c.plan, c.seg, c.fp, c.buf, c.ranges, c.rangeCount, c.total, c.stride, null);
      out.slice.push({ neg: label, cfg: [nItems, stride, seed], r: sliceSig(r) });
    }
  }

  // End-to-end multi-segment draw calls through real createAirRuntime (kernel slices)
  {
    const wasmBytes = (mod.__m1079WasmBytes);
    const coreInstance = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
    const coreExports = Object.fromEntries(Object.entries(coreInstance.exports));
    const makeCoreBinding = () => ({ exports: coreExports, memory: coreInstance.exports.memory });

    const runMultiSeg = (createFn, corruptLabel) => {
      const log = { drawPacked: [], dirtyOrders: [], layoutText: [], errors: [] };
      const root = { nodeId: 1, nodeType: 1, tagName: 'DIV', childNodes: [] };
      const mkEl = (id, tag, kids) => {
        const el = { nodeId: id, nodeType: 1, tagName: tag, childNodes: kids, style: { display: 'block', width: '300px', height: '80px', backgroundColor: 'rgba(10,20,30,0.9)' } };
        for (const k of kids) if (k) k.parentNode = el;
        return el;
      };
      const texts = [
        { nodeId: 11, nodeType: 3, tagName: '#TEXT', textContent: '皇战计分 1280 🚀' },
        { nodeId: 12, nodeType: 3, tagName: '#TEXT', textContent: 'HP 95/100\u00A0🏰' },
        { nodeId: 13, nodeType: 3, tagName: '#TEXT', textContent: '暴击×2.5 🔥' },
        { nodeId: 14, nodeType: 3, tagName: '#TEXT', textContent: '护盾\u2003+12' },
        { nodeId: 15, nodeType: 3, tagName: '#TEXT', textContent: '下一波\u3000倒计时' },
      ];
      const b1 = mkEl(21, 'DIV', [texts[0]]);
      const b2 = mkEl(22, 'DIV', [texts[1]]);
      const b3 = mkEl(23, 'DIV', [texts[2]]);
      const b4 = mkEl(24, 'DIV', [texts[3], texts[4]]);
      b1.style.backdropFilter = 'blur(6px)';
      b2.style.backdropFilter = 'blur(8px)';
      b3.style.backdropFilter = 'blur(10px)';
      root.childNodes = [b1, b2, b3, b4];
      const allEls = [root, b1, b2, b3, b4];
      const boxes = new Map();
      for (const [i, n] of [...allEls, ...texts].entries()) boxes.set(n, { x: 8, y: 8 + i * 30, width: 260, height: 24 });
      let clock = 1000;
      const styleResolver = {
        styleOf: (n) => (n && n.style) ? n.style : { display: 'inline', fontSize: 16 },
        resolveTree() {
          return { styles: null, stylesV2: null, sideTables: null, sideTablesV2: null };
        },
        resolveDirty(nodes) {
          return { styles: null, stylesV2: null, sideTables: null, sideTablesV2: null, recomputedNodes: Array.isArray(nodes) ? nodes.slice() : allEls.slice(), recomputedCount: allEls.length };
        },
        getStyleRecordV2() { return null; },
        getStyleRecordV2SideTables() { return null; },
      };
      const layoutEngine = {
        layoutTree(_r, opts) {
          if (opts && Array.isArray(opts.dirtyNodes)) log.dirtyOrders.push(opts.dirtyNodes.map((n) => n && n.nodeId));
          return { layoutOf: (n) => boxes.get(n) || null, nodes: boxes };
        },
        layoutOf: (n) => boxes.get(n) || null,
      };
      const fontEngine = {
        layoutTree() {},
        layoutText(node) {
          if (!node || node.nodeType !== 3) return null;
          const text = typeof node.textContent === 'string' ? node.textContent : '';
          log.layoutText.push([node.nodeId, text]);
          if (!text) return null;
          return { runs: [{ text, rect: [0, 0, 100, 16], glyphs: [{ rect: [0, 0, 10, 16], uvs: [0, 0, 1, 1], textureRef: 1 }] }] };
        },
      };
      const renderer = {
        beginFrame() {},
        drawPlan(input, packed) {
          log.drawPacked.push({
            inputCount: input && input.count,
            keys: packed ? Object.keys(packed) : [],
            stream: packed ? packed.instanceStream : null,
            instanceCount: packed ? packed.instanceCount : null,
            stride: packed ? packed.strideFloats : null,
            ranges: packed && packed.itemInstanceRanges ? Array.from(packed.itemInstanceRanges) : null,
            bufferSha: packed && packed.buffer ? hashBuf(packed.buffer) : null,
            metaIds: packed && Array.isArray(packed.meta) ? packed.meta.map((m) => m && m.kind) : null,
          });
          return { drawCalls: 1, instanceCount: (input && input.count) || 1, drawMs: 0.1, textureUploads: 0 };
        },
        endFrame() {},
      };
      const composite = {
        snapshot(ctx) {
          if (corruptLabel && ctx && ctx.segmentIndex === 0) {
            // Corrupt full packed via closure hook only on snapshot after seg 0 when reachable
          }
          return { ok: true };
        },
        composite() { return { ok: true }; },
      };
      const rt = createFn({
        renderPlanCore: makeCoreBinding(),
        styleResolver,
        layoutEngine,
        fontEngine,
        renderer,
        composite,
        viewport: { width: 360, height: 640, dpr: 1 },
        now: () => { clock += 1; return clock; },
      });
      rt.init({ root });
      for (let f = 0; f < 4; f += 1) {
        if (f === 1) texts[0].textContent = '皇战计分 1290 😀😀';
        if (f === 2) texts[3].textContent = '护盾\u00A0+20\u2028换行';
        try {
          const res = rt.renderFrame(100 + f * 16);
          log.drawPacked.push({ frame: f, rendered: res.rendered, reason: res.reason || null, error: res.error || null });
        } catch (err) {
          log.errors.push(String(err && err.message ? err.message : err));
        }
      }
      rt.stop();
      return log;
    };
    out.sliceEndToEnd.push(runMultiSeg(mod.createAirRuntime, null));
  }

  // scanTextContents through renderFrame and ensureLayoutCurrent
  const SPECIAL_TEXTS = [
    '中文测试文本',
    '分數與血量：1200/1280',
    '🎮🔥🚀🏰⚔️',
    'pair:😀😃😄 end',
    'lone-high:\uD800!',
    'lone-low:\uDC00!',
    'rev-surrogate:\uDC00\uD800',
    'ws: \t\n\r\u00A0\u2003\u2028\u2029\uFEFF\u3000 end',
    '  leading and trailing  ',
    '',
    'a\u0000b',
    '.hud-title { font-size: 24px; color: #ffcc00; }',
    '@media (max-width: 600px) { .btn > span { padding: 0 4px; content: "🚀"; } }',
    'margin: 0 auto; padding: 1px 2px 3px 4px;',
    'e\u0301 vs é',
    'αβγδ 日本語 テキスト',
  ];

  const buildScanTree = (variant) => {
    let nextId = 500;
    const allText = [];
    const allEls = [];
    const textNodesForId = new Map();
    const mkText = (text, field = 'textContent') => {
      const n = { nodeType: 3, nodeId: nextId++, tagName: '#TEXT' };
      n[field] = text;
      allText.push(n);
      return n;
    };
    const mkEl = (tag, kids, childKey = 'childNodes') => {
      const el = { nodeType: 1, nodeId: nextId++, tagName: tag, textContent: 'STYLE-LIKE-ELEMENT-TEXT-MUST-NOT-SCAN' };
      el[childKey] = kids;
      allEls.push(el);
      return el;
    };

    const t1 = mkText(SPECIAL_TEXTS[0], 'textContent');
    const t2 = mkText(SPECIAL_TEXTS[1], 'data');
    const t3 = mkText(SPECIAL_TEXTS[2], 'nodeValue');
    const t4 = mkText(SPECIAL_TEXTS[3], 'text');
    const t5 = mkText('', 'textContent');
    t5.data = 'must-not-be-used-because-empty-textContent-wins';
    const t6 = mkText('data-fallback-nonstring-tc', 'data');
    Object.defineProperty(t6, 'textContent', { get() { return 123; }, configurable: true });
    const t7 = mkText('fallback-nodeValue', 'nodeValue');
    Object.defineProperty(t7, 'textContent', { get() { throw new Error('tc-boom'); }, configurable: true });
    Object.defineProperty(t7, 'data', { get() { throw new Error('data-boom'); }, configurable: true });
    const t8 = mkText('fallback-text', 'text');
    Object.defineProperty(t8, 'textContent', { value: null, configurable: true });
    Object.defineProperty(t8, 'data', { value: { toString() { return 'no'; } }, configurable: true });
    Object.defineProperty(t8, 'nodeValue', { value: 99, configurable: true });
    const t9 = { nodeType: 3, nodeId: nextId++, tagName: '#TEXT' };
    allText.push(t9);
    const t10 = mkText(SPECIAL_TEXTS[4], 'textContent');
    const t11 = mkText(SPECIAL_TEXTS[5], 'textContent');
    const t12 = mkText(SPECIAL_TEXTS[6], 'textContent');
    const t13 = mkText(SPECIAL_TEXTS[7], 'textContent');
    const t14 = mkText(SPECIAL_TEXTS[8], 'textContent');
    const t15 = mkText(SPECIAL_TEXTS[10], 'textContent');
    const t16 = mkText(SPECIAL_TEXTS[11], 'textContent');
    const t17 = mkText(SPECIAL_TEXTS[12], 'textContent');
    const t18 = mkText(SPECIAL_TEXTS[13], 'textContent');
    const tagText = { nodeType: 8, nodeId: nextId++, tagName: '#TEXT', textContent: 'via-tagName-TEXT' };
    const tagTextNode = { nodeId: nextId++, tagName: '#TEXT_NODE', textContent: 'via-tagName-TEXT_NODE-no-nodeType' };
    allText.push(tagText, tagTextNode);

    const elA = mkEl('DIV', [t1, t2, mkEl('SPAN', [t3, t4])]);
    const elB = mkEl('SECTION', [t5, t6, t7, t8, t9], 'children');
    const elC = mkEl('UL', [t10, t11, t12, mkEl('LI', [tagText, tagTextNode]), elA]);
    // Note: elA shared in root AND elC -> tests seen element WeakMap cycle guard
    const junkEl = mkEl('ASIDE', [null, undefined, 42, 'primitive-str', false, mkText(SPECIAL_TEXTS[14])]);
    const root = mkEl('BODY', [elA, mkText('direct-root-text'), elB, elC, junkEl, t15, t16, t17, t18]);

    if (variant === 'alt-children') {
      // Make childNodes non-array so childNodes is definitely skipped and children array used
      for (const el of [root, elA, elB, elC, junkEl]) {
        el.children = el.childNodes || [];
        el.childNodes = null;
      }
    } else if (variant === 'cycle-dup') {
      elA.childNodes.push(elA);
      root.childNodes.push(t1, t1);
      elB.children.push(t2);
      root.childNodes.push(elB);
      junkEl.childNodes = root;
      root.childNodes.push(t16, t15);
    }

    return { root, allText, allEls, mkText, mkEl, nodes: { t1, t2, t3, t4, t5, t6, t7, t8, t9, t13, t14, t15, t16, t17, t18, elA, elB, elC, junkEl, tagText } };
  };

  const createScanRig = (api, tree, hooks = {}) => {
    const log = { layoutDirty: [], resolveDirtyNodes: [], layoutText: [], drawPlanCount: 0, renderRuns: [], errors: [] };
    const rows = new Map();
    const boxes = new Map();
    const allObjs = [...tree.allEls, ...tree.allText];
    for (const [i, n] of allObjs.entries()) {
      if (n && n.nodeType === 1) rows.set(n, { display: 'block', width: 200, height: 30 });
      boxes.set(n, { x: 5, y: 5 + (i % 30) * 16, width: 180, height: 20 });
    }
    let clock = 5000;
    let runtime = null;
    const readTxt = (node) => {
      try { if (typeof node.textContent === 'string') return node.textContent; } catch {}
      try { if (typeof node.data === 'string') return node.data; } catch {}
      try { if (typeof node.nodeValue === 'string') return node.nodeValue; } catch {}
      try { if (typeof node.text === 'string') return node.text; } catch {}
      return '';
    };
    const styleResolver = {
      styleOf: (n) => rows.get(n) || { display: 'inline', fontSize: 16 },
      resolveTree() {
        return { styles: null, stylesV2: rows, sideTables: null, sideTablesV2: null, recomputedNodes: [...rows.keys()], recomputedCount: rows.size };
      },
      resolveDirty(nodes) {
        log.resolveDirtyNodes.push(Array.isArray(nodes) ? nodes.map((n) => n && n.nodeId) : String(typeof nodes));
        return { styles: null, stylesV2: rows, sideTables: null, sideTablesV2: null, recomputedNodes: Array.isArray(nodes) ? nodes.slice() : [...rows.keys()], recomputedCount: rows.size };
      },
      getStyleRecordV2(node) { return rows.get(node) || null; },
      getStyleRecordV2SideTables() { return null; },
    };
    const layoutEngine = {
      layoutTree(_r, options) {
        if (options && Array.isArray(options.dirtyNodes)) log.layoutDirty.push(options.dirtyNodes.map((n) => n && n.nodeId));
        if (hooks.onLayoutTree) hooks.onLayoutTree(options, runtime);
        return { layoutOf: (n) => boxes.get(n) || null, nodes: boxes };
      },
      layoutOf: (n) => boxes.get(n) || null,
    };
    const fontEngine = {
      layoutTree() {},
      layoutText(node) {
        if (!node || node.nodeType !== 3) return null;
        const text = readTxt(node);
        log.layoutText.push([node.nodeId, text]);
        if (!text) return null;
        return { runs: [{ text, rect: [8, 8, 80, 18], glyphs: [{ rect: [0, 0, 10, 18], uvs: [0, 0, 1, 1], textureRef: 1 }] }] };
      },
    };
    const renderer = {
      beginFrame() {},
      drawPlan(input) {
        log.drawPlanCount += 1;
        return { drawCalls: 1, instanceCount: (input && input.count) || 1, drawMs: 0.1, textureUploads: 0 };
      },
      endFrame() {},
    };
    runtime = api.createAirRuntime({
      renderPlanCore: hooks.coreBinding || undefined,
      styleResolver,
      layoutEngine,
      fontEngine,
      renderer,
      viewport: { width: 320, height: 480, dpr: 1 },
      now: () => { clock += 1; return clock; },
    });
    runtime.init({ root: tree.root });
    return { runtime, log, readTxt };
  };

  const snapshotDiagTexts = (rt) => {
    try {
      return rt.getDiagnostics().renderedRuns.filter((r) => r && r.kind === 'text').map((r) => r.text);
    } catch (e) {
      return [`diag-err:${String(e && e.message)}`];
    }
  };

  const normFrameRes = (r) => {
    if (!r || typeof r !== 'object') return r;
    const o = { ...r };
    if (o.boxes instanceof Map) o.boxes = `Map(${o.boxes.size})`;
    if ('error' in o && o.error) o.error = String(o.error);
    return o;
  };

  const wasmBytes = (mod.__m1079WasmBytes);
  const coreInstance = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
  const sharedCoreBinding = { exports: Object.fromEntries(Object.entries(coreInstance.exports)), memory: coreInstance.exports.memory };

  for (const variant of ['base-tree', 'cycle-dup', 'alt-children']) {
    const tree = buildScanTree(variant);
    const rig = createScanRig(mod, tree, { coreBinding: sharedCoreBinding });
    const { runtime, log } = rig;
    const seq = [];
    const recordStep = (label, result) => {
      seq.push({
        label,
        result: normFrameRes(result),
        dirtyOrdersLen: log.layoutDirty.length,
        layoutDirtyLast: log.layoutDirty.slice(-3),
        layoutTextTail: log.layoutText.slice(-24),
        diagTexts: snapshotDiagTexts(runtime).slice(0, 60),
      });
    };
    recordStep('init-render', runtime.renderFrame(16));
    recordStep('clean-render-1', runtime.renderFrame(32));
    recordStep('clean-render-2', runtime.renderFrame(48));

    // Mutate subset of text nodes in different fields
    tree.nodes.t1.textContent = SPECIAL_TEXTS[9] || '换行\r\n测试';
    tree.nodes.t1.textContent = '中文变更：第1回合 😀';
    tree.nodes.t2.data = 'data-变更-🚀🚀';
    tree.nodes.t3.nodeValue = SPECIAL_TEXTS[7];
    tree.nodes.t4.text = SPECIAL_TEXTS[11];
    recordStep('after-field-mutations', runtime.renderFrame(64));
    recordStep('settle-after-field-mutations', runtime.renderFrame(80));

    // ensureLayoutCurrent silent dirty detection
    tree.nodes.t13.textContent = 'ensure-变更\u00A0🎮';
    recordStep('ensureLayout-dirty', runtime.ensureLayoutCurrent(100));
    recordStep('ensureLayout-clean', runtime.ensureLayoutCurrent(116));
    recordStep('render-after-ensure', runtime.renderFrame(132));

    // Duplicate topology [A,B] -> [A,A] -> [A,B] and child reorder / add / remove
    const setKids = (next) => {
      if (Array.isArray(tree.root.childNodes)) tree.root.childNodes = next;
      else tree.root.children = next;
    };
    if (variant === 'alt-children') {
      const childKidsA = tree.nodes.elA.children;
      const savedFirst = childKidsA[0];
      childKidsA.splice(0, 1);
      tree.nodes.elB.children.push(savedFirst);
    }
    const tA = tree.nodes.t13;
    const tB = tree.nodes.t14;
    const liveRootKids = Array.isArray(tree.root.childNodes) ? tree.root.childNodes : tree.root.children;
    const prefix = liveRootKids.filter((k) => k !== tA && k !== tB);
    setKids([tA, tB, ...prefix]);
    recordStep('dup-normal-AB', runtime.renderFrame(148));
    setKids([tA, tA, ...prefix]);
    recordStep('dup-AA', runtime.renderFrame(164));
    setKids([tA, tB, ...prefix]);
    recordStep('dup-restore-AB', runtime.renderFrame(180));
    setKids([tB, ...prefix, tA]);
    recordStep('reorder-move', runtime.renderFrame(196));
    setKids([...prefix]);
    recordStep('remove-both', runtime.renderFrame(212));
    setKids([...prefix, tA, tB]);
    recordStep('readd-at-tail', runtime.renderFrame(228));

    // Style-like text mutations and special whitespace/surrogates churn
    for (let round = 0; round < 6; round += 1) {
      const txtNode = tree.allText[(round * 5 + 3) % tree.allText.length];
      if (txtNode) {
        let wrote = false;
        try {
          if (typeof txtNode.textContent === 'string') { txtNode.textContent = SPECIAL_TEXTS[(round + 5) % SPECIAL_TEXTS.length] + '#' + round; wrote = true; }
        } catch { /* keep trying other fields */ }
        if (!wrote) {
          try {
            if (typeof txtNode.data === 'string') { txtNode.data = SPECIAL_TEXTS[(round + 5) % SPECIAL_TEXTS.length] + '#' + round; wrote = true; }
          } catch { /* keep trying */ }
        }
        if (!wrote) txtNode.text = SPECIAL_TEXTS[(round + 5) % SPECIAL_TEXTS.length];
      }
      recordStep(`churn-${round}`, runtime.renderFrame(250 + round * 16));
      recordStep(`churn-settle-${round}`, runtime.renderFrame(260 + round * 16));
    }

    out.scan.push({ variant, log: { layoutDirty: log.layoutDirty, layoutTextCount: log.layoutText.length, layoutTextSha: createHash('sha256').update(JSON.stringify(log.layoutText)).digest('hex') }, seq });
    runtime.stop();
  }

  // Getter failure + fallback + reentrant renderFrame inside textContent getter (exercises textScanInFlight branch)
  {
    const tree = buildScanTree('base-tree');
    let reentered = 0;
    let innerResult = null;
    const rig = createScanRig(mod, tree, { coreBinding: sharedCoreBinding });
    const g1 = { nodeType: 3, nodeId: 81001, tagName: '#TEXT' };
    Object.defineProperty(g1, 'textContent', {
      get() {
        if (reentered < 1) {
          reentered += 1;
          innerResult = normFrameRes(rig.runtime.renderFrame(777));
        }
        return 'reentrant-getter-text-😀';
      },
      configurable: true,
    });
    const g2 = { nodeType: 3, nodeId: 81002 };
    Object.defineProperties(g2, {
      textContent: { get() { throw new Error('g2-tc'); }, configurable: true },
      data: { get() { throw new Error('g2-data'); }, configurable: true },
      nodeValue: { get() { return SPECIAL_TEXTS[8]; }, configurable: true },
    });
    const g3 = { nodeType: 3, nodeId: 81003 };
    Object.defineProperties(g3, {
      textContent: { get() { return 42; }, configurable: true },
      data: { get() { return undefined; }, configurable: true },
      nodeValue: { get() { throw new Error('g3-nv'); }, configurable: true },
      text: { get() { return '  \t\n\u00A0\u2029 样式 padding: 0; '; }, configurable: true },
    });
    const kids = Array.isArray(tree.root.childNodes) ? tree.root.childNodes : tree.root.children;
    if (Array.isArray(tree.root.childNodes)) tree.root.childNodes = [g1, g2, g3, ...kids.slice(0, 6)];
    else tree.root.children = [g1, g2, g3, ...kids.slice(0, 6)];

    const seq = [];
    for (let f = 0; f < 4; f += 1) {
      try {
        const r = rig.runtime.renderFrame(500 + f * 16);
        seq.push({ f, r: normFrameRes(r), innerResult, reentered });
      } catch (e) {
        seq.push({ f, threw: String(e && e.message ? e.message : e), innerResult, reentered });
      }
    }
    out.scan.push({
      variant: 'getter-reentrant-fallback',
      seq,
      layoutDirty: rig.log.layoutDirty,
      layoutText: rig.log.layoutText,
      errors: rig.log.errors,
    });
    rig.runtime.stop();
  }

  // Throwing childNodes / children getters during scan: baseline childNodesOf does NOT try/catch
  {
    const tree = buildScanTree('base-tree');
    const badEl = { nodeType: 1, nodeId: 82001, tagName: 'DIV', get childNodes() { throw new Error('childNodes-boom'); } };
    const kids = Array.isArray(tree.root.childNodes) ? tree.root.childNodes : tree.root.children;
    if (Array.isArray(tree.root.childNodes)) tree.root.childNodes = [badEl, ...kids.slice(0, 3)];
    else tree.root.children = [badEl, ...kids.slice(0, 3)];
    const rig = createScanRig(mod, tree, { coreBinding: sharedCoreBinding });
    let renderThrew = null;
    let syncRes = null;
    let syncThrew = null;
    try { rig.runtime.renderFrame(16); } catch (e) { renderThrew = String(e && e.message); }
    // Remove thrower afterwards so subsequent scans can run and check pool recovery
    if (Array.isArray(tree.root.childNodes)) tree.root.childNodes = kids.slice(0, 3);
    else tree.root.children = kids.slice(0, 3);
    try { syncRes = normFrameRes(rig.runtime.ensureLayoutCurrent(32)); } catch (e) { syncThrew = String(e && e.message); }
    let afterRender = null;
    try { afterRender = normFrameRes(rig.runtime.renderFrame(48)); } catch (e) { afterRender = { threw: String(e && e.message) }; }
    out.scan.push({ variant: 'childNodes-throw-recovery', renderThrew, syncRes, syncThrew, afterRender, dirty: rig.log.layoutDirty });
    rig.runtime.stop();
  }

  return out;
}
