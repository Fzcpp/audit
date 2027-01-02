import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  expandGlyphStrokeSpecs,
  expandGlyphTextShadowSpecs,
  expandPerSideBorderSpecs,
} from '../../src/air-render/batch.mjs';
import { INSTANCE_FLAGS } from '../../src/air-render/shaders.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
  ValueCoreAdapterError,
} from '../../src/air-style/value-core-adapter.mjs';

const BASELINE_SHA = 'e0a84a7ba1c9dd5f9a7cb9f50975d9430aa33857';
const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, '..', '..');

const priorProvider = getValueCoreAdapterProvider();
const valueCoreExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')))),
  {},
).exports;
setValueCoreAdapterProvider(
  createValueCoreAdapter({ exports: valueCoreExports, memory: valueCoreExports.memory }),
);

let baselineSource = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-render/batch.mjs`], {
  cwd: REPO_ROOT,
  maxBuffer: 32 * 1024 * 1024,
  encoding: 'utf8',
});
const relImports = [
  '../air-contracts/instance-layout.mjs',
  './shaders.mjs',
  '../air-style/value-core-adapter.mjs',
];
for (const spec of relImports) {
  const targetUrl = pathToFileURL(resolve(REPO_ROOT, 'src/air-render', spec)).href;
  baselineSource = baselineSource.split(`'${spec}'`).join(`'${targetUrl}'`);
}

const tempDir = mkdtempSync(join(tmpdir(), 'm1029-batch-baseline-'));
const baselinePath = join(tempDir, 'batch-baseline.mjs');
writeFileSync(baselinePath, baselineSource, 'utf8');

const baselineMod = await import(pathToFileURL(baselinePath).href);

after(() => {
  setValueCoreAdapterProvider(priorProvider);
  rmSync(tempDir, { recursive: true, force: true });
});

function recordCall(fn) {
  try {
    return { threw: false, value: fn() };
  } catch (err) {
    return {
      threw: true,
      name: err && err.name,
      code: err && err.code,
      isVca: err instanceof ValueCoreAdapterError,
    };
  }
}

function compareSpecs(label, fnName, makeSpec) {
  assert.ok(baselineMod, 'baseline module loaded');
  const specB = makeSpec();
  const specC = makeSpec();
  const resB = recordCall(() => baselineMod[fnName](specB));
  const impl = fnName === 'expandGlyphTextShadowSpecs'
    ? expandGlyphTextShadowSpecs
    : fnName === 'expandPerSideBorderSpecs'
      ? expandPerSideBorderSpecs
      : expandGlyphStrokeSpecs;
  const actualC = recordCall(() => impl(specC));
  if (resB.threw) {
    assert.equal(actualC.threw, true, `${label}: candidate must throw when baseline throws`);
    assert.equal(actualC.isVca, resB.isVca, `${label}: ValueCoreAdapterError class match`);
    assert.equal(actualC.code, resB.code, `${label}: error code match`);
    assert.equal(actualC.name, resB.name, `${label}: error name match`);
    return { resB, resC: actualC, specB, specC };
  }
  assert.equal(actualC.threw, false, `${label}: candidate threw ${actualC.threw ? 'unexpectedly' : ''}`);
  const outB = resB.value;
  const outC = actualC.value;
  assert.ok(Array.isArray(outB) && Array.isArray(outC), `${label}: returns arrays`);
  assert.equal(outC.length, outB.length, `${label}: output length`);
  for (let i = 0; i < outB.length; i += 1) {
    if (outB[i] === specB) {
      assert.equal(outC[i], specC, `${label}: element ${i} identity pass-through`);
    } else {
      assert.deepStrictEqual(outC[i], outB[i], `${label}: element ${i} deepStrictEqual`);
      assert.notEqual(outC[i], specC, `${label}: expanded copy is not original spec`);
    }
  }
  if (outB.length === 1 && outB[0] === specB) {
    assert.equal(outC.length, 1);
    assert.equal(outC[0], specC, `${label}: identity element is original spec reference`);
  }
  return { resB, resC: actualC, specB, specC };
}

function compareAllExpanders(label, makeSpec) {
  for (const fnName of ['expandGlyphTextShadowSpecs', 'expandPerSideBorderSpecs', 'expandGlyphStrokeSpecs']) {
    compareSpecs(`${label} [${fnName}]`, fnName, makeSpec);
  }
}

function baseGlyph(extra = {}) {
  return {
    kind: RENDER_KIND.GLYPH,
    rect: [10, 20, 80, 24],
    color: [0.2, 0.4, 0.8, 1],
    ...extra,
  };
}

function baseBox(extra = {}) {
  return {
    kind: RENDER_KIND.BOX,
    rect: [10, 20, 120, 60],
    color: [0.9, 0.9, 0.9, 1],
    borderColor: [0.1, 0.2, 0.3, 1],
    ...extra,
  };
}

test('M1029 identity pass-throughs for non-objects, missing carriers, and kind early-exits', () => {
  const values = [null, undefined, 0, 42, 'glyph', true, [1, 2, 3], new Float32Array([1, 2, 3, 4]), {}, baseGlyph(), baseBox()];
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    compareAllExpanders(`non-carrier #${i}`, () => v);
  }

  compareAllExpanders('outer prototype textShadow stays identity', () => Object.assign(Object.create({ textShadow: '0 1px 2px #000' }), {
    kind: RENDER_KIND.GLYPH, rect: [0, 0, 40, 20], color: [1, 1, 1, 1],
  }));

  compareAllExpanders('prototype-nested fields textShadow expands conservatively', () => {
    const fields = Object.create({ textShadow: [{ x: 3, y: 4, blur: 0, color: [0, 0, 0, 0.5] }] });
    return baseGlyph({ fields });
  });

  for (const kind of [RENDER_KIND.BOX, RENDER_KIND.LINEAR_GRAD, RENDER_KIND.TEXTURE_QUAD, RENDER_KIND.SVG_QUAD]) {
    compareAllExpanders(`kind=${kind} with textShadow/textStroke`, () => baseGlyph({
      kind, textShadow: '0 2px 4px rgba(0,0,0,0.5)', textStroke: { width: 2, color: '#f00' },
    }));
    compareSpecs(`expandPerSideBorderSpecs kind=${kind}`, 'expandPerSideBorderSpecs', () => baseBox({
      kind, borderWidths: [1, 2, 3, 4],
    }));
  }
});

test('M1029 expandGlyphTextShadowSpecs matches baseline across layer forms and M923 stroke-before-fill order', () => {
  const shadowCases = [
    { textShadow: [{ x: 2, y: 3, blur: 0, color: [0, 0, 0, 0.5] }, { x: -4, y: 1, blur: 0, color: 'rgba(10,20,30,0.4)' }] },
    { textShadow: '0 2px 4px rgba(255, 0, 0, 0.5), rgba(0, 0, 255, 0.4) 1px 1px 0' },
    { textShadow: 'none' },
    { textShadow: [2, 3, 0, [0, 0, 0, 0.5]] },
    { textShadow: ['0 1px 0 #ff0000', '1px 0 2px #00ff00'] },
    { textShadow: { x: 2, y: 2, blur: 0, color: '#112233' } },
    { textShadows: [{ offsetX: 3, offsetY: 5, blur: 0, color: '#445566' }] },
    { textShadow: 'bad css layer with inset', textStroke: { width: 2, color: [1, 0, 0, 1] } },
    { fields: { textShadow: [{ x: 1, y: 2, blur: 0, color: '#123456' }], kind: RENDER_KIND.GLYPH } },
    { textShadow: [{ x: 1, y: 2, blur: 0, color: '#123456' }], textStroke: { width: 1.5, color: [0.1, 0.2, 0.3, 1] } },
    { textShadow: [{ x: 1, y: 2, blur: 0, color: [0, 0, 0, 0.8] }], color: [1, 1, 1, 0], textStroke: { width: 2, color: [0.2, 0.4, 1, 1] } },
    { textShadow: [{ x: 1, y: 2, blur: 0, color: [0, 0, 0, 0.8] }], color: [1, 1, 1, 0] },
  ];
  for (let i = 0; i < shadowCases.length; i += 1) {
    const extra = shadowCases[i];
    const { resC, specC } = compareSpecs(`shadow case ${i}`, 'expandGlyphTextShadowSpecs', () => baseGlyph(structuredClone(extra)));
    if (i === 0) {
      const out = resC.value;
      assert.equal(out[out.length - 1], specC, 'fill identity is last');
      assert.equal(out.length, 3, 'two sharp layers emit two taps plus fill');
      assert.ok(out[0].rect[0] < out[1].rect[0], 'CSS reverse layer order: last-declared layer paints first');
    }
  }

  const strokeOnly = compareSpecs('M923 stroke-only order', 'expandGlyphTextShadowSpecs', () => baseGlyph({
    textStroke: { width: 2, color: [1, 0, 0, 1] },
  }));
  assert.equal(strokeOnly.resC.value.length, 2);
  assert.equal(strokeOnly.resC.value[1], strokeOnly.specC, 'stroke-only fill identity second');
  assert.notEqual(strokeOnly.resC.value[0], strokeOnly.specC, 'stroke copy first');
});

test('M1029 expandGlyphTextShadowSpecs box-shadow exclusions and rect resolution match baseline', () => {
  const cases = [
    { textShadow: '0 1px 2px #000', shadow: { blur: 4, spread: 0, x: 0, y: 2, color: [0, 0, 0, 0.5] } },
    { textShadow: '0 1px 2px #000', flags: INSTANCE_FLAGS.OUTER_SHADOW },
    { textShadow: '0 1px 2px #000', flags: INSTANCE_FLAGS.INSET_SHADOW },
    { textShadow: '0 1px 2px #000', fields: { kind: RENDER_KIND.GLYPH, aPosSize: [5, 6, 70, 20] }, aPosSize: undefined, rect: undefined },
    { textShadow: '0 1px 2px #000', aPosSize: [5, 6, 70, 20], rect: [99, 99, 1, 1] },
    { textShadow: '0 1px 2px #000', rect: { x: 7, y: 8, width: 50, height: 18 } },
    { textShadow: '0 1px 2px #000', rect: { x: 7, y: 8, w: 50, h: 18 } },
    { textShadow: '0 1px 2px #000', rect: null, x: 11, y: 12, w: 33, h: 14 },
    { textShadow: '0 1px 2px #000', rect: null, x: 11, y: 12, width: 33, height: 14 },
    { textShadow: '0 1px 2px #000', opacity: 0.4, color: [1, 0, 0, 0.5] },
    { textShadow: '0 1px 2px #000', opacity: 0.4, color: [1, 0, 0, 0.5], role: 'glyph', extra: [0, 0, 0, 0] },
    { textShadow: '0 1px 2px #000', aParams: [RENDER_KIND.GLYPH, 0, 0, INSTANCE_FLAGS.OUTER_SHADOW], kind: undefined },
  ];
  for (let i = 0; i < cases.length; i += 1) {
    const extra = cases[i];
    compareSpecs(`rect/exclusion case ${i}`, 'expandGlyphTextShadowSpecs', () => {
      const s = baseGlyph(structuredClone(extra));
      for (const k of Object.keys(s)) if (s[k] === undefined) delete s[k];
      return s;
    });
  }
});

test('M1029 expandPerSideBorderSpecs matches baseline for widths, colors, exclusions and kind guards', () => {
  const cases = [
    baseBox({ borderWidths: [1, 2, 3, 4] }),
    baseBox({ borderWidths: [1, 2, 3, 4], fields: { borderColor: '#336699' } }),
    baseBox({ borderWidthTop: 1, borderWidthRight: 2, borderWidthBottom: 3, borderWidthLeft: 4 }),
    baseBox({ fields: { borderWidths: [2, 4, 6, 8], borderColor: [0.2, 0.3, 0.4, 1] } }),
    baseBox({
      borderWidths: [2, 3, 4, 5],
      borderColors: [[1, 0, 0, 1], [0, 1, 0, 0], [0, 0, 1, 1], [1, 1, 0, 1]],
    }),
    baseBox({ borderColors: [[1, 0, 0, 1], [0, 1, 0, 1], [1, 0, 0, 1], [0, 0, 1, 1]], borderWidth: 3 }),
    baseBox({ borderWidths: [2, 2, 2, 2] }),
    baseBox({ borderColors: [[1, 0, 0, 1], [1, 0, 0, 1], [1, 0, 0, 1], [1, 0, 0, 1]], borderWidth: 2 }),
    baseBox({ borderWidths: [1, 2, 3, 4], boxShadow: '0 2px 4px rgba(0,0,0,0.4)' }),
    baseBox({ borderWidths: [1, 2, 3, 4], boxShadows: ['0 2px 4px #000'] }),
    baseBox({ borderWidths: [1, 2, 3, 4], outline: '1px solid #000' }),
    baseBox({ borderWidths: [1, 2, 3, 4], shadow: { blur: 2, color: '#000' } }),
    baseBox({ borderWidths: [1, 2, 3, 4], outerShadow: true }),
    baseBox({ borderWidths: [1, 2, 3, 4], flags: INSTANCE_FLAGS.OUTLINE }),
    baseBox({ borderWidths: [1, 2, 3, 4], role: 'form-control' }),
    baseBox({ borderWidths: [1, 2, 3, 4], role: 'per-side-border' }),
    baseBox({ borderWidths: [1, 2, 3, 4], aPosSize: [10, 20, 120, 60], radius: [8, 6, 4, 2] }),
    baseBox({ borderWidths: [1, 2, 3, 4], rect: { x: 10, y: 20, width: 120, height: 60 } }),
    baseBox({ borderWidths: [1, 2, 3, 4], rect: null, x: 10, y: 20, width: 120, height: 60 }),
    baseBox({ borderWidths: [1, 2, 3, 4], rect: [0, 0, 0, 60] }),
  ];
  for (let i = 0; i < cases.length; i += 1) {
    const template = cases[i];
    const { resC, specC } = compareSpecs(`border case ${i}`, 'expandPerSideBorderSpecs', () => structuredClone(template));
    if (i === 0) {
      assert.equal(resC.value.length, 5, 'four non-uniform borders emit fill plus four strips');
      assert.equal(resC.value[0].borderWidths, undefined, 'stripped fill has borderWidths removed');
      assert.notEqual(resC.value[0], specC, 'stripped fill is a fresh object');
      assert.deepStrictEqual(resC.value.slice(1).map((s) => s.role), [
        'per-side-border', 'per-side-border', 'per-side-border', 'per-side-border',
      ]);
    }
  }

  for (const kind of [RENDER_KIND.GLYPH, RENDER_KIND.TEXTURE_QUAD, RENDER_KIND.SVG_QUAD, RENDER_KIND.LINEAR_GRAD, RENDER_KIND.RADIAL_GRAD]) {
    compareSpecs(`border kind ${kind}`, 'expandPerSideBorderSpecs', () => baseBox({
      kind, borderWidths: [1, 2, 3, 4],
    }));
  }
});

test('M1029 expandGlyphStrokeSpecs matches baseline for visible, partial, hollow, and guarded fills', () => {
  const cases = [
    baseGlyph({ textStroke: { width: 2, color: [1, 0, 0, 1] } }),
    baseGlyph({ textStroke: { widthPx: '3px', color: 'rgba(0, 128, 255, 0.8)' } }),
    baseGlyph({ strokeWidth: 1.5, strokeColor: '#00ff00' }),
    baseGlyph({ fields: { textStroke: { width: 2, color: '#0000ff' } } }),
    baseGlyph({ textStroke: { width: 2, color: '#ff0000' }, color: [0.5, 0.5, 0.5, 0.5] }),
    baseGlyph({ textStroke: { width: 2, color: '#ff0000' }, color: [0.5, 0.5, 0.5, 0] }),
    baseGlyph({ textStroke: { width: 0, color: '#ff0000' } }),
    baseGlyph({ textStroke: { width: -2, color: '#ff0000' } }),
    baseGlyph({ textStroke: { width: 2, color: [1, 0, 0, 0] } }),
    baseGlyph({ textStroke: { width: 2, color: '#ff0000' }, shadow: { blur: 1, color: '#000' } }),
    baseGlyph({ textStroke: { width: 2, color: '#ff0000' }, flags: INSTANCE_FLAGS.OUTER_SHADOW }),
    baseBox({ textStroke: { width: 2, color: '#ff0000' } }),
  ];
  for (let i = 0; i < cases.length; i += 1) {
    const template = cases[i];
    const { resC, specC } = compareSpecs(`stroke case ${i}`, 'expandGlyphStrokeSpecs', () => structuredClone(template));
    if (i === 0 || i === 4) {
      assert.equal(resC.value.length, 2);
      assert.equal(resC.value[1], specC, 'stroke copy precedes original fill reference');
    }
  }
});

test('M1029 hostile getters, Proxy has traps, and ValueCoreAdapterError propagation match baseline', () => {
  const boom = () => { throw new Error('hostile getter'); };
  const boomVca = () => { throw new ValueCoreAdapterError('kernel fault', 'TEST_FAULT', { status: 11 }); };

  for (const key of ['kind', 'flags', 'aParams', 'shadow', 'textShadow', 'textStroke', 'aColor', 'color', 'opacity', 'rect', 'aPosSize', 'strokeWidth', 'strokeColor']) {
    compareAllExpanders(`outer ordinary getter throw on ${key}`, () => {
      const s = baseGlyph({ textShadow: '0 1px 2px #000', textStroke: { width: 2, color: '#f00' }, borderWidths: [1, 2, 3, 4] });
      Object.defineProperty(s, key, { get: boom, enumerable: true, configurable: true });
      return s;
    });
    compareAllExpanders(`outer VCA getter throw on ${key}`, () => {
      const s = baseGlyph({ textShadow: '0 1px 2px #000', textStroke: { width: 2, color: '#f00' }, borderWidths: [1, 2, 3, 4] });
      Object.defineProperty(s, key, { get: boomVca, enumerable: true, configurable: true });
      return s;
    });
  }

  for (const makeThrow of [boom, boomVca]) {
    compareAllExpanders('fields getter throw', () => {
      const s = baseGlyph({ textShadow: '0 1px 2px #000', borderWidths: [1, 2, 3, 4] });
      Object.defineProperty(s, 'fields', { get: makeThrow, enumerable: true, configurable: true });
      return s;
    });
    compareAllExpanders('nested fields color getter throw', () => {
      const inner = { textShadow: '0 1px 2px #000', borderWidths: [1, 2, 3, 4] };
      Object.defineProperty(inner, 'color', { get: makeThrow, enumerable: true, configurable: true });
      return baseGlyph({ fields: inner });
    });
    compareAllExpanders('Proxy has trap throw on inner fields', () => {
      const inner = new Proxy({}, {
        has(target, prop) {
          if (prop === 'textShadows') throw makeThrow();
          return Reflect.has(target, prop);
        },
      });
      return baseGlyph({ fields: inner });
    });
  }

  for (const fnName of ['expandGlyphTextShadowSpecs', 'expandPerSideBorderSpecs', 'expandGlyphStrokeSpecs']) {
    const r = compareSpecs(`explicit VCA propagation ${fnName}`, fnName, () => {
      const s = fnName === 'expandPerSideBorderSpecs'
        ? baseBox({ borderWidths: [1, 2, 3, 4] })
        : baseGlyph({ textShadow: '0 1px 2px #000', textStroke: { width: 2, color: '#f00' } });
      Object.defineProperty(s, 'flags', { get: boomVca, enumerable: true, configurable: true });
      return s;
    });
    assert.equal(r.resC.threw, true, `${fnName} rethrows ValueCoreAdapterError`);
    assert.equal(r.resC.isVca, true);
  }
});

test('M1029 getter read counts drop to single-read per level while outputs stay identical', () => {
  const makeCountingSpec = () => {
    const counts = {};
    const s = baseGlyph({ textShadow: '0 1px 2px rgba(0,0,0,0.5)' });
    const values = { kind: RENDER_KIND.GLYPH, flags: 0, aColor: [0.2, 0.4, 0.8, 1], opacity: 1 };
    for (const key of Object.keys(values)) {
      Object.defineProperty(s, key, {
        get() { counts[key] = (counts[key] || 0) + 1; return values[key]; },
        enumerable: false,
        configurable: true,
      });
    }
    return { s, counts };
  };

  const b = makeCountingSpec();
  const c = makeCountingSpec();
  const outB = baselineMod.expandGlyphTextShadowSpecs(b.s);
  const outC = expandGlyphTextShadowSpecs(c.s);
  assert.deepStrictEqual(outC, outB, 'constant-valued getter outputs deepStrictEqual baseline');
  assert.equal(outC[outC.length - 1], c.s);
  for (const key of Object.keys(b.counts)) {
    assert.ok(c.counts[key] > 0, `${key} getter was read in candidate`);
    assert.ok(c.counts[key] < b.counts[key], `${key} getter reads reduced (${b.counts[key]} -> ${c.counts[key]})`);
    assert.ok(c.counts[key] <= 2, `${key} read at most twice across the two opacity resolution sites`);
  }
  assert.equal(b.counts.kind, 2, 'baseline kind getter read twice in one pick');
  assert.equal(c.counts.kind, 1, 'candidate kind getter read once per pick');
});
