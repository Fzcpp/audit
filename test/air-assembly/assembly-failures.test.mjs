import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { validateDiagnosticsSnapshot } from '../../src/air-contracts/diagnostics-contract.mjs';
import { createBrowserHost } from '../../src/air-platform/browser-host.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { browserBootstrapAir1 } from '../../src/air-assembly/browser-bootstrap.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { parseCssTextToRules } from '../../src/air-assembly/css-text.mjs';
import * as assemblyErrors from '../../src/air-assembly/errors.mjs';
import * as assemblyModule from '../../src/air-assembly/assembly.mjs';
import * as cssTextModule from '../../src/air-assembly/css-text.mjs';
import * as browserBootstrapModule from '../../src/air-assembly/browser-bootstrap.mjs';
import * as fontEngineModule from '../../src/air-assembly/font-engine.mjs';
import * as texturePipelineModule from '../../src/air-assembly/texture-pipeline.mjs';
import * as platformViewModule from '../../src/air-assembly/platform-view.mjs';
import {
  createAir1RuntimeAssembly,
  createFakePlatform,
  createFakeBrowserEnv,
  createMockGL2,
  readFontShaperWasm,
  drainFrames,
  decodeNewInstances,
  colorMatches,
  assertClose,
  NO_DEFAULT_UNIFIED_CORE,
} from './helpers.mjs';
import { loadTestUnifiedCoreV4 } from './real-core-test-helper.mjs';

const WASM = readFontShaperWasm();
const EMPTY_RULES = bakeCssTextsToPrecompiledTable([]).bytes;

function unifiedCoreBinding() {
  const core = loadTestUnifiedCoreV4();
  return { exports: core.exports, memory: core.memory };
}

function expectAssemblyError(fn, code, messagePattern = null) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'expected an error to be thrown');
  assert.equal(caught.name, 'AirAssemblyError', `expected AirAssemblyError, got ${caught.name}: ${caught.message}`);
  assert.equal(caught.code, code, `expected code ${code}, got ${caught.code}: ${caught.message}`);
  if (messagePattern) assert.match(caught.message, messagePattern);
  return caught;
}

test('invalid options and missing or incomplete platform fail closed with structured codes', () => {
  expectAssemblyError(() => createAir1RuntimeAssembly(null), AIR_ASSEMBLY_ERROR.INVALID_OPTIONS);
  expectAssemblyError(() => createAir1RuntimeAssembly([]), AIR_ASSEMBLY_ERROR.INVALID_OPTIONS);
  expectAssemblyError(() => createAir1RuntimeAssembly({}), AIR_ASSEMBLY_ERROR.PLATFORM_REQUIRED);
  expectAssemblyError(() => createAir1RuntimeAssembly({ platform: 'nope' }), AIR_ASSEMBLY_ERROR.PLATFORM_INVALID);
  const err = expectAssemblyError(
    () => createAir1RuntimeAssembly({ platform: { getScreenCanvas() {}, getWebGL2Context() {} } }),
    AIR_ASSEMBLY_ERROR.PLATFORM_INVALID,
    /missing required method/,
  );
  assert.ok(Array.isArray(err.details.missing));
  assert.ok(err.details.missing.includes('getViewport'));
  assert.ok(err.details.missing.includes('rasterizeGlyph'));
  assert.ok(err.details.missing.includes('fetchBytes'));
  assert.ok(err.details.missing.includes('createDocumentShim'));
});

test('option validation rejects bad html, cssTexts, viewport and composite shapes', () => {
  const platform = createFakePlatform({});
  const base = { platform, shaperWasmBytes: WASM, precompiledRules: EMPTY_RULES };
  expectAssemblyError(() => createAir1RuntimeAssembly({ ...base, html: 42 }), AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, /html/);
  expectAssemblyError(() => createAir1RuntimeAssembly({ ...base, cssTexts: '.a{color:red}' }), AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, /cssTexts/);
  expectAssemblyError(() => createAir1RuntimeAssembly({ ...base, cssTexts: ['ok', 7] }), AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, /cssTexts\[1\]/);
  expectAssemblyError(() => createAir1RuntimeAssembly({ ...base, viewport: { width: 0, height: 10, dpr: 1 } }), AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, /viewport/);
  expectAssemblyError(() => createAir1RuntimeAssembly({ ...base, viewport: { width: 100, height: 10, dpr: -1 } }), AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, /dpr/);
  expectAssemblyError(() => createAir1RuntimeAssembly({ ...base, viewport: () => null }), AIR_ASSEMBLY_ERROR.INVALID_OPTIONS);
  expectAssemblyError(() => createAir1RuntimeAssembly({ ...base, composite: {} }), AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, /composite/);
});

test('missing unified-core font binding or invalid shaper source fails closed before creating GL resources', () => {
  const platform = createFakePlatform({});
  const styleKernel = unifiedCoreBinding();
  const noCore = { ...NO_DEFAULT_UNIFIED_CORE, styleKernel };
  expectAssemblyError(
    () => createAir1RuntimeAssembly({ ...noCore, platform, html: '<div></div>', precompiledRules: EMPTY_RULES }),
    AIR_ASSEMBLY_ERROR.SHAPER_REQUIRED,
  );
  // Legacy standalone shaper wasm keys are ignored: they never supply a shaper source,
  // so the same fail-closed SHAPER_REQUIRED path still fires.
  expectAssemblyError(
    () => createAir1RuntimeAssembly({ ...noCore, platform, html: '<div></div>', shaperWasmBytes: new Uint8Array(0), precompiledRules: EMPTY_RULES }),
    AIR_ASSEMBLY_ERROR.SHAPER_REQUIRED,
  );
  expectAssemblyError(
    () => createAir1RuntimeAssembly({ ...noCore, platform, html: '<div></div>', shaperWasmBytes: new Uint8Array([1, 2, 3, 4]), precompiledRules: EMPTY_RULES }),
    AIR_ASSEMBLY_ERROR.SHAPER_REQUIRED,
  );
  // A unified-core font binding advertising the FONT namespace with missing fs_* exports
  // fails closed with SHAPER_FAILED and preserves the original cause.
  const badFontExports = { ...styleKernel.exports };
  delete badFontExports.fs_parse_face;
  const err = expectAssemblyError(
    () => createAir1RuntimeAssembly({
      ...noCore,
      platform,
      html: '<div></div>',
      precompiledRules: EMPTY_RULES,
      unifiedCore: { exports: badFontExports, memory: styleKernel.memory },
    }),
    AIR_ASSEMBLY_ERROR.SHAPER_FAILED,
  );
  assert.ok(err.details && Array.isArray(err.details.missing) && err.details.missing.includes('fs_parse_face'), 'shaper error names the missing unified-core exports');
  assert.equal(platform.__state.published.length, 0);
});

test('invalid fontBytes fails closed with FONT_OPEN_FAILED', () => {
  const platform = createFakePlatform({});
  const err = expectAssemblyError(
    () => createAir1RuntimeAssembly({
      platform,
      html: '<div></div>',
      shaperWasmBytes: WASM,
      fontBytes: new Uint8Array(128).fill(7),
      precompiledRules: EMPTY_RULES,
    }),
    AIR_ASSEMBLY_ERROR.FONT_OPEN_FAILED,
  );
  assert.ok(err.cause instanceof Error, 'font open error preserves original cause');
});

test('null WebGL2 context and platform WebGL2 errors map to WEBGL2_UNAVAILABLE', () => {
  const nullPlatform = createFakePlatform({ getWebGL2Context: () => null });
  const err1 = expectAssemblyError(
    () => createAir1RuntimeAssembly({ platform: nullPlatform, html: '<div></div>', shaperWasmBytes: WASM, precompiledRules: EMPTY_RULES }),
    AIR_ASSEMBLY_ERROR.WEBGL2_UNAVAILABLE,
    /WebGL2/,
  );
  assert.equal(err1.cause, undefined);

  const throwPlatform = createFakePlatform({
    getWebGL2Context() {
      throw new Error('WebGL2 required: no fallback');
    },
  });
  const err2 = expectAssemblyError(
    () => createAir1RuntimeAssembly({ platform: throwPlatform, html: '<div></div>', shaperWasmBytes: WASM, precompiledRules: EMPTY_RULES }),
    AIR_ASSEMBLY_ERROR.WEBGL2_UNAVAILABLE,
    /WebGL2 required: no fallback/,
  );
  assert.ok(err2.cause instanceof Error);
});

test('texture manager failure and renderer failure surface structured errors', () => {
  const badGlPlatform = createFakePlatform({ getWebGL2Context: () => ({}) });
  const err1 = expectAssemblyError(
    () => createAir1RuntimeAssembly({ platform: badGlPlatform, html: '<div></div>', shaperWasmBytes: WASM, precompiledRules: EMPTY_RULES }),
    AIR_ASSEMBLY_ERROR.TEXTURE_MANAGER_FAILED,
  );
  assert.ok(err1.cause instanceof Error);

  const gl = createMockGL2({});
  gl.createShader = () => {
    throw new Error('mock shader failure');
  };
  const badRendererPlatform = createFakePlatform({ getWebGL2Context: () => gl });
  const err2 = expectAssemblyError(
    () => createAir1RuntimeAssembly({ platform: badRendererPlatform, html: '<div></div>', shaperWasmBytes: WASM, precompiledRules: EMPTY_RULES }),
    AIR_ASSEMBLY_ERROR.RENDERER_FAILED,
    /mock shader failure/,
  );
  assert.ok(err2.cause instanceof Error);
});

test('rasterizeMissingGlyphs:false fails the frame closed on visible text with diagnostics', () => {
  const platform = createFakePlatform({});
  const handle = createAir1RuntimeAssembly({
    platform,
    html: '<div style="font-size:20px;color:#fff;width:200px;height:40px">A</div>',
    shaperWasmBytes: WASM,
    rasterizeMissingGlyphs: false,
    precompiledRules: EMPTY_RULES,
  });
  try {
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, false);
    assert.equal(result.phase, 'build');
    assert.match(result.error, /AIR_RUNTIME_GLYPHS_UNAVAILABLE/);
    const snapshot = handle.diagnostics();
    assert.deepEqual(validateDiagnosticsSnapshot(snapshot), { ok: true, errors: [] });
    assert.equal(snapshot.ready, false);
    assert.equal(snapshot.error, result.error);
    assert.equal(snapshot.errorCount, 1);
    assert.equal(platform.__state.rasterizeCalls.length, 0);
  } finally {
    handle.dispose();
  }
});

test('rasterizer returning no glyph fails the frame closed instead of blank green', () => {
  const platform = createFakePlatform({ rasterizeGlyph: () => null });
  const handle = createAir1RuntimeAssembly({
    platform,
    html: '<div style="font-size:20px;color:#fff;width:200px;height:40px">AB</div>',
    shaperWasmBytes: WASM,
    precompiledRules: EMPTY_RULES,
  });
  try {
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, false);
    assert.match(result.error, /glyph/i);
    assert.equal(handle.diagnostics().ready, false);
    assert.equal(handle.atlas.getStats().glyphCount, 0);
  } finally {
    handle.dispose();
  }
});

test('browserBootstrapAir1 requires injected env or prebuilt host and validates the host contract', () => {
  expectAssemblyError(() => browserBootstrapAir1(null), AIR_ASSEMBLY_ERROR.INVALID_OPTIONS);
  expectAssemblyError(
    () => browserBootstrapAir1({ html: '<div></div>', shaperWasmBytes: WASM, precompiledRules: EMPTY_RULES }),
    AIR_ASSEMBLY_ERROR.BROWSER_ENV_REQUIRED,
    /options\.env/,
  );
  const err = expectAssemblyError(
    () => browserBootstrapAir1({ host: { getScreenCanvas() {} }, shaperWasmBytes: WASM }),
    AIR_ASSEMBLY_ERROR.PLATFORM_INVALID,
    /missing required method/,
  );
  assert.ok(err.details.missing.includes('createDocumentShim'));
  const fake = createFakeBrowserEnv({});
  expectAssemblyError(
    () => browserBootstrapAir1({ env: fake.env, viewport: { width: -5, height: 10 }, shaperWasmBytes: WASM, precompiledRules: EMPTY_RULES }),
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
  );
});

test('browserBootstrapAir1 renders through the browser host shell and publishes diagnostics', () => {
  const fake = createFakeBrowserEnv({ width: 640, height: 480, dpr: 1 });
  const fetchCalls = [];
  const handle = browserBootstrapAir1({
    env: fake.env,
    unifiedCore: unifiedCoreBinding(),
    html: '<div style="width:100%;height:30px;background:#123456"></div>',
    viewport: { width: 320, height: 240, dpr: 1 },
    shaperWasmBytes: WASM,
    precompiledRules: EMPTY_RULES,
    fetchBytes: (url) => {
      fetchCalls.push(url);
      return Promise.resolve(new Uint8Array([4, 5, 6]));
    },
  });
  try {
    assert.ok(handle.host, 'handle.host exposed');
    assert.equal(handle.env, fake.env);
    assert.equal(handle.platform.getViewport().width, 320);
    assert.equal(fake.record.createdTags.filter((t) => t === 'canvas').length, 1);
    assert.equal(fake.env.document.body.children.length, 1);
    assert.equal(fake.env.document.body.children[0].id, 'air-canvas');
    assert.equal(fake.record.getContextCalls[0].type, 'webgl2');
    const drained = fake.drainBrowserFrames();
    assert.ok(drained.steps >= 1);
    const audit = fake.env.globalThis.__audit;
    assert.ok(audit, 'diagnostics published to host global audit slot');
    assert.deepEqual(validateDiagnosticsSnapshot(audit), { ok: true, errors: [] });
    assert.equal(audit.ready, true);
    assert.ok(audit.drawCalls >= 1);
    const instances = decodeNewInstances(fake.gl);
    assert.equal(instances.length, 1);
    assertClose(assert, instances[0].posSize[2], 320);
    assertClose(assert, instances[0].posSize[3], 30);
    assert.ok(handle.platform.fetchBytes('/asset.bin') instanceof Promise);
    assert.deepEqual(fetchCalls, ['/asset.bin']);
  } finally {
    handle.dispose();
  }
});

test('browserBootstrapAir1 surfaces WebGL2 absence as WEBGL2_UNAVAILABLE', () => {
  const fake = createFakeBrowserEnv({ webgl2: null });
  const err = expectAssemblyError(
    () => browserBootstrapAir1({
      env: fake.env,
      unifiedCore: unifiedCoreBinding(),
      html: '<div></div>',
      shaperWasmBytes: WASM,
      precompiledRules: EMPTY_RULES,
    }),
    AIR_ASSEMBLY_ERROR.WEBGL2_UNAVAILABLE,
    /WebGL2 required: no fallback/,
  );
  assert.ok(err.cause instanceof Error);
  assert.equal(fake.record.getContextCalls[0].type, 'webgl2');
});

test('browserBootstrapAir1 accepts a prebuilt host without env and exposes host/backing env', () => {
  const fake = createFakeBrowserEnv({ width: 500, height: 400, dpr: 1 });
  const host = createBrowserHost(fake.env);
  const handle = browserBootstrapAir1({
    host,
    unifiedCore: unifiedCoreBinding(),
    html: '<div style="width:100%;height:10px;background:#ff0000"></div>',
    shaperWasmBytes: WASM,
    precompiledRules: EMPTY_RULES,
  });
  try {
    assert.equal(handle.host, host);
    assert.equal(handle.env, null);
    const drained = fake.drainBrowserFrames();
    assert.ok(drained.steps >= 1);
    assert.ok(fake.env.globalThis.__audit);
    assert.deepEqual(validateDiagnosticsSnapshot(fake.env.globalThis.__audit), { ok: true, errors: [] });
    const instances = decodeNewInstances(fake.gl);
    assert.equal(instances.length, 1);
    assertClose(assert, instances[0].posSize[2], 500);
    assert.ok(colorMatches(instances[0].color, [1, 0, 0, 1]));
  } finally {
    handle.dispose();
  }
});

test('concrete assembly modules export the assembly surface and CSS parser handles usable rules', () => {
  assert.equal(typeof assemblyModule.createAir1RuntimeAssembly, 'function');
  assert.equal(typeof browserBootstrapModule.browserBootstrapAir1, 'function');
  assert.equal(typeof fontEngineModule.createAssemblyFontEngine, 'function');
  assert.equal(typeof texturePipelineModule.createAssemblyTexturePipeline, 'function');
  assert.equal(typeof platformViewModule.createPlatformView, 'function');
  assert.equal(typeof platformViewModule.resolveViewportOption, 'function');
  assert.equal(typeof cssTextModule.parseCssTextToRules, 'function');
  assert.equal('compileCssTextsToRules' in cssTextModule, false, 'runtime CSS text compiler removed');
  assert.equal(typeof assemblyModule.decodePrecompiledRules, 'function');
  assert.equal(typeof assemblyModule.normalizePrecompiledRulesOption, 'function');
  assert.equal(typeof cssTextModule.collectStyleTexts, 'function');
  assert.equal(typeof assemblyErrors.AIR_ASSEMBLY_ERROR, 'object');
  assert.ok(Array.isArray(cssTextModule.BASE_HIDE_RULES));
  const parsed = parseCssTextToRules('/* c */ .a, #b { color: red !important; width: 10px; } @font-face { font-family: X; src: url(x); }');
  assert.equal(parsed.rules.length, 1);
  assert.equal(parsed.rules[0].selector, '.a, #b');
  assert.deepEqual(parsed.rules[0].declarations[0], { prop: 'color', value: 'red', important: true });
  assert.equal(parsed.skippedRules, 1);
});

// Strip comments and string/template literals so identifier scans only see executable code.
function stripNonCode(source) {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < n) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      out += "''";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

test('air-assembly source hygiene: expected modules, LF, no node imports, no DOM tokens, air-composite only in assembly', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const srcDir = path.resolve(testDir, '../../src/air-assembly');
  const files = readdirSync(srcDir).filter((f) => f.endsWith('.mjs')).sort();
  const requiredModules = [
    'assembly.mjs',
    'browser-bootstrap.mjs',
    'css-text.mjs',
    'errors.mjs',
    'font-engine.mjs',
    'platform-view.mjs',
    'texture-pipeline.mjs',
  ];
  for (const required of requiredModules) {
    assert.ok(files.includes(required), `required module ${required} must exist`);
  }
  assert.equal(readdirSync(srcDir).filter((f) => !f.endsWith('.mjs')).length, 0, 'src/air-assembly contains only .mjs modules');
  const domTokens = [
    'document', 'window', 'globalThis', 'HTMLElement', 'getComputedStyle', 'elementFromPoint',
    'MutationObserver', 'customElements', 'navigator', 'performance', 'requestAnimationFrame',
  ];
  // Scanner sanity: bare identifiers are detected, literals/comments are ignored.
  assert.match(stripNonCode('const body = document.body;'), /\bdocument\b/);
  assert.doesNotMatch(stripNonCode("const key = 'document'; // window"), /\bdocument\b|\bwindow\b/);
  for (const file of files) {
    const raw = readFileSync(path.join(srcDir, file), 'utf8');
    assert.equal(raw.includes('\r'), false, `${file} must use LF line endings`);
    assert.ok(raw.length > 0, `${file} must not be empty`);
    assert.doesNotMatch(raw, /\bfrom\s*['"]node:/, `${file} must not import node:*`);
    assert.doesNotMatch(raw, /import\s*\(\s*['"]node:/, `${file} must not dynamic import node:*`);
    assert.doesNotMatch(raw, /\brequire\s*\(/, `${file} must not call require`);
    assert.doesNotMatch(raw, /\beval\s*\(/, `${file} must not use eval`);
    assert.doesNotMatch(raw, /\bnew\s+Function\s*\(/, `${file} must not use new Function`);
    assert.doesNotMatch(raw, /\b[A-Za-z]:[\\/]/, `${file} must not hardcode drive-letter paths`);
    if (file === 'assembly.mjs') {
      assert.match(raw, /from '\.\.\/air-composite\/composite-pipeline\.mjs'/, 'assembly imports the default composite factory');
    } else {
      assert.doesNotMatch(raw, /air-composite/, `${file} must not import or reference air-composite`);
    }
    assert.doesNotMatch(raw, /tools\/air-compiler/, `${file} must not depend on tools/air-compiler`);
    assert.doesNotMatch(raw, /['"]doc['"]\s*\+\s*['"]ument['"]/, `${file} must not obfuscate host option keys with string concatenation`);
    const codeOnly = stripNonCode(raw);
    for (const token of domTokens) {
      assert.doesNotMatch(codeOnly, new RegExp(`\\b${token}\\b`), `${file} must not reference host global identifier ${token}`);
    }
    const imports = [...raw.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const spec of imports) {
      assert.ok(spec.startsWith('./') || spec.startsWith('../'), `${file} has non-relative import ${spec}`);
    }
  }
  assert.equal(files.includes('index.mjs'), false, 'the test-only index.mjs barrel must stay deleted');
  const assemblySource = readFileSync(path.join(srcDir, 'assembly.mjs'), 'utf8');
  assert.match(assemblySource, /export function createAir1RuntimeAssembly\b/, 'assembly.mjs defines the runtime factory');
  const bootstrapSource = readFileSync(path.join(srcDir, 'browser-bootstrap.mjs'), 'utf8');
  assert.match(bootstrapSource, /export function browserBootstrapAir1\b/, 'browser-bootstrap.mjs defines the browser entry');
  const errorsSource = readFileSync(path.join(srcDir, 'errors.mjs'), 'utf8');
  assert.match(errorsSource, /export const AIR_ASSEMBLY_ERROR\b/, 'errors.mjs defines the error table');
  const cssTextSource = readFileSync(path.join(srcDir, 'css-text.mjs'), 'utf8');
  assert.match(cssTextSource, /export function parseCssTextToRules\b/, 'css-text.mjs defines the CSS parser');
  for (const file of files) {
    const raw = readFileSync(path.join(srcDir, file), 'utf8');
    assert.doesNotMatch(raw, /from '\.\/render-plan\.mjs'/, `${file} must not resurrect the retired render-plan module`);
    assert.doesNotMatch(raw, /from '\.\/index\.mjs'/, `${file} must not import the deleted index barrel`);
  }
});

test('test files stay pure Node with no third-party imports', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const files = readdirSync(testDir).filter((f) => f.endsWith('.mjs')).sort();
  assert.ok(files.filter((f) => f.endsWith('.test.mjs')).length >= 3);
  for (const file of files) {
    const raw = readFileSync(path.join(testDir, file), 'utf8');
    assert.equal(raw.includes('\r'), false, `${file} must use LF line endings`);
    const imports = [...raw.matchAll(/^import[\s\S]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    for (const spec of imports) {
      const ok = spec.startsWith('node:') || spec.startsWith('../../src/air-') || spec.startsWith('./')
        || spec.startsWith('../air-compiler/') || spec.startsWith('../../tools/air-compiler/')
        || spec.startsWith('../../tools/browser-adapter/') || spec === '../../tools/air-sample-runner/browser-boot.mjs'
        || spec === '../air-style/helpers.mjs' || spec === '../air-style/helpers/kernel-test-harness.mjs'
        || spec === '../air-web-boot/helpers.mjs'
        || spec === '../../src/viewport-env/safe-area.mjs'
        || spec === '../../src/platform/wx/wx-air-boot.mjs';
      assert.ok(ok, `${file} imports disallowed module ${spec}`);
    }
  }
});

test('dispose cancels the pending scheduled frame and drained frames emit no draws', () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 100, height: 100, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    html: '<div style="width:10px;height:10px;background:#ff0000"></div>',
    shaperWasmBytes: WASM,
    precompiledRules: EMPTY_RULES,
  });
  assert.equal(platform.__state.queue.size, 1, 'init schedules one runtime frame');
  const scheduledId = platform.__state.queue.keys().next().value;
  const disposeResult = handle.dispose();
  assert.deepEqual(disposeResult, { disposed: true, alreadyDisposed: false });
  assert.ok(platform.__state.cancelledFrames.includes(scheduledId), 'dispose cancels the scheduled frame handle');
  assert.equal(platform.__state.queue.size, 0, 'no pending platform frames after dispose');
  const drawsBefore = gl.state.draws.length;
  const drained = drainFrames(platform);
  assert.equal(drained.steps, 0);
  assert.equal(gl.state.draws.length, drawsBefore, 'no draw after dispose');
  assert.equal(handle.renderFrame(1).reason, 'disposed');
});
