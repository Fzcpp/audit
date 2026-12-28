import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { createStyleRecord, writeStyleF32, writeStyleU32, STYLE_U32, BORDER_STYLE } from '../../src/air-contracts/index.mjs';
import { INSTANCE_ATTRIBS } from '../../src/air-contracts/instance-layout.mjs';
import {
  buildRenderPlan,
  packRenderPlan,
  normalizeStyle,
  sampleAnimatedStyle,
} from '../../src/air-runtime/render-plan.mjs';

const VP = Object.freeze({ width: 1000, height: 900 });

function closeArray(actual, expected, eps = 1e-6, msg) {
  assert.equal(actual.length, expected.length, msg);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps,
      `${msg || 'radius'}[${i}]: ${actual[i]} ~= ${expected[i]}`);
  }
}

function el(nodeId, children = [], tagName = 'DIV') {
  return { nodeId, tagName, childNodes: children };
}

// ---------------------------------------------------------------------------
// (1) text-shadow must never paint as a full-element box-shadow quad
// ---------------------------------------------------------------------------

test('M992 text-shadow-only grouped entry paints no shadow quad but keeps its glyph halo', () => {
  const textNode = { nodeType: 3, nodeId: 10, tagName: '#TEXT', textContent: 'Hi', childNodes: [] };
  const node = el(1, [textNode]);
  const plan = buildRenderPlan({
    root: node,
    styleOf: () => ({ shadowRef: 0, color: [1, 1, 1, 1] }),
    layoutOf: (n) => (n === textNode ? { x: 0, y: 0, width: 20, height: 16 } : { x: 0, y: 0, width: 460, height: 52 }),
    sideTables: {
      shadows: [{
        boxShadow: [],
        textShadow: [{ offsetX: 0, offsetY: 3, blur: 0, spread: 0, color: [0.6, 0.41, 0.12, 1], inset: false }],
      }],
    },
    textRunsProvider: () => ({
      runs: [{
        text: 'Hi',
        rect: [0, 0, 20, 16],
        glyphs: [{ rect: [0, 0, 20, 16], uvs: [0, 0, 1, 1], textureRef: 3 }],
      }],
    }),
    viewport: VP,
  });
  assert.equal(plan.items.filter((i) => i.role === 'shadow').length, 0,
    'text-shadow alone must not emit a 460x52 solid shadow bar');
  const glyph = plan.items.find((i) => i.role === 'glyph');
  assert.ok(glyph, 'glyph still paints');
  assert.deepEqual(glyph.textShadow, [{ x: 0, y: 3, blur: 0, color: [0.6, 0.41, 0.12, 1] }],
    'glyph halo (text-shadow) stays intact');
});

test('M992 mixed grouped entry paints only the box-shadow half as quads', () => {
  const node = el(1);
  const plan = buildRenderPlan({
    root: node,
    styleOf: () => ({ shadowRef: 0 }),
    layoutOf: () => ({ x: 0, y: 0, width: 100, height: 50 }),
    sideTables: {
      shadows: [{
        boxShadow: [{ offsetX: 2, offsetY: 6, blur: 0, spread: 0, color: [1, 2 / 255, 3 / 255, 1], inset: false }],
        textShadow: [{ offsetX: 0, offsetY: 3, blur: 0, spread: 0, color: [0.6, 0.41, 0.12, 1], inset: false }],
      }],
    },
    viewport: VP,
  });
  const shadows = plan.items.filter((i) => i.role === 'shadow');
  assert.equal(shadows.length, 1, 'exactly one box-shadow quad');
  assert.deepEqual(shadows[0].shadow, { x: 2, y: 6, blur: 0, spread: 0, color: [1, 2 / 255, 3 / 255, 1] });
});

test('M992 inline/text-only shadowRef shapes never become box quads; flat box layers still paint', () => {
  const node = el(1);
  const layoutOf = () => ({ x: 0, y: 0, width: 80, height: 40 });
  const textOnly = buildRenderPlan({
    root: node,
    styleOf: () => ({ shadowRef: { textShadow: [{ offsetX: 0, offsetY: 3, blur: 0, spread: 0, color: [1, 0, 0, 1] }] } }),
    layoutOf,
    viewport: VP,
  });
  assert.equal(textOnly.items.filter((i) => i.role === 'shadow').length, 0);

  const flatBox = buildRenderPlan({
    root: node,
    styleOf: () => ({ shadowRef: [{ offsetX: 4, offsetY: 4, blur: 2, spread: 1, color: [0, 0, 1, 1] }] }),
    layoutOf,
    viewport: VP,
  });
  const flatShadows = flatBox.items.filter((i) => i.role === 'shadow');
  assert.equal(flatShadows.length, 1, 'unguarded flat box-shadow layers keep painting');
  assert.deepEqual(flatShadows[0].shadow, { x: 4, y: 4, blur: 2, spread: 1, color: [0, 0, 1, 1] });
});

test('M992 static box-shadow animation endpoints ignore the grouped text-shadow half', () => {
  const style = { animation: 'bs 1s linear', shadowRef: 0 };
  const out = sampleAnimatedStyle({
    style,
    keyframesOf: {
      bs: [
        { offset: 0, declarations: { 'box-shadow': '0px 0px 0px rgb(255 0 0)' } },
        { offset: 1, declarations: { 'box-shadow': '10px 0px 0px rgb(0 0 255)' } },
      ],
    },
    timeMs: 500,
    sideTables: {
      shadows: [{
        boxShadow: [{ offsetX: 0, offsetY: 0, blur: 0, spread: 0, color: [1, 0, 0, 1], inset: false }],
        textShadow: [{ offsetX: 0, offsetY: 3, blur: 0, spread: 0, color: [0, 1, 0, 1], inset: false }],
      }],
    },
  });
  assert.deepEqual(out.shadowRef, [{ x: 5, y: 0, blur: 0, spread: 0, color: [0.5, 0, 0.5, 1], inset: false }],
    'box-shadow animation interpolates box layers only');
});

// ---------------------------------------------------------------------------
// (2) border-radius resolves against the element border box
// ---------------------------------------------------------------------------

test('M992 percentage border-radius resolves against the box for every surface kind', () => {
  const cases = [
    ['background-color', { borderRadius: '50%', backgroundColor: [1, 0, 0, 1] }],
    ['border', { borderRadius: '50%', borderWidth: 2, borderColor: [0, 0, 1, 1], backgroundColor: [0, 1, 0, 1] }],
  ];
  for (const [label, style] of cases) {
    const node = el(1);
    const plan = buildRenderPlan({
      root: node,
      styleOf: () => style,
      layoutOf: () => ({ x: 0, y: 0, width: 42, height: 42 }),
      viewport: VP,
    });
    assert.ok(plan.items.length > 0, `${label}: paints`);
    for (const item of plan.items) {
      closeArray(item.radius, [21, 21, 21, 21], 1e-6, `${label} ${item.role}`);
    }
    for (const box of plan.boxes) {
      closeArray(box.radius, [21, 21, 21, 21], 1e-6, `${label} mirror ${box.role}`);
    }
  }

  // Shadow + gradient share the same resolved radii.
  const node = el(1);
  const shadowPlan = buildRenderPlan({
    root: node,
    styleOf: () => ({ borderRadius: '50%', shadowRef: 0, backgroundColor: [1, 0, 0, 1] }),
    layoutOf: () => ({ x: 0, y: 0, width: 42, height: 42 }),
    sideTables: {
      shadows: [{ boxShadow: [{ offsetX: 0, offsetY: 6, blur: 0, spread: 0, color: [1, 2 / 255, 3 / 255, 1] }], textShadow: [] }],
    },
    viewport: VP,
  });
  const shadows = shadowPlan.items.filter((i) => i.role === 'shadow');
  assert.equal(shadows.length, 1);
  closeArray(shadows[0].radius, [21, 21, 21, 21], 1e-6, 'shadow radius');

  const gradPlan = buildRenderPlan({
    root: node,
    styleOf: () => ({ borderRadius: '50%', gradRef: 0 }),
    layoutOf: () => ({ x: 0, y: 0, width: 42, height: 42 }),
    sideTables: { gradients: [{ kind: 'linear', angle: 90, stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]] }] },
    viewport: VP,
  });
  assert.equal(gradPlan.items.length, 1);
  assert.equal(gradPlan.items[0].role, 'gradient');
  closeArray(gradPlan.items[0].radius, [21, 21, 21, 21], 1e-6, 'gradient radius');

  // Packed radius matches (no 500px slot reaches the shader).
  const packed = packRenderPlan(gradPlan);
  const off = INSTANCE_ATTRIBS.find((a) => a.name === 'aRadius').offsetFloats;
  closeArray(Array.from(packed.buffer.slice(off, off + 4)), [21, 21, 21, 21], 1e-6, 'packed aRadius');
});

test('M992 elliptical slash radius scales through corner-overlap scaling (rx/ry preserved)', () => {
  const node = el(1);
  const plan = buildRenderPlan({
    root: node,
    styleOf: () => ({ borderRadius: '10px 20px / 30px 40px', backgroundColor: [1, 0, 0, 1] }),
    layoutOf: () => ({ x: 0, y: 0, width: 42, height: 42 }),
    viewport: VP,
  });
  // Pairs TL(10,30) TR(20,40) BR(10,30) BL(20,40); side sums 30 (top/bottom)
  // and 70 (right/left) -> f = 42/70 = 0.6 applied to all eight radii.
  // M1492: item.radius holds horizontal rx [6,12,6,12]; item.radiusY holds
  // vertical ry [18,24,18,24] (never collapsed to min(rx, ry)).
  closeArray(plan.items[0].radius, [6, 12, 6, 12], 1e-6, 'slash elliptical rx');
  closeArray(plan.items[0].radiusY, [18, 24, 18, 24], 1e-6, 'slash elliptical ry');
});

test('M992 large px pill clamps to the half-size pill radius', () => {
  const node = el(1);
  const plan = buildRenderPlan({
    root: node,
    styleOf: () => ({ borderRadius: '100px', backgroundColor: [1, 0, 0, 1] }),
    layoutOf: () => ({ x: 0, y: 0, width: 42, height: 42 }),
    viewport: VP,
  });
  closeArray(plan.items[0].radius, [21, 21, 21, 21], 1e-6, '100px pill on 42px box');
});

test('M992 StyleRecord viewport-resolved 500px radius clamps to the box; explicit numeric radii preserved', () => {
  const node = el(1);
  const rec = createStyleRecord();
  for (const slot of [STYLE_U32.RADIUS_TL, STYLE_U32.RADIUS_TR, STYLE_U32.RADIUS_BR, STYLE_U32.RADIUS_BL]) {
    writeStyleF32(rec, slot, 500);
  }
  writeStyleF32(rec, STYLE_U32.BG_COLOR_R, 1);
  writeStyleF32(rec, STYLE_U32.BG_COLOR_A, 1);
  const plan = buildRenderPlan({
    root: node,
    styleOf: () => rec,
    layoutOf: () => ({ x: 0, y: 0, width: 42, height: 42 }),
    viewport: VP,
  });
  closeArray(plan.items[0].radius, [21, 21, 21, 21], 1e-6, 'record 500px slots clamp to 21');

  // Explicit numeric radii that fit inside the box are preserved verbatim
  // (existing numeric-radius behavior), including asymmetric corners.
  const numeric = buildRenderPlan({
    root: node,
    styleOf: () => ({ radius: [4, 3, 2, 1], backgroundColor: [1, 0, 0, 1] }),
    layoutOf: () => ({ x: 0, y: 0, width: 100, height: 80 }),
    viewport: VP,
  });
  assert.deepEqual(numeric.items[0].radius, [4, 3, 2, 1]);

  const small = buildRenderPlan({
    root: node,
    styleOf: () => ({ radius: [8, 8, 8, 8], backgroundColor: [1, 0, 0, 1] }),
    layoutOf: () => ({ x: 0, y: 0, width: 42, height: 42 }),
    viewport: VP,
  });
  assert.deepEqual(small.items[0].radius, [8, 8, 8, 8], 'fitting numeric radii untouched');
});

test('M992 raw declaration on a StyleRecord (via extras) wins over the px slots', () => {
  const node = el(1);
  const rec = createStyleRecord();
  for (const slot of [STYLE_U32.RADIUS_TL, STYLE_U32.RADIUS_TR, STYLE_U32.RADIUS_BR, STYLE_U32.RADIUS_BL]) {
    writeStyleF32(rec, slot, 500);
  }
  writeStyleF32(rec, STYLE_U32.BG_COLOR_R, 1);
  writeStyleF32(rec, STYLE_U32.BG_COLOR_A, 1);
  const plan = buildRenderPlan({
    root: node,
    styleOf: () => rec,
    layoutOf: () => ({ x: 0, y: 0, width: 42, height: 42 }),
    boxExtrasOf: () => ({ borderRadius: '50%' }),
    viewport: VP,
  });
  closeArray(plan.items[0].radius, [21, 21, 21, 21], 1e-6, 'extras raw 50% wins');
});

test('M992 normalizeStyle keeps the raw declaration without disturbing numeric radius', () => {
  const pct = normalizeStyle({ borderRadius: '50%', backgroundColor: [1, 0, 0, 1] });
  assert.equal(pct.radiusRaw, '50%');
  assert.deepEqual(pct.radius, [0, 0, 0, 0], 'numeric slots stay zero for a string declaration');

  const numeric = normalizeStyle({ radius: [4, 3, 2, 1], borderRadius: '50%' });
  assert.equal(numeric.radiusRaw, null, 'explicit numeric radius wins over the string form');
  assert.deepEqual(numeric.radius, [4, 3, 2, 1]);

  const corners = normalizeStyle({
    borderTopLeftRadius: '25%',
    borderTopRightRadius: '10px',
    borderBottomRightRadius: '0',
    borderBottomLeftRadius: '5px',
    backgroundColor: [1, 0, 0, 1],
  });
  const node = el(1);
  const plan = buildRenderPlan({
    root: node,
    styleOf: () => ({
      borderTopLeftRadius: '25%',
      borderTopRightRadius: '10px',
      borderBottomRightRadius: '0',
      borderBottomLeftRadius: '5px',
      backgroundColor: [1, 0, 0, 1],
    }),
    layoutOf: () => ({ x: 0, y: 0, width: 100, height: 50 }),
    viewport: VP,
  });
  // TL 25% -> rx 25 (100) / ry 12.5 (50); TR 10; BR 0; BL 5.
  // M1492: item.radius now holds horizontal rx values and item.radiusY holds
  // vertical ry values (ellipse kept, no min(rx, ry) scalar collapse).
  // Side sums: top 35<=100, right 10<=50, bottom 5<=100, left 17.5<=50 -> f=1.
  closeArray(plan.items[0].radius, [25, 10, 0, 5], 1e-6, 'per-corner longhands rx');
  closeArray(plan.items[0].radiusY, [12.5, 10, 0, 5], 1e-6, 'per-corner longhands ry');
  assert.ok(corners.radiusRaw !== null);
});

test('M992 real resolver integration: 50% pill paints 21px on background/gradient/shadow', () => {
  function makeEl(id, cls) {
    return {
      nodeType: 1, nodeId: id, tagName: 'DIV', parentNode: null, childNodes: [],
      textContent: '', className: cls, attributes: {}, style: {}, flags: 0,
    };
  }
  function makeDoc(kids) {
    const doc = {
      nodeType: 9, nodeId: 0, tagName: '#DOCUMENT', parentNode: null, childNodes: [],
      textContent: '', className: '', attributes: {}, style: {}, flags: 0,
    };
    for (const c of kids) { c.parentNode = doc; doc.childNodes.push(c); }
    return doc;
  }
  const cases = [
    ['pill', { borderRadius: '50%', background: '#f00' }, ['background']],
    ['grad', { borderRadius: '50%', background: 'linear-gradient(90deg,#f00,#00f)' }, ['gradient']],
    ['shdw', { borderRadius: '50%', boxShadow: '0 6px 0 rgb(1,2,3)', background: '#f00' }, ['shadow', 'background']],
  ];
  for (const [cls, decl, roles] of cases) {
    const node = makeEl(1, cls);
    const resolver = new StyleResolver();
    resolver.setRules([{ selector: `.${cls}`, declarations: decl }]);
    const resolved = resolver.resolveTree(makeDoc([node]), { viewport: VP });
    const plan = buildRenderPlan({
      root: node,
      styleOf: (n) => resolved.styles.get(n) || null,
      layoutOf: () => ({ x: 0, y: 0, width: 42, height: 42 }),
      sideTables: resolved.sideTables,
      backgroundLayersOf: (n) => resolver.getBackgroundLayers(n),
      boxExtrasOf: (n) => resolver.getBoxExtras(n),
      viewport: VP,
    });
    assert.deepEqual(plan.items.map((i) => i.role), roles, `${cls} roles`);
    for (const item of plan.items) {
      closeArray(item.radius, [21, 21, 21, 21], 1e-6, `${cls} ${item.role} radius`);
    }
  }
});

// ---------------------------------------------------------------------------
// (3) own overflow clip never clips the element's own outer box-shadow
// ---------------------------------------------------------------------------

test('M992 own overflow:hidden does not clip its own outer box-shadow strip', () => {
  const grandchild = el(9);
  const child = el(3, [grandchild]);
  const root = el(1, [child]);
  const rects = new Map([
    [root, { x: 0, y: 0, width: 200, height: 200 }],
    [child, { x: 50, y: 50, width: 100, height: 50 }],
    [grandchild, { x: 140, y: 60, width: 40, height: 20 }],
  ]);
  const styles = new Map([
    [root, { overflowX: 'hidden', overflowY: 'hidden' }],
    [child, { overflowX: 'hidden', overflowY: 'hidden', shadowRef: 0, backgroundColor: [1, 0, 0, 1] }],
    [grandchild, { backgroundColor: [0, 1, 0, 1] }],
  ]);
  const plan = buildRenderPlan({
    root,
    styleOf: (n) => styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    sideTables: {
      shadows: [{
        boxShadow: [{ offsetX: 0, offsetY: 30, blur: 0, spread: 0, color: [1, 2 / 255, 3 / 255, 1], inset: false }],
        textShadow: [],
      }],
    },
    viewport: VP,
  });
  const shadow = plan.items.find((i) => i.role === 'shadow' && i.nodeId === 3);
  assert.ok(shadow, 'outer shadow paints');
  assert.deepEqual(shadow.clipRect, [0, 0, 200, 200],
    'shadow clip is the ancestor (root) clip, not the own padding box [50,50,100,50] '
    + 'which would cut the y+30 strip (100..130)');
  const bg = plan.items.find((i) => i.role === 'background' && i.nodeId === 3);
  assert.deepEqual(bg.clipRect, [0, 0, 200, 200], 'own background uses the ancestor clip too');
  const gc = plan.items.find((i) => i.nodeId === 9);
  assert.deepEqual(gc.clipRect, [50, 50, 100, 50],
    'descendants ARE clipped by the element overflow (padding box)');
});

test('M992 inset box-shadow keeps the ancestor clip (own overflow still does not clip it)', () => {
  const node = el(1);
  const plan = buildRenderPlan({
    root: node,
    styleOf: () => ({ overflowX: 'hidden', overflowY: 'hidden', shadowRef: 0, backgroundColor: [1, 0, 0, 1] }),
    layoutOf: () => ({ x: 10, y: 10, width: 100, height: 50 }),
    sideTables: {
      shadows: [{
        boxShadow: [{ offsetX: 0, offsetY: 6, blur: 0, spread: 0, color: [0, 0, 1, 1], inset: true }],
        textShadow: [],
      }],
    },
    viewport: VP,
  });
  const shadow = plan.items.find((i) => i.role === 'shadow');
  assert.ok(shadow);
  assert.equal(shadow.flags, 2, 'INSET_SHADOW flag');
  assert.equal(shadow.clipRect, null, 'root element has no ancestor clip; own overflow must not supply one');
});

test('M992 StyleRecord shadow-free plan keeps legacy radius slots byte-identical shape', () => {
  const rec = createStyleRecord();
  writeStyleF32(rec, STYLE_U32.RADIUS_TL, 3);
  writeStyleU32(rec, STYLE_U32.BORDER_STYLE, BORDER_STYLE.SOLID);
  writeStyleF32(rec, STYLE_U32.BT, 1.5);
  writeStyleF32(rec, STYLE_U32.BG_COLOR_R, 0.25);
  writeStyleF32(rec, STYLE_U32.BG_COLOR_G, 0.5);
  writeStyleF32(rec, STYLE_U32.BG_COLOR_B, 0.75);
  writeStyleF32(rec, STYLE_U32.BG_COLOR_A, 1);
  const node = el(1);
  const plan = buildRenderPlan({
    root: node,
    styleOf: () => rec,
    layoutOf: () => ({ x: 0, y: 0, width: 20, height: 20 }),
    viewport: VP,
  });
  // TL=3 fits the 20px box (top sum 3, left sum 3) so the clamp is a no-op.
  closeArray(plan.items[0].radius, [3, 0, 0, 0], 1e-6, 'record radius preserved');
});
