// M418/M442/M485/M518: wx package gate accepts the committed core ABI v5
// artifact (dist-v5: 322 exports = 319 namespace functions + 2 core ABI +
// memory, 0 linker globals, caps known+required 0x7ffffffe) through the
// probe-selected ABI 5-only final-form profile.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_CORE_FINAL_FORM_ABI_VERSION,
  AUDIT_CORE_FINAL_FORM_ABI_VERSION_V5,
  AUDIT_CORE_FINAL_FORM_CAPABILITY_MASK,
  AUDIT_CORE_FINAL_FORM_CAPABILITY_MASK_V5,
  AUDIT_CORE_FINAL_FORM_REQUIRED_CAPABILITIES_V5,
  AUDIT_WASM_FINAL_FORM,
  AUDIT_WASM_FINAL_FORM_CORE_PROFILES,
  resolveWasmFinalFormExpectation,
  validateWasmModuleFinalForm,
} from '../../tools/wx-package-gate/package-gate.mjs';
import { buildWasm, customSection, signedConstReturnBody } from '../air-core-gate/fixtures.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST_V5 = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');

function syntheticCoreBytes(abiVersion, capabilities = 0x7ffffffe) {
  const profile = AUDIT_WASM_FINAL_FORM_CORE_PROFILES[5];
  const exports = [
    ...profile.requiredNames.filter((n) => !n.startsWith('__')).map((name) => ({
      name,
      kind: name === 'memory' ? 'memory' : 'function',
    })),
    { name: '__data_end', kind: 'global' },
    { name: '__heap_base', kind: 'global' },
  ];
  const funcs = exports.filter((e) => e.kind === 'function');
  return buildWasm({
    exports,
    globals: 2,
    valueReturningExports: ['air_core_abi_version', 'air_core_capabilities'],
    functionBodies: funcs.map((e) => {
      if (e.name === 'air_core_abi_version') return signedConstReturnBody(abiVersion);
      if (e.name === 'air_core_capabilities') return signedConstReturnBody(capabilities);
      return [0x0b];
    }),
    extraSections: [customSection('synthetic-pad', Buffer.alloc(60000, 0x61))],
  });
}

test('M418/M442/M485/M518/M531/M545 package-gate final-form profile is ABI 5 only (322 exports / 322 required / 0x7ffffffe)', () => {
  assert.equal(AUDIT_CORE_FINAL_FORM_ABI_VERSION, 5);
  assert.equal(AUDIT_CORE_FINAL_FORM_ABI_VERSION_V5, 5);
  assert.equal(AUDIT_CORE_FINAL_FORM_CAPABILITY_MASK, 0x7ffffffe);
  assert.equal(AUDIT_CORE_FINAL_FORM_CAPABILITY_MASK_V5, 0x7ffffffe);
  assert.equal(AUDIT_CORE_FINAL_FORM_REQUIRED_CAPABILITIES_V5, 0x7ffffffe);
  assert.deepEqual(Object.keys(AUDIT_WASM_FINAL_FORM_CORE_PROFILES), ['5']);
  assert.equal(AUDIT_WASM_FINAL_FORM_CORE_PROFILES[5].requiredNames.length, 322);
  assert.equal(AUDIT_WASM_FINAL_FORM_CORE_PROFILES[5].allowedExports.length, 322);
  assert.equal(AUDIT_WASM_FINAL_FORM_CORE_PROFILES[5].abiVersion, 5);
  assert.equal(AUDIT_WASM_FINAL_FORM_CORE_PROFILES[5].capabilities, 0x7ffffffe);
  // Top-level pin is the ABI v5 surface.
  assert.equal(AUDIT_WASM_FINAL_FORM.core.allowedExports.length, 322);
});

test('M418/M442/M485/M518 package-gate accepts the committed dist-v5 core, rejects ABI 4 and ABI 3 cores (synthetic)', () => {
  const expectation = resolveWasmFinalFormExpectation('core');
  const distEntries = WebAssembly.Module.exports(new WebAssembly.Module(fs.readFileSync(DIST_V5)));
  assert.equal(distEntries.length, 322, 'committed dist-v5 exports 322 names');
  assert.equal(distEntries.filter((e) => e.kind === 'function').length, 321, 'committed dist-v5 exports 321 functions');
  assert.equal(distEntries.filter((e) => e.kind === 'memory').length, 1, 'committed dist-v5 exports exactly one memory');
  assert.equal(distEntries.filter((e) => e.kind === 'global').length, 0, 'committed dist-v5 exports 0 linker globals');
  const v5 = validateWasmModuleFinalForm(fs.readFileSync(DIST_V5), expectation);
  assert.equal(v5.pass, true, v5.message);
  assert.equal(v5.exportCount, 322);
  const v4 = validateWasmModuleFinalForm(syntheticCoreBytes(4, 0x7ffe), expectation);
  assert.equal(v4.pass, false);
  assert.equal(v4.code, 'AUDIT_WASM_FINAL_FORM_ABI_VERSION_MISMATCH');
  const v3 = validateWasmModuleFinalForm(syntheticCoreBytes(3, 0x1ffe), expectation);
  assert.equal(v3.pass, false);
  assert.equal(v3.code, 'AUDIT_WASM_FINAL_FORM_ABI_VERSION_MISMATCH');

  // The br twin of dist-v5 passes through the same final-form surface.
  const expectationBr = resolveWasmFinalFormExpectation('core-br');
  const v5Br = validateWasmModuleFinalForm(fs.readFileSync(DIST_V5), expectationBr);
  assert.equal(v5Br.pass, true, v5Br.message);
});
