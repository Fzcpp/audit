// M733: ABI 5-only pin for crates/audit-core/scripts/verify-wasm.mjs.
// ADR-033 zero-baggage: the retired ABI 1-4 profile tables (EXPECTED_ABI_VERSION=1,
// KNOWN_CAPABILITIES=0x7e, *_V2/*_V3/*_V4 export surfaces, ABI_PROFILES 1-4)
// are physically deleted from the script; ABI 5 is the only resolvable profile.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as verifyWasm from '../../crates/audit-core/scripts/verify-wasm.mjs';
import * as verifyModule from '../../crates/audit-core/scripts/verify-wasm.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const VERIFY_CLI = path.join(AUDIT_DIR, 'crates', 'audit-core', 'scripts', 'verify-wasm.mjs');
const CORE_V5_DIST = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist', 'audit_core.wasm');
const RETIRED_MESSAGE = /ABI v1\.\.v4 unified core artifacts are retired/;

const RETIRED_EXPORT_NAMES = Object.freeze([
  'EXPECTED_ABI_VERSION',
  'KNOWN_CAPABILITIES',
  'EXPECTED_CAPABILITIES',
  'EXPECTED_ABI_VERSION_V2',
  'KNOWN_CAPABILITIES_V2',
  'EXPECTED_CAPABILITIES_V2',
  'LAYOUT_FUNCTION_EXPORTS_V2',
  'RENDER_FUNCTION_EXPORTS_V2',
  'EXPECTED_FUNCTION_EXPORTS_V2',
  'EXPECTED_ABI_VERSION_V3',
  'KNOWN_CAPABILITIES_V3',
  'EXPECTED_CAPABILITIES_V3',
  'LAYOUT_FUNCTION_EXPORTS_V3',
  'STYLE_FUNCTION_EXPORTS_V3',
  'RENDER_FUNCTION_EXPORTS_V3',
  'EXPECTED_FUNCTION_EXPORTS_V3',
  'EXPECTED_FUNCTION_EXPORTS_V3_WITH_CONTENT',
  'STYLE_CONTENT_INFO_FUNCTION_EXPORTS',
  'EXPECTED_ABI_VERSION_V4',
  'KNOWN_CAPABILITIES_V4',
  'EXPECTED_CAPABILITIES_V4',
  'RENDER_FUNCTION_EXPORTS_V4',
  'STYLE_FUNCTION_EXPORTS_V4',
  'EXPECTED_FUNCTION_EXPORTS_V4',
  'EXPECTED_FUNCTION_EXPORTS',
  'CORE_FUNCTION_EXPORTS',
  'ARENA_FUNCTION_EXPORTS',
  'LAYOUT_FUNCTION_EXPORTS',
  'STYLE_FUNCTION_EXPORTS',
  'RENDER_FUNCTION_EXPORTS',
  'FONT_FUNCTION_EXPORTS',
  'HIT_FUNCTION_EXPORTS',
  'SVG_FUNCTION_EXPORTS',
  'ANIM_FUNCTION_EXPORTS',
  'CAP_LAYOUT',
  'CAP_STYLE',
  'CAP_RENDER_PLAN',
  'CAP_FONT',
  'CAP_SHARED_MEMORY',
  'CAP_ZERO_COPY_ARENA',
]);

test('M733 verify-wasm: retired ABI 1-4 export tables/constants are physically absent', () => {
  for (const name of RETIRED_EXPORT_NAMES) {
    assert.equal(Object.hasOwn(verifyModule, name), false, `${name} must not be exported`);
  }

  const source = fs.readFileSync(VERIFY_CLI, 'utf8').replace(/\r\n?/g, '\n');
  for (const token of [
    /\bEXPECTED_ABI_VERSION\b/,
    /\bKNOWN_CAPABILITIES\b/,
    /\bEXPECTED_CAPABILITIES\b/,
    /_V2\b/,
    /_V3\b/,
    /_V4\b/,
    /\b0x7e\b/,
    /\b0xffe\b/,
    /\b0x1ffe\b/,
    /\b0x7ffe\b/,
    /\bCAP_LAYOUT\b/,
    /\bCAP_STYLE\b/,
    /\bCAP_RENDER_PLAN\b/,
    /\bCAP_FONT\b/,
    /\bCAP_SHARED_MEMORY\b/,
    /\bCAP_ZERO_COPY_ARENA\b/,
  ]) {
    assert.equal(token.test(source), false, `retired ABI 1-4 token ${token} must be deleted from verify-wasm.mjs`);
  }
  assert.equal(source.endsWith('\n'), true);
  assert.equal(source.includes('\r'), false, 'verify-wasm.mjs must stay LF');
});

test('M733 verify-wasm: ABI_PROFILES/resolveAbiProfile are ABI 5-only and reject 1..4', () => {
  assert.deepEqual(Object.keys(verifyModule.ABI_PROFILES), ['5']);
  const profile = verifyModule.ABI_PROFILES[5];
  assert.equal(profile.abi, 5);
  assert.equal(profile.abiVersion, 5);
  assert.equal(profile.capabilities, 0x7ffffffe);
  assert.equal(profile.knownCapabilities, 0x7ffffffe);
  assert.equal(profile.functionCount, 324);
  assert.equal(profile.exportCount, 325);
  assert.equal(profile.functionExports.length, 324);
  assert.equal(Object.hasOwn(profile, 'optionalFunctionExports'), false);

  assert.equal(verifyModule.EXPECTED_ABI_VERSION_V5, 5);
  assert.equal(verifyModule.KNOWN_CAPABILITIES_V5, 0x7ffffffe);
  assert.equal(verifyModule.EXPECTED_FUNCTION_EXPORTS_V5.length, 324);
  assert.deepEqual([...verifyModule.REQUIRED_LINKER_EXPORTS], ['memory']);
  assert.equal(verifyModule.EXPECTED_FUNCTION_EXPORTS_V5.length + verifyModule.REQUIRED_LINKER_EXPORTS.length, 325);

  assert.equal(verifyModule.resolveAbiProfile(5), profile);
  assert.equal(verifyModule.resolveAbiProfile(undefined), profile);
  assert.equal(verifyModule.resolveAbiProfile(null), profile);
  for (const retired of [1, 2, 3, 4, 6, '5', '1']) {
    assert.throws(() => verifyModule.resolveAbiProfile(retired), (error) => (
      error instanceof Error && /unsupported core ABI profile/.test(error.message)
        && /expected 5/.test(error.message) && RETIRED_MESSAGE.test(error.message)
    ), `resolveAbiProfile(${JSON.stringify(retired)}) must fail closed`);
  }

  assert.equal(verifyWasm.parseVerifyArgs([]).abi, 5);
  assert.equal(verifyWasm.parseVerifyArgs(['--abi', '5']).abi, 5);
  assert.equal(verifyWasm.parseVerifyArgs([]).input, verifyWasm.DEFAULT_DIST);
  assert.equal(verifyWasm.DEFAULT_DIST, CORE_V5_DIST);
  for (const retired of ['1', '2', '3', '4', '6']) {
    assert.throws(() => verifyWasm.parseVerifyArgs(['--abi', retired]), /--abi/);
  }
});

test('M733 verify-wasm: ABI 5 dist verifies; verifyCoreWasm and CLI reject ABI 1..4', () => {
  const bytes = fs.readFileSync(CORE_V5_DIST);
  const verified = verifyModule.verifyCoreWasm(bytes, { abi: 5 });
  assert.equal(verified.abi, 5);
  assert.equal(verified.abiVersion, 5);
  assert.equal(verified.capabilities, 0x7ffffffe);
  assert.equal(verified.exportCount, 325);
  assert.equal(verified.functionCount, 324);
  assert.equal(Object.hasOwn(verified, 'optionalFunctionExports'), false);

  for (const retired of [1, 2, 3, 4]) {
    assert.throws(() => verifyModule.verifyCoreWasm(bytes, { abi: retired }), RETIRED_MESSAGE);
  }

  const ok = spawnSync(process.execPath, [VERIFY_CLI, CORE_V5_DIST, '--abi', '5'], {
    cwd: AUDIT_DIR,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60000,
  });
  assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
  assert.equal(JSON.parse(ok.stdout).abi, 5);

  for (const retired of ['1', '2', '3', '4']) {
    const rejected = spawnSync(process.execPath, [VERIFY_CLI, CORE_V5_DIST, '--abi', retired], {
      cwd: AUDIT_DIR,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: 60000,
    });
    assert.equal(rejected.status, 1, `--abi ${retired} must exit 1: ${rejected.stdout}${rejected.stderr}`);
    assert.match(rejected.stderr, RETIRED_MESSAGE);
  }
});
