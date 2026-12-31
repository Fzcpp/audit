// M789: air-style consumes env(safe-area-inset-*) from the viewport (wired to
// viewport-env's safe-area source) and `.btn::before { clip-path: inherit }`
// resolves the originating element's structured clip (M782 gap).
// Deleting any assertion below must turn the suite red (mutation teeth).
import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { evaluateCalc, parseLength, resolveLength } from '../../src/air-style/values.mjs';
import { createEnvState, getSafeAreaInsets } from '../../src/viewport-env/env-state.mjs';
import { STYLE_V2_UNIT } from '../../src/air-contracts/style-record-v2.mjs';
import { decodeStyleRecordV2Fields } from '../../src/air-style/style-record-v2-emit.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { doc, el } from './helpers.mjs';

const INSETS = { top: 47, right: 5, bottom: 34, left: 2 };
const VP = { width: 400, height: 800, safeAreaInsets: INSETS };
const dec = (rec) => decodeStyleRecordV2Fields(rec);

function setup(rules) {
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  return resolver;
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

// ---------- resolver-level env() consumption ----------

test('M789 resolver: bare env() and calc(env()) resolve on padding/margin/width slots', () => {
  const resolver = setup([{
    selector: '.x',
    declarations: {
      'padding-top': 'env(safe-area-inset-top, 3px)',
      'margin-top': 'calc(env(safe-area-inset-top) + 10px)',
      'padding-left': 'env(safe-area-inset-left)',
      width: 'calc(env(safe-area-inset-right) + 100px)',
    },
  }]);
  const node = el('div', { className: 'x' });
  const rec = resolver.resolveNode(node, { viewport: VP });
  const d = dec(rec);
  assert.equal(d.lengths.paddingTop.value, 47);
  assert.equal(d.lengths.marginTop.value, 57);
  assert.equal(d.lengths.paddingLeft.value, 2);
  assert.equal(d.lengths.width.unit, STYLE_V2_UNIT.px);
  assert.equal(d.lengths.width.value, 105);
});

test('M789 resolver: env() with kebab keys and EnvState snapshot; inset-only change re-resolves (contextKey)', () => {
  // Kebab-keyed viewport shape (as produced by env-state snapshot()).
  const kebabVp = {
    width: 400, height: 800,
    'safe-area-inset-top': 47, 'safe-area-inset-right': 0, 'safe-area-inset-bottom': 34, 'safe-area-inset-left': 0,
  };
  const resolver = setup([{ selector: '.x', declarations: { 'padding-bottom': 'env(safe-area-inset-bottom)' } }]);
  const node = el('div', { className: 'x' });
  let rec = resolver.resolveNode(node, { viewport: kebabVp });
  assert.equal(dec(rec).lengths.paddingBottom.value, 34);
  // Same width/height, different top inset only: must re-resolve, not cache-hit.
  rec = resolver.resolveNode(node, { viewport: { ...kebabVp, 'safe-area-inset-top': 99 } });
  assert.equal(dec(rec).lengths.paddingTop.value, 0); // padding-bottom still 34, resolved fresh
  assert.equal(dec(rec).lengths.paddingBottom.value, 34);
  assert.ok(resolver.stats.recomputedCount >= 2, 'inset-only change must recompute');

  // EnvState instance as viewport source (snapshot shape via getSafeAreaInsets).
  const env = createEnvState({ width: 400, height: 800, safeAreaInsets: { top: 20, bottom: 30 } });
  assert.deepEqual(getSafeAreaInsets(env.snapshot()), { top: 20, right: 0, bottom: 30, left: 0 });
  const r2 = setup([{ selector: '.x', declarations: { 'padding-top': 'env(safe-area-inset-top)' } }]);
  const n2 = el('div', { className: 'x' });
  const rec2 = r2.resolveNode(n2, { viewport: { ...env.snapshot() } });
  assert.equal(dec(rec2).lengths.paddingTop.value, 20);
});

test('M789 resolver: unknown env() without fallback drops the declaration (initial applies)', () => {
  const resolver = setup([
    { selector: '.x', declarations: { 'padding-top': '5px' } },
    { selector: '.x', declarations: { 'padding-top': 'env(no-such-var)' } },
  ]);
  const node = el('div', { className: 'x' });
  const rec = resolver.resolveNode(node, { viewport: VP });
  // The winning env() with no fallback fails closed (IACVT-style): the
  // declaration is dropped and the initial value applies, matching the
  // resolver's other invalid-length paths. A CSS-wide var() equivalent
  // would likewise stay dropped rather than resurrecting the 5px loser.
  assert.equal(dec(rec).lengths.paddingTop.value, 0);
  // With a fallback, the fallback is consumed.
  const r2 = setup([{ selector: '.x', declarations: { 'padding-top': 'env(no-such-var, 12px)' } }]);
  const n2 = el('div', { className: 'x' });
  assert.equal(dec(r2.resolveNode(n2, { viewport: VP })).lengths.paddingTop.value, 12);
});

// ---------- clip-path: inherit (M782) ----------

test('M789 .btn::before clip-path:inherit copies the originating element clip', () => {
  const resolver = setup([
    { selector: '.btn', declarations: { 'clip-path': 'polygon(0 0, 100% 0, 100% 100%, 0 100%)' } },
    { selector: '.btn::before', declarations: { 'clip-path': 'inherit', content: '"x"' } },
  ]);
  const btn = el('div', { className: 'btn' });
  resolver.resolveTree(doc([btn]), { viewport: VP });
  assert.equal(resolver.getBoxExtras(btn)?.clipPath?.type, 'polygon');
  resolver.resolvePseudo(btn, '::before', { viewport: VP });
  const beforeClip = resolver.getBoxExtras(btn, '::before')?.clipPath;
  assert.equal(beforeClip?.type, 'polygon');
  assert.equal(beforeClip?.points?.length, 4);
  assert.equal(beforeClip?.points?.[1]?.x?.value, 100);
});

test('M789 clip-path:inherit on a child copies the parent structured clip; none/initial stays null', () => {
  const resolver = setup([
    { selector: '.p', declarations: { 'clip-path': 'inset(10px)' } },
    { selector: '.c', declarations: { 'clip-path': 'inherit' } },
  ]);
  const child = el('div', { className: 'c' });
  const parent = el('div', { className: 'p', children: [child] });
  resolver.resolveTree(doc([parent]), { viewport: VP });
  assert.equal(resolver.getBoxExtras(child)?.clipPath?.type, 'inset');
  assert.equal(resolver.getBoxExtras(child)?.clipPath?.top?.value, 10);

  // Parent without any clip-path: inherit resolves to the CSS initial (null),
  // and a full extras record is still produced for the child.
  const r2 = setup([{ selector: '.c', declarations: { 'clip-path': 'inherit' } }]);
  const gc = el('div', { className: 'c' });
  const mid = el('div', { className: 'c', children: [gc] });
  const top = el('div', { children: [mid] });
  r2.resolveTree(doc([top]), { viewport: VP });
  assert.equal(r2.getBoxExtras(mid)?.clipPath, null);
  assert.equal(r2.getBoxExtras(gc)?.clipPath, null);

  // Explicit `clip-path: none` on the parent inherits as null too.
  const r3 = setup([
    { selector: '.p', declarations: { 'clip-path': 'none' } },
    { selector: '.c', declarations: { 'clip-path': 'inherit' } },
  ]);
  const ch3 = el('div', { className: 'c' });
  const pa3 = el('div', { className: 'p', children: [ch3] });
  r3.resolveTree(doc([pa3]), { viewport: VP });
  assert.equal(r3.getBoxExtras(ch3)?.clipPath, null);
});

test('M789 clip-path:inherit follows parent STYLE-only updates (fingerprint coverage)', () => {
  const resolver = setup([
    { selector: '.p', declarations: { 'clip-path': 'inset(10px)' } },
    { selector: '.c', declarations: { 'clip-path': 'inherit' } },
    { selector: '.p::before', declarations: { 'clip-path': 'inherit', content: '"x"' } },
  ]);
  const child = el('div', { className: 'c' });
  const parent = el('div', { className: 'p', children: [child] });
  resolver.resolveTree(doc([parent]), { viewport: VP });
  resolver.resolvePseudo(parent, '::before', { viewport: VP });
  assert.equal(resolver.getBoxExtras(child)?.clipPath?.top?.value, 10);
  assert.equal(resolver.getBoxExtras(parent, '::before')?.clipPath?.top?.value, 10);

  // STYLE-only inline write on the parent: the child and ::before (both
  // `clip-path: inherit`) must re-resolve without a full invalidate.
  parent.style = { 'clip-path': 'inset(30px)' };
  resolver.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
  assert.equal(resolver.getBoxExtras(parent)?.clipPath?.top?.value, 30);
  assert.equal(resolver.getBoxExtras(child)?.clipPath?.top?.value, 30);
  resolver.resolvePseudo(parent, '::before', { viewport: VP });
  assert.equal(resolver.getBoxExtras(parent, '::before')?.clipPath?.top?.value, 30);
});
