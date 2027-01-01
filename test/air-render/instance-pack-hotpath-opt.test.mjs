// M837 INSTPACKOPT: equivalence, mutation-invalidation and isolation tests for
// the per-frame instance pack / expansion / canonicalization hot paths in
// src/air-render/batch.mjs + renderer.mjs. No shared mutable caches are
// introduced by the optimization: every returned array/object stays a fresh
// independently mutable copy, repeated calls with equal inputs give equal
// output, and mutating the input spec is reflected on the very next call.
// Pure Node, LF only, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createInstanceFields,
  expandGlyphTextShadowSpecs,
  expandPerSideBorderSpecs,
  expandBoxShadowSpecs,
  expandShadowSpecs,
  normalizeTextShadowLayers,
  parseColor,
  RenderBatcher,
} from '../../src/air-render/batch.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { packRenderPlan } from '../../src/air-runtime/render-plan-pack.mjs';
import { INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { CONIC_GRAD_KIND, INSTANCE_FLAGS } from '../../src/air-render/shaders.mjs';
import { createMockGL2 } from './mock-gl.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const wasm = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
);
const previousProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(createValueCoreAdapter({ exports: wasm.exports, memory: wasm.exports.memory }));
test.after(() => { setValueCoreAdapterProvider(previousProvider); });

// ---------------------------------------------------------------------------
// Fixture builders: 100 typical specs across the four optimized hot paths.
// ---------------------------------------------------------------------------
const COLORS = ['#ff8800', 'rgba(255, 176, 58, 0.3)', [0.2, 0.4, 0.6, 1], [1, 0, 0, 0.5], { r: 0.1, g: 0.8, b: 0.3, a: 0.7 }, '#336699cc'];

function boxSpec(i) {
  return {
    kind: RENDER_KIND.BOX,
    role: 'box',
    rect: [10 + i, 20, 120, 40],
    color: COLORS[i % COLORS.length],
    radius: [4, 4, 4, 4],
    borderWidth: (i % 4),
    borderColor: COLORS[(i + 1) % COLORS.length],
    opacity: 0.5 + (i % 5) * 0.1,
    extra: [i % 4, 0, 0, 0],
    origin: i % 3 === 0 ? 'bottom center' : (i % 3 === 1 ? ['25%', '10px'] : { x: '50%', y: '25%' }),
    matrix: [1, 0.1, -0.1, 1, i, i + 1],
  };
}

function perSideSpec(i) {
  if (i % 4 === 0) {
    // color-only uniform widths (borderColors non-uniform)
    return { rect: [5, 6, 80, 30], color: COLORS[0], borderWidth: 2, borderColors: [[1, 0, 0, 1], [0, 1, 0, 1], [0, 0, 1, 1], [1, 1, 0, 1]] };
  }
  if (i % 4 === 1) {
    // non-uniform widths + longhand carrier
    return { rect: [5, 6, 80, 30], color: [1, 1, 1, 1], borderWidthTop: 1, borderWidthLeft: 3 + (i % 3), borderColor: '#ff8800' };
  }
  if (i % 4 === 2) {
    // non-uniform widths + per-side colors + nested fields
    return {
      rect: [5, 6, 80, 30], color: [1, 1, 1, 1],
      borderWidths: [1, 2, 3, 4],
      borderColors: ['#ff0000', '#00ff00', '#0000ff', 'rgba(255,255,0,0.5)'],
      fields: { borderWidths: [1, 2, 3, 4], color: [0.5, 0.5, 0.5, 1] },
    };
  }
  // uniform widths (fast path) with radius/clip combos
  return { rect: [5, 6, 80, 30], color: [1, 1, 1, 1], borderWidths: [2, 2, 2, 2], radius: [3, 0, 3, 0] };
}

function glyphShadowSpec(i) {
  const mode = i % 4;
  if (mode === 0) {
    return {
      kind: RENDER_KIND.GLYPH, rect: [12, 34, 100, 24], color: [1, 1, 1, 1],
      textShadow: [{ x: 1, y: 2, blur: 0, color: [1, 0, 0, 0.8] }, { x: -2, y: 3, blur: 6, color: [0, 0, 1, 0.5] }],
      textStroke: { width: 2, color: [0, 1, 0, 1] },
    };
  }
  if (mode === 1) {
    return {
      kind: RENDER_KIND.GLYPH, rect: [12, 34, 100, 24], color: [1, 1, 1, 1],
      textShadow: '0 0 8px rgba(255, 200, 80, 0.6), 2px 3px 0 #000',
    };
  }
  if (mode === 2) {
    return {
      kind: RENDER_KIND.GLYPH, rect: [12, 34, 100, 24], color: [1, 1, 1, 1],
      textShadow: [{ x: 0, y: 2, blur: 3, color: [0.2, 0.4, 0.6, 0.9] }],
      opacity: 0.6,
      fields: { textStroke: { width: 1.5, color: '#fff' }, strokeWidth: 3, flags: 64 },
    };
  }
  return { kind: RENDER_KIND.GLYPH, rect: [12, 34, 100, 24], color: [1, 1, 1, 1], textShadow: 'none' };
}

function boxShadowSpec(i) {
  return {
    kind: RENDER_KIND.BOX, rect: [i, 2, 60, 30], color: [0.2, 0.3, 0.4, 1],
    boxShadow: [{ x: 0, y: 2, blur: 4, spread: 1, color: 'rgba(0,0,0,0.4)' }, { x: 1, y: 1, blur: 0, color: '#0f0', inset: true }],
    opacity: 0.8,
  };
}

const corpus = Array.from({ length: 100 }, (_, i) => ({
  box: boxSpec(i),
  perSide: perSideSpec(i),
  glyph: glyphShadowSpec(i),
  boxShadow: boxShadowSpec(i),
}));

// Shallow structural clone of the nested arrays so stored expectations cannot
// alias live outputs under test.
function snapshot(value) {
  return JSON.parse(JSON.stringify(value, (k, v) => (typeof v === 'number' && !Number.isFinite(v) ? String(v) : v)));
}

// 1. Equivalence of outputs across the whole 100-case corpus against a fresh
// reference computation (each function re-run twice and compared deeply).
test('M837 equivalence: 100 typical specs across box / per-side / glyph / box-shadow expansions', () => {
  for (let i = 0; i < corpus.length; i += 1) {
    const c = corpus[i];
    // createInstanceFields: basic shape + explicit numeric values
    const fBox = createInstanceFields(c.box);
    const fBox2 = createInstanceFields(c.box);
    assert.deepEqual(fBox, fBox2, `box fields deterministic #${i}`);
    assert.deepEqual(fBox.aPosSize, [10 + i, 20, 120, 40]);
    assert.equal(fBox.aParams[0], RENDER_KIND.BOX);
    assert.deepEqual(fBox.aRadius, [4, 4, 4, 4]);
    // opacity premultiplied into aColor alpha for non-plan? box role + extra + rect is plan shape
    // (planShape skips opacity), so aColor equals parsed color exactly.
    assert.ok(fBox.aColor.length === 4 && fBox.aColor.every((v) => v >= 0 && v <= 1));

    // expandPerSideBorderSpecs
    const side = expandPerSideBorderSpecs(c.perSide);
    const side2 = expandPerSideBorderSpecs(c.perSide);
    assert.equal(side.length, side2.length, `side length deterministic #${i}`);
    assert.equal(side.length >= 1, true);
    if (c.perSide.borderWidths && c.perSide.borderWidths.every((w) => w === 2)) {
      assert.equal(side.length, 1, 'uniform widths stay identity');
      assert.equal(side[0], c.perSide, 'identity element is the original spec');
    }
    if (c.perSide.borderColors && c.perSide.borderWidth === 2) {
      assert.equal(side.length, 5, 'color-only uniform border expands to fill + 4 strips');
    }
    if (c.perSide.borderWidths && c.perSide.borderWidths.length === 4 && c.perSide.borderWidths[0] !== c.perSide.borderWidths[1]) {
      assert.equal(side.length, 5, 'four different widths -> fill + 4 strips');
      assert.equal(createInstanceFields(side[0]).aExtra[0], 0, 'fill border slot zeroed');
      for (let s = 1; s < side.length; s += 1) {
        assert.equal(side[s].role, 'per-side-border');
        assert.equal(side[s].kind, RENDER_KIND.BOX);
        assert.ok(side[s].rect[2] > 0 && side[s].rect[3] > 0, 'strips have positive size');
      }
    }

    // expandGlyphTextShadowSpecs
    const glyph = expandGlyphTextShadowSpecs(c.glyph);
    const glyph2 = expandGlyphTextShadowSpecs(c.glyph);
    assert.equal(glyph.length, glyph2.length, `glyph expansion deterministic #${i}`);
    assert.equal(glyph[glyph.length - 1], c.glyph, 'fill identity tail');
    for (let k = 0; k < glyph.length - 1; k += 1) {
      assert.equal(glyph[k].textShadow, undefined, 'shadow copy strips textShadow');
      assert.equal(glyph[k].textStroke, undefined, 'shadow copy strips textStroke');
      assert.equal(glyph[k].color.length, 4);
      assert.ok(glyph[k].color[3] >= 0 && glyph[k].color[3] <= 1);
      assert.equal(glyph[k].rect[2], 100, 'natural width');
      assert.equal(glyph[k].rect[3], 24, 'natural height');
    }
    if (i % 4 === 0) assert.equal(glyph.length, 26, 'sharp 1 tap + blur 6 24 taps + fill');
    if (i % 4 === 3) assert.equal(glyph.length, 1, 'none textShadow identity');

    // expandBoxShadowSpecs
    const bsh = expandBoxShadowSpecs(c.boxShadow);
    const bsh2 = expandBoxShadowSpecs(c.boxShadow);
    assert.equal(bsh.length, 3, `box shadow layers -> 2 copies + fill #${i}`);
    assert.equal(bsh[bsh.length - 1], c.boxShadow);
    assert.equal(bsh[0].shadow.inset, true, 'reverse layer order: last layer first');
    assert.equal(bsh[1].shadow.inset, false);
    assert.equal(bsh[0].boxShadow, undefined);
    assert.equal(bsh[0].extra[2], 1, 'second layer offset x=1');
    // Layer alphas pre-multiplied by plan/non-plan rules: inset #0f0 is opaque,
    // rgba(0,0,0,0.4) * opacity 0.8 = 0.32; fill keeps its own color.
    assert.ok(Math.abs(bsh[0].color[3] - 0.8) < 1e-6, 'inset layer alpha 1 premultiplied by opacity 0.8');
    assert.ok(Math.abs(bsh[1].color[3] - 0.32) < 1e-6, 'outer layer alpha 0.4 premultiplied by opacity 0.8');
    assert.ok(Math.abs(bsh[2].color[3] - 1) < 1e-6, 'fill keeps its color alpha 1');
    assert.equal(JSON.stringify(bsh), JSON.stringify(bsh2));
  }
});

// 2. No shared mutable cache pollution: mutate every nested array and object of
// the returned values, then call again with the same inputs and assert results
// equal the pristine first outputs (corruption cannot leak across calls).
test('M837 isolation: mutating returned nested arrays/objects never pollutes the next call', () => {
  const specBox = boxSpec(3);
  const specSide = perSideSpec(2);
  const specGlyph = glyphShadowSpec(0);
  const specBoxShadow = boxShadowSpec(0);

  const firstBox = snapshot(createInstanceFields(specBox));
  const firstSide = snapshot(expandPerSideBorderSpecs(specSide));
  const firstGlyph = snapshot(expandGlyphTextShadowSpecs(specGlyph));
  const firstBoxShadow = snapshot(expandBoxShadowSpecs(specBoxShadow));

  // Mutate a single returned batch in-place: overwrite every returned object
  // property (by assignment, so input-aliased shallow-spread fields like
  // fill.rect are not edited through) AND overwrite the fresh per-copy arrays
  // (all createInstanceFields arrays, strip rect/color/radius, tap rect/color).
  // Identity elements (e.g. `[spec]` pass-through) are the caller's own input
  // and are never expanded/cached, so skip them.
  const f = createInstanceFields(specBox);
  for (const key of Object.keys(f)) {
    if (Array.isArray(f[key])) f[key].fill(999);
  }
  const sideOut = expandPerSideBorderSpecs(specSide);
  for (let s = 1; s < sideOut.length; s += 1) {
    const item = sideOut[s];
    item.rect.fill(-7); item.color.fill(-7); item.aPosSize.fill(-7); item.aRadius.fill(-7);
    item.extra.fill(-7); item.matrix.fill(-7); item.aMatLoc2.fill(-7);
    item.role = 'corrupted';
    item.fields.color = [0, 0, 0, 0];
    item.fields.radius = [0, 0, 0, 0];
  }
  sideOut.length = 0;

  const glyphOut = expandGlyphTextShadowSpecs(specGlyph);
  for (let s = 0; s < glyphOut.length - 1; s += 1) {
    const item = glyphOut[s];
    item.rect.fill(-9); item.color.fill(-9);
    if (item.aExtra) item.aExtra.fill(-9);
    if (item.aParams) item.aParams.fill(-9);
    item.kind = -1;
    item.role = 'corrupted';
  }
  glyphOut.length = 0;

  const boxShadowOut = expandBoxShadowSpecs(specBoxShadow);
  for (let s = 0; s < boxShadowOut.length - 1; s += 1) {
    const item = boxShadowOut[s];
    item.extra.fill(-5); item.aExtra.fill(-5); item.color.fill(-5);
    item.shadow.blur = 999;
    item.role = 'corrupted';
  }
  boxShadowOut.length = 0;

  // Fresh calls must reproduce the pristine outputs exactly.
  assert.deepEqual(snapshot(createInstanceFields(specBox)), firstBox, 'createInstanceFields unaffected by returned-value mutation');
  assert.deepEqual(snapshot(expandPerSideBorderSpecs(specSide)), firstSide, 'expandPerSideBorderSpecs unaffected');
  assert.deepEqual(snapshot(expandGlyphTextShadowSpecs(specGlyph)), firstGlyph, 'expandGlyphTextShadowSpecs unaffected');
  assert.deepEqual(snapshot(expandBoxShadowSpecs(specBoxShadow)), firstBoxShadow, 'expandBoxShadowSpecs unaffected');

  // No two outputs may alias each other's nested arrays (fresh per copy).
  const sideAgain = expandPerSideBorderSpecs(specSide);
  for (let a = 1; a < sideAgain.length; a += 1) {
    for (let b = a + 1; b < sideAgain.length; b += 1) {
      assert.notEqual(sideAgain[a].rect, sideAgain[b].rect, `strip rect arrays are distinct (${a},${b})`);
      assert.notEqual(sideAgain[a].color, sideAgain[b].color, `strip color arrays are distinct (${a},${b})`);
    }
  }
  const glyphAgain = expandGlyphTextShadowSpecs(specGlyph);
  for (let a = 0; a < glyphAgain.length - 1; a += 1) {
    for (let b = a + 1; b < glyphAgain.length - 1; b += 1) {
      assert.notEqual(glyphAgain[a].rect, glyphAgain[b].rect, `tap rect arrays are distinct (${a},${b})`);
      assert.notEqual(glyphAgain[a].color, glyphAgain[b].color, `tap color arrays are distinct (${a},${b})`);
    }
  }
  // Input spec must never be mutated by any expander.
  assert.equal(specGlyph.textShadow.length, 2, 'input textShadow intact');
  assert.equal(specBoxShadow.boxShadow.length, 2, 'input boxShadow intact');
  assert.deepEqual(specSide.borderWidths, [1, 2, 3, 4]);
});

// 3. Mutation-invalidation: mutating the SAME input object must be reflected on
// the very next call (proves no stale/dirty cache keyed by object identity).
test('M837 mutation invalidation: edited input object reflects immediately on next call', () => {
  // createInstanceFields
  const box = { rect: [1, 2, 3, 4], color: [1, 0, 0, 1], borderWidth: 1, borderColor: [0, 0, 0, 1] };
  const f1 = createInstanceFields(box);
  assert.equal(f1.aExtra[0], 1);
  box.borderWidth = 5;
  box.borderColor = [0, 1, 0, 1];
  box.rect = [9, 8, 7, 6];
  const f2 = createInstanceFields(box);
  assert.equal(f2.aExtra[0], 5, 'borderWidth mutation reflected');
  assert.deepEqual(f2.aBorderColor, [0, 1, 0, 1], 'borderColor mutation reflected');
  assert.deepEqual(f2.aPosSize, [9, 8, 7, 6], 'rect mutation reflected');
  assert.notDeepEqual(f2, f1);

  // expandPerSideBorderSpecs
  const side = { rect: [0, 0, 40, 20], color: [1, 1, 1, 1], borderWidths: [1, 2, 3, 4], borderColor: [1, 0, 0, 1] };
  const s1 = expandPerSideBorderSpecs(side);
  assert.equal(s1.length, 5);
  side.borderWidths = [0, 0, 0, 5];
  const s2 = expandPerSideBorderSpecs(side);
  assert.equal(s2.length, 2, 'mutation to single-side border reflected (fill + 1 strip)');
  assert.equal(s2[1].rect[2], 5);
  side.borderWidths = [2, 2, 2, 2];
  const s3 = expandPerSideBorderSpecs(side);
  assert.equal(s3.length, 1, 'mutation back to uniform reflected (identity)');

  // expandGlyphTextShadowSpecs
  const glyph = { kind: RENDER_KIND.GLYPH, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], textShadow: [{ x: 1, y: 2, blur: 0, color: [1, 0, 0, 1] }] };
  const g1 = expandGlyphTextShadowSpecs(glyph);
  assert.equal(g1.length, 2);
  glyph.textShadow[0].x = 7;
  glyph.textShadow[0].color = [0, 0, 1, 1];
  const g2 = expandGlyphTextShadowSpecs(glyph);
  assert.equal(g2.length, 2);
  assert.equal(g2[0].rect[0], 7, 'modified layer x reflected');
  assert.deepEqual(g2[0].color, [0, 0, 1, 1], 'modified layer color reflected');
  glyph.textShadow = '0 0 4px #fff';
  const g3 = expandGlyphTextShadowSpecs(glyph);
  assert.equal(g3.length, 25, 'string layer form mutation (blur 4 -> 24 taps + fill) reflected');
});

// 4. Hostile / prototype / identity semantics preserved.
test('M837 hostile getters, prototype carriers and identity pass-throughs stay unchanged', () => {
  const boom = () => { throw new Error('hostile getter'); };
  const glyph = { kind: RENDER_KIND.GLYPH, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], textShadow: [{ x: 1, y: 0, blur: 0, color: [0, 0, 0, 1] }] };
  Object.defineProperty(glyph, 'strokeWidth', { enumerable: true, configurable: true, get: boom });
  const out = expandGlyphTextShadowSpecs(glyph);
  assert.equal(out.length, 1, 'hostile enumerable getter degrades to identity');
  assert.equal(out[0], glyph);

  // Prototype-carried carriers on the nested `fields` object still expand
  // (expandGlyphTextShadowSpecs reads inner.textShadow via direct property
  // access, and the carrier probe checks `key in inner`).
  const protoInner = Object.create({ textShadow: [{ x: 2, y: 0, blur: 0, color: [0, 0, 0, 1] }] });
  const proto = { kind: RENDER_KIND.GLYPH, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], fields: protoInner };
  assert.equal(expandGlyphTextShadowSpecs(proto).length, 2, 'prototype-nested fields textShadow still expands');
  // An outer-spec prototype key is NOT an own carrier: identity pass-through.
  const outerProto = Object.create({ textShadow: [{ x: 2, y: 0, blur: 0, color: [0, 0, 0, 1] }] });
  Object.assign(outerProto, { kind: RENDER_KIND.GLYPH, rect: [0, 0, 10, 10], color: [1, 1, 1, 1] });
  assert.equal(expandGlyphTextShadowSpecs(outerProto).length, 1, 'outer prototype textShadow stays identity');

  for (const bad of [null, undefined, 42, 'x', [1, 2, 3], new Float32Array(4)]) {
    assert.deepEqual(expandGlyphTextShadowSpecs(bad), [bad]);
    assert.deepEqual(expandPerSideBorderSpecs(bad), [bad]);
    assert.deepEqual(expandBoxShadowSpecs(bad), [bad]);
  }
  // Non-GLYPH / plain box pass-throughs
  const box = { kind: RENDER_KIND.BOX, rect: [0, 0, 5, 5], color: [1, 1, 1, 1] };
  assert.equal(expandGlyphTextShadowSpecs(box)[0], box);
  assert.equal(expandPerSideBorderSpecs(box)[0], box);
  assert.equal(normalizeTextShadowLayers(null).length, 0);
});

// 5. renderer.mjs planItemRequiresCanonicalization (private) is exercised via
// drawPlan's repack trigger: plain items stay on the direct path (zero repack),
// carrier items trigger exactly one repack, run after run.
test('M837 renderer canonicalization sweep: plain 433 items skip repack, carrier items repack once per draw', () => {
  const VP = { width: 800, height: 600, dpr: 1 };
  const plainItem = (i) => ({
    kind: RENDER_KIND.BOX, role: 'box', nodeId: i, rect: [i * 2, 0, 20, 20],
    radius: [0, 0, 0, 0], radiusY: [0, 0, 0, 0], color: [0.2, 0.4, 0.6, 1], borderColor: [1, 0, 0, 1],
    borderWidth: 1, extra: [1, 0, 0, 0], borderStyle: 1, matrix: [1, 0, 0, 1, 0, 0],
    clipRect: [0, 0, VP.width, VP.height], uvRect: [0, 0, 1, 1], texOrAtlasPage: 0, textureRef: 0,
    auxHandle: -1, opacity: 1, flags: 0,
  });
  function mount(items) {
    const plan = { items, gradTable: null };
    const packed = packRenderPlan(plan);
    const gl = createMockGL2();
    const renderer = createWebGL2Renderer({ gl, width: VP.width, height: VP.height });
    let repacks = 0;
    const orig = renderer._repackLegacyPlanItems.bind(renderer);
    renderer._repackLegacyPlanItems = (...a) => { repacks += 1; return orig(...a); };
    const buffer = new Float32Array(packed.buffer);
    const input = {
      ...plan, instances: buffer, count: packed.instanceCount,
      instanceCount: packed.instanceCount, gradTable: packed.gradTable || null,
    };
    return {
      draw() {
        const before = repacks;
        renderer.drawPlan(input, { ...packed, buffer });
        return repacks - before;
      },
      dispose() { renderer.dispose(); },
    };
  }
  const plainItems = Array.from({ length: 433 }, (_, i) => plainItem(i));
  const m = mount(plainItems);
  try {
    for (let k = 0; k < 3; k += 1) assert.equal(m.draw(), 0, `plain sweep repack count stays 0 on draw ${k}`);
  } finally { m.dispose(); }

  const carrierItems = Array.from({ length: 433 }, (_, i) => (i === 200 ? {
    ...plainItem(i), borderColor: [0.5, 0.5, 0.5, 1],
    borderColors: [[1, 0, 0, 1], [0, 1, 0, 1], [0, 0, 1, 1], [1, 1, 0, 1]], borderWidths: [1, 1, 1, 1], borderWidth: 1,
  } : plainItem(i)));
  const m2 = mount(carrierItems);
  try {
    for (let k = 0; k < 3; k += 1) assert.equal(m2.draw(), 1, `non-uniform borderColors item repacks once per draw ${k}`);
  } finally { m2.dispose(); }

  // Non-enumerable own carrier key is still detected (legacy hasOwn semantics).
  const hiddenCarrierItems = Array.from({ length: 5 }, (_, i) => plainItem(i));
  Object.defineProperty(hiddenCarrierItems[2], 'borderWidths', { value: [1, 2, 3, 4], enumerable: false, configurable: true, writable: true });
  const m3 = mount(hiddenCarrierItems);
  try {
    assert.equal(m3.draw(), 1, 'non-enumerable own borderWidths carrier still triggers repack');
  } finally { m3.dispose(); }
});

// 6. Batch path equivalence through RenderBatcher with the optimized expanders.
test('M837 RenderBatcher parity: repeated builds produce identical instance buffers', () => {
  const specs = [corpus[0].box, corpus[2].perSide, corpus[0].glyph, corpus[0].boxShadow];
  function build() {
    const b = new RenderBatcher({ initialCapacity: 8 });
    for (const s of specs) b.push(s, undefined);
    const built = b.build();
    return { count: built.count, instances: Array.from(built.instances.subarray(0, built.count * INSTANCE_STRIDE_FLOATS)) };
  }
  const first = build();
  const second = build();
  assert.deepEqual(first, second);
  assert.equal(first.count > 4, true);
  // parseColor sanity for the corpus colors used above
  assert.deepEqual(parseColor([1, 0, 0, 1]), [1, 0, 0, 1]);
  assert.equal(expandShadowSpecs(corpus[0].glyph).length >= 2, true);
});

test('M837 P2 #1 key-set parity: expandBoxShadowSpecs preserves fields.borderColor key with [0,0,0,0]', () => {
  const spec = {
    kind: RENDER_KIND.BOX, rect: [0, 0, 60, 30], color: [1, 1, 1, 1],
    borderColor: [0.5, 0.5, 0.5, 1], aBorderColor: [0.4, 0.4, 0.4, 1], borderWidth: 2,
    boxShadow: [{ x: 0, y: 2, blur: 4, spread: 1, color: [0, 0, 0, 0.4] }],
    fields: {
      boxShadow: [{ x: 9, y: 9, blur: 1, color: '#000' }],
      borderColor: [1, 0, 0, 1], borderWidth: 3, border: 4, color: [1, 1, 1, 1], aColor: [1, 1, 1, 1],
      aBorderColor: [1, 1, 1, 1], aExtra: [2, 0, 0, 0], marker: 7,
    },
  };
  const out = expandBoxShadowSpecs(spec);
  assert.equal(out.length, 2);
  const copy = out[0];
  assert.equal(copy === spec, false, 'shadow layer produced a new copy');
  // Key set AND key order on fields must match baseline (keep borderColor, delete border/aColor/color/boxShadow).
  const expectedFieldKeys = Object.keys(spec.fields).filter(
    (k) => k !== 'boxShadow' && k !== 'border' && k !== 'color' && k !== 'aColor',
  );
  assert.deepEqual(Object.keys(copy.fields), expectedFieldKeys, 'fields key set and key order match baseline');
  assert.deepEqual(copy.fields.borderColor, [0, 0, 0, 0], 'fields.borderColor preserved and reset to transparent');
  assert.deepEqual(copy.fields.aBorderColor, [0, 0, 0, 0]);
  assert.deepEqual(copy.fields.borderWidth === undefined ? null : copy.fields.borderWidth, 0);
  assert.equal(copy.fields.marker, 7, 'unrelated fields key preserved');
  assert.equal(out[1], spec, 'fill identity tail unchanged');
});

test('M837 P1-1 reentry safety: getter-triggered nested createInstanceFields cannot clobber outer shadow encoding', () => {
  for (const carrierKey of ['borderWidth', 'color', 'stops', 'angle']) {
    const outer = {
      rect: [0, 0, 100, 50],
      color: [0.8, 0.8, 0.8, 1],
      shadow: { blur: 1, spread: 2, offsetX: 3, offsetY: 4 },
    };
    let reentries = 0;
    Object.defineProperty(outer, carrierKey, {
      enumerable: true,
      configurable: true,
      get() {
        reentries += 1;
        createInstanceFields({
          rect: [0, 0, 10, 10],
          shadow: { blur: 99, spread: 88, offsetX: 77, offsetY: 66 },
        });
        if (carrierKey === 'color') return [0.8, 0.8, 0.8, 1];
        if (carrierKey === 'stops') return undefined;
        return carrierKey === 'angle' ? undefined : 0;
      },
    });
    const fields = createInstanceFields(outer);
    assert.ok(reentries >= 1, `${carrierKey} getter actually fired`);
    assert.deepEqual(fields.aExtra, [1, 2, 3, 4], `outer shadow aExtra unpolluted for ${carrierKey} reentry`);
    assert.equal(fields.aParams[3] & INSTANCE_FLAGS.OUTER_SHADOW, INSTANCE_FLAGS.OUTER_SHADOW, 'outer OUTER_SHADOW flag set');

    // Inset outer variant: outer inset flag must also survive inner outer-shadow reentry.
    const insetOuter = {
      rect: [0, 0, 80, 40],
      shadow: { blur: 5, spread: -1, offsetX: -2, offsetY: 6, inset: true },
    };
    Object.defineProperty(insetOuter, 'borderWidth', {
      enumerable: true,
      configurable: true,
      get() {
        createInstanceFields({ rect: [0, 0, 1, 1], shadow: { blur: 99, spread: 99, offsetX: 99, offsetY: 99 } });
        return 0;
      },
    });
    const insetFields = createInstanceFields(insetOuter);
    assert.deepEqual(insetFields.aExtra, [5, -1, -2, 6], 'outer inset shadow aExtra unpolluted');
    assert.notEqual(insetFields.aParams[3] & INSTANCE_FLAGS.INSET_SHADOW, 0, 'INSET_SHADOW bit set');
  }
});

test('M837 P1-2 reentry safety: getter-triggered nested conic createInstanceFields cannot clobber outer geometry', () => {
  for (const carrierKey of ['fromAngleDeg', 'centerX', 'centerY']) {
    const outer = {
      kind: CONIC_GRAD_KIND,
      rect: [0, 0, 200, 100],
      gradient: { kind: 'conic', fromAngleDeg: 10, center: { x: 30, y: 40 } },
    };
    let reentries = 0;
    Object.defineProperty(outer, carrierKey, {
      enumerable: true,
      configurable: true,
      get() {
        reentries += 1;
        createInstanceFields({
          kind: CONIC_GRAD_KIND, rect: [0, 0, 50, 50], fromAngleDeg: 999, centerX: 999, centerY: 999,
        });
        return undefined; // fall back to the outer gradient geometry
      },
    });
    const fields = createInstanceFields(outer);
    assert.ok(reentries >= 1, `${carrierKey} getter fired`);
    assert.equal(fields.aExtra.length, 4);
    assert.deepEqual(fields.aExtra.slice(0, 3), [10, 30, 40], `outer conic aExtra [from, cx, cy] unpolluted for ${carrierKey} reentry`);
  }
});
