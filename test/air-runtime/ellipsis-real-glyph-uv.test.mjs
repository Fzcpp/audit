// M1439: `text-overflow: ellipsis` paint must render the genuine U+2026 glyph and use the pen
// advance (not the padded cell width) to pick the prefix. The painted run is the layout prefix
// plus a trailing quad whose UVs/page/shape/advance come from the real U+2026 glyph — resolved by
// shaping a synthetic "……" text node through the text provider once per font style per plan
// (memoized) — instead of reusing an overflowing letter's bitmap.
//
// Two harnesses:
//   - deterministic fake textRunsProvider emitting realistic M514 quads (non-enumerable codePoint,
//     14px padded cell with penOffsetX -2, 10px shaper advance) so the tests assert the exact
//     UV/codepoint of every painted glyph, count synthetic probes, and prove cell-vs-pen math;
//   - a real fontEngine harness (`createAssemblyFontEngine` + the real FontShaper wasm + the
//     deterministic fixture TTF) shaped through buildRenderPlan, so the appended ellipsis quad is
//     cross-checked against an independently shaped "ABCDE…" run and the synthetic probe memo is
//     counted through the real shaper. (No air-assembly test helpers: air-runtime test files may
//     only import node: and src/air-{contracts,runtime,style,assembly} modules.)
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { RENDER_KIND } from '../../src/air-contracts/index.mjs';
import { buildRenderPlan } from '../../src/air-runtime/render-plan.mjs';
import { createAssemblyFontEngine } from '../../src/air-assembly/font-engine.mjs';

const ELLIPSIS = '…';
const ELLIPSIS_CODE_POINT = 0x2026;
const CPS = [65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 8230];

// Distinct UV rect per code point so a test can read the painted glyph's identity straight off the
// quad UVs (U+2026 = 0.0823 never collides with A..J = 0.00065..0.00074).
function uvForCodePoint(codePoint) {
  return [codePoint / 100000, 0.25, (codePoint + 0.5) / 100000, 0.5];
}

// Realistic M514 emitGlyphQuads quad: padded cell (penOffsetX = -bearing) with non-enumerable
// pageIndex/codePoint, exactly like air-font's makeContractObject quads.
function quadFor(codePoint, penX, {
  cellWidth = 14,
  cellHeight = 14,
  bearing = 2,
  y = -3,
  page = 0,
} = {}) {
  const uv = uvForCodePoint(codePoint);
  const quad = {
    x: penX - bearing,
    y,
    w: cellWidth,
    h: cellHeight,
    u0: uv[0],
    v0: uv[1],
    u1: uv[2],
    v1: uv[3],
    color: [0.25, 0.5, 0.75, 1],
    clipRect: null,
  };
  Object.defineProperty(quad, 'pageIndex', { value: page, enumerable: false, configurable: true, writable: true });
  Object.defineProperty(quad, 'codePoint', { value: codePoint, enumerable: false, configurable: true, writable: true });
  return quad;
}

// Deterministic textRunsProvider: pen advance 10px (or 10 + letterSpacing), padded cell 14px wide
// shifted left by 2px (penOffsetX -2). Tracks synthetic "……" probe calls separately from real runs.
function makeRealisticProvider({ advance = 10, letterSpacing = 0, cellWidth = 14, cellHeight = 14, bearing = 2 } = {}) {
  const step = advance + letterSpacing;
  const state = { probeCalls: 0, runCalls: 0 };
  function glyphsFor(text, originX, originY) {
    return Array.from(text).map((ch, i) => {
      const quad = quadFor(ch.codePointAt(0), i * step, { cellWidth, cellHeight, bearing });
      quad.x += originX;
      quad.y += originY;
      return quad;
    });
  }
  function provider(node, ctx) {
    if (!node || node.nodeType !== 3) return null;
    const text = typeof node.textContent === 'string' ? node.textContent : '';
    const rect = ctx && ctx.rect ? ctx.rect : { x: 0, y: 0, w: Math.max(1, Array.from(text).length * step), h: cellHeight };
    const originX = Number.isFinite(rect.x) ? rect.x : 0;
    const originY = Number.isFinite(rect.y) ? rect.y : 0;
    const isProbe = node.tagName === '#TEXT' || text === `${ELLIPSIS}${ELLIPSIS}`;
    if (isProbe) state.probeCalls += 1;
    else state.runCalls += 1;
    return {
      runs: [{
        text,
        rect: [originX, originY, Number.isFinite(rect.w) ? rect.w : rect.width, Number.isFinite(rect.h) ? rect.h : rect.height],
        glyphs: glyphsFor(text, originX, originY),
      }],
    };
  }
  return { provider, state };
}

function makeFakeScene({
  texts = ['ABCDEFGHIJ'],
  containerStyle = {},
  styleFor = null,
  layoutBoxFor = null,
  provider = null,
  rowHeight = 20,
} = {}) {
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [] };
  const boxes = [];
  const textNodes = [];
  const rects = new Map([[root, { x: 0, y: 0, width: 300, height: Math.max(200, texts.length * rowHeight) }]]);
  const styles = new Map([[root, {}]]);
  texts.forEach((text, index) => {
    const rowY = index * rowHeight;
    const textNode = { nodeType: 3, nodeId: 1000 + index * 2, textContent: text };
    const box = { nodeId: 1001 + index * 2, tagName: 'DIV', childNodes: [textNode] };
    root.childNodes.push(box);
    boxes.push(box);
    textNodes.push(textNode);
    rects.set(box, { x: 0, y: rowY, width: 60, height: 14 });
    rects.set(textNode, layoutBoxFor
      ? layoutBoxFor(index, text, rowY)
      : { x: 0, y: rowY, width: 100, height: 14, contentW: 60, ellipsis: true });
    const baseStyle = {
      color: [0.1, 0.1, 0.1, 1],
      fontSize: 10,
      whiteSpace: 'nowrap',
      overflowX: 'hidden',
      ...containerStyle,
    };
    styles.set(box, styleFor ? { ...baseStyle, ...styleFor(index, text, rowY) } : baseStyle);
  });
  const styleOf = (node) => styles.get(node) || null;
  const layoutOf = (node) => rects.get(node) || null;
  const textRunsProvider = provider || (() => ({ runs: [] }));
  return { root, boxes, textNodes, styleOf, layoutOf, textRunsProvider };
}

function buildFakePlan(scene) {
  return buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    textRunsProvider: scene.textRunsProvider,
    viewport: { width: 300, height: 200 },
  });
}

function glyphItems(plan) {
  return plan.items.filter((item) => item.kind === RENDER_KIND.GLYPH);
}

function assertUvMatches(actual, expected, label, tolerance = 1e-6) {
  assert.equal(actual.length, 4, `${label}: four UV coordinates`);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) < tolerance, `${label}[${i}]: ${actual[i]} vs ${expected[i]}`);
  }
}

// ---------------------------------------------------------------------------
// Deterministic fake provider tests
// ---------------------------------------------------------------------------

test('M1439 fake provider: pen fit keeps 5 prefix glyphs and appends the real U+2026 UV (cell width 14 vs advance 10)', () => {
  const { provider, state } = makeRealisticProvider();
  const scene = makeFakeScene({ provider });
  const plan = buildFakePlan(scene);
  const glyphs = glyphItems(plan);
  assert.equal(glyphs.length, 6, '5 prefix glyphs (ABCDE) + U+2026; cell-width fit would keep only 4');
  // Original prefix quads (cell x = pen - 2): A..E at -2, 8, 18, 28, 38; appended U+2026 at pen 50 - 2.
  assert.deepEqual(glyphs.map((g) => g.rect), [
    [-2, -3, 14, 14],
    [8, -3, 14, 14],
    [18, -3, 14, 14],
    [28, -3, 14, 14],
    [38, -3, 14, 14],
    [48, -3, 14, 14],
  ]);
  for (let i = 0; i < 5; i += 1) {
    assertUvMatches(glyphs[i].glyphUvs, uvForCodePoint(65 + i), `prefix glyph ${i} UV`);
    assert.equal(glyphs[i].textureRef, 0);
  }
  assertUvMatches(glyphs[5].glyphUvs, uvForCodePoint(ELLIPSIS_CODE_POINT), 'appended ellipsis UV');
  for (let cp = 70; cp <= 74; cp += 1) {
    assert.notEqual(glyphs[5].glyphUvs[0], uvForCodePoint(cp)[0], `ellipsis UV != U+${cp.toString(16)} UV`);
  }
  assert.equal(glyphs[5].textureRef, 0);
  assert.ok(glyphs.every((g) => g.ellipsis === true), 'truncated glyph items carry ellipsis:true');
  assert.equal(plan.textRuns.length, 1);
  assert.equal(plan.textRuns[0].text, `ABCDE${ELLIPSIS}`);
  assert.equal(plan.textRuns[0].glyphCount, 6);
  assert.equal(plan.textRuns[0].ellipsis, true);
  assert.equal(state.probeCalls, 1, 'synthetic "……" probe called once');
  assert.equal(state.runCalls, 1);
});

test('M1439 fake provider: letter-spacing stretches the probe advance and shrinks the prefix like layout', () => {
  const { provider, state } = makeRealisticProvider({ letterSpacing: 2 });
  const scene = makeFakeScene({
    containerStyle: { letterSpacing: 2 },
    provider,
  });
  const plan = buildFakePlan(scene);
  const glyphs = glyphItems(plan);
  // step 12: penRight(4) = 48, + ellipsis advance 12 = 60 fits; penRight(5) = 60 + 12 = 72 > 60.
  assert.equal(glyphs.length, 5, '4 prefix glyphs + U+2026');
  assert.deepEqual(glyphs.map((g) => g.rect[0]), [-2, 10, 22, 34, 46]);
  assertUvMatches(glyphs[4].glyphUvs, uvForCodePoint(ELLIPSIS_CODE_POINT), 'appended ellipsis UV');
  assert.equal(plan.textRuns[0].text, `ABCD${ELLIPSIS}`);
  assert.equal(plan.textRuns[0].glyphCount, 5);
  assert.equal(state.probeCalls, 1);
});

test('M1439 fake provider: a run already ending in U+2026 is kept without appending a second ellipsis', () => {
  const { provider, state } = makeRealisticProvider();
  const scene = makeFakeScene({ texts: [`ABCDE${ELLIPSIS}`], provider });
  const plan = buildFakePlan(scene);
  const glyphs = glyphItems(plan);
  assert.equal(glyphs.length, 6, 'provider-shaped "ABCDE…" run is not re-ellipsized to 7 glyphs');
  assertUvMatches(glyphs[5].glyphUvs, uvForCodePoint(ELLIPSIS_CODE_POINT), 'already-present ellipsis UV');
  assert.equal(plan.textRuns[0].text, `ABCDE${ELLIPSIS}`, 'never "ABCDE……"');
  assert.equal(plan.textRuns[0].glyphCount, 6);
  assert.ok(glyphs.every((g) => g.ellipsis === true));
  assert.equal(state.probeCalls, 1, 'advance of the already-present ellipsis measured via the memoized probe');
  assert.equal(state.runCalls, 1);
});

test('M1439 fake provider: existing U+2026 mid-run is reused without probing when its advance is measurable', () => {
  const { provider, state } = makeRealisticProvider();
  const scene = makeFakeScene({ texts: [`AB${ELLIPSIS}CDEFGHIJ`], provider });
  const plan = buildFakePlan(scene);
  const glyphs = glyphItems(plan);
  assert.equal(glyphs.length, 6, 'A B … C D + trailing ellipsis');
  assertUvMatches(glyphs[2].glyphUvs, uvForCodePoint(ELLIPSIS_CODE_POINT), 'mid-run literal ellipsis UV');
  assertUvMatches(glyphs[5].glyphUvs, uvForCodePoint(ELLIPSIS_CODE_POINT), 'trailing ellipsis UV');
  assert.deepEqual(glyphs.map((g) => g.rect[0]), [-2, 8, 18, 28, 38, 48]);
  assert.equal(plan.textRuns[0].text, `AB${ELLIPSIS}CD${ELLIPSIS}`);
  assert.equal(state.probeCalls, 0, 'advance measured from the following glyph; no synthetic probe needed');
});

test('M1439 fake provider: layout ellipsisText pins the prefix; non-enumerable lines[0].text is the fallback channel', () => {
  // ellipsisText wins over a longer pen-fit prefix (paint mirrors layout's chosen prefix).
  const pinned = makeFakeScene({
    provider: makeRealisticProvider().provider,
    layoutBoxFor: (index, text, rowY) => ({
      x: 0, y: rowY, width: 100, height: 14, contentW: 60, ellipsis: true, ellipsisText: `ABCD${ELLIPSIS}`,
    }),
  });
  const pinnedPlan = buildFakePlan(pinned);
  const pinnedGlyphs = glyphItems(pinnedPlan);
  assert.equal(pinnedGlyphs.length, 5);
  assert.equal(pinnedPlan.textRuns[0].text, `ABCD${ELLIPSIS}`);
  assert.deepEqual(pinnedGlyphs.map((g) => g.rect[0]), [-2, 8, 18, 28, 38]);
  assertUvMatches(pinnedGlyphs[4].glyphUvs, uvForCodePoint(ELLIPSIS_CODE_POINT), 'pinned-prefix ellipsis UV');

  // ellipsisText absent: the non-enumerable lines[0].text channel supplies the layout prefix.
  const linesOnly = makeFakeScene({
    provider: makeRealisticProvider().provider,
    layoutBoxFor: (index, text, rowY) => {
      const box = { x: 0, y: rowY, width: 100, height: 14, contentW: 60, ellipsis: true, lines: [{}] };
      Object.defineProperty(box.lines[0], 'text', { value: `ABC${ELLIPSIS}`, enumerable: false, writable: true, configurable: true });
      return box;
    },
  });
  const linesPlan = buildFakePlan(linesOnly);
  assert.equal(glyphItems(linesPlan).length, 4);
  assert.equal(linesPlan.textRuns[0].text, `ABC${ELLIPSIS}`);
  assert.deepEqual(glyphItems(linesPlan).map((g) => g.rect[0]), [-2, 8, 18, 28]);

  // A non-ellipsis box ignores lines[0].text: full run paints, no probe.
  const { provider, state } = makeRealisticProvider();
  const noFlag = makeFakeScene({
    provider,
    containerStyle: { overflowX: 'visible' },
    layoutBoxFor: (index, text, rowY) => ({
      x: 0, y: rowY, width: 100, height: 14, contentW: 60, lines: [{ text: `ABCD${ELLIPSIS}` }],
    }),
  });
  const noFlagPlan = buildFakePlan(noFlag);
  assert.equal(glyphItems(noFlagPlan).length, 10, 'box without ellipsis:true keeps the full run');
  assert.equal(noFlagPlan.textRuns[0].text, 'ABCDEFGHIJ');
  assert.equal(state.probeCalls, 0);
});

test('M1439 fake provider: probe memoized per font style per plan (20 nodes same font -> 1 probe)', () => {
  const same = makeRealisticProvider();
  const sameScene = makeFakeScene({
    texts: Array.from({ length: 20 }, () => 'ABCDEFGHIJ'),
    provider: same.provider,
  });
  const samePlan = buildFakePlan(sameScene);
  assert.equal(same.state.probeCalls, 1, '20 ellipsized nodes sharing one font style trigger a single probe');
  assert.equal(same.state.runCalls, 20);
  assert.equal(glyphItems(samePlan).length, 120, '20 nodes x (5 prefix + U+2026)');
  assert.equal(samePlan.textRuns.length, 20);
  assert.ok(samePlan.textRuns.every((run) => run.text === `ABCDE${ELLIPSIS}` && run.glyphCount === 6));
  const glyphs = glyphItems(samePlan);
  for (let node = 0; node < 20; node += 1) {
    assertUvMatches(glyphs[node * 6 + 5].glyphUvs, uvForCodePoint(ELLIPSIS_CODE_POINT), `node ${node} ellipsis UV`);
  }

  // Two font sizes -> two style signatures -> two probes.
  const mixed = makeRealisticProvider();
  const mixedScene = makeFakeScene({
    texts: Array.from({ length: 6 }, () => 'ABCDEFGHIJ'),
    styleFor: (index) => ({ fontSize: index < 3 ? 10 : 16 }),
    provider: mixed.provider,
  });
  const mixedPlan = buildFakePlan(mixedScene);
  assert.equal(mixed.state.probeCalls, 2, 'one probe per distinct font style');
  assert.equal(glyphItems(mixedPlan).length, 36);
});

test('M1439 fake provider: tiny width edge (even the ellipsis alone does not fit) paints nothing', () => {
  const tight = makeFakeScene({
    provider: makeRealisticProvider().provider,
    layoutBoxFor: (index, text, rowY) => ({
      x: 0, y: rowY, width: 5, height: 14, contentW: 5, ellipsis: true,
    }),
  });
  const tightPlan = buildFakePlan(tight);
  assert.equal(glyphItems(tightPlan).length, 0);
  assert.equal(tightPlan.textRuns.length, 0);

  // Exactly the ellipsis advance fits: only the ellipsis quad paints.
  const ellipsisOnly = makeFakeScene({
    provider: makeRealisticProvider().provider,
    layoutBoxFor: (index, text, rowY) => ({
      x: 0, y: rowY, width: 10, height: 14, contentW: 10, ellipsis: true,
    }),
  });
  const ellipsisOnlyPlan = buildFakePlan(ellipsisOnly);
  const onlyGlyphs = glyphItems(ellipsisOnlyPlan);
  assert.equal(onlyGlyphs.length, 1);
  assertUvMatches(onlyGlyphs[0].glyphUvs, uvForCodePoint(ELLIPSIS_CODE_POINT), 'ellipsis-only UV');
  assert.equal(ellipsisOnlyPlan.textRuns[0].text, ELLIPSIS);
  assert.equal(ellipsisOnlyPlan.textRuns[0].glyphCount, 1);
});

test('M1439 fake provider: untruncated runs exit by reference (no probe, original quads untouched)', () => {
  const { provider, state } = makeRealisticProvider();
  const frozenProvider = (node, ctx) => {
    const raw = provider(node, ctx);
    if (!raw || !raw.runs) return raw;
    for (const run of raw.runs) {
      for (const glyph of run.glyphs) Object.freeze(glyph);
      Object.freeze(run.glyphs);
      Object.freeze(run);
    }
    Object.freeze(raw.runs);
    Object.freeze(raw);
    return raw;
  };
  // Layout box flagged ellipsis but wide enough that the whole run fits by pen advance:
  // truncateRunGlyphs must return the run unchanged without probing or mutating it.
  const wide = makeFakeScene({
    provider: frozenProvider,
    containerStyle: { overflowX: 'visible' },
    layoutBoxFor: (index, text, rowY) => ({
      x: 0, y: rowY, width: 200, height: 14, contentW: 200, ellipsis: true,
    }),
  });
  const plan = buildFakePlan(wide);
  const glyphs = glyphItems(plan);
  assert.equal(glyphs.length, 10, 'all ten glyphs kept');
  for (let i = 0; i < 10; i += 1) {
    assertUvMatches(glyphs[i].glyphUvs, uvForCodePoint(65 + i), `glyph ${i} original UV`);
    assert.equal(glyphs[i].rect[0], i * 10 - 2);
    assert.equal(glyphs[i].ellipsis, undefined);
  }
  assert.equal(plan.textRuns[0].text, 'ABCDEFGHIJ');
  assert.equal(plan.textRuns[0].ellipsis, undefined);
  assert.equal(state.probeCalls, 0, 'fits-by-pen run never resolves an ellipsis glyph');
});

// ---------------------------------------------------------------------------
// Real FontShaper + atlas harness (same fixture font as m790/m821)
// ---------------------------------------------------------------------------

// Minimal valid TrueType fixture (identical to air-assembly/helpers buildTestTtf with the default
// flags; A..J + U+2026 map to glyphs 1..11 at 1000 units/em, kern A->B -50 units).
function buildTestTtf({
  unitsPerEm = 1000,
  codePoints = CPS,
  advances = Array(CPS.length).fill(1000),
  ascent = 800,
  descent = -200,
} = {}) {
  const pushU16 = (arr, v) => { arr.push((v >>> 8) & 0xff, v & 0xff); };
  const pushI16 = (arr, v) => pushU16(arr, v < 0 ? v + 0x10000 : v);
  const pushU32 = (arr, v) => {
    arr.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  };
  const bytesOf = (fn) => { const out = []; fn(out); return Uint8Array.from(out); };
  const glyphs = codePoints
    .map((cp, index) => ({ cp, adv: advances[index] !== undefined ? Number(advances[index]) : 600 }))
    .sort((a, b) => a.cp - b.cp);
  const glyphCount = glyphs.length;
  const segCount = glyphCount + 1;
  let pow = 1;
  let entrySelector = 0;
  while (pow * 2 <= segCount) { pow *= 2; entrySelector += 1; }
  const searchRange = pow * 2;
  const rangeShift = segCount * 2 - searchRange;
  const cmapLength = 16 + 8 * segCount;
  const cmap = bytesOf((b) => {
    pushU16(b, 0); pushU16(b, 2);
    pushU16(b, 3); pushU16(b, 1); pushU32(b, 20);
    pushU16(b, 0); pushU16(b, 3); pushU32(b, 20);
    pushU16(b, 4); pushU16(b, cmapLength); pushU16(b, 0);
    pushU16(b, segCount * 2); pushU16(b, searchRange); pushU16(b, entrySelector); pushU16(b, rangeShift);
    for (const g of glyphs) pushU16(b, g.cp);
    pushU16(b, 0xffff);
    pushU16(b, 0);
    for (const g of glyphs) pushU16(b, g.cp);
    pushU16(b, 0xffff);
    for (let i = 0; i < glyphCount; i += 1) pushI16(b, (i + 1) - glyphs[i].cp);
    pushI16(b, 1);
    for (let i = 0; i < segCount; i += 1) pushU16(b, 0);
  });
  const head = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU32(b, 0x00010000); pushU32(b, 0); pushU32(b, 0x5f0f3cf5);
    pushU16(b, 0x0003); pushU16(b, unitsPerEm);
    pushU32(b, 0); pushU32(b, 0); pushU32(b, 0); pushU32(b, 0);
    pushI16(b, 0); pushI16(b, -200); pushI16(b, 1000); pushI16(b, 800);
    pushU16(b, 0); pushU16(b, 8); pushI16(b, 2); pushI16(b, 0); pushI16(b, 0);
  });
  const hhea = bytesOf((b) => {
    pushU32(b, 0x00010000);
    pushI16(b, ascent); pushI16(b, descent); pushI16(b, 0);
    pushU16(b, 1000); pushI16(b, 0); pushI16(b, 0); pushI16(b, 1000);
    pushI16(b, 1); pushI16(b, 0); pushI16(b, 0);
    for (let i = 0; i < 4; i += 1) pushI16(b, 0);
    pushI16(b, 0); pushU16(b, glyphCount + 1);
  });
  const maxp = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU16(b, glyphCount + 1);
    for (let i = 0; i < 13; i += 1) pushU16(b, 0);
  });
  const hmtx = bytesOf((b) => {
    pushU16(b, 500); pushI16(b, 0);
    for (const g of glyphs) { pushU16(b, g.adv); pushI16(b, 0); }
  });
  const loca = bytesOf((b) => {
    for (let i = 0; i <= glyphCount + 1; i += 1) pushU16(b, 0);
  });
  const kern = bytesOf((b) => {
    if (glyphCount >= 2) {
      pushU16(b, 0); pushU16(b, 1);
      pushU16(b, 0); pushU16(b, 26); pushU16(b, 1);
      pushU16(b, 2); pushU16(b, 12); pushU16(b, 1); pushU16(b, 0);
      pushU16(b, 1); pushU16(b, 2); pushI16(b, -50);
      pushU16(b, 2); pushU16(b, 1); pushI16(b, -30);
    } else {
      pushU16(b, 0); pushU16(b, 0);
    }
  });
  const tables = [
    ['cmap', cmap],
    ['glyf', new Uint8Array(0)],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['loca', loca],
    ['maxp', maxp],
    ['kern', kern],
  ].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const numTables = tables.length;
  const headerSize = 12 + numTables * 16;
  let total = headerSize;
  const offsets = [];
  for (const [, data] of tables) {
    const aligned = (data.byteLength + 3) & ~3;
    offsets.push(total);
    total += aligned;
  }
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000, false);
  dv.setUint16(4, numTables, false);
  dv.setUint16(6, 64, false);
  dv.setUint16(8, 0, false);
  dv.setUint16(10, 0, false);
  tables.forEach(([tag, data], i) => {
    const rec = 12 + i * 16;
    for (let k = 0; k < 4; k += 1) out[rec + k] = tag.charCodeAt(k);
    dv.setUint32(rec + 8, offsets[i], false);
    dv.setUint32(rec + 12, data.byteLength, false);
    out.set(data, offsets[i]);
  });
  return out;
}

// Same fake glyph rasterizer the assembly tests use: square cell ceil(sizePx)+4 with padding 2
// (penOffsetX -2), baseline at height-2, shaper advance from the metrics provider.
function makeFakeGlyph(codePoint, font) {
  const f = font && typeof font === 'object' ? font : {};
  const sizePx = Number.isFinite(Number(f.sizePx)) && Number(f.sizePx) > 0 ? Number(f.sizePx) : 16;
  const width = Math.ceil(sizePx) + 4;
  const height = Math.ceil(sizePx) + 4;
  const data = new Uint8Array(width * height);
  for (let i = 0; i < data.length; i += 1) data[i] = (i * 31 + codePoint) & 0xff;
  const family = typeof f.family === 'string' && f.family ? f.family : 'font';
  const weight = f.weight === undefined ? 400 : Number(f.weight);
  const style = typeof f.style === 'string' ? f.style : 'normal';
  return {
    key: `${family}|${weight}|${style}|${sizePx}|${codePoint}`,
    codePoint,
    family,
    weight,
    style,
    sizePx,
    width,
    height,
    bearingX: 2,
    baselineY: height - 2,
    padding: 2,
    data,
    advancePx: sizePx * 0.5,
  };
}

function createShaperHarness() {
  const wasmBytes = new Uint8Array(readFileSync(
    new URL('../../crates/audit-font-shaper/dist/audit_font_shaper.wasm', import.meta.url),
  ));
  const fontEngine = createAssemblyFontEngine({
    shaperWasmBytes: wasmBytes,
    fontBytes: buildTestTtf(),
  });
  const stats = { probeShapes: 0, runShapes: 0, rasterized: [] };
  const rasterize = (codePoint, font) => {
    stats.rasterized.push(codePoint);
    return makeFakeGlyph(codePoint, font);
  };
  function shapeText(text, style, rect) {
    const s = style && typeof style === 'object' ? style : {};
    const fontSize = Number.isFinite(Number(s.fontSize)) && Number(s.fontSize) > 0 ? Number(s.fontSize) : 16;
    const letterSpacing = Number.isFinite(Number(s.letterSpacing)) ? Number(s.letterSpacing) : 0;
    const lineHeightPx = Number.isFinite(Number(s.lineHeight)) && Number(s.lineHeight) > 0 ? Number(s.lineHeight) : fontSize * 1.2;
    const family = fontEngine.font.family;
    const font = {
      ...fontEngine.font,
      family,
      familyList: [family],
      sizePx: fontSize,
      weight: 400,
      style: 'normal',
    };
    const keyFor = (cp) => `${family}|400|normal|${fontSize}|${cp}`;
    const layout = fontEngine.layoutText({
      text,
      font,
      letterSpacing,
      lineHeightPx,
      whiteSpace: typeof s.whiteSpace === 'string' ? s.whiteSpace : 'normal',
      textAlign: typeof s.textAlign === 'string' ? s.textAlign : 'left',
      textTransform: typeof s.textTransform === 'string' ? s.textTransform : 'none',
      metricsProvider: fontEngine.metricsProvider,
      ...(rect && Number.isFinite(rect.w) && rect.w > 0 ? { maxWidth: rect.w, width: rect.w } : null),
    });
    const lines = Array.isArray(layout.lines) ? layout.lines : [];
    // Mimic runtime emitGlyphQuadsForLines -> populateMissingGlyphs: rasterize any glyph absent
    // from the atlas (U+2026 is only added when something actually shapes it).
    for (const line of lines) {
      for (const glyph of line.glyphs || []) {
        const cp = glyph && glyph.codePoint;
        if (!Number.isInteger(cp)) continue;
        if (!fontEngine.atlas.getGlyph(keyFor(cp))) {
          fontEngine.atlas.addGlyphFromPlatform(rasterize, cp, font, { metricsProvider: fontEngine.metricsProvider });
        }
      }
    }
    const quads = fontEngine.emitGlyphQuads({
      lines,
      atlas: fontEngine.atlas,
      originX: rect && Number.isFinite(rect.x) ? rect.x : 0,
      originY: rect && Number.isFinite(rect.y) ? rect.y : 0,
      color: Array.isArray(s.color) ? s.color.slice() : [1, 1, 1, 1],
      font,
      keyResolver: (glyph) => keyFor(glyph.codePoint),
      skipMissing: true,
    });
    return { layout, quads: Array.isArray(quads) ? quads : [] };
  }
  function provider(node, ctx) {
    if (!node || typeof node !== 'object' || node.nodeType !== 3) return null;
    const text = typeof node.textContent === 'string' ? node.textContent : '';
    const style = ctx && ctx.style && typeof ctx.style === 'object' ? ctx.style : {};
    const rect = ctx && ctx.rect && typeof ctx.rect === 'object' ? ctx.rect : null;
    if (text === `${ELLIPSIS}${ELLIPSIS}`) stats.probeShapes += 1;
    else stats.runShapes += 1;
    const { quads } = shapeText(text, style, rect);
    if (quads.length === 0) return { runs: [] };
    const x = rect && Number.isFinite(rect.x) ? rect.x : 0;
    const y = rect && Number.isFinite(rect.y) ? rect.y : 0;
    const w = rect && Number.isFinite(rect.w) ? rect.w : 1;
    const h = rect && Number.isFinite(rect.h) ? rect.h : 1;
    return { runs: [{ text, rect: [x, y, w, h], glyphs: quads }] };
  }
  // Mirrors the M740 layout measurer: widest grapheme-free prefix whose prefix + "…" fits.
  function pickEllipsisText(text, style, contentW) {
    const chars = Array.from(text);
    for (let k = chars.length - 1; k >= 0; k -= 1) {
      const candidate = chars.slice(0, k).join('') + ELLIPSIS;
      const measured = fontEngine.measureText(candidate, {
        fontFamily: fontEngine.font.family,
        fontFamilyList: [fontEngine.font.family],
        fontSize: style.fontSize,
        fontWeight: 400,
        fontStyle: 'normal',
        letterSpacing: style.letterSpacing || 0,
      });
      if (measured && Number.isFinite(measured.width) && measured.width <= contentW + 1e-3) return candidate;
    }
    return null;
  }
  return { fontEngine, stats, provider, shapeText, pickEllipsisText };
}

function makeShaperScene(harness, {
  texts = ['ABCDEFGHIJ'],
  containerStyle = {},
  rowHeight = 20,
  contentW = 60,
} = {}) {
  const textStyle = {
    color: [0.1, 0.1, 0.1, 1],
    fontSize: 10,
    whiteSpace: 'nowrap',
    overflowX: 'hidden',
    ...containerStyle,
  };
  const ellipsisText = harness.pickEllipsisText(texts[0], textStyle, contentW);
  return makeFakeScene({
    texts,
    containerStyle,
    provider: harness.provider,
    rowHeight,
    layoutBoxFor: (index, text, rowY) => ({
      x: 0,
      y: rowY,
      width: contentW,
      height: 12,
      contentW,
      ellipsis: true,
      ellipsisText,
    }),
  });
}

test('M1439 real shaper harness: appended quad matches independently shaped "ABCDE…" (real UV + cell position)', () => {
  const harness = createShaperHarness();
  try {
    const scene = makeShaperScene(harness);
    const plan = buildFakePlan(scene);
    const glyphs = glyphItems(plan);
    assert.equal(glyphs.length, 6, '5 prefix glyphs (ABCDE) + real U+2026');
    const ellipsisInfo = harness.fontEngine.atlas.getGlyph(ELLIPSIS_CODE_POINT);
    assert.ok(ellipsisInfo, 'U+2026 rasterized into the atlas on demand by the paint probe');
    const atlasUv = [ellipsisInfo.u0, ellipsisInfo.v0, ellipsisInfo.u1, ellipsisInfo.v1];
    assertUvMatches(glyphs[5].glyphUvs, atlasUv, 'instance UV vs atlas U+2026');
    const shaped = harness.shapeText(`ABCDE${ELLIPSIS}`, {
      fontSize: 10,
      letterSpacing: 0,
      whiteSpace: 'nowrap',
      textAlign: 'left',
      textTransform: 'none',
    }, { x: 0, y: 0, w: 60, h: 12 });
    assert.equal(shaped.quads.length, 6);
    const shapedEllipsis = shaped.quads[5];
    assert.equal(shapedEllipsis.codePoint, ELLIPSIS_CODE_POINT, 'oracle last glyph is U+2026');
    assert.ok(Math.abs(glyphs[5].rect[0] - shapedEllipsis.x) <= 0.5,
      `ellipsis cell x ${glyphs[5].rect[0]} vs shaped ${shapedEllipsis.x}`);
    assert.ok(Math.abs(glyphs[5].rect[1] - shapedEllipsis.y) <= 0.5,
      `ellipsis cell y ${glyphs[5].rect[1]} vs shaped ${shapedEllipsis.y}`);
    assert.ok(Math.abs(glyphs[5].rect[2] - shapedEllipsis.w) <= 0.5,
      `ellipsis cell w ${glyphs[5].rect[2]} vs shaped ${shapedEllipsis.w}`);
    assert.ok(Math.abs(glyphs[5].rect[3] - shapedEllipsis.h) <= 0.5,
      `ellipsis cell h ${glyphs[5].rect[3]} vs shaped ${shapedEllipsis.h}`);
    assertUvMatches(glyphs[5].glyphUvs, [shapedEllipsis.u0, shapedEllipsis.v0, shapedEllipsis.u1, shapedEllipsis.v1],
      'instance UV vs shaped ellipsis quad');
    for (let i = 0; i < 5; i += 1) {
      const info = harness.fontEngine.atlas.getGlyph(65 + i);
      assert.ok(info, `prefix glyph U+${(65 + i).toString(16)} in atlas`);
      assertUvMatches(glyphs[i].glyphUvs, [info.u0, info.v0, info.u1, info.v1], `prefix glyph ${i} UV`);
      assertUvMatches(shaped.quads[i] && [shaped.quads[i].u0, shaped.quads[i].v0, shaped.quads[i].u1, shaped.quads[i].v1],
        [info.u0, info.v0, info.u1, info.v1], `oracle prefix glyph ${i} UV`);
    }
    // Never reuses a truncated-away letter's bitmap (F..J).
    for (const cp of [70, 71, 72, 73, 74]) {
      const dropped = harness.fontEngine.atlas.getGlyph(cp);
      assert.ok(dropped, `dropped glyph U+${cp.toString(16)} in atlas`);
      assert.notEqual(glyphs[5].glyphUvs[0], dropped.u0, `ellipsis UV != dropped U+${cp.toString(16)} UV`);
    }
    assert.equal(plan.textRuns.length, 1);
    assert.equal(plan.textRuns[0].text, `ABCDE${ELLIPSIS}`, 'textRuns prefix matches layout ellipsisText');
    assert.equal(plan.textRuns[0].glyphCount, 6);
    assert.equal(harness.stats.probeShapes, 1, 'one synthetic "……" shape');
    assert.equal(harness.stats.rasterized.filter((cp) => cp === ELLIPSIS_CODE_POINT).length, 1);
  } finally {
    harness.fontEngine.dispose();
  }
});

test('M1439 real shaper harness: untruncated run keeps all ten glyphs and never shapes U+2026', () => {
  const harness = createShaperHarness();
  try {
    const scene = makeFakeScene({
      provider: harness.provider,
      containerStyle: { overflowX: 'visible' },
      layoutBoxFor: (index, text, rowY) => ({ x: 0, y: rowY, width: 100, height: 12 }),
    });
    const plan = buildFakePlan(scene);
    const glyphs = glyphItems(plan);
    assert.equal(glyphs.length, 10, 'no ellipsis flag: full run painted');
    for (let i = 0; i < 10; i += 1) {
      const info = harness.fontEngine.atlas.getGlyph(65 + i);
      assert.ok(info, `glyph U+${(65 + i).toString(16)} in atlas`);
      assertUvMatches(glyphs[i].glyphUvs, [info.u0, info.v0, info.u1, info.v1], `full-run glyph ${i} UV`);
    }
    assert.equal(plan.textRuns[0].text, 'ABCDEFGHIJ');
    assert.equal(plan.textRuns[0].ellipsis, undefined);
    assert.equal(harness.stats.probeShapes, 0, 'untruncated run never probes U+2026');
    assert.equal(harness.stats.rasterized.filter((cp) => cp === ELLIPSIS_CODE_POINT).length, 0,
      'U+2026 never rasterized for an untruncated run');
  } finally {
    harness.fontEngine.dispose();
  }
});

test('M1439 real shaper harness: letter-spacing 2px yields layout prefix "ABCD…" and real U+2026 quad', () => {
  const harness = createShaperHarness();
  try {
    const scene = makeShaperScene(harness, { containerStyle: { letterSpacing: 2 } });
    const plan = buildFakePlan(scene);
    const glyphs = glyphItems(plan);
    assert.equal(glyphs.length, 5, '4 prefix glyphs (ABCD) + real U+2026');
    const ellipsisInfo = harness.fontEngine.atlas.getGlyph(ELLIPSIS_CODE_POINT);
    assert.ok(ellipsisInfo);
    assertUvMatches(glyphs[4].glyphUvs, [ellipsisInfo.u0, ellipsisInfo.v0, ellipsisInfo.u1, ellipsisInfo.v1],
      'letter-spaced ellipsis UV');
    const shaped = harness.shapeText(`ABCD${ELLIPSIS}`, {
      fontSize: 10,
      letterSpacing: 2,
      whiteSpace: 'nowrap',
      textAlign: 'left',
      textTransform: 'none',
    }, { x: 0, y: 0, w: 60, h: 12 });
    assert.equal(shaped.quads.length, 5);
    assert.equal(shaped.quads[4].codePoint, ELLIPSIS_CODE_POINT);
    assert.ok(Math.abs(glyphs[4].rect[0] - shaped.quads[4].x) <= 0.5,
      `letter-spaced ellipsis cell x ${glyphs[4].rect[0]} vs shaped ${shaped.quads[4].x}`);
    assert.equal(plan.textRuns[0].text, `ABCD${ELLIPSIS}`);
    assert.equal(plan.textRuns[0].glyphCount, 5);
    assert.equal(harness.stats.probeShapes, 1);
    assert.equal(harness.stats.rasterized.filter((cp) => cp === ELLIPSIS_CODE_POINT).length, 1);
  } finally {
    harness.fontEngine.dispose();
  }
});

test('M1439 real shaper harness: 20 ellipsized nodes sharing one font trigger a single synthetic probe', () => {
  const harness = createShaperHarness();
  try {
    const scene = makeShaperScene(harness, {
      texts: Array.from({ length: 20 }, () => 'ABCDEFGHIJ'),
      rowHeight: 14,
    });
    const plan = buildFakePlan(scene);
    assert.equal(harness.stats.probeShapes, 1, 'one synthetic "……" shape for all 20 same-font nodes');
    assert.equal(harness.stats.runShapes, 20);
    assert.equal(harness.stats.rasterized.filter((cp) => cp === ELLIPSIS_CODE_POINT).length, 1);
    const glyphs = glyphItems(plan);
    assert.equal(glyphs.length, 120, '20 nodes x (5 prefix + U+2026)');
    const ellipsisInfo = harness.fontEngine.atlas.getGlyph(ELLIPSIS_CODE_POINT);
    assert.ok(ellipsisInfo);
    const ellipsisUv = [ellipsisInfo.u0, ellipsisInfo.v0, ellipsisInfo.u1, ellipsisInfo.v1];
    for (let node = 0; node < 20; node += 1) {
      assertUvMatches(glyphs[node * 6 + 5].glyphUvs, ellipsisUv, `node ${node} ellipsis UV`);
    }
    assert.equal(plan.textRuns.length, 20);
    assert.ok(plan.textRuns.every((run) => run.text === `ABCDE${ELLIPSIS}` && run.glyphCount === 6));
  } finally {
    harness.fontEngine.dispose();
  }
});
