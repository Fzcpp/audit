// M464: anonymous text rows (synthesized from text nodes in rust-layout.mjs)
// must not subtract an inherited `text-indent` a second time from their own
// first-line wrap budget. The fruit-ninja `.title-en` numbers are the
// discriminating case: fontSize 11px, letter-spacing .42em (4.62px),
// text-indent .42em (4.62px), text-align center, container width 880px, text
// "FRUIT NINJA" measured at 117.85124px. If the anonymous text row deducted
// 4.62px from its first-line limit, the exact-fit limit would become
// 117.851 - 4.62 = 113.231 and the run would break at the space into
// FRUIT / NINJA. The v2 style record carries no text-indent word (the typed
// word table 0..85 has no indent slot and encodeStyleRecordV2 rejects the
// field), and the anonymous-row word copy list inherits only text-ish fields,
// so the row wraps against its full shrink-to-fit width.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { setDefaultLayoutWasmSource } from '../../src/air-layout/rust-layout.mjs';
import { encodeStyleRecordV2, STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';

const WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
setDefaultLayoutWasmSource(WASM_BYTES);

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
  if (spec.textAlign !== undefined) fields.textAlign = spec.textAlign;
  if (spec.whiteSpace !== undefined) fields.whiteSpace = spec.whiteSpace;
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

function approx(actual, expected, eps, label) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${label}: expected ${expected} ± ${eps}, got ${actual}`,
  );
}

function fixedMeasure(width, height = 13.2) {
  return () => ({ width, height });
}

const FN_TEXT_WIDTH = 117.85124;
const FN_INDENT = 4.62;

test('M464 fruit-ninja .title-en numbers: anonymous text row stays on one line', () => {
  const t = text('FRUIT NINJA');
  const root = el(
    { display: 'block', width: 880, fontSize: 11, textAlign: 'center', letterSpacing: FN_INDENT },
    [t],
  );
  const engine = createLayoutEngine({});
  const res = engine.layoutTree(root, {
    getStyleRecord,
    viewport: { width: 880, height: 200 },
    measureTextRun: fixedMeasure(FN_TEXT_WIDTH),
  });
  const box = res.nodes.get(t);
  const rootBox = res.nodes.get(root);
  assert.ok(box && rootBox, 'text row and root boxes present');
  assert.equal(box.lines.length, 1, 'FRUIT NINJA must not break at the space');
  approx(box.w, FN_TEXT_WIDTH, 0.01, 'text row shrink-to-fit width');
  approx(box.lines[0].w, FN_TEXT_WIDTH, 0.01, 'line width keeps the full run');
  approx(box.x, (880 - box.w) / 2, 0.01, 'centred inline-block placement, no indent shift');
  approx(rootBox.h, box.h, 0.01, 'single-line container height');
});

test('M464 exact-fit boundary: 117.851 container does not lose 4.62px to an indent', () => {
  // 117.851 - 4.62 = 113.231 is the survey break threshold: if the anonymous
  // row subtracted an inherited text-indent, this exact-fit width would wrap.
  const t = text('FRUIT NINJA');
  const root = el(
    { display: 'block', width: FN_TEXT_WIDTH, fontSize: 11, textAlign: 'center', letterSpacing: FN_INDENT },
    [t],
  );
  const engine = createLayoutEngine({});
  const res = engine.layoutTree(root, {
    getStyleRecord,
    viewport: { width: 880, height: 200 },
    measureTextRun: fixedMeasure(FN_TEXT_WIDTH),
  });
  const box = res.nodes.get(t);
  assert.ok(box, 'text row box present');
  assert.equal(box.lines.length, 1, 'exact-fit first line must not deduct 4.62px');
  approx(box.w, FN_TEXT_WIDTH, 0.01, 'row width equals measured run');
  approx(box.lines[0].w, FN_TEXT_WIDTH, 0.01, 'single line keeps full run width');
});

test('M464 control: block-level text regression matches the no-indent baseline', () => {
  const plainText = text('FRUIT NINJA');
  const plainRoot = el({ display: 'block', width: 880, fontSize: 11 }, [plainText]);
  const styledText = text('FRUIT NINJA');
  const styledRoot = el(
    { display: 'block', width: 880, fontSize: 11, textAlign: 'center', letterSpacing: FN_INDENT },
    [styledText],
  );
  const engine = createLayoutEngine({});
  const plain = engine.layoutTree(plainRoot, {
    getStyleRecord,
    viewport: { width: 880, height: 200 },
    measureTextRun: fixedMeasure(FN_TEXT_WIDTH),
  });
  const styled = engine.layoutTree(styledRoot, {
    getStyleRecord,
    viewport: { width: 880, height: 200 },
    measureTextRun: fixedMeasure(FN_TEXT_WIDTH),
  });
  const plainBox = plain.nodes.get(plainText);
  const styledBox = styled.nodes.get(styledText);
  assert.equal(plainBox.lines.length, 1, 'plain block text is one line');
  assert.equal(styledBox.lines.length, 1, 'letter-spaced block text is one line');
  approx(plainBox.w, FN_TEXT_WIDTH, 0.01, 'plain text width equals measured run');
  approx(styledBox.w, FN_TEXT_WIDTH, 0.01, 'styled text width equals measured run (no indent deducted)');
  approx(plainBox.x, 0, 0.01, 'left-aligned block baseline starts at 0');
  approx(styledBox.x, (880 - styledBox.w) / 2, 0.01, 'centred block text has no first-line indent shift');
  // No text-indent carrier exists in the v2 layout style contract, so the
  // anonymous row cannot inherit one: the typed word table has no indent slot
  // and encodeStyleRecordV2 rejects the field.
  assert.equal(
    Object.keys(STYLE_V2_WORD).some((key) => key.includes('INDENT')),
    false,
    'StyleRecord v2 word table carries no text-indent slot',
  );
  assert.throws(
    () => encodeStyleRecordV2({ textIndent: { value: FN_INDENT, unit: 'px' } }),
    /unknown style field "textIndent"/,
    'text-indent is not encodable into the v2 layout record',
  );
  // Structural guard: the anonymous text row copies an explicit allow-list of
  // inherited words; an indent word must never join that list.
  const source = fs.readFileSync(new URL('../../src/air-layout/rust-layout.mjs', import.meta.url), 'utf8');
  const copyStart = source.indexOf('const textWords = buildTextRowWordsTemplate();');
  assert.ok(copyStart >= 0, 'anonymous text row copy block present');
  assert.ok(source.indexOf('TEXT_ROW_INHERITED_WORDS[i]', copyStart) > copyStart, 'copy loop iterates TEXT_ROW_INHERITED_WORDS');
  const loopStart = source.indexOf('const TEXT_ROW_INHERITED_WORDS = Object.freeze([');
  const loopEnd = source.indexOf('])', loopStart);
  assert.ok(loopStart > 0 && loopEnd > loopStart && loopEnd < copyStart, 'copy allow-list present');
  const copyList = source.slice(loopStart, loopEnd);
  assert.equal(/indent/i.test(copyList), false, 'anonymous row copy list carries no text-indent word');
});

test('M464 negative: changing the measured run width changes the result immediately', () => {
  const engine = createLayoutEngine({});
  const wideText = text('FRUIT NINJA');
  const wideRoot = el(
    { display: 'block', width: FN_TEXT_WIDTH, fontSize: 11, textAlign: 'center', letterSpacing: FN_INDENT },
    [wideText],
  );
  const wide = engine.layoutTree(wideRoot, {
    getStyleRecord,
    viewport: { width: 880, height: 200 },
    measureTextRun: fixedMeasure(130),
  });
  const wideBox = wide.nodes.get(wideText);
  assert.ok(wideBox, 'wide text box present');
  assert.equal(wideBox.lines.length, 2, 'a 130px run overflows the 117.851 container and wraps');

  const fitText = text('FRUIT NINJA');
  const fitRoot = el(
    { display: 'block', width: FN_TEXT_WIDTH, fontSize: 11, textAlign: 'center', letterSpacing: FN_INDENT },
    [fitText],
  );
  const fit = engine.layoutTree(fitRoot, {
    getStyleRecord,
    viewport: { width: 880, height: 200 },
    measureTextRun: fixedMeasure(FN_TEXT_WIDTH),
  });
  const fitBox = fit.nodes.get(fitText);
  assert.ok(fitBox, 'fit text box present');
  assert.equal(fitBox.lines.length, 1, '117.851 run fits on one line again');
});
