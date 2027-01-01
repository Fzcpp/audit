import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(here, '..', '..', 'src', 'air-canvas-host');
const testDir = here;
function hasDrivePath(text) {
  return text.split('\n').some((line) => /^['"`\s]*[A-Za-z]:[/\\]/.test(line));
}

function listMjs(dir) {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.mjs'))
    .sort()
    .map((name) => join(dir, name));
}

function stripCommentsAndStrings(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``');
}

test('air-canvas-host src modules have zero node: imports, bare DOM globals, eval/new Function, drive paths, and use LF', () => {
  const files = listMjs(srcDir);
  assert.ok(files.length >= 3, 'expected canvas-backend, texture-presenter, errors modules');

  const forbiddenPatterns = [
    /(?:from|import)\s*['"]node:/,
    /import\s*\(\s*['"]node:/,
    /\brequire\s*\(/,
    /\beval\s*\(/,
    /new\s+Function\s*\(/,
    /(?<![\w$.])document\s*[.[]/,
    /(?<![\w$.])window\s*[.[]/,
    /(?<![\w$.])OffscreenCanvas\b/,
    /\bHTMLElement\b/,
    /\bHTMLCanvasElement\b/,
    /\bgetComputedStyle\s*\(/,
    /\belementFromPoint\s*\(/,
    /\bMutationObserver\b/,
    /\bcustomElements\b/,
    /(?<![\w$.])navigator\s*[.[]/,
    /(?<![\w$.])requestAnimationFrame\s*\(/,
    /(?<![\w$.])Image\s*\(/,
    /\bprocess\s*\.\s*(?:exit|env)\b/,
    /\bBuffer\b/,
  ];

  // Every cross-layer import must hit this exact allowlist: local modules,
  // the contracts/texture leaves, and the value-core adapter bridge (lazy
  // kernel parseColor when a provider is bound). Any other dependency,
  // including a renamed external value parser, is rejected.
  const allowedSpecifiers = new Set([
    './errors.mjs',
    './canvas-backend.mjs',
    './texture-presenter.mjs',
    '../air-contracts/instance-layout.mjs',
    '../air-texture/texture-manager.mjs',
    '../air-style/value-core-adapter.mjs',
  ]);
  const isAllowedSpecifier = (spec) => allowedSpecifiers.has(spec);
  assert.equal(
    isAllowedSpecifier('./evil-external-value-parser.mjs'),
    false,
    'allowlist predicate must reject an external value parser specifier',
  );
  assert.equal(isAllowedSpecifier('../air-style/legacy-values-parser.mjs'), false);

  for (const file of files) {
    const raw = readFileSync(file, 'utf8');
    assert.equal(raw.includes('\r'), false, `${file} must use LF line endings`);
    assert.equal(hasDrivePath(raw), false, `${file} must not hardcode drive-letter paths`);
    const forbiddenAutomation = new RegExp(['play' + 'wright', 'pup' + 'peteer'].join('|'));
    assert.equal(forbiddenAutomation.test(raw), false, `${file} must not reference browser automation libraries`);

    const code = stripCommentsAndStrings(raw);
    for (const pattern of forbiddenPatterns) {
      assert.equal(pattern.test(code), false, `${file} must not match ${pattern}`);
    }

    for (const m of raw.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      const spec = m[1];
      assert.ok(isAllowedSpecifier(spec), `${file} has disallowed import "${spec}"`);
    }
  }
});

test('air-canvas-host test files have LF endings, no third-party browser packages, eval or drive paths', () => {
  const files = listMjs(testDir);
  assert.ok(files.length >= 4, 'expected backend, presenter and hygiene tests plus helpers');
  for (const file of files) {
    const raw = readFileSync(file, 'utf8');
    assert.equal(raw.includes('\r'), false, `${file} must use LF line endings`);
    assert.equal(raw.includes('eval' + '('), false, `${file} must not contain eval literal`);
    assert.equal(/new\s+Function\s*\(/.test(raw), false, `${file} must not use new Function`);
    const forbiddenPkgs = new RegExp(['play' + 'wright', 'pup' + 'peteer', 'png' + 'js'].join('|'));
    assert.equal(forbiddenPkgs.test(raw), false, `${file} must not use third-party browser/png packages`);
    assert.equal(hasDrivePath(raw), false, `${file} must not hardcode drive-letter paths`);
    for (const m of raw.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      const spec = m[1];
      assert.ok(
        spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('node:'),
        `${file} has disallowed import ${spec}`,
      );
      if (spec.startsWith('node:')) {
        assert.ok(
          ['node:test', 'node:assert/strict', 'node:fs', 'node:path', 'node:url', 'node:os'].includes(spec),
          `${file} imports disallowed builtin ${spec}`,
        );
      }
    }
  }
});

test('canvas-backend, texture-presenter and errors modules export createCanvasBackend, createCanvasTexturePresenter and error codes with zero side effects', async () => {
  const backendNs = await import(pathToFileURL(join(srcDir, 'canvas-backend.mjs')).href);
  const presenterNs = await import(pathToFileURL(join(srcDir, 'texture-presenter.mjs')).href);
  const errorsNs = await import(pathToFileURL(join(srcDir, 'errors.mjs')).href);
  assert.equal(typeof backendNs.createCanvasBackend, 'function');
  assert.equal(typeof presenterNs.createCanvasTexturePresenter, 'function');
  assert.equal(typeof errorsNs.CANVAS_HOST_ERROR_CODES, 'object');
  assert.ok(Object.isFrozen(errorsNs.CANVAS_HOST_ERROR_CODES));
  assert.equal(typeof presenterNs.PRESENTER_ORIENTATION, 'object');
  assert.equal(backendNs.CANVAS_DEFAULT_WIDTH, 300);
  assert.equal(backendNs.CANVAS_DEFAULT_HEIGHT, 150);

  const backend = backendNs.createCanvasBackend({ createHostCanvas: (w, h) => ({ width: w, height: h, getContext: () => ({}) }) });
  assert.equal(typeof backend.getContext, 'function');
  assert.equal(typeof backend.toDataURL, 'function');
});
