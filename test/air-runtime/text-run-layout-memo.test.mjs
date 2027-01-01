// M858: provideTextRuns memoizes unchanged per-node options-first layoutText calls.
// Pure Node; helpers are self-contained here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';

const CORE_WASM = new Uint8Array(readFileSync(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
));
const CORE_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
const CORE_BINDING = { exports: CORE_INSTANCE.exports, memory: CORE_INSTANCE.exports.memory };

function honestLayoutText(opts) {
  const txt = String(opts.text ?? '');
  const fontSize = opts.font && Number.isFinite(opts.font.sizePx) ? opts.font.sizePx : 13;
  const maxW = typeof opts.maxWidth === 'number' && Number.isFinite(opts.maxWidth) ? opts.maxWidth : Infinity;
  const lh = Number.isFinite(opts.lineHeightPx) && opts.lineHeightPx > 0 ? opts.lineHeightPx : fontSize * 1.2;
  const lines = [];
  let cur = '';
  let w = 0;
  for (const ch of [...txt]) {
    const adv = ch === ' ' ? 4 : 12;
    if (cur !== '' && w + adv > maxW + 1e-4) { lines.push({ s: cur, w }); cur = ''; w = 0; if (ch === ' ') continue; }
    cur += ch; w += adv;
  }
  lines.push({ s: cur, w });
  return {
    text: txt,
    visualText: txt,
    lines: lines.map((l, i) => ({
      text: l.s, width: l.w, height: lh, baselineY: i * lh + lh - 4, x: 0, y: i * lh, lineIndex: i,
      glyphs: [...l.s].map((c, j) => ({ char: c, codePoint: c.codePointAt(0), x: j * 12, advancePx: 12 })),
    })),
  };
}

function makeFontEngine(counts) {
  return {
    font: { family: 'MemoMock', sizePx: 13 },
    atlas: { getGlyph() { return { u0: 0.01, v0: 0.02, u1: 0.03, v1: 0.04, pageIndex: 0, width: 12, height: 12, penOffsetX: 0, baselineY: 12 }; } },
    layoutText(opts) {
      counts.calls.push(opts);
      counts.byText.set(opts.text, (counts.byText.get(opts.text) || 0) + 1);
      return honestLayoutText(opts);
    },
    emitGlyphQuads({ lines = [], originX = 0, originY = 0 }) {
      const out = [];
      for (const l of lines) for (const g of l.glyphs || []) {
        out.push({ x: originX + g.x, y: originY + (l.y || 0), w: 12, h: 12, u0: 0.01, v0: 0.02, u1: 0.03, v1: 0.04, pageIndex: 0 });
      }
      return out;
    },
  };
}

function createRig({ textA = 'Alpha Bravo Charlie Delta', textB = 'Sibling text', blockAWidth = 200, fontSizeA = 13 } = {}) {
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [] };
  const blockA = { nodeType: 1, nodeId: 2, tagName: 'DIV', childNodes: [], parentNode: root };
  const blockB = { nodeType: 1, nodeId: 3, tagName: 'DIV', childNodes: [], parentNode: root };
  const tA = { nodeType: 3, nodeId: 4, textContent: textA, parentNode: blockA };
  const tB = { nodeType: 3, nodeId: 5, textContent: textB, parentNode: blockB };
  root.childNodes = [blockA, blockB];
  blockA.childNodes = [tA];
  blockB.childNodes = [tB];
  const tables = createSideTables();
  const rows = new Map([
    [root, encodeStyleRecordV2({ display: 'block', width: 600, height: 200 })],
    [blockA, encodeStyleRecordV2({ display: 'block', width: blockAWidth, height: 40, fontSize: fontSizeA, lineHeight: '20px' })],
    [blockB, encodeStyleRecordV2({ display: 'block', width: 200, height: 40, fontSize: 13, lineHeight: '20px' })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 600, h: 200, contentW: 600 }],
    [blockA, { x: 0, y: 0, w: blockAWidth, h: 40, contentW: blockAWidth }],
    [blockB, { x: 0, y: 50, w: 200, h: 40, contentW: 200 }],
    [tA, { x: 0, y: 0, w: 100, h: 20 }],
    [tB, { x: 0, y: 50, w: 100, h: 20 }],
  ]);
  const counts = { calls: [], byText: new Map() };
  const deps = {
    renderPlanCore: CORE_BINDING,
    styleResolver: {
      styleOf: (n) => rows.get(n) || (n.nodeType === 3 ? rows.get(n.parentNode) || null : null),
      resolveTree: () => ({ styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables }),
      resolveDirty: (records) => ({
        styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables,
        recomputedNodes: Array.isArray(records) ? records.map((r) => r && r.node).filter(Boolean) : [...rows.keys()],
        recomputedCount: rows.size,
      }),
      getStyleRecordV2: (n) => rows.get(n) || (n.nodeType === 3 ? rows.get(n.parentNode) || null : null),
      getStyleRecordV2SideTables: () => tables,
      getBoxExtras: () => null,
    },
    layoutEngine: { layoutTree: () => ({ layoutOf: (n) => boxes.get(n) || null }) },
    fontEngine: makeFontEngine(counts),
    renderer: {
      drawPlan(input) {
        drawLogs.push(input);
        return { drawCalls: 1, instanceCount: input.count, textureUploads: 0 };
      },
    },
    composite: { composite() {} },
    viewport: { width: 800, height: 600 },
  };
  const drawLogs = [];
  const runtime = createAirRuntime(deps);
  runtime.init({ root });
  return { runtime, deps, rows, boxes, tables, tA, tB, blockA, counts, drawLogs };
}

function summarizePlan(plan) {
  const runs = (plan.textRuns || []).map((r) => ({ text: r.text, rect: r.rect.slice(), glyphCount: r.glyphCount, nodeId: r.nodeId }));
  const glyphs = plan.items
    .filter((i) => i.kind === RENDER_KIND.GLYPH)
    .map((g) => ({ nodeId: g.nodeId, rect: g.rect.map((v) => Math.round(v * 100) / 100) }));
  return { runs, glyphs };
}

test('M858 memo: unchanged text nodes skip layoutText across repeated plan builds', () => {
  const rig = createRig();
  assert.equal(rig.runtime.renderFrame(16).rendered, true);
  assert.equal(rig.counts.byText.get('Alpha Bravo Charlie Delta'), 1);
  assert.equal(rig.counts.byText.get('Sibling text'), 1);
  const first = summarizePlan(rig.drawLogs.at(-1));
  const buildsAfterFirst = rig.runtime.getStats().planBuilds;
  for (let i = 1; i <= 3; i += 1) {
    rig.runtime.markRenderOnlyDirty('overlay-' + i);
    assert.equal(rig.runtime.renderFrame(16 + i * 16).rendered, true);
  }
  assert.equal(rig.runtime.getStats().planBuilds, buildsAfterFirst + 3, 'every render-only frame rebuilt the plan');
  assert.equal(rig.counts.byText.get('Alpha Bravo Charlie Delta'), 1, 'unchanged node A hit the memo (no extra layoutText)');
  assert.equal(rig.counts.byText.get('Sibling text'), 1, 'unchanged node B hit the memo (no extra layoutText)');
  assert.deepEqual(summarizePlan(rig.drawLogs.at(-1)), first, 'memo hits reproduce the first build output');
  rig.runtime.stop();
});

test('M858 memo: text, style and container-width changes invalidate only the affected node and match an uncached fresh runtime', () => {
  const rig = createRig();
  rig.runtime.renderFrame(16);
  // 1) text change on node A only
  rig.tA.textContent = 'Changed words for A now';
  assert.equal(rig.runtime.renderFrame(32).rendered, true);
  assert.equal(rig.counts.byText.get('Changed words for A now'), 1);
  assert.equal(rig.counts.byText.get('Sibling text'), 1, 'untouched node B stayed cached');
  const freshAfterText = createRig({ textA: 'Changed words for A now' });
  freshAfterText.runtime.renderFrame(16);
  assert.deepEqual(summarizePlan(rig.drawLogs.at(-1)), summarizePlan(freshAfterText.drawLogs.at(-1)));
  freshAfterText.runtime.stop();

  // 2) style change (fontSize in the v2 row) on node A only
  rig.rows.set(rig.blockA, encodeStyleRecordV2({ display: 'block', width: 200, height: 40, fontSize: 17, lineHeight: '20px' }));
  rig.runtime.markRenderOnlyDirty('restyle');
  assert.equal(rig.runtime.renderFrame(48).rendered, true);
  assert.equal(rig.counts.byText.get('Changed words for A now'), 2, 'style change invalidated A');
  assert.equal(rig.counts.byText.get('Sibling text'), 1, 'untouched node B stayed cached');
  const freshAfterStyle = createRig({ textA: 'Changed words for A now', fontSizeA: 17 });
  freshAfterStyle.runtime.renderFrame(16);
  assert.deepEqual(summarizePlan(rig.drawLogs.at(-1)), summarizePlan(freshAfterStyle.drawLogs.at(-1)));
  freshAfterStyle.runtime.stop();

  // 3) narrower container width on node A only
  rig.rows.set(rig.blockA, encodeStyleRecordV2({ display: 'block', width: 80, height: 40, fontSize: 17, lineHeight: '20px' }));
  rig.boxes.set(rig.blockA, { x: 0, y: 0, w: 80, h: 40, contentW: 80 });
  rig.runtime.markRenderOnlyDirty('narrow');
  assert.equal(rig.runtime.renderFrame(64).rendered, true);
  assert.equal(rig.counts.byText.get('Changed words for A now'), 3, 'narrower maxWidth invalidated A');
  assert.equal(rig.counts.byText.get('Sibling text'), 1, 'untouched node B stayed cached');
  const freshAfterNarrow = createRig({ textA: 'Changed words for A now', fontSizeA: 17, blockAWidth: 80 });
  freshAfterNarrow.runtime.renderFrame(16);
  assert.deepEqual(summarizePlan(rig.drawLogs.at(-1)), summarizePlan(freshAfterNarrow.drawLogs.at(-1)));
  freshAfterNarrow.runtime.stop();
  rig.runtime.stop();
});

test('M858 memo: wide-retry container shrink invalidates the cached single-line result', () => {
  // Flex parent => anonymous flex item text: layoutOptionsFor wraps at the item box
  // width (60) then the M720 wide retry widens to the flex container content width.
  const tables = createSideTables();
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [] };
  const flex = { nodeType: 1, nodeId: 2, tagName: 'DIV', childNodes: [], parentNode: root };
  const t = { nodeType: 3, nodeId: 3, textContent: 'BRICK BREAKER', parentNode: flex };
  root.childNodes = [flex];
  flex.childNodes = [t];
  const rows = new Map([
    [root, encodeStyleRecordV2({ display: 'block', width: 1000, height: 900 })],
    [flex, encodeStyleRecordV2({ display: 'flex', flexDirection: 'row', fontSize: 13, lineHeight: '18px', height: 40 })],
  ]);
  const flexBox = { x: 50, y: 10, w: 600, h: 40, contentW: 600 };
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 1000, h: 900, contentW: 1000 }],
    [flex, flexBox],
    [t, { x: 80, y: 20, w: 60, h: 20, lines: [{ x: 80, y: 20, w: 60, h: 18 }] }],
  ]);
  const counts = { calls: [], byText: new Map() };
  const draws = [];
  const runtime = createAirRuntime({
    renderPlanCore: CORE_BINDING,
    styleResolver: {
      styleOf: (n) => rows.get(n) || (n.nodeType === 3 ? rows.get(n.parentNode) || null : null),
      resolveTree: () => ({ styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables }),
      resolveDirty: () => ({ styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables, recomputedNodes: [...rows.keys()], recomputedCount: rows.size }),
      getStyleRecordV2: (n) => rows.get(n) || (n.nodeType === 3 ? rows.get(n.parentNode) || null : null),
      getStyleRecordV2SideTables: () => tables,
      getBoxExtras: () => null,
    },
    layoutEngine: { layoutTree: () => ({ layoutOf: (n) => boxes.get(n) || null }) },
    fontEngine: makeFontEngine(counts),
    renderer: { drawPlan(input) { draws.push(input); return { drawCalls: 1, instanceCount: input.count, textureUploads: 0 }; } },
    composite: { composite() {} },
    viewport: { width: 1000, height: 900 },
  });
  runtime.init({ root });
  runtime.renderFrame(16);
  const initialCalls = counts.byText.get('BRICK BREAKER');
  assert.equal(initialCalls, 2, 'first build: narrow 60px attempt plus wide retry at the 600px flex container');
  assert.equal(counts.calls.some((c) => c.maxWidth === 600), true, 'wide retry ran at the flex container width');
  assert.deepEqual(draws.at(-1).textRuns.map((r) => r.glyphCount), [13], 'wide retry produced the single-line result');
  runtime.markRenderOnlyDirty('same-container');
  runtime.renderFrame(32);
  assert.equal(counts.byText.get('BRICK BREAKER'), initialCalls, 'unchanged container width reused the wide-retry result');
  flexBox.w = 80; flexBox.contentW = 80;
  runtime.markRenderOnlyDirty('shrink-container');
  runtime.renderFrame(48);
  assert.equal(counts.byText.get('BRICK BREAKER'), initialCalls + 2, 'narrowed flex container invalidated the cached wide retry');
  assert.equal(counts.calls.at(-1).maxWidth, 80, 'wide retry re-ran against the narrowed 80px flex container');
  assert.deepEqual(draws.at(-1).textRuns.map((r) => r.glyphCount), [12], 'narrowed re-wrap drops the boundary space glyph');
  const ys = new Set(draws.at(-1).items.filter((i) => i.kind === RENDER_KIND.GLYPH).map((g) => Math.round(g.rect[1] * 100) / 100));
  assert.equal(ys.size > 1, true, 'narrowed container re-wrapped into multiple rows: ' + [...ys].join(','));
  runtime.stop();
});

test('M858 memo: provider rebind bypasses the old closure cache and returns the new provider output', () => {
  const rig = createRig();
  rig.runtime.renderFrame(16);
  const first = summarizePlan(rig.drawLogs.at(-1));
  const counts2 = { calls: [], byText: new Map() };
  const alt = makeFontEngine(counts2);
  let altCalls = 0;
  rig.deps.fontEngine = {
    font: alt.font,
    atlas: alt.atlas,
    layoutText(opts) {
      altCalls += 1;
      const res = honestLayoutText(opts);
      for (const line of res.lines) { line.width += 5; line.glyphs.push({ char: '!', codePoint: 33, x: 900, advancePx: 12 }); }
      return res;
    },
    emitGlyphQuads: alt.emitGlyphQuads,
  };
  rig.runtime.markRenderOnlyDirty('swap-font');
  assert.equal(rig.runtime.renderFrame(32).rendered, true);
  assert.ok(altCalls >= 1, 'rebound provider method was invoked');
  const after = summarizePlan(rig.drawLogs.at(-1));
  assert.notDeepEqual(after, first, 'new provider output replaced cached runs');
  const firstGlyphA = first.glyphs.filter((g) => g.nodeId === 4).length;
  const glyphA = after.glyphs.filter((g) => g.nodeId === 4).length;
  assert.ok(glyphA > firstGlyphA, `extra quads from the rebound provider reached the plan (${firstGlyphA} -> ${glyphA})`);
  rig.runtime.stop();
});
