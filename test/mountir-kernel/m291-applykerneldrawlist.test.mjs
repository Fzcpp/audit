// M291: applyKernelDrawList cold-path optimization must keep the packed pool
// bytes, logical boxes, slot/count/drawItem semantics and dirty-upload ranges
// identical to the pre-optimization path. Pins: (1) scalar fast writers are
// byte-identical to the exported pack* builders for fill/ring/gradient, to
// the original object writer for glyphs (no exported packGlyphInstance; the
// fallback path and the inline expected layout pin the 52 floats instead),
// and to the original object writers on non-scalar shapes, (2) the flat
// per-component grouping preserves slot order even for interleaved drawItems,
// (3) the direct dirty-range scan expands differing runs to 16-byte vec4
// blocks and coalesces them inline exactly like the old mergeDirtyRanges
// path — raw queue entries compared item-for-item, including grow/shrink/
// equal and randomized cases, (4) cold + warm mounts and repeated direct
// applies keep pool/box hashes and stay kernel-clean.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { createFullSceneBundle, buildDeckShellInstances, buildDeckCardInstances, buildHudInstances } from '../../prototypes/mountir/presets.mjs';
import {
  V_FLOATS,
  V_STRIDE,
  V_OFFSETS,
  IDENTITY_LINEAR,
  packFillInstance,
  packRingInstance,
  packGradientInstance,
} from '../../prototypes/mountir/batch/instance-layout.mjs';
import { mergeDirtyRanges } from '../../src/ir/slots.mjs';
import { computeGlyphQuadSnap } from '../../prototypes/mountir/draw-plan.mjs';
import { readOwnKernelWasm } from './helpers.mjs';

function syntheticProvider() {
  return createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });
}

async function makePage() {
  const page = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnKernelWasm(), textProvider: syntheticProvider() });
  await page.ready;
  return page;
}

function fullSceneInstances() {
  return [...buildDeckShellInstances(), ...buildDeckCardInstances({ count: 22 }), ...buildHudInstances({ handCount: 5 })];
}

function poolHash(plan) {
  const used = plan.pool.slotCount * V_STRIDE;
  return crypto.createHash('sha256').update(Buffer.from(plan.pool.slotF32.buffer, plan.pool.slotF32.byteOffset, used)).digest('hex');
}

function boxHash(plan) {
  return crypto.createHash('sha256').update(JSON.stringify(plan.getLogicalBoxes())).digest('hex');
}

const TRANS_FLOAT = V_OFFSETS.MAT_T_OPACITY_PRIM / 4;
const OPACITY_FLOAT = TRANS_FLOAT + 2;
const COLOR_FLOAT = V_OFFSETS.COLOR / 4;
const HOLE_FLOAT = V_OFFSETS.HOLE_COV_PARAM / 4;
const AUX0_FLOAT = V_OFFSETS.AUX0 / 4;

const GLYPH_PRIM = 5;

// Inline expected glyph layout, mirroring writeGlyphInstanceAt: the quad
// rect written verbatim, identity linear (only [0] and [3] are 1), opacity,
// prim 5, the four color floats, hole=[0,0,1,0] and aux0=glyphIndex; every
// other float stays 0. There is no exported packGlyphInstance, so the test
// pins the fast writer against this layout AND against the fallback object
// writer (forced via a non-Array color) below.
function expectedGlyphFloats(rect, color, opacity, glyphIndex) {
  const expected = new Float32Array(V_FLOATS);
  expected[0] = rect[0];
  expected[1] = rect[1];
  expected[2] = rect[2];
  expected[3] = rect[3];
  expected[4] = IDENTITY_LINEAR[0];
  expected[5] = IDENTITY_LINEAR[1];
  expected[6] = IDENTITY_LINEAR[2];
  expected[7] = IDENTITY_LINEAR[3];
  expected[OPACITY_FLOAT] = opacity;
  expected[TRANS_FLOAT + 3] = GLYPH_PRIM;
  expected[COLOR_FLOAT] = color[0];
  expected[COLOR_FLOAT + 1] = color[1];
  expected[COLOR_FLOAT + 2] = color[2];
  expected[COLOR_FLOAT + 3] = color[3];
  expected[HOLE_FLOAT] = 0;
  expected[HOLE_FLOAT + 1] = 0;
  expected[HOLE_FLOAT + 2] = 1;
  expected[HOLE_FLOAT + 3] = 0;
  expected[AUX0_FLOAT] = glyphIndex;
  return expected;
}

// Independent reimplementation of the old closed-run scan + mergeDirtyRanges
// tail: differing floats form runs, each run expands to
// [floor(a/4)*16, ceil(b/4)*16), floats at/past the new count always differ,
// floats past the old count compare against 0; runs are then coalesced with
// the real mergeDirtyRanges exactly as the pre-optimization path did, and a
// still-open run at scanLimit is closed (the old open-scan dropped it).
function expectedRawDirtyRanges(prevF32, nextF32, oldSlotCount, newSlotCount) {
  const oldFloats = oldSlotCount * V_FLOATS;
  const newFloats = newSlotCount * V_FLOATS;
  const scanLimit = Math.max(oldSlotCount, newSlotCount) * V_FLOATS;
  const differs = (i) => {
    if (i >= newFloats) return true;
    const prev = i < oldFloats ? prevF32[i] : 0;
    return !Object.is(prev, nextF32[i]);
  };
  const intervals = [];
  let runStart = -1;
  for (let i = 0; i <= scanLimit; i += 1) {
    const d = i < scanLimit && differs(i);
    if (d && runStart < 0) runStart = i;
    if (!d && runStart >= 0) {
      const byteStart = Math.floor(runStart / 4) * 16;
      const byteEnd = Math.ceil(i / 4) * 16;
      if (byteEnd > byteStart) intervals.push([byteStart, byteEnd]);
      runStart = -1;
    }
  }
  return mergeDirtyRanges(intervals).map(([start, end]) => [start, end]);
}

function actualRawDirtyRanges(plan) {
  const out = [];
  for (let i = 0; i < plan.dirtyCount; i += 1) {
    out.push([plan.dirtyOffsets[i], plan.dirtyOffsets[i] + plan.dirtyLengths[i]]);
  }
  return out;
}

// Post-pack writers inside applyKernelDrawList rewrite the translation floats
// (_applyComponentTranslation), the opacity float (visibility bindings) and —
// for progress fills — the rect floats. assertPackedEquals skips all four
// trans-vec4 floats (tx/ty/opacity/prim) and pins only tx/ty/prim separately;
// opacity is intentionally not compared here because visibility bindings may
// have rewritten it after packing. Compare the remaining 48 floats against
// the pack* builders.
function assertPackedEquals(plan, comp, part, expected, label) {
  assert.equal(expected.length, V_FLOATS, `${label}: expected is ${V_FLOATS} floats`);
  const base = part.poolSlot * V_FLOATS;
  for (let f = 0; f < V_FLOATS; f += 1) {
    if (f >= TRANS_FLOAT && f <= TRANS_FLOAT + 3) continue;
    assert.equal(plan.pool.slotF32[base + f], expected[f], `${label}: float ${f} (slot ${part.poolSlot})`);
  }
  const tx = plan.pool.slotF32[base + TRANS_FLOAT];
  const ty = plan.pool.slotF32[base + TRANS_FLOAT + 1];
  assert.equal(tx, (comp.placement.x || 0) + (comp.placement.offsetX || 0), `${label}: tx from placement`);
  assert.equal(ty, (comp.placement.y || 0) + (comp.placement.offsetY || 0), `${label}: ty from placement`);
  assert.equal(plan.pool.slotF32[base + TRANS_FLOAT + 3], expected[TRANS_FLOAT + 3], `${label}: prim param unchanged`);
}

function assertSlotEquals(plan, slot, expected, label) {
  assert.equal(expected.length, V_FLOATS, `${label}: expected is ${V_FLOATS} floats`);
  for (let f = 0; f < V_FLOATS; f += 1) {
    assert.equal(plan.pool.slotF32[slot * V_FLOATS + f], expected[f], `${label}: float ${f} (slot ${slot})`);
  }
}

test('M291: scalar kernel writers are byte-identical to pack* across every kind', async () => {
  const page = await makePage();
  try {
    page.mountIR(createFullSceneBundle(), fullSceneInstances());
    const ctrl = page.ownKernelController;
    const plan = ctrl.drawPlan;
    const primOf = (slot) => {
      const base = slot * V_FLOATS;
      return plan.pool.slotF32[base + V_OFFSETS.MAT_T_OPACITY_PRIM / 4 + 3] % 256;
    };
    let checked = { fill: 0, ring: 0, gradient: 0, glyph: 0 };
    for (const comp of plan.components) {
      for (const [nodeId, parts] of comp.nodeParts) {
        for (const part of parts) {
          const node = part.node;
          const x0 = part.localRect[0];
          const y0 = part.localRect[1];
          const x1 = part.localRect[2];
          const y1 = part.localRect[3];
          const rectArg = [x0, y0, x1 - x0, y1 - y0];
          // Visibility bindings may rewrite opacity after packing; compare the
          // geometry/color/radii floats and keep opacity as the stored base.
          const baseOpacity = comp.baseOpacities[comp.poolSlots.indexOf(part.poolSlot)];
          if (part.kindLabel === 'glyph') {
            assert.equal(primOf(part.poolSlot), 5, `${comp.key}::${nodeId} glyph prim`);
            // Pin the 48 non-trans floats against the inline
            // writeGlyphInstanceAt layout via assertPackedEquals (tx/ty/prim
            // pinned separately there; opacity intentionally skipped because
            // visibility bindings may rewrite it after packing).
            const glyphIndex = part.quadIndex !== undefined && comp.nodeParts.get(nodeId)
              ? plan.pool.slotF32[part.poolSlot * V_FLOATS + AUX0_FLOAT]
              : part.glyphIndex;
            assertPackedEquals(plan, comp, part,
              expectedGlyphFloats(part.localRect, node.textColor, baseOpacity, glyphIndex),
              `${comp.key}::${nodeId} glyph`);
            checked.glyph += 1;
            continue;
          }
          if (part.kindLabel === 'ring') {
            assertPackedEquals(plan, comp, part, packRingInstance({
              rect: rectArg, radii: node.radii, color: node.color, insets: node.insets, opacity: baseOpacity,
            }), `${comp.key}::${nodeId} ring`);
            checked.ring += 1;
          } else if (part.kindLabel === 'gradient') {
            assertPackedEquals(plan, comp, part, packGradientInstance({
              rect: rectArg, radii: node.radii, paramRow: node.gradientRow, opacity: baseOpacity, color: node.color,
            }), `${comp.key}::${nodeId} gradient`);
            checked.gradient += 1;
          } else {
            const color = part.kindLabel === 'track' ? node.trackColor
              : part.kindLabel === 'fill' ? node.fillColor
                : part.kindLabel === 'prototypeTextBlock' ? node.textColor
                  : node.color;
            const packed = packFillInstance({
              rect: rectArg, radii: node.radii, color, opacity: baseOpacity, axisAligned: false,
            });
            if (part.kindLabel === 'fill') {
              // Progress-fill rect floats are rewritten from progressValues by
              // the progress rebind; pin them against computeProgressBox-free
              // observable state instead (stored localRect equals the rect).
              const base = part.poolSlot * V_FLOATS;
              assert.deepEqual(
                [plan.pool.slotF32[base], plan.pool.slotF32[base + 1], plan.pool.slotF32[base + 2], plan.pool.slotF32[base + 3]],
                [part.localRect[0], part.localRect[1], part.localRect[2], part.localRect[3]].map((v) => Math.fround(v)),
                `${comp.key}::${nodeId} fill rect`);
              assertPackedEquals(plan, comp, part, packed, `${comp.key}::${nodeId} fill`);
            } else {
              assertPackedEquals(plan, comp, part, packed, `${comp.key}::${nodeId} ${part.kindLabel}`);
            }
            checked.fill += 1;
          }
        }
      }
    }
    assert.ok(checked.fill > 0 && checked.ring > 0 && checked.gradient > 0 && checked.glyph > 0,
      `all kinds compared: ${JSON.stringify(checked)}`);
    assert.equal(plan.pool.slotCount, 333);
  } finally {
    try { page.ownKernelController?.dispose(); } catch {}
    try { page.dispose?.(); } catch {}
  }
});

test('M291: non-scalar shapes still route through the original writers (fallback teeth)', async () => {
  const page = await makePage();
  try {
    page.mountIR(createFullSceneBundle(), fullSceneInstances());
    const ctrl = page.ownKernelController;
    const plan = ctrl.drawPlan;
    const comp = plan.components.find((c) => c.key === 'hud');
    assert.ok(comp, 'hud component mounted');
    const node = comp.compiled.nodes.find((n) => n.kind === 'rect');
    assert.ok(node, 'hud has a rect node');
    // Snapshot current state so the fallback probe restores identical bytes.
    const savedNode = {
      radii: node.radii,
      color: node.color,
      insets: node.insets,
    };
    const savedSlots = comp.poolSlots.slice();
    const savedRects = comp.localRects.map((r) => r.slice());
    const savedParts = new Map(Array.from(comp.nodeParts.entries()).map(([k, v]) => [k, v.map((p) => ({ ...p }))]));
    const savedHash = poolHash(plan);
    try {
      // Array radii [4 corners] + object insets: not the scalar fast shape, so
      // applyKernelDrawList must fall back to writeRingInstanceAt/normalize*.
      node.radii = [3, [4, 5], 6, [7, 8]];
      node.insets = { left: 1, top: 2, right: 3, bottom: 4 };
      node.color = [0.11, 0.22, 0.33, 0.9];
      const rect = comp.localRects[comp.poolSlots.indexOf(savedSlots.find((s) => {
        const part = Array.from(comp.nodeParts.values()).flat().find((p) => p.poolSlot === s);
        return part && part.node === node && part.kindLabel === 'rect';
      }))];
      assert.ok(Array.isArray(rect), 'rect node local rect found');
      const items = [{
        compKey: comp.key,
        nodeId: node.id,
        node,
        kindLabel: 'ring',
        kind: 'ring',
        quadIndex: undefined,
        glyphIndex: undefined,
        active: undefined,
        localRect: rect.slice(),
        rect: rect.slice(),
        opacity: node.opacity,
        baseOpacity: node.opacity,
        kernelBox: rect.slice(),
      }];
      // Reference: the exported packer on the same non-scalar inputs.
      const expected = packRingInstance({
        rect: [rect[0], rect[1], rect[2] - rect[0], rect[3] - rect[1]],
        radii: node.radii,
        color: node.color,
        insets: node.insets,
        opacity: node.opacity,
      });
      plan.applyKernelDrawList(items, {});
      assertSlotEquals(plan, 0, expected, 'fallback ring matches packRingInstance');
      // P2-1 regression: the scalar writers must write the recomputed box edge
      // x0+(x1-x0), not x1. With x0=1 and x1=2**-100 the recomputed edge is 0
      // in float32 (old writer behaviour) while x1 itself is not.
      const extremeRect = [1, 0, 2 ** -100, 10];
      assert.equal(Math.fround(1 + ((2 ** -100) - 1)), 0, 'fixture: recomputed edge rounds to 0');
      assert.notEqual(Math.fround(2 ** -100), 0, 'fixture: raw x1 does not round to 0');
      const extreme = [{
        compKey: comp.key,
        nodeId: node.id,
        node,
        kindLabel: 'rect',
        kind: 'rect',
        quadIndex: undefined,
        glyphIndex: undefined,
        active: undefined,
        localRect: extremeRect.slice(),
        rect: extremeRect.slice(),
        opacity: node.opacity,
        baseOpacity: node.opacity,
        kernelBox: extremeRect.slice(),
      }];
      const nodeColor = node.color.slice();
      node.radii = 2;
      node.color = nodeColor;
      const expectedExtreme = packFillInstance({
        rect: [extremeRect[0], extremeRect[1], extremeRect[2] - extremeRect[0], extremeRect[3] - extremeRect[1]],
        radii: node.radii,
        color: nodeColor,
        opacity: node.opacity,
        axisAligned: false,
      });
      plan.applyKernelDrawList(extreme, {});
      assertSlotEquals(plan, 0, expectedExtreme, 'extreme rect writes recomputed box edge like packFillInstance');
      // Finite corners whose width overflows float64 to +Infinity must keep
      // the original writers' RangeError instead of silently writing
      // +/-Infinity into the pool. Scalar radii + Array color would take the
      // fast path without the width/height finite guard; forcing the
      // fallback (array radii) throws the same RangeError.
      const overflowRect = [-1e308, 0, 1e308, 10];
      assert.equal(Number.isFinite(overflowRect[0]), true, 'fixture: corner x0 finite');
      assert.equal(Number.isFinite(overflowRect[2]), true, 'fixture: corner x1 finite');
      assert.equal(Number.isFinite(overflowRect[2] - overflowRect[0]), false, 'fixture: width overflows float64');
      const overflowItems = (kindLabel) => [{
        compKey: comp.key,
        nodeId: node.id,
        node,
        kindLabel,
        kind: kindLabel,
        quadIndex: undefined,
        glyphIndex: undefined,
        active: undefined,
        localRect: overflowRect.slice(),
        rect: overflowRect.slice(),
        opacity: node.opacity,
        baseOpacity: node.opacity,
        kernelBox: overflowRect.slice(),
      }];
      const savedGradientRow = node.gradientRow;
      node.gradientRow = 0;
      try {
        for (const [kindLabel, fallbackRadii, applyFallback] of [
          ['rect', [2, 2, 2, 2], () => plan.applyKernelDrawList(overflowItems('rect'), {})],
          ['ring', [2, 2, 2, 2], () => plan.applyKernelDrawList(overflowItems('ring'), {})],
          ['gradient', [2, 2, 2, 2], () => plan.applyKernelDrawList(overflowItems('gradient'), {})],
        ]) {
          node.radii = 2;
          node.color = nodeColor;
          assert.throws(() => plan.applyKernelDrawList(overflowItems(kindLabel), {}), RangeError,
            `overflow ${kindLabel}: scalar fast path keeps RangeError`);
          node.radii = fallbackRadii;
          assert.throws(applyFallback, /rect\[2\]/, `overflow ${kindLabel}: fallback throws rect[2] RangeError`);
          node.radii = 2;
        }
      } finally {
        node.gradientRow = savedGradientRow;
      }
      // Invalid radii on the fallback path still throws (old validation kept).
      node.radii = 'not-a-radii';
      assert.throws(() => plan.applyKernelDrawList(items, {}), TypeError, 'invalid radii still throws');
      // Glyph fallback: a non-Array color forces writeKernelGlyphScalar to
      // bail out, so the glyph must come from the original
      // writeGlyphInstanceAt. Pin slot 0 floats against the inline expected
      // layout, rect written verbatim (no recomputed box edge for glyphs).
      const glyphNode = comp.compiled.nodes.find((n) => n.kind === 'text' && !n.prototypeTextBlock);
      assert.ok(glyphNode, 'hud has a plain text node');
      const glyphRect = [3, 4, 30, 21];
      // M315: applyKernelDrawList snaps glyph items to the integer-CSS text
      // baseline (computeGlyphQuadSnap): integer startY, fractional quadH.
      const snapGlyphRect = (rect, node) => {
        const gm = plan.glyphMetrics;
        const designQuadH = Math.round(gm.cellH * (node.fontSize / gm.fontSize));
        const snap = computeGlyphQuadSnap({
          designStartY: Math.round(rect[1]),
          fontSize: node.fontSize,
          designQuadH,
          glyphMetrics: gm,
        });
        return [rect[0], snap.startY, rect[2], Math.fround(snap.startY + snap.quadH)];
      };
      const glyphColor = new Float32Array([0.2, 0.4, 0.6, 0.8]);
      const glyphItems = [{
        compKey: comp.key,
        nodeId: glyphNode.id,
        node: glyphNode,
        kindLabel: 'glyph',
        kind: 'glyph',
        quadIndex: 0,
        glyphIndex: 7,
        active: true,
        localRect: glyphRect.slice(),
        rect: glyphRect.slice(),
        opacity: 0.75,
        baseOpacity: 0.75,
        kernelBox: glyphRect.slice(),
      }];
      const savedTextColor = glyphNode.textColor;
      // The text rebind inside applyKernelDrawList rewrites AUX0 from the
      // component's stored text value; stash that entry so the glyph writer's
      // aux0 survives the apply and can be pinned directly.
      const glyphSlotDef = comp.compiled.slots.find((s) => s.type === 'text' && s.nodeId === glyphNode.id);
      const savedTextValue = glyphSlotDef ? comp.textValues.get(glyphSlotDef.name) : undefined;
      if (glyphSlotDef) comp.textValues.delete(glyphSlotDef.name);
      glyphNode.textColor = glyphColor;
      try {
        plan.applyKernelDrawList(glyphItems, {});
        const expectedGlyph = expectedGlyphFloats(snapGlyphRect(glyphRect, glyphNode), glyphColor, 0.75, 7);
        // applyKernelDrawList rewrites the translation floats from the
        // component placement (hud sits at the origin); compare the rest.
        const base = 0;
        for (let f = 0; f < V_FLOATS; f += 1) {
          if (f === TRANS_FLOAT || f === TRANS_FLOAT + 1) continue;
          assert.equal(plan.pool.slotF32[base + f], expectedGlyph[f], `glyph fallback float ${f}`);
        }
        assert.equal(plan.pool.slotF32[base], 3, 'glyph rect x0 verbatim');
        assert.equal(plan.pool.slotF32[base + 2], 30, 'glyph rect x1 verbatim (no recomputed edge)');
      } finally {
        glyphNode.textColor = savedTextColor;
        if (glyphSlotDef && savedTextValue !== undefined) comp.textValues.set(glyphSlotDef.name, savedTextValue);
      }
      // Scalar glyph aux0 pin: Array color + scalar glyph path. Without
      // stashing the stored text value the text rebind would overwrite aux0
      // from textValues, so delete that entry first (same technique as the
      // fallback probe above) and pin aux0 === glyphIndex independently
      // instead of reading the pool back into the expectation.
      const scalarGlyphColor = [0.25, 0.5, 0.75, 1];
      const scalarGlyphNode = comp.compiled.nodes.find((n) => n.kind === 'text' && !n.prototypeTextBlock);
      assert.ok(scalarGlyphNode, 'hud has a plain text node for scalar glyph pin');
      const scalarGlyphSlotDef = comp.compiled.slots.find((s) => s.type === 'text' && s.nodeId === scalarGlyphNode.id);
      const savedScalarTextValue = scalarGlyphSlotDef ? comp.textValues.get(scalarGlyphSlotDef.name) : undefined;
      if (scalarGlyphSlotDef) comp.textValues.delete(scalarGlyphSlotDef.name);
      const savedScalarTextColor = scalarGlyphNode.textColor;
      const scalarGlyphItems = [{
        compKey: comp.key,
        nodeId: scalarGlyphNode.id,
        node: scalarGlyphNode,
        kindLabel: 'glyph',
        kind: 'glyph',
        quadIndex: 1,
        glyphIndex: 11,
        active: true,
        localRect: [5, 6, 35, 24],
        rect: [5, 6, 35, 24],
        opacity: 0.6,
        baseOpacity: 0.6,
        kernelBox: [5, 6, 35, 24],
      }];
      scalarGlyphNode.textColor = scalarGlyphColor;
      try {
        plan.applyKernelDrawList(scalarGlyphItems, {});
        const expectedScalarGlyph = expectedGlyphFloats(snapGlyphRect([5, 6, 35, 24], scalarGlyphNode), scalarGlyphColor, 0.6, 11);
        for (let f = 0; f < V_FLOATS; f += 1) {
          if (f === TRANS_FLOAT || f === TRANS_FLOAT + 1) continue;
          assert.equal(plan.pool.slotF32[f], expectedScalarGlyph[f], `scalar glyph float ${f}`);
        }
        assert.equal(plan.pool.slotF32[AUX0_FLOAT], 11, 'scalar glyph aux0 === glyphIndex (independent pin)');
      } finally {
        scalarGlyphNode.textColor = savedScalarTextColor;
        if (scalarGlyphSlotDef && savedScalarTextValue !== undefined) comp.textValues.set(scalarGlyphSlotDef.name, savedScalarTextValue);
      }
    } finally {
      node.radii = savedNode.radii;
      node.color = savedNode.color;
      node.insets = savedNode.insets;
      comp.poolSlots = savedSlots;
      comp.localRects = savedRects;
      comp.baseOpacities = comp.baseOpacities;
      comp.nodeParts = savedParts;
    }
    // Restore the real scene bytes via a full re-sync and prove identity.
    ctrl._syncPoolFromKernel(ctrl.lastKernelResult, { fullUpload: true });
    assert.equal(poolHash(plan), savedHash, 'pool bytes restored after fallback probe');
  } finally {
    try { page.ownKernelController?.dispose(); } catch {}
    try { page.dispose?.(); } catch {}
  }
});

test('M291: grouped, interleaved and reversed drawItems pack identical slots in component order', async () => {
  const page = await makePage();
  try {
    page.mountIR(createFullSceneBundle(), fullSceneInstances());
    const ctrl = page.ownKernelController;
    const plan = ctrl.drawPlan;
    const coldHash = poolHash(plan);
    const coldBoxHash = boxHash(plan);
    let captured = null;
    const origApply = plan.applyKernelDrawList.bind(plan);
    plan.applyKernelDrawList = (items, opts) => { captured = items; return origApply(items, opts); };
    try {
      ctrl._syncPoolFromKernel(ctrl.lastKernelResult, { fullUpload: true });
    } finally {
      plan.applyKernelDrawList = origApply;
    }
    assert.ok(Array.isArray(captured) && captured.length === 333, 'captured 333 drawItems');
    assert.equal(poolHash(plan), coldHash);
    assert.equal(boxHash(plan), coldBoxHash);

    // Component-block rotation: move the first component's items to the end.
    // Grouping must still pack component-major slot order byte-identical.
    const firstKey = captured[0].compKey;
    const rotated = [...captured.filter((it) => it.compKey !== firstKey), ...captured.filter((it) => it.compKey === firstKey)];
    assert.notEqual(rotated[0].compKey, firstKey, 'rotation actually reorders components');
    plan.applyKernelDrawList(rotated, { fullUpload: true });
    assert.equal(poolHash(plan), coldHash, 'rotated items pack byte-identical pool');
    assert.equal(boxHash(plan), coldBoxHash, 'rotated items keep logical boxes');
    assert.equal(plan.pool.slotCount, 333);

    // Round-robin interleave that preserves each component's relative item
    // order (stable bucket order): grouping must restore the same packing.
    const buckets = new Map();
    for (const it of captured) {
      if (!buckets.has(it.compKey)) buckets.set(it.compKey, []);
      buckets.get(it.compKey).push(it);
    }
    const bucketLists = [...buckets.values()];
    const interleaved = [];
    for (let round = 0; ; round += 1) {
      let added = false;
      for (const list of bucketLists) {
        if (round < list.length) { interleaved.push(list[round]); added = true; }
      }
      if (!added) break;
    }
    assert.equal(interleaved.length, captured.length);
    assert.notEqual(interleaved[1].compKey, captured[1].compKey, 'interleave actually mixes components');
    plan.applyKernelDrawList(interleaved, { fullUpload: true });
    assert.equal(poolHash(plan), coldHash, 'interleaved items pack byte-identical pool');
    assert.equal(boxHash(plan), coldBoxHash, 'interleaved items keep logical boxes');

    // Warm mounts stay byte-identical and kernel-clean.
    const bundle = createFullSceneBundle();
    const instances = fullSceneInstances();
    for (let i = 0; i < 2; i += 1) {
      page.mountIR(bundle, instances);
      assert.equal(poolHash(plan), coldHash, `warm mount ${i} pool bytes identical`);
      assert.equal(boxHash(plan), coldBoxHash, `warm mount ${i} boxes identical`);
      assert.equal(ctrl.computeKernelBoxReport().ok, true, `warm mount ${i} kernel-clean`);
    }
  } finally {
    try { page.ownKernelController?.dispose(); } catch {}
    try { page.dispose?.(); } catch {}
  }
});

function expandedDirtyRanges(plan) {
  // Expand the queued dirty byte ranges to the set of vec4 block starts, for
  // the shrunk-tail coverage check (the exact raw-list comparison below is
  // the primary pin).
  const blocks = new Set();
  for (let i = 0; i < plan.dirtyCount; i += 1) {
    const start = plan.dirtyOffsets[i];
    const end = start + plan.dirtyLengths[i];
    for (let b = start; b < end; b += 16) blocks.add(b);
  }
  return blocks;
}

test('M291: raw dirty queue matches the old closed-run + mergeDirtyRanges list exactly', async () => {
  const page = await makePage();
  try {
    page.mountIR(createFullSceneBundle(), fullSceneInstances());
    const ctrl = page.ownKernelController;
    const plan = ctrl.drawPlan;
    let captured = null;
    const origApply = plan.applyKernelDrawList.bind(plan);
    plan.applyKernelDrawList = (items, opts) => { captured = items; return origApply(items, opts); };
    try {
      ctrl._syncPoolFromKernel(ctrl.lastKernelResult, { fullUpload: true });
    } finally {
      plan.applyKernelDrawList = origApply;
    }
    assert.ok(Array.isArray(captured) && captured.length === 333);

    const checkApply = (items, label) => {
      const prevF32 = plan.pool.slotF32.slice();
      const prevCount = plan.pool.slotCount;
      plan.applyKernelDrawList(items, {});
      // Raw queue entries must match the old closed-run + mergeDirtyRanges
      // list item-for-item (counts included) — this pins dirtyCount and the
      // lastPoolDirtyByteRanges shape, not just the deduplicated block set.
      assert.deepEqual(actualRawDirtyRanges(plan),
        expectedRawDirtyRanges(prevF32, plan.pool.slotF32, prevCount, plan.pool.slotCount),
        `${label}: raw dirty ranges equal old merged list`);
      return plan.pool.slotCount;
    };

    // Equal-size re-apply (identical items): previous pool equals next pool,
    // so the expected dirty set is empty.
    const countAfterEqual = checkApply(captured, 'equal re-apply');
    assert.equal(countAfterEqual, 333);
    assert.equal(plan.dirtyCount, 0, 'identical re-apply queues no dirty ranges');

    // Grow: shift every rect by a tiny epsilon so many floats differ, and add
    // one extra glyph item to a text node (slot count grows by 1).
    const grown = captured.map((it) => ({
      ...it,
      localRect: [it.localRect[0] + 0.5, it.localRect[1], it.localRect[2] + 0.5, it.localRect[3]],
    }));
    const extraItem = { ...grown[0], localRect: grown[0].localRect.slice() };
    const grownCount = checkApply([...grown, extraItem], 'grow re-apply');
    assert.equal(grownCount, 334);
    assert.ok(plan.dirtyCount > 0, 'grown re-apply queues dirty ranges past the old count');

    // Shrink: drop the last component's items entirely (count from `grown`,
    // which carries the extra appended item under the first component).
    const lastCompKey = captured[captured.length - 1].compKey;
    const shrunk = grown.filter((it) => it.compKey !== lastCompKey);
    const shrunkCount = checkApply(shrunk, 'shrink re-apply');
    const dropped = grown.filter((it) => it.compKey === lastCompKey).length;
    // `grown` dropped the extra appended item (it belongs to the first
    // component, not the dropped last one), so the previous count is 334
    // but the shrunk list holds 333 - dropped items.
    assert.equal(shrunkCount, 333 - dropped);
    // The shrunk tail (floats at/past the new count) must be fully dirty:
    // every vec4 block from the new count onward is queued, merged or not.
    const tailBlocks = expandedDirtyRanges(plan);
    const firstTailByte = shrunkCount * V_STRIDE;
    for (let b = firstTailByte; b < 334 * V_STRIDE; b += 16) {
      assert.ok(tailBlocks.has(b), `shrunk tail block ${b} queued dirty`);
    }
    // flushUploads coalesces the queued tail into the expected ranges.
    const ranges = plan.flushUploads();
    assert.ok(ranges.length >= 1, 'flush returns ranges after shrink');
    const covered = ranges.reduce((n, r) => n + r.byteLength, 0);
    assert.ok(covered >= (333 - shrunkCount) * V_STRIDE, 'flush covers the shrunk tail bytes');

    // Same-block coalescing pin: two differing runs inside one 16-byte vec4
    // block must queue a single raw entry, exactly like mergeDirtyRanges.
    // (Without the inline coalesce this queued [[0,16],[0,16]].)
    const oneItem = [{
      ...captured[0],
      localRect: [0, 0, 10, 10],
      rect: [0, 0, 10, 10],
      kernelBox: [0, 0, 10, 10],
    }];
    // Seed slot 0 with a known pool, then mutate floats 0 and 2 only. The
    // expected-baseline prev snapshot is the mutated pool the next apply
    // actually diffs against.
    plan.applyKernelDrawList(oneItem, {});
    const mutated = plan.pool.slotF32.slice();
    mutated[0] += 1;
    mutated[2] += 1;
    plan.pool.slotF32.set(mutated);
    const prevForBaseline = plan.pool.slotF32.slice();
    const beforeSeededCount = plan.pool.slotCount;
    plan.applyKernelDrawList(oneItem, {});
    assert.deepEqual(actualRawDirtyRanges(plan), [[0, 16]], 'same-block runs coalesce into one raw entry');
    assert.deepEqual(actualRawDirtyRanges(plan),
      expectedRawDirtyRanges(prevForBaseline, plan.pool.slotF32, beforeSeededCount, plan.pool.slotCount),
      'same-block pin matches closed-run + mergeDirtyRanges baseline');

    // Randomized grow/shrink/equal cases: mutate the captured items' rects
    // (and randomly drop/duplicate trailing items) and pin the raw queue
    // against the independent closed-run + mergeDirtyRanges baseline.
    let seed = 0x5eed1234;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x80000000;
    };
    for (let iter = 0; iter < 12; iter += 1) {
      const mode = iter % 3;
      const items = captured.map((it) => {
        const shift = rand() < 0.5 ? 0 : (rand() - 0.5) * 2;
        return {
          ...it,
          localRect: [it.localRect[0] + shift, it.localRect[1], it.localRect[2] + shift, it.localRect[3]],
        };
      });
      let useItems = items;
      if (mode === 1) useItems = items.slice(0, Math.max(1, items.length - 1 - Math.floor(rand() * 40)));
      else if (mode === 2) useItems = [...items, { ...items[0], localRect: items[0].localRect.slice() }];
      const prevF32 = plan.pool.slotF32.slice();
      const prevCount = plan.pool.slotCount;
      plan.applyKernelDrawList(useItems, {});
      assert.deepEqual(actualRawDirtyRanges(plan),
        expectedRawDirtyRanges(prevF32, plan.pool.slotF32, prevCount, plan.pool.slotCount),
        `random ${mode === 0 ? 'same-length (item count unchanged; rects may still shift)' : mode === 1 ? 'shrink' : 'grow'} case ${iter}: raw dirty list equals baseline`);
    }
  } finally {
    try { page.ownKernelController?.dispose(); } catch {}
    try { page.dispose?.(); } catch {}
  }
});
