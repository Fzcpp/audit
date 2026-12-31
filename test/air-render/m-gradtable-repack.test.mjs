// M970 regression: _repackLegacyPlanItems must never swap the plan
// gradTable for a partial builder table. Pre-interned LINEAR_GRAD items
// (sheep-sheep .menu-card stopBase=2, level cards stopBase=4, primary
// button stopBase=6) keep their stopBase byte-identical and keep
// sampling the plan stops; glyph textGradient stops intern APPEND-only
// after the seeded plan prefix. See M957 report root cause §4.2.
import test from 'node:test';
import assert from 'node:assert/strict';

import { packRenderPlan } from '../../src/air-runtime/render-plan-pack.mjs';
import {
  GradientTableBuilder,
  createInstanceFields,
  writeInstanceWithTextShadow,
} from '../../src/air-render/batch.mjs';
import { WebGL2InstancedRenderer } from '../../src/air-render/renderer.mjs';
import { createMockGL2 } from './mock-gl.mjs';
import { CONIC_GRAD_KIND, GRADIENT_TABLE_LAYOUT, INSTANCE_FLAGS } from '../../src/air-render/shaders.mjs';
import {
  INSTANCE_ATTRIBS,
  INSTANCE_STRIDE_FLOATS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';

const OFF = Object.fromEntries(INSTANCE_ATTRIBS.map((a) => [a.name, a.offsetFloats]));
const FLOATS_PER_STOP = GRADIENT_TABLE_LAYOUT.FLOATS_PER_STOP;

const VIGNETTE_STOPS = [
  { offset: 0, color: [0, 0, 0, 0] },
  { offset: 1, color: [0, 0, 0, 0.34] },
];
const CARD_STOPS = [
  { offset: 0, color: [20 / 255, 42 / 255, 36 / 255, 0.92] },
  { offset: 1, color: [11 / 255, 26 / 255, 23 / 255, 0.9] },
];
const LEVEL_STOPS = [
  { offset: 0, color: [1, 1, 1, 0.07] },
  { offset: 1, color: [1, 1, 1, 0.025] },
];
const PRIMARY_STOPS = [
  { offset: 0, color: [233 / 255, 1, 190 / 255, 1] },
  { offset: 0.52, color: [166 / 255, 225 / 255, 92 / 255, 1] },
  { offset: 1, color: [121 / 255, 197 / 255, 61 / 255, 1] },
];
const LOGO_GRADIENT = {
  kind: 'linear',
  angle: 180,
  stops: [
    { offset: 0, color: [1, 1, 1, 1] },
    { offset: 0.55, color: [217 / 255, 236 / 255, 207 / 255, 1] },
    { offset: 1, color: [166 / 255, 225 / 255, 92 / 255, 1] },
  ],
};

function buildSheepPlan() {
  const gt = new GradientTableBuilder();
  gt.reset();
  const vignette = { stopBase: gt.addStops(VIGNETTE_STOPS), stopCount: VIGNETTE_STOPS.length };
  const card = { stopBase: gt.addStops(CARD_STOPS), stopCount: CARD_STOPS.length };
  const level = { stopBase: gt.addStops(LEVEL_STOPS), stopCount: LEVEL_STOPS.length };
  const primary = { stopBase: gt.addStops(PRIMARY_STOPS), stopCount: PRIMARY_STOPS.length };
  const planTable = gt.build();
  assert.equal(planTable.stopCount, 9);
  assert.deepEqual([vignette.stopBase, card.stopBase, level.stopBase, primary.stopBase], [0, 2, 4, 6]);
  const items = [
    { kind: RENDER_KIND.BOX, role: 'background', nodeId: 1, rect: [0, 0, 1000, 900], extra: [0, 0, 0, 0], color: [0.043, 0.094, 0.082, 1], borderColor: [0, 0, 0, 0], borderWidth: 0, opacity: 1 },
    { kind: RENDER_KIND.LINEAR_GRAD, role: 'gradient', nodeId: 2, rect: [110, 230, 780, 440], extra: [160, card.stopBase, card.stopCount, 0], color: CARD_STOPS[0].color.slice(), gradient: { kind: 'linear', angle: 160, stopBase: card.stopBase, stopCount: card.stopCount, stops: CARD_STOPS }, borderColor: [0, 0, 0, 0], borderWidth: 0, opacity: 1 },
    { kind: RENDER_KIND.LINEAR_GRAD, role: 'gradient', nodeId: 5, rect: [325, 430, 170, 91], extra: [170, level.stopBase, level.stopCount, 0], color: LEVEL_STOPS[0].color.slice(), gradient: { kind: 'linear', angle: 170, stopBase: level.stopBase, stopCount: level.stopCount, stops: LEVEL_STOPS }, borderColor: [0, 0, 0, 0], borderWidth: 0, opacity: 1 },
    { kind: RENDER_KIND.LINEAR_GRAD, role: 'gradient', nodeId: 6, rect: [317, 541, 131, 50], extra: [160, primary.stopBase, primary.stopCount, 0], color: PRIMARY_STOPS[0].color.slice(), gradient: { kind: 'linear', angle: 160, stopBase: primary.stopBase, stopCount: primary.stopCount, stops: PRIMARY_STOPS }, borderColor: [0, 0, 0, 0], borderWidth: 0, opacity: 1 },
    { kind: RENDER_KIND.GLYPH, role: 'glyph', nodeId: 3, rect: [350, 290, 50, 50], extra: [0, 0, 0, 0], color: [1, 1, 1, 0], borderColor: [0, 0, 0, 0], borderWidth: 0, opacity: 1, textGradient: LOGO_GRADIENT },
    { kind: RENDER_KIND.GLYPH, role: 'glyph', nodeId: 7, rect: [400, 290, 50, 50], extra: [0, 0, 0, 0], color: [1, 1, 1, 0], borderColor: [0, 0, 0, 0], borderWidth: 0, opacity: 1, textGradient: LOGO_GRADIENT },
  ];
  return { gt, planTable, items, placements: { vignette, card, level, primary } };
}

function fetchStop(table, idx) {
  const b = idx * FLOATS_PER_STOP;
  return {
    rgba: Array.from(table.data.slice(b, b + 4)),
    pos: table.data[b + 4],
  };
}

function assertStop(table, idx, expectedRgba, expectedPos, label) {
  const s = fetchStop(table, idx);
  for (let k = 0; k < 4; k += 1) {
    assert.ok(Math.abs(s.rgba[k] - expectedRgba[k]) <= 1e-6,
      `${label} stop ${idx} channel ${k}: expected ${expectedRgba[k]}, got ${s.rgba[k]}`);
  }
  assert.ok(Math.abs(s.pos - expectedPos) <= 1e-6,
    `${label} stop ${idx} pos: expected ${expectedPos}, got ${s.pos}`);
}

// CPU mirror of shaders.mjs sampleGradientPremul (t<=p0 fast return + walk).
function samplePremul(table, stopBase, stopCount, t) {
  const premul = (c) => [c[0] * c[3], c[1] * c[3], c[2] * c[3], c[3]];
  const c0 = fetchStop(table, stopBase);
  if (stopCount <= 1 || t <= c0.pos) return premul(c0.rgba);
  let prev = c0;
  for (let i = 1; i < stopCount; i += 1) {
    const ci = fetchStop(table, stopBase + i);
    if (t <= ci.pos) {
      const f = ci.pos > prev.pos ? Math.min(1, Math.max(0, (t - prev.pos) / (ci.pos - prev.pos))) : 0;
      const a = premul(prev.rgba);
      const b = premul(ci.rgba);
      return a.map((v, k) => v + (b[k] - v) * f);
    }
    prev = ci;
  }
  return premul(fetchStop(table, stopBase + stopCount - 1).rgba);
}

function instField(data, inst, name) {
  const base = inst * INSTANCE_STRIDE_FLOATS + OFF[name];
  return Array.from(data.slice(base, base + 4));
}

test('M970: repack keeps plan stops at original indices and appends logo stops after N=9', () => {
  const { planTable, items } = buildSheepPlan();
  const renderer = new WebGL2InstancedRenderer({ gl: createMockGL2(), width: 1000, height: 900, dpr: 1 });
  const repacked = renderer._repackLegacyPlanItems(items, planTable, undefined);
  const table = repacked.gradTable;

  // (1) Combined length never shrinks: 9 plan stops + 3 appended logo stops.
  assert.equal(table.stopCount, 12, 'combined table stopCount must be 9 + 3, no shrink to 3');
  assert.ok(table.stopCount >= 9 + LOGO_GRADIENT.stops.length);
  assert.notEqual(table, planTable, 'combined table is a fresh descriptor, not the plan table alias');

  // Plan prefix byte-identical at original indices 0..8.
  for (let s = 0; s < 9; s += 1) {
    const orig = fetchStop(planTable, s);
    assertStop(table, s, orig.rgba, orig.pos, 'plan prefix');
  }
  assertStop(table, 2, CARD_STOPS[0].color, 0, 'menu-card stop0');
  assertStop(table, 3, CARD_STOPS[1].color, 1, 'menu-card stop1');
  assertStop(table, 6, PRIMARY_STOPS[0].color, 0, 'primary stop0');

  // (2) Non-text items: stopBase byte-identical, original colors, never lime flood.
  assert.equal(repacked.instanceCount, items.length);
  assert.deepEqual(instField(repacked.data, 1, 'aExtra'), [160, 2, 2, 0], 'menu-card aExtra unchanged');
  assert.deepEqual(instField(repacked.data, 2, 'aExtra'), [170, 4, 2, 0], 'level-card aExtra unchanged');
  assert.deepEqual(instField(repacked.data, 3, 'aExtra'), [160, 6, 3, 0], 'primary aExtra unchanged');
  for (const t of [0, 0.25, 0.5, 0.75, 1]) {
    const premul = samplePremul(table, 2, 2, t);
    assert.ok(!(Math.abs(premul[0] - 166 / 255) < 1e-6 && Math.abs(premul[1] - 225 / 255) < 1e-6),
      `menu-card must never sample solid #a6e15c at t=${t}, got ${premul}`);
    // Dark green interpolation between #142a24@0.92 and #0b1a17@0.90.
    assert.ok(premul[0] < 0.09 && premul[1] < 0.17, `menu-card t=${t} stays dark, got ${premul}`);
    assert.ok(premul[3] > 0.85, 'menu-card alpha stays opaque-ish');
  }
  assertStop(table, 4, LEVEL_STOPS[0].color, 0, 'level-card stop0');
  assertStop(table, 5, LEVEL_STOPS[1].color, 1, 'level-card stop1');
  assert.ok(fetchStop(table, 4).rgba[3] > 0, 'level-card stop alpha non-zero (not OOB zeros)');
  assert.ok(fetchStop(table, 6).rgba[3] > 0, 'primary stop alpha non-zero (not OOB zeros)');

  // (3) Logo glyphs: appended base +N=9, exact logo stops, deduped across glyphs.
  for (const inst of [4, 5]) {
    const radius = instField(repacked.data, inst, 'aRadius');
    assert.deepEqual(radius, [9, 3, 0, 0], `glyph ${inst} aRadius must point at appended base 9`);
    assertStop(table, 9, [1, 1, 1, 1], 0, 'logo stop0');
    assertStop(table, 10, LOGO_GRADIENT.stops[1].color, 0.55, 'logo stop1');
    assertStop(table, 11, LOGO_GRADIENT.stops[2].color, 1, 'logo stop2');
    const at0 = samplePremul(table, Math.round(radius[0]), Math.round(radius[1]), 0);
    const at1 = samplePremul(table, Math.round(radius[0]), Math.round(radius[1]), 1);
    assert.ok(Math.abs(at0[0] - 1) <= 1e-6 && Math.abs(at0[1] - 1) <= 1e-6, `logo t=0 is white, got ${at0}`);
    assert.ok(Math.abs(at1[0] - 166 / 255) <= 1e-6 && Math.abs(at1[1] - 225 / 255) <= 1e-6,
      `logo t=1 is #a6e15c, got ${at1}`);
  }
  const flags = Math.round(repacked.data[4 * INSTANCE_STRIDE_FLOATS + OFF.aParams + 3]);
  assert.notEqual(flags & INSTANCE_FLAGS.GLYPH_GRADIENT_FILL, 0, 'glyph keeps gradient fill bit');
});

test('M970: Texture upload bytes come from the SAME combined table the indices reference', () => {
  const { planTable, items } = buildSheepPlan();
  const gl = createMockGL2();
  const renderer = new WebGL2InstancedRenderer({ gl, width: 1000, height: 900, dpr: 1 });
  const repacked = renderer._repackLegacyPlanItems(items, planTable, undefined);
  const table = repacked.gradTable;

  // packRenderPlan sanity: original packed buffer must also reference plan stops.
  const packed = packRenderPlan({ items, gradTable: planTable });
  assert.ok(packed && packed.buffer, 'packRenderPlan produces buffer');

  // Drive the GPU texture path the way drawPlan does: _gradTextureFor on the
  // combined descriptor must upload its data (never the stale 9-stop plan
  // data while indices point into the combined table).
  gl.clearCallLog();
  const tex = renderer._gradTextureFor(table, true);
  assert.ok(tex && tex !== renderer._defaultGradTexture, 'grad texture resolved');
  const uploads = gl.callsOf('texSubImage2D').map((args) => args[args.length - 1]);
  assert.ok(uploads.length >= 1, 'at least one grad texSubImage2D upload recorded');
  const last = uploads[uploads.length - 1];
  assert.equal(last, table.data, 'uploaded data IS the combined table data buffer');
  assert.equal(table.data.length >= 12 * FLOATS_PER_STOP, true);
  // Uploaded buffer holds plan prefix + appended logo at 9..11.
  assertStop({ data: last }, 2, CARD_STOPS[0].color, 0, 'uploaded menu-card');
  assertStop({ data: last }, 9, [1, 1, 1, 1], 0, 'uploaded logo0');
  assertStop({ data: last }, 11, LOGO_GRADIENT.stops[2].color, 1, 'uploaded logo2');

  // Cache must NOT serve stale plan texture for the combined table: a second
  // lookup resolves the same combined data (uploadedVersion/data keyed).
  const tex2 = renderer._gradTextureFor(table, true);
  assert.equal(tex2, tex, 'same combined data resolves to cached texture state');
});

test('M970: idempotent — repeated repack and repack-of-repack never drift or double-append', () => {
  const { planTable, items } = buildSheepPlan();
  const renderer = new WebGL2InstancedRenderer({ gl: createMockGL2(), width: 1000, height: 900, dpr: 1 });
  const first = renderer._repackLegacyPlanItems(items, planTable, undefined);
  const snapshot = {
    stopCount: first.gradTable.stopCount,
    cardExtra: instField(first.data, 1, 'aExtra'),
    glyphRadius: instField(first.data, 4, 'aRadius'),
    stops: Array.from(first.gradTable.data.slice(0, first.gradTable.stopCount * FLOATS_PER_STOP)),
  };
  // Second invocation on the SAME pristine plan+table (next frame).
  const second = renderer._repackLegacyPlanItems(items, planTable, undefined);
  assert.equal(second.gradTable.stopCount, snapshot.stopCount, 'stopCount stable across frames');
  assert.deepEqual(Array.from(second.gradTable.data.slice(0, snapshot.stopCount * FLOATS_PER_STOP)), snapshot.stops);
  assert.deepEqual(instField(second.data, 1, 'aExtra'), snapshot.cardExtra);
  assert.deepEqual(instField(second.data, 4, 'aRadius'), snapshot.glyphRadius);

  // Repacking with the COMBINED table as the new plan table must still keep
  // menu-card at base 2 (prefix is now 12 stops; glyph appends after 12,
  // which is stable — indices for pre-interned items never move).
  const third = renderer._repackLegacyPlanItems(items, first.gradTable, undefined);
  assert.deepEqual(instField(third.data, 1, 'aExtra'), [160, 2, 2, 0]);
  assertStop(third.gradTable, 2, CARD_STOPS[0].color, 0, 're-repack menu-card');
  assert.ok(third.gradTable.stopCount >= 12, 'combined-of-combined never shrinks');
  const thirdBase = Math.round(instField(third.data, 4, 'aRadius')[0]);
  assert.ok(thirdBase >= 9, 'glyph base stays in appended region');
  assertStop(third.gradTable, thirdBase, [1, 1, 1, 1], 0, 're-repack logo0');
  assertStop(third.gradTable, thirdBase + 2, LOGO_GRADIENT.stops[2].color, 1, 're-repack logo2');

  // Plan table itself untouched by repack (pristine source preserved).
  assert.equal(planTable.stopCount, 9);
  assertStop(planTable, 2, CARD_STOPS[0].color, 0, 'plan table pristine');
});

test('M970: no plan table — repack behaves as before (glyph at base 0, un-interned items intern from 0)', () => {
  const renderer = new WebGL2InstancedRenderer({ gl: createMockGL2(), width: 1000, height: 900, dpr: 1 });
  const glyphOnly = [
    { kind: RENDER_KIND.GLYPH, role: 'glyph', nodeId: 3, rect: [350, 290, 50, 50], extra: [0, 0, 0, 0], color: [1, 1, 1, 0], borderColor: [0, 0, 0, 0], borderWidth: 0, opacity: 1, textGradient: LOGO_GRADIENT },
  ];
  const repacked = renderer._repackLegacyPlanItems(glyphOnly, undefined, undefined);
  assert.equal(repacked.gradTable.stopCount, 3);
  assert.deepEqual(instField(repacked.data, 0, 'aRadius'), [0, 3, 0, 0]);

  // Un-interned linear gradient without a plan table interns at 0.
  const bare = [
    { kind: RENDER_KIND.LINEAR_GRAD, role: 'gradient', nodeId: 9, rect: [0, 0, 100, 100], extra: [90, 0, 0, 0], color: [1, 0, 0, 1], gradient: { kind: 'linear', angle: 90, stops: PRIMARY_STOPS }, borderColor: [0, 0, 0, 0], borderWidth: 0, opacity: 1 },
  ];
  const r2 = renderer._repackLegacyPlanItems(bare, undefined, undefined);
  assert.equal(r2.gradTable.stopCount, 3);
  assert.deepEqual(instField(r2.data, 0, 'aExtra'), [90, 0, 3, 0]);
});

test('M970: conic item without stopBase appends after seeded prefix (M900 path intact)', () => {
  const { planTable, items } = buildSheepPlan();
  const conicStops = [
    { offset: 0, color: [1, 0, 0, 1] },
    { offset: 0.5, color: [0, 1, 0, 1] },
    { offset: 1, color: [0, 0, 1, 1] },
  ];
  const conicItem = {
    kind: CONIC_GRAD_KIND,
    role: 'gradient',
    nodeId: 99,
    rect: [0, 0, 80, 80],
    extra: [0, 40, 40, 0],
    color: [1, 0, 0, 1],
    gradient: { kind: 'conic', fromAngleDeg: 0, center: [40, 40], stops: conicStops },
    borderColor: [0, 0, 0, 0],
    borderWidth: 0,
    opacity: 1,
  };
  const renderer = new WebGL2InstancedRenderer({ gl: createMockGL2(), width: 1000, height: 900, dpr: 1 });
  const repacked = renderer._repackLegacyPlanItems([...items, conicItem], planTable, undefined);
  const table = repacked.gradTable;
  // 9 plan + 3 logo (appended first, glyphs precede conic) + 3 conic.
  assert.equal(table.stopCount, 15);
  assertStop(table, 2, CARD_STOPS[0].color, 0, 'conic-mix menu-card');
  const uv = instField(repacked.data, items.length, 'aUVRect');
  assert.equal(Math.round(uv[0]), 12, 'conic stopBase appended after plan+logo');
  assert.equal(Math.round(uv[1]), 3);
  assertStop(table, 12, conicStops[0].color, 0, 'conic stop0');
  assertStop(table, 14, conicStops[2].color, 1, 'conic stop2');
  // Glyph still at appended logo base 9.
  assert.deepEqual(instField(repacked.data, 4, 'aRadius'), [9, 3, 0, 0]);
});

test('M970: seedFromTable is defensive — null/garbage/empty builders stay usable', () => {
  const b = new GradientTableBuilder();
  assert.equal(b.seedFromTable(null), 0);
  assert.equal(b.seedFromTable(undefined), 0);
  assert.equal(b.seedFromTable({}), 0);
  assert.equal(b.seedFromTable({ data: new Float32Array(0), stopCount: 0 }), 0);
  assert.equal(b.stopCount, 0);
  const base = b.addStops(CARD_STOPS);
  assert.equal(base, 0);
  assert.equal(b.stopCount, 2);

  // Seeded builder: appends land after prefix, explicit-base path unchanged.
  const seeded = new GradientTableBuilder();
  const { planTable } = buildSheepPlan();
  assert.equal(seeded.seedFromTable(planTable), 9);
  assert.equal(seeded.stopCount, 9);
  const appended = seeded.addStops(LOGO_GRADIENT.stops);
  assert.equal(appended, 9);
  assert.equal(seeded.stopCount, 12);
  seeded.reset();
  assert.equal(seeded.stopCount, 0);
  assert.equal(seeded.seedFromTable(planTable.data), 9, 'raw Float32Array table seeds by length');
});

test('M970: createInstanceFields explicit stopBase does not intern (batch-level invariant)', () => {
  const builder = new GradientTableBuilder();
  builder.seedFromTable(buildSheepPlan().planTable);
  const fields = createInstanceFields({
    kind: RENDER_KIND.LINEAR_GRAD,
    role: 'gradient',
    rect: [110, 230, 780, 440],
    extra: [160, 2, 2, 0],
    color: CARD_STOPS[0].color.slice(),
    gradient: { kind: 'linear', angle: 160, stopBase: 2, stopCount: 2, stops: CARD_STOPS },
    borderColor: [0, 0, 0, 0],
    borderWidth: 0,
    opacity: 1,
  }, builder);
  assert.deepEqual(fields.aExtra, [160, 2, 2, 0]);
  assert.equal(builder.stopCount, 9, 'explicit-base item interns nothing');
});

test('M970: writeInstanceWithTextShadow path (renderer writer) preserves seeded indices', () => {
  const { planTable, items } = buildSheepPlan();
  const builder = new GradientTableBuilder();
  builder.reset();
  builder.seedFromTable(planTable);
  const buf = new Float32Array(16 * INSTANCE_STRIDE_FLOATS);
  let idx = 0;
  for (const item of items) idx = writeInstanceWithTextShadow(buf, idx, item, builder, undefined, undefined);
  assert.equal(idx, items.length);
  assert.equal(builder.stopCount, 12);
  assert.deepEqual(instField(buf, 1, 'aExtra'), [160, 2, 2, 0]);
  assert.deepEqual(instField(buf, 4, 'aRadius'), [9, 3, 0, 0]);
  assertStop(builder.build(), 2, CARD_STOPS[0].color, 0, 'writer menu-card');
});
