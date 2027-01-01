// M789: air-style consumes env(safe-area-inset-*) from the viewport (wired to
// viewport-env's safe-area source) and `.btn::before { clip-path: inherit }`
// resolves the originating element's structured clip (M782 gap).
// Migrated onto the Rust style kernel (createKernelTestHarness): computed box
// reads come from getComputedBox()/v2 rows; an unresolvable env() without a
// fallback fails closed as a typed kernel row error (UNSUPPORTED) instead of
// resurrecting the losing declaration.
// Deleting any assertion below must turn the suite red (mutation teeth).
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createEnvState, getSafeAreaInsets } from '../../src/viewport-env/env-state.mjs';
import { STYLE_V2_UNIT, STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { doc, el } from './helpers.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(
    new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))),
  ),
  {},
).exports;
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
const initialProvider = getValueCoreAdapterProvider();
before(() => {
  setValueCoreAdapterProvider(() => VALUE_CORE_ADAPTER);
});
after(() => {
  setValueCoreAdapterProvider(initialProvider);
});
const evaluateCalc = (text, ctx) => VALUE_CORE_ADAPTER.evaluateCalc(text, ctx);
const parseLength = (text) => VALUE_CORE_ADAPTER.parseLength(text);
const resolveLength = (len, ctx) => VALUE_CORE_ADAPTER.resolveLength(len, ctx);

const INSETS = { top: 47, right: 5, bottom: 34, left: 2 };
const VP = { width: 400, height: 800, safeAreaInsets: INSETS };
const lengthOf = (rec, prefix) => ({
  unit: rec[STYLE_V2_WORD[`${prefix}_UNIT`]],
  value: readV2F32(rec, STYLE_V2_WORD[`${prefix}_VALUE`]),
});
const dec = (_harness, rec) => ({
  lengths: {
    paddingTop: lengthOf(rec, 'PADDING_TOP'),
    paddingBottom: lengthOf(rec, 'PADDING_BOTTOM'),
    paddingLeft: lengthOf(rec, 'PADDING_LEFT'),
    marginTop: lengthOf(rec, 'MARGIN_TOP'),
    width: lengthOf(rec, 'WIDTH'),
  },
});

function setup(rules, options) {
  return createKernelTestHarness(rules, options);
}

// ---------- values-level env() consumption ----------

test('M789 evaluateCalc substitutes env(safe-area-inset-*) against viewport insets', () => {
  assert.deepEqual(evaluateCalc('env(safe-area-inset-top)', { viewport: VP }), { value: 47, unit: 'px' });
  assert.deepEqual(evaluateCalc('calc(env(safe-area-inset-top) + 10px)', { viewport: VP }), { value: 57, unit: 'px' });
  assert.deepEqual(evaluateCalc('calc(env(safe-area-inset-bottom) * 2)', { viewport: VP }), { value: 68, unit: 'px' });
  assert.deepEqual(evaluateCalc('max(10px, env(safe-area-inset-left))', { viewport: VP }), { value: 10, unit: 'px' });
});

test('M789 evaluateCalc env() fallback: unknown var uses fallback, missing insets read 0, no fallback fails closed', () => {
  assert.deepEqual(evaluateCalc('env(unknown-var, 9px)', { viewport: VP }), { value: 9, unit: 'px' });
  assert.equal(evaluateCalc('env(unknown-var)', { viewport: VP }), null);
  // No safe-area source at all (desktop): known var reads 0, never fabricated.
  assert.deepEqual(evaluateCalc('env(safe-area-inset-top)', { viewport: { width: 400, height: 800 } }), { value: 0, unit: 'px' });
  // Non-length math stays untouched.
  assert.deepEqual(evaluateCalc('calc(10px + 5px)', { viewport: VP }), { value: 15, unit: 'px' });
});

test('M789 resolveLength resolves calc() expressions containing env() terms', () => {
  const len = parseLength('calc(env(safe-area-inset-bottom) + 1px)');
  assert.equal(len.unit, 'calc');
  assert.equal(resolveLength(len, { viewport: VP, percentBase: 100 }), 35);
});

// ---------- kernel-level env() consumption ----------

test('M789 kernel: bare env() and calc(env()) resolve on padding/margin/width slots', () => {
  const harness = setup([{
    selector: '.x',
    declarations: {
      'padding-top': 'env(safe-area-inset-top, 3px)',
      'margin-top': 'calc(env(safe-area-inset-top) + 10px)',
      'padding-left': 'env(safe-area-inset-left)',
      width: 'calc(env(safe-area-inset-right) + 100px)',
    },
  }]);
  try {
    const node = el('div', { className: 'x' });
    const rec = harness.resolveNode(node, { viewport: VP });
    const d = dec(harness, rec);
    assert.equal(d.lengths.paddingTop.value, 47);
    assert.equal(d.lengths.marginTop.value, 57);
    assert.equal(d.lengths.paddingLeft.value, 2);
    assert.equal(d.lengths.width.unit, STYLE_V2_UNIT.px);
    assert.equal(d.lengths.width.value, 105);
  } finally {
    harness.dispose();
  }
});

test('M789 kernel: env() with kebab keys and EnvState snapshot; inset-only change re-resolves (contextKey)', () => {
  // Kebab-keyed viewport shape (as produced by env-state snapshot()).
  const kebabVp = {
    width: 400, height: 800,
    'safe-area-inset-top': 47, 'safe-area-inset-right': 0, 'safe-area-inset-bottom': 34, 'safe-area-inset-left': 0,
  };
  const harness = setup([{ selector: '.x', declarations: { 'padding-bottom': 'env(safe-area-inset-bottom)', 'padding-top': 'env(safe-area-inset-top)' } }]);
  try {
    const node = el('div', { className: 'x' });
    let rec = harness.resolveNode(node, { viewport: kebabVp });
    assert.equal(dec(harness, rec).lengths.paddingBottom.value, 34);
    assert.equal(dec(harness, rec).lengths.paddingTop.value, 47);
    // Same width/height, different top inset only: must re-resolve, not cache-hit.
    rec = harness.resolveNode(node, { viewport: { ...kebabVp, 'safe-area-inset-top': 99 } });
    assert.equal(dec(harness, rec).lengths.paddingTop.value, 99);
    assert.equal(dec(harness, rec).lengths.paddingBottom.value, 34);
    assert.equal(harness.stats.resolveNodeMemoHits, 0, 'changed insets must not reuse a memoized row');
    assert.ok(harness.stats.recomputedCount >= 2, 'inset-only change must recompute');

    // EnvState instance as viewport source (snapshot shape via getSafeAreaInsets).
    const env = createEnvState({ width: 400, height: 800, safeAreaInsets: { top: 20, bottom: 30 } });
    assert.deepEqual(getSafeAreaInsets(env.snapshot()), { top: 20, right: 0, bottom: 30, left: 0 });
    const r2 = setup([{ selector: '.x', declarations: { 'padding-top': 'env(safe-area-inset-top)' } }]);
    try {
      const n2 = el('div', { className: 'x' });
      const rec2 = r2.resolveNode(n2, { viewport: { ...env.snapshot() } });
      assert.equal(dec(r2, rec2).lengths.paddingTop.value, 20);
    } finally {
      r2.dispose();
    }
  } finally {
    harness.dispose();
  }
});

test('M789 kernel: unknown env() without fallback fails closed as a typed row error; fallback is consumed', () => {
  const harness = setup([
    { selector: '.x', declarations: { 'padding-top': '5px' } },
    { selector: '.x', declarations: { 'padding-top': 'env(no-such-var)' } },
  ], { allowNodeErrors: true });
  try {
    const node = el('div', { className: 'x' });
    const res = harness.resolveTree(doc([node]), { viewport: VP });
    assert.equal(res.nodeErrors.length, 1, 'unresolvable env() is a typed row error');
    assert.equal(res.nodeErrors[0].name, 'UNSUPPORTED');
    assert.equal(res.nodeErrors[0].code, 2);
    // The winning env() with no fallback fails closed instead of resurrecting
    // the 5px loser: the kernel emits no row for the node (initial defaults).
    assert.equal(harness.getStyleRecordV2(node), null);
    assert.equal(harness.getComputedBox(node), null);
    // With a fallback, the fallback is consumed.
    const r2 = setup([{ selector: '.x', declarations: { 'padding-top': 'env(no-such-var, 12px)' } }]);
    try {
      const n2 = el('div', { className: 'x' });
      assert.equal(dec(r2, r2.resolveNode(n2, { viewport: VP })).lengths.paddingTop.value, 12);
    } finally {
      r2.dispose();
    }
  } finally {
    harness.dispose();
  }
});

// ---------- clip-path: inherit (M782) ----------

test('M789 .btn::before clip-path:inherit copies the originating element clip', () => {
  const harness = setup([
    { selector: '.btn', declarations: { 'clip-path': 'polygon(0 0, 100% 0, 100% 100%, 0 100%)' } },
    { selector: '.btn::before', declarations: { 'clip-path': 'inherit', content: '"x"' } },
  ]);
  try {
    const btn = el('div', { className: 'btn' });
    harness.resolveTree(doc([btn]), { viewport: VP });
    assert.equal(harness.getComputedBox(btn)?.clipPath?.type, 'polygon');
    harness.resolvePseudo(btn, '::before', { viewport: VP });
    const beforeClip = harness.getComputedBox(btn, '::before')?.clipPath;
    assert.equal(beforeClip?.type, 'polygon');
    assert.equal(beforeClip?.points?.length, 4);
    assert.equal(beforeClip?.points?.[1]?.x?.value, 100);
  } finally {
    harness.dispose();
  }
});

test('M789 clip-path:inherit on a child copies the parent structured clip; none/initial stays null', () => {
  const harness = setup([
    { selector: '.p', declarations: { 'clip-path': 'inset(10px)' } },
    { selector: '.c', declarations: { 'clip-path': 'inherit' } },
  ]);
  try {
    const child = el('div', { className: 'c' });
    const parent = el('div', { className: 'p', children: [child] });
    harness.resolveTree(doc([parent]), { viewport: VP });
    assert.equal(harness.getComputedBox(child)?.clipPath?.type, 'inset');
    assert.equal(harness.getComputedBox(child)?.clipPath?.top?.value, 10);

    // Parent without any clip-path: inherit resolves to the CSS initial (null),
    // and a computed-box record is still produced for the child.
    const r2 = setup([{ selector: '.c', declarations: { 'clip-path': 'inherit' } }]);
    try {
      const gc = el('div', { className: 'c' });
      const mid = el('div', { className: 'c', children: [gc] });
      const top = el('div', { children: [mid] });
      r2.resolveTree(doc([top]), { viewport: VP });
      assert.equal(r2.getComputedBox(mid)?.clipPath, null);
      assert.equal(r2.getComputedBox(gc)?.clipPath, null);
    } finally {
      r2.dispose();
    }

    // Explicit `clip-path: none` on the parent inherits as null too.
    const r3 = setup([
      { selector: '.p', declarations: { 'clip-path': 'none' } },
      { selector: '.c', declarations: { 'clip-path': 'inherit' } },
    ]);
    try {
      const ch3 = el('div', { className: 'c' });
      const pa3 = el('div', { className: 'p', children: [ch3] });
      r3.resolveTree(doc([pa3]), { viewport: VP });
      assert.equal(r3.getComputedBox(ch3)?.clipPath, null);
    } finally {
      r3.dispose();
    }
  } finally {
    harness.dispose();
  }
});

test('M789 clip-path:inherit follows parent STYLE-only updates (fingerprint coverage)', () => {
  const harness = setup([
    { selector: '.p', declarations: { 'clip-path': 'inset(10px)' } },
    { selector: '.c', declarations: { 'clip-path': 'inherit' } },
    { selector: '.p::before', declarations: { 'clip-path': 'inherit', content: '"x"' } },
  ]);
  try {
    const child = el('div', { className: 'c' });
    const parent = el('div', { className: 'p', children: [child] });
    harness.resolveTree(doc([parent]), { viewport: VP });
    harness.resolvePseudo(parent, '::before', { viewport: VP });
    assert.equal(harness.getComputedBox(child)?.clipPath?.top?.value, 10);
    assert.equal(harness.getComputedBox(parent, '::before')?.clipPath?.top?.value, 10);

    // STYLE-only inline write on the parent: the child and ::before (both
    // `clip-path: inherit`) must re-resolve without a full invalidate.
    parent.style = { 'clip-path': 'inset(30px)' };
    harness.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
    assert.equal(harness.getComputedBox(parent)?.clipPath?.top?.value, 30);
    assert.equal(harness.getComputedBox(child)?.clipPath?.top?.value, 30);
    harness.resolvePseudo(parent, '::before', { viewport: VP });
    assert.equal(harness.getComputedBox(parent, '::before')?.clipPath?.top?.value, 30);
  } finally {
    harness.dispose();
  }
});
