// M224: styleSnapshotFromV2 must decode the STYLE_V2_PAINT_WORD text slots
// (letterSpacing 105 / fontWeight 106 / textTransform 107) without throwing and
// hand the measureTextRun consumer the CSS keyword strings it reads
// (src/air-assembly/font-engine.mjs measureText -> s.whiteSpace/s.textAlign/s.textTransform).
// Before the fix `enumName('textTransform', 107)` read the nonexistent
// STYLE_V2_ENUM.textTransform table and `Object.keys(undefined)` threw
// "Cannot convert undefined or null to object" for every row whose word 107
// was non-zero (text-transform: uppercase/lowercase/capitalize).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { doc, el } from '../air-style/helpers.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createRustLayout, setDefaultLayoutWasmSource } from '../../src/air-layout/rust-layout.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';

const WASM_BYTES = new Uint8Array(
  readFileSync(fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))),
);
setDefaultLayoutWasmSource(WASM_BYTES);

const VP = { width: 300, height: 200 };

function textNode(value) {
  return { nodeType: 3, text: value, textContent: value };
}

function captureMeasure() {
  const calls = [];
  const fn = (input) => {
    calls.push({ text: input.text, style: input.style });
    const style = input.style && typeof input.style === 'object' ? input.style : {};
    const fontSize = Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 16;
    const lineHeight = Number.isFinite(style.lineHeight) && style.lineHeight > 0 ? style.lineHeight : fontSize * 1.2;
    return { width: Array.from(String(input.text)).length * fontSize * 0.5, height: lineHeight };
  };
  fn.calls = calls;
  return fn;
}

const TEXT_RULES = [
  {
    selector: '.upper',
    declarations: {
      display: 'block',
      width: '200px',
      fontSize: '20px',
      lineHeight: '24px',
      fontWeight: '700',
      letterSpacing: '2px',
      whiteSpace: 'nowrap',
      textAlign: 'center',
      textTransform: 'uppercase',
    },
  },
  {
    selector: '.lower',
    declarations: {
      display: 'block',
      width: '200px',
      fontSize: '20px',
      lineHeight: '24px',
      textTransform: 'lowercase',
    },
  },
  {
    selector: '.plain',
    declarations: {
      display: 'block',
      width: '200px',
      fontSize: '20px',
      lineHeight: '24px',
      textTransform: 'none',
    },
  },
];

function layoutWithKernel(className, text, extra = {}) {
  const harness = createKernelTestHarness(TEXT_RULES);
  const measure = captureMeasure();
  const engine = createRustLayout();
  try {
    const node = el('div', { className, children: [textNode(text)] });
    const root = doc([node]);
    harness.resolveTree(root, { viewport: VP });
    const row = harness.getStyleRecordV2(node);
    const result = engine.layoutTree(node, {
      viewport: VP,
      getStyleRecordV2: (n) => harness.getStyleRecordV2(n),
      getStyleRecordV2SideTables: () => harness.getStyleRecordV2SideTables(),
      measureTextRun: measure,
      ...extra,
    });
    return { harness, node, row, result, measure };
  } finally {
    engine.dispose();
    harness.dispose();
  }
}

test('M224: STYLE_V2_PAINT_WORD text slots are the documented indices', () => {
  assert.equal(STYLE_V2_PAINT_WORD.LETTER_SPACING, 105);
  assert.equal(STYLE_V2_PAINT_WORD.FONT_WEIGHT, 106);
  assert.equal(STYLE_V2_PAINT_WORD.TEXT_TRANSFORM, 107);
});

test('M224: text-transform: uppercase row lays out without throwing and reaches measureTextRun with decoded fields', () => {
  const { row, result, measure, node } = layoutWithKernel('upper', 'Hello');

  // Non-vacuous: the Rust kernel really emitted non-zero paint words for this row.
  assert.equal(row[STYLE_V2_PAINT_WORD.TEXT_TRANSFORM] >>> 0, 1, 'text-transform: uppercase -> code 1');
  assert.notEqual(row[STYLE_V2_PAINT_WORD.LETTER_SPACING] >>> 0, 0, 'letter-spacing word 105 is non-zero');
  assert.notEqual(row[STYLE_V2_PAINT_WORD.FONT_WEIGHT] >>> 0, 0, 'font-weight word 106 is non-zero');
  assert.ok(result.nodes.get(node), 'layout box exists for the transformed element');

  const fullRun = measure.calls.find((call) => call.text === 'Hello');
  assert.ok(fullRun, 'measureTextRun received the full text run');
  const style = fullRun.style;
  assert.equal(style.textTransformKeyword, 'uppercase');
  assert.equal(style.textTransform, 'uppercase');
  assert.equal(style.whiteSpaceKeyword, 'nowrap');
  assert.equal(style.whiteSpace, 'nowrap');
  assert.equal(style.textAlignKeyword, 'center');
  assert.equal(style.textAlign, 'center');
  assert.ok(Math.abs(style.fontWeight - 700) < 1, `fontWeight expected 700, got ${style.fontWeight}`);
  assert.ok(Math.abs(style.letterSpacing - 2) < 1e-4, `letterSpacing expected 2, got ${style.letterSpacing}`);
});

test('M224: text-transform: lowercase decodes to the lowercase keyword', () => {
  const { row, measure } = layoutWithKernel('lower', 'Hello');
  assert.equal(row[STYLE_V2_PAINT_WORD.TEXT_TRANSFORM] >>> 0, 2, 'text-transform: lowercase -> code 2');
  const fullRun = measure.calls.find((call) => call.text === 'Hello');
  assert.ok(fullRun, 'measureTextRun received the full text run');
  assert.equal(fullRun.style.textTransformKeyword, 'lowercase');
  assert.equal(fullRun.style.textTransform, 'lowercase');
});

test('M224: text-transform: none keeps the none keyword and the default font fields', () => {
  const { row, measure } = layoutWithKernel('plain', 'Hello');
  assert.equal(row[STYLE_V2_PAINT_WORD.TEXT_TRANSFORM] >>> 0, 0, 'text-transform: none -> code 0');
  const fullRun = measure.calls.find((call) => call.text === 'Hello');
  assert.ok(fullRun, 'measureTextRun received the full text run');
  assert.equal(fullRun.style.textTransformKeyword, 'none');
  assert.equal(fullRun.style.textTransform, 'none');
  assert.equal(fullRun.style.fontWeight, 400, 'unset font-weight falls back to 400');
  assert.equal(fullRun.style.letterSpacing, 0, 'unset letter-spacing falls back to 0');
});

test('M224: non-none text-transform bypasses the single-FontAsset fast path', () => {
  const assetBytes = encodeFontAsset({
    version: 2,
    unitsPerEm: 1000,
    fontSizePx: 16,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 0,
    xHeightUnits: 500,
    faceIndex: 0,
    fontHash: 0x22400001,
    metricAlgoVersion: 1,
    shapingFlags: 0,
    codePoints: [0x20, 0x48, 0x45, 0x4C, 0x4F],
    advancesUnits: [250, 600, 600, 600, 600],
  });
  const fontAssets = [{ family: 'Latin', bytes: assetBytes }];

  const upper = layoutWithKernel('upper', 'HELLO', { fontAssets });
  assert.ok(upper.measure.calls.length > 0, 'text-transform: uppercase must not use the FontAsset fast path');
  const upperRun = upper.measure.calls.find((call) => call.text === 'HELLO');
  assert.ok(upperRun, 'fallback measurer receives the run');
  assert.equal(upperRun.style.textTransformKeyword, 'uppercase');

  const plain = layoutWithKernel('plain', 'HELLO', { fontAssets });
  assert.equal(plain.measure.calls.length, 0, 'text-transform: none keeps the FontAsset fast path');
});
