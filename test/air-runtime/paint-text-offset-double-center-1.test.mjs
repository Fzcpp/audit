// M1243 regression: paint-time double centering on M993-packed sibling inline
// runs (M1239 diag2 repros A/B/E). Layout (js-layout) settles a mixed run
// beside siblings by shifting the text box (`finishLine` free-space offset)
// around the UNALIGNED line extents, so the emit origin (`rect.x`) already is
// the settled glyph position. `layoutOptionsFor` then re-ran `layoutText`
// against the CONTAINER width (the M994 plain-block carve-out), baking
// `(containerW - lineW)/2` (center) into `glyph.x` a second time: eyebrow
// dot+text shifted +260.8px, the logo `羊` run shifted +228.7px onto the `3D`
// badge, and the tagline `<b>` run stacked inside the preceding run.
// Fix: when the settled layout box is narrower than the container and every
// settled line frame starts flush at the box left, paint against the widest
// settled line extent instead of the container width. Lone / host-aligned
// text (frames offset inside a container-wide box) and M994 flex items keep
// their existing widths. Pure Node; no Chrome.
//
// Kernel-only runtime: the fixture binds the committed unified core
// `crates/audit-core/dist/audit_core.wasm` (ABI 5) as `renderPlanCore` and
// serves 128-word StyleRecord v2 rows through the resolver.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createSideTables, STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';

const CORE_WASM = new Uint8Array(readFileSync(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
));
const CORE_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
const CORE_BINDING = { exports: CORE_INSTANCE.exports, memory: CORE_INSTANCE.exports.memory };

function f32Word(value) {
  const buffer = new ArrayBuffer(4);
  new Float32Array(buffer)[0] = value;
  return new Uint32Array(buffer)[0] >>> 0;
}

function paintRow(fields, { color, letterSpacing } = {}) {
  const row = encodeStyleRecordV2(fields);
  if (color) {
    row[STYLE_V2_PAINT_WORD.COLOR_R] = f32Word(color[0]);
    row[STYLE_V2_PAINT_WORD.COLOR_G] = f32Word(color[1]);
    row[STYLE_V2_PAINT_WORD.COLOR_B] = f32Word(color[2]);
    row[STYLE_V2_PAINT_WORD.COLOR_A] = f32Word(color[3]);
  }
  if (letterSpacing !== undefined) row[STYLE_V2_PAINT_WORD.LETTER_SPACING] = f32Word(letterSpacing);
  return row;
}

// --- minimal atlas + honest font engine (same contract as the M994 test):
// wraps at maxWidth, aligns glyph.x against `width`, 10px advances at
// fontSize 20 (metrics provider reports sizePx * 0.5), letterSpacing folded
// into every advance like air-font. ---
function createAtlas(initial = {}) {
  const glyphs = new Map();
  for (const [key, value] of Object.entries(initial)) {
    const suffix = /\|(\d+)$/.exec(key);
    const cp = value.codePoint !== undefined ? value.codePoint : (suffix ? Number(suffix[1]) : undefined);
    glyphs.set(key, {
      key, pageIndex: 0, x: 0, y: 0, width: 10, height: 24,
      u0: 0, v0: 0, u1: 0.1, v1: 0.1, penOffsetX: 0, baselineY: 18,
      codePoint: cp, char: cp !== undefined ? String.fromCodePoint(cp) : undefined,
      ...value,
    });
  }
  return {
    glyphs,
    getGlyph(key) {
      if (key === undefined || key === null) return null;
      let rec = glyphs.get(key);
      if (!rec && (typeof key === 'number' || (typeof key === 'string' && [...key].length === 1))) {
        const cp = typeof key === 'number' ? key : [...key][0].codePointAt(0);
        for (const c of glyphs.values()) if (c.codePoint === cp) { rec = c; break; }
      }
      if (!rec) return null;
      return {
        key: rec.key, pageIndex: rec.pageIndex, x: rec.x, y: rec.y,
        width: rec.width, height: rec.height, u0: rec.u0, v0: rec.v0, u1: rec.u1, v1: rec.v1,
        penOffsetX: rec.penOffsetX, baselineY: rec.baselineY,
        codePoint: rec.codePoint, char: rec.char, advancePx: rec.advancePx,
      };
    },
  };
}

function layoutTextHonest(options) {
  const metrics = options.metricsProvider;
  const font = options.font;
  metrics.getMetrics(font);
  const lineHeightPx = options.lineHeightPx && options.lineHeightPx > 0 ? options.lineHeightPx : font.sizePx * 1.2;
  const ls = Number.isFinite(options.letterSpacing) ? options.letterSpacing : 0;
  const advanceFor = (cp) => {
    const raw = metrics.getAdvance.length >= 2 ? metrics.getAdvance(font, cp) : metrics.getAdvance(cp);
    const n = Number(raw);
    const bare = Number.isFinite(n) && n > 0 ? n : font.sizePx * 0.5;
    return bare + font.sizePx * 0.5 === bare + ls || bare === font.sizePx * 0.5 ? bare + ls : bare;
  };
  const text = String(options.text ?? '');
  const maxWidth = options.maxWidth !== undefined && Number.isFinite(options.maxWidth) ? options.maxWidth : Infinity;
  const words = text.length === 0 ? [''] : text.split(' ');
  const widthOf = (s) => { let w = 0; for (const ch of s) w += advanceFor(ch.codePointAt(0)); return w; };
  const linesText = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (current && widthOf(candidate) > maxWidth + 1e-6) { linesText.push(current); current = word; }
    else current = candidate;
  }
  linesText.push(current);
  const contentWidth = Math.max(0, ...linesText.map(widthOf));
  const alignWidth = options.width !== undefined && Number.isFinite(options.width)
    ? options.width
    : (maxWidth !== Infinity ? maxWidth : contentWidth);
  const lines = linesText.map((lineText, lineIndex) => {
    const width = widthOf(lineText);
    let xOffset = 0;
    if (options.textAlign === 'right' || options.textAlign === 'end') xOffset = alignWidth - width;
    else if (options.textAlign === 'center') xOffset = (alignWidth - width) / 2;
    let pen = xOffset;
    const glyphs = [];
    for (const ch of lineText) {
      const cp = ch.codePointAt(0);
      const advancePx = advanceFor(cp);
      glyphs.push({ codePoint: cp, char: ch, advancePx, x: pen, lineIndex });
      pen += advancePx;
    }
    return {
      text: lineText, width, height: lineHeightPx,
      baselineY: lineIndex * lineHeightPx + lineHeightPx - 4,
      x: xOffset, y: lineIndex * lineHeightPx, lineIndex, glyphs,
    };
  });
  return {
    text, visualText: text, lines,
    rect: { width: Math.max(contentWidth, alignWidth), height: lines.length * lineHeightPx },
    width: Math.max(contentWidth, alignWidth),
    height: lines.length * lineHeightPx,
    glyphCount: lines.reduce((n, l) => n + l.glyphs.length, 0),
  };
}

function createFontEngine(atlas, log) {
  return {
    atlas,
    layoutText(options) {
      log.layoutCalls.push(options);
      return layoutTextHonest(options);
    },
    emitGlyphQuads(call) {
      log.emitCalls.push(call);
      const { lines = [], atlas: callAtlas, originX = 0, originY = 0, font, keyResolver, skipMissing = true } = call || {};
      const quads = [];
      if (!callAtlas || typeof callAtlas.getGlyph !== 'function') return quads;
      for (const line of lines) {
        if (!line || !Array.isArray(line.glyphs)) continue;
        for (const glyph of line.glyphs) {
          const cp = glyph.codePoint;
          let info = null;
          let resolvedKey;
          if (glyph.key !== undefined && glyph.key !== null) {
            resolvedKey = glyph.key;
            info = callAtlas.getGlyph(resolvedKey);
          } else if (typeof keyResolver === 'function') {
            resolvedKey = keyResolver(glyph, line, font);
            info = resolvedKey !== undefined && resolvedKey !== null ? callAtlas.getGlyph(resolvedKey) : null;
          }
          if (!info) {
            if (skipMissing) continue;
            quads.push({ x: 0, y: 0, w: 0, h: 0, u0: 0, v0: 0, u1: 0, v1: 0, color: [1, 1, 1, 1], clipRect: null, pageIndex: -1, key: resolvedKey ?? cp, codePoint: cp, missing: true });
            continue;
          }
          const quad = {
            x: originX + (glyph.x !== undefined ? glyph.x : 0) + info.penOffsetX,
            y: originY + (line.baselineY || 0) - (info.baselineY || 0),
            w: info.width, h: info.height,
            u0: info.u0, v0: info.v0, u1: info.u1, v1: info.v1,
            color: Array.isArray(call.color) ? call.color.slice() : [1, 1, 1, 1],
            clipRect: null,
          };
          Object.defineProperty(quad, 'pageIndex', { value: info.pageIndex, enumerable: false, writable: true, configurable: true });
          quads.push(quad);
        }
      }
      return quads;
    },
  };
}

// Builds wrapper > block > children with js-layout-style SETTLED boxes.
// Each text spec: { id, text, x, w, lineX?, lineW? } — the box carries one
// settled line frame `{x: lineX ?? x, w: lineW ?? w}` exactly like
// `createTextBox` + `finishLine` settlement produces. `advance` is the
// per-glyph paint advance the honest engine will use (10 + letterSpacing);
// settled widths in the specs must equal text.length * advance.
function makeScene({ align, letterSpacing = 0, containerX, containerW, blockY = 100, children }) {
  const advance = 10 + letterSpacing;
  const blockRow = paintRow(
    { display: 'block', width: containerW, height: 40, textAlign: align, fontSize: 20, lineHeight: '24px' },
    { color: [1, 1, 1, 1], letterSpacing },
  );
  const nodes = [];
  const boxes = new Map();
  const rows = new Map();
  const texts = new Map(); // role -> { node, text, advance }
  const atlasGlyphs = {};
  const addGlyphs = (s) => {
    for (const ch of new Set(s)) {
      const cp = ch.codePointAt(0);
      atlasGlyphs[`font|400|normal|20|${cp}`] = {
        codePoint: cp, u0: 0.02, v0: 0.1, u1: 0.03, v1: 0.2,
        width: 10, height: 24, penOffsetX: 0, baselineY: 18,
      };
    }
  };
  const block = { nodeId: 900, tagName: 'DIV', childNodes: [] };
  rows.set(block, blockRow);
  boxes.set(block, {
    x: containerX, y: blockY, w: containerW, h: 40,
    contentX: containerX, contentY: blockY, contentW: containerW, contentH: 40,
  });
  for (const spec of children) {
    if (spec.kind === 'dot') {
      const el = { nodeId: spec.id, tagName: 'SPAN', childNodes: [] };
      el.parentNode = block;
      block.childNodes.push(el);
      nodes.push(el);
      boxes.set(el, {
        x: spec.x, y: blockY + 4, w: spec.w, h: spec.h ?? 7,
        contentX: spec.x, contentY: blockY + 4, contentW: spec.w, contentH: spec.h ?? 7,
      });
      rows.set(el, blockRow);
      texts.set(spec.role, { node: el, x: spec.x, w: spec.w });
    } else if (spec.kind === 'badge') {
      const el = { nodeId: spec.id, tagName: 'SPAN', childNodes: [] };
      const t = { nodeType: 3, nodeId: spec.textId, textContent: spec.text };
      t.parentNode = el;
      el.parentNode = block;
      el.childNodes.push(t);
      block.childNodes.push(el);
      nodes.push(el, t);
      addGlyphs(spec.text);
      const contentX = spec.x + 10; // padding, like .logo-tag
      const contentW = spec.text.length * advance;
      boxes.set(el, {
        x: spec.x, y: blockY, w: spec.w, h: 40,
        contentX, contentY: blockY, contentW, contentH: 40,
      });
      boxes.set(t, {
        x: contentX, y: blockY, w: contentW, h: 24,
        contentX, contentY: blockY, contentW, contentH: 24,
        lines: [{ x: contentX, y: blockY, w: contentW, h: 24 }],
      });
      rows.set(el, blockRow);
      texts.set(spec.role, { node: el, x: spec.x, w: spec.w });
      texts.set(`${spec.role}Text`, { node: t, text: spec.text, x: contentX, w: contentW });
    } else if (spec.kind === 'bold') {
      const el = { nodeId: spec.id, tagName: 'B', childNodes: [] };
      const t = { nodeType: 3, nodeId: spec.textId, textContent: spec.text };
      t.parentNode = el;
      el.parentNode = block;
      el.childNodes.push(t);
      block.childNodes.push(el);
      nodes.push(el, t);
      addGlyphs(spec.text);
      const w = spec.text.length * advance;
      boxes.set(el, {
        x: spec.x, y: blockY, w, h: 24,
        contentX: spec.x, contentY: blockY, contentW: w, contentH: 24,
      });
      boxes.set(t, {
        x: spec.x, y: blockY, w, h: 24,
        contentX: spec.x, contentY: blockY, contentW: w, contentH: 24,
        lines: [{ x: spec.lineX ?? spec.x, y: blockY, w: spec.lineW ?? w, h: 24 }],
      });
      rows.set(el, blockRow);
      texts.set(spec.role, { node: t, text: spec.text, x: spec.x, w });
    } else {
      const t = { nodeType: 3, nodeId: spec.id, textContent: spec.text };
      t.parentNode = block;
      block.childNodes.push(t);
      nodes.push(t);
      addGlyphs(spec.text);
      const w = spec.w ?? spec.text.length * advance;
      boxes.set(t, {
        x: spec.x, y: blockY, w, h: 24,
        contentX: spec.x, contentY: blockY, contentW: w, contentH: 24,
        lines: [{ x: spec.lineX ?? spec.x, y: blockY, w: spec.lineW ?? w, h: 24 }],
      });
      texts.set(spec.role, { node: t, text: spec.text, x: spec.x, w });
    }
  }
  const wrapper = { nodeId: 899, tagName: 'DIV', childNodes: [block] };
  const root = { nodeId: 898, tagName: 'DIV', childNodes: [wrapper] };
  block.parentNode = wrapper;
  wrapper.parentNode = root;
  const rootRow = encodeStyleRecordV2({ display: 'block', width: 1000, height: 900 });
  rows.set(wrapper, rootRow);
  rows.set(root, rootRow);
  boxes.set(wrapper, { x: 0, y: 0, w: 1000, h: 900, contentX: 0, contentY: 0, contentW: 1000, contentH: 900 });
  boxes.set(root, { x: 0, y: 0, w: 1000, h: 900, contentX: 0, contentY: 0, contentW: 1000, contentH: 900 });

  const tables = createSideTables();
  const styleResolver = {
    styleOf: (node) => rows.get(node) || (node.nodeType === 3 ? rows.get(node.parentNode) || null : null),
    resolveTree: () => ({ styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables }),
    resolveDirty: (dirtyNodes) => ({
      styles: null,
      stylesV2: rows,
      sideTables: tables,
      sideTablesV2: tables,
      recomputedNodes: Array.isArray(dirtyNodes) ? dirtyNodes : [...rows.keys()],
      recomputedCount: rows.size,
    }),
    getStyleRecordV2: (node, pseudo) => {
      if (pseudo !== undefined && pseudo !== null) return null;
      return rows.get(node) || (node.nodeType === 3 ? rows.get(node.parentNode) || null : null);
    },
    getStyleRecordV2SideTables: () => tables,
  };

  const atlas = createAtlas(atlasGlyphs);
  const log = { layoutCalls: [], emitCalls: [] };
  const fontEngine = createFontEngine(atlas, log);
  const frames = [];
  const runtime = createAirRuntime({
    renderPlanCore: CORE_BINDING,
    styleResolver,
    layoutEngine: {
      layoutTree: () => ({ nodes: boxes }),
      layoutOf: (n) => boxes.get(n) || null,
    },
    fontEngine,
    measureText: (text) => ({ width: [...text].length * advance, height: 24 }),
    renderer: {
      drawPlan(input) {
        frames.push(input);
        return { instanceCount: input.count, drawCalls: 1, textureUploads: 0 };
      },
    },
    viewport: { width: 1000, height: 900, dpr: 1 },
  });
  runtime.init({ root });
  const res = runtime.renderFrame(1);
  assert.equal(res.rendered, true, res.error || 'frame failed');
  return { runtime, log, frames, texts, block };
}

function glyphRectsFor(frames, nodeId) {
  assert.equal(frames.length >= 1, true, 'a frame was drawn');
  return frames[frames.length - 1].items
    .filter((i) => i.kind === RENDER_KIND.GLYPH && i.nodeId === nodeId)
    .map((i) => i.rect);
}

function layoutCallFor(log, text) {
  return log.layoutCalls.find((c) => c.text === text);
}

function assertFirstGlyph(rects, expectedX, label) {
  assert.ok(rects.length > 0, `${label}: glyphs painted`);
  const minX = Math.min(...rects.map((r) => r[0]));
  assert.ok(Math.abs(minX - expectedX) <= 1,
    `${label}: first glyph at settled x=${expectedX} (±1px), got ${minX.toFixed(2)} — ` +
    'a shift of (containerW-lineW)/2 = double centering regressed');
  return minX;
}

const T20 = 'ABCDEFGHIJ0123456789'; // 20 chars

test('M1243: centered dot+text eyebrow run paints at the settled box x (no double centering)', () => {
  // Container content [145, 855] (710). Row: dot 7 + margin 8 + text 200 = 215,
  // centered offset (710-215)/2 = 247.5 -> dot 392.5, text settled x = 407.5.
  const scene = makeScene({
    align: 'center', containerX: 145, containerW: 710,
    children: [
      { kind: 'dot', role: 'dot', id: 101, x: 392.5, w: 7 },
      { kind: 'text', role: 'text', id: 102, text: T20, x: 407.5, w: 200 },
    ],
  });
  const opts = layoutCallFor(scene.log, T20);
  assert.ok(opts, 'layoutText was called for the eyebrow text');
  assert.ok(Math.abs(opts.width - 200) <= 1e-6,
    `paint align width must be the settled line extent 200, got ${opts.width}`);
  assert.ok(Math.abs(opts.maxWidth - 200) <= 1e-6,
    `paint maxWidth must be the settled line extent 200, got ${opts.maxWidth}`);
  const rects = glyphRectsFor(scene.frames, 102);
  assert.equal(rects.length, 20);
  assertFirstGlyph(rects, 407.5, 'eyebrow text');
  // Unfixed paint centered against 710: first glyph at 407.5 + (710-200)/2 = 662.5.
  const minX = Math.min(...rects.map((r) => r[0]));
  assert.ok(Math.abs(minX - 662.5) > 100, `must not carry the +255 double-centering shift, got ${minX}`);
});

test('M1243: centered text+badge logo run paints clear of the badge (no overlap)', () => {
  // Row: text 200 + badge margin 10 + badge 36 = 246, centered offset
  // (710-246)/2 = 232 -> text settled x = 377, badge x = 587.
  const scene = makeScene({
    align: 'center', containerX: 145, containerW: 710,
    children: [
      { kind: 'text', role: 'text', id: 201, text: T20, x: 377, w: 200 },
      { kind: 'badge', role: 'badge', id: 202, textId: 203, text: '3D', x: 587, w: 36 },
    ],
  });
  const rects = glyphRectsFor(scene.frames, 201);
  assert.equal(rects.length, 20);
  assertFirstGlyph(rects, 377, 'logo text');
  const maxRight = Math.max(...rects.map((r) => r[0] + r[2]));
  // Unfixed paint shifted the run +255px: first 羊 quad covered the badge pill.
  assert.ok(maxRight <= 587 + 1e-6,
    `logo glyphs must end before the badge at x=587 (no overlap), got right edge ${maxRight}`);
  assert.ok(Math.abs(maxRight - 577) <= 1, `logo run ends at 577 (10px gap to badge), got ${maxRight}`);
  const opts = layoutCallFor(scene.log, T20);
  assert.ok(Math.abs(opts.width - 200) <= 1e-6, `align width is the settled extent 200, got ${opts.width}`);
});

test('M1243: centered text+<b>+text tagline runs paint side by side (no stacking)', () => {
  // Container [230, 770] (540). Row: 130 + 40 + 200 = 370, centered offset
  // (540-370)/2 = 85 -> t1 x=315, <b> x=445, t2 x=485.
  const t1 = 'ABCDEFGHIJKLM'; // 13 chars -> 130
  const b = 'MNOP'; // 4 chars -> 40
  const t2 = 'QRSTUVWXYZ0123456789'; // 20 chars -> 200
  const scene = makeScene({
    align: 'center', containerX: 230, containerW: 540,
    children: [
      { kind: 'text', role: 't1', id: 301, text: t1, x: 315, w: 130 },
      { kind: 'bold', role: 'b', id: 302, textId: 303, text: b, x: 445 },
      { kind: 'text', role: 't2', id: 304, text: t2, x: 485, w: 200 },
    ],
  });
  const r1 = glyphRectsFor(scene.frames, 301);
  const rb = glyphRectsFor(scene.frames, 303);
  const r2 = glyphRectsFor(scene.frames, 304);
  assertFirstGlyph(r1, 315, 'tagline run1');
  assertFirstGlyph(rb, 445, 'tagline <b> run');
  assertFirstGlyph(r2, 485, 'tagline run2');
  const r1Right = Math.max(...r1.map((r) => r[0] + r[2]));
  const bFirst = Math.min(...rb.map((r) => r[0]));
  assert.ok(Math.abs(bFirst - r1Right) <= 1,
    `<b> starts where run1 ends (side by side), run1 right=${r1Right} <b> first=${bFirst}`);
});

test('M1243: right-aligned text+badge sibling run paints at the settled x', () => {
  // Row 200 + 10 + 36 = 246 right-aligned in 710: offset 464 -> text x = 609.
  const scene = makeScene({
    align: 'right', containerX: 145, containerW: 710,
    children: [
      { kind: 'text', role: 'text', id: 401, text: T20, x: 609, w: 200 },
      { kind: 'badge', role: 'badge', id: 402, textId: 403, text: '3D', x: 819, w: 36 },
    ],
  });
  const rects = glyphRectsFor(scene.frames, 401);
  assertFirstGlyph(rects, 609, 'right-aligned logo text');
  // Unfixed paint right-aligned against 710: first glyph at 609 + (710-200) = 1119.
  const minX = Math.min(...rects.map((r) => r[0]));
  assert.ok(minX < 855, `glyphs stay inside the container, got first at ${minX}`);
});

test('M1243: letter-spaced centered dot+text run paints at the settled x', () => {
  // letterSpacing 2 folds into every advance in the HONEST engine below
  // (metrics advance 10 + ls 2 = 12 per glyph): 20 chars * 12 = 240 extent.
  // Row: dot 7 + margin 8 + text 240 = 255, centered offset (710-255)/2 = 227.5
  // -> dot 372.5, text settled x = 387.5. The scene-level `measureText` used
  // for layout agrees at 12/glyph (the runtime's fallback metrics provider
  // measures single chars through it), so layout and paint extents coincide.
  const scene = makeScene({
    align: 'center', letterSpacing: 2, containerX: 145, containerW: 710,
    children: [
      { kind: 'dot', role: 'dot', id: 501, x: 372.5, w: 7 },
      { kind: 'text', role: 'text', id: 502, text: T20, x: 387.5, w: 240 },
    ],
  });
  const opts = layoutCallFor(scene.log, T20);
  assert.ok(opts, 'layoutText was called');
  assert.equal(opts.letterSpacing, 2, 'letterSpacing reaches the paint layout');
  assert.ok(Math.abs(opts.width - 240) <= 1e-6,
    `paint align width is the settled letter-spaced extent 240, got ${opts.width}`);
  const rects = glyphRectsFor(scene.frames, 502);
  assert.equal(rects.length, 20);
  assertFirstGlyph(rects, 387.5, 'letter-spaced eyebrow text');
});

test('M1243 guard: lone host-aligned text keeps container-width centering (M993/M994 path)', () => {
  // Lone centered line: container-wide box [145, 855], host-aligned frame
  // offset inside it (line x = 145 + (710-200)/2 = 400). Paint must keep the
  // container align width so the offset is reproduced exactly once — the fix
  // must not narrow this to the frame extent.
  const scene = makeScene({
    align: 'center', containerX: 145, containerW: 710,
    children: [
      { kind: 'text', role: 'text', id: 601, text: T20, x: 145, w: 710, lineX: 400, lineW: 200 },
    ],
  });
  const opts = layoutCallFor(scene.log, T20);
  assert.ok(opts, 'layoutText was called');
  assert.equal(opts.width, 710, 'lone host-aligned text keeps the 710 container align width');
  assert.equal(opts.maxWidth, 710);
  const rects = glyphRectsFor(scene.frames, 601);
  assertFirstGlyph(rects, 400, 'lone centered text');
});

test('M1243 guard: non-flush narrow box keeps container-width alignment', () => {
  // Narrow box whose settled frame does NOT start at the box left (frame
  // carries a container-relative offset of 255): paint must reproduce the
  // frame position via the container width, not snap to the box left with
  // the narrower width.
  const scene = makeScene({
    align: 'center', containerX: 145, containerW: 710,
    children: [
      { kind: 'text', role: 'text', id: 701, text: T20, x: 200, w: 200, lineX: 455, lineW: 200 },
    ],
  });
  const opts = layoutCallFor(scene.log, T20);
  assert.ok(opts, 'layoutText was called');
  assert.equal(opts.width, 710, 'non-flush frame keeps the container align width');
  const rects = glyphRectsFor(scene.frames, 701);
  assertFirstGlyph(rects, 455, 'non-flush framed text');
});
