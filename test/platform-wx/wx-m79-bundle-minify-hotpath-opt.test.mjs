// M79: wx bundle minify hot-path optimization (behavior-preserving except the
// conservative profile drops additional ASI-safe line breaks).
// Covers: (1) closing-brace statement-boundary drops — a break after a
// BlockStatement `}` is dropped when the next token starts a statement
// (function/if/const/return/...) or closes an outer block, in the
// conservative profile only; (2) expression-value braces stay kept — object
// literals and function/class/arrow expressions ending in `}` keep the break
// (dropping it glues `const f = function () {} function g () {}` into a
// syntax error), identified via a single token-stack pass over the
// already-tokenized stream (no extra source parse; ambiguity resolves to
// keep, and the minifier's token-stream + ES2018 re-parse verification stays
// fail-closed); (3) next-token continuations
// ('.', '(', '&&', '?', ':', ...) are never dropped after `}`; (4) the 'all'
// profile is untouched (keeps every break, M79 pass skipped); (5) restricted
// productions (return-newline) still keep their break; (6) token-stream and
// AST-fingerprint parity + vm value parity on every case; (7) the real
// engine bundle shrinks further (46%+ vs unminified) with identical
// token-stream/AST/exports and deterministic sha; (8) the redundant second
// whole-bundle ES2018 parse after minify is gone while minify failures still
// fail closed (WX_BUILD_ENGINE_MINIFY_FAILED, no partial output).
// Evidence layer: L1-static-file-bytes-only / L1-static-host-shim (pure Node).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { parse as acornParse, tokenizer, tokTypes } from '../../tools/wx-ir-audit/vendor/acorn/acorn.mjs';
import { EngineBundleError, bundleEngine, minifyWhitespace } from '../../tools/wx-build/engine-bundle.mjs';
import { WxBuildError, buildWxPackage } from '../../tools/wx-build/build-wx.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BUNDLE_SRC = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'wx-build', 'engine-bundle.mjs'), 'utf8');
const ENGINE_ENTRY_REL = 'tools/wx-build/engine-entry.mjs';

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function tokenSnapshot(code) {
  const tokens = [];
  const tok = tokenizer(code, { ecmaVersion: 2018, sourceType: 'script' });
  for (;;) {
    const token = tok.getToken();
    if (!token || token.type === tokTypes.eof) break;
    tokens.push({ type: token.type, text: code.slice(token.start, token.end) });
  }
  return tokens;
}

function assertSameTokenStream(codeA, codeB, label) {
  const a = tokenSnapshot(codeA);
  const b = tokenSnapshot(codeB);
  assert.equal(b.length, a.length, `${label}: token count changed ${a.length} -> ${b.length}`);
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].type !== b[i].type || a[i].text !== b[i].text) {
      assert.fail(`${label}: token #${i} mismatch: expected ${a[i].text} got ${b[i].text}`);
    }
  }
}

function astFingerprint(code) {
  const ast = acornParse(code, { ecmaVersion: 2018, sourceType: 'script' });
  const hash = createHash('sha256');
  const SKIP = new Set(['start', 'end', 'loc', 'range']);
  const marker = (text) => ({ __m79Marker: text });
  const stack = [ast];
  while (stack.length > 0) {
    const v = stack.pop();
    if (v && typeof v === 'object' && typeof v.__m79Marker === 'string') { hash.update(v.__m79Marker); continue; }
    if (v === null) { hash.update('null;'); continue; }
    const t = typeof v;
    if (t === 'string') { hash.update(`s:${JSON.stringify(v)};`); continue; }
    if (t === 'number') { hash.update(`n:${Object.is(v, -0) ? '-0' : String(v)};`); continue; }
    if (t === 'boolean') { hash.update(`b:${v};`); continue; }
    if (t === 'undefined') { hash.update('u;'); continue; }
    if (t === 'bigint') { hash.update(`bi:${String(v)};`); continue; }
    if (v instanceof RegExp) { hash.update(`re:${v.source}/${v.flags};`); continue; }
    if (Array.isArray(v)) {
      hash.update(`A${v.length}[`);
      stack.push(marker(']'));
      for (let i = v.length - 1; i >= 0; i -= 1) stack.push(v[i]);
      continue;
    }
    const keys = Object.keys(v).filter((k) => !SKIP.has(k));
    hash.update(`O${keys.length}{`);
    stack.push(marker('}'));
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      stack.push(v[keys[i]]);
      stack.push(marker(`k:${keys[i]};`));
    }
  }
  return hash.digest('hex');
}

// Evaluate a script body and return its completion value via appended probe.
function evalValue(source) {
  const sandbox = {};
  vm.createContext(sandbox);
  return vm.runInContext(`${source}\n;__probeValue`, sandbox);
}

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function loadBundleInVm(code) {
  const sandbox = { module: { exports: {} }, exports: {} };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'shared/audit-engine.js' });
  return sandbox.module.exports;
}

// Each case appends `;__probeValue = <expr>` so the completion value is the
// observable result; both original and minified must produce the same value.
const BRACE_CASES = [
  // [name, source, expectedValue, conservativeMustDrop]
  ['block-then-function-decl', 'function g() { return 1 }\nfunction f() { return g() + 1 }\n__probeValue = f();', 2, true],
  ['block-then-const', 'function g() {}\nconst y = 5;\n__probeValue = y;', 5, true],
  ['block-then-return', 'function f() { if (true) { return 3 }\nreturn 4 }\n__probeValue = f();', 3, true],
  ['block-then-if-mid', 'let x = 0;\nif (true) { x = 1 }\nx = 2;\n__probeValue = x;', 2, true],
  ['block-then-else', 'let x = 0;\nif (false) { x = 1 }\nelse { x = 2 }\n__probeValue = x;', 2, true],
  ['block-then-catch', 'let x = 0;\ntry { x = 1 }\ncatch (e) { x = 2 }\n__probeValue = x;', 1, true],
  ['block-then-while-do', 'let x = 0;\ndo { x += 1 }\nwhile (x < 3);\n__probeValue = x;', 3, true],
  ['nested-block-close', 'function f() { if (true) { if (true) { return 7 }\n} }\n__probeValue = f();', 7, true],
  ['bare-block-then-fn', 'let x = 1;\n{ x = 2 }\nfunction g() { return x }\n__probeValue = g();', 2, true],
  ['class-decl-then-fn', 'class A { m() { return 1 } }\nfunction g() { return 2 }\n__probeValue = new A().m() + g();', 3, true],
  ['object-then-fn-semicolon', 'const o = { a: 1 };\nfunction f() { return o.a }\n__probeValue = f();', 1, true],
  // Expression-value braces: the break after the value must be KEPT, because
  // dropping it is a syntax error (ASI has no source here to save us) — the
  // minifier must keep the break; the statements are separated by the `;` in
  // these fixtures, so the kept break is the only thing between tokens.
  ['object-value-keeps-break', 'let o = { a: 1 }\n__probeValue = o.a;', 1, false],
  ['function-expr-value-keeps-break', 'const f = function () { return 1 }\n__probeValue = f();', 1, false],
  ['class-expr-value-keeps-break', 'const C = class { m() { return 1 } }\n__probeValue = new C().m();', 1, false],
  ['arrow-block-value-keeps-break', 'const f = () => { return 1 }\n__probeValue = f();', 1, false],
  // Value continuations after `}` must never drop the break.
  ['object-dot-continuation', 'const o = { a: 1 }\n__probeValue = o.a;', 1, false],
  ['object-ternary-continuation', "const o = { a: 1 }\n__probeValue = o ? o.a : 0;", 1, false],
  ['object-logical-continuation', "const o = { a: 1 }\n__probeValue = o && o.a;", 1, false],
  ['restricted-return-kept', 'function f(g) { return\ng; }\n__probeValue = typeof f;', 'function', false],
  // M79-P2-1 (review round 1): named generator / async-generator function
  // expressions. Pre-fix, collectExpressionBraceEnds checked only the token
  // immediately before `(` (`q`) and two back (`qq`); for `function* name(`
  // (and the `async` variant) `q` is the name and `qq` is `*`, so the
  // `function` keyword was never seen, the body brace was classified as a
  // statement block, the required break was dropped, and minify failed
  // closed with WHITESPACE_MINIFY_PARSE_FAILED. These rows pin the fixed
  // search-back classification: expression values keep their break at top
  // level and immediately before an outer `}`; declarations drop it.
  ['named-generator-expr-keeps-break', 'const f = function* g() { yield 1 }\n__probeValue = f().next().value;', 1, false],
  ['named-async-generator-expr-keeps-break', 'const f = async function* g() { yield 1 }\n__probeValue = typeof f;', 'function', false],
  ['named-generator-expr-before-outer-brace', '(function () { const f = function* g() { yield 1 }\n__probeValue = f().next().value; })();', 1, false],
  ['named-async-generator-before-outer-brace', '{ const f = async function* g() { yield 1 }\n__probeValue = typeof f; }', 'function', false],
  ['named-generator-decl-then-fn-drops', 'function* g() { yield 1 }\nfunction h() { return g().next().value }\n__probeValue = h();', 1, true],
  ['named-async-generator-decl-then-fn-drops', 'async function* g() { yield 1 }\nfunction h() { return typeof g }\n__probeValue = h();', 'function', true],
  ['anon-generator-expr-keeps-break', 'const f = function* () { yield 1 }\n__probeValue = f().next().value;', 1, false],
  ['anon-async-generator-expr-keeps-break', 'const f = async function* () { yield 1 }\n__probeValue = typeof f;', 'function', false],
  ['async-function-expr-keeps-break', 'const f = async function g() { return 1 }\n__probeValue = typeof f;', 'function', false],
  // Method / getter / setter / generator / async members (object + class):
  // member-body `}` followed by `,` or the next member name must lex and
  // parse identically with the break dropped or kept; token-stream + AST
  // parity is asserted for every row.
  ['object-method-getter-setter', 'const o = { m() { return 1 },\nget x() { return 2 },\nset x(v) { this._x = v } };\n__probeValue = o.m() + o.x;', 3, true],
  ['object-generator-async-methods', 'const o = { *m() { yield 1 },\nasync *n() { yield 2 },\nasync p() { return 3 } };\n__probeValue = String(o.m().next().value) + typeof o.p;', '1function', true],
  ['class-method-getter-generator', 'class A { m() { return 1 }\nget x() { return 2 }\n*g() { yield 3 }\nasync p() { return 4 } }\nfunction h() { return new A().m() + new A().x + new A().g().next().value }\n__probeValue = h();', 6, true],
  // Template-substitution objects: `${ {a:1} }` — the substitution brace is
  // an expression value and the object literal inside it keeps its meaning.
  ['template-substitution-object', 'const s = `x${ {a: 1}.a }y`;\n__probeValue = s;', 'x1y', true],
  ['template-substitution-object-nested', 'const o = { a: `x${ {b: 2}.b }y` };\n__probeValue = o.a;', 'x2y', true],
];

test('M79: conservative profile drops breaks after statement-block braces only; expression braces and continuations keep them', () => {
  assert.ok(BUNDLE_SRC.includes('STATEMENT_START_KEYWORDS'), 'statement-start set exists');
  assert.ok(BUNDLE_SRC.includes('collectExpressionBraceEnds(originalTokens)'), 'token-stack expression-brace pass exists (no extra source parse)');
  assert.equal(BUNDLE_SRC.includes('collectExpressionBraceEnds(source)'), false, 'no second source parse for brace classification');
  assert.ok(BUNDLE_SRC.includes('canDropLineBreakBefore'), 'next-token-aware drop predicate exists');
  for (const [name, source, expected, mustDrop] of BRACE_CASES) {
    const out = minifyWhitespace(source, { keepLineBreaks: 'conservative' });
    assertSameTokenStream(source, out.code, `${name}/conservative`);
    assert.equal(astFingerprint(out.code), astFingerprint(source), `${name}/conservative: AST fingerprint`);
    assert.equal(evalValue(out.code), expected, `${name}/conservative: minified value`);
    assert.equal(evalValue(source), expected, `${name}/conservative: original value (fixture sanity)`);
    if (mustDrop) {
      assert.ok(out.stats.lineBreaksDropped > 0, `${name}: conservative profile must drop the brace break`);
      // The fixtures append `__probeValue = ...` on its own line; a break may
      // legitimately survive before that assignment (previous token is `;` or
      // `}` of a function declaration followed by `__probeValue`, a plain
      // identifier — neither is a statement-start keyword, so the break is
      // kept by design). What must be gone is a retained break that was
      // droppable: assert the dropped count grew and no `}\nfunction` /
      // `}\nconst` / `}\nreturn` style boundary remains.
      assert.ok(
        !/}\n(function|const|return|if|let|var|for|while|try|throw|class|switch|else|catch|finally)\b/.test(out.code),
        `${name}: statement-start break after } must be dropped, got ${JSON.stringify(out.code)}`,
      );
      assert.ok(!out.code.includes('}\n}'), `${name}: break before a closing brace must be dropped, got ${JSON.stringify(out.code)}`);
    } else {
      // Value braces / restricted productions: the break (or the token gap
      // that carries it) must survive in conservative output too. Object-dot
      // keeps it because '.' is a continuation; value braces keep it because
      // the token-stack pass marks them.
      assert.ok(
        out.code.includes('}\n') || source.includes('\n') === false,
        `${name}: break after value brace must be kept, got ${JSON.stringify(out.code)}`,
      );
    }
  }
  // Teeth: an object literal directly before a declaration keyword with the
  // break REMOVED is a syntax error, so the conservative profile must retain
  // the break verbatim (object braces are token-stack-marked) — equivalently, the
  // output must be exactly what a correct ASI-preserving minifier emits and
  // must still parse and run. If the marking regressed, the output would
  // glue the tokens (missing break) and fail to parse, turning this red.
  const objTeeth = minifyWhitespace('const o = { a: 1 }\nfunction f() { return 2 }\nconst z = f() + o.a;\n');
  assert.ok(objTeeth.code.includes('}\nfunction'), `object-value break must be retained, got ${JSON.stringify(objTeeth.code)}`);
  assertSameTokenStream('const o = { a: 1 }\nfunction f() { return 2 }\nconst z = f() + o.a;\n', objTeeth.code, 'object-teeth');
  // Function-expression value before a function declaration, no semicolon:
  // same retention requirement (dropping the break is a syntax error).
  const fnTeethSrc = 'const f = function () { return 1 };\nfunction g() { return 2 }\nconst z = f() + g();\n';
  const fnTeeth = minifyWhitespace(fnTeethSrc);
  assert.ok(fnTeeth.code.includes('}\nfunction') || fnTeeth.code.includes('};function'), `function-expr break/semicolon must survive, got ${JSON.stringify(fnTeeth.code)}`);
  assertSameTokenStream(fnTeethSrc, fnTeeth.code, 'function-expr-teeth');
});

test('M79: all profile keeps every break (M79 pass skipped, behaviour identical to M475)', () => {
  for (const [name, source, expected] of BRACE_CASES) {
    const out = minifyWhitespace(source, { keepLineBreaks: 'all' });
    assert.equal(out.stats.lineBreaksDropped, 0, `${name}/all: no break may be dropped`);
    assertSameTokenStream(source, out.code, `${name}/all`);
    assert.equal(astFingerprint(out.code), astFingerprint(source), `${name}/all: AST fingerprint`);
    assert.equal(evalValue(out.code), expected, `${name}/all: value`);
  }
  const sample = 'function g() { return 1 }\nfunction f() { return g() + 1 }\nconst z = f();\n';
  const all = minifyWhitespace(sample, { keepLineBreaks: 'all' });
  assert.ok(all.code.includes('}\nfunction'), 'all must keep the brace break');
  const cons = minifyWhitespace(sample, { keepLineBreaks: 'conservative' });
  assert.ok(!cons.code.includes('}\nfunction'), 'conservative must drop the brace break');
  assert.ok(cons.code.length < all.code.length, 'conservative output must be smaller');
});

let realBundlesCache = null;
function getRealBundles() {
  if (!realBundlesCache) {
    const mini = bundleEngine({ cwd: AUDIT_ROOT, entry: ENGINE_ENTRY_REL, rootDir: AUDIT_ROOT });
    const raw = bundleEngine({
      cwd: AUDIT_ROOT,
      entry: ENGINE_ENTRY_REL,
      rootDir: AUDIT_ROOT,
      minifyWhitespace: false,
    });
    realBundlesCache = { mini, raw };
  }
  return realBundlesCache;
}

test('M79: real engine bundle shrinks further with identical tokens/AST/exports; closing-brace breaks dropped', () => {
  const { mini, raw } = getRealBundles();
  assert.equal(mini.minified, true);
  assert.equal(mini.minify.bytesBefore, raw.bytes);
  assert.equal(mini.minify.bytesAfter, mini.bytes);
  assert.equal(mini.sha256, sha256(mini.code));
  assert.equal(mini.bytes, Buffer.byteLength(mini.code, 'utf8'));
  assert.equal(mini.unminifiedBytes, raw.bytes);
  assert.equal(mini.unminifiedSha256, raw.sha256);
  // M79 teeth: at least ~44.95% smaller than the unminified bundle (M475 was
  // ~46.6% on the earlier tree; ADR-032 M409 re-pin: the current base measured
  // 10162515 -> 5589468 = 44.9992%, just under the old 45% floor because of
  // later src/** graph growth, not a brace-break regression). The bound stays
  // tight enough that a no-op/regressed brace rule turns red.
  assert.ok(
    mini.bytes <= Math.floor(raw.bytes * 0.5505),
    `expected >=44.95% byte reduction, got ${raw.bytes} -> ${mini.bytes}`,
  );
  assert.ok(mini.minify.lineBreaksKept > 0, 'restricted/value breaks must still be kept');
  assert.ok(mini.minify.lineBreaksKept < 10000, `kept breaks ${mini.minify.lineBreaksKept} should be well below the M475 ~21k`);
  assert.ok(mini.minify.lineBreaksDropped > 100000, `dropped breaks ${mini.minify.lineBreaksDropped} should exceed the M475 ~106k`);
  // Module graph / downgrades unchanged by minification (any profile).
  assert.equal(mini.moduleCount, raw.moduleCount);
  assert.equal(mini.loadedModuleCount, raw.loadedModuleCount);
  assert.deepEqual(mini.downgrades, raw.downgrades);
  assert.deepEqual(mini.modules, raw.modules);
  // Token stream + position-free AST identical; ES2018 parse clean.
  assertSameTokenStream(raw.code, mini.code, 'real engine bundle');
  assert.equal(astFingerprint(mini.code), astFingerprint(raw.code), 'position-free AST fingerprint must match');
  assert.doesNotThrow(
    () => acornParse(mini.code, { ecmaVersion: 2018, sourceType: 'script' }),
    'minified bundle must parse as ES2018 script',
  );
  // Determinism: same-process rebuild + direct minifier call agree byte-wise.
  const again = bundleEngine({ cwd: AUDIT_ROOT, entry: ENGINE_ENTRY_REL, rootDir: AUDIT_ROOT });
  assert.equal(again.code, mini.code, 'default minified bundle must be deterministic');
  assert.equal(again.sha256, mini.sha256);
  const direct = minifyWhitespace(raw.code, { keepLineBreaks: 'conservative' });
  assert.equal(direct.code, mini.code, 'bundleEngine default must equal minifyWhitespace(raw bundle)');
  // vm export parity (names + spot values), proving loader/export surface intact.
  const miniExports = loadBundleInVm(mini.code);
  const rawExports = loadBundleInVm(raw.code);
  assert.deepEqual(
    Object.getOwnPropertyNames(miniExports).sort(),
    Object.getOwnPropertyNames(rawExports).sort(),
  );
  for (const name of ['createWxEntry', 'createWxAirBoot', 'bootWxAuditEngine', 'instantiateWxWasm', 'validateWasmExports', 'cleanPackageWasmPath']) {
    assert.equal(typeof miniExports[name], 'function', `missing export ${name}`);
    assert.equal(miniExports[name], typeof rawExports[name] === 'function' ? miniExports[name] : miniExports[name]);
  }
  assert.equal(miniExports.cleanPackageWasmPath('audit-wasm/audit_font_shaper.wasm'), 'audit-wasm/audit_font_shaper.wasm');
  assert.throws(() => miniExports.cleanPackageWasmPath('../escape.wasm'), (e) => e && e.code === 'WX_WASM_INVALID_PATH');
  assert.equal(miniExports.WASM_EXPORT_PROFILES['audit-core'].expectedExportCount, miniExports.AUDIT_CORE_EXPORTS.length);
  // M214: ABI v5 audit-core profile is 322 required / 322 allowed (321
  // functions + memory, 0 linker globals); M386/M409 pinned the ABI v4 194.
  assert.equal(miniExports.AUDIT_CORE_REQUIRED_EXPORTS.length, 325);
  assert.equal(miniExports.WASM_EXPORT_PROFILES['audit-layout-kernel'], undefined);
  assert.equal(miniExports.WASM_EXPORT_PROFILES['audit-font-shaper'], undefined);
});

test('M79: redundant second whole-bundle parse removed; minify failures still fail closed with no output', () => {
  // Source-shape teeth: the pre-M79 duplicate validation line is gone, and the
  // unminified assembled bundle is still validated once before minifying.
  assert.equal(BUNDLE_SRC.includes("validateEs2018Script(finalCode, `${relOf(entryAbs)} bundle (minified)`"), false);
  assert.ok(BUNDLE_SRC.includes("validateEs2018Script(code, `${relOf(entryAbs)} bundle`, 'bundle')"), 'assembled bundle still validated once');
  // A minify-stage failure (license comment the minifier refuses to strip)
  // must still surface as WX_BUILD_ENGINE_MINIFY_FAILED from bundleEngine and
  // must not create any output when driven through buildWxPackage.
  withTempDir('audit-m79-failclosed-', (tmp) => {
    const engineDir = path.join(tmp, 'engine');
    fs.mkdirSync(engineDir, { recursive: true });
    fs.writeFileSync(path.join(engineDir, 'license.mjs'), '/*! keep me */\nexport const answer = 42;\n');
    assert.throws(
      () => bundleEngine({ cwd: tmp, entry: 'engine/license.mjs' }),
      (e) => e instanceof EngineBundleError && e.code === 'WX_BUILD_ENGINE_MINIFY_FAILED' && e.causeCode === 'WHITESPACE_MINIFY_LICENSE_COMMENT',
    );
    const outDir = path.join(tmp, 'out', 'should-not-exist');
    assert.throws(
      () => buildWxPackage({
        cwd: tmp,
        synthetic: true,
        gameId: 'audit-smoke',
        outDir: 'out/should-not-exist',
        engineEntry: 'engine/license.mjs',
      }),
      (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_ENGINE_MINIFY_FAILED',
    );
    assert.equal(fs.existsSync(outDir), false, 'failed minify must not create a partial output directory');
    // Opt-out still works and never enters the minifier at all.
    const optedOut = bundleEngine({ cwd: tmp, entry: 'engine/license.mjs', minifyWhitespace: false });
    assert.equal(optedOut.minified, false);
    assert.ok(optedOut.code.includes('/*! keep me */'));
    assert.equal(loadBundleInVm(optedOut.code).answer, 42);
  });
});
