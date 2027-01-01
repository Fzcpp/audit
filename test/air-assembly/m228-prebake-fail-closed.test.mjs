// M228 (Phase F W3.2): runtime CSS text compilation is removed from
// air-assembly. `options.precompiledRules` is required fail-closed; non-empty
// `options.cssTexts` is rejected; the build-time baker stays the only CSS text
// compile path. Pure Node, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as assemblyModule from '../../src/air-assembly/assembly.mjs';
import * as cssTextModule from '../../src/air-assembly/css-text.mjs';
import * as errorsModule from '../../src/air-assembly/errors.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import {
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
} from './helpers.mjs';

const WASM = readFontShaperWasm();
const EMPTY_RULES_BYTES = bakeCssTextsToPrecompiledTable([]).bytes;
const CORE_V5_INSTANCE = new WebAssembly.Instance(
  new WebAssembly.Module(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))),
  {},
);
const UNIFIED_CORE_V5 = {
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
  capabilities: CORE_V5_INSTANCE.exports.air_core_capabilities() >>> 0,
};
const HTML = '<html><body><div class="x">x</div></body></html>';

function makeAssembly(extra = {}) {
  const platform = createFakePlatform({
    gl: createMockGL2({}),
    viewport: { width: 800, height: 600, dpr: 1 },
  });
  return createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: HTML,
    unifiedCore: UNIFIED_CORE_V5,
    ...extra,
  });
}

test('M228 assembly requires precompiledRules fail-closed (runtime CSS text compilation removed)', () => {
  assert.throws(
    () => makeAssembly(),
    (err) => {
      assert.equal(err.name, 'AirAssemblyError');
      assert.equal(err.code, AIR_ASSEMBLY_ERROR.CSS_TEXT_INVALID);
      assert.match(err.message, /precompiledRules.*required/i);
      assert.match(err.message, /CSS text compilation is removed/i);
      return true;
    },
  );
  assert.throws(
    () => makeAssembly({ cssTexts: ['.x { color: red; }'] }),
    (err) => {
      assert.equal(err.name, 'AirAssemblyError');
      assert.equal(err.code, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS);
      assert.match(err.message, /cssTexts is no longer supported/i);
      return true;
    },
  );
});

test('M228 non-empty cssTexts is rejected even when precompiledRules is supplied; empty cssTexts stays valid', () => {
  const table = EMPTY_RULES_BYTES;
  assert.throws(
    () => makeAssembly({ precompiledRules: table, cssTexts: ['.x { color: red; }'] }),
    (err) => err.name === 'AirAssemblyError' && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
  );
  // Shape validation for invalid cssTexts shapes still fails with INVALID_OPTIONS.
  assert.throws(
    () => makeAssembly({ precompiledRules: table, cssTexts: '.x{}' }),
    (err) => err.name === 'AirAssemblyError' && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
  );
  assert.throws(
    () => makeAssembly({ precompiledRules: table, cssTexts: ['ok', 7] }),
    (err) => err.name === 'AirAssemblyError' && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
  );
  // Empty cssTexts + APR1 rule bytes succeeds and exposes precompiled stats.
  const handle = makeAssembly({ precompiledRules: table, cssTexts: [] });
  try {
    const css = handle.getStats().css;
    assert.equal(css.precompiled, true);
    assert.equal(css.sourceCount, 0);
    assert.equal(css.ruleCount, 0);
  } finally {
    handle.dispose();
  }
});

test('M228 concrete assembly exports: compileCssTextsToRules removed, parse/bake/decode surfaces kept', () => {
  assert.equal('compileCssTextsToRules' in cssTextModule, false);
  assert.equal('compileCssTextsToRules' in assemblyModule, false);
  assert.equal(typeof cssTextModule.parseCssTextToRules, 'function');
  assert.equal(typeof cssTextModule.parseCssDeclarations, 'function');
  assert.equal(typeof cssTextModule.splitTopLevelCss, 'function');
  assert.equal(typeof cssTextModule.collectStyleTexts, 'function');
  assert.equal(typeof assemblyModule.decodePrecompiledRules, 'function');
  assert.equal(typeof assemblyModule.normalizePrecompiledRulesOption, 'function');
  assert.ok(Array.isArray(cssTextModule.BASE_HIDE_RULES));
  assert.equal(typeof errorsModule.AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, 'string');
});

test('M228 source hygiene: no runtime CSS text compile path in air-assembly or air-webhost', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const srcDirs = [
    resolve(here, '../../src/air-assembly'),
    resolve(here, '../../src/air-webhost'),
  ];
  const forbidden = [
    /compileCssTextsToRules/,
    /from\s+['"][^'"]*air-assembly\/css-text\.mjs['"]/,
  ];
  for (const dir of srcDirs) {
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.mjs'))) {
      const text = readFileSync(join(dir, file), 'utf8');
      assert.equal(text.includes('\r'), false, `${file} must use LF`);
      if (dir.endsWith('air-webhost') && file === 'host.mjs') {
        // host.mjs must not import the CSS text parser at all any more.
        assert.equal(/air-assembly\/css-text\.mjs/.test(text), false, 'host.mjs must not import css-text.mjs');
      }
      assert.equal(forbidden[0].test(text), false, `${file} must not reference compileCssTextsToRules`);
      if (file !== 'css-text.mjs') {
        // Other assembly modules may import css-text only for parse helpers /
        // BASE_HIDE_RULES; they must not import the removed compiler.
        assert.equal(/compileCssTextsToRules/.test(text), false, `${file} must not call compileCssTextsToRules`);
      }
    }
  }
  const cssText = readFileSync(resolve(here, '../../src/air-assembly/css-text.mjs'), 'utf8');
  assert.equal(/export\s+function\s+compileCssTextsToRules/.test(cssText), false, 'css-text.mjs compile entry removed');
  const hostText = readFileSync(resolve(here, '../../src/air-webhost/host.mjs'), 'utf8');
  assert.equal(/compileCssTextsToRules/.test(hostText), false, 'host.mjs must not compile CSS text');
  assert.equal(/setComputedCssTexts/.test(hostText), false, 'setComputedCssTexts removed');
});

test('M228 build-time baker remains the CSS text compile tool', async () => {
  const baker = await import('../../tools/air-compiler/bake-rules.mjs');
  const baked = baker.bakeCssTextsToPrecompiledTable(['.x { color: #00ff00; width: 42px; }']);
  assert.equal(baked.ruleCount, 1);
  assert.equal(baked.table.rules.length, 1);
  assert.equal(typeof baker.bakeCssTextsToPrecompiled, 'function');
  const bytes = await baker.bakeCssTextsToPrecompiled(['.x { color: #00ff00; }']);
  assert.ok(bytes instanceof Uint8Array && bytes.byteLength > 16);
  const decoded = assemblyModule.decodePrecompiledRules(bytes);
  assert.equal(decoded.rules.length, 1);
  // The baked APR1 bytes feed the assembly directly (decoded tables have no
  // runtime encoder in kernel style mode).
  const handle = makeAssembly({ precompiledRules: bytes });
  try {
    assert.equal(handle.getStats().css.ruleCount, 1);
  } finally {
    handle.dispose();
  }
});
