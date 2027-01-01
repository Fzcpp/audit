// M994 regression: flippy `.eyebrow` — <p display:flex gap:9px> inside an 880px
// (content) container, inherited `text-align:center`. The <i> bar flex item is
// 22px at x=60..82; the raw text sibling becomes an anonymous flex item whose
// layout box is [91, 179.6, 227.2, 13.2]. Before the fix the painted glyphs were
// centered around x≈530 (+325px) because layoutOptionsFor took maxWidth/width
// from the grandparent content width (880) while the emit origin was the item's
// own x (91), and host-aligned line offsets (glyph.x already includes the
// text-align centering against the align width) were applied a second time.
// Kernel-only (kernel render-plan path, dist unified core + StyleRecord v2
// rows). Pure Node; no Chrome.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import {
  createSideTables,
  STYLE_V2_PAINT_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';

const V5_WASM = new Uint8Array(
  readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
const V5_CORE = (() => {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(V5_WASM), {});
  return { exports: instance.exports, memory: instance.exports.memory };
})();

function f32Bits(value) {
  return new Uint32Array(new Float32Array([value]).buffer)[0] >>> 0;
}

function styleRow(fields, color = [1, 1, 1, 1]) {
  const row = encodeStyleRecordV2(fields);
  row[STYLE_V2_PAINT_WORD.COLOR_R] = f32Bits(color[0]);
  row[STYLE_V2_PAINT_WORD.COLOR_G] = f32Bits(color[1]);
  row[STYLE_V2_PAINT_WORD.COLOR_B] = f32Bits(color[2]);
  row[STYLE_V2_PAINT_WORD.COLOR_A] = f32Bits(color[3]);
  return row;
}

function v2Resolver(rows) {
  const sideTables = createSideTables();
  const recomputedNodes = [...rows.keys()];
  const resolved = () => ({
    styles: null,
    stylesV2: rows,
    sideTables: null,
    sideTablesV2: sideTables,
    recomputedNodes,
    recomputedCount: recomputedNodes.length,
    cacheHitCount: 0,
    nodeErrors: [],
  });
  return {
    styleOf: (node) => rows.get(node) || null,
    resolveTree: () => resolved(),
    resolveDirty: () => resolved(),
    getStyleRecordV2: (node, pseudo) => (pseudo === undefined || pseudo === null ? rows.get(node) || null : null),
    getStyleRecordV2SideTables: () => sideTables,
  };
}

// --- minimal atlas + font engine mirroring the M514 contract used by
// runtime.test.mjs (createMc514Like* shapes), self-contained for this file. ---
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

// Honest M514 layoutText: wraps at maxWidth, centers/aligns glyph.x against
// `width` (the align box), exactly like air-font text-layout.mjs. Glyphs are
// 10px advances (metrics provider below reports 10).
function layoutTextHonest(options) {
  const metrics = options.metricsProvider;
  const font = options.font;
  metrics.getMetrics(font);
  const lineHeightPx = options.lineHeightPx && options.lineHeightPx > 0 ? options.lineHeightPx : font.sizePx * 1.2;
  const advanceFor = (cp) => {
    const raw = metrics.getAdvance.length >= 2 ? metrics.getAdvance(font, cp) : metrics.getAdvance(cp);
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : font.sizePx * 0.5;
  };
  const text = String(options.text ?? '');
  const normalized = text.replace(/\s+/g, ' ').trim();
  const maxWidth = options.maxWidth !== undefined && Number.isFinite(options.maxWidth) ? options.maxWidth : Infinity;
  const words = normalized.length === 0 ? [''] : normalized.split(' ');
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
    font: { family: 'Arial', weight: 400, style: 'normal', sizePx: 20 },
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

// Scene: wrapper(880 content) > p.eyebrow(display:flex, textAlign:center)
//   > <i> bar (x=60,w=22) + text node (anonymous flex item box x=91,w=227.2).
// Per M967 the flex container's content width reaching the text paint is the
// 880px container width while the emit origin is the item x (91): the honest
// layout centers the 200px line in 880 (offset 340) and paints it at
// 91+340=431.., centered near x=531 — the observed +325px shift. The <p>
// therefore HAS an 880px content box here (variant 2 uses 440px to prove the
// own-box rule beats any wider parent width, not just the grandparent's).
// Text: 20 visible glyphs at 10px advance = 200px content, single line.
function makeScene({ parentContentW }) {
  const text20 = 'ABCDEFGHIJ0123456789'; // 20 chars, 200px at 10px advance
  const textNode = { nodeType: 3, nodeId: 202, textContent: text20 };
  const bar = { nodeId: 201, tagName: 'I', childNodes: [] };
  const eyebrow = { nodeId: 200, tagName: 'P', childNodes: [bar, textNode] };
  const wrapper = { nodeId: 199, tagName: 'DIV', childNodes: [eyebrow] };
  const root = { nodeId: 198, tagName: 'DIV', childNodes: [wrapper] };
  bar.parentNode = eyebrow;
  textNode.parentNode = eyebrow;
  eyebrow.parentNode = wrapper;
  wrapper.parentNode = root;

  const rows = new Map([
    [root, styleRow({ display: 'block' })],
    [wrapper, styleRow({ display: 'block' })],
    [bar, styleRow({ display: 'block' })],
    [eyebrow, styleRow({
      display: 'flex', flexDirection: 'row', textAlign: 'center',
      fontSize: 20, lineHeight: 24,
    })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 880, h: 400, contentX: 0, contentY: 0, contentW: 880, contentH: 400 }],
    [wrapper, { x: 0, y: 0, w: 880, h: 400, contentX: 0, contentY: 0, contentW: 880, contentH: 400 }],
    [eyebrow, { x: 0, y: 170, w: parentContentW, h: 40, contentX: 0, contentY: 170, contentW: parentContentW, contentH: 40 }],
    [bar, { x: 60, y: 179.6, w: 22, h: 13.2, contentX: 60, contentY: 179.6, contentW: 22, contentH: 13.2 }],
    [textNode, { x: 91, y: 179.6, w: 227.2, h: 13.2, contentX: 91, contentY: 179.6, contentW: 227.2, contentH: 13.2 }],
  ]);

  const atlasGlyphs = {};
  for (const ch of new Set(text20)) {
    const cp = ch.codePointAt(0);
    atlasGlyphs[`Arial|400|normal|20|${cp}`] = {
      codePoint: cp, u0: 0.02, v0: 0.1, u1: 0.03, v1: 0.2,
      width: 10, height: 24, penOffsetX: 0, baselineY: 18,
    };
  }
  // space glyph (word wrap in honest layout uses single-space joined words;
  // text20 has no spaces so no space glyph is painted, but the atlas may be
  // probed for it during populate — provide it anyway).
  atlasGlyphs['Arial|400|normal|20|32'] = {
    codePoint: 32, u0: 0.02, v0: 0.1, u1: 0.03, v1: 0.2, width: 10, height: 24, penOffsetX: 0, baselineY: 18,
  };
  const atlas = createAtlas(atlasGlyphs);
  const log = { layoutCalls: [], emitCalls: [] };
  const fontEngine = createFontEngine(atlas, log);
  const frames = [];
  const runtime = createAirRuntime({
    unifiedCore: V5_CORE,
    styleResolver: v2Resolver(rows),
    layoutEngine: {
      layoutTree: () => ({ layoutOf: (n) => boxes.get(n) || null }),
      layoutOf: (n) => boxes.get(n) || null,
    },
    fontEngine,
    measureText: (text) => ({ width: [...text].length * 10, height: 24 }),
    renderer: {
      drawPlan(input) {
        frames.push(input);
        return { instanceCount: input.count, drawCalls: 1, textureUploads: 0 };
      },
    },
    viewport: { width: 880, height: 400, dpr: 1 },
  });
  runtime.init({ root });
  return { runtime, log, frames, textNode, eyebrow };
}

function glyphRects(frames) {
  assert.equal(frames.length >= 1, true, 'a frame was drawn');
  return frames[frames.length - 1].items
    .filter((i) => i.kind === RENDER_KIND.GLYPH)
    .map((i) => i.rect);
}

test('M994: anonymous flex item text aligns/wraps in its own box, not the 880px grandparent (flippy .eyebrow)', () => {
  const scene = makeScene({ parentContentW: 880 });
  const res = scene.runtime.renderFrame(1);
  assert.equal(res.rendered, true, res.error || 'eyebrow frame failed');

  const opts = scene.log.layoutCalls[0];
  assert.ok(opts, 'layoutText was called');
  assert.equal(opts.textAlign, 'center');
  // Own anonymous-item box width (227.2), never the 880px wrapper width.
  assert.ok(Math.abs(opts.maxWidth - 227.2) <= 1e-6, `maxWidth must be the item box 227.2, got ${opts.maxWidth}`);
  assert.ok(Math.abs(opts.width - 227.2) <= 1e-6, `width (align box) must be the item box 227.2, got ${opts.width}`);

  const rects = glyphRects(scene.frames);
  assert.equal(rects.length, 20, 'all 20 glyphs painted');
  const minX = Math.min(...rects.map((r) => r[0]));
  const maxX = Math.max(...rects.map((r) => r[0] + r[2]));
  // Centered inside [91, 318.2]: content 200px -> offset (227.2-200)/2 = 13.6.
  // The kernel plan packs rect coordinates as f32, so pin the exact f32
  // representation of the expected geometry.
  assert.equal(minX, Math.fround(91 + 13.6), `first glyph at f32(104.6), got ${minX}`);
  assert.equal(maxX, Math.fround(91 + 13.6 + 200), `last glyph right edge at f32(304.6), got ${maxX}`);
  // The M967 symptom: glyphs centered around x≈530 (shifted +325px right).
  const center = (minX + maxX) / 2;
  assert.ok(center < 320, `glyph center ${center} must stay inside the item box, not shift toward 530`);
  assert.ok(rects.every((r) => r[0] >= 91 - 1e-6 && r[0] + r[2] <= 91 + 227.2 + 1e-6),
    'every glyph stays within the anonymous item box [91, 318.2]');
});

test('M994: text whose parent is a flex container uses its own layout box even when the parent HAS a (wider) box', () => {
  const scene = makeScene({ parentContentW: 440 });
  const res = scene.runtime.renderFrame(1);
  assert.equal(res.rendered, true, res.error || 'eyebrow frame failed');

  const opts = scene.log.layoutCalls[0];
  assert.ok(Math.abs(opts.maxWidth - 227.2) <= 1e-6,
    `maxWidth must be the item box 227.2, not the flex parent 440; got ${opts.maxWidth}`);
  assert.ok(Math.abs(opts.width - 227.2) <= 1e-6,
    `width must be the item box 227.2, not 440; got ${opts.width}`);

  const rects = glyphRects(scene.frames);
  assert.equal(rects.length, 20);
  const minX = Math.min(...rects.map((r) => r[0]));
  assert.equal(minX, Math.fround(104.6), `first glyph at f32(104.6), got ${minX}`);
});

test('M994: host-aligned lines (glyph.x already offset) are emitted exactly once — no second textAlign centering', () => {
  // A font engine whose layoutText already positions glyphs for a 227.2 align
  // box (first glyph x = 13.6) but reports the WRONG options width back is not
  // the case here; instead pin the emit contract directly: originX must be the
  // item x (91) and the painted first glyph = 91 + 13.6, applied once.
  const scene = makeScene({ parentContentW: 880 });
  const res = scene.runtime.renderFrame(1);
  assert.equal(res.rendered, true, res.error || 'eyebrow frame failed');
  const emit = scene.log.emitCalls[0];
  assert.ok(emit, 'emitGlyphQuads was called');
  assert.equal(emit.originX, 91, 'emit origin is the anonymous item x');
  const firstLine = emit.lines[0];
  assert.ok(Math.abs(firstLine.glyphs[0].x - 13.6) <= 1e-6,
    `host layout already centered the line: first glyph.x = 13.6, got ${firstLine.glyphs[0].x}`);
  const rects = glyphRects(scene.frames);
  assert.equal(rects[0][0], Math.fround(104.6),
    `painted first glyph = origin 91 + host offset 13.6 (once) = f32(104.6), got ${rects[0][0]}`);
});

test('M994: plain block text (no flex parent, no wrap on the text itself) keeps container-width behavior', () => {
  // Guard: a normal paragraph inside an 880px block container, text node box
  // spanning the full container width. The fix must not narrow it:
  // maxWidth/width stay 880 and glyphs center in 880.
  const text20 = 'ABCDEFGHIJ0123456789';
  const textNode = { nodeType: 3, nodeId: 302, textContent: text20 };
  const para = { nodeId: 301, tagName: 'P', childNodes: [textNode] };
  const wrapper = { nodeId: 300, tagName: 'DIV', childNodes: [para] };
  const root = { nodeId: 299, tagName: 'DIV', childNodes: [wrapper] };
  textNode.parentNode = para;
  para.parentNode = wrapper;
  wrapper.parentNode = root;
  const rows = new Map([
    [root, styleRow({ display: 'block' })],
    [wrapper, styleRow({ display: 'block' })],
    [para, styleRow({
      display: 'block', textAlign: 'center', fontSize: 20, lineHeight: 24,
    })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 880, h: 400, contentX: 0, contentY: 0, contentW: 880, contentH: 400 }],
    [wrapper, { x: 0, y: 0, w: 880, h: 400, contentX: 0, contentY: 0, contentW: 880, contentH: 400 }],
    [para, { x: 0, y: 100, w: 880, h: 24, contentX: 0, contentY: 100, contentW: 880, contentH: 24 }],
    // Block text box spans the container (lone centered line: box w = full
    // 880 so own-box and container readings coincide).
    [textNode, { x: 0, y: 100, w: 880, h: 24, contentX: 0, contentY: 100, contentW: 880, contentH: 24 }],
  ]);
  const atlasGlyphs = {};
  for (const ch of new Set(text20)) {
    const cp = ch.codePointAt(0);
    atlasGlyphs[`Arial|400|normal|20|${cp}`] = {
      codePoint: cp, u0: 0.02, v0: 0.1, u1: 0.03, v1: 0.2, width: 10, height: 24, penOffsetX: 0, baselineY: 18,
    };
  }
  const atlas = createAtlas(atlasGlyphs);
  const log = { layoutCalls: [], emitCalls: [] };
  const fontEngine = createFontEngine(atlas, log);
  const frames = [];
  const runtime = createAirRuntime({
    unifiedCore: V5_CORE,
    styleResolver: v2Resolver(rows),
    layoutEngine: { layoutTree: () => ({ layoutOf: (n) => boxes.get(n) || null }), layoutOf: (n) => boxes.get(n) || null },
    fontEngine,
    measureText: (text) => ({ width: [...text].length * 10, height: 24 }),
    renderer: {
      drawPlan(input) {
        frames.push(input);
        return { instanceCount: input.count, drawCalls: 1, textureUploads: 0 };
      },
    },
    viewport: { width: 880, height: 400, dpr: 1 },
  });
  runtime.init({ root });
  const res = runtime.renderFrame(1);
  assert.equal(res.rendered, true, res.error || 'block frame failed');
  const opts = log.layoutCalls[0];
  assert.equal(opts.maxWidth, 880, 'plain block text keeps the 880px container align width');
  assert.equal(opts.width, 880);
  const rects = frames[frames.length - 1].items.filter((i) => i.kind === RENDER_KIND.GLYPH).map((i) => i.rect);
  assert.equal(rects.length, 20);
  const minX = Math.min(...rects.map((r) => r[0]));
  assert.ok(Math.abs(minX - ((880 - 200) / 2)) <= 1e-6, `block text centered in 880: first glyph at 340, got ${minX}`);
});
