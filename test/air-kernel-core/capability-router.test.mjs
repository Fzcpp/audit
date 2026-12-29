/**
 * M102 tests: pure JS capability router for dual-path migration.
 *
 * Matrix covers: bit definitions vs. the four committed namespace prefixes,
 * mask validation (reserved bit, unknown bits, non-u32), exports-object
 * reading, canUseCore / decide / route across every namespace x bit
 * combination, forced modes (global + per-namespace), table routing with
 * missing tables, and fail-closed construction errors.
 *
 * Pure Node: imports only the router under test (no wasm instantiation).
 * The four namespace prefixes are pinned against the export sections of
 * the committed dist artifacts (`crates/<crate>/dist/*.wasm`) in the
 * "prefixes match committed dist exports" test below. The cross-kernel
 * ABI matrix pin (test/air-kernel-core/abi-matrix.test.mjs) lands later
 * with M107; until then the dist pin here is this diff's prefix evidence.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  CAPABILITY_ROUTER_ERROR,
  CapabilityRouterError,
  CORE_CAP,
  CORE_KNOWN_MASK,
  CORE_NAMESPACES,
  CORE_NAMESPACE_CAP,
  CORE_NAMESPACE_PREFIX,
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
  validateCapabilities,
} from '../../src/air-kernel-core/capability-router.mjs';

const FULL_MASK = CORE_KNOWN_MASK; // all namespace bits + shared-memory + zero-copy
const CORE_ONLY_MASK = CORE_CAP.LAYOUT | CORE_CAP.STYLE | CORE_CAP.RENDER | CORE_CAP.FONT;

function tables() {
  return {
    coreTables: {
      layout: { kind: 'core-layout' },
      style: { kind: 'core-style' },
      render: { kind: 'core-render' },
      font: { kind: 'core-font' },
    },
    legacyTables: {
      layout: { kind: 'legacy-layout' },
      style: { kind: 'legacy-style' },
      render: { kind: 'legacy-render' },
      font: { kind: 'legacy-font' },
    },
  };
}

function assertRouterError(fn, code) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof CapabilityRouterError, `expected CapabilityRouterError, got ${err}`);
    assert.equal(err.name, 'CapabilityRouterError');
    assert.equal(err.code, code);
    assert.ok(typeof err.message === 'string' && err.message.length > 0);
    return true;
  });
}

function throwingGetterObject(entries) {
  const obj = {};
  for (const [key, value] of Object.entries(entries)) {
    Object.defineProperty(obj, key, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error(`hostile getter ${key}`);
      },
    });
    void value;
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
// Capability bits
// ---------------------------------------------------------------------------

test('bits: namespace bits, prefix table and known mask are consistent', () => {
  assert.equal(CORE_CAP.RESERVED, 1 << 0);
  assert.equal(CORE_CAP.LAYOUT, 1 << 1);
  assert.equal(CORE_CAP.STYLE, 1 << 2);
  assert.equal(CORE_CAP.RENDER, 1 << 3);
  assert.equal(CORE_CAP.FONT, 1 << 4);
  assert.equal(CORE_CAP.SHARED_MEMORY, 1 << 5);
  assert.equal(CORE_CAP.ZERO_COPY_ARENA, 1 << 6);

  assert.deepEqual([...CORE_NAMESPACES].sort(), ['font', 'layout', 'render', 'style']);
  assert.equal(CORE_NAMESPACE_PREFIX.layout, 'air_layout_');
  assert.equal(CORE_NAMESPACE_PREFIX.style, 'air_style_');
  assert.equal(CORE_NAMESPACE_PREFIX.render, 'air_render_');
  assert.equal(CORE_NAMESPACE_PREFIX.font, 'fs_');

  for (const ns of CORE_NAMESPACES) {
    assert.equal(capabilityForNamespace(ns), CORE_NAMESPACE_CAP[ns]);
    assert.equal(CORE_KNOWN_MASK & CORE_NAMESPACE_CAP[ns], CORE_NAMESPACE_CAP[ns]);
    assert.ok(isKnownNamespace(ns));
  }
  // Bits are singletons and disjoint; reserved bit is outside the known mask.
  const bits = Object.values(CORE_NAMESPACE_CAP);
  assert.equal(new Set(bits).size, bits.length);
  assert.equal(CORE_KNOWN_MASK & CORE_CAP.RESERVED, 0);
  assert.equal(CORE_KNOWN_MASK, 0b1111110);
});

test('prefixes: CORE_NAMESPACE_PREFIX matches committed dist export names', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const distByNamespace = {
    layout: 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm',
    style: 'crates/audit-style-kernel/dist/audit_style_kernel.wasm',
    render: 'crates/audit-render-plan-kernel/dist/audit_render_plan_kernel.wasm',
    font: 'crates/audit-font-shaper/dist/audit_font_shaper.wasm',
  };
  // Export counts are the wave3 provenance counts for the committed
  // artifacts (memory + __data_end/__heap_base included); the teeth are
  // (a) every export name outside that shared footer carries the router's
  // prefix for its namespace and (b) the per-namespace prefixed count
  // never drops below the floor. A wrong prefix string in the router
  // turns this test red even before M107's abi-matrix pin lands.
  const expectedPrefixedFloor = { layout: 34, style: 15, render: 43, font: 15 };
  for (const ns of CORE_NAMESPACES) {
    const file = join(here, '..', '..', distByNamespace[ns]);
    const module = new WebAssembly.Module(readFileSync(file));
    const prefix = CORE_NAMESPACE_PREFIX[ns];
    const names = WebAssembly.Module.exports(module).map((entry) => entry.name);
    const prefixed = names.filter((name) => name.startsWith(prefix));
    assert.ok(
      prefixed.length >= expectedPrefixedFloor[ns],
      `${ns}: expected at least ${expectedPrefixedFloor[ns]} ${prefix}* exports in ${distByNamespace[ns]}, got ${prefixed.length}`,
    );
    for (const name of names) {
      assert.ok(
        name === 'memory' || name === '__data_end' || name === '__heap_base' || name.startsWith(prefix),
        `${ns}: export ${JSON.stringify(name)} does not carry the ${prefix} prefix`,
      );
    }
    assert.equal(WebAssembly.Module.imports(module).length, 0, `${ns}: dist artifact must have 0 imports`);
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

test('validate: 0 and full masks are valid and returned unsigned', () => {
  assert.equal(validateCapabilities(0), 0);
  assert.equal(validateCapabilities(FULL_MASK), FULL_MASK);
  assert.equal(validateCapabilities(CORE_ONLY_MASK), CORE_ONLY_MASK);
  assert.equal(isValidCapabilities(0), true);
  assert.equal(isValidCapabilities(FULL_MASK), true);
});

test('validate: reserved bit 0 is rejected', () => {
  assertRouterError(() => validateCapabilities(CORE_CAP.RESERVED), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => validateCapabilities(FULL_MASK | CORE_CAP.RESERVED), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assert.equal(isValidCapabilities(1), false);
});

test('validate: unknown bits are rejected, never masked off', () => {
  // bit 7 and the high bit are outside this revision's known mask.
  assertRouterError(() => validateCapabilities(1 << 7), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => validateCapabilities(FULL_MASK | (1 << 7)), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => validateCapabilities(0x80000000), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => validateCapabilities(0xffffffff), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assert.equal(isValidCapabilities(1 << 7), false);
  assert.equal(isValidCapabilities(0xffffffff), false);
});

test('validate: non-u32 values are rejected', () => {
  const bad = [-1, 1.5, NaN, Infinity, -Infinity, 0x100000000, '2', '0', null, undefined, true, [], {}, 2n, Symbol('x')];
  for (const value of bad) {
    assertRouterError(() => validateCapabilities(value), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
    assert.equal(isValidCapabilities(value), false);
  }
});

test('describeCapabilities: namespace + feature snapshot', () => {
  const full = describeCapabilities(FULL_MASK);
  assert.equal(full.mask, FULL_MASK);
  assert.deepEqual({ ...full.namespaces }, { layout: true, style: true, render: true, font: true });
  assert.equal(full.sharedMemory, true);
  assert.equal(full.zeroCopyArena, true);
  assert.equal(full.anyNamespace, true);
  assert.ok(Object.isFrozen(full));
  assert.ok(Object.isFrozen(full.namespaces));

  const none = describeCapabilities(0);
  assert.deepEqual({ ...none.namespaces }, { layout: false, style: false, render: false, font: false });
  assert.equal(none.sharedMemory, false);
  assert.equal(none.zeroCopyArena, false);
  assert.equal(none.anyNamespace, false);

  const layoutOnly = describeCapabilities(CORE_CAP.LAYOUT | CORE_CAP.SHARED_MEMORY);
  assert.equal(layoutOnly.namespaces.layout, true);
  assert.equal(layoutOnly.namespaces.style, false);
  assert.equal(layoutOnly.sharedMemory, true);
  assert.equal(layoutOnly.zeroCopyArena, false);

  assertRouterError(() => describeCapabilities(-1), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
});

// ---------------------------------------------------------------------------
// Reading capabilities from exports / wrappers
// ---------------------------------------------------------------------------

test('readCapabilitiesFromExports: reads and validates the export', () => {
  const exportsObj = { air_core_capabilities: () => CORE_ONLY_MASK };
  assert.equal(readCapabilitiesFromExports(exportsObj), CORE_ONLY_MASK);

  // `this` binding is preserved for host objects that need it.
  const bound = { mask: CORE_CAP.LAYOUT, air_core_capabilities() { return this.mask; } };
  assert.equal(readCapabilitiesFromExports(bound), CORE_CAP.LAYOUT);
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
  // A present export returning an invalid mask is an invalid-mask error.
  assertRouterError(
    () => readCapabilitiesFromExports({ air_core_capabilities: () => -1 }),
    CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
  );
  assertRouterError(
    () => readCapabilitiesFromExports({ air_core_capabilities: () => (1 << 7) }),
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
  assertRouterError(() => resolveCapabilities(1 << 7), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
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
  // Unknown namespaces deny (legacy) instead of throwing.
  assert.equal(canUseCore(FULL_MASK, 'bogus'), false);
  assert.equal(canUseCore(FULL_MASK, ''), false);
  assert.equal(canUseCore(FULL_MASK, undefined), false);
  assert.equal(canUseCore(FULL_MASK, null), false);
  // Exports-object form works too.
  assert.equal(canUseCore({ air_core_capabilities: () => CORE_CAP.LAYOUT }, 'layout'), true);
  assert.equal(canUseCore({ air_core_capabilities: () => CORE_CAP.LAYOUT }, 'font'), false);
  // Invalid masks throw even for unknown namespaces (fail-closed first).
  assertRouterError(() => canUseCore(-1, 'layout'), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => canUseCore(1 << 7, 'bogus'), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => canUseCore(undefined, 'layout'), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
});

// ---------------------------------------------------------------------------
// Router construction
// ---------------------------------------------------------------------------

test('router: construction from mask, exports and wrappers; frozen surface', () => {
  const byMask = createCapabilityRouter({ capabilities: CORE_ONLY_MASK, ...tables() });
  assert.equal(byMask.capabilities, CORE_ONLY_MASK);
  assert.equal(byMask.mode(), CORE_ROUTER_MODE.AUTO);
  assert.ok(Object.isFrozen(byMask));
  assert.deepEqual({ ...byMask.describe().namespaces }, { layout: true, style: true, render: true, font: true });

  const byExports = createCapabilityRouter({ exports: { air_core_capabilities: () => CORE_CAP.LAYOUT } });
  assert.equal(byExports.capabilities, CORE_CAP.LAYOUT);

  const byWrapper = createCapabilityRouter({ capabilities: { capabilities: CORE_CAP.FONT } });
  assert.equal(byWrapper.capabilities, CORE_CAP.FONT);

  const byMaskAlias = createCapabilityRouter({ mask: CORE_CAP.STYLE });
  assert.equal(byMaskAlias.capabilities, CORE_CAP.STYLE);
});

test('router: missing or invalid capabilities fail construction', () => {
  assertRouterError(() => createCapabilityRouter(), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => createCapabilityRouter({}), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => createCapabilityRouter({ capabilities: -1 }), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => createCapabilityRouter({ capabilities: 1 << 7 }), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => createCapabilityRouter({ capabilities: 1 }), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
  assertRouterError(() => createCapabilityRouter({ exports: {} }), CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE);
  assertRouterError(() => createCapabilityRouter(null), CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS);
  assertRouterError(() => createCapabilityRouter('mask'), CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS);
});

test('hostile getters: resolveCapabilities wraps throwing getters (o1)', () => {
  // Throwing air_core_capabilities probe (mirrors readCapabilitiesFromExports).
  assertRouterError(
    () => resolveCapabilities(throwingGetterObject({ air_core_capabilities: true })),
    CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE,
  );
  // Throwing capabilities wrapper getter.
  assertRouterError(
    () => resolveCapabilities(throwingGetterObject({ capabilities: true })),
    CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
  );
  // Throwing airCoreCapabilities wrapper getter.
  assertRouterError(
    () => resolveCapabilities(throwingGetterObject({ airCoreCapabilities: true })),
    CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
  );
  // canUseCore goes through resolveCapabilities, so it inherits the wrap.
  assertRouterError(
    () => canUseCore(throwingGetterObject({ capabilities: true }), 'layout'),
    CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
  );
});

test('hostile getters: createCapabilityRouter wraps options-mode getter (o2)', () => {
  const options = { capabilities: FULL_MASK };
  Object.defineProperty(options, 'mode', {
    enumerable: true,
    get() { throw new Error('hostile mode'); },
  });
  assertRouterError(() => createCapabilityRouter(options), CAPABILITY_ROUTER_ERROR.INVALID_MODE);

  // The constructor also wraps its capabilities / exports / mask getters.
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
  // Revoked exports objects fail closed through the same wrapped reads.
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
  const err = assertRouterError(
    () => createCapabilityRouter(options),
    CAPABILITY_ROUTER_ERROR.INVALID_MODE,
  );
  const captured = assertRouterCause(
    () => createCapabilityRouter(options),
    CAPABILITY_ROUTER_ERROR.INVALID_MODE,
  );
  assert.equal(captured.cause, hostileThrown);
  void err;
});

test('decideRoute: non-plain-object options reject INVALID_OPTIONS (o5)', () => {
  for (const bad of ['x', 42, true, [], null, () => {}, new Date(0)]) {
    assertRouterError(() => decideRoute(FULL_MASK, 'layout', bad), CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS);
  }
  // Omitted / plain-object options still work.
  assert.equal(decideRoute(FULL_MASK, 'layout').route, 'core');
  assert.equal(decideRoute(FULL_MASK, 'layout', {}).route, 'core');
  assert.equal(decideRoute(FULL_MASK, 'layout', Object.create(null)).route, 'core');
  // A throwing mode getter inside a plain options object is wrapped too.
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
  const mask = CORE_CAP.LAYOUT | CORE_CAP.FONT;
  const router = createCapabilityRouter({ capabilities: mask, coreTables, legacyTables });
  assert.equal(router.route('layout'), coreTables.layout);
  assert.equal(router.route('font'), coreTables.font);
  assert.equal(router.route('style'), legacyTables.style);
  assert.equal(router.route('render'), legacyTables.render);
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
    // The describe snapshot still reports advertised capabilities honestly.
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
  for (const ns of ['layout', 'render', 'font']) {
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
  // font forced core but bit clear -> fail-closed legacy.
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

  // Forced legacy wins over mode core; forced core wins over mode auto.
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
  assert.equal(router.route('layout'), legacyTables.layout);
  assert.equal(router.decide('layout').reason, 'mode-legacy');
});

// ---------------------------------------------------------------------------
// One-shot helper + determinism
// ---------------------------------------------------------------------------

test('decideRoute: one-shot decisions match router decisions', () => {
  assert.equal(decideRoute(FULL_MASK, 'layout').route, 'core');
  assert.equal(decideRoute(0, 'layout').route, 'legacy');
  assert.equal(decideRoute(CORE_CAP.FONT, 'font').useCore, true);
  assert.equal(decideRoute(FULL_MASK, 'bogus').reason, 'unknown-namespace');
  assert.equal(decideRoute(FULL_MASK, 'style', { mode: 'legacy' }).reason, 'mode-legacy');
  assert.equal(decideRoute(0, 'style', { force: { style: 'core' } }).reason, 'forced-core-capability-missing');
  assertRouterError(() => decideRoute(-1, 'layout'), CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES);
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
  // Registered tables come back frozen (construction copies the maps).
  assert.ok(Object.isFrozen(router.coreTables()));
  assert.ok(Object.isFrozen(router.legacyTables()));
});

test('exports-object router: legacy artifacts without air_core_capabilities deny core use on read', () => {
  // A legacy per-kernel artifact exposes only its namespaced abi-version
  // export; the router refuses to invent a capability probe for it.
  assertRouterError(
    () => createCapabilityRouter({ exports: { air_layout_abi_version: () => 2 } }),
    CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE,
  );
  const fakeCore = {
    air_core_abi_version: () => 1,
    air_core_capabilities: () => CORE_CAP.LAYOUT | CORE_CAP.STYLE,
  };
  const router = createCapabilityRouter({ exports: fakeCore, ...tables() });
  assert.equal(router.routeKind('layout'), 'core');
  assert.equal(router.routeKind('style'), 'core');
  assert.equal(router.routeKind('render'), 'legacy');
  assert.equal(router.routeKind('font'), 'legacy');
});
