import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { resolveTransformPercentMatrix as resolveFromLeaf } from '../../src/air-style/transform-percent.mjs';
import { parseCssTransformList } from '../../src/air-contracts/transform-parse.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { SIDE_TABLE_REF_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(here, '../..');
const computedStylePath = join(rootDir, 'src/air-webhost/computed-style.mjs');
const BASE_COMPUTED_STYLE_PATH = 'D:/Projects2027/lowpoly-game/src/air-webhost/computed-style.mjs';

// Resolver-free transform parse adapter: `parseCssTransformList` returns the
// canonical record; this test consumes the { matrix, pctW, pctH } side-row
// shape, so normalize the leaf record into that shape (no JS resolver oracle).
function parseTransform(text) {
  const leaf = parseCssTransformList(text);
  if (leaf === null) return null;
  return { matrix: leaf.matrix.slice(), pctW: leaf.pctW.slice(), pctH: leaf.pctH.slice() };
}

const BASE_EXPORTS = [
  'COMPUTED_STYLE_INITIAL_VALUES',
  'COMPUTED_STYLE_PROPERTIES',
  'ComputedStyleSnapshot',
  'createComputedStyleService',
  'getSnapshotFastPathAdoptions',
];

function transformSideRow(transformCss) {
  const parsed = parseTransform(transformCss);
  assert.ok(parsed, `parseTransform must parse ${transformCss}`);
  const record = Array.isArray(parsed) || ArrayBuffer.isView(parsed)
    ? { matrix: Array.from(parsed), pctW: [0, 0], pctH: [0, 0] }
    : {
      matrix: Array.from(parsed.matrix),
      pctW: parsed.pctW ? Array.from(parsed.pctW) : [0, 0],
      pctH: parsed.pctH ? Array.from(parsed.pctH) : [0, 0],
    };
  const row = {
    matrix: record.matrix,
    translatePercentX: record.pctW[0],
    translatePercentCrossY: record.pctW[1],
    translatePercentCrossX: record.pctH[0],
    translatePercentY: record.pctH[1],
  };
  return { row, record };
}

function matrixNumbersFromSnapshot(snap) {
  assert.ok(snap, 'getComputedStyle must return a snapshot');
  const text = snap.getPropertyValue('transform');
  const match = /^matrix\(([^)]+)\)$/.exec(text);
  assert.ok(match, `expected matrix(...) transform serialization, got ${JSON.stringify(text)}`);
  const values = match[1].split(',').map((part) => Number(part.trim()));
  assert.equal(values.length, 6, `expected 6 matrix components in ${text}`);
  assert.equal(snap.transform, text, 'camelCase transform and getPropertyValue("transform") agree');
  return values;
}

function runTransformThroughService(mod, transformCss, box, options = {}) {
  const doc = buildDocumentFromHtml('<html><body><div id="target"></div></body></html>');
  const element = doc.getElementById('target');
  const { row, record } = transformSideRow(transformCss);
  const words = new Uint32Array(128);
  words[SIDE_TABLE_REF_WORD.transforms] = 1;
  const sideTables = { transforms: [row] };
  const fakeResolver = {
    resolveNode: () => words,
    getStyleRecordV2: () => words,
    getStyleRecordV2SideTables: () => sideTables,
  };
  if (options.useNodeLayoutRect) {
    element._layoutRect = () => ({ width: box[0], height: box[1] });
  } else if (options.useBoundingClientRect) {
    element.getBoundingClientRect = () => ({ width: box[0], height: box[1] });
  }
  const serviceOptions = {
    doc,
    getViewport: () => ({ width: 800, height: 600 }),
    resolver: fakeResolver,
  };
  if (!options.omitLayoutOf) {
    serviceOptions.layoutOf = () => ({ width: box[0], height: box[1] });
  }
  const service = mod.createComputedStyleService(serviceOptions);
  try {
    const snap = service.getComputedStyle(element);
    return { numbers: matrixNumbersFromSnapshot(snap), record };
  } finally {
    service.dispose();
  }
}

test('CSLEAF source: computed-style.mjs has 0 resolver.mjs occurrences and imports transform leaf', () => {
  const source = readFileSync(computedStylePath, 'utf8');
  assert.equal(source.includes('\r'), false, 'computed-style.mjs must use LF endings');
  assert.equal(source.includes('resolver.mjs'), false, 'computed-style.mjs must have 0 resolver.mjs occurrences');
  assert.equal(source.split('resolver.mjs').length - 1, 0);
  assert.match(
    source,
    /^import\s*\{\s*resolveTransformPercentMatrix\s*\}\s*from\s*'\.\.\/air-style\/transform-percent\.mjs';$/m,
    'computed-style.mjs must import resolveTransformPercentMatrix from ../air-style/transform-percent.mjs',
  );
});

test('CSLEAF exports: dynamic import succeeds and keys match base computed-style.mjs', async () => {
  const currentMod = await import(pathToFileURL(computedStylePath).href);
  const currentKeys = Object.keys(currentMod).sort();
  assert.deepEqual(currentKeys, BASE_EXPORTS);

  if (existsSync(BASE_COMPUTED_STYLE_PATH)) {
    const baseMod = await import(pathToFileURL(BASE_COMPUTED_STYLE_PATH).href);
    assert.deepEqual(currentKeys, Object.keys(baseMod).sort());
  }
});

test('CSLEAF function identity: transform-percent leaf exports the fold helper', () => {
  assert.equal(typeof resolveFromLeaf, 'function');

  const { record } = transformSideRow('translate(50%, 25%)');
  const fromLeaf = resolveFromLeaf(record, 200, 100);
  assert.deepEqual(fromLeaf, [1, 0, 0, 1, 100, 25]);
});

test('CSLEAF behavioral: createComputedStyleService getComputedStyle resolves percent translate via leaf', async () => {
  const mod = await import(pathToFileURL(computedStylePath).href);
  assert.equal(typeof mod.createComputedStyleService, 'function');

  const cases = [
    { css: 'translate(50%, 25%)', box: [200, 100], expected: [1, 0, 0, 1, 100, 25] },
    { css: 'translate(50%, 25%)', box: [300, 80], expected: [1, 0, 0, 1, 150, 20] },
    { css: 'translateX(50%)', box: [200, 100], expected: [1, 0, 0, 1, 100, 0] },
    { css: 'translateY(-25%)', box: [200, 100], expected: [1, 0, 0, 1, 0, -25] },
    { css: 'translate(-50%, -50%)', box: [200, 100], expected: [1, 0, 0, 1, -100, -50] },
    { css: 'translate(calc(50% - 10px), 20%) scale(2)', box: [200, 100], expected: [2, 0, 0, 2, 90, 20] },
  ];

  for (const { css, box, expected } of cases) {
    const { numbers, record } = runTransformThroughService(mod, css, box);
    const direct = resolveFromLeaf(record, box[0], box[1]);
    assert.deepEqual(direct, expected, `leaf direct matrix for ${css} on ${box.join('x')}`);
    assert.deepEqual(numbers, direct, `service matrix fields for ${css} on ${box.join('x')}`);
  }

  const layoutRectResult = runTransformThroughService(mod, 'translate(50%, 25%)', [200, 100], {
    omitLayoutOf: true,
    useNodeLayoutRect: true,
  });
  assert.deepEqual(layoutRectResult.numbers, [1, 0, 0, 1, 100, 25]);

  const bcrResult = runTransformThroughService(mod, 'translate(50%, 25%)', [200, 100], {
    omitLayoutOf: true,
    useBoundingClientRect: true,
  });
  assert.deepEqual(bcrResult.numbers, [1, 0, 0, 1, 100, 25]);
});
