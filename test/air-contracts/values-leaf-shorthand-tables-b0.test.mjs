import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const PATHS = Object.freeze({
  sideRecords: join(ROOT, 'src', 'air-contracts', 'side-records.mjs'),
});

const NEW_EXPORTS = Object.freeze([
  'ANIMATION_LONGHAND_PROPS',
  'TRANSITION_LONGHAND_PROPS',
  'isShorthand',
  'shorthandLonghands',
  'parseTextOverflow',
]);

const ANIMATION_LONGHANDS = Object.freeze([
  'animation-name', 'animation-duration', 'animation-delay',
  'animation-timing-function', 'animation-iteration-count', 'animation-direction',
  'animation-fill-mode', 'animation-play-state',
]);

const TRANSITION_LONGHANDS = Object.freeze([
  'transition-property', 'transition-duration', 'transition-delay', 'transition-timing-function',
]);

// 43 representative props covering every branch of shorthandLonghands:
// TRBL (5), logical (6), border side shorthands (5), flex/gap/grid-gap (3),
// overflow/font/background/text-stroke (4), place-* (2), grid line/template (4),
// animation/transition (2), plus longhands and unknown/custom props (12).
const CASES = Object.freeze([
  // TRBL table
  ['margin', ['margin-top', 'margin-right', 'margin-bottom', 'margin-left'], true],
  ['padding', ['padding-top', 'padding-right', 'padding-bottom', 'padding-left'], true],
  ['inset', ['top', 'right', 'bottom', 'left'], true],
  ['border-width', ['border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width'], true],
  ['border-radius', ['border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius'], true],
  // logical shorthands
  ['margin-inline', ['margin-inline-start', 'margin-inline-end'], true],
  ['margin-block', ['margin-block-start', 'margin-block-end'], true],
  ['padding-inline', ['padding-inline-start', 'padding-inline-end'], true],
  ['padding-block', ['padding-block-start', 'padding-block-end'], true],
  ['inset-inline', ['inset-inline-start', 'inset-inline-end'], true],
  ['inset-block', ['inset-block-start', 'inset-block-end'], true],
  // border side shorthands
  ['border', [
    'border-top-width', 'border-top-style', 'border-top-color',
    'border-right-width', 'border-right-style', 'border-right-color',
    'border-bottom-width', 'border-bottom-style', 'border-bottom-color',
    'border-left-width', 'border-left-style', 'border-left-color',
  ], true],
  ['border-top', ['border-top-width', 'border-top-style', 'border-top-color'], true],
  ['border-right', ['border-right-width', 'border-right-style', 'border-right-color'], true],
  ['border-bottom', ['border-bottom-width', 'border-bottom-style', 'border-bottom-color'], true],
  ['border-left', ['border-left-width', 'border-left-style', 'border-left-color'], true],
  // flex / gap
  ['flex', ['flex-grow', 'flex-shrink', 'flex-basis'], true],
  ['gap', ['row-gap', 'column-gap'], true],
  ['grid-gap', ['row-gap', 'column-gap'], true],
  // overflow / font / background / text-stroke
  ['overflow', ['overflow-x', 'overflow-y'], true],
  ['font', ['font-style', 'font-weight', 'font-size', 'line-height', 'font-family'], true],
  ['background', [
    'background-image', 'background-position', 'background-size',
    'background-repeat', 'background-attachment', 'background-origin',
    'background-clip', 'background-color',
  ], true],
  ['text-stroke', ['text-stroke-width', 'text-stroke-color'], true],
  // place-*
  ['place-items', ['align-items', 'justify-items'], true],
  ['place-self', ['align-self', 'justify-self'], true],
  // grid shorthands
  ['grid-column', ['grid-column-start', 'grid-column-end'], true],
  ['grid-row', ['grid-row-start', 'grid-row-end'], true],
  ['grid-area', ['grid-row-start', 'grid-column-start', 'grid-row-end', 'grid-column-end'], true],
  ['grid-template', ['grid-template-rows', 'grid-template-columns'], true],
  // animation / transition
  ['animation', [...ANIMATION_LONGHANDS], true],
  ['transition', [...TRANSITION_LONGHANDS], true],
  // longhands / unknown / custom properties return [prop]
  ['margin-top', ['margin-top'], false],
  ['padding-left', ['padding-left'], false],
  ['border-top-width', ['border-top-width'], false],
  ['border-top-style', ['border-top-style'], false],
  ['background-color', ['background-color'], false],
  ['text-overflow', ['text-overflow'], false],
  ['line-height', ['line-height'], false],
  ['color', ['color'], false],
  ['display', ['display'], false],
  ['z-index', ['z-index'], false],
  ['--custom', ['--custom'], false],
  ['--my-var', ['--my-var'], false],
]);

const TEXT_OVERFLOW_CASES = Object.freeze([
  ['ellipsis', 'ellipsis'],
  ['clip', 'clip'],
  [' CLIP !important ', 'clip'],
  ['  Ellipsis  ', 'ellipsis'],
  ['clip !important', 'clip'],
  ['ellipsis!important', 'ellipsis'],
  ['clip !IMPORTANT', 'clip'],
  ['invalid', null],
  ['', null],
  ['   ', null],
  ['clip ellipsis', null],
  ['auto', null],
  ['clip!important!important', null],
  [null, null],
  [undefined, null],
  [123, null],
  [{}, null],
  ['x'.repeat(4097), null],
  [`clip${' '.repeat(4093)}`, null],
]);

async function loadModules() {
  const sideRecords = await import(pathToFileURL(PATHS.sideRecords).href);
  return { sideRecords };
}

test('(a) side-records.mjs exposes the 5 VB0 shorthand/text-overflow leaf exports with correct shapes', async () => {
  const { sideRecords } = await loadModules();
  for (const name of NEW_EXPORTS) {
    assert.ok(Object.prototype.hasOwnProperty.call(sideRecords, name), `side-records exports ${name}`);
  }

  assert.ok(Array.isArray(sideRecords.ANIMATION_LONGHAND_PROPS), 'ANIMATION_LONGHAND_PROPS is an array');
  assert.equal(Object.isFrozen(sideRecords.ANIMATION_LONGHAND_PROPS), true, 'ANIMATION_LONGHAND_PROPS is frozen');
  assert.deepEqual(sideRecords.ANIMATION_LONGHAND_PROPS, [...ANIMATION_LONGHANDS]);

  assert.ok(Array.isArray(sideRecords.TRANSITION_LONGHAND_PROPS), 'TRANSITION_LONGHAND_PROPS is an array');
  assert.equal(Object.isFrozen(sideRecords.TRANSITION_LONGHAND_PROPS), true, 'TRANSITION_LONGHAND_PROPS is frozen');
  assert.deepEqual(sideRecords.TRANSITION_LONGHAND_PROPS, [...TRANSITION_LONGHANDS]);

  assert.equal(typeof sideRecords.isShorthand, 'function', 'isShorthand is a function');
  assert.equal(typeof sideRecords.shorthandLonghands, 'function', 'shorthandLonghands is a function');
  assert.equal(typeof sideRecords.parseTextOverflow, 'function', 'parseTextOverflow is a function');

  // The leaf returns fresh copies so callers cannot corrupt the shared tables.
  const first = sideRecords.shorthandLonghands('margin');
  first.push('mutated');
  assert.deepEqual(sideRecords.shorthandLonghands('margin'), ['margin-top', 'margin-right', 'margin-bottom', 'margin-left']);
  const anim = sideRecords.shorthandLonghands('animation');
  anim.push('mutated');
  assert.deepEqual(sideRecords.ANIMATION_LONGHAND_PROPS, [...ANIMATION_LONGHANDS]);
  const trans = sideRecords.shorthandLonghands('transition');
  trans.push('mutated');
  assert.deepEqual(sideRecords.TRANSITION_LONGHAND_PROPS, [...TRANSITION_LONGHANDS]);
});

test('(b) shorthandLonghands/isShorthand match exact literal expectations across 43 props (all branches)', async () => {
  const { sideRecords } = await loadModules();
  assert.ok(CASES.length >= 40, 'at least 40 representative props');
  for (const [prop, expectedLonghands, expectedIsShorthand] of CASES) {
    assert.deepEqual(sideRecords.shorthandLonghands(prop), expectedLonghands, `shorthandLonghands(${prop})`);
    assert.equal(sideRecords.isShorthand(prop), expectedIsShorthand, `isShorthand(${prop})`);
  }

  // isShorthand is case-insensitive for strings and String()-coerces non-strings
  // exactly like the retired legacy JS value parser did.
  assert.equal(sideRecords.isShorthand('MARGIN'), true);
  assert.equal(sideRecords.isShorthand('Padding'), true);
  assert.equal(sideRecords.isShorthand('TRANSITION'), true);
  assert.equal(sideRecords.isShorthand('COLOR'), false);
  assert.equal(sideRecords.isShorthand(' margin '), false);
  assert.equal(sideRecords.isShorthand(null), false);
  assert.equal(sideRecords.isShorthand(undefined), false);
  assert.equal(sideRecords.shorthandLonghands('MARGIN').length, 4);
  assert.deepEqual(sideRecords.shorthandLonghands('Border-Top'), ['border-top-width', 'border-top-style', 'border-top-color']);
});

test('(c) parseTextOverflow normalizes trim/lowercase/!important and fails closed to null', async () => {
  const { sideRecords } = await loadModules();
  for (const [input, expected] of TEXT_OVERFLOW_CASES) {
    assert.equal(sideRecords.parseTextOverflow(input), expected, `parseTextOverflow(${JSON.stringify(input)})`);
  }
  assert.equal(sideRecords.parseTextOverflow('ellipsis'), 'ellipsis');
  assert.equal(sideRecords.parseTextOverflow(' CLIP !important '), 'clip');
  assert.equal(sideRecords.parseTextOverflow('invalid'), null);
  assert.equal(sideRecords.parseTextOverflow(''), null);
});

test('(d) leaf structural invariants on sampled properties and helpers', async () => {
  const { sideRecords } = await loadModules();

  // 31 shorthands + 5 longhands/unknown/custom props.
  const shorthandProps = [
    'margin', 'padding', 'inset', 'margin-inline', 'margin-block',
    'padding-inline', 'padding-block', 'inset-inline', 'inset-block',
    'border-width', 'border-radius', 'border', 'border-top', 'border-right',
    'border-bottom', 'border-left', 'flex', 'font', 'gap', 'grid-gap',
    'background', 'text-stroke', 'overflow', 'place-items', 'place-self',
    'grid-column', 'grid-row', 'grid-area', 'grid-template', 'animation',
    'transition',
  ];
  const longhandProps = ['color', '--custom', 'margin-top', 'border-top-width', 'background-color'];
  assert.ok(shorthandProps.length >= 30, 'sample covers at least 30 shorthand props');

  for (const prop of shorthandProps) {
    assert.equal(sideRecords.isShorthand(prop), true, `isShorthand(${prop}) is true`);
    const longhands = sideRecords.shorthandLonghands(prop);
    assert.ok(Array.isArray(longhands), `shorthandLonghands(${prop}) is an array`);
    assert.ok(longhands.length >= 2, `shorthandLonghands(${prop}) expands to at least 2 longhands`);
    assert.equal(new Set(longhands).size, longhands.length, `shorthandLonghands(${prop}) has no duplicates`);
    for (const longhand of longhands) {
      assert.equal(typeof longhand, 'string', `shorthandLonghands(${prop}) entry is a string`);
      assert.ok(longhand.length > 0, `shorthandLonghands(${prop}) entry is non-empty`);
      assert.notEqual(longhand, prop, `shorthandLonghands(${prop}) never contains itself`);
      assert.equal(
        sideRecords.isShorthand(longhand),
        false,
        `longhand ${longhand} of ${prop} is not itself a shorthand`,
      );
    }
    assert.notEqual(
      sideRecords.shorthandLonghands(prop),
      longhands,
      `shorthandLonghands(${prop}) returns a fresh copy even on cache hits`,
    );
  }

  for (const prop of longhandProps) {
    assert.equal(sideRecords.isShorthand(prop), false, `isShorthand(${prop}) is false`);
    assert.deepEqual(sideRecords.shorthandLonghands(prop), [prop], `shorthandLonghands(${prop}) is [prop]`);
  }

  // The two longhand tables are exactly what the animation/transition shorthands expand to.
  assert.deepEqual(sideRecords.shorthandLonghands('animation'), [...sideRecords.ANIMATION_LONGHAND_PROPS]);
  assert.deepEqual(sideRecords.shorthandLonghands('transition'), [...sideRecords.TRANSITION_LONGHAND_PROPS]);

  // Non-string probes are String()-coerced (or fail closed) and never throw.
  for (const probe of ['MARGIN', 'Padding', 'TRANSITION', 'COLOR', ' margin ', null, undefined, 42]) {
    assert.equal(
      typeof sideRecords.isShorthand(probe),
      'boolean',
      `isShorthand(${JSON.stringify(probe)}) returns a boolean`,
    );
  }
  assert.equal(sideRecords.isShorthand('MARGIN'), true);
  assert.equal(sideRecords.isShorthand(' margin '), false);
  assert.equal(sideRecords.isShorthand(null), false);
  assert.equal(sideRecords.isShorthand(42), false);

  // parseTextOverflow: output domain is exactly 'clip' | 'ellipsis' | null, the
  // normalizer is idempotent, and a normalized keyword re-parses to itself even
  // when re-decorated with case and trailing !important.
  let parsedKeywords = 0;
  for (const [input] of TEXT_OVERFLOW_CASES) {
    const parsed = sideRecords.parseTextOverflow(input);
    assert.ok(
      parsed === 'clip' || parsed === 'ellipsis' || parsed === null,
      `parseTextOverflow(${JSON.stringify(input)}) returns clip/ellipsis/null`,
    );
    assert.equal(
      sideRecords.parseTextOverflow(parsed),
      parsed,
      `parseTextOverflow is idempotent on ${JSON.stringify(parsed)}`,
    );
    if (parsed !== null) {
      parsedKeywords += 1;
      assert.equal(
        sideRecords.parseTextOverflow(`  ${parsed.toUpperCase()} !important `),
        parsed,
        `parseTextOverflow(${JSON.stringify(parsed)}) survives case and !important decoration`,
      );
    }
  }
  assert.ok(parsedKeywords > 0, 'the table exercises at least one accepted text-overflow keyword');
  assert.equal(sideRecords.parseTextOverflow(Symbol('clip')), null, 'symbol input fails closed to null');

  // The leaf imports only its single style-contract dependency (pure leaf
  // dependency direction); the predicate rejects any forged specifier.
  const sideSource = await import('node:fs').then((fs) => fs.readFileSync(PATHS.sideRecords, 'utf8'));
  const sideSpecifiers = [...sideSource.matchAll(/\bfrom\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]/g)]
    .map((match) => match[1] || match[2]);
  const allowedSideSpecifiers = new Set(['./style-contract.mjs']);
  assert.ok(sideSpecifiers.length > 0, 'side-records.mjs has at least one import specifier');
  for (const specifier of sideSpecifiers) {
    assert.equal(
      allowedSideSpecifiers.has(specifier),
      true,
      `side-records.mjs import specifier must be on the positive allowlist (got ${specifier})`,
    );
  }
  assert.deepEqual(
    [...new Set(sideSpecifiers)].sort(),
    [...allowedSideSpecifiers].sort(),
    'side-records.mjs import specifier set equals the positive allowlist',
  );
  assert.equal(
    allowedSideSpecifiers.has('./evil-external-value-parser.mjs'),
    false,
    'allowlist predicate rejects a forged specifier outside the allowlist',
  );
});
