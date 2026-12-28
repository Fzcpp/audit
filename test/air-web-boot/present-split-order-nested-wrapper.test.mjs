// M1066: webgl2-3d cumulative backdrop segments must never repaint the opaque
// root html/body background over the 3D scene.
//
// Pure Node reproduction on the real `createAirGameBoot` + `air-assembly` +
// `air-runtime` pipeline (no Chrome): pages whose WebGL `<canvas id="stage">`
// sits inside `<div id="app">` (random-dice shape) or directly under `<body>`
// (crossy / clash-royale shape), with opaque html/body background and multiple
// non-adjacent `backdrop-filter` UI panels, draw via air-runtime's M765
// cumulative segments: every segment passes full `drawPlan.items` while
// `count`/`instances` hold only the cumulative packed prefix `items[0..count)`.
// Before this fix, segments 1..K-1 failed `planPresentSplit`'s
// `declaredCount !== total` guard AND `laterSegmentSkip`, fell into
// `bufferedSegmentSplit` (`{ prefix, total: count }`), repainted the opaque
// html/body background AFTER segment 0's one-shot game drain (a no-op there),
// and re-composited segment 0's veil suffix repeatedly (clash `#06090e` arena).

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import {
  collectRootNodeIds,
  planCumulativeTailRange,
  planPresentSplit,
  rootBackgroundPrefixCount,
  sliceDrawPlanView,
} from '../../src/air-web-boot/present-split.mjs';
import { packRenderPlan } from '../../src/air-runtime/render-plan.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import {
  createFakeEnv,
  createMockGL2,
  createRecordingEvaluator,
  readFontShaperWasm,
} from './helpers.mjs';

const WASM = readFontShaperWasm();
const VIEWPORT = { width: 1000, height: 900, dpr: 1 };

function gameHtml({ nested, backdropCount = 5, bodyBg = '#070a18' }) {
  const panels = [];
  for (let i = 0; i < backdropCount; i += 1) {
    panels.push(
      `<div class="panel p${i}" style="position:fixed;left:${60 + i * 150}px;top:${120 + (i % 2) * 140}px;width:130px;height:90px;backdrop-filter:blur(8px);background:rgba(20,26,40,0.45);z-index:${10 + i}">panel${i}</div>`,
      `<div class="note" style="position:fixed;left:${64 + i * 150}px;top:${100 + (i % 2) * 140}px;font-size:14px;color:#dfe8ff;z-index:1">note${i}</div>`,
    );
  }
  const canvasTag = '<canvas id="stage" style="position:fixed;inset:0;width:100%;height:100%;z-index:0"></canvas>';
  const inner = nested
    ? `<div id="app" style="position:fixed;inset:0">${canvasTag}<div class="menu" style="position:fixed;top:20px;left:20px;width:200px;height:40px;font-size:18px;z-index:5">menu</div>${panels.join('')}</div>`
    : `${canvasTag}<div class="menu" style="position:fixed;top:20px;left:20px;width:200px;height:40px;font-size:18px;z-index:5">menu</div>${panels.join('')}`;
  return `<html><head><style>html,body{margin:0;padding:0;width:100%;height:100%;background:${bodyBg};overflow:hidden}</style></head><body>${inner}<script>const c=document.getElementById("stage");window.__gl=c.getContext("webgl2");</script></body></html>`;
}

async function runInstrumentedBoot({ nested, backdropCount = 5, bodyBg = '#070a18' }) {
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const gameEvents = [];
  const drawCalls = [];
  let latestFullPlan = null;
  let lastDrawSeq = 0;

  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: 'https://games.test/game/index.html',
    shaperWasmBytes: WASM,
    options: {
      html: gameHtml({ nested, backdropCount, bodyBg }),
      mode: 'auto',
      notifyResizeOnInit: true,
      viewport: VIEWPORT,
      composite: {
        // M1511: boot's compositeHook.snapshot delegates verbatim to a caller
        // snapshot(); returning { ok: true } exposes the pre-draw segmented
        // route (snapshot -> boot composite hook -> present(ctx) below) instead
        // of falling back to null. Backdrop panels are captured before their
        // own paint rather than in a post-draw composite after all UI.
        snapshot() {
          return { ok: true };
        },
        present(ctx) {
          latestFullPlan = ctx.plan;
        },
      },
      evaluator: createRecordingEvaluator({
        run(record) {
          const win = record.win;
          const canvas = win.document.getElementById('stage');
          win.__gl = canvas.getContext('webgl2');
          win.requestAnimationFrame(function loop(ts) {
            gameEvents.push({ ts, afterDraw: drawCalls.length });
            win.requestAnimationFrame(loop);
          });
        },
      }).evaluate,
    },
  });

  await boot.init();
  const handle = boot.runtimeHandle;
  const doc = handle.doc;
  const rootIds = [...collectRootNodeIds(doc)];
  const rootSet = new Set(rootIds);
  const origImpl = handle.renderer._drawPlanImpl.bind(handle.renderer);
  handle.renderer._drawPlanImpl = function recordDraw(p, pk, ctx) {
    const inst = (p && p.instances) || (pk && pk.buffer);
    const count = p && Number.isInteger(p.count)
      ? p.count
      : Math.floor(inst.length / INSTANCE_STRIDE_FLOATS);
    const rows = [];
    for (let i = 0; i < count; i += 1) {
      const base = i * INSTANCE_STRIDE_FLOATS;
      rows.push({
        x: inst[base],
        y: inst[base + 1],
        w: inst[base + 2],
        h: inst[base + 3],
        r: inst[base + 16],
        g: inst[base + 17],
        b: inst[base + 18],
        a: inst[base + 19],
      });
    }
    const planItems = p && Array.isArray(p.items) ? p.items : [];
    drawCalls.push({
      seq: lastDrawSeq++,
      segmentIndex: ctx && ctx.segmentIndex,
      count,
      rows,
      items: planItems.slice(0, count),
      itemsLen: planItems.length,
    });
    return origImpl(p, pk, ctx);
  };

  return {
    boot,
    doc,
    rootSet,
    rootIds,
    gameEvents,
    drawCalls,
    getFullPlan: () => latestFullPlan,
    resetLog() {
      drawCalls.length = 0;
      gameEvents.length = 0;
    },
  };
}

function packCumulativeLikeRuntime(fullItems, counts) {
  const stride = INSTANCE_STRIDE_FLOATS;
  let capacity = new Float32Array(Math.max(1, counts[counts.length - 1]) * stride * 2);
  let offset = 0;
  let priorItems = [];
  const out = [];
  for (let s = 0; s < counts.length; s += 1) {
    const segItems = fullItems.slice(offset, offset + counts[s]);
    const segPacked = packRenderPlan({ items: segItems });
    const needed = (offset + segPacked.instanceCount) * stride;
    if (capacity.length < needed) {
      const grown = new Float32Array(needed * 2);
      grown.set(capacity);
      capacity = grown;
    }
    capacity.set(segPacked.buffer.subarray(0, segPacked.instanceCount * stride), offset * stride);
    const cumulativeCount = offset + segPacked.instanceCount;
    priorItems = priorItems.concat(segItems);
    const packed = {
      buffer: capacity.subarray(0, cumulativeCount * stride),
      instanceCount: cumulativeCount,
      strideFloats: stride,
      meta: priorItems,
    };
    const drawInput = {
      items: fullItems,
      itemCount: fullItems.length,
      instances: packed.buffer,
      count: cumulativeCount,
      instanceCount: cumulativeCount,
      strideFloats: stride,
      ...(cumulativeCount === fullItems.length ? { meta: fullItems } : {}),
    };
    out.push({ drawInput, packed, segmentIndex: s });
    offset += segPacked.instanceCount;
  }
  return out;
}

function makeSyntheticItems(doc, total = 40) {
  const [htmlId, bodyId] = [...collectRootNodeIds(doc)];
  const vp = [0, 0, 1000, 900];
  const items = [];
  for (let i = 0; i < total; i += 1) {
    if (i === 0) items.push({ nodeId: htmlId, role: 'background', rect: vp, color: [0.027, 0.039, 0.094, 1] });
    else if (i === 1) items.push({ nodeId: bodyId, role: 'background', rect: vp, color: [0.027, 0.039, 0.094, 1] });
    else if (i === 2) items.push({ nodeId: 500, role: 'gradient', rect: vp, color: [0, 0, 0, 0.08] });
    else if (i % 7 === 0) items.push({ nodeId: 600 + i, role: 'backdrop-blur', rect: [100, 100, 120, 80], color: [0, 0, 0, 0], blur: { radius: 8 } });
    else items.push({ nodeId: 1000 + i, role: 'glyph', rect: [50 + i, 100 + i, 18, 18], color: [1, 1, 1, 1] });
  }
  return items;
}

test('present-split-order: planCumulativeTailRange slices only the unemitted packed tail and keeps slice items/instances/meta aligned', async () => {
  const t = await runInstrumentedBoot({ nested: true, backdropCount: 1 });
  try {
    const doc = t.doc;
    const rootIds = new Set(t.rootIds);
    const items = makeSyntheticItems(doc, 45);
    const fullDrawItems = items.filter((it) => it.role !== 'backdrop-blur');
    const drawPlan = { items: fullDrawItems };
    const total = fullDrawItems.length;
    assert.ok(total > 12);
    const segs = packCumulativeLikeRuntime(fullDrawItems, [6, 9, 5, 7, total - 30]);
    const countsSeen = segs.map((s) => s.drawInput.count);
    assert.ok(countsSeen[countsSeen.length - 1] < total, 'last cumulative segment still partial: exercises partial-only path');

    assert.equal(planPresentSplit(segs[1].drawInput, rootIds), null, 'declared-count guard on planPresentSplit unchanged');
    const fullPacked = packRenderPlan(drawPlan);
    const fullDraw = {
      items: fullDrawItems,
      itemCount: total,
      instances: fullPacked.buffer,
      count: total,
      instanceCount: total,
      strideFloats: INSTANCE_STRIDE_FLOATS,
    };
    const split = planPresentSplit(fullDraw, rootIds);
    assert.ok(split !== null, 'full draw input still splits');
    const prefix = rootBackgroundPrefixCount(fullDraw.items, rootIds);
    assert.equal(split.prefix, prefix);

    let drawnSoFar = segs[0].drawInput.count;
    assert.ok(drawnSoFar >= prefix, 'segment 0 packed count covers its below-insert prefix');
    for (let s = 1; s < segs.length; s += 1) {
      const { drawInput, packed } = segs[s];
      const tail = planCumulativeTailRange(drawInput, rootIds, drawnSoFar);
      assert.ok(tail !== null, `segment ${s} yields a tail range`);
      assert.equal(tail.end, drawInput.count, `segment ${s} end never exceeds its packed count`);
      assert.ok(tail.start >= drawnSoFar, `segment ${s} starts at or after the previously emitted lead`);
      assert.ok(tail.start >= prefix, `segment ${s} never starts inside the root background prefix`);
      const view = sliceDrawPlanView(drawInput, packed, tail.start, tail.end);
      assert.equal(view.plan.items.length, tail.end - tail.start);
      assert.equal(view.plan.count, view.plan.items.length);
      assert.equal(view.plan.instanceCount, view.plan.items.length);
      for (let i = 0; i < view.plan.items.length; i += 1) {
        const item = view.plan.items[i];
        assert.ok(!rootIds.has(item.nodeId), `segment ${s} slice contains zero html/body background items`);
        const base = i * INSTANCE_STRIDE_FLOATS;
        const itemPack = packRenderPlan({ items: [item] }).buffer;
        assert.equal(view.plan.instances[base + 0], itemPack[0], 'instance x matches sliced item');
        assert.equal(view.plan.instances[base + 2], itemPack[2], 'instance width matches sliced item');
        assert.equal(view.plan.instances[base + 19], itemPack[19], 'instance alpha matches sliced item');
        if (Array.isArray(view.plan.meta)) {
          assert.equal(view.plan.meta[i], item, 'slice meta stays aligned with sliced items (never stale full-plan head)');
        }
      }
      assert.equal(view.packed.instanceCount, view.plan.items.length);
      assert.ok(!Array.isArray(view.packed.meta) || view.packed.meta.length === view.packed.instanceCount);
      drawnSoFar = tail.end;
    }
  } finally {
    t.boot.dispose();
  }
});

test('present-split-order: planCumulativeTailRange clamps to below-insert prefix without segment-0 lead and rejects empty plans', () => {
  const items = [
    { nodeId: 1, role: 'background', rect: [0, 0, 640, 480], color: [0, 0, 0, 1] },
    { nodeId: 2, role: 'background', rect: [0, 0, 640, 480], color: [0, 0, 0, 1] },
    { nodeId: 3, role: 'glyph', rect: [10, 10, 20, 20], color: [1, 1, 1, 1] },
  ];
  const packed = packRenderPlan({ items });
  const input = { items, instances: packed.buffer, count: 3, instanceCount: 3 };
  assert.deepEqual(planCumulativeTailRange(input, new Set([1, 2]), 0), { start: 2, end: 3, buffered: 3 });
  assert.deepEqual(planCumulativeTailRange(input, new Set([1, 2]), 99), { start: 3, end: 3, buffered: 3 }, 'over-large lead clamps to buffered');
  assert.equal(planCumulativeTailRange({ items: [], instances: new Float32Array(0) }, new Set([1, 2])), null);
  assert.equal(planCumulativeTailRange({ items, count: 0 }, new Set([1, 2])), null);
});

for (const variant of [
  { label: 'nested #app > canvas#stage (random-dice shape)', nested: true, bodyBg: '#070a18' },
  { label: 'direct body > canvas#stage (clash/crossy shape)', nested: false, bodyBg: '#06090e' },
]) {
  test(`present-split-order boot: ${variant.label} — root bg before game drain, never after, across 6 backdrop segments and multiple ticks`, async () => {
    const t = await runInstrumentedBoot({ nested: variant.nested, backdropCount: 6, bodyBg: variant.bodyBg });
    try {
      const [bgR, bgG, bgB] = variant.bodyBg === '#06090e'
        ? [6 / 255, 9 / 255, 14 / 255]
        : [7 / 255, 10 / 255, 24 / 255];
      const isRootOpaque = (r) => r.w >= 999 && r.h >= 899 && r.a >= 0.999
        && Math.abs(r.r - bgR) < 0.01 && Math.abs(r.g - bgG) < 0.01 && Math.abs(r.b - bgB) < 0.01;

      for (const ts of [16, 32, 48]) {
        t.resetLog();
        const result = t.boot.render(ts);
        assert.equal(result.rendered, true);
        assert.equal(result.drainedCallbacks, 1, 'exactly one game drain per tick');
        assert.ok(t.gameEvents.length >= 1, 'game rAF callback ran');

        const fullPlan = t.getFullPlan();
        assert.ok(fullPlan && fullPlan.items.length > 20, 'real plan built');
        const drawItems = fullPlan.items.filter((it) => !(
          (it.role === 'backdrop-blur') || (it.role === 'filter')
        ));
        const drawItemSet = new Set(drawItems);
        assert.ok(drawItems.filter((it) => !t.rootSet.has(it.nodeId)).length > 15, 'non-root UI items present');

        // Reconstruct exact interleaving using drawCalls' recorded lengths and gameEvents.afterDraw:
        const merged = [];
        let di = 0;
        for (const g of t.gameEvents) {
          while (di < g.afterDraw) merged.push({ kind: 'draw', call: t.drawCalls[di++] });
          merged.push({ kind: 'game' });
        }
        while (di < t.drawCalls.length) merged.push({ kind: 'draw', call: t.drawCalls[di++] });

        const firstGameIdx = merged.findIndex((e) => e.kind === 'game');
        const lastGameIdx = merged.map((e) => e.kind).lastIndexOf('game');
        assert.ok(firstGameIdx > 0, 'game pass runs after root background draws, not before them');

        // Root opaque background draws before first game drain must be non-empty.
        const drawsBeforeGame = merged.slice(0, firstGameIdx).filter((e) => e.kind === 'draw');
        const rootBgBeforeCount = drawsBeforeGame.reduce(
          (sum, e) => sum + e.call.rows.filter(isRootOpaque).length,
          0,
        );
        assert.ok(rootBgBeforeCount >= 1, 'at least one opaque root background rect paints before game drain');

        // Root opaque background drawn after the first game drain must be ZERO.
        const afterFirstGame = merged.slice(firstGameIdx + 1).filter((e) => e.kind === 'draw');
        const rootBgAfterFirstGame = afterFirstGame.reduce(
          (sum, e) => sum + e.call.rows.filter(isRootOpaque).length,
          0,
        );
        assert.equal(rootBgAfterFirstGame, 0, 'opaque root background NEVER repaints after game drain on any cumulative segment');

        // Every non-backdrop draw item paints EXACTLY ONCE across all segments (no M971 double-composite,
        // no missing tail items).
        const paintedCounts = new Map();
        for (const e of merged) {
          if (e.kind !== 'draw') continue;
          for (const it of e.call.items.slice(0, e.call.count)) {
            if (!drawItemSet.has(it)) continue;
            paintedCounts.set(it, (paintedCounts.get(it) || 0) + 1);
          }
        }
        for (const it of drawItems) {
          assert.equal(paintedCounts.get(it) || 0, 1, `draw item role=${it.role} nodeId=${it.nodeId} painted exactly once this tick`);
        }
        assert.ok(lastGameIdx >= firstGameIdx);
      }
    } finally {
      t.boot.dispose();
    }
  });
}

test('present-split-order boot: backdrop-filter removal and re-addition never regresses root background over 3D', async () => {
  const t = await runInstrumentedBoot({ nested: true, backdropCount: 5, bodyBg: '#06090e' });
  try {
    const isOpaqueRoot = (r) => r.w >= 999 && r.h >= 899 && r.a >= 0.999
      && Math.abs(r.r - 6 / 255) < 0.01 && Math.abs(r.g - 9 / 255) < 0.01 && Math.abs(r.b - 14 / 255) < 0.01;

    t.resetLog();
    t.boot.render(16);
    const totalAfterTick1 = t.drawCalls.reduce((s, d) => s + d.count, 0);
    assert.ok(totalAfterTick1 > 0);

    // Remove backdrop-filter on all panels -> plan collapses to non-segmented draw.
    const panels = t.doc.querySelectorAll('.panel');
    assert.ok(panels.length >= 5, 'panels found in document');
    for (let i = 0; i < panels.length; i += 1) {
      panels[i].style.setProperty('backdrop-filter', 'none');
    }

    for (const ts of [32, 48]) {
      t.resetLog();
      t.boot.render(ts);
      let gameIdx = -1;
      let di = 0;
      const timeline = [];
      for (const g of t.gameEvents) {
        while (di < g.afterDraw) timeline.push(t.drawCalls[di++].rows);
        timeline.push('game');
      }
      while (di < t.drawCalls.length) timeline.push(t.drawCalls[di++].rows);
      timeline.forEach((entry, idx) => {
        if (entry === 'game') {
          if (gameIdx === -1) gameIdx = idx;
        } else if (gameIdx !== -1) {
          for (const r of entry) {
            assert.equal(isOpaqueRoot(r), false, 'root opaque background never paints after game drain after style toggle');
          }
        }
      });
      assert.ok(gameIdx !== -1, 'game drained in style-toggled tick');
    }

    for (let i = 0; i < panels.length; i += 1) {
      panels[i].style.setProperty('backdrop-filter', 'blur(8px)');
    }
    t.resetLog();
    t.boot.render(64);
    let gameIdx = -1;
    const timeline = [];
    let di = 0;
    for (const g of t.gameEvents) {
      while (di < g.afterDraw) timeline.push(t.drawCalls[di++].rows);
      timeline.push('game');
    }
    while (di < t.drawCalls.length) timeline.push(t.drawCalls[di++].rows);
    timeline.forEach((entry) => {
      if (entry === 'game') {
        if (gameIdx === -1) gameIdx = timeline.indexOf(entry);
      } else if (gameIdx !== -1) {
        for (const r of entry) assert.equal(isOpaqueRoot(r), false);
      }
    });
    assert.ok(gameIdx > 0, 'after re-enabling backdrop-filter, root bg paints before drain and never after');
  } finally {
    t.boot.dispose();
  }
});
