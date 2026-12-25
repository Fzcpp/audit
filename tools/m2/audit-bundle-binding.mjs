// M359: M2 audit bundle binding — freshness manifest + in-page marker readback
// (M338 survey G10; docs/06 §3 trap 1, §4.1 item 4, §2.4.2; M339 formal gate
// env.bundles.runtimeSha256 / env.bundles.compatSha256 + evidenceLayers).
//
// Purpose
// -------
// M2 formal clean-window evidence must bind the audit bundle that actually ran
// in the page: a stale `typora-compat.js` / cached bundle / reused out/ artifact
// must never turn a run green (docs/06 §3 trap 1). This module is the pure-Node
// audit-bundle equivalent of tools/harness/fresh-bundles.mjs + bench-baseline:
//
//   1. Fingerprint manifest — from a file-content map (`{ [path]: content }` or
//      `[{ path, content }]`) or reader injection (`{ paths, reader }`) compute
//      a deterministic canonical manifest:
//        files[]        sorted ascending by path (UTF-16 code unit order), each
//                       { path, bytes, sha256, role }
//        fileCount      files.length
//        totalBytes     byte sum of every file
//        bundleSha256   aggregate sha256 over the canonical digest text
//        runtimePath / compatPath / runtimeSha256 / compatSha256
//                       optional roles { runtime, compat } bound to exact
//                       manifest paths (runtime+compat sha256 for env.bundles)
//      Canonical digest text (exact, locale independent):
//        JSON.stringify({
//          schemaVersion: 'm2-audit-bundle-binding/1',
//          algorithm: 'sha256',
//          files: [[path, bytes, sha256], ...],   // sorted by path
//        })
//      hashed with sha256 over UTF-8. Role assignment is metadata and does not
//      change bundleSha256 (content fingerprint is role independent).
//
//   2. In-page marker — `buildAuditBundleMarker(manifest)` produces the frozen
//      marker payload; `buildAuditBundleMarkerInitScript(manifest)` produces a
//      deterministic standalone JS source (no imports/closures) that installs a
//      deep-frozen marker on `globalThis.__auditBundleBinding` (suitable for
//      page.addInitScript, like the opt-in bundle in tools/m2/optin-arm.mjs).
//      `readAuditBundleMarkerInPage()` is a standalone serializable page
//      function that snapshots the marker (wrapper { present, error, marker }).
//
//   3. Readback validator — `validateAuditBundleMarkerReadback(readback, manifest)`
//      is fail-closed: missing marker, malformed wrapper, prototype-inherited /
//      null-prototype / array / primitive readbacks, snake_case or unknown
//      keys, throwing getters, NaN / non-integer / negative counts, invalid
//      sha256, duplicate or unsorted files, missing fields or any value that
//      disagrees with the manifest all fail with status
//      'missing-marker' | 'invalid-marker' | 'mismatch' | 'expected-invalid'.
//      A structurally valid marker that still mismatches the manifest (stale
//      bundle) is a 'mismatch' — never accepted.
//
//   4. Formal evidence layer — `buildAuditBundleBinding(input)` returns a deep-
//      frozen `binding` object; `composeAuditBundleEvidence(bindingOrManifest,
//      readback)` validates the in-page readback and returns a deep-frozen
//      formal evidence object:
//        bundleBinding   frozen fingerprint + markerReadback summary node
//        envBundles      { runtimeSha256, compatSha256 } ready for env.bundles
//                        (null unless both roles were supplied)
//        evidenceLayers  { measured, estimatedOrInference, unverified } — the
//                        exact three-key string-array shape of
//                        M2_FORMAL_EVIDENCE_LAYER_KEYS (formal-gate-schema)
//      Without a verified readback, evidenceLayers.unverified states the
//      pending/failed marker readback; it is never dropped silently.
//
// Input hygiene (fail-closed, never throws for malformed data)
// ------------------------------------------------------------
//   - every consumed field is read exactly once from own property descriptors;
//     throwing getters, unreadable descriptors, symbol keys, non-enumerable
//     consumed keys, sparse array holes and non-index array properties reject;
//   - only same-realm plain objects are accepted for structured inputs
//     (`Object.getPrototypeOf(v) === Object.prototype`); class instances,
//     prototype-inherited objects and `Object.create(null)` are rejected;
//   - snake_case keys (any consumed key containing `_`), unknown keys, unsafe
//     keys (`__proto__` / `constructor` / `prototype`) and duplicate manifest
//     paths / duplicate readback files / role path collisions reject;
//   - paths must be canonical relative POSIX-style manifest paths (no leading
//     `/`, no drive letter, no `\`, no `.` / `..` / empty segments, no control
//     characters, no unsafe segments, <= 512 chars);
//   - content must be a non-empty string, Uint8Array (Buffer included) or
//     ArrayBuffer; empty content, numbers, NaN, null, functions, promises and
//     other values reject; file bytes in a manifest must be a safe integer >= 1;
//   - an empty file manifest (empty map/array/paths) rejects;
//   - manifest validation recomputes bundleSha256, fileCount and totalBytes and
//     rejects any disagreement (tampering is never taken on trust).
//
// Scope / purity
// --------------
// Pure Node: imports only `node:crypto` (sha256) and the pure evidence-layer key
// constant from ./formal-gate-schema.mjs. No fs, no writes of any kind, no
// reports/ writes, no browser/Playwright, no process/env access, no timing
// claims. Every returned object is a fresh deep-frozen copy; inputs are never
// mutated and their references are never returned.

import { createHash } from 'node:crypto';
import { M2_FORMAL_EVIDENCE_LAYER_KEYS } from './formal-gate-schema.mjs';

export const AUDIT_BUNDLE_BINDING_SCHEMA_VERSION = 'm2-audit-bundle-binding/1';
export const AUDIT_BUNDLE_BINDING_KIND = 'audit-m2-bundle-binding';
export const AUDIT_BUNDLE_BINDING_ALGORITHM = 'sha256';
export const AUDIT_BUNDLE_BINDING_CANONICAL = 'm2-audit-bundle-binding-canonical/1';
export const AUDIT_BUNDLE_BINDING_MARKER_GLOBAL = '__auditBundleBinding';
export const AUDIT_BUNDLE_BINDING_MAX_FILES = 4096;
export const AUDIT_BUNDLE_BINDING_MAX_PATH_LENGTH = 512;

export const AUDIT_BUNDLE_BINDING_MANIFEST_KEYS = Object.freeze([
  'schemaVersion',
  'kind',
  'algorithm',
  'canonical',
  'files',
  'fileCount',
  'totalBytes',
  'bundleSha256',
  'runtimePath',
  'compatPath',
  'runtimeSha256',
  'compatSha256',
]);

export const AUDIT_BUNDLE_BINDING_FILE_KEYS = Object.freeze([
  'path',
  'bytes',
  'sha256',
  'role',
]);

export const AUDIT_BUNDLE_BINDING_MARKER_KEYS = Object.freeze([
  'schemaVersion',
  'kind',
  'algorithm',
  'bundleSha256',
  'fileCount',
  'totalBytes',
  'runtimeSha256',
  'compatSha256',
  'files',
]);

export const AUDIT_BUNDLE_BINDING_MARKER_FILE_KEYS = Object.freeze([
  'path',
  'bytes',
  'sha256',
]);

export const AUDIT_BUNDLE_BINDING_MARKER_WRAPPER_KEYS = Object.freeze([
  'present',
  'error',
  'marker',
]);

export const AUDIT_BUNDLE_BINDING_ROLE_NAMES = Object.freeze(['runtime', 'compat']);

export const AUDIT_BUNDLE_BINDING_STATUS = Object.freeze({
  ok: 'ok',
  missing: 'missing-marker',
  invalid: 'invalid-marker',
  mismatch: 'mismatch',
  expectedInvalid: 'expected-invalid',
  pending: 'pending-readback',
});

const READ_FAILED = Symbol('audit-bundle-binding-read-failed');
const SHA256_RE = /^[0-9a-f]{64}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const DRIVE_RE = /^[A-Za-z]:/;
const UNSAFE_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_FILES = AUDIT_BUNDLE_BINDING_MAX_FILES;
const MAX_PATH_LENGTH = AUDIT_BUNDLE_BINDING_MAX_PATH_LENGTH;

const ROOT_INPUT_KEYS = Object.freeze(['files', 'paths', 'reader', 'roles']);
const ENTRY_INPUT_KEYS = Object.freeze(['path', 'content']);

// ---------------------------------------------------------------------------
// Safe accessors & shared helpers
// ---------------------------------------------------------------------------

function hasOwn(obj, key) {
  try {
    return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function safeGet(obj, key) {
  try {
    return obj[key];
  } catch {
    return READ_FAILED;
  }
}

function isStrictPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    return Object.getPrototypeOf(value) === Object.prototype;
  } catch {
    return false;
  }
}

function describeValue(value) {
  if (value === READ_FAILED) return '[unreadable]';
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN';
    if (Object.is(value, -0)) return '-0';
    return String(value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value.length > 80 ? `${value.slice(0, 77)}...` : value);
  }
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return `array(${value.length})`;
  if (typeof value === 'function') return 'function';
  if (typeof value === 'bigint') return 'bigint';
  if (typeof value === 'symbol') return 'symbol';
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto === null) return 'null-prototype object';
    if (proto !== Object.prototype) return 'prototype-inherited object';
  } catch {
    return 'object';
  }
  return 'object';
}

function errorText(err) {
  try {
    if (err && typeof err.message === 'string') return err.message.slice(0, 160);
    return String(err).slice(0, 160);
  } catch {
    return '[unprintable]';
  }
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  return Object.freeze(value);
}

function pushError(errors, code, path, message) {
  errors.push({
    code,
    path: path === undefined || path === '' ? '$' : String(path),
    message: String(message),
  });
}

function failManifest(errors, warnings = []) {
  const copied = errors.map((e) => ({ code: String(e.code), path: String(e.path), message: String(e.message) }));
  return deepFreeze({ ok: false, manifest: null, errors: copied, warnings: warnings.slice() });
}

function okManifest(manifest) {
  return deepFreeze({ ok: true, manifest, errors: [], warnings: [] });
}

function scanKeys(obj, path, allowedKeys, add) {
  let names;
  let symbols;
  try {
    names = Object.getOwnPropertyNames(obj);
    symbols = Object.getOwnPropertySymbols(obj);
  } catch {
    add('unreadable-keys', path, `${path} own keys are not readable`);
    return null;
  }
  if (symbols.length > 0) add('symbol-key', path, `${path} must not contain symbol keys`);
  const allowed = new Set(allowedKeys);
  for (const key of names) {
    const p = path === '$' ? key : `${path}.${key}`;
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      add('unsafe-key', p, `${p} uses forbidden key ${JSON.stringify(key)}`);
      continue;
    }
    if (key.includes('_')) {
      add('snake_case-key', p, `${p} uses snake_case key ${JSON.stringify(key)} (camelCase only)`);
      continue;
    }
    if (!allowed.has(key)) {
      add('unknown-key', p, `${p} is an unknown key ${JSON.stringify(key)}`);
    }
  }
  return names;
}

// Reads one own property descriptor exactly once. A throwing getter is a
// structured error, never an exception escaping the validator.
function readField(obj, key, path, add) {
  let desc;
  try {
    desc = Object.getOwnPropertyDescriptor(obj, key);
  } catch {
    add('unreadable-field', `${path}.${key}`, `${path}.${key} descriptor is not readable`);
    return { present: false, readable: false };
  }
  if (!desc) {
    add('missing-field', `${path}.${key}`, `missing required field ${path}.${key}`);
    return { present: false, readable: false };
  }
  if (desc.enumerable === false) {
    add('non-enumerable-key', `${path}.${key}`, `${path}.${key} must be an enumerable own property`);
  }
  if (typeof desc.get === 'function' || typeof desc.set === 'function') {
    if (typeof desc.get !== 'function') {
      add('unreadable-field', `${path}.${key}`, `${path}.${key} is write-only`);
      return { present: true, readable: false };
    }
    try {
      return { present: true, readable: true, value: desc.get.call(obj) };
    } catch {
      add('getter-threw', `${path}.${key}`, `${path}.${key} getter threw`);
      return { present: true, readable: false };
    }
  }
  return { present: true, readable: true, value: desc.value };
}

function readIndex(arr, index, path, add) {
  let desc;
  try {
    desc = Object.getOwnPropertyDescriptor(arr, String(index));
  } catch {
    add('unreadable-field', `${path}[${index}]`, `${path}[${index}] descriptor is not readable`);
    return { readable: false };
  }
  if (!desc) {
    add('array-hole', `${path}[${index}]`, `${path}[${index}] is a sparse array hole`);
    return { readable: false };
  }
  if (desc.enumerable === false) {
    add('non-enumerable-key', `${path}[${index}]`, `${path}[${index}] must be enumerable`);
  }
  if (typeof desc.get === 'function' || typeof desc.set === 'function') {
    if (typeof desc.get !== 'function') {
      add('unreadable-field', `${path}[${index}]`, `${path}[${index}] is write-only`);
      return { readable: false };
    }
    try {
      return { readable: true, value: desc.get.call(arr) };
    } catch {
      add('getter-threw', `${path}[${index}]`, `${path}[${index}] getter threw`);
      return { readable: false };
    }
  }
  return { readable: true, value: desc.value };
}

function checkArrayShape(arr, path, add, maxLength = MAX_FILES) {
  let length;
  try {
    length = arr.length;
  } catch {
    add('invalid-array', path, `${path}.length is not readable`);
    return null;
  }
  if (typeof length !== 'number' || !Number.isFinite(length) || !Number.isSafeInteger(length) || length < 0) {
    add('invalid-array', path, `${path} length must be a non-negative safe integer`);
    return null;
  }
  if (length > maxLength) {
    add('array-too-long', path, `${path} length ${length} exceeds ${maxLength}`);
    return null;
  }
  let names;
  try {
    names = Object.getOwnPropertyNames(arr);
  } catch {
    add('unreadable-array', path, `${path} own keys are not readable`);
    return null;
  }
  for (const name of names) {
    if (name === 'length') continue;
    if (!/^(?:0|[1-9]\d*)$/.test(name) || Number(name) >= length) {
      add('array-extra-property', `${path}.${name}`, `${path} carries non-index property ${JSON.stringify(name)}`);
    }
  }
  return length;
}

function pathProblem(value) {
  if (typeof value !== 'string') return 'invalid-path-type';
  if (value.length === 0 || value.length > MAX_PATH_LENGTH) return 'invalid-path';
  if (CONTROL_RE.test(value)) return 'invalid-path-control';
  if (value.includes('\\')) return 'invalid-path-separator';
  if (value.startsWith('/')) return 'invalid-path-absolute';
  if (DRIVE_RE.test(value)) return 'invalid-path-absolute';
  if (value.endsWith('/')) return 'invalid-path';
  const segments = value.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return 'invalid-path';
    if (UNSAFE_SEGMENTS.has(segment)) return 'unsafe-path';
  }
  return null;
}

function comparePaths(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isUint8Array(value) {
  try {
    return ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Uint8Array]';
  } catch {
    return false;
  }
}

function isArrayBuffer(value) {
  try {
    return value !== null && typeof value === 'object' && Object.prototype.toString.call(value) === '[object ArrayBuffer]';
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// hashing / canonical digest
// ---------------------------------------------------------------------------

/**
 * sha256 hex digest of a string (UTF-8), Uint8Array (Buffer included) or
 * ArrayBuffer. Empty content is allowed here (known-vector helper); manifest
 * building rejects empty bundle files separately.
 * @param {string|Uint8Array|ArrayBuffer} content
 * @returns {string} 64 lowercase hex chars
 */
export function sha256Hex(content) {
  if (typeof content === 'string') return createHash('sha256').update(content, 'utf8').digest('hex');
  if (isUint8Array(content)) return createHash('sha256').update(content).digest('hex');
  if (isArrayBuffer(content)) return createHash('sha256').update(new Uint8Array(content)).digest('hex');
  throw new TypeError('sha256Hex: content must be a string, Uint8Array or ArrayBuffer');
}

function measureContent(value) {
  if (typeof value === 'string') {
    const bytes = Buffer.byteLength(value, 'utf8');
    if (bytes === 0) return { ok: false, code: 'empty-content', message: 'content is empty' };
    return { ok: true, bytes, sha256: sha256Hex(value) };
  }
  if (isUint8Array(value)) {
    if (value.byteLength === 0) return { ok: false, code: 'empty-content', message: 'content is empty' };
    return { ok: true, bytes: value.byteLength, sha256: sha256Hex(value) };
  }
  if (isArrayBuffer(value)) {
    if (value.byteLength === 0) return { ok: false, code: 'empty-content', message: 'content is empty' };
    return { ok: true, bytes: value.byteLength, sha256: sha256Hex(value) };
  }
  return {
    ok: false,
    code: 'invalid-content',
    message: `content must be a non-empty string, Uint8Array or ArrayBuffer (got ${describeValue(value)})`,
  };
}

function canonicalDigestText(files) {
  return JSON.stringify({
    schemaVersion: AUDIT_BUNDLE_BINDING_SCHEMA_VERSION,
    algorithm: AUDIT_BUNDLE_BINDING_ALGORITHM,
    files: files.map((file) => [file.path, file.bytes, file.sha256]),
  });
}

function computeBundleSha256(files) {
  return sha256Hex(canonicalDigestText(files));
}

// ---------------------------------------------------------------------------
// Input source readers (content map / entry array / reader injection)
// ---------------------------------------------------------------------------

function entriesFromMap(map, add) {
  let names;
  let symbols;
  try {
    names = Object.getOwnPropertyNames(map);
    symbols = Object.getOwnPropertySymbols(map);
  } catch {
    add('unreadable-keys', 'files', 'files map own keys are not readable');
    return null;
  }
  if (symbols.length > 0) add('symbol-key', 'files', 'files map must not contain symbol keys');
  if (names.length === 0) {
    add('empty-manifest', 'files', 'files map is empty');
    return [];
  }
  if (names.length > MAX_FILES) {
    add('too-many-files', 'files', `files map exceeds ${MAX_FILES} entries`);
    return null;
  }
  const entries = [];
  const seen = new Set();
  const orderedNames = names.slice().sort(comparePaths);
  for (const key of orderedNames) {
    const label = `files[${JSON.stringify(key.length > 80 ? `${key.slice(0, 77)}...` : key)}]`;
    const issue = pathProblem(key);
    if (issue) {
      add(issue, label, `invalid bundle path ${JSON.stringify(key)}`);
      continue;
    }
    if (seen.has(key)) {
      add('duplicate-path', label, `duplicate bundle path ${JSON.stringify(key)}`);
      continue;
    }
    seen.add(key);
    let desc;
    try {
      desc = Object.getOwnPropertyDescriptor(map, key);
    } catch {
      add('unreadable-field', label, `${label} descriptor is not readable`);
      continue;
    }
    if (!desc) {
      add('missing-field', label, `${label} is missing`);
      continue;
    }
    if (desc.enumerable === false) {
      add('non-enumerable-key', label, `${label} must be an enumerable own property`);
    }
    let value;
    if (typeof desc.get === 'function' || typeof desc.set === 'function') {
      if (typeof desc.get !== 'function') {
        add('unreadable-field', label, `${label} is write-only`);
        continue;
      }
      try {
        value = desc.get.call(map);
      } catch {
        add('getter-threw', label, `${label} getter threw`);
        continue;
      }
    } else {
      value = desc.value;
    }
    const measured = measureContent(value);
    if (!measured.ok) {
      add(measured.code, label, `${label}: ${measured.message}`);
      continue;
    }
    entries.push({ path: key, bytes: measured.bytes, sha256: measured.sha256 });
  }
  return entries;
}

function entriesFromEntryArray(arr, add) {
  const length = checkArrayShape(arr, 'files', add);
  if (length === null) return null;
  if (length === 0) {
    add('empty-manifest', 'files', 'files array is empty');
    return [];
  }
  const entries = [];
  const seen = new Set();
  for (let i = 0; i < length; i += 1) {
    const p = `files[${i}]`;
    const item = readIndex(arr, i, 'files', add);
    if (!item.readable) continue;
    if (!isStrictPlainObject(item.value)) {
      add('invalid-prototype', p, `${p} must be a plain object { path, content }`);
      continue;
    }
    scanKeys(item.value, p, ENTRY_INPUT_KEYS, add);
    const pathField = readField(item.value, 'path', p, add);
    const contentField = readField(item.value, 'content', p, add);
    let entryPath = null;
    if (pathField.readable) {
      const issue = pathProblem(pathField.value);
      if (issue) add(issue, `${p}.path`, `${issue}: ${p}.path (got ${describeValue(pathField.value)})`);
      else if (seen.has(pathField.value)) add('duplicate-path', `${p}.path`, `duplicate bundle path ${JSON.stringify(pathField.value)}`);
      else {
        seen.add(pathField.value);
        entryPath = pathField.value;
      }
    }
    if (entryPath === null || !contentField.readable) continue;
    const measured = measureContent(contentField.value);
    if (!measured.ok) {
      add(measured.code, `${p}.content`, `${p}.content: ${measured.message}`);
      continue;
    }
    entries.push({ path: entryPath, bytes: measured.bytes, sha256: measured.sha256 });
  }
  return entries;
}

function entriesFromReader(input, add) {
  const pathsField = readField(input, 'paths', '$', add);
  const readerField = readField(input, 'reader', '$', add);
  if (!pathsField.readable || !readerField.readable) return null;
  const pathsValue = pathsField.value;
  if (!Array.isArray(pathsValue)) {
    add('invalid-type', 'paths', `paths must be an array of bundle paths (got ${describeValue(pathsValue)})`);
    return null;
  }
  const length = checkArrayShape(pathsValue, 'paths', add);
  if (length === null) return null;
  if (length === 0) {
    add('empty-manifest', 'paths', 'paths array is empty');
    return null;
  }
  const paths = [];
  const seen = new Set();
  let pathsOk = true;
  for (let i = 0; i < length; i += 1) {
    const p = `paths[${i}]`;
    const item = readIndex(pathsValue, i, 'paths', add);
    if (!item.readable) {
      pathsOk = false;
      continue;
    }
    const issue = pathProblem(item.value);
    if (issue) {
      add(issue, p, `${issue}: ${p} (got ${describeValue(item.value)})`);
      pathsOk = false;
      continue;
    }
    if (seen.has(item.value)) {
      add('duplicate-path', p, `duplicate bundle path ${JSON.stringify(item.value)}`);
      pathsOk = false;
      continue;
    }
    seen.add(item.value);
    paths.push(item.value);
  }
  const reader = readerField.value;
  if (typeof reader !== 'function') {
    add('invalid-reader', 'reader', `reader must be a function (got ${describeValue(reader)})`);
    return null;
  }
  if (!pathsOk) return null;
  paths.sort(comparePaths);
  const entries = [];
  for (const path of paths) {
    let value;
    try {
      value = reader(path);
    } catch (err) {
      add('reader-threw', `reader[${JSON.stringify(path)}]`, `reader threw for ${JSON.stringify(path)}: ${errorText(err)}`);
      continue;
    }
    const measured = measureContent(value);
    if (!measured.ok) {
      add(measured.code, `reader[${JSON.stringify(path)}]`, `reader[${JSON.stringify(path)}]: ${measured.message}`);
      continue;
    }
    entries.push({ path, bytes: measured.bytes, sha256: measured.sha256 });
  }
  return entries;
}

function parseRolesStructure(value, add) {
  if (!isStrictPlainObject(value)) {
    add('invalid-prototype', 'roles', 'roles must be a plain object { runtime, compat }');
    return null;
  }
  scanKeys(value, 'roles', AUDIT_BUNDLE_BINDING_ROLE_NAMES, add);
  const runtimeField = readField(value, 'runtime', 'roles', add);
  const compatField = readField(value, 'compat', 'roles', add);
  let ok = true;
  let runtime = null;
  let compat = null;
  if (runtimeField.readable) {
    const issue = pathProblem(runtimeField.value);
    if (issue) {
      add(issue, 'roles.runtime', `roles.runtime must be a canonical relative bundle path (got ${describeValue(runtimeField.value)})`);
      ok = false;
    } else runtime = runtimeField.value;
  } else ok = false;
  if (compatField.readable) {
    const issue = pathProblem(compatField.value);
    if (issue) {
      add(issue, 'roles.compat', `roles.compat must be a canonical relative bundle path (got ${describeValue(compatField.value)})`);
      ok = false;
    } else compat = compatField.value;
  } else ok = false;
  return ok ? { runtime, compat } : null;
}

// ---------------------------------------------------------------------------
// buildAuditBundleManifest
// ---------------------------------------------------------------------------

/**
 * Build the deterministic audit bundle fingerprint manifest from a file-content
 * map, an entry array or a reader injection. Malformed input returns
 * `{ ok: false, manifest: null, errors, warnings }` (never throws).
 * @param {unknown} input
 * @returns {{ok: boolean, manifest: object|null, errors: Array<{code:string,path:string,message:string}>, warnings: string[]}}
 */
export function buildAuditBundleManifest(input) {
  const errors = [];
  const add = (code, path, message) => pushError(errors, code, path, message);
  if (!isStrictPlainObject(input)) {
    add('invalid-prototype', '$', 'input must be a plain object; prototype-inherited, Object.create(null), arrays and primitives are rejected');
    return failManifest(errors);
  }
  scanKeys(input, '$', ROOT_INPUT_KEYS, add);
  const hasFiles = hasOwn(input, 'files');
  const hasPaths = hasOwn(input, 'paths');
  const hasReader = hasOwn(input, 'reader');
  const hasRoles = hasOwn(input, 'roles');

  if (hasFiles && (hasPaths || hasReader)) {
    add('conflicting-source', 'files', 'provide either files or paths+reader, never both');
  } else if (!hasFiles && !hasPaths && !hasReader) {
    add('missing-source', '$', 'files content map/array or paths+reader is required');
  }

  let rawEntries = null;
  if (hasFiles && !hasPaths && !hasReader) {
    const filesField = readField(input, 'files', '$', add);
    if (filesField.readable) {
      const value = filesField.value;
      if (isStrictPlainObject(value)) {
        rawEntries = entriesFromMap(value, add);
      } else if (Array.isArray(value)) {
        rawEntries = entriesFromEntryArray(value, add);
      } else if (value !== null && typeof value === 'object') {
        add('invalid-prototype', 'files', `files must be a plain object map or an entry array (prototype-inherited / Object.create(null) rejected; got ${describeValue(value)})`);
      } else {
        add('invalid-type', 'files', `files must be a plain object map or an entry array (got ${describeValue(value)})`);
      }
    }
  } else if (!hasFiles && hasPaths && hasReader) {
    rawEntries = entriesFromReader(input, add);
  } else if (!hasFiles && (hasPaths || hasReader)) {
    if (!hasPaths) add('missing-field', 'paths', 'paths array is required with reader');
    if (!hasReader) add('missing-field', 'reader', 'reader function is required with paths');
  }

  let rolePaths = null;
  if (hasRoles) {
    const rolesField = readField(input, 'roles', '$', add);
    if (rolesField.readable) rolePaths = parseRolesStructure(rolesField.value, add);
  }

  if (errors.length > 0 || rawEntries === null) {
    if (errors.length === 0) add('missing-source', '$', 'no bundle source supplied');
    return failManifest(errors);
  }
  if (rawEntries.length === 0) {
    add('empty-manifest', 'files', 'bundle manifest must contain at least one file');
    return failManifest(errors);
  }
  if (rawEntries.length > MAX_FILES) {
    add('too-many-files', 'files', `bundle manifest exceeds ${MAX_FILES} files`);
    return failManifest(errors);
  }

  const byPath = new Map();
  for (const entry of rawEntries) {
    if (byPath.has(entry.path)) {
      add('duplicate-path', `files[${JSON.stringify(entry.path)}]`, `duplicate bundle path ${JSON.stringify(entry.path)}`);
      continue;
    }
    byPath.set(entry.path, entry);
  }
  if (errors.length > 0) return failManifest(errors);

  let runtimePath = null;
  let compatPath = null;
  if (rolePaths) {
    runtimePath = rolePaths.runtime;
    compatPath = rolePaths.compat;
    if (!byPath.has(runtimePath)) add('unknown-role-path', 'roles.runtime', `roles.runtime path ${JSON.stringify(runtimePath)} is not in the manifest`);
    if (!byPath.has(compatPath)) add('unknown-role-path', 'roles.compat', `roles.compat path ${JSON.stringify(compatPath)} is not in the manifest`);
    if (runtimePath === compatPath) add('duplicate-role-path', 'roles', 'roles.runtime and roles.compat must reference distinct files');
    if (errors.length > 0) return failManifest(errors);
  }

  const sorted = rawEntries.slice().sort((a, b) => comparePaths(a.path, b.path));
  const files = sorted.map((entry) => ({
    path: entry.path,
    bytes: entry.bytes,
    sha256: entry.sha256,
    role: entry.path === runtimePath ? 'runtime' : entry.path === compatPath ? 'compat' : 'bundle',
  }));
  let totalBytes = 0;
  for (const file of files) {
    const next = totalBytes + file.bytes;
    if (!Number.isSafeInteger(next)) {
      add('totalBytes-overflow', 'totalBytes', 'sum of file bytes exceeds Number.MAX_SAFE_INTEGER');
      return failManifest(errors);
    }
    totalBytes = next;
  }
  const runtimeFile = runtimePath ? files.find((f) => f.path === runtimePath) : null;
  const compatFile = compatPath ? files.find((f) => f.path === compatPath) : null;
  const candidate = {
    schemaVersion: AUDIT_BUNDLE_BINDING_SCHEMA_VERSION,
    kind: AUDIT_BUNDLE_BINDING_KIND,
    algorithm: AUDIT_BUNDLE_BINDING_ALGORITHM,
    canonical: AUDIT_BUNDLE_BINDING_CANONICAL,
    files,
    fileCount: files.length,
    totalBytes,
    bundleSha256: computeBundleSha256(files),
    runtimePath,
    compatPath,
    runtimeSha256: runtimeFile ? runtimeFile.sha256 : null,
    compatSha256: compatFile ? compatFile.sha256 : null,
  };
  const checked = validateAuditBundleManifest(candidate);
  if (!checked.ok) return failManifest([...errors, ...checked.errors]);
  return okManifest(checked.manifest);
}

// ---------------------------------------------------------------------------
// validateAuditBundleManifest (re-validates carried/parsed manifests)
// ---------------------------------------------------------------------------

function validSha256Field(value) {
  return typeof value === 'string' && SHA256_RE.test(value);
}

/**
 * Strictly validate an audit bundle manifest (e.g. a manifest read back from
 * JSON evidence) and return a fresh deep-frozen normalized copy. Recomputes
 * bundleSha256, fileCount, totalBytes and role bindings; any disagreement,
 * malformed field or invalid value rejects fail-closed.
 * @param {unknown} manifest
 */
export function validateAuditBundleManifest(manifest) {
  const errors = [];
  const add = (code, path, message) => pushError(errors, code, path, message);
  if (!isStrictPlainObject(manifest)) {
    add('invalid-prototype', '$', 'manifest must be a plain object; prototype-inherited, Object.create(null), arrays and primitives are rejected');
    return failManifest(errors);
  }
  scanKeys(manifest, '$', AUDIT_BUNDLE_BINDING_MANIFEST_KEYS, add);

  const schemaField = readField(manifest, 'schemaVersion', '$', add);
  const kindField = readField(manifest, 'kind', '$', add);
  const algorithmField = readField(manifest, 'algorithm', '$', add);
  const canonicalField = readField(manifest, 'canonical', '$', add);
  const filesField = readField(manifest, 'files', '$', add);
  const fileCountField = readField(manifest, 'fileCount', '$', add);
  const totalBytesField = readField(manifest, 'totalBytes', '$', add);
  const bundleShaField = readField(manifest, 'bundleSha256', '$', add);
  const runtimePathField = readField(manifest, 'runtimePath', '$', add);
  const compatPathField = readField(manifest, 'compatPath', '$', add);
  const runtimeShaField = readField(manifest, 'runtimeSha256', '$', add);
  const compatShaField = readField(manifest, 'compatSha256', '$', add);

  const checkConstant = (field, expected, key) => {
    if (!field.readable) return;
    if (typeof field.value !== 'string') {
      add('invalid-type', key, `${key} must be a string`);
      return;
    }
    if (field.value !== expected) {
      add('invalid-value', key, `${key} must be ${JSON.stringify(expected)} (got ${JSON.stringify(field.value)})`);
    }
  };
  checkConstant(schemaField, AUDIT_BUNDLE_BINDING_SCHEMA_VERSION, 'schemaVersion');
  checkConstant(kindField, AUDIT_BUNDLE_BINDING_KIND, 'kind');
  checkConstant(algorithmField, AUDIT_BUNDLE_BINDING_ALGORITHM, 'algorithm');
  checkConstant(canonicalField, AUDIT_BUNDLE_BINDING_CANONICAL, 'canonical');

  let files = null;
  let filesOk = false;
  let sumBytes = 0;
  if (filesField.readable) {
    const value = filesField.value;
    if (!Array.isArray(value)) {
      add('invalid-type', 'files', 'files must be an array');
    } else {
      const length = checkArrayShape(value, 'files', add);
      if (length !== null) {
        let ok = true;
        const before = errors.length;
        if (length === 0) {
          add('empty-manifest', 'files', 'files must not be empty');
          ok = false;
        }
        const parsedFiles = [];
        const seen = new Set();
        let prevPath = null;
        for (let i = 0; i < length; i += 1) {
          const p = `files[${i}]`;
          const item = readIndex(value, i, 'files', add);
          if (!item.readable) {
            ok = false;
            continue;
          }
          if (!isStrictPlainObject(item.value)) {
            add('invalid-prototype', p, `${p} must be a plain object`);
            ok = false;
            continue;
          }
          const entry = item.value;
          scanKeys(entry, p, AUDIT_BUNDLE_BINDING_FILE_KEYS, add);
          const pathField = readField(entry, 'path', p, add);
          const bytesField = readField(entry, 'bytes', p, add);
          const shaField = readField(entry, 'sha256', p, add);
          const roleField = readField(entry, 'role', p, add);
          let entryPath = null;
          if (pathField.readable) {
            const issue = pathProblem(pathField.value);
            if (issue) add(issue, `${p}.path`, `${p}.path is not a canonical relative bundle path (got ${describeValue(pathField.value)})`);
            else if (seen.has(pathField.value)) add('duplicate-path', `${p}.path`, `duplicate bundle path ${JSON.stringify(pathField.value)}`);
            else if (prevPath !== null && comparePaths(prevPath, pathField.value) >= 0) {
              add('unsorted-files', `${p}.path`, `files must be sorted ascending by path (${JSON.stringify(pathField.value)} after ${JSON.stringify(prevPath)})`);
            } else {
              entryPath = pathField.value;
              seen.add(entryPath);
              prevPath = entryPath;
            }
          }
          let bytesValue = null;
          if (bytesField.readable) {
            const b = bytesField.value;
            if (typeof b !== 'number' || !Number.isFinite(b) || !Number.isSafeInteger(b)) {
              add('invalid-type', `${p}.bytes`, `${p}.bytes must be a finite safe integer`);
            } else if (b < 1) {
              add('invalid-bytes', `${p}.bytes`, `${p}.bytes must be >= 1`);
            } else {
              bytesValue = b === 0 ? 0 : b;
            }
          }
          let shaValue = null;
          if (shaField.readable) {
            if (typeof shaField.value !== 'string') add('invalid-type', `${p}.sha256`, `${p}.sha256 must be a string`);
            else if (!validSha256Field(shaField.value)) add('invalid-sha256', `${p}.sha256`, `${p}.sha256 must be 64 lowercase hex chars`);
            else shaValue = shaField.value;
          }
          let roleValue = null;
          if (roleField.readable) {
            const r = roleField.value;
            if (r !== 'runtime' && r !== 'compat' && r !== 'bundle') {
              add('invalid-value', `${p}.role`, `${p}.role must be runtime|compat|bundle`);
            } else roleValue = r;
          }
          if (entryPath === null || bytesValue === null || shaValue === null || roleValue === null) {
            ok = false;
            continue;
          }
          parsedFiles.push({ path: entryPath, bytes: bytesValue, sha256: shaValue, role: roleValue });
          const next = sumBytes + bytesValue;
          if (!Number.isSafeInteger(next)) {
            add('totalBytes-overflow', 'totalBytes', 'sum of file bytes exceeds Number.MAX_SAFE_INTEGER');
            ok = false;
          } else sumBytes = next;
        }
        if (errors.length === before) {
          files = parsedFiles;
          filesOk = true;
        }
      }
    }
  }

  if (fileCountField.readable) {
    const v = fileCountField.value;
    if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isSafeInteger(v)) {
      add('invalid-type', 'fileCount', 'fileCount must be a finite safe integer');
    } else if (v < 0) {
      add('invalid-value', 'fileCount', 'fileCount must be >= 0');
    } else if (filesOk && v !== files.length) {
      add('fileCount-mismatch', 'fileCount', `fileCount=${v} != files.length=${files.length}`);
    }
  }
  if (totalBytesField.readable) {
    const v = totalBytesField.value;
    if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isSafeInteger(v)) {
      add('invalid-type', 'totalBytes', 'totalBytes must be a finite safe integer');
    } else if (v < 0) {
      add('invalid-value', 'totalBytes', 'totalBytes must be >= 0');
    } else if (filesOk && v !== sumBytes) {
      add('totalBytes-mismatch', 'totalBytes', `totalBytes=${v} != sum=${sumBytes}`);
    }
  }
  if (bundleShaField.readable) {
    const v = bundleShaField.value;
    if (typeof v !== 'string') add('invalid-type', 'bundleSha256', 'bundleSha256 must be a string');
    else if (!validSha256Field(v)) add('invalid-sha256', 'bundleSha256', 'bundleSha256 must be 64 lowercase hex chars');
    else if (filesOk) {
      const computed = computeBundleSha256(files);
      if (v !== computed) add('bundleSha256-mismatch', 'bundleSha256', `bundleSha256=${v} != recomputed ${computed}`);
    }
  }

  const parseNullablePathField = (field, key) => {
    if (!field.readable) return { ok: false, value: null };
    if (field.value === null) return { ok: true, value: null };
    if (typeof field.value !== 'string') {
      add('invalid-type', key, `${key} must be null or a path string`);
      return { ok: false, value: null };
    }
    const issue = pathProblem(field.value);
    if (issue) {
      add(issue, key, `${key} is not a canonical relative bundle path (got ${describeValue(field.value)})`);
      return { ok: false, value: null };
    }
    return { ok: true, value: field.value };
  };
  const parseNullableShaField = (field, key) => {
    if (!field.readable) return { ok: false, value: null };
    if (field.value === null) return { ok: true, value: null };
    if (typeof field.value !== 'string') {
      add('invalid-type', key, `${key} must be null or a sha256 string`);
      return { ok: false, value: null };
    }
    if (!validSha256Field(field.value)) {
      add('invalid-sha256', key, `${key} must be null or 64 lowercase hex chars`);
      return { ok: false, value: null };
    }
    return { ok: true, value: field.value };
  };

  const runtimePathParsed = parseNullablePathField(runtimePathField, 'runtimePath');
  const compatPathParsed = parseNullablePathField(compatPathField, 'compatPath');
  const runtimeShaParsed = parseNullableShaField(runtimeShaField, 'runtimeSha256');
  const compatShaParsed = parseNullableShaField(compatShaField, 'compatSha256');

  if (filesOk && runtimePathParsed.ok && compatPathParsed.ok && runtimeShaParsed.ok && compatShaParsed.ok) {
    const runtimeFiles = files.filter((f) => f.role === 'runtime');
    const compatFiles = files.filter((f) => f.role === 'compat');
    if (runtimeFiles.length > 1) add('duplicate-role', 'files', 'more than one file carries role runtime');
    if (compatFiles.length > 1) add('duplicate-role', 'files', 'more than one file carries role compat');
    if (runtimeFiles.length === 1) {
      if (runtimePathParsed.value !== runtimeFiles[0].path) {
        add('role-mismatch', 'runtimePath', `runtimePath must be ${JSON.stringify(runtimeFiles[0].path)}`);
      }
      if (runtimeShaParsed.value !== runtimeFiles[0].sha256) {
        add('role-mismatch', 'runtimeSha256', `runtimeSha256 must equal the ${runtimeFiles[0].path} sha256`);
      }
    } else if (runtimeFiles.length === 0) {
      if (runtimePathParsed.value !== null) add('role-mismatch', 'runtimePath', 'runtimePath is set but no file has role runtime');
      if (runtimeShaParsed.value !== null) add('role-mismatch', 'runtimeSha256', 'runtimeSha256 is set but no file has role runtime');
    }
    if (compatFiles.length === 1) {
      if (compatPathParsed.value !== compatFiles[0].path) {
        add('role-mismatch', 'compatPath', `compatPath must be ${JSON.stringify(compatFiles[0].path)}`);
      }
      if (compatShaParsed.value !== compatFiles[0].sha256) {
        add('role-mismatch', 'compatSha256', `compatSha256 must equal the ${compatFiles[0].path} sha256`);
      }
    } else if (compatFiles.length === 0) {
      if (compatPathParsed.value !== null) add('role-mismatch', 'compatPath', 'compatPath is set but no file has role compat');
      if (compatShaParsed.value !== null) add('role-mismatch', 'compatSha256', 'compatSha256 is set but no file has role compat');
    }
    if (runtimePathParsed.value !== null && compatPathParsed.value !== null && runtimePathParsed.value === compatPathParsed.value) {
      add('duplicate-role-path', 'roles', 'runtimePath and compatPath must reference distinct files');
    }
  }

  if (errors.length > 0) return failManifest(errors);

  const normalized = {
    schemaVersion: schemaField.value,
    kind: kindField.value,
    algorithm: algorithmField.value,
    canonical: canonicalField.value,
    files: files.map((file) => ({ path: file.path, bytes: file.bytes, sha256: file.sha256, role: file.role })),
    fileCount: fileCountField.value === 0 ? 0 : fileCountField.value,
    totalBytes: totalBytesField.value === 0 ? 0 : totalBytesField.value,
    bundleSha256: bundleShaField.value,
    runtimePath: runtimePathParsed.value,
    compatPath: compatPathParsed.value,
    runtimeSha256: runtimeShaParsed.value,
    compatSha256: compatShaParsed.value,
  };
  return okManifest(normalized);
}

// ---------------------------------------------------------------------------
// Marker payload, init script source & in-page readback
// ---------------------------------------------------------------------------

function makeMarker(manifest) {
  return {
    schemaVersion: manifest.schemaVersion,
    kind: manifest.kind,
    algorithm: manifest.algorithm,
    bundleSha256: manifest.bundleSha256,
    fileCount: manifest.fileCount,
    totalBytes: manifest.totalBytes,
    runtimeSha256: manifest.runtimeSha256,
    compatSha256: manifest.compatSha256,
    files: manifest.files.map((file) => ({ path: file.path, bytes: file.bytes, sha256: file.sha256 })),
  };
}

function makeInitScript(marker) {
  const json = JSON.stringify(marker)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return `(function(){"use strict";var b=${json};function f(o){if(o&&typeof o==="object"&&!Object.isFrozen(o)){Object.freeze(o);for(var k in o){if(Object.prototype.hasOwnProperty.call(o,k))f(o[k]);}}}try{f(b);}catch(e){}globalThis.${AUDIT_BUNDLE_BINDING_MARKER_GLOBAL}=b;})();`;
}

function manifestSummary(manifest) {
  return {
    schemaVersion: manifest.schemaVersion,
    kind: manifest.kind,
    algorithm: manifest.algorithm,
    bundleSha256: manifest.bundleSha256,
    fileCount: manifest.fileCount,
    totalBytes: manifest.totalBytes,
    runtimeSha256: manifest.runtimeSha256,
    compatSha256: manifest.compatSha256,
    files: manifest.files.map((file) => ({ path: file.path, bytes: file.bytes, sha256: file.sha256 })),
  };
}

/**
 * Build the frozen marker payload that the page should expose on
 * `globalThis.__auditBundleBinding`.
 * @param {unknown} manifest
 */
export function buildAuditBundleMarker(manifest) {
  const checked = validateAuditBundleManifest(manifest);
  if (!checked.ok) return deepFreeze({ ok: false, marker: null, errors: checked.errors, warnings: [] });
  return deepFreeze({ ok: true, marker: makeMarker(checked.manifest), errors: [], warnings: [] });
}

/**
 * Deterministic standalone init-script source assigning the deep-frozen marker
 * to `globalThis.__auditBundleBinding` (no imports, no closures, no timestamps).
 * @param {unknown} manifest
 */
export function buildAuditBundleMarkerInitScript(manifest) {
  const checked = validateAuditBundleManifest(manifest);
  if (!checked.ok) return deepFreeze({ ok: false, source: null, errors: checked.errors, warnings: [] });
  const marker = makeMarker(checked.manifest);
  return deepFreeze({ ok: true, source: makeInitScript(marker), errors: [], warnings: [] });
}

/**
 * Standalone in-page readback function (serializable: no imports/closures).
 * Returns `{ present, error, marker }`; safe to pass to page.evaluate.
 */
export function readAuditBundleMarkerInPage() {
  const g = typeof globalThis !== 'undefined' ? globalThis : {};
  let raw;
  try {
    raw = g.__auditBundleBinding;
  } catch {
    return { present: false, error: 'marker-getter-threw', marker: null };
  }
  if (raw === undefined || raw === null) {
    return { present: false, error: 'marker-missing', marker: null };
  }
  const seen = [];
  const copy = (value, depth) => {
    if (value === null) return null;
    const t = typeof value;
    if (t === 'string' || t === 'boolean' || t === 'number') return value;
    if (t === 'undefined' || t === 'function' || t === 'symbol' || t === 'bigint') return null;
    if (depth > 8) return '[max-depth]';
    for (let i = 0; i < seen.length; i += 1) {
      if (seen[i] === value) return '[circular]';
    }
    seen.push(value);
    try {
      if (Array.isArray(value)) {
        const out = [];
        const length = Math.min(value.length, 4096);
        for (let i = 0; i < length; i += 1) {
          let item;
          try {
            item = value[i];
          } catch {
            out.push('[unreadable]');
            continue;
          }
          out.push(copy(item, depth + 1));
        }
        if (value.length > 4096) out.push('[truncated]');
        return out;
      }
      const out = {};
      let keys;
      try {
        keys = Object.getOwnPropertyNames(value);
      } catch {
        return '[unreadable]';
      }
      const count = Math.min(keys.length, 256);
      for (let i = 0; i < count; i += 1) {
        const key = keys[i];
        let item;
        try {
          item = value[key];
        } catch {
          item = '[unreadable]';
        }
        try {
          Object.defineProperty(out, key, {
            value: copy(item, depth + 1),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        } catch {
          return '[unreadable]';
        }
      }
      if (keys.length > 256) {
        Object.defineProperty(out, '[truncatedKeys]', {
          value: keys.length - 256,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    } catch {
      return '[unreadable]';
    } finally {
      seen.pop();
    }
  };
  let marker;
  try {
    marker = copy(raw, 0);
  } catch {
    return { present: true, error: 'marker-unreadable', marker: null };
  }
  return { present: true, error: null, marker };
}

// ---------------------------------------------------------------------------
// Validate the in-page marker readback against the expected manifest
// ---------------------------------------------------------------------------

function isNegZero(value) {
  return typeof value === 'number' && Object.is(value, -0);
}

function isNonNegativeSafeInt(value) {
  return typeof value === 'number' && !isNegZero(value) && Number.isFinite(value) && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInt(value) {
  return isNonNegativeSafeInt(value) && value >= 1;
}

/**
 * Fail-closed validator for the in-page marker readback. Accepts either the
 * wrapper returned by readAuditBundleMarkerInPage() ({ present, error, marker })
 * or a direct marker object (a JSON-round-tripped `globalThis.__auditBundleBinding`).
 *
 * @param {unknown} readback
 * @param {unknown} manifest expected manifest (validated first)
 * @returns {{ok: boolean, status: string, reason: string|null, problems: string[], expected: object|null, actual: object|null}}
 */
export function validateAuditBundleMarkerReadback(readback, manifest) {
  const checked = validateAuditBundleManifest(manifest);
  if (!checked.ok) {
    const problems = checked.errors.map((e) => `${e.code}:${e.path}`);
    return deepFreeze({
      ok: false,
      status: AUDIT_BUNDLE_BINDING_STATUS.expectedInvalid,
      reason: problems[0] || 'invalid-manifest',
      problems,
      expected: null,
      actual: null,
    });
  }
  const expectedManifest = checked.manifest;
  const expected = manifestSummary(expectedManifest);
  const problems = [];
  let problemCount = 0;
  const add = (code, path, _message) => {
    problemCount += 1;
    problems.push(`${code}:${path}`);
  };

  let missingReason = null;
  let markerCandidate = null;
  let markerBase = 'readback';
  let markerShouldParse = false;

  if (readback === null || readback === undefined) {
    missingReason = 'marker-missing';
  } else if (!isStrictPlainObject(readback)) {
    add('invalid-prototype', 'readback', 'readback must be a plain object');
  } else {
    const hasSchema = hasOwn(readback, 'schemaVersion');
    const wrapperish = !hasSchema
      && (hasOwn(readback, 'present') || hasOwn(readback, 'error') || hasOwn(readback, 'marker'));
    if (wrapperish) {
      scanKeys(readback, 'readback', AUDIT_BUNDLE_BINDING_MARKER_WRAPPER_KEYS, add);
      const presentField = readField(readback, 'present', 'readback', add);
      const errorField = readField(readback, 'error', 'readback', add);
      const markerField = readField(readback, 'marker', 'readback', add);
      let wrapperOk = true;
      if (presentField.readable) {
        if (typeof presentField.value !== 'boolean') {
          add('invalid-type', 'readback.present', 'present must be a boolean');
          wrapperOk = false;
        }
      } else wrapperOk = false;
      if (errorField.readable) {
        if (!(errorField.value === null || (typeof errorField.value === 'string' && errorField.value.length > 0))) {
          add('invalid-type', 'readback.error', 'error must be null or a non-empty string');
          wrapperOk = false;
        }
      } else wrapperOk = false;
      if (!wrapperOk) {
        // structural failure already recorded; nothing else to parse
      } else if (presentField.value === false) {
        if (!markerField.readable || markerField.value !== null) {
          add('invalid-value', 'readback.marker', 'present=false requires marker=null');
        } else if (errorField.value !== null && !/^marker-/.test(errorField.value)) {
          add('invalid-value', 'readback.error', 'present=false requires a marker-* diagnostic in error');
        } else {
          missingReason = typeof errorField.value === 'string' && errorField.value ? errorField.value : 'marker-missing';
        }
      } else if (errorField.value !== null) {
        add('invalid-value', 'readback.error', 'present=true requires error=null');
      } else if (!markerField.readable) {
        // unreadable marker field already recorded
      } else {
        markerCandidate = markerField.value;
        markerBase = 'readback.marker';
        markerShouldParse = true;
      }
    } else {
      markerCandidate = readback;
      markerBase = 'readback';
      markerShouldParse = true;
    }
  }

  let parsed = null;
  if (markerShouldParse) {
    if (!isStrictPlainObject(markerCandidate)) {
      add('invalid-prototype', markerBase, `${markerBase} must be a plain object`);
    } else {
      const raw = markerCandidate;
      scanKeys(raw, markerBase, AUDIT_BUNDLE_BINDING_MARKER_KEYS, add);
      const readChecked = (key, check) => {
        const field = readField(raw, key, markerBase, add);
        if (!field.readable) return { ok: false, value: null };
        const result = check(field.value);
        if (!result.ok) {
          add(result.code, `${markerBase}.${key}`, result.message);
          return { ok: false, value: null };
        }
        return result;
      };
      const asString = (v) => (typeof v === 'string'
        ? { ok: true, value: v }
        : { ok: false, code: 'invalid-type', message: 'must be a string' });
      const asSha = (v) => {
        if (typeof v !== 'string') return { ok: false, code: 'invalid-type', message: 'must be a string' };
        if (!validSha256Field(v)) return { ok: false, code: 'invalid-sha256', message: 'must be 64 lowercase hex chars' };
        return { ok: true, value: v };
      };
      const asNullableSha = (v) => {
        if (v === null) return { ok: true, value: null };
        return asSha(v);
      };
      const asNonNegativeInt = (v) => {
        if (typeof v !== 'number') return { ok: false, code: 'invalid-type', message: 'must be a number' };
        if (!isNonNegativeSafeInt(v)) return { ok: false, code: 'invalid-type', message: 'must be a finite non-negative safe integer (NaN/float/negative rejected)' };
        return { ok: true, value: v === 0 ? 0 : v };
      };
      const asPositiveInt = (v) => {
        if (typeof v !== 'number') return { ok: false, code: 'invalid-type', message: 'must be a number' };
        if (!isPositiveSafeInt(v)) return { ok: false, code: 'invalid-type', message: 'must be a finite positive safe integer >= 1' };
        return { ok: true, value: v };
      };

      const schemaF = readChecked('schemaVersion', asString);
      const kindF = readChecked('kind', asString);
      const algorithmF = readChecked('algorithm', asString);
      const bundleF = readChecked('bundleSha256', asSha);
      const fileCountF = readChecked('fileCount', asNonNegativeInt);
      const totalBytesF = readChecked('totalBytes', asNonNegativeInt);
      const runtimeF = readChecked('runtimeSha256', asNullableSha);
      const compatF = readChecked('compatSha256', asNullableSha);

      const filesField = readField(raw, 'files', markerBase, add);
      let filesF = { ok: false, value: null };
      if (filesField.readable) {
        if (!Array.isArray(filesField.value)) {
          add('invalid-type', `${markerBase}.files`, 'files must be an array');
        } else {
          const filesArr = filesField.value;
          const length = checkArrayShape(filesArr, `${markerBase}.files`, add);
          if (length !== null) {
            let filesOk = true;
            if (length === 0) {
              add('invalid-value', `${markerBase}.files`, 'files must not be empty');
              filesOk = false;
            }
            const entries = [];
            const seenPaths = new Set();
            let prevPath = null;
            for (let i = 0; i < length; i += 1) {
              const p = `${markerBase}.files[${i}]`;
              const item = readIndex(filesArr, i, `${markerBase}.files`, add);
              if (!item.readable) {
                filesOk = false;
                continue;
              }
              if (!isStrictPlainObject(item.value)) {
                add('invalid-prototype', p, `${p} must be a plain object`);
                filesOk = false;
                continue;
              }
              const entry = item.value;
              scanKeys(entry, p, AUDIT_BUNDLE_BINDING_MARKER_FILE_KEYS, add);
              const pathF = readField(entry, 'path', p, add);
              const bytesF = readField(entry, 'bytes', p, add);
              const shaF = readField(entry, 'sha256', p, add);
              let entryPath = null;
              if (pathF.readable) {
                const issue = pathProblem(pathF.value);
                if (issue) add(issue, `${p}.path`, `${p}.path is not a canonical relative bundle path (got ${describeValue(pathF.value)})`);
                else if (seenPaths.has(pathF.value)) add('duplicate-path', `${p}.path`, `duplicate bundle path ${JSON.stringify(pathF.value)}`);
                else if (prevPath !== null && comparePaths(prevPath, pathF.value) >= 0) {
                  add('unsorted-files', `${p}.path`, `marker files must be sorted ascending by path (${JSON.stringify(pathF.value)} after ${JSON.stringify(prevPath)})`);
                } else {
                  entryPath = pathF.value;
                  seenPaths.add(entryPath);
                  prevPath = entryPath;
                }
              }
              let bytesValue = null;
              if (bytesF.readable) {
                const r = asPositiveInt(bytesF.value);
                if (!r.ok) add(r.code, `${p}.bytes`, r.message);
                else bytesValue = r.value;
              }
              let shaValue = null;
              if (shaF.readable) {
                const r = asSha(shaF.value);
                if (!r.ok) add(r.code, `${p}.sha256`, r.message);
                else shaValue = r.value;
              }
              if (entryPath === null || bytesValue === null || shaValue === null) {
                filesOk = false;
                continue;
              }
              entries.push({ path: entryPath, bytes: bytesValue, sha256: shaValue });
            }
            if (filesOk) filesF = { ok: true, value: entries };
          }
        }
      }
      if (problemCount === 0) {
        parsed = {
          schemaVersion: schemaF.value,
          kind: kindF.value,
          algorithm: algorithmF.value,
          bundleSha256: bundleF.value,
          fileCount: fileCountF.value,
          totalBytes: totalBytesF.value,
          runtimeSha256: runtimeF.value,
          compatSha256: compatF.value,
          files: filesF.value,
        };
      }
    }
  }

  let status;
  const finalProblems = [];
  if (problemCount > 0) {
    status = AUDIT_BUNDLE_BINDING_STATUS.invalid;
    finalProblems.push(...problems);
  } else if (missingReason !== null) {
    status = AUDIT_BUNDLE_BINDING_STATUS.missing;
    finalProblems.push(missingReason);
  } else if (parsed === null) {
    status = AUDIT_BUNDLE_BINDING_STATUS.invalid;
    finalProblems.push('invalid-marker:readback');
  } else {
    const mismatches = [];
    if (parsed.schemaVersion !== expectedManifest.schemaVersion) mismatches.push('schemaVersion-mismatch');
    if (parsed.kind !== expectedManifest.kind) mismatches.push('kind-mismatch');
    if (parsed.algorithm !== expectedManifest.algorithm) mismatches.push('algorithm-mismatch');
    if (parsed.bundleSha256 !== expectedManifest.bundleSha256) mismatches.push('bundleSha256-mismatch');
    if (parsed.fileCount !== expectedManifest.fileCount) mismatches.push('fileCount-mismatch');
    if (parsed.totalBytes !== expectedManifest.totalBytes) mismatches.push('totalBytes-mismatch');
    if (parsed.runtimeSha256 !== expectedManifest.runtimeSha256) mismatches.push('runtimeSha256-mismatch');
    if (parsed.compatSha256 !== expectedManifest.compatSha256) mismatches.push('compatSha256-mismatch');
    if (parsed.files.length !== expectedManifest.files.length) {
      mismatches.push('files-length-mismatch');
      mismatches.push('files-mismatch');
    } else {
      let fileDiffs = 0;
      for (let i = 0; i < parsed.files.length; i += 1) {
        const actualFile = parsed.files[i];
        const expectedFile = expectedManifest.files[i];
        if (actualFile.path !== expectedFile.path) {
          mismatches.push(`files[${i}].path-mismatch`);
          fileDiffs += 1;
        }
        if (actualFile.bytes !== expectedFile.bytes) {
          mismatches.push(`files[${i}].bytes-mismatch`);
          fileDiffs += 1;
        }
        if (actualFile.sha256 !== expectedFile.sha256) {
          mismatches.push(`files[${i}].sha256-mismatch`);
          fileDiffs += 1;
        }
        if (fileDiffs >= 16) {
          mismatches.push('files-mismatch-truncated');
          break;
        }
      }
      if (fileDiffs > 0 && !mismatches.includes('files-mismatch')) mismatches.push('files-mismatch');
    }
    if (mismatches.length > 0) {
      status = AUDIT_BUNDLE_BINDING_STATUS.mismatch;
      finalProblems.push(...mismatches);
    } else {
      status = AUDIT_BUNDLE_BINDING_STATUS.ok;
    }
  }

  const actual = status === AUDIT_BUNDLE_BINDING_STATUS.ok || status === AUDIT_BUNDLE_BINDING_STATUS.mismatch
    ? {
      schemaVersion: parsed.schemaVersion,
      kind: parsed.kind,
      algorithm: parsed.algorithm,
      bundleSha256: parsed.bundleSha256,
      fileCount: parsed.fileCount,
      totalBytes: parsed.totalBytes,
      runtimeSha256: parsed.runtimeSha256,
      compatSha256: parsed.compatSha256,
      files: parsed.files.map((file) => ({ path: file.path, bytes: file.bytes, sha256: file.sha256 })),
    }
    : null;

  const ok = status === AUDIT_BUNDLE_BINDING_STATUS.ok;
  return deepFreeze({
    ok,
    status,
    reason: ok ? null : (finalProblems[0] || status),
    problems: finalProblems,
    expected,
    actual,
  });
}

// ---------------------------------------------------------------------------
// Formal evidence composition
// ---------------------------------------------------------------------------

function makeEnvBundles(manifest) {
  if (manifest.runtimeSha256 === null || manifest.compatSha256 === null) return null;
  return { runtimeSha256: manifest.runtimeSha256, compatSha256: manifest.compatSha256 };
}

function evidenceEntryText(manifest, status) {
  const runtime = manifest.runtimeSha256 === null ? 'null' : manifest.runtimeSha256;
  const compat = manifest.compatSha256 === null ? 'null' : manifest.compatSha256;
  return `audit-bundle-binding: schema=${manifest.schemaVersion} bundleSha256=${manifest.bundleSha256} fileCount=${manifest.fileCount} totalBytes=${manifest.totalBytes} runtimeSha256=${runtime} compatSha256=${compat} markerGlobal=${AUDIT_BUNDLE_BINDING_MARKER_GLOBAL} markerReadback=${status}`;
}

function makeEvidenceLayers(manifest, readbackSummary) {
  const status = readbackSummary && typeof readbackSummary.status === 'string' ? readbackSummary.status : AUDIT_BUNDLE_BINDING_STATUS.pending;
  const measured = [evidenceEntryText(manifest, status)];
  const unverified = status === AUDIT_BUNDLE_BINDING_STATUS.ok
    ? []
    : [`audit bundle in-page marker readback not verified (status=${status}${readbackSummary && readbackSummary.reason ? `; reason=${readbackSummary.reason}` : ''})`];
  if ([...M2_FORMAL_EVIDENCE_LAYER_KEYS].join(',') !== 'measured,estimatedOrInference,unverified') {
    throw new Error('audit-bundle-binding: formal evidence layer keys changed');
  }
  return { measured, estimatedOrInference: [], unverified };
}

function makeBindingEvidenceNode(manifest, readbackSummary) {
  return {
    schemaVersion: manifest.schemaVersion,
    kind: manifest.kind,
    algorithm: manifest.algorithm,
    canonical: manifest.canonical,
    bundleSha256: manifest.bundleSha256,
    fileCount: manifest.fileCount,
    totalBytes: manifest.totalBytes,
    runtimePath: manifest.runtimePath,
    compatPath: manifest.compatPath,
    runtimeSha256: manifest.runtimeSha256,
    compatSha256: manifest.compatSha256,
    markerGlobal: AUDIT_BUNDLE_BINDING_MARKER_GLOBAL,
    files: manifest.files.map((file) => ({ path: file.path, bytes: file.bytes, sha256: file.sha256, role: file.role })),
    markerReadback: {
      ok: readbackSummary.ok === true,
      status: readbackSummary.status,
      reason: readbackSummary.reason === undefined ? null : readbackSummary.reason,
      problems: readbackSummary.problems.slice(),
    },
  };
}

/**
 * High-level build: fingerprint manifest + marker payload + deterministic init
 * script source + formal evidence template. Returns `{ ok, binding, errors,
 * warnings }`; `binding` is a deep-frozen copy. The evidenceLayers template
 * marks the in-page marker readback as pending until composeAuditBundleEvidence
 * observes a verified readback.
 * @param {unknown} input
 */
export function buildAuditBundleBinding(input) {
  const built = buildAuditBundleManifest(input);
  if (!built.ok) return deepFreeze({ ok: false, binding: null, errors: built.errors, warnings: built.warnings });
  const manifest = built.manifest;
  const marker = makeMarker(manifest);
  const pendingSummary = {
    ok: false,
    status: AUDIT_BUNDLE_BINDING_STATUS.pending,
    reason: 'in-page marker readback not observed',
    problems: [],
  };
  const evidenceLayers = makeEvidenceLayers(manifest, pendingSummary);
  const binding = {
    schemaVersion: AUDIT_BUNDLE_BINDING_SCHEMA_VERSION,
    kind: AUDIT_BUNDLE_BINDING_KIND,
    algorithm: AUDIT_BUNDLE_BINDING_ALGORITHM,
    canonical: AUDIT_BUNDLE_BINDING_CANONICAL,
    markerGlobal: AUDIT_BUNDLE_BINDING_MARKER_GLOBAL,
    manifest,
    marker,
    markerInitScript: makeInitScript(marker),
    envBundles: makeEnvBundles(manifest),
    bundleBinding: makeBindingEvidenceNode(manifest, pendingSummary),
    evidenceLayers,
    evidenceEntry: evidenceLayers.measured[0],
  };
  return deepFreeze({ ok: true, binding, errors: [], warnings: [] });
}

/**
 * Validate an in-page readback against the manifest and return the frozen
 * formal evidence object (bundleBinding node + envBundles + evidenceLayers).
 * Accepts a manifest or a binding object returned by buildAuditBundleBinding.
 * @param {unknown} target
 * @param {unknown} readback
 */
export function composeAuditBundleEvidence(target, readback) {
  let manifestCandidate = target;
  if (isStrictPlainObject(target)) {
    const hasManifestKey = hasOwn(target, 'manifest');
    const hasFilesKey = hasOwn(target, 'files');
    if (hasManifestKey && !hasFilesKey) {
      const value = safeGet(target, 'manifest');
      if (value === READ_FAILED) {
        return deepFreeze({
          ok: false,
          status: AUDIT_BUNDLE_BINDING_STATUS.expectedInvalid,
          reason: 'getter-threw:manifest',
          problems: ['getter-threw:manifest'],
          bundleBinding: null,
          envBundles: null,
          evidenceLayers: null,
          errors: [],
          warnings: [],
        });
      }
      manifestCandidate = value;
    }
  }
  const checked = validateAuditBundleManifest(manifestCandidate);
  if (!checked.ok) {
    const problems = checked.errors.map((e) => `${e.code}:${e.path}`);
    return deepFreeze({
      ok: false,
      status: AUDIT_BUNDLE_BINDING_STATUS.expectedInvalid,
      reason: problems[0] || 'invalid-manifest',
      problems,
      bundleBinding: null,
      envBundles: null,
      evidenceLayers: null,
      errors: checked.errors,
      warnings: [],
    });
  }
  const manifest = checked.manifest;
  const verdict = validateAuditBundleMarkerReadback(readback, manifest);
  const summary = {
    ok: verdict.ok,
    status: verdict.status,
    reason: verdict.reason,
    problems: verdict.problems.slice(),
  };
  const bundleBinding = makeBindingEvidenceNode(manifest, summary);
  const envBundles = makeEnvBundles(manifest);
  const evidenceLayers = makeEvidenceLayers(manifest, summary);
  return deepFreeze({
    ok: verdict.ok,
    status: verdict.status,
    reason: verdict.reason,
    problems: verdict.problems,
    bundleBinding,
    envBundles,
    evidenceLayers,
    errors: [],
    warnings: [],
  });
}
