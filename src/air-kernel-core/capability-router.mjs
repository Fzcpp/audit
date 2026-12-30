/**
 * Pure JS capability / feature router for the unified core vs. legacy table
 * routing contract.
 *
 * The unified persistent core (`audit_core.wasm`, ADR-030) is expected to
 * export a `air_core_capabilities() -> u32` probe next to
 * `air_core_abi_version()`. Until that Rust export lands, this module is the
 * JS-side contract: it parses a caller-supplied u32 bitmask (or reads the
 * export when the host already provides one), knows which bit gates which
 * namespace, and decides per namespace whether a caller may use the core
 * table or must stay on the legacy table.
 *
 * Namespaces (export prefixes in the unified core / per-kernel dist artifacts
 * under `crates/<crate>/dist/`):
 *   - `layout`  -> `air_layout_*`  (audit-layout-kernel)
 *   - `style`   -> `air_style_*`   (audit-style-kernel)
 *   - `render`  -> `air_render_*`  (unified core render namespace)
 *   - `font`    -> `fs_*`          (audit-font-shaper)
 *
 * Fail-closed contract:
 *   - An unknown namespace never routes to the core: `canUseCore` returns
 *     `false` and `route` returns the legacy table (or `null` when no legacy
 *     table was registered for that namespace).
 *   - An invalid bitmask (non-number, non-integer, negative, above u32,
 *     NaN/Infinity, bigint, or a mask carrying bits outside `KNOWN_MASK`)
 *     throws `CapabilityRouterError` from every entry point that accepts a
 *     mask. Unknown bits are rejected rather than masked off, so a forged or
 *     future-version mask can never silently widen routing.
 *   - bit 0 is reserved and must be 0 in a valid mask (see `CORE_CAP`).
 *   - Hostile property reads (throwing getters on caller-supplied
 *     capabilities/exports/options/tables objects) are wrapped into
 *     `CapabilityRouterError` with the original error preserved as `cause`;
 *     no raw getter error escapes this module's entry points.
 *   - Forced modes are validated at construction; `forced: 'core'` still
 *     requires the namespace bit to be set ("force" means "trust the
 *     capability probe, never fall back to legacy probing heuristics" for
 *     tests, it does not invent capabilities the core did not advertise).
 *
 * This module performs no I/O, no wasm instantiation and no `node:` imports:
 * namespace tables are opaque caller-supplied values (bridge instances,
 * export objects, handler maps, ...). It is safe for browser, Node and
 * WeChat mini-game bundles. No runtime wiring: callers opt in explicitly.
 */

export const CORE_CAP = Object.freeze({
  /** Reserved. Must be 0 in every valid mask; a set reserved bit is invalid. */
  RESERVED: 1 << 0,
  /** Unified core provides the `air_layout_*` namespace. */
  LAYOUT: 1 << 1,
  /** Unified core provides the `air_style_*` namespace. */
  STYLE: 1 << 2,
  /** Unified core provides the `air_render_*` namespace. */
  RENDER: 1 << 3,
  /** Unified core provides the `fs_*` (font-shaper) namespace. */
  FONT: 1 << 4,
  /** All four namespaces share one linear memory. */
  SHARED_MEMORY: 1 << 5,
  /** Zero-copy shared input arena is available on the core. */
  ZERO_COPY_ARENA: 1 << 6,
});

/** Every bit this router revision understands. Bits outside this mask are invalid. */
export const CORE_KNOWN_MASK = Object.freeze(
  CORE_CAP.LAYOUT
  | CORE_CAP.STYLE
  | CORE_CAP.RENDER
  | CORE_CAP.FONT
  | CORE_CAP.SHARED_MEMORY
  | CORE_CAP.ZERO_COPY_ARENA,
);

/** Namespace -> capability bit that gates it. */
export const CORE_NAMESPACE_CAP = Object.freeze({
  layout: CORE_CAP.LAYOUT,
  style: CORE_CAP.STYLE,
  render: CORE_CAP.RENDER,
  font: CORE_CAP.FONT,
});

export const CORE_NAMESPACES = Object.freeze(Object.keys(CORE_NAMESPACE_CAP));

/** Namespace -> wasm export prefix (as found in the per-kernel dist artifacts). */
export const CORE_NAMESPACE_PREFIX = Object.freeze({
  layout: 'air_layout_',
  style: 'air_style_',
  render: 'air_render_',
  font: 'fs_',
});

// ---------------------------------------------------------------------------
// Core ABI v2 capability profile (M199 §1.1 / §7-§8, dual-artifact window).
// v1 constants above stay the default until cutover; callers opt into v2
// with `{ abi: 2 }` on any mask/router entry point.
//   bit7 CAP_TEXT 0x80, bit8 CAP_HIT_TEST 0x100, bit9 CAP_SVG 0x200,
//   bit10 CAP_ANIM 0x400, bit11 CAP_RENDER_EXT 0x800; KNOWN_MASK 0xffe.
// ---------------------------------------------------------------------------
export const CORE_CAP_V2 = Object.freeze({
  ...CORE_CAP,
  TEXT: 0x80,
  HIT_TEST: 0x100,
  SVG: 0x200,
  ANIM: 0x400,
  RENDER_EXT: 0x800,
});

/** Every bit the v2 router profile understands (bits 1..11 = 0xffe). */
export const CORE_KNOWN_MASK_V2 = 0xffe;

/** Namespace -> capability bit that gates it under core ABI v2. */
export const CORE_NAMESPACE_CAP_V2 = Object.freeze({
  ...CORE_NAMESPACE_CAP,
  hit: CORE_CAP_V2.HIT_TEST,
  svg: CORE_CAP_V2.SVG,
  anim: CORE_CAP_V2.ANIM,
});

export const CORE_NAMESPACES_V2 = Object.freeze(Object.keys(CORE_NAMESPACE_CAP_V2));

/** Namespace -> wasm export prefix under core ABI v2. */
export const CORE_NAMESPACE_PREFIX_V2 = Object.freeze({
  ...CORE_NAMESPACE_PREFIX,
  hit: 'air_hit_',
  svg: 'air_svg_',
  anim: 'air_anim_',
});

// ---------------------------------------------------------------------------
// Core ABI v3 capability profile (M251). Additive over v2: bit 12
// CAP_ARENA_HANDOFF 0x1000 (`0x1ffe` known mask) gates the 7 `air_arena_*`
// handoff registry exports as the `arena` namespace (prefix `air_arena_`).
// ---------------------------------------------------------------------------
export const CORE_CAP_V3 = Object.freeze({
  ...CORE_CAP_V2,
  ARENA_HANDOFF: 0x1000,
});

/** Every bit the v3 router profile understands (bits 1..12 = 0x1ffe). */
export const CORE_KNOWN_MASK_V3 = 0x1ffe;

/** Namespace -> capability bit that gates it under core ABI v3. */
export const CORE_NAMESPACE_CAP_V3 = Object.freeze({
  ...CORE_NAMESPACE_CAP_V2,
  arena: CORE_CAP_V3.ARENA_HANDOFF,
});

export const CORE_NAMESPACES_V3 = Object.freeze(Object.keys(CORE_NAMESPACE_CAP_V3));

/** Namespace -> wasm export prefix under core ABI v3. */
export const CORE_NAMESPACE_PREFIX_V3 = Object.freeze({
  ...CORE_NAMESPACE_PREFIX_V2,
  arena: 'air_arena_',
});

// ---------------------------------------------------------------------------
// Core ABI v4 capability profile (M367, M375, M348 survey). Additive over
// v3: bit 13 CAP_RENDER_FILTERS_GROUPS 0x2000 (13 S2e render filters/groups
// exports, M297) and bit 14 CAP_RENDER_RESOURCES 0x4000 (5 S2d resources /
// image-item exports, M335). Known mask 0x7ffe. Both are feature bits, not
// namespace bits: CORE_NAMESPACE_CAP_V4 keeps the v3 eight namespaces.
// ---------------------------------------------------------------------------
export const CORE_CAP_V4 = Object.freeze({
  ...CORE_CAP_V3,
  RENDER_FILTERS_GROUPS: 0x2000,
  RENDER_RESOURCES: 0x4000,
});

/** Every bit the v4 router profile understands (bits 1..14 = 0x7ffe). */
export const CORE_KNOWN_MASK_V4 = 0x7ffe;

/** Namespace -> capability bit that gates it under core ABI v4. */
export const CORE_NAMESPACE_CAP_V4 = Object.freeze({
  ...CORE_NAMESPACE_CAP_V3,
});

export const CORE_NAMESPACES_V4 = Object.freeze(Object.keys(CORE_NAMESPACE_CAP_V4));

/** Namespace -> wasm export prefix under core ABI v4. */
export const CORE_NAMESPACE_PREFIX_V4 = Object.freeze({
  ...CORE_NAMESPACE_PREFIX_V3,
});

// ---------------------------------------------------------------------------
// Core ABI v5 capability profile (M396, M418, M439, M456). Additive over v4:
// bit 15 CAP_RENDER_S2F_CONTEXT 0x8000 (4 S2f render abi-v6 exports, M378),
// bit 16 CAP_RENDER_S2I_INSTANCE_RANGE 0x10000 (3 S2i Stage B render abi-v7
// exports, M381), bit 17 CAP_RENDER_GEOM_CLIP 0x20000 (2 GEOM-1 render
// abi-v8 exports, M390), bit 18 CAP_LAYOUT_TEXT 0x40000 (5 layout
// text-layout-v1 exports, M389), bit 19 CAP_STYLE_SELECTOR_PARSE 0x80000
// (8 style selector-parse exports, M392), bit 20 CAP_SVG_QUERY 0x100000
// (6 SVG svg-query exports, M393), bit 21 CAP_FONT_ATLAS_PLAN 0x200000
// (3 font-shaper atlas-plan exports, M395), bit 22 CAP_RENDER_FILTER_MATRIX
// 0x400000 (3 COMP-1 render abi-v9 exports, M415), bit 23
// CAP_RENDER_BG_GEOMETRY 0x800000 (3 GEOM-2 render abi-v10 exports, M424),
// bit 24 CAP_LAYOUT_STICKY_V1 0x1000000 (4 layout sticky-v1 exports, M423)
// and bit 25 CAP_STYLE_SELECTOR_QUERY 0x2000000 (5 style selector-query
// exports, M432). Known mask 0x3fffffe. All eleven are feature bits, not
// namespace bits: CORE_NAMESPACE_CAP_V5 keeps the v4 eight namespaces
// (ABI.md §13.3).
// ---------------------------------------------------------------------------
export const CORE_CAP_V5 = Object.freeze({
  ...CORE_CAP_V4,
  RENDER_S2F_CONTEXT: 0x8000,
  RENDER_S2I_INSTANCE_RANGE: 0x10000,
  RENDER_GEOM_CLIP: 0x20000,
  LAYOUT_TEXT: 0x40000,
  STYLE_SELECTOR_PARSE: 0x80000,
  SVG_QUERY: 0x100000,
  FONT_ATLAS_PLAN: 0x200000,
  RENDER_FILTER_MATRIX: 0x400000,
  RENDER_BG_GEOMETRY: 0x800000,
  LAYOUT_STICKY_V1: 0x1000000,
  STYLE_SELECTOR_QUERY: 0x2000000,
});

/** Every bit the v5 router profile understands (bits 1..25 = 0x3fffffe). */
export const CORE_KNOWN_MASK_V5 = 0x3fffffe;

/** Namespace -> capability bit that gates it under core ABI v5. */
export const CORE_NAMESPACE_CAP_V5 = Object.freeze({
  ...CORE_NAMESPACE_CAP_V4,
});

export const CORE_NAMESPACES_V5 = Object.freeze(Object.keys(CORE_NAMESPACE_CAP_V5));

/** Namespace -> wasm export prefix under core ABI v5. */
export const CORE_NAMESPACE_PREFIX_V5 = Object.freeze({
  ...CORE_NAMESPACE_PREFIX_V4,
});

export const CORE_CAPABILITY_PROFILES = Object.freeze({
  1: Object.freeze({
    abi: 1,
    cap: CORE_CAP,
    knownMask: CORE_KNOWN_MASK,
    namespaceCap: CORE_NAMESPACE_CAP,
    namespaces: CORE_NAMESPACES,
    namespacePrefix: CORE_NAMESPACE_PREFIX,
  }),
  2: Object.freeze({
    abi: 2,
    cap: CORE_CAP_V2,
    knownMask: CORE_KNOWN_MASK_V2,
    namespaceCap: CORE_NAMESPACE_CAP_V2,
    namespaces: CORE_NAMESPACES_V2,
    namespacePrefix: CORE_NAMESPACE_PREFIX_V2,
  }),
  3: Object.freeze({
    abi: 3,
    cap: CORE_CAP_V3,
    knownMask: CORE_KNOWN_MASK_V3,
    namespaceCap: CORE_NAMESPACE_CAP_V3,
    namespaces: CORE_NAMESPACES_V3,
    namespacePrefix: CORE_NAMESPACE_PREFIX_V3,
  }),
  4: Object.freeze({
    abi: 4,
    cap: CORE_CAP_V4,
    knownMask: CORE_KNOWN_MASK_V4,
    namespaceCap: CORE_NAMESPACE_CAP_V4,
    namespaces: CORE_NAMESPACES_V4,
    namespacePrefix: CORE_NAMESPACE_PREFIX_V4,
  }),
  5: Object.freeze({
    abi: 5,
    cap: CORE_CAP_V5,
    knownMask: CORE_KNOWN_MASK_V5,
    namespaceCap: CORE_NAMESPACE_CAP_V5,
    namespaces: CORE_NAMESPACES_V5,
    namespacePrefix: CORE_NAMESPACE_PREFIX_V5,
  }),
});

export function resolveCapabilityProfile(abi) {
  const key = abi === undefined || abi === null ? 1 : abi;
  if (key !== 1 && key !== 2 && key !== 3 && key !== 4 && key !== 5) {
    throw new CapabilityRouterError(
      `unsupported capability profile abi ${describeValue(abi)} (expected 1, 2, 3, 4 or 5)`,
      CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
      { abi },
    );
  }
  return CORE_CAPABILITY_PROFILES[key];
}

export const CORE_ROUTER_MODE = Object.freeze({
  AUTO: 'auto',
  CORE: 'core',
  LEGACY: 'legacy',
});

export const CORE_ROUTE = Object.freeze({
  CORE: 'core',
  LEGACY: 'legacy',
});

export const CAPABILITY_ROUTER_ERROR = Object.freeze({
  INVALID_CAPABILITIES: 'CAPABILITY_ROUTER_INVALID_CAPABILITIES',
  INVALID_OPTIONS: 'CAPABILITY_ROUTER_INVALID_OPTIONS',
  INVALID_MODE: 'CAPABILITY_ROUTER_INVALID_MODE',
  INVALID_TABLES: 'CAPABILITY_ROUTER_INVALID_TABLES',
  UNKNOWN_NAMESPACE: 'CAPABILITY_ROUTER_UNKNOWN_NAMESPACE',
  CAPABILITIES_UNAVAILABLE: 'CAPABILITY_ROUTER_CAPABILITIES_UNAVAILABLE',
});

export class CapabilityRouterError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'CapabilityRouterError';
    this.code = code;
    const detailObject = details && typeof details === 'object' ? { ...details } : {};
    this.details = Object.freeze(detailObject);
    if (detailObject.cause !== undefined) this.cause = detailObject.cause;
  }
}

const OWN = Object.prototype.hasOwnProperty;

// ---------------------------------------------------------------------------
// Bitmask validation / parsing
// ---------------------------------------------------------------------------

function safeIsArray(value) {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function describeValue(value) {
  if (value === null) return 'null';
  if (typeof value === 'number') return `number ${String(value)}`;
  if (typeof value === 'bigint') return `bigint ${String(value)}`;
  if (safeIsArray(value)) return 'array';
  return typeof value;
}

function errorMessage(err) {
  try {
    return err && err.message ? err.message : String(err);
  } catch {
    try {
      return String(err);
    } catch {
      return 'unprintable error';
    }
  }
}

/**
 * Read one property without letting a hostile getter's raw error escape:
 * any throw becomes a `CapabilityRouterError` (original kept as `cause`).
 */
function readProperty(obj, key, label, code) {
  try {
    return obj[key];
  } catch (err) {
    throw new CapabilityRouterError(
      `${label}: reading property ${JSON.stringify(key)} threw: ${errorMessage(err)}`,
      code,
      { cause: err },
    );
  }
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object') return false;
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch (err) {
    throw new CapabilityRouterError(
      `options probe threw: ${errorMessage(err)}`,
      CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
      { cause: err },
    );
  }
}

function assertPlainOptions(value, label) {
  if (value === undefined) return {};
  if (!isPlainObject(value)) {
    throw new CapabilityRouterError(
      `${label} must be a plain options object, got ${describeValue(value)}`,
      CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
      {},
    );
  }
  return value;
}

function readOwnProperty(obj, key, label, code) {
  let has;
  try {
    has = OWN.call(obj, key);
  } catch (err) {
    throw new CapabilityRouterError(
      `${label}: reading property ${JSON.stringify(key)} threw: ${errorMessage(err)}`,
      code,
      { cause: err },
    );
  }
  return has ? readProperty(obj, key, label, code) : undefined;
}

function profileFromOptions(options, label = 'options') {
  if (options === undefined || options === null) return resolveCapabilityProfile(1);
  if (typeof options !== 'object' || safeIsArray(options)) {
    throw new CapabilityRouterError(
      `${label} must be an object`,
      CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
      {},
    );
  }
  const abi = readOwnProperty(options, 'abi', `${label} abi`, CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS);
  return resolveCapabilityProfile(abi);
}

/**
 * Validate a raw `air_core_capabilities` value.
 *
 * @param {unknown} value candidate u32 bitmask
 * @param {{abi?: 1|2|3|4|5}} [options] ABI profile (default 1: known mask 0x7e)
 * @returns {number} the mask as an unsigned 32-bit integer
 * @throws {CapabilityRouterError} `CAPABILITY_ROUTER_INVALID_CAPABILITIES`
 *   when the value is not a u32 integer, sets the reserved bit, or carries
 *   bits outside the profile's known mask.
 */
export function validateCapabilities(value, options = {}) {
  const profile = profileFromOptions(options);
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new CapabilityRouterError(
      `air_core_capabilities must be a uint32 integer, got ${describeValue(value)}`,
      CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
      { capabilities: value },
    );
  }
  const mask = value >>> 0;
  if ((mask & profile.cap.RESERVED) !== 0) {
    throw new CapabilityRouterError(
      `air_core_capabilities sets the reserved bit 0 (mask ${mask}); reserved bits must be 0`,
      CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
      { capabilities: mask, reservedBit: true },
    );
  }
  const unknown = (mask & ~profile.knownMask) >>> 0;
  if (unknown !== 0) {
    throw new CapabilityRouterError(
      `air_core_capabilities carries unknown bits ${unknown.toString(16)} (mask ${mask}); refusing to route on an unrecognised mask`,
      CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
      { capabilities: mask, unknownBits: unknown },
    );
  }
  return mask;
}

/** Non-throwing twin of {@link validateCapabilities}. */
export function isValidCapabilities(value, options = {}) {
  try {
    validateCapabilities(value, options);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read the capability mask from a wasm exports-like object exposing
 * `air_core_capabilities()`. Throws fail-closed when the export is missing,
 * is not a function, throws, or returns an invalid mask.
 */
export function readCapabilitiesFromExports(exportsObj, options = {}) {
  const profile = profileFromOptions(options);
  if (
    !exportsObj
    || (typeof exportsObj !== 'object' && typeof exportsObj !== 'function')
  ) {
    throw new CapabilityRouterError(
      'cannot read air_core_capabilities: exports object is missing',
      CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE,
      {},
    );
  }
  const fn = readProperty(
    exportsObj,
    'air_core_capabilities',
    'cannot read air_core_capabilities export',
    CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE,
  );
  if (typeof fn !== 'function') {
    throw new CapabilityRouterError(
      'cannot read air_core_capabilities: export is missing (legacy artifact?)',
      CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE,
      {},
    );
  }
  let raw;
  try {
    raw = fn.call(exportsObj);
  } catch (err) {
    throw new CapabilityRouterError(
      `air_core_capabilities() threw: ${errorMessage(err)}`,
      CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE,
      { cause: err },
    );
  }
  return validateCapabilities(raw, { abi: profile.abi });
}

/**
 * Resolve a capabilities input into a validated mask. Accepts: a u32
 * number, an exports-like object with `air_core_capabilities()`, or a
 * `{ capabilities }` / `{ airCoreCapabilities }` wrapper holding either.
 */
export function resolveCapabilities(input, options = {}) {
  const profile = profileFromOptions(options);
  const profileOptions = { abi: profile.abi };
  if (typeof input === 'number') return validateCapabilities(input, profileOptions);
  if (input && typeof input === 'object') {
    const probe = readProperty(
      input,
      'air_core_capabilities',
      'cannot read air_core_capabilities export',
      CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE,
    );
    if (typeof probe === 'function') {
      return readCapabilitiesFromExports(input, profileOptions);
    }
    const capabilities = readOwnProperty(
      input,
      'capabilities',
      'cannot read capabilities wrapper',
      CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
    );
    if (capabilities !== undefined) return resolveCapabilities(capabilities, profileOptions);
    const airCoreCapabilities = readOwnProperty(
      input,
      'airCoreCapabilities',
      'cannot read capabilities wrapper',
      CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
    );
    if (airCoreCapabilities !== undefined) return resolveCapabilities(airCoreCapabilities, profileOptions);
  }
  throw new CapabilityRouterError(
    `capabilities must be a uint32 mask or an exports object with air_core_capabilities(), got ${describeValue(input)}`,
    CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
    { capabilities: input },
  );
}

// ---------------------------------------------------------------------------
// Namespace helpers
// ---------------------------------------------------------------------------

/** True when `namespace` is one of the known core namespaces for the profile. */
export function isKnownNamespace(namespace, options = {}) {
  const profile = profileFromOptions(options);
  return typeof namespace === 'string' && OWN.call(profile.namespaceCap, namespace);
}

/**
 * Capability bit gating `namespace`.
 * @throws {CapabilityRouterError} `CAPABILITY_ROUTER_UNKNOWN_NAMESPACE`
 */
export function capabilityForNamespace(namespace, options = {}) {
  const profile = profileFromOptions(options);
  if (!isKnownNamespace(namespace, { abi: profile.abi })) {
    throw new CapabilityRouterError(
      `unknown core namespace ${describeValue(namespace)} (expected one of: ${profile.namespaces.join(', ')})`,
      CAPABILITY_ROUTER_ERROR.UNKNOWN_NAMESPACE,
      { namespace },
    );
  }
  return profile.namespaceCap[namespace];
}

/**
 * Frozen snapshot of a validated mask: which namespaces / features the core
 * advertises. Pure and deterministic; does not apply forced modes.
 */
export function describeCapabilities(capabilities, options = {}) {
  const profile = profileFromOptions(options);
  const mask = validateCapabilities(capabilities, { abi: profile.abi });
  const namespaces = {};
  for (const namespace of profile.namespaces) {
    namespaces[namespace] = (mask & profile.namespaceCap[namespace]) !== 0;
  }
  const featureBit = (name) => {
    const bit = profile.cap[name];
    return typeof bit === 'number' && (mask & bit) !== 0;
  };
  return Object.freeze({
    mask,
    abi: profile.abi,
    namespaces: Object.freeze(namespaces),
    features: Object.freeze({
      text: featureBit('TEXT'),
      hitTest: featureBit('HIT_TEST'),
      svg: featureBit('SVG'),
      anim: featureBit('ANIM'),
      renderExt: featureBit('RENDER_EXT'),
      arenaHandoff: featureBit('ARENA_HANDOFF'),
      renderFiltersGroups: featureBit('RENDER_FILTERS_GROUPS'),
      renderResources: featureBit('RENDER_RESOURCES'),
      renderS2fContext: featureBit('RENDER_S2F_CONTEXT'),
      renderS2iInstanceRange: featureBit('RENDER_S2I_INSTANCE_RANGE'),
      renderGeomClip: featureBit('RENDER_GEOM_CLIP'),
      layoutText: featureBit('LAYOUT_TEXT'),
      styleSelectorParse: featureBit('STYLE_SELECTOR_PARSE'),
      svgQuery: featureBit('SVG_QUERY'),
      fontAtlasPlan: featureBit('FONT_ATLAS_PLAN'),
      renderFilterMatrix: featureBit('RENDER_FILTER_MATRIX'),
      renderBgGeometry: featureBit('RENDER_BG_GEOMETRY'),
      layoutStickyV1: featureBit('LAYOUT_STICKY_V1'),
      styleSelectorQuery: featureBit('STYLE_SELECTOR_QUERY'),
    }),
    sharedMemory: (mask & profile.cap.SHARED_MEMORY) !== 0,
    zeroCopyArena: (mask & profile.cap.ZERO_COPY_ARENA) !== 0,
    anyNamespace: profile.namespaces.some((ns) => namespaces[ns]),
  });
}

/**
 * Core decision predicate: true only when the mask is valid, the namespace
 * is known, and its bit is set. Unknown namespaces deny (return `false`)
 * instead of throwing, so routing code can stay on the legacy path; an
 * invalid mask still throws fail-closed.
 *
 * @param {number|object} capabilities mask, exports object, or wrapper
 * @param {string} namespace e.g. `layout|style|render|font` (v2 adds
 *   `hit|svg|anim`)
 * @param {{abi?: 1|2|3|4|5}} [options] ABI profile (default 1)
 */
export function canUseCore(capabilities, namespace, options = {}) {
  const profile = profileFromOptions(options);
  const mask = resolveCapabilities(capabilities, { abi: profile.abi });
  if (!isKnownNamespace(namespace, { abi: profile.abi })) return false;
  return (mask & profile.namespaceCap[namespace]) !== 0;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

function normalizeMode(value, label) {
  if (value === undefined || value === null) return CORE_ROUTER_MODE.AUTO;
  if (value === CORE_ROUTER_MODE.AUTO || value === CORE_ROUTER_MODE.CORE || value === CORE_ROUTER_MODE.LEGACY) {
    return value;
  }
  throw new CapabilityRouterError(
    `${label} must be one of auto|core|legacy, got ${describeValue(value)}`,
    CAPABILITY_ROUTER_ERROR.INVALID_MODE,
    { mode: value },
  );
}

function normalizeTables(value, label, profile = CORE_CAPABILITY_PROFILES[1]) {
  if (value === undefined || value === null) return Object.freeze({});
  if (typeof value !== 'object' || safeIsArray(value)) {
    throw new CapabilityRouterError(
      `${label} must be an object mapping namespace -> table`,
      CAPABILITY_ROUTER_ERROR.INVALID_TABLES,
      {},
    );
  }
  let keys;
  try {
    keys = Object.keys(value);
  } catch (err) {
    throw new CapabilityRouterError(
      `${label}: enumerating namespaces threw: ${errorMessage(err)}`,
      CAPABILITY_ROUTER_ERROR.INVALID_TABLES,
      { cause: err },
    );
  }
  const out = {};
  for (const key of keys) {
    if (!isKnownNamespace(key, { abi: profile.abi })) {
      throw new CapabilityRouterError(
        `${label} contains unknown namespace ${JSON.stringify(key)} (expected one of: ${profile.namespaces.join(', ')})`,
        CAPABILITY_ROUTER_ERROR.INVALID_TABLES,
        { namespace: key },
      );
    }
    out[key] = readProperty(value, key, `${label} table`, CAPABILITY_ROUTER_ERROR.INVALID_TABLES);
  }
  return Object.freeze(out);
}

/**
 * Create a capability router.
 *
 * @param {object} [options]
 * @param {number|object} [options.capabilities] u32 mask, exports object
 *   with `air_core_capabilities()`, or `{ capabilities }` wrapper. Required
 *   unless `options.exports` is given.
 * @param {object} [options.exports] wasm exports-like object read through
 *   {@link readCapabilitiesFromExports} when `capabilities` is absent.
 * @param {string} [options.mode] `auto` (default) | `core` | `legacy`.
 *   `legacy` always routes to the legacy table. `core` routes to the core
 *   table only where the namespace bit is set (fail-closed: a clear bit
 *   still routes legacy). `auto` is the same decision, named for call sites
 *   that probe at runtime; both are deterministic functions of the mask.
 * @param {object} [options.coreTables] namespace -> core table (opaque).
 * @param {object} [options.legacyTables] namespace -> legacy table (opaque).
 * @param {object} [options.force] per-namespace deterministic overrides for
 *   tests: `{ layout: 'core'|'legacy'|true|false, ... }`. `true`/`'core'`
 *   still requires the namespace bit (fail-closed); `false`/`'legacy'`
 *   always routes legacy. Unknown namespaces are rejected at construction.
 * @param {1|2|3|4|5} [options.abi] core ABI capability profile (default 1: known
 *   mask 0x7e, 4 namespaces; 2: known mask 0xffe, adds hit/svg/anim; 3:
 *   known mask 0x1ffe, adds arena via CAP_ARENA_HANDOFF 0x1000; 4: known
 *   mask 0x7ffe, adds CAP_RENDER_FILTERS_GROUPS 0x2000 and
 *   CAP_RENDER_RESOURCES 0x4000 feature bits, same eight namespaces; 5:
 *   known mask 0x3fffffe, adds the 11 v5 slice feature bits
 *   0x8000..0x2000000, same eight namespaces).
 */
export function createCapabilityRouter(optionsInput) {
  const options = assertPlainOptions(optionsInput, 'createCapabilityRouter options');
  const abiInput = readProperty(
    options,
    'abi',
    'cannot read router abi',
    CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
  );
  const profile = resolveCapabilityProfile(abiInput);
  const profileOptions = { abi: profile.abi };
  const capabilitiesInput = readProperty(
    options,
    'capabilities',
    'cannot read router capabilities',
    CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
  );
  const exportsInput = readProperty(
    options,
    'exports',
    'cannot read router exports',
    CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
  );
  const maskAliasInput = readProperty(
    options,
    'mask',
    'cannot read router capabilities',
    CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
  );
  let mask;
  if (capabilitiesInput !== undefined) {
    mask = resolveCapabilities(capabilitiesInput, profileOptions);
  } else if (exportsInput !== undefined) {
    mask = readCapabilitiesFromExports(exportsInput, profileOptions);
  } else if (maskAliasInput !== undefined) {
    mask = resolveCapabilities(maskAliasInput, profileOptions);
  } else {
    throw new CapabilityRouterError(
      'createCapabilityRouter requires options.capabilities (uint32 mask or exports object) or options.exports',
      CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
      {},
    );
  }

  const mode = normalizeMode(
    readProperty(options, 'mode', 'cannot read router mode', CAPABILITY_ROUTER_ERROR.INVALID_MODE),
    'options.mode',
  );
  const coreTables = normalizeTables(
    readProperty(options, 'coreTables', 'cannot read core tables', CAPABILITY_ROUTER_ERROR.INVALID_TABLES),
    'options.coreTables',
    profile,
  );
  const legacyTables = normalizeTables(
    readProperty(options, 'legacyTables', 'cannot read legacy tables', CAPABILITY_ROUTER_ERROR.INVALID_TABLES),
    'options.legacyTables',
    profile,
  );

  const forced = new Map();
  const forceInput = readProperty(
    options,
    'force',
    'cannot read forced modes',
    CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
  );
  if (forceInput !== undefined && forceInput !== null) {
    if (typeof forceInput !== 'object' || safeIsArray(forceInput)) {
      throw new CapabilityRouterError(
        'options.force must be an object mapping namespace -> core|legacy|true|false',
        CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
        {},
      );
    }
    let forceKeys;
    try {
      forceKeys = Object.keys(forceInput);
    } catch (err) {
      throw new CapabilityRouterError(
        `options.force: enumerating namespaces threw: ${errorMessage(err)}`,
        CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
        { cause: err },
      );
    }
    for (const key of forceKeys) {
      if (!isKnownNamespace(key, { abi: profile.abi })) {
        throw new CapabilityRouterError(
          `options.force contains unknown namespace ${JSON.stringify(key)} (expected one of: ${profile.namespaces.join(', ')})`,
          CAPABILITY_ROUTER_ERROR.UNKNOWN_NAMESPACE,
          { namespace: key },
        );
      }
      const raw = readProperty(
        forceInput,
        key,
        `options.force.${key}`,
        CAPABILITY_ROUTER_ERROR.INVALID_MODE,
      );
      if (raw === true || raw === CORE_ROUTE.CORE) forced.set(key, CORE_ROUTE.CORE);
      else if (raw === false || raw === CORE_ROUTE.LEGACY) forced.set(key, CORE_ROUTE.LEGACY);
      else {
        throw new CapabilityRouterError(
          `options.force.${key} must be 'core'|'legacy'|true|false, got ${describeValue(raw)}`,
          CAPABILITY_ROUTER_ERROR.INVALID_MODE,
          { namespace: key, mode: raw },
        );
      }
    }
  }

  Object.freeze(coreTables);
  Object.freeze(legacyTables);

  function decide(namespace) {
    const known = isKnownNamespace(namespace, { abi: profile.abi });
    const bitSet = known && (mask & profile.namespaceCap[namespace]) !== 0;
    let route;
    let reason;
    if (!known) {
      route = CORE_ROUTE.LEGACY;
      reason = 'unknown-namespace';
    } else if (forced.has(namespace)) {
      if (forced.get(namespace) === CORE_ROUTE.LEGACY) {
        route = CORE_ROUTE.LEGACY;
        reason = 'forced-legacy';
      } else if (bitSet) {
        route = CORE_ROUTE.CORE;
        reason = 'forced-core';
      } else {
        route = CORE_ROUTE.LEGACY;
        reason = 'forced-core-capability-missing';
      }
    } else if (mode === CORE_ROUTER_MODE.LEGACY) {
      route = CORE_ROUTE.LEGACY;
      reason = 'mode-legacy';
    } else if (bitSet) {
      route = CORE_ROUTE.CORE;
      reason = mode === CORE_ROUTER_MODE.CORE ? 'mode-core' : 'capability-bit-set';
    } else {
      route = CORE_ROUTE.LEGACY;
      reason = 'capability-bit-clear';
    }
    return Object.freeze({
      namespace,
      known,
      route,
      useCore: route === CORE_ROUTE.CORE,
      capabilityBit: known ? profile.namespaceCap[namespace] : 0,
      capabilitySet: bitSet,
      reason,
    });
  }

  const router = {
    /** Validated capability mask this router was built from. */
    capabilities: mask,
    /** Capability profile this router was built from (1 default; 2 adds hit/svg/anim). */
    abi: profile.abi,
    describe() {
      return describeCapabilities(mask, profileOptions);
    },
    mode() {
      return mode;
    },
    canUseCore(namespace) {
      return decide(namespace).useCore;
    },
    /** Full deterministic decision record for a namespace. */
    decide,
    /**
     * Route a namespace: returns the registered core/legacy table, or
     * `null` when the chosen side has no table registered. Unknown
     * namespaces resolve to the legacy side (fail-closed).
     */
    route(namespace) {
      const decision = decide(namespace);
      const tables = decision.route === CORE_ROUTE.CORE ? coreTables : legacyTables;
      if (!isKnownNamespace(namespace, { abi: profile.abi }) || !OWN.call(tables, namespace)) return null;
      const value = tables[namespace];
      return value === undefined ? null : value;
    },
    /** Like {@link decide} but returns only `'core'` or `'legacy'`. */
    routeKind(namespace) {
      return decide(namespace).route;
    },
    hasCoreTable(namespace) {
      return isKnownNamespace(namespace, { abi: profile.abi })
        && OWN.call(coreTables, namespace) && coreTables[namespace] !== undefined;
    },
    hasLegacyTable(namespace) {
      return isKnownNamespace(namespace, { abi: profile.abi })
        && OWN.call(legacyTables, namespace) && legacyTables[namespace] !== undefined;
    },
    coreTables() {
      return coreTables;
    },
    legacyTables() {
      return legacyTables;
    },
  };
  return Object.freeze(router);
}

/**
 * One-shot routing helper: build a throwaway router from `capabilities`
 * (+ optional `mode`/`force`/`abi`, no tables) and return its decision record.
 */
export function decideRoute(capabilities, namespace, optionsInput) {
  const options = assertPlainOptions(optionsInput, 'decideRoute options');
  const router = createCapabilityRouter({
    capabilities,
    abi: readProperty(options, 'abi', 'cannot read router abi', CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS),
    mode: readProperty(options, 'mode', 'cannot read router mode', CAPABILITY_ROUTER_ERROR.INVALID_MODE),
    force: readProperty(options, 'force', 'cannot read forced modes', CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS),
  });
  return router.decide(namespace);
}

export default createCapabilityRouter;
