/**
 * Pure JS capability router tests for the ABI 5 contract.
 *
 * Matrix covers: ABI 5 bit definitions vs. the committed
 * crates/audit-core/dist-v5/audit_core.wasm export namespaces, mask validation
 * (reserved bit, unknown bits above bit 30, non-u32), retired ABI 1-4 profile
 * and options.abi rejection, exports-object reading, canUseCore / decide /
 * route across every namespace x bit combination, forced modes, table routing
 * with missing tables, hostile getter/proxy wrapping and fail-closed
 * construction errors.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  CAPABILITY_ROUTER_ERROR,
  CORE_CAPABILITY_PROFILES,
  CapabilityRouterError,
  CORE_CAP,
  CORE_CAP_V5,
  CORE_KNOWN_MASK,
  CORE_KNOWN_MASK_V5,
  CORE_NAMESPACES,
  CORE_NAMESPACES_V5,
  CORE_NAMESPACE_CAP,
  CORE_NAMESPACE_CAP_V5,
  CORE_NAMESPACE_PREFIX,
  CORE_NAMESPACE_PREFIX_V5,
  CORE_ROUTE,
  CORE_ROUTER_MODE,
  canUseCore,
  capabilityForNamespace,
  createCapabilityRouter,
  decideRoute,
  describeCapabilities,
  isKnownNamespace,
  isValidCapabilities,
  readCapabilitiesFromExports,
  resolveCapabilities,
  resolveCapabilityProfile,
  validateCapabilities,
} from '../../src/air-kernel-core/capability-router.mjs';

const DIST_V5_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const FULL_MASK = CORE_KNOWN_MASK; // 0x7ffffffe (bits 1..30)
const FOUR_NS_MASK = CORE_CAP.LAYOUT | CORE_CAP.STYLE | CORE_CAP.RENDER | CORE_CAP.FONT;

const ALL_NAMESPACE_NAMES = ['layout', 'style', 'render', 'font', 'hit', 'svg', 'anim', 'arena'];

function tables() {
  const coreTables = {};
  const legacyTables = {};
  for (const ns of CORE_NAMESPACES) {
    coreTables[ns] = { kind: `core-${ns}` };
    legacyTables[ns] = { kind: `legacy-${ns}` };
  }
  return { coreTables, legacyTables };
}

function allTrueNamespaces() {
  return Object.fromEntries(ALL_NAMESPACE_NAMES.map((ns) => [ns, true]));
}

function allFalseNamespaces() {
  return Object.fromEntries(ALL_NAMESPACE_NAMES.map((ns) => [ns, false]));
}

function assertRouterError(fn, code) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof CapabilityRouterError, `expected CapabilityRouterError, got ${err}`);
    assert.equal(err.name, 'CapabilityRouterError');
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
    assert.ok(typeof err.message === 'string' && err.message.length > 0);
    return true;
  });
}

function throwingGetterObject(entries) {
  const obj = {};
  for (const [key] of Object.entries(entries)) {
    Object.defineProperty(obj, key, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error(`hostile getter ${key}`);
      },
    });
  }
  return obj;
}

function assertRouterCause(fn, code) {
  let captured;
  assert.throws(() => {
    try {
      fn();
    } catch (err) {
      captured = err;
      throw err;
    }
  }, (err) => {
    assert.ok(err instanceof CapabilityRouterError, `expected CapabilityRouterError, got ${err}`);
    assert.equal(err.code, code);
    assert.ok(typeof err.message === 'string' && err.message.length > 0);
    return true;
  });
  assert.ok(captured.cause !== undefined, 'original hostile error preserved as cause');
  return captured;
}

function proxied(target, traps) {
  return new Proxy(target, traps);
}

function revokedProxy() {
  const revocable = Proxy.revocable({}, {});
  revocable.revoke();
  return revocable.proxy;
}

// ---------------------------------------------------------------------------
// Capability bits + profile resolution
// ---------------------------------------------------------------------------

test('bits: ABI 5 capability bits, 8 namespace prefixes and known mask 0x7ffffffe are consistent', () => {
  assert.equal(CORE_CAP.RESERVED, 1 << 0);
  assert.equal(CORE_CAP.LAYOUT, 1 << 1);
  assert.equal(CORE_CAP.STYLE, 1 << 2);
  assert.equal(CORE_CAP.RENDER, 1 << 3);
  assert.equal(CORE_CAP.FONT, 1 << 4);
  assert.equal(CORE_CAP.SHARED_MEMORY, 1 << 5);
  assert.equal(CORE_CAP.ZERO_COPY_ARENA, 1 << 6);
  assert.equal(CORE_CAP.TEXT, 0x80);
  assert.equal(CORE_CAP.HIT_TEST, 0x100);
  assert.equal(CORE_CAP.SVG, 0x200);
  assert.equal(CORE_CAP.ANIM, 0x400);
  assert.equal(CORE_CAP.RENDER_EXT, 0x800);
  assert.equal(CORE_CAP.ARENA_HANDOFF, 0x1000);
  assert.equal(CORE_CAP.RENDER_FILTERS_GROUPS, 0x2000);
  assert.equal(CORE_CAP.RENDER_RESOURCES, 0x4000);
  assert.equal(CORE_CAP.RENDER_S2F_CONTEXT, 0x8000);
  assert.equal(CORE_CAP.RENDER_S2I_INSTANCE_RANGE, 0x10000);
  assert.equal(CORE_CAP.RENDER_GEOM_CLIP, 0x20000);
  assert.equal(CORE_CAP.LAYOUT_TEXT, 0x40000);
  assert.equal(CORE_CAP.STYLE_SELECTOR_PARSE, 0x80000);
  assert.equal(CORE_CAP.SVG_QUERY, 0x100000);
  assert.equal(CORE_CAP.FONT_ATLAS_PLAN, 0x200000);
  assert.equal(CORE_CAP.RENDER_FILTER_MATRIX, 0x400000);
  assert.equal(CORE_CAP.RENDER_BG_GEOMETRY, 0x800000);
  assert.equal(CORE_CAP.LAYOUT_STICKY_V1, 0x1000000);
  assert.equal(CORE_CAP.STYLE_SELECTOR_QUERY, 0x2000000);
  assert.equal(CORE_CAP.RENDER_FILTER_STEP_MATRIX, 0x4000000);
  assert.equal(CORE_CAP.RENDER_BG_CONIC, 0x8000000);
  assert.equal(CORE_CAP.RENDER_GROUP_BOUNDS, 0x10000000);
  assert.equal(CORE_CAP.STYLE_VALUES_PARSE, 0x20000000);
  assert.equal(CORE_CAP.STYLE_INLINE_PARSE, 0x40000000);

  assert.equal(CORE_CAP, CORE_CAP_V5);
  assert.equal(CORE_KNOWN_MASK, CORE_KNOWN_MASK_V5);
  assert.equal(CORE_NAMESPACE_CAP, CORE_NAMESPACE_CAP_V5);
  assert.equal(CORE_NAMESPACES, CORE_NAMESPACES_V5);
  assert.equal(CORE_NAMESPACE_PREFIX, CORE_NAMESPACE_PREFIX_V5);

  assert.deepEqual([...CORE_NAMESPACES].sort(), [...ALL_NAMESPACE_NAMES].sort());
  assert.deepEqual(CORE_NAMESPACE_CAP, {
    layout: 2,
    style: 4,
    render: 8,
    font: 16,
    hit: 0x100,
    svg: 0x200,
    anim: 0x400,
    arena: 0x1000,
  });
  assert.deepEqual(CORE_NAMESPACE_PREFIX, {
    layout: 'air_layout_',
    style: 'air_style_',
    render: 'air_render_',
    font: 'fs_',
    hit: 'air_hit_',
    svg: 'air_svg_',
    anim: 'air_anim_',
    arena: 'air_arena_',
  });

  for (const ns of CORE_NAMESPACES) {
    assert.equal(capabilityForNamespace(ns), CORE_NAMESPACE_CAP[ns]);
    assert.equal(CORE_KNOWN_MASK & CORE_NAMESPACE_CAP[ns], CORE_NAMESPACE_CAP[ns]);
    assert.ok(isKnownNamespace(ns));
  }
  const bits = Object.values(CORE_NAMESPACE_CAP);
  assert.equal(new Set(bits).size, bits.length);
  assert.equal(CORE_KNOWN_MASK & CORE_CAP.RESERVED, 0);
  assert.equal(CORE_KNOWN_MASK, 0x7ffffffe);
  assert.equal(CORE_KNOWN_MASK, 0b1111111111111111111111111111110);
  assert.ok(Object.isFrozen(CORE_CAP));
  assert.ok(Object.isFrozen(CORE_NAMESPACE_CAP));
  assert.ok(Object.isFrozen(CORE_NAMESPACES));
  assert.ok(Object.isFrozen(CORE_NAMESPACE_PREFIX));
});

test('profile: ABI 5 is the only profile; abi 1, 2, 3, 4 fail closed with CapabilityRouterError INVALID_OPTIONS', () => {
  assert.deepEqual(Object.keys(CORE_CAPABILITY_PROFILES), ['5']);
  assert.equal(CORE_CAPABILITY_PROFILES[5].abi, 5);
  assert.equal(CORE_CAPABILITY_PROFILES[5].knownMask, 0x7ffffffe);
  assert.equal(resolveCapabilityProfile(undefined), CORE_CAPABILITY_PROFILES[5]);
  assert.equal(resolveCapabilityProfile(null), CORE_CAPABILITY_PROFILES[5]);
  assert.equal(resolveCapabilityProfile(5), CORE_CAPABILITY_PROFILES[5]);

  for (const abi of [1, 2, 3, 4, 0, 6, '5', true, {}, []]) {
    assertRouterError(() => resolveCapabilityProfile(abi), CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS);
    assertRouterError(() => validateCapabilities(FULL_MASK, { abi }), CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS);
    assert.equal(isValidCapabilities(FULL_MASK, { abi }), false);
    assertRouterError(() => readCapabilitiesFromExports({ air_core_capabilities: () => FULL_MASK }, { abi }), CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS);
    assertRouterError(() => resolveCapabilities(FULL_MASK, { abi }), CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS);
    assertRouterError(() => describeCapabilities(FULL_MASK, { abi }), CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS);
    assertRouterError(() => canUseCore(FULL_MASK, 'layout', { abi }), CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS);
    assertRouterError(() => isKnownNamespace('layout', { abi }), CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS);
    assertRouterError(() => capabilityForNamespace('layout', { abi }), CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS);
    assertRouterError(() => createCapabilityRouter({ capabilities: FULL_MASK, abi }), CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS);
    assertRouterError(() => decideRoute(FULL_MASK, 'layout', { abi }), CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS);
  }
});

test('prefixes: CORE_NAMESPACE_PREFIX matches committed dist-v5 export names', () => {
  const module = new WebAssembly.Module(readFileSync(DIST_V5_URL));
  const entries = WebAssembly.Module.exports(module);
  assert.equal(WebAssembly.Module.imports(module).length, 0, 'dist-v5 artifact must have 0 imports');
  const names = entries.filter((entry) => entry.kind === 'function').map((entry) => entry.name);
  const expectedCounts = { layout: 54, style: 101, render: 101, font: 18, hit: 11, svg: 15, anim: 12, arena: 7 };

  for (const ns of CORE_NAMESPACES) {
    const prefix = CORE_NAMESPACE_PREFIX[ns];
    const prefixed = names.filter((name) => name.startsWith(prefix));
    assert.equal(prefixed.length, expectedCounts[ns], `${ns}: prefix ${prefix} count drifted`);
  }

  // Every function export in dist-v5 belongs to exactly one router namespace
  // except the two core probes (air_core_abi_version / air_core_capabilities).
  const nonHost = names.filter((name) => !name.startsWith('air_core_'));
  for (const name of nonHost) {
    const matches = CORE_NAMESPACES.filter((ns) => name.startsWith(CORE_NAMESPACE_PREFIX[ns]));
    assert.equal(matches.length, 1, `${name} must match exactly one namespace prefix, got ${matches.join(',')}`);
  }
  for (const name of names.filter((n) => n.startsWith('air_core_'))) {
    assert.ok(name === 'air_core_abi_version' || name === 'air_core_capabilities');
  }
});

test('bits: capabilityForNamespace throws on unknown namespaces', () => {
  for (const bad of ['bogus', '', 'Layout', 'air_layout', 0, null, undefined, {}]) {
    assertRouterError(() => capabilityForNamespace(bad), CAPABILITY_ROUTER_ERROR.UNKNOWN_NAMESPACE);
    assert.equal(isKnownNamespace(bad), false);
  }
  assertRouterError(() => capabilityForNamespace('__proto__'), CAPABILITY_ROUTER_ERROR.UNKNOWN_NAMESPACE);
  assert.equal(isKnownNamespace('__proto__'), false);
  assert.equal(isKnownNamespace('constructor'), false);
});

// ---------------------------------------------------------------------------
// Mask validation
// ---------------------------------------------------------------------------

test('validate: 0, legacy subset masks (0x7e/0xffe/0x1ffe/0x7ffe) and full ABI 5 mask are valid', () => {
  for (const mask of [0, 0x1e, 0x7e, 0xffe, 0x1ffe, 0x7ffe, FOUR_NS_MASK, FULL_MASK]) {
    assert.equal(validateCapabilities(mask), mask);
    assert.equal(validateCapabilities(mask, { abi: 5 }), mask);
    assert.equal(isValidCapabilities(mask), true);
  }
});

test('validate: reserved bit 0 is rejected', () => {
  assertRouterError(() => validateCapabilities(CORE_CAP.RESERVED), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => validateCapabilities(0x7f), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => validateCapabilities(FULL_MASK | CORE_CAP.RESERVED), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assert.equal(isValidCapabilities(1), false);
});

test('validate: unknown bits above bit 30 are rejected, never masked off', () => {
  // Bit 31 (0x80000000) is outside the ABI 5 known mask 0x7ffffffe.
  assertRouterError(() => validateCapabilities(0x80000000), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => validateCapabilities(0x80000002), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => validateCapabilities(0xffffffff), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assert.equal(isValidCapabilities(0x80000000), false);
  assert.equal(isValidCapabilities(0xffffffff), false);
});

test('validate: non-u32 values are rejected', () => {
  const bad = [-1, 1.5, NaN, Infinity, -Infinity, 0x100000000, '2', '0', null, undefined, true, [], {}, 2n, Symbol('x')];
  for (const value of bad) {
    assertRouterError(() => validateCapabilities(value), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
    assert.equal(isValidCapabilities(value), false);
  }
});

test('describeCapabilities: 8 namespaces + feature snapshot', () => {
  const full = describeCapabilities(FULL_MASK);
  assert.equal(full.mask, FULL_MASK);
  assert.equal(full.abi, 5);
  assert.deepEqual({ ...full.namespaces }, allTrueNamespaces());
  assert.deepEqual({ ...full.features }, {
    text: true,
    hitTest: true,
    svg: true,
    anim: true,
    renderExt: true,
    arenaHandoff: true,
    renderFiltersGroups: true,
    renderResources: true,
    renderS2fContext: true,
    renderS2iInstanceRange: true,
    renderGeomClip: true,
    layoutText: true,
    styleSelectorParse: true,
    svgQuery: true,
    fontAtlasPlan: true,
    renderFilterMatrix: true,
    renderBgGeometry: true,
    layoutStickyV1: true,
    styleSelectorQuery: true,
  });
  assert.equal(full.sharedMemory, true);
  assert.equal(full.zeroCopyArena, true);
  assert.equal(full.anyNamespace, true);
  assert.ok(Object.isFrozen(full));
  assert.ok(Object.isFrozen(full.namespaces));
  assert.ok(Object.isFrozen(full.features));

  const none = describeCapabilities(0);
  assert.deepEqual({ ...none.namespaces }, allFalseNamespaces());
  assert.equal(none.sharedMemory, false);
  assert.equal(none.zeroCopyArena, false);
  assert.equal(none.anyNamespace, false);

  const layoutOnly = describeCapabilities(CORE_CAP.LAYOUT | CORE_CAP.SHARED_MEMORY);
  assert.equal(layoutOnly.namespaces.layout, true);
  assert.equal(layoutOnly.namespaces.style, false);
  assert.equal(layoutOnly.sharedMemory, true);
  assert.equal(layoutOnly.zeroCopyArena, false);

  const hitSvg = describeCapabilities(CORE_CAP.HIT_TEST | CORE_CAP.SVG);
  assert.equal(hitSvg.namespaces.hit, true);
  assert.equal(hitSvg.namespaces.svg, true);
  assert.equal(hitSvg.namespaces.layout, false);
  assert.equal(hitSvg.features.hitTest, true);
  assert.equal(hitSvg.features.svg, true);

  assertRouterError(() => describeCapabilities(-1), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
});

// ---------------------------------------------------------------------------
// Reading capabilities from exports / wrappers
// ---------------------------------------------------------------------------

test('readCapabilitiesFromExports: reads and validates the export', () => {
  const exportsObj = { air_core_capabilities: () => FOUR_NS_MASK };
  assert.equal(readCapabilitiesFromExports(exportsObj), FOUR_NS_MASK);

  const bound = { mask: CORE_CAP.LAYOUT, air_core_capabilities() { return this.mask; } };
  assert.equal(readCapabilitiesFromExports(bound), CORE_CAP.LAYOUT);

  const live = { air_core_capabilities: () => FULL_MASK };
  assert.equal(readCapabilitiesFromExports(live), 0x7ffffffe);
});

test('readCapabilitiesFromExports: missing/throwing/invalid exports fail closed', () => {
  assertRouterError(() => readCapabilitiesFromExports(null), CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE);
  assertRouterError(() => readCapabilitiesFromExports(undefined), CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE);
  assertRouterError(() => readCapabilitiesFromExports({}), CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE);
  assertRouterError(
    () => readCapabilitiesFromExports({ air_core_capabilities: 42 }),
    CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE,
  );
  assertRouterError(
    () => readCapabilitiesFromExports({ air_core_capabilities() { throw new Error('boom'); } }),
    CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE,
  );
  assertRouterError(
    () => readCapabilitiesFromExports({ air_core_capabilities: () => -1 }),
    CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
  );
  assertRouterError(
    () => readCapabilitiesFromExports({ air_core_capabilities: () => 0x80000000 }),
    CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
  );
});

test('resolveCapabilities: number, exports object and wrappers', () => {
  assert.equal(resolveCapabilities(CORE_CAP.STYLE), CORE_CAP.STYLE);
  assert.equal(resolveCapabilities({ air_core_capabilities: () => CORE_CAP.RENDER }), CORE_CAP.RENDER);
  assert.equal(resolveCapabilities({ capabilities: CORE_CAP.FONT }), CORE_CAP.FONT);
  assert.equal(resolveCapabilities({ airCoreCapabilities: CORE_CAP.LAYOUT }), CORE_CAP.LAYOUT);
  assert.equal(resolveCapabilities({ capabilities: { air_core_capabilities: () => 0 } }), 0);

  assertRouterError(() => resolveCapabilities(undefined), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => resolveCapabilities(null), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => resolveCapabilities('mask'), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => resolveCapabilities(0x80000000), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => resolveCapabilities({}), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
});

test('canUseCore: bit matrix, unknown namespace denies, invalid mask throws', () => {
  for (const ns of CORE_NAMESPACES) {
    assert.equal(canUseCore(FULL_MASK, ns), true, `${ns} with full mask`);
    assert.equal(canUseCore(0, ns), false, `${ns} with zero mask`);
    assert.equal(canUseCore(CORE_NAMESPACE_CAP[ns], ns), true, `${ns} with own bit`);
    for (const other of CORE_NAMESPACES) {
      if (other !== ns) assert.equal(canUseCore(CORE_NAMESPACE_CAP[other], ns), false, `${ns} with only ${other} bit`);
    }
  }
  assert.equal(canUseCore(FULL_MASK, 'bogus'), false);
  assert.equal(canUseCore(FULL_MASK, ''), false);
  assert.equal(canUseCore(FULL_MASK, undefined), false);
  assert.equal(canUseCore(FULL_MASK, null), false);
  assert.equal(canUseCore({ air_core_capabilities: () => CORE_CAP.LAYOUT }, 'layout'), true);
  assert.equal(canUseCore({ air_core_capabilities: () => CORE_CAP.LAYOUT }, 'font'), false);
  assertRouterError(() => canUseCore(-1, 'layout'), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => canUseCore(0x80000000, 'bogus'), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => canUseCore(undefined, 'layout'), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
});

// ---------------------------------------------------------------------------
// Router construction
// ---------------------------------------------------------------------------

test('router: construction from mask, exports and wrappers; frozen surface; abi defaults to 5', () => {
  const byMask = createCapabilityRouter({ capabilities: FOUR_NS_MASK, ...tables() });
  assert.equal(byMask.capabilities, FOUR_NS_MASK);
  assert.equal(byMask.abi, 5);
  assert.equal(byMask.mode(), CORE_ROUTER_MODE.AUTO);
  assert.ok(Object.isFrozen(byMask));
  const expectedFour = allFalseNamespaces();
  for (const ns of ['layout', 'style', 'render', 'font']) expectedFour[ns] = true;
  assert.deepEqual({ ...byMask.describe().namespaces }, expectedFour);

  const byExports = createCapabilityRouter({ exports: { air_core_capabilities: () => CORE_CAP.LAYOUT } });
  assert.equal(byExports.capabilities, CORE_CAP.LAYOUT);
  assert.equal(byExports.abi, 5);

  const byWrapper = createCapabilityRouter({ capabilities: { capabilities: CORE_CAP.FONT } });
  assert.equal(byWrapper.capabilities, CORE_CAP.FONT);

  const byMaskAlias = createCapabilityRouter({ mask: CORE_CAP.STYLE });
  assert.equal(byMaskAlias.capabilities, CORE_CAP.STYLE);

  const explicitAbi5 = createCapabilityRouter({ capabilities: FULL_MASK, abi: 5 });
  assert.equal(explicitAbi5.abi, 5);
});

test('router: missing or invalid capabilities and retired abi fail construction', () => {
  assertRouterError(() => createCapabilityRouter(), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => createCapabilityRouter({}), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => createCapabilityRouter({ capabilities: -1 }), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => createCapabilityRouter({ capabilities: 0x80000000 }), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => createCapabilityRouter({ capabilities: 1 }), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => createCapabilityRouter({ exports: {} }), CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE);
  assertRouterError(() => createCapabilityRouter(null), CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS);
  assertRouterError(() => createCapabilityRouter('mask'), CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS);
  for (const abi of [1, 2, 3, 4]) {
    assertRouterError(() => createCapabilityRouter({ capabilities: 0x7e, abi }), CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS);
  }
});

test('hostile getters: resolveCapabilities wraps throwing getters (o1)', () => {
  assertRouterError(
    () => resolveCapabilities(throwingGetterObject({ air_core_capabilities: true })),
    CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE,
  );
  assertRouterError(
    () => resolveCapabilities(throwingGetterObject({ capabilities: true })),
    CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
  );
  assertRouterError(
    () => resolveCapabilities(throwingGetterObject({ airCoreCapabilities: true })),
    CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
  );
  assertRouterError(
    () => canUseCore(throwingGetterObject({ capabilities: true }), 'layout'),
    CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
  );
});

test('hostile getters: createCapabilityRouter wraps options-mode and abi getters (o2)', () => {
  const options = { capabilities: FULL_MASK };
  Object.defineProperty(options, 'mode', {
    enumerable: true,
    get() { throw new Error('hostile mode'); },
  });
  assertRouterError(() => createCapabilityRouter(options), CAPABILITY_ROUTER_ERROR.INVALID_MODE);

  const abiOptions = { capabilities: FULL_MASK };
  Object.defineProperty(abiOptions, 'abi', {
    enumerable: true,
    get() { throw new Error('hostile abi'); },
  });
  assertRouterCause(() => createCapabilityRouter(abiOptions), CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS);

  assertRouterError(
    () => createCapabilityRouter(throwingGetterObject({ capabilities: true })),
    CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
  );
  assertRouterError(
    () => createCapabilityRouter(throwingGetterObject({ exports: true })),
    CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
  );
  assertRouterError(
    () => createCapabilityRouter(throwingGetterObject({ mask: true })),
    CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
  );
});

test('hostile getters: createCapabilityRouter wraps table-value getters (o3)', () => {
  assertRouterError(
    () => createCapabilityRouter({
      capabilities: FULL_MASK,
      coreTables: throwingGetterObject({ layout: true }),
    }),
    CAPABILITY_ROUTER_ERROR.INVALID_TABLES,
  );
  assertRouterError(
    () => createCapabilityRouter({
      capabilities: FULL_MASK,
      legacyTables: throwingGetterObject({ style: true }),
    }),
    CAPABILITY_ROUTER_ERROR.INVALID_TABLES,
  );
});

test('hostile getters: createCapabilityRouter wraps force-value getters (o4)', () => {
  assertRouterError(
    () => createCapabilityRouter({
      capabilities: FULL_MASK,
      force: throwingGetterObject({ layout: true }),
    }),
    CAPABILITY_ROUTER_ERROR.INVALID_MODE,
  );
});

test('hostile proxies: getPrototypeOf traps wrap as INVALID_OPTIONS (o6)', () => {
  const trapProxy = proxied({}, {
    getPrototypeOf() { throw new Error('trap getPrototypeOf'); },
  });
  const err = assertRouterCause(
    () => createCapabilityRouter(trapProxy),
    CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
  );
  assert.equal(err.cause.message, 'trap getPrototypeOf');
  assertRouterCause(
    () => decideRoute(FULL_MASK, 'layout', trapProxy),
    CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
  );
});

test('hostile proxies: getOwnPropertyDescriptor traps wrap on wrapper path (o7)', () => {
  const trapWrapper = proxied({}, {
    get() { return undefined; },
    getOwnPropertyDescriptor() { throw new Error('trap getOwnPropertyDescriptor'); },
  });
  const err = assertRouterCause(
    () => resolveCapabilities(trapWrapper),
    CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
  );
  assert.equal(err.cause.message, 'trap getOwnPropertyDescriptor');
});

test('hostile proxies: revoked proxies wrap before routing (o8)', () => {
  const revoked = revokedProxy();
  assertRouterCause(
    () => createCapabilityRouter(revoked),
    CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
  );
  assertRouterCause(
    () => decideRoute(FULL_MASK, 'layout', revoked),
    CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
  );
  assertRouterCause(
    () => resolveCapabilities(revoked),
    CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE,
  );
});

test('hostile getters: throwing objects with hostile message getters still wrap (o9)', () => {
  const hostileThrown = {};
  Object.defineProperty(hostileThrown, 'message', {
    get() { throw new Error('hostile message getter'); },
  });
  const options = { capabilities: FULL_MASK };
  Object.defineProperty(options, 'mode', {
    enumerable: true,
    get() { throw hostileThrown; },
  });
  const captured = assertRouterCause(
    () => createCapabilityRouter(options),
    CAPABILITY_ROUTER_ERROR.INVALID_MODE,
  );
  assert.equal(captured.cause, hostileThrown);
});

test('decideRoute: non-plain-object options reject INVALID_OPTIONS (o5)', () => {
  for (const bad of ['x', 42, true, [], null, () => {}, new Date(0)]) {
    assertRouterError(() => decideRoute(FULL_MASK, 'layout', bad), CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS);
  }
  assert.equal(decideRoute(FULL_MASK, 'layout').route, 'core');
  assert.equal(decideRoute(FULL_MASK, 'layout', {}).route, 'core');
  assert.equal(decideRoute(FULL_MASK, 'layout', Object.create(null)).route, 'core');
  const hostile = {};
  Object.defineProperty(hostile, 'mode', {
    enumerable: true,
    get() { throw new Error('hostile decideRoute mode'); },
  });
  assertRouterError(() => decideRoute(FULL_MASK, 'layout', hostile), CAPABILITY_ROUTER_ERROR.INVALID_MODE);
});

test('router: invalid mode and force options fail construction', () => {
  assertRouterError(
    () => createCapabilityRouter({ capabilities: FULL_MASK, mode: 'sometimes' }),
    CAPABILITY_ROUTER_ERROR.INVALID_MODE,
  );
  assertRouterError(
    () => createCapabilityRouter({ capabilities: FULL_MASK, mode: 1 }),
    CAPABILITY_ROUTER_ERROR.INVALID_MODE,
  );
  assertRouterError(
    () => createCapabilityRouter({ capabilities: FULL_MASK, force: { bogus: 'core' } }),
    CAPABILITY_ROUTER_ERROR.UNKNOWN_NAMESPACE,
  );
  assertRouterError(
    () => createCapabilityRouter({ capabilities: FULL_MASK, force: { layout: 'maybe' } }),
    CAPABILITY_ROUTER_ERROR.INVALID_MODE,
  );
  assertRouterError(
    () => createCapabilityRouter({ capabilities: FULL_MASK, force: ['layout'] }),
    CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
  );
  assertRouterError(
    () => createCapabilityRouter({ capabilities: FULL_MASK, coreTables: { bogus: {} } }),
    CAPABILITY_ROUTER_ERROR.INVALID_TABLES,
  );
  assertRouterError(
    () => createCapabilityRouter({ capabilities: FULL_MASK, legacyTables: [] }),
    CAPABILITY_ROUTER_ERROR.INVALID_TABLES,
  );
});

// ---------------------------------------------------------------------------
// Routing decisions
// ---------------------------------------------------------------------------

test('route: full mask routes every namespace to its core table', () => {
  const { coreTables, legacyTables } = tables();
  const router = createCapabilityRouter({ capabilities: FULL_MASK, coreTables, legacyTables });
  for (const ns of CORE_NAMESPACES) {
    assert.equal(router.canUseCore(ns), true);
    assert.equal(router.routeKind(ns), CORE_ROUTE.CORE);
    assert.equal(router.route(ns), coreTables[ns]);
    const d = router.decide(ns);
    assert.equal(d.route, 'core');
    assert.equal(d.useCore, true);
    assert.equal(d.known, true);
    assert.equal(d.capabilitySet, true);
    assert.equal(d.capabilityBit, CORE_NAMESPACE_CAP[ns]);
    assert.equal(d.reason, 'capability-bit-set');
    assert.ok(Object.isFrozen(d));
  }
});

test('route: zero mask routes every namespace to its legacy table', () => {
  const { coreTables, legacyTables } = tables();
  const router = createCapabilityRouter({ capabilities: 0, coreTables, legacyTables });
  for (const ns of CORE_NAMESPACES) {
    assert.equal(router.canUseCore(ns), false);
    assert.equal(router.routeKind(ns), CORE_ROUTE.LEGACY);
    assert.equal(router.route(ns), legacyTables[ns]);
    assert.equal(router.decide(ns).reason, 'capability-bit-clear');
    assert.equal(router.decide(ns).capabilitySet, false);
  }
});

test('route: partial mask routes per namespace independently', () => {
  const { coreTables, legacyTables } = tables();
  const mask = CORE_CAP.LAYOUT | CORE_CAP.FONT | CORE_CAP.HIT_TEST;
  const router = createCapabilityRouter({ capabilities: mask, coreTables, legacyTables });
  assert.equal(router.route('layout'), coreTables.layout);
  assert.equal(router.route('font'), coreTables.font);
  assert.equal(router.route('hit'), coreTables.hit);
  assert.equal(router.route('style'), legacyTables.style);
  assert.equal(router.route('render'), legacyTables.render);
  assert.equal(router.route('svg'), legacyTables.svg);
  assert.equal(router.route('arena'), legacyTables.arena);
  assert.equal(router.routeKind('style'), 'legacy');
  assert.equal(router.routeKind('font'), 'core');
});

test('route: missing tables resolve to null, never to the wrong side', () => {
  const router = createCapabilityRouter({ capabilities: FULL_MASK });
  for (const ns of CORE_NAMESPACES) {
    assert.equal(router.route(ns), null);
    assert.equal(router.hasCoreTable(ns), false);
    assert.equal(router.hasLegacyTable(ns), false);
  }
  const legacyOnly = createCapabilityRouter({
    capabilities: 0,
    legacyTables: { layout: { kind: 'legacy-layout' } },
  });
  assert.equal(legacyOnly.route('layout').kind, 'legacy-layout');
  assert.equal(legacyOnly.route('font'), null);

  const coreOnly = createCapabilityRouter({
    capabilities: FULL_MASK,
    coreTables: { font: { kind: 'core-font' } },
  });
  assert.equal(coreOnly.route('font').kind, 'core-font');
  assert.equal(coreOnly.route('layout'), null);
  assert.equal(coreOnly.hasCoreTable('font'), true);
  assert.equal(coreOnly.hasCoreTable('bogus'), false);
});

test('route: unknown namespace fails closed to legacy/null', () => {
  const { coreTables, legacyTables } = tables();
  const router = createCapabilityRouter({ capabilities: FULL_MASK, coreTables, legacyTables });
  for (const ns of ['bogus', '', 'Layout', undefined, null, 42]) {
    assert.equal(router.canUseCore(ns), false);
    assert.equal(router.routeKind(ns), 'legacy');
    assert.equal(router.route(ns), null);
    const d = router.decide(ns);
    assert.equal(d.known, false);
    assert.equal(d.reason, 'unknown-namespace');
    assert.equal(d.capabilityBit, 0);
  }
});

// ---------------------------------------------------------------------------
// Forced modes
// ---------------------------------------------------------------------------

test('mode legacy: always routes legacy even with a full mask', () => {
  const { coreTables, legacyTables } = tables();
  const router = createCapabilityRouter({ capabilities: FULL_MASK, mode: 'legacy', coreTables, legacyTables });
  for (const ns of CORE_NAMESPACES) {
    assert.equal(router.route(ns), legacyTables[ns]);
    assert.equal(router.canUseCore(ns), false);
    assert.equal(router.decide(ns).reason, 'mode-legacy');
    assert.equal(router.decide(ns).capabilitySet, true);
  }
  assert.equal(router.describe().namespaces.layout, true);
});

test('mode core: routes core only where the bit is set (fail-closed)', () => {
  const { coreTables, legacyTables } = tables();
  const mask = CORE_CAP.STYLE;
  const router = createCapabilityRouter({ capabilities: mask, mode: 'core', coreTables, legacyTables });
  assert.equal(router.route('style'), coreTables.style);
  assert.equal(router.decide('style').reason, 'mode-core');
  for (const ns of CORE_NAMESPACES) {
    if (ns === 'style') continue;
    assert.equal(router.route(ns), legacyTables[ns], `${ns} must stay legacy when its bit is clear`);
    assert.equal(router.decide(ns).reason, 'capability-bit-clear');
  }
});

test('force per-namespace: legacy forces stay legacy, core forces need the bit', () => {
  const { coreTables, legacyTables } = tables();
  const router = createCapabilityRouter({
    capabilities: CORE_CAP.LAYOUT,
    force: { layout: 'core', style: 'legacy', font: true },
    coreTables,
    legacyTables,
  });
  assert.equal(router.route('layout'), coreTables.layout);
  assert.equal(router.decide('layout').reason, 'forced-core');
  assert.equal(router.route('style'), legacyTables.style);
  assert.equal(router.decide('style').reason, 'forced-legacy');
  assert.equal(router.route('font'), legacyTables.font);
  assert.equal(router.decide('font').reason, 'forced-core-capability-missing');
  assert.equal(router.canUseCore('font'), false);

  const boolForce = createCapabilityRouter({
    capabilities: FULL_MASK,
    force: { render: false, layout: true },
    coreTables,
    legacyTables,
  });
  assert.equal(boolForce.route('render'), legacyTables.render);
  assert.equal(boolForce.route('layout'), coreTables.layout);

  const layered = createCapabilityRouter({
    capabilities: FULL_MASK,
    mode: 'core',
    force: { layout: 'legacy' },
    coreTables,
    legacyTables,
  });
  assert.equal(layered.route('layout'), legacyTables.layout);
  assert.equal(layered.route('style'), coreTables.style);
});

test('force: mode legacy still honors forced core when the bit is set', () => {
  const { coreTables, legacyTables } = tables();
  const router = createCapabilityRouter({
    capabilities: CORE_CAP.RENDER,
    mode: 'legacy',
    force: { render: 'core' },
    coreTables,
    legacyTables,
  });
  assert.equal(router.route('render'), coreTables.render);
  assert.equal(router.decide('render').reason, 'forced-core');
  assert.equal(router.decide('layout').reason, 'mode-legacy');
});

// ---------------------------------------------------------------------------
// One-shot helper + determinism
// ---------------------------------------------------------------------------

test('decideRoute: one-shot decisions match router decisions', () => {
  assert.equal(decideRoute(FULL_MASK, 'layout').route, 'core');
  assert.equal(decideRoute(0, 'layout').route, 'legacy');
  assert.equal(decideRoute(CORE_CAP.FONT, 'font').useCore, true);
  assert.equal(decideRoute(CORE_CAP.ARENA_HANDOFF, 'arena').useCore, true);
  assert.equal(decideRoute(FULL_MASK, 'bogus').reason, 'unknown-namespace');
  assert.equal(decideRoute(FULL_MASK, 'style', { mode: 'legacy' }).reason, 'mode-legacy');
  assert.equal(decideRoute(0, 'style', { force: { style: 'core' } }).reason, 'forced-core-capability-missing');
  assertRouterError(() => decideRoute(-1, 'layout'), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => decideRoute(0x7e, 'layout', { abi: 1 }), CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS);
});

test('determinism: repeated calls agree and inputs are not mutated', () => {
  const { coreTables, legacyTables } = tables();
  const options = { capabilities: CORE_CAP.LAYOUT | CORE_CAP.RENDER, coreTables, legacyTables };
  const router = createCapabilityRouter(options);
  const first = router.decide('layout');
  for (let i = 0; i < 5; i += 1) {
    assert.deepEqual(router.decide('layout'), first);
    assert.equal(router.route('render'), coreTables.render);
    assert.equal(router.route('font'), legacyTables.font);
  }
  assert.deepEqual(Object.keys(coreTables).sort(), [...CORE_NAMESPACES].sort());
  assert.deepEqual(Object.keys(legacyTables).sort(), [...CORE_NAMESPACES].sort());
  assert.equal(options.capabilities, CORE_CAP.LAYOUT | CORE_CAP.RENDER);
  assert.ok(Object.isFrozen(router.coreTables()));
  assert.ok(Object.isFrozen(router.legacyTables()));
});

test('exports-object router: artifacts without air_core_capabilities deny core use on read', () => {
  assertRouterError(
    () => createCapabilityRouter({ exports: { air_layout_abi_version: () => 2 } }),
    CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE,
  );
  const fakeCore = {
    air_core_abi_version: () => 5,
    air_core_capabilities: () => CORE_CAP.LAYOUT | CORE_CAP.STYLE,
  };
  const router = createCapabilityRouter({ exports: fakeCore, ...tables() });
  assert.equal(router.routeKind('layout'), 'core');
  assert.equal(router.routeKind('style'), 'core');
  assert.equal(router.routeKind('render'), 'legacy');
  assert.equal(router.routeKind('font'), 'legacy');
  assert.equal(router.routeKind('hit'), 'legacy');
  assert.equal(router.routeKind('arena'), 'legacy');
});
