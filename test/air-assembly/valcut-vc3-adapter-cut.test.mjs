// M162 VC3: `background-geometry.mjs` and `layout-options.mjs` are cut off
// the retired JS value parser (ADR-030/033). Coverage:
//   1. Source hygiene: every import specifier stays inside the exact positive
//      leaf allowlist per module; zero `node:` imports; LF line endings; the
//      named export surface is unchanged.
//   2. Bound real dist kernel: background-geometry entry parsers,
//      geometry/tile helpers, conic params (incl. var() stop tokens through
//      Map / plain object / lookup function carriers) produce the CSS-derived
//      literal values, and layout-options statics (`isShorthand`,
//      `shorthandLonghands`, `parseTextOverflow`, keyword tables) plus adapter
//      `evaluateCalc` / `expandShorthand` / `resolveVars` paths agree with the
//      expected literals computed independently from the CSS spec.
//   3. Fail-closed: with no provider bound (or a provider returning null)
//      every value-parsing path throws a typed `ValueCoreAdapterError` with
//      reason `adapter-unbound` / `value-core-adapter-unbound` — never a JS
//      fallback result.
//   4. Pseudo routing: synthetic air-layout pseudo nodes (`{ pseudoOf, pseudo }`)
//      reach resolver accessors via the origin element + normalized pseudo
//      name instead of the synthetic node itself, while kernel faults still
//      propagate (CSB2 fail-closed).
//   5. Math-length decomposition: `getMathLengthDecomps` propagates typed
//      `ValueCoreAdapterError` (unbound provider and `air_style_value_evaluate_calc`
//      kernel trap) instead of swallowing it into `undefined`.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as backgroundGeometry from '../../src/air-assembly/background-geometry.mjs';
import * as layoutOptions from '../../src/air-assembly/layout-options.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const {
  applyBackgroundGeometryToPlan,
  applyKernelBackgroundGeometryToPlan,
  backgroundGeometryForNode,
  conicParamsForLayers,
  conicParamsFromBackgroundImage,
  conicProceduralParams,
  parseBackgroundPositionEntry,
  parseBackgroundRepeatEntry,
  parseBackgroundSizeEntry,
  parsePositionToken,
  resolveBackgroundGeometry,
  resolveBackgroundPositionPx,
  resolveBackgroundSizePx,
  resolveLayerImageGeometry,
  resolveLayerTileRects,
  MAX_BACKGROUND_TILES,
  KERNEL_BG_GEOMETRY_SOURCE,
} = backgroundGeometry;
const {
  adaptGridStyleRecord,
  buildLayoutCallContext,
  collectLayoutExtrasRow,
  createResolverLayoutHooks,
  encodeLayoutExtrasStream,
  serializeGridTrack,
  serializeGridTrackList,
} = layoutOptions;

const WASM_BYTES = readFileSync(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const WASM_EXPORTS = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {}).exports;

let adapter = null;
let priorProvider = null;
let priorInlineProvider = null;

before(() => {
  adapter = createValueCoreAdapter({ exports: WASM_EXPORTS, memory: WASM_EXPORTS.memory });
  priorProvider = getValueCoreAdapterProvider();
  priorInlineProvider = getInlineCoreAdapterProvider();
  setValueCoreAdapterProvider(() => adapter);
  setInlineCoreAdapterProvider(createInlineCoreAdapter({ exports: WASM_EXPORTS, memory: WASM_EXPORTS.memory }));
});

after(() => {
  setValueCoreAdapterProvider(priorProvider);
  setInlineCoreAdapterProvider(priorInlineProvider);
});

function withProvider(provider, run) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(provider);
  try {
    return run();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
}

const AREA = { w: 400, h: 200 };
const IMAGE = { w: 100, h: 40 };
const VIEWPORT = { width: 800, height: 600 };
const CTX = { fontSize: 20, rootFontSize: 10, viewport: VIEWPORT };

function assertUnbound(run, expectedOperation, label) {
  assert.throws(run, (error) => {
    assert.ok(
      error instanceof ValueCoreAdapterError,
      `${label}: expected ValueCoreAdapterError, got ${error && error.name}: ${error && error.message}`,
    );
    assert.equal(error.details.operation, expectedOperation, `${label}: operation`);
    // Both unbound shapes are fail-closed: the M162 helpers use
    // INVALID_OPTIONS/'adapter-unbound' (cheatsheet pattern); the pre-existing
    // parseLength/parseFontStyle helpers keep MISSING_EXPORTS.
    const modern = error.code === VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS
      && error.details.reason === 'adapter-unbound';
    const legacy = error.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS
      && error.details.reason === 'value-core-adapter-unbound';
    assert.ok(modern || legacy, `${label}: expected unbound adapter error, got ${error.code}/${error.details.reason}`);
    return true;
  }, label);
}

// ---------------------------------------------------------------------------
// 1. Source hygiene
// ---------------------------------------------------------------------------

const VC3_IMPORT_ALLOWLISTS = Object.freeze({
  '../../src/air-assembly/background-geometry.mjs': Object.freeze([
    '../air-contracts/style-side-tables-core.mjs',
    '../air-style/value-core-adapter.mjs',
    '../air-style/value-tokenize.mjs',
  ]),
  '../../src/air-assembly/layout-options.mjs': Object.freeze([
    '../air-contracts/side-records.mjs',
    '../air-contracts/style-contract.mjs',
    '../air-contracts/style-record-v2.mjs',
    '../air-contracts/style-side-tables-core.mjs',
    '../air-style/kernel-common.mjs',
    '../air-style/media-query.mjs',
    '../air-style/selector.mjs',
    '../air-style/table-style.mjs',
    '../air-style/value-core-adapter.mjs',
    './css-text.mjs',
    './errors.mjs',
    './pseudo-elements.mjs',
  ]),
});

const MODULE_IMPORT_SPECIFIER_RE = /\bfrom\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]/g;

function extractImportSpecifiers(source) {
  return [...source.matchAll(MODULE_IMPORT_SPECIFIER_RE)].map((match) => match[1] || match[2]);
}

function isAllowlistedSpecifier(specifier, allowlist) {
  return allowlist.includes(specifier);
}

test('M162 source hygiene: positive import allowlists, zero node: imports, LF endings', () => {
  for (const [rel, allowlist] of Object.entries(VC3_IMPORT_ALLOWLISTS)) {
    const source = readFileSync(new URL(rel, import.meta.url), 'utf8');
    const specifiers = extractImportSpecifiers(source);
    assert.ok(specifiers.length > 0, `${rel} has at least one import specifier`);
    for (const specifier of specifiers) {
      assert.equal(
        isAllowlistedSpecifier(specifier, allowlist),
        true,
        `${rel} import specifier must be on its positive allowlist (got ${specifier})`,
      );
    }
    assert.deepEqual(
      [...new Set(specifiers)].sort(),
      [...allowlist].sort(),
      `${rel} import specifier set equals its positive allowlist`,
    );
    assert.equal(
      isAllowlistedSpecifier('./evil-external-value-parser.mjs', allowlist),
      false,
      `${rel} allowlist predicate rejects a forged specifier outside the allowlist`,
    );
    assert.doesNotMatch(source, /from\s*['"]node:/, `${rel} must not import node: modules`);
    assert.doesNotMatch(source, /import\s*\(\s*['"]node:/, `${rel} must not dynamically import node: modules`);
    assert.doesNotMatch(source, /import\s+['"]node:/, `${rel} must not bare-import node: modules`);
    assert.equal(/\r/.test(source), false, `${rel} must use LF line endings`);
  }
});

test('M162 export surfaces are unchanged', () => {
  assert.deepEqual(Object.keys(backgroundGeometry).sort(), [
    'KERNEL_BG_GEOMETRY_SOURCE',
    'MAX_BACKGROUND_TILES',
    'applyBackgroundGeometryToPlan',
    'applyKernelBackgroundGeometryToPlan',
    'backgroundGeometryForNode',
    'conicParamsForLayers',
    'conicParamsFromBackgroundImage',
    'conicProceduralParams',
    'parseBackgroundPositionEntry',
    'parseBackgroundRepeatEntry',
    'parseBackgroundSizeEntry',
    'parsePositionToken',
    'resolveBackgroundGeometry',
    'resolveBackgroundPositionPx',
    'resolveBackgroundSizePx',
    'resolveLayerImageGeometry',
    'resolveLayerTileRects',
  ]);
  assert.equal(MAX_BACKGROUND_TILES, 1024);
  assert.equal(KERNEL_BG_GEOMETRY_SOURCE, 'kernel-bg-geometry');
  assert.equal(typeof layoutOptions.createResolverLayoutHooks, 'function');
  assert.equal(Object.keys(layoutOptions).length, 41);
});

// ---------------------------------------------------------------------------
// 2. Bound kernel: background-geometry literals (CSS-derived, not oracle-copied)
// ---------------------------------------------------------------------------

test('M162 bound: background-size entries resolve through the kernel', () => {
  assert.deepEqual(parseBackgroundSizeEntry('100px 50%'), {
    kind: 'length',
    width: { value: 100, unit: 'px' },
    height: { value: 50, unit: '%' },
  });
  // Single length sets width, height auto; negative lengths invalidate the
  // entry per CSS Backgrounds 3 §2.9 (bridge-enforced bound).
  assert.deepEqual(parseBackgroundSizeEntry('80px'), {
    kind: 'length',
    width: { value: 80, unit: 'px' },
    height: null,
  });
  assert.deepEqual(parseBackgroundSizeEntry('-5px'), { kind: 'length', width: null, height: null });
  assert.deepEqual(parseBackgroundSizeEntry('cover'), { kind: 'cover' });
  assert.deepEqual(parseBackgroundSizeEntry('CONTAIN'), { kind: 'contain' });
  assert.deepEqual(parseBackgroundSizeEntry('auto'), { kind: 'length', width: null, height: null });
  // Multi-layer comma lists are rejected by the single-entry bridge.
  assert.deepEqual(parseBackgroundSizeEntry('10px, 20px'), { kind: 'length', width: null, height: null });
  // Unknown units are rejected by the kernel grammar.
  assert.deepEqual(parseBackgroundSizeEntry('10pt'), { kind: 'length', width: null, height: null });
  // calc() stays symbolic.
  assert.deepEqual(parseBackgroundSizeEntry('calc(100% - 10px)'), {
    kind: 'length',
    width: { value: 0, unit: 'calc', expression: 'calc(100% - 10px)' },
    height: null,
  });
});

test('M162 bound: background-position entries and tokens resolve through the kernel', () => {
  // `right 10px bottom 20px` keeps keyword + offset per axis.
  assert.deepEqual(parseBackgroundPositionEntry('right 10px bottom 20px'), {
    x: { type: 'keyword', keyword: 'right', offset: { value: 10, unit: 'px' } },
    y: { type: 'keyword', keyword: 'bottom', offset: { value: 20, unit: 'px' } },
  });
  // A single token centers the other axis (CSS Backgrounds 3 §2.6).
  assert.deepEqual(parseBackgroundPositionEntry('10px'), {
    x: { type: 'length', length: { value: 10, unit: 'px' } },
    y: { type: 'keyword', keyword: 'center', offset: null },
  });
  // Invalid entries degrade to the 0% 0% default.
  assert.deepEqual(parseBackgroundPositionEntry('bogus'), {
    x: { type: 'length', length: { value: 0, unit: '%' } },
    y: { type: 'length', length: { value: 0, unit: '%' } },
  });
  assert.equal(parsePositionToken('25%').type, 'length');
  assert.deepEqual(parsePositionToken('25%').length, { value: 25, unit: '%' });
  assert.deepEqual(parsePositionToken('  right  '), { type: 'keyword', keyword: 'right', offset: null });
  assert.equal(parsePositionToken('auto'), null);
  assert.equal(parsePositionToken('left top'), null);
  // Repeat parsing is the in-module thin helper (no kernel parser exists).
  assert.deepEqual(parseBackgroundRepeatEntry('repeat-x'), { x: 'repeat', y: 'no-repeat' });
  assert.deepEqual(parseBackgroundRepeatEntry('space round'), { x: 'space', y: 'round' });
});

test('M162 bound: percentage position uses (area - image) * pct and em/rem/calc lengths resolve', () => {
  // (400 - 100) * 50% = 150; (200 - 40) * 50% = 80.
  assert.deepEqual(resolveBackgroundPositionPx('50% 50%', AREA, IMAGE), { x: 150, y: 80 });
  // right 10px bottom 20px: x = 400 - 100 - 10 = 290; y = 200 - 40 - 20 = 140.
  assert.deepEqual(resolveBackgroundPositionPx('right 10px bottom 20px', AREA, IMAGE), { x: 290, y: 140 });
  // 3em at 20px font-size = 60; 1.5rem at 10px root = 15.
  assert.deepEqual(resolveBackgroundPositionPx('3em 1.5rem', AREA, IMAGE, CTX), { x: 60, y: 15 });
  // calc(10px + 5%) against the 300px span = 10 + 15 = 25; center y = 80.
  assert.deepEqual(resolveBackgroundPositionPx('calc(10px + 5%) center', AREA, IMAGE), { x: 25, y: 80 });
  // Keyword-only axes: left=0, top=0, center=span/2.
  assert.deepEqual(resolveBackgroundPositionPx('center', AREA, IMAGE), { x: 150, y: 80 });
});

test('M162 bound: background-size px resolution (cover/contain/ratio/em-rem)', () => {
  // Wide natural 200x50 in a 400x200 area: cover scales by height (x4 ->
  // 800x200), contain by width (x2 -> 400x100).
  assert.deepEqual(resolveBackgroundSizePx('cover', AREA, { width: 200, height: 50 }), { w: 800, h: 200 });
  assert.deepEqual(resolveBackgroundSizePx('contain', AREA, { width: 200, height: 50 }), { w: 400, h: 100 });
  // 50% of 400 = 200 wide, auto height follows the 4:1 ratio -> 50.
  assert.deepEqual(resolveBackgroundSizePx('50% auto', AREA, { width: 200, height: 50 }), { w: 200, h: 50 });
  // 2em at 20px = 40; 1.5rem at 10px root = 15.
  assert.deepEqual(resolveBackgroundSizePx('2em 1.5rem', AREA, null, CTX), { w: 40, h: 15 });
  // Gradient-like layers have no intrinsic size: cover/contain fill the area.
  assert.deepEqual(resolveBackgroundSizePx('cover', AREA, null), { w: 400, h: 200 });
});

test('M162 bound: resolveBackgroundGeometry cycles lists and composes layer geometry/tiles', () => {
  const geometry = resolveBackgroundGeometry(new Map([
    ['background-size', '100px 50px, 50% 50%'],
    ['background-position', 'left top, right bottom'],
    ['background-repeat', 'no-repeat, repeat-x'],
  ]), { layerCount: 3, viewport: VIEWPORT });
  assert.ok(geometry, 'geometry resolves');
  assert.equal(geometry.layers.length, 3);
  assert.deepEqual(geometry.layers[0].size, { kind: 'length', width: { value: 100, unit: 'px' }, height: { value: 50, unit: 'px' } });
  assert.deepEqual(geometry.layers[1].position.x, { type: 'keyword', keyword: 'right', offset: null });
  assert.deepEqual(geometry.layers[1].repeat, { x: 'repeat', y: 'no-repeat' });
  // Layer 2 cycles back to entry 0 for size/position/repeat.
  assert.deepEqual(geometry.layers[2].size, geometry.layers[0].size);
  assert.equal(geometry.layers[2].origin, null);
  assert.equal(geometry.layers[2].clip, null);

  // resolveLayerImageGeometry: 100x50 image centered in 300x200 -> (100, 75).
  const single = resolveBackgroundGeometry(new Map([
    ['background-size', '100px 50px'],
    ['background-position', 'center'],
    ['background-repeat', 'no-repeat'],
  ]), { layerCount: 1, viewport: VIEWPORT });
  const composed = resolveLayerImageGeometry({ x: 0, y: 0, w: 300, h: 200 }, single.layers[0], single, null, { viewport: VIEWPORT });
  assert.deepEqual(composed.imageRect, { x: 100, y: 75, w: 100, h: 50 });
  assert.deepEqual(composed.repeat, { x: 'no-repeat', y: 'no-repeat' });

  // Tiles: 100x50 no-repeat centered in a 400x200 box -> one tile at (150, 75).
  const tiles = resolveLayerTileRects(
    { x: 0, y: 0, w: 400, h: 200 },
    single.layers[0],
    single,
    null,
    { viewport: VIEWPORT },
  );
  assert.deepEqual(tiles, [{ x: 150, y: 75, w: 100, h: 50 }]);
});

test('M162 bound: conic params resolve through the kernel (center position parse + var() stops)', () => {
  const gradient = {
    type: 'conic',
    angle: -90,
    descriptor: 'at 30% 70%',
    stops: [
      { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
      { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
    ],
  };
  const procedural = conicProceduralParams(gradient);
  assert.equal(procedural.kind, 'conic');
  assert.equal(procedural.angleDeg, 270, '-90deg normalizes to 270');
  assert.equal(procedural.fromAngleDeg, -90);
  assert.deepEqual(procedural.center, {
    x: { type: 'length', length: { value: 30, unit: '%' } },
    y: { type: 'length', length: { value: 70, unit: '%' } },
  });
  assert.deepEqual(procedural.stops.map((s) => s.offset), [0, 1]);
  assert.deepEqual(procedural.stops[0].color, [1, 0, 0, 1]);

  // Invalid center descriptor degrades to keyword center/center.
  assert.deepEqual(
    conicProceduralParams({ type: 'conic', descriptor: 'at bogus-bogus', stops: [] }).center,
    { x: { type: 'keyword', keyword: 'center' }, y: { type: 'keyword', keyword: 'center' } },
  );

  // var(--charge) stop tokens resolve through the adapter with a Map carrier,
  // a plain-object carrier and a lookup-function carrier alike.
  const text = 'conic-gradient(from -90deg, #4fb32d var(--charge, 0%), rgba(49, 64, 42, .14) 0)';
  const offsetsOf = (vars) => {
    const map = conicParamsFromBackgroundImage(text, vars);
    assert.equal(map.size, 1);
    return map.get(0).stops.map((s) => s.offset);
  };
  for (const [label, vars] of [
    ['Map', new Map([['--charge', '62%']])],
    ['object', { '--charge': '62%' }],
    ['function', (name) => (name === '--charge' ? '62%' : undefined)],
  ]) {
    const offsets = offsetsOf(vars);
    assert.ok(Math.abs(offsets[0] - 0.62) <= 1e-6, `${label}: first stop 62%`);
    assert.ok(Math.abs(offsets[1] - 0.62) <= 1e-6, `${label}: second stop clamped to 62%`);
  }
  // Empty carrier falls back to the inline 0% fallback for both stops.
  assert.deepEqual(offsetsOf(new Map()), [0, 0]);
  // Nested var() chains resolve through the materialized carrier.
  const nested = conicParamsFromBackgroundImage(
    'conic-gradient(from -90deg, red var(--a, 0%), blue 0)',
    { '--a': 'var(--b)', '--b': '40%' },
  );
  assert.ok(Math.abs(nested.get(0).stops[0].offset - 0.4) <= 1e-6);
  // A throwing carrier fails closed with typed BackgroundGeometryError carrying cause.
  let getterReads = 0;
  const throwingVars = {};
  Object.defineProperty(throwingVars, '--charge', {
    enumerable: true,
    get() {
      getterReads += 1;
      throw new Error('boom');
    },
  });
  assert.throws(
    () => conicParamsFromBackgroundImage(text, throwingVars),
    (err) => err.name === 'BackgroundGeometryError'
      && err.code === 'AIR_ASSEMBLY_BG_CONIC_FAILED'
      && err.cause instanceof Error
      && err.cause.message === 'boom',
  );
  assert.equal(getterReads, 1, 'throwing var getter is not retried or degraded to inline fallback');
  assert.throws(
    () => conicParamsFromBackgroundImage(text, () => { throw new Error('fn boom'); }),
    (err) => err.name === 'BackgroundGeometryError'
      && err.code === 'AIR_ASSEMBLY_BG_CONIC_FAILED'
      && err.cause instanceof Error
      && err.cause.message === 'fn boom',
  );
});

test('M162 bound: backgroundGeometryForNode reads the side entry through the kernel', () => {
  const effective = new Map([
    ['background-size', '10px 20px'],
    ['background-position', 'left top'],
    ['background-repeat', 'no-repeat'],
  ]);
  const resolver = {
    _lookupSideEntry: () => ({ effective, fontSize: 18, rootFontSizeForChildren: 16 }),
  };
  const geometry = backgroundGeometryForNode(resolver, {}, null, { layerCount: 1, viewport: VIEWPORT });
  assert.ok(geometry, 'geometry resolved');
  assert.deepEqual(geometry.layers[0].size, {
    kind: 'length',
    width: { value: 10, unit: 'px' },
    height: { value: 20, unit: 'px' },
  });
});

// ---------------------------------------------------------------------------
// 3. Bound kernel: layout-options statics + adapter paths
// ---------------------------------------------------------------------------

test('M162 bound: layout-options statics come from side-records/style-contract', () => {
  // Keyword membership tables: break-spaces is a white-space keyword, and
  // `anywhere` is an overflow-wrap keyword (style-contract source).
  const resolver = {
    _lookupSideEntry: () => ({
      effective: new Map([
        ['white-space', 'break-spaces'],
        ['overflow-wrap', 'anywhere'],
        ['word-break', 'break-all'],
        ['text-overflow', 'ellipsis'],
      ]),
    }),
  };
  const hooks = createResolverLayoutHooks(resolver, { viewport: VIEWPORT });
  const node = { nodeType: 1, tagName: 'DIV', parentNode: null, style: '' };
  const textStyle = hooks.getTextStyle(node, VIEWPORT);
  assert.equal(textStyle.whiteSpace, 'break-spaces');
  assert.equal(textStyle.overflowWrap, 'anywhere');
  assert.equal(textStyle.wordBreak, 'break-all');
  assert.equal(hooks.getTextOverflow(node, VIEWPORT), 'ellipsis');
});

test('M162 bound: layout-options grid track serialization uses adapter parseLength/evaluateCalc', () => {
  // Canonical units serialize verbatim; non-table units probe kernel parseLength.
  assert.equal(serializeGridTrack({ type: 'length', value: 4, unit: 'px' }), '4px');
  assert.equal(serializeGridTrack({ type: 'length', value: 4, unit: 'em' }), '4em');
  // `pt` is not a supported grid unit: the kernel probe rejects it -> auto.
  assert.equal(serializeGridTrack({ type: 'length', value: 4, unit: 'pt' }), 'auto');
  // calc() track evaluates through the bound kernel with the calc context.
  const calcTrack = { type: 'length', value: 0, unit: 'calc', expression: 'calc(10px + 5px)' };
  assert.equal(
    serializeGridTrack(calcTrack, { getCalcContext: () => ({ parentFontSize: 20, rootFontSize: 16, viewport: VIEWPORT }) }),
    '15px',
  );
  // A calc expression with % degrades to auto (no percent base at serialize time).
  assert.equal(
    serializeGridTrack({ type: 'length', value: 0, unit: 'calc', expression: 'calc(50% + 5px)' }, { getCalcContext: () => ({}) }),
    'auto',
  );
  const adapted = adaptGridStyleRecord({
    templateColumns: [{ type: 'length', value: 40, unit: 'px' }, { type: 'fr', value: 1 }],
    autoRows: [{ type: 'length', value: 2, unit: 'ch' }],
    columnGap: 6,
  });
  assert.equal(adapted.gridTemplateColumns, '40px 1fr');
  assert.equal(adapted.gridAutoRows, '2ch');
  assert.equal(adapted.columnGap, 6);
  assert.equal(serializeGridTrackList([{ type: 'auto' }, { type: 'min-content' }]), 'auto min-content');
});

function resolveTextStyle(rules) {
  const doc = buildDocumentFromHtml('<div class="t">x</div>');
  const resolver = createKernelTestHarness(rules);
  try {
    resolver.resolveTree(doc.documentElement, { viewport: VIEWPORT });
    const hooks = createResolverLayoutHooks(resolver, { viewport: VIEWPORT });
    const findClass = (node, cls) => {
      if (!node || typeof node !== 'object') return null;
      if ((node.getAttribute && node.getAttribute('class') || '').split(/\s+/).includes(cls)) return node;
      for (const child of Array.from(node.childNodes || [])) {
        const found = findClass(child, cls);
        if (found) return found;
      }
      return null;
    };
    return hooks.getTextStyle(findClass(doc.documentElement, 't'), VIEWPORT);
  } finally {
    resolver.dispose();
  }
}

test('M162 bound: getTextStyle expands own typography longhands + var() through the adapter', () => {
  // The kernel harness resolves typography longhands and custom-property
  // var() through the bound value-core adapter (resolveVars).
  const style = resolveTextStyle([{
    selector: '.t',
    declarations: [
      { prop: 'font-style', value: 'italic' },
      { prop: 'font-weight', value: 'bold' },
      { prop: 'font-size', value: '20px' },
      { prop: 'line-height', value: '1.5' },
      { prop: 'letter-spacing', value: 'var(--ls, 2px)' },
    ],
    media: null,
    order: 0,
  }]);
  assert.ok(style && typeof style === 'object', 'text style resolved');
  assert.equal(style.fontStyle, 'italic');
  assert.equal(style.fontWeight, 700, 'bold -> 700');
  assert.equal(style.fontSize, 20);
  assert.equal(style.lineHeightPx, 30, '1.5 x 20px');
  assert.equal(style.letterSpacing, 2, 'var(--ls, 2px) resolves to the 2px fallback through the kernel');
});

test('M162 bound: getTextStyle expands own font shorthand through the adapter', () => {
  const style = resolveTextStyle([{
    selector: '.t',
    declarations: [
      { prop: 'font', value: 'italic bold 20px/1.5 sans-serif' },
      { prop: 'letter-spacing', value: 'var(--ls, 2px)' },
    ],
    media: null,
    order: 0,
  }]);
  assert.ok(style && typeof style === 'object', 'text style resolved');
  assert.equal(style.fontStyle, 'italic');
  assert.equal(style.fontWeight, 700, 'bold -> 700');
  assert.equal(style.fontSize, 20);
  assert.equal(style.lineHeightPx, 30, '1.5 x 20px');
  assert.equal(style.letterSpacing, 2, 'var(--ls, 2px) resolves to the 2px fallback through the kernel');
});

// ---------------------------------------------------------------------------
// 4. Fail-closed: unbound adapter throws typed errors on every value path
// ---------------------------------------------------------------------------

test('M162 fail-closed: unbound provider throws adapter-unbound (background-geometry)', () => {
  for (const [label, provider] of [['null', null], ['null-fn', () => null]]) {
    withProvider(provider, () => {
      assertUnbound(() => parseBackgroundSizeEntry('cover'), 'parseBackgroundSize', `${label} sizeEntry`);
      assertUnbound(() => parseBackgroundPositionEntry('center'), 'parseBackgroundPosition', `${label} posEntry`);
      assertUnbound(() => parsePositionToken('10px'), 'parseBackgroundPosition', `${label} posToken`);
      assertUnbound(
        () => resolveBackgroundGeometry(new Map([['background-size', 'cover']]), { layerCount: 1 }),
        'parseBackgroundSize',
        `${label} geometry`,
      );
      assertUnbound(
        () => resolveBackgroundSizePx('50%', AREA, null),
        'parseBackgroundSize',
        `${label} sizePx`,
      );
      assertUnbound(
        () => resolveBackgroundPositionPx('50% 50%', AREA, IMAGE),
        'parseBackgroundPosition',
        `${label} posPx`,
      );
      assertUnbound(
        () => conicProceduralParams({ type: 'conic', descriptor: 'at 30% 70%', stops: [] }),
        'parseBackgroundPosition',
        `${label} conicProceduralParams`,
      );
      assertUnbound(
        () => conicParamsFromBackgroundImage('conic-gradient(red, blue)'),
        'resolveVars',
        `${label} conicParamsFromBackgroundImage`,
      );
      // Non-CSS inputs still short-circuit before the adapter (documented null).
      assert.equal(conicProceduralParams(null), null);
      assert.equal(conicParamsFromBackgroundImage(null).size, 0);
      assert.equal(conicParamsForLayers(null).size, 0);
    });
  }
});

test('M162 fail-closed: unbound provider throws (layout-options adapter paths)', () => {
  withProvider(null, () => {
    assertUnbound(
      () => serializeGridTrack({ type: 'length', value: 4, unit: 'pt' }),
      'parseLength',
      'grid track unit probe',
    );
    assertUnbound(
      () => serializeGridTrack({ type: 'length', value: 0, unit: 'calc', expression: 'calc(1px + 2px)' }, { getCalcContext: () => ({}) }),
      'evaluateCalc',
      'grid calc track',
    );
    // getMathLengthDecomps' evalExpr must not swallow the typed unbound
    // error into a silent `undefined` (regression: M162 round-1 review P1).
    const resolver = {
      _lookupSideEntry: () => ({ effective: new Map([['width', 'calc(1px + 2px)']]) }),
      getRootFontSize: () => 16,
      resolveNode: () => null,
    };
    const hooks = createResolverLayoutHooks(resolver, { viewport: VIEWPORT });
    const node = { nodeType: 1, tagName: 'DIV', parentNode: null, style: '' };
    assertUnbound(
      () => hooks.getMathLengthDecomps(node, VIEWPORT),
      'evaluateCalc',
      'math length decomp calc',
    );
  });
});

test('M162 fail-closed: kernel faults propagate (never swallowed into defaults)', () => {
  const trapExports = { ...WASM_EXPORTS };
  for (const name of Object.keys(WASM_EXPORTS)) {
    if (name === 'air_style_value_parse_background_position') {
      trapExports[name] = () => { throw new Error('injected kernel trap'); };
    }
  }
  const trapAdapter = createValueCoreAdapter({ exports: trapExports, memory: WASM_EXPORTS.memory });
  withProvider(trapAdapter, () => {
    assert.throws(
      () => parseBackgroundPositionEntry('center'),
      (error) => error instanceof ValueCoreAdapterError && error.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
      'kernel trap propagates as typed KERNEL_FAILURE',
    );
  });
});

test('M162 fail-closed: getMathLengthDecomps propagates kernel faults from evaluateCalc (never swallowed)', () => {
  let trapCalls = 0;
  const trapExports = { ...WASM_EXPORTS };
  for (const name of Object.keys(WASM_EXPORTS)) {
    if (name === 'air_style_value_evaluate_calc') {
      trapExports[name] = () => {
        trapCalls += 1;
        throw new Error('injected evaluate_calc trap');
      };
    }
  }
  const trapAdapter = createValueCoreAdapter({ exports: trapExports, memory: WASM_EXPORTS.memory });
  const resolver = {
    _lookupSideEntry: () => ({ effective: new Map([['width', 'calc(1px + 2px)']]) }),
    getRootFontSize: () => 16,
    resolveNode: () => null,
  };
  const hooks = createResolverLayoutHooks(resolver, { viewport: VIEWPORT });
  const node = { nodeType: 1, tagName: 'DIV', parentNode: null, style: '' };
  withProvider(trapAdapter, () => {
    assert.throws(
      () => hooks.getMathLengthDecomps(node, VIEWPORT),
      (error) => error instanceof ValueCoreAdapterError
        && error.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
        && error.details.operation === 'evaluateCalc',
      'math-length kernel trap propagates as typed KERNEL_FAILURE instead of undefined',
    );
    assert.equal(trapCalls, 1, 'the kernel trap was entered exactly once and its failure propagated');
  });
});

// ---------------------------------------------------------------------------
// 5. Pseudo routing: synthetic layout pseudo nodes reach resolver accessors
//    through the origin element + normalized pseudo name
// ---------------------------------------------------------------------------

test('M162 pseudo routing: callResolverAccessor routes synthetic pseudo nodes to the origin element', () => {
  const calls = [];
  const origin = { nodeType: 1, tagName: 'DIV', parentNode: null, style: '' };
  const synthetic = { nodeType: 1, tag: '::before', pseudoOf: origin, pseudo: '::before' };
  const resolver = {
    resolvePseudo(node, pseudo, options) {
      calls.push(['resolvePseudo', node, pseudo, options]);
    },
    getVerticalAlign(node, pseudoOrOptions) {
      calls.push(['getVerticalAlign', node, pseudoOrOptions]);
      return 'middle';
    },
    _lookupSideEntry: () => ({ effective: new Map() }),
  };
  const hooks = createResolverLayoutHooks(resolver, { viewport: VIEWPORT });
  assert.equal(hooks.getVerticalAlign(synthetic, VIEWPORT), 'middle');

  const resolveCall = calls.find((c) => c[0] === 'resolvePseudo');
  assert.ok(resolveCall, 'resolvePseudo is consulted before the accessor');
  assert.equal(resolveCall[1], origin, 'pseudo resolved on the origin element');
  assert.equal(resolveCall[2], '::before', 'normalized pseudo name forwarded');
  assert.deepEqual(resolveCall[3], { viewport: VIEWPORT });

  const accessorCall = calls.find((c) => c[0] === 'getVerticalAlign');
  assert.equal(accessorCall[1], origin, 'accessor receives the origin element, not the synthetic node');
  assert.equal(accessorCall[2], '::before', 'accessor receives the normalized pseudo name');
  assert.ok(!calls.some((c) => c[1] === synthetic), 'the synthetic node is never forwarded to the resolver');
});

test('M162 pseudo routing: kernel faults from pseudo routing still propagate (CSB2 fail-closed)', () => {
  const origin = { nodeType: 1, tagName: 'DIV', parentNode: null, style: '' };
  const synthetic = { nodeType: 1, tag: '::after', pseudoOf: origin, pseudo: '::after' };
  const kernelError = Object.assign(new Error('disposed'), { code: 'STYLE_KERNEL_RESOLVER_DISPOSED' });
  const resolver = {
    resolvePseudo() {
      throw kernelError;
    },
    getVerticalAlign() {
      return 'top';
    },
    _lookupSideEntry: () => ({ effective: new Map() }),
  };
  const hooks = createResolverLayoutHooks(resolver, { viewport: VIEWPORT });
  assert.throws(
    () => hooks.getVerticalAlign(synthetic, VIEWPORT),
    (error) => error === kernelError,
    'typed kernel error from resolvePseudo propagates instead of being swallowed',
  );
});

// ---------------------------------------------------------------------------
// 6. Plan application stays functional with the adapter-bound geometry
// ---------------------------------------------------------------------------

test('M162 bound: applyBackgroundGeometryToPlan retiles a gradient layer through adapter geometry', () => {
  const geometry = resolveBackgroundGeometry(new Map([
    ['background-size', '100px 50px'],
    ['background-position', 'center'],
    ['background-repeat', 'no-repeat'],
  ]), { layerCount: 1, viewport: VIEWPORT });
  const plan = {
    items: [{
      kind: 2,
      role: 'gradient',
      nodeId: 1,
      rect: [0, 0, 400, 200],
      texOrAtlasPage: 0,
      gradient: { kind: 'linear', angle: 0, stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }] },
    }],
    boxes: [],
    images: [],
    textRuns: [],
    backgroundLayers: [{
      nodeId: 1,
      layerCount: 1,
      layers: [{ index: 0, type: 'gradient', paint: 'single', itemIndex: 0, itemCount: 1 }],
    }],
    itemCount: 1,
    texturePages: [0],
  };
  const infoByKey = new Map([['1|', { geometry, conic: new Map(), fontSize: 16, rootFontSize: 16, viewport: VIEWPORT }]]);
  const result = applyBackgroundGeometryToPlan(plan, infoByKey, {});
  assert.equal(result.changed, true);
  assert.equal(result.plan.items.length, 1);
  assert.deepEqual(result.plan.items[0].rect, [150, 75, 100, 50], 'tile rect centered at (150, 75)');
  assert.equal(result.plan.backgroundLayers[0].layers[0].paint, 'tiles');
  // Kernel bg-geometry consumer is untouched by this mission (no rows -> no-op).
  const kernelResult = applyKernelBackgroundGeometryToPlan(plan, { infoByKey });
  assert.equal(kernelResult.applied, false);
});

test('M162 bound: layout-options extras rows stay encodable with the adapter bound', () => {
  const resolver = {
    _lookupSideEntry: () => ({
      effective: new Map([['font-style', 'italic'], ['text-overflow', 'ellipsis']]),
      fontSize: 18,
      rawCustom: new Map(),
    }),
    resolveNode: () => null,
    getRootFontSize: () => 20,
  };
  const hooks = createResolverLayoutHooks(resolver, { viewport: VIEWPORT });
  const node = { nodeType: 1, tagName: 'DIV', parentNode: null, style: '' };
  const row = collectLayoutExtrasRow(node, hooks, VIEWPORT);
  assert.ok(row && typeof row === 'object');
  const words = encodeLayoutExtrasStream([row]);
  assert.ok(words instanceof Uint32Array && words.length > 0);
  // buildLayoutCallContext forwards the resolver-backed text style hook.
  const ctx = buildLayoutCallContext({ viewport: VIEWPORT }, hooks);
  const style = ctx.getTextStyle(node);
  assert.equal(style && style.fontStyle, 'italic');
});
