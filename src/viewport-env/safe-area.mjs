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

function hasOwn(obj, key) {
  return obj != null && Object.prototype.hasOwnProperty.call(obj, key);
}

function camelToKebab(name) {
  return String(name).replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

export function safeAreaEdgeForEnvName(name) {
  if (typeof name !== 'string') return null;
  const kebab = camelToKebab(name.trim()).replace(/_/g, '-').toLowerCase();
  return hasOwn(SAFE_AREA_ENV_TO_EDGE, kebab) ? SAFE_AREA_ENV_TO_EDGE[kebab] : null;
}

export function readSafeAreaInset(env, edge) {
  if (!env || typeof env !== 'object') return 0;
  const camel = `safeAreaInset${edge[0].toUpperCase()}${edge.slice(1)}`;
  const kebab = `safe-area-inset-${edge}`;
  let raw;
  if (hasOwn(env, camel) && env[camel] !== undefined) raw = env[camel];
  else if (hasOwn(env, kebab) && env[kebab] !== undefined) raw = env[kebab];
  else if (env.safeAreaInsets && typeof env.safeAreaInsets === 'object'
    && hasOwn(env.safeAreaInsets, edge) && env.safeAreaInsets[edge] !== undefined) {
    raw = env.safeAreaInsets[edge];
  } else if (env.safeArea && typeof env.safeArea === 'object'
    && hasOwn(env.safeArea, edge) && env.safeArea[edge] !== undefined) {
    raw = env.safeArea[edge];
  } else if (env.safeArea && typeof env.safeArea === 'object'
    && hasOwn(env.safeArea, kebab) && env.safeArea[kebab] !== undefined) {
    raw = env.safeArea[kebab];
  } else {
    return 0;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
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
  const out = {};
  for (const edge of SAFE_AREA_EDGES) out[edge] = readSafeAreaInset(env, edge);
  return Object.freeze(out);
}
