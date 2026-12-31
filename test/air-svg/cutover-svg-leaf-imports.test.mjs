/**
 * M583: svg-query leaf imports and svg-core-adapter V4 constant removal.
 *
 * Source + runtime checks that svg-query.mjs imports STYLE_V2_PAINT_WORD from
 * air-contracts/style-side-tables-core.mjs and matchesMedia from
 * air-style/media-query.mjs (zero references to style-record-v2-emit.mjs or
 * resolver.mjs), that svg-core-adapter.mjs no longer exports
 * SVG_CORE_CORE_ABI_VERSION_V4, and that real svg-query behavior (matchesMedia
 * media filtering, STYLE_V2_PAINT_WORD color slots, kernel-routed helpers and
 * serializeSvgNode on the configured dist-v5 core) works unchanged.
 */

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { STYLE_RECORD_V2_STRIDE_WORDS } from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import * as sq from '../../src/air-svg/svg-query.mjs';
import * as sc from '../../src/air-svg/svg-core-adapter.mjs';
import { serializeSvgNode } from '../../src/air-svg/svg-serialize.mjs';

const SVG_QUERY_PATH = new URL('../../src/air-svg/svg-query.mjs', import.meta.url);
const SVG_CORE_ADAPTER_PATH = new URL('../../src/air-svg/svg-core-adapter.mjs', import.meta.url);
const CORE_WASM_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);

const EXPECTED_SVG_QUERY_EXPORTS = [
  'ALLOWED_XML_ATTRS', 'ATTR_ESCAPE_MAP', 'BACKGROUND_SYNTH_NAMES', 'BAKE_PROPS', 'BAKE_PROPS_LIST',
  'CSS_DECL_SAFE_NOSCAN_RE', 'CSS_INITIAL_VALUES', 'CSS_PAINT_SAFE_NOSCAN_RE', 'CSS_PRESENTATION_ATTRS',
  'CSS_PROP_NAME_RE', 'CUSTOM_PROPS', 'CUSTOM_PROP_NAME_RE', 'DEFAULT_COLOR', 'DEFAULT_RESOLVER_VIEWPORT',
  'DROP_TAGS', 'INHERITABLE_BAKE_PROPS', 'INLINE_ATTR_FOLD_PROPS', 'KEYWORD_ONLY_PROPS', 'LOWER_VENDOR_STYLE_RE',
  'MAX_DEPTH', 'OPACITY_PROPS', 'PAINT_ALPHA_PAIRS', 'PAINT_ALPHA_PROPS', 'PAINT_FALLBACK_FN_NAMES',
  'PAINT_FALLBACK_WIDE_KEYWORDS', 'PAR_ALIGN_RE', 'PRESENTATION_CAMEL_NAMES', 'PRESENTATION_PLUS_EXTRA_PROPS',
  'PRESENTATION_PROPS', 'RECORD_NORMALIZED', 'RECORD_OPACITY_CASCADE', 'RESET_CAPABLE_PROPS',
  'RESET_EXTRA_INITIAL_VALUES', 'RESET_NON_INHERITED_PROPS', 'RESOLVED_DIRECT_CASCADES',
  'RESOLVED_EXTRA_PROPS', 'RESOLVED_KEYWORD_PROPS', 'RESOLVED_RESETS', 'RESOLVED_URL_PROPS',
  'RESOURCE_FN_NAMES', 'STRICT_VAR_PROPS', 'STYLE_VAR_PROPS', 'SVG_ELEMENT_ALLOWLIST', 'SVG_LOCAL_NAME_RE',
  'SVG_QUERY_HEADER_WORDS', 'SVG_QUERY_KERNEL_ABI_VERSION', 'SVG_QUERY_KERNEL_REQUIRED_FUNCTIONS',
  'SVG_QUERY_MAGIC', 'SVG_QUERY_MAX_INPUT_BYTES', 'SVG_QUERY_NO_STRING', 'SVG_QUERY_OP', 'SVG_QUERY_STATUS',
  'SVG_QUERY_VERSION', 'SVG_TAG_CANONICAL_EXTRA', 'TEXT_ESCAPE_MAP', 'UNSAFE_ATTR_TOKEN_RE', 'URL_ATTRS',
  'VAR_TOKEN_RE', 'XLINK_NS', 'XML_ATTR_NAME_RE', 'allFiniteMatrix', 'analyzeCssTokens', 'attrEntries',
  'attrValueFor', 'backgroundShorthandWouldSynth', 'bakeCurrentColor', 'buildAttrMap', 'buildCustomScopeFor',
  'buildDeclIndex', 'childrenOf', 'clamp01', 'clearSvgQueryKernel', 'collectInlineDecls',
  'collectResolverCandidates', 'compareCascadeDecl', 'computeResolverDirectCascades',
  'computeResolverResets', 'configureSvgQueryKernel', 'configureSvgQueryKernelFromBinding',
  'consumeCssEscapeEnd', 'consumeCssIdentEnd', 'createSvgQueryKernelAdapter',
  'createSvgQueryKernelAdapterFromBinding', 'cssNewlineLengthAt', 'cssResourceFunctionsAreSafe',
  'cssWidthFromRaw', 'customScopeFor', 'decodeCssEscapes', 'decodeCssForScan', 'detectSvgQueryKernel',
  'encodeSvgQueryRequest', 'entriesStyleDecls', 'escapeAttr', 'escapeText', 'fallbackResolvesConcretely',
  'findMatchingParen', 'fmtDim', 'fmtMatrixNum', 'fmtNum', 'formatDecls', 'formatInheritedResetValue',
  'formatRecordColor', 'getSvgQueryKernel', 'hasOddTrailingBackslash', 'hasStructuralCssEscape',
  'hasUnclosedCssString', 'hasUnpairedSurrogate', 'hasXmlInvalidChar', 'hslChannelsToOpaqueRgb',
  'indexOfTopColon', 'indexOfTopLevelComma', 'isAllowedResourceBareToken', 'isCssIdentChar',
  'isCssIdentStartAt', 'isCssValidEscapeAt', 'isCurrentColorValue', 'isPaintServerProp',
  'isSafeAttrValue', 'isSafeAttrValueClean', 'isSafeDataFontUrl', 'isSafeDataImageUrl', 'isSafeFragmentUrl',
  'isSafeStyleUrlTarget', 'isSafeUrlAttrValue', 'isStructuralCssEscapeCode', 'isStyleRecord',
  'isStyleRecordV2', 'isSvgQueryKernelAdapter', 'isValidPaintFallbackToken', 'isValidStrictFoldValue',
  'isXmlNoncharacter', 'isXmlSafeBmpCode', 'lastValueOf', 'maskCssUrlTokens', 'matrixTransformAttr',
  'mergeCustomPropsIntoScope', 'nodeAttrValue', 'normalizeCascadePropName', 'normalizeColorCandidate',
  'normalizeResolved', 'normalizeResourceFunctionName', 'normalizeStyleProp', 'normalizeUrlProbe',
  'parAlignOffset', 'parseCssLengthPx', 'parseOpacityValue', 'parsePaintAlphaToken',
  'parsePreserveAspectRatio', 'parseStyleDecls', 'parseSvgLengthAttr', 'parseViewBox',
  'plainStyleObjectDecls', 'quotesOnlyInsideUrls', 'readResolverCascaded', 'readResolverEntry',
  'recordLengthPx', 'recoverPaintServerFallback', 'resolveElementTag', 'resolveInheritedResetValue',
  'resolveNestedViewport', 'resolveStyleFor', 'resolveVarTokenValue', 'resolveVarTokens',
  'resolvedCustomScopeFor', 'resolvedStyleSignature', 'resourceArgIsUnsafe', 'rewriteStylePaintFallbacks',
  'rewriteStyleVarTokens', 'rootColorFromPieces', 'rootEffectiveColor', 'rootEffectiveColorAndFill',
  'rootEffectiveFill', 'rootFillFromPieces', 'rootScopePieces', 'safeGet', 'sanitizeCssDeclarationValue',
  'sanitizeCssPaintValue', 'sanitizeFontFamilyValue', 'sanitizePaintServerValue',
  'sanitizeResolvedPresentationValue', 'sanitizeStyleDecls', 'scanCssUrls', 'splitOpaquePaintColor',
  'splitTopLevelSlash', 'stripCssComments', 'svgAspectRatioOf', 'svgCssWidthPxOf', 'svgIntrinsicSizeOf',
  'svgNestedViewportSize', 'svgToDataUrl', 'svgViewportTransform', 'tagLowerOf', 'textDataOf',
  'validateResourceFunctionArgs', 'viewportTransform', 'winnerOf', 'winningInlineDecl', 'xmlSafeText',
];

const EXPECTED_SVG_CORE_ADAPTER_EXPORTS = [
  'SVG_CORE_ABI_VERSION', 'SVG_CORE_ADAPTER_NAME', 'SVG_CORE_BACKEND', 'SVG_CORE_CAPABILITY',
  'SVG_CORE_CAP_SVG', 'SVG_CORE_CORE_ABI_VERSION', 'SVG_CORE_CORE_ABI_VERSION_V5',
  'SVG_CORE_CORE_SUPPORTED_ABI_VERSIONS', 'SVG_CORE_DECODE_ERROR', 'SVG_CORE_ERROR',
  'SVG_CORE_KNOWN_CAPABILITIES', 'SVG_CORE_KNOWN_CAPABILITIES_V4', 'SVG_CORE_KNOWN_CAPABILITIES_V5',
  'SVG_CORE_MAX_INPUT_BYTES', 'SVG_CORE_MAX_INPUT_WORDS', 'SVG_CORE_NAMESPACE', 'SVG_CORE_OPTION_ERROR',
  'SVG_CORE_OPTION_KEYS', 'SVG_CORE_QUERY_ABI_VERSION', 'SVG_CORE_QUERY_REQUIRED_FUNCTIONS',
  'SVG_CORE_REQUIRED_EXPORTS', 'SVG_CORE_REQUIRED_FUNCTIONS', 'SVG_CORE_STATUS', 'SvgCoreAdapterError',
  'clearConfiguredSvgCore', 'configureSvgCore', 'createSvgCoreAdapter', 'extractSvgCoreOptions',
  'getConfiguredSvgCore', 'isSvgCoreAdapter', 'resolveSvgCoreAdapter',
];

const coreBytes = readFileSync(CORE_WASM_URL);
const wasmModule = new WebAssembly.Module(coreBytes);
const wasmInstance = new WebAssembly.Instance(wasmModule, {});
const realExports = wasmInstance.exports;
const memory = realExports.memory;

// The VNode style proxy is kernel-only, so HTML inline-style parsing needs an
// inline core provider bound for the test scope (restored afterwards).
const initialInlineProvider = getInlineCoreAdapterProvider();
before(() => {
  setInlineCoreAdapterProvider(createInlineCoreAdapter({ exports: realExports, memory }));
});
after(() => {
  setInlineCoreAdapterProvider(initialInlineProvider);
});

function snapshotState() {
  return { configured: sc.getConfiguredSvgCore(), kernel: sq.getSvgQueryKernel() };
}

function restoreState(saved) {
  if (!saved) return;
  if (saved.configured !== null) {
    sc.configureSvgCore(saved.configured);
  } else {
    sc.clearConfiguredSvgCore();
  }
  if (sq.getSvgQueryKernel() !== saved.kernel) {
    sq.configureSvgQueryKernel(saved.kernel);
  }
}

function wrapExportsWithSpies() {
  const counts = Object.create(null);
  const exportsObj = {};
  for (const key of Object.keys(realExports)) {
    const value = realExports[key];
    if (typeof value !== 'function') {
      exportsObj[key] = value;
      continue;
    }
    counts[key] = 0;
    exportsObj[key] = (...args) => {
      counts[key] += 1;
      return value.apply(realExports, args);
    };
  }
  return { binding: { exports: exportsObj, memory }, counts };
}

test('M583 source checks: svg-query uses leaf imports only and V4 constant is gone', () => {
  const sqSource = readFileSync(SVG_QUERY_PATH, 'utf8');
  const scSource = readFileSync(SVG_CORE_ADAPTER_PATH, 'utf8');

  assert.equal(sqSource.includes('resolver.mjs'), false, 'svg-query.mjs has no resolver.mjs reference');
  assert.equal(
    sqSource.includes('style-record-v2-emit.mjs'),
    false,
    'svg-query.mjs has no style-record-v2-emit.mjs reference',
  );
  assert.match(
    sqSource,
    /import\s*\{\s*matchesMedia\s*\}\s*from\s*['"]\.\.\/air-style\/media-query\.mjs['"]/,
    'svg-query.mjs imports matchesMedia from media-query.mjs leaf',
  );
  assert.match(
    sqSource,
    /import\s*\{\s*STYLE_V2_PAINT_WORD\s*\}\s*from\s*['"]\.\.\/air-contracts\/style-side-tables-core\.mjs['"]/,
    'svg-query.mjs imports STYLE_V2_PAINT_WORD from style-side-tables-core.mjs leaf',
  );
  assert.equal(
    scSource.includes('SVG_CORE_CORE_ABI_VERSION_V4'),
    false,
    'svg-core-adapter.mjs has no SVG_CORE_CORE_ABI_VERSION_V4 reference',
  );
});

test('M583 runtime export surfaces and leaf module identity match', async () => {
  const mediaQueryMod = await import('../../src/air-style/media-query.mjs');
  const paintTablesMod = await import('../../src/air-contracts/style-side-tables-core.mjs');
  const resolverMod = await import('../../src/air-style/resolver.mjs');
  const emitMod = await import('../../src/air-style/style-record-v2-emit.mjs');

  assert.equal('SVG_CORE_CORE_ABI_VERSION_V4' in sc, false);
  assert.deepEqual(Object.keys(sq).sort(), EXPECTED_SVG_QUERY_EXPORTS);
  assert.deepEqual(Object.keys(sc).sort(), EXPECTED_SVG_CORE_ADAPTER_EXPORTS);
  assert.equal(EXPECTED_SVG_QUERY_EXPORTS.length, 198);
  assert.equal(EXPECTED_SVG_CORE_ADAPTER_EXPORTS.length, 31);

  assert.equal(typeof mediaQueryMod.matchesMedia, 'function');
  assert.equal(mediaQueryMod.matchesMedia, (await import('../../src/air-style/media-query.mjs')).matchesMedia);
  assert.equal(paintTablesMod.STYLE_V2_PAINT_WORD, (await import('../../src/air-contracts/style-side-tables-core.mjs')).STYLE_V2_PAINT_WORD);
  assert.equal(STYLE_V2_PAINT_WORD, paintTablesMod.STYLE_V2_PAINT_WORD);
  assert.equal(mediaQueryMod.matchesMedia, resolverMod.matchesMedia);
  assert.equal(paintTablesMod.STYLE_V2_PAINT_WORD, emitMod.STYLE_V2_PAINT_WORD);
});

test('M583 leaf matchesMedia and STYLE_V2_PAINT_WORD drive real svg-query helpers and dist-v5 core stays bound', () => {
  const prev = snapshotState();
  try {
    const { binding, counts } = wrapExportsWithSpies();
    const adapter = sc.configureSvgCore(binding);
    assert.ok(adapter);
    assert.equal(adapter.hasQueryKernel, true);
    assert.equal(sc.getConfiguredSvgCore(), adapter);
    assert.equal(sq.getSvgQueryKernel(), adapter.queryKernel);

    const doc = createVirtualDocument();
    const host = doc.createElement('div');
    host.innerHTML = '<svg viewBox="0 0 100 50" width="32" style="--paper: #f3ead8; color: var(--paper); fill: currentColor"><rect width="10" height="10"/></svg>';
    const svg = host.firstChild;
    const rect = svg.firstChild;
    assert.ok(rect);

    const maxWidthAst = parseSelectorList('rect');
    const resolver = {
      _rules: [
        {
          media: '(max-width: 10px)',
          ast: maxWidthAst,
          declarations: [{ prop: 'fill', value: '#112233' }],
          order: 1,
        },
        {
          media: '(min-width: 1px)',
          ast: maxWidthAst,
          declarations: [{ prop: 'fill', value: '#445566' }],
          order: 2,
        },
      ],
      _cache: new Map(),
    };
    const candidates = sq.collectResolverCandidates(resolver, rect, []);
    assert.deepEqual(candidates.map((c) => [c.prop, c.value]), [['fill', '#112233']]);

    const rec = new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS);
    const f32 = new Float32Array(rec.buffer);
    f32[STYLE_V2_PAINT_WORD.COLOR_R] = 0.2;
    f32[STYLE_V2_PAINT_WORD.COLOR_G] = 0.4;
    f32[STYLE_V2_PAINT_WORD.COLOR_B] = 0.6;
    f32[STYLE_V2_PAINT_WORD.COLOR_A] = 0.5;
    assert.equal(sq.formatRecordColor(rec), 'rgba(51, 102, 153, 0.5)');
    f32[STYLE_V2_PAINT_WORD.COLOR_A] = 1;
    assert.equal(sq.formatRecordColor(rec), 'rgb(51, 102, 153)');

    const beforeRun = counts.air_svg_query_run || 0;
    const beforeEnsure = counts.air_svg_query_input_ensure || 0;
    assert.equal(sq.resolveVarTokens('var(--paper)', new Map([['--paper', '#f3ead8']])), '#f3ead8');
    assert.ok((counts.air_svg_query_run || 0) > beforeRun, 'resolveVarTokens called air_svg_query_run');
    assert.ok((counts.air_svg_query_input_ensure || 0) > beforeEnsure, 'resolveVarTokens called air_svg_query_input_ensure');

    const beforeSizeRun = counts.air_svg_query_run || 0;
    assert.deepEqual(sq.svgIntrinsicSizeOf(svg), { width: 32, height: 16 });
    assert.ok((counts.air_svg_query_run || 0) > beforeSizeRun, 'svgIntrinsicSizeOf called air_svg_query_run');

    const beforeSerialize = counts.air_svg_serialize || 0;
    const markup = serializeSvgNode(svg, { resolveStyle: () => ({ color: '#123456' }) });
    assert.equal(typeof markup, 'string');
    assert.ok(markup.startsWith('<svg'), 'serialized output starts with <svg');
    assert.ok(markup.includes('color="#123456"'), 'serialized output carries resolved color');
    assert.equal((counts.air_svg_serialize || 0) - beforeSerialize, 1, 'serializeSvgNode called air_svg_serialize once');
  } finally {
    restoreState(prev);
  }
});
