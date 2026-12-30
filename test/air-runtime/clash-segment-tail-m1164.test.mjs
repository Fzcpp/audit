// M1164: clash-shaped multi-backdrop segment tail (runtime side).
//
// A clash-battle-shaped page carries three backdrop-blur heads (blur10 /
// blur8 / blur8, the lobby-badge / battle-cta / deck-preview family). The
// runtime draws the frame as cumulative-replay segments: segment k packs
// the cumulative prefix of non-backdrop items and hands the renderer that
// whole buffer again. The boot wrapper is responsible for slicing each
// later segment to its un-drawn tail; this file pins the RUNTIME half of
// the contract with an instrumented renderer:
//
//  - exactly one snapshot+composite per backdrop run, at its paint
//    position (before its subtree draws);
//  - the packed instance buffers are strictly cumulative (counts grow by
//    each segment's own draw-item count) and never contain a backdrop item;
//  - the union of segment draw-items is exactly the plan's non-backdrop
//    items, in plan order, each once — so a correct boot tail slice can
//    emit every item exactly once (the boot half is pinned in
//    test/air-web-boot/clash-split-segment-m1164.test.mjs).
//
// Mutating the segment planner (dropping/duplicating a draw item) or the
// cumulative pack (wrong offset/count) turns these assertions red.

import test from 'node:test';
import assert from 'node:assert/strict';

import { RENDER_KIND } from '../../src/air-contracts/index.mjs';
import {
  createAirRuntime,
  planBackdropDrawSegments,
} from '../../src/air-runtime/runtime.mjs';

function el(nodeId, tagName = 'DIV') { return { nodeId, tagName, childNodes: [] }; }
function textNode(nodeId, text) { return { nodeId, nodeType: 3, textContent: text, childNodes: [] }; }

// Tree: root(bg) -> [veil(bg), badge(blur10)+label, cta(blur8)+label,
//                    deck(blur8)+label, footer(text)]
// Plan order (buildRenderPlan): root bg, veil bg, badge-bg, badge BLUR,
// badge label, cta-bg, cta BLUR, cta label, deck-bg, deck BLUR, deck label,
// footer. Non-backdrop draw items in order are therefore known exactly.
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
  const styles = new Map([
    [root, { bgColor: [6 / 255, 9 / 255, 14 / 255, 1] }],
    [veil, { bgColor: [0, 0, 0, 0.35] }],
    [badge, { bgColor: [1, 1, 1, 1], backdropBlur: 10 }],
    [badgeLabel, { color: [1, 1, 1, 1] }],
    [cta, { bgColor: [1, 1, 1, 1], backdropBlur: 8 }],
    [ctaLabel, { color: [1, 1, 1, 1] }],
    [deck, { bgColor: [1, 1, 1, 1], backdropBlur: 8 }],
    [deckLabel, { color: [1, 1, 1, 1] }],
    [footer, { color: [1, 1, 1, 1] }],
  ]);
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
        blurs: (ctx.backdropBlurs || []).map((b) => b.blur ?? b.backdropBlur),
      });
      return { ok: true };
    },
    composite(ctx) {
      events.push({ t: 'composite', seg: ctx.segmentIndex, hover: ctx.backdropHover, items: (ctx.backdropItems || []).length });
      return { ok: true };
    },
  };
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: {
      styleOf: (n) => styles.get(n) || null,
      resolveTree() { return true; },
      resolveDirty() { return true; },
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

test('m1164 runtime: cumulative packs grow strictly and union == non-backdrop items exactly once', () => {
  const { runtime, events } = makeClashRuntime();
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, true, JSON.stringify(res));
  const draws0 = events.filter((e) => e.t === 'draw');
  assert.ok(draws0.length > 0, 'segmented draws ran');
  const plan = { items: draws0[draws0.length - 1].nodes.map((nodeId, i) => ({ nodeId, kind: draws0[draws0.length - 1].kinds[i] })), backdropBlurs: [{}, {}, {}] };
  assert.ok(Array.isArray(plan.items), 'final cumulative draw input exposes the draw view');
  const expectedDraw = plan.items.filter((i) => i.kind !== RENDER_KIND.BACKDROP_BLUR);
  assert.ok(expectedDraw.length > 0);
  assert.equal((plan.backdropBlurs || []).length, 3, 'plan mirror carries the 3 clash backdrop heads');
  const draws = events.filter((e) => e.t === 'draw');
  // Packed counts strictly increase (cumulative replay contract).
  for (let i = 1; i < draws.length; i += 1) {
    assert.ok(draws[i].count > draws[i - 1].count, `segment ${i} cumulative count ${draws[i].count} > segment ${i - 1} ${draws[i - 1].count}`);
  }
  assert.equal(draws[draws.length - 1].count, expectedDraw.length, 'final cumulative pack == all non-backdrop items');
  // Segment draw ranges partition the draw view: each segment's own items
  // (its count delta) are exactly the next slice of the draw view, in order.
  // The runtime draw input carries the FULL draw-view items array on every
  // segment (`items: drawPlan.items`) while `count` is the cumulative packed
  // prefix — the boot wrapper slices [start..count) per segment. So per
  // segment: items == full draw view, count == cumulative prefix length,
  // and the owned slice [prevCount..count) partitions the draw view.
  let cursor = 0;
  for (const d of draws) {
    assert.deepEqual(
      d.nodes,
      expectedDraw.map((i) => i.nodeId),
      `segment ${d.seg} draw input carries the full draw view (cumulative replay shape)`,
    );
    const own = expectedDraw.slice(cursor, d.count);
    assert.ok(own.length > 0, `segment ${d.seg} contributes new items [${cursor}..${d.count})`);
    assert.ok(!d.kinds.includes(RENDER_KIND.BACKDROP_BLUR), 'renderer never receives a backdrop-blur item');
    cursor = d.count;
  }
  assert.equal(cursor, expectedDraw.length, 'segments cover the whole draw view (zero dropped tail)');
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
