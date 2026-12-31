// M1454: CSS filter chain parsing convergence to canonical parseFilterList
// (kernel value-core adapter). Pure Node, no browser.
//
// Layers:
//  1. Per-property golden fixtures from CSS Filter Effects Level 1 §6.1 as
//     explicit 5x4 (R,G,B,A rows x R,G,B,A,offset) colour matrices plus
//     blur/hue/opacity/drop-shadow expectations.
//  2. Broad parity corpus (>= 150 strings, valid + invalid + url()) asserting
//     parseCssFilter / buildFilterState agree with canonical parseFilterList on
//     validity, function order, parameter values, stepwise matrices, alpha and
//     diagnostic summaries.
//  3. Equivalence classes: deg/rad/turn/grad hue-rotate within 1e-6, percentage
//     vs unitless amounts, drop-shadow colour/unit forms, opacity() folding.
//  4. Executor budget exceptions (url() non-executable, chain>8 shader bound)
//     and filter-exec string-seat end-to-end execution on mock GL.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { approxEqual, approxArray, createMockGL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  parseCssFilter,
  parseCssFilterChain,
  buildFilterState,
  buildFilterMatrix,
  filterMatrixFor,
} from '../../src/air-composite/filters.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({
  exports: valueCoreInstance.exports,
  memory: valueCoreInstance.exports.memory,
});
const priorValueCoreProvider = getValueCoreAdapterProvider();
test.before(() => {
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const parseFilterList = (text, options) => valueCoreAdapter.parseFilterList(text, options);
const {
  createElementFilterPass,
  computeElementFilterRegion,
  ELEMENT_FILTER_ERROR_CODES,
  ELEMENT_FILTER_SKIP_REASONS,
} = await import(srcModuleUrl('filter-exec.mjs'));

const EPS = 1e-12;
const HUE_EPS = 1e-6;
// Kernel value records are f32; string-parsed expectations are pinned to the
// exact f32 record the kernel returns.
const f32 = (value) => Math.fround(value);
const MATRIX_FUNCTIONS = new Set(['brightness', 'contrast', 'grayscale', 'sepia', 'saturate', 'hue-rotate', 'invert']);

// ---------------------------------------------------------------------------
// 1. Golden fixtures (CSS Filter Effects Level 1 §6.1)
// ---------------------------------------------------------------------------

// SVG feColorMatrix 4x5 form: 4 rows (R,G,B,A outputs) x 5 columns
// (R,G,B,A inputs + additive constant). Filter colour steps keep the alpha
// row at identity [0,0,0,1,0]; opacity() moves the alpha row into filterAlpha.
const GOLDEN_MATRICES = [
  {
    css: 'brightness(2)',
    rows5x4: [
      2, 0, 0, 0, 0,
      0, 2, 0, 0, 0,
      0, 0, 2, 0, 0,
      0, 0, 0, 1, 0,
    ],
  },
  {
    css: 'contrast(1.5)',
    rows5x4: [
      1.5, 0, 0, 0, -0.25,
      0, 1.5, 0, 0, -0.25,
      0, 0, 1.5, 0, -0.25,
      0, 0, 0, 1, 0,
    ],
  },
  {
    css: 'saturate(2)',
    rows5x4: [
      1.7874, -0.7152, -0.0722, 0, 0,
      -0.2126, 1.2848, -0.0722, 0, 0,
      -0.2126, -0.7152, 1.9278, 0, 0,
      0, 0, 0, 1, 0,
    ],
  },
  {
    css: 'grayscale(1)',
    rows5x4: [
      0.2126, 0.7152, 0.0722, 0, 0,
      0.2126, 0.7152, 0.0722, 0, 0,
      0.2126, 0.7152, 0.0722, 0, 0,
      0, 0, 0, 1, 0,
    ],
  },
  {
    css: 'sepia(1)',
    rows5x4: [
      0.393, 0.769, 0.189, 0, 0,
      0.349, 0.686, 0.168, 0, 0,
      0.272, 0.534, 0.131, 0, 0,
      0, 0, 0, 1, 0,
    ],
  },
  {
    css: 'invert(1)',
    rows5x4: [
      -1, 0, 0, 0, 1,
      0, -1, 0, 0, 1,
      0, 0, -1, 0, 1,
      0, 0, 0, 1, 0,
    ],
  },
  {
    // Rec.709 luma weights documented by filters.mjs (FILTER_LUMA_WEIGHTS) with
    // the SVG hueRotate coefficients at cos=0, sin=1 (90deg):
    // row0 [Lr+cos(1-Lr)-sin*Lr, Lg-cos*Lg-sin*Lg, Lb-cos*Lb+sin(1-Lb)] = [0,0,1]
    // row1 [Lr-cos*Lr+0.143, Lg+cos(1-Lg)+0.140, Lb-cos*Lb-0.283]
    // row2 [Lr-cos*Lr-(1-Lr), Lg-cos*Lg+sin*Lg, Lb+cos(1-Lb)+sin*Lb]
    css: 'hue-rotate(90deg)',
    rows5x4: [
      0, 0, 1, 0, 0,
      0.3556, 0.8552, -0.2108, 0, 0,
      -0.5748, 1.4304, 0.1444, 0, 0,
      0, 0, 0, 1, 0,
    ],
  },
  {
    // opacity(0.5): identity colour part, alpha row scaled to 0.5. filters.mjs
    // materialises this as filterAlpha = 0.5 with zero colour steps.
    css: 'opacity(0.5)',
    rows5x4: [
      1, 0, 0, 0, 0,
      0, 1, 0, 0, 0,
      0, 0, 1, 0, 0,
      0, 0, 0, 0.5, 0,
    ],
    alphaOnly: 0.5,
  },
];

function matrixFrom5x4(rows) {
  const matrix = [];
  const offset = [];
  for (let row = 0; row < 3; row += 1) {
    matrix.push(rows[row * 5], rows[row * 5 + 1], rows[row * 5 + 2]);
    offset.push(rows[row * 5 + 4]);
  }
  return { matrix, offset };
}

test('M1454 golden §6.1: canonical parseFilterList agrees with filterMatrixFor/buildFilterState on explicit 5x4 matrices', () => {
  for (const fixture of GOLDEN_MATRICES) {
    const steps = parseFilterList(fixture.css);
    assert.ok(Array.isArray(steps) && steps.length === 1, `${fixture.css}: canonical step`);
    const pc = parseCssFilter(fixture.css);
    assert.equal(pc.supported, true, `${fixture.css}: supported`);
    assert.deepEqual(pc.unsupported, []);
    assert.equal(pc.functions.length, 1);
    const state = buildFilterState(fixture.css);
    assert.equal(state.supported, true);
    const { matrix: expectedMatrix, offset: expectedOffset } = matrixFrom5x4(fixture.rows5x4);
    const alphaRow = fixture.rows5x4.slice(15, 20);

    if (fixture.alphaOnly !== undefined) {
      assert.equal(steps[0].type, 'opacity');
      approxEqual(steps[0].value, 0.5, EPS, `${fixture.css}: canonical opacity`);
      approxEqual(pc.functions[0].value, 0.5, EPS, `${fixture.css}: function value`);
      assert.equal(state.steps.length, 0, 'opacity() folds into filterAlpha, never a colour step');
      approxEqual(state.alpha, fixture.alphaOnly, EPS, `${fixture.css}: alpha`);
      approxEqual(state.filterAlpha, fixture.alphaOnly, EPS, `${fixture.css}: filterAlpha`);
      approxArray(state.matrix, [1, 0, 0, 0, 1, 0, 0, 0, 1], EPS, `${fixture.css}: composed colour matrix identity`);
      approxArray(state.offset, [0, 0, 0], EPS, `${fixture.css}: composed offset zero`);
      // Alpha row stays identity for colour functions; opacity moves it out.
      approxArray(alphaRow, [0, 0, 0, 0.5, 0], EPS);
      continue;
    }

    assert.deepEqual(alphaRow, [0, 0, 0, 1, 0], `${fixture.css}: colour steps leave alpha identity`);
    approxEqual(steps[0].value, Number(fixture.css.slice(fixture.css.indexOf('(') + 1, -1).replace('deg', '')), 1e-9);
    assert.equal(state.steps.length, 1, `${fixture.css}: one colour step`);
    assert.equal(state.steps[0].name, steps[0].type);
    approxArray(state.steps[0].matrix, expectedMatrix, EPS, `${fixture.css}: row-major 3x3 matrix`);
    approxArray(state.steps[0].offset, expectedOffset, EPS, `${fixture.css}: offset column`);
    approxArray(filterMatrixFor(steps[0].type, steps[0].value).matrix, expectedMatrix, EPS, `${fixture.css}: filterMatrixFor matrix`);
    approxArray(filterMatrixFor(steps[0].type, steps[0].value).offset, expectedOffset, EPS, `${fixture.css}: filterMatrixFor offset`);
    const descriptor = buildFilterMatrix(fixture.css);
    assert.equal(descriptor.steps.length, 1);
    approxArray(descriptor.steps[0].matrix, expectedMatrix, EPS);
    approxArray(descriptor.steps[0].offset, expectedOffset, EPS);
  }
});

test('M1454 golden: blur and drop-shadow canonical numeric fixtures', () => {
  const blurSteps = parseFilterList('blur(6px)');
  assert.deepEqual(blurSteps, [{ type: 'blur', value: 6 }]);
  const blurPc = parseCssFilter('blur(6px)');
  assert.equal(blurPc.blurPx, 6);
  assert.equal(blurPc.functions.length, 1);
  assert.deepEqual(blurPc.functions[0], { name: 'blur', value: 6, raw: 'blur(6px)' });
  const blurState = buildFilterState('blur(6px)');
  assert.equal(blurState.blurPx, 6);
  assert.equal(blurState.steps.length, 0);
  assert.equal(blurState.needsOffscreenPass, true);

  const css = 'drop-shadow(2px 5px 6px rgba(244,196,77,0.35))';
  const steps = parseFilterList(css);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].type, 'drop-shadow');
  assert.equal(steps[0].offsetX, 2);
  assert.equal(steps[0].offsetY, 5);
  assert.equal(steps[0].blur, 6);
  const expectedColor = [244 / 255, 196 / 255, 77 / 255, 0.35];
  approxArray([steps[0].color.r, steps[0].color.g, steps[0].color.b, steps[0].color.a], expectedColor.map(f32), 1e-12);
  const pc = parseCssFilter(css);
  assert.equal(pc.supported, true);
  assert.deepEqual(pc.unsupported, []);
  assert.equal(pc.functions.length, 1);
  assert.equal(pc.functions[0].name, 'drop-shadow');
  assert.equal(pc.functions[0].value.type, 'drop-shadow');
  assert.equal(pc.functions[0].value.offsetX, 2);
  assert.equal(pc.functions[0].value.offsetY, 5);
  assert.equal(pc.functions[0].value.blur, 6);
  approxArray(
    [pc.functions[0].value.color.r, pc.functions[0].value.color.g, pc.functions[0].value.color.b, pc.functions[0].value.color.a],
    expectedColor.map(f32),
    1e-12,
    'parseCssFilter drop-shadow colour',
  );
  const state = buildFilterState(css);
  assert.equal(state.supported, true);
  assert.deepEqual(state.unsupported, []);
  assert.equal(state.functions.length, 1);
  approxArray(
    [state.functions[0].value.color.r, state.functions[0].value.color.g, state.functions[0].value.color.b, state.functions[0].value.color.a],
    expectedColor.map(f32),
    1e-12,
    'buildFilterState drop-shadow colour',
  );
  assert.equal(state.needsOffscreenPass, true);
  assert.equal(state.steps.length, 0);
});

// ---------------------------------------------------------------------------
// 2. Broad canonical parity corpus
// ---------------------------------------------------------------------------

const VALID_SINGLES = [
  'blur(0)', 'blur(0px)', 'blur()', 'blur(1px)', 'blur(2.5px)', 'blur(+3px)', 'blur(2PX)',
  'blur(1em)', 'blur(1rem)', 'blur(2ch)', 'blur(calc(2px))', 'blur(calc(1px + 2px))', 'blur(1e2px)',
  'brightness()', 'brightness(0)', 'brightness(0.25)', 'brightness(1)', 'brightness(1.5)',
  'brightness(250%)', 'brightness(50%)', 'brightness(1e1%)',
  'contrast()', 'contrast(0)', 'contrast(0.5)', 'contrast(1)', 'contrast(2)', 'contrast(150%)',
  'saturate()', 'saturate(0)', 'saturate(0.5)', 'saturate(1)', 'saturate(2)', 'saturate(300%)',
  'grayscale()', 'grayscale(0)', 'grayscale(0.25)', 'grayscale(50%)', 'grayscale(1)', 'grayscale(150%)',
  'sepia()', 'sepia(0)', 'sepia(0.5)', 'sepia(50%)', 'sepia(1)', 'sepia(200%)',
  'invert()', 'invert(0)', 'invert(0.25)', 'invert(50%)', 'invert(1)', 'invert(150%)',
  'opacity()', 'opacity(0)', 'opacity(0.5)', 'opacity(50%)', 'opacity(1)', 'opacity(200%)',
  'hue-rotate()', 'hue-rotate(0)', 'hue-rotate(0deg)', 'hue-rotate(90deg)', 'hue-rotate(-90deg)',
  'hue-rotate(750deg)', 'hue-rotate(1.5707963267948966rad)', 'hue-rotate(0.25turn)',
  'hue-rotate(-0.25turn)', 'hue-rotate(100grad)', 'hue-rotate(calc(90))', 'hue-rotate(calc(45 + 45))',
  'brightness(calc(0.5 + 0.5))', 'brightness(min(1, 2))', 'brightness(max(0.5, 1))', 'contrast(clamp(0, 2, 1))',
  'drop-shadow(2px 5px 6px rgba(0,0,0,0.35))', 'drop-shadow(0 5px 6px rgba(0, 0, 0, .35))',
  'drop-shadow(2px 3px)', 'drop-shadow(2px 3px 4px)', 'drop-shadow(2px 3px red)', 'drop-shadow(red 2px 3px)',
  'drop-shadow(-2px -3px 0px #ff000080)', 'drop-shadow(1em 2px 0 currentColor)',
  'drop-shadow(2px 3px 4px gold)', 'drop-shadow(2px 3px 4px transparent)', 'drop-shadow(2px 3px 4px #f00)',
  'drop-shadow(2px 3px 4px rgba(100%,50%,0%,30%))', 'drop-shadow(2px 3px 4px rgb(244 196 77 / 35%))',
  'drop-shadow(2px 3px 4px hsl(120 100% 50%))', 'drop-shadow(1px 2px calc(2px + 4px))',
  'drop-shadow(2px 3px 4px color-mix(in srgb, red 50%, blue))', 'drop-shadow(calc(1px + 1px) 2px 3px red)',
];

const CHAIN_PARTS = [
  'blur(2px)', 'blur(1rem)', 'brightness(1.5)', 'brightness(80%)', 'contrast(1.2)', 'contrast(50%)',
  'saturate(1.5)', 'saturate(50%)', 'grayscale(0.5)', 'sepia(25%)', 'invert(75%)', 'opacity(50%)',
  'opacity(0.5)', 'hue-rotate(90deg)', 'hue-rotate(0.25turn)', 'drop-shadow(2px 5px 6px rgba(0,0,0,0.35))',
  'drop-shadow(1px 2px 0 red)', 'drop-shadow(2px 3px)',
];

const VALID_CHAINS = [];
for (let i = 0; i < CHAIN_PARTS.length; i += 1) {
  VALID_CHAINS.push(`${CHAIN_PARTS[i]} ${CHAIN_PARTS[(i * 3 + 1) % CHAIN_PARTS.length]}`);
  VALID_CHAINS.push(`${CHAIN_PARTS[i]} ${CHAIN_PARTS[(i * 5 + 2) % CHAIN_PARTS.length]} ${CHAIN_PARTS[(i * 7 + 3) % CHAIN_PARTS.length]}`);
}
VALID_CHAINS.push(
  'brightness(2) contrast(0.5)',
  'brightness(2)contrast(0.5)',
  'brightness(2) contrast(0.5) saturate(1.5) grayscale(0.25) sepia(0.5) invert(0.25) hue-rotate(45deg) opacity(0.8)',
  'blur(1em) brightness(150%) contrast(1.5) hue-rotate(0.25turn) sepia(50%) drop-shadow(1rem 2px 3px #ff000080) opacity(80%)',
  'drop-shadow(2px 3px 4px red) drop-shadow(-2px -3px 0 rgba(0,0,255,0.4)) brightness(1.1)',
  'opacity(0.5) brightness(2) blur(3px) hue-rotate(90deg) drop-shadow(1px 2px 3px black)',
  'opacity(0.5) opacity(0.5) opacity(0.5) opacity(0.5) opacity(0.5) opacity(0.5) opacity(0.5) opacity(0.5)',
  'brightness(1.1) contrast(1.1) saturate(1.1) grayscale(0.1) sepia(0.1) invert(0.1) hue-rotate(30deg) opacity(0.5)',
);

const URL_STRINGS = [
  'url(#f)',
  'url(foo.svg#f)',
  'url("foo.svg#f")',
  "url('foo.svg#f')",
  'url(#f) brightness(2)',
  'blur(2px) url("#f")',
];

const INVALID_STRINGS = [
  'brightness(-0.2)', 'contrast(-1)', 'saturate(-0.5)', 'grayscale(-0.5)', 'sepia(-1)', 'invert(-1)',
  'opacity(-0.5)', 'blur(-4px)', 'blur(4)', 'blur(2vw)', 'blur(env(safe-area-inset-top))', 'blur(50%)',
  'hue-rotate(90)', 'hue-rotate(1e2deg)', 'hue-rotate(1e309deg)', 'hue-rotate(calc(90deg))',
  'brightness(abc)', 'brightness(1 2)', 'brightness(1, 2)', 'blur(2px, 3px)',
  'grayscale(0.5) garbage', 'brightness(0.5', 'nested(blur(4px))', '1px solid red', 'bloom(2)',
  'bloom(2) brightness(1.1)', 'url()', 'url(a b)', 'drop-shadow()', 'drop-shadow(1px 2px -3px rgba(0,0,0,1))',
  'drop-shadow(50% 2px)', 'drop-shadow(inset 1px 2px)', 'drop-shadow(1px 2px 3px 4px red)',
  'drop-shadow(2px 3px 4px, red)', 'drop-shadow(1px 2px 3px rgba(0,0,0,0.5) red)',
  'brightness(calc(50%))', 'blur(1e309px)', 'padding(2px)', 'brightness(1) opacity(0.5) garbage',
];

const PARITY_CORPUS = [
  ...VALID_SINGLES.map((css) => ({ css, kind: 'valid' })),
  ...VALID_CHAINS.map((css) => ({ css, kind: 'valid' })),
  ...URL_STRINGS.map((css) => ({ css, kind: 'url' })),
  ...INVALID_STRINGS.map((css) => ({ css, kind: 'invalid' })),
];

function expectedSummaries(steps) {
  const out = {
    brightness: 1,
    grayscale: 0,
    contrast: 1,
    saturate: 1,
    sepia: 0,
    invert: 0,
    hueRotateDeg: 0,
    blurPx: 0,
    opacity: 1,
  };
  for (const step of steps) {
    const value = f32(step.value);
    switch (step.type) {
      case 'blur':
        out.blurPx += value;
        break;
      case 'hue-rotate':
        out.hueRotateDeg += value;
        break;
      case 'brightness':
        out.brightness *= value;
        break;
      case 'contrast':
        out.contrast *= value;
        break;
      case 'saturate':
        out.saturate *= value;
        break;
      case 'grayscale':
        out.grayscale = Math.min(1, 1 - (1 - out.grayscale) * (1 - value));
        break;
      case 'sepia':
        out.sepia = Math.min(1, 1 - (1 - out.sepia) * (1 - value));
        break;
      case 'invert':
        out.invert = Math.min(1, out.invert + value - 2 * out.invert * value);
        break;
      case 'opacity':
        out.opacity *= value;
        break;
      default:
        break;
    }
  }
  return out;
}

function assertFunctionsMatchCanonical(functions, steps, label) {
  assert.equal(functions.length, steps.length, `${label}: function count matches canonical steps`);
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const fn = functions[i];
    assert.equal(fn.name, step.type, `${label}: function[${i}] name`);
    if (step.type === 'drop-shadow') {
      assert.equal(fn.value.type, 'drop-shadow', `${label}: structured shadow record`);
      assert.equal(fn.value.offsetX, f32(step.offsetX), `${label}: shadow offsetX`);
      assert.equal(fn.value.offsetY, f32(step.offsetY), `${label}: shadow offsetY`);
      assert.equal(fn.value.blur, f32(step.blur), `${label}: shadow blur`);
      assert.equal(fn.value.color.r, f32(step.color.r), `${label}: shadow color.r`);
      assert.equal(fn.value.color.g, f32(step.color.g), `${label}: shadow color.g`);
      assert.equal(fn.value.color.b, f32(step.color.b), `${label}: shadow color.b`);
      assert.equal(fn.value.color.a, f32(step.color.a), `${label}: shadow color.a`);
    } else if (step.type === 'url') {
      assert.equal(fn.value, step.url, `${label}: url value`);
    } else {
      assert.equal(fn.value, f32(step.value), `${label}: function[${i}] value`);
    }
  }
}

test('M1454 parity: corpus covers >= 150 filter strings across valid, url and invalid syntax', () => {
  assert.ok(PARITY_CORPUS.length >= 150, `corpus size ${PARITY_CORPUS.length} >= 150`);
  assert.ok(VALID_SINGLES.length + VALID_CHAINS.length >= 120, 'broad valid coverage');
});

test('M1454 parity: parseCssFilter / buildFilterState agree with canonical parseFilterList on validity, functions, steps and summaries', () => {
  for (const { css, kind } of PARITY_CORPUS) {
    const canonical = parseFilterList(css);
    const pc = parseCssFilter(css);
    const chainAlias = parseCssFilterChain(css);
    assert.deepEqual(chainAlias, pc, `${css}: parseCssFilterChain alias`);

    if (kind === 'invalid') {
      assert.equal(canonical, null, `${css}: canonical rejects invalid syntax`);
      assert.equal(pc.supported, false, `${css}: parseCssFilter rejects invalid syntax (validity parity)`);
      assert.ok(pc.unsupported.length > 0, `${css}: unsupported populated`);
      const state = buildFilterState(css);
      assert.equal(state.supported, false, `${css}: state fail-closed`);
      continue;
    }

    if (kind === 'url') {
      assert.ok(Array.isArray(canonical), `${css}: canonical syntactically accepts url()`);
      assert.ok(canonical.some((step) => step.type === 'url'));
      assert.equal(pc.supported, false, `${css}: url() is executable-unsupported (fail-closed)`);
      assert.ok(pc.unsupported.includes('url'), `${css}: unsupported lists url`);
      assertFunctionsMatchCanonical(pc.functions, canonical, css);
      const state = buildFilterState(css);
      assert.equal(state.supported, false);
      assert.ok(state.unsupported.includes('url'));
      continue;
    }

    assert.ok(Array.isArray(canonical), `${css}: canonical accepts valid syntax`);
    assert.equal(pc.supported, true, `${css}: parseCssFilter accepts valid syntax (validity parity)`);
    assert.deepEqual(pc.unsupported, [], `${css}: no unsupported functions`);
    assertFunctionsMatchCanonical(pc.functions, canonical, css);

    // Diagnostic summaries remain the documented folds over canonical values.
    const sums = expectedSummaries(canonical);
    for (const key of ['brightness', 'grayscale', 'contrast', 'saturate', 'sepia', 'invert', 'blurPx', 'opacity']) {
      approxEqual(pc[key], sums[key], 1e-9, `${css}: summary ${key}`);
    }
    approxEqual(pc.hueRotateDeg, sums.hueRotateDeg, HUE_EPS, `${css}: hueRotateDeg`);
    approxEqual(pc.hueRotate, sums.hueRotateDeg, HUE_EPS, `${css}: hueRotate alias`);

    // Filter-exec string path (buildFilterState) mirrors canonical order and values.
    const state = buildFilterState(css);
    assert.equal(state.supported, true, `${css}: state supported`);
    assert.deepEqual(state.unsupported, [], `${css}: state unsupported empty`);
    assertFunctionsMatchCanonical(state.functions, canonical, `${css} (state)`);
    approxEqual(state.blurPx, sums.blurPx, 1e-9, `${css}: blurPx`);
    approxEqual(state.alpha, sums.opacity, 1e-9, `${css}: folded opacity alpha`);
    approxEqual(state.filterAlpha, sums.opacity, 1e-9, `${css}: folded opacity filterAlpha`);
    const colorSteps = canonical.filter((step) => MATRIX_FUNCTIONS.has(step.type));
    assert.deepEqual(state.steps.map((step) => step.name), colorSteps.map((step) => step.type), `${css}: colour step order`);
    for (let i = 0; i < colorSteps.length; i += 1) {
      const step = colorSteps[i];
      const computed = filterMatrixFor(step.type, f32(step.value));
      approxArray(state.steps[i].matrix, computed.matrix, EPS, `${css}: step[${i}] ${step.type} matrix`);
      approxArray(state.steps[i].offset, computed.offset, EPS, `${css}: step[${i}] ${step.type} offset`);
    }
    const descriptor = buildFilterMatrix(css);
    assert.deepEqual(descriptor.steps.map((step) => step.name), state.steps.map((step) => step.name), `${css}: buildFilterMatrix steps`);
    approxEqual(descriptor.alpha, state.alpha, EPS, `${css}: buildFilterMatrix alpha`);
  }
});

// ---------------------------------------------------------------------------
// 3. Equivalence classes
// ---------------------------------------------------------------------------

test('M1454 equivalence: hue-rotate deg/rad/grad/turn denote the same rotation within 1e-6', () => {
  const variants = [
    'hue-rotate(90deg)',
    `hue-rotate(${Math.PI / 2}rad)`,
    'hue-rotate(0.25turn)',
    'hue-rotate(100grad)',
  ];
  const reference = buildFilterState('hue-rotate(90deg)');
  for (const css of variants) {
    const steps = parseFilterList(css);
    const pc = parseCssFilter(css);
    const state = buildFilterState(css);
    approxEqual(steps[0].value, 90, HUE_EPS, `${css}: canonical angle`);
    approxEqual(pc.functions[0].value, 90, HUE_EPS, `${css}: parseCssFilter angle`);
    approxEqual(state.hueRotateDeg, 90, HUE_EPS, `${css}: summary angle`);
    approxArray(state.steps[0].matrix, reference.steps[0].matrix, HUE_EPS, `${css}: matrix equivalence`);
  }
  // 0 without unit is the one legal unitless angle; 90 without unit is invalid.
  assert.deepEqual(parseFilterList('hue-rotate(0)'), [{ type: 'hue-rotate', value: 0 }]);
  assert.equal(parseFilterList('hue-rotate(90)'), null);
  assert.equal(parseCssFilter('hue-rotate(90)').supported, false);
});

test('M1454 equivalence: percentage and unitless 0..1 amounts are interchangeable', () => {
  const pairs = [
    ['brightness(50%)', 'brightness(0.5)'],
    ['brightness(250%)', 'brightness(2.5)'],
    ['contrast(200%)', 'contrast(2)'],
    ['contrast(50%)', 'contrast(0.5)'],
    ['saturate(150%)', 'saturate(1.5)'],
    ['saturate(0%)', 'saturate(0)'],
    ['grayscale(50%)', 'grayscale(0.5)'],
    ['grayscale(150%)', 'grayscale(1)'],
    ['sepia(25%)', 'sepia(0.25)'],
    ['sepia(200%)', 'sepia(1)'],
    ['invert(75%)', 'invert(0.75)'],
    ['invert(150%)', 'invert(1)'],
    ['opacity(50%)', 'opacity(0.5)'],
    ['opacity(200%)', 'opacity(1)'],
  ];
  for (const [percentCss, unitCss] of pairs) {
    const percentSteps = parseFilterList(percentCss);
    const unitSteps = parseFilterList(unitCss);
    assert.equal(percentSteps.length, 1);
    assert.equal(unitSteps.length, 1);
    approxEqual(percentSteps[0].value, unitSteps[0].value, EPS, `${percentCss} === ${unitCss} canonical`);
    const a = parseCssFilter(percentCss);
    const b = parseCssFilter(unitCss);
    assert.equal(a.supported, true);
    assert.equal(b.supported, true);
    approxEqual(a.functions[0].value, b.functions[0].value, EPS, `${percentCss} === ${unitCss} parseCssFilter`);
    const stateA = buildFilterState(percentCss);
    const stateB = buildFilterState(unitCss);
    assert.equal(stateA.steps.length, stateB.steps.length);
    if (stateA.steps.length > 0) {
      approxArray(stateA.steps[0].matrix, stateB.steps[0].matrix, EPS, `${percentCss} === ${unitCss} matrix`);
      approxArray(stateA.steps[0].offset, stateB.steps[0].offset, EPS, `${percentCss} === ${unitCss} offset`);
    }
    approxEqual(stateA.alpha, stateB.alpha, EPS, `${percentCss} === ${unitCss} alpha`);
  }
});

test('M1454 equivalence: drop-shadow colour omission, currentColor, named/hex/rgb, em units and arg order', () => {
  const black = { r: 0, g: 0, b: 0, a: 1 };
  const cases = [
    ['drop-shadow(2px 5px 6px)', 'drop-shadow(2px 5px 6px rgba(0,0,0,1))'],
    ['drop-shadow(2px 5px 6px currentColor)', 'drop-shadow(2px 5px 6px black)'],
    ['drop-shadow(2px 5px 6px red)', 'drop-shadow(2px 5px 6px #ff0000)'],
    ['drop-shadow(2px 5px 6px red)', 'drop-shadow(2px 5px 6px rgb(255,0,0))'],
    ['drop-shadow(red 2px 5px 6px)', 'drop-shadow(2px 5px 6px red)'],
    ['drop-shadow(1em 2px 0 black)', 'drop-shadow(16px 2px 0 black)'],
    ['drop-shadow(2px 5px 6px rgba(244,196,77,0.35))', 'drop-shadow(2px 5px 6px rgb(244 196 77 / 35%))'],
  ];
  for (const [a, b] of cases) {
    const sa = parseFilterList(a);
    const sb = parseFilterList(b);
    assert.equal(sa.length, 1, a);
    assert.equal(sb.length, 1, b);
    const va = parseCssFilter(a).functions[0].value;
    const vb = parseCssFilter(b).functions[0].value;
    approxArray([va.offsetX, va.offsetY, va.blur], [sb[0].offsetX, sb[0].offsetY, sb[0].blur], EPS, `${a} geometry`);
    approxArray([va.color.r, va.color.g, va.color.b, va.color.a],
      [sb[0].color.r, sb[0].color.g, sb[0].color.b, sb[0].color.a].map(f32), EPS, `${a} colour`);
    approxArray([vb.color.r, vb.color.g, vb.color.b, vb.color.a],
      [sb[0].color.r, sb[0].color.g, sb[0].color.b, sb[0].color.a].map(f32), EPS, `${b} colour`);
  }
  const omitted = parseCssFilter('drop-shadow(2px 5px 6px)').functions[0].value;
  approxArray([omitted.color.r, omitted.color.g, omitted.color.b, omitted.color.a],
    [black.r, black.g, black.b, black.a], EPS, 'omitted colour defaults to opaque black');
  // Negative offsets are valid; negative blur is invalid.
  const neg = parseCssFilter('drop-shadow(-2px -3px 0 red)');
  assert.equal(neg.supported, true);
  assert.equal(neg.functions[0].value.offsetX, -2);
  assert.equal(neg.functions[0].value.offsetY, -3);
  assert.equal(parseCssFilter('drop-shadow(2px 3px -1px red)').supported, false);

  // currentColor option resolves through canonical parseFilterList.
  const currentColor = { r: 0.25, g: 0.5, b: 0.75, a: 0.5 };
  const opts = { currentColor };
  const listWith = parseFilterList('drop-shadow(1px 2px 3px currentColor)', opts);
  const pcWith = parseCssFilter('drop-shadow(1px 2px 3px currentColor)', opts);
  assert.equal(pcWith.supported, true);
  approxArray(
    [pcWith.functions[0].value.color.r, pcWith.functions[0].value.color.g, pcWith.functions[0].value.color.b, pcWith.functions[0].value.color.a],
    [listWith[0].color.r, listWith[0].color.g, listWith[0].color.b, listWith[0].color.a],
    EPS,
    'currentColor parity',
  );
  approxArray([pcWith.functions[0].value.color.r, pcWith.functions[0].value.color.g, pcWith.functions[0].value.color.b, pcWith.functions[0].value.color.a],
    [0.25, 0.5, 0.75, 0.5], EPS, 'currentColor resolved');
});

test('M1454 equivalence: lengthCtx/rootFontSize/viewport options forward to canonical parseFilterList', () => {
  const lengthCtx = { rootFontSize: 20, viewport: { width: 200, height: 100 } };
  const cases = [
    ['blur(1rem)', 20],
    ['blur(2vw)', 4],
    ['blur(10vh)', 10],
    ['blur(calc(2vw + 1px))', 5],
    ['drop-shadow(1rem 2px 0 black)', 20],
  ];
  for (const [css, expectedPx] of cases) {
    const canonical = parseFilterList(css, { lengthCtx });
    assert.ok(Array.isArray(canonical), `${css}: canonical with lengthCtx`);
    const pc = parseCssFilter(css, { lengthCtx });
    assert.equal(pc.supported, true, `${css}: supported with lengthCtx`);
    assert.deepEqual(pc, parseCssFilter(css, { lengthCtx, enforceMaxOps: true }), `${css}: deterministic`);
    if (canonical[0].type === 'blur') {
      approxEqual(canonical[0].value, expectedPx, EPS, `${css}: canonical px`);
      approxEqual(pc.functions[0].value, expectedPx, EPS, `${css}: parseCssFilter px`);
      approxEqual(buildFilterState(css, { lengthCtx }).blurPx, expectedPx, EPS, `${css}: state blurPx`);
    } else {
      approxEqual(pc.functions[0].value.offsetX, expectedPx, EPS, `${css}: resolved shadow offsetX`);
      assert.equal(pc.functions[0].name, 'drop-shadow');
    }
    // Without a length context viewport units fail closed in both parsers.
    if (/vw|vh/.test(css)) {
      assert.equal(parseFilterList(css), null, `${css}: canonical fails closed without lengthCtx`);
      assert.equal(parseCssFilter(css).supported, false, `${css}: parseCssFilter fails closed without lengthCtx`);
    }
  }
});

test('M1454 opacity folding: opacity() folds into filterAlpha ahead of the step list', () => {
  const left = buildFilterState('opacity(0.5) brightness(2)');
  const right = buildFilterState('brightness(2) opacity(0.5)');
  for (const state of [left, right]) {
    assert.deepEqual(state.steps.map((step) => step.name), ['brightness']);
    assert.equal(state.stepCount, 1);
    approxEqual(state.alpha, 0.5, EPS);
    approxEqual(state.filterAlpha, 0.5, EPS);
    approxEqual(state.opacity, 0.5, EPS);
    assert.equal(state.hasColorOps, true);
  }
  approxArray(left.steps[0].matrix, right.steps[0].matrix, EPS);

  const product = buildFilterState('opacity(0.5) opacity(25%) brightness(1.5)');
  approxEqual(product.alpha, 0.125, EPS);
  assert.equal(product.steps.length, 1);

  const alone = buildFilterState('opacity(50%)');
  assert.deepEqual(alone.steps, []);
  assert.equal(alone.hasColorOps, false);
  approxEqual(alone.alpha, 0.5, EPS);
  assert.equal(alone.supported, true);

  const nineOpacity = buildFilterState('opacity(0.5)'.repeat(9));
  assert.equal(nineOpacity.supported, true, 'opacity never consumes a matrix step slot');
  assert.equal(nineOpacity.steps.length, 0);
  assert.equal(nineOpacity.truncated, false);
  approxEqual(nineOpacity.alpha, 0.5 ** 9, 1e-15);

  const eightMatrixPlusOpacity = buildFilterState(`${'brightness(1.1) '.repeat(8)}opacity(0.5)`);
  assert.equal(eightMatrixPlusOpacity.supported, true);
  assert.equal(eightMatrixPlusOpacity.steps.length, 8);
  assert.equal(eightMatrixPlusOpacity.truncated, false);
  approxEqual(eightMatrixPlusOpacity.alpha, 0.5, EPS);
});

test('M1454 fail-closed exceptions: url() is canonical-valid but non-executable; chain>8 is canonical-valid but over the shader budget', () => {
  const urlPc = parseCssFilter('url(#f) brightness(2)');
  assert.ok(Array.isArray(parseFilterList('url(#f) brightness(2)')));
  assert.equal(urlPc.supported, false);
  assert.deepEqual(urlPc.unsupported, ['url']);
  assert.deepEqual(urlPc.functions.map((fn) => fn.name), ['url', 'brightness']);
  const urlState = buildFilterState('url(#f) brightness(2)');
  assert.equal(urlState.supported, false);
  assert.ok(urlState.unsupported.includes('url'));
  assert.deepEqual(urlState.steps.map((step) => step.name), ['brightness'], 'surviving steps stay diagnostic only');

  const chain9 = Array.from({ length: 9 }, () => 'brightness(1.1)').join(' ');
  const canonical9 = parseFilterList(chain9);
  assert.equal(canonical9.length, 9, 'canonical syntax accepts 9 colour steps');
  const pc9 = parseCssFilter(chain9);
  assert.equal(pc9.supported, false);
  assert.ok(pc9.unsupported.includes('chain>8'));
  assert.ok(pc9.warnings.includes('chain>8'));
  const state9 = buildFilterState(chain9);
  assert.equal(state9.supported, false);
  assert.equal(state9.truncated, true);
  assert.equal(state9.steps.length, 8);
  const state9Off = buildFilterState(chain9, { enforceMaxOps: false });
  assert.equal(state9Off.supported, true);
  assert.deepEqual(state9Off.unsupported, []);
  assert.ok(state9Off.warnings.includes('chain>8'));
  assert.equal(state9Off.truncated, true);
  assert.equal(state9Off.steps.length, 8);

  // Invalid functions with valid siblings keep per-function diagnostics.
  const mixed = parseCssFilter('bloom(2) brightness(1.1)');
  assert.equal(parseFilterList('bloom(2) brightness(1.1)'), null);
  assert.equal(mixed.supported, false);
  assert.deepEqual(mixed.unsupported, ['bloom']);
  assert.equal(mixed.brightness, f32(1.1));
  const overflowHue = parseCssFilter('hue-rotate(1e309deg) brightness(2)');
  assert.equal(overflowHue.supported, false);
  assert.deepEqual(overflowHue.unsupported, ['hue-rotate']);
  assert.equal(overflowHue.functions.some((fn) => fn.name === 'hue-rotate'), false);
  assert.ok(overflowHue.warnings.length >= 1);
  assert.equal(overflowHue.functions.some((fn) => fn.name === 'brightness'), true);

  // Malformed drop-shadow arguments are never silently dropped: the raw shadow
  // string stays on functions[] so filter-exec fails closed with INVALID_ITEM.
  const badShadow = parseCssFilter('drop-shadow(1px 2px -3px rgba(0,0,0,1))');
  assert.equal(parseFilterList('drop-shadow(1px 2px -3px rgba(0,0,0,1))'), null);
  assert.equal(badShadow.supported, false);
  assert.deepEqual(badShadow.unsupported, ['drop-shadow']);
  assert.equal(badShadow.functions[0].name, 'drop-shadow');
  assert.equal(badShadow.functions[0].value, '1px 2px -3px rgba(0,0,0,1)');
  assert.ok(badShadow.warnings.length >= 1);
});

test('M1454 identity fallback: none/empty/whitespace keep the documented non-throwing parseCssFilter contract', () => {
  assert.deepEqual(parseFilterList('none'), []);
  assert.equal(parseFilterList(''), null);
  assert.equal(parseFilterList('   '), null);
  for (const input of ['none', 'NONE', '  none  ', '', '   ', undefined, null]) {
    const pc = parseCssFilter(input);
    assert.equal(pc.supported, true, `${String(input)}: empty/none is identity, never unsupported`);
    assert.deepEqual(pc.unsupported, []);
    assert.equal(pc.functions.length, 0);
    assert.equal(pc.blurPx, 0);
    assert.equal(pc.hueRotateDeg, 0);
    assert.equal(pc.opacity, 1);
    const state = buildFilterState(input);
    assert.equal(state.supported, true);
    assert.equal(state.steps.length, 0);
    assert.equal(state.alpha, 1);
  }
});

// ---------------------------------------------------------------------------
// 4. filter-exec string seat end-to-end (mock GL, pure Node)
// ---------------------------------------------------------------------------

function setupPass() {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  return { env, pool, pass };
}

function stringFilterItem(css, overrides = {}) {
  return {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 7,
    filter: css,
    opacity: 1,
    bounds: [100, 50, 80, 40],
    rect: [100, 50, 80, 40],
    radius: [0, 0, 0, 0],
    matrix: [1, 0, 0, 1, 0, 0],
    color: [1, 1, 1, 1],
    ...overrides,
  };
}

function lastDraw(env) {
  return env.state.drawHistory.at(-1);
}

test('M1454 filter-exec string seat: colour steps and opacity match canonical matrices', () => {
  {
    const { env, pool, pass } = setupPass();
    const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [stringFilterItem('brightness(1.5) grayscale(1)')] } });
    assert.equal(res.ok, true);
    assert.equal(res.appliedCount, 1);
    const draw = lastDraw(env);
    assert.equal(draw.uniforms.u_filterStepCount, 2);
    const canonical = parseFilterList('brightness(1.5) grayscale(1)');
    const mats = draw.uniforms.u_filterMatrixData;
    approxArray(Array.from(mats.slice(0, 9)), filterMatrixFor(canonical[0].type, canonical[0].value).matrix, 1e-6);
    approxArray(Array.from(mats.slice(9, 18)), filterMatrixFor(canonical[1].type, canonical[1].value).matrix, 1e-6);
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
  }
  {
    const { env, pool, pass } = setupPass();
    const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [stringFilterItem('opacity(50%) brightness(2)')] } });
    assert.equal(res.ok, true);
    const draw = lastDraw(env);
    assert.equal(draw.uniforms.u_filterStepCount, 1, 'opacity folds ahead of colour steps');
    assert.equal(draw.uniforms.u_filterAlpha, 0.5);
    approxArray(Array.from(draw.uniforms.u_filterMatrixData.slice(0, 9)), [2, 0, 0, 0, 2, 0, 0, 0, 2], 1e-6);
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
  }
});

test('M1454 filter-exec string seat: blur canonical lengths and drop-shadow records execute', () => {
  {
    const { env, pool, pass } = setupPass();
    const item = stringFilterItem('blur(2em) brightness(1.2)');
    const geo = computeElementFilterRegion(item, { viewport: [0, 0, 320, 240] });
    assert.equal(geo.blurPx, 32, 'blur(2em) resolves to 32px at the 16px default');
    const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
    assert.equal(res.ok, true);
    assert.equal(res.items[0].result.blurPx, 32);
    assert.equal(lastDraw(env).uniforms.u_filterStepCount, 1);
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
  }
  {
    const { env, pool, pass } = setupPass();
    const css = 'drop-shadow(2px 5px 6px rgba(244,196,77,0.35)) brightness(1.2)';
    const item = stringFilterItem(css);
    const canonical = parseFilterList(css);
    const geo = computeElementFilterRegion(item, { viewport: [0, 0, 320, 240] });
    assert.deepEqual(geo.shadows, [{
      dx: canonical[0].offsetX,
      dy: canonical[0].offsetY,
      blur: canonical[0].blur,
      color: [canonical[0].color.r, canonical[0].color.g, canonical[0].color.b, canonical[0].color.a].map(f32),
    }]);
    const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
    assert.equal(res.ok, true);
    assert.equal(res.appliedCount, 1);
    assert.equal(res.items[0].shadowsApplied, 1);
    const shadows = env.state.drawHistory.filter((d) => d.uniforms.u_shadowColor !== undefined);
    assert.equal(shadows.length, 1);
    approxArray(shadows[0].uniforms.u_shadowColor, [244 / 255, 196 / 255, 77 / 255, 0.35], 1e-6);
    assert.equal(shadows[0].uniforms.u_shadowAlpha, f32(0.35));
    assert.equal(lastDraw(env).uniforms.u_filterStepCount, 1);
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
  }
  {
    // Named colour + omitted colour resolve through canonical parseColor/currentColor.
    const { env, pool, pass } = setupPass();
    const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [stringFilterItem('drop-shadow(1px 2px 0 red)')] } });
    assert.equal(res.ok, true);
    assert.equal(res.items[0].shadowsApplied, 1);
    const shadows = env.state.drawHistory.filter((d) => d.uniforms.u_shadowColor !== undefined);
    assert.deepEqual(shadows[0].uniforms.u_shadowColor, [1, 0, 0, 1]);
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
  }
});

test('M1454 filter-exec string seat: url() fails closed skipped and malformed drop-shadow fails INVALID_ITEM (never silent pass-through)', () => {
  {
    const { env, pool, pass } = setupPass();
    const item = stringFilterItem('url(#f) brightness(2)');
    const geo = computeElementFilterRegion(item, { viewport: [0, 0, 320, 240] });
    assert.equal(geo.skipped, true);
    assert.equal(geo.reason, ELEMENT_FILTER_SKIP_REASONS.UNSUPPORTED_FILTER);
    const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
    assert.equal(res.ok, true);
    assert.equal(res.appliedCount, 0);
    assert.equal(res.skippedCount, 1);
    assert.equal(res.items[0].reason, ELEMENT_FILTER_SKIP_REASONS.UNSUPPORTED_FILTER);
    assert.equal(env.state.drawHistory.length, 0);
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
  }
  {
    const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
    const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
    const pass = createElementFilterPass({ gl: env.gl, fboPool: pool, throwOnError: false });
    const item = stringFilterItem('drop-shadow(1px 2px -3px rgba(0,0,0,1))');
    assert.throws(
      () => computeElementFilterRegion(item, { viewport: [0, 0, 320, 240] }),
      (err) => err.code === ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
    );
    const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
    assert.equal(res.ok, false);
    assert.equal(res.code, ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM);
    assert.equal(env.state.drawHistory.length, 0, 'no draws for malformed drop-shadow');
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
  }
});
