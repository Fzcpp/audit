// M364: remaining ES2019+ runtime builtin violations removed from
// src/platform/wx/wx-air-boot.mjs (globalThis.wx fallback x3) and
// src/platform/wx/wx-wasm-loader.mjs (Object.fromEntries x2).
// Verifies both files scan clean under tools/wx-ir-audit no-es2019-builtins
// (and every other wx source rule) and that the ES2018-safe replacements
// preserve default-wx host lookup and profile export-set validation.
// Evidence layer: L1-static-host-shim (pure Node; not run on L3/L4).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { WX_AIR_BOOT_ERROR_CODES, createWxAirBoot } from '../../src/platform/wx/wx-air-boot.mjs';
import {
  AUDIT_CORE_EXPORTS,
  AUDIT_CORE_REQUIRED_EXPORTS,
  WX_WASM_ERROR_CODES,
  validateWasmExports,
} from '../../src/platform/wx/wx-wasm-loader.mjs';
import {
  RULE_INFO,
  checkWxSources,
  scanCodeMask,
  scanSourceText,
} from '../../tools/wx-ir-audit/check-wx-sources.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const BOOT_REL = 'src/platform/wx/wx-air-boot.mjs';
const LOADER_REL = 'src/platform/wx/wx-wasm-loader.mjs';
const BOOT_PATH = path.join(AUDIT_ROOT, BOOT_REL);
const LOADER_PATH = path.join(AUDIT_ROOT, LOADER_REL);
const BOOT_SOURCE = fs.readFileSync(BOOT_PATH, 'utf8');
const LOADER_SOURCE = fs.readFileSync(LOADER_PATH, 'utf8');
const RULE = 'no-es2019-builtins';

async function withGlobals(entries, fn) {
  const saved = [];
  for (const [name, value] of entries) {
    const hadOwn = Object.prototype.hasOwnProperty.call(globalThis, name);
    saved.push([name, hadOwn, hadOwn ? Object.getOwnPropertyDescriptor(globalThis, name) : null]);
    Object.defineProperty(globalThis, name, {
      value,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }
  try {
    return await fn();
  } finally {
    for (let i = saved.length - 1; i >= 0; i -= 1) {
      const [name, hadOwn, descriptor] = saved[i];
      if (hadOwn && descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

function makeCoreExports(names) {
  const out = {};
  for (const name of names) {
    if (name === 'memory') out.memory = { buffer: new ArrayBuffer(64) };
    else if (name.startsWith('__')) out[name] = 0;
    else out[name] = () => 0;
  }
  return out;
}

test('wx-air-boot.mjs and wx-wasm-loader.mjs are clean under the wx source scan (zero no-es2019-builtins violations)', () => {
  const report = checkWxSources({ inputs: [BOOT_PATH, LOADER_PATH], cwd: AUDIT_ROOT });
  assert.equal(report.filesScanned, 2);
  assert.equal(report.filesAstParsed, 2, 'both files must parse as full ASTs');
  assert.equal(report.parseFallbackCount, 0);
  assert.equal(report.errorCount, 0, JSON.stringify(report.violations, null, 2));
  assert.equal(report.warnCount, 0, JSON.stringify(report.violations, null, 2));
  assert.deepEqual(report.violations, []);
  assert.equal(report.pass, true);
  assert.equal(report.summaryByRule[RULE], 0);
  for (const rule of RULE_INFO) {
    assert.equal(report.summaryByRule[rule.rule], 0, `${rule.rule} must stay clean`);
  }

  for (const [rel, source] of [[BOOT_REL, BOOT_SOURCE], [LOADER_REL, LOADER_SOURCE]]) {
    assert.deepEqual(scanSourceText(source, rel), [], `${rel}: scanSourceText must report zero violations`);
    assert.equal(source.includes('\r'), false, `${rel}: must use LF line endings`);
  }
  // Code tokens (comments/strings masked) must not carry the removed ES2019+ builtins.
  assert.equal(scanCodeMask(BOOT_SOURCE).includes('globalThis'), false, 'boot code must not reference globalThis');
  assert.equal(scanCodeMask(LOADER_SOURCE).includes('Object.fromEntries'), false, 'loader code must not call Object.fromEntries');

  // Positive controls: the scanner still flags both removed constructs as errors.
  const globalThisProbe = scanSourceText('const g = globalThis;', 'probe-global.mjs');
  assert.ok(globalThisProbe.some((v) => v.rule === RULE && v.severity === 'error'));
  const fromEntriesProbe = scanSourceText('const o = Object.fromEntries([]);', 'probe-entries.mjs');
  assert.ok(fromEntriesProbe.some((v) => v.rule === RULE && v.severity === 'error'));
});

test('createWxAirBoot default wx lookup is ES2018-safe (bare wx / GameGlobal.wx / window.wx) and options.wx still wins', async () => {
  const wxMarker = { tag: 'marker' };

  // No wx source anywhere: fail-fast WX_REQUIRED is unchanged.
  await assert.rejects(
    () => createWxAirBoot({}),
    (err) => err && err.code === WX_AIR_BOOT_ERROR_CODES.WX_REQUIRED,
  );

  // Bare global wx resolves and passes the wx gate (next fail-closed gate is document).
  await withGlobals([['wx', wxMarker]], async () => {
    await assert.rejects(
      () => createWxAirBoot({}),
      (err) => err && err.code === WX_AIR_BOOT_ERROR_CODES.DOCUMENT_REQUIRED,
    );
  });

  // WeChat ES2018 host shape: only GameGlobal exists (no bare wx / window).
  await withGlobals([['GameGlobal', { wx: wxMarker }]], async () => {
    await assert.rejects(
      () => createWxAirBoot({}),
      (err) => err && err.code === WX_AIR_BOOT_ERROR_CODES.DOCUMENT_REQUIRED,
    );
  });

  // Browser host shape: window.wx.
  await withGlobals([['window', { wx: wxMarker }]], async () => {
    await assert.rejects(
      () => createWxAirBoot({}),
      (err) => err && err.code === WX_AIR_BOOT_ERROR_CODES.DOCUMENT_REQUIRED,
    );
  });

  // options.wx still takes precedence: GameGlobal.wx is never read when options.wx is provided.
  let gameGlobalWxReads = 0;
  const trapGameGlobal = {};
  Object.defineProperty(trapGameGlobal, 'wx', {
    enumerable: true,
    get() {
      gameGlobalWxReads += 1;
      throw new Error('GameGlobal.wx must not be read when options.wx is provided');
    },
  });
  await withGlobals([['GameGlobal', trapGameGlobal]], async () => {
    await assert.rejects(
      () => createWxAirBoot({ wx: wxMarker }),
      (err) => err && err.code === WX_AIR_BOOT_ERROR_CODES.DOCUMENT_REQUIRED,
    );
  });
  assert.equal(gameGlobalWxReads, 0);

  // Non-object options.wx still fails closed with WX_REQUIRED.
  await assert.rejects(
    () => createWxAirBoot({ wx: null }),
    (err) => err && err.code === WX_AIR_BOOT_ERROR_CODES.WX_REQUIRED,
  );
});

test('wx-wasm-loader profile export sets preserve required/allowed validation and copy-on-write isolation', () => {
  const required = makeCoreExports(AUDIT_CORE_REQUIRED_EXPORTS);
  assert.equal(validateWasmExports(required, { profile: 'audit-core' }), required);
  assert.equal(validateWasmExports(makeCoreExports(AUDIT_CORE_EXPORTS), { profile: 'audit-core' }).memory !== undefined, true);

  const missing = makeCoreExports(AUDIT_CORE_REQUIRED_EXPORTS.slice(1));
  assert.throws(
    () => validateWasmExports(missing, { profile: 'audit-core' }),
    (err) => err && err.code === WX_WASM_ERROR_CODES.MISSING_EXPORTS,
  );

  const unexpected = makeCoreExports([...AUDIT_CORE_REQUIRED_EXPORTS, 'bogus_export']);
  assert.throws(
    () => validateWasmExports(unexpected, { profile: 'audit-core' }),
    (err) => err && err.code === WX_WASM_ERROR_CODES.UNEXPECTED_EXPORTS,
  );

  // expectedExports merges copy-on-write into the shared required/allowed sets:
  // one caller's extra export must never widen the profile for later callers.
  assert.equal(
    validateWasmExports(makeCoreExports([...AUDIT_CORE_REQUIRED_EXPORTS, 'bogus_export']), {
      profile: 'audit-core',
      expectedExports: ['bogus_export'],
    }).memory !== undefined,
    true,
  );
  assert.equal(validateWasmExports(makeCoreExports(AUDIT_CORE_REQUIRED_EXPORTS), { profile: 'audit-core' }).memory !== undefined, true);
  assert.throws(
    () => validateWasmExports(makeCoreExports([...AUDIT_CORE_REQUIRED_EXPORTS, 'bogus_export']), { profile: 'audit-core' }),
    (err) => err && err.code === WX_WASM_ERROR_CODES.UNEXPECTED_EXPORTS,
  );
});
