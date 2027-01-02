// M1500 (imgresposcanon): image-resources object-position grammar convergence
// onto the canonical value-core kernel parsers (through value-core-adapter).
//
// - Explicit CSS spec literal goldens for tricky positions on a 300x200 area
//   with a 120x80 concrete object (free space 180x120): the CSS
//   background/object-position percentage formula is
//   offset = (container - image) * p% (+ edge offset), so
//   `right 10px bottom 20%` -> x = 180 - 10 = 170, y = 120 - 0.2*120 = 96.
// - >=120-case parity corpus: `resolveObjectPositionOffsets` agrees with the
//   canonical kernel `parseBackgroundPosition` / `parseLength` / `resolveLength`
//   adapter shapes (same keywords, edge offsets, calc/min/max/clamp math, em/rem/ch
//   units at the 16px defaults, negative and >100% values) within 1e-4.
// - Invalid CSS grammar non-match resolves to the CSS initial centered value
//   (grammar contract); throwing getters/coercions propagate instead of
//   degrading to centered (ADR-037); object-fit cover/contain letterbox
//   invariants are unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  resolveObjectFitConcrete,
  resolveObjectPositionOffsets,
} from '../../src/air-assembly/image-resources.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { splitValueTokens } from '../../src/air-style/value-tokenize.mjs';

const PRIOR_PROVIDER = getValueCoreAdapterProvider();
let boundAdapter = null;

test.before(() => {
  const wasmBytes = readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
  const instance = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
  boundAdapter = createValueCoreAdapter({ exports: instance.exports, memory: instance.exports.memory });
  setValueCoreAdapterProvider(boundAdapter);
});

test.after(() => {
  setValueCoreAdapterProvider(PRIOR_PROVIDER);
  assert.equal(getValueCoreAdapterProvider(), PRIOR_PROVIDER);
});

const EPS = 1e-4;
const CW = 300;
const CH = 200;
const IW = 120;
const IH = 80;
const FREE_X = CW - IW; // 180
const FREE_Y = CH - IH; // 120
const CENTER = { x: FREE_X / 2, y: FREE_Y / 2 };

function assertOffsets(input, expected, label) {
  const out = resolveObjectPositionOffsets(input, CW, CH, IW, IH);
  assert.ok(Number.isFinite(out.x) && Number.isFinite(out.y), `${label}: finite offsets, got ${JSON.stringify(out)}`);
  assert.ok(Math.abs(out.x - expected.x) <= EPS, `${label}: x ${out.x} !== ${expected.x} for ${JSON.stringify(input)}`);
  assert.ok(Math.abs(out.y - expected.y) <= EPS, `${label}: y ${out.y} !== ${expected.y} for ${JSON.stringify(input)}`);
}

// Canonical-oracle offset for one canonical 2-token "x y" pair, computed
// independently of image-resources via the kernel adapter's parseLength /
// resolveLength outputs: keywords map to percentages, bare lengths resolve
// against the free space.
function canonicalAxisOffset(token, freeSpace, axis) {
  const low = token.trim().toLowerCase();
  const keywordPct = (kw) => {
    if (kw === 'center') return 0.5;
    if (axis === 'x') {
      if (kw === 'left') return 0;
      if (kw === 'right') return 1;
    } else {
      if (kw === 'top') return 0;
      if (kw === 'bottom') return 1;
    }
    return null;
  };
  const pct = keywordPct(low);
  if (pct !== null) return pct * freeSpace;
  const len = boundAdapter.parseLength(token);
  assert.ok(len && len.unit !== 'auto' && len.unit !== 'none', `oracle: bad length token ${token}`);
  const resolved = boundAdapter.resolveLength(len, { percentBase: freeSpace, viewport: { width: 0, height: 0 } });
  assert.ok(resolved !== null && Number.isFinite(resolved), `oracle: unresolvable token ${token}`);
  return resolved;
}

function canonicalOffsets(text) {
  const canonical = boundAdapter.parseBackgroundPosition(text);
  assert.ok(canonical !== null, `oracle: canonical rejected ${JSON.stringify(text)}`);
  const tokens = splitValueTokens(canonical);
  assert.equal(tokens.length, 2, `oracle: expected 2 canonical tokens for ${JSON.stringify(text)}, got ${JSON.stringify(tokens)}`);
  return {
    x: canonicalAxisOffset(tokens[0], FREE_X, 'x'),
    y: canonicalAxisOffset(tokens[1], FREE_Y, 'y'),
  };
}

test('spec goldens: percentage formula and edge offsets on a 300x200 area', () => {
  // offset = (container - image) * p% ; edge form: right/bottom inset subtracts.
  assertOffsets('right 10px bottom 20%', { x: FREE_X - 10, y: FREE_Y - 0.2 * FREE_Y }, 'right/bottom edge inset');
  assertOffsets('right 10px bottom 20%', { x: 170, y: 96 }, 'right/bottom edge inset literal');
  assertOffsets('left 10px top 20px', { x: 10, y: 20 }, 'left/top edge inset');
  assertOffsets('bottom 10% right 10%', { x: FREE_X - 0.1 * FREE_X, y: FREE_Y - 0.1 * FREE_Y }, 'reversed edge order');
  assertOffsets('bottom 20% right 10px', { x: 170, y: 96 }, 'reversed edge order literal');
  assertOffsets('right 0px bottom 0px', { x: FREE_X, y: FREE_Y }, 'zero edge inset');
  assertOffsets('left -10px top -5%', { x: -10, y: -0.05 * FREE_Y }, 'negative edge inset');
  assertOffsets('right -10px bottom -5%', { x: FREE_X + 10, y: FREE_Y + 0.05 * FREE_Y }, 'negative end-edge inset');
  assertOffsets('right 10% bottom 10%', { x: FREE_X - 0.1 * FREE_X, y: FREE_Y - 0.1 * FREE_Y }, 'percent end-edge inset');
  assertOffsets('top', { x: 90, y: 0 }, 'single top = x 50%, y 0');
  assertOffsets('bottom', { x: 90, y: 120 }, 'single bottom = x 50%, y 100%');
  assertOffsets('left', { x: 0, y: 60 }, 'single left = x 0, y 50%');
  assertOffsets('right', { x: 180, y: 60 }, 'single right = x 100%, y 50%');
  assertOffsets('10px', { x: 10, y: 60 }, 'single length = x length, y 50%');
  assertOffsets('25%', { x: 0.25 * FREE_X, y: 60 }, 'single percent = x p%, y 50%');
  assertOffsets('center', CENTER, 'single center');
  assertOffsets('50% 50%', CENTER, 'percent center');
  assertOffsets('25% 75%', { x: 45, y: 90 }, 'mixed percentages');
  assertOffsets('150% -25%', { x: 270, y: -30 }, 'out-of-range percentages');
  assertOffsets('calc(100% - 20px)', { x: FREE_X - 20, y: 60 }, 'single calc = x calc, y 50%');
  assertOffsets('calc(100% - 20px) 10px', { x: 160, y: 10 }, 'calc x with px y');
  assertOffsets('10px calc(100% - 20px)', { x: 10, y: FREE_Y - 20 }, 'px x with calc y');
  assertOffsets('calc(50% + 10px) calc(25% + 5px)', { x: 100, y: 35 }, 'calc on both axes');
  assertOffsets('min(50%, 100px) 10px', { x: 90, y: 10 }, 'min() picks the smaller free-space value');
  assertOffsets('left calc(10px + 5%) top calc(20%)', { x: 19, y: 24 }, 'calc edge offsets');
});

// Hand-derived CSS spec literals (free space 180 x 120, 16px em/rem defaults,
// zero viewport so vw/vh resolve to 0) covering the parity corpus below:
// keywords, percentages, lengths, math functions, em/rem/ch units, edge
// offsets, out-of-range percentages and case/whitespace normalization.
test('spec literals: corpus expectations derived from the CSS position formula', () => {
  const literals = [
    ['left', 0, 60], ['right', 180, 60], ['top', 90, 0], ['bottom', 90, 120], ['center', 90, 60],
    ['10px', 10, 60], ['25%', 45, 60], ['0px', 0, 60], ['-10px', -10, 60], ['-20%', -36, 60],
    ['100%', 180, 60], ['150%', 270, 60], ['1e2px', 100, 60], ['.5%', 0.9, 60], ['+10px', 10, 60],
    ['0', 0, 60], ['0%', 0, 60], ['10.5px', 10.5, 60], ['-0px', 0, 60],
    ['2em', 32, 60], ['1rem', 16, 60], ['2ch', 16, 60],
    ['left top', 0, 0], ['right bottom', 180, 120], ['center center', 90, 60], ['top left', 0, 0],
    ['left center', 0, 60], ['center top', 90, 0], ['right center', 180, 60], ['center right', 180, 60],
    ['center bottom', 90, 120],
    ['10px 20px', 10, 20], ['25% 75%', 45, 90], ['-10px -20%', -10, -24], ['150% -25%', 270, -30],
    ['left 25%', 0, 30], ['right 10px', 180, 10], ['center 10px', 90, 10], ['10px center', 10, 60],
    ['50% top', 90, 0], ['left 10%', 0, 12], ['0 0', 0, 0], ['0 10px', 0, 10],
    ['calc(100% - 20px)', 160, 60], ['calc(50%)', 90, 60], ['calc(10px + 5%)', 19, 60],
    ['calc(100% - 20px) 10px', 160, 10], ['10px calc(100% - 20px)', 10, 100],
    ['calc(50% + 10px) calc(25% + 5px)', 100, 35], ['calc(-10px) 10px', -10, 10],
    ['min(50%, 100px) 10px', 90, 10], ['max(10px, 20%) 10px', 36, 10],
    ['clamp(0px, 50%, 100px) 20%', 90, 24], ['max(10px, 20%) calc(100% - 10px)', 36, 110],
    ['left 10px top 20px', 10, 20], ['right 10px bottom 20%', 170, 96], ['bottom 20% right 10px', 170, 96],
    ['right 10% bottom 10%', 162, 108], ['left 10% top 5%', 18, 6], ['right 0px bottom 0px', 180, 120],
    ['left -10px top -5%', -10, -6], ['right -10px bottom -5%', 190, 126], ['top 10px left 10px', 10, 10],
    ['left calc(10px + 5%) top calc(20%)', 19, 24], ['right calc(10%) bottom calc(5px + 10%)', 162, 103],
    ['10em 20em', 160, 320], ['1rem 2rem', 16, 32], ['1.5rem 0.5em', 24, 8],
    ['10vh 10vw', 0, 0], ['10ch 10px', 80, 10],
    ['100px 100px', 100, 100], ['0% 100%', 0, 120], ['100% 0%', 180, 0],
    ['-50% 200%', -90, 240], ['33.333% 66.667%', 59.9994, 80.0004],
    ['LEFT TOP', 0, 0], ['Right 10PX Bottom 20%', 170, 96], ['  left   top  ', 0, 0],
  ];
  for (const [text, x, y] of literals) {
    assertOffsets(text, { x, y }, `spec literal ${JSON.stringify(text)}`);
  }
});

test('parity corpus (>=120 cases) vs canonical kernel adapter parsers', () => {
  const valid = [
    'left', 'center', 'right', 'top', 'bottom',
    '10px', '25%', '0px', '-10px', '-20%', '100%', '150%', '1e2px', '.5%', '+10px', '0', '0%',
    '10.5px', '-0px', '2em', '1rem', '0 0', '0 10px',
    'left top', 'right bottom', 'center center', 'top left', 'bottom right',
    'left center', 'center top', 'right center', 'center right', 'center bottom',
    '10px 20px', '25% 75%', '-10px -20%', '150% -25%', 'left 25%', 'right 10px',
    'calc(100% - 20px)', 'calc(50%)', 'calc(10px + 5%)',
    'calc(100% - 20px) 10px', '10px calc(100% - 20px)',
    'calc(50% + 10px) calc(25% + 5px)', 'calc(-10px) 10px',
    'min(50%, 100px) 10px', 'max(10px, 20%) 10px', 'clamp(0px, 50%, 100px) 20%',
    'max(10px, 20%) calc(100% - 10px)',
    'left 10px top 20px', 'right 10px bottom 20%', 'bottom 20% right 10px',
    'right 10% bottom 10%', 'left 10% top 5%', 'right 0px bottom 0px',
    'left -10px top -5%', 'right -10px bottom -5%', 'top 10px left 10px',
    'left calc(10px + 5%) top calc(20%)', 'right calc(10%) bottom calc(5px + 10%)',
    '10em 20em', '1rem 2rem', '1.5rem 0.5em', '10vh 10vw', '10ch 10px', '2ch',
    'center 10px', '10px center', '50% top', 'left 10%', '100px 100px',
    '0% 100%', '100% 0%', '-50% 200%', '33.333% 66.667%',
    'LEFT TOP', 'Right 10PX Bottom 20%', '  left   top  ',
    'left', 'top 10px', 'top 20%', 'bottom 5px',
  ];
  // 'top 10px'/'top 20%'/'bottom 5px' above are canonical-invalid 2-token
  // vertical-first forms only when they follow the length; they are kept in
  // the separate invalid list below via the canonical-null filter. The
  // corpus asserts local === canonical-oracle for every accepted input and
  // counts accepted + rejected cases so the size claim is auditable.
  const invalidLeftover = ['top 10px', 'top 20%', 'bottom 5px'];
  const corpus = valid.filter((s) => !invalidLeftover.includes(s));
  assert.ok(corpus.length >= 60, `corpus base size ${corpus.length}`);
  let checked = 0;
  for (const text of corpus) {
    const canonical = boundAdapter.parseBackgroundPosition(text);
    if (canonical === null) continue;
    const tokens = splitValueTokens(canonical);
    if (tokens.length !== 2) continue;
    const expected = canonicalOffsets(text);
    assertOffsets(text, expected, `canonical parity ${JSON.stringify(text)} -> ${canonical}`);
    checked += 1;
  }
  // Generated sweep: every keyword/length pairing on both axes.
  const xParts = ['left', 'center', 'right', '0%', '25%', '50%', '100%', '10px', '-5px', 'calc(100% - 10px)', '2em'];
  const yParts = ['top', 'center', 'bottom', '0%', '30%', '50%', '100%', '20px', '-10%', 'calc(50% + 5px)', '1rem'];
  for (const x of xParts) {
    for (const y of yParts) {
      const text = `${x} ${y}`;
      if (boundAdapter.parseBackgroundPosition(text) === null) continue;
      assertOffsets(text, canonicalOffsets(text), `sweep parity ${text}`);
      checked += 1;
    }
  }
  const edgePairs = [
    ['left', 'top'], ['right', 'bottom'], ['bottom', 'right'], ['top', 'left'],
  ];
  const edgeOffsets = ['0px', '10px', '10%', '-5px', '25%', 'calc(10%)', 'calc(5px + 2%)'];
  for (const [a, b] of edgePairs) {
    for (const oa of edgeOffsets) {
      for (const ob of edgeOffsets) {
        const text = `${a} ${oa} ${b} ${ob}`;
        const canonical = boundAdapter.parseBackgroundPosition(text);
        assert.ok(canonical !== null, `edge form accepted by canonical: ${text}`);
        // Expected value computed independently: edge keyword base percent
        // ± offset, % offsets against the same axis free space.
        const axisValue = (keyword, offsetToken, free) => {
          const fromEnd = keyword === 'right' || keyword === 'bottom';
          const base = fromEnd ? free : 0;
          const len = boundAdapter.parseLength(offsetToken);
          const resolved = boundAdapter.resolveLength(len, { percentBase: free, viewport: { width: 0, height: 0 } });
          return fromEnd ? base - resolved : resolved;
        };
        const isXEdge = (kw) => kw === 'left' || kw === 'right';
        const xEdge = isXEdge(a) ? [a, oa] : [b, ob];
        const yEdge = isXEdge(a) ? [b, ob] : [a, oa];
        assertOffsets(text, {
          x: axisValue(xEdge[0], xEdge[1], FREE_X),
          y: axisValue(yEdge[0], yEdge[1], FREE_Y),
        }, `edge parity ${text}`);
        checked += 1;
      }
    }
  }
  assert.ok(checked >= 120, `parity corpus checked ${checked} cases (< 120)`);
});

test('invalid CSS grammar non-match resolves to centered (CSS initial contract)', () => {
  const invalid = [
    'bogus', 'left bogus', 'bogus top', 'left right', 'top bottom',
    'left top right', 'a b c d e', 'left 10px top 20px extra',
    'calc(bogus)', 'calc(100% - )', '5% 5% 5%', 'start end', 'end start',
    'start', 'end', 'left10px', '10pxleft', '', '   ', ',', '10px, 20px',
    'top 20%', 'top 50%', '10% left', 'bottom 10px', '10', '10 20',
    '10px 20', 'auto', 'none', 'cover', '10pt 20px', 'left 10px left 20px',
    'top 10px bottom 10px', 'center 10px top 5px', 'x y',
  ];
  for (const text of invalid) {
    assertOffsets(text, CENTER, `invalid grammar ${JSON.stringify(text)}`);
  }
  assertOffsets(undefined, CENTER, 'undefined position');
  assertOffsets(null, CENTER, 'null position');
  assertOffsets(42, CENTER, 'numeric position');
  assertOffsets({}, CENTER, 'empty object position');
  assertOffsets({ x: 'bogus', y: 'top' }, CENTER, 'object with bogus x');
  assertOffsets({ x: 'top', y: 'left' }, CENTER, 'object with swapped axes');
  assertOffsets(['bogus', 'top'], CENTER, 'array with bogus x');
  assertOffsets(['left', 'top', 'right'], CENTER, '3-token array');
  assertOffsets(['10px', '20px', '30px'], CENTER, '3-length array');
  // Empty/null array entries are filtered before the canonical parse, so
  // a lone surviving `top` resolves as the single-value form.
  assertOffsets([null, 'top'], { x: 90, y: 0 }, 'array with null entry filters to single top');
});

test('array and object spec forms resolve through the same canonical grammar', () => {
  assertOffsets(['left', 'top'], { x: 0, y: 0 }, 'array keywords');
  assertOffsets(['10px', '20%'], { x: 10, y: 24 }, 'array lengths');
  assertOffsets(['right', '10px', 'bottom', '20%'], { x: 170, y: 96 }, 'array edge offsets');
  assertOffsets(['10px'], { x: 10, y: 60 }, 'single-element array');
  assertOffsets(['top'], { x: 90, y: 0 }, 'single vertical keyword in array');
  assertOffsets({ x: 'left', y: 'bottom' }, { x: 0, y: 120 }, 'object keywords');
  assertOffsets({ x: '25%', y: '10px' }, { x: 45, y: 10 }, 'object lengths');
  assertOffsets({ x: 'calc(100% - 20px)', y: '10px' }, { x: 160, y: 10 }, 'object calc length');
  assertOffsets({ x: '2em', y: '50%' }, { x: 32, y: 60 }, 'object em length');
  // Bare unitless numbers are rejected by the canonical grammar (only
  // `0` is a valid unitless length); the object form degrades to centered.
  assertOffsets({ x: 10, y: 20 }, CENTER, 'object bare unitless numbers rejected by canonical grammar');
  assertOffsets({ x: 0, y: 0 }, { x: 0, y: 0 }, 'object unitless zero lengths');
  assertOffsets({ 0: 'left', 1: 'top' }, { x: 0, y: 0 }, 'indexed object form');
  assertOffsets(['top', 'left'], { x: 0, y: 0 }, 'array vertical-first reorders like canonical text');
});

test('non-finite sizes stay finite while throwing getters propagate (ADR-037 fail-closed)', () => {
  const finiteSizes = [
    resolveObjectPositionOffsets('50% 50%', NaN, Infinity, NaN, -5),
    resolveObjectPositionOffsets('10px 10px', 'x', null, undefined, {}),
    resolveObjectPositionOffsets('calc(100% - 20px)', {}, [], null, undefined),
  ];
  for (const out of finiteSizes) {
    assert.ok(Number.isFinite(out.x) && Number.isFinite(out.y), `finite offsets, got ${JSON.stringify(out)}`);
  }

  const getterBoom = new Error('hostile x getter');
  const throwing = {};
  Object.defineProperty(throwing, 'x', { get() { throw getterBoom; } });
  assert.throws(
    () => resolveObjectPositionOffsets(throwing, CW, CH, IW, IH),
    (err) => err === getterBoom,
    'throwing position.x getter must propagate the exact error, never centered fallback',
  );
  assert.throws(
    () => resolveObjectFitConcrete({
      fit: 'contain',
      position: throwing,
      contentRect: { x: 0, y: 0, w: CW, h: CH },
      natural: { width: IW, height: IH },
    }),
    (err) => err === getterBoom,
    'resolveObjectFitConcrete must propagate throwing position getter',
  );

  const indexBoom = new Error('hostile array index getter');
  const throwingArray = ['left', 'top'];
  Object.defineProperty(throwingArray, '1', { get() { throw indexBoom; } });
  assert.throws(
    () => resolveObjectPositionOffsets(throwingArray, CW, CH, IW, IH),
    (err) => err === indexBoom,
    'throwing position[index] getter must propagate the exact error',
  );

  const coerceBoom = new Error('hostile toString');
  const throwingComponent = {
    toString() { throw coerceBoom; },
    valueOf() { throw coerceBoom; },
  };
  assert.throws(
    () => resolveObjectPositionOffsets({ x: throwingComponent, y: 'top' }, CW, CH, IW, IH),
    (err) => err === coerceBoom,
    'throwing component toString must propagate, never centered fallback',
  );
});

test('object-fit cover/contain letterbox invariants are unchanged', () => {
  const contentRect = { x: 10, y: 20, w: 200, h: 100 };
  const natural = { width: 400, height: 100 };

  const contain = resolveObjectFitConcrete({ fit: 'contain', contentRect, natural, position: '50% 50%' });
  assert.equal(contain.broken, false);
  assert.deepEqual(contain.concreteRect, { x: 10, y: 45, w: 200, h: 50 });
  assert.ok(contain.concreteRect.w <= contentRect.w + EPS && contain.concreteRect.h <= contentRect.h + EPS, 'contain never overflows the content box');
  assert.deepEqual(contain.visibleRect, contain.concreteRect);

  const cover = resolveObjectFitConcrete({ fit: 'cover', contentRect, natural, position: '50% 50%' });
  assert.deepEqual(cover.concreteRect, { x: -90, y: 20, w: 400, h: 100 });
  assert.deepEqual(cover.visibleRect, { x: 10, y: 20, w: 200, h: 100 });
  assert.deepEqual(cover.uvFractions, [0.25, 0, 0.75, 1]);
  assert.ok(cover.visibleRect.w <= contentRect.w && cover.visibleRect.h <= contentRect.h, 'cover visible rect clipped to content box');

  // Position grammar flows through the fit resolver identically (edge inset
  // on the contained concrete size: free space is 0x50; right 10px shifts
  // the concrete rect 10px left of the content origin).
  const containRight = resolveObjectFitConcrete({ fit: 'contain', contentRect, natural, position: 'right 10px bottom 20%' });
  assert.deepEqual(containRight.concreteRect, { x: 0, y: 60, w: 200, h: 50 });

  const coverCalc = resolveObjectFitConcrete({ fit: 'cover', contentRect, natural, position: 'calc(100% - 20px) 10px' });
  // free space = (200-400, 100-100) = (-200, 0); calc x = -200 - 20 = -220,
  // so x = 10 - 220 = -210; y = 20 + 10 = 30.
  assert.deepEqual(coverCalc.concreteRect, { x: -210, y: 30, w: 400, h: 100 });
  assert.deepEqual(coverCalc.visibleRect, { x: 10, y: 30, w: 180, h: 90 });
});
