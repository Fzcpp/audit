// M240 BoxExtras Wave C (kernel migration): StyleRecord v2 side rows come from
// the kernel's computed box + UST1 side tables instead of the retired JS
// `boxExtras` record / `_lookupSideEntry`.
//
// Kernel-equivalent contract verified here:
// - getComputedBox carries every representable box field (objectFit/objectPosition,
//   clipPath, filter, backdropFilter, fontVariantNumeric/fontStyle/whiteSpace/
//   wordBreak/overflowWrap, textStroke, textFillColor, transformOrigin,
//   backgroundClip 'text', boxShadow/textShadow, backgroundLayers); the
//   structured animations/transitions live on getAnimationStyle (the legacy
//   `animation`/`transition` verbatim shorthand strings have no kernel carrier);
// - `relevant` is false for an undeclared element and true when any box field
//   is effective;
// - the v2 row refs and decoded side rows carry the same values (clip shape,
//   filters, transform origin, images object-fit, textExtras, shadows,
//   backgroundLayers clip, animations entries);
// - a declared transform exposes the CSS default center origin.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  STYLE_V2_SIDE_REF,
  STYLE_V2_UNIT,
  STYLE_V2_ENUM,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_REF_WORD,
  SIDE_V2_BG_CLIP,
  SIDE_V2_CLIP_KIND,
  SIDE_V2_FONT_STYLE,
  SIDE_V2_OBJECT_FIT,
  SIDE_V2_OVERFLOW_WRAP,
  SIDE_V2_WORD_BREAK,
} from '../../src/air-contracts/style-side-tables-core.mjs';

const VP = { width: 400, height: 300 };

// The v2 emitter serializes length values through the bound value core
// adapter (parseLength, no JS fallback after VALCUT); bind the real dist
// core like app boot does.
const CORE_V5_INSTANCE = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
});
const PRIOR_VALUE_CORE_PROVIDER = getValueCoreAdapterProvider();

before(() => {
  setValueCoreAdapterProvider(VALUE_CORE_ADAPTER);
});

after(() => {
  setValueCoreAdapterProvider(PRIOR_VALUE_CORE_PROVIDER ?? null);
});

const RICH_DECLS = {
  width: '120px',
  height: '60px',
  'object-fit': 'contain',
  'object-position': '25% 75%',
  'clip-path': 'polygon(0 0, 100% 0, 0 100%)',
  filter: 'blur(2px)',
  'backdrop-filter': 'blur(3px)',
  'font-variant-numeric': 'tabular-nums slashed-zero',
  'font-style': 'italic',
  'white-space': 'break-spaces',
  'word-break': 'keep-all',
  'overflow-wrap': 'anywhere',
  '-webkit-text-stroke': '2px rgb(1, 2, 3)',
  '-webkit-text-fill-color': 'rgb(9, 8, 7)',
  'background-image': 'linear-gradient(rgb(255, 0, 0), rgb(0, 0, 255))',
  'background-clip': 'text',
  'box-shadow': '1px 2px 3px rgb(0, 0, 0)',
  'text-shadow': '1px 1px 2px rgb(255, 0, 0)',
  animation: 'fade 1s',
  transition: 'opacity .2s',
  transform: 'rotate(10deg)',
  'transform-origin': '10px 20px',
};

function setup() {
  const harness = createKernelTestHarness([
    { selector: '.rich', declarations: RICH_DECLS },
    { selector: '.plain', declarations: { width: '40px', height: '30px' } },
    { selector: '.shifted', declarations: { transform: 'rotate(10deg)' } },
  ]);
  const rich = { nodeId: 1, nodeType: 1, tagName: 'DIV', parentNode: null, childNodes: [], textContent: '', className: 'rich', attributes: {}, style: {}, flags: 0 };
  const plain = { nodeId: 2, nodeType: 1, tagName: 'DIV', parentNode: null, childNodes: [], textContent: '', className: 'plain', attributes: {}, style: {}, flags: 0 };
  const shifted = { nodeId: 3, nodeType: 1, tagName: 'DIV', parentNode: null, childNodes: [], textContent: '', className: 'shifted', attributes: {}, style: {}, flags: 0 };
  const root = { nodeId: 999, nodeType: 9, tagName: '#DOCUMENT', parentNode: null, childNodes: [], textContent: '', className: '', attributes: {}, style: {}, flags: 0 };
  for (const child of [rich, plain, shifted]) {
    child.parentNode = root;
    root.childNodes.push(child);
  }
  const res = harness.resolveTree(root, { viewport: VP });
  assert.equal(res.nodeErrors.length, 0);
  return { harness, res, rich, plain, shifted };
}

function kernelTables(harness) {
  return harness.getStyleRecordV2SideTables();
}

function sideRowOf(words, tables, kind) {
  const ref = words[SIDE_TABLE_REF_WORD[kind]] >>> 0;
  if (ref === 0) return null;
  return tables[kind][ref - 1];
}

test('M240 computed box carries every migrated box field; irrelevant elements stay default', () => {
  const { harness, rich, plain, shifted } = setup();
  try {
    const box = harness.getComputedBox(rich);
    assert.equal(box.relevant, true);
    assert.equal(box.objectFit, 'contain');
    assert.equal(box.objectPosition, '25% 75%');
    assert.equal(box.clipPath.type, 'polygon');
    assert.deepEqual(box.filter, [{ type: 'blur', value: 2 }]);
    assert.deepEqual(box.backdropFilter, [{ type: 'blur', value: 3 }]);
    assert.deepEqual(box.fontVariantNumeric, ['tabular-nums', 'slashed-zero']);
    assert.equal(box.fontStyle, 'italic');
    assert.equal(box.whiteSpace, 'break-spaces');
    assert.equal(box.wordBreak, 'keep-all');
    assert.equal(box.overflowWrap, 'anywhere');
    assert.equal(box.backgroundClip, 'text');
    assert.equal(box.textFillColor.length, 4);
    assert.deepEqual(box.transformOrigin, { x: '10px', y: '20px', z: null });
    assert.equal(box.textStroke.width, 2);
    assert.equal(box.boxShadow.length, 1);
    assert.equal(box.textShadow.length, 1);
    assert.equal(box.backgroundLayers.length, 1);
    // Structured animation/transition entries replace the legacy verbatim strings.
    const anim = harness.getAnimationStyle(rich);
    assert.equal(anim.animations.name, 'fade');
    assert.equal(anim.animations.duration, 1);
    assert.equal(anim.transitions.property, 'opacity');
    assert.ok(Math.abs(anim.transitions.duration - 0.2) < 1e-6);
    // Irrelevant entries stay default.
    const plainBox = harness.getComputedBox(plain);
    assert.equal(plainBox.relevant, false);
    assert.equal(plainBox.objectFit, 'fill');
    assert.equal(plainBox.clipPath, null);
    assert.equal(plainBox.transformOrigin, null);
    // A declared transform exposes the CSS default center origin without a longhand.
    assert.equal(harness.getComputedBox(shifted).relevant, true);
    assert.deepEqual(harness.getComputedBox(shifted).transformOrigin, { x: '50%', y: '50%', z: null });
  } finally {
    harness.dispose();
  }
});

test('M240 kernel v2 rows decode the same side-table values as the computed box', () => {
  const { harness, res, rich } = setup();
  try {
    const words = harness.getStyleRecordV2(rich);
    assert.ok(words instanceof Uint32Array, 'kernel emitted v2 words');
    const tables = kernelTables(harness);
    const clipRow = sideRowOf(words, tables, 'clipShapes');
    const filterRow = sideRowOf(words, tables, 'filters');
    const backdropRow = sideRowOf(words, tables, 'backdropFilters');
    const transformRow = sideRowOf(words, tables, 'transforms');
    const imagesRow = sideRowOf(words, tables, 'images');
    const textExtrasRow = sideRowOf(words, tables, 'textExtras');
    const shadowRow = sideRowOf(words, tables, 'shadows');
    const bgLayersRow = sideRowOf(words, tables, 'backgroundLayers');
    const animationsRow = sideRowOf(words, tables, 'animations');

    assert.equal(words[SIDE_TABLE_REF_WORD.clipShapes] >>> 0, words[STYLE_V2_SIDE_REF.clipShapeId] >>> 0);
    assert.notEqual(clipRow, null);
    assert.equal(clipRow.kind, SIDE_V2_CLIP_KIND.polygon);
    assert.equal(filterRow.steps[0].value, 2);
    assert.equal(backdropRow.steps[0].value, 3);
    assert.equal(transformRow.originX.value, 10);
    assert.equal(transformRow.originX.unit, STYLE_V2_UNIT.px);
    assert.equal(transformRow.originY.value, 20);
    assert.equal(transformRow.originY.unit, STYLE_V2_UNIT.px);
    assert.equal(imagesRow.objectFit, SIDE_V2_OBJECT_FIT.contain);
    assert.equal(imagesRow.objectPositionX.value, 25);
    assert.equal(imagesRow.objectPositionX.unit, STYLE_V2_UNIT.percent);
    assert.equal(imagesRow.objectPositionY.value, 75);
    assert.equal(textExtrasRow.fontStyle, SIDE_V2_FONT_STYLE.italic);
    assert.equal(textExtrasRow.whiteSpace, STYLE_V2_ENUM.whiteSpace['break-spaces']);
    assert.equal(textExtrasRow.wordBreak, SIDE_V2_WORD_BREAK.keepAll);
    assert.equal(textExtrasRow.overflowWrap, SIDE_V2_OVERFLOW_WRAP.anywhere);
    assert.equal(textExtrasRow.hasTextStroke, true);
    assert.equal(textExtrasRow.textStrokeWidth, 2);
    assert.equal(textExtrasRow.hasTextFillColor, true);
    assert.equal(shadowRow.target, 3, 'combined box+text shadow row');
    const bgLayer = bgLayersRow.layers[0];
    assert.equal(bgLayer.clip, SIDE_V2_BG_CLIP.text, 'background-clip:text rides the per-layer clip code');
    assert.ok(animationsRow.entries.length >= 2, 'animation + transition entries');
    // The computed box mirrors the same row values.
    const box = harness.getComputedBox(rich);
    assert.equal(box.clipPath.type, 'polygon');
    assert.equal(res.stylesV2.get(rich)[STYLE_V2_SIDE_REF.clipShapeId] >>> 0, words[SIDE_TABLE_REF_WORD.clipShapes] >>> 0);
  } finally {
    harness.dispose();
  }
});

test('M240 default transform origin and typed text extras decode from the kernel row', () => {
  const { harness, res, shifted, plain } = setup();
  try {
    const shiftedWords = harness.getStyleRecordV2(shifted);
    const tables = kernelTables(harness);
    const transformRow = sideRowOf(shiftedWords, tables, 'transforms');
    assert.equal(transformRow.originX.value, 50);
    assert.equal(transformRow.originX.unit, STYLE_V2_UNIT.percent);
    assert.equal(transformRow.originY.value, 50);
    assert.equal(transformRow.originY.unit, STYLE_V2_UNIT.percent);
    // A declared transform keeps the textExtras row with the default typography values.
    const textExtrasRow = sideRowOf(shiftedWords, tables, 'textExtras');
    assert.ok(textExtrasRow, 'declared transform keeps the default textExtras row');
    assert.equal(textExtrasRow.fontStyle, SIDE_V2_FONT_STYLE.normal);
    assert.equal(textExtrasRow.fontFamilyId, 0);
    assert.equal(harness.getComputedBox(shifted).fontStyle, 'normal');
    // A node without any box-extras declaration emits no textExtras row.
    const plainWords = harness.getStyleRecordV2(plain);
    assert.equal(sideRowOf(plainWords, tables, 'textExtras'), null, 'irrelevant box channel and no fontFamily -> no textExtras row');
    assert.equal(harness.getComputedBox(plain).relevant, false);
    assert.equal(res.stylesV2.get(plain)[SIDE_TABLE_REF_WORD.textExtras] >>> 0, 0);
  } finally {
    harness.dispose();
  }
});
