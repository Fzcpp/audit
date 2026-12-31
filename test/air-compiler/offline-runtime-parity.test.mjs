/**
 * M1452: parity gate between offline CSS precompile (extractRulesFromPage ->
 * rule-adapter -> precompiled-rules encode/decode) and runtime
 * compileCssTextsToRules. Both pipelines receive the same stylesheets; every
 * element's resolved StyleRecord must match byte-for-byte across multiple
 * viewports, with explicit assertions for cascade/specificity ties,
 * !important, modern CSS Color 4 precision, compound selectors and @media.
 *
 * Pure Node test (no browser): CSSOM is a faithful fake document, CSS text is
 * generated from the same structured stylesheet spec.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';


import { matchesMedia } from '../../src/air-style/media-query.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';

const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({
  exports: valueCoreInstance.exports,
  memory: valueCoreInstance.exports.memory,
});
const priorValueCoreProvider = getValueCoreAdapterProvider();
test.before(() => {
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});
const parseColor = (text, options) => valueCoreAdapter.parseColor(text, options);

const STYLE_U32 = {
  COLOR_R: STYLE_V2_PAINT_WORD.COLOR_R,
  BG_COLOR_R: STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R,
  BORDER_COLOR_R: STYLE_V2_PAINT_WORD.BORDER_COLOR_R,
  OPACITY: STYLE_V2_WORD.OPACITY_VALUE,
  LETTER_SPACING: STYLE_V2_PAINT_WORD.LETTER_SPACING,
  WIDTH_V: STYLE_V2_WORD.WIDTH_VALUE,
  HEIGHT_V: STYLE_V2_WORD.HEIGHT_VALUE,
  FONT_WEIGHT: STYLE_V2_PAINT_WORD.FONT_WEIGHT,
  Z_INDEX: 'zIndex',
};
const readV2 = (rec, slot) => {
  if (slot === 'zIndex') return rec[STYLE_V2_WORD.Z_INDEX_VALUE] | 0;
  return readV2F32(rec, slot);
};
import { extractRulesFromPage } from '../../tools/air-compiler/css-extract.mjs';
import {
  adaptExtractorResult,
  isKnownSelectorSkipReason,
} from '../../tools/air-compiler/rule-adapter.mjs';
import {
  decodePrecompiledRules,
  encodePrecompiledRules,
} from '../../tools/air-compiler/precompiled-rules.mjs';
import { el, doc, textNode } from '../air-style/helpers.mjs';
import { compileCssTextsToRules } from './css-text-test-helper.mjs';

// ---- stylesheet spec -> both CSS text and fake CSSOM -----------------------

function serializeDeclarations(declarations) {
  return declarations.map(([prop, value, priority]) => (
    `${prop}: ${value}${priority === 'important' ? ' !important' : ''};`
  )).join(' ');
}

function serializeRules(rules, indent = '') {
  const lines = [];
  for (const rule of rules) {
    if (rule.media) {
      lines.push(`${indent}@media ${rule.media} {`);
      lines.push(serializeRules(rule.rules, `${indent}  `));
      lines.push(`${indent}}`);
    } else {
      lines.push(`${indent}${rule.selector} { ${serializeDeclarations(rule.declarations)} }`);
    }
  }
  return lines.join('\n');
}

function makeCssomStyle(declarations) {
  const props = declarations.map(([prop]) => prop);
  const values = new Map(declarations.map(([prop, value]) => [prop, value]));
  const priorities = new Map(declarations.map(([prop, , priority]) => [prop, priority === 'important' ? 'important' : '']));
  const style = {
    length: props.length,
    item(i) {
      return props[i] === undefined ? '' : props[i];
    },
    getPropertyValue(prop) {
      return values.has(prop) ? values.get(prop) : '';
    },
    getPropertyPriority(prop) {
      return priorities.get(prop) || '';
    },
  };
  for (let i = 0; i < props.length; i += 1) style[i] = props[i];
  return style;
}

function cssomRules(rules) {
  return rules.map((rule) => {
    if (rule.media) {
      return { type: 4, media: { mediaText: rule.media }, cssRules: cssomRules(rule.rules) };
    }
    return {
      type: 1,
      selectorText: rule.selector,
      style: makeCssomStyle(rule.declarations),
      cssText: `${rule.selector} {}`,
    };
  });
}

function sheetsToCssTexts(sheets) {
  return sheets.map((sheet) => serializeRules(sheet.rules));
}

function sheetsToDocument(sheets) {
  return { styleSheets: sheets.map((sheet) => ({ cssRules: cssomRules(sheet.rules) })) };
}

async function extractOffline(sheets) {
  const doc = sheetsToDocument(sheets);
  return extractRulesFromPage(async (fn, arg) => fn({ ...arg, documentOverride: doc }));
}

// ---- corpus ---------------------------------------------------------------

function standardSheets() {
  return [
    {
      name: 'base.css',
      rules: [
        // Cascade order / specificity / !important on .card color.
        {
          selector: '.panel > .card',
          declarations: [
            ['color', '#101010'],
            ['background-color', 'lab(50% 10 10)'],
            ['border-color', 'hsl(120, 100%, 25%)'],
          ],
        },
        { selector: '.app .card', declarations: [['color', '#202020']] },
        { selector: '#target.card.box', declarations: [['color', '#303030']] },
        { selector: '.card', declarations: [['color', '#404040', 'important']] },
        { selector: 'div.card', declarations: [['color', '#505050', 'important']] },
        { selector: '#target.card.box', declarations: [['color', '#606060']] },
        // :is() max specificity vs :where() zero specificity vs .class.
        { selector: ':is(.zhost, #target)', declarations: [['z-index', '2']] },
        { selector: '.zhost', declarations: [['z-index', '1']] },
        { selector: ':where(#target, .zhost)', declarations: [['z-index', '3']] },
        // Attribute selector operators + case-insensitive flag.
        { selector: '[data-kind="abc" i]', declarations: [['opacity', '0.4']] },
        { selector: '[data-x~="bar"]', declarations: [['letter-spacing', '1.5px']] },
        { selector: '[data-x^="foo"]', declarations: [['width', '12px']] },
        { selector: '[data-x$="bar"]', declarations: [['height', '34px']] },
        { selector: '[data-x*="o b"]', declarations: [['background-color', 'rgb(10, 11, 12)']] },
        // color-mix() parsed by runtime values.parseColor from raw text.
        { selector: '.note', declarations: [['color', 'color-mix(in srgb, red 50%, blue)']] },
        // Structural + relational pseudos.
        { selector: 'p:nth-of-type(odd)', declarations: [['font-weight', '700']] },
        { selector: '.card:has(> .note)', declarations: [['opacity', '0.85']] },
        { selector: '.badge:last-child', declarations: [['z-index', '4']] },
        { selector: '.list :first-child', declarations: [['letter-spacing', '2px']] },
        { selector: '.panel .badge', declarations: [['color', 'oklch(0.5 0.2 180)']] },
        { selector: '.item:not(.disabled)', declarations: [['opacity', '0.9']] },
        { selector: '.item.disabled', declarations: [['opacity', '0.25']] },
        { selector: '.item.disabled + .list', declarations: [['opacity', '0.3']] },
        { selector: '.item.disabled ~ .btn', declarations: [['opacity', '0.8']] },
        { selector: '.btn:hover', declarations: [['z-index', '7']] },
        { selector: 'button.btn:disabled', declarations: [['z-index', '8']] },
        { selector: '.list li', declarations: [['z-index', '10']] },
        { selector: 'li:nth-child(2n of .item)', declarations: [['z-index', '20']] },
        { selector: '[data-lang|="en"]', declarations: [['opacity', '0.7']] },
        // Media queries: compound and nested.
        { selector: '.media-box', declarations: [['color', '#123456']] },
        {
          media: '(min-width: 600px) and (max-width: 900px)',
          rules: [
            { selector: '.media-box', declarations: [['color', '#abcdef']] },
          ],
        },
        {
          media: '(min-width: 600px)',
          rules: [{
            media: '(max-width: 900px)',
            rules: [
              { selector: '.media-box', declarations: [['opacity', '0.6']] },
            ],
          }],
        },
        // Cross-stylesheet tie: later sheet wins at equal specificity.
        { selector: '.cross-sheet', declarations: [['color', '#111111']] },
      ],
    },
    {
      name: 'override.css',
      rules: [
        { selector: '.cross-sheet', declarations: [['color', '#222222']] },
        {
          media: 'screen and (min-width: 600px)',
          rules: [
            { selector: '.cross-sheet', declarations: [['color', '#333333']] },
          ],
        },
      ],
    },
  ];
}

function unsupportedSheets() {
  return [{
    name: 'unsupported.css',
    rules: [
      { selector: '.ok', declarations: [['color', '#010203']] },
      { selector: ':lang(en)', declarations: [['color', 'red']] },
      { selector: ':dir(ltr)', declarations: [['color', 'green']] },
      { selector: '.a:link', declarations: [['color', 'orange']] },
      { selector: '[svg|href]', declarations: [['color', 'purple']] },
      { selector: '.ok, :lang(en)', declarations: [['opacity', '0.5']] },
    ],
  }];
}

// ---- element tree ----------------------------------------------------------

function buildScenario() {
  const cardNote = el('p', {
    className: 'note zhost',
    attributes: { 'data-x': 'foo bar', 'data-kind': 'ABC' },
  });
  const badge = el('span', { className: 'badge' });
  const card = el('div', {
    id: 'target',
    className: 'box card',
    children: [cardNote, badge],
  });
  const disabledItem = el('div', { className: 'item disabled' });
  const listItems = [
    el('li', { className: 'item' }),
    el('li', { className: 'item' }),
    el('li', { className: 'item' }),
  ];
  const list = el('ul', { className: 'list', children: listItems });
  const hoverBtn = el('button', { className: 'btn' });
  const disabledBtn = el('button', { className: 'btn', disabled: true });
  const cross = el('div', { className: 'cross-sheet', attributes: { 'data-lang': 'en-US' } });
  const mediaBox = el('div', { className: 'media-box' });
  const panel = el('section', {
    className: 'panel',
    children: [card, disabledItem, list, hoverBtn, disabledBtn, cross, mediaBox],
  });
  const app = el('div', { id: 'app', className: 'app', children: [panel] });
  const root = doc([app]);
  return {
    root,
    nodes: {
      app,
      panel,
      card,
      note: cardNote,
      badge,
      disabledItem,
      list,
      listItems,
      hoverBtn,
      disabledBtn,
      cross,
      mediaBox,
    },
    pseudoStates: new Map([[hoverBtn, ['hover']]]),
  };
}

function unsupportedScenario() {
  const ok = el('div', { className: 'ok' });
  const a = el('a', { className: 'a', attributes: { href: '#' } });
  const root = doc([el('div', { className: 'wrap', children: [ok, a] })]);
  return { root, nodes: { ok, a }, pseudoStates: new Map() };
}

// ---- resolution + comparison helpers --------------------------------------

function isElement(node) {
  return node && typeof node === 'object'
    && typeof node.tagName === 'string'
    && node.tagName.length > 0
    && node.tagName[0] !== '#';
}

function collectElements(root) {
  const out = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (isElement(node)) out.push(node);
    const kids = Array.isArray(node.childNodes) ? node.childNodes : [];
    for (const child of kids) walk(child);
  };
  walk(root);
  return out;
}

function resolveAll(rules, scenario, viewport) {
  const resolver = createKernelTestHarness(rules);
  const result = resolver.resolveTree(scenario.root, {
    viewport,
    pseudoStates: scenario.pseudoStates,
  });
  return { resolver, result };
}

function assertRecordsMatch(rulesA, rulesB, viewport, label) {
  const scenarioA = buildScenario();
  const scenarioB = buildScenario();
  const resA = resolveAll(rulesA, scenarioA, viewport);
  const resB = resolveAll(rulesB, scenarioB, viewport);
  try {
    const elementsA = collectElements(scenarioA.root);
    const elementsB = collectElements(scenarioB.root);
    assert.equal(elementsA.length, elementsB.length, `${label}: element count`);
    for (let i = 0; i < elementsA.length; i += 1) {
      const recA = resA.resolver.getStyleRecordV2(elementsA[i]);
      const recB = resB.resolver.getStyleRecordV2(elementsB[i]);
      assert.ok(recA, `${label}: missing runtime record for element ${i}`);
      assert.ok(recB, `${label}: missing precompiled record for element ${i}`);
      assert.deepEqual(
        Array.from(recA),
        Array.from(recB),
        `${label}: StyleRecord mismatch at element ${i} (${elementsA[i].tagName}.${elementsA[i].className})`,
      );
    }
  } finally {
    resA.resolver.dispose();
    resB.resolver.dispose();
  }
  return resB;
}

function readColor(rec, base) {
  return [0, 1, 2, 3].map((offset) => readV2(rec, base + offset));
}

function assertColorMatchesParse(actual, sourceText, label) {
  const expected = parseColor(sourceText);
  assert.ok(expected, `${label}: parseColor failed for ${sourceText}`);
  const channels = [expected.r, expected.g, expected.b, expected.a === undefined ? 1 : expected.a];
  for (let i = 0; i < 4; i += 1) {
    assert.ok(
      Math.abs(actual[i] - channels[i]) < 1e-6,
      `${label}: channel ${i} ${actual[i]} vs parseColor ${channels[i]} for ${sourceText}`,
    );
  }
}

function quantizationDelta(actual, expected) {
  let max = 0;
  for (let i = 0; i < 3; i += 1) {
    const key = ['r', 'g', 'b'][i];
    const quantized = Math.round(expected[key] * 255) / 255;
    max = Math.max(max, Math.abs(actual[i] - quantized));
  }
  return max;
}

// ---- tests ----------------------------------------------------------------

test('m1452 standard corpus: offline precompile matches runtime compileCssTextsToRules rule-by-rule', async () => {
  const sheets = standardSheets();
  const cssTexts = sheetsToCssTexts(sheets);
  const runtimeCompiled = compileCssTextsToRules(cssTexts);
  assert.equal(runtimeCompiled.stats.skippedRules, 0);
  assert.equal(runtimeCompiled.stats.skippedSelectors.length, 0);

  const extracted = await extractOffline(sheets);
  assert.equal(extracted.stats.parseErrors, 0);
  assert.equal(extracted.stats.droppedUnsupportedMedia, 0);
  const adapted = adaptExtractorResult(extracted);
  assert.equal(adapted.skipped.length, 0, 'standard corpus must skip zero rules');
  assert.equal(adapted.diagnostics.length, 0, 'standard corpus must record zero diagnostics');
  assert.equal(adapted.stats.mappedSelectorAstCount, adapted.rules.length);
  assert.equal(adapted.stats.fallbackSelectorParseCount, 0, 'no runtime selector string parse in adapter');
  assert.equal(adapted.stats.rewrittenColorCount, 0);
  assert.ok(adapted.stats.colorFunctionPassthroughCount >= 4);

  // Rule-by-rule parity: counts, order, declarations, selector AST.
  assert.equal(adapted.rules.length, runtimeCompiled.rules.length);
  assert.deepEqual(
    adapted.rules.map((rule) => rule.order),
    runtimeCompiled.rules.map((rule) => rule.order),
  );
  for (let i = 0; i < adapted.rules.length; i += 1) {
    const offlineRule = adapted.rules[i];
    const runtimeRule = runtimeCompiled.rules[i];
    const stripImportant = (value) => value.replace(/\s*!\s*important\s*$/i, '').trim();
    assert.deepEqual(
      offlineRule.declarations.map((decl) => ({
        prop: decl.prop,
        value: stripImportant(decl.value),
        important: decl.important,
      })),
      runtimeRule.declarations.map((decl) => ({
        prop: decl.prop,
        value: decl.value,
        important: decl.important,
      })),
      `declaration parity mismatch at rule ${i} (${offlineRule.selectorKey})`,
    );
    // Direct mapping must reproduce exactly what the runtime parser produces
    // from the canonical selector key.
    assert.deepEqual(
      offlineRule.selector,
      parseSelectorList(offlineRule.selectorKey),
      `selector AST parity mismatch at rule ${i} (${offlineRule.selectorKey})`,
    );
    for (const viewport of [{ width: 800, height: 600 }, { width: 500, height: 600 }]) {
      assert.equal(
        matchesMedia(offlineRule.media, viewport),
        matchesMedia(runtimeRule.media, viewport),
        `media parity mismatch at rule ${i} (${offlineRule.selectorKey})`,
      );
    }
  }

  // Encode -> decode precompiled table, then compare resolved StyleRecords
  // across viewports.
  const table = {
    version: 1,
    rules: adapted.rules,
    diagnostics: adapted.diagnostics,
  };
  const bytes = encodePrecompiledRules(table);
  const decoded = decodePrecompiledRules(bytes);
  assert.deepEqual(decoded.rules, adapted.rules);
  for (const rule of decoded.rules) {
    assert.equal(typeof rule.selector, 'object');
    assert.equal(Array.isArray(rule.selector.selectors), true);
  }
  const viewports = [
    { width: 800, height: 600 },
    { width: 500, height: 600 },
    { width: 1000, height: 600 },
  ];
  for (const viewport of viewports) {
    assertRecordsMatch(
      runtimeCompiled.rules,
      decoded.rules,
      viewport,
      `viewport ${viewport.width}x${viewport.height}`,
    );
  }
});

test('m1452 modern colors keep full parseColor precision (no 8-bit quantization) and match across pipelines', async () => {
  const sheets = standardSheets();
  const runtimeCompiled = compileCssTextsToRules(sheetsToCssTexts(sheets));
  const adapted = adaptExtractorResult(await extractOffline(sheets));
  const decoded = decodePrecompiledRules(encodePrecompiledRules({
    version: 1,
    rules: adapted.rules,
    diagnostics: adapted.diagnostics,
  }));
  const scenario = buildScenario();
  const { resolver } = resolveAll(decoded.rules, scenario, { width: 800, height: 600 });
  const rec = (node) => resolver.getStyleRecordV2(node);

  const cardColor = readColor(rec(scenario.nodes.card), STYLE_U32.COLOR_R);
  for (let i = 0; i < 3; i += 1) {
    assert.ok(Math.abs(cardColor[i] - 0x50 / 255) < 1e-6, `card important color channel ${i}=${cardColor[i]}`);
  }
  assert.equal(cardColor[3], 1);

  const cardBg = readColor(rec(scenario.nodes.card), STYLE_U32.BG_COLOR_R);
  assertColorMatchesParse(cardBg, 'lab(50% 10 10)', 'lab background');
  assert.ok(
    quantizationDelta(cardBg, parseColor('lab(50% 10 10)')) > 1e-4,
    'lab color must differ from 8-bit quantized rgb() rewrite',
  );

  const cardBorder = readColor(rec(scenario.nodes.card), STYLE_U32.BORDER_COLOR_R);
  assertColorMatchesParse(cardBorder, 'hsl(120, 100%, 25%)', 'hsl border');
  assert.ok(Math.abs(cardBorder[1] - 128 / 255) > 1e-4, 'hsl green must not be 8-bit 128/255');
  assert.ok(Math.abs(cardBorder[1] - 0.5) < 1e-6);

  const badgeColor = readColor(rec(scenario.nodes.badge), STYLE_U32.COLOR_R);
  assertColorMatchesParse(badgeColor, 'oklch(0.5 0.2 180)', 'oklch badge');
  assert.ok(
    quantizationDelta(badgeColor, parseColor('oklch(0.5 0.2 180)')) > 1e-4,
    'oklch color must differ from 8-bit quantized rewrite',
  );

  const noteColor = readColor(rec(scenario.nodes.note), STYLE_U32.COLOR_R);
  const mix = parseColor('color-mix(in srgb, red 50%, blue)');
  assertColorMatchesParse(noteColor, 'color-mix(in srgb, red 50%, blue)', 'color-mix note');
  assert.ok(Math.abs(noteColor[0] - 0.5) < 1e-6, 'color-mix red channel 0.5');
  assert.ok(Math.abs(noteColor[2] - 0.5) < 1e-6, 'color-mix blue channel 0.5');
  assert.ok(quantizationDelta(noteColor, mix) > 1e-4, 'color-mix must differ from 8-bit rewrite');

  // .note background-color from [data-x*="o b"] = rgb(10, 11, 12).
  const noteBg = readColor(rec(scenario.nodes.note), STYLE_U32.BG_COLOR_R);
  assert.ok(Math.abs(noteBg[0] - 10 / 255) < 1e-6);
  assert.ok(Math.abs(noteBg[1] - 11 / 255) < 1e-6);
  assert.ok(Math.abs(noteBg[2] - 12 / 255) < 1e-6);
});

test('m1452 standard corpus: explicit cascade, specificity, selector and media expectations', async () => {
  const sheets = standardSheets();
  const runtimeCompiled = compileCssTextsToRules(sheetsToCssTexts(sheets));
  const adapted = adaptExtractorResult(await extractOffline(sheets));
  const decoded = decodePrecompiledRules(encodePrecompiledRules({
    version: 1,
    rules: adapted.rules,
    diagnostics: adapted.diagnostics,
  }));

  // Viewport 800x600: media queries in range, hover button pseudo state.
  const scenario = buildScenario();
  const { resolver } = resolveAll(decoded.rules, scenario, { width: 800, height: 600 });
  const rec = (node) => resolver.getStyleRecordV2(node);
  const note = rec(scenario.nodes.note);
  assert.equal(readV2(note, STYLE_U32.Z_INDEX), 2, ':is() max specificity must beat .zhost and :where()');
  assert.ok(Math.abs(readV2(note, STYLE_U32.OPACITY) - 0.4) < 1e-6);
  assert.ok(Math.abs(readV2(note, STYLE_U32.LETTER_SPACING) - 1.5) < 1e-6);
  assert.ok(Math.abs(readV2(note, STYLE_U32.WIDTH_V) - 12) < 1e-6);
  assert.ok(Math.abs(readV2(note, STYLE_U32.HEIGHT_V) - 34) < 1e-6);
  assert.ok(Math.abs(readV2(note, STYLE_U32.FONT_WEIGHT) - 700) < 1e-6);

  const card = rec(scenario.nodes.card);
  assert.ok(Math.abs(readV2(card, STYLE_U32.OPACITY) - 0.85) < 1e-6, ':has(> .note)');
  assert.equal(readV2(rec(scenario.nodes.badge), STYLE_U32.Z_INDEX), 4, ':last-child');

  assert.equal(readV2(rec(scenario.nodes.disabledItem), STYLE_U32.Z_INDEX), 0);
  assert.ok(Math.abs(readV2(rec(scenario.nodes.disabledItem), STYLE_U32.OPACITY) - 0.25) < 1e-6);
  assert.ok(Math.abs(readV2(rec(scenario.nodes.list), STYLE_U32.OPACITY) - 0.3) < 1e-6, '+ sibling combinator');
  assert.equal(readV2(rec(scenario.nodes.listItems[0]), STYLE_U32.Z_INDEX), 10);
  assert.equal(readV2(rec(scenario.nodes.listItems[1]), STYLE_U32.Z_INDEX), 20, 'nth-child(2n of .item)');
  assert.equal(readV2(rec(scenario.nodes.listItems[2]), STYLE_U32.Z_INDEX), 10);
  for (const li of scenario.nodes.listItems) {
    assert.ok(Math.abs(readV2(rec(li), STYLE_U32.OPACITY) - 0.9) < 1e-6);
  }
  assert.ok(Math.abs(readV2(rec(scenario.nodes.listItems[0]), STYLE_U32.LETTER_SPACING) - 2) < 1e-6, ':first-child');

  assert.equal(readV2(rec(scenario.nodes.hoverBtn), STYLE_U32.Z_INDEX), 7, ':hover with pseudoStates');
  assert.equal(readV2(rec(scenario.nodes.disabledBtn), STYLE_U32.Z_INDEX), 8, ':disabled attribute');
  assert.ok(Math.abs(readV2(rec(scenario.nodes.hoverBtn), STYLE_U32.OPACITY) - 0.8) < 1e-6, '~ sibling combinator');
  assert.ok(Math.abs(readV2(rec(scenario.nodes.disabledBtn), STYLE_U32.OPACITY) - 0.8) < 1e-6);

  assert.ok(Math.abs(readV2(rec(scenario.nodes.cross), STYLE_U32.OPACITY) - 0.7) < 1e-6, '[data-lang|="en"]');

  const colorAt800 = readColor(rec(scenario.nodes.mediaBox), STYLE_U32.COLOR_R);
  for (let i = 0; i < 3; i += 1) {
    assert.ok(Math.abs(colorAt800[i] - [0xab, 0xcd, 0xef][i] / 255) < 1e-6, `media color@800 ch${i}`);
  }
  assert.ok(Math.abs(readV2(rec(scenario.nodes.mediaBox), STYLE_U32.OPACITY) - 0.6) < 1e-6, 'nested @media');

  const cross800 = readColor(rec(scenario.nodes.cross), STYLE_U32.COLOR_R);
  assert.ok(Math.abs(cross800[0] - 0x33 / 255) < 1e-6, 'sheet2 @media wins at 800');

  // Viewport 500x600: media (min-width: 600px) rules do not apply.
  const scenarioSmall = buildScenario();
  const smallRes = resolveAll(decoded.rules, scenarioSmall, { width: 500, height: 600 }).resolver;
  const mediaSmall = readColor(smallRes.getStyleRecordV2(scenarioSmall.nodes.mediaBox), STYLE_U32.COLOR_R);
  for (let i = 0; i < 3; i += 1) {
    assert.ok(Math.abs(mediaSmall[i] - [0x12, 0x34, 0x56][i] / 255) < 1e-6, `media color@500 ch${i}`);
  }
  assert.ok(Math.abs(readV2(smallRes.getStyleRecordV2(scenarioSmall.nodes.mediaBox), STYLE_U32.OPACITY) - 1) < 1e-6);
  const crossSmall = readColor(smallRes.getStyleRecordV2(scenarioSmall.nodes.cross), STYLE_U32.COLOR_R);
  assert.ok(Math.abs(crossSmall[0] - 0x22 / 255) < 1e-6, 'sheet2 base wins at 500');

  // Viewport 1000x600: min-width matches, max-width 900 does not.
  const scenarioWide = buildScenario();
  const wideRes = resolveAll(decoded.rules, scenarioWide, { width: 1000, height: 600 }).resolver;
  const mediaWide = readColor(wideRes.getStyleRecordV2(scenarioWide.nodes.mediaBox), STYLE_U32.COLOR_R);
  for (let i = 0; i < 3; i += 1) {
    assert.ok(Math.abs(mediaWide[i] - [0x12, 0x34, 0x56][i] / 255) < 1e-6, `media color@1000 ch${i}`);
  }
  assert.ok(Math.abs(readV2(wideRes.getStyleRecordV2(scenarioWide.nodes.mediaBox), STYLE_U32.OPACITY) - 1) < 1e-6);
  const crossWide = readColor(wideRes.getStyleRecordV2(scenarioWide.nodes.cross), STYLE_U32.COLOR_R);
  assert.ok(Math.abs(crossWide[0] - 0x33 / 255) < 1e-6, 'sheet2 screen and (min-width: 600px) wins at 1000');
});

test('m1452 unsupported selectors are never silently dropped: diagnostics match runtime skippedSelectors', async () => {
  const sheets = unsupportedSheets();
  const runtimeCompiled = compileCssTextsToRules(sheetsToCssTexts(sheets));
  const adapted = adaptExtractorResult(await extractOffline(sheets));

  // Runtime browser-like recovery: per-branch validation drops invalid parts.
  assert.equal(runtimeCompiled.stats.skippedSelectors.length, 5);
  assert.equal(runtimeCompiled.stats.skippedRules, 4);
  assert.equal(runtimeCompiled.rules.length, 2);

  // Offline adapter records exactly the same failures.
  assert.equal(adapted.skipped.length, runtimeCompiled.stats.skippedRules);
  assert.equal(adapted.diagnostics.length, runtimeCompiled.stats.skippedSelectors.length);
  assert.equal(adapted.rules.length, runtimeCompiled.rules.length);
  assert.deepEqual(
    adapted.diagnostics.map((diagnostic) => diagnostic.selectorKey),
    [':lang(en)', ':dir(ltr)', '.a:link', '[svg|href]', '.ok, :lang(en)'],
  );
  assert.deepEqual(
    adapted.skipped.map((skip) => skip.selectorKey),
    [':lang(en)', ':dir(ltr)', '.a:link', '[svg|href]'],
  );
  for (const diagnostic of adapted.diagnostics) {
    assert.equal(isKnownSelectorSkipReason(diagnostic.reason), true, `unknown reason: ${diagnostic.reason}`);
  }
  assert.equal(adapted.diagnostics[0].reason, 'unsupported-pseudo-class :lang()');
  assert.equal(adapted.diagnostics[1].reason, 'unsupported-pseudo-class :dir()');
  assert.equal(adapted.diagnostics[2].reason, 'unsupported-pseudo-class :link');
  assert.equal(adapted.diagnostics[3].reason, 'unsupported-attribute-namespace [svg|href]');
  assert.equal(adapted.diagnostics[4].reason, 'unsupported-pseudo-class :lang()');
  assert.equal(adapted.diagnostics[4].branchIndex, 1);
  // The mixed selector list kept its valid `.ok` branch.
  assert.deepEqual(adapted.rules[1].selector, parseSelectorList('.ok'));

  const decoded = decodePrecompiledRules(encodePrecompiledRules({
    version: 1,
    rules: adapted.rules,
    diagnostics: adapted.diagnostics,
  }));
  assert.deepEqual(decoded.diagnostics, adapted.diagnostics);

  // Both pipelines agree on the surviving rules (including the recovered .ok
  // branch) and on the unmatched .a element.
  const viewport = { width: 800, height: 600 };
  const scenarioA = unsupportedScenario();
  const scenarioB = unsupportedScenario();
  const resA = resolveAll(runtimeCompiled.rules, scenarioA, viewport);
  const resB = resolveAll(decoded.rules, scenarioB, viewport);
  const elsA = collectElements(scenarioA.root);
  const elsB = collectElements(scenarioB.root);
  assert.equal(elsA.length, elsB.length);
  for (let i = 0; i < elsA.length; i += 1) {
    const recA = resA.resolver.getStyleRecordV2(elsA[i]);
    const recB = resB.resolver.getStyleRecordV2(elsB[i]);
    assert.deepEqual(
      Array.from(recA),
      Array.from(recB),
      `unsupported corpus StyleRecord mismatch at element ${i}`,
    );
  }
  const okRec = resB.resolver.getStyleRecordV2(scenarioB.nodes.ok);
  const okColor = readColor(okRec, STYLE_U32.COLOR_R);
  assert.ok(Math.abs(okColor[0] - 1 / 255) < 1e-6);
  assert.ok(Math.abs(okColor[1] - 2 / 255) < 1e-6);
  assert.ok(Math.abs(okColor[2] - 3 / 255) < 1e-6);
  assert.ok(Math.abs(readV2(okRec, STYLE_U32.OPACITY) - 0.5) < 1e-6);
});
