import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver, matchesMedia } from '../../src/air-style/resolver.mjs';
import {
  DISPLAY,
  STYLE_U32,
  readStyleF32,
  readStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { doc, el } from './helpers.mjs';

// M1282: live viewport (same resolver instance, viewport object mutated in
// place as a resize handler would), custom-property inheritance down the
// tree, and the `!important` cascade tiers. Pure Node, no host globals:
// the "live" resize is modeled by mutating the options objects that
// callers already pass per call (`{ viewport }`, `{ env }`, `{ media }`),
// which is exactly how air-runtime / air-assembly thread the current
// window size into resolveTree/resolveDirty/getFlexBasis.
//
// CSS cascade reference (Cascade 5, origin/importance tiers, low -> high):
//   UA normal < author normal < inline normal < author !important
//   < inline !important < UA !important.
// Specificity and source order only break ties *within* a tier, so an
// author `!important` beats a normal inline style and a higher-specificity
// normal author rule (resolver.test.mjs already pins the first two; this
// file pins the live-viewport and inheritance interactions around them).
//
// Custom properties (CSS Variables 1): every custom property is inherited
// by default; the inherited value is the parent's *computed* value, so a
// `var()` in a custom value is substituted with the custom properties of
// the element where the custom property is defined, not where it is used.
// `initial` on a custom property yields the guaranteed-invalid value: a
// `var()` referencing it uses its fallback (or makes the declaration
// invalid at computed-value time when no fallback is given). `unset` and
// `inherit` on a custom property behave as `inherit` (they are inherited).

const f = (res, node, index) => readStyleF32(res.styles.get(node), index);
const u = (res, node, index) => readStyleU32(res.styles.get(node), index);

// ---------------------------------------------------------------------------
// Live viewport: same StyleResolver instance, viewport mutated in place.
// ---------------------------------------------------------------------------

test('M1282 live viewport: mutating the same viewport object flips @media rules', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.card', declarations: { backgroundColor: '#ff0000', width: '100px' } },
    { selector: '.card', media: '(max-width: 800px)', declarations: { backgroundColor: '#0000ff', width: '50px' } },
  ]);
  const card = el('div', { className: 'card' });
  const root = doc([card]);
  const vp = { width: 1000, height: 600 };

  const wide = r.resolveTree(root, { viewport: vp });
  assert.equal(f(wide, card, STYLE_U32.BG_COLOR_R), 1);
  assert.equal(f(wide, card, STYLE_U32.BG_COLOR_B), 0);
  assert.equal(f(wide, card, STYLE_U32.WIDTH_V), 100);

  // Resize: the *same* options object identity, new innerWidth.
  vp.width = 700;
  const narrow = r.resolveTree(root, { viewport: vp });
  assert.equal(narrow.recomputedCount, 1, 'viewport flip re-resolves the node');
  assert.equal(f(narrow, card, STYLE_U32.BG_COLOR_R), 0);
  assert.equal(f(narrow, card, STYLE_U32.BG_COLOR_B), 1);
  assert.equal(f(narrow, card, STYLE_U32.WIDTH_V), 50);
  assert.notEqual(narrow.styles.get(card), wide.styles.get(card));

  // Settled size cache-hits again; resizing back restores the wide rule.
  const settled = r.resolveTree(root, { viewport: vp });
  assert.equal(settled.recomputedCount, 0);
  assert.equal(settled.styles.get(card), narrow.styles.get(card));
  vp.width = 1000;
  const wideAgain = r.resolveTree(root, { viewport: vp });
  assert.equal(wideAgain.recomputedCount, 1);
  assert.equal(f(wideAgain, card, STYLE_U32.BG_COLOR_R), 1);
  assert.equal(f(wideAgain, card, STYLE_U32.WIDTH_V), 100);

  // Height features are live too.
  const r2 = new StyleResolver();
  r2.setRules([
    { selector: '.card', declarations: { width: '10px' } },
    { selector: '.card', media: '(min-height: 900px)', declarations: { height: '9px' } },
  ]);
  const card2 = el('div', { className: 'card' });
  const root2 = doc([card2]);
  const vp2 = { width: 1000, height: 600 };
  assert.equal(f(r2.resolveTree(root2, { viewport: vp2 }), card2, STYLE_U32.HEIGHT_V), 0);
  vp2.height = 1000;
  assert.equal(f(r2.resolveTree(root2, { viewport: vp2 }), card2, STYLE_U32.HEIGHT_V), 9);
});

test('M1282 live viewport: object-form media and standalone matchesMedia re-read mutated objects', () => {
  const vp = { width: 700, height: 600 };
  const media = { maxWidth: 800 };
  assert.equal(matchesMedia(media, vp), true);
  media.maxWidth = 600;
  assert.equal(matchesMedia(media, vp), false, 'mutated object media must not serve the memoized result');

  const range = { minWidth: 600 };
  assert.equal(matchesMedia(range, vp), true);
  range.minWidth = 800;
  assert.equal(matchesMedia(range, vp), false);

  const pointerMedia = { pointer: 'fine' };
  assert.equal(matchesMedia(pointerMedia, vp), true);
  pointerMedia.pointer = 'coarse';
  assert.equal(matchesMedia(pointerMedia, vp), false);

  // The resolver path uses the same object media form.
  const r = new StyleResolver();
  r.setRules([
    { selector: '.card', declarations: { backgroundColor: '#ff0000' } },
    { selector: '.card', media: media, declarations: { backgroundColor: '#0000ff' } },
  ]);
  const card = el('div', { className: 'card' });
  const root = doc([card]);
  // media.maxWidth is now 600, width 700: red wins.
  assert.equal(f(r.resolveTree(root, { viewport: vp }), card, STYLE_U32.BG_COLOR_R), 1);
  media.maxWidth = 800;
  const flipped = r.resolveTree(root, { viewport: vp });
  assert.equal(flipped.recomputedCount, 1, 'object-media mutation invalidates the cached entry');
  assert.equal(f(flipped, card, STYLE_U32.BG_COLOR_B), 1);
});

test('M1282 live viewport: env/media duck-types mutated in place re-resolve', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.card', declarations: { backgroundColor: '#ff0000' } },
    { selector: '.card', media: '(pointer: coarse)', declarations: { backgroundColor: '#0000ff' } },
  ]);
  const card = el('div', { className: 'card' });
  const root = doc([card]);
  const vp = { width: 1000, height: 600 };
  const env = { pointer: 'fine' };
  assert.equal(f(r.resolveTree(root, { viewport: vp, env }), card, STYLE_U32.BG_COLOR_R), 1);
  env.pointer = 'coarse';
  const flipped = r.resolveTree(root, { viewport: vp, env });
  assert.equal(flipped.recomputedCount, 1);
  assert.equal(f(flipped, card, STYLE_U32.BG_COLOR_B), 1);

  // Nested viewport.env mutation is picked up live as well.
  const r2 = new StyleResolver();
  r2.setRules([
    { selector: '.card', declarations: { backgroundColor: '#ff0000' } },
    { selector: '.card', media: '(pointer: coarse)', declarations: { backgroundColor: '#0000ff' } },
  ]);
  const card2 = el('div', { className: 'card' });
  const root2 = doc([card2]);
  const vp2 = { width: 1000, height: 600, env: { pointer: 'fine' } };
  assert.equal(f(r2.resolveTree(root2, { viewport: vp2 }), card2, STYLE_U32.BG_COLOR_R), 1);
  vp2.env.pointer = 'coarse';
  assert.equal(f(r2.resolveTree(root2, { viewport: vp2 }), card2, STYLE_U32.BG_COLOR_B), 1);
  assert.equal(matchesMedia('(pointer: coarse)', vp2), true);
  vp2.env.pointer = 'fine';
  assert.equal(matchesMedia('(pointer: coarse)', vp2), false);
});

test('M1282 live viewport: vw lengths and calc(var()) follow the mutated width', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.p', declarations: { '--w': '50vw' } },
    { selector: '.c', declarations: { width: 'calc(var(--w) + 10px)', gap: '10vw' } },
  ]);
  const child = el('div', { className: 'c' });
  const parent = el('div', { className: 'p', children: [child] });
  const vp = { width: 1000, height: 600 };
  const wide = r.resolveTree(parent, { viewport: vp });
  assert.equal(f(wide, child, STYLE_U32.WIDTH_V), 510);
  assert.equal(f(wide, child, STYLE_U32.GAP_X), 100);
  vp.width = 700;
  const narrow = r.resolveTree(parent, { viewport: vp });
  assert.equal(f(narrow, child, STYLE_U32.WIDTH_V), 360);
  assert.equal(f(narrow, child, STYLE_U32.GAP_X), 70);
});

test('M1282 live viewport: media-gated custom property flips children on resize', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.p', declarations: { '--cut': '12px' } },
    { selector: '.p', media: '(max-width: 800px)', declarations: { '--cut': '3px' } },
    { selector: '.c', declarations: { width: 'var(--cut)' } },
  ]);
  const child = el('div', { className: 'c' });
  const parent = el('div', { className: 'p', children: [child] });
  const vp = { width: 1000, height: 600 };
  assert.equal(f(r.resolveTree(parent, { viewport: vp }), child, STYLE_U32.WIDTH_V), 12);
  vp.width = 700;
  const narrow = r.resolveTree(parent, { viewport: vp });
  assert.equal(narrow.recomputedCount, 2, 'parent and inheriting child both re-resolve');
  assert.equal(f(narrow, child, STYLE_U32.WIDTH_V), 3);
});

test('M1282 live viewport: query APIs (resolveNode/resolvePseudo/getFlexBasis) see the mutated viewport', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.card', declarations: { width: '100px' } },
    { selector: '.card', media: '(max-width: 800px)', declarations: { width: '50px', flexBasis: '33px' } },
    { selector: '.card::before', declarations: { content: '"x"', width: '10px' } },
    { selector: '.card::before', media: '(max-width: 800px)', declarations: { content: '"x"', width: '20px' } },
  ]);
  const card = el('div', { className: 'card' });
  const root = doc([card]);
  const vp = { width: 1000, height: 600 };
  r.resolveTree(root, { viewport: vp });
  assert.equal(f({ styles: new Map([[card, r.resolveNode(card, { viewport: vp })]]) }, card, STYLE_U32.WIDTH_V), 100);
  assert.equal(r.getFlexBasis(card, { viewport: vp }), null);
  assert.equal(readStyleF32(r.resolvePseudo(card, '::before', { viewport: vp }), STYLE_U32.WIDTH_V), 10);

  vp.width = 700;
  assert.equal(readStyleF32(r.resolveNode(card, { viewport: vp }), STYLE_U32.WIDTH_V), 50);
  assert.deepEqual(r.getFlexBasis(card, { viewport: vp }), { unit: 'px', value: 33 });
  assert.equal(readStyleF32(r.resolvePseudo(card, '::before', { viewport: vp }), STYLE_U32.WIDTH_V), 20);
});

// ---------------------------------------------------------------------------
// Custom property inheritance.
// ---------------------------------------------------------------------------

test('M1282 custom properties inherit to children (width, calc(), box-shadow, border-color)', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.parent', declarations: { '--cut': '12px', '--card-bg': '#00ff00' } },
    {
      selector: '.child',
      declarations: {
        width: 'var(--cut)',
        marginLeft: 'calc(var(--cut) + 3px)',
        paddingTop: 'var(--cut)',
        backgroundColor: 'var(--card-bg)',
        border: '2px solid var(--card-bg)',
        boxShadow: '0 0 var(--cut) var(--card-bg)',
      },
    },
  ]);
  const child = el('div', { className: 'child' });
  const parent = el('div', { className: 'parent', children: [child] });
  const res = r.resolveTree(parent, { viewport: { width: 1000, height: 600 } });
  assert.equal(f(res, child, STYLE_U32.WIDTH_V), 12);
  assert.equal(f(res, child, STYLE_U32.ML), 15);
  assert.equal(f(res, child, STYLE_U32.PT), 12);
  assert.equal(f(res, child, STYLE_U32.BG_COLOR_G), 1);
  assert.equal(f(res, child, STYLE_U32.BORDER_COLOR_G), 1);
  const shadow = res.sideTables.shadows[u(res, child, STYLE_U32.AUX_SHADOW_REF)];
  assert.equal(shadow.boxShadow[0].blur, 12);
  assert.equal(shadow.boxShadow[0].color.g, 1);
});

test('M1282 custom property override on the child shadows the parent value', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.parent', declarations: { '--cut': '12px' } },
    { selector: '.plain', declarations: { width: 'var(--cut)' } },
    { selector: '.over', declarations: { '--cut': '20px', width: 'var(--cut)' } },
    { selector: '.leaf', declarations: { width: 'var(--cut)' } },
  ]);
  const plain = el('div', { className: 'plain' });
  const leaf = el('span', { className: 'leaf' });
  const over = el('div', { className: 'over', children: [leaf] });
  const inlineLeaf = el('span', { className: 'leaf' });
  const inlineOver = el('div', { style: { '--cut': '20px' }, children: [inlineLeaf] });
  const parent = el('div', { className: 'parent', children: [plain, over, inlineOver] });
  const res = r.resolveTree(parent, { viewport: { width: 1000, height: 600 } });
  assert.equal(f(res, plain, STYLE_U32.WIDTH_V), 12);
  assert.equal(f(res, over, STYLE_U32.WIDTH_V), 20);
  assert.equal(f(res, leaf, STYLE_U32.WIDTH_V), 20, 'grandchild inherits the overridden value');
  assert.equal(f(res, inlineLeaf, STYLE_U32.WIDTH_V), 20, 'inline custom property also shadows');
});

test('M1282 custom properties inherit through levels and from :root / inline parents', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: ':root', declarations: { '--card-bg': '#00ff00' } },
    { selector: '.leaf', declarations: { backgroundColor: 'var(--card-bg)' } },
  ]);
  const leaf = el('div', { className: 'leaf' });
  const mid = el('div', { children: [leaf] });
  const html = el('html', { children: [mid] });
  const res = r.resolveTree(doc([html]), { viewport: { width: 1000, height: 600 } });
  assert.equal(f(res, leaf, STYLE_U32.BG_COLOR_G), 1);

  const r2 = new StyleResolver();
  r2.setRules([{ selector: '.c', declarations: { backgroundColor: 'var(--card-bg)' } }]);
  const c2 = el('div', { className: 'c' });
  const p2 = el('div', { style: { cssText: '--card-bg: rgb(0, 128, 255)' }, children: [c2] });
  const res2 = r2.resolveTree(p2, { viewport: { width: 1000, height: 600 } });
  assert.equal(f(res2, c2, STYLE_U32.BG_COLOR_B), 1);
});

test('M1282 var() chains substitute at the defining element (cross-level inheritance)', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.gp', declarations: { '--a': '5px' } },
    { selector: '.mid', declarations: { '--b': 'var(--a)' } },
    { selector: '.leaf', declarations: { width: 'var(--b)' } },
  ]);
  const leaf = el('div', { className: 'leaf' });
  const mid = el('div', { className: 'mid', children: [leaf] });
  const gp = el('div', { className: 'gp', children: [mid] });
  assert.equal(f(r.resolveTree(gp, { viewport: { width: 1000, height: 600 } }), leaf, STYLE_U32.WIDTH_V), 5);

  // --b is defined on .mid; when .mid also overrides --a, var(--b) on the
  // leaf sees .mid's --a (substitution happens where --b is defined).
  const r2 = new StyleResolver();
  r2.setRules([
    { selector: '.gp', declarations: { '--a': '5px' } },
    { selector: '.mid', declarations: { '--a': '9px', '--b': 'var(--a)' } },
    { selector: '.leaf', declarations: { width: 'var(--b)' } },
  ]);
  const leaf2 = el('div', { className: 'leaf' });
  const mid2 = el('div', { className: 'mid', children: [leaf2] });
  const gp2 = el('div', { className: 'gp', children: [mid2] });
  assert.equal(f(r2.resolveTree(gp2, { viewport: { width: 1000, height: 600 } }), leaf2, STYLE_U32.WIDTH_V), 9);
});

test('M1282 custom property CSS-wide keywords: initial is guaranteed-invalid, inherit/unset inherit', () => {
  const probe = (decls) => {
    const r = new StyleResolver();
    r.setRules([
      { selector: '.p', declarations: { '--cut': '12px' } },
      { selector: '.c', declarations: decls },
    ]);
    const c = el('div', { className: 'c' });
    const p = el('div', { className: 'p', children: [c] });
    return f(r.resolveTree(p, { viewport: { width: 1000, height: 600 } }), c, STYLE_U32.ML);
  };
  const widthOf = (decls) => {
    const r = new StyleResolver();
    r.setRules([
      { selector: '.p', declarations: { '--cut': '12px' } },
      { selector: '.c', declarations: decls },
    ]);
    const c = el('div', { className: 'c' });
    const p = el('div', { className: 'p', children: [c] });
    return f(r.resolveTree(p, { viewport: { width: 1000, height: 600 } }), c, STYLE_U32.WIDTH_V);
  };
  // `initial` -> guaranteed-invalid: var() fallback applies, bare var() invalid.
  assert.equal(probe({ '--cut': 'initial', marginLeft: 'var(--cut, 4px)' }), 4);
  assert.equal(widthOf({ '--cut': 'initial', width: 'var(--cut)' }), 0);
  // `inherit` / `unset` on a custom property inherit the parent value (12px).
  assert.equal(probe({ '--cut': 'inherit', marginLeft: 'var(--cut, 4px)' }), 12);
  assert.equal(probe({ '--cut': 'unset', marginLeft: 'var(--cut, 4px)' }), 12);
  // A normal override still wins, and a missing property uses the fallback.
  assert.equal(probe({ '--cut': '20px', marginLeft: 'var(--cut, 4px)' }), 20);
  assert.equal(widthOf({ width: 'var(--missing, 4px)' }), 4);

  // Same ruling when the wide keyword arrives via inline style.
  const r = new StyleResolver();
  r.setRules([
    { selector: '.p', declarations: { '--cut': '12px' } },
    { selector: '.c', declarations: { marginLeft: 'var(--cut, 4px)' } },
  ]);
  const c = el('div', { className: 'c', style: { '--cut': 'initial' } });
  const p = el('div', { className: 'p', children: [c] });
  assert.equal(f(r.resolveTree(p, { viewport: { width: 1000, height: 600 } }), c, STYLE_U32.ML), 4);
});

test('M1282 parent custom-property change reaches children through resolveTree/resolveNode', () => {
  const r = new StyleResolver();
  r.setRules([{ selector: '.c', declarations: { width: 'var(--cut)' } }]);
  const child = el('div', { className: 'c' });
  const parent = el('div', { style: { '--cut': '12px' }, children: [child] });
  const vp = { width: 1000, height: 600 };
  assert.equal(f(r.resolveTree(parent, { viewport: vp }), child, STYLE_U32.WIDTH_V), 12);
  parent.style['--cut'] = '30px';
  const next = r.resolveTree(parent, { viewport: vp });
  assert.equal(f(next, child, STYLE_U32.WIDTH_V), 30);
  assert.equal(next.recomputedCount, 2, 'parent fingerprint change re-resolves the child');

  // The same propagation happens via resolveNode (ancestors re-resolved).
  const r2 = new StyleResolver();
  r2.setRules([
    { selector: '.p12', declarations: { '--cut': '12px' } },
    { selector: '.p30', declarations: { '--cut': '30px' } },
    { selector: '.c', declarations: { width: 'var(--cut)' } },
  ]);
  const c2 = el('div', { className: 'c' });
  const p2 = el('div', { className: 'p12', children: [c2] });
  assert.equal(readStyleF32(r2.resolveNode(c2, { viewport: vp }), STYLE_U32.WIDTH_V), 12);
  p2.className = 'p30';
  assert.equal(readStyleF32(r2.resolveNode(c2, { viewport: vp }), STYLE_U32.WIDTH_V), 30);
});

test('M1282 resolveDirty on a descendant re-resolves ancestors for inherited custom properties', () => {
  // The dirty record names the child (its var() consumer), but the custom
  // property that changed lives on the parent. resolveDirty must not serve
  // the child's stale entry: the parent's inherited fingerprint changed,
  // so the child re-derives var(--cut) from the fresh parent entry.
  const r = new StyleResolver();
  r.setRules([{ selector: '.c', declarations: { width: 'var(--cut)' } }]);
  const child = el('div', { className: 'c' });
  const parent = el('div', { style: { '--cut': '12px' }, children: [child] });
  const vp = { width: 1000, height: 600 };
  assert.equal(f(r.resolveTree(parent, { viewport: vp }), child, STYLE_U32.WIDTH_V), 12);
  parent.style['--cut'] = '30px';
  const byStyle = r.resolveDirty([{ node: child, mask: DIRTY.STYLE }], { viewport: vp });
  assert.equal(f(byStyle, child, STYLE_U32.WIDTH_V), 30);
  assert.equal(readStyleF32(r.resolveNode(child, { viewport: vp }), STYLE_U32.WIDTH_V), 30);

  parent.style['--cut'] = '44px';
  const byClass = r.resolveDirty([{ node: child, mask: DIRTY.CLASS }], { viewport: vp });
  assert.equal(f(byClass, child, STYLE_U32.WIDTH_V), 44);
});

// ---------------------------------------------------------------------------
// !important cascade tiers.
// ---------------------------------------------------------------------------

test('M1282 !important beats higher-specificity and later normal author rules', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.x', declarations: { color: 'red !important' } },
    { selector: '#hero', declarations: { color: 'blue' } },
    { selector: 'div.x', declarations: { color: '#00ff00' } },
  ]);
  const n = el('div', { className: 'x', id: 'hero' });
  const rec = r.resolveTree(n, { viewport: { width: 1000, height: 600 } }).styles.get(n);
  assert.equal(readStyleF32(rec, STYLE_U32.COLOR_R), 1);
  assert.equal(readStyleF32(rec, STYLE_U32.COLOR_B), 0);

  // Within the !important tier, specificity still decides.
  const r2 = new StyleResolver();
  r2.setRules([
    { selector: '.x', declarations: { color: 'red !important' } },
    { selector: '#hero', declarations: { color: 'blue !important' } },
  ]);
  const n2 = el('div', { className: 'x', id: 'hero' });
  const rec2 = r2.resolveTree(n2, { viewport: { width: 1000, height: 600 } }).styles.get(n2);
  assert.equal(readStyleF32(rec2, STYLE_U32.COLOR_B), 1);
});

test('M1282 author !important beats normal inline; inline !important beats author !important', () => {
  const rules = [{ selector: '.x', declarations: { color: 'red !important' } }];
  const vp = { width: 1000, height: 600 };

  const r1 = new StyleResolver();
  r1.setRules(rules);
  const normalInline = el('div', { className: 'x', style: { color: 'blue' } });
  const rec1 = r1.resolveTree(normalInline, { viewport: vp }).styles.get(normalInline);
  assert.equal(readStyleF32(rec1, STYLE_U32.COLOR_R), 1, 'author !important > inline normal');
  assert.equal(readStyleF32(rec1, STYLE_U32.COLOR_B), 0);

  const r2 = new StyleResolver();
  r2.setRules(rules);
  const importantInline = el('div', { className: 'x', style: { color: 'blue !important' } });
  const rec2 = r2.resolveTree(importantInline, { viewport: vp }).styles.get(importantInline);
  assert.equal(readStyleF32(rec2, STYLE_U32.COLOR_B), 1, 'inline !important > author !important');
  assert.equal(readStyleF32(rec2, STYLE_U32.COLOR_R), 0);

  // Normal inline still beats a normal author rule (tier below !important).
  const r3 = new StyleResolver();
  r3.setRules([{ selector: '.x', declarations: { color: 'red' } }]);
  const n3 = el('div', { className: 'x', style: { color: 'blue' } });
  assert.equal(readStyleF32(r3.resolveTree(n3, { viewport: vp }).styles.get(n3), STYLE_U32.COLOR_B), 1);
});

test('M1282 !important tiers apply to shorthands, side tables and custom properties', () => {
  const vp = { width: 1000, height: 600 };

  // Important shorthand beats a later normal longhand and a normal inline
  // longhand; important longhand beats a later normal shorthand.
  const r = new StyleResolver();
  r.setRules([
    { selector: '.x', declarations: { margin: '3px !important' } },
    { selector: '.x', declarations: { marginLeft: '9px' } },
  ]);
  const n = el('div', { className: 'x', style: { marginLeft: '8px' } });
  const rec = r.resolveTree(n, { viewport: vp }).styles.get(n);
  assert.equal(readStyleF32(rec, STYLE_U32.ML), 3);
  assert.equal(readStyleF32(rec, STYLE_U32.MT), 3);

  const r2 = new StyleResolver();
  r2.setRules([
    { selector: '.x', declarations: { marginLeft: '9px !important' } },
    { selector: '.x', declarations: { margin: '3px' } },
  ]);
  const n2 = el('div', { className: 'x' });
  const rec2 = r2.resolveTree(n2, { viewport: vp }).styles.get(n2);
  assert.equal(readStyleF32(rec2, STYLE_U32.ML), 9);
  assert.equal(readStyleF32(rec2, STYLE_U32.MT), 3);

  // Side-table property (box-shadow) follows the same tiers.
  const r3 = new StyleResolver();
  r3.setRules([{ selector: '.x', declarations: { boxShadow: '0 0 2px #ff0000 !important' } }]);
  const n3 = el('div', { className: 'x', style: { boxShadow: '0 0 9px #0000ff' } });
  const res3 = r3.resolveTree(n3, { viewport: vp });
  const shadow = res3.sideTables.shadows[readStyleU32(res3.styles.get(n3), STYLE_U32.AUX_SHADOW_REF)];
  assert.equal(shadow.boxShadow[0].blur, 2);
  assert.equal(shadow.boxShadow[0].color.r, 1);
  assert.equal(shadow.boxShadow[0].color.b, 0);

  // Custom properties cascade with the same tiers: author !important
  // beats a normal inline custom property; inline !important beats it back.
  const r4 = new StyleResolver();
  r4.setRules([{ selector: '.x', declarations: { '--gap': '30px !important', width: 'var(--gap)' } }]);
  const n4 = el('div', { className: 'x', style: { '--gap': '7px' } });
  assert.equal(readStyleF32(r4.resolveTree(n4, { viewport: vp }).styles.get(n4), STYLE_U32.WIDTH_V), 30);
  const n5 = el('div', { className: 'x', style: { '--gap': '7px !important' } });
  assert.equal(readStyleF32(r4.resolveTree(n5, { viewport: vp }).styles.get(n5), STYLE_U32.WIDTH_V), 7);
});

test('M1282 !important inside a media rule only applies while the live viewport matches', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '#hero', declarations: { color: '#0000ff' } },
    { selector: '.x', media: '(max-width: 800px)', declarations: { color: '#ff0000 !important' } },
  ]);
  const n = el('div', { className: 'x', id: 'hero', style: { color: '#00ff00' } });
  const vp = { width: 1000, height: 600 };
  const wide = r.resolveTree(n, { viewport: vp }).styles.get(n);
  // No media match: normal inline beats the id rule.
  assert.equal(readStyleF32(wide, STYLE_U32.COLOR_G), 1);
  vp.width = 700;
  const narrow = r.resolveTree(n, { viewport: vp }).styles.get(n);
  // Media matches: author !important beats inline normal and the id rule.
  assert.equal(readStyleF32(narrow, STYLE_U32.COLOR_R), 1);
  assert.equal(readStyleF32(narrow, STYLE_U32.COLOR_G), 0);
  assert.equal(readStyleF32(narrow, STYLE_U32.COLOR_B), 0);
});

test('M1282 inherited custom property is the parent computed value (parent !important does not block child override)', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.p', declarations: { '--cut': '12px !important' } },
    { selector: '.c', declarations: { '--cut': '20px', width: 'var(--cut)' } },
    { selector: '.plain', declarations: { width: 'var(--cut)' } },
  ]);
  const child = el('div', { className: 'c' });
  const plain = el('div', { className: 'plain' });
  const parent = el('div', { className: 'p', children: [child, plain] });
  const res = r.resolveTree(parent, { viewport: { width: 1000, height: 600 } });
  assert.equal(f(res, plain, STYLE_U32.WIDTH_V), 12);
  assert.equal(f(res, child, STYLE_U32.WIDTH_V), 20);
});
