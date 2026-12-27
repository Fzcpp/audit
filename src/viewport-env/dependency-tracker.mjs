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

function normalizeQueryList(mediaQueries) {
  if (mediaQueries === null || mediaQueries === undefined) return [];
  const source = typeof mediaQueries === 'string' ? [mediaQueries] : Array.from(mediaQueries);
  const out = [];
  const seen = new Set();
  for (const item of source) {
    if (item === null || item === undefined) continue;
    const text = typeof item === 'string'
      ? item
      : String(item.query ?? item.media ?? item.condition ?? '');
    const trimmed = text.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function collectFeatureQueries(options) {
  const list = [];
  if (options.mediaQuery) list.push(options.mediaQuery);
  if (options.features && typeof options.features === 'object' && !Array.isArray(options.features)) {
    for (const [key, value] of Object.entries(options.features)) {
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
  if (envOrOptions && envOrOptions.__isEnvState) return envOrOptions;
  return createEnvState(envOrOptions || {});
}

const SAFE_AREA_VALUE_PATTERNS = Object.freeze({
  top: /safe[-_]?area[-_]?inset[-_]?top/i,
  right: /safe[-_]?area[-_]?inset[-_]?right/i,
  bottom: /safe[-_]?area[-_]?inset[-_]?bottom/i,
  left: /safe[-_]?area[-_]?inset[-_]?left/i,
});

function scanObjectForSafeArea(obj, mask) {
  if (!obj || typeof obj !== 'object') return mask;
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null || value === false) continue;
    if (value === true) {
      mask |= SAFE_AREA_MASK;
      continue;
    }
    if (value && typeof value === 'object') {
      for (const sub of Object.values(value)) {
        if (typeof sub === 'string') {
          for (const edge of SAFE_AREA_EDGES) {
            if (SAFE_AREA_VALUE_PATTERNS[edge].test(sub)) mask |= SAFE_AREA_EDGE_BITS[edge];
          }
        } else if (sub && typeof sub === 'object') {
          mask = scanObjectForSafeArea(sub, mask);
        }
      }
      continue;
    }
    const haystack = `${String(key)}\n${String(value)}`;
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

function collectDeclarationStrings(input, out) {
  if (input === null || input === undefined) return out;
  if (typeof input === 'string') { out.push(input); return out; }
  if (typeof input !== 'object') return out;
  if (Array.isArray(input)) {
    for (const item of input) collectDeclarationStrings(item, out);
    return out;
  }
  for (const value of Object.values(input)) {
    if (typeof value === 'string') out.push(value);
    else if (value && typeof value === 'object') collectDeclarationStrings(value, out);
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

function makePublicRecord(entry, envState) {
  const currentMatches = entry.compiledQueries.map((c) => Boolean(c.evaluate(envState)));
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
  let allViewport = spec.dependsOnViewport !== false;
  if (spec.dependsOnWidth === true || spec.dependsOnW === true) {
    dims = ['width'];
    allViewport = false;
  } else if (spec.dependsOnHeight === true || spec.dependsOnH === true) {
    dims = ['height'];
    allViewport = false;
  }
  const list = spec.viewportDependencies || spec.dims;
  if (Array.isArray(list) || list instanceof Set) {
    const arr = Array.from(list);
    dims = [];
    if (arr.includes('w') || arr.includes('width')) dims.push('width');
    if (arr.includes('h') || arr.includes('height')) dims.push('height');
    allViewport = arr.includes('viewport') || dims.length === 0;
  }
  return {
    dims,
    allViewport,
    dependsOnViewport: spec.dependsOnViewport !== undefined ? Boolean(spec.dependsOnViewport) : undefined,
  };
}

export class EnvDependencyRegistry {
  constructor(options = {}) {
    const opts = options || {};
    this.envState = normalizeEnvInput(opts.envState || opts.env || opts.initialEnv || opts);
    this.templates = new Map();
    this.instances = new Map();
    this._templateInstances = new Map();
    this.scheduler = null;
    this.schedulerBinding = null;
    this.onEnvChange = typeof opts.onEnvChange === 'function' ? opts.onEnvChange : null;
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
    if (templateId === undefined || templateId === null) {
      throw new TypeError('registerTemplate: templateId is required');
    }
    const opts = options || {};
    const mediaQueries = normalizeQueryList([
      ...collectFeatureQueries(opts),
      ...normalizeQueryList(opts.mediaQueries !== undefined ? opts.mediaQueries : opts.media),
    ]);
    const usesRootPx = Boolean(opts.usesRootPx ?? opts.dependsOnRootPx ?? false);
    const usesDpr = Boolean(opts.usesDpr ?? opts.dependsOnDpr ?? false);
    const usesSafeArea = opts.usesSafeArea !== undefined ? Boolean(opts.usesSafeArea)
      : opts.dependsOnSafeArea !== undefined ? Boolean(opts.dependsOnSafeArea)
      : null;
    const safeAreaLayoutMask = (() => {
      let mask = 0;
      const candidates = [
        opts.safeAreaValues,
        opts.envValues,
        opts.values,
        opts.declarations,
        opts.style,
        opts.styles,
      ];
      for (const candidate of candidates) {
        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
          mask |= safeAreaMaskFromValues(candidate);
        }
      }
      for (const text of [opts.cssText, opts.css]) {
        if (typeof text === 'string') {
          for (const edge of SAFE_AREA_EDGES) {
            if (SAFE_AREA_VALUE_PATTERNS[edge].test(text)) mask |= SAFE_AREA_EDGE_BITS[edge];
          }
        }
      }
      if (usesSafeArea === true) mask |= SAFE_AREA_MASK;
      if (opts.usesSafeAreaInsetTop === true || opts.dependsOnSafeAreaInsetTop === true) mask |= ENV_SAFE_AREA_INSET_TOP;
      if (opts.usesSafeAreaInsetRight === true || opts.dependsOnSafeAreaInsetRight === true) mask |= ENV_SAFE_AREA_INSET_RIGHT;
      if (opts.usesSafeAreaInsetBottom === true || opts.dependsOnSafeAreaInsetBottom === true) mask |= ENV_SAFE_AREA_INSET_BOTTOM;
      if (opts.usesSafeAreaInsetLeft === true || opts.dependsOnSafeAreaInsetLeft === true) mask |= ENV_SAFE_AREA_INSET_LEFT;
      return mask;
    })();

    const declarationLayoutMask = (() => {
      const strings = [];
      for (const candidate of [opts.declarations, opts.style, opts.styles, opts.safeAreaValues, opts.envValues, opts.values]) {
        collectDeclarationStrings(candidate, strings);
      }
      for (const text of [opts.cssText, opts.css]) {
        if (typeof text === 'string') strings.push(text);
      }
      return layoutMaskFromDeclarationStrings(strings);
    })();

    const extraMask = (() => {
      let mask = 0;
      if (opts.envMask !== undefined && Number.isFinite(Number(opts.envMask))) mask |= Number(opts.envMask);
      if (opts.usesWidth === true || opts.dependsOnWidth === true) mask |= ENV_W;
      if (opts.usesHeight === true || opts.dependsOnHeight === true) mask |= ENV_H;
      if (opts.usesViewport === true || opts.dependsOnViewport === true) mask |= (ENV_W | ENV_H);
      if (opts.usesHover === true || opts.dependsOnHover === true) mask |= ENV_HOVER;
      if (opts.usesPointer === true || opts.dependsOnPointer === true) mask |= ENV_POINTER;
      if (opts.usesAspectRatio === true || opts.dependsOnAspectRatio === true) mask |= ENV_ASPECT;
      if (opts.usesOrientation === true || opts.dependsOnOrientation === true) mask |= ENV_ORIENTATION;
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
    const spec = instanceOrSpec !== null && typeof instanceOrSpec === 'object'
      ? instanceOrSpec
      : Object.assign({}, maybeOptions, { instanceId: instanceOrSpec });
    const instanceId = spec.instanceId ?? spec.id ?? spec.handle;
    if (instanceId === undefined || instanceId === null) {
      throw new TypeError('registerInstance: instanceId is required');
    }
    const templateId = spec.templateId;
    if (!this.templates.has(templateId)) {
      throw new Error(`registerInstance: unknown templateId ${String(templateId)}`);
    }
    const deps = describeInstanceDeps(spec);
    const previous = this.instances.get(instanceId);
    if (previous && previous.templateId !== templateId) {
      this._removeInstanceFromTemplateIndex(previous);
    }
    const info = {
      instanceId,
      templateId,
      target: spec.target ?? instanceId,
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
    if (!scheduler || !scheduler.records || typeof scheduler.records.get !== 'function') return;
    const record = scheduler.records.get(info.instanceId);
    if (!record) return;
    const entry = this.templates.get(info.templateId);
    if (!entry) return;
    record.dependsOnRootPx = entry.usesRootPx || (entry.envMask & ENV_ROOT_PX) !== 0;
    if (record.dependsOnRootPx) record.rootPx = this.envState.rootPx;
    if (info.dependsOnViewport !== undefined) {
      record.dependsOnViewport = info.dependsOnViewport;
    } else {
      record.dependsOnViewport = (entry.envMask & VP_GEOM_MASK) !== 0;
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

    const vpPatch = {};
    if (partial.viewport && typeof partial.viewport === 'object') {
      Object.assign(vpPatch, partial.viewport);
    }
    for (const key of ['width', 'height', 'dpr', 'devicePixelRatio', 'rootPx', 'orientation', 'safeArea', 'safeAreaInsets', 'safe-area', 'hover', 'pointer', 'pointerCoarse', 'pointer-coarse', 'anyHover', 'anyPointer', 'any-hover', 'any-pointer', 'aspectRatio', 'aspect-ratio', ...FLAT_INSET_KEYS]) {
      if (partial[key] !== undefined) vpPatch[key] = partial[key];
    }
    // Fold the inset patch into the same setViewport call as the geometry:
    // a `safeArea`-keyed rect must derive against the PATCHED window size,
    // and bare rect edges must never reach the normalizer unwrapped (a bare
    // {top,right,bottom,left} map is read as inset distances). Precedence:
    // top-level keys win over viewport-nested keys, safeAreaInsets wins over
    // the safeArea rect form.
    if (partial.viewport && typeof partial.viewport === 'object') {
      if (partial.viewport.safeArea !== undefined || partial.viewport['safe-area'] !== undefined) {
        vpPatch.safeArea = partial.viewport.safeArea ?? partial.viewport['safe-area'];
      }
      if (partial.viewport.safeAreaInsets !== undefined) {
        delete vpPatch.safeArea;
        vpPatch.safeAreaInsets = partial.viewport.safeAreaInsets;
      }
    }
    if (partial.safeArea !== undefined || partial['safe-area'] !== undefined) {
      delete vpPatch.safeAreaInsets;
      vpPatch.safeArea = partial.safeArea ?? partial['safe-area'];
    }
    if (partial.safeAreaInsets !== undefined) {
      delete vpPatch.safeArea;
      vpPatch.safeAreaInsets = partial.safeAreaInsets;
    }
    if (Object.keys(vpPatch).length > 0) env.setViewport(vpPatch);

    if (partial.feature !== undefined || partial.name !== undefined) {
      const fname = partial.feature !== undefined ? partial.feature : partial.name;
      if (partial.value !== undefined) env.setFeature(fname, partial.value);
    }
    if (partial.features && typeof partial.features === 'object') {
      for (const [key, value] of Object.entries(partial.features)) {
        if (value !== undefined) env.setFeature(key, value);
      }
    }

    const handled = new Set([
      'viewport', 'width', 'height', 'dpr', 'devicePixelRatio', 'rootPx', 'orientation',
      'feature', 'name', 'value', 'features', 'safeArea', 'safeAreaInsets', 'safe-area',
      'hover', 'pointer', 'pointerCoarse', 'pointer-coarse', 'anyHover', 'anyPointer', 'any-hover', 'any-pointer',
      'aspectRatio', 'aspect-ratio',
      ...FLAT_INSET_KEYS,
    ]);
    for (const [key, value] of Object.entries(partial)) {
      if (handled.has(key) || value === undefined) continue;
      env.setFeature(key, value);
    }
  }

  setViewport(patch = {}) {
    return this.applyEnvChange(patch);
  }

  setRootPx(px) {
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
      throw error;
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
      const prevMatches = entry.currentMatches
        ? entry.currentMatches.slice()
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
      entry.currentMatchesAll = nextMatches;
      if (entry.record) {
        for (let i = 0; i < entry.record.matchMedia.length; i += 1) {
          entry.record.matchMedia[i].matches = nextMatches[i];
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
    if (changedEnvBits !== 0 && this.onEnvChange) this.onEnvChange(result, this.envState);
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

    const hasSetViewport = typeof scheduler.setViewport === 'function';
    const schedulerEnvChanged = prevEnv.width !== nextEnv.width
      || prevEnv.height !== nextEnv.height
      || prevEnv.dpr !== nextEnv.dpr
      || prevEnv.rootPx !== nextEnv.rootPx
      || insetChanged;

    if (hasSetViewport && schedulerEnvChanged) {
      const managed = [];
      if (scheduler.records && typeof scheduler.records.entries === 'function') {
        for (const [id, record] of scheduler.records.entries()) {
          if (!record || record.templateId === undefined) continue;
          const entry = this.templates.get(record.templateId);
          if (!entry) continue;
          managed.push({
            record,
            dependsOnViewport: record.dependsOnViewport,
            dependsOnRootPx: record.dependsOnRootPx,
            viewportDependencies: record.viewportDependencies,
            cbFollowsViewport: record.cbFollowsViewport,
          });
          let isAffected = affectedSet.has(entry.templateId);
          if (isAffected) {
            const info = this.instances.get(id);
            if (info && !this._instanceAxisHit(entry, info, changedEnvBits)) {
              isAffected = false;
            }
          }
          const savedViewportDeps = record.viewportDependencies;
          const followsCb = record.cbFollowsViewport === true
            || (savedViewportDeps && (savedViewportDeps.has('cbW') || savedViewportDeps.has('cbH')));
          record.dependsOnViewport = isAffected;
          record.dependsOnRootPx = isAffected && (entry.envMask & ENV_ROOT_PX) !== 0;
          record.cbFollowsViewport = followsCb ? true : false;
          record.viewportDependencies = followsCb ? savedViewportDeps : null;
          void id;
        }
      }

      let schedulerResult;
      try {
        const vpOptions = Object.assign({ dpr: nextEnv.dpr, invalidateAll: false }, opts.schedulerOptions || {});
        schedulerResult = scheduler.setViewport(nextEnv.width, nextEnv.height, nextEnv.rootPx, vpOptions);
      } finally {
        for (const saved of managed) {
          saved.record.dependsOnViewport = saved.dependsOnViewport;
          saved.record.dependsOnRootPx = saved.dependsOnRootPx;
          saved.record.viewportDependencies = saved.viewportDependencies;
          saved.record.cbFollowsViewport = saved.cbFollowsViewport;
        }
      }

      // Safe-area-only changes: the scheduler's setViewport early-returns
      // `changed:false` because width/height/dpr/rootPx are unchanged, so
      // no record was dirtied. Safe-area-dependent records must still be
      // marked dirty explicitly (same dirty semantics as a layout change).
      if (insetChanged && affectedSet.size > 0) {
        const markDirty = typeof scheduler.markDirty === 'function'
          ? (id) => scheduler.markDirty(id, 'layout')
          : null;
        for (const info of this.instances.values()) {
          if (!affectedSet.has(info.templateId)) continue;
          const entry = this.templates.get(info.templateId);
          if (!entry || !this._instanceAxisHit(entry, info, changedEnvBits)) continue;
          if (markDirty) {
            try { markDirty(info.instanceId); } catch { /* unknown instance: skip */ }
          } else if (typeof scheduler.invalidateG0 === 'function') {
            const record = scheduler.getInstance ? scheduler.getInstance(info.instanceId) : scheduler.records?.get(info.instanceId);
            if (record) scheduler.invalidateG0(record.instanceId ?? record);
          }
        }
      }

      return schedulerResult;
    }

    if (schedulerEnvChanged && typeof scheduler.invalidateG0 === 'function') {
      for (const info of this.instances.values()) {
        if (!affectedSet.has(info.templateId)) continue;
        const entry = this.templates.get(info.templateId);
        if (!entry || !this._instanceAxisHit(entry, info, changedEnvBits)) continue;
        const record = scheduler.getInstance ? scheduler.getInstance(info.instanceId) : scheduler.records?.get(info.instanceId);
        if (record && record.g0) scheduler.invalidateG0(record);
      }
      return { changed: true, mode: 'invalidateG0' };
    }

    return undefined;
  }

  bindLayoutScheduler(scheduler, options = {}) {
    if (!scheduler || (typeof scheduler.setViewport !== 'function' && typeof scheduler.invalidateG0 !== 'function')) {
      throw new TypeError('bindLayoutScheduler: scheduler must provide setViewport or invalidateG0');
    }
    this.scheduler = scheduler;
    for (const info of this.instances.values()) {
      this._applyInstanceDependenciesToScheduler(info);
    }

    const opts = options && typeof options === 'object' ? options : {};
    if (opts.syncFromScheduler !== false && scheduler.viewport && scheduler.viewport.initialized) {
      this.applyEnvChange({
        width: scheduler.viewport.width,
        height: scheduler.viewport.height,
        dpr: scheduler.viewport.dpr,
        rootPx: scheduler.viewport.rootPx,
      }, { schedulerOptions: { invalidateAll: false } });
    }

    const binding = {
      scheduler,
      registry: this,
      applyEnvChange: (partial, callOpts) => this.applyEnvChange(partial, callOpts),
      setViewport: (w, h, rootPx, callOpts) => {
        if (w && typeof w === 'object') return this.applyEnvChange(w, h || {});
        const partial = { width: w, height: h };
        if (rootPx !== undefined) partial.rootPx = rootPx;
        return this.applyEnvChange(partial, callOpts || {});
      },
      setRootPx: (px) => this.applyEnvChange({ rootPx: px }),
      getActions: () => (this.lastResult ? this.lastResult.actions.slice() : []),
      suggestActions: () => (this.lastResult ? this.lastResult.actions.slice() : []),
      unbind: () => {
        if (this.scheduler === scheduler) this.scheduler = null;
      },
    };
    this.schedulerBinding = binding;
    return binding;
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
