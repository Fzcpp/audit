/**
 * M559: air-render/batch.mjs color parsing is kernel-only through the bound
 * value-core adapter (`resolveValueCoreAdapter().parseColor`) on the real
 * committed unified core `crates/audit-core/dist/audit_core.wasm`.
 *
 * Proves:
 *  1. Exported batch entry functions that parse style colors call the real
 *     `air_style_value_parse_color` kernel export (spied BEFORE
 *     `createValueCoreAdapter`, bound via `setValueCoreAdapterProvider`) and
 *     produce color / vertex-instance output matching kernel `parseColor`
 *     for #rgb, #rgba, #rrggbb, #rrggbbaa, named colors, rgb()/rgba(), hsl(),
 *     color-mix(), and currentColor (object and CSS string contexts).
 *  2. Invalid CSS (kernel status 1/2 -> adapter null) keeps the historical
 *     batch error/fallback split (RangeError / TypeError / shadow black /
 *     dropped normalizer entries), never ValueCoreAdapterError.
 *  3. Unbound provider (null or () => null) fails closed with typed
 *     `ValueCoreAdapterError` on every color-parsing entry, with 0 kernel
 *     calls and 0 JS parser fallback (valid CSS never returns a color).
 *  4. Kernel status 11 + `air_style_value_error_code` = 11 (OOB) fault
 *     injection propagates `ValueCoreAdapterError` (code OOB, status 11) out
 *     of every exported batch entry — never swallowed into default/fallback
 *     colors by shadow, stroke, outline, border, or form-control catches.
 *  5. No memo/cache bypasses the kernel or poisons results across provider
 *     swaps or `currentColor` contexts; module named exports are unchanged
 *     and all `src` importers of `batch.mjs` import cleanly with adapter bound.
 *
 * Pure Node, LF only, no cargo/browser. Every test restores the previous
 * value-core provider in `finally` and `afterEach` restores it again.
 */

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as batchNs from '../../src/air-render/batch.mjs';
import {
  parseColor,
  parseColorRGBA,
  createInstanceFields,
  normalizeStops,
  writeRenderInstance,
  RenderBatcher,
} from '../../src/air-render/batch.mjs';
import {
  INSTANCE_ATTRIBS,
  INSTANCE_STRIDE_FLOATS,
} from '../../src/air-contracts/instance-layout.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, '..', '..');
const BATCH_SOURCE = readFileSync(join(REPO_ROOT, 'src', 'air-render', 'batch.mjs'), 'utf8');
const DIST_V5_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const DIST_V5_MODULE = new WebAssembly.Module(new Uint8Array(readFileSync(DIST_V5_PATH)));

const initialProvider = getValueCoreAdapterProvider();
const A_COLOR_OFFSET = INSTANCE_ATTRIBS.find((a) => a.name === 'aColor').offsetFloats;

afterEach(() => {
  setValueCoreAdapterProvider(initialProvider);
});

function instantiateDistV5() {
  const instance = new WebAssembly.Instance(DIST_V5_MODULE, {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

/**
 * Spy on `air_style_value_parse_color` BEFORE `createValueCoreAdapter`.
 * `mode` is `'real'` (delegate to real kernel, optional record mutation via
 * `mutateRecord`), or `'oob11'` (return status 11 and error_code 11).
 */
function makeSpiedAdapter({ mode = 'real', mutateRecord = null } = {}) {
  const real = instantiateDistV5();
  const realExports = real.exports;
  const memory = real.memory;
  const spy = { calls: 0 };
  const wrapped = { memory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    const fn = realExports[key];
    wrapped[key] = typeof fn === 'function' ? (...args) => fn.apply(realExports, args) : fn;
  }
  wrapped.air_style_value_parse_color = (...args) => {
    spy.calls += 1;
    if (mode === 'oob11') return 11;
    const status = realExports.air_style_value_parse_color.apply(realExports, args);
    if (status === 0 && mutateRecord) mutateRecord(new DataView(memory.buffer), realExports);
    return status;
  };
  if (mode === 'oob11') {
    wrapped.air_style_value_error_code = () => 11;
  }
  const binding = { exports: wrapped, memory };
  const adapter = createValueCoreAdapter(binding);
  return { adapter, binding, spy, memory };
}

function makeKernelReference() {
  const real = instantiateDistV5();
  return createValueCoreAdapter({ exports: real.exports, memory: real.memory });
}

function approxEqual(actual, expected, eps = 1e-6) {
  return typeof actual === 'number' && typeof expected === 'number'
    && Number.isFinite(actual) && Math.abs(actual - expected) <= eps * Math.max(1, Math.abs(expected));
}

function assertColorChannels(actual, expected, label, { alpha = true } = {}) {
  assert.ok(Array.isArray(actual), `${label}: expected color array, got ${JSON.stringify(actual)}`);
  assert.equal(actual.length, 4, `${label}: expected 4 channels`);
  const count = alpha ? 4 : 3;
  for (let i = 0; i < count; i += 1) {
    assert.ok(
      approxEqual(actual[i], expected[i]),
      `${label}[${i}]: expected ~${expected[i]}, got ${actual[i]}`,
    );
  }
}

function kernelChannels(kernelRecord) {
  return [kernelRecord.r, kernelRecord.g, kernelRecord.b, kernelRecord.a];
}

function instanceColorFromBuffer(buffer, index = 0) {
  const base = index * INSTANCE_STRIDE_FLOATS + A_COLOR_OFFSET;
  return Array.from(buffer.slice(base, base + 4));
}

function writerCase(writeFn) {
  return (color) => {
    const target = new Float32Array(INSTANCE_STRIDE_FLOATS * 64);
    writeFn(target, 0, { rect: [0, 0, 10, 10], color });
    return instanceColorFromBuffer(target, 0);
  };
}

// Exported batch entry functions that parse style color strings. Every
// `read(color, currentColor)` reaches batch `parseColor` for the inputs used
// below (verified by the per-entry kernel spy > 0 assertion).
const COLOR_ENTRIES = [
  {
    name: 'parseColor',
    supportsCurrentColor: true,
    read: (c, cc) => parseColor(c, cc),
  },
  {
    name: 'parseColorRGBA',
    supportsCurrentColor: true,
    read: (c, cc) => parseColorRGBA(c, cc),
  },
  { name: 'normalizeStops', read: (c) => normalizeStops([c, c])[0].color },
  {
    name: 'buildGradientTable',
    read: (c) => Array.from(batchNs.buildGradientTable([[c, c]]).data.slice(0, 4)),
  },
  {
    name: 'GradientTableBuilder.addStops',
    read: (c) => {
      const g = new batchNs.GradientTableBuilder();
      g.addStops([c, c]);
      return Array.from(g.data.slice(0, 4));
    },
  },
  {
    name: 'GradientTableBuilder.addGradient',
    read: (c) => {
      const g = new batchNs.GradientTableBuilder();
      g.addGradient([c, c]);
      return Array.from(g.data.slice(0, 4));
    },
  },
  {
    name: 'normalizeGlyphGradientSpec',
    read: (c) => batchNs.normalizeGlyphGradientSpec({ stops: [c, c] }).stops[0].color,
  },
  {
    name: 'createInstanceFields(color)',
    read: (c) => createInstanceFields({ rect: [0, 0, 10, 10], color: c }).aColor,
  },
  {
    name: 'createInstanceFields(borderColor)',
    read: (c) => createInstanceFields({ rect: [0, 0, 10, 10], borderWidth: 1, borderColor: c }).aBorderColor,
  },
  {
    name: 'createInstanceFields(strokeColor)',
    read: (c) => createInstanceFields({ kind: 5, rect: [0, 0, 10, 10], strokeWidth: 2, strokeColor: c }).aBorderColor,
  },
  {
    name: 'createInstanceFields(gradient stops)',
    read: (c) => {
      const g = new batchNs.GradientTableBuilder();
      createInstanceFields({ kind: 2, rect: [0, 0, 10, 10], stops: [c, c] }, g);
      return Array.from(g.data.slice(0, 4));
    },
  },
  {
    name: 'writeRenderInstance',
    read: (c) => {
      const target = new Float32Array(INSTANCE_STRIDE_FLOATS);
      writeRenderInstance(target, 0, { rect: [0, 0, 10, 10], color: c });
      return instanceColorFromBuffer(target, 0);
    },
  },
  {
    name: 'RenderBatcher.batch',
    read: (c) => {
      const out = new RenderBatcher().batch([{ rect: [0, 0, 10, 10], color: c }]);
      assert.equal(out.count, 1);
      return instanceColorFromBuffer(out.instances, 0);
    },
  },
  {
    name: 'RenderBatcher.push/build',
    read: (c) => {
      const batcher = new RenderBatcher();
      batcher.push({ rect: [0, 0, 10, 10], color: c });
      return instanceColorFromBuffer(batcher.build().instances, 0);
    },
  },
  {
    name: 'normalizeOutlineSpec(object)',
    read: (c) => batchNs.normalizeOutlineSpec({ width: 2, color: c }).color,
  },
  {
    name: 'normalizeOutlineSpec(shorthand)',
    read: (c) => batchNs.normalizeOutlineSpec(`2px solid ${c}`).color,
  },
  {
    name: 'expandOutlineSpecs',
    read: (c) => batchNs.expandOutlineSpecs({ rect: [0, 0, 20, 20], outline: { width: 2, color: c } })[0].color,
  },
  {
    name: 'normalizeTextShadowLayers',
    read: (c) => batchNs.normalizeTextShadowLayers([{ x: 1, y: 2, blur: 3, color: c }])[0].color,
  },
  {
    name: 'parseTextShadowString',
    read: (c) => batchNs.parseTextShadowString(`1px 2px 3px ${c}`)[0].color,
  },
  {
    name: 'normalizeBoxShadowLayers',
    read: (c) => batchNs.normalizeBoxShadowLayers([{ x: 1, y: 2, blur: 3, color: c }])[0].color,
  },
  {
    name: 'normalizeTextStrokeSpec',
    read: (c) => batchNs.normalizeTextStrokeSpec({ kind: 5, strokeWidth: 2, strokeColor: c }).color,
  },
  {
    name: 'expandBoxShadowSpecs',
    read: (c) => batchNs.expandBoxShadowSpecs({ rect: [0, 0, 20, 20], boxShadow: [{ x: 1, y: 2, blur: 3, color: c }] })[0].color,
  },
  {
    name: 'expandShadowSpecs',
    read: (c) => batchNs.expandShadowSpecs({ rect: [0, 0, 20, 20], boxShadow: [{ x: 1, y: 2, blur: 3, color: c }] })[0].color,
  },
  {
    name: 'expandPerSideBorderSpecs',
    read: (c) => batchNs.expandPerSideBorderSpecs({ rect: [0, 0, 20, 20], borderWidths: [1, 2, 1, 2], borderColor: c })[1].color,
  },
  {
    name: 'expandFormControlSpecs',
    read: (c) => {
      const out = batchNs.expandFormControlSpecs({
        rect: [0, 0, 20, 20],
        formControl: { kind: 'checkbox', checked: true, accentColor: c },
      });
      return createInstanceFields(out[0]).aColor;
    },
  },
  {
    name: 'normalizeFormControlSpec(accentColor)',
    read: (c) => batchNs.normalizeFormControlSpec({ kind: 'checkbox', accentColor: c }).accentColor,
  },
  {
    name: 'normalizeFormControlSpec(trackColor)',
    read: (c) => batchNs.normalizeFormControlSpec({ kind: 'range', trackColor: c }).baseColor,
  },
  {
    name: 'expandGlyphTextShadowSpecs(shadow RGB)',
    alphaFromKernel: false,
    read: (c) => batchNs.expandGlyphTextShadowSpecs({
      kind: 5,
      rect: [0, 0, 20, 20],
      color: '#000000',
      textShadow: [{ x: 1, y: 2, blur: 3, color: c }],
    })[0].color,
  },
  {
    name: 'expandGlyphTextShadowSpecs(stroke)',
    read: (c) => {
      const out = batchNs.expandGlyphTextShadowSpecs({
        kind: 5,
        rect: [0, 0, 20, 20],
        color: '#000000',
        strokeWidth: 2,
        strokeColor: c,
      });
      return createInstanceFields(out[0]).aBorderColor;
    },
  },
  {
    name: 'expandGlyphStrokeSpecs',
    read: (c) => {
      const out = batchNs.expandGlyphStrokeSpecs({
        kind: 5,
        rect: [0, 0, 20, 20],
        color: '#00ff00',
        strokeWidth: 2,
        strokeColor: c,
      });
      return createInstanceFields(out[0]).aBorderColor;
    },
  },
  { name: 'writeInstanceWithTextShadow', read: writerCase(batchNs.writeInstanceWithTextShadow) },
  { name: 'writeInstanceWithBoxShadow', read: writerCase(batchNs.writeInstanceWithBoxShadow) },
  { name: 'writeInstanceWithOutline', read: writerCase(batchNs.writeInstanceWithOutline) },
  { name: 'writeInstanceWithFormControl', read: writerCase(batchNs.writeInstanceWithFormControl) },
  { name: 'writeInstanceWithPerSideBorders', read: writerCase(batchNs.writeInstanceWithPerSideBorders) },
  { name: 'writeInstanceWithTextStroke', read: writerCase(batchNs.writeInstanceWithTextStroke) },
];

const PARITY_TOKENS = [
  '#f80',                                        // #rgb
  '#0f8c',                                       // #rgba
  '#336699',                                     // #rrggbb
  '#336699cc',                                   // #rrggbbaa
  'rebeccapurple',                               // named
  'goldenrod',                                   // named
  'red',                                         // named
  'rgb(10, 20, 30)',                             // rgb()
  'rgba(255, 0, 0, 0.25)',                       // rgba()
  'hsl(120 50% 50%)',                            // hsl()
  'hsl(200, 60%, 40%)',                          // hsl()
  'color-mix(in srgb, #ff0000 25%, #0000ff)',     // color-mix()
];

test('batch.mjs imports match the exact kernel allowlist with no JS oracle symbol, no string memo, and unchanged exports', () => {
  const allowedImports = new Set([
    '../air-contracts/instance-layout.mjs',
    '../air-style/value-core-adapter.mjs',
    './shaders.mjs',
  ]);
  const specifiers = [...BATCH_SOURCE.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.ok(specifiers.length > 0, 'batch.mjs has imports');
  for (const spec of specifiers) {
    assert.equal(allowedImports.has(spec), true, `batch.mjs import ${spec} is allowlisted`);
  }
  assert.deepEqual(specifiers.slice().sort(), [...allowedImports].sort(), 'batch.mjs imports match the exact kernel allowlist');
  assert.equal(allowedImports.has('./evil-external-value-parser.mjs'), false, 'batch.mjs allowlist rejects an unknown parser specifier');
  assert.doesNotMatch(BATCH_SOURCE, /parseCanonicalColor|PARSE_COLOR_STRING_CACHE/);
  assert.doesNotMatch(BATCH_SOURCE, /\bnode:/);
  assert.equal(BATCH_SOURCE.includes('\r'), false, 'batch.mjs must use LF endings');

  const expectedExports = [
    'CLIP_POLYGON_POINTS_EXCEEDED', 'CLIP_SHAPE_INVALID', 'ClipShapeTableBuilder',
    'FORM_CONTROL_MODE', 'GradientTableBuilder', 'MAX_FORM_CONTROL_BORDER_PX',
    'MAX_OUTLINE_OFFSET_PX', 'MAX_OUTLINE_WIDTH_PX', 'MAX_TEXT_SHADOW_BLUR_PX',
    'MAX_TEXT_SHADOW_HALO_STEPS', 'MAX_TEXT_STROKE_WIDTH_PX', 'MIN_TEXT_SHADOW_HALO_ALPHA',
    'OUTLINE_DECLARED_STYLES', 'OUTLINE_PAINT_STYLES', 'RenderBatcher',
    'TEXT_SHADOW_SPLAT_MIN_BLUR_PX', 'TEXT_SHADOW_SPLAT_TAPS', 'beginTableDrawPass',
    'bindDrawTableTextures', 'bindTableDrawTexture', 'buildGradientTable',
    'clipShapeCoveragePx', 'conicGradientGeometry', 'createInstanceFields',
    'endTableDrawPass', 'ensureClipTableGLTexture', 'ensureGradientTableGLTexture',
    'expandBoxShadowSpecs', 'expandFormControlSpecs', 'expandGlyphStrokeSpecs',
    'expandGlyphTextShadowSpecs', 'expandOutlineSpecs', 'expandPerSideBorderSpecs',
    'expandShadowSpecs', 'getTableDrawBindings', 'glyphGradientFrameGeometry',
    'groupInstances', 'instanceFlagsFromShadow', 'invalidateTableDrawBindings',
    'isTextureHandleLike', 'isTexturedRenderKind', 'nextPowerOfTwo',
    'normalizeBoxShadowLayers', 'normalizeClipTableInput', 'normalizeFormControlSpec',
    'normalizeGlyphGradientSpec', 'normalizeGradientTableInput', 'normalizeOutlineSpec',
    'normalizePerSideBorderWidths', 'normalizeResolvedClipShape', 'normalizeStops',
    'normalizeTextShadowLayers', 'normalizeTextStrokeSpec', 'parseColor',
    'parseColorRGBA', 'parseTextShadowString', 'readClipShapeFromTable',
    'resolveShadowEncoding', 'sanitizeInstanceFlags', 'textShadowBlurSteps',
    'textShadowGaussianTaps', 'unwrapTextureHandle', 'writeInstanceWithBoxShadow',
    'writeInstanceWithFormControl', 'writeInstanceWithOutline',
    'writeInstanceWithPerSideBorders', 'writeInstanceWithTextShadow',
    'writeInstanceWithTextStroke', 'writeRenderInstance',
  ];
  assert.equal(expectedExports.length, 69);
  assert.deepEqual(Object.keys(batchNs).sort(), expectedExports.slice().sort());
  assert.equal(parseColorRGBA, parseColor, 'parseColorRGBA alias identity preserved');
});

test('all src importers of air-render/batch.mjs dynamically import and work with adapter bound', async () => {
  const importers = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.mjs')) {
        const text = readFileSync(full, 'utf8');
        if (/from\s+['"][^'"]*air-render\/batch\.mjs['"]|from\s+['"]\.\/batch\.mjs['"]|import\(\s*['"][^'"]*batch\.mjs['"]/.test(text)) {
          importers.push(full);
        }
      }
    }
  };
  walk(join(REPO_ROOT, 'src'));
  const relImporters = importers.map((p) => p.slice(REPO_ROOT.length + 1).replace(/\\/g, '/')).sort();
  assert.deepEqual(relImporters, [
    'src/air-render/index.mjs',
    'src/air-render/renderer.mjs',
    'src/air-runtime/render-plan-pack.mjs',
  ]);

  const { adapter, spy } = makeSpiedAdapter();
  const prev = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(adapter);
  try {
    for (const file of importers) {
      const ns = await import(pathToFileURL(file).href);
      assert.ok(ns && typeof ns === 'object', `${file} imported cleanly`);
    }
    const indexNs = await import('../../src/air-render/index.mjs');
    assert.equal(indexNs.parseColor, batchNs.parseColor);
    const beforeIndexParse = spy.calls;
    assertColorChannels(
      indexNs.parseColor('#f80'),
      kernelChannels(makeKernelReference().parseColor('#f80')),
      'index re-export parseColor',
    );
    assert.ok(spy.calls - beforeIndexParse > 0, 'index re-export parseColor invokes bound kernel');

    const packNs = await import('../../src/air-runtime/render-plan-pack.mjs');
    const fields = packNs.renderPlanItemToInstanceFields({
      kind: 1,
      rect: [0, 0, 10, 10],
      color: [1, 0, 0, 1],
      borderColor: [0, 0, 1, 1],
    });
    assert.ok(fields && typeof fields === 'object');
    const packed = packNs.packRenderPlan({ items: [{ kind: 1, rect: [0, 0, 10, 10], color: [1, 0, 0, 1] }] });
    assert.equal(packed.instanceCount, 1);
    assert.ok(packed.buffer instanceof Float32Array);
    assert.deepEqual(instanceColorFromBuffer(packed.buffer, 0), [1, 0, 0, 1]);
    assert.ok(spy.calls > 0, 'kernel spy observed calls while src importers are bound');
  } finally {
    setValueCoreAdapterProvider(prev);
  }
});

test('real dist spy: all batch color-parsing entries call air_style_value_parse_color and match kernel parseColor', () => {
  const { adapter, spy } = makeSpiedAdapter();
  const reference = makeKernelReference();
  const prev = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(adapter);
  try {
    for (const entry of COLOR_ENTRIES) {
      for (const token of PARITY_TOKENS) {
        const before = spy.calls;
        const actual = entry.read(token);
        const calls = spy.calls - before;
        assert.ok(calls > 0, `${entry.name}(${token}) must call kernel parseColor (got ${calls})`);
        const expected = kernelChannels(reference.parseColor(token));
        assertColorChannels(actual, expected, `${entry.name}(${token}) vs kernel`, {
          alpha: entry.alphaFromKernel !== false,
        });
      }
    }

    // currentColor through exported second-argument entry functions.
    const currentContexts = [
      { r: 0.1, g: 0.2, b: 0.3, a: 0.4 },
      '#336699',
      'rgba(10, 200, 30, 0.5)',
    ];
    for (const entry of COLOR_ENTRIES.filter((e) => e.supportsCurrentColor)) {
      for (const cc of currentContexts) {
        for (const token of ['currentColor', 'currentcolor', 'color-mix(in srgb, currentColor 30%, #00ff00)']) {
          const before = spy.calls;
          const actual = entry.read(token, cc);
          assert.ok(spy.calls - before > 0, `${entry.name}(${token}, currentColor) hits kernel`);
          const expected = kernelChannels(reference.parseColor(token, { currentColor: cc }));
          assertColorChannels(actual, expected, `${entry.name}(${token}, ${JSON.stringify(cc)})`);
        }
      }
    }

    // Non-string color inputs keep batch passthrough without touching the kernel.
    const passthroughBefore = spy.calls;
    assert.deepEqual(parseColor([0.2, 0.3, 0.4]), [0.2, 0.3, 0.4, 1]);
    assert.deepEqual(parseColor(new Float32Array([1, 0, 0, 0.5])), [1, 0, 0, 0.5]);
    assert.deepEqual(parseColor({ r: 0.1, g: 0.2, b: 0.3, a: 0.4 }), [0.1, 0.2, 0.3, 0.4]);
    assert.equal(spy.calls, passthroughBefore, 'array/object passthrough never calls kernel');
  } finally {
    setValueCoreAdapterProvider(prev);
  }
});

test('kernel record sentinel flows into batch arrays and packed vertex/instance colors (no JS oracle)', () => {
  const sentinel = [0.11, 0.22, 0.33, 0.44];
  const { adapter, spy } = makeSpiedAdapter({
    mutateRecord: (view, realExports) => {
      const ptr = realExports.air_style_value_result_ptr();
      for (let i = 0; i < 4; i += 1) view.setFloat32(ptr + i * 4, sentinel[i], true);
    },
  });
  const prev = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(adapter);
  try {
    const out = parseColor('#ff0000');
    for (let i = 0; i < 4; i += 1) assert.ok(approxEqual(out[i], sentinel[i], 1e-6));
    assert.notEqual(out, parseColor('#ff0000'), 'fresh array per call');
    assertColorChannels(createInstanceFields({ rect: [0, 0, 10, 10], color: '#00ff00' }).aColor, sentinel, 'instance fields');
    assertColorChannels(normalizeStops(['#00ff00'])[0].color, sentinel, 'gradient stop');
    const packed = new RenderBatcher().batch([{ rect: [0, 0, 10, 10], color: '#00ff00' }]);
    assertColorChannels(instanceColorFromBuffer(packed.instances, 0), sentinel, 'packed batch instance');
    assert.ok(spy.calls >= 4);
  } finally {
    setValueCoreAdapterProvider(prev);
  }
});

test('memo/cache never bypasses kernel or poisons results across providers or currentColor contexts', () => {
  const first = makeSpiedAdapter({
    mutateRecord: (view, realExports) => {
      const ptr = realExports.air_style_value_result_ptr();
      view.setFloat32(ptr, 0.125, true);
    },
  });
  const second = makeSpiedAdapter({
    mutateRecord: (view, realExports) => {
      const ptr = realExports.air_style_value_result_ptr();
      view.setFloat32(ptr, 0.875, true);
    },
  });
  const reference = makeKernelReference();
  const { adapter: firstAdapterPlain } = makeSpiedAdapter();
  const prev = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider(first.binding);
    const a1 = parseColor('#123456');
    const after1 = first.spy.calls;
    assert.ok(after1 > 0);
    const a2 = parseColor('#123456');
    assert.ok(first.spy.calls > after1, 'repeated same string still calls kernel (no string memo)');
    assert.ok(approxEqual(a1[0], 0.125) && approxEqual(a2[0], 0.125));

    // Provider swap on the exact same color string must not hit stale cache.
    setValueCoreAdapterProvider(second.binding);
    const b1 = parseColor('#123456');
    assert.ok(second.spy.calls > 0);
    assert.ok(approxEqual(b1[0], 0.875), `provider swap observed kernel B result, got ${b1[0]}`);

    // Mutating a returned array never corrupts later results.
    b1[0] = 999;
    assert.ok(approxEqual(parseColor('#123456')[0], 0.875));

    // Alternating currentColor contexts never cross-contaminate (real kernel).
    setValueCoreAdapterProvider(firstAdapterPlain);
    const ctxRed = { r: 1, g: 0, b: 0, a: 1 };
    const ctxBlue = { r: 0, g: 0, b: 1, a: 1 };
    for (let round = 0; round < 3; round += 1) {
      const redOut = parseColor('currentColor', ctxRed);
      const blueOut = parseColor('currentColor', ctxBlue);
      assertColorChannels(redOut, kernelChannels(reference.parseColor('currentColor', { currentColor: ctxRed })), 'ctxRed');
      assertColorChannels(blueOut, kernelChannels(reference.parseColor('currentColor', { currentColor: ctxBlue })), 'ctxBlue');
      const mixRed = parseColor('color-mix(in srgb, currentColor 25%, #00ff00)', '#ff0000');
      const mixBlue = parseColor('color-mix(in srgb, currentColor 25%, #00ff00)', 'blue');
      assert.notDeepEqual(mixRed, mixBlue);
    }
  } finally {
    setValueCoreAdapterProvider(prev);
  }
});

test('invalid CSS (kernel null on status 1/2) preserves historical batch error/fallback semantics', () => {
  const { adapter, spy } = makeSpiedAdapter();
  const prev = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(adapter);
  try {
    for (const bad of ['#12345', '#zz', 'rgb(blah, 0, 0)', 'rgba(0,0)', 'hsl(120)', 'color-mix(in srgb, currentColor 50%, blue)']) {
      const before = spy.calls;
      assert.throws(
        () => parseColor(bad),
        (err) => err instanceof RangeError && !(err instanceof ValueCoreAdapterError),
        `functional/hex-shaped invalid CSS ${JSON.stringify(bad)} throws RangeError`,
      );
      assert.ok(spy.calls - before > 0, `kernel was consulted for ${JSON.stringify(bad)}`);
    }
    for (const bad of ['notacolor', '', '   ', 'currentColor']) {
      const before = spy.calls;
      assert.throws(
        () => parseColor(bad),
        (err) => err instanceof TypeError && !(err instanceof ValueCoreAdapterError),
        `non-functional invalid CSS ${JSON.stringify(bad)} throws TypeError`,
      );
      assert.ok(spy.calls - before > 0, `kernel was consulted for ${JSON.stringify(bad)}`);
    }
    assert.throws(() => parseColor(null), TypeError);

    // Transparent fill colors keep alpha 0 (parseColor path never drops them).
    assert.deepEqual(parseColor('transparent'), [0, 0, 0, 0]);

    // Shadow/outline/form-control normalizers keep their non-kernel-fault fallbacks on invalid CSS.
    assert.deepEqual(
      batchNs.normalizeBoxShadowLayers([{ x: 1, y: 2, blur: 3, color: '#zz' }])[0].color,
      [0, 0, 0, 1],
      'invalid shadow color degrades to opaque black as before',
    );
    assert.equal(batchNs.normalizeOutlineSpec({ width: 2, color: 'transparent' }).valid, false);
    assert.equal(batchNs.normalizeFormControlSpec({ kind: 'checkbox', accentColor: 'notacolor' }).accentColor, null);
    assert.equal(batchNs.normalizeTextStrokeSpec({ kind: 5, strokeWidth: 2, strokeColor: '#zz' }), null);
  } finally {
    setValueCoreAdapterProvider(prev);
  }
});

test('unbound adapter fails closed with ValueCoreAdapterError, 0 kernel calls, and no JS parse on every entry', () => {
  const { spy } = makeSpiedAdapter();
  const prev = getValueCoreAdapterProvider();
  try {
    for (const unboundProvider of [null, undefined, () => null]) {
      setValueCoreAdapterProvider(unboundProvider);
      const callsBefore = spy.calls;
      for (const entry of COLOR_ENTRIES) {
        for (const token of ['#f80', 'rebeccapurple', 'rgb(10, 20, 30)', 'currentColor']) {
          assert.throws(
            () => entry.read(token, { r: 1, g: 0, b: 0, a: 1 }),
            (err) => err instanceof ValueCoreAdapterError
              && err.name === 'ValueCoreAdapterError'
              && err.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
            `unbound ${entry.name}(${token}) must throw ValueCoreAdapterError (fail closed, no JS parse)`,
          );
        }
      }
      assert.equal(spy.calls - callsBefore, 0, 'unbound calls never reach the kernel');
    }
  } finally {
    setValueCoreAdapterProvider(prev);
  }
});

test('status 11 + error_code 11 fault injection propagates ValueCoreAdapterError out of every batch entry (no fallback color)', () => {
  const { adapter, spy } = makeSpiedAdapter({ mode: 'oob11' });
  const prev = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider(adapter);
    for (const entry of COLOR_ENTRIES) {
      const before = spy.calls;
      assert.throws(
        () => entry.read('#336699'),
        (err) => err instanceof ValueCoreAdapterError
          && err.code === VALUE_CORE_ADAPTER_ERROR.OOB
          && err.status === 11,
        `status 11 OOB must escape ${entry.name} as ValueCoreAdapterError (never default/fallback color)`,
      );
      assert.ok(spy.calls - before > 0, `${entry.name} actually invoked the faulting kernel export`);
    }

    // Also verify raw binding provider (not pre-built adapter) and currentColor entry fault path.
    setValueCoreAdapterProvider({ exports: undefined });
    assert.throws(
      () => parseColor('#336699'),
      (err) => err instanceof ValueCoreAdapterError,
      'invalid provider binding also fails closed with ValueCoreAdapterError',
    );
  } finally {
    setValueCoreAdapterProvider(prev);
  }
});
