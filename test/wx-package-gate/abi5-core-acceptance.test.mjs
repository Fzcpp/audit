// M418/M442/M485/M518: wx package gate accepts the committed core ABI v5
// artifact (dist-v5: 291 exports = 286 namespace functions + 2 core ABI +
// memory + 2 linker globals, caps known+required 0x7ffffffe) through the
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

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST_V4 = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v4', 'audit_core.wasm');
const DIST_V5 = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');
const DIST_V3 = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v3', 'audit_core.wasm');

test('M418/M442/M485/M518/M531/M545 package-gate final-form profile is ABI 5 only (291 exports / 289 required / 0x7ffffffe)', () => {
  assert.equal(AUDIT_CORE_FINAL_FORM_ABI_VERSION, 5);
  assert.equal(AUDIT_CORE_FINAL_FORM_ABI_VERSION_V5, 5);
  assert.equal(AUDIT_CORE_FINAL_FORM_CAPABILITY_MASK, 0x7ffffffe);
  assert.equal(AUDIT_CORE_FINAL_FORM_CAPABILITY_MASK_V5, 0x7ffffffe);
  assert.equal(AUDIT_CORE_FINAL_FORM_REQUIRED_CAPABILITIES_V5, 0x7ffffffe);
  assert.deepEqual(Object.keys(AUDIT_WASM_FINAL_FORM_CORE_PROFILES), ['5']);
  assert.equal(AUDIT_WASM_FINAL_FORM_CORE_PROFILES[5].requiredNames.length, 289);
  assert.equal(AUDIT_WASM_FINAL_FORM_CORE_PROFILES[5].allowedExports.length, 291);
  assert.equal(AUDIT_WASM_FINAL_FORM_CORE_PROFILES[5].abiVersion, 5);
  assert.equal(AUDIT_WASM_FINAL_FORM_CORE_PROFILES[5].capabilities, 0x7ffffffe);
  // Top-level pin is the ABI v5 surface.
  assert.equal(AUDIT_WASM_FINAL_FORM.core.allowedExports.length, 291);
});

test('M418/M442/M485/M518 package-gate accepts the committed dist-v5 core, rejects dist-v4 and dist-v3', () => {
  const expectation = resolveWasmFinalFormExpectation('core');
  const v5 = validateWasmModuleFinalForm(fs.readFileSync(DIST_V5), expectation);
  assert.equal(v5.pass, true, v5.message);
  assert.equal(v5.exportCount, 291);
  const v4 = validateWasmModuleFinalForm(fs.readFileSync(DIST_V4), expectation);
  assert.equal(v4.pass, false);
  assert.equal(v4.code, 'AUDIT_WASM_FINAL_FORM_ABI_VERSION_MISMATCH');
  const v3 = validateWasmModuleFinalForm(fs.readFileSync(DIST_V3), expectation);
  assert.equal(v3.pass, false);
  assert.equal(v3.code, 'AUDIT_WASM_FINAL_FORM_ABI_VERSION_MISMATCH');

  // The br twin of dist-v5 passes through the same final-form surface.
  const expectationBr = resolveWasmFinalFormExpectation('core-br');
  const v5Br = validateWasmModuleFinalForm(fs.readFileSync(DIST_V5), expectationBr);
  assert.equal(v5Br.pass, true, v5Br.message);
});
