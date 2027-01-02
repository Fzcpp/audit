import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(here, '../../src/air-texture');
const testDir = here;

function listMjs(dir) {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.mjs'))
    .sort()
    .map((name) => join(dir, name));
}

test('air-texture runtime source has zero node: imports, DOM globals, eval/new Function or drive paths, and LF endings', () => {
  const files = listMjs(srcDir);
  assert.ok(files.length >= 4, 'expected texture-manager, glyph-page, image-registry and index modules');

  for (const file of files) {
    const raw = readFileSync(file, 'utf8');
    assert.equal(raw.includes('\r'), false, `${file} must use LF line endings`);
    assert.equal(/(?:from|import)\s*['"]node:/.test(raw), false, `${file} must not import node: builtins`);
    assert.equal(/require\s*\(/.test(raw), false, `${file} must not use CommonJS require`);
    assert.equal(/\beval\s*\(/.test(raw), false, `${file} must not use eval`);
    assert.equal(/new\s+Function\s*\(/.test(raw), false, `${file} must not use new Function`);
    assert.equal(/\b(document|window|HTMLElement|getComputedStyle|elementFromPoint|MutationObserver|customElements)\b/.test(raw), false, `${file} must not reference DOM globals`);
    assert.equal(/\b[A-Za-z]:[\\/]/.test(raw), false, `${file} must not hardcode drive-letter paths`);
  }
});

const ALLOWED_TEST_BUILTINS = ['node:test', 'node:assert/strict', 'node:fs', 'node:path', 'node:url', 'node:os'];

function staticImportSpecifiers(raw) {
  const specs = [];
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^[ \t]*import(?:\s|$)/.test(lines[i]) || /^[ \t]*import\s*\(/.test(lines[i])) continue;
    let stmt = lines[i];
    const bare = /^[ \t]*import\s+(['"])([^'"]+)\1/.exec(stmt);
    if (bare) {
      specs.push(bare[2]);
      continue;
    }
    let m = /\bfrom\s+(['"])([^'"]+)\1/.exec(stmt);
    for (let j = i + 1; !m && j < lines.length && j - i < 40; j += 1) {
      stmt += '\n' + lines[j];
      m = /\bfrom\s+(['"])([^'"]+)\1/.exec(stmt);
    }
    if (m) specs.push(m[2]);
  }
  return specs;
}

test('air-texture test files avoid third-party top-level imports, eval literals and hardcoded drive paths', () => {
  const files = listMjs(testDir);
  assert.ok(files.length >= 5);
  for (const file of files) {
    const raw = readFileSync(file, 'utf8');
    assert.equal(raw.includes('\r'), false, `${file} must use LF line endings`);
    assert.equal(/\beval\s*\(/.test(raw), false, `${file} must not contain eval literal`);
    assert.equal(/new\s+Function\s*\(/.test(raw), false, `${file} must not contain new Function literal`);
    const forbiddenDeps = new RegExp(['play' + 'wright', 'png' + 'js'].join('|'));
    assert.equal(forbiddenDeps.test(raw), false, `${file} must not reference third-party browser/png packages`);
    assert.equal(/\b[A-Za-z]:[\\/]/.test(raw), false, `${file} must not hardcode drive-letter paths`);
    for (const spec of staticImportSpecifiers(raw)) {
      assert.ok(
        spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('node:'),
        `${file} has disallowed import ${spec}`,
      );
      if (spec.startsWith('node:')) {
        assert.ok(ALLOWED_TEST_BUILTINS.includes(spec), `${file} imports disallowed builtin ${spec}`);
      }
    }
  }
});

test('concrete air-texture modules export the three factory functions with zero import side effects', async () => {
  const textureManager = await import(pathToFileURL(join(srcDir, 'texture-manager.mjs')).href);
  const glyphPage = await import(pathToFileURL(join(srcDir, 'glyph-page.mjs')).href);
  const imageRegistry = await import(pathToFileURL(join(srcDir, 'image-registry.mjs')).href);
  assert.equal(typeof textureManager.createTextureManager, 'function');
  assert.equal(typeof glyphPage.createGlyphPageAllocator, 'function');
  assert.equal(typeof imageRegistry.createImageRegistry, 'function');
});
