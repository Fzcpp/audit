// M479: style kernel StyleRecord v2 emit parity for the M463 r2 review
// kernel-side residuals:
//   - z-index word 81 kind: Z_KIND_AUTO (STYLE_V2_KIND.zIndex.auto = 2) for
//     unset/auto declarations, Z_KIND_INTEGER (1) only for explicit integer
//     declarations (including explicit 0, whose value word 82 stays 0);
//   - border width: a none/hidden side whose width was only defaulted by the
//     shorthand expansion (`border: none` -> medium) computes to 0, while an
//     explicitly declared width is kept.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import {
  STYLE_V2_KIND,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';
import { doc, el } from './helpers.mjs';

const WASM_PATH = fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const VIEWPORT = Object.freeze({ width: 1000, height: 800 });
const f32Bits = (value) => new Uint32Array(new Float32Array([value]).buffer)[0];

const RULES = [
  { selector: '.plain', declarations: { color: 'rgb(1, 2, 3)' } },
  { selector: '.auto', declarations: { 'z-index': 'auto' } },
  { selector: '.zero', declarations: { 'z-index': '0' } },
  { selector: '.seven', declarations: { 'z-index': '7' } },
  { selector: '.neg', declarations: { 'z-index': '-3' } },
  { selector: '.border-none', declarations: { border: 'none' } },
  { selector: '.border-none-width', declarations: { border: 'none', 'border-width': '2px' } },
  { selector: '.border-solid', declarations: { border: 'solid' } },
  { selector: '.border-left-only', declarations: { 'border-left-width': '2px' } },
  { selector: '.border-top-solid', declarations: { border: 'none', 'border-top': 'solid' } },
  { selector: '.border-style-none-width', declarations: { 'border-style': 'none', 'border-width': '2px' } },
];

function rulesToApr1(rules) {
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

let cachedCoreModule = null;

function coreModule() {
  if (cachedCoreModule === null) {
    cachedCoreModule = new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH)));
  }
  return cachedCoreModule;
}

function makeKernel() {
  const rulesBytes = rulesToApr1(RULES);
  return createStyleKernelResolver({
    core: loadCoreWasm({ wasmModule: coreModule() }),
    precompiledRules: rulesBytes,
  });
}

function resolveRows(classes) {
  const facade = makeKernel();
  const nodes = classes.map((className) => el('div', { className }));
  const root = doc(nodes);
  const result = facade.resolveTree(root, { viewport: VIEWPORT });
  assert.equal(result.nodeErrors.length, 0, 'no kernel row errors');
  return new Map(nodes.map((node) => [node.className, result.stylesV2.get(node)]));
}

test('M479 style kernel z-index kind: auto for unset/auto, integer for explicit declarations (including 0)', () => {
  const rows = resolveRows(['plain', 'auto', 'zero', 'seven', 'neg']);
  assert.equal(rows.get('plain')[STYLE_V2_WORD.Z_INDEX_KIND], STYLE_V2_KIND.zIndex.auto, 'unset z-index kind auto');
  assert.equal(rows.get('plain')[STYLE_V2_WORD.Z_INDEX_VALUE], 0, 'unset z-index value 0');
  assert.equal(rows.get('auto')[STYLE_V2_WORD.Z_INDEX_KIND], STYLE_V2_KIND.zIndex.auto, 'z-index:auto kind auto');
  assert.equal(rows.get('auto')[STYLE_V2_WORD.Z_INDEX_VALUE], 0, 'z-index:auto value 0');
  assert.equal(rows.get('zero')[STYLE_V2_WORD.Z_INDEX_KIND], STYLE_V2_KIND.zIndex.integer, 'explicit z-index:0 kind integer');
  assert.equal(rows.get('zero')[STYLE_V2_WORD.Z_INDEX_VALUE], 0, 'explicit z-index:0 value 0');
  assert.equal(rows.get('seven')[STYLE_V2_WORD.Z_INDEX_KIND], STYLE_V2_KIND.zIndex.integer, 'z-index:7 kind integer');
  assert.equal(rows.get('seven')[STYLE_V2_WORD.Z_INDEX_VALUE], 7, 'z-index:7 value 7');
  assert.equal(rows.get('neg')[STYLE_V2_WORD.Z_INDEX_KIND], STYLE_V2_KIND.zIndex.integer, 'z-index:-3 kind integer');
  assert.equal(rows.get('neg')[STYLE_V2_WORD.Z_INDEX_VALUE] | 0, -3, 'z-index:-3 value -3');
});

test('M479 style kernel border width: border:none zeroes defaulted widths and keeps explicit ones', () => {
  const rows = resolveRows([
    'border-none',
    'border-none-width',
    'border-solid',
    'border-left-only',
    'border-top-solid',
    'border-style-none-width',
  ]);
  const none = rows.get('border-none');
  for (const word of [
    STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE,
    STYLE_V2_WORD.BORDER_RIGHT_WIDTH_VALUE,
    STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_VALUE,
    STYLE_V2_WORD.BORDER_LEFT_WIDTH_VALUE,
  ]) {
    assert.equal(none[word], 0, `border: none width word ${word} is 0`);
  }
  assert.equal(none[STYLE_V2_WORD.BORDER_TOP_WIDTH_UNIT], STYLE_V2_UNIT.px, 'border: none keeps px unit');
  assert.equal(
    rows.get('border-none-width')[STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE],
    f32Bits(2),
    'border: none; border-width: 2px keeps the explicit width',
  );
  assert.equal(
    rows.get('border-solid')[STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE],
    f32Bits(3),
    'border: solid keeps the medium 3px width',
  );
  assert.equal(
    rows.get('border-left-only')[STYLE_V2_WORD.BORDER_LEFT_WIDTH_VALUE],
    f32Bits(2),
    'border-left-width alone keeps the explicit width',
  );
  assert.equal(
    rows.get('border-left-only')[STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE],
    0,
    'undeclared sides stay 0',
  );
  assert.equal(
    rows.get('border-top-solid')[STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE],
    f32Bits(3),
    'border: none; border-top: solid keeps top medium 3px',
  );
  assert.equal(
    rows.get('border-top-solid')[STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_VALUE],
    0,
    'border: none; border-top: solid zeroes the other none sides',
  );
  assert.equal(
    rows.get('border-style-none-width')[STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE],
    f32Bits(2),
    'border-style: none; border-width: 2px keeps the explicit width',
  );
});
