import {
  resolveValueCoreAdapter,
  ValueCoreAdapterError,
  VALUE_CORE_ADAPTER_ERROR,
} from '../air-style/value-core-adapter.mjs';

const LUMA_R = 0.2126;
const LUMA_G = 0.7152;
const LUMA_B = 0.0722;

export const FILTER_LUMA_WEIGHTS = Object.freeze([LUMA_R, LUMA_G, LUMA_B]);
export const FILTER_MAX_OPS = 8;

export const IDENTITY_COLOR_MATRIX = Object.freeze([
  1, 0, 0,
  0, 1, 0,
  0, 0, 1,
]);
export const IDENTITY_COLOR_OFFSET = Object.freeze([0, 0, 0]);

const COLOR_FUNCTIONS = new Set([
  'brightness',
  'contrast',
  'grayscale',
  'sepia',
  'saturate',
  'hue-rotate',
  'invert',
  'opacity',
]);

// Only color matrix functions consume a shader step (`FILTER_MAX_OPS` / `rowKind 0x07` slots);
// opacity() is folded into filterAlpha ahead of the step list (baseline parseCssFilterChain).
const COLOR_MATRIX_FUNCTIONS = new Set([
  'brightness',
  'contrast',
  'grayscale',
  'sepia',
  'saturate',
  'hue-rotate',
  'invert',
]);

// Exact identity matrices — tolerance is strictly 0 (never treat 0.999 as identity).
const EXACT_IDENTITY_3X3 = Object.freeze([1, 0, 0, 0, 1, 0, 0, 0, 1]);
const EXACT_IDENTITY_3X4 = Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
const EXACT_IDENTITY_4X5 = Object.freeze([1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0]);
const EXACT_ZERO_3 = Object.freeze([0, 0, 0]);
const EXACT_ZERO_5 = Object.freeze([0, 0, 0, 0, 0]);
const BACKDROP_KIND = 8;

// M1028: W3C Filter Effects 6.1 omitted-argument defaults, used when a
// `filterMatrixFor(name, value)` caller passes undefined/null/'' (the CSS
// chain parser resolves its own empty-argument tokens before this point).
// grayscale/sepia/invert default to 1 (full effect); hue-rotate to 0deg;
// brightness/contrast/saturate/opacity to 1 (identity). Negative amounts for
// the >0-allowed functions are clamped to 0 at parse time (the CSS parser
// rejects them as invalid instead); grayscale/sepia/invert/opacity clamp to
// [0,1]; brightness/contrast/saturate stay unclamped above 1.
const OMITTED_DEFAULTS = Object.freeze({
  brightness: 1,
  contrast: 1,
  saturate: 1,
  opacity: 1,
  grayscale: 1,
  sepia: 1,
  invert: 1,
  'hue-rotate': 0,
});

function isArrayOrView(value) {
  return Array.isArray(value) || ArrayBuffer.isView(value);
}

function strictExactNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : NaN;
}

function exactSequenceEquals(values, expected) {
  if (!isArrayOrView(values) || values.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (strictExactNumber(values[i]) !== expected[i]) return false;
  }
  return true;
}

export function isIdentityColorMatrix(matrix, offset) {
  if (isArrayOrView(matrix)) {
    if (matrix.length === 9) {
      if (!exactSequenceEquals(matrix, EXACT_IDENTITY_3X3)) return false;
      if (offset === undefined || offset === null) return true;
      return exactSequenceEquals(offset, EXACT_ZERO_3);
    }
    if (matrix.length === 20) {
      return exactSequenceEquals(matrix, EXACT_IDENTITY_4X5)
        && (offset === undefined || offset === null || exactSequenceEquals(offset, EXACT_ZERO_3));
    }
    if (matrix.length === 12) {
      return exactSequenceEquals(matrix, EXACT_IDENTITY_3X4)
        && (offset === undefined || offset === null || exactSequenceEquals(offset, EXACT_ZERO_3));
    }
    return false;
  }
  if (!matrix || typeof matrix !== 'object') return false;
  if (isArrayOrView(matrix.matrix)) {
    return isIdentityColorMatrix(matrix.matrix, offset !== undefined ? offset : matrix.offset !== undefined ? matrix.offset : matrix.offsets);
  }
  if (isArrayOrView(matrix.values) && matrix.values.length === 20) {
    return exactSequenceEquals(matrix.values, EXACT_IDENTITY_4X5)
      && (matrix.intercept === undefined || exactSequenceEquals(matrix.intercept, EXACT_ZERO_5));
  }
  if (matrix.m11 !== undefined) {
    const fourByFour = [
      matrix.m11, matrix.m12, matrix.m13, matrix.m14,
      matrix.m21, matrix.m22, matrix.m23, matrix.m24,
      matrix.m31, matrix.m32, matrix.m33, matrix.m34,
      matrix.m41, matrix.m42, matrix.m43, matrix.m44,
    ];
    return exactSequenceEquals(fourByFour, [
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ]);
  }
  return false;
}

function isIdentityStep(step) {
  if (!step || typeof step !== 'object') return false;
  if (!isIdentityColorMatrix(step.matrix, step.offset !== undefined ? step.offset : step.offsets)) return false;
  if (step.alpha !== undefined && step.alpha !== null) {
    const a = strictExactNumber(step.alpha);
    if (!Number.isFinite(a) || a !== 1) return false;
  }
  return true;
}

function isNoopFunctionEntry(fn) {
  if (!fn || typeof fn !== 'object') return false;
  const name = typeof fn.name === 'string' ? fn.name.trim().toLowerCase() : '';
  const rawValue = fn.value !== undefined ? fn.value : (fn.amount !== undefined ? fn.amount : fn.px);
  if (name === 'blur') {
    if (rawValue === undefined || rawValue === null) return true;
    if (typeof rawValue === 'string') {
      const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px)?$/i.exec(rawValue.trim());
      if (!m) return false;
      return Number(m[1]) <= 0;
    }
    return typeof rawValue === 'number' && Number.isFinite(rawValue) && rawValue <= 0;
  }
  if (!COLOR_MATRIX_FUNCTIONS.has(name) && name !== 'opacity') return false;
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    // Omitted argument -> filterMatrixFor resolves the W3C omitted default
    // (OMITTED_DEFAULTS: grayscale/sepia/invert -> 1 full effect, so NOT a
    // noop; brightness/contrast/saturate/opacity -> 1 identity, hue-rotate
    // -> 0 identity). Fall through to the matrix check rather than assuming
    // noop — a bare `grayscale()` shell is full grayscale, not identity.
    const computed = filterMatrixFor(name, rawValue);
    return isIdentityColorMatrix(computed.matrix, computed.offset);
  }
  try {
    if (name === 'opacity') {
      const p = unitAmount(rawValue, 'opacity');
      return Number.isFinite(p) && clamp01(p) === 1;
    }
    const computed = filterMatrixFor(name, rawValue);
    return isIdentityColorMatrix(computed.matrix, computed.offset);
  } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
    return false;
  }
}

function hasNonIdentityAlpha(source) {
  if (!source || typeof source !== 'object') return false;
  for (const key of ['alpha', 'filterAlpha']) {
    if (source[key] === undefined || source[key] === null) continue;
    if (strictExactNumber(source[key]) !== 1) return true;
  }
  return false;
}

function hasBlockingSupportOrTruncation(source) {
  if (!source || typeof source !== 'object') return false;
  if (source.supported === false || source.blocked === true || source.unsupportedFilter === true) return true;
  if (source.truncated === true) return true;
  if (source.unsupported !== undefined && source.unsupported !== null) {
    if (!Array.isArray(source.unsupported)) return true;
    for (const entry of source.unsupported) {
      if (entry !== 'drop-shadow') return true;
    }
  }
  return false;
}

function hasNonZeroBlur(source) {
  if (!source || typeof source !== 'object') return false;
  for (const key of ['blurPx', 'blur', 'blurCss', 'blurSigma', 'blurSigmaPx', 'sigma']) {
    if (source[key] === undefined || source[key] === null) continue;
    const n = strictExactNumber(source[key]);
    if (!Number.isFinite(n) || n > 0) return true;
  }
  if (isArrayOrView(source.extra) && source.extra.length > 0 && source.extra[0] !== undefined && source.extra[0] !== null) {
    const n = strictExactNumber(source.extra[0]);
    if (!Number.isFinite(n) || n > 0) return true;
  }
  return false;
}

function hasShadowWork(source) {
  if (!source || typeof source !== 'object') return false;
  if (source.shadows !== undefined && source.shadows !== null) {
    if (!isArrayOrView(source.shadows) || source.shadows.length > 0) return true;
  }
  if (source.shadow !== undefined && source.shadow !== null && source.shadow !== false) return true;
  if (isArrayOrView(source.functions)) {
    for (const fn of source.functions) {
      if (fn && typeof fn.name === 'string' && fn.name.trim().toLowerCase() === 'drop-shadow') return true;
    }
  }
  if (isArrayOrView(source.filter)) {
    for (const entry of source.filter) {
      if (!entry || typeof entry !== 'object') continue;
      const t = typeof entry.type === 'string' ? entry.type.trim().toLowerCase() : '';
      if (t === 'drop-shadow' || t === 'drop_shadow' || t === 'dropshadow') return true;
    }
  }
  return false;
}

function hasBackdropOrIndependentOffscreen(source, allowZeroBlurOffscreenFlag) {
  if (!source || typeof source !== 'object') return true;
  if (source.role === 'backdrop-blur' || source.kind === BACKDROP_KIND || source.kind === 'BACKDROP_BLUR' || source.kind === 'backdrop-blur') return true;
  if (source.isBackdrop === true || source.backdrop === true || source.backdropBlur === true || source.backdropFilter === true) return true;
  if (source.needsBackdrop === true || source.requiresOffscreen === true || source.forceOffscreen === true) return true;
  if (source.needsOffscreenPass === true) {
    if (!allowZeroBlurOffscreenFlag) return true;
    // `buildFilterState('blur(0) ...')` sets needsOffscreenPass=true purely from
    // the presence of a `blur` token in functions[]. Permit that derived flag
    // ONLY when functions[] exists and every entry is a verified zero-blur or
    // no-op colour/opacity function (no drop-shadow, no non-noop step) — an
    // explicit needsOffscreenPass on a functions-less descriptor, or one with
    // non-noop functions, is an independent offscreen reason.
    const fns = source.functions;
    if (!isArrayOrView(fns) || fns.length === 0) return true;
    let hasBlurToken = false;
    for (const fn of fns) {
      if (!isNoopFunctionEntry(fn)) return true;
      if (fn && typeof fn.name === 'string' && fn.name.trim().toLowerCase() === 'blur') hasBlurToken = true;
    }
    if (!hasBlurToken) return true;
  }
  if (isArrayOrView(source.functions)) {
    for (const fn of source.functions) {
      if (!isNoopFunctionEntry(fn)) return true;
    }
  }
  if (isArrayOrView(source.steps)) {
    for (const step of source.steps) {
      if (!isIdentityStep(step)) return true;
    }
  } else if (source.steps !== undefined) {
    return true;
  }
  return false;
}

// M958-r2: positive evidence that an object actually DECLARES a filter, so a
// field-less object (`{}`, `{bounds}`...) with zero evidence does not read as
// "provably identity". A bare `supported: true` mirror declaration counts (the
// production bare-mirror degrade path), as do steps/functions/filterState/
// filter/groupFilter/matrix/colorMatrix fields and explicit supported/
// unsupported declarations. `identityFilter: true` alone is NOT evidence (it is
// the claim being checked, not evidence for it).
function hasFilterEvidence(source) {
  if (!source || typeof source !== 'object') return false;
  if (source.steps !== undefined || source.functions !== undefined) return true;
  if (source.filterState !== undefined && source.filterState !== null) return true;
  if (source.filter !== undefined && source.filter !== null) return true;
  if (source.groupFilter !== undefined && source.groupFilter !== null) return true;
  if (source.matrix !== undefined || source.colorMatrix !== undefined) return true;
  if (source.supported !== undefined || source.unsupported !== undefined || source.unsupportedFilter !== undefined) return true;
  return false;
}

// M958-r2 (P2): the element-filter identity fast path draws the item quad
// directly with a flat colour (`u_useTexture=0`, full-range uv, item colour
// rgb with alpha forced to 1, axis-aligned at the content rect). That draw is
// only equivalent to the snapshot path for the production item form
// (`textureRef: null`, default uv, translation-only matrix, zero radius, no
// clip, finite 4-channel colour — exactly what `buildElementFilterState` /
// render-plan emits). Any other item form disqualifies identity in
// `isIdentityFilterPlan` and falls back to the always-correct snapshot path.
function isDefaultUvRect(uv) {
  if (uv === undefined || uv === null) return true;
  if (!isArrayOrView(uv) || uv.length !== 4) return false;
  return strictExactNumber(uv[0]) === 0 && strictExactNumber(uv[1]) === 0
    && strictExactNumber(uv[2]) === 1 && strictExactNumber(uv[3]) === 1;
}

function affineEntryExact(matrix, index, expected) {
  const n = strictExactNumber(matrix[index]);
  return Number.isFinite(n) && n === expected;
}

function itemMatrixIsTranslationOnly(matrix) {
  if (matrix === undefined || matrix === null) return true;
  if (isArrayOrView(matrix)) {
    if (matrix.length === 6) {
      return affineEntryExact(matrix, 0, 1) && affineEntryExact(matrix, 1, 0)
        && affineEntryExact(matrix, 2, 0) && affineEntryExact(matrix, 3, 1)
        && Number.isFinite(strictExactNumber(matrix[4])) && Number.isFinite(strictExactNumber(matrix[5]));
    }
    if (matrix.length === 9) {
      // Column-major 3x3 pure translation [1,0,0, 0,1,0, tx,ty,1].
      return affineEntryExact(matrix, 0, 1) && affineEntryExact(matrix, 1, 0)
        && affineEntryExact(matrix, 2, 0) && affineEntryExact(matrix, 3, 0)
        && affineEntryExact(matrix, 4, 1) && affineEntryExact(matrix, 5, 0)
        && affineEntryExact(matrix, 8, 1)
        && Number.isFinite(strictExactNumber(matrix[6])) && Number.isFinite(strictExactNumber(matrix[7]));
    }
    if (matrix.length === 16) {
      // Column-major 4x4 pure translation.
      return affineEntryExact(matrix, 0, 1) && affineEntryExact(matrix, 1, 0)
        && affineEntryExact(matrix, 2, 0) && affineEntryExact(matrix, 3, 0)
        && affineEntryExact(matrix, 4, 0) && affineEntryExact(matrix, 5, 1)
        && affineEntryExact(matrix, 6, 0) && affineEntryExact(matrix, 7, 0)
        && affineEntryExact(matrix, 8, 0) && affineEntryExact(matrix, 9, 0)
        && affineEntryExact(matrix, 10, 1) && affineEntryExact(matrix, 11, 0)
        && Number.isFinite(strictExactNumber(matrix[12])) && Number.isFinite(strictExactNumber(matrix[13]))
        && affineEntryExact(matrix, 14, 0) && affineEntryExact(matrix, 15, 1);
    }
    return false;
  }
  if (typeof matrix === 'object') {
    if (isArrayOrView(matrix.values)) return itemMatrixIsTranslationOnly(matrix.values);
    if (matrix.a !== undefined) {
      return strictExactNumber(matrix.a) === 1 && strictExactNumber(matrix.b) === 0
        && strictExactNumber(matrix.c) === 0 && strictExactNumber(matrix.d) === 1;
    }
  }
  return false;
}

function hasNonZeroRadius(radius) {
  if (typeof radius === 'number') return !Number.isFinite(radius) || radius > 0;
  if (isArrayOrView(radius)) {
    if (radius.length === 0 || radius.length > 4) return true;
    for (let i = 0; i < radius.length; i += 1) {
      const n = strictExactNumber(radius[i]);
      if (!Number.isFinite(n) || n > 0) return true;
    }
    return false;
  }
  if (radius && typeof radius === 'object') {
    const keys = ['topLeft', 'topRight', 'bottomRight', 'bottomLeft', 'tl', 'tr', 'br', 'bl'];
    let seen = false;
    for (const key of keys) {
      if (radius[key] === undefined || radius[key] === null) continue;
      seen = true;
      const n = strictExactNumber(radius[key]);
      if (!Number.isFinite(n) || n > 0) return true;
    }
    return !seen;
  }
  return true;
}

function hasNonDirectDrawItemForm(input) {
  if (input.textureRef !== undefined && input.textureRef !== null) return true;
  if (input.texture !== undefined && input.texture !== null) return true;
  if (input.uvRect !== undefined && !isDefaultUvRect(input.uvRect)) return true;
  if (input.uv !== undefined && !isDefaultUvRect(input.uv)) return true;
  if (input.matrix !== undefined && input.matrix !== null && !itemMatrixIsTranslationOnly(input.matrix)) return true;
  if (input.clipRect !== undefined && input.clipRect !== null) return true;
  if (input.clip !== undefined && input.clip !== null) return true;
  if (input.radius !== undefined && input.radius !== null && hasNonZeroRadius(input.radius)) return true;
  // The direct draw paints `item.color` rgb (alpha via `geo.opacity`); a
  // colour-less or malformed-colour item cannot be reproduced by a flat quad
  // (the snapshot path would have painted real canvas pixels) — fall back.
  if (input.color === undefined || input.color === null) return true;
  if (!isArrayOrView(input.color) || input.color.length < 4) return true;
  for (let i = 0; i < 4; i += 1) {
    if (!Number.isFinite(Number(input.color[i]))) return true;
  }
  return false;
}

function isItemShapedInput(input) {
  return input.role === 'filter' || input.kind === 9
    || input.itemIndex !== undefined
    || (input.filterState !== undefined && input.filterState !== null);
}

function isIdentityDescriptorObject(descriptor, opts, depth) {
  if (!hasFilterEvidence(descriptor)) return false;
  if (descriptor.state && typeof descriptor.state === 'object' && !isArrayOrView(descriptor.state) && descriptor.state !== descriptor) {
    if (!isIdentityFilterDescriptor(descriptor.state, opts, depth + 1)) return false;
  }
  if (hasBlockingSupportOrTruncation(descriptor)) return false;
  if (hasNonIdentityAlpha(descriptor)) return false;
  if (hasNonZeroBlur(descriptor)) return false;
  if (hasShadowWork(descriptor)) return false;
  if (hasBackdropOrIndependentOffscreen(descriptor, opts.allowDerivedBlurZeroOffscreenFlag !== false)) return false;
  if (isArrayOrView(descriptor.matrix) && descriptor.steps === undefined) {
    if (!isIdentityColorMatrix(descriptor.matrix, descriptor.offset !== undefined ? descriptor.offset : descriptor.offsets)) return false;
  }
  if (isArrayOrView(descriptor.colorMatrix) && descriptor.steps === undefined && descriptor.matrix === undefined) {
    if (!isIdentityColorMatrix(descriptor.colorMatrix, descriptor.colorOffset !== undefined ? descriptor.colorOffset : descriptor.offset)) return false;
  }
  if (descriptor.composed && typeof descriptor.composed === 'object' && descriptor.steps === undefined) {
    if (hasNonIdentityAlpha(descriptor.composed)) return false;
  }
  return true;
}

/**
 * Pure exact identity predicate for filter descriptors / states (`buildFilterState`,
 * `buildFilterMatrix`, `normalizeGroupFilter` output, CSS chain string, or matrix
 * descriptor). Returns true ONLY when:
 * - supported (never `url()`/unknown/blocked/truncated chains, tolerance 0 on support),
 * - no shadows (`shadows` empty, no `drop-shadow` in functions/filter chain),
 * - blur is 0 (`blurPx`/`blur`/`blurSigma` <= 0, finite),
 * - alpha is exactly 1 (`alpha` and `filterAlpha` when present),
 * - every color matrix step equals the exact identity matrix + zero offset,
 * - no backdrop flag and no independent `needsOffscreenPass` requirement (the
 *   `needsOffscreenPass: true` produced by `buildFilterState('blur(0)')` from a
 *   bare `blur(0)` function entry is recognized as derived from blur(0), not an
 *   independent requirement).
 * `undefined`/`null`/`'none'`/`''` mean "no filter declared" and are identity
 * (`true`). A field-less OBJECT carries no filter evidence and returns `false`
 * (fail-closed — no evidence is not proof of identity). Invalid/hostile inputs
 * return false; `ValueCoreAdapterError` (kernel fault or unbound value core
 * adapter while parsing a CSS filter string) propagates and is never swallowed
 * into an identity/false verdict.
 */
export function isIdentityFilterDescriptor(descriptor, options = {}, depth = 0) {
  if (descriptor === undefined || descriptor === null || descriptor === '') return true;
  if (descriptor === 'none') return true;
  if (depth > 3) return false;
  const opts = options && typeof options === 'object' ? options : {};
  try {
    if (typeof descriptor === 'string') {
      const state = buildFilterState(descriptor);
      return isIdentityFilterDescriptor(state, opts, depth + 1);
    }
    if (!descriptor || typeof descriptor !== 'object') return false;
    if (isArrayOrView(descriptor)) return false;
    if (descriptor.filter && typeof descriptor.filter === 'string' && !descriptor.steps && !descriptor.functions) {
      return isIdentityFilterDescriptor(descriptor.filter, opts, depth + 1);
    }
    return isIdentityDescriptorObject(descriptor, opts, depth);
  } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
    return false;
  }
}

/**
 * Pure identity predicate for a filter render item (`plan.items` LAYER_QUAD
 * role `'filter'`), a bare `plan.filters` mirror, a resolved filter geometry
 * (`computeElementFilterRegion` / `geo`), or a raw filter descriptor.
 *
 * Fail-closed first: items/descriptors that are unsupported (`url()`, unknown
 * functions, `supported: false` except drop-shadow-only, chain>8), blocked, or
 * carry shadows, non-zero blur, filter alpha != 1, or non-identity color steps
 * return false — an identity result must NEVER re-enable pass-through painting
 * for a skipped/unsupported item. Independent offscreen reasons (`needsOffscreenPass`
 * with no blur(0)-only explanation, backdrop item/flags, element `opacity` group
 * needs handled by caller) also return false.
 *
 * `item.opacity` (element/group opacity) is intentionally NOT part of filter
 * identity: callers that must preserve group opacity layers inspect `opacity`
 * separately (see `hasIndependentGroupLayerReason`).
 *
 * Item-form guard (M958-r2): for item-shaped inputs (role/kind/itemIndex/
 * filterState seats) a non-direct-draw form disqualifies identity — non-null
 * `textureRef`/`texture`, non-default `uvRect`/`uv`, non-translation
 * `matrix`, non-zero `radius`, any `clipRect`/`clip`, or a missing/malformed
 * `<4`-channel/non-finite `color`. Such items fall back to the snapshot path
 * (always correct). Resolved geometry (`geo`) is exempt (transform/radii are
 * already baked into its fields).
 */
export function isIdentityFilterPlan(input, depth = 0) {
  if (!input || typeof input !== 'object' || isArrayOrView(input) || depth > 4) return false;
  try {
    if (hasBlockingSupportOrTruncation(input)) return false;
    if (input.unsupportedFilter === true || input.chainTooLong === true || input.skipped === true || input.blocked === true) return false;
    if (input.identityFilter === false) return false;
    if (input.supported === false) {
      const dropShadowOnly = Array.isArray(input.unsupported) && input.unsupported.length > 0
        && input.unsupported.every((entry) => entry === 'drop-shadow');
      if (!dropShadowOnly || hasShadowWork(input)) return false;
    }
    if (hasNonIdentityAlpha(input) || hasNonZeroBlur(input) || hasShadowWork(input)) return false;
    // M958-r2 (P2): items whose draw form the direct identity quad cannot
    // reproduce (texture/uv/matrix/radius/clip/colour diversity) fall back to
    // the snapshot path. Resolved geo is exempt: its `matrix` is the content
    // AABB transform (already baked into `content`), its `radius` is scaled
    // radii, and its `color` is absent by construction.
    if (isItemShapedInput(input) && input.identityFilter === undefined && input.groupFilter === undefined
      && input.blurCss === undefined && hasNonDirectDrawItemForm(input)) return false;
    if (input.backdropBlur || input.backdropFilter || input.backdrop === true || input.needsBackdrop === true) return false;
    if (input.role === 'backdrop-blur' || input.kind === BACKDROP_KIND || input.kind === 'BACKDROP_BLUR' || input.kind === 'backdrop-blur') return false;
    if (input.steps !== undefined) {
      if (!isArrayOrView(input.steps) || !input.steps.every(isIdentityStep)) return false;
    }
    if (input.functions !== undefined) {
      if (!isArrayOrView(input.functions) || !input.functions.every(isNoopFunctionEntry)) return false;
    }
    if (input.reason !== undefined && input.reason !== null) return false;

    // M958-r2: a CSS-string `filter` field is a real declared filter — parse
    // it (via buildFilterState) and require it to be identity too. The string
    // is authoritative for the filter itself: when it is present it must
    // classify identity (a structured field beside it cannot rescue a url()
    // string, and a url() string can never be rescued by the gates above
    // because the string was never parsed). It does not need to be EQUAL to
    // any structured mirror — both must simply be identity.
    if (typeof input.filter === 'string') {
      if (!isIdentityFilterDescriptor(input.filter, {}, depth + 1)) return false;
      // A string-only item (no structured seats) is decided by the string.
      if (input.filterState === undefined || input.filterState === null
        || (input.role === undefined && input.kind === undefined && input.itemIndex === undefined)) {
        if (input.needsOffscreenPass === true) return false;
        return true;
      }
      // Structured evidence beside the string is judged by the branches below.
    }

    // Resolved geometry (`geo` from computeFilterRegion / computeElementFilterRegion).
    if (input.identityFilter !== undefined || input.groupFilter !== undefined || input.blurCss !== undefined) {
      if (input.groupFilter !== undefined && input.groupFilter !== null) {
        if (!isIdentityFilterDescriptor(input.groupFilter, { allowDerivedBlurZeroOffscreenFlag: false })) return false;
      } else if (input.identityFilter !== true && !Array.isArray(input.steps)) {
        return false;
      }
      // `identityFilter: true` alone is the claim, not evidence for it:
      // resolved geo always carries supported/unsupported (evidence), a bare
      // hand-written `{identityFilter:true}` does not.
      if (input.identityFilter === true && !hasFilterEvidence(input) && !Array.isArray(input.steps)) return false;
      return input.needsOffscreenPass !== true;
    }

    if (input.filterState !== undefined && input.filterState !== null) {
      if (!isIdentityFilterDescriptor(input.filterState)) return false;
      if (input.needsOffscreenPass === true && input.filterState.needsOffscreenPass !== true) return false;
      return true;
    }

    if (input.filter !== undefined && input.filter !== null && typeof input.filter === 'object' && !isArrayOrView(input.filter)) {
      if (!isIdentityFilterPlan({ ...input.filter, filter: undefined, steps: undefined, functions: undefined }, depth + 1)) return false;
      if (!isIdentityFilterDescriptor(input.filter)) return false;
      if (input.filter.state && typeof input.filter.state === 'object' && !isArrayOrView(input.filter.state)) {
        if (!isIdentityFilterDescriptor(input.filter.state)) return false;
      }
      if (input.needsOffscreenPass === true && input.filter.needsOffscreenPass !== true) return false;
      return true;
    }

    // Bare `plan.filters` mirror: no steps/functions — only alpha/blur fields.
    if (input.itemIndex !== undefined || input.role === 'filter' || input.kind === 9) {
      if (input.needsOffscreenPass === true) return false;
      if (input.supported === false) return false;
      if (input.supported === undefined && !Array.isArray(input.unsupported) && !Array.isArray(input.functions)) {
        // Mirror without explicit `supported` still runs through the element
        // pass degrade path — safe only when it has no unsupported list at all.
        if (input.unsupported !== undefined) return false;
      }
      return true;
    }

    // Field-less objects carry no filter evidence: fail closed.
    if (!hasFilterEvidence(input)) return false;

    // Raw descriptor / state fallback (also verifies matrix/colorMatrix fields).
    return isIdentityFilterDescriptor(input);
  } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
    return false;
  }
}

/**
 * Whether a `beginGroup` options object has a NON-FILTER reason to keep its
 * offscreen group layer even when `filter` itself is identity (or `none`):
 * `opacity < 1`, non-normal CSS/fixed blend mode or custom blend hook,
 * `isolated: true` (or `isolation: 'isolate'`), `needDepth`, extended `extent`
 * window / non-zero `contentOffsetPx`, `stencil`, `mask`, or explicit
 * `needsOffscreenPass`/`forceOffscreen`.
 */
export function hasIndependentGroupLayerReason(groupOptions) {
  if (!groupOptions || typeof groupOptions !== 'object') return false;
  const opts = groupOptions;
  if (opts.opacity !== undefined && opts.opacity !== null) {
    const op = Number(opts.opacity);
    if (!Number.isFinite(op) || op < 1) return true;
  }
  const blendRaw = opts.blendMode !== undefined && opts.blendMode !== null ? opts.blendMode : opts.mixBlendMode;
  if (blendRaw !== undefined && blendRaw !== null) {
    const b = typeof blendRaw === 'string' ? blendRaw.trim().toLowerCase() : blendRaw;
    const isNormal = b === '' || b === 'normal' || b === 'premult-over' || b === 'premultiplied' || b === 'premult' || b === 'over'
      || b === 'straight-alpha' || b === 'straight' || b === 'src-alpha' || b === 'none' || b === 'off' || b === 'disabled' || b === '1' || b === '2';
    if (!isNormal || typeof blendRaw === 'number') {
      if (!(typeof blendRaw === 'number' && (blendRaw === 1 || blendRaw === 2))) return true;
    }
  }
  if (opts.blend !== undefined && opts.blend !== null) return true;
  if (opts.isolated === true) return true;
  if (typeof opts.isolation === 'string' && opts.isolation.trim().toLowerCase() === 'isolate') return true;
  if (opts.needDepth === true) return true;
  if (opts.extent !== undefined && opts.extent !== null) return true;
  if (opts.contentOffsetPx !== undefined && opts.contentOffsetPx !== null) {
    const off = opts.contentOffsetPx;
    if (!(isArrayOrView(off) && Number(off[0]) === 0 && Number(off[1]) === 0)) return true;
  }
  if (opts.stencil !== undefined && opts.stencil !== null) return true;
  if (opts.mask !== undefined && opts.mask !== null) return true;
  if (opts.needsOffscreenPass === true || opts.forceOffscreen === true) return true;
  if (opts.rendererCapture === true) return true;
  return false;
}

export function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

// M826-r2: strict numeric coercion for public numeric inputs. Number() alone
// accepts ''/[]/[x]/true (all finite after coercion), which silently folded
// garbage opacity/alpha/matrix entries to 0/1 instead of failing closed.
// Genuine numbers and trimmed strictly-numeric strings are accepted (the
// pinned numeric-string offset behaviour below stays); everything else is
// present-garbage and fails the caller's finiteness check as NaN.
function strictFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return NaN;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

function identityMatrix() {
  return [1, 0, 0, 0, 1, 0, 0, 0, 1];
}

function finiteEntry(values, index, label) {
  const n = strictFiniteNumber(values[index]);
  if (!Number.isFinite(n)) throw new RangeError(`${label}[${index}] must be finite`);
  return n;
}

const COMPOSE_STEP_MATRIX_LABEL = 'composeFilterMatrices: step.matrix';
const COMPOSE_STEP_OFFSET_LABEL = 'composeFilterMatrices: step.offset';
const APPLY_STEP_MATRIX_LABEL = 'applyFilterMatrix: step.matrix';
const APPLY_STEP_OFFSET_LABEL = 'applyFilterMatrix: step.offset';
const APPLY_MATRIX_LABEL = 'applyFilterMatrix: matrix';
const APPLY_OFFSET_LABEL = 'applyFilterMatrix: offset';

export function multiplyColorMatrices(a, b) {
  if (!Array.isArray(a) && !ArrayBuffer.isView(a)) {
    throw new TypeError('multiplyColorMatrices: a must be an array');
  }
  if (a.length !== 9) {
    throw new TypeError('multiplyColorMatrices: a must have 9 entries');
  }
  const a0 = finiteEntry(a, 0, 'multiplyColorMatrices: a');
  const a1 = finiteEntry(a, 1, 'multiplyColorMatrices: a');
  const a2 = finiteEntry(a, 2, 'multiplyColorMatrices: a');
  const a3 = finiteEntry(a, 3, 'multiplyColorMatrices: a');
  const a4 = finiteEntry(a, 4, 'multiplyColorMatrices: a');
  const a5 = finiteEntry(a, 5, 'multiplyColorMatrices: a');
  const a6 = finiteEntry(a, 6, 'multiplyColorMatrices: a');
  const a7 = finiteEntry(a, 7, 'multiplyColorMatrices: a');
  const a8 = finiteEntry(a, 8, 'multiplyColorMatrices: a');
  if (!Array.isArray(b) && !ArrayBuffer.isView(b)) {
    throw new TypeError('multiplyColorMatrices: b must be an array');
  }
  if (b.length !== 9) {
    throw new TypeError('multiplyColorMatrices: b must have 9 entries');
  }
  const b0 = finiteEntry(b, 0, 'multiplyColorMatrices: b');
  const b1 = finiteEntry(b, 1, 'multiplyColorMatrices: b');
  const b2 = finiteEntry(b, 2, 'multiplyColorMatrices: b');
  const b3 = finiteEntry(b, 3, 'multiplyColorMatrices: b');
  const b4 = finiteEntry(b, 4, 'multiplyColorMatrices: b');
  const b5 = finiteEntry(b, 5, 'multiplyColorMatrices: b');
  const b6 = finiteEntry(b, 6, 'multiplyColorMatrices: b');
  const b7 = finiteEntry(b, 7, 'multiplyColorMatrices: b');
  const b8 = finiteEntry(b, 8, 'multiplyColorMatrices: b');
  const out = new Array(9);
  out[0] = a0 * b0 + a1 * b3 + a2 * b6;
  out[1] = a0 * b1 + a1 * b4 + a2 * b7;
  out[2] = a0 * b2 + a1 * b5 + a2 * b8;
  out[3] = a3 * b0 + a4 * b3 + a5 * b6;
  out[4] = a3 * b1 + a4 * b4 + a5 * b7;
  out[5] = a3 * b2 + a4 * b5 + a5 * b8;
  out[6] = a6 * b0 + a7 * b3 + a8 * b6;
  out[7] = a6 * b1 + a7 * b4 + a8 * b7;
  out[8] = a6 * b2 + a7 * b5 + a8 * b8;
  return out;
}

/**
 * Explicit offline single-matrix composition of an ordered step list. This is NOT equivalent to
 * the stepwise clamp pipeline required by W3C Filter Effects / docs/03 9.2 when intermediate values
 * can leave [0,1]; use the `steps` list returned by buildFilterState / buildFilterMatrix for rendering.
 */

export function composeFilterMatrices(steps) {
  const matrix = identityMatrix();
  const offset = [0, 0, 0];
  let alpha = 1;
  if (!steps || typeof steps[Symbol.iterator] !== 'function') {
    throw new TypeError('composeFilterMatrices: steps must be iterable');
  }
  for (const step of steps) {
    if (!step || !Array.isArray(step.matrix) || step.matrix.length !== 9) {
      throw new TypeError('composeFilterMatrices: each step needs a 9-element matrix');
    }
    const s = step.matrix;
    const m0 = finiteEntry(s, 0, COMPOSE_STEP_MATRIX_LABEL);
    const m1 = finiteEntry(s, 1, COMPOSE_STEP_MATRIX_LABEL);
    const m2 = finiteEntry(s, 2, COMPOSE_STEP_MATRIX_LABEL);
    const m3 = finiteEntry(s, 3, COMPOSE_STEP_MATRIX_LABEL);
    const m4 = finiteEntry(s, 4, COMPOSE_STEP_MATRIX_LABEL);
    const m5 = finiteEntry(s, 5, COMPOSE_STEP_MATRIX_LABEL);
    const m6 = finiteEntry(s, 6, COMPOSE_STEP_MATRIX_LABEL);
    const m7 = finiteEntry(s, 7, COMPOSE_STEP_MATRIX_LABEL);
    const m8 = finiteEntry(s, 8, COMPOSE_STEP_MATRIX_LABEL);
    let rawOffset = step.offset;
    if (rawOffset === undefined || rawOffset === null) rawOffset = step.offsets;
    let o0 = 0;
    let o1 = 0;
    let o2 = 0;
    if (rawOffset !== undefined && rawOffset !== null) {
      if (!Array.isArray(rawOffset) && !ArrayBuffer.isView(rawOffset)) {
        throw new TypeError('composeFilterMatrices: step.offset must be an array');
      }
      if (rawOffset.length !== 3) {
        throw new TypeError('composeFilterMatrices: step.offset must have 3 entries');
      }
      o0 = finiteEntry(rawOffset, 0, COMPOSE_STEP_OFFSET_LABEL);
      o1 = finiteEntry(rawOffset, 1, COMPOSE_STEP_OFFSET_LABEL);
      o2 = finiteEntry(rawOffset, 2, COMPOSE_STEP_OFFSET_LABEL);
    }
    const n0 = m0 * matrix[0] + m1 * matrix[3] + m2 * matrix[6];
    const n1 = m0 * matrix[1] + m1 * matrix[4] + m2 * matrix[7];
    const n2 = m0 * matrix[2] + m1 * matrix[5] + m2 * matrix[8];
    const n3 = m3 * matrix[0] + m4 * matrix[3] + m5 * matrix[6];
    const n4 = m3 * matrix[1] + m4 * matrix[4] + m5 * matrix[7];
    const n5 = m3 * matrix[2] + m4 * matrix[5] + m5 * matrix[8];
    const n6 = m6 * matrix[0] + m7 * matrix[3] + m8 * matrix[6];
    const n7 = m6 * matrix[1] + m7 * matrix[4] + m8 * matrix[7];
    const n8 = m6 * matrix[2] + m7 * matrix[5] + m8 * matrix[8];
    const p0 = m0 * offset[0] + m1 * offset[1] + m2 * offset[2] + o0;
    const p1 = m3 * offset[0] + m4 * offset[1] + m5 * offset[2] + o1;
    const p2 = m6 * offset[0] + m7 * offset[1] + m8 * offset[2] + o2;
    matrix[0] = n0;
    matrix[1] = n1;
    matrix[2] = n2;
    matrix[3] = n3;
    matrix[4] = n4;
    matrix[5] = n5;
    matrix[6] = n6;
    matrix[7] = n7;
    matrix[8] = n8;
    offset[0] = p0;
    offset[1] = p1;
    offset[2] = p2;
    if (step.alpha !== undefined && step.alpha !== null) {
      const stepAlpha = strictFiniteNumber(step.alpha);
      if (!Number.isFinite(stepAlpha)) throw new RangeError('composeFilterMatrices: step.alpha must be finite');
      alpha *= stepAlpha;
    }
  }
  if (!Number.isFinite(alpha)) throw new RangeError('composeFilterMatrices: alpha must be finite');
  return { matrix, offset, alpha };
}

/**
 * M1028: resolves an omitted-argument sentinel (undefined/null/'') to the
 * function's W3C 6.1 omitted default; any other value passes through. This
 * mirrors the CSS chain parser's empty-argument defaults so a direct
 * `filterMatrixFor('grayscale', undefined)` builds the full-effect grayscale
 * matrix instead of throwing on a missing value.
 */
export function omittedFilterDefault(name) {
  const fn = String(name).trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(OMITTED_DEFAULTS, fn) ? OMITTED_DEFAULTS[fn] : undefined;
}

function resolveOmittedValue(fn, value) {
  if (value === undefined || value === null || value === '') {
    const fallback = omittedFilterDefault(fn);
    if (fallback === undefined) {
      throw new RangeError(`filterMatrixFor: unsupported color filter '${String(fn)}'`);
    }
    return fallback;
  }
  return value;
}

export function filterMatrixFor(name, value) {
  const fn = String(name).trim().toLowerCase();
  const input = resolveOmittedValue(fn, value);
  switch (fn) {
    case 'brightness': {
      const v = Math.max(0, unclampedAmount(input, 'brightness'));
      return { matrix: [v, 0, 0, 0, v, 0, 0, 0, v], offset: [0, 0, 0], alpha: 1 };
    }
    case 'grayscale': {
      const p = clamp01(unitAmount(input, 'grayscale'));
      const inv = 1 - p;
      return {
        matrix: [
          inv + LUMA_R * p, LUMA_G * p, LUMA_B * p,
          LUMA_R * p, inv + LUMA_G * p, LUMA_B * p,
          LUMA_R * p, LUMA_G * p, inv + LUMA_B * p,
        ],
        offset: [0, 0, 0],
        alpha: 1,
      };
    }
    case 'contrast': {
      const v = Math.max(0, unclampedAmount(input, 'contrast'));
      const o = 0.5 - 0.5 * v;
      return { matrix: [v, 0, 0, 0, v, 0, 0, 0, v], offset: [o, o, o], alpha: 1 };
    }
    case 'saturate': {
      const v = Math.max(0, unclampedAmount(input, 'saturate'));
      const inv = 1 - v;
      return {
        matrix: [
          inv * LUMA_R + v, inv * LUMA_G, inv * LUMA_B,
          inv * LUMA_R, inv * LUMA_G + v, inv * LUMA_B,
          inv * LUMA_R, inv * LUMA_G, inv * LUMA_B + v,
        ],
        offset: [0, 0, 0],
        alpha: 1,
      };
    }
    case 'sepia': {
      const p = clamp01(unitAmount(input, 'sepia'));
      const inv = 1 - p;
      return {
        matrix: [
          inv + p * 0.393, p * 0.769, p * 0.189,
          p * 0.349, inv + p * 0.686, p * 0.168,
          p * 0.272, p * 0.534, inv + p * 0.131,
        ],
        offset: [0, 0, 0],
        alpha: 1,
      };
    }
    case 'invert': {
      const p = clamp01(unitAmount(input, 'invert'));
      const a = 1 - 2 * p;
      const o = p;
      return { matrix: [a, 0, 0, 0, a, 0, 0, 0, a], offset: [o, o, o], alpha: 1 };
    }
    case 'hue-rotate': {
      // The angle is intentionally not normalized (W3C Filter Effects 6.1: implementations must
      // not normalize hue-rotate angles so animations beyond 360deg stay observable).
      const deg = parseAngleDegrees(input, 'hue-rotate');
      const rad = (deg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      return {
        matrix: [
          LUMA_R + cos * (1 - LUMA_R) - sin * LUMA_R,
          LUMA_G - cos * LUMA_G - sin * LUMA_G,
          LUMA_B - cos * LUMA_B + sin * (1 - LUMA_B),
          LUMA_R - cos * LUMA_R + sin * 0.143,
          LUMA_G + cos * (1 - LUMA_G) + sin * 0.140,
          LUMA_B - cos * LUMA_B - sin * 0.283,
          LUMA_R - cos * LUMA_R - sin * (1 - LUMA_R),
          LUMA_G - cos * LUMA_G + sin * LUMA_G,
          LUMA_B + cos * (1 - LUMA_B) + sin * LUMA_B,
        ],
        offset: [0, 0, 0],
        alpha: 1,
      };
    }
    case 'opacity': {
      const p = clamp01(unitAmount(input, 'opacity'));
      return { matrix: identityMatrix(), offset: [0, 0, 0], alpha: p };
    }
    default:
      throw new RangeError(`filterMatrixFor: unsupported color filter '${String(name)}'`);
  }
}

/**
 * Builds the stepwise filter state. `steps` is the ordered list of per-step color matrices and
 * offsets (opacity folded into `alpha`); shaders must loop over `steps` in order and clamp to
 * [0,1] after every step (docs/03 9.2), then multiply alpha by `filterAlpha`.
 * `matrix`/`offset` (aliases colorMatrix/colorOffset) are the explicit offline composition kept
 * for diagnostics and must not be used as a stepwise-equivalent render path.
 */
export function buildFilterState(filter, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const parsed = typeof filter === 'string' ? parseCssFilter(filter, opts) : normalizeParsedFilter(filter);
  const rawFunctions = Array.isArray(parsed.functions) ? parsed.functions : [];
  const rawCount = rawFunctions.length;
  let matrixCount = 0;
  for (let i = 0; i < rawCount; i += 1) {
    if (COLOR_MATRIX_FUNCTIONS.has(rawFunctions[i].name)) matrixCount += 1;
  }
  const truncated = matrixCount > FILTER_MAX_OPS;
  const steps = [];
  // opacity() never consumes a matrix step and is folded even past the 8-matrix-step truncation
  // (baseline folds every opacity() before checking steps.length >= FILTER_MAX_OPS).
  // M826: a present-but-undefined/null/non-finite/garbage opacity option
  // previously folded to alpha 0 (Number(x) || 0), silently blanking the
  // filter. Missing opacity defaults to 1; present non-finite fails closed
  // like descriptor/step alpha validation elsewhere in this module.
  let filterAlpha = 1;
  if (opts.opacity !== undefined && opts.opacity !== null) {
    // M826-r2: ''/[]/[x]/true coerce to finite numbers via Number(), so gate
    // on strictFiniteNumber first — those previously folded to alpha 0/1
    // silently (the exact blank-defect G3 closed for NaN/garbage strings).
    const opacityValue = strictFiniteNumber(opts.opacity);
    if (!Number.isFinite(opacityValue)) {
      throw new RangeError(`buildFilterState: opacity option must be finite, got ${String(opts.opacity)}`);
    }
    filterAlpha = clamp01(opacityValue);
  }
  for (let i = 0; i < rawCount; i += 1) {
    const fn = rawFunctions[i];
    if (fn.name !== 'opacity') continue;
    const fnValue = fn.value;
    const amount = fnValue === undefined || fnValue === null || fnValue === '' ? 1 : fnValue;
    filterAlpha *= clamp01(unitAmount(amount, 'opacity'));
  }
  for (let i = 0; i < rawCount && steps.length < FILTER_MAX_OPS; i += 1) {
    const fn = rawFunctions[i];
    if (!COLOR_MATRIX_FUNCTIONS.has(fn.name)) continue;
    const computed = filterMatrixFor(fn.name, fn.value);
    steps.push({
      name: fn.name,
      value: fn.value,
      matrix: computed.matrix,
      offset: computed.offset,
      alpha: 1,
    });
  }
  const composed = steps.length > 0
    ? composeFilterMatrices(steps)
    : { matrix: identityMatrix(), offset: [0, 0, 0], alpha: 1 };

  const chainLabel = `chain>${FILTER_MAX_OPS}`;
  const unsupported = Array.isArray(parsed.unsupported) ? parsed.unsupported.slice() : [];
  let supported = parsed.supported !== false;
  const warnings = Array.isArray(parsed.warnings) ? parsed.warnings.slice() : [];
  if (truncated && !unsupported.includes(chainLabel)) {
    if (!warnings.includes(chainLabel)) warnings.push(chainLabel);
    if (opts.enforceMaxOps !== false) {
      unsupported.push(chainLabel);
      supported = false;
    }
  }

  return {
    ...parsed,
    steps,
    clampEachStep: true,
    stepCount: steps.length,
    truncated,
    opacity: parsed.opacity,
    alpha: filterAlpha,
    filterAlpha,
    hasColorOps: steps.length > 0,
    needsOffscreenPass: parsed.blurPx > 0 || rawFunctions.some((fn) => fn.name === 'blur' || fn.name === 'drop-shadow'),
    supported,
    unsupported,
    warnings,
    colorMatrix: composed.matrix,
    colorOffset: composed.offset,
    matrix: composed.matrix,
    offset: composed.offset,
  };
}

function descriptorFromState(state) {
  return {
    kind: 'filter-steps',
    steps: state.steps.map((step) => ({
      name: step.name,
      value: step.value,
      matrix: step.matrix.slice(),
      offset: step.offset.slice(),
      alpha: 1,
    })),
    clampEachStep: true,
    stepCount: state.steps.length,
    alpha: state.alpha,
    filterAlpha: state.alpha,
    opacity: state.opacity,
    blurPx: state.blurPx,
    supported: state.supported,
    unsupported: state.unsupported.slice(),
    warnings: state.warnings.slice(),
    functions: state.functions,
    truncated: state.truncated,
    hasColorOps: state.steps.length > 0,
    needsOffscreenPass: state.needsOffscreenPass,
    composed: {
      matrix: state.matrix.slice(),
      offset: state.offset.slice(),
      alpha: state.alpha,
    },
  };
}

function normalizeFilterOffset(source) {
  if (!source) return [0, 0, 0];
  const raw = source.offset !== undefined ? source.offset : source.offsets;
  if (raw === undefined || raw === null) return [0, 0, 0];
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length < 3) throw new RangeError('buildFilterMatrix: offset must have 3 elements');
    return raw.slice(0, 3).map((entry, index) => {
      const n = strictFiniteNumber(entry);
      if (!Number.isFinite(n)) throw new RangeError(`buildFilterMatrix: offset[${index}] must be finite`);
      return n;
    });
  }
  throw new TypeError('buildFilterMatrix: offset must be a 3-element array');
}

function descriptorFromMatrix(matrixSource, metaSource, name, value) {
  if (!Array.isArray(matrixSource) || matrixSource.length !== 9) {
    throw new TypeError('buildFilterMatrix: matrix must be a 9-element array');
  }
  const matrix = matrixSource.map((entry, index) => {
    const n = strictFiniteNumber(entry);
    if (!Number.isFinite(n)) throw new RangeError(`buildFilterMatrix: matrix[${index}] must be finite`);
    return n;
  });
  const offset = normalizeFilterOffset(metaSource);
  // M826-r2 (#3): null descriptor alpha is missing like an absent one (the
  // step-level rule below), not Number(null) === 0.
  const alpha = metaSource && metaSource.alpha !== undefined && metaSource.alpha !== null
    ? strictFiniteNumber(metaSource.alpha)
    : 1;
  if (!Number.isFinite(alpha)) throw new RangeError('buildFilterMatrix: alpha must be finite');
  const stepName = typeof name === 'string' && name.length > 0 ? name : 'matrix';
  const steps = [{ name: stepName, value, matrix: matrix.slice(), offset: offset.slice(), alpha: 1 }];
  return {
    kind: 'filter-steps',
    steps,
    clampEachStep: true,
    stepCount: 1,
    alpha,
    filterAlpha: alpha,
    opacity: alpha,
    blurPx: 0,
    supported: true,
    unsupported: [],
    warnings: [],
    functions: [{ name: stepName, value, raw: stepName }],
    truncated: false,
    hasColorOps: true,
    needsOffscreenPass: false,
    composed: {
      matrix: matrix.slice(),
      offset: offset.slice(),
      alpha,
    },
  };
}

/**
 * Main filter builder: returns a stepwise descriptor ({ kind: 'filter-steps', steps, alpha, ... })
 * so callers apply each step with a clamp in between (W3C stepwise clamp, docs/03 9.2).
 * Use composeFilterMatrices(steps) when an explicit single-matrix composition is wanted.
 *
 * Accepted inputs:
 * - stepwise descriptor ({ steps, alpha, ... }) — cloned;
 * - matrix descriptor ({ matrix, offset, alpha }) such as filterMatrixFor() output, or a
 *   9-element matrix array with optional own offset/offsets/alpha metadata — one matrix step;
 * - CSS filter chain string ('brightness(2) contrast(0.5)'), 'none' / '' / undefined -> empty steps;
 * - single function + value ('contrast', 0.5) or { filter, opacity } options object.
 */
export function buildFilterMatrix(input, value) {
  if (input && typeof input === 'object' && value === undefined) {
    if (Array.isArray(input.steps)) {
      const steps = input.steps.map((step, index) => {
        if (!step || !Array.isArray(step.matrix) || step.matrix.length !== 9) {
          throw new TypeError('buildFilterMatrix: each step needs a 9-element matrix');
        }
        const matrix = step.matrix.map((entry, entryIndex) => {
          const n = strictFiniteNumber(entry);
          if (!Number.isFinite(n)) {
            throw new RangeError(`buildFilterMatrix: steps[${index}].matrix[${entryIndex}] must be finite`);
          }
          return n;
        });
        let stepAlpha = 1;
        if (step.alpha !== undefined && step.alpha !== null) {
          stepAlpha = strictFiniteNumber(step.alpha);
          if (!Number.isFinite(stepAlpha)) {
            throw new RangeError(`buildFilterMatrix: steps[${index}].alpha must be finite`);
          }
        }
        return {
          name: step.name || 'step',
          value: step.value,
          matrix,
          offset: normalizeFilterOffset(step),
          alpha: stepAlpha,
        };
      });
      // M826-r2 (#3): null descriptor alpha is missing like an absent one
      // (the step-level rule above), not Number(null) === 0.
      const alpha = input.alpha !== undefined && input.alpha !== null ? strictFiniteNumber(input.alpha) : 1;
      if (!Number.isFinite(alpha)) throw new RangeError('buildFilterMatrix: alpha must be finite');
      const composed = composeFilterMatrices(steps);
      return {
        kind: 'filter-steps',
        steps,
        clampEachStep: true,
        stepCount: steps.length,
        alpha,
        filterAlpha: alpha,
        opacity: alpha,
        blurPx: input.blurPx || 0,
        supported: input.supported !== false,
        unsupported: Array.isArray(input.unsupported) ? input.unsupported.slice() : [],
        warnings: Array.isArray(input.warnings) ? input.warnings.slice() : [],
        functions: Array.isArray(input.functions) ? input.functions : [],
        truncated: Boolean(input.truncated),
        hasColorOps: steps.length > 0,
        needsOffscreenPass: Boolean(input.needsOffscreenPass),
        composed: {
          matrix: composed.matrix,
          offset: composed.offset,
          alpha,
        },
      };
    }
    if (Array.isArray(input)) {
      return descriptorFromMatrix(input, input, input.name, input.value);
    }
    if (input.matrix !== undefined) {
      if (!Array.isArray(input.matrix) && !ArrayBuffer.isView(input.matrix)) {
        throw new TypeError('buildFilterMatrix: matrix must be a 9-element array');
      }
      return descriptorFromMatrix(Array.from(input.matrix), input, input.name, input.value);
    }
    const spec = input.filter !== undefined ? input.filter : input.value;
    return descriptorFromState(buildFilterState(spec, input));
  }
  if (value === undefined && (input === undefined || input === null)) {
    return descriptorFromState(buildFilterState('none'));
  }
  if (value === undefined && typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed === '' || trimmed.toLowerCase() === 'none') {
      return descriptorFromState(buildFilterState('none'));
    }
    if (/\(/.test(input)) {
      return descriptorFromState(buildFilterState(input));
    }
  }
  const result = filterMatrixFor(input, value);
  const name = String(input).trim().toLowerCase();
  const isOpacity = name === 'opacity';
  const steps = isOpacity
    ? []
    : [{ name, value, matrix: result.matrix.slice(), offset: result.offset.slice(), alpha: 1 }];
  const alpha = isOpacity ? result.alpha : 1;
  return {
    kind: 'filter-steps',
    steps,
    clampEachStep: true,
    stepCount: steps.length,
    alpha,
    filterAlpha: alpha,
    opacity: alpha,
    blurPx: 0,
    supported: true,
    unsupported: [],
    warnings: [],
    functions: [{ name, value, raw: `${name}(${String(value)})` }],
    truncated: false,
    hasColorOps: !isOpacity,
    needsOffscreenPass: false,
    composed: {
      matrix: result.matrix.slice(),
      offset: result.offset.slice(),
      alpha,
    },
  };
}

function readMetaOffset(source, explicitOffset) {
  if (explicitOffset) return explicitOffset;
  if (!source) return [0, 0, 0];
  if (source.offset) return source.offset;
  if (source.offsets) return source.offsets;
  return [0, 0, 0];
}

function readMetaAlpha(source, explicitAlpha) {
  // M826-r2: explicit undefined/null both mean "no explicit alpha" (null was
  // the one remaining path that folded to 0 via Number(null) downstream);
  // descriptor alpha:null was already missing, and stays missing here.
  if (explicitAlpha !== undefined && explicitAlpha !== null) return explicitAlpha;
  if (source && source.alpha !== undefined && source.alpha !== null) return source.alpha;
  return 1;
}

/**
 * Matrix layout contract (M1028, verified against downstream consumers):
 * `matrix` is a row-major 3x3 for column vectors, v' = M*v + offset. The
 * group-layer shader (`blur.mjs GROUP_LAYER_FRAGMENT`, matrix data uploaded
 * flat via `uniformMatrix3fv`-style flat arrays) and `filter-exec.mjs`
 * consume exactly this row-major layout step-by-step with a [0,1] clamp
 * after every step, un-premultiplying the sampled texel first
 * (`applyFilterSteps(plain / a) * a`) — so `filterMatrixFor` matrices are
 * defined over NON-premultiplied, sRGB [0,1] samples. `applyFilterMatrix`
 * below mirrors that contract in JS and returns premultiplied output.
 *
 * Applies a filter to a NON-premultiplied input rgb [r, g, b] or [r, g, b, a].
 *
 * Accepted targets:
 * - stepwise descriptor from buildFilterMatrix / buildFilterState ({ steps, alpha });
 * - single step object { matrix: [9], offset: [3], alpha };
 * - 9-element matrix array (own offset/offsets/alpha metadata on the array is honored).
 *
 * Each step is evaluated in order with clamp01 after every step (stepwise clamp). The filter
 * alpha (explicit argument, else descriptor alpha, default 1) multiplies the input alpha and is
 * applied once after all color steps. Returned RGB channels are PREMULTIPLIED by the returned
 * alpha (shader-ready premultiplied form): [r*a, g*a, b*a], with the alpha appended when the input
 * carried an alpha channel or a !== 1.
 */
export function applyFilterMatrix(matrixOrState, rgb, offset, alpha) {
  if (!rgb || typeof rgb.length !== 'number' || rgb.length < 3) {
    throw new TypeError('applyFilterMatrix: rgb must be [r, g, b] or [r, g, b, a]');
  }
  // Fail closed on non-finite input channels instead of propagating NaN into shader-ready output
  // (clamp01 leaves NaN untouched). Finite out-of-range channels still clamp as before.
  // M826-r2: strictFiniteNumber so ''/true/[] channels fail closed instead of
  // coercing to 0/1 through Number().
  for (let i = 0; i < Math.min(4, rgb.length); i += 1) {
    if (!Number.isFinite(strictFiniteNumber(rgb[i]))) {
      throw new RangeError(`applyFilterMatrix: rgb[${i}] must be finite, got ${String(rgb[i])}`);
    }
  }
  if (offset !== undefined && offset !== null) {
    if (!Array.isArray(offset) && !ArrayBuffer.isView(offset)) {
      throw new TypeError('applyFilterMatrix: offset must be a 3-element array');
    }
    if (offset.length < 3) throw new TypeError('applyFilterMatrix: offset must be a 3-element array');
    for (let i = 0; i < 3; i += 1) {
      if (!Number.isFinite(strictFiniteNumber(offset[i]))) {
        throw new RangeError(`applyFilterMatrix: offset[${i}] must be finite, got ${String(offset[i])}`);
      }
    }
  }
  if (!matrixOrState || typeof matrixOrState !== 'object') {
    throw new TypeError('applyFilterMatrix: matrixOrState must be a filter descriptor, step object or 9-element array');
  }
  let r;
  let g;
  let b;
  let filterAlpha;
  if (Array.isArray(matrixOrState.steps)) {
    r = strictFiniteNumber(rgb[0]);
    g = strictFiniteNumber(rgb[1]);
    b = strictFiniteNumber(rgb[2]);
    for (const step of matrixOrState.steps) {
      if (!step || !Array.isArray(step.matrix) || step.matrix.length !== 9) {
        throw new TypeError('applyFilterMatrix: each step needs a 9-element matrix');
      }
      const s = step.matrix;
      const m0 = finiteEntry(s, 0, APPLY_STEP_MATRIX_LABEL);
      const m1 = finiteEntry(s, 1, APPLY_STEP_MATRIX_LABEL);
      const m2 = finiteEntry(s, 2, APPLY_STEP_MATRIX_LABEL);
      const m3 = finiteEntry(s, 3, APPLY_STEP_MATRIX_LABEL);
      const m4 = finiteEntry(s, 4, APPLY_STEP_MATRIX_LABEL);
      const m5 = finiteEntry(s, 5, APPLY_STEP_MATRIX_LABEL);
      const m6 = finiteEntry(s, 6, APPLY_STEP_MATRIX_LABEL);
      const m7 = finiteEntry(s, 7, APPLY_STEP_MATRIX_LABEL);
      const m8 = finiteEntry(s, 8, APPLY_STEP_MATRIX_LABEL);
      let rawStepOffset = step.offset;
      if (rawStepOffset === undefined || rawStepOffset === null) rawStepOffset = step.offsets;
      let o0 = 0;
      let o1 = 0;
      let o2 = 0;
      if (rawStepOffset !== undefined && rawStepOffset !== null) {
        if (!Array.isArray(rawStepOffset) && !ArrayBuffer.isView(rawStepOffset)) {
          throw new TypeError('applyFilterMatrix: step.offset must be an array');
        }
        if (rawStepOffset.length !== 3) {
          throw new TypeError('applyFilterMatrix: step.offset must have 3 entries');
        }
        o0 = finiteEntry(rawStepOffset, 0, APPLY_STEP_OFFSET_LABEL);
        o1 = finiteEntry(rawStepOffset, 1, APPLY_STEP_OFFSET_LABEL);
        o2 = finiteEntry(rawStepOffset, 2, APPLY_STEP_OFFSET_LABEL);
      }
      if (step.alpha !== undefined && step.alpha !== null && !Number.isFinite(strictFiniteNumber(step.alpha))) {
        throw new RangeError('applyFilterMatrix: step.alpha must be finite');
      }
      const nr = clamp01(m0 * r + m1 * g + m2 * b + o0);
      const ng = clamp01(m3 * r + m4 * g + m5 * b + o1);
      const nb = clamp01(m6 * r + m7 * g + m8 * b + o2);
      r = nr;
      g = ng;
      b = nb;
    }
    filterAlpha = strictFiniteNumber(readMetaAlpha(matrixOrState, alpha));
  } else if (Array.isArray(matrixOrState)) {
    if (matrixOrState.length !== 9) throw new TypeError('applyFilterMatrix: matrix must be a 9-element array');
    const m0 = finiteEntry(matrixOrState, 0, APPLY_MATRIX_LABEL);
    const m1 = finiteEntry(matrixOrState, 1, APPLY_MATRIX_LABEL);
    const m2 = finiteEntry(matrixOrState, 2, APPLY_MATRIX_LABEL);
    const m3 = finiteEntry(matrixOrState, 3, APPLY_MATRIX_LABEL);
    const m4 = finiteEntry(matrixOrState, 4, APPLY_MATRIX_LABEL);
    const m5 = finiteEntry(matrixOrState, 5, APPLY_MATRIX_LABEL);
    const m6 = finiteEntry(matrixOrState, 6, APPLY_MATRIX_LABEL);
    const m7 = finiteEntry(matrixOrState, 7, APPLY_MATRIX_LABEL);
    const m8 = finiteEntry(matrixOrState, 8, APPLY_MATRIX_LABEL);
    const metaOffset = offset !== undefined && offset !== null ? offset : readMetaOffset(matrixOrState, undefined);
    let o0 = 0;
    let o1 = 0;
    let o2 = 0;
    if (metaOffset !== undefined && metaOffset !== null) {
      if (!Array.isArray(metaOffset) && !ArrayBuffer.isView(metaOffset)) {
        throw new TypeError('applyFilterMatrix: offset must be an array');
      }
      if (metaOffset.length !== 3) throw new TypeError('applyFilterMatrix: offset must have 3 entries');
      o0 = finiteEntry(metaOffset, 0, APPLY_OFFSET_LABEL);
      o1 = finiteEntry(metaOffset, 1, APPLY_OFFSET_LABEL);
      o2 = finiteEntry(metaOffset, 2, APPLY_OFFSET_LABEL);
    }
    const r0 = Number(rgb[0]);
    const g0 = Number(rgb[1]);
    const b0 = Number(rgb[2]);
    r = clamp01(m0 * r0 + m1 * g0 + m2 * b0 + o0);
    g = clamp01(m3 * r0 + m4 * g0 + m5 * b0 + o1);
    b = clamp01(m6 * r0 + m7 * g0 + m8 * b0 + o2);
    filterAlpha = strictFiniteNumber(readMetaAlpha(matrixOrState, alpha));
  } else if (Array.isArray(matrixOrState.matrix) && matrixOrState.matrix.length === 9) {
    const s = matrixOrState.matrix;
    const m0 = finiteEntry(s, 0, APPLY_MATRIX_LABEL);
    const m1 = finiteEntry(s, 1, APPLY_MATRIX_LABEL);
    const m2 = finiteEntry(s, 2, APPLY_MATRIX_LABEL);
    const m3 = finiteEntry(s, 3, APPLY_MATRIX_LABEL);
    const m4 = finiteEntry(s, 4, APPLY_MATRIX_LABEL);
    const m5 = finiteEntry(s, 5, APPLY_MATRIX_LABEL);
    const m6 = finiteEntry(s, 6, APPLY_MATRIX_LABEL);
    const m7 = finiteEntry(s, 7, APPLY_MATRIX_LABEL);
    const m8 = finiteEntry(s, 8, APPLY_MATRIX_LABEL);
    const metaOffset = offset !== undefined && offset !== null ? offset : readMetaOffset(matrixOrState, undefined);
    let o0 = 0;
    let o1 = 0;
    let o2 = 0;
    if (metaOffset !== undefined && metaOffset !== null) {
      if (!Array.isArray(metaOffset) && !ArrayBuffer.isView(metaOffset)) {
        throw new TypeError('applyFilterMatrix: offset must be an array');
      }
      if (metaOffset.length !== 3) throw new TypeError('applyFilterMatrix: offset must have 3 entries');
      o0 = finiteEntry(metaOffset, 0, APPLY_OFFSET_LABEL);
      o1 = finiteEntry(metaOffset, 1, APPLY_OFFSET_LABEL);
      o2 = finiteEntry(metaOffset, 2, APPLY_OFFSET_LABEL);
    }
    const r0 = Number(rgb[0]);
    const g0 = Number(rgb[1]);
    const b0 = Number(rgb[2]);
    r = clamp01(m0 * r0 + m1 * g0 + m2 * b0 + o0);
    g = clamp01(m3 * r0 + m4 * g0 + m5 * b0 + o1);
    b = clamp01(m6 * r0 + m7 * g0 + m8 * b0 + o2);
    filterAlpha = strictFiniteNumber(readMetaAlpha(matrixOrState, alpha));
  } else {
    throw new TypeError('applyFilterMatrix: matrix must be a 9-element array');
  }
  if (!Number.isFinite(filterAlpha)) throw new RangeError('applyFilterMatrix: alpha must be finite');
  const inputAlpha = rgb.length >= 4 ? clamp01(strictFiniteNumber(rgb[3])) : 1;
  const aOut = clamp01(inputAlpha * filterAlpha);
  const out = [r * aOut, g * aOut, b * aOut];
  if (rgb.length >= 4 || aOut !== 1) out.push(aOut);
  return out;
}

function createEmptyFilterParse() {
  return {
    brightness: 1,
    grayscale: 0,
    contrast: 1,
    saturate: 1,
    sepia: 0,
    invert: 0,
    hueRotateDeg: 0,
    blurPx: 0,
    opacity: 1,
    supported: true,
    unsupported: [],
    functions: [],
    warnings: [],
  };
}

// M1454: single pure adapter from kernel `parseFilterList` steps
// (value-core-adapter.mjs) to the executable function entries consumed by
// `buildFilterState` / `filter-exec.mjs`. `drop-shadow` carries the canonical
// structured record ({ type, offsetX, offsetY, blur, color:{r,g,b,a} });
// `url()` is syntactically valid canonical syntax but has no renderer here, so
// it stays recorded in functions[] and fails closed via `unsupported: ['url']`.
function mapCanonicalFilterStep(result, step, raw, options) {
  const type = step.type;
  if (type === 'url') {
    result.functions.push({ name: 'url', value: step.url, raw });
    pushUnsupported(result, 'url', raw);
    return;
  }
  if (type === 'drop-shadow') {
    result.functions.push({
      name: 'drop-shadow',
      value: {
        type: 'drop-shadow',
        offsetX: step.offsetX,
        offsetY: step.offsetY,
        blur: step.blur,
        color: { r: step.color.r, g: step.color.g, b: step.color.b, a: step.color.a },
      },
      raw,
    });
    return;
  }
  if (type === 'blur') {
    result.functions.push({ name: 'blur', value: step.value, raw });
    result.blurPx += step.value;
    if (!options.supportBlur && options.strictUnsupported) {
      pushUnsupported(result, 'blur', raw);
    }
    return;
  }
  if (type === 'hue-rotate') {
    result.functions.push({ name: 'hue-rotate', value: step.value, raw });
    result.hueRotateDeg += step.value;
    return;
  }
  if (!COLOR_FUNCTIONS.has(type)) return;
  result.functions.push({ name: type, value: step.value, raw });
  switch (type) {
    case 'brightness':
      result.brightness *= step.value;
      break;
    case 'grayscale':
      result.grayscale = clamp01(1 - (1 - result.grayscale) * (1 - step.value));
      break;
    case 'contrast':
      result.contrast *= step.value;
      break;
    case 'saturate':
      result.saturate *= step.value;
      break;
    case 'sepia':
      result.sepia = clamp01(1 - (1 - result.sepia) * (1 - step.value));
      break;
    case 'invert':
      // invert(a).invert(b) composes to invert(a + b - 2ab) — not the
      // 1-(1-a)(1-b) fold used for grayscale/sepia (M1028).
      result.invert = clamp01(result.invert + step.value - 2 * result.invert * step.value);
      break;
    case 'opacity':
      result.opacity *= step.value;
      break;
    default:
      break;
  }
}

// Lexical top-level split used only to recover raw token slices and per-function
// error attribution when kernel `parseFilterList` rejects the whole chain.
// Every function token is still parsed by kernel `parseFilterList`.
const FILTER_TOKEN_CACHE_LIMIT = 64;
const filterTokenCache = new Map();

// Bounded memo for the pure lexical token split. Repeated identical filter
// strings (common across sibling nodes) reuse one frozen token list; tokens
// are internal to parseCssFilter and never exposed to callers.
function splitCssFilterTokens(source) {
  const cached = filterTokenCache.get(source);
  if (cached !== undefined) return cached;
  const tokens = splitCssFilterTokensUncached(source);
  for (const token of tokens) Object.freeze(token);
  Object.freeze(tokens);
  if (filterTokenCache.size >= FILTER_TOKEN_CACHE_LIMIT) {
    filterTokenCache.delete(filterTokenCache.keys().next().value);
  }
  filterTokenCache.set(source, tokens);
  return tokens;
}

function isFilterSpaceCode(c) {
  if (c === 32) return true;
  if (c >= 9 && c <= 13) return true;
  if (c < 0x00a0) return false;
  return c === 0x00a0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a)
    || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f
    || c === 0x3000 || c === 0xfeff;
}

function isFilterNameCode(c) {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45;
}

function splitCssFilterTokensUncached(source) {
  const tokens = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    while (i < n && isFilterSpaceCode(source.charCodeAt(i))) i += 1;
    if (i >= n) break;
    const nameStart = i;
    while (i < n && isFilterNameCode(source.charCodeAt(i))) i += 1;
    if (i === nameStart) {
      tokens.push({ type: 'error', detail: source.slice(i, i + 10), name: source[i] });
      i += 1;
      continue;
    }
    const name = source.slice(nameStart, i).toLowerCase();
    while (i < n && isFilterSpaceCode(source.charCodeAt(i))) i += 1;
    if (i >= n || source.charCodeAt(i) !== 40) {
      tokens.push({ type: 'error', detail: `${name}: missing '('`, name });
      while (i < n && source.charCodeAt(i) !== 41 && !isFilterSpaceCode(source.charCodeAt(i))) i += 1;
      continue;
    }
    i += 1;
    const argsStart = i;
    let depth = 1;
    let quote = 0;
    while (i < n && depth > 0) {
      const c = source.charCodeAt(i);
      if (quote !== 0) {
        if (c === 92) i += 1;
        else if (c === quote) quote = 0;
      } else if (c === 34 || c === 39) {
        quote = c;
      } else if (c === 40) {
        depth += 1;
      } else if (c === 41) {
        depth -= 1;
        if (depth === 0) break;
      }
      i += 1;
    }
    if (depth !== 0) {
      tokens.push({ type: 'error', detail: `${name}: unclosed '('`, name });
      break;
    }
    const args = source.slice(argsStart, i);
    i += 1;
    tokens.push({ type: 'fn', name, args, raw: source.slice(nameStart, i) });
  }
  return tokens;
}

function recordInvalidFilterToken(result, token) {
  const rawArgs = token.args.trim();
  if (token.name === 'drop-shadow') {
    pushUnsupported(result, 'drop-shadow', token.raw);
    if (rawArgs.length === 0) {
      result.warnings.push('drop-shadow requires shadow arguments');
      return;
    }
    // Malformed drop-shadow arguments keep their raw form so filter-exec's
    // strict shadow reader fails closed with INVALID_ITEM instead of silently
    // dropping the shadow.
    result.functions.push({ name: 'drop-shadow', value: rawArgs, raw: token.raw });
    result.warnings.push(`drop-shadow: invalid shadow arguments '${rawArgs}'`);
    return;
  }
  pushUnsupported(result, token.name || 'malformed', token.raw);
  result.warnings.push(`${token.name || 'filter'}: invalid filter function '${token.raw}'`);
}

// Kernel-only value core routing: every filter-list parse goes through lazy
// `resolveValueCoreAdapter().parseFilterList` with the verified adapter option
// shape (`{ currentColor, lengthCtx, strict }`). No JS `parseFilterList` oracle
// fallback exists. An unbound adapter throws typed `ValueCoreAdapterError`
// (`MISSING_EXPORTS`, fail-closed); adapter `null` (kernel status 1/2 with
// `strict: false`, the default) matches the oracle's null-on-invalid contract
// while `strict: true` surfaces status 1/2 as typed `ValueCoreAdapterError`.
// Kernel `ValueCoreAdapterError` faults (status 3/4/11/12, traps, structural
// failures) always propagate untouched instead of folding into invalid-token
// diagnostics, `'none'`, or an identity result.
function parseCanonicalFilterList(text, canonicalOpts) {
  let adapter;
  try {
    adapter = resolveValueCoreAdapter();
  } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
    throw new ValueCoreAdapterError(
      `value core adapter resolution failed: ${error && error.message ? error.message : String(error)}`,
      VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
      { operation: 'parseFilterList', reason: 'provider-resolve-failed', cause: error },
    );
  }
  if (!adapter) {
    throw new ValueCoreAdapterError(
      'filter parsing requires a bound value core adapter (fail-closed, no JS parseFilterList fallback)',
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      { operation: 'parseFilterList', reason: 'value-core-adapter-unbound' },
    );
  }
  try {
    return adapter.parseFilterList(text, canonicalOpts);
  } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
    throw new ValueCoreAdapterError(
      `value core parseFilterList threw: ${error && error.message ? error.message : String(error)}`,
      VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
      { operation: 'parseFilterList', cause: error },
    );
  }
}

/**
 * Parse a CSS filter chain string kernel-only through the bound value core
 * adapter's `parseFilterList` (`resolveValueCoreAdapter()`) and return the
 * legacy summary/functions shape. Requires a bound value core adapter:
 * when unbound, throws `ValueCoreAdapterError` (never calls the JS oracle).
 * `functions[]` entries are `{ name, value, raw }` with numeric values for
 * colour/blur/hue-rotate/opacity functions, the canonical structured record
 * (`{ type:'drop-shadow', offsetX, offsetY, blur, color }`) for drop-shadow and
 * the URL string for `url()`. Invalid tokens (adapter `null` with default
 * `strict: false`) are reported per function in `unsupported[]`/`warnings[]`
 * (fail-closed, keeping valid siblings for diagnostics); pass `strict: true`
 * to throw typed `ValueCoreAdapterError` (`STATUS_EMPTY` / `INVALID_VALUE`)
 * instead. `url()` is recorded as unsupported because no SVG filter graph
 * is executable, and an over-budget colour chain (> FILTER_MAX_OPS matrix
 * steps) reports `chain>8`.
 */
export function parseCssFilter(input, options = {}) {
  const result = createEmptyFilterParse();
  const opts = options && typeof options === 'object' ? options : {};
  const source = input === undefined || input === null ? 'none' : String(input).trim();

  const adapterOpts = { strict: opts.strict !== undefined ? opts.strict : false };
  if (opts.currentColor !== undefined) adapterOpts.currentColor = opts.currentColor;
  if (opts.lengthCtx !== undefined && opts.lengthCtx !== null) adapterOpts.lengthCtx = opts.lengthCtx;

  if (source === '' || source.toLowerCase() === 'none') {
    // Route through the kernel too so unbound/kernel faults never silently
    // degrade into an empty filter result; `''` yields kernel status 1 (null
    // in non-strict mode, STATUS_EMPTY in strict mode), `'none'` yields [].
    parseCanonicalFilterList(source, adapterOpts);
    return result;
  }

  const tokens = splitCssFilterTokens(source);
  const canonicalChain = parseCanonicalFilterList(source, adapterOpts);
  if (Array.isArray(canonicalChain)) {
    const tokenCount = tokens.length;
    let fnCount = 0;
    for (let i = 0; i < tokenCount; i += 1) {
      if (tokens[i].type === 'fn') fnCount += 1;
    }
    if (fnCount === canonicalChain.length) {
      let tokenIndex = 0;
      for (let i = 0; i < canonicalChain.length; i += 1) {
        while (tokens[tokenIndex].type !== 'fn') tokenIndex += 1;
        mapCanonicalFilterStep(result, canonicalChain[i], tokens[tokenIndex].raw, opts);
        tokenIndex += 1;
      }
    } else {
      for (let i = 0; i < canonicalChain.length; i += 1) {
        mapCanonicalFilterStep(result, canonicalChain[i], '', opts);
      }
    }
  } else {
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token.type === 'error') {
        pushUnsupported(result, token.detail, token.name || 'malformed');
        continue;
      }
      const parsedToken = parseCanonicalFilterList(token.raw, adapterOpts);
      if (Array.isArray(parsedToken)) {
        for (let j = 0; j < parsedToken.length; j += 1) {
          mapCanonicalFilterStep(result, parsedToken[j], token.raw, opts);
        }
      } else {
        recordInvalidFilterToken(result, token);
      }
    }
  }

  // M1028: the scalar summaries above are a diagnostic convenience only.
  // Repeated same-function calls compose stepwise with a [0,1] clamp after
  // every step (docs/03 9.2), which is NOT always the folded scalar above:
  // contrast(2) then contrast(0.5) folds to contrast(1) = identity, but the
  // stepwise chain maps v -> clamp(2v-0.5) -> 0.5*clamp(...) + 0.25. The
  // authoritative per-step semantics live in `functions[]`/`steps`.
  result.hueRotate = result.hueRotateDeg;
  let matrixOpCount = 0;
  for (let i = 0; i < result.functions.length; i += 1) {
    if (COLOR_MATRIX_FUNCTIONS.has(result.functions[i].name)) matrixOpCount += 1;
  }
  if (matrixOpCount > FILTER_MAX_OPS) {
    const label = `chain>${FILTER_MAX_OPS}`;
    result.warnings.push(label);
    if (opts.enforceMaxOps !== false) {
      pushUnsupported(result, label, label);
    }
  }
  return result;
}

export function parseCssFilterChain(input, options = {}) {
  return parseCssFilter(input, options);
}

function normalizeParsedFilter(value) {
  const base = createEmptyFilterParse();
  if (!value || typeof value !== 'object') return base;
  if (Array.isArray(value.functions)) {
    return { ...base, ...value };
  }
  return base;
}

function pushUnsupported(result, name, raw) {
  const entry = String(name);
  if (!result.unsupported.includes(entry)) result.unsupported.push(entry);
  result.supported = false;
  void raw;
}

function parseAmountToken(token, label) {
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(%)?$/i.exec(String(token).trim());
  if (!m) throw new RangeError(`${label}: invalid numeric argument '${String(token)}'`);
  const base = Number(m[1]);
  if (!Number.isFinite(base)) throw new RangeError(`${label}: non-finite argument`);
  return m[2] ? base / 100 : base;
}

function parseAngleDegrees(value, label) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError(`${label}: non-finite angle`);
    return value;
  }
  const token = String(value).trim();
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(deg|rad|grad|turn)?$/i.exec(token);
  if (!m) throw new RangeError(`${label}: invalid angle '${token}'`);
  const num = Number(m[1]);
  if (!Number.isFinite(num)) throw new RangeError(`${label}: non-finite angle`);
  const unit = (m[2] || 'deg').toLowerCase();
  if (unit === 'rad') return (num * 180) / Math.PI;
  if (unit === 'grad') return (num * 360) / 400;
  if (unit === 'turn') return num * 360;
  return num;
}

function finiteNumber(value, label) {
  const n = strictFiniteNumber(value);
  if (!Number.isFinite(n)) throw new RangeError(`${label}: expected finite number, got ${String(value)}`);
  return n;
}

// M1028: shared percent-aware amount reader. CSS <number-percentage> accepts
// both a bare number (1.2) and a percentage (120% -> 1.2) at every entry
// point — chain parser, descriptor functions[].value, and direct
// filterMatrixFor() calls — so '200%' and 2 build the same matrix.
function unclampedAmount(value, label) {
  if (typeof value === 'string') {
    const token = value.trim();
    if (token === '') throw new RangeError(`${label}: expected finite number, got ${String(value)}`);
    return parseAmountToken(token, label);
  }
  return finiteNumber(value, label);
}

function unitAmount(value, label) {
  return clamp01(unclampedAmount(value, label));
}
