import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as webhostHost from '../../src/air-webhost/host.mjs';
import * as webhostComputedStyle from '../../src/air-webhost/computed-style.mjs';
import * as webhostUrl from '../../src/air-webhost/url.mjs';
import * as webhostLocation from '../../src/air-webhost/location.mjs';
import * as webhostHistory from '../../src/air-webhost/history.mjs';
import * as webhostStorage from '../../src/air-webhost/storage.mjs';
import * as webhostMedia from '../../src/air-webhost/media.mjs';
import * as webhostResizeObserver from '../../src/air-webhost/resize-observer.mjs';
import * as webhostTimers from '../../src/air-webhost/timers.mjs';
import * as webhostConsole from '../../src/air-webhost/console.mjs';
import * as webhostEvents from '../../src/air-webhost/events.mjs';
import * as webhostScripts from '../../src/air-webhost/scripts.mjs';
import * as webhostModules from '../../src/air-webhost/modules.mjs';

const air = Object.freeze({
  ...webhostHost,
  ...webhostComputedStyle,
  ...webhostUrl,
  ...webhostLocation,
  ...webhostHistory,
  ...webhostStorage,
  ...webhostMedia,
  ...webhostResizeObserver,
  ...webhostTimers,
  ...webhostConsole,
  ...webhostEvents,
  ...webhostScripts,
  ...webhostModules,
});

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(here, '../../src/air-webhost');

const expectedSrcFiles = [
  'computed-style.mjs',
  'console.mjs',
  'events.mjs',
  'history.mjs',
  'host.mjs',
  'location.mjs',
  'media.mjs',
  'modules.mjs',
  'resize-observer.mjs',
  'scripts.mjs',
  'storage.mjs',
  'timers.mjs',
  'url.mjs',
];

const expectedExports = [
  'createAirWebHost',
  'createComputedStyleService',
  'ComputedStyleSnapshot',
  'COMPUTED_STYLE_PROPERTIES',
  'COMPUTED_STYLE_INITIAL_VALUES',
  'parseUrl',
  'resolveUrl',
  'defaultBaseHref',
  'VURLSearchParams',
  'createLocation',
  'createHistory',
  'createMemoryStorage',
  'resolveLocalStorage',
  'resolveSessionStorage',
  'createMediaTracker',
  'createResizeObserverService',
  'createPlatformTimerQueue',
  'createTimerService',
  'createHostConsole',
  'VCustomEvent',
  'VErrorEvent',
  'bindWindowEventTarget',
  'collectScriptElements',
  'createScriptRunner',
  'createSyntheticModuleForNamespace',
  'decodeUtf8Bytes',
  'detectModuleImportsExports',
  'MODULE_RUNTIME_KEY',
  'MODULE_ERROR_CODES',
  'resolveModuleSpecifier',
  'transformModuleSource',
];

function readAllSources() {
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

test('air-webhost source and test files exist and are LF normalized', () => {
  const names = readdirSync(srcDir).filter((f) => f.endsWith('.mjs')).sort();
  assert.deepEqual(names, expectedSrcFiles);
  for (const name of names) {
    const text = readFileSync(join(srcDir, name), 'utf8');
    assert.equal(text.includes('\r'), false, `${name} must use LF line endings`);
    assert.ok(text.length > 0, `${name} must not be empty`);
  }
  const testNames = readdirSync(here).filter((f) => f.endsWith('.mjs')).sort();
  assert.ok(testNames.length >= 4, `expected >=4 test modules, got ${testNames.length}`);
  for (const name of testNames) {
    const text = readFileSync(join(here, name), 'utf8');
    assert.equal(text.includes('\r'), false, `test/${name} must use LF line endings`);
  }
});

test('air-webhost sources stay browser-safe: zero node: imports, host globals or codegen', () => {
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
    [/\bHTMLElement\b/, 'HTMLElement'],
    // M903: the computed-style surface is implemented in computed-style.mjs
    // (bare `getComputedStyle` is forbidden only as an ambient host global;
    // the host property name, the service method and its internal function
    // declaration are the sanctioned surface).
    [/(?<![\w$.])getComputedStyle\s*\(/, 'bare getComputedStyle call'],
    [/elementFromPoint/, 'elementFromPoint'],
    [/MutationObserver/, 'MutationObserver'],
    [/IntersectionObserver/, 'IntersectionObserver'],
    [/customElements/, 'customElements'],
    [/(?<![\w$.])AbortController\b/, 'AbortController'],
    [/(?<![\w$.])AbortSignal\b/, 'AbortSignal'],
    [/TextDecoder|TextEncoder/, 'text codec globals'],
    [/(?<![\w$.])Date\s*[.[(]/, 'Date global'],
    [/process\.exit/, 'process exit'],
    [/playwright/, 'playwright'],
  ];
  const files = readAllSources();
  assert.ok(files.length >= 10);
  for (const { name, text } of files) {
    assert.equal(/[A-Za-z]:[/\\]/.test(text), false, `${name} must not contain drive-letter or scheme literals`);
    const code = stripCommentsAndStrings(text);
    for (const [pattern, label] of forbidden) {
      assert.equal(pattern.test(code), false, `${name} must not use ${label}`);
    }
    for (const match of text.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
      const spec = match[1];
      const allowed = spec.startsWith('./')
        || spec.startsWith('../air-vnode/')
        || spec.startsWith('../air-contracts/')
        || spec.startsWith('../air-style/')
        || spec.startsWith('../air-assembly/')
        || spec.startsWith('../viewport-env/');
      assert.ok(allowed, `${name} has disallowed relative import ${spec}`);
    }
  }
});

test('air-webhost modules export the documented surface without host access on import', () => {
  for (const name of expectedExports) {
    assert.ok(name in air, `missing export ${name}`);
  }
  assert.equal(typeof air.createAirWebHost, 'function');
  assert.equal(typeof air.detectModuleImportsExports, 'function');
  assert.equal(typeof air.decodeUtf8Bytes, 'function');
});
