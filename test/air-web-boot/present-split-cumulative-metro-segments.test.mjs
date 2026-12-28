// M1231: planPresentSplit must split cumulative backdrop-segment views.
//
// M1226 (pure Node, metro-dash menu at 1000x900): the `#start-overlay`
// fullscreen `backdrop-filter: blur(3px)` forces air-runtime's cumulative
// backdrop segmentation. Every segment draw input carries the FULL 195-item
// `items` array while `count`/`instanceCount` and the packed `instances`
// buffer hold only the cumulative prefix (segment counts 7/15/19/21/24/195):
//   [0] background html #060a14 a=1 nodeId 2
//   [1] background body #060a14 a=1 nodeId 4
//   [2] gradient .vignette a=0.25 fullscreen (translucent veil)
//   [3] gradient .vignette a=0 fullscreen
//   [4..] .hud shadow/gradient/border + glyphs, panel, overlay gradients...
// Whole-plan split is { prefix: 2, total: 195 } (correct). The segment views
// returned null under the old declared-count guard, so boot drained BEFORE
// the segment draw and opaque items 0-1 repainted over the drained 3D frame.
//
// These tests pin the M1231 contract: a VERIFIED cumulative prefix view
// (declared counts agreeing, instances covering the prefix, meta aligned
// with the items lead — the runtime pack shape) splits with
// `total === effectiveCount` and the prefix computed inside the packed
// view only; corrupt/inconsistent stubs keep the strict null. The whole
// full-plan result is unchanged. Pure Node only, no Chrome, no boot.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  planPresentSplit,
  rootBackgroundPrefixCount,
  rootProppedBackgroundPrefixCount,
} from '../../src/air-web-boot/present-split.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

const STRIDE = INSTANCE_STRIDE_FLOATS;
const VP = [0, 0, 1000, 900];
const ROOT_BG = [6 / 255, 10 / 255, 20 / 255, 1]; // #060a14
const ASSEMBLY_ROOT_IDS = new Set([2, 4]); // M1226 diag: html=2 body=4
const FOREIGN_ROOT_IDS = new Set([945, 947]); // boot-parse ids, plan roots differ

// M1226 plan head (draw view; backdrop items excluded by createDrawRenderPlan).
function metroLead(count = 30) {
  const items = [];
  const push = (label, nodeId, role, rect, color, extra = {}) => items.push({
    nodeId, kind: role === 'glyph' ? 5 : role === 'gradient' ? 2 : 1, role, label, rect, color, ...extra,
  });
  push('html-bg', 2, 'background', VP, ROOT_BG);
  push('body-bg', 4, 'background', VP, ROOT_BG);
  push('vignette', 31, 'gradient', VP, [4 / 255, 7 / 255, 16 / 255, 0.25]);
  push('vignette-0', 31, 'gradient', VP, [0, 0, 0, 0]);
  push('stat-shadow', 37, 'shadow', [22, 18, 122, 80], [0, 0, 0, 0]);
  push('stat-grad', 37, 'gradient', [22, 18, 122, 80], [12 / 255, 20 / 255, 37 / 255, 0]);
  push('stat-border', 37, 'border', [22, 18, 122, 80], [0, 0, 0, 0]);
  for (let i = items.length; i < count; i += 1) {
    push(`ui${i}`, 1000 + i, 'glyph', [20 + (i % 8) * 40, 20, 30, 20], [1, 1, 1, i % 3 === 0 ? 0 : 1]);
  }
  return items;
}

// Pack `items[0..count)` exactly like the runtime segment pack: packed alpha
// slot 19 = item color alpha (opaque root bgs = 1, vignette = 0.25, ...).
function packedInstances(items, count) {
  const instances = new Float32Array(count * STRIDE);
  for (let i = 0; i < count; i += 1) {
    const col = items[i].color;
    instances[i * STRIDE + 19] = Array.isArray(col) && typeof col[3] === 'number' ? col[3] : 1;
    // Unclipped sentinel clip slot [0,0,-1,0] like the real packer.
    instances[i * STRIDE + 34] = -1;
  }
  return instances;
}

// Runtime segment draw input: full `items` + cumulative packed prefix.
// meta mirrors packSegmentCumulative (`view.meta = allItems` cumulative list).
function segmentView(items, effectiveCount, { meta } = {}) {
  const instances = packedInstances(items, effectiveCount);
  const plan = {
    items, instances, count: effectiveCount, instanceCount: effectiveCount,
    itemCount: items.length, backdropBlurs: [{ nodeId: 92, itemIndex: 28, blur: 3 }],
  };
  plan.meta = meta === undefined ? items.slice(0, effectiveCount) : meta;
  return plan;
}

function wholePlan(items) {
  return {
    items, instances: packedInstances(items, items.length),
    count: items.length, instanceCount: items.length, itemCount: items.length,
  };
}

test('m1231: metro segment 0 (195 items, count=7) splits after the opaque root bgs, before the vignette', () => {
  const items = metroLead(195);
  assert.equal(items.length, 195, 'precondition: M1226 full drawn plan length');
  assert.equal(rootBackgroundPrefixCount(items, ASSEMBLY_ROOT_IDS), 2, 'precondition: two opaque root paints lead');
  assert.equal(rootProppedBackgroundPrefixCount(items, packedInstances(items, 7)), 2, 'precondition: evidence run is the root run');
  const seg0 = segmentView(items, 7);
  assert.equal(seg0.instances.length, 7 * STRIDE, 'precondition: segment 0 packs only its 7-item prefix');
  assert.deepEqual(
    planPresentSplit(seg0, ASSEMBLY_ROOT_IDS),
    { prefix: 2, total: 7 },
    'drain lands AFTER [html bg][body bg] and BEFORE the translucent vignette — never null, never whole-plan',
  );
  assert.deepEqual(
    planPresentSplit(seg0, FOREIGN_ROOT_IDS),
    { prefix: 2, total: 7 },
    'foreign boot ids: evidence path inside the packed view still splits at 2 (vignette at index 2 is packed)',
  );
  // Later cumulative segments split identically against their own prefix.
  for (const effectiveCount of [15, 19, 21, 24]) {
    assert.deepEqual(
      planPresentSplit(segmentView(items, effectiveCount), ASSEMBLY_ROOT_IDS),
      { prefix: 2, total: effectiveCount },
      `cumulative segment with count=${effectiveCount} splits at prefix 2 / total ${effectiveCount}`,
    );
  }
});

test('m1231: whole full plan returns the same result as before the cumulative guard change', () => {
  const items = metroLead(195);
  assert.deepEqual(planPresentSplit(wholePlan(items), ASSEMBLY_ROOT_IDS), { prefix: 2, total: 195 });
  assert.deepEqual(planPresentSplit(wholePlan(items), FOREIGN_ROOT_IDS), { prefix: 2, total: 195 });
  assert.deepEqual(planPresentSplit(wholePlan(items), new Set()), { prefix: 2, total: 195 });
  assert.deepEqual(planPresentSplit(wholePlan(items), null), { prefix: 2, total: 195 });
});

test('m1231: meta-less cumulative stubs keep the legacy null; backdrop-mirror evidence earns the split', () => {
  const items = metroLead(195);
  const instances = packedInstances(items, 7);
  // No runtime-pack evidence (no aligned meta, no backdropBlurs mirror):
  // the declared-count guard keeps the legacy null exactly, even
  // id-matched — boot's bufferedSegmentSplit / legacy fallbacks own
  // these hand-made shapes (see segment-skip-overlay-boot pins).
  assert.equal(planPresentSplit({ items, instances, count: 7, instanceCount: 7 }, ASSEMBLY_ROOT_IDS), null);
  assert.equal(planPresentSplit({ items, instances, instanceCount: 7 }, ASSEMBLY_ROOT_IDS), null);
  assert.equal(planPresentSplit({ items, instances, count: 7 }, ASSEMBLY_ROOT_IDS), null);
  assert.equal(planPresentSplit({ items, instances }, ASSEMBLY_ROOT_IDS), null);
  // The segment's backdropBlurs mirror is the runtime pack's other
  // evidence channel: with it, the same views split on either id path.
  const withMirror = { items, instances, count: 7, instanceCount: 7, backdropBlurs: [{ nodeId: 37, itemIndex: 7, blur: 12 }] };
  assert.deepEqual(planPresentSplit(withMirror, ASSEMBLY_ROOT_IDS), { prefix: 2, total: 7 });
  assert.deepEqual(planPresentSplit(withMirror, FOREIGN_ROOT_IDS), { prefix: 2, total: 7 });
  assert.deepEqual(
    planPresentSplit({ items, instances, instanceCount: 7, backdropBlurs: withMirror.backdropBlurs }, ASSEMBLY_ROOT_IDS),
    { prefix: 2, total: 7 },
    'instanceCount-only declared prefix + mirror evidence splits',
  );
  assert.deepEqual(
    planPresentSplit({ items, instances, backdropBlurs: withMirror.backdropBlurs }, ASSEMBLY_ROOT_IDS),
    { prefix: 2, total: 7 },
    'no declared counts: packed buffer bounds the view, mirror supplies pack evidence',
  );
});

test('m1231: a root-only cumulative prefix keeps prefix === total (split still applies)', () => {
  const items = metroLead(195);
  assert.deepEqual(
    planPresentSplit(segmentView(items, 2), ASSEMBLY_ROOT_IDS),
    { prefix: 2, total: 2 },
    'segment packing only [html bg][body bg]: root prefix paints before present, empty suffix skipped',
  );
});

test('m1231: foreign-id evidence split fails closed when the veil is outside the packed prefix', () => {
  const items = metroLead(195);
  // effectiveCount=1 packs only [html bg]; the evidence veil check has no
  // in-view next item to distinguish a propagated backdrop from UI.
  assert.equal(planPresentSplit(segmentView(items, 1), FOREIGN_ROOT_IDS), null);
  // effectiveCount=2 packs the root run exactly; still no in-view veil.
  assert.equal(planPresentSplit(segmentView(items, 2), FOREIGN_ROOT_IDS), null);
  // effectiveCount=3 packs the translucent vignette: evidence split fires.
  assert.deepEqual(planPresentSplit(segmentView(items, 3), FOREIGN_ROOT_IDS), { prefix: 2, total: 3 });
});

test('m1231: a sweep that would run past the packed prefix is clamped to the view', () => {
  // boxhead-shaped lead inside a larger items array: root + zero-alpha
  // gradients sweep below the insert, the translucent veil stops it.
  const items = [];
  const push = (label, nodeId, role, color) => items.push({
    nodeId, kind: 1, role, label, rect: VP, color,
  });
  push('body-bg', 2, 'background', [0, 0, 0, 1]);
  push('propagated', 2816, 'background', [0, 0, 0, 1]);
  push('grad0', 3032, 'gradient', [0, 0, 0, 0]);
  push('grad1', 3080, 'gradient', [0, 0, 0, 0]);
  push('veil', 3801, 'gradient', [0, 0, 0, 0.85]);
  for (let i = items.length; i < 40; i += 1) push(`ui${i}`, 900 + i, 'glyph', [1, 1, 1, 1]);
  assert.deepEqual(
    planPresentSplit(segmentView(items, 6), ASSEMBLY_ROOT_IDS),
    { prefix: 4, total: 6 },
    'M840 sweep counts only packed items; unpacked tail never extends the prefix',
  );
  assert.deepEqual(
    planPresentSplit(segmentView(items, 4), ASSEMBLY_ROOT_IDS),
    { prefix: 4, total: 4 },
    'sweep clamped at the packed boundary: prefix === total, suffix empty',
  );
});

test('m1231: corrupt cumulative stubs still return null (strict fail-closed)', () => {
  const items = metroLead(195);
  const instances7 = packedInstances(items, 7);
  const base = { items, instances: instances7, count: 7, instanceCount: 7 };

  assert.equal(planPresentSplit({ ...base, count: 196 }, ASSEMBLY_ROOT_IDS), null, 'effectiveCount > items.length');
  assert.equal(planPresentSplit({ ...base, count: 99, instanceCount: 99 }, ASSEMBLY_ROOT_IDS), null, 'both counts over items.length disagree with the buffer too');
  assert.equal(planPresentSplit({ ...base, count: -1, instanceCount: -1 }, ASSEMBLY_ROOT_IDS), null, 'negative count');
  assert.equal(planPresentSplit({ ...base, count: 7.5, instanceCount: 7.5 }, ASSEMBLY_ROOT_IDS), null, 'non-integer count');
  assert.equal(planPresentSplit({ ...base, count: NaN }, ASSEMBLY_ROOT_IDS), null, 'NaN count');
  assert.equal(planPresentSplit({ ...base, instanceCount: 8 }, ASSEMBLY_ROOT_IDS), null, 'count vs instanceCount disagreement');
  assert.equal(planPresentSplit({ ...base, count: 0, instanceCount: 0 }, ASSEMBLY_ROOT_IDS), null, 'zero effective count cannot split');
  assert.equal(
    planPresentSplit({ ...base, instances: packedInstances(items, 6) }, ASSEMBLY_ROOT_IDS),
    null,
    'instances shorter than declared effective prefix',
  );
  assert.equal(
    planPresentSplit({ items, instances: new Float32Array(4) }, ASSEMBLY_ROOT_IDS),
    null,
    'no declared count + undersized instances buffer',
  );
  assert.equal(planPresentSplit({ ...base, items: null }, ASSEMBLY_ROOT_IDS), null, 'non-array items');
  assert.equal(planPresentSplit({ ...base, instances: null }, ASSEMBLY_ROOT_IDS), null, 'missing instances');
  assert.equal(planPresentSplit(null, ASSEMBLY_ROOT_IDS), null, 'null plan');

  const whole = wholePlan(items);
  assert.equal(planPresentSplit({ ...whole, count: 99 }, ASSEMBLY_ROOT_IDS), null, 'legacy guard: declared count != full items with full buffer stays null when instances disagree');
  assert.equal(planPresentSplit({ ...whole, count: 196, instanceCount: 196 }, ASSEMBLY_ROOT_IDS), null, 'legacy guard: declared count over full items');
});

test('m1231: misaligned meta (segment-local / foreign pack) fails closed', () => {
  const items = metroLead(40);
  const shifted = items.slice(10, 17); // segment-local items, not the lead
  const segLocal = segmentView(items, 7, { meta: shifted });
  assert.equal(planPresentSplit(segLocal, ASSEMBLY_ROOT_IDS), null, 'meta[0..7) is not items[0..7): corrupt stub');
  const short = segmentView(items, 7, { meta: items.slice(0, 3) });
  assert.equal(planPresentSplit(short, ASSEMBLY_ROOT_IDS), null, 'meta shorter than the effective prefix');
  const sparse = [items[0], null, items[2], items[3], items[4], items[5], items[6]];
  assert.equal(planPresentSplit(segmentView(items, 7, { meta: sparse }), ASSEMBLY_ROOT_IDS), null, 'hole in meta lead');
  const packedMetaBad = {
    ...segmentView(items, 7), packed: { meta: shifted },
  };
  assert.equal(planPresentSplit(packedMetaBad, ASSEMBLY_ROOT_IDS), null, 'packed.meta misalignment also fails closed');
  const packedMetaGood = {
    ...segmentView(items, 7), packed: { meta: items.slice(0, 7) },
  };
  assert.deepEqual(planPresentSplit(packedMetaGood, ASSEMBLY_ROOT_IDS), { prefix: 2, total: 7 });
});
