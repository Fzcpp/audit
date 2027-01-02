// M43: air-assembly hot-path optimizations — behavior parity + allocation
// discipline. Every optimization under test must be byte-identical to the
// pre-optimization behavior (deep-equal records, identical strings) while
// removing repeat work:
//
//  1. css-text `stripCssComments`: comment-free fast path returns the source
//     string itself (no per-char rebuild). Commented / quoted / url input
//     keeps the historical scan semantics exactly.
//  2. background-geometry entry parsers: the canonical re-parse result is
//     memoized, but callers still receive FRESH record objects per call —
//     mutating one result must never poison a later parse of the same text.
//     Includes the math-token gating reached through the internal
//     `parseLength`/`checkMathExpression` path (calc validity, env()).
//  3. `backgroundGeometryForNode`: the root font size is read at most once
//     per node (zero times when the entry carries a finite-number
//     `rootFontSizeForChildren` and a usable fontSize — the stock resolver
//     entry shape, whose getRootFontSize returns that field) instead of the
//     previous unconditional second resolver call. Only already-finite
//     numbers are preferred; string-typed or missing fields still consult
//     the resolver exactly as the base code did, so resolved insets are
//     value-identical across the string/number/missing matrix. The single
//     read still serves both the fontSize fallback slot and the rootFontSize
//     slot (incl. the pseudo path, which historically consulted the resolver
//     without a pseudo argument).
//  4. layout-options `canonicalTrackUnit`: canonical units resolve through
//     the membership table; everything else still probes `parseLength`, so
//     exotic spellings (whitespace-padded, `pt`, `auto`, ...) keep their
//     historical verdicts.
//
// Pure Node, deterministic: assertions use deep equality, reference
// (in)equality and resolver call counts — never wall-clock timings.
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

import { stripCssComments } from '../../src/air-assembly/css-text.mjs';
import {
  backgroundGeometryForNode,
  parseBackgroundPositionEntry,
  parseBackgroundSizeEntry,
  parsePositionToken,
  resolveBackgroundGeometry,
} from '../../src/air-assembly/background-geometry.mjs';
import { serializeGridTrack } from '../../src/air-assembly/layout-options.mjs';

const VIEWPORT = { width: 800, height: 600 };

// ---------------------------------------------------------------------------
// 1. stripCssComments fast path
// ---------------------------------------------------------------------------

test('m43 stripCssComments returns the identical string for comment-free input', () => {
  const plain = '.a{width:1px;color:red;margin:0px auto;padding:10px 20px;background:blue}';
  assert.equal(stripCssComments(plain), plain);
  assert.equal(stripCssComments(''), '');
  assert.equal(stripCssComments(null), '');
  assert.equal(stripCssComments('no comments /*x*/'.replace('/*x*/', '')), 'no comments ');
  // Slash-star inside a quoted string is still a string, not a comment:
  // the whole input contains a comment marker, so this exercises the full
  // scan and must stay verbatim.
  const quoted = '.a{content:"a\\"/*kept*/b"}';
  assert.equal(stripCssComments(quoted), quoted);
});

test('m43 stripCssComments keeps historical scan semantics on commented input', () => {
  assert.equal(stripCssComments('margin: 0/*c*/0;'), 'margin: 0 0;');
  assert.equal(stripCssComments('.a/*c*/.b{width:1px}'), '.a .b{width:1px}');
  assert.equal(stripCssComments('.a{width:1px}/* mid */.b{height:2px}'), '.a{width:1px}.b{height:2px}');
  assert.equal(stripCssComments('/*lead*/.a{color:red}/*tail*/'), '.a{color:red}');
  assert.equal(stripCssComments('.a{color:red} /* never closed .b{color:blue}'), '.a{color:red} ');
  assert.equal(stripCssComments('x/* multi\nline\n*/y{}'), 'x y{}');
  // Bare url(...) payloads stay literal even when they contain the marker.
  const url = '.a{background:url(data:image/png;base64,iVBORw0KG*/9)} .b{color:blue}';
  assert.equal(stripCssComments(url), url);
  assert.equal(stripCssComments('.a{background:url(x/*k*/y)}'), '.a{background:url(x/*k*/y)}');
  // An identifier ending in "url" does not open a bare-url token.
  assert.equal(
    stripCssComments('.a{--myurl/*c*/: url(x/*k*/y)}'),
    '.a{--myurl: url(x/*k*/y)}',
  );
  // Escape directly before the marker keeps the marker literal.
  assert.equal(
    stripCssComments(String.raw`.a{width:1\/*c*/2px}`),
    String.raw`.a{width:1\/*c*/2px}`,
  );
});

// ---------------------------------------------------------------------------
// 2. background-geometry canonical memo: parity + fresh records
// ---------------------------------------------------------------------------

test('m43 background entry parsers return fresh records per call (memo poisons nothing)', () => {
  const p1 = parseBackgroundPositionEntry('10px 20px');
  p1.x.length.value = 999;
  p1.x.length.unit = 'bogus';
  const p2 = parseBackgroundPositionEntry('10px 20px');
  assert.notEqual(p1, p2);
  assert.notEqual(p1.x, p2.x);
  assert.notEqual(p1.x.length, p2.x.length);
  assert.deepEqual(p2.x.length, { value: 10, unit: 'px' });
  assert.deepEqual(p2.y.length, { value: 20, unit: 'px' });

  const s1 = parseBackgroundSizeEntry('10px 20px');
  s1.width.value = 999;
  const s2 = parseBackgroundSizeEntry('10px 20px');
  assert.notEqual(s1, s2);
  assert.notEqual(s1.width, s2.width);
  assert.deepEqual(s2.width, { value: 10, unit: 'px' });

  const t1 = parsePositionToken('10px');
  t1.length.value = 999;
  assert.deepEqual(parsePositionToken('10px').length, { value: 10, unit: 'px' });

  // Default (invalid-entry) records are fresh too.
  const d1 = parseBackgroundPositionEntry('bogus');
  d1.x.length.value = 777;
  assert.equal(parseBackgroundPositionEntry('bogus').x.length.value, 0);
});

test('m43 background entry parsers keep canonical verdicts (incl. math gating)', () => {
  // Sizes: cover/contain/auto/negative/unknown-unit/percent/calc coverage.
  assert.deepEqual(parseBackgroundSizeEntry('cover'), { kind: 'cover' });
  assert.deepEqual(parseBackgroundSizeEntry('COVER'), { kind: 'cover' });
  assert.deepEqual(parseBackgroundSizeEntry('auto'), { kind: 'length', width: null, height: null });
  assert.deepEqual(parseBackgroundSizeEntry('100px 50%'), {
    kind: 'length',
    width: { value: 100, unit: 'px' },
    height: { value: 50, unit: '%' },
  });
  assert.deepEqual(parseBackgroundSizeEntry('-5px'), { kind: 'length', width: null, height: null });
  assert.deepEqual(parseBackgroundSizeEntry('10pt'), { kind: 'length', width: null, height: null });
  assert.deepEqual(parseBackgroundSizeEntry('10px, 20px'), { kind: 'length', width: null, height: null });
  assert.deepEqual(parseBackgroundSizeEntry('calc(100% - 10px)'), {
    kind: 'length',
    width: { value: 0, unit: 'calc', expression: 'calc(100% - 10px)' },
    height: null,
  });
  assert.deepEqual(parseBackgroundSizeEntry('calc(1px + )'), { kind: 'length', width: null, height: null });
  assert.deepEqual(parseBackgroundSizeEntry('calc(env(junk) + 1px)'), { kind: 'length', width: null, height: null });
  assert.deepEqual(parseBackgroundSizeEntry('calc(10px * 2)'), {
    kind: 'length',
    width: { value: 0, unit: 'calc', expression: 'calc(10px * 2)' },
    height: null,
  });

  // Positions: keyword swap, offsets, invalid fallbacks, math gating.
  assert.deepEqual(parseBackgroundPositionEntry('center'), {
    x: { type: 'keyword', keyword: 'center', offset: null },
    y: { type: 'keyword', keyword: 'center', offset: null },
  });
  assert.deepEqual(parseBackgroundPositionEntry('bottom right'), {
    x: { type: 'keyword', keyword: 'right', offset: null },
    y: { type: 'keyword', keyword: 'bottom', offset: null },
  });
  assert.deepEqual(parseBackgroundPositionEntry('right 5px bottom 6px').x.offset, { value: 5, unit: 'px' });
  assert.deepEqual(parseBackgroundPositionEntry('top 10px'), {
    x: { type: 'length', length: { value: 0, unit: '%' } },
    y: { type: 'length', length: { value: 0, unit: '%' } },
  });
  assert.deepEqual(parseBackgroundPositionEntry('calc(env(junk) + 1px) 10px'), {
    x: { type: 'length', length: { value: 0, unit: '%' } },
    y: { type: 'length', length: { value: 0, unit: '%' } },
  });
  assert.deepEqual(parseBackgroundPositionEntry('calc(10px * 2) 10px').x.length, {
    value: 0, unit: 'calc', expression: 'calc(10px * 2)',
  });
  assert.equal(parsePositionToken('auto'), null);
  assert.equal(parsePositionToken('calc(env(junk) + 1px)'), null);
  assert.deepEqual(parsePositionToken('calc(10px * 2)'), {
    type: 'length', length: { value: 0, unit: 'calc', expression: 'calc(10px * 2)' },
  });
  assert.deepEqual(parsePositionToken('  right  '), { type: 'keyword', keyword: 'right', offset: null });

  // Non-string inputs degrade exactly as before.
  assert.deepEqual(parseBackgroundSizeEntry(null), { kind: 'length', width: null, height: null });
  assert.deepEqual(parseBackgroundPositionEntry(42).x.length, { value: 0, unit: '%' });
  assert.equal(parsePositionToken(null), null);
});

test('m43 resolveBackgroundGeometry shares cycled entries but isolates calls', () => {
  const effective = new Map([['background-size', '10px']]);
  const first = resolveBackgroundGeometry(effective, { layerCount: 2, viewport: VIEWPORT });
  const second = resolveBackgroundGeometry(effective, { layerCount: 2, viewport: VIEWPORT });
  // Within one call, CSS list cycling shares the parsed entry object
  // (historical behavior, pinned here so the memo cannot silently change
  // it into per-layer clones or vice versa).
  assert.equal(first.layers[0].size, first.layers[1].size);
  // Across calls, records are independent: mutating one call's result
  // never leaks into another call's geometry.
  assert.notEqual(first.layers[0].size, second.layers[0].size);
  first.layers[0].size.width.value = 12345;
  assert.equal(second.layers[0].size.width.value, 10);
  // Clip/origin keyword sets are unchanged (text allowed for clip only).
  const clipGeo = resolveBackgroundGeometry(
    new Map([['background-clip', 'text'], ['background-origin', 'text']]),
    { layerCount: 1, viewport: VIEWPORT },
  );
  assert.equal(clipGeo.layers[0].clip, 'text');
  assert.equal(clipGeo.layers[0].origin, null);
});

// ---------------------------------------------------------------------------
// 3. backgroundGeometryForNode: single root-font-size read
// ---------------------------------------------------------------------------

function entryWith(fields = {}) {
  return {
    fontSize: 20,
    rootFontSizeForChildren: 24,
    effective: new Map([['background-size', '10px 20px']]),
    ...fields,
  };
}

function resolverWith(entry, { rootValue = 99, throwOnRoot = false } = {}) {
  const state = { calls: 0, lastArgs: null };
  const resolver = {
    _lookupSideEntry: () => entry,
    getRootFontSize: (...args) => {
      state.calls += 1;
      state.lastArgs = args;
      if (throwOnRoot) throw new Error('boom');
      return rootValue;
    },
  };
  return { resolver, state };
}

test('m43 backgroundGeometryForNode skips the resolver read when the entry carries both sizes', () => {
  const { resolver, state } = resolverWith(entryWith(), { rootValue: 99 });
  const geometry = backgroundGeometryForNode(resolver, {}, undefined, { layerCount: 1, viewport: VIEWPORT });
  assert.ok(geometry);
  assert.equal(state.calls, 0, 'entry fontSize + rootFontSizeForChildren make the resolver read unnecessary');
});

test('m43 backgroundGeometryForNode reads the root font size once for both slots', () => {
  // Neither field on the entry: one read serves fontSize AND rootFontSize
  // (previously two reads returned the same value).
  const { resolver, state } = resolverWith(
    entryWith({ fontSize: undefined, rootFontSizeForChildren: undefined }),
    { rootValue: 44 },
  );
  const geometry = backgroundGeometryForNode(resolver, {}, undefined, { layerCount: 1, viewport: VIEWPORT });
  assert.ok(geometry);
  assert.equal(state.calls, 1);
  // The pseudo path keeps the historical argument shape (node + viewport
  // options, no pseudo element) and still reads exactly once.
  const pseudo = resolverWith(
    entryWith({ fontSize: undefined, rootFontSizeForChildren: undefined }),
    { rootValue: 55 },
  );
  backgroundGeometryForNode(pseudo.resolver, {}, '::before', { layerCount: 1, viewport: { width: 5, height: 5 } });
  assert.equal(pseudo.state.calls, 1);
  assert.equal(pseudo.state.lastArgs.length, 2);
  assert.deepEqual(pseudo.state.lastArgs[1], { viewport: { width: 5, height: 5 } });
});

test('m43 backgroundGeometryForNode keeps the fontSize fallback when only it is missing', () => {
  const { resolver, state } = resolverWith(entryWith({ fontSize: null }), { rootValue: 33 });
  const geometry = backgroundGeometryForNode(resolver, {}, undefined, { layerCount: 1, viewport: VIEWPORT });
  assert.ok(geometry);
  assert.equal(state.calls, 1, 'missing entry fontSize still falls back to one resolver read');
});

// Base (pre-M43) oracle for resolved geometry VALUES: fontSize slot falls
// back to one getRootFontSize read when unusable; rootFontSize slot always
// comes from getRootFontSize. Implemented by calling the actual
// resolveBackgroundGeometry with the base-derived slots.
function baseDerivedGeometry(overrideResolverValue, { fontSizeField, rootField }) {
  const fontSize = fontSizeField === null ? overrideResolverValue : fontSizeField;
  return resolveBackgroundGeometry(
    new Map([['background-size', '10px'], ['padding', '1rem 1em']]),
    { layerCount: 1, fontSize, rootFontSize: overrideResolverValue, viewport: VIEWPORT },
  );
}

test('m43 backgroundGeometryForNode resolved values match base across rootFontSizeForChildren types', () => {
  const resolverValue = 99;
  const cases = [
    // [fontSize field, rootFontSizeForChildren field, expected resolver calls]
    // Numeric fields: finite-number rootFontSizeForChildren is preferred
    // (stock entry shape) — value 24, zero calls; base would have read the
    // resolver (99), but the stock resolver returns the entry field itself,
    // so the faithful "resolver returns entry field" case is pinned below.
    { fontSize: 18, root: 24, calls: 0, baseRoot: 24 },
    // String-typed root field must NOT be preferred (P2-1): resolver wins.
    { fontSize: 18, root: '22', calls: 1, baseRoot: resolverValue },
    { fontSize: null, root: '22', calls: 1, baseRoot: resolverValue },
    // Missing root field: single read serves both slots (base did two reads
    // of the same value).
    { fontSize: 18, root: undefined, calls: 1, baseRoot: resolverValue },
    { fontSize: null, root: undefined, calls: 1, baseRoot: resolverValue },
    // Non-finite / non-number root fields degrade to the resolver read.
    { fontSize: 18, root: Number.NaN, calls: 1, baseRoot: resolverValue },
    { fontSize: 18, root: null, calls: 1, baseRoot: resolverValue },
  ];
  for (const [index, kase] of cases.entries()) {
    const entry = {
      fontSize: kase.fontSize,
      rootFontSizeForChildren: kase.root,
      effective: new Map([['background-size', '10px'], ['padding', '1rem 1em']]),
    };
    const { resolver, state } = resolverWith(entry, { rootValue: resolverValue });
    const geometry = backgroundGeometryForNode(resolver, {}, undefined, { layerCount: 1, viewport: VIEWPORT });
    const expected = baseDerivedGeometry(kase.baseRoot, {
      fontSizeField: kase.fontSize === null ? null : kase.fontSize,
      rootField: kase.root,
    });
    assert.deepEqual(geometry, expected, `case ${index} (fontSize=${kase.fontSize}, root=${JSON.stringify(kase.root)})`);
    assert.equal(state.calls, kase.calls, `case ${index} resolver call count`);
    // Pin the resolved rem/em insets explicitly, not just deep-equal:
    // padding 1rem -> rootFontSize, 1em -> fontSize slot.
    assert.equal(geometry.paddingInsets.top, kase.baseRoot, `case ${index} padding top (rem)`);
    assert.equal(
      geometry.paddingInsets.right,
      kase.fontSize === null ? resolverValue : kase.fontSize,
      `case ${index} padding right (em)`,
    );
  }
  // String-typed fontSize with a numeric root field: base coerced fontSize
  // via finiteNumber ('18' -> 18) and the finite-number root field still
  // skips the resolver read — values unchanged.
  const stringFont = {
    fontSize: '18',
    rootFontSizeForChildren: 24,
    effective: new Map([['background-size', '10px'], ['padding', '1rem 1em']]),
  };
  const strRead = resolverWith(stringFont, { rootValue: resolverValue });
  const strGeo = backgroundGeometryForNode(strRead.resolver, {}, undefined, { layerCount: 1, viewport: VIEWPORT });
  assert.deepEqual(strGeo, resolveBackgroundGeometry(
    stringFont.effective,
    { layerCount: 1, fontSize: 18, rootFontSize: 24, viewport: VIEWPORT },
  ));
  assert.equal(strRead.state.calls, 0);
  // Stock-resolver equivalence: when the resolver returns the entry field
  // (its actual behavior for resolved entries), numeric and string fields
  // both resolve through the resolver path to the same numbers the base
  // produced — string '22' coerces to 22 via the resolver's own return.
  const stock = {
    fontSize: 18,
    rootFontSizeForChildren: '22',
    effective: new Map([['background-size', '10px'], ['padding', '1rem 1em']]),
  };
  const stockRead = resolverWith(stock, { rootValue: 22 });
  const stockGeo = backgroundGeometryForNode(stockRead.resolver, {}, undefined, { layerCount: 1, viewport: VIEWPORT });
  assert.equal(stockGeo.paddingInsets.top, 22);
  assert.equal(stockRead.state.calls, 1, 'string root field still consults the resolver');
});

test('m43 backgroundGeometryForNode uses defaults without a resolver read path and fails closed on resolver/entry faults', () => {
  // No getRootFontSize at all + no entry fields: documented 16px defaults.
  const bare = { _lookupSideEntry: () => entryWith({ fontSize: undefined, rootFontSizeForChildren: undefined }) };
  assert.ok(backgroundGeometryForNode(bare, {}, undefined, { layerCount: 1, viewport: VIEWPORT }));
  // A throwing resolver read fails closed with BackgroundGeometryError + cause.
  const throwing = resolverWith(
    entryWith({ fontSize: undefined, rootFontSizeForChildren: undefined }),
    { throwOnRoot: true },
  );
  assert.throws(
    () => backgroundGeometryForNode(throwing.resolver, {}, undefined, { layerCount: 1, viewport: VIEWPORT }),
    (err) => err && err.name === 'BackgroundGeometryError' && err.code === 'AIR_ASSEMBLY_BG_GEOMETRY_FAILED'
      && err.cause instanceof Error && err.cause.message === 'boom',
  );
  assert.equal(throwing.state.calls, 1);
  // Throwing entry getters fail closed before any resolver read.
  const evil = {};
  Object.defineProperty(evil, 'fontSize', { get() { throw new Error('x'); } });
  Object.defineProperty(evil, 'rootFontSizeForChildren', { get() { throw new Error('y'); } });
  evil.effective = new Map([['background-size', '10px']]);
  const evilRead = resolverWith(evil, { rootValue: 66 });
  assert.throws(
    () => backgroundGeometryForNode(evilRead.resolver, {}, undefined, { layerCount: 1, viewport: VIEWPORT }),
    (err) => err && err.name === 'BackgroundGeometryError' && err.code === 'AIR_ASSEMBLY_BG_GEOMETRY_FAILED'
      && err.cause instanceof Error && err.cause.message === 'x',
  );
  assert.equal(evilRead.state.calls, 0);
});

// ---------------------------------------------------------------------------
// 4. canonicalTrackUnit membership fast path
// ---------------------------------------------------------------------------

test('m43 serializeGridTrack keeps canonical-track-unit verdicts', () => {
  for (const unit of ['px', '%', 'em', 'rem', 'vw', 'vh', 'ch', 'PX', 'Px']) {
    assert.equal(
      serializeGridTrack({ type: 'length', value: 10, unit }),
      `10${unit.toLowerCase()}`,
      `unit ${unit} must serialize`,
    );
  }
  for (const unit of ['pt', 'auto', 'none', '', ' px', 'px ', 's', 'fr']) {
    assert.equal(
      serializeGridTrack({ type: 'length', value: 10, unit }),
      'auto',
      `unit ${JSON.stringify(unit)} must degrade to auto`,
    );
  }
});
