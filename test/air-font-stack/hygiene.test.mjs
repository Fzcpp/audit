import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as airFontStack from '../../src/air-font-stack/index.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(here, '../../src/air-font-stack');

const forbidden = [
  ['no', 'de:'].join(''),
  ['requ', 'ire('].join(''),
  ['ev', 'al('].join(''),
  ['new ', 'Fun', 'ction('].join(''),
  ['win', 'dow'].join(''),
  ['docu', 'ment'].join(''),
  ['local', 'Storage'].join(''),
  ['fetc', 'h('].join(''),
  ['D:', '/'].join(''),
];

const expectedExports = [
  'FONT_STACK_ERROR',
  'FontStackError',
  'fontStackError',
  'GENERIC_FONT_FAMILIES',
  'resolveGenericFamily',
  'parseFontFamilyList',
  'WINDOWS_FONT_CATALOG',
  'facesFromCatalog',
  'matchFontFace',
  'fontHasCodePoint',
  'createFontStack',
];

test('air-font-stack source and tests exist with LF line endings', () => {
  const srcNames = readdirSync(srcDir).filter((name) => name.endsWith('.mjs')).sort();
  assert.deepEqual(srcNames, ['index.mjs']);
  for (const name of srcNames) {
    const text = readFileSync(join(srcDir, name), 'utf8');
    assert.equal(text.includes('\r'), false, `${name} must use LF line endings`);
    assert.ok(text.length > 0);
  }
  const testNames = readdirSync(here).filter((name) => name.endsWith('.mjs')).sort();
  for (const required of ['cmap.test.mjs', 'font-fixtures.mjs', 'font-stack.test.mjs', 'hygiene.test.mjs']) {
    assert.ok(testNames.includes(required), `missing ${required}`);
  }
  for (const name of testNames) {
    const text = readFileSync(join(here, name), 'utf8');
    assert.equal(text.includes('\r'), false, `${name} must use LF line endings`);
  }
});

test('air-font-stack source stays browser-safe (no node imports, host globals or dynamic code)', () => {
  const text = readFileSync(join(srcDir, 'index.mjs'), 'utf8');
  for (const bad of forbidden) {
    assert.equal(text.includes(bad), false, `index.mjs contains forbidden token ${JSON.stringify(bad)}`);
  }
  assert.equal(/\bprocess\b/.test(text), false, 'index.mjs must not reference process');
  assert.equal(/\bBuffer\b/.test(text), false, 'index.mjs must not reference Buffer');
});

test('air-font-stack index exposes the full public API', () => {
  for (const name of expectedExports) {
    assert.ok(Object.prototype.hasOwnProperty.call(airFontStack, name), `missing export ${name}`);
  }
  for (const name of [
    'FontStackError',
    'fontStackError',
    'resolveGenericFamily',
    'parseFontFamilyList',
    'facesFromCatalog',
    'matchFontFace',
    'fontHasCodePoint',
    'createFontStack',
  ]) {
    assert.equal(typeof airFontStack[name], 'function', name);
  }
  assert.equal(Object.isFrozen(airFontStack.FONT_STACK_ERROR), true);
  assert.equal(Object.isFrozen(airFontStack.GENERIC_FONT_FAMILIES), true);
  assert.equal(Object.isFrozen(airFontStack.WINDOWS_FONT_CATALOG), true);

  const stack = airFontStack.createFontStack();
  assert.equal(typeof stack.resolveChain, 'function');
  assert.equal(typeof stack.hasCodePoint, 'function');
  assert.equal(typeof stack.forCodePoint, 'function');
  assert.ok(Array.isArray(stack.faces));
});
