// M142 VALABI: 24 value-kernel C ABI exports and adapter methods on the
// committed dist artifact. Every adapter method is exercised with at least
// one CSS-spec literal plus boundary/negative cases; the instance surface is
// pinned at 322 exports / 321 functions / 0 globals / 0 imports and all four
// production export tables are cross-checked against the real wasm exports.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createValueCoreAdapter,
  VALUE_CORE_ADAPTER_ERROR,
  VALUE_CORE_REQUIRED_EXPORTS,
  ValueCoreAdapterError,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  CORE_FUNCTION_EXPORTS_V5,
  CORE_FUNCTION_EXPORT_COUNT_V5,
  CORE_NAMESPACE_EXPORTS_V5,
  CORE_REQUIRED_EXPORTS_V5,
  CORE_STYLE_EXPORTS_V5,
} from '../../src/air-kernel-core/core-loader.mjs';
import { AUDIT_CORE_V5_ADDITIVE_EXPORTS } from '../../src/platform/wx/wx-wasm-loader.mjs';
import { AUDIT_WASM_FINAL_FORM_CORE_PROFILES } from '../../tools/wx-package-gate/package-gate.mjs';
import { EXPECTED_EXPORTS_V5, EXPECTED_EXPORT_COUNT_V5, ABI_PROFILES } from '../../tools/air-core-gate/core-gate.mjs';

const WASM_BYTES = readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const MODULE = new WebAssembly.Module(WASM_BYTES);
const INSTANCE = new WebAssembly.Instance(MODULE, {});
const ex = INSTANCE.exports;

const VALABI_METHODS = Object.freeze([
  'evaluateCalc', 'resolveLength', 'resolveVars', 'expandShorthand',
  'decomposeAffinePercentCalc', 'parseBackgroundImageLayers', 'parseKeyframes',
  'resolveClipPath', 'serializeAnimationShorthand', 'serializeTransitionShorthand',
  'evaluateTimingFunction', 'sampleAnimationProgress', 'isValidMixBlendMode',
  'isValidIsolation', 'isValidTextDecoration', 'normalizeGridLine',
  'parseAlignmentKeyword', 'parseAnimationLonghands', 'parseTransitionLonghands',
  'parseFlexBasis', 'parseFontVariantNumeric', 'parseCssContent',
  'parseGridAutoFlow', 'parseGridTrackList',
]);

const VALABI_EXPORTS = Object.freeze([
  'air_style_value_evaluate_calc',
  'air_style_value_resolve_length',
  'air_style_value_resolve_vars',
  'air_style_value_expand_shorthand',
  'air_style_value_decompose_affine_percent_calc',
  'air_style_value_parse_background_image_layers',
  'air_style_value_parse_keyframes',
  'air_style_value_resolve_clip_path',
  'air_style_value_serialize_animation_shorthand',
  'air_style_value_serialize_transition_shorthand',
  'air_style_value_evaluate_timing_function',
  'air_style_value_sample_animation_progress',
  'air_style_value_is_valid_mix_blend_mode',
  'air_style_value_is_valid_isolation',
  'air_style_value_is_valid_text_decoration',
  'air_style_value_normalize_grid_line',
  'air_style_value_parse_alignment_keyword',
  'air_style_value_parse_animation_longhands',
  'air_style_value_parse_transition_longhands',
  'air_style_value_parse_flex_basis',
  'air_style_value_parse_font_variant_numeric',
  'air_style_value_parse_css_content',
  'air_style_value_parse_grid_auto_flow',
  'air_style_value_parse_grid_track_list',
]);

function assertSameSet(actual, expected, label) {
  const a = new Set(actual);
  const b = new Set(expected);
  assert.deepEqual([...b].filter((n) => !a.has(n)), [], `${label}: missing`);
  assert.deepEqual([...a].filter((n) => !b.has(n)), [], `${label}: extra`);
  assert.equal(a.size, actual.length, `${label}: duplicate entries`);
}

function assertClose(actual, expected, epsilon = 1e-6) {
  assert.equal(typeof actual, 'number', 'value must be a number');
  assert.ok(Math.abs(actual - expected) <= epsilon, `expected ${actual} ~= ${expected}`);
}

const adapter = createValueCoreAdapter({ exports: ex, memory: ex.memory });

test('M142 dist instance surface: 325 exports / 324 functions / 0 globals / 0 imports / caps 0x7ffffffe', () => {
  const moduleExports = WebAssembly.Module.exports(MODULE);
  const allNames = moduleExports.map((entry) => entry.name);
  const fnNames = moduleExports.filter((entry) => entry.kind === 'function').map((entry) => entry.name);
  const globalNames = moduleExports.filter((entry) => entry.kind === 'global').map((entry) => entry.name);
  const styleNames = fnNames.filter((name) => name.startsWith('air_style_'));

  assert.equal(WebAssembly.Module.imports(MODULE).length, 0);
  assert.equal(allNames.length, 325);
  assert.equal(fnNames.length, 324);
  assert.equal(styleNames.length, 104);
  assert.deepEqual(globalNames, []);
  assert.equal(ex.__data_end, undefined);
  assert.equal(ex.__heap_base, undefined);
  assert.equal(ex.air_core_abi_version(), 5);
  assert.equal(ex.air_core_capabilities() >>> 0, 0x7ffffffe);

  // Layout / render / anim namespaces keep their pinned sizes.
  assert.equal(CORE_NAMESPACE_EXPORTS_V5.layout.length, 54);
  assert.equal(CORE_NAMESPACE_EXPORTS_V5.render.length, 101);
  assert.equal(CORE_NAMESPACE_EXPORTS_V5.anim.length, 12);

  // Production export tables equal the real wasm export-name set.
  assertSameSet(CORE_FUNCTION_EXPORTS_V5, fnNames, 'core-loader CORE_FUNCTION_EXPORTS_V5');
  assertSameSet(CORE_STYLE_EXPORTS_V5, styleNames, 'core-loader CORE_STYLE_EXPORTS_V5');
  assertSameSet(CORE_REQUIRED_EXPORTS_V5, allNames, 'core-loader CORE_REQUIRED_EXPORTS_V5');
  assert.equal(CORE_FUNCTION_EXPORT_COUNT_V5, 324);
  assert.equal(CORE_FUNCTION_EXPORTS_V5.length, 324);

  const pkg = AUDIT_WASM_FINAL_FORM_CORE_PROFILES[5];
  assertSameSet(pkg.allNames, allNames, 'package-gate allNames');
  assertSameSet(pkg.requiredNames, allNames, 'package-gate requiredNames');

  const gateNames = EXPECTED_EXPORTS_V5.map((entry) => entry.name);
  assertSameSet(gateNames, allNames, 'core-gate EXPECTED_EXPORTS_V5');
  assert.equal(EXPECTED_EXPORT_COUNT_V5, 325);
  assert.equal(ABI_PROFILES[5].functionCount, 324);

  // Required base surface stays the 13 value/staging exports (unchanged pin).
  assert.equal(VALUE_CORE_REQUIRED_EXPORTS.length, 13);

  // All 24 VALABI exports are present, callable, and in the additive slice.
  for (const name of VALABI_EXPORTS) {
    assert.equal(typeof ex[name], 'function', `${name} must be exported`);
    assert.ok(AUDIT_CORE_V5_ADDITIVE_EXPORTS.includes(name), `${name} must be in the additive list`);
    assert.ok(CORE_FUNCTION_EXPORTS_V5.includes(name), `${name} must be in CORE_FUNCTION_EXPORTS_V5`);
  }
  assert.equal(new Set(AUDIT_CORE_V5_ADDITIVE_EXPORTS).size, AUDIT_CORE_V5_ADDITIVE_EXPORTS.length);
  assert.equal(AUDIT_CORE_V5_ADDITIVE_EXPORTS.length, 119);

  // Adapter exposes all 24 methods and stays frozen.
  assert.equal(Object.isFrozen(adapter), true);
  for (const method of VALABI_METHODS) {
    assert.equal(typeof adapter[method], 'function', `adapter.${method} must be a function`);
  }
});

test('M142 evaluateCalc: px/number results, percent base, env() and invalid input', () => {
  const px = adapter.evaluateCalc('calc(10px + 2em)', { parentFontSize: 16 });
  assert.deepEqual(px, { value: 42, unit: 'px' });
  assert.deepEqual(adapter.evaluateCalc('1 + 2'), { value: 3, unit: 'number' });
  assertClose(adapter.evaluateCalc('50%', { percentBase: 200 }).value, 100);
  assertClose(adapter.evaluateCalc('1vw + 1vh', { viewport: { width: 800, height: 600 } }).value, 14);
  // env() safe-area insets resolve through the kernel context.
  assert.deepEqual(adapter.evaluateCalc('env(safe-area-inset-top)', { viewport: { width: 800, height: 600 } }), {
    value: 0,
    unit: 'px',
  });
  const safeCtx = { viewport: { width: 800, height: 600, safeAreaInsets: { top: 47, right: 5, bottom: 34, left: 2 } } };
  assert.deepEqual(adapter.evaluateCalc('env(safe-area-inset-top)', safeCtx), { value: 47, unit: 'px' });
  assert.deepEqual(adapter.evaluateCalc('calc(10px + env(safe-area-inset-bottom))', safeCtx), { value: 44, unit: 'px' });
  // Negative: malformed expression -> null; strict mode throws INVALID_VALUE.
  assert.equal(adapter.evaluateCalc('calc(10px +)'), null);
  assert.equal(adapter.evaluateCalc(''), null);
  assert.throws(
    () => adapter.evaluateCalc('calc(10px +)', { strict: true }),
    (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
  );
  // Measured-ch context keys resolve through the kernel LengthCtx; an
  // unusable measured-ch value still fails closed typed.
  assert.deepEqual(adapter.evaluateCalc('1ch', { chAdvancePx: 10 }), { value: 10, unit: 'px' });
  assert.throws(
    () => adapter.evaluateCalc('1ch', { chAdvance: () => { throw new Error('no metrics'); } }),
    (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
  );
  assert.throws(() => adapter.evaluateCalc(42), (err) => err.code === VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID);
});

test('M142 resolveLength: unit codes, calc expressions and invalid units', () => {
  assertClose(adapter.resolveLength({ value: 12.5, unit: 'px' }), 12.5);
  assertClose(adapter.resolveLength({ value: 2, unit: 'em' }, { parentFontSize: 16 }), 32);
  assertClose(adapter.resolveLength({ value: 2, unit: 'rem' }, { rootFontSize: 16 }), 32);
  assertClose(adapter.resolveLength({ value: 50, unit: '%' }, { percentBase: 200 }), 100);
  assertClose(adapter.resolveLength({ value: 10, unit: 'vw' }, { viewport: { width: 800, height: 600 } }), 80);
  assertClose(
    adapter.resolveLength({ value: 0, unit: 'calc', expression: 'calc(10px + 50%)' }, { percentBase: 100 }),
    60,
  );
  // Negative: auto/none resolve to null; unknown unit throws INPUT_INVALID.
  assert.equal(adapter.resolveLength({ value: 0, unit: 'auto' }), null);
  assert.equal(adapter.resolveLength({ value: 0, unit: 'none' }), null);
  assert.equal(adapter.resolveLength({ value: 0, unit: 'calc', expression: 'calc(10px +)' }), null);
  assert.throws(
    () => adapter.resolveLength({ value: 1, unit: 'furlong' }),
    (err) => err.code === VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
  );
  assert.throws(
    () => adapter.resolveLength({ value: 1, unit: 'calc' }),
    (err) => err.code === VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
  );
  assert.throws(
    () => adapter.resolveLength(null),
    (err) => err.code === VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
  );
});

test('M142 resolveVars: Map / object / entries, fallbacks, cycles and callback rejection', () => {
  const vars = new Map([['--accent', '#abcdef'], ['--gap', '4px']]);
  assert.equal(adapter.resolveVars('1px solid var(--accent)', vars), '1px solid #abcdef');
  assert.equal(adapter.resolveVars('var(--gap) var(--gap)', { '--gap': '4px' }), '4px 4px');
  assert.equal(adapter.resolveVars('var(--missing, 2px)', [['--accent', '#abcdef']]), '2px');
  assert.equal(adapter.resolveVars('var(--accent)', new Map([['--accent', '#abcdef']])), '#abcdef');
  // var() resolution recurses and fails closed on cycles.
  assert.equal(
    adapter.resolveVars('var(--a)', new Map([['--a', 'var(--b)'], ['--b', '10px']])),
    '10px',
  );
  assert.equal(adapter.resolveVars('var(--a)', new Map([['--a', 'var(--a)']])), null);
  // No var() passes through verbatim (including the empty string).
  assert.equal(adapter.resolveVars('plain text', new Map()), 'plain text');
  assert.equal(adapter.resolveVars('', new Map()), '');
  // Callback lookups are rejected (no JS callback in the C ABI).
  assert.throws(
    () => adapter.resolveVars('var(--a)', () => '1px'),
    (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
  );
  assert.throws(
    () => adapter.resolveVars('var(--a)', vars, { maxDepth: -1 }),
    (err) => err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
  );
  assert.throws(
    () => adapter.resolveVars('var(--a)', 42),
    (err) => err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
  );
  assert.equal(adapter.resolveVars('var(--a)', new Map([['--a', 'var(--b)'], ['--b', 'var(--c)'], ['--c', '1px']]), { maxDepth: 1 }), null);
  assert.equal(adapter.resolveVars('var(--a)', new Map([['--a', 'var(--b)'], ['--b', 'var(--c)'], ['--c', '1px']]), { maxDepth: 3 }), '1px');
  assert.throws(
    () => adapter.resolveVars('var(--a)', new Map(), { strict: true }),
    (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
  );
});

test('M142 expandShorthand: margin / font / place-items / logical branches and invalid input', () => {
  assert.deepEqual(adapter.expandShorthand('margin', '10px 20px'), {
    'margin-top': '10px', 'margin-right': '20px', 'margin-bottom': '10px', 'margin-left': '20px',
  });
  assert.deepEqual(adapter.expandShorthand('padding', '1px 2px 3px 4px'), {
    'padding-top': '1px', 'padding-right': '2px', 'padding-bottom': '3px', 'padding-left': '4px',
  });
  assert.deepEqual(adapter.expandShorthand('font', 'italic bold 16px/1.5 Inter'), {
    'font-style': 'italic', 'font-size': '16px', 'line-height': '1.5', 'font-weight': 'bold', 'font-family': 'Inter',
  });
  assert.deepEqual(adapter.expandShorthand('place-items', 'center start'), {
    'align-items': 'center', 'justify-items': 'start',
  });
  assert.deepEqual(adapter.expandShorthand('place-self', 'last baseline'), {
    'align-self': 'last baseline', 'justify-self': 'last baseline',
  });
  assert.deepEqual(adapter.expandShorthand('margin-inline', '10px 20px'), {
    'margin-left': '10px', 'margin-right': '20px',
  });
  assert.deepEqual(adapter.expandShorthand('inset-block', '4px'), { top: '4px', bottom: '4px' });
  assert.deepEqual(adapter.expandShorthand('overflow', 'hidden'), {
    'overflow-x': 'hidden', 'overflow-y': 'hidden',
  });
  assert.deepEqual(adapter.expandShorthand('flex', '1 0 120px'), {
    'flex-grow': '1', 'flex-shrink': '0', 'flex-basis': '120px',
  });
  // Negative: malformed values / unknown props -> null; strict throws.
  assert.equal(adapter.expandShorthand('margin', '1px 2px 3px 4px 5px'), null);
  assert.equal(adapter.expandShorthand('font', 'caption'), null);
  assert.equal(adapter.expandShorthand('place-items', 'bogus'), null);
  assert.equal(adapter.expandShorthand('not-a-shorthand', '1px'), null);
  assert.equal(adapter.expandShorthand('margin', 'var(--x)'), null);
  assert.throws(
    () => adapter.expandShorthand('margin', '1px 2px 3px 4px 5px', { strict: true }),
    (err) => err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
  );
  assert.throws(() => adapter.expandShorthand('margin', 5), (err) => err.code === VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID);
});

test('M142 decomposeAffinePercentCalc: affine decomposition and non-affine rejection', () => {
  assert.deepEqual(adapter.decomposeAffinePercentCalc('calc(10% + 2px)'), { pct: 10, px: 2 });
  assert.deepEqual(adapter.decomposeAffinePercentCalc('calc(50%)'), { pct: 50, px: 0 });
  assert.deepEqual(adapter.decomposeAffinePercentCalc('calc(2em + 10%)', { parentFontSize: 16 }), { pct: 10, px: 32 });
  assert.deepEqual(adapter.decomposeAffinePercentCalc('calc(10% * 2)'), { pct: 20, px: 0 });
  // Negative: mixed-unit min/max is piecewise, not a single affine row.
  assert.equal(adapter.decomposeAffinePercentCalc('clamp(100px, 50%, 300px)'), null);
  assert.equal(adapter.decomposeAffinePercentCalc('calc(10% + env(x))'), null);
  assert.equal(adapter.decomposeAffinePercentCalc('calc(10%+)'), null);
  assert.equal(adapter.decomposeAffinePercentCalc(''), null);
  assert.throws(
    () => adapter.decomposeAffinePercentCalc('calc(10%+)', { strict: true }),
    (err) => err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
  );
});

test('M142 parseBackgroundImageLayers: url/gradient layers, none, invalid input', () => {
  assert.deepEqual(adapter.parseBackgroundImageLayers('none'), []);
  assert.deepEqual(adapter.parseBackgroundImageLayers('NONE'), []);
  assert.deepEqual(adapter.parseBackgroundImageLayers('url("img/a.png")'), [{ type: 'url', url: 'img/a.png' }]);
  assert.deepEqual(adapter.parseBackgroundImageLayers('url(img/b.png)'), [{ type: 'url', url: 'img/b.png' }]);
  const mixed = adapter.parseBackgroundImageLayers('url(a.png), linear-gradient(red, blue)');
  assert.equal(mixed.length, 2);
  assert.deepEqual(mixed[0], { type: 'url', url: 'a.png' });
  assert.equal(mixed[1].type, 'gradient');
  assert.equal(mixed[1].gradient.type, 'linear');
  assert.equal(mixed[1].gradient.stops.length, 2);
  assertClose(mixed[1].gradient.stops[0].color.r, 1);
  // Radial gradient keeps its descriptor; conic keeps its angle.
  const radial = adapter.parseBackgroundImageLayers('radial-gradient(circle at 25% 75%, red, blue)');
  assert.equal(radial[0].gradient.type, 'radial');
  assert.equal(radial[0].gradient.descriptor, 'circle at 25% 75%');
  const conic = adapter.parseBackgroundImageLayers('conic-gradient(from 45deg, red, blue)');
  assert.equal(conic[0].gradient.type, 'conic');
  assertClose(conic[0].gradient.angle, 45);
  // Negative.
  assert.equal(adapter.parseBackgroundImageLayers(''), null);
  assert.equal(adapter.parseBackgroundImageLayers('url()'), null);
  assert.equal(adapter.parseBackgroundImageLayers('linear-gradient(bogus'), null);
  assert.equal(adapter.parseBackgroundImageLayers('none, url(a.png)'), null);
  assert.throws(
    () => adapter.parseBackgroundImageLayers('url()', { strict: true }),
    (err) => err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
  );
});

test('M142 parseKeyframes: blocks/frames/declarations, vendor prefix and invalid input', () => {
  const parsed = adapter.parseKeyframes('@keyframes pulse { from { opacity: 0 } 50% { opacity: .5 } to { opacity: 1 } }');
  assert.deepEqual(parsed, [{
    name: 'pulse',
    frames: [
      { offset: 0, declarations: { opacity: '0' } },
      { offset: 0.5, declarations: { opacity: '.5' } },
      { offset: 1, declarations: { opacity: '1' } },
    ],
  }]);
  const vendor = adapter.parseKeyframes(
    '/* c */ @-webkit-keyframes fade { 0% { backgroundColor: red !important; -webkit-transform: none; } }',
  );
  assert.deepEqual(vendor, [{
    name: 'fade',
    frames: [{ offset: 0, declarations: { 'background-color': 'red', transform: 'none' } }],
  }]);
  const multi = adapter.parseKeyframes('@keyframes a { to { opacity: 1 } } @keyframes b { from, 50% { opacity: 0 } }');
  assert.equal(multi.length, 2);
  assert.equal(multi[1].frames.length, 2);
  assert.deepEqual(multi[1].frames.map((f) => f.offset), [0, 0.5]);
  // Negative.
  assert.equal(adapter.parseKeyframes(''), null);
  assert.equal(adapter.parseKeyframes('not-keyframes'), null);
  assert.equal(adapter.parseKeyframes('@keyframes bad { bogus { opacity: 0 } }'), null);
  assert.throws(
    () => adapter.parseKeyframes('@keyframes bad { bogus { opacity: 0 } }', { strict: true }),
    (err) => err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
  );
});

test('M142 resolveClipPath: polygon/inset/circle/ellipse geometry and radius scaling', () => {
  const box = { width: 100, height: 80 };
  const circle = adapter.resolveClipPath(adapter.parseClipPath('circle(10px at 20px 30px)'), box);
  assert.deepEqual(circle, { type: 'circle', radius: 10, centerX: 20, centerY: 30 });
  const ellipse = adapter.resolveClipPath(adapter.parseClipPath('ellipse(10px 20px at 50% 50%)'), box);
  assert.deepEqual(ellipse, { type: 'ellipse', radiusX: 10, radiusY: 20, centerX: 50, centerY: 40 });
  const poly = adapter.resolveClipPath(adapter.parseClipPath('polygon(evenodd, 0 0, 50% 0, 100% 100%)'), box);
  assert.deepEqual(poly, {
    type: 'polygon',
    fillRule: 'evenodd',
    points: [{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 100, y: 80 }],
  });
  const inset = adapter.resolveClipPath(adapter.parseClipPath('inset(10% 20px round 50px)'), box);
  assert.deepEqual(inset, {
    type: 'inset',
    top: 8,
    right: 20,
    bottom: 8,
    left: 20,
    round: { horizontal: [30, 30, 30, 30], vertical: [30, 30, 30, 30] },
  });
  // Circle percentage radius uses sqrt(w^2+h^2)/sqrt(2).
  const pct = adapter.resolveClipPath(adapter.parseClipPath('circle(50%)'), box);
  assertClose(pct.radius, Math.sqrt(100 * 100 + 80 * 80) / Math.SQRT2 * 0.5);
  // calc() radii evaluate against the box and clamp negative results to 0.
  const calcCircle = adapter.resolveClipPath(adapter.parseClipPath('circle(calc(50% - 10px))'), box);
  assertClose(calcCircle.radius, (Math.sqrt(100 * 100 + 80 * 80) / Math.SQRT2) * 0.5 - 10);
  assert.equal(adapter.resolveClipPath(adapter.parseClipPath('circle(calc(50% - 2000px))'), box).radius, 0);
  // Negative: non-positive box / malformed shape -> null.
  assert.equal(adapter.resolveClipPath(adapter.parseClipPath('circle(10px)'), { width: 0, height: 80 }), null);
  assert.equal(adapter.resolveClipPath(adapter.parseClipPath('circle(10px)'), { width: -1, height: 80 }), null);
  assert.equal(adapter.resolveClipPath({ type: 'bogus' }, box), null);
  assert.throws(() => adapter.resolveClipPath(null, box), (err) => err.code === VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID);
});

test('M142 serializeAnimationShorthand: elision, ambiguity and malformed records', () => {
  assert.equal(
    adapter.serializeAnimationShorthand({
      name: 'fade', duration: 3, timingFunction: 'ease-in', iterationCount: 2, fillMode: 'both',
    }),
    'fade 3s ease-in 2 both',
  );
  assert.equal(
    adapter.serializeAnimationShorthand({
      name: 'spin', duration: 3, timingFunction: 'linear', iterationCount: 'infinite', direction: 'alternate',
    }),
    'spin 3s linear infinite alternate',
  );
  // Fully default record -> `none`.
  assert.equal(adapter.serializeAnimationShorthand({}), 'none');
  // Ambiguous fill-mode name lands last so a parse round-trips.
  assert.equal(adapter.serializeAnimationShorthand({ name: 'none' }), 'none none');
  assert.equal(
    adapter.serializeAnimationShorthand([{ name: 'a', duration: 1 }, { name: 'b', duration: 2, delay: 0.5 }]),
    'a 1s, b 2s 0.5s',
  );
  // Negative.
  assert.equal(adapter.serializeAnimationShorthand({ name: 'x', duration: -1 }), null);
  assert.equal(adapter.serializeAnimationShorthand({ timingFunction: 'bogus' }), null);
  assert.equal(adapter.serializeAnimationShorthand([{ name: 'x', duration: 1 }, null]), null);
  assert.equal(adapter.serializeAnimationShorthand([]), null);
});

test('M142 serializeTransitionShorthand: elision and malformed records', () => {
  assert.equal(
    adapter.serializeTransitionShorthand({ property: 'opacity', duration: 0.3, timingFunction: 'linear' }),
    'opacity 0.3s linear',
  );
  assert.equal(adapter.serializeTransitionShorthand({}), 'all');
  assert.equal(
    adapter.serializeTransitionShorthand([{ property: 'opacity', duration: 0.2 }, { property: 'transform', delay: 0.5 }]),
    'opacity 0.2s, transform 0s 0.5s',
  );
  assert.equal(adapter.serializeTransitionShorthand({ property: 'opacity', duration: -1 }), null);
  assert.equal(adapter.serializeTransitionShorthand({ property: '1bad', duration: 1 }), null);
  assert.equal(adapter.serializeTransitionShorthand([]), null);
});

test('M142 evaluateTimingFunction: keywords, bezier, steps and invalid progress/spec', () => {
  assert.equal(adapter.evaluateTimingFunction('linear', 0.25), 0.25);
  assertClose(adapter.evaluateTimingFunction('ease', 0.5), 0.8024033875848567, 1e-9);
  assert.equal(adapter.evaluateTimingFunction('ease', 0), 0);
  assert.equal(adapter.evaluateTimingFunction('ease', 1), 1);
  // Empty spec means ease.
  assertClose(adapter.evaluateTimingFunction('', 0.5), 0.8024033875848567, 1e-9);
  assertClose(adapter.evaluateTimingFunction('cubic-bezier(0.25, 0.1, 0.25, 1)', 0.5), 0.8024033875848567, 1e-9);
  assert.equal(adapter.evaluateTimingFunction('steps(4, end)', 0.5), 0.5);
  // Negative.
  assert.equal(adapter.evaluateTimingFunction('bogus', 0.5), null);
  assert.equal(adapter.evaluateTimingFunction('linear', Number.NaN), null);
  assert.equal(adapter.evaluateTimingFunction('linear', Number.POSITIVE_INFINITY), null);
  assert.throws(
    () => adapter.evaluateTimingFunction('bogus', 0.5, { strict: true }),
    (err) => err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
  );
});

test('M142 sampleAnimationProgress: phases, boundary snap, iteration and invalid specs', () => {
  assert.deepEqual(adapter.sampleAnimationProgress({ duration: 2, fillMode: 'both' }, 1000), {
    phase: 'active', progress: 0.5, iteration: 0,
  });
  // 2.007s at 2007ms snaps to the final `after` phase (float dust boundary).
  assert.deepEqual(adapter.sampleAnimationProgress({ duration: 2.007, fillMode: 'forwards' }, 2007), {
    phase: 'after', progress: 1, iteration: 0,
  });
  // Before the delay with backwards fill; no fill yields null.
  assert.deepEqual(adapter.sampleAnimationProgress({ duration: 1, delay: 2, fillMode: 'backwards' }, 500), {
    phase: 'before', progress: 0, iteration: 0,
  });
  assert.equal(adapter.sampleAnimationProgress({ duration: 1, delay: 2 }, 500), null);
  // Alternate direction flips odd iterations; infinite keeps iterating.
  assert.deepEqual(adapter.sampleAnimationProgress({ duration: 1, iterationCount: 'infinite', direction: 'alternate' }, 1500), {
    phase: 'active', progress: 0.5, iteration: 1,
  });
  assert.deepEqual(adapter.sampleAnimationProgress({ duration: 1, iterationCount: 2, direction: 'reverse' }, 250), {
    phase: 'active', progress: 0.75, iteration: 0,
  });
  // Negative: malformed records / non-finite elapsed time -> null.
  assert.equal(adapter.sampleAnimationProgress({ duration: -1 }, 100), null);
  assert.equal(adapter.sampleAnimationProgress({ duration: 1, direction: 'bogus' }, 100), null);
  assert.equal(adapter.sampleAnimationProgress({ duration: 1, fillMode: 'bogus' }, 100), null);
  assert.equal(adapter.sampleAnimationProgress({ duration: 1 }, Number.NaN), null);
  assert.throws(() => adapter.sampleAnimationProgress(null, 100), (err) => err.code === VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID);
});

test('M142 keyword validators: mix-blend-mode / isolation / text-decoration', () => {
  assert.equal(adapter.isValidMixBlendMode('multiply'), true);
  assert.equal(adapter.isValidMixBlendMode('  COLOR-DODGE !important '), true);
  assert.equal(adapter.isValidMixBlendMode('luminosity'), true);
  assert.equal(adapter.isValidMixBlendMode('bogus'), false);
  assert.equal(adapter.isValidMixBlendMode(''), false);
  assert.equal(adapter.isValidIsolation('isolate'), true);
  assert.equal(adapter.isValidIsolation('AUTO'), true);
  assert.equal(adapter.isValidIsolation('none'), false);
  assert.equal(adapter.isValidTextDecoration('none'), true);
  assert.equal(adapter.isValidTextDecoration('underline'), true);
  assert.equal(adapter.isValidTextDecoration('underline line-through'), true);
  assert.equal(adapter.isValidTextDecoration('line-through underline'), true);
  assert.equal(adapter.isValidTextDecoration('underline underline'), false);
  assert.equal(adapter.isValidTextDecoration('none underline'), false);
  assert.equal(adapter.isValidTextDecoration('overline'), false);
  assert.throws(() => adapter.isValidMixBlendMode(5), (err) => err.code === VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID);
});

test('M142 normalizeGridLine / parseAlignmentKeyword / parseFlexBasis', () => {
  assert.equal(adapter.normalizeGridLine('auto'), 'auto');
  assert.equal(adapter.normalizeGridLine('  -2  '), '-2');
  assert.equal(adapter.normalizeGridLine('span 2 foo'), 'span 2 foo');
  assert.equal(adapter.normalizeGridLine('foo 3'), 'foo 3');
  assert.equal(adapter.normalizeGridLine('span 3'), 'span 3');
  assert.equal(adapter.normalizeGridLine('0'), null);
  assert.equal(adapter.normalizeGridLine('span'), null);
  assert.equal(adapter.normalizeGridLine(''), null);
  assert.equal(adapter.normalizeGridLine('inherit'), null);

  assert.equal(adapter.parseAlignmentKeyword('align-items', 'FLEX-START'), 'flex-start');
  assert.equal(adapter.parseAlignmentKeyword('justify-items', 'left'), 'left');
  assert.equal(adapter.parseAlignmentKeyword('align-self', 'auto'), 'auto');
  assert.equal(adapter.parseAlignmentKeyword('justify-self', 'first   baseline'), 'first baseline');
  assert.equal(adapter.parseAlignmentKeyword('align-items', 'left'), null);
  assert.equal(adapter.parseAlignmentKeyword('bogus-prop', 'center'), null);
  assert.equal(adapter.parseAlignmentKeyword('align-items', 'bogus'), null);
  assert.throws(() => adapter.parseAlignmentKeyword('align-items', 7), (err) => err.code === VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID);

  assert.equal(adapter.parseFlexBasis('auto'), 'auto');
  assert.equal(adapter.parseFlexBasis('content'), 'content');
  assert.deepEqual(adapter.parseFlexBasis('10px'), { unit: 'px', value: 10 });
  assert.deepEqual(adapter.parseFlexBasis('25%'), { unit: '%', value: 25 });
  assert.deepEqual(adapter.parseFlexBasis('calc(50% - 10px)'), {
    unit: 'calc', value: 0, expression: 'calc(50% - 10px)',
  });
  assert.equal(adapter.parseFlexBasis('none'), null);
  assert.equal(adapter.parseFlexBasis('-1px'), null);
  assert.equal(adapter.parseFlexBasis(''), null);
  assert.throws(
    () => adapter.parseFlexBasis('-1px', { strict: true }),
    (err) => err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
  );
});

test('M142 parseAnimationLonghands / parseTransitionLonghands', () => {
  const anim = adapter.parseAnimationLonghands({
    'animation-name': 'fade, spin',
    'animation-duration': '1s, 2s',
    animationTimingFunction: 'linear',
  });
  assert.equal(anim.length, 2);
  assert.deepEqual(anim[0], {
    name: 'fade', duration: 1, delay: 0, timingFunction: 'linear',
    iterationCount: 1, direction: 'normal', fillMode: 'none', playState: 'running',
  });
  assert.equal(anim[1].name, 'spin');
  assertClose(anim[1].duration, 2);
  // Single record returns a bare object.
  const single = adapter.parseAnimationLonghands({ animationName: 'pulse', animationDuration: '0.5s' });
  assert.equal(single.name, 'pulse');
  assertClose(single.duration, 0.5);
  assert.equal(adapter.parseAnimationLonghands({ 'animation-duration': '-1s' }), null);
  assert.throws(() => adapter.parseAnimationLonghands(null), (err) => err.code === VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID);
  assert.throws(() => adapter.parseAnimationLonghands([]), (err) => err.code === VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID);

  const trans = adapter.parseTransitionLonghands({
    'transition-property': 'opacity, transform',
    'transition-duration': '200ms, 1s',
    'transition-timing-function': 'linear',
  });
  assert.equal(trans.length, 2);
  assert.equal(trans[0].property, 'opacity');
  assertClose(trans[0].duration, 0.2);
  assert.equal(trans[1].property, 'transform');
  assertClose(trans[1].duration, 1);
  const singleTrans = adapter.parseTransitionLonghands({ transitionProperty: 'opacity', transitionDuration: '200ms' });
  assert.equal(singleTrans.property, 'opacity');
  assert.equal(adapter.parseTransitionLonghands({ 'transition-duration': 'bogus' }), null);
  assert.throws(() => adapter.parseTransitionLonghands('nope'), (err) => err.code === VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID);
});

test('M142 parseFontVariantNumeric / parseCssContent / parseGridAutoFlow / parseGridTrackList', () => {
  assert.deepEqual(adapter.parseFontVariantNumeric('tabular-nums slashed-zero'), ['tabular-nums', 'slashed-zero']);
  assert.deepEqual(adapter.parseFontVariantNumeric('normal'), ['normal']);
  assert.deepEqual(adapter.parseFontVariantNumeric('lining-nums ordinal'), ['lining-nums', 'ordinal']);
  assert.equal(adapter.parseFontVariantNumeric('lining-nums oldstyle-nums'), null);
  assert.equal(adapter.parseFontVariantNumeric('normal ordinal'), null);
  assert.equal(adapter.parseFontVariantNumeric('bogus'), null);
  assert.equal(adapter.parseFontVariantNumeric(''), null);

  assert.deepEqual(adapter.parseCssContent('"a" "b"'), {
    kind: 'string', raw: '"a" "b"', text: 'ab', unsupported: [],
  });
  assert.deepEqual(adapter.parseCssContent('none'), { kind: 'none', raw: 'none', text: '', unsupported: [] });
  assert.deepEqual(adapter.parseCssContent('""'), { kind: 'string', raw: '""', text: '', unsupported: [] });
  assert.deepEqual(adapter.parseCssContent('normal'), { kind: 'normal', raw: 'normal', text: '', unsupported: [] });
  assert.deepEqual(adapter.parseCssContent('"x" attr(data-y)'), {
    kind: 'unsupported', raw: '"x" attr(data-y)', text: '', unsupported: ['attr'],
  });
  assert.deepEqual(adapter.parseCssContent('open-quote'), {
    kind: 'unsupported', raw: 'open-quote', text: '', unsupported: ['open-quote'],
  });
  assert.equal(adapter.parseCssContent('"unterminated'), null);
  assert.equal(adapter.parseCssContent('bogus'), null);
  assert.equal(adapter.parseCssContent(''), null);

  assert.equal(adapter.parseGridAutoFlow('row'), 'row');
  assert.equal(adapter.parseGridAutoFlow('column dense'), 'column dense');
  assert.equal(adapter.parseGridAutoFlow('dense'), 'row dense');
  assert.equal(adapter.parseGridAutoFlow('row column'), null);
  assert.equal(adapter.parseGridAutoFlow('dense dense'), null);
  assert.equal(adapter.parseGridAutoFlow('bogus'), null);
  assert.equal(adapter.parseGridAutoFlow(''), null);

  assert.deepEqual(adapter.parseGridTrackList('repeat(2, 1fr) 10px [a] auto'), [
    { type: 'repeat', count: 2, tracks: [{ type: 'fr', value: 1 }] },
    { type: 'length', unit: 'px', value: 10 },
    { type: 'line-names', names: ['a'] },
    { type: 'auto' },
  ]);
  assert.deepEqual(adapter.parseGridTrackList('minmax(100px, 1fr) fit-content(40%)'), [
    {
      type: 'minmax',
      min: { type: 'length', unit: 'px', value: 100 },
      max: { type: 'fr', value: 1 },
    },
    { type: 'fit-content', value: { type: 'length', unit: '%', value: 40 } },
  ]);
  assert.deepEqual(adapter.parseGridTrackList('none'), []);
  assert.equal(adapter.parseGridTrackList('none', { kind: 'auto' }), null);
  assert.deepEqual(adapter.parseGridTrackList('auto 20px', { kind: 'auto' }), [
    { type: 'auto' }, { type: 'length', unit: 'px', value: 20 },
  ]);
  assert.equal(adapter.parseGridTrackList('[a] 10px', { kind: 'auto' }), null);
  assert.equal(adapter.parseGridTrackList('subgrid'), null);
  assert.equal(adapter.parseGridTrackList(''), null);
});
