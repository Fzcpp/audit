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

// M372: host globals are identifier-shaped tokens, so match them only at
// identifier boundaries. Prose such as a comment saying `documented` must not
// trip the `document` ban, while bare references (`document.body`,
// `const window = ...`) still fail. Punctuation-bearing tokens (import
// specifiers, call syntax, absolute drive paths) remain substring matches.
const identifierToken = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const forbiddenPatterns = forbidden.map((token) => ({
  token,
  pattern: identifierToken.test(token)
    ? new RegExp(`(?<![A-Za-z0-9_$])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_$])`)
    : null,
}));

function containsForbiddenToken(text, token) {
  const entry = forbiddenPatterns.find((item) => item.token === token);
  if (entry && entry.pattern !== null) return entry.pattern.test(text);
  return text.includes(token);
}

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
      // M163/VALTAB: SYSTEM_COLORS (in value-tables.mjs since the VALTAB leaf
      // extraction, re-exported by values.mjs) contains the CSS system color
      // named 'window'/'windowtext' — legitimate color-keyword data, not the
      // host global. Strip quoted string literals before this scan (same
      // approach as air-vnode hygiene) so keyword data does not trip the
      // global-usage ban while bare global references still fail.
      const code = f === 'values.mjs' || f === 'value-tables.mjs'
        ? text.replace(/'(?:\\.|[^'\\\n])*'/g, "''").replace(/"(?:\\.|[^"\\\n])*"/g, '""')
        : text;
      assert.equal(containsForbiddenToken(code, bad), false, `${f} contains forbidden token ${JSON.stringify(bad)}`);
    }
  }
  // Teeth: the stripped scan must still catch a bare host-global reference.
  const probe = `const x = ${['win', 'dow'].join('')}.innerWidth;`;
  const probeCode = probe.replace(/'(?:\\.|[^'\\\n])*'/g, "''").replace(/"(?:\\.|[^"\\\n])*"/g, '""');
  assert.equal(containsForbiddenToken(probeCode, ['win', 'dow'].join('')), true);
});

test('M372 forbidden-token scan ignores identifier substrings like documented/documentation', () => {
  const doc = ['docu', 'ment'].join('');
  const win = ['win', 'dow'].join('');
  const htmlElement = ['HTML', 'Element'].join('');
  // Regression: the M356 item 44 comment wording must not trip the host-global ban.
  const commentText = ' *   textExtras row; `wordSpacing` is a documented residual with no slot),';
  assert.equal(containsForbiddenToken(commentText, doc), false);
  assert.equal(containsForbiddenToken('documentation prose', doc), false);
  assert.equal(containsForbiddenToken('documents list', doc), false);
  assert.equal(containsForbiddenToken(`${win}ed prose`, win), false);
  assert.equal(containsForbiddenToken(`${htmlElement}s`, htmlElement), false);
  assert.equal(containsForbiddenToken('mydocument', doc), false);
  // Bare global references still fail, with or without member access.
  assert.equal(containsForbiddenToken(`${doc}.body`, doc), true);
  assert.equal(containsForbiddenToken(`const ${doc} = {};`, doc), true);
  assert.equal(containsForbiddenToken(`${win}.innerWidth`, win), true);
  assert.equal(containsForbiddenToken(`new ${htmlElement}()`, htmlElement), true);
  // Punctuation-bearing tokens keep plain substring semantics.
  assert.equal(containsForbiddenToken(`import x from '${['no', 'de:'].join('')}fs';`, ['no', 'de:'].join('')), true);
  assert.equal(containsForbiddenToken(`${['ev', 'al('].join('')}code)`, ['ev', 'al('].join('')), true);
});

test('air-style index exposes the public API', () => {
  for (const name of expectedExports) {
    assert.ok(name in air, `missing export ${name}`);
  }
  assert.equal(typeof air.StyleResolver, 'function');
  assert.equal(typeof air.parseSelectorList, 'function');
});
