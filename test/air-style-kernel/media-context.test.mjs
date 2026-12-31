/**
 * M248: AST1 media-context + global pseudo-state header block (bit3).
 *
 * Covers:
 *   - backward-compatible AST1 header bit3 layout: 32-byte block (pointer,
 *     hover, any-pointer, any-hover, prefers-reduced-motion, global
 *     pseudo-state bits, aspect ratio f64) appended after the flags word
 *     (after the bit2 safe-area block when both are set); flag clear keeps
 *     the pre-M248 byte layout;
 *   - media string feature parity against JS `matchesMedia` across default
 *     and supplied media contexts (width/height strict grammar,
 *     pointer/hover/any-* bare+valued, prefers-reduced-motion strict values,
 *     aspect-ratio / min / max with ratio + decimal syntax and the 1e-9
 *     relative equality tolerance, zero-height fail-closed, explicit ratio
 *     override, comma OR / `and` AND);
 *   - pseudo-state inputs: per-node `pseudo_state_bits` OR header global
 *     pseudo-state bits, asserted against the literal CSS cascade outcome
 *     (specificity, `:has()`, `:not()`, `:is()`, `:enabled` fail-closed);
 *   - fail-closed negatives: encoder RangeErrors for invalid media/state
 *     inputs, AST1 decoder statuses 103/104/107 for truncated media blocks,
 *     bad aspect ratios, invalid enum words and unknown pseudo-state bits,
 *     and APR1 decode rejection of unknown state pseudos (`:visited`) mirroring
 *     JS `parseSelectorList(':visited')` throwing.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { matchesMedia } from '../../src/air-style/media-query.mjs';
import { SelectorError, parseSelectorList } from '../../src/air-style/selector.mjs';
import {
  encodePrecompiledRules,
  decodePrecompiledRules,
} from '../../tools/air-compiler/precompiled-rules.mjs';
import {
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';
import { doc, el } from '../air-style/helpers.mjs';
import {
  encodeTree,
  elementNodeIndices,
  TREE_FLAG_MEDIA_CONTEXT,
  TREE_FLAG_SAFE_AREA_INSETS,
} from './tree-encode.mjs';
import { runKernel } from './wasm.mjs';

const VIEWPORT = Object.freeze({ width: 1000, height: 800 });
const WIDTH_VALUE_BITS = new Uint32Array(new Float32Array([10]).buffer)[0];

function f32Bits(n) {
  return new Uint32Array(new Float32Array([n]).buffer)[0];
}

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
        media: rule.media === undefined ? null : rule.media,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

function rev0Projection(words) {
  const projected = new Uint32Array(words);
  projected[0] = 0;
  for (let word = 120; word < 128; word += 1) projected[word] = 0;
  return projected;
}

function jsViewportOf(viewport, media) {
  const out = { ...viewport };
  if (!media) return out;
  if (media.pointer !== undefined) out.pointer = media.pointer;
  if (media.pointerCoarse !== undefined) out.pointerCoarse = media.pointerCoarse;
  if (media.hover !== undefined) out.hover = media.hover;
  if (media.anyPointer !== undefined) out.anyPointer = media.anyPointer;
  if (media.anyHover !== undefined) out.anyHover = media.anyHover;
  if (media.prefersReducedMotion !== undefined) out.prefersReducedMotion = media.prefersReducedMotion;
  if (media.aspectRatio !== undefined) out.aspectRatio = media.aspectRatio;
  return out;
}

function singleDivRoot() {
  return doc([el('div', { className: 'a' })]);
}

test('M248 AST1 media-context block: layout, backward compatibility and combined ordering', () => {
  const root = singleDivRoot();
  const legacy = encodeTree(root, { viewport: VIEWPORT });
  const legacyView = new DataView(legacy.buffer, legacy.byteOffset, legacy.byteLength);
  assert.equal(legacyView.getUint32(36, true) & TREE_FLAG_MEDIA_CONTEXT, 0, 'legacy header bit3 clear');
  assert.equal(TREE_FLAG_MEDIA_CONTEXT, 1 << 3);

  const media = {
    pointer: 'coarse',
    hover: 'none',
    anyPointer: 'fine',
    anyHover: 'hover',
    prefersReducedMotion: 'reduce',
    aspectRatio: '16/9',
  };
  const mediaTree = encodeTree(root, { viewport: VIEWPORT, media, pseudoStates: ['hover', 'focus'] });
  assert.equal(mediaTree.length, legacy.length + 32, 'media-context block is 32 bytes');
  const mv = new DataView(mediaTree.buffer, mediaTree.byteOffset, mediaTree.byteLength);
  assert.equal(mv.getUint32(36, true) & TREE_FLAG_MEDIA_CONTEXT, TREE_FLAG_MEDIA_CONTEXT);
  assert.equal(mv.getUint32(36, true) & TREE_FLAG_SAFE_AREA_INSETS, 0);
  assert.equal(mv.getUint32(40, true), 2, 'pointer coarse');
  assert.equal(mv.getUint32(44, true), 2, 'hover none');
  assert.equal(mv.getUint32(48, true), 1, 'any-pointer fine');
  assert.equal(mv.getUint32(52, true), 1, 'any-hover hover');
  assert.equal(mv.getUint32(56, true), 1, 'prefers-reduced-motion reduce');
  assert.equal(mv.getUint32(60, true), (1 << 0) | (1 << 2), 'global pseudo bits hover|focus');
  assert.equal(mv.getFloat64(64, true), 16 / 9, 'aspect ratio f64');

  // Bit3-only empty media option writes an all-default block; safe-area +
  // media blocks follow the flags word in ascending bit order (bit2 first).
  const combined = encodeTree(root, {
    viewport: VIEWPORT,
    safeAreaInsets: [47, 5, 34, 2],
    media: {},
  });
  assert.equal(combined.length, legacy.length + 32 + 32);
  const cv = new DataView(combined.buffer, combined.byteOffset, combined.byteLength);
  assert.equal(
    cv.getUint32(36, true) & (TREE_FLAG_SAFE_AREA_INSETS | TREE_FLAG_MEDIA_CONTEXT),
    TREE_FLAG_SAFE_AREA_INSETS | TREE_FLAG_MEDIA_CONTEXT,
  );
  assert.equal(cv.getFloat64(40, true), 47, 'safe-area block starts at 40');
  assert.equal(cv.getFloat64(64, true), 2, 'last safe-area inset at 64');
  assert.equal(cv.getUint32(72, true), 0, 'media pointer unset');
  assert.equal(cv.getUint32(92, true), 0, 'media pseudo bits 0');
  assert.equal(cv.getFloat64(96, true), 0, 'media aspect ratio 0 = derive');

  // Alias spellings normalize like JS normalizeViewport.
  const aliased = encodeTree(root, {
    viewport: VIEWPORT,
    media: {
      pointerCoarse: true,
      hover: true,
      'any-pointer': 'fine',
      'any-hover': 'hover',
      'prefers-reduced-motion': 'reduce',
      'aspect-ratio': '5/4',
    },
    pseudoStates: 'focus-visible',
  });
  const av = new DataView(aliased.buffer, aliased.byteOffset, aliased.byteLength);
  assert.equal(av.getUint32(40, true), 2, 'pointerCoarse true -> coarse');
  assert.equal(av.getUint32(44, true), 1, 'hover boolean true -> hover');
  assert.equal(av.getUint32(48, true), 1);
  assert.equal(av.getUint32(52, true), 1);
  assert.equal(av.getUint32(56, true), 1);
  assert.equal(av.getUint32(60, true), 1 << 3, 'focus-visible bit');
  assert.equal(av.getFloat64(64, true), 5 / 4);

  const prefAlias = encodeTree(root, {
    viewport: VIEWPORT,
    media: { 'prefer-reduced-motion': 'reduce' },
  });
  const pv = new DataView(prefAlias.buffer, prefAlias.byteOffset, prefAlias.byteLength);
  assert.equal(pv.getUint32(56, true), 1, 'prefer-reduced-motion alias accepted at encode');
  const boolHover = encodeTree(root, { viewport: VIEWPORT, media: { hover: false } });
  const bv = new DataView(boolHover.buffer, boolHover.byteOffset, boolHover.byteLength);
  assert.equal(bv.getUint32(44, true), 2, 'hover boolean false -> none');
  const boolObject = encodeTree(root, {
    viewport: VIEWPORT,
    pseudoStates: { hover: true, active: false, checked: true },
  });
  const ov = new DataView(boolObject.buffer, boolObject.byteOffset, boolObject.byteLength);
  assert.equal(ov.getUint32(60, true), (1 << 0) | (1 << 6), 'boolean object pseudo states');
});

test('M248 tree encoder rejects invalid media/pseudo values fail-closed', () => {
  const root = singleDivRoot();
  const badOptions = [
    ['media string', { media: 'coarse' }],
    ['media array', { media: [] }],
    ['pointer value', { media: { pointer: 'bogus' } }],
    ['pointer boolean', { media: { pointer: true } }],
    ['pointer coarse non-bool', { media: { pointerCoarse: 'yes' } }],
    ['hover value', { media: { hover: 'maybe' } }],
    ['hover number', { media: { hover: 1 } }],
    ['anyPointer value', { media: { anyPointer: 'fine!' } }],
    ['anyPointer bogus', { media: { anyPointer: 'bogus' } }],
    ['anyHover value', { media: { anyHover: 'coarse' } }],
    ['reduced motion value', { media: { prefersReducedMotion: 'sometimes' } }],
    ['reduced motion number', { media: { prefersReducedMotion: 1 } }],
    ['aspect negative', { media: { aspectRatio: -1 } }],
    ['aspect NaN', { media: { aspectRatio: Number.NaN } }],
    ['aspect infinity', { media: { aspectRatio: Number.POSITIVE_INFINITY } }],
    ['aspect zero denominator', { media: { aspectRatio: '16/0' } }],
    ['aspect empty denominator', { media: { aspectRatio: '16/' } }],
    ['aspect negative numerator', { media: { aspectRatio: '-16/9' } }],
    ['aspect malformed ratio', { media: { aspectRatio: 'a/b' } }],
    ['aspect triple ratio', { media: { aspectRatio: '16/9/2' } }],
    ['aspect empty string', { media: { aspectRatio: '  ' } }],
    ['pseudo unknown', { pseudoStates: ['bogus'] }],
    ['pseudo visited', { pseudoStates: ['visited'] }],
    ['pseudo non-string', { pseudoStates: [42] }],
    ['pseudo non-boolean object', { pseudoStates: { hover: 'yes' } }],
    ['pseudo invalid type', { pseudoStates: 42 }],
    ['globalPseudoStates alias unknown', { globalPseudoStates: ['nope'] }],
  ];
  for (const [label, options] of badOptions) {
    assert.throws(
      () => encodeTree(root, { viewport: VIEWPORT, ...options }),
      RangeError,
      label,
    );
  }
});

const MEDIA_CASES = [
  '(min-width: 1000px)',
  '(min-width: 1000)',
  '(min-width: 1000 px)',
  '(min-width: 1e3px)',
  '(min-width: -1px)',
  '(min-width: .5px)',
  '(min-width: 1000.0px)',
  '(width: 1000px)',
  '(height: 800px)',
  '(max-width: 1200px)',
  '(min-width: 1200px)',
  '(aspect-ratio: 5/4)',
  '(aspect-ratio: 5 / 4)',
  '(aspect-ratio: 1.25)',
  '(aspect-ratio: 1.2500000001)',
  '(aspect-ratio: 1.2501)',
  '(min-aspect-ratio: 5/4)',
  '(max-aspect-ratio: 5/4)',
  '(min-aspect-ratio: 6/4)',
  '(max-aspect-ratio: 1)',
  '(aspect-ratio: 0/1)',
  '(aspect-ratio: 5/0)',
  '(aspect-ratio: 5/-4)',
  '(aspect-ratio: 1e1)',
  '(aspect-ratio)',
  '(min-aspect-ratio: 16/0)',
  '(aspect-ratio: 16/9)',
  '(min-aspect-ratio: 16/9)',
  '(max-aspect-ratio: 16/9)',
  '(aspect-ratio: 1.7777777777777777)',
  '(aspect-ratio: 1.777777777)',
  '(aspect-ratio: 1.777777)',
  '(pointer: fine)',
  '(pointer: coarse)',
  '(pointer: none)',
  '(pointer)',
  '(any-pointer: fine)',
  '(any-pointer: coarse)',
  '(any-pointer)',
  '(any-pointer: none)',
  '(hover: hover)',
  '(hover: none)',
  '(hover)',
  '(any-hover: hover)',
  '(any-hover: none)',
  '(any-hover)',
  '(prefers-reduced-motion: reduce)',
  '(prefers-reduced-motion: no-preference)',
  '(prefers-reduced-motion: bogus)',
  '(prefers-reduced-motion)',
  '(prefer-reduced-motion: reduce)',
  '(min-width: 1000px) and (aspect-ratio: 5/4)',
  '(min-width: 1000px) and (aspect-ratio: 16/9)',
  '(aspect-ratio: 16/9), (max-width: 1200px)',
  '(orientation: landscape)',
  '(min-resolution: 2dppx)',
  '(aspect-ratio: 5/4) extra',
  'screen and (min-width: 1000px)',
  'all',
  'only screen',
  'not screen',
];

const MEDIA_CONFIGS = [
  { name: 'default', viewport: { width: 1000, height: 800 }, media: undefined },
  {
    name: 'coarse-none-reduce-16-9',
    viewport: { width: 1000, height: 800 },
    media: {
      pointer: 'coarse',
      hover: 'none',
      anyPointer: 'fine',
      anyHover: 'hover',
      prefersReducedMotion: 'reduce',
      aspectRatio: '16/9',
    },
  },
  {
    name: 'fine-hover-nopreference-5-4',
    viewport: { width: 1000, height: 800 },
    media: {
      pointer: 'fine',
      hover: 'hover',
      prefersReducedMotion: 'no-preference',
      aspectRatio: 1.25,
    },
  },
  {
    name: 'none-bool-hover',
    viewport: { width: 1000, height: 800 },
    media: { pointer: 'none', hover: false, anyPointer: 'none', anyHover: false, prefersReducedMotion: true },
  },
  {
    name: 'pointerCoarse-any-override',
    viewport: { width: 1000, height: 800 },
    media: { pointerCoarse: true, hover: true, anyPointer: 'fine', anyHover: 'hover', prefersReducedMotion: false },
  },
  { name: 'zero-height', viewport: { width: 1000, height: 0 }, media: undefined },
  {
    name: 'zero-height-explicit-ratio',
    viewport: { width: 1000, height: 0 },
    media: { aspectRatio: '5/4' },
  },
  {
    name: 'aspect-zero-derives',
    viewport: { width: 1000, height: 800 },
    media: { aspectRatio: 0 },
  },
];

const KNOWN_NEGATIVES = [
  '(min-width: 1000 px)',
  '(min-width: 1e3px)',
  '(min-width: -1px)',
  '(aspect-ratio: 1.2501)',
  '(aspect-ratio: 0/1)',
  '(aspect-ratio: 5/0)',
  '(aspect-ratio: 5/-4)',
  '(aspect-ratio: 1e1)',
  '(aspect-ratio)',
  '(min-aspect-ratio: 16/0)',
  '(prefers-reduced-motion: bogus)',
  '(prefer-reduced-motion: reduce)',
  '(orientation: landscape)',
  '(min-resolution: 2dppx)',
  '(aspect-ratio: 5/4) extra',
  'not screen',
];

test('M248 media string parity vs JS matchesMedia across default and supplied header contexts', async () => {
  const rules = MEDIA_CASES.map((media, i) => ({
    selector: `.m${i}`,
    media,
    declarations: { width: '10px' },
  }));
  const rulesBytes = rulesToApr1(rules);
  for (const config of MEDIA_CONFIGS) {
    const root = doc(MEDIA_CASES.map((_, i) => el('div', { className: `m${i}` })));
    const treeOptions = { viewport: config.viewport };
    if (config.media !== undefined) treeOptions.media = config.media;
    const treeBytes = encodeTree(root, treeOptions);
    const run = await runKernel(rulesBytes, treeBytes);
    assert.equal(run.treeStatus, 0, `${config.name}: tree accepted`);
    assert.equal(run.status, 0, `${config.name}: resolve ok`);
    const jsViewport = jsViewportOf(config.viewport, config.media);
    for (let i = 0; i < MEDIA_CASES.length; i += 1) {
      const media = MEDIA_CASES[i];
      const expected = matchesMedia(media, jsViewport);
      const idx = i + 1;
      assert.equal(run.errors[idx], 0, `${config.name} ${media}: row error 0`);
      assert.equal(
        run.records[idx][STYLE_V2_WORD.WIDTH_UNIT],
        expected ? STYLE_V2_UNIT.px : STYLE_V2_UNIT.autoKeyword,
        `${config.name} ${media}: width unit matches JS matchesMedia (${expected})`,
      );
      assert.equal(
        run.records[idx][STYLE_V2_WORD.WIDTH_VALUE],
        expected ? WIDTH_VALUE_BITS : 0,
        `${config.name} ${media}: width value matches JS matchesMedia (${expected})`,
      );
    }
    // Known-invalid strings are negative in JS too (oracle not silently broad).
    for (const negative of KNOWN_NEGATIVES) {
      assert.equal(matchesMedia(negative, jsViewport), false, `${config.name} negative JS ${negative}`);
    }
  }
});

test('M248 aspect-ratio media features: derived ratio, explicit override, tolerance and fail-closed', async () => {
  const cases = [
    ['(aspect-ratio: 5/4)', true],
    ['(min-aspect-ratio: 5/4)', true],
    ['(max-aspect-ratio: 5/4)', true],
    ['(min-aspect-ratio: 6/4)', false],
    ['(max-aspect-ratio: 4/4)', false],
    ['(aspect-ratio: 1.2500000001)', true],
    ['(aspect-ratio: 1.2501)', false],
    ['(aspect-ratio)', false],
  ];
  const rules = cases.map(([media], i) => ({
    selector: `.a${i}`,
    media,
    declarations: { width: '10px' },
  }));
  const rulesBytes = rulesToApr1(rules);

  const runDefaults = async (viewport, media) => {
    const root = doc(cases.map((_, i) => el('div', { className: `a${i}` })));
    const treeOptions = { viewport };
    if (media !== undefined) treeOptions.media = media;
    return runKernel(rulesBytes, encodeTree(root, treeOptions));
  };

  // Derived ratio 1000/800 = 5/4 with the legacy header (bit3 clear).
  const derived = await runDefaults(VIEWPORT);
  assert.equal(derived.treeStatus, 0);
  cases.forEach(([, expect], i) => {
    assert.equal(
      derived.records[i + 1][STYLE_V2_WORD.WIDTH_UNIT],
      expect ? STYLE_V2_UNIT.px : STYLE_V2_UNIT.autoKeyword,
      `derived ${cases[i][0]}`,
    );
  });

  // Explicit header ratio 16/9 overrides the derived 5/4: exact/min/max 5/4
  // fail closed against 16/9 while a 16/9-exact rule matches.
  const ratioCases = [
    { selector: '.r0', media: '(aspect-ratio: 16/9)', declarations: { width: '10px' } },
    { selector: '.r1', media: '(aspect-ratio: 5/4)', declarations: { width: '10px' } },
    { selector: '.r2', media: '(min-aspect-ratio: 16/9)', declarations: { width: '10px' } },
    { selector: '.r3', media: '(max-aspect-ratio: 16/9)', declarations: { width: '10px' } },
    { selector: '.r4', media: '(min-aspect-ratio: 17/9)', declarations: { width: '10px' } },
  ];
  const ratioRoot = doc([el('div', { className: 'r0' }), el('div', { className: 'r1' }), el('div', { className: 'r2' }), el('div', { className: 'r3' }), el('div', { className: 'r4' })]);
  const ratioRun = await runKernel(
    rulesToApr1(ratioCases),
    encodeTree(ratioRoot, { viewport: VIEWPORT, media: { aspectRatio: '16/9' } }),
  );
  assert.equal(ratioRun.treeStatus, 0);
  assert.deepEqual(
    [0, 1, 2, 3, 4].map((k) => ratioRun.records[1 + k][STYLE_V2_WORD.WIDTH_UNIT]),
    [STYLE_V2_UNIT.px, STYLE_V2_UNIT.autoKeyword, STYLE_V2_UNIT.px, STYLE_V2_UNIT.px, STYLE_V2_UNIT.autoKeyword],
  );

  // Zero-height viewport fails closed for every aspect feature unless an
  // explicit ratio is supplied.
  const zeroHeight = await runDefaults({ width: 1000, height: 0 });
  cases.forEach(([media], i) => {
    assert.equal(
      zeroHeight.records[i + 1][STYLE_V2_WORD.WIDTH_UNIT],
      STYLE_V2_UNIT.autoKeyword,
      `zero-height fails closed ${media}`,
    );
  });
  const zeroHeightExplicit = await runDefaults({ width: 1000, height: 0 }, { aspectRatio: '5/4' });
  assert.equal(zeroHeightExplicit.records[1][STYLE_V2_WORD.WIDTH_UNIT], STYLE_V2_UNIT.px, 'explicit ratio rescues zero height');
  assert.equal(zeroHeightExplicit.records[2][STYLE_V2_WORD.WIDTH_UNIT], STYLE_V2_UNIT.px);
  assert.equal(zeroHeightExplicit.records[3][STYLE_V2_WORD.WIDTH_UNIT], STYLE_V2_UNIT.px);
  assert.equal(zeroHeightExplicit.records[4][STYLE_V2_WORD.WIDTH_UNIT], STYLE_V2_UNIT.autoKeyword);
});

const STATE_RULES = [
  { selector: ':hover', declarations: { color: '#ff0000' } },
  { selector: '.b:active', declarations: { width: '10px' } },
  { selector: ':focus', declarations: { width: '20px' } },
  { selector: '.c:hover:active', declarations: { width: '30px' } },
  { selector: 'button:disabled', declarations: { width: '40px' } },
  { selector: 'button:enabled', declarations: { width: '50px' } },
  { selector: 'input:checked', declarations: { width: '60px' } },
  { selector: 'input:enabled', declarations: { width: '70px' } },
  { selector: '.d:not(:hover)', declarations: { width: '80px' } },
  { selector: '.e:is(:hover, :focus)', declarations: { width: '90px' } },
  { selector: '.anchor:has(.child:hover)', declarations: { width: '100px' } },
  { selector: '.child:focus-visible', declarations: { width: '110px' } },
  { selector: '.f:focus-within', declarations: { width: '120px' } },
];

function buildStateRoot() {
  const child = el('div', { className: 'child' });
  const anchor = el('div', { className: 'anchor', children: [child] });
  const b = el('div', { className: 'b' });
  b.__pseudoStates = ['active'];
  const c = el('div', { className: 'c' });
  c.__pseudoStates = ['active'];
  const f = el('div', { className: 'f' });
  f.__pseudoStates = ['focus-within'];
  const btn = el('button', { className: 'btn' });
  const chk = el('input', { className: 'chk' });
  const chkAttr = el('input', { className: 'chk-attr', attributes: { checked: '' } });
  return doc([
    el('div', { className: 'p' }),
    b,
    c,
    el('div', { className: 'd' }),
    el('div', { className: 'e' }),
    anchor,
    f,
    btn,
    chk,
    chkAttr,
  ]);
}

async function runStateParity(globalStates, media) {
  const rulesBytes = rulesToApr1(STATE_RULES);
  const treeOptions = { viewport: VIEWPORT };
  if (media) treeOptions.media = media;
  if (globalStates) treeOptions.pseudoStates = globalStates;
  const kernelRoot = buildStateRoot();
  const treeBytes = encodeTree(kernelRoot, treeOptions);
  const run = await runKernel(rulesBytes, treeBytes);
  assert.equal(run.treeStatus, 0);
  assert.equal(run.status, 0);
  const kernelIndexed = elementNodeIndices(kernelRoot);
  assert.equal(kernelIndexed.length, 11, '11 elements (doc root excluded)');
  for (const { index } of kernelIndexed) {
    assert.equal(run.errors[index], 0, `node ${index} error 0`);
  }
  return run;
}

test('M248 pseudo-state inputs: per-node bits union header global pseudo-state bits', async () => {
  // Per-node states only (flag bit3 clear).
  const perNode = await runStateParity(null, undefined);
  // Node order: 0 doc, 1 .p, 2 .b(active), 3 .c(active), 4 .d, 5 .e,
  // 6 .anchor, 7 .child, 8 .f(focus-within), 9 button.btn, 10 input.chk,
  // 11 input.chk-attr. Per-node active: .b:active 10px, .c has no :hover so
  // .c:hover:active misses; :focus-within 120px; :enabled 70px on both inputs.
  assert.equal(perNode.records[2][STYLE_V2_WORD.WIDTH_UNIT], STYLE_V2_UNIT.px, '.b:active width');
  assert.equal(perNode.records[2][STYLE_V2_WORD.WIDTH_VALUE], f32Bits(10));
  assert.equal(perNode.records[3][STYLE_V2_WORD.WIDTH_UNIT], STYLE_V2_UNIT.autoKeyword, '.c without :hover has no width');
  assert.equal(perNode.records[4][STYLE_V2_WORD.WIDTH_VALUE], f32Bits(80), '.d:not(:hover) matches without hover');
  assert.equal(perNode.records[8][STYLE_V2_WORD.WIDTH_VALUE], f32Bits(120), '.f:focus-within node bit');
  assert.equal(perNode.records[9][STYLE_V2_WORD.WIDTH_VALUE], f32Bits(50), 'button:enabled');
  assert.equal(perNode.records[10][STYLE_V2_WORD.WIDTH_VALUE], f32Bits(70), 'input:enabled');
  assert.equal(perNode.records[11][STYLE_V2_WORD.WIDTH_VALUE], f32Bits(70), 'input:enabled (checked attr does not gate :enabled)');

  // Global hover/focus/focus-visible unioned with per-node active/focus-within.
  const withGlobal = await runStateParity(
    ['hover', 'focus', 'focus-visible'],
    { pointer: 'coarse' },
  );
  // Node 2 (.b active): .b:active specificity (0,2,0) beats global :focus
  // (0,1,0) -> width 10px from the per-node active bit.
  assert.equal(withGlobal.records[2][STYLE_V2_WORD.WIDTH_UNIT], STYLE_V2_UNIT.px);
  assert.equal(withGlobal.records[2][STYLE_V2_WORD.WIDTH_VALUE], f32Bits(10));
  // .c:hover:active (specificity 0,3,0) beats :focus (0,1,0).
  assert.equal(withGlobal.records[3][STYLE_V2_WORD.WIDTH_UNIT], STYLE_V2_UNIT.px);
  assert.equal(withGlobal.records[3][STYLE_V2_WORD.WIDTH_VALUE], f32Bits(30));
  // .d:not(:hover) loses because global hover is supplied; :focus width 20
  // still applies to the node (specificity 0,1,0).
  assert.equal(withGlobal.records[4][STYLE_V2_WORD.WIDTH_VALUE], f32Bits(20));
  // Global focus-visible feeds .child:focus-visible 110px and :has() 100px.
  assert.equal(withGlobal.records[6][STYLE_V2_WORD.WIDTH_VALUE], f32Bits(100), '.anchor:has(.child:hover)');
  assert.equal(withGlobal.records[7][STYLE_V2_WORD.WIDTH_VALUE], f32Bits(110), '.child:focus-visible');
  assert.equal(withGlobal.records[5][STYLE_V2_WORD.WIDTH_VALUE], f32Bits(90), '.e:is(:hover, :focus)');

  // Global disabled/checked gate button:disabled / input:checked while
  // button:enabled / input:enabled fail closed.
  const withDisabled = await runStateParity(
    ['hover', 'disabled', 'checked'],
    { pointer: 'fine' },
  );
  const UNITS = STYLE_V2_WORD.WIDTH_UNIT;
  // Node 1 (.p): :hover only sets color -> no width.
  assert.equal(withDisabled.records[1][UNITS], STYLE_V2_UNIT.autoKeyword, '.p has no width from :hover color rule');
  // Node 2 (.b active): .b:active width 10px (node bit, no global active).
  assert.equal(withDisabled.records[2][UNITS], 1);
  assert.equal(withDisabled.records[2][UNITS + 1], f32Bits(10));
  // Node 3 (.c active): .c:hover:active width 30px (global hover + node active).
  assert.equal(withDisabled.records[3][UNITS], 1);
  assert.equal(withDisabled.records[3][UNITS + 1], f32Bits(30));
  // Node 4 (.d): global hover -> :not(:hover) false -> no width.
  assert.equal(withDisabled.records[4][UNITS], STYLE_V2_UNIT.autoKeyword);
  // Node 6 (.anchor): global hover makes .child:hover true -> :has width 100px.
  assert.equal(withDisabled.records[6][UNITS], 1);
  assert.equal(withDisabled.records[6][UNITS + 1], f32Bits(100));
  // Node 9 (button.btn): global disabled -> button:disabled width 40px; enabled rule loses.
  assert.equal(withDisabled.records[9][UNITS], 1);
  assert.equal(withDisabled.records[9][UNITS + 1], f32Bits(40));
  // Node 10 (input.chk): global disabled+checked -> input:checked width 60px,
  // input:enabled fails closed.
  assert.equal(withDisabled.records[10][UNITS], 1);
  assert.equal(withDisabled.records[10][UNITS + 1], f32Bits(60));
  // Node 11 (input.chk-attr): checked attribute + global checked -> width 60px.
  assert.equal(withDisabled.records[11][UNITS], 1);
  assert.equal(withDisabled.records[11][UNITS + 1], f32Bits(60));

  const withHoverFocusVisible = await runStateParity(['hover', 'focus-visible'], { pointer: 'coarse' });
  assert.equal(withHoverFocusVisible.records[6][UNITS], 1, '.anchor:has(.child:hover) width');
  assert.equal(withHoverFocusVisible.records[6][UNITS + 1], f32Bits(100));
  assert.equal(withHoverFocusVisible.records[7][UNITS], 1, '.child:focus-visible width');
  assert.equal(withHoverFocusVisible.records[7][UNITS + 1], f32Bits(110));
  assert.equal(withHoverFocusVisible.records[5][UNITS], 1, '.e:is(:hover, :focus) width');
  assert.equal(withHoverFocusVisible.records[5][UNITS + 1], f32Bits(90));
  assert.equal(withHoverFocusVisible.records[8][UNITS], 1, '.f:focus-within node bit width');
  assert.equal(withHoverFocusVisible.records[8][UNITS + 1], f32Bits(120));
});

test('M248 unknown state pseudo-classes fail closed (APR1 decode) like JS parseSelectorList', async () => {
  assert.throws(() => parseSelectorList(':visited'), SelectorError);
  assert.throws(() => parseSelectorList(':bogus'), SelectorError);

  // Patch a valid `.x:hover` APR1 table: replace the UTF-16 "hover" pool
  // entries with "visit" (same code-unit length) so the pseudo name becomes
  // the unsupported `:visited`; both decoders must reject it.
  const rulesBytes = rulesToApr1([{ selector: '.x:hover', declarations: { color: '#ff0000' } }]);
  const view = new DataView(rulesBytes.buffer, rulesBytes.byteOffset, rulesBytes.byteLength);
  const hover = 'hover';
  const visit = 'visit';
  let patchedCount = 0;
  for (let offset = 0; offset + hover.length * 2 <= rulesBytes.length; offset += 1) {
    let match = true;
    for (let k = 0; k < hover.length; k += 1) {
      if (view.getUint16(offset + k * 2, true) !== hover.charCodeAt(k)) {
        match = false;
        break;
      }
    }
    if (!match) continue;
    for (let k = 0; k < visit.length; k += 1) {
      view.setUint16(offset + k * 2, visit.charCodeAt(k), true);
    }
    patchedCount += 1;
    offset += hover.length * 2 - 1;
  }
  assert.ok(patchedCount >= 1, 'hover pseudo name patched in the APR1 string pool');
  assert.throws(() => decodePrecompiledRules(rulesBytes));
  const treeBytes = encodeTree(singleDivRoot(), { viewport: VIEWPORT });
  const run = await runKernel(rulesBytes, treeBytes);
  assert.equal(run.rulesStatus, 7, 'Rust APR1 decode rejects :visited with ERR_BAD_VALUE (status 7)');
  assert.equal(run.treeStatus, 0);
});

test('M248 AST1 decoder fails closed on invalid media words, bad aspect ratios, unknown flags and truncation', async () => {
  const rulesBytes = rulesToApr1([{ selector: '.a', declarations: { width: '10px' } }]);
  const root = singleDivRoot();
  const valid = encodeTree(root, {
    viewport: VIEWPORT,
    media: {
      pointer: 'coarse',
      hover: 'none',
      anyPointer: 'fine',
      anyHover: 'hover',
      prefersReducedMotion: 'reduce',
      aspectRatio: '16/9',
    },
  });
  // Sanity: valid media tree resolves.
  const okRun = await runKernel(rulesBytes, valid);
  assert.equal(okRun.treeStatus, 0);
  assert.equal(okRun.status, 0);
  assert.equal(okRun.errors[1], 0);

  const mutated = (mutate) => {
    const copy = valid.slice();
    mutate(new DataView(copy.buffer, copy.byteOffset, copy.byteLength), copy);
    return copy;
  };
  // Media block starts at offset 40 (legacy 40-byte header): words
  // pointer@40 hover@44 anyPointer@48 anyHover@52 reduced@56 pseudoBits@60
  // aspect f64@64. Tree errors: 3 truncated, 4 limit, 7 bad flag -> ABI 100+.
  const cases = [
    ['pointer code 4', (v) => v.setUint32(40, 4, true), 107],
    ['hover code 3', (v) => v.setUint32(44, 3, true), 107],
    ['anyPointer code 4', (v) => v.setUint32(48, 4, true), 107],
    ['anyHover code 3', (v) => v.setUint32(52, 3, true), 107],
    ['reduced code 2', (v) => v.setUint32(56, 2, true), 107],
    ['pseudo bit 8', (v) => v.setUint32(60, 0x100, true), 107],
    ['pseudo bit 31', (v) => v.setUint32(60, 0x80000000, true), 107],
    ['aspect NaN', (v) => v.setFloat64(64, Number.NaN, true), 104],
    ['aspect +Infinity', (v) => v.setFloat64(64, Number.POSITIVE_INFINITY, true), 104],
    ['aspect -Infinity', (v) => v.setFloat64(64, Number.NEGATIVE_INFINITY, true), 104],
    ['aspect -1', (v) => v.setFloat64(64, -1, true), 104],
    ['unknown header flag bit6', (v) => v.setUint32(36, v.getUint32(36, true) | (1 << 6), true), 107],
    ['unknown header flag bit31', (v) => v.setUint32(36, v.getUint32(36, true) | (1 << 31), true), 107],
  ];
  for (const [label, mutate, expected] of cases) {
    const run = await runKernel(rulesBytes, mutated(mutate));
    assert.equal(run.treeStatus, expected, `${label} -> tree status ${expected}`);
  }
  // Truncation inside the 32-byte media block fails closed with 103.
  for (const keep of [40, 44, 56, 71]) {
    const run = await runKernel(rulesBytes, valid.slice(0, keep));
    assert.equal(run.treeStatus, 103, `truncated media header at ${keep} bytes`);
  }
  // Negative zero aspect ratio is accepted as "absent" (derive from viewport).
  const negZero = mutated((v) => v.setFloat64(64, -0, true));
  const negZeroRun = await runKernel(rulesBytes, negZero);
  assert.equal(negZeroRun.treeStatus, 0);
  assert.equal(negZeroRun.errors[1], 0);
});
