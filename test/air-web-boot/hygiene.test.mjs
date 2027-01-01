import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as bootModule from '../../src/air-web-boot/boot.mjs';
import * as errorsModule from '../../src/air-web-boot/errors.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(here, '../../src/air-web-boot');

const expectedSrcFiles = [
  'boot.mjs',
  'errors.mjs',
  'gl-sources.mjs',
  'images.mjs',
  'layout.mjs',
  'platform.mjs',
  'resources.mjs',
  'scene-pass-graph.mjs',
];

const expectedBootExports = [
  'createAirGameBoot',
  'DEFAULT_MEDIA_GATE_TIMEOUT_MS',
];

const expectedErrorExports = [
  'AIR_WEB_BOOT_VERSION',
  'AIR_WEB_BOOT_ERROR',
  'AirWebBootError',
  'airWebBootError',
  'errorMessage',
  'isAirWebBootError',
];

function readSources() {
  const names = readdirSync(srcDir).filter((f) => f.endsWith('.mjs')).sort();
  return names.map((name) => ({ name, text: readFileSync(join(srcDir, name), 'utf8') }));
}

function stripCommentsAndStrings(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``');
}

test('air-web-boot sources and tests exist with LF line endings', () => {
  const names = readdirSync(srcDir).filter((f) => f.endsWith('.mjs')).sort();
  assert.deepEqual(names, expectedSrcFiles);
  for (const name of names) {
    const text = readFileSync(join(srcDir, name), 'utf8');
    assert.equal(text.includes('\r'), false, `${name} must use LF line endings`);
    assert.ok(text.length > 0, `${name} must not be empty`);
  }
  const testNames = readdirSync(here).filter((f) => f.endsWith('.mjs')).sort();
  assert.ok(testNames.length >= 5, `expected >=5 test modules, got ${testNames.length}`);
  for (const name of testNames) {
    const text = readFileSync(join(here, name), 'utf8');
    assert.equal(text.includes('\r'), false, `test/${name} must use LF line endings`);
  }
});

test('air-web-boot sources stay browser-safe: zero node: imports, host globals, codegen or drive paths', () => {
  const forbidden = [
    [/from\s+['"]node:/, 'node: import'],
    [/import\s*\(\s*['"]node:/, 'dynamic node: import'],
    [/\beval\s*\(/, 'eval call'],
    [/new\s+Function\s*\(/, 'Function constructor'],
    [/(?<![\w$.])import\s*\(/, 'dynamic import call'],
    [/(?<![\w$.])window\s*[.[]/, 'bare window global'],
    [/(?<![\w$.])document\s*[.[]/, 'bare document global'],
    [/(?<![\w$.])navigator\s*[.[]/, 'bare navigator global'],
    [/(?<![\w$.])performance\s*[.[]/, 'bare performance global'],
    [/(?<![\w$.])localStorage\s*[.[]/, 'bare localStorage global'],
    [/(?<![\w$.])console\s*[.[]/, 'bare console global'],
    [/(?<![\w$.])setTimeout\s*\(/, 'bare setTimeout'],
    [/(?<![\w$.])clearTimeout\s*\(/, 'bare clearTimeout'],
    [/(?<![\w$.])setInterval\s*\(/, 'bare setInterval'],
    [/(?<![\w$.])clearInterval\s*\(/, 'bare clearInterval'],
    [/(?<![\w$.])requestAnimationFrame\s*\(/, 'bare requestAnimationFrame'],
    [/(?<![\w$.])cancelAnimationFrame\s*\(/, 'bare cancelAnimationFrame'],
    [/(?<![\w$.])matchMedia\s*\(/, 'bare matchMedia'],
    [/(?<![\w$.])fetch\s*[.(]/, 'bare fetch global'],
    [/\bHTMLElement\b/, 'HTMLElement'],
    [/getComputedStyle/, 'getComputedStyle'],
    [/elementFromPoint/, 'elementFromPoint'],
    [/MutationObserver/, 'MutationObserver'],
    [/customElements/, 'customElements'],
    [/(?<![\w$.])AbortController\b/, 'AbortController'],
    [/(?<![\w$.])AbortSignal\b/, 'AbortSignal'],
    [/TextDecoder|TextEncoder/, 'text codec globals'],
    [/(?<![\w$.])Date\s*[.[(]/, 'Date global'],
    [/process\.exit/, 'process exit'],
    [/playwright/, 'playwright'],
  ];
  const files = readSources();
  assert.ok(files.length >= 5);
  for (const { name, text } of files) {
    assert.equal(/[A-Za-z]:[/\\]/.test(text), false, `${name} must not contain drive-letter or scheme literals`);
    assert.equal(/\r/.test(text), false, `${name} must not contain CR`);
    const code = stripCommentsAndStrings(text);
    for (const [pattern, label] of forbidden) {
      assert.equal(pattern.test(code), false, `${name} must not use ${label}`);
    }
    for (const match of text.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
      const spec = match[1];
      const allowed = spec.startsWith('./')
        || spec.startsWith('../air-vnode/')
        || spec.startsWith('../air-contracts/')
        || spec.startsWith('../air-webhost/')
        || spec.startsWith('../air-platform/')
        || spec.startsWith('../air-canvas-host/')
        || spec.startsWith('../air-input/')
        || spec.startsWith('../air-assembly/')
        || spec.startsWith('../air-style/')
        || spec.startsWith('../air-kernel-core/')
        || spec.startsWith('../air-audio/')
        || spec.startsWith('../air-composite/')
        || spec.startsWith('../air-svg/')
        || spec.startsWith('../air-runtime/render-plan-')
        || spec === '../air-render/shaders.mjs'
        || spec === '../air-render/parallel-link.mjs'
        || spec.startsWith('../viewport-env/');
      assert.ok(allowed, `${name} has disallowed relative import ${spec}`);
    }
  }
});

test('air-web-boot concrete modules (boot.mjs, errors.mjs) export the documented surface and test suite has >= 25 test cases', () => {
  assert.equal('AIR_WEB_BOOT_MODES' in bootModule, false, 'the three-mode machine enum is deleted; one unified WebGL2 path remains');
  assert.equal('AIR_WEB_BOOT_MODES' in errorsModule, false, 'the three-mode machine enum is deleted; one unified WebGL2 path remains');
  for (const name of expectedBootExports) {
    assert.ok(name in bootModule, `missing boot.mjs export ${name}`);
  }
  for (const name of expectedErrorExports) {
    assert.ok(name in errorsModule, `missing errors.mjs export ${name}`);
  }
  assert.equal(typeof bootModule.createAirGameBoot, 'function');
  assert.equal(typeof errorsModule.AirWebBootError, 'function');
  assert.equal(typeof bootModule.default, 'function');
  const testFiles = readdirSync(here).filter((f) => f.endsWith('.test.mjs')).sort();
  let declarations = 0;
  for (const file of testFiles) {
    const text = readFileSync(join(here, file), 'utf8');
    const matches = text.match(/^test\(/gm);
    declarations += matches ? matches.length : 0;
  }
  assert.ok(declarations >= 25, `expected >= 25 test declarations, got ${declarations}`);
  assert.ok(testFiles.length >= 5, `expected >= 5 test files, got ${testFiles.length}`);
});
