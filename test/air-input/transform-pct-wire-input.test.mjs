import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeTransformMatrix,
  readStyleTransform,
  resolveTransformRef,
  getHitRect,
  inverseTransformPoint,
  composeTransformMatrix,
} from '../../src/air-input/transform.mjs';
import { STYLE_U32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { hitTestDocument, defaultStyleOfNode } from '../../src/air-input/hit-test.mjs';
import { layoutTree } from '../air-layout/helpers.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { doc, el } from '../air-style/helpers.mjs';

const VP = { width: 1000, height: 900 };

function near(actual, expected, eps = 1e-6) {
  assert.ok(Math.abs(actual - expected) < eps, `expected ${expected}, got ${actual}`);
}

function buildCentered(transform = 'translateX(-50%)') {
  const child = el('div', {
    style: {
      position: 'absolute', left: '50%', top: '10px', width: '200px', height: '80px',
      'background-color': '#ff0000', transform,
    },
  });
  child.nodeType = 1;
  const root = doc([child]);
  root.nodeType = 9;
  root.documentElement = child;
  root.ownerDocument = root;
  child.ownerDocument = root;
  const res = new StyleResolver().resolveTree(root, { viewport: VP });
  const layout = layoutTree(root, {
    viewport: VP,
    getStyleRecord: (n) => res.styles.get(n) || null,
    sideTables: res.sideTables,
  });
  return { root, child, res, layout };
}

// Pre-transform border box: layout already baked a pure-translation resolvedTransform
// into LayoutBox.x/y, so the untransformed CSS layout position is box.x - tx.
function preTransformRect(layoutBox) {
  const m = layoutBox.resolvedTransform || [1, 0, 0, 1, 0, 0];
  return { x: layoutBox.x - m[4], y: layoutBox.y - m[5], width: layoutBox.w, height: layoutBox.h };
}

test('m947 normalizeTransformMatrix resolves {matrix,pctW,pctH} against boxWidth/boxHeight', () => {
  const record = { matrix: [1, 0, 0, 1, 0, 0], pctW: [-50, 0], pctH: [0, 0] };
  assert.deepEqual(normalizeTransformMatrix(record, { boxWidth: 200, boxHeight: 80 }), [1, 0, 0, 1, -100, 0]);
  assert.deepEqual(normalizeTransformMatrix(record, { width: 200, height: 80 }), [1, 0, 0, 1, -100, 0]);
  // Missing dims fall back to 0 box size (abs matrix), never viewport and never throw.
  assert.deepEqual(normalizeTransformMatrix(record), [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(
    normalizeTransformMatrix({ matrix: [1, 0, 0, 1, 5, 0], pctX: 10, pctY: -50 }, { boxWidth: 200, boxHeight: 40 }),
    [1, 0, 0, 1, 25, -20],
  );
});

test('m947 end-to-end layout -> readStyleTransform & hit-test: -100px translation, (450,y) hits, (50,y) misses', () => {
  const { root, child, res, layout } = buildCentered('translateX(-50%)');
  const box = layout.nodes.get(child);
  near(box.x, 400);
  near(box.w, 200);

  const rawRecord = res.sideTables.transforms[res.styles.get(child).u32[STYLE_U32.TRANSFORM_REF]];
  assert.ok(rawRecord && rawRecord.matrix, 'side table entry is a {matrix, pctW, pctH} record');
  assert.deepEqual(rawRecord.matrix, [1, 0, 0, 1, 0, 0], 'raw side-table matrix is abs-only (would drop % to 0)');

  const info = readStyleTransform(res.styles.get(child), res.sideTables, { boxWidth: box.w, boxHeight: box.h });
  assert.ok(info, 'hit-test transform resolved');
  assert.deepEqual(info.matrix, [1, 0, 0, 1, -100, 0]);
  near(info.matrix[4], -100);

  const preBox = preTransformRect(box);
  near(preBox.x, 500, 1e-9);
  const hitAabb = getHitRect(preBox, info.matrix, { origin: info.origin });
  near(hitAabb.x, 400);
  near(hitAabb.width, 200);

  const getLayoutOf = (n) => (n === child ? preBox : { x: 0, y: 0, width: 1000, height: 900 });
  const styleOf = (n) => res.styles.get(n) || defaultStyleOfNode(n);
  const hitInside = hitTestDocument({ doc: root, x: 450, y: 30, getLayoutOf, styleOf, sideTables: res.sideTables });
  const hitOldWrong = hitTestDocument({ doc: root, x: 50, y: 30, getLayoutOf, styleOf, sideTables: res.sideTables });
  assert.ok(hitInside && hitInside.target === child, '(450, y) must hit centered box');
  assert.equal(hitOldWrong && hitOldWrong.target === child ? hitOldWrong : null, null, '(50, y) old viewport-based (-500px -> x=0..200) position must miss');

  // Also via inverseTransformPoint directly on the hit-test transform.
  const docM = composeTransformMatrix(info.matrix, info.origin, preBox);
  const local = inverseTransformPoint(docM, 450, 30);
  assert.ok(local.x >= preBox.x && local.x < preBox.x + preBox.width, 'inverted pointer lands inside pre-transform box');
});

test('m947 hitTestDocument via document-level _transformSideTables fallback needs no explicit sideTables option', () => {
  const { root, child, res, layout } = buildCentered('translateX(-50%)');
  const box = layout.nodes.get(child);
  const preBox = preTransformRect(box);
  root._transformSideTables = () => res.sideTables;
  const getLayoutOf = (n) => (n === child ? preBox : { x: 0, y: 0, width: 1000, height: 900 });
  const styleOf = (n) => res.styles.get(n) || defaultStyleOfNode(n);
  const hitInside = hitTestDocument({ doc: root, x: 450, y: 30, getLayoutOf, styleOf });
  assert.ok(hitInside && hitInside.target === child);
  const hitOldWrong = hitTestDocument({ doc: root, x: 50, y: 30, getLayoutOf, styleOf });
  assert.equal(hitOldWrong, null);
});

test('m947 resolveTransformRef & normalizeTransformMatrix never throw on cyclic/hostile records', () => {
  const selfRec = { pctW: [-50, 0] };
  selfRec.matrix = selfRec;
  const a = {};
  const b = { matrix: a };
  a.matrix = b;
  const hostile = {};
  Object.defineProperty(hostile, 'matrix', { get() { throw new Error('boom'); } });
  for (const bad of [selfRec, a, hostile, null, 123, { matrix: [1, 2] }]) {
    assert.doesNotThrow(() => normalizeTransformMatrix(bad, { boxWidth: 200, boxHeight: 80 }));
    assert.equal(normalizeTransformMatrix(bad, { boxWidth: 200, boxHeight: 80 }), null);
    assert.doesNotThrow(() => resolveTransformRef({ transforms: [bad] }, 0, { boxWidth: 200 }));
    assert.doesNotThrow(() => readStyleTransform({ transform: bad }, null, { boxWidth: 200 }));
  }
});
