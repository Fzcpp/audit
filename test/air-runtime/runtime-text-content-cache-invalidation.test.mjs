// M1275 regression: a text node's content change must participate in the runtime's
// dirty/memoization invalidation even when no dirty record is queued for it. A HUD
// timer writing `label.textContent = '2:59'` (or '0' -> '1000') on the virtual tree
// between frames previously hit the clean-frame shortcut: renderFrame returned
// `{ rendered: false, reason: 'clean' }`, the layout cache kept the old text box and
// the next plan kept the stale glyph run, stale advance and stale centered x.
// Pure Node; no Chrome. Helpers are self-contained in this file.
import test from 'node:test';
import assert from 'node:assert/strict';

import { RENDER_KIND } from '../../src/air-contracts/index.mjs';
import {
  DISPLAY,
  JUSTIFY,
  STYLE_U32,
  TEXT_ALIGN,
  UNIT,
  createStyleRecord,
  readStyleF32,
  readStyleU32,
  writeStyleF32,
  writeStyleU32,
} from '../../src/air-contracts/style-contract.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';

const CHAR_ADVANCE = 10;
const SPACE_ADVANCE = 4;
const GLYPH_WIDTH = 8;
const GLYPH_HEIGHT = 24;
const FONT_SIZE = 20;
const LINE_HEIGHT = 24;
const CONTAINER_WIDTH = 200;
const CONTAINER_CENTER = CONTAINER_WIDTH / 2;

// HUD container: fixed-width row flex box (never resized by the text edit) whose
// anonymous text item is centered on the main axis. Text inside spans its own
// measured item box, so both the item x and the item width depend on the text.
function makeBoxStyle({
  display = 'block',
  justifyContent = 'flex-start',
  width = CONTAINER_WIDTH,
  height = 30,
  fontSize = FONT_SIZE,
  lineHeight = LINE_HEIGHT,
  textAlign = 'left',
} = {}) {
  const rec = createStyleRecord();
  writeStyleU32(rec, STYLE_U32.DISPLAY, display === 'flex' ? DISPLAY.FLEX : DISPLAY.BLOCK);
  writeStyleU32(rec, STYLE_U32.JUSTIFY, justifyContent === 'center' ? JUSTIFY.CENTER : JUSTIFY.FLEX_START);
  writeStyleU32(rec, STYLE_U32.WIDTH_U, UNIT.PX);
  writeStyleF32(rec, STYLE_U32.WIDTH_U + 1, width);
  writeStyleU32(rec, STYLE_U32.HEIGHT_U, UNIT.PX);
  writeStyleF32(rec, STYLE_U32.HEIGHT_U + 1, height);
  writeStyleF32(rec, STYLE_U32.FONT_SIZE, fontSize);
  writeStyleF32(rec, STYLE_U32.LINE_HEIGHT, lineHeight);
  writeStyleU32(rec, STYLE_U32.TEXT_ALIGN, TEXT_ALIGN[textAlign.toUpperCase()]);
  return rec;
}

function advanceOf(ch) {
  return ch === ' ' ? SPACE_ADVANCE : CHAR_ADVANCE;
}

function measureChars(text) {
  const chars = [...String(text ?? '')];
  return {
    chars,
    width: chars.reduce((sum, ch) => sum + advanceOf(ch), 0),
  };
}

function normalizeAlign(value) {
  if (typeof value === 'number') {
    if (value === TEXT_ALIGN.CENTER) return 'center';
    if (value === TEXT_ALIGN.RIGHT || value === TEXT_ALIGN.END) return 'right';
    return 'left';
  }
  if (typeof value === 'string') return value.trim().toLowerCase();
  return 'left';
}

function fontKeyForChar(ch) {
  return `font|400|normal|${FONT_SIZE}|${ch.codePointAt(0)}`;
}

// Self-contained glyph atlas with one quad per supported character.
function createAtlas() {
  const glyphs = new Map();
  for (const ch of '0123456789:A') {
    const cp = ch.codePointAt(0);
    glyphs.set(fontKeyForChar(ch), {
      key: fontKeyForChar(ch),
      pageIndex: 0,
      width: GLYPH_WIDTH,
      height: GLYPH_HEIGHT,
      u0: 0.01 * (cp % 16),
      v0: 0,
      u1: 0.01 * (cp % 16) + 0.01,
      v1: 0.1,
      penOffsetX: 0,
      baselineY: 18,
      codePoint: cp,
      char: ch,
    });
  }
  return {
    getGlyph(key) {
      return glyphs.get(key) || null;
    },
  };
}

// Honest M514 font engine: measures the CURRENT text, aligns lines against the
// align box width, emits atlas quads anchored at the layout box origin.
function createHonestFontEngine() {
  const atlas = createAtlas();
  const log = { layoutCalls: [], measureCalls: 0, emitCalls: 0 };
  function layoutText(options) {
    log.layoutCalls.push(options);
    const text = String(options.text ?? '');
    const measured = measureChars(text);
    const lineHeightPx = options.lineHeightPx > 0 ? options.lineHeightPx : LINE_HEIGHT;
    const alignWidth = Number.isFinite(options.width) && options.width > 0
      ? options.width
      : (Number.isFinite(options.maxWidth) && options.maxWidth > 0 ? options.maxWidth : measured.width);
    const align = normalizeAlign(options.textAlign);
    let xOffset = 0;
    if (align === 'center') xOffset = (alignWidth - measured.width) / 2;
    else if (align === 'right' || align === 'end') xOffset = alignWidth - measured.width;
    let pen = xOffset;
    const glyphs = [];
    for (const ch of measured.chars) {
      const advancePx = advanceOf(ch);
      glyphs.push({
        codePoint: ch.codePointAt(0),
        char: ch,
        advancePx,
        x: pen,
        lineIndex: 0,
      });
      pen += advancePx;
    }
    return {
      text,
      visualText: text,
      lines: [{
        text,
        width: measured.width,
        height: lineHeightPx,
        baselineY: lineHeightPx - 4,
        x: xOffset,
        y: 0,
        lineIndex: 0,
        glyphs,
      }],
      rect: { width: Math.max(measured.width, alignWidth), height: lineHeightPx },
      width: Math.max(measured.width, alignWidth),
      height: lineHeightPx,
      glyphCount: measured.chars.length,
    };
  }
  function measureText(text, style) {
    log.measureCalls += 1;
    const measured = measureChars(text);
    const lineHeight = style && Number.isFinite(Number(style.lineHeight)) && Number(style.lineHeight) > 0
      ? Number(style.lineHeight)
      : LINE_HEIGHT;
    return {
      width: measured.width,
      height: lineHeight,
      lines: [{ x: 0, y: 0, w: measured.width, h: lineHeight }],
    };
  }
  function emitGlyphQuads(callOptions) {
    log.emitCalls += 1;
    const { lines = [], atlas: callAtlas, originX = 0, originY = 0, font, keyResolver } = callOptions || {};
    const quads = [];
    for (const line of lines) {
      for (const glyph of line.glyphs || []) {
        const key = typeof keyResolver === 'function' ? keyResolver(glyph, line, font) : undefined;
        const info = callAtlas && callAtlas.getGlyph(key);
        if (!info) continue;
        const quad = {
          x: originX + glyph.x + info.penOffsetX,
          y: originY + (line.baselineY || 0) - info.baselineY,
          w: info.width,
          h: info.height,
          u0: info.u0,
          v0: info.v0,
          u1: info.u1,
          v1: info.v1,
          color: [1, 1, 1, 1],
          clipRect: null,
        };
        Object.defineProperty(quad, 'pageIndex', {
          value: info.pageIndex,
          enumerable: false,
          writable: true,
          configurable: true,
        });
        quads.push(quad);
      }
    }
    return quads;
  }
  return { atlas, layoutText, measureText, emitGlyphQuads, log };
}

function isTextNode(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.nodeType === 3) return true;
  return node.tagName === '#TEXT' || node.tagName === '#TEXT_NODE';
}

function nodeText(node) {
  if (typeof node.textContent === 'string') return node.textContent;
  if (typeof node.data === 'string') return node.data;
  if (typeof node.nodeValue === 'string') return node.nodeValue;
  if (typeof node.text === 'string') return node.text;
  return '';
}

function readPx(rec, unitSlot, valueSlot) {
  const unit = readStyleU32(rec, unitSlot);
  const value = readStyleF32(rec, valueSlot);
  return unit === UNIT.PX && Number.isFinite(value) && value >= 0 ? value : null;
}

function readTextStyle(rec) {
  const fontSize = readStyleF32(rec, STYLE_U32.FONT_SIZE);
  const lineHeight = readStyleF32(rec, STYLE_U32.LINE_HEIGHT);
  return {
    fontSize: Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 16,
    lineHeight: Number.isFinite(lineHeight) && lineHeight > 0
      ? lineHeight
      : (Number.isFinite(fontSize) && fontSize > 0 ? fontSize * 1.2 : 24),
    textAlign: normalizeAlign(readStyleU32(rec, STYLE_U32.TEXT_ALIGN)),
  };
}

// Minimal honest layout engine over the virtual tree. It also models a
// result cache whose key is node identity + style record + viewport only —
// text content is deliberately NOT part of the cache key. The runtime must
// therefore pass a changed text node as a dirty hint for the cached result to
// be invalidated; otherwise stale text boxes (width/x) are served.
function createHonestLayoutEngine() {
  const stats = { layoutCalls: 0, layoutPasses: 0, cacheHits: 0 };
  const dirtyHints = [];
  let cache = null;

  function keyEntries(rootNode, styleOf) {
    const entries = [];
    const seen = new Set();
    const stack = [rootNode];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || typeof node !== 'object' || seen.has(node)) continue;
      seen.add(node);
      entries.push(node, styleOf(node));
      const kids = Array.isArray(node.childNodes) ? node.childNodes : [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    return entries;
  }

  function keysEqual(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function computeLayout(rootNode, styleOf, measure) {
    const nodes = new Map();

    function layoutBox(node, x, y) {
      const rec = styleOf(node);
      if (!rec) return { x, y, w: 0, h: 0, contentX: x, contentY: y, contentW: 0, contentH: 0 };
      const display = readStyleU32(rec, STYLE_U32.DISPLAY);
      const w = readPx(rec, STYLE_U32.WIDTH_U, STYLE_U32.WIDTH_V) ?? (800 - x);
      const declaredH = readPx(rec, STYLE_U32.HEIGHT_U, STYLE_U32.HEIGHT_V);
      const box = {
        x,
        y,
        w,
        h: declaredH !== null && declaredH > 0 ? declaredH : 0,
        contentX: x,
        contentY: y,
        contentW: w,
        contentH: 0,
      };
      nodes.set(node, box);
      const kids = Array.isArray(node.childNodes) ? node.childNodes : [];
      const textStyle = readTextStyle(rec);

      if (display === DISPLAY.FLEX) {
        const justify = readStyleU32(rec, STYLE_U32.JUSTIFY);
        let rowWidth = 0;
        const items = [];
        for (const kid of kids) {
          if (!isTextNode(kid)) continue;
          const measured = measure(nodeText(kid), textStyle) || {};
          const width = Number.isFinite(measured.width) && measured.width >= 0 ? measured.width : 0;
          const height = Number.isFinite(measured.height) && measured.height > 0 ? measured.height : textStyle.lineHeight;
          items.push({ kid, width, height });
          rowWidth += width;
        }
        const free = Math.max(0, w - rowWidth);
        let cursorX = x + (justify === JUSTIFY.CENTER ? free / 2 : 0);
        let maxHeight = 0;
        for (const item of items) {
          const itemBox = {
            x: cursorX,
            y,
            w: Math.max(item.width, 1),
            h: item.height,
            contentX: cursorX,
            contentY: y,
            contentW: Math.max(item.width, 1),
            contentH: item.height,
          };
          nodes.set(item.kid, itemBox);
          cursorX += item.width;
          if (item.height > maxHeight) maxHeight = item.height;
        }
        box.contentH = maxHeight;
        if (!(box.h > 0)) box.h = maxHeight;
        return box;
      }

      let cursorY = y;
      for (const kid of kids) {
        if (isTextNode(kid)) {
          const measured = measure(nodeText(kid), textStyle) || {};
          const height = Number.isFinite(measured.height) && measured.height > 0 ? measured.height : textStyle.lineHeight;
          // Block text box spans the containing block's content width (host-aligned).
          const itemBox = {
            x,
            y: cursorY,
            w,
            h: height,
            contentX: x,
            contentY: cursorY,
            contentW: w,
            contentH: height,
          };
          nodes.set(kid, itemBox);
          cursorY += height;
        } else {
          const childBox = layoutBox(kid, x, cursorY);
          cursorY += childBox.h;
        }
      }
      box.contentH = cursorY - y;
      if (!(box.h > 0)) box.h = box.contentH;
      return box;
    }

    layoutBox(rootNode, 0, 0);
    return { nodes, pseudos: new Map(), sticky: new Map() };
  }

  const engine = {
    layoutTree(rootNode, ctx) {
      stats.layoutCalls += 1;
      const hint = ctx && ctx.dirtyNodes;
      dirtyHints.push(hint);
      const styleOf = ctx && typeof ctx.styleOf === 'function' ? ctx.styleOf : () => null;
      const entries = keyEntries(rootNode, styleOf);
      const forced = Array.isArray(hint) ? hint.length > 0 : Boolean(hint && typeof hint.size === 'number' && hint.size > 0);
      if (!forced && cache && keysEqual(cache.entries, entries)) {
        stats.cacheHits += 1;
        return cache.result;
      }
      const measure = typeof ctx.measureText === 'function'
        ? ctx.measureText
        : (text, style) => ({ width: measureChars(text).width, height: style.lineHeight });
      stats.layoutPasses += 1;
      const result = computeLayout(rootNode, styleOf, measure);
      cache = { entries, result };
      return result;
    },
    layoutOf(node) {
      return cache && cache.result && cache.result.nodes ? cache.result.nodes.get(node) || null : null;
    },
  };

  return { engine, stats, dirtyHints };
}

// Minimal virtual tree: root > hud (fixed 200px flex row, centered item) > text node.
// With `withOtherBranch`, a second unrelated block/text branch is added under root.
function createHarness({ initialText = '0', withOtherBranch = false, textNodeShape = 'textContent' } = {}) {
  const textNode = textNodeShape === 'data'
    ? { nodeType: 3, nodeId: 20, data: initialText }
    : { nodeType: 3, nodeId: 20, textContent: initialText };
  const hud = { nodeId: 10, tagName: 'DIV', nodeType: 1, childNodes: [textNode] };
  const rootChildren = [hud];
  textNode.parentNode = hud;

  const styles = new Map([
    [hud, makeBoxStyle({ display: 'flex', justifyContent: 'center' })],
    [textNode, null],
  ]);
  styles.set(textNode, styles.get(hud));

  let otherText = null;
  let other = null;
  if (withOtherBranch) {
    otherText = { nodeType: 3, nodeId: 31, textContent: 'A' };
    other = { nodeId: 30, tagName: 'DIV', nodeType: 1, childNodes: [otherText] };
    otherText.parentNode = other;
    rootChildren.push(other);
    styles.set(other, makeBoxStyle({ width: 120 }));
  }

  const root = { nodeId: 1, tagName: 'DIV', nodeType: 1, childNodes: rootChildren };
  hud.parentNode = root;
  if (other) other.parentNode = root;
  styles.set(root, makeBoxStyle());
  styles.set(textNode, styles.get(hud));

  const fontEngine = createHonestFontEngine();
  const layout = createHonestLayoutEngine();

  const styleCalls = { resolveTree: 0, resolveDirty: [] };
  const sideTables = { fontFamilies: ['font'] };
  const styleResolver = {
    resolveTree: () => {
      styleCalls.resolveTree += 1;
      return { styles, sideTables };
    },
    resolveDirty: (records) => {
      styleCalls.resolveDirty.push(records);
      return { styles, sideTables };
    },
    resolveNode: (node) => {
      if (!node || typeof node !== 'object') return null;
      const direct = styles.get(node);
      if (direct) return direct;
      const parent = node.parentNode;
      return parent && typeof parent === 'object' ? styles.get(parent) || null : null;
    },
  };

  const drawInputs = [];
  const renderer = {
    drawPlan(input) {
      drawInputs.push(input);
      return { instanceCount: input.count, drawCalls: 1, textureUploads: 0 };
    },
  };

  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver,
    layoutEngine: layout.engine,
    fontEngine,
    renderer,
    viewport: { width: 800, height: 600, dpr: 1 },
  });
  runtime.init({ root });

  return {
    runtime,
    root,
    hud,
    textNode,
    otherText,
    fontEngine,
    layoutStats: layout.stats,
    layoutHints: layout.dirtyHints,
    styleCalls,
    drawInputs,
  };
}

function lastDraw(harness) {
  const input = harness.drawInputs[harness.drawInputs.length - 1];
  assert.ok(input, 'expected a rendered draw plan');
  return input;
}

function lastRunTexts(harness) {
  return lastDraw(harness).textRuns.map((run) => run.text);
}

function lastRunRects(harness) {
  return lastDraw(harness).textRuns.map((run) => run.rect);
}

function lastGlyphXs(harness) {
  return lastDraw(harness).items
    .filter((item) => item.kind === RENDER_KIND.GLYPH)
    .map((item) => item.rect[0]);
}

test('text child 0 -> 1000 without parent style change invalidates layout and centered x', () => {
  const h = createHarness({ initialText: '0' });
  const first = h.runtime.renderFrame(10);
  assert.equal(first.rendered, true, first.error || 'first frame should render');
  assert.deepEqual(lastRunTexts(h), ['0']);
  assert.deepEqual(lastGlyphXs(h), [95], '10px text item centered in the 200px HUD row');
  assert.equal(lastRunRects(h)[0][2], 10, 'text run keeps the measured item width');
  assert.equal(h.layoutStats.layoutPasses, 1);

  // Timer tick: only the text child's content changes; the HUD keeps its style/box.
  h.textNode.textContent = '1000';
  const second = h.runtime.renderFrame(20);

  assert.equal(second.rendered, true, `text change must not be reported as a clean frame (got ${JSON.stringify(second)})`);
  assert.deepEqual(lastRunTexts(h), ['1000'], 'emitted text run carries the updated characters');
  assert.equal(h.fontEngine.log.layoutCalls[h.fontEngine.log.layoutCalls.length - 1].text, '1000',
    'text layout receives the updated text (no stale cached string)');
  assert.equal(h.layoutHints[h.layoutHints.length - 1].includes(h.textNode), true,
    'changed text node is handed to layout as the cache-invalidating dirty hint');
  assert.equal(h.layoutStats.layoutPasses, 2, 'layout cache was invalidated by the text change');
  assert.equal(h.layoutStats.cacheHits, 0, 'no stale cached layout result was served');

  assert.deepEqual(lastGlyphXs(h), [80, 90, 100, 110], '4 glyphs recentered in the fixed 200px HUD row');
  assert.equal(lastRunRects(h)[0][2], 40, 'text run uses the new measured width, not the stale 10px box');
  const xs = lastGlyphXs(h);
  const advanceCenter = (Math.min(...xs) + Math.max(...xs) + CHAR_ADVANCE) / 2;
  assert.ok(Math.abs(advanceCenter - CONTAINER_CENTER) <= 1e-6,
    `glyph advance span center ${advanceCenter} must stay centered at ${CONTAINER_CENTER}`);
  assert.equal(h.styleCalls.resolveTree, 1, 'no full-tree style re-resolve for a text-only change');
});

test('timer text 3:00 -> 2:59 updates emitted characters through the frame gate', () => {
  const h = createHarness({ initialText: '3:00' });
  const first = h.runtime.renderFrame(10);
  assert.equal(first.rendered, true);
  assert.deepEqual(lastRunTexts(h), ['3:00']);
  assert.deepEqual(lastGlyphXs(h), [80, 90, 100, 110]);

  h.textNode.textContent = '2:59';
  const second = h.runtime.renderFrame(20);
  assert.equal(second.rendered, true, 'same-width timer tick must still rebuild the plan');
  assert.deepEqual(lastRunTexts(h), ['2:59'], 'stale 3:00 string must not survive');
  assert.deepEqual(lastGlyphXs(h), [80, 90, 100, 110], 'updated timer keeps its centered x');
  assert.equal(h.fontEngine.log.layoutCalls[h.fontEngine.log.layoutCalls.length - 1].text, '2:59');
  assert.equal(h.layoutHints[h.layoutHints.length - 1].includes(h.textNode), true);

  // Repeating the frame with unchanged text stays on the clean shortcut.
  const callsBefore = h.layoutStats.layoutCalls;
  const passesBefore = h.layoutStats.layoutPasses;
  const third = h.runtime.renderFrame(30);
  assert.equal(third.rendered, false);
  assert.equal(third.reason, 'clean');
  assert.equal(h.layoutStats.layoutCalls, callsBefore, 'clean frame does not invoke layout');
  assert.equal(h.layoutStats.layoutPasses, passesBefore, 'unchanged text does not force another layout');
});

test('render-only request after a direct text edit escalates to layout; unchanged text stays paint-only', () => {
  const h = createHarness({ initialText: '0' });
  assert.equal(h.runtime.renderFrame(10).rendered, true);
  const passesAfterFirst = h.layoutStats.layoutPasses;

  h.textNode.textContent = '1000';
  const request = h.runtime.markRenderOnlyDirty('hud-test');
  assert.equal(request.renderOnly, true);
  const second = h.runtime.renderFrame(20);
  assert.equal(second.rendered, true);
  assert.equal(second.renderOnly, false, 'text content change must not remain paint-only');
  assert.deepEqual(lastRunTexts(h), ['1000']);
  assert.deepEqual(lastGlyphXs(h), [80, 90, 100, 110]);
  assert.equal(lastRunRects(h)[0][2], 40);
  assert.equal(h.layoutStats.layoutPasses, passesAfterFirst + 1);

  // A paint-only request with unchanged text keeps skipping layout.
  const paintOnly = h.runtime.markRenderOnlyDirty('canvas-overlay');
  assert.equal(paintOnly.renderOnly, true);
  const third = h.runtime.renderFrame(30);
  assert.equal(third.rendered, true);
  assert.equal(third.renderOnly, true, 'no text change: render-only frame stays paint-only');
  assert.equal(h.layoutStats.layoutPasses, passesAfterFirst + 1, 'paint-only frame did not relayout');
});

test('text change on one branch does not dirty unrelated text nodes or force full style resolve', () => {
  const h = createHarness({ initialText: '3:00', withOtherBranch: true });
  assert.equal(h.runtime.renderFrame(10).rendered, true);
  assert.deepEqual(lastRunTexts(h), ['3:00', 'A']);
  assert.equal(h.layoutStats.layoutCalls, 1);

  const clean = h.runtime.renderFrame(20);
  assert.equal(clean.rendered, false);
  assert.equal(clean.reason, 'clean', 'unchanged frame stays clean');
  assert.equal(h.layoutStats.layoutCalls, 1);

  h.textNode.textContent = '2:59';
  const changed = h.runtime.renderFrame(30);
  assert.equal(changed.rendered, true);
  assert.deepEqual(lastRunTexts(h), ['2:59', 'A'], 'unrelated branch still paints its text');
  const dirtyNodes = h.layoutHints[h.layoutHints.length - 1];
  assert.equal(dirtyNodes.includes(h.textNode), true, 'changed text node is the layout dirty hint');
  assert.equal(dirtyNodes.includes(h.otherText), false, 'unchanged text node is not marked dirty');
  assert.equal(h.styleCalls.resolveTree, 1, 'full-tree style resolve was not forced');
  assert.equal(h.layoutStats.layoutPasses, 2);
});

test('data-only text nodes paint live content and refresh when data changes', () => {
  const h = createHarness({ initialText: '3:00', textNodeShape: 'data' });
  const first = h.runtime.renderFrame(10);
  assert.equal(first.rendered, true, first.error || 'data-only text node frame should render');
  assert.deepEqual(lastRunTexts(h), ['3:00'], 'layout and paint read node.data when textContent is absent');
  assert.deepEqual(lastGlyphXs(h), [80, 90, 100, 110]);

  h.textNode.data = '9';
  const second = h.runtime.renderFrame(20);
  assert.equal(second.rendered, true, 'data mutation must invalidate the cached text');
  assert.deepEqual(lastRunTexts(h), ['9']);
  assert.deepEqual(lastGlyphXs(h), [95]);
});
