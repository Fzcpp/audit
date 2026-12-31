/**
 * M429 js-resolver-rev2-end-to-end parity pins:
 *   - the runtime StyleResolver emission path (`getStyleRecordV2`) now emits
 *     schema rev 2 extras rows (words 126/127) matching `emitStyleRecordV2ForNode`
 *     and the kernel style-resolver facade word-for-word;
 *   - `style-record-v2-normalize` consumes the rev2 extras payload into the
 *     normalized style (mixBlendMode / isolation / textDecoration /
 *     selectionStyle / textGradient / radiusRaw / radiusPercent /
 *     outlineStyle / outlineWidthPresent);
 *   - the render-plan v2-only normalize accepts rev2 rows (v1 record ignored) and rejects schema rev > 3 with a typed error.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { BASE_HIDE_RULES } from '../../src/air-assembly/css-text.mjs';
import {
  createStyleRecordV2EmitContext,
  emitStyleRecordV2ForNode,
} from '../../src/air-style/style-record-v2-emit.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_OUTLINE_STYLE,
  STYLE_V2_REV2_WORD,
  STYLE_V2_WORD,
  decodeStyleRecordV2Strict,
} from '../../src/air-contracts/style-record-v2.mjs';
import { normalizeStyle } from '../air-runtime/oracle/render-plan-oracle.mjs';
import {
  normalizeStyleRecordV2Only,
  styleV2MetaOf,
} from '../../src/air-runtime/style-record-v2-normalize.mjs';
import { doc, el } from './helpers.mjs';
import { applyGapWords } from '../air-style-kernel/gap-oracle.mjs';

const WASM_PATH = fileURLToPath(new URL('../../crates/audit-style-kernel/dist/audit_style_kernel.wasm', import.meta.url));
const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

const EXTRAS_RULES = [
  {
    selector: '.all',
    declarations: {
      'mix-blend-mode': 'multiply',
      isolation: 'isolate',
      'text-decoration': 'underline line-through',
      outline: '2px solid red',
      'border-top-left-radius': '50%',
      'border-bottom-right-radius': '10%',
      'text-gradient': 'linear-gradient(red, blue)',
    },
  },
  { selector: '.deco', declarations: { 'text-decoration': 'underline' } },
  { selector: '.blend', declarations: { 'mix-blend-mode': 'color-burn' } },
  { selector: '.iso', declarations: { isolation: 'isolate' } },
  { selector: '.outline', declarations: { outline: '3px dashed blue' } },
  { selector: '.radius', declarations: { 'border-radius': '10% 4px' } },
  { selector: '.grad', declarations: { 'text-gradient': 'linear-gradient(red, blue)' } },
  { selector: '.pct', declarations: { transform: 'translate(50%, 10px)' } },
  { selector: '.plain', declarations: { color: '#112233' } },
  { selector: '.sel', declarations: { color: '#0000ff' } },
  { selector: '.sel::selection', declarations: { color: '#ff0000', 'background-color': '#ffff00' } },
];

function apr1FromRules(rules) {
  return encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const ast = parseSelectorList(rule.selector);
      return {
        selector: ast,
        declarations: Object.entries(rule.declarations).map(([prop, value]) => ({
          prop,
          value: String(value),
          important: false,
        })),
        media: null,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

function makeJsResolver(rules) {
  const resolver = new StyleResolver({ defaultFontSize: 16, uaDefaults: true });
  const base = BASE_HIDE_RULES.map((rule) => ({
    selector: rule.selector,
    declarations: rule.declarations.map((decl) => ({ ...decl })),
    media: rule.media === null ? null : rule.media,
    order: rule.order,
  }));
  resolver.setRules([...base, ...rules]);
  return resolver;
}

test('M429 runtime resolver emits rev2 extras rows matching the emitter and kernel facade', () => {
  const rulesBytes = apr1FromRules(EXTRAS_RULES);
  const facade = createStyleKernelResolver({
    wasmBytes: new Uint8Array(readFileSync(WASM_PATH)),
    precompiledRules: rulesBytes,
  });
  const resolver = makeJsResolver(EXTRAS_RULES);

  const nodes = ['all', 'deco', 'blend', 'iso', 'outline', 'radius', 'grad', 'pct', 'plain']
    .map((className) => el('div', { className }));
  const sel = el('div', { className: 'sel' });
  const root = doc([...nodes, sel]);
  const res = resolver.resolveTree(root, { viewport: VIEWPORT });
  const facadeResult = facade.resolveTree(root, { viewport: VIEWPORT });
  const context = createStyleRecordV2EmitContext({ viewport: VIEWPORT });
  const runtimeTables = resolver.getStyleRecordV2SideTables();

  for (const node of [...nodes, sel]) {
    const runtimeRow = resolver.getStyleRecordV2(node);
    assert.ok(runtimeRow instanceof Uint32Array, `${node.className}: runtime row`);
    const emitterRow = emitStyleRecordV2ForNode(resolver, node, { viewport: VIEWPORT, context });
    assert.ok(emitterRow instanceof Uint32Array, `${node.className}: emitter row`);
    assert.deepEqual(
      Array.from(runtimeRow),
      Array.from(emitterRow),
      `${node.className}: runtime row equals emitStyleRecordV2ForNode`,
    );
    const entry = resolver._lookupSideEntry(node);
    const runtimeGap = new Uint32Array(runtimeRow);
    applyGapWords(runtimeGap, entry && entry.effective);
    const kernelRow = facadeResult.stylesV2.get(node);
    assert.ok(
      [1, 2, 3].includes(kernelRow[STYLE_V2_WORD.SCHEMA_REV]),
      `${node.className}: kernel schema rev 1..3`,
    );
    assert.deepEqual(
      Array.from(runtimeGap.slice(1)),
      Array.from(kernelRow.slice(1)),
      `${node.className}: runtime row words 1..127 equal kernel row`,
    );
    if (['all', 'deco', 'blend', 'iso', 'outline', 'radius', 'grad'].includes(node.className)) {
      assert.equal(runtimeRow[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V2, `${node.className}: rev2`);
      assert.equal(
        runtimeRow[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] !== 0 || runtimeRow[STYLE_V2_REV2_WORD.EXTRAS_REF] !== 0,
        true,
        `${node.className}: extras payload present`,
      );
    } else {
      assert.equal(runtimeRow[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V1, `${node.className}: rev1`);
      assert.equal(runtimeRow[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 0);
      assert.equal(runtimeRow[STYLE_V2_REV2_WORD.EXTRAS_REF], 0);
    }
  }

  const byClass = new Map(nodes.map((node) => [node.className, node]));
  const gradientCount = runtimeTables.gradients.length;
  assert.ok(gradientCount >= 1, 'runtime resolver interned the text-gradient rows');
  const allRow = resolver.getStyleRecordV2(byClass.get('all'));
  const all = decodeStyleRecordV2Strict(allRow, { gradientRegistrySize: gradientCount });
  assert.equal(all.mixBlendModeKeyword, 'multiply');
  assert.equal(all.isolationKeyword, 'isolate');
  assert.equal(all.textDecoration.keyword, 'underline line-through');
  assert.equal(all.radiusPercent, 0b0101);
  assert.equal(all.outlineStyleKeyword, 'solid');
  assert.equal(all.outlineWidthPresent, true);
  assert.notEqual(all.textGradientRef, 0);
  assert.equal(
    (allRow[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT) !== 0,
    true,
    'textGradient presence bit',
  );
  const pctRow = resolver.getStyleRecordV2(byClass.get('pct'));
  assert.equal(pctRow[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V1, 'pct row has no rev2 extras');
  assert.notEqual(res.stylesV2, null);
});

test('M429 runtime ::selection pseudo row emits rev2 with the selectionStyle bit', () => {
  const resolver = makeJsResolver(EXTRAS_RULES);
  const sel = el('div', { className: 'sel' });
  const root = doc([sel]);
  resolver.resolveTree(root, { viewport: VIEWPORT });
  resolver.resolvePseudo(sel, '::selection', { viewport: VIEWPORT });
  const row = resolver.getStyleRecordV2(sel, '::selection');
  assert.ok(row instanceof Uint32Array, '::selection runtime row');
  assert.equal(row[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V2);
  assert.equal((row[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV2_FLAG.SELECTION_STYLE_BIT) !== 0, true);
  const decoded = decodeStyleRecordV2Strict(row);
  assert.equal(decoded.selectionStyle, true);
  assert.equal(row[93], 0x3f800000, 'selection color R = 1');
  assert.equal(row[89], 0x3f800000, 'selection background R = 1');
});

test('M429 normalizeStyleRecordV2Only maps rev2 extras into the normalized style', () => {
  const resolver = makeJsResolver(EXTRAS_RULES);
  const all = el('div', { className: 'all' });
  const plain = el('div', { className: 'plain' });
  const root = doc([all, plain]);
  resolver.resolveTree(root, { viewport: VIEWPORT });
  const tables = resolver.getStyleRecordV2SideTables();
  const row = resolver.getStyleRecordV2(all);
  assert.equal(row[0], STYLE_RECORD_V2_SCHEMA_REV_V2);

  const style = normalizeStyle(null, null, null, { styleRecordV2: row, sideTablesV2: tables });
  assert.notEqual(styleV2MetaOf(style), null, 'v2 meta kept');
  assert.equal(style.mixBlendMode, 'multiply');
  assert.equal(style.isolation, 'isolate');
  assert.deepEqual(style.textDecoration, {
    lines: ['underline', 'line-through'],
    style: 'solid',
    color: null,
    thickness: null,
    offset: null,
  });
  assert.ok(style.textGradient && style.textGradient.type === 'linear');
  assert.equal(style.textGradient.stops.length, 2);
  assert.deepEqual(style.textGradient.stops[0].color, [1, 0, 0, 1]);
  assert.equal(style.radiusRaw, '500px 0px 100px 0px');
  assert.equal(style.radiusPercent, 0b0101);
  assert.equal(style.outlineStyle, 'solid');
  assert.equal(style.outlineWidthPresent, true);
  assert.deepEqual(
    normalizeStyleRecordV2Only({ words: row, tables }),
    style,
    'direct module entry equals normalizeStyle',
  );

  // Zero-extras rev2 row equals the rev1 normalized shape.
  const plainRow = resolver.getStyleRecordV2(plain);
  const rev2Plain = new Uint32Array(plainRow);
  rev2Plain[STYLE_V2_WORD.SCHEMA_REV] = STYLE_RECORD_V2_SCHEMA_REV_V2;
  const plainRev1 = normalizeStyle(null, null, null, { styleRecordV2: plainRow, sideTablesV2: tables });
  const plainRev2 = normalizeStyle(null, null, null, { styleRecordV2: rev2Plain, sideTablesV2: tables });
  assert.deepEqual(plainRev2, plainRev1, 'zero-extras rev2 row equals rev1');
  assert.equal(plainRev2.mixBlendMode, 'normal');
  assert.equal(plainRev2.isolation, 'auto');
  assert.equal(plainRev2.radiusPercent, undefined);

  // ::selection row maps the selection bit to the selectionStyle record.
  const sel = el('div', { className: 'sel' });
  const selRoot = doc([sel]);
  resolver.resolveTree(selRoot, { viewport: VIEWPORT });
  resolver.resolvePseudo(sel, '::selection', { viewport: VIEWPORT });
  const selRow = resolver.getStyleRecordV2(sel, '::selection');
  const selStyle = normalizeStyle(null, null, null, { styleRecordV2: selRow, sideTablesV2: tables });
  assert.deepEqual(selStyle.selectionStyle, {
    backgroundColor: [1, 1, 0, 1],
    color: [1, 0, 0, 1],
  });
});

test('M429 normalizeStyleRecordV2Only rejects invalid rev2 rows fail-closed', () => {
  const resolver = makeJsResolver(EXTRAS_RULES);
  const all = el('div', { className: 'all' });
  const pct = el('div', { className: 'pct' });
  const root = doc([all, pct]);
  resolver.resolveTree(root, { viewport: VIEWPORT });
  const tables = resolver.getStyleRecordV2SideTables();
  const row = resolver.getStyleRecordV2(all);
  const pctRow = resolver.getStyleRecordV2(pct);
  const expectCode = (words, code, causeCode, label) => {
    let error = null;
    try {
      normalizeStyle(null, null, null, { styleRecordV2: words, sideTablesV2: tables });
    } catch (err) {
      error = err;
    }
    assert.ok(error, `${label}: expected throw`);
    assert.equal(error.code, code, `${label}: code`);
    assert.equal(error.causeCode, causeCode, `${label}: causeCode`);
  };

  const reserved = new Uint32Array(row);
  reserved[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = 1 << 20;
  expectCode(reserved, 'INVALID_STYLE_RECORD_V2', 'InvalidExtrasFlags', 'reserved extras bit');

  const refOutOfRange = new Uint32Array(row);
  refOutOfRange[STYLE_V2_REV2_WORD.EXTRAS_REF] = tables.gradients.length + 1;
  expectCode(refOutOfRange, 'INVALID_STYLE_RECORD_V2', 'GradientRefOutOfRange', 'gradient ref out of range');

  const pctMismatch = new Uint32Array(pctRow);
  pctMismatch[125] = 0;
  expectCode(pctMismatch, 'INVALID_STYLE_RECORD_V2', 'TransformPctFlagsMismatch', 'rev2 transformPctFlags');

  const rev4 = new Uint32Array(row);
  rev4[0] = 4;
  expectCode(rev4, 'INVALID_STYLE_RECORD_V2', 'UnsupportedSchemaRev', 'schema rev 4');
});

test('M429 v2-only path accepts rev2 rows with v1 carrier and rejects schema rev > 3', () => {
  const resolver = makeJsResolver(EXTRAS_RULES);
  const all = el('div', { className: 'all' });
  const plain = el('div', { className: 'plain' });
  const root = doc([all, plain]);
  const res = resolver.resolveTree(root, { viewport: VIEWPORT });
  const tables = resolver.getStyleRecordV2SideTables();
  const row = resolver.getStyleRecordV2(all);

  const mixed = normalizeStyle(res.styles.get(all), res.sideTables, null, {
    styleRecordV2: row,
    sideTablesV2: tables,
  });
  assert.notEqual(styleV2MetaOf(mixed), null, 'v2 path accepts rev2 words');
  assert.equal(mixed.mixBlendMode, 'multiply');
  assert.equal(mixed.isolation, 'isolate');
  assert.deepEqual(mixed.textDecoration.lines, ['underline', 'line-through']);
  assert.ok(mixed.textGradient && mixed.textGradient.type === 'linear');
  assert.equal(mixed.radiusRaw, '500px 0px 100px 0px');
  assert.deepEqual(mixed, normalizeStyle(null, null, null, { styleRecordV2: row, sideTablesV2: tables }), 'v1 record ignored');

  const plainRow = resolver.getStyleRecordV2(plain);
  const rev2Plain = new Uint32Array(plainRow);
  rev2Plain[0] = STYLE_RECORD_V2_SCHEMA_REV_V2;
  const mixedPlain = normalizeStyle(res.styles.get(plain), res.sideTables, null, {
    styleRecordV2: rev2Plain,
    sideTablesV2: tables,
  });
  assert.deepEqual(mixedPlain, normalizeStyle(null, null, null, { styleRecordV2: plainRow, sideTablesV2: tables }), 'zero-extras rev2 equals rev1');

  const rev4 = new Uint32Array(row);
  rev4[0] = 4;
  assert.throws(
    () => normalizeStyle(res.styles.get(all), res.sideTables, null, { styleRecordV2: rev4, sideTablesV2: tables }),
    (err) => Boolean(err && err.code === 'INVALID_STYLE_RECORD_V2'),
    'schema rev 4 fails closed typed instead of falling back to v1',
  );
});

test('M429 rev2 outline style codes decode for every keyword', () => {
  const resolver = makeJsResolver(EXTRAS_RULES);
  const cases = [
    ['solid', STYLE_V2_REV2_OUTLINE_STYLE.solid],
    ['dashed', STYLE_V2_REV2_OUTLINE_STYLE.dashed],
    ['dotted', STYLE_V2_REV2_OUTLINE_STYLE.dotted],
    ['double', STYLE_V2_REV2_OUTLINE_STYLE.double],
  ];
  for (const [keyword, code] of cases) {
    const node = el('div', { className: 'outline' });
    const root = doc([node]);
    resolver.setRules([{ selector: '.outline', declarations: { outline: `2px ${keyword} red` } }]);
    resolver.resolveTree(root, { viewport: VIEWPORT });
    const row = resolver.getStyleRecordV2(node);
    const decoded = decodeStyleRecordV2Strict(row);
    assert.equal(decoded.outlineStyle, code, `${keyword}: code`);
    assert.equal(decoded.outlineStyleKeyword, keyword, `${keyword}: keyword`);
    assert.equal(decoded.outlineWidthPresent, true, `${keyword}: width`);
  }
});
