// M62: air-assembly hot-path round 2 — exact behavior parity + allocation
// discipline. Every optimization under test must be byte-identical to the
// pre-optimization behavior (deep-equal records, identical strings and
// resolver call counts) while removing repeat work:
//
//  1. Numeric fast paths in the four coercion helpers
//     (`background-geometry.finiteNumber`, `clip-path.finiteNumber`,
//     `image-resources.finiteNumberOf`/`positiveFiniteValueOf`,
//     `font-engine.safeNumber`): an already-numeric input returns itself
//     without the `Number()` call / (for the string-trimming helper) the
//     blank-string probe. EVERY non-number input keeps the historical
//     `Number(value)` coercion bit-for-bit — numeric strings, booleans,
//     null -> 0, `''` -> 0, arrays, `valueOf` objects — and hostile inputs
//     (throwing `valueOf`, Symbols, revoked proxies) fail closed with the
//     module's typed error carrying the cause (ADR-037: no swallow into
//     null/false/fallback), never a typeof-gated string/number divergence
//     (the M43 P2-1 lesson: `typeof` gates the FAST path only).
//  2. `parseConicCenter` shares the M43 canonical-position memo
//     (`cachedCanonicalPosition`): the cached value is the canonical
//     string (or null), so callers still receive FRESH center records per
//     call — mutating one result cannot poison a later parse of the same
//     descriptor.
//  3. `createResolverLayoutHooks` keyword tables no longer rebuilt per
//     closure: the CSS-wide / vertical-align / align-self / align-content
//     sets, the enum-derived text-align/white-space maps + keyword sets,
//     and the typography own/inherited/cascade prop sets live at module
//     scope (built once). Contents are identical and read-only
//     (`.has()` / `.get()` only), so per-hook answers — including the
//     numeric enum bypasses and raw-field text-style normalization — are
//     unchanged across instances.
//  4. `getMathLengthDecomps`: `calcContextForNode` (node resolve + root
//     font-size read) runs at most once per hook call instead of once per
//     math property, and zero times when no property carries a
//     min/max/clamp/calc value. Decomposed values are identical.
//
// Pure Node, deterministic: assertions use deep equality, reference
// (in)equality and call counts — never wall-clock timings.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const DIST_V5_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const distV5Exports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(DIST_V5_URL)))),
  {},
).exports;
const priorValueCoreProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(
  createValueCoreAdapter({ exports: distV5Exports, memory: distV5Exports.memory }),
);
after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

import {
  conicProceduralParams,
  resolveBackgroundSizePx,
} from '../../src/air-assembly/background-geometry.mjs';
import {
  clipShapeContainsPoint,
  parseBasicClipPath,
  resolveClipPathForBox,
  resolveClipPathString,
} from '../../src/air-assembly/clip-path.mjs';
import {
  normalizeImageDescriptors,
  resolveObjectPositionOffsets,
} from '../../src/air-assembly/image-resources.mjs';
import {
  fontDescriptorFromStyle,
  normalizeRequestedFontWeight,
} from '../../src/air-assembly/font-engine.mjs';
import { createResolverLayoutHooks } from '../../src/air-assembly/layout-options.mjs';

const VIEWPORT = { width: 800, height: 600 };
const trapValueOf = { valueOf() { throw new Error('trap'); } };

// ---------------------------------------------------------------------------
// 1. Numeric fast paths: string/number/missing/hostile parity matrix
// ---------------------------------------------------------------------------

test('m62 background finiteNumber coercion stays identical (typeof gates the fast path only)', () => {
  const size = { kind: 'length', width: { value: 2, unit: 'em' }, height: { value: 1, unit: 'rem' } };
  const area = { w: 100, h: 100 };
  const cases = [
    // [fontSize, rootFontSize, expected w/h] — em/rem resolve through the
    // coerced bases; blank strings and non-finite numbers fall back to 16.
    [20, 10, { w: 40, h: 10 }],
    ['20', '10', { w: 40, h: 10 }],
    [' 20 ', ' 10', { w: 40, h: 10 }],
    ['   ', undefined, { w: 32, h: 16 }],
    ['', null, { w: 32, h: 16 }],
    [Number.NaN, Number.POSITIVE_INFINITY, { w: 32, h: 16 }],
    [true, false, { w: 2, h: 0 }],
    [0, 0, { w: 0, h: 0 }],
    [{ valueOf: () => 20 }, { valueOf: () => 10 }, { w: 40, h: 10 }],
  ];
  for (const [fontSize, rootFontSize, expected] of cases) {
    assert.deepEqual(
      resolveBackgroundSizePx(size, area, null, { fontSize, rootFontSize }),
      expected,
      `fontSize=${String(fontSize)} rootFontSize=${String(rootFontSize)}`,
    );
  }
  // Hostile: a throwing valueOf propagates out of finiteNumber and is
  // wrapped in BackgroundGeometryError with cause (ADR-037 fail-closed),
  // never swallowed into a {0,0} or default-16 fallback size.
  assert.throws(
    () => resolveBackgroundSizePx(size, area, null, { fontSize: trapValueOf, rootFontSize: trapValueOf }),
    (err) => {
      assert.equal(err.name, 'BackgroundGeometryError');
      assert.equal(err.code, 'AIR_ASSEMBLY_BG_GEOMETRY_FAILED');
      assert.ok(err.cause instanceof Error);
      assert.equal(err.cause.message, 'trap');
      return true;
    },
  );
});

test('m62 clip-path finiteNumber coercion stays identical (numbers, strings, hostile)', () => {
  const circle = { type: 'circle', center: { x: 0, y: 0 }, radius: 10 };
  assert.equal(clipShapeContainsPoint(circle, 5, 0), true);
  assert.equal(clipShapeContainsPoint(circle, '5', '0'), true, 'numeric-string point still coerces');
  assert.equal(clipShapeContainsPoint(circle, true, 0), true, 'boolean true coerces to 1 (inside)');
  assert.equal(clipShapeContainsPoint(circle, null, 0), true, 'null coerces to 0 (inside), as before');
  assert.equal(clipShapeContainsPoint(circle, '', 0), true, 'empty string coerces to 0, as before');
  assert.equal(clipShapeContainsPoint(circle, { valueOf: () => 5 }, 0), true);
  assert.equal(clipShapeContainsPoint(circle, { valueOf: () => 50 }, 0), false);
  // Hostile inputs fail closed with ClipPathError carrying the cause, never degrade to false.
  assert.throws(
    () => clipShapeContainsPoint(circle, trapValueOf, 0),
    (err) => {
      assert.equal(err.name, 'ClipPathError');
      assert.equal(err.code, 'CLIP_PATH_ERROR');
      assert.equal(err.reason, 'contains-point-failed');
      assert.ok(err.cause instanceof Error);
      assert.equal(err.cause.message, 'trap');
      return true;
    },
  );
  assert.throws(
    () => clipShapeContainsPoint(circle, Symbol('x'), 0),
    (err) => err && err.code === 'CLIP_PATH_ERROR' && err.cause instanceof TypeError,
  );
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  assert.throws(
    () => clipShapeContainsPoint(circle, revoked.proxy, 0),
    (err) => err && err.code === 'CLIP_PATH_ERROR' && err.cause instanceof TypeError,
  );
  // String-typed shape fields still coerce through the same helper.
  assert.equal(clipShapeContainsPoint({ type: 'circle', center: { x: '0', y: 0 }, radius: '10' }, 5, 0), true);
  assert.equal(clipShapeContainsPoint({ type: 'circle', center: { x: 0, y: 0 }, radius: 'nope' }, 5, 0), false);

  // ctx fontSize/viewport coercion: string and number forms agree.
  const box = { x: 0, y: 0, w: 200, h: 100 };
  const viaString = resolveClipPathString('inset(1em)', box, { fontSize: '20', viewport: { width: '800', height: '600' } });
  const viaNumber = resolveClipPathString('inset(1em)', box, { fontSize: 20, viewport: { width: 800, height: 600 } });
  assert.deepEqual(viaString, viaNumber);
  assert.deepEqual(
    resolveClipPathForBox(parseBasicClipPath('inset(10px)'), { x: '0', y: 0, w: '200', h: 100 }, {}),
    resolveClipPathString('inset(10px)', box, {}),
  );
});

test('m62 image-resources numeric coercion stays identical (dims + descriptors)', () => {
  assert.deepEqual(resolveObjectPositionOffsets('50% 50%', 200, 100, 50, 50), { x: 75, y: 25 });
  assert.deepEqual(resolveObjectPositionOffsets('50% 50%', '200', '100', '50', '50'), { x: 75, y: 25 });
  assert.deepEqual(resolveObjectPositionOffsets('50% 50%', '', null, undefined, Number.NaN), { x: 0, y: 0 });
  assert.deepEqual(resolveObjectPositionOffsets('50% 50%', true, false, 0, 0), { x: 0.5, y: 0 });
  assert.deepEqual(
    resolveObjectPositionOffsets('50% 50%', { valueOf: () => 200 }, 100, 50, 50),
    { x: 75, y: 25 },
  );
  // Throwing valueOf / Symbol dimensions propagate out of finiteNumberOf
  // exactly like the pre-M62 Number() path (the dims are coerced BEFORE
  // the function's try block, so there is no catch to swallow them into
  // the fallback). Pin the throw so the fast path cannot widen it.
  assert.throws(() => resolveObjectPositionOffsets('50% 50%', trapValueOf, 100, 50, 50), /trap/);
  assert.throws(() => resolveObjectPositionOffsets('50% 50%', Symbol('x'), 100, 50, 50), TypeError);

  const descriptors = normalizeImageDescriptors([
    { src: 'a.png', width: '10', height: 20 },
    { src: 'b.png' },
  ]);
  assert.equal(descriptors[0].width, 10);
  assert.equal(descriptors[0].height, 20);
});

test('m62 font-engine safeNumber coercion stays identical (sizes, weights, hostile)', () => {
  const byNumber = fontDescriptorFromStyle({ fontFamily: 'Arial', fontSize: 20 }, 'font', 16);
  const byString = fontDescriptorFromStyle({ fontFamily: 'Arial', fontSize: '20' }, 'font', 16);
  assert.deepEqual(byNumber, byString);
  assert.equal(byNumber.sizePx, 20);
  // String default size still coerces through positiveNumber/safeNumber.
  assert.equal(fontDescriptorFromStyle({ fontFamily: 'Arial' }, 'font', '20').sizePx, 20);
  assert.equal(fontDescriptorFromStyle({ fontFamily: 'Arial', sizePx: { valueOf: () => 20 } }, 'font', 16).sizePx, 20);
  assert.throws(
    () => fontDescriptorFromStyle({ fontFamily: 'Arial', sizePx: trapValueOf }, 'font', 16),
    (err) => {
      assert.equal(err.name, 'AirAssemblyError');
      assert.equal(err.code, 'AIR_ASSEMBLY_INVALID_OPTIONS');
      assert.ok(err.cause instanceof Error);
      assert.equal(err.cause.message, 'trap');
      return true;
    },
    'throwing valueOf fails closed with AirAssemblyError carrying cause',
  );
  // Boolean fontSize coerces to 1 through Number() (positiveNumber accepts
  // it verbatim) — historical behavior, pinned so a typeof gate can never
  // start filtering booleans out.
  assert.equal(fontDescriptorFromStyle({ fontFamily: 'Arial', fontSize: true }, 'font', 16).sizePx, 1);
  assert.equal(normalizeRequestedFontWeight(700), 700);
  assert.equal(normalizeRequestedFontWeight('700'), 700);
  assert.equal(normalizeRequestedFontWeight('bold'), 700);
  assert.equal(normalizeRequestedFontWeight(Number.NaN), 400);
});

// ---------------------------------------------------------------------------
// 2. Conic center: shared canonical memo, fresh records per call
// ---------------------------------------------------------------------------

function conicGradient(descriptor) {
  return {
    type: 'conic',
    ...(descriptor === undefined ? {} : { descriptor }),
    stops: [
      { offset: 0, color: { r: 1, g: 0, b: 0, a: 1 } },
      { offset: 1, color: { r: 0, g: 0, b: 1, a: 1 } },
    ],
  };
}

test('m62 parseConicCenter returns fresh records per call (memo poisons nothing)', () => {
  const first = conicProceduralParams(conicGradient('at 25% 75%'));
  assert.deepEqual(first.center, {
    x: { type: 'length', length: { value: 25, unit: '%' } },
    y: { type: 'length', length: { value: 75, unit: '%' } },
  });
  first.center.x.length.value = 999;
  first.center.x.length.unit = 'bogus';
  const second = conicProceduralParams(conicGradient('at 25% 75%'));
  assert.notEqual(first.center, second.center);
  assert.notEqual(first.center.x, second.center.x);
  assert.notEqual(first.center.x.length, second.center.x.length);
  assert.deepEqual(second.center.x.length, { value: 25, unit: '%' });

  // Keyword+offset centers (the 3/4-value bridge) are fresh too.
  const kw = conicProceduralParams(conicGradient('at right 10px bottom 20%'));
  assert.deepEqual(kw.center, {
    x: { type: 'keyword', keyword: 'right', offset: { value: 10, unit: 'px' } },
    y: { type: 'keyword', keyword: 'bottom', offset: { value: 20, unit: '%' } },
  });
  kw.center.x.offset.value = 777;
  assert.equal(conicProceduralParams(conicGradient('at right 10px bottom 20%')).center.x.offset.value, 10);
});

test('m62 parseConicCenter keeps canonical verdicts (invalid/missing descriptors)', () => {
  const fallback = {
    x: { type: 'keyword', keyword: 'center' },
    y: { type: 'keyword', keyword: 'center' },
  };
  assert.deepEqual(conicProceduralParams(conicGradient('at bogus-bogus')).center, fallback);
  assert.deepEqual(conicProceduralParams(conicGradient('25% 75%')).center, fallback);
  assert.deepEqual(conicProceduralParams(conicGradient(undefined)).center, fallback);
  assert.deepEqual(conicProceduralParams({ type: 'conic', descriptor: 42, stops: [] }).center, fallback);
  assert.deepEqual(conicProceduralParams(conicGradient('at left')).center, {
    x: { type: 'keyword', keyword: 'left' },
    y: { type: 'keyword', keyword: 'center' },
  });
});

// ---------------------------------------------------------------------------
// 3. Module-scope keyword tables: per-hook answers unchanged
// ---------------------------------------------------------------------------

test('m62 layout hooks keep keyword verdicts across hook instances (module-scope tables)', () => {
  const node = { nodeType: 1, tagName: 'DIV' };
  const makeHooks = (effective) => createResolverLayoutHooks({
    _lookupSideEntry: () => ({ effective: new Map(Object.entries(effective)) }),
  }, { viewport: VIEWPORT });

  for (const make of [makeHooks, makeHooks]) {
    const hooks = make({
      'aspect-ratio': '3 / 4',
      'vertical-align': 'middle',
      'align-self': 'flex-end',
      'align-content': 'space-between',
      order: '2',
    });
    assert.equal(hooks.getAspectRatio(node, VIEWPORT), '3 / 4');
    assert.equal(hooks.getVerticalAlign(node, VIEWPORT), 'middle');
    assert.equal(hooks.getAlignSelf(node, VIEWPORT), 'flex-end');
    assert.equal(hooks.getAlignContent(node, VIEWPORT), 'space-between');
    assert.equal(hooks.getFlexOrder(node, VIEWPORT), 2);
  }

  // CSS-wide / invalid verdicts identical on a second instance.
  const wide = makeHooks({ 'vertical-align': 'inherit', 'align-self': 'bogus', 'align-content': 'initial' });
  assert.equal(wide.getVerticalAlign(node, VIEWPORT), undefined);
  assert.equal(wide.getAlignSelf(node, VIEWPORT), undefined);
  assert.equal(wide.getAlignContent(node, VIEWPORT), undefined);
});

// ---------------------------------------------------------------------------
// 4. Math-length decomps: one calc-context resolve per hook call
// ---------------------------------------------------------------------------

test('m62 getMathLengthDecomps resolves the calc context once per hook call', () => {
  const node = { nodeType: 1, tagName: 'DIV', parentNode: null };
  let rootCalls = 0;
  let resolveCalls = 0;
  const resolver = {
    _lookupSideEntry: () => ({
      effective: new Map([
        ['width', 'min(100px, 50%)'],
        ['height', 'clamp(10px, 2em, 30px)'],
        ['left', 'calc(10px + 5%)'],
      ]),
    }),
    getRootFontSize: () => { rootCalls += 1; return 24; },
    resolveNode: () => { resolveCalls += 1; return null; },
  };
  const hooks = createResolverLayoutHooks(resolver, { viewport: VIEWPORT });
  const first = hooks.getMathLengthDecomps(node, VIEWPORT);
  // Percent bases are the raw 0/100/200 probe values, so a 50% branch
  // reports pct 50 (not 0.5) and the whole-expression px is the value at
  // percentBase 0 (min picks the smaller branch: 0). Pinned verbatim from
  // the pre-M62 decomposition so the shared context cannot drift values.
  assert.deepEqual(first, {
    width: { type: 'min', expression: 'min(100px, 50%)', branches: [{ pct: 0, px: 100 }, { pct: 50, px: 0 }], px: 0 },
    height: { type: 'clamp', expression: 'clamp(10px, 2em, 30px)', branches: [{ pct: 0, px: 10 }, { pct: 0, px: 32 }, { pct: 0, px: 30 }], px: 30 },
    left: { type: 'calc', expression: 'calc(10px + 5%)', px: 10, pct: 5 },
  });
  // One shared context for all three math props (previously one
  // calcContextForNode entry — node resolve + root read — per property).
  // The fake resolver is non-stock, so `freshSideEntryOf` never resolves
  // the node; the shared context's only observable resolver read is the
  // single root-font-size call (pre-M62: one per math property).
  assert.equal(resolveCalls, 0, 'non-stock resolver: no node resolve on the calc-context path');
  assert.equal(rootCalls, 1, 'root font size read once for the shared calc context');

  // A second hook instance answers identically (no cross-instance state).
  const again = createResolverLayoutHooks(resolver, { viewport: VIEWPORT })
    .getMathLengthDecomps(node, VIEWPORT);
  assert.deepEqual(again, first);
});

test('m62 getMathLengthDecomps skips the calc context entirely without math values', () => {
  const node = { nodeType: 1, tagName: 'DIV', parentNode: null };
  let rootCalls = 0;
  let resolveCalls = 0;
  const resolver = {
    _lookupSideEntry: () => ({ effective: new Map([['width', '10px'], ['left', 'auto']]) }),
    getRootFontSize: () => { rootCalls += 1; return 24; },
    resolveNode: () => { resolveCalls += 1; return null; },
  };
  const hooks = createResolverLayoutHooks(resolver, { viewport: VIEWPORT });
  assert.equal(hooks.getMathLengthDecomps(node, VIEWPORT), undefined);
  assert.equal(resolveCalls, 0, 'no math property -> no calc-context resolve');
  assert.equal(rootCalls, 0, 'no math property -> no root-font-size read');
});
