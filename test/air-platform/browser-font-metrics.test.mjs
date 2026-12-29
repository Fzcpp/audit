import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BROWSER_METRICS_VERSION,
  browserFontFaceKey,
  buildCanvasFontString,
  createBrowserMetricsProvider,
  normalizeFontFaceForCanvas,
  resolvePrimaryFamily,
} from '../../src/air-platform/browser-font-metrics.mjs';
import { buildGlyphFontString } from '../../src/air-platform/browser-glyph-rasterizer.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_PATH = path.resolve(TEST_DIR, '../../src/air-platform/browser-font-metrics.mjs');

function parseFont(fontString) {
  const sizeMatch = /([\d.]+)px/.exec(fontString);
  const size = sizeMatch ? Number(sizeMatch[1]) : 16;
  const bold = /\b(?:bold|[6-9]\d\d)\b/.test(fontString);
  const italic = /\b(?:italic|oblique)\b/.test(fontString);
  return { size, bold, italic };
}

function createFakeMeasureContext(options = {}) {
  const calls = [];
  const ctx = {
    font: '',
    calls,
    measureText(text) {
      calls.push({ text, font: this.font });
      const { size, bold } = parseFont(this.font);
      const factor = bold ? 1.1 : 1;
      let width = 0;
      for (const ch of String(text)) {
        width += size * (ch.codePointAt(0) >= 0x80 ? 1 * factor : 0.5 * factor);
      }
      if (options.pairKern && String(text) === 'AV') width += options.pairKern;
      if (options.pairKern && String(text) === 'fi') width += options.pairKern;
      const metrics = {};
      if (options.fontBoundingBox !== false) {
        const cjk = String(text).includes('国');
        metrics.fontBoundingBoxAscent = size * (cjk ? 1.0 : 0.8);
        metrics.fontBoundingBoxDescent = size * (cjk ? 0.3 : 0.2);
      }
      if (options.actualBoundingBox === true) {
        metrics.actualBoundingBoxAscent = size * 0.7;
        metrics.actualBoundingBoxDescent = size * 0.25;
      }
      if (options.zeroMetrics === true) {
        metrics.fontBoundingBoxAscent = 0;
        metrics.fontBoundingBoxDescent = 0;
      }
      return { width, ...metrics };
    },
  };
  return ctx;
}

function createFakeDocument(ctx) {
  const record = { createElementCalls: [], canvases: [], contexts: [] };
  const doc = {
    createElement(tag) {
      record.createElementCalls.push(tag);
      const canvas = {
        tagName: String(tag).toUpperCase(),
        width: 300,
        height: 150,
        getContext(type) {
          record.contexts.push(type);
          return type === '2d' ? ctx : null;
        },
      };
      record.canvases.push(canvas);
      return canvas;
    },
  };
  return { doc, record };
}

test('normalizeFontFaceForCanvas 与 resolvePrimaryFamily 归一化字体描述', () => {
  assert.deepEqual(
    normalizeFontFaceForCanvas({ family: 'Noto Sans SC', weight: 'bold', style: 'Italic', sizePx: 16 }),
    { family: 'Noto Sans SC', weight: 700, style: 'italic', sizePx: 16 },
  );
  assert.deepEqual(
    normalizeFontFaceForCanvas({ familyList: ['Segoe UI', 'Arial'], weight: '700', style: 'normal', sizePx: '20' }),
    { family: 'Segoe UI', weight: 700, style: 'normal', sizePx: 20 },
  );
  assert.deepEqual(
    normalizeFontFaceForCanvas({ family: '"Microsoft YaHei", sans-serif', fontWeight: 600, fontStyle: 'oblique 10deg', fontSizePx: 12 }),
    { family: 'Microsoft YaHei', weight: 600, style: 'oblique', sizePx: 12 },
  );
  assert.deepEqual(
    normalizeFontFaceForCanvas({}),
    { family: 'sans-serif', weight: 400, style: 'normal', sizePx: 16 },
  );
  assert.equal(resolvePrimaryFamily('"Segoe UI", Arial, sans-serif'), 'Segoe UI');
  assert.equal(resolvePrimaryFamily("'Arial Black', sans-serif"), 'Arial Black');
  assert.equal(resolvePrimaryFamily(['Cambria Math', 'serif']), 'Cambria Math');
  assert.equal(resolvePrimaryFamily(''), '');
  assert.equal(resolvePrimaryFamily(null), '');
  assert.equal(browserFontFaceKey({ family: 'Arial', weight: 700, style: 'normal', sizePx: 16 }), 'Arial|700|normal|16');
});

test('buildCanvasFontString 与字形栅格器 font string 完全同口径', () => {
  const descriptor = { family: 'Noto Sans SC', weight: 700, style: 'italic', sizePx: 16 };
  assert.equal(buildCanvasFontString(descriptor), buildGlyphFontString(descriptor));
  assert.equal(buildCanvasFontString(descriptor), 'italic 700 16px "Noto Sans SC"');
  assert.equal(
    buildCanvasFontString({ family: 'He said "hi"\\', weight: 'bold', style: 'Normal', sizePx: 12 }),
    'normal 700 12px "He said \\"hi\\"\\\\"',
  );
});

test('createBrowserMetricsProvider 通过 canvas measureText 提供 advance/metrics/kern 并缓存', () => {
  const ctx = createFakeMeasureContext({ pairKern: -1.5 });
  const { doc, record } = createFakeDocument(ctx);
  const provider = createBrowserMetricsProvider({ document: doc });

  assert.equal(provider.version, BROWSER_METRICS_VERSION);
  assert.equal(provider.hasKerning, true);
  assert.ok(provider.getAdvance.length >= 2, 'getAdvance 应为 face 形态 (face, cp)');
  assert.ok(provider.getKern.length >= 3, 'getKern 应为 face 形态 (face, left, right)');
  assert.equal(record.createElementCalls[0], 'canvas');
  assert.equal(record.contexts[0], '2d');
  assert.equal(record.canvases[0].width, 1);
  assert.equal(record.canvases[0].height, 1);

  const regular = { family: 'Arial', weight: 400, style: 'normal', sizePx: 16 };
  const bold = { family: 'Arial', weight: 700, style: 'normal', sizePx: 16 };
  const cjk = { family: 'Microsoft YaHei', weight: 400, style: 'normal', sizePx: 16 };

  const advA = provider.getAdvance(regular, 0x41);
  assert.equal(advA, 8);
  assert.equal(ctx.calls[0].font, 'normal 400 16px "Arial"');
  assert.equal(ctx.calls[0].text, 'A');
  const measureCallsAfterFirst = ctx.calls.length;
  assert.equal(provider.getAdvance(regular, 0x41), advA, '同 face/cp 应命中缓存');
  assert.equal(ctx.calls.length, measureCallsAfterFirst, '缓存命中不得重复 measureText');

  const advBold = provider.getAdvance(bold, 0x41);
  assert.equal(advBold, 8.8, '粗体应使用 700 字重 measureText');
  assert.equal(ctx.calls[ctx.calls.length - 1].font, 'normal 700 16px "Arial"');
  assert.ok(advBold > advA, '粗体 advance 应更大');

  const advCjk = provider.getAdvance(cjk, '中');
  assert.equal(advCjk, 16, 'CJK 码点应正常度量不塌陷');
  assert.equal(ctx.calls[ctx.calls.length - 1].text, '中');

  // 多族 face 取首族，与 rasterizer 的 resolveRasterFont 一致。
  const listFace = { familyList: ['Segoe UI', 'Arial'], weight: 400, style: 'normal', sizePx: 16 };
  assert.equal(provider.getAdvance(listFace, 0x41), 8);
  assert.equal(ctx.calls[ctx.calls.length - 1].font, 'normal 400 16px "Segoe UI"');

  // 无效码点直接 0，不触发 measureText。
  const callsBeforeInvalid = ctx.calls.length;
  assert.equal(provider.getAdvance(regular, -1), 0);
  assert.equal(provider.getAdvance(regular, 0), 0);
  assert.equal(provider.getAdvance(regular, 0x110000), 0);
  assert.equal(provider.getAdvance(regular, 'ab'), 0);
  assert.equal(ctx.calls.length, callsBeforeInvalid);

  // kern：pair width - separate advances，带缓存。
  const kern = provider.getKern(regular, 0x41, 0x56); // "AV"
  assert.equal(kern, -1.5);
  const callsAfterKern = ctx.calls.length;
  assert.equal(provider.getKern(regular, 0x41, 0x56), -1.5);
  assert.equal(ctx.calls.length, callsAfterKern, 'kern 缓存命中不得重复 measureText');
  assert.equal(provider.getKern(regular, 0x41, 0x42), 0, '无 kern 的字对应为 0');
  assert.equal(provider.getKern(regular, -1, 0x41), 0);

  // metrics：取多语言样本的最大 fontBoundingBox，lineHeight = ascent + descent。
  const metrics = provider.getMetrics(regular);
  assert.equal(metrics.ascentPx, 16);
  assert.equal(metrics.descentPx, 4.8);
  assert.equal(metrics.lineGapPx, 0);
  assert.ok(Math.abs(metrics.lineHeightPx - 20.8) < 1e-9);
  assert.equal(metrics.family, 'Arial');
  assert.equal(metrics.sizePx, 16);
  metrics.ascentPx = -999;
  assert.equal(provider.getMetrics(regular).ascentPx, 16, 'metrics 缓存不应被调用方修改污染');
  const callsAfterMetrics = ctx.calls.length;
  provider.getMetrics(regular);
  assert.equal(ctx.calls.length, callsAfterMetrics, 'metrics 缓存命中不得重复 measureText');

  const stats = provider.getStats();
  assert.equal(stats.version, BROWSER_METRICS_VERSION);
  assert.equal(stats.faces >= 4, true);
  assert.equal(stats.advances >= 4, true);
  assert.equal(stats.kerns >= 2, true);
  assert.equal(stats.metrics >= 1, true);
  assert.equal(stats.measureCalls, ctx.calls.length);

  const disposed = provider.dispose();
  assert.equal(disposed.disposed, true);
  assert.equal(provider.getStats().disposed, true);
  assert.throws(() => provider.getAdvance(regular, 0x41), /disposed/);
});

test('getMetrics 度量回退链：actualBoundingBox 与 0.8/0.2 字高兜底', () => {
  const { doc: actualDoc } = createFakeDocument(createFakeMeasureContext({ fontBoundingBox: false, actualBoundingBox: true }));
  const actualProvider = createBrowserMetricsProvider({ document: actualDoc });
  const actualMetrics = actualProvider.getMetrics({ family: 'Arial', weight: 400, style: 'normal', sizePx: 20 });
  assert.equal(actualMetrics.ascentPx, 14);
  assert.equal(actualMetrics.descentPx, 5);
  assert.equal(actualMetrics.lineHeightPx, 19);

  const { doc: zeroDoc } = createFakeDocument(createFakeMeasureContext({ zeroMetrics: true }));
  const zeroProvider = createBrowserMetricsProvider({ document: zeroDoc });
  const zeroMetrics = zeroProvider.getMetrics({ family: 'Arial', weight: 400, style: 'normal', sizePx: 20 });
  assert.equal(zeroMetrics.ascentPx, 16);
  assert.equal(zeroMetrics.descentPx, 4);
  assert.equal(zeroMetrics.lineHeightPx, 20);
});

test('注入 canvas/context 与校验失败面', () => {
  const ctx = createFakeMeasureContext();
  const canvas = {
    width: 0,
    height: 0,
    getContext(type) { return type === '2d' ? ctx : null; },
  };
  const viaCanvas = createBrowserMetricsProvider({ canvas });
  assert.equal(viaCanvas.getAdvance({ family: 'Arial', weight: 400, style: 'normal', sizePx: 10 }, 0x41), 5);
  assert.equal(canvas.width, 0, '注入 canvas 不得被 provider 改写尺寸');

  const viaContext = createBrowserMetricsProvider({ context: ctx });
  assert.equal(viaContext.getMetrics({ family: 'Arial', weight: 400, style: 'normal', sizePx: 10 }).ascentPx, 10);

  assert.throws(() => createBrowserMetricsProvider({ canvas: { getContext: () => null } }), /2D canvas context/);
  // Node 环境没有真实 document，未注入 canvas/document 时 fail-closed。
  assert.throws(() => createBrowserMetricsProvider({ globals: {} }), /no canvas backend/);
});

function stripCommentsAndStrings(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``');
}

test('browser-font-metrics 源码保持浏览器安全（零 node: 导入、零裸 DOM 标识符）', () => {
  const src = readFileSync(SOURCE_PATH, 'utf8');
  assert.equal(/\r/.test(src), false, '必须保持 LF 行尾');
  const code = stripCommentsAndStrings(src);
  assert.equal(/from\s+['"]node:/.test(code), false);
  assert.equal(/import\s*\(\s*['"]node:/.test(code), false);
  assert.equal(/\beval\s*\(/.test(code), false);
  assert.equal(/new\s+Function\s*\(/.test(code), false);
  assert.equal(/(?<![\w$.])window\s*[.[]/.test(code), false);
  assert.equal(/(?<![\w$.])document\s*[.[]/.test(code), false);
  assert.equal(/(?<![\w$.])navigator\s*[.[]/.test(code), false);
  assert.equal(/(?<![\w$.])fetch\s*[.(]/.test(code), false);
});
