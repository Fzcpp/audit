import test from 'node:test';
import assert from 'node:assert/strict';

import {
  evaluateCalc,
  expandLogicalShorthand,
  expandShorthand,
  isLogicalProperty,
  isShorthand,
  lengthUnitToEnum,
  logicalShorthandLonghands,
  logicalToPhysical,
  parseBackgroundPosition,
  parseBackgroundSize,
  parseFlexBasis,
  parseLength,
  resolveLength,
  shorthandLonghands,
} from '../../src/air-style/values.mjs';

// ---------------------------------------------------------------------------
// Plain `ch` units (M836 G19): measured advance wins, else numeric 0.5em.
// ---------------------------------------------------------------------------

test('m847 parseLength accepts plain ch units', () => {
  assert.deepEqual(parseLength('2ch'), { value: 2, unit: 'ch' });
  assert.deepEqual(parseLength('12ch'), { value: 12, unit: 'ch' });
  assert.deepEqual(parseLength('.5ch'), { value: 0.5, unit: 'ch' });
  assert.deepEqual(parseLength('-1.5ch'), { value: -1.5, unit: 'ch' });
  assert.deepEqual(parseLength('0ch'), { value: 0, unit: 'ch' });
  assert.deepEqual(parseLength('2CH'), { value: 2, unit: 'ch' });
  assert.equal(parseLength('1chx'), null);
  assert.equal(parseLength('ch'), null);
});

test('m847 ch falls back to numeric 0.5em of parentFontSize', () => {
  // 2ch @ 20px font -> 2 * (0.5 * 20) = 20px, mirroring em handling.
  assert.equal(resolveLength({ value: 2, unit: 'ch' }, { parentFontSize: 20 }), 20);
  assert.equal(resolveLength({ value: 1, unit: 'ch' }, {}), 8);
  assert.deepEqual(evaluateCalc('calc(2ch + 10px)', { parentFontSize: 20 }), { value: 30, unit: 'px' });
  assert.deepEqual(evaluateCalc('calc(1ch)', { parentFontSize: 20 }), { value: 10, unit: 'px' });
  assert.equal(
    resolveLength(parseLength('calc(2ch + 1px)'), { parentFontSize: 20 }),
    21,
  );
});

test('m847 ch uses a measured advance when the context supplies one', () => {
  const measured = { parentFontSize: 20, chAdvancePx: 9 };
  assert.equal(resolveLength({ value: 2, unit: 'ch' }, measured), 18);
  assert.deepEqual(evaluateCalc('calc(2ch + 10px)', measured), { value: 28, unit: 'px' });
  assert.deepEqual(evaluateCalc('clamp(10px, 2ch, 30px)', measured), { value: 18, unit: 'px' });
  assert.equal(
    resolveLength(parseLength('calc(2ch + 1px)'), measured),
    19,
  );
  // Alternate spellings and callback / nested forms resolve the same way.
  assert.equal(resolveLength({ value: 2, unit: 'ch' }, { parentFontSize: 20, chPx: 9 }), 18);
  assert.equal(resolveLength({ value: 2, unit: 'ch' }, { parentFontSize: 20, glyphAdvancePx: 9 }), 18);
  assert.equal(
    resolveLength({ value: 1, unit: 'ch' }, { parentFontSize: 20, glyphAdvance: () => 7 }),
    7,
  );
  assert.equal(
    resolveLength({ value: 1, unit: 'ch' }, { parentFontSize: 20, chAdvance: () => 7 }),
    7,
  );
  assert.equal(
    resolveLength({ value: 3, unit: 'ch' }, { parentFontSize: 20, font: { chAdvancePx: 4 } }),
    12,
  );
  assert.equal(
    resolveLength({ value: 3, unit: 'ch' }, { parentFontSize: 20, metrics: { glyphAdvancePx: 4 } }),
    12,
  );
  // A throwing callback falls back instead of propagating.
  assert.equal(
    resolveLength(
      { value: 1, unit: 'ch' },
      { parentFontSize: 20, chAdvance: () => { throw new Error('no metrics'); } },
    ),
    10,
  );
});

test('m847 ch has no UNIT enum slot and stays symbolic in flex-basis', () => {
  // The 80-word StyleRecord ABI is frozen; ch resolves to px instead.
  assert.equal(lengthUnitToEnum('ch'), null);
  assert.deepEqual(parseFlexBasis('2ch'), { unit: 'ch', value: 2 });
});

// ---------------------------------------------------------------------------
// Logical properties (M836 G8/G11).
// ---------------------------------------------------------------------------

test('m847 logicalToPhysical maps sides under ltr / rtl / vertical contexts', () => {
  assert.equal(logicalToPhysical('margin-inline-start'), 'margin-left');
  assert.equal(logicalToPhysical('margin-inline-end'), 'margin-right');
  assert.equal(logicalToPhysical('margin-inline-start', { direction: 'rtl' }), 'margin-right');
  assert.equal(logicalToPhysical('margin-inline-end', { direction: 'rtl' }), 'margin-left');
  assert.equal(logicalToPhysical('padding-block-start'), 'padding-top');
  assert.equal(logicalToPhysical('padding-block-end'), 'padding-bottom');
  assert.equal(logicalToPhysical('inset-inline-start'), 'left');
  assert.equal(logicalToPhysical('inset-block-end'), 'bottom');
  // Vertical writing modes swap inline/block axes.
  assert.equal(logicalToPhysical('margin-block-start', { writingMode: 'vertical-rl' }), 'margin-right');
  assert.equal(logicalToPhysical('margin-block-end', { writingMode: 'vertical-rl' }), 'margin-left');
  assert.equal(logicalToPhysical('margin-inline-start', { writingMode: 'vertical-rl' }), 'margin-top');
  assert.equal(
    logicalToPhysical('inset-inline-start', { writingMode: 'vertical-rl', direction: 'rtl' }),
    'bottom',
  );
  assert.equal(logicalToPhysical('margin-block-start', { writingMode: 'vertical-lr' }), 'margin-left');
  // Sizes follow the inline axis.
  assert.equal(logicalToPhysical('inline-size'), 'width');
  assert.equal(logicalToPhysical('block-size'), 'height');
  assert.equal(logicalToPhysical('inline-size', { writingMode: 'vertical-lr' }), 'height');
  assert.equal(logicalToPhysical('min-inline-size'), 'min-width');
  assert.equal(logicalToPhysical('max-block-size', { writingMode: 'vertical-rl' }), 'max-width');
  // Background logical longhands map onto the physical position axes.
  assert.equal(logicalToPhysical('background-position-inline'), 'background-position-x');
  assert.equal(logicalToPhysical('background-position-block'), 'background-position-y');
  assert.equal(
    logicalToPhysical('background-position-inline', { writingMode: 'vertical-rl' }),
    'background-position-y',
  );
  // Already-physical / unknown props yield null.
  assert.equal(logicalToPhysical('margin-top'), null);
  assert.equal(logicalToPhysical('color'), null);
  assert.equal(logicalToPhysical(''), null);
});

test('m847 expandLogicalShorthand expands inline/block shorthands and longhands', () => {
  assert.deepEqual(expandLogicalShorthand('margin-inline', '1px 2px'), {
    'margin-left': '1px', 'margin-right': '2px',
  });
  assert.deepEqual(expandLogicalShorthand('margin-inline', '1px 2px', { direction: 'rtl' }), {
    'margin-right': '1px', 'margin-left': '2px',
  });
  assert.deepEqual(expandLogicalShorthand('margin-inline', '5px'), {
    'margin-left': '5px', 'margin-right': '5px',
  });
  assert.deepEqual(expandLogicalShorthand('padding-block', '5px', { writingMode: 'vertical-rl' }), {
    'padding-right': '5px', 'padding-left': '5px',
  });
  assert.deepEqual(expandLogicalShorthand('inset-inline', '1px 2px'), {
    left: '1px', right: '2px',
  });
  assert.deepEqual(expandLogicalShorthand('inset-block-start', '3px', { writingMode: 'vertical-rl' }), {
    right: '3px',
  });
  assert.deepEqual(expandLogicalShorthand('margin-inline-start', '4px'), {
    'margin-left': '4px',
  });
  assert.equal(expandLogicalShorthand('margin-inline', '1px 2px 3px'), null);
  assert.equal(expandLogicalShorthand('margin-inline', ''), null);
  assert.equal(expandLogicalShorthand('margin-inline', 'var(--x)'), null);
  assert.equal(expandLogicalShorthand('margin', '1px'), null);
  assert.equal(expandLogicalShorthand(42, '1px'), null);
});

test('m847 logical shorthand registry and default-context expansion', () => {
  assert.deepEqual(logicalShorthandLonghands('margin-inline'), [
    'margin-inline-start', 'margin-inline-end',
  ]);
  assert.deepEqual(logicalShorthandLonghands('padding-block'), [
    'padding-block-start', 'padding-block-end',
  ]);
  assert.deepEqual(logicalShorthandLonghands('color'), ['color']);
  assert.equal(isLogicalProperty('margin-inline-start'), true);
  assert.equal(isLogicalProperty('padding-block'), true);
  assert.equal(isLogicalProperty('background-position-inline'), true);
  assert.equal(isLogicalProperty('margin-top'), false);
  assert.equal(isShorthand('margin-inline'), true);
  assert.equal(isShorthand('padding-block'), true);
  assert.equal(isShorthand('color'), false);
  assert.deepEqual(shorthandLonghands('margin-inline'), [
    'margin-inline-start', 'margin-inline-end',
  ]);
  // expandShorthand uses the default (horizontal-tb / ltr) context; callers
  // with a real writing context use expandLogicalShorthand above.
  assert.deepEqual(expandShorthand('margin-inline', '1px 2px'), {
    'margin-left': '1px', 'margin-right': '2px',
  });
  assert.deepEqual(expandShorthand('padding-block', '5px'), {
    'padding-top': '5px', 'padding-bottom': '5px',
  });
});

// ---------------------------------------------------------------------------
// Background position/size values + shorthand (M836 G8).
// ---------------------------------------------------------------------------

test('m847 parseBackgroundPosition canonicalizes keyword/length forms', () => {
  assert.equal(parseBackgroundPosition('center'), 'center center');
  assert.equal(parseBackgroundPosition('left top'), 'left top');
  assert.equal(parseBackgroundPosition('top left'), 'left top');
  assert.equal(parseBackgroundPosition('10px 20px'), '10px 20px');
  assert.equal(parseBackgroundPosition('50%'), '50% center');
  assert.equal(parseBackgroundPosition('top'), 'center top');
  assert.equal(parseBackgroundPosition('right 10px bottom 20px'), 'right 10px bottom 20px');
  assert.equal(parseBackgroundPosition('right 10px bottom'), 'right 10px bottom');
  assert.equal(parseBackgroundPosition('left 10px top'), 'left 10px top');
  assert.equal(parseBackgroundPosition('left top, right bottom'), 'left top, right bottom');
  assert.equal(parseBackgroundPosition('calc(50% - 10px) center'), 'calc(50% - 10px) center');
  assert.equal(parseBackgroundPosition('left right'), null);
  assert.equal(parseBackgroundPosition('top bottom'), null);
  assert.equal(parseBackgroundPosition('bogus'), null);
  assert.equal(parseBackgroundPosition(''), null);
  assert.equal(parseBackgroundPosition(null), null);
});

test('m847 parseBackgroundSize canonicalizes size forms', () => {
  assert.equal(parseBackgroundSize('cover'), 'cover');
  assert.equal(parseBackgroundSize('contain'), 'contain');
  assert.equal(parseBackgroundSize('auto'), 'auto');
  assert.equal(parseBackgroundSize('100px auto'), '100px auto');
  assert.equal(parseBackgroundSize('auto 50%'), 'auto 50%');
  assert.equal(parseBackgroundSize('50% 50%'), '50% 50%');
  assert.equal(parseBackgroundSize('100px, cover'), '100px, cover');
  assert.equal(parseBackgroundSize('cover 10px'), null);
  assert.equal(parseBackgroundSize('10px cover'), null);
  assert.equal(parseBackgroundSize('bogus'), null);
  assert.equal(parseBackgroundSize('1px 2px 3px'), null);
  assert.equal(parseBackgroundSize(''), null);
});

test('m847 expandShorthand background parses position/size per layer', () => {
  assert.deepEqual(expandShorthand('background', 'url(a.png) center / cover no-repeat'), {
    'background-image': 'url(a.png)',
    'background-position': 'center center',
    'background-size': 'cover',
    'background-repeat': 'no-repeat',
    'background-attachment': 'scroll',
    'background-origin': 'padding-box',
    'background-clip': 'border-box',
    'background-color': 'transparent',
  });
  assert.deepEqual(expandShorthand('background', 'url(a.png) 10px 20px / 100px 50px'), {
    'background-image': 'url(a.png)',
    'background-position': '10px 20px',
    'background-size': '100px 50px',
    'background-repeat': 'repeat',
    'background-attachment': 'scroll',
    'background-origin': 'padding-box',
    'background-clip': 'border-box',
    'background-color': 'transparent',
  });
  const edge = expandShorthand('background', 'url(a.png) right 10px bottom 20px / contain');
  assert.equal(edge['background-position'], 'right 10px bottom 20px');
  assert.equal(edge['background-size'], 'contain');
  const two = expandShorthand(
    'background',
    'url(a.png) left top / 50% auto no-repeat, linear-gradient(red, blue) right bottom / cover fixed border-box',
  );
  assert.equal(two['background-image'], 'url(a.png), linear-gradient(red, blue)');
  assert.equal(two['background-position'], 'left top, right bottom');
  assert.equal(two['background-size'], '50% auto, cover');
  assert.equal(two['background-repeat'], 'no-repeat, repeat');
  assert.equal(two['background-attachment'], 'scroll, fixed');
  assert.equal(two['background-origin'], 'padding-box, border-box');
  assert.equal(two['background-clip'], 'border-box, border-box');
  const boxes = expandShorthand('background', 'url(a.png) padding-box border-box');
  assert.equal(boxes['background-origin'], 'padding-box');
  assert.equal(boxes['background-clip'], 'border-box');
});

test('m847 expandShorthand background keeps color-only final layer shape', () => {
  const withColor = expandShorthand('background', 'url(a.png) center / cover, red');
  assert.equal(withColor['background-image'], 'url(a.png)');
  assert.equal(withColor['background-position'], 'center center');
  assert.equal(withColor['background-size'], 'cover');
  assert.equal(withColor['background-color'], 'red');
  const colorOnly = expandShorthand('background', 'red');
  assert.equal(colorOnly['background-image'], 'none');
  assert.equal(colorOnly['background-position'], '0% 0%');
  assert.equal(colorOnly['background-size'], 'auto');
  assert.equal(colorOnly['background-color'], 'red');
  const old = expandShorthand('background', '#fff url(a.png) no-repeat center');
  assert.equal(old['background-color'], '#fff');
  assert.equal(old['background-image'], 'url(a.png)');
  assert.equal(old['background-position'], 'center center');
  assert.equal(old['background-repeat'], 'no-repeat');
  const grad = expandShorthand('background', 'linear-gradient(red, blue)');
  assert.equal(grad['background-image'], 'linear-gradient(red, blue)');
  assert.equal(grad['background-color'], 'transparent');
  assert.equal(expandShorthand('background', 'none')['background-image'], 'none');
});

test('m847 expandShorthand background rejects malformed layer forms', () => {
  // Color is only legal in the final layer.
  assert.equal(expandShorthand('background', 'red, url(a.png)'), null);
  // `/ size` requires a preceding position.
  assert.equal(expandShorthand('background', 'url(a.png) / cover'), null);
  // At most one top-level slash per layer.
  assert.equal(expandShorthand('background', 'url(a.png) center / cover / contain'), null);
  // Same-axis position keywords are invalid.
  assert.equal(expandShorthand('background', 'url(a.png) left right'), null);
  // At most two box keywords per layer.
  assert.equal(
    expandShorthand('background', 'url(a.png) padding-box border-box content-box'),
    null,
  );
});

test('m847 shorthandLonghands background lists all eight longhands', () => {
  assert.deepEqual(shorthandLonghands('background'), [
    'background-image', 'background-position', 'background-size',
    'background-repeat', 'background-attachment', 'background-origin',
    'background-clip', 'background-color',
  ]);
});

// ---------------------------------------------------------------------------
// Review r1 regressions (rev-m847-80na P2-1 / P2-2).
// ---------------------------------------------------------------------------

test('m847 ch empty nested font/metrics falls back to outer parentFontSize', () => {
  // P2-1: an empty nested context carries no measured advance, so the outer
  // 0.5em fallback must win (1ch @ 20px = 10, not the 16px-default 8).
  assert.equal(resolveLength({ value: 1, unit: 'ch' }, { parentFontSize: 20, font: {} }), 10);
  assert.equal(resolveLength({ value: 1, unit: 'ch' }, { parentFontSize: 20, metrics: {} }), 10);
  assert.deepEqual(evaluateCalc('calc(1ch)', { parentFontSize: 20, font: {} }), { value: 10, unit: 'px' });
  assert.deepEqual(evaluateCalc('calc(1ch)', { parentFontSize: 20, metrics: {} }), { value: 10, unit: 'px' });
  // A nested font size alone is not a measured advance and must not
  // shadow the outer parentFontSize.
  assert.equal(resolveLength({ value: 1, unit: 'ch' }, { parentFontSize: 20, font: { parentFontSize: 30 } }), 10);
  // Throwing nested callbacks fall through to the outer fallback too.
  assert.equal(
    resolveLength({ value: 1, unit: 'ch' }, {
      parentFontSize: 20,
      font: { chAdvance: () => { throw new Error('no metrics'); } },
    }),
    10,
  );
  // Measured advances nested in font/metrics still win over the fallback.
  assert.equal(resolveLength({ value: 3, unit: 'ch' }, { parentFontSize: 20, font: { chAdvancePx: 4 } }), 12);
  assert.equal(resolveLength({ value: 3, unit: 'ch' }, { parentFontSize: 20, metrics: { glyphAdvancePx: 4 } }), 12);
  assert.equal(resolveLength({ value: 2, unit: 'ch' }, { parentFontSize: 20, font: { chAdvance: () => 7 } }), 14);
});

test('m847 logicalToPhysical maps sideways writing modes', () => {
  // CSS Writing Modes 4 §3.2: sideways-rl shares vertical-rl's block axis
  // (right-to-left), sideways-lr shares vertical-lr's (left-to-right);
  // only the inline direction differs. sideways-rl starts inline at top
  // (ltr); sideways-lr starts inline at bottom (ltr).
  assert.equal(logicalToPhysical('margin-inline-start', { writingMode: 'sideways-rl' }), 'margin-top');
  assert.equal(logicalToPhysical('margin-inline-end', { writingMode: 'sideways-rl' }), 'margin-bottom');
  assert.equal(logicalToPhysical('margin-block-start', { writingMode: 'sideways-rl' }), 'margin-right');
  assert.equal(logicalToPhysical('margin-block-end', { writingMode: 'sideways-rl' }), 'margin-left');
  assert.equal(logicalToPhysical('margin-inline-start', { writingMode: 'sideways-rl', direction: 'rtl' }), 'margin-bottom');
  assert.equal(logicalToPhysical('margin-block-start', { writingMode: 'sideways-rl', direction: 'rtl' }), 'margin-right');
  assert.equal(logicalToPhysical('margin-inline-start', { writingMode: 'sideways-lr' }), 'margin-bottom');
  assert.equal(logicalToPhysical('margin-inline-end', { writingMode: 'sideways-lr' }), 'margin-top');
  assert.equal(logicalToPhysical('margin-block-start', { writingMode: 'sideways-lr' }), 'margin-left');
  assert.equal(logicalToPhysical('margin-block-end', { writingMode: 'sideways-lr' }), 'margin-right');
  assert.equal(logicalToPhysical('margin-inline-start', { writingMode: 'sideways-lr', direction: 'rtl' }), 'margin-top');
  assert.equal(logicalToPhysical('margin-block-start', { writingMode: 'sideways-lr', direction: 'rtl' }), 'margin-left');
  // Vertical lines keep the inline/block sizes swapped.
  assert.equal(logicalToPhysical('inline-size', { writingMode: 'sideways-rl' }), 'height');
  assert.equal(logicalToPhysical('block-size', { writingMode: 'sideways-lr' }), 'width');
  assert.equal(logicalToPhysical('background-position-inline', { writingMode: 'sideways-lr' }), 'background-position-y');
  assert.equal(logicalToPhysical('background-position-block', { writingMode: 'sideways-lr' }), 'background-position-x');
  // Writing-mode matching is case/whitespace tolerant.
  assert.equal(logicalToPhysical('margin-inline-start', { writingMode: ' Sideways-RL ' }), 'margin-top');
  // Shorthand expansion flows through the same mapping.
  assert.deepEqual(expandLogicalShorthand('margin-inline', '1px 2px', { writingMode: 'sideways-lr' }), {
    'margin-bottom': '1px', 'margin-top': '2px',
  });
  assert.deepEqual(expandLogicalShorthand('margin-block', '1px 2px', { writingMode: 'sideways-rl' }), {
    'margin-right': '1px', 'margin-left': '2px',
  });
});

test('m847 logicalToPhysical rejects unknown writing modes', () => {
  // P2-2: unknown modes must not silently resolve as vertical.
  assert.equal(logicalToPhysical('margin-inline-start', { writingMode: 'bogus' }), null);
  assert.equal(logicalToPhysical('margin-block-start', { writingMode: 'bogus' }), null);
  assert.equal(logicalToPhysical('inline-size', { writingMode: 'bogus' }), null);
  assert.equal(logicalToPhysical('margin-inline-start', { writingMode: 'inherit' }), null);
  assert.equal(expandLogicalShorthand('margin-inline', '1px', { writingMode: 'bogus' }), null);
  // Omitted / empty writingMode still defaults to horizontal-tb.
  assert.equal(logicalToPhysical('margin-inline-start', {}), 'margin-left');
  assert.equal(logicalToPhysical('margin-inline-start', { writingMode: '' }), 'margin-left');
});
