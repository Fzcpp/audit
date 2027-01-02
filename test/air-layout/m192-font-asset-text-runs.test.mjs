// M192: Rust FontChain text-run authority. When FAF1 FontAsset bytes are
// supplied (`fontAssets` / `fontAsset`), text runs are staged with
// `font_asset_id` + UTF-8 text only: the kernel's `font_run_bridge` computes
// advances / kern / line-height from the registered FontAsset, and the JS
// `measureTextRun` hook stays the fallback for runs without a covering asset.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRustLayout, setDefaultLayoutWasmSource, RustLayoutError } from '../../src/air-layout/rust-layout.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function f32Bits(v) { f32Scratch[0] = Math.fround(v); return u32Scratch[0] >>> 0; }

function len(spec) {
  if (typeof spec === 'number') return spec;
  const s = String(spec).trim().toLowerCase();
  if (s === 'auto') return 'auto';
  if (s === 'none') return 'none';
  if (s.endsWith('%')) return { value: Number(s.slice(0, -1)), unit: 'percent' };
  if (s.endsWith('px')) return { value: Number(s.slice(0, -2)), unit: 'px' };
  return { value: Number(s), unit: 'px' };
}

const LENGTH_PROPS = [
  'left', 'top', 'right', 'bottom', 'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight',
  'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
];
const ENUM_PROPS = ['display', 'position', 'boxSizing', 'overflowX', 'overflowY', 'flexDirection', 'flexWrap', 'alignItems', 'justifyContent', 'whiteSpace'];
const SCALAR_PROPS = ['flexGrow', 'flexShrink', 'fontSize', 'opacity'];

function makeStyle(spec = {}) {
  const fields = {};
  for (const prop of LENGTH_PROPS) if (spec[prop] !== undefined) fields[prop] = len(spec[prop]);
  for (const prop of ENUM_PROPS) if (spec[prop] !== undefined) fields[prop] = spec[prop];
  for (const prop of SCALAR_PROPS) if (spec[prop] !== undefined) fields[prop] = spec[prop];
  if (spec.overflow !== undefined) { fields.overflowX = spec.overflow; fields.overflowY = spec.overflow; }
  if (spec.lineHeight !== undefined) {
    fields.lineHeight = { value: spec.lineHeight, unit: 'px' };
  }
  const rec = encodeStyleRecordV2(fields);
  if (spec.letterSpacing !== undefined) rec[105] = f32Bits(spec.letterSpacing);
  return rec;
}

function el(styleSpec, children = [], extra = {}) {
  const record = makeStyle(styleSpec || {});
  return Object.assign({ tag: 'DIV', nodeType: 1, children, childNodes: children, record }, extra);
}

function text(value, styleSpec = {}) {
  const record = makeStyle(styleSpec);
  return { type: 'text', text: value, record, styleRecordV2: record };
}

const WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
setDefaultLayoutWasmSource(WASM_BYTES);
const BASE_EXPORTS = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES)).exports;

const V2_BASE = {
  version: 2,
  unitsPerEm: 1000,
  fontSizePx: 16,
  ascenderUnits: 800,
  descenderUnits: 200,
  lineGapUnits: 0,
  xHeightUnits: 500,
  faceIndex: 0,
  fontHash: 0x12340001,
  metricAlgoVersion: 1,
  shapingFlags: 0,
};

function v2Asset(overrides = {}) {
  return { ...V2_BASE, ...overrides };
}

const AB_BYTES = encodeFontAsset(v2Asset({
  codePoints: [0x20, 0x41, 0x42],
  advancesUnits: [250, 600, 600],
}));
const CD_BYTES = encodeFontAsset(v2Asset({
  fontHash: 0x12340002,
  codePoints: [0x20, 0x43, 0x44],
  advancesUnits: [300, 700, 800],
}));

const approx = (actual, expected, eps = 1e-3, label = '') => {
  assert.ok(Math.abs(actual - expected) <= eps, `${label || 'approx'}: expected ${expected}, got ${actual}`);
};

function makeHook(widthPerChar = 50, height = 20) {
  const calls = [];
  const fn = ({ text: value }) => {
    calls.push(value);
    return { width: Array.from(value).length * widthPerChar, height };
  };
  fn.calls = calls;
  return fn;
}

function spiedExports(counters) {
  const spy = {};
  for (const key of Object.keys(BASE_EXPORTS)) spy[key] = BASE_EXPORTS[key];
  spy.air_layout_register_font_asset = (...args) => {
    counters.register += 1;
    return BASE_EXPORTS.air_layout_register_font_asset(...args);
  };
  spy.air_layout_set_tree = (...args) => {
    counters.setTree += 1;
    return BASE_EXPORTS.air_layout_set_tree(...args);
  };
  spy.air_layout_apply_delta = (...args) => {
    counters.applyDelta += 1;
    return BASE_EXPORTS.air_layout_apply_delta(...args);
  };
  return spy;
}

test('M192: FontAsset bytes drive text runs through the Rust FontChain (measureTextRun uncalled)', () => {
  const hook = makeHook(999, 99);
  const t = text('AB');
  const root = el({ width: 200 }, [t]);
  const engine = createRustLayout();
  const res = engine.layoutTree(root, {
    getStyleRecord: (n) => n.record || null,
    viewport: { width: 200, height: 200 },
    fontAssets: [{ family: 'Latin', bytes: AB_BYTES }],
    measureTextRun: hook,
  });
  const box = res.nodes.get(t);
  assert.equal(hook.calls.length, 0, 'FontAsset path must not call the JS measureTextRun hook');
  approx(box.w, 19.2, 1e-3, 'A+B advance 600 units @ 16px');
  assert.equal(box.lines.length, 1);
  assert.equal(res.stats.measuredTextNodes, 1);
});

test('M192: explicit line-height box comes from the FontChain bridge, not the JS hook height', () => {
  const hook = makeHook(50, 20);
  const t = text('AB', { lineHeight: 30 });
  const root = el({ width: 200 }, [t]);
  const engine = createRustLayout();
  const withAsset = engine.layoutTree(root, {
    getStyleRecord: (n) => n.record || null,
    viewport: { width: 200, height: 200 },
    fontAssets: [{ family: 'Latin', bytes: AB_BYTES }],
    measureTextRun: hook,
  });
  assert.equal(hook.calls.length, 0);
  approx(withAsset.nodes.get(t).lines[0].h, 30, 1e-4, 'line-height: 30px box');
  approx(withAsset.nodes.get(t).h, 30, 1e-4, 'box height = explicit line box');

  const fallbackEngine = createRustLayout();
  const fallback = fallbackEngine.layoutTree(root, {
    getStyleRecord: (n) => n.record || null,
    viewport: { width: 200, height: 200 },
    measureTextRun: hook,
  });
  assert.ok(hook.calls.length > 0, 'no FontAsset keeps the measureTextRun fallback');
  approx(fallback.nodes.get(t).lines[0].h, 20, 1e-4, 'fallback uses hook height');
});

test('M192: FAF1 v1 bytes are accepted and scale advances from the baked px size', () => {
  const v1Bytes = encodeFontAsset({
    version: 1,
    unitsPerEm: 1000,
    fontSizePx: 16,
    ascent: 12.8,
    descent: 3.2,
    lineGap: 0,
    xHeight: 8,
    faceIndex: 0,
    fontHash: 0x22220001,
    codePoints: [0x20, 0x41],
    advances: [4, 8],
  }, { version: 1 });
  const engine = createRustLayout();
  const hook = makeHook(999, 99);
  const t16 = text('A');
  const root16 = el({ width: 200 }, [t16]);
  const res16 = engine.layoutTree(root16, {
    getStyleRecord: (n) => n.record || null,
    viewport: { width: 200, height: 200 },
    fontAssets: [{ family: 'V1', bytes: v1Bytes }],
    measureTextRun: hook,
  });
  approx(res16.nodes.get(t16).w, 8, 1e-4, 'v1 baked 8px at 16px');

  const t32 = text('A', { fontSize: 32 });
  const root32 = el({ width: 200 }, [t32]);
  const res32 = engine.layoutTree(root32, {
    getStyleRecord: (n) => n.record || null,
    viewport: { width: 200, height: 200 },
    fontAssets: [{ family: 'V1', bytes: v1Bytes }],
    measureTextRun: hook,
  });
  approx(res32.nodes.get(t32).w, 16, 1e-4, 'v1 8px scaled to 32px request = 16px');
  assert.equal(hook.calls.length, 0);
});

test('M192: family-bound assets are selected per run and Map input works', () => {
  const hook = makeHook(999, 99);
  const engine = createRustLayout();
  const fontAssets = new Map([['Latin', AB_BYTES], ['CJK', CD_BYTES]]);

  const tCjk = text('CD');
  tCjk.record.fontFamilyCss = 'CJK';
  const resCjk = engine.layoutTree(el({ width: 200 }, [tCjk]), {
    getStyleRecord: (n) => n.record || null,
    viewport: { width: 200, height: 200 },
    fontAssets,
    measureTextRun: hook,
  });
  approx(resCjk.nodes.get(tCjk).w, 24, 1e-3, 'C(700)+D(800) units @16px');

  const tLatin = text('AB');
  tLatin.record.fontFamilyCss = 'Latin';
  const resLatin = engine.layoutTree(el({ width: 200 }, [tLatin]), {
    getStyleRecord: (n) => n.record || null,
    viewport: { width: 200, height: 200 },
    fontAssets,
    measureTextRun: hook,
  });
  approx(resLatin.nodes.get(tLatin).w, 19.2, 1e-3, 'A(600)+B(600) units @16px');
  assert.equal(hook.calls.length, 0);
});

test('M192: runs not covered by the selected FontAsset fall back to measureTextRun', () => {
  const hook = makeHook(50, 20);
  const t = text('AZ');
  const root = el({ width: 200 }, [t]);
  const engine = createRustLayout();
  const res = engine.layoutTree(root, {
    getStyleRecord: (n) => n.record || null,
    viewport: { width: 200, height: 200 },
    fontAssets: [{ family: 'Latin', bytes: AB_BYTES }],
    measureTextRun: hook,
  });
  assert.ok(hook.calls.length > 0, 'uncovered glyph falls back to the JS hook');
  approx(res.nodes.get(t).w, 100, 1e-3, '2 chars * 50px from hook');
});

test('M192: no FontAsset keeps the existing measureTextRun hook path', () => {
  const hook = makeHook(10, 20);
  const t = text('hey');
  const root = el({ width: 200 }, [t]);
  const engine = createRustLayout();
  const res = engine.layoutTree(root, {
    getStyleRecord: (n) => n.record || null,
    viewport: { width: 200, height: 200 },
    measureTextRun: hook,
  });
  assert.ok(hook.calls.length > 0);
  approx(res.nodes.get(t).w, 30, 1e-3);
});

test('M192: a kernel FontChain error fails closed with RustLayoutError and never retries via JS measureTextRun', () => {
  // ascender 100 / descender 900 + line-height 10px -> bridge NegativeLineAscent
  const thinAscent = encodeFontAsset(v2Asset({
    fontHash: 0x12340003,
    ascenderUnits: 100,
    descenderUnits: 900,
    codePoints: [0x20, 0x41, 0x42],
    advancesUnits: [250, 600, 600],
  }));
  const hook = makeHook(50, 20);
  const t = text('AB', { lineHeight: 10 });
  const root = el({ width: 200 }, [t]);
  const engine = createRustLayout();
  assert.throws(() => engine.layoutTree(root, {
    getStyleRecord: (n) => n.record || null,
    viewport: { width: 200, height: 200 },
    fontAssets: [{ family: 'Thin', bytes: thinAscent }],
    measureTextRun: hook,
  }), (err) => {
    assert.ok(err instanceof RustLayoutError, `expected RustLayoutError, got ${err && err.name}`);
    assert.equal(err.code, 'AIR_LAYOUT_FONT_RUN');
    assert.equal(err.status, 39);
    return true;
  }, 'kernel font error throws typed AIR_LAYOUT_FONT_RUN status 39');
  assert.equal(hook.calls.length, 0, 'no JS measureTextRun second-pass relayout ran');
  engine.dispose();
});

test('M192: FontAsset registration reuses the session across delta passes and re-registers on asset change', () => {
  const counters = { setTree: 0, applyDelta: 0, register: 0 };
  const engine = createRustLayout({ layoutExports: spiedExports(counters) });
  const hook = makeHook(999, 99);
  const t = text('AB');
  const root = el({ width: 200 }, [t]);
  let fontAssets = [{ family: 'Latin', bytes: AB_BYTES }];
  const opts = () => ({
    getStyleRecord: (n) => n.record || null,
    viewport: { width: 200, height: 200 },
    fontAssets,
    measureTextRun: hook,
  });

  const res1 = engine.layoutTree(root, opts());
  approx(res1.nodes.get(t).w, 19.2, 1e-3);
  assert.equal(counters.setTree, 1);
  assert.equal(counters.register, 1);
  assert.equal(counters.applyDelta, 0);

  t.text = 'ABA';
  const res2 = engine.layoutTree(root, opts());
  approx(res2.nodes.get(t).w, 28.8, 1e-3, 'A+B+A advance');
  assert.equal(counters.setTree, 1, 'same asset set keeps the persistent session');
  assert.equal(counters.register, 1, 'assets are not re-registered on a delta pass');
  assert.ok(counters.applyDelta >= 1, 'text change rides apply_delta');

  // Same FAF1 content in a fresh Uint8Array keeps the same asset signature.
  fontAssets = [{ family: 'Latin', bytes: new Uint8Array(AB_BYTES) }];
  const res3 = engine.layoutTree(root, opts());
  approx(res3.nodes.get(t).w, 28.8, 1e-3);
  assert.equal(counters.setTree, 1);
  assert.equal(counters.register, 1);

  // Changed asset bytes -> session rebuild + re-registration.
  const wider = encodeFontAsset(v2Asset({
    fontHash: 0x12340004,
    codePoints: [0x20, 0x41, 0x42],
    advancesUnits: [250, 800, 800],
  }));
  fontAssets = [{ family: 'Latin', bytes: wider }];
  const res4 = engine.layoutTree(root, opts());
  approx(res4.nodes.get(t).w, 38.4, 1e-3, '3 chars * 800 units @16px');
  assert.equal(counters.setTree, 2, 'asset change rebuilds through set_tree');
  assert.equal(counters.register, 2, 'new asset bytes are registered in the new session');
  assert.equal(hook.calls.length, 0);
});

test('M192: FontChain kerns, letter-spacing and white-space normalization drive the run advances', () => {
  const bytes = encodeFontAsset(v2Asset({
    fontHash: 0x12340006,
    codePoints: [0x20, 0x41, 0x42, 0x56],
    advancesUnits: [250, 600, 600, 600],
    kernPairsUnits: [[0x41, 0x56, -100]],
  }));
  const hook = makeHook(999, 99);
  const engine = createRustLayout();
  const layoutOne = (node) => engine.layoutTree(el({ width: 200 }, [node]), {
    getStyleRecord: (n) => n.record || null,
    viewport: { width: 200, height: 200 },
    fontAssets: [{ family: 'Latin', bytes }],
    measureTextRun: hook,
  }).nodes.get(node).w;

  approx(layoutOne(text('AV')), 17.6, 1e-3, 'A(600)+V(600)+kern(-100) units @16px');
  approx(layoutOne(text('AB', { letterSpacing: 2 })), 23.2, 1e-3, 'A+B 19.2 + 2px letter-spacing * 2');
  approx(layoutOne(text('A  B')), 23.2, 1e-3, 'normal white-space collapses double space to one');
  approx(layoutOne(text('A  B', { whiteSpace: 'pre' })), 27.2, 1e-3, 'pre white-space keeps both spaces');
  assert.equal(hook.calls.length, 0);
});

test('M192: text-overflow ellipsis advance is derived from the FontChain when the asset covers U+2026', () => {
  const bytes = encodeFontAsset(v2Asset({
    fontHash: 0x12340005,
    codePoints: [0x20, 0x41, 0x42, 0x43, 0x2026],
    advancesUnits: [250, 600, 600, 600, 800],
  }));
  const hook = makeHook(10, 20);
  const t = text('ABCABC', { whiteSpace: 'nowrap' });
  const root = el({ width: 30, overflow: 'hidden' }, [t]);
  const engine = createRustLayout();
  const res = engine.layoutTree(root, {
    getStyleRecord: (n) => n.record || null,
    viewport: { width: 200, height: 200 },
    fontAssets: [{ family: 'Latin', bytes }],
    measureTextRun: hook,
    textOverflow: 'ellipsis',
  });
  const box = res.nodes.get(t);
  assert.equal(hook.calls.length, 0, 'ellipsis advance must come from the FontChain, not JS measurement');
  assert.equal(box.ellipsis, true);
  assert.equal(box.ellipsisText, 'A\u2026');
});
