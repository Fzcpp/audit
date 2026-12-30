// M418/M442: wx package gate accepts the committed core ABI v5 artifact (dist-v5:
// 242 exports = 237 namespace functions + 2 core ABI + memory + 2 linker
// globals, caps known+required 0x3fffffe) through the probe-selected ABI 4/5
// final-form profiles, while the default pinned artifact stays dist-v4.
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

test('M418/M442 package-gate final-form profiles cover ABI 4 (default) and ABI 5', () => {
  assert.equal(AUDIT_CORE_FINAL_FORM_ABI_VERSION, 4);
  assert.equal(AUDIT_CORE_FINAL_FORM_ABI_VERSION_V5, 5);
  assert.equal(AUDIT_CORE_FINAL_FORM_CAPABILITY_MASK, 0x7ffe);
  assert.equal(AUDIT_CORE_FINAL_FORM_CAPABILITY_MASK_V5, 0x3fffffe);
  assert.equal(AUDIT_CORE_FINAL_FORM_REQUIRED_CAPABILITIES_V5, 0x3fffffe);
  assert.deepEqual(Object.keys(AUDIT_WASM_FINAL_FORM_CORE_PROFILES), ['4', '5']);
  assert.equal(AUDIT_WASM_FINAL_FORM_CORE_PROFILES[4].requiredNames.length, 194);
  assert.equal(AUDIT_WASM_FINAL_FORM_CORE_PROFILES[4].allowedExports.length, 196);
  assert.equal(AUDIT_WASM_FINAL_FORM_CORE_PROFILES[5].requiredNames.length, 240);
  assert.equal(AUDIT_WASM_FINAL_FORM_CORE_PROFILES[5].allowedExports.length, 242);
  assert.equal(AUDIT_WASM_FINAL_FORM_CORE_PROFILES[5].abiVersion, 5);
  assert.equal(AUDIT_WASM_FINAL_FORM_CORE_PROFILES[5].capabilities, 0x3fffffe);
  // Top-level default pin remains the ABI v4 surface.
  assert.equal(AUDIT_WASM_FINAL_FORM.core.allowedExports.length, 196);
});

test('M418/M442 package-gate accepts the committed dist-v4 and dist-v5 cores, rejects dist-v3', () => {
  const expectation = resolveWasmFinalFormExpectation('core');
  const v4 = validateWasmModuleFinalForm(fs.readFileSync(DIST_V4), expectation);
  assert.equal(v4.pass, true, v4.message);
  assert.equal(v4.exportCount, 196);
  const v5 = validateWasmModuleFinalForm(fs.readFileSync(DIST_V5), expectation);
  assert.equal(v5.pass, true, v5.message);
  assert.equal(v5.exportCount, 242);
  const v3 = validateWasmModuleFinalForm(fs.readFileSync(DIST_V3), expectation);
  assert.equal(v3.pass, false);
  assert.equal(v3.code, 'AUDIT_WASM_FINAL_FORM_ABI_VERSION_MISMATCH');

  // The br twin of dist-v5 passes through the same final-form surface.
  const expectationBr = resolveWasmFinalFormExpectation('core-br');
  const v5Br = validateWasmModuleFinalForm(fs.readFileSync(DIST_V5), expectationBr);
  assert.equal(v5Br.pass, true, v5Br.message);
});
