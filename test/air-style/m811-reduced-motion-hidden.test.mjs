import test from 'node:test';
import assert from 'node:assert/strict';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { matchesMedia } from '../../src/air-style/media-query.mjs';
import { BASE_HIDE_RULES, HIDDEN_SELECTOR } from '../../src/air-assembly/css-text.mjs';
import { STYLE_V2_ENUM, STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { createEnvState } from '../../src/viewport-env/env-state.mjs';
import { append, doc, el } from './helpers.mjs';

const VP = { width: 800, height: 600 };
const DISPLAY = {
  NONE: STYLE_V2_ENUM.display.none,
  BLOCK: STYLE_V2_ENUM.display.block,
  FLEX: STYLE_V2_ENUM.display.flex,
  GRID: STYLE_V2_ENUM.display.grid,
  INLINE_BLOCK: STYLE_V2_ENUM.display['inline-block'],
};
const disp = (res, node) => res.stylesV2.get(node)[STYLE_V2_WORD.DISPLAY];
const reduceVp = () => ({ ...VP, prefersReducedMotion: 'reduce' });
const noPrefVp = () => ({ ...VP, prefersReducedMotion: 'no-preference' });

function resolve(nodes, rules = [], viewport = VP, options = {}) {
  const resolver = createKernelTestHarness(rules, options);
  return { resolver, res: resolver.resolveTree(doc(nodes), { viewport }) };
}

// --- matchesMedia: prefers-reduced-motion (M811 task 1) ---

test('M811 matchesMedia reduces only when viewport prefers-reduced-motion', () => {
  assert.equal(matchesMedia('(prefers-reduced-motion: reduce)', reduceVp()), true);
  assert.equal(matchesMedia('(prefers-reduced-motion: reduce)', noPrefVp()), false);
  assert.equal(matchesMedia('(prefers-reduced-motion: no-preference)', noPrefVp()), true);
  assert.equal(matchesMedia('(prefers-reduced-motion: no-preference)', reduceVp()), false);
  assert.equal(matchesMedia('(prefers-reduced-motion)', reduceVp()), true);
  assert.equal(matchesMedia('(prefers-reduced-motion)', noPrefVp()), false);
  // Default and invalid states settle on no-preference, like viewport-env.
  assert.equal(matchesMedia('(prefers-reduced-motion: no-preference)', VP), true);
  assert.equal(matchesMedia('(prefers-reduced-motion: reduce)',
    { ...VP, prefersReducedMotion: 'whenever' }), false);
});

test('M811 matchesMedia accepts boolean / kebab-key / EnvState viewport motion state', () => {
  assert.equal(matchesMedia('(prefers-reduced-motion: reduce)',
    { ...VP, prefersReducedMotion: true }), true);
  assert.equal(matchesMedia('(prefers-reduced-motion: reduce)',
    { ...VP, prefersReducedMotion: false }), false);
  assert.equal(matchesMedia('(prefers-reduced-motion: reduce)',
    { ...VP, 'prefers-reduced-motion': 'reduce' }), true);
  assert.equal(matchesMedia('(prefers-reduced-motion: reduce)',
    { ...VP, reducedMotion: 'reduce' }), true);
  const env = createEnvState({ width: 800, height: 600, prefersReducedMotion: 'reduce' });
  assert.equal(matchesMedia('(prefers-reduced-motion: reduce)', env), true);
  assert.equal(matchesMedia('(prefers-reduced-motion: no-preference)', env), false);
  const envOff = createEnvState({ width: 800, height: 600 });
  assert.equal(matchesMedia('(prefers-reduced-motion: no-preference)', envOff), true);
});

test('M811 matchesMedia composes motion with width features and OR groups', () => {
  const q = '(min-width: 700px) and (prefers-reduced-motion: reduce)';
  assert.equal(matchesMedia(q, { ...reduceVp(), width: 800 }), true);
  assert.equal(matchesMedia(q, { ...reduceVp(), width: 600 }), false);
  assert.equal(matchesMedia(q, { ...noPrefVp(), width: 800 }), false);
  assert.equal(matchesMedia('(prefers-reduced-motion: reduce), (max-width: 500px)',
    { ...noPrefVp(), width: 400 }), true);
  assert.equal(matchesMedia('(prefers-reduced-motion: reduce), (max-width: 500px)',
    { ...noPrefVp(), width: 800 }), false);
});

test('M811 matchesMedia object form carries prefersReducedMotion', () => {
  assert.equal(matchesMedia({ prefersReducedMotion: 'reduce' }, reduceVp()), true);
  assert.equal(matchesMedia({ prefersReducedMotion: 'reduce' }, noPrefVp()), false);
  assert.equal(matchesMedia({ minWidth: 700, prefersReducedMotion: 'reduce' },
    { ...reduceVp(), width: 600 }), false);
});

// --- Kernel media gating + cache key (M811 task 1) ---

test('M811 kernel resolver gates a reduce-motion rule on the viewport motion state', () => {
  const rules = [{
    selector: '.banner',
    declarations: { display: 'none' },
    media: '(prefers-reduced-motion: reduce)',
  }];
  const rule2 = {
    selector: '.banner',
    declarations: { display: 'block' },
  };
  const reduced = el('div', { className: 'banner' });
  assert.equal(disp(resolve([reduced], [rule2, rules[0]], reduceVp()).res, reduced), DISPLAY.NONE);
  const calm = el('div', { className: 'banner' });
  assert.equal(disp(resolve([calm], [rule2, rules[0]], noPrefVp()).res, calm), DISPLAY.BLOCK);
  // Default viewport has no reduce preference.
  const plain = el('div', { className: 'banner' });
  assert.equal(disp(resolve([plain], [rule2, rules[0]]).res, plain), DISPLAY.BLOCK);
});

test('M811 flipping the motion state re-resolves instead of serving the cache', () => {
  const node = el('div', { className: 'banner' });
  const resolver = createKernelTestHarness([
    { selector: '.banner', declarations: { display: 'block' } },
    {
      selector: '.banner',
      declarations: { display: 'none' },
      media: '(prefers-reduced-motion: reduce)',
    },
  ]);
  try {
    const first = resolver.resolveTree(doc([node]), { viewport: noPrefVp() });
    assert.equal(disp(first, node), DISPLAY.BLOCK);
    const cached = resolver.resolveTree(doc([node]), { viewport: { ...VP, prefersReducedMotion: 'no-preference' } });
    assert.equal(cached.recomputedCount, 0, 'same motion state still cache-hits');
    const flipped = resolver.resolveTree(doc([node]), { viewport: reduceVp() });
    assert.equal(flipped.recomputedCount, 1, 'motion flip invalidates the cached entry');
    assert.equal(disp(flipped, node), DISPLAY.NONE);
  } finally {
    resolver.dispose();
  }
});

test('M811 kernel resolver gates pseudo-element rules on the motion state too', () => {
  const node = el('div', { className: 'banner' });
  const { resolver } = resolve([node], [{
    selector: '.banner::before',
    declarations: { content: '"x"', display: 'block' },
    media: '(prefers-reduced-motion: reduce)',
  }], reduceVp());
  try {
    assert.notEqual(resolver.resolvePseudo(node, '::before', { viewport: reduceVp() }), null);
    assert.equal(resolver.resolvePseudo(node, '::before', { viewport: noPrefVp() }), null);
  } finally {
    resolver.dispose();
  }
});

// --- UA [hidden] (M811 task 2) ---

test('M811 [hidden] hides every tag at UA origin, attribute forms included', {
  todo: 'kernel AST1 encodes attributes.hidden=false as the present attribute value "false", so UA [hidden] matches',
}, () => {
  const nodes = [
    el('div', { attributes: { hidden: '' } }),
    el('span', { attributes: { hidden: true } }),
    el('button', { attributes: { hidden: 'hidden' } }),
    el('custom-el', { attributes: { HIDDEN: '' } }),
    el('div', { attributes: { hidden: false } }),
    el('div'),
  ];
  const { resolver, res } = resolve(nodes);
  try {
    assert.equal(disp(res, nodes[0]), DISPLAY.NONE);
    assert.equal(disp(res, nodes[1]), DISPLAY.NONE);
    assert.equal(disp(res, nodes[2]), DISPLAY.NONE);
    assert.equal(disp(res, nodes[3]), DISPLAY.NONE, 'attribute names are case-insensitive');
    assert.equal(disp(res, nodes[5]), DISPLAY.BLOCK, 'no hidden attribute stays block');
    assert.equal(disp(res, nodes[4]), DISPLAY.BLOCK, 'hidden:false is not the attribute');
  } finally {
    resolver.dispose();
  }
});

test('M811 author display and inline style override the UA [hidden] rule', () => {
  const byClass = el('div', { className: 'shown', attributes: { hidden: '' } });
  const byStar = el('section', { attributes: { hidden: '' } });
  const byInline = el('span', { attributes: { hidden: '' }, style: { display: 'inline-block' } });
  const { resolver, res } = resolve([byClass, byStar, byInline], [
    { selector: '.shown', declarations: { display: 'flex' } },
    { selector: '*', declarations: { display: 'grid' } },
  ]);
  try {
    assert.equal(disp(res, byClass), DISPLAY.FLEX);
    assert.equal(disp(res, byStar), DISPLAY.GRID, 'even a * author rule beats the UA [hidden] rule');
    assert.equal(disp(res, byInline), DISPLAY.INLINE_BLOCK);
  } finally {
    resolver.dispose();
  }
});

test('M811 [hidden] wins UA display defaults but loses to author display: inherit / initial', () => {
  const plainHidden = el('span', { attributes: { hidden: '' } });
  const plain = resolve([plainHidden]);
  try {
    assert.equal(disp(plain.res, plainHidden), DISPLAY.NONE,
      'beats the tag default display: inline');
  } finally {
    plain.resolver.dispose();
  }
  const parent = el('div', { style: { display: 'flex' } });
  const child = el('div', { attributes: { hidden: '' }, style: { display: 'inherit' } });
  append(parent, child);
  const flex = resolve([parent]);
  try {
    assert.equal(disp(flex.res, child), DISPLAY.FLEX);
  } finally {
    flex.resolver.dispose();
  }
  const initialChild = el('p', { attributes: { hidden: '' }, style: { display: 'initial' } });
  const initial = resolve([initialChild]);
  try {
    assert.equal(disp(initial.res, initialChild), DISPLAY.BLOCK,
      'initial ignores the UA [hidden] declaration and reads the default block');
  } finally {
    initial.resolver.dispose();
  }
});

test('M811 author [hidden] rule composes with the UA rule (specificity / !important)', () => {
  const node = el('div', { className: 'panel', attributes: { hidden: '' } });
  const shown = resolve([node], [
    { selector: '.panel[hidden]', declarations: { display: 'block' } },
    { selector: '[hidden]', declarations: { display: 'none !important' } },
  ]);
  try {
    assert.equal(disp(shown.res, node), DISPLAY.NONE, 'author !important keeps it hidden');
  } finally {
    shown.resolver.dispose();
  }
  const node2 = el('div', { className: 'panel', attributes: { hidden: '' } });
  const shown2 = resolve([node2], [
    { selector: '[hidden]', declarations: { display: 'none' } },
    { selector: '.panel[hidden]', declarations: { display: 'block' } },
  ]);
  try {
    assert.equal(disp(shown2.res, node2), DISPLAY.BLOCK,
      'more specific author [hidden] rule overrides the equal-selector author rule');
  } finally {
    shown2.resolver.dispose();
  }
});

test('M811 uaDefaults:false disables the [hidden] rule with the other UA defaults', () => {
  const node = el('div', { attributes: { hidden: '' } });
  const { resolver, res } = resolve([node], [], VP, { uaDefaults: false });
  try {
    assert.equal(disp(res, node), DISPLAY.BLOCK);
  } finally {
    resolver.dispose();
  }
});

test('M811 UA [hidden] origin semantics and BASE_HIDE_RULES composition', () => {
  assert.equal(HIDDEN_SELECTOR, '[hidden]');
  // P2-1 (M811 r2): BASE_HIDE_RULES are fed to the kernel as ordinary
  // author-origin rules ahead of author CSS, so an author-origin [hidden]
  // entry (specificity [0,1,0]) would outrank low-specificity author display
  // rules (`div`, `*`) on hidden elements. The UA-origin [hidden] rule in the
  // style kernel already covers assembly (assembly never disables UA
  // defaults), so BASE_HIDE_RULES carries no [hidden] rule.
  assert.equal(BASE_HIDE_RULES.find((rule) => rule.selector === HIDDEN_SELECTOR), undefined,
    'BASE_HIDE_RULES must not carry an author-origin [hidden] rule');
  // The non-rendered base rule still hides script elements even with
  // UA defaults off.
  const script = el('script');
  const baseOnly = resolve([script], [], VP, { uaDefaults: false });
  try {
    assert.equal(disp(baseOnly.res, script), DISPLAY.NONE,
      'the non-rendered base rule still hides script elements');
  } finally {
    baseOnly.resolver.dispose();
  }
  // UA-origin [hidden] hides on the kernel default (UA defaults on) and loses
  // to every author declaration.
  const hidden = el('div', { attributes: { hidden: '' } });
  const uaOn = resolve([hidden]);
  try {
    assert.equal(disp(uaOn.res, hidden), DISPLAY.NONE, 'UA [hidden] hides when uaDefaults is on');
  } finally {
    uaOn.resolver.dispose();
  }
  const starHidden = el('section', { attributes: { hidden: '' } });
  const star = resolve([starHidden], [{ selector: '*', declarations: { display: 'block' } }]);
  try {
    assert.equal(disp(star.res, starHidden), DISPLAY.BLOCK,
      'UA-origin [hidden] loses to the lowest-specificity author rule');
  } finally {
    star.resolver.dispose();
  }
});
