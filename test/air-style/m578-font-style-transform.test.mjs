import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
  ValueCoreAdapterError,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';
import { SIDE_TABLE_REF_WORD } from '../../src/air-contracts/style-side-tables.mjs';
import { SIDE_V2_FONT_STYLE } from '../../src/air-contracts/style-side-tables-core.mjs';
import { decodeStyleRecordV2Fields } from '../../src/air-style/style-record-v2-emit.mjs';
import { append, doc, el, textNode } from './helpers.mjs';

const VP = { width: 1000, height: 800 };
const CORE_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);
const coreExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_PATH))),
  {},
).exports;
const valueAdapter = createValueCoreAdapter({ exports: coreExports, memory: coreExports.memory });
const parseFontStyle = (text) => valueAdapter.parseFontStyle(text);
const expandShorthand = (prop, value) => valueAdapter.expandShorthand(prop, value);
const initialProvider = getValueCoreAdapterProvider();
before(() => {
  setValueCoreAdapterProvider(() => valueAdapter);
});
after(() => {
  setValueCoreAdapterProvider(initialProvider);
});

function resolve(nodes, rules = [], options = {}) {
  const harness = createKernelTestHarness(rules, options);
  const res = harness.resolveTree(doc(nodes), { viewport: VP });
  return { harness, res };
}

function nearMatrix(actual, expected, label = 'matrix') {
  assert.ok(Array.isArray(actual), `${label} present`);
  assert.equal(actual.length, 6);
  for (let i = 0; i < 6; i += 1) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) < 1e-5,
      `${label}[${i}] ${actual[i]} != ${expected[i]}`,
    );
  }
}

test('m578 parseFontStyle accepts normal italic oblique and oblique angle', () => {
  assert.equal(parseFontStyle('normal'), 'normal');
  assert.equal(parseFontStyle('ITALIC'), 'italic');
  assert.equal(parseFontStyle('oblique'), 'oblique');
  assert.equal(parseFontStyle('oblique 10deg'), 'oblique');
  assert.equal(parseFontStyle(' oblique -0.25turn '), 'oblique');
  assert.equal(parseFontStyle('banana'), null);
  assert.equal(parseFontStyle('oblique 10deg 40deg'), null);
  assert.equal(parseFontStyle(''), null);
  // Non-string input fails closed with a typed kernel adapter error.
  assert.throws(
    () => parseFontStyle(null),
    (error) => error instanceof ValueCoreAdapterError
      && error.code === 'VALUE_CORE_ADAPTER_INPUT_INVALID',
  );
  assert.throws(
    () => parseFontStyle(42),
    (error) => error instanceof ValueCoreAdapterError
      && error.code === 'VALUE_CORE_ADAPTER_INPUT_INVALID',
  );
});

test('m578 font shorthand keeps oblique angle without breaking expansion', () => {
  const expanded = expandShorthand('font', 'oblique 10deg bold 16px/1.5 Arial, sans-serif');
  assert.ok(expanded);
  assert.equal(expanded['font-style'], 'oblique');
  assert.equal(expanded['font-weight'], 'bold');
  assert.equal(expanded['font-size'], '16px');
  assert.equal(expanded['line-height'], '1.5');
});

test('m578 font-style cascades, inherits and resets through inherit initial unset', () => {
  const child = el('span');
  const grandchild = el('b', { style: { fontStyle: 'inherit' } });
  const reset = el('span', { className: 'reset' });
  const unsetNode = el('span', { className: 'unsetnode' });
  const parent = el('div', {
    className: 'it',
    children: [child, reset, unsetNode],
  });
  append(child, grandchild);
  const { harness } = resolve([parent], [
    { selector: '.it', declarations: { fontStyle: 'italic' } },
    { selector: '.reset', declarations: { fontStyle: 'initial' } },
    { selector: '.unsetnode', declarations: { fontStyle: 'unset' } },
  ]);
  try {
    assert.equal(harness.getComputedBox(parent).fontStyle, 'italic');
    assert.equal(harness.getComputedBox(child).fontStyle, 'italic');
    assert.equal(harness.getComputedBox(grandchild).fontStyle, 'italic');
    assert.equal(harness.getComputedBox(reset).fontStyle, 'normal');
    assert.equal(harness.getComputedBox(unsetNode).fontStyle, 'italic');
  } finally {
    harness.dispose();
  }
});

test('m578 invalid font-style is ignored so a valid lower declaration wins', () => {
  const node = el('div', { className: 'good bad' });
  const { harness } = resolve([node], [
    { selector: '.good', declarations: { fontStyle: 'oblique' } },
    { selector: '.bad', declarations: { fontStyle: 'banana' } },
  ]);
  try {
    assert.equal(harness.getComputedBox(node).fontStyle, 'oblique');
  } finally {
    harness.dispose();
  }
});

test('m578 italic font-style reaches the textExtras side row and the record stays 128 words', () => {
  const node = el('div', { className: 'ft' });
  const { harness, res } = resolve([node], [
    {
      selector: '.ft',
      declarations: { fontStyle: 'italic', fontWeight: 'bold', fontSize: '20px', lineHeight: '1.5' },
    },
  ]);
  try {
    assert.equal(harness.getComputedBox(node).fontStyle, 'italic');
    const rec = res.stylesV2.get(node);
    assert.equal(rec.length, STYLE_RECORD_V2_STRIDE_WORDS);
    assert.equal(STYLE_RECORD_V2_STRIDE_WORDS, 128);
    assert.equal(rec.byteLength, 128 * 4);
    assert.notEqual(rec[SIDE_TABLE_REF_WORD.textExtras] >>> 0, 0);
    assert.equal(
      decodeStyleRecordV2Fields(rec, res.sideTablesV2).side.textExtras.fontStyle,
      SIDE_V2_FONT_STYLE.italic,
      'italic fontStyle side-table code',
    );
  } finally {
    harness.dispose();
  }
});

test(
  'm578 font shorthand italic reaches box extras (kernel gap: no `font` shorthand expansion)',
  { todo: 'style kernel has no `font` shorthand expansion (expand_shorthand lacks "font"); expandShorthand through the value core adapter covers the value side' },
  () => {
    const node = el('div', { className: 'ft' });
    const { harness } = resolve([node], [
      { selector: '.ft', declarations: { font: 'italic bold 20px/1.5 Arial, sans-serif' } },
    ]);
    try {
      assert.equal(harness.getComputedBox(node).fontStyle, 'italic');
    } finally {
      harness.dispose();
    }
  },
);

test('m578 font-style on pseudo element and unresolved nodes', () => {
  const node = el('div', { className: 'p' });
  const { harness } = resolve([node], [
    { selector: '.p::before', declarations: { fontStyle: 'italic', content: '"x"' } },
  ]);
  try {
    harness.resolvePseudo(node, '::before', { viewport: VP });
    assert.equal(harness.getComputedBox(node, '::before').fontStyle, 'italic');
    assert.equal(harness.getComputedBox(node, '!!'), null);
    assert.equal(harness.getComputedBox(null), null);
    assert.equal(harness.getComputedBox(textNode('hi')), null);
  } finally {
    harness.dispose();
  }
});

test('m578 UA defaults italicize em and i only and ignore author overrides', () => {
  const em = el('em');
  const i = el('i');
  const span = el('span');
  const plain = resolve([em, i, span]);
  try {
    assert.equal(plain.harness.getComputedBox(em).fontStyle, 'italic');
    assert.equal(plain.harness.getComputedBox(i).fontStyle, 'italic');
    assert.equal(plain.harness.getComputedBox(span).relevant, false);
  } finally {
    plain.harness.dispose();
  }

  const styled = el('em', { style: { fontStyle: 'normal' } });
  const overridden = resolve([styled]);
  try {
    assert.equal(overridden.harness.getComputedBox(styled).fontStyle, 'normal');
    assert.equal(overridden.harness.getComputedBox(styled).relevant, false);
  } finally {
    overridden.harness.dispose();
  }

  const offEm = el('em');
  const disabled = resolve([offEm], [], { uaDefaults: false });
  try {
    assert.equal(disabled.harness.getComputedBox(offEm).relevant, false);
    assert.equal(disabled.harness.getComputedBox(offEm).fontStyle, 'normal');
  } finally {
    disabled.harness.dispose();
  }
});

test('m578 UA small sub sup scale font-size and sub sup reset line-height', () => {
  const small = el('small');
  const sub = el('sub');
  const sup = el('sup');
  const parent = el('div', { style: { fontSize: '24px', lineHeight: '32px' }, children: [small, sub, sup] });
  const { harness, res } = resolve([parent]);
  try {
    const f = (node) => decodeStyleRecordV2Fields(res.stylesV2.get(node), res.sideTablesV2).scalars.fontSize.value;
    assert.ok(Math.abs(f(small) - 20) < 1e-4, `small ${f(small)}`);
    assert.ok(Math.abs(f(sub) - 20) < 1e-4, `sub ${f(sub)}`);
    assert.ok(Math.abs(f(sup) - 20) < 1e-4, `sup ${f(sup)}`);
    const subDec = decodeStyleRecordV2Fields(res.stylesV2.get(sub), res.sideTablesV2);
    assert.equal(subDec.lineHeight.kind, 2, 'sub line-height normal kind');
    assert.ok(Math.abs(subDec.lineHeight.value - 24) < 1e-4, `sub line-height normal ${subDec.lineHeight.value}`);
  } finally {
    harness.dispose();
  }
});

test('m578 font shorthand without italic resets inherited and UA italic to normal (kernel expansion)', () => {
  assert.equal(expandShorthand('font', 'bold 16px Arial')['font-style'], 'normal');
  assert.equal(expandShorthand('font', '16px Arial')['font-style'], 'normal');
  assert.equal(expandShorthand('font', 'normal 16px Arial')['font-style'], 'normal');
  assert.equal(expandShorthand('font', 'italic bold 16px Arial')['font-style'], 'italic');
  assert.equal(expandShorthand('font', 'oblique 10deg bold 16px Arial')['font-style'], 'oblique');
});

test(
  'm578 font shorthand resets inherited and UA italic through the cascade (kernel gap: no `font` shorthand expansion)',
  { todo: 'style kernel has no `font` shorthand expansion; inline `font:` leaves font-style inherited' },
  () => {
    const child = el('span', { style: { font: 'bold 16px Arial' } });
    const parent = el('div', { style: { fontStyle: 'italic' }, children: [child] });
    const em = el('em', { style: { font: 'bold 16px Arial' } });
    const emItalic = el('em', { style: { font: 'italic bold 16px Arial' } });
    const emExplicit = el('em', { style: { font: 'bold 16px Arial', fontStyle: 'oblique' } });
    const inherited = resolve([parent, em, emItalic, emExplicit]);
    try {
      assert.equal(inherited.harness.getComputedBox(parent).fontStyle, 'italic');
      assert.equal(inherited.harness.getComputedBox(child).fontStyle, 'normal');
      assert.equal(inherited.harness.getComputedBox(em).fontStyle, 'normal', 'UA em italic resets to normal');
      assert.equal(inherited.harness.getComputedBox(emItalic).fontStyle, 'italic');
      assert.equal(inherited.harness.getComputedBox(emExplicit).fontStyle, 'oblique');
    } finally {
      inherited.harness.dispose();
    }
  },
);

test('m578 parseTransform accepts exact 2D projections for Z aliases', () => {
  nearMatrix(valueAdapter.parseTransform('translateZ(10px)'), [1, 0, 0, 1, 0, 0]);
  nearMatrix(valueAdapter.parseTransform('scaleZ(2)'), [1, 0, 0, 1, 0, 0]);
  nearMatrix(valueAdapter.parseTransform('scaleZ(150%)'), [1, 0, 0, 1, 0, 0]);
  nearMatrix(
    valueAdapter.parseTransform('rotateZ(45deg)'),
    valueAdapter.parseTransform('rotate(45deg)'),
  );
  nearMatrix(valueAdapter.parseTransform('rotateZ(0.25turn)'), [0, 1, -1, 0, 0, 0]);
  nearMatrix(valueAdapter.parseTransform('rotateZ(0.5turn)'), [-1, 0, 0, -1, 0, 0]);
  nearMatrix(
    valueAdapter.parseTransform('translateX(5px) translateZ(3px) scaleZ(2) rotateZ(90deg)'),
    [0, 1, -1, 0, 5, 0],
  );
  assert.equal(valueAdapter.parseTransform('translateZ(bogus)'), null);
  assert.equal(valueAdapter.parseTransform('scaleZ(bogus)'), null);
  assert.equal(valueAdapter.parseTransform('rotateZ(bogus)'), null);
  assert.equal(valueAdapter.parseTransform('rotateX(45deg)'), null);
  // M604: translate3d now projects exactly to its x/y components.
  nearMatrix(valueAdapter.parseTransform('translate3d(1px, 2px, 3px)'), [1, 0, 0, 1, 1, 2]);
  assert.equal(valueAdapter.parseTransform('perspective(500px)'), null);
});

test('m578 Z-alias transforms intern into TRANSFORM_REF side table', () => {
  const rotated = el('div', { className: 'rz' });
  const shifted = el('div', { className: 'tz' });
  const { harness, res } = resolve([rotated, shifted], [
    { selector: '.rz', declarations: { transform: 'rotateZ(90deg)' } },
    { selector: '.tz', declarations: { transform: 'translateZ(10px)' } },
  ]);
  try {
    const rzRow = res.stylesV2.get(rotated);
    const tzRow = res.stylesV2.get(shifted);
    const rzRef = rzRow[SIDE_TABLE_REF_WORD.transforms] >>> 0;
    const tzRef = tzRow[SIDE_TABLE_REF_WORD.transforms] >>> 0;
    assert.ok(rzRef > 0);
    assert.ok(tzRef > 0);
    nearMatrix(res.sideTablesV2.transforms[rzRef - 1].matrix, [0, 1, -1, 0, 0, 0]);
    nearMatrix(res.sideTablesV2.transforms[tzRef - 1].matrix, [1, 0, 0, 1, 0, 0]);
    assert.ok(rzRow[STYLE_V2_WORD.SCHEMA_REV] >= 1);
  } finally {
    harness.dispose();
  }
});

test('m578 many font-style nodes stay linear and identical inputs intern once', () => {
  const nodes = [];
  for (let i = 0; i < 1200; i += 1) nodes.push(el('div', { className: 'it' }));
  const { harness, res } = resolve(nodes, [
    { selector: '.it', declarations: { fontStyle: 'italic' } },
  ]);
  try {
    for (const node of nodes) assert.equal(harness.getComputedBox(node).fontStyle, 'italic');
    assert.equal(res.recomputedCount, 1200);
    const tables = harness.getStyleRecordV2SideTables();
    assert.equal(tables.textExtras.length, 1, 'identical font-style inputs intern one textExtras row');
    const first = nodes[0];
    assert.equal(
      harness.getStyleRecordV2(first)[SIDE_TABLE_REF_WORD.textExtras] >>> 0,
      1,
      'every node points at the shared textExtras row',
    );
  } finally {
    harness.dispose();
  }
});
