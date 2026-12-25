// M359: pure-Node toothy tests for tools/m2/audit-bundle-binding.mjs.
// No browser is launched, no file is written, no reports/ artifact is touched;
// fixtures are synthetic and in-memory only. The in-page marker init script is
// exercised in a node:vm context (structured-cloned back to host plain objects
// exactly like page.evaluate would) so the generated source is proven to work
// without relying on module scope.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_BUNDLE_BINDING_SCHEMA_VERSION,
  AUDIT_BUNDLE_BINDING_KIND,
  AUDIT_BUNDLE_BINDING_ALGORITHM,
  AUDIT_BUNDLE_BINDING_CANONICAL,
  AUDIT_BUNDLE_BINDING_MARKER_GLOBAL,
  AUDIT_BUNDLE_BINDING_MANIFEST_KEYS,
  AUDIT_BUNDLE_BINDING_MARKER_KEYS,
  AUDIT_BUNDLE_BINDING_STATUS,
  sha256Hex,
  buildAuditBundleManifest,
  validateAuditBundleManifest,
  buildAuditBundleMarker,
  buildAuditBundleMarkerInitScript,
  readAuditBundleMarkerInPage,
  validateAuditBundleMarkerReadback,
  buildAuditBundleBinding,
  composeAuditBundleEvidence,
} from '../../tools/m2/audit-bundle-binding.mjs';
import {
  M2_FORMAL_SCHEMA_VERSION,
  M2_FORMAL_REPORT_KIND,
  M2_FORMAL_MILESTONE,
  M2_FORMAL_EVIDENCE_LAYER_KEYS,
  M2_FORMAL_ENV_RULES,
  M2_FORMAL_GATE_IDS,
  M2_FORMAL_GAMES,
  M2_FORMAL_REQUIRED_REGION,
  M2_FORMAL_REQUIRED_LIVE_FIELDS,
  validateM2ReportSchema,
} from '../../tools/m2/formal-gate-schema.mjs';
import { evaluateM2FormalGateReport } from '../../tools/m2/formal-gate-evaluator.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');
const MODULE_PATH = path.join(AUDIT_ROOT, 'tools', 'm2', 'audit-bundle-binding.mjs');
const MODULE_SRC = fs.readFileSync(MODULE_PATH, 'utf8');

const RUNTIME_PATH = 'bundle/audit-runtime.js';
const COMPAT_PATH = 'bundle/audit-compat.js';
const EXTRA_PATH = 'bundle/audit-marker.js';
const BASE_FILES = Object.freeze({
  [RUNTIME_PATH]: 'export const runtime = 1;\n',
  [COMPAT_PATH]: 'export const compat = 1;\n',
  [EXTRA_PATH]: 'export const marker = 1;\n',
});

function freshFiles() {
  return { ...BASE_FILES };
}

function freshRoles() {
  return { runtime: RUNTIME_PATH, compat: COMPAT_PATH };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function frozenFiles() {
  const manifest = buildAuditBundleManifest({ files: freshFiles(), roles: freshRoles() }).manifest;
  assert.ok(manifest, 'fixture manifest must build');
  return manifest;
}

function frozenBinding() {
  const built = buildAuditBundleBinding({ files: freshFiles(), roles: freshRoles() });
  assert.equal(built.ok, true, JSON.stringify(built.errors));
  return built.binding;
}

function shaIndependent(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function canonicalText(files) {
  return JSON.stringify({
    schemaVersion: 'm2-audit-bundle-binding/1',
    algorithm: 'sha256',
    files: files.map((file) => [file.path, file.bytes, file.sha256]),
  });
}

function assertDeepFrozen(value, label = 'value', seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, `${label} must be frozen`);
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], `${label}.${key}`, seen);
}

function codesOf(result) {
  return result.errors.map((entry) => entry.code);
}

function assertManifestRejected(result, expectedCode, label) {
  assert.equal(result.ok, false, `${label}: must reject`);
  assert.equal(result.manifest, null, `${label}: manifest must be null`);
  assert.ok(Array.isArray(result.errors) && result.errors.length > 0, `${label}: must carry errors`);
  assertDeepFrozen(result, `${label} result`);
  if (expectedCode) {
    const hit = result.errors.some((entry) => entry.code === expectedCode
      || entry.code.includes(expectedCode)
      || String(entry.message).includes(expectedCode));
    assert.ok(hit, `${label}: expected error code ~${expectedCode}, got ${codesOf(result).join(',')}`);
  }
}

function assertMarkerFails(verdict, status, problemNeedle, label) {
  assert.equal(verdict.ok, false, `${label}: must not pass`);
  assert.equal(verdict.status, status, `${label}: status`);
  if (problemNeedle) {
    assert.ok(
      verdict.problems.some((problem) => problem.includes(problemNeedle)),
      `${label}: problems ${JSON.stringify(verdict.problems)} must include ${problemNeedle}`,
    );
  }
  assert.equal(verdict.reason, verdict.problems[0], `${label}: reason must equal first problem`);
  assertDeepFrozen(verdict, `${label} verdict`);
}

function runInitScript(source) {
  const sandbox = {};
  const context = vm.createContext(sandbox);
  vm.runInContext(source, context, { timeout: 2000 });
  return context;
}

function readMarkerFromContext(context) {
  const source = `(${readAuditBundleMarkerInPage.toString()})()`;
  const raw = vm.runInContext(source, context, { timeout: 2000 });
  return clone(raw);
}

function validMarkerFor(manifest) {
  return clone(buildAuditBundleMarker(manifest).marker);
}

// ---------------------------------------------------------------------------
// 1) Known sha256 vectors & canonical fingerprint
// ---------------------------------------------------------------------------

test('M359: sha256Hex matches known SHA-256 vectors across string, Uint8Array view and ArrayBuffer', () => {
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex('hello'), '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
  assert.equal(
    sha256Hex('The quick brown fox jumps over the lazy dog'),
    'd7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592',
  );
  assert.equal(sha256Hex(Buffer.from('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const abcBytes = new TextEncoder().encode('abc');
  assert.equal(sha256Hex(abcBytes), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex(abcBytes.buffer), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const padded = new TextEncoder().encode('xxabcxx');
  const view = padded.subarray(2, 5);
  assert.equal(sha256Hex(view), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.throws(() => sha256Hex(null), TypeError);
  assert.throws(() => sha256Hex(42), TypeError);
  assert.throws(() => sha256Hex(new DataView(new ArrayBuffer(4))), TypeError);
});

test('M359: manifest canonical fingerprint matches an independent sha256 computation and known vectors', () => {
  const files = { 'dir/c.js': 'hello', 'a.js': 'abc', 'b.js': 'x' };
  const built = buildAuditBundleManifest({ files });
  assert.equal(built.ok, true, JSON.stringify(built.errors));
  const manifest = built.manifest;
  assert.equal(manifest.schemaVersion, AUDIT_BUNDLE_BINDING_SCHEMA_VERSION);
  assert.equal(manifest.schemaVersion, 'm2-audit-bundle-binding/1');
  assert.equal(manifest.kind, AUDIT_BUNDLE_BINDING_KIND);
  assert.equal(manifest.algorithm, AUDIT_BUNDLE_BINDING_ALGORITHM);
  assert.equal(manifest.canonical, AUDIT_BUNDLE_BINDING_CANONICAL);
  assert.deepEqual(manifest.files.map((f) => f.path), ['a.js', 'b.js', 'dir/c.js']);
  const aFile = manifest.files[0];
  assert.equal(aFile.sha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(aFile.bytes, 3);
  assert.equal(aFile.role, 'bundle');
  assert.equal(manifest.files[2].sha256, '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
  assert.equal(manifest.fileCount, 3);
  assert.equal(manifest.totalBytes, 3 + 1 + 5);
  assert.equal(manifest.runtimePath, null);
  assert.equal(manifest.compatPath, null);
  assert.equal(manifest.runtimeSha256, null);
  assert.equal(manifest.compatSha256, null);

  const expectedFiles = [
    { path: 'a.js', bytes: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' },
    { path: 'b.js', bytes: 1, sha256: shaIndependent('x') },
    { path: 'dir/c.js', bytes: 5, sha256: shaIndependent('hello') },
  ];
  const expectedCanonical = JSON.stringify({
    schemaVersion: 'm2-audit-bundle-binding/1',
    algorithm: 'sha256',
    files: expectedFiles.map((f) => [f.path, f.bytes, f.sha256]),
  });
  assert.equal(canonicalText(manifest.files), expectedCanonical);
  assert.equal(manifest.bundleSha256, shaIndependent(expectedCanonical));
  assert.deepEqual(Object.keys(manifest), [...AUDIT_BUNDLE_BINDING_MANIFEST_KEYS]);
  assert.deepEqual(validateAuditBundleManifest(manifest).manifest, manifest);
});

// ---------------------------------------------------------------------------
// 2) Determinism: insertion order, code-unit ordering, reader injection
// ---------------------------------------------------------------------------

test('M359: deterministic ordering — insertion order invariant, code-unit sort and sorted reader calls', () => {
  const filesA = { 'a.js': '1', 'B.js': '2', 'c/d.js': '3' };
  const filesB = { 'c/d.js': '3', 'B.js': '2', 'a.js': '1' };
  const mA = buildAuditBundleManifest({ files: filesA }).manifest;
  const mB = buildAuditBundleManifest({ files: filesB }).manifest;
  assert.deepEqual(mA, mB, 'insertion order must not change the manifest');
  assert.deepEqual(mA.files.map((f) => f.path), ['B.js', 'a.js', 'c/d.js'], 'code-unit order: B before a');

  const calls = [];
  const reader = (p) => {
    calls.push(p);
    return filesA[p];
  };
  const fromMap = buildAuditBundleManifest({ files: { 'a.js': '1', 'B.js': '2', 'c/d.js': '3' } }).manifest;
  const fromReader = buildAuditBundleManifest({ paths: ['c/d.js', 'a.js', 'B.js'], reader }).manifest;
  assert.deepEqual(calls, ['B.js', 'a.js', 'c/d.js'], 'reader must be called once per path in sorted order');
  assert.deepEqual(fromReader, fromMap);
  assert.equal(fromReader.bundleSha256, fromMap.bundleSha256);

  const entries = [
    { path: 'c/d.js', content: '3' },
    { path: 'a.js', content: '1' },
    { path: 'B.js', content: '2' },
  ];
  const fromEntries = buildAuditBundleManifest({ files: entries }).manifest;
  assert.deepEqual(fromEntries, fromMap, 'entry-array form must canonicalize identically');

  // Deterministic ordering also holds for binary content.
  const bytes = new TextEncoder().encode('binary-bundle');
  const binA = buildAuditBundleManifest({ files: { 'b.bin': bytes } }).manifest;
  const binB = buildAuditBundleManifest({ files: [{ path: 'b.bin', content: bytes }] }).manifest;
  const binBuf = buildAuditBundleManifest({ files: { 'b.bin': Buffer.from(bytes) } }).manifest;
  assert.deepEqual(binA, binB);
  assert.deepEqual(binA, binBuf);
  assert.equal(binA.files[0].bytes, bytes.byteLength);
  assert.equal(binA.files[0].sha256, shaIndependent(Buffer.from(bytes)));
});

// ---------------------------------------------------------------------------
// 3) Content change → fingerprint change
// ---------------------------------------------------------------------------

test('M359: content change, rename or binary byte change alters the fingerprint; identical content stays identical', () => {
  const base = buildAuditBundleManifest({ files: freshFiles() }).manifest;
  const again = buildAuditBundleManifest({ files: freshFiles() }).manifest;
  assert.deepEqual(base, again, 'identical content must produce an identical fingerprint');

  const changedFiles = freshFiles();
  changedFiles[RUNTIME_PATH] = `${changedFiles[RUNTIME_PATH]}// patched\n`;
  const changed = buildAuditBundleManifest({ files: changedFiles }).manifest;
  const baseRuntime = base.files.find((f) => f.path === RUNTIME_PATH);
  const changedRuntime = changed.files.find((f) => f.path === RUNTIME_PATH);
  assert.notEqual(changedRuntime.sha256, baseRuntime.sha256, 'per-file sha256 must change');
  assert.notEqual(changed.bundleSha256, base.bundleSha256, 'aggregate bundleSha256 must change');
  assert.equal(changed.fileCount, base.fileCount);
  assert.equal(changed.totalBytes, base.totalBytes + Buffer.byteLength('// patched\n'));

  const renamedFiles = freshFiles();
  renamedFiles['bundle/audit-runtime-renamed.js'] = renamedFiles[RUNTIME_PATH];
  delete renamedFiles[RUNTIME_PATH];
  const renamed = buildAuditBundleManifest({ files: renamedFiles }).manifest;
  assert.notEqual(renamed.bundleSha256, base.bundleSha256, 'renaming a path must change the aggregate');

  const bin1 = buildAuditBundleManifest({ files: { 'x.bin': new Uint8Array([1, 2, 3]) } }).manifest;
  const bin2 = buildAuditBundleManifest({ files: { 'x.bin': new Uint8Array([1, 2, 4]) } }).manifest;
  assert.notEqual(bin1.files[0].sha256, bin2.files[0].sha256);
  assert.notEqual(bin1.bundleSha256, bin2.bundleSha256);

  // Path-binding / framing: swapped content or different file split must not collide.
  const ab = buildAuditBundleManifest({ files: { 'a.js': '1', 'b.js': '2' } }).manifest.bundleSha256;
  const ba = buildAuditBundleManifest({ files: { 'a.js': '2', 'b.js': '1' } }).manifest.bundleSha256;
  assert.notEqual(ab, ba, 'content swapped across paths must change the aggregate');
  const joined = buildAuditBundleManifest({ files: { 'a.js': 'ab' } }).manifest.bundleSha256;
  const split = buildAuditBundleManifest({ files: { 'a.js': 'a', 'b.js': 'b' } }).manifest.bundleSha256;
  assert.notEqual(joined, split, 'aggregate must bind file boundaries');

  // A stateful reader that starts returning a different bundle is detected.
  let version = 1;
  const reader = () => `bundle-v${version}`;
  const first = buildAuditBundleManifest({ paths: ['main.js'], reader }).manifest;
  version = 2;
  const second = buildAuditBundleManifest({ paths: ['main.js'], reader }).manifest;
  assert.notEqual(first.bundleSha256, second.bundleSha256, 'stale/updated bundle content must change the fingerprint');
});

// ---------------------------------------------------------------------------
// 4) Roles binding (runtime + compat sha256)
// ---------------------------------------------------------------------------

test('M359: roles bind runtime/compat sha256 without changing the content fingerprint', () => {
  const plain = buildAuditBundleManifest({ files: freshFiles() }).manifest;
  const withRoles = buildAuditBundleManifest({ files: freshFiles(), roles: freshRoles() }).manifest;
  assert.equal(withRoles.bundleSha256, plain.bundleSha256, 'role metadata must not change the content fingerprint');
  assert.equal(withRoles.runtimePath, RUNTIME_PATH);
  assert.equal(withRoles.compatPath, COMPAT_PATH);
  const runtimeFile = withRoles.files.find((f) => f.path === RUNTIME_PATH);
  const compatFile = withRoles.files.find((f) => f.path === COMPAT_PATH);
  const extraFile = withRoles.files.find((f) => f.path === EXTRA_PATH);
  assert.equal(runtimeFile.role, 'runtime');
  assert.equal(compatFile.role, 'compat');
  assert.equal(extraFile.role, 'bundle');
  assert.equal(withRoles.runtimeSha256, runtimeFile.sha256);
  assert.equal(withRoles.compatSha256, compatFile.sha256);
  assert.match(withRoles.runtimeSha256, M2_FORMAL_ENV_RULES.sha256Pattern);
  assert.match(withRoles.compatSha256, M2_FORMAL_ENV_RULES.sha256Pattern);
  assert.equal(validateAuditBundleManifest(withRoles).ok, true);

  const swapped = buildAuditBundleManifest({
    files: freshFiles(),
    roles: { runtime: COMPAT_PATH, compat: RUNTIME_PATH },
  }).manifest;
  assert.equal(swapped.bundleSha256, withRoles.bundleSha256, 'swapping roles keeps the fingerprint');
  assert.equal(swapped.runtimeSha256, withRoles.compatSha256);
  assert.equal(swapped.compatSha256, withRoles.runtimeSha256);

  const binding = frozenBinding();
  assert.deepEqual(binding.envBundles, {
    runtimeSha256: withRoles.runtimeSha256,
    compatSha256: withRoles.compatSha256,
  });
  assert.deepEqual(binding.manifest, withRoles);
  assert.equal(buildAuditBundleBinding({ files: freshFiles() }).binding.envBundles, null);
});

// ---------------------------------------------------------------------------
// 5) Marker init script + in-page readback round trip
// ---------------------------------------------------------------------------

test('M359: marker init script installs a deep-frozen globalThis.__auditBundleBinding and readback round-trips', () => {
  const built = buildAuditBundleBinding({ files: freshFiles(), roles: freshRoles() });
  assert.equal(built.ok, true, JSON.stringify(built.errors));
  const binding = built.binding;
  assert.equal(binding.markerGlobal, '__auditBundleBinding');
  assert.equal(AUDIT_BUNDLE_BINDING_MARKER_GLOBAL, '__auditBundleBinding');
  assert.match(binding.markerInitScript, /globalThis\.__auditBundleBinding\s*=/);
  assert.ok(!/\bimport\b/.test(binding.markerInitScript));
  assert.ok(!/\brequire\s*\(/.test(binding.markerInitScript));
  assert.ok(!/\bDate\b|Math\.random/.test(binding.markerInitScript), 'init script must be deterministic');

  // Same manifest → byte-identical source and marker.
  const again = buildAuditBundleBinding({ files: freshFiles(), roles: freshRoles() }).binding;
  assert.equal(again.markerInitScript, binding.markerInitScript);
  assert.deepEqual(again.marker, binding.marker);
  const markerBuild = buildAuditBundleMarker(binding.manifest);
  assert.equal(markerBuild.ok, true);
  assert.deepEqual(markerBuild.marker, binding.marker);
  const scriptBuild = buildAuditBundleMarkerInitScript(binding.manifest);
  assert.equal(scriptBuild.ok, true);
  assert.equal(scriptBuild.source, binding.markerInitScript);
  assert.deepEqual(Object.keys(binding.marker), [...AUDIT_BUNDLE_BINDING_MARKER_KEYS]);
  assert.deepEqual(Object.keys(binding.marker.files[0]), ['path', 'bytes', 'sha256']);

  // Execute the generated source in a real JS global, then read it back through
  // the serializable in-page function and structured-clone it to host objects.
  const context = runInitScript(binding.markerInitScript);
  assert.equal(vm.runInContext('typeof globalThis.__auditBundleBinding', context), 'object');
  assert.equal(vm.runInContext('Object.isFrozen(globalThis.__auditBundleBinding)', context), true);
  assert.equal(vm.runInContext('Object.isFrozen(globalThis.__auditBundleBinding.files)', context), true);
  assert.equal(vm.runInContext('Object.isFrozen(globalThis.__auditBundleBinding.files[0])', context), true);
  const readback = readMarkerFromContext(context);
  assert.equal(readback.present, true);
  assert.equal(readback.error, null);
  assert.deepEqual(readback.marker, binding.marker);

  const verdict = validateAuditBundleMarkerReadback(readback, binding.manifest);
  assert.equal(verdict.ok, true, JSON.stringify(verdict.problems));
  assert.equal(verdict.status, 'ok');
  assert.equal(verdict.reason, null);
  assert.deepEqual(verdict.problems, []);
  assert.deepEqual(verdict.actual, verdict.expected);
  assertDeepFrozen(verdict);

  // Direct marker (JSON-round-tripped page global) validates identically.
  const direct = validateAuditBundleMarkerReadback(clone(binding.marker), binding.manifest);
  assert.equal(direct.ok, true, JSON.stringify(direct.problems));
  assert.deepEqual(direct.actual, verdict.actual);

  // Stale bundle: old marker against a new manifest fails closed.
  const changedFiles = freshFiles();
  changedFiles[RUNTIME_PATH] = `${changedFiles[RUNTIME_PATH]}// stale check\n`;
  const newer = buildAuditBundleBinding({ files: changedFiles, roles: freshRoles() }).binding;
  const stale = validateAuditBundleMarkerReadback(readback, newer.manifest);
  assertMarkerFails(stale, 'mismatch', 'bundleSha256-mismatch', 'stale old marker vs new manifest');
  const reverseStale = validateAuditBundleMarkerReadback(clone(newer.marker), binding.manifest);
  assertMarkerFails(reverseStale, 'mismatch', 'bundleSha256-mismatch', 'new marker vs old manifest');
});

// ---------------------------------------------------------------------------
// 6) Readback fail-closed: missing / malformed wrapper / malformed marker
// ---------------------------------------------------------------------------

test('M359: missing marker and malformed readback wrappers fail closed', () => {
  const manifest = frozenFiles();
  const marker = validMarkerFor(manifest);
  assertMarkerFails(validateAuditBundleMarkerReadback(null, manifest), 'missing-marker', 'marker-missing', 'null readback');
  assertMarkerFails(validateAuditBundleMarkerReadback(undefined, manifest), 'missing-marker', 'marker-missing', 'undefined readback');
  assertMarkerFails(
    validateAuditBundleMarkerReadback({ present: false, error: 'marker-missing', marker: null }, manifest),
    'missing-marker', 'marker-missing', 'wrapper missing',
  );
  assertMarkerFails(
    validateAuditBundleMarkerReadback({ present: false, error: 'marker-getter-threw', marker: null }, manifest),
    'missing-marker', 'marker-getter-threw', 'wrapper getter threw',
  );
  assertMarkerFails(
    validateAuditBundleMarkerReadback({ present: false, error: null, marker: null }, manifest),
    'missing-marker', 'marker-missing', 'wrapper present=false error=null',
  );
  assertMarkerFails(
    validateAuditBundleMarkerReadback({ present: false, error: 'bundle-boom', marker: null }, manifest),
    'invalid-marker', 'readback.error', 'wrapper non marker-* error',
  );
  assertMarkerFails(
    validateAuditBundleMarkerReadback({ present: false, error: 'marker-missing', marker: {} }, manifest),
    'invalid-marker', 'readback.marker', 'wrapper present=false with non-null marker',
  );
  assertMarkerFails(
    validateAuditBundleMarkerReadback({ present: true, error: 'marker-x', marker }, manifest),
    'invalid-marker', 'readback.error', 'wrapper present=true with error',
  );
  assertMarkerFails(
    validateAuditBundleMarkerReadback({ present: 'yes', error: null, marker }, manifest),
    'invalid-marker', 'readback.present', 'wrapper present wrong type',
  );
  assertMarkerFails(
    validateAuditBundleMarkerReadback({ present: true, marker }, manifest),
    'invalid-marker', 'missing-field', 'wrapper missing error field',
  );
  assertMarkerFails(
    validateAuditBundleMarkerReadback({ present: true, error: null, marker, extra: 1 }, manifest),
    'invalid-marker', 'unknown-key', 'wrapper extra key',
  );
  assertMarkerFails(
    validateAuditBundleMarkerReadback({ present: true, error: null, marker, marker_present: true }, manifest),
    'invalid-marker', 'snake_case-key', 'wrapper snake_case key',
  );
  assertMarkerFails(
    validateAuditBundleMarkerReadback({ present: true, error: null, marker: null }, manifest),
    'invalid-marker', 'invalid-prototype', 'wrapper present=true marker null',
  );
  assertMarkerFails(
    validateAuditBundleMarkerReadback({ present: true, error: null, marker: [] }, manifest),
    'invalid-marker', 'invalid-prototype', 'wrapper present=true marker array',
  );
  assertMarkerFails(
    validateAuditBundleMarkerReadback([], manifest),
    'invalid-marker', 'invalid-prototype', 'array readback',
  );
  assertMarkerFails(
    validateAuditBundleMarkerReadback('marker', manifest),
    'invalid-marker', 'invalid-prototype', 'primitive readback',
  );
  assertMarkerFails(
    validateAuditBundleMarkerReadback({}, manifest),
    'invalid-marker', 'missing-field', 'empty object readback',
  );
  assertMarkerFails(
    validateAuditBundleMarkerReadback(Object.create(null), manifest),
    'invalid-marker', 'invalid-prototype', 'null-prototype readback',
  );
  assertMarkerFails(
    validateAuditBundleMarkerReadback(Object.create(marker), manifest),
    'invalid-marker', 'invalid-prototype', 'prototype-inherited marker',
  );
  const throwing = clone(marker);
  Object.defineProperty(throwing, 'bundleSha256', { enumerable: true, get() { throw new Error('boom'); } });
  assertMarkerFails(
    validateAuditBundleMarkerReadback(throwing, manifest),
    'invalid-marker', 'getter-threw', 'marker getter throws',
  );
});

test('M359: malformed marker fields (snake_case, unknown keys, non-enumerable, types) fail closed', () => {
  const manifest = frozenFiles();
  const base = validMarkerFor(manifest);

  const snake = clone(base);
  delete snake.bundleSha256;
  snake.bundle_sha256 = base.bundleSha256;
  assertMarkerFails(validateAuditBundleMarkerReadback(snake, manifest), 'invalid-marker', 'snake_case-key', 'marker snake_case');

  const extra = clone(base);
  extra.extra = 1;
  assertMarkerFails(validateAuditBundleMarkerReadback(extra, manifest), 'invalid-marker', 'unknown-key', 'marker extra key');

  const nonEnum = clone(base);
  Object.defineProperty(nonEnum, 'totalBytes', { value: base.totalBytes, enumerable: false, configurable: true });
  assertMarkerFails(validateAuditBundleMarkerReadback(nonEnum, manifest), 'invalid-marker', 'non-enumerable-key', 'non-enumerable marker field');

  const missing = clone(base);
  delete missing.files;
  assertMarkerFails(validateAuditBundleMarkerReadback(missing, manifest), 'invalid-marker', 'missing-field', 'missing files');

  const cases = [
    ['fileCount NaN', (m) => { m.fileCount = NaN; }, 'readback.fileCount'],
    ['fileCount Infinity', (m) => { m.fileCount = Infinity; }, 'readback.fileCount'],
    ['fileCount negative', (m) => { m.fileCount = -1; }, 'readback.fileCount'],
    ['fileCount fractional', (m) => { m.fileCount = 1.5; }, 'readback.fileCount'],
    ['fileCount string', (m) => { m.fileCount = '3'; }, 'readback.fileCount'],
    ['fileCount -0', (m) => { m.fileCount = -0; }, 'readback.fileCount'],
    ['totalBytes NaN', (m) => { m.totalBytes = NaN; }, 'readback.totalBytes'],
    ['totalBytes string', (m) => { m.totalBytes = '7'; }, 'readback.totalBytes'],
    ['bundleSha256 number', (m) => { m.bundleSha256 = 123; }, 'readback.bundleSha256'],
    ['bundleSha256 uppercase', (m) => { m.bundleSha256 = 'A'.repeat(64); }, 'readback.bundleSha256'],
    ['bundleSha256 short', (m) => { m.bundleSha256 = 'abc'; }, 'readback.bundleSha256'],
    ['runtimeSha256 number', (m) => { m.runtimeSha256 = 5; }, 'readback.runtimeSha256'],
    ['compatSha256 bad', (m) => { m.compatSha256 = 'xyz'; }, 'readback.compatSha256'],
    ['schemaVersion number', (m) => { m.schemaVersion = 1; }, 'readback.schemaVersion'],
    ['files string', (m) => { m.files = 'x'; }, 'readback.files'],
    ['files empty', (m) => { m.files = []; }, 'readback.files'],
    ['files null', (m) => { m.files = null; }, 'readback.files'],
  ];
  for (const [label, mutate, needle] of cases) {
    const marker = clone(base);
    mutate(marker);
    const verdict = validateAuditBundleMarkerReadback(marker, manifest);
    assertMarkerFails(verdict, 'invalid-marker', needle, label);
    assert.equal(verdict.actual, null, `${label}: actual must stay null on structural failure`);
  }

  const entryCases = [
    ['entry not object', (m) => { m.files[0] = 'x'; }, 'readback.files[0]'],
    ['entry bytes NaN', (m) => { m.files[0].bytes = NaN; }, 'bytes'],
    ['entry bytes zero', (m) => { m.files[0].bytes = 0; }, 'bytes'],
    ['entry bytes negative', (m) => { m.files[0].bytes = -1; }, 'bytes'],
    ['entry bytes fractional', (m) => { m.files[0].bytes = 1.5; }, 'bytes'],
    ['entry sha uppercase', (m) => { m.files[0].sha256 = 'A'.repeat(64); }, 'sha256'],
    ['entry path traversal', (m) => { m.files[0].path = '../x.js'; }, 'path'],
    ['entry path absolute', (m) => { m.files[0].path = '/x.js'; }, 'path'],
    ['entry missing sha256', (m) => { delete m.files[0].sha256; }, 'missing-field'],
    ['entry extra key', (m) => { m.files[0].extra = 1; }, 'unknown-key'],
    ['entry snake_case key', (m) => { delete m.files[0].sha256; m.files[0].sha_256 = base.files[0].sha256; }, 'snake_case-key'],
    ['duplicate file path', (m) => { m.files[1] = clone(m.files[0]); }, 'duplicate-path'],
    ['unsorted files', (m) => { const tmp = m.files[0]; m.files[0] = m.files[1]; m.files[1] = tmp; }, 'unsorted-files'],
  ];
  for (const [label, mutate, needle] of entryCases) {
    const marker = clone(base);
    mutate(marker);
    const verdict = validateAuditBundleMarkerReadback(marker, manifest);
    assertMarkerFails(verdict, 'invalid-marker', needle, label);
    assert.equal(verdict.actual, null, `${label}: actual must stay null on structural failure`);
  }
});

// ---------------------------------------------------------------------------
// 7) Readback mismatch vs manifest (stale bundle) + expected-invalid
// ---------------------------------------------------------------------------

test('M359: structurally valid marker mismatches fail closed and never pass as stale evidence', () => {
  const manifest = frozenFiles();
  const base = validMarkerFor(manifest);
  const mismatchCases = [
    ['bundleSha256', (m) => { m.bundleSha256 = 'f'.repeat(64); }, 'bundleSha256-mismatch'],
    ['fileCount', (m) => { m.fileCount = m.fileCount + 1; }, 'fileCount-mismatch'],
    ['totalBytes', (m) => { m.totalBytes = m.totalBytes + 1; }, 'totalBytes-mismatch'],
    ['runtimeSha256', (m) => { m.runtimeSha256 = 'a'.repeat(64); }, 'runtimeSha256-mismatch'],
    ['compatSha256', (m) => { m.compatSha256 = 'a'.repeat(64); }, 'compatSha256-mismatch'],
    ['schemaVersion', (m) => { m.schemaVersion = 'm2-audit-bundle-binding/0'; }, 'schemaVersion-mismatch'],
    ['kind', (m) => { m.kind = 'other-kind'; }, 'kind-mismatch'],
    ['algorithm', (m) => { m.algorithm = 'sha512'; }, 'algorithm-mismatch'],
    ['files bytes', (m) => { m.files[0].bytes = m.files[0].bytes + 1; }, 'bytes-mismatch'],
    ['files sha256', (m) => { m.files[0].sha256 = 'a'.repeat(64); }, 'sha256-mismatch'],
    ['files path', (m) => { m.files[0].path = 'aaa.js'; }, 'path-mismatch'],
    ['files length shrink', (m) => { m.files = m.files.slice(0, 2); }, 'files-length-mismatch'],
    ['files extra tail', (m) => { m.files.push({ path: 'zz-extra.js', bytes: 1, sha256: 'a'.repeat(64) }); }, 'files-length-mismatch'],
  ];
  for (const [label, mutate, needle] of mismatchCases) {
    const marker = clone(base);
    mutate(marker);
    const verdict = validateAuditBundleMarkerReadback(marker, manifest);
    assertMarkerFails(verdict, 'mismatch', needle, label);
    assert.deepEqual(verdict.expected, {
      schemaVersion: 'm2-audit-bundle-binding/1',
      kind: 'audit-m2-bundle-binding',
      algorithm: 'sha256',
      bundleSha256: manifest.bundleSha256,
      fileCount: manifest.fileCount,
      totalBytes: manifest.totalBytes,
      runtimeSha256: manifest.runtimeSha256,
      compatSha256: manifest.compatSha256,
      files: manifest.files.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 })),
    }, `${label}: expected summary is carried`);
    assert.ok(verdict.actual !== null, `${label}: structurally valid marker exposes actual for diff`);
  }

  // Marker from a no-role manifest must not satisfy an expected role manifest.
  const noRoleManifest = buildAuditBundleManifest({ files: freshFiles() }).manifest;
  const noRoleMarker = validMarkerFor(noRoleManifest);
  const roleMismatch = validateAuditBundleMarkerReadback(noRoleMarker, manifest);
  assertMarkerFails(roleMismatch, 'mismatch', 'runtimeSha256-mismatch', 'no-role marker vs role manifest');
  assert.ok(roleMismatch.problems.includes('compatSha256-mismatch'));

  // Extra file in marker is rejected even if fileCount/totalBytes were faked to match.
  const extraFileMarker = clone(base);
  extraFileMarker.files.push({ path: 'zz-extra.js', bytes: 1, sha256: 'a'.repeat(64) });
  extraFileMarker.fileCount = extraFileMarker.files.length;
  extraFileMarker.totalBytes += 1;
  assertMarkerFails(
    validateAuditBundleMarkerReadback(extraFileMarker, manifest),
    'mismatch', 'files-length-mismatch', 'extra file in marker',
  );

  // A valid marker for the manifest still passes.
  const good = validateAuditBundleMarkerReadback(base, manifest);
  assert.equal(good.ok, true);
  assert.equal(good.status, AUDIT_BUNDLE_BINDING_STATUS.ok);

  // An invalid expected manifest fails closed before reading the marker.
  const tampered = clone(manifest);
  tampered.bundleSha256 = 'f'.repeat(64);
  const expectedInvalid = validateAuditBundleMarkerReadback(base, tampered);
  assert.equal(expectedInvalid.ok, false);
  assert.equal(expectedInvalid.status, 'expected-invalid');
  assert.equal(expectedInvalid.expected, null);
  assert.equal(expectedInvalid.actual, null);
  assert.ok(expectedInvalid.problems.some((p) => p.includes('bundleSha256-mismatch')));
  assertDeepFrozen(expectedInvalid);
});

// ---------------------------------------------------------------------------
// 8) Malformed manifest input rejection
// ---------------------------------------------------------------------------

test('M359: buildAuditBundleManifest rejects prototype-inherited, null-prototype, class, array and primitive inputs', () => {
  const badRoots = [
    ['Object.create(null)', Object.create(null)],
    ['inherited files', Object.create({ files: { 'a.js': 'x' } })],
    ['class instance', new (class { constructor() { this.files = { 'a.js': 'x' }; } })()],
    ['array', []],
    ['string', 'files'],
    ['number', 42],
    ['null', null],
    ['undefined', undefined],
    ['function', () => ({})],
  ];
  for (const [label, input] of badRoots) {
    assertManifestRejected(buildAuditBundleManifest(input), 'invalid-prototype', label);
  }
  // Nested null-prototype / inherited objects.
  assertManifestRejected(
    buildAuditBundleManifest({ files: Object.create(null) }),
    'invalid-prototype', 'files Object.create(null)',
  );
  assertManifestRejected(
    buildAuditBundleManifest({ files: Object.create({ 'a.js': 'x' }) }),
    'invalid-prototype', 'files prototype-inherited',
  );
  assertManifestRejected(
    buildAuditBundleManifest({ files: [Object.create(null)] }),
    'invalid-prototype', 'entry Object.create(null)',
  );
  assertManifestRejected(
    buildAuditBundleManifest({ files: [Object.assign(Object.create({ path: 'a.js' }), { content: 'x' })] }),
    'invalid-prototype', 'entry prototype-inherited',
  );
  assertManifestRejected(
    buildAuditBundleManifest({ files: freshFiles(), roles: Object.create(null) }),
    'invalid-prototype', 'roles Object.create(null)',
  );
  assertManifestRejected(
    buildAuditBundleManifest({ files: freshFiles(), roles: Object.create({ runtime: RUNTIME_PATH, compat: COMPAT_PATH }) }),
    'invalid-prototype', 'roles prototype-inherited',
  );
  assertManifestRejected(
    buildAuditBundleManifest({ files: freshFiles(), roles: null }),
    'invalid-prototype', 'roles null',
  );
  // Duplicate keys from a hostile Proxy ownKeys trap reject fail-closed.
  const duplicateOwnKeys = new Proxy({}, {
    ownKeys() { return ['files', 'files']; },
    getOwnPropertyDescriptor() { return { value: { 'a.js': 'x' }, enumerable: true, configurable: true }; },
  });
  assertManifestRejected(buildAuditBundleManifest(duplicateOwnKeys), 'unreadable-keys', 'duplicate Proxy ownKeys');
});

test('M359: buildAuditBundleManifest rejects getters, snake_case/unknown/unsafe/symbol/non-enumerable keys and bad content', () => {
  const throwingFiles = { get files() { throw new Error('boom'); } };
  assertManifestRejected(buildAuditBundleManifest(throwingFiles), 'getter-threw', 'root files getter throws');

  const throwingMap = {};
  Object.defineProperty(throwingMap, 'a.js', { enumerable: true, get() { throw new Error('boom'); } });
  assertManifestRejected(buildAuditBundleManifest({ files: throwingMap }), 'getter-threw', 'map content getter throws');

  const throwingEntry = { path: 'a.js' };
  Object.defineProperty(throwingEntry, 'content', { enumerable: true, get() { throw new Error('boom'); } });
  assertManifestRejected(buildAuditBundleManifest({ files: [throwingEntry] }), 'getter-threw', 'entry content getter throws');

  assertManifestRejected(buildAuditBundleManifest({ files: freshFiles(), file_count: 1 }), 'snake_case-key', 'root snake_case key');
  assertManifestRejected(buildAuditBundleManifest({ files: freshFiles(), markerGlobal: 'x' }), 'unknown-key', 'root unknown key');
  assertManifestRejected(buildAuditBundleManifest({ files: [{ path: 'a.js', content: 'x', file_name: 'y' }] }), 'snake_case-key', 'entry snake_case key');
  assertManifestRejected(buildAuditBundleManifest({ files: [{ path: 'a.js', content: 'x', extra: 1 }] }), 'unknown-key', 'entry unknown key');
  assertManifestRejected(
    buildAuditBundleManifest(JSON.parse('{"files":{"a.js":"x"},"__proto__":{}}')),
    'unsafe-key', 'own __proto__ key',
  );
  const withSymbol = { files: { 'a.js': 'x' }, [Symbol('s')]: 1 };
  assertManifestRejected(buildAuditBundleManifest(withSymbol), 'symbol-key', 'root symbol key');

  const nonEnumerable = {};
  Object.defineProperty(nonEnumerable, 'files', { value: { 'a.js': 'x' }, enumerable: false, configurable: true });
  assertManifestRejected(buildAuditBundleManifest(nonEnumerable), 'non-enumerable-key', 'non-enumerable files key');

  const badContentCases = [
    ['empty string', ''],
    ['empty Uint8Array', new Uint8Array(0)],
    ['empty ArrayBuffer', new ArrayBuffer(0)],
    ['NaN', NaN],
    ['number', 42],
    ['null', null],
    ['undefined', undefined],
    ['boolean', true],
    ['plain object', { length: 3 }],
    ['function', () => 'x'],
    ['promise', Promise.resolve('x')],
  ];
  for (const [label, content] of badContentCases) {
    const expected = label.startsWith('empty') ? 'empty-content' : 'invalid-content';
    assertManifestRejected(buildAuditBundleManifest({ files: { 'a.js': content } }), expected, `content ${label}`);
  }
  // NaN via reader is rejected too.
  assertManifestRejected(
    buildAuditBundleManifest({ paths: ['a.js'], reader: () => NaN }),
    'invalid-content', 'reader returns NaN',
  );
  assertManifestRejected(
    buildAuditBundleManifest({ paths: ['a.js'], reader: () => '' }),
    'empty-content', 'reader returns empty string',
  );
});

test('M359: buildAuditBundleManifest rejects duplicate paths, empty manifests, invalid paths, conflicts and bad readers', () => {
  assertManifestRejected(buildAuditBundleManifest({ files: {} }), 'empty-manifest', 'empty map');
  assertManifestRejected(buildAuditBundleManifest({ files: [] }), 'empty-manifest', 'empty entry array');
  assertManifestRejected(buildAuditBundleManifest({ paths: [], reader: () => 'x' }), 'empty-manifest', 'empty paths');
  assertManifestRejected(
    buildAuditBundleManifest({ files: { 'a.js': 'x', './a.js': 'y' } }),
    'invalid-path', 'near-duplicate non-canonical path',
  );
  assertManifestRejected(
    buildAuditBundleManifest({ files: [{ path: 'a.js', content: 'x' }, { path: 'a.js', content: 'y' }] }),
    'duplicate-path', 'duplicate entry path',
  );
  let readerCalls = 0;
  const dupPaths = buildAuditBundleManifest({
    paths: ['a.js', 'a.js'],
    reader: () => { readerCalls += 1; return 'x'; },
  });
  assertManifestRejected(dupPaths, 'duplicate-path', 'duplicate reader paths');
  assert.equal(readerCalls, 0, 'reader must not be called when paths are already invalid');

  const badPaths = [
    ['absolute', '/abs.js', 'invalid-path-absolute'],
    ['drive', 'C:/x.js', 'invalid-path-absolute'],
    ['backslash', 'a\\b.js', 'invalid-path-separator'],
    ['dot prefix', './a.js', 'invalid-path'],
    ['parent traversal', '../a.js', 'invalid-path'],
    ['inner traversal', 'a/../b.js', 'invalid-path'],
    ['double slash', 'a//b.js', 'invalid-path'],
    ['trailing slash', 'a/', 'invalid-path'],
    ['control char', 'a\u0000b.js', 'invalid-path-control'],
    ['unsafe segment', '__proto__/x.js', 'unsafe-path'],
    ['too long', `${'a'.repeat(513)}`, 'invalid-path'],
  ];
  for (const [label, badPath, code] of badPaths) {
    assertManifestRejected(buildAuditBundleManifest({ files: { [badPath]: 'x' } }), code, `map path ${label}`);
  }
  assertManifestRejected(
    buildAuditBundleManifest({ files: [{ path: 42, content: 'x' }] }),
    'invalid-path-type', 'entry non-string path',
  );
  assertManifestRejected(
    buildAuditBundleManifest({ paths: [42], reader: () => 'x' }),
    'invalid-path-type', 'reader non-string path',
  );

  const sparse = [];
  sparse.length = 1;
  assertManifestRejected(buildAuditBundleManifest({ files: sparse }), 'array-hole', 'sparse files array');
  const extraProp = [{ path: 'a.js', content: 'x' }];
  extraProp.extra = 1;
  assertManifestRejected(buildAuditBundleManifest({ files: extraProp }), 'array-extra-property', 'array extra property');

  assertManifestRejected(
    buildAuditBundleManifest({ files: { 'a.js': 'x' }, paths: ['a.js'], reader: () => 'x' }),
    'conflicting-source', 'files + paths/reader conflict',
  );
  assertManifestRejected(buildAuditBundleManifest({ paths: ['a.js'] }), 'missing-field', 'paths without reader');
  assertManifestRejected(buildAuditBundleManifest({ reader: () => 'x' }), 'missing-field', 'reader without paths');
  assertManifestRejected(buildAuditBundleManifest({}), 'missing-source', 'no source');
  assertManifestRejected(
    buildAuditBundleManifest({ paths: ['a.js'], reader: 'nope' }),
    'invalid-reader', 'non-function reader',
  );
  assertManifestRejected(
    buildAuditBundleManifest({ paths: ['a.js'], reader() { throw new Error('boom'); } }),
    'reader-threw', 'reader throws',
  );

  // Invalid roles.
  assertManifestRejected(
    buildAuditBundleManifest({ files: freshFiles(), roles: { runtime: RUNTIME_PATH, compat: RUNTIME_PATH } }),
    'duplicate-role-path', 'roles same path',
  );
  assertManifestRejected(
    buildAuditBundleManifest({ files: freshFiles(), roles: { runtime: 'missing.js', compat: COMPAT_PATH } }),
    'unknown-role-path', 'roles unknown path',
  );
  assertManifestRejected(
    buildAuditBundleManifest({ files: freshFiles(), roles: { runtime: RUNTIME_PATH } }),
    'missing-field', 'roles missing compat',
  );
  assertManifestRejected(
    buildAuditBundleManifest({ files: freshFiles(), roles: { runtime: RUNTIME_PATH, compat: COMPAT_PATH, extra: EXTRA_PATH } }),
    'unknown-key', 'roles extra key',
  );
  assertManifestRejected(
    buildAuditBundleManifest({ files: freshFiles(), roles: { runtime_path: RUNTIME_PATH, compat: COMPAT_PATH } }),
    'snake_case-key', 'roles snake_case key',
  );
  assertManifestRejected(
    buildAuditBundleManifest({ files: freshFiles(), roles: { runtime: 42, compat: COMPAT_PATH } }),
    'invalid-path-type', 'roles non-string path',
  );
  const throwingRole = { compat: COMPAT_PATH };
  Object.defineProperty(throwingRole, 'runtime', { enumerable: true, get() { throw new Error('boom'); } });
  assertManifestRejected(
    buildAuditBundleManifest({ files: freshFiles(), roles: throwingRole }),
    'getter-threw', 'roles getter throws',
  );
});

// ---------------------------------------------------------------------------
// 9) validateAuditBundleManifest rejection of tampered / malformed manifests
// ---------------------------------------------------------------------------

test('M359: validateAuditBundleManifest rejects tampered, unsorted, duplicate, NaN and malformed manifests', () => {
  const manifest = frozenFiles();
  const cloned = () => clone(manifest);

  const tamperCases = [
    ['bundleSha256 mismatch', (m) => { m.bundleSha256 = 'f'.repeat(64); }, 'bundleSha256-mismatch'],
    ['bundleSha256 uppercase', (m) => { m.bundleSha256 = m.bundleSha256.toUpperCase(); }, 'invalid-sha256'],
    ['fileCount mismatch', (m) => { m.fileCount = 99; }, 'fileCount-mismatch'],
    ['fileCount NaN', (m) => { m.fileCount = NaN; }, 'invalid-type'],
    ['fileCount string', (m) => { m.fileCount = '3'; }, 'invalid-type'],
    ['totalBytes mismatch', (m) => { m.totalBytes += 1; }, 'totalBytes-mismatch'],
    ['totalBytes NaN', (m) => { m.totalBytes = NaN; }, 'invalid-type'],
    ['unsorted files', (m) => { const t = m.files[0]; m.files[0] = m.files[1]; m.files[1] = t; }, 'unsorted-files'],
    ['duplicate path', (m) => { m.files[1] = clone(m.files[0]); }, 'duplicate-path'],
    ['file sha uppercase', (m) => { m.files[0].sha256 = 'A'.repeat(64); }, 'invalid-sha256'],
    ['file bytes zero', (m) => { m.files[0].bytes = 0; }, 'invalid-bytes'],
    ['file bytes NaN', (m) => { m.files[0].bytes = NaN; }, 'invalid-type'],
    ['file bytes negative', (m) => { m.files[0].bytes = -1; }, 'invalid-bytes'],
    ['file role invalid', (m) => { m.files[0].role = 'other'; }, 'invalid-value'],
    ['file extra key', (m) => { m.files[0].extra = 1; }, 'unknown-key'],
    ['file snake_case key', (m) => { m.files[0].sha_256 = m.files[0].sha256; }, 'snake_case-key'],
    ['missing canonical', (m) => { delete m.canonical; }, 'missing-field'],
    ['wrong schemaVersion', (m) => { m.schemaVersion = 'other/1'; }, 'invalid-value'],
    ['extra root key', (m) => { m.extra = 1; }, 'unknown-key'],
    ['snake_case root key', (m) => { delete m.bundleSha256; m.bundle_sha256 = manifest.bundleSha256; }, 'snake_case-key'],
    ['runtime sha tamper', (m) => { m.runtimeSha256 = 'f'.repeat(64); }, 'role-mismatch'],
    ['compat sha tamper', (m) => { m.compatSha256 = 'f'.repeat(64); }, 'role-mismatch'],
    ['runtime path tamper', (m) => { m.runtimePath = EXTRA_PATH; }, 'role-mismatch'],
    ['runtime path nulled', (m) => { m.runtimePath = null; m.runtimeSha256 = null; }, 'role-mismatch'],
    ['two runtime roles', (m) => { const c = m.files.find((f) => f.role === 'compat'); c.role = 'runtime'; }, 'duplicate-role'],
  ];
  for (const [label, mutate, code] of tamperCases) {
    const candidate = cloned();
    mutate(candidate);
    assertManifestRejected(validateAuditBundleManifest(candidate), code, label);
  }

  // No-role manifest with a stray runtime binding is tampered evidence.
  const noRole = clone(buildAuditBundleManifest({ files: freshFiles() }).manifest);
  noRole.runtimeSha256 = 'a'.repeat(64);
  assertManifestRejected(validateAuditBundleManifest(noRole), 'role-mismatch', 'stray runtime sha without role');

  // Structural input hygiene on the manifest itself.
  assertManifestRejected(validateAuditBundleManifest(Object.create(null)), 'invalid-prototype', 'manifest Object.create(null)');
  assertManifestRejected(
    validateAuditBundleManifest(Object.assign(Object.create({ inherited: 1 }), cloned())),
    'invalid-prototype', 'manifest prototype-inherited',
  );
  assertManifestRejected(validateAuditBundleManifest([]), 'invalid-prototype', 'manifest array');
  const throwing = cloned();
  Object.defineProperty(throwing, 'bundleSha256', { enumerable: true, get() { throw new Error('boom'); } });
  assertManifestRejected(validateAuditBundleManifest(throwing), 'getter-threw', 'manifest getter throws');
  const sparseFiles = cloned();
  sparseFiles.files = new Array(3);
  assertManifestRejected(validateAuditBundleManifest(sparseFiles), 'array-hole', 'manifest sparse files array');
});

// ---------------------------------------------------------------------------
// 10) Deep-frozen copies & return-copy semantics
// ---------------------------------------------------------------------------

test('M359: every return is a deep-frozen independent copy and inputs are never mutated', () => {
  const filesInput = freshFiles();
  const rolesInput = freshRoles();
  const built = buildAuditBundleBinding({ files: filesInput, roles: rolesInput });
  assert.equal(built.ok, true);
  assertDeepFrozen(built, 'binding result');
  assertDeepFrozen(built.binding, 'binding');
  assertDeepFrozen(built.binding.manifest, 'manifest');
  assertDeepFrozen(built.binding.marker, 'marker');
  assertDeepFrozen(built.binding.bundleBinding, 'bundleBinding node');
  assertDeepFrozen(built.binding.evidenceLayers, 'evidenceLayers');
  assert.equal(Object.isFrozen(built.errors), true, 'errors array is frozen');
  assert.throws(() => { built.binding.manifest.fileCount = 99; }, TypeError);
  assert.throws(() => { built.binding.manifest.files[0].sha256 = 'x'.repeat(64); }, TypeError);
  assert.throws(() => { built.binding.evidenceLayers.measured.push('x'); }, TypeError);
  assert.throws(() => { built.binding.marker.files[0].bytes = 1; }, TypeError);

  // Inputs are never mutated and later input mutation cannot reach the output.
  const before = clone(filesInput);
  const entriesInput = [{ path: 'a.js', content: 'abc' }, { path: 'b.js', content: 'hello' }];
  const manifestFromEntries = buildAuditBundleManifest({ files: entriesInput }).manifest;
  entriesInput[0].path = 'changed.js';
  entriesInput[1].content = 'changed';
  entriesInput.push({ path: 'c.js', content: 'new' });
  assert.equal(manifestFromEntries.files[0].path, 'a.js');
  assert.equal(manifestFromEntries.files[0].sha256, shaIndependent('abc'));
  assert.equal(manifestFromEntries.files[1].sha256, shaIndependent('hello'));
  assert.equal(manifestFromEntries.fileCount, 2);
  assert.notEqual(manifestFromEntries.files, entriesInput);

  const readerPaths = ['z.js', 'a.js'];
  const readerManifest = buildAuditBundleManifest({
    paths: readerPaths,
    reader: (p) => `content:${p}`,
  }).manifest;
  readerPaths[0] = 'changed.js';
  assert.deepEqual(readerManifest.files.map((f) => f.path), ['a.js', 'z.js']);
  assert.equal(readerManifest.files[0].sha256, shaIndependent('content:a.js'));

  const manifest = built.binding.manifest;
  const mutableSource = clone(manifest);
  const validated = validateAuditBundleManifest(mutableSource);
  assert.equal(validated.ok, true);
  assert.notEqual(validated.manifest, mutableSource);
  assert.notEqual(validated.manifest.files, mutableSource.files);
  assert.notEqual(validated.manifest.files[0], mutableSource.files[0]);
  const mutableManifest = clone(manifest);
  const validatedFromMutable = validateAuditBundleManifest(mutableManifest);
  assert.equal(validatedFromMutable.ok, true);
  assert.notEqual(validatedFromMutable.manifest, mutableManifest);
  assert.notEqual(validatedFromMutable.manifest.files, mutableManifest.files);
  assert.notEqual(validatedFromMutable.manifest.files[0], mutableManifest.files[0]);
  mutableManifest.files[0].bytes = 999;
  mutableManifest.fileCount = 999;
  assert.equal(validatedFromMutable.manifest.fileCount, manifest.fileCount);
  assert.equal(validatedFromMutable.manifest.files[0].bytes, manifest.files[0].bytes);
  assertDeepFrozen(validatedFromMutable, 'validated manifest result');

  // Marker readback copies: expected/actual are fresh, inputs are not referenced.
  const markerInput = validMarkerFor(manifest);
  const freshVerdict = validateAuditBundleMarkerReadback(markerInput, manifest);
  assert.equal(freshVerdict.ok, true);
  assert.notEqual(freshVerdict.expected, manifest);
  assert.notEqual(freshVerdict.expected.files, manifest.files);
  assert.notEqual(freshVerdict.expected.files[0], manifest.files[0]);
  assert.notEqual(freshVerdict.actual, markerInput);
  assert.notEqual(freshVerdict.actual.files, markerInput.files);
  assert.notEqual(freshVerdict.actual.files[0], markerInput.files[0]);
  markerInput.files[0].bytes = 777;
  markerInput.bundleSha256 = 'f'.repeat(64);
  assert.equal(freshVerdict.actual.files[0].bytes, manifest.files[0].bytes);
  assert.equal(freshVerdict.actual.bundleSha256, manifest.bundleSha256);
  assertDeepFrozen(freshVerdict, 'readback verdict');

  const evidenceInput = clone(built.binding.marker);
  const evidence = composeAuditBundleEvidence(built.binding, evidenceInput);
  assert.equal(evidence.ok, true);
  assertDeepFrozen(evidence, 'composed evidence');
  evidenceInput.bundleSha256 = 'f'.repeat(64);
  evidenceInput.files[0].bytes = 777;
  assert.equal(evidence.bundleBinding.bundleSha256, manifest.bundleSha256);
  assert.equal(evidence.bundleBinding.files[0].bytes, manifest.files[0].bytes);

  // Error results are frozen deep copies as well.
  const bad = buildAuditBundleManifest(Object.create(null));
  assert.deepEqual(before, filesInput, 'input content map must stay untouched');
  assertDeepFrozen(bad, 'rejected result');
  assert.throws(() => { bad.errors.push({}); }, TypeError);
  assert.throws(() => { bad.errors[0].code = 'x'; }, TypeError);
  const badVerdict = validateAuditBundleMarkerReadback(null, manifest);
  assertDeepFrozen(badVerdict, 'failed readback verdict');
  assert.throws(() => { badVerdict.problems.push('x'); }, TypeError);
});

// ---------------------------------------------------------------------------
// 11) Formal evidence-layer compatibility with the M2 formal gate
// ---------------------------------------------------------------------------

function makeSyntheticOuterMeta() {
  return {
    drainTimedOut: false,
    slotsBeforeLock: 0,
    preSlotsBeforeLock: 0,
    postSlotsBeforeRelease: 0,
    preChromeCount: 0,
    postChromeCount: 0,
    foreignChromeMax: 0,
    foreignAccountingConsistent: true,
    lockCreatedByWrapper: true,
    lockHeldThroughout: true,
    lockHeldThroughoutOuterRun: true,
    lockMissingDuringRunCount: 0,
    outerLockMissingCount: 0,
    lockReleased: true,
    lockExistsAfterRelease: false,
    scriptExitCode: 0,
    pageErrorsTotal: 0,
    contextsOpenAtEnd: 0,
    openContextsAfterClose: 0,
    contextLeakMax: 0,
    contextTrackingValid: true,
    probesPass: true,
    preLockProbeRequired: true,
    probes: {
      preLock: { pass: true, maxDeviationPct: 6.2, ratioValues: [1.02, 0.99, 1.01] },
      preWindow: { pass: true, ratioValues: [1.03, 0.98, 1.04, 1.02, 1.01] },
      postWindow: { pass: true, ratioValues: [1.05, 1.02, 1.08, 0.97, 1.03] },
    },
    inLockPostDriftRatio: 1.05,
    outerPostDriftRatio: 0.97,
    postDriftRatio: 1.05,
    allLoadsOk: true,
    maxLoadPctObserved: 8.5,
    functionalPass: true,
    sampleCounts: { 'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 },
    windowValid: true,
    windowValidFailedChecks: [],
  };
}

function makeSyntheticFormalReport() {
  // Synthetic fixture only (schema/gate compatibility), not measured evidence.
  return {
    schemaVersion: M2_FORMAL_SCHEMA_VERSION,
    kind: M2_FORMAL_REPORT_KIND,
    milestone: M2_FORMAL_MILESTONE,
    generatedAt: '2026-12-26T00:00:00.000Z',
    windowValid: true,
    exclusiveWindow: true,
    outerMeta: makeSyntheticOuterMeta(),
    coldDeck: {
      frameMs: { median: 15.2, p95: 18.4, samples: [12.1, 14.0, 15.2, 16.8, 18.4] },
      wallToSettled: { median: 30.5, p95: 38.2, samples: [25.0, 28.1, 30.5, 33.7, 38.2] },
      syncMs: 5.1,
      rowT: 23.4,
      nativeDist: {
        frameMs: { median: 18.1, p95: 21.7 },
        wallToSettled: { median: 24.0, p95: 29.3 },
        syncMs: 4.2,
        rowT: 19.8,
      },
    },
    p0: {
      games: ['clash-royale', 'boxhead'],
      snapshot: { ignoreRects: false, compared: 34, passed: 34, onlyReference: 0, onlyAdapted: 0, truncated: 0 },
      events: { compared: 28, passed: 28, truncated: 0 },
    },
    pageErrors: {
      perGame: M2_FORMAL_GAMES.map((gameId) => ({
        gameId,
        measured: true,
        pageErrors: 0,
        nonFavicon404: 0,
        unhandledRejections: 0,
        whiteScreens: 0,
        crashes: 0,
      })),
      pageErrorsTotal: 0,
      nonFavicon404Total: 0,
      unhandledRejectionsTotal: 0,
      whiteScreenCount: 0,
      crashCount: 0,
      missingGames: [],
    },
    circuitDrill: {
      windowMs: 1000,
      pinThreshold: 5,
      l3FallbackCount: 8,
      pinnedToL3: true,
      pinnedAtFallback: 6,
      irAttemptsWhilePinned: 0,
      offscreenUnpinVerified: true,
      pinnedAfterOffscreen: false,
      probeComplexity: {
        complexity: 'O(changed-slots)',
        wholeTreeSignaturePerFrame: false,
        changedSlotsCounts: [0, 100, 200, 400],
        probeIterations: [0, 100, 200, 400],
      },
    },
    env: {
      os: { platform: 'win32', arch: 'x64' },
      chrome: { version: '159.0.8154.113' },
      gpu: {
        vendor: 'Google Inc. (AMD)',
        renderer: 'WebKit WebGL',
        unmaskedRenderer: 'ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)',
      },
      git: { sha: '0123456789abcdef0123456789abcdef01234567' },
      bundles: { runtimeSha256: 'a'.repeat(64), compatSha256: 'b'.repeat(64) },
      wasm: { layoutKernelSha256: 'c'.repeat(64), fontSha256: 'd'.repeat(64) },
    },
    evidenceLayers: {
      measured: ['synthetic test fixture only (not real evidence)'],
      estimatedOrInference: [],
      unverified: ['synthetic fixture only; no real browser window claims'],
    },
    intervalRuling: {
      frameMs: { zone: 'target-pass', upperEdgePass: false },
      wallToSettled: { zone: 'target-pass', upperEdgePass: false },
    },
    disclosure: {
      ignoreRects: false,
      regions: [{
        gameId: M2_FORMAL_REQUIRED_REGION.gameId,
        selector: M2_FORMAL_REQUIRED_REGION.selector,
        scope: M2_FORMAL_REQUIRED_REGION.scope,
      }],
      liveFields: M2_FORMAL_REQUIRED_LIVE_FIELDS.map((f) => ({ probe: f.probe, field: f.field })),
    },
  };
}

test('M359: composed evidence is shaped for the M2 formal env.bundles + evidenceLayers and passes schema/evaluator', () => {
  const built = buildAuditBundleBinding({ files: freshFiles(), roles: freshRoles() });
  assert.equal(built.ok, true);
  const binding = built.binding;
  const expectedRuntime = binding.manifest.files.find((f) => f.role === 'runtime').sha256;
  const expectedCompat = binding.manifest.files.find((f) => f.role === 'compat').sha256;

  const context = runInitScript(binding.markerInitScript);
  const readback = readMarkerFromContext(context);
  const evidence = composeAuditBundleEvidence(binding, readback);
  assert.equal(evidence.ok, true, JSON.stringify(evidence.problems));
  assert.equal(evidence.status, 'ok');
  assertDeepFrozen(evidence);
  assert.deepEqual(Object.keys(evidence.evidenceLayers), [...M2_FORMAL_EVIDENCE_LAYER_KEYS]);
  assert.deepEqual(Object.keys(evidence.evidenceLayers), ['measured', 'estimatedOrInference', 'unverified']);
  assert.ok(Array.isArray(evidence.evidenceLayers.measured) && evidence.evidenceLayers.measured.length > 0);
  assert.ok(evidence.evidenceLayers.measured.every((s) => typeof s === 'string' && s.length > 0));
  assert.deepEqual(evidence.evidenceLayers.unverified, []);
  assert.match(evidence.evidenceLayers.measured[0], /bundleSha256=[0-9a-f]{64}/);
  assert.match(evidence.evidenceLayers.measured[0], /markerReadback=ok/);
  assert.deepEqual(evidence.envBundles, { runtimeSha256: expectedRuntime, compatSha256: expectedCompat });
  assert.match(evidence.envBundles.runtimeSha256, M2_FORMAL_ENV_RULES.sha256Pattern);
  assert.match(evidence.envBundles.compatSha256, M2_FORMAL_ENV_RULES.sha256Pattern);
  assert.equal(evidence.bundleBinding.markerReadback.ok, true);
  assert.equal(evidence.bundleBinding.markerReadback.status, 'ok');
  assert.equal(evidence.bundleBinding.bundleSha256, binding.manifest.bundleSha256);
  assert.ok(evidence.bundleBinding.files.length === binding.manifest.fileCount);

  // Pre-readback binding template is honest: measured non-empty, unverified pending, never ok.
  assert.deepEqual(Object.keys(binding.evidenceLayers), [...M2_FORMAL_EVIDENCE_LAYER_KEYS]);
  assert.ok(binding.evidenceLayers.measured.length > 0);
  assert.match(binding.evidenceLayers.measured[0], /markerReadback=pending-readback/);
  assert.equal(binding.evidenceLayers.unverified.length, 1);
  assert.match(binding.evidenceLayers.unverified[0], /not verified/);
  assert.equal(binding.bundleBinding.markerReadback.ok, false);
  assert.equal(binding.bundleBinding.markerReadback.status, 'pending-readback');

  // Plug into a schema-valid synthetic formal report: env gate and evidence gate pass.
  const report = makeSyntheticFormalReport();
  report.env.bundles = clone(evidence.envBundles);
  report.evidenceLayers = clone(evidence.evidenceLayers);
  const schema = validateM2ReportSchema(report);
  assert.equal(schema.ok, true, JSON.stringify(schema.errors));
  const verdict = evaluateM2FormalGateReport(report);
  const envGate = verdict.gates.find((g) => g.gateId === M2_FORMAL_GATE_IDS.envManifest);
  const layersGate = verdict.gates.find((g) => g.gateId === M2_FORMAL_GATE_IDS.evidenceLayers);
  assert.equal(envGate.status, 'pass', JSON.stringify(envGate));
  assert.equal(layersGate.status, 'pass', JSON.stringify(layersGate));
  assert.equal(envGate.measured.runtimeSha256, expectedRuntime);
  assert.equal(envGate.measured.compatSha256, expectedCompat);

  // A failed readback still yields schema-compatible evidenceLayers with an
  // explicit unverified entry, and bundleBinding.markerReadback.ok=false.
  const failedEvidence = composeAuditBundleEvidence(binding, { present: false, error: 'marker-missing', marker: null });
  assert.equal(failedEvidence.ok, false);
  assert.equal(failedEvidence.status, 'missing-marker');
  assert.deepEqual(Object.keys(failedEvidence.evidenceLayers), [...M2_FORMAL_EVIDENCE_LAYER_KEYS]);
  assert.ok(failedEvidence.evidenceLayers.measured.length > 0);
  assert.match(failedEvidence.evidenceLayers.measured[0], /markerReadback=missing-marker/);
  assert.equal(failedEvidence.evidenceLayers.unverified.length, 1);
  assert.match(failedEvidence.evidenceLayers.unverified[0], /missing-marker/);
  assert.equal(failedEvidence.bundleBinding.markerReadback.ok, false);
  assert.equal(failedEvidence.bundleBinding.markerReadback.status, 'missing-marker');

  const reportFailed = makeSyntheticFormalReport();
  reportFailed.env.bundles = clone(failedEvidence.envBundles);
  reportFailed.evidenceLayers = clone(failedEvidence.evidenceLayers);
  const schemaFailed = validateM2ReportSchema(reportFailed);
  assert.equal(schemaFailed.ok, true, JSON.stringify(schemaFailed.errors));
  const verdictFailed = evaluateM2FormalGateReport(reportFailed);
  assert.equal(verdictFailed.gates.find((g) => g.gateId === M2_FORMAL_GATE_IDS.envManifest).status, 'pass');
  assert.equal(verdictFailed.gates.find((g) => g.gateId === M2_FORMAL_GATE_IDS.evidenceLayers).status, 'pass');

  // Stale marker → mismatch evidence, never ok.
  const changedFiles = freshFiles();
  changedFiles[RUNTIME_PATH] = `${changedFiles[RUNTIME_PATH]}// stale\n`;
  const staleBinding = buildAuditBundleBinding({ files: changedFiles, roles: freshRoles() }).binding;
  const staleEvidence = composeAuditBundleEvidence(binding, clone(staleBinding.marker));
  assert.equal(staleEvidence.ok, false);
  assert.equal(staleEvidence.status, 'mismatch');
  assert.ok(staleEvidence.problems.includes('bundleSha256-mismatch'));
  assert.equal(staleEvidence.bundleBinding.markerReadback.ok, false);
  assert.equal(staleEvidence.evidenceLayers.unverified.length, 1);

  // Invalid manifest target fails closed with expected-invalid.
  const badTarget = composeAuditBundleEvidence({ schemaVersion: 'x' }, readback);
  assert.equal(badTarget.ok, false);
  assert.equal(badTarget.status, 'expected-invalid');
  assert.equal(badTarget.bundleBinding, null);
  assert.equal(badTarget.envBundles, null);
  assert.equal(badTarget.evidenceLayers, null);
  assertDeepFrozen(badTarget);
  const badBindingTarget = composeAuditBundleEvidence({ manifest: clone(binding.manifest) }, readback);
  assert.equal(badBindingTarget.ok, true, 'manifest passed via binding-style target works');
});

// ---------------------------------------------------------------------------
// 12) Source hygiene & determinism guard
// ---------------------------------------------------------------------------

test('M359: module source hygiene — pure LF, only node:crypto, no fs/writes/process/browser/timing', () => {
  assert.equal(MODULE_SRC.includes('\r'), false, 'module must be pure LF');
  const imports = [...MODULE_SRC.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.deepEqual(imports.sort(), ['./formal-gate-schema.mjs', 'node:crypto'].sort(), 'only node:crypto and the pure evidence-layer keys import');
  assert.equal(/import\s*\(\s*['"]node:/.test(MODULE_SRC), false, 'no dynamic node imports');
  assert.equal(/\brequire\s*\(/.test(MODULE_SRC), false, 'no require()');
  assert.equal(/node:fs|node:child_process|readFileSync|writeFileSync|appendFileSync|mkdirSync|rmSync|unlinkSync|renameSync|copyFileSync|createWriteStream|openSync/.test(MODULE_SRC), false, 'no fs or write APIs');
  assert.equal(/\bprocess\./.test(MODULE_SRC), false, 'no process access');
  assert.equal(/playwright|puppeteer|chromium\.launch|child_process|execSync|spawnSync|fetch\s*\(/.test(MODULE_SRC), false, 'no browser/process/network access');
  assert.equal(/\bDate\b|performance\.now|Math\.random/.test(MODULE_SRC), false, 'no timestamps or randomness (deterministic manifest/source)');
  assert.match(MODULE_SRC, /M2_FORMAL_EVIDENCE_LAYER_KEYS/);
  assert.equal(typeof buildAuditBundleManifest, 'function');
  assert.equal(typeof validateAuditBundleManifest, 'function');
  assert.equal(typeof buildAuditBundleMarker, 'function');
  assert.equal(typeof buildAuditBundleMarkerInitScript, 'function');
  assert.equal(typeof readAuditBundleMarkerInPage, 'function');
  assert.equal(typeof validateAuditBundleMarkerReadback, 'function');
  assert.equal(typeof buildAuditBundleBinding, 'function');
  assert.equal(typeof composeAuditBundleEvidence, 'function');
  assert.equal(typeof sha256Hex, 'function');
});
