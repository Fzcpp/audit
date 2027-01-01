// M853 (A1): segmented backdrop frames slice the kernel-expanded instance
// stream of the full-plan `packed` instead of re-packing each segment.
//
// Clash-shaped runtime (real dist kernel via createAirRuntime) with 3
// backdrop-blur heads -> 4 segments, a text-shadow label (kernel-expanded halo
// taps + fill) and a non-uniform per-side border card (kernel-expanded fill +
// 4 strips). The full-plan `plan`/`packed` objects are captured from the
// composite snapshot ctx (same objects the runtime holds). Negative cases
// corrupt those shared objects after the first segment has drawn: the runtime
// reads the same `packed` on every segment, so the remaining segments must
// fall back to packRenderPlan without throwing.
//
// Pure Node, real committed dist wasm, no Chrome.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { KERNEL_EXPANDED_INSTANCE_STREAM } from '../../src/air-runtime/render-plan-core.mjs';
import { createAirRuntime, planBackdropDrawSegments, createSegmentDrawPlan } from '../../src/air-runtime/runtime.mjs';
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

function styleRow(fields, { bgColor = null, color = null, backdropRef = 0, border = null, shadowRef = 0 } = {}) {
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
  if (shadowRef) row[109] = shadowRef;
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

function makeClashFixture() {
  const root = el(1, 'BODY');
  const card = el(2);
  const badge = el(3);
  const badgeLabel = textNode(31, 'BADGE');
  const cta = el(4);
  const ctaLabel = textNode(41, 'CTA');
  const deck = el(5);
  const deckLabel = textNode(51, 'DECK');
  const footer = textNode(6, 'FOOTER');
  badge.childNodes = [badgeLabel];
  cta.childNodes = [ctaLabel];
  deck.childNodes = [deckLabel];
  root.childNodes = [card, badge, cta, deck, footer];
  for (const [parent, child] of [
    [badge, badgeLabel], [cta, ctaLabel], [deck, deckLabel],
    [root, card], [root, badge], [root, cta], [root, deck], [root, footer],
  ]) child.parentNode = parent;
  const white = [1, 1, 1, 1];
  const sideTables = createSideTables();
  sideTables.backdropFilters.push(backdropFilterRow(10), backdropFilterRow(8));
  // One text-shadow row (target 2 = text): the badge label references it via
  // word 109, so the kernel expands the glyph into halo taps + fill.
  sideTables.shadows.push({
    boxLayers: 0,
    textLayers: 0,
    target: 2,
    layers: [{ blur: 4, color: [0, 0, 0, 0.5], inset: false, offsetX: 0, offsetY: 2, spread: 0 }],
  });
  const rows = new Map([
    [root, styleRow({ display: 'block', width: 1000, height: 900 }, { bgColor: [6 / 255, 9 / 255, 14 / 255, 1] })],
    // Non-uniform per-side border card: kernel expands it to fill + 4 strips.
    [card, styleRow(
      { display: 'block', width: 300, height: 80, borderTopWidth: 2, borderRightWidth: 4, borderBottomWidth: 6, borderLeftWidth: 8 },
      { bgColor: white, border: { style: 1, color: [1, 0.8, 0.2, 1] } },
    )],
    [badge, styleRow({ display: 'block', width: 320, height: 60 }, { bgColor: white, backdropRef: 1 })],
    [badgeLabel, styleRow({ display: 'inline', fontSize: 16 }, { color: white, shadowRef: 1 })],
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
  return { root, rows, sideTables, boxesMap };
}

// Builds a runtime over the clash fixture. `onSnapshot(ctx, state)` runs at
// every pre-draw snapshot with the composite ctx (carrying the full-plan
// `plan` and `packed` objects the segment loop reads) after the segment drew.
function makeRuntime(onSnapshot = null) {
  const { root, rows, sideTables, boxesMap } = makeClashFixture();
  const drawCalls = [];
  const snapshots = [];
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
      snapshots.push({ plan: ctx.plan, packed: ctx.packed, segmentIndex: ctx.segmentIndex });
      if (onSnapshot) onSnapshot(ctx, { drawCalls, snapshots });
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
  return { runtime, drawCalls, snapshots };
}

test('M853 A1: segmented runtime frame draws the sliced kernel stream (full-plan packed captured)', () => {
  const { runtime, drawCalls, snapshots } = makeRuntime();
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, true, JSON.stringify(res));
  assert.ok(snapshots.length >= 3, 'clash fixture snapped at each backdrop run');
  const full = snapshots[0].packed;
  const plan = snapshots[0].plan;
  assert.equal(full.instanceStream, KERNEL_EXPANDED_INSTANCE_STREAM);
  assert.ok(full.itemInstanceRanges instanceof Uint32Array);
  assert.equal(full.itemInstanceRangeCount, plan.items.length);
  // The fixture must exercise real kernel expansion: a per-side border item
  // and/or a text-shadow glyph item has count > 1 in the range table.
  const ranges = full.itemInstanceRanges;
  const multi = [];
  for (let i = 0; i < plan.items.length; i += 1) {
    if (ranges[i * 2 + 1] > 1) multi.push({ i, kind: plan.items[i].kind, role: plan.items[i].role });
  }
  assert.ok(multi.length >= 1, `expected a kernel-expanded multi-instance item, ranges=${Array.from(ranges)}`);
  const segs = planBackdropDrawSegments(plan);
  assert.ok(segs.length >= 4, `expected 4+ segments, got ${segs.length}`);
  assert.equal(drawCalls.length, segs.length, 'one renderer draw per segment');
  for (let s = 0; s < drawCalls.length; s += 1) {
    const packed = drawCalls[s].packed;
    assert.equal(packed.instanceStream, KERNEL_EXPANDED_INSTANCE_STREAM, `segment ${s} is sliced (not re-packed)`);
    assert.ok(packed.itemInstanceRanges instanceof Uint32Array, `segment ${s} carries local ranges`);
    assert.equal(packed.itemInstanceRangeCount, packed.meta.length, `segment ${s} range count == picked items`);
    for (let r = 0; r < packed.itemInstanceRangeCount; r += 1) {
      assert.ok(packed.itemInstanceRanges[r * 2 + 1] >= 1, 'row count >= 1');
      if (r > 0) {
        assert.equal(
          packed.itemInstanceRanges[r * 2],
          packed.itemInstanceRanges[(r - 1) * 2] + packed.itemInstanceRanges[(r - 1) * 2 + 1],
          'local ranges contiguous',
        );
      }
    }
    assert.equal(packed.buffer.length, packed.instanceCount * INSTANCE_STRIDE_FLOATS);
    assert.equal(packed.strideFloats, INSTANCE_STRIDE_FLOATS);
    assert.equal(packed.floatLength, packed.buffer.length);
    assert.equal(packed.byteLength, packed.buffer.length * 4);
  }
});

test('M853 A1: sliced segment instances equal the full-plan kernel stream ranges word-for-word', () => {
  const { runtime, drawCalls, snapshots } = makeRuntime();
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, true, JSON.stringify(res));
  const full = snapshots[0].packed;
  const plan = snapshots[0].plan;
  const stride = INSTANCE_STRIDE_FLOATS;
  const ranges = full.itemInstanceRanges;
  const fullBuf = full.buffer;
  const itemIndex = new Map(plan.items.map((item, i) => [item, i]));
  const segs = planBackdropDrawSegments(plan);
  for (let s = 0; s < drawCalls.length; s += 1) {
    const packed = drawCalls[s].packed;
    const seg = segs[s];
    const expectedItems = [];
    for (const entry of seg.drawItems) {
      if (!entry || !entry.item) continue;
      const role = entry.item.role;
      if (role === 'filter' || role === 'group-open' || role === 'group-close') continue;
      expectedItems.push(entry.item);
    }
    assert.equal(packed.itemInstanceRangeCount, expectedItems.length, `segment ${s} picked item count`);
    let cursor = 0;
    for (let k = 0; k < expectedItems.length; k += 1) {
      const it = expectedItems[k];
      assert.equal(packed.meta[k], it, `segment ${s} meta[${k}] is the same full-plan item reference`);
      const ord = itemIndex.get(it);
      assert.ok(Number.isInteger(ord), 'picked item exists in the full plan');
      const start = ranges[ord * 2];
      const count = ranges[ord * 2 + 1];
      assert.equal(packed.itemInstanceRanges[k * 2], cursor, `segment ${s} local start`);
      assert.equal(packed.itemInstanceRanges[k * 2 + 1], count, `segment ${s} local count == full-plan count`);
      const expected = fullBuf.subarray(start * stride, (start + count) * stride);
      const actual = packed.buffer.subarray(cursor * stride, (cursor + count) * stride);
      assert.deepEqual(Array.from(actual), Array.from(expected), `segment ${s} item ${k} instances word-for-word`);
      cursor += count;
    }
    assert.equal(cursor, packed.instanceCount, `segment ${s} instanceCount == summed ranges`);
  }
});

test('M853 A1: non-kernel instanceStream falls back to packRenderPlan(segPlan) without throwing', () => {
  let corrupted = false;
  const { runtime, drawCalls } = makeRuntime((ctx) => {
    if (!corrupted) {
      corrupted = true;
      delete ctx.packed.instanceStream;
    }
  });
  let res;
  assert.doesNotThrow(() => { res = runtime.renderFrame(0); });
  assert.equal(res.rendered, true, JSON.stringify(res));
  assert.ok(drawCalls.length >= 4, 'segments still drew');
  // First segment drew before/with the first snapshot; later segments hit the
  // non-kernel fallback: packRenderPlan(segPlan) 1:1 per segment item.
  const fallback = drawCalls.slice(1);
  for (const call of fallback) {
    assert.notEqual(call.packed.instanceStream, KERNEL_EXPANDED_INSTANCE_STREAM, 'fallback has no kernel stream marker');
    assert.equal(call.packed.instanceCount, call.input.items.length, 'fallback packs one instance per segment item');
    assert.equal(call.packed.meta, call.input.items, 'fallback meta mirrors the segment items');
  }
});

test('M853 A1: corrupted itemInstanceRanges fall back to packRenderPlan without throwing', () => {
  const corruptions = [
    ['short-ranges', (p) => { p.itemInstanceRanges = p.itemInstanceRanges.subarray(0, p.itemInstanceRangeCount * 2 - 1); }],
    ['non-contiguous', (p) => { p.itemInstanceRanges[2] += 1; }],
    ['overflow-instance-count', (p) => { p.instanceCount -= 1; }],
    ['range-count-mismatch', (p) => { p.itemInstanceRangeCount = p.itemInstanceRangeCount + 1; }],
    ['missing-ranges', (p) => { delete p.itemInstanceRanges; }],
  ];
  for (const [label, corrupt] of corruptions) {
    let corrupted = false;
    const { runtime, drawCalls } = makeRuntime((ctx) => {
      if (!corrupted) {
        corrupted = true;
        corrupt(ctx.packed);
      }
    });
    let res;
    assert.doesNotThrow(() => { res = runtime.renderFrame(0); }, `${label}: renderFrame must not throw`);
    assert.equal(res.rendered, true, `${label}: frame still renders (${JSON.stringify(res)})`);
    assert.ok(drawCalls.length >= 4, `${label}: fallback segments still drew`);
    for (const call of drawCalls.slice(1)) {
      assert.notEqual(call.packed.instanceStream, KERNEL_EXPANDED_INSTANCE_STREAM, `${label}: fell back to non-sliced pack`);
      assert.equal(call.packed.instanceCount, call.input.items.length, `${label}: fallback packs 1:1 segment items`);
    }
  }
});

test('M853 A1: createSegmentDrawPlan still owns the segment view (items/mirrors) on both paths', () => {
  const { runtime, drawCalls, snapshots } = makeRuntime();
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, true, JSON.stringify(res));
  const plan = snapshots[0].plan;
  const segs = planBackdropDrawSegments(plan);
  for (let s = 0; s < drawCalls.length; s += 1) {
    const segPlan = createSegmentDrawPlan(plan, segs[s], null);
    const input = drawCalls[s].input;
    assert.deepEqual(input.items.map((it) => it.nodeId), segPlan.items.map((it) => it.nodeId), `segment ${s} items mirror the segment view`);
    assert.equal(input.items.length, segPlan.items.length);
  }
});
