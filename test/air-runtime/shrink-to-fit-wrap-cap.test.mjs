// M720 regression: SHRINKWRAP intrinsic-width auto text boxes were wrapped to
// their own measured narrow width. `layoutOptionsFor` set `maxWidth` from the
// settled narrow box (`rect.w` / flex item width / flush settled frame extent)
// even when the box has no explicit CSS width or max-width; paint-time
// `layoutText` then wrapped single-line text ("BRICK BREAKER", star labels,
// "12") into vertical columns whenever its measured line ran a hair wider
// than the settled width. Fix: auto-width shrink-to-fit boxes wrap against the
// wider containing block; explicit CSS width/max-width boxes keep wrapping.
// Pure Node; no Chrome.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));
const V5_CORE = (() => {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(V5_WASM), {});
  return { exports: instance.exports, memory: instance.exports.memory };
})();

function el(nodeId, tagName) {
  return { nodeId, tagName, nodeType: 1, childNodes: [] };
}

// Paint metrics: letters 12px, space 4px. 'BRICK BREAKER' = 12*12 + 4 = 148px,
// so a narrow 60px box wraps it into 3 lines (BRICK / BREAK / ER) if clamped.
const TITLE = 'BRICK BREAKER';
function advanceOf(cp) {
  return cp === 0x20 ? 4 : 12;
}
function lineWidthOf(chars) {
  let w = 0;
  for (const ch of chars) w += advanceOf(ch.codePointAt(0));
  return w;
}

function makeRig({ parentCss, parentBox, parentTag = 'DIV', attachTextToParent = true, textBox }) {
  const root = el(1, 'BODY');
  const parent = el(2, parentTag);
  parent.className = 'parent';
  const text = { nodeId: 3, nodeType: 3, tagName: '#TEXT', textContent: TITLE, data: TITLE };
  text.parentNode = parent;
  parent.childNodes = [text];
  parent.parentNode = root;
  root.childNodes = [parent];

  const resolver = createKernelTestHarness([
    { selector: 'body', declarations: { display: 'block', width: '1000px', height: '900px' } },
    { selector: '.parent', declarations: parentCss },
  ]);
  const styleRes = resolver.resolveTree(root, { viewport: { width: 1000, height: 900, dpr: 1 } });

  const boxes = new Map([
    [root, { x: 0, y: 0, width: 1000, height: 900, contentW: 1000, w: 1000, h: 900 }],
    [parent, parentBox],
    [text, textBox],
  ]);

  const ltCalls = [];
  const fontEngine = {
    font: { family: 'MockShrink', sizePx: 13 },
    atlas: { getGlyph() { return { u: 0, v: 0, w: 1, h: 1, page: 0 }; } },
    layoutTree() {},
    layoutText(opts) {
      const txt = String(opts && opts.text || '');
      const ls = Number(opts && opts.letterSpacing || 0);
      const maxW = opts && typeof opts.maxWidth === 'number' ? opts.maxWidth : Infinity;
      const chars = Array.from(txt);
      const lines = [];
      let cur = [];
      let w = 0;
      for (const ch of chars) {
        const adv = advanceOf(ch.codePointAt(0));
        const step = adv + (cur.length > 0 ? ls : 0);
        if (cur.length > 0 && w + step > maxW + 1e-4) {
          lines.push({ width: w, height: 18, y: lines.length * 18, glyphs: cur.map(() => ({ x: 0, advancePx: adv })) });
          cur = [];
          w = 0;
          if (ch === ' ') continue;
        }
        cur.push(ch);
        w += cur.length > 1 ? step : adv;
      }
      if (cur.length || lines.length === 0) lines.push({ width: w, height: 18, y: lines.length * 18, glyphs: cur.map(() => ({ x: 0, advancePx: 12 })) });
      const totalW = lines.reduce((m, l) => Math.max(m, l.width), 0);
      ltCalls.push({ maxWidth: opts.maxWidth, width: opts.width, lineCount: lines.length, widthSum: totalW });
      return { text: txt, lines, rect: { width: totalW, height: lines.length * 18 } };
    },
    emitGlyphQuads({ lines }) {
      const out = [];
      for (const l of lines) {
        for (let i = 0; i < (l.glyphs ? l.glyphs.length : 0); i++) out.push({ u: 0, v: 0, w: 1, h: 1, x: 0, y: 0, texOrAtlasPage: 0 });
      }
      return out;
    },
  };

  const runtime = createAirRuntime({
    unifiedCore: V5_CORE,
    styleResolver: {
      styleOf: (n) => styleRes.stylesV2.get(n) || null,
      resolveTree: () => styleRes,
      resolveDirty: () => styleRes,
      getStyleRecordV2: (n) => styleRes.stylesV2.get(n) || null,
      getStyleRecordV2SideTables: () => styleRes.sideTablesV2,
    },
    layoutEngine: { layoutTree() { return { layoutOf: (n) => boxes.get(n) || null }; } },
    fontEngine,
    renderer: {
      beginFrame() {},
      drawPlan(input) { return { drawCalls: 1, instanceCount: input.count, textureUploads: 0, drawMs: 0.1 }; },
      endFrame() {},
    },
    composite: { composite() { return { ok: true }; } },
    viewport: { width: 1000, height: 900 },
    now: () => 1000,
  });
  runtime.init({ root });
  const result = runtime.renderFrame(0);
  resolver.dispose();
  return { result, ltCalls };
}

test('M720: inline-block auto-width pill wraps at the wider containing block, not its own narrow measured width', () => {
  const rig = makeRig({
    parentCss: { display: 'inline-block', 'font-size': '13px', 'line-height': '18px' },
    parentBox: { x: 10, y: 40, width: 60, height: 20, contentW: 60, w: 60, h: 20 },
    parentTag: 'SPAN',
    textBox: { x: 10, y: 40, width: 60, height: 20, contentW: 60, w: 60, h: 20, lines: [{ x: 10, y: 40, w: 60, h: 18 }] },
  });
  assert.equal(rig.result.rendered, true, JSON.stringify(rig.result));
  const last = rig.ltCalls[rig.ltCalls.length - 1];
  assert.equal(last.lineCount, 1, 'auto-width pill title stays single line: ' + JSON.stringify(rig.ltCalls));
  assert.ok(last.maxWidth >= 600, 'shrink-to-fit box wraps at the 600px containing block, got ' + last.maxWidth);
  for (const call of rig.ltCalls) {
    assert.ok(call.lineCount === 1 || call.maxWidth >= 600, 'no paint pass wraps at the narrow 60px intrinsic width');
  }
});

test('M720: anonymous flex-item text retries at the wider flex container instead of wrapping at its narrow item box', () => {
  const rig = makeRig({
    parentCss: { display: 'flex', 'flex-direction': 'row', width: '600px', 'font-size': '13px', 'line-height': '18px' },
    parentBox: { x: 50, y: 10, width: 600, height: 40, contentW: 600, w: 600, h: 40 },
    textBox: { x: 80, y: 20, width: 60, height: 20, contentW: 60, w: 60, h: 20, lines: [{ x: 80, y: 20, w: 60, h: 18 }] },
  });
  assert.equal(rig.result.rendered, true, JSON.stringify(rig.result));
  assert.ok(rig.ltCalls.length >= 1, 'layoutText called');
  const last = rig.ltCalls[rig.ltCalls.length - 1];
  assert.equal(last.lineCount, 1, 'flex-item title is not wrapped to its narrow measured item width: ' + JSON.stringify(rig.ltCalls));
  assert.ok(last.maxWidth >= 600, 'wide retry uses the 600px flex container, got ' + last.maxWidth);
});

test('M720: explicit CSS width still wraps (must not widen a fixed-width box)', () => {
  const rig = makeRig({
    parentCss: { display: 'block', width: '80px', 'font-size': '13px', 'line-height': '18px' },
    parentBox: { x: 5, y: 10, width: 80, height: 54, contentW: 80, w: 80, h: 54 },
    textBox: { x: 5, y: 10, width: 80, height: 54, contentW: 80, w: 80, h: 54 },
  });
  assert.equal(rig.result.rendered, true, JSON.stringify(rig.result));
  assert.equal(rig.ltCalls.length, 1, 'explicit-width box never retries wide: ' + JSON.stringify(rig.ltCalls));
  const only = rig.ltCalls[0];
  assert.equal(only.maxWidth, 80, 'explicit width keeps the 80px wrap cap');
  assert.ok(only.lineCount > 1, 'explicit fixed-width box still wraps, got ' + only.lineCount);
});
