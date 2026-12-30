// M359: wx shared engine bundle ES2018 emit policy (no globalThis / no BigInt emission).
// Pure Node (L1-static-file-bytes-only): proves the attach shim writes only to
// WeChat's GameGlobal (never globalThis), BigInt literals are rejected fail-closed
// (no BigInt("...") lowering is ever emitted), and a minimal bundle with the attach
// shim scans clean under tools/wx-ir-audit no-es2019-builtins while still executing
// in a locked vm sandbox. No WeChat simulator / device claims.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import { parse as acornParse, tokenizer, tokTypes } from '../../tools/wx-ir-audit/vendor/acorn/acorn.mjs';
import { scanSourceText } from '../../tools/wx-ir-audit/check-wx-sources.mjs';
import {
  ENGINE_BUNDLE_GLOBAL_KEY,
  EngineBundleError,
  bundleEngine,
} from '../../tools/wx-build/engine-bundle.mjs';

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

function assertEs2018Clean(code, label) {
  assert.doesNotThrow(
    () => acornParse(code, { ecmaVersion: 2018, sourceType: 'script' }),
    `${label}: must parse as ES2018 (leftover ??/?./class fields/etc. are fail-level)`,
  );
  let coalesce = 0;
  let questionDot = 0;
  for (const token of tokenizer(code, { ecmaVersion: 'latest', sourceType: 'script' })) {
    if (token.type === tokTypes.coalesce) coalesce += 1;
    if (token.type === tokTypes.questionDot) questionDot += 1;
  }
  assert.equal(coalesce, 0, `${label}: no ?? token may remain`);
  assert.equal(questionDot, 0, `${label}: no ?. token may remain`);
}

function assertScanClean(code, label) {
  const violations = scanSourceText(code, label);
  assert.deepEqual(
    violations.filter((v) => v.rule === 'no-es2019-builtins'),
    [],
    `${label}: no-es2019-builtins must report zero violations`,
  );
  assert.deepEqual(violations, [], `${label}: minimal bundle must satisfy all wx-ir-audit rules`);
}

function runLockedVm(code, extraSandbox = {}) {
  const sandbox = { module: { exports: {} }, exports: {}, ...extraSandbox };
  const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: true } });
  vm.runInContext(code, ctx, { filename: 'audit-engine/game.js' });
  return { sandbox, ctx, exports: sandbox.module.exports };
}

function writeMinimalEngine(root) {
  writeFiles(root, {
    'engine/main.mjs': [
      "import { dep } from './dep.mjs';",
      "export const label = (dep ?? 'fallback') + (dep?.tag ?? '');",
      "export function read(obj) { return obj?.nested ?? 'none'; }",
      "export function optionalCall(fn) { return fn?.(7) ?? 'no-fn'; }",
      "export function optionalCatch() { let hit = false; try { throw new Error('boom'); } catch { hit = true; } return hit; }",
      "export default { name: 'es2018-minimal' };",
      '',
    ].join('\n'),
    'engine/dep.mjs': 'export const dep = null;\n',
  });
}

test('M359 attach shim: minimal bundle scans clean under no-es2019-builtins and executes in a locked vm sandbox (GameGlobal only)', () => {
  withTempDir('audit-wx-engine-es2018-', (tmp) => {
    writeMinimalEngine(tmp);
    const attached = bundleEngine({
      cwd: tmp,
      entry: 'engine/main.mjs',
      attachGlobalKey: ENGINE_BUNDLE_GLOBAL_KEY,
    });
    const unminified = bundleEngine({
      cwd: tmp,
      entry: 'engine/main.mjs',
      attachGlobalKey: ENGINE_BUNDLE_GLOBAL_KEY,
      minifyWhitespace: false,
    });
    const plain = bundleEngine({ cwd: tmp, entry: 'engine/main.mjs' });

    assert.equal(attached.attachGlobalKey, ENGINE_BUNDLE_GLOBAL_KEY);
    assert.equal(attached.downgrades.bigintLiteral, 0);
    assert.equal(plain.attachGlobalKey, null);
    assert.equal(plain.code.includes(ENGINE_BUNDLE_GLOBAL_KEY), false);
    assert.equal(plain.code.includes('GameGlobal'), false);

    for (const [label, code] of [['attached minified', attached.code], ['attached unminified', unminified.code]]) {
      assert.equal(code.includes('globalThis'), false, `${label}: attach shim must not reference globalThis`);
      assert.equal(/\bBigInt\b/.test(code), false, `${label}: bundle must not emit BigInt references`);
      assert.ok(code.includes('GameGlobal'), `${label}: attach shim must target GameGlobal`);
      assertEs2018Clean(code, label);
      assertScanClean(code, label);
    }

    const gameGlobal = {};
    const { sandbox, exports: ex } = runLockedVm(attached.code, { GameGlobal: gameGlobal });
    assert.equal(ex.label, 'fallback');
    assert.equal(ex.read({ nested: 'N' }), 'N');
    assert.equal(ex.read({}), 'none');
    assert.equal(ex.optionalCall(null), 'no-fn');
    assert.equal(ex.optionalCall((x) => x + 1), 8);
    assert.equal(ex.optionalCatch(), true);
    assert.deepEqual(JSON.parse(JSON.stringify(ex.default)), { name: 'es2018-minimal' });
    assert.equal(gameGlobal[ENGINE_BUNDLE_GLOBAL_KEY], ex, 'GameGlobal slot must reference module.exports');
    assert.equal(sandbox.module.exports, ex);
    assert.equal(
      Object.prototype.hasOwnProperty.call(sandbox, ENGINE_BUNDLE_GLOBAL_KEY),
      false,
      'bundle must not attach to the vm global when GameGlobal is the target',
    );

    // Without GameGlobal (non-wx host) the bundle still executes and only exposes module.exports.
    const noGameGlobal = runLockedVm(attached.code);
    assert.equal(noGameGlobal.exports.label, 'fallback');
    assert.equal(
      Object.prototype.hasOwnProperty.call(noGameGlobal.sandbox, ENGINE_BUNDLE_GLOBAL_KEY),
      false,
      'no globalThis fallback attach may exist',
    );

    // attachGlobalKey option still selects the GameGlobal property name.
    const custom = bundleEngine({ cwd: tmp, entry: 'engine/main.mjs', attachGlobalKey: 'CUSTOM_ENGINE_SLOT' });
    assert.equal(custom.code.includes('globalThis'), false);
    assertScanClean(custom.code, 'custom attach key');
    const customGlobal = {};
    const customRun = runLockedVm(custom.code, { GameGlobal: customGlobal });
    assert.equal(customGlobal.CUSTOM_ENGINE_SLOT, customRun.exports);
  });
});

test('M359 BigInt policy: BigInt literals are forbidden fail-closed and no BigInt(...) lowering is emitted', () => {
  withTempDir('audit-wx-engine-bigint-', (tmp) => {
    writeFiles(tmp, {
      'engine/main.mjs': 'export const bigNeg = -9223372036854775808n;\nexport const bigPos = 9223372036854775807n;\n',
    });
    let caught = null;
    try {
      bundleEngine({ cwd: tmp, entry: 'engine/main.mjs' });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof EngineBundleError, 'BigInt literal must fail closed');
    assert.equal(caught.code, 'WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX');
    assert.equal(caught.file, 'engine/main.mjs');
    assert.match(caught.message, /BigInt literal is not supported/);
    assert.match(caught.message, /ES2018 JSVM has no BigInt builtin/);

    // A single literal in a dependency module is rejected with that module's path.
    writeFiles(tmp, {
      'engine/clean.mjs': "import { zero } from './dep-big.mjs';\nexport const value = zero ?? 'none';\n",
      'engine/dep-big.mjs': 'export const zero = 0n;\n',
    });
    assert.throws(
      () => bundleEngine({ cwd: tmp, entry: 'engine/clean.mjs' }),
      (err) => err instanceof EngineBundleError
        && err.code === 'WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX'
        && err.file === 'engine/dep-big.mjs'
        && /BigInt literal is not supported/.test(err.message),
    );

    // Hex BigInt literals are rejected too.
    writeFiles(tmp, { 'engine/hex.mjs': 'export const mask = 0xffn;\n' });
    assert.throws(
      () => bundleEngine({ cwd: tmp, entry: 'engine/hex.mjs' }),
      (err) => err instanceof EngineBundleError && err.code === 'WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX',
    );
  });
});
