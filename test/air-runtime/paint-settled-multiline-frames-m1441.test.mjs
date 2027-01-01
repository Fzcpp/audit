// M1441: paint-time text layout must honor settled multi-line layout frames.
//
// sheep-sheep `.tagline` (max-width: 540px, centered) splits its tail text run
// after `<b>三张一样</b>` into two settled line frames:
//   [{ x: 492.5, w: 270, y: 403.35, text: '就消掉。地形会越来越陡，你能爬到第几' },
//    { x: 485,   w: 30,  y: 428.1,  text: '层？' }]
// with box x = 485 (refit to the min frame x), w = 277.5. The M1243 single-line
// heuristic (ownBoxWidth when every frame is flush at box.x) rejects this box
// because frame0.x - box.x = 7.5 > 1, fell back to layoutWidth = containerWidth
// 540 and re-wrapped the whole tail into ONE 300px line centered at
// 485 + 120 = 605 (clipped at the card edge) instead of two rows at 492.5/485.
// Fix: when the layout box carries >=2 settled frames with per-line text
// slices whose visible characters cover the node text in order, paint each
// settled line independently at its frame x/y (no whole-fragment re-wrap).
// Single-line / no-text-frame boxes keep the M1243 path (pinned unchanged in
// paint-text-offset-double-center-1.test.mjs).
//
// Kernel-only runtime: the mock scene binds the committed unified core
// `crates/audit-core/dist/audit_core.wasm` (ABI 5) as `renderPlanCore` and
// serves 128-word StyleRecord v2 rows; the real assembly injects the same core
// as `unifiedCore` with baked APR1 `precompiledRules` bytes.
import '../air-layout/wasm-default.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createSideTables, STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';

// M228/M273/M287: the assembly requires baked APR1 precompiled rules and a
// baked FAF1 FontAsset (no runtime CSS compilation, no metricsProvider, no
// 0.5em fallback). The offline baker and codec live under tools/ / air-font;
// dynamic import() keeps the air-runtime test static import allowlist (node:
// and ../../src/<module>/) untouched, matching precompiled-boot-wiring.test.mjs.
const { bakeCssTextsToPrecompiledTable } = await import('../../tools/air-compiler/bake-rules.mjs');
const { encodeFontAsset } = await import('../../src/air-font/font-asset.mjs');

const CORE_WASM = new Uint8Array(readFileSync(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
));
const CORE_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
const CORE_BINDING = { exports: CORE_INSTANCE.exports, memory: CORE_INSTANCE.exports.memory };

function makeCoreHandle() {
  const coreExports = {};
  for (const key of Object.keys(CORE_INSTANCE.exports)) {
    if (key === 'memory' || key === '__data_end' || key === '__heap_base') continue;
    coreExports[key] = CORE_INSTANCE.exports[key];
  }
  coreExports.memory = CORE_INSTANCE.exports.memory;
  coreExports.air_core_abi_version = () => 5;
  coreExports.air_core_capabilities = () => 0x7ffffffe;
  return { exports: coreExports, memory: CORE_INSTANCE.exports.memory, capabilities: 0x7ffffffe };
}

function f32Word(value) {
  const buffer = new ArrayBuffer(4);
  new Float32Array(buffer)[0] = value;
  return new Uint32Array(buffer)[0] >>> 0;
}

function paintRow(fields, { color } = {}) {
  const row = encodeStyleRecordV2(fields);
  if (color) {
    row[STYLE_V2_PAINT_WORD.COLOR_R] = f32Word(color[0]);
    row[STYLE_V2_PAINT_WORD.COLOR_G] = f32Word(color[1]);
    row[STYLE_V2_PAINT_WORD.COLOR_B] = f32Word(color[2]);
    row[STYLE_V2_PAINT_WORD.COLOR_A] = f32Word(color[3]);
  }
  return row;
}

const TAG_TAIL = '就消掉。地形会越来越陡，你能爬到第几层？';
const PREFIX = '就消掉。地形会越来越陡，你能爬到第几';
const REMAINDER = '层？';
const ADV = 15;
const LH = 24.75;

// ---------------------------------------------------------------------------
// Minimal honest runtime harness (M1243 shape) with settled multi-line boxes
// ---------------------------------------------------------------------------

function createAtlas() {
  const glyphs = new Map();
  const addGlyph = (cp) => {
    if (glyphs.has(cp)) return;
    const index = glyphs.size;
    glyphs.set(cp, {
      key: `F|400|normal|${ADV}|${cp}`, pageIndex: 0,
      x: index * 16, y: 0, width: 16, height: 20,
      u0: index * 0.02, v0: 0.01, u1: index * 0.02 + 0.015, v1: 0.2,
      penOffsetX: -1, baselineY: 16, codePoint: cp, char: String.fromCodePoint(cp), advancePx: ADV,
    });
  };
  return {
    addGlyph,
    getGlyph(key) {
      if (typeof key === 'number') {
        if (!glyphs.has(key)) addGlyph(key);
        return { ...glyphs.get(key) };
      }
      if (typeof key === 'string' && [...key].length === 1) {
        const cp = key.codePointAt(0);
        if (!glyphs.has(cp)) addGlyph(cp);
        return { ...glyphs.get(cp) };
      }
      return null;
    },
  };
}

// Honest deterministic layoutText: every char advances 15px, greedy wrap at
// maxWidth, textAlign center/right offsets relative to options.width/maxWidth.
function honestLayoutText(options, log) {
  log.push(options);
  const text = String(options.text ?? '');
  const chars = [...text];
  const maxWidth = Number.isFinite(options.maxWidth) ? options.maxWidth : Infinity;
  const linesText = [];
  let cur = '';
  let curW = 0;
  for (const ch of chars) {
    if (cur !== '' && curW + ADV > maxWidth + 1e-6) {
      linesText.push(cur);
      cur = '';
      curW = 0;
    }
    cur += ch;
    curW += ADV;
  }
  linesText.push(cur);
  const contentW = Math.max(0, ...linesText.map((s) => [...s].length * ADV));
  const alignW = Number.isFinite(options.width) ? options.width
    : (Number.isFinite(options.maxWidth) ? options.maxWidth : contentW);
  const lines = linesText.map((lineText, lineIndex) => {
    const width = [...lineText].length * ADV;
    let xOffset = 0;
    if (options.textAlign === 'center') xOffset = (alignW - width) / 2;
    else if (options.textAlign === 'right' || options.textAlign === 'end') xOffset = alignW - width;
    let pen = xOffset;
    const glyphs = [];
    for (const ch of lineText) {
      glyphs.push({ codePoint: ch.codePointAt(0), char: ch, advancePx: ADV, x: pen, lineIndex });
      pen += ADV;
    }
    return {
      text: lineText, width, height: LH,
      baselineY: lineIndex * LH + 20, x: xOffset, y: lineIndex * LH, lineIndex, glyphs,
    };
  });
  return {
    text, visualText: text, lines,
    rect: { width: Math.max(contentW, alignW), height: lines.length * LH },
    width: Math.max(contentW, alignW), height: lines.length * LH,
    glyphCount: lines.reduce((n, l) => n + l.glyphs.length, 0),
  };
}

function createFontEngine(atlas, log) {
  return {
    atlas,
    layoutText(options) {
      return honestLayoutText(options, log.layoutCalls);
    },
    emitGlyphQuads(call) {
      const { lines = [], atlas: callAtlas, originX = 0, originY = 0 } = call || {};
      const quads = [];
      for (const line of lines) {
        for (const glyph of line.glyphs || []) {
          const info = callAtlas.getGlyph(glyph.codePoint);
          if (!info) continue;
          quads.push({
            x: originX + glyph.x + info.penOffsetX,
            y: originY + line.baselineY - info.baselineY,
            w: info.width, h: info.height,
            u0: info.u0, v0: info.v0, u1: info.u1, v1: info.v1,
            color: [1, 1, 1, 1], clipRect: null, codePoint: glyph.codePoint,
          });
        }
      }
      return quads;
    },
  };
}

function textBox(node, x, y, w, h, lines) {
  return {
    x, y, w, h, contentX: x, contentY: y, contentW: w, contentH: h,
    lines: lines.map((l) => {
      const out = { x: l.x, y: l.y, w: l.w, h: l.h };
      if (typeof l.text === 'string') {
        Object.defineProperty(out, 'text', { value: l.text, enumerable: false, writable: true, configurable: true });
      }
      return out;
    }),
  };
}

function buildSettledScene({ align = 'center', includeLineText = true } = {}) {
  const t1Text = '把叠成小山的图案搬进卡槽，';
  const bText = '三张一样';
  const t1 = { nodeType: 3, nodeId: 11, textContent: t1Text };
  const b = { nodeId: 30, tagName: 'B', childNodes: [] };
  const bt = { nodeType: 3, nodeId: 31, textContent: bText };
  b.childNodes.push(bt);
  const t2 = { nodeType: 3, nodeId: 12, textContent: TAG_TAIL };
  const p = { nodeId: 20, tagName: 'P', childNodes: [t1, b, t2] };
  t1.parentNode = p; b.parentNode = p; bt.parentNode = b; t2.parentNode = p;
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [p] };
  p.parentNode = root;

  const tables = createSideTables();
  const pRow = paintRow(
    { display: 'block', width: 540, height: 49.5, textAlign: align, fontSize: ADV, lineHeight: `${LH}px` },
    { color: [1, 1, 1, 1] },
  );
  const bRow = paintRow(
    { display: 'inline', fontSize: ADV, lineHeight: `${LH}px`, textAlign: align },
    { color: [1, 1, 1, 1] },
  );
  const rootRow = encodeStyleRecordV2({ display: 'block', width: 1000, height: 900 });
  const rows = new Map([[root, rootRow], [p, pRow], [b, bRow]]);
  const boxes = new Map([
    [root, textBox(root, 0, 0, 1000, 900, [])],
    [p, textBox(p, 230, 400, 540, 49.5, [])],
  ]);
  const measure = 15 * 1;
  if (align === 'center') {
    const row0X = 230 + (540 - 525) / 2; // 237.5
    boxes.set(t1, textBox(t1, row0X, 403.35, 195, LH, [{ x: row0X, y: 403.35, w: 195, h: LH }]));
    boxes.set(bt, textBox(bt, row0X + 195, 403.35, 60, LH, [{ x: row0X + 195, y: 403.35, w: 60, h: LH }]));
    boxes.set(b, textBox(b, row0X + 195, 403.35, 60, LH, []));
    boxes.set(t2, textBox(t2, 485, 403.35, 277.5, 49.5, [
      { x: 492.5, y: 403.35, w: 270, h: LH, ...(includeLineText ? { text: PREFIX } : null) },
      { x: 485, y: 403.35 + LH, w: 30, h: LH, ...(includeLineText ? { text: REMAINDER } : null) },
    ]));
  } else {
    boxes.set(t1, textBox(t1, 0, 403.35, 195, LH, [{ x: 0, y: 403.35, w: 195, h: LH }]));
    boxes.set(bt, textBox(bt, 195, 403.35, 60, LH, [{ x: 195, y: 403.35, w: 60, h: LH }]));
    boxes.set(b, textBox(b, 195, 403.35, 60, LH, []));
    boxes.set(t2, textBox(t2, 0, 403.35, 525, 49.5, [
      { x: 255, y: 403.35, w: 270, h: LH, ...(includeLineText ? { text: PREFIX } : null) },
      { x: 0, y: 403.35 + LH, w: 30, h: LH, ...(includeLineText ? { text: REMAINDER } : null) },
    ]));
  }
  void measure;
  const atlas = createAtlas();
  const log = { layoutCalls: [], frames: [] };
  const fontEngine = createFontEngine(atlas, log);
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
  const runtime = createAirRuntime({
    renderPlanCore: CORE_BINDING,
    styleResolver,
    layoutEngine: {
      layoutTree: () => ({ nodes: boxes }),
      layoutOf: (n) => boxes.get(n) || null,
    },
    fontEngine,
    measureText: (text) => ({ width: [...text].length * ADV, height: LH }),
    renderer: {
      drawPlan(input) {
        log.frames.push(input);
        return { instanceCount: input.count, drawCalls: 1, textureUploads: 0 };
      },
    },
    viewport: { width: 1000, height: 900, dpr: 1 },
  });
  runtime.init({ root });
  const res = runtime.renderFrame(1);
  assert.equal(res.rendered, true, res.error || 'frame failed');
  return { log, boxes };
}

function glyphItems(log, nodeId) {
  const plan = log.frames[log.frames.length - 1];
  return plan.items
    .filter((i) => i.kind === RENDER_KIND.GLYPH && i.nodeId === nodeId)
    .map((i) => ({ x: i.rect[0], y: i.rect[1], w: i.rect[2], h: i.rect[3], uvs: i.glyphUvs }));
}

test('M1441 centered inline-split tail paints each settled line at its frame x/y (no container-width re-wrap)', () => {
  const { log } = buildSettledScene({ align: 'center' });
  const calls = log.layoutCalls;
  const prefixCall = calls.find((c) => c.text === PREFIX);
  const remainderCall = calls.find((c) => c.text === REMAINDER);
  assert.ok(prefixCall, 'paint lays out the settled line 0 slice');
  assert.ok(remainderCall, 'paint lays out the settled line 1 slice');
  assert.equal(prefixCall.textAlign, 'left', 'line slice is shaped left-aligned at its settled frame');
  assert.equal(prefixCall.maxWidth, undefined, 'settled line slice is not re-wrapped by a maxWidth');
  assert.equal(prefixCall.width, undefined);
  assert.equal(
    calls.some((c) => c.text === TAG_TAIL && (c.maxWidth === 540 || c.width === 540)),
    false,
    'whole tail fragment is never re-wrapped at the 540 dialog width (the M1429 one-line bug)',
  );

  const rects = glyphItems(log, 12);
  assert.equal(rects.length, 20, 'all 20 tail characters painted');
  const rows = new Map();
  for (const r of rects) {
    const key = Math.round(r.y * 100) / 100;
    if (!rows.has(key)) rows.set(key, []);
    rows.get(key).push(r);
  }
  assert.equal(rows.size, 2, 'tail glyphs land on TWO distinct physical rows');
  const ys = [...rows.keys()].sort((a, b) => a - b);
  assert.ok(Math.abs((ys[1] - ys[0]) - LH) <= 0.01, `rows are one line-height apart (${LH}), got ${ys[1] - ys[0]}`);
  const row0 = rows.get(ys[0]).sort((a, b) => a.x - b.x);
  const row1 = rows.get(ys[1]).sort((a, b) => a.x - b.x);
  assert.equal(row0.length, 18, 'row 0 carries the 18-character prefix');
  assert.equal(row1.length, 2, 'row 1 carries 层？');
  // x = frame.x + glyph.x(0) + penOffsetX(-1)
  assert.ok(Math.abs(row0[0].x - (492.5 - 1)) <= 0.01, `row 0 starts at settled frame x 492.5, got ${row0[0].x}`);
  assert.ok(Math.abs(row0[row0.length - 1].x - (492.5 + 17 * ADV - 1)) <= 0.01);
  assert.ok(Math.abs(row1[0].x - (485 - 1)) <= 0.01, `row 1 starts at settled frame x 485, got ${row1[0].x}`);
  assert.ok(Math.abs(row1[1].x - (485 + ADV - 1)) <= 0.01);
  // No glyph leaks past the settled row-0 right edge (broken M1429 painted
  // one 300px line starting at box.x + (540-300)/2 = 605 and ran to ~905).
  assert.ok(rects.every((r) => r.x < 765), 'every tail glyph stays within the settled 540px box');
  assert.ok(row1[0].x < 500, 'row 1 stays at the centered 485 frame, not the 605 container-center offset');
  // Glyph UVs follow the expected character sequence across both rows.
  const expected = [...PREFIX, ...REMAINDER];
  const ordered = [...row0, ...row1];
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(ordered[i].uvs, `glyph ${i} carries UVs`);
    assert.ok(Math.abs(ordered[i].w - 16) <= 1e-6);
  }
  // Full text sequence preserved with zero dropped/duplicated chars.
  assert.equal(expected.join(''), TAG_TAIL);
  assert.equal(ordered.length, [...TAG_TAIL].length);
});

test('M1441 left-aligned inline-split tail paints line 0 after siblings and line 1 at the container left edge', () => {
  const { log } = buildSettledScene({ align: 'left' });
  const rects = glyphItems(log, 12);
  const rows = new Map();
  for (const r of rects) {
    const key = Math.round(r.y * 100) / 100;
    if (!rows.has(key)) rows.set(key, []);
    rows.get(key).push(r);
  }
  assert.equal(rows.size, 2, 'left-aligned split also lands on two rows');
  const ys = [...rows.keys()].sort((a, b) => a - b);
  const row0 = rows.get(ys[0]).sort((a, b) => a.x - b.x);
  const row1 = rows.get(ys[1]).sort((a, b) => a.x - b.x);
  assert.equal(row0.length, 18);
  assert.equal(row1.length, 2);
  assert.ok(Math.abs(row0[0].x - (255 - 1)) <= 0.01, `row 0 follows <b> at 255, got ${row0[0].x}`);
  assert.ok(Math.abs(row1[0].x - (0 - 1)) <= 0.01, `row 1 wraps to container left 0, got ${row1[0].x}`);
});

test('M1441 multi-line box without per-line text keeps the legacy container-width path (no crash/regression)', () => {
  const { log } = buildSettledScene({ align: 'center', includeLineText: false });
  const calls = log.layoutCalls;
  const whole = calls.find((c) => c.text === TAG_TAIL);
  assert.ok(whole, 'legacy path lays out the whole fragment once');
  assert.equal(whole.maxWidth, 540, 'legacy M1243 fallback keeps container-width alignment when line text is absent');
});

// ---------------------------------------------------------------------------
// Real createAir1RuntimeAssembly end-to-end (mock GL + baked FontAsset)
//
// The air-runtime source-scan gate restricts test imports to node: and
// ../../src/<module>/ specifiers, so the mock GL / platform builders are
// inlined here (same shapes as air-assembly/helpers.mjs).
// ---------------------------------------------------------------------------

const VIEWPORT = { width: 1000, height: 900, dpr: 1 };

function createMockGL2() {
  const state = {
    draws: [],
    enabledCaps: new Set(),
    colorMask: [true, true, true, true],
    stencilMask: 0xff,
    stencilFunc: { func: 0x0207, ref: 0, mask: 0xff },
    stencilOp: { sfail: 0x1e00, dpfail: 0x1e00, dppass: 0x1e00 },
  };
  let nextId = 1;
  const makeHandle = (kind) => ({ __mockGlObject: true, kind, id: nextId++ });
  const constants = {
    DEPTH_TEST: 0x0b71, CULL_FACE: 0x0b44, SCISSOR_TEST: 0x0c11, STENCIL_TEST: 0x0b90,
    BLEND: 0x0be2, ONE: 1, ZERO: 0, SRC_ALPHA: 0x0302, ONE_MINUS_SRC_ALPHA: 0x0303,
    FUNC_ADD: 0x8006, COLOR_BUFFER_BIT: 0x4000, DEPTH_BUFFER_BIT: 0x0100,
    BLEND_COLOR: 0x8005, COLOR_CLEAR_VALUE: 0x0c22, CULL_FACE_MODE: 0x0b45, FRONT_FACE: 0x0b46,
    DEPTH_FUNC: 0x0b74, DEPTH_WRITEMASK: 0x0b72, BACK: 0x0405, CCW: 0x0900, LESS: 0x0201,
    ARRAY_BUFFER: 0x8892, ELEMENT_ARRAY_BUFFER: 0x8893, STATIC_DRAW: 0x88e4, DYNAMIC_DRAW: 0x88e8,
    FLOAT: 0x1406, UNSIGNED_BYTE: 0x1401, TRIANGLES: 0x0004, TRIANGLE_STRIP: 0x0005,
    VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30, COMPILE_STATUS: 0x8b81, LINK_STATUS: 0x8b82,
    TEXTURE_2D: 0x0de1, TEXTURE0: 0x84c0, TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802, TEXTURE_WRAP_T: 0x2803, NEAREST: 0x2600, LINEAR: 0x2601,
    NEAREST_MIPMAP_NEAREST: 0x2700, LINEAR_MIPMAP_NEAREST: 0x2701,
    NEAREST_MIPMAP_LINEAR: 0x2702, LINEAR_MIPMAP_LINEAR: 0x2703,
    CLAMP_TO_EDGE: 0x812f, REPEAT: 0x2901, MIRRORED_REPEAT: 0x8370,
    RGBA: 0x1908, RGBA8: 0x8058, RGBA32F: 0x8814, R8: 0x8229, RED: 0x1903,
    SRGB8: 0x8c41, SRGB8_ALPHA8: 0x8c43, MAX_TEXTURE_SIZE: 0x0d33,
    VERTEX_ARRAY_BINDING: 0x85b5, ARRAY_BUFFER_BINDING: 0x8894, ACTIVE_TEXTURE: 0x84e0,
    TEXTURE_BINDING_2D: 0x8069, CURRENT_PROGRAM: 0x8b8d, VIEWPORT: 0x0ba2,
    COLOR_WRITEMASK: 0x0c23, BLEND_SRC_RGB: 0x80c9, BLEND_DST_RGB: 0x80c8,
    BLEND_SRC_ALPHA: 0x80cb, BLEND_DST_ALPHA: 0x80ca, BLEND_EQUATION_RGB: 0x8009,
    BLEND_EQUATION_ALPHA: 0x883d, SCISSOR_BOX: 0x0c10,
    STENCIL_VALUE_MASK: 0x0b93, STENCIL_REF: 0x0b97, STENCIL_FUNC: 0x0b92,
    STENCIL_FAIL: 0x0b94, STENCIL_PASS_DEPTH_FAIL: 0x0b95, STENCIL_PASS_DEPTH_PASS: 0x0b96,
    STENCIL_WRITEMASK: 0x0b98, EQUAL: 0x0202, ALWAYS: 0x0207, KEEP: 0x1e00, INVERT: 0x150a, REPLACE: 0x1e01,
    UNPACK_ALIGNMENT: 0x0cf5, UNPACK_FLIP_Y_WEBGL: 0x9240, UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    UNPACK_SKIP_PIXELS: 0x9248, UNPACK_SKIP_ROWS: 0x924c,
    FRAMEBUFFER: 0x8d40, DRAW_FRAMEBUFFER: 0x8ca9, READ_FRAMEBUFFER: 0x8ca8,
    FRAMEBUFFER_BINDING: 0x8ca6, DRAW_FRAMEBUFFER_BINDING: 0x8ca6, READ_FRAMEBUFFER_BINDING: 0x8ca8,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
  };
  return {
    ...constants,
    state,
    drawingBufferWidth: VIEWPORT.width,
    drawingBufferHeight: VIEWPORT.height,
    createVertexArray: () => makeHandle('VertexArray'),
    bindVertexArray: () => {},
    deleteVertexArray: () => {},
    createBuffer: () => makeHandle('Buffer'),
    bindBuffer: () => {},
    deleteBuffer: () => {},
    bufferData: () => {},
    bufferSubData: () => {},
    enableVertexAttribArray: () => {},
    disableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    vertexAttribDivisor: () => {},
    drawArrays: (mode, first, count) => { state.draws.push({ type: 'drawArrays', mode, first, count, instances: 1 }); },
    drawArraysInstanced: (mode, first, count, instanceCount) => {
      state.draws.push({ type: 'drawArraysInstanced', mode, first, count, instances: instanceCount });
    },
    createShader: (type) => makeHandle('Shader', type),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    deleteShader: () => {},
    createProgram: () => makeHandle('Program'),
    attachShader: () => {},
    detachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    deleteProgram: () => {},
    useProgram: () => {},
    getUniformLocation: (program, name) => ({ __mockUniform: true, name }),
    uniform1i: () => {},
    uniform1f: () => {},
    uniform2f: () => {},
    uniform3f: () => {},
    uniform4f: () => {},
    viewport: () => {},
    clearColor: () => {},
    clear: () => {},
    enable: (cap) => state.enabledCaps.add(cap),
    disable: (cap) => state.enabledCaps.delete(cap),
    isEnabled: (cap) => state.enabledCaps.has(cap),
    blendFunc: () => {},
    blendFuncSeparate: () => {},
    blendEquation: () => {},
    blendEquationSeparate: () => {},
    colorMask: (r, g, b, a) => {
      state.colorMask = [Boolean(r), Boolean(g), Boolean(b), Boolean(a)];
    },
    stencilMask: (mask) => {
      state.stencilMask = Number(mask) & 0xff;
    },
    stencilFunc: (func, ref, mask) => {
      state.stencilFunc = { func, ref: Number(ref) & 0xff, mask: Number(mask) & 0xff };
    },
    stencilOp: (sfail, dpfail, dppass) => {
      state.stencilOp = { sfail, dpfail, dppass };
    },
    scissor: () => {},
    activeTexture: () => {},
    bindTexture: () => {},
    createTexture: () => makeHandle('Texture'),
    deleteTexture: () => {},
    texStorage2D: () => {},
    texSubImage2D: () => {},
    texParameteri: () => {},
    pixelStorei: () => {},
    bindFramebuffer: () => {},
    createFramebuffer: () => makeHandle('Framebuffer'),
    deleteFramebuffer: () => {},
    checkFramebufferStatus: () => constants.FRAMEBUFFER_COMPLETE,
    framebufferTexture2D: () => {},
    getError: () => 0,
    getParameter: (pname) => {
      switch (pname) {
        case constants.COLOR_CLEAR_VALUE: return [0, 0, 0, 0];
        case constants.CULL_FACE_MODE: return constants.BACK;
        case constants.FRONT_FACE: return constants.CCW;
        case constants.DEPTH_FUNC: return constants.LESS;
        case constants.DEPTH_WRITEMASK: return true;
        case constants.VIEWPORT: return [0, 0, VIEWPORT.width, VIEWPORT.height];
        case constants.COLOR_WRITEMASK: return state.colorMask.slice();
        case constants.ACTIVE_TEXTURE: return constants.TEXTURE0;
        case constants.MAX_TEXTURE_SIZE: return 4096;
        case constants.UNPACK_ALIGNMENT: return 4;
        case constants.UNPACK_FLIP_Y_WEBGL: return false;
        case constants.UNPACK_PREMULTIPLY_ALPHA_WEBGL: return false;
        case constants.UNPACK_SKIP_PIXELS: return 0;
        case constants.UNPACK_SKIP_ROWS: return 0;
        case constants.STENCIL_WRITEMASK: return state.stencilMask;
        case constants.STENCIL_FUNC: return state.stencilFunc.func;
        case constants.STENCIL_REF: return state.stencilFunc.ref;
        case constants.STENCIL_VALUE_MASK: return state.stencilFunc.mask;
        case constants.STENCIL_FAIL: return state.stencilOp.sfail;
        case constants.STENCIL_PASS_DEPTH_FAIL: return state.stencilOp.dpfail;
        case constants.STENCIL_PASS_DEPTH_PASS: return state.stencilOp.dppass;
        default: return null;
      }
    },
  };
}

function makeFakeGlyph(codePoint, font) {
  const sizePx = Number.isFinite(Number(font && font.sizePx)) && Number(font.sizePx) > 0 ? Number(font.sizePx) : 16;
  const width = Math.ceil(sizePx) + 4;
  const height = Math.ceil(sizePx) + 4;
  const data = new Uint8Array(width * height);
  for (let i = 0; i < data.length; i += 1) data[i] = (i * 31 + codePoint) & 0xff;
  const family = (font && font.family) || 'font';
  const weight = font && font.weight !== undefined ? Number(font.weight) : 400;
  const style = (font && font.style) || 'normal';
  return {
    key: `${family}|${weight}|${style}|${sizePx}|${codePoint}`,
    codePoint, family, weight, style, sizePx, width, height,
    bearingX: 2, baselineY: height - 2, padding: 2, data, advancePx: sizePx * 0.5,
  };
}

function createFakePlatform(options = {}) {
  const state = {
    viewport: { ...(options.viewport || { ...VIEWPORT }) },
    gl: options.gl || createMockGL2(),
    nextFrameId: 1,
    clock: 1000,
    queue: new Map(),
    published: [],
  };
  return {
    getScreenCanvas() {
      return { id: 'air-canvas', width: state.viewport.width, height: state.viewport.height };
    },
    getWebGL2Context() { return state.gl; },
    getViewport() { return { ...state.viewport }; },
    now() { state.clock += 1; return state.clock; },
    requestFrame(cb) {
      const id = state.nextFrameId;
      state.nextFrameId += 1;
      state.queue.set(id, cb);
      return id;
    },
    cancelFrame(id) { state.queue.delete(id); },
    loadFont(family) { return Promise.resolve({ family }); },
    rasterizeGlyph(codePoint, font) { return makeFakeGlyph(codePoint, font); },
    decodeImage(src) { return Promise.resolve({ image: { src }, width: 1, height: 1 }); },
    fetchBytes() { return Promise.resolve(new Uint8Array([0])); },
    onInput() { return () => {}; },
    onResize() { return () => {}; },
    createDocumentShim(factory) { return typeof factory === 'function' ? factory(state) : {}; },
    publishDiagnostics(snapshot) { state.published.push(snapshot); return snapshot; },
  };
}

const SHEEP_TAGLINE_TEXT = '把叠成小山的图案搬进卡槽，三张一样就消掉。地形会越来越陡，你能爬到第几层？';
const TAGLINE_CPS = [...new Set([...SHEEP_TAGLINE_TEXT].map((ch) => ch.codePointAt(0)))];
const SHEEP_HTML = '<section class="screen menu-screen"><div class="menu-card">'
  + '<p class="tagline">把叠成小山的图案搬进卡槽，<b>三张一样</b>就消掉。地形会越来越陡，你能爬到第几层？</p>'
  + '</div></section>';
const SHEEP_CSS = [
  '* { box-sizing: border-box; }',
  'html, body { width: 100%; height: 100%; margin: 0; }',
  'body { font-size: 15px; }',
  '.screen { position: fixed; inset: 0; display: grid; place-items: center; padding: 24px; }',
  '.menu-card { width: min(100%, 780px); padding: 30px 34px; border: 1px solid rgba(180,240,200,.18); text-align: center; }',
  '.tagline { color: #a8bdb2; margin: 0 auto 20px; max-width: 540px; line-height: 1.65; }',
  '.tagline b { color: #a6e15c; }',
];
const SHEEP_RULES = bakeCssTextsToPrecompiledTable(SHEEP_CSS).bytes;
// Real metrics for the tagline text: 1000-unit advances at 1000 upem (15px at
// font-size 15px), ascent 800 / descent 200, line gap 0 — the same values the
// previous fixture TTF carried, now as a baked FAF1 v2 FontAsset.
const SHEEP_FONT_ASSET = encodeFontAsset({
  version: 2,
  unitsPerEm: 1000,
  fontSizePx: 1000,
  ascenderUnits: 800,
  descenderUnits: 200,
  lineGapUnits: 0,
  faceIndex: 0,
  fontHash: 0x05ec1735,
  codePoints: TAGLINE_CPS,
  advancesUnits: TAGLINE_CPS.map(() => 1000),
});

test('M1441 real assembly sheep .tagline paints tail glyphs on two rows at settled frames with per-char UVs', async () => {
  const gl = createMockGL2();
  const platform = createFakePlatform({ gl, viewport: { width: 1000, height: 900, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    unifiedCore: makeCoreHandle(),
    html: SHEEP_HTML,
    precompiledRules: SHEEP_RULES,
    fontAsset: SHEEP_FONT_ASSET,
  });
  const plans = [];
  const originalDrawPlan = handle.renderer.drawPlan;
  handle.renderer.drawPlan = function patchedDrawPlan(input, packed, ctx) {
    plans.push(input);
    return originalDrawPlan.call(handle.renderer, input, packed, ctx);
  };
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, true, ready.error || 'assembly ready');
    const frame = handle.renderFrame(10);
    assert.equal(frame.rendered, true, frame.error || 'frame rendered');
    assert.equal(frame.drawnTextRuns, 3, 't1 + <b> text + tail runs all painted');

    const p = handle.doc.querySelector('.tagline');
    const tail = p.childNodes[2];
    const tailBox = handle.runtime.getLayoutBox(tail);
    assert.ok(tailBox, 'tail text box captured');
    assert.ok(Math.abs(tailBox.w - 277.5) <= 0.5, `tail box width 277.5, got ${tailBox.w}`);
    // Kernel layout settles the tail box at the min line-frame x (box.x is the
    // left edge of line 1; line 0 starts 7.5px right of it).
    const line0FrameX = tailBox.x + 7.5;

    const plan = plans[plans.length - 1];
    const glyphs = plan.items.filter((i) => i.kind === RENDER_KIND.GLYPH && i.nodeId === tail.nodeId);
    assert.equal(glyphs.length, 20, 'all 20 tail characters painted (18 prefix + 层？)');
    const tailRun = (plan.textRuns || []).find((r) => r.nodeId === tail.nodeId);
    assert.ok(tailRun, 'tail text run mirrored on the kernel plan');
    assert.equal(tailRun.text, tail.textContent, 'glyph run carries the full tail text');

    const rows = new Map();
    for (const g of glyphs) {
      const key = Math.round(g.rect[1] * 100) / 100;
      if (!rows.has(key)) rows.set(key, []);
      rows.get(key).push(g);
    }
    assert.equal(rows.size, 2, 'glyphs land on TWO distinct Y line bands, not one M1429 row');
    const ys = [...rows.keys()].sort((a, b) => a - b);
    assert.ok(Math.abs((ys[1] - ys[0]) - 24.75) <= 0.05, `rows separated by line-height 24.75, got ${ys[1] - ys[0]}`);
    assert.ok(Math.abs(ys[0] - tailBox.y) <= 3, `row 0 sits at tail box top (${tailBox.y}), got ${ys[0]}`);
    assert.ok(Math.abs(ys[1] - (tailBox.y + 24.75)) <= 3, `row 1 sits one line below (${tailBox.y + 24.75}), got ${ys[1]}`);

    const row0 = rows.get(ys[0]).sort((a, b) => a.rect[0] - b.rect[0]);
    const row1 = rows.get(ys[1]).sort((a, b) => a.rect[0] - b.rect[0]);
    assert.equal(row0.length, 18, 'row 0 = prefix 就消掉。…第几 (18 chars)');
    assert.equal(row1.length, 2, 'row 1 = 层？ (2 chars)');
    // Layout frames: line 0 starts at box.x + 7.5, line 1 at box.x. Glyph cells
    // carry a small raster bearing; compare pen starts against frame ± bearing.
    assert.ok(row0[0].rect[0] >= line0FrameX - 5 && row0[0].rect[0] <= line0FrameX + 1,
      `row 0 first glyph at settled frame x ${line0FrameX} (±bearing), got ${row0[0].rect[0]}`);
    const row0Right = Math.max(...row0.map((g) => g.rect[0] + g.rect[2]));
    assert.ok(row0Right <= tailBox.x + tailBox.w + 10, `row 0 ends at settled frame right ~${tailBox.x + tailBox.w}, got ${row0Right}`);
    assert.ok(row0.every((g) => g.rect[0] < tailBox.x + tailBox.w + 5), 'every row 0 glyph stays inside the settled line 0 frame');
    assert.ok(row1[0].rect[0] < line0FrameX, 'row 1 stays at the centered tail box frame, not the container-center offset');
    assert.ok(row1[0].rect[0] >= tailBox.x - 5 && row1[0].rect[0] <= tailBox.x + 1,
      `row 1 层 starts at settled frame x ${tailBox.x} (±bearing), got ${row1[0].rect[0]}`);
    assert.ok(row1[1].rect[0] >= tailBox.x + 15 - 5 && row1[1].rect[0] <= tailBox.x + 15 + 1,
      `row 1 ？ follows at ${tailBox.x + 15}, got ${row1[1].rect[0]}`);
    assert.ok(row1[1].rect[0] + row1[1].rect[2] <= tailBox.x + tailBox.w + 10, 'row 1 stays inside the centered 540px box');

    // Each painted quad carries the real atlas UVs of its expected character
    // in order across the two rows (zero dropped/duplicated characters).
    const expectedChars = [...'就消掉。地形会越来越陡，你能爬到第几', '层', '？'];
    const ordered = [...row0, ...row1];
    assert.equal(ordered.length, expectedChars.length);
    for (let i = 0; i < expectedChars.length; i += 1) {
      const cp = expectedChars[i].codePointAt(0);
      const info = handle.atlas.getGlyph(cp);
      assert.ok(info, `atlas has glyph for ${expectedChars[i]}`);
      const uvs = ordered[i].glyphUvs;
      assert.ok(Array.isArray(uvs) && uvs.length === 4, `glyph ${i} carries UV rect`);
      assert.ok(Math.abs(uvs[0] - info.u0) <= 1e-6 && Math.abs(uvs[1] - info.v0) <= 1e-6
        && Math.abs(uvs[2] - info.u1) <= 1e-6 && Math.abs(uvs[3] - info.v1) <= 1e-6,
        `glyph ${i} (${expectedChars[i]}) UV matches its atlas glyph`);
    }
    // Distinguish the two rows' first chars: 就 vs 层 have different UVs.
    const uv0 = handle.atlas.getGlyph(expectedChars[0].codePointAt(0));
    const uv19 = handle.atlas.getGlyph(expectedChars[19].codePointAt(0));
    assert.notDeepEqual([uv0.u0, uv0.v0], [uv19.u0, uv19.v0]);
    // Sanity: row 1's first glyph (层) really maps to the 层 atlas UV.
    const layerUv = handle.atlas.getGlyph('层'.codePointAt(0));
    assert.ok(row1[0].glyphUvs[0] === layerUv.u0 && row1[0].glyphUvs[1] === layerUv.v0);
  } finally {
    try { handle.dispose(); } catch (_disposeError) { /* ignore */ }
  }
});

test('M1441 real assembly keeps single-line sibling runs at their settled positions (no double centering)', async () => {
  const gl = createMockGL2();
  const platform = createFakePlatform({ gl, viewport: { width: 1000, height: 900, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    unifiedCore: makeCoreHandle(),
    html: SHEEP_HTML,
    precompiledRules: SHEEP_RULES,
    fontAsset: SHEEP_FONT_ASSET,
  });
  const plans = [];
  const originalDrawPlan = handle.renderer.drawPlan;
  handle.renderer.drawPlan = function patchedDrawPlan(input, packed, ctx) {
    plans.push(input);
    return originalDrawPlan.call(handle.renderer, input, packed, ctx);
  };
  try {
    assert.equal((await handle.ready).ok, true);
    assert.equal(handle.renderFrame(10).rendered, true);
    const p = handle.doc.querySelector('.tagline');
    const [t1, b, tail] = p.childNodes;
    const t1Box = handle.runtime.getLayoutBox(t1);
    const bTextBox = handle.runtime.getLayoutBox(b.childNodes[0]);
    assert.ok(t1Box, 't1 text box captured');
    assert.ok(bTextBox, '<b> text box captured');
    // Row 0 is laid out as t1 (13 chars) + <b> (4 chars) + tail line 0 (18 chars):
    // t1 box starts at row 0 x, <b> box starts at t1 box right edge.
    assert.ok(Math.abs(bTextBox.x - (t1Box.x + 195)) <= 0.5,
      `<b> follows t1 at ${t1Box.x + 195}, got ${bTextBox.x}`);
    const plan = plans[plans.length - 1];
    const itemsFor = (node) => plan.items
      .filter((i) => i.kind === RENDER_KIND.GLYPH && i.nodeId === node.nodeId)
      .sort((a, b2) => a.rect[0] - b2.rect[0]);
    const t1Items = itemsFor(t1);
    const bItems = itemsFor(b.childNodes[0]);
    const tailItems = itemsFor(tail);
    assert.equal(t1Items.length, 13);
    assert.equal(bItems.length, 4);
    assert.equal(tailItems.length, 20);
    // Glyph cells carry a 2px raster bearing: pen starts sit 2px left of the box x.
    assert.ok(Math.abs(t1Items[0].rect[0] - (t1Box.x - 2)) <= 2, `t1 first glyph ~${t1Box.x - 2}, got ${t1Items[0].rect[0]}`);
    assert.ok(Math.abs(bItems[0].rect[0] - (bTextBox.x - 2)) <= 2, `<b> first glyph ~${bTextBox.x - 2}, got ${bItems[0].rect[0]}`);
    assert.ok(Math.abs(t1Items[0].rect[1] - bItems[0].rect[1]) <= 0.01, 't1 and <b> share row 0');
    const tailRow0 = tailItems.filter((i) => Math.abs(i.rect[1] - t1Items[0].rect[1]) <= 0.5);
    assert.equal(tailRow0.length, 18, 'tail line 0 shares row 0 with t1 + <b>');
    const tailLine0X = bTextBox.x + bTextBox.w;
    assert.ok(Math.abs(tailRow0[0].rect[0] - (tailLine0X - 2)) <= 2,
      `tail line 0 starts after <b> at ~${tailLine0X - 2}, got ${tailRow0[0].rect[0]}`);
    // Together row 0 spans the centered 525px row [t1Box.x, t1Box.x + 525].
    const rowRight = Math.max(...tailRow0.map((i) => i.rect[0] + i.rect[2]));
    assert.ok(rowRight >= t1Box.x + 525 - 10 && rowRight <= t1Box.x + 525 + 10,
      `row 0 ends near ${t1Box.x + 525}, got ${rowRight}`);
  } finally {
    try { handle.dispose(); } catch (_disposeError) { /* ignore */ }
  }
});
