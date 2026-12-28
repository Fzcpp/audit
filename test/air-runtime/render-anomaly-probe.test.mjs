import test from 'node:test';
import assert from 'node:assert/strict';

import { RENDER_KIND } from '../../src/air-contracts/index.mjs';
import { buildRenderPlan } from '../../src/air-runtime/render-plan.mjs';
import { scanRenderPlanAnomalies } from '../../src/air-runtime/render-anomaly-probe.mjs';

function glyphItem({ nodeId, text, rect, color = [0, 0, 0, 1], opacity = 1, ...extra } = {}) {
  const item = {
    kind: RENDER_KIND.GLYPH,
    role: 'glyph',
    rect: rect.slice(),
    radius: [0, 0, 0, 0],
    color: color.slice(),
    borderColor: [0, 0, 0, 0],
    borderWidth: 0,
    matrix: [1, 0, 0, 1, 0, 0],
    clipRect: null,
    textureRef: 0,
    texOrAtlasPage: 0,
    glyphUvs: [0, 0, 1, 1],
    uvRect: null,
    auxHandle: -1,
    flags: 0,
    opacity,
    extra: [0, 0, 0, 0],
    fontSize: 16,
    letterSpacing: 0,
  };
  if (nodeId !== undefined) item.nodeId = nodeId;
  if (text !== undefined) item.text = text;
  return Object.assign(item, extra);
}

function boxItem({ nodeId, rect, text, role = 'background', color = [0, 0, 0, 1], opacity = 1, placeholder, ...extra } = {}) {
  const item = {
    kind: RENDER_KIND.BOX,
    role,
    rect: rect.slice(),
    radius: [0, 0, 0, 0],
    color: color.slice(),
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
    opacity,
    extra: [0, 0, 0, 0],
  };
  if (nodeId !== undefined) item.nodeId = nodeId;
  if (text !== undefined) item.text = text;
  if (placeholder !== undefined) item.placeholder = placeholder;
  return Object.assign(item, extra);
}

// One run of `text` as consecutive glyph items laid side by side from (x, y).
function glyphRun({ nodeId, text, x, y, glyphW = 10, glyphH = 16, color, opacity, stride, ...rest } = {}) {
  const step = stride !== undefined ? stride : glyphW;
  const chars = Array.from(text);
  return chars.map((_, i) => glyphItem({
    nodeId,
    text,
    rect: [x + i * step, y, glyphW, glyphH],
    color,
    opacity,
    ...rest,
  }));
}

function planOf(items, extra = {}) {
  return { items, itemCount: items.length, boxes: [], textRuns: [], images: [], ...extra };
}

function codesOf(result) {
  return result.anomalies.map((a) => a.code);
}

function findByCode(result, code) {
  return result.anomalies.filter((a) => a.code === code);
}

// Minimal real-builder scene: root > divA > textA, divB > textB, with
// test-local style/layout stubs (no shared fixtures).
function buildRealPlan({ aText = 'Hi', bText = 'Yo', aRect = [12, 12, 20, 16], bRect = [60, 12, 20, 16] } = {}) {
  const textA = { nodeType: 3, nodeId: 10, textContent: aText };
  const textB = { nodeType: 3, nodeId: 20, textContent: bText };
  const divA = { nodeId: 2, tagName: 'DIV', childNodes: [textA] };
  const divB = { nodeId: 3, tagName: 'DIV', childNodes: [textB] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [divA, divB] };
  const rects = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [divA, { x: 10, y: 10, width: 60, height: 20 }],
    [divB, { x: 10, y: 40, width: 60, height: 20 }],
    [textA, { x: aRect[0], y: aRect[1], width: aRect[2], height: aRect[3] }],
    [textB, { x: bRect[0], y: bRect[1], width: bRect[2], height: bRect[3] }],
  ]);
  const styles = new Map([
    [root, { bgColor: [1, 1, 1, 1] }],
    [divA, { bgColor: [0, 0, 1, 1], color: [1, 1, 0, 1] }],
    [divB, { bgColor: [0, 0.5, 0, 1], color: [0, 0, 0, 1] }],
  ]);
  const runFor = (rect, text) => ({
    runs: [{
      text,
      rect,
      glyphs: [
        { rect: [rect[0], rect[1], rect[2] / 2, rect[3]], uvs: [0, 0, 0.5, 1], textureRef: 3 },
        { rect: [rect[0] + rect[2] / 2, rect[1], rect[2] / 2, rect[3]], uvs: [0.5, 0, 1, 1], textureRef: 3 },
      ],
    }],
  });
  return buildRenderPlan({
    root,
    styleOf: (node) => styles.get(node) || null,
    layoutOf: (node) => rects.get(node) || null,
    textRunsProvider: (node) => {
      if (node === textA) return runFor(aRect, aText);
      if (node === textB) return runFor(bRect, bText);
      return null;
    },
    viewport: { width: 200, height: 120 },
  });
}

test('clean menu plan -> ok:true with no anomalies', () => {
  const items = [
    boxItem({ nodeId: 1, rect: [0, 0, 200, 120], color: [0.1, 0.1, 0.2, 1] }),
    ...glyphRun({ nodeId: 10, text: '开始游戏', x: 20, y: 20 }),
    ...glyphRun({ nodeId: 11, text: '设置', x: 20, y: 50 }),
    ...glyphRun({ nodeId: 12, text: '帮助', x: 120, y: 50 }),
  ];
  const result = scanRenderPlanAnomalies(planOf(items));
  assert.equal(result.ok, true);
  assert.deepEqual(result.anomalies, []);
});

test('real buildRenderPlan clean sample -> ok:true', () => {
  const plan = buildRealPlan({});
  assert.ok(plan.items.some((i) => i.kind === RENDER_KIND.GLYPH), 'sample must contain glyphs');
  const result = scanRenderPlanAnomalies(plan);
  assert.equal(result.ok, true, JSON.stringify(result.anomalies));
  assert.deepEqual(result.anomalies, []);
});

test('legit multi-glyph line from one owner does not self-overlap (clustering)', () => {
  // Italic/kern overhang: neighbouring glyph rects overlap by half the smaller
  // glyph area. A naive per-glyph pair scan would flag its own run; clustered
  // line boxes from a single owner must not.
  const items = glyphRun({ nodeId: 10, text: 'HELLO', x: 10, y: 10, glyphW: 20, glyphH: 16, stride: 10 });
  const result = scanRenderPlanAnomalies(planOf(items));
  assert.equal(result.ok, true, JSON.stringify(result.anomalies));
});

test('two runs from the same owner painted over each other -> no TEXT_OVERLAP', () => {
  const items = [
    ...glyphRun({ nodeId: 10, text: 'ABCD', x: 10, y: 10 }),
    ...glyphRun({ nodeId: 10, text: 'WXYZ', x: 10, y: 10 }),
  ];
  const result = scanRenderPlanAnomalies(planOf(items));
  assert.equal(findByCode(result, 'TEXT_OVERLAP').length, 0, JSON.stringify(result.anomalies));
});

test('overlapping label/value boxes from different owners -> TEXT_OVERLAP', () => {
  // Two 20px-wide label lines at [10..30] and [25..45]: intersection
  // 5x16 of a 20x16 min area = 0.25 — below the default 0.35 threshold,
  // so widen the second run to start at 20 for a 10x16 intersection (0.5).
  const items = [
    ...glyphRun({ nodeId: 20, text: '卡组', x: 10, y: 10, glyphW: 10 }),
    ...glyphRun({ nodeId: 21, text: '8张', x: 20, y: 10, glyphW: 10 }),
  ];
  const result = scanRenderPlanAnomalies(planOf(items));
  assert.equal(result.ok, false);
  const overlaps = findByCode(result, 'TEXT_OVERLAP');
  assert.equal(overlaps.length, 1, JSON.stringify(result.anomalies));
  assert.deepEqual([...overlaps[0].indices].sort((a, b) => a - b), [0, 1, 2, 3]);
  assert.equal(typeof overlaps[0].detail, 'string');
  assert.ok(overlaps[0].detail.length > 0);
});

test('overlap at or below the default ratio threshold -> no TEXT_OVERLAP', () => {
  // Intersection 4x16, min area 20x16 -> ratio 0.2 <= 0.35.
  const items = [
    ...glyphRun({ nodeId: 20, text: '卡组', x: 10, y: 10 }),
    ...glyphRun({ nodeId: 21, text: '8张', x: 26, y: 10 }),
  ];
  const result = scanRenderPlanAnomalies(planOf(items));
  assert.equal(findByCode(result, 'TEXT_OVERLAP').length, 0, JSON.stringify(result.anomalies));
});

test('custom overlap threshold option is honored', () => {
  const items = [
    ...glyphRun({ nodeId: 20, text: '卡组', x: 10, y: 10 }),
    ...glyphRun({ nodeId: 21, text: '8张', x: 10, y: 10 }),
  ];
  const strict = scanRenderPlanAnomalies(planOf(items), { overlapRatioThreshold: 1 });
  assert.equal(findByCode(strict, 'TEXT_OVERLAP').length, 0);
  const loose = scanRenderPlanAnomalies(planOf(items), { overlapRatioThreshold: 0.1 });
  assert.equal(findByCode(loose, 'TEXT_OVERLAP').length, 1);
});

test('near-transparent text over visible text -> no TEXT_OVERLAP (alpha gate)', () => {
  const byColor = [
    ...glyphRun({ nodeId: 20, text: '卡组', x: 10, y: 10 }),
    ...glyphRun({ nodeId: 21, text: '8张', x: 10, y: 10, color: [0, 0, 0, 0.1] }),
  ];
  assert.equal(findByCode(scanRenderPlanAnomalies(planOf(byColor)), 'TEXT_OVERLAP').length, 0);

  const byOpacity = [
    ...glyphRun({ nodeId: 20, text: '卡组', x: 10, y: 10 }),
    ...glyphRun({ nodeId: 21, text: '8张', x: 10, y: 10, opacity: 0.1 }),
  ];
  // glyphRun items are plan-shaped (role + extra + array rect), so the helper
  // must premultiply the opacity into color[3] itself to express a painted
  // alpha of 0.1; a bare opacity field on a plan-shaped item is already
  // accounted for in color[3] and must not be re-multiplied (P2-1).
  const byOpacityPremultiplied = [
    ...glyphRun({ nodeId: 20, text: '卡组', x: 10, y: 10 }),
    ...glyphRun({ nodeId: 21, text: '8张', x: 10, y: 10, color: [0, 0, 0, 0.1], opacity: 0.1 }),
  ];
  assert.equal(findByCode(scanRenderPlanAnomalies(planOf(byOpacityPremultiplied)), 'TEXT_OVERLAP').length, 0);
  assert.equal(findByCode(scanRenderPlanAnomalies(planOf(byOpacity)), 'TEXT_OVERLAP').length, 1);
});

test('real plan shape: premultiplied color[3] is trusted, opacity is not re-multiplied', () => {
  // buildRenderPlan already multiplies the accumulated opacity into color[3]
  // (see air-render/batch.mjs plan-shape contract), so a real item with base
  // alpha 0.4 under a 0.6-opacity ancestor arrives as color[3]=0.24 with
  // opacity=0.6. The old color*opacity product (0.144) fell under the 0.2
  // gate and silently missed this faint-but-visible overlap.
  const planShapeItem = (nodeId, text, color, opacity) => glyphRun({ nodeId, text, x: 10, y: 10, color, opacity });
  const realShape = [
    ...planShapeItem(20, '卡组', [0, 0, 0, 0.24], 0.6),
    ...planShapeItem(21, '8张', [0, 0, 0, 1], 1),
  ];
  assert.equal(findByCode(scanRenderPlanAnomalies(planOf(realShape)), 'TEXT_OVERLAP').length, 1);
  // Same painted alpha expressed color-only must also flag (parity).
  const colorOnly = [
    ...planShapeItem(20, '卡组', [0, 0, 0, 0.24], 1),
    ...planShapeItem(21, '8张', [0, 0, 0, 1], 1),
  ];
  assert.equal(findByCode(scanRenderPlanAnomalies(planOf(colorOnly)), 'TEXT_OVERLAP').length, 1);
  // A painted alpha at/below the gate stays silent in real shape too.
  const faint = [
    ...planShapeItem(20, '卡组', [0, 0, 0, 0.12], 0.6),
    ...planShapeItem(21, '8张', [0, 0, 0, 1], 1),
  ];
  assert.equal(findByCode(scanRenderPlanAnomalies(planOf(faint)), 'TEXT_OVERLAP').length, 0);
});

test('non-plan shape falls back to color alpha times opacity', () => {
  // Hand-built items without the full plan shape (no role/extra/rect triple)
  // keep the color*opacity product, so an opacity-only fade still hides text.
  const items = [
    ...glyphRun({ nodeId: 20, text: '卡组', x: 10, y: 10 }),
    { kind: RENDER_KIND.GLYPH, nodeId: 21, text: '8张', rect: [10, 10, 20, 16], color: [0, 0, 0, 1], opacity: 0.1, matrix: [1, 0, 0, 1, 0, 0] },
  ];
  assert.equal(findByCode(scanRenderPlanAnomalies(planOf(items)), 'TEXT_OVERLAP').length, 0, JSON.stringify(scanRenderPlanAnomalies(planOf(items)).anomalies));
});

test('same-owner runs separated by other paint still suppress via the owner guard', () => {
  // Clustering only merges CONSECUTIVE glyphs of one run; here a foreign BOX
  // item sits between the two same-owner runs, so each run forms its own
  // line box over the same rect. Only the same-owner guard (not clustering,
  // not ancestor metadata) can suppress this pair.
  const items = [
    ...glyphRun({ nodeId: 10, text: 'ABCD', x: 10, y: 10 }),
    boxItem({ nodeId: 99, rect: [200, 200, 10, 10] }),
    ...glyphRun({ nodeId: 10, text: 'WXYZ', x: 10, y: 10 }),
  ];
  const result = scanRenderPlanAnomalies(planOf(items));
  assert.equal(findByCode(result, 'TEXT_OVERLAP').length, 0, JSON.stringify(result.anomalies));
});

test('pathological overlap storm is capped and truncated instead of exploding', () => {
  // 500 mutually-overlapping different-owner labels previously produced
  // 124,752 pair anomalies (and hung at 3000 owners). The scanner must cap
  // per-code emission and keep runtime bounded.
  const items = [];
  for (let n = 0; n < 500; n++) {
    items.push(...glyphRun({ nodeId: 1000 + n, text: `标${n}`, x: 10, y: 10 }));
  }
  const t0 = Date.now();
  const result = scanRenderPlanAnomalies(planOf(items));
  const elapsed = Date.now() - t0;
  const overlaps = findByCode(result, 'TEXT_OVERLAP');
  assert.ok(overlaps.length >= 1, 'storm must still be reported');
  assert.ok(overlaps.length <= 101, `overlap anomalies must be capped, got ${overlaps.length}`);
  // The truncated marker is the last TEXT_OVERLAP-family anomaly (DUPLICATE_TEXT
  // is emitted by a later scan, so it may follow it in the overall list).
  const family = result.anomalies.filter((a) => a.code.startsWith('TEXT_OVERLAP'));
  assert.equal(family[family.length - 1].code, 'TEXT_OVERLAP_TRUNCATED');
  assert.ok(elapsed < 5000, `storm scan took ${elapsed}ms`);
});

test('duplicate storm at distinct positions does not slow the scanner', () => {
  // 3000 same-text rows at distinct y: the duplicate union scan must bucket
  // by position instead of comparing every pair.
  const items = [];
  for (let n = 0; n < 3000; n++) {
    items.push(boxItem({ nodeId: 2000 + n, rect: [10, 10 + n * 20, 60, 16], text: '当前卡组' }));
  }
  const t0 = Date.now();
  const result = scanRenderPlanAnomalies(planOf(items));
  const elapsed = Date.now() - t0;
  assert.equal(result.ok, true, JSON.stringify(result.anomalies.slice(0, 3)));
  assert.ok(elapsed < 5000, `duplicate scan took ${elapsed}ms`);
});

test('single-glyph overlap storm streams pairs and stops past the cap', () => {
  // 3000 single-glyph owners at one rect: pair generation itself must stay
  // lazy (no materialized pair list / seen-set over ~4.5M pairs), stopping
  // after the cap plus one confirming flaggable pair.
  const items = [];
  for (let n = 0; n < 3000; n++) {
    items.push(glyphItem({ nodeId: 5000 + n, text: `x${n}`, rect: [10, 10, 20, 16] }));
  }
  const t0 = Date.now();
  const result = scanRenderPlanAnomalies(planOf(items));
  const elapsed = Date.now() - t0;
  assert.equal(findByCode(result, 'TEXT_OVERLAP').length, 100, JSON.stringify(result.anomalies.slice(0, 3)));
  const family = result.anomalies.filter((a) => a.code.startsWith('TEXT_OVERLAP'));
  assert.equal(family[family.length - 1].code, 'TEXT_OVERLAP_TRUNCATED');
  assert.ok(elapsed < 5000, `single-glyph storm scan took ${elapsed}ms`);
});

test('truncation marker requires a confirming flaggable pair past the cap', () => {
  const pair = (nodeA, nodeB, x, w, textA, textB) => [
    glyphItem({ nodeId: nodeA, text: textA, rect: [x, 10, w, 16] }),
    glyphItem({ nodeId: nodeB, text: textB, rect: [x, 10, w, 16] }),
  ];
  // Exactly two flaggable pairs, then a below-threshold candidate pair that
  // shares a grid cell (intersection 4x16 of 20x16 = 0.2 <= 0.35). Reaching
  // the cap must not by itself emit the marker.
  const atCap = [
    ...pair(1, 2, 10, 40, 'aa', 'bb'),
    ...pair(3, 4, 200, 40, 'cc', 'dd'),
    glyphItem({ nodeId: 5, text: 'ee', rect: [400, 10, 20, 16] }),
    glyphItem({ nodeId: 6, text: 'ff', rect: [416, 10, 20, 16] }),
  ];
  const atCapResult = scanRenderPlanAnomalies(planOf(atCap), { maxAnomaliesPerCode: 2 });
  assert.equal(findByCode(atCapResult, 'TEXT_OVERLAP').length, 2, JSON.stringify(atCapResult.anomalies));
  assert.equal(findByCode(atCapResult, 'TEXT_OVERLAP_TRUNCATED').length, 0, JSON.stringify(atCapResult.anomalies));
  // A third flaggable pair past the cap confirms truncation.
  const pastCap = [...atCap, ...pair(7, 8, 600, 40, 'gg', 'hh')];
  const pastCapResult = scanRenderPlanAnomalies(planOf(pastCap), { maxAnomaliesPerCode: 2 });
  assert.equal(findByCode(pastCapResult, 'TEXT_OVERLAP').length, 2, JSON.stringify(pastCapResult.anomalies));
  assert.equal(findByCode(pastCapResult, 'TEXT_OVERLAP_TRUNCATED').length, 1, JSON.stringify(pastCapResult.anomalies));
});

test('same-owner storm with distinct texts stays fast and clean', () => {
  const items = [];
  for (let n = 0; n < 300; n++) {
    items.push(glyphItem({ nodeId: 42, text: `t${n}`, rect: [10, 10, 20, 16] }));
  }
  const t0 = Date.now();
  const result = scanRenderPlanAnomalies(planOf(items));
  const elapsed = Date.now() - t0;
  assert.equal(result.ok, true, JSON.stringify(result.anomalies.slice(0, 3)));
  assert.ok(elapsed < 5000, `same-owner storm scan took ${elapsed}ms`);
});

test('3000 same-owner distinct-text mutually-overlapping boxes stay fast and clean', () => {
  // Review residual: every candidate pair is same-owner, so none can flag,
  // yet the pre-fix scan still enumerated ~4.5M pairs (4.3s measured).
  const items = [];
  for (let n = 0; n < 3000; n++) {
    items.push(glyphItem({ nodeId: 42, text: `t${n}`, rect: [10, 10, 20, 16] }));
  }
  const t0 = Date.now();
  const result = scanRenderPlanAnomalies(planOf(items));
  const elapsed = Date.now() - t0;
  assert.equal(result.ok, true, JSON.stringify(result.anomalies.slice(0, 3)));
  assert.ok(elapsed < 2000, `same-owner 3000-box scan took ${elapsed}ms`);
});

test('disjoint duplicate clusters consolidated anomaly uses group wording', () => {
  const items = [];
  for (let n = 0; n < 3; n++) items.push(boxItem({ nodeId: 50 + n, rect: [10, 10, 60, 16], text: '当前卡组' }));
  for (let n = 0; n < 3; n++) items.push(boxItem({ nodeId: 60 + n, rect: [10, 200, 60, 16], text: '当前卡组' }));
  const result = scanRenderPlanAnomalies(planOf(items));
  const dups = findByCode(result, 'DUPLICATE_TEXT');
  assert.equal(dups.length, 1, JSON.stringify(result.anomalies));
  assert.deepEqual([...dups[0].indices].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5]);
  assert.match(dups[0].detail, /overlapping groups/);
  assert.doesNotMatch(dups[0].detail, /at overlapping positions/);
});

test('alpha-hidden duplicate storm stays bounded via union-find', () => {
  const items = [];
  for (let n = 0; n < 600; n++) {
    items.push(glyphItem({ nodeId: 7000 + n, text: '当前卡组', rect: [10, 10, 40, 16], color: [0, 0, 0, 0.05] }));
  }
  const t0 = Date.now();
  const result = scanRenderPlanAnomalies(planOf(items));
  const elapsed = Date.now() - t0;
  assert.equal(findByCode(result, 'TEXT_OVERLAP').length, 0, JSON.stringify(result.anomalies.slice(0, 3)));
  assert.equal(findByCode(result, 'DUPLICATE_TEXT').length, 1, JSON.stringify(result.anomalies.slice(0, 3)));
  assert.ok(elapsed < 5000, `alpha-hidden duplicate scan took ${elapsed}ms`);
});

test('parent metadata suppresses overlap between parent and child owners', () => {
  const items = [
    ...glyphRun({ nodeId: 31, text: '父级', x: 10, y: 10 }),
    ...glyphRun({ nodeId: 30, text: '子级', x: 10, y: 10, parentId: 31 }),
  ];
  const result = scanRenderPlanAnomalies(planOf(items));
  assert.equal(findByCode(result, 'TEXT_OVERLAP').length, 0, JSON.stringify(result.anomalies));

  const viaOption = [
    ...glyphRun({ nodeId: 31, text: '父级', x: 10, y: 10 }),
    ...glyphRun({ nodeId: 30, text: '子级', x: 10, y: 10 }),
  ];
  const withMap = scanRenderPlanAnomalies(planOf(viaOption), { parentOf: new Map([[30, 31]]) });
  assert.equal(findByCode(withMap, 'TEXT_OVERLAP').length, 0, JSON.stringify(withMap.anomalies));
});

test('missing owner metadata falls back to the spatial heuristic', () => {
  const items = [
    ...glyphRun({ text: '卡组', x: 10, y: 10 }),
    ...glyphRun({ text: '8张', x: 10, y: 10 }),
  ];
  const result = scanRenderPlanAnomalies(planOf(items));
  assert.equal(findByCode(result, 'TEXT_OVERLAP').length, 1, JSON.stringify(result.anomalies));
});

test('placeholder pseudo-content boxes from different owners -> TEXT_OVERLAP', () => {
  const items = [
    boxItem({ nodeId: 40, rect: [10, 10, 80, 20], text: '标签', role: 'pseudo-content', placeholder: true }),
    boxItem({ nodeId: 41, rect: [20, 10, 80, 20], text: '数值', role: 'pseudo-content', placeholder: true }),
  ];
  const result = scanRenderPlanAnomalies(planOf(items));
  const overlaps = findByCode(result, 'TEXT_OVERLAP');
  assert.equal(overlaps.length, 1, JSON.stringify(result.anomalies));
  assert.deepEqual([...overlaps[0].indices].sort((a, b) => a - b), [0, 1]);
});

test('3 stacked identical labels -> DUPLICATE_TEXT', () => {
  const items = [
    ...glyphRun({ nodeId: 50, text: '当前卡组', x: 10, y: 10 }),
    ...glyphRun({ nodeId: 51, text: '当前卡组', x: 10, y: 10 }),
    ...glyphRun({ nodeId: 52, text: '当前卡组', x: 10, y: 10 }),
  ];
  const result = scanRenderPlanAnomalies(planOf(items));
  const dups = findByCode(result, 'DUPLICATE_TEXT');
  assert.equal(dups.length, 1, JSON.stringify(result.anomalies));
  assert.deepEqual(
    [...dups[0].indices].sort((a, b) => a - b),
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  );
});

test('duplicate detection normalizes whitespace and case', () => {
  const items = [
    boxItem({ nodeId: 60, rect: [10, 10, 60, 16], text: 'Deck' }),
    boxItem({ nodeId: 61, rect: [10, 10, 60, 16], text: '  deck ' }),
    boxItem({ nodeId: 62, rect: [10, 10, 60, 16], text: 'DECK' }),
  ];
  const result = scanRenderPlanAnomalies(planOf(items));
  assert.equal(findByCode(result, 'DUPLICATE_TEXT').length, 1, JSON.stringify(result.anomalies));
});

test('only two copies at the same spot -> no DUPLICATE_TEXT', () => {
  const items = [
    ...glyphRun({ nodeId: 50, text: '当前卡组', x: 10, y: 10 }),
    ...glyphRun({ nodeId: 50, text: '当前卡组', x: 10, y: 10 }),
  ];
  const result = scanRenderPlanAnomalies(planOf(items));
  assert.equal(findByCode(result, 'DUPLICATE_TEXT').length, 0, JSON.stringify(result.anomalies));
});

test('legit list rows with the same text at distinct y positions -> ok', () => {
  const items = [
    ...glyphRun({ nodeId: 70, text: '项目一', x: 10, y: 10 }),
    ...glyphRun({ nodeId: 70, text: '项目一', x: 10, y: 50 }),
    ...glyphRun({ nodeId: 70, text: '项目一', x: 10, y: 90 }),
  ];
  const result = scanRenderPlanAnomalies(planOf(items));
  assert.equal(result.ok, true, JSON.stringify(result.anomalies));
});

test('NaN in rect x -> NON_FINITE_GEOMETRY for that item only', () => {
  const items = [
    boxItem({ nodeId: 1, rect: [0, 0, 100, 80] }),
    glyphItem({ nodeId: 10, text: '坏', rect: [Number.NaN, 10, 10, 16] }),
    ...glyphRun({ nodeId: 11, text: '好', x: 50, y: 10 }),
  ];
  const result = scanRenderPlanAnomalies(planOf(items));
  const bad = findByCode(result, 'NON_FINITE_GEOMETRY');
  assert.equal(bad.length, 1, JSON.stringify(result.anomalies));
  assert.deepEqual(bad[0].indices, [1]);
});

test('Infinity in matrix -> NON_FINITE_GEOMETRY', () => {
  const items = [
    glyphItem({ nodeId: 10, text: '坏', rect: [10, 10, 10, 16], matrix: [1, 0, 0, 1, Number.POSITIVE_INFINITY, 0] }),
  ];
  const result = scanRenderPlanAnomalies(planOf(items));
  const bad = findByCode(result, 'NON_FINITE_GEOMETRY');
  assert.equal(bad.length, 1, JSON.stringify(result.anomalies));
  assert.deepEqual(bad[0].indices, [0]);
});

test('visible zero-size paint -> ZERO_SIZE_PAINT; invisible zero-size is ignored', () => {
  const items = [
    boxItem({ nodeId: 1, rect: [10, 10, 0, 20] }),
    glyphItem({ nodeId: 10, text: '空', rect: [30, 10, 10, 0] }),
    boxItem({ nodeId: 2, rect: [50, 10, 0, 20], color: [0, 0, 0, 0] }),
  ];
  const result = scanRenderPlanAnomalies(planOf(items));
  const zero = findByCode(result, 'ZERO_SIZE_PAINT');
  assert.deepEqual(zero.flatMap((a) => a.indices).sort((x, y) => x - y), [0, 1], JSON.stringify(result.anomalies));
});

test('malformed plans never throw and return the result shape', () => {
  const inputs = [
    null,
    undefined,
    42,
    'plan',
    {},
    { items: null },
    { items: 'nope' },
    { items: [null, undefined, 42, 'x', {}, [], { rect: 'bad', kind: 'GLYPH', text: 'x' }] },
    [],
  ];
  for (const input of inputs) {
    let result;
    assert.doesNotThrow(() => { result = scanRenderPlanAnomalies(input); }, `input: ${String(input)}`);
    assert.equal(typeof result.ok, 'boolean');
    assert.ok(Array.isArray(result.anomalies));
    assert.equal(result.ok, result.anomalies.length === 0);
  }
  assert.deepEqual(scanRenderPlanAnomalies(null), { ok: true, anomalies: [] });
});

test('malformed options fall back to defaults without throwing', () => {
  const items = [
    ...glyphRun({ nodeId: 20, text: '卡组', x: 10, y: 10 }),
    ...glyphRun({ nodeId: 21, text: '8张', x: 10, y: 10 }),
  ];
  for (const options of [null, undefined, 42, { overlapRatioThreshold: Number.NaN }, { minAlpha: 'x' }]) {
    const result = scanRenderPlanAnomalies(planOf(items), options);
    assert.equal(findByCode(result, 'TEXT_OVERLAP').length, 1, `options: ${JSON.stringify(options)}`);
  }
});

test('scanner is pure: it does not mutate the plan', () => {
  const items = [
    ...glyphRun({ nodeId: 20, text: '卡组', x: 10, y: 10 }),
    ...glyphRun({ nodeId: 21, text: '8张', x: 10, y: 10 }),
  ];
  const plan = planOf(items);
  for (const item of plan.items) Object.freeze(item);
  Object.freeze(plan.items);
  Object.freeze(plan);
  const before = JSON.stringify(plan);
  const result = scanRenderPlanAnomalies(plan);
  assert.equal(findByCode(result, 'TEXT_OVERLAP').length, 1);
  assert.equal(JSON.stringify(plan), before);
});

test('real buildRenderPlan overlapping glyphs from different owners -> TEXT_OVERLAP', () => {
  const plan = buildRealPlan({ aRect: [12, 12, 40, 16], bRect: [20, 12, 40, 16] });
  const result = scanRenderPlanAnomalies(plan);
  const overlaps = findByCode(result, 'TEXT_OVERLAP');
  assert.equal(overlaps.length, 1, JSON.stringify(result.anomalies));
});

test('textRuns-only plan (no glyph items) still scans overlap', () => {
  const plan = {
    items: [],
    textRuns: [
      { text: '标签', rect: [10, 10, 40, 16], glyphCount: 2, instanceIndex: 0, nodeId: 80 },
      { text: '数值', rect: [15, 10, 40, 16], glyphCount: 2, instanceIndex: 2, nodeId: 81 },
    ],
  };
  const result = scanRenderPlanAnomalies(plan);
  assert.equal(findByCode(result, 'TEXT_OVERLAP').length, 1, JSON.stringify(result.anomalies));
});

test('non-text paint items never trigger text anomalies', () => {
  const items = [
    boxItem({ nodeId: 1, rect: [0, 0, 100, 100], color: [1, 0, 0, 1] }),
    boxItem({ nodeId: 2, rect: [0, 0, 100, 100], color: [0, 1, 0, 1] }),
    { kind: RENDER_KIND.TEXTURE_QUAD, role: 'image', nodeId: 3, rect: [0, 0, 100, 100], color: [1, 1, 1, 1], opacity: 1, matrix: [1, 0, 0, 1, 0, 0] },
  ];
  const result = scanRenderPlanAnomalies(planOf(items));
  assert.equal(result.ok, true, JSON.stringify(result.anomalies));
});

test('frequent sparse text with a dense stacked group of the same text -> DUPLICATE_TEXT', () => {
  // >cap sparse copies of one text (a legit list at distinct y) plus three
  // copies of the SAME text stacked on one spot. The pre-candidate guard
  // must shed only the sparse copies; shedding the whole text because its
  // total count exceeds the cap would hide the real duplicate group.
  const items = [];
  for (let n = 0; n < 150; n++) {
    items.push(boxItem({ nodeId: 3000 + n, rect: [10, 1000 + n * 20, 60, 16], text: '当前卡组' }));
  }
  for (let n = 0; n < 3; n++) {
    items.push(boxItem({ nodeId: 9000 + n, rect: [10, 10, 60, 16], text: '当前卡组' }));
  }
  const result = scanRenderPlanAnomalies(planOf(items));
  const dups = findByCode(result, 'DUPLICATE_TEXT');
  assert.equal(dups.length, 1, JSON.stringify(result.anomalies.slice(0, 5)));
  assert.deepEqual([...dups[0].indices].sort((a, b) => a - b), [150, 151, 152], JSON.stringify(result.anomalies));
});

test('frequent sparse different text does not shed a dense duplicate group', () => {
  // 150 sparse rows of one text exceed the anomaly cap; a different text
  // stacked three times must still be scanned for duplicates.
  const items = [];
  for (let n = 0; n < 150; n++) {
    items.push(boxItem({ nodeId: 3000 + n, rect: [10, 1000 + n * 20, 60, 16], text: 'rowitem' }));
  }
  for (let n = 0; n < 3; n++) {
    items.push(boxItem({ nodeId: 9000 + n, rect: [10, 10, 60, 16], text: '当前卡组' }));
  }
  const result = scanRenderPlanAnomalies(planOf(items));
  const dups = findByCode(result, 'DUPLICATE_TEXT');
  assert.equal(dups.length, 1, JSON.stringify(result.anomalies.slice(0, 5)));
  assert.deepEqual([...dups[0].indices].sort((a, b) => a - b), [150, 151, 152], JSON.stringify(result.anomalies));
});

test('10k sparse same-text rows stay clean and fast', () => {
  const items = [];
  for (let n = 0; n < 10000; n++) {
    items.push(boxItem({ nodeId: 4000 + n, rect: [10, 10 + n * 20, 60, 16], text: '当前卡组' }));
  }
  const t0 = Date.now();
  const result = scanRenderPlanAnomalies(planOf(items));
  const elapsed = Date.now() - t0;
  assert.equal(result.ok, true, JSON.stringify(result.anomalies.slice(0, 3)));
  assert.ok(elapsed < 5000, `10k sparse row scan took ${elapsed}ms`);
});

test('every anomaly carries code/detail/indices and ok mirrors emptiness', () => {
  const items = [
    glyphItem({ nodeId: 10, text: '坏', rect: [Number.NaN, 0, 10, 10] }),
    ...glyphRun({ nodeId: 20, text: '卡组', x: 10, y: 10 }),
    ...glyphRun({ nodeId: 21, text: '8张', x: 10, y: 10 }),
  ];
  const result = scanRenderPlanAnomalies(planOf(items));
  assert.equal(result.ok, false);
  assert.ok(result.anomalies.length >= 2);
  for (const anomaly of result.anomalies) {
    assert.equal(typeof anomaly.code, 'string');
    assert.ok(anomaly.code.length > 0);
    assert.equal(typeof anomaly.detail, 'string');
    assert.ok(Array.isArray(anomaly.indices));
    assert.ok(anomaly.indices.every((i) => Number.isInteger(i) && i >= 0));
  }
});

test('orphan textRuns only plan with 2 duplicated copies is clean', () => {
  const runs = [
    { text: 'rr', rect: [10, 10, 40, 16], instanceIndex: 500 },
    { text: 'rr', rect: [10, 10, 40, 16], instanceIndex: 501 },
  ];
  const result = scanRenderPlanAnomalies({ items: [], textRuns: runs });
  const dups = result.anomalies.filter((a) => a.code === 'DUPLICATE_TEXT');
  assert.deepEqual(dups, [], JSON.stringify(result.anomalies));
});

test('orphan textRuns only plan with 3 duplicated copies reports once with exact indices', () => {
  const runs = [
    { text: 'rr', rect: [10, 10, 40, 16], instanceIndex: 501 },
    { text: 'rr', rect: [10, 10, 40, 16], instanceIndex: 500 },
    { text: 'rr', rect: [10, 10, 40, 16], instanceIndex: 502 },
  ];
  const result = scanRenderPlanAnomalies({ items: [], textRuns: runs });
  const dups = result.anomalies.filter((a) => a.code === 'DUPLICATE_TEXT');
  assert.equal(dups.length, 1, JSON.stringify(result.anomalies));
  assert.deepEqual(dups[0].indices, [500, 501, 502]);
  assert.ok(dups[0].detail.includes('painted 3 times'), dups[0].detail);
});

test('orphan box-only identical pairs stay clean and duplicates keep exact indices', () => {
  // Same-instance orphan entries (including identical copies that the
  // overlap grouper collapses) must not fabricate extra duplicate copies.
  const clean = scanRenderPlanAnomalies({
    items: [],
    textRuns: [
      { text: 'rr', rect: [10, 10, 40, 16], instanceIndex: 500, ownerId: 1 },
      { text: 'rr', rect: [10, 10, 40, 16], instanceIndex: 501, ownerId: 1 },
    ],
  });
  assert.deepEqual(clean.anomalies.filter((a) => a.code === 'DUPLICATE_TEXT'), []);
  const flagged = scanRenderPlanAnomalies({
    items: [],
    textRuns: [500, 501, 502].map((instanceIndex) => ({
      text: 'rr',
      rect: [10, 10, 40, 16],
      instanceIndex,
      ownerId: 9,
    })),
  });
  const dups = flagged.anomalies.filter((a) => a.code === 'DUPLICATE_TEXT');
  assert.equal(dups.length, 1, JSON.stringify(flagged.anomalies));
  assert.deepEqual(dups[0].indices, [500, 501, 502]);
});

test('orphan textRuns with no instanceIndex: 2 copies stay clean, 3 copies report exactly 3', () => {
  // Runs without a valid instanceIndex become orphan boxes with sentinel
  // index -1; scanDuplicateText must not re-add them as second candidates.
  const two = scanRenderPlanAnomalies({
    items: [],
    textRuns: [
      { text: 'rr', rect: [10, 10, 40, 16] },
      { text: 'rr', rect: [10, 10, 40, 16] },
    ],
  });
  assert.deepEqual(
    two.anomalies.filter((a) => a.code === 'DUPLICATE_TEXT'),
    [],
    JSON.stringify(two.anomalies),
  );
  const three = scanRenderPlanAnomalies({
    items: [],
    textRuns: [
      { text: 'rr', rect: [10, 10, 40, 16] },
      { text: 'rr', rect: [10, 10, 40, 16] },
      { text: 'rr', rect: [10, 10, 40, 16] },
    ],
  });
  const dups = three.anomalies.filter((a) => a.code === 'DUPLICATE_TEXT');
  assert.equal(dups.length, 1, JSON.stringify(three.anomalies));
  assert.ok(dups[0].detail.includes('painted 3 times'), dups[0].detail);
  assert.deepEqual(dups[0].indices, []);
});

test('orphan textRuns with invalid instanceIndex and mixed indexed copies count exactly', () => {
  // Invalid/negative instanceIndex also maps to the -1 sentinel; mixed
  // indexed + sentinel copies of one text must count real copies only.
  const invalid = scanRenderPlanAnomalies({
    items: [],
    textRuns: [
      { text: 'rr', rect: [10, 10, 40, 16], instanceIndex: -2 },
      { text: 'rr', rect: [10, 10, 40, 16], instanceIndex: 'x' },
    ],
  });
  assert.deepEqual(
    invalid.anomalies.filter((a) => a.code === 'DUPLICATE_TEXT'),
    [],
    JSON.stringify(invalid.anomalies),
  );
  const mixed = scanRenderPlanAnomalies({
    items: [],
    textRuns: [
      { text: 'rr', rect: [10, 10, 40, 16], instanceIndex: 500 },
      { text: 'rr', rect: [10, 10, 40, 16] },
    ],
  });
  assert.deepEqual(
    mixed.anomalies.filter((a) => a.code === 'DUPLICATE_TEXT'),
    [],
    JSON.stringify(mixed.anomalies),
  );
  const mixedThree = scanRenderPlanAnomalies({
    items: [],
    textRuns: [
      { text: 'rr', rect: [10, 10, 40, 16], instanceIndex: 500 },
      { text: 'rr', rect: [10, 10, 40, 16] },
      { text: 'rr', rect: [10, 10, 40, 16] },
    ],
  });
  const dups = mixedThree.anomalies.filter((a) => a.code === 'DUPLICATE_TEXT');
  assert.equal(dups.length, 1, JSON.stringify(mixedThree.anomalies));
  assert.ok(dups[0].detail.includes('painted 3 times'), dups[0].detail);
  assert.deepEqual(dups[0].indices, [500]);
});
