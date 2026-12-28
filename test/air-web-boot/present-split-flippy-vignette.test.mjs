// M1248: present-split must read a role=gradient item's PEAK stop alpha,
// not the packed first-stop aColor.w (flippy-knife black sky).
//
// Live flippy-knife plan shape (verified M1247): the CSS vignette
// `radial-gradient(ellipse at 50% 45%, transparent 42%,
// rgba(4,8,13,0.62) 100%)` emits a gradient item whose packed color is
// the first stop `[0,0,0,0]` (render-plan `emitGradientItem` copies
// `stops[0].color`) while its stops are `[{pos:.42,color:[0,0,0,0]},
// {pos:1,color:[0.0157,0.0314,0.051,0.62]}]`. The old first-alpha read
// (0) swept the vignette into the below-canvas prefix, so cumulative
// backdrop segments replayed it AFTER the once-per-tick 3D drain and
// the sky painted black. The .grain repeating-linear-gradient has the
// mirror shape: first alpha 1, peak 1, element opacity ~0.045.
//
// Pure Node: no Chrome/boot. Fixtures mirror the packed-instance
// contract — aColor.w at INSTANCE_STRIDE offset 19, unclipped clip
// sentinel at offset 32..35 — and the real render-plan item shape
// (`{ role:'gradient', color:firstColor, opacity, gradient:{ kind,
// stops:[{offset,color}] } }`).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  fullViewportVeilCount,
  planPresentSplit,
  rootBackgroundPrefixCount,
  rootProppedBackgroundPrefixCount,
} from '../../src/air-web-boot/present-split.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';

const VP = [0, 0, 800, 600];
const NO_CLIP = [0, 0, -1, 0];
const ROOT_IDS = new Set([1, 2]);

// spec entries are real item objects plus `_a` (packed aColor.w) and
// optional `_clip` packed-clip overrides (stripped before use).
function planWith(spec) {
  const instances = new Float32Array(spec.length * INSTANCE_STRIDE_FLOATS);
  spec.forEach((entry, i) => {
    instances[i * INSTANCE_STRIDE_FLOATS + 19] = typeof entry._a === 'number' ? entry._a : 1;
    const clip = entry._clip || NO_CLIP;
    for (let k = 0; k < 4; k += 1) instances[i * INSTANCE_STRIDE_FLOATS + 32 + k] = clip[k];
  });
  const items = spec.map(({ _a, _clip, ...rest }) => rest);
  return { items, instances, count: items.length, itemCount: items.length };
}

function bodyBg(nodeId, label) {
  return { nodeId, role: 'background', label, rect: VP, color: [0.05, 0.06, 0.08, 1], _a: 1 };
}

// Flippy vignette: first stop transparent, peak stop alpha 0.62. The
// packed aColor.w (via _a and `color`) is the first stop's 0, exactly
// as render-plan packs it; `gradient.stops` carries the truth.
function vignette(overrides = {}) {
  return {
    nodeId: 300,
    role: 'gradient',
    label: 'vignette',
    kind: 9,
    rect: VP,
    color: [0, 0, 0, 0],
    opacity: 1,
    gradient: {
      kind: 'radial',
      stops: [
        { offset: 0.42, color: [0, 0, 0, 0] },
        { offset: 1, color: [0.0157, 0.0314, 0.051, 0.62] },
      ],
    },
    _a: 0,
    ...overrides,
  };
}

// Flippy .grain: repeating-linear-gradient(#fff 1px, transparent 1px)
// under element opacity 0.045. First stop alpha 1 (packed aColor.w 1),
// peak stop alpha 1 — only the opacity folds it translucent.
function grain(overrides = {}) {
  return {
    nodeId: 301,
    role: 'gradient',
    label: 'grain',
    kind: 8,
    rect: VP,
    color: [1, 1, 1, 1],
    opacity: 0.045,
    gradient: {
      kind: 'linear',
      repeating: true,
      stops: [
        { offset: 0, color: [1, 1, 1, 1] },
        { offset: 0.008, color: [1, 1, 1, 0] },
      ],
    },
    _a: 1,
    ...overrides,
  };
}

// A later full-viewport translucent gradient that must stay in the
// suffix on every variant (screen fade, first stop already translucent).
function screenFade() {
  return {
    nodeId: 302,
    role: 'gradient',
    label: 'screen',
    kind: 8,
    rect: VP,
    color: [0, 0, 0, 0.72],
    opacity: 1,
    gradient: {
      kind: 'linear',
      stops: [
        { offset: 0, color: [0, 0, 0, 0.72] },
        { offset: 1, color: [0, 0, 0, 0.94] },
      ],
    },
    _a: 0.72,
  };
}

function glyph() {
  return { nodeId: 400, role: 'glyph', label: 'text', rect: [10, 10, 40, 20], color: [1, 1, 1, 1], _a: 1 };
}

test('m1248 flippy shape: vignette (first alpha 0, peak 0.62) and grain (peak 1 x opacity 0.045) stay above the canvas', () => {
  const plan = planWith([
    bodyBg(1, 'body-bg'),
    bodyBg(2, 'html-bg'),
    vignette(),
    grain(),
    screenFade(),
    glyph(),
  ]);
  assert.equal(rootBackgroundPrefixCount(plan.items, ROOT_IDS), 2, 'root prefix is the two propagated backgrounds');
  assert.equal(fullViewportVeilCount(plan.items, ROOT_IDS, plan.instances), 0, 'no below-canvas sweep past the roots');
  assert.equal(rootProppedBackgroundPrefixCount(plan.items, plan.instances), 2, 'paint-evidence prefix also stops at the vignette');
  assert.deepEqual(
    planPresentSplit(plan, ROOT_IDS),
    { prefix: 2, total: 6 },
    'drain lands before the vignette/grain: they composite over the 3D pass',
  );
});

test('m1248 grain without folded opacity: peak alpha 1 stays opaque-below (pre-existing sweep rule)', () => {
  // Same grain stops but NO element opacity (opacity 1): peak alpha 1 is
  // opaque, so the veil sweep treats it as a below-canvas paint — the
  // unchanged opaque rule, now keyed on the peak instead of stop 0.
  const plan = planWith([
    bodyBg(1, 'body-bg'),
    bodyBg(2, 'html-bg'),
    vignette(),
    grain({ opacity: 1 }),
    screenFade(),
    glyph(),
  ]);
  assert.deepEqual(
    planPresentSplit(plan, ROOT_IDS),
    { prefix: 2, total: 6 },
    'vignette still stops the prefix before the opaque grain is reached',
  );

  // With the vignette absent, the opaque grain itself sweeps below.
  const noVignette = planWith([
    bodyBg(1, 'body-bg'),
    bodyBg(2, 'html-bg'),
    grain({ opacity: 1 }),
    screenFade(),
    glyph(),
  ]);
  assert.deepEqual(
    planPresentSplit(noVignette, ROOT_IDS),
    { prefix: 3, total: 5 },
    'fully opaque gradient (peak 1, no opacity fold) sweeps below the insert, unchanged',
  );
});

test('m1248 all-transparent gradient still sweeps below the canvas', () => {
  const clearFade = {
    nodeId: 303,
    role: 'gradient',
    label: 'clear-fade',
    kind: 8,
    rect: VP,
    color: [0, 0, 0, 0],
    opacity: 1,
    gradient: {
      kind: 'linear',
      stops: [
        { offset: 0, color: [1, 0, 0, 0] },
        { offset: 1, color: [1, 0, 0, 0] },
      ],
    },
    _a: 0,
  };
  const plan = planWith([
    bodyBg(1, 'body-bg'),
    bodyBg(2, 'html-bg'),
    clearFade,
    screenFade(),
    glyph(),
  ]);
  assert.deepEqual(
    planPresentSplit(plan, ROOT_IDS),
    { prefix: 3, total: 5 },
    'peak alpha 0 is a no-op paint: existing zero-alpha heuristic sweeps it',
  );
});

test('m1248 gradient without a stops list falls back to the packed first alpha', () => {
  // Stub/synthetic gradient items carry only color + packed alpha (no
  // `gradient` field): behavior must be byte-identical to the legacy read.
  const stubVeil = {
    nodeId: 304, role: 'gradient', label: 'stub-veil', rect: VP, color: [0, 0, 0, 0.5], _a: 0.5,
  };
  const plan = planWith([
    bodyBg(1, 'body-bg'),
    bodyBg(2, 'html-bg'),
    stubVeil,
    screenFade(),
    glyph(),
  ]);
  assert.deepEqual(
    planPresentSplit(plan, ROOT_IDS),
    { prefix: 2, total: 5 },
    'stops-less translucent gradient stops the sweep via packed alpha',
  );

  const stubClear = {
    nodeId: 305, role: 'gradient', label: 'stub-clear', rect: VP, color: [0, 0, 0, 0], _a: 0,
  };
  const clearPlan = planWith([
    bodyBg(1, 'body-bg'),
    bodyBg(2, 'html-bg'),
    stubClear,
    screenFade(),
    glyph(),
  ]);
  assert.deepEqual(
    planPresentSplit(clearPlan, ROOT_IDS),
    { prefix: 3, total: 5 },
    'stops-less zero-alpha gradient still sweeps (legacy fallback)',
  );
});

test('m1248 non-gradient veil behavior is unchanged (crossy 0.08 / clash opaque shapes)', () => {
  // Crossy shape: role=background propagated paints + a stops-less
  // translucent gradient vignette (packed 0.08). Prefix stays 2.
  const crossy = planWith([
    bodyBg(1, 'body-bg'),
    bodyBg(2, 'html-bg'),
    { nodeId: 1013, role: 'gradient', label: 'vignette', rect: VP, color: [1, 1, 1, 0.08], _a: 0.08 },
    { nodeId: 1458, role: 'glyph', label: 'text', rect: [10, 10, 40, 20], color: [1, 1, 1, 1], _a: 1 },
  ]);
  assert.deepEqual(planPresentSplit(crossy, ROOT_IDS), { prefix: 2, total: 4 });

  // Clash shape: opaque propagated background (#06090e) then a
  // translucent role=background veil — background items never take the
  // gradient path, so the veil still stops the sweep.
  const clash = planWith([
    { nodeId: 1, role: 'background', label: 'arena-bg', rect: VP, color: [6 / 255, 9 / 255, 14 / 255, 1], _a: 1 },
    { nodeId: 2, role: 'background', label: 'html-bg', rect: VP, color: [6 / 255, 9 / 255, 14 / 255, 1], _a: 1 },
    { nodeId: 500, role: 'background', label: 'veil', rect: VP, color: [0, 0, 0, 0.45], _a: 0.45 },
    glyph(),
  ]);
  assert.deepEqual(planPresentSplit(clash, ROOT_IDS), { prefix: 2, total: 4 });

  // A non-gradient item carrying a `gradient` field must NOT be re-read
  // through the stops path: opaque background + gradient-looking field
  // still sweeps on its packed alpha (byte-identical non-gradient logic).
  const bgWithGradientField = {
    nodeId: 501,
    role: 'background',
    label: 'bg-with-gradient-field',
    rect: VP,
    color: [0, 0, 0, 1],
    opacity: 1,
    gradient: { kind: 'linear', stops: [{ offset: 0, color: [0, 0, 0, 0.5] }] },
    _a: 1,
  };
  const bgPlan = planWith([
    bodyBg(1, 'body-bg'),
    bodyBg(2, 'html-bg'),
    bgWithGradientField,
    glyph(),
  ]);
  assert.deepEqual(
    planPresentSplit(bgPlan, ROOT_IDS),
    { prefix: 3, total: 4 },
    'non-gradient items keep the packed-alpha read exactly',
  );
});

test('m1248 evidence path: foreign root ids still split before the flippy vignette', () => {
  // M907 paint-evidence arm: boot ids do not match the plan's roots, so
  // the split is derived from paint evidence and the M1248 peak read
  // must stop the evidence run at the vignette veil.
  const plan = planWith([
    bodyBg(945, 'body-bg'),
    bodyBg(947, 'html-bg'),
    vignette(),
    grain(),
    screenFade(),
    glyph(),
  ]);
  assert.equal(rootBackgroundPrefixCount(plan.items, ROOT_IDS), 0, 'foreign ids miss the id prefix');
  assert.equal(
    rootProppedBackgroundPrefixCount(plan.items, plan.instances),
    2,
    'evidence run stops at the peak-translucent vignette',
  );
  assert.deepEqual(planPresentSplit(plan, ROOT_IDS), { prefix: 2, total: 6 });
});
