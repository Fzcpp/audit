// M204 ABI v1/v2 dual-profile tests for air-kernel-core (pure JS).
//
// Covers the M199 §7-§8 compatibility window on the JS side:
//   - core-loader.mjs v2 export tables (156 functions / 157 required /
//     159 total) + CORE_CAPABILITY_BITS_V2 (0xffe) via explicit abi: 2,
//     with v1 defaults (109/112, 0x7e, abi 1) unchanged
//   - capability-router.mjs v2 caps/namespaces/prefixes (hit/svg/anim) via
//     explicit abi: 2, v1 defaults unchanged
//   - core-bootstrap.mjs v2 profile (7 namespaces, hit/svg/anim bindings
//     and namespace ABI 1) via explicit abi: 2, v1 defaults unchanged

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CORE_ABI_PROFILES,
  CORE_ABI_VERSION,
  CORE_ABI_VERSION_V2,
  CORE_CAPABILITY_BITS,
  CORE_CAPABILITY_BITS_V2,
  CORE_FUNCTION_EXPORTS,
  CORE_FUNCTION_EXPORTS_V2,
  CORE_FUNCTION_EXPORT_COUNT,
  CORE_FUNCTION_EXPORT_COUNT_V2,
  CORE_NAMESPACE_CAPABILITY_V2,
  CORE_NAMESPACE_EXPORTS_V2,
  CORE_REQUIRED_EXPORTS_V2,
  CORE_LOADER_ERROR,
  CoreLoaderError,
  loadCoreWasm,
  loadCoreWasmAsync,
  resolveCoreAbiProfile,
  validateCoreCapabilities,
  validateCoreExports,
} from '../../src/air-kernel-core/core-loader.mjs';
import {
  CAPABILITY_ROUTER_ERROR,
  CORE_CAP,
  CORE_CAP_V2,
  CORE_CAPABILITY_PROFILES,
  CORE_KNOWN_MASK,
  CORE_KNOWN_MASK_V2,
  CORE_NAMESPACES,
  CORE_NAMESPACES_V2,
  CORE_NAMESPACE_CAP,
  CORE_NAMESPACE_CAP_V2,
  CORE_NAMESPACE_PREFIX,
  CORE_NAMESPACE_PREFIX_V2,
  CapabilityRouterError,
  canUseCore,
  capabilityForNamespace,
  createCapabilityRouter,
  decideRoute,
  describeCapabilities,
  isKnownNamespace,
  resolveCapabilityProfile,
  validateCapabilities,
} from '../../src/air-kernel-core/capability-router.mjs';
import {
  CORE_BOOTSTRAP_ABI_PROFILES,
  CORE_BOOTSTRAP_NAMESPACES,
  CORE_BOOTSTRAP_NAMESPACES_V2,
  CORE_NAMESPACE_ABI_VERSION,
  CORE_NAMESPACE_ABI_VERSION_V2,
  CORE_NAMESPACE_ABI_EXPORT_V2,
  CORE_NAMESPACE_SESSION_V2,
  CoreBootstrapError,
  bootstrapCore,
  resolveBootstrapAbiProfile,
  validateBootstrapCore,
} from '../../src/air-kernel-core/core-bootstrap.mjs';

function buildCoreExports({ abi = 2, mask = 0xffe, overrides = {}, omit = [] } = {}) {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const exportsObj = {};
  const functionNames = abi === 2 ? CORE_FUNCTION_EXPORTS_V2 : CORE_FUNCTION_EXPORTS;
  for (const name of functionNames) exportsObj[name] = () => 0;
  exportsObj.air_layout_abi_version = () => 2;
  exportsObj.air_style_abi_version = () => 1;
  exportsObj.air_render_abi_version = () => 3;
  if (abi === 2) {
    exportsObj.air_hit_abi_version = () => 1;
    exportsObj.air_svg_abi_version = () => 1;
    exportsObj.air_anim_abi_version = () => 1;
  }
  let nextSession = 1;
  const sessionPrefixes = ['air_layout', 'air_style', 'air_render'];
  if (abi === 2) sessionPrefixes.push('air_hit', 'air_svg', 'air_anim');
  for (const prefix of sessionPrefixes) {
    exportsObj[`${prefix}_session_new`] = () => nextSession++;
    exportsObj[`${prefix}_session_free`] = () => 0;
  }
  exportsObj.air_core_abi_version = () => abi;
  exportsObj.air_core_capabilities = () => mask;
  exportsObj.memory = memory;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete exportsObj[key];
    else exportsObj[key] = value;
  }
  for (const key of omit) delete exportsObj[key];
  return { exports: exportsObj, memory, capabilities: mask };
}

// ---------------------------------------------------------------------------
// Constants and v1 default preservation
// ---------------------------------------------------------------------------

test('M204 v1 defaults stay unchanged while v2 tables add 47 functions / caps 0xffe', () => {
  // v1 defaults
  assert.equal(CORE_ABI_VERSION, 1);
  assert.equal(CORE_FUNCTION_EXPORT_COUNT, 109);
  assert.equal(CORE_FUNCTION_EXPORTS.length, 109);
  assert.equal(CORE_CAPABILITY_BITS.KNOWN_MASK, 0x7e);
  assert.equal(CORE_KNOWN_MASK, 0b1111110);
  assert.deepEqual(CORE_NAMESPACES, ['layout', 'style', 'render', 'font']);
  assert.deepEqual(CORE_NAMESPACE_ABI_VERSION, { layout: 2, style: 1, render: 3, font: null });

  // v2 loader tables (M234: includes the 2 M231 text-shadow output exports)
  assert.equal(CORE_ABI_VERSION_V2, 2);
  assert.equal(CORE_FUNCTION_EXPORT_COUNT_V2, 156);
  assert.equal(CORE_FUNCTION_EXPORTS_V2.length, 156);
  assert.equal(new Set(CORE_FUNCTION_EXPORTS_V2).size, 156);
  assert.equal(CORE_REQUIRED_EXPORTS_V2.length, 157);
  assert.equal(CORE_REQUIRED_EXPORTS_V2[156], 'memory');
  for (const name of CORE_FUNCTION_EXPORTS) assert.ok(CORE_FUNCTION_EXPORTS_V2.includes(name), name);
  for (const name of ['air_render_text_shadow_count', 'air_render_text_shadow_ptr']) {
    assert.ok(CORE_FUNCTION_EXPORTS_V2.includes(name), `core-loader v2 table must contain ${name}`);
  }
  assert.equal(CORE_FUNCTION_EXPORTS_V2.length - CORE_FUNCTION_EXPORTS.length, 47);
  assert.deepEqual(Object.keys(CORE_NAMESPACE_EXPORTS_V2).sort(), ['anim', 'font', 'hit', 'layout', 'render', 'style', 'svg']);
  assert.equal(CORE_NAMESPACE_EXPORTS_V2.layout.length, 40);
  assert.equal(CORE_NAMESPACE_EXPORTS_V2.render.length, 52);
  assert.equal(CORE_NAMESPACE_EXPORTS_V2.hit.length, 11);
  assert.equal(CORE_NAMESPACE_EXPORTS_V2.svg.length, 9);
  assert.equal(CORE_NAMESPACE_EXPORTS_V2.anim.length, 12);

  assert.equal(CORE_CAPABILITY_BITS_V2.KNOWN_MASK, 0xffe);
  assert.equal(CORE_CAPABILITY_BITS_V2.TEXT, 0x80);
  assert.equal(CORE_CAPABILITY_BITS_V2.HIT_TEST, 0x100);
  assert.equal(CORE_CAPABILITY_BITS_V2.SVG, 0x200);
  assert.equal(CORE_CAPABILITY_BITS_V2.ANIM, 0x400);
  assert.equal(CORE_CAPABILITY_BITS_V2.RENDER_EXT, 0x800);
  assert.deepEqual(
    Object.entries(CORE_NAMESPACE_CAPABILITY_V2),
    [['layout', 2], ['style', 4], ['render', 8], ['font', 16], ['hit', 0x100], ['svg', 0x200], ['anim', 0x400]],
  );
  assert.equal(CORE_ABI_PROFILES[1].abiVersion, 1);
  assert.equal(CORE_ABI_PROFILES[2].abiVersion, 2);
  assert.equal(resolveCoreAbiProfile(2), CORE_ABI_PROFILES[2]);
  assert.throws(
    () => resolveCoreAbiProfile(3),
    (err) => err instanceof CoreLoaderError && err.code === CORE_LOADER_ERROR.INVALID_OPTIONS,
  );

  // router constants
  assert.equal(CORE_CAP.TEXT, undefined, 'v1 CORE_CAP stays at bits 0..6');
  assert.equal(CORE_CAP_V2.TEXT, 0x80);
  assert.equal(CORE_CAP_V2.HIT_TEST, 0x100);
  assert.equal(CORE_CAP_V2.SVG, 0x200);
  assert.equal(CORE_CAP_V2.ANIM, 0x400);
  assert.equal(CORE_CAP_V2.RENDER_EXT, 0x800);
  assert.equal(CORE_KNOWN_MASK_V2, 0xffe);
  assert.deepEqual(CORE_NAMESPACES_V2, ['layout', 'style', 'render', 'font', 'hit', 'svg', 'anim']);
  assert.deepEqual(CORE_NAMESPACE_PREFIX_V2, {
    layout: 'air_layout_',
    style: 'air_style_',
    render: 'air_render_',
    font: 'fs_',
    hit: 'air_hit_',
    svg: 'air_svg_',
    anim: 'air_anim_',
  });
  assert.equal(CORE_NAMESPACE_CAP_V2.hit, 0x100);
  assert.equal(CORE_NAMESPACE_PREFIX.hit, undefined);
  assert.equal(CORE_NAMESPACE_CAP.hit, undefined);
  assert.equal(resolveCapabilityProfile(2), CORE_CAPABILITY_PROFILES[2]);
  assert.throws(
    () => resolveCapabilityProfile(3),
    (err) => err instanceof CapabilityRouterError && err.code === CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
  );

  // bootstrap constants
  assert.deepEqual(CORE_BOOTSTRAP_NAMESPACES, ['layout', 'style', 'render', 'font']);
  assert.deepEqual(CORE_BOOTSTRAP_NAMESPACES_V2, ['layout', 'style', 'render', 'font', 'hit', 'svg', 'anim']);
  assert.deepEqual(CORE_NAMESPACE_ABI_VERSION_V2, {
    layout: 2, style: 1, render: 3, font: null, hit: 1, svg: 1, anim: 1,
  });
  assert.deepEqual(CORE_NAMESPACE_ABI_EXPORT_V2, {
    layout: 'air_layout_abi_version',
    style: 'air_style_abi_version',
    render: 'air_render_abi_version',
    font: null,
    hit: 'air_hit_abi_version',
    svg: 'air_svg_abi_version',
    anim: 'air_anim_abi_version',
  });
  assert.equal(CORE_NAMESPACE_SESSION_V2.hit.namespace, 'air_hit');
  assert.equal(CORE_NAMESPACE_SESSION_V2.svg.newExport, 'air_svg_session_new');
  assert.equal(CORE_NAMESPACE_SESSION_V2.anim.freeExport, 'air_anim_session_free');
  assert.equal(CORE_BOOTSTRAP_ABI_PROFILES[2].abiVersion, 2);
  assert.equal(resolveBootstrapAbiProfile(2), CORE_BOOTSTRAP_ABI_PROFILES[2]);
  assert.throws(
    () => resolveBootstrapAbiProfile(3),
    (err) => err instanceof CoreBootstrapError && err.code === 'CORE_BOOTSTRAP_INVALID_OPTIONS',
  );
});

// ---------------------------------------------------------------------------
// core-loader v2
// ---------------------------------------------------------------------------

test('M204 core-loader: v1 capability validation stays strict; abi 2 accepts 0xffe and rejects bit 12', () => {
  // v1 default unchanged: bit 7 (0x80) is unknown.
  assert.throws(
    () => validateCoreCapabilities(0x80),
    (err) => err instanceof CoreLoaderError && err.code === CORE_LOADER_ERROR.INVALID_CAPABILITIES && err.unknownBits === 0x80,
  );
  assert.equal(validateCoreCapabilities(0x7e), 0x7e);

  // v2 profile
  assert.equal(validateCoreCapabilities(0xffe, { abi: 2 }), 0xffe);
  assert.equal(validateCoreCapabilities(0x7e, { abi: 2 }), 0x7e);
  assert.equal(validateCoreCapabilities(0x80, { abi: 2 }), 0x80);
  for (const mask of [0x02, 0x1e, 0x7e, 0x80, 0x100, 0x200, 0x400, 0x800, 0xffe]) {
    assert.equal(validateCoreCapabilities(mask, { abi: 2 }), mask);
  }
  assert.throws(
    () => validateCoreCapabilities(0x1000, { abi: 2 }),
    (err) => err instanceof CoreLoaderError && err.code === CORE_LOADER_ERROR.INVALID_CAPABILITIES && err.unknownBits === 0x1000,
  );
  assert.throws(
    () => validateCoreCapabilities(0x1ffe, { abi: 2 }),
    (err) => err instanceof CoreLoaderError && err.unknownBits === 0x1000,
  );
  assert.throws(
    () => validateCoreCapabilities(0xfff, { abi: 2 }),
    (err) => err instanceof CoreLoaderError && err.reservedBit === true,
  );
  assert.throws(
    () => validateCoreCapabilities(0xffe, { abi: 3 }),
    (err) => err instanceof CoreLoaderError && err.code === CORE_LOADER_ERROR.INVALID_OPTIONS,
  );
});

test('M204 core-loader: v2 export validation and loadCoreWasm(abi: 2) while default abi 1 rejects v2', async () => {
  const coreV2 = buildCoreExports({ abi: 2, mask: 0xffe });
  const loaded = validateCoreExports(coreV2.exports, { abi: 2 });
  assert.deepEqual(Object.keys(loaded).sort(), ['capabilities', 'exports', 'memory']);
  assert.equal(loaded.capabilities, 0xffe);

  // Default (abi 1) on a v2 module fails the ABI version check: every v1
  // export is present in v2, but air_core_abi_version() returns 2.
  assert.throws(
    () => validateCoreExports(coreV2.exports),
    (err) => err instanceof CoreLoaderError
      && err.code === CORE_LOADER_ERROR.ABI_VERSION_MISMATCH
      && err.abiVersion === 2
      && err.expected === 1,
  );

  // abi 2 on a v1 module fails closed on the 47 missing exports.
  const coreV1 = buildCoreExports({ abi: 1, mask: 0x7e });
  assert.throws(
    () => validateCoreExports(coreV1.exports, { abi: 2 }),
    (err) => {
      assert.ok(err instanceof CoreLoaderError);
      assert.equal(err.code, CORE_LOADER_ERROR.MISSING_EXPORT);
      assert.equal(err.missing.length, 47);
      assert.ok(err.missing.includes('air_hit_test'));
      assert.ok(err.missing.includes('air_svg_serialize'));
      assert.ok(err.missing.includes('air_anim_sample'));
      assert.ok(err.missing.includes('air_layout_glyphs_ptr'));
      assert.ok(err.missing.includes('air_render_draw_items_ptr'));
      return true;
    },
  );

  const sync = loadCoreWasm({ exports: coreV2.exports, abi: 2 });
  assert.equal(sync.capabilities, 0xffe);
  assert.equal(sync.exports.air_core_abi_version(), 2);
  const asyncLoaded = await loadCoreWasmAsync({ exports: coreV2.exports, abi: 2 });
  assert.equal(asyncLoaded.capabilities, 0xffe);

  assert.throws(
    () => loadCoreWasm({ exports: coreV2.exports }),
    (err) => err.code === CORE_LOADER_ERROR.ABI_VERSION_MISMATCH,
  );
  assert.throws(
    () => loadCoreWasm({ exports: coreV1.exports, abi: 2 }),
    (err) => err.code === CORE_LOADER_ERROR.MISSING_EXPORT,
  );
  assert.throws(
    () => loadCoreWasm({ exports: coreV2.exports, abi: 3 }),
    (err) => err.code === CORE_LOADER_ERROR.INVALID_OPTIONS,
  );

  // v2 caps outside 0xffe (bit 12) fail the capability validation.
  const badCaps = buildCoreExports({ abi: 2, mask: 0x1ffe });
  assert.throws(
    () => loadCoreWasm({ exports: badCaps.exports, abi: 2 }),
    (err) => err.code === CORE_LOADER_ERROR.INVALID_CAPABILITIES && err.unknownBits === 0x1000,
  );
});

// ---------------------------------------------------------------------------
// capability-router v2
// ---------------------------------------------------------------------------

test('M204 capability-router: abi 2 accepts 0xffe and routes hit/svg/anim; v1 defaults keep rejecting bit 7', () => {
  // v1 defaults unchanged.
  assert.throws(
    () => validateCapabilities(1 << 7),
    (err) => err instanceof CapabilityRouterError && err.code === CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
  );
  assert.equal(isKnownNamespace('hit'), false);
  assert.throws(
    () => capabilityForNamespace('hit'),
    (err) => err.code === CAPABILITY_ROUTER_ERROR.UNKNOWN_NAMESPACE,
  );
  assert.equal(canUseCore(0x7e, 'hit', { abi: 1 }), false);
  assert.throws(
    () => canUseCore(0xffe, 'hit', { abi: 1 }),
    (err) => err.code === CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
  );

  // v2 validation
  assert.equal(validateCapabilities(0xffe, { abi: 2 }), 0xffe);
  assert.equal(validateCapabilities(0x7e, { abi: 2 }), 0x7e);
  assert.equal(validateCapabilities(0x80, { abi: 2 }), 0x80);
  assert.throws(
    () => validateCapabilities(0x1000, { abi: 2 }),
    (err) => err instanceof CapabilityRouterError && err.details.unknownBits === 0x1000,
  );
  assert.throws(
    () => validateCapabilities(1, { abi: 2 }),
    (err) => err.details.reservedBit === true,
  );
  assert.throws(
    () => validateCapabilities(0xffe, { abi: 3 }),
    (err) => err instanceof CapabilityRouterError && err.code === CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
  );

  const full = describeCapabilities(0xffe, { abi: 2 });
  assert.equal(full.abi, 2);
  assert.deepEqual({ ...full.namespaces }, {
    layout: true, style: true, render: true, font: true, hit: true, svg: true, anim: true,
  });
  assert.deepEqual({ ...full.features }, {
    text: true, hitTest: true, svg: true, anim: true, renderExt: true,
  });
  const v1BitsOnly = describeCapabilities(0x7e, { abi: 2 });
  assert.equal(v1BitsOnly.namespaces.hit, false);
  assert.equal(v1BitsOnly.features.hitTest, false);
  assert.equal(v1BitsOnly.anyNamespace, true);
  // v1 describe shape keeps the four namespaces (features all false).
  const v1Full = describeCapabilities(0x7e);
  assert.deepEqual({ ...v1Full.namespaces }, { layout: true, style: true, render: true, font: true });
  assert.deepEqual({ ...v1Full.features }, {
    text: false, hitTest: false, svg: false, anim: false, renderExt: false,
  });

  assert.equal(isKnownNamespace('hit', { abi: 2 }), true);
  assert.equal(isKnownNamespace('svg', { abi: 2 }), true);
  assert.equal(isKnownNamespace('anim', { abi: 2 }), true);
  assert.equal(capabilityForNamespace('hit', { abi: 2 }), 0x100);
  assert.equal(capabilityForNamespace('svg', { abi: 2 }), 0x200);
  assert.equal(capabilityForNamespace('anim', { abi: 2 }), 0x400);
  assert.equal(canUseCore(0xffe, 'hit', { abi: 2 }), true);
  assert.equal(canUseCore(0x7e, 'hit', { abi: 2 }), false);
  assert.equal(canUseCore(0x80, 'hit', { abi: 2 }), false);
  assert.equal(canUseCore(0x80, 'layout', { abi: 2 }), false);
  assert.equal(canUseCore(0xffe, 'bogus', { abi: 2 }), false);

  const coreTables = {
    hit: { route: 'core-hit' },
    svg: { route: 'core-svg' },
    anim: { route: 'core-anim' },
    layout: { route: 'core-layout' },
  };
  const router = createCapabilityRouter({
    abi: 2,
    capabilities: 0xffe,
    coreTables,
    legacyTables: {},
    force: { anim: 'core' },
  });
  assert.equal(router.abi, 2);
  assert.equal(router.route('hit'), coreTables.hit);
  assert.equal(router.route('svg'), coreTables.svg);
  assert.equal(router.route('anim'), coreTables.anim);
  assert.equal(router.route('layout'), coreTables.layout);
  assert.equal(router.hasCoreTable('hit'), true);
  assert.equal(router.hasLegacyTable('hit'), false);
  assert.equal(router.decide('hit').capabilityBit, 0x100);
  assert.equal(router.decide('hit').useCore, true);
  assert.equal(router.decide('anim').reason, 'forced-core');
  assert.equal(router.describe().abi, 2);
  assert.equal(router.describe().namespaces.hit, true);

  const partial = createCapabilityRouter({
    abi: 2,
    capabilities: 0x7e,
    coreTables,
    legacyTables: {},
  });
  assert.equal(partial.route('hit'), null);
  assert.equal(partial.decide('hit').reason, 'capability-bit-clear');
  assert.equal(partial.route('layout'), coreTables.layout);

  // v1 router still rejects hit as a core table / force namespace.
  assert.throws(
    () => createCapabilityRouter({ capabilities: 0x7e, coreTables: { hit: {} } }),
    (err) => err.code === CAPABILITY_ROUTER_ERROR.INVALID_TABLES,
  );
  assert.throws(
    () => createCapabilityRouter({ abi: 2, capabilities: 0xffe, coreTables: { bogus: {} } }),
    (err) => err.code === CAPABILITY_ROUTER_ERROR.INVALID_TABLES,
  );

  assert.equal(decideRoute(0xffe, 'svg', { abi: 2 }).useCore, true);
  assert.equal(decideRoute(0x7e, 'svg').known, false);
  assert.throws(
    () => decideRoute(0xffe, 'svg'),
    (err) => err.code === CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
  );
});

// ---------------------------------------------------------------------------
// core-bootstrap v2
// ---------------------------------------------------------------------------

test('M204 core-bootstrap: v2 profile binds 7 namespaces with hit/svg/anim sessions; v1 default rejects v2 core', () => {
  const coreV2 = buildCoreExports({ abi: 2, mask: 0xffe });

  // Default abi 1 rejects the v2 core: 0xffe carries bits outside the v1
  // known mask (capabilities are validated before the ABI probe), and a v2
  // core advertising only v1 bits fails the abi-version probe.
  assert.throws(
    () => bootstrapCore(coreV2),
    (err) => err instanceof CoreBootstrapError && err.code === 'CORE_BOOTSTRAP_CAPABILITIES_INVALID',
  );
  const coreV2V1Mask = buildCoreExports({ abi: 2, mask: 0x7e });
  assert.throws(
    () => bootstrapCore(coreV2V1Mask),
    (err) => err instanceof CoreBootstrapError
      && err.code === 'CORE_BOOTSTRAP_ABI_VERSION_MISMATCH'
      && err.expected === 1
      && err.actual === 2,
  );
  assert.throws(
    () => bootstrapCore(coreV2, { abi: 3 }),
    (err) => err.code === 'CORE_BOOTSTRAP_INVALID_OPTIONS' && err.key === 'abi',
  );

  const boot = bootstrapCore(coreV2, { abi: 2, require: ['layout', 'style', 'render', 'font', 'hit', 'svg', 'anim'] });
  assert.equal(boot.abiVersion, 2);
  assert.equal(boot.capabilities, 0xffe);
  assert.equal(boot.capabilitiesInfo.abi, 2);
  assert.equal(boot.capabilitiesInfo.features.hitTest, true);
  assert.deepEqual({ ...boot.capabilitiesInfo.namespaces }, {
    layout: true, style: true, render: true, font: true, hit: true, svg: true, anim: true,
  });
  assert.deepEqual(Object.keys(boot.namespaces), ['layout', 'style', 'render', 'font', 'hit', 'svg', 'anim']);

  const expectedAbi = { layout: 2, style: 1, render: 3, font: null, hit: 1, svg: 1, anim: 1 };
  for (const ns of CORE_BOOTSTRAP_NAMESPACES_V2) {
    const descriptor = boot.namespaces[ns];
    assert.equal(descriptor.claimed, true, `${ns}.claimed`);
    assert.equal(descriptor.available, true, `${ns}.available`);
    assert.equal(descriptor.abiVersionActual, expectedAbi[ns], `${ns}.abiVersionActual`);
    assert.equal(boot.canUse(ns), true, `${ns}.canUse`);
    assert.equal(boot.isAvailable(ns), true, `${ns}.isAvailable`);
    assert.ok(descriptor.exports, `${ns}.exports`);
    assert.equal(descriptor.exports.memory, coreV2.memory);
    assert.equal(descriptor.exports.air_core_abi_version(), 2);
    assert.equal(descriptor.exports.air_core_capabilities(), 0xffe);
    assert.ok(descriptor.binding, `${ns}.binding`);
    assert.equal(boot.requireBinding(ns), descriptor.binding);
    if (ns === 'font') assert.equal(descriptor.sessions, null);
    else assert.ok(descriptor.sessions, `${ns}.sessions`);
  }
  assert.equal(boot.namespaces.hit.exports.air_hit_test(), 0);
  assert.equal(boot.namespaces.svg.exports.air_svg_serialize(), 0);
  assert.equal(boot.namespaces.anim.exports.air_anim_sample(), 0);
  assert.equal(boot.namespaces.hit.sessions.namespace, 'air_hit');
  assert.equal(boot.namespaces.svg.sessions.namespace, 'air_svg');
  assert.equal(boot.namespaces.anim.sessions.namespace, 'air_anim');

  assert.equal(boot.bindings.hit.namespace, 'hit');
  assert.equal(boot.bindings.hit.sessionNamespace, 'air_hit');
  assert.equal(boot.bindings.hit.sessions, boot.namespaces.hit.sessions);
  assert.equal(boot.bindings.hit.exports, boot.namespaces.hit.exports);
  assert.equal(boot.bindings.svg.namespace, 'svg');
  assert.equal(boot.bindings.anim.namespace, 'anim');
  assert.equal(boot.namespaces.hit.binding, boot.bindings.hit);
  assert.equal(boot.namespaces.svg.binding, boot.bindings.svg);
  assert.equal(boot.namespaces.anim.binding, boot.bindings.anim);
  assert.deepEqual(boot.describe().bindings, {
    layout: true,
    style: true,
    renderPlan: true,
    runtime: true,
    font: true,
    hit: true,
    svg: true,
    anim: true,
  });
  assert.equal(boot.describe().abiVersion, 2);
  assert.deepEqual(Object.keys(boot.describe().namespaces), ['layout', 'style', 'render', 'font', 'hit', 'svg', 'anim']);

  const validated = validateBootstrapCore(coreV2, { abi: 2 });
  assert.deepEqual(Object.keys(validated), ['exports', 'memory', 'capabilities']);
  assert.equal(validated.capabilities, 0xffe);
  assert.throws(
    () => validateBootstrapCore(coreV2),
    (err) => err.code === 'CORE_BOOTSTRAP_CAPABILITIES_INVALID',
  );
  assert.throws(
    () => validateBootstrapCore(coreV2V1Mask),
    (err) => err.code === 'CORE_BOOTSTRAP_ABI_VERSION_MISMATCH',
  );
});

test('M204 core-bootstrap v2 negatives: partial masks, missing exports, namespace abi mismatch', () => {
  // v1 capability mask under abi 2: hit/svg/anim unclaimed and fail closed
  // when required.
  const coreV1Mask = buildCoreExports({ abi: 2, mask: 0x7e });
  const bootPartial = bootstrapCore(coreV1Mask, { abi: 2 });
  for (const ns of ['hit', 'svg', 'anim']) {
    const descriptor = bootPartial.namespaces[ns];
    assert.equal(descriptor.claimed, false);
    assert.equal(descriptor.available, false);
    assert.equal(descriptor.reason, 'capability-bit-not-set');
    assert.equal(descriptor.binding, null);
    assert.equal(bootPartial.bindings[ns], null);
  }
  assert.equal(bootPartial.canUse('hit'), false);
  assert.ok(bootPartial.bindings.layout);
  assert.throws(
    () => bootstrapCore(coreV1Mask, { abi: 2, require: ['hit'] }),
    (err) => err.code === 'CORE_BOOTSTRAP_CAPABILITY_MISSING'
      && err.namespace === 'hit'
      && err.capabilityBit === 0x100
      && err.capabilities === 0x7e,
  );

  // Missing a hit export while the cap bit is set fails closed.
  const missingHit = buildCoreExports({ abi: 2, mask: 0xffe, omit: ['air_hit_test'] });
  assert.throws(
    () => bootstrapCore(missingHit, { abi: 2 }),
    (err) => err.code === 'CORE_BOOTSTRAP_NAMESPACE_EXPORTS_MISSING'
      && err.namespace === 'hit'
      && err.missing.includes('air_hit_test'),
  );

  // Wrong namespace ABI version for a new namespace fails closed.
  const badHitAbi = buildCoreExports({
    abi: 2,
    mask: 0xffe,
    overrides: { air_hit_abi_version: () => 2 },
  });
  assert.throws(
    () => bootstrapCore(badHitAbi, { abi: 2 }),
    (err) => err.code === 'CORE_BOOTSTRAP_NAMESPACE_ABI_VERSION_MISMATCH'
      && err.namespace === 'hit'
      && err.expected === 1
      && err.actual === 2,
  );

  // v1 requirement names works the same; v2-only names are unknown under abi 1.
  const coreV1 = buildCoreExports({ abi: 1, mask: 0x7e });
  assert.throws(
    () => bootstrapCore(coreV1, { require: ['hit'] }),
    (err) => err.code === 'CORE_BOOTSTRAP_UNKNOWN_NAMESPACE',
  );
  assert.throws(
    () => bootstrapCore(coreV2MinimalOk(), { abi: 2, require: ['bogus'] }),
    (err) => err.code === 'CORE_BOOTSTRAP_UNKNOWN_NAMESPACE',
  );
});

function coreV2MinimalOk() {
  return buildCoreExports({ abi: 2, mask: 0xffe });
}
