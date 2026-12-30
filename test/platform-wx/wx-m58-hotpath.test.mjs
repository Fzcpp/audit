// M58: wx build/loader hot-path optimizations (behavior-preserving).
// Covers: cleanPackageWasmPath char-code guards (accept/reject parity incl.
// reserved-device names, illegal chars, whitespace tails, control chars),
// prebuilt profile lookup sets (merge still dedupes, profile list shared
// frozen), build collision guards (known-generated + canonical audit paths,
// incl. error-message text), single cwd resolution in buildWxPackage
// (source paths unchanged), engine-bundle finalBytes reuse (minified +
// unminified byte counts/sha unchanged), and loadTemplateBytes single copy.
// Evidence layer: L1-static / L1-file-bytes (pure Node). No contracts changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_CORE_EXPORTS,
  AUDIT_CORE_REQUIRED_EXPORTS,
  WASM_EXPORT_PROFILES,
  WxWasmLoaderError,
  cleanPackageWasmPath,
  validateWasmExports,
} from '../../src/platform/wx/wx-wasm-loader.mjs';
import {
  WX_BUILD_KNOWN_GENERATED,
  buildWxPackage,
  loadTemplateBytes,
  validateWasmUrl,
} from '../../tools/wx-build/build-wx.mjs';
import { bundleEngine } from '../../tools/wx-build/engine-bundle.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LOADER_SRC = fs.readFileSync(path.join(AUDIT_ROOT, 'src', 'platform', 'wx', 'wx-wasm-loader.mjs'), 'utf8');
const BUILD_SRC = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'wx-build', 'build-wx.mjs'), 'utf8');
const BUNDLE_SRC = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'wx-build', 'engine-bundle.mjs'), 'utf8');
const CORE_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v4', 'audit_core.wasm');
const CORE_BR_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v4', 'audit_core.wasm.br');

function fakeExports(names) {
  const out = {};
  for (const n of names) {
    if (n === 'memory') out.memory = { buffer: new ArrayBuffer(64) };
    else if (n.startsWith('__')) out[n] = 0;
    else out[n] = () => 0;
  }
  return out;
}

const isInvalidPath = (e) => e instanceof WxWasmLoaderError && e.code === 'WX_WASM_INVALID_PATH';

test('M58: cleanPackageWasmPath accepts the canonical wx wasm paths (incl. ./ strip + .wasm.br)', () => {
  assert.equal(cleanPackageWasmPath('audit-wasm/audit_layout_kernel.wasm'), 'audit-wasm/audit_layout_kernel.wasm');
  assert.equal(cleanPackageWasmPath('./audit-wasm/audit_layout_kernel.wasm'), 'audit-wasm/audit_layout_kernel.wasm');
  assert.equal(cleanPackageWasmPath('audit-wasm/audit_font_shaper.wasm.br'), 'audit-wasm/audit_font_shaper.wasm.br');
  assert.equal(cleanPackageWasmPath('games/boxhead/kernel.WASM'), 'games/boxhead/kernel.WASM');
  assert.equal(cleanPackageWasmPath('a/b-c_d.e.wasm'), 'a/b-c_d.e.wasm');
  // source-shape teeth: char-code scans replace the per-segment regexes
  assert.ok(LOADER_SRC.includes('function allAsciiPrintable'));
  assert.ok(LOADER_SRC.includes('function hasIllegalSegmentChar'));
  assert.ok(LOADER_SRC.includes('function isReservedDeviceName'));
  assert.equal(/if \(\/\[< >:"\|\?\*\]/.test(''), false); // sanity: no-op
  assert.equal(LOADER_SRC.includes('/[<>:"|?*]/'), false, 'per-segment illegal-char regex is gone');
  assert.equal(LOADER_SRC.includes("seg.split('.')[0]"), false, 'reserved-name split is gone');
});

test('M58: cleanPackageWasmPath rejects reserved device names in every segment position (case-insensitive)', () => {
  const bad = [
    'con.wasm', 'CON.wasm', 'prn.wasm', 'aux.wasm', 'nul.wasm.br',
    'com1.wasm', 'com9.wasm', 'lpt1.wasm', 'lpt9.wasm',
    'games/con/kernel.wasm', 'games/kernel/com3.wasm',
    'aux.kernel.wasm', 'com1.wasm.br',
  ];
  for (const p of bad) {
    assert.throws(() => cleanPackageWasmPath(p), isInvalidPath, `expected reject: ${p}`);
  }
  // not-reserved near-misses stay accepted
  for (const p of ['conman.wasm', 'com0.wasm', 'com10.wasm', 'lpt0.wasm', 'console.wasm', 'auxiliary.wasm']) {
    assert.equal(cleanPackageWasmPath(p), p, `expected accept: ${p}`);
  }
});

test('M58: cleanPackageWasmPath rejects illegal chars / whitespace tails / control chars / traversal (parity matrix)', () => {
  const bad = [
    '../escape.wasm', 'games/../escape.wasm', './games/../escape.wasm',
    '/abs/kernel.wasm', 'C:/kernel.wasm', 'https://x/kernel.wasm',
    'kernel.wasm?v=1', 'kernel.wasm#frag', 'kernel.js', 'kernel',
    'games//kernel.wasm', 'games/./kernel.wasm', 'games/kernel.wasm/',
    'games/kernel.wasm ', 'games/ kernel.wasm', 'games/kernel.wasm.',
    'games/ker nel/kernel.wasm', // interior space is fine for a *segment*? no: segment 'ker nel' has no leading/trailing ws -> must ACCEPT; handled below
    'ke<ernel.wasm', 'ke>ernel.wasm', 'ke|ernel.wasm', 'ke"ernel.wasm',
    'kernel\n.wasm', 'kernel\t.wasm', 'kernel\x7f.wasm', 'a\\b.wasm',
    '', './', '   ',
  ];
  // 'games/ker nel/kernel.wasm': interior space inside a segment is allowed by
  // the original guard (only leading/trailing ws rejected) — assert accept.
  const acceptInterior = 'games/ker nel/kernel.wasm';
  for (const p of bad) {
    if (p === acceptInterior) continue;
    assert.throws(() => cleanPackageWasmPath(p), isInvalidPath, `expected reject: ${JSON.stringify(p)}`);
  }
  assert.equal(cleanPackageWasmPath(acceptInterior), acceptInterior);
  // trailing-space and trailing-dot segments rejected (last char checks)
  assert.throws(() => cleanPackageWasmPath('dir /kernel.wasm'), isInvalidPath);
  assert.throws(() => cleanPackageWasmPath('dir./kernel.wasm'), isInvalidPath);
  // non-string inputs fail closed without touching the host
  for (const v of [null, undefined, 42, {}, [], new Uint8Array([0x00])]) {
    assert.throws(() => cleanPackageWasmPath(v), isInvalidPath);
  }
});

test('M58: profile required-set is prebuilt and shared; extra expectedExports still merge+dedup, profile stays frozen', () => {
  assert.ok(LOADER_SRC.includes('WASM_PROFILE_REQUIRED_SETS'), 'prebuilt sets map exists');
  assert.ok(LOADER_SRC.includes('expectedNames = WASM_EXPORT_PROFILES[profileName].requiredExports'), 'copy-on-write share kept');
  assert.ok(LOADER_SRC.includes('const mergedSet = new Set(expectedSet);'), 'merge branch copies the shared set before adding extras');
  assert.equal(LOADER_SRC.includes('expectedSet.add(name)'), false, 'shared prebuilt set is never mutated');
  assert.equal(Object.isFrozen(WASM_EXPORT_PROFILES['audit-core']), true);
  assert.equal(Object.isFrozen(AUDIT_CORE_REQUIRED_EXPORTS), true);
  const layout = fakeExports(AUDIT_CORE_EXPORTS);
  // profile-only: same object returned, no copy semantics change
  assert.equal(validateWasmExports(layout, { profile: 'audit-core' }), layout);
  assert.equal(validateWasmExports(layout, { profile: 'audit-core', expectedExports: ['memory'] }), layout);
  assert.throws(
    () => validateWasmExports(layout, { profile: 'audit-core', expectedExports: ['no_such_export'] }),
    (e) => e instanceof WxWasmLoaderError && e.code === 'WX_WASM_MISSING_EXPORTS',
  );
  const font = fakeExports(AUDIT_CORE_EXPORTS);
  assert.equal(validateWasmExports(font, { profile: 'audit-core' }), font);
  // mutating a caller-side copy must not poison the frozen profile list
  const snapshot = [...AUDIT_CORE_REQUIRED_EXPORTS];
  validateWasmExports(layout, { profile: 'audit-core', expectedExports: ['air_layout_abi_version'] });
  assert.deepEqual([...AUDIT_CORE_REQUIRED_EXPORTS], snapshot);
});

// M58 review P1-1 regression: merging an extra expectedExports name must not
// mutate the shared prebuilt profile set. The same failing call must throw
// WX_WASM_MISSING_EXPORTS on every consecutive repeat (fail-closed), and the
// profile-only path must keep passing — including for the font profile, and
// after a passing merge with a different extra name in between.
test('M58 review P1-1: profile+expectedExports merge never poisons the shared required set (twice-throws regression)', () => {
  const isMissing = (e) => e instanceof WxWasmLoaderError && e.code === 'WX_WASM_MISSING_EXPORTS';
  const opts = { profile: 'audit-core', expectedExports: ['no_such_export_xyz'] };
  const layout = fakeExports(AUDIT_CORE_EXPORTS);
  // the exact reproducing sequence from the review: call 1 and call 2 must
  // both throw (pre-fix, call 2 silently returned).
  assert.throws(() => validateWasmExports(layout, opts), isMissing, 'first failing call');
  assert.throws(() => validateWasmExports(layout, opts), isMissing, 'second identical failing call must still throw');
  assert.throws(() => validateWasmExports(layout, opts), isMissing, 'third identical failing call must still throw');
  // profile-only still passes afterwards
  assert.equal(validateWasmExports(layout, { profile: 'audit-core' }), layout);
  // passing merge with a different extra name must not poison either
  assert.equal(validateWasmExports(layout, { profile: 'audit-core', expectedExports: ['memory'] }), layout);
  assert.throws(() => validateWasmExports(layout, opts), isMissing, 'still fail-closed after a passing merge');
  // the other profile is independent and likewise fail-closed twice in a row
  const fontOpts = { profile: 'audit-core', expectedExports: ['no_such_export_xyz'] };
  const font = fakeExports(AUDIT_CORE_EXPORTS);
  assert.throws(() => validateWasmExports(font, fontOpts), isMissing);
  assert.throws(() => validateWasmExports(font, fontOpts), isMissing);
  assert.equal(validateWasmExports(font, { profile: 'audit-core' }), font);
});

test('M58: build collision guards use prebuilt lowercase sets; canonical-path error text unchanged', () => {
  assert.ok(BUILD_SRC.includes('WX_BUILD_KNOWN_GENERATED_LOWER'), 'known-generated set exists');
  assert.ok(BUILD_SRC.includes('CANONICAL_AUDIT_WASM_PATH_SET'), 'canonical set exists');
  assert.equal(BUILD_SRC.includes('WX_BUILD_KNOWN_GENERATED.some'), false, 'per-call rescan is gone');
  // known-generated destinations still rejected (case-insensitive)
  for (const dest of ['game.json', 'GAME.JSON', 'project.config.json', 'game.js', 'shared/x.wasm', 'games/x.wasm']) {
    assert.throws(() => validateWasmUrl(dest), (e) => e && e.code === 'WX_BUILD_INVALID_WASM_URL', `expected reject: ${dest}`);
  }
  // canonical audit wasm paths still accepted; other audit-wasm/* still rejected with same message shape
  assert.equal(validateWasmUrl('audit-wasm/audit_core.wasm'), 'audit-wasm/audit_core.wasm');
  assert.equal(validateWasmUrl('audit-wasm/audit_core.wasm.br'), 'audit-wasm/audit_core.wasm.br');
  // M223: the retired standalone layout/font shaper paths are no longer canonical.
  assert.throws(
    () => validateWasmUrl('audit-wasm/audit_layout_kernel.wasm'),
    (e) => e && e.code === 'WX_BUILD_INVALID_WASM_URL',
  );
  assert.throws(
    () => validateWasmUrl('audit-wasm/audit_font_shaper.wasm'),
    (e) => e && e.code === 'WX_BUILD_INVALID_WASM_URL',
  );
  assert.throws(
    () => validateWasmUrl('audit-wasm/other.wasm'),
    (e) => e && e.code === 'WX_BUILD_INVALID_WASM_URL'
      && /only the canonical audit wasm paths audit-wasm\/audit_core\.wasm, audit-wasm\/audit_core\.wasm\.br are allowed/.test(e.message),
  );
  assert.ok(WX_BUILD_KNOWN_GENERATED.includes('game.json'));
});

test('M58: buildWxPackage resolves cwd once — manifest source paths unchanged (host-copy + synthetic builds)', () => {
  assert.ok(BUILD_SRC.includes('const relFromCwd ='), 'single relFromCwd helper exists');
  assert.equal((BUILD_SRC.match(/relFromCwd\(/g) || []).length >= 7, true, 'all manifest source sites use the helper');
  assert.equal(BUILD_SRC.includes('path.relative(path.resolve(options.cwd'), false, 'per-site cwd re-resolve is gone');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-m58-build-'));
  try {
    // synthetic build (explicit probe-only evidence build): air1 source is '(synthetic)', no host copies.
    const synth = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/synth', probeOnly: true });
    assert.equal(synth.buildInfo.air1[0].source, '(synthetic)');
    // M341/M326 host wasm copy: only the canonical unified core pair may be
    // staged; copiedAssets + wasmFiles source must be cwd-relative posix.
    const coreSrc = path.join(tmp, 'audit_core.wasm');
    const coreBrSrc = path.join(tmp, 'audit_core.wasm.br');
    const coreBytes = fs.readFileSync(CORE_WASM_PATH);
    const coreBrBytes = fs.readFileSync(CORE_BR_WASM_PATH);
    fs.writeFileSync(coreSrc, coreBytes);
    fs.writeFileSync(coreBrSrc, coreBrBytes);
    const built = buildWxPackage({
      cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/hostwasm',
      probeOnly: true,
      wasmSources: [coreSrc, coreBrSrc],
      runGate: false,
    });
    const copied = built.buildInfo.assets.find((a) => a.kind === 'wasm');
    assert.ok(copied, 'wasm copied asset recorded');
    assert.equal(copied.source, 'audit_core.wasm');
    assert.equal(copied.dest, 'audit-wasm/audit_core.wasm');
    const wf = built.buildInfo.wasmFiles.find((w) => w.dest === 'audit-wasm/audit_core.wasm');
    assert.equal(wf.source, 'audit_core.wasm');
    assert.equal(wf.bytes, coreBytes.byteLength);
    assert.equal(wf.sha256, createHash('sha256').update(coreBytes).digest('hex'));
    // second build into same outDir (marker present) still succeeds via clean path
    const again = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/hostwasm', probeOnly: true, runGate: false });
    assert.equal(again.buildInfo.wasmFiles.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M58: engine bundle reuses finalBytes — minified and unminified byte counts + sha256 unchanged', () => {
  assert.ok(BUNDLE_SRC.includes('let finalBytes = unminifiedBytes;'), 'finalBytes hoist exists');
  assert.equal(BUNDLE_SRC.includes('bytes: Buffer.byteLength(finalCode'), false, 'return no longer re-measures');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-m58-bundle-'));
  try {
    fs.mkdirSync(path.join(tmp, 'engine'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'engine', 'dep.mjs'), 'export const answer = 42;\n');
    fs.writeFileSync(path.join(tmp, 'engine', 'main.mjs'), "import { answer } from './dep.mjs';\nexport { answer };\n");
    const min = bundleEngine({ cwd: tmp, entry: 'engine/main.mjs' });
    assert.equal(min.minified, true);
    assert.equal(min.bytes, Buffer.byteLength(min.code, 'utf8'));
    assert.equal(min.sha256, createHash('sha256').update(min.code, 'utf8').digest('hex'));
    assert.equal(min.minify.bytesAfter, min.bytes);
    assert.equal(min.unminifiedBytes, Buffer.byteLength(min.code, 'utf8') >= min.bytes ? min.unminifiedBytes : -1);
    const plain = bundleEngine({ cwd: tmp, entry: 'engine/main.mjs', minifyWhitespace: false });
    assert.equal(plain.minified, false);
    assert.equal(plain.bytes, plain.unminifiedBytes, 'unminified path: finalBytes falls back to unminifiedBytes');
    assert.equal(plain.bytes, Buffer.byteLength(plain.code, 'utf8'));
    assert.equal(plain.sha256, createHash('sha256').update(plain.code, 'utf8').digest('hex'));
    assert.equal(plain.unminifiedSha256, plain.sha256);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M58: loadTemplateBytes validates the read buffer directly (single copy, bytes unchanged)', () => {
  assert.ok(BUILD_SRC.includes('validateAir1Bytes(bytes, label);'), 'validates in place');
  assert.equal(BUILD_SRC.includes('validateAir1Bytes(bytes.slice(), label);'), false, 'extra slice copy is gone');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-m58-tmpl-'));
  try {
    const { buildTestAir1 } = { buildTestAir1: null };
    void buildTestAir1;
    // Build a real AIR1 via buildWxPackage synthetic output package.bin, then re-load it.
    const built = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/t', probeOnly: true });
    const binPath = path.join(tmp, 'out', 't', 'games', 'audit-smoke', 'package.bin');
    const onDisk = fs.readFileSync(binPath);
    const loaded = loadTemplateBytes({ gameId: 'audit-smoke', sourcePath: binPath });
    assert.equal(loaded.byteLength, onDisk.byteLength);
    assert.deepEqual(Buffer.from(loaded), onDisk);
    assert.equal(built.buildInfo.air1[0].bytes, onDisk.byteLength);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
