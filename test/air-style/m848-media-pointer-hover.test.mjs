import test from 'node:test';
import assert from 'node:assert/strict';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { matchesMedia } from '../../src/air-style/media-query.mjs';
import { DISPLAY } from '../../src/air-contracts/style-contract.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { normalizeStyle } from '../../src/air-runtime/render-plan-style.mjs';
import { createEnvState } from '../../src/viewport-env/env-state.mjs';
import { doc, el } from './helpers.mjs';

const VP = { width: 800, height: 600 };
const disp = (res, node) => normalizeStyle(null, null, null, { words: res.stylesV2.get(node), tables: res.sideTablesV2 }).display;
const rawDisp = (res, node) => res.stylesV2.get(node)[STYLE_V2_WORD.DISPLAY];
const coarseVp = (overrides = {}) => ({ ...VP, pointer: 'coarse', ...overrides });
const noPointerVp = (overrides = {}) => ({ ...VP, pointer: 'none', ...overrides });
const noHoverVp = (overrides = {}) => ({ ...VP, hover: 'none', ...overrides });

function resolveWith(nodes, rules, options) {
  const resolver = createKernelTestHarness(rules);
  return { resolver, res: resolver.resolveTree(doc(nodes), options) };
}

// --- matchesMedia: pointer / hover defaults and valued features ---

test('M848 plain viewport defaults to pointer fine and hover hover', () => {
  assert.equal(matchesMedia('(pointer: fine)', VP), true);
  assert.equal(matchesMedia('(pointer: coarse)', VP), false);
  assert.equal(matchesMedia('(pointer: none)', VP), false);
  assert.equal(matchesMedia('(hover: hover)', VP), true);
  assert.equal(matchesMedia('(hover: none)', VP), false);
  // any-* mirror the primary values when unset.
  assert.equal(matchesMedia('(any-pointer: fine)', VP), true);
  assert.equal(matchesMedia('(any-pointer: coarse)', VP), false);
  assert.equal(matchesMedia('(any-hover: hover)', VP), true);
  assert.equal(matchesMedia('(any-hover: none)', VP), false);
  // Bare features are true unless the value is none.
  assert.equal(matchesMedia('(pointer)', VP), true);
  assert.equal(matchesMedia('(hover)', VP), true);
  assert.equal(matchesMedia('(any-pointer)', VP), true);
  assert.equal(matchesMedia('(any-hover)', VP), true);
});

test('M848 pointer and hover valued and bare features follow the viewport state', () => {
  assert.equal(matchesMedia('(pointer: coarse)', coarseVp()), true);
  assert.equal(matchesMedia('(pointer: fine)', coarseVp()), false);
  assert.equal(matchesMedia('(pointer)', coarseVp()), true);
  assert.equal(matchesMedia('(any-pointer: coarse)', coarseVp()), true);
  assert.equal(matchesMedia('(any-pointer: fine)', coarseVp()), false);

  assert.equal(matchesMedia('(pointer: none)', noPointerVp()), true);
  assert.equal(matchesMedia('(pointer: fine)', noPointerVp()), false);
  assert.equal(matchesMedia('(pointer)', noPointerVp()), false);
  assert.equal(matchesMedia('(any-pointer)', noPointerVp()), false);
  assert.equal(matchesMedia('(any-pointer: none)', noPointerVp()), true);

  assert.equal(matchesMedia('(hover: none)', noHoverVp()), true);
  assert.equal(matchesMedia('(hover: hover)', noHoverVp()), false);
  assert.equal(matchesMedia('(hover)', noHoverVp()), false);
  assert.equal(matchesMedia('(any-hover: none)', noHoverVp()), true);
  assert.equal(matchesMedia('(any-hover)', noHoverVp()), false);

  // Kebab spellings on the viewport object, case/space-insensitive queries.
  assert.equal(matchesMedia('(any-pointer: coarse)', { ...VP, 'any-pointer': 'coarse' }), true);
  assert.equal(matchesMedia('(any-hover: none)', { ...VP, 'any-hover': 'none' }), true);
  assert.equal(matchesMedia('( POINTER : Coarse )', coarseVp()), true);
});

test('M848 accepts boolean hover, pointerCoarse and invalid-state defaults', () => {
  assert.equal(matchesMedia('(hover: none)', { ...VP, hover: false }), true);
  assert.equal(matchesMedia('(hover: hover)', { ...VP, hover: true }), true);
  assert.equal(matchesMedia('(pointer: coarse)', { ...VP, pointerCoarse: true }), true);
  assert.equal(matchesMedia('(pointer: fine)', { ...VP, pointerCoarse: false }), true);
  assert.equal(matchesMedia('(pointer: coarse)', { ...VP, pointerCoarse: false }), false);
  // Like the M811 motion normalization, an invalid keyword settles on the
  // default instead of throwing or matching a non-default value.
  assert.equal(matchesMedia('(pointer: fine)', { ...VP, pointer: 'banana' }), true);
  assert.equal(matchesMedia('(pointer: coarse)', { ...VP, pointer: 'banana' }), false);
  assert.equal(matchesMedia('(hover: hover)', { ...VP, hover: 'sometimes' }), true);
  assert.equal(matchesMedia('(hover: none)', { ...VP, hover: 'sometimes' }), false);
});

test('M848 EnvState instances and snapshots drive pointer/hover/any features', () => {
  const env = createEnvState({
    width: 800,
    height: 600,
    pointer: 'coarse',
    hover: 'none',
    anyPointer: 'fine',
    anyHover: 'hover',
  });
  assert.equal(matchesMedia('(pointer: coarse)', env), true);
  assert.equal(matchesMedia('(any-pointer: fine)', env), true);
  assert.equal(matchesMedia('(any-pointer: coarse)', env), false);
  assert.equal(matchesMedia('(hover: none)', env), true);
  assert.equal(matchesMedia('(hover)', env), false);
  assert.equal(matchesMedia('(any-hover: hover)', env), true);
  assert.equal(matchesMedia('(any-hover)', env), true);
  assert.equal(matchesMedia('(pointer: coarse)', env.snapshot()), true);
  assert.equal(matchesMedia('(any-pointer: fine)', env.snapshot()), true);

  const coarse = createEnvState({ width: 800, height: 600, pointerCoarse: true });
  assert.equal(matchesMedia('(pointer: coarse)', coarse), true);
  const plain = createEnvState({ width: 800, height: 600 });
  assert.equal(matchesMedia('(pointer: fine)', plain), true);
  assert.equal(matchesMedia('(hover: hover)', plain), true);
});

test('M848 env/media duck-types nest on the viewport with viewport precedence', () => {
  const nested = { ...VP, env: { pointer: 'coarse', hover: 'none' } };
  assert.equal(matchesMedia('(pointer: coarse)', nested), true);
  assert.equal(matchesMedia('(hover: none)', nested), true);
  const viaMedia = { ...VP, media: { pointer: 'coarse' } };
  assert.equal(matchesMedia('(pointer: coarse)', viaMedia), true);
  // env beats media; an explicit viewport field beats both.
  const layered = { ...VP, env: { pointer: 'fine' }, media: { pointer: 'coarse' } };
  assert.equal(matchesMedia('(pointer: fine)', layered), true);
  assert.equal(matchesMedia('(pointer: coarse)', layered), false);
  const topWins = { ...VP, pointer: 'fine', env: { pointer: 'coarse' } };
  assert.equal(matchesMedia('(pointer: fine)', topWins), true);
  assert.equal(matchesMedia('(pointer: coarse)', topWins), false);
});

test('M848 throwing media getters fall through to the next source without throwing', () => {
  const evil = { width: 800, height: 600, env: { pointer: 'coarse' } };
  Object.defineProperty(evil, 'pointer', {
    enumerable: true,
    get() { throw new Error('boom'); },
  });
  assert.equal(matchesMedia('(pointer: coarse)', evil), true);

  const evilEnv = {
    width: 800,
    height: 600,
    env: {},
    media: { hover: 'none' },
  };
  Object.defineProperty(evilEnv.env, 'hover', {
    enumerable: true,
    get() { throw new Error('boom'); },
  });
  assert.equal(matchesMedia('(hover: none)', evilEnv), true);

  const fullyEvil = { width: 800, height: 600 };
  Object.defineProperty(fullyEvil, 'pointer', {
    enumerable: true,
    get() { throw new Error('boom'); },
  });
  assert.equal(matchesMedia('(pointer: fine)', fullyEvil), true);
  assert.equal(matchesMedia('(pointer: coarse)', fullyEvil), false);
});

// --- matchesMedia: aspect-ratio ---

test('M848 aspect-ratio features compare against width/height', () => {
  // 800x600 -> 4/3; 800x400 -> 2; 1600x900 -> 16/9.
  assert.equal(matchesMedia('(aspect-ratio: 4/3)', VP), true);
  assert.equal(matchesMedia('(aspect-ratio: 16/9)', VP), false);
  assert.equal(matchesMedia('(min-aspect-ratio: 1/1)', VP), true);
  assert.equal(matchesMedia('(max-aspect-ratio: 1/1)', VP), false);
  assert.equal(matchesMedia('(min-aspect-ratio: 16/9)', VP), false);
  assert.equal(matchesMedia('(max-aspect-ratio: 16/9)', VP), true);

  const wide = { width: 800, height: 400 };
  assert.equal(matchesMedia('(aspect-ratio: 2)', wide), true);
  assert.equal(matchesMedia('(aspect-ratio: 2/1)', wide), true);
  assert.equal(matchesMedia('(min-aspect-ratio: 3/2)', wide), true);
  assert.equal(matchesMedia('(max-aspect-ratio: 3/2)', wide), false);
  assert.equal(matchesMedia('(min-aspect-ratio: 16/9)', { width: 1600, height: 900 }), true);
  assert.equal(matchesMedia('(aspect-ratio: 16/9)', { width: 1600, height: 900 }), true);

  // Zero height fails closed for every aspect feature.
  const flat = { width: 800, height: 0 };
  assert.equal(matchesMedia('(aspect-ratio: 1)', flat), false);
  assert.equal(matchesMedia('(min-aspect-ratio: 0)', flat), false);
  assert.equal(matchesMedia('(max-aspect-ratio: 999)', flat), false);
  // Invalid ratio targets fail closed.
  assert.equal(matchesMedia('(aspect-ratio: 1/0)', VP), false);
  assert.equal(matchesMedia('(aspect-ratio: abc)', VP), false);
  assert.equal(matchesMedia('(min-aspect-ratio: /)', VP), false);
});

test('M848 pointer/hover/aspect compose with dimensions and OR groups', () => {
  const q = '(pointer: coarse) and (min-width: 500px)';
  assert.equal(matchesMedia(q, coarseVp()), true);
  assert.equal(matchesMedia(q, coarseVp({ width: 400 })), false);
  assert.equal(matchesMedia(q, VP), false);
  assert.equal(matchesMedia('(hover: none), (max-width: 500px)', noHoverVp()), true);
  assert.equal(matchesMedia('(hover: none), (max-width: 500px)', VP), false);
  assert.equal(matchesMedia('(hover: none), (max-width: 500px)', { ...VP, width: 400 }), true);
  assert.equal(matchesMedia('(min-aspect-ratio: 16/9) and (hover)', { width: 1600, height: 900 }), true);
  assert.equal(matchesMedia('(min-aspect-ratio: 16/9) and (hover)', { width: 1600, height: 900, hover: 'none' }), false);
});

test('M848 unknown features and invalid discrete values still fail closed', () => {
  assert.equal(matchesMedia('(orientation: landscape)', VP), false);
  assert.equal(matchesMedia('(pointer: banana)', coarseVp()), false);
  assert.equal(matchesMedia('(hover: sometimes)', VP), false);
  assert.equal(matchesMedia('(any-pointer: banana)', VP), false);
});

// --- matchesMedia: object form ---

test('M848 object form carries pointer/hover/any and aspect fields', () => {
  assert.equal(matchesMedia({ pointer: 'coarse' }, coarseVp()), true);
  assert.equal(matchesMedia({ pointer: 'coarse' }, VP), false);
  assert.equal(matchesMedia({ hover: 'none' }, noHoverVp()), true);
  assert.equal(matchesMedia({ hover: false }, noHoverVp()), true);
  assert.equal(matchesMedia({ anyPointer: 'fine' }, VP), true);
  assert.equal(matchesMedia({ anyPointer: 'fine' }, coarseVp()), false);
  assert.equal(matchesMedia({ anyHover: 'hover' }, VP), true);
  assert.equal(matchesMedia({ 'any-pointer': 'coarse' }, coarseVp()), true);

  assert.equal(matchesMedia({ aspectRatio: '4/3' }, VP), true);
  assert.equal(matchesMedia({ aspectRatio: '16/9' }, VP), false);
  assert.equal(matchesMedia({ aspectRatio: 2 }, { width: 800, height: 400 }), true);
  assert.equal(matchesMedia({ minAspectRatio: '16/9' }, VP), false);
  assert.equal(matchesMedia({ minAspectRatio: '16/9' }, { width: 1600, height: 900 }), true);
  assert.equal(matchesMedia({ 'min-aspect-ratio': '16/9' }, { width: 1600, height: 900 }), true);
  assert.equal(matchesMedia({ maxAspectRatio: 1.5 }, VP), true);
  assert.equal(matchesMedia({ maxAspectRatio: 1.5 }, { width: 800, height: 400 }), false);

  // Invalid values fail closed; undefined fields are ignored.
  assert.equal(matchesMedia({ pointer: 'banana' }, VP), false);
  assert.equal(matchesMedia({ pointer: 'banana' }, coarseVp()), false);
  assert.equal(matchesMedia({ minAspectRatio: 'nope' }, VP), false);
  assert.equal(matchesMedia({ aspectRatio: '1/0' }, VP), false);
  assert.equal(matchesMedia({ pointer: undefined, minWidth: 700 }, VP), true);
  assert.equal(matchesMedia({ pointer: undefined, minWidth: 900 }, VP), false);
});

// --- Kernel resolver integration ---

test('M848 kernel resolver gates element rules on pointer and hover media', () => {
  const pointerRules = [
    { selector: '.banner', declarations: { display: 'block' } },
    { selector: '.banner', declarations: { display: 'none' }, media: '(pointer: coarse)' },
  ];
  const fine = el('div', { className: 'banner' });
  const fineRun = resolveWith([fine], pointerRules, { viewport: VP });
  try {
    assert.equal(disp(fineRun.res, fine), DISPLAY.BLOCK);
  } finally {
    fineRun.resolver.dispose();
  }
  const coarse = el('div', { className: 'banner' });
  const coarseRun = resolveWith([coarse], pointerRules, { viewport: coarseVp() });
  try {
    assert.equal(disp(coarseRun.res, coarse), DISPLAY.NONE);
  } finally {
    coarseRun.resolver.dispose();
  }

  const hoverRules = [
    { selector: '.banner', declarations: { display: 'block' } },
    { selector: '.banner', declarations: { display: 'none' }, media: '(hover: none)' },
  ];
  const canHover = el('div', { className: 'banner' });
  const canHoverRun = resolveWith([canHover], hoverRules, { viewport: VP });
  try {
    assert.equal(disp(canHoverRun.res, canHover), DISPLAY.BLOCK);
  } finally {
    canHoverRun.resolver.dispose();
  }
  const touchOnly = el('div', { className: 'banner' });
  const touchRun = resolveWith([touchOnly], hoverRules, { viewport: noHoverVp() });
  try {
    assert.equal(disp(touchRun.res, touchOnly), DISPLAY.NONE);
  } finally {
    touchRun.resolver.dispose();
  }
});

test('M848 kernel resolver consumes options.env and options.media duck-types', () => {
  const rules = [
    { selector: '.banner', declarations: { display: 'block' } },
    { selector: '.banner', declarations: { display: 'none' }, media: '(pointer: coarse)' },
  ];
  const cases = [
    ['env', { viewport: VP, env: { pointer: 'coarse' } }, DISPLAY.NONE],
    ['media', { viewport: VP, media: { pointer: 'coarse' } }, DISPLAY.NONE],
    ['envState', { viewport: VP, env: createEnvState({ width: 800, height: 600, pointer: 'coarse' }) }, DISPLAY.NONE],
    ['precedence', { viewport: { ...VP, pointer: 'fine' }, env: { pointer: 'coarse' } }, DISPLAY.BLOCK],
  ];
  for (const [label, options, expected] of cases) {
    const node = el('div', { className: 'banner' });
    const run = resolveWith([node], rules, options);
    try {
      assert.equal(disp(run.res, node), expected, label);
    } finally {
      run.resolver.dispose();
    }
  }
});

test('M848 flipping pointer state re-resolves instead of serving the cache', () => {
  const node = el('div', { className: 'banner' });
  const resolver = createKernelTestHarness([
    { selector: '.banner', declarations: { display: 'block' } },
    { selector: '.banner', declarations: { display: 'none' }, media: '(pointer: coarse)' },
  ]);
  try {
    const first = resolver.resolveTree(doc([node]), { viewport: VP });
    assert.equal(disp(first, node), DISPLAY.BLOCK);
    const cached = resolver.resolveTree(doc([node]), { viewport: { ...VP } });
    assert.equal(cached.recomputedCount, 0, 'same pointer state still cache-hits');
    const flipped = resolver.resolveTree(doc([node]), { viewport: coarseVp() });
    assert.equal(flipped.recomputedCount, 1, 'pointer flip invalidates the cached entry');
    assert.equal(disp(flipped, node), DISPLAY.NONE);
    const again = resolver.resolveTree(doc([node]), { viewport: { ...VP, pointer: 'coarse' } });
    assert.equal(again.recomputedCount, 0, 'settled coarse state cache-hits again');
  } finally {
    resolver.dispose();
  }
});

test('M848 flipping hover and env aspect state re-resolves media-gated rules', () => {
  const hoverNode = el('div', { className: 'banner' });
  const hoverResolver = createKernelTestHarness([
    { selector: '.banner', declarations: { display: 'block' } },
    { selector: '.banner', declarations: { display: 'none' }, media: '(hover: none)' },
  ]);
  try {
    assert.equal(disp(hoverResolver.resolveTree(doc([hoverNode]), { viewport: VP }), hoverNode), DISPLAY.BLOCK);
    const hoverFlipped = hoverResolver.resolveTree(doc([hoverNode]), { viewport: noHoverVp() });
    assert.equal(hoverFlipped.recomputedCount, 1, 'hover flip invalidates the cached entry');
    assert.equal(disp(hoverFlipped, hoverNode), DISPLAY.NONE);
  } finally {
    hoverResolver.dispose();
  }

  // Width/height stay fixed here, so only the env aspect field can flip
  // the outcome - this pins aspect to the cache context key.
  const aspectNode = el('div', { className: 'banner' });
  const aspectResolver = createKernelTestHarness([
    { selector: '.banner', declarations: { display: 'block' } },
    { selector: '.banner', declarations: { display: 'none' }, media: '(aspect-ratio: 2/1)' },
  ]);
  try {
    assert.equal(disp(aspectResolver.resolveTree(doc([aspectNode]), { viewport: VP }), aspectNode), DISPLAY.BLOCK);
    const aspectFlipped = aspectResolver.resolveTree(doc([aspectNode]), { viewport: VP, env: { aspectRatio: 2 } });
    assert.equal(aspectFlipped.recomputedCount, 1, 'env aspect flip invalidates the cached entry');
    assert.equal(disp(aspectFlipped, aspectNode), DISPLAY.NONE);
  } finally {
    aspectResolver.dispose();
  }
});

test('M848 kernel resolver gates pseudo-element rules on hover media', () => {
  const node = el('div', { className: 'banner' });
  const { resolver } = resolveWith([node], [{
    selector: '.banner::before',
    declarations: { content: '"x"', display: 'block' },
    media: '(hover: none)',
  }], { viewport: noHoverVp() });
  try {
    assert.notEqual(resolver.resolvePseudo(node, '::before', { viewport: noHoverVp() }), null);
    assert.equal(resolver.resolvePseudo(node, '::before', { viewport: VP }), null);
    assert.equal(rawDisp(resolver.resolveTree(doc([node]), { viewport: noHoverVp() }), node), 2, 'hover:none viewport resolves display: block');
  } finally {
    resolver.dispose();
  }
});
