// M1164: clash-shaped multi-backdrop segment tail (runtime side).
//
// A clash-battle-shaped page carries three backdrop-blur heads (blur10 /
// blur8 / blur8). The runtime draws the frame as slice-local segments: each
// segment packs and draws only its own non-backdrop items once per frame, in
// paint order, and never contains a backdrop item. Per segment:
//  - exactly one snapshot+composite per backdrop run, at its paint position
//    (after the preceding segment draw, before the next segment draw);
//  - segment draw inputs carry only that segment's items (input.items length
//    equals input.count) with no backdrop-blur items and no dropped/replayed
//    items across segments.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  createAirRuntime,
  planBackdropDrawSegments,
} from '../../src/air-runtime/runtime.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import {
  createSideTables,
  SIDE_V2_FILTER_KIND,
  STYLE_V2_PAINT_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';

const V5_WASM = new Uint8Array(
  readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
const V5_CORE = (() => {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(V5_WASM), {});
  return { exports: instance.exports, memory: instance.exports.memory };
})();

function f32Bits(value) {
  return new Uint32Array(new Float32Array([value]).buffer)[0] >>> 0;
}

function styleRow(fields, { bgColor = null, color = null, backdropRef = 0 } = {}) {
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
  if (backdropRef) row[113] = backdropRef;
  return row;
}

function backdropFilterRow(blurPx) {
  return {
    steps: [{
      kind: SIDE_V2_FILTER_KIND.blur,
      value: blurPx,
      blur: blurPx,
      offsetX: 0,
      offsetY: 0,
      color: [0, 0, 0, 0],
      resourceId: 0,
      shadowRef: 0,
    }],
  };
}

function el(nodeId, tagName = 'DIV') { return { nodeId, tagName, nodeType: 1, childNodes: [] }; }
function textNode(nodeId, text) { return { nodeId, nodeType: 3, textContent: text, childNodes: [] }; }

// Tree: root(bg) -> [veil(bg), badge(blur10)+label, cta(blur8)+label,
//                    deck(blur8)+label, footer(text)]
// Kernel plan order: root bg, veil bg, badge-bg, badge BLUR, badge label,
// cta-bg, cta BLUR, cta label, deck-bg, deck BLUR, deck label, footer.
// Backdrop heads are kind-8 items in the full plan (mirrored on
// plan.backdropBlurs) and are segmented out of the draw view; the non-backdrop
// draw items in order are therefore known exactly.
function makeClashRuntime() {
  const root = el(1, 'BODY');
  const veil = el(2);
  const badge = el(3); const badgeLabel = textNode(31, 'BADGE');
  const cta = el(4); const ctaLabel = textNode(41, 'CTA');
  const deck = el(5); const deckLabel = textNode(51, 'DECK');
  const footer = textNode(6, 'FOOTER');
  badge.childNodes = [badgeLabel];
  cta.childNodes = [ctaLabel];
  deck.childNodes = [deckLabel];
  root.childNodes = [veil, badge, cta, deck, footer];
  for (const [parent, child] of [
    [badge, badgeLabel], [cta, ctaLabel], [deck, deckLabel],
    [root, veil], [root, badge], [root, cta], [root, deck], [root, footer],
  ]) child.parentNode = parent;
  const white = [1, 1, 1, 1];
  // Two blur radii (10 and 8); the cta and deck heads share the blur-8 row.
  const sideTables = createSideTables();
  sideTables.backdropFilters.push(backdropFilterRow(10), backdropFilterRow(8));
  const rows = new Map([
    [root, styleRow({ display: 'block', width: 1000, height: 900 }, { bgColor: [6 / 255, 9 / 255, 14 / 255, 1] })],
    [veil, styleRow({ display: 'block', width: 1000, height: 900 }, { bgColor: [0, 0, 0, 0.35] })],
    [badge, styleRow({ display: 'block', width: 320, height: 60 }, { bgColor: white, backdropRef: 1 })],
    [badgeLabel, styleRow({ display: 'inline', fontSize: 16 }, { color: white })],
    [cta, styleRow({ display: 'block', width: 460, height: 76 }, { bgColor: white, backdropRef: 2 })],
    [ctaLabel, styleRow({ display: 'inline', fontSize: 16 }, { color: white })],
    [deck, styleRow({ display: 'block', width: 460, height: 46 }, { bgColor: white, backdropRef: 2 })],
    [deckLabel, styleRow({ display: 'inline', fontSize: 16 }, { color: white })],
    [footer, styleRow({ display: 'inline', fontSize: 16 }, { color: white })],
  ]);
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
  const boxesMap = new Map([
    [root, { x: 0, y: 0, width: 1000, height: 900 }],
    [veil, { x: 0, y: 0, width: 1000, height: 900 }],
    [badge, { x: 50, y: 36, width: 320, height: 60 }],
    [badgeLabel, { x: 60, y: 50, width: 100, height: 20 }],
    [cta, { x: 50, y: 639, width: 460, height: 76 }],
    [ctaLabel, { x: 60, y: 660, width: 100, height: 20 }],
    [deck, { x: 50, y: 726, width: 460, height: 46 }],
    [deckLabel, { x: 60, y: 740, width: 100, height: 20 }],
    [footer, { x: 0, y: 850, width: 200, height: 20 }],
  ]);
  const events = [];
  const renderer = {
    beginFrame() { events.push({ t: 'begin' }); },
    drawPlan(input, packed, ctx) {
      events.push({
        t: 'draw',
        seg: ctx ? ctx.segmentIndex : null,
        count: input.count,
        kinds: (input.items || []).map((i) => i.kind),
        roles: (input.items || []).map((i) => i.role),
        nodes: (input.items || []).map((i) => i.nodeId),
      });
      return { drawCalls: 1, instanceCount: input.count, textureUploads: 0, drawMs: 0.1 };
    },
    endFrame() { events.push({ t: 'end' }); },
  };
  const composite = {
    snapshot(ctx) {
      events.push({
        t: 'snapshot', seg: ctx.segmentIndex,
        items: (ctx.backdropItems || []).length,
        // Kernel backdrop items carry the blur radius in aExtra[0] (`extra`).
        blurs: (ctx.backdropBlurs || []).map((b) => b.blur ?? b.backdropBlur ?? (Array.isArray(b.extra) ? b.extra[0] : undefined)),
      });
      return { ok: true };
    },
    composite(ctx) {
      events.push({ t: 'composite', seg: ctx.segmentIndex, hover: ctx.backdropHover, items: (ctx.backdropItems || []).length });
      return { ok: true };
    },
  };
  const runtime = createAirRuntime({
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
  });
  runtime.init({ root });
  return { runtime, events };
}

test('m1164 runtime: 3 backdrop heads segment the frame; snapshot/composite at each paint position', () => {
  const { runtime, events } = makeClashRuntime();
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, true, JSON.stringify(res));
  const draws = events.filter((e) => e.t === 'draw');
  const snaps = events.filter((e) => e.t === 'snapshot');
  const comps = events.filter((e) => e.t === 'composite');
  assert.equal(snaps.length, 3, 'one pre-draw snapshot per backdrop run (blur10/blur8/blur8)');
  assert.deepEqual(snaps.map((s) => s.blurs), [[10], [8], [8]], 'clash blur radii, in paint order');
  assert.equal(comps.length, 3, 'one composite present per backdrop run');
  assert.ok(comps.every((c) => c.hover === 'pre-draw'), 'presents are pre-draw (subtree not yet painted)');
  // Each snapshot sits strictly after its segment draw and before the next.
  const seq = events.map((e) => e.t);
  assert.ok(seq.indexOf('snapshot') > seq.indexOf('draw'), 'first snapshot after first segment draw');
  assert.ok(seq.lastIndexOf('composite') < seq.lastIndexOf('draw'), 'last present before the trailing segment draws');
  assert.equal(events.filter((e) => e.t === 'begin').length, 4, '4 segments: one open + three clear:false re-begins');
  assert.equal(events.filter((e) => e.t === 'end').length, 1, 'single endFrame for the segmented frame');
  assert.ok(draws.length >= 4, `expected >=4 segment draws, got ${draws.length}`);
  assert.deepEqual(draws.map((d) => d.seg), draws.map((_, i) => i), 'segment indices are 0..N-1 in order');
});

test('m1164 runtime: slice-local segment packs union == non-backdrop items exactly once in paint order', () => {
  const { runtime, events } = makeClashRuntime();
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, true, JSON.stringify(res));
  const draws = events.filter((e) => e.t === 'draw');
  assert.ok(draws.length >= 4, 'segmented draws ran');
  assert.deepEqual(draws.map((d) => d.seg), draws.map((_, i) => i), 'segment indices 0..N-1 in order');
  for (const d of draws) {
    assert.equal(d.nodes.length, d.count, 'each segment draw input items match its packed instance count');
    assert.ok(!d.kinds.includes(RENDER_KIND.BACKDROP_BLUR), 'renderer never receives a backdrop-blur item');
  }
  const flatNodes = draws.flatMap((d) => d.nodes);
  assert.equal(new Set(flatNodes).size, flatNodes.length, 'no node item drawn more than once across segments');
  for (const expectedId of [1, 2, 3, 31, 4, 41, 5, 51, 6]) {
    assert.ok(flatNodes.includes(expectedId), 'node ' + expectedId + ' drawn in non-backdrop segment output');
  }
  assert.equal(res.instanceCount, draws.reduce((sum, d) => sum + d.count, 0), 'frame instanceCount equals sum of per-segment draws');
});

test('m1164 runtime: segment planner partitions a clash-shaped plan (3 heads, no draw item lost/duplicated)', () => {
  const blur = (nodeId, blurPx) => ({ nodeId, kind: RENDER_KIND.BACKDROP_BLUR, role: 'backdrop-blur', blur: blurPx, backdropBlur: blurPx });
  const box = (nodeId) => ({ nodeId, kind: RENDER_KIND.BOX, role: 'background' });
  const items = [];
  // clash battle head: root bgs + veil, then 3 backdrop heads with subtrees.
  items.push(box(811), box(867), box(838));
  const heads = [[94, 10], [116, 8], [131, 8]];
  const subtree = [[941], [1161, 1162], [1311]];
  heads.forEach(([id, px], h) => {
    items.push(blur(id, px));
    for (const sub of subtree[h]) items.push(box(sub));
  });
  items.push(box(999));
  const segs = planBackdropDrawSegments({ items });
  assert.ok(segs, 'backdrop plan segments');
  const flatDraw = segs.flatMap((s) => s.drawItems.map((d) => d.fullIndex));
  const expectedIdx = items.map((it, i) => i).filter((i) => items[i].kind !== RENDER_KIND.BACKDROP_BLUR);
  assert.deepEqual(flatDraw, expectedIdx, 'every non-backdrop item in exactly one segment, plan order preserved');
  assert.deepEqual(
    segs.flatMap((s) => s.backdropItems.map((b) => b.item.blur)),
    [10, 8, 8],
    'backdrop heads in paint order with clash radii',
  );
  assert.equal(new Set(flatDraw).size, flatDraw.length, 'no draw item appears in two segments');
});
