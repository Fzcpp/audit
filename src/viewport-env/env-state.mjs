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

export const ENV_ALL = (
  ENV_W | ENV_H | ENV_DPR | ENV_ROOT_PX | ENV_HOVER | ENV_POINTER
  | ENV_REDUCED_MOTION | ENV_ORIENTATION | ENV_ASPECT | ENV_COLOR_GAMUT | ENV_COLOR_SCHEME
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

const LENGTH_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|em|rem|vw|vh|vmin|vmax|cm|mm|q|in|pt|pc)?$/i;
const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/;

const QUERY_COMPILE_CACHE_LIMIT = 512;
const queryCompileCache = new Map();

function toFiniteNumber(value, label) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) {
    throw new TypeError(`${label}: expected finite number, got ${String(value)}`);
  }
  return n;
}

function nonNegative(value, label) {
  const n = toFiniteNumber(value, label);
  if (n < 0) throw new RangeError(`${label}: expected >= 0, got ${n}`);
  return n;
}

function positive(value, label) {
  const n = toFiniteNumber(value, label);
  if (n <= 0) throw new RangeError(`${label}: expected > 0, got ${n}`);
  return n;
}

function normalizeChoice(value, allowed, label) {
  const v = String(value).trim().toLowerCase();
  if (!allowed.includes(v)) {
    throw new RangeError(`${label}: expected one of ${allowed.join('|')}, got ${String(value)}`);
  }
  return v;
}

function normalizeHover(value) {
  if (typeof value === 'boolean') return value ? 'hover' : 'none';
  return normalizeChoice(value, ['hover', 'none'], 'hover');
}

function normalizeReducedMotion(value) {
  if (typeof value === 'boolean') return value ? 'reduce' : 'no-preference';
  return normalizeChoice(value, ['reduce', 'no-preference'], 'prefers-reduced-motion');
}

function normalizeOrientation(value) {
  if (value === null || value === undefined) return null;
  const v = String(value).trim().toLowerCase();
  if (v === 'auto' || v === '') return null;
  return normalizeChoice(v, ['portrait', 'landscape'], 'orientation');
}

function derivedOrientation(width, height) {
  return width >= height ? 'landscape' : 'portrait';
}

function aspectValue(width, height) {
  if (height > 0) return width / height;
  return width > 0 ? Infinity : 0;
}

function hasOwn(obj, key) {
  return obj != null && Object.prototype.hasOwnProperty.call(obj, key);
}

function pickFirst(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const key of keys) {
    if (hasOwn(obj, key) && obj[key] !== undefined) return obj[key];
  }
  return undefined;
}

function camelToKebab(name) {
  return String(name).replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

function normalizeFeatureName(name) {
  const raw = String(name).trim();
  const kebab = camelToKebab(raw).replace(/_/g, '-');
  const compact = kebab.replace(/-/g, '');
  switch (compact) {
    case 'width':
    case 'viewportwidth':
      return 'width';
    case 'height':
    case 'viewportheight':
      return 'height';
    case 'dpr':
    case 'devicepixelratio':
    case 'pixelratio':
      return 'dpr';
    case 'rootpx':
    case 'rootfontpx':
    case 'rootfontsize':
      return 'rootPx';
    case 'hover':
      return 'hover';
    case 'anyhover':
      return 'any-hover';
    case 'pointer':
      return 'pointer';
    case 'anypointer':
      return 'any-pointer';
    case 'prefersreducedmotion':
    case 'reducedmotion':
      return 'prefers-reduced-motion';
    case 'colorgamut':
      return 'color-gamut';
    case 'orientation':
      return 'orientation';
    case 'preferscolorscheme':
    case 'colorscheme':
      return 'prefers-color-scheme';
    default:
      return null;
  }
}

export function isKnownEnvFeature(name) {
  return normalizeFeatureName(name) !== null;
}

function readEnvFeature(env, feature) {
  if (feature === 'width') {
    return pickFirst(env, ['width']) ?? pickFirst(env.viewport, ['width']) ?? 0;
  }
  if (feature === 'height') {
    return pickFirst(env, ['height']) ?? pickFirst(env.viewport, ['height']) ?? 0;
  }
  if (feature === 'dpr') {
    const raw = pickFirst(env, ['dpr', 'devicePixelRatio', 'pixelRatio']);
    return raw !== undefined ? Number(raw) : 1;
  }
  if (feature === 'rootPx') {
    const raw = pickFirst(env, ['rootPx', 'rootFontPx']);
    return raw !== undefined ? Number(raw) : 16;
  }
  if (feature === 'hover') {
    const raw = pickFirst(env, ['hover']);
    return raw === undefined ? 'hover' : (typeof raw === 'boolean' ? (raw ? 'hover' : 'none') : String(raw).toLowerCase());
  }
  if (feature === 'any-hover') {
    const raw = pickFirst(env, ['anyHover', 'any-hover']);
    return raw === undefined ? readEnvFeature(env, 'hover') : (typeof raw === 'boolean' ? (raw ? 'hover' : 'none') : String(raw).toLowerCase());
  }
  if (feature === 'pointer') {
    const raw = pickFirst(env, ['pointer']);
    if (raw !== undefined) return String(raw).toLowerCase();
    const coarse = pickFirst(env, ['pointerCoarse']);
    return coarse === true ? 'coarse' : 'fine';
  }
  if (feature === 'pointerCoarse') {
    const coarse = pickFirst(env, ['pointerCoarse']);
    if (coarse !== undefined) return coarse === true;
    return readEnvFeature(env, 'pointer') === 'coarse';
  }
  if (feature === 'any-pointer') {
    const raw = pickFirst(env, ['anyPointer', 'any-pointer']);
    return raw === undefined ? readEnvFeature(env, 'pointer') : String(raw).toLowerCase();
  }
  if (feature === 'prefers-reduced-motion') {
    const raw = pickFirst(env, ['prefersReducedMotion', 'prefers-reduced-motion', 'reducedMotion']);
    if (raw === undefined) return 'no-preference';
    if (typeof raw === 'boolean') return raw ? 'reduce' : 'no-preference';
    return String(raw).toLowerCase();
  }
  if (feature === 'color-gamut') {
    const raw = pickFirst(env, ['colorGamut', 'color-gamut']);
    return raw === undefined ? 'srgb' : String(raw).toLowerCase();
  }
  if (feature === 'orientation') {
    const raw = pickFirst(env, ['orientation']);
    if (raw !== undefined && raw !== null) return String(raw).toLowerCase();
    return derivedOrientation(Number(readEnvFeature(env, 'width')), Number(readEnvFeature(env, 'height')));
  }
  if (feature === 'prefers-color-scheme') {
    const raw = pickFirst(env, ['prefersColorScheme', 'prefers-color-scheme', 'colorScheme']);
    return raw === undefined ? 'light' : String(raw).toLowerCase();
  }
  return undefined;
}

class EnvState {
  constructor(options = {}) {
    if (!options || typeof options !== 'object') options = {};
    const width = nonNegative(options.width ?? 1024, 'width');
    const height = nonNegative(options.height ?? 768, 'height');
    const dpr = positive(options.dpr ?? options.devicePixelRatio ?? 1, 'dpr');
    const rootPx = positive(options.rootPx ?? options.rootFontPx ?? 16, 'rootPx');

    this.width = width;
    this.height = height;
    this.dpr = dpr;
    this.rootPx = rootPx;
    this.hover = normalizeHover(options.hover ?? 'hover');
    this.pointer = normalizeChoice(options.pointer ?? (options.pointerCoarse === true ? 'coarse' : 'fine'), ['coarse', 'fine', 'none'], 'pointer');
    this.prefersReducedMotion = normalizeReducedMotion(
      options.prefersReducedMotion ?? options['prefers-reduced-motion'] ?? options.reducedMotion ?? 'no-preference',
    );
    this.colorGamut = normalizeChoice(options.colorGamut ?? options['color-gamut'] ?? 'srgb', ['srgb', 'p3', 'rec2020'], 'color-gamut');
    this.colorScheme = normalizeChoice(options.colorScheme ?? options.prefersColorScheme ?? options['prefers-color-scheme'] ?? 'light', ['light', 'dark'], 'prefers-color-scheme');

    this._orientationOverride = normalizeOrientation(options.orientation);
    this.orientation = this._orientationOverride || derivedOrientation(width, height);

    this._anyHoverOverride = options.anyHover !== undefined || options['any-hover'] !== undefined
      ? normalizeHover(options.anyHover ?? options['any-hover'])
      : null;
    this._anyPointerOverride = options.anyPointer !== undefined || options['any-pointer'] !== undefined
      ? normalizeChoice(options.anyPointer ?? options['any-pointer'], ['coarse', 'fine', 'none'], 'any-pointer')
      : null;
    this.anyHover = this._anyHoverOverride || this.hover;
    this.anyPointer = this._anyPointerOverride || this.pointer;

    Object.defineProperty(this, '__isEnvState', { value: true, enumerable: false });
  }

  get devicePixelRatio() {
    return this.dpr;
  }

  set devicePixelRatio(value) {
    this.dpr = positive(value, 'devicePixelRatio');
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

  _syncDerived() {
    this.orientation = this._orientationOverride || derivedOrientation(this.width, this.height);
    this.anyHover = this._anyHoverOverride || this.hover;
    this.anyPointer = this._anyPointerOverride || this.pointer;
  }

  setViewport(patch = {}) {
    if (!patch || typeof patch !== 'object') {
      throw new TypeError('setViewport: expected an object { width, height, dpr }');
    }
    const prevWidth = this.width;
    const prevHeight = this.height;
    const prevDpr = this.dpr;
    const prevOrientation = this.orientation;
    const prevAspect = aspectValue(prevWidth, prevHeight);

    const nextW = patch.width !== undefined ? patch.width : prevWidth;
    const nextH = patch.height !== undefined ? patch.height : prevHeight;
    const nextDprRaw = patch.dpr !== undefined ? patch.dpr : patch.devicePixelRatio;
    const nextDpr = nextDprRaw !== undefined ? nextDprRaw : prevDpr;

    const prevRootPx = this.rootPx;
    const nextRootPxRaw = patch.rootPx !== undefined ? patch.rootPx : patch.rootFontPx;
    const nextRootPx = nextRootPxRaw !== undefined ? positive(nextRootPxRaw, 'rootPx') : prevRootPx;
    const nextOrientationOverride = patch.orientation !== undefined
      ? normalizeOrientation(patch.orientation)
      : this._orientationOverride;
    const nextWidth = nonNegative(nextW, 'width');
    const nextHeight = nonNegative(nextH, 'height');
    const nextDprValidated = positive(nextDpr, 'dpr');

    this.rootPx = nextRootPx;
    this._orientationOverride = nextOrientationOverride;
    this.width = nextWidth;
    this.height = nextHeight;
    this.dpr = nextDprValidated;
    this._syncDerived();

    let mask = 0;
    if (this.width !== prevWidth) mask |= ENV_W;
    if (this.height !== prevHeight) mask |= ENV_H;
    if (this.dpr !== prevDpr) mask |= ENV_DPR;
    if (this.rootPx !== prevRootPx) mask |= ENV_ROOT_PX;
    if (this.orientation !== prevOrientation) mask |= ENV_ORIENTATION;
    if (Math.abs(aspectValue(this.width, this.height) - prevAspect) > 1e-12) mask |= ENV_ASPECT;
    return mask;
  }

  setRootPx(px) {
    const next = positive(px, 'rootPx');
    if (next === this.rootPx) return 0;
    this.rootPx = next;
    return ENV_ROOT_PX;
  }

  setFeature(name, value) {
    const canonical = normalizeFeatureName(name);
    if (!canonical) throw new RangeError(`setFeature: unsupported feature "${String(name)}"`);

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
      const next = normalizeHover(value);
      if (next === this.hover) return 0;
      this.hover = next;
      this._syncDerived();
      return ENV_HOVER;
    }
    if (canonical === 'any-hover') {
      const next = normalizeHover(value);
      const prevEffective = this.anyHover;
      this._anyHoverOverride = next;
      this._syncDerived();
      return this.anyHover !== prevEffective ? ENV_HOVER : 0;
    }
    if (canonical === 'pointer') {
      const next = normalizeChoice(value, ['coarse', 'fine', 'none'], 'pointer');
      if (next === this.pointer) return 0;
      this.pointer = next;
      this._syncDerived();
      return ENV_POINTER;
    }
    if (canonical === 'any-pointer') {
      const next = normalizeChoice(value, ['coarse', 'fine', 'none'], 'any-pointer');
      const prevEffective = this.anyPointer;
      this._anyPointerOverride = next;
      this._syncDerived();
      return this.anyPointer !== prevEffective ? ENV_POINTER : 0;
    }
    if (canonical === 'prefers-reduced-motion') {
      const next = normalizeReducedMotion(value);
      if (next === this.prefersReducedMotion) return 0;
      this.prefersReducedMotion = next;
      return ENV_REDUCED_MOTION;
    }
    if (canonical === 'color-gamut') {
      const next = normalizeChoice(value, ['srgb', 'p3', 'rec2020'], 'color-gamut');
      if (next === this.colorGamut) return 0;
      this.colorGamut = next;
      return ENV_COLOR_GAMUT;
    }
    if (canonical === 'prefers-color-scheme') {
      const next = normalizeChoice(value, ['light', 'dark'], 'prefers-color-scheme');
      if (next === this.colorScheme) return 0;
      this.colorScheme = next;
      return ENV_COLOR_SCHEME;
    }
    if (canonical === 'orientation') {
      const prev = this.orientation;
      this._orientationOverride = normalizeOrientation(value);
      this._syncDerived();
      return this.orientation !== prev ? ENV_ORIENTATION : 0;
    }
    return 0;
  }

  getFeature(name) {
    const canonical = normalizeFeatureName(name);
    if (!canonical) throw new RangeError(`getFeature: unsupported feature "${String(name)}"`);
    return readEnvFeature(this, canonical);
  }

  clearOrientationOverride() {
    return this.setFeature('orientation', null);
  }

  _captureState() {
    return {
      width: this.width,
      height: this.height,
      dpr: this.dpr,
      rootPx: this.rootPx,
      hover: this.hover,
      pointer: this.pointer,
      prefersReducedMotion: this.prefersReducedMotion,
      colorGamut: this.colorGamut,
      colorScheme: this.colorScheme,
      orientation: this.orientation,
      anyHover: this.anyHover,
      anyPointer: this.anyPointer,
      _orientationOverride: this._orientationOverride,
      _anyHoverOverride: this._anyHoverOverride,
      _anyPointerOverride: this._anyPointerOverride,
    };
  }

  _restoreState(state) {
    this.width = state.width;
    this.height = state.height;
    this.dpr = state.dpr;
    this.rootPx = state.rootPx;
    this.hover = state.hover;
    this.pointer = state.pointer;
    this.prefersReducedMotion = state.prefersReducedMotion;
    this.colorGamut = state.colorGamut;
    this.colorScheme = state.colorScheme;
    this.orientation = state.orientation;
    this.anyHover = state.anyHover;
    this.anyPointer = state.anyPointer;
    this._orientationOverride = state._orientationOverride;
    this._anyHoverOverride = state._anyHoverOverride;
    this._anyPointerOverride = state._anyPointerOverride;
  }

  snapshot() {
    return Object.freeze({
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
      orientation: this.orientation,
      aspectRatio: this.aspectRatio,
      anyHover: this.anyHover,
      anyPointer: this.anyPointer,
    });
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
  if (unit === 'vw') return (value * readEnvFeature(env, 'width')) / 100;
  if (unit === 'vh') return (value * readEnvFeature(env, 'height')) / 100;
  if (unit === 'vmin') return (value * Math.min(readEnvFeature(env, 'width'), readEnvFeature(env, 'height'))) / 100;
  if (unit === 'vmax') return (value * Math.max(readEnvFeature(env, 'width'), readEnvFeature(env, 'height'))) / 100;
  const factor = LENGTH_FACTORS[unit];
  return factor === undefined ? NaN : value * factor;
}

function lengthMask(parsed) {
  if (!parsed) return 0;
  if (parsed.unit === 'em' || parsed.unit === 'rem') return ENV_ROOT_PX;
  if (parsed.unit === 'vw') return ENV_W;
  if (parsed.unit === 'vmin' || parsed.unit === 'vmax') return ENV_W | ENV_H;
  if (parsed.unit === 'vh') return ENV_H;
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

export function compileMediaQuery(mqString) {
  if (mqString && typeof mqString === 'object' && typeof mqString.evaluate === 'function' && typeof mqString.mask === 'number') {
    return mqString;
  }
  const key = mqString == null ? '' : String(mqString);
  if (queryCompileCache.has(key)) {
    const hit = queryCompileCache.get(key);
    queryCompileCache.delete(key);
    queryCompileCache.set(key, hit);
    return hit;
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
  const compiled = compileMediaQuery(mqString);
  return Boolean(compiled.evaluate(envState || {}));
}

export function computeEnvMaskFromMediaQueries(mqList) {
  if (mqList === null || mqList === undefined || mqList === '') return 0;
  let list;
  if (typeof mqList === 'string') {
    list = [mqList];
  } else if (Array.isArray(mqList) || (typeof mqList[Symbol.iterator] === 'function' && typeof mqList !== 'function')) {
    list = Array.from(mqList);
  } else {
    list = [mqList];
  }
  let mask = 0;
  for (const item of list) {
    if (item === null || item === undefined || item === '') continue;
    const q = typeof item === 'string' ? item : (item.query ?? item.media ?? item.condition ?? '');
    if (!q) continue;
    mask |= compileMediaQuery(q).mask;
  }
  return mask;
}

export default createEnvState;
