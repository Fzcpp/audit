/**
 * M57: kernel-only verification of style-kernel selector matching, specificity,
 * cascade, computed values and fail-closed behavior against the committed
 * unified core `crates/audit-core/dist/audit_core.wasm` (ABI 5, 322 exports,
 * 0 imports) in this worktree.
 *
 * Every assertion is made through the Rust kernel surfaces directly:
 *   - `createStyleCoreAdapter` (kernel selector parser + style session);
 *   - `createStyleKernelResolver` (facade over the unified core);
 *   - raw `air_style_*` wasm exports with staged input and refreshed memory views;
 *   - `createValueCoreAdapter`, `createInlineCoreAdapter`, `createQueryCoreAdapter`.
 *
 * No JS style oracle module is imported; expected numbers are CSS spec /
 * contract literals checked with f32 tolerance.
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  createStyleKernelResolver,
  createStyleKernelResolverView,
} from '../../src/air-style/kernel-resolver.mjs';
import {
  STYLE_KERNEL_RESOLVER_ERROR,
  StyleKernelResolverError,
} from '../../src/air-style/kernel-common.mjs';
import {
  STYLE_CORE_ADAPTER_ERROR,
  StyleCoreAdapterError,
  createStyleCoreAdapter,
} from '../../src/air-style/style-core-adapter.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  resolveValueCoreAdapter,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  INLINE_CORE_ADAPTER_ERROR,
  InlineCoreAdapterError,
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  resolveInlineCoreAdapter,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  QUERY_CORE_ADAPTER_ERROR,
  QUERY_KERNEL_MODE,
  QueryCoreAdapterError,
  createQueryCoreAdapter,
} from '../../src/air-vnode/query-core-adapter.mjs';
import { encodeVq1Snapshot } from '../../src/air-vnode/vq1-encode.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { encodeTreeV2 } from '../../src/air-style/kernel-tree-encode.mjs';
import { SelectorError } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { append, doc, el } from '../air-style/helpers.mjs';

const DIST_V5_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const DIST_V5_MANIFEST_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/wasm-core-pack.manifest.json', import.meta.url),
);
const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

const DIST_V5_BYTES = new Uint8Array(readFileSync(DIST_V5_PATH));
const DIST_V5_MODULE = new WebAssembly.Module(DIST_V5_BYTES);

function instantiateDistV5() {
  const instance = new WebAssembly.Instance(DIST_V5_MODULE, {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

const CORE = instantiateDistV5();

const WORD = Object.freeze({
  SCHEMA_REV: 0,
  DISPLAY: 1,
  POSITION: 2,
  WIDTH_UNIT: 7,
  WIDTH_VALUE: 8,
  HEIGHT_UNIT: 9,
  HEIGHT_VALUE: 10,
  MARGIN_TOP_UNIT: 19,
  MARGIN_TOP_VALUE: 20,
  MARGIN_RIGHT_UNIT: 21,
  MARGIN_BOTTOM_UNIT: 23,
  MARGIN_LEFT_UNIT: 25,
  PADDING_LEFT_UNIT: 33,
  PADDING_LEFT_VALUE: 34,
  FLEX_GROW_KIND: 59,
  FLEX_GROW_VALUE: 60,
  FLEX_SHRINK_KIND: 61,
  FLEX_SHRINK_VALUE: 62,
  FLEX_BASIS_UNIT: 63,
  FLEX_BASIS_VALUE: 64,
  ORDER_KIND: 65,
  ORDER_VALUE: 66,
  JUSTIFY_CONTENT: 67,
  ALIGN_ITEMS: 68,
  ASPECT_RATIO_KIND: 73,
  ASPECT_RATIO_VALUE: 74,
  FONT_SIZE_KIND: 75,
  FONT_SIZE_VALUE: 76,
  LINE_HEIGHT_KIND: 77,
  LINE_HEIGHT_VALUE: 78,
  TEXT_ALIGN: 79,
  WHITE_SPACE: 80,
  Z_INDEX_KIND: 81,
  Z_INDEX_VALUE: 82,
  OPACITY_KIND: 83,
  OPACITY_VALUE: 84,
  VERTICAL_ALIGN: 85,
  BG_COLOR_R: 89,
  BG_COLOR_G: 90,
  BG_COLOR_B: 91,
  BG_COLOR_A: 92,
  COLOR_R: 93,
  COLOR_G: 94,
  COLOR_B: 95,
  COLOR_A: 96,
  BORDER_COLOR_R: 97,
  BORDER_COLOR_G: 98,
  BORDER_COLOR_B: 99,
  BORDER_COLOR_A: 100,
  RADIUS_TL: 101,
  RADIUS_TR: 102,
  RADIUS_BR: 103,
  RADIUS_BL: 104,
  LETTER_SPACING: 105,
  FONT_WEIGHT: 106,
  REF_TRANSFORMS: 110,
  REF_ANIMATIONS: 116,
  REV1_DISPLAY_OVERRIDE: 120,
  REV1_TEXT_OVERFLOW: 121,
  REV1_VERTICAL_ALIGN_UNIT: 122,
  REV1_VERTICAL_ALIGN_VALUE: 123,
  REV1_TRANSFORM_PCT_FLAGS: 125,
  EXTRAS_FLAGS: 126,
  EXTRAS_REF: 127,
});

function f32FromBits(bits) {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setUint32(0, bits >>> 0, true);
  return new DataView(buf).getFloat32(0, true);
}

function f32Word(row, index) {
  return f32FromBits(row[index]);
}

function assertClose(actual, expected, label, eps = 1e-4) {
  assert.equal(typeof actual, 'number', `${label}: expected a number, got ${typeof actual}`);
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label}: expected ~${expected}, got ${actual} (diff ${Math.abs(actual - expected)})`,
  );
}

function assertWordClose(row, index, expected, label, eps = 1e-4) {
  assertClose(f32Word(row, index), expected, `${label} (word ${index})`, eps);
}

function captureThrow(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return null;
}

let sharedSelectorAdapter = null;
function kernelSelectorAdapter() {
  if (sharedSelectorAdapter === null) {
    sharedSelectorAdapter = createStyleCoreAdapter({ exports: CORE.exports, memory: CORE.memory });
  }
  return sharedSelectorAdapter;
}

after(() => {
  if (sharedSelectorAdapter !== null) {
    sharedSelectorAdapter.dispose();
    sharedSelectorAdapter = null;
  }
});

function kernelApr1(rules) {
  const adapter = kernelSelectorAdapter();
  return encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const parsed = adapter.parseSelector(rule.selector);
      assert.equal(parsed.ok, true, `kernel selector parse failed for ${JSON.stringify(rule.selector)}`);
      assert.equal(parsed.status, 0);
      assert.equal(parsed.dialect, 'style');
      return {
        selector: parsed.ast,
        declarations: rule.declarations.map(([prop, value, important]) => ({
          prop,
          value: String(value),
          important: important === true,
        })),
        media: rule.media === undefined ? null : rule.media,
        specificity: parsed.ast.specificity,
        order: index,
      };
    }),
  });
}

function makeFacade(rules, options = {}) {
  return createStyleKernelResolver({
    core: { exports: CORE.exports, memory: CORE.memory },
    precompiledRules: kernelApr1(rules),
    ...options,
  });
}

function resolveRow(facade, node, viewport = VIEWPORT) {
  facade.resolveTree(doc([node]), { viewport });
  const row = facade.getStyleRecordV2(node);
  assert.ok(row instanceof Uint32Array, 'expected a 128-word Uint32Array row');
  assert.equal(row.length, 128);
  return row;
}

function assertColor(row, baseWord, expected, label, eps = 1e-4) {
  assertWordClose(row, baseWord, expected[0], `${label}.r`, eps);
  assertWordClose(row, baseWord + 1, expected[1], `${label}.g`, eps);
  assertWordClose(row, baseWord + 2, expected[2], `${label}.b`, eps);
  assertWordClose(row, baseWord + 3, expected[3], `${label}.a`, eps);
}

// ---------------------------------------------------------------------------
// T1: kernel selector matching / specificity / cascade
// ---------------------------------------------------------------------------

test('M57 selector parser: kernel specificity triples and CSP1 program determinism', () => {
  const adapter = kernelSelectorAdapter();
  const corpus = [
    ['#a', [1, 0, 0]],
    ['.a.b', [0, 2, 0]],
    ['div > .a[data-x="1"]:hover', [0, 3, 1]],
    [':is(.a, #b)', [1, 0, 0]],
    [':where(#x .a)', [0, 0, 0]],
    [':not(.a, #b)', [1, 0, 0]],
    ['div::before', [0, 0, 2]],
    ['div:has(> img)', [0, 0, 2]],
    [':has(> .x)', [0, 1, 0]],
    ['div:where(.a, #b) span', [0, 0, 2]],
    ['div:has(#inner)', [1, 0, 1]],
    [':is(#box, .c)', [1, 0, 0]],
    [':not(#nope)', [1, 0, 0]],
    ['div.c:hover[data-x]', [0, 3, 1]],
    ['ul li:nth-child(2n+1)', [0, 1, 2]],
    ['a:hover::before', [0, 1, 2]],
    [':nth-child(odd of .item)', [0, 2, 0]],
    ['input:checked:not([disabled])', [0, 2, 1]],
  ];
  for (const [selector, expected] of corpus) {
    const parsed = adapter.parseSelector(selector);
    assert.equal(parsed.ok, true, `${selector}: kernel parse ok`);
    assert.equal(parsed.status, 0, `${selector}: status 0`);
    assert.equal(parsed.dialect, 'style', `${selector}: style dialect`);
    assert.deepEqual(parsed.ast.specificity, expected, `${selector}: specificity triple`);
    assert.ok(parsed.program instanceof Uint8Array, `${selector}: CSP1 program bytes`);
    assert.ok(parsed.program.length > 20, `${selector}: program length`);
    assert.equal(
      String.fromCharCode(parsed.program[0], parsed.program[1], parsed.program[2], parsed.program[3]),
      'CSP1',
      `${selector}: CSP1 magic`,
    );
    const view = new DataView(parsed.program.buffer, parsed.program.byteOffset, parsed.program.byteLength);
    assert.equal(view.getUint32(4, true), 1, `${selector}: program version 1`);
    assert.equal(view.getUint32(8, true), 0, `${selector}: style dialect code 0`);
    assert.deepEqual(adapter.parseSelectorList(selector).specificity, expected, `${selector}: list specificity`);
  }
  // Program bytes are deterministic across repeated kernel parses.
  const a = adapter.parseSelector('div#app.card[data-x="1" i] > span, *[hidden] + p');
  const b = adapter.parseSelector('div#app.card[data-x="1" i] > span, *[hidden] + p');
  assert.deepEqual(Array.from(a.program), Array.from(b.program), 'deterministic CSP1 program bytes');
  const header = new DataView(a.program.buffer, a.program.byteOffset, a.program.byteLength);
  assert.equal(header.getUint32(16, true), 2, 'selector list has 2 complex selectors');
});

test('M57 cascade: specificity > order > inline > !important priority on kernel rows', () => {
  // Specificity ladder + duplicate-rule order: div 10 < .c 20 < #box 30; later #box 40 wins.
  {
    const box = el('div', { id: 'box', className: 'c' });
    const facade = makeFacade([
      { selector: 'div', declarations: [['width', '10px']] },
      { selector: '.c', declarations: [['width', '20px']] },
      { selector: '#box', declarations: [['width', '30px']] },
      { selector: '#box', declarations: [['width', '40px']] },
    ]);
    try {
      const row = resolveRow(facade, box);
      assert.equal(row[WORD.WIDTH_UNIT], 1, 'px unit tag');
      assertWordClose(row, WORD.WIDTH_VALUE, 40, 'width 40px wins');
      assert.equal(facade.getStyleRecordV2Error(box), null);
    } finally {
      facade.dispose();
    }
  }

  // Color specificity: div #ff0000 < .c #00ff00 < div.c #0000ff.
  {
    const box = el('div', { id: 'box', className: 'c' });
    const facade = makeFacade([
      { selector: 'div', declarations: [['width', '10px'], ['color', '#ff0000']] },
      { selector: '.c', declarations: [['width', '20px'], ['color', '#00ff00']] },
      { selector: 'div.c', declarations: [['color', '#0000ff']] },
    ]);
    try {
      const row = resolveRow(facade, box);
      assertWordClose(row, WORD.WIDTH_VALUE, 20, '.c width 20px');
      assertColor(row, WORD.COLOR_R, [0, 0, 1, 1], 'div.c color #0000ff');
    } finally {
      facade.dispose();
    }
  }

  // !important outranks higher normal specificity; inline normal loses to author !important.
  {
    const box = el('div', { id: 'box', className: 'c' });
    const facade = makeFacade([
      { selector: '#box', declarations: [['width', '30px']] },
      { selector: '.c', declarations: [['width', '77px', true]] },
    ]);
    try {
      const row = resolveRow(facade, box);
      assertWordClose(row, WORD.WIDTH_VALUE, 77, '.c !important beats #box normal');
    } finally {
      facade.dispose();
    }
  }
  {
    const box = el('div', { id: 'box', style: { width: '50px' } });
    const facade = makeFacade([
      { selector: '#box', declarations: [['width', '88px', true]] },
    ]);
    try {
      const row = resolveRow(facade, box);
      assertWordClose(row, WORD.WIDTH_VALUE, 88, 'author !important beats inline normal');
    } finally {
      facade.dispose();
    }
  }
  {
    const box = el('div', { id: 'box', style: { width: '50px !important' } });
    const facade = makeFacade([
      { selector: '#box', declarations: [['width', '88px', true]] },
    ]);
    try {
      const row = resolveRow(facade, box);
      assertWordClose(row, WORD.WIDTH_VALUE, 50, 'inline !important beats author !important');
    } finally {
      facade.dispose();
    }
  }
  {
    const box = el('div', { id: 'box', className: 'c' });
    const facade = makeFacade([
      { selector: '.c', declarations: [['width', '77px', true]] },
      { selector: '#box', declarations: [['width', '88px', true]] },
    ]);
    try {
      const row = resolveRow(facade, box);
      assertWordClose(row, WORD.WIDTH_VALUE, 88, 'both !important: higher specificity wins');
    } finally {
      facade.dispose();
    }
  }
  // Later rule wins at equal specificity ([0,2,0] vs [0,2,0]).
  {
    const box = el('div', { className: 'a b c d' });
    const facade = makeFacade([
      { selector: '.a.b', declarations: [['width', '11px']] },
      { selector: '.c.d', declarations: [['width', '22px']] },
    ]);
    try {
      const row = resolveRow(facade, box);
      assertWordClose(row, WORD.WIDTH_VALUE, 22, 'later equal-specificity rule wins');
    } finally {
      facade.dispose();
    }
  }
  // Descendant combinator raises specificity above a later single class.
  {
    const parent = el('div', { className: 'p' });
    const child = el('span', { className: 'c' });
    append(parent, child);
    const facade = makeFacade([
      { selector: '.p .c', declarations: [['width', '12px']] },
      { selector: '.c', declarations: [['width', '99px']] },
    ]);
    try {
      facade.resolveTree(doc([parent]), { viewport: VIEWPORT });
      const row = facade.getStyleRecordV2(child);
      assertWordClose(row, WORD.WIDTH_VALUE, 12, '.p .c [0,2,0] beats later .c [0,1,0]');
    } finally {
      facade.dispose();
    }
  }
});

test('M57 selector matching: combinators, attributes, structural pseudos, :is/:not/:where/:has and :nth-child', () => {
  const parent = el('div', { className: 'list' });
  const i1 = el('span', { className: 'item', attributes: { 'data-k': 'alpha-1' } });
  const i2 = el('span', { className: 'item', attributes: { 'data-k': 'beta-2' } });
  const i3 = el('span', { className: 'item', attributes: { 'data-k': 'alpha-3' } });
  const i4 = el('em', { className: 'item' });
  append(parent, i1);
  append(parent, i2);
  append(parent, i3);
  append(parent, i4);
  const facade = makeFacade([
    { selector: '.list > .item:first-child', declarations: [['width', '10px']] },
    { selector: '.item + .item', declarations: [['height', '20px']] },
    { selector: '.item[data-k^="alpha"]', declarations: [['margin-top', '3px']] },
    { selector: '.item[data-k$="2"]', declarations: [['padding-left', '7px']] },
    { selector: '.item[data-k*="pha-3"]', declarations: [['font-size', '22px']] },
    { selector: 'span:nth-child(2)', declarations: [['color', '#00ff00']] },
    { selector: 'span ~ em', declarations: [['z-index', '5']] },
  ]);
  try {
    facade.resolveTree(doc([parent]), { viewport: VIEWPORT });
    const rows = new Map([[i1, facade.getStyleRecordV2(i1)], [i2, facade.getStyleRecordV2(i2)], [i3, facade.getStyleRecordV2(i3)], [i4, facade.getStyleRecordV2(i4)]]);
    for (const row of rows.values()) assert.ok(row instanceof Uint32Array);

    assertWordClose(rows.get(i1), WORD.WIDTH_VALUE, 10, 'i1: .list > .item:first-child width 10px');
    assert.equal(rows.get(i1)[WORD.HEIGHT_UNIT], 7, 'i1: no height rule (auto/unset tag 7)');
    assertWordClose(rows.get(i1), WORD.MARGIN_TOP_VALUE, 3, 'i1: [data-k^="alpha"] margin-top 3px');
    assertWordClose(rows.get(i1), WORD.FONT_SIZE_VALUE, 16, 'i1: default font-size 16px');

    assert.equal(rows.get(i2)[WORD.WIDTH_UNIT], 7, 'i2: not first-child (no width)');
    assertWordClose(rows.get(i2), WORD.HEIGHT_VALUE, 20, 'i2: .item + .item height 20px');
    assertWordClose(rows.get(i2), WORD.PADDING_LEFT_VALUE, 7, 'i2: [data-k$="2"] padding-left 7px');
    assertColor(rows.get(i2), WORD.COLOR_R, [0, 1, 0, 1], 'i2: span:nth-child(2) color #00ff00');
    assert.equal(rows.get(i2)[WORD.Z_INDEX_KIND], 2, 'i2: z-index auto');

    assertWordClose(rows.get(i3), WORD.HEIGHT_VALUE, 20, 'i3: .item + .item height 20px');
    assertWordClose(rows.get(i3), WORD.MARGIN_TOP_VALUE, 3, 'i3: [data-k^="alpha"] margin-top 3px');
    assertWordClose(rows.get(i3), WORD.FONT_SIZE_VALUE, 22, 'i3: [data-k*="pha-3"] font-size 22px');
    assert.equal(rows.get(i3)[WORD.COLOR_R], 0, 'i3: not nth-child(2), color default black');

    assertWordClose(rows.get(i4), WORD.HEIGHT_VALUE, 20, 'i4: .item + .item height 20px');
    assert.equal(rows.get(i4)[WORD.Z_INDEX_KIND], 1, 'i4: z-index integer');
    assert.equal(rows.get(i4)[WORD.Z_INDEX_VALUE] | 0, 5, 'i4: span ~ em z-index 5');
  } finally {
    facade.dispose();
  }

  // Attribute case-sensitivity flag: `i` matches case-insensitively, bare does not.
  {
    const box = el('div', { className: 'x', attributes: { 'data-k': 'ALPHA-1' } });
    const facade = makeFacade([
      { selector: '.x[data-k="alpha-1" i]', declarations: [['width', '13px']] },
      { selector: '.x[data-k="alpha-1"]', declarations: [['height', '14px']] },
    ]);
    try {
      const row = resolveRow(facade, box);
      assertWordClose(row, WORD.WIDTH_VALUE, 13, '[data-k="alpha-1" i] matches case-insensitively');
      assert.equal(row[WORD.HEIGHT_UNIT], 7, 'bare [data-k="alpha-1"] does not match ALPHA-1');
    } finally {
      facade.dispose();
    }
  }

  // Logical pseudo specificity in the real cascade.
  const logicalCases = [
    { label: ':is(#box, .c) [1,0,0] earlier beats later .c', rules: [{ selector: ':is(#box, .c)', declarations: [['width', '99px']] }, { selector: '.c', declarations: [['width', '20px']] }], expected: 99 },
    { label: ':not(#nope) [1,0,0] earlier beats later .c', rules: [{ selector: ':not(#nope)', declarations: [['width', '99px']] }, { selector: '.c', declarations: [['width', '20px']] }], expected: 99 },
    { label: ':where(#box) [0,0,0] loses to later .c', rules: [{ selector: ':where(#box)', declarations: [['width', '99px']] }, { selector: '.c', declarations: [['width', '20px']] }], expected: 20 },
    { label: 'div:has(#inner) [1,0,1] earlier beats later .c', rules: [{ selector: 'div:has(#inner)', declarations: [['width', '99px']] }, { selector: '.c', declarations: [['width', '20px']] }], expected: 99, hasInner: true },
    { label: '.item:nth-child(odd) [0,2,0] earlier beats later .item', rules: [{ selector: '.item:nth-child(odd)', declarations: [['width', '99px']] }, { selector: '.item', declarations: [['width', '20px']] }], expected: 99 },
  ];
  for (const scenario of logicalCases) {
    const box = el('div', { id: 'box', className: 'c item' });
    if (scenario.hasInner) append(box, el('span', { id: 'inner' }));
    const facade = makeFacade(scenario.rules);
    try {
      const row = resolveRow(facade, box);
      assertWordClose(row, WORD.WIDTH_VALUE, scenario.expected, scenario.label);
    } finally {
      facade.dispose();
    }
  }
});

test('M57 pseudo-class state matching (:hover/:focus/:active/:not) with per-node and global state sources', () => {
  const btn = el('button', { className: 'btn' });
  btn.__pseudoStates = ['hover', 'focus'];
  const facade = makeFacade([
    { selector: '.btn', declarations: [['width', '10px']] },
    { selector: '.btn:hover', declarations: [['width', '20px']] },
    { selector: '.btn:focus', declarations: [['width', '30px']] },
    { selector: '.btn:active', declarations: [['width', '40px']] },
  ]);
  try {
    const root = doc([btn]);
    facade.resolveTree(root, { viewport: VIEWPORT, pseudoStates: (node) => node.__pseudoStates || [] });
    let row = facade.getStyleRecordV2(btn);
    assertWordClose(row, WORD.WIDTH_VALUE, 30, 'hover+focus: later :focus [0,2,0] wins at equal specificity');

    btn.__pseudoStates = ['active'];
    facade.invalidateAll();
    facade.resolveTree(root, { viewport: VIEWPORT, pseudoStates: (node) => node.__pseudoStates || [] });
    row = facade.getStyleRecordV2(btn);
    assertWordClose(row, WORD.WIDTH_VALUE, 40, 'active state selects .btn:active width 40px');

    btn.__pseudoStates = [];
    facade.invalidateAll();
    facade.resolveTree(root, { viewport: VIEWPORT, pseudoStates: (node) => node.__pseudoStates || [] });
    row = facade.getStyleRecordV2(btn);
    assertWordClose(row, WORD.WIDTH_VALUE, 10, 'no state: base .btn width 10px');

    facade.invalidateAll();
    facade.resolveTree(root, { viewport: VIEWPORT, pseudoStates: { hover: true } });
    row = facade.getStyleRecordV2(btn);
    assertWordClose(row, WORD.WIDTH_VALUE, 20, 'global { hover: true } selects .btn:hover');
  } finally {
    facade.dispose();
  }

  // :not(:hover) and :hover negation flip with state bits.
  const nh = el('div', { className: 'nh' });
  const nhFacade = makeFacade([
    { selector: '.nh', declarations: [['width', '11px']] },
    { selector: '.nh:hover', declarations: [['height', '25px']] },
    { selector: '.nh:not(:hover)', declarations: [['width', '33px']] },
  ]);
  try {
    const root = doc([nh]);
    nhFacade.resolveTree(root, { viewport: VIEWPORT, pseudoStates: (node) => node.__pseudoStates || [] });
    let row = nhFacade.getStyleRecordV2(nh);
    assertWordClose(row, WORD.WIDTH_VALUE, 33, 'no hover: .nh:not(:hover) [0,2,0] beats .nh width 11px');
    assert.equal(row[WORD.HEIGHT_UNIT], 7, 'no hover: .nh:hover does not apply');

    nh.__pseudoStates = ['hover'];
    nhFacade.invalidateAll();
    nhFacade.resolveTree(root, { viewport: VIEWPORT, pseudoStates: (node) => node.__pseudoStates || [] });
    row = nhFacade.getStyleRecordV2(nh);
    assertWordClose(row, WORD.WIDTH_VALUE, 11, 'hover: :not(:hover) stops matching, base width 11px');
    assertWordClose(row, WORD.HEIGHT_VALUE, 25, 'hover: .nh:hover height 25px');
  } finally {
    nhFacade.dispose();
  }
});

test('M57 computed lengths, colors, inheritance, calc() and media queries resolve to literal f32 values', () => {
  // Length units: px (1), % (2), vw (5), vh (6), em, rem; color words; inheritance.
  const parent = el('div', { className: 'parent' });
  const child = el('span', { className: 'child' });
  append(parent, child);
  const facade = makeFacade([
    { selector: '.parent', declarations: [['color', '#336699'], ['font-size', '20px']] },
    { selector: '.child', declarations: [['width', '5px']] },
  ]);
  try {
    facade.resolveTree(doc([parent]), { viewport: VIEWPORT });
    const childRow = facade.getStyleRecordV2(child);
    assertColor(childRow, WORD.COLOR_R, [0.2, 0.4, 0.6, 1], 'child inherits color #336699');
    assertWordClose(childRow, WORD.FONT_SIZE_VALUE, 20, 'child inherits font-size 20px');
    assertWordClose(childRow, WORD.WIDTH_VALUE, 5, 'child own width 5px');
  } finally {
    facade.dispose();
  }

  // Unit tags and own values on a single node.
  const unitNode = el('div', { className: 'u' });
  const unitFacade = makeFacade([
    {
      selector: '.u',
      declarations: [
        ['width', '50%'],
        ['height', '10vw'],
        ['margin-top', '2em'],
        ['padding-left', '1.5rem'],
        ['background-color', '#204060'],
        ['color', 'rgb(255, 128, 0)'],
        ['border-color', 'rgba(10, 20, 30, 0.5)'],
        ['line-height', '1.5'],
        ['opacity', '0.25'],
        ['z-index', '-3'],
        ['font-weight', '700'],
        ['letter-spacing', '2px'],
      ],
    },
  ]);
  try {
    const row = resolveRow(unitFacade, unitNode);
    assert.equal(row[WORD.WIDTH_UNIT], 2, 'width 50% -> percent unit tag 2');
    assertWordClose(row, WORD.WIDTH_VALUE, 50, 'width 50% value');
    assert.equal(row[WORD.HEIGHT_UNIT], 5, 'height 10vw -> vw unit tag 5');
    assertWordClose(row, WORD.HEIGHT_VALUE, 10, 'height 10vw value 10');
    // em resolves against the parent font size (default 16px): 2em = 32px.
    assert.equal(row[WORD.MARGIN_TOP_UNIT], 1, 'margin-top 2em -> px tag');
    assertWordClose(row, WORD.MARGIN_TOP_VALUE, 32, 'margin-top 2em @ parent 16px = 32px');
    assertWordClose(row, WORD.PADDING_LEFT_VALUE, 24, 'padding-left 1.5rem @ root 16px = 24px');
    assertColor(row, WORD.BG_COLOR_R, [0.125490203499794, 0.250980406999588, 0.3764705955982208, 1], 'background-color #204060');
    assertColor(row, WORD.COLOR_R, [1, 0.501960813999176, 0, 1], 'color rgb(255, 128, 0)');
    assertColor(row, WORD.BORDER_COLOR_R, [0.03921568766236305, 0.0784313753247261, 0.11764705926179886, 0.5], 'border-color rgba(10,20,30,0.5)');
    assert.equal(row[WORD.LINE_HEIGHT_KIND], 2, 'line-height 1.5 -> px kind 2');
    assertWordClose(row, WORD.LINE_HEIGHT_VALUE, 24, 'line-height 1.5 @ 16px = 24px');
    assert.equal(row[WORD.OPACITY_KIND], 1, 'opacity kind value');
    assertWordClose(row, WORD.OPACITY_VALUE, 0.25, 'opacity 0.25');
    assert.equal(row[WORD.Z_INDEX_KIND], 1, 'z-index kind integer');
    assert.equal(row[WORD.Z_INDEX_VALUE] | 0, -3, 'z-index -3 two\'s complement');
    assertWordClose(row, WORD.FONT_WEIGHT, 700, 'font-weight 700');
    assertWordClose(row, WORD.LETTER_SPACING, 2, 'letter-spacing 2px');
  } finally {
    unitFacade.dispose();
  }

  // Named / hsl colors via the style kernel cascade.
  const colorCases = [
    ['rebeccapurple', [0.4000000059604645, 0.20000000298023224, 0.6000000238418579, 1]],
    ['hsl(120, 100%, 50%)', [0, 1, 0, 1]],
  ];
  for (const [css, expected] of colorCases) {
    const node = el('div', { className: 'c' });
    const colorFacade = makeFacade([{ selector: '.c', declarations: [['color', css]] }]);
    try {
      const row = resolveRow(colorFacade, node);
      assertColor(row, WORD.COLOR_R, expected, `color ${css}`);
    } finally {
      colorFacade.dispose();
    }
  }

  // em/rem with an explicit html root font-size and intermediate parent font-size.
  {
    const html = el('html', { className: 'root' });
    const p = el('div', { className: 'p' });
    const c = el('span', { className: 'c' });
    append(html, p);
    append(p, c);
    const nestedFacade = makeFacade([
      { selector: '.root', declarations: [['font-size', '20px']] },
      { selector: '.p', declarations: [['font-size', '10px']] },
      { selector: '.c', declarations: [['margin-top', '2em'], ['padding-left', '2rem'], ['font-size', '1.5em']] },
    ]);
    try {
      nestedFacade.resolveTree(doc([html]), { viewport: VIEWPORT });
      const row = nestedFacade.getStyleRecordV2(c);
      assertWordClose(row, WORD.MARGIN_TOP_VALUE, 30, '2em resolves against own computed font-size 15px = 30px (CSS Values 5.1.1)');
      assertWordClose(row, WORD.PADDING_LEFT_VALUE, 40, '2rem against html root font-size 20px = 40px');
      assertWordClose(row, WORD.FONT_SIZE_VALUE, 15, 'font-size 1.5em against parent 10px = 15px');
    } finally {
      nestedFacade.dispose();
    }
  }

  // calc() folds to px against the viewport.
  for (const [vp, expectedWidth, expectedHeight] of [
    [{ width: 1000, height: 800 }, 120, 390],
    [{ width: 500, height: 400 }, 70, 190],
  ]) {
    const node = el('div', { className: 'calc' });
    const calcFacade = makeFacade([
      { selector: '.calc', declarations: [['width', 'calc(10vw + 20px)'], ['height', 'calc(50% - 10px)']] },
    ]);
    try {
      const row = resolveRow(calcFacade, node, vp);
      assert.equal(row[WORD.WIDTH_UNIT], 1, 'calc width folds to px');
      assertWordClose(row, WORD.WIDTH_VALUE, expectedWidth, `calc(10vw + 20px) @ ${vp.width}px`);
      assert.equal(row[WORD.HEIGHT_UNIT], 1, 'calc height folds to px');
      assertWordClose(row, WORD.HEIGHT_VALUE, expectedHeight, `calc(50% - 10px) @ ${vp.width}px`);
    } finally {
      calcFacade.dispose();
    }
  }

  // Media-query gated rules follow the viewport.
  {
    const node = el('div', { className: 'm' });
    const mediaFacade = makeFacade([
      { selector: '.m', declarations: [['width', '10px'], ['height', '10px']] },
      { selector: '.m', media: { maxWidth: 1200 }, declarations: [['height', '40px']] },
      { selector: '.m', media: { minWidth: 1200 }, declarations: [['height', '10px']] },
      { selector: '.m', media: { minWidth: 400, maxWidth: 900 }, declarations: [['width', '77px']] },
    ]);
    try {
      const root = doc([node]);
      for (const [vp, width, height] of [
        [{ width: 1000, height: 800 }, 10, 40],
        [{ width: 500, height: 400 }, 77, 40],
        [{ width: 1300, height: 800 }, 10, 10],
      ]) {
        mediaFacade.resolveTree(root, { viewport: vp });
        const row = mediaFacade.getStyleRecordV2(node);
        assertWordClose(row, WORD.WIDTH_VALUE, width, `media width @ viewport ${vp.width}`);
        assertWordClose(row, WORD.HEIGHT_VALUE, height, `media height @ viewport ${vp.width}`);
      }
    } finally {
      mediaFacade.dispose();
    }
  }
});

test('M57 transform matrices, percent flags, transform-origin and side-table refs', () => {
  const cases = [
    { css: 'translate(10px, 20px) rotate(90deg) scale(2, 3)', matrix: [0, 2, -3, 0, 10, 20], pctFlags: 0 },
    { css: 'rotate(45deg)', matrix: [0.7071067690849304, 0.7071067690849304, -0.7071067690849304, 0.7071067690849304, 0, 0], pctFlags: 0 },
    { css: 'scale(2, 3)', matrix: [2, 0, 0, 3, 0, 0], pctFlags: 0 },
    { css: 'translateX(10px) translateY(20px) scale(0.5)', matrix: [0.5, 0, 0, 0.5, 10, 20], pctFlags: 0 },
    { css: 'translate3d(1px, 2px, 3px)', matrix: [1, 0, 0, 1, 1, 2], pctFlags: 0 },
    { css: 'skew(30deg)', matrix: [1, 0, 0.5773502588272095, 1, 0, 0], pctFlags: 0 },
  ];
  for (const scenario of cases) {
    const node = el('div', { className: 't' });
    const facade = makeFacade([{ selector: '.t', declarations: [['transform', scenario.css]] }]);
    try {
      const row = resolveRow(facade, node);
      assert.equal(row[WORD.REF_TRANSFORMS], 1, `${scenario.css}: word 110 transform side ref = 1`);
      assert.equal(row[WORD.REV1_TRANSFORM_PCT_FLAGS], scenario.pctFlags, `${scenario.css}: transformPctFlags word 125`);
      const side = facade.getStyleRecordV2SideTables();
      assert.equal(side.transforms.length, 1, `${scenario.css}: one transforms side row`);
      const entry = side.transforms[0];
      for (let i = 0; i < 6; i += 1) {
        assertClose(entry.matrix[i], scenario.matrix[i], `${scenario.css}: matrix[${i}]`);
      }
      assert.equal(entry.originX.value, 50, `${scenario.css}: default originX 50`);
      assert.equal(entry.originX.unit, 2, `${scenario.css}: default originX percent unit`);
      assert.equal(entry.originY.value, 50, `${scenario.css}: default originY 50`);
      assert.equal(entry.translatePercentX, 0, `${scenario.css}: translatePercentX 0`);
      assert.equal(entry.translatePercentY, 0, `${scenario.css}: translatePercentY 0`);
      const computed = facade.getComputedBox(node);
      assert.equal(computed.relevant, true, `${scenario.css}: computed box relevant`);
      assert.deepEqual(computed.transformOrigin, { x: '50%', y: '50%', z: null }, `${scenario.css}: default origin`);
    } finally {
      facade.dispose();
    }
  }

  // Percentage translate: matrix identity, percent payload in the side row, flags mask 0b11.
  {
    const node = el('div', { className: 'pct' });
    const facade = makeFacade([
      { selector: '.pct', declarations: [['transform', 'translate(50%, 25%)'], ['transform-origin', '10px 20px']] },
    ]);
    try {
      const row = resolveRow(facade, node);
      assert.equal(row[WORD.REF_TRANSFORMS], 1, 'percent translate interns a transforms row');
      assert.equal(row[WORD.REV1_TRANSFORM_PCT_FLAGS], 3, 'translatePercentX|translatePercentY flags = 0b11');
      const entry = facade.getStyleRecordV2SideTables().transforms[0];
      assert.deepEqual(entry.matrix.map((v) => Math.round(v)), [1, 0, 0, 1, 0, 0], 'percent translate keeps identity matrix');
      assert.equal(entry.translatePercentX, 50, 'translatePercentX 50');
      assert.equal(entry.translatePercentY, 25, 'translatePercentY 25');
      assert.equal(entry.originX.value, 10, 'originX 10px');
      assert.equal(entry.originX.unit, 1, 'originX px unit');
      assert.equal(entry.originY.value, 20, 'originY 20px');
      assert.equal(entry.originY.unit, 1, 'originY px unit');
      assert.deepEqual(facade.getComputedBox(node).transformOrigin, { x: '10px', y: '20px', z: null });
    } finally {
      facade.dispose();
    }
  }
});

test('M57 animation and transition easing side tables (cubic-bezier, steps, keyword, infinite)', () => {
  const tr = el('div', { className: 'tr' });
  const st = el('div', { className: 'st' });
  const an = el('div', { className: 'an' });
  const kw = el('div', { className: 'kw' });
  const facade = makeFacade([
    { selector: '.tr', declarations: [['transition', 'opacity 200ms cubic-bezier(0.25, 0.1, 0.75, 0.9)']] },
    { selector: '.st', declarations: [['transition', 'width 1s steps(4, jump-start)']] },
    { selector: '.an', declarations: [['animation', 'pulse 2s cubic-bezier(0.42, 0, 0.58, 1) 250ms 3 reverse both paused']] },
    { selector: '.kw', declarations: [['animation', 'spin 1.5s ease-in-out 100ms infinite alternate']] },
  ]);
  try {
    facade.resolveTree(doc([tr, st, an, kw]), { viewport: VIEWPORT });
    const side = facade.getStyleRecordV2SideTables();
    assert.equal(side.animations.length, 4, 'one animations side row per node');
    assert.deepEqual(Array.from(side.keyframes), ['pulse', 'spin'], 'keyframes pool order');
    assert.deepEqual(Array.from(side.properties), ['opacity', 'width'], 'transition properties pool order');

    const trStyle = facade.getAnimationStyle(tr);
    assert.equal(trStyle.animations, null, 'transition-only node has no animation');
    assert.equal(trStyle.transitions.property, 'opacity');
    assertClose(trStyle.transitions.duration, 0.2, 'transition duration 200ms = 0.2s');
    assert.equal(trStyle.transitions.delay, 0);
    assert.equal(trStyle.transitions.timingFunction, 'cubic-bezier(0.25, 0.1, 0.75, 0.9)');
    const trEntry = side.animations[0].entries[0];
    assert.equal(trEntry.entryKind, 2, 'transition entry kind 2');
    assert.equal(trEntry.propertyId, 1, 'propertyId 1 -> properties[0]');
    assert.equal(trEntry.easingKind, 2, 'cubic-bezier easing kind 2');
    assertClose(trEntry.bezierX1, 0.25, 'bezierX1');
    assertClose(trEntry.bezierY1, 0.1, 'bezierY1');
    assertClose(trEntry.bezierX2, 0.75, 'bezierX2');
    assertClose(trEntry.bezierY2, 0.9, 'bezierY2');
    assertClose(trEntry.duration, 0.2, 'raw transition duration f32');

    const stStyle = facade.getAnimationStyle(st);
    assert.equal(stStyle.transitions.property, 'width');
    assert.equal(stStyle.transitions.duration, 1, '1s duration');
    assert.equal(stStyle.transitions.timingFunction, 'steps(4, jump-start)');
    const stEntry = side.animations[1].entries[0];
    assert.equal(stEntry.easingKind, 3, 'steps easing kind 3');
    assert.equal(stEntry.stepsCount, 4, 'steps count 4');
    assert.equal(stEntry.stepsPosition, 1, 'jump-start position code 1');

    const anStyle = facade.getAnimationStyle(an);
    assert.equal(anStyle.transitions, null, 'animation-only node has no transition');
    assert.equal(anStyle.animations.name, 'pulse');
    assert.equal(anStyle.animations.duration, 2);
    assertClose(anStyle.animations.delay, 0.25, 'animation delay 250ms = 0.25s');
    assert.equal(anStyle.animations.timingFunction, 'cubic-bezier(0.42, 0, 0.58, 1)');
    assert.equal(anStyle.animations.iterationCount, 3);
    assert.equal(anStyle.animations.direction, 'reverse');
    assert.equal(anStyle.animations.fillMode, 'both');
    assert.equal(anStyle.animations.playState, 'paused');
    const anEntry = side.animations[2].entries[0];
    assert.equal(anEntry.entryKind, 1, 'animation entry kind 1');
    assert.equal(anEntry.keyframesRef, 1, 'keyframesRef 1 -> keyframes[0]');
    assert.equal(anEntry.easingKind, 2, 'animation cubic-bezier easing kind 2');
    assertClose(anEntry.bezierX1, 0.42, 'animation bezierX1');
    assertClose(anEntry.bezierY1, 0, 'animation bezierY1');
    assertClose(anEntry.bezierX2, 0.58, 'animation bezierX2');
    assertClose(anEntry.bezierY2, 1, 'animation bezierY2');
    assert.equal(anEntry.iterationKind, 1, 'finite iteration kind 1');
    assert.equal(anEntry.iterationCount, 3, 'iterationCount 3');
    assert.equal(anEntry.direction, 2, 'reverse direction code 2');
    assert.equal(anEntry.fillMode, 4, 'both fill code 4');
    assert.equal(anEntry.playState, 2, 'paused play state code 2');

    const kwStyle = facade.getAnimationStyle(kw);
    assert.equal(kwStyle.animations.name, 'spin');
    assert.equal(kwStyle.animations.duration, 1.5);
    assertClose(kwStyle.animations.delay, 0.1, 'animation delay 100ms = 0.1s');
    assert.equal(kwStyle.animations.timingFunction, 'ease-in-out');
    assert.equal(kwStyle.animations.iterationCount, 'infinite');
    assert.equal(kwStyle.animations.direction, 'alternate');
    assert.equal(kwStyle.animations.fillMode, 'none');
    assert.equal(kwStyle.animations.playState, 'running');
    const kwEntry = side.animations[3].entries[0];
    assert.equal(kwEntry.easingKind, 1, 'keyword easing kind 1');
    assert.equal(kwEntry.easingKeyword, 5, 'ease-in-out keyword code 5');
    assert.equal(kwEntry.iterationKind, 2, 'infinite iteration kind 2');
    assert.equal(kwEntry.direction, 3, 'alternate direction code 3');
    assert.equal(kwEntry.fillMode, 1, 'none fill code 1');
    assert.equal(kwEntry.playState, 1, 'running play state code 1');
  } finally {
    facade.dispose();
  }
});

test('M57 pseudo-element cascade (::before/::after/::selection) and kernel SCT1 content', () => {
  // ::before: higher-specificity .p::before width beats div::before; div::before color applies.
  {
    const box = el('div', { className: 'p' });
    const facade = makeFacade([
      { selector: '.p::before', declarations: [['content', '"hi"'], ['width', '12px']] },
      { selector: 'div::before', declarations: [['width', '4px'], ['color', '#123456']] },
    ]);
    try {
      facade.resolveTree(doc([box]), { viewport: VIEWPORT });
      assert.deepEqual(facade.pseudoElementNames, ['::before'], 'rule-derived pseudo element set');
      assert.deepEqual(facade.getPseudoRules('::before'), [{ pseudoElement: '::before' }], 'getPseudoRules');
      const row = facade.getStyleRecordV2(box, '::before');
      assert.ok(row instanceof Uint32Array && row.length === 128, 'pseudo row 128 words');
      assertWordClose(row, WORD.WIDTH_VALUE, 12, '.p::before [0,1,1] width 12px beats div::before [0,0,2] 4px');
      assertColor(row, WORD.COLOR_R, [0.07058823853731155, 0.20392157137393951, 0.33725491166114807, 1], 'pseudo inherits div::before color #123456');
      assert.deepEqual(facade.getContentInfo(box, '::before'), { kind: 'string', raw: '"hi"', text: 'hi', unsupported: [] });
      assert.deepEqual(facade.getPseudoContent(box, '::before', { viewport: VIEWPORT }), { kind: 'string', raw: '"hi"', text: 'hi', unsupported: [] });
    } finally {
      facade.dispose();
    }
  }

  // ::after with 2em width resolves against the origin element's computed font-size (20px -> 40px).
  {
    const card = el('div', { className: 'card' });
    const facade = makeFacade([
      { selector: '.card', declarations: [['font-size', '20px']] },
      { selector: '.card::after', declarations: [['content', '""'], ['width', '2em']] },
    ]);
    try {
      facade.resolveTree(doc([card]), { viewport: VIEWPORT });
      const row = facade.getStyleRecordV2(card, '::after');
      assert.ok(row instanceof Uint32Array, '::after row present');
      assertWordClose(row, WORD.WIDTH_VALUE, 40, '::after width 2em @ origin 20px = 40px');
      assert.deepEqual(facade.getContentInfo(card, '::after'), { kind: 'string', raw: '""', text: '', unsupported: [] });
      assert.equal(facade.getStyleRecordV2(card, '::before'), null, 'unmatched pseudo ::before returns null');
      assert.equal(facade.getContentInfo(card, '::before'), null, 'unmatched pseudo content is null');
    } finally {
      facade.dispose();
    }
  }

  // ::selection row carries the selectionStyle bit and paint words.
  {
    const sel = el('div', { className: 'sel' });
    const facade = makeFacade([
      { selector: '.sel::selection', declarations: [['color', '#ff0000'], ['background-color', '#ffff00']] },
    ]);
    try {
      facade.resolveTree(doc([sel]), { viewport: VIEWPORT });
      assert.deepEqual(facade.pseudoElementNames, ['::selection'], '::selection in pseudo set');
      const row = facade.getStyleRecordV2(sel, '::selection');
      assert.ok(row instanceof Uint32Array, '::selection row present');
      assert.equal(row[WORD.SCHEMA_REV], 3, 'selection extras row is schema rev3');
      assert.equal((row[WORD.EXTRAS_FLAGS] & (1 << 9)) !== 0, true, 'selectionStyle bit 9 set');
      assertColor(row, WORD.COLOR_R, [1, 0, 0, 1], 'selection color #ff0000');
      assertColor(row, WORD.BG_COLOR_R, [1, 1, 0, 1], 'selection background #ffff00');
    } finally {
      facade.dispose();
    }
  }
});

test('M57 schema rev2/rev3 extras slots: blend/isolation/decoration/outline/radius%/text-gradient/background-clip:text', () => {
  const all = el('div', { className: 'all' });
  const clip = el('div', { className: 'clip' });
  const grad = el('div', { className: 'grad' });
  const plain = el('div', { className: 'plain' });
  const rad = el('div', { className: 'rad' });
  const outlineNone = el('div', { className: 'outline-none' });
  const bogus = el('div', { className: 'bogus' });
  const facade = makeFacade([
    {
      selector: '.all',
      declarations: [
        ['mix-blend-mode', 'multiply'],
        ['isolation', 'isolate'],
        ['text-decoration', 'underline line-through'],
        ['outline', '2px solid red'],
        ['border-top-left-radius', '50%'],
        ['border-bottom-right-radius', '10%'],
      ],
    },
    { selector: '.clip', declarations: [['background-clip', 'text'], ['color', '#204060']] },
    { selector: '.grad', declarations: [['text-gradient', 'linear-gradient(red, blue)']] },
    { selector: '.plain', declarations: [['min-height', '1px']] },
    { selector: '.rad', declarations: [['border-radius', '50%']] },
    { selector: '.outline-none', declarations: [['outline', 'none']] },
    { selector: '.bogus', declarations: [['mix-blend-mode', 'bogus'], ['isolation', 'bogus'], ['width', '10px']] },
  ]);
  try {
    facade.resolveTree(doc([all, clip, grad, plain, rad, outlineNone, bogus]), { viewport: VIEWPORT });
    const side = facade.getStyleRecordV2SideTables();

    const allRow = facade.getStyleRecordV2(all);
    assert.equal(allRow[WORD.SCHEMA_REV], 3, '.all emits schema rev3');
    const flags = allRow[WORD.EXTRAS_FLAGS] >>> 0;
    assert.equal(flags, 666017, 'packed extras flags literal');
    assert.equal(flags & 0x1f, 1, 'mixBlendMode multiply code 1');
    assert.equal((flags >>> 5) & 0x3, 1, 'isolation isolate code 1');
    assert.equal((flags >>> 7) & 0x3, 3, 'text-decoration underline+line-through bits 0b11');
    assert.equal((flags >>> 11) & 0xf, 0b0101, 'radiusPercent TL+BR mask 0b0101');
    assert.equal((flags >>> 15) & 0xf, 4, 'outlineStyle solid code 4');
    assert.notEqual(flags & (1 << 19), 0, 'outlineWidthPresent bit 19');
    assertWordClose(allRow, WORD.RADIUS_TL, 500, 'top-left radius 50%');
    assert.equal(f32Word(allRow, WORD.RADIUS_TR), 0, 'top-right radius 0');
    assertWordClose(allRow, WORD.RADIUS_BR, 100, 'bottom-right radius 10%');
    assert.equal(f32Word(allRow, WORD.RADIUS_BL), 0, 'bottom-left radius 0');

    const clipRow = facade.getStyleRecordV2(clip);
    assert.equal(clipRow[WORD.SCHEMA_REV], 3, 'background-clip:text row is rev3');
    assert.equal(clipRow[WORD.EXTRAS_FLAGS] >>> 0, 1048576, 'word 126 bit 20 only');
    assert.notEqual(clipRow[WORD.EXTRAS_FLAGS] & (1 << 20), 0, 'backgroundClipText bit 20 set');
    assert.equal(facade.getComputedBox(clip).backgroundClip, 'text', 'computed box backgroundClip text');
    assertColor(clipRow, WORD.COLOR_R, [0.125490203499794, 0.250980406999588, 0.3764705955982208, 1], 'clip color #204060');

    const gradRow = facade.getStyleRecordV2(grad);
    assert.equal(gradRow[WORD.SCHEMA_REV], 3, 'text-gradient row is rev3');
    assert.equal(gradRow[WORD.EXTRAS_FLAGS] >>> 0, 1024, 'textGradient presence bit 10 only');
    assert.equal(gradRow[WORD.EXTRAS_REF], 1, 'textGradientRef 1-based row id');
    assert.equal(side.gradients.length, 1, 'one gradients side row interned');

    const plainRow = facade.getStyleRecordV2(plain);
    assert.equal(plainRow[WORD.SCHEMA_REV], 1, 'extras-free row stays schema rev1');
    assert.equal(plainRow[WORD.EXTRAS_FLAGS], 0, 'plain word 126 zero');
    assert.equal(plainRow[WORD.EXTRAS_REF], 0, 'plain word 127 zero');

    const radRow = facade.getStyleRecordV2(rad);
    assert.equal(radRow[WORD.SCHEMA_REV], 3, 'border-radius 50% row is rev3');
    assert.equal(radRow[WORD.EXTRAS_FLAGS] >>> 0, 30720, 'all four corners percent mask 0b1111 << 11');
    for (const word of [WORD.RADIUS_TL, WORD.RADIUS_TR, WORD.RADIUS_BR, WORD.RADIUS_BL]) {
      assertWordClose(radRow, word, 500, `border-radius 50% word ${word}`);
    }

    const outlineNoneRow = facade.getStyleRecordV2(outlineNone);
    assert.equal(outlineNoneRow[WORD.SCHEMA_REV], 1, 'outline:none emits no extras');
    assert.equal(outlineNoneRow[WORD.EXTRAS_FLAGS], 0, 'outline:none flags 0');

    const bogusRow = facade.getStyleRecordV2(bogus);
    assert.equal(bogusRow[WORD.EXTRAS_FLAGS], 0, 'invalid extras keywords fail soft to unset flags');
    assertWordClose(bogusRow, WORD.WIDTH_VALUE, 10, 'sibling width declaration still resolves');
  } finally {
    facade.dispose();
  }
});

test('M57 direct wasm session: raw 128-word rows, UST1 side bytes, rev1/rev2/rev3 background-clip fail-closed', () => {
  const exports = CORE.exports;
  const abi = {
    core: exports.air_core_abi_version() >>> 0,
    style: exports.air_style_abi_version() >>> 0,
    selector: exports.air_style_selector_abi_version() >>> 0,
    selectorQuery: exports.air_style_selector_query_abi_version() >>> 0,
    value: exports.air_style_value_abi_version() >>> 0,
    inline: exports.air_style_inline_abi_version() >>> 0,
  };
  assert.deepEqual(abi, { core: 5, style: 1, selector: 1, selectorQuery: 1, value: 1, inline: 1 }, 'ABI version probes');

  function stageInput(bytes) {
    const ptr = exports.air_style_input_ensure(bytes.length) >>> 0;
    assert.notEqual(ptr, 0, `air_style_input_ensure(${bytes.length}) must return a non-zero pointer`);
    // Refresh the view after ensure: the arena may have grown linear memory.
    new Uint8Array(exports.memory.buffer, ptr, bytes.length).set(bytes);
    return ptr;
  }

  function runRawSession(rulesBytes, treeBytes) {
    const session = exports.air_style_session_new() >>> 0;
    assert.notEqual(session, 0, 'air_style_session_new returns a handle');
    try {
      const rulesPtr = stageInput(rulesBytes);
      const rulesStatus = exports.air_style_register_rules(session, rulesPtr, rulesBytes.length) >>> 0;
      const treePtr = stageInput(treeBytes);
      const treeStatus = exports.air_style_set_tree(session, treePtr, treeBytes.length) >>> 0;
      const status = exports.air_style_resolve(session) >>> 0;
      const nodeCount = exports.air_style_node_count(session) >>> 0;
      const stylesPtr = exports.air_style_styles_ptr(session) >>> 0;
      const errorsPtr = exports.air_style_errors_ptr(session) >>> 0;
      const recomputed = exports.air_style_recomputed_count(session) >>> 0;
      let records = [];
      let errors = [];
      if (nodeCount > 0) {
        const flat = new Uint32Array(exports.memory.buffer, stylesPtr, nodeCount * 128).slice();
        errors = Array.from(new Uint32Array(exports.memory.buffer, errorsPtr, nodeCount));
        records = [];
        for (let i = 0; i < nodeCount; i += 1) records.push(flat.slice(i * 128, (i + 1) * 128));
      }
      const sideLen = exports.air_style_side_bytes_len(session) >>> 0;
      const sidePtr = exports.air_style_side_bytes_ptr(session) >>> 0;
      const sideBytes = sideLen > 0 ? new Uint8Array(exports.memory.buffer, sidePtr, sideLen).slice() : new Uint8Array(0);
      const sideRowCounts = [];
      for (let kind = 0; kind < 12; kind += 1) sideRowCounts.push(exports.air_style_side_row_count(session, kind) >>> 0);
      return { rulesStatus, treeStatus, status, nodeCount, recomputed, records, errors, sideBytes, sideRowCounts };
    } finally {
      exports.air_style_session_free(session);
    }
  }

  // Plain width/color node: raw row bits and UST1 side stream.
  {
    const rules = kernelApr1([{ selector: '.a', declarations: [['width', '10px'], ['color', '#204060']] }]);
    const root = doc([el('div', { className: 'a' })]);
    const tree = encodeTreeV2(root, { viewport: VIEWPORT, schemaRev: 3 });
    const run = runRawSession(rules, tree);
    assert.equal(run.rulesStatus, 0, 'register_rules status 0');
    assert.equal(run.treeStatus, 0, 'set_tree status 0');
    assert.equal(run.status, 0, 'resolve status 0');
    assert.equal(run.nodeCount, 2, 'document + one element');
    assert.deepEqual(run.errors, [0, 0], 'no row errors');
    assert.equal(run.recomputed, 1, 'recomputedCount 1');
    const row = run.records[1];
    assert.equal(row[WORD.SCHEMA_REV], 1, 'plain row schema rev1');
    assert.equal(row[WORD.WIDTH_UNIT], 1, 'width px tag');
    assert.equal(row[WORD.WIDTH_VALUE], 0x41200000, '10.0f32 bits');
    assert.equal(row[WORD.COLOR_R], 0x3e008081, '#204060 r f32 bits');
    assert.equal(run.sideRowCounts.length, 12, '12 side-table row counts');
    assert.ok(run.sideBytes.length > 0, 'UST1 side bytes emitted');
    assert.equal(String.fromCharCode(run.sideBytes[0], run.sideBytes[1], run.sideBytes[2], run.sideBytes[3]), 'UST1', 'UST1 magic');
  }

  // background-clip:text: rev1/rev2 fail closed with row error 2 and zeroed row; rev3 resolves.
  {
    const rules = kernelApr1([
      { selector: '.clip', declarations: [['background-clip', 'text']] },
      { selector: '.plain', declarations: [['color', '#112233']] },
    ]);
    const root = doc([el('div', { className: 'clip' }), el('div', { className: 'plain' })]);
    for (const schemaRev of [1, 2]) {
      const tree = encodeTreeV2(root, { viewport: VIEWPORT, schemaRev });
      const run = runRawSession(rules, tree);
      assert.equal(run.treeStatus, 0, `rev${schemaRev}: tree accepted`);
      assert.equal(run.status, 0, `rev${schemaRev}: resolve status 0`);
      assert.equal(run.nodeCount, 3, `rev${schemaRev}: node count`);
      assert.deepEqual(run.errors, [0, 2, 0], `rev${schemaRev}: clip fails closed with NODE_ERR_UNSUPPORTED (2)`);
      assert.equal(run.records[1].every((word) => word === 0), true, `rev${schemaRev}: errored clip row zeroed`);
      assert.equal(run.records[2][WORD.SCHEMA_REV], 1, `rev${schemaRev}: plain sibling still resolves`);
    }
    const rev3Tree = encodeTreeV2(root, { viewport: VIEWPORT, schemaRev: 3 });
    const rev3Run = runRawSession(rules, rev3Tree);
    assert.equal(rev3Run.treeStatus, 0, 'rev3: tree accepted');
    assert.equal(rev3Run.status, 0, 'rev3: resolve status 0');
    assert.deepEqual(rev3Run.errors, [0, 0, 0], 'rev3: background-clip:text resolves');
    assert.equal(rev3Run.records[1][WORD.SCHEMA_REV], 3, 'rev3: clip row schema 3');
    assert.equal(rev3Run.records[1][WORD.EXTRAS_FLAGS] >>> 0, 1048576, 'rev3: word 126 bit 20');
    assert.equal(rev3Run.records[2][WORD.SCHEMA_REV], 1, 'rev3: plain row stays rev1');
  }
});

test('M57 adapter cross-checks: value-core, inline-core, query-core and provider bind/restore', () => {
  // value-core adapter (values parse kernel only).
  const valueAdapter = createValueCoreAdapter({ exports: CORE.exports, memory: CORE.memory });
  try {
    assert.equal(valueAdapter.name, 'value-core-adapter');
    assert.deepEqual(valueAdapter.parseLength('12px'), { value: 12, unit: 'px' }, 'parseLength 12px');
    assert.deepEqual(valueAdapter.parseLength('50%'), { value: 50, unit: '%' }, 'parseLength 50%');
    assert.deepEqual(valueAdapter.parseLength('2em'), { value: 2, unit: 'em' }, 'parseLength 2em');
    assert.equal(valueAdapter.parseLength('bogus'), null, 'invalid length -> null (non-strict)');
    const color = valueAdapter.parseColor('#204060');
    assertClose(color.r, 0.125490203499794, 'parseColor r');
    assertClose(color.g, 0.250980406999588, 'parseColor g');
    assertClose(color.b, 0.3764705955982208, 'parseColor b');
    assertClose(color.a, 1, 'parseColor a');
    const filters = valueAdapter.parseFilterList('blur(3px) brightness(1.2)');
    assert.deepEqual(filters.map((step) => step.type), ['blur', 'brightness'], 'filter chain types');
    assert.equal(filters[0].value, 3, 'blur 3px');
    assertClose(filters[1].value, 1.2, 'brightness 1.2');
    const matrix = valueAdapter.parseTransform('translate(10px, 20px) rotate(90deg) scale(2, 3)');
    for (const [index, expected] of [0, 2, -3, 0, 10, 20].entries()) {
      assertClose(matrix[index], expected, `value-core transform matrix[${index}]`);
    }
    const transition = valueAdapter.parseTransitionShorthand('opacity 200ms cubic-bezier(0.25, 0.1, 0.75, 0.9)');
    assert.equal(transition.property, 'opacity');
    assertClose(transition.duration, 0.2, 'value-core transition duration');
    assert.equal(transition.timingFunction, 'cubic-bezier(0.25, 0.1, 0.75, 0.9)');
    const animation = valueAdapter.parseAnimationShorthand('spin 1.5s ease-in-out 100ms infinite alternate');
    assert.equal(animation.name, 'spin');
    assert.equal(animation.duration, 1.5);
    assertClose(animation.delay, 0.1, 'value-core animation delay');
    assert.equal(animation.timingFunction, 'ease-in-out');
    assert.equal(animation.iterationCount, 'infinite');
    assert.equal(animation.direction, 'alternate');
  } finally {
    if (typeof valueAdapter.dispose === 'function') valueAdapter.dispose();
  }

  // inline-core adapter (CSS text inline parse kernel).
  const inlineAdapter = createInlineCoreAdapter({ exports: CORE.exports, memory: CORE.memory });
  try {
    assert.equal(inlineAdapter.name, 'inline-core-adapter');
    assert.deepEqual(inlineAdapter.parseCssText('width: 10px; color: #204060;'), [
      ['width', '10px', ''],
      ['color', '#204060', ''],
    ], 'inline parseCssText two longhands');
    assert.deepEqual(inlineAdapter.parseCssText('margin: 1px 2px'), [
      ['marginTop', '1px', ''],
      ['marginRight', '2px', ''],
      ['marginBottom', '1px', ''],
      ['marginLeft', '2px', ''],
    ], 'inline shorthand expansion');
    assert.deepEqual(inlineAdapter.parseCssText('width: 50px !important; color: #204060'), [
      ['width', '50px', 'important'],
      ['color', '#204060', ''],
    ], 'inline !important priority preserved');
    assert.equal(inlineAdapter.validateLonghand('width', '10px'), true, 'valid longhand');
    assert.equal(inlineAdapter.validateLonghand('width', 'bogus('), false, 'invalid longhand rejected');
    assert.equal(inlineAdapter.isDynamic('var(--x)'), true, 'var() dynamic');
    assert.equal(inlineAdapter.isDynamic('10px'), false, 'literal not dynamic');
  } finally {
    inlineAdapter.dispose();
  }

  // query-core adapter: Rust selector query kernel over a VQ1 snapshot.
  const queryAdapter = createQueryCoreAdapter({ core: { exports: CORE.exports, memory: CORE.memory } });
  try {
    assert.ok(queryAdapter !== null, 'query adapter binds to dist selector-query surface');
    assert.equal(queryAdapter.name, 'query-core-adapter');
    const vdoc = createVirtualDocument();
    vdoc.body.innerHTML = '<div id="root" class="wrap item"><ul id="list"><li id="a" class="item card" data-n="1">one</li><li id="b" class="card" data-n="2">two</li><li id="c" class="item card" data-n="3">three</li></ul><p id="note" class="card">note</p></div>';
    const snap = encodeVq1Snapshot(vdoc, { includeRoot: false });
    assert.equal(snap.supported, true, 'VQ1 snapshot encodes');
    const idsOf = (indices) => indices.map((index) => snap.nodes[index].id || snap.nodes[index].tagName);
    const queryAll = (selector) => queryAdapter.runQuery({
      snapshotBytes: snap.bytes,
      programBytes: queryAdapter.programFor(selector),
      mode: QUERY_KERNEL_MODE.ALL,
      nodeCount: snap.nodes.length,
    });
    assert.deepEqual(idsOf(queryAll('#root > ul#list > li.card')), ['a', 'b', 'c'], 'child combinator + compound');
    assert.deepEqual(idsOf(queryAll('li:nth-child(2)')), ['b'], 'nth-child(2)');
    assert.deepEqual(idsOf(queryAll('li:not(.item)')), ['b'], ':not(.item)');
    assert.deepEqual(idsOf(queryAll('li:is(.item, #b)')), ['a', 'b', 'c'], ':is()');
    assert.deepEqual(idsOf(queryAll('ul:has(li#c)')), ['list'], ':has()');
    assert.deepEqual(idsOf(queryAll('li[data-n="2"]')), ['b'], 'attribute equality');
    assert.deepEqual(idsOf(queryAll('li + li')), ['b', 'c'], 'adjacent sibling');
    assert.deepEqual(idsOf(queryAll('p ~ p')), [], 'general sibling non-match');
    assert.deepEqual(idsOf(queryAll('#list > li:last-child')), ['c'], ':last-child');
    const bIndex = snap.nodes.findIndex((node) => node.id === 'b');
    const aIndex = snap.nodes.findIndex((node) => node.id === 'a');
    assert.deepEqual(
      queryAdapter.runQuery({
        snapshotBytes: snap.bytes,
        programBytes: queryAdapter.programFor('li.card:not(.item)'),
        mode: QUERY_KERNEL_MODE.MATCHES,
        targetIndex: bIndex,
        nodeCount: snap.nodes.length,
      }),
      [bIndex],
      'MATCHES mode hits #b',
    );
    assert.deepEqual(
      queryAdapter.runQuery({
        snapshotBytes: snap.bytes,
        programBytes: queryAdapter.programFor('li.card:not(.item)'),
        mode: QUERY_KERNEL_MODE.MATCHES,
        targetIndex: aIndex,
        nodeCount: snap.nodes.length,
      }),
      [],
      'MATCHES mode misses #a',
    );
    assert.deepEqual(
      idsOf(queryAdapter.runQuery({
        snapshotBytes: snap.bytes,
        programBytes: queryAdapter.programFor('li'),
        mode: QUERY_KERNEL_MODE.FIRST,
        nodeCount: snap.nodes.length,
      })),
      ['a'],
      'FIRST mode returns first match',
    );
    assert.deepEqual(
      idsOf(queryAdapter.runQuery({
        snapshotBytes: snap.bytes,
        programBytes: queryAdapter.programFor('ul > li'),
        mode: QUERY_KERNEL_MODE.CLOSEST,
        targetIndex: aIndex,
        nodeCount: snap.nodes.length,
      })),
      ['a'],
      'CLOSEST mode returns the element itself',
    );
    assert.deepEqual(
      idsOf(queryAdapter.runQuery({
        snapshotBytes: snap.bytes,
        programBytes: queryAdapter.programFor('body'),
        mode: QUERY_KERNEL_MODE.CLOSEST,
        targetIndex: aIndex,
        nodeCount: snap.nodes.length,
      })),
      ['BODY'],
      'CLOSEST mode walks up to BODY',
    );
    const program = queryAdapter.programFor('li.card');
    assert.equal(program instanceof Uint8Array, true, 'query CSP1 program bytes');
    assert.equal(String.fromCharCode(program[0], program[1], program[2], program[3]), 'CSP1', 'query program CSP1 magic');
    const programView = new DataView(program.buffer, program.byteOffset, program.byteLength);
    assert.equal(programView.getUint32(4, true), 1, 'query program version');
    assert.equal(programView.getUint32(8, true), 1, 'query program dialect 1');
  } finally {
    queryAdapter.dispose();
  }

  // Provider bind / restore around module-level resolvers (try/finally).
  const priorValueProvider = getValueCoreAdapterProvider();
  const priorInlineProvider = getInlineCoreAdapterProvider();
  const boundValue = createValueCoreAdapter({ exports: CORE.exports, memory: CORE.memory });
  const boundInline = createInlineCoreAdapter({ exports: CORE.exports, memory: CORE.memory });
  try {
    setValueCoreAdapterProvider(boundValue);
    setInlineCoreAdapterProvider(boundInline);
    assert.equal(getValueCoreAdapterProvider(), boundValue, 'value provider bound');
    assert.equal(getInlineCoreAdapterProvider(), boundInline, 'inline provider bound');
    assert.equal(resolveValueCoreAdapter(), boundValue, 'resolveValueCoreAdapter returns bound adapter');
    assert.equal(resolveInlineCoreAdapter(), boundInline, 'resolveInlineCoreAdapter returns bound adapter');
    assert.deepEqual(resolveValueCoreAdapter().parseLength('12px'), { value: 12, unit: 'px' }, 'bound value adapter serves kernel parse');
    assert.equal(resolveInlineCoreAdapter().validateLonghand('width', '10px'), true, 'bound inline adapter serves kernel validate');
  } finally {
    setValueCoreAdapterProvider(priorValueProvider);
    setInlineCoreAdapterProvider(priorInlineProvider);
  }
  assert.equal(getValueCoreAdapterProvider(), priorValueProvider, 'value provider restored');
  assert.equal(getInlineCoreAdapterProvider(), priorInlineProvider, 'inline provider restored');
  if (priorValueProvider === null) assert.equal(resolveValueCoreAdapter(), null, 'unbound value provider resolves null');
  if (priorInlineProvider === null) assert.equal(resolveInlineCoreAdapter(), null, 'unbound inline provider resolves null');
  if (typeof boundValue.dispose === 'function') boundValue.dispose();
  boundInline.dispose();
});

// ---------------------------------------------------------------------------
// T2: negative / fail-closed and hygiene cases
// ---------------------------------------------------------------------------

test('M57 negative: invalid selector text and raw parse statuses fail closed with typed errors', () => {
  const adapter = kernelSelectorAdapter();
  const invalidCorpus = [
    ['', 8, 0, 'Empty selector list'],
    ['   ', 8, 0, 'Empty selector list'],
    ['div >', 1, 5, "Dangling combinator '>'"],
    ['> div', 1, 0, 'Expected a simple selector'],
    ['div,,p', 1, 4, 'Expected a simple selector'],
    ['..a', 1, 1, 'Expected identifier at position 1'],
    ['#', 1, 1, 'Expected identifier'],
    ['[a=', 7, 3, 'Expected attribute value'],
    ['[a="b]', 7, 6, 'Unterminated attribute string'],
    [':not(', 4, 5, 'Unterminated pseudo-class parentheses'],
    [':not()', 8, 6, ':not() requires a selector'],
    [':nth-child(abc)', 6, 15, "Invalid :nth-child() argument 'abc'"],
    ['::', 1, 2, 'Expected identifier'],
    ['div::before.foo', 1, 11, "Unexpected content after pseudo-element '::before'"],
    [':unknown', 3, 8, "Unsupported pseudo-class ':unknown'"],
    [':has()', 8, 6, ':has() requires a selector'],
    [':is()', 8, 5, ':is() requires a selector'],
    ['div::part()', 1, 11, 'Invalid pseudo-element name'],
    ['ns|', 1, 3, 'Namespace separator "|" must be followed by a type or universal selector'],
    ['\\', 5, 0, 'Dangling escape'],
  ];
  for (const [selector, status, position, message] of invalidCorpus) {
    for (const [label, fn] of [
      ['parseSelector', () => adapter.parseSelector(selector)],
      ['parseSelectorList', () => adapter.parseSelectorList(selector)],
    ]) {
      const err = captureThrow(fn);
      assert.ok(err instanceof SelectorError, `${label}(${JSON.stringify(selector)}): throws SelectorError, got ${err && err.name}`);
      assert.equal(err instanceof StyleCoreAdapterError, false, `${label}(${JSON.stringify(selector)}): not adapter error`);
      assert.equal(err.kernelStatus, status, `${label}(${JSON.stringify(selector)}): kernelStatus`);
      assert.equal(err.kernelCode, status, `${label}(${JSON.stringify(selector)}): kernelCode`);
      assert.equal(err.position, position, `${label}(${JSON.stringify(selector)}): UTF-16 position`);
      assert.equal(err.selector, selector, `${label}(${JSON.stringify(selector)}): selector text`);
      assert.equal(err.message, message, `${label}(${JSON.stringify(selector)}): message`);
    }
  }
  // Non-string input and unknown dialect fail closed.
  for (const fn of [() => adapter.parseSelector(42), () => adapter.parseSelectorList(42)]) {
    const err = captureThrow(fn);
    assert.ok(err instanceof SelectorError, 'non-string input throws SelectorError');
    assert.equal(err.message, 'Selector text must be a string');
  }
  const dialectErr = captureThrow(() => adapter.parseSelector('div', 7));
  assert.ok(dialectErr instanceof StyleCoreAdapterError, 'unknown dialect throws StyleCoreAdapterError');
  assert.equal(dialectErr.code, STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS, 'unknown dialect INVALID_OPTIONS');
  assert.match(dialectErr.message, /unknown selector dialect 7/);

  // Raw wasm parse statuses and error slot.
  const exports = CORE.exports;
  const encodeUtf8 = (text) => new TextEncoder().encode(text);
  const stage = (bytes) => {
    const ptr = exports.air_style_input_ensure(bytes.length) >>> 0;
    assert.notEqual(ptr, 0, 'staging pointer non-zero');
    new Uint8Array(exports.memory.buffer, ptr, bytes.length).set(bytes);
    return ptr;
  };
  const rawParse = (text, dialect = 0) => {
    const bytes = encodeUtf8(text);
    const ptr = stage(bytes);
    const status = exports.air_style_selector_parse(ptr, bytes.length, dialect) >>> 0;
    return { status, ptr };
  };
  const readErrorSlot = () => {
    const code = exports.air_style_selector_error_code() >>> 0;
    const position = exports.air_style_selector_error_position() >>> 0;
    const messagePtr = exports.air_style_selector_error_message_ptr() >>> 0;
    const messageLen = exports.air_style_selector_error_message_len() >>> 0;
    let message = '';
    if (messageLen > 0 && messagePtr !== 0) {
      const view = new DataView(exports.memory.buffer, messagePtr, messageLen);
      for (let i = 0; i < messageLen; i += 2) message += String.fromCharCode(view.getUint16(i, true));
    }
    return { code, position, messageLen, message };
  };

  const valid = rawParse('div > span');
  assert.equal(valid.status, 0, 'valid selector status 0');
  const validProgramLen = exports.air_style_selector_program_len() >>> 0;
  assert.ok(validProgramLen > 0, 'valid selector produces CSP1 program');
  assert.equal(String.fromCharCode(...new Uint8Array(exports.memory.buffer, exports.air_style_selector_program_ptr() >>> 0, 4)), 'CSP1', 'raw program magic');

  const bad = rawParse('div >');
  assert.equal(bad.status, 1, 'invalid selector status 1');
  const slot = readErrorSlot();
  assert.equal(slot.code, 1, 'error code slot mirrors status');
  assert.equal(slot.position, 5, 'error position 5');
  assert.equal(slot.messageLen, 46, 'UTF-16 message byte length');
  assert.equal(slot.message, "Dangling combinator '>'", 'error message decoded from UTF-16LE');
  assert.equal(exports.air_style_selector_program_ptr() >>> 0, 0, 'invalid parse clears program pointer');
  assert.equal(exports.air_style_selector_program_len() >>> 0, 0, 'invalid parse clears program length');

  assert.equal(rawParse('div', 7).status, 9, 'unknown dialect status 9');
  assert.equal(rawParse('').status, 8, 'empty selector status 8');
  assert.equal(readErrorSlot().position, 0, 'empty selector error position 0');
  assert.equal(exports.air_style_selector_parse(0xffffff, 10, 0) >>> 0, 11, 'out-of-bounds pointer status 11');
  const alignedBytes = encodeUtf8('div');
  const alignedPtr = stage(alignedBytes);
  assert.equal(exports.air_style_selector_parse(alignedPtr + 1, alignedBytes.length, 0) >>> 0, 12, 'misaligned pointer status 12');
  assert.equal(exports.air_style_selector_parse(alignedPtr, alignedBytes.length, 0) >>> 0, 0, 'aligned pointer parses');

  // Query-dialect raw parse header.
  const queryParsed = rawParse('li > span', 1);
  assert.equal(queryParsed.status, 0, 'query dialect parse status 0');
  const queryProgPtr = exports.air_style_selector_program_ptr() >>> 0;
  const queryProgLen = exports.air_style_selector_program_len() >>> 0;
  const queryView = new DataView(exports.memory.buffer, queryProgPtr, queryProgLen);
  assert.equal(String.fromCharCode(...new Uint8Array(exports.memory.buffer, queryProgPtr, 4)), 'CSP1', 'query program magic');
  assert.equal(queryView.getUint32(8, true), 1, 'query program dialect 1');
});

test('M57 negative: fault-injected export wrappers fail closed (typed error/status, never silent success)', () => {
  const realExports = CORE.exports;
  const realMemory = CORE.memory;

  // WebAssembly export objects are non-writable/non-configurable: wrappers must be plain objects.
  const resolveDesc = Object.getOwnPropertyDescriptor(realExports, 'air_style_resolve');
  assert.equal(resolveDesc.writable, false, 'wasm export air_style_resolve is non-writable');
  assert.equal(resolveDesc.configurable, false, 'wasm export air_style_resolve is non-configurable');
  const memoryDesc = Object.getOwnPropertyDescriptor(realExports, 'memory');
  assert.equal(memoryDesc.writable, false, 'wasm export memory is non-writable');

  const wrapExports = (overrides = {}) => ({ ...realExports, memory: realMemory, ...overrides });

  const ruleBytes = kernelApr1([{ selector: '.a', declarations: [['width', '10px']] }]);
  const node = () => el('div', { className: 'a' });

  // 1) air_style_resolve returns a non-zero status: resolve fails with typed resolver error.
  {
    const exportsObj = wrapExports({ air_style_resolve: () => 7 });
    const facade = createStyleKernelResolver({ exports: exportsObj, memory: realMemory, precompiledRules: ruleBytes });
    try {
      const err = captureThrow(() => facade.resolveTree(doc([node()]), { viewport: VIEWPORT }));
      assert.ok(err instanceof StyleKernelResolverError, 'resolve status 7 throws StyleKernelResolverError');
      assert.equal(err.code, STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED, 'RESOLVE_FAILED code');
      assert.equal(err.status, 7, 'status 7 preserved');
      assert.equal(err.details.status, 7, 'details.status 7');
      assert.match(err.message, /resolve failed with status 7/);
    } finally {
      facade.dispose();
    }
  }

  // 2) air_style_register_rules rejects APR1 bytes: construction fails closed.
  {
    const exportsObj = wrapExports({ air_style_register_rules: () => 2 });
    const err = captureThrow(() => createStyleKernelResolver({
      exports: exportsObj,
      memory: realMemory,
      precompiledRules: ruleBytes,
    }));
    assert.ok(err instanceof StyleKernelResolverError, 'register_rules status 2 throws');
    assert.equal(err.code, STYLE_KERNEL_RESOLVER_ERROR.RULES_INVALID, 'RULES_INVALID');
    assert.equal(err.status, 2, 'status 2 preserved');
    assert.match(err.message, /BAD_MAGIC/);
  }

  // 3) air_style_set_tree rejects the AST1 probe: construction fails closed as ABI unsupported.
  {
    const exportsObj = wrapExports({ air_style_set_tree: () => 105 });
    const err = captureThrow(() => createStyleKernelResolver({
      exports: exportsObj,
      memory: realMemory,
      precompiledRules: ruleBytes,
    }));
    assert.ok(err instanceof StyleKernelResolverError, 'set_tree status 105 throws');
    assert.equal(err.code, STYLE_KERNEL_RESOLVER_ERROR.KERNEL_ABI_UNSUPPORTED, 'KERNEL_ABI_UNSUPPORTED');
    assert.equal(err.status, 105, 'status 105 preserved');
    assert.match(err.message, /BAD_PARENT/);
  }

  // 4) air_style_styles_ptr returns 0 with a non-empty node count: ABI violation propagates.
  {
    const exportsObj = wrapExports({ air_style_styles_ptr: () => 0 });
    const facade = createStyleKernelResolver({ exports: exportsObj, memory: realMemory, precompiledRules: ruleBytes });
    try {
      const err = captureThrow(() => facade.resolveTree(doc([node()]), { viewport: VIEWPORT }));
      assert.ok(err instanceof StyleKernelResolverError, 'null styles_ptr throws');
      assert.equal(err.code, STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED, 'RESOLVE_FAILED');
      assert.equal(err.details.underlyingCode, STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION, 'underlying ABI_VIOLATION preserved');
      assert.match(err.message, /air_style_styles_ptr returned 0 with a non-empty node count/);
    } finally {
      facade.dispose();
    }
  }

  // 5) air_style_session_new returns 0: adapter fails closed with SESSION_ALLOC_FAILED.
  {
    const adapter = createStyleCoreAdapter({
      exports: wrapExports({ air_style_session_new: () => 0 }),
      memory: realMemory,
    });
    try {
      const err = captureThrow(() => adapter.createSession());
      assert.ok(err instanceof StyleCoreAdapterError, 'session alloc failure throws StyleCoreAdapterError');
      assert.equal(err.code, STYLE_CORE_ADAPTER_ERROR.SESSION_ALLOC_FAILED, 'SESSION_ALLOC_FAILED');
      assert.equal(err.details.exportName, 'air_style_session_new');
    } finally {
      adapter.dispose();
    }
  }

  // 6) Selector parse fault: status 1 -> typed SelectorError (never a JS-parsed AST).
  {
    const exportsObj = wrapExports({
      air_style_selector_parse: () => 1,
      air_style_selector_error_code: () => 1,
      air_style_selector_error_position: () => 0xffffffff,
      air_style_selector_error_message_ptr: () => 0,
      air_style_selector_error_message_len: () => 0,
    });
    const adapter = createStyleCoreAdapter({ exports: exportsObj, memory: realMemory });
    try {
      for (const fn of [() => adapter.parseSelector('div > span'), () => adapter.parseSelectorList('div > span')]) {
        const err = captureThrow(fn);
        assert.ok(err instanceof SelectorError, 'selector parse fault throws SelectorError');
        assert.equal(err instanceof StyleCoreAdapterError, false, 'not adapter error');
        assert.equal(err.kernelStatus, 1, 'kernelStatus 1');
        assert.equal(err.kernelCode, 1, 'kernelCode 1');
        assert.equal(err.selector, 'div > span', 'selector text attached');
      }
    } finally {
      adapter.dispose();
    }
  }

  // 7) Selector parse status 12 -> StyleCoreAdapterError ABI_VIOLATION with status.
  {
    const exportsObj = wrapExports({
      air_style_selector_parse: () => 12,
      air_style_selector_error_code: () => 12,
      air_style_selector_error_position: () => 0,
      air_style_selector_error_message_ptr: () => 0,
      air_style_selector_error_message_len: () => 0,
    });
    const adapter = createStyleCoreAdapter({ exports: exportsObj, memory: realMemory });
    try {
      const err = captureThrow(() => adapter.parseSelector('div'));
      assert.ok(err instanceof StyleCoreAdapterError, 'status 12 throws StyleCoreAdapterError');
      assert.equal(err.code, STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION, 'ABI_VIOLATION');
      assert.equal(err.status, 12, 'status 12 preserved');
      assert.equal(err.details.selectorCode, 'SELECTOR_KERNEL_ABI_VIOLATION', 'selector kernel code recorded');
      assert.match(err.message, /misaligned input \(status 12\)/);
    } finally {
      adapter.dispose();
    }
  }

  // 8) Error-slot mismatch after parse status 1 -> ABI violation, not a silent AST.
  {
    const exportsObj = wrapExports({
      air_style_selector_parse: () => 1,
      air_style_selector_error_code: () => 2,
      air_style_selector_error_position: () => 0,
      air_style_selector_error_message_ptr: () => 0,
      air_style_selector_error_message_len: () => 0,
    });
    const adapter = createStyleCoreAdapter({ exports: exportsObj, memory: realMemory });
    try {
      const err = captureThrow(() => adapter.parseSelector('div'));
      assert.ok(err instanceof StyleCoreAdapterError, 'mismatched error slot throws');
      assert.equal(err.code, STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION, 'ABI_VIOLATION');
      assert.match(err.message, /returned 2 after parse status 1/);
    } finally {
      adapter.dispose();
    }
  }

  // 9) Value-core fault: parseLength status 11 -> typed OOB error (non-strict and strict).
  {
    const exportsObj = wrapExports({
      air_style_value_parse_length: () => 11,
      air_style_value_error_code: () => 11,
    });
    const adapter = createValueCoreAdapter({ exports: exportsObj, memory: realMemory });
    for (const options of [undefined, { strict: true }]) {
      const err = captureThrow(() => adapter.parseLength('12px', options));
      assert.ok(err instanceof ValueCoreAdapterError, 'value parse status 11 throws');
      assert.equal(err.code, VALUE_CORE_ADAPTER_ERROR.OOB, 'OOB code');
      assert.equal(err.status, 11, 'status 11 preserved');
      assert.equal(err.details.status, 11, 'details.status 11');
    }
    // ABI mismatch / missing exports / memory mismatch fail closed at construction.
    const abiErr = captureThrow(() => createValueCoreAdapter({
      exports: wrapExports({ air_style_value_abi_version: () => 2 }),
      memory: realMemory,
    }));
    assert.ok(abiErr instanceof ValueCoreAdapterError && abiErr.code === VALUE_CORE_ADAPTER_ERROR.ABI_MISMATCH, 'value ABI mismatch');
    const missingErr = captureThrow(() => createValueCoreAdapter({ exports: { memory: realMemory }, memory: realMemory }));
    assert.ok(missingErr instanceof ValueCoreAdapterError && missingErr.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS, 'value missing exports');
    const memoryErr = captureThrow(() => createValueCoreAdapter({ exports: realExports, memory: {} }));
    assert.ok(memoryErr instanceof ValueCoreAdapterError && memoryErr.code === VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID, 'value memory mismatch');
    // Strict invalid text on the real adapter throws INVALID_VALUE, non-strict returns null.
    const realValue = createValueCoreAdapter({ exports: realExports, memory: realMemory });
    const strictErr = captureThrow(() => realValue.parseLength('bogus', { strict: true }));
    assert.ok(strictErr instanceof ValueCoreAdapterError && strictErr.code === VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE, 'strict invalid length');
    assert.equal(strictErr.status, 2, 'invalid status 2');
    assert.equal(realValue.parseLength('bogus'), null, 'non-strict invalid length -> null');
  }

  // 10) Query-core faults: ABI mismatches, partial surface, query status, parse faults, invalid args.
  {
    const queryAbiErr = captureThrow(() => createQueryCoreAdapter({
      core: { exports: wrapExports({ air_style_selector_query_abi_version: () => 9 }), memory: realMemory },
    }));
    assert.ok(queryAbiErr instanceof QueryCoreAdapterError, 'query abi mismatch throws');
    assert.equal(queryAbiErr.code, QUERY_CORE_ADAPTER_ERROR.QUERY_ABI_VERSION_MISMATCH, 'QUERY_ABI_VERSION_MISMATCH');
    const selectorAbiErr = captureThrow(() => createQueryCoreAdapter({
      core: { exports: wrapExports({ air_style_selector_abi_version: () => 9 }), memory: realMemory },
    }));
    assert.ok(selectorAbiErr instanceof QueryCoreAdapterError, 'selector abi mismatch throws');
    assert.equal(selectorAbiErr.code, QUERY_CORE_ADAPTER_ERROR.SELECTOR_ABI_VERSION_MISMATCH, 'SELECTOR_ABI_VERSION_MISMATCH');
    const partialErr = captureThrow(() => createQueryCoreAdapter({
      core: {
        exports: {
          air_style_selector_query: realExports.air_style_selector_query,
          air_style_input_ensure: realExports.air_style_input_ensure,
          memory: realMemory,
        },
        memory: realMemory,
      },
    }));
    assert.ok(partialErr instanceof QueryCoreAdapterError, 'partial query surface throws');
    assert.equal(partialErr.code, QUERY_CORE_ADAPTER_ERROR.INVALID_EXPORTS, 'INVALID_EXPORTS');

    const vdoc = createVirtualDocument();
    vdoc.body.innerHTML = '<div id="r"><span id="s" class="a">x</span></div>';
    const snap = encodeVq1Snapshot(vdoc, { includeRoot: false });

    const rejected = createQueryCoreAdapter({
      core: { exports: wrapExports({ air_style_selector_query: () => 12 }), memory: realMemory },
    });
    try {
      const err = captureThrow(() => rejected.runQuery({
        snapshotBytes: snap.bytes,
        programBytes: rejected.programFor('span.a'),
        mode: QUERY_KERNEL_MODE.ALL,
        nodeCount: snap.nodes.length,
      }));
      assert.ok(err instanceof QueryCoreAdapterError, 'query status 12 throws');
      assert.equal(err.code, QUERY_CORE_ADAPTER_ERROR.QUERY_REJECTED, 'QUERY_REJECTED');
      assert.equal(err.status, 12, 'status 12');
      assert.equal(err.statusName, 'MISALIGNED', 'statusName MISALIGNED');
      assert.match(err.message, /rejected with status 12 \(MISALIGNED\)/);
    } finally {
      rejected.dispose();
    }

    const parseFault12 = createQueryCoreAdapter({
      core: {
        exports: wrapExports({
          air_style_selector_parse: () => 12,
          air_style_selector_error_code: () => 12,
          air_style_selector_error_position: () => 0,
          air_style_selector_error_message_ptr: () => 0,
          air_style_selector_error_message_len: () => 0,
        }),
        memory: realMemory,
      },
    });
    try {
      const err = captureThrow(() => parseFault12.compileSelector('span.a'));
      assert.ok(err instanceof QueryCoreAdapterError, 'query parse status 12 throws');
      assert.equal(err.code, QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSE_FAILED, 'SELECTOR_PARSE_FAILED');
      assert.match(err.message, /misaligned input \(status 12\)/);
    } finally {
      parseFault12.dispose();
    }

    const parseFault1 = createQueryCoreAdapter({
      core: {
        exports: wrapExports({
          air_style_selector_parse: () => 1,
          air_style_selector_error_code: () => 1,
          air_style_selector_error_position: () => 3,
          air_style_selector_error_message_ptr: () => 0,
          air_style_selector_error_message_len: () => 0,
        }),
        memory: realMemory,
      },
    });
    try {
      const err = captureThrow(() => parseFault1.compileSelector('span.a'));
      assert.ok(err instanceof QueryCoreAdapterError, 'query parse status 1 throws');
      assert.equal(err.code, QUERY_CORE_ADAPTER_ERROR.SELECTOR_SYNTAX, 'SELECTOR_SYNTAX');
      assert.equal(err.selector, 'span.a', 'selector attached');
      assert.equal(err.position, 3, 'position attached');
      assert.equal(err.kernelStatus, 1, 'kernelStatus attached');
    } finally {
      parseFault1.dispose();
    }

    const realQuery = createQueryCoreAdapter({ core: { exports: realExports, memory: realMemory } });
    try {
      const syntaxErr = captureThrow(() => realQuery.compileSelector('span >'));
      assert.ok(syntaxErr instanceof QueryCoreAdapterError, 'invalid query selector throws');
      assert.equal(syntaxErr.code, QUERY_CORE_ADAPTER_ERROR.SELECTOR_SYNTAX, 'real query syntax error');
      assert.match(syntaxErr.message, /ends with a combinator/);
      const argErr = captureThrow(() => realQuery.runQuery({
        snapshotBytes: snap.bytes,
        programBytes: new Uint8Array(0),
        mode: QUERY_KERNEL_MODE.ALL,
      }));
      assert.ok(argErr instanceof QueryCoreAdapterError && argErr.code === QUERY_CORE_ADAPTER_ERROR.INVALID_ARGUMENT, 'empty program rejected');
      const modeErr = captureThrow(() => realQuery.runQuery({
        snapshotBytes: snap.bytes,
        programBytes: realQuery.programFor('span.a'),
        mode: 9,
      }));
      assert.ok(modeErr instanceof QueryCoreAdapterError && modeErr.code === QUERY_CORE_ADAPTER_ERROR.INVALID_ARGUMENT, 'invalid mode rejected');
    } finally {
      realQuery.dispose();
    }
    const disposedErr = captureThrow(() => realQuery.compileSelector('span'));
    assert.ok(disposedErr instanceof QueryCoreAdapterError && disposedErr.code === QUERY_CORE_ADAPTER_ERROR.DISPOSED, 'disposed query adapter fails closed');
  }

  // 11) Inline-core faults.
  {
    const abiErr = captureThrow(() => createInlineCoreAdapter({
      exports: wrapExports({ air_style_inline_abi_version: () => 2 }),
      memory: realMemory,
    }));
    assert.ok(abiErr instanceof InlineCoreAdapterError && abiErr.code === INLINE_CORE_ADAPTER_ERROR.ABI_MISMATCH, 'inline ABI mismatch');
    const missingErr = captureThrow(() => createInlineCoreAdapter({ exports: { memory: realMemory }, memory: realMemory }));
    assert.ok(missingErr instanceof InlineCoreAdapterError && missingErr.code === INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS, 'inline missing exports');
    const faultAdapter = createInlineCoreAdapter({
      exports: wrapExports({ air_style_inline_parse_css_text: () => 12 }),
      memory: realMemory,
    });
    const parseErr = captureThrow(() => faultAdapter.parseCssText('width: 10px'));
    assert.ok(parseErr instanceof InlineCoreAdapterError && parseErr.code === INLINE_CORE_ADAPTER_ERROR.MISALIGNED, 'inline misaligned fault');
    faultAdapter.dispose();
    const disposedErr = captureThrow(() => faultAdapter.parseCssText('width: 10px'));
    assert.ok(disposedErr instanceof InlineCoreAdapterError && disposedErr.code === INLINE_CORE_ADAPTER_ERROR.DISPOSED, 'inline disposed fails closed');
  }
});

test('M57 negative: kernel row errors and facade lifecycle fail closed', () => {
  // Typed row errors: env(no-such-var) -> UNSUPPORTED (2); non-representable -> (1).
  {
    const ok = el('div', { className: 'ok' });
    const unsupported = el('div', { className: 'bad' });
    const facade = makeFacade([
      { selector: '.ok', declarations: [['width', '10px']] },
      { selector: '.bad', declarations: [['padding-left', 'env(no-such-var)']] },
    ]);
    try {
      const root = doc([ok, unsupported]);
      const strictErr = captureThrow(() => facade.resolveTree(root, { viewport: VIEWPORT }));
      assert.ok(strictErr instanceof StyleKernelResolverError, 'strict resolve throws on row error');
      assert.equal(strictErr.code, STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED, 'NODE_UNSUPPORTED');
      assert.equal(strictErr.details.rowErrorCode, 2, 'row error code 2');
      assert.equal(strictErr.details.nodeIndex, 2, 'node index 2');
      assert.equal(strictErr.details.nodeErrors.length, 1, 'one node error');

      const soft = facade.resolveTree(root, { viewport: VIEWPORT, allowNodeErrors: true });
      assert.equal(soft.nodeErrors.length, 1, 'soft resolve collects one error');
      assert.equal(soft.nodeErrors[0].code, 2, 'soft node error code 2');
      assert.equal(soft.nodeErrors[0].name, 'UNSUPPORTED', 'soft node error name');
      assert.equal(soft.nodeErrors[0].errorCode, STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED, 'soft node error errorCode');
      assert.equal(facade.getStyleRecordV2(unsupported), null, 'errored row maps to null');
      const record = facade.getStyleRecordV2Error(unsupported);
      assert.ok(record && record.code === 2 && record.kind === 'element', 'getStyleRecordV2Error reports row error 2');
      assert.equal(facade.resolveNode(unsupported, { viewport: VIEWPORT, allowNodeErrors: true }), null, 'resolveNode null under allowNodeErrors');
      const okRow = facade.getStyleRecordV2(ok);
      assertWordClose(okRow, WORD.WIDTH_VALUE, 10, 'healthy sibling row intact');
    } finally {
      facade.dispose();
    }
  }
  {
    const bad = el('div', { className: 'bad-nonrep' });
    const facade = makeFacade([
      { selector: '.bad-nonrep', declarations: [['background-image', 'linear-gradient(red, blue)'], ['background-repeat', 'bogus']] },
    ]);
    try {
      const strictErr = captureThrow(() => facade.resolveTree(doc([bad]), { viewport: VIEWPORT }));
      assert.ok(strictErr instanceof StyleKernelResolverError, 'non-representable throws');
      assert.equal(strictErr.code, STYLE_KERNEL_RESOLVER_ERROR.NODE_NON_REPRESENTABLE, 'NODE_NON_REPRESENTABLE');
      assert.equal(strictErr.details.rowErrorCode, 1, 'row error code 1');
      const soft = facade.resolveTree(doc([bad]), { viewport: VIEWPORT, allowNodeErrors: true });
      assert.equal(soft.nodeErrors[0].name, 'NON_REPRESENTABLE', 'NON_REPRESENTABLE name');
      assert.equal(facade.getStyleRecordV2Error(bad).code, 1, 'typed error record code 1');
    } finally {
      facade.dispose();
    }
  }

  // Unsupported facade methods stay fail-closed; the resolver view hides them.
  {
    const facade = makeFacade([{ selector: '.a', declarations: [['width', '1px']] }]);
    try {
      const unsupported = ['getBoxExtras', 'getTableSpan', 'getCalcLengths', 'getSideTables', 'setRules'];
      for (const method of unsupported) {
        const err = captureThrow(() => facade[method]());
        assert.ok(err instanceof StyleKernelResolverError, `${method} throws`);
        assert.equal(err.code, STYLE_KERNEL_RESOLVER_ERROR.UNSUPPORTED_METHOD, `${method} UNSUPPORTED_METHOD`);
        assert.equal(err.details.method, method, `${method} details.method`);
      }
      const view = createStyleKernelResolverView(facade);
      assert.equal(typeof view.getMathLengthDecomps, 'function', 'view exposes getMathLengthDecomps');
      assert.equal('styleKernelMode' in view, false, 'view does not expose the removed styleKernelMode getter');
      assert.equal(view.styleKernelMode, undefined, 'removed view.styleKernelMode reads undefined');
      assert.equal(view.kernelFacade, facade, 'view keeps kernel facade identity');
      for (const method of unsupported) {
        assert.equal(method in view, false, `view hides ${method}`);
        assert.equal(view[method], undefined);
      }
      const box = el('div', { className: 'a' });
      facade.resolveTree(doc([box]), { viewport: VIEWPORT });
      const viewRow = view.resolveNode(box, { viewport: VIEWPORT });
      const facadeRow = facade.getStyleRecordV2(box);
      assert.deepEqual(Array.from(viewRow), Array.from(facadeRow), 'view.resolveNode equals facade row');
      assertWordClose(viewRow, WORD.WIDTH_VALUE, 1, 'view row width 1px');

      // Lifecycle fail-closed through the view: resolves on the live kernel
      // facade before dispose, throws the kernel-common DISPOSED error after.
      assert.equal(facade.dispose(), true, 'view lifecycle: first dispose returns true');
      const viewNodeErr = captureThrow(() => view.resolveNode(box, { viewport: VIEWPORT }));
      assert.ok(viewNodeErr instanceof StyleKernelResolverError, 'view.resolveNode after dispose throws StyleKernelResolverError');
      assert.equal(viewNodeErr.code, STYLE_KERNEL_RESOLVER_ERROR.DISPOSED, 'view.resolveNode after dispose is DISPOSED');
      assert.equal(viewNodeErr.details.operation, 'resolveNode', 'view.resolveNode after dispose details.operation');
      const viewTreeErr = captureThrow(() => view.resolveTree(doc([box]), { viewport: VIEWPORT }));
      assert.ok(viewTreeErr instanceof StyleKernelResolverError, 'view.resolveTree after dispose throws StyleKernelResolverError');
      assert.equal(viewTreeErr.code, STYLE_KERNEL_RESOLVER_ERROR.DISPOSED, 'view.resolveTree after dispose is DISPOSED');
      assert.equal(viewTreeErr.details.operation, 'resolve', 'view.resolveTree after dispose details.operation');
    } finally {
      facade.dispose();
    }
  }

  // Facade option validation and lifecycle fail closed.
  {
    const rules = kernelApr1([{ selector: '.a', declarations: [['width', '1px']] }]);
    const expectCode = (fn, code, label) => {
      const err = captureThrow(fn);
      assert.ok(err instanceof StyleKernelResolverError, `${label}: throws StyleKernelResolverError, got ${err && err.name}`);
      assert.equal(err.code, code, `${label}: code`);
      return err;
    };
    expectCode(() => createStyleKernelResolver({ precompiledRules: rules }), STYLE_KERNEL_RESOLVER_ERROR.KERNEL_REQUIRED, 'no binding');
    expectCode(() => createStyleKernelResolver(null), STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS, 'null options');
    expectCode(() => createStyleKernelResolver({ wasmBytes: DIST_V5_BYTES, core: CORE, precompiledRules: rules }), STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS, 'mixed wasm source and binding');
    expectCode(() => createStyleKernelResolver({ core: CORE }), STYLE_KERNEL_RESOLVER_ERROR.RULES_REQUIRED, 'missing rules');
    const badRules = rules.slice();
    badRules[0] = 0x58;
    expectCode(() => createStyleKernelResolver({ core: CORE, precompiledRules: badRules }), STYLE_KERNEL_RESOLVER_ERROR.RULES_INVALID, 'bad APR1 magic');
    expectCode(() => createStyleKernelResolver({ core: CORE, precompiledRules: rules, defaultFontSize: 0 }), STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS, 'invalid defaultFontSize');
    expectCode(() => createStyleKernelResolver({ core: CORE, precompiledRules: rules, includeBaseHideRules: 'yes' }), STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS, 'non-boolean includeBaseHideRules');
    expectCode(() => createStyleKernelResolver({ core: CORE, precompiledRules: rules, pseudoElements: ['not a pseudo'] }), STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS, 'invalid pseudoElements');

    const facade = createStyleKernelResolver({ core: CORE, precompiledRules: rules });
    try {
      assert.equal(facade.getStyleRecordV2(el('div', { className: 'a' })), null, 'unresolved node row is null');
      expectCode(() => facade.resolveTree(null, { viewport: VIEWPORT }), STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS, 'null resolve root');
      expectCode(() => facade.resolveTree(doc([el('div', { className: 'a' })]), { viewport: VIEWPORT, pseudoStates: ['bogus-state'] }), STYLE_KERNEL_RESOLVER_ERROR.TREE_INVALID, 'unknown global pseudo state');
      assert.equal(facade.dispose(), true, 'first dispose returns true');
      assert.equal(facade.dispose(), false, 'second dispose returns false');
      assert.equal(facade.disposed, true, 'disposed flag');
      expectCode(() => facade.resolveTree(doc([el('div')]), { viewport: VIEWPORT }), STYLE_KERNEL_RESOLVER_ERROR.DISPOSED, 'resolveTree after dispose');
      expectCode(() => facade.resolveNode(el('div'), { viewport: VIEWPORT }), STYLE_KERNEL_RESOLVER_ERROR.DISPOSED, 'resolveNode after dispose');
      expectCode(() => facade.expandDirty([]), STYLE_KERNEL_RESOLVER_ERROR.DISPOSED, 'expandDirty after dispose');
    } finally {
      facade.dispose();
    }
  }
});

test('M57 hygiene: dist pin, determinism, LF and no values/resolver imports', () => {
  const exports = CORE.exports;

  // Committed dist pin: sha256 matches manifest, 0 imports, 322 exports (321 functions).
  const manifest = JSON.parse(readFileSync(DIST_V5_MANIFEST_PATH, 'utf8'));
  const sha256 = createHash('sha256').update(DIST_V5_BYTES).digest('hex');
  assert.equal(sha256, manifest.files[0].sha256, 'dist sha256 matches wasm-core-pack manifest');
  assert.deepEqual(Array.from(DIST_V5_BYTES.slice(0, 8)), [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00], 'wasm magic + version 1');
  assert.deepEqual(WebAssembly.Module.imports(DIST_V5_MODULE), [], 'dist has 0 imports');
  const exportInfo = WebAssembly.Module.exports(DIST_V5_MODULE);
  assert.equal(exportInfo.length, 325, '325 total exports');
  assert.equal(exportInfo.filter((entry) => entry.kind === 'function').length, 324, '324 functions');
  assert.equal(exportInfo.filter((entry) => entry.kind === 'memory').length, 1, '1 memory export');
  const exportNames = exportInfo.map((entry) => entry.name);
  assert.ok(exportNames.some((name) => name.startsWith('air_style_extras_')), 'M591 air_style_extras_* exports are present in this wasm');
  for (const required of [
    'air_style_session_new', 'air_style_session_free', 'air_style_input_ensure', 'air_style_input_ptr',
    'air_style_register_rules', 'air_style_set_tree', 'air_style_resolve',
    'air_style_node_count', 'air_style_styles_ptr', 'air_style_errors_ptr',
    'air_style_selector_parse', 'air_style_selector_query', 'air_style_selector_query_program_ensure',
    'air_style_value_parse_color', 'air_style_inline_parse_css_text', 'air_style_content_count',
    'air_core_abi_version', 'air_core_capabilities',
  ]) {
    assert.ok(exportNames.includes(required), `required export ${required} present`);
  }
  assert.equal(exports.air_core_abi_version() >>> 0, 5, 'core ABI 5');
  assert.equal(exports.air_style_abi_version() >>> 0, 1, 'style kernel ABI 1');

  // Determinism: two fresh facades and repeated resolves produce byte-identical rows and side tables.
  {
    const rules = [
      { selector: '.d', declarations: [['width', '9px'], ['color', '#204060'], ['transform', 'rotate(30deg)'], ['transition', 'opacity 100ms linear'], ['border-radius', '50%']] },
    ];
    const makeNode = () => el('div', { className: 'd' });
    const runs = [];
    for (let pass = 0; pass < 2; pass += 1) {
      const node = makeNode();
      const facade = makeFacade(rules);
      try {
        facade.resolveTree(doc([node]), { viewport: VIEWPORT });
        const row = Array.from(facade.getStyleRecordV2(node));
        const side = JSON.stringify(facade.getStyleRecordV2SideTables());
        facade.invalidateAll();
        facade.resolveTree(doc([node]), { viewport: VIEWPORT });
        const rowAgain = Array.from(facade.getStyleRecordV2(node));
        assert.deepEqual(rowAgain, row, `pass ${pass}: repeated resolve byte-identical`);
        runs.push({ row, side });
      } finally {
        facade.dispose();
      }
    }
    assert.deepEqual(runs[0].row, runs[1].row, 'fresh facade rows identical across passes');
    assert.equal(runs[0].side, runs[1].side, 'fresh facade side tables identical across passes');
    assert.equal(runs[0].row[WORD.WIDTH_UNIT], 1, 'deterministic width px tag');
    assertWordClose(runs[0].row, WORD.WIDTH_VALUE, 9, 'deterministic width 9px');
  }

  // Source hygiene: this test and the kernel-only modules import no JS oracle.
  const oracleClassToken = ['Style', 'Resolver'].join('');
  const importSpecifiers = (source) => Array.from(
    source.matchAll(/from\s+['"]([^'"]+)['"]/g),
    (match) => match[1],
  );
  const selfSource = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.equal(selfSource.includes('\r'), false, 'test file is LF-only (0 CR)');
  const selfSpecifiers = importSpecifiers(selfSource);
  assert.equal(selfSpecifiers.some((spec) => /(^|\/)values\.mjs$/.test(spec)), false, 'test file does not import values.mjs');
  assert.equal(selfSpecifiers.some((spec) => /(^|\/)resolver\.mjs$/.test(spec)), false, 'test file does not import resolver.mjs');
  assert.equal(selfSource.includes(oracleClassToken), false, 'test file does not reference the JS oracle class');
  for (const relPath of [
    '../../src/air-style/kernel-resolver.mjs',
    '../../src/air-style/style-core-adapter.mjs',
    '../../src/air-style/kernel-common.mjs',
  ]) {
    const source = readFileSync(fileURLToPath(new URL(relPath, import.meta.url)), 'utf8');
    const specifiers = importSpecifiers(source);
    assert.equal(source.includes('\r'), false, `${relPath}: LF-only`);
    assert.equal(specifiers.some((spec) => /(^|\/)values\.mjs$/.test(spec)), false, `${relPath}: no values.mjs import`);
    assert.equal(specifiers.some((spec) => /(^|\/)resolver\.mjs$/.test(spec)), false, `${relPath}: no resolver.mjs import`);
    if (!relPath.endsWith('style-core-adapter.mjs')) {
      assert.equal(source.includes(oracleClassToken), false, `${relPath}: no JS oracle class reference`);
    }
  }
});
