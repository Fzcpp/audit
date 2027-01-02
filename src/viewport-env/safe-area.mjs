// Safe-area insets (CSS `env(safe-area-inset-*)`): single source of truth
// for the four ENV bits, the edge/name tables, input normalization, reads
// and the kernel-boot carrier. `env-state.mjs` (resolver + state) and the
// kernel-boot wiring import from here so the resolver and the boot carrier
// can never drift apart. The carrier helpers
// (`resolveSafeAreaInsets`, `applySafeAreaInsetsToViewport`,
// `createSafeAreaResolverCarrier`) let a boot wire the live insets into the
// frozen kernel resolver view without mutating it.

export const ENV_SAFE_AREA_INSET_TOP = 1 << 11;
export const ENV_SAFE_AREA_INSET_RIGHT = 1 << 12;
export const ENV_SAFE_AREA_INSET_BOTTOM = 1 << 13;
export const ENV_SAFE_AREA_INSET_LEFT = 1 << 14;

export const SAFE_AREA_EDGES = Object.freeze(['top', 'right', 'bottom', 'left']);

export const SAFE_AREA_ENV_NAMES = Object.freeze({
  top: 'safe-area-inset-top',
  right: 'safe-area-inset-right',
  bottom: 'safe-area-inset-bottom',
  left: 'safe-area-inset-left',
});

export const SAFE_AREA_EDGE_BITS = Object.freeze({
  top: ENV_SAFE_AREA_INSET_TOP,
  right: ENV_SAFE_AREA_INSET_RIGHT,
  bottom: ENV_SAFE_AREA_INSET_BOTTOM,
  left: ENV_SAFE_AREA_INSET_LEFT,
});

const SAFE_AREA_ENV_TO_EDGE = Object.freeze({
  'safe-area-inset-top': 'top',
  'safe-area-inset-right': 'right',
  'safe-area-inset-bottom': 'bottom',
  'safe-area-inset-left': 'left',
});

const hasOwnPropertyFn = Object.prototype.hasOwnProperty;

function hasOwn(obj, key) {
  if (obj === null || obj === undefined || (typeof obj !== 'object' && typeof obj !== 'function')) {
    return false;
  }
  try {
    return hasOwnPropertyFn.call(obj, key);
  } catch {
    return false;
  }
}

const EDGE_CAMEL = Object.assign(Object.create(null), {
  top: 'safeAreaInsetTop',
  right: 'safeAreaInsetRight',
  bottom: 'safeAreaInsetBottom',
  left: 'safeAreaInsetLeft',
});

const EDGE_KEBAB = Object.assign(Object.create(null), {
  top: 'safe-area-inset-top',
  right: 'safe-area-inset-right',
  bottom: 'safe-area-inset-bottom',
  left: 'safe-area-inset-left',
});

const EDGE_INSET_LABEL = Object.assign(Object.create(null), {
  top: 'safeAreaInsets.top',
  right: 'safeAreaInsets.right',
  bottom: 'safeAreaInsets.bottom',
  left: 'safeAreaInsets.left',
});

const ZERO_INSETS = Object.freeze({ top: 0, right: 0, bottom: 0, left: 0 });

let insetValueMemo = new WeakMap();
let insetsMemo = new WeakMap();
let safeAreaPassDepth = 0;
let safeAreaEdgePassCache = null;
let safeAreaInsetsPassCache = null;

function camelKeyForEdge(edge) {
  if (typeof edge === 'string') {
    const known = EDGE_CAMEL[edge];
    if (known) return known;
  } else if (hasOwn(EDGE_CAMEL, edge)) return EDGE_CAMEL[edge];
  const s = String(edge);
  if (!s) return '';
  return `safeAreaInset${s[0].toUpperCase()}${s.slice(1)}`;
}

function kebabKeyForEdge(edge) {
  if (typeof edge === 'string') {
    const known = EDGE_KEBAB[edge];
    if (known) return known;
  } else if (hasOwn(EDGE_KEBAB, edge)) return EDGE_KEBAB[edge];
  const s = String(edge);
  return s ? `safe-area-inset-${s}` : '';
}

function readProp(obj, key) {
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function readEdgeRawSource(env, edge) {
  if (!edge) return undefined;
  const camel = camelKeyForEdge(edge);
  if (camel && hasOwn(env, camel)) {
    const v = readProp(env, camel);
    if (v !== undefined) return v;
  }
  const kebab = kebabKeyForEdge(edge);
  if (kebab && hasOwn(env, kebab)) {
    const v = readProp(env, kebab);
    if (v !== undefined) return v;
  }
  const sai = readProp(env, 'safeAreaInsets');
  if (sai && typeof sai === 'object' && hasOwn(sai, edge)) {
    const v = readProp(sai, edge);
    if (v !== undefined) return v;
  }
  const sa = readProp(env, 'safeArea');
  if (sa && typeof sa === 'object') {
    if (hasOwn(sa, edge)) {
      const v = readProp(sa, edge);
      if (v !== undefined) return v;
    }
    if (kebab && hasOwn(sa, kebab)) {
      const v = readProp(sa, kebab);
      if (v !== undefined) return v;
    }
  }
  const nestedEnv = readProp(env, 'env');
  if (nestedEnv && typeof nestedEnv === 'object') {
    if (camel && hasOwn(nestedEnv, camel)) {
      const v = readProp(nestedEnv, camel);
      if (v !== undefined) return v;
    }
    if (kebab && hasOwn(nestedEnv, kebab)) {
      const v = readProp(nestedEnv, kebab);
      if (v !== undefined) return v;
    }
    const nestedSai = readProp(nestedEnv, 'safeAreaInsets');
    if (nestedSai && typeof nestedSai === 'object' && hasOwn(nestedSai, edge)) {
      const v = readProp(nestedSai, edge);
      if (v !== undefined) return v;
    }
    const nestedSa = readProp(nestedEnv, 'safeArea');
    if (nestedSa && typeof nestedSa === 'object') {
      if (hasOwn(nestedSa, edge)) {
        const v = readProp(nestedSa, edge);
        if (v !== undefined) return v;
      }
      if (kebab && hasOwn(nestedSa, kebab)) {
        const v = readProp(nestedSa, kebab);
        if (v !== undefined) return v;
      }
    }
  }
  return undefined;
}

function isPrimitiveRaw(raw) {
  return raw === undefined || raw === null || typeof raw !== 'object' && typeof raw !== 'function';
}

const NUMERIC_STRING_MEMO_LIMIT = 64;
const numericStringMemo = new Map();

function stringNumberEntry(raw) {
  const cached = numericStringMemo.get(raw);
  if (cached !== undefined) return cached;
  let entry;
  if (raw.trim() !== '') {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) entry = { type: 1, value: 0 };
    else if (parsed < 0) entry = { type: 2, value: parsed };
    else entry = { type: 0, value: parsed };
  } else {
    entry = { type: 1, value: 0 };
  }
  if (numericStringMemo.size >= NUMERIC_STRING_MEMO_LIMIT) numericStringMemo.clear();
  numericStringMemo.set(raw, entry);
  return entry;
}

function positiveFiniteOrZero(raw) {
  if (typeof raw === 'number') {
    return raw > 0 && raw < Infinity ? raw : 0;
  }
  if (raw === undefined) return 0;
  if (typeof raw === 'string') {
    const entry = stringNumberEntry(raw);
    return entry.type === 0 && entry.value > 0 ? entry.value : 0;
  }
  let n;
  try {
    n = Number(raw);
  } catch {
    return 0;
  }
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function beginSafeAreaPass() {
  if (safeAreaPassDepth === 0) {
    safeAreaEdgePassCache = new WeakMap();
    safeAreaInsetsPassCache = new WeakMap();
  }
  safeAreaPassDepth += 1;
}

export function endSafeAreaPass() {
  if (safeAreaPassDepth > 0) {
    safeAreaPassDepth -= 1;
    if (safeAreaPassDepth === 0) {
      safeAreaEdgePassCache = null;
      safeAreaInsetsPassCache = null;
    }
  }
}

export function invalidateSafeAreaCache(env) {
  if (env && typeof env === 'object') {
    insetValueMemo.delete(env);
    insetsMemo.delete(env);
    if (safeAreaEdgePassCache) safeAreaEdgePassCache.delete(env);
    if (safeAreaInsetsPassCache) safeAreaInsetsPassCache.delete(env);
    return;
  }
  insetValueMemo = new WeakMap();
  insetsMemo = new WeakMap();
  if (safeAreaPassDepth > 0) {
    safeAreaEdgePassCache = new WeakMap();
    safeAreaInsetsPassCache = new WeakMap();
  }
}

const ENV_NAME_MEMO_LIMIT = 256;
const ENV_NAME_MEMO_MAX_LENGTH = 64;
const envNameEdgeMemo = new Map();

function computeEdgeForEnvName(name) {
  const trimmed = name.trim();
  let out = '';
  let prev = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code === 95) {
      out += '-';
    } else {
      if (code >= 65 && code <= 90 && ((prev >= 97 && prev <= 122) || (prev >= 48 && prev <= 57))) {
        out += '-';
      }
      out += trimmed[i];
    }
    prev = code;
  }
  const kebab = out.toLowerCase();
  return hasOwn(SAFE_AREA_ENV_TO_EDGE, kebab) ? SAFE_AREA_ENV_TO_EDGE[kebab] : null;
}

export function safeAreaEdgeForEnvName(name) {
  if (typeof name !== 'string') return null;
  const cached = envNameEdgeMemo.get(name);
  if (cached !== undefined) return cached;
  const edge = computeEdgeForEnvName(name);
  if (name.length <= ENV_NAME_MEMO_MAX_LENGTH && envNameEdgeMemo.size < ENV_NAME_MEMO_LIMIT) {
    envNameEdgeMemo.set(name, edge);
  }
  return edge;
}

function normalizeEdgeKeyOrNull(edge) {
  if (typeof edge !== 'string') return null;
  const fromEnvName = safeAreaEdgeForEnvName(edge);
  if (fromEnvName) return fromEnvName;
  const trimmed = edge.trim().toLowerCase();
  return hasOwn(SAFE_AREA_EDGE_BITS, trimmed) ? trimmed : null;
}

export function readSafeAreaInset(env, edge) {
  if (!env || typeof env !== 'object') return 0;
  const key = normalizeEdgeKeyOrNull(edge);
  if (!key) return 0;
  if (safeAreaPassDepth > 0 && safeAreaEdgePassCache) {
    const passEdges = safeAreaEdgePassCache.get(env);
    if (passEdges && hasOwn(passEdges, key)) return passEdges[key];
    const raw = readEdgeRawSource(env, key);
    const value = raw === undefined ? 0 : positiveFiniteOrZero(raw);
    let target = passEdges;
    if (!target) {
      target = Object.create(null);
      safeAreaEdgePassCache.set(env, target);
    }
    target[key] = value;
    return value;
  }
  return readSafeAreaInsetMemoized(env, key);
}

function readSafeAreaInsetMemoized(env, edge) {
  const raw = readEdgeRawSource(env, edge);
  if (!isPrimitiveRaw(raw)) {
    return positiveFiniteOrZero(raw);
  }
  const perEnv = insetValueMemo.get(env);
  const cached = perEnv ? perEnv[edge] : undefined;
  if (cached && cached.raw === raw) return cached.value;
  const value = raw === undefined ? 0 : positiveFiniteOrZero(raw);
  if (perEnv) {
    perEnv[edge] = { raw, value };
  } else {
    const next = Object.create(null);
    next[edge] = { raw, value };
    insetValueMemo.set(env, next);
  }
  return value;
}

function toFiniteNumber(value, label) {
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return value;
    throw new TypeError(`${label}: expected finite number, got ${String(value)}`);
  }
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) {
    throw new TypeError(`${label}: expected finite number, got ${String(value)}`);
  }
  return n;
}

function nonNegative(value, label) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${label}: expected finite number, got ${String(value)}`);
    if (value < 0) throw new RangeError(`${label}: expected >= 0, got ${value}`);
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const entry = stringNumberEntry(value);
    if (entry.type === 0) return entry.value;
    if (entry.type === 2) throw new RangeError(`${label}: expected >= 0, got ${entry.value}`);
    throw new TypeError(`${label}: expected finite number, got ${String(value)}`);
  }
  const n = toFiniteNumber(value, label);
  if (n < 0) throw new RangeError(`${label}: expected >= 0, got ${n}`);
  return n;
}



export function normalizeSafeAreaEdge(value, label) {
  const edge = safeAreaEdgeForEnvName(typeof value === 'string' ? value : '');
  if (edge) return edge;
  const v = String(value).trim().toLowerCase();
  if (SAFE_AREA_EDGES.includes(v)) return v;
  throw new RangeError(`${label}: expected one of top|right|bottom|left (or safe-area-inset-*), got ${String(value)}`);
}

const SAFE_AREA_RECT_MARK = '__isWxSafeAreaRect';

// Memo for `normalizeSafeAreaInsetsInput` plain four-number `{ top, right,
// bottom, left }` inputs. It caches the frozen normalized values (plain
// numbers, never an object handed to a caller) so every call returns a fresh
// mutable copy, matching the normalizer's own fresh `{ top, ... }` return;
// mutating a result can therefore never pollute the memo. Only finite
// non-negative own data numbers on a plain object (or `Object.create(null)`)
// hit; wrapper keys (`insets` / `safeArea`, enumerable or not), wx rects and
// rect marks, strings, NaN/Infinity/negatives, -0, getters, non-enumerable own
// keys and proxies whose traps disagree with their descriptors all return
// null here and go through the full slow path unchanged. Bounded so arbitrary
// inputs cannot grow it without limit.
const SAFE_AREA_INSET_FAST_CACHE = new Map();
const SAFE_AREA_INSET_FAST_CACHE_MAX = 64;

function readFastInsetEdges(value) {
  if (value === null || typeof value !== 'object') return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  if (hasOwn(value, 'insets') || hasOwn(value, 'safeArea')
    || value[SAFE_AREA_RECT_MARK] === true) return null;
  const top = Object.getOwnPropertyDescriptor(value, 'top');
  if (!top || top.enumerable !== true || !('value' in top)) return null;
  const right = Object.getOwnPropertyDescriptor(value, 'right');
  if (!right || right.enumerable !== true || !('value' in right)) return null;
  const bottom = Object.getOwnPropertyDescriptor(value, 'bottom');
  if (!bottom || bottom.enumerable !== true || !('value' in bottom)) return null;
  const left = Object.getOwnPropertyDescriptor(value, 'left');
  if (!left || left.enumerable !== true || !('value' in left)) return null;
  if (Object.getOwnPropertyNames(value).length !== 4) return null;
  const t = top.value;
  const r = right.value;
  const b = bottom.value;
  const l = left.value;
  if (typeof t !== 'number' || typeof r !== 'number' || typeof b !== 'number' || typeof l !== 'number') return null;
  if (!Number.isFinite(t) || !Number.isFinite(r) || !Number.isFinite(b) || !Number.isFinite(l)) return null;
  if (t < 0 || r < 0 || b < 0 || l < 0) return null;
  if (Object.is(t, -0) || Object.is(r, -0) || Object.is(b, -0) || Object.is(l, -0)) return null;
  if (!Object.is(value.top, t) || !Object.is(value.right, r)
    || !Object.is(value.bottom, b) || !Object.is(value.left, l)) return null;
  return [t, r, b, l];
}

function normalizeSafeAreaRectInsets(rect, winW, winH) {
  const left = Number(rect.left);
  const top = Number(rect.top);
  const rightEdge = Number(rect.right);
  const bottomEdge = Number(rect.bottom);
  if (!Number.isFinite(left) || !Number.isFinite(top)
    || !Number.isFinite(rightEdge) || !Number.isFinite(bottomEdge)) {
    throw new TypeError('safeAreaInsets: safeArea rect must carry finite left/top/right/bottom');
  }
  return {
    left: nonNegative(left, 'safeAreaInsets.left'),
    top: nonNegative(top, 'safeAreaInsets.top'),
    right: nonNegative(winW - rightEdge, 'safeAreaInsets.right'),
    bottom: nonNegative(winH - bottomEdge, 'safeAreaInsets.bottom'),
  };
}

export function normalizeSafeAreaInsetsInput(input, windowHint) {
  if (input === undefined || input === null) return { top: 0, right: 0, bottom: 0, left: 0 };
  if (typeof input !== 'object') {
    throw new TypeError(`safeAreaInsets: expected an object { top, right, bottom, left }, got ${String(input)}`);
  }
  const fast = readFastInsetEdges(input);
  if (fast !== null) {
    const key = `${fast[0]},${fast[1]},${fast[2]},${fast[3]}`;
    const cached = SAFE_AREA_INSET_FAST_CACHE.get(key);
    if (cached !== undefined) {
      return { top: cached.top, right: cached.right, bottom: cached.bottom, left: cached.left };
    }
    const out = { top: fast[0], right: fast[1], bottom: fast[2], left: fast[3] };
    if (SAFE_AREA_INSET_FAST_CACHE.size >= SAFE_AREA_INSET_FAST_CACHE_MAX) SAFE_AREA_INSET_FAST_CACHE.clear();
    SAFE_AREA_INSET_FAST_CACHE.set(key, Object.freeze({ top: fast[0], right: fast[1], bottom: fast[2], left: fast[3] }));
    return out;
  }
  const out = { top: 0, right: 0, bottom: 0, left: 0 };
  let source = input;
  // A wx `safeArea` rect is only recognised when explicitly marked
  // (`__isWxSafeAreaRect: true`) or nested under a `safeArea` key; a bare
  // `{top,right,bottom,left}` map is always inset distances. The window size
  // for far-edge derivation comes from the caller's `windowHint` (the env
  // state's own width/height) or an explicit windowWidth/windowHeight.
  const rectCandidate = hasOwn(input, 'safeArea') && input.safeArea && typeof input.safeArea === 'object'
    ? input.safeArea
    : input;
  const isMarkedRect = rectCandidate[SAFE_AREA_RECT_MARK] === true;
  const isNestedRect = input.safeArea === rectCandidate;
  if ((isMarkedRect || isNestedRect)
    && hasOwn(rectCandidate, 'left') && hasOwn(rectCandidate, 'top')
    && hasOwn(rectCandidate, 'right') && hasOwn(rectCandidate, 'bottom')) {
    const winW = Number(
      windowHint?.width ?? input.windowWidth ?? rectCandidate.windowWidth ?? input.width,
    );
    const winH = Number(
      windowHint?.height ?? input.windowHeight ?? rectCandidate.windowHeight ?? input.height,
    );
    if (!Number.isFinite(winW) || winW <= 0 || !Number.isFinite(winH) || winH <= 0) {
      throw new TypeError('safeAreaInsets: wx safeArea rect needs a window size (pass windowWidth/windowHeight on the env or use inset distances)');
    }
    const derived = normalizeSafeAreaRectInsets(rectCandidate, winW, winH);
    for (const edge of SAFE_AREA_EDGES) out[edge] = derived[edge];
    return out;
  }
  if (hasOwn(input, 'insets')) {
    if (!input.insets || typeof input.insets !== 'object') {
      throw new TypeError('safeAreaInsets: expected an object { top, right, bottom, left }');
    }
    source = input.insets;
  } else if (hasOwn(input, 'safeArea') && !SAFE_AREA_EDGES.some((e) => hasOwn(input, e))
    && !hasOwn(input, 'safe-area-inset-top')) {
      if (!input.safeArea || typeof input.safeArea !== 'object') {
        throw new TypeError('safeAreaInsets: expected an object { top, right, bottom, left }');
      }
    source = input.safeArea;
  }
  for (const edge of SAFE_AREA_EDGES) {
    const camel = EDGE_CAMEL[edge];
    const kebab = EDGE_KEBAB[edge];
    let raw;
    if (hasOwn(source, edge) && source[edge] !== undefined) raw = source[edge];
    else if (hasOwn(source, camel) && source[camel] !== undefined) raw = source[camel];
    else if (hasOwn(source, kebab) && source[kebab] !== undefined) raw = source[kebab];
    else continue;
    out[edge] = typeof raw === 'number' && raw >= 0 && raw < Infinity
      ? raw
      : nonNegative(raw, EDGE_INSET_LABEL[edge]);
  }
  return out;
}

export function getSafeAreaInset(env, edgeOrName) {
  const edge = normalizeSafeAreaEdge(edgeOrName, 'safeAreaInset');
  return readSafeAreaInset(env, edge);
}

// Fast raw reader for plain objects (`Object.prototype` / null prototype). The
// top-level camel/kebab slot is read first and only verified as an own
// property when it carried a value, so the common viewport without any
// safe-area slots costs four plain property reads per edge and zero `hasOwn`
// calls. Nested containers keep the exact baseline order (own-check before
// value read); any throwing getter/trap escapes to the baseline slow path in
// `getSafeAreaInsets`. Inherited top-level accessors on non-plain prototypes
// never reach this reader (see `getSafeAreaInsets`).
function readEdgePlain(env, edge, camel, kebab) {
  let v = env[camel];
  if (v !== undefined && hasOwnPropertyFn.call(env, camel)) return v;
  v = env[kebab];
  if (v !== undefined && hasOwnPropertyFn.call(env, kebab)) return v;
  const sai = readProp(env, 'safeAreaInsets');
  if (sai && typeof sai === 'object' && hasOwnPropertyFn.call(sai, edge)) {
    v = readProp(sai, edge);
    if (v !== undefined) return v;
  }
  const sa = readProp(env, 'safeArea');
  if (sa && typeof sa === 'object') {
    if (hasOwnPropertyFn.call(sa, edge)) {
      v = readProp(sa, edge);
      if (v !== undefined) return v;
    }
    if (hasOwnPropertyFn.call(sa, kebab)) {
      v = readProp(sa, kebab);
      if (v !== undefined) return v;
    }
  }
  const nestedEnv = readProp(env, 'env');
  if (nestedEnv && typeof nestedEnv === 'object') {
    if (hasOwnPropertyFn.call(nestedEnv, camel)) {
      v = readProp(nestedEnv, camel);
      if (v !== undefined) return v;
    }
    if (hasOwnPropertyFn.call(nestedEnv, kebab)) {
      v = readProp(nestedEnv, kebab);
      if (v !== undefined) return v;
    }
    const nestedSai = readProp(nestedEnv, 'safeAreaInsets');
    if (nestedSai && typeof nestedSai === 'object' && hasOwnPropertyFn.call(nestedSai, edge)) {
      v = readProp(nestedSai, edge);
      if (v !== undefined) return v;
    }
    const nestedSa = readProp(nestedEnv, 'safeArea');
    if (nestedSa && typeof nestedSa === 'object') {
      if (hasOwnPropertyFn.call(nestedSa, edge)) {
        v = readProp(nestedSa, edge);
        if (v !== undefined) return v;
      }
      if (hasOwnPropertyFn.call(nestedSa, kebab)) {
        v = readProp(nestedSa, kebab);
        if (v !== undefined) return v;
      }
    }
  }
  return undefined;
}

// Own-check-first reader for non-plain env objects (class instances with own
// accessor properties such as EnvState). Mirrors the baseline lookup order so
// inherited accessors are never invoked; throws escape to the slow path.
function readEdgeOwn(env, edge, camel, kebab) {
  if (hasOwnPropertyFn.call(env, camel)) {
    const v = env[camel];
    if (v !== undefined) return v;
  }
  if (hasOwnPropertyFn.call(env, kebab)) {
    const v = env[kebab];
    if (v !== undefined) return v;
  }
  const sai = env.safeAreaInsets;
  if (sai && typeof sai === 'object' && hasOwnPropertyFn.call(sai, edge)) {
    const v = sai[edge];
    if (v !== undefined) return v;
  }
  const sa = env.safeArea;
  if (sa && typeof sa === 'object') {
    if (hasOwnPropertyFn.call(sa, edge)) {
      const v = sa[edge];
      if (v !== undefined) return v;
    }
    if (hasOwnPropertyFn.call(sa, kebab)) {
      const v = sa[kebab];
      if (v !== undefined) return v;
    }
  }
  const nestedEnv = env.env;
  if (nestedEnv && typeof nestedEnv === 'object') {
    if (hasOwnPropertyFn.call(nestedEnv, camel)) {
      const v = nestedEnv[camel];
      if (v !== undefined) return v;
    }
    if (hasOwnPropertyFn.call(nestedEnv, kebab)) {
      const v = nestedEnv[kebab];
      if (v !== undefined) return v;
    }
    const nestedSai = nestedEnv.safeAreaInsets;
    if (nestedSai && typeof nestedSai === 'object' && hasOwnPropertyFn.call(nestedSai, edge)) {
      const v = nestedSai[edge];
      if (v !== undefined) return v;
    }
    const nestedSa = nestedEnv.safeArea;
    if (nestedSa && typeof nestedSa === 'object') {
      if (hasOwnPropertyFn.call(nestedSa, edge)) {
        const v = nestedSa[edge];
        if (v !== undefined) return v;
      }
      if (hasOwnPropertyFn.call(nestedSa, kebab)) {
        const v = nestedSa[kebab];
        if (v !== undefined) return v;
      }
    }
  }
  return undefined;
}

// Exact baseline (pre-optimization) implementation, kept as the fallback for
// hostile getters / proxy traps that throw inside the fast reader.
function getSafeAreaInsetsSlow(env) {
  if (!env || typeof env !== 'object') return ZERO_INSETS;
  const passCache = safeAreaInsetsPassCache;
  if (passCache !== null) {
    const passHit = passCache.get(env);
    if (passHit !== undefined) return passHit;
  }
  const rawTop = readEdgeRawSource(env, 'top');
  const rawRight = readEdgeRawSource(env, 'right');
  const rawBottom = readEdgeRawSource(env, 'bottom');
  const rawLeft = readEdgeRawSource(env, 'left');
  const allPrimitive = isPrimitiveRaw(rawTop) && isPrimitiveRaw(rawRight)
    && isPrimitiveRaw(rawBottom) && isPrimitiveRaw(rawLeft);

  const cached = insetsMemo.get(env);
  if (cached && allPrimitive
    && cached.rawTop === rawTop && cached.rawRight === rawRight
    && cached.rawBottom === rawBottom && cached.rawLeft === rawLeft) {
    if (passCache !== null) passCache.set(env, cached.out);
    return cached.out;
  }

  const out = Object.freeze({
    top: rawTop === undefined ? 0 : positiveFiniteOrZero(rawTop),
    right: rawRight === undefined ? 0 : positiveFiniteOrZero(rawRight),
    bottom: rawBottom === undefined ? 0 : positiveFiniteOrZero(rawBottom),
    left: rawLeft === undefined ? 0 : positiveFiniteOrZero(rawLeft),
  });
  if (allPrimitive) {
    insetsMemo.set(env, { rawTop, rawRight, rawBottom, rawLeft, out });
  }
  if (passCache !== null) passCache.set(env, out);
  return out;
}

export function getSafeAreaInsets(env) {
  if (!env || typeof env !== 'object') return ZERO_INSETS;
  // The pass cache is non-null exactly while a pass scope is active
  // (`beginSafeAreaPass` allocates on 0 -> 1, `endSafeAreaPass` nulls on
  // 1 -> 0); it stores the frozen result directly, so a pass hit is one
  // WeakMap lookup and returns the same object identity as the outer memo.
  const passCache = safeAreaInsetsPassCache;
  if (passCache !== null) {
    const passHit = passCache.get(env);
    if (passHit !== undefined) return passHit;
  }
  let rawTop, rawRight, rawBottom, rawLeft;
  try {
    const proto = Object.getPrototypeOf(env);
    if (proto === Object.prototype || proto === null) {
      rawTop = readEdgePlain(env, 'top', 'safeAreaInsetTop', 'safe-area-inset-top');
      rawRight = readEdgePlain(env, 'right', 'safeAreaInsetRight', 'safe-area-inset-right');
      rawBottom = readEdgePlain(env, 'bottom', 'safeAreaInsetBottom', 'safe-area-inset-bottom');
      rawLeft = readEdgePlain(env, 'left', 'safeAreaInsetLeft', 'safe-area-inset-left');
    } else {
      rawTop = readEdgeOwn(env, 'top', 'safeAreaInsetTop', 'safe-area-inset-top');
      rawRight = readEdgeOwn(env, 'right', 'safeAreaInsetRight', 'safe-area-inset-right');
      rawBottom = readEdgeOwn(env, 'bottom', 'safeAreaInsetBottom', 'safe-area-inset-bottom');
      rawLeft = readEdgeOwn(env, 'left', 'safeAreaInsetLeft', 'safe-area-inset-left');
    }
  } catch {
    return getSafeAreaInsetsSlow(env);
  }

  // Cached entries only ever hold all-primitive raws (stored below under
  // `allPrimitive`), so a primitive-cached raw can only be `===` to the same
  // primitive current value; the four scalar compares alone are a sound hit
  // test and never rebuild the result object.
  const cached = insetsMemo.get(env);
  if (cached !== undefined
    && cached.rawTop === rawTop && cached.rawRight === rawRight
    && cached.rawBottom === rawBottom && cached.rawLeft === rawLeft) {
    if (passCache !== null) passCache.set(env, cached.out);
    return cached.out;
  }

  const allPrimitive = isPrimitiveRaw(rawTop) && isPrimitiveRaw(rawRight)
    && isPrimitiveRaw(rawBottom) && isPrimitiveRaw(rawLeft);
  const out = Object.freeze({
    top: positiveFiniteOrZero(rawTop),
    right: positiveFiniteOrZero(rawRight),
    bottom: positiveFiniteOrZero(rawBottom),
    left: positiveFiniteOrZero(rawLeft),
  });
  if (allPrimitive) {
    insetsMemo.set(env, { rawTop, rawRight, rawBottom, rawLeft, out });
  }
  if (passCache !== null) passCache.set(env, out);
  return out;
}

// ---------------------------------------------------------------------------
// Kernel-boot safe-area carrier
//
// The kernel-only boot path hands style resolution a runtime-normalized
// viewport (`{ width, height, scrollX, scrollY, dpr }`) and a frozen kernel
// resolver view. The kernel resolves `env(safe-area-inset-*)` from the
// viewport's `safeAreaInsets` (see `normalizeResolverViewport`), so the live
// insets must ride the resolve options without mutating either object. These
// helpers are that carrier: source resolution (explicit viewport / options /
// host / env / wx rect), non-mutating viewport enrichment, and a resolver
// wrapper that injects the enriched viewport on every resolve call.
// ---------------------------------------------------------------------------

function isNodeLike(value) {
  if (!value || typeof value !== 'object') return false;
  try {
    if (Array.isArray(value)) return true;
    if (typeof value.nodeType === 'number' || typeof value.tagName === 'string') return true;
    if (Array.isArray(value.childNodes)) return true;
    if (Object.prototype.hasOwnProperty.call(value, 'parentNode')) return true;
  } catch {
    return true;
  }
  return false;
}

function safeAreaWindowHint(source, width, height) {
  const rectWindow = (candidate) => {
    if (!candidate || typeof candidate !== 'object') return null;
    const w = readProp(candidate, 'windowWidth');
    const h = readProp(candidate, 'windowHeight');
    return typeof w === 'number' && Number.isFinite(w) && w > 0
      && typeof h === 'number' && Number.isFinite(h) && h > 0
      ? { width: w, height: h }
      : null;
  };
  const own = rectWindow(source);
  if (own) return own;
  const nested = rectWindow(readProp(source, 'safeArea'));
  if (nested) return nested;
  return typeof width === 'number' && Number.isFinite(width) && width > 0
    && typeof height === 'number' && Number.isFinite(height) && height > 0
    ? { width, height }
    : undefined;
}

/**
 * True when `source` declares any safe-area inset field: bare flat distances
 * `{ top, right, bottom, left }`, flat camel/kebab edges, `safeAreaInsets`,
 * `safeArea` (distances or a wx rect), `safe-area`, `insets`, a marked
 * `__isWxSafeAreaRect: true` rect, or a nested `env` bag carrying one. Bare
 * viewports `{ width, height, dpr }` and empty bags are false.
 */
export function hasSafeAreaInsetSource(source) {
  return selectSafeAreaCandidate(source, 0) !== null;
}

function hasSafeAreaEdgeField(obj) {
  if (!obj || typeof obj !== 'object') return false;
  for (const edge of SAFE_AREA_EDGES) {
    if (hasOwn(obj, edge) && readProp(obj, edge) !== undefined) return true;
    const camel = camelKeyForEdge(edge);
    if (hasOwn(obj, camel) && readProp(obj, camel) !== undefined) return true;
    const kebab = kebabKeyForEdge(edge);
    if (hasOwn(obj, kebab) && readProp(obj, kebab) !== undefined) return true;
  }
  return false;
}

function selectSafeAreaCandidate(source, depth) {
  if (!source || typeof source !== 'object' || depth > 3) return null;
  const direct = readProp(source, 'safeAreaInsets');
  if (direct && typeof direct === 'object' && !Array.isArray(direct) && hasSafeAreaEdgeField(direct)) {
    return direct;
  }
  const insets = readProp(source, 'insets');
  if (insets && typeof insets === 'object' && !Array.isArray(insets) && hasSafeAreaEdgeField(insets)) {
    return source;
  }
  const safeArea = readProp(source, 'safeArea');
  if (safeArea && typeof safeArea === 'object' && !Array.isArray(safeArea) && hasSafeAreaEdgeField(safeArea)) {
    return source;
  }
  const kebabSafeArea = readProp(source, 'safe-area');
  if (kebabSafeArea && typeof kebabSafeArea === 'object' && !Array.isArray(kebabSafeArea)
    && hasSafeAreaEdgeField(kebabSafeArea)) {
    return kebabSafeArea;
  }
  if (hasSafeAreaEdgeField(source)) return source;
  const nestedEnv = readProp(source, 'env');
  if (nestedEnv && typeof nestedEnv === 'object' && !Array.isArray(nestedEnv)) {
    return selectSafeAreaCandidate(nestedEnv, depth + 1);
  }
  return null;
}

/**
 * Read safe-area insets out of one source (explicit viewport, options bag,
 * host viewport / media state, env, or a wx `getSystemInfoSync()` result).
 *
 * Accepted shapes:
 *   - inset distances: bare `{ top, right, bottom, left }` (or camel/kebab
 *     keys), or wrapped under `safeAreaInsets` / `insets` / `safeArea` / `env`;
 *   - wx safe-area rect: `{ left, top, right, bottom }` nested under
 *     `safeArea` (or marked `__isWxSafeAreaRect: true`), derived against the
 *     window size from the source's own `windowWidth/windowHeight`, its
 *     `safeArea` rect window fields, or the caller's `width`/`height` hint.
 *
 * Returns a frozen `{ top, right, bottom, left }` or `null` when the source
 * carries no usable safe-area fields or cannot be normalized (fail closed: a
 * wx rect without a usable window size is rejected, never guessed, and an
 * empty bag returns null so later sources are still tried).
 */
const sourceInsetsMemo = new WeakMap();
const SOURCE_CACHE_DIRECT = 1;
const SOURCE_CACHE_CANDIDATE = 2;

const PLAIN_DISTANCE_KEYS = Object.freeze([
  'top', 'safeAreaInsetTop', 'safe-area-inset-top',
  'right', 'safeAreaInsetRight', 'safe-area-inset-right',
  'bottom', 'safeAreaInsetBottom', 'safe-area-inset-bottom',
  'left', 'safeAreaInsetLeft', 'safe-area-inset-left',
]);

function plainDistanceSnapshot(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) return null;
  if (hasOwn(obj, 'insets') || hasOwn(obj, 'safeArea') || obj[SAFE_AREA_RECT_MARK] === true) {
    return null;
  }
  const snap = new Array(24);
  let any = false;
  for (let k = 0; k < 12; k += 1) {
    const key = PLAIN_DISTANCE_KEYS[k];
    const v = obj[key];
    const own = hasOwn(obj, key);
    if (!isPrimitiveRaw(v) || (v !== undefined && !own)) return null;
    if (v !== undefined && own) any = true;
    snap[k * 2] = v;
    snap[k * 2 + 1] = own ? 1 : 0;
  }
  return any ? snap : null;
}

function snapshotEdgesMatch(obj, snap) {
  for (let i = 0; i < 4; i += 1) {
    const edge = SAFE_AREA_EDGES[i];
    for (let k = 0; k < 3; k += 1) {
      const key = k === 0 ? edge : (k === 1 ? EDGE_CAMEL[edge] : EDGE_KEBAB[edge]);
      const idx = (i * 3 + k) * 2;
      const v = obj[key];
      if (!isPrimitiveRaw(v) || !Object.is(v, snap[idx])) return false;
      if (hasOwn(obj, key) !== (snap[idx + 1] === 1)) return false;
    }
  }
  return true;
}

function isPlainObjectOrNullProto(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const proto = Object.getPrototypeOf(obj);
  return proto === Object.prototype || proto === null;
}

function cacheableInsetHolder(candidate) {
  if (!isPlainObjectOrNullProto(candidate) || candidate[SAFE_AREA_RECT_MARK] === true) return null;
  if (hasOwn(candidate, 'safeArea')) return null;
  if (hasOwn(candidate, 'insets')) {
    const desc = Object.getOwnPropertyDescriptor(candidate, 'insets');
    if (!desc || !('value' in desc) || !isPlainObjectOrNullProto(desc.value)) return null;
    if (!Object.is(candidate.insets, desc.value)) return null;
    return desc.value;
  }
  return candidate;
}

function dataDistanceSnapshot(holder) {
  if (!isPlainObjectOrNullProto(holder) || hasOwn(holder, 'insets') || hasOwn(holder, 'safeArea')) return null;
  const snap = new Array(24);
  let any = false;
  for (let k = 0; k < 12; k += 1) {
    const key = PLAIN_DISTANCE_KEYS[k];
    const desc = Object.getOwnPropertyDescriptor(holder, key);
    if (desc !== undefined) {
      if (!('value' in desc) || !isPrimitiveRaw(desc.value) || !Object.is(holder[key], desc.value)) return null;
      snap[k * 2] = desc.value;
      snap[k * 2 + 1] = 1;
      if (desc.value !== undefined) any = true;
    } else {
      if (holder[key] !== undefined) return null;
      snap[k * 2] = undefined;
      snap[k * 2 + 1] = 0;
    }
  }
  return any ? snap : null;
}

function candidateSnapshotMatches(candidate, holder, snap) {
  if (!isPlainObjectOrNullProto(candidate) || candidate[SAFE_AREA_RECT_MARK] === true) return false;
  if (cacheableInsetHolder(candidate) !== holder) return false;
  const next = dataDistanceSnapshot(holder);
  if (!next) return false;
  for (let i = 0; i < 24; i += 1) {
    if (!Object.is(next[i], snap[i])) return false;
  }
  return true;
}

function probeSourceInsetsMemo(source, width, height) {
  const entry = sourceInsetsMemo.get(source);
  if (!entry || !Object.is(entry.w, width) || !Object.is(entry.h, height)) return undefined;
  try {
    if (entry.kind === SOURCE_CACHE_DIRECT) {
      const proto = Object.getPrototypeOf(source);
      if (proto !== Object.prototype && proto !== null) return undefined;
      if (source.safeAreaInsets !== undefined || source.insets !== undefined
        || source.safeArea !== undefined || source['safe-area'] !== undefined
        || source[SAFE_AREA_RECT_MARK] === true
        || hasOwn(source, 'insets') || hasOwn(source, 'safeArea')) {
        return undefined;
      }
      if (!snapshotEdgesMatch(source, entry.snap)) return undefined;
      return entry.out;
    }
    if (entry.kind === SOURCE_CACHE_CANDIDATE) {
      if (selectSafeAreaCandidate(source, 0) !== entry.candidate) return undefined;
      if (!candidateSnapshotMatches(entry.candidate, entry.holder, entry.snap)) return undefined;
      return entry.out;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function storeSourceInsetsMemo(source, candidate, width, height, out) {
  try {
    if (candidate === source && source.safeAreaInsets === undefined
      && source.insets === undefined && source.safeArea === undefined
      && source['safe-area'] === undefined) {
      const snap = plainDistanceSnapshot(source);
      if (snap) sourceInsetsMemo.set(source, { kind: SOURCE_CACHE_DIRECT, w: width, h: height, snap, out });
      return;
    }
    const holder = cacheableInsetHolder(candidate);
    if (!holder) return;
    const snap = dataDistanceSnapshot(holder);
    if (snap && selectSafeAreaCandidate(source, 0) === candidate) {
      sourceInsetsMemo.set(source, { kind: SOURCE_CACHE_CANDIDATE, candidate, holder, w: width, h: height, snap, out });
    }
  } catch {
    return;
  }
}

export function readSafeAreaInsetsFromSource(source, width, height) {
  if (!source || typeof source !== 'object') return null;
  const hit = probeSourceInsetsMemo(source, width, height);
  if (hit !== undefined) return hit;
  const candidate = selectSafeAreaCandidate(source, 0);
  if (!candidate) return null;
  let hint = safeAreaWindowHint(candidate, width, height);
  if (!hint) hint = safeAreaWindowHint(source, width, height);
  try {
    const normalized = normalizeSafeAreaInsetsInput(candidate, hint);
    const out = Object.freeze({
      top: normalized.top,
      right: normalized.right,
      bottom: normalized.bottom,
      left: normalized.left,
    });
    storeSourceInsetsMemo(source, candidate, width, height, out);
    return out;
  } catch {
    storeSourceInsetsMemo(source, candidate, width, height, null);
    return null;
  }
}

/**
 * Resolve the live safe-area insets from an ordered list of candidate
 * sources (each an object or a thunk returning one, e.g. a host or wx
 * provider). The first source that declares safe-area fields and normalizes
 * wins, including an explicit all-zero source; a source that fails to
 * normalize (e.g. a wx rect without window geometry) is skipped so a later
 * leg can still supply real insets. No usable source yields the frozen
 * all-zero desktop default. Never throws.
 */
export function resolveSafeAreaInsets(sources, width, height) {
  if (!Array.isArray(sources)) {
    let source = sources;
    if (typeof sources === 'function') {
      try {
        source = sources();
      } catch {
        source = null;
      }
    }
    if (source && typeof source === 'object') {
      const insets = readSafeAreaInsetsFromSource(source, width, height);
      if (insets) return insets;
    }
    return ZERO_INSETS;
  }
  for (const entry of sources) {
    let source = entry;
    if (typeof entry === 'function') {
      try {
        source = entry();
      } catch {
        source = null;
      }
    }
    if (!source || typeof source !== 'object') continue;
    const insets = readSafeAreaInsetsFromSource(source, width, height);
    if (insets) return insets;
  }
  return ZERO_INSETS;
}

function normalizeInsetEdges(insets) {
  if (!insets || typeof insets !== 'object') return { top: 0, right: 0, bottom: 0, left: 0 };
  try {
    return normalizeSafeAreaInsetsInput(insets);
  } catch {
    return { top: 0, right: 0, bottom: 0, left: 0 };
  }
}

function copyViewportBase(viewport) {
  if (!viewport || typeof viewport !== 'object') return {};
  try {
    return { ...viewport };
  } catch {
    const out = {};
    for (const key of ['width', 'height', 'dpr', 'scrollX', 'scrollY']) {
      const value = readProp(viewport, key);
      if (value !== undefined) out[key] = value;
    }
    return out;
  }
}

/**
 * Return a NEW viewport object carrying the live safe-area insets in the
 * shape the kernel resolver reads: `safeAreaInsets`, the flat camel/kebab
 * edge keys and a nested `env` bag mirroring them. The input viewport is
 * never mutated. Per edge, a finite non-negative inset already present on
 * the viewport wins; the live insets fill the rest. Non-inset viewport
 * fields (width/height/dpr/scrollX/scrollY) are preserved verbatim.
 */
export function applySafeAreaInsetsToViewport(viewport, insets) {
  const out = copyViewportBase(viewport);
  const live = normalizeInsetEdges(insets);
  const own = readProp(out, 'safeAreaInsets');
  if (own && typeof own === 'object' && !Array.isArray(own)) {
    const t = readProp(own, 'top');
    if (typeof t === 'number' && Number.isFinite(t)) live.top = t > 0 ? t : 0;
    const r = readProp(own, 'right');
    if (typeof r === 'number' && Number.isFinite(r)) live.right = r > 0 ? r : 0;
    const b = readProp(own, 'bottom');
    if (typeof b === 'number' && Number.isFinite(b)) live.bottom = b > 0 ? b : 0;
    const l = readProp(own, 'left');
    if (typeof l === 'number' && Number.isFinite(l)) live.left = l > 0 ? l : 0;
  }
  const frozenInsets = Object.freeze(live);
  const t = frozenInsets.top;
  const r = frozenInsets.right;
  const b = frozenInsets.bottom;
  const l = frozenInsets.left;
  const baseEnv = readProp(out, 'env');
  const env = baseEnv && typeof baseEnv === 'object' && !Array.isArray(baseEnv)
    ? { ...baseEnv }
    : {};
  env.safeAreaInsets = frozenInsets;
  env.safeAreaInsetTop = t;
  env.safeAreaInsetRight = r;
  env.safeAreaInsetBottom = b;
  env.safeAreaInsetLeft = l;
  env['safe-area-inset-top'] = t;
  env['safe-area-inset-right'] = r;
  env['safe-area-inset-bottom'] = b;
  env['safe-area-inset-left'] = l;
  out.safeAreaInsets = frozenInsets;
  out.safeAreaInsetTop = t;
  out.safeAreaInsetRight = r;
  out.safeAreaInsetBottom = b;
  out.safeAreaInsetLeft = l;
  out['safe-area-inset-top'] = t;
  out['safe-area-inset-right'] = r;
  out['safe-area-inset-bottom'] = b;
  out['safe-area-inset-left'] = l;
  out.env = env;
  return out;
}

const SAFE_AREA_RESOLVE_ENTRY_POINTS = Object.freeze([
  'resolveTree', 'resolveDirty', 'resolveNode', 'resolvePseudo',
]);

/**
 * Wrap a (possibly frozen) style resolver in a non-mutating carrier that
 * injects the live safe-area insets into every resolve call's viewport.
 *
 * `options.getInsets()` returns the live `{ top, right, bottom, left }`
 * insets (e.g. the boot's `safeAreaInsets`); `options.getViewport()` returns
 * the live boot viewport (e.g. `viewportWithSafeArea()`) used when a call's
 * options carry no viewport. When a call's options DO carry a viewport (the
 * runtime's normalized `{ width, height, scrollX, scrollY, dpr }`), a copy
 * enriched with the live insets is passed; the caller's viewport object is
 * never mutated, and a missing viewport is never fabricated as 0x0 (a call
 * with neither an options viewport nor a `getViewport` provider is forwarded
 * untouched, keeping the fail-closed zero-inset contract).
 *
 * The wrapped resolver object itself is never written to, so a frozen
 * `createStyleKernelResolverView` is safe to wrap.
 */
export function createSafeAreaResolverCarrier(resolver, options = {}) {
  if (!resolver || (typeof resolver !== 'object' && typeof resolver !== 'function')) {
    throw new TypeError('createSafeAreaResolverCarrier: resolver must be an object');
  }
  const opts = options && typeof options === 'object' ? options : {};
  const readInsets = typeof options === 'function'
    ? options
    : (typeof opts.getInsets === 'function'
      ? opts.getInsets
      : (typeof opts.readInsets === 'function' ? opts.readInsets : null));
  const getViewport = typeof opts.getViewport === 'function' ? opts.getViewport : null;

  const liveInsets = () => {
    let raw = null;
    if (readInsets) {
      try {
        raw = readInsets();
      } catch {
        raw = null;
      }
    }
    return normalizeInsetEdges(raw);
  };

  const baseViewportWithInsets = () => {
    if (!getViewport) return null;
    let viewport = null;
    try {
      viewport = getViewport();
    } catch {
      viewport = null;
    }
    if (!viewport || typeof viewport !== 'object') return null;
    return applySafeAreaInsetsToViewport(viewport, liveInsets());
  };

  const inject = (name, args) => {
    const insets = liveInsets();
    const out = args.slice();
    for (let i = 1; i < out.length; i += 1) {
      const arg = out[i];
      if (!arg || typeof arg !== 'object' || Array.isArray(arg) || isNodeLike(arg)) continue;
      const viewport = readProp(arg, 'viewport');
      if (viewport && typeof viewport === 'object' && !Array.isArray(viewport)) {
        out[i] = { ...arg, viewport: applySafeAreaInsetsToViewport(viewport, insets) };
        return out;
      }
    }
    const baseViewport = baseViewportWithInsets();
    if (!baseViewport) return out;
    const last = out.length > 1 ? out[out.length - 1] : undefined;
    if (last && typeof last === 'object' && !Array.isArray(last) && !isNodeLike(last)) {
      out[out.length - 1] = { ...last, viewport: baseViewport };
      return out;
    }
    if (SAFE_AREA_RESOLVE_ENTRY_POINTS.includes(name)) out.push({ viewport: baseViewport });
    return out;
  };

  const carrier = {};
  const keys = [];
  const seenKeys = new Set();
  const collect = (target) => {
    if (!target || (typeof target !== 'object' && typeof target !== 'function')) return;
    let names = [];
    try {
      names = Object.keys(target);
    } catch {
      names = [];
    }
    for (const name of names) {
      if (!seenKeys.has(name)) {
        seenKeys.add(name);
        keys.push(name);
      }
    }
  };
  collect(resolver);
  try {
    collect(Object.getPrototypeOf(resolver));
  } catch {
    // Prototype inspection is best-effort; own keys already collected.
  }
  for (const name of SAFE_AREA_RESOLVE_ENTRY_POINTS) {
    if (!seenKeys.has(name)) {
      seenKeys.add(name);
      keys.push(name);
    }
  }
  for (const key of keys) {
    let descriptor = null;
    try {
      descriptor = Object.getOwnPropertyDescriptor(resolver, key);
    } catch {
      descriptor = null;
    }
    let isGetter = descriptor ? typeof descriptor.get === 'function' : false;
    let value = null;
    if (descriptor && typeof descriptor.value === 'function') value = descriptor.value;
    else if (!descriptor || isGetter) {
      try {
        const member = resolver[key];
        if (typeof member === 'function') value = member;
      } catch {
        value = null;
      }
    }
    if (value === null && isGetter) {
      Object.defineProperty(carrier, key, {
        enumerable: true,
        configurable: false,
        get: () => resolver[key],
      });
      continue;
    }
    if (value !== null) {
      const fn = value;
      Object.defineProperty(carrier, key, {
        enumerable: true,
        configurable: false,
        writable: false,
        value: (...args) => fn.apply(resolver, inject(key, args)),
      });
      continue;
    }
    if (typeof descriptor === 'object' && descriptor !== null && 'value' in descriptor) {
      Object.defineProperty(carrier, key, {
        enumerable: true,
        configurable: false,
        get: () => resolver[key],
      });
    }
  }
  Object.defineProperty(carrier, 'kernelFacade', {
    enumerable: false,
    configurable: false,
    writable: false,
    value: resolver,
  });
  return carrier;
}
