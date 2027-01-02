import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as leafMod from '../../src/air-style/transform-percent.mjs';
import { parseCssTransformList } from '../../src/air-contracts/transform-parse.mjs';
import * as rustLayoutMod from '../../src/air-layout/rust-layout.mjs';
import * as renderPlanBaseMod from '../../src/air-runtime/render-plan-base.mjs';
import { normalizeMatrix } from '../../src/air-runtime/render-plan-base.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(here, '../..');

// Leaf-parser adapter: the resolver-free `parseCssTransformList` returns the
// canonical { functions, matrix, pctW, pctH, hasPercent } record. Percentage
// translate tests consume the resolver `parseTransform` shape (a bare
// 6-matrix, or { matrix, pctW, pctH } when a percentage translate is
// present), so normalize the leaf record into that shape.
function parseTransform(text, options = {}) {
  const leaf = parseCssTransformList(text, {
    viewport: options.viewport,
    fontSize: options.parentFontSize,
    rootFontSize: options.rootFontSize,
  });
  if (leaf === null) return null;
  if (!leaf.hasPercent) return leaf.matrix.slice();
  return { matrix: leaf.matrix.slice(), pctW: leaf.pctW.slice(), pctH: leaf.pctH.slice() };
}

const BASE_RUST_LAYOUT_EXPORTS = [
  'RUST_LAYOUT_ENGINE_NAME',
  'RUST_LAYOUT_SOURCE',
  'RustLayoutError',
  'clearDefaultLayoutWasmExports',
  'createRustLayout',
  'default',
  'hasDefaultLayoutWasmSource',
  'lookupPseudoBox',
  'setDefaultLayoutWasmExports',
  'setDefaultLayoutWasmSource',
];

const BASE_RENDER_PLAN_BASE_EXPORTS = [
  'BORDER_STYLE_BY_NAME',
  'DEFAULT_COLOR',
  'DEFAULT_UV',
  'DISPLAY_BY_NAME',
  'IDENTITY_MATRIX',
  'MAX_DEPTH',
  'NO_CLIP',
  'OVERFLOW_BY_NAME',
  'RENDER_PLAN_DEFAULT_ROOT_FONT_SIZE',
  'TRANSPARENT',
  'VISIBILITY_BY_NAME',
  'ZERO4',
  'childrenOf',
  'clamp01',
  'cloneExtraValue',
  'enumFrom',
  'enumKeyName',
  'exactInt',
  'finiteOr',
  'intersectScreenClip',
  'isStyleRecord',
  'matrixRecordCoeffs',
  'normalizeColor4',
  'normalizeMatrix',
  'normalizeRadius',
  'normalizeRect',
  'normalizeSides4',
  'numericHandle',
  'resolveSideRef',
  'resolveStyleGradientRaw',
  'resolveStyleShadowGrouped',
  'resolveStyleShadowSide',
  'resolveStyleTransformSide',
];

// Deterministic case corpus covering record shapes ({ matrix, pctW, pctH },
// { pctX, pctY }), bare 6-matrices with non-enumerable coefficient vectors,
// typed arrays, hostile getters, and box sizes (0, negative, large, non-finite).
function buildCorpusInputs() {
  const inputs = [];
  const vp = { width: 1000, height: 900 };
  const cssForms = [
    'translateX(50%)',
    'translateY(25%)',
    'translate(50%, 25%)',
    'translate(-50%, -25%)',
    'translate(50%, 10px)',
    'translate3d(25%, -10%, 5px)',
    'scale(2) translateX(50%)',
    'translateX(50%) scale(2)',
    'rotate(90deg) translateX(50%)',
    'translateX(calc(50% - 10px))',
    'translateX(calc(50% * 2))',
    'translateX(10px) translateY(20%) translateX(5%)',
  ];
  const boxes = [
    [200, 100], [0, 0], [-150, 60], [1e6, 500000], [NaN, Infinity], [undefined, -0], ['300', '150'],
  ];
  for (const css of cssForms) {
    const parsed = parseTransform(css, { viewport: vp });
    for (const [w, h] of boxes) inputs.push([parsed, w, h]);
  }

  const matrices = [
    [1, 0, 0, 1, 0, 0],
    [1, 0, 0, 1, 10, 20],
    [2, 0.5, -0.5, 2, -30, 40],
    [1, 0, 0, 1, 1e-13, -1e-13],
    [1, 0, 0, 1, 5, -5],
  ];
  const coeffs = [-150, -50, -12.5, 0, 25, 50, 100, 250];
  for (let i = 0; i < 160; i += 1) {
    const m = matrices[i % matrices.length].slice();
    const [w, h] = boxes[i % boxes.length];
    const c1 = [coeffs[i % coeffs.length], coeffs[(i + 3) % coeffs.length]];
    const c2 = [coeffs[(i + 5) % coeffs.length], coeffs[(i + 1) % coeffs.length]];
    switch (i % 5) {
      case 0:
        inputs.push([{ matrix: m, pctW: c1, pctH: c2 }, w, h]);
        break;
      case 1: {
        const arr = m.slice();
        Object.defineProperties(arr, {
          pctW: { value: c1, enumerable: false },
          pctH: { value: c2, enumerable: false },
        });
        inputs.push([arr, w, h]);
        break;
      }
      case 2: {
        const typed = new Float64Array(m);
        Object.defineProperties(typed, {
          pctW: { value: c1, enumerable: false },
          pctH: { value: c2, enumerable: false },
        });
        inputs.push([typed, w, h]);
        break;
      }
      case 3:
        inputs.push([{ matrix: m, pctX: c1[0], pctY: c2[1] }, w, h]);
        break;
      default:
        inputs.push([{ matrix: m, pctW: c1 }, w, h]);
        break;
    }
  }
  inputs.push(
    [null, 200, 100],
    [undefined, 200, 100],
    ['translateX(50%)', 200, 100],
    [[1, 0, 0], 200, 100],
    [[1, 0, 0, 1, NaN, 0], 200, 100],
    [{ matrix: [1, 0, 0, 1, 0, Infinity] }, 200, 100],
    [{ matrix: [1, 0, 0, 1, 0, 0], pctW: [NaN, 0], pctX: 25 }, 200, 100],
  );
  return inputs;
}

function assertNearMatrix(actual, expected, eps = 1e-9) {
  assert.ok(Array.isArray(actual) && actual.length === 6, `expected 6-matrix, got ${JSON.stringify(actual)}`);
  for (let i = 0; i < 6; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps, `matrix[${i}] ${actual[i]} != ${expected[i]}`);
  }
}

test('resolveTransformPercentMatrix folds percent coefficients per documented algebra (>=200 cases, 0 mismatches)', () => {
  // Always-on reproducible corpus checked against the documented fold algebra:
  // tx = matrix[4] + (pctW[0]*W + pctH[0]*H)/100, ty = matrix[5] + (pctW[1]*W + pctH[1]*H)/100.
  // Non-finite box sizes and coefficients count as 0; values under 1e-12 clean to 0.
  const foldExpectation = (record, boxWidth, boxHeight) => {
    const m = Array.isArray(record) || ArrayBuffer.isView(record) ? record : record.matrix;
    const pair = (value) => {
      if (!value || typeof value !== 'object') return null;
      const a = Number(value[0]);
      const b = Number(value[1]);
      return Number.isFinite(a) && Number.isFinite(b) ? [a, b] : null;
    };
    const pw = pair(record.pctW);
    const ph = pair(record.pctH);
    let wx = pw ? pw[0] : 0;
    let wy = pw ? pw[1] : 0;
    let hx = ph ? ph[0] : 0;
    let hy = ph ? ph[1] : 0;
    if (!pw && typeof record.pctX === 'number' && Number.isFinite(record.pctX)) wx = record.pctX;
    if (!ph && typeof record.pctY === 'number' && Number.isFinite(record.pctY)) hy = record.pctY;
    const w = Number.isFinite(Number(boxWidth)) ? Number(boxWidth) : 0;
    const h = Number.isFinite(Number(boxHeight)) ? Number(boxHeight) : 0;
    const clean = (v) => (Math.abs(v) < 1e-12 ? 0 : v);
    return [
      clean(Number(m[0])), clean(Number(m[1])), clean(Number(m[2])), clean(Number(m[3])),
      clean(Number(m[4]) + (wx * w + hx * h) / 100),
      clean(Number(m[5]) + (wy * w + hy * h) / 100),
    ];
  };
  const corpus = buildCorpusInputs();
  assert.ok(corpus.length >= 200, `expected >=200 corpus cases, got ${corpus.length}`);
  let compared = 0;
  for (const [record, boxWidth, boxHeight] of corpus) {
    const fromLeaf = leafMod.resolveTransformPercentMatrix(record, boxWidth, boxHeight);
    if (fromLeaf !== null) {
      assert.ok(Array.isArray(fromLeaf) && fromLeaf.length === 6);
      for (const v of fromLeaf) assert.ok(Number.isFinite(v));
      assert.deepEqual(fromLeaf, foldExpectation(record, boxWidth, boxHeight));
    }
    compared += 1;
  }
  assert.ok(compared >= 200, `expected >=200 corpus cases compared, got ${compared}`);
});

test('transform-percent.mjs is a resolver-free leaf, consumers import it, and export surfaces are unchanged', () => {
  const leafSource = readFileSync(join(rootDir, 'src/air-style/transform-percent.mjs'), 'utf8');
  assert.equal(leafSource.includes('\r'), false, 'transform-percent.mjs must use LF endings');
  assert.equal(leafSource.includes('node:'), false, 'transform-percent.mjs must not reference node:');
  assert.equal(leafSource.includes('resolver.mjs'), false, 'transform-percent.mjs must not reference resolver.mjs');
  assert.doesNotMatch(leafSource, /\bfrom\s+['"][^'"]*resolver[^'"]*['"]/);
  const leafSpecifiers = [...leafSource.matchAll(/\bfrom\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]/g)]
    .map((match) => match[1] || match[2]);
  const allowedLeafSpecifiers = new Set(['./value-core-adapter.mjs']);
  assert.ok(leafSpecifiers.length > 0, 'transform-percent.mjs has at least one import specifier');
  for (const specifier of leafSpecifiers) {
    assert.equal(
      allowedLeafSpecifiers.has(specifier),
      true,
      `transform-percent.mjs import specifier must be on the positive allowlist (got ${specifier})`,
    );
  }
  assert.deepEqual(
    [...new Set(leafSpecifiers)].sort(),
    [...allowedLeafSpecifiers].sort(),
    'transform-percent.mjs import specifier set equals the positive allowlist',
  );
  assert.equal(
    allowedLeafSpecifiers.has('./evil-external-value-parser.mjs'),
    false,
    'allowlist predicate rejects a forged specifier outside the allowlist',
  );
  const adapterImport = leafSource.match(/import\s*\{([^}]*)\}\s*from\s*'\.\/value-core-adapter\.mjs'/);
  assert.notEqual(adapterImport, null, 'transform-percent.mjs must import from ./value-core-adapter.mjs');
  assert.deepEqual(
    adapterImport[1].split(',').map((name) => name.trim()).filter(Boolean).sort(),
    ['VALUE_CORE_ADAPTER_ERROR', 'ValueCoreAdapterError', 'resolveValueCoreAdapter'],
    'transform-percent.mjs value-core-adapter import names',
  );

  assert.equal(typeof leafMod.resolveTransformPercentMatrix, 'function');
  assert.deepEqual(
    Object.keys(leafMod).sort(),
    ['cleanMatrix', 'parseLengthMemo', 'parseTransformLength', 'parseTransformTranslateParts', 'resolveTransformPercentMatrix'],
    'transform-percent.mjs exports only the leaf surface',
  );

  for (const rel of ['src/air-layout/rust-layout.mjs', 'src/air-runtime/render-plan-base.mjs']) {
    const text = readFileSync(join(rootDir, rel), 'utf8');
    assert.equal(text.includes('resolver.mjs'), false, `${rel} must have 0 resolver.mjs occurrences`);
    assert.equal(text.includes('\r'), false, `${rel} must use LF line endings`);
    assert.match(
      text,
      /import\s*\{\s*resolveTransformPercentMatrix\s*\}\s*from\s*'\.\.\/air-style\/transform-percent\.mjs';/,
      `${rel} must import resolveTransformPercentMatrix from the leaf`,
    );
  }
  assert.deepEqual(Object.keys(rustLayoutMod).sort(), BASE_RUST_LAYOUT_EXPORTS);
  assert.deepEqual(Object.keys(renderPlanBaseMod).sort(), BASE_RENDER_PLAN_BASE_EXPORTS);
});

test('hand-derived percentage translate resolution on matrix indices (e=out[4], f=out[5])', () => {
  // translate(50%, 25%) on a 200x100 border box:
  // matrix = [1,0,0,1,0,0], pctW = [50,0], pctH = [0,25].
  // e = 0 + (50*200 + 0*100)/100 = 100; f = 0 + (0*200 + 25*100)/100 = 25.
  const both = parseTransform('translate(50%, 25%)');
  assert.deepEqual(both.matrix, [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(both.pctW, [50, 0]);
  assert.deepEqual(both.pctH, [0, 25]);
  assert.deepEqual(leafMod.resolveTransformPercentMatrix(both, 200, 100), [1, 0, 0, 1, 100, 25]);

  // translateX(50%) only: e = 0.5 * boxWidth, f unchanged.
  const tx = parseTransform('translateX(50%)');
  assert.deepEqual(leafMod.resolveTransformPercentMatrix(tx, 200, 100), [1, 0, 0, 1, 100, 0]);
  assert.deepEqual(leafMod.resolveTransformPercentMatrix(tx, 400, 100), [1, 0, 0, 1, 200, 0]);

  // translateY(25%) only: f = 0.25 * boxHeight, e unchanged.
  const ty = parseTransform('translateY(25%)');
  assert.deepEqual(leafMod.resolveTransformPercentMatrix(ty, 200, 100), [1, 0, 0, 1, 0, 25]);

  // Record form with pre-existing absolute translation column (wx=50, wy=-20, hx=0, hy=25):
  // e = 10 + (50*200 + 0*100)/100 = 110; f = 20 + (-20*200 + 25*100)/100 = 5.
  assert.deepEqual(
    leafMod.resolveTransformPercentMatrix({ matrix: [1, 0, 0, 1, 10, 20], pctW: [50, -20], pctH: [0, 25] }, 200, 100),
    [1, 0, 0, 1, 110, 5],
  );

  // Legacy { pctX, pctY } record: e = 5 + 50%*200 = 105, f = 6 + 25%*100 = 31.
  assert.deepEqual(
    leafMod.resolveTransformPercentMatrix({ matrix: [1, 0, 0, 1, 5, 6], pctX: 50, pctY: 25 }, 200, 100),
    [1, 0, 0, 1, 105, 31],
  );

  // Prefix scale(2) weights the deferred percentage coefficient by 2 (pctW=[100,0]).
  const scaled = parseTransform('scale(2) translateX(50%)');
  assertNearMatrix(leafMod.resolveTransformPercentMatrix(scaled, 200, 100), [2, 0, 0, 2, 200, 0], 1e-9);

  // Degenerate box dimensions zero out only the percentage contribution.
  assert.deepEqual(leafMod.resolveTransformPercentMatrix(both, 0, 0), [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(leafMod.resolveTransformPercentMatrix(both, NaN, Infinity), [1, 0, 0, 1, 0, 0]);

  // render-plan-base.mjs normalizeMatrix consumes the leaf on coefficient records.
  assert.deepEqual(
    normalizeMatrix({ matrix: [1, 0, 0, 1, 0, 0], pctW: [50, 0], pctH: [0, 25] }, 200, 100),
    [1, 0, 0, 1, 100, 25],
  );

  // Malformed shapes return null; hostile getters propagate (ADR-037).
  assert.equal(leafMod.resolveTransformPercentMatrix(null, 200, 100), null);
  assert.equal(leafMod.resolveTransformPercentMatrix('translateX(50%)', 200, 100), null);
  assert.equal(leafMod.resolveTransformPercentMatrix([1, 0, 0, 1, NaN, 0], 200, 100), null);
  const hostile = {};
  Object.defineProperty(hostile, 'pctW', { get() { throw new Error('boom'); } });
  assert.throws(
    () => leafMod.resolveTransformPercentMatrix(hostile, 200, 100),
    (err) => err instanceof Error && err.message === 'boom',
  );
});
