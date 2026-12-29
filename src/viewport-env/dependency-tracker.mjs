import {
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
  createEnvState,
  computeEnvMaskFromMediaQueries,
  compileMediaQuery,
} from './env-state.mjs';
import {
  ENV_SAFE_AREA_INSET_TOP,
  ENV_SAFE_AREA_INSET_RIGHT,
  ENV_SAFE_AREA_INSET_BOTTOM,
  ENV_SAFE_AREA_INSET_LEFT,
  SAFE_AREA_EDGE_BITS,
  SAFE_AREA_EDGES,
} from './safe-area.mjs';

const VP_GEOM_MASK = ENV_W | ENV_H | ENV_DPR | ENV_ORIENTATION | ENV_ASPECT;
const VP_AXIS_MASK = ENV_W | ENV_H;
const NON_AXIS_MASK = ~(ENV_W | ENV_H | ENV_ORIENTATION | ENV_ASPECT);

const ENV_BIT_LIST = [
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
];

const SAFE_AREA_MASK = ENV_SAFE_AREA_INSET_TOP | ENV_SAFE_AREA_INSET_RIGHT
  | ENV_SAFE_AREA_INSET_BOTTOM | ENV_SAFE_AREA_INSET_LEFT;

const FLAT_INSET_KEYS = Object.freeze([
  'safeAreaInsetTop', 'safeAreaInsetRight', 'safeAreaInsetBottom', 'safeAreaInsetLeft',
  'safe-area-inset-top', 'safe-area-inset-right', 'safe-area-inset-bottom', 'safe-area-inset-left',
]);

const VP_PATCH_KEYS = Object.freeze([
  'width', 'height', 'dpr', 'devicePixelRatio', 'rootPx', 'orientation',
  'safeArea', 'safeAreaInsets', 'safe-area', 'hover', 'pointer', 'pointerCoarse', 'pointer-coarse',
  'anyHover', 'anyPointer', 'any-hover', 'any-pointer', 'aspectRatio', 'aspect-ratio',
  ...FLAT_INSET_KEYS,
]);

const HANDLED_PATCH_KEYS = new Set([
  'viewport', 'width', 'height', 'dpr', 'devicePixelRatio', 'rootPx', 'orientation',
  'feature', 'name', 'value', 'features', 'safeArea', 'safeAreaInsets', 'safe-area',
  'hover', 'pointer', 'pointerCoarse', 'pointer-coarse', 'anyHover', 'anyPointer', 'any-hover', 'any-pointer',
  'aspectRatio', 'aspect-ratio',
  ...FLAT_INSET_KEYS,
]);

function maskBits(mask) {
  const bits = [];
  for (const bit of ENV_BIT_LIST) {
    if (mask & bit) bits.push(bit);
  }
  return bits;
}

function hasOwn(obj, key) {
  return obj != null && Object.prototype.hasOwnProperty.call(obj, key);
}

const SCAN_MAX_DEPTH = 32;

function safeGet(obj, key) {
  try {
    return obj == null ? undefined : obj[key];
  } catch {
    return undefined;
  }
}

function strictGet(obj, key, method) {
  try {
    return obj == null ? undefined : obj[key];
  } catch {
    throw new TypeError(`${method}: unable to read ${key}`);
  }
}

function strictEntries(obj, method) {
  try {
    return Object.entries(obj);
  } catch {
    throw new TypeError(`${method}: unable to read entries`);
  }
}

function strictValues(obj, method) {
  try {
    return Object.values(obj);
  } catch {
    throw new TypeError(`${method}: unable to read values`);
  }
}

function safeString(value) {
  try {
    return String(value);
  } catch {
    return '';
  }
}

function safeDescribe(value) {
  try {
    return typeof value === 'string' ? value : String(value);
  } catch {
    return '(unprintable)';
  }
}

function assertValidId(id, method, label) {
  const valid = (typeof id === 'string' && id.length > 0)
    || (typeof id === 'number' && Number.isFinite(id));
  if (!valid) {
    if (id === undefined || id === null) {
      throw new TypeError(`${method}: ${label} is required`);
    }
    throw new TypeError(`${method}: ${label} must be a non-empty string or a finite number`);
  }
}

function coerceEnvMaskValue(value) {
  if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function sanitizeEnvNested(value, depth, seen) {
  if (value === null || typeof value !== 'object' || depth > 4) return value;
  if (seen.has(value)) return {};
  let isArray = false;
  try {
    isArray = Array.isArray(value);
  } catch {
    return value;
  }
  if (isArray) {
    seen.add(value);
    const out = [];
    let items;
    try {
      items = Array.from(value);
    } catch {
      return [];
    }
    for (const item of items) out.push(sanitizeEnvNested(item, depth + 1, seen));
    return out;
  }
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return value;
  }
  if (proto !== Object.prototype && proto !== null) return value;
  seen.add(value);
  const out = Object.create(null);
  let keys;
  try {
    keys = Object.keys(value);
  } catch {
    return out;
  }
  for (const key of keys) {
    const item = safeGet(value, key);
    if (item === undefined) continue;
    out[key] = sanitizeEnvNested(item, depth + 1, seen);
  }
  return out;
}

function sanitizeEnvOptions(input) {
  if (!input || (typeof input !== 'object' && typeof input !== 'function')) return {};
  const seen = new Set();
  seen.add(input);
  const out = Object.create(null);
  let keys;
  try {
    keys = Object.keys(input);
  } catch {
    return out;
  }
  for (const key of keys) {
    const value = safeGet(input, key);
    if (value === undefined) continue;
    out[key] = sanitizeEnvNested(value, 1, seen);
  }
  return out;
}

function normalizeQueryList(mediaQueries) {
  if (mediaQueries === null || mediaQueries === undefined) return [];
  let source;
  try {
    source = typeof mediaQueries === 'string' ? [mediaQueries] : Array.from(mediaQueries);
  } catch {
    throw new TypeError('registerTemplate: unable to read mediaQueries');
  }
  const out = [];
  const seen = new Set();
  for (const item of source) {
    if (item === null || item === undefined) continue;
    let text;
    try {
      text = typeof item === 'string'
        ? item
        : String(safeGet(item, 'query') ?? safeGet(item, 'media') ?? safeGet(item, 'condition') ?? '');
    } catch {
      continue;
    }
    const trimmed = text.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function collectFeatureQueries(options) {
  const list = [];
  const mediaQuery = strictGet(options, 'mediaQuery', 'registerTemplate');
  if (mediaQuery) list.push(mediaQuery);
  const features = strictGet(options, 'features', 'registerTemplate');
  if (features && typeof features === 'object' && !Array.isArray(features)) {
    for (const [key, value] of strictEntries(features, 'registerTemplate')) {
      if (value === undefined || value === null || value === false) continue;
      if (typeof value === 'string') {
        list.push(value.includes('(') ? value : `(${key}: ${value})`);
      } else if (value === true) {
        list.push(`(${key})`);
      }
    }
  }
  return list;
}

function normalizeEnvInput(envOrOptions) {
  if (envOrOptions && safeGet(envOrOptions, '__isEnvState')) return envOrOptions;
  return createEnvState(sanitizeEnvOptions(envOrOptions));
}

const SAFE_AREA_VALUE_PATTERNS = Object.freeze({
  top: /safe[-_]?area[-_]?inset[-_]?top/i,
  right: /safe[-_]?area[-_]?inset[-_]?right/i,
  bottom: /safe[-_]?area[-_]?inset[-_]?bottom/i,
  left: /safe[-_]?area[-_]?inset[-_]?left/i,
});

function scanObjectForSafeArea(obj, mask, depth = 0, seen = new Set()) {
  if (!obj || typeof obj !== 'object' || depth > SCAN_MAX_DEPTH || seen.has(obj)) return mask;
  seen.add(obj);
  for (const [key, value] of strictEntries(obj, 'registerTemplate')) {
    if (value === undefined || value === null || value === false) continue;
    if (value === true) {
      mask |= SAFE_AREA_MASK;
      continue;
    }
    if (value && typeof value === 'object') {
      for (const sub of strictValues(value, 'registerTemplate')) {
        if (typeof sub === 'string') {
          for (const edge of SAFE_AREA_EDGES) {
            if (SAFE_AREA_VALUE_PATTERNS[edge].test(sub)) mask |= SAFE_AREA_EDGE_BITS[edge];
          }
        } else if (sub && typeof sub === 'object') {
          mask = scanObjectForSafeArea(sub, mask, depth + 1, seen);
        }
      }
      continue;
    }
    const haystack = `${safeString(key)}\n${safeString(value)}`;
    for (const edge of SAFE_AREA_EDGES) {
      if (SAFE_AREA_VALUE_PATTERNS[edge].test(haystack)) mask |= SAFE_AREA_EDGE_BITS[edge];
    }
  }
  return mask;
}

function safeAreaMaskFromValues(values) {
  let mask = 0;
  if (!values || typeof values !== 'object') return mask;
  // Match kebab (`safe-area-inset-top`), camelCase (`safeAreaInsetTop`)
  // and snake/upper (`SAFE_AREA_INSET_TOP`) spellings: the resolver
  // accepts all three via `safeAreaEdgeForEnvName`, so the dependency
  // scanner must too, or camelCase templates silently never invalidate.
  // Keys are scanned as well as values (`envValues` maps may key by env
  // name with a numeric value).
  return scanObjectForSafeArea(values, mask);
}

const LENGTH_UNIT_PATTERNS = Object.freeze({
  rootPx: /(?:^|[^A-Za-z0-9_-])[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:rem|em)(?![A-Za-z0-9_-])/i,
  dpr: /(?:^|[^A-Za-z0-9_-])[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:dppx|dpi|dpcm)(?![A-Za-z0-9_-])/i,
  width: /(?:^|[^A-Za-z0-9_-])[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:vw|svw|lvw|dvw)(?![A-Za-z0-9_-])/i,
  height: /(?:^|[^A-Za-z0-9_-])[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:vh|svh|lvh|dvh)(?![A-Za-z0-9_-])/i,
  minViewport: /(?:^|[^A-Za-z0-9_-])[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:vmin|svmin|lvmin|dvmin)(?![A-Za-z0-9_-])/i,
  maxViewport: /(?:^|[^A-Za-z0-9_-])[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:vmax|svmax|lvmax|dvmax)(?![A-Za-z0-9_-])/i,
});

function collectDeclarationStrings(input, out, depth = 0, seen = new Set()) {
  if (input === null || input === undefined) return out;
  if (typeof input === 'string') { out.push(input); return out; }
  if (typeof input !== 'object' || depth > SCAN_MAX_DEPTH || seen.has(input)) return out;
  seen.add(input);
  let isArray = false;
  try {
    isArray = Array.isArray(input);
  } catch {
    return out;
  }
  if (isArray) {
    let items;
    try {
      items = Array.from(input);
    } catch {
      throw new TypeError('registerTemplate: unable to read declarations');
    }
    for (const item of items) collectDeclarationStrings(item, out, depth + 1, seen);
    return out;
  }
  for (const value of strictValues(input, 'registerTemplate')) {
    if (typeof value === 'string') out.push(value);
    else if (value && typeof value === 'object') collectDeclarationStrings(value, out, depth + 1, seen);
  }
  return out;
}

function layoutMaskFromDeclarationStrings(strings) {
  let mask = 0;
  for (const text of strings) {
    if (LENGTH_UNIT_PATTERNS.rootPx.test(text)) mask |= ENV_ROOT_PX;
    if (LENGTH_UNIT_PATTERNS.dpr.test(text)) mask |= ENV_DPR;
    if (LENGTH_UNIT_PATTERNS.width.test(text)) mask |= ENV_W;
    if (LENGTH_UNIT_PATTERNS.height.test(text)) mask |= ENV_H;
    if (LENGTH_UNIT_PATTERNS.minViewport.test(text) || LENGTH_UNIT_PATTERNS.maxViewport.test(text)) {
      mask |= ENV_W | ENV_H;
    }
  }
  return mask;
}

function buildCompiledEntry(templateId, mediaQueries, usesRootPx, usesDpr, compiledQueries, extraLayoutMask = 0) {
  const mediaMask = computeEnvMaskFromMediaQueries(mediaQueries);
  let layoutMask = extraLayoutMask;
  if (usesRootPx) layoutMask |= ENV_ROOT_PX;
  if (usesDpr) layoutMask |= ENV_DPR;
  const envMask = mediaMask | layoutMask;

  const dependencies = [];
  if (envMask & ENV_W) dependencies.push('width');
  if (envMask & ENV_H) dependencies.push('height');
  if (envMask & ENV_DPR) dependencies.push('dpr');
  if (envMask & ENV_ROOT_PX) dependencies.push('rootPx');
  if (envMask & ENV_HOVER) dependencies.push('hover');
  if (envMask & ENV_POINTER) dependencies.push('pointer');
  if (envMask & ENV_REDUCED_MOTION) dependencies.push('prefers-reduced-motion');
  if (envMask & ENV_ORIENTATION) dependencies.push('orientation');
  if (envMask & ENV_ASPECT) dependencies.push('aspect-ratio');
  if (envMask & ENV_COLOR_GAMUT) dependencies.push('color-gamut');
  if (envMask & ENV_COLOR_SCHEME) dependencies.push('prefers-color-scheme');
  if (envMask & ENV_SAFE_AREA_INSET_TOP) dependencies.push('safe-area-inset-top');
  if (envMask & ENV_SAFE_AREA_INSET_RIGHT) dependencies.push('safe-area-inset-right');
  if (envMask & ENV_SAFE_AREA_INSET_BOTTOM) dependencies.push('safe-area-inset-bottom');
  if (envMask & ENV_SAFE_AREA_INSET_LEFT) dependencies.push('safe-area-inset-left');

  const subscriptions = compiledQueries.map((compiled) => Object.freeze({
    query: compiled.query,
    media: compiled.query,
    mask: compiled.mask,
    envMask: compiled.mask,
    evaluate: compiled.evaluate,
  }));

  return {
    templateId,
    envMask,
    layoutEnvMask: layoutMask,
    mediaMask,
    mediaQueries: mediaQueries.slice(),
    compiledQueries: compiledQueries.slice(),
    mediaQueriesCompiled: compiledQueries.slice(),
    subscriptions,
    usesRootPx: Boolean(usesRootPx),
    usesDpr: Boolean(usesDpr),
    dependencies,
  };
}

// Tracked matches are only trusted while the env snapshot they were evaluated
// against is still the live memoized snapshot. EnvState.snapshot() returns the
// same frozen object until any backing field changes (including direct
// backing-field pokes), so identity comparison is a cheap freshness guard
// that keeps out-of-band env mutation visible to registry queries.
function snapshotIdentity(envState) {
  const snapshotFn = safeGet(envState, 'snapshot');
  if (typeof snapshotFn !== 'function') return null;
  try {
    const snap = snapshotFn.call(envState);
    return snap !== null && typeof snap === 'object' ? snap : null;
  } catch {
    return null;
  }
}

function hasFreshTrackedMatches(entry, stamp) {
  return stamp !== null
    && Array.isArray(entry.currentMatches)
    && entry.currentMatches.length === entry.compiledQueries.length
    && entry.currentMatchesSnapshot === stamp;
}

function makePublicRecord(entry, envState, stamp = snapshotIdentity(envState)) {
  if (!hasFreshTrackedMatches(entry, stamp)) {
    entry.currentMatches = entry.compiledQueries.map((c) => Boolean(c.evaluate(envState)));
    entry.currentMatchesSnapshot = stamp;
  }
  const currentMatches = entry.currentMatches.slice();
  return {
    templateId: entry.templateId,
    envMask: entry.envMask,
    mediaMask: entry.mediaMask,
    mediaQueries: entry.mediaQueries.slice(),
    mediaQueryMatches: currentMatches,
    usesRootPx: entry.usesRootPx,
    usesDpr: entry.usesDpr,
    dependencies: entry.dependencies.slice(),
    matchMedia: entry.subscriptions.map((sub, idx) => ({
      media: sub.query,
      query: sub.query,
      matches: currentMatches[idx],
      mediaMask: sub.mask,
    })),
  };
}

function describeInstanceDeps(spec) {
  let dims = null;
  const dependsOnViewportRaw = strictGet(spec, 'dependsOnViewport', 'registerInstance');
  let allViewport = dependsOnViewportRaw !== false;
  let isW = false;
  let isH = false;
  try {
    isW = strictGet(spec, 'dependsOnWidth', 'registerInstance') === true
      || strictGet(spec, 'dependsOnW', 'registerInstance') === true;
    isH = strictGet(spec, 'dependsOnHeight', 'registerInstance') === true
      || strictGet(spec, 'dependsOnH', 'registerInstance') === true;
  } catch (err) {
    if (err instanceof TypeError) throw err;
    throw new TypeError('registerInstance: unable to read instance dependencies');
  }
  if (isW) {
    dims = ['width'];
    allViewport = false;
  } else if (isH) {
    dims = ['height'];
    allViewport = false;
  }
  const list = strictGet(spec, 'viewportDependencies', 'registerInstance')
    || strictGet(spec, 'dims', 'registerInstance');
  let isList = false;
  try {
    isList = Array.isArray(list) || list instanceof Set;
  } catch (err) {
    throw new TypeError('registerInstance: unable to read viewportDependencies');
  }
  if (isList) {
    let arr;
    try {
      arr = Array.from(list);
    } catch {
      throw new TypeError('registerInstance: unable to read viewportDependencies');
    }
    dims = [];
    if (arr.includes('w') || arr.includes('width')) dims.push('width');
    if (arr.includes('h') || arr.includes('height')) dims.push('height');
    allViewport = arr.includes('viewport') || dims.length === 0;
  }
  return {
    dims,
    allViewport,
    dependsOnViewport: dependsOnViewportRaw !== undefined ? Boolean(dependsOnViewportRaw) : undefined,
  };
}

export class EnvDependencyRegistry {
  constructor(options = {}) {
    const opts = options && (typeof options === 'object' || typeof options === 'function') ? options : {};
    const envInput = safeGet(opts, 'envState') || safeGet(opts, 'env')
      || safeGet(opts, 'initialEnv') || opts;
    this.envState = normalizeEnvInput(envInput);
    this.templates = new Map();
    this.instances = new Map();
    this._templateInstances = new Map();
    this.scheduler = null;
    this.schedulerBinding = null;
    const onEnvChange = safeGet(opts, 'onEnvChange');
    this.onEnvChange = typeof onEnvChange === 'function' ? onEnvChange : null;
    this.lastResult = null;
    this._bitIndex = new Map();
    for (const bit of ENV_BIT_LIST) this._bitIndex.set(bit, new Set());
    this._stats = { evaluateCalls: 0, flipChecks: 0, affectedCount: 0, lastChangedBits: 0 };
  }

  _indexEntry(entry) {
    for (const bit of maskBits(entry.envMask)) this._bitIndex.get(bit)?.add(entry.templateId);
  }

  _unindexEntry(entry) {
    for (const bit of maskBits(entry.envMask)) this._bitIndex.get(bit)?.delete(entry.templateId);
  }

  _removeInstanceFromTemplateIndex(info) {
    const set = this._templateInstances.get(info.templateId);
    if (!set) return;
    set.delete(info.instanceId);
    if (set.size === 0) this._templateInstances.delete(info.templateId);
  }

  _candidatesForBits(changedBits) {
    const out = new Set();
    for (const bit of maskBits(changedBits)) {
      const set = this._bitIndex.get(bit);
      if (!set) continue;
      for (const templateId of set) out.add(templateId);
    }
    return out;
  }

  getStats() {
    return { ...this._stats };
  }

  resetStats() {
    this._stats = { evaluateCalls: 0, flipChecks: 0, affectedCount: 0, lastChangedBits: 0 };
  }

  get env() {
    return this.envState;
  }

  get size() {
    return this.templates.size;
  }

  registerTemplate(templateId, options = {}) {
    assertValidId(templateId, 'registerTemplate', 'templateId');
    const opts = options || {};
    const mediaQueries = normalizeQueryList([
      ...collectFeatureQueries(opts),
      ...normalizeQueryList(strictGet(opts, 'mediaQueries', 'registerTemplate') !== undefined
        ? strictGet(opts, 'mediaQueries', 'registerTemplate')
        : strictGet(opts, 'media', 'registerTemplate')),
    ]);
    const usesRootPx = Boolean(strictGet(opts, 'usesRootPx', 'registerTemplate')
      ?? strictGet(opts, 'dependsOnRootPx', 'registerTemplate') ?? false);
    const usesDpr = Boolean(strictGet(opts, 'usesDpr', 'registerTemplate')
      ?? strictGet(opts, 'dependsOnDpr', 'registerTemplate') ?? false);
    const usesSafeAreaRaw = strictGet(opts, 'usesSafeArea', 'registerTemplate');
    const usesSafeArea = usesSafeAreaRaw !== undefined ? Boolean(usesSafeAreaRaw)
      : strictGet(opts, 'dependsOnSafeArea', 'registerTemplate') !== undefined
        ? Boolean(strictGet(opts, 'dependsOnSafeArea', 'registerTemplate'))
        : null;
    const safeAreaLayoutMask = (() => {
      let mask = 0;
      const candidates = [
        strictGet(opts, 'safeAreaValues', 'registerTemplate'),
        strictGet(opts, 'envValues', 'registerTemplate'),
        strictGet(opts, 'values', 'registerTemplate'),
        strictGet(opts, 'declarations', 'registerTemplate'),
        strictGet(opts, 'style', 'registerTemplate'),
        strictGet(opts, 'styles', 'registerTemplate'),
      ];
      for (const candidate of candidates) {
        let isCandidate = false;
        try {
          isCandidate = Boolean(candidate && typeof candidate === 'object' && !Array.isArray(candidate));
        } catch {
          isCandidate = false;
        }
        if (isCandidate) {
          mask |= safeAreaMaskFromValues(candidate);
        }
      }
      for (const text of [strictGet(opts, 'cssText', 'registerTemplate'), strictGet(opts, 'css', 'registerTemplate')]) {
        if (typeof text === 'string') {
          for (const edge of SAFE_AREA_EDGES) {
            if (SAFE_AREA_VALUE_PATTERNS[edge].test(text)) mask |= SAFE_AREA_EDGE_BITS[edge];
          }
        }
      }
      if (usesSafeArea === true) mask |= SAFE_AREA_MASK;
      if (strictGet(opts, 'usesSafeAreaInsetTop', 'registerTemplate') === true || strictGet(opts, 'dependsOnSafeAreaInsetTop', 'registerTemplate') === true) mask |= ENV_SAFE_AREA_INSET_TOP;
      if (strictGet(opts, 'usesSafeAreaInsetRight', 'registerTemplate') === true || strictGet(opts, 'dependsOnSafeAreaInsetRight', 'registerTemplate') === true) mask |= ENV_SAFE_AREA_INSET_RIGHT;
      if (strictGet(opts, 'usesSafeAreaInsetBottom', 'registerTemplate') === true || strictGet(opts, 'dependsOnSafeAreaInsetBottom', 'registerTemplate') === true) mask |= ENV_SAFE_AREA_INSET_BOTTOM;
      if (strictGet(opts, 'usesSafeAreaInsetLeft', 'registerTemplate') === true || strictGet(opts, 'dependsOnSafeAreaInsetLeft', 'registerTemplate') === true) mask |= ENV_SAFE_AREA_INSET_LEFT;
      return mask;
    })();

    const declarationLayoutMask = (() => {
      const strings = [];
      for (const candidate of [
        strictGet(opts, 'declarations', 'registerTemplate'),
        strictGet(opts, 'style', 'registerTemplate'),
        strictGet(opts, 'styles', 'registerTemplate'),
        strictGet(opts, 'safeAreaValues', 'registerTemplate'),
        strictGet(opts, 'envValues', 'registerTemplate'),
        strictGet(opts, 'values', 'registerTemplate'),
      ]) {
        collectDeclarationStrings(candidate, strings);
      }
      for (const text of [strictGet(opts, 'cssText', 'registerTemplate'), strictGet(opts, 'css', 'registerTemplate')]) {
        if (typeof text === 'string') strings.push(text);
      }
      return layoutMaskFromDeclarationStrings(strings);
    })();

    const extraMask = (() => {
      let mask = 0;
      const envMaskRaw = strictGet(opts, 'envMask', 'registerTemplate');
      if (envMaskRaw !== undefined) mask |= coerceEnvMaskValue(envMaskRaw);
      if (strictGet(opts, 'usesWidth', 'registerTemplate') === true || strictGet(opts, 'dependsOnWidth', 'registerTemplate') === true) mask |= ENV_W;
      if (strictGet(opts, 'usesHeight', 'registerTemplate') === true || strictGet(opts, 'dependsOnHeight', 'registerTemplate') === true) mask |= ENV_H;
      if (strictGet(opts, 'usesViewport', 'registerTemplate') === true || strictGet(opts, 'dependsOnViewport', 'registerTemplate') === true) mask |= (ENV_W | ENV_H);
      if (strictGet(opts, 'usesHover', 'registerTemplate') === true || strictGet(opts, 'dependsOnHover', 'registerTemplate') === true) mask |= ENV_HOVER;
      if (strictGet(opts, 'usesPointer', 'registerTemplate') === true || strictGet(opts, 'dependsOnPointer', 'registerTemplate') === true) mask |= ENV_POINTER;
      if (strictGet(opts, 'usesAspectRatio', 'registerTemplate') === true || strictGet(opts, 'dependsOnAspectRatio', 'registerTemplate') === true) mask |= ENV_ASPECT;
      if (strictGet(opts, 'usesOrientation', 'registerTemplate') === true || strictGet(opts, 'dependsOnOrientation', 'registerTemplate') === true) mask |= ENV_ORIENTATION;
      mask |= declarationLayoutMask;
      return mask;
    })();

    const existing = this.templates.get(templateId);
    if (existing
      && existing.usesRootPx === usesRootPx
      && existing.usesDpr === usesDpr
      && existing._extraMask === extraMask
      && existing._safeAreaLayoutMask === safeAreaLayoutMask
      && existing.mediaQueries.length === mediaQueries.length
      && existing.mediaQueries.every((q, i) => q === mediaQueries[i])) {
      const stamp = snapshotIdentity(this.envState);
      if (hasFreshTrackedMatches(existing, stamp)) return existing.record;
      existing.record = makePublicRecord(existing, this.envState, stamp);
      return existing.record;
    }

    const compiledQueries = mediaQueries.map((q) => compileMediaQuery(q));
    const entry = buildCompiledEntry(templateId, mediaQueries, usesRootPx, usesDpr, compiledQueries, safeAreaLayoutMask);
    entry._safeAreaLayoutMask = safeAreaLayoutMask;
    entry._extraMask = extraMask;
    if (extraMask) {
      entry.envMask |= extraMask;
      entry.layoutEnvMask |= extraMask;
    }
    if (extraMask & ENV_W) entry.dependencies = [...new Set([...entry.dependencies, 'width'])];
    if (extraMask & ENV_H) entry.dependencies = [...new Set([...entry.dependencies, 'height'])];
    if (extraMask & ENV_DPR) entry.dependencies = [...new Set([...entry.dependencies, 'dpr'])];
    if (extraMask & ENV_ROOT_PX) entry.dependencies = [...new Set([...entry.dependencies, 'rootPx'])];
    if (extraMask & ENV_HOVER) entry.dependencies = [...new Set([...entry.dependencies, 'hover'])];
    if (extraMask & ENV_POINTER) entry.dependencies = [...new Set([...entry.dependencies, 'pointer'])];
    if (extraMask & ENV_ASPECT) entry.dependencies = [...new Set([...entry.dependencies, 'aspect-ratio'])];
    if (extraMask & ENV_ORIENTATION) entry.dependencies = [...new Set([...entry.dependencies, 'orientation'])];
    if (extraMask & ENV_SAFE_AREA_INSET_TOP) entry.dependencies = [...new Set([...entry.dependencies, 'safe-area-inset-top'])];
    if (extraMask & ENV_SAFE_AREA_INSET_RIGHT) entry.dependencies = [...new Set([...entry.dependencies, 'safe-area-inset-right'])];
    if (extraMask & ENV_SAFE_AREA_INSET_BOTTOM) entry.dependencies = [...new Set([...entry.dependencies, 'safe-area-inset-bottom'])];
    if (extraMask & ENV_SAFE_AREA_INSET_LEFT) entry.dependencies = [...new Set([...entry.dependencies, 'safe-area-inset-left'])];

    const record = makePublicRecord(entry, this.envState);
    entry.record = record;
    if (existing) this._unindexEntry(existing);
    this.templates.set(templateId, entry);
    this._indexEntry(entry);
    this._syncInstancesWithTemplate(templateId);
    return record;
  }

  unregisterTemplate(templateId) {
    const entry = this.templates.get(templateId);
    if (entry) this._unindexEntry(entry);
    const had = this.templates.delete(templateId);
    const set = this._templateInstances.get(templateId);
    if (set) {
      for (const id of set) this.instances.delete(id);
      this._templateInstances.delete(templateId);
    }
    return had;
  }

  hasTemplate(templateId) {
    return this.templates.has(templateId);
  }

  getTemplate(templateId) {
    const entry = this.templates.get(templateId);
    return entry ? makePublicRecord(entry, this.envState) : undefined;
  }

  getTemplateIds() {
    return Array.from(this.templates.keys());
  }

  registerInstance(instanceOrSpec, maybeOptions = {}) {
    const isObjectSpec = instanceOrSpec !== null
      && (typeof instanceOrSpec === 'object' || typeof instanceOrSpec === 'function');
    let spec;
    if (isObjectSpec) {
      spec = instanceOrSpec;
    } else {
      const merged = Object.create(null);
      const base = maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {};
      for (const [key, value] of strictEntries(base, 'registerInstance')) {
        merged[key] = value;
      }
      merged.instanceId = instanceOrSpec;
      spec = merged;
    }
    const instanceId = strictGet(spec, 'instanceId', 'registerInstance')
      ?? strictGet(spec, 'id', 'registerInstance')
      ?? strictGet(spec, 'handle', 'registerInstance');
    assertValidId(instanceId, 'registerInstance', 'instanceId');
    const templateId = strictGet(spec, 'templateId', 'registerInstance');
    if (!this.templates.has(templateId)) {
      throw new Error(`registerInstance: unknown templateId ${safeDescribe(templateId)}`);
    }
    const deps = describeInstanceDeps(spec);
    const target = strictGet(spec, 'target', 'registerInstance') ?? instanceId;
    const previous = this.instances.get(instanceId);
    if (previous && previous.templateId !== templateId) {
      this._removeInstanceFromTemplateIndex(previous);
    }
    const info = {
      instanceId,
      templateId,
      target,
      dependsOnViewport: deps.dependsOnViewport,
      dims: deps.dims,
      allViewport: deps.allViewport,
    };
    this.instances.set(instanceId, info);
    let set = this._templateInstances.get(templateId);
    if (!set) {
      set = new Set();
      this._templateInstances.set(templateId, set);
    }
    set.add(instanceId);
    this._applyInstanceDependenciesToScheduler(info);
    return { instanceId, templateId };
  }

  unregisterInstance(instanceId) {
    const info = this.instances.get(instanceId);
    if (!info) return false;
    this.instances.delete(instanceId);
    this._removeInstanceFromTemplateIndex(info);
    return true;
  }

  getInstancesForTemplate(templateId) {
    const set = this._templateInstances.get(templateId);
    return set ? Array.from(set) : [];
  }

  _syncInstancesWithTemplate(templateId) {
    for (const info of this.instances.values()) {
      if (info.templateId === templateId) this._applyInstanceDependenciesToScheduler(info);
    }
  }

  _applyInstanceDependenciesToScheduler(info) {
    const scheduler = this.scheduler;
    if (!scheduler) return;
    let records;
    let getFn;
    try {
      records = scheduler.records;
      getFn = records && records.get;
    } catch {
      return;
    }
    if (!records || typeof getFn !== 'function') return;
    let record;
    try {
      record = records.get(info.instanceId);
    } catch {
      return;
    }
    if (!record) return;
    const entry = this.templates.get(info.templateId);
    if (!entry) return;
    try {
      record.dependsOnRootPx = entry.usesRootPx || (entry.envMask & ENV_ROOT_PX) !== 0;
      if (record.dependsOnRootPx) record.rootPx = this.envState.rootPx;
      if (info.dependsOnViewport !== undefined) {
        record.dependsOnViewport = info.dependsOnViewport;
      } else {
        record.dependsOnViewport = (entry.envMask & VP_GEOM_MASK) !== 0;
      }
    } catch {
      return;
    }
  }

  _computeChangedBits(prev, next) {
    let bits = 0;
    if (prev.width !== next.width) bits |= ENV_W;
    if (prev.height !== next.height) bits |= ENV_H;
    if (prev.dpr !== next.dpr) bits |= ENV_DPR;
    if (prev.rootPx !== next.rootPx) bits |= ENV_ROOT_PX;
    if (prev.hover !== next.hover || prev.anyHover !== next.anyHover) bits |= ENV_HOVER;
    if (prev.pointer !== next.pointer || prev.anyPointer !== next.anyPointer) bits |= ENV_POINTER;
    if (prev.prefersReducedMotion !== next.prefersReducedMotion) bits |= ENV_REDUCED_MOTION;
    if (prev.orientation !== next.orientation) bits |= ENV_ORIENTATION;
    if (Math.abs(prev.aspectRatio - next.aspectRatio) > 1e-12) bits |= ENV_ASPECT;
    if (prev.colorGamut !== next.colorGamut) bits |= ENV_COLOR_GAMUT;
    if (prev.colorScheme !== next.colorScheme) bits |= ENV_COLOR_SCHEME;
    const prevInsets = prev.safeAreaInsets || {};
    const nextInsets = next.safeAreaInsets || {};
    if (prevInsets.top !== nextInsets.top) bits |= ENV_SAFE_AREA_INSET_TOP;
    if (prevInsets.right !== nextInsets.right) bits |= ENV_SAFE_AREA_INSET_RIGHT;
    if (prevInsets.bottom !== nextInsets.bottom) bits |= ENV_SAFE_AREA_INSET_BOTTOM;
    if (prevInsets.left !== nextInsets.left) bits |= ENV_SAFE_AREA_INSET_LEFT;
    return bits;
  }

  _applyPartialToEnv(partial) {
    const env = this.envState;
    if (!partial || typeof partial !== 'object') return;

    const vpPatch = Object.create(null);
    const viewportNested = strictGet(partial, 'viewport', 'applyEnvChange');
    if (viewportNested && typeof viewportNested === 'object') {
      for (const [key, value] of strictEntries(viewportNested, 'applyEnvChange')) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        if (value !== undefined) vpPatch[key] = value;
      }
    }
    for (const key of VP_PATCH_KEYS) {
      const value = strictGet(partial, key, 'applyEnvChange');
      if (value !== undefined) vpPatch[key] = value;
    }
    // Fold the inset patch into the same setViewport call as the geometry:
    // a `safeArea`-keyed rect must derive against the PATCHED window size,
    // and bare rect edges must never reach the normalizer unwrapped (a bare
    // {top,right,bottom,left} map is read as inset distances). Precedence:
    // top-level keys win over viewport-nested keys, safeAreaInsets wins over
    // the safeArea rect form.
    if (viewportNested && typeof viewportNested === 'object') {
      const nestedSafeArea = strictGet(viewportNested, 'safeArea', 'applyEnvChange');
      const nestedSafeAreaKebab = strictGet(viewportNested, 'safe-area', 'applyEnvChange');
      if (nestedSafeArea !== undefined || nestedSafeAreaKebab !== undefined) {
        vpPatch.safeArea = nestedSafeArea ?? nestedSafeAreaKebab;
      }
      const nestedInsets = strictGet(viewportNested, 'safeAreaInsets', 'applyEnvChange');
      if (nestedInsets !== undefined) {
        delete vpPatch.safeArea;
        vpPatch.safeAreaInsets = nestedInsets;
      }
    }
    const topSafeArea = strictGet(partial, 'safeArea', 'applyEnvChange');
    const topSafeAreaKebab = strictGet(partial, 'safe-area', 'applyEnvChange');
    if (topSafeArea !== undefined || topSafeAreaKebab !== undefined) {
      delete vpPatch.safeAreaInsets;
      vpPatch.safeArea = topSafeArea ?? topSafeAreaKebab;
    }
    const topInsets = strictGet(partial, 'safeAreaInsets', 'applyEnvChange');
    if (topInsets !== undefined) {
      delete vpPatch.safeArea;
      vpPatch.safeAreaInsets = topInsets;
    }
    if (Object.keys(vpPatch).length > 0) env.setViewport(vpPatch);

    const featureNameRaw = strictGet(partial, 'feature', 'applyEnvChange');
    const nameRaw = strictGet(partial, 'name', 'applyEnvChange');
    if (featureNameRaw !== undefined || nameRaw !== undefined) {
      const fname = featureNameRaw !== undefined ? featureNameRaw : nameRaw;
      const value = strictGet(partial, 'value', 'applyEnvChange');
      if (value !== undefined) env.setFeature(fname, value);
    }
    const featuresMap = strictGet(partial, 'features', 'applyEnvChange');
    if (featuresMap && typeof featuresMap === 'object') {
      for (const [key, value] of strictEntries(featuresMap, 'applyEnvChange')) {
        if (value !== undefined) env.setFeature(key, value);
      }
    }

    const handled = HANDLED_PATCH_KEYS;
    let entries;
    try {
      entries = Object.entries(partial);
    } catch {
      throw new TypeError('applyEnvChange: unable to read patch');
    }
    for (const [key, value] of entries) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (handled.has(key) || value === undefined) continue;
      env.setFeature(key, value);
    }
  }

  setViewport(patch = {}) {
    return this.applyEnvChange(patch);
  }

  setRootPx(px) {
    if (typeof px !== 'number' || !Number.isFinite(px)) {
      throw new TypeError('setRootPx: expected finite number');
    }
    return this.applyEnvChange({ rootPx: px });
  }

  setFeature(name, value) {
    return this.applyEnvChange({ feature: name, value });
  }

  setSafeAreaInsets(input) {
    return this.applyEnvChange({ safeAreaInsets: input });
  }

  setSafeAreaInset(edgeOrName, value) {
    return this.applyEnvChange({ feature: edgeOrName, value });
  }

  applyEnvChange(nextEnvPartial = {}, options = {}) {
    if (nextEnvPartial !== undefined && nextEnvPartial !== null
      && typeof nextEnvPartial !== 'object' && typeof nextEnvPartial !== 'function') {
      throw new TypeError('applyEnvChange: expected an object patch');
    }
    const opts = options && typeof options === 'object' ? options : {};
    const prevSnapshot = this.envState.snapshot();
    const envCapture = typeof this.envState._captureState === 'function'
      ? this.envState._captureState()
      : null;

    try {
      this._applyPartialToEnv(nextEnvPartial);
    } catch (error) {
      if (envCapture && typeof this.envState._restoreState === 'function') {
        this.envState._restoreState(envCapture);
      }
      if (error instanceof TypeError || error instanceof RangeError) throw error;
      throw new TypeError('applyEnvChange: invalid patch');
    }
    const nextSnapshot = this.envState.snapshot();
    const changedEnvBits = this._computeChangedBits(prevSnapshot, nextSnapshot);
    this._stats.lastChangedBits = changedEnvBits;

    const candidateIds = this._candidatesForBits(changedEnvBits);
    const affectedTemplateIds = [];
    const mediaFlips = [];
    let unaffectedCount = 0;
    const affectedSet = new Set();
    const prepared = [];
    const itemByTemplate = new Map();

    for (const entry of this.templates.values()) {
      const isCandidate = candidateIds.has(entry.templateId);
      const item = { entry, affected: false, templateFlips: [], maskHit: false, layoutHit: false };
      prepared.push(item);
      itemByTemplate.set(entry.templateId, item);
      if (!isCandidate) {
        unaffectedCount += 1;
        continue;
      }
      const prevMatches = hasFreshTrackedMatches(entry, prevSnapshot)
        ? entry.currentMatches
        : entry.compiledQueries.map((c) => Boolean(c.evaluate(prevSnapshot)));
      const nextMatches = entry.compiledQueries.map((c) => {
        this._stats.evaluateCalls += 1;
        return Boolean(c.evaluate(this.envState));
      });
      this._stats.flipChecks += nextMatches.length;
      const templateFlips = [];
      for (let i = 0; i < entry.compiledQueries.length; i += 1) {
        const from = prevMatches[i];
        const to = nextMatches[i];
        if (from !== to) {
          const flip = { templateId: entry.templateId, query: entry.mediaQueries[i], from, to };
          mediaFlips.push(flip);
          templateFlips.push(flip);
        }
      }
      entry.currentMatches = nextMatches;
      entry.currentMatchesSnapshot = nextSnapshot;
      if (entry.record) {
        for (let i = 0; i < entry.record.matchMedia.length; i += 1) {
          entry.record.matchMedia[i].matches = nextMatches[i];
        }
        if (Array.isArray(entry.record.mediaQueryMatches)
          && entry.record.mediaQueryMatches.length === nextMatches.length) {
          for (let i = 0; i < nextMatches.length; i += 1) {
            entry.record.mediaQueryMatches[i] = nextMatches[i];
          }
        }
      }
      const maskHit = (changedEnvBits & entry.envMask) !== 0;
      const layoutHit = (changedEnvBits & entry.layoutEnvMask) !== 0;
      const affected = templateFlips.length > 0 || layoutHit;
      if (affected) {
        affectedTemplateIds.push(entry.templateId);
        affectedSet.add(entry.templateId);
      } else {
        unaffectedCount += 1;
      }
      item.affected = affected;
      item.maskHit = maskHit;
      item.layoutHit = layoutHit;
      item.templateFlips = templateFlips;
    }
    this._stats.affectedCount = affectedTemplateIds.length;

    const templateActions = [];
    for (const item of prepared) {
      templateActions.push(this._makeTemplateAction(item.entry, item.affected, item.templateFlips, changedEnvBits, nextSnapshot, prevSnapshot));
    }

    const instanceActions = [];
    for (const info of this.instances.values()) {
      const tplItem = itemByTemplate.get(info.templateId);
      const tplAction = tplItem
        ? this._makeTemplateAction(tplItem.entry, tplItem.affected, tplItem.templateFlips, changedEnvBits, nextSnapshot, prevSnapshot, info)
        : { instanceIdOrTemplateId: info.instanceId, action: 'keep-g0', reason: 'env-unchanged' };
      instanceActions.push(tplAction);
    }

    const templateIdsWithInstances = new Set();
    for (const info of this.instances.values()) templateIdsWithInstances.add(info.templateId);
    const actions = this.instances.size > 0
      ? instanceActions.concat(templateActions.filter((a) => !templateIdsWithInstances.has(a.templateId)))
      : templateActions;

    const schedulerResult = this._forwardToScheduler(prevSnapshot, nextSnapshot, changedEnvBits, affectedSet, opts, prepared);

    const result = {
      changedEnvBits,
      changedMask: changedEnvBits,
      affectedTemplateIds,
      unaffectedCount,
      mediaFlips,
      actions,
    };
    Object.defineProperties(result, {
      templateActions: { value: templateActions, enumerable: false },
      instanceActions: { value: instanceActions, enumerable: false },
    });
    if (schedulerResult !== undefined) result.schedulerResult = schedulerResult;

    this.lastResult = result;
    if (changedEnvBits !== 0 && this.onEnvChange) {
      try {
        this.onEnvChange(result, this.envState);
      } catch (callbackError) {
        throw new TypeError('applyEnvChange: onEnvChange callback threw', { cause: callbackError });
      }
    }
    return result;
  }

  _instanceAxisHit(entry, info, changedEnvBits) {
    if (!info) return true;
    if ((changedEnvBits & SAFE_AREA_MASK & entry.envMask) !== 0) return true;
    if ((changedEnvBits & NON_AXIS_MASK & entry.envMask) !== 0) return true;
    if (info.dependsOnViewport === false) return false;
    if (Array.isArray(info.dims) && info.dims.length > 0) {
      if (info.dims.includes('width') && (changedEnvBits & ENV_W)) return true;
      if (info.dims.includes('height') && (changedEnvBits & ENV_H)) return true;
      return false;
    }
    if (info.allViewport) return true;
    return (changedEnvBits & VP_AXIS_MASK) !== 0;
  }

  _makeTemplateAction(entry, affected, templateFlips, changedEnvBits, nextSnapshot, prevSnapshot, info = null) {
    const targetId = info ? info.instanceId : entry.templateId;
    const base = {
      instanceIdOrTemplateId: targetId,
      templateId: entry.templateId,
    };
    if (info) base.instanceId = info.instanceId;

    if (!this._instanceAxisHit(entry, info, changedEnvBits)) {
      return {
        ...base,
        action: 'keep-g0',
        reason: `instance-opted-out: instance axes do not intersect changedEnvBits=${changedEnvBits}`,
      };
    }

    if (templateFlips.length > 0) {
      const first = templateFlips[0];
      return {
        ...base,
        action: 'media-flip',
        reason: `media-query-flipped: ${first.query} (${first.from} -> ${first.to}); envBits=${changedEnvBits}`,
      };
    }
    if (affected) {
      const rootHit = (changedEnvBits & ENV_ROOT_PX) !== 0 && (entry.envMask & ENV_ROOT_PX) !== 0;
      const labels = [];
      if ((changedEnvBits & entry.envMask & ENV_W) !== 0) labels.push('ENV_W(width)');
      if ((changedEnvBits & entry.envMask & ENV_H) !== 0) labels.push('ENV_H(height)');
      if ((changedEnvBits & entry.envMask & ENV_DPR) !== 0) labels.push('ENV_DPR');
      if (rootHit) labels.push('ENV_ROOT_PX(rootPx)');
      if ((changedEnvBits & entry.envMask & SAFE_AREA_MASK) !== 0) {
        for (const edge of ['top', 'right', 'bottom', 'left']) {
          if ((changedEnvBits & entry.envMask & SAFE_AREA_EDGE_BITS[edge]) !== 0) labels.push(`safe-area-inset-${edge}`);
        }
      }
      if ((changedEnvBits & entry.envMask & ~(ENV_W | ENV_H | ENV_DPR | ENV_ROOT_PX | SAFE_AREA_MASK)) !== 0) labels.push(`envBits(${changedEnvBits & entry.envMask})`);
      const reasonPrefix = rootHit ? 'rootPx-dependency-changed' : 'env-dependency-changed';
      return {
        ...base,
        action: 'relayout',
        reason: `${reasonPrefix}: ${labels.join(', ') || `mask ${entry.envMask}`} (media query unchanged)`,
      };
    }
    const maskHit = (changedEnvBits & entry.envMask) !== 0;
    let keepReason;
    if (changedEnvBits === 0) {
      keepReason = 'env-unchanged: no env bits changed';
    } else if (!maskHit) {
      keepReason = `env-bits-not-depended: changedEnvBits=${changedEnvBits} & envMask=${entry.envMask} = 0`;
    } else {
      keepReason = `media-matches-unchanged: changedEnvBits & envMask=${changedEnvBits & entry.envMask} hit but all media query matches identical`;
    }
    return {
      ...base,
      action: 'keep-g0',
      reason: keepReason,
    };
  }

  _forwardToScheduler(prevEnv, nextEnv, changedEnvBits, affectedSet, opts, prepared = null) {
    const scheduler = this.scheduler;
    if (!scheduler) return undefined;

    const insetChanged = (changedEnvBits & SAFE_AREA_MASK) !== 0;

    let hasSetViewport = false;
    try {
      hasSetViewport = typeof scheduler.setViewport === 'function';
    } catch {
      hasSetViewport = false;
    }
    const schedulerEnvChanged = prevEnv.width !== nextEnv.width
      || prevEnv.height !== nextEnv.height
      || prevEnv.dpr !== nextEnv.dpr
      || prevEnv.rootPx !== nextEnv.rootPx
      || insetChanged;

    if (hasSetViewport && schedulerEnvChanged) {
      const managed = [];
      let records = null;
      let entriesFn = null;
      try {
        records = scheduler.records;
        entriesFn = records && records.entries;
      } catch {
        records = null;
        entriesFn = null;
      }
      if (records && typeof entriesFn === 'function') {
        let entries;
        try {
          entries = Array.from(records.entries());
        } catch {
          entries = [];
        }
        for (const pair of entries) {
          const id = Array.isArray(pair) ? pair[0] : undefined;
          const record = Array.isArray(pair) ? pair[1] : undefined;
          if (!record || safeGet(record, 'templateId') === undefined) continue;
          const entry = this.templates.get(safeGet(record, 'templateId'));
          if (!entry) continue;
          managed.push({
            record,
            dependsOnViewport: safeGet(record, 'dependsOnViewport'),
            dependsOnRootPx: safeGet(record, 'dependsOnRootPx'),
            viewportDependencies: safeGet(record, 'viewportDependencies'),
            cbFollowsViewport: safeGet(record, 'cbFollowsViewport'),
          });
          let isAffected = affectedSet.has(entry.templateId);
          if (isAffected) {
            const info = this.instances.get(id);
            if (info && !this._instanceAxisHit(entry, info, changedEnvBits)) {
              isAffected = false;
            }
          }
          const savedViewportDeps = safeGet(record, 'viewportDependencies');
          let followsCb = false;
          try {
            followsCb = safeGet(record, 'cbFollowsViewport') === true
              || (savedViewportDeps != null
                && typeof safeGet(savedViewportDeps, 'has') === 'function'
                && (savedViewportDeps.has('cbW') || savedViewportDeps.has('cbH')));
          } catch {
            followsCb = false;
          }
          try {
            record.dependsOnViewport = isAffected;
            record.dependsOnRootPx = isAffected && (entry.envMask & ENV_ROOT_PX) !== 0;
            record.cbFollowsViewport = followsCb ? true : false;
            record.viewportDependencies = followsCb ? savedViewportDeps : null;
          } catch {
            // Read-only record: skip mutation, keep the saved snapshot restore best-effort.
          }
          void id;
        }
      }

      let schedulerResult;
      try {
        let schedulerOptions = null;
        try {
          schedulerOptions = safeGet(opts, 'schedulerOptions');
        } catch {
          schedulerOptions = null;
        }
        const vpOptions = Object.assign(
          Object.create(null),
          { dpr: nextEnv.dpr, invalidateAll: false },
          schedulerOptions && typeof schedulerOptions === 'object' ? schedulerOptions : {},
        );
        let setViewportFn;
        try {
          setViewportFn = scheduler.setViewport;
        } catch {
          setViewportFn = null;
        }
        if (typeof setViewportFn !== 'function') throw new TypeError('applyEnvChange: scheduler setViewport unavailable');
        schedulerResult = setViewportFn.call(scheduler, nextEnv.width, nextEnv.height, nextEnv.rootPx, vpOptions);
      } finally {
        for (const saved of managed) {
          try { saved.record.dependsOnViewport = saved.dependsOnViewport; } catch { /* best-effort restore */ }
          try { saved.record.dependsOnRootPx = saved.dependsOnRootPx; } catch { /* best-effort restore */ }
          try { saved.record.viewportDependencies = saved.viewportDependencies; } catch { /* best-effort restore */ }
          try { saved.record.cbFollowsViewport = saved.cbFollowsViewport; } catch { /* best-effort restore */ }
        }
      }

      // Safe-area-only changes: the scheduler's setViewport early-returns
      // `changed:false` because width/height/dpr/rootPx are unchanged, so
      // no record was dirtied. Safe-area-dependent records must still be
      // marked dirty explicitly (same dirty semantics as a layout change).
      if (insetChanged && affectedSet.size > 0) {
        let markDirty = null;
        try {
          const markDirtyFn = scheduler.markDirty;
          if (typeof markDirtyFn === 'function') {
            markDirty = (instanceId) => markDirtyFn.call(scheduler, instanceId, 'layout');
          }
        } catch {
          markDirty = null;
        }
        for (const info of this.instances.values()) {
          if (!affectedSet.has(info.templateId)) continue;
          const entry = this.templates.get(info.templateId);
          if (!entry || !this._instanceAxisHit(entry, info, changedEnvBits)) continue;
          if (markDirty) {
            try { markDirty(info.instanceId); } catch { /* unknown instance: skip */ }
          } else {
            let invalidateFn = null;
            try {
              invalidateFn = scheduler.invalidateG0;
            } catch {
              invalidateFn = null;
            }
            if (typeof invalidateFn === 'function') {
              let record = null;
              try {
                const getInstanceFn = scheduler.getInstance;
                record = typeof getInstanceFn === 'function'
                  ? getInstanceFn.call(scheduler, info.instanceId)
                  : scheduler.records?.get(info.instanceId);
              } catch {
                record = null;
              }
              if (record) {
                try { invalidateFn.call(scheduler, safeGet(record, 'instanceId') ?? record); } catch { /* skip */ }
              }
            }
          }
        }
      }

      return schedulerResult;
    }

    let hasInvalidate = false;
    try {
      hasInvalidate = typeof scheduler.invalidateG0 === 'function';
    } catch {
      hasInvalidate = false;
    }
    if (schedulerEnvChanged && hasInvalidate) {
      for (const info of this.instances.values()) {
        if (!affectedSet.has(info.templateId)) continue;
        const entry = this.templates.get(info.templateId);
        if (!entry || !this._instanceAxisHit(entry, info, changedEnvBits)) continue;
        let record = null;
        try {
          const getInstanceFn = scheduler.getInstance;
          record = typeof getInstanceFn === 'function'
            ? getInstanceFn.call(scheduler, info.instanceId)
            : scheduler.records?.get(info.instanceId);
        } catch {
          record = null;
        }
        if (record && safeGet(record, 'g0')) {
          try {
            const invalidateFn = scheduler.invalidateG0;
            if (typeof invalidateFn === 'function') invalidateFn.call(scheduler, record);
          } catch { /* skip */ }
        }
      }
      return { changed: true, mode: 'invalidateG0' };
    }

    return undefined;
  }

  bindLayoutScheduler(scheduler, options = {}) {
    let hasSetViewport = false;
    let hasInvalidate = false;
    try {
      hasSetViewport = Boolean(scheduler && typeof scheduler.setViewport === 'function');
      hasInvalidate = Boolean(scheduler && typeof scheduler.invalidateG0 === 'function');
    } catch {
      throw new TypeError('bindLayoutScheduler: scheduler must provide setViewport or invalidateG0');
    }
    if (!scheduler || (!hasSetViewport && !hasInvalidate)) {
      throw new TypeError('bindLayoutScheduler: scheduler must provide setViewport or invalidateG0');
    }
    const opts = options && typeof options === 'object' ? options : {};
    const syncFromScheduler = safeGet(opts, 'syncFromScheduler');
    let shouldSync = false;
    let syncPatch = null;
    if (syncFromScheduler !== false) {
      try {
        const viewport = scheduler.viewport;
        if (viewport && viewport.initialized) {
          shouldSync = true;
          syncPatch = {
            width: viewport.width,
            height: viewport.height,
            dpr: viewport.dpr,
            rootPx: viewport.rootPx,
          };
        }
      } catch {
        shouldSync = false;
        syncPatch = null;
      }
    }
    // Bind is atomic w.r.t. the scheduler/binding pair: the scheduler is
    // assigned before the sync so sync forwarding reaches it, and any
    // failure below restores the previous pair before rethrowing. (The
    // sync's env commit itself follows applyEnvChange semantics.)
    const previousScheduler = this.scheduler;
    const previousBinding = this.schedulerBinding;
    this.scheduler = scheduler;
    try {
      for (const info of this.instances.values()) {
        this._applyInstanceDependenciesToScheduler(info);
      }
      if (shouldSync && syncPatch) {
        this.applyEnvChange(syncPatch, { schedulerOptions: { invalidateAll: false } });
      }

      const binding = {
        scheduler,
        registry: this,
        applyEnvChange: (partial, callOpts) => this.applyEnvChange(partial, callOpts),
        setViewport: (w, h, rootPx, callOpts) => {
          if (w !== null && (typeof w === 'object' || typeof w === 'function')) return this.applyEnvChange(w, h || {});
          if (typeof w === 'symbol' || typeof w === 'bigint') {
            throw new TypeError('applyEnvChange: expected an object patch');
          }
          const partial = { width: w, height: h };
          if (rootPx !== undefined) partial.rootPx = rootPx;
          return this.applyEnvChange(partial, callOpts || {});
        },
        setRootPx: (px) => this.setRootPx(px),
        getActions: () => (this.lastResult ? this.lastResult.actions.slice() : []),
        suggestActions: () => (this.lastResult ? this.lastResult.actions.slice() : []),
        unbind: () => {
          if (this.scheduler === scheduler) this.scheduler = null;
          if (this.schedulerBinding === binding) this.schedulerBinding = null;
        },
      };
      this.schedulerBinding = binding;
      return binding;
    } catch (error) {
      this.scheduler = previousScheduler;
      this.schedulerBinding = previousBinding;
      throw error;
    }
  }

  getActions() {
    return this.lastResult ? this.lastResult.actions.slice() : [];
  }

  suggestActions() {
    return this.getActions();
  }
}

export { EnvDependencyRegistry as DependencyTracker, createEnvState };
export default EnvDependencyRegistry;
