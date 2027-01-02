import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  localToDocumentPoint,
  documentToLocalPoint,
  localToScreenPoint,
  screenToLocalPoint,
  offsetPointOf,
  multiplyTransforms,
  normalizeTransformMatrix,
} from '../../src/air-input/transform.mjs';
import {
  packHit1,
  defaultHitLayoutOf,
  readHitStyleExclusion,
} from '../../src/air-input/hit1-pack.mjs';
import { createAirInputBridge } from '../../src/air-input/bridge.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { getHitCore } from './helpers.mjs';

const BASE_SHA = '901d7b54efee224d966fbd79376ca22ae657a9f2';
const TRANSFORM_PATH = 'src/air-input/transform.mjs';
const HIT1_PACK_PATH = 'src/air-input/hit1-pack.mjs';
const MEMO_KEY = Symbol.for('audit.hit1-pack.memo');

const BOX = { x: 100, y: 100, width: 50, height: 50 };

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
}

function findSwallowCatches(source) {
  const code = stripComments(source);
  const offenders = [];
  const catchRe = /\bcatch\b\s*(?:\(([^)]*)\))?\s*\{/g;
  let m;
  while ((m = catchRe.exec(code)) !== null) {
    let depth = 1;
    let i = catchRe.lastIndex;
    for (; i < code.length && depth > 0; i += 1) {
      if (code[i] === '{') depth += 1;
      else if (code[i] === '}') depth -= 1;
    }
    const body = code.slice(catchRe.lastIndex, i - 1).trim();
    if (!/\bthrow\b/.test(body)) offenders.push(body.slice(0, 80));
    catchRe.lastIndex = i;
  }
  return offenders;
}

function assertNoSwallowCatches(source, label) {
  assert.equal(source.includes('\r'), false, `${label} must use LF line endings`);
  assert.deepEqual(findSwallowCatches(source), [], `${label} must have zero swallow catches`);
}

function defineThrowingGetter(target, key, cause) {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    get() {
      throw cause;
    },
  });
  return target;
}

function makeElementDoc() {
  const doc = createVirtualDocument(null);
  doc.body.innerHTML = '<div id="a"></div><div id="b"></div>';
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  return { doc, a, b };
}

test('M1163 BASE_SHA literal, export signatures, and zero catch-swallow guards with mutation negative', async () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const tSrc = readFileSync(new URL(`../../${TRANSFORM_PATH}`, import.meta.url), 'utf8');
  const hSrc = readFileSync(new URL(`../../${HIT1_PACK_PATH}`, import.meta.url), 'utf8');
  assertNoSwallowCatches(tSrc, TRANSFORM_PATH);
  assertNoSwallowCatches(hSrc, HIT1_PACK_PATH);
  assert.doesNotMatch(stripComments(hSrc), /\bsafeCall\s*\(/, 'safeCall helper removed');
  assert.doesNotMatch(tSrc, /from\s+['"]node:/);
  assert.doesNotMatch(hSrc, /from\s+['"]node:/);

  const tMod = await import(`../../${TRANSFORM_PATH}`);
  const hMod = await import(`../../${HIT1_PACK_PATH}`);
  assert.equal(tMod.localToDocumentPoint.length, 4);
  assert.equal(tMod.multiplyTransforms.length, 2);
  assert.equal(tMod.normalizeTransformMatrix.length, 1);
  assert.equal(hMod.packHit1.length, 1);
  assert.equal(hMod.defaultHitLayoutOf.length, 2);
  assert.equal(hMod.readHitStyleExclusion.length, 1);
  assert.deepEqual(Object.keys(hMod.HIT1_PACK_ERROR).sort(), ['BOX_LIMIT', 'NODE_LIMIT', 'WORD_LIMIT']);

  const mutatedT = tSrc.replace(
    'function boxTransformParams(box, transform, options) {',
    'function boxTransformParams(box, transform, options) {\n  try { throw new Error("x"); } catch { return null; }',
  );
  assert.notEqual(mutatedT, tSrc);
  assert.throws(() => assertNoSwallowCatches(mutatedT, 'mutated transform'), /zero swallow catches/);

  const mutatedH = hSrc.replace(
    'const layoutFn = (node) => (customLayoutOf ? customLayoutOf(node) : defaultHitLayoutOf(doc, node));',
    'const layoutFn = (node) => (customLayoutOf ? (() => { try { return customLayoutOf(node); } catch { return null; } })() : defaultHitLayoutOf(doc, node));',
  );
  assert.notEqual(mutatedH, hSrc);
  assert.throws(() => assertNoSwallowCatches(mutatedH, 'mutated hit1-pack'), /zero swallow catches/);
});

test('transform helpers propagate throwing matrix/transform/origin/pct getters and Proxy faults fail-closed', () => {
  const cause = new Error('matrix-getter-boom');

  const matrixHostile = defineThrowingGetter({}, 'matrix', cause);
  for (const fn of [
    () => localToDocumentPoint(BOX, matrixHostile, 1, 2),
    () => documentToLocalPoint(BOX, matrixHostile, 1, 2),
    () => localToScreenPoint(BOX, matrixHostile, 1, 2),
    () => screenToLocalPoint(BOX, matrixHostile, 1, 2),
    () => offsetPointOf(BOX, matrixHostile, { x: 101, y: 102 }),
    () => normalizeTransformMatrix(matrixHostile),
  ]) {
    assert.throws(fn, (err) => err === cause);
  }

  const transformHostile = defineThrowingGetter({}, 'transform', cause);
  assert.throws(() => localToDocumentPoint(BOX, transformHostile, 1, 2), (err) => err === cause);

  const originHostile = defineThrowingGetter({ matrix: [2, 0, 0, 2, 0, 0] }, 'origin', cause);
  assert.throws(() => localToDocumentPoint(BOX, originHostile, 1, 2), (err) => err === cause);

  const pctHostile = defineThrowingGetter({ matrix: [1, 0, 0, 1, 0, 0] }, 'pctW', cause);
  assert.throws(() => localToDocumentPoint(BOX, pctHostile, 1, 2), (err) => err === cause);

  const sixPct = defineThrowingGetter([1, 0, 0, 1, 0, 0], 'pctH', cause);
  assert.throws(() => multiplyTransforms(sixPct, [1, 0, 0, 1, 0, 0]), (err) => err === cause);

  const sixIndex = [1, 0, 0, 1, 0, 0];
  defineThrowingGetter(sixIndex, '0', cause);
  assert.throws(() => multiplyTransforms(sixIndex, [1, 0, 0, 1, 0, 0]), (err) => err === cause);

  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  assert.throws(() => localToDocumentPoint(BOX, proxy, 1, 2), TypeError);
});

test('absent/none transforms keep identity mapping and pure geometry formulas stay unchanged', () => {
  for (const t of [null, undefined, 'none', ' NONE ', { transform: 'none' }, [1, 0, 0, 1, 0, 0]]) {
    assert.deepEqual(localToDocumentPoint(BOX, t, 10, 20), { x: 110, y: 120 });
    assert.deepEqual(documentToLocalPoint(BOX, t, 110, 120), { x: 10, y: 20 });
  }
  assert.deepEqual(localToDocumentPoint(BOX, 'translate(30px, -10px)', 10, 20), { x: 140, y: 110 });
  assert.deepEqual(localToDocumentPoint(BOX, 'scale(2)', 0, 0), { x: 75, y: 75 });
  assert.deepEqual(multiplyTransforms([2, 0, 0, 2, 0, 0], [1, 0, 0, 1, 3, 4]), [2, 0, 0, 2, 6, 8]);
  // Non-throwing malformed CSS grammar is still a null result (not an exception path).
  assert.equal(normalizeTransformMatrix('bogus('), null);
  assert.equal(localToDocumentPoint(BOX, 'bogus(', 1, 1), null);
});

test('packHit1 propagates custom getLayoutOf/styleOf/boxExtrasOf/getStyleRecordV2/getSideTables errors without fallback', () => {
  const { doc, a } = makeElementDoc();
  const layoutCause = new Error('custom-layout-boom');
  assert.throws(
    () => packHit1(doc, { getLayoutOf: () => { throw layoutCause; } }),
    (err) => err === layoutCause,
  );

  const styleCause = new Error('custom-style-boom');
  assert.throws(
    () => packHit1(doc, {
      getLayoutOf: () => ({ x: 0, y: 0, width: 50, height: 50 }),
      styleOf: (n) => { if (n === a) throw styleCause; return null; },
    }),
    (err) => err === styleCause,
  );

  const extrasCause = new Error('box-extras-boom');
  assert.throws(
    () => packHit1(doc, {
      getLayoutOf: () => ({ x: 0, y: 0, width: 50, height: 50 }),
      boxExtrasOf: (n) => { if (n === a) throw extrasCause; return null; },
    }),
    (err) => err === extrasCause,
  );

  const v2Cause = new Error('v2-record-boom');
  assert.throws(
    () => packHit1(doc, { getStyleRecordV2: () => { throw v2Cause; } }),
    (err) => err === v2Cause,
  );

  let docSideTablesCalled = false;
  doc._transformSideTables = () => { docSideTablesCalled = true; return { transform: [] }; };
  const sideCause = new Error('side-tables-boom');
  assert.throws(
    () => packHit1(doc, { getSideTables: () => { throw sideCause; } }),
    (err) => err === sideCause,
  );
  assert.equal(docSideTablesCalled, false, 'throwing getSideTables must not fall back to doc side tables');
  delete doc._transformSideTables;

  // Returning null from a custom layout hook is normal "no layout" absence, not an error.
  const okPacked = packHit1(doc, { getLayoutOf: () => null });
  assert.ok(okPacked.nodeCount >= 2);
  assert.equal(okPacked.boxCount, 0);

  // Memoized pack path also propagates provider faults instead of serving stale cached scene.
  let shouldThrow = false;
  const sharedLayout = () => {
    if (shouldThrow) throw layoutCause;
    return { x: 0, y: 0, width: 50, height: 50 };
  };
  const memoPack = packHit1[MEMO_KEY];
  assert.equal(typeof memoPack, 'function');
  const first = memoPack(doc, { getLayoutOf: sharedLayout });
  assert.ok(first.boxCount >= 1);
  shouldThrow = true;
  assert.throws(() => memoPack(doc, { getLayoutOf: sharedLayout }), (err) => err === layoutCause);
});

test('defaultHitLayoutOf propagates _layoutRects/_layoutRect/getBoundingClientRect/_layoutProvider errors', () => {
  const c1 = new Error('layoutRects-boom');
  assert.throws(
    () => defaultHitLayoutOf({}, { _layoutRects() { throw c1; } }),
    (err) => err === c1,
  );

  let providerCalled = false;
  const docWithProvider = {
    _layoutProvider() {},
  };
  docWithProvider._layoutProvider = () => {
    providerCalled = true;
    return { x: 1, y: 2, width: 3, height: 4 };
  };
  const c2 = new Error('layoutRect-boom');
  const node2 = {
    _layoutRect() { throw c2; },
    getBoundingClientRect() { return { x: 9, y: 9, width: 9, height: 9 }; },
  };
  assert.throws(() => defaultHitLayoutOf(docWithProvider, node2), (err) => err === c2);
  assert.equal(providerCalled, false, 'throwing _layoutRect must not fall through to getBoundingClientRect/provider');

  const c3 = new Error('boundingRect-boom');
  const node3 = { getBoundingClientRect() { throw c3; } };
  assert.throws(() => defaultHitLayoutOf({}, node3), (err) => err === c3);

  const c4 = new Error('layoutProvider-boom');
  const providerObj = { getRect() { throw c4; } };
  const node4 = {};
  assert.throws(() => defaultHitLayoutOf({ _layoutProvider: providerObj }, node4), (err) => err === c4);
});

test('bridge.mjs caller contract records provider errors in its documented typed channel (unmodified bridge)', () => {
  const { doc, a } = makeElementDoc();
  const layoutCause = new Error('bridge-layout-boom');
  const b1 = createAirInputBridge({
    doc,
    core: getHitCore(),
    getLayoutOf: (n) => { if (n === a) throw layoutCause; return { x: 0, y: 0, width: 100, height: 100 }; },
  });
  try {
    assert.throws(
      () => b1.handleInput({ type: 'pointermove', x: 20, y: 20, pointerId: 1, timeStamp: 12 }),
      (err) => err && err.name === 'AirInputBridgeError'
        && err.code === 'AIR_INPUT_LAYOUT_PROVIDER_FAILED'
        && err.cause === layoutCause,
    );
    assert.equal(b1.getState().stats.hitTestErrors, 1);
  } finally {
    b1.dispose();
  }

  const styleCause = new Error('bridge-style-boom');
  const b2 = createAirInputBridge({
    doc,
    core: getHitCore(),
    getLayoutOf: () => ({ x: 0, y: 0, width: 100, height: 100 }),
    getStyleOf: (n) => { if (n === a) throw styleCause; return null; },
  });
  try {
    assert.throws(
      () => b2.handleInput({ type: 'pointermove', x: 20, y: 20, pointerId: 1, timeStamp: 13 }),
      (err) => err && err.name === 'AirInputBridgeError'
        && err.code === 'AIR_INPUT_STYLE_PROVIDER_FAILED'
        && err.cause === styleCause,
    );
    assert.equal(b2.getState().stats.hitTestErrors, 1);
  } finally {
    b2.dispose();
  }
});
