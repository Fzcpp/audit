// Safe-area insets (CSS `env(safe-area-inset-*)`): single source of truth
// for the four ENV bits, the edge/name tables, input normalization and
// reads. Both `env-state.mjs` (resolver + state) and
// `dependency-tracker.mjs` (dependency scanner) import from here so the
// resolver and the scanner can never drift apart.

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

const UNCACHEABLE_RAW = Object.freeze({ uncacheable: true });
const ZERO_INSETS = Object.freeze({ top: 0, right: 0, bottom: 0, left: 0 });

let insetValueMemo = new WeakMap();
let insetsMemo = new WeakMap();
let safeAreaPassDepth = 0;
let safeAreaEdgePassCache = null;
let safeAreaInsetsPassCache = null;

function camelKeyForEdge(edge) {
  if (hasOwn(EDGE_CAMEL, edge)) return EDGE_CAMEL[edge];
  const s = String(edge);
  if (!s) return '';
  return `safeAreaInset${s[0].toUpperCase()}${s.slice(1)}`;
}

function kebabKeyForEdge(edge) {
  if (hasOwn(EDGE_KEBAB, edge)) return EDGE_KEBAB[edge];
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
  return undefined;
}

function isPrimitiveRaw(raw) {
  return raw === undefined || raw === null || typeof raw !== 'object' && typeof raw !== 'function';
}

function positiveFiniteOrZero(raw) {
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

function camelToKebab(name) {
  return String(name).replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

export function safeAreaEdgeForEnvName(name) {
  if (typeof name !== 'string') return null;
  const kebab = camelToKebab(name.trim()).replace(/_/g, '-').toLowerCase();
  return hasOwn(SAFE_AREA_ENV_TO_EDGE, kebab) ? SAFE_AREA_ENV_TO_EDGE[kebab] : null;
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
  const cacheable = isPrimitiveRaw(raw);
  const safeRaw = cacheable ? raw : UNCACHEABLE_RAW;
  let perEnv = insetValueMemo.get(env);
  const cached = perEnv ? perEnv[edge] : undefined;
  if (cached && cacheable && cached.raw === safeRaw) return cached.value;
  const value = raw === undefined ? 0 : positiveFiniteOrZero(raw);
  if (!perEnv) {
    perEnv = Object.create(null);
    insetValueMemo.set(env, perEnv);
  }
  perEnv[edge] = { raw: safeRaw, value };
  return value;
}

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

export function normalizeSafeAreaEdge(value, label) {
  const edge = safeAreaEdgeForEnvName(typeof value === 'string' ? value : '');
  if (edge) return edge;
  const v = String(value).trim().toLowerCase();
  if (SAFE_AREA_EDGES.includes(v)) return v;
  throw new RangeError(`${label}: expected one of top|right|bottom|left (or safe-area-inset-*), got ${String(value)}`);
}

const SAFE_AREA_RECT_MARK = '__isWxSafeAreaRect';

export function normalizeSafeAreaInsetsInput(input, windowHint) {
  const out = { top: 0, right: 0, bottom: 0, left: 0 };
  if (input === undefined || input === null) return out;
  if (typeof input !== 'object') {
    throw new TypeError(`safeAreaInsets: expected an object { top, right, bottom, left }, got ${String(input)}`);
  }
  const fromRect = (rect, winW, winH) => {
    // wx `getSystemInfoSync().safeArea` reports the safe rect's own
    // left/top/right/bottom edges. The window size is NOT in the rect:
    // right/bottom insets are only derivable when the window size is known.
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
  };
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
    const derived = fromRect(rectCandidate, winW, winH);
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
    const camel = `safeAreaInset${edge[0].toUpperCase()}${edge.slice(1)}`;
    const kebab = `safe-area-inset-${edge}`;
    let raw;
    if (hasOwn(source, edge) && source[edge] !== undefined) raw = source[edge];
    else if (hasOwn(source, camel) && source[camel] !== undefined) raw = source[camel];
    else if (hasOwn(source, kebab) && source[kebab] !== undefined) raw = source[kebab];
    else continue;
    out[edge] = nonNegative(raw, `safeAreaInsets.${edge}`);
  }
  return out;
}

export function getSafeAreaInset(env, edgeOrName) {
  const edge = normalizeSafeAreaEdge(edgeOrName, 'safeAreaInset');
  return readSafeAreaInset(env, edge);
}

export function getSafeAreaInsets(env) {
  if (!env || typeof env !== 'object') return ZERO_INSETS;
  if (safeAreaPassDepth > 0 && safeAreaInsetsPassCache) {
    const passHit = safeAreaInsetsPassCache.get(env);
    if (passHit) return passHit.out;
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
    if (safeAreaPassDepth > 0 && safeAreaInsetsPassCache) {
      safeAreaInsetsPassCache.set(env, {
        rawTop,
        rawRight,
        rawBottom,
        rawLeft,
        out: cached.out,
      });
    }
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
  if (safeAreaPassDepth > 0 && safeAreaInsetsPassCache) {
    safeAreaInsetsPassCache.set(env, {
      rawTop,
      rawRight,
      rawBottom,
      rawLeft,
      out,
    });
  }
  return out;
}
