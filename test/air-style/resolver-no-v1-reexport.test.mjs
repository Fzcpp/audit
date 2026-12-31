/**
 * M509: dead v1 readStyle re-export / import cleanup pins.
 *   - `resolver.mjs` and `serialize.mjs` contain no `readStyleF32` /
 *     `readStyleI32` / `readStyleU32` tokens (dead v1 slot readers);
 *   - `resolver.mjs` no longer re-exports the three readStyle* helpers while
 *     `resolveClipPath` and every other named export stay intact;
 *   - the real StyleResolver v2 path still works (resolveTree -> 128-word
 *     getStyleRecordV2 row for a node with color/font-size);
 *   - `serializeSvgNode` still serializes a small SVG vnode.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as resolverModule from '../../src/air-style/resolver.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { serializeSvgNode } from '../../src/air-svg/serialize.mjs';
import { STYLE_RECORD_V2_STRIDE_WORDS } from '../../src/air-contracts/style-record-v2.mjs';
import { append, doc, el } from './helpers.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const RESOLVER_PATH = resolve(HERE, '../../src/air-style/resolver.mjs');
const SERIALIZE_PATH = resolve(HERE, '../../src/air-svg/serialize.mjs');
const VIEWPORT = Object.freeze({ width: 1000, height: 800 });
const READ_STYLE_NAMES = ['readStyleF32', 'readStyleI32', 'readStyleU32'];
const READ_STYLE_TOKEN_RE = /readStyle(?:F32|I32|U32)/;

const BASE_RESOLVER_EXPORTS = [
  'StyleResolver',
  'UA_DEFAULT_RULES',
  'UA_HIDDEN_RULE',
  'default',
  'matchesMedia',
  'multiplyMatrices',
  'nodePseudoStatesOf',
  'parseTransform',
  'parseTransformOrigin',
  'resolveClipPath',
  'resolveTransformPercentMatrix',
];

test('M509 resolver.mjs and serialize.mjs source contain no readStyle* tokens', () => {
  const resolverSource = readFileSync(RESOLVER_PATH, 'utf8');
  const serializeSource = readFileSync(SERIALIZE_PATH, 'utf8');

  for (const name of READ_STYLE_NAMES) {
    assert.equal(resolverSource.includes(name), false, `resolver.mjs has no ${name} token`);
    assert.equal(serializeSource.includes(name), false, `serialize.mjs has no ${name} token`);
  }
  assert.equal(READ_STYLE_TOKEN_RE.test(resolverSource), false, 'resolver.mjs: zero readStyle* tokens');
  assert.equal(READ_STYLE_TOKEN_RE.test(serializeSource), false, 'serialize.mjs: zero readStyle* tokens');
  assert.equal(resolverSource.includes('\r'), false, 'resolver.mjs stays LF');
  assert.equal(serializeSource.includes('\r'), false, 'serialize.mjs stays LF');
});

test('M509 resolver.mjs drops readStyle* re-exports and keeps its base export surface', () => {
  const names = Object.keys(resolverModule).sort();

  for (const name of READ_STYLE_NAMES) {
    assert.equal(name in resolverModule, false, `${name} absent from resolver namespace`);
    assert.equal(resolverModule[name], undefined, `${name} undefined on resolver namespace`);
    assert.equal(names.includes(name), false, `${name} not in Object.keys(resolver)`);
  }
  assert.equal(typeof resolverModule.resolveClipPath, 'function', 'resolveClipPath still exported');

  const expected = [...BASE_RESOLVER_EXPORTS].sort();
  const actual = names.filter((n) => !READ_STYLE_NAMES.includes(n));
  assert.deepEqual(actual, expected, 'all non-readStyle* resolver exports unchanged');
});

test('M509 serialize.mjs import line carries UNIT only and exports stay intact', () => {
  const source = readFileSync(SERIALIZE_PATH, 'utf8');
  const importLine = source.split('\n').find((line) => line.includes('style-contract.mjs'));
  assert.equal(
    importLine,
    "import { UNIT } from '../air-contracts/style-contract.mjs';",
    'serialize.mjs imports only UNIT from style-contract.mjs',
  );
  assert.equal(source.includes('STYLE_U32'), false, 'serialize.mjs has no STYLE_U32 token');
  assert.equal(typeof serializeSvgNode, 'function', 'serializeSvgNode still exported');
});

test('M509 StyleResolver resolveTree -> getStyleRecordV2 still emits a 128-word v2 row', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.box', declarations: { color: '#336699', 'font-size': '18px' } },
  ]);
  const box = el('div', { className: 'box' });
  const root = doc([box]);
  const res = resolver.resolveTree(root, { viewport: VIEWPORT });

  assert.equal(res.styles, null, 'resolveTree keeps styles: null');
  assert.ok(res.stylesV2 instanceof Map, 'stylesV2 is a Map');

  const row = res.stylesV2.get(box);
  assert.ok(row instanceof Uint32Array, 'stylesV2 row is a Uint32Array');
  assert.equal(row.length, STYLE_RECORD_V2_STRIDE_WORDS, 'row length is 128 words');
  assert.equal(row.length, 128, 'row length is 128');
  assert.equal(resolver.getStyleRecordV2(box), row, 'getStyleRecordV2 returns the cached row');
  assert.equal(resolver.styleOf(box), row, 'styleOf returns the v2 row');
  assert.equal(resolver.getStyleRecordV2Error(box), null, 'v2 emitter reported no error');
});

test('M509 serializeSvgNode still serializes a small SVG vnode', () => {
  const svg = el('svg', { attributes: { viewBox: '0 0 10 10' } });
  const rect = el('rect', {
    attributes: { x: '1', y: '1', width: '8', height: '8', fill: '#ff0000' },
  });
  append(svg, rect);
  svg.nodeType = 1;
  rect.nodeType = 1;

  const out = serializeSvgNode(svg);
  assert.equal(
    out,
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="10" height="10">'
      + '<rect x="1" y="1" width="8" height="8" fill="#ff0000"/></svg>',
  );
});
