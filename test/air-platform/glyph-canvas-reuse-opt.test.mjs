// M1113 GLYPHCANVASREUSE: instance-level measure-only canvas reuse + single final-size
// output canvas creation. Differential parity against the fixed 40-hex BASE_SHA module
// (pinned source sha256/bytes, byte-for-byte alpha and field deepStrictEqual), pairwise
// distinct glyph canvas ownership, zero post-create canvas.height writes, reentrancy
// safety, M1089 verticalMetricCache behavior, MAX_GLYPH_CELL guards, and source mutants.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import * as currentPublic from '../../src/air-platform/browser-glyph-rasterizer.mjs';

const BASE_SHA = 'fcc9208285b504b7c36f6a04b1ce5bb8b25b2989';
const MODULE_PATH = 'src/air-platform/browser-glyph-rasterizer.mjs';
const BASELINE_SOURCE_SHA256 = '8021cbf559518d309b6b195e27e36d27f257e2e9368d9df495efd72681cfe84a';
const BASELINE_SOURCE_BYTES = 20431;
const WORKTREE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CURRENT_MODULE_URL = new URL('../../src/air-platform/browser-glyph-rasterizer.mjs', import.meta.url);
const SELF_URL = new URL(import.meta.url);

const currentSource = readFileSync(CURRENT_MODULE_URL, 'utf8');
const baselineSource = execFileSync('git', ['show', `${BASE_SHA}:${MODULE_PATH}`], {
  cwd: WORKTREE_ROOT,
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
  stdio: ['ignore', 'pipe', 'pipe'],
});
const baselineRawBuffer = execFileSync('git', ['show', `${BASE_SHA}:${MODULE_PATH}`], {
  cwd: WORKTREE_ROOT,
  maxBuffer: 16 * 1024 * 1024,
  stdio: ['ignore', 'pipe', 'pipe'],
});

function importFromSource(source) {
  return import(`data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`);
}

const baselinePublic = await importFromSource(baselineSource);

const FONTS = Object.freeze([
  Object.freeze({ family: 'Inter', weight: 400, style: 'normal', sizePx: 16 }),
  Object.freeze({ family: 'Noto Sans SC', weight: 700, style: 'normal', sizePx: 40 }),
  Object.freeze({ family: 'Serif Display', weight: 300, style: 'italic', sizePx: 21.5 }),
  Object.freeze({ family: 'Mono', weight: 600, style: 'normal', sizePx: 12.3 }),
  Object.freeze({ family: 'CJK Serif', weight: 500, style: 'normal', sizePx: 28 }),
]);

const CODE_POINTS = Object.freeze([
  0x41, 0x67, 0x79, 0x30, 0x20, 0x7e,
  0x4e2d, 0x6587, 0x5b57, 0x30a2, 0xac00, 0x00e9,
  0x1f600, 0x1f680, 0x2603, 0x00df, 0x03b1, 0x0416,
]);

function buildCorpus() {
  const cases = [];
  for (let i = 0; i < 60; i += 1) {
    const fontIndex = i % FONTS.length;
    const codePoint = i < CODE_POINTS.length
      ? CODE_POINTS[i]
      : CODE_POINTS[i % CODE_POINTS.length] + 0x1000 * Math.floor(i / CODE_POINTS.length);
    cases.push({
      codePoint,
      font: { ...FONTS[fontIndex] },
    });
  }
  return cases;
}

function parseFontSize(fontStr) {
  const match = /(\d+(?:\.\d+)?)px/.exec(String(fontStr));
  return match ? Number(match[1]) : 10;
}

function defaultMeasure(text, fontStr) {
  const str = String(text);
  const font = String(fontStr);
  const size = parseFontSize(font);
  let cpHash = 0;
  for (let i = 0; i < str.length; i += 1) {
    cpHash = (cpHash + str.charCodeAt(i) * (i + 31)) % 997;
  }
  const weightMatch = /(\d+)\s+[\d.]+px/.exec(font);
  const weight = weightMatch ? Number(weightMatch[1]) : 400;
  const italicBoost = font.startsWith('italic') ? 0.75 : 0;
  const familyBoost = font.includes('Serif') ? 1.25 : font.includes('Mono') ? 0.5 : 0;
  return {
    width: size * 0.55 + (cpHash % 11) * 0.3,
    actualBoundingBoxAscent: size * 0.74 + (cpHash % 13) * 0.45 + italicBoost + familyBoost,
    actualBoundingBoxDescent: (cpHash % 7) * 0.8 + size * 0.09 + (weight >= 600 ? 1.4 : 0.3),
  };
}

function createSpyBackend(hooks = {}) {
  const requests = [];
  const canvases = [];
  const measureImpl = hooks.measureImpl || defaultMeasure;

  function offscreenCanvasFactory(width, height) {
    requests.push({ width, height });
    let w = width;
    let h = height;
    const state = {
      font: '',
      textBaseline: '',
      textAlign: '',
      fillStyle: '',
    };
    const rec = {
      index: canvases.length,
      initWidth: width,
      initHeight: height,
      widthSets: 0,
      heightSets: 0,
      getContextCalls: 0,
      fontSets: 0,
      stateSets: 0,
      clearRects: [],
      fillTexts: [],
      getImageDataCalls: [],
      measureCalls: [],
      ops: [],
      ctx: null,
      lastImageData: null,
    };
    const resetContext = () => {
      state.font = '';
      state.textBaseline = '';
      state.textAlign = '';
      state.fillStyle = '';
    };
    const ctx = {
      get font() { return state.font; },
      set font(value) { state.font = value; rec.fontSets += 1; },
      get textBaseline() { return state.textBaseline; },
      set textBaseline(value) { state.textBaseline = value; rec.stateSets += 1; },
      get textAlign() { return state.textAlign; },
      set textAlign(value) { state.textAlign = value; rec.stateSets += 1; },
      get fillStyle() { return state.fillStyle; },
      set fillStyle(value) { state.fillStyle = value; rec.stateSets += 1; },
      clearRect(x, y, cw, ch) {
        rec.clearRects.push([x, y, cw, ch]);
        rec.ops.push({ op: 'clearRect', args: [x, y, cw, ch], font: state.font, textBaseline: state.textBaseline, textAlign: state.textAlign, fillStyle: state.fillStyle });
      },
      fillText(text, x, y) {
        rec.fillTexts.push({ text, x, y, font: state.font, textBaseline: state.textBaseline, textAlign: state.textAlign, fillStyle: state.fillStyle });
        rec.ops.push({ op: 'fillText', args: [text, x, y], font: state.font, textBaseline: state.textBaseline, textAlign: state.textAlign, fillStyle: state.fillStyle });
      },
      measureText(text) {
        rec.measureCalls.push({
          text: String(text),
          font: state.font,
          textBaseline: state.textBaseline,
          textAlign: state.textAlign,
          fillStyle: state.fillStyle,
          canvasW: w,
          canvasH: h,
        });
        if (hooks.onMeasureText) hooks.onMeasureText(String(text), ctx, rec);
        return measureImpl(String(text), state.font, ctx);
      },
      getImageData(sx, sy, sw, sh) {
        rec.getImageDataCalls.push([sx, sy, sw, sh]);
        rec.ops.push({ op: 'getImageData', args: [sx, sy, sw, sh], font: state.font, textBaseline: state.textBaseline, textAlign: state.textAlign, fillStyle: state.fillStyle });
        if (hooks.getImageData) {
          const custom = hooks.getImageData(sx, sy, sw, sh, rec);
          if (custom !== undefined) return custom;
        }
        const data = new Uint8ClampedArray(sw * sh * 4);
        const lastFill = rec.fillTexts[rec.fillTexts.length - 1] || null;
        const lastClear = rec.clearRects[rec.clearRects.length - 1] || null;
        const seed = `${state.font}|${state.textBaseline}|${state.textAlign}|${state.fillStyle}|${lastFill ? `${lastFill.text}@${lastFill.x},${lastFill.y}` : 'none'}|${lastClear ? lastClear.join(',') : 'noclear'}|${sw}x${sh}`;
        let hash = 2166136261 >>> 0;
        for (let i = 0; i < seed.length; i += 1) {
          hash ^= seed.charCodeAt(i);
          hash = Math.imul(hash, 16777619) >>> 0;
        }
        for (let i = 0; i < sw * sh; i += 1) {
          const px = i % sw;
          const py = Math.floor(i / sw);
          let alpha = (hash + i * 31 + px * 7 + py * 13) & 0xff;
          if (lastFill) {
            const dx = Math.abs(px - lastFill.x);
            const dy = Math.abs(py - lastFill.y);
            if (dx <= sw * 0.45 && dy <= sh * 0.45) {
              alpha = (alpha ^ ((dx * 17 + dy * 29) & 0xff)) & 0xff;
            }
          }
          data[i * 4 + 3] = alpha;
        }
        const img = { width: sw, height: sh, data };
        rec.lastImageData = img;
        return img;
      },
    };
    const canvas = {
      get width() { return w; },
      set width(value) { rec.widthSets += 1; w = value; resetContext(); },
      get height() { return h; },
      set height(value) { rec.heightSets += 1; h = value; resetContext(); },
      getContext(kind) {
        rec.getContextCalls += 1;
        return kind === '2d' ? ctx : null;
      },
    };
    rec.canvas = canvas;
    rec.ctx = ctx;
    canvases.push(rec);
    return canvas;
  }

  return { env: { offscreenCanvasFactory }, record: { requests, canvases } };
}

function recOf(backend, canvas) {
  const rec = backend.record.canvases.find((entry) => entry.canvas === canvas);
  assert.ok(rec, 'canvas belongs to this spy backend');
  return rec;
}

function summarizeGlyph(glyph) {
  return {
    key: glyph.key,
    codePoint: glyph.codePoint,
    family: glyph.family,
    weight: glyph.weight,
    style: glyph.style,
    sizePx: glyph.sizePx,
    font: glyph.font,
    width: glyph.width,
    height: glyph.height,
    bearingX: glyph.bearingX,
    baselineY: glyph.baselineY,
    padding: glyph.padding,
    data: glyph.data,
    frozen: Object.isFrozen(glyph),
  };
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function assertPairwiseDistinctCanvases(glyphs) {
  for (const glyph of glyphs) {
    assert.equal(glyph.source, glyph.canvas, 'source aliases canvas');
    assert.ok(glyph.canvas && typeof glyph.canvas === 'object', 'canvas is an object');
  }
  for (let i = 0; i < glyphs.length; i += 1) {
    for (let j = i + 1; j < glyphs.length; j += 1) {
      assert.notEqual(glyphs[i].canvas, glyphs[j].canvas, `glyph ${i} and ${j} must not share a canvas`);
    }
  }
  assert.equal(new Set(glyphs.map((g) => g.canvas)).size, glyphs.length);
}

function assertNoResizeAndSingleStateSetup(outputRecs) {
  for (const rec of outputRecs) {
    assert.equal(rec.widthSets, 0, `output canvas ${rec.index} width never assigned after create`);
    assert.equal(rec.heightSets, 0, `output canvas ${rec.index} height never assigned after create`);
    assert.equal(rec.getContextCalls, 1, `output canvas ${rec.index} getContext called once`);
    assert.equal(rec.fontSets, 1, `output canvas ${rec.index} font set once`);
    assert.equal(rec.stateSets, 3, `output canvas ${rec.index} textBaseline/textAlign/fillStyle set once each`);
    assert.equal(rec.measureCalls.length, 0, `output canvas ${rec.index} never used for measureText`);
    assert.deepEqual(rec.clearRects, [[0, 0, rec.canvas.width, rec.canvas.height]]);
    assert.equal(rec.fillTexts.length, 1);
    assert.deepEqual(rec.getImageDataCalls, [[0, 0, rec.canvas.width, rec.canvas.height]]);
  }
}

function runCorpusParity(mod) {
  const corpus = buildCorpus();
  const backend = createSpyBackend();
  const rasterizer = mod.createGlyphRasterizer({ env: backend.env });
  const glyphs = [];
  for (const item of corpus) {
    glyphs.push(rasterizer.rasterizeGlyph(item.codePoint, item.font));
  }
  return { corpus, backend, rasterizer, glyphs };
}

function assertReentrantScenario(mod, isCurrent) {
  const outerFont = { family: 'OuterFont', weight: 400, style: 'normal', sizePx: 24 };
  const innerFont = { family: 'InnerFont', weight: 700, style: 'normal', sizePx: 17 };
  const deepFont = { family: 'DeepFont', weight: 400, style: 'italic', sizePx: 31 };
  const outerText = String.fromCodePoint(0x5916);
  const innerText = 'g';
  let innerResult = null;
  let deepResult = null;
  let innerError = null;

  const hooks = {
    onMeasureText(text) {
      if (text === outerText && innerResult === null && innerError === null) {
        try {
          innerResult = rasterizer.rasterizeGlyph(0x67, innerFont);
        } catch (err) {
          innerError = err;
        }
      } else if (text === innerText && deepResult === null) {
        deepResult = rasterizer.rasterizeGlyph(0x4e2d, deepFont);
      }
    },
    measureImpl(text, fontStr, ctx) {
      const base = defaultMeasure(text, fontStr);
      const statePenalty = ctx.textBaseline === 'alphabetic' && ctx.textAlign === 'left' && ctx.fillStyle === '#000000' ? 0 : 37;
      return {
        ...base,
        actualBoundingBoxAscent: base.actualBoundingBoxAscent + statePenalty,
        actualBoundingBoxDescent: base.actualBoundingBoxDescent + statePenalty * 0.5,
      };
    },
  };
  const backend = createSpyBackend(hooks);
  const rasterizer = mod.createGlyphRasterizer({ env: backend.env });
  const outerResult = rasterizer.rasterizeGlyph(0x5916, outerFont);
  assert.equal(innerError, null, 'nested rasterizeGlyph did not throw');
  assert.ok(innerResult && deepResult, 'nested results captured');

  const zFont = { family: 'AfterFont', weight: 400, style: 'normal', sizePx: 19 };
  const afterResult = rasterizer.rasterizeGlyph(0x5a, zFont);
  const allGlyphs = [outerResult, innerResult, deepResult, afterResult];
  assertPairwiseDistinctCanvases(allGlyphs);

  if (isCurrent) {
    const measureCanvasRec = backend.record.canvases[0];
    assert.equal(measureCanvasRec.initWidth, 32);
    assert.equal(measureCanvasRec.initHeight, 32);
    assert.equal(measureCanvasRec.widthSets, 0);
    assert.equal(measureCanvasRec.heightSets, 0);
    assert.equal(measureCanvasRec.fillTexts.length, 0);
    assert.equal(measureCanvasRec.clearRects.length, 0);
    assert.equal(measureCanvasRec.getImageDataCalls.length, 0);
    assert.deepEqual(measureCanvasRec.measureCalls.map((c) => c.text), [outerText, 'Z']);
    for (const m of measureCanvasRec.measureCalls) {
      assert.equal(m.textBaseline, 'alphabetic');
      assert.equal(m.textAlign, 'left');
      assert.equal(m.fillStyle, '#000000');
    }

    for (const glyph of allGlyphs) {
      assert.equal(glyph.canvas, glyph.source);
      assert.notEqual(glyph.canvas, measureCanvasRec.canvas, 'measure canvas never returned as glyph canvas');
      const outRec = recOf(backend, glyph.canvas);
      assert.equal(outRec.measureCalls.length, 0, 'output canvas never ran measureText');
      assert.equal(outRec.fillTexts.length, 1);
      assert.equal(outRec.heightSets, 0);
      assert.equal(outRec.widthSets, 0);
    }

    const fallbackMeasureRecs = backend.record.canvases.filter(
      (rec) => rec !== measureCanvasRec && rec.measureCalls.length > 0,
    );
    assert.equal(fallbackMeasureRecs.length, 2, 'inner and deep measurements each used a temporary fallback canvas');
    for (const rec of fallbackMeasureRecs) {
      assert.equal(rec.fillTexts.length, 0, 'fallback measure canvas never draws pixels');
      assert.equal(rec.widthSets, 0);
      assert.equal(rec.heightSets, 0);
      assert.ok(allGlyphs.every((g) => g.canvas !== rec.canvas), 'fallback canvas never returned');
    }
  } else {
    assert.equal(backend.record.requests.length, 4, 'baseline creates exactly 4 canvases');
  }

  return allGlyphs.map(summarizeGlyph);
}

test('M1113 integrity: fixed 40-hex BASE_SHA, baseline sha256/bytes/cat-file size, unchanged helpers, exports, arity, LF pure ESM', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(BASE_SHA, 'fcc9208285b504b7c36f6a04b1ce5bb8b25b2989');
  assert.equal(baselineRawBuffer.byteLength, BASELINE_SOURCE_BYTES);
  assert.equal(sha256Hex(baselineRawBuffer), BASELINE_SOURCE_SHA256);
  const catSize = Number(execFileSync('git', ['cat-file', '-s', `${BASE_SHA}:${MODULE_PATH}`], {
    cwd: WORKTREE_ROOT,
    encoding: 'utf8',
  }).trim());
  assert.equal(catSize, BASELINE_SOURCE_BYTES);
  assert.ok(catSize > 0);
  assert.ok(statSync(SELF_URL).size > 1000, 'test file itself exceeds 1000 bytes');
  assert.ok(readFileSync(SELF_URL, 'utf8').length > 1000);

  assert.equal(currentSource.includes('\r'), false, 'source is pure LF');
  assert.equal(/from\s+['"]node:/.test(currentSource), false, 'source has zero node: imports');
  assert.equal(/import\s*\(\s*['"]node:/.test(currentSource), false);

  assert.deepStrictEqual(Object.keys(currentPublic).sort(), Object.keys(baselinePublic).sort());
  assert.deepStrictEqual(Object.keys(currentPublic).sort(), [
    'DEFAULT_GLYPH_PADDING',
    'MAX_GLYPH_METRIC_RATIO',
    'MIN_GLYPH_DESCENT_RATIO',
    'buildGlyphFontString',
    'createGlyphRasterizer',
  ]);
  assert.equal(currentPublic.createGlyphRasterizer.length, baselinePublic.createGlyphRasterizer.length);
  assert.equal(currentPublic.createGlyphRasterizer.length, 0);
  assert.equal(currentPublic.buildGlyphFontString.length, baselinePublic.buildGlyphFontString.length);
  assert.equal(currentPublic.buildGlyphFontString.length, 1);

  const sliceBetween = (src, start, end) => {
    const s = src.indexOf(start);
    const e = src.indexOf(end, s + start.length);
    assert.ok(s >= 0 && e > s, `found slice ${start} .. ${end}`);
    return src.slice(s, e);
  };
  assert.equal(
    sliceBetween(currentSource, 'function measureVerticalCell(', '\nfunction applyContextState('),
    sliceBetween(baselineSource, 'function measureVerticalCell(', '\nfunction applyContextState('),
    'measureVerticalCell and verticalMetricCache logic byte-identical to baseline',
  );
  assert.equal(
    sliceBetween(currentSource, 'function applyContextState(', '\nfunction isDetachedBuffer('),
    sliceBetween(baselineSource, 'function applyContextState(', '\nfunction isDetachedBuffer('),
    'applyContextState byte-identical to baseline',
  );
  assert.equal(
    sliceBetween(currentSource, '  function createOffscreenCanvas(', '\n  async function loadFont('),
    sliceBetween(baselineSource, '  function createOffscreenCanvas(', '\n  async function loadFont('),
    'createOffscreenCanvas byte-identical to baseline',
  );
});

test('M1113 60-glyph multi-font corpus: byte-for-byte pixel/field parity vs BASE_SHA, draw trace parity, 60 distinct canvases, zero height resize', () => {
  const base = runCorpusParity(baselinePublic);
  const curr = runCorpusParity(currentPublic);
  const { glyphs, corpus, backend } = curr;
  assert.equal(glyphs.length, 60);

  const baseOutputRecs = base.glyphs.map((g) => recOf(base.backend, g.canvas));
  const baseResizedCount = baseOutputRecs.filter((r) => r.heightSets > 0).length;
  assert.ok(baseResizedCount > 20, `baseline genuinely exercises canvas.height resize (${baseResizedCount}/60)`);

  assertPairwiseDistinctCanvases(glyphs);
  assert.equal(glyphs.length, 60);
  assert.equal(backend.record.requests.length, 61, '1 shared measure canvas + 60 per-glyph output canvases');

  const measureCanvasRec = backend.record.canvases[0];
  assert.equal(measureCanvasRec.initWidth, 32);
  assert.equal(measureCanvasRec.initHeight, 32);
  assert.equal(measureCanvasRec.widthSets, 0);
  assert.equal(measureCanvasRec.heightSets, 0);
  assert.equal(measureCanvasRec.fillTexts.length, 0);
  assert.equal(measureCanvasRec.clearRects.length, 0);
  assert.equal(measureCanvasRec.getImageDataCalls.length, 0);
  assert.ok(measureCanvasRec.measureCalls.length > 0, 'measure canvas ran measureText');
  assert.ok(glyphs.every((g) => g.canvas !== measureCanvasRec.canvas && g.source !== measureCanvasRec.canvas));

  const outputRecs = glyphs.map((g) => recOf(backend, g.canvas));
  assert.equal(new Set(outputRecs).size, 60);
  assertNoResizeAndSingleStateSetup(outputRecs);

  for (let i = 0; i < glyphs.length; i += 1) {
    const got = glyphs[i];
    const want = base.glyphs[i];
    assert.deepStrictEqual(summarizeGlyph(got), summarizeGlyph(want), `field+pixel parity at case ${i}`);
    assert.ok(got.data instanceof Uint8Array);
    assert.equal(got.data instanceof Uint8ClampedArray, false);
    assert.equal(got.data.byteOffset, 0);
    assert.equal(got.data.byteLength, got.width * got.height);
    assert.equal(Buffer.compare(Buffer.from(got.data.buffer, got.data.byteOffset, got.data.byteLength), Buffer.from(want.data.buffer, want.data.byteOffset, want.data.byteLength)), 0);
    assert.equal(got.baselineY, want.baselineY);
    assert.equal(got.height, want.height);
    assert.ok(got.height - got.baselineY >= Math.ceil(got.sizePx * currentPublic.MIN_GLYPH_DESCENT_RATIO));
    const item = corpus[i];
    assert.equal(got.codePoint, item.codePoint);
    assert.equal(got.padding, currentPublic.DEFAULT_GLYPH_PADDING);
    assert.equal(got.bearingX, currentPublic.DEFAULT_GLYPH_PADDING);
    assert.equal(got.width, Math.ceil(item.font.sizePx) + 2 * currentPublic.DEFAULT_GLYPH_PADDING);
    assert.deepEqual(outputRecs[i].ops, baseOutputRecs[i].ops, `draw ops & context state trace parity at case ${i}`);
    assert.equal(outputRecs[i].fillTexts[0].text, String.fromCodePoint(item.codePoint));
    assert.equal(outputRecs[i].fillTexts[0].x, got.bearingX);
    assert.equal(outputRecs[i].fillTexts[0].y, got.baselineY);
  }

  const baseTotalHeightSets = baseOutputRecs.reduce((sum, r) => sum + r.heightSets, 0);
  const baseTotalGetContext = baseOutputRecs.reduce((sum, r) => sum + r.getContextCalls, 0);
  const baseTotalStateSets = baseOutputRecs.reduce((sum, r) => sum + r.stateSets + r.fontSets, 0);
  const currTotalHeightSets = outputRecs.reduce((sum, r) => sum + r.heightSets, 0);
  const currTotalGetContext = outputRecs.reduce((sum, r) => sum + r.getContextCalls, 0);
  const currTotalStateSets = outputRecs.reduce((sum, r) => sum + r.stateSets + r.fontSets, 0);

  assert.equal(baseTotalHeightSets, baseResizedCount);
  assert.equal(currTotalHeightSets, 0, 'zero output canvas.height assignments across all 60 glyphs');
  assert.equal(currTotalGetContext, 60);
  assert.ok(currTotalGetContext < baseTotalGetContext, `getContext calls drop from ${baseTotalGetContext} to ${currTotalGetContext}`);
  assert.equal(currTotalStateSets, 240);
  assert.ok(currTotalStateSets < baseTotalStateSets * 0.7, `context property writes drop from ${baseTotalStateSets} to ${currTotalStateSets}`);
  assert.ok(backend.record.canvases.length <= 60 + 2, 'measure canvas created at most 1-2 times (here exactly once)');

  const beforeOthers = glyphs.slice(1).map((g) => ({ bytes: Uint8Array.from(g.data), recOps: recOf(backend, g.canvas).ops.length }));
  glyphs[0].canvas.customMarker = 'mutated-canvas-0';
  const rec0 = outputRecs[0];
  rec0.lastImageData.data.fill(0);
  rec0.ctx.font = '10px corrupted';
  for (let i = 1; i < glyphs.length; i += 1) {
    assert.equal(glyphs[i].canvas.customMarker, undefined);
    assert.deepStrictEqual(Uint8Array.from(glyphs[i].data), beforeOthers[i - 1].bytes);
    assert.equal(recOf(backend, glyphs[i].canvas).ops.length, beforeOthers[i - 1].recOps);
  }

  assert.equal(rasterizerCacheIdentityCheck(glyphs, curr.rasterizer, corpus), true);
});

function rasterizerCacheIdentityCheck(glyphs, rasterizer, corpus) {
  for (let i = 0; i < glyphs.length; i += 1) {
    if (rasterizer.rasterizeGlyph(corpus[i].codePoint, { ...corpus[i].font }) !== glyphs[i]) return false;
  }
  return true;
}

test('M1113 reentrancy: measureText re-entering rasterizeGlyph (3 levels deep) uses fallback ctx, never pollutes shared measure ctx, matches BASE_SHA', () => {
  const baseResults = assertReentrantScenario(baselinePublic, false);
  const currResults = assertReentrantScenario(currentPublic, true);
  assert.deepStrictEqual(currResults, baseResults);
});

test('M1113 reentrancy exception cleanup: inner failure and outer readback failure never leave measureInUse stuck or corrupt measure canvas', () => {
  const outerFont = { family: 'Outer', sizePx: 20 };
  let triggered = false;
  const backend = createSpyBackend({
    onMeasureText(text) {
      if (!triggered && text === 'A') {
        triggered = true;
        assert.throws(() => rasterizer.rasterizeGlyph(65, { family: 'Huge', sizePx: 1e9 }), RangeError);
      }
    },
  });
  const rasterizer = currentPublic.createGlyphRasterizer({ env: backend.env });
  const first = rasterizer.rasterizeGlyph(0x41, outerFont);
  assert.equal(first.baselineY, 20);
  const firstRec = recOf(backend, first.canvas);
  assert.equal(firstRec.heightSets, 0);

  let failReadback = true;
  const failingBackend = createSpyBackend({
    getImageData(sx, sy, sw, sh) {
      if (failReadback) throw new Error('simulated readback failure');
      return undefined;
    },
  });
  const r2 = currentPublic.createGlyphRasterizer({ env: failingBackend.env });
  assert.throws(() => r2.rasterizeGlyph(0x42, outerFont), /simulated readback failure/);
  assert.equal(r2.getCacheSize(), 0);
  failReadback = false;
  const afterFail = r2.rasterizeGlyph(0x42, outerFont);
  const measureRec = failingBackend.record.canvases[0];
  assert.equal(measureRec.initWidth, 32);
  assert.deepEqual(measureRec.measureCalls.map((c) => c.text), ['B'], 'vertical cache hit after readback failure; measure ctx still healthy');
  const expectedMetrics = defaultMeasure('B', currentPublic.buildGlyphFontString(outerFont));
  const expectedAscent = Math.ceil(Math.max(20, expectedMetrics.actualBoundingBoxAscent + 1));
  const expectedDescent = Math.max(Math.ceil(20 * 0.25), Math.ceil(expectedMetrics.actualBoundingBoxDescent) + 1);
  assert.equal(afterFail.baselineY, expectedAscent);
  assert.equal(afterFail.height, expectedAscent + expectedDescent);
  assert.equal(recOf(failingBackend, afterFail.canvas).heightSets, 0);
  assert.equal(recOf(failingBackend, afterFail.canvas).fillTexts[0].font, currentPublic.buildGlyphFontString(outerFont));
});

test('M1113 verticalMetricCache parity with M1089: memoized measureText on shared measure ctx, exact key scope, clearCache invalidation, distinct output canvases per uncached attempt', () => {
  const font = { family: 'CacheFont', weight: 400, style: 'normal', sizePx: 16 };
  const fontString = currentPublic.buildGlyphFontString(font);
  const uniform = (text, fontStr) => ({
    width: 10,
    actualBoundingBoxAscent: parseFontSize(fontStr) * 0.8,
    actualBoundingBoxDescent: parseFontSize(fontStr) * 0.12,
  });

  const makeFailingBackend = () => {
    let failsLeft = 20;
    return createSpyBackend({
      measureImpl: uniform,
      getImageData() {
        if (failsLeft > 0) { failsLeft -= 1; throw new Error('transient'); }
        return undefined;
      },
    });
  };
  const baseBackend = makeFailingBackend();
  const currBackend = makeFailingBackend();
  const baseR = baselinePublic.createGlyphRasterizer({ env: baseBackend.env });
  const currR = currentPublic.createGlyphRasterizer({ env: currBackend.env });
  for (let i = 0; i < 20; i += 1) {
    try { baseR.rasterizeGlyph(0x4e2d, font); } catch {}
    try { currR.rasterizeGlyph(0x4e2d, font); } catch {}
  }
  assert.equal(baseR.getCacheSize(), 0);
  assert.equal(currR.getCacheSize(), 0);
  const baseFinal = baseR.rasterizeGlyph(0x4e2d, font);
  const currFinal = currR.rasterizeGlyph(0x4e2d, font);
  assert.deepStrictEqual(summarizeGlyph(currFinal), summarizeGlyph(baseFinal));

  const countMeasures = (backend) => backend.record.canvases.reduce((sum, r) => sum + r.measureCalls.length, 0);
  assert.equal(countMeasures(baseBackend), 1, 'BASE_SHA (post-M1089) memoizes vertical metrics across 20 failed attempts + 1 success');
  assert.equal(countMeasures(currBackend), 1, 'current M1089 verticalMetricCache serves 20 retries on the shared measure canvas with a single measureText');
  const currMeasureRec = currBackend.record.canvases[0];
  assert.equal(currMeasureRec.canvas === currFinal.canvas, false, 'shared measure canvas is never the returned canvas');
  assert.equal(currMeasureRec.fillTexts.length, 0);
  assert.equal(currMeasureRec.heightSets, 0);
  assert.equal(currMeasureRec.widthSets, 0);
  assert.equal(currMeasureRec.measureCalls[0].font, fontString);
  assert.equal(currMeasureRec.measureCalls[0].textBaseline, 'alphabetic');
  assert.equal(currMeasureRec.measureCalls[0].textAlign, 'left');
  assert.equal(currMeasureRec.measureCalls[0].fillStyle, '#000000');

  const currOutputRecs = currBackend.record.canvases.filter((r) => r !== currMeasureRec);
  assert.equal(currOutputRecs.length, 21, 'each uncached attempt creates its own fresh output canvas');
  assert.equal(new Set(currOutputRecs.map((r) => r.canvas)).size, 21, 'no output canvas shared even across failed attempts');
  for (const rec of currOutputRecs) {
    assert.equal(rec.heightSets, 0);
    assert.equal(rec.widthSets, 0);
  }

  let failNext = false;
  const multi = createSpyBackend({
    measureImpl: uniform,
    getImageData() {
      if (failNext) { failNext = false; throw new Error('one-off failure'); }
      return undefined;
    },
  });
  const rMulti = currentPublic.createGlyphRasterizer({ env: multi.env });
  const measureCount = () => multi.record.canvases.reduce((sum, r) => sum + r.measureCalls.length, 0);
  const gA1 = rMulti.rasterizeGlyph(0x41, font);
  assert.equal(measureCount(), 1);
  const gB1 = rMulti.rasterizeGlyph(0x42, font);
  assert.equal(measureCount(), 2, 'different text has a distinct vertical cache key');
  assert.equal(rMulti.clearCache(), 2);
  failNext = true;
  assert.throws(() => rMulti.rasterizeGlyph(0x41, font), /one-off failure/);
  assert.equal(measureCount(), 3, 'first attempt after clearCache measures once');
  const gA_retry = rMulti.rasterizeGlyph(0x41, font);
  assert.equal(measureCount(), 3, 'uncached retry after transient failure hits verticalMetricCache without calling measureText');
  assert.notEqual(gA_retry.canvas, gA1.canvas, 're-rasterized glyph gets its own fresh canvas');
  const gA18 = rMulti.rasterizeGlyph(0x41, { ...font, sizePx: 18 });
  assert.equal(measureCount(), 4, 'different sizePx misses verticalMetricCache');
  assert.equal(rMulti.clearCache(), 2);
  const gA2 = rMulti.rasterizeGlyph(0x41, font);
  assert.equal(measureCount(), 5, 'second clearCache invalidates verticalMetricCache entries');
  assert.notEqual(gA1, gA2);
  assert.notEqual(gA1.canvas, gA2.canvas);
  assertPairwiseDistinctCanvases([gA1, gB1, gA18, gA_retry, gA2]);
  const mCanvas = multi.record.canvases.find((r) => r.measureCalls.length > 0);
  assert.ok(mCanvas && mCanvas.measureCalls.length === 5);
  assert.ok([gA1, gB1, gA18, gA_retry, gA2].every((g) => g.canvas !== mCanvas.canvas));
});

test('M1113 MAX_GLYPH_CELL guards: pre- and post-measure RangeError type, message and stats match BASE_SHA', () => {
  const preCases = [
    { family: 'A', sizePx: 1e9 },
    { family: 'A', sizePx: 4000 },
  ];
  for (const font of preCases) {
    const b = createSpyBackend();
    const c = createSpyBackend();
    const rb = baselinePublic.createGlyphRasterizer({ env: b.env });
    const rc = currentPublic.createGlyphRasterizer({ env: c.env });
    let eb = null;
    let ec = null;
    try { rb.rasterizeGlyph(65, font); } catch (err) { eb = err; }
    try { rc.rasterizeGlyph(65, font); } catch (err) { ec = err; }
    assert.ok(eb instanceof RangeError && ec instanceof RangeError);
    assert.equal(ec.message, eb.message);
    assert.equal(ec.message, 'GlyphRasterizer.rasterizeGlyph: font.sizePx exceeds the maximum glyph canvas size');
    assert.equal(rb.getStats().failures, rc.getStats().failures);
    assert.equal(rc.getCacheSize(), 0);
    assert.equal(c.record.requests.length, 0, 'pre-measure cap throws before any canvas allocation');
  }

  const overMeasure = () => ({ width: 10, actualBoundingBoxAscent: 9999, actualBoundingBoxDescent: 0 });
  const b2 = createSpyBackend({ measureImpl: overMeasure });
  const c2 = createSpyBackend({ measureImpl: overMeasure });
  const rb2 = baselinePublic.createGlyphRasterizer({ env: b2.env });
  const rc2 = currentPublic.createGlyphRasterizer({ env: c2.env });
  let eb2 = null;
  let ec2 = null;
  try { rb2.rasterizeGlyph(65, { family: 'A', sizePx: 3000 }); } catch (err) { eb2 = err; }
  try { rc2.rasterizeGlyph(65, { family: 'A', sizePx: 3000 }); } catch (err) { ec2 = err; }
  assert.ok(eb2 instanceof RangeError && ec2 instanceof RangeError);
  assert.equal(ec2.message, eb2.message);
  assert.equal(rc2.getStats().failures, rb2.getStats().failures);
  assert.equal(rc2.getCacheSize(), 0);
});

test('M1113 negative controls: source-level mutants breaking canvas ownership, final-size creation, draw state, or reentrancy guard are all caught', async () => {
  const sharedOutput = currentSource
    .replace('  let measureOnlyCtx = null;', '  let measureOnlyCtx = null;\n  let mutantSharedOut = null;')
    .replace('    const canvas = createOffscreenCanvas(width, height);', '    const canvas = mutantSharedOut || (mutantSharedOut = createOffscreenCanvas(width, height));');
  assert.notEqual(sharedOutput, currentSource, 'mutant 1 replacement applied');
  const mut1 = await importFromSource(sharedOutput);
  {
    const backend = createSpyBackend();
    const r = mut1.createGlyphRasterizer({ env: backend.env });
    const out = [0x41, 0x42, 0x43].map((cp) => r.rasterizeGlyph(cp, { family: 'M', sizePx: 16 }));
    assert.throws(() => assertPairwiseDistinctCanvases(out), /must not share a canvas/);
    assert.equal(new Set(out.map((g) => g.canvas)).size, 1, 'mutant actually shared one output canvas');
  }

  const resizeAgain = currentSource.replace(
    '    const canvas = createOffscreenCanvas(width, height);',
    '    const canvas = createOffscreenCanvas(width, baseHeight);\n    canvas.height = height;',
  );
  assert.notEqual(resizeAgain, currentSource, 'mutant 2 replacement applied');
  const mut2 = await importFromSource(resizeAgain);
  {
    const backend = createSpyBackend();
    const r = mut2.createGlyphRasterizer({ env: backend.env });
    const glyph = r.rasterizeGlyph(0x67, { family: 'Noto Sans SC', weight: 700, style: 'normal', sizePx: 40 });
    const outRecs = backend.record.canvases.filter((rec) => rec.fillTexts.length > 0);
    assert.equal(outRecs.length, 1);
    assert.ok(outRecs[0].heightSets >= 1, 'mutant 2 reintroduced canvas.height assignment');
    assert.throws(() => assertNoResizeAndSingleStateSetup(outRecs), /height never assigned/);
    assert.ok(glyph.canvas === outRecs[0].canvas);
  }

  const skipDrawState = currentSource.replace(
    '    applyContextState(ctx, fontString);\n    if (typeof ctx.clearRect === \'function\')',
    '    if (typeof ctx.clearRect === \'function\')',
  );
  assert.notEqual(skipDrawState, currentSource, 'mutant 3 replacement applied');
  const mut3 = await importFromSource(skipDrawState);
  {
    const baseRun = runCorpusParity(baselinePublic);
    const mutBackend = createSpyBackend();
    const mr = mut3.createGlyphRasterizer({ env: mutBackend.env });
    const mutFirst = mr.rasterizeGlyph(buildCorpus()[0].codePoint, buildCorpus()[0].font);
    assert.throws(() => assert.deepStrictEqual(summarizeGlyph(mutFirst), summarizeGlyph(baseRun.glyphs[0])));
  }

  const noGuard = currentSource.replace('    if (!measureInUse) {', '    if (true) {');
  assert.notEqual(noGuard, currentSource, 'mutant 4 replacement applied');
  const mut4 = await importFromSource(noGuard);
  assert.throws(() => assert.deepStrictEqual(assertReentrantScenario(mut4, true), assertReentrantScenario(baselinePublic, false)));
});
