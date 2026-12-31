import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as selectorMod from '../../src/air-style/selector.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import * as kernelResolverMod from '../../src/air-style/kernel-resolver.mjs';
import * as mediaQueryMod from '../../src/air-style/media-query.mjs';
import * as transformOriginMod from '../../src/air-style/transform-origin.mjs';
import * as transformPercentMod from '../../src/air-style/transform-percent.mjs';
import * as transformParseMod from '../../src/air-contracts/transform-parse.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(here, '../../src/air-style');

// Retired JS value module filename and the VALTAB leaf tables filename, built
// from parts so this test's own source never carries the legacy specifier.
const LEGACY_VALUES_FILE = ['values', 'mjs'].join('.');
const VALUE_TABLES_FILE = ['value-tables', 'mjs'].join('.');
const LEGACY_VALUES_SPEC = `'./${LEGACY_VALUES_FILE}'`;

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(
    new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url))),
  ),
  {},
).exports;
const valueCoreAdapter = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider ?? null);
});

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

// index.mjs (barrel) and resolver.mjs (retired JS engine) are scheduled for
// removal in a separate cleanup wave, so they are intentionally absent from
// this required-files list; the owning leaves below stay pinned. The retired
// legacy JS values module is already deleted and is pinned absent below.
const expectedFiles = ['selector.mjs', 'kernel-resolver.mjs'];

// Public API pinned on the real source modules each symbol is owned by (no
// barrel re-export import: consumers import the owning leaf directly).
const EXPECTED_EXPORTS_BY_MODULE = [
  ['selector.mjs', selectorMod, [
    'SelectorError',
    'parseSelectorList',
    'compareSpecificity',
    'matchSelectorAst',
    'matchPseudoElementSelector',
    'normalizePseudoElement',
    'matches',
  ]],
  ['kernel-resolver.mjs', kernelResolverMod, [
    'createStyleKernelResolver',
    'createStyleKernelResolverView',
    'STYLE_KERNEL_RESOLVER_BINDING_KEYS',
  ]],
  ['media-query.mjs', mediaQueryMod, ['matchesMedia']],
  ['transform-origin.mjs', transformOriginMod, ['parseTransformOrigin']],
  ['transform-percent.mjs', transformPercentMod, ['resolveTransformPercentMatrix']],
  ['air-contracts/transform-parse.mjs', transformParseMod, ['parseCssTransformList', 'multiplyMatrices']],
];

// Value evaluation symbols formerly pinned on the retired JS value module now
// live on the kernel adapter (ADR-030/033: no JS fallback parser).
const EXPECTED_ADAPTER_METHODS = Object.freeze([
  'parseColor',
  'parseLength',
  'evaluateCalc',
  'expandShorthand',
  'resolveVars',
  'normalizeGridLine',
  'parseAlignmentKeyword',
  'parseClipPath',
  'parseFilterList',
  'parseFontVariantNumeric',
  'parseGridAutoFlow',
  'parseGridTrackList',
  'parseObjectPosition',
]);

test('air-style source files exist and are LF normalized', () => {
  const names = readdirSync(srcDir).filter((n) => n.endsWith('.mjs')).sort();
  for (const f of expectedFiles) assert.ok(names.includes(f), `missing ${f}`);
  assert.equal(names.includes(LEGACY_VALUES_FILE), false, 'legacy JS values module must stay deleted');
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
      // M163/VALTAB: SYSTEM_COLORS (in the value-tables leaf since the VALTAB
      // extraction) contains the CSS system color named 'window'/'windowtext'
      // — legitimate color-keyword data, not the host global. Strip quoted
      // string literals before this scan (same approach as air-vnode hygiene)
      // so keyword data does not trip the global-usage ban while bare global
      // references still fail.
      // The retired legacy JS values module is deleted, so only the
      // value-tables leaf needs the quoted-literal strip.
      const code = f === VALUE_TABLES_FILE
        ? text.replace(/'(\\.|[^'\\\n])*'/g, "''").replace(/"(\\.|[^"\\\n])*"/g, '""')
        : text;
      assert.equal(containsForbiddenToken(code, bad), false, `${f} contains forbidden token ${JSON.stringify(bad)}`);
    }
  }
  // Teeth: the stripped scan must still catch a bare host-global reference.
  const probe = `const x = ${['win', 'dow'].join('')}.innerWidth;`;
  const probeCode = probe.replace(/'(\\.|[^'\\\n])*'/g, "''").replace(/"(\\.|[^"\\\n])*"/g, '""');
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

test('air-style real source modules expose the public API', () => {
  for (const [label, mod, names] of EXPECTED_EXPORTS_BY_MODULE) {
    for (const name of names) {
      assert.ok(name in mod, `${label} missing export ${name}`);
    }
  }
  for (const name of EXPECTED_ADAPTER_METHODS) {
    assert.equal(typeof valueCoreAdapter[name], 'function', `value core adapter missing method ${name}`);
  }
  // Kernel-backed value parsing replaces the retired JS value module on the
  // public path (ADR-030/033): pin representative CSS-spec results.
  assert.deepEqual(valueCoreAdapter.parseColor('red'), { r: 1, g: 0, b: 0, a: 1 });
  assert.deepEqual(valueCoreAdapter.parseLength('10px'), { value: 10, unit: 'px' });
  assert.deepEqual(valueCoreAdapter.evaluateCalc('calc(10px + 5px)'), { value: 15, unit: 'px' });
  assert.equal(typeof selectorMod.SelectorError, 'function');
  assert.equal(typeof selectorMod.parseSelectorList, 'function');
  assert.equal(typeof kernelResolverMod.createStyleKernelResolver, 'function');
  assert.equal(typeof mediaQueryMod.matchesMedia, 'function');
  assert.equal(typeof transformOriginMod.parseTransformOrigin, 'function');
  assert.equal(typeof transformPercentMod.resolveTransformPercentMatrix, 'function');
  assert.equal(typeof transformParseMod.parseCssTransformList, 'function');
  assert.equal(typeof transformParseMod.multiplyMatrices, 'function');
  // The style kernel resolver is the live owning module: pin that it loads
  // the style-core adapter and keeps zero references to the legacy value
  // module (source-level pin; it is not imported by tests through a barrel).
  const kernelResolverSource = readFileSync(join(srcDir, 'kernel-resolver.mjs'), 'utf8');
  assert.ok(
    /from '\.\/style-core-adapter\.mjs'/.test(kernelResolverSource),
    'kernel-resolver.mjs imports ./style-core-adapter.mjs',
  );
  assert.equal(
    kernelResolverSource.includes(LEGACY_VALUES_FILE),
    false,
    `kernel-resolver.mjs must not reference ${LEGACY_VALUES_FILE}`,
  );
  // index.mjs (barrel) and resolver.mjs (retired JS engine) are removed in a
  // separate cleanup wave; while they still exist, keep their source pins.
  const indexFile = join(srcDir, 'index.mjs');
  const resolverFile = join(srcDir, 'resolver.mjs');
  if (readdirSync(srcDir).includes('index.mjs')) {
    const barrelSource = readFileSync(indexFile, 'utf8');
    for (const spec of [LEGACY_VALUES_SPEC, "'./selector.mjs'", "'./style-record-v2-emit.mjs'"]) {
      assert.ok(barrelSource.includes(`export * from ${spec};`), `index.mjs re-exports ${spec}`);
    }
  }
  if (readdirSync(srcDir).includes('resolver.mjs')) {
    const resolverSource = readFileSync(resolverFile, 'utf8');
    assert.match(resolverSource, /export class StyleResolver\b/, 'resolver.mjs defines StyleResolver');
    assert.match(resolverSource, /export default StyleResolver;/, 'resolver.mjs default-exports StyleResolver');
  }
});
