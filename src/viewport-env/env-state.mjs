import {
  ENV_SAFE_AREA_INSET_TOP,
  ENV_SAFE_AREA_INSET_RIGHT,
  ENV_SAFE_AREA_INSET_BOTTOM,
  ENV_SAFE_AREA_INSET_LEFT,
  SAFE_AREA_EDGES,
  SAFE_AREA_EDGE_BITS,
  SAFE_AREA_ENV_NAMES,
  safeAreaEdgeForEnvName,
  readSafeAreaInset,
  normalizeSafeAreaEdge,
  normalizeSafeAreaInsetsInput,
} from './safe-area.mjs';

export const ENV_W = 1 << 0;
export const ENV_H = 1 << 1;
export const ENV_DPR = 1 << 2;
export const ENV_ROOT_PX = 1 << 3;
export const ENV_HOVER = 1 << 4;
export const ENV_POINTER = 1 << 5;
export const ENV_REDUCED_MOTION = 1 << 6;
export const ENV_ORIENTATION = 1 << 7;
export const ENV_ASPECT = 1 << 8;
export const ENV_COLOR_GAMUT = 1 << 9;
export const ENV_COLOR_SCHEME = 1 << 10;
// Safe-area insets (CSS `env(safe-area-inset-*)`) change independently of the
// viewport size: rotating a notched device can swap left/right insets without
// a width/height change. Keep one bit per edge so invalidation stays precise.
// The bits live in `safe-area.mjs` as the single carrier definition that
// `env-state` reads and re-exports here for the existing import surface.
export {
  ENV_SAFE_AREA_INSET_TOP,
  ENV_SAFE_AREA_INSET_RIGHT,
  ENV_SAFE_AREA_INSET_BOTTOM,
  ENV_SAFE_AREA_INSET_LEFT,
} from './safe-area.mjs';
export {
  SAFE_AREA_EDGES,
  SAFE_AREA_EDGE_BITS,
  SAFE_AREA_ENV_NAMES,
  safeAreaEdgeForEnvName,
  getSafeAreaInset,
  getSafeAreaInsets,
} from './safe-area.mjs';

export const ENV_ALL = (
  ENV_W | ENV_H | ENV_DPR | ENV_ROOT_PX | ENV_HOVER | ENV_POINTER
  | ENV_REDUCED_MOTION | ENV_ORIENTATION | ENV_ASPECT | ENV_COLOR_GAMUT | ENV_COLOR_SCHEME
  | ENV_SAFE_AREA_INSET_TOP | ENV_SAFE_AREA_INSET_RIGHT
  | ENV_SAFE_AREA_INSET_BOTTOM | ENV_SAFE_AREA_INSET_LEFT
);

export const ENV_BITS = Object.freeze({
  ENV_W,
  ENV_H,
  ENV_DPR,
  ENV_ROOT_PX,
  ENV_HOVER,
  ENV_POINTER,
  ENV_REDUCED_MOTION,
  ENV_ORIENTATION,
  ENV_ASPECT,
  ENV_COLOR_GAMUT,
  ENV_COLOR_SCHEME,
  ENV_SAFE_AREA_INSET_TOP,
  ENV_SAFE_AREA_INSET_RIGHT,
  ENV_SAFE_AREA_INSET_BOTTOM,
  ENV_SAFE_AREA_INSET_LEFT,
  ENV_ALL,
});

export const ENV_BIT_NAMES = Object.freeze({
  [ENV_W]: 'ENV_W',
  [ENV_H]: 'ENV_H',
  [ENV_DPR]: 'ENV_DPR',
  [ENV_ROOT_PX]: 'ENV_ROOT_PX',
  [ENV_HOVER]: 'ENV_HOVER',
  [ENV_POINTER]: 'ENV_POINTER',
  [ENV_REDUCED_MOTION]: 'ENV_REDUCED_MOTION',
  [ENV_ORIENTATION]: 'ENV_ORIENTATION',
  [ENV_ASPECT]: 'ENV_ASPECT',
  [ENV_COLOR_GAMUT]: 'ENV_COLOR_GAMUT',
  [ENV_COLOR_SCHEME]: 'ENV_COLOR_SCHEME',
  [ENV_SAFE_AREA_INSET_TOP]: 'ENV_SAFE_AREA_INSET_TOP',
  [ENV_SAFE_AREA_INSET_RIGHT]: 'ENV_SAFE_AREA_INSET_RIGHT',
  [ENV_SAFE_AREA_INSET_BOTTOM]: 'ENV_SAFE_AREA_INSET_BOTTOM',
  [ENV_SAFE_AREA_INSET_LEFT]: 'ENV_SAFE_AREA_INSET_LEFT',
});

export const SEC_ENV_BIND_TYPE = 0x0001;
export const ENV_BIND_STRIDE = 32;
export const ENV_BIND_FIELDS = Object.freeze([
  'bindFlags', 'layoutDprBits', 'renderScaleBits', 'viewportWidthBits',
  'viewportHeightBits', 'rootFontPxBits', 'baselineOffBits', 'reserved',
]);
export const BIND_FLAGS = Object.freeze({
  BIND_LOGIC_DPR: 1 << 0,
  BIND_RENDER_SCALE: 1 << 1,
  BIND_VIEWPORT_WH: 1 << 2,
  BIND_ROOT_FONT_PX: 1 << 3,
  STRICT_FONT_PROFILE: 1 << 4,
});

const LENGTH_FACTORS = Object.freeze({
  px: 1,
  '': 1,
  in: 96,
  cm: 96 / 2.54,
  mm: 96 / 25.4,
  q: 96 / 101.6,
  pt: 96 / 72,
  pc: 16,
});

// Viewport-relative units: legacy vw/vh plus the small/large/dynamic
// variants (svw/lvw/dvw, svh/lvh/dvh, svmin/svmax, lvmin/lvmax, dvmin/dvmax).
// There is no separate small/large/dynamic viewport source in EnvState yet,
// so every variant resolves against the same width/height (documented
// approximation: `resolveSafeAreaLengthPx` / media-query lengths with these
// units agree with the legacy units on this dev env).
const LENGTH_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|em|rem|vw|vh|vmin|vmax|svw|svh|svmin|svmax|lvw|lvh|lvmin|lvmax|dvw|dvh|dvmin|dvmax|cm|mm|q|in|pt|pc)?$/i;
const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/;

const FEATURE_NAME_CACHE_LIMIT = 512;
const featureNameCache = new Map();

// Canonical feature-name lookup without string surgery. Covers every
// spelling `camelToKebab` + the compact switch in `normalizeFeatureName`
// accepts (camelCase, kebab-case, snake_case, UPPER_CASE, spaced): keys are
// stored fully lowered with `-`/`_`/` ` removed, i.e. the same `compact`
// form the slow path computes. Unknown names still fall through to the
// safe-area edge check on the slow path.
const FEATURE_NAME_LOOKUP = Object.freeze({
  width: 'width',
  viewportwidth: 'width',
  height: 'height',
  viewportheight: 'height',
  dpr: 'dpr',
  devicepixelratio: 'dpr',
  pixelratio: 'dpr',
  rootpx: 'rootPx',
  rootfontpx: 'rootPx',
  rootfontsize: 'rootPx',
  hover: 'hover',
  anyhover: 'any-hover',
  pointer: 'pointer',
  anypointer: 'any-pointer',
  prefersreducedmotion: 'prefers-reduced-motion',
  reducedmotion: 'prefers-reduced-motion',
  colorgamut: 'color-gamut',
  aspectratio: 'aspect-ratio',
  pointercoarse: 'pointer-coarse',
  orientation: 'orientation',
  preferscolorscheme: 'prefers-color-scheme',
  colorscheme: 'prefers-color-scheme',
});

const QUERY_COMPILE_CACHE_LIMIT = 512;
const queryCompileCache = new Map();

function describeRejectedValue(value) {
  const t = typeof value;
  if (t === 'string') return value.length > 40 ? `${value.slice(0, 40)}...` : value;
  if (t === 'number' || t === 'boolean' || t === 'undefined') return String(value);
  if (value === null) return 'null';
  return t;
}

function errorMessage(err) {
  return err instanceof Error && typeof err.message === 'string' ? err.message : 'non-error thrown';
}

function rethrowTyped(err, code, message) {
  if (err && typeof err === 'object' && typeof err.code === 'string' && err.code.startsWith('ENV_STATE_')) {
    throw err;
  }
  const wrapped = new Error(`${message} (${errorMessage(err)})`, { cause: err });
  wrapped.code = code;
  throw wrapped;
}

function readKey(obj, key) {
  if (!obj || typeof obj !== 'object') return undefined;
  try {
    return hasOwnInternal(obj, key) ? obj[key] : undefined;
  } catch (err) {
    rethrowTyped(err, 'ENV_STATE_HOST_READ_FAILED', `env-state: unreadable key "${key}"`);
  }
}

const hasOwnPropertyFn = Object.prototype.hasOwnProperty;
function hasOwnInternal(obj, key) {
  return hasOwnPropertyFn.call(obj, key);
}

const HOVER_POINTER_TRAP_KEYS = new Set([
  'hover', 'pointer', 'pointerCoarse', 'pointer-coarse',
  'anyHover', 'any-hover', 'anyPointer', 'any-pointer',
]);

function trapTaggedError(key, cause) {
  const wrapped = new Error(cause instanceof Error ? cause.message : 'trap', { cause });
  wrapped.trapKey = key;
  wrapped.code = 'ENV_STATE_OPTION_TRAP';
  return wrapped;
}

function throwDeclaredTrap(err, entryLabel, typeNoun) {
  if (err instanceof TypeError || err instanceof RangeError) {
    if (err.code === undefined) err.code = 'ENV_STATE_INVALID_INPUT';
    throw err;
  }
  const cause = err && typeof err === 'object' && 'cause' in err ? err.cause : err;
  if (cause instanceof TypeError || cause instanceof RangeError) {
    if (cause.code === undefined) cause.code = 'ENV_STATE_INVALID_INPUT';
    throw cause;
  }
  const key = err && typeof err === 'object' ? err.trapKey : undefined;
  const msg = cause instanceof Error ? cause.message : 'trap';
  if (key && HOVER_POINTER_TRAP_KEYS.has(key)) {
    const wrapped = new RangeError(`${entryLabel}: unreadable hover/pointer (${msg})`, { cause });
    wrapped.code = 'ENV_STATE_OPTION_TRAP';
    throw wrapped;
  }
  const wrapped = new TypeError(`${entryLabel}: unreadable ${typeNoun} (${msg})`, { cause });
  wrapped.code = 'ENV_STATE_OPTION_TRAP';
  throw wrapped;
}

// Base fail-closed semantics: every allowed key is probed through
// `hasOwnProperty` (which routes through the `getOwnPropertyDescriptor` trap
// on a Proxy) before reading it. Enumerating with `Reflect.ownKeys` instead
// would skip that probe for proxies whose ownKeys listing is non-empty, so
// descriptor/has traps must stay on the per-key probe path. Copies directly
// into a single caller-owned target so callers merge nested + top-level
// options with one allocation instead of intermediate objects and spreads.
function copyPropsInto(target, source, keys) {
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    let has;
    try { has = hasOwnInternal(source, key); } catch (err) { throw trapTaggedError(key, err); }
    if (!has) continue;
    let value;
    try { value = source[key]; } catch (err) { throw trapTaggedError(key, err); }
    target[key] = value;
  }
}

function setBackingField(target, key, value) {
  Object.defineProperty(target, key, { value, writable: true, enumerable: false, configurable: true });
}

const SAFE_AREA_INPUT_KEYS = [
  ...SAFE_AREA_EDGES,
  ...SAFE_AREA_EDGES.map((edge) => `safeAreaInset${edge[0].toUpperCase()}${edge.slice(1)}`),
  ...SAFE_AREA_EDGES.map((edge) => `safe-area-inset-${edge}`),
  'safeArea', 'safe-area', 'insets', '__isWxSafeAreaRect',
  'windowWidth', 'windowHeight', 'width', 'height',
];

function snapshotSafeAreaInputValue(value) {
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (let i = 0; i < SAFE_AREA_INPUT_KEYS.length; i += 1) {
    const key = SAFE_AREA_INPUT_KEYS[i];
    let has;
    try { has = hasOwnInternal(value, key); } catch (err) { throw trapTaggedError(key, err); }
    if (!has) continue;
    let v;
    try { v = value[key]; } catch (err) { throw trapTaggedError(key, err); }
    if (v && typeof v === 'object' && (key === 'safeArea' || key === 'safe-area' || key === 'insets')) {
      v = snapshotSafeAreaInputValue(v);
    }
    out[key] = v;
  }
  return out;
}

function snapshotSafeAreaInput(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value;
  return snapshotSafeAreaInputValue(value);
}

const ENV_STATE_OPTION_KEYS = [
  'width', 'height', 'dpr', 'devicePixelRatio', 'rootPx', 'rootFontPx',
  'aspectRatio', 'aspect-ratio', 'hover', 'pointer', 'pointerCoarse', 'pointer-coarse',
  'anyHover', 'any-hover', 'anyPointer', 'any-pointer',
  'prefersReducedMotion', 'prefers-reduced-motion', 'reducedMotion',
  'colorGamut', 'color-gamut', 'colorScheme', 'prefersColorScheme', 'prefers-color-scheme',
  'orientation', 'safeAreaInsets', 'safeArea', 'safe-area',
  'safe-area-inset-top', 'safe-area-inset-right', 'safe-area-inset-bottom', 'safe-area-inset-left',
  'safeAreaInsetTop', 'safeAreaInsetRight', 'safeAreaInsetBottom', 'safeAreaInsetLeft',
  'viewport',
];

const SET_VIEWPORT_OPTION_KEYS = ENV_STATE_OPTION_KEYS;
const SAFE_AREA_WRAPPER_KEYS = Object.freeze(['safeArea', 'safe-area']);
const HOVER_CHOICES = Object.freeze(['hover', 'none']);
const POINTER_CHOICES = Object.freeze(['coarse', 'fine', 'none']);
const REDUCED_MOTION_CHOICES = Object.freeze(['reduce', 'no-preference']);
const COLOR_GAMUT_CHOICES = Object.freeze(['srgb', 'p3', 'rec2020']);
const COLOR_SCHEME_CHOICES = Object.freeze(['light', 'dark']);
const ORIENTATION_CHOICES = Object.freeze(['portrait', 'landscape']);

function throwInvalidFiniteNumber(value, label) {
  throw new TypeError(`${label}: expected finite number, got ${describeRejectedValue(value)}`);
}

function toFiniteNumber(value, label) {
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return value === 0 ? 0 : value;
    throwInvalidFiniteNumber(value, label);
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n === 0 ? 0 : n;
  }
  throwInvalidFiniteNumber(value, label);
}

function nonNegative(value, label) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value < 0) throw new RangeError(`${label}: expected >= 0, got ${value}`);
    return value === 0 ? 0 : value;
  }
  const n = toFiniteNumber(value, label);
  if (n < 0) throw new RangeError(`${label}: expected >= 0, got ${n}`);
  return n;
}

function positive(value, label) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value <= 0) throw new RangeError(`${label}: expected > 0, got ${value}`);
    return value === 0 ? 0 : value;
  }
  const n = toFiniteNumber(value, label);
  if (n <= 0) throw new RangeError(`${label}: expected > 0, got ${n}`);
  return n;
}

function safeString(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  const t = typeof value;
  if (t === 'number' || t === 'boolean') return String(value);
  return null;
}

function normalizeChoice(value, allowed, label) {
  const coerced = safeString(value);
  const v = coerced === null ? null : coerced.trim().toLowerCase();
  if (v === null || !allowed.includes(v)) {
    throw new RangeError(`${label}: expected one of ${allowed.join('|')}, got ${describeRejectedValue(value)}`);
  }
  return v;
}

function normalizeHover(value) {
  if (typeof value === 'boolean') return value ? 'hover' : 'none';
  return normalizeChoice(value, HOVER_CHOICES, 'hover');
}

function normalizePointer(value, label = 'pointer') {
  if (typeof value === 'boolean') return value ? 'coarse' : 'fine';
  return normalizeChoice(value, POINTER_CHOICES, label);
}

// Parse/CSS-ratio values (`16/9`, `1.5`) into a positive finite ratio plus a
// `w:h`-reduced pair, for resizing one viewport axis via `aspect-ratio`.
// Returns null for invalid input so callers can reject the patch atomically.
function parseAspectRatioInput(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? { ratio: value } : null;
  }
  const text = value.trim().toLowerCase();
  if (!text) return null;
  if (text.includes('/')) {
    const parts = text.split('/');
    if (parts.length !== 2) return null;
    const a = parts[0].trim();
    const b = parts[1].trim();
    if (!NUMBER_RE.test(a) || !NUMBER_RE.test(b)) return null;
    const num = Number(a);
    const den = Number(b);
    if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0 || num <= 0) return null;
    return { ratio: num / den, num, den };
  }
  if (!NUMBER_RE.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) && n > 0 ? { ratio: n } : null;
}

function requireAspectRatio(value, label) {
  const parsed = parseAspectRatioInput(value);
  if (!parsed) {
    throw new RangeError(`${label}: expected positive ratio (number or a/b), got ${describeRejectedValue(value)}`);
  }
  return parsed;
}

function normalizeReducedMotion(value) {
  if (typeof value === 'boolean') return value ? 'reduce' : 'no-preference';
  return normalizeChoice(value, REDUCED_MOTION_CHOICES, 'prefers-reduced-motion');
}

function normalizeOrientation(value) {
  if (value === null || value === undefined) return null;
  const coerced = safeString(value);
  if (coerced === null) throw new RangeError(`orientation: expected one of portrait|landscape, got ${describeRejectedValue(value)}`);
  const v = coerced.trim().toLowerCase();
  if (v === 'auto' || v === '') return null;
  return normalizeChoice(v, ORIENTATION_CHOICES, 'orientation');
}

function derivedOrientation(width, height) {
  return width >= height ? 'landscape' : 'portrait';
}

function aspectValue(width, height) {
  if (height > 0) return width / height;
  return width > 0 ? Infinity : 0;
}

function hasOwn(obj, key) {
  if (obj === null || obj === undefined || (typeof obj !== 'object' && typeof obj !== 'function')) return false;
  return hasOwnPropertyFn.call(obj, key);
}

function pickFirst(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const key of keys) {
    try {
      if (!hasOwn(obj, key)) continue;
      const v = obj[key];
      if (v !== undefined) return v;
    } catch (err) {
      rethrowTyped(err, 'ENV_STATE_HOST_READ_FAILED', `env-state: unreadable key "${key}"`);
    }
  }
  return undefined;
}

const SAFE_AREA_CAMEL_KEY_LIST = Object.freeze(SAFE_AREA_EDGES.map((edge) => Object.freeze({
  edge,
  camel: `safeAreaInset${edge[0].toUpperCase()}${edge.slice(1)}`,
  kebab: `safe-area-inset-${edge}`,
  label: `safeAreaInsets.${edge}`,
})));
const SAFE_AREA_LABELS = Object.freeze({
  top: 'safeAreaInsets.top',
  right: 'safeAreaInsets.right',
  bottom: 'safeAreaInsets.bottom',
  left: 'safeAreaInsets.left',
});

function camelToKebab(name) {
  const coerced = safeString(name);
  if (coerced === null) return '';
  return coerced.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

function normalizeFeatureName(name) {
  const coerced = safeString(name);
  if (coerced === null) return null;
  const raw = coerced.trim();
  if (featureNameCache.has(raw)) return featureNameCache.get(raw);
  const kebab = camelToKebab(raw).replace(/_/g, '-');
  const compact = kebab.replace(/-/g, '');
  let canonical;
  if (hasOwnInternal(FEATURE_NAME_LOOKUP, compact)) {
    canonical = FEATURE_NAME_LOOKUP[compact];
  } else {
    const edge = safeAreaEdgeForEnvName(raw);
    canonical = edge ? `safe-area-inset-${edge}` : null;
  }
  if (featureNameCache.size >= FEATURE_NAME_CACHE_LIMIT) {
    featureNameCache.delete(featureNameCache.keys().next().value);
  }
  featureNameCache.set(raw, canonical);
  return canonical;
}

export function isKnownEnvFeature(name) {
  return normalizeFeatureName(name) !== null;
}



function safeNumber(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  if (typeof raw === 'string') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

function safeLowerString(raw) {
  if (typeof raw === 'boolean') return raw ? 'true' : '';
  const coerced = safeString(raw);
  return coerced === null ? '' : coerced.toLowerCase();
}

// True brand for genuine EnvState instances. Plain `__isEnvState`-shaped
// objects and `Object.create(envState)` children are not registered, so they
// keep the generic public-field resolver semantics (own-property probing,
// coercion, defaults) instead of reading backing fields.
const envStateInstances = new WeakSet();

function readEnvFeature(env, feature) {
  const target = env && typeof env === 'object' ? env : {};
  if (envStateInstances.has(target)) {
    switch (feature) {
      case 'width': return target._width;
      case 'height': return target._height;
      case 'dpr': return target._dpr;
      case 'rootPx': return target._rootPx;
      case 'hover': return target._hover;
      case 'any-hover': return target._anyHoverOverride || target._hover;
      case 'pointer': return target._pointer;
      case 'pointer-coarse': return target._pointer === 'coarse';
      case 'any-pointer': return target._anyPointerOverride || target._pointer;
      case 'aspect-ratio': return aspectValue(target._width, target._height);
      case 'prefers-reduced-motion': return target._prefersReducedMotion;
      case 'color-gamut': return target._colorGamut;
      case 'orientation': return target._orientation;
      case 'prefers-color-scheme': return target._colorScheme;
      default: break;
    }
    if (typeof feature === 'string' && feature.startsWith('safe-area-inset-')) {
      const edge = feature.slice('safe-area-inset-'.length);
      if (SAFE_AREA_EDGES.includes(edge)) {
        return readSafeAreaInset(target, edge);
      }
    }
    return undefined;
  }
  if (feature === 'width') {
    return pickFirst(target, ['width']) ?? pickFirst(readKey(target, 'viewport'), ['width']) ?? 0;
  }
  if (feature === 'height') {
    return pickFirst(target, ['height']) ?? pickFirst(readKey(target, 'viewport'), ['height']) ?? 0;
  }
  if (feature === 'dpr') {
    const raw = pickFirst(target, ['dpr', 'devicePixelRatio', 'pixelRatio']);
    if (raw === undefined) return 1;
    const n = safeNumber(raw);
    return Number.isFinite(n) && n > 0 ? n : 1;
  }
  if (feature === 'rootPx') {
    const raw = pickFirst(target, ['rootPx', 'rootFontPx']);
    if (raw === undefined) return 16;
    const n = safeNumber(raw);
    return Number.isFinite(n) && n > 0 ? n : 16;
  }
  if (feature === 'hover') {
    const raw = pickFirst(target, ['hover']);
    return raw === undefined ? 'hover' : (typeof raw === 'boolean' ? (raw ? 'hover' : 'none') : safeLowerString(raw));
  }
  if (feature === 'any-hover') {
    const raw = pickFirst(target, ['anyHover', 'any-hover']);
    return raw === undefined ? readEnvFeature(target, 'hover') : (typeof raw === 'boolean' ? (raw ? 'hover' : 'none') : safeLowerString(raw));
  }
  if (feature === 'pointer') {
    const raw = pickFirst(target, ['pointer']);
    if (raw !== undefined) return typeof raw === 'boolean' ? (raw ? 'coarse' : 'fine') : safeLowerString(raw);
    const coarse = pickFirst(target, ['pointerCoarse', 'pointer-coarse']);
    return coarse === true ? 'coarse' : 'fine';
  }
  if (feature === 'pointer-coarse') {
    const coarse = pickFirst(target, ['pointerCoarse', 'pointer-coarse']);
    if (coarse !== undefined) return coarse === true;
    return readEnvFeature(target, 'pointer') === 'coarse';
  }
  if (feature === 'any-pointer') {
    const raw = pickFirst(target, ['anyPointer', 'any-pointer']);
    return raw === undefined
      ? readEnvFeature(target, 'pointer')
      : (typeof raw === 'boolean' ? (raw ? 'coarse' : 'fine') : safeLowerString(raw));
  }
  if (feature === 'aspect-ratio') {
    const w = safeNumber(readEnvFeature(target, 'width'));
    const h = safeNumber(readEnvFeature(target, 'height'));
    return aspectValue(Number.isFinite(w) ? w : 0, Number.isFinite(h) ? h : 0);
  }
  if (feature === 'prefers-reduced-motion') {
    const raw = pickFirst(target, ['prefersReducedMotion', 'prefers-reduced-motion', 'reducedMotion']);
    if (raw === undefined) return 'no-preference';
    if (typeof raw === 'boolean') return raw ? 'reduce' : 'no-preference';
    return safeLowerString(raw);
  }
  if (feature === 'color-gamut') {
    const raw = pickFirst(target, ['colorGamut', 'color-gamut']);
    return raw === undefined ? 'srgb' : safeLowerString(raw);
  }
  if (feature === 'orientation') {
    const raw = pickFirst(target, ['orientation']);
    if (raw !== undefined && raw !== null) {
      const lowered = safeLowerString(raw);
      if (lowered) return lowered;
    }
    return derivedOrientation(safeNumber(readEnvFeature(target, 'width')) || 0, safeNumber(readEnvFeature(target, 'height')) || 0);
  }
  if (feature === 'prefers-color-scheme') {
    const raw = pickFirst(target, ['prefersColorScheme', 'prefers-color-scheme', 'colorScheme']);
    return raw === undefined ? 'light' : safeLowerString(raw);
  }
  if (typeof feature === 'string' && feature.startsWith('safe-area-inset-')) {
    const edge = feature.slice('safe-area-inset-'.length);
    if (SAFE_AREA_EDGES.includes(edge)) {
      return readSafeAreaInset(target, edge);
    }
  }
  return undefined;
}

class EnvState {
  constructor(options = {}) {
    if (typeof options === 'function') {
      throw new TypeError('createEnvState: expected an options object');
    }
    if (!options || typeof options !== 'object') {
      options = {};
    } else {
      try {
        const mergedOptions = {};
        const viewportRaw = hasOwn(options, 'viewport') ? options.viewport : undefined;
        if (viewportRaw && typeof viewportRaw === 'object') {
          copyPropsInto(mergedOptions, viewportRaw, ENV_STATE_OPTION_KEYS);
        }
        copyPropsInto(mergedOptions, options, ENV_STATE_OPTION_KEYS);
        options = mergedOptions;
      } catch (err) {
        throwDeclaredTrap(err, 'createEnvState', 'options');
      }
    }
    let width = nonNegative(options.width ?? 1024, 'width');
    let height = nonNegative(options.height ?? 768, 'height');
    const dpr = positive(options.dpr ?? options.devicePixelRatio ?? 1, 'dpr');
    const rootPx = positive(options.rootPx ?? options.rootFontPx ?? 16, 'rootPx');
    // A constructor `aspectRatio`/`aspect-ratio` key resizes the missing (or
    // zero) axis to the requested ratio; explicit non-zero width+height win
    // and an invalid ratio rejects construction rather than being dropped.
    const aspectRaw = options.aspectRatio !== undefined ? options.aspectRatio : options['aspect-ratio'];
    if (aspectRaw !== undefined) {
      const expected = requireAspectRatio(aspectRaw, 'aspect-ratio');
      if (!Number.isFinite(expected.ratio) || expected.ratio <= 0) {
        throw new RangeError(`aspect-ratio: expected positive ratio (number or a/b), got ${describeRejectedValue(aspectRaw)}`);
      }
      let nextWidth = width;
      let nextHeight = height;
      if (width === 0 && height === 0) {
        nextWidth = expected.num !== undefined ? expected.num : expected.ratio;
        nextHeight = expected.den !== undefined ? expected.den : 1;
      } else if (width === 0) {
        nextWidth = height * expected.ratio;
      } else if (height === 0) {
        nextHeight = width / expected.ratio;
      } else if (options.width === undefined) {
        nextWidth = height * expected.ratio;
      } else if (options.height === undefined) {
        nextHeight = width / expected.ratio;
      }
      if (!Number.isFinite(nextWidth) || !Number.isFinite(nextHeight)) {
        throw new RangeError('aspect-ratio: derived viewport size must be finite');
      }
      width = nextWidth;
      height = nextHeight;
    }

    setBackingField(this, '_width', width);
    setBackingField(this, '_height', height);
    setBackingField(this, '_dpr', dpr);
    setBackingField(this, '_rootPx', rootPx);
    setBackingField(this, '_hover', normalizeHover(options.hover ?? 'hover'));
    setBackingField(this, '_pointer', options.pointer !== undefined
      ? normalizePointer(options.pointer, 'pointer')
      : ((options.pointerCoarse ?? options['pointer-coarse']) === true ? 'coarse' : 'fine'));
    setBackingField(this, '_prefersReducedMotion', normalizeReducedMotion(
      options.prefersReducedMotion ?? options['prefers-reduced-motion'] ?? options.reducedMotion ?? 'no-preference',
    ));
    setBackingField(this, '_colorGamut', normalizeChoice(options.colorGamut ?? options['color-gamut'] ?? 'srgb', COLOR_GAMUT_CHOICES, 'color-gamut'));
    setBackingField(this, '_colorScheme', normalizeChoice(options.colorScheme ?? options.prefersColorScheme ?? options['prefers-color-scheme'] ?? 'light', COLOR_SCHEME_CHOICES, 'prefers-color-scheme'));
    // `env(safe-area-inset-*)` source. Accepted shapes are documented on
    // `setSafeAreaInsets`; the default is all-zero (desktop, no notch), which
    // is the historically observed "padding resolves to 0" behaviour. Probes
    // for notched devices must pass a simulated inset explicitly.
    let ctorInsetsInput;
    try {
      if (options.safeAreaInsets !== undefined) {
        ctorInsetsInput = snapshotSafeAreaInput(options.safeAreaInsets);
      } else {
        const saRaw = pickFirst(options, SAFE_AREA_WRAPPER_KEYS);
        if (saRaw !== undefined) {
          ctorInsetsInput = { safeArea: snapshotSafeAreaInput(saRaw) };
        } else {
          const flat = {};
          let found = false;
          for (let i = 0; i < SAFE_AREA_CAMEL_KEY_LIST.length; i += 1) {
            const { edge, camel, kebab } = SAFE_AREA_CAMEL_KEY_LIST[i];
            if (options[kebab] !== undefined) { flat[edge] = options[kebab]; found = true; }
            if (options[camel] !== undefined) { flat[edge] = options[camel]; found = true; }
          }
          ctorInsetsInput = found ? flat : undefined;
        }
      }
      if (ctorInsetsInput && typeof ctorInsetsInput === 'object' && (ctorInsetsInput.safeArea || ctorInsetsInput['safe-area'])) {
        ctorInsetsInput = {
          ...ctorInsetsInput,
          safeArea: snapshotSafeAreaInputValue(ctorInsetsInput.safeArea ?? ctorInsetsInput['safe-area']),
        };
      }
    } catch (err) {
      throwDeclaredTrap(err, 'createEnvState', 'options');
    }
    setBackingField(this, '_safeAreaInsets', normalizeSafeAreaInsetsInput(ctorInsetsInput, { width, height }));
    const orientationOverride = normalizeOrientation(options.orientation);
    setBackingField(this, '_orientationOverride', orientationOverride);
    setBackingField(this, '_orientation', orientationOverride || derivedOrientation(width, height));
    setBackingField(this, '_anyHoverOverride', options.anyHover !== undefined || options['any-hover'] !== undefined
      ? normalizeHover(options.anyHover ?? options['any-hover'])
      : null);
    setBackingField(this, '_anyPointerOverride', options.anyPointer !== undefined || options['any-pointer'] !== undefined
      ? normalizePointer(options.anyPointer ?? options['any-pointer'], 'any-pointer')
      : null);
    setBackingField(this, '_listeners', new Set());
    setBackingField(this, '_notifying', false);
    setBackingField(this, '_snapshotCache', null);

    const isEnvState = this;
    Object.defineProperties(this, {
      width: {
        enumerable: true, configurable: true,
        get() { return isEnvState._width; },
        set(v) { isEnvState._setField('width', v); },
      },
      height: {
        enumerable: true, configurable: true,
        get() { return isEnvState._height; },
        set(v) { isEnvState._setField('height', v); },
      },
      dpr: {
        enumerable: true, configurable: true,
        get() { return isEnvState._dpr; },
        set(v) { isEnvState._setField('dpr', v); },
      },
      devicePixelRatio: {
        enumerable: false, configurable: true,
        get() { return isEnvState._dpr; },
        set(v) { isEnvState._setField('dpr', v); },
      },
      rootPx: {
        enumerable: true, configurable: true,
        get() { return isEnvState._rootPx; },
        set(v) { isEnvState._setField('rootPx', v); },
      },
      hover: {
        enumerable: true, configurable: true,
        get() { return isEnvState._hover; },
        set(v) { isEnvState._setField('hover', v); },
      },
      pointer: {
        enumerable: true, configurable: true,
        get() { return isEnvState._pointer; },
        set(v) { isEnvState._setField('pointer', v); },
      },
      prefersReducedMotion: {
        enumerable: true, configurable: true,
        get() { return isEnvState._prefersReducedMotion; },
        set(v) { isEnvState._setField('prefersReducedMotion', v); },
      },
      colorGamut: {
        enumerable: true, configurable: true,
        get() { return isEnvState._colorGamut; },
        set(v) { isEnvState._setField('colorGamut', v); },
      },
      colorScheme: {
        enumerable: true, configurable: true,
        get() { return isEnvState._colorScheme; },
        set(v) { isEnvState._setField('colorScheme', v); },
      },
      safeAreaInsets: {
        enumerable: true, configurable: true,
        get() { return isEnvState._safeAreaInsets; },
        set(v) { isEnvState._setField('safeAreaInsets', v); },
      },
      safeAreaInsetTop: {
        enumerable: true, configurable: true,
        get() { return isEnvState._safeAreaInsets.top; },
        set(v) { isEnvState._setField('safeAreaInsetTop', v); },
      },
      safeAreaInsetRight: {
        enumerable: true, configurable: true,
        get() { return isEnvState._safeAreaInsets.right; },
        set(v) { isEnvState._setField('safeAreaInsetRight', v); },
      },
      safeAreaInsetBottom: {
        enumerable: true, configurable: true,
        get() { return isEnvState._safeAreaInsets.bottom; },
        set(v) { isEnvState._setField('safeAreaInsetBottom', v); },
      },
      safeAreaInsetLeft: {
        enumerable: true, configurable: true,
        get() { return isEnvState._safeAreaInsets.left; },
        set(v) { isEnvState._setField('safeAreaInsetLeft', v); },
      },
      orientation: {
        enumerable: true, configurable: true,
        get() { return isEnvState._orientation; },
        set(v) { isEnvState._setField('orientation', v); },
      },
      anyHover: {
        enumerable: true,
        configurable: true,
        get() { return isEnvState._anyHoverOverride || isEnvState._hover; },
        set(v) { isEnvState._setField('anyHover', v); },
      },
      anyPointer: {
        enumerable: true,
        configurable: true,
        get() { return isEnvState._anyPointerOverride || isEnvState._pointer; },
        set(v) { isEnvState._setField('anyPointer', v); },
      },
      'any-hover': {
        enumerable: false,
        configurable: true,
        get() { return isEnvState.anyHover; },
      },
      'any-pointer': {
        enumerable: false,
        configurable: true,
        get() { return isEnvState.anyPointer; },
      },
      'aspect-ratio': {
        enumerable: false,
        configurable: true,
        get() { return isEnvState.aspectRatio; },
      },
      'prefers-color-scheme': {
        enumerable: false,
        configurable: true,
        get() { return isEnvState.colorScheme; },
      },
    });

    Object.defineProperty(this, '__isEnvState', { value: true, enumerable: false });
    envStateInstances.add(this);
  }

  get aspectRatio() {
    return aspectValue(this.width, this.height);
  }

  get 'prefers-reduced-motion'() {
    return this.prefersReducedMotion;
  }

  get 'color-gamut'() {
    return this.colorGamut;
  }

  get 'any-hover'() {
    return this.anyHover;
  }

  get 'any-pointer'() {
    return this.anyPointer;
  }

  get 'aspect-ratio'() {
    return this.aspectRatio;
  }

  get 'prefers-color-scheme'() {
    return this.colorScheme;
  }

  _syncDerived() {
    this._orientation = this._orientationOverride || derivedOrientation(this._width, this._height);
  }

  _invalidateSnapshot() {
    this._snapshotCache = null;
  }

  _notify(mask) {
    if (!mask || mask === 0) return;
    if (!this._listeners || this._listeners.size === 0) return;
    if (this._notifying) return;
    this._notifying = true;
    try {
      const snapshot = this.snapshot();
      const state = this;
      for (const listener of Array.from(this._listeners)) {
        if (!this._listeners.has(listener)) continue;
        try {
          listener(snapshot, mask, state);
        } catch (err) {
          rethrowTyped(err, 'ENV_STATE_SUBSCRIBER_FAILED', 'env-state: subscriber notification failed');
        }
      }
    } finally {
      this._notifying = false;
    }
  }

  _setField(field, value) {
    let mask = 0;
    if (field === 'width') {
      const next = nonNegative(value, 'width');
      if (next === this._width) return;
      this._width = next;
      mask |= ENV_W;
      const derived = this._orientationOverride || derivedOrientation(this._width, this._height);
      if (derived !== this._orientation) { this._orientation = derived; mask |= ENV_ORIENTATION; }
      mask |= ENV_ASPECT;
    } else if (field === 'height') {
      const next = nonNegative(value, 'height');
      if (next === this._height) return;
      this._height = next;
      mask |= ENV_H;
      const derived = this._orientationOverride || derivedOrientation(this._width, this._height);
      if (derived !== this._orientation) { this._orientation = derived; mask |= ENV_ORIENTATION; }
      mask |= ENV_ASPECT;
    } else if (field === 'dpr') {
      const next = positive(value, 'dpr');
      if (next === this._dpr) return;
      this._dpr = next;
      mask |= ENV_DPR;
    } else if (field === 'rootPx') {
      const next = positive(value, 'rootPx');
      if (next === this._rootPx) return;
      this._rootPx = next;
      mask |= ENV_ROOT_PX;
    } else if (field === 'hover') {
      const next = normalizeHover(value);
      if (next === this._hover) return;
      const prevAny = this.anyHover;
      this._hover = next;
      mask |= ENV_HOVER;
      if (this.anyHover === prevAny) mask &= ~ENV_HOVER;
    } else if (field === 'pointer') {
      const next = normalizePointer(value, 'pointer');
      if (next === this._pointer) return;
      const prevAny = this.anyPointer;
      this._pointer = next;
      mask |= ENV_POINTER;
      if (this.anyPointer === prevAny) mask &= ~ENV_POINTER;
    } else if (field === 'prefersReducedMotion') {
      const next = normalizeReducedMotion(value);
      if (next === this._prefersReducedMotion) return;
      this._prefersReducedMotion = next;
      mask |= ENV_REDUCED_MOTION;
    } else if (field === 'colorGamut') {
      const next = normalizeChoice(value, COLOR_GAMUT_CHOICES, 'color-gamut');
      if (next === this._colorGamut) return;
      this._colorGamut = next;
      mask |= ENV_COLOR_GAMUT;
    } else if (field === 'colorScheme') {
      const next = normalizeChoice(value, COLOR_SCHEME_CHOICES, 'prefers-color-scheme');
      if (next === this._colorScheme) return;
      this._colorScheme = next;
      mask |= ENV_COLOR_SCHEME;
    } else if (field === 'orientation') {
      const next = normalizeOrientation(value);
      const prev = this._orientation;
      this._orientationOverride = next;
      this._syncDerived();
      if (this._orientation === prev) return;
      mask |= ENV_ORIENTATION;
    } else if (field === 'anyHover') {
      const next = normalizeHover(value);
      const prev = this.anyHover;
      this._anyHoverOverride = next;
      if (this.anyHover === prev) return;
      mask |= ENV_HOVER;
    } else if (field === 'anyPointer') {
      const next = normalizePointer(value, 'any-pointer');
      const prev = this.anyPointer;
      this._anyPointerOverride = next;
      if (this.anyPointer === prev) return;
      mask |= ENV_POINTER;
    } else if (field === 'safeAreaInsets') {
      const next = normalizeSafeAreaInsetsInput(value, { width: this._width, height: this._height });
      let m = 0;
      for (let i = 0; i < SAFE_AREA_EDGES.length; i += 1) {
        const edge = SAFE_AREA_EDGES[i];
        if (next[edge] !== this._safeAreaInsets[edge]) m |= SAFE_AREA_EDGE_BITS[edge];
      }
      if (m === 0) return;
      this._safeAreaInsets = next;
      mask = m;
    } else if (field.startsWith('safeAreaInset')) {
      const edge = field.slice('safeAreaInset'.length).toLowerCase();
      const bit = SAFE_AREA_EDGE_BITS[edge];
      const nextValue = nonNegative(value, SAFE_AREA_LABELS[edge] ?? `safeAreaInsets.${edge}`);
      const prevInsets = this._safeAreaInsets;
      if (nextValue === prevInsets[edge]) return;
      this._safeAreaInsets = {
        top: prevInsets.top,
        right: prevInsets.right,
        bottom: prevInsets.bottom,
        left: prevInsets.left,
        [edge]: nextValue,
      };
      mask = bit;
    } else {
      return;
    }
    this._invalidateSnapshot();
    this._notify(mask);
  }

  /**
   * Subscribe to state changes. Listener exceptions are never swallowed:
   * notification aborts, `_notifying` is reset in `finally`, and an Error with
   * `code: 'ENV_STATE_SUBSCRIBER_FAILED'` and `cause` set is thrown.
   */
  subscribe(listener) {
    if (typeof listener !== 'function') {
      throw new TypeError('subscribe: expected a listener function');
    }
    this._listeners.add(listener);
    const listeners = this._listeners;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      listeners.delete(listener);
    };
  }

  _syncSafeAreaMirrors() {}

  /**
   * Replace (not merge) the simulated safe-area insets. Accepted inputs:
   *  - `{ top, right, bottom, left }` / camelCase / kebab `env()` names,
   *  - `{ safeArea }` or `{ insets }` wrappers around the above,
   *  - a wx-style safe rect `{ left, top, right, bottom }` nested under
   *    `safeArea` (or marked `__isWxSafeAreaRect: true`), where the insets
   *    are derived against the current window size as `left`, `top`,
   *    `windowWidth - right`, `windowHeight - bottom`. A bare
   *    `{top,right,bottom,left}` map is always read as inset distances.
   * Missing edges become 0; negative or non-finite values throw.
   * @returns {number} changed-bits mask (one bit per changed edge)
   */
  setSafeAreaInsets(input) {
    let snapshotted;
    try {
      snapshotted = snapshotSafeAreaInput(input);
    } catch (err) {
      throwDeclaredTrap(err, 'setSafeAreaInsets', 'safeAreaInsets');
    }
    const next = normalizeSafeAreaInsetsInput(snapshotted, { width: this._width, height: this._height });
    let mask = 0;
    for (let i = 0; i < SAFE_AREA_EDGES.length; i += 1) {
      const edge = SAFE_AREA_EDGES[i];
      if (next[edge] !== this._safeAreaInsets[edge]) mask |= SAFE_AREA_EDGE_BITS[edge];
    }
    if (mask === 0) return 0;
    this._safeAreaInsets = next;
    this._invalidateSnapshot();
    this._notify(mask);
    return mask;
  }

  setSafeAreaInset(edgeOrName, value) {
    const edge = normalizeSafeAreaEdge(edgeOrName, 'setSafeAreaInset');
    const next = nonNegative(value, SAFE_AREA_LABELS[edge]);
    const prev = this._safeAreaInsets;
    if (next === prev[edge]) return 0;
    this._safeAreaInsets = {
      top: prev.top,
      right: prev.right,
      bottom: prev.bottom,
      left: prev.left,
      [edge]: next,
    };
    const bit = SAFE_AREA_EDGE_BITS[edge];
    this._invalidateSnapshot();
    this._notify(bit);
    return bit;
  }

  getSafeAreaInset(edgeOrName) {
    const edge = normalizeSafeAreaEdge(edgeOrName, 'getSafeAreaInset');
    return this.safeAreaInsets[edge];
  }

  getSafeAreaInsets() {
    const current = this._safeAreaInsets;
    const cached = this._snapshotCache;
    if (cached
      && cached.safeAreaInsets.top === current.top
      && cached.safeAreaInsets.right === current.right
      && cached.safeAreaInsets.bottom === current.bottom
      && cached.safeAreaInsets.left === current.left) {
      return cached.safeAreaInsets;
    }
    return Object.freeze({ top: current.top, right: current.right, bottom: current.bottom, left: current.left });
  }

  setViewport(patch = {}) {
    if (!patch || typeof patch !== 'object') {
      throw new TypeError('setViewport: expected an object { width, height, dpr }');
    }
    const prevWidth = this._width;
    const prevHeight = this._height;
    const prevDpr = this._dpr;
    const prevOrientation = this._orientation;
    const prevAspect = aspectValue(prevWidth, prevHeight);

    let effective;
    try {
      effective = {};
      const viewportRaw = hasOwn(patch, 'viewport') ? patch.viewport : undefined;
      if (viewportRaw && typeof viewportRaw === 'object') {
        copyPropsInto(effective, viewportRaw, SET_VIEWPORT_OPTION_KEYS);
      }
      copyPropsInto(effective, patch, SET_VIEWPORT_OPTION_KEYS);
    } catch (err) {
      throwDeclaredTrap(err, 'setViewport', 'patch');
    }

    const nextW = effective.width !== undefined ? effective.width : prevWidth;
    const nextH = effective.height !== undefined ? effective.height : prevHeight;
    const nextDprRaw = effective.dpr !== undefined ? effective.dpr : effective.devicePixelRatio;
    const nextDpr = nextDprRaw !== undefined ? nextDprRaw : prevDpr;

    const prevRootPx = this._rootPx;
    const nextRootPxRaw = effective.rootPx !== undefined ? effective.rootPx : effective.rootFontPx;
    const nextRootPx = nextRootPxRaw !== undefined ? positive(nextRootPxRaw, 'rootPx') : prevRootPx;
    const nextOrientationOverride = effective.orientation !== undefined
      ? normalizeOrientation(effective.orientation)
      : this._orientationOverride;
    let nextWidth = nonNegative(nextW, 'width');
    let nextHeight = nonNegative(nextH, 'height');
    const nextDprValidated = positive(nextDpr, 'dpr');

    // Pointer/hover/aspect keys ride along with geometry in the same atomic
    // patch (validated before any mutation, like insets below), so
    // `setViewport({ width, pointer: 'coarse' })` cannot half-apply.
    // `pointerCoarse` is the boolean alias for `pointer: coarse|fine`.
    const prevHover = this._hover;
    const prevPointer = this._pointer;
    const prevAnyHover = this._anyHoverOverride || this._hover;
    const prevAnyPointer = this._anyPointerOverride || this._pointer;
    const hasHover = effective.hover !== undefined;
    const nextHover = hasHover ? normalizeHover(effective.hover) : prevHover;
    const pointerCoarseRaw = effective.pointerCoarse !== undefined
      ? effective.pointerCoarse
      : effective['pointer-coarse'];
    const hasPointer = effective.pointer !== undefined || pointerCoarseRaw !== undefined;
    const nextPointer = hasPointer
      ? (effective.pointer !== undefined
        ? normalizePointer(effective.pointer, 'pointer')
        : (pointerCoarseRaw === true ? 'coarse' : 'fine'))
      : prevPointer;
    const nextAnyHoverOverrideRaw = effective.anyHover !== undefined || effective['any-hover'] !== undefined
      ? normalizeHover(effective.anyHover ?? effective['any-hover'])
      : this._anyHoverOverride;
    const nextAnyPointerOverrideRaw = effective.anyPointer !== undefined || effective['any-pointer'] !== undefined
      ? normalizePointer(effective.anyPointer ?? effective['any-pointer'], 'any-pointer')
      : this._anyPointerOverride;
    const aspectRaw = effective.aspectRatio !== undefined ? effective.aspectRatio : effective['aspect-ratio'];
    if (aspectRaw !== undefined) {
      const expected = requireAspectRatio(aspectRaw, 'aspect-ratio');
      if (!Number.isFinite(expected.ratio) || expected.ratio <= 0) {
        throw new RangeError(`aspect-ratio: expected positive ratio (number or a/b), got ${describeRejectedValue(aspectRaw)}`);
      }
      const hasW = effective.width !== undefined;
      const hasH = effective.height !== undefined;
      if (!hasW && !hasH) {
        // Aspect-only patch: keep the larger axis, resize the other. With a
        // zero axis, derive it from the kept axis (same rule as geometry).
        if (nextWidth > 0 && nextHeight > 0) {
          if (nextWidth >= nextHeight) nextHeight = nextWidth / expected.ratio;
          else nextWidth = nextHeight * expected.ratio;
        } else if (nextWidth > 0) {
          nextHeight = nextWidth / expected.ratio;
        } else if (nextHeight > 0) {
          nextWidth = nextHeight * expected.ratio;
        } else if (expected.num !== undefined) {
          nextWidth = expected.num;
          nextHeight = expected.den;
        } else {
          nextWidth = expected.ratio;
          nextHeight = 1;
        }
      } else if (hasW && !hasH) {
        nextHeight = nextWidth / expected.ratio;
      } else if (hasH && !hasW) {
        nextWidth = nextHeight * expected.ratio;
      }
      if (!Number.isFinite(nextWidth) || !Number.isFinite(nextHeight)) {
        throw new RangeError('aspect-ratio: derived viewport size must be finite');
      }
      nextWidth = nextWidth === 0 ? 0 : nextWidth;
      nextHeight = nextHeight === 0 ? 0 : nextHeight;
    }

    // Flat per-edge inset keys (`safeAreaInsetTop` / `safe-area-inset-top`)
    // are accepted alongside the object forms. They merge over the current
    // insets (per-edge patch), while `safeAreaInsets`/`safeArea` replace.
    // A flat key with an invalid value rejects the whole patch.
    let flatTop;
    let flatRight;
    let flatBottom;
    let flatLeft;
    let hasFlatInset = false;
    for (let i = 0; i < SAFE_AREA_CAMEL_KEY_LIST.length; i += 1) {
      const entry = SAFE_AREA_CAMEL_KEY_LIST[i];
      let raw;
      if (effective[entry.camel] !== undefined) raw = effective[entry.camel];
      else if (effective[entry.kebab] !== undefined) raw = effective[entry.kebab];
      else continue;
      const value = nonNegative(raw, entry.label);
      if (i === 0) flatTop = value;
      else if (i === 1) flatRight = value;
      else if (i === 2) flatBottom = value;
      else flatLeft = value;
      hasFlatInset = true;
    }

    // Validate the inset patch BEFORE mutating any geometry: a rejected
    // inset (negative distance, or a wx rect wider than the patched window)
    // must leave the whole viewport patch unapplied (atomic setViewport).
    // A `safeArea`-keyed patch carries a wx safe RECT by contract, so wrap
    // it as `{ safeArea: rect }` — passing the bare rect would be read as
    // inset distances. Derive against the patched window size. Callers
    // that only pass geometry keep the previous insets (rotation handling
    // lives in the caller, never guessed from width/height).
    let nextInsets = null;
    if (effective.safeAreaInsets !== undefined || effective.safeArea !== undefined || effective['safe-area'] !== undefined) {
      let svInsetsInput;
      try {
        svInsetsInput = effective.safeAreaInsets !== undefined
          ? snapshotSafeAreaInput(effective.safeAreaInsets)
          : { safeArea: snapshotSafeAreaInput(effective.safeArea ?? effective['safe-area']) };
      } catch (err) {
        throwDeclaredTrap(err, 'setViewport', 'patch');
      }
      nextInsets = normalizeSafeAreaInsetsInput(svInsetsInput, { width: nextWidth, height: nextHeight });
    }
    if (hasFlatInset) {
      // Flat keys merge per-edge over the replacement (or current) insets.
      const prevInsets = this._safeAreaInsets;
      nextInsets = {
        top: flatTop !== undefined ? flatTop : nextInsets ? nextInsets.top : prevInsets.top,
        right: flatRight !== undefined ? flatRight : nextInsets ? nextInsets.right : prevInsets.right,
        bottom: flatBottom !== undefined ? flatBottom : nextInsets ? nextInsets.bottom : prevInsets.bottom,
        left: flatLeft !== undefined ? flatLeft : nextInsets ? nextInsets.left : prevInsets.left,
      };
    }
    patch = effective;

    this._rootPx = nextRootPx;
    this._orientationOverride = nextOrientationOverride;
    this._width = nextWidth;
    this._height = nextHeight;
    this._dpr = nextDprValidated;
    this._hover = nextHover;
    this._pointer = nextPointer;
    this._anyHoverOverride = nextAnyHoverOverrideRaw;
    this._anyPointerOverride = nextAnyPointerOverrideRaw;
    let insetMask = 0;
    if (nextInsets !== null) {
      const prevInsets = this._safeAreaInsets;
      if (nextInsets.top !== prevInsets.top) insetMask |= ENV_SAFE_AREA_INSET_TOP;
      if (nextInsets.right !== prevInsets.right) insetMask |= ENV_SAFE_AREA_INSET_RIGHT;
      if (nextInsets.bottom !== prevInsets.bottom) insetMask |= ENV_SAFE_AREA_INSET_BOTTOM;
      if (nextInsets.left !== prevInsets.left) insetMask |= ENV_SAFE_AREA_INSET_LEFT;
      this._safeAreaInsets = nextInsets;
    }
    this._syncDerived();

    let mask = 0;
    if (this._width !== prevWidth) mask |= ENV_W;
    if (this._height !== prevHeight) mask |= ENV_H;
    if (this._dpr !== prevDpr) mask |= ENV_DPR;
    if (this._rootPx !== prevRootPx) mask |= ENV_ROOT_PX;
    if (this._hover !== prevHover || this.anyHover !== prevAnyHover) mask |= ENV_HOVER;
    if (this._pointer !== prevPointer || this.anyPointer !== prevAnyPointer) mask |= ENV_POINTER;
    if (this._orientation !== prevOrientation) mask |= ENV_ORIENTATION;
    if (Math.abs(aspectValue(this._width, this._height) - prevAspect) > 1e-12) mask |= ENV_ASPECT;
    const result = mask | insetMask;
    if (result !== 0) {
      this._invalidateSnapshot();
      this._notify(result);
    }
    return result;
  }

  setRootPx(px) {
    const next = positive(px, 'rootPx');
    if (next === this.rootPx) return 0;
    this._rootPx = next;
    this._invalidateSnapshot();
    this._notify(ENV_ROOT_PX);
    return ENV_ROOT_PX;
  }

  setFeature(name, value) {
    const canonical = normalizeFeatureName(name);
    if (!canonical) throw new RangeError(`setFeature: unsupported feature "${describeRejectedValue(name)}"`);

    if (canonical === 'width') {
      return this.setViewport({ width: value });
    }
    if (canonical === 'height') {
      return this.setViewport({ height: value });
    }
    if (canonical === 'dpr') {
      return this.setViewport({ dpr: value });
    }
    if (canonical === 'rootPx') {
      return this.setRootPx(value);
    }
    if (canonical === 'hover') {
      return this.setViewport({ hover: value });
    }
    if (canonical === 'any-hover') {
      const prevEffective = this.anyHover;
      this._anyHoverOverride = value === null ? null : normalizeHover(value);
      if (this.anyHover === prevEffective) return 0;
      this._invalidateSnapshot();
      this._notify(ENV_HOVER);
      return ENV_HOVER;
    }
    if (canonical === 'pointer') {
      return this.setViewport({ pointer: value });
    }
    if (canonical === 'pointer-coarse') {
      return this.setViewport({ pointerCoarse: value === true });
    }
    if (canonical === 'any-pointer') {
      const prevEffective = this.anyPointer;
      this._anyPointerOverride = value === null ? null : normalizePointer(value, 'any-pointer');
      if (this.anyPointer === prevEffective) return 0;
      this._invalidateSnapshot();
      this._notify(ENV_POINTER);
      return ENV_POINTER;
    }
    if (canonical === 'aspect-ratio') {
      return this.setViewport({ aspectRatio: value });
    }
    if (canonical === 'prefers-reduced-motion') {
      const next = normalizeReducedMotion(value);
      if (next === this._prefersReducedMotion) return 0;
      this._prefersReducedMotion = next;
      this._invalidateSnapshot();
      this._notify(ENV_REDUCED_MOTION);
      return ENV_REDUCED_MOTION;
    }
    if (canonical === 'color-gamut') {
      const next = normalizeChoice(value, COLOR_GAMUT_CHOICES, 'color-gamut');
      if (next === this._colorGamut) return 0;
      this._colorGamut = next;
      this._invalidateSnapshot();
      this._notify(ENV_COLOR_GAMUT);
      return ENV_COLOR_GAMUT;
    }
    if (canonical === 'prefers-color-scheme') {
      const next = normalizeChoice(value, COLOR_SCHEME_CHOICES, 'prefers-color-scheme');
      if (next === this._colorScheme) return 0;
      this._colorScheme = next;
      this._invalidateSnapshot();
      this._notify(ENV_COLOR_SCHEME);
      return ENV_COLOR_SCHEME;
    }
    if (canonical === 'orientation') {
      const prev = this._orientation;
      this._orientationOverride = normalizeOrientation(value);
      this._syncDerived();
      if (this._orientation === prev) return 0;
      this._invalidateSnapshot();
      this._notify(ENV_ORIENTATION);
      return ENV_ORIENTATION;
    }
    const safeEdge = safeAreaEdgeForEnvName(canonical);
    if (safeEdge) {
      return this.setSafeAreaInset(safeEdge, value);
    }
    return 0;
  }

  getFeature(name) {
    const canonical = normalizeFeatureName(name);
    if (!canonical) throw new RangeError(`getFeature: unsupported feature "${describeRejectedValue(name)}"`);
    return readEnvFeature(this, canonical);
  }

  clearOrientationOverride() {
    return this.setFeature('orientation', null);
  }

  _captureState() {
    const insets = this._safeAreaInsets;
    return {
      width: this._width,
      height: this._height,
      dpr: this._dpr,
      rootPx: this._rootPx,
      hover: this._hover,
      pointer: this._pointer,
      prefersReducedMotion: this._prefersReducedMotion,
      colorGamut: this._colorGamut,
      colorScheme: this._colorScheme,
      orientation: this._orientation,
      anyHover: this._anyHoverOverride || this._hover,
      anyPointer: this._anyPointerOverride || this._pointer,
      _orientationOverride: this._orientationOverride,
      _anyHoverOverride: this._anyHoverOverride,
      _anyPointerOverride: this._anyPointerOverride,
      safeAreaInsets: { top: insets.top, right: insets.right, bottom: insets.bottom, left: insets.left },
    };
  }

  _restoreState(state) {
    if (!state || typeof state !== 'object') {
      throw new TypeError('_restoreState: expected a captured state object');
    }
    const width = nonNegative(state.width, 'width');
    const height = nonNegative(state.height, 'height');
    const dpr = positive(state.dpr, 'dpr');
    const rootPx = positive(state.rootPx, 'rootPx');
    const hover = normalizeHover(state.hover ?? 'hover');
    const pointer = normalizePointer(state.pointer ?? 'fine', 'pointer');
    const prefersReducedMotion = normalizeReducedMotion(state.prefersReducedMotion ?? 'no-preference');
    const colorGamut = normalizeChoice(state.colorGamut ?? 'srgb', COLOR_GAMUT_CHOICES, 'color-gamut');
    const colorScheme = normalizeChoice(state.colorScheme ?? 'light', COLOR_SCHEME_CHOICES, 'prefers-color-scheme');
    const orientationOverride = state._orientationOverride !== undefined
      ? normalizeOrientation(state._orientationOverride)
      : null;
    const anyHoverOverride = state._anyHoverOverride === null || state._anyHoverOverride === undefined
      ? null
      : normalizeHover(state._anyHoverOverride);
    const anyPointerOverride = state._anyPointerOverride === null || state._anyPointerOverride === undefined
      ? null
      : normalizePointer(state._anyPointerOverride, 'any-pointer');
    const insets = state.safeAreaInsets && typeof state.safeAreaInsets === 'object'
      ? {
        top: nonNegative(state.safeAreaInsets.top ?? 0, SAFE_AREA_LABELS.top),
        right: nonNegative(state.safeAreaInsets.right ?? 0, SAFE_AREA_LABELS.right),
        bottom: nonNegative(state.safeAreaInsets.bottom ?? 0, SAFE_AREA_LABELS.bottom),
        left: nonNegative(state.safeAreaInsets.left ?? 0, SAFE_AREA_LABELS.left),
      }
      : { top: 0, right: 0, bottom: 0, left: 0 };
    this._width = width;
    this._height = height;
    this._dpr = dpr;
    this._rootPx = rootPx;
    this._hover = hover;
    this._pointer = pointer;
    this._prefersReducedMotion = prefersReducedMotion;
    this._colorGamut = colorGamut;
    this._colorScheme = colorScheme;
    this._orientationOverride = orientationOverride;
    this._orientation = orientationOverride || derivedOrientation(width, height);
    this._anyHoverOverride = anyHoverOverride;
    this._anyPointerOverride = anyPointerOverride;
    this._safeAreaInsets = insets;
    this._invalidateSnapshot();
  }

  snapshot() {
    // The memoized snapshot is reused only while every backing field it was
    // derived from still matches. All public mutators clear the cache, and
    // this cheap freshness check also catches direct backing-field pokes
    // (e.g. `env._width = 1234`), which the base implementation reflected
    // immediately without any invalidation call.
    const cached = this._snapshotCache;
    if (cached !== null && cached !== undefined
      && cached.width === this._width
      && cached.height === this._height
      && cached.dpr === this._dpr
      && cached.rootPx === this._rootPx
      && cached.hover === this._hover
      && cached.pointer === this._pointer
      && cached.prefersReducedMotion === this._prefersReducedMotion
      && cached.colorGamut === this._colorGamut
      && cached.colorScheme === this._colorScheme
      && cached.orientation === this._orientation
      && cached.anyHover === (this._anyHoverOverride || this._hover)
      && cached.anyPointer === (this._anyPointerOverride || this._pointer)
      && cached.safeAreaInsets.top === this._safeAreaInsets.top
      && cached.safeAreaInsets.right === this._safeAreaInsets.right
      && cached.safeAreaInsets.bottom === this._safeAreaInsets.bottom
      && cached.safeAreaInsets.left === this._safeAreaInsets.left) {
      return cached;
    }
    const snap = Object.freeze({
      width: this.width,
      height: this.height,
      dpr: this.dpr,
      devicePixelRatio: this.dpr,
      rootPx: this.rootPx,
      hover: this.hover,
      pointer: this.pointer,
      prefersReducedMotion: this.prefersReducedMotion,
      'prefers-reduced-motion': this.prefersReducedMotion,
      colorGamut: this.colorGamut,
      'color-gamut': this.colorGamut,
      colorScheme: this.colorScheme,
      'prefers-color-scheme': this.colorScheme,
      orientation: this.orientation,
      aspectRatio: this.aspectRatio,
      'aspect-ratio': this.aspectRatio,
      pointerCoarse: this.pointer === 'coarse',
      anyHover: this.anyHover,
      'any-hover': this.anyHover,
      anyPointer: this.anyPointer,
      'any-pointer': this.anyPointer,
      safeAreaInsets: Object.freeze({ top: this._safeAreaInsets.top, right: this._safeAreaInsets.right, bottom: this._safeAreaInsets.bottom, left: this._safeAreaInsets.left }),
      safeAreaInsetTop: this.safeAreaInsets.top,
      safeAreaInsetRight: this.safeAreaInsets.right,
      safeAreaInsetBottom: this.safeAreaInsets.bottom,
      safeAreaInsetLeft: this.safeAreaInsets.left,
      'safe-area-inset-top': this.safeAreaInsets.top,
      'safe-area-inset-right': this.safeAreaInsets.right,
      'safe-area-inset-bottom': this.safeAreaInsets.bottom,
      'safe-area-inset-left': this.safeAreaInsets.left,
    });
    this._snapshotCache = snap;
    return snap;
  }

  toJSON() {
    return this.snapshot();
  }
}

export function createEnvState(options = {}) {
  return new EnvState(options);
}

function splitTopLevel(input, delimiter) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let quote = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      continue;
    }
    if (ch === ')') {
      if (depth > 0) depth -= 1;
      continue;
    }
    if (depth === 0) {
      if (delimiter === ',' && ch === ',') {
        parts.push(input.slice(start, i));
        start = i + 1;
      } else if (delimiter === 'and' || delimiter === 'or') {
        const len = delimiter.length;
        if (input.slice(i, i + len).toLowerCase() === delimiter) {
          const beforeOk = i === 0 || /[\s)]/.test(input[i - 1]);
          const afterCh = input[i + len];
          const afterOk = i + len >= input.length || /[\s(]/.test(afterCh || '');
          if (beforeOk && afterOk) {
            parts.push(input.slice(start, i));
            start = i + len;
            i = start - 1;
          }
        }
      }
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function isWrappedInParens(text) {
  if (!text.startsWith('(') || !text.endsWith(')')) return false;
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0 && i !== text.length - 1) return false;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function parseLengthLiteral(raw) {
  const m = LENGTH_RE.exec(String(raw).trim());
  if (!m) return null;
  const num = Number(m[1]);
  const unit = (m[2] || 'px').toLowerCase();
  if (!Number.isFinite(num) || num < 0) return null;
  return { value: num, unit };
}

function resolveLengthPx(parsed, env) {
  const { value, unit } = parsed;
  if (unit === 'em' || unit === 'rem') return value * readEnvFeature(env, 'rootPx');
  if (unit === 'vw' || unit === 'svw' || unit === 'lvw' || unit === 'dvw') {
    return (value * readEnvFeature(env, 'width')) / 100;
  }
  if (unit === 'vh' || unit === 'svh' || unit === 'lvh' || unit === 'dvh') {
    return (value * readEnvFeature(env, 'height')) / 100;
  }
  if (unit === 'vmin' || unit === 'svmin' || unit === 'lvmin' || unit === 'dvmin') {
    return (value * Math.min(readEnvFeature(env, 'width'), readEnvFeature(env, 'height'))) / 100;
  }
  if (unit === 'vmax' || unit === 'svmax' || unit === 'lvmax' || unit === 'dvmax') {
    return (value * Math.max(readEnvFeature(env, 'width'), readEnvFeature(env, 'height'))) / 100;
  }
  const factor = LENGTH_FACTORS[unit];
  return factor === undefined ? NaN : value * factor;
}

function lengthMask(parsed) {
  if (!parsed) return 0;
  if (parsed.unit === 'em' || parsed.unit === 'rem') return ENV_ROOT_PX;
  if (parsed.unit === 'vw' || parsed.unit === 'svw' || parsed.unit === 'lvw' || parsed.unit === 'dvw') return ENV_W;
  if (parsed.unit === 'vh' || parsed.unit === 'svh' || parsed.unit === 'lvh' || parsed.unit === 'dvh') return ENV_H;
  if (parsed.unit === 'vmin' || parsed.unit === 'vmax'
    || parsed.unit === 'svmin' || parsed.unit === 'svmax'
    || parsed.unit === 'lvmin' || parsed.unit === 'lvmax'
    || parsed.unit === 'dvmin' || parsed.unit === 'dvmax') return ENV_W | ENV_H;
  return 0;
}

function parseRatioLiteral(raw) {
  const text = String(raw).trim();
  if (text.includes('/')) {
    const parts = text.split('/');
    if (parts.length !== 2) return null;
    const a = parts[0].trim();
    const b = parts[1].trim();
    if (!NUMBER_RE.test(a) || !NUMBER_RE.test(b)) return null;
    const num = Number(a);
    const den = Number(b);
    if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0 || num < 0) return null;
    return num / den;
  }
  if (!NUMBER_RE.test(text)) return null;
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

function parseResolutionLiteral(raw) {
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(dppx|dpi|dpcm|x)$/i.exec(String(raw).trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (!Number.isFinite(n) || n < 0) return null;
  if (unit === 'dpi') return n / 96;
  if (unit === 'dpcm') return (n * 2.54) / 96;
  return n;
}

function classifyFeature(rawName) {
  const name = String(rawName).trim().toLowerCase();
  let cmp = 'eq';
  let base = name;
  if (name.startsWith('min-')) {
    cmp = 'min';
    base = name.slice(4);
  } else if (name.startsWith('max-')) {
    cmp = 'max';
    base = name.slice(4);
  }

  if (base === 'width' || base === 'device-width') {
    return { kind: 'length', base: 'width', cmp, mask: ENV_W, supported: base === 'width' };
  }
  if (base === 'height' || base === 'device-height') {
    return { kind: 'length', base: 'height', cmp, mask: ENV_H, supported: base === 'height' };
  }
  if (base === 'aspect-ratio') {
    return { kind: 'ratio', base, cmp, mask: ENV_ASPECT, supported: true };
  }
  if (base === 'resolution') {
    return { kind: 'resolution', base, cmp, mask: ENV_DPR, supported: true };
  }
  if (cmp !== 'eq') {
    return { kind: 'unknown', base, cmp, mask: 0, supported: false };
  }

  const discreteMasks = {
    orientation: ENV_ORIENTATION,
    hover: ENV_HOVER,
    'any-hover': ENV_HOVER,
    pointer: ENV_POINTER,
    'any-pointer': ENV_POINTER,
    'prefers-reduced-motion': ENV_REDUCED_MOTION,
    'color-gamut': ENV_COLOR_GAMUT,
    'prefers-color-scheme': ENV_COLOR_SCHEME,
  };
  if (hasOwn(discreteMasks, name)) {
    return { kind: 'discrete', base: name, cmp: 'eq', mask: discreteMasks[name], supported: true };
  }
  return { kind: 'unknown', base: name, cmp: 'eq', mask: 0, supported: false };
}

function evalCompare(cmp, actual, target, epsilon = 0) {
  if (!Number.isFinite(actual) || !Number.isFinite(target)) return false;
  if (cmp === 'min') return actual >= target;
  if (cmp === 'max') return actual <= target;
  if (cmp === 'lt') return actual < target;
  if (cmp === 'gt') return actual > target;
  if (cmp === 'lte') return actual <= target;
  if (cmp === 'gte') return actual >= target;
  return epsilon > 0 ? Math.abs(actual - target) <= epsilon : actual === target;
}

function makeConditionEvaluator(info, valueNode) {
  const { kind, base, cmp, supported } = info;
  if (!supported || (valueNode && valueNode.invalid)) return () => false;

  if (kind === 'length') {
    if (!valueNode) {
      return (env) => readEnvFeature(env, base) > 0;
    }
    return (env) => evalCompare(cmp, Number(readEnvFeature(env, base)), resolveLengthPx(valueNode.length, env), 0);
  }

  if (kind === 'ratio') {
    if (!valueNode) {
      return (env) => readEnvFeature(env, 'height') > 0;
    }
    return (env) => {
      const h = Number(readEnvFeature(env, 'height'));
      if (!(h > 0)) return false;
      const ratio = Number(readEnvFeature(env, 'width')) / h;
      return evalCompare(cmp, ratio, valueNode.ratio, 1e-9);
    };
  }

  if (kind === 'resolution') {
    if (!valueNode) return (env) => readEnvFeature(env, 'dpr') > 0;
    return (env) => evalCompare(cmp, Number(readEnvFeature(env, 'dpr')), valueNode.resolution, cmp === 'eq' ? 1e-6 : 0);
  }

  if (kind === 'discrete') {
    if (!valueNode) {
      return (env) => {
        const actual = readEnvFeature(env, base);
        if (base === 'hover' || base === 'any-hover') return actual !== 'none';
        if (base === 'pointer' || base === 'any-pointer') return actual !== 'none';
        if (base === 'prefers-reduced-motion') return actual === 'reduce';
        return Boolean(actual);
      };
    }
    const target = valueNode.raw.trim().toLowerCase();
    return (env) => readEnvFeature(env, base) === target;
  }

  return () => false;
}

function invertRangeOp(op) {
  return op === '<=' ? '>=' : op === '>=' ? '<=' : op === '<' ? '>' : op === '>' ? '<' : op;
}

function parseCondition(rawInner) {
  const inner = rawInner.trim().toLowerCase();
  const colonIdx = inner.indexOf(':');
  if (colonIdx >= 0 && /(<=|>=|<|>|=)/.test(inner.slice(colonIdx + 1))) {
    const info = classifyFeature(inner.slice(0, colonIdx).trim());
    return { evaluate: () => false, mask: info.mask };
  }
  const chainedMatch = /^(.+?)\s*(<=|>=|<|>|=)\s*([a-z][\w-]*)\s*(<=|>=|<|>|=)\s*(.+)$/.exec(inner);
  if (chainedMatch) {
    const leftText = chainedMatch[1].trim();
    const featureName = chainedMatch[3].trim();
    const info = classifyFeature(featureName);
    const leftNode = buildValueNode(info, leftText);
    const rightNode = buildValueNode(info, chainedMatch[5].trim());
    const mask = info.mask | (leftNode ? leftNode.mask : 0) | (rightNode ? rightNode.mask : 0);
    const leftCmp = invertRangeOp(chainedMatch[2]);
    const rightCmp = chainedMatch[4];
    const mapCmp = (op) => (op === '<=' ? 'max' : op === '>=' ? 'min' : op === '<' ? 'lt' : op === '>' ? 'gt' : 'eq');
    const leftInfo = Object.assign({}, info, { cmp: mapCmp(leftCmp) });
    const rightInfo = Object.assign({}, info, { cmp: mapCmp(rightCmp) });
    const leftEval = makeConditionEvaluator(leftInfo, leftNode);
    const rightEval = makeConditionEvaluator(rightInfo, rightNode);
    return {
      evaluate: (env) => Boolean(leftEval(env) && rightEval(env)),
      mask,
    };
  }

  const rangeMatch = /^([a-z][\w-]*)\s*(<=|>=|<|>|=)\s*(.+)$/.exec(inner)
    || /^(.+?)\s*(<=|>=|<|>|=)\s*([a-z][\w-]*)$/.exec(inner);

  if (rangeMatch) {
    let featureName;
    let cmpOp;
    let valueText;
    if (/^[a-z][\w-]*$/.test(rangeMatch[1].trim())) {
      featureName = rangeMatch[1].trim();
      cmpOp = rangeMatch[2];
      valueText = rangeMatch[3];
    } else {
      valueText = rangeMatch[1];
      cmpOp = invertRangeOp(rangeMatch[2]);
      featureName = rangeMatch[3].trim();
    }
    const info = classifyFeature(featureName);
    const valueNode = buildValueNode(info, valueText);
    const mappedCmp = cmpOp === '<=' ? 'max' : cmpOp === '>=' ? 'min' : cmpOp === '<' ? 'lt' : cmpOp === '>' ? 'gt' : info.cmp;
    const infoWithCmp = Object.assign({}, info, { cmp: mappedCmp });
    const mask = info.mask | (valueNode ? valueNode.mask : 0);
    return { evaluate: makeConditionEvaluator(infoWithCmp, valueNode), mask };
  }

  const colonIndex = inner.indexOf(':');
  if (colonIndex >= 0) {
    const featureName = inner.slice(0, colonIndex).trim();
    const valueText = inner.slice(colonIndex + 1).trim();
    if (!valueText) return { evaluate: () => false, mask: 0 };
    const info = classifyFeature(featureName);
    const valueNode = buildValueNode(info, valueText);
    return {
      evaluate: makeConditionEvaluator(info, valueNode),
      mask: info.mask | (valueNode ? valueNode.mask : 0),
    };
  }

  const info = classifyFeature(inner);
  return { evaluate: makeConditionEvaluator(info, null), mask: info.mask };
}

function buildValueNode(info, valueText) {
  if (info.kind === 'length') {
    const parsed = parseLengthLiteral(valueText);
    if (!parsed) return { invalid: true, mask: 0 };
    return { length: parsed, ratio: 0, resolution: 0, raw: valueText, mask: lengthMask(parsed) };
  }
  if (info.kind === 'ratio') {
    const ratio = parseRatioLiteral(valueText);
    if (ratio === null) return { invalid: true, mask: 0 };
    return { length: null, ratio, resolution: 0, raw: valueText, mask: 0 };
  }
  if (info.kind === 'resolution') {
    const resolution = parseResolutionLiteral(valueText);
    if (resolution === null) return { invalid: true, mask: 0 };
    return { length: null, ratio: 0, resolution, raw: valueText, mask: 0 };
  }
  if (info.kind === 'discrete') {
    return { length: null, ratio: 0, resolution: 0, raw: valueText, mask: 0 };
  }
  return { length: null, ratio: 0, resolution: 0, raw: valueText, mask: 0 };
}

function parseTerm(rawTerm) {
  let text = rawTerm.trim();
  let negated = false;
  if (/^not\b/i.test(text)) {
    negated = true;
    text = text.slice(3).trim();
  }
  let condition;
  if (isWrappedInParens(text)) {
    condition = parseCondition(text.slice(1, -1));
  } else if (text.length > 0) {
    condition = parseCondition(text);
  } else {
    condition = { evaluate: () => true, mask: 0 };
  }
  const baseEval = condition.evaluate;
  const evaluate = negated ? (env) => !baseEval(env) : baseEval;
  return { evaluate, mask: condition.mask };
}

function parseBranch(rawBranch) {
  let text = String(rawBranch).replace(/\r\n?/g, '\n').trim();
  if (!text) return { evaluate: () => true, mask: 0 };

  let negateBranch = false;
  if (/^not\b/i.test(text)) {
    negateBranch = true;
    text = text.slice(3).trim();
  }
  if (/^only\b/i.test(text)) {
    text = text.replace(/^only\b/i, '').trim();
  }

  const parts = splitTopLevel(text, 'and').map((p) => p.trim()).filter(Boolean);
  const terms = [];
  let mask = 0;
  let mediaTypeOk = true;

  if (parts.length > 0 && /^[a-z][\w-]*$/i.test(parts[0])) {
    const mediaType = parts[0].toLowerCase();
    if (mediaType === 'all' || mediaType === 'screen') {
      mediaTypeOk = true;
      parts.shift();
    } else if (mediaType === 'print' || mediaType === 'speech') {
      mediaTypeOk = false;
      parts.shift();
    } else if (parts.length > 1) {
      mediaTypeOk = false;
      parts.shift();
    }
  }

  for (const part of parts) {
    const term = parseTerm(part);
    terms.push(term.evaluate);
    mask |= term.mask;
  }

  return {
    mask,
    evaluate(env) {
      const allTerms = mediaTypeOk && terms.every((fn) => fn(env));
      return negateBranch ? !allTerms : allTerms;
    },
  };
}

function compileMediaQueryUncached(queryInput) {
  const normalized = queryInput == null
    ? ''
    : String(queryInput).replace(/\r\n?/g, '\n').replace(/^\s*@media\b/i, '').trim();

  if (!normalized || normalized.toLowerCase() === 'all') {
    return {
      query: String(queryInput ?? ''),
      normalized: normalized || 'all',
      mask: 0,
      evaluate: () => true,
    };
  }

  const branchTexts = splitTopLevel(normalized, ',');
  const branches = branchTexts.map((b) => parseBranch(b));
  const mask = branches.reduce((acc, b) => acc | b.mask, 0);

  return {
    query: String(queryInput),
    normalized,
    mask,
    evaluate(env) {
      const target = env || {};
      for (let i = 0; i < branches.length; i += 1) {
        if (branches[i].evaluate(target)) return true;
      }
      return false;
    },
  };
}

const UNPRINTABLE_QUERY = '\u0000__env_state_unprintable_query__';

function coercibleQueryText(mqString) {
  if (mqString === null || mqString === undefined) return '';
  if (typeof mqString === 'string') return mqString;
  if (typeof mqString === 'number' || typeof mqString === 'boolean') return String(mqString);
  return null;
}

function isSafeCompiledQuery(value) {
  if (!value || typeof value !== 'object') return false;
  return typeof value.evaluate === 'function'
    && typeof value.mask === 'number'
    && Number.isFinite(value.mask);
}

export function compileMediaQuery(mqString) {
  if (isSafeCompiledQuery(mqString)) return mqString;
  const text = coercibleQueryText(mqString);
  const key = text === null ? UNPRINTABLE_QUERY : text;
  if (queryCompileCache.has(key)) {
    return queryCompileCache.get(key);
  }
  const compiled = compileMediaQueryUncached(key);
  Object.freeze(compiled);
  if (queryCompileCache.size >= QUERY_COMPILE_CACHE_LIMIT) {
    const oldestKey = queryCompileCache.keys().next().value;
    queryCompileCache.delete(oldestKey);
  }
  queryCompileCache.set(key, compiled);
  return compiled;
}

export function evaluateMediaQuery(mqString, envState) {
  if (mqString === null || mqString === undefined || mqString === '') return true;
  if (Array.isArray(mqString)) {
    if (mqString.length === 0) return true;
    return mqString.some((q) => evaluateMediaQuery(q, envState));
  }
  const text = coercibleQueryText(mqString);
  try {
    if (text === null) {
      if (isSafeCompiledQuery(mqString)) {
        return Boolean(mqString.evaluate(envState || {}));
      }
      return false;
    }
    const compiled = compileMediaQuery(mqString);
    return Boolean(compiled.evaluate(envState || {}));
  } catch (err) {
    rethrowTyped(err, 'ENV_STATE_MEDIA_QUERY_EVAL_FAILED', 'evaluateMediaQuery: evaluation failed');
  }
}

/**
 * Parse the first top-level comma argument of an `env()` call body, e.g.
 * `safe-area-inset-top` out of `safe-area-inset-top, 8px`. Returns null when
 * the body is empty or the name is not a `safe-area-inset-*` variable.
 */
export function parseSafeAreaEnvName(envBody) {
  if (typeof envBody !== 'string') return null;
  const comma = envBody.indexOf(',');
  const name = (comma >= 0 ? envBody.slice(0, comma) : envBody).trim();
  const edge = safeAreaEdgeForEnvName(name);
  return edge ? SAFE_AREA_ENV_NAMES[edge] : null;
}

/**
 * Resolve a CSS `env(safe-area-inset-*)` expression to pixels against an
 * env-state-like object (plain snapshots work too; missing source reads 0,
 * matching the desktop default). The `, fallback` argument is returned as
 * its trimmed source text when the safe-area variable is unknown, so callers
 * can re-parse it as a length; it is never silently coerced.
 *
 * @param {string|{envName?:string, name?:string, fallback?:string, raw?:string}} input
 *   Either the full `env(...)` text or an already-parsed descriptor.
 * @param {object} [env]
 * @returns {{value:number|null, edge:string|null, name:string|null, fallback:string|null, known:boolean}|null}
 *   `null` only for non-string / non-object input or text that is not an
 *   `env()` call at all. Unknown variables resolve to `value: null` with
 *   `known: false` (fail-closed: callers drop the declaration). Throwing
 *   descriptor getters propagate as an Error with
 *   `code: 'ENV_STATE_SAFE_AREA_DESCRIPTOR_READ_FAILED'` and `cause` set.
 */
export function resolveSafeAreaEnv(input, env) {
  let body = null;
  let providedFallback = null;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    const m = /^env\(([\s\S]*)\)$/i.exec(trimmed);
    if (!m) return null;
    body = m[1];
  } else if (input && typeof input === 'object') {
    let name;
    let fallbackRaw;
    try {
      name = input.envName ?? input.name ?? input.raw;
      fallbackRaw = input.fallback;
    } catch (err) {
      rethrowTyped(err, 'ENV_STATE_SAFE_AREA_DESCRIPTOR_READ_FAILED', 'resolveSafeAreaEnv: descriptor getter failed');
    }
    if (typeof name !== 'string' || !name.trim()) return null;
    body = typeof name === 'string' && /^env\(/i.test(name.trim()) && name.trim().endsWith(')')
      ? name.trim().slice(name.trim().indexOf('(') + 1, -1)
      : name;
    providedFallback = typeof fallbackRaw === 'string' ? fallbackRaw : null;
  } else {
    return null;
  }
  // First top-level comma only: fallbacks may contain nested functions
  // with their own commas, e.g. `env(keyboard-inset-height, env(safe-area-inset-top))`
  // or `env(var, max(10px, 20px))`.
  let comma = -1;
  let parenDepth = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth -= 1;
    else if (ch === ',' && parenDepth === 0) { comma = i; break; }
  }
  const nameText = (comma >= 0 ? body.slice(0, comma) : body).trim();
  const fallbackText = providedFallback !== null
    ? providedFallback
    : (comma >= 0 ? body.slice(comma + 1).trim() : null);
  const fallback = fallbackText ? fallbackText : null;
  const edge = safeAreaEdgeForEnvName(nameText);
  if (!edge) {
    return { value: null, edge: null, name: nameText || null, fallback, known: false };
  }
  return {
    value: readSafeAreaInset(env, edge),
    edge,
    name: SAFE_AREA_ENV_NAMES[edge],
    fallback,
    known: true,
  };
}

/**
 * Resolve a CSS length token that may be a plain length, a bare
 * `env(safe-area-inset-*)`, or a math expression (`calc`/`clamp`/`min`/`max`)
 * containing `env(...)` terms, to pixels. `env()` terms are substituted with
 * their resolved pixel value before the math evaluator runs, so consumers
 * keep a single evaluation path. Returns `null` when the token is not a
 * resolvable length (unknown env variable without fallback, malformed math,
 * or a bare number other than 0-with-unit) — never a fabricated 0. Exceptions
 * thrown by `options.evaluateMath` or by its result getters propagate as an
 * Error with `code: 'ENV_STATE_MATH_EVAL_FAILED'` and `cause` preserved.
 *
 * The optional `evaluateMath` hook is the caller's evaluator
 * `(text, ctx) => ({ value, unit } | null)`; when omitted, a minimal built-in
 * evaluator handles `px/em/rem/vw/vh/%` literals and `+ - * /` with
 * parentheses so this module stays dependency-free. Production callers in
 * `air-style` should pass their own evaluator; the safe-area substitution
 * here is the viewport-env-owned half of the fix.
 *
 * @param {string} text
 * @param {object} [env] env-state-like object carrying safe-area insets
 * @param {{evaluateMath?:Function, lengthCtx?:object, viewport?:object, rootFontSize?:number, parentFontSize?:number, percentBase?:number}} [options]
 * @returns {number|null}
 */
export function resolveSafeAreaLengthPx(text, env, options = {}) {
  if (typeof text !== 'string') return null;
  const opts = options && typeof options === 'object' ? options : {};
  const ctx = {
    ...(opts.lengthCtx && typeof opts.lengthCtx === 'object' ? opts.lengthCtx : {}),
    viewport: opts.viewport || (opts.lengthCtx && opts.lengthCtx.viewport) || env || {},
    rootFontSize: opts.rootFontSize ?? (opts.lengthCtx && opts.lengthCtx.rootFontSize) ?? readEnvFeature(env, 'rootPx'),
    parentFontSize: opts.parentFontSize ?? (opts.lengthCtx && opts.lengthCtx.parentFontSize) ?? readEnvFeature(env, 'rootPx'),
    percentBase: opts.percentBase ?? (opts.lengthCtx && opts.lengthCtx.percentBase),
  };
  let substituted = substituteSafeAreaEnvTerms(text, env);
  if (substituted === null) return null;
  // Nested fallbacks (`env(unknown, env(safe-area-inset-top))`) substitute
  // one level to `env(safe-area-inset-top)`; keep substituting until no
  // resolvable `env()` term remains (bounded to avoid pathological loops).
  for (let round = 0; round < 8; round += 1) {
    if (!/env\(/i.test(substituted)) break;
    const next = substituteSafeAreaEnvTerms(substituted, env);
    if (next === null) return null;
    if (next === substituted) break;
    substituted = next;
  }
  if (/env\(/i.test(substituted)) return null;
  if (substituted === text.trim()) {
    return resolvePlainLengthPx(text, ctx);
  }
  if (typeof opts.evaluateMath === 'function') {
    let res;
    try {
      res = opts.evaluateMath(substituted, ctx);
    } catch (err) {
      rethrowTyped(err, 'ENV_STATE_MATH_EVAL_FAILED', 'resolveSafeAreaLengthPx: evaluateMath hook failed');
    }
    if (!res || typeof res !== 'object') return null;
    let rawValue;
    let rawUnit;
    try {
      rawValue = res.value;
      rawUnit = res.unit;
    } catch (err) {
      rethrowTyped(err, 'ENV_STATE_MATH_EVAL_FAILED', 'resolveSafeAreaLengthPx: math result getter failed');
    }
    const value = typeof rawValue === 'number' && Number.isFinite(rawValue)
      ? rawValue
      : (typeof rawValue === 'string' && rawValue.trim() !== '' && Number.isFinite(Number(rawValue)) ? Number(rawValue) : NaN);
    if (!Number.isFinite(value)) return null;
    return rawUnit !== undefined && rawUnit !== 'px' && rawUnit !== 'len' ? null : value;
  }
  return evaluateLengthMathPx(substituted, ctx);
}

function substituteSafeAreaEnvTerms(text, env) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < n && text[i] !== quote) {
        if (text[i] === '\\' && i + 1 < n) {
          out += text[i] + text[i + 1];
          i += 2;
          continue;
        }
        out += text[i];
        i += 1;
      }
      if (i < n) {
        out += text[i];
        i += 1;
      }
      continue;
    }
    if ((ch === 'e' || ch === 'E')
      && text.slice(i, i + 4).toLowerCase() === 'env('
      && (i === 0 || !/[A-Za-z0-9_-]/.test(text[i - 1]))) {
      let depth = 0;
      let j = i;
      let bodyEnd = -1;
      for (; j < n; j += 1) {
        if (text[j] === '(') depth += 1;
        else if (text[j] === ')') {
          depth -= 1;
          if (depth === 0) {
            bodyEnd = j;
            break;
          }
        }
      }
      if (bodyEnd < 0) return null;
      const resolved = resolveSafeAreaEnv(text.slice(i, bodyEnd + 1), env);
      if (!resolved) return null;
      if (!resolved.known) {
        if (resolved.fallback === null) return null;
        out += resolved.fallback;
      } else {
        out += `${resolved.value}px`;
      }
      i = bodyEnd + 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function resolvePlainLengthPx(text, ctx) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (/^calc\(|^clamp\(|^min\(|^max\(/i.test(trimmed)) {
    return evaluateLengthMathPx(trimmed, ctx);
  }
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|em|rem|vw|vh|%|vmin|vmax|svw|svh|svmin|svmax|lvw|lvh|lvmin|lvmax|dvw|dvh|dvmin|dvmax|in|cm|mm|q|pt|pc)?$/i.exec(trimmed);
  if (!m) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return null;
  const unit = (m[2] || '').toLowerCase();
  if (unit === '') return value === 0 ? 0 : null;
  const envLike = ctx.viewport && typeof ctx.viewport === 'object' ? ctx.viewport : {};
  if (unit === 'px') return value;
  if (unit === 'em') return value * ctx.parentFontSize;
  if (unit === 'rem') return value * ctx.rootFontSize;
  if (unit === 'vw' || unit === 'svw' || unit === 'lvw' || unit === 'dvw') return (value * Number(readEnvFeature(envLike, 'width'))) / 100;
  if (unit === 'vh' || unit === 'svh' || unit === 'lvh' || unit === 'dvh') return (value * Number(readEnvFeature(envLike, 'height'))) / 100;
  if (unit === 'vmin' || unit === 'svmin' || unit === 'lvmin' || unit === 'dvmin') {
    return (value * Math.min(Number(readEnvFeature(envLike, 'width')), Number(readEnvFeature(envLike, 'height')))) / 100;
  }
  if (unit === 'vmax' || unit === 'svmax' || unit === 'lvmax' || unit === 'dvmax') {
    return (value * Math.max(Number(readEnvFeature(envLike, 'width')), Number(readEnvFeature(envLike, 'height')))) / 100;
  }
  if (unit === '%') {
    const base = ctx.percentBase === undefined ? Number(readEnvFeature(envLike, 'width')) : ctx.percentBase;
    return (value / 100) * base;
  }
  const factor = LENGTH_FACTORS[unit];
  return factor === undefined ? null : value * factor;
}

function evaluateLengthMathPx(text, ctx) {
  const source = text.trim();
  if (!source) return null;
  let pos = 0;
  const n = source.length;
  const envLike = ctx.viewport && typeof ctx.viewport === 'object' ? ctx.viewport : {};
  const vwBase = Number(readEnvFeature(envLike, 'width')) || 0;
  const vhBase = Number(readEnvFeature(envLike, 'height')) || 0;
  const percentBase = ctx.percentBase === undefined ? vwBase : ctx.percentBase;
  const skipWs = () => { while (pos < n && /\s/.test(source[pos])) pos += 1; };
  const isDigit = (c) => c >= '0' && c <= '9';
  const isAlpha = (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
  const parseNumber = () => {
    const start = pos;
    let sawDigit = false;
    while (pos < n && isDigit(source[pos])) { pos += 1; sawDigit = true; }
    if (source[pos] === '.') {
      pos += 1;
      while (pos < n && isDigit(source[pos])) { pos += 1; sawDigit = true; }
    }
    if (!sawDigit) { pos = start; return null; }
    if (source[pos] === 'e' || source[pos] === 'E') {
      const expStart = pos;
      pos += 1;
      if (source[pos] === '+' || source[pos] === '-') pos += 1;
      if (pos < n && isDigit(source[pos])) {
        while (pos < n && isDigit(source[pos])) pos += 1;
      } else pos = expStart;
    }
    const v = Number(source.slice(start, pos));
    return Number.isFinite(v) ? v : null;
  };
  const parseNumberWithUnit = (sign) => {
    if (pos >= n) return null;
    const num = parseNumber();
    if (num === null) return null;
    const signed = sign * num;
    let unit = '';
    if (source[pos] === '%') { unit = '%'; pos += 1; }
    else {
      const uStart = pos;
      while (pos < n && isAlpha(source[pos])) pos += 1;
      unit = source.slice(uStart, pos).toLowerCase();
    }
    switch (unit) {
      case '': return { kind: 'num', value: signed };
      case 'px': return { kind: 'len', value: signed };
      case 'em': return { kind: 'len', value: signed * ctx.parentFontSize };
      case 'rem': return { kind: 'len', value: signed * ctx.rootFontSize };
      case 'vw': case 'svw': case 'lvw': case 'dvw': return { kind: 'len', value: (signed * vwBase) / 100 };
      case 'vh': case 'svh': case 'lvh': case 'dvh': return { kind: 'len', value: (signed * vhBase) / 100 };
      case 'vmin': case 'svmin': case 'lvmin': case 'dvmin': return { kind: 'len', value: (signed * Math.min(vwBase, vhBase)) / 100 };
      case 'vmax': case 'svmax': case 'lvmax': case 'dvmax': return { kind: 'len', value: (signed * Math.max(vwBase, vhBase)) / 100 };
      case 'in': case 'cm': case 'mm': case 'q': case 'pt': case 'pc': {
        const factor = LENGTH_FACTORS[unit];
        return factor === undefined ? null : { kind: 'len', value: signed * factor };
      }
      case '%': return { kind: 'len', value: (signed * percentBase) / 100 };
      default: return null;
    }
  };
  let parseSum;
  const parseFunction = () => {
    const nameStart = pos;
    while (pos < n && (isAlpha(source[pos]) || isDigit(source[pos]) || source[pos] === '_' || source[pos] === '-')) pos += 1;
    const name = source.slice(nameStart, pos).toLowerCase();
    if (!name || source[pos] !== '(') return null;
    if (name !== 'calc' && name !== 'clamp' && name !== 'min' && name !== 'max') return null;
    pos += 1;
    skipWs();
    if (pos >= n || source[pos] === ')') return null;
    const args = [];
    while (true) {
      const arg = parseSum();
      if (!arg) return null;
      args.push(arg);
      skipWs();
      if (source[pos] === ',') { pos += 1; skipWs(); continue; }
      if (source[pos] === ')') { pos += 1; break; }
      return null;
    }
    if (name === 'calc') return args.length === 1 ? args[0] : null;
    const kind = args[0].kind;
    for (let k = 1; k < args.length; k += 1) if (args[k].kind !== kind) return null;
    if (name === 'clamp') {
      if (args.length !== 3) return null;
      const value = Math.max(args[0].value, Math.min(args[1].value, args[2].value));
      return Number.isFinite(value) ? { kind, value } : null;
    }
    let value = args[0].value;
    for (let k = 1; k < args.length; k += 1) {
      value = name === 'min' ? Math.min(value, args[k].value) : Math.max(value, args[k].value);
    }
    return Number.isFinite(value) ? { kind, value } : null;
  };
  const parseValue = () => {
    skipWs();
    if (pos >= n) return null;
    const ch = source[pos];
    if (ch === '(') {
      pos += 1;
      const inner = parseSum();
      if (!inner) return null;
      skipWs();
      if (source[pos] !== ')') return null;
      pos += 1;
      return inner;
    }
    if (ch === '+' || ch === '-') {
      const sign = ch === '-' ? -1 : 1;
      pos += 1;
      skipWs();
      if (pos < n && (isDigit(source[pos]) || source[pos] === '.')) {
        return parseNumberWithUnit(sign);
      }
      // Unary sign before a parenthesized expression or function, e.g.
      // `-(env(...))` (already substituted) or `-min(10px, 20px)`.
      if (pos < n && (source[pos] === '(' || isAlpha(source[pos]))) {
        const inner = parseValue();
        if (!inner) return null;
        return { kind: inner.kind, value: sign * inner.value };
      }
      return null;
    }
    if (isDigit(ch) || ch === '.') return parseNumberWithUnit(1);
    if (isAlpha(ch) || ch === '_' || ch === '-') return parseFunction();
    return null;
  };
  const parseProduct = () => {
    let left = parseValue();
    if (!left) return null;
    while (true) {
      skipWs();
      const ch = source[pos];
      if (ch !== '*' && ch !== '/') break;
      pos += 1;
      const right = parseValue();
      if (!right) return null;
      let kind;
      let value;
      if (ch === '*') {
        if (left.kind === 'len' && right.kind === 'len') return null;
        kind = left.kind === 'len' || right.kind === 'len' ? 'len' : 'num';
        value = left.value * right.value;
      } else {
        if (right.kind !== 'num' || right.value === 0) return null;
        kind = left.kind;
        value = left.value / right.value;
      }
      if (!Number.isFinite(value)) return null;
      left = { kind, value };
    }
    return left;
  };
  parseSum = () => {
    let left = parseProduct();
    if (!left) return null;
    while (true) {
      skipWs();
      const ch = source[pos];
      if (ch !== '+' && ch !== '-') break;
      pos += 1;
      const right = parseProduct();
      if (!right) return null;
      if (left.kind !== right.kind) return null;
      const value = ch === '+' ? left.value + right.value : left.value - right.value;
      if (!Number.isFinite(value)) return null;
      left = { kind: left.kind, value };
    }
    return left;
  };
  const result = parseSum();
  if (!result) return null;
  skipWs();
  if (pos !== n || !Number.isFinite(result.value)) return null;
  return result.kind === 'len' ? result.value : null;
}

export function computeEnvMaskFromMediaQueries(mqList) {
  if (mqList === null || mqList === undefined || mqList === '') return 0;
  const text = coercibleQueryText(mqList);
  if (text === null && !Array.isArray(mqList) && typeof mqList?.[Symbol.iterator] !== 'function') {
    return 0;
  }
  let list;
  if (typeof mqList === 'string') {
    list = [mqList];
  } else if (Array.isArray(mqList) || (typeof mqList?.[Symbol.iterator] === 'function' && typeof mqList !== 'function')) {
    list = Array.from(mqList);
  } else {
    list = [mqList];
  }
  let mask = 0;
  for (const item of list) {
    if (item === null || item === undefined || item === '') continue;
    try {
      let q;
      if (typeof item === 'string') {
        q = item;
      } else if (isSafeCompiledQuery(item)) {
        mask |= item.mask & ENV_ALL;
        continue;
      } else {
        q = item.query ?? item.media ?? item.condition ?? '';
      }
      if (!q) continue;
      mask |= compileMediaQuery(q).mask;
    } catch (err) {
      rethrowTyped(err, 'ENV_STATE_MEDIA_MASK_FAILED', 'computeEnvMaskFromMediaQueries: query item failed');
    }
  }
  return mask & ENV_ALL;
}

export default createEnvState;
