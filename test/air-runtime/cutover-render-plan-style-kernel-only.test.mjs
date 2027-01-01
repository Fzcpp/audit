// M564: render-plan-style color / length / shadow / font-style value parsing is
// kernel-only through the bound value core adapter, with zero JS
// parseColor / parseLength / parseShadowList / parseFontStyle fallback.
//
// Loads the committed unified core `crates/audit-core/dist/audit_core.wasm`
// (verified to carry `air_style_value_parse_color`,
// `air_style_value_parse_length`, `air_style_value_parse_shadow_list` and
// `air_style_value_parse_font_style`), wraps its exports with call-count spies
// (and status-11 / error_code-11 fault injection) and binds via
// `setValueCoreAdapterProvider`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import * as renderPlanStyle from '../../src/air-runtime/render-plan-style.mjs';
import { splitTopLevel, splitValueTokens } from '../../src/air-style/value-tokenize.mjs';

const {
  cloneSelectionStyle,
  mergeV2HostExtrasFields,
  normalizeSelectionStyle,
  normalizeStyle,
  normalizeTextDecoration,
  normalizeTextShadowLayers,
  resolveBoxRadii,
  resolveDecorationForPaint,
  shadowHasPercentageLength,
} = renderPlanStyle;

const COLOR_EXPORT = 'air_style_value_parse_color';
const LENGTH_EXPORT = 'air_style_value_parse_length';
const SHADOW_EXPORT = 'air_style_value_parse_shadow_list';
const FONT_STYLE_EXPORT = 'air_style_value_parse_font_style';

const SPY_EXPORTS = Object.freeze([
  COLOR_EXPORT,
  LENGTH_EXPORT,
  SHADOW_EXPORT,
  FONT_STYLE_EXPORT,
]);

const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const wasmBytes = readFileSync(WASM_URL);
const wasmModule = new WebAssembly.Module(wasmBytes);
const realExports = new WebAssembly.Instance(wasmModule, {}).exports;

assert.equal(WebAssembly.Module.imports(wasmModule).length, 0, 'dist has zero imports');
for (const name of SPY_EXPORTS) {
  assert.equal(typeof realExports[name], 'function', `dist exports ${name}`);
}

const INITIAL_PROVIDER = getValueCoreAdapterProvider();
const EPS = 1e-5;

const EXPECTED_EXPORT_KEYS = Object.freeze([
  'DEFAULT_SELECTION_STYLE',
  'ELLIPSIS_CODE_POINT',
  'ELLIPSIS_PROBE_NODE_ID',
  'ELLIPSIS_PROBE_TEXT',
  'OBJECT_FIT',
  'allowsSoftWrapKeyword',
  'backdropBlurFromFilterChain',
  'buildElementFilterState',
  'canonicalShadowLayerToRuntimeLayer',
  'cloneFilterState',
  'cloneSelectionStyle',
  'cloneTextDecoration',
  'decorationMetaOf',
  'defaultNormalizedStyle',
  'formatFontFamilyList',
  'glyphCodePointOf',
  'isSupportedMixBlendModeKeyword',
  'mergeV2HostExtrasFields',
  'naturalSizeOf',
  'normalizeBackgroundClip',
  'normalizeBoxExtras',
  'normalizeBoxShadows',
  'normalizeColor4',
  'normalizeFilterChain',
  'normalizeSelectionStyle',
  'normalizeStyle',
  'normalizeTextDecoration',
  'normalizeTextFillColor',
  'normalizeTextOverflow',
  'normalizeTextRuns',
  'normalizeTextShadowLayers',
  'normalizeTextStrokeRecord',
  'normalizeTransformOriginRecord',
  'normalizeViewport',
  'parseFontFamilyList',
  'parseFontFamilyName',
  'resolveBlendIsolationForStyle',
  'resolveBoxRadii',
  'resolveDecorationForPaint',
  'resolveFontFamilyCss',
  'resolveFontFamilyList',
  'resolveFontFamilyName',
  'resolveObjectFitGeometry',
  'resolveResource',
  'resolveStyleBackgroundImage',
  'sameRadii4',
  'selectionFlagsForRun',
  'selectionSegmentsForRun',
  'shadowHasPercentageLength',
  'textDecorationBars',
  'truncateRunGlyphs',
]);

function zeroCounts() {
  const counts = {};
  for (const name of SPY_EXPORTS) counts[name] = 0;
  return counts;
}

function makeSpyExports(counts, overrides = {}) {
  const target = Object.create(null);
  for (const key of Object.keys(realExports)) {
    const value = realExports[key];
    target[key] = typeof value === 'function'
      ? (...args) => {
        if (key in counts) counts[key] += 1;
        const impl = Object.prototype.hasOwnProperty.call(overrides, key) ? overrides[key] : value;
        return impl.apply(realExports, args);
      }
      : value;
  }
  return target;
}

// Fault binding where the named parse export returns `status` (0 = run real
// kernel) and `air_style_value_error_code()` mirrors the last parse status so
// the adapter's verifyErrorSlot cross-check stays consistent.
function makeFaultExports(faultName, getStatus, counts = zeroCounts()) {
  let lastStatus = 0;
  const target = Object.create(null);
  for (const key of Object.keys(realExports)) {
    const value = realExports[key];
    if (key === 'air_style_value_error_code') {
      target[key] = () => lastStatus;
    } else if (typeof value === 'function' && key.startsWith('air_style_value_parse_')) {
      target[key] = (...args) => {
        if (key in counts) counts[key] += 1;
        const st = key === faultName ? getStatus() : value.apply(realExports, args);
        lastStatus = typeof st === 'number' ? st >>> 0 : 0;
        return st;
      };
    } else {
      target[key] = value;
    }
  }
  return target;
}

const realAdapter = createValueCoreAdapter({
  exports: realExports,
  memory: realExports.memory,
});

function withProvider(provider, fn) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(provider);
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
}

test.afterEach(() => {
  setValueCoreAdapterProvider(INITIAL_PROVIDER);
});

function assertParity(actual, expected, label, path = '$') {
  if (typeof expected === 'number') {
    assert.equal(typeof actual, 'number', `${label}: ${path} expected number, got ${typeof actual}`);
    assert.ok(
      Math.abs(actual - expected) <= EPS * Math.max(1, Math.abs(expected)),
      `${label}: ${path} expected ~${expected}, got ${actual}`,
    );
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${label}: ${path} expected array`);
    assert.equal(actual.length, expected.length, `${label}: ${path} array length`);
    for (let i = 0; i < expected.length; i += 1) {
      assertParity(actual[i], expected[i], label, `${path}[${i}]`);
    }
    return;
  }
  if (expected !== null && typeof expected === 'object') {
    assert.ok(actual !== null && typeof actual === 'object', `${label}: ${path} expected object`);
    assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), `${label}: ${path} keys`);
    for (const key of Object.keys(expected)) {
      assertParity(actual[key], expected[key], label, `${path}.${key}`);
    }
    return;
  }
  assert.equal(actual, expected, `${label}: ${path}`);
}

function isUnboundError(err) {
  return err instanceof ValueCoreAdapterError
    && err.name === 'ValueCoreAdapterError'
    && typeof err.code === 'string'
    && err.code.length > 0;
}

function isOobStatus11(err) {
  return err instanceof ValueCoreAdapterError
    && err.code === VALUE_CORE_ADAPTER_ERROR.OOB
    && err.status === 11;
}

function rgbaFromObject(color) {
  return [color.r, color.g, color.b, color.a];
}

test('M564 source hygiene: exports keys unchanged, 4 JS parser imports removed, live imports kept, LF, 0 node: imports', () => {
  assert.deepEqual(Object.keys(renderPlanStyle).sort(), [...EXPECTED_EXPORT_KEYS].sort());

  const source = readFileSync(
    new URL('../../src/air-runtime/render-plan-style.mjs', import.meta.url),
    'utf8',
  );
  assert.equal(source.includes('\r'), false, 'LF only (0 CR chars)');
  assert.equal(source.includes('node:'), false, 'no node: imports in render-plan-style.mjs');

  const imports = [...source.matchAll(/import\s*\{([\s\S]*?)\}\s*from\s*'([^']+)';/g)].map((match) => ({
    names: match[1]
      .split(',')
      .map((part) => part.trim().split(/\s+as\s+/)[0].trim())
      .filter(Boolean)
      .sort(),
    specifier: match[2],
  }));
  const namesOf = (specifier) => {
    const statement = imports.find((entry) => entry.specifier === specifier);
    assert.ok(statement, `${specifier} import statement present`);
    return statement.names;
  };
  const importedSomewhere = (name) => imports.some((entry) => entry.names.includes(name));

  for (const removed of [
    'parseColor',
    'parseFontStyle',
    'parseLength',
    'parseShadowList',
  ]) {
    assert.equal(importedSomewhere(removed), false, `${removed} not imported from any module (kernel-only)`);
  }

  const styleContractNames = namesOf('../air-contracts/style-contract.mjs');
  for (const keyword of [
    'OVERFLOW_WRAP_KEYWORDS',
    'WHITE_SPACE_KEYWORDS',
    'WORD_BREAK_KEYWORDS',
  ]) {
    assert.ok(styleContractNames.includes(keyword), `${keyword} imported from style-contract.mjs`);
    assert.ok(source.split(new RegExp(`\\b${keyword}\\b`)).length > 2, `${keyword} has live call sites`);
  }

  const tokenLeafNames = namesOf('../air-style/value-tokenize.mjs');
  for (const leafSym of ['splitTopLevel', 'splitValueTokens']) {
    assert.ok(tokenLeafNames.includes(leafSym), `${leafSym} imported from value-tokenize.mjs`);
    assert.ok(source.split(new RegExp(`\\b${leafSym}\\b`)).length > 2, `${leafSym} has live call sites`);
    const importers = imports.filter((entry) => entry.names.includes(leafSym));
    assert.equal(importers.length, 1, `${leafSym} imported from exactly one module`);
  }

  // M164 cutover: render-plan-style.mjs imports only the exact allowlisted
  // leaf modules; every value parser and resolveLength route through the bound
  // value core adapter (`requireValueCoreAdapter(...)`).
  const allowedStyleSpecifiers = new Set([
    '../air-contracts/style-contract.mjs',
    '../air-contracts/style-record-v2.mjs',
    '../air-contracts/style-side-tables-core.mjs',
    '../air-style/value-tokenize.mjs',
    '../air-style/value-core-adapter.mjs',
    '../air-composite/filters.mjs',
    '../air-composite/group-layer.mjs',
    '../air-contracts/scene-validate.mjs',
    './style-record-v2-normalize.mjs',
    './render-plan-base.mjs',
    './render-plan-view.mjs',
  ]);
  const isAllowedStyleSpecifier = (spec) => allowedStyleSpecifiers.has(spec);
  assert.equal(
    isAllowedStyleSpecifier('./evil-external-value-parser.mjs'),
    false,
    'allowlist predicate rejects an external value parser specifier',
  );
  const styleSpecifiers = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.deepEqual(
    [...new Set(styleSpecifiers)].sort(),
    [...allowedStyleSpecifiers].sort(),
    'render-plan-style.mjs imports exactly the positive allowlist',
  );
  for (const spec of styleSpecifiers) {
    assert.ok(isAllowedStyleSpecifier(spec), `render-plan-style.mjs has disallowed import "${spec}"`);
  }
  const adapterImports = imports.filter((entry) => entry.specifier === '../air-style/value-core-adapter.mjs');
  assert.equal(adapterImports.length, 1, 'value-core-adapter.mjs imported exactly once');
  assert.ok(
    adapterImports[0].names.includes('resolveValueCoreAdapter'),
    'resolveValueCoreAdapter imported from value-core-adapter.mjs',
  );
  assert.equal(
    importedSomewhere('resolveLength'),
    false,
    'resolveLength is an adapter method, not a named import',
  );
  for (const operation of ['parseColor', 'parseLength', 'parseShadowList', 'parseFontStyle', 'resolveLength']) {
    assert.ok(
      source.includes(`requireValueCoreAdapter('${operation}')`),
      `${operation} routes through the bound value core adapter`,
    );
  }
  assert.ok(source.split(/\bresolveLength\b/).length > 2, 'resolveLength has live call sites');
});

test('M564 color parser routes to kernel: decoration, selection and normalizeStyle match direct adapter results (incl. color-mix)', () => {
  const counts = zeroCounts();
  const adapter = createValueCoreAdapter({
    exports: makeSpyExports(counts),
    memory: realExports.memory,
  });

  withProvider(adapter, () => {
    const currentColor = [0.2, 0.4, 0.6, 0.8];
    const currentObj = { r: currentColor[0], g: currentColor[1], b: currentColor[2], a: currentColor[3] };

    for (const colorText of [
      'rebeccapurple',
      '#12ab34cd',
      'rgba(10, 20, 30, 0.5)',
      'color-mix(in srgb, red 50%, blue 50%)',
      'color-mix(in oklab, #ff0000 25%, rgb(0, 0, 255) 75%)',
    ]) {
      const direct = realAdapter.parseColor(colorText);
      assert.ok(direct && typeof direct === 'object', `direct adapter color non-null: ${colorText}`);

      const deco = normalizeTextDecoration(
        { lines: ['underline'], style: 'solid', color: colorText, textDecorationThickness: '2px' },
        { fontSize: 16 },
      );
      assert.ok(deco, `decoration non-null for ${colorText}`);
      assertParity(deco.color, rgbaFromObject(direct), `deco color ${colorText}`);

      const sel = normalizeSelectionStyle(
        `background-color: ${colorText}; color: ${colorText}`,
        { currentColor },
      );
      assertParity(sel.backgroundColor, rgbaFromObject(direct), `selection background ${colorText}`);
      assertParity(sel.color, rgbaFromObject(direct), `selection color ${colorText}`);

      const cloned = cloneSelectionStyle({ backgroundColor: colorText, color: colorText });
      assertParity(cloned.backgroundColor, rgbaFromObject(direct), `cloneSelectionStyle bg ${colorText}`);

      const style = normalizeStyle({ selectionStyle: { backgroundColor: colorText } });
      assertParity(style.selectionStyle.backgroundColor, rgbaFromObject(direct), `normalizeStyle selection ${colorText}`);

      const v2Style = mergeV2HostExtrasFields(
        { fontSize: 16, selectionStyle: null, textDecoration: null },
        { selectionStyle: `background-color: ${colorText}` },
        null,
      );
      assertParity(v2Style.selectionStyle.backgroundColor, rgbaFromObject(direct), `mergeV2HostExtrasFields ${colorText}`);
    }

    // currentColor inside color-mix resolves against options.currentColor via adapter option object.
    const mixCurrent = 'color-mix(in srgb, currentcolor 50%, transparent 50%)';
    const directCurrent = realAdapter.parseColor(mixCurrent, { currentColor: currentObj });
    const selCurrent = normalizeSelectionStyle(
      `background-color: ${mixCurrent}`,
      { currentColor },
    );
    assertParity(selCurrent.backgroundColor, rgbaFromObject(directCurrent), 'color-mix currentColor selection');

    // Invalid CSS null outcome keeps existing null semantics (never throws).
    const badDeco = normalizeTextDecoration({ lines: ['underline'], color: 'not-a-color' });
    assert.equal(badDeco.color, null, 'invalid decoration color degrades to null');
    assert.deepEqual(badDeco.lines, ['underline']);
    const badSel = normalizeSelectionStyle({ backgroundColor: 'not-a-color', color: '#00ff00' });
    assert.equal(badSel.backgroundColor, null, 'invalid selection channel degrades to null');
    assertParity(badSel.color, rgbaFromObject(realAdapter.parseColor('#00ff00')), 'valid sibling selection channel');
  });

  assert.ok(counts[COLOR_EXPORT] > 0, `color kernel spy called (got ${counts[COLOR_EXPORT]})`);
});

test('M564 length parser routes to kernel: resolveBoxRadii, shadowHasPercentageLength and decoration lengths match adapter + resolveLength', () => {
  const counts = zeroCounts();
  const adapter = createValueCoreAdapter({
    exports: makeSpyExports(counts),
    memory: realExports.memory,
  });

  withProvider(adapter, () => {
    for (const raw of ['8px', '1.5em', '2rem', 'calc(10px + 5px)', '25% / 50%', '10% 20% 30% 40%']) {
      const rect = { w: 200, h: 100 };
      const lengthCtx = { parentFontSize: 20, rootFontSize: 10, viewport: { width: 800, height: 600 } };
      const radii = resolveBoxRadii({ radiusRaw: raw }, rect, lengthCtx);
      const slash = splitTopLevel(raw, '/');
      const hTokens = splitValueTokens(slash[0].trim());
      const vTokens = splitValueTokens((slash.length === 2 ? slash[1] : slash[0]).trim());
      const hQuad = hTokens.length === 1
        ? [hTokens[0], hTokens[0], hTokens[0], hTokens[0]]
        : hTokens.length === 2
          ? [hTokens[0], hTokens[1], hTokens[0], hTokens[1]]
          : hTokens;
      const vQuad = vTokens.length === 1
        ? [vTokens[0], vTokens[0], vTokens[0], vTokens[0]]
        : vTokens.length === 2
          ? [vTokens[0], vTokens[1], vTokens[0], vTokens[1]]
          : vTokens;
      const expectedRadius = hQuad.map((tok) => {
        const parsed = realAdapter.parseLength(tok.toLowerCase());
        assert.ok(parsed, `direct adapter length non-null: ${tok}`);
        return Math.max(0, realAdapter.resolveLength(parsed, { ...lengthCtx, percentBase: rect.w }));
      });
      const expectedRadiusY = vQuad.map((tok) => {
        const parsed = realAdapter.parseLength(tok.toLowerCase());
        assert.ok(parsed, `direct adapter length non-null: ${tok}`);
        return Math.max(0, realAdapter.resolveLength(parsed, { ...lengthCtx, percentBase: rect.h }));
      });
      assert.ok(radii && Array.isArray(radii.radius), `radii resolved for ${raw}`);
      assertParity(radii.radius, expectedRadius, `radius px ${raw}`);
      assertParity(radii.radiusY || radii.radius, expectedRadiusY, `radiusY px ${raw}`);
    }

    assert.equal(shadowHasPercentageLength('10% 2px 3px red'), true, 'percentage length detected');
    assert.equal(shadowHasPercentageLength('calc(10% + 2px) 2px 3px red'), true, 'calc percentage length detected');
    assert.equal(shadowHasPercentageLength('2px 4px 6px rgb(100%, 0%, 0%)'), false, 'color % ignored');

    const deco = normalizeTextDecoration(
      { lines: ['underline'], textDecorationThickness: 'calc(1px + 3px)', textUnderlineOffset: '0.5em' },
      { fontSize: 20, rootFontSize: 10 },
    );
    assert.ok(deco, 'decoration record');
    const directThickness = realAdapter.parseLength('calc(1px + 3px)');
    const directOffset = realAdapter.parseLength('0.5em');
    assert.ok(directThickness && directOffset, 'direct lengths non-null');
    assert.equal(directThickness.unit, 'calc');
    assert.equal(deco.thickness, 4, 'calc thickness resolved via adapter expression + resolveLength');
    assert.equal(deco.offset, 10, 'em offset resolved via adapter value + resolveLength');
  });

  assert.ok(counts[LENGTH_EXPORT] > 0, `length kernel spy called (got ${counts[LENGTH_EXPORT]})`);
});

test('M564 shadow parser routes to kernel: normalizeTextShadowLayers / normalizeStyle match adapter.parseShadowList', () => {
  const counts = zeroCounts();
  const adapter = createValueCoreAdapter({
    exports: makeSpyExports(counts),
    memory: realExports.memory,
  });

  withProvider(adapter, () => {
    const blackCurrent = { currentColor: { r: 0, g: 0, b: 0, a: 1 } };
    const cases = [
      '1px 2px 3px rgba(10, 20, 30, 0.4)',
      '0 0 28px rgba(255, 203, 99, .18), 0 4px 0 rgba(0, 0, 0, .4)',
      '2px 3px rgba(10, 20, 30, 0.4), -1px -2px 4px hsl(120, 50%, 50%), 5px 6px 7px #11223344',
      '1px 2px 3px currentColor',
    ];

    for (const text of cases) {
      const direct = realAdapter.parseShadowList(text, blackCurrent);
      assert.ok(Array.isArray(direct) && direct.length > 0, `direct shadow layers non-empty: ${text}`);

      const expectedRuntime = direct
        .filter((layer) => layer.inset !== true && !(Number.isFinite(layer.spread) && layer.spread !== 0))
        .map((layer) => ({
          x: layer.offsetX,
          y: layer.offsetY,
          blur: layer.blur,
          color: [layer.color.r, layer.color.g, layer.color.b, layer.color.a],
        }))
        .filter((layer) => layer.color.every(Number.isFinite) && layer.color[3] > 0);

      const layers = normalizeTextShadowLayers(text);
      assertParity(layers, expectedRuntime, `text shadow layers ${text}`);

      const style = normalizeStyle({ textShadow: text });
      assertParity(style.textShadowRef, expectedRuntime, `normalizeStyle textShadowRef ${text}`);
    }

    assert.deepEqual(normalizeTextShadowLayers('none'), [], 'none short-circuits to []');
    // Invalid CSS / spread / inset / % length keep existing [] semantics.
    assert.deepEqual(normalizeTextShadowLayers('not a shadow'), [], 'invalid shadow -> []');
    assert.deepEqual(normalizeTextShadowLayers('1px 2px 3px 4px red'), [], 'spread rejected for text-shadow');
    assert.deepEqual(normalizeTextShadowLayers('inset 1px 2px 3px red'), [], 'inset rejected for text-shadow');
    assert.deepEqual(normalizeTextShadowLayers('10% 2px 3px red'), [], '% length rejected for text-shadow');
  });

  assert.ok(counts[SHADOW_EXPORT] > 0, `shadow kernel spy called (got ${counts[SHADOW_EXPORT]})`);
});

test('M564 font-style parser routes to kernel: normalizeStyle extras paths match adapter.parseFontStyle for italic/oblique/etc.', () => {
  const counts = zeroCounts();
  const adapter = createValueCoreAdapter({
    exports: makeSpyExports(counts),
    memory: realExports.memory,
  });

  withProvider(adapter, () => {
    const cases = [
      'normal',
      'italic',
      'ITALIC',
      'oblique',
      'oblique 10deg',
      'oblique -15deg',
      'oblique 0.5turn',
      'ObLiQuE 14deg',
      'oblique foo',
      'bold',
      'normal 10deg',
    ];

    for (const value of cases) {
      const direct = realAdapter.parseFontStyle(value);
      const expected = direct === 'normal' || direct === 'italic' || direct === 'oblique' ? direct : 'normal';

      assert.equal(
        normalizeStyle(null, undefined, { fontStyle: value }).fontStyle,
        expected,
        `extras fontStyle ${value}`,
      );
      assert.equal(
        normalizeStyle({}, undefined, { font_style: value }).fontStyle,
        expected,
        `extras font_style ${value}`,
      );
    }

    // Style-owned explicit `fontStyle` is pre-normalized verbatim on the plain path
    // (pre-existing contract); decoration/selection/fontStyle adapter calls come
    // from the extras path above. Direct adapter outcome sanity anchors:
    assert.equal(realAdapter.parseFontStyle('italic'), 'italic');
    assert.equal(realAdapter.parseFontStyle('oblique 12deg'), 'oblique');
  });

  assert.ok(counts[FONT_STYLE_EXPORT] > 0, `font-style kernel spy called (got ${counts[FONT_STYLE_EXPORT]})`);
});

test('M564 all four kernel spies fire and results match adapter direct calls across combined exported entry points', () => {
  const counts = zeroCounts();
  const adapter = createValueCoreAdapter({
    exports: makeSpyExports(counts),
    memory: realExports.memory,
  });

  withProvider(adapter, () => {
    const colorDirect = realAdapter.parseColor('color-mix(in srgb, red 25%, blue 75%)');
    const deco = normalizeTextDecoration('underline solid 3px color-mix(in srgb, red 25%, blue 75%)', { fontSize: 16 });
    assertParity(deco.color, rgbaFromObject(colorDirect), 'combined deco color');
    assert.equal(deco.thickness, 3, 'combined deco length');

    const shadowDirect = realAdapter.parseShadowList(
      '0 0 12px rgba(1, 2, 3, 0.5), 2px 4px 6px #00ff00',
      { currentColor: { r: 0, g: 0, b: 0, a: 1 } },
    );
    const shadowOut = normalizeTextShadowLayers('0 0 12px rgba(1, 2, 3, 0.5), 2px 4px 6px #00ff00');
    assert.equal(shadowOut.length, shadowDirect.length, 'multi-shadow count matches direct');
    for (let i = 0; i < shadowDirect.length; i += 1) {
      assertParity(shadowOut[i].color, rgbaFromObject(shadowDirect[i].color), `multi-shadow color ${i}`);
    }

    const fontDirect = realAdapter.parseFontStyle('oblique 20deg');
    assert.equal(normalizeStyle(null, undefined, { fontStyle: 'oblique 20deg' }).fontStyle, fontDirect);
    assert.equal(normalizeStyle(null, undefined, { fontStyle: 'italic' }).fontStyle, 'italic');
  });

  for (const name of SPY_EXPORTS) {
    assert.ok(counts[name] > 0, `kernel spy ${name} must be called (>0), got ${counts[name]}`);
  }
});

test('M564 unbound adapter fails closed with typed ValueCoreAdapterError across all four parsers (no JS fallback)', () => {
  const unboundCases = [
    ['parseColor via normalizeTextDecoration', () => normalizeTextDecoration('underline #ff0000')],
    ['parseColor via normalizeSelectionStyle', () => normalizeSelectionStyle('background-color: #ff0000')],
    ['parseColor via cloneSelectionStyle', () => cloneSelectionStyle({ backgroundColor: '#ff0000' })],
    ['parseColor via normalizeStyle selection', () => normalizeStyle({ selectionStyle: { backgroundColor: '#ff0000' } })],
    ['parseColor via normalizeStyle textDecoration', () => normalizeStyle({ textDecoration: 'underline #ff0000' })],
    ['parseColor via mergeV2HostExtrasFields', () => mergeV2HostExtrasFields({ fontSize: 16 }, { textDecoration: 'underline #ff0000' }, null)],
    ['parseColor via resolveDecorationForPaint', () => resolveDecorationForPaint('underline #ff0000', null, 16, 16, [0, 0, 0, 1], null)],
    ['parseLength via resolveBoxRadii', () => resolveBoxRadii({ radiusRaw: '12px' }, { w: 100, h: 50 }, {})],
    ['parseLength via shadowHasPercentageLength', () => shadowHasPercentageLength('10% 2px 3px red')],
    ['parseShadowList via normalizeTextShadowLayers', () => normalizeTextShadowLayers('1px 2px 3px red')],
    ['parseShadowList via normalizeTextShadowLayers percent', () => normalizeTextShadowLayers('10% 2px 3px red')],
    ['parseShadowList via normalizeStyle textShadow', () => normalizeStyle({ textShadow: '1px 2px 3px red' })],
    ['parseFontStyle via normalizeStyle extras italic', () => normalizeStyle(null, undefined, { fontStyle: 'italic' })],
    ['parseFontStyle via normalizeStyle extras oblique', () => normalizeStyle({}, undefined, { font_style: 'oblique 10deg' })],
    ['parseFontStyle via normalizeBoxExtras-style merge', () => normalizeStyle({ textShadowRef: [] }, undefined, { fontStyle: 'oblique' })],
  ];

  withProvider(null, () => {
    for (const [label, fn] of unboundCases) {
      assert.throws(fn, isUnboundError, `${label} must throw typed ValueCoreAdapterError when unbound`);
    }
    // Provider function returning null also resolves to an unbound adapter -> fail closed.
    setValueCoreAdapterProvider(() => null);
    assert.throws(() => normalizeTextShadowLayers('1px 2px 3px red'), isUnboundError, 'null-returning provider fails closed');
    assert.throws(() => normalizeStyle(null, undefined, { fontStyle: 'italic' }), isUnboundError, 'null-returning provider fontStyle fails closed');
  });

  // Recovery after restoring a bound adapter: results work again.
  withProvider(realAdapter, () => {
    assert.equal(normalizeStyle(null, undefined, { fontStyle: 'italic' }).fontStyle, 'italic');
    assert.equal(normalizeTextShadowLayers('1px 2px 3px red')[0].x, 1);
  });
});

test('M564 status 11 + error_code 11 fault injection on each of the 4 functions propagates ValueCoreAdapterError out of exported entry points', () => {
  let faultStatus = 0;

  const faultCases = [
    {
      name: COLOR_EXPORT,
      entries: [
        ['normalizeTextDecoration color', () => normalizeTextDecoration('underline #ff0000')],
        ['normalizeTextDecoration shorthand color', () => normalizeTextDecoration('underline 2px #ff0000')],
        ['normalizeSelectionStyle background', () => normalizeSelectionStyle('background-color: #ff0000')],
        ['normalizeSelectionStyle color', () => normalizeSelectionStyle('color: #00ff00')],
        ['cloneSelectionStyle', () => cloneSelectionStyle({ backgroundColor: '#ff0000' })],
        ['normalizeStyle selectionStyle', () => normalizeStyle({ selectionStyle: 'background-color: #ff0000' })],
        ['normalizeStyle textDecoration', () => normalizeStyle({ textDecoration: 'underline #ff0000' })],
        ['mergeV2HostExtrasFields textDecoration', () => mergeV2HostExtrasFields({ fontSize: 16 }, { textDecoration: 'underline #ff0000' }, null)],
        ['mergeV2HostExtrasFields selectionStyle', () => mergeV2HostExtrasFields({ selectionStyle: null }, { selectionStyle: 'background-color: #ff0000' }, null)],
        ['resolveDecorationForPaint', () => resolveDecorationForPaint('underline #ff0000', null, 16, 16, [0, 0, 0, 1], null)],
      ],
    },
    {
      name: LENGTH_EXPORT,
      entries: [
        ['resolveBoxRadii string', () => resolveBoxRadii({ radiusRaw: '12px' }, { w: 100, h: 50 }, {})],
        ['resolveBoxRadii corner array', () => resolveBoxRadii({ radiusRaw: ['12px', '12px', '12px', '12px'] }, { w: 100, h: 50 }, {})],
        ['shadowHasPercentageLength px', () => shadowHasPercentageLength('1px 2px 3px red')],
        ['normalizeTextDecoration thickness', () => normalizeTextDecoration({ lines: ['underline'], textDecorationThickness: '2px' })],
        ['normalizeTextDecoration shorthand length', () => normalizeTextDecoration('underline solid 2px #ff0000')],
        ['normalizeStyle textDecoration length', () => normalizeStyle({ textDecoration: { lines: ['underline'], textDecorationThickness: '2px' } })],
      ],
    },
    {
      name: SHADOW_EXPORT,
      entries: [
        ['normalizeTextShadowLayers css string', () => normalizeTextShadowLayers('1px 2px 3px red')],
        ['normalizeStyle textShadow string', () => normalizeStyle({ textShadow: '1px 2px 3px red' })],
        ['normalizeStyle textShadows alias', () => normalizeStyle({ textShadows: '2px 4px 6px blue' })],
      ],
    },
    {
      name: FONT_STYLE_EXPORT,
      entries: [
        ['normalizeStyle extras fontStyle italic', () => normalizeStyle(null, undefined, { fontStyle: 'italic' })],
        ['normalizeStyle extras font_style oblique', () => normalizeStyle({}, undefined, { font_style: 'oblique 10deg' })],
        ['normalizeStyle raw extras fontStyle', () => normalizeStyle({ fontSize: 16 }, undefined, { fontStyle: 'oblique 12deg' })],
      ],
    },
  ];

  for (const { name, entries } of faultCases) {
    const counts = zeroCounts();
    const faultExports = makeFaultExports(name, () => faultStatus, counts);
    const faultAdapter = createValueCoreAdapter({
      exports: faultExports,
      memory: realExports.memory,
    });

    faultStatus = 11;
    withProvider(faultAdapter, () => {
      for (const [label, fn] of entries) {
        assert.throws(fn, isOobStatus11, `status 11 OOB on ${name} propagates out of ${label}`);
      }
    });
    assert.ok(counts[name] > 0, `fault stub ${name} was invoked`);
    faultStatus = 0;
  }

  faultStatus = 0;
});
