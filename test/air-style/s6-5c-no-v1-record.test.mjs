/**
 * M494 (S6-5c/d) JS StyleResolver v1 80-word record removal pins:
 *   - `resolveTree` / `resolveDirty` return `styles: null` (no v1 styles Map
 *     is ever produced) while `stylesV2` / `sideTablesV2` stay populated;
 *   - every resolved element's `stylesV2` row is the 128-word StyleRecord v2
 *     row and `getStyleRecordV2(node)` / `styleOf(node)` return that same row;
 *     text nodes inherit the nearest ancestor element's row through `styleOf`;
 *   - `normalizeStyleRecordV2Only` decodes representative computed styles
 *     (layout, box, paint, typography, opacity, z-index) straight from the
 *     resolver-emitted row + side tables with no v1 record involved;
 *   - `resolveNode` / `resolvePseudo` serve 128-word v2 rows (M340 contract);
 *   - the resolver source no longer calls `createStyleRecord(` anywhere.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { normalizeStyleRecordV2Only } from '../../src/air-runtime/style-record-v2-normalize.mjs';
import { STYLE_RECORD_V2_STRIDE_WORDS, STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { append, doc, el, textNode } from './helpers.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

const RULES = [
  {
    selector: '.card',
    declarations: {
      display: 'flex',
      width: '250px',
      height: '50%',
      'margin-top': '10px',
      padding: '1em 2% 3px 4vw',
      'border-width': '1px 2px 3px 4px',
      'border-style': 'solid',
      'border-color': '#abcdef',
      'border-radius': '12px 8px 6px 4px',
      color: '#112233',
      'background-color': 'rgba(1, 2, 3, 0.25)',
      'font-size': '18px',
      'font-weight': '600',
      'letter-spacing': '1.5px',
      'text-align': 'center',
      'white-space': 'pre-wrap',
      opacity: '0.75',
      'z-index': '7',
    },
  },
  {
    selector: '.pseudo::before',
    declarations: { content: '"x"', color: '#ff0000' },
  },
];

function setup() {
  const resolver = new StyleResolver();
  resolver.setRules(RULES);
  const card = el('div', { className: 'card' });
  const text = textNode('hello');
  append(card, text);
  const pseudo = el('div', { className: 'pseudo' });
  const root = doc([card, pseudo]);
  const res = resolver.resolveTree(root, { viewport: VIEWPORT });
  return { resolver, root, card, text, pseudo, res };
}

test('M494 resolveTree/resolveDirty return styles: null with populated stylesV2', () => {
  const { resolver, root, card, text, pseudo, res } = setup();

  assert.equal(res.styles, null, 'resolveTree produces no v1 styles Map');
  assert.ok(res.stylesV2 instanceof Map, 'stylesV2 is a Map');
  assert.ok(res.stylesV2.size >= 2, 'stylesV2 holds every resolved element');

  const row = res.stylesV2.get(card);
  assert.ok(row instanceof Uint32Array, 'card row is a Uint32Array');
  assert.equal(row.length, STYLE_RECORD_V2_STRIDE_WORDS, 'card row is 128 words');
  assert.ok(res.stylesV2.get(pseudo) instanceof Uint32Array, 'pseudo origin element resolved');
  assert.equal(res.stylesV2.has(text), false, 'text nodes are not entries in stylesV2');
  assert.ok(res.sideTablesV2 && typeof res.sideTablesV2 === 'object', 'sideTablesV2 container present');

  const dirty = resolver.resolveDirty([card], { viewport: VIEWPORT });
  assert.equal(dirty.styles, null, 'resolveDirty produces no v1 styles Map');
  assert.ok(dirty.stylesV2 instanceof Map, 'resolveDirty stylesV2 is a Map');
  assert.ok(dirty.stylesV2.get(card) instanceof Uint32Array, 'dirty card row is a v2 row');
  assert.equal(dirty.stylesV2.get(card).length, STYLE_RECORD_V2_STRIDE_WORDS);
  assert.ok(dirty.sideTablesV2 && typeof dirty.sideTablesV2 === 'object');

  const again = resolver.resolveTree(root, { viewport: VIEWPORT });
  assert.equal(again.styles, null, 'second resolveTree still styles: null');
  assert.ok(again.stylesV2.get(card) instanceof Uint32Array, 'cache-hit resolve still serves v2 rows');
});

test('M494 getStyleRecordV2(node) matches stylesV2.get(node) and styleOf serves v2 rows', () => {
  const { resolver, card, text, res } = setup();
  const row = res.stylesV2.get(card);

  assert.equal(resolver.getStyleRecordV2(card), row, 'getStyleRecordV2 matches stylesV2.get');
  assert.equal(resolver.styleOf(card), row, 'styleOf(element) returns the v2 row');
  assert.equal(resolver.styleOf(text), row, 'styleOf(text node) inherits the ancestor v2 row');
  assert.equal(resolver.getStyleRecordV2Error(card), null, 'no v2 emitter error on a representable node');
  assert.equal(resolver.styleOf(null), null, 'styleOf(non-object) is null');
});

test('M494 normalizeStyleRecordV2Only decodes representative styles from the resolver row', () => {
  const { resolver, card, res } = setup();
  const row = res.stylesV2.get(card);
  const tables = resolver.getStyleRecordV2SideTables();

  const style = normalizeStyleRecordV2Only({ words: row, tables });

  assert.equal(style.display, 4, 'display: flex (legacy DISPLAY.FLEX code)');
  assert.equal(style.fontSize, 18);
  assert.equal(style.fontWeight, 600);
  assert.equal(style.letterSpacing, 1.5);
  assert.equal(style.textAlign, 'center');
  assert.equal(style.whiteSpace, 'pre-wrap');
  assert.equal(style.opacity, 0.75);
  assert.equal(style.zIndex, 7);
  assert.deepEqual(style.borderWidths, [1, 2, 3, 4]);
  assert.deepEqual(style.paddingWidths, [16, 20, 3, 40]);
  assert.deepEqual(style.radius, [12, 8, 6, 4]);
  const closeTo = (actual, expected) => {
    assert.equal(actual.length, expected.length);
    for (let i = 0; i < expected.length; i += 1) {
      assert.ok(Math.abs(actual[i] - expected[i]) < 1e-4, `component ${i}: ${actual[i]} != ${expected[i]}`);
    }
  };
  closeTo(style.color, [0x11 / 255, 0x22 / 255, 0x33 / 255, 1]);
  closeTo(style.bgColor, [1 / 255, 2 / 255, 3 / 255, 0.25]);
  closeTo(style.borderColor, [0xab / 255, 0xcd / 255, 0xef / 255, 1]);
});

test('M494 resolveNode / resolvePseudo serve 128-word v2 rows (M340 contract)', () => {
  const { resolver, card, pseudo } = setup();
  const elementRow = resolver.resolveNode(card, { viewport: VIEWPORT });
  assert.ok(elementRow instanceof Uint32Array, 'resolveNode returns a v2 row');
  assert.equal(elementRow.length, STYLE_RECORD_V2_STRIDE_WORDS);
  assert.equal(elementRow, resolver.getStyleRecordV2(card), 'resolveNode row is the cached entry row');

  const pseudoRow = resolver.resolvePseudo(pseudo, '::before', { viewport: VIEWPORT });
  assert.ok(pseudoRow instanceof Uint32Array, 'resolvePseudo returns a v2 row');
  assert.equal(pseudoRow.length, STYLE_RECORD_V2_STRIDE_WORDS);
  assert.equal(pseudoRow, resolver.getStyleRecordV2(pseudo, '::before'));
});

test('M494 resolver source allocates no v1 StyleRecord', () => {
  const source = readFileSync(resolve(HERE, '../../src/air-style/resolver.mjs'), 'utf8');
  assert.equal(source.includes('createStyleRecord('), false, 'no createStyleRecord( call remains');
  assert.equal(/writeStyle(F32|U32|I32)\(/.test(source), false, 'no v1 slot writers remain');
  assert.equal(source.includes('STYLE_U32.'), false, 'no v1 slot-index table remains');
  assert.ok(source.includes('buildStyleRecordV2FromComputed('), 'v2 emitter stays wired');
  assert.ok(source.includes('entry.computedBag'), 'computed-field bag stays populated');
  assert.equal(source.includes('\r'), false, 'resolver.mjs stays LF');
});

test('M494 row carries the rev1/rev2 schema header the v2 contract requires', () => {
  const { card, res } = setup();
  const row = res.stylesV2.get(card);
  const schemaRev = row[STYLE_V2_WORD.SCHEMA_REV] >>> 0;
  assert.ok(schemaRev === 1 || schemaRev === 2 || schemaRev === 3, `unexpected schemaRev ${schemaRev}`);
  assert.equal((row[STYLE_V2_WORD.DISPLAY] >>> 0) !== 0, true, 'display word populated');
  assert.equal((row[STYLE_V2_WORD.FONT_SIZE_KIND] >>> 0) !== 0, true, 'font-size scalar kind populated');
});
