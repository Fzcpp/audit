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

function el(nodeId, tagName = 'DIV') {
  return { nodeId, tagName, nodeType: 1, childNodes: [] };
}

test('intrinsic narrow box width does not force last glyph wrap when container has ample room', () => {
  const root = el(1, 'BODY');
  const wrap = el(2, 'DIV');
  wrap.className = 'wrap';
  const text = ' LOWPOLY 游戏厅 · 立体三消';
  const t = { nodeId: 3, nodeType: 3, tagName: '#TEXT', textContent: text, data: text };
  t.parentNode = wrap;
  wrap.childNodes = [t];
  wrap.parentNode = root;
  root.childNodes = [wrap];

  const resolver = createKernelTestHarness([
    { selector: 'body', declarations: { display: 'block', width: '1000px', height: '900px' } },
    { selector: '.wrap', declarations: { display: 'flex', 'flex-direction': 'column', 'align-items': 'center', width: '500px', 'font-size': '13px', 'letter-spacing': '1.92px', 'line-height': '18px', color: 'rgb(200,220,120)' } },
  ]);
  const styleRes = resolver.resolveTree(root, { viewport: { width: 1000, height: 900, dpr: 1 } });

  const boxes = new Map([
    [root, { x: 0, y: 0, width: 1000, height: 900, contentW: 1000, w: 1000, h: 900 }],
    [wrap, { x: 250, y: 100, width: 500, height: 40, contentW: 500, w: 500, h: 40 }],
    [t, { x: 380, y: 100, width: 184.22784423828125, height: 18, w: 184.22784423828125, h: 18 }],
  ]);

  const ltCalls = [];
  function metricsAdvance(cp) {
    return cp === 0x20 ? 3.363 : (cp >= 0x4E00 ? 13.92 : 8.4);
  }
  const fontEngine = {
    font: { family: 'MockEyebrow', sizePx: 13 },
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
      for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        const adv = metricsAdvance(ch.codePointAt(0));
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
      if (cur.length || lines.length === 0) lines.push({ width: w, height: 18, y: lines.length * 18, glyphs: cur.map(() => ({ x: 0, advancePx: 10 })) });
      const totalW = lines.reduce((m, l) => Math.max(m, l.width), 0);
      ltCalls.push({ maxWidth: opts.maxWidth, lineCount: lines.length, width: totalW });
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

  const draws = [];
  const renderer = {
    beginFrame() {},
    drawPlan(input) {
      draws.push({ count: input.count });
      return { drawCalls: 1, instanceCount: input.count, textureUploads: 0, drawMs: 0.1 };
    },
    endFrame() {},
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
    renderer,
    composite: { composite() { return { ok: true }; } },
    viewport: { width: 1000, height: 900 },
    now: () => 1000,
  });
  runtime.init({ root });
  const result = runtime.renderFrame(0);
  resolver.dispose();
  assert.equal(result.rendered, true, JSON.stringify(result));
  assert.ok(ltCalls.length >= 1, 'layoutText called for text node');
  const lastCall = ltCalls[ltCalls.length - 1];
  assert.equal(lastCall.lineCount, 1, 'single-line title is not spuriously wrapped into 2 lines: ' + JSON.stringify(ltCalls));
});
