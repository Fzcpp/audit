// M835: rust-layout FontAsset plan keeps every (family, weight, style) face and
// selectFontAssetForRun picks the face matching snapshot fontWeight / fontStyle
// (CSS Fonts 4 buckets) instead of always the first family asset.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createRustLayout, setDefaultLayoutWasmSource } from '../../src/air-layout/rust-layout.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_REF_WORD,
  SIDE_V2_FONT_STYLE,
  SIDE_V2_OVERFLOW_WRAP,
  SIDE_V2_WHITE_SPACE,
  SIDE_V2_WORD_BREAK,
  STYLE_V2_PAINT_WORD,
  addSideRowRuntime,
  createSideTables,
  getStyleRecordV2Interner,
} from '../../src/air-contracts/style-side-tables-core.mjs';

const WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
setDefaultLayoutWasmSource(WASM_BYTES);
const BASE_EXPORTS = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES)).exports;

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function f32Bits(v) {
  f32Scratch[0] = Math.fround(v);
  return u32Scratch[0] >>> 0;
}

const FONT_ASSET_NONE = 0xffffffff;

function spiedExports(observed) {
  const spy = {};
  for (const key of Object.keys(BASE_EXPORTS)) spy[key] = BASE_EXPORTS[key];
  spy.air_layout_register_font_asset = (handle, id, ptr, len) => {
    const status = BASE_EXPORTS.air_layout_register_font_asset(handle, id, ptr, len) >>> 0;
    if (status === 0) observed.registered.push({ id: id >>> 0, len: len >>> 0 });
    return status;
  };
  spy.air_layout_stage_text_run = (handle, descPtr) => {
    const status = BASE_EXPORTS.air_layout_stage_text_run(handle, descPtr) >>> 0;
    if (status === 0) {
      const dv = new DataView(BASE_EXPORTS.memory.buffer);
      const fontAssetId = dv.getUint32(descPtr + 16, true) >>> 0;
      const textPtr = dv.getUint32(descPtr + 8, true) >>> 0;
      const textLen = dv.getUint32(descPtr + 12, true) >>> 0;
      const text = textLen > 0
        ? new TextDecoder().decode(new Uint8Array(BASE_EXPORTS.memory.buffer, textPtr, textLen))
        : '';
      observed.runs.push({ fontAssetId: fontAssetId === FONT_ASSET_NONE ? null : fontAssetId, text });
    }
    return status;
  };
  return spy;
}

const LENGTH_PROPS = [
  'width', 'height', 'fontSize', 'marginTop', 'paddingLeft',
];

function makeRecord(fields = {}, extra = {}) {
  const record = encodeStyleRecordV2(fields);
  if (extra.weight !== undefined) record[STYLE_V2_PAINT_WORD.FONT_WEIGHT] = f32Bits(extra.weight);
  if (extra.extras !== undefined) record[SIDE_TABLE_REF_WORD.textExtras] = extra.extras >>> 0;
  return record;
}

function textNode(value, { record = null, ...extra } = {}) {
  const node = { type: 'text', text: value, ...extra };
  if (record) {
    node.record = record;
    node.styleRecordV2 = record;
  }
  return node;
}

function layoutWidth(engine, textNodeObj, children, options, build = {}) {
  const rootRecord = makeRecord({ width: { value: 500, unit: 'px' } });
  const element = {
    nodeType: 1,
    tag: 'DIV',
    children,
    childNodes: children,
    record: build.record || null,
    ...build,
  };
  if (element.record) element.styleRecordV2 = element.record;
  const root = {
    nodeType: 1,
    tag: 'DIV',
    children: [element],
    childNodes: [element],
    record: rootRecord,
    styleRecordV2: rootRecord,
  };
  const res = engine.layoutTree(root, {
    getStyleRecord: (n) => n.record || null,
    viewport: { width: 500, height: 500 },
    ...options,
  });
  return res;
}

function faceBytes({ fontHash, advanceUnits, codePoints = [0x20, 0x41, 0x42], fontSizePx = 16 }) {
  return encodeFontAsset({
    version: 2,
    unitsPerEm: 1000,
    fontSizePx,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 0,
    xHeightUnits: 500,
    faceIndex: 0,
    fontHash,
    metricAlgoVersion: 1,
    shapingFlags: 0,
    codePoints,
    advancesUnits: codePoints.map((cp) => (cp === 0x20 ? 500 : advanceUnits)),
  });
}

const close = (actual, expected, label = '') => {
  assert.ok(Math.abs(actual - expected) < 1e-4, `${label || 'close'}: expected ${expected}, got ${actual}`);
};

test('M835: same-family 400/700 FontAssets both stay in the plan and each run stages its matching font_asset_id', () => {
  const observed = { registered: [], runs: [] };
  const engine = createRustLayout({ layoutExports: spiedExports(observed) });
  try {
    const b400 = faceBytes({ fontHash: 0x4001, advanceUnits: 600 }); // A -> 9.6px @16
    const b700 = faceBytes({ fontHash: 0x7001, advanceUnits: 800 }); // A -> 12.8px @16
    const fontAssets = [
      { bytes: b400, family: 'Inter', weight: 400 },
      { bytes: b700, family: 'Inter', weight: 700 },
    ];
    const t400 = textNode('A', { record: makeRecord({}, { weight: 400 }) });
    const t700 = textNode('A', { record: makeRecord({}, { weight: 700 }) });
    const t600 = textNode('A', { record: makeRecord({}, { weight: 600 }) });
    const res = layoutWidth(engine, t400, [t400, t700, t600], { fontAssets });
    assert.equal(observed.registered.length, 2, 'both same-family faces registered (byFamily no longer drops the second)');
    assert.deepEqual(observed.registered.map((r) => r.id), [1, 2], 'ids allocate in declaration order 1..N');
    assert.equal(observed.registered[0].len, b400.byteLength);
    assert.equal(observed.registered[1].len, b700.byteLength);
    const byText = observed.runs;
    assert.deepEqual(byText.map((r) => r.fontAssetId), [1, 2, 2], '400 -> face1, 700 -> face2, 600 -> face2 (CSS bucket)');
    close(res.nodes.get(t400).w, 9.6, '400 uses weight-400 face advance');
    close(res.nodes.get(t700).w, 12.8, '700 uses weight-700 face advance');
    close(res.nodes.get(t600).w, 12.8, '600 matches weight-700 face (CSS Fonts 4 >500 bucket)');
  } finally {
    engine.dispose();
  }
});

test('M835: primary fontAsset descriptor weight reaches the plan alongside additional faces', () => {
  const observed = { registered: [], runs: [] };
  const engine = createRustLayout({ layoutExports: spiedExports(observed) });
  try {
    const boldBytes = faceBytes({ fontHash: 0x7101, advanceUnits: 820 });
    const regularBytes = faceBytes({ fontHash: 0x4101, advanceUnits: 560 });
    const options = {
      fontAsset: { bytes: boldBytes, family: 'PrimaryBold', weight: 700 },
      fontAssets: [{ bytes: regularBytes, family: 'PrimaryBold', weight: 400 }],
      resolveFontFamilyList: () => ['PrimaryBold'],
    };
    const t700 = textNode('A', { record: makeRecord({}, { weight: 700 }) });
    const t400 = textNode('A', { record: makeRecord({}, { weight: 400 }) });
    const res = layoutWidth(engine, t700, [t700, t400], options);
    assert.deepEqual(observed.registered.map((r) => r.id), [1, 2]);
    assert.deepEqual(observed.runs.map((r) => r.fontAssetId), [1, 2]);
    close(res.nodes.get(t700).w, 13.12, 'primary descriptor weight=700 face used for 700 run');
    close(res.nodes.get(t400).w, 8.96, '400 run picks the 400 face from additional list');
  } finally {
    engine.dispose();
  }
});

test('M835: fontWeight via snapshot word 106 and getTextStyle hook select matching face', () => {
  const observed = { registered: [], runs: [] };
  const engine = createRustLayout({ layoutExports: spiedExports(observed) });
  try {
    const b400 = faceBytes({ fontHash: 0x5101, advanceUnits: 600 });
    const b700 = faceBytes({ fontHash: 0x5102, advanceUnits: 800 });
    const fontAssets = [
      { bytes: b400, family: 'HookFace', weight: 400 },
      { bytes: b700, family: 'HookFace', weight: 700 },
    ];
    const styleWeight = textNode('A', { record: makeRecord({ fontSize: 16 }, { weight: 700 }) });
    const hookWeight = textNode('A', { record: makeRecord({ fontSize: 16 }) });
    const res = layoutWidth(engine, styleWeight, [styleWeight, hookWeight], {
      fontAssets,
      resolveFontFamilyList: () => ['HookFace'],
      getTextStyle: (node) => (node === hookWeight ? { fontWeight: 700 } : undefined),
    });
    assert.deepEqual(observed.runs.map((r) => r.fontAssetId), [2, 2], 'word-106 weight and getTextStyle fontWeight both select face 2');
    close(res.nodes.get(styleWeight).w, 12.8);
    close(res.nodes.get(hookWeight).w, 12.8);
  } finally {
    engine.dispose();
  }
});

test('M835: textExtras fontFamilyId + fontStyle side tables route per-family runs to matching weight/italic face', () => {
  const observed = { registered: [], runs: [] };
  const engine = createRustLayout({ layoutExports: spiedExports(observed) });
  try {
    const latin400 = faceBytes({ fontHash: 0x6101, advanceUnits: 600 });
    const latin700 = faceBytes({ fontHash: 0x6102, advanceUnits: 800 });
    const latin400Italic = faceBytes({ fontHash: 0x6103, advanceUnits: 720 });
    const cjk700 = faceBytes({ fontHash: 0x6104, advanceUnits: 1000, codePoints: [0x20, 0x4e2d] });
    const fontAssets = [
      { bytes: latin400, family: 'Latin', weight: 400 },
      { bytes: latin700, family: 'Latin', weight: 700 },
      { bytes: latin400Italic, family: 'Latin', weight: 400, style: 'italic' },
      { bytes: cjk700, family: 'CJK', weight: 700 },
    ];
    const tables = createSideTables();
    const interner = getStyleRecordV2Interner(tables);
    interner.fontFamilies.set('Latin', 1);
    interner.fontFamilies.set('CJK', 2);
    const row = (fontStyle) => ({
      hasTextStroke: false,
      textStrokeWidth: 0,
      textStrokeColor: [0, 0, 0, 0],
      hasTextFillColor: false,
      textFillColor: [0, 0, 0, 0],
      fontVariantNumericMask: 0,
      fontFamilyId: 0,
      fontStyle,
      whiteSpace: SIDE_V2_WHITE_SPACE.normal,
      wordBreak: SIDE_V2_WORD_BREAK.normal,
      overflowWrap: SIDE_V2_OVERFLOW_WRAP.normal,
    });
    const latinNormal = addSideRowRuntime(tables, 'textExtras', { ...row(SIDE_V2_FONT_STYLE.normal), fontFamilyId: 1 });
    const latinItalic = addSideRowRuntime(tables, 'textExtras', { ...row(SIDE_V2_FONT_STYLE.italic), fontFamilyId: 1 });
    const cjkNormal = addSideRowRuntime(tables, 'textExtras', { ...row(SIDE_V2_FONT_STYLE.normal), fontFamilyId: 2 });

    const parent = {
      nodeType: 1,
      tag: 'DIV',
      record: makeRecord({ fontSize: 16 }, { weight: 700, extras: latinNormal }),
      children: [],
      childNodes: [],
    };
    parent.styleRecordV2 = parent.record;
    const latinBold = textNode('A', { parentNode: parent });
    const latinItalicRun = textNode('A', { parentNode: parent, record: makeRecord({ fontSize: 16 }, { weight: 400, extras: latinItalic }) });
    const cjkBold = textNode('\u4e2d', { parentNode: parent, record: makeRecord({ fontSize: 16 }, { weight: 700, extras: cjkNormal }) });
    parent.children = [latinBold, latinItalicRun, cjkBold];
    parent.childNodes = parent.children;
    const res = layoutWidth(engine, latinBold, parent.children, {
      fontAssets,
      getStyleRecordV2SideTables: () => tables,
    }, { record: parent.record });
    assert.deepEqual(observed.registered.map((r) => r.id), [1, 2, 3, 4]);
    assert.deepEqual(observed.runs.map((r) => r.fontAssetId), [2, 3, 4],
      'Latin 700 -> id2, Latin italic -> id3, CJK 700 -> id4 via textExtras fontFamilyId');
    close(res.nodes.get(latinBold).w, 12.8, 'Latin bold advance');
    close(res.nodes.get(latinItalicRun).w, 11.52, 'Latin italic advance');
    close(res.nodes.get(cjkBold).w, 16, 'CJK bold advance 1000u @16px');
  } finally {
    engine.dispose();
  }
});

test('M835: CSS family priority outranks weight in rust-layout and within-family glyph fallback stays in family', () => {
  const observed = { registered: [], runs: [] };
  const engine = createRustLayout({ layoutExports: spiedExports(observed) });
  try {
    const a400 = faceBytes({ fontHash: 0x7101, advanceUnits: 600, codePoints: [0x20, 0x41, 0x42] });
    const a700 = faceBytes({ fontHash: 0x7102, advanceUnits: 800, codePoints: [0x20, 0x41] });
    const b700 = faceBytes({ fontHash: 0x7103, advanceUnits: 900, codePoints: [0x20, 0x41, 0x42] });
    const fontAssets = [
      { bytes: a400, family: 'First', weight: 400 },
      { bytes: a700, family: 'First', weight: 700 },
      { bytes: b700, family: 'Second', weight: 700 },
    ];
    const tA = textNode('A', { record: makeRecord({ fontSize: 16 }, { weight: 700 }) });
    const tB = textNode('B', { record: makeRecord({ fontSize: 16 }, { weight: 700 }) });
    const res = layoutWidth(engine, tA, [tA, tB], {
      fontAssets,
      resolveFontFamilyList: () => ['First', 'Second'],
    });
    assert.deepEqual(observed.runs.map((r) => r.fontAssetId), [2, 1],
      'A -> First 700 (id2); B missing in First 700 falls back to First 400 (id1) before Second 700');
    close(res.nodes.get(tA).w, 12.8);
    close(res.nodes.get(tB).w, 9.6);

    // Family list priority: requesting Second first at weight 700 must use Second's 700 face (id3).
    observed.runs.length = 0;
    const tSecond = textNode('A', { record: makeRecord({ fontSize: 16 }, { weight: 700 }) });
    layoutWidth(engine, tSecond, [tSecond], {
      fontAssets,
      resolveFontFamilyList: () => ['Second', 'First'],
    });
    assert.deepEqual(observed.runs.map((r) => r.fontAssetId), [3], 'CSS family priority: Second 700 beats First 700');
  } finally {
    engine.dispose();
  }
});

test('M835: single-weight FontAsset keeps id 1 and identical advance for every requested weight', () => {
  const observed = { registered: [], runs: [] };
  const engine = createRustLayout({ layoutExports: spiedExports(observed) });
  try {
    const bytes = faceBytes({ fontHash: 0x8101, advanceUnits: 640 });
    const weights = [100, 300, 400, 500, 600, 700, 900];
    const nodes = weights.map((w) => textNode('A', { record: makeRecord({ fontSize: 16 }, { weight: w }) }));
    const res = layoutWidth(engine, nodes[0], nodes, {
      fontAssets: [{ bytes, family: 'Single' }],
      resolveFontFamilyList: () => ['Single'],
    });
    assert.deepEqual(observed.registered.map((r) => r.id), [1], 'single asset keeps id 1');
    assert.deepEqual(observed.runs.map((r) => r.fontAssetId), weights.map(() => 1), 'all runs stage id 1');
    for (const n of nodes) close(res.nodes.get(n).w, 10.24, 'single face advance unchanged');
  } finally {
    engine.dispose();
  }
});

test('M835: byte-identical FAF1 registered with different descriptor weights keeps both faces distinct', () => {
  const observed = { registered: [], runs: [] };
  const engine = createRustLayout({ layoutExports: spiedExports(observed) });
  try {
    const sameBytes = faceBytes({ fontHash: 0x9101, advanceUnits: 700 });
    const fontAssets = [
      { bytes: sameBytes, family: 'SameBytes', weight: 400 },
      { bytes: sameBytes, family: 'SameBytes', weight: 700 },
    ];
    const t700 = textNode('A', { record: makeRecord({ fontSize: 16 }, { weight: 700 }) });
    const t400 = textNode('A', { record: makeRecord({ fontSize: 16 }, { weight: 400 }) });
    const res = layoutWidth(engine, t700, [t700, t400], { fontAssets });
    assert.deepEqual(observed.registered.map((r) => r.id), [1, 2], 'both descriptor faces registered as separate ids');
    assert.deepEqual(observed.runs.map((r) => r.fontAssetId), [2, 1]);
    close(res.nodes.get(t700).w, 11.2);
    close(res.nodes.get(t400).w, 11.2);
  } finally {
    engine.dispose();
  }
});
