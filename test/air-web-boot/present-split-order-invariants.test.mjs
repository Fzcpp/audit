// M1401: seeded-PRNG order/bounds invariants for the present split.
//
// `planPresentSplit` partitions a render plan around the external WebGL
// present into a below-insert prefix and an above-insert suffix; boot draws
// prefix -> present -> suffix (whole plan), and for cumulative backdrop
// segments segment 0 splits once while later segments replay only the
// packed tail (`planCumulativeTailRange`, runtime.mjs cumulative pack: full
// `items`, `count`/`instances` bound to the cumulative prefix). Across such
// a frame decomposition every base (non-layer) item must be emitted exactly
// once, in plan paint order, with every slice offset/count inside
// [0, items.length].
//
// Plans are generated with a seeded PRNG (~50 plans) mixing the real item
// shapes from air-runtime/render-plan.mjs `emitItem`: root `html`/`body`
// `background` items (kind BOX), `gradient` items (kind LINEAR/RADIAL_GRAD
// with `gradient.stops`, packed color = first stop), `background-image`
// items, `glyph` text items (kind GLYPH), plus excluded layer items:
// `backdrop-blur` (kind BACKDROP_BLUR, role 'backdrop-blur') and `filter`
// (kind LAYER_QUAD, role 'filter', `filterState.steps`). Draw views are
// derived with the real `isBackdropBlurRenderItem`/`isFilterRenderItem`
// exclusions (`createDrawRenderPlan`), packed with the real
// `packRenderPlan`. Emitted indices are tracked by item identity through
// `sliceDrawPlanView`.
//
// `zIndex` is a test annotation: emitted items do not carry the style
// `zIndex` render-plan sorted siblings by, so generated tails are emitted
// in nondecreasing `zIndex` (CSS paint order) and the annotation records
// the intended order for overlapping items. Pure Node, no Chrome.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  bufferedInstanceCount,
  evidenceBelowPrefixCount,
  planCumulativeTailRange,
  planPresentSplit,
  sliceDrawPlanView,
} from '../../src/air-web-boot/present-split.mjs';
import {
  isBackdropBlurRenderItem,
  isFilterRenderItem,
  packRenderPlan,
} from '../../src/air-runtime/render-plan.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';

const STRIDE = INSTANCE_STRIDE_FLOATS;
const VP = [0, 0, 800, 600];
const CLUSTER = [100, 100, 280, 180];
const MATCHED_ROOT_IDS = new Set([2, 4]); // plan roots html=2 body=4
const FOREIGN_BOOT_IDS = new Set([2, 4]); // known boot ids, plan roots are 945/947
const ROOT_COLOR = [6 / 255, 10 / 255, 20 / 255, 1];
const PLAN_COUNT = 50;

// mulberry32: tiny deterministic PRNG so every generated plan is reproducible.
function mulberry32(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick(rng, values) {
  return values[Math.floor(rng() * values.length)];
}

function pickAlpha(rng) {
  return pick(rng, [0, 0.08, 0.25, 0.5, 0.85, 1]);
}

function pickRect(rng) {
  const roll = rng();
  if (roll < 0.45) return CLUSTER.slice();
  if (roll < 0.65) return VP.slice();
  return [
    Math.floor(rng() * 600),
    Math.floor(rng() * 450),
    20 + Math.floor(rng() * 150),
    15 + Math.floor(rng() * 120),
  ];
}

function baseFields(item) {
  return {
    radius: [0, 0, 0, 0],
    borderColor: [0, 0, 0, 0],
    borderWidth: 0,
    matrix: [1, 0, 0, 1, 0, 0],
    clipRect: null,
    textureRef: null,
    texOrAtlasPage: 0,
    glyphUvs: null,
    uvRect: null,
    auxHandle: -1,
    flags: 0,
    ...item,
  };
}

function makeBackground(nodeId, label, rect, color, zIndex, extra = {}) {
  return baseFields({
    kind: 1, role: 'background', nodeId, label, rect, color,
    opacity: 1, extra: [0, 0, 0, 0], zIndex, ...extra,
  });
}

function makeGradient(nodeId, label, rect, zIndex, { peak, variant, opacity = 1, radial = false }) {
  const rgb = [0.2, 0.3, 0.4];
  let stops;
  let first;
  if (variant === 0) {
    // Vignette shape: first stop transparent, peak alpha later (M1248).
    stops = [
      { offset: 0, color: [0, 0, 0, 0] },
      { offset: 1, color: [...rgb, peak] },
    ];
    first = [0, 0, 0, 0];
  } else if (variant === 2) {
    stops = [
      { offset: 0, color: [...rgb, 1] },
      { offset: 1, color: [...rgb, peak] },
    ];
    first = [...rgb, opacity];
  } else {
    stops = [
      { offset: 0, color: [...rgb, peak] },
      { offset: 1, color: [...rgb, peak] },
    ];
    first = [...rgb, peak * opacity];
  }
  return baseFields({
    kind: radial ? 3 : 2,
    role: 'gradient',
    nodeId,
    label,
    rect,
    color: first,
    opacity,
    gradient: { kind: radial ? 'radial' : 'linear', stops },
    zIndex,
  });
}

function makeGlyph(nodeId, label, rect, zIndex) {
  return baseFields({
    kind: 5, role: 'glyph', nodeId, label, rect,
    color: [1, 1, 1, 1], opacity: 1, glyphUvs: [0, 0, 1, 1],
    text: 'x', zIndex,
  });
}

function makeBackdropBlur(nodeId, label, rect, blurPx, opacity) {
  return baseFields({
    kind: 8, role: 'backdrop-blur', nodeId, label, rect,
    color: [1, 1, 1, opacity], opacity, extra: [blurPx, 0, 0, 0],
    uvRect: [0, 0, 1, 1], bounds: rect.slice(),
    blur: blurPx, backdropBlur: blurPx,
    backdrop: { blur: blurPx, radius: [0, 0, 0, 0] },
    zIndex: 0,
  });
}

function makeFilter(nodeId, label, rect, blurPx, opacity) {
  return baseFields({
    kind: 9, role: 'filter', nodeId, label, rect,
    color: [1, 1, 1, opacity], opacity, extra: [blurPx, 0, 0, 0],
    uvRect: [0, 0, 1, 1], bounds: rect.slice(), blur: blurPx,
    filterState: {
      kind: 'filter-steps',
      steps: [{ fn: 'opacity', value: 0.9 }],
      clampEachStep: true,
      stepCount: 1,
      alpha: 0.9,
      filterAlpha: 0.9,
      blurPx,
      supported: true,
      needsOffscreenPass: false,
      unsupported: [],
      warnings: [],
      truncated: false,
      hasColorOps: false,
    },
    zIndex: 0,
  });
}

function makeTailItem(rng, seq, planIdx) {
  const nodeId = 1000 + planIdx * 100 + seq;
  const label = `p${planIdx}-tail${seq}`;
  const zIndex = pick(rng, [-3, -1, 0, 0, 1, 2, 5, 10]);
  const rect = pickRect(rng);
  const roll = rng();
  if (roll < 0.35) return makeGlyph(nodeId, label, rect, zIndex);
  if (roll < 0.6) {
    return makeGradient(nodeId, label, rect, zIndex, {
      peak: pickAlpha(rng),
      variant: pickInt(rng, 0, 2),
      opacity: pick(rng, [1, 1, 0.5]),
      radial: rng() < 0.3,
    });
  }
  if (roll < 0.75) {
    const alpha = pickAlpha(rng);
    return makeBackground(nodeId, label, rect, [0.3, 0.35, 0.4, alpha], zIndex);
  }
  const alpha = pickAlpha(rng);
  return baseFields({
    kind: 4, role: 'background-image', nodeId, label, rect,
    color: [1, 1, 1, alpha], opacity: alpha, uvRect: [0, 0, 1, 1],
    resourceId: `res-${seq}`, zIndex,
  });
}

// Patterns cycle every 5 plans so both split branches fire:
//   0 id-matched roots + below-canvas sweep + translucent veil
//   1 id-matched roots (::before kept in prefix, ::after ends it; some root-only)
//   2 foreign plan roots + sweep + veil (paint-evidence split, known/no ids)
//   3 no root lead (first item a small glyph) -> null
//   4 foreign plan roots + forced glyph next (no veil) -> null
function generatePlan(planIdx) {
  const rng = mulberry32((1401 + planIdx * 7919) >>> 0);
  const pattern = planIdx % 5;
  const label = (name) => `p${planIdx}-${name}`;
  const lead = [];
  let expectedPrefix = null;
  let rootIds = MATCHED_ROOT_IDS;

  const sweepGradients = (count) => {
    const out = [];
    for (let i = 0; i < count; i += 1) {
      const peak = pick(rng, [0, 1]);
      out.push(makeGradient(3000 + planIdx * 10 + i, label(`sweep${i}`), VP.slice(), -90, {
        peak, variant: peak === 1 ? 0 : 1, opacity: 1,
      }));
    }
    return out;
  };
  const veil = () => (rng() < 0.6
    ? makeGradient(3801, label('veil'), VP.slice(), -80, { peak: 0.62, variant: 0, opacity: 1 })
    : makeBackground(3801, label('veil'), VP.slice(), [0, 0, 0, 0.45], -80));

  let rootOnly = false;
  if (pattern === 0) {
    lead.push(makeBackground(2, label('html-bg'), VP.slice(), ROOT_COLOR, -100));
    lead.push(makeBackground(4, label('body-bg'), VP.slice(), ROOT_COLOR, -100));
    const sweep = sweepGradients(pickInt(rng, 0, 2));
    lead.push(...sweep, veil());
    expectedPrefix = 2 + sweep.length;
  } else if (pattern === 1) {
    rootOnly = planIdx % 10 === 1;
    const variant = pickInt(rng, 0, 2); // 0 plain, 1 ::before, 2 ::before+::after
    lead.push(makeBackground(2, label('html-bg'), VP.slice(), ROOT_COLOR, -100));
    lead.push(makeBackground(4, label('body-bg'), VP.slice(), ROOT_COLOR, -100));
    if (variant >= 1) {
      lead.push(makeBackground(4, label('body-before'), VP.slice(), ROOT_COLOR, -100, { pseudo: '::before' }));
    }
    if (variant === 2) {
      lead.push(makeBackground(4, label('body-after'), VP.slice(), ROOT_COLOR, -80, { pseudo: '::after' }));
    }
    expectedPrefix = variant >= 1 ? 3 : 2;
    if (rootOnly) expectedPrefix = lead.length;
  } else if (pattern === 2) {
    lead.push(makeBackground(945, label('html-bg'), VP.slice(), ROOT_COLOR, -100));
    lead.push(makeBackground(947, label('body-bg'), VP.slice(), ROOT_COLOR, -100));
    const sweep = sweepGradients(pickInt(rng, 0, 2));
    lead.push(...sweep, veil());
    expectedPrefix = 2 + sweep.length;
    rootIds = planIdx % 10 === 2 ? null : FOREIGN_BOOT_IDS;
  } else if (pattern === 4) {
    lead.push(makeBackground(945, label('html-bg'), VP.slice(), ROOT_COLOR, -100));
    lead.push(makeBackground(947, label('body-bg'), VP.slice(), ROOT_COLOR, -100));
    rootIds = FOREIGN_BOOT_IDS;
  }

  // A forced small glyph right after the lead pins the veil sweep (patterns
  // 0/1/2 stop at the veil/lead; pattern 4's next-item check sees a glyph).
  if (pattern === 3) {
    lead.push(makeGlyph(500 + planIdx, label('first'), [10, 10, 40, 20], -100));
  } else if (!rootOnly) {
    lead.push(makeGlyph(600 + planIdx, label('first-ui'), [10, 10, 40, 20], -70));
  }

  // Tail emits in nondecreasing zIndex (CSS paint order), stable for ties.
  const tail = [];
  const tailCount = rootOnly ? 0 : pickInt(rng, 2, 9);
  for (let i = 0; i < tailCount; i += 1) tail.push(makeTailItem(rng, i, planIdx));
  tail.sort((a, b) => a.zIndex - b.zIndex);

  const baseItems = [...lead, ...tail];

  // Layer items ride the full plan at/after the lead; the draw view drops them.
  const layerItems = [];
  const nBackdrop = planIdx % 4 === 0 ? 1 + pickInt(rng, 0, 1) : (rng() < 0.35 ? 1 : 0);
  const nFilter = planIdx % 4 === 2 ? 1 : (rng() < 0.35 ? 1 : 0);
  for (let i = 0; i < nBackdrop; i += 1) {
    layerItems.push(makeBackdropBlur(
      7000 + planIdx * 10 + i, label(`bd${i}`), CLUSTER.slice(),
      pick(rng, [3, 8, 12]), pick(rng, [1, 0.9]),
    ));
  }
  for (let i = 0; i < nFilter; i += 1) {
    layerItems.push(makeFilter(
      8000 + planIdx * 10 + i, label(`filter${i}`), CLUSTER.slice(),
      pick(rng, [0, 4]), pick(rng, [1, 0.9]),
    ));
  }
  const fullItems = baseItems.slice();
  for (const layer of layerItems) {
    fullItems.splice(pickInt(rng, lead.length, fullItems.length), 0, layer);
  }
  const drawItems = fullItems.filter(
    (item) => !isBackdropBlurRenderItem(item) && !isFilterRenderItem(item),
  );

  const packed = packRenderPlan({ items: drawItems });
  const plan = {
    items: drawItems,
    instances: packed.buffer,
    count: drawItems.length,
    instanceCount: drawItems.length,
    itemCount: drawItems.length,
    meta: drawItems,
    boxes: drawItems.map((item, i) => ({ nodeId: item.nodeId, itemIndex: i, role: item.role })),
    textRuns: drawItems.flatMap((item, i) => (item.role === 'glyph'
      ? [{ nodeId: item.nodeId, instanceIndex: i }]
      : [])),
  };

  return {
    planIdx,
    pattern,
    rootIds,
    expectedPrefix,
    leadLength: lead.length,
    baseItems,
    fullItems,
    drawItems,
    layerItems,
    packed,
    plan,
    fullInstances: packed.buffer,
    indexByItem: new Map(drawItems.map((item, i) => [item, i])),
    sawBackdrop: layerItems.some(isBackdropBlurRenderItem),
    sawFilter: layerItems.some(isFilterRenderItem),
  };
}

function assertSplitBounds(split, itemsLength, ctx) {
  assert.ok(split && typeof split === 'object', `${ctx}: split result is an object`);
  assert.ok(Number.isInteger(split.prefix), `${ctx}: prefix is an integer (${split.prefix})`);
  assert.ok(Number.isInteger(split.total), `${ctx}: total is an integer (${split.total})`);
  assert.ok(split.prefix >= 1, `${ctx}: prefix >= 1 (${split.prefix})`);
  assert.ok(split.prefix <= split.total, `${ctx}: prefix <= total (${split.prefix} <= ${split.total})`);
  assert.ok(
    split.total <= itemsLength,
    `${ctx}: total <= items.length (${split.total} <= ${itemsLength})`,
  );
}

function assertTailBounds(tail, itemsLength, ctx) {
  assert.ok(tail && typeof tail === 'object', `${ctx}: tail range exists`);
  assert.ok(Number.isInteger(tail.start) && Number.isInteger(tail.end), `${ctx}: tail offsets are integers`);
  assert.ok(tail.start >= 0, `${ctx}: tail.start >= 0 (${tail.start})`);
  assert.ok(tail.start <= tail.end, `${ctx}: tail.start <= tail.end (${tail.start} <= ${tail.end})`);
  assert.ok(tail.end <= itemsLength, `${ctx}: tail.end <= items.length (${tail.end} <= ${itemsLength})`);
  assert.ok(
    tail.buffered >= tail.end && tail.buffered <= itemsLength,
    `${ctx}: buffered within items.length (${tail.buffered})`,
  );
}

// Emit one slice through the real slicer; verify bounds, item identity,
// packed-row alignment against the full buffer, and mirror remapping.
function emitSlice(gen, planArg, packedArg, start, end, ctx) {
  const itemsLength = planArg.items.length;
  assert.ok(Number.isInteger(start) && Number.isInteger(end), `${ctx}: slice offsets are integers`);
  assert.ok(start >= 0 && start <= end && end <= itemsLength,
    `${ctx}: slice [${start}, ${end}) within [0, ${itemsLength}]`);
  const { plan } = sliceDrawPlanView(planArg, packedArg, start, end);
  assert.equal(plan.items.length, end - start, `${ctx}: slice item count`);
  assert.equal(plan.count, end - start, `${ctx}: slice count`);
  assert.equal(plan.instanceCount, end - start, `${ctx}: slice instanceCount`);
  assert.equal(plan.instances.length, (end - start) * STRIDE, `${ctx}: slice instances length`);
  if (Array.isArray(plan.boxes)) {
    for (const box of plan.boxes) {
      assert.ok(Number.isInteger(box.itemIndex) && box.itemIndex >= 0 && box.itemIndex < plan.count,
        `${ctx}: sliced box itemIndex ${box.itemIndex} within [0, ${plan.count})`);
    }
  }
  if (Array.isArray(plan.textRuns)) {
    for (const run of plan.textRuns) {
      assert.ok(Number.isInteger(run.instanceIndex) && run.instanceIndex >= 0 && run.instanceIndex < plan.count,
        `${ctx}: sliced textRun instanceIndex ${run.instanceIndex} within [0, ${plan.count})`);
    }
  }
  return plan.items.map((item, pos) => {
    const idx = gen.indexByItem.get(item);
    assert.ok(idx !== undefined, `${ctx}: sliced item at ${pos} is a base draw item (identity)`);
    for (let k = 0; k < STRIDE; k += 1) {
      assert.equal(
        plan.instances[pos * STRIDE + k],
        gen.fullInstances[idx * STRIDE + k],
        `${ctx}: packed row ${pos} (base index ${idx}) float ${k} aligns with full buffer`,
      );
    }
    return idx;
  });
}

function rangeIndices(total) {
  return Array.from({ length: total }, (_, i) => i);
}

function assertExactOnce(emitted, total, ctx) {
  assert.deepEqual(
    emitted,
    rangeIndices(total),
    `${ctx}: emitted base indices are exactly [0, ${total}) in order (no drop, no double-emit)`,
  );
}

// Whole-frame decomposition, mirroring boot: split -> prefix, present, suffix;
// no split -> one whole-plan draw.
function decomposeWhole(gen) {
  const ctx = `plan ${gen.planIdx} whole`;
  const total = gen.drawItems.length;
  const split = planPresentSplit(gen.plan, gen.rootIds);
  if (!split) {
    return { split, emitted: emitSlice(gen, gen.plan, gen.packed, 0, total, ctx) };
  }
  assertSplitBounds(split, total, ctx);
  assert.equal(split.total, total, `${ctx}: whole-plan total is items.length`);
  const emitted = emitSlice(gen, gen.plan, gen.packed, 0, split.prefix, ctx);
  if (split.prefix < split.total) {
    emitted.push(...emitSlice(gen, gen.plan, gen.packed, split.prefix, split.total, ctx));
  }
  return { split, emitted };
}

// Cumulative runtime-pack view: full `items`, packed prefix of `count`
// instances, identity-aligned meta (packSegmentCumulative) plus the
// segment's backdropBlurs mirror when the full plan carries one.
function cumulativePlan(gen, count) {
  const plan = {
    ...gen.plan,
    instances: gen.fullInstances.subarray(0, count * STRIDE),
    count,
    instanceCount: count,
    meta: gen.drawItems.slice(0, count),
    backdropBlurs: gen.sawBackdrop ? [{ nodeId: 7000, itemIndex: 0, blur: 3 }] : [],
  };
  return plan;
}

function cumulativeCuts(gen, belowFull) {
  const rng = mulberry32((9000 + gen.planIdx * 104729) >>> 0);
  const total = gen.drawItems.length;
  if (total <= 1) return [total];
  // Segment 0 always packs the full below-insert lead (backdrop segments
  // close at backdrop runs after the root backdrop), then grows to total.
  const first = Math.min(total, Math.max(1, belowFull + (belowFull >= total ? 0 : pickInt(rng, 0, 2))));
  const cuts = [first];
  let cur = first;
  const extra = pickInt(rng, 0, 3);
  for (let i = 0; i < extra && cur < total; i += 1) {
    cur = Math.min(total, cur + pickInt(rng, 1, 4));
    if (cur !== cuts[cuts.length - 1]) cuts.push(cur);
  }
  if (cuts[cuts.length - 1] !== total) cuts.push(total);
  return cuts;
}

// Segmented-frame decomposition, mirroring boot + runtime: segment 0 goes
// through planPresentSplit on its cumulative view, later segments emit only
// the unemitted packed tail (planCumulativeTailRange with the running lead).
function decomposeCumulative(gen) {
  const total = gen.drawItems.length;
  const wholeSplit = planPresentSplit(gen.plan, gen.rootIds);
  const belowFull = wholeSplit
    ? wholeSplit.prefix
    : evidenceBelowPrefixCount(gen.drawItems, gen.fullInstances, gen.rootIds);
  const cuts = cumulativeCuts(gen, belowFull);
  const emitted = [];
  let drawn = 0;
  for (let s = 0; s < cuts.length; s += 1) {
    const count = cuts[s];
    const view = cumulativePlan(gen, count);
    const ctx = `plan ${gen.planIdx} cumulative seg${s} count=${count}`;
    assert.equal(bufferedInstanceCount(view), count, `${ctx}: buffered count is the packed prefix`);
    assert.ok(count <= total, `${ctx}: count <= items.length`);
    if (s === 0) {
      const split = planPresentSplit(view, gen.rootIds);
      if (split) {
        assertSplitBounds(split, total, ctx);
        assert.equal(split.total, count, `${ctx}: cumulative split total is the effective count`);
        emitted.push(...emitSlice(gen, view, null, 0, split.prefix, ctx));
        if (split.prefix < split.total) {
          emitted.push(...emitSlice(gen, view, null, split.prefix, split.total, ctx));
        }
      } else {
        emitted.push(...emitSlice(gen, view, null, 0, count, ctx));
      }
      drawn = count;
    } else {
      const tail = planCumulativeTailRange(view, gen.rootIds, drawn);
      assertTailBounds(tail, total, ctx);
      assert.equal(tail.end, count, `${ctx}: tail end is the packed count, never past it`);
      assert.equal(tail.start, drawn, `${ctx}: tail starts exactly at the running lead (no gap/overlap)`);
      emitted.push(...emitSlice(gen, view, null, tail.start, tail.end, ctx));
      drawn = tail.end;
    }
  }
  assert.equal(drawn, total, `plan ${gen.planIdx} cumulative: final segment packs the whole plan`);
  return { emitted, segments: cuts.length };
}

function rectsOverlap(a, b) {
  return a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
}

// Relative paint order for overlapping items with different explicit
// zIndex: the lower z must never be emitted after the higher z.
function assertZOrderPreserved(emitted, items, ctx) {
  const pos = new Map(emitted.map((idx, p) => [idx, p]));
  let overlappingPairs = 0;
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      if (items[i].zIndex === items[j].zIndex) continue;
      if (!rectsOverlap(items[i].rect, items[j].rect)) continue;
      overlappingPairs += 1;
      if (items[i].zIndex < items[j].zIndex) {
        assert.ok(pos.get(i) < pos.get(j),
          `${ctx}: lower zIndex ${items[i].zIndex} (item ${i}) emitted before higher ${items[j].zIndex} (item ${j})`);
      } else {
        assert.ok(pos.get(i) > pos.get(j),
          `${ctx}: higher zIndex item ${i} emitted after lower zIndex item ${j}`);
      }
    }
  }
  return overlappingPairs;
}

test('m1401 seeded plans: whole-frame split emits each base item exactly once, in order', () => {
  let splitPlans = 0;
  let nullPlans = 0;
  let sawBackdrop = false;
  let sawFilter = false;
  for (let planIdx = 0; planIdx < PLAN_COUNT; planIdx += 1) {
    const gen = generatePlan(planIdx);
    const ctx = `plan ${planIdx} (pattern ${gen.pattern})`;
    assert.ok(gen.drawItems.length >= 2, `${ctx}: plan has base items`);
    assert.equal(gen.drawItems.length, gen.baseItems.length, `${ctx}: layer exclusions keep every base item`);
    for (let i = 0; i < gen.baseItems.length; i += 1) {
      assert.equal(gen.drawItems[i], gen.baseItems[i], `${ctx}: draw view preserves base order at ${i}`);
    }
    assert.ok(gen.drawItems.every((item) => !isBackdropBlurRenderItem(item) && !isFilterRenderItem(item)),
      `${ctx}: draw view carries no layer items`);
    sawBackdrop = sawBackdrop || gen.sawBackdrop;
    sawFilter = sawFilter || gen.sawFilter;

    const { split, emitted } = decomposeWhole(gen);
    if (gen.expectedPrefix === null) {
      assert.equal(split, null, `${ctx}: non-split branch returns null`);
      nullPlans += 1;
    } else {
      assert.deepEqual(split, { prefix: gen.expectedPrefix, total: gen.drawItems.length },
        `${ctx}: split lands after the generated below-insert lead`);
      splitPlans += 1;
    }
    assertExactOnce(emitted, gen.drawItems.length, ctx);
  }
  assert.ok(splitPlans > 0, 'suite exercised the split branch');
  assert.ok(nullPlans > 0, 'suite exercised the non-split branch');
  assert.ok(sawBackdrop, 'suite mixed backdrop-filter items into full plans');
  assert.ok(sawFilter, 'suite mixed filter items into full plans');
});

test('m1401 seeded plans: cumulative segment decomposition emits each base item exactly once', () => {
  let segmentedPlans = 0;
  for (let planIdx = 0; planIdx < PLAN_COUNT; planIdx += 1) {
    const gen = generatePlan(planIdx);
    const { emitted, segments } = decomposeCumulative(gen);
    if (segments > 1) segmentedPlans += 1;
    assertExactOnce(emitted, gen.drawItems.length, `plan ${planIdx} cumulative`);
  }
  assert.ok(segmentedPlans > 0, 'suite exercised multi-segment cumulative decompositions');
});

test('m1401 seeded plans: overlapping items keep z paint order across split and segment boundaries', () => {
  let overlappingPairs = 0;
  let crossBoundaryPairs = 0;
  for (let planIdx = 0; planIdx < PLAN_COUNT; planIdx += 1) {
    const gen = generatePlan(planIdx);
    const ctx = `plan ${planIdx}`;
    const whole = decomposeWhole(gen);
    assertExactOnce(whole.emitted, gen.drawItems.length, `${ctx} whole`);
    overlappingPairs += assertZOrderPreserved(whole.emitted, gen.drawItems, `${ctx} whole`);

    const cumulative = decomposeCumulative(gen);
    assertExactOnce(cumulative.emitted, gen.drawItems.length, `${ctx} cumulative`);
    overlappingPairs += assertZOrderPreserved(cumulative.emitted, gen.drawItems, `${ctx} cumulative`);

    // Pairs straddling the present boundary are the ones a bad partition
    // would invert; count them so the invariant is exercised, not vacuous.
    if (whole.split) {
      const { prefix } = whole.split;
      for (let i = 0; i < prefix; i += 1) {
        for (let j = prefix; j < gen.drawItems.length; j += 1) {
          if (gen.drawItems[i].zIndex !== gen.drawItems[j].zIndex
            && rectsOverlap(gen.drawItems[i].rect, gen.drawItems[j].rect)) {
            crossBoundaryPairs += 1;
          }
        }
      }
    }
  }
  assert.ok(overlappingPairs > 0, 'suite exercised overlapping different-zIndex pairs');
  assert.ok(crossBoundaryPairs > 0, 'suite exercised overlapping pairs across the present boundary');
});

test('m1401 bounds: every split/tail/slice offset stays within [0, items.length]; corrupt counts fail closed', () => {
  for (let planIdx = 0; planIdx < PLAN_COUNT; planIdx += 1) {
    const gen = generatePlan(planIdx);
    const total = gen.drawItems.length;
    const rng = mulberry32((555000 + planIdx * 31) >>> 0);
    const count = pickInt(rng, 0, total);
    const view = cumulativePlan(gen, count);
    const buffered = bufferedInstanceCount(view);
    assert.ok(buffered >= 0 && buffered <= total,
      `plan ${planIdx}: bufferedInstanceCount ${buffered} within [0, ${total}]`);
    const tail = planCumulativeTailRange(view, gen.rootIds, 0);
    if (count === 0) {
      assert.equal(tail, null, `plan ${planIdx}: empty packed prefix yields no tail`);
    } else {
      assertTailBounds(tail, total, `plan ${planIdx} tail count=${count}`);
    }
    const start = pickInt(rng, 0, total);
    const end = pickInt(rng, start, total);
    emitSlice(gen, gen.plan, gen.packed, start, end, `plan ${planIdx} random slice [${start}, ${end})`);
  }

  // M1231 guard preserved: declared counts must agree and stay within
  // [0, items.length] with instances covering the effective prefix.
  const gen = generatePlan(0);
  const total = gen.drawItems.length;
  const instances = gen.fullInstances;
  const corrupt = [
    [{ count: total + 1, instanceCount: total + 1 }, 'count over items.length'],
    [{ count: -1, instanceCount: -1 }, 'negative count'],
    [{ count: 1.5, instanceCount: 1.5 }, 'fractional count'],
    [{ count: total, instanceCount: total - 1 }, 'count/instanceCount disagreement'],
    [{ count: 0, instanceCount: 0 }, 'zero effective count'],
    [{ count: total, instanceCount: total, instances: instances.subarray(0, (total - 1) * STRIDE) }, 'instances short of declared prefix'],
    [{ count: total, instanceCount: total, instances: null }, 'missing instances'],
  ];
  for (const [patch, why] of corrupt) {
    const view = { items: gen.drawItems, instances, ...patch };
    assert.equal(planPresentSplit(view, MATCHED_ROOT_IDS), null, `corrupt stub (${why}) fails closed`);
    const buffered = bufferedInstanceCount(view);
    assert.ok(buffered >= 0 && buffered <= total, `corrupt stub (${why}): buffered count clamped to items.length`);
  }
});
