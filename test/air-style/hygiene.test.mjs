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
      // M163: SYSTEM_COLORS contains the CSS system color named
      // 'window'/'windowtext' — legitimate color-keyword data, not the
      // host global. Strip quoted string literals before this scan (same
      // approach as air-vnode hygiene) so keyword data does not trip the
      // global-usage ban while bare global references still fail.
      const code = f === 'values.mjs'
        ? text.replace(/'(?:\\.|[^'\\\n])*'/g, "''").replace(/"(?:\\.|[^"\\\n])*"/g, '""')
        : text;
      assert.equal(code.includes(bad), false, `${f} contains forbidden token ${JSON.stringify(bad)}`);
    }
  }
  // Teeth: the stripped scan must still catch a bare host-global reference.
  const probe = `const x = ${['win', 'dow'].join('')}.innerWidth;`;
  const probeCode = probe.replace(/'(?:\\.|[^'\\\n])*'/g, "''").replace(/"(?:\\.|[^"\\\n])*"/g, '""');
  assert.equal(probeCode.includes(['win', 'dow'].join('')), true);
});

test('air-style index exposes the public API', () => {
  for (const name of expectedExports) {
    assert.ok(name in air, `missing export ${name}`);
  }
  assert.equal(typeof air.StyleResolver, 'function');
  assert.equal(typeof air.parseSelectorList, 'function');
});
