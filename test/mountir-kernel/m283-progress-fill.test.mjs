import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createFontShaperTextProvider, createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { createFullSceneBundle, buildDeckShellInstances, buildDeckCardInstances, buildHudInstances } from '../../prototypes/mountir/presets.mjs';
import { V_FLOATS, V_OFFSETS } from '../../prototypes/mountir/batch/instance-layout.mjs';
import { findSystemFontPath, readFontShaperWasm, readOwnKernelWasm } from './helpers.mjs';

const COLOR_FLOAT = V_OFFSETS.COLOR / 4;

async function makeTextProvider() {
  const sysFont = findSystemFontPath();
  if (sysFont) {
    return createFontShaperTextProvider({
      fontBytes: fs.readFileSync(sysFont),
      fontShaperWasmBytes: readFontShaperWasm(),
      fontSizePx: 24,
    });
  }
  return createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });
}

function progressInstances(drawPlan) {
  const out = [];
  for (const comp of drawPlan.components) {
    for (const [nodeId, parts] of comp.nodeParts) {
      for (const part of parts) {
        if (part.kindLabel !== 'track' && part.kindLabel !== 'fill') continue;
        const base = part.poolSlot * V_FLOATS;
        const color = [...drawPlan.pool.slotF32.subarray(base + COLOR_FLOAT, base + COLOR_FLOAT + 4)];
        const rect = [...drawPlan.pool.slotF32.subarray(base, base + 4)];
        const expectedColor = part.kindLabel === 'track' ? part.node.trackColor : part.node.fillColor;
        out.push({ componentKey: comp.key, nodeId, kindLabel: part.kindLabel, color, expectedColor, rect, poolSlot: part.poolSlot });
      }
    }
  }
  return out;
}

function assertColorMatches(actual, expected, label) {
  assert.equal(actual.length, 4, `${label}: color must have 4 channels`);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) < 1e-6,
      `${label}: channel ${i} expected ${expected[i]}, got ${actual[i]}`,
    );
  }
}

test('M283 own-rust progress track/fill instances carry trackColor/fillColor (not node.color), matching prototype', async () => {
  const tp = await makeTextProvider();
  const instances = [...buildDeckShellInstances(), ...buildDeckCardInstances({ count: 3 }), ...buildHudInstances({ handCount: 5 })];

  const proto = createMountIRPageApi({ kernelMode: 'prototype', textProvider: tp });
  await proto.ready;
  proto.mountIR(createFullSceneBundle(), instances);
  const protoProgress = progressInstances(proto.drawPlan);
  assert.ok(protoProgress.length >= 8, `prototype must expose progress parts (got ${protoProgress.length})`);
  for (const p of protoProgress) assertColorMatches(p.color, p.expectedColor, `prototype ${p.componentKey}:${p.nodeId}:${p.kindLabel}`);

  const own = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnKernelWasm(), textProvider: tp });
  await own.ready;
  own.mountIR(createFullSceneBundle(), instances);
  const ownProgress = progressInstances(own.drawPlan);
  assert.equal(ownProgress.length, protoProgress.length, 'own-rust and prototype must produce the same number of progress instances');

  for (const p of ownProgress) {
    assertColorMatches(p.color, p.expectedColor, `own-rust ${p.componentKey}:${p.nodeId}:${p.kindLabel}`);
    const match = protoProgress.find(
      (q) => q.componentKey === p.componentKey && q.nodeId === p.nodeId && q.kindLabel === p.kindLabel,
    );
    assert.ok(match, `prototype counterpart exists for ${p.componentKey}:${p.nodeId}:${p.kindLabel}`);
    for (let i = 0; i < 4; i += 1) {
      assert.ok(
        Math.abs(p.color[i] - match.color[i]) < 1e-6,
        `own-rust ${p.componentKey}:${p.nodeId}:${p.kindLabel} channel ${i} must equal prototype (${match.color[i]}), got ${p.color[i]}`,
      );
    }
  }

  const fills = ownProgress.filter((p) => p.kindLabel === 'fill');
  assert.ok(fills.length >= 4, `fill instances present (got ${fills.length})`);
  for (const f of fills) {
    assert.ok(f.rect[2] > f.rect[0], `${f.componentKey}:${f.nodeId}:fill must have positive width (got ${f.rect})`);
    assert.ok(f.rect[3] > f.rect[1], `${f.componentKey}:${f.nodeId}:fill must have positive height (got ${f.rect})`);
  }

  const hudFillBefore = ownProgress.find((p) => p.componentKey === 'hud' && p.nodeId === 'elixirBar' && p.kindLabel === 'fill');
  assert.ok(hudFillBefore, 'hud elixirBar fill exists');
  const upd = own.updateSlot('hud', 'elixirProgress', 0.8);
  assert.equal(upd.tier, 1);
  const after = progressInstances(own.drawPlan).find(
    (p) => p.componentKey === 'hud' && p.nodeId === 'elixirBar' && p.kindLabel === 'fill',
  );
  assertColorMatches(after.color, after.expectedColor, 'own-rust hud fill after progress update');
  assert.ok(after.rect[2] > hudFillBefore.rect[2], 'fill width grows with progress value');

  proto.dispose();
  own.dispose();
});
