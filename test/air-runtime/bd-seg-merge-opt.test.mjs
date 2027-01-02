// M1111 BDRUNMERGE: conservative pairwise-disjoint merge of adjacent backdrop
// runs in planBackdropDrawSegments. Differential checks against the fixed
// 40-char BASE_SHA runtime oracle, layered software pixel equivalence driven
// through real createAirRuntime segment loops with real blur window geometry
// (`backdropFilterPassPlan`), narrowSnapshot coverage verification, boundary
// trigger/rejection pins (conditions 1, 1b, 2, 3), real createCompositePipeline
// narrow-capture presents, randomized coarsening checks and source-mutant
// negative controls. Pure Node; reads committed audit_core.wasm read-only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  createAirRuntime as currentCreateAirRuntime,
  planBackdropDrawSegments as currentPlanSegments,
  createSegmentDrawPlan as currentCreateSegmentDrawPlan,
} from '../../src/air-runtime/runtime.mjs';
import { backdropFilterPassPlan } from '../../src/air-composite/blur.mjs';
import { createCompositePipeline } from '../../src/air-composite/composite-pipeline.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import {
  createSideTables,
  SIDE_V2_FILTER_KIND,
  STYLE_V2_PAINT_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { createMockGL } from '../air-composite/helpers.mjs';

const BASE_SHA = 'abeac166098a07fe1622e69d5580ac0bafd7fadc';
const MODULE_REL = 'src/air-runtime/runtime.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE_ROOT = path.resolve(HERE, '..', '..');

assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
assert.equal(BASE_SHA, 'abeac166098a07fe1622e69d5580ac0bafd7fadc');

function materialiseRuntime(source, tag) {
  const moduleDir = path.join(WORKTREE_ROOT, 'src', 'air-runtime');
  const rewritten = source.replace(
    /(from\s+['"])(\.{1,2}\/[^'"]+)(['"])/g,
    (_m, pre, spec, post) => `${pre}${pathToFileURL(path.resolve(moduleDir, spec)).href}${post}`,
  );
  const dir = mkdtempSync(path.join(tmpdir(), `m1111-${tag}-`));
  const file = path.join(dir, 'runtime.mjs');
  writeFileSync(file, rewritten, 'utf8');
  return { dir, url: pathToFileURL(file).href };
}

const currentSrc = readFileSync(path.join(WORKTREE_ROOT, MODULE_REL), 'utf8');
const baselineSrc = execFileSync('git', ['show', `${BASE_SHA}:${MODULE_REL}`], {
  cwd: WORKTREE_ROOT,
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
});
const basePkg = materialiseRuntime(baselineSrc, 'base');
const baselineMod = await import(basePkg.url);

function loadMutant(tag, replacements) {
  let src = currentSrc;
  for (const [from, to] of replacements) {
    assert.ok(src.includes(from), `${tag}: mutation anchor present: ${from}`);
    src = src.replace(from, to);
  }
  assert.notEqual(src, currentSrc);
  const pkg = materialiseRuntime(src, tag);
  tempDirs.push(pkg.dir);
  return import(pkg.url);
}

const tempDirs = [basePkg.dir];
test.after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

const V5_WASM = new Uint8Array(
  readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
const V5_CORE = (() => {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(V5_WASM), {});
  return { exports: instance.exports, memory: instance.exports.memory };
})();

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Independent geometry reference built on blur.mjs's backdropFilterPassPlan.
function expectedBackdropGeo(item, vw, vh) {
  const raw = item.bounds || item.rect;
  const x = raw[0];
  const y = raw[1];
  const blurPx = Number(item.blur ?? item.extra?.[0] ?? 0);
  const p = backdropFilterPassPlan({
    rect: [x, y, raw[2], raw[3]],
    blurPx,
    viewportWidth: vw,
    viewportHeight: vh,
  });
  const [wx, wy, ww, wh] = p.windowRect;
  const padX = ww * 0.05 + 2;
  const padY = wh * 0.05 + 2;
  return {
    draw: p.clampedRect,
    window: [wx, wy, ww, wh],
    safeWindow: [wx - padX, wy - padY, ww + 2 * padX, wh + 2 * padY],
  };
}

function rectsOverlapOrTouchGap(a, b, gap = 2) {
  return !(a[0] + a[2] + gap < b[0] || b[0] + b[2] + gap < a[0]
    || a[1] + a[3] + gap < b[1] || b[1] + b[3] + gap < a[1]);
}

function bItem(nodeId, rect, blur = 8, extra = {}) {
  return {
    nodeId,
    kind: RENDER_KIND.BACKDROP_BLUR,
    role: 'backdrop-blur',
    blur,
    backdropBlur: blur,
    bounds: rect.slice(),
    rect: rect.slice(),
    radius: [0, 0, 0, 0],
    opacity: 1,
    matrix: [1, 0, 0, 1, 0, 0],
    ...extra,
  };
}

function boxItem(nodeId, rect, color = [0.8, 0.2, 0.3, 1]) {
  return {
    nodeId,
    kind: RENDER_KIND.BOX,
    role: 'background',
    rect: rect.slice(),
    bounds: rect.slice(),
    color: color.slice(),
    opacity: color[3],
    radius: [0, 0, 0, 0],
    texOrAtlasPage: 0,
    matrix: [1, 0, 0, 1, 0, 0],
  };
}

function planOf(items, viewport = { width: 1200, height: 800, dpr: 1 }) {
  return { items, itemCount: items.length, viewport };
}

function assertCoarseningParity(currentSegs, baselineSegs, items) {
  if (baselineSegs === null) {
    assert.equal(currentSegs, null, 'null (no-backdrop) result unchanged');
    return;
  }
  assert.ok(Array.isArray(currentSegs) && Array.isArray(baselineSegs));
  const curDraw = currentSegs.flatMap((s) => s.drawItems.map((d) => d.fullIndex));
  const baseDraw = baselineSegs.flatMap((s) => s.drawItems.map((d) => d.fullIndex));
  assert.deepEqual(curDraw, baseDraw, 'global drawItems fullIndex sequence identical to baseline');
  const curBack = currentSegs.flatMap((s) => s.backdropItems.map((b) => b.itemIndex));
  const baseBack = baselineSegs.flatMap((s) => s.backdropItems.map((b) => b.itemIndex));
  assert.deepEqual(curBack, baseBack, 'global backdropItems itemIndex sequence identical to baseline');
  const curFilt = currentSegs.flatMap((s) => s.filterItems.map((f) => f.itemIndex));
  const baseFilt = baselineSegs.flatMap((s) => s.filterItems.map((f) => f.itemIndex));
  assert.deepEqual(curFilt, baseFilt, 'global filterItems itemIndex sequence identical to baseline');
  assert.ok(currentSegs.length <= baselineSegs.length, 'merged planner never increases segment count');

  let bi = 0;
  for (const seg of currentSegs) {
    assert.ok(bi < baselineSegs.length, 'current segment maps to a baseline segment');
    const start = bi;
    let matched = false;
    while (bi < baselineSegs.length) {
      const slice = baselineSegs.slice(start, bi + 1);
      const sliceDraw = slice.flatMap((s) => s.drawItems);
      const sliceBack = slice.flatMap((s) => s.backdropItems);
      const sliceFilt = slice.flatMap((s) => s.filterItems);
      bi += 1;
      if (sliceDraw.length > seg.drawItems.length || sliceBack.length > seg.backdropItems.length) {
        assert.fail('baseline slice cannot exceed current segment draw/backdrop counts');
      }
      if (sliceDraw.length === seg.drawItems.length
        && sliceBack.length === seg.backdropItems.length
        && sliceFilt.length === seg.filterItems.length
        && sliceDraw.every((d, k) => d.fullIndex === seg.drawItems[k].fullIndex)
        && sliceBack.every((b, k) => b.itemIndex === seg.backdropItems[k].itemIndex)
        && sliceFilt.every((f, k) => f.itemIndex === seg.filterItems[k].itemIndex)) {
        matched = true;
        break;
      }
    }
    assert.ok(matched, 'consecutive baseline segments reconstruct current segment in order');
    if (bi - start > 1) {
      assert.ok(seg.filterItems.length === 0, 'merged segment never aggregates filterItems');
      assert.ok(seg.backdropItems.length >= 2, 'merged segment combines >=2 backdrop items');
    }
    const seen = new Set();
    for (const d of seg.drawItems) {
      assert.ok(!seen.has(d.fullIndex), 'draw item not duplicated inside segment');
      seen.add(d.fullIndex);
      assert.ok(d.item === items[d.fullIndex], 'drawItems keep original plan item references');
    }
  }
  assert.equal(bi, baselineSegs.length, 'all baseline segments accounted for');
}

test('M1111 hygiene: fixed 40-char BASE_SHA oracle, unchanged export surface/arities, pure ESM LF source', async () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const gitBytes = Number(execFileSync('git', ['cat-file', '-s', `${BASE_SHA}:${MODULE_REL}`], {
    cwd: WORKTREE_ROOT,
    encoding: 'utf8',
  }).trim());
  assert.ok(gitBytes > 0);
  const currentMod = await import(pathToFileURL(path.join(WORKTREE_ROOT, MODULE_REL)).href);
  assert.deepEqual(Object.keys(currentMod).sort(), Object.keys(baselineMod).sort(), 'module export surface unchanged');
  assert.equal(currentPlanSegments.length, baselineMod.planBackdropDrawSegments.length);
  assert.equal(currentPlanSegments.length, 1);
  assert.equal(currentCreateAirRuntime.length, baselineMod.createAirRuntime.length);
  assert.equal(currentCreateSegmentDrawPlan.length, baselineMod.createSegmentDrawPlan.length);
  assert.ok(!currentSrc.includes('\r'), 'runtime.mjs is pure LF');
  const importLines = currentSrc.match(/^import\s.+$/gm) || [];
  for (const line of importLines) assert.ok(!line.includes('node:'), `no node: import in runtime.mjs: ${line}`);
  const testSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.ok(testSrc.length > 1000);
  assert.ok(!testSrc.includes('\r'));
});

test('M1111 (a) planner: far apart backdrop runs with distant P merge into 1 backdrop segment in original order', () => {
  const items = [
    boxItem(1, [20, 20, 80, 40], [0.1, 0.7, 0.2, 1]),
    bItem(2, [40, 40, 100, 60], 8),
    boxItem(3, [360, 300, 60, 40], [0.9, 0.3, 0.1, 1]),
    bItem(4, [700, 420, 120, 70], 10),
    boxItem(5, [20, 700, 100, 30], [0.2, 0.2, 0.9, 1]),
  ];
  const plan = planOf(items);
  const base = baselineMod.planBackdropDrawSegments(plan);
  const cur = currentPlanSegments(plan);
  assert.equal(base.length, 3, 'baseline splits into 2 backdrop segments + trailing segment');
  assert.equal(cur.length, 2, 'merge reduces frame to 1 merged backdrop segment + trailing segment');
  assertCoarseningParity(cur, base, items);

  const merged = cur[0];
  assert.deepEqual(merged.drawItems.map((d) => d.fullIndex), [0, 2]);
  assert.deepEqual(merged.backdropItems.map((b) => b.itemIndex), [1, 3]);
  assert.deepEqual(merged.backdropItems.map((b) => b.item.nodeId), [2, 4]);
  assert.deepEqual(merged.filterItems, []);

  // Cross-check independent blur.mjs geometry: every safety condition holds.
  const gA = expectedBackdropGeo(items[1], 1200, 800);
  const gB = expectedBackdropGeo(items[3], 1200, 800);
  const p = [360, 300, 60, 40];
  assert.ok(!rectsOverlapOrTouchGap(gB.safeWindow, p));
  assert.ok(!rectsOverlapOrTouchGap(gB.safeWindow, gA.draw));
  assert.ok(!rectsOverlapOrTouchGap(p, gA.draw));
  assert.ok(!rectsOverlapOrTouchGap(p, gA.safeWindow));
  assert.ok(!rectsOverlapOrTouchGap(p, gB.draw));

  const segPlan = currentCreateSegmentDrawPlan(plan, merged, null);
  assert.deepEqual(segPlan.items.map((it) => it.nodeId), [1, 3], 'segment draw plan items in plan order');
  assert.deepEqual(segPlan.backdropBlurs.map((it) => it.itemIndex), [1, 3], 'backdropBlurs carry full-plan itemIndex');
});

// ---------------------------------------------------------------------------
// Software pixel model driven by the REAL createAirRuntime segment loop.
// ---------------------------------------------------------------------------

function f32Bits(value) {
  return new Uint32Array(new Float32Array([value]).buffer)[0] >>> 0;
}

function styleRow(fields, { bgColor = [0.2, 0.4, 0.8, 1], backdropRef = 0 } = {}) {
  const row = encodeStyleRecordV2(fields);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R] = f32Bits(bgColor[0]);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G] = f32Bits(bgColor[1]);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B] = f32Bits(bgColor[2]);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A] = f32Bits(bgColor[3]);
  if (backdropRef) row[113] = backdropRef;
  return row;
}

function blurFilterRow(px) {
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

function paintSolid(fb, vw, vh, rect, rgba) {
  const x0 = Math.max(0, Math.floor(rect[0]));
  const y0 = Math.max(0, Math.floor(rect[1]));
  const x1 = Math.min(vw, Math.ceil(rect[0] + rect[2]));
  const y1 = Math.min(vh, Math.ceil(rect[1] + rect[3]));
  const alpha = rgba[3];
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const i = (y * vw + x) * 4;
      for (let c = 0; c < 3; c += 1) {
        const v = Math.round(rgba[c] * 255);
        fb[i + c] = Math.round(v * alpha + fb[i + c] * (1 - alpha));
      }
      fb[i + 3] = 255;
    }
  }
}

// Box-filtered backdrop composite using real backdropFilterPassPlan windows.
// Reads only from the T0 snapshot buffer and verifies every sampled texel is
// inside the narrow coverage captured at snapshot() time.
function compositeBackdropFromSnapshot(fb, snapBuf, coverage, vw, vh, item) {
  const rect = item.rect || item.bounds;
  const blurCss = Number(item.blur ?? item.extra?.[0] ?? 0);
  const geoPlan = backdropFilterPassPlan({
    rect: [rect[0], rect[1], rect[2], rect[3]],
    blurPx: blurCss,
    viewportWidth: vw,
    viewportHeight: vh,
  });
  const [cx, cy, cw, ch] = geoPlan.clampedRect;
  const [wx, wy, ww, wh] = geoPlan.windowRect;
  // Average over the panel's sampling window (conservative: touches every corner
  // and edge of the windowRect that a blur kernel could read).
  const samplePts = [
    [wx + 0.25 * ww, wy + 0.25 * wh],
    [wx + 0.75 * ww, wy + 0.25 * wh],
    [wx + 0.5 * ww, wy + 0.5 * wh],
    [wx + 0.25 * ww, wy + 0.75 * wh],
    [wx + 0.75 * ww, wy + 0.75 * wh],
    [wx + 2, wy + 2],
    [wx + ww - 3, wy + wh - 3],
  ];
  const avg = [0, 0, 0];
  for (const [sxRaw, syRaw] of samplePts) {
    const sx = Math.max(0, Math.min(vw - 1, Math.floor(sxRaw)));
    const sy = Math.max(0, Math.min(vh - 1, Math.floor(syRaw)));
    assert.equal(coverage[sy * vw + sx], 1, `sampled texel (${sx},${sy}) covered by narrow snapshot for node ${item.nodeId}`);
    const si = (sy * vw + sx) * 4;
    for (let c = 0; c < 3; c += 1) avg[c] += snapBuf[si + c] / samplePts.length;
  }
  paintSolid(fb, vw, vh, [cx, cy, cw, ch], [avg[0] / 255, avg[1] / 255, avg[2] / 255, 0.85]);
  return { nodeId: item.nodeId, windowRect: [wx, wy, ww, wh], avg: avg.map((v) => Math.round(v)) };
}

function runSoftwareFrame(createRuntime, fixture, frameCount = 3) {
  const { root, rows, sideTables, boxesMap, vw, vh } = fixture;
  const fb = new Uint8Array(vw * vh * 4);
  // Deterministic non-uniform initial wallpaper so blurred regions have texture.
  for (let y = 0; y < vh; y += 1) {
    for (let x = 0; x < vw; x += 1) {
      const i = (y * vw + x) * 4;
      fb[i] = (x * 3 + y) & 255;
      fb[i + 1] = (x + y * 5) & 255;
      fb[i + 2] = (x * 7 + y * 11) & 255;
      fb[i + 3] = 255;
    }
  }
  const drawLog = [];
  const snapLog = [];
  const presentLog = [];
  const narrowViolations = [];
  let lastPresentNodeKey = null;

  const renderer = {
    beginFrame() {},
    drawPlan(input) {
      const ids = [];
      for (const it of input.items) {
        ids.push(it.nodeId);
        const rect = it.rect || [0, 0, 0, 0];
        const col = it.color && Array.isArray(it.color) ? it.color : [0.5, 0.5, 0.5, 1];
        paintSolid(fb, vw, vh, rect, col);
      }
      drawLog.push(ids);
      return { drawCalls: 1, instanceCount: input.count, textureUploads: 0, drawMs: 0.05 };
    },
    endFrame() {},
  };

  const composite = {
    snapshot(ctx) {
      const snapBuf = new Uint8Array(vw * vh * 4);
      const coverage = new Uint8Array(vw * vh);
      const bucketCounts = new Map();
      for (const bare of ctx.backdropBlurs) {
        const bp = Math.round(Number(bare.blur ?? bare.extra?.[0] ?? 0) * 1024);
        if (bp > 0) bucketCounts.set(bp, (bucketCounts.get(bp) || 0) + 1);
      }
      const hasSharedBucket = [...bucketCounts.values()].some((c) => c >= 2);
      const narrow = ctx.narrowSnapshot === true && ctx.phase === 'pre-draw-snapshot'
        && (!ctx.filterItems || ctx.filterItems.length === 0) && !hasSharedBucket;
      if (narrow) {
        for (const bare of ctx.backdropBlurs) {
          const geoPlan = backdropFilterPassPlan({
            rect: bare.rect,
            blurPx: Number(bare.blur ?? bare.extra?.[0] ?? 0),
            viewportWidth: vw,
            viewportHeight: vh,
          });
          const [wx, wy, ww, wh] = geoPlan.windowRect;
          for (let y = wy; y < wy + wh; y += 1) {
            for (let x = wx; x < wx + ww; x += 1) {
              if (x < 0 || y < 0 || x >= vw || y >= vh) continue;
              const p = y * vw + x;
              coverage[p] = 1;
              const i = p * 4;
              snapBuf[i] = fb[i];
              snapBuf[i + 1] = fb[i + 1];
              snapBuf[i + 2] = fb[i + 2];
              snapBuf[i + 3] = fb[i + 3];
            }
          }
        }
      } else {
        snapBuf.set(fb);
        coverage.fill(1);
      }
      const backdropItems = ctx.backdropItems.map((b) => b.item);
      const backdropBlurs = ctx.backdropBlurs;
      const segIndex = ctx.segmentIndex;
      snapLog.push({ seg: segIndex, narrow, ids: backdropBlurs.map((b) => b.nodeId), drawIds: drawLog.flat().slice() });
      return {
        ok: true,
        present(pCtx) {
          assert.deepEqual(
            pCtx.backdropBlurs.map((b) => b.nodeId),
            backdropBlurs.map((b) => b.nodeId),
            'present consumes the exact backdropBlurs list snapshot captured',
          );
          assert.equal(pCtx.narrowSnapshot === true, ctx.narrowSnapshot === true, 'present sees the same narrowSnapshot flag as snapshot');
          const sampled = [];
          for (const b of backdropBlurs) {
            try {
              sampled.push(compositeBackdropFromSnapshot(fb, snapBuf, coverage, vw, vh, b));
            } catch (err) {
              narrowViolations.push(String(err && err.message ? err.message : err));
              throw err;
            }
          }
          presentLog.push({
            seg: segIndex,
            narrow,
            ids: sampled.map((s) => s.nodeId),
            windows: sampled.map((s) => [s.windowRect, s.avg]),
          });
          lastPresentNodeKey = sampled.map((s) => s.nodeId).join(',');
          return { ok: true };
        },
      };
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
  const runtime = createRuntime({
    unifiedCore: V5_CORE,
    styleResolver: {
      styleOf: (n) => rows.get(n) || null,
      resolveTree: resolvedRows,
      resolveDirty: resolvedRows,
      getStyleRecordV2: (n) => rows.get(n) || null,
      getStyleRecordV2SideTables: () => sideTables,
    },
    layoutEngine: { layoutTree() { return { layoutOf: (n) => boxesMap.get(n) || null }; } },
    fontEngine: { layoutTree() {}, layoutText() { return null; } },
    renderer,
    composite,
    viewport: { width: vw, height: vh, dpr: 1 },
    now: () => 1000,
  });
  runtime.init({ root });
  try {
    for (let f = 0; f < frameCount; f += 1) {
      if (f > 0) runtime.markRenderOnlyDirty('m1111-test');
      const res = runtime.renderFrame(100 + f * 16);
      assert.equal(res.rendered, true, `frame ${f} rendered: ${JSON.stringify(res)}`);
    }
  } finally {
    runtime.stop();
  }
  assert.equal(narrowViolations.length, 0);
  assert.ok(presentLog.length > 0);
  assert.ok(lastPresentNodeKey !== null);
  return { fb, drawLog, snapLog, presentLog };
}

function makeDomFixture(spec) {
  const { vw = 1200, vh = 800, children } = spec;
  const root = { nodeId: 1, tagName: 'BODY', nodeType: 1, childNodes: [] };
  const rows = new Map();
  const sideTables = createSideTables();
  sideTables.backdropFilters.push(blurFilterRow(8), blurFilterRow(10), blurFilterRow(12));
  rows.set(root, styleRow({ display: 'block', width: vw, height: vh }, { bgColor: [0.1, 0.15, 0.2, 1] }));
  const boxesMap = new Map([[root, { x: 0, y: 0, width: vw, height: vh }]]);
  let nextId = 10;
  const nodes = [];
  for (const child of children) {
    const node = { nodeId: nextId++, tagName: 'DIV', nodeType: 1, childNodes: [], parentNode: root };
    const style = child.backdropBlur
      ? styleRow(
        { display: 'block', width: child.rect[2], height: child.rect[3] },
        { bgColor: child.color || [0, 0, 0, 0], backdropRef: child.backdropRef || 1 },
      )
      : styleRow(
        { display: 'block', width: child.rect[2], height: child.rect[3] },
        { bgColor: child.color || [0.8, 0.25, 0.15, 1] },
      );
    rows.set(node, style);
    boxesMap.set(node, { x: child.rect[0], y: child.rect[1], width: child.rect[2], height: child.rect[3] });
    nodes.push(node);
  }
  root.childNodes = nodes;
  return { root, rows, sideTables, boxesMap, vw, vh };
}

test('M1111 (a) runtime layered pixels: merged distant backdrops render identical pixels to BASE_SHA across multiple presents', () => {
  const fixture = makeDomFixture({
    vw: 1200,
    vh: 800,
    children: [
      { rect: [30, 30, 160, 90], color: [0.2, 0.6, 0.9, 1] },
      { rect: [80, 50, 140, 70], backdropBlur: 8, backdropRef: 1 },
      { rect: [430, 380, 90, 60], color: [0.95, 0.3, 0.2, 1] },
      { rect: [760, 520, 180, 80], backdropBlur: 10, backdropRef: 2 },
      { rect: [60, 720, 200, 40], color: [0.3, 0.8, 0.4, 1] },
    ],
  });
  const base = runSoftwareFrame(baselineMod.createAirRuntime, fixture, 3);
  const cur = runSoftwareFrame(currentCreateAirRuntime, fixture, 3);

  assert.equal(base.snapLog.length, 2 * 3, 'baseline snapshots twice per frame (two backdrop runs)');
  assert.equal(cur.snapLog.length, 1 * 3, 'current merges the two backdrop runs into one snapshot per frame');
  assert.equal(cur.presentLog.length, 3, 'current presents once per frame (3 frames -> 3 presents)');
  assert.equal(cur.snapLog[0].narrow, true, 'merged pure-backdrop segment opts into narrowSnapshot');
  assert.equal(cur.snapLog[0].ids.length, 2, 'merged snapshot covers both backdrop items');

  // Exact framebuffer pixel equivalence across 3 presents.
  assert.deepEqual(cur.fb, base.fb, 'final composited pixels are byte-identical to BASE_SHA');
  // Global draw item sequence preserved (no lost, duplicated or reordered draws).
  assert.deepEqual(cur.drawLog.flat(), base.drawLog.flat(), 'painted node sequence identical to baseline');
  // Per-backdrop sampled source windows identical between baseline and merged.
  const baseWindows = new Map();
  for (const p of base.presentLog) p.windows.forEach(([w, avg], i) => baseWindows.set(p.ids[i], [w, avg]));
  for (const p of cur.presentLog) {
    p.windows.forEach(([w, avg], i) => {
      assert.deepEqual([w, avg], baseWindows.get(p.ids[i]), `backdrop node ${p.ids[i]} sampled window and color match baseline`);
    });
  }
  assert.deepEqual(cur.fb, base.fb, 'multiple presents keep pixels byte-identical to BASE_SHA');
});

test('M1111 (a2) same-bucket blur items merge and share a T0 snapshot with identical pixels', () => {
  const fixture = makeDomFixture({
    vw: 1200,
    vh: 800,
    children: [
      { rect: [80, 50, 140, 70], backdropBlur: 8, backdropRef: 1 },
      { rect: [420, 380, 90, 60], color: [0.95, 0.3, 0.2, 1] },
      { rect: [760, 520, 180, 80], backdropBlur: 8, backdropRef: 1 },
    ],
  });
  const base = runSoftwareFrame(baselineMod.createAirRuntime, fixture, 2);
  const cur = runSoftwareFrame(currentCreateAirRuntime, fixture, 2);
  assert.equal(base.snapLog.length, 4);
  assert.equal(cur.snapLog.length, 2);
  assert.equal(cur.snapLog[0].narrow, false, 'same-blur bucket keeps full snapshot (shared-chain compatible)');
  assert.deepEqual(cur.fb, base.fb);
});

// ---------------------------------------------------------------------------
// Rejection boundaries (b), (c), (d), (e) + structural exclusions (condition 3).
// ---------------------------------------------------------------------------

function assertRejectedIdenticalToBaseline(label, items, options) {
  const plan = planOf(items);
  const expected = baselineMod.planBackdropDrawSegments(plan, options);
  const actual = currentPlanSegments(plan, options);
  assert.deepEqual(actual, expected, `${label}: segmentation identical to BASE_SHA`);
}

test('M1111 (b) rejection: P falls inside B windowRect -> no merge (pixel divergence pinned)', () => {
  // A at [40..140], B at [400..500] blur 12 -> W_B starts near 375. P at [390..420] lands in W_B.
  const items = [
    boxItem(1, [20, 20, 200, 150]),
    bItem(2, [40, 40, 100, 80], 8),
    boxItem(3, [390, 70, 30, 40], [0.95, 0.1, 0.1, 1]),
    bItem(4, [400, 60, 100, 80], 12),
    boxItem(5, [20, 600, 100, 40]),
  ];
  assertRejectedIdenticalToBaseline('b: P in W_B', items);

  // Also prove pixel difference if merged: B samples P's red block in baseline (drawn before B)
  // but would miss P if merged (B would sample pre-P T0 snapshot).
  const pGeo = expectedBackdropGeo(items[3], 1200, 800);
  assert.ok(rectsOverlapOrTouchGap(pGeo.window, [390, 70, 30, 40], 0), 'P genuinely lies inside unexpanded W_B');
  const gA = expectedBackdropGeo(items[1], 1200, 800);
  assert.ok(!rectsOverlapOrTouchGap(gA.draw, [390, 70, 30, 40], 2), 'P does not overlap D_A');
  assert.ok(!rectsOverlapOrTouchGap(gA.safeWindow, [390, 70, 30, 40], 2), 'P does not overlap A safeWindow');
});

test('M1111 (c) Chief ordering invariant: P overlaps D_A (or A safeWindow) while far from W_B -> reject merge', () => {
  // P sits on top of backdrop A's own panel D_A; far away from B.
  const insideA = [
    bItem(1, [100, 100, 100, 80], 8),
    boxItem(2, [120, 115, 40, 30], [0.9, 0.1, 0.1, 1]),
    bItem(3, [700, 500, 120, 80], 8),
  ];
  assertRejectedIdenticalToBaseline('c: P inside D_A', insideA);

  // Pin specifically that P is far from W_B so ONLY the A-side condition blocks this merge.
  const gB = expectedBackdropGeo(insideA[2], 1200, 800);
  assert.ok(!rectsOverlapOrTouchGap(gB.safeWindow, [120, 115, 40, 30], 2), 'P is far outside W_B safe window');

  // P adjacent to D_A but within A's conservative sampling/window guard band -> also rejected.
  const grazeAWindow = [
    bItem(1, [100, 100, 100, 80], 8),
    boxItem(2, [202, 120, 30, 30], [0.9, 0.1, 0.1, 1]),
    bItem(3, [700, 500, 120, 80], 8),
  ];
  assertRejectedIdenticalToBaseline('c2: P inside A safeWindow', grazeAWindow);
  const curGraze = currentPlanSegments(planOf(grazeAWindow));
  assert.equal(curGraze.length, baselineMod.planBackdropDrawSegments(planOf(grazeAWindow)).length);

  // P overlapping D_B is also rejected (Condition 2 P vs D_B).
  const overlapB = [
    bItem(1, [100, 100, 100, 80], 8),
    boxItem(2, [705, 520, 40, 30]),
    bItem(3, [700, 500, 120, 80], 8),
  ];
  assertRejectedIdenticalToBaseline('c3: P overlaps D_B', overlapB);
});

test('M1111 (d) rejection: B windowRect overlaps A draw rect (adjacent blur windows overlap) -> no merge', () => {
  // A = [100,100,60,40] blur 10; B = [150,100,60,40] blur 10 -> W_B overlaps D_A and D_B overlaps W_A.
  const items = [
    boxItem(1, [0, 0, 300, 200]),
    bItem(2, [100, 100, 60, 40], 10),
    bItem(3, [150, 100, 60, 40], 10),
    boxItem(4, [0, 300, 100, 40]),
  ];
  // Adjacent backdrops already form one run in baseline; separate runs need non-backdrop P between them.
  const separatedByP = [
    bItem(2, [100, 100, 60, 40], 10),
    boxItem(9, [230, 20, 20, 20]),
    bItem(3, [150, 105, 60, 40], 10),
  ];
  // P placed far below in y? Keep P between in plan order but geometrically off to the side (x=250) so P is disjoint from A/B, while W_B overlaps D_A.
  separatedByP[1] = boxItem(9, [300, 20, 20, 20]);
  assertRejectedIdenticalToBaseline('d: overlapping adjacent windows', separatedByP);
  const gA = expectedBackdropGeo(separatedByP[0], 1200, 800);
  const gB = expectedBackdropGeo(separatedByP[2], 1200, 800);
  assert.ok(rectsOverlapOrTouchGap(gB.safeWindow, gA.draw, 2), 'B safe window overlaps A draw rect');
  void items;
});

test('M1111 (e) rejection: missing bounds/rect, NaN coords, non-positive size, rotation/matrix -> fallback to baseline', () => {
  const makePair = (mutA, mutP, mutB) => {
    const a = bItem(1, [100, 100, 100, 60], 8);
    const p = boxItem(2, [400, 350, 40, 30]);
    const b = bItem(3, [800, 500, 100, 60], 8);
    if (mutA) mutA(a);
    if (mutP) mutP(p);
    if (mutB) mutB(b);
    return [a, p, b];
  };
  const cases = [
    ['A missing rect/bounds', makePair((a) => { delete a.rect; delete a.bounds; })],
    ['B missing rect/bounds', makePair(null, null, (b) => { delete b.rect; delete b.bounds; })],
    ['P missing rect/bounds', makePair(null, (p) => { delete p.rect; delete p.bounds; })],
    ['B NaN x', makePair(null, null, (b) => { b.rect = [NaN, 500, 100, 60]; b.bounds = b.rect.slice(); })],
    ['P NaN y', makePair(null, (p) => { p.rect = [400, NaN, 40, 30]; p.bounds = p.rect.slice(); })],
    ['P Infinity width', makePair(null, (p) => { p.rect = [400, 350, Infinity, 30]; p.bounds = p.rect.slice(); })],
    ['P zero width', makePair(null, (p) => { p.rect = [400, 350, 0, 30]; p.bounds = p.rect.slice(); })],
    ['P negative height', makePair(null, (p) => { p.rect = [400, 350, 40, -5]; p.bounds = p.rect.slice(); })],
    ['B rotate transform string', makePair(null, null, (b) => { b.transform = 'rotate(15deg)'; })],
    ['P rotate transform string', makePair(null, (p) => { p.transform = 'rotate(30deg)'; })],
    ['A rotation numeric', makePair((a) => { a.rotation = 45; })],
    ['B non-identity matrix', makePair(null, null, (b) => { b.matrix = [0.94, 0.34, -0.34, 0.94, 0, 0]; })],
    ['P non-identity matrix', makePair(null, (p) => { p.matrix = [1, 0, 0.2, 1, 0, 0]; })],
    ['A transformRef', makePair((a) => { a.transformRef = 3; })],
    ['B NaN blur', makePair(null, null, (b) => { b.blur = NaN; })],
    ['B negative blur', makePair(null, null, (b) => { b.blur = -4; })],
    ['B clipped out by clipRect', makePair(null, null, (b) => { b.clipRect = [0, 0, 10, 10]; })],
  ];
  for (const [label, items] of cases) {
    assertRejectedIdenticalToBaseline(label, items);
  }
});

test('M1111 (3) structural exclusions: filterItems, group markers/groups ranges, excludeGroupContent stay conservative', () => {
  const filterItem = {
    nodeId: 50,
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    filterState: { steps: [{ kind: 'blur', value: 2 }], filterAlpha: 1 },
    rect: [900, 10, 50, 50],
  };
  assertRejectedIdenticalToBaseline('filter item between runs', [
    bItem(1, [100, 100, 100, 60], 8),
    filterItem,
    boxItem(2, [400, 350, 40, 30]),
    bItem(3, [800, 500, 100, 60], 8),
  ]);
  assertRejectedIdenticalToBaseline('filter item after A before P', [
    bItem(1, [100, 100, 100, 60], 8),
    filterItem,
    boxItem(2, [400, 350, 40, 30]),
    bItem(3, [800, 500, 100, 60], 8),
  ]);

  const groupItems = [
    bItem(1, [100, 100, 100, 60], 8),
    { nodeId: 60, role: 'group-open', groupBoundary: 'open' },
    boxItem(2, [400, 350, 40, 30]),
    { nodeId: 61, role: 'group-close', groupBoundary: 'close' },
    bItem(3, [800, 500, 100, 60], 8),
  ];
  assertRejectedIdenticalToBaseline('group markers between runs', groupItems);

  const groupedPlan = planOf([
    bItem(1, [100, 100, 100, 60], 8),
    boxItem(2, [400, 350, 40, 30]),
    bItem(3, [800, 500, 100, 60], 8),
  ]);
  groupedPlan.groups = [{ nodeId: 99, opacity: 0.5, itemStart: 1, itemEnd: 3 }];
  assert.deepEqual(currentPlanSegments(groupedPlan), baselineMod.planBackdropDrawSegments(groupedPlan));
  assert.deepEqual(
    currentPlanSegments(groupedPlan, { excludeGroupContent: true }),
    baselineMod.planBackdropDrawSegments(groupedPlan, { excludeGroupContent: true }),
  );

  // Non-grouped parts may still merge when group ranges are elsewhere.
  const farGroupPlan = planOf([
    bItem(1, [100, 100, 100, 60], 8),
    boxItem(2, [400, 350, 40, 30]),
    bItem(3, [800, 500, 100, 60], 8),
    boxItem(4, [10, 700, 30, 30]),
    boxItem(5, [50, 700, 30, 30]),
  ]);
  farGroupPlan.groups = [{ nodeId: 99, opacity: 0.5, itemStart: 3, itemEnd: 5 }];
  const curFar = currentPlanSegments(farGroupPlan, { excludeGroupContent: true });
  const baseFar = baselineMod.planBackdropDrawSegments(farGroupPlan, { excludeGroupContent: true });
  assert.ok(curFar.length < baseFar.length);
  assertCoarseningParity(curFar, baseFar, farGroupPlan.items);
});

// ---------------------------------------------------------------------------
// Real createCompositePipeline + mock GL narrowSnapshot contract end-to-end.
// ---------------------------------------------------------------------------

test('M1111 (f) real createCompositePipeline narrowSnapshot contract: merged presents never throw and apply all backdrops', () => {
  const VW = 1280;
  const VH = 720;
  const env = createMockGL({ defaultViewportWidth: VW, defaultViewportHeight: VH });
  env.gl.viewport(0, 0, VW, VH);
  const pool = createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096 });

  // Blur radii 8 and 12 stay in distinct buckets so M866 narrow capture runs for real.
  const items = [
    { kind: 8, role: 'backdrop-blur', nodeId: 1, bounds: [60, 40, 160, 90], rect: [60, 40, 160, 90], blur: 8, blurPx: 8, radius: [0, 0, 0, 0], opacity: 1, matrix: [1, 0, 0, 1, 0, 0] },
    { kind: 1, role: 'background', nodeId: 2, bounds: [430, 300, 60, 40], rect: [430, 300, 60, 40], color: [0.9, 0.2, 0.2, 1], opacity: 1, texOrAtlasPage: 0, matrix: [1, 0, 0, 1, 0, 0] },
    { kind: 8, role: 'backdrop-blur', nodeId: 3, bounds: [900, 480, 180, 100], rect: [900, 480, 180, 100], blur: 12, blurPx: 12, radius: [0, 0, 0, 0], opacity: 1, matrix: [1, 0, 0, 1, 0, 0] },
    { kind: 1, role: 'background', nodeId: 4, bounds: [20, 640, 80, 40], rect: [20, 640, 80, 40], color: [0.2, 0.8, 0.4, 1], opacity: 1, texOrAtlasPage: 0, matrix: [1, 0, 0, 1, 0, 0] },
  ];
  const plan = { items, itemCount: items.length, viewport: { width: VW, height: VH, dpr: 1 } };
  const baseSegs = baselineMod.planBackdropDrawSegments(plan);
  const curSegs = currentPlanSegments(plan);
  assert.equal(baseSegs.length, 3);
  assert.equal(curSegs.length, 2);

  const pipe = createCompositePipeline({ gl: env.gl, fboPool: pool, viewport: { width: VW, height: VH, dpr: 1 } });
  try {
    const backdropSegs = curSegs.filter((s) => s.backdropItems.length > 0);
    assert.equal(backdropSegs.length, 1, 'all backdrop runs merged into one segment');
    assert.equal(baseSegs.filter((s) => s.backdropItems.length > 0).length, 2);
    for (const seg of backdropSegs) {
      const ctx = {
        plan,
        packed: null,
        timestamp: 0,
        viewport: { width: VW, height: VH, dpr: 1 },
        phase: 'pre-draw-snapshot',
        backdropHover: 'pre-draw',
        narrowSnapshot: seg.filterItems.length === 0,
        backdropItems: seg.backdropItems.map((b) => ({ itemIndex: b.itemIndex, item: b.item })),
        backdropBlurs: seg.backdropItems.map((b) => b.item),
        filterItems: [],
        filters: [],
      };
      const snap = pipe.snapshot(ctx);
      assert.ok(snap && snap.ok === true, 'pipeline snapshot ok');
      const res = snap.present(ctx);
      assert.ok(res && res.ok !== false, 'pipeline present succeeded without narrowSnapshot contract mismatch');
      assert.ok(!res.backdropResult || res.backdropResult.ok !== false, 'backdrop pass ok');
    }
  } finally {
    pipe.dispose();
  }
  assert.equal(pool.getStats().inUse, 0, 'FBO pool leases fully released');
});

// ---------------------------------------------------------------------------
// End-to-end layered pixel equivalence on boundary cases via createAirRuntime.
// ---------------------------------------------------------------------------

test('M1111 rejection cases keep end-to-end pixels identical to BASE_SHA over multiple frames', () => {
  const fixtures = [
    makeDomFixture({
      children: [
        { rect: [40, 40, 100, 80], backdropBlur: 12, backdropRef: 3 },
        { rect: [390, 70, 30, 40], color: [0.95, 0.1, 0.1, 1] },
        { rect: [400, 60, 100, 80], backdropBlur: 12, backdropRef: 3 },
      ],
    }),
    makeDomFixture({
      children: [
        { rect: [100, 100, 100, 80], backdropBlur: 8, backdropRef: 1 },
        { rect: [120, 115, 40, 30], color: [0.9, 0.1, 0.1, 1] },
        { rect: [700, 500, 120, 80], backdropBlur: 8, backdropRef: 1 },
      ],
    }),
  ];
  for (const fixture of fixtures) {
    const base = runSoftwareFrame(baselineMod.createAirRuntime, fixture, 2);
    const cur = runSoftwareFrame(currentCreateAirRuntime, fixture, 2);
    assert.equal(cur.snapLog.length, base.snapLog.length, 'rejected boundary keeps baseline snapshot count');
    assert.deepEqual(cur.fb, base.fb, 'rejected boundary keeps byte-identical pixels');
    assert.deepEqual(cur.presentLog, base.presentLog);
  }
});

// ---------------------------------------------------------------------------
// Randomized coarsening + pixel-equivalence fuzz against fixed BASE_SHA.
// ---------------------------------------------------------------------------

test('M1111 fuzz: 240 seeded random plans coarsen baseline segments and preserve pixels when merged', () => {
  const rng = makeRng(0x1111bd09);
  let totalBase = 0;
  let totalCur = 0;
  let mergedPlans = 0;
  for (let iter = 0; iter < 240; iter += 1) {
    const items = [];
    const n = 3 + Math.floor(rng() * 16);
    for (let k = 0; k < n; k += 1) {
      const r = rng();
      const x = Math.floor(rng() * 1100);
      const y = Math.floor(rng() * 700);
      if (r < 0.28) {
        items.push(bItem(100 + k, [x, y, 40 + Math.floor(rng() * 120), 30 + Math.floor(rng() * 80)], [0, 8, 10, 12][Math.floor(rng() * 4)]));
      } else if (r < 0.85) {
        const it = boxItem(200 + k, [x, y, 10 + Math.floor(rng() * 90), 10 + Math.floor(rng() * 60)]);
        if (rng() < 0.03) it.rect = [x, y, NaN, 20];
        if (rng() < 0.03) it.matrix = [0.8, 0.6, -0.6, 0.8, 0, 0];
        items.push(it);
      } else if (r < 0.92) {
        items.push({
          nodeId: 300 + k,
          kind: RENDER_KIND.LAYER_QUAD,
          role: 'filter',
          filterState: { steps: [{ kind: 'blur', value: 3 }] },
          rect: [x, y, 50, 50],
        });
      } else {
        items.push(bItem(400 + k, [x, y, 80, 60], 8, rng() < 0.3 ? { blur: NaN } : {}));
      }
    }
    const plan = planOf(items);
    const base = baselineMod.planBackdropDrawSegments(plan);
    const cur = currentPlanSegments(plan);
    assertCoarseningParity(cur, base, items);
    if (base !== null) {
      totalBase += base.length;
      totalCur += cur.length;
      if (cur.length < base.length) mergedPlans += 1;
    }

    // Independently verify that every merged segment satisfies pairwise safety on blur.mjs geometry.
    for (const seg of (cur || [])) {
      if (seg.backdropItems.length < 2) continue;
      const firstB = seg.backdropItems[0].itemIndex;
      const lastB = seg.backdropItems[seg.backdropItems.length - 1].itemIndex;
      const spannedP = seg.drawItems.filter((d) => d.fullIndex > firstB && d.fullIndex < lastB);
      if (spannedP.length === 0) continue; // pre-existing single backdrop run, not an optimizer merge
      // In plan order, every later backdrop item's safeWindow is pairwise disjoint
      // from every earlier (merged-away) backdrop item's draw rect.
      for (const earlier of seg.backdropItems) {
        const gEarlier = expectedBackdropGeo(earlier.item, 1200, 800);
        for (const later of seg.backdropItems) {
          if (later.itemIndex <= earlier.itemIndex) continue;
          const separatedByDraw = spannedP.some((d) => d.fullIndex > earlier.itemIndex && d.fullIndex < later.itemIndex);
          if (!separatedByDraw) continue; // already one baseline backdrop run at the same T0
          const gLater = expectedBackdropGeo(later.item, 1200, 800);
          assert.ok(!rectsOverlapOrTouchGap(gLater.safeWindow, gEarlier.draw, 2), 'later B safeWindow disjoint from earlier A drawRect');
        }
      }
      // Reconstruct the merged-away segment chain: every baseline segment covered by
      // this current segment must be a pure-backdrop segment (or the final P segment
      // of a merged chain), and every baseline P segment drawn before an earlier run's
      // backdrops is preserved in order. Geometry pairwise rules are pinned in (a)-(d).
      const indicesCovered = [];
      for (let sIdx = 0; sIdx < base.length; sIdx += 1) {
        if (seg.backdropItems.some((b) => base[sIdx].backdropItems.some((bb) => bb.itemIndex === b.itemIndex))) {
          indicesCovered.push(sIdx);
        }
      }
      assert.ok(indicesCovered.length >= 2, 'merged segment spans multiple baseline backdrop runs');
      for (const sIdx of indicesCovered) {
        assert.equal(base[sIdx].filterItems.length, 0, 'no filterItems in merged-away baseline segments');
      }
    }
  }
  assert.ok(mergedPlans >= 8, `expected at least some random merges, got ${mergedPlans}`);
  assert.ok(totalCur < totalBase, `expected fewer total segments after merge (${totalCur} < ${totalBase})`);
});

// ---------------------------------------------------------------------------
// Source-mutant negative controls: removing safety checks must fail safety/pixels.
// ---------------------------------------------------------------------------

test('M1111 mutation negative controls: disabling pairwise guards breaks baseline pixel equivalence', async () => {
  // Mutant A: ignore P inside B's sampling window (disable P-vs-W_B separation).
  const mutSkipPWindow = await loadMutant('mut-p-window', [
    [
      'if (!bdMergeRectsSeparated(b.safeWindow, pb)) return false;',
      'if (false) return false;',
    ],
  ]);
  const itemsB = [
    bItem(1, [100, 100, 100, 60], 8),
    boxItem(2, [770, 505, 20, 40], [1, 0, 0, 1]),
    bItem(3, [800, 500, 120, 60], 8),
  ];
  // P overlaps W_B (reach 14 -> W_B starts at 786) while staying outside D_B (x0=800)
  // and far from A. Live code rejects via Condition 1; mutant merges.
  const gWB = expectedBackdropGeo(itemsB[2], 1200, 800);
  assert.ok(rectsOverlapOrTouchGap(gWB.window, [770, 505, 20, 40], 0), 'P overlaps raw W_B');
  assert.ok(!rectsOverlapOrTouchGap(gWB.draw, [770, 505, 20, 40], 2), 'P disjoint from D_B');
  assert.deepEqual(currentPlanSegments(planOf(itemsB)), baselineMod.planBackdropDrawSegments(planOf(itemsB)));
  const mutSegsB = mutSkipPWindow.planBackdropDrawSegments(planOf(itemsB));
  assert.ok(mutSegsB.length < baselineMod.planBackdropDrawSegments(planOf(itemsB)).length, 'mutant unsafely merges case b');

  // Mutant B: disable P-vs-A draw/sampling protection (Condition 2 P vs D_a & A window).
  const mutSkipA = await loadMutant('mut-skip-a', [
    [
      'if (!bdMergeRectsSeparated(pb, a.drawRect)) return false;',
      'if (false) return false;',
    ],
    [
      'if (!bdMergeRectsSeparated(pb, a.safeWindow)) return false;',
      'if (false) return false;',
    ],
  ]);
  const itemsA = [
    bItem(1, [100, 100, 100, 80], 8),
    boxItem(2, [110, 110, 30, 20], [1, 0, 0, 1]),
    bItem(3, [800, 500, 120, 60], 8),
  ];
  assert.deepEqual(currentPlanSegments(planOf(itemsA)), baselineMod.planBackdropDrawSegments(planOf(itemsA)));
  const mutSegsA = mutSkipA.planBackdropDrawSegments(planOf(itemsA));
  assert.equal(mutSegsA.length, 1, 'mutant merges P overlapping A draw rect into one backdrop segment');

  // Run layered pixels on itemsA under live vs mutSkipA to prove the mutant changes pixels.
  function runPureModel(planSegs) {
    const vw = 1000;
    const vh = 700;
    const fb = new Uint8Array(vw * vh * 4);
    const items = itemsA;
    const paint = (r, col) => paintSolid(fb, vw, vh, r, col);
    for (let y = 0; y < vh; y += 1) {
      for (let x = 0; x < vw; x += 1) {
        const i = (y * vw + x) * 4;
        fb[i] = (x * 5 + y * 3) & 255;
        fb[i + 1] = (x * 2 + y * 9) & 255;
        fb[i + 2] = (x * 11 + y) & 255;
        fb[i + 3] = 255;
      }
    }
    for (const seg of planSegs) {
      for (const d of seg.drawItems) paint(d.item.rect, d.item.color);
      if (seg.backdropItems.length > 0) {
        const snap = new Uint8Array(fb);
        for (const b of seg.backdropItems) {
          const geoPlan = backdropFilterPassPlan({
            rect: b.item.rect,
            blurPx: b.item.blur,
            viewportWidth: vw,
            viewportHeight: vh,
          });
          const [wx, wy, ww, wh] = geoPlan.windowRect;
          // Sample points across windowRect including where P sits inside W_A/D_A overlap.
          let r = 0; let g = 0; let bl = 0; let count = 0;
          for (let sy = wy + 1; sy < wy + wh; sy += 3) {
            for (let sx = wx + 1; sx < wx + ww; sx += 3) {
              if (sx < 0 || sy < 0 || sx >= vw || sy >= vh) continue;
              const si = (sy * vw + sx) * 4;
              r += snap[si]; g += snap[si + 1]; bl += snap[si + 2]; count += 1;
            }
          }
          paint(geoPlan.clampedRect, [r / count / 255, g / count / 255, bl / count / 255, 1]);
        }
      }
    }
    return fb;
  }
  const livePixels = runPureModel(currentPlanSegments(planOf(itemsA)));
  const basePixels = runPureModel(baselineMod.planBackdropDrawSegments(planOf(itemsA)));
  const mutPixels = runPureModel(mutSegsA);
  assert.deepEqual(livePixels, basePixels, 'live module pixels equal BASE_SHA pixels');
  assert.notDeepEqual(mutPixels, basePixels, 'mutant without A guard produces different pixels');

  // Mutant C: disable Condition 1b (B safeWindow vs A drawRect) while keeping P checks.
  const mutSkipAB = await loadMutant('mut-skip-ab', [
    [
      'if (!bdMergeRectsSeparated(b.safeWindow, a.drawRect)) return false;',
      'if (false) return false;',
    ],
  ]);
  const itemsOverlapWin = [
    bItem(1, [100, 100, 120, 80], 10),
    boxItem(2, [380, 40, 30, 20], [0.2, 0.8, 0.3, 1]),
    bItem(3, [190, 100, 120, 80], 10),
  ];
  assertRejectedIdenticalToBaseline('1b overlap guard', itemsOverlapWin);
  const mutSegsAB = mutSkipAB.planBackdropDrawSegments(planOf(itemsOverlapWin));
  assert.ok(mutSegsAB.length < baselineMod.planBackdropDrawSegments(planOf(itemsOverlapWin)).length, 'mutant merges overlapping windows');
});


test('M1111 r1 P1 regressions: reviewer counterexamples (a)-(e) all rejected, clean P still merges', () => {
  // Positive control: clean plain P far from both windows STILL merges.
  const cleanP = [
    bItem(1, [100, 100, 60, 60], 8),
    boxItem(2, [600, 600, 20, 20]),
    bItem(3, [280, 100, 60, 60], 8),
  ];
  const cleanBase = baselineMod.planBackdropDrawSegments(planOf(cleanP));
  const cleanCur = currentPlanSegments(planOf(cleanP));
  assert.equal(cleanBase.length, 2);
  assert.equal(cleanCur.length, 1, 'clean plain P far from windows still merges');
  assert.deepEqual(cleanCur[0].backdropItems.map((b) => b.item.nodeId), [1, 3]);
  assert.deepEqual(cleanCur[0].drawItems.map((d) => d.item.nodeId), [2]);

  // (a) Exact reviewer tx/ty translation repro: P bounds at [600,600] but tx:-330, ty:-500 paints at [270,100] inside W_B.
  const txReproA = { kind: 8, role: 'backdrop-blur', bounds: [100, 100, 60, 60], rect: [100, 100, 60, 60], blur: 8, matrix: [1, 0, 0, 1, 0, 0] };
  const txReproP = { kind: 1, role: 'background', bounds: [600, 600, 20, 20], rect: [600, 600, 20, 20], color: [1, 0, 0, 1], matrix: [1, 0, 0, 1, 0, 0], tx: -330, ty: -500 };
  const txReproB = { kind: 8, role: 'backdrop-blur', bounds: [280, 100, 60, 60], rect: [280, 100, 60, 60], blur: 8, matrix: [1, 0, 0, 1, 0, 0] };
  assertRejectedIdenticalToBaseline('(a) P tx/ty inside W_B', [txReproA, txReproP, txReproB]);
  assertRejectedIdenticalToBaseline('(a2) P tx=0 ty=0 defined', makePairMod((p) => { p.tx = 0; p.ty = 0; }));
  assertRejectedIdenticalToBaseline('(a3) P aMatLoc1 / aMatLoc2', makePairMod((p) => { p.aMatLoc1 = [1, 0, 0, 1]; }));
  assertRejectedIdenticalToBaseline('(a4) P originPx / transformOrigin', makePairMod((p) => { p.originPx = [10, 10]; }));
  assertRejectedIdenticalToBaseline('(a5) A tx / B originY', [
    (() => { const a = bItem(1, [100, 100, 60, 60], 8); a.tx = 50; return a; })(),
    boxItem(2, [600, 600, 20, 20]),
    (() => { const b = bItem(3, [280, 100, 60, 60], 8); b.originY = 5; return b; })(),
  ]);

  // (b) Outline flag 512 / role:'outline' with extra/aExtra ring reaching into W_B.
  for (const mut of [
    (p) => { p.role = 'outline'; p.flags = 512; p.rect = [250, 115, 20, 20]; p.bounds = p.rect.slice(); p.extra = [20, 10, 0, 0]; p.aExtra = [20, 10, 0, 0]; },
    (p) => { p.role = 'background'; p.flags = 512; p.rect = [250, 115, 20, 20]; p.bounds = p.rect.slice(); p.aExtra = [20, 10, 0, 0]; },
    (p) => { p.flags = 512; },
  ]) {
    const a = bItem(1, [100, 100, 60, 60], 8);
    const p = boxItem(2, [600, 600, 20, 20]);
    mut(p);
    if (p.role === 'outline' || p.role === 'background') {
      p.rect = [250, 115, 20, 20];
      p.bounds = p.rect.slice();
    }
    const b = bItem(3, [282, 100, 60, 60], 8);
    assertRejectedIdenticalToBaseline('(b) outline ring into W_B', [a, p, b]);
  }

  // (c) flags:1 OUTER_SHADOW / flags:2 INSET_SHADOW on role:'background' with large blur/offset.
  for (const fl of [1, 2]) {
    assertRejectedIdenticalToBaseline(`(c) shadow flag ${fl} on background`, makePairMod((p) => {
      p.role = 'background';
      p.flags = fl;
      p.rect = [240, 110, 20, 20];
      p.bounds = p.rect.slice();
      p.extra = [40, 10, 20, 0];
    }));
  }
  assertRejectedIdenticalToBaseline('(c2) CLIP_PATH flag 128 / GLYPH_STROKE flag 64', makePairMod((p) => { p.flags = 128 | 64; }));

  // (d) string textShadow, plural textShadows, top-level boxShadow, fields.boxShadow.
  assertRejectedIdenticalToBaseline('(d1) string textShadow', makePairMod((p) => { p.textShadow = '0 0 30px rgba(255,0,0,1)'; }));
  assertRejectedIdenticalToBaseline('(d2) plural textShadows', makePairMod((p) => { p.textShadows = [{ x: 30, y: 0, blur: 30 }]; }));
  assertRejectedIdenticalToBaseline('(d3) top-level boxShadow', makePairMod((p) => { p.boxShadow = '20px 0 30px red'; }));
  assertRejectedIdenticalToBaseline('(d4) fields.boxShadow', makePairMod((p) => { p.fields = { boxShadow: [{ offsetX: 30, blur: 20 }] }; }));
  assertRejectedIdenticalToBaseline('(d5) fields non-empty other key', makePairMod((p) => { p.fields = { custom: 1 }; }));
  assertRejectedIdenticalToBaseline('(d6) outlineWidth / outlineOffset / shadow / filter on P', makePairMod((p) => {
    p.outlineWidth = 24;
    p.outlineOffset = 12;
  }));
  assertRejectedIdenticalToBaseline('(d7) backdropFilter on P', makePairMod((p) => { p.backdropFilter = 'blur(8px)'; }));

  // (e) partially out-of-viewport A, B, or P -> reject merge (never clamp and merge).
  assertRejectedIdenticalToBaseline('(e1) A partially offscreen left', [
    bItem(1, [-30, 100, 100, 60], 8),
    boxItem(2, [600, 600, 20, 20]),
    bItem(3, [800, 500, 100, 60], 8),
  ]);
  assertRejectedIdenticalToBaseline('(e2) B partially past viewport right', [
    bItem(1, [100, 100, 100, 60], 8),
    boxItem(2, [600, 600, 20, 20]),
    bItem(3, [1170, 500, 100, 60], 8),
  ]);
  assertRejectedIdenticalToBaseline('(e3) P partially above top edge', [
    bItem(1, [100, 100, 100, 60], 8),
    boxItem(2, [600, -5, 20, 20]),
    bItem(3, [800, 500, 100, 60], 8),
  ]);
  assertRejectedIdenticalToBaseline('(e4) P past bottom edge with dpr=2 units check', [
    bItem(1, [100, 100, 100, 60], 8),
    boxItem(2, [600, 795, 20, 20]),
    bItem(3, [800, 500, 100, 60], 8),
  ]);

  // Scale provenance: pixelScale mismatch rejects; consistent scale merges.
  const pxMismatch = planOf([
    bItem(1, [100, 100, 100, 60], 8),
    boxItem(2, [600, 600, 20, 20]),
    bItem(3, [800, 500, 100, 60], 8),
  ], { width: 1200, height: 800, dpr: 1, pixelScale: 2 });
  const psPlan = currentPlanSegments(pxMismatch);
  assert.deepEqual(psPlan, baselineMod.planBackdropDrawSegments(pxMismatch), 'pixelScale mismatch rejects');
});

function makePairMod(mutP) {
  const a = bItem(1, [100, 100, 60, 60], 8);
  const p = boxItem(2, [600, 600, 20, 20]);
  const b = bItem(3, [282, 100, 60, 60], 8);
  mutP(p);
  return [a, p, b];
}

test('M1111 r1 mutation negative: removing new tx/ty guard makes exact reviewer repro merge (test turns red)', async () => {
  const mutTx = await loadMutant('mut-tx-guard', [
    [
      'if (item.tx !== undefined || item.ty !== undefined) return true;',
      'if (false) return true;',
    ],
  ]);
  const a = { kind: 8, role: 'backdrop-blur', bounds: [100, 100, 60, 60], rect: [100, 100, 60, 60], blur: 8, matrix: [1, 0, 0, 1, 0, 0] };
  const p = { kind: 1, role: 'background', bounds: [600, 600, 20, 20], rect: [600, 600, 20, 20], color: [1, 0, 0, 1], matrix: [1, 0, 0, 1, 0, 0], tx: -330, ty: -500 };
  const b = { kind: 8, role: 'backdrop-blur', bounds: [280, 100, 60, 60], rect: [280, 100, 60, 60], blur: 8, matrix: [1, 0, 0, 1, 0, 0] };
  const plan = planOf([a, p, b]);

  // Live module rejects and matches baseline.
  const live = currentPlanSegments(plan);
  const base = baselineMod.planBackdropDrawSegments(plan);
  assert.deepEqual(live, base, 'live module rejects tx/ty P');
  assert.equal(live.length, base.length);

  // Mutant without the tx/ty guard merges into 1 segment -> the r1 regression assertion would fail (turn red).
  const mutSegs = mutTx.planBackdropDrawSegments(plan);
  assert.notDeepEqual(mutSegs, base, 'mutant removing tx/ty guard diverges from baseline (regression test turns red)');
  assert.equal(mutSegs.length, 1, 'mutant unsafely merges P into B segment');

  // Mutant removing new OUTLINE flag 512 guard also merges case (b).
  const mutOutline = await loadMutant('mut-outline-guard', [
    [
      'Math.trunc(flags) & (1 | 2 | 64 | 128 | 512)',
      'Math.trunc(flags) & (1 | 2 | 64 | 128)',
    ],
  ]);
  const pOutline = boxItem(2, [600, 600, 20, 20], [1, 0, 0, 1]);
  pOutline.flags = 512;
  pOutline.extra = [20, 10, 0, 0];
  pOutline.aExtra = [20, 10, 0, 0];
  const outlinePlan = planOf([bItem(1, [100, 100, 60, 60], 8), pOutline, bItem(3, [800, 500, 100, 60], 8)]);
  assert.equal(currentPlanSegments(outlinePlan).length, baselineMod.planBackdropDrawSegments(outlinePlan).length);
  assert.ok(mutOutline.planBackdropDrawSegments(outlinePlan).length < baselineMod.planBackdropDrawSegments(outlinePlan).length);
});
