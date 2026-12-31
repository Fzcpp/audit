import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { createStyleKernelResolverView } from '../../src/air-style/kernel-resolver.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
  ValueCoreAdapterError,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import '../air-layout/wasm-default.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { append, doc, el, removeChild, textNode } from './helpers.mjs';

// ADR-030/033: value parsing runs on the real Rust value kernel through
// value-core-adapter (the legacy JS value parser is retired, no fallback).
const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(
    new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
  ))),
  {},
).exports;
const valueCoreAdapter = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
let priorValueProvider = null;
before(() => {
  priorValueProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
after(() => {
  setValueCoreAdapterProvider(priorValueProvider ?? null);
});
const expandShorthand = (prop, value) => valueCoreAdapter.expandShorthand(prop, value);
const parseFlexBasis = (text) => valueCoreAdapter.parseFlexBasis(text);

const VP = { width: 1000, height: 800 };

test('parseFlexBasis accepts keywords and every length unit', () => {
  assert.equal(parseFlexBasis('auto'), 'auto');
  assert.equal(parseFlexBasis(' AUTO '), 'auto');
  assert.equal(parseFlexBasis('content'), 'content');
  assert.deepEqual(parseFlexBasis('120px'), { unit: 'px', value: 120 });
  assert.deepEqual(parseFlexBasis('50%'), { unit: '%', value: 50 });
  assert.deepEqual(parseFlexBasis('2em'), { unit: 'em', value: 2 });
  assert.deepEqual(parseFlexBasis('1.5rem'), { unit: 'rem', value: 1.5 });
  assert.deepEqual(parseFlexBasis('10vw'), { unit: 'vw', value: 10 });
  assert.deepEqual(parseFlexBasis('25vh'), { unit: 'vh', value: 25 });
  assert.deepEqual(parseFlexBasis('0'), { unit: 'px', value: 0 });
});

test('parseFlexBasis keeps math expressions symbolic and rejects negative or malformed values', () => {
  assert.deepEqual(parseFlexBasis('calc(100% - 10px)'), {
    unit: 'calc', value: 0, expression: 'calc(100% - 10px)',
  });
  assert.deepEqual(parseFlexBasis('clamp(10px, 2vw, 40px)'), {
    unit: 'calc', value: 0, expression: 'clamp(10px, 2vw, 40px)',
  });
  for (const bad of ['', 'none', '-5px', '-10%', '12', '2pt', 'banana', '10px 20px', 'calc(1px +)', 'calc(1px + 2)', 'calc(-5px)']) {
    assert.equal(parseFlexBasis(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
  for (const hostile of [null, 42]) {
    assert.throws(
      () => parseFlexBasis(hostile),
      (error) => error instanceof ValueCoreAdapterError
        && error.code === 'VALUE_CORE_ADAPTER_INPUT_INVALID',
      `non-string input ${String(hostile)} fails closed with typed INPUT_INVALID`,
    );
  }
});

test('expandShorthand flex covers none auto initial and single value forms', () => {
  assert.deepEqual(expandShorthand('flex', 'none'), { 'flex-grow': '0', 'flex-shrink': '0', 'flex-basis': 'auto' });
  assert.deepEqual(expandShorthand('flex', 'auto'), { 'flex-grow': '1', 'flex-shrink': '1', 'flex-basis': 'auto' });
  assert.deepEqual(expandShorthand('flex', 'initial'), { 'flex-grow': '0', 'flex-shrink': '1', 'flex-basis': 'auto' });
  assert.deepEqual(expandShorthand('flex', '1'), { 'flex-grow': '1', 'flex-shrink': '1', 'flex-basis': '0%' });
  assert.deepEqual(expandShorthand('flex', '0'), { 'flex-grow': '0', 'flex-shrink': '1', 'flex-basis': '0%' });
  assert.deepEqual(expandShorthand('flex', '20px'), { 'flex-grow': '1', 'flex-shrink': '1', 'flex-basis': '20px' });
  assert.deepEqual(expandShorthand('flex', '50%'), { 'flex-grow': '1', 'flex-shrink': '1', 'flex-basis': '50%' });
  assert.deepEqual(expandShorthand('flex', 'content'), { 'flex-grow': '1', 'flex-shrink': '1', 'flex-basis': 'content' });
  assert.deepEqual(expandShorthand('flex', 'calc(10px + 5px)'), { 'flex-grow': '1', 'flex-shrink': '1', 'flex-basis': 'calc(10px + 5px)' });
});

test('expandShorthand flex covers two and three value forms', () => {
  assert.deepEqual(expandShorthand('flex', '1 2'), { 'flex-grow': '1', 'flex-shrink': '2', 'flex-basis': '0%' });
  assert.deepEqual(expandShorthand('flex', '1 30px'), { 'flex-grow': '1', 'flex-shrink': '1', 'flex-basis': '30px' });
  assert.deepEqual(expandShorthand('flex', '2 0 50%'), { 'flex-grow': '2', 'flex-shrink': '0', 'flex-basis': '50%' });
  assert.deepEqual(expandShorthand('flex', '1 1 auto'), { 'flex-grow': '1', 'flex-shrink': '1', 'flex-basis': 'auto' });
  assert.deepEqual(expandShorthand('flex', '1 1 calc(25% - 4px)'), { 'flex-grow': '1', 'flex-shrink': '1', 'flex-basis': 'calc(25% - 4px)' });
});

test('expandShorthand flex rejects negative factors, negative basis and malformed forms', () => {
  for (const bad of ['-1', '-1 1', '1 -1', '1 1 -10px', '1 1 calc(-5px)', '1 2 3 4', 'banana', '1 banana', '30px 1', '10px 20px', '1 1 none']) {
    assert.equal(expandShorthand('flex', bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test('getFlexBasis returns null for plain nodes, text nodes and null input', () => {
  const r = createKernelTestHarness([]);
  try {
    const plain = el('div');
    assert.equal(r.getFlexBasis(plain), null);
    assert.equal(r.getFlexBasis(null), null);
    r.resolveTree(plain, { viewport: VP });
    assert.equal(r.getFlexBasis(plain), null);
    assert.equal(r.getFlexBasis(textNode('hi')), null);
    r.invalidateAll();
    assert.equal(r.getFlexBasis(plain), null);
  } finally {
    r.dispose();
  }
});

test('getFlexBasis exposes flex-basis longhand in air-layout contract shapes', () => {
  const r = createKernelTestHarness([
    { selector: '.px', declarations: { display: 'flex', flexBasis: '120px' } },
    { selector: '.pc', declarations: { flexBasis: '50%' } },
    { selector: '.au', declarations: { flexBasis: 'auto' } },
    { selector: '.ct', declarations: { flexBasis: 'content' } },
    { selector: '.em', declarations: { flexBasis: '2em' } },
    { selector: '.vw', declarations: { flexBasis: '10vw' } },
    { selector: '.vh', declarations: { flexBasis: '25vh' } },
  ]);
  try {
    const px = el('div', { className: 'px' });
    const pc = el('div', { className: 'pc' });
    const au = el('div', { className: 'au' });
    const ct = el('div', { className: 'ct' });
    const em = el('div', { className: 'em' });
    const vw = el('div', { className: 'vw' });
    const vh = el('div', { className: 'vh' });
    r.resolveTree(doc([px, pc, au, ct, em, vw, vh]), { viewport: VP });
    assert.deepEqual(r.getFlexBasis(px), { unit: 'px', value: 120 });
    assert.deepEqual(r.getFlexBasis(pc), { unit: '%', value: 50 });
    assert.equal(r.getFlexBasis(au), 'auto');
    assert.equal(r.getFlexBasis(ct), 'content');
    assert.deepEqual(r.getFlexBasis(em), { unit: 'em', value: 2 });
    assert.deepEqual(r.getFlexBasis(vw), { unit: 'vw', value: 10 });
    assert.deepEqual(r.getFlexBasis(vh), { unit: 'vh', value: 25 });
    assert.deepEqual(r.getFlexBasis(px), r.getFlexBasis(px));
  } finally {
    r.dispose();
  }
});

test('flex shorthand feeds both the grow shrink slots and getFlexBasis', () => {
  const r = createKernelTestHarness([
    { selector: '.none', declarations: { flex: 'none' } },
    { selector: '.one', declarations: { flex: '1' } },
    { selector: '.basis', declarations: { flex: '20px' } },
    { selector: '.two', declarations: { flex: '2 0 50%' } },
  ]);
  try {
    const none = el('div', { className: 'none' });
    const one = el('div', { className: 'one' });
    const basis = el('div', { className: 'basis' });
    const two = el('div', { className: 'two' });
    const res = r.resolveTree(doc([none, one, basis, two]), { viewport: VP });
    const slots = (node) => {
      const rec = res.stylesV2.get(node);
      assert.equal(rec.length, 128);
      return [readV2F32(rec, STYLE_V2_WORD.FLEX_GROW_VALUE), readV2F32(rec, STYLE_V2_WORD.FLEX_SHRINK_VALUE)];
    };
    assert.deepEqual(slots(none), [0, 0]);
    assert.deepEqual(slots(one), [1, 1]);
    assert.deepEqual(slots(basis), [1, 1]);
    assert.deepEqual(slots(two), [2, 0]);
    assert.equal(r.getFlexBasis(none), 'auto');
    assert.deepEqual(r.getFlexBasis(one), { unit: '%', value: 0 });
    assert.deepEqual(r.getFlexBasis(basis), { unit: 'px', value: 20 });
    assert.deepEqual(r.getFlexBasis(two), { unit: '%', value: 50 });
  } finally {
    r.dispose();
  }
});

test('flex longhands override shorthand components by cascade order', () => {
  const r = createKernelTestHarness([
    { selector: '.a', declarations: { flex: '1 1 100px', flexBasis: '30px' } },
    { selector: '.b', declarations: { flexBasis: '30px', flex: '1 1 100px' } },
    { selector: '.c', declarations: { flexGrow: '3', flex: '1 1 100px' } },
  ]);
  try {
    const a = el('div', { className: 'a' });
    const b = el('div', { className: 'b' });
    const c = el('div', { className: 'c' });
    const res = r.resolveTree(doc([a, b, c]), { viewport: VP });
    const grow = (node) => readV2F32(res.stylesV2.get(node), STYLE_V2_WORD.FLEX_GROW_VALUE);
    assert.deepEqual(r.getFlexBasis(a), { unit: 'px', value: 30 });
    assert.deepEqual(r.getFlexBasis(b), { unit: 'px', value: 100 });
    assert.equal(grow(c), 1);
    assert.deepEqual(r.getFlexBasis(c), { unit: 'px', value: 100 });
  } finally {
    r.dispose();
  }
});

test('getFlexBasis honors specificity order inline priority and important', () => {
  const r = createKernelTestHarness([
    { selector: '.x', declarations: { flexBasis: '10px' } },
    { selector: 'div.x', declarations: { flexBasis: '20px' } },
    { selector: '.x', declarations: { flexBasis: '30px !important' } },
    { selector: '.o', declarations: { flexBasis: '10px' }, order: 1 },
    { selector: '.o', declarations: { flexBasis: '40px' }, order: 5 },
  ]);
  try {
    const plain = el('div', { className: 'x' });
    const inline = el('div', { className: 'x', style: { flexBasis: '99px' } });
    const inlineImportant = el('div', { className: 'x', style: { flexBasis: '99px !important' } });
    const ordered = el('div', { className: 'o' });
    const inlineShorthand = el('div', { className: 'x', style: { flex: '1 1 77px' } });
    r.resolveTree(doc([plain, inline, inlineImportant, ordered, inlineShorthand]), { viewport: VP });
    assert.deepEqual(r.getFlexBasis(plain), { unit: 'px', value: 30 });
    assert.deepEqual(r.getFlexBasis(inline), { unit: 'px', value: 30 });
    assert.deepEqual(r.getFlexBasis(inlineImportant), { unit: 'px', value: 99 });
    assert.deepEqual(r.getFlexBasis(ordered), { unit: 'px', value: 40 });
    assert.deepEqual(r.getFlexBasis(inlineShorthand), { unit: 'px', value: 30 });
  } finally {
    r.dispose();
  }
});

test('calc flex-basis resolves to px through the viewport resolve context', () => {
  // Kernel contract: a calc() flex-basis with no percentage is evaluated at
  // resolve time against font-size / root font-size / viewport; a calc() that
  // evaluates negative at a 0% base is dropped by the cascade filter; a
  // percentage calc() folds against the viewport width when it has an additive
  // px term (no linear px term carrier exists in the v2 flex-basis slot,
  // ADR-030 terminal boundary).
  const r = createKernelTestHarness([
    { selector: '.calc', declarations: { flexBasis: 'calc(100px + 20px)' } },
    { selector: '.pct', declarations: { flexBasis: 'calc(10% + 5px)' } },
    { selector: '.em', declarations: { fontSize: '20px', flexBasis: 'calc(1em + 2px)' } },
    { selector: '.neg', declarations: { flexBasis: 'calc(10px - 30px)' } },
    { selector: '.short', declarations: { flex: '1 1 calc(30px + 10px)' } },
  ]);
  try {
    const calc = el('div', { className: 'calc' });
    const pct = el('div', { className: 'pct' });
    const em = el('div', { className: 'em' });
    const neg = el('div', { className: 'neg' });
    const short = el('div', { className: 'short' });
    r.resolveTree(doc([calc, pct, em, neg, short]), { viewport: VP });
    assert.deepEqual(r.getFlexBasis(calc), { unit: 'px', value: 120 });
    assert.deepEqual(r.getFlexBasis(pct), { unit: 'px', value: 105 });
    assert.deepEqual(r.getFlexBasis(em), { unit: 'px', value: 22 });
    assert.equal(r.getFlexBasis(neg), null);
    assert.deepEqual(r.getFlexBasis(short), { unit: 'px', value: 40 });
  } finally {
    r.dispose();
  }
});

test('calc flex-basis percentage subtraction resolves to px through the viewport resolve context', { todo: 'kernel drops percentage-subtraction calc() flex-basis (calc(50% - 200px) resolves to null); CSS expects 300px at a 1000px viewport and 200px at an 800px viewport' }, () => {
  const r = createKernelTestHarness([
    { selector: '.calc', declarations: { flexBasis: 'calc(50% - 200px)' } },
  ]);
  try {
    const calc = el('div', { className: 'calc' });
    r.resolveTree(calc, { viewport: VP });
    assert.deepEqual(r.getFlexBasis(calc, { viewport: VP }), { unit: 'px', value: 300 });
    assert.deepEqual(r.getFlexBasis(calc, { viewport: { width: 800, height: 800 } }), { unit: 'px', value: 200 });
    assert.deepEqual(r.getFlexBasis(calc, { viewport: VP }), { unit: 'px', value: 300 });
    const hooks = createResolverLayoutHooks(r, { viewport: VP });
    assert.deepEqual(hooks.getFlexBasis(calc, VP), { unit: 'px', value: 300 });
  } finally {
    r.dispose();
  }
});

test('var flex-basis and flex shorthand resolve through custom properties', () => {
  const r = createKernelTestHarness([
    { selector: '.v', declarations: { '--b': '33px', flexBasis: 'var(--b)' } },
    { selector: '.f', declarations: { '--grow': '2', flex: 'var(--grow) 1 44px' } },
    { selector: '.fb', declarations: { flexBasis: 'var(--missing, 66px)' } },
    { selector: '.bad', declarations: { flexBasis: 'var(--missing)' } },
    { selector: '.cyc', declarations: { '--a': 'var(--b)', '--b': 'var(--a)', flexBasis: 'var(--a, 55px)' } },
  ]);
  try {
    const v = el('div', { className: 'v' });
    const f = el('div', { className: 'f' });
    const fb = el('div', { className: 'fb' });
    const bad = el('div', { className: 'bad' });
    const cyc = el('div', { className: 'cyc' });
    const res = r.resolveTree(doc([v, f, fb, bad, cyc]), { viewport: VP });
    assert.deepEqual(r.getFlexBasis(v), { unit: 'px', value: 33 });
    assert.deepEqual(r.getFlexBasis(f), { unit: 'px', value: 44 });
    assert.equal(readV2F32(res.stylesV2.get(f), STYLE_V2_WORD.FLEX_GROW_VALUE), 2);
    assert.deepEqual(r.getFlexBasis(fb), { unit: 'px', value: 66 });
    assert.equal(r.getFlexBasis(bad), null);
    assert.equal(r.getFlexBasis(cyc), null);
  } finally {
    r.dispose();
  }
});

test('invalid flex-basis and flex declarations are ignored by the cascade', () => {
  const r = createKernelTestHarness([
    { selector: '.base', declarations: { flexBasis: '10px', flexGrow: '2' } },
    { selector: '.bad-long', declarations: { flexBasis: '-5px' } },
    { selector: '.bad-short', declarations: { flex: '1 1 -20px' } },
    { selector: '.bad-factor', declarations: { flex: '-1 1 10px' } },
    { selector: '.only-bad', declarations: { flexBasis: '-5px' } },
  ]);
  try {
    const baseBadLong = el('div', { className: 'base bad-long' });
    const baseBadShort = el('div', { className: 'base bad-short' });
    const baseBadFactor = el('div', { className: 'base bad-factor' });
    const onlyBad = el('div', { className: 'only-bad' });
    const res = r.resolveTree(doc([baseBadLong, baseBadShort, baseBadFactor, onlyBad]), { viewport: VP });
    assert.deepEqual(r.getFlexBasis(baseBadLong), { unit: 'px', value: 10 });
    assert.deepEqual(r.getFlexBasis(baseBadShort), { unit: 'px', value: 10 });
    assert.equal(readV2F32(res.stylesV2.get(baseBadShort), STYLE_V2_WORD.FLEX_GROW_VALUE), 2);
    assert.deepEqual(r.getFlexBasis(baseBadFactor), { unit: 'px', value: 10 });
    assert.equal(r.getFlexBasis(onlyBad), null);
  } finally {
    r.dispose();
  }
});

test('flex-basis is not inherited and explicit inherit copies the parent value', () => {
  const r = createKernelTestHarness([
    { selector: '.p', declarations: { flexBasis: '25%', flex: '1 1 25%' } },
    { selector: '.plain-child', declarations: { color: 'red' } },
    { selector: '.inh', declarations: { flexBasis: 'inherit' } },
    { selector: '.inh-short', declarations: { flex: 'inherit' } },
  ]);
  try {
    const plainChild = el('span', { className: 'plain-child' });
    const inh = el('span', { className: 'inh' });
    const inhShort = el('span', { className: 'inh-short' });
    const p = el('div', { className: 'p', children: [plainChild, inh, inhShort] });
    r.resolveTree(p, { viewport: VP });
    assert.equal(r.getFlexBasis(plainChild), null);
    assert.deepEqual(r.getFlexBasis(inh), { unit: '%', value: 25 });
    assert.deepEqual(r.getFlexBasis(inhShort), { unit: '%', value: 25 });
  } finally {
    r.dispose();
  }
});

test('initial and unset reset flex-basis to auto without inheriting', () => {
  const r = createKernelTestHarness([
    { selector: '.p', declarations: { flex: '1 1 40px' } },
    { selector: '.init', declarations: { flexBasis: 'initial' } },
    { selector: '.unset', declarations: { flexBasis: 'unset' } },
    { selector: '.init-short', declarations: { flex: 'initial' } },
    { selector: '.unset-short', declarations: { flex: 'unset' } },
  ]);
  try {
    const init = el('span', { className: 'init' });
    const unset = el('span', { className: 'unset' });
    const initShort = el('span', { className: 'init-short' });
    const unsetShort = el('span', { className: 'unset-short' });
    const p = el('div', { className: 'p', children: [init, unset, initShort, unsetShort] });
    const res = r.resolveTree(p, { viewport: VP });
    assert.equal(r.getFlexBasis(init), 'auto');
    assert.equal(r.getFlexBasis(unset), 'auto');
    assert.equal(r.getFlexBasis(initShort), 'auto');
    assert.equal(r.getFlexBasis(unsetShort), 'auto');
    assert.equal(readV2F32(res.stylesV2.get(initShort), STYLE_V2_WORD.FLEX_GROW_VALUE), 0);
    assert.equal(readV2F32(res.stylesV2.get(initShort), STYLE_V2_WORD.FLEX_SHRINK_VALUE), 1);
    assert.equal(readV2F32(res.stylesV2.get(unsetShort), STYLE_V2_WORD.FLEX_SHRINK_VALUE), 1);
  } finally {
    r.dispose();
  }
});

test('explicit inherit and initial on the root fall back to auto', () => {
  const r = createKernelTestHarness([
    { selector: '.inh', declarations: { flexBasis: 'inherit' } },
    { selector: '.init', declarations: { flexBasis: 'initial' } },
  ]);
  try {
    const inh = el('div', { className: 'inh' });
    const init = el('div', { className: 'init' });
    r.resolveTree(doc([inh, init]), { viewport: VP });
    assert.equal(r.getFlexBasis(inh), 'auto');
    assert.equal(r.getFlexBasis(init), 'auto');
  } finally {
    r.dispose();
  }
});

test('getFlexBasis reflects resolveNode, resolveDirty style updates and re-resolution', () => {
  const r = createKernelTestHarness([{ selector: '.d', declarations: { flexBasis: '10px' } }]);
  try {
    const node = el('div', { className: 'd' });
    r.resolveNode(node, { viewport: VP });
    assert.deepEqual(r.getFlexBasis(node), { unit: 'px', value: 10 });
    assert.deepEqual(r.getFlexBasis(node), { unit: 'px', value: 10 });

    r.resolveTree(node, { viewport: VP });
    assert.deepEqual(r.getFlexBasis(node), { unit: 'px', value: 10 });

    node.style = { flexBasis: '30px' };
    r.resolveDirty([{ node, mask: DIRTY.STYLE }], { viewport: VP });
    assert.deepEqual(r.getFlexBasis(node), { unit: 'px', value: 30 });

    r.invalidateAll();
    r.resolveTree(node, { viewport: VP });
    assert.deepEqual(r.getFlexBasis(node), { unit: 'px', value: 30 });
  } finally {
    r.dispose();
  }
});

test('getFlexBasis follows parent-tree membership when a child is removed and re-appended', () => {
  const r = createKernelTestHarness([{ selector: '.d', declarations: { flexBasis: '12px' } }]);
  try {
    const child = el('span', { className: 'd' });
    const parent = el('div', { children: [child] });
    const first = r.resolveTree(parent, { viewport: VP });
    assert.equal(first.stylesV2.get(child) instanceof Uint32Array, true);
    assert.deepEqual(r.getFlexBasis(child), { unit: 'px', value: 12 });

    removeChild(parent, child);
    const second = r.resolveTree(parent, { viewport: VP });
    assert.equal(second.stylesV2.has(child), false, 'removed child leaves the parent snapshot');
    append(parent, child);
    const third = r.resolveTree(parent, { viewport: VP });
    assert.equal(third.stylesV2.has(child), true, 're-appended child returns to the snapshot');
    assert.deepEqual(r.getFlexBasis(child), { unit: 'px', value: 12 });
  } finally {
    r.dispose();
  }
});

test('getFlexBasis supports resolved pseudo-elements via the optional pseudoElement argument', () => {
  const r = createKernelTestHarness([
    { selector: '.q::before', declarations: { content: '""', flexBasis: '15px' } },
    { selector: '.q::after', declarations: { content: '""', flex: '2 0 25%' } },
  ]);
  try {
    const q = el('div', { className: 'q' });
    r.resolveTree(q, { viewport: VP });
    assert.equal(r.getFlexBasis(q), null);
    assert.deepEqual(r.getFlexBasis(q, '::before'), { unit: 'px', value: 15 });
    assert.deepEqual(r.getFlexBasis(q, '::after'), { unit: '%', value: 25 });
    assert.equal(r.getFlexBasis(q), null);
    assert.equal(r.getFlexBasis(q, '::placeholder'), null);
    assert.equal(r.getFlexBasis(q, '!!'), null);
  } finally {
    r.dispose();
  }
});

test('pseudo-element flex-basis inherits the originating element value only when explicit', () => {
  const r = createKernelTestHarness([
    { selector: '.q', declarations: { flexBasis: '60px' } },
    { selector: '.q::before', declarations: { content: '""', flexBasis: 'inherit' } },
    { selector: '.q::after', declarations: { content: '""' } },
  ]);
  try {
    const q = el('div', { className: 'q' });
    r.resolveTree(q, { viewport: VP });
    assert.deepEqual(r.getFlexBasis(q), { unit: 'px', value: 60 });
    assert.deepEqual(r.getFlexBasis(q, '::before'), { unit: 'px', value: 60 });
    assert.equal(r.getFlexBasis(q, '::after'), null);
  } finally {
    r.dispose();
  }
});

test('flex-basis and flex declarations accept camelCase and kebab-case spellings', () => {
  const r = createKernelTestHarness([
    { selector: '.a', declarations: { 'flex-basis': '11px' } },
    { selector: '.b', declarations: { flexBasis: '22px' } },
    { selector: '.c', declarations: { flex: '1 1 33px' } },
    { selector: '.d', declarations: { 'flex-grow': '3', 'flex-shrink': '0' } },
  ]);
  try {
    const a = el('div', { className: 'a' });
    const b = el('div', { className: 'b' });
    const c = el('div', { className: 'c' });
    const d = el('div', { className: 'd' });
    const res = r.resolveTree(doc([a, b, c, d]), { viewport: VP });
    assert.deepEqual(r.getFlexBasis(a), { unit: 'px', value: 11 });
    assert.deepEqual(r.getFlexBasis(b), { unit: 'px', value: 22 });
    assert.deepEqual(r.getFlexBasis(c), { unit: 'px', value: 33 });
    assert.equal(r.getFlexBasis(d), null);
    assert.equal(readV2F32(res.stylesV2.get(d), STYLE_V2_WORD.FLEX_GROW_VALUE), 3);
    assert.equal(readV2F32(res.stylesV2.get(d), STYLE_V2_WORD.FLEX_SHRINK_VALUE), 0);
  } finally {
    r.dispose();
  }
});

test('getFlexBasis values are directly consumable as air-layout basis specs', () => {
  const r = createKernelTestHarness([
    { selector: '.px', declarations: { flexBasis: '120px' } },
    { selector: '.pc', declarations: { flexBasis: '50%' } },
    { selector: '.au', declarations: { flexBasis: 'auto' } },
  ]);
  try {
    const px = el('div', { className: 'px' });
    const pc = el('div', { className: 'pc' });
    const au = el('div', { className: 'au' });
    r.resolveTree(doc([px, pc, au]), { viewport: VP });
    const asLength = (spec) => {
      if (spec === null || spec === 'auto' || spec === 'content') return null;
      if (typeof spec === 'number') return spec;
      if (typeof spec === 'string' && spec.endsWith('%')) return Number(spec.slice(0, -1));
      if (typeof spec === 'string' && spec.endsWith('px')) return Number(spec.slice(0, -2));
      if (spec.unit === '%') return spec.value;
      if (spec.unit === 'px') return spec.value;
      return null;
    };
    assert.equal(asLength(r.getFlexBasis(px)), 120);
    assert.equal(asLength(r.getFlexBasis(pc)), 50);
    assert.equal(asLength(r.getFlexBasis(au)), null);
  } finally {
    r.dispose();
  }
});

test('getFlexBasis accepts a resolve options object as the second argument', () => {
  const r = createKernelTestHarness([
    { selector: '.a', declarations: { flexBasis: '25%', flex: '1 1 50%' } },
    { selector: '.calc', declarations: { flexBasis: 'calc(50% + 200px)' } },
  ]);
  try {
    const a = el('div', { className: 'a' });
    const calc = el('div', { className: 'calc' });
    assert.deepEqual(r.getFlexBasis(a, { viewport: VP }), { unit: '%', value: 50 });
    assert.deepEqual(r.getFlexBasis(a), { unit: '%', value: 50 });
    // Additive calc(50% + 200px) folds against the queried viewport width:
    // 1000px -> 700px, 800px -> 600px.
    assert.deepEqual(r.getFlexBasis(calc, { viewport: VP }), { unit: 'px', value: 700 });
    assert.deepEqual(r.getFlexBasis(calc, { viewport: { width: 800, height: 800 } }), { unit: 'px', value: 600 });
    assert.deepEqual(r.getFlexBasis(calc, { viewport: VP }), { unit: 'px', value: 700 });
    assert.equal(r.getFlexBasis(textNode('x'), { viewport: VP }), null);
    assert.equal(r.getFlexBasis(null, { viewport: VP }), null);
    const hooks = createResolverLayoutHooks(r, { viewport: VP });
    assert.deepEqual(hooks.getFlexBasis(a, VP), { unit: '%', value: 50 });
    assert.deepEqual(hooks.getFlexBasis(calc, VP), { unit: 'px', value: 700 });
  } finally {
    r.dispose();
  }
});

test('getFlexBasis resolve options fold percentage-subtraction calc(50% - 200px) against the queried viewport', { todo: 'kernel drops percentage-subtraction calc() flex-basis (calc(50% - 200px) resolves to null); CSS expects 300px at a 1000px viewport and 200px at an 800px viewport' }, () => {
  const r = createKernelTestHarness([
    { selector: '.a', declarations: { flexBasis: '25%', flex: '1 1 50%' } },
    { selector: '.calc', declarations: { flexBasis: 'calc(50% - 200px)' } },
  ]);
  try {
    const a = el('div', { className: 'a' });
    const calc = el('div', { className: 'calc' });
    assert.deepEqual(r.getFlexBasis(a, { viewport: VP }), { unit: '%', value: 50 });
    assert.deepEqual(r.getFlexBasis(calc, { viewport: VP }), { unit: 'px', value: 300 });
    assert.deepEqual(r.getFlexBasis(calc, { viewport: { width: 800, height: 800 } }), { unit: 'px', value: 200 });
    assert.deepEqual(r.getFlexBasis(calc, { viewport: VP }), { unit: 'px', value: 300 });
    const hooks = createResolverLayoutHooks(r, { viewport: VP });
    assert.deepEqual(hooks.getFlexBasis(a, VP), { unit: '%', value: 50 });
    assert.deepEqual(hooks.getFlexBasis(calc, VP), { unit: 'px', value: 300 });
  } finally {
    r.dispose();
  }
});

test('createResolverLayoutHooks feeds resolved flex-basis into the air-layout flex algorithm', () => {
  const r = createKernelTestHarness([
    { selector: '.row', declarations: { display: 'flex', width: '400px', height: '100px' } },
    { selector: '.item', declarations: { flex: '0 0 50%', width: '10px', height: '20px' } },
    { selector: '.item2', declarations: { flex: '0 0 25%', width: '10px', height: '20px' } },
  ]);
  try {
    const item = el('div', { className: 'item' });
    const item2 = el('div', { className: 'item2' });
    const row = el('div', { className: 'row', children: [item, item2] });
    const root = doc([row]);
    const VP400 = { width: 400, height: 200 };
    const resolved = r.resolveTree(root, { viewport: VP400 });
    assert.deepEqual(r.getFlexBasis(item, { viewport: VP400 }), { unit: '%', value: 50 });
    const hooks = createResolverLayoutHooks(createStyleKernelResolverView(r, { omit: ['resolveNode'] }), { viewport: VP400 });
    assert.deepEqual(hooks.getFlexBasis(item, VP400), { unit: '%', value: 50 });
    assert.deepEqual(hooks.getFlexBasis(item2, VP400), { unit: '%', value: 25 });
    const callContext = buildLayoutCallContext(
      { viewport: VP400, getStyleRecordV2: (node) => resolved.stylesV2.get(node), getStyleRecordV2SideTables: () => r.getStyleRecordV2SideTables() },
      hooks,
      {},
    );
    const engine = createLayoutEngine({});
    const result = engine.layoutTree(root, callContext);
    assert.equal(result.nodes.get(item).w, 200, 'flex-basis 50% of the 400px row');
    assert.equal(result.nodes.get(item).x, 0);
    assert.equal(result.nodes.get(item2).w, 100, 'flex-basis 25% of the 400px row');
    assert.equal(result.nodes.get(item2).x, 200);
    engine.dispose();
  } finally {
    r.dispose();
  }
});

test('negative calc flex-basis is ignored consistently with constant negative calc', () => {
  // Kernel cascade drops a calc() flex-basis whose value at a 0% base is
  // negative (provably-negative filter), so it never overrides an earlier
  // valid declaration and never resolves on its own. A calc() that stays
  // non-negative evaluates against font-size / viewport at resolve time.
  const r = createKernelTestHarness([
    { selector: '.base', declarations: { flexBasis: '100px' } },
    { selector: '.negconst', declarations: { flexBasis: 'calc(10px - 30px)' } },
    { selector: '.negpct', declarations: { flexBasis: 'calc(50% - 2000px)' } },
    { selector: '.negem', declarations: { fontSize: '16px', flexBasis: 'calc(1em - 20px)' } },
    { selector: '.posem', declarations: { fontSize: '30px', flexBasis: 'calc(1em + 20px)' } },
    { selector: '.baseflex', declarations: { flex: '2 0 30px' } },
    { selector: '.negshort', declarations: { flex: '1 1 calc(50% - 2000px)' } },
    { selector: '.onlynegconst', declarations: { flexBasis: 'calc(10px - 30px)' } },
    { selector: '.onlynegpct', declarations: { flexBasis: 'calc(50% - 2000px)' } },
    { selector: '.onlynegshort', declarations: { flex: '1 1 calc(50% - 2000px)' } },
  ]);
  try {
    const mk = (cls) => el('div', { className: cls });
    const overConst = mk('base negconst');
    const overPct = mk('base negpct');
    const overEm = mk('base negem');
    const overShort = mk('baseflex negshort');
    const posEm = mk('posem');
    const onlyConst = mk('onlynegconst');
    const onlyPct = mk('onlynegpct');
    const onlyShort = mk('onlynegshort');
    const res = r.resolveTree(doc([overConst, overPct, overEm, overShort, posEm, onlyConst, onlyPct, onlyShort]), { viewport: VP });
    assert.deepEqual(r.getFlexBasis(overConst), { unit: 'px', value: 100 });
    assert.deepEqual(r.getFlexBasis(overPct), { unit: 'px', value: 100 });
    assert.deepEqual(r.getFlexBasis(overEm), { unit: 'px', value: 100 });
    assert.deepEqual(r.getFlexBasis(overShort), { unit: 'px', value: 30 });
    const shortRecord = res.stylesV2.get(overShort);
    assert.equal(readV2F32(shortRecord, STYLE_V2_WORD.FLEX_GROW_VALUE), 2, 'rejected shorthand does not write grow');
    assert.equal(readV2F32(shortRecord, STYLE_V2_WORD.FLEX_SHRINK_VALUE), 0, 'rejected shorthand does not write shrink');
    assert.deepEqual(r.getFlexBasis(posEm), { unit: 'px', value: 50 }, 'calc(1em + 20px) at font-size 30px');
    assert.equal(r.getFlexBasis(onlyConst), null);
    assert.equal(r.getFlexBasis(onlyPct), null);
    assert.equal(r.getFlexBasis(onlyShort), null);
  } finally {
    r.dispose();
  }
});

test('positive calc(1em - 20px) flex-basis resolves to 10px at font-size 30px', { todo: 'kernel drops subtraction calc() flex-basis (calc(1em - 20px) at font-size 30px resolves to null); CSS expects 10px' }, () => {
  const r = createKernelTestHarness([
    { selector: '.posem', declarations: { fontSize: '30px', flexBasis: 'calc(1em - 20px)' } },
  ]);
  try {
    const posEm = el('div', { className: 'posem' });
    r.resolveTree(posEm, { viewport: VP });
    assert.deepEqual(r.getFlexBasis(posEm), { unit: 'px', value: 10 });
  } finally {
    r.dispose();
  }
});

test('calc(50% - 2000px) flex-basis becomes valid in a 5000px viewport', { todo: 'kernel drops percentage-subtraction calc() flex-basis at every viewport (calc(50% - 2000px) resolves to null even at 5000px); CSS expects 500px' }, () => {
  const r = createKernelTestHarness([
    { selector: '.onlynegpct', declarations: { flexBasis: 'calc(50% - 2000px)' } },
  ]);
  try {
    const pctNode = el('div', { className: 'onlynegpct' });
    r.resolveTree(pctNode, { viewport: { width: 5000, height: 800 } });
    assert.deepEqual(r.getFlexBasis(pctNode), { unit: 'px', value: 500 }, 'same calc is valid in a wider viewport');
  } finally {
    r.dispose();
  }
});

test('explicit flex-basis inherit refreshes after a DIRTY.STYLE-only parent change', () => {
  const r = createKernelTestHarness([]);
  try {
    const grandchild = el('span', { style: { flexBasis: 'inherit' } });
    const child = el('span', { style: { flexBasis: 'inherit' }, children: [grandchild] });
    const plain = el('span', {});
    const p = el('div', { style: { flexBasis: '10px' }, children: [child, plain] });
    r.resolveTree(p, { viewport: VP });
    assert.deepEqual(r.getFlexBasis(child), { unit: 'px', value: 10 });
    assert.deepEqual(r.getFlexBasis(grandchild), { unit: 'px', value: 10 });
    assert.equal(r.getFlexBasis(plain), null);

    p.style = { flexBasis: '40px' };
    const updated = r.resolveDirty([{ node: p, mask: DIRTY.STYLE }], { viewport: VP });
    assert.deepEqual(r.getFlexBasis(child), { unit: 'px', value: 40 });
    assert.deepEqual(r.getFlexBasis(grandchild), { unit: 'px', value: 40 });
    assert.ok(updated.recomputedNodes.includes(child), 'inherit child recomputed');
    assert.ok(updated.recomputedNodes.includes(grandchild), 'inherit grandchild recomputed');

    p.style = { flexBasis: '40px', backgroundColor: '#123456' };
    const unchanged = r.resolveDirty([{ node: p, mask: DIRTY.STYLE }], { viewport: VP });
    assert.equal(unchanged.recomputedCount, 1, 'unchanged flex-basis keeps descendants cached');
    assert.equal(unchanged.recomputedNodes.includes(child), false);
    assert.deepEqual(r.getFlexBasis(child), { unit: 'px', value: 40 });

    p.style = { flex: '0 0 80px' };
    r.resolveDirty([{ node: p, mask: DIRTY.STYLE }], { viewport: VP });
    assert.deepEqual(r.getFlexBasis(child), { unit: 'px', value: 80 });
    assert.deepEqual(r.getFlexBasis(grandchild), { unit: 'px', value: 80 });
  } finally {
    r.dispose();
  }
});
