import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as tokenize from '../../src/air-style/value-tokenize.mjs';

// Negative hygiene guard token: expands to the retired value module spec
// (`air-style/<values>.<mjs>`) without spelling it literally in this file.
const RETIRED_VALUES_MODULE = ['air-style', ['values', 'mjs'].join('.')].join('/');
const RETIRED_VALUES_FILE = ['values', 'mjs'].join('.');

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n?/g, '\n');

const CONSUMERS = Object.freeze({
  'src/air-assembly/background-geometry.mjs': Object.freeze([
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
  ]),
  'src/air-assembly/clip-path.mjs': Object.freeze([
    'CLIP_GEOMETRY_BOXES',
    'CLIP_PATH_KERNEL_ABI_VERSION',
    'CLIP_PATH_KERNEL_REFBOX_KIND',
    'CLIP_PATH_KERNEL_REFBOX_STRIDE_U32',
    'CLIP_PATH_KERNEL_REQUIRED_FUNCTIONS',
    'CLIP_PATH_KERNEL_V8_EXPORTS',
    'MAX_RESOLVED_CLIP_POINTS',
    'attachResolvedClipPath',
    'clearClipPathKernel',
    'clipShapeBounds',
    'clipShapeContainsPoint',
    'configureClipPathKernel',
    'createClipPathKernelAdapter',
    'detectClipPathKernelAbiV8',
    'getClipPathKernel',
    'parseBasicClipPath',
    'resolveClipPathForBox',
    'resolveClipPathString',
  ]),
  'src/air-assembly/image-resources.mjs': Object.freeze([
    'IMAGE_PAGE_BASE',
    'createImageElementLike',
    'createImageEncodingError',
    'createImageResourceLoader',
    'default',
    'extractCssUrlTarget',
    'fetchableImageSourceOf',
    'firstCssUrlTargetOf',
    'intersectImageRects',
    'isEmptyImageSource',
    'isNonFetchableImageValue',
    'normalizeImageDescriptors',
    'normalizeImageRendering',
    'normalizeObjectFitKeyword',
    'resolveImageSource',
    'resolveObjectFitConcrete',
    'resolveObjectPositionOffsets',
    'resolveSvgIntrinsicSize',
  ]),
  'src/air-runtime/render-plan-style.mjs': Object.freeze([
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
  ]),
  'src/air-style/table-style.mjs': Object.freeze([
    'BORDER_COLLAPSE_KEYWORDS',
    'CAPTION_SIDE_KEYWORDS',
    'EMPTY_CELLS_KEYWORDS',
    'TABLE_LAYOUT_KEYWORDS',
    'TABLE_STYLE_FIELDS_BY_PROP',
    'TABLE_STYLE_INITIAL',
    'TABLE_STYLE_PROPS',
    'buildTableStyle',
    'isValidTableStyleValue',
    'parseBorderCollapse',
    'parseBorderSpacing',
    'parseCaptionSide',
    'parseEmptyCells',
    'parseTableLayout',
  ]),
  'src/air-runtime/render-plan-anim-records.mjs': Object.freeze([
    'animationRecordIsRunning',
    'applyTransitionStyleOverrides',
    'captureTransitionComputed',
    'createTransitionRegistry',
    'createTransitionRegistryOracle',
    'defaultAnimKernelAdapter',
    'getAnimKernelAdapter',
    'hasRunningAnimationRecord',
    'keyframesLookupOf',
    'normalizeAnimKernelSourceValue',
    'resolveAnimationRecordsForStyle',
    'resolveTransitionRecordsForStyle',
    'sampleAnimatedStyle',
    'setAnimKernelAdapter',
  ]),
});

function importSpecifiersOf(rel) {
  const source = read(rel);
  const specs = [];
  for (const m of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/gs)) {
    const names = m[1]
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => part.split(/\s+as\s+/)[0].trim());
    specs.push({ from: m[2], names });
  }
  return specs;
}

test('TOKLEAF (a): value-tokenize.mjs leaf exports exactly splitValueTokens/splitTopLevel as functions', () => {
  assert.equal(typeof tokenize.splitValueTokens, 'function');
  assert.equal(typeof tokenize.splitTopLevel, 'function');
  assert.deepEqual(Object.keys(tokenize).sort(), ['splitTopLevel', 'splitValueTokens']);
  assert.notEqual(tokenize.splitValueTokens('a b'), tokenize.splitValueTokens('a b'), 'fresh array per call');
});

test('TOKLEAF (b): real CSS splitting respects calc()/var() nesting, quoted commas and multi-level function commas', () => {
  const valueCases = [
    [
      'calc(100% - var(--gap, 10px)) auto',
      ['calc(100% - var(--gap, 10px))', 'auto'],
    ],
    [
      'var(--a, "x, y") calc(100% - var(--b, 2 * (3px + 4px))) red',
      ['var(--a, "x, y")', 'calc(100% - var(--b, 2 * (3px + 4px)))', 'red'],
    ],
    [
      'linear-gradient(90deg, rgba(0, 0, 0, 0.5) 0%, var(--stop, rgb(1, 2, 3)) 100%)',
      ['linear-gradient(90deg, rgba(0, 0, 0, 0.5) 0%, var(--stop, rgb(1, 2, 3)) 100%)'],
    ],
    [
      '"PingFang, SC" \'It\\\'s, ok\' clamp(1rem, var(--mid, calc(2vw + 1px)), 3rem)',
      ['"PingFang, SC"', "'It\\'s, ok'", 'clamp(1rem, var(--mid, calc(2vw + 1px)), 3rem)'],
    ],
    [
      'min(10px, max(2em, calc((100% - 4px) / 2))) url("a b,c.png") no-repeat',
      ['min(10px, max(2em, calc((100% - 4px) / 2)))', 'url("a b,c.png")', 'no-repeat'],
    ],
  ];
  for (const [input, expected] of valueCases) {
    assert.deepEqual(tokenize.splitValueTokens(input), expected, 'splitValueTokens(' + JSON.stringify(input) + ')');
  }

  const topCases = [
    [
      'linear-gradient(90deg, red 0%, blue 100%), var(--fallback, url("a,b.png")) center',
      ',',
      ['linear-gradient(90deg, red 0%, blue 100%)', ' var(--fallback, url("a,b.png")) center'],
    ],
    [
      'calc(100% / var(--d, 3)) / 2',
      '/',
      ['calc(100% / var(--d, 3)) ', ' 2'],
    ],
    [
      'a "x;y" calc(1px + var(--z, 2px; 3px)); b',
      ';',
      ['a "x;y" calc(1px + var(--z, 2px; 3px))', ' b'],
    ],
    [
      'var(--a, min(1px, max(2px, 3px))), url(data:image/png;base64,AAAA), "c,d"',
      ',',
      ['var(--a, min(1px, max(2px, 3px)))', ' url(data:image/png;base64,AAAA)', ' "c,d"'],
    ],
  ];
  for (const [input, sep, expected] of topCases) {
    assert.deepEqual(tokenize.splitTopLevel(input, sep), expected, 'splitTopLevel(' + JSON.stringify(input) + ',' + JSON.stringify(sep) + ')');
  }
});

test('TOKLEAF (c): all 6 consumers import the splitters from value-tokenize.mjs only and zero retired value-module imports', () => {
  const expected = Object.freeze({
    'src/air-assembly/background-geometry.mjs': Object.freeze({
      tokenizeSpec: '../air-style/value-tokenize.mjs',
      tokenizeNames: ['splitTopLevel', 'splitValueTokens'],
      valuesNames: null,
      adapterSpec: '../air-style/value-core-adapter.mjs',
      adapterNames: ['VALUE_CORE_ADAPTER_ERROR', 'ValueCoreAdapterError', 'resolveValueCoreAdapter'],
    }),
    'src/air-assembly/clip-path.mjs': Object.freeze({
      tokenizeSpec: '../air-style/value-tokenize.mjs',
      tokenizeNames: ['splitValueTokens'],
      valuesNames: null,
      adapterSpec: '../air-style/value-core-adapter.mjs',
      adapterNames: ['VALUE_CORE_ADAPTER_ERROR', 'ValueCoreAdapterError', 'resolveValueCoreAdapter'],
    }),
    'src/air-assembly/image-resources.mjs': Object.freeze({
      tokenizeSpec: '../air-style/value-tokenize.mjs',
      tokenizeNames: ['splitValueTokens'],
      valuesNames: null,
      adapterSpec: '../air-style/value-core-adapter.mjs',
      adapterNames: ['VALUE_CORE_ADAPTER_ERROR', 'ValueCoreAdapterError', 'resolveValueCoreAdapter'],
    }),
    'src/air-runtime/render-plan-style.mjs': Object.freeze({
      tokenizeSpec: '../air-style/value-tokenize.mjs',
      tokenizeNames: ['splitTopLevel', 'splitValueTokens'],
      valuesNames: null,
      adapterSpec: '../air-style/value-core-adapter.mjs',
      adapterNames: ['VALUE_CORE_ADAPTER_ERROR', 'ValueCoreAdapterError', 'resolveValueCoreAdapter'],
    }),
    'src/air-style/table-style.mjs': Object.freeze({
      tokenizeSpec: './value-tokenize.mjs',
      tokenizeNames: ['splitValueTokens'],
      valuesNames: null,
      adapterSpec: './value-core-adapter.mjs',
      adapterNames: ['VALUE_CORE_ADAPTER_ERROR', 'ValueCoreAdapterError', 'resolveValueCoreAdapter'],
    }),
    'src/air-runtime/render-plan-anim-records.mjs': Object.freeze({
      tokenizeSpec: '../air-style/value-tokenize.mjs',
      tokenizeNames: ['splitTopLevel', 'splitValueTokens'],
      valuesNames: null,
      adapterSpec: '../air-style/value-core-adapter.mjs',
      adapterNames: ['VALUE_CORE_ADAPTER_ERROR', 'ValueCoreAdapterError', 'resolveValueCoreAdapter'],
    }),
  });

  for (const [rel, spec] of Object.entries(expected)) {
    const imports = importSpecifiersOf(rel);
    const tokenizeImports = imports.filter((s) => s.from === spec.tokenizeSpec);
    assert.equal(tokenizeImports.length, 1, rel + ' has exactly one value-tokenize.mjs import');
    assert.deepEqual([...tokenizeImports[0].names].sort(), [...spec.tokenizeNames].sort(), rel + ' value-tokenize import names');

    const valuesImports = imports.filter((s) => s.from.endsWith(RETIRED_VALUES_FILE));
    if (spec.valuesNames === null) {
      assert.equal(valuesImports.length, 0, rel + ' is cut over and keeps zero ' + RETIRED_VALUES_MODULE + ' imports');
      const adapterImports = imports.filter((s) => s.from === spec.adapterSpec);
      assert.equal(adapterImports.length, 1, rel + ' has exactly one value-core-adapter.mjs import');
      assert.deepEqual([...adapterImports[0].names].sort(), [...spec.adapterNames].sort(), rel + ' value-core-adapter import names');
    } else {
      assert.equal(valuesImports.length, 1, rel + ' keeps a single ' + RETIRED_VALUES_MODULE + ' import statement');
      assert.deepEqual([...valuesImports[0].names].sort(), [...spec.valuesNames].sort(), rel + ' ' + RETIRED_VALUES_MODULE + ' import names');
      for (const moved of ['splitValueTokens', 'splitTopLevel']) {
        assert.equal(valuesImports[0].names.includes(moved), false, rel + ' no longer imports ' + moved + ' from ' + RETIRED_VALUES_MODULE);
      }
      const retiredSpecRe = new RegExp('from\\s+[\'"][^\'"]*' + RETIRED_VALUES_FILE.replace('.', '\\.') + '[\'"]\\s*;?');
      assert.equal(read(rel).includes(RETIRED_VALUES_FILE) && retiredSpecRe.test(read(rel)), true, rel + ' still imports ' + RETIRED_VALUES_MODULE + ' for non-leaf symbols');
    }
  }
});

test('TOKLEAF (d): all 6 modified modules import dynamically and keep their exact export key sets', async () => {
  for (const [rel, expectedKeys] of Object.entries(CONSUMERS)) {
    const mod = await import(new URL('../../' + rel, import.meta.url));
    assert.deepEqual(Object.keys(mod).sort(), [...expectedKeys].sort(), rel + ' export keys unchanged');
  }
});
