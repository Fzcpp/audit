// M196/M223/M325: single-core audit wasm placement/final-form gate tests. The
// canonical wasm rule accepts only the unified core paths
// (audit-wasm/audit_core.wasm + audit-wasm/audit_core.wasm.br, logical
// core/core-br) and rejects every other .wasm / .wasm.br path unconditionally
// (NON_CANONICAL_WASM_PRESENT); the retired legacy-two-wasm mode option is
// gone and fails closed. Pure Node, no Chrome / WeChat CLI involved.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { brotliCompressSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_CORE_WASM_BR_PACKAGE_PATHS,
  AUDIT_CORE_WASM_PACKAGE_PATHS,
  AUDIT_WASM_BR_MAX_DECOMPRESSED_BYTES,
  AUDIT_WASM_FINAL_FORM,
  AUDIT_WASM_FINAL_FORM_CORE_PROFILES,
  AUDIT_WASM_MIN_BYTES,
  AUDIT_WASM_PLACEMENT_MODE,
  CANONICAL_AUDIT_WASM_PACKAGE_PATHS,
  collectAuditWasmPlacement,
  evaluateWxPackageSizes,
  formatPackageGateReport,
  inspectWxPackageDir,
  inspectWxPackageFiles,
  isCanonicalAuditWasmPackagePath,
  isNonCanonicalWasmPath,
  isWasmArtifactPath,
  PackageGateError,
  resolveAuditWasmMinBytes,
  resolveWasmFinalFormExpectation,
  runPackageGate,
  shouldCheckAuditWasmPlacement,
  validateWasmBrFinalForm,
  validateWasmModuleFinalForm,
} from '../../tools/wx-package-gate/package-gate.mjs';
import * as gateModule from '../../tools/wx-package-gate/package-gate.mjs';
import { runCli } from '../../tools/wx-package-gate/check-wx-package.mjs';
import {
  AUDIT_CORE_EXPORTS,
  AUDIT_CORE_NAMESPACE_EXPORTS,
  AUDIT_CORE_REQUIRED_EXPORTS,
  AUDIT_CORE_V4_EXPORTS,
  AUDIT_CORE_V4_NAMESPACE_EXPORTS,
  AUDIT_CORE_V4_REQUIRED_EXPORTS,
  AUDIT_CORE_V5_EXPORTS,
} from '../../src/platform/wx/wx-wasm-loader.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');
const CORE_DIST = path.join(AUDIT_ROOT, 'crates/audit-core/dist-v5/audit_core.wasm');
const CORE_BR_DIST = path.join(AUDIT_ROOT, 'crates/audit-core/dist-v5/audit_core.wasm.br');
const CORE_DIST_V3 = path.join(AUDIT_ROOT, 'crates/audit-core/dist-v3/audit_core.wasm');
const CORE_BR_DIST_V3 = path.join(AUDIT_ROOT, 'crates/audit-core/dist-v3/audit_core.wasm.br');
const COMMITTED_CORE_EXPORT_COUNT_V3 = WebAssembly.Module.exports(new WebAssembly.Module(fs.readFileSync(CORE_DIST_V3))).length;
const LAYOUT_DIST = path.join(AUDIT_ROOT, 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm');
const FONT_DIST = path.join(AUDIT_ROOT, 'crates/audit-font-shaper/dist/audit_font_shaper.wasm');

const MANIFEST = {
  subpackages: [
    { name: 'audit-smoke', root: 'games/audit-smoke' },
    { name: 'audit-wasm', root: 'audit-wasm' },
  ],
};
const CORE_PATH = 'audit-wasm/audit_core.wasm';
const CORE_BR_PATH = 'audit-wasm/audit_core.wasm.br';
const COMMITTED_CORE_EXPORT_COUNT = WebAssembly.Module.exports(new WebAssembly.Module(fs.readFileSync(CORE_DIST))).length;
const LAYOUT_PATH = 'audit-wasm/audit_layout_kernel.wasm';
const FONT_PATH = 'audit-wasm/audit_font_shaper.wasm';

let cachedDist = null;
function loadDist() {
  if (!cachedDist) {
    cachedDist = {
      core: fs.readFileSync(CORE_DIST),
      coreBr: fs.readFileSync(CORE_BR_DIST),
      layout: fs.readFileSync(LAYOUT_DIST),
      font: fs.readFileSync(FONT_DIST),
    };
  }
  return cachedDist;
}

function goodCoreFiles(core, coreBr) {
  const files = [
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
  ];
  if (core) files.push({ path: CORE_PATH, bytes: core.length, bytesContent: core });
  if (coreBr) files.push({ path: CORE_BR_PATH, bytes: coreBr.length, bytesContent: coreBr });
  files.push({ path: 'audit-wasm/game.js', bytes: 133 });
  files.push({ path: 'games/audit-smoke/package.bin', bytes: 200 });
  return files;
}

// Minimal valid wasm carrying exactly the required unified-core export surface
// (175 empty functions + memory) plus an opaque custom section padding it over
// the 50,000 B floor. Used to exercise the .br twin-mismatch path without
// needing a second 1.5 MB build.
function uleb(n) {
  const out = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
}
function section(id, payload) {
  return [id, ...uleb(payload.length), ...payload];
}
function vecName(s) {
  const bytes = [...Buffer.from(s, 'utf8')];
  return [...uleb(bytes.length), ...bytes];
}
function slebSigned(n) {
  const out = [];
  let v = n | 0;
  let more = true;
  while (more) {
    let byte = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0)) more = false;
    else byte |= 0x80;
    out.push(byte);
  }
  return out;
}
function buildMinimalCoreSurfaceWasm(padToBytes, {
  abi = 4,
  caps = 0x7ffe,
  namespaceExports = null,
  extraExports = [],
  extraGlobals = [],
  omitExports = [],
  includeLinkerGlobals = false,
} = {}) {
  // M386: the namespace surface is the ABI v4 list (191, +18 additive render
  // exports) for every ABI probe value; non-4 probes fail closed.
  const baseNames = namespaceExports !== null
    ? namespaceExports
    : AUDIT_CORE_NAMESPACE_EXPORTS;
  const fnNames = [...baseNames, 'air_core_abi_version', 'air_core_capabilities', ...extraExports]
    .filter((name) => !omitExports.includes(name));
  const fnIndex = (name) => fnNames.indexOf(name);
  const abiIdx = fnIndex('air_core_abi_version');
  const capsIdx = fnIndex('air_core_capabilities');
  const globalNames = [
    ...(includeLinkerGlobals ? ['__data_end', '__heap_base'] : []),
    ...extraGlobals,
  ];
  const parts = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  // type 0: () -> (); type 1: () -> (i32) for the two ABI probe exports.
  parts.push(...section(1, [0x02, 0x60, 0x00, 0x00, 0x60, 0x00, 0x01, 0x7f]));
  const typeIndexes = fnNames.map((name, i) => (i === abiIdx || i === capsIdx ? 0x01 : 0x00));
  parts.push(...section(3, [...uleb(fnNames.length), ...typeIndexes]));
  parts.push(...section(5, [0x01, 0x00, 0x01]));
  if (globalNames.length > 0) {
    // global section: i32 immutable globals initialized to 0.
    const globalPayload = [...uleb(globalNames.length)];
    for (let i = 0; i < globalNames.length; i += 1) globalPayload.push(0x7f, 0x00, 0x41, 0x00, 0x0b);
    parts.push(...section(6, globalPayload));
  }
  const exportPayload = [...uleb(fnNames.length + 1 + globalNames.length)];
  for (let i = 0; i < fnNames.length; i += 1) exportPayload.push(...vecName(fnNames[i]), 0x00, ...uleb(i));
  exportPayload.push(...vecName('memory'), 0x02, 0x00);
  for (let i = 0; i < globalNames.length; i += 1) exportPayload.push(...vecName(globalNames[i]), 0x03, ...uleb(i));
  parts.push(...section(7, exportPayload));
  const bodies = fnNames.map((name, i) => {
    if (i === abiIdx) return [0x00, 0x41, ...slebSigned(abi), 0x0b];
    if (i === capsIdx) return [0x00, 0x41, ...slebSigned(caps >>> 0), 0x0b];
    return [0x00, 0x0b];
  });
  const codePayload = [...uleb(bodies.length)];
  for (const b of bodies) codePayload.push(...uleb(b.length), ...b);
  parts.push(...section(10, codePayload));
  const buf = Buffer.from(parts);
  if (padToBytes > buf.length) {
    const payloadLen = padToBytes - buf.length;
    parts.push(0x00, ...uleb(payloadLen), 0x00, ...Array(Math.max(0, payloadLen - 1)).fill(0));
  }
  return Buffer.from(parts);
}

test('M196/M223/M232/M256/M289/M349/M375/M386 core constants, ABI v4 final-form pin (194/196) and helper surfaces (single unified core)', () => {
  assert.deepEqual({ ...AUDIT_CORE_WASM_PACKAGE_PATHS }, { core: 'audit-wasm/audit_core.wasm' });
  assert.deepEqual({ ...AUDIT_CORE_WASM_BR_PACKAGE_PATHS }, { 'core-br': 'audit-wasm/audit_core.wasm.br' });
  assert.equal(AUDIT_WASM_PLACEMENT_MODE, 'core');
  assert.deepEqual([...CANONICAL_AUDIT_WASM_PACKAGE_PATHS], [CORE_PATH, CORE_BR_PATH]);
  // M325: the retired per-legacy-name surfaces and mode switch exist nowhere
  // as gate exports (canonical rule replaces them).
  for (const name of [
    'AUDIT_WASM_PACKAGE_PATHS',
    'AUDIT_WASM_BR_PACKAGE_PATHS',
    'STANDALONE_KERNEL_WASM_BASENAMES',
    'LEGACY_TYPORA_WASM_BASENAME',
    'isStandaloneKernelWasmPath',
    'isLegacyTyporaWasmPath',
    'isStrayAuditWasmBrPath',
    'AUDIT_WASM_MODES',
    'resolveAuditWasmMode',
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(gateModule, name), false, `${name} must not exist as a gate export`);
  }
  assert.deepEqual(Object.keys(AUDIT_WASM_FINAL_FORM), ['core']);
  const isInvalidArgs = (e) => e instanceof PackageGateError && e.code === 'INVALID_ARGUMENTS';
  assert.throws(() => resolveWasmFinalFormExpectation('layout', undefined), isInvalidArgs);
  assert.throws(() => resolveWasmFinalFormExpectation('font', undefined), isInvalidArgs);
  // The pinned core surface mirrors wx-wasm-loader's audit-core ABI v4 profile
  // (M386: 191 namespace / 194 required / 196 allowed; the ABI v3 profile is retired).
  assert.equal(AUDIT_CORE_REQUIRED_EXPORTS.length, 194);
  assert.equal(AUDIT_CORE_EXPORTS.length, 196, 'v4: 194 required + 2 internal globals');
  assert.equal(AUDIT_CORE_V4_REQUIRED_EXPORTS.length, 194);
  assert.equal(AUDIT_CORE_V4_EXPORTS.length, 196, 'v4: 194 required + 2 internal globals');
  assert.equal(Object.prototype.hasOwnProperty.call(AUDIT_WASM_FINAL_FORM.core, 'optionalExports'), false);
  for (const contentName of ['air_style_content_count', 'air_style_content_len', 'air_style_content_ptr']) {
    assert.equal(AUDIT_CORE_NAMESPACE_EXPORTS.includes(contentName), true, `M349: ${contentName} is a namespace export`);
    assert.equal(AUDIT_CORE_REQUIRED_EXPORTS.includes(contentName), true, `M349: ${contentName} is required`);
    assert.equal(AUDIT_CORE_V4_NAMESPACE_EXPORTS.includes(contentName), true, `M349: ${contentName} is a v4 namespace export`);
    assert.equal(AUDIT_CORE_V4_REQUIRED_EXPORTS.includes(contentName), true, `M349: ${contentName} is required (v4)`);
    assert.equal(AUDIT_WASM_FINAL_FORM.core.requiredNames.includes(contentName), true, `M349: ${contentName} is required in the pinned v4 final form`);
    assert.equal(AUDIT_WASM_FINAL_FORM.core.allowedExports.includes(contentName), true, `allowed surface includes ${contentName}`);
  }
  assert.equal(AUDIT_WASM_FINAL_FORM.core.allowedExports.length, 196);
  assert.equal(AUDIT_WASM_FINAL_FORM.core.allNames.length, 196);
  assert.ok(AUDIT_WASM_FINAL_FORM.core.allNames.includes('air_render_text_shadow_count'));
  assert.ok(AUDIT_WASM_FINAL_FORM.core.allNames.includes('air_render_text_shadow_ptr'));
  assert.equal(AUDIT_WASM_FINAL_FORM.core.requiredNames.includes('air_render_text_shadow_count'), true, 'M256: promoted to required in ABI v3');
  assert.equal(AUDIT_WASM_FINAL_FORM.core.requiredNames.includes('air_arena_handoff_abi_version'), true, 'M256: arena handoff registry required');
  assert.equal(COMMITTED_CORE_EXPORT_COUNT, 242, "committed dist-v5 core carries 242 exports (239 functions + memory + 2 linker globals), got " + COMMITTED_CORE_EXPORT_COUNT);
  assert.equal(COMMITTED_CORE_EXPORT_COUNT, AUDIT_CORE_V5_EXPORTS.length);
  assert.equal(COMMITTED_CORE_EXPORT_COUNT_V3, 178, "committed dist-v3 core carries 178 exports (175 functions + memory + 2 linker globals)");
  assert.equal(AUDIT_WASM_FINAL_FORM.core.abiVersion, 4);
  assert.equal(AUDIT_WASM_FINAL_FORM.core.capabilities, 0x7ffe);
  assert.equal(AUDIT_WASM_FINAL_FORM.core.requiredCapabilitiesMask, 0x711e);
  assert.deepEqual([...AUDIT_WASM_FINAL_FORM.core.allNames], [...AUDIT_CORE_V4_EXPORTS]);
  assert.deepEqual([...AUDIT_WASM_FINAL_FORM.core.requiredNames], [...AUDIT_CORE_V4_REQUIRED_EXPORTS]);
  assert.equal(AUDIT_WASM_FINAL_FORM.core.requiredExports.find((r) => r.name === 'memory').kind, 'memory');
  assert.equal(AUDIT_WASM_FINAL_FORM.core.requiredExports.find((r) => r.name === 'air_core_abi_version').kind, 'function');

  // M386/M418: probe-selected per-ABI final-form profiles ABI 4 + ABI 5
  // (ABI v3/v2/v1 retired).
  const profiles = AUDIT_WASM_FINAL_FORM_CORE_PROFILES;
  assert.deepEqual(Object.keys(profiles), ['4', '5']);
  assert.equal(profiles[3], undefined);
  assert.equal(profiles[4].abiVersion, 4);
  assert.equal(profiles[4].capabilities, 0x7ffe);
  assert.equal(profiles[4].requiredCapabilitiesMask, 0x711e);
  assert.equal(profiles[4].allowedExports.length, 196);
  assert.equal(profiles[4].requiredNames.length, 194);
  assert.equal(profiles[5].abiVersion, 5);
  assert.equal(profiles[5].capabilities, 0x3fffffe);
  assert.equal(profiles[5].requiredCapabilitiesMask, 0x3fffffe);
  assert.equal(profiles[5].allowedExports.length, 242);
  assert.equal(profiles[5].requiredNames.length, 240);
  assert.deepEqual([...profiles[4].allNames], [...AUDIT_CORE_V4_EXPORTS]);
  assert.deepEqual([...profiles[4].requiredNames], [...AUDIT_CORE_V4_REQUIRED_EXPORTS]);
  assert.equal(AUDIT_WASM_FINAL_FORM.core.abiProfiles, profiles);

  assert.equal(AUDIT_WASM_MIN_BYTES, 50000);
  assert.deepEqual(resolveAuditWasmMinBytes(undefined), { core: 50000 });
  assert.deepEqual(resolveAuditWasmMinBytes({ core: 80000 }), { core: 80000 });
  assert.throws(() => resolveAuditWasmMinBytes({ core: 49999 }), /放宽|RELAXATION/);
  assert.throws(() => resolveAuditWasmMinBytes({ layout: 60000 }), /未知|仅允许 core/);
  assert.throws(() => resolveAuditWasmMinBytes({ bogus: 1 }), /未知|仅允许 core/);

  // core-br shares the pinned core surface; overrides stay tighten-only.
  const coreExp = resolveWasmFinalFormExpectation('core', undefined);
  const coreBrExp = resolveWasmFinalFormExpectation('core-br', undefined);
  assert.deepEqual([...coreBrExp.allNames], [...coreExp.allNames]);
  assert.deepEqual([...coreBrExp.requiredNames], [...coreExp.requiredNames]);
  assert.equal(Object.prototype.hasOwnProperty.call(coreExp, 'optionalExports'), false);
  assert.throws(() => resolveWasmFinalFormExpectation('bogus', undefined), (e) => e.code === 'INVALID_ARGUMENTS');
  assert.throws(
    () => resolveWasmFinalFormExpectation('core', { allowedExports: ['memory', 'rogue_export'] }),
    (e) => e.code === 'INVALID_ARGUMENTS',
  );
  assert.throws(
    () => resolveWasmFinalFormExpectation('core', { requiredExports: [{ name: 'memory', kind: 'function' }] }),
    (e) => e.code === 'INVALID_ARGUMENTS',
  );
  const tightened = resolveWasmFinalFormExpectation('core', { requiredExports: [{ name: 'extra_required_export' }] });
  assert.ok(tightened.requiredNames.includes('extra_required_export'));

  // M325 canonical wasm rule: only audit-wasm/audit_core.wasm[.br] are
  // canonical; every other wasm path is non-canonical regardless of basename.
  assert.equal(isWasmArtifactPath(CORE_PATH), true);
  assert.equal(isWasmArtifactPath(CORE_BR_PATH), true);
  assert.equal(isWasmArtifactPath('game.js'), false);
  assert.equal(isCanonicalAuditWasmPackagePath(CORE_PATH), true);
  assert.equal(isCanonicalAuditWasmPackagePath(CORE_BR_PATH), true);
  assert.equal(isCanonicalAuditWasmPackagePath('audit_core.wasm.br'), false);
  assert.equal(isCanonicalAuditWasmPackagePath('games/x/audit_core.wasm.br'), false);
  assert.equal(isCanonicalAuditWasmPackagePath(LAYOUT_PATH), false);
  assert.equal(isCanonicalAuditWasmPackagePath(FONT_PATH), false);
  for (const rel of [
    LAYOUT_PATH,
    FONT_PATH,
    LAYOUT_PATH.replace(/\.wasm$/, '.wasm.br'),
    'audit_layout_kernel.wasm.br',
    'games/x/audit_font_shaper.wasm.br',
    'audit_core.wasm.br',
    'kernel.wasm.br',
    'layout_kernel.wasm',
    'games/x/custom.wasm',
  ]) {
    assert.equal(isNonCanonicalWasmPath(rel), true, `${rel} must be non-canonical wasm`);
  }
  assert.equal(isNonCanonicalWasmPath(CORE_PATH), false);
  assert.equal(isNonCanonicalWasmPath(CORE_BR_PATH), false);
  assert.equal(isNonCanonicalWasmPath('game.js'), false);

  // Enablement recognizes core declarations (and still ignores bare entries).
  assert.equal(shouldCheckAuditWasmPlacement({ manifestEntries: [{ packagePath: CORE_PATH, bytes: 1, auditWasm: true }] }), true);
  assert.equal(shouldCheckAuditWasmPlacement({ manifestEntries: [{ packagePath: CORE_BR_PATH, bytes: 1, auditWasm: true }] }), true);
  assert.equal(shouldCheckAuditWasmPlacement({ manifestEntries: [{ packagePath: CORE_PATH, bytes: 1, auditCore: true }] }), true);
  assert.equal(shouldCheckAuditWasmPlacement({ manifestEntries: [{ packagePath: CORE_PATH, bytes: 1 }] }), false);
  assert.equal(shouldCheckAuditWasmPlacement({ manifestEntries: [], requireAuditWasm: true }), true);
  assert.equal(shouldCheckAuditWasmPlacement({ manifestEntries: [{ packagePath: LAYOUT_PATH, bytes: 1, legacyTwoWasm: true }] }), false);
});
test('M196 core profile: real dist audit_core.wasm(.br) passes; legacy modules cross-wired fail closed', () => {
  const { core, coreBr, layout } = loadDist();
  const verdict = validateWasmModuleFinalForm(core, AUDIT_WASM_FINAL_FORM.core);
  assert.equal(verdict.pass, true, verdict.message);
  assert.equal(verdict.importCount, 0);
  assert.equal(verdict.exportCount, COMMITTED_CORE_EXPORT_COUNT);
  const brVerdict = validateWasmBrFinalForm(coreBr, AUDIT_WASM_FINAL_FORM.core);
  assert.equal(brVerdict.pass, true, brVerdict.message);
  assert.equal(brVerdict.decompressedBytes, core.length);
  assert.equal(AUDIT_WASM_BR_MAX_DECOMPRESSED_BYTES, 16 * 1024 * 1024);

  // M386: the retired ABI v3 dist-v3 core (plain + .br) fails the ABI v4
  // final-form pin closed on the air_core_abi_version() probe.
  const coreV3 = fs.readFileSync(CORE_DIST_V3);
  const coreBrV3 = fs.readFileSync(CORE_BR_DIST_V3);
  const verdictV3 = validateWasmModuleFinalForm(coreV3, AUDIT_WASM_FINAL_FORM.core);
  assert.equal(verdictV3.pass, false);
  assert.equal(verdictV3.code, 'AUDIT_WASM_FINAL_FORM_ABI_VERSION_MISMATCH');
  const brVerdictV3 = validateWasmBrFinalForm(coreBrV3, AUDIT_WASM_FINAL_FORM.core);
  assert.equal(brVerdictV3.pass, false);
  assert.equal(brVerdictV3.code, 'AUDIT_WASM_FINAL_FORM_ABI_VERSION_MISMATCH');

  assert.equal(
    validateWasmModuleFinalForm(Buffer.alloc(60000, 0), AUDIT_WASM_FINAL_FORM.core).code,
    'AUDIT_WASM_FINAL_FORM_BAD_MAGIC',
  );
  // Cross-wired: the legacy layout module lacks the style/render/core surface.
  const layoutAsCore = validateWasmModuleFinalForm(layout, AUDIT_WASM_FINAL_FORM.core);
  assert.equal(layoutAsCore.pass, false);
  assert.equal(layoutAsCore.code, 'AUDIT_WASM_FINAL_FORM_MISSING_EXPORTS');

  assert.equal(
    validateWasmBrFinalForm(Buffer.from([0xff, 0x00, 0x11]), AUDIT_WASM_FINAL_FORM.core).code,
    'AUDIT_WASM_BR_DECOMPRESS_FAILED',
  );
  assert.equal(
    validateWasmBrFinalForm(brotliCompressSync(Buffer.alloc(1000, 0)), AUDIT_WASM_FINAL_FORM.core).code,
    'AUDIT_WASM_BR_TOO_SMALL',
  );
});

test('M325 retired auditWasmMode option: any value throws INVALID_ARGUMENTS (no mode switch)', () => {
  for (const bad of ['core', 'legacy-two-wasm', 'legacy', 'bogus', '', true, 42]) {
    assert.throws(
      () => evaluateWxPackageSizes(inspectWxPackageFiles([{ path: 'game.js', bytes: 10 }]), { auditWasmMode: bad }),
      (e) => e instanceof PackageGateError && e.code === 'INVALID_ARGUMENTS' && /auditWasmMode/.test(e.message),
      `invalid auditWasmMode ${JSON.stringify(bad)} must throw fail-closed`,
    );
  }
});
test('M196 collectAuditWasmPlacement surfaces core / core-br with subpackage attribution', () => {
  const { core, coreBr } = loadDist();
  const files = [
    { path: 'game.js', bytes: 100 },
    { path: CORE_PATH, bytes: core.length, bytesContent: core },
    { path: CORE_BR_PATH, bytes: coreBr.length, bytesContent: coreBr },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ];
  const attributed = inspectWxPackageFiles(files, { manifest: MANIFEST });
  const placement = collectAuditWasmPlacement(attributed.stats.packageFiles, attributed.stats.subpackageConfigs);
  assert.equal(placement.auditFiles.length, 1);
  assert.equal(placement.auditFiles[0].logicalName, 'core');
  assert.equal(placement.auditFiles[0].packagePath, CORE_PATH);
  assert.equal(placement.auditFiles[0].artifactKind, 'wasm');
  assert.equal(placement.auditFiles[0].ownerType, 'subpackage');
  assert.equal(placement.auditFiles[0].subpackageRoot, 'audit-wasm');
  assert.equal(placement.wasmBrFiles.length, 1);
  assert.equal(placement.wasmBrFiles[0].logicalName, 'core-br');
  assert.equal(placement.wasmBrFiles[0].packagePath, CORE_BR_PATH);
  assert.equal(placement.wasmBrFiles[0].artifactKind, 'wasm.br');
  assert.equal(placement.wasmBrFiles[0].ownerType, 'subpackage');
  assert.equal(placement.nonCanonicalWasmFiles.length, 0);
});

test('M196 core default: core-only package passes with requireAuditWasm (final-form probe-selected ABI v5 exports, core-br twin)', () => {
  const { core, coreBr } = loadDist();
  const gate = evaluateWxPackageSizes(
    inspectWxPackageFiles(goodCoreFiles(core, coreBr), { manifest: MANIFEST }),
    { requireAuditWasm: true },
  );
  assert.equal(gate.pass, true, JSON.stringify(gate.failures));
  assert.equal(gate.exitCode, 0);
  assert.equal(gate.auditWasmPlacement.enabled, true);
  assert.equal(gate.auditWasmPlacement.mode, 'core');
  assert.equal(gate.auditWasmPlacement.modeSource, undefined);
  assert.deepEqual([...gate.auditWasmPlacement.canonicalWasmPaths], [CORE_PATH, CORE_BR_PATH]);
  assert.equal(gate.auditWasmPlacement.nonCanonicalWasmFiles.length, 0);
  assert.deepEqual(gate.auditWasmPlacement.coreCanonicalPaths, { ...AUDIT_CORE_WASM_PACKAGE_PATHS });
  assert.deepEqual(gate.auditWasmPlacement.coreBrPackagePaths, { ...AUDIT_CORE_WASM_BR_PACKAGE_PATHS });

  const coreCheck = gate.auditWasmPlacement.checks.find((c) => c.logicalName === 'core');
  assert.ok(coreCheck, 'core check must exist');
  assert.equal(coreCheck.pass, true, JSON.stringify(coreCheck));
  assert.equal(coreCheck.packagePath, CORE_PATH);
  assert.equal(coreCheck.ownerType, 'subpackage');
  assert.equal(coreCheck.finalForm.performed, true);
  assert.equal(coreCheck.finalForm.importCount, 0);
  assert.equal(coreCheck.finalForm.exportCount, COMMITTED_CORE_EXPORT_COUNT);
  assert.equal(coreCheck.finalForm.declaredBytes, core.length);
  assert.equal(coreCheck.finalForm.readableBytes, core.length);

  const brCheck = gate.auditWasmPlacement.checks.find((c) => c.logicalName === 'core-br');
  assert.ok(brCheck, 'core-br check must exist');
  assert.equal(brCheck.pass, true, brCheck.message);
  assert.equal(brCheck.packagePath, CORE_BR_PATH);
  assert.equal(brCheck.finalForm.performed, true);
  assert.equal(brCheck.finalForm.artifactKind, 'wasm.br');
  assert.equal(brCheck.finalForm.decompressedBytes, core.length);
  assert.equal(brCheck.finalForm.exportCount, COMMITTED_CORE_EXPORT_COUNT);
  assert.equal(gate.auditWasmPlacement.wasmBrFiles.length, 1);
  assert.equal(gate.auditWasmPlacement.wasmBrFiles[0].logicalName, 'core-br');
  assert.equal(gate.auditWasmPlacement.auditFiles.length, 1);
  assert.equal(gate.auditWasmPlacement.auditFiles[0].logicalName, 'core');

  const wasmSub = gate.actual.allSubpackages.find((s) => s.root === 'audit-wasm');
  assert.ok(wasmSub && wasmSub.bytes >= core.length + coreBr.length);
  assert.ok(gate.actual.mainBytes < 1000, `main must stay tiny: ${gate.actual.mainBytes}`);
  assert.match(formatPackageGateReport(gate), /audit wasm placement: enabled=true mode=core requireAuditWasm=true/);
  assert.match(formatPackageGateReport(gate), /nonCanonicalWasm=0/);
});

test('M196 core default: core plain without the .br twin still passes (twin optional-if-present)', () => {
  const { core } = loadDist();
  const gate = evaluateWxPackageSizes(
    inspectWxPackageFiles(goodCoreFiles(core, null), { manifest: MANIFEST }),
    { requireAuditWasm: true },
  );
  assert.equal(gate.pass, true, JSON.stringify(gate.failures));
  assert.equal(gate.auditWasmPlacement.checks.filter((c) => c.logicalName === 'core-br').length, 0);
  assert.equal(gate.auditWasmPlacement.wasmBrFiles.length, 0);
  assert.equal(gate.auditWasmPlacement.checks.find((c) => c.logicalName === 'core').pass, true);
});

test('M196 core default: missing core / wrong package / tiny stub / manifest size mismatch reject', () => {
  const { core } = loadDist();

  const missing = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: 'audit-wasm/game.js', bytes: 133 },
    { path: 'games/audit-smoke/package.bin', bytes: 200 },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(missing.pass, false);
  assert.ok(missing.failures.some((f) => f.code === 'AUDIT_WASM_MISSING' && f.name === 'core' && f.file === CORE_PATH));

  // Non-canonical wasm is not core: canonical rule rejects the artifacts and
  // the missing unified core is reported too.
  const legacyOnly = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: LAYOUT_PATH, bytes: 900000 },
    { path: FONT_PATH, bytes: 190000 },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(legacyOnly.pass, false);
  assert.equal(legacyOnly.auditWasmPlacement.mode, 'core');
  assert.ok(legacyOnly.failures.some((f) => f.code === 'NON_CANONICAL_WASM_PRESENT' && f.file === LAYOUT_PATH));
  assert.ok(legacyOnly.failures.some((f) => f.code === 'NON_CANONICAL_WASM_PRESENT' && f.file === FONT_PATH));
  assert.ok(legacyOnly.failures.some((f) => f.code === 'AUDIT_WASM_MISSING' && f.name === 'core'));

  // Package whose manifest omits the audit-wasm subpackage: canonical core file
  // is attributed to main -> WRONG_PACKAGE (never silently accepted).
  const wrongManifest = { subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }] };
  const wrongPkg = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: CORE_PATH, bytes: core.length },
    { path: 'games/audit-smoke/package.bin', bytes: 200 },
  ], { manifest: wrongManifest }), { requireAuditWasm: true });
  assert.equal(wrongPkg.pass, false);
  assert.ok(wrongPkg.failures.some((f) => f.code === 'AUDIT_WASM_WRONG_PACKAGE' && f.name === 'core'));

  // Root-placed audit_core.wasm never satisfies the canonical subpackage path.
  const mainRoot = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: 'audit_core.wasm', bytes: core.length },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(mainRoot.pass, false);
  assert.ok(mainRoot.failures.some((f) => f.code === 'AUDIT_WASM_MISSING' && f.name === 'core'));

  const tiny = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: CORE_PATH, bytes: 1024 },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(tiny.pass, false);
  assert.ok(tiny.failures.some((f) => f.code === 'AUDIT_WASM_TOO_SMALL' && f.name === 'core'));

  const raised = evaluateWxPackageSizes(
    inspectWxPackageFiles(goodCoreFiles(core, null), { manifest: MANIFEST }),
    { requireAuditWasm: true, auditWasmMinBytes: { core: core.length + 1 } },
  );
  assert.equal(raised.pass, false);
  assert.ok(raised.failures.some((f) => f.code === 'AUDIT_WASM_TOO_SMALL' && f.name === 'core'));

  const mismatch = evaluateWxPackageSizes(
    inspectWxPackageFiles(goodCoreFiles(core, null), { manifest: MANIFEST }),
    { wasmManifestEntries: [{ packagePath: CORE_PATH, bytes: core.length + 1, auditWasm: true }] },
  );
  assert.equal(mismatch.pass, false);
  assert.equal(mismatch.auditWasmPlacement.enabled, true);
  assert.equal(mismatch.auditWasmPlacement.mode, 'core');
  assert.equal(mismatch.auditWasmPlacement.modeSource, undefined);
  assert.ok(mismatch.failures.some((f) => f.code === 'AUDIT_WASM_SIZE_MISMATCH' && f.name === 'core'));
});

test('M196 core default: final-form rejects stub / legacy-renamed core / size lie / .br problems fail closed', () => {
  const { core, coreBr, layout } = loadDist();

  const stubGate = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: CORE_PATH, bytes: core.length, bytesContent: Buffer.alloc(core.length, 0) },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(stubGate.pass, false);
  assert.ok(stubGate.failures.some((f) => f.code === 'AUDIT_WASM_FINAL_FORM_BAD_MAGIC' && f.name === 'core'));

  const legacyAsCore = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: CORE_PATH, bytes: layout.length, bytesContent: layout },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(legacyAsCore.pass, false);
  assert.ok(legacyAsCore.failures.some((f) => f.code === 'AUDIT_WASM_FINAL_FORM_MISSING_EXPORTS' && f.name === 'core'));

  const lie = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: CORE_PATH, bytes: core.length + 100, bytesContent: core },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(lie.pass, false);
  assert.ok(lie.failures.some((f) => f.code === 'AUDIT_WASM_DECLARED_SIZE_MISMATCH' && f.name === 'core'));

  const corruptBr = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01]);
  const corrupt = evaluateWxPackageSizes(inspectWxPackageFiles([
    ...goodCoreFiles(core, null),
    { path: CORE_BR_PATH, bytes: corruptBr.length, bytesContent: corruptBr },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(corrupt.pass, false);
  assert.ok(corrupt.failures.some((f) => f.code === 'AUDIT_WASM_BR_DECOMPRESS_FAILED' && f.file === CORE_BR_PATH));

  // Valid core-profile .br that decompresses to different bytes than plain core
  // fails the twin agreement check (synthetic surface padded over the floor).
  const syntheticCore = buildMinimalCoreSurfaceWasm(AUDIT_WASM_MIN_BYTES + 10000);
  assert.ok(syntheticCore.length > AUDIT_WASM_MIN_BYTES);
  const syntheticBr = brotliCompressSync(syntheticCore);
  const mismatchBr = evaluateWxPackageSizes(inspectWxPackageFiles([
    ...goodCoreFiles(core, null),
    { path: CORE_BR_PATH, bytes: syntheticBr.length, bytesContent: syntheticBr },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(mismatchBr.pass, false);
  assert.ok(mismatchBr.failures.some((f) => f.code === 'AUDIT_WASM_BR_PLAIN_MISMATCH' && f.name === 'core-br'));

  const unreadable = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: CORE_PATH, bytes: core.length },
    { path: CORE_BR_PATH, bytes: coreBr.length },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(unreadable.pass, false);
  assert.ok(unreadable.failures.some((f) => f.code === 'AUDIT_WASM_BR_NOT_VERIFIED' && f.name === 'core-br'));
});

test('M196 core-br wrong-package / stray placement rejected', () => {
  const { core, coreBr } = loadDist();

  const wrongManifest = { subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }] };
  const brInMain = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: CORE_PATH, bytes: core.length, bytesContent: core },
    { path: CORE_BR_PATH, bytes: coreBr.length, bytesContent: coreBr },
    { path: 'games/audit-smoke/package.bin', bytes: 200 },
  ], { manifest: wrongManifest }), { requireAuditWasm: true });
  assert.equal(brInMain.pass, false);
  assert.ok(brInMain.failures.some((f) => f.code === 'AUDIT_WASM_BR_WRONG_PACKAGE' && f.name === 'core-br'));

  const strayMain = evaluateWxPackageSizes(inspectWxPackageFiles([
    ...goodCoreFiles(core, null),
    { path: 'audit_core.wasm.br', bytes: coreBr.length, bytesContent: coreBr },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(strayMain.pass, false);
  assert.ok(strayMain.failures.some((f) => f.code === 'NON_CANONICAL_WASM_PRESENT' && f.file === 'audit_core.wasm.br'));
  assert.equal(strayMain.auditWasmPlacement.nonCanonicalWasmFiles.length, 1);

  const straySub = evaluateWxPackageSizes(inspectWxPackageFiles([
    ...goodCoreFiles(core, null),
    { path: 'games/audit-smoke/audit_core.wasm.br', bytes: coreBr.length, bytesContent: coreBr },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(straySub.pass, false);
  assert.ok(straySub.failures.some((f) => f.code === 'NON_CANONICAL_WASM_PRESENT' && f.file === 'games/audit-smoke/audit_core.wasm.br'));
});

test('M325 canonical wasm rule: non-canonical wasm packages fail closed unconditionally (canonical rule + missing unified core)', () => {
  const { layout, font } = loadDist();
  const legacyFiles = [
    { path: 'game.js', bytes: 100 },
    { path: LAYOUT_PATH, bytes: layout.length, bytesContent: layout },
    { path: FONT_PATH, bytes: font.length, bytesContent: font },
    { path: 'audit-wasm/game.js', bytes: 133 },
    { path: 'games/audit-smoke/package.bin', bytes: 200 },
  ];
  // Even without requireAuditWasm every non-canonical wasm fails closed.
  const noRequire = evaluateWxPackageSizes(inspectWxPackageFiles(legacyFiles, { manifest: MANIFEST }), {});
  assert.equal(noRequire.pass, false);
  assert.equal(noRequire.auditWasmPlacement.nonCanonicalWasmFiles.length, 2);
  assert.ok(noRequire.failures.some((f) => f.code === 'NON_CANONICAL_WASM_PRESENT' && f.file === LAYOUT_PATH));
  assert.ok(noRequire.failures.some((f) => f.code === 'NON_CANONICAL_WASM_PRESENT' && f.file === FONT_PATH));

  // Manifest entries at non-canonical paths never enable the core placement
  // check, yet the canonical rule still rejects them.
  const viaManifest = evaluateWxPackageSizes(inspectWxPackageFiles(legacyFiles, { manifest: MANIFEST }), {
    wasmManifestEntries: [
      { packagePath: LAYOUT_PATH, bytes: layout.length, auditWasm: true },
      { packagePath: FONT_PATH, bytes: font.length, auditWasm: true },
    ],
  });
  assert.equal(viaManifest.pass, false);
  assert.equal(viaManifest.auditWasmPlacement.mode, 'core');
  assert.equal(viaManifest.auditWasmPlacement.enabled, false, 'non-canonical path entries must not enable the core placement check');
  assert.ok(viaManifest.failures.some((f) => f.code === 'NON_CANONICAL_WASM_PRESENT'));

  // The retired explicit mode option throws fail-closed.
  assert.throws(
    () => evaluateWxPackageSizes(inspectWxPackageFiles(legacyFiles, { manifest: MANIFEST }), {
      requireAuditWasm: true,
      auditWasmMode: 'legacy-two-wasm',
    }),
    (e) => e instanceof PackageGateError && e.code === 'INVALID_ARGUMENTS',
  );
});
test('M325 auditWasmMode option is rejected eagerly even when the check is disabled', () => {
  const inspection = inspectWxPackageFiles([{ path: 'game.js', bytes: 10 }]);
  assert.throws(
    () => evaluateWxPackageSizes(inspection, { auditWasmMode: 'bogus' }),
    (e) => e.code === 'INVALID_ARGUMENTS' && /auditWasmMode/.test(e.message),
  );
  assert.throws(
    () => evaluateWxPackageSizes(inspection, { auditWasmMode: 'legacy-two-wasm' }),
    (e) => e.code === 'INVALID_ARGUMENTS' && /auditWasmMode/.test(e.message),
  );
  assert.throws(
    () => evaluateWxPackageSizes(inspection, { auditWasmMode: 'core' }),
    (e) => e.code === 'INVALID_ARGUMENTS' && /auditWasmMode/.test(e.message),
    'the former core mode value is equally retired (no mode switch exists)',
  );
});

test('M196 wasmFinalForm overrides tighten the core pin fail-closed', () => {
  const { core } = loadDist();
  const withRequired = evaluateWxPackageSizes(
    inspectWxPackageFiles(goodCoreFiles(core, null), { manifest: MANIFEST }),
    {
      requireAuditWasm: true,
      wasmFinalForm: { core: { requiredExports: [{ name: 'rogue_required_export', kind: 'function' }] } },
    },
  );
  assert.equal(withRequired.pass, false);
  assert.ok(withRequired.failures.some((f) => f.code === 'AUDIT_WASM_FINAL_FORM_MISSING_EXPORTS' && f.name === 'core'));

  assert.throws(
    () => evaluateWxPackageSizes(
      inspectWxPackageFiles(goodCoreFiles(core, null), { manifest: MANIFEST }),
      { requireAuditWasm: true, wasmFinalForm: { core: { allowedExports: ['memory', 'rogue_export'] } } },
    ),
    (e) => e.code === 'INVALID_ARGUMENTS',
  );
});

test('M196/M223/M325 build-wx manifest entries: core/core-br declare the unified core; non-canonical wasm entries fail closed', () => {
  const { core, coreBr, layout, font } = loadDist();
  const coreGate = evaluateWxPackageSizes(inspectWxPackageFiles(goodCoreFiles(core, coreBr), { manifest: MANIFEST }), {
    wasmManifestEntries: [
      { logicalName: 'core', packagePath: CORE_PATH, dest: CORE_PATH, path: CORE_PATH, bytes: core.length, auditWasm: true, auditCore: true },
      { logicalName: 'core-br', packagePath: CORE_BR_PATH, dest: CORE_BR_PATH, path: CORE_BR_PATH, bytes: coreBr.length, auditWasm: true, auditCore: true },
    ],
  });
  assert.equal(coreGate.pass, true, JSON.stringify(coreGate.failures));
  assert.equal(coreGate.auditWasmPlacement.enabled, true);
  assert.equal(coreGate.auditWasmPlacement.mode, 'core');
  assert.equal(coreGate.auditWasmPlacement.checks.length, 2);
  for (const c of coreGate.auditWasmPlacement.checks) assert.equal(c.pass, true, c.message);

  const legacyFiles = [
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
    { path: LAYOUT_PATH, bytes: layout.length, bytesContent: layout },
    { path: FONT_PATH, bytes: font.length, bytesContent: font },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ];
  const nonCanonicalGate = evaluateWxPackageSizes(inspectWxPackageFiles(legacyFiles, { manifest: MANIFEST }), {
    wasmManifestEntries: [
      { logicalName: 'layout', packagePath: LAYOUT_PATH, dest: LAYOUT_PATH, path: LAYOUT_PATH, bytes: layout.length, auditWasm: true },
      { logicalName: 'font', packagePath: FONT_PATH, dest: FONT_PATH, path: FONT_PATH, bytes: font.length, auditWasm: true },
    ],
  });
  assert.equal(nonCanonicalGate.pass, false, 'non-canonical manifest entries must fail closed');
  assert.ok(nonCanonicalGate.failures.some((f) => f.code === 'NON_CANONICAL_WASM_PRESENT' && f.file === LAYOUT_PATH));
  assert.ok(nonCanonicalGate.failures.some((f) => f.code === 'NON_CANONICAL_WASM_PRESENT' && f.file === FONT_PATH));
});
test('M196/M223/M325 dir-level end-to-end + CLI: real core dist passes; retired mode option/CLI switch fail closed', () => {
  const { core, coreBr } = loadDist();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm196-core-dir-'));
  try {
    fs.writeFileSync(path.join(tmp, 'game.json'), JSON.stringify(MANIFEST));
    fs.mkdirSync(path.join(tmp, 'audit-wasm'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'games', 'audit-smoke'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'game.js'), Buffer.alloc(100, 0x61));
    fs.writeFileSync(path.join(tmp, 'audit-wasm', 'game.js'), Buffer.alloc(133, 0x62));
    fs.writeFileSync(path.join(tmp, CORE_PATH), core);
    fs.writeFileSync(path.join(tmp, CORE_BR_PATH), coreBr);
    fs.writeFileSync(path.join(tmp, 'games', 'audit-smoke', 'package.bin'), Buffer.alloc(200, 0x63));

    const gate = evaluateWxPackageSizes(inspectWxPackageDir(tmp), { requireAuditWasm: true });
    assert.equal(gate.pass, true, JSON.stringify(gate.failures));
    assert.equal(gate.auditWasmPlacement.mode, 'core');
    assert.equal(gate.auditWasmPlacement.modeSource, undefined);
    assert.ok(gate.auditWasmPlacement.checks.some((c) => c.logicalName === 'core' && c.finalForm.performed && c.finalForm.exportCount === COMMITTED_CORE_EXPORT_COUNT));
    assert.ok(gate.auditWasmPlacement.checks.some((c) => c.logicalName === 'core-br' && c.finalForm.performed && c.finalForm.exportCount === COMMITTED_CORE_EXPORT_COUNT));
    assert.ok(gate.actual.mainBytes < 5000, `main must stay tiny: ${gate.actual.mainBytes}`);
    assert.equal(gate.actual.allSubpackages.find((s) => s.root === 'audit-wasm').bytes, 133 + core.length + coreBr.length);

    const run = runPackageGate({ dir: tmp, requireAuditWasm: true });
    assert.equal(run.pass, true, JSON.stringify(run.failures));
    assert.equal(run.auditWasmPlacement.mode, 'core');

    // The retired legacy mode option throws fail-closed at the API boundary.
    assert.throws(
      () => runPackageGate({ dir: tmp, requireAuditWasm: true, auditWasmMode: 'legacy-two-wasm' }),
      (e) => e instanceof PackageGateError && e.code === 'INVALID_ARGUMENTS',
    );

    const sink = { write() {} };
    const jsonOut = path.join(tmp, 'out', 'core.json');
    const exitCode = runCli(['--dir', tmp, '--require-audit-wasm', '--json', jsonOut], { stdout: sink, stderr: sink });
    assert.equal(exitCode, 0);
    const parsed = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
    assert.equal(parsed.pass, true);
    assert.equal(parsed.auditWasmPlacement.mode, 'core');
    assert.equal('auditWasmMode' in parsed.cli, false, 'retired auditWasmMode field is gone from cli metadata');

    // CLI: the retired --audit-wasm-mode switch is an unknown argument (exit 2), no report written.
    const legacyJson = path.join(tmp, 'out', 'legacy.json');
    const legacyExit = runCli(
      ['--dir', tmp, '--require-audit-wasm', '--audit-wasm-mode', 'legacy-two-wasm', '--json', legacyJson],
      { stdout: sink, stderr: sink },
    );
    assert.equal(legacyExit, 2);
    assert.equal(fs.existsSync(legacyJson), false);

    // Tamper: replace core with an all-zero module of the same size -> fail closed.
    fs.writeFileSync(path.join(tmp, CORE_PATH), Buffer.alloc(core.length, 0));
    const bad = evaluateWxPackageSizes(inspectWxPackageDir(tmp), { requireAuditWasm: true });
    assert.equal(bad.pass, false);
    assert.ok(bad.failures.some((f) => f.name === 'core' && f.code === 'AUDIT_WASM_FINAL_FORM_BAD_MAGIC'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M232/M256/M386 core final-form ABI v4 probe accepts v4 and rejects wrong ABI version (incl. retired v3) and missing/unknown capability bits fail closed', () => {
  // ABI v4 base (default buildMinimalCoreSurfaceWasm) passes.
  const baseV4 = buildMinimalCoreSurfaceWasm(AUDIT_WASM_MIN_BYTES + 1000);
  const okV4 = validateWasmModuleFinalForm(baseV4, AUDIT_WASM_FINAL_FORM.core);
  assert.equal(okV4.pass, true, okV4.message);
  // M386: an ABI v3 base (abi 3 + caps 0x1ffe) now fails closed on the probe.
  const baseV3 = buildMinimalCoreSurfaceWasm(AUDIT_WASM_MIN_BYTES + 1000, { abi: 3, caps: 0x1ffe });
  const v3Verdict = validateWasmModuleFinalForm(baseV3, AUDIT_WASM_FINAL_FORM.core);
  assert.equal(v3Verdict.pass, false);
  assert.equal(v3Verdict.code, 'AUDIT_WASM_FINAL_FORM_ABI_VERSION_MISMATCH');

  for (const wrongVersion of [1, 2, 3, 6]) {
    const wrongAbi = validateWasmModuleFinalForm(buildMinimalCoreSurfaceWasm(60000, { abi: wrongVersion }), AUDIT_WASM_FINAL_FORM.core);
    assert.equal(wrongAbi.pass, false);
    assert.equal(wrongAbi.code, 'AUDIT_WASM_FINAL_FORM_ABI_VERSION_MISMATCH');
  }
  // M418: a v4-surface module claiming abi 5 selects the ABI 5 profile and
  // fails closed on the missing v5 slice exports.
  const v5OnV4Surface = validateWasmModuleFinalForm(buildMinimalCoreSurfaceWasm(60000, { abi: 5 }), AUDIT_WASM_FINAL_FORM.core);
  assert.equal(v5OnV4Surface.pass, false);
  assert.equal(v5OnV4Surface.code, 'AUDIT_WASM_FINAL_FORM_MISSING_EXPORTS');

  // ABI v4 caps negatives.
  const legacyCaps = validateWasmModuleFinalForm(buildMinimalCoreSurfaceWasm(60000, { caps: 0x7e }), AUDIT_WASM_FINAL_FORM.core);
  assert.equal(legacyCaps.pass, false);
  assert.equal(legacyCaps.code, 'AUDIT_WASM_FINAL_FORM_CAPABILITY_MISSING');

  const legacyV2Caps = validateWasmModuleFinalForm(buildMinimalCoreSurfaceWasm(60000, { caps: 0xffe }), AUDIT_WASM_FINAL_FORM.core);
  assert.equal(legacyV2Caps.pass, false);
  assert.equal(legacyV2Caps.code, 'AUDIT_WASM_FINAL_FORM_CAPABILITY_MISSING');

  const missingHit = validateWasmModuleFinalForm(buildMinimalCoreSurfaceWasm(60000, { caps: 0x7ffe & ~0x100 }), AUDIT_WASM_FINAL_FORM.core);
  assert.equal(missingHit.pass, false);
  assert.equal(missingHit.code, 'AUDIT_WASM_FINAL_FORM_CAPABILITY_MISSING');

  const missingArena = validateWasmModuleFinalForm(buildMinimalCoreSurfaceWasm(60000, { caps: 0x7ffe & ~0x1000 }), AUDIT_WASM_FINAL_FORM.core);

  const missingFiltersGroups = validateWasmModuleFinalForm(buildMinimalCoreSurfaceWasm(60000, { caps: 0x7ffe & ~0x2000 }), AUDIT_WASM_FINAL_FORM.core);
  assert.equal(missingFiltersGroups.pass, false);
  assert.equal(missingFiltersGroups.code, 'AUDIT_WASM_FINAL_FORM_CAPABILITY_MISSING');

  const missingResources = validateWasmModuleFinalForm(buildMinimalCoreSurfaceWasm(60000, { caps: 0x7ffe & ~0x4000 }), AUDIT_WASM_FINAL_FORM.core);
  assert.equal(missingResources.pass, false);
  assert.equal(missingResources.code, 'AUDIT_WASM_FINAL_FORM_CAPABILITY_MISSING');

  const legacyV3Caps = validateWasmModuleFinalForm(buildMinimalCoreSurfaceWasm(60000, { caps: 0x1ffe }), AUDIT_WASM_FINAL_FORM.core);
  assert.equal(legacyV3Caps.pass, false);
  assert.equal(legacyV3Caps.code, 'AUDIT_WASM_FINAL_FORM_CAPABILITY_MISSING');
  assert.equal(missingArena.pass, false);
  assert.equal(missingArena.code, 'AUDIT_WASM_FINAL_FORM_CAPABILITY_MISSING');

  const reserved = validateWasmModuleFinalForm(buildMinimalCoreSurfaceWasm(60000, { caps: 0x7fff }), AUDIT_WASM_FINAL_FORM.core);
  assert.equal(reserved.pass, false);
  assert.equal(reserved.code, 'AUDIT_WASM_FINAL_FORM_CAPABILITY_INVALID');

  const unknownBits = validateWasmModuleFinalForm(buildMinimalCoreSurfaceWasm(60000, { caps: 0xfffe }), AUDIT_WASM_FINAL_FORM.core);
  assert.equal(unknownBits.pass, false);
  assert.equal(unknownBits.code, 'AUDIT_WASM_FINAL_FORM_CAPABILITY_INVALID');

  // M386: any abi 3 core fails on the version probe before the capability
  // contract is consulted (the ABI v3 profile is retired).
  for (const v3Caps of [0x1ffe, 0xffe, 0x1ffe & ~0x1000, 0x3ffe]) {
    const v3Verdict = validateWasmModuleFinalForm(buildMinimalCoreSurfaceWasm(60000, { abi: 3, caps: v3Caps }), AUDIT_WASM_FINAL_FORM.core);
    assert.equal(v3Verdict.pass, false);
    assert.equal(v3Verdict.code, 'AUDIT_WASM_FINAL_FORM_ABI_VERSION_MISMATCH');
  }

  // Unknown exports outside the pinned ABI v4 surface fail closed.
  const unknownExportCore = buildMinimalCoreSurfaceWasm(AUDIT_WASM_MIN_BYTES + 1000, { extraExports: ['rogue_export'] });
  const unknownExportVerdict = validateWasmModuleFinalForm(unknownExportCore, AUDIT_WASM_FINAL_FORM.core);
  assert.equal(unknownExportVerdict.pass, false);
  assert.equal(unknownExportVerdict.code, 'AUDIT_WASM_FINAL_FORM_UNEXPECTED_EXPORTS');

  // Gate-level: packages carrying an old-ABI, old-caps or unknown-export core fail closed.
  for (const wrongVersion of [1, 2, 3, 6]) {
    const wrongAbiCore = buildMinimalCoreSurfaceWasm(AUDIT_WASM_MIN_BYTES + 10000, { abi: wrongVersion });
    const gate = evaluateWxPackageSizes(inspectWxPackageFiles([
      { path: 'game.js', bytes: 100 },
      { path: 'game.json', bytes: 50 },
      { path: CORE_PATH, bytes: wrongAbiCore.length, bytesContent: wrongAbiCore },
      { path: 'audit-wasm/game.js', bytes: 133 },
    ], { manifest: MANIFEST }), { requireAuditWasm: true });
    assert.equal(gate.pass, false);
    assert.ok(gate.failures.some((f) => f.code === 'AUDIT_WASM_FINAL_FORM_ABI_VERSION_MISMATCH' && f.name === 'core'));
  }
  // M418: a v4-surface core claiming abi 5 selects the ABI 5 profile and
  // fails closed on the missing v5 slice exports at gate level.
  {
    const v5OnV4Core = buildMinimalCoreSurfaceWasm(AUDIT_WASM_MIN_BYTES + 10000, { abi: 5 });
    const gate = evaluateWxPackageSizes(inspectWxPackageFiles([
      { path: 'game.js', bytes: 100 },
      { path: 'game.json', bytes: 50 },
      { path: CORE_PATH, bytes: v5OnV4Core.length, bytesContent: v5OnV4Core },
      { path: 'audit-wasm/game.js', bytes: 133 },
    ], { manifest: MANIFEST }), { requireAuditWasm: true });
    assert.equal(gate.pass, false);
    assert.ok(gate.failures.some((f) => f.code === 'AUDIT_WASM_FINAL_FORM_MISSING_EXPORTS' && f.name === 'core'));
  }

  const v2CapsCore = buildMinimalCoreSurfaceWasm(AUDIT_WASM_MIN_BYTES + 10000, { caps: 0xffe });
  const v2CapsGate = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
    { path: CORE_PATH, bytes: v2CapsCore.length, bytesContent: v2CapsCore },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(v2CapsGate.pass, false);
  assert.ok(v2CapsGate.failures.some((f) => f.code === 'AUDIT_WASM_FINAL_FORM_CAPABILITY_MISSING' && f.name === 'core'));

  const unknownExportGate = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: 'game.json', bytes: 50 },
    { path: CORE_PATH, bytes: unknownExportCore.length, bytesContent: unknownExportCore },
    { path: 'audit-wasm/game.js', bytes: 133 },
  ], { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(unknownExportGate.pass, false);
  assert.ok(unknownExportGate.failures.some((f) => f.code === 'AUDIT_WASM_FINAL_FORM_UNEXPECTED_EXPORTS' && f.name === 'core'));
});

test('M349/M386 content-info trio is required: absent/partial trio fails closed; full v4 196 passes; wrong kind and arbitrary extras fail closed', () => {
  const contentNames = ['air_style_content_count', 'air_style_content_len', 'air_style_content_ptr'];
  // Trio-less v4 base surface: 191 namespace + 2 core ABI + memory +
  // __data_end/__heap_base = 196 exports minus trio = 193 -> fails closed (all 3 missing).
  const base175 = buildMinimalCoreSurfaceWasm(AUDIT_WASM_MIN_BYTES + 1000, {
    includeLinkerGlobals: true,
    omitExports: contentNames,
  });
  assert.equal(WebAssembly.Module.exports(new WebAssembly.Module(base175)).length, 193);
  const baseVerdict = validateWasmModuleFinalForm(base175, AUDIT_WASM_FINAL_FORM.core);
  assert.equal(baseVerdict.pass, false);
  assert.equal(baseVerdict.code, 'AUDIT_WASM_FINAL_FORM_MISSING_EXPORTS');
  assert.equal(baseVerdict.missingExports.length, 3);
  for (const name of contentNames) assert.ok(baseVerdict.missingExports.includes(name));

  // Full surface: 191 namespace (incl. trio) + 2 core ABI + memory + 2 globals = 196 exports.
  const full178 = buildMinimalCoreSurfaceWasm(AUDIT_WASM_MIN_BYTES + 1000, {
    includeLinkerGlobals: true,
  });
  assert.equal(WebAssembly.Module.exports(new WebAssembly.Module(full178)).length, 196);
  const fullVerdict = validateWasmModuleFinalForm(full178, AUDIT_WASM_FINAL_FORM.core);
  assert.equal(fullVerdict.pass, true, fullVerdict.message);
  assert.equal(fullVerdict.exportCount, 196);

  // Brotli twin carries the same verdict.
  const fullBr = validateWasmBrFinalForm(brotliCompressSync(full178), AUDIT_WASM_FINAL_FORM.core);
  assert.equal(fullBr.pass, true, fullBr.message);

  // Partial trio (1 or 2 of 3) fails closed with MISSING_EXPORTS at
  // validator, brotli-twin and package-gate levels.
  for (const keep of [1, 2]) {
    const partial = buildMinimalCoreSurfaceWasm(AUDIT_WASM_MIN_BYTES + 1000, {
      includeLinkerGlobals: true,
      omitExports: contentNames.slice(keep),
    });
    const verdict = validateWasmModuleFinalForm(partial, AUDIT_WASM_FINAL_FORM.core);
    assert.equal(verdict.pass, false);
    assert.equal(verdict.code, 'AUDIT_WASM_FINAL_FORM_MISSING_EXPORTS');
    assert.equal(verdict.missingExports.length, contentNames.length - keep);
    assert.deepEqual([...verdict.missingExports].sort(), contentNames.slice(keep).sort());

    const partialBr = validateWasmBrFinalForm(brotliCompressSync(partial), AUDIT_WASM_FINAL_FORM.core);
    assert.equal(partialBr.pass, false);
    assert.equal(partialBr.code, 'AUDIT_WASM_FINAL_FORM_MISSING_EXPORTS');

    const partialGate = evaluateWxPackageSizes(inspectWxPackageFiles([
      { path: 'game.js', bytes: 100 },
      { path: 'game.json', bytes: 50 },
      { path: CORE_PATH, bytes: partial.length, bytesContent: partial },
      { path: 'audit-wasm/game.js', bytes: 133 },
    ], { manifest: MANIFEST }), { requireAuditWasm: true });
    assert.equal(partialGate.pass, false);
    assert.ok(partialGate.failures.some((f) => f.code === 'AUDIT_WASM_FINAL_FORM_MISSING_EXPORTS' && f.name === 'core'));
  }

  // Wrong-kind content-info export fails closed.
  const wrongKind = buildMinimalCoreSurfaceWasm(AUDIT_WASM_MIN_BYTES + 1000, {
    includeLinkerGlobals: true,
    omitExports: contentNames,
    extraGlobals: contentNames,
  });
  const wrongKindVerdict = validateWasmModuleFinalForm(wrongKind, AUDIT_WASM_FINAL_FORM.core);
  assert.equal(wrongKindVerdict.pass, false);
  assert.equal(wrongKindVerdict.code, 'AUDIT_WASM_FINAL_FORM_EXPORT_KIND_MISMATCH');

  // Allowed surface is not widened: full 196 + a rogue export fails closed.
  const rogue = buildMinimalCoreSurfaceWasm(AUDIT_WASM_MIN_BYTES + 1000, {
    includeLinkerGlobals: true,
    extraExports: ['rogue_export'],
  });
  const rogueVerdict = validateWasmModuleFinalForm(rogue, AUDIT_WASM_FINAL_FORM.core);
  assert.equal(rogueVerdict.pass, false);
  assert.equal(rogueVerdict.code, 'AUDIT_WASM_FINAL_FORM_UNEXPECTED_EXPORTS');

  // Gate-level: trio-less base 193 fails closed; full 196 passes.
  const baseGate = evaluateWxPackageSizes(inspectWxPackageFiles(goodCoreFiles(base175, null), { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(baseGate.pass, false);
  assert.ok(baseGate.failures.some((f) => f.code === 'AUDIT_WASM_FINAL_FORM_MISSING_EXPORTS' && f.name === 'core'));
  const fullGate = evaluateWxPackageSizes(inspectWxPackageFiles(goodCoreFiles(full178, null), { manifest: MANIFEST }), { requireAuditWasm: true });
  assert.equal(fullGate.pass, true, JSON.stringify(fullGate.failures));
});
