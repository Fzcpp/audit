import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const PATHS = Object.freeze({
  styleContract: join(ROOT, 'src', 'air-contracts', 'style-contract.mjs'),
  sideRecords: join(ROOT, 'src', 'air-contracts', 'side-records.mjs'),
  values: join(ROOT, 'src', 'air-style', 'values.mjs'),
  renderPlanStyle: join(ROOT, 'src', 'air-runtime', 'render-plan-style.mjs'),
});

const KEYWORD_NAMES = Object.freeze([
  'OVERFLOW_WRAP_KEYWORDS',
  'WHITE_SPACE_KEYWORDS',
  'WORD_BREAK_KEYWORDS',
]);

const EXPECTED_KEYWORDS = Object.freeze({
  WHITE_SPACE_KEYWORDS: Object.freeze(['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line', 'break-spaces']),
  WORD_BREAK_KEYWORDS: Object.freeze(['normal', 'break-all', 'keep-all', 'break-word']),
  OVERFLOW_WRAP_KEYWORDS: Object.freeze(['normal', 'break-word', 'anywhere']),
});

const BASE_STYLE_CONTRACT_KEYS = Object.freeze([
  'ALIGN',
  'AUX_NONE',
  'BORDER_STYLE',
  'BOX_SIZING',
  'DISPLAY',
  'FLEX_DIRECTION',
  'FLEX_WRAP',
  'GRID_AUTO_FLOW',
  'GRID_TRACK_KIND',
  'JUSTIFY',
  'OVERFLOW',
  'POINTER_EVENTS',
  'POSITION',
  'TEXT_ALIGN',
  'TEXT_TRANSFORM',
  'TRANSFORM_ORIGIN',
  'UNIT',
  'VISIBILITY',
  'WHITE_SPACE',
]);

const BASE_SIDE_RECORDS_KEYS = Object.freeze([
  'ANIMATION_DEFAULT',
  'ANIMATION_DIRECTION_KEYWORDS',
  'ANIMATION_FIELDS',
  'ANIMATION_FILL_MODE_KEYWORDS',
  'ANIMATION_LONGHAND_PROPS',
  'ANIMATION_PLAY_STATE_KEYWORDS',
  'ANIMATION_STYLE_FIELDS',
  'BACKGROUND_CLIP_KEYWORDS',
  'BACKGROUND_POSITION_KEYWORDS',
  'BACKGROUND_SIZE_KEYWORDS',
  'BACKGROUND_TOKEN_FIELDS',
  'BORDER_COLLAPSE_KEYWORDS',
  'BOX_EXTRAS_FIELDS',
  'CAPTION_SIDE_KEYWORDS',
  'CLIP_GEOMETRY_FIELDS',
  'EMPTY_CELLS_KEYWORDS',
  'FONT_STYLE_KEYWORDS',
  'FONT_VARIANT_NUMERIC_KEYWORDS',
  'GRID_STYLE_DEFAULT',
  'GRID_STYLE_FIELDS',
  'GRID_TRACK_KIND_NAMES',
  'OBJECT_FIT_KEYWORDS',
  'OVERFLOW_WRAP_KEYWORDS',
  'RETIRED_BOX_EXTRAS_FIELDS',
  'SHADOW_LAYER_COLOR_FIELDS',
  'SHADOW_LAYER_FIELDS',
  'TABLE_LAYOUT_KEYWORDS',
  'TABLE_STYLE_DEFAULT',
  'TABLE_STYLE_FIELDS',
  'TEXT_STROKE_ABSENT',
  'TEXT_STROKE_COLOR_FIELDS',
  'TEXT_STROKE_DEFAULT',
  'TEXT_STROKE_FIELDS',
  'TIMING_FUNCTION_KEYWORDS',
  'TRANSFORM_ORIGIN_BOX_EXTRAS_FIELD',
  'TRANSFORM_ORIGIN_FIELDS',
  'TRANSITION_DEFAULT',
  'TRANSITION_FIELDS',
  'TRANSITION_LONGHAND_PROPS',
  'WHITE_SPACE_KEYWORDS',
  'WORD_BREAK_KEYWORDS',
  'isShorthand',
  'parseTextOverflow',
  'shorthandLonghands',
  'validateAnimationRecord',
  'validateAnimationRecords',
  'validateAnimationStyleRecord',
  'validateBackgroundPositionRecord',
  'validateBackgroundSizeRecord',
  'validateBoxExtrasRecord',
  'validateClipBoxRecord',
  'validateClipGeometryRecord',
  'validateClipPathRecord',
  'validateFilterChainRecord',
  'validateFilterFunctionRecord',
  'validateFontVariantNumericRecord',
  'validateGridStyleRecord',
  'validateObjectFitRecord',
  'validateObjectPositionRecord',
  'validateResolvedClipPathRecord',
  'validateShadowLayerRecord',
  'validateShadowLayersRecord',
  'validateTableStyleRecord',
  'validateTextStrokeRecord',
  'validateTransformOriginRecord',
  'validateTransitionRecord',
  'validateTransitionRecords',
]);

const BASE_VALUES_KEYS = Object.freeze([
  'ANIMATION_LONGHAND_PROPS',
  'COLOR_FUNCTION_NAMES',
  'CSS_TRANSFORM_DETERMINANT_EPSILON',
  'CSS_TRANSFORM_IDENTITY',
  'CSS_TRANSFORM_ZERO_EPSILON',
  'ISOLATION_INITIAL',
  'ISOLATION_KEYWORDS',
  'ISOLATION_PROPS',
  'LOGICAL_BACKGROUND_LONGHANDS',
  'LOGICAL_LONGHAND_PROPS',
  'LOGICAL_SHORTHAND_PROPS',
  'LOGICAL_WROTE_SIDES',
  'MIX_BLEND_MODE_INITIAL',
  'MIX_BLEND_MODE_KEYWORDS',
  'MIX_BLEND_MODE_PROPS',
  'NAMED_COLORS',
  'OVERFLOW_WRAP_KEYWORDS',
  'SHORTHAND_PROPS',
  'SYSTEM_COLORS',
  'TEXT_DECORATION_INITIAL',
  'TEXT_DECORATION_LINE_KEYWORDS',
  'TEXT_DECORATION_PROPS',
  'TEXT_OVERFLOW_CLIP',
  'TEXT_OVERFLOW_ELLIPSIS',
  'TEXT_OVERFLOW_INITIAL',
  'TEXT_OVERFLOW_KEYWORDS',
  'TEXT_OVERFLOW_PROPS',
  'TRANSITION_LONGHAND_PROPS',
  'VAR_MAX_DEPTH',
  'WHITE_SPACE_KEYWORDS',
  'WORD_BREAK_KEYWORDS',
  'applyCssTransformMatrix',
  'applyCssTransformPercent',
  'composeCssTransformMatrix',
  'computeCssTransformMatrix',
  'decomposeAffinePercentCalc',
  'evaluateCalc',
  'evaluateTimingFunction',
  'expandLogicalShorthand',
  'expandShorthand',
  'invertCssTransformMatrix',
  'isIdentityCssTransformMatrix',
  'isLogicalProperty',
  'isShorthand',
  'isValidIsolation',
  'isValidMixBlendMode',
  'isValidSideTableIsolationValue',
  'isValidSideTableMixBlendModeValue',
  'isValidSideTableTextDecorationValue',
  'isValidSideTableTextOverflowValue',
  'isValidTextDecoration',
  'isValidTextOverflow',
  'isValidTextOverflowValue',
  'lengthUnitToEnum',
  'logicalShorthandLonghands',
  'logicalToPhysical',
  'multiplyCssTransformMatrices',
  'normalizeCssTransformMatrix',
  'normalizeGridLine',
  'parseAlignmentKeyword',
  'parseAnimationLonghands',
  'parseAnimationShorthand',
  'parseBackgroundImageLayers',
  'parseBackgroundPosition',
  'parseBackgroundSize',
  'parseClipPath',
  'parseColor',
  'parseCssContent',
  'parseCssTime',
  'parseCssTransformList',
  'parseCssTransformOrigin',
  'parseFilterList',
  'parseFlexBasis',
  'parseFontStyle',
  'parseFontVariantNumeric',
  'parseGradient',
  'parseGridAutoFlow',
  'parseGridTrackList',
  'parseIsolation',
  'parseKeyframes',
  'parseLength',
  'parseMixBlendMode',
  'parseObjectPosition',
  'parseShadowList',
  'parseTextDecoration',
  'parseTextOverflow',
  'parseTextOverflowValue',
  'parseTransitionLonghands',
  'parseTransitionShorthand',
  'readCssStyleTransform',
  'readCssTransformOriginField',
  'readCssTransformPercentCoeffs',
  'resolveCalcLength',
  'resolveClipPath',
  'resolveCssTransformPercentMatrix',
  'resolveCssTransformRef',
  'resolveLength',
  'resolveVars',
  'sampleAnimationProgress',
  'serializeAnimationShorthand',
  'serializeIsolation',
  'serializeMixBlendMode',
  'serializeTextDecoration',
  'serializeTextOverflow',
  'serializeTransitionShorthand',
  'shorthandLonghands',
  'splitTopLevel',
  'splitValueTokens',
  'textOverflowFromEnum',
  'textOverflowToEnum',
  'transformCssRectAabb',
]);

const BASE_RENDER_PLAN_STYLE_KEYS = Object.freeze([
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

async function loadModules() {
  const [styleContract, sideRecords, values, renderPlanStyle] = await Promise.all([
    import(pathToFileURL(PATHS.styleContract).href),
    import(pathToFileURL(PATHS.sideRecords).href),
    import(pathToFileURL(PATHS.values).href),
    import(pathToFileURL(PATHS.renderPlanStyle).href),
  ]);
  return { styleContract, sideRecords, values, renderPlanStyle };
}

test('(a) style-contract.mjs exports the exact frozen text keyword arrays additively', async () => {
  const { styleContract } = await loadModules();
  assert.deepEqual(styleContract.WHITE_SPACE_KEYWORDS, ['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line', 'break-spaces']);
  assert.deepEqual(styleContract.WORD_BREAK_KEYWORDS, ['normal', 'break-all', 'keep-all', 'break-word']);
  assert.deepEqual(styleContract.OVERFLOW_WRAP_KEYWORDS, ['normal', 'break-word', 'anywhere']);
  for (const name of KEYWORD_NAMES) {
    assert.ok(Array.isArray(styleContract[name]), `${name} is an array`);
    assert.equal(Object.isFrozen(styleContract[name]), true, `${name} is frozen`);
  }
});

test('(b) values.mjs and side-records.mjs re-export the exact same array references (0 copies)', async () => {
  const { styleContract, sideRecords, values } = await loadModules();
  for (const name of KEYWORD_NAMES) {
    assert.equal(values[name], styleContract[name], `values.${name} === styleContract.${name}`);
    assert.equal(sideRecords[name], styleContract[name], `sideRecords.${name} === styleContract.${name}`);
  }

  const valuesSource = readFileSync(PATHS.values, 'utf8');
  for (const name of KEYWORD_NAMES) {
    assert.equal(
      new RegExp(`\\bconst\\s+${name}\\b`).test(valuesSource),
      false,
      `values.mjs has no local const ${name}`,
    );
  }
  const styleContractImports = [...valuesSource.matchAll(/import\s*\{[^}]*\}\s*from\s*['"]\.\.\/air-contracts\/style-contract\.mjs['"]/gs)];
  assert.equal(styleContractImports.length, 1, 'values.mjs has a single style-contract.mjs import statement');
  for (const name of KEYWORD_NAMES) {
    assert.ok(styleContractImports[0][0].includes(name), `values.mjs imports ${name} from style-contract.mjs`);
  }
  assert.ok(styleContractImports[0][0].includes('UNIT'), 'values.mjs still imports UNIT in the merged statement');
});

test('(c) all four modules load dynamically and export key sets match base (+3 keyword exports on style-contract only)', async () => {
  const { styleContract, sideRecords, values, renderPlanStyle } = await loadModules();
  assert.deepEqual(Object.keys(sideRecords).sort(), [...BASE_SIDE_RECORDS_KEYS].sort());
  assert.deepEqual(Object.keys(renderPlanStyle).sort(), [...BASE_RENDER_PLAN_STYLE_KEYS].sort());
  assert.deepEqual(Object.keys(values).sort(), [...BASE_VALUES_KEYS].sort());
  assert.deepEqual(
    Object.keys(styleContract).sort(),
    [...BASE_STYLE_CONTRACT_KEYS, ...KEYWORD_NAMES].sort(),
  );
});

test('(d) side-records.mjs has zero values.mjs references and render-plan-style.mjs imports keywords from style-contract', async () => {
  const { sideRecords, renderPlanStyle } = await loadModules();

  const sideSource = readFileSync(PATHS.sideRecords, 'utf8');
  assert.equal(sideSource.includes('values.mjs'), false, 'side-records.mjs contains no values.mjs text');
  assert.equal(
    [...sideSource.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*)['"][^'"]*values\.mjs['"]/g)].length,
    0,
    'side-records.mjs imports nothing from values.mjs',
  );
  const sideContractImport = sideSource.match(/import\s*\{[^}]*\}\s*from\s*['"]\.\/style-contract\.mjs['"]/s);
  assert.ok(sideContractImport, 'side-records.mjs imports from ./style-contract.mjs');
  for (const name of KEYWORD_NAMES) {
    assert.ok(sideContractImport[0].includes(name), `side-records.mjs imports ${name} from ./style-contract.mjs`);
  }

  const renderSource = readFileSync(PATHS.renderPlanStyle, 'utf8');
  assert.equal(
    [...renderSource.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*)['"][^'"]*values\.mjs['"]/g)].length,
    0,
    'render-plan-style.mjs imports nothing from values.mjs',
  );

  const keywordImports = [...renderSource.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/gs)]
    .filter((match) => match[2].endsWith('style-contract.mjs'));
  assert.equal(keywordImports.length, 1, 'render-plan-style.mjs has a single style-contract.mjs import');
  assert.equal(
    keywordImports[0][2],
    '../air-contracts/style-contract.mjs',
    'render-plan-style.mjs keyword specifier is ../air-contracts/style-contract.mjs',
  );
  const keywordImportNames = keywordImports[0][1]
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .sort();
  assert.ok(keywordImportNames.length > 0, 'render-plan-style.mjs keyword import names are non-empty');
  for (const name of KEYWORD_NAMES) {
    assert.ok(keywordImportNames.includes(name), `${name} imported from ../air-contracts/style-contract.mjs`);
    assert.ok(sourceOccurrences(renderSource, name) >= 2, `${name} has live call sites`);
  }

  const tokenizeImports = [...renderSource.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/gs)]
    .filter((match) => match[2].endsWith('value-tokenize.mjs'));
  assert.equal(tokenizeImports.length, 1, 'render-plan-style.mjs has a single value-tokenize.mjs import');
  assert.equal(
    tokenizeImports[0][2],
    '../air-style/value-tokenize.mjs',
    'render-plan-style.mjs tokenize specifier is ../air-style/value-tokenize.mjs',
  );
  const tokenizeImportNames = tokenizeImports[0][1]
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .sort();
  assert.deepEqual(tokenizeImportNames, ['splitTopLevel', 'splitValueTokens']);
  for (const helper of ['splitTopLevel', 'splitValueTokens']) {
    assert.ok(sourceOccurrences(renderSource, helper) >= 2, `${helper} has live call sites`);
  }
  assert.ok(sourceOccurrences(renderSource, 'resolveLengthViaValueCore') >= 2, 'resolveLengthViaValueCore has live call sites');

  assert.equal(typeof renderPlanStyle.normalizeStyle, 'function');
  assert.equal(typeof sideRecords.validateBoxExtrasRecord, 'function');
});

function sourceOccurrences(text, identifier) {
  return (text.match(new RegExp(`\\b${identifier}\\b`, 'g')) || []).length;
}

test('side-records.mjs validateBoxExtrasRecord and validateAllContracts validate whiteSpace/wordBreak/overflowWrap keywords', async () => {
  const { sideRecords } = await loadModules();
  for (const keyword of sideRecords.WHITE_SPACE_KEYWORDS) {
    const res = sideRecords.validateBoxExtrasRecord({ whiteSpace: keyword }, { strict: true });
    assert.equal(res.ok, true, `whiteSpace ${keyword} accepted: ${res.errors.join('; ')}`);
  }
  for (const keyword of sideRecords.WORD_BREAK_KEYWORDS) {
    const res = sideRecords.validateBoxExtrasRecord({ wordBreak: keyword }, { strict: true });
    assert.equal(res.ok, true, `wordBreak ${keyword} accepted: ${res.errors.join('; ')}`);
  }
  for (const keyword of sideRecords.OVERFLOW_WRAP_KEYWORDS) {
    const res = sideRecords.validateBoxExtrasRecord({ overflowWrap: keyword }, { strict: true });
    assert.equal(res.ok, true, `overflowWrap ${keyword} accepted: ${res.errors.join('; ')}`);
  }

  const allValid = sideRecords.validateBoxExtrasRecord(
    { whiteSpace: 'break-spaces', wordBreak: 'keep-all', overflowWrap: 'anywhere' },
    { strict: true },
  );
  assert.deepEqual(allValid, { ok: true, errors: [] });

  for (const [field, bad] of [
    ['whiteSpace', 'break-all'],
    ['whiteSpace', 'anywhere'],
    ['wordBreak', 'nowrap'],
    ['wordBreak', 'anywhere'],
    ['overflowWrap', 'pre-wrap'],
    ['overflowWrap', 'break-all'],
  ]) {
    const res = sideRecords.validateBoxExtrasRecord({ [field]: bad });
    assert.equal(res.ok, false, `${field}=${bad} rejected`);
    assert.ok(res.errors.some((line) => line.includes(`boxExtras.${field}`)), `error names boxExtras.${field}`);
  }
  assert.equal(sideRecords.validateBoxExtrasRecord({ whiteSpace: null, wordBreak: null, overflowWrap: null }).ok, true);

  const validate = await import(pathToFileURL(join(ROOT, 'src', 'air-contracts', 'validate.mjs')).href);
  assert.deepEqual(validate.validateAllContracts().errors, []);
  assert.equal(validate.validateAllContracts().ok, true);
  assert.equal(validate.validateSideRecordContracts().ok, true);
});
