import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as air from '../../src/air-style/index.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(here, '../../src/air-style');

const forbidden = [
  ['no', 'de:'].join(''),
  ['docu', 'ment'].join(''),
  ['win', 'dow'].join(''),
  ['HTML', 'Element'].join(''),
  ['getComputed', 'Style'].join(''),
  ['elementFrom', 'Point'].join(''),
  ['Mutation', 'Observer'].join(''),
  ['custom', 'Elements'].join(''),
  ['ev', 'al('].join(''),
  ['new ', 'Func', 'tion('].join(''),
  ['D', ':/'].join(''),
];

const expectedFiles = ['index.mjs', 'selector.mjs', 'values.mjs', 'resolver.mjs'];
const expectedExports = [
  'StyleResolver',
  'SelectorError',
  'parseSelectorList',
  'parseColor',
  'parseLength',
  'evaluateCalc',
  'resolveCalcLength',
  'expandShorthand',
  'resolveVars',
  'parseTransform',
  'compareSpecificity',
  'matchSelectorAst',
  'matchPseudoElementSelector',
  'normalizePseudoElement',
  'matches',
  'normalizeGridLine',
  'parseAlignmentKeyword',
  'parseClipPath',
  'parseFilterList',
  'parseFontVariantNumeric',
  'parseGridAutoFlow',
  'parseGridTrackList',
  'parseObjectPosition',
];

test('air-style source files exist and are LF normalized', () => {
  const names = readdirSync(srcDir).filter((n) => n.endsWith('.mjs')).sort();
  for (const f of expectedFiles) assert.ok(names.includes(f), `missing ${f}`);
  for (const f of names) {
    const text = readFileSync(join(srcDir, f), 'utf8');
    assert.equal(text.includes('\r'), false, `${f} must use LF line endings`);
    assert.ok(text.length > 0);
  }
  const testNames = readdirSync(here).filter((n) => n.endsWith('.mjs'));
  for (const f of testNames) {
    const text = readFileSync(join(here, f), 'utf8');
    assert.equal(text.includes('\r'), false, `${f} must use LF line endings`);
  }
});

test('air-style source stays host-neutral (no node imports, no host globals, no dynamic code)', () => {
  const names = readdirSync(srcDir).filter((n) => n.endsWith('.mjs'));
  for (const f of names) {
    const text = readFileSync(join(srcDir, f), 'utf8');
    for (const bad of forbidden) {
      assert.equal(text.includes(bad), false, `${f} contains forbidden token ${JSON.stringify(bad)}`);
    }
  }
});

test('air-style index exposes the public API', () => {
  for (const name of expectedExports) {
    assert.ok(name in air, `missing export ${name}`);
  }
  assert.equal(typeof air.StyleResolver, 'function');
  assert.equal(typeof air.parseSelectorList, 'function');
});
