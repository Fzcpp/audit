// M377: FAF1 v2 FontAsset advances drive CJK text-run widths through the
// pure-JS layout wiring. A real-format v2 asset (unitsPerEm 2048, fontSizePx
// 16, advanceMode 1 = codepoint, advancesUnits 2048 for CJK = exact 1em) must
// produce font-size-scaled advances (1em per CJK glyph), never the 0.5em
// `measureTextRun` fallback, and must not leave stale cached boxes when the
// engine-level FontAsset option or the per-call asset set changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { setDefaultLayoutWasmSource } from '../../src/air-layout/rust-layout.mjs';
import { encodeFontAsset, decodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import {
  createFakePlatform,
  createMockGL2,
} from '../air-assembly/helpers.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
setDefaultLayoutWasmSource(WASM_BYTES);
const CORE_EXPORTS = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {}).exports;
const UNIFIED_CORE = { exports: CORE_EXPORTS, memory: CORE_EXPORTS.memory };

const CJK_SAMPLE = '飞刀翻转快速开始';
const CJK_CODE_POINTS = new Set(Array.from(CJK_SAMPLE).map((ch) => ch.codePointAt(0)));

function buildCodePointTable() {
  const codePoints = [];
  for (let cp = 0x20; cp <= 0x7e; cp += 1) codePoints.push(cp);
  for (const cp of CJK_CODE_POINTS) if (!codePoints.includes(cp)) codePoints.push(cp);
  codePoints.sort((a, b) => a - b);
  const intervals = [];
  let start = codePoints[0];
  let prev = codePoints[0];
  for (let i = 1; i < codePoints.length; i += 1) {
    if (codePoints[i] === prev + 1) {
      prev = codePoints[i];
      continue;
    }
    intervals.push({ start, end: prev });
    start = codePoints[i];
    prev = codePoints[i];
  }
  intervals.push({ start, end: prev });
  return { codePoints, intervals };
}

const TABLE = buildCodePointTable();

// 1em design units for CJK (2048/2048), ~2/3em for ASCII (1365/2048).
function cjkV2Asset(overrides = {}) {
  return encodeFontAsset({
    version: 2,
    unitsPerEm: 2048,
    fontSizePx: 16,
    ascenderUnits: 1638,
    descenderUnits: 410,
    lineGapUnits: 0,
    xHeightUnits: 1024,
    faceIndex: 0,
    fontHash: 0x3770c1c1,
    metricAlgoVersion: 1,
    shapingFlags: 0,
    codePoints: TABLE.codePoints,
    advancesUnits: TABLE.codePoints.map((cp) => (CJK_CODE_POINTS.has(cp) ? 2048 : 1365)),
    coverageIntervals: TABLE.intervals,
    ...overrides,
  });
}

const CJK_ASSET_BYTES = cjkV2Asset();

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function f32Bits(v) {
  f32Scratch[0] = Math.fround(v);
  return u32Scratch[0] >>> 0;
}

function makeStyle(spec = {}) {
  const fields = {};
  if (spec.width !== undefined) fields.width = { value: spec.width, unit: 'px' };
  if (spec.height !== undefined) fields.height = { value: spec.height, unit: 'px' };
  if (spec.display !== undefined) fields.display = spec.display;
  if (spec.fontSize !== undefined) fields.fontSize = spec.fontSize;
  if (spec.gapX !== undefined) fields.columnGap = { value: spec.gapX, unit: 'px' };
  if (spec.gapY !== undefined) fields.rowGap = { value: spec.gapY, unit: 'px' };
  const rec = encodeStyleRecordV2(fields);
  if (spec.letterSpacing !== undefined) rec[105] = f32Bits(spec.letterSpacing);
  return rec;
}

function el(styleSpec, children = []) {
  const record = makeStyle(styleSpec || {});
  return { tag: 'DIV', nodeType: 1, children, childNodes: children, record, styleRecordV2: record };
}

function text(value, styleSpec = {}) {
  const record = makeStyle(styleSpec);
  return { type: 'text', text: value, textContent: value, record, styleRecordV2: record };
}

const getStyleRecord = (node) => (node && node.record ? node.record : null);
const approx = (actual, expected, eps, label) => {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${label}: expected ${expected} ± ${eps}, got ${actual}`,
  );
};

test('M377: FAF1 v2 CJK asset decodes as 1em design-unit advances', () => {
  const decoded = decodeFontAsset(CJK_ASSET_BYTES);
  assert.equal(decoded.version, 2);
  assert.equal(decoded.unitsPerEm, 2048);
  assert.equal(decoded.fontSizePx, 16);
  assert.equal(decoded.advanceMode, 1);
  for (const ch of '飞刀翻转快速开始') {
    const idx = decoded.codePoints.indexOf(ch.codePointAt(0));
    assert.ok(idx >= 0, `${ch} present in codePoints`);
    assert.equal(decoded.advancesUnits[idx], 2048, `${ch} is 1em design units`);
  }
});

test('M377: CJK flex spans at 90px get 1em-per-glyph widths (not 0.5em fallback) and no sibling overlap', () => {
  const engine = createLayoutEngine({ fontAssets: [{ family: 'TestCJK', bytes: CJK_ASSET_BYTES }] });
  try {
    const t1 = text('飞刀', { fontSize: 90 });
    const t2 = text('翻转', { fontSize: 90 });
    const s1 = el({ display: 'flex', fontSize: 90 }, [t1]);
    const s2 = el({ display: 'flex', fontSize: 90 }, [t2]);
    const root = el({ display: 'flex', width: 880, gapX: 14, gapY: 0 }, [s1, s2]);
    const res = engine.layoutTree(root, {
      getStyleRecord,
      viewport: { width: 880, height: 200 },
      // The fallback hook must not drive a covering FontAsset run; if it were
      // used it would report a deliberately tiny width and expose the 0.5em path.
      measureTextRun: ({ text: value, style }) => ({
        width: Array.from(value).length * (style && style.fontSize ? style.fontSize : 16) * 0.5,
        height: (style && style.fontSize ? style.fontSize : 16) * 1.2,
      }),
    });
    const b1 = res.nodes.get(t1);
    const b2 = res.nodes.get(t2);
    const sb1 = res.nodes.get(s1);
    const sb2 = res.nodes.get(s2);
    assert.ok(b1 && b2 && sb1 && sb2, 'all boxes present');
    approx(b1.w, 180, 0.01, '飞刀 width = 2 * 90px (1em advances)');
    approx(b2.w, 180, 0.01, '翻转 width = 2 * 90px');
    assert.ok(b1.w >= 170 && b1.w <= 200, `飞刀 span width in [170,200], got ${b1.w}`);
    assert.notEqual(Math.round(b1.w), 32, 'not the baked 16px size');
    assert.notEqual(Math.round(b1.w), 90, 'not the 0.5em fallback');
    assert.equal(b1.lines.length, 1, '飞刀 stays on one line');
    assert.equal(b2.lines.length, 1, '翻转 stays on one line');
    assert.equal(res.stats.measuredTextNodes, 2);
    assert.ok(sb2.x >= sb1.x + sb1.w - 1e-3, `sibling spans do not overlap (${sb1.x}+${sb1.w} <= ${sb2.x})`);
    approx(sb2.x - (sb1.x + sb1.w), 14, 0.01, 'gap between spans preserved');
  } finally {
    engine.dispose();
  }
});

test('M377: CJK button text run at 22.4px + letter-spacing matches 1em advance sum', () => {
  const engine = createLayoutEngine({ fontAssets: [{ family: 'TestCJK', bytes: CJK_ASSET_BYTES }] });
  try {
    const label = text('快速开始', { fontSize: 22.4, letterSpacing: 3.136 });
    const button = el({ display: 'flex', fontSize: 22.4 }, [label]);
    const root = el({ width: 320 }, [button]);
    const res = engine.layoutTree(root, { getStyleRecord, viewport: { width: 320, height: 200 } });
    const box = res.nodes.get(label);
    assert.ok(box, 'button label box present');
    // 4 glyphs * (22.4px + 3.136px letter-spacing)
    approx(box.w, 4 * (22.4 + 3.136), 0.01, '快速开始 run width');
    assert.ok(box.w > 100, `run width ${box.w} must not collapse to a 1-char line`);
    assert.equal(box.lines.length, 1, '快速开始 stays on one line');
  } finally {
    engine.dispose();
  }
});

test('M377: engine-level fontAssets / fontAsset options reach the Rust FontAsset plan', () => {
  for (const engineOption of [
    { fontAssets: [{ family: 'TestCJK', bytes: CJK_ASSET_BYTES }] },
    { fontAssets: CJK_ASSET_BYTES },
    { fontAsset: CJK_ASSET_BYTES },
  ]) {
    const engine = createLayoutEngine(engineOption);
    try {
      const t = text('飞刀', { fontSize: 90 });
      const root = el({ width: 880 }, [t]);
      const res = engine.layoutTree(root, { getStyleRecord, viewport: { width: 880, height: 200 } });
      approx(res.nodes.get(t).w, 180, 0.01, `engine-level ${Object.keys(engineOption)[0]} drives 1em advances`);
    } finally {
      engine.dispose();
    }
  }
});

test('M377: result cache invalidates when the FontAsset binding changes on the same root', () => {
  const engine = createLayoutEngine();
  try {
    const t = text('飞刀', { fontSize: 90 });
    const root = el({ width: 880 }, [t]);
    const base = { getStyleRecord, viewport: { width: 880, height: 200 } };
    const withoutAsset = engine.layoutTree(root, base);
    approx(withoutAsset.nodes.get(t).w, 90, 0.01, 'no asset -> 0.5em fallback');

    const withAsset = engine.layoutTree(root, { ...base, fontAssets: [{ family: 'TestCJK', bytes: CJK_ASSET_BYTES }] });
    assert.notEqual(withAsset, withoutAsset, 'adding a FontAsset must miss the cache');
    approx(withAsset.nodes.get(t).w, 180, 0.01, 'with asset -> 1em advances');

    const cleanRepeat = engine.layoutTree(root, { ...base, fontAssets: [{ family: 'TestCJK', bytes: CJK_ASSET_BYTES }] });
    assert.equal(cleanRepeat, withAsset, 'identical asset set still hits the cache');
    assert.equal(engine.getStats().cacheHits, 1);

    const halfWidthBytes = cjkV2Asset({
      fontHash: 0x3770c1c2,
      advancesUnits: TABLE.codePoints.map((cp) => (CJK_CODE_POINTS.has(cp) ? 1024 : 1365)),
    });
    const halved = engine.layoutTree(root, { ...base, fontAssets: [{ family: 'TestCJK', bytes: halfWidthBytes }] });
    assert.notEqual(halved, withAsset, 'changed FAF1 bytes must miss the cache');
    approx(halved.nodes.get(t).w, 90, 0.01, 'half-em advances -> 90px');
  } finally {
    engine.dispose();
  }
});

test('M377: createAir1RuntimeAssembly lays out real-format CJK FontAsset runs at full 1em widths', async () => {
  const priorInlineProvider = getInlineCoreAdapterProvider();
  setInlineCoreAdapterProvider(createInlineCoreAdapter({
    exports: CORE_EXPORTS,
    memory: CORE_EXPORTS.memory,
  }));
  const html = `<style>
    .game-title{display:flex;font-size:90px;width:880px;gap:14px;color:#fff}
    .btn-start{display:flex;font-size:22.4px;letter-spacing:3.136px;color:#fff}
  </style>
  <div style="width:320px"><button class="btn-start">快速开始</button></div>
  <h1 class="game-title"><span>飞刀</span><span>翻转</span></h1>`;
  const cssText = html.match(/<style[^>]*>([\s\S]*?)<\/style>/i)[1];
  const baked = bakeCssTextsToPrecompiledTable([cssText]);
  const gl = createMockGL2({});
  const viewport = { width: 880, height: 400 };
  const platform = createFakePlatform({ gl, viewport: { ...viewport, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    html,
    precompiledRules: baked.bytes,
    viewport,
    unifiedCore: UNIFIED_CORE,
    fontAsset: CJK_ASSET_BYTES,
  });
  try {
    await handle.ready;
    handle.renderFrame(16);
    const findByTag = (node, tag, out = []) => {
      if (!node || typeof node !== 'object') return out;
      if (node.tagName === tag) out.push(node);
      for (const ch of node.childNodes || []) findByTag(ch, tag, out);
      return out;
    };
    const spans = findByTag(handle.root, 'SPAN');
    assert.equal(spans.length, 2, 'two title spans');
    const boxes = spans.map((span) => handle.layoutEngine.getLayoutBox(span));
    assert.ok(boxes.every(Boolean), 'span boxes present');
    for (let i = 0; i < boxes.length; i += 1) {
      approx(boxes[i].w, 180, 0.5, `span ${i} width = 2 * 90px`);
      assert.ok(boxes[i].w >= 170 && boxes[i].w <= 200, `span ${i} width in [170,200], got ${boxes[i].w}`);
    }
    assert.ok(boxes[1].x >= boxes[0].x + boxes[0].w - 0.5, 'title spans do not overlap');

    const button = findByTag(handle.root, 'BUTTON')[0];
    assert.ok(button, 'start button present');
    const btnLabel = button.childNodes[0];
    const btnBox = handle.layoutEngine.getLayoutBox(btnLabel);
    assert.ok(btnBox, 'button label box present');
    approx(btnBox.w, 4 * (22.4 + 3.136), 0.5, 'button text run width = 4 * (fontSize + letterSpacing)');
    assert.ok(btnBox.w > 100, `button label width ${btnBox.w} must not collapse`);
  } finally {
    try { handle.dispose(); } catch { /* cleanup */ }
    setInlineCoreAdapterProvider(priorInlineProvider);
  }
});

// Primary (`fontAsset`) + fallback list (`fontAssets`) are independent slots:
// the adapter injects the CJK-covering primary via `fontAsset` and the
// symbol-only fallback via `fontAssets`. A non-empty fallback array must not
// drop the primary from the registered plan, and run selection must search the
// whole plan when the default/family asset does not cover the run's text.
const SYMBOL_GEAR = '\u2699';

function primaryCjkAsset() {
  const cjk = [0x5FEB, 0x901F, 0x5F00, 0x59CB];
  const codePoints = [0x20, ...cjk].sort((a, b) => a - b);
  const intervals = codePoints.map((cp) => ({ start: cp, end: cp }));
  return encodeFontAsset({
    version: 2,
    unitsPerEm: 2048,
    fontSizePx: 16,
    ascenderUnits: 1638,
    descenderUnits: 410,
    lineGapUnits: 0,
    xHeightUnits: 1024,
    faceIndex: 0,
    fontHash: 0x3770c2a1,
    metricAlgoVersion: 1,
    shapingFlags: 0,
    codePoints,
    advancesUnits: codePoints.map((cp) => (cp === 0x20 ? 1024 : 2048)),
    coverageIntervals: intervals,
  });
}

function symbolOnlyFallbackAsset() {
  const codePoints = [0x20, 0x2699];
  return encodeFontAsset({
    version: 2,
    unitsPerEm: 2048,
    fontSizePx: 16,
    ascenderUnits: 1638,
    descenderUnits: 410,
    lineGapUnits: 0,
    xHeightUnits: 1024,
    faceIndex: 0,
    fontHash: 0x3770c2a2,
    metricAlgoVersion: 1,
    shapingFlags: 0,
    codePoints,
    advancesUnits: [512, 2048],
    coverageIntervals: codePoints.map((cp) => ({ start: cp, end: cp })),
  });
}

const PRIMARY_CJK_BYTES = primaryCjkAsset();
const FALLBACK_SYMBOL_BYTES = symbolOnlyFallbackAsset();

function measureCjk(textValue, engineOptions, callExtra = {}) {
  const engine = createLayoutEngine(engineOptions);
  try {
    const node = text(textValue, { fontSize: 16 });
    const root = el({ width: 320 }, [node]);
    const res = engine.layoutTree(root, {
      getStyleRecord,
      viewport: { width: 320, height: 200 },
      ...callExtra,
    });
    return res.nodes.get(node).w;
  } finally {
    engine.dispose();
  }
}

test('M377: primary fontAsset survives a non-empty fontAssets fallback array (engine options)', () => {
  const width = measureCjk('快速开始', { fontAsset: PRIMARY_CJK_BYTES, fontAssets: [FALLBACK_SYMBOL_BYTES] });
  approx(width, 64, 0.01, '4 CJK glyphs * 16px');
  assert.ok(width > 56 && width <= 68, `width in (56,68], got ${width} (0.5em fallback would be 32)`);
});

test('M377: primary fontAsset survives a non-empty fontAssets fallback array (per-call options)', () => {
  const width = measureCjk('快速开始', {}, { fontAsset: PRIMARY_CJK_BYTES, fontAssets: [FALLBACK_SYMBOL_BYTES] });
  approx(width, 64, 0.01, '4 CJK glyphs * 16px');
  assert.notEqual(Math.round(width), 32, 'not the 0.5em fallback width');
});

test('M377: CJK run selects the covering primary even when a symbol-only fallback is the default', () => {
  // Fallback-only plan has no CJK coverage: the run falls back to 0.5em (32px).
  const fallbackOnly = measureCjk('快速开始', { fontAssets: [FALLBACK_SYMBOL_BYTES] });
  approx(fallbackOnly, 32, 0.01, 'symbol-only plan -> 0.5em fallback');
  // Adding the primary restores full 1em advances.
  const withPrimary = measureCjk('快速开始', { fontAssets: [FALLBACK_SYMBOL_BYTES], fontAsset: PRIMARY_CJK_BYTES });
  approx(withPrimary, 64, 0.01, 'primary covers CJK run');
});

test('M377: symbol-only run selects the fallback asset while primary covers CJK', () => {
  const width = measureCjk(SYMBOL_GEAR, { fontAsset: PRIMARY_CJK_BYTES, fontAssets: [FALLBACK_SYMBOL_BYTES] });
  approx(width, 16, 0.01, 'gear from symbol fallback (1em at 16px)');
  assert.ok(width > 8, `gear run width ${width} must not collapse`);
});

test('M377: cache invalidates when only the primary slot changes under a fixed fallback list', () => {
  const engine = createLayoutEngine({ fontAssets: [FALLBACK_SYMBOL_BYTES] });
  try {
    const node = text('快速开始', { fontSize: 16 });
    const root = el({ width: 320 }, [node]);
    const base = { getStyleRecord, viewport: { width: 320, height: 200 } };
    const withoutPrimary = engine.layoutTree(root, base);
    approx(withoutPrimary.nodes.get(node).w, 32, 0.01, 'no primary -> 0.5em fallback');
    const withPrimary = engine.layoutTree(root, { ...base, fontAsset: PRIMARY_CJK_BYTES });
    assert.notEqual(withPrimary, withoutPrimary, 'adding the primary slot must miss the cache');
    approx(withPrimary.nodes.get(node).w, 64, 0.01, 'primary -> 1em advances');
    const repeat = engine.layoutTree(root, { ...base, fontAsset: PRIMARY_CJK_BYTES });
    assert.equal(repeat, withPrimary, 'identical primary+fallback still hits the cache');
  } finally {
    engine.dispose();
  }
});

test('M377: createAir1RuntimeAssembly keeps primary and fallback FontAssets together', async () => {
  const priorInlineProvider = getInlineCoreAdapterProvider();
  setInlineCoreAdapterProvider(createInlineCoreAdapter({
    exports: CORE_EXPORTS,
    memory: CORE_EXPORTS.memory,
  }));
  const html = `<style>
    .btn{display:flex;font-size:16px;color:#fff}
  </style>
  <div style="width:320px"><button class="btn">快速开始</button><button class="btn">\u2699</button></div>`;
  const cssText = html.match(/<style[^>]*>([\s\S]*?)<\/style>/i)[1];
  const baked = bakeCssTextsToPrecompiledTable([cssText]);
  const gl = createMockGL2({});
  const viewport = { width: 320, height: 400 };
  const platform = createFakePlatform({ gl, viewport: { ...viewport, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    html,
    precompiledRules: baked.bytes,
    viewport,
    unifiedCore: UNIFIED_CORE,
    fontAsset: PRIMARY_CJK_BYTES,
    fontAssets: [FALLBACK_SYMBOL_BYTES],
  });
  try {
    await handle.ready;
    handle.renderFrame(16);
    const findByTag = (node, tag, out = []) => {
      if (!node || typeof node !== 'object') return out;
      if (node.tagName === tag) out.push(node);
      for (const ch of node.childNodes || []) findByTag(ch, tag, out);
      return out;
    };
    const buttons = findByTag(handle.root, 'BUTTON');
    assert.equal(buttons.length, 2, 'two buttons');
    const cjkBox = handle.layoutEngine.getLayoutBox(buttons[0].childNodes[0]);
    assert.ok(cjkBox, 'CJK button label box present');
    approx(cjkBox.w, 64, 0.5, 'CJK label width = 4 * 16px');
    assert.ok(cjkBox.w > 56 && cjkBox.w <= 68, `CJK label width in (56,68], got ${cjkBox.w}`);
    const gearBox = handle.layoutEngine.getLayoutBox(buttons[1].childNodes[0]);
    assert.ok(gearBox, 'gear button label box present');
    approx(gearBox.w, 16, 0.5, 'gear label width = 1 * 16px from fallback');
  } finally {
    try { handle.dispose(); } catch { /* cleanup */ }
    setInlineCoreAdapterProvider(priorInlineProvider);
  }
});
