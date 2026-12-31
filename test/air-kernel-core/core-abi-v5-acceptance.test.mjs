// M418/M442/M456: core ABI v5 acceptance across core-loader,
// capability-router, core-bootstrap and handoff-segments. Exercises the
// committed crates/audit-core/dist-v5/audit_core.wasm (322 exports = 321
// functions + memory, 0 globals, abi 5, caps 0x7ffffffe) and
// the ABI 4/5 candidate selection; the default core artifact is dist-v5.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CORE_ABI_PROFILES,
  CORE_ABI_VERSION_V5,
  CORE_CAPABILITY_BITS_V5,
  CORE_FUNCTION_EXPORTS_V5,
  CORE_FUNCTION_EXPORT_COUNT_V5,
  CORE_NAMESPACE_EXPORTS_V5,
  CORE_REQUIRED_EXPORTS_V5,
  CORE_WASM_RELATIVE_PATH_V5,
  CoreLoaderError,
  CORE_LOADER_ERROR,
  loadCoreWasm,
  resolveCoreAbiProfile,
  resolveCoreAbiProfiles,
  validateCoreCapabilities,
} from '../../src/air-kernel-core/core-loader.mjs';
import {
  CORE_CAP_V5,
  CORE_KNOWN_MASK_V5,
  CORE_NAMESPACE_CAP_V5,
  CORE_NAMESPACES_V5,
  CapabilityRouterError,
  CAPABILITY_ROUTER_ERROR,
  describeCapabilities,
  resolveCapabilityProfile,
  validateCapabilities,
} from '../../src/air-kernel-core/capability-router.mjs';
import {
  CORE_BOOTSTRAP_ABI_PROFILES,
  bootstrapCore,
  resolveBootstrapAbiProfile,
} from '../../src/air-kernel-core/core-bootstrap.mjs';
import {
  CORE_HANDOFF_KNOWN_CAPABILITIES_V5,
  CORE_HANDOFF_SUPPORTED_ABI_VERSIONS,
  loadCoreHandoff,
} from '../../src/air-kernel-core/handoff-segments.mjs';
import { AUDIT_CORE_V5_ADDITIVE_EXPORTS } from '../../src/platform/wx/wx-wasm-loader.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST_V5 = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');

const V5_BYTES = fs.readFileSync(DIST_V5);

// M555: dist-v4 is deleted from the tree. Retired ABI 4 core behavior is
// proven with an in-memory reduced copy of dist-v5 whose export section drops
// the 95 additive v5 slice names (205 remaining = 191 v4 base + 2 core ABI +
// memory + __data_end + __heap_base), so core-loader reports the 95 missing
// ABI 5 function exports.
function readLeb(bytes, offset) {
  let value = 0;
  let shift = 0;
  let pos = offset;
  for (;;) {
    const b = bytes[pos++];
    value |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: value >>> 0, next: pos };
    shift += 7;
  }
}

function encodeLeb(value) {
  const out = [];
  let v = value >>> 0;
  for (;;) {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
    if (v === 0) return out;
  }
}

function makeReducedCoreBytes() {
  const drop = new Set(AUDIT_CORE_V5_ADDITIVE_EXPORTS);
  const sections = [];
  let offset = 8;
  while (offset < V5_BYTES.length) {
    const id = V5_BYTES[offset++];
    const sizeInfo = readLeb(V5_BYTES, offset);
    offset = sizeInfo.next;
    let payload = V5_BYTES.slice(offset, offset + sizeInfo.value);
    offset += sizeInfo.value;
    if (id === 7) {
      const countInfo = readLeb(payload, 0);
      let p = countInfo.next;
      const kept = [];
      for (let i = 0; i < countInfo.value; i += 1) {
        const start = p;
        const lenInfo = readLeb(payload, p);
        p = lenInfo.next + lenInfo.value;
        const name = Buffer.from(payload.buffer, payload.byteOffset + lenInfo.next, lenInfo.value).toString('utf8');
        const kind = payload[p++];
        p = readLeb(payload, p).next;
        if (!drop.has(name)) kept.push(payload.slice(start, p));
      }
      payload = Buffer.concat([Buffer.from(encodeLeb(kept.length)), ...kept]);
    }
    sections.push(Buffer.concat([Buffer.from([id, ...encodeLeb(payload.length)]), payload]));
  }
  return Buffer.concat([Buffer.from(V5_BYTES.slice(0, 8)), ...sections]);
}

const V4_BYTES = makeReducedCoreBytes();

const V5_ADDITIVE_NAMES = Object.freeze([
  'air_layout_text_abi_version',
  'air_layout_sticky_set_scroll',
  'air_style_selector_abi_version',
  'air_style_selector_query',
  'air_render_set_context',
  'air_render_item_instance_range_count',
  'air_render_set_clip_refbox',
  'air_render_filter_matrix_count',
  'air_render_bg_geometry_count',
  'air_render_filter_step_matrix_count',
  'air_render_bg_conic_count',
  'air_render_group_bounds_compute',
  'air_style_value_parse_length',
  'air_style_value_evaluate_calc',
  'air_style_value_parse_keyframes',
  'air_style_inline_parse_css_text',
  'air_svg_query_abi_version',
  'fs_atlas_plan',
]);

test('M418/M442/M456/M518/M531/M545/M142 core-loader ABI v5 profile tables: 321 functions / 322 required / caps 0x7ffffffe', () => {
  const profile = CORE_ABI_PROFILES[5];
  assert.ok(profile);
  assert.equal(CORE_ABI_VERSION_V5, 5);
  assert.equal(profile.abi, 5);
  assert.equal(profile.abiVersion, 5);
  assert.equal(CORE_FUNCTION_EXPORT_COUNT_V5, 321);
  assert.equal(CORE_FUNCTION_EXPORTS_V5.length, 321);
  assert.equal(CORE_REQUIRED_EXPORTS_V5.length, 322);
  assert.equal(new Set(CORE_FUNCTION_EXPORTS_V5).size, 321, 'no duplicate v5 function names');
  assert.equal(CORE_WASM_RELATIVE_PATH_V5, 'crates/audit-core/dist-v5/audit_core.wasm');
  assert.equal(CORE_CAPABILITY_BITS_V5.KNOWN_MASK, 0x7ffffffe);
  assert.equal(profile.capabilityBits.KNOWN_MASK, 0x7ffffffe);
  for (const bit of [
    'RENDER_S2F_CONTEXT', 'RENDER_S2I_INSTANCE_RANGE', 'RENDER_GEOM_CLIP',
    'LAYOUT_TEXT', 'STYLE_SELECTOR_PARSE', 'SVG_QUERY', 'FONT_ATLAS_PLAN',
    'RENDER_FILTER_MATRIX', 'RENDER_BG_GEOMETRY', 'LAYOUT_STICKY_V1',
    'STYLE_SELECTOR_QUERY', 'RENDER_FILTER_STEP_MATRIX', 'RENDER_BG_CONIC',
    'RENDER_GROUP_BOUNDS', 'STYLE_VALUES_PARSE', 'STYLE_INLINE_PARSE',
  ]) {
    assert.equal(typeof CORE_CAPABILITY_BITS_V5[bit], 'number', `${bit} bit defined`);
  }
  assert.equal(CORE_CAPABILITY_BITS_V5.LAYOUT_STICKY_V1, 0x1000000);
  assert.equal(CORE_CAPABILITY_BITS_V5.STYLE_SELECTOR_QUERY, 0x2000000);
  assert.equal(CORE_CAPABILITY_BITS_V5.RENDER_FILTER_STEP_MATRIX, 0x4000000);
  assert.equal(CORE_CAPABILITY_BITS_V5.RENDER_BG_CONIC, 0x8000000);
  assert.equal(CORE_CAPABILITY_BITS_V5.RENDER_GROUP_BOUNDS, 0x10000000);
  assert.equal(CORE_CAPABILITY_BITS_V5.STYLE_VALUES_PARSE, 0x20000000);
  assert.equal(CORE_CAPABILITY_BITS_V5.STYLE_INLINE_PARSE, 0x40000000);
  const namespaceCount = Object.values(CORE_NAMESPACE_EXPORTS_V5).reduce((n, list) => n + list.length, 0);
  assert.equal(namespaceCount, 319);
  for (const name of V5_ADDITIVE_NAMES) {
    assert.ok(CORE_FUNCTION_EXPORTS_V5.includes(name), `v5 function surface includes ${name}`);
  }
  assert.equal(resolveCoreAbiProfile(5), profile);
  // M483 S5-7a: ABI 5 is the only accepted profile; retired 1..4 fail closed.
  assert.deepEqual(resolveCoreAbiProfiles([5]).map((p) => p.abi), [5]);
  for (const abi of [1, 2, 3, 4, 6]) {
    assert.throws(
      () => resolveCoreAbiProfile(abi),
      (err) => err instanceof CoreLoaderError && err.code === CORE_LOADER_ERROR.INVALID_OPTIONS,
    );
  }
  assert.throws(
    () => resolveCoreAbiProfiles([4, 5]),
    (err) => err instanceof CoreLoaderError && err.code === CORE_LOADER_ERROR.INVALID_OPTIONS,
  );
});

test('M418/M442/M456/M518 core-loader loads the committed dist-v5 (abi 5 / 0x7ffffffe); retired abi 4 fails closed', () => {
  const v5 = loadCoreWasm({ wasmBytes: V5_BYTES, abi: 5 });
  assert.equal(v5.capabilities, 0x7ffffffe);
  assert.equal(v5.exports.air_core_abi_version(), 5);
  assert.equal(v5.exports.air_core_capabilities(), 0x7ffffffe);
  assert.ok(Object.keys(v5.exports).length >= 322);

  const viaCandidates = loadCoreWasm({ wasmBytes: V5_BYTES, abi: [5] });
  assert.equal(viaCandidates.capabilities, 0x7ffffffe);

  // ABI 4 core under the ABI 5 profile fails closed (missing the 119 v5 functions).
  assert.throws(
    () => loadCoreWasm({ wasmBytes: V4_BYTES, abi: 5 }),
    (err) => err instanceof CoreLoaderError
      && err.code === CORE_LOADER_ERROR.MISSING_EXPORT
      && err.missing.length === 119,
  );
  // M483 S5-7a: the ABI 4 profile is retired and fails closed on options.
  assert.throws(
    () => loadCoreWasm({ wasmBytes: V5_BYTES, abi: 4 }),
    (err) => err instanceof CoreLoaderError && err.code === CORE_LOADER_ERROR.INVALID_OPTIONS,
  );

  // Capability validation under abi 5: exact 0x7ffffffe accepted, bit 31 rejected.
  assert.equal(validateCoreCapabilities(0x7ffffffe, { abi: 5 }), 0x7ffffffe);
  assert.throws(
    () => validateCoreCapabilities(0x80000000, { abi: 5 }),
    (err) => err instanceof CoreLoaderError && err.code === CORE_LOADER_ERROR.INVALID_CAPABILITIES,
  );
});

test('M418/M442/M456/M518 capability-router ABI v5 profile: known mask 0x7ffffffe, feature bits, 8 namespaces', () => {
  assert.equal(CORE_KNOWN_MASK_V5, 0x7ffffffe);
  assert.equal(CORE_CAP_V5.RENDER_S2F_CONTEXT, 0x8000);
  assert.equal(CORE_CAP_V5.RENDER_S2I_INSTANCE_RANGE, 0x10000);
  assert.equal(CORE_CAP_V5.RENDER_GEOM_CLIP, 0x20000);
  assert.equal(CORE_CAP_V5.LAYOUT_TEXT, 0x40000);
  assert.equal(CORE_CAP_V5.STYLE_SELECTOR_PARSE, 0x80000);
  assert.equal(CORE_CAP_V5.SVG_QUERY, 0x100000);
  assert.equal(CORE_CAP_V5.FONT_ATLAS_PLAN, 0x200000);
  assert.equal(CORE_CAP_V5.RENDER_FILTER_MATRIX, 0x400000);
  assert.equal(CORE_CAP_V5.RENDER_BG_GEOMETRY, 0x800000);
  assert.equal(CORE_CAP_V5.LAYOUT_STICKY_V1, 0x1000000);
  assert.equal(CORE_CAP_V5.STYLE_SELECTOR_QUERY, 0x2000000);
  assert.equal(CORE_CAP_V5.RENDER_FILTER_STEP_MATRIX, 0x4000000);
  assert.equal(CORE_CAP_V5.RENDER_BG_CONIC, 0x8000000);
  assert.equal(CORE_CAP_V5.RENDER_GROUP_BOUNDS, 0x10000000);
  assert.equal(CORE_CAP_V5.STYLE_VALUES_PARSE, 0x20000000);
  assert.equal(CORE_CAP_V5.STYLE_INLINE_PARSE, 0x40000000);
  assert.deepEqual(CORE_NAMESPACES_V5, ['layout', 'style', 'render', 'font', 'hit', 'svg', 'anim', 'arena']);
  assert.equal(CORE_NAMESPACE_CAP_V5.layout, 0x2);
  assert.equal(resolveCapabilityProfile(5).abi, 5);
  assert.equal(resolveCapabilityProfile(5).knownMask, 0x7ffffffe);
  assert.equal(validateCapabilities(0x7ffffffe, { abi: 5 }), 0x7ffffffe);
  assert.throws(
    () => validateCapabilities(0x80000000, { abi: 5 }),
    (err) => err instanceof CapabilityRouterError && err.details.unknownBits === 0x80000000,
  );
  assert.throws(
    () => validateCapabilities(0x7ffe, { abi: 6 }),
    (err) => err instanceof CapabilityRouterError && err.code === CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
  );

  const described = describeCapabilities(0x7ffffffe, { abi: 5 });
  assert.equal(described.abi, 5);
  assert.equal(described.mask, 0x7ffffffe);
  for (const key of ['renderS2fContext', 'renderS2iInstanceRange', 'renderGeomClip', 'layoutText', 'styleSelectorParse', 'svgQuery', 'fontAtlasPlan', 'renderFilterMatrix', 'renderBgGeometry', 'layoutStickyV1', 'styleSelectorQuery']) {
    assert.equal(described.features[key], true, `${key} feature advertised under 0x7ffffffe`);
  }
  assert.equal(described.features.renderFiltersGroups, true);
  assert.equal(described.anyNamespace, true);
});

test('M418/M442 core-bootstrap ABI v5: committed dist-v5 bootstraps all eight namespaces', () => {
  assert.equal(CORE_BOOTSTRAP_ABI_PROFILES[5].abiVersion, 5);
  assert.equal(resolveBootstrapAbiProfile(5), CORE_BOOTSTRAP_ABI_PROFILES[5]);
  const core = loadCoreWasm({ wasmBytes: V5_BYTES, abi: 5 });
  const boot = bootstrapCore(core, { abi: 5, require: ['layout', 'style', 'render', 'font', 'hit', 'svg', 'anim', 'arena'] });
  assert.equal(boot.abiVersion, 5);
  assert.equal(boot.capabilities, 0x7ffffffe);
  assert.equal(boot.namespaces.layout.abiVersionActual, 2);
  assert.equal(boot.namespaces.style.abiVersionActual, 1);
  assert.equal(boot.namespaces.render.abiVersionActual, 3);
  assert.equal(boot.namespaces.arena.abiVersionActual, 1);
  assert.ok(boot.bindings.layout && boot.bindings.style && boot.bindings.renderPlan && boot.bindings.runtime && boot.bindings.font);
  assert.ok(boot.bindings.hit && boot.bindings.svg && boot.bindings.anim && boot.bindings.arena);
  assert.equal(boot.capabilitiesInfo.features.layoutText, true);
  assert.equal(boot.capabilitiesInfo.features.fontAtlasPlan, true);
  assert.equal(boot.capabilitiesInfo.features.renderFilterMatrix, true);
  assert.equal(boot.capabilitiesInfo.features.renderBgGeometry, true);
  assert.equal(boot.capabilitiesInfo.features.layoutStickyV1, true);
  assert.equal(boot.capabilitiesInfo.features.styleSelectorQuery, true);

  // The retired v4 profile fails closed at the loader before any binding.
  assert.throws(
    () => loadCoreWasm({ wasmBytes: V4_BYTES, abi: 4 }),
    (err) => err instanceof CoreLoaderError && err.code === CORE_LOADER_ERROR.INVALID_OPTIONS,
  );
});

test('M418/M442/M456/M518 handoff-segments accepts core ABI 5 only (same arena registry surface)', () => {
  assert.equal(CORE_HANDOFF_KNOWN_CAPABILITIES_V5, 0x7ffffffe);
  assert.deepEqual([...CORE_HANDOFF_SUPPORTED_ABI_VERSIONS], [5]);
  const binding = loadCoreHandoff({ wasmBytes: V5_BYTES, descScratchPtr: 1024 });
  assert.equal(binding.abiVersion, 5);
  assert.equal(binding.capabilities, 0x7ffffffe);
  assert.equal(binding.handoffAbiVersion, 1);
  assert.equal(binding.segmentCount(), 0);
  assert.equal(binding.epoch(), 0);
  // M485: the retired ABI 4 profile fails closed.
  assert.throws(
    () => loadCoreHandoff({ wasmBytes: V4_BYTES, descScratchPtr: 1024, abi: 4 }),
    (err) => err.name === 'CoreHandoffError',
  );
});
